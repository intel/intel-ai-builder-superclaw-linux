# LLMRouter Manager

LLMRouter Manager (LRM) connects one agent instance to its model services. OpenCode sends Chat Completions requests to three stable model names: `local-model`, `cloud-model` and `auto`. LRM resolves the name, checks that the request fits, and forwards it using the selected provider's protocol. Runtime exposes model settings and upstream management through its authenticated HTTP API.

## Single-user instance

The entry point is `python -m llmrouter_manager` (or `llmrouter-manager-instance` after installation). It binds **only `127.0.0.1`**, accepts `--data-root` and `--port`, and has no `--host` option. Its data and management APIs do **not** require a userid, data key, `LRM_API_KEY`, or an identity header. In the instance image, the Runtime entry starts and monitors this entry point on loopback: Runtime checks the service token and forwards the management API under `/v1/lrm/*`, and OpenCode calls LRM over loopback without a token or identity header (it still sends a **non-secret placeholder** API key, which LRM does not check). The commands below run LRM alone for development/testing, not a publicly accessible, authenticated deployment. Do not publish or port-forward its unauthenticated loopback API to untrusted callers.

### Run LRM on its own

For a local run, the URL and key variables below define an upstream at startup. Environment keys stay in process memory. To manage upstreams and credentials without restarting, use the management API.

API-written keys are AES-256-GCM encrypted in `lrm.sqlite3`, with provider changes in the same transaction.
Supply an external owner-only master-key file through `LRM_SECRET_KEY_FILE`, outside home/workspace and
the LRM data directory. The container deployment prepares this file and mounts it read-only. Keep the original
master key across rebuilds and back it up separately. No master key means API writes are refused;
unreadable ciphertext gives `key_status=unavailable` and `credentials_unavailable`, never anonymous fallback.
Keep a backup of persistent data before a version upgrade.

In a source-repository checkout, prepare the routing weights with `git lfs pull --include='llm-router/llmrouter_manager/src/llmrouter_manager/data/*.pkl'` and `git lfs fsck`. A source snapshot includes these weights as ordinary files; do not run Git LFS in the snapshot.

From the repository root on native Linux with Python 3.11+ and `uv`:

```bash
uv sync --project llm-router/llmrouter_manager --locked --no-dev

# Keep persistent data, including any API-written upstream keys, outside the repository.
export LRM_INSTANCE_DATA_ROOT="${XDG_STATE_HOME:-$HOME/.local/state}/superclaw/lrm-instance"
install -d -m 700 "$LRM_INSTANCE_DATA_ROOT"

# Replace with an actual OpenAI-compatible upstream URL (including /v1).
export LRM_CLOUD_BASE_URL='https://models.example.com/v1'
# If the upstream requires a key, supply LRM_CLOUD_API_KEY privately in the
# LRM process environment; leave it unset for a keyless upstream.
llm-router/.venv/bin/python -m llmrouter_manager \
  --data-root "$LRM_INSTANCE_DATA_ROOT" --port 18321
```

This example defines one cloud provider with ID `cloud`. `LRM_LOCAL_BASE_URL` and optional `LRM_LOCAL_API_KEY` similarly define a local service for `local-model` and KaLM embedding. Keys in these variables authenticate **LRM to upstreams**, not callers to LRM; they are read at startup, so changing them requires restarting LRM. For multiple cloud providers or verified per-model context windows, use `--deployment-config <file>` instead of the `LRM_*_BASE_URL` / `LRM_*_API_KEY` variables. The instance image does not pass a deployment configuration file; these variables can preset one local and one cloud service; the management API can define others. See the [single-user deployment configuration guide](dev/deployment-config/README.md) and its [development example](dev/deployment-config/example.json). Do not put keys in the JSON file. Without either source, LRM starts healthy but has no upstreams. The environment-variable source uses an **unverified development default window**; provide verified model windows in a deployment configuration before relying on context handling.

In another terminal, with the process running:

