"""Opt-in release check. Never open the configured owner home or a remote brain."""

import asyncio
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from uuid import uuid4

from owner import Owner, Unavailable
from provisioner import Config, Provisioner


@unittest.skipUnless(os.getenv("CHATLAS_TEST_GBRAIN"), "set CHATLAS_TEST_GBRAIN to a Linux release binary")
class ReleaseTest(unittest.IsolatedAsyncioTestCase):
    async def test_managed_creation_and_recovery(self):
        binary = Path(os.environ["CHATLAS_TEST_GBRAIN"])
        self.assertTrue(binary.is_absolute() and binary.is_file())
        mask = os.umask(0o077)
        self.addCleanup(os.umask, mask)
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name).resolve()
        home, state = root / "home", root / "state"
        home.mkdir()
        state.mkdir()
        workspace, project = str(uuid4()), str(uuid4())
        cfg = Config("http://127.0.0.1:3131/mcp", (workspace,), "", state, home / "sources",
                     home, binary)
        cli = Owner(binary, home, cfg.endpoint)
        async with asyncio.timeout(120):
            self.assertEqual((await cli._run("--version")).strip(), "gbrain 0.60.886.0")
            await cli._run("init", "--pglite", "--no-embedding", "--non-interactive", "--json")
            service = Provisioner(cfg, cli)
            await service.open(initialize=True)
            self.addCleanup(service.db.close)

            # Lose the return value after the real owner transaction but before
            # the SQLite client ID commit, then reconstruct the whole service.
            original_grant = cli.grant
            created = []

            async def lost_delivery(*args):
                created.append(await original_grant(*args))
                raise Unavailable()

            cli.grant = lost_delivery
            with self.assertRaises(Unavailable):
                await service.ensure(workspace, project)
            service.db.close()
            restarted = Provisioner(cfg, Owner(binary, home, cfg.endpoint))
            await restarted.open()
            self.addCleanup(restarted.db.close)
            status, result = await restarted.ensure(workspace, project)
            self.assertEqual(status, 200)
            self.assertTrue(len(created) == 1 and created[0] == result["credential"])
            self.assertTrue((await restarted.ensure(workspace, project)) == (200, result))
            self.assertEqual(sum(path.is_dir() for path in cfg.sources.iterdir()), 1)
            entries = await restarted.owner._json("sources", "list")
            self.assertEqual({r["id"] for r in entries["sources"]}, {"default", result["source_id"]})
            clients = await restarted.owner._json("auth", "clients")
            self.assertEqual(len(clients["clients"]), 1)
