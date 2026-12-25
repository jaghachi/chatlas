# Memory providers

Chatlas keeps the conversation archive, branches, files, summaries, canvas, permissions and model inputs in its existing SQLite workspace. **Chatlas Native** is the default, including after an upgrade. It uses the existing local search index and recall rules. Native needs no external service, model tool support or extra installation.

Choose **Settings → Memory → Preferences**. Apply the workspace default and review each named project's override. Changing the chat model, inference service or conversation leaves these choices intact. **Disabled** suppresses memory for that scope. Turning automatic recall off leaves explicit selections available. Unassigned history stays local.

## Connect a GBrain source

1. Prepare an independent GBrain HTTP MCP service and a grant dedicated to one non-federated source. See the example below. Create different sources and grants for isolated projects. Give personal memory a separate source.
2. In **Settings → Memory → Connections**, enter a label, owner, MCP endpoint, source ID and OAuth client ID and secret. A scoped bearer token also works when GBrain can identify the grant. **Test and save connection** verifies the server identity, client and source boundaries. This makes discovery and permission requests only.
3. In **Preferences**, choose **GBrain** as the default or a project's override, assign the connection and apply the project settings. Enable automatic recall only where wanted. A project without an authorized source cannot query GBrain. No project inherits another project's credentials.
4. In **Connections**, expand **Available capabilities**. Test again after a service upgrade or access change. **Verify semantic retrieval** sends a question about a known page to the selected source. It does not write a test page.
5. Open **Memory** for facts, preferences and decisions, or **Memory map → Knowledge** to explore relationships. A turn can use automatic recall even when the model has no tools.

The secret goes through the same protected credential vault as inference credentials. Devices without secure storage and the foreground hub use session-only secrets. **Lock and clear secret** keeps the mapping and pending work. Re-enter a credential for the same principal to unlock. Revoking a grant at the server is separate. Only unused connections can be removed.

## Independent hosting

Chatlas uses Streamable HTTP MCP. It never opens the GBrain database, launches a database process or manages GBrain upgrades. Other applications can use the same service with their own grants while Chatlas is closed. The existing Chatlas MCP gateway still handles explicitly permitted Chatlas resources such as branches and source messages. Its generic tool restrictions remain in force.