```bash
curl -fsS http://127.0.0.1:18321/llm-router/v1/health
curl -fsS http://127.0.0.1:18321/llm-router/v1/cloud/providers
curl -fsS http://127.0.0.1:18321/llm-router/v1/cloud/providers/cloud/models

# Replace this ID with a selectable chat model returned by the models endpoint.
MODEL_ID='<available-chat-model-id>'
curl -fsS -X PATCH http://127.0.0.1:18321/llm-router/v1/model-settings \
  -H 'Content-Type: application/json' \
  -d "{\"cloud\":{\"provider_id\":\"cloud\",\"model_id\":\"$MODEL_ID\"}}"
# Standalone mode has no Runtime to apply saved settings when idle.
curl -fsS -X POST http://127.0.0.1:18321/llm-router/v1/model-settings/apply
curl -fsS http://127.0.0.1:18321/llm-router/v1/model-info
curl -fsS http://127.0.0.1:18321/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"cloud-model","messages":[{"role":"user","content":"Hi"}]}'
```

`PATCH` probes before saving; `/v1/chat/completions` uses the new model only after `apply`. Health does not
prove model readiness. `auto` needs both models and a working KaLM/artefact path. API-written keys are
encrypted as described above; same-UID agents can still access both master key and ciphertext.

## Development and tests

From `llm-router/`, run `uv sync --all-packages --locked` and `uv run --package llmrouter-manager pytest llmrouter_manager/tests`. The [test guide](tests/README.md) lists the routing, storage and HTTP suites. [`api/`](src/llmrouter_manager/api/) owns the routes; [`routing/`](src/llmrouter_manager/routing/) selects models, [`chat/`](src/llmrouter_manager/chat/) enforces request budgets, and [`upstreams/`](src/llmrouter_manager/upstreams/) owns connections and wire protocols. The management and metadata schemas live in [shared contracts](../../shared/contracts/src/lrm-instance.ts).

## Upstreams and credentials

`local` identifies one upstream that can serve both chat and KaLM embeddings. A cloud selection identifies a provider and a model within its catalog. LRM speaks OpenAI-compatible Chat Completions directly; supported Responses and Amazon Bedrock Converse models use protocol conversion so the agent still receives Chat Completions. Bedrock (`https://bedrock-runtime.{region}.amazonaws.com`) uses Bearer authentication (never falling back to ambient AWS credentials) and its regional control plane for the catalog, merging active `/inference-profiles` with text-output on-demand active `/foundation-models`. Outbound TLS uses the deployment's trust store, including `SSL_CERT_FILE` / `SSL_CERT_DIR` (load failure refuses startup), and honors standard proxy variables (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`).

Preset cloud providers are read-only through the API; a preset upstream with the same ID shadows a user-defined one without exposing the user key. Published built-in catalog IDs are never renamed or reused. For a built-in ID, supplying `type` or `base_url` returns `409 catalog_provider_reserved`.

For a custom cloud provider, `PUT` requires `base_url`; `type` is optional. On creation, omitting `type` selects `bedrock_converse` for a Bedrock runtime URL and `openai_compatible` otherwise. On update, omitting `type` preserves the configured protocol when it matches the URL's family (Bedrock or OpenAI-style); otherwise LRM infers the type from the new URL. Other omitted settings reset to their defaults; an omitted `api_key` is kept only when the address is unchanged.

A local override can shadow the preset local service: its address and credentials belong together, so it never inherits the preset's key; because `credentials` keeps one row per `upstream_id`, restoring the preset after an override requires re-entering an API-managed key for the preset (environment keys are unaffected). Local and cloud may share a `base_url` with independent keys, catalogs and usage records. Deleting an upstream removes its stored key without clearing model settings (`upstream_not_configured` / `424 provider_not_configured`, with no automatic fallback).

When an API-managed upstream has a stored key, changing its address requires an explicit key decision so the old credential cannot be sent to a different host. Views expose only `key_status`: `not_configured`, `configured`, `managed_by_deployment` or `unavailable`. An environment-managed key cannot be changed through the API.

### Credential encryption

