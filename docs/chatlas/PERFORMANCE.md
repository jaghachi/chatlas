# Source performance and recovery

## Codex and shared tools · 23 December 2026

The [baseline](benchmarks/tools-before/environment.json) used the clean pushed commit `e566e79`. The [second run](benchmarks/tools-after/environment.json) used the same checkout with the tool changes, before the final filtering of signed citations in tool replies. Both ran three batches on Windows 11 Pro 10.0.26300 x64, Ryzen 9 5950X, 32 GiB, Node 24.24.0, SQLite 3.54.1 and Electron 45.8.2 with GPU acceleration disabled. See the [complete measurements](benchmarks/tools-after/MEASUREMENTS.md).

| Messages | Cold launch median, ms | Warm launch median, ms | Selection median / p95, ms | Idle main / renderer working sets, MiB |
| --- | --- | --- | --- | --- |
| 1,000 | 1,642 | 978 | 31.15 / 40.70 | 135.52 / 194.76 |
| 10,000 | 1,824 | 1,283 | 70.55 / 86.30 | 166.33 / 281.00 |

The separate 1,000-message check passed with zero tree layouts while streaming. A fresh standalone Electron profile made no observed external requests at idle. The provider refresh workload made zero inference requests. These idle checks exclude active sites, connected third-party servers and live account sessions.

Seven of 230 metrics reached the review threshold. They were locating a card and zooming twice at 1,000 messages, then folding, opening the timeline rail and overview, filtering and locating at 10,000. No memory metric crossed it. The cause remains undetermined. No performance tuning was applied.

## Earlier measurements

22 December 2026 · `work` at e97ae874f0a9bf54386e95e6ac790e8d860b988a plus the uncommitted changes in [the source checkpoint](PROGRESS.md).

## Reproduce the tests

Use a desktop session, Node 24.24.0, npm 12.2.3 and the installed dependencies from the lockfile. Keep `CHATLAS_EXE` and `CHATVAS_EXE` unset. Close other development sessions. The tests use disposable homes and archives. Run the suites one at a time in an isolated environment where loopback port 11434 is free. Never stop another service for a fixture. No cloud account, model download, NAS or actual model process is needed.

```sh
npm run build
npm run test:performance
npm run test:journey
npm run test:bench -- local-run 3
npm run test:compare -- before local-run
npm run test:bench -- local-backups 3 maintenance
npm run test:compare -- backup local-backups
npm run test:bench -- local-reconnect 3 soak
```

The final argument can restrict a run to named workloads, for example `npm run test:bench -- local-trees 3 tree1000 tree10000`. Use a fresh label each time. New results go in `docs/chatlas/benchmarks/LABEL`. Rebuild and use a different label after editing source. Pass two complete labels to `test:compare` and append `--report` to generate a table. The preserved [baseline](benchmarks/before/environment.json) was captured on this host after functional implementation and before optimization. Historical release numbers were excluded. To measure a subsequent change on another machine, capture both sides there.

## Setup and accounting