The following example targets a **fresh, private server account** using the [GBrain release tested with this integration](https://github.com/garrytan/gbrain/tree/df9eb719e9fb884582f237415c5c95ee5a5f3040). Follow [upstream installation instructions](https://github.com/garrytan/gbrain#readme) on the service host. Choose unused directories and a port. The commands use a Unix shell. The example registers a newly created empty directory with `--force`. For an existing Git source with committed files, omit that flag. Keep the administrator token file outside the source and restrict it to the service account. Use a high-entropy, operator-provided value. Never enter it in Chatlas.

```sh
umask 077
gbrain init --pglite --no-embedding
mkdir "$HOME/orchard" && gbrain sources add orchard --path "$HOME/orchard" --no-federated --force
export GBRAIN_ADMIN_BOOTSTRAP_TOKEN="$(cat "$HOME/admin-token")"
gbrain serve --http --bind 127.0.0.1 --port 3131 \
  --surface full --advertise verbs --public-url http://127.0.0.1:3131 \
  --suppress-bootstrap-token
```

From a second private shell on that host, issue a restricted grant. Keep the resulting credential file outside the source repository.

```sh
umask 077
gbrain mcp grant chatlas-orchard --harness generic --profile memory-writer \
  --skills memory-only --source orchard --federated-read orchard \
  --url http://127.0.0.1:3131/mcp --admin-token-file "$HOME/admin-token" \
  --credentials-out "$HOME/orchard.json"
```

Use the handoff's `mcp_url`, `source_id`, `client_id` and `client_secret`. The source named by `--federated-read` must be the same single source. Chatlas requires a grant reporting one read source, no shared reads or admin scope, and no other write source. It checks `whoami` and `sources_list`. A read-only grant can only use the capabilities it advertises. A connection whose identity or isolation cannot be established is rejected. The server's full surface makes additional operations discoverable via `request_tools`. Each client still needs its own limited permissions.

- **Same machine** allows HTTP on loopback. The endpoint ends in `/mcp`.
- **Remote or private network** requires HTTPS with a trusted certificate. A reverse proxy or Tailscale Serve can forward to the loopback server. Set GBrain's public URL to the HTTPS origin, expose the associated OAuth discovery and token routes on that same origin and issue grants for the external MCP URL. Preserve authorization, streaming and session headers. Restrict network access to intended clients. Chatlas follows no redirects and sends credentials only to the configured origin.
- **Embeddings** are optional. The example defers embedding configuration. Configure an embedding provider and model in GBrain and maintain its index there before expecting semantic matches. A local embedding service is possible. Chatlas needs no paid API or separate embedding key.

## What leaves Chatlas

**Preferences** controls whether a preview or submission sends the current prompt, the prompt with recent context, or only explicitly requested searches and selections. Draft estimates and typing use local data. Explicit searches, inspecting a page, following a relationship and verifying a recorded input can send queries, identifiers or excerpts to the selected server. GBrain may use its configured embedding, reranking or language services. Review the service operator's settings and retention policy. Other clients authorized for a source can see its stored content.

A project can opt into a personal source or explicitly share a second project's authorized source for reading. Both projects must still authorize the relevant connection. Shared sources receive queries too. A project-only agent cannot use personal or shared sources. An agent with memory disabled receives none. In a comparison or debate, the common selection is limited by the participants' permissions. Graph edges never grant access.

Chatlas checks source identity and revision, deduplicates against selected context, quotes memory as evidence and fits it into the selected model's budget. **Preview context** shows included and omitted evidence. The model receives only the included evidence. Repacking the review does not rerun the ranking query. Dispatch checks the reviewed sources again. If content or permission changed, create a fresh preview. Opening a past reply alone leaves external evidence hidden. Verify it against the source to inspect the recorded input.

Connection problems leave the draft intact. Retry, continue without external memory for that turn, or explicitly choose Native. Continuing without external memory or disabling memory on a turn also skips automatic capture of that prompt. Pending jobs stay tied to their original source. Switching providers never copies, combines or deletes independent stores. A Native project makes no automatic GBrain requests. Other enabled projects and explicit connection tests operate independently.

## Capture and transfer

There are three independent ways to contribute knowledge.

| Action | What GBrain receives |
| --- | --- |
| Approve a fact, preference or decision | The approved text, category and stable provenance identifiers. Corrections use the original fact ID. |
| Enable future capture for a project | New user prompts after successfully completed main-path replies. A second checkbox covers reviewed, saved main-path summary cards and revisions. |
| Start an archive transfer | Only the eligible records shown in the saved preview, including any separately selected assistant evidence or transfers of accepted Native memories. |

Chatlas sends quoted source pages with extraction backstop disabled. Prompt and summary pages carry a workspace, conversation and message or card identifier. The automatic path excludes speculative branches, interrupted replies, unreviewed assistant answers, imported prompts, debate outputs, hidden display answers and draft-based summaries. Per-message context compression belongs to its author and stays local. Extraction from an eligible page is a separate approval when the server supports it. Review possible downstream extraction, maintenance and replication in GBrain.

**Settings → Memory → Transfer** reads existing Chatlas data directly. No export is required.

1. Choose the destination project. Select the whole project or particular conversations. Filter by date and choose record types. Run **Preview locally**.
2. Check the destination, counts, omissions and paged outbound records. Imported chats without a main path need a chosen completed tip or the explicit single-path option. This choice leaves every branch and the Chatlas main path intact. Archived or trashed conversations, unsupported content and restricted sources are skipped. Date filters exclude undated material.
3. Rebuild after changing the selection. Confirm the saved preview and start. A preview expires after an hour or a policy change. Each job checks the current source and hash again before it writes.
4. Review progress and any failures. Pause and resume work across restarts. Cancel stops remaining uploads. Completed and in-flight writes can still exist at the destination. Use **Review synchronized records** to withdraw an owned record.
5. Repeat a preview to see unchanged items skipped. An acknowledged write can still be waiting for indexing. A lost reply is checked by the original request ID before a reproducible write can be retried. If a manual write has no accessible receipt, check GBrain before entering the text again. The job log does not retain the manual text.

Switching providers keeps both stores intact. Deliberately moving an accepted Native memory hands ownership to GBrain after acknowledgment. The prior local row is retained as inactive history and excluded from recall and search. Moving a supported GBrain fact back stages it privately, then publishes the Native row only after verified withdrawal. A remote duplicate owned by another client is never automatically deleted by Chatlas.

**Forget** withdraws the memory. Correction and withdrawal hide its directly cited Chatlas evidence from recall and repeat transfer to that connection. Separate source pages may still exist in GBrain. To withdraw an owned page as well, open **Transfer → Review synchronized records** and select the page marked **hidden from recall**.

Removing, archiving or reassigning a source can also withdraw its owned projections. Chatlas suppresses known withdrawals immediately and tracks outstanding work at the old destination. A conflicting remote revision requires review. Chatlas never forces a replacement. A withdrawal leaves original conversations in Chatlas and cannot recall copies already sent to a model, another app, a backup or an independent derived store. Permanent conversation deletion still uses the normal Chatlas confirmation.

## Provider and operation boundaries

The workspace owner resolves memory separately from inference providers and custom tools. The small [provider contract](../../src/main/memory/provider.ts) covers retrieval, validation, listing, mutation, capabilities and optional relationships. [Native](../../src/main/memory/native.ts) reuses SQLite retrieval and the existing library. The [GBrain adapter](../../src/main/memory/gbrain.ts) calls a fixed set of supported MCP operations through a [source-restricted transport](../../src/main/memory/gbrainTransport.ts). [Context packing](../../src/core/memoryEvidence.ts) and display remain local.

| GBrain operations | Use |
| --- | --- |
| `recall`, `get_page`, `query`, `search` | Automatic recall, current source checks, hybrid and keyword lookup |
| `remember`, `forget` | Accepted facts, preferences, decision provenance, supersession and withdrawal |
| `put_page`, `delete_page`, `get_write_request` | Stable source pages, revision checks, soft deletion and reconciliation |
| `entity`, `traverse_graph`, `get_backlinks`, `find_conflicts`, `entity_timeline` | Authorized neighbors and relationship, conflict and supersession indicators |
| `context_pack`, `delta` | Explicit exploration of relevant and changed records, resolved against current sources |
| `synthesize`, `extract_facts` | Explicit requests only, subject to server configuration and the grant. Synthesis is shown for inspection only when its citations resolve to one through eight authorized pages. |

**Supported** means the operation is advertised. **Enabled** means the applicable schema, authority or configuration was detected. **Verified** means the check succeeded. **Unknown** means the server supplied insufficient evidence. **Unavailable** signals a disabled or missing requirement. **Degraded** signals a reported fallback. A successful handshake alone proves no vector capability. GBrain handles embeddings, indexing, hybrid retrieval, graph operations, consolidation and maintenance. Chatlas does not run privileged maintenance commands.

For hub credentials, offline handoff and backup restrictions, read [Hub and recovery](HUB.md#desktop-boundaries-and-schema-15). Back up and restore GBrain independently.

## Verification

`npm test` includes a controlled MCP peer, recovery checks and a synthetic 4,499-conversation archive. `npm run build` followed by `npm run test:desktop` exercises the Electron workflow with disposable profiles and simulated services.

The following **live checks write to a real test server**. Use fresh, disposable, non-federated sources named `orchard` and `harbor`, with distinct OAuth grants. Set `CHATLAS_GBRAIN_FIXTURE` to the private directory containing their `orchard.json` and `harbor.json` handoffs. The test accepts only numeric IPv4 loopback HTTP or HTTPS endpoints. Never use a production source.

```sh
npm run test:gbrain
npm run test:gbrain -- --workflow
npm run test:gbrain -- --semantic
```

The first exercises scoped OAuth, real reads, graph links, receipts and writes. The second uses an in-memory Chatlas archive and a tool-free model stub with real GBrain. The third requires an embedding-enabled fixture. It checks three paraphrased queries, server vector metadata, first-place matches and a keyword-only control. Use a separate fixture directory when switching instances. Retire test grants and remove disposable server data after testing.

### Tested integration

The integration was exercised against GBrain 0.60.886.0 on a disposable Linux host under WSL with the Windows Chatlas client. The keyless PGLite checks used both direct HTTP and a TLS proxy on loopback with test-only trust. The vector checks used a separate instance backed by a local CPU embedding service running Nomic Embed Text v1.5. The checked grant exposed no evidence of maintenance configuration, so Chatlas reported that state as unknown.

The Electron workflow used simulated MCP and inference services. Separate live GBrain checks used a simulated inference provider for Chatlas turns. The chat-model-backed synthesis and extraction response paths were checked with test doubles. Real remote hosts, Tailscale routing and the user's private archive were outside these checks.
