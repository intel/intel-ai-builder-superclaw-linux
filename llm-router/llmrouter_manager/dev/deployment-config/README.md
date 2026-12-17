# Single-user LRM upstreams

Real-use provider and credential management goes through the API; API keys are encrypted in SQLite
using the externally mounted master key. LRM supports `PUT /llm-router/v1/local`, provider CRUD under
`/llm-router/v1/cloud/providers/{id}`, and credential writes under `/llm-router/v1/credentials/{id}`.
Runtime's authenticated forwarding is still pending; direct LRM access is for local integration only.

This guide describes the deployment inputs. The local URL variables are how a deployment provides the default local service; the cloud URL/key variables are a transitional test shortcut that may be removed, not the real-use configuration or encrypted-storage path. Environment keys stay in memory and may be retained in Docker metadata; they are not written to the encrypted database. Deployment-file definitions remain supported for compatibility and metadata tests. File and URL-variable bootstrap cannot be combined.

A deployment-defined cloud provider is read-only through the API. A deployment-defined local is a default: `PUT /llm-router/v1/local` overrides it (the override never uses the default's key), `DELETE` removes the override and restores the default, and `GET` reports the default under `default`.

## URL and key variables

The local service (the default local, overridable through the API) and, for tests, one cloud provider:

```bash
export LRM_LOCAL_BASE_URL='http://<local-host>/v1'          # OpenAI-compatible, including /v1
# Optional LRM_LOCAL_API_KEY, if the local service needs one.
export LRM_CLOUD_BASE_URL='https://api.minimaxi.com/v1'  # test only
# Supply optional LRM_CLOUD_API_KEY privately in the test environment.
python -m llmrouter_manager --data-root <dir> --port <port>
```

The cloud provider's ID is `cloud`. Every chat model the upstream's `/models` returns is selectable with the development default window: local uses 65536 tokens (64K), cloud uses 1048576 tokens (1M). These are not verified values. API-created upstreams use the same role-specific defaults when `default_context` is omitted; explicit windows are unchanged, except that opening a store of the previous format (v5) moves cloud providers still at the former default 196608 to 1048576, once. Keys are read at startup; restart LRM to change them. With none of these variables set and no file, there are no upstreams.

## Compatibility and metadata testing: deployment file

[`example.json`](example.json) is a **development example** of the deployment configuration (schema `LrmDeploymentConfigSchema` in `shared/contracts/src/lrm-instance.ts`). Use it for several cloud providers or verified per-model windows:

```bash
python -m llmrouter_manager --data-root <dir> --port <port> \
  --deployment-config llm-router/llmrouter_manager/dev/deployment-config/example.json
```

An invalid file stops startup with the failing location (for example `cloud_providers.0.type`) on stderr.

## KaLM and `auto`

The routing embedding model is built in: `KaLM-embedding-v2.5` (896 dimensions), because the routing artefacts were trained on its vectors. It is not configured in either source and must not be declared in `local.models`. At startup LRM sends the local service one embedding request for it in the background; `GET /llm-router/v1/local` reports the result as `routing_embedding_status`. Until a probe passes, `auto` reports `auto_route_unavailable` even when `local-model` and `cloud-model` are ready. If the local service comes up after LRM, restart LRM (setting `local-model` will also probe again).

### What to fill in

JSON allows no comments and unknown fields are rejected, so the notes live here.

| Field | Fill in |
|---|---|
| `local.base_url` | The local service's OpenAI-compatible base URL, including `/v1`. Omit the whole `local` object if there is no local service. |
| `local.models` | Keys must be the exact IDs the local service's `GET /models` returns. Chat: `{kind, context, tokenizer}`; embedding: `{kind, context, dimensions, tokenizer}`. A chat model not listed here has no window and cannot be selected (local has no default in this example). |
| `cloud_providers[].provider_id` | Lowercase ID matching `^[a-z0-9][a-z0-9_-]{0,63}$`, unique, not `local`. It is what model settings store, so do not rename it once used. |
| `cloud_providers[].type` | `openai_compatible` (the address and model decide Chat Completions or Responses), `openai_chat`, `openai_responses` or `bedrock_converse`. |
| `cloud_providers[].base_url` | OpenAI-compatible base URL including `/v1`; no credentials, query or fragment. For MiniMax only the mainland endpoints (`api.minimaxi.com`, `api.minimax.chat`) were verified. |
| `cloud_providers[].display_name` | Optional label for the UI. |
| `cloud_providers[].models` | Per-model windows for models whose window you have verified; may be `{}`. |
| `cloud_providers[].default_chat_model` | Window used for chat models the provider serves but `models` does not list. Upstreams generally do not report windows, so the example uses `context: 196608` with a placeholder tokenizer; it is not a verified value. Omit it to make unlisted models unselectable. |

`context` is the full window in tokens. The router subtracts its output reserve and safety margin (9216 tokens) to get the usable window, so a chat model with `context` ≤ 9216 is never selectable.

### Keys in the file

Never put a key in the file. Add `"api_key_env": "<VARIABLE_NAME>"` to an upstream and set that variable; LRM reads it at startup and refuses to start if it is unset or empty.