- Windows 11 Pro 10.0.26300 x64, Ryzen 9 5950X, 32 logical processors, 32 GiB RAM. The target 16 GiB Ryzen 5 Lenovo was unavailable. Virtualization was unverified. No extrapolation to it.
- Node driver 24.24.0 with SQLite 3.54.1. Electron 45.8.2 with Chromium 156.0.8078.159, embedded Node 24.24.0, GPU disabled. Display 2,122 × 1,194 DIPs, scale 1.8099, window 1,440 × 920, content viewport 1,431 × 893. All desktop data came from the compiled source and development runtime. Each label records the Git base, dirty state, time and compiled bundle digest. Node-only scripts exercise the TypeScript checkout directly. A bundle hash alone does not identify these scripts.
- Seed 731903 fixes generated content, tree shape and query order. UUIDs, timestamps and encryption randomization remain fresh. `tests/performanceFixture.ts` retains the original 1,000-message fixture. `tests/bench/tree.ts` builds 10,000 messages with a 7,002-card path and a balanced fork. A timed loopback stream exercises the actual parser. Times include stub delay where indicated. No model inference cost or model-server memory was measured.
- Cold means a new Electron process opening the generated archive, including the first provider choice. Warm means relaunching that profile. Neither test flushes the OS file cache. The clock stops after the correct selected card is visible, a typed draft can be sent and two frames have elapsed. The separate `test:dev` startup times include npm and compilation up to the first local provider choice.
- [Electron process metrics](https://www.electronjs.org/docs/latest/api/app#appgetappmetrics) report browser and renderer working sets separately. Never sum shared pages. Negative CPU readings are unavailable and remain visible in raw JSON. For Node, RSS includes the fixture and worker in that process. Heap, peak RSS, sampled RSS and resource counts are separate. Idle hub CPU uses CPU time divided by wall time, as a percentage of one core. [Event loop delay](https://nodejs.org/api/perf_hooks.html#perf_hooksmonitoreventloopdelayoptions) samples at a requested 10 ms resolution. Disk totals include SQLite, WAL and SHM unless labeled as a closed checkpoint. File sizes are bytes, memory uses MiB, durations use ms.
- Browser performance marks start at the click, verify the selected ID and check the on-screen rectangle again at the following frame. DevTools script, style, task and layout durations overlap. Independent SQL, graph, traversal and IPC measurements isolate costs. These durations cannot be added or subtracted to derive a paint time. The second frame is a visibility proxy.
- Each comparison retains all three batches. Long series report pooled median and nearest-rank p95 for at least 30 observations. The generated tables show individual values for smaller series. A pooled increase over 20% and at least 20 ms, or over 20% in memory, is flagged for review. Two affected batch pairs also trigger review. Raw logs contain counts, durations and environment metadata, without prompts or responses.

## What changed and why

### Canvas and timeline

The 10,000-card baseline launched in 15,973, 15,740 and 15,411 ms. Reading the whole tree took 93, 94 and 97 ms. Opening it over IPC took 134, 120 and 128 ms. Across 90 queries even the deepest ancestry walk took 0.36 ms median and 1.16 ms p95. The custom layout took 2.6 / 4.2 ms over 112 observations. A DOM observer caught all 10,000 cards mounting before the viewport filter settled. An idle renderer occupied 2,620, 2,690 and 2,629 MiB.

[Canvas trials](benchmarks/canvas/environment.json) supplied [initial handle bounds](https://reactflow.dev/learn/advanced-use/ssr-ssg-configuration) to React Flow for large trees. Existing measured geometry and [viewport rendering](https://reactflow.dev/learn/advanced-use/performance) remain authoritative. Only seven cards mounted during launch. Cold samples fell to 1,629, 1,856 and 1,890 ms. Idle renderer working sets fell to 299, 295 and 296 MiB. This reduced launch work but left the 90 key-to-frame samples at 38.67 / 92.73 ms.

[Streaming trials](benchmarks/stream/environment.json) moved changing text and selection into the mounted message and material components. Stable node data avoids rebuilding all offscreen render inputs for text-only updates. Keys during the timed stream took 27.33 / 62.06 ms on 10,000 cards. Selection to a visible second frame took 58.2 / 90.1 ms and script duration 59.72 / 90.42 ms, each over 90 interactions. The original fixture still checks stable positions, focus, cancellation and zero additional `chatlas:layout` entries during sustained text. Measuring cards when they first enter view has a small cost. The 1,000-message scenario went from 37 to 44 layouts per extended run during navigation. Median layout duration stayed at 0.2 ms. In the original shorter scenario the count rose from 12 to 19. The timeline checks day grouping, filtering, locating a folded card, returning to the exact draft and stable scroll.

### Timeline follow-up

The [first complete comparison](benchmarks/after/MEASUREMENTS.md) screened 226 metrics and identified one candidate slowdown. Locating a card on the 10,000-message tree took 245.77, 281.97 and 262.12 ms before the changes and 300.47, 457.62 and 251.81 ms afterwards. Two pairs crossed the threshold even though the pooled increase was 14.6%. These timings include the Playwright key press, element polling and two animation frames. Dense selection undo had triggered review in the intermediate stream run. Over the next six undo samples its median was 7.8% above baseline, below the review threshold.

The [focused test](../../tests/bench/locate.ts) visits 30 separate offscreen cards in a 10,000-message chat. It starts the clock inside the renderer, requires the requested card's rectangle to intersect the canvas on consecutive frames, then returns to the same selection and checks the draft after each jump. An initial harness prototype failed before producing samples because a nested callback required a transpiler helper inside the browser. Inlining that check fixed the test. The three complete batches on each side used the same harness.

```sh
npm run test:bench -- local-locate 3 locate
npm run test:compare -- locate local-locate
```

| Renderer metric, 90 samples per column | [Before fix](benchmarks/locate/environment.json), median / p95 | [After fix](benchmarks/reveal/environment.json), median / p95 |
| --- | --- | --- |
| First visible frame, ms | 103.25 / 118.20 | 81.95 / 110.00 |
| Second visible frame, ms | 241.45 / 271.10 | 206.15 / 257.80 |
| Script duration, ms | 91.30 / 114.17 | 53.97 / 65.90 |
| Layout count | 1 / 1 | 1 / 1 |

A temporary jump recreated the visible and hidden sets, then rebuilt all node and edge descriptions even on an unfolded tree. The renderer keeps these references when only the camera moves. A folded ancestor still opens temporarily. For folded compression cards, the minimap tracks the visible summary or enclosing frame and can reveal the original. The focused comparison screened 27 metrics with no flags. Measuring newly exposed cards still costs one layout per jump.

### Archive

[Seeded input](../../tests/bench/archiveFixture.ts) distributes 100,000 messages over 1,000 chats. The benchmark previews all parts, commits one partial batch, cancels, reopens the same import and verifies exactly 1,000 receipts and 100,000 distinct messages. It searches a seeded branch marker and reads only that chat, 30 times per batch. Query plans show the project and conversation indexes and [FTS5](https://sqlite.org/fts5.html) virtual table lookup. Full-text ranking cannot grant access.

| Three-batch step | Apply time in seconds | Per-batch median / p95 in ms | Rebuild time in seconds | Longest loop pauses during rebuild in ms |
| --- | --- | --- | --- | --- |
| [Original](benchmarks/before/environment.json) | 32.23, 31.95, 31.95 | 274.09 / 315.71 (375) | 2.14, 1.95, 2.09 | 2143, 1947, 2089 |
| [Grouped commits and cache](benchmarks/import/environment.json) | 24.54, 24.43, 24.42 | 76.82 / 90.72 (999) | 1.23, 1.24, 1.29 | 1247, 1256, 1308 |
| [Online replacement](benchmarks/reindex/environment.json) | 24.51, 24.49, 24.47 | 77.75 / 90.43 (999) | 3.16, 3.18, 3.23 | 213, 217, 214 |
| [Sequential scan](benchmarks/sequential/environment.json) | 24.37, 24.24, 24.48 | 76.84 / 89.39 (999) | 2.03, 2.05, 2.02 | 211, 213, 214 |

Batches target 300 messages and at most eight chats. An individual chat keeps its atomic receipt. [WAL](https://sqlite.org/wal.html) and FULL synchronization stay enabled. The [cache target](https://sqlite.org/pragma.html#pragma_cache_size) is 24 MiB on demand. The first online rebuild fixed blocking but regressed total time. The retained version builds in rowid order, adds secondary lookups later and yields between bounded chunks. [Temporary triggers](https://sqlite.org/lang_createtrigger.html) on the same database connection collect concurrent changes. The original index stays readable until the final transaction reconciles updates and runs the rank-1 content integrity check. The remaining roughly 210 ms pause includes that verification.

The closed file grew from about 132 MB to 161 MB due to the side-by-side build. Three successive rebuilds on each large maintenance archive confirmed page reuse after the first replacement. The test counts free and used pages separately. There was no further material increase across the next two rebuilds.

### Live backup and recovery

The supplemental [maintenance fixture](../../tests/bench/maintenance.ts) adds an active two-message chat, repeats the 100,000-message rebuild three times and issues live chat reads every 50 ms while preparing a backup. It then restores the encrypted result offline and verifies counts, search, branch identity and scoped memory.

| Three-batch step | Total backup seconds | Longest read gaps in ms | Resident MiB after backup | Restore seconds |
| --- | --- | --- | --- | --- |
| [Inline](benchmarks/backup/environment.json) | 7.40, 7.34, 7.32 | 6210, 6174, 6170 | 136.8, 131.8, 132.9 | 5.47, 5.45, 5.40 |
| [Initial worker](benchmarks/worker/environment.json) | 6.53, 6.52, 6.48 | 64, 64, 64 | 162.6, 163.3, 161.8 | 5.85, 5.61, 5.69 |
| [Reduced worker](benchmarks/lean/environment.json) | 6.10, 6.02, 5.97 | 64, 64, 64 | 143.2, 144.8, 142.8 | 5.41, 5.59, 5.34 |

Integrity checks and compaction of the **detached** SQLite copy blocked the owner. The first [worker](https://nodejs.org/docs/latest-v24.x/api/worker_threads.html) solved this but increased post-backup RSS by 22.4%. Repeated loader-only trials reproduced most of the increase without a database. The retained worker uses [native TypeScript stripping](https://nodejs.org/docs/latest-v24.x/api/typescript.html#type-stripping) for one shared integrity check. It receives only a private stage path, the schema version and a fixed cleanup script. Cancellation waits for the worker to release its file. No competing owner opens the live store. Small copies below 4 MiB use the inline path. The final large fixture's peak RSS was 284, 291 and 290 MiB. A recovery exercise restores synthetic content only.

### Hub lifetime

The [extended reconnect test](benchmarks/cycles/environment.json) ran three groups of 100 two-editor cycles, then a four-peer debate in each group. Every cycle attached, opened a conversation, checked independent selection, delivered the same operation twice, observed the stream, canceled it, withdrew a waiting subscription and detached. Across 300 cycles the active job and subscription counts returned to zero, with four active Node resources at every cycle boundary. Buffered events peaked at 29,504 bytes and cleared on revocation. The fixture required 20 completed contributions, 48 unique deliveries and zero external actions per debate.

Every ten cycles the extended test requested collection. From cycle 10 to 100, live heap changed from 34.94 to 35.28, 34.65 to 35.01 and 34.60 to 35.00 MiB. Resident memory rose from 166.5 to 177.8, 164.8 to 178.1 and 165.7 to 178.3 MiB. The test retains the newly canceled attempts and fixture request list. Stable resource counts and under 0.4 MiB additional collected heap per run show no evidence of accumulating stream listeners in this window. This is a bounded stress test. It does not establish uptime on an always-on host.

### Foreground recovery

The disposable C3 fixture makes separate signed requests to the foreground owner, terminates that owner during the eleventh attempt, then explicitly retries the interrupted slot. Repeat this command in a fresh process, sequentially with no other listener on port 11434.

```sh
node --import tsx --test --test-name-pattern="abrupt foreground host" tests/hubDesktop.ts
```

The original Node 24.15.0 process intermittently exited with 0xC0000409 both before the planned interruption and during recovery. No JavaScript stack or provider error accompanied it. Disabling JS optimization and changing the TypeScript loader separately did not eliminate the exit. Neither experiment was retained. Instrumentation of the controlled fixture showed a failure while opening a fresh model metadata request. This identifies timing, without establishing the native cause.

The original transport opened 219 numeric loopback connections for 219 metadata requests. A private [HTTP agent](https://nodejs.org/docs/latest-v24.x/api/http.html#class-httpagent) now allows up to four active metadata sockets and keeps at most two idle for one second. The fixture used two connections across the two owner processes. All 219 checks still ran. Each of the 21 prompts used a fresh direct connection. No cached inspection, redirection, retry or proxy was added.

- Node 24.15.0 passed 30 iterations of the metadata-only pooling experiment. Against the changed source it passed 38 consecutive iterations and exited early on iteration 39. The change reduces connection churn. It is insufficient to guarantee stability on that runtime.
- Node 24.24.0 passed groups of 20 and 24 iterations on the original transport and 48 consecutive iterations on the changed transport. Each successful recovery verified the original ten contributions, 21 attempts, 20 accepted slots and 48 distinct deliveries. These finite results are the basis for recommending the later runtime on this host. The runtime selection was local to the test processes.

## Results on the final source

[Full comparison, 226 metrics](benchmarks/final/MEASUREMENTS.md) · [Baseline environment](benchmarks/before/environment.json) · [Final environment](benchmarks/final/environment.json). Repeat `npm run test:compare -- before final --report` to regenerate the comparison. The two workloads below used the same display, CPU, runtime and timed stream. The launch samples are separate process starts. Rows with 90 interactions give the median / p95.

| Measure | 1,000 baseline | 1,000 final | 10,000 baseline | 10,000 final |
| --- | --- | --- | --- | --- |
| Cold launch, ms | 2937, 2923, 3039 | 1555, 1535, 1319 | 15973, 15740, 15411 | 1752, 1722, 1859 |
| Warm launch, ms | 2172, 2176, 2229 | 952, 889, 842 | 14252, 13536, 13940 | 1306, 1145, 1083 |
| Peak mounted on cold launch | 1000, 1000, 1000 | 11, 11, 11 | 10000, 10000, 10000 | 7, 7, 7 |
| Idle renderer working set, MiB | 457, 458, 457 | 192, 194, 193 | 2620, 2690, 2629 | 292, 294, 286 |
| Select to second frame, ms | 19.85 / 27.60 | 21.55 / 30.30 | 63.60 / 87.80 | 59.70 / 82.40 |
| Key to second frame during streaming, ms | 20.93 / 27.93 | 20.89 / 27.86 | 39.10 / 84.05 | 28.23 / 56.79 |

No run introduced a layout during sustained text. On the original keyboard path, the final 10,000-card Locate samples were 279.53, 238.96 and 418.30 ms. One pair exceeded the threshold. The median increase from the original baseline was 17.41 ms (6.6%). Timing remains variable. The 90-jump comparison above isolates the rendering change.

Both the original baseline and the first complete comparison were checked against the final three batches. No metric met the combined review conditions in either final comparison. That still leaves smaller costs, including 1.70 ms more for median selection on 1,000 cards, 15.87 ms more for median pan there and a 14.6% increase in median time to undo across six observations.

| Workload | Final observations and checks |
| --- | --- |
| Archive | Applying 100,000 records after cancel and resume took 24.55, 24.47 and 24.62 s. Rebuild took 2.12, 1.97 and 2.02 s with maximum pauses of 219, 209 and 215 ms. Search took 0.585 / 0.940 ms. Opening one chat took 1.394 / 2.277 ms, each over 90 samples. Peak process RSS was 488, 489 and 491 MiB. Closed checkpoints used about 161 MB each. |
| Clients | Across 60 cycles, two-client attach took 5.05 / 8.98 ms, first stream event 42.72 / 55.11 ms and cancellation 4.97 / 9.33 ms. Each clean debate finished 20 contributions with 48 unique deliveries. Elapsed times were 2.08, 2.13 and 2.17 s including the timed stub. All three runs returned to four idle resources. |
| Review | Seven batches for the large selection. First generation took 254, 253 and 246 ms, including fixture delay. Reusing review took 2.21, 2.24 and 2.05 ms. Saving made no request. Replay recomputed exactly four distinct items in 181, 173 and 171 ms. |
| Dense selection | Verified no database writes during pointer movement, one undo for three cut edges, preserved reply parents and no duplicate preview inputs. Preview took 3.88 / 6.82 ms over 90 samples. |
| Providers | Ninety account and model refreshes took 77.24 / 93.82 ms through updated meter display. Zero generation requests. |
| Access | Ninety authorized lookups took 16.63 / 24.23 ms. Recall preview took 1.40 / 1.60 ms. Zero unauthorized markers across correction, deletion, reindexing and revocation. |

The preserved dataset contains 14 labels and 114 workload runs. Each recorded run had the expected result files and numeric samples. The final source rebuild matched the recorded bundle digest `391e657ea66b95f50964133bd8bda2df69f14b75081b4324b4547ff14ead8234`.

The small hub backup in the client workload uses the inline path. The large backup and 100-cycle trials above are separate supplemental workloads. None of these timings measure a real inference service.
