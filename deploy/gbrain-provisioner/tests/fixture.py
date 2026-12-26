"""Stateful stand-in for the verified v0.60.886.0 CLI, including lost receipts."""

import asyncio
import json
from pathlib import Path
import secrets
from uuid import uuid4

from owner import Owner, Unavailable


def uid():
    return str(uuid4())


class Fixture(Owner):
    def __init__(self, config):
        super().__init__(config.executable, config.home, config.endpoint)
        self.brain, self.host = uid(), uid()
        self.sources, self.bindings, self.receipts, self.clients = {}, {}, {}, {}
        self.calls = []
        self.version = "gbrain 0.60.886.0"
        self.mode = "managed"
        self.transport = "local"
        self.failure = None
        self.delay = 0
        self.overrides = {}
        self.handoff_changes = {}
        self.outputs = []

    def interrupt(self, stage):
        if stage == self.failure:
            self.failure = None
            raise Unavailable("private /data/path db-password owner-token")

    async def _run(self, *args):
        self.calls.append(args)
        if args == ("--version",):
            return self.version
        assert args[-1] == "--json"
        data = await self.execute(args[:-1])
        return json.dumps(data)

    async def execute(self, args):
        if args == ("whoami",):
            return {"transport": self.transport}
        if args[:3] == ("sources", "writer", "status"):
            self.interrupt("status")
            return {"selected_brain": "host", "enabled": True, "mode": self.mode,
                    "brain_id": self.brain, "host_id": self.host, "local_host_id": self.host,
                    "bindings": [b for s, b in self.bindings.items() if len(args) == 3 or args[3] == s]}
        if args == ("sources", "list"):
            return {"sources": list(self.sources.values())}
        if args[:2] == ("sources", "add"):
            source, path, request = args[2], args[4], args[7]
            assert args[3] == "--path" and args[5:7] == ("--no-federated", "--request-id")
            assert Path(path).is_dir() and Path(path).name == request
            if args[8:] == ("--dry-run",):
                return self.receipts.get(request, {"dry_run": True, "operation": "add"})
            assert len(args) == 8 and source not in self.sources
            self.interrupt("before_add")
            await asyncio.sleep(self.delay)
            self.sources[source] = {"id": source, "local_path": path, "federated": False,
                                    "archived": False, "mirror_read_only": False}
            incarnation, worktree = uid(), uid()
            marker = Path(path) / ".gbrain-owner.json"
            marker.write_text(json.dumps({"version": 1, "root": path, "brainId": self.brain,
                                          "worktreeId": worktree, "inode": str(Path(path).stat().st_ino)}))
            marker.chmod(0o600)
            self.bindings[source] = {"source_id": source, "local_path": path, "relative_path": "",
                                     "source_incarnation": incarnation, "owner_host_id": self.host,
                                     "worktree_id": worktree, "state": "active"}
            self.receipts[request] = {
                "state": "committed", "operation": "add", "request_id": request,
                "source_id": source, "source_incarnation": incarnation,
                "local_path": path, "config": {"federated": False},
            }
            self.interrupt("after_add")
            return self.receipts[request]
        if args == ("auth", "clients"):
            return {"clients": [c["row"] for c in self.clients.values()]}

        assert args[:2] == ("mcp", "grant") and args[3:5] == ("--harness", "generic")
        assert args[-4:-1] == ("--url", self.endpoint, "--credentials-out")
        name, output = args[2], Path(args[-1])
        assert not output.exists()
        if args[5] == "--resume":
            assert args[5:-4] == ("--resume", "--client", self.clients[name]["row"]["client_id"])
        else:
            source = args[10]
            assert args[5:-4] == ("--profile", "memory-writer", "--skills", "memory-only",
                                   "--source", source, "--federated-read", source)
            assert source in self.sources and name not in self.clients
            self.interrupt("before_grant")
            client = "gbrain_cl_" + secrets.token_hex(32)
            self.clients[name] = {
                "row": {"client_id": client, "client_name": name, "source_id": source,
                        "federated_read": [source], "revoked": False, "revoked_at": None},
                "secret": "gbrain_cs_" + secrets.token_hex(32),
            }
            self.interrupt("after_grant")
        record = self.clients[name]
        client, source = record["row"]["client_id"], record["row"]["source_id"]
        grant = {
            "clientId": client, "clientName": name, "sourceId": source, "federatedRead": [source],
            "revoked": False, "sourcesNone": False, "readShared": False, "profile": "memory-writer",
            "surface": "full", "scopes": ["read", "write"], "boundTools": None,
            "boundSlugPrefixes": None, "allowedOperations": [
                "whoami", "sources_list", "request_tools", "get_page", "put_page", "delete_page",
                "get_write_request", "recall", "query", "search", "remember", "forget",
            ], **self.overrides,
        }
        data = {
            "version": 1, "mcp_url": self.endpoint, "issuer_url": self.endpoint[:-4],
            "source_id": source, "client_id": client, "client_secret": record["secret"],
            "profile": "memory-writer", "harness": "generic", "access_token": "omit-this",
            "shared_skills": {"follow": False, "source_ids": [source]}, **self.handoff_changes,
        }
        output.write_text(json.dumps(data), encoding="utf-8")
        output.chmod(0o600)
        self.outputs.append(output)
        self.interrupt("after_output")
        return {"status": "granted", "grant": grant, "credential_file": str(output)}
