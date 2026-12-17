<!-- SPDX-License-Identifier: Apache-2.0 -->
# A2UI tool snapshots

A display tool returns two representations: a readable `output` summary for the model and a complete `metadata.a2ui` surface for the client. A client that cannot render the surface can still show the summary. Reading only the turn's final reply misses both parts of the tool result.

## From a tool call to the screen

1. The [`pro` display plugins](../agent-assets/README.md#display-tools) build card and carousel snapshots from validated arguments. OpenCode stores the metadata on the native tool part. The summary, rather than the serialized component tree, enters the model's tool context.
2. The [Adapter](../runtime-service/src/adapter/opencode/protocol/a2ui.ts) checks the snapshot against the [shared A2UI contract](../shared/contracts/src/a2ui.ts). An invalid tree or a non-string `Image.url` drops the snapshot; the summary and the rest of the conversation remain readable. `Image.url` is otherwise opaque: the client validates and resolves it before rendering.
3. Runtime exposes the same snapshot with `tool.finished`, the tool item in thread history and the tool item in the execution trace. It does not keep a separate UI database. After a lost stream, read the retained tool item; deduplicate live and recovered copies by `surfaceId`. A trimmed tool item can no longer restore its display.

## Images

`Image.url` and Form `preview` values are opaque strings without server-side format or scheme checks. The display tools convert an existing ordinary workspace file path without symbolic links to `workspace:<relative path>`; every other source is preserved unchanged, without source-provenance checks or copying files outside the workspace.

The client validates and resolves images before rendering. A valid `workspace:` reference uses the workspace Files API; an approved HTTP(S) URL without embedded credentials is loaded by the client; a bare media UUID needs an application-provided resolver. Without a resolver the demo shows alt text and makes no UUID request. Unrecognized values and unreachable URLs also fall back to alt text. Do not assign arbitrary strings directly to a browser image source. Clients control which remote hosts their renderer or image proxy loads.

## Forms and actions

`Form` carries an initial snapshot, field definitions and declared actions. Edits are local to the client. A `local` action runs only if the client recognizes it; a `new_turn` action needs an explicit user click and submits only the declared field values in a new turn on the same thread. Rendering or reopening a surface does not submit it. Runtime has no generic form action endpoint. The receiving tool must check the action, session, resource ownership and values before performing a business operation.

For example, if the user clicks `apply` on surface `review` and the action declares only `title`, send `POST /v1/workspaces/default/turns` with a new `Idempotency-Key`, the originating `thread_id` and a ready model alias. Serialize the action as JSON **inside the text item**:

```json
{
  "thread_id": "<originating thread ID>",
  "model": "local-model",
  "input": [{"type": "text", "text": "{\"kind\":\"a2ui_form_action\",\"surface_id\":\"review\",\"action_id\":\"apply\",\"values\":{\"title\":\"Highlights\"}}"}]
}
```

The [action schema and validator](../shared/contracts/src/a2ui.ts) define the envelope and check the submitted keys and values against the form. The [contract tests](../shared/contracts/src/a2ui-form.test.ts) cover invalid forms. The [demo renderer](../examples/runtime-demo/runtime-ui.html) and its [rendering tests](../examples/runtime-demo/runtime-ui-a2ui.test.ts) show how to render snapshots, deduplicate surfaces and fall back to text.