API-written keys are encrypted in the `credentials` table of `lrm.sqlite3` with AES-256-GCM using a fresh random 96-bit nonce per write. Each record uses `format = 1`, stores `key_id` (first 16 hex characters of the master key's SHA-256) and binds metadata as a deterministic JSON-array AAD: `["superclaw-lrm-credential", 1, owner, upstream_id, managed_by, protocol, base_url_digest]` (where `base_url_digest` is the SHA-256 of the full `base_url`), preventing ciphertext reuse across upstreams, URLs or protocols. Neither plaintext keys nor the master key are written to SQLite.

`LRM_SECRET_KEY_FILE` must contain the base64 encoding of 32 random bytes, be readable only by the owner, and reside outside the LRM data directory (an unreadable, malformed or misplaced explicit file refuses startup). LRM reads the key file once at startup, creates `lrm/` with mode `0700` and `lrm.sqlite3` with mode `0600`. Without a master key, LRM never generates a fallback key or degrades to plaintext: keyless and deployment-key upstreams keep working, API key writes return `424 credentials_unavailable`, and existing ciphertext stays intact as `unavailable`. Decryption failures do not block startup; re-setting replaces only the target upstream's record, leaving other records untouched and preserving the prior record on failure.

### Protocol probing and wire translation

[`upstreams/shapes.py`](src/llmrouter_manager/upstreams/shapes.py) probes the cloud model when it is saved and caches the result in memory by `(upstream_id, type, base_url, model_id)`. Providers that share an address and model have separate entries. After a restart, the first chat request for that entry probes before inference; concurrent requests for the same entry share a successful probe.

For `openai_compatible`, LRM sends a minimal tool with a Chat Completions probe using `max_tokens`. On `400` or `422`, it tries `max_completion_tokens`; if both forms are rejected, it probes Responses. A successful Chat probe is followed by a streaming check: if `stream_options` is rejected, LRM omits it and streaming usage accounting is unavailable. An explicit `openai_chat` type disables the Responses fallback; `openai_responses` and `bedrock_converse` probe their configured protocols directly. Other failures, such as `429` or a timeout, stop the probe.

[`upstreams/litellm_wire.py`](src/llmrouter_manager/upstreams/litellm_wire.py) selects protocols explicitly rather than inferring from model names, disables LiteLLM retries, applies `LRM_UPSTREAM_CONNECT_TIMEOUT_S` as the connect timeout, disables network cost-map fetches (`LITELLM_LOCAL_MODEL_COST_MAP`), preserves `tools`/`tool_choice` on whitelisted fields, passes output limits as `max_tokens` for translator mapping, declares native streaming for Responses, and sends plain-text tool results and assistant history as strings for Responses compatibility.

## Saving and applying settings

```mermaid
sequenceDiagram
    participant C as Client
    participant R as Runtime
    participant L as LRM
    participant U as Upstream
    C->>R: PATCH /v1/lrm/model-settings
    R->>L: Forward patch with deadline
    L->>U: Probe selected model and capabilities
    alt Required probe fails or deadline expires before save
        L-->>R: Error, saved settings unchanged
    else Validation succeeds
        L->>L: Commit saved settings
        L-->>R: Settings view
        R->>L: Apply when idle
        L-->>R: Effective model metadata
        R->>R: Update Adapter configuration if needed
    end
```

Settings updates are serialized in arrival order and honor `x-lrm-deadline-ms` across queue wait and all probes; LRM rechecks the deadline immediately before committing so a timed-out update (`504 model_probe_timeout`) never commits late. Concurrent `GET .../models` reads under the same configuration snapshot coalesce in flight with no post-completion cache (duplicate model IDs are deduplicated), while pre-write probes never coalesce.

Saving a model selection probes chat compatibility (`max_tokens: 256` on Responses/Converse probes so reasoning tokens do not exhaust the response), image input (`max_tokens: 1` with a 64×64 PNG data URL; `choices` → supported, known unsupported-image phrases → unsupported, anything else → unknown, logged via `model.vision_detected`) and [reasoning effort probes](../../docs/reasoning-effort.md). A balance-only change does not probe a model. Each chat request takes the effective revision and upstream connections at admission: it cannot switch models or keys halfway through a stream. On startup the saved settings become effective. `model-info` describes configuration; health and a configured alias do not guarantee that the upstream is reachable. All management endpoints reject unexpected query parameters (`400 invalid_request`).

## Following a model request

```mermaid
sequenceDiagram
    participant O as OpenCode
    participant L as LRM
    participant E as Local embedding service
    participant U as Selected chat service
    O->>L: POST /v1/chat/completions with alias and messages
    L->>L: Resolve alias against effective settings
    opt auto with balance strictly between 0 and 1
        L->>E: Embed the routing query with KaLM
        E-->>L: Query vector
        L->>L: Score local and cloud candidates
    end
    L->>L: Check context and set output allowance
    alt Session needs compaction
        L-->>O: context_length_exceeded
    else Request admitted
        L->>U: Send physical model ID and upstream credential
        U-->>L: Completion or stream
        L-->>O: Chat completion or SSE with routing headers
    end
```

[`api/dataplane.py`](src/llmrouter_manager/api/dataplane.py) is the entry point for tracing a request. Only whitelisted Chat Completions fields are forwarded; `max_tokens` and `max_completion_tokens` are mutually exclusive and validated before routing. [`chat/tool_schema.py`](src/llmrouter_manager/chat/tool_schema.py) inlines local `$ref`s (`#/...`, typically into `$defs`) in each tool's `parameters` and drops the root `$defs`/`definitions`, for every route and before token counting: some providers convert a model's XML-style tool calls back to JSON by reading the schema without following `$ref`, so arrays behind a reference came back as `{"item": …}` objects or objects as JSON strings. Only schema positions are rewritten; `const`, `enum`, `default` and `examples` values stay verbatim. The schema is forwarded unchanged (`tool_schema.inline_skipped` at DEBUG) when a reference is recursive, non-local, unresolvable or under an unknown keyword, when a validation keyword beside a reference conflicts with the definition's (an annotation such as `description` beside it replaces the definition's), or when the serialized result would exceed four times the original. Explicit aliases never invoke the scorer. `auto` needs both model selections and a successful KaLM probe, including at the endpoints of the balance range. A balance of 0 selects local, 1 selects cloud; intermediate values strip any leading `[Sent on <date>]` prefix from the last non-system message, keep the trailing 512 characters when longer, embed with KaLM (requiring one 896-dimensional finite vector) and pass it through PCA and the latent-factor scorer without mutating shared weights.

