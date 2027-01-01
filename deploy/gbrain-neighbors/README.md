# GBrain similarity support for Chatlas

**Optional server extension for GBrain 0.60.886.0.** Chatlas can browse completed transfers, search their text and trace reply branches without this extension. Topic lines require an authorized `chatlas_neighbors` read and usable stored GBrain text embeddings. Hybrid search rankings, agent answers and stored links do not supply those lines.

For a TrueNAS app that runs the pinned executable from a host dataset, follow the [side-by-side installation and rollback guide](TRUENAS.md). Building the desktop does not install the extension, change a grant or start a server. Use a separate disposable checkout and database for evaluation. Keep the current image, configuration, backups and exact prior grant settings available for rollback.

## Build and verify in isolation

The installer targets [GBrain commit df9eb71](https://github.com/garrytan/gbrain/tree/df9eb719e9fb884582f237415c5c95ee5a5f3040). It checks the package version and fingerprints of the operation registry and ranking helper, then adds one operation and regenerates the manifest and loaders. It refuses a second install over the same files. Use a fresh checkout if any check fails. There is no database migration.

Start in a Chatlas checkout with its Node dependencies installed. Use Node 24.24 and Bun. Set up the disposable work directory in a clean environment without database URLs, credentials or model provider keys.

```sh
chatlas=$(pwd)
work=$(mktemp -d)
mkdir "$work/home"
export HOME="$work/home"
export GBRAIN_HOME="$work/home"
unset DATABASE_URL GBRAIN_DATABASE_URL
git clone https://github.com/garrytan/gbrain.git "$work/gbrain"
git -C "$work/gbrain" checkout --detach df9eb719e9fb884582f237415c5c95ee5a5f3040
cd "$work/gbrain"
bun install --frozen-lockfile --ignore-scripts
node "$chatlas/deploy/gbrain-neighbors/install.mjs" "$PWD"
cp "$chatlas/deploy/gbrain-neighbors/chatlas-neighbors.test.ts" test/
cp "$chatlas/deploy/gbrain-neighbors/chatlas-neighbors-http.ts" test/
bun test test/chatlas-neighbors.test.ts
bun test/chatlas-neighbors-http.ts "$chatlas"
```

The first test compares scores against the in-memory PGLite engine's own vector search. It checks the manifest, source grants, grant revisions, missing embeddings, model mismatches, private and quarantined pages, deletions and stale content. The default numeric fixture needs no model. The second test starts a disposable GBrain MCP server on IPv4 loopback. The real Chatlas transport opens fresh connections for staging and ranking. It tests OAuth client credentials and a scoped read-only bearer token. Both expect three of four pages to have embeddings and a best cosine score near 0.8. Credentials travel to the test process over stdin.

To exercise the PostgreSQL driver and pgvector too, run the same test as an unprivileged user with `initdb` and `pg_ctl` on the path and the `vector`, `pg_trgm` and `pgcrypto` extensions available. This variant creates a fresh cluster on a private Unix socket with TCP disabled, checks the data directory before initializing GBrain, then stops and removes the fixture.

```sh
CHATLAS_TEST_PGVECTOR=1 bun test test/chatlas-neighbors.test.ts
CHATLAS_TEST_PGVECTOR=1 CHATLAS_TEST_WIDE=1 bun test test/chatlas-neighbors.test.ts
```

To repeat the comparison with local CPU embeddings, install the optional test dependency in the **temporary** directory. The first run downloads the public model. Only five synthetic examples are encoded. The script pads the vectors with zeros in the test database to preserve their cosine scores at its configured dimension.

```sh
cd "$work"
npm install --no-save --ignore-scripts @huggingface/transformers@3.8.1
cp "$chatlas/deploy/gbrain-neighbors/fixture.mjs" .
node fixture.mjs vectors.json
cd "$work/gbrain"
CHATLAS_VECTOR_FIXTURE="$work/vectors.json" bun test test/chatlas-neighbors.test.ts
```

## What the operation does

1. Chatlas inventories currently eligible, accepted messages for **one source**. The operation requires authenticated remote reads, permission to read pages, and access to that source. It accepts only Chatlas message page slugs, revisions, a random traversal ID and batch metadata.
2. Stage up to 128 references per request in order. Resolve exact revisions with GBrain's visibility, trust, safe-chunk, projection, model and freshness filters. Missing and inaccessible entries supply no neighbor evidence. A traversal is bound to the principal, grant, source and active index. It expires after ten idle minutes. There are at most eight simultaneous traversals per process, each with at most 100,000 pages. At capacity a new traversal can replace only the oldest idle traversal of the same grant and source. A load balancer must keep a traversal on one worker.
3. Rank up to 64 messages per request, spreading early batches across conversations. All permitted pages participate from the first ranking batch. The server checks both endpoints in the same SQL read and uses GBrain's stored text column `embedding` and cosine distance. It considers up to 64 candidate chunks per anchor chunk, combines matches by page using the maximum score and returns up to six distinct neighboring pages. The response includes coverage, index identity, page revisions and scores. No page body, embedding vector or database row ID is returned. Other embedding columns require a separate compatibility review.
4. The client validates responses and displays only known, permitted revisions from the same source. It reduces reciprocal scores to one undirected pair, averages up to three strongest distinct message pairs per conversation pair and draws a sparse graph. The display cutoff is 0.40 with at most seven neighbors per dot. Chatlas computes the approximate visual groups locally. GBrain stores no new topic labels or links.

For PostgreSQL selections above 512 pages the query can use GBrain's cosine HNSW index. On a 2,048-dimensional deployment the GBrain catalog probe checks for an enabled, ready, matching halfvec expression index. The search can use half precision for approximate candidate selection while each reported score uses the original full-precision vectors. The wide test checks against direct pgvector cosine distance. Both permission and revision filters apply before the candidate limit. The read uses transaction-local search settings and honors GBrain's iterative scan preference on pgvector 0.8 or newer. A selective filter can leave fewer than six matches. Smaller selections and PGLite compare against the eligible set directly. Large PGLite or unindexed deployments can be considerably slower.

### Existing graph links

The map automatically checks stored relationships even on stock GBrain. A zero count from `list_link_sources` under a single-source grant avoids one graph walk per message. Without the extension, the client uses one-hop `traverse_graph` or `get_backlinks` reads and checks endpoint revisions. The map limits each native batch to eight requests and pauses between batches. A failed or unavailable read has a separate status from an empty graph.

The optional `link_offset` parameter advertises a faster path. A separate `link_stage` traversal accepts up to 512 page references per request. The `links` phase returns up to 512 directed pairs of manifest positions and relationship types per request. It requires the existing graph and page grants, rechecks visibility, revision, source and link liveness, and excludes inaccessible origins. It works independently of embedding availability. The isolated HTTP tests compare the native and bulk paths, including a linked page with no vector. No links or embeddings are created.

## Deployment and rollback

- Review a server build in isolation first. Retain the pinned GBrain version for the [TrueNAS provisioning checks](../gbrain-provisioner/owner.py). The provisioner still requires the existing operations, a dedicated source, a full-surface memory-writer profile and a restricted read grant. The optional operation does not require a wider source list or any new write permission.
- Test representative source sizes before exposing the operation on a busy host. The rank query considers the eligible manifest on every batch. Cost depends on chunks per page, dimensions, Postgres resources and database latency. A desktop benchmark against a simulated peer measures the UI only. A timed-out or interrupted traversal can be restarted with **Refresh memories**.
- Build a separate server image using the existing host build procedure. Test discovery, a fresh connection and a known pair in a disposable source, including a missing embedding. Verify that a different source and a withdrawn message never appear. Retain the current image until the checks pass.
- Check **Connections → GBrain → Test connection** after installing the server build. If the existing grant already advertises the operation and accepts a read, leave it alone. Otherwise inspect the existing operation list on the host. For a scoped bearer token use `gbrain auth rescope --id "$token_id" --json` with its unique record ID. Never paste the secret into the command. For OAuth use `gbrain auth rescope --client "$client" --json`.
- Preserve the prior grant securely. For a fixed operation list, preview appending just this read with `gbrain auth rescope --id "$token_id" --operations "$prior_operations,chatlas_neighbors" --if-version "$revision" --dry-run --json`. Supply the exact prior comma-separated list and current grant revision. For OAuth substitute `--client "$client"` for `--id "$token_id"`. Review the diff, including the profile, member and source restrictions. Apply the reviewed change only on approval. Never use a wildcard or broaden source access. If the profile or provisioning contract would change, use a replacement dedicated grant through the existing provisioning procedure after review.
- On the desktop, open **Memory map → Knowledge**, check the connection and expand the status at the bottom. Compare verified coverage and known results against the test source. The server still owns indexing. A successful operation can report zero eligible embeddings.
- To roll back, restore the original client grant or switch back to the saved connection, redeploy the prior server image, then reconnect and refresh the map. In-memory traversals disappear on restart. Local browsing, search and reply navigation continue with the normal GBrain operations. No reimport or deletion is required.
