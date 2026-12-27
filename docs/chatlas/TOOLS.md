# Tools, browsing and project access

## Choose who runs a tool

Save API accounts, Ollama web credentials, hosted tools and MCP connections in **Settings → Connections**. Open **Settings → Tools → Configure tools** to choose defaults, or **Tool services** in a composer to override them for a prompt. Chatlas selects one service per tool, so web search, image generation and browsing can each have a different source. The original model still writes the answer.

| Priority | Where it applies |
| --- | --- |
| 1. This node | One prompt, even if you switch its writing model. Accepted prompts keep a record of the choice. |
| 2. Global override | Every provider, including Codex. |
| 3. Provider global | All nodes of that provider when the two higher levels inherit. ChatGPT sign-in and OpenAI API are separate. |
| 4. Native | Tools the selected connection, model and runtime can use under their current policy. |

**Inherit** clears the entry. **Native** picks the provider directly and ends the lookup. **Disabled** blocks the tool within Chatlas’s control. A setting for web search cannot prevent arbitrary network activity by a terminal, hook or separately installed connector. Inspect those permissions separately.

For example, set a Claude search service as the global override and OpenAI search as the Ollama provider global. An Ollama prompt uses Claude. Selecting Native on that node bypasses both defaults. Clearing the global override lets other Ollama prompts use OpenAI. A missing credential or expired project grant cannot silently redirect a request. Inspect **Preview context** to see the effective setting, recipient, account, execution and billing. The [provider matrix](PROVIDERS.md) describes which combinations work.

A selected external service receives its tool arguments, such as a query. Chatlas omits the thread from that request. Another model may run and incur charges. Check queries for private information. Native hosted tools execute on the writer’s own request and that provider can see its input. With an external choice, Chatlas suppresses the duplicate native definition when supported. If the writer cannot use the choice, the preview explains why. A compatible native fallback requires fresh consent for that request. A failed read may offer a query-only native search. A denial, revocation, ambiguous write or Stop never authorizes a replacement call.

| Permission for an external service | Effect |
| --- | --- |
| Ask every time | Review the input before each dispatch. This is the initial selection. |
| Allow for session | Approve first use for the bound service, caller and project. **Revoke session permissions** or disconnect to end access. |
| Automatic | Send eligible tool input without another question. Use only for destinations you trust. |
| Disabled | Prevent use, including automatic fallback. |

External writes and sending protected project results to a cloud writer have their own reviews. Neither permission becomes a saved approval. To stop using a broken integration, set that tool to **Disabled** at the appropriate priority, then reconnect or repair the original service. You can restore **Inherit** later. Previous answers stay readable and no prompt is queued for replay.

## Codex run settings

Choose **Codex run** after connecting a folder. Each field resolves from the current prompt, the closest canonical reply ancestor with an override, the conversation, the Chatlas project paired with the resolved local folder, then native Codex. The account is part of the identity. Reasoning and planning limits also use the model. A pin or a visual connection cannot transfer permissions. Reset a field to inherit or use **Reset to inherit** for the selected scope.

Review native file access, approval policy, reviewer, search mode and capabilities in the node before sending. **Send** and Enter can start Codex immediately. **Full preview** shows the effective tool choices and exact new input. Codex may already allow workspace edits and commands without prompting. Chatlas displays requests sent by the runtime and limits responses to supported decisions. Review commands and folders, file changes, access requests, network destinations and connector questions carefully. No persistent rule grant is offered. A disconnected runtime, stale decision or mismatched history requires a new review. Chatlas never edits the Codex configuration to work around an incompatible setting.

## Browse on a branch

Open **Browser panel** to watch or navigate manually. **Use on this node** selects the desktop browser. The tool menu can also set a browser default. Review the site and action before granting access. **Take control** suspends agent input and capture, including queued actions. Log in manually. Check the page before **Hand back**. Visible page text may then go to the selected model. **Stop browser** ends agent control. **Take screenshot** opens a local snapshot without attaching the page to a prompt.

Guest site data belongs to the branch for the session. A fork starts fresh. Under **Profiles**, create or select a named profile to share site data including sign-ins on this device. Each branch keeps its own tabs. Clearing or deleting the profile affects all branches that use it. Cookies and browser storage live outside chat exports and recovery backups.

An external browser uses a reviewed MCP connector. Publish each compatible action with **Tool service → Interactive browser**. Classify navigation, typing, clicking and other changes as writes. Grant each action individually. Select the grouped connector to reuse one process for the branch while the grant and session remain valid. Idle sessions expire. Sign-ins, tab isolation and human takeover depend on that external browser. The built-in panel cannot take control of it.

## Grant project access

Project MCP access starts off. Only the local owner can enable a project in **Settings → Tools → Access**. Private Unassigned has no project grants. Native model capabilities and a user-selected service do not grant access to other chats, memory or project data. Each grant is specific to the project, caller, binding revision, material revisions and expiry. Turning access off revokes grants. Review again to resume. Revoking a source prevents future access. Previously delivered content remains with its recipient.

## Register a local server

In **Settings → Connections → MCP servers**, enter a trusted absolute executable path, one argument per line, an absolute working directory and any required environment **names**. Inspect the preview. Never put a key in a path, argument, label, description or tool input. Local programs run as the current OS user and can do anything that user can do outside Chatlas. Only trust software whose behavior, dependencies, effects and access you have verified independently.

