# Chatlas model discovery and context budgets

Pre-phase verification • 22 December 2026

The [final pre-phase report](model-reasoning.md) updates the eligibility, refresh and reasoning rules below. The tables below separate the defaults observed during verification from the maximum now used for automatic budgeting.

## Findings from the signed-in account

A live, authenticated `GET https://api.openai.com/v1/models` used the existing Chatlas plan registration and its standard access-token renewal path. The comparison ran the previous and updated parsers on the same response. No inference request, conversation, or raw response was needed in the report. The check did not upgrade the user's archive. These results describe one registration at one point in time.

The response had **13 entries**. Both parsers offered the same **nine listed models** in this order. All nine supplied a distinct `max_context_window` of **872,000**. The sampled fields did not include a separate input limit, output limit or effective percentage for these models.

| Provider slug | Previous Chatlas window | Reported `context_window` (default) |
| --- | ---: | ---: |
| `gpt-6.3-astra` | 256,000 | 272,000 |
| `gpt-6.2-astra` | 128,000 | 272,000 |
| `gpt-6.2-sol` | 256,000 | 500,000 |
| `gpt-6.1-terra` | 128,000 | 500,000 |
| `gpt-6.1-sol` | 256,000 | 500,000 |
| `gpt-6-astra` | 128,000 | 272,000 |
| `gpt-6-sol` | 128,000 | 272,000 |
| `gpt-6-luna` | 256,000 | 272,000 |
| `gpt-5.6-luna` | 128,000 | 272,000 |

The four other entries were `gpt-reserve`, `gpt-5.6-sol`, `gpt-5.6-terra` and `codex-auto-review`. Their visibility excluded them from the picker. No Codex-specific model was listed for selection. Chatlas follows the [account catalog and inference contract](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference) and never synthesizes a model named “Codex”.

**Why Astra looked like roughly 244K.** The old lookup took the smaller of a static 256,000 and the account's 272,000. It then held back 8,192 for output, 1,024 for cloud overhead, 256 for safety and 64 per message. That left 246,464 for a single empty draft before instructions, history and draft bytes. Additional content could push the displayed remainder toward 244K. The precise old reading depends on that draft. For this sample, automatic planning now uses the 872,000 maximum. The default reply reserve of 8,192 leaves 863,808 for estimated input including formatting. The reserve is a local planning choice.

