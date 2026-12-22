# Chatvas

Chatvas is an open-source desktop workspace for branching conversations. Read messages directly on the tree, branch from an earlier reply and choose which messages to send to the next model. Each draft is a new node with its own context controls, connection picker and model settings.

![A Chatvas draft with a pinned question, one summarized answer, one full answer and the live context meter](docs/images/branch-context.png)

Chatvas targets Ubuntu and Windows x64. The installer retains the **Chat Nodes Canvas** name and application ID. Local chat works with Ollama or Unsloth Studio. Both cloud connections are optional. See the [cleanup and verification report](docs/phase-0-cleanup.md) for the tested environments.

## Set your defaults

On first launch, choose a default connection. **ChatGPT OAuth** is preselected. You can choose a local server instead, or sign in later. The gear in the upper-right opens **Settings**.

| Section | What you can change |
| --- | --- |
| **Connections** | Set the default for new conversations and existing chats that follow it. Manage ChatGPT accounts and separate API keys, check Ollama or connect Studio. |
| **Models** | Pick a connection, refresh its models and choose a preferred model. Set instructions, output limit, reasoning effort and sampling options where supported. The composer’s model settings let you override these for a folder, chat or branch. |
| **Canvas** | Set node width, automatic height limit, starting zoom, branch spacing and minimap width. Existing manual sizes and saved views take priority. |

Changing the **Connection** picker in a draft saves a choice for that conversation, including after restart. Select **Use global default** to follow future default changes again. A missing or signed-out connection leaves sending disabled until you reconnect or choose another connection. Reopening a cloud conversation does not contact the provider. Choose **Load models** to resume after a restart.

## Get started locally

