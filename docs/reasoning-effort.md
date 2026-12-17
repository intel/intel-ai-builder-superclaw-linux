<!-- SPDX-License-Identifier: Apache-2.0 -->
# Reasoning effort

Reasoning effort controls the request sent to a model. It is independent of subscribing to reasoning text in a turn's event stream. Local and cloud models each have a saved default and a list of supported efforts.

## How LRM discovers support

When a model is saved, [LRM](../llm-router/llmrouter_manager/README.md#saving-and-applying-settings) probes `low`, `medium`, `high` and `off` through the same wire it uses for inference. Probe requests send a single `"."` user message, non-streaming, without tools, adapted through `ModelShape.adapt`, with `max_tokens` set to `8192` so the output limit exceeds upstream thinking budgets. On wires where LiteLLM translates parameters, LRM first checks `get_supported_openai_params` for `reasoning_effort`: a successful call with a silently dropped parameter would otherwise appear as support. An accepted request establishes that the upstream accepts the form, not how much reasoning it performs.

Cloud probe groups run concurrently (up to four requests); local probes run sequentially (up to five requests) to accommodate single-slot servers. Local probes run in the order `low`, `medium`, `high`, `off` and stop at the first inconclusive result, except that within `off` an inconclusive first form still tries the second form. For `off`, local tries `chat_template_kwargs.enable_thinking: false` (merging into any existing `chat_template_kwargs`) before `reasoning_effort: "none"`; cloud tries only `reasoning_effort: "none"` because an unknown `chat_template_kwargs` key may be ignored without error.

A `2xx` response with `choices` marks the effort supported; `400` or `422` marks it rejected; timeouts (`LRM_MODEL_PROBE_TIMEOUT_S`, default `30s`), `429`, `5xx`, other `4xx` such as `402`/`409`, connection failures or `2xx` responses without `choices` mark it inconclusive and log `model.reasoning_inconclusive`. Effort probes add at most two probe-timeout intervals per model and finish before settings are written; if the caller's overall deadline expires, LRM returns `504 model_probe_timeout` and leaves settings unchanged.

LRM remembers the accepted form in `lrm.sqlite3`. A rejected or inconclusive effort is unavailable until the model is saved and probed again (LRM does not re-probe automatically if an upstream later changes behavior). Selecting an unsupported default rejects the save with `reasoning_effort_unsupported`; changing only `routing_balance` does not re-probe, and clearing a model clears its effort and supported list. `GET /v1/lrm/model-settings` returns `reasoning_efforts` in canonical order (`model_default`, `off`, `low`, `medium`, `high`) with `model_default` always present for ready explicit aliases and `null` for `auto` or non-ready aliases; `saved` and `effective` can be resubmitted unchanged. LiteLLM parameter translation rules for Responses and Converse depend on the installed LiteLLM version. See the [probe and request mapping](../llm-router/llmrouter_manager/src/llmrouter_manager/routing/reasoning.py) and [upstream tests](../llm-router/llmrouter_manager/tests/test_reasoning_effort.py).

## Which effort reaches the upstream?

| Turn input | Upstream behavior |
|---|---|
| No override | LRM uses the applied default of the role that actually serves the request, including after `auto` routing. |
| `model_default` | LRM removes any `reasoning_effort` parameter, even if the configured role default is `high`. The upstream chooses. |
| `off`, `low`, `medium` or `high` | Runtime checks the explicit alias's applied capabilities before admitting the turn. LRM validates again against the serving model and sends the supported wire form. |

LRM validates `reasoning_effort` before model resolution and applies the effort parameter before `ModelShape.adapt`. An unsupported effort on the data plane returns `400 invalid_request` without calling the upstream and does not count as an upstream failure.

Runtime validates `reasoning_effort` after idempotent replay and readiness checks (so a turn submitted before first reconciliation gets retryable `503 model_settings_unavailable`, not `400`) and rejects an explicit effort on `auto`. If settings change between Runtime admission and LRM's data-plane check, LRM rejects the request with `invalid_request`. Scheduled runs carry no per-turn override and use the applied default.

For an explicit alias, the [OpenCode Adapter](../runtime-service/src/adapter/README.md) passes an override as the native prompt `variant`. The variant applies to the turn's tool loop, compaction requests and `task` sub-agents; the next turn without an override returns to the role default. The native configuration declares the fixed variant list `inherit`, `model_default`, `off`, `low`, `medium`, `high` in that order (without setting `reasoning: true`), so small requests such as titles carry no override and the Adapter never sends `inherit` explicitly. Because the variant list is fixed, a change to `reasoning_efforts` reported by `model-info` alone does not require replacing OpenCode. See the [turn admission tests](../runtime-service/src/runtime/model-settings.test.ts).
