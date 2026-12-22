# Chatvas Phase 1 verification

This historical report covers schema 2, the former Dagre layout and the original remote confirmation flow. See the [current architecture](../README.md#architecture) and [Phase 0 verification](phase-0-cleanup.md) for the work branch.

**19 December 2026** · Existing branch `work` · Baseline `76f6400`

The three routes share one conversation engine. All fixture checks passed. Live OpenAI inference and account sign-in were intentionally excluded. No development key was created, no paid call was made and no release was published.

| Milestone | Spec status | Evidence |
| --- | --- | --- |
| 1A · Local | **PASS** | The [original local run](phase-1a-verification.md#real-offline-inference) exercised two real offline Ollama models, stop, retry and packaged restart. Local branching, recovery and network isolation passed again with fixtures on the combined build. |
| 1B · OpenAI API key | **PARTIAL** | Implemented in `8c8087a`. Named profiles, billing labels, context approval, actual request serialization, SSE, failures and profile removal passed with synthetic keys. A live, authorized API answer is unverified. |
| 1C · ChatGPT plan | **PARTIAL** | Implemented in `d4ab39a`. The real callback listener, signed fixture tokens, account recovery, plan model selection and three-route walkthrough passed. No real eligible account, plan-backed answer or live cross-provider walkthrough was used. |

## Changes

The baseline built successfully with `npm run build`. This checkout already contained Phase 1A’s strict TypeScript entry points, React Flow tree, Dagre layout, Ollama transport and SQLite archive. There was no separate hub to migrate. The new connections run entirely inside the existing desktop app.

| Paths | Ownership |
| --- | --- |
| [Core](../src/core/) · `contracts.ts`, `connections.ts`, `turns.ts` | Typed requests, safe profile snapshots, routing, single-use remote preview receipts and per-profile cancellation. All connections use the same path validator, operation deduplication, commit, checkpoints and recovery. |
| [Providers](../src/main/providers/) · `openai.ts`, `models.ts`, `responses.ts`, `http.ts` | Separate model catalogs, fixed HTTPS origins, explicit history, streaming and sanitized error mapping. |
| [Credentials](../src/main/credentials/) · `vault.ts`, `authorization.ts`, `oauth.ts`, `accounts.ts` | OS protection, loopback authorization, signed identity checks, account switching, token rotation, usage limits and revocation. |
| [Storage](../src/main/storage/) · `schema.ts`, `index.ts` | Schema 2, stable host and registration records, profile references and historical route labels. |
| [Main](../src/main/app.ts), [IPC](../src/main/ipc/), [preload](../src/preload/index.ts) | Main-process provider wiring, fixed system-browser actions, sender and payload checks. The bridge never returns keys, OAuth tokens or callback values. |
| [Renderer](../src/renderer/src/) · `App.tsx`, `workspace.ts`, `App.css`, [components](../src/renderer/src/components/) | Connection and model controls, settings, sign-in, usage links, confirmation, branch-specific drafts and frozen profile/model labels. |
| [Tests](../tests/) · `cloud.test.ts`, `accounts.test.ts`, `plan.ts`, `archive.test.ts` | Local transports, synthetic credentials, real serializers and migration version check. |
| [Manifest](../package.json), [lockfile](../package-lock.json), [setup guide](../README.md) | Two MIT dependencies, `eventsource-parser` 4.1.3 and `jose` 6.3.1. The [official ChatGPT logo](https://developers.openai.com/assets/siwc/chatgpt-logo-white.svg) is bundled for the sign-in button. |

### Archive and secrets

The version 1 to 2 migration adds a nullable host ID to the singleton workspace and a `registrations` table with a profile foreign key, unique issued client ID, hash of the verified subject, grant state and welcome flag. Existing profiles hold only a random credential reference. Earlier attempts retain their own route snapshots. Neither message content nor parentage is rewritten.

A separate migration check created a disposable database with the version 1 code from `76f6400`, then opened it twice with the new code. The conversation, selection, order, canvas state and attempt data survived. SQLite integrity and foreign-key checks passed. The host ID remained stable.

The transcript database remains **plaintext**. Credential files use [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage) outside SQLite. The host writes a private temporary file, flushes it and renames it over the prior record. Linux `basic_text`, unknown backends and unavailable encryption select an explicitly labeled memory-only vault. Protected persistence and rotation were exercised through a synthetic OS boundary. A real Electron session exercised the Linux fallback. Native keychain and Windows DPAPI behavior remain unverified.

### Sharing and provider contracts

- Startup selects Local. Opening a saved remote transcript, navigating or editing the tree makes no cloud request. Explicit remote profile selection or refresh requests model metadata. The API picker intersects the [API catalog](https://developers.openai.com/api/reference/resources/models/methods/list/) with reviewed streaming text models. The plan picker uses visible `models[]` entries, preserves server order, shows `display_name` and sends `slug`.
- Each remote inference requires a fresh **Share and send** action. The main process binds a random, single-use receipt to the action, target, exact ordered inputs, account, catalog revision, model and estimate for up to ten minutes. Cancelling discards it. Revalidation is local. A successful database transaction precedes inference. No account, billing or provider fallback occurs.
- The input estimate counts one token per UTF-8 byte plus 64 per message and a 256-token margin. Cloud models add 1,024 tokens of overhead and reserve 8,192 tokens for the reply. Reviewed working limits are 64,000, 128,000 or 256,000 tokens, reduced when the plan supplies a lower bound. Unknown plan models need a usable declared limit. The app rejects unbounded or oversized paths and retains the draft.
- Both cloud adapters use [streaming Responses](https://developers.openai.com/api/docs/guides/streaming-responses) at `https://api.openai.com/v1/responses`. The body contains only `model`, ordered role/content `input`, `store: false` and `stream: true`. No thread ID, hidden instruction, tool, automatic inference retry or redirect is used. Byte-split SSE is decoded incrementally. Only compatible visible output with `response.completed` succeeds. Final snapshots append only missing text. Early EOF, malformed events, refusals, tool-only output, limits and provider errors stay distinct.
- The [open-source registration guide](https://developers.openai.com/siwc/token-sharing-open-source) covers locally hosted open-source apps. Eligibility and availability can vary by account, workspace and policy. This flow does not expose website conversations. The [sign-in flow](https://developers.openai.com/siwc/token-sharing-open-source/sign-in) opens the system browser with a stable opaque host ID, fresh state, nonce and PKCE S256. It uses `dynamic_agent_client` only for registration. The short-lived IPv4 loopback callback binds the returned client. OpenAI’s published signing keys, issuer, audience, expiration, nonce and verified subject are checked before replacing credentials.
- The token response must grant `chatgpt.tokens.use.direct` before inference. Returning sessions reuse the issued client and verified identity. An explicit request for missing permission uses `prompt=consent`. Refreshes serialize per account and replace rotating tokens together. Transient failures preserve the grant. Sign-out stops requests, attempts bounded revocation, clears credentials and retains the registration. The UI warns if remote revocation is unconfirmed. See [sessions](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions), [model selection](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference), [route limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations), [recovery](https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery) and [UI guidance](https://developers.openai.com/siwc/ui-ux-guidelines).

## Acceptance results

The [branch fixture](../tests/cloud.test.ts) compares reviewed content with stored input IDs and the actual Ollama or Responses payload. Synthetic text markers distinguish all siblings. Local IDs stay out of the serialized messages.

| Action | Sent in order | Result |
| --- | --- | --- |
| Local A1, then API A2 | U1 each time | Passed. One prompt, two replies. |
| Plan A3 from A1 | U1, A1, U2 | Passed. A2 excluded. |
| API A4 from U2 | U1, A1, U2 | Passed. A3 preserved. |
| Local follow-up from A2 | U1, A2, U3 | Passed. A1 and its descendants excluded. |
| Edit U2 and send via API | U1, A1, U2′ | Passed. Original U2 and both answers preserved. |
| Browse, collapse, drag, zoom or change models | None | Passed in the desktop scenarios. |

A temporary Electron fixture used the built app with a process-local transport and browser substitute. It exercised both settings forms, the first-use plan notice, decline and resubmit, sign-out, key removal, restart, historical labels and local continuation from A2. The decline preserved the draft and changed neither the network counters nor the number of attempts. The fixture bootstrap is external to the shipped app. Neither package contains test sources or a test-mode endpoint override.

The automated suite also covers forged IPC, hostile Markdown, duplicate submissions, cancellation, interrupted saves, expired or rejected grants, missing scope, wrong state, client, issuer, audience, signature, expiration and nonce, callback replay and timeout, concurrent refresh, usage limits and unconfirmed revocation.

| Environment | Result |
| --- | --- |
| Debian 13 x64, Node 24.22.3, npm 11.19.1 | Clean cached install, strict build, **31/31** Node checks, **6/6** unpacked Electron scenarios and the three-route Electron fixture passed. |
| Ubuntu 24.04.5 LTS x64, offline container, Xvfb | **31/31** Node checks, **6/6** development scenarios and **6/6** unpacked application scenarios passed with the Chromium sandbox enabled. |
| Ubuntu performance fixture | **1,000 messages**. Branch selection to second frame took 21–94 ms. Typing 55 characters took 273 ms. Panning persisted and streaming caused zero additional graph layouts. These are virtual-display measurements. |
| Windows x64 payload under Wine 11 | Unsigned unpacked application built. **31/31** fixture checks passed using the packaged executable in Node mode, including bundled SQLite. |
| Unverified | Native Windows installation, renderer and OS credential storage, native Linux keyrings, fresh installer formats, macOS and non-x64 targets. No real API key, ChatGPT grant, plan inference or paid request was used. |

### Commands

The main commands were run from the repository root with disposable profiles. The clean install used a populated cache. The production dependency audit found zero known vulnerabilities. npm reported deprecations in existing build tools and script-policy notices for esbuild. The build and Electron runtime install succeeded.

```sh
npm ci --offline --no-audit --no-fund
npm run typecheck
npm run build
npm test
npm run pack:dir
npm audit --omit=dev --audit-level=moderate --json
git diff --check
```

The Ubuntu development run used `npm run dev` with an `ELECTRON_EXEC_PATH` wrapper launching the existing desktop harness against Vite. The unpacked app ran with the following settings.

```sh
export CHATVAS_EXE="$PWD/release/linux-unpacked/chat-nodes-canvas"
xvfb-run -a -s "-screen 0 1920x1200x24 -nolisten tcp" npm run test:desktop
xvfb-run -a -s "-screen 0 1920x1200x24 -nolisten tcp" npm run test:performance
```

The Windows check used `node_modules/.bin/electron-builder --dir --win --x64 --publish never --config.win.signAndEditExecutable=false` with a temporary output directory. The test files were bundled for Node 24 with esbuild and executed under Wine with `ELECTRON_RUN_AS_NODE=1` and external networking disabled. Both application archives included the production main, preload, renderer and new runtime dependencies.

To complete the two live acceptance criteria later, an authorized API project and an eligible ChatGPT account with permission for plan use are required. The [setup guide](../README.md#connect-to-openai) describes the in-app choices. No credentials belong in the repository or in a test log.
