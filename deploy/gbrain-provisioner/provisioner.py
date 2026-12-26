"""Chatlas project assignments. Run one service per GBrain owner installation."""

import asyncio
from dataclasses import dataclass
import hashlib
import hmac
import os
from pathlib import Path
import re
import secrets
import sqlite3
from urllib.parse import urlsplit
from uuid import uuid4

from owner import Owner, UUID, private, require


PERSONAL = "00000000-0000-4000-8000-000000000001"


def digest(value):
    return hashlib.sha256(value.encode("ascii")).digest()


@dataclass(frozen=True)
class Config:
    endpoint: str
    workspaces: tuple[str, ...]
    prefix: str
    state: Path
    sources: Path
    home: Path
    executable: Path

    @classmethod
    def load(cls):
        home = Path(os.getenv("GBRAIN_HOME", "/data"))
        return cls(
            os.environ["CHATLAS_MCP_ENDPOINT"],
            tuple(w.strip() for w in os.environ["CHATLAS_WORKSPACES"].split(",")),
            os.getenv("CHATLAS_PREFIX", ""),
            Path(os.getenv("CHATLAS_STATE", "/state")),
            Path(os.getenv("CHATLAS_SOURCES", home / "chatlas-projects")),
            home, Path(os.getenv("CHATLAS_GBRAIN", home / "bin/gbrain")),
        )

    def __post_init__(self):
        require(self.workspaces and len(set(self.workspaces)) == len(self.workspaces))
        for key in self.workspaces:
            require(re.fullmatch(UUID, key) and key != PERSONAL)
        require(len(self.prefix) <= 256 and re.fullmatch(r"(/[a-zA-Z0-9._~-]+)*", self.prefix)
                and not set(self.prefix.split("/")) & {".", ".."}
                and not self.prefix.lower().endswith("/mcp"))
        # The pinned CLI normalizes only origin + /mcp. Accept the canonical
        # spelling that the desktop has saved, with HTTP only on loopback.
        url = urlsplit(self.endpoint)
        require(re.fullmatch(r"[!-~]{1,2048}", self.endpoint) and url.hostname
                and re.fullmatch(r"[a-z0-9.-]+|::1", url.hostname)
                and url.path == "/mcp" and (url.scheme == "https" or
                url.scheme == "http" and url.hostname in ("localhost", "127.0.0.1", "::1")))
        host = "[::1]" if url.hostname == "::1" else url.hostname
        require(url.port not in (0, 443 if url.scheme == "https" else 80))
        port = f":{url.port}" if url.port else ""
        require(self.endpoint == f"{url.scheme}://{host}{port}/mcp")
        require(self.executable.is_absolute() and self.home.resolve() == self.home
                and self.state.resolve() == self.state and self.sources.resolve() == self.sources
                and self.sources.is_relative_to(self.home) and self.sources != self.home
                and not self.sources.is_relative_to(self.home / ".gbrain")
                and not self.state.is_relative_to(self.home) and not self.home.is_relative_to(self.state))


SCHEMA = """
CREATE TABLE deployment(
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    endpoint TEXT NOT NULL, brain TEXT NOT NULL, host TEXT NOT NULL, root TEXT NOT NULL
);
CREATE TABLE projects(
    workspace TEXT NOT NULL, project TEXT NOT NULL, source TEXT UNIQUE NOT NULL,
    request TEXT UNIQUE NOT NULL, incarnation TEXT UNIQUE, name TEXT UNIQUE,
    client TEXT UNIQUE, fingerprint BLOB UNIQUE,
    PRIMARY KEY(workspace, project),
    CHECK((incarnation IS NULL) = (name IS NULL)),
    CHECK((client IS NULL) = (fingerprint IS NULL)),
    CHECK(client IS NULL OR incarnation IS NOT NULL)
);
"""


