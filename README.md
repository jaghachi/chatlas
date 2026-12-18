# Chatvas

Chatvas is an open-source desktop workspace for branching conversations with **local Ollama models**. A single transcript follows the selected path through a tree of saved messages. Choose a different reply, try a second model or revise a question without overwriting earlier branches.

![The Chatvas workspace with saved conversations, the composer and the conversation tree](docs/images/phase-1a-workspace.png)

This checkout implements **Phase 1A** for Ubuntu and Windows x64. It retains the existing **Chat Nodes Canvas** installer name and application ID. It needs no cloud account, API key or separate hub. See the [verification report](docs/phase-1a-verification.md) for tested platforms, commands and limitations.

## Get started

1. Install [Ollama](https://ollama.com/download) and start it on this computer. Chatvas uses `http://127.0.0.1:11434`. The tested server version is **0.40.24**.
2. If necessary, install a local text model in Ollama before disconnecting from the internet. For example, run `ollama pull qwen2.5:0.5b` once. Check the installed tags with `ollama list`. Chatvas never downloads models.
3. Open the app, or [run it from source](#run-from-source). Check **Local · Ollama** and select a model. Use **Refresh models** after installing or removing one.
4. Type a question. **Preview context** shows the ordered messages, model, destination, estimated input and reply allowance. **Send** starts a streamed reply. Press Enter to send or Shift+Enter for a new line.

If Ollama is stopped, you can still browse conversations and edit drafts. Start the service and select **Reconnect**. If a model disappears, choose an installed model explicitly. The app refuses cloud aliases, models without verified text and context support, and models with built-in example conversations. It requires Ollama's explicit `:local` source selector. An older installation that rejects this selector may need an update.

## Work with branches

| Action | Result |
| --- | --- |
| **New conversation** or Ctrl+N | Opens a blank workspace. The first question becomes a root card. |
| Select a card | Shows its path in the transcript. Focus a card and press Enter or Space to select it with the keyboard. |
| **Answer again** or **Regenerate** | Adds a second answer to the same question. Change the model first to compare models. |
| **Continue here** | Starts a follow-up from a completed reply, keeping its existing children. |
| **Edit and send** | Creates a sibling question and a new reply. **Cancel edit** discards that edit. |
| **Stop** and **Retry** | Preserves the partial reply and starts a fresh answer from the original question. |
| **Retry save** | Tries to save the existing result again after a storage failure. No additional inference occurs. |

Use the tree controls to collapse branches, locate the selection, fit or zoom. Drag the background to pan and cards to reposition them. These changes affect the view only. You can hide either side pane. The sidebar includes title search and five themes.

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
- The local partition stores appearance and model preferences. The app leaves legacy webview session data untouched. It does not import website conversations or use browser sign-in.
- The renderer uses bundled assets, blocks remote loads and treats Markdown as untrusted. Links and images are inert. The desktop app has no analytics sender. Only the main process talks to Ollama.

## Run from source

Use [Node.js 24](https://nodejs.org/) with npm and a desktop session. Run these commands from the repository root.

```sh
npm ci
npm run dev
```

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

- `npm test` runs deterministic TypeScript tests with temporary databases. `npm run build` runs strict type checking before bundling.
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

Electron main hosts a TypeScript conversation engine, a transactional repository using the bundled `node:sqlite` binding and a streaming Ollama adapter. A sandboxed preload exposes validated operations and scoped updates. The React renderer derives the selected transcript and measured React Flow / Dagre layout from stored records. The [verification report](docs/phase-1a-verification.md) describes schema version 1, context budgeting, transport safeguards and extension points.

## License

[MIT](LICENSE). Ollama and model weights are obtained separately under their own licenses.
