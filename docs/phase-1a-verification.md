# Chatvas Phase 1A verification

This historical report covers the local milestone. [Phase 1 verification](phase-1-verification.md) records the later cloud connection checks. See the [README](../README.md#architecture) for the current implementation.

**PASS · Local milestone** · 18 December 2026

The offline model run, persisted branch restoration and deterministic branch matrix passed. This report separates simulated routes from real local inference. Windows x64 packaging and runtime checks have narrower coverage than Ubuntu, as detailed below. Work stopped at Phase 1A.

## Checkout and scope

- Started from clean branch `work`, commit `17b1ecd` in the [Chatvas fork](https://github.com/jaghachi/chatvas). The original `npm run build` passed. The checkout had no test suite, `hub/` directory or `login.live.com` exception. No branch switch, reset, push, release or account changes were made.
- Retained Electron, electron-vite, React, React Flow, the five themes, the application ID and the **Chat Nodes Canvas** package identity. The window is titled **Chatvas**. Typed entry points replace the touched JavaScript and JSX. Existing legacy browser sessions are left alone.
- The only connection is **Local · Ollama**. There is no credentials UI, remote service, API client, OAuth implementation or fallback to remote inference. The existing static website is separate from the desktop bundle and was left untouched.

## Files and ownership

| Paths | Responsibility |
| --- | --- |
| [Core](../src/core/) · `contracts.ts`, `repository.ts`, `conversations.ts`, `connections.ts`, `turns.ts`, `errors.ts` | Typed requests, path validation, context estimates, immutable request snapshots, model resolution, operation deduplication, dispatch, cancellation, recovery and public error codes. No Electron, SQL, React or transport imports. |
| [Storage](../src/main/storage/) · `schema.ts`, `index.ts` | Transactional migration, strict tables, graph constraints, ordered reads, checkpoints and startup recovery using bundled `node:sqlite`. |
| [Main](../src/main/) · `index.ts`, `app.ts`, [providers](../src/main/providers/), [IPC](../src/main/ipc/), [preload](../src/preload/index.ts) | Single writer, protected window, fixed loopback transport, Ollama protocol, caller and payload validation, scoped event subscription and cleanup. |
| [Renderer](../src/renderer/) · `index.html`, `src/main.tsx`, `App.tsx`, `workspace.ts`, `themes.ts`, `App.css`, [components](../src/renderer/src/components/) | Conversation sidebar, transcript, branch-specific drafts, context dialog, stream controls, bounded cards, keyboard navigation, measured Dagre layout, pan, zoom, manual positions and folding. Removed the desktop analytics module and obsolete analytics-only `.env.example`. |
| [Manifest](../package.json), lockfile, [TypeScript](../tsconfig.json), [Vite](../electron.vite.config.mjs), [Linux packaging hook](../build/before-pack.cjs) | Strict checks, test scripts, packaged CSP, development loopback allowances and readable root-owned package files even on a build host with a restrictive umask. |
| [Tests](../tests/), [setup guide](../README.md), [empty workspace screenshot](images/phase-1a-workspace.png) | Deterministic adapters and HTTP fixture, temporary SQLite and Electron profiles, offline inference, performance measurements and repeatable setup. |

### Persistence

`chatvas.sqlite` lives under `app.getPath('userData')`. It contains **plaintext transcripts**. The app creates a private file on Unix and checks permissions on the database, WAL and shared memory files in tests. On Windows the archive inherits the user directory's access controls. Electron 40.2.1 includes Node 24.11.1 with the experimental SQLite binding, so no native SQLite package or external server is needed.

The first open migrates `PRAGMA user_version` from 0 to 1 in a transaction. Future schema versions are rejected without resetting the archive. Writes use foreign keys, WAL, `synchronous=FULL`, parameterized statements and short transactions. The main process acquires the single-instance lock before recovery.

| Table | Stored state and safeguards |
| --- | --- |
| `conversations`, `workspace` | UUID, title, timestamps, next ordinal, selection constrained to this conversation and one active conversation pointer. |
| `messages` | Immutable UUID, conversation, parent, role, order and creation time. A null parent represents a root user prompt. Each parent must precede its child and have the opposite role and completed status. Only a live answer can grow by appending text. |
| `attempts` | Unique operation ID and fingerprint, prompt and answer IDs, ordered input IDs, frozen route JSON including requested model and digest, reported model, status, timestamps and sanitized failure code. One partial unique index enforces one open attempt per conversation. |
| `profiles` | One seeded local route with destination, provider, usage, label, authorization type and availability. Account and credential reference are null. Historical route snapshots survive profile changes. |
| `views` | Per-conversation viewport, collapsed IDs and manually moved positions, separate from message text and parentage. |

An accepted send creates the prompt if needed, answer and attempt atomically before inference. Only explicit user actions can generate another answer. Events carry conversation, attempt and answer IDs plus an increasing sequence. The first visible text starts streaming. Later text updates are batched at 48 ms and checkpointed at 250 ms or 4,096 additional UTF-16 code units. Final text and both statuses commit together. The first terminal result wins. A failed final write locks that conversation until **Retry save** succeeds. If the app exits first, only the last successful checkpoint can be recovered. A previously open attempt becomes interrupted on startup.

### Context and privacy

The trusted side walks the requested parent path and appends the prompt once. The preview includes roles, full texts, connection, usage, destination, model and budget estimate. Chatvas adds no system instruction. The application rechecks the prompt, ancestry, route, model digest and bounds on send and compares the resulting SHA-256 stamp to the reviewed version. The adapter receives ordered roles and content only. Application IDs, siblings, hidden thinking and tool calls stay out of the request.

The context limit is the smallest valid advertised serving, training, model-detail or configured `num_ctx` limit, capped at 16,384. The reply reserve is the smaller of 2,048 tokens and one quarter of that limit, rounded down. The conservative input estimate counts one token per UTF-8 byte of message text, template and model system text, plus 64 per message and a 256-token margin. This can reject a prompt that an exact tokenizer might fit. An unknown or excessive budget preserves the draft. The adapter sets `num_ctx`, `num_predict`, `truncate: false` and `shift: false` and never silently reduces the path.

Ollama is reached over direct HTTP at `127.0.0.1:11434`. `GET /api/tags` lists candidates. `POST /api/show` verifies local capabilities and context. `POST /api/chat` uses streaming, explicit history and `think: false`. Both POST operations use Ollama's explicit `:local` selector. Incompatible versions or cloud aliases fail closed. No requests follow redirects or retry automatically. The stream parser requires visible content and an explicit clean stop. Length limits, unknown finishes, empty results, disconnects, malformed output, refusals and tool calls have distinct outcomes or diagnostics.

The sandboxed renderer has context isolation, no Node integration, no webviews, a restricted content security policy and a fixed asset allowlist. The main process checks the exact sender, frame, document, input keys, ID shapes and conversation ownership. Markdown uses inert links and image placeholders and skips raw HTML. Electron's own dictionary service is disabled at session creation to prevent a background download even on the first launch.

Future remote connections would enter through the provider contract and trusted connection resolver. They would require separate credentials, account selection and consent for the exact material before dispatch. Those routes and their authorization tests are outside this milestone.

## Acceptance results

### Automated fixtures

**26 of 26 deterministic checks passed** in Node.js on Debian and again in the packaged Windows x64 runtime under Wine. The fixtures in [turns.test.ts](../tests/turns.test.ts) attach simulated Local, API and plan labels to the same deterministic adapter. They compare distinct markers in the reviewed messages, frozen input IDs, and provider roles and content. No simulated label grants a real account or changes the destination.

| Branch action | Expected ordered inputs | Result |
| --- | --- | --- |
| Generate A1 and answer again for A2 | `U1` each time | Pass. One prompt, two assistant children. |
| Continue A1 with U2 for A3 | `U1, A1, U2` | Pass. A2 excluded. |
| Answer U2 again for A4 | `U1, A1, U2` | Pass. A3 preserved. |
| Continue A2 with U3 | `U1, A2, U3` | Pass. A1 and its descendants excluded. |
| Edit U2 to U2′ | `U1, A1, U2′` | Pass. U2 and both original replies preserved. |
| Edit the root prompt | `U1′` | Pass. A second root prompt with no synthetic input. |
| Select, collapse, drag, zoom, change model | No inference | Pass. Message content, order and parentage unchanged. |

**Six desktop scenarios** in [desktop.ts](../tests/desktop.ts) exercise real Electron windows with a loopback HTTP fixture, temporary user directories and the Chromium sandbox enabled. They check the following behaviors.

- On a fresh profile, Chromium startup network logging shows no external HTTP or WebSocket requests. The test only traces an empty workspace. It also checks that Ollama model discovery does not generate a reply.
- Every serialized HTTP history in the eight-request branch scenario matches the corresponding ordered SQLite IDs, roles and text. Double-clicking dispatches once. Selection, branch-specific drafts, model labels, view changes, keyboard operation, the small window size and the theme survive the applicable navigation or restart checks. Both stops abort the underlying connections.
- Hostile HTML, executable links, images and popups have no active destination. Long Markdown and selectable code render. Forged IPC fields and raw SQL are rejected. Redirects are refused. Removing models or losing the service preserves the draft and offers reconnection.
- Terminating the process during streaming leaves a checkpoint. Reopening labels it interrupted with no repeat request.
- Slow metadata lookup, changed model digest, oversized context and injected database failures preserve drafts or the unsaved reply as appropriate. Retrying a final save writes the existing answer without repeating inference.
- Leaving and returning while send-time model validation is pending displays the committed reply immediately on that conversation. Returning does not require a second reopen.

Additional unit tests cover cross-conversation references, invalid ordering and cycles, immutable completed messages, operation replay and conflicts, delayed events after cancellation, concurrent attempts in separate conversations, profile changes, rollback before dispatch and failed final writes. Transport tests split UTF-8 and NDJSON at every byte boundary, test multiple records and duplicate completion, and cover HTTP 200 error records, malformed data, early EOF, empty output, tools, refusals and hidden reasoning.

### Real offline inference

[The live test](../tests/live.ts) used **Ollama 0.40.24**, **qwen2.5:0.5b** and **qwen3:0.6b** on CPU. The external test setup staged the models before network isolation, with no changes to global Ollama settings. The launch script verified `Ollama cloud disabled: true` and detected only the loopback interface. It used synthetic inputs in a disposable profile.

1. All six branch-generating actions completed with matching ordered inputs. Collapse, expand, zoom, fit, selection and drag preserved the archive and did not dispatch.
2. **Stop** preserved a partial assistant reply. **Retry** created a new sibling and completed.
3. A fresh packaged process reopened **13 messages and 8 attempts** with the selected alternate reply and original model label. No generation started automatically.
4. After switching models, the preview contained only the selected ancestry and new draft. The new reply completed with **15 messages and 9 attempts** in total. All original rows were unchanged. SQLite returned `ok` for the integrity check and no foreign-key errors.

The final Debian run also traced `connect` calls for the test harness and its packaged Electron children from launch through restart. All **51 IP connections** were to `127.0.0.1`. Ollama logged 20 tags calls, 18 show calls and exactly 9 chat calls. The four remaining connections were local test debugging sockets. The external Ollama process was isolated with cloud features off. The trace collected socket destinations only.

**Cloud and account checks** were outside the request. There was no paid inference, API key, plan session, remote consent flow or sign-in. The local preview cancellation was tested separately. There is no credential fallback to exercise in Phase 1A.

### Performance

[The performance scenario](../tests/performance.ts) populated 1,000 messages with mixed card heights in a temporary database, then drove the installed Ubuntu package on a virtual display. Timings are single-run observations on this host.

| Observation | Result |
| --- | --- |
| Initially mounted cards | 17 of 1,000 |
| Initial Dagre runs during measurement | 120, 94, 63, 67 ms |
| Six branch clicks to the second animation frame | 100, 122, 34, 27, 32, 25 ms. Median 33 ms. |
| Typing during a stream | 55 scripted keystrokes in 307 ms. Draft and viewport stayed in place. |
| Dagre recomputations during sustained text updates | **0**. Eight runs across the entire test, including mounting, measuring and adding a turn. |
| Pan and stop | Pan changed the viewport, Stop retained partial text, and the draft on the other branch remained intact. |

### Builds, platforms and commands

The build host used Debian 13 x64, Node 24.22.3, npm 11.19.1, TypeScript 5.9.3, electron-vite 5.0.0, Vite 7.3.1, Electron 40.2.1 and electron-builder 25.1.8. The clean install used previously cached npm and Electron downloads. The clean production output matched the working build byte for byte. All ten output files were also checked against the archives in the Linux package and the extracted Windows installer. Both platforms carried the same `app.asar` SHA-256 digest, `73c3dc634c8f9bf6394479027363f52d726b931256fab23fd23a62ec7e85cb91`.

| Environment | Actual coverage |
| --- | --- |
| Ubuntu 24.04.5 LTS x64, isolated containers and Xvfb | Six desktop tests passed under `npm run dev`, six with the installed Debian package and six through the extracted AppImage's `AppRun`. Installed as root and launched as the unprivileged Ubuntu user. Installed package also passed performance and live offline inference. |
| Debian 13 x64, Xvfb | 26 deterministic tests, six desktop tests against the production build, unpacked Linux runtime, real offline inference and socket audit. |
| Windows x64 payload under Wine 11 | Unsigned NSIS installer built. Extracted executable and application archive matched the unpacked build. Bundled Node/SQLite file round-trip and 26 deterministic tests passed using the Windows executable in Node mode. Wine could initialize the main process and database but failed to start Chromium's sandboxed renderer. |
| Unverified | Native Windows development, installer, UI and live model runs require a Windows host. The Ubuntu test used an extracted AppImage because a FUSE mount was unavailable. Physical desktop integration, macOS, other Linux distributions and non-x64 architectures were not tested. |

Main build and test commands, run from the repository root on the appropriate hosts, included

```sh
npm ci --offline --no-audit --no-fund
npm run typecheck
npm test
npm run build
npm run pack:dir
node_modules/.bin/electron-builder --linux --x64 --publish never --config.directories.output=release/ubuntu
node_modules/.bin/electron-builder --win --x64 --publish never --config.directories.output=release/windows
npm audit --omit=dev --audit-level=moderate --json
git diff --check
```

For a first install without a populated cache, use `npm ci`. The Windows cross-build ran in an isolated Wine prefix. This Linux host lacked 32-bit execution support. The temporary build wrapper selected electron-builder's own x64 resource editor and used its `UninstallerReader` to extract the NSIS uninstaller. No workaround is shipped in the app. Run `npm run dist:win -- --publish never` on a Windows build host for a native build. The test bundle was built from `tests/*.test.ts` using esbuild with `--bundle --platform=node --target=node24 --format=cjs`, then executed with `ELECTRON_RUN_AS_NODE=1` under Wine.

In the isolated Ubuntu test image, `dpkg -i /tmp/package.deb` and `dpkg -V chat-nodes-canvas` installed and verified the generated package. The browser sandbox was enabled on all final runs. Containers had no external network interface and allowed Chromium's namespace sandbox. The development check used electron-vite's `ELECTRON_EXEC_PATH` launcher override to run the test harness against its local dev server. The package checks used commands equivalent to

```sh
export CHATVAS_EXE=/usr/bin/chat-nodes-canvas
xvfb-run -a -s "-screen 0 1920x1200x24 -nolisten tcp" npm run test:desktop
xvfb-run -a -s "-screen 0 1920x1200x24 -nolisten tcp" npm run test:performance
```

For the AppImage run, `--appimage-extract` produced `squashfs-root`. The harness launched its `AppRun` with `APPDIR` and `APPIMAGE` set. For real inference the fixture had closed, the model directory contained both local chat models and the isolated server was started with `OLLAMA_NO_CLOUD=1 ollama serve`. The application was then exercised with

```sh
export CHATVAS_TEST_MODEL=qwen2.5:0.5b
export CHATVAS_TEST_SECOND_MODEL=qwen3:0.6b
xvfb-run -a -s "-screen 0 1920x1200x24 -nolisten tcp" npm run test:ollama
```

The extra Debian trace used a separate network namespace with only loopback enabled and no default route. It launched `strace -f -qq -e trace=connect` around `node_modules/.bin/tsx tests/live.ts` with the unpacked Linux executable.

### Fixes verified during testing

- Prevented an automatic dictionary request from Electron before the first message. A startup network regression test and a full local socket trace verified the change.
- Fixed stale UI state after leaving and reopening a conversation during the second model check. The new desktop regression reproduced the failure before the fix.
- Corrected Linux installer permissions under a restrictive packaging umask and checked the installed payload as a non-root user. Private SQLite file permissions are independent of the packaging hook.
- Closed a temporary SQLite handle before teardown so that Windows file locking no longer prevents test cleanup.

### Dependency and protocol review

The 131 new lockfile entries declare 127 MIT, two ISC, one OFL-1.1 and one Apache-2.0 license. Geist is bundled locally. The runtime dependency audit reported zero known vulnerabilities. npm emitted deprecation notices for older build-tool dependencies. The application retains the repository's MIT license. Ollama, test models, Wine and QA containers are external to the deliverables.

The implementation uses the [Electron security guidance](https://www.electronjs.org/docs/latest/tutorial/security), [session spellchecker controls](https://www.electronjs.org/docs/latest/api/session), [Node SQLite API](https://nodejs.org/api/sqlite.html), [React Flow layout guidance](https://reactflow.dev/learn/layouting/layouting) and [performance recommendations](https://reactflow.dev/learn/advanced-use/performance). The live protocol was checked against [Ollama 0.40.24](https://github.com/ollama/ollama/releases/tag/v0.40.24), [tags](https://docs.ollama.com/api/tags), [show](https://docs.ollama.com/api-reference/show-model-details), [chat](https://docs.ollama.com/api/chat), [streaming](https://docs.ollama.com/api/streaming), [errors](https://docs.ollama.com/api/errors) and [cloud controls](https://docs.ollama.com/faq).
