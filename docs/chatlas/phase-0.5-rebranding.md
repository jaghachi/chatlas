# Chatlas

Map your conversations.

## Phase 0.5 rebranding

Chatlas is a local-first visual AI workspace for branching conversations, managing context, and exploring ideas across multiple AI models.

### Baseline

On 22 December 2026 the [work branch](https://github.com/jaghachi/chatvas/tree/work) started at `db9046579dd216049b705808143c9c27c577cc6a` tracking `origin/work`. There were no staged, unstaged or untracked changes. The [Phase 0 report](../phase-0-cleanup.md) and earlier verification reports remain historical records.

The baseline used Node.js 24.15.0, npm 12.2.3, Electron 45.8.2, electron-vite 5.0.0, Vite 7.3.8 and TypeScript 5.9.3. Run these commands from the repository root.

```sh
npm install
npm run dev
```

All applicable baseline checks passed. The comparison below separates development startup from desktop tests against compiled source. Electron already warned about synchronous `safeStorage` calls and occasionally logged GPU command-buffer diagnostics on rapid window shutdown. Neither coincided with a failed check.

### Rebranding

- **Product identity.** `package.json` now uses `chatlas`, top-level `productName: Chatlas`, the product description and the real fork URLs. Electron resolves the development name from this top-level field, then the package name. Before the change it resolved to `chat-nodes-canvas`, even though the window said Chatvas. Only the two root names changed in `package-lock.json`. All 10 direct runtime dependencies, 10 development dependencies, 499 non-root lock entries, overrides and existing scripts match the baseline.
- **Interface.** `src/main/app.ts`, `src/renderer/index.html` and the renderer components `Sidebar.tsx`, `Brand.tsx` and `PreviewDialog.tsx` update the window, startup error, document title, wordmark, empty draft and plan preview. The tagline appears once in the empty workspace. The app’s styles, themes, shortcuts and layout algorithm are unchanged.
- **Internal names.** `src/core/contracts.ts`, `src/main/ipc/index.ts`, `src/preload/index.ts`, the main window and `src/renderer/src/{main.tsx,workspace.ts,organization.ts}` now use `ChatlasBridge`, `window.chatlas`, `chatlas:<method>` and `chatlas:change`. The renderer components `ConnectionsDialog.tsx`, `ContextMeter.tsx`, `Folders.tsx`, `PreviewDialog.tsx` and `StudioControls.tsx` use the same bridge. Folder and conversation drags share `application/chatlas`. The only change in `components/layout.ts` is the measurement name `chatlas:layout`.
- **Documentation and assets.** [README](../../README.md) covers setup, tests and recovery. [Website source](../index.html) updates metadata, headings and the primary source link, separates the original project’s badge and downloads, and fits the tagline at narrow widths. [The updated screenshot](../images/branch-context.png) came from an isolated synthetic conversation. Only 379 pixels changed, all in the sidebar name. The context preview matched byte for byte. No files or directories were renamed.
- **Tests.** Added `test:dev`, `tests/development.ts`, `tests/fixtures/dev-entry.cjs` and `tests/identity.test.ts`. Updated `tests/{accounts.test,plan,desktop,settingsDesktop,harness,helpers,live,performance}.ts` for callback copy, environment settings, temporary profiles, IPC, listener removal, drag-and-drop and layout measurement. The performance test now fails if the measurement is missing.

### Compatibility

| Area | Before and after | Reason |
| --- | --- | --- |
| Development profile | `<appData>/chat-nodes-canvas` for both `userData` and `sessionData` | Set before the single-instance lock, database, vault and browser session. An explicit `--user-data-dir` still wins. |
| Archive | `chatvas.sqlite`, SQLite-managed `-wal` and `-shm`, schema 3 | Same archive, migrations, writer lock and interrupted-turn recovery. |
| Browser storage | `persist:chatvas-local` and the same Vite origin | Keeps the session and origin-scoped localStorage. No app-specific IndexedDB rename was needed. |
| Preferences | `chatvas.theme`, `chatvas.preferences`, `chatvas.controls`, `chatvas.model` | Keeps appearance, canvas defaults, connection overrides, scoped model controls and the earlier Ollama choice. |
| Credentials | `credentials/<reference>.bin`, Electron `safeStorage`, existing profile and registration records | Keeps credential references, host identity, account binding and grants. Session-only secrets still expire at quit. |

**No migration or data copy is required.** The app uses the original profile in place. Failure to prepare that directory stops startup with an error. To investigate an unexpected blank workspace, close the app and check the user, data directory override and development URL. A different host or port can hide browser preferences. Keep the archive and sidecars together and use a SQLite-aware backup before any repair. For this revision, a rollback consists of closing Chatlas and starting the previous source against the same directory and origin. No database downgrade is needed.

**Providers.** `src/main/credentials/authorization.ts` updates browser callback text and the display hint for new ChatGPT registrations. Existing client IDs take precedence. Sign-out guidance accounts for older external app names. Host IDs, subjects, redirects, scopes, endpoints, token handling and stored registrations remain unchanged. Ollama, Unsloth Studio, OpenAI API and ChatGPT model discovery, budgets, sampling, reasoning, output limits and request routing were untouched.

### Verification

| Check | Original source | Chatlas |
| --- | --- | --- |
| Clean `npm install` | 399 packages, npm 12.2.3 | 399 packages with each of npm 11.12.1 and 12.2.3. Both left the lockfile intact. |
| `npm run dev` | Fresh and populated profiles opened | Fresh, populated and explicit profiles opened. Normal entry displayed Chatlas and the tagline. |
| `npm run test:dev` | Added in this phase | Passed under both npm versions, three launches per test |
| `npm run typecheck` | Passed, 5.01 s | Passed, 5.12 s |
| `npm test` | 62/62, 2.44 s | 64/64, 2.15 s |
| `npm run build` | Passed, 11.50 s | Passed, 10.80 s |
| `npm run test:desktop` | 21/21, 68.25 s | 22/22, 67.62 s |
| `npm run test:performance` | 7/7 | 7/7 |
| `git diff --check` | Clean | Clean, new files also checked |

**Restart and rollback.** The repeatable development test runs the current code under the original package identity followed by two Chatlas launches. A test-only entry redirects Electron’s data into a temporary home before loading the real main bundle. Each launch must return a fresh renderer result. It checks the origin, theme, profile, protected synthetic key when supported, saved conversation, message IDs, parent links, generation, selection, pins, viewport and positions. A separate launch used the normal package entry with an explicit disposable profile. Blocking the original directory with a fixture file produced the expected startup error and no replacement database.

**Independent legacy fixture.** The actual starting source created a disposable workspace. Its storage code populated the closed profile with three conversations, five messages including two alternatives and an archived import, two generation attempts, import provenance, two nested folders, inherited settings, notes, tags, pins, favorites and trash. The fixture also exercised manual sizes, draft layout, folds, summary mode, all four preference keys, model parameters, API and OAuth profiles, host identity and a registration. Chatlas opened it twice, the original source reopened it, then Chatlas opened it again.

All eight tables matched row for row across the comparison. Integrity and foreign-key checks passed. The same browser partition, origin, renderer preferences, profile list and references survived. Electron decrypted both synthetic credentials. No duplicate profile or replacement archive appeared. A separate empty home created one initial conversation.

**Functional coverage.** The desktop suites ran the compiled source in development Electron with disposable profiles. Tests cover branching, edits, retries, streaming, cancellation and recovery, tree organization, resizing, folding, minimap navigation, context planning, previews, summaries, import and provider settings. All 30 typed operations match the main handlers and preload methods. The frozen bridge exposes those methods and one subscription. Active listeners received updates and unsubscribed listeners received none. No old bridge alias was added.

**Visual checks.** The wordmark and single-line tagline fit all five themes at 840 × 580 and 1440 × 920 with 400 and 544 px drafts. An offline website check exposed a narrow-screen heading overrun, fixed by adjusting its minimum font size. The page then fit from 320 to 1440 px, with local images, source links, keyboard navigation and mocked upstream link fallbacks verified.

**Performance.** Three initial runs and four additional runs per version with alternating order used the same 1,000-message fixture. Median time fell from 8.46 to 8.40 s. Median branch selection to the second animation frame was 21 vs 22 ms across 42 samples per version. Typing 55 characters took a median 234 vs 237 ms. Each run had 9 initially visible cards, 12 layouts, zero streaming layouts and persistent panning. Timings overlapped and showed no meaningful regression.

### Residual branding audit

The case-insensitive search covered tracked and new files, including spaced, joined, hyphenated and underscored variants, the old application ID and filenames. Outside this report, all 83 text matches have an intentional purpose.

| Matches | Location and treatment |
| --- | --- |
| 9 | `src/main/app.ts` and the renderer’s `App.tsx`, `workspace.ts`, `organization.ts` and `preferences.ts` contain only the stable identifiers listed above. |
| 23 | Tests verify old paths, database names, preferences, absent bridge alias and environment compatibility. `CHATLAS_EXE`, `CHATLAS_TEST_MODEL` and `CHATLAS_TEST_SECOND_MODEL` take precedence over the corresponding `CHATVAS_` inputs in the test harness, even when explicitly empty. |
| 4 | The package manifest points to the current GitHub URLs and preserves the deferred `build.appId` and `build.productName`. |
| 26 | README and website references identify actual repository URLs, upstream authorship, Product Hunt, the original demo and releases, storage paths or the old test executable override. |
| 21 | The MIT copyright and the Phase 0, 1 and 1a reports preserve attribution and historical evidence. |

The six PNGs were reviewed separately. The earlier `phase-1a-workspace.png` remains with its historical report. The active screenshot uses Chatlas. Existing neutral icons and illustrations and the third-party ChatGPT mark remain intact.

**Working tree.** The 30 modified tracked files include one updated PNG. Git reports 215 insertions and 165 deletions. The four untracked files are the three new test files and this report. No files were removed or renamed. Nothing was staged, committed or pushed.

### Remaining work

- **Source verification limits.** No running Ollama server or configured local test model was available for the optional `npm run test:ollama`. Provider tests used synthetic fixtures. Personal profiles, live sign-in, paid requests and real credentials were excluded. A real account’s external grant label may retain its original name. No external provider change is required for this workflow.
- **Technical risks.** Keep using the same Vite origin for browser preferences. Track Electron’s synchronous credential API deprecations before a future runtime upgrade. No source-level blocker was found.
- **Later identity decisions.** No approved Chatlas logo was present. The typographic wordmark uses the existing design. An approved mark could later replace neutral artwork. If the remote repository is renamed, update the fork links then. The repository, remotes and published website were left alone.
- **Deferred distribution.** Review `com.chatnodescanvas.app` and `Chat Nodes Canvas` separately when distribution resumes. Existing build and release settings remain dormant. No distribution commands were run.

Suggested commit message — `refactor: rebrand Chatvas as Chatlas and preserve development profiles`

### GO

The application has been successfully rebranded to Chatlas, existing functionality has been preserved, and the application is ready for subsequent source-level development through npm.

Clean installation, normal startup, repeated legacy-profile checks, rollback, the full regression suites and matched performance measurements support this assessment.
