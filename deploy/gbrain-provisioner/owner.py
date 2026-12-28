"""Narrow adapter for the local GBrain v0.60.886.0 owner CLI."""

import asyncio
from contextlib import nullcontext
from enum import Enum
import json
import os
from pathlib import Path
import re
import signal
import stat
from tempfile import TemporaryDirectory


class Conflict(Exception):
    """The local assignment cannot be proved safe."""


class Unavailable(Exception):
    """The operator CLI could not complete the request."""


class Diagnostic(Enum):
    """The only owner diagnostics that can cross the authenticated HTTP boundary."""
    REGISTRATION = "source-registration"
    LOCK_ADDON = "source-lock-addon"
    PENDING = "source-pending"
    ACCESS = "source-access"
    BINDING = "source-binding"
    RECEIPT = "source-receipt"
    GRANT = "client-grant"


class OwnerFailure(Unavailable):
    def __init__(self, diagnostic):
        super().__init__()
        self.diagnostic = diagnostic


def registration_diagnostic(output):
    # Interpret only known fields in a failed CLI receipt. Messages and
    # suggestions may contain host paths, SQL, tokens and third-party content.
    try:
        data = json.loads(output, object_pairs_hook=unique_object)
    except (ValueError, RecursionError):
        return Diagnostic.REGISTRATION
    if isinstance(data, dict):
        codes = {data[k] for k in ("code", "error", "write_error", "reason")
                 if isinstance(data.get(k), str)}
        message = data.get("message")
        if "internal_error" in codes and isinstance(message, str) and message.startswith(
                "Cannot load the native writer lock addon"):
            return Diagnostic.LOCK_ADDON
        if data.get("state") in ("pending", "recovering") or "write_pending" in codes:
            return Diagnostic.PENDING
        if codes & {"EACCES", "EPERM", "EROFS", "permission_denied"}:
            return Diagnostic.ACCESS
        if codes & {"overlapping_path", "foreign_ownership_marker", "writer_manifest_unsafe",
                    "writer_registration_required", "topology_change_required"}:
            return Diagnostic.BINDING
    return Diagnostic.REGISTRATION


def require(condition):
    if not condition:
        raise Conflict()


UUID = r"[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
CLIENT = r"gbrain_cl_[0-9a-f]{64}"
OPERATIONS = {
    "whoami", "sources_list", "request_tools", "get_page", "put_page",
    "delete_page", "get_write_request", "recall", "query", "search",
    "remember", "forget",
}


def unique_object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError()
    return result


