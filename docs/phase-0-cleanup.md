# Phase 0 cleanup and stabilization

22 December 2026 · Windows x64 · [jaghachi/chatvas](https://github.com/jaghachi/chatvas/tree/work) · `work` tracking `origin/work` · `f75433c17f324ddc988a01b44c0062a9a18e384f`

The starting tree was clean. Review covered the repository, history, build hooks, CI and lockfile. I traced the Electron entry points, IPC calls, provider adapters, SQLite migrations and renderer against the shared context planner, custom canvas and latest AI review flow. The readiness decision covers Windows.

## Cleanup decisions

- **Core and layout.** Removed `estimateContext`, used only by tests. Budget tests now exercise preview and start. The canvas always passed an empty fold list to `topology`. Removed that second filtering path, duplicate `Point`, fixed `cardWidth` and unused default gap. One full tree keeps the draft and folded descendants available for movement. A separate visibility pass handles folding.
- **Providers and IPC.** [Shared guards](../src/main/guards.ts) replace repeated object, model-name and Studio-port checks. Provider restrictions remain separate. One close callback unregisters all 30 invoke handlers. A packaged check verified each was removed once, subscriptions detached and total window-close listeners fell from 32 to 3.
- **Recovery.** Unread OAuth and incompatible stream responses now share cleanup. A cancellation error after revocation can no longer obscure the result or repeat the POST. A late local AI summary review is declined after navigation. Tests reproduced both failures before the fixes.
- **Renderer.** Reused `Modal` for preview and connections. Escape now closes only the active dialog. Removed the redundant `Composer.live` and unused `Mark.size` props, unused `loaded` return field, unreachable completed label and duplicate eligibility checks. Only drafts receive a fixed-height flag. Removed obsolete icon selectors, `--surface-mask` and overridden welcome and wrapping styles. Computed-style samples matched at seven widths, two heights and two draft states.
- **Exports.** Made `ImportReport`, `SummaryBatch`, `Protection`, `Credential`, `StudioModel`, `effortOptions`, `MapCard`, `Marker` and `StubRequest` file-local. Import-graph and call-site checks found no orphaned application module, React component, hook or IPC channel to delete.
- **Documentation.** Updated the [README](../README.md) and marked both Phase 1 reports historical. The [site](index.html) distinguishes the work branch from original upstream installers and demo. Removed upstream PostHog calls, visitor ID creation and tracking listeners. The narrow-window Menu button toggled an unstyled class. The existing menu now follows its accessible expanded state. Offline Edge checks covered mouse and keyboard navigation at 390 and 768 px and the full header at 1366 px. Local links and four mocked download scenarios passed.
- **Files removed.** Under `docs/images/`, removed the superseded `favicon.png`, `hero-screenshot.png`, `step-1.png`, `step-2.png` and `step-3.png`. The hero and third step were identical. Replaced branch and preview screenshots and added the first connection dialog, all using synthetic data.
- **Build.** Removed the stale `electron-winstaller@5.4.0` script permission, absent from the installed graph and lockfile. Moved the output glob to electron-builder's `fileOptions.files` and set CI to Node 24 for locked tool requirements. No dependencies were removed or upgraded. The lockfile is unchanged.

## Windows verification

Node 24.15.0, npm 12.2.3 and Electron 45.8.2. Tests used temporary profiles, synthetic SQLite data and simulated providers. Packaging used separate directories with publishing disabled.

| Check | Baseline | Cleaned |
| --- | ---: | ---: |
| `npm run typecheck` | Pass, 7.20 s | Pass, 4.69 s |
| `npm test` | 55/55, 2.66 s | 62/62, 2.10 s |
| `npm run build` including typecheck | 11.75 s | 10.27 s |
| `npm run test:desktop` | 18/18, 64.04 s | 21/21, 66.95 s |
| `npm run pack:dir` | Pass, 30.41 s | Pass, 30.68 s |
| Unpacked desktop via `CHATVAS_EXE` | Targeted comparisons | 21/21, 66.81 s |
| `git diff --check` | Clean | Clean |

**Baseline and retries.** No pre-existing Windows test failures. The original builder warned about the obsolete file option. A sandbox-blocked runtime fetch succeeded on retry. A later desktop launch encountered a busy fixture port and passed once free. No service was interrupted.

**Regression coverage.** Seven new tests cover schema 1 and 2 migrations to 3, repeat imports with unordered branches, IPC guards, reasoning effort and OAuth cleanup. Three desktop additions cover legacy preferences and nested Escape, late summary reviews, and import through folder, tag, archive, trash and restart operations. The Studio restart test checks the Windows vault mode against Electron encryption availability. A packaged ZIP smoke test imported two numbered parts, ignored unrelated JSON and skipped both duplicates on reimport.

## Measurements

Source counts use non-generated TS, TSX, CSS and HTML files with LF normalization. Build and packaging timings are single observations and include cache effects. Unit and desktop times are test-runner durations.

| Metric | Baseline | Cleaned |
| --- | ---: | ---: |
| Application files / lines / bytes | 60 / 7,499 / 364,822 | 61 / 7,481 / 363,175 |
| Test files / lines / bytes | 19 / 3,609 / 191,030 | 19 / 3,929 / 207,365 |
| Documentation images / bytes | 9 / 1,253,900 | 5 / 403,746 |
| Direct production / development packages | 10 / 10 | 10 / 10 |
| Non-root lockfile entries | 499 | 499 |
| Production output, 10 files | 1,814,958 B | 1,812,359 B |
| Windows `app.asar` | 39,122,345 B | 39,119,707 B |

A separate Windows build after `npm ci` matched all ten working-tree and packaged files byte for byte. The clean install passed 62 tests and both 21-test desktop runs with the strengthened vault check. Both Windows archives had the same 7,400 paths after normalizing asset hashes. All ten runtime packages were present, including dynamically loaded `unzipper`. Neither archive included source directories, tests, docs or Dagre.

### 1,000-message performance

All three initial `npm run test:performance` trials per version passed. Median total time was 8.43 s before and 8.68 s after. To check timing variability, I interleaved six runs of each Windows package in alternating order with the same harness and no concurrent builds.

| Packaged measurement | Baseline | Cleaned |
| --- | ---: | ---: |
| Median branch click to second frame, 36 clicks | 21 ms | 19.5 ms |
| Median time for 55 characters during streaming | 196.5 ms | 210 ms |
| Median suite duration | 8.16 s | 8.09 s |
| Visible cards / layouts / layouts during streaming | 9 / 12 / 0 | 9 / 12 / 0 |

The viewport stayed steady while typing, panning worked and the draft survived every run. The typing increase did not repeat in a longer check with ten samples per session across four sessions per build. Those medians were 251 ms before and 237 ms after. Timing varied too much to claim a speedup.

## Retained code and verification limits

- Kept historical credential references, application identity, `persist:chatvas-local`, webview-denial hooks and all persisted preference keys including `chatvas.model`. Schema and migrations are unchanged. Dynamic React Flow and resize classes are live.
- `applyChange`, `parseOllama` and `contextRows` have test-only external callers but run internally. Both esbuild versions and the rebuild override remain active. Only the old local dependency directory contained extraneous Dagre and Graphlib. I left it untouched.
- Skipped `npm run test:ollama` because no local server or installed test model was configured. Live Studio switching, cloud sign-in and inference were excluded. No personal chats, live keys, paid requests, installer execution, signing or publication. Review the upstream release metadata before publishing.
- Before scope narrowed to Windows, a session-only Ubuntu vault exposed an incorrect persistence assumption in the original test. Two subsequent GUI failures passed on an isolated display. Non-Windows qualification was discontinued.
- Independent diff review led to the revocation fix and stronger summary and Windows vault tests. Additional strict TypeScript checks for unreachable code and unused labels passed.

**Git summary.** 60 tracked paths changed, 615 insertions and 393 deletions, including five deleted images. Three new files are separate from those totals — `src/main/guards.ts`, `docs/images/first-connection.png` and this report. Changes remain unstaged and uncommitted.

## Readiness

**GO — Codebase is ready for the next development specifications.**

Windows source and packaged tests passed with preserved archive compatibility and consistent layout behavior. Live-service and distribution checks remain open for release validation.
