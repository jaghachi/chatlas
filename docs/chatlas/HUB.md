# Chatlas foreground hub and recovery

Use standalone for normal desktop work. The optional hub runs in the foreground. Use **Node 24.24.0** for it. The source accepts Node 24.x from 24.15, but 24.15.0 exited intermittently in the [controlled recovery loop](PERFORMANCE.md#foreground-recovery). Run commands from the same checkout as the desktop. It owns the same local `chatvas.sqlite`. Closing its terminal, sleeping or powering off the host makes the hub unavailable. The source project installs no service and configures no remote network.

## Choose one owner

1. Start with the normal source workflow. An existing development workspace remains under `<appData>/chat-nodes-canvas`. Use a private local SSD directory and a private OS account. Keep the entire live profile, database and [WAL files](https://www.sqlite.org/wal.html) off shared and synchronized drives. Chatlas rejects recognized network filesystems, UNC paths and linked database files. Check mapped drives and OS access controls separately.
2. In **Settings → Hub**, note the workspace ID. Open **Settings → Connections → Hub access** and select **Authorize this desktop** to register an editor for 30 days, using a distinct signing key encrypted by Electron safeStorage. Confirm the native dialog. The optional setting copies only a local Ollama or LM Studio profile ID and selected model. Existing conversation overrides and user-selected defaults still take priority. Chat text, tuning and grants are resolved into each approved job. Unsent drafts stay in the window. Hub selection, viewport, folds and pins are keyed by client and conversation. Standalone keeps its original view.
3. Stop sending work. Let replies finish or stop them explicitly. Pause discussions at a checkpoint. Close the current owner. Closing a hub client only detaches it. Stop the running hub from its own console. Maintenance refuses a competing owner. In the commands below replace uppercase placeholders, including the **absolute** profile path and path to a private backup plan.
4. Prepare the transition. Record the returned checkpoint digest independently. Accept it in a new invocation. Keep the owner stopped between commands.

```sh
npm run hub -- status --workspace "PROFILE"
npm run hub -- prepare --workspace "PROFILE" --to hub --confirm WORKSPACE_ID --plan "PLAN"
npm run hub -- accept --workspace "PROFILE" --checkpoint DIGEST
npm run hub -- --workspace "PROFILE"
```

The last command runs until stopped. Setting `CHATLAS_WORKSPACE` explicitly in that terminal allows `npm run hub` with no arguments. Look for `ready`. Open the authorized client with the usual desktop commands.

```sh
npm install
npm run dev
```

In a checkout with dependencies already installed, start with the second command. Avoid updating dependencies underneath a running owner. The composer names the execution host. Local Ollama and LM Studio now refer to that machine. This Node host cannot unlock the Electron vault. Sign-in, encrypted Studio credentials, API profiles and plan access remain unavailable here. To reauthorize those connections locally, return to standalone. [OpenAI's self-hosted VM guidance](https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms) has separate registration, protected transfer and refresh requirements. This workflow does not implement credential transfer. No desktop entitlement is assumed.

For a return on the same device stop the hub. Repeat prepare with `--to standalone` and the latest owner data, then accept the **new** digest. Start the desktop normally. External file dialogs, account administration, project and grant changes, and import/export belong to the local owner. Editors can read the full workspace, edit graphs, review and run models and manage their own work. Grant this role only to a trusted local user. The observer role receives completion status for a single project. Paired integrations use separate restricted identities.

### Health, shutdown and recovery

- Type `health` at the foreground console to see counts, backup age in milliseconds, stale flag, size ceiling, retention and the last checkpoint. No prompts, grant arguments, keys or credential files appear in health. Type `stop` for orderly shutdown. Ctrl+C also requests shutdown. The app records interrupted model and discussion attempts. A running backup finishes before normal exit. Restart with the same workspace. No automatic submission, attempt retry or approval follows a reconnect.
- Local clients use signed challenge and response messages over loopback. Their descriptor contains a port and an ephemeral public key. Keep the profile private. A disconnected window retains its drafts until closed. Reconnect refreshes the authorized snapshot when necessary. Review again before sending. An identical retry of a committed send can return its original attempt only to the same authorized principal. A deliberate retry after interruption is a new attempt.
- To enroll another operator-controlled **local** key while stopped, use `npm run hub -- enroll --workspace "PROFILE" --role editor --public-key PUBLIC_KEY --confirm WORKSPACE_ID`. For an observer use `--role observer --project PROJECT_ID`. Record the returned client ID. Type `revoke CLIENT_ID` at the local console to terminate that editor or observer. [Project tool grants](TOOLS.md) remain separate.
- Both runtimes take the same exclusive kernel reservation before opening the archive. The private `chatlas-lease` directory records its port. A crash releases the socket. A new owner must reacquire that exact port and verify the record. Wait for conflicts to clear. Do not remove ownership files to force startup. The persistent mode and generation must agree with the database. The desktop never takes over a hub archive.
- A failed or interrupted transition blocks both writers. Use `status` to inspect it. For a pending handoff, finish with the recorded digest. For an abandoned local transition, `npm run hub -- recover --workspace "PROFILE" --confirm WORKSPACE_ID` verifies integrity, identity and generation and returns to the prior owner. A fenced or quarantined copy requires its own recovery procedure.
- Use `approvals PROJECT_ID` only on a private foreground console. It shows the pending destinations, operation IDs, exact untrusted arguments and expiry for that project. Avoid terminal logging. Verify the intended change independently before entering `tool {"op":"approve","id":"INVOCATION_ID","stamp":"APPROVAL_STAMP","allow":true}`. Use false to decline. The one-use stamp expires with the request. The health command reports only pending counts, subscribers and event buffer usage.
- Open the discussion to review interrupted slots. Accepted contributions remain intact. Reconcile any unknown external effect with the destination before using its audit controls. Never infer success from an absent response. Local tool approvals expire if the operator is absent.

## Desktop boundaries and schema 20

The standalone owner controls Codex, external service choices, permission prompts, generated file access and browser sessions. Hub clients cannot set node overrides, answer desktop reviews, launch a browser or use the desktop to open a file or link. Pairing a client never grants these controls. Existing project grants and role checks still govern the hub.

Schema 12 stores generated files and ordinary source metadata with their answers. Protect recovery images accordingly. Backups exclude browser profiles and site data, runtime resume records, session permissions, Ollama web credentials, hosted resource settings and Google display history. Short-lived signed citations lose their usable targets. A restored tool preference grants no authority. Check credentials, reselect any unavailable service and grant project access separately. Open history before sending a new prompt to check what survived. Reopening an answer never runs it again.

Schema 13 adds imported history, group destinations, saved JSON mappings, Recovery records and chunked attachment data. The snapshot includes imported file bytes. Keep enough free space for the larger database. The 8 GiB encrypted snapshot limit is independent of ZIP intake and the 64 MiB native Chatlas JSON exchange format.

Schema 14 saves each message’s AI summary and edits separately for the standalone owner and each hub editor. The same editor can reuse them after a restart. Revoking an editor removes that editor’s saved summaries. Encrypted snapshots include standalone summaries and exclude editor-specific summaries along with the client identities. Portable conversation exports omit the saved summaries. Send approvals remain temporary.

Schema 15 adds [memory providers](MEMORY.md), project bindings, transfer manifests, write receipts and withdrawal records. Encrypted snapshots retain conversation inputs, including evidence that went to a model. They clear credential references, disable automatic capture and hub-editor access, discard unstarted previews and pause transfers. Restore cancels unstarted standalone uploads. Review ambiguous writes and withdrawals before retrying. Supply the latest deletion ledger to block withdrawn objects. Back up GBrain separately.

Schema 16 adds the approved GBrain read-source list, memory permission map positions and an optional [project provisioning service](MEMORY.md#nas-provisioning-api-contract). Encrypted snapshots keep assignments, sharing rules and layout. They remove provisioning settings and clear connection credentials. Verify the rules and reconnect deliberately after restoring.

Schema 17 records [import progress and message membership](imports/README.md#optional-gbrain-transfer). The standalone owner handles import review, source assignment and transfer approval. Restarting the same workspace retains approved jobs and requires a fresh preview for unsent, unapproved messages. Encrypted snapshots keep committed conversations and message identities, close unfinished import reviews and clear import options. Restoring a snapshot grants no permission to provision sources or initiate a transfer.

Schema 18 remembers the local Codex project folder for each conversation. Only the standalone desktop can read or change this choice. Encrypted snapshots and portable conversation exports omit these paths.

Schema 19 records [project moves](MEMORY.md#moving-conversations-between-projects), original memory references, temporary access restrictions, repair progress and separate GBrain delivery and removal requests. The owner moves chats on the standalone desktop. Hub clients cannot change project membership. A change invalidates earlier event cursors and affected previews. Clients reload current data under their own permissions, even if the chat returns to its original project.

Schema 20 reconciles the two local schema 19 layouts. It adds missing library refresh and destination fields, updates change tracking, and creates missing transfer queue indexes. Existing records, approvals, transfer receipts and repair progress are preserved. Unknown historical destinations stay unset. This upgrade requires no GBrain server changes.

Before upgrading, Chatlas verifies a local recovery copy including memory and citation counts. If migration fails, keep the original and recovery copy together and investigate before retrying. Never overwrite a workspace containing newer edits. After activation, the owner checks earlier move associations in local batches. This check cannot authorize an external write.

Supply the latest deletion ledger when restoring. Chatlas applies known later moves, deletions, forgotten IDs and withdrawals before rebuilding search. A missing destination is recovered in isolation. Backup copies retain request identifiers and fingerprints for checking uncertain outcomes. Restored transfers remain paused even after unlock. Review the original server, grant and pending work in **Data → Transfers** before retrying. Keep the workspace offline if permissions, source revisions or the last safe copy are uncertain.

Configure memory as the standalone owner before handoff. The hub has its own session-only vault. Its owner command `memory` lists connection IDs and state. A supervisor can send `memory-unlock {"id":"CONNECTION_UUID","secret":"GRANT_SECRET"}` on a private, unlogged stdin pipe. Interactive terminals are rejected. The hub checks the same source and principal and discards the secret on shutdown. Never pass credentials as command arguments. Authorizing external recall and capture for editors is a separate project setting. Remote editors cannot administer connections, initiate transfers or grant themselves provider access.

Recovery verifies the original manifest and ciphertext before migrating a detached older database. Tests cover schema 10 through 19 snapshots and current restores with imported attachments, summaries and memory grants. Keep the old recovery material until you verify the new workspace.

## Encrypted backups

Create a restricted, existing backup directory and a plan file outside the live profile. The sample values set a 2 GiB ceiling and keep five verified backups. Use an age recipient from an independently secured recovery identity. Store the private identity and verified checkpoint digests separately. A public recipient can create ciphertext, so restore only a backup from a trusted source with a separately recorded digest.

```json
{
  "destination": "ABSOLUTE_PRIVATE_DIRECTORY",
  "recipient": "PUBLIC_AGE_RECIPIENT",
  "retain": 5,
  "maxBytes": 2147483648,
  "intervalHours": 24
}
```

Omit `intervalHours` to disable scheduling. For manual backup with the owner stopped, run `npm run hub -- backup --workspace "PROFILE" --plan "PLAN"`. For in-process backups add `--plan "PLAN"` to the foreground command and type `backup`. An interval enables scheduled backups while that process is running. A missed interval is checked at startup. A failed scheduled transfer retries in an hour. Health marks an absent or overdue checkpoint stale. Check free space and verify your ability to decrypt a new recipient's first snapshot before reducing retention. Keep several additional copies under separate control.

[Node's SQLite backup API](https://nodejs.org/api/sqlite.html#sqlitebackupsourcedb-path-options) stages a [consistent snapshot](https://www.sqlite.org/backup.html) under the restricted profile. Document text, anchors and durable revisions live inside SQLite. Original files remain with the user. The copy discards credential references, grants, clients, registration state, pending dispatches, cached results, model listings and search indexes. Active work becomes interrupted. The audit and uncertain-effect ledger survive. For staged copies of 4 MiB or larger, a dedicated [Node worker](https://nodejs.org/docs/latest-v24.x/api/worker_threads.html) verifies the offline database before and after scrubbing. The owner waits for the worker to close before publishing or clearing the stage. Compaction removes unused pages before the manifest records file size, checksum, schema, version, time, counts and workspace identity. [age-encryption](https://github.com/FiloSottile/typage) encrypts the manifest and final bytes before transfer. Only completed, rechecked encrypted files advance retention. Failed transfers preserve the previous checkpoint. A power loss can leave private staging files or incomplete ciphertext. Keep the staging disk protected, inspect leftover stages after stopping the owner and preserve verified backups. The plaintext migration rollback copies under `migration-recovery` also require local protection.

Minimum space checks allow three times the live SQLite size for local staging plus 16 MiB, and space for the snapshot at its destination. Allow extra for WAL growth, encryption overhead and retention. The implementation caps encrypted files at 8 GiB. A future restricted share may receive completed encrypted backups. No NAS destination or transfer has been configured or qualified.

### Offline validation and activation

Use a fresh, empty, restricted local directory. The restore command reads a single age private identity from a secure manager through noninteractive standard input. Never put the identity in arguments, a URL or shell history. Supply `--source "LATEST_PROFILE"` when an authoritative local deletion ledger is available, after stopping its owner.

```sh
npm run hub -- restore --workspace "FRESH" --file "BACKUP.age" --checkpoint DIGEST --source "LATEST_PROFILE"
```

The command exercises the manifest, integrity, foreign keys, counts, a branch, scoped memory and a paused debate when present. It reconciles known deletion records, rebuilds the search index and reports the checkpoint, byte size and restore time. The result stays offline in quarantine, with dispatch and recall unavailable. No provider, client registry, agent scheduler or network listener is started for restored work. Before any activation, review gaps since the checkpoint. Old snapshots can revive material deleted later. Without the latest deletion history, keep the entire restored workspace quarantined until the operator has reviewed this risk. Pair clients and reauthorize credentials and grants afresh after activation.

### Moving the authoritative copy

1. On the destination, reserve a **new** directory using `npm run hub -- reserve --workspace "FRESH"`. Give the resulting destination ID to the source operator.
2. Stop the old owner. Run prepare with the correct target, workspace confirmation and plan, adding `--destination-id DESTINATION_ID`. This freezes the source and returns a digest and a separate handoff ticket. Keep the source offline for rollback. Handle the ticket privately. Only the checkpoint made for that reservation can be used for a routine move.
3. Deliver the encrypted file and independently verified digest to the destination. Restore there as above, omitting `--source` when the latest ledger is already inside the frozen snapshot. Check identity and the restore report. Pass the ticket through protected noninteractive input to `npm run hub -- activate --workspace "FRESH" --to hub --confirm WORKSPACE_ID --review-deletions`. Activation rechecks the quarantined archive. No transfer, service or login is automatic.
4. For a return, repeat the same process from the latest authoritative owner to a **new** destination with `--to standalone`. An offline original is not current. Keep it fenced. Never merge two histories automatically.
5. If the previous machine is lost, isolate the missing owner and revoke its network and provider access before considering a replacement. A backup alone cannot establish that it stopped. For operator-confirmed disaster recovery only, supply `--isolated-owner "I isolated the missing owner WORKSPACE_ID"` to activate instead of the ticket. This is an operator assertion, with no distributed fencing guarantee. Review the deletion gap and reauthorize all access.

## Optional private reads

Only the local path is enabled by default. The paired protocol was exercised behind a synthetic HTTPS proxy. Actual private networking, device registration, tailnet changes, external accounts and deployment remain separate decisions.

For a future deployment, restrict [Tailscale grants](https://tailscale.com/docs/features/access-control/grants) to designated source devices, the chosen host and TCP 443. Review overlapping ACLs and sharing. Use [Serve](https://tailscale.com/docs/features/tailscale-serve) for private HTTPS on the approved tailnet name with an exact proxy to the loopback listener. Keep the configured HTTPS Host and Origin, and route only `POST /chatlas/v1`. No Funnel, wildcard listeners, general proxy, network MCP server or provider port exposure. The optional foreground arguments are `--private-origin https://HOST.TAILNET.ts.net --loopback-port PORT`. The only upstream address is 127.0.0.1. An origin string or forwarded header never authenticates a caller.

### Pair one integration

- Enable its project locally first. Reserve a separate Ed25519 key for each device and another for each integration. Supply the PKCS#8 DER values encoded as base64url from a protected credential manager to the paired process in `CHATLAS_DEVICE_KEY` and `CHATLAS_CLIENT_KEY`. The sample requires an external secure credential manager. Avoid saving private material in project files, client configuration, console logs or URLs.
- In the foreground host console type `invite ` followed by one line of JSON. Use the actual project UUID and a future expiry in Unix milliseconds, up to 90 days. The optional `agent` is an immutable local agent reference with `id` and `revision`. Its tools narrow the two allowlists further. The console issues a one-time secret valid for 90 seconds. Deliver that secret privately and separately from any public profile.

```json
{"projectId":"PROJECT_ID","device":"Authorized laptop","client":"Research reader","deviceTools":["chatlas_search_memory","chatlas_read_source","chatlas_read_branch"],"clientTools":["chatlas_search_memory","chatlas_read_source"],"expires":0}
```

- On the paired device set the public variables in the profile below, plus the exact names in `CHATLAS_DEVICE_NAME` and `CHATLAS_CLIENT_NAME`. Pass the one-time secret through protected, noninteractive standard input to `npm run --silent mcp:pair`. Compare the returned scope and fingerprint over an independent channel with `pending` on the host. Only then type `confirm CLAIM_ID FINGERPRINT` locally. The resulting subject binds the two public keys to the approved origin and scope. No read is granted by pairing itself.
- Add an explicit time-limited source grant under Tools when in standalone, or type `tool ` followed by the validated grant record in the local console. Replace the example expiry, UUIDs and full source character count with reviewed values. Use an existing built-in binding revision. Only read grants on the three built-ins can be used over HTTPS. The branch operation also requires a separate reviewed branch share.

```json
{"op":"grant","projectId":"PROJECT_ID","subject":"CLIENT_ID","expires":0,"binding":"chatlas_read_source","revision":1,"permission":"read","sources":[{"conversationId":"CHAT_ID","id":"MESSAGE_ID","kind":"message","revision":0,"start":0,"end":0}]}
```

Use the local owner to revoke a grant or client, for example `tool {"op":"revoke","kind":"client","id":"CLIENT_ID"}`. Every subscription checks the current grant, device and policy and exposes only that client's operation statuses. Revocation ends pending reads. A previously delivered result cannot be recalled.

### Example stdio client profile

Use the [source MCP bridge](TOOLS.md) on the paired machine with Node and the installed checkout. Keep `CHATLAS_OWNER_FILE` unset. No remote database path is involved.

```toml
[mcp_servers.chatlas_private]
command = "node"
args = ["--import", "tsx", "src/bridge/index.ts"]
cwd = "<checkout>"
env_vars = ["CHATLAS_DEVICE_KEY", "CHATLAS_CLIENT_KEY"]

[mcp_servers.chatlas_private.env]
CHATLAS_HUB_ORIGIN = "https://host.tailnet.ts.net"
CHATLAS_WORKSPACE_ID = "<workspace UUID>"
```

The shim uses [Node HTTPS](https://nodejs.org/api/https.html) with normal [certificate and hostname validation](https://nodejs.org/api/tls.html#tlscheckserveridentityhostname-cert). The host checks both signatures, origin, version, workspace, nonce, timestamp within 30 seconds, current credential, session, grant revision, operation and source access. Synchronize clocks. Body limit 64 KiB. Limits are 100 requests per minute per signed identity and 300 in total. Oversized or stale requests, redirects, untrusted certificates and unexpected origins fail closed. See [REST access control guidance](https://cheatsheetseries.owasp.org/cheatsheets/REST_Security_Cheat_Sheet.html).
