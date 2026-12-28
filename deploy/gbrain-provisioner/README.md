# Chatlas GBrain provisioner

This optional owner-side service implements the [two Chatlas provisioning routes](../../docs/chatlas/MEMORY.md#nas-provisioning-api-contract). It issues one OAuth client per project. Each client reads and writes exactly one non-federated source. The service uses Python 3.11+ with SQLite and the local **GBrain v0.60.886.0** executable. It has no Python packages to install.

## Install on TrueNAS SCALE 25.10

1. Copy this directory to `/mnt/AI/gbrain/config/provisioner` on the NAS. Keep the code operator-owned and readable by UID 568. The [Compose file](compose.yaml) uses the existing runtime at `/mnt/AI/gbrain/config/runtime` and external network `ix-gbrain-postgres_default`. Both GBrain containers must see the same writable runtime as `/data`. Use a separate private local dataset or directory for state. Keep it off SMB/NFS shares and check inherited ACLs.

   ```sh
   cd /mnt/AI/gbrain/config/provisioner
   install -d -o 568 -g 568 -m 0700 /mnt/AI/gbrain/config/provisioner-state
   cp -n provisioner.env.example provisioner.env
   ```

2. Edit `provisioner.env`. Set `CHATLAS_MCP_ENDPOINT` to the exact saved HTTPS origin plus `/mcp`. Set `CHATLAS_WORKSPACES` to the comma-separated IDs from **Settings → Connections → GBrain → Project source provisioning**. Leave `CHATLAS_PREFIX` empty for a dedicated HTTPS port. If a proxy preserves a prefix such as `/provision`, set it here too.

   The owner CLI must resolve the existing local managed brain from `/data/.gbrain`. Keep `GBRAIN_ADMIN_BOOTSTRAP_TOKEN` out of the provisioner's view of `/data/.gbrain/.env`. It switches the upstream command to HTTP administration. If needed, bind a private, filtered copy of that file read-only over it in this container alone. Keep database and owner credentials out of Compose and `provisioner.env`.

3. Initialize with the service stopped. This checks the version, owner and managed mode, binds the SQLite registry to this deployment, creates `/data/chatlas-projects` and writes one random 256-bit token per configured workspace. It creates no GBrain sources or grants.

   ```sh
   docker compose config --quiet
   docker compose run --rm --no-deps provisioner init
   docker compose up -d
   ```

   For a [TrueNAS-managed custom app](https://www.truenas.com/docs/scale/25.10/scaleuireference/apps/), run the first two commands, then use **Apps → Discover Apps → Install via YAML** with `compose.yaml` in place of `up -d`. Run one instance. Edit the YAML defaults for other mount locations, network, port or UID/GID.

4. Publish the loopback listener privately using [Tailscale Serve](https://tailscale.com/docs/reference/tailscale-cli/serve). For example, on the host with an unused HTTPS port, run `tailscale serve --bg --https=8443 http://127.0.0.1:3132`. Restrict access to the intended devices. The [loopback publish](https://docs.docker.com/engine/network/port-publishing/) still allows peers on the shared Docker network to reach the container. Trust only the intended containers there. Disable proxy header and body logging.

5. Securely copy the contents of `/mnt/AI/gbrain/config/provisioner-state/<workspace-uuid>.token` from a private administrator session into **Connect provisioning service** for that workspace. Use the HTTPS base shown by Serve, without `/mcp` or `/v1`. Never put a token in a URL, shell argument or log. Choose **Test and save provisioning**, then **Provision selected** on a disposable named project. Confirm the connection shows one source and synchronization is enabled.

The separate GBrain HTTPS origin must serve OAuth discovery, token exchange and MCP. Check that the server exposes the full tool surface, for example `--surface full --advertise verbs`. Chatlas independently checks identity, isolation and schemas before installation. This service never changes the running MCP server.

## Diagnose source registration

If **Test provisioning access** succeeds but source setup returns HTTP 503, run `sh diagnose.sh` on the Docker host or paste [this diagnostic](diagnose.sh) into the TrueNAS shell. It uses the running provisioner container. If several containers match, set `c` to its name first. The script checks the managed owner, counts project directories and ownership markers, and previews one empty directory with `sources add --dry-run`. It never requests a grant, changes the registry or prints raw CLI output.

A directory alone only shows that setup reached the filesystem. Check a false writable result against the service UID and dataset ACLs. A nonzero overlap count warrants checking the configured source root against registered directories. Keep the registry, request directories and ownership markers intact. A successful dry run checks the preview path only. It cannot verify a real commit or grant delivery.

The provisioner can include an [allowlisted diagnostic](../../docs/chatlas/MEMORY.md#nas-provisioning-api-contract) with an authenticated HTTP 503 response. Update `owner.py` and `server.py` together and restart the provisioner to enable these hints. Existing saved failures keep their original codes. A failed CLI response and its standard error stay off the wire and out of the logs.

If the error names the native writer lock add-on, check the [GBrain v0.60.886.0 loader](https://github.com/garrytan/gbrain/blob/v0.60.886.0/src/core/persistence/native-lock.ts#L94-L135). A compiled Linux release includes a native module for the host architecture and C library. The [registration path](https://github.com/garrytan/gbrain/blob/v0.60.886.0/src/core/persistence/source-lifecycle.ts#L302-L306) needs the add-on to take a lock after the preview returns. A load failure can happen even when the directory is writable and the `flock` command is installed. Leave the lock files and ownership checks in place.

On TrueNAS, the container's writable `/tmp` can have the `noexec` flag. When it does, the provisioner gives each owner CLI process a private, temporary `TMPDIR` under `GBRAIN_HOME` for loading native code. That runtime must allow executable mappings and be writable by the service account. The directory is removed when the process finishes. The grant handoff stays on the original private tmpfs. The Compose file, host mount options and service UID can stay unchanged.

For an existing deployment, keep `provisioner.env`, the runtime and the assignment registry in place. Back up the installed Python files, copy the updated `owner.py` and `server.py` into the mounted code directory, and restart only the provisioner. Run **Test provisioning access**, then retry a single failed project from the sidebar. A successful source assignment still needs a separate transfer preview and approval. There is no need to initialize a new registry or repeat the local import.

## Recovery and access

- Retry the same project after a timeout or lost reply. The service records a request UUID before [managed source creation](https://github.com/garrytan/gbrain/blob/v0.60.886.0/src/commands/sources-lifecycle.ts) and a random client name before the [owner grant](https://github.com/garrytan/gbrain/blob/v0.60.886.0/src/commands/mcp-provision.ts). The grant uses `generic`, `memory-writer`, `memory-only` and the same single ID for `--source` and `--federated-read`. Recovery verifies the original source incarnation and uses `--resume --client`. SQLite stores a secret fingerprint. GBrain keeps the renewable secret in its [private delivery journal](https://github.com/garrytan/gbrain/blob/v0.60.886.0/src/core/harness/delivery.ts). Temporary handoffs live on tmpfs.
- Back up the private state directory, the entire GBrain runtime including `.gbrain/credential-deliveries` and project directories, and PostgreSQL as a consistent set. Protect backups as credentials. On HTTP 409, check the endpoint, original mapping, source binding, client and journal. Restore matching state or resolve the conflict as the owner. Deleting the registry, replacing a source or reissuing a secret can break an existing assignment.
- To change workspace access, stop the service and edit the allowlist. Run `init` again for new workspaces, then recreate the container. Existing token files are preserved. Removing an ID disables its provisioning access after restart. Previously issued project grants remain valid until the owner revokes them separately.

## Isolated tests

Run `python3 -B -m unittest discover -s tests -v` from this directory on Linux. The tests use temporary state, synthetic credentials, a CLI fixture and loopback HTTP. They require no NAS, live GBrain or desktop profile.

For the optional release check, set `CHATLAS_TEST_GBRAIN` to the absolute path of the standalone Linux v0.60.886.0 binary for that command. This also creates a temporary PGLite brain with its own home, issues an actual grant, interrupts delivery and verifies recovery.