def private(path, *, directory=False):
    """Only service-owned, private, real directories and regular files."""
    info = path.lstat()
    require(path.resolve() == path)
    require(stat.S_ISDIR(info.st_mode) if directory else
            stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
    if os.name == "posix":
        require(info.st_uid == os.getuid() and not info.st_mode & 0o077)
    return info


def records(result, key):
    rows = result[key]
    require(isinstance(rows, list) and all(isinstance(r, dict) for r in rows))
    return rows


def cli_temp(home):
    # The compiled Linux CLI extracts its native writer lock add-on at run
    # time. A writable noexec tmpfs still rejects loading that shared object.
    # Scope TMPDIR to one process. The grant handoff stays on the original tmpfs.
    if not getattr(os, "ST_NOEXEC", 0) or not os.statvfs("/tmp").f_flag & os.ST_NOEXEC:
        return nullcontext(None)
    if os.statvfs(home).f_flag & os.ST_NOEXEC:
        raise OwnerFailure(Diagnostic.LOCK_ADDON)
    return TemporaryDirectory(dir=home, prefix=".chatlas-cli-")


class Owner:
    def __init__(self, executable, home, endpoint):
        self.executable = executable
        self.home = home
        self.endpoint = endpoint

    def local_only(self):
        # GBrain can also load this key from its own home. Its presence
        # switches 'mcp grant' to HTTP admin, even for an owner installation.
        env_file = self.home / ".gbrain" / ".env"
        if env_file.exists():
            require(not any(b"GBRAIN_ADMIN_BOOTSTRAP_TOKEN" in line
                            for line in env_file.read_bytes().splitlines()
                            if not line.lstrip().startswith(b"#")))

    async def _run(self, *args):
        with cli_temp(self.home) as scratch:
            return await self._execute(scratch, *args)

    async def _execute(self, scratch, *args):
        # The CLI gets the owner's installed config, never provisioning secrets,
        # request headers, an inherited admin token or a shell command.
        env = {
            "HOME": str(self.home), "GBRAIN_HOME": str(self.home),
            "PATH": "/usr/local/bin:/usr/bin:/bin",
            "GBRAIN_HOOKS": "0", "GBRAIN_TELEMETRY_URL": "",
        }
        if scratch:
            private(Path(scratch), directory=True)
            env["TMPDIR"] = scratch
        process = await asyncio.create_subprocess_exec(
            self.executable, *args, env=env, cwd="/", start_new_session=True,
            stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            output = bytearray()
            while chunk := await process.stdout.read(65536):
                output.extend(chunk)
                if len(output) > 8 * 1024 * 1024:
                    raise Unavailable()
            if await process.wait():
                # The grant command reports these in its JSON message. Never
                # forward the message, even when it looks like a safe error.
                if any(code in output for code in (
                    b"credential_delivery_stale", b"credential_delivery_conflict",
                    b"client_secret_delivery_unavailable", b"client_already_exists",
                    b"source_id_taken", b"idempotency_conflict", b"source_changed",
                )):
                    raise Conflict()
                if args[:2] == ("sources", "add"):
                    raise OwnerFailure(registration_diagnostic(output))
                raise Unavailable()
            return output.decode("utf-8")
        finally:
            if process.returncode is None:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                await process.communicate()

    async def _json(self, *args):
        try:
            data = json.loads(await self._run(*args, "--json"), object_pairs_hook=unique_object)
            if not isinstance(data, dict):
                raise ValueError()
            return data
        except (OwnerFailure, TimeoutError):
            raise
        except (Unavailable, ValueError, RecursionError, OSError) as error:
            if args[:2] == ("sources", "add"):
                reason = Diagnostic.RECEIPT if isinstance(error, (ValueError, RecursionError)) else Diagnostic.REGISTRATION
                raise OwnerFailure(reason) from None
            if args[:2] == ("mcp", "grant"):
                raise OwnerFailure(Diagnostic.GRANT) from None
            raise

    async def check(self):
        self.local_only()
        require((await self._run("--version")).strip() == "gbrain 0.60.886.0")
        require((await self._json("whoami")).get("transport") == "local")
        identity, _ = await self.status()
        return identity

    async def status(self, source=None):
        args = ("sources", "writer", "status")
        result = await self._json(*args, *([source] if source else []))
        require(result.get("selected_brain") == "host" and result.get("mode") == "managed"
                and result.get("enabled") is True)
        brain, host = result["brain_id"], result["host_id"]
        require(re.fullmatch(UUID, brain) and re.fullmatch(UUID, host)
                and host == result["local_host_id"])
        return (brain, host), records(result, "bindings")

    async def inspect(self, identity, source, path):
        self.local_only()
        current, bindings = await self.status(source)
        require(current == identity)
        rows = records(await self._json("sources", "list"), "sources")
        matches = [r for r in rows if r["id"] == source or r["local_path"] == str(path)]
        if not matches and not bindings:
            return None
        require(len(matches) == len(bindings) == 1)
        entry, binding = matches[0], bindings[0]
        require(entry["id"] == source and entry["federated"] is False
                and entry["archived"] is False and entry["mirror_read_only"] is False
                and entry["local_path"] == binding["local_path"] == str(path)
                and binding["source_id"] == source and binding["relative_path"] == ""
                and binding["owner_host_id"] == identity[1] and binding["state"] == "active"
                and re.fullmatch(UUID, binding["source_incarnation"]))
        # A mount can disappear or a directory can be replaced while the
        # registered path still matches. Check GBrain's private worktree stamp
        # read-only. Only the owner CLI may create or repair it.
        marker = path / ".gbrain-owner.json"
        require(path.exists() and marker.exists())
        directory = private(path, directory=True)
        require(private(marker).st_size <= 32768)
        stamp = json.loads(marker.read_text("utf-8"), object_pairs_hook=unique_object)
        require(stamp["version"] == 1 and stamp["root"] == str(path)
                and stamp["brainId"] == identity[0] and stamp["worktreeId"] == binding["worktree_id"]
                and stamp["inode"] == str(directory.st_ino))
        return binding["source_incarnation"]

    async def add(self, source, path, request, *, replay):
        # On an occupied ID only a read-only replay of OUR committed request
        # proves ownership. Never attach to or change an existing source.
        result = await self._json(
            "sources", "add", source, "--path", str(path), "--no-federated",
            "--request-id", request, *(["--dry-run"] if replay else []),
        )
        if result.get("state") == "recovering":
            raise OwnerFailure(Diagnostic.PENDING)
        require(result.get("state") == "committed" and result.get("operation") == "add"
                and result.get("request_id") == request and result.get("source_id") == source
                and result.get("local_path") == str(path) and not result.get("duplicate_import")
                and result["config"]["federated"] is False
                and re.fullmatch(UUID, result["source_incarnation"]))
        return result["source_incarnation"]

    async def find_client(self, name, source):
        rows = records(await self._json("auth", "clients"), "clients")
        matches = [r for r in rows if r["client_name"] == name or r["source_id"] == source
                   or source in (r["federated_read"] or [])]
        if not matches:
            return None
        require(len(matches) == 1)
        row = matches[0]
        require(row["client_name"] == name and row["source_id"] == source
                and row["federated_read"] == [source] and row["revoked"] is False
                and row["revoked_at"] is None and re.fullmatch(CLIENT, row["client_id"]))
        return row["client_id"]

    async def grant(self, name, source, client):
        self.local_only()
        mode = (["--resume", "--client", client] if client else
                ["--profile", "memory-writer", "--skills", "memory-only",
                 "--source", source, "--federated-read", source])
        # The owner keeps the original private delivery journal under GBRAIN_HOME.
        # This second, short-lived copy is on the container's private tmpfs.
        with TemporaryDirectory() as tmp:
            handoff = Path(tmp) / "grant.json"
            result = await self._json(
                "mcp", "grant", name, "--harness", "generic", *mode,
                "--url", self.endpoint, "--credentials-out", str(handoff),
            )
            require(result.get("status") == "granted" and result["credential_file"] == str(handoff)
                    and private(handoff).st_size <= 32768)
            data = json.loads(handoff.read_text("utf-8"), object_pairs_hook=unique_object)
        grant = result["grant"]
        issued = grant["clientId"]
        require(re.fullmatch(CLIENT, issued) and (client is None or issued == client)
                and grant["clientName"] == name and grant["revoked"] is False
                and grant["profile"] == "memory-writer" and grant["surface"] == "full"
                and grant["sourcesNone"] is False and grant["readShared"] is False
                and grant["sourceId"] == source and grant["federatedRead"] == [source]
                and grant["scopes"] == ["read", "write"]
                and grant["boundTools"] is None and grant["boundSlugPrefixes"] is None
                and isinstance(grant["allowedOperations"], list)
                and "*" not in grant["allowedOperations"]
                and OPERATIONS.issubset(grant["allowedOperations"]))
        require(type(data["version"]) is int and data["version"] == 1
                and data["mcp_url"] == self.endpoint and data["issuer_url"] == self.endpoint[:-4]
                and data["client_id"] == issued and data["source_id"] == source
                and data["profile"] == "memory-writer" and data["harness"] == "generic"
                and data["shared_skills"]["follow"] is False
                and data["shared_skills"]["source_ids"] == [source]
                and re.fullmatch(r"gbrain_cs_[0-9a-f]{64}", data["client_secret"]))
        # In particular, never copy the handoff's access token or CLI receipt.
        return {"type": "oauth", "client_id": issued, "client_secret": data["client_secret"]}
