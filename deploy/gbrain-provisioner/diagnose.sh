#!/bin/sh
# Run on the Docker host, or paste this block in the TrueNAS shell.
# Set c to the provisioner container name if automatic discovery is ambiguous.
if [ -z "${c:-}" ]; then
    c=$(sudo docker ps --filter label=com.docker.compose.service=provisioner --format '{{.Names}}')
fi
sudo docker exec -i "$c" python3 -B -E -s - <<'PY'
import asyncio, json, os, re, subprocess, uuid
from contextlib import nullcontext
from pathlib import Path
import owner as adapter
from owner import Owner, UUID, private
from provisioner import Config

# Emit only known codes and counts. CLI output can include secrets or private paths.
def report():
    cfg = Config.load()
    owner = Owner(cfg.executable, cfg.home, cfg.endpoint)
    restricted = bool(os.statvfs("/tmp").f_flag & os.ST_NOEXEC)
    supported = hasattr(adapter, "cli_temp")
    print("system tmp noexec", restricted, "private CLI fallback installed", supported)
    if restricted and not supported:
        print("check native lock add-on loading even if preview succeeds")
    if restricted and os.statvfs(cfg.home).f_flag & os.ST_NOEXEC:
        print("owner home is also noexec, check the provisioner mounts")
        return
    asyncio.run(asyncio.wait_for(owner.check(), 20))
    print("managed owner ok")
    private(cfg.sources, directory=True)
    folders = [p for p in cfg.sources.iterdir() if re.fullmatch(UUID, p.name)
               and not p.is_symlink() and p.is_dir()]
    print("folders", len(folders), "markers", sum((p / ".gbrain-owner.json").is_file() for p in folders))
    path = next((p for p in folders if not any(p.iterdir())), None)
    if path is None:
        print("no empty project directory for preview")
        return
    private(path, directory=True)
    rows = asyncio.run(asyncio.wait_for(owner._json("sources", "list"), 20))["sources"]
    roots = [Path(r["local_path"]).resolve() for r in rows if r.get("local_path")]
    print("writable", os.access(path, os.W_OK | os.X_OK),
          "overlapping sources", sum(path.is_relative_to(r) or r.is_relative_to(path) for r in roots))
    # Use a fresh preview ID. Replaying an old request could return a cached receipt.
    env = dict(HOME=str(cfg.home), GBRAIN_HOME=str(cfg.home), PATH="/usr/local/bin:/usr/bin:/bin",
               GBRAIN_HOOKS="0", GBRAIN_TELEMETRY_URL="")
    with (adapter.cli_temp(cfg.home) if supported else nullcontext(None)) as temp:
        if temp:
            private(Path(temp), directory=True)
            env["TMPDIR"] = temp
        result = subprocess.run([
            cfg.executable, "sources", "add", "cl-" + uuid.uuid4().hex[:28],
            "--path", str(path), "--no-federated", "--request-id", str(uuid.uuid4()), "--dry-run", "--json",
        ], cwd="/", env=env, stdin=subprocess.DEVNULL, capture_output=True, timeout=25)
    print("preview exit", result.returncode)
    if not result.returncode:
        print("dry run confirmed", json.loads(result.stdout).get("dry_run") is True)
        return
    output = (result.stdout + b"\n" + result.stderr).lower()
    codes = ("cannot load the native writer lock addon", "invalid_params", "overlapping_path", "topology_change_required", "not_a_git_repo",
             "duplicate_import", "source_id_taken", "foreign_ownership_marker", "write_error",
             "permission denied", "eacces", "eperm", "erofs", "read-only file system", "enospc",
             "enoent", "lock_timeout", "database_error", "connection refused", "unknown flag")
    print("diagnostic", ", ".join(k for k in codes if k.encode() in output) or "unclassified")

try:
    report()
except (TimeoutError, subprocess.TimeoutExpired):
    print("diagnostic timeout")
except Exception:
    print("diagnostic incomplete, check owner, directory permissions and CLI format locally")
PY
