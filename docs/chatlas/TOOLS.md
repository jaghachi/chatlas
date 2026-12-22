# Project tools

Tools start off. Only the local owner can enable a project in **Settings → Tools → Access**. Private Unassigned has no tools. A grant is specific to the project, caller, binding revision, material revisions and expiry. Turning access off revokes grants. Review again to resume. A revoked source can no longer be used for another request. Previously delivered content remains with its recipient.

## Register a local server

Under Servers, enter a trusted absolute executable path, one argument per line, an absolute working directory and any required environment **names**. Inspect the preview. Never put a key in a path, argument, label, description or tool input. Local programs run as the current OS user and can do anything that user can do outside Chatlas. Only trust software whose behavior, dependencies, effects and access you have verified independently.

Trust server records a fingerprint. Provide connector-specific secret references shown under the registration through the owner's approved secure environment. The stdio launch masks SDK defaults except the required system runtime root. It passes only those connector variables, without shell expansion. Review tools launches a short-lived child and obtains its definitions through the [official MCP SDK](https://github.com/modelcontextprotocol/typescript-sdk) and [stdio transport](https://modelcontextprotocol.io/specification/latest/basic/transports). No discovery over the network or HTTP connector is enabled. Restart the owner after changing environment bindings.

Review each definition. Set a unique public name, effect, concrete resource and output limit. Lock all resource selectors. Only bounded scalar inputs on reviewed tools are supported. General forwarding, shell, SQL, URL tools, arbitrary schema references, patterns, files, rich outputs and recursive publication of Chatlas are unsupported. The gateway validates a constrained schema before [Ajv](https://ajv.js.org/security.html) compilation. A read annotation is insufficient to approve a tool. Executable and file arguments are fingerprinted. This is not a sandbox or an attestation of every transitive dependency. Disconnect a changed server and review a new registration.

## Pair a client

1. Create a distinct Ed25519 signing key using a secure credential manager. Configure the client process to read its private PKCS#8 DER value, encoded as base64url, from the protected environment variable `CHATLAS_CLIENT_KEY`. Do not commit this value or put it in arguments, URLs, configuration files, console output or logs. From that client environment run `npm run --silent mcp:identity` to print only its public identity.
2. Under Clients, confirm that identity locally, name the integration and set an expiry. The owner opens a loopback-only ephemeral port for paired clients. The local profile descriptor contains its port and public key. Protect the profile directory from other writers. Both sides authenticate each request with fresh challenges and [Node signing and verification](https://nodejs.org/api/crypto.html#cryptosignalgorithm-data-key-callback). Local IPC assumes a trusted OS and profile. The descriptor alone grants no access.
3. Grant individual tools in Access. Search and source reading require explicit selection of whole source revisions. Read source returns at most 2,048 characters. Share branch requires its own grant, then a recipient, ordered preview and expiry. Give the client only the resulting opaque snapshot ID. Revoking the snapshot or forgetting a source invalidates access. There is no traversal of linked attachments, summaries, side branches, activity or agent histories.
4. Use the generated [Codex stdio settings](https://learn.chatgpt.com/docs/extend/mcp) under Clients. Replace the two paths in this redacted example with the paths displayed for this checkout. The bridge starts in the project root and requires Node 24 and the installed development dependencies.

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

[Ollama tool calls](https://docs.ollama.com/capabilities/tool-calling) use ordered local tool messages. [Responses calls](https://developers.openai.com/api/docs/guides/function-calling) use local functions and matching call IDs. Only an opaque [encrypted continuation](https://developers.openai.com/api/docs/guides/reasoning) is passed back to the same provider in memory. The [plan route](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations) groups local functions under the [Chatlas namespace](https://developers.openai.com/api/docs/guides/function-calling#defining-namespaces). The API key route sends them directly. A mismatched namespace stops the round. Chatlas enables no hosted tools. Other adapters keep tools unavailable until they support a full round trip.

An **outcome unknown** is never a cue to rerun. Verify the effect at the destination, then record the observed result under Audit. The tool receives the stable invocation ID in MCP metadata for servers supporting deduplication. A local commit cannot guarantee exactly-once effects at another process. The audit omits raw arguments, memory and responses. Authorized activity in the originating conversation can expose a screened excerpt. Use result as context adds a fixed data card. Secret masking is best effort. Inspect content before sharing.
