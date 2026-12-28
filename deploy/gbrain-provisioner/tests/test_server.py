import asyncio
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import replace
import io
import json
import os
from pathlib import Path
from types import SimpleNamespace
import secrets
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from fixture import Fixture, uid
from owner import Conflict, Diagnostic, Owner, OwnerFailure, Unavailable
from provisioner import Config, PERSONAL, Provisioner
import server


class Tests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        mask = os.umask(0o077)
        self.addCleanup(os.umask, mask)
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        state, home = self.root / "state", self.root / "home"
        state.mkdir()
        home.mkdir()
        self.workspace, self.other, self.project = uid(), uid(), uid()
        self.cfg = Config("https://brain.example/mcp", (self.workspace, self.other),
                          "/provision", state, home / "sources", home, home / "gbrain")
        self.cli = Fixture(self.cfg)
        self.payload = {"version": 1, "mcp_endpoint": self.cfg.endpoint,
                        "access": "single_source_read_write", "federated": False}
        await self.start(initialize=True)
        self.token = self.read_token(self.workspace)

    def read_token(self, workspace):
        return (self.cfg.state / f"{workspace}.token").read_text("ascii").strip()

    async def start(self, initialize=False):
        self.service = Provisioner(self.cfg, self.cli)
        await self.service.open(initialize=initialize)
        self.addCleanup(self.service.db.close)
        self.listener = await asyncio.start_server(
            server.Handler(self.service).handle, "127.0.0.1", 0, limit=16384)
        self.addCleanup(self.listener.close)
        self.port = self.listener.sockets[0].getsockname()[1]

    async def restart(self):
        self.listener.close()
        await self.listener.wait_closed()
        self.service.db.close()
        await self.start()

    async def call(self, *, workspace=None, project=None, token=None, method="PUT",
                   path=None, body=None, headers=None, extra="", disconnect=False):
        workspace = workspace or self.workspace
        project = project or self.project
        root = f"{self.cfg.prefix}/v1/workspaces/{workspace}"
        if path is None:
            path = root + ("/capabilities" if method == "GET" else f"/projects/{project}/source")
        if body is None:
            body = b"" if method == "GET" else json.dumps(self.payload).encode()
        if isinstance(body, dict):
            body = json.dumps(body).encode()
        fields = {"Host": "localhost", "Accept": "application/json",
                  "Authorization": "Bearer " + (self.token if token is None else token)}
        if method != "GET":
            fields.update({"Content-Type": "application/json",
                           "Idempotency-Key": f"chatlas-{workspace}-{project}"})
        fields["Content-Length"] = str(len(body))
        fields.update(headers or {})
        wire = f"{method} {path} HTTP/1.1\r\n" + "".join(
            f"{k}: {v}\r\n" for k, v in fields.items() if v is not None)
        reader, writer = await asyncio.open_connection("127.0.0.1", self.port)
        writer.write((wire + extra + "\r\n").encode() + body)
        await writer.drain()
        if disconnect:
            writer.close()
            await writer.wait_closed()
            return
        try:
            response = await asyncio.wait_for(reader.read(), 4)
        finally:
            writer.close()
            await writer.wait_closed()
        head, raw = response.split(b"\r\n\r\n")
        self.response_headers = head
        self.assertIn(b"Cache-Control: no-store", head)
        self.assertIn(b"Content-Type: application/json", head)
        self.assertIn(f"Content-Length: {len(raw)}".encode(), head)
        self.assertLessEqual(len(raw), 32768)
        status = int(head.split()[1])
        if status >= 400:
            self.assertEqual(json.loads(raw), {"error": {"code": server.ERRORS[status]}})
        return status, json.loads(raw.decode())

    async def test_discovery_and_authorization_before_lookup(self):
        self.cli.calls.clear()
        self.assertEqual(await self.call(method="GET"), (200, {
            "version": 1, "workspace_id": self.workspace, "mcp_endpoint": self.cfg.endpoint,
            "capabilities": ["project_sources"]}))
        for method in ("GET", "PUT"):
            for auth in (None, "", "Basic " + self.token, "Bearer wrong", self.token):
                status, _ = await self.call(method=method, headers={"Authorization": auth})
                self.assertEqual(status, 401)
            for workspace in (self.other, uid()):
                status, _ = await self.call(method=method, workspace=workspace)
                self.assertEqual(status, 403)
        self.assertEqual(self.cli.calls, [])
        self.assertEqual(self.service.db.execute("SELECT count(*) FROM projects").fetchone()[0], 0)

    async def test_root_route_and_allowlist_change(self):
        self.cfg = replace(self.cfg, prefix="")
        await self.restart()
        self.assertEqual((await self.call(method="GET"))[0], 200)
        status, original = await self.call()
        self.assertEqual(status, 201)
        self.cfg = replace(self.cfg, workspaces=(self.other,))
        await self.restart()
        self.cli.calls.clear()
        self.assertEqual((await self.call())[0], 401)
        self.assertEqual((await self.call(token=self.read_token(self.other)))[0], 403)
        self.assertFalse(self.cli.calls)
        self.cfg = replace(self.cfg, workspaces=(self.workspace,))
        await self.restart()
        self.assertEqual(await self.call(), (200, original))

    async def test_malformed_input_has_no_effects(self):
        self.cli.calls.clear()
        root = f"/provision/v1/workspaces/{self.workspace}"
        for suffix in ("?secret=hidden", "#frag", "/", "//", "/../other", "%0a"):
            self.assertEqual((await self.call(method="GET", path=root+"/capabilities"+suffix))[0], 404)
        for project in ("personal", "../", "x;echo", self.project.upper(), uid().replace("-", "")):
            self.assertEqual((await self.call(project=project))[0], 404)
        self.assertEqual((await self.call(project=PERSONAL))[0], 400)
        self.assertEqual((await self.call(method="POST"))[0], 404)
        self.assertEqual((await self.call(method="GET", body=b"{}"))[0], 400)
        for headers in ({"Accept": None}, {"Idempotency-Key": None}, {"Idempotency-Key": "other"},
                        {"Content-Type": "text/plain"}, {"Transfer-Encoding": "chunked"},
                        {"Cookie": "test"}, {"Content-Length": "-1"}, {"Content-Length": "9000"}):
            self.assertEqual((await self.call(headers=headers))[0], 400)
        for extra in ("authorization: Bearer other\r\n", "Content-Length: 1\r\n",
                      " Idempotency-Key: second\r\n", "foo\r\n"):
            self.assertEqual((await self.call(extra=extra))[0], 400)
        for raw in (b"", b"\xff", b"[]", b"null", b"{}",
                    json.dumps(self.payload).replace("{", '{"version":1,').encode(),
                    b"[" * 1900 + b"]" * 1900):
            self.assertEqual((await self.call(body=raw))[0], 400)
        for change in ({"access": "admin"}, {"version": True}, {"version": 1.0},
                       {"version": 2}, {"federated": 0}, {"federated": True}, {"path": "/etc"},
                       {"mcp_endpoint": None}, {"source_id": "default"}, {"cmd": "whoami"}):
            self.assertEqual((await self.call(body={**self.payload, **change}))[0], 400)
        for endpoint in ("https://other.example/mcp", self.cfg.endpoint + "/"):
            response = await self.call(body={**self.payload, "mcp_endpoint": endpoint})
            self.assertEqual(response[0], 409)
        self.assertFalse(self.cli.calls)

    async def test_isolated_sources_and_exact_response(self):
        status, first = await self.call()
        self.assertEqual(status, 201)
        _, second = await self.call(project=uid())
        _, third = await self.call(workspace=self.other, token=self.read_token(self.other))
        self.assertEqual(len({r["source_id"] for r in (first, second, third)}), 3)
        self.assertEqual(len({r["credential"]["client_secret"] for r in (first, second, third)}), 3)
        self.assertEqual(len({s["local_path"] for s in self.cli.sources.values()}), 3)
        self.assertEqual(first, {"version": 1, "mcp_endpoint": self.cfg.endpoint, "federated": False,
                                 "workspace_id": self.workspace, "project_id": self.project,
                                 "source_id": first["source_id"], "credential": first["credential"]})
        self.assertRegex(first["source_id"], r"^cl-[a-f0-9]{28}$")
        for response in (first, second, third):
            cred = response["credential"]
            self.assertEqual(set(cred), {"type", "client_id", "client_secret"})
            self.assertEqual(cred["type"], "oauth")
            row = next(c["row"] for c in self.cli.clients.values()
                       if c["row"]["client_id"] == cred["client_id"])
            self.assertEqual(row["source_id"], response["source_id"])
            self.assertEqual(row["federated_read"], [response["source_id"]])
            self.assertFalse(self.cli.sources[row["source_id"]]["federated"])
            self.assertNotIn(self.token, json.dumps(response))
            self.assertNotIn(cred["client_secret"].encode(),
                             (self.cfg.state / "assignments.sqlite3").read_bytes())
        self.assertFalse(any(p.exists() for p in self.cli.outputs))
        self.assertNotIn(self.token, str(self.cli.calls))

    async def test_concurrent_put_restart_and_lost_response(self):
        # Synchronize after HTTP parsing so a slow socket cannot arrive after
        # the fast fake CLI already finished and legitimately trigger a resume.
        barrier = asyncio.Barrier(8)
        ensure = self.service.ensure

        async def simultaneous(*key):
            await barrier.wait()
            return await ensure(*key)

        with patch.object(self.service, "ensure", simultaneous):
            replies = await asyncio.gather(*(self.call() for _ in range(8)))
        self.assertEqual(sorted(r[0] for r in replies), [200] * 7 + [201])
        self.assertTrue(all(r[1] == replies[0][1] for r in replies))
        self.assertEqual(len(self.cli.outputs), 1)
        await self.restart()
        self.assertEqual(await self.call(), (200, replies[0][1]))
        self.assertEqual(len(self.cli.clients), 1)
        self.assertEqual(len(self.cli.receipts), 1)
        other = uid()
        await self.call(project=other, disconnect=True)
        # Wait for the original disconnected operation to finish.
        async with asyncio.timeout(2):
            while len(self.cli.clients) != 2 or self.service.pending:
                await asyncio.sleep(.01)
        self.assertEqual((await self.call(project=other))[0], 200)
        self.assertEqual(len(self.cli.clients), 2)
        self.assertEqual(len(self.cli.receipts), 2)

    async def test_interruption_at_each_boundary(self):
        for stage in ("status", "before_add", "after_add", "before_grant", "after_grant", "after_output"):
            with self.subTest(stage=stage):
                self.project = uid()
                self.cli.failure = stage
                before = len(self.cli.clients)
                with redirect_stderr(io.StringIO()) as err, redirect_stdout(io.StringIO()) as out:
                    self.assertEqual((await self.call())[0], 503)
                self.assertEqual(err.getvalue()+out.getvalue(), "")
                if stage == "status":
                    self.assertNotIn(b"X-Chatlas-Provision-Issue:", self.response_headers)
                else:
                    label = b"source-registration" if stage.endswith("_add") else b"client-grant"
                    self.assertIn(b"X-Chatlas-Provision-Issue: " + label, self.response_headers)
                self.assertNotIn(b"owner-token", self.response_headers)
                await self.restart()
                status, reply = await self.call()
                self.assertNotIn(b"X-Chatlas-Provision-Issue:", self.response_headers)
                self.assertEqual(status, 201 if stage == "status" else 200)
                self.assertEqual(await self.call(), (200, reply))
                self.assertEqual(len(self.cli.sources), before+1)
                self.assertEqual(len(self.cli.clients), before+1)
                self.assertFalse(any(p.exists() for p in self.cli.outputs))

    async def test_source_failures_only_expose_fixed_diagnostics(self):
        # Exercise the actual subprocess adapter for add. The rest of the
        # owner is simulated, so this cannot register sources or issue grants.
        cli = Owner(self.cfg.executable, self.cfg.home, self.cfg.endpoint)
        self.cli.add = cli.add
        for output, exit_code, expected in (
            ('{"code":"write_pending","message":"private path"}', 1, b"source-pending"),
            ('{"state":"recovering"}', 0, b"source-pending"),
            ('{"write_error":"overlapping_path"}', 1, b"source-binding"),
            ('{"reason":"EACCES"}', 1, b"source-access"),
            ('{"error":"internal_error","message":"Cannot load the native writer lock addon (private path)"}',
             1, b"source-lock-addon"),
            ('{"code":"private-token","message":"write_pending"}', 1, b"source-registration"),
            ('{"code":"EACCES","code":"private-token"}', 1, b"source-registration"),
            ('malformed private receipt', 0, b"source-receipt"),
        ):
            with self.subTest(expected=expected):
                self.cfg.executable.write_text(
                    f"#!/bin/sh\nprintf '%s' '{output}'\nprintf 'private error' >&2\nexit {exit_code}\n")
                self.cfg.executable.chmod(0o700)
                self.assertEqual((await self.call())[0], 503)
                self.assertIn(b"X-Chatlas-Provision-Issue: "+expected, self.response_headers)
                self.assertNotIn(b"private", self.response_headers)
        self.assertFalse(self.cli.clients)
        self.assertEqual(self.service.db.execute("SELECT count(*) FROM projects").fetchone()[0], 1)
        self.assertEqual(len(list(self.cfg.sources.iterdir())), 1)

    async def test_noexec_tmp_uses_private_cli_scratch_and_preserves_grant_tmpfs(self):
        cli = Owner(self.cfg.executable, self.cfg.home, self.cfg.endpoint)
        self.cfg.executable.write_text(
            '#!/bin/sh\n'
            'if test -z "$TMPDIR"; then echo default; exit 0; fi\n'
            'test "$HOME" = "$GBRAIN_HOME" && test "$(stat -c %a "$TMPDIR")" = 700 || exit 2\n'
            'echo "$TMPDIR"\ntouch "$TMPDIR/lock.node"\n'
            'if test "$1" = fail; then exit 1; fi\n')
        self.cfg.executable.chmod(0o700)
        before = tempfile.gettempdir()
        def flags(path):
            return SimpleNamespace(f_flag=os.ST_NOEXEC if str(path) == "/tmp" else 0)
        with patch.object(os, "statvfs", side_effect=flags):
            first, second = await asyncio.gather(cli._run("first"), cli._run("second"))
            self.assertNotEqual(first, second)
            for path in (Path(first.strip()), Path(second.strip())):
                self.assertEqual(path.parent, self.cfg.home)
                self.assertFalse(path.exists())
            with self.assertRaises(Unavailable):
                await cli._run("fail")
            self.assertFalse(list(self.cfg.home.glob(".chatlas-cli-*")))
            self.assertEqual(tempfile.gettempdir(), before)
        with patch.object(os, "statvfs", return_value=SimpleNamespace(f_flag=0)):
            self.assertEqual((await cli._run("normal")).strip(), "default")
        with patch.object(os, "statvfs", return_value=SimpleNamespace(f_flag=os.ST_NOEXEC)):
            with self.assertRaises(OwnerFailure) as problem:
                await cli._run("blocked")
            self.assertIs(problem.exception.diagnostic, Diagnostic.LOCK_ADDON)

    async def test_timeout_and_retry(self):
        self.cli.delay = 1
        with patch.object(server, "TIMEOUT", .2):
            replies = await asyncio.gather(self.call(), self.call())
            self.assertEqual([r[0] for r in replies], [408, 408])
        self.cli.delay = 0
        self.assertEqual((await self.call())[0], 200)
        requests = [a[7] for a in self.cli.calls if a[:2] == ("sources", "add")]
        self.assertEqual(len(set(requests)), 1)
        self.assertEqual(len(self.cli.clients), 1)

    async def test_occupied_source_without_proof_is_never_adopted(self):
        self.cli.failure = "after_add"
        self.assertEqual((await self.call())[0], 503)
        receipt = self.cli.receipts.popitem()
        self.assertEqual((await self.call())[0], 409)
        self.assertFalse(self.cli.clients)
        # Even a genuine receipt on the host does not permit adoption after
        # local state loss. Another deployment has no matching private intent.
        self.cli.receipts[receipt[0]] = receipt[1]
        self.service.db.execute("DELETE FROM projects")
        self.assertEqual((await self.call())[0], 409)
        self.assertFalse(self.cli.clients)
        adds = [a for a in self.cli.calls if a[:2] == ("sources", "add")]
        self.assertEqual(len(adds), 2)
        self.assertIn("--dry-run", adds[1])

    async def test_source_and_owner_drift(self):
        _, result = await self.call()
        source = result["source_id"]
        entry = self.cli.sources[source]
        binding = self.cli.bindings[source]
        for record, change in (
            (entry, {"federated": True}), (entry, {"archived": True}),
            (entry, {"local_path": "/elsewhere"}), (entry, {"mirror_read_only": True}),
            (binding, {"owner_host_id": uid()}), (binding, {"source_incarnation": uid()}),
            (binding, {"relative_path": "other"}), (binding, {"state": "pending"}),
            (binding, {"worktree_id": uid()}),
        ):
            with patch.dict(record, change):
                self.assertEqual((await self.call())[0], 409)
        with patch.object(self.cli, "brain", uid()):
            self.assertEqual((await self.call())[0], 409)
        with patch.object(self.cli, "mode", "classic"):
            self.assertEqual((await self.call())[0], 409)
        path = Path(entry["local_path"])
        old = self.root / "original"
        path.rename(old)
        path.mkdir()
        self.assertEqual((await self.call())[0], 409)
        marker = ".gbrain-owner.json"
        (path / marker).write_bytes((old / marker).read_bytes())
        self.assertEqual((await self.call())[0], 409)
        self.cli.bindings.clear()
        self.cli.sources.clear()
        self.assertEqual((await self.call())[0], 409)
        self.assertEqual(len(self.cli.receipts), 1)

    async def test_grant_validation_and_no_rotation(self):
        for change in (
            {"scopes": ["read"]}, {"scopes": ["read", "write", "admin"]},
            {"federatedRead": ["*"]}, {"sourceId": "default"}, {"readShared": True},
            {"federatedRead": []}, {"revoked": True}, {"surface": "starter"},
            {"allowedOperations": ["get_page"]}, {"clientName": "foreign"},
        ):
            with patch.dict(self.cli.overrides, change):
                self.assertEqual((await self.call())[0], 409)
        for change in (
            {"client_secret": self.token}, {"client_secret": "db-password"},
            {"client_id": "wrong"}, {"mcp_url": "https://other.example/mcp"},
            {"issuer_url": "https://other.example"}, {"source_id": "default"},
        ):
            with patch.dict(self.cli.handoff_changes, change):
                self.assertEqual((await self.call())[0], 409)
        _, good = await self.call()
        record = next(iter(self.cli.clients.values()))
        for change in ({"revoked": True}, {"client_id": "gbrain_cl_" + secrets.token_hex(32)},
                       {"source_id": "another"}, {"federated_read": ["default"]}):
            with patch.dict(record["row"], change):
                self.assertEqual((await self.call())[0], 409)
        with patch.dict(record, {"secret": "gbrain_cs_" + secrets.token_hex(32)}):
            self.assertEqual((await self.call())[0], 409)
        with patch.object(self.cli, "clients", {}):
            self.assertEqual((await self.call())[0], 409)
            self.assertFalse(self.cli.clients)
        self.assertEqual(await self.call(), (200, good))
        self.assertEqual(sum(a[:2] == ("mcp", "grant") and "--resume" not in a
                             for a in self.cli.calls), 1)

    async def test_conflicting_principal_after_interrupted_grant(self):
        self.cli.failure = "after_grant"
        self.assertEqual((await self.call())[0], 503)
        row = next(iter(self.cli.clients.values()))["row"]
        with patch.dict(row, {"client_name": "someone-else"}):
            self.assertEqual((await self.call())[0], 409)
        with patch.dict(self.cli.clients, {"other": {"row": row}}):
            self.assertEqual((await self.call())[0], 409)
        self.assertEqual(len(self.cli.outputs), 0)
        self.assertEqual(len(self.cli.clients), 1)

    async def test_configuration_and_exclusive_deployment(self):
        for endpoint in ("http://brain.example/mcp", "https://a@brain.example/mcp",
                         "https://brain.example/mcp?x", "https://brain.example/mcp/",
                         "https://brain.example:443/mcp", "https://brain.example/path/mcp"):
            with self.assertRaises(Conflict):
                replace(self.cfg, endpoint=endpoint)
        for change in ({"workspaces": ()}, {"workspaces": ("*",)}, {"prefix": "/mcp"},
                       {"prefix": "/../"}, {"sources": self.cfg.state}, {"prefix": "/a/"}):
            with self.assertRaises(Conflict):
                replace(self.cfg, **change)
        for field, value in (("transport", "oauth"), ("mode", "classic"),
                             ("version", "gbrain 0.60.886.1")):
            with patch.object(self.cli, field, value), self.assertRaises(Conflict):
                await self.cli.check()
        second = Provisioner(self.cfg, self.cli)
        with self.assertRaises(sqlite3.OperationalError):
            await second.open()
        second.db.close()
        self.service.db.close()
        for change in ({"endpoint": "https://other.example/mcp"}, {}):
            other = Provisioner(replace(self.cfg, **change), self.cli)
            with patch.object(self.cli, "brain", self.cli.brain if change else uid()):
                with self.assertRaises(Conflict):
                    await other.open()
            other.db.close()
        await self.start(initialize=True)
        self.assertEqual(self.read_token(self.workspace), self.token)
        self.assertNotEqual(self.read_token(self.other), self.token)

    @unittest.skipUnless(os.name == "posix", "Linux filesystem and subprocess protections")
    async def test_private_files_and_subprocess_redaction(self):
        token = self.cfg.state / f"{self.workspace}.token"
        for path in (token, self.cfg.state / "assignments.sqlite3"):
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.service.db.close()
        token.chmod(0o644)
        service = Provisioner(self.cfg, self.cli)
        with self.assertRaises(Conflict):
            await service.open()
        service.db.close()
        token.chmod(0o600)
        await self.restart()
        (self.cfg.home / ".gbrain").mkdir()
        env = self.cfg.home / ".gbrain" / ".env"
        env.write_text("GBRAIN_ADMIN_BOOTSTRAP_TOKEN=owner-token")
        self.assertEqual((await self.call())[0], 409)
        self.assertFalse(self.cli.clients)
        self.assertFalse(self.cli.sources)
        env.write_text("# GBRAIN_ADMIN_BOOTSTRAP_TOKEN is absent\n")

        self.cfg.executable.write_text(
            "#!/bin/sh\nprintf 'sensitive stdout'\nprintf 'sensitive stderr' >&2\nexit 1\n")
        self.cfg.executable.chmod(0o700)
        self.service.owner = Owner(self.cfg.executable, self.cfg.home, self.cfg.endpoint)
        with redirect_stderr(io.StringIO()) as err, redirect_stdout(io.StringIO()) as out:
            self.assertEqual((await self.call())[0], 503)
        self.assertEqual(err.getvalue()+out.getvalue(), "")
        self.cfg.executable.write_text("#!/bin/sh\nsleep 10\n")
        with patch.object(server, "TIMEOUT", .1):
            self.assertEqual((await self.call())[0], 408)