KaLM is probed at startup, on non-empty local saves and on local upstream/key changes (cached in memory only; in-flight `auto` requests wait for it). KaLM probe status does not alter `auto` readiness or window in `model-info`; a failed probe returns `424 auto_route_unavailable` (a 4xx code so OpenCode does not retry) without affecting explicit aliases. Response headers (`x-lrm-physical-model` URL-encoded, `x-lrm-context-window`, `x-lrm-config-revision`, `x-lrm-routed-alias`, `x-lrm-prompt-tokens`) identify the effective revision and physical model used. The routing headers are diagnostic, declared as `LRM_ROUTING_HEADERS` in `shared/contracts/src/lrm-instance.ts`; the request headers that correlate a call with its session, agent, message and turn are declared there as `LRM_CORRELATION_HEADERS`.

See [`scorer.py`](src/llmrouter_manager/routing/scorer.py) for accepted artefacts and verification: both `.pkl` files are read into memory, verified by exact byte size and SHA-256, and deserialized from those checked bytes without reopening the path (verification failure is sticky until restart). When updating the official models, update the pinned file sizes and SHA-256 digests to match the reviewed asset bytes in the same change.

### Local model slots

[`upstreams/local_slots.py`](src/llmrouter_manager/upstreams/local_slots.py) bounds how many chat requests the local model service takes at once (`LRM_LOCAL_MAX_CONCURRENCY`, default 1). A request that resolves to local, from `local-model` or `auto`, takes a slot after routing and the context policy and before the upstream call; a stream keeps it until it ends, fails or is abandoned. The wait is not part of the first-token timeout. Cloud upstreams, KaLM embeddings, model probes and catalog reads take no slot.

