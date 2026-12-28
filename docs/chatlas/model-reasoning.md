# Chatlas model availability and reasoning

Final pre-phase • 22 December 2026

## What the authenticated account returned

A read-only check used Chatlas’s existing ChatGPT OAuth registration, the normal model-list request and the updated parser. It returned **13 entries, 9 selectable and 4 hidden or unlisted**. The check did not send a prompt, test inference, switch accounts, use a paid API key or modify conversations. These results describe one registration at one time.

| Listed model in provider order | Reported default | Additional modes outside fixed effort |
| --- | --- | --- |
| `gpt-6.3-astra` | medium | ultra, persistent |
| `gpt-6.2-astra` | low | ultra |
| `gpt-6.2-sol` | low | ultra |
| `gpt-6.1-terra` | low | ultra |
| `gpt-6.1-sol` | low | ultra |
| `gpt-6-astra` | medium | ultra |
| `gpt-6-sol` | medium | ultra |
| `gpt-6-luna` | medium | — |
| `gpt-5.6-luna` | medium | — |

All nine advertised `low`, `medium`, `high`, `xhigh` and `max` as ordinary efforts. The other four identifiers were `gpt-reserve`, `gpt-5.6-sol`, `gpt-5.6-terra` and **`codex-auto-review`**. That last entry was the only Codex name. Its visibility excluded it. No selectable Codex model was verified live.

The [earlier parser comparison](model-discovery.md) also found the same nine listed models. There was no Codex-name ban in the OAuth parser. The old identifier grammar could reject unfamiliar releases. Mocked responses reproduce that failure and verify that a listed, compatible Codex model now reaches the picker. No claim about another account’s entitlements follows from this sample.

## Provider capability matrix

| Capability | ChatGPT OAuth | OpenAI API key | Ollama | Unsloth Studio | LM Studio |
| --- | --- | --- | --- | --- | --- |
| Dynamic model discovery | Account list | Project list and any advertised pages | Installed local tags | Local and complete cached downloads, active model | Loaded local instances |
| Dynamic reasoning discovery | Account levels and default | When supplied, otherwise verified fallback if available | Model detail values and default | Active template style and levels | Native options shown for information |
| Provider-default reasoning | Omit effort | Omit effort | Omit think | Omit thinking controls | Always |
| Unknown model support | Listed and compatible | Responses evidence required | Local completion support | Eligible download, verify again when loaded | Loaded local language model |
| Cached catalog fallback | Scoped, up to 24 hours | Scoped, up to 24 hours | Scoped, recheck runtime | Scoped, recheck runtime | Scoped, recheck runtime |
| Context window integration | Existing plan defaults and maxima | Existing live or API-only verified limits | Existing loaded, configured and architecture logic | Existing served window | Existing per-instance window |

## Discovery and request behavior