**Trust server** saves the connection and records a fingerprint. Provide connector-specific secret references shown under the registration through the owner's approved secure environment. The stdio launch masks SDK defaults except the required system runtime root. It passes only those connector variables, without shell expansion. In **Settings → Tools → Servers**, select the saved MCP server. **Review tools** launches a short-lived child and obtains its definitions through the [official MCP SDK](https://github.com/modelcontextprotocol/typescript-sdk) and [stdio transport](https://modelcontextprotocol.io/specification/latest/basic/transports). Local discovery uses stdio. Provider-hosted HTTPS servers have their own settings and consent flow. Restart the owner after changing environment bindings.

Review each definition. Set a unique public name, effect, concrete resource and output limit. Leave it as a project tool or assign a **Tool service** to make it selectable as a shared implementation. A mapped tool needs both an active model grant and selection in the tool hierarchy. Lock resource selectors. Only bounded scalar inputs on reviewed tools are supported. Browser actions allow a limited set of selectors and validated web addresses. General forwarding, arbitrary shell and SQL, schema references, arbitrary patterns, file transfers, rich outputs and recursive publication of Chatlas are unsupported. The gateway validates a constrained schema before [Ajv](https://ajv.js.org/security.html) compilation. A read annotation is insufficient to approve a tool. Executable and file arguments are fingerprinted. This is not a sandbox or an attestation of every transitive dependency. Disconnect a changed server and review a new registration.

## Pair a client

1. Create a distinct Ed25519 signing key using a secure credential manager. Configure the client process to read its private PKCS#8 DER value, encoded as base64url, from the protected environment variable `CHATLAS_CLIENT_KEY`. Do not commit this value or put it in arguments, URLs, configuration files, console output or logs. From that client environment run `npm run --silent mcp:identity` to print only its public identity.
2. In **Settings → Connections → MCP clients**, select the project, confirm that identity locally, name the integration and set an expiry. The owner opens a loopback-only ephemeral port for paired clients. The local profile descriptor contains its port and public key. Protect the profile directory from other writers. Both sides authenticate each request with fresh challenges and [Node signing and verification](https://nodejs.org/api/crypto.html#cryptosignalgorithm-data-key-callback). Local IPC assumes a trusted OS and profile. The descriptor alone grants no access.
3. Open a conversation in that project. In **Settings → Tools → Access**, select the paired client as the caller and grant individual tools. Search and source reading require explicit selection of whole source revisions. Read source returns at most 2,048 characters. Share branch requires its own grant, then a recipient, ordered preview and expiry. Give the client only the resulting opaque snapshot ID. Revoking the snapshot or forgetting a source invalidates access. There is no traversal of linked attachments, summaries, side branches, activity or agent histories.
4. Use the generated [Codex stdio settings](https://learn.chatgpt.com/docs/extend/mcp) under **Connections → MCP clients**. Replace the two paths in this redacted example with the paths displayed for this checkout. The bridge starts in the project root and requires Node 24 and the installed development dependencies.

```toml
[mcp_servers.chatlas]
command = "node"
args = ["--import", "tsx", "src/bridge/index.ts"]
cwd = "<checkout>"
env_vars = ["CHATLAS_CLIENT_KEY"]

[mcp_servers.chatlas.env]
CHATLAS_OWNER_FILE = "<profile>/chatlas-owner.json"
```

The equivalent npm entry is `npm run --silent mcp`. Keep stdout for the protocol. This bridge has no database access. Owner absence returns unavailable. The [tools/list and tools/call contract](https://modelcontextprotocol.io/specification/latest/server/tools) is exercised with an isolated SDK client. Live Codex remains unverified. Each custom write requires a unique `chatlas_operation_id`. Keep the same ID for an identical retry. A changed request under the same ID is denied. Recheck access on every call, even after listing or reconnecting.

## Inspect activity

Use the wrench in a project or expand tool activity under an answer. A desktop grant enables manual calls. A model grant advertises definitions on supported requests. The model cannot grant permissions or approve changes. Approve one exact operation, or deny it. Absence, cancellation and stale approval stop dispatch. A separate cloud disclosure prompt precedes result transmission. The model receives bounded quoted evidence or a safe error. A reply allows four tool rounds and eight calls.

[Ollama tool calls](https://docs.ollama.com/capabilities/tool-calling) use ordered local tool messages. [Responses calls](https://developers.openai.com/api/docs/guides/function-calling) use local functions and matching call IDs. Only an opaque [encrypted continuation](https://developers.openai.com/api/docs/guides/reasoning) is passed back to the same provider in memory. The [plan route](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations) groups local functions under the [Chatlas namespace](https://developers.openai.com/api/docs/guides/function-calling#defining-namespaces). The API key route sends them directly. A mismatched namespace stops the round. The provider guide covers per-model hosted tools, protocol limits and additional billing.

An **outcome unknown** is never a cue to rerun. Verify the effect at the destination, then record the observed result under Audit. The tool receives the stable invocation ID in MCP metadata for servers supporting deduplication. A local commit cannot guarantee exactly-once effects at another process. The audit omits raw arguments, memory and responses. Authorized activity in the originating conversation can expose a screened excerpt. Use result as context adds a fixed data card. Secret masking is best effort. Inspect content before sharing.

## Open sources and generated files

Answer activity separates progress, requests, usage and sources from the reply. Citations open validated HTTP or HTTPS targets through the desktop. Inspect the domain before opening. Recognized signed links are session-only and known expiries are enforced. A reopened chat can show an expired source. The app never renews a URL by calling the model again.

Generated images and files have an owner, type and size. Chatlas bounds them to 12 files, 12 MiB each and 24 MiB total per answer. Use **Save** to choose a new file. Open downloads only if you trust their source. A file can be the whole answer. Text-only context receives a description and omits the bytes. Including materials in a plaintext project export can include the full files. Review the export before sharing. Google-grounded display history has extra restrictions described in the [provider guide](PROVIDERS.md).
