# Memory providers

Chatlas keeps the original conversations, branches, files, summaries, canvas and reviewed model inputs in SQLite. **Chatlas Native** is the factory default and uses local full-text search. GBrain is optional and runs independently. Changing the inference provider, model or active chat leaves memory settings intact.

Upgrades preserve existing providers, source assignments, credential references, disabled scopes and capture permissions. Until you apply workspace preferences, unassigned chats keep their previous behavior. A previous prompt-only or disabled capture choice on a bound project stays in effect until you change that project's **Project conversational capture**. No history is sent by upgrading, connecting or changing sharing settings.

## Connect a GBrain source

1. Open **Settings → Connections → GBrain**. If the existing Personal connection already lists the correct source, use **Test connection**. For a new connection choose **Add connection** if necessary. Set **Source owner** to **Personal**, enter a local label, your HTTPS MCP endpoint ending in `/mcp`, and the existing non-federated Personal source ID. No named project is required.
2. Choose **Scoped bearer token** and enter the source credential, or use **OAuth client credentials**. Choose **Test and save connection**. This checks identity and grant metadata. Expand **Available capabilities** to check the server. **Verify semantic retrieval** sends a question about an existing page and checks the result against a keyword control.
3. In **Settings → Memory → Preferences**, set **Default memory provider** to **GBrain** and select the saved **Personal memory connection**. Its server becomes the preferred server for provisioning. Enable **Automatic recall** only if you want it. Historical transfer works with recall off. In **Query and evidence review**, choose what may leave Chatlas on preview or submission.
4. Choose the sharing and capture settings below, review the projected changes and select **Apply defaults**. You can start using Global conversations immediately with only the Personal source configured.
5. Assign each named project its own non-federated source. Use the [optional provisioning service](#nas-provisioning-api-contract), or have the GBrain host operator create the source and issue a scoped grant. To assign manually, return to **Connections → GBrain**, choose **Add connection → Reuse server**, select the project as source owner and save its ID and credential. In **Memory → Preferences → Configure a source**, select that project, assign **Project GBrain connection** and select **Apply project settings**. An unassigned project source stays pending. A project name can match the Personal source name without sharing its identity.

The same credential vault protects memory and inference secrets. Devices without secure storage and the foreground hub use session-only secrets. **Lock and clear secret** keeps the mapping and pending work. Re-enter a credential for the same principal to unlock. Revoke grants separately on the server. Only unused connections can be removed.

## Ownership, sharing and the permission map

Global conversations are chats outside a named project. They write to **Personal**. Every named project writes to its own source, even when its answer used knowledge from elsewhere. Sharing grants read access. Original messages, branch structure and provenance stay in Chatlas. An isolated or disabled source is excluded from sharing.

- **Select workspace-wide sharing** selects all permitted sources for Global, all shared memories for projects, visibility to the other readers and future project participation. Review and **Apply defaults**. Inheriting projects follow the saved policy. Earlier exclusions and explicit project overrides still apply. A named project also needs **Allow automatic recall in this project**. Imported projects may start with it off.
- In **Configure a source**, choose a named project and set **Project memory access**. **Project memory only** still permits sharing out. **Custom selection** requests individual sources. Under **Where this memory is available**, turn off **Inherit source visibility** to control Global and project readership separately. The effective list shows which requests are allowed. **Isolated** suspends both directions and requires its own single-source grant for GBrain. **Disabled** stops automatic reads and capture. **Project override** changes provider independently. Apply the project settings.
- Open **Settings → Memory → Memory Map**. An arrow **A → B** lets A read B when both sides and the provider allow it. Drag from the reader to the source, inspect the change and confirm. The reverse direction needs a separate grant or a two-way confirmation. Select a connection to remove it. Removing inherited access creates an exclusion. The matrix shows readers in rows and sources in columns. It edits the same permissions. Move nodes freely or reset the layout without changing access.
- Reading B never grants access to what B can read. Relationships work within a provider. Sharing and layout changes do not copy, transfer or re-embed records. The conversation's **Memory map → Knowledge** explores evidence and links. It cannot change access or ancestry. The **Memory** panel manages owned facts, preferences and decisions. A shared source is read-only to the consuming project.
- A local permission never expands a server grant. When the primary grant explicitly covers multiple validated sources at one endpoint, compatible operations can use a nonempty authorized `source_ids` subset. Otherwise Chatlas uses the separate authorized connections with bounded concurrency. An empty selection performs no external retrieval. A partial outage is reported for review.

## Moving conversations between projects

In **Settings → Data → Projects**, select up to 10,000 conversations in the current project, choose **Move to project**, then click **Move**. A busy chat blocks the whole selection. Finish the active reply and try again. The change preserves drafts and conversation history. It clears old folder assignments, stale pins and previews. Folder changes alone leave memory ownership in place.

Moving a chat from A to B ends its membership in A. B’s existing permissions apply immediately, including any wider sharing. The arrows between projects stay the same. A can still recall eligible project evidence if A has direct access to B. Personal memories keep their scope. A Personal fact stays on its original Personal connection and appears only when the reader has access. Recall settings, isolation, Global and Unassigned rules still apply.

**A decision and its research can live in different projects.** Suppose a verified Native decision moves to B while its research stays in A.

| Who is reading? | When is the decision available? |
| --- | --- |
| B | While B can read the original research in A. |
| Another project C | While B can use the decision and C has direct access to both A and B. |
| B after the research also moves to B | As soon as Chatlas verifies all the original citations. |

Chatlas checks the source IDs, revisions, quoted ranges, visibility and allowed paths again when ownership or access changes. Losing one source pauses the decision and dependent summaries. Moving the chats together, returning them to their earlier project or restoring permission can reconnect the link automatically. Forgotten, deleted, superseded and revoked sources remain unavailable. Existing approvals stay approved. Proposals and entries awaiting review keep their status. Prior model inputs stay intact. A reader’s access to shared research cannot authorize publishing that research or its derivatives to another server.

### Automatic GBrain delivery and removal

**The move itself authorizes transfer of eligible records already synced by Chatlas.** This can send full messages, selected branches, summaries and facts to B’s dedicated GBrain write connection on another server. Chatlas keeps the original capture filters. It leaves unsynced history, unowned duplicates and unrelated records out of the transfer. A move leaves provider, capture and sharing settings unchanged. Chatlas never substitutes a shared read connection or falls back to Personal.

Open **Settings → Data → Transfers → Project moves** to check **Delivery** and **Old copy removal** separately. Chatlas hides the obsolete record immediately. Apps that read A’s server independently may see it until that server confirms removal.

- When Chatlas verifies the old version against an exact, durable local copy, it can request removal from A even while B is offline.
- When only A holds the current version, as with a corrected remote fact, Chatlas keeps A’s copy until it verifies the committed record on B. A search excerpt, a queued write or an ambiguous duplicate cannot prove delivery. Indexing can finish later.
- Unlock the original connection or restore the required permission to continue interrupted work. A changed version, changed grant, missing destination or incomplete fact can leave work blocked. Check the server and use **Retry record** when available. Chatlas never forces a conflicting replacement.
- If the chat moves again, Chatlas cancels unsent work and checks uncertain receipts on the original server. If two servers still hold the same fact, Chatlas verifies the current copy before cleaning up each earlier one. An explicit withdrawal takes priority. The map uses the new server’s links and topic scores as they become available. A previous search query stays with the session where it was entered.

### Repair of earlier moves

After an upgrade, Chatlas checks older moves locally in short batches. Progress survives restart. **Earlier project moves** in Transfers reports restored and skipped entries. A link needs intact original references and current access. Restoring approval also needs independent proof of that exact revision, such as a saved model input containing the full approved text. Ambiguous approvals stay in review. A previous withdrawal alone cannot justify another upload. The repair scan contacts no server.

## NAS provisioning API contract

Provisioning is optional. In GBrain v0.60.886.0 managed persistence mode, a separate operator-controlled service must run the owner CLI on the GBrain host. The desktop [client](../../src/main/memory/provisioning.ts) can connect to the [Chatlas provisioner](../../deploy/gbrain-provisioner/README.md). There is no provisioning route on the Chatlas hub or the GBrain MCP endpoint. See [upstream source administration](https://github.com/garrytan/gbrain/blob/v0.60.886.0/src/core/ops/sources.ts) and [multi-source grants](https://github.com/garrytan/gbrain/blob/v0.60.886.0/docs/guides/multi-source-brains.md).

1. In **Memory → Preferences**, select a Personal connection or choose a saved server under **Project provisioning without Personal memory**. Apply the defaults. Copy the **Workspace ID** from **Connections → GBrain → Project source provisioning**. The operator authorizes this workspace for the exact configured MCP URL.
2. In **Connect provisioning service**, enter its HTTPS base URL and separate provisioning token. **Automatically provision new GBrain projects** is opt-in. **Test and save provisioning** checks capabilities and saves the token to the vault. **Test provisioning access** repeats that read-only check with the saved token. A successful check confirms the workspace, MCP endpoint and advertised capabilities. Source creation and grant delivery happen separately.
3. For existing or interrupted assignments, choose pending projects and **Provision selected**. The same operation safely retries a lost response. Automatic creation applies to ordinary new projects. The [conversation importer](imports/README.md#optional-gbrain-transfer) requires separate authorization for its listed destinations. Connecting, restoring a backup or editing permissions never starts an import transfer.
4. New project sources follow the workspace [capture settings](#capture-and-transfer) unless the project has an override. The importer keeps new sources private and preserves project recall permissions. Linking a source sends no chat history. Until verification succeeds, a missing destination stays pending. **Disconnect provisioning and clear token** leaves every assigned source intact. Revoke service access on the NAS separately.

### Common requirements

- Append the paths below to the configured base, retaining any prefix such as `/provision`. The base must be separate from `/mcp`. Use trusted HTTPS. Only loopback development hosts can use HTTP. No redirects, query parameters, cookies or credentials in URLs.
- Both requests send `Authorization: Bearer <provisioning-token>` and `Accept: application/json`. The service authenticates the token, authorizes the exact workspace, pins its configured MCP deployment and permits only discovery and creating or recovering project grants. Treat a supplied MCP URL as an equality check. Never use client input to select a host, filesystem path or executable. Keep owner credentials, admin tokens and database access on the NAS.
- The two path parameters are stable Chatlas UUIDs. The Personal owner is never provisioned via this API. Chatlas sends neither names nor conversation content. Return UTF-8 `application/json`, `Cache-Control: no-store`, at most 32 KiB per response, within 20 seconds. Redact credentials and response bodies from logs and traces. Never return CLI output.
- All example keys are required. Replace angle-bracket placeholders with values. Echo UUIDs and the canonical saved MCP URL exactly. The provisioning token, returned GBrain bearer and OAuth secret are separate nonempty strings of 1–8,192 printable ASCII characters without spaces. The OAuth client ID has the same character set with a maximum length of 512.

### Discover service support

`GET /v1/workspaces/{workspace_id}/capabilities` has no body. Return HTTP 200. The capabilities array contains at most 64 strings and must include `project_sources`.

```json
{
  "version": 1,
  "workspace_id": "<workspace UUID>",
  "mcp_endpoint": "https://brain.example/mcp",
  "capabilities": ["project_sources"]
}
```

### Ensure a project source

`PUT /v1/workspaces/{workspace_id}/projects/{project_id}/source` sends `Content-Type: application/json` and `Idempotency-Key: chatlas-{workspace_id}-{project_id}`.

```json
{
  "version": 1,
  "mcp_endpoint": "https://brain.example/mcp",
  "access": "single_source_read_write",
  "federated": false
}
```

Return HTTP 201 after creation or HTTP 200 on recovery. The response and credential objects are strict. Extra keys are rejected.

```json
{
  "version": 1,
  "workspace_id": "<workspace UUID>",
  "project_id": "<project UUID>",
  "mcp_endpoint": "https://brain.example/mcp",
  "source_id": "project-unique-stable-id",
  "federated": false,
  "credential": { "type": "bearer", "token": "<scoped-token>" }
}
```

The other supported value for `credential` is `{"type":"oauth","client_id":"<client-id>","client_secret":"<client-secret>"}`. Return one credential only. The source ID must match `^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,126}$`.

- Authorize the workspace before looking up the resource. Persist the unique deployment/workspace/project assignment and serialize concurrent requests. A repeated PUT after a timeout, restart, rename or lost response must recover the same dedicated source and principal without duplicating the source or invalidating an existing credential. Fail closed on conflicting ownership or an uncertain mapping. Never adopt Personal, a shared source or another project's source.
- Return a usable named GBrain bearer or OAuth client grant with `read` and `write`, exactly `read_sources: [source_id]`, `read_shared: false`, `write_source: source_id`, no wildcard, federation or administrative scope. Chatlas independently connects to the pinned GBrain URL, checks server identity, `whoami`, `sources_list`, source uniqueness and synchronization capabilities before saving. A bearer needs a stable token name in `whoami`. OAuth must report the issued client ID.
- Expose the compatible `get_page`, `put_page`, `delete_page` and `get_write_request` schemas including source scoping, request IDs and revision checks. Enable `recall`, `query` and `search` for retrieval, and `remember` and `forget` for approved facts and corrections. No administrator credential is ever returned. No project rename, delete, data import, permission-graph update or embedding endpoint is needed.

### Errors and retry

Chatlas ignores error bodies. A safe optional error shape is `{"error":{"code":"ownership_conflict","message":"Assignment requires operator review."}}`. Do not return secrets, paths, commands or raw upstream errors.

For a failed project PUT with HTTP 503, the [owner service](../../deploy/gbrain-provisioner/owner.py) can return one fixed `X-Chatlas-Provision-Issue` value. Chatlas recognizes `source-registration`, `source-lock-addon`, `source-pending`, `source-access`, `source-binding`, `source-receipt` and `client-grant`. It maps these to local messages and stores only the corresponding Chatlas issue code. Missing or unknown values produce the generic HTTP 503 message. Capability checks ignore this header.

| HTTP result | Meaning and client behavior |
| --- | --- |
| 401 / 403 | Invalid provisioning token or workspace authorization. Correct access and reconnect. |
| 409 | Mapping, target or ownership conflict. Resolve on the NAS before retrying. |
| 408 / 504 or client timeout | Check the service and retry the same project to recover any completed assignment. |
| 429 | Service busy. Wait before retrying. |
| 503 | Check the owner service. For unregistered project directories, run the [registration diagnostic](../../deploy/gbrain-provisioner/README.md#diagnose-source-registration). |
| Other 5xx or network failure | Check the service, proxy and network. The project stays pending. |
| 400 / 404 / 422, other unexpected statuses including 202, malformed or mismatched success | Unsupported request, contract or deployment. No assignment. Check the URL, version and response fields. |
| Independent GBrain check fails | Keep the existing configuration. Correct the grant or server capability and retry the same assignment. |

**Provision selected** processes projects sequentially and stops on an error. Import provisioning records failures individually and continues with other eligible projects. Click a project's sidebar status to retry just that assignment. Successful assignments remain in place. A missing response may mean the server finished after the client disconnected. Recovery uses the same IDs and idempotency key. Chatlas never retries with an administrator credential or writes to Personal as a fallback.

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

Use the handoff's `mcp_url`, `source_id`, `client_id` and `client_secret`. This example uses the same single source for reads and writes. For a manual connection, **Allow a grant with multiple named read sources** opts into an exact set of additional non-federated sources. The named write source stays fixed. Wildcards, shared reads and admin scopes are rejected. It checks `whoami` and `sources_list`. A read-only grant can only use the capabilities it advertises. A connection whose identity or isolation cannot be established is rejected. The server's full surface makes additional operations discoverable via `request_tools`. Each client still needs its own limited permissions.

- **Same machine** allows HTTP on loopback. The endpoint ends in `/mcp`.
- **Remote or private network** requires HTTPS with a trusted certificate. A reverse proxy or Tailscale Serve can forward to the loopback server. Set GBrain's public URL to the HTTPS origin, expose the associated OAuth discovery and token routes on that same origin and issue grants for the external MCP URL. Preserve authorization, streaming and session headers. Restrict network access to intended clients. Chatlas follows no redirects and sends credentials only to the configured origin.
- **Embeddings** are optional. The example defers embedding configuration. Configure an embedding provider and model in GBrain and maintain its index there before expecting semantic matches. A local embedding service is possible. Chatlas needs no paid API or separate embedding key.

## What leaves Chatlas

**Preferences** controls whether a preview or submission sends the current prompt, the prompt with recent context, or only explicitly requested searches and selections. Draft estimates and typing use local data. Explicit searches, inspecting a page, following a relationship and verifying a recorded input can send queries, identifiers or excerpts to the selected server. GBrain may use its configured embedding, reranking or language services. Review the service operator's settings and retention policy. Other clients authorized for a source can see its stored content.

A project can opt into a personal source or explicitly share a second project's authorized source for reading. Both projects must still authorize the relevant connection. Shared sources receive queries too. A project-only agent cannot use personal or shared sources. An agent with memory disabled receives none. In a comparison or debate, the common selection is limited by the participants' permissions. A drawn connection alone grants no authority. Revocation blocks subsequent reuse of restricted dependent replies and summaries. It cannot retract disclosures already made.

Expand **Preview** above the message box to inspect the draft. With automatic GBrain recall on and a prompt entered, this loads the matching excerpts, destination and omissions. Expand **Exact text sent as reference** to see the quoted input for an excerpt. Edits clear the external matches. Use **Load memory** to check the revised draft. The expand icon opens **Full preview** for pinning or excluding items.

Under **Preferences → Query and evidence review**, **Every time** asks for confirmation whenever GBrain evidence is included. **New disclosures or changed permissions** can ask again for a different excerpt on the same connection. **Inline preview · send directly** lets the desktop owner send matching excerpts, including new ones, to the selected model with **Send** or Enter. This includes cloud models. Preview is optional. Partial retrieval, remote editors, AI summaries and tool services retain their separate review checks.

Chatlas checks source identity and revision, deduplicates against selected context, quotes memory as evidence and fits it into the selected model's budget. The model receives only the included evidence. Sending the unchanged draft uses the previewed selection without rerunning the ranking query. Dispatch checks the reviewed sources again. If content or permission changed, create a fresh preview. Opening a past reply alone leaves external evidence hidden. Verify it against the source to inspect the recorded input.

Connection problems leave the draft intact. Retry, continue without external memory for that turn, or explicitly choose Native. Continuing without external memory or disabling memory on a turn also skips automatic capture of that prompt. Pending jobs stay tied to their original source. Switching providers never copies, combines or deletes independent stores. A Native project makes no automatic GBrain requests. Other enabled projects and explicit connection tests operate independently.

## Capture and transfer

In **Preferences → Conversational capture**, choose **Disabled**, **User prompts only** or **Complete exchanges**. Apply defaults. Complete exchanges is recommended when enabling capture. Use **Project conversational capture** to override this for one project. **Automatically send reviewed main-path summaries** works independently of both conversational capture and automatic recall.

Newly linked imported projects inherit both capture settings, including later changes to workspace defaults. Already linked projects keep their saved settings. To make a previously imported project follow the workspace, select it under **Configure a source**, choose **Inherit** for **Project conversational capture** or **Reviewed summary capture**, then select **Apply project settings**.

| Action | What GBrain receives |
| --- | --- |
| Approve a fact, preference or decision | The approved text, category and stable provenance identifiers. Corrections use the original fact ID. |
| Enable future capture for a project | New eligible prompts after successful main-path completion. Complete exchanges also sends the corresponding visible assistant answer. Reviewed summaries are a separate option. |
| Approve a transfer in the import wizard | Newly imported eligible messages on the reviewed paths. An incremental update excludes older messages. |
| Approve **Transfer missing messages** | Only the newly reviewed, eligible messages from completed imports, even when the earlier review was closed. |
| Start an archive transfer | Only the eligible records shown in the saved preview, including any separately selected assistant evidence or transfers of accepted Native memories. |

Chatlas sends each eligible message in full on a separate quoted page with `facts_backstop: false`. Stable workspace, owner, conversation, message, parent and exchange IDs link the records. The local archive retains the branch tree, available model and provider, timestamps and revisions. GBrain handles chunking, embeddings and indexing. Search and model inputs use bounded excerpts. Use **View prompt**, **View reply** or **Open source** where available. Assistant suggestions stay unverified and excluded from fact extraction. Approved memories require a separate action.

Automatic capture excludes speculative branches, retries, interrupted generations, imported prompts, debate output, tool payloads, hidden answers, draft-dependent responses and unapproved summaries. Replies containing evidence from another owner or unverifiable external dependencies stay local. Reuse of a Chatlas-owned message in the same source requires the page revision to remain current. Per-message context compression stays local. Chatlas filters common secrets and hidden reasoning tags. Avoid entering secrets in a conversation eligible for capture. Other clients and downstream processing remain subject to the GBrain operator's controls.

### Review and start a transfer

For a new import, use the [five setup steps](imports/README.md#optional-gbrain-transfer). For existing imports, **Data → Transfers → Transfer missing messages** builds a fresh preview using saved import receipts. It checks original message IDs and destinations across transfers. It excludes accepted, withdrawn, restricted, pending and uncertain work. Failed work stays with the original retry action. Older messages without reliable import membership stay local. You can keep using an existing transfer while you review.

**Settings → Memory → Transfer** covers the wider Chatlas archive, including chats created locally. No export is required.

1. In **Transfer from**, choose Global conversations, a project, multiple locations or all eligible workspace conversations. Narrow by conversation, date and record type. Undated material stays out of date-filtered transfers. Use **Complete exchanges** to include assistant replies. Summaries and transfers of approved Native memories require separate selections.
2. Choose **Preview locally**. **Include all completed branches** keeps each eligible question once and includes each completed reply when selected. The final reply can be unfinished without losing earlier completed exchanges. Archived or trashed chats, hidden messages, unsupported content and restricted sources stay out. For main-path-only messages or summaries, choose a completed path where needed.
3. Check totals, excluded projects, destination addresses and outgoing records. Approve the listed destinations together and choose **Start transfer**. A selection change, a change in access or a preview older than one hour requires **Rebuild preview**. Each job checks the original source and content before writing. Repairing access to a skipped project requires a new review.

Open **Settings → Data → Memories** or **Memory map → Knowledge** to [browse the transferred conversations](#browse-and-search-an-import). GBrain stores transferred messages as pages. An empty **Active facts** list can coexist with a completed transfer.

Transferred alternatives remain quoted evidence. When automatic recall is enabled, Chatlas prefers relevant main-branch replies among returned alternatives. With no chosen main path, relevance determines the order. Explicit pins keep priority. Changing the main reply preserves other explicitly approved branches for manual search. Approval covers the reviewed messages only. Enabling recall and future capture are separate choices.

### Follow an approved transfer

Click **GBrain** at the bottom of the canvas or open **Data → Transfers**. Closing Settings keeps transfers running while Chatlas is open. Approved work survives restart. Unlock the original connection if prompted. Older transfers with no saved batch identity appear separately.

**Saved** counts active records that Chatlas owns across this workspace, using local GBrain receipts. It includes messages, summaries and facts from transfers and subsequent saves. A blank chat adds nothing. An eligible prompt and reply each add one after acceptance. Queued records show as pending. A replacement counts once and a withdrawal removes the active record. The bar shows transfer progress while work is running, paused or needs attention. Click it to see completed batches and their original totals. The bar makes no requests to GBrain and cannot verify changes made by other clients.

- **Accepted** counts each committed, embedded or indexed record once. Only approved jobs contribute to the total. A batch containing summaries or saved memories shows a record breakdown. **Embedded** confirms embedding. **Indexed** requires an explicit indexing acknowledgment. **Indexing unconfirmed** means no such acknowledgment was received.
- **Project details** shows progress and errors by destination. Pause, resume or retry failed work there. Cancelling stops remaining uploads. Already accepted and in-flight records can still exist at the destination. Lost responses are checked against the original request before retry, including after restart. If a manual write has no accessible receipt, check GBrain before re-entering the text. The job log does not retain the manual text.
- **Test search** lets you choose one accepted message from the batch. Only running the check sends your paraphrase to the selected source. A successful sample requires a first-place semantic match that keyword search missed. An inconclusive result leaves transfer counts unchanged. A sample never confirms indexing for the whole batch. **Preview context** shows which evidence a particular request would actually include.
- Use **Settings → Memory → Transfer → Review synchronized records** to withdraw an owned record.

Switching providers keeps both stores intact. Deliberately moving an accepted Native memory hands ownership to GBrain after acknowledgment. The prior local row is retained as inactive history and excluded from recall and search. Moving a supported GBrain fact back stages it privately, then publishes the Native row only after verified withdrawal. A remote duplicate owned by another client is never automatically deleted by Chatlas.

**Forget** withdraws the memory. Correction and withdrawal hide its directly cited Chatlas evidence from recall and repeat transfer to that connection. Separate source pages may still exist in GBrain. To withdraw an owned page as well, open **Transfer → Review synchronized records** and select the page marked **hidden from recall**.

Removing or archiving a source can also withdraw its owned projections. For a project move, see [automatic GBrain delivery and removal](#automatic-gbrain-delivery-and-removal). Chatlas suppresses known withdrawals immediately and tracks outstanding work at the old destination. A conflicting remote revision requires review. Chatlas never forces a replacement. A withdrawal leaves original conversations in Chatlas and cannot recall copies already sent to a model, another app, a backup or an independent derived store. Permanent conversation deletion still uses the normal Chatlas confirmation.

## Browse and search an import

On the standalone desktop, **Memories** and **Knowledge** start in the current project. Use the project picker to visit **Unassigned**, a named project, or **All my projects**. This is a browsing choice. It leaves the active chat, draft, sharing rules and write destination alone. Return to the active project to manage its records. The current Native project keeps its existing memory editor.

If your import used **folders**, select the project that received the import and use **All folders** to choose a group. There may be many folders under **Unassigned** with no named projects. Folder views include nested folders. **Outside folders** shows chats filed directly under a project. Source-wide GBrain facts and Ask are unavailable inside a folder.

1. Look for the conversation and message counts. Chatlas checks local transfer receipts against the current project, branch, content and visibility rules. It lists eligible accepted messages once, even with repeated imports. Shared conversations use anonymous labels. **Transfers** shows the wider transfer history, including work that can no longer be displayed.
2. Use **Everything** to search titles and message text locally and request available GBrain page matches and saved facts. Press Enter or **Search** to submit. Typing alone sends nothing. A project can include permitted shared sources. **All my projects** can send the query to multiple servers. A specific folder restricts page matches to eligible messages there.
3. Expand a conversation to read matching passages. **Map** and **Show message on map** take you to the selection. **Show all** clears a search. **Hybrid search**, **Keyword search** and **Active facts** remain available for a specific source. **Ask GBrain** uses GBrain's own answer model. Search works independently when that model is unavailable.
4. Open the source count to see failures, capability checks and transfer receipts. GBrain can return up to eight pages and 100 facts per source. If a source is offline, local results remain usable. Opening Memories requests available saved facts. The map checks similarity support separately. **Refresh memories** rechecks the inventory after changes.

Receipt counts describe the transfer. A queued embedding was pending at that time. The map reports current coverage only for messages checked against the selected GBrain embedding index. Neither a successful transfer nor a single search confirms full coverage.

### Explore the map

- One dot represents one conversation. Larger dots have more messages. Drag to pan, scroll over a dot to zoom, or select a title and choose **Explore messages**. Dense groups spread out as you zoom. Double-click a dot to open it directly. Use the arrow keys on the focused map, Enter to open, plus or minus to zoom, Home to fit and Backspace to return to the overview.
- **By topic** opens with two independent reads. Dotted lines represent stored GBrain links. Solid lines represent similarity calculated from stored embeddings by the [optional GBrain operation](../../deploy/gbrain-neighbors/README.md). Chatlas sends authorized page identifiers and revisions to their own server. GBrain keeps the vectors and returns scores. Chatlas combines up to three strong, distinct passage matches per conversation pair within one source. It draws a limited set of strong matches and groups connected dots locally. The colors, example titles and approximate distances are visual aids.
- **GBrain links** toggles stored relationships and shows the number of distinct directed message links. The overview draws one dotted line per connected conversation pair. Links within a single conversation appear when you explore its messages. Select a dot to see incoming and outgoing links, their relationship types and the target messages. **Find GBrain links** requests a fresh lookup for a single message.
- Chatlas first checks whether a single-source grant has any visible links. When the count is zero it skips the entire scan. Otherwise it reads eligible links through the extension or walks the stock graph in small batches. Both endpoints must match the selected source, folder and current revisions. Page links to external documents and saved facts are outside the conversation map. The status reports unavailable and partial results separately. A stock walk reads up to 256 links per page, or up to 80 when only backlinks are available. The map stops at 100,000 links per source.
- Larger projects load in batches. Chatlas requests one message per conversation before a second pass. The status first counts page checks, then messages scored. **Pause mapping** finishes the current batch. Browsing and search stay available. Resume within ten minutes or use **Refresh memories** to restart an expired session.
- Conversations without visible connections remain **Ungrouped**. Newer conversations sit nearer the center, based on their latest dated visible message. Open the status at the bottom to check each source. Unconnected message dots remain in message order. Chatlas never fills missing vector matches with keyword guesses or agent output.
- **By reply** follows the original parent links from left to right. Switching views preserves the selected message. Long conversations show 120 messages at a time. Use the inspector arrows and **Go to parent message** to cross page boundaries.
- The **Project**, **Draft** and **Reply** tabs still explain context for the active chat. Change sharing in **Settings → Memory**.

### Ask a saved agent about a selection

Select dots with Ctrl-click, Command-click or **Add to selection**, or choose **Select topic**. Choose **Analyze selection**, an eligible saved agent and a question. In **All my projects**, the first selected conversation sets the project access boundary. A project-only agent cannot use Personal messages. An agent with memory off is excluded.

**Preview request** checks access and page revisions with GBrain. Review the provider, destination, model, instructions, question, passages and omissions. A selection can include up to 512 items. The preview samples across conversations, using up to 16 passages of at most 1,800 characters each, subject to model context. Only **Send reviewed request** starts inference. The review expires after ten minutes, and Chatlas checks access and revisions again before sending.

The model sees the reviewed request without tools, additional chat history, automatic recall or capture. A remote provider can receive the reviewed text. **Suggestions** toggles a temporary dashed layer. Suggested links must quote both selected passages. Verify the agent's interpretation yourself. Analysis leaves GBrain pages, stored links, facts and permissions unchanged.

## Provider and operation boundaries

The workspace owner resolves memory separately from inference providers and custom tools. The small [provider contract](../../src/main/memory/provider.ts) covers retrieval, validation, listing, mutation, capabilities and optional relationships. [Native](../../src/main/memory/native.ts) reuses SQLite retrieval and the existing library. The [GBrain adapter](../../src/main/memory/gbrain.ts) calls a fixed set of supported MCP operations through a [source-restricted transport](../../src/main/memory/gbrainTransport.ts). [Context packing](../../src/core/memoryEvidence.ts) and display remain local.

| GBrain operations | Use |
| --- | --- |
| `recall`, `get_page`, `query`, `search` | Automatic recall, current source checks, hybrid and keyword lookup |
| `list_pages` | Capability discovery only. The transfer inventory uses local receipts. |
| `list_link_sources` | Optional single-source check to skip scanning an empty graph. |
| `chatlas_neighbors` | Optional, source-scoped read for the topic map. Returns revision-bound scores, coverage and batched graph links where authorized. |
| `remember`, `forget` | Accepted facts, preferences, decision provenance, supersession and withdrawal |
| `put_page`, `delete_page`, `get_write_request` | Stable source pages, revision checks, soft deletion and reconciliation |
| `entity`, `traverse_graph`, `get_backlinks`, `find_conflicts`, `entity_timeline` | Authorized neighbors and relationship, conflict and supersession indicators |
| `context_pack`, `delta` | Explicit exploration of relevant and changed records, resolved against current sources |
| `synthesize`, `extract_facts` | Explicit requests only, subject to server configuration and the grant. Synthesis is shown for inspection only when its citations resolve to one through eight authorized pages. |

**Supported** means the operation is advertised. **Enabled** means the applicable schema, authority or configuration was detected. **Verified** means the check succeeded. **Unknown** means the server supplied insufficient evidence. **Unavailable** signals a disabled or missing requirement. **Degraded** signals a reported fallback. A successful handshake alone proves no vector capability. GBrain handles embeddings, indexing, hybrid retrieval, graph operations, consolidation and maintenance. Chatlas does not run privileged maintenance commands.

For hub credentials, offline handoff and backup restrictions, read [Hub and recovery](HUB.md#desktop-boundaries-and-schema-20). Back up and restore GBrain independently.

## Verification

`npm test` includes a controlled MCP peer, recovery checks and a synthetic 4,499-conversation archive. `npm run build` followed by `npm run test:desktop` exercises the Electron workflow with disposable profiles and simulated services.

For a larger local check after building, run `npm run test:bench -- transfer-check 1 transfers`. Use a fresh label for each run. It measures setup, approval, progress and two scans of 4,500 synthetic chats across 49 destinations. It verifies that all 45,800 message IDs appear once in the queue with the sender disabled. Synthetic receipts then exercise inventory, search, layout and branch navigation without any GBrain page writes.

The same benchmark moves 1,200 named-project chats with 12,400 synced records. It checks unique records, separate delivery and removal counts, and zero network requests during the move and repair. It records elapsed time, process memory before and after the move, and the time for each repair batch. All 256 older entries without independent proof must remain inactive. The unit suite separately exercises the 10,000-chat limit, automatic repair on upgrade, and repeated moves during a lost response.

In a Linux x64 run with Node 24.24.0 and SQLite 3.54.1, the local move took 624 ms. Process memory was 902.7 MiB before the move and 903.3 MiB afterward. The four batches of 64 repair candidates each took under 6 ms. These measurements cover a synthetic archive with the sender disabled. Delivery time depends on the connected servers.

To include the Electron map, run `CHATLAS_TEST_EPHEMERAL_PORT=1 CHATLAS_BENCH_MAP=1 node --import tsx tests/bench/transfers.ts` after building. It measures first draw, simulated topic results, zoom, search and renderer memory. Set `MEMORY_MAP_SHOTS` to a temporary directory to capture the synthetic views. For a desktop suite sharing a machine with Ollama, use `CHATLAS_TEST_EPHEMERAL_PORT=1 npm run test:desktop`. On a narrow Linux test display, add `CHATLAS_TEST_HEADLESS=1` to use a virtual 1680 × 1050 screen. The [isolated extension tests](../../deploy/gbrain-neighbors/README.md) verify actual GBrain scoring separately.

The following **live checks write to a real test server**. Use fresh, disposable, non-federated sources named `orchard` and `harbor`, with distinct OAuth grants. Set `CHATLAS_GBRAIN_FIXTURE` to the private directory containing their `orchard.json` and `harbor.json` handoffs. The test accepts only numeric IPv4 loopback HTTP or HTTPS endpoints. Never use a production source.

```sh
npm run test:gbrain
npm run test:gbrain -- --workflow
npm run test:gbrain -- --semantic
```

The first exercises scoped OAuth, real reads, graph links, receipts and writes. The second uses an in-memory Chatlas archive and a tool-free model stub with real GBrain. The third requires an embedding-enabled fixture. It checks three paraphrased queries, server vector metadata, first-place matches and a keyword-only control. Use a separate fixture directory when switching instances. Retire test grants and remove disposable server data after testing.

### Prior single-source integration checks

The earlier single-source integration was exercised against GBrain 0.60.886.0 on a disposable Linux host under WSL with the Windows Chatlas client. The keyless PGLite checks used both direct HTTP and a TLS proxy on loopback with test-only trust. The vector checks used a separate instance backed by a local CPU embedding service running Nomic Embed Text v1.5. The checked grant exposed no evidence of maintenance configuration, so Chatlas reported that state as unknown.

The permission graph, multi-source recall, provisioning contract, complete exchange capture and batch transfers use simulated external services in the automated checks. The Electron workflow uses simulated MCP and inference services. Separate live GBrain checks used a simulated inference provider for Chatlas turns. The chat-model-backed synthesis and extraction response paths were checked with test doubles. Real remote hosts, Tailscale routing and the user's private archive were outside these checks.