- **Queue key and ticket**: a request carrying `superclaw-session` and `x-opencode-message-id` is keyed by (session, message, `superclaw-agent`). A keyed request gets a ticket with its arrival order on first arrival, and a native retry with the same key reuses it; a ticket ends when its request takes a slot, is refused with 424, or 30 seconds after its request left without returning. A free slot goes to the present request with the earliest queue order.
- **Turn order**: a turn that has started on the local model keeps its order for its later calls, including those of delegated agents, identified by `x-opencode-turn-id` (or the queue key when absent; a malformed value is `400 invalid_request`). The turn record holds no slot and is dropped 600 seconds after the turn's first call arrived, or 120 seconds after its last call ended with none waiting.
- **Refusals**: one wait lasts at most `LRM_LOCAL_QUEUE_WAIT_TIMEOUT_S` (180) and ends at the latest `LRM_LOCAL_QUEUE_TOTAL_WAIT_TIMEOUT_S` (900, and at most five times the wait per attempt) after the ticket's arrival. A keyed request whose wait ends earlier gets `503 local_model_busy` with `Retry-After: 1`, so the native session retries in the ticket's place; when the total wait is spent, or a request without a key has waited once, it gets `424 local_model_busy`, which the native session does not retry. Invalid values fail start. A refused or cancelled request is never sent upstream and is recorded as `not_sent`; a client that closes the connection while waiting is logged as `local.queue_client_left`. Every retry runs routing again, so an `auto` retry may route to cloud.
- **Queue view**: the internal `GET /llm-router/v1/local-queue` returns `limit`, `in_flight` and one `waiting` entry per keyed ticket in queue order (`ticket_id`, `session_id`, `message_id`, `agent`, `position`, `waited_ms`, `away`). It is not forwarded under `/v1/lrm/*`; Runtime reads it while turns run to report each call's place and wait as `model.queue` turn events and in the trace.

Tickets and turn records are held in process memory only.

## Context window and streaming

LRM computes net input space as `usable = context - output_reserve - safety` (`output_reserve = 8192`, `safety = 1024`) and `max_output = min(32768, context - safety)`. Development defaults when no window is declared are `65536` (local) and `1048576` (cloud); `default_context` must be a positive integer (`<= MAX_SAFE_INTEGER`). Token counting maps known OpenAI encodings (`cl100k_base`, `o200k_base`, `p50k_base`, `r50k_base`, `mock-bytes`) and falls back to the bundled Qwen-family tokenizer; `x-opencode-next-request-estimate` is accepted only above a `serialized_chars / 6` plausibility floor and is ignored when images or audio are present. `x-lrm-prompt-tokens` reports the resulting count, the larger of the tokenizer count and an accepted estimate. For `local-model` agent turns, the bundled OpenCode takes this count as the request's size: it sets the Read budget for tool calls in that response, so a large read is refused before it overflows the window. A count above the sent estimate also anchors the next request's estimate; a count at or below it may be the estimate echoed back, except with image or audio input, where LRM ignores the estimate.

[`chat/image_tokens.py`](src/llmrouter_manager/chat/image_tokens.py) counts PNG/JPEG/GIF/WebP dimensions as `ceil(width / 32) * ceil(height / 32) + 3` (`4096` for unreadable or remote URLs; `2048` for audio). When a request exceeds `usable`, earlier-turn images are replaced oldest-first with a placeholder while preserving `[Image: <path>]` markers (`context.images_trimmed`); if the current turn's user message, system prompt and tools still exceed `usable`, LRM returns `400 context_compaction_exhausted` directly without triggering compaction (`context.images_exceed_window`).

`auto` advertises the smaller configured input window to OpenCode, while [context policy](src/llmrouter_manager/chat/context_policy.py) evaluates each request against the selected model. A session gets at most two compaction signals (refunded when a normal request fits again, not refunded for `superclaw-agent: compaction`, reset on model or `usable` change) plus a separate two-attempt budget for after-the-fact upstream overlength. An oversized local `auto` request can escalate to cloud, including when a fresh read grows by at least `10K` tokens. An explicit local request stays local.