class Provisioner:
    def __init__(self, config: Config, owner: Owner):
        self.config = config
        self.owner = owner
        self.serial = asyncio.Lock()
        self.pending = {}
        self.tokens = {}

    async def open(self, *, initialize=False):
        cfg = self.config
        private(cfg.state, directory=True)
        self.identity = await self.owner.check()
        if initialize:
            cfg.sources.mkdir(mode=0o700, exist_ok=True)
        private(cfg.sources, directory=True)
        path = cfg.state / "assignments.sqlite3"
        new = not path.exists()
        if new:
            require(initialize and not any(cfg.state.iterdir()))
        else:
            private(path)
        # Keep the SQLite lock across commits, including the gaps around CLI
        # invocations. A second instance on this state directory cannot serve.
        self.db = sqlite3.connect(path.as_uri() + ("?mode=rwc" if new else "?mode=rw"),
                                  uri=True, isolation_level=None, timeout=0)
        self.db.execute("PRAGMA locking_mode=EXCLUSIVE")
        self.db.execute("PRAGMA synchronous=FULL")
        binding = (cfg.endpoint, *self.identity, str(cfg.sources))
        self.db.executescript("BEGIN EXCLUSIVE;\n" + (SCHEMA if new else ""))
        if new:
            self.db.execute("INSERT INTO deployment VALUES(1,?,?,?,?)", binding)
        require(self.db.execute("SELECT endpoint,brain,host,root FROM deployment").fetchall()
                == [binding])
        self.db.commit()
        self.db.row_factory = sqlite3.Row
        for workspace in cfg.workspaces:
            token_file = cfg.state / f"{workspace}.token"
            if initialize and not token_file.exists():
                with token_file.open("x", encoding="ascii") as token:
                    token.write("cp_" + secrets.token_urlsafe(32) + "\n")
                    token.flush()
                    os.fsync(token.fileno())
            require(private(token_file).st_size <= 48)
            value = token_file.read_text("ascii").removesuffix("\n")
            require(re.fullmatch(r"cp_[A-Za-z0-9_-]{43}", value))
            key = digest(value)
            require(key not in self.tokens)
            self.tokens[key] = workspace

    def authenticate(self, authorization):
        if not authorization.startswith("Bearer "):
            return None
        presented = digest(authorization[7:])
        return next((w for token, w in self.tokens.items()
                     if hmac.compare_digest(token, presented)), None)

    async def ensure(self, workspace, project):
        # Overlapping retries share the in-flight result only. A duplicate's
        # HTTP timeout must not cancel the first caller's CLI operation.
        key = (workspace, project)
        job = self.pending.get(key)
        if job:
            await asyncio.wait([job])
            if job.cancelled():
                raise TimeoutError()
            return 200, job.result()[1]
        job = self.pending[key] = asyncio.create_task(self._serialized(*key))
        try:
            return await job
        finally:
            del self.pending[key]

    async def _serialized(self, workspace, project):
        async with self.serial:
            return await self._ensure(workspace, project)

    async def _ensure(self, workspace, project):
        key = (workspace, project)
        # Stable even if the operator loses SQLite. An already occupied ID
        # without its matching local intent is a conflict, never an adoption.
        source = "cl-" + digest(f"chatlas-v1/{workspace}/{project}").hex()[:28]
        row = self.db.execute("SELECT * FROM projects WHERE workspace=? AND project=?", key).fetchone()
        request = row["request"] if row else str(uuid4())
        require(re.fullmatch(UUID, request) and (not row or row["source"] == source))
        # Only a service-generated nonce can select a child of this root.
        path = self.config.sources / request
        private(self.config.sources, directory=True)
        current = await self.owner.inspect(self.identity, source, path)
        if not row:
            require(current is None and not path.exists())
            self.db.execute("INSERT INTO projects(workspace,project,source,request) VALUES(?,?,?,?)",
                            (*key, source, request))

        # Each write autocommits before the next external effect. A lost add
        # receipt is recoverable only by the original managed request UUID.
        if not row or row["incarnation"] is None:
            if current is None:
                path.mkdir(mode=0o700, exist_ok=True)
                private(path, directory=True)
                require(not any(path.iterdir()))
            incarnation = await self.owner.add(source, path, request, replay=current is not None)
            if current is None:
                current = await self.owner.inspect(self.identity, source, path)
            require(current == incarnation)
            name = "chatlas-" + secrets.token_hex(16)
            client = await self.owner.find_client(name, source)
            require(client is None)
            self.db.execute("UPDATE projects SET incarnation=?, name=? WHERE request=?",
                            (incarnation, name, request))
        else:
            require(current == row["incarnation"])
            name = row["name"]
            require(re.fullmatch(r"chatlas-[0-9a-f]{32}", name))
            # The owner transaction stores its own delivery journal before
            # commit. This unique private intent name bridges a lost response.
            client = await self.owner.find_client(name, source)
            require(row["client"] is None or row["client"] == client)

        grant = await self.owner.grant(name, source, client)
        fingerprint = digest(grant["client_secret"])
        if row and row["client"]:
            require(hmac.compare_digest(row["fingerprint"], fingerprint))
        else:
            self.db.execute("UPDATE projects SET client=?, fingerprint=? WHERE request=?",
                            (grant["client_id"], fingerprint, request))
        return (200 if row else 201), {
            "version": 1, "workspace_id": workspace, "project_id": project,
            "mcp_endpoint": self.config.endpoint, "source_id": source,
            "federated": False, "credential": grant,
        }