**Can Chatlas request 872K?** The catalog distinguishes the default from a larger maximum. The [Codex provider type](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/openai_models.rs#L467-L483) and [window resolution](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/openai_models.rs#L582-L591) explain the distinction. Direct chat calls [Responses over HTTP](https://developers.openai.com/api/reference/resources/responses/methods/create) directly. It reads no Codex CLI configuration. This endpoint has no documented context-size switch. Chatlas plans up to the advertised maximum automatically. The server decides whether to accept it. No live long-input test was run. The [API-key Astra specification](https://developers.openai.com/api/docs/models/gpt-6.3-astra.md) gives 1,050,000 total, 922,000 input and 128,000 output. Those figures apply only to that API fallback.

**What was filtered out?** The old OAuth parser rejected models missing a display name, unfamiliar models lacking a window, and supplied windows under 10,000. None of the nine listed entries hit those rules in this sample. The API-key parser required an entry in a static name table. For example, it excluded [GPT-5.3-Codex](https://developers.openai.com/api/docs/models/gpt-5.3-codex.md), a deprecated model with streaming Responses support, even if an account returned it. Its availability on this user's API project remains unverified.

Astra advertised `low`, `medium`, `high`, `xhigh`, `max`, `ultra` and `persistent`, with `medium` as the default. The first five are fixed efforts. The last two appear in diagnostics. [Ultra needs agent orchestration](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/openai_models.rs#L525-L527) and [persistent reasoning](https://developers.openai.com/api/docs/guides/persistent-reasoning) has a separate protocol that omits fixed effort. The [plan transport restrictions](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations) also prohibit multi-agent mode, `max_output_tokens`, `temperature` and `top_p`. System guidance goes as developer messages on this route. New ordinary advertised effort values are supported without a fixed enumeration.

## Discovery and request routing

The original architecture has dedicated adapters, including Unsloth's OpenAI-compatible interface. There was no generic configurable base-URL provider. The added LM Studio adapter shares the existing loopback chat transport. Credentials and provider calls stay in Electron main. Chatlas checks saved local and cloud model connections at startup and after hub reconnection. These checks request model metadata without sending conversation content. **Refresh models** repeats discovery for one connection.

| Connection | What enters the picker | How the window and request are resolved |
| --- | --- | --- |
| ChatGPT OAuth | Account `models[]` with `visibility: list`, in provider order. Preserve slug and safe display name. Reject explicit incompatibility. | Use the reported maximum when available. Stream `/v1/responses` with `store: false` and explicit history. |
| Codex CLI | App Server `model/list` determines visibility. Match diagnostic metadata by exact model slug. | Compare maxima from App Server and `codex debug models`. Without a maximum, use the largest configured or reported window. Pass the discovered size in `config.model_context_window` on thread start, resume and fork. Manual limits and the safe default apply to planning only. |
| OpenAI API key | Paginated [Models API](https://developers.openai.com/api/reference/resources/models/methods/list) `data[]`, deduplicated across pages. Require evidence of text input, text output, streaming and Responses compatibility. The documented response normally supplies identity and lifecycle fields. | Read valid live windows, input and output maxima, modality and capability fields if present. Otherwise use exact API-only records. Send supported explicit controls on Responses. A bare, unrecognized ID receives an exclusion reason. |
| Ollama | Local `/api/tags` plus [model details](https://docs.ollama.com/api-reference/show-model-details) and [running models](https://docs.ollama.com/api/ps). Check tag and digest, completion capability, remote flags and built-in examples. | Use the configurable architecture capacity when available. Otherwise use the largest loaded, [serving](https://github.com/ollama/ollama/blob/main/server/routes.go#L1774-L1787) or configured window. [Chat](https://docs.ollama.com/api/chat) sends explicit `num_ctx`, optional `num_predict` and supported thinking options. It requires the local source selector, with shifting and truncation disabled. Large windows may increase memory use. |
| Unsloth Studio | Local downloads and complete variants, plus `/api/inference/status` checked against `/v1/models`. Short labels and opaque stable IDs keep local paths private. Loading a different model requires an explicit switch. | [Studio status](https://github.com/unslothai/unsloth/blob/main/studio/backend/models/inference.py) separates `context_length` from `native_context_length`. Respect `mlx_context_budget` when present. The advisory load-fit estimate is unsuitable as a hard runtime cap. Recheck active model before streaming Chat Completions. |
| LM Studio | [Native v1 list](https://lmstudio.ai/docs/developer/rest/list) on `127.0.0.1:1234`. Offer loaded, unambiguous local text instances. Exclude unloaded, remote-marked and non-language models with reasons. | Respect `loaded_instances[].config.context_length` for the specific instance. If omitted, use `max_context_length` when available. Recheck before [Chat Completions](https://lmstudio.ai/docs/developer/openai-compat/chat-completions). Native reasoning flags are informational until verified on this transport. Only unauthenticated loopback is supported. Disable [LM Link](https://lmstudio.ai/docs/developer/core/lmlink) for on-device operation. |

Metadata describes the chosen route. Unknown or incompatible request controls are hidden and omitted. Detecting vision, tools or structured output adds no attachment handling or tool execution. Chatlas currently sends no tool definitions or tool results. The adapters keep their existing streaming and response-size protections.

## Resolution, storage and failure behavior

1. **Detected** uses validated live fields. Discrete capabilities retain explicit false and empty lists. A maximum alone suffices for automatic budgeting. A fixed runtime or connection can further limit it. Input-only and output-only limits never become the total window.
2. **Cached** uses the last complete, checksum-checked projection for up to 24 hours from successful refresh after temporary failures. Its scope covers provider, profile, destination, authorization and credential reference. OAuth profiles are bound to their registered identity. A failed refresh cannot renew the timestamp. Access loss, key replacement, sign-out, valid empty lists and confirmed removal invalidate or supersede old results. Partial local discovery keeps verified instances usable while preserving the previous complete cache. Offline local catalogs are for inspection until a runtime check succeeds.
3. **Verified fallback** fills missing fields for exact returned API-key IDs using the [dated registry](../../src/main/providers/openaiFallbacks.ts). These include endpoint, streaming, text and other modalities, context and separate limits, fixed efforts, sampling controls, tools and structured output where verified. A different detected window suppresses the corresponding published window and input cap. No API figures leak into OAuth or local connections.
4. **Manual** is a user choice for a specific connection and model. Use it to supply an unknown window or adjust planning within verified constraints. It cannot increase a loaded LM Studio or Unsloth runtime limit. Reset removes the choice independently of reasoning and output preferences.
5. **Safe default** provides a 16,384-token budget when a compatible model has no usable window. This value stays out of the catalog. A smaller valid window always takes precedence over the fallback. Missing models and incompatible routes remain unavailable.

SQLite schema 4 adds `model_catalogs` in the existing startup transaction. It preserves attempts, messages, branches, views, registrations, credential references, organizer and imports. The cache contains a filtered projection, counts and diagnostic reasons. It excludes raw responses, account records, credentials, prompts, headers and cookies. No telemetry or new dependency was added.

Existing `chatvas.preferences` still selects the default and conversation connection. Existing `chatvas.controls` retains model choices at global, folder, conversation and branch scopes. Overrides take priority. When an older chat has no saved choice, Chatlas looks up the model ID used by its most recent pre-upgrade request on that connection, excluding branches with explicit model preferences. It also honors the legacy Ollama preference. A first-time selection is remembered so reordering the catalog cannot silently choose a replacement. Replacing an API or Studio key separates the new credential's tuning from the old one.

## One budget throughout

[Capabilities](../../src/core/capabilities.ts) defines valid tuning, automatic and manual windows, reservations, and the shared input allowance. It removes the old cloud 64K/128K/256K table, 16,384-token Ollama cap, arbitrary 128,000-token output control cap, 200,000-character prompt rejection, fixed effort filter and model-name sampling checks. The text length guard for edited AI summaries remains separate.

- The input allowance is the smallest applicable value among the effective window less the output reserve, the provider's maximum input and the window multiplied by the advertised usable percentage, rounded down. The [usable percentage](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/openai_models.rs#L467-L483) already includes headroom. Chatlas never subtracts the reply reserve twice or invents a percentage.
- An explicit supported output limit reserves that number and sends the provider parameter. With provider default, the planning reserve is at most 8,192 for cloud or 2,048 locally, also bounded by one quarter of the window, the known output maximum and minimum space for input. This policy cannot guarantee how many tokens a provider will generate.
- The meter subtracts estimated input once. It uses UTF-8 bytes, 64 per message, a 256-token safety margin and relevant adapter overhead. It avoids charging Ollama's template source as prompt text. A completed provider count can replace the estimated cost of the exact immutable prefix for the same profile, model, runtime version and window. System guidance, summaries or changed history prevent inappropriate reuse. The sample is bounded and session-only. New text remains an estimate.
- The meter, preview, automatic excerpts, AI summary chunks and final send share the same window and input-limit rules. Summary generation keeps its own default reply allowance and the user’s configured window. Final validation rechecks the actual route and complete request. Over-budget drafts remain editable.

## Files changed

| Area | Files |
| --- | --- |
| Shared resolution and turn engine, under `src/core/` | `capabilities.ts`, `connections.ts`, `contextPlan.ts`, `contracts.ts`, `conversations.ts`, `modelSummaries.ts`, `repository.ts`, `turns.ts` |
| Electron and storage, under `src/main/` | `app.ts`, `guards.ts`, `ipc/index.ts`, `ipc/validate.ts`, `storage/index.ts`, `storage/schema.ts` |
| Providers, under `src/main/providers/` | `models.ts`, `openaiFallbacks.ts`, `openai.ts`, `responses.ts`, `ollama.ts`, `loopback.ts`, `localMetadata.ts`, `lmstudio.ts`, `studio.ts`, `studioHttp.ts`, `studioModels.ts` |
| Renderer, under `src/renderer/src/` | `App.tsx`, `organization.ts`, `workspace.ts`, `components/Composer.tsx`, `components/ContextMeter.tsx`, `components/Controls.tsx`, `components/ModelDetails.tsx`, `components/PreviewDialog.tsx`, `components/Settings.css`, `components/Settings.tsx` |
| Verification, under `tests/` | `accounts.test.ts`, `archive.test.ts`, `capabilities.test.ts`, `catalogCache.test.ts`, `cloud.test.ts`, `desktop.ts`, `helpers.ts`, `ipc.test.ts`, `lmstudio.test.ts`, `ollama.test.ts`, `openaiModels.test.ts`, `settingsDesktop.ts`, `stub.ts`, `studio.test.ts`, `studioStub.ts`, `turns.test.ts` |
| Documentation | `README.md`, `docs/chatlas/model-discovery.md` |

## Test and build results

| Check | Result |
| --- | --- |
| `npm run typecheck` | Strict TypeScript passed. |
| `npm test` | 92 passed. Includes provider contracts, eligibility, malformed metadata, timeouts, cache isolation and corruption, account denial, schema upgrades, large drafts, output limits, usage and exact budget boundaries. |
| `npm run test:dev` | 1 passed. The original profile and two Chatlas launches retained a synthetic conversation, preferences and credential. Electron reported existing synchronous safeStorage deprecations and GPU startup diagnostics. |
| `npm run build` | Production main, preload and renderer compiled into `out/`. No installer or publication. |
| `npm run test:desktop` | 25 passed with temporary profiles. Includes model removal, implicit historical model selection, sibling branch isolation, runtime loss, manual configuration, reset, reasoning settings, context meter and preview agreement. |
| `npm run test:performance` | 1 passed on a 1,000-message tree. Six branch changes reached a second animation frame in 15–29 ms. Streaming triggered zero tree layouts. |
| Optional `npm run test:ollama` | Skipped. No preinstalled local chat model and configured test tag were available. This suite requires an opted-in real server. |

Only the OAuth catalog was verified live. Automated provider tests used fixtures, with no paid calls. No live inference, large-context admission, API-key account catalog, local server, Studio switch or remote reasoning mode was verified. Provider grants and model availability can change.

## Manual verification

1. Restart Chatlas from this checkout with `npm run dev`. If you want a backup first, close the app and copy the entire existing data directory, including database sidecars. The first normal startup applies schema 4. Open a previous chat and check its selection, branch, pins and view.
2. Open **Settings → Models**, select a signed-in connection and click **Refresh models**. Expand **Capabilities and discovery details**. Compare the counts, slugs, excluded rows, time, source, default, maximum and effort list. Refresh a different profile and confirm it has independent choices. Catalog refresh and ordinary preview do not generate a reply.
3. For OAuth Astra, check the current account fields against the table. Leave the output control at provider default. Enter a manual window within the reported maximum, observe the effective value, and reset it. This tests planning only. A separate, explicitly authorized long request would be needed to verify server acceptance and could consume plan usage.
4. For an API key, compare each returned ID with the diagnostics. Select a supported model and change **Max output tokens**. Check that remaining input respects the independent input cap. Verify that controls change when switching models. Confirm a model without evidence of compatibility has a reason for exclusion.
5. For an unknown window, enter a verified size under **Manual context window**, restart and reopen that profile. Clear it with **Reset to automatic**. Confirm the safe default returns, the draft remains, and the output preference survives. Refresh after temporarily disconnecting the service, then reconnect and refresh again. A removed model should remain marked unavailable until you select a replacement.
6. For Ollama, compare the running context with `ollama ps`. For LM Studio, compare the selected loaded instance with its server configuration. For Unsloth, check the active model and runtime size and switch only if other clients can tolerate a reload. On each, hover the meter, edit the draft, change checked history and compare with **Preview context**. The optional live Ollama suite sends synthetic prompts to the installed model named by `CHATLAS_TEST_MODEL`.
