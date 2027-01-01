# Chatlas on TrueNAS with GBrain 0.60.886.0

This guide applies to an x86_64 TrueNAS custom app running the pinned GBrain executable from `/data/bin/gbrain`. The app mounts `/mnt/AI/gbrain/config/runtime` as `/data` and runs as UID and GID 568. The provisioner shares this directory. Keep the original executable for the provisioner and rollback. No database migration, token replacement or import is part of this procedure.

## Prepare a separate binary

The build adds a read operation to the pinned GBrain release. The stock binary stays where it is. Rebuild and retest the extension before upgrading GBrain. For an existing verified package, skip to the staging step.

Start in the disposable GBrain checkout after following the [source installation and isolated tests](README.md#build-and-verify-in-isolation). Use the release compiler Bun 1.4.4. This example follows [the upstream release workflow](https://github.com/garrytan/gbrain/blob/df9eb719e9fb884582f237415c5c95ee5a5f3040/.github/workflows/release.yml). Keep the package outside the repository.

```sh
set -eu
(cd admin && bun install --frozen-lockfile --ignore-scripts)
bun run build:admin
name=gbrain-chatlas-0.60.886.0
bun build --compile --bytecode --format=esm --no-compile-autoload-bunfig \
  --no-compile-autoload-dotenv --define GBRAIN_DOTENV_AUTOLOAD_OFF=true \
  --define GBRAIN_BUILD_COMMIT='"df9eb719e9fb884582f237415c5c95ee5a5f3040"' \
  --target=bun-linux-x64 --outfile bin/gbrain-chatlas \
  src/cli.ts src/core/skills/resolver/hook-worker.ts
bin/gbrain-chatlas --version
bin/gbrain-chatlas --tools-json | grep -F '"chatlas_neighbors"' >/dev/null
bun scripts/native/verify.ts
bun scripts/native/compiled-smoke.ts --binary bin/gbrain-chatlas
bun scripts/native/cli-persistence-smoke.ts --binary bin/gbrain-chatlas
bun scripts/native/compiled-admin-smoke.ts --binary bin/gbrain-chatlas
pkg="$work/GBrain-Chatlas-0.60.886.0"
mkdir "$pkg"
cp LICENSE "$pkg/GBrain-LICENSE.txt"
xz -4 -T3 -c bin/gbrain-chatlas > "$pkg/$name.xz"
xz -t "$pkg/$name.xz"
(cd "$pkg" && sha256sum "$name.xz") > "$pkg/SHA256SUMS"
sha256sum bin/gbrain-chatlas | sed "s|  .*|  $name|" >> "$pkg/SHA256SUMS"
```

## Stage and verify

Keep a private copy of the app YAML and a current database backup. TrueNAS app rollback does not restore host path contents. The [TrueNAS Apps reference](https://www.truenas.com/docs/scale/25.10/scaleuireference/apps/) covers app edits and rollback. Upload the compressed file and license into a new `GBrain-Chatlas-0.60.886.0` folder on an existing SMB share named `shared`. Keep the database, runtime, credentials and provisioner state off the share.

Run the following from **System → Shell**. Get the expected checksums from the **local** build's `SHA256SUMS` over a trusted channel. Substitute the compressed checksum for `ARCHIVE_SHA` and the executable checksum for `BINARY_SHA`. The script resolves the [SMB path](https://api.truenas.com/v25.10.0/api_methods_sharing.smb.query.html), checks the copied archive before decompression, then verifies the executable before running it as the app user. It stops if the target already exists. The server continues to run its current binary.

```sh
sudo bash <<'STAGE'
set -euo pipefail
share=$(midclt call sharing.smb.query | python3 -c 'import sys,json; [p]=[s["path"] for s in json.load(sys.stdin) if s["name"].lower()=="shared"]; print(p)')
name=gbrain-chatlas-0.60.886.0
bin=/mnt/AI/gbrain/config/runtime/bin
test -x "$bin/gbrain"
test ! -e "$bin/$name" && test ! -L "$bin/$name" || { echo 'Already staged. Stop here.'; exit 1; }
tmp=$(mktemp -d /mnt/AI/gbrain/config/.chatlas.XXXXXXXX)
trap 'rm -f -- "$tmp/archive.xz" "$tmp/binary" && rmdir "$tmp"' EXIT
cd "$tmp"
cp "$share/GBrain-Chatlas-0.60.886.0/$name.xz" archive.xz
echo 'ARCHIVE_SHA  archive.xz' | sha256sum -c -
xz -dc archive.xz > binary
echo 'BINARY_SHA  binary' | sha256sum -c -
install -o root -g root -m 0755 binary "$bin/$name"
cd /
docker exec ix-gbrain-gbrain-1 "/data/bin/$name" --version
docker exec ix-gbrain-gbrain-1 "/data/bin/$name" --tools-json | grep -F '"chatlas_neighbors"' >/dev/null
echo 'Extension found. Ready to switch.'
STAGE
```

Continue only after both checksums show `OK`, the version is `gbrain 0.60.886.0` and the extension is found.

## Switch the app

Wait for transfers to finish. Go to **Apps → gbrain → Edit**. In the service command replace just the line that starts the server. Keep the leading spaces, trailing backslash and every existing flag on the following lines.

The original line is

```sh
        exec /data/bin/gbrain serve \
```

The new line is

```sh
        exec /data/bin/gbrain-chatlas-0.60.886.0 serve \
```

Leave the stock installer check, mount, network, public URL, model settings and provisioner alone. Save and wait for **Running**. Expect a short interruption. Confirm the executable path in **System → Shell**.

```sh
sudo docker exec ix-gbrain-gbrain-1 sh -c 'for p in /proc/[0-9]*/exe; do readlink "$p"; done | grep /data/bin/gbrain | sort -u'
```

Look for `/data/bin/gbrain-chatlas-0.60.886.0`. Both executables report the same release number.

## Verify in Chatlas

Open the updated desktop and select **Memory map → Knowledge**. Choose the current project, open the source count and select **Check connections**. Use **Refresh memories** to repeat the read after a configuration change. The lower status shows the page checks, then ranked messages and embedding coverage. The first pass through a large archive takes time. You can pause and resume between batches. If a session expires, refresh.

- Solid lines show similarity between the selected project's currently eligible pages. GBrain uses its own embedding index. On a 2,048-dimensional installation the compatible halfvec index can select candidates. Full stored vectors supply the cosine scores.
- Dotted lines represent existing visible links. An empty graph is valid even with full embedding coverage. Chatlas never writes a link to fill a gap.
- **By reply** follows the imported branches. Optional agent analysis requires a reviewed request.

If the executable path is correct but the operation is unavailable, check that Chatlas is connected to that server, then review the existing [grant and operation-list checks](README.md#deployment-and-rollback). Never paste a token or an environment file into chat. Keep the existing grant when the new read already works.

## Roll back

In **Apps → gbrain → Edit**, restore the original launch line shown above and save. Verify `/data/bin/gbrain` with the process check. Recheck the connection in Chatlas. The versioned binary may remain unused. Switching the launch line leaves existing conversations, embeddings, permissions and stored graph links in place.