- **ChatGPT OAuth** follows the [account-specific model and inference contract](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference). The selected plan credential requests `GET /v1/models`. Chatlas reads `models[]` in provider order, requires `visibility: list`, preserves the slug and safe display name, and respects explicit access, endpoint and modality restrictions. A model’s separate API-key eligibility does not determine plan access. Inference uses the same plan credential for streaming `POST /v1/responses` with `store: false`.
- **OpenAI API keys** use the selected key and the separate `data[]` catalog. Both [list](https://developers.openai.com/api/reference/resources/models/methods/list) and [retrieve](https://developers.openai.com/api/reference/resources/models/methods/retrieve) normally give identification and lifecycle information. Repeating a detail request for each ID would add calls without establishing reasoning support. Positive evidence of Responses compatibility is sufficient when there is no contrary evidence about text or streaming. Missing secondary flags remain unknown. A bare unfamiliar ID stays in diagnostics as unverified. A verified exact API entry can establish missing facts for an ID actually returned by the provider. No entry grants access.
- **Ollama** uses `/api/tags`, `/api/ps` and [model details](https://docs.ollama.com/api-reference/show-model-details) on `/api/show`. It preserves tag order and deduplicates before inspection. [Thinking values](https://docs.ollama.com/capabilities/thinking) can be booleans or named levels. Only an advertised choice goes into [chat](https://docs.ollama.com/api/chat) as `think`, preserving its JSON type. A fixed-on model, a negative declaration and an omitted descriptor have different states. The existing local-source rule, digest check, completion requirement and protection against preset histories remain.
- **Unsloth Studio** combines `/api/models/local`, `/api/models/cached-models` and `/api/models/cached-gguf`. It cross-checks the active [inference status](https://github.com/unslothai/unsloth/blob/main/studio/backend/models/inference.py#L1954-L1995) with `/v1/models`. The exact private identifier stays in Electron main. Stable opaque keys distinguish downloads and variants. The user controls model loading. Active templates can expose a boolean `enable_thinking`, a named `reasoning_effort`, or both. Only levels accepted by the [request schema](https://github.com/unslothai/unsloth/blob/main/studio/backend/models/inference.py#L3319-L3335) are sent to Chat Completions.
- **LM Studio** reads the [native model list](https://lmstudio.ai/docs/developer/rest/list) at `/api/v1/models`. The selector targets individual loaded instances. Native reasoning options are visible in diagnostics. The existing [Chat Completions route](https://lmstudio.ai/docs/developer/openai-compat/chat-completions) has no verified mapping for them, so requests leave reasoning to the provider.

No provider uses a prompt to test a capability. An unsupported endpoint, an explicitly incompatible model type, or a negative streaming or text declaration excludes the model. Missing reasoning or window information alone cannot exclude a compatible model. Models without a reported window use the [context fallback](model-discovery.md#resolution-storage-and-failure-behavior).

## Reasoning resolution and remaining constraints

The previous implementation conflated omitted, fixed and disabled controls. It could convert the string `"true"` to a boolean, restore a registry effort over explicit restrictions, or inherit a different effort after a saved value disappeared. The API-key filter required redundant modality and streaming declarations even when Responses support was established. The response parser only retained reported model IDs from familiar families. Those restrictions have been removed.

1. Use authoritative per-model catalog declarations and relevant official model details. Explicit restrictions take precedence over an old list. Preserve safe, ordered, distinct identifiers. Distinguish configurable, provider-fixed, explicitly unsupported and unknown.
2. Reuse recent verified evidence only for the same connection, provider, credential registration, endpoint, model and applicable runtime identity. A new list missing reasoning fields cannot extend their original age.
3. Use the existing exact-ID API-key registry only where applicable. Its references and verification dates remain in `src/main/providers/openaiFallbacks.ts`. OAuth never inherits those levels or limits.
4. Otherwise, omit optional reasoning fields. A model can generate without reasoning metadata. Choosing **Provider default** also omits the field, even when the provider names its default. An explicit supported `none` remains a distinct choice.

The UI and execution use the same resolved capability data. Global, folder, conversation and branch preferences are independent per connection and model. A stale choice masks inherited effort and uses provider default. The original preference can be restored if support returns or cleared in settings. Missing models stay visible as unavailable in historical selections until the user explicitly replaces them.

The remaining constants describe protocol or safety constraints.

- [Ultra requires orchestration](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/openai_models.rs#L525-L527) and [persistent reasoning](https://developers.openai.com/api/docs/guides/persistent-reasoning) uses a separate mode. Both remain visible in diagnostics. Neither is sent as a fixed effort. The [plan transport](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations) retains its parameter restrictions.
- Unsloth’s current effort request enum is `none`, `minimal`, `low`, `medium`, `high`, `max`, `xhigh`. Its standard Harmony style defines low, medium and high when the level array is empty or absent. Other styles require applicable metadata. Future protocol changes may require adapter updates.
- Explicit non-chat type names, visibility rules, safe identifier validation, bounded requests and the existing 24-hour cache lifetime remain. Cloud identifiers allow safe namespaces, Unicode, fine-tune fields and version tags up to 512 characters. Effort identifiers are bounded to 64 characters. Codex name matching is diagnostic only.

## Failure handling and refresh

Startup and hub reconnection check all saved model profiles with usable credentials, starting with the current draft. Up to four automatic checks run at once. Saving a connection or signing in updates its catalog. The pickers reuse these results. Duplicate lookups are suppressed, and late responses cannot restore a removed profile or signed-out account. Returning to the window, reconnecting to the network or opening **Settings → Connections** retries temporary failures. Expired remote catalogs can also refresh on composer focus or input. Use **Refresh models** to request a fresh list at any time.

A transient failure can show a labeled cached catalog with the previous timestamp. Confirmed denial, an empty catalog or removal supersedes stale data. A malformed sibling cannot hide a healthy row or resurrect an explicit denial. Without a usable result the UI offers a retry. Local generation still requires runtime verification.

An [effort rejection](https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery) for a parameter actually sent disables the affected controls for that catalog and offers provider default. No inference retry, provider switch, account switch or OAuth-to-key fallback occurs. Diagnostics show sanitized model information, exclusions, source, default, refresh age and failure category. They omit credentials, conversation content and raw provider errors.

## Manual checks

1. Open **Settings → Models**, select the intended connection and choose **Refresh models**. Expand **Capabilities and discovery details**. Verify the counts, identifiers, source, timestamp and Codex exclusions.
2. Choose two models with different efforts. Set a global effort and a chat or branch override. Switch models, return, then restart. Verify the saved valid choices, including **Provider default**. Check that a cloud chat with valid credentials loads its model list automatically.
3. Check a model with no reported reasoning. Its ordinary chat controls remain available when context is known. For an unknown window use the existing manual field and reset it to automatic. No model registration is required.
4. With a disposable local provider, stop the service after discovery. Refresh to check the cached notice. Restore it and refresh. Remove a selected model and verify that the chat opens without silently choosing a replacement. A second connection must retain its own choices.
5. To check an unobserved provider, inspect that provider’s own authenticated list and model details alongside the diagnostics. No inference is needed to verify catalog visibility. Successful inference and acceptance of any particular effort require a separately authorized generation on the relevant endpoint.

## Acceptance questions

1. **Can new models appear without an update?** Yes, if the provider supplies a compatible route or exposes the model through a known compatible catalog. An unfamiliar ID alone in a mixed catalog leaves compatibility unverified.
2. **Can a Codex-specific model appear through OAuth?** Yes, if the account lists it and the direct interface is compatible.
3. **Were any eligible Codex entries filtered out?** None was identified in the live sample. The only Codex entry was hidden by the provider. The old family restriction on reported response IDs affected labels after generation.
4. **Are effort levels dynamic?** Yes. They are resolved independently for each model and connection.
5. **Can new levels work without changes?** Yes for ordinary advertised identifiers accepted by the existing request protocol. New request modes or a changed closed enum may need adapter work.
6. **What if reasoning metadata is missing?** After applicable details, recent evidence and verified fallbacks, use provider default and omit the optional parameter. No intervention is required.
7. **Can missing context or reasoning hide a compatible model?** No. Unknown compatibility, insufficient access and unverified visibility are separate conditions.
8. **Do all selectors agree?** Yes. They use the shared catalog, model-specific preferences and capability validation. The main process rechecks execution.
9. **Was context handling preserved?** Yes. Window detection, manual overrides, budgeting, meter calculations and summarization are unchanged. No database migration was needed.
10. **What was verified live?** Only the ChatGPT OAuth list and its parsed metadata. Protocol checks used the linked provider documentation and source. Automated provider tests use controlled fixtures. API-key entitlements, local installations and live inference remain unverified.

## Validation

| Check | Final result |
| --- | --- |
| `npm test` | 110 passed, including mock HTTP and stream failures, access changes, partial catalogs, stale replies, capability precedence and persistence |
| `npm run test:dev` | 1 passed, existing Electron profile preserved across restart |
| `npm run test:desktop` | 28 passed, including reasoning changes across scopes, rejection without replay, catalog expiration and context integration |
| `npm run test:performance` | 1 passed with 1,000 messages and zero extra tree layouts while streaming |
| `npm run typecheck` and `npm run build` | Passed. Main, preload and renderer production bundles built |
| `git diff --check` | Passed |

The initial desktop run had one timeout while checking a canvas drag. That test passed in isolation and in the complete rerun with no change to the drag code or its assertion. Electron printed existing safeStorage deprecation and GPU messages during the restart check. No build or test failed on the final run.

The project has no lint script. `npm run lint --if-present` skipped linting. The optional `npm run test:ollama` needs a running Ollama server and an installed tag selected by `CHATLAS_TEST_MODEL`. Neither was available here. No packaging work, new dependencies, schema changes or Phase 1 features are included.

## Files changed

| Area | Files relative to the indicated directory |
| --- | --- |
| `src/core/` | `capabilities.ts`, `connections.ts`, `contracts.ts`, `repository.ts`, `turns.ts` |
| `src/main/` | `guards.ts`, `storage/index.ts` |
| `src/main/providers/` | `models.ts`, `openai.ts`, `responses.ts`, `ollama.ts`, `localMetadata.ts`, `loopback.ts`, `lmstudio.ts`, `studio.ts`, `studioHttp.ts`, `studioModels.ts` |
| `src/renderer/src/` | `organization.ts`, `workspace.ts` |
| `src/renderer/src/components/` | `Composer.tsx`, `ConnectionsDialog.tsx`, `Controls.tsx`, `ModelDetails.tsx`, `Settings.css` |
| `tests/` | `catalogCache.test.ts`, `cloud.test.ts`, `desktop.ts`, `lmstudio.test.ts`, `ollama.test.ts`, `openaiModels.test.ts`, `settingsDesktop.ts`, `stub.ts`, `studio.test.ts`, `studioStub.ts` |
| Documentation | `README.md`, `docs/chatlas/model-discovery.md`, `docs/chatlas/model-reasoning.md` |