LRM caps output for every admitted request, including direct API calls, at `min(req_limit, 32768, context - safety - prompt_tokens)`. If the remaining output space is `<= 1`, LRM returns `context_compaction_exhausted`. The instance sets `OPENCODE_LRM_OUTPUT_BUDGET=1` in OpenCode so it skips its own estimate-based cap for the three LRM aliases and leaves the final calculation to LRM.

For streaming calls, LRM buffers until SSE event boundaries, replaces upstream in-stream error frames (`upstream.stream_error_replaced`) with contract-safe error payloads, and uses the [progress guard](src/llmrouter_manager/chat/stream_progress.py) to renew `LRM_UPSTREAM_STREAM_IDLE_TIMEOUT_S` only on non-blank content, reasoning, refusal or tool-argument deltas (excluding heartbeats, empty/usage-only frames and downstream backpressure). On local non-streaming responses with a tool catalog, [`chat/tool_repair.py`](src/llmrouter_manager/chat/tool_repair.py) repairs malformed JSON/integer tool arguments without retrying (skipping `finish_reason=length`).

LRM owns safe error `message` strings for all data-plane errors (never concatenating raw exception text): connect timeouts return `502 upstream_unavailable` so pre-send failures remain retryable, while unsupported-image upstream errors on requests with images map to `400 upstream_rejected` (`chat.image_input_unsupported`) to stop retries. Timeout environment variables default to: `LRM_UPSTREAM_CONNECT_TIMEOUT_S=10`, `LRM_UPSTREAM_FIRST_TOKEN_TIMEOUT_S=300`, `LRM_UPSTREAM_STREAM_IDLE_TIMEOUT_S=120`, `LRM_MODEL_PROBE_TIMEOUT_S=30`, `LRM_MODEL_CATALOG_TIMEOUT_S=15`; the local queue variables are in [Local model slots](#local-model-slots). Setting legacy `LRM_EDGE_BASE_URL` or `LRM_EDGE_API_KEY` refuses startup.

## Persistent state

[`storage/store.py`](src/llmrouter_manager/storage/store.py) owns `lrm.sqlite3`: upstream definitions written through the API, encrypted credentials, model selections and probed capabilities. It opens formats 5 through 8. The 5→6 step updates cloud `default_context` `196608` to `1048576`, 6→7 adds vision status, and 7→8 adds `local_reasoning_effort`, `cloud_reasoning_effort` (`DEFAULT 'model_default'`) and nullable JSON `local_reasoning_support` / `cloud_reasoning_support`. Existing model selections without probe results remain usable and acquire those results on a new save. Migration runs inside a single `BEGIN IMMEDIATE` transaction without `executescript()`, logs `migration.started` / `step_finished` / `finished` / `failed`, and completes before credential checks or `apply()`. An unsupported or newer format (`unsupported_format`, `data_newer_than_image`, `migration_failed`) stops startup without clearing the database. Back up the data while stopped and keep the matching master key separately.

[`storage/usage_store.py`](src/llmrouter_manager/storage/usage_store.py) opens `usage.sqlite3` separately (`usage_events`, `user_usage`, `platform_usage`, plus legacy `orphan_requests` deduplication). It accounts for reported usage idempotently by `request_id` and `provider_id = upstream_id`, without storing messages or providing a query API. Open/corruption/schema mismatch disables accounting (`usage_ledger.disabled`) without disabling inference, whereas a write lock logs `usage.record_failed` and keeps the ledger active. On `SIGTERM`/`SIGINT`, LRM returns `503 service_stopping` to new requests, cancels in-flight and KaLM work with a 5-second wind-down cap, flushes usage and closes storage. `--parent-pid` arms `PR_SET_PDEATHSIG(SIGKILL)` on Linux.

## Linux single-file build

`scripts/build_linux_instance_binary.sh` packages the `python -m llmrouter_manager` entry with PyInstaller, as a single-file
Release artefact or, for the image, a pre-unpacked directory. Build and verification steps are in
[scripts/README.md](scripts/README.md).