1. Install [Ollama](https://ollama.com/download) and start it on this computer. Chatvas uses `http://127.0.0.1:11434`. The tested server version is **0.40.24**.
2. If necessary, install a local text model in Ollama before disconnecting from the internet. For example, run `ollama pull qwen2.5:0.5b` once. Check the installed tags with `ollama list`. Chatvas never downloads models.
3. Open the app, or [run it from source](#run-from-source). Check **Local · Ollama** and select a model. Use **Refresh models** after installing or removing one.
4. Type a question. **Preview context** shows the ordered messages, model, destination, estimated input and reply allowance. **Send** starts a streamed reply. Press Enter to send or Shift+Enter for a new line.

If Ollama is stopped, you can still browse conversations and edit drafts. Start the service and select **Reconnect**. If a model disappears, choose an installed model explicitly. The app refuses cloud aliases, models without verified text and context support, and models with built-in example conversations. It requires Ollama's explicit `:local` source selector. An older installation that rejects this selector may need an update.

## Connect to Unsloth Studio

1. Install [Unsloth Studio](https://unsloth.ai/docs/basics/api) and download a chat model in Studio. In Chatvas, open **Settings → Connections → Local · Unsloth Studio**.
2. Use the port shown by Studio, normally `8888`. **Start Studio** reuses a responding server or starts the standard user installation on `127.0.0.1`. If Studio is installed elsewhere, launch it yourself and use its actual port. An instance started by Chatvas runs independently with Hugging Face offline mode enabled.
3. Create a key in Studio’s API settings, paste it into **Studio API key**, and select **Test and save**. Re-enter the key when changing ports. The form accepts Studio keys only. **Remove key** disconnects Chatvas and leaves Studio and your conversations intact.
4. Choose **Local · Unsloth Studio** for a conversation or as your default. Refresh the model list to browse downloaded models. If the preferred model differs from the active one, review the current model and select **Switch to …**. This changes the shared Studio backend and may interrupt other clients. Chatvas blocks switching during its own Studio replies.

Studio handles model discovery, loading and generation. Chatvas uses its loopback API and never scans model directories. Opening a chat never requests a model switch. Before sending, Chatvas verifies the active local model and the context size Studio reports. If Studio does not report a usable context limit, choose another model. After an offline, permission or load error, check Studio, refresh models and retry the draft. Chatvas does not retry a prompt on another model.

## Connect to OpenAI

Open **Settings → Connections → Manage accounts**. You can also choose **Add key** or **Sign in** directly from the picker. Local servers can stay offline while you use these connections.

| Connection | Setup and usage |
| --- | --- |
| **OpenAI API · separately billed** | Select **Add API key**, name the profile and enter your key. Choose **Save key** in Settings, or **Save and use** from the draft picker. Each profile has its own key. Replace or remove it from Settings. The selected API project pays for inference. |
| **ChatGPT plan** | Select **Continue with ChatGPT** and approve the connection in your system browser. Plan usage requires an eligible account, workspace and explicit permission. A signed-in account can have plan access disabled. Select that account and continue again to request permission. **Manage usage** opens ChatGPT settings for plan limits and credits. |

Choose the connection and model for your **next** reply. Selecting a remote profile looks up available models. That lookup sends no messages and generates no reply. The app shows a conservative subset of compatible models with a known context budget. Leave secrets out of profile names and chat messages. Chatvas takes keys only in the settings form and does not read a key from the environment.

**Send**, Enter, **Answer again**, **Regenerate** and **Retry** send immediately to the selected connection unless the request uses an AI summary. For a remote connection, OpenAI receives the prompt, selected history and any applicable instructions, including inherited folder instructions and notes. Checked local replies can be shared this way. Use the **Preview context** eye button to inspect the exact request, destination and estimated size. Requests with AI summaries always pause for review.

For example, ask a question locally, select the API profile and click **Regenerate** on the local answer. Select the original local answer in the tree, choose the ChatGPT account and type a follow-up. Its preview should contain the original question, local answer and follow-up. Returning to the API reply starts a different path.

If a grant expires, select the same registered account in settings and sign in again. **Sign out** stops that account’s active replies and attempts to revoke its renewable session. If revocation cannot be confirmed, disconnect Chatvas in ChatGPT settings. Removing a key or signing out preserves previous messages and their model labels.

## Organize and import conversations

Use **New folder** in the sidebar to group chats. Drag a conversation into a folder, or open its **Organize** menu to move it, add tags, mark it as a favorite, pin it in the sidebar, archive it or move it to trash. Use the conversation filter to find and restore archived or trashed chats. A sidebar pin affects ordering. A message pin changes what goes to the model.

Folder instructions and notes are sent with prompts in that folder and its subfolders. **Ignore parent folder context and defaults** starts a new inheritance boundary. Model preferences apply from global to folder, chat and then branch, with more specific settings taking priority.

Choose **Import ChatGPT** and select a local JSON or ZIP export. Chatvas imports visible text and attachment names, reconstructs branches from parent links and skips already imported nodes on repeat imports. Unsupported or disconnected nodes can be omitted. Check **Archived** for archived imports. Importing requires no provider connection.

## Work with branches

| Action | Result |
| --- | --- |
| **New conversation** or Ctrl+N | Opens a blank workspace. The first question becomes a root card. |
| Select a card header | Highlights its path and places the draft on that branch. Enter and Space also work with a focused header. |
| **Answer again** or **Regenerate** | Adds a second answer to the same question. Change the model first to compare models. |
| **Branch here** | Opens a draft under a completed answer. The original branch stays in place. |
| **Edit** | Copies a prompt into the draft. Sending creates a sibling question and a new reply. **Cancel edit** discards the edit. |
| **Stop** and **Retry** | Preserves the partial reply and starts a fresh answer from the original question. |
| **Retry save** | Tries to save the existing result again after a storage failure. No additional inference occurs. |

### Choose what the model sees

The highlighted path determines where a reply goes. The checkboxes determine which completed messages the model sees. Change a **Context** checkbox directly on a card or open **Context** in the draft for the full checklist, including folded branches.

- **Current path** restores the default history for this prompt. **Whole tree** checks every completed message in this conversation. **Clear** removes optional history.
- The checkbox beside a message changes just that message. **Branch** changes that message and all its descendants. A dash indicates a partial selection.
- The prompt is always sent last, exactly once. Chatvas tells the model which messages are pinned across branches and which messages from other branches you selected for this request. The numbers in these instructions match **Preview context**, where a summary counts as one message. An omitted parent leaves the selected reply available. Shared history appears once. Local database IDs stay on the device.
- A custom selection stays with its unsent draft when you switch branches. After a successful send, the next draft starts with its current path and any pins. Closing the app discards unsent selections.

### Manage context as a conversation grows

The meter above the text box updates as you type or change the model, reply limit or selected history. It shows a conservative input estimate and how much room remains after reserving space for the reply. Hover for the window size and reply allowance. The estimate uses UTF-8 bytes plus formatting and safety margins, so it can be higher than the provider's token count.

- **Pin** a completed message on a card or in **Context** to include it in full on every branch of this conversation, even after **Clear** or a restart. Unpin it to make it optional again. Pins also go to a newly selected connection.
- **Auto-summarize older messages** is on by default. Above 85% of the input budget, Chatvas starts shortening older history, keeping the latest exchange in full when possible. The setting is saved per conversation. If the result still exceeds the budget, sending stops and your draft stays intact.
- **Summarize** includes that message and its descendants as a summary. **Summarize tree** selects all completed branches for a handoff. Forks stay separate and shared history appears once. Uncheck individual messages to exclude them. Click **Summary** to restore that branch or **Whole tree** to remove all manual summaries.

#### Choose a summary method

Open **Context** in the draft. Chatvas remembers your choice for this conversation and uses it for both manual and automatic summaries. Both methods can miss details. Pin anything that must reach the next model word for word. The original messages stay intact.

- **Quick excerpts** is the default. It ranks sentences locally using keywords, questions, numbers and position. It makes no model requests. Use [**Preview context**](docs/images/context-preview.png) to check the excerpts.
- **AI summary** uses the connection and model selected for the reply. It asks the model to preserve requirements, corrections, decisions, exact values and open questions, and to distinguish proposals from agreed work.

1. Select **Summarize** or **Summarize tree**, or let the 85% threshold select older messages. Click **Review AI summary** above the text box. The meter shows the estimate before summarization. You can review even with an empty draft.
2. Check the sources, destination, summary instructions and request count. **Generate summary** sends the original text of those sources to the displayed model. This excludes pins, unchecked messages, your draft and folder instructions. Separate branches and long transcripts can require multiple requests. Remote requests use your ChatGPT plan or API billing.
3. Choose **Compare with original messages** to check each result. Use **Edit summaries** and **Apply edits** to correct omissions. The final preview shows the exact text and updated size. **Send** uses that text for the reply. **Back to draft** lets you keep writing.

Chatvas keeps the latest set of generated summaries and applied edits in memory for matching sources, model and connection. Reopening the same preview reuses them. Generating another set or closing the app clears the previous set. If generation stops or fails, partial output is discarded. You can retry or switch to **Quick excerpts**.

### Arrange and navigate the canvas

- Drag a grip or card header to move one node, including the first message and the draft. **Shift + drag** moves a branch with all descendants, even folded ones. On a focused grip, use arrow keys to move and Alt for finer steps.
- Drag an edge or corner to resize. A width-only change keeps automatic height. A fixed height scrolls as text arrives. Focus the lower-right handle and use arrow keys to resize by keyboard. **Reset size** restores automatic sizing.
- **Auto-organize** lays out the tree from top to bottom. Use the adjacent arrow and **Selected branch** to arrange only the selected subtree. **Undo layout** restores the previous positions. These actions preserve conversation content, context, folds and sizes.
- Drag the background to pan. **Center node** centers the selected message at the current zoom. **Fit to view** shows the visible tree. On the minimap, the teal outline marks the selection and the orange **Input** dot follows the current draft. Click orange to center the input and resume typing, or teal to return to the selected message. Both markers support Enter and Space and preserve the draft, reply target and context.

Each conversation can have one active reply. You can inspect another branch, switch conversations or change the next model while it streams. Unsent drafts stay attached to their original conversation and target during the session. Closing the app discards unsent drafts.

## Verify offline operation

Ollama has its own cloud controls. Chatvas leaves those settings alone. For a reproducible offline check, first install a model and make sure only one Ollama server owns the loopback port. If a desktop app or service already runs Ollama, stop that instance before starting a separate one. Use a terminal with access to the directory holding your installed models.

On Ubuntu, run

```sh
OLLAMA_NO_CLOUD=1 OLLAMA_HOST=127.0.0.1:11434 ollama serve
```

In a Windows PowerShell session, run

```powershell
$env:OLLAMA_NO_CLOUD = '1'
$env:OLLAMA_HOST = '127.0.0.1:11434'
ollama serve
```

Look for `Ollama cloud disabled: true` in the server output. Disconnect external networking while keeping loopback available. Refresh models, send a question, generate a second answer and select the first one. Reopen Chatvas and preview a follow-up. Only the selected path and the new draft should appear. Send it to verify that inference works offline.

## Data and privacy

- The archive is **plaintext SQLite** at `chatvas.sqlite` under [Electron's per-user data directory](https://www.electronjs.org/docs/latest/api/app#appgetpathname). Treat it and the adjacent `-wal` and `-shm` files as sensitive. Close the app before copying a backup. Use OS storage protection if you need encryption at rest.
- Selection, message order, attempts, historical models and canvas preferences survive restart. A forced shutdown can lose the newest uncheckpointed text. On restart the app marks abandoned replies **Interrupted**. It never resends an uncertain request. Resolve **Retry save** before closing to keep an unsaved result.
- Credentials are stored separately using Electron’s OS-backed `safeStorage`. With **Session-only credentials**, secrets stay in memory and must be entered again after quitting. This includes Linux systems offering only `basic_text`. Account labels, registration IDs and the host identifier survive sign-out so the app can recognize a returning account.
- The local partition stores appearance, canvas defaults, provider choices and model preferences. The app leaves legacy webview session data untouched. ChatGPT authorization uses your system browser and grants no access to your ChatGPT website history.
- The renderer uses bundled assets, blocks remote loads and treats Markdown as untrusted. Links and images are inert. The app has no analytics sender. Only the main process contacts providers. Remote generation uses the Responses API with `store: false`. OpenAI’s data handling policies still apply.

## Run from source

Use [Node.js 24](https://nodejs.org/) (24.15.0 or newer in the 24.x line) with npm and a desktop session. Run these commands from the repository root.

```sh
npm ci
npm run dev
```

After pulling an update that changes the lockfile, close Chatvas and run `npm ci` again before `npm run dev`. Electron 45 downloads its desktop runtime on first use. Both `npm run dev` and `npm run preview` run the bundled `install-electron` command before electron-vite looks for the executable. The first launch needs internet access unless the binary is already cached. Later launches reuse the installed runtime.

For a production build and an unpacked application in `release/`, run `npm run pack:dir`. For installers, use the command for your target OS. These commands build locally with publishing disabled.

```sh
npm run dist:linux -- --publish never
npm run dist:win -- --publish never
```

On Linux, run as a regular user with Chromium sandbox support. The AppImage also requires a working AppImage runtime or extraction. The Debian package provides the `chat-nodes-canvas` command.

## Tests

```sh
npm test
npm run build
npm run test:desktop
npm run test:performance
```

- `npm test` runs the unit and integration tests for the conversation engine, temporary databases, request serializers, stream parsing and account recovery. The OAuth fixture uses a local callback and ephemeral signing keys. No OpenAI credentials or paid requests are required. `npm run typecheck` runs strict TypeScript checks. `npm run build` includes this check before bundling.
- The two graphical suites run real Electron windows in temporary profiles. They require **port 11434 to be free** for a loopback fixture. Run them separately from the real Ollama check. They do not stop an existing service. On a headless Linux test host use `xvfb-run -a -s "-screen 0 1920x1200x24 -nolisten tcp" npm run test:desktop` and the same prefix for the other desktop suites.
- Set `CHATVAS_EXE` to the full path of an unpacked or installed executable to exercise the package. Leave it unset to use the production bundle in `out/` with the development Electron binary.
- For live testing, start a real offline Ollama server as above. `CHATVAS_TEST_MODEL` must name an installed chat model. Optionally set `CHATVAS_TEST_SECOND_MODEL` to exercise model switching after restart. All test conversations use temporary data.

```sh
export CHATVAS_EXE=/usr/bin/chat-nodes-canvas
export CHATVAS_TEST_MODEL=qwen2.5:0.5b
export CHATVAS_TEST_SECOND_MODEL=qwen3:0.6b
npm run test:ollama
```

On Windows use PowerShell environment variables such as `$env:CHATVAS_TEST_MODEL = 'qwen2.5:0.5b'`. Set `$env:CHATVAS_EXE` to the installed `Chat Nodes Canvas.exe` path.

## Architecture

Electron main owns the TypeScript turn engine, `node:sqlite` archive, credential vault and provider connections. A sandboxed preload exposes a fixed set of operations and a change subscription. The main process checks the sending window, frame, document and payload. Schema 3 adds the organizer and ChatGPT import mappings to the earlier archive and registration tables.

React Flow renders separate prompts, replies and a draft. The [custom layout](src/renderer/src/components/layout.ts) reserves space for subtrees and positions cards from the roots down. Folding changes visibility while keeping hidden descendants available for branch moves and context selection.

The renderer's meter and the main process use the same [context planner](src/core/contextPlan.ts). Main rebuilds the request against the archive and verifies the selected destination, review and budget before sending. Quick excerpts run locally. AI summaries require source approval and final review. The [Phase 1 report](docs/phase-1-verification.md) records the earlier three-connection implementation.

## License

[MIT](LICENSE). Ollama and model weights are obtained separately under their own licenses. The ChatGPT mark is used solely on the approved sign-in button under [OpenAI’s UI guidance](https://developers.openai.com/siwc/ui-ux-guidelines).
