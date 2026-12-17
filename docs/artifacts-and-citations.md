<!-- SPDX-License-Identifier: Apache-2.0 -->
# Artifacts, file citations and reply sources

A tool can produce a file without the assistant mentioning it. A reply can cite an existing workspace file without changing it. Web sources are a third kind of record: they identify pages observed by tools in the turn. Clients choose each of these groups independently with `include`.

## From a tool call to an artifact

The [workspace change plugin](../agent-assets/agent-config/pro/plugins/96_superclaw_workspace_artifacts.ts) scans after a tool call and appends changed files to its result metadata. Hidden entries, symbolic links, dependency directories and project ignore rules limit the scan. A bounded scan can publish a partial list. A tool can also declare files directly in `metadata.artifacts`; the [resource link plugin](../agent-assets/agent-config/pro/plugins/97_superclaw_mcp_resource_links.ts) uses this path for MCP resource links.

The [Adapter](../runtime-service/src/adapter/opencode/protocol/references.ts) reads successful tool parts, including delegated calls, and associates declarations with their originating call. [Runtime](../runtime-service/src/runtime/references.ts) validates them before publication:

- A **workspace artifact** must resolve to a permitted regular file. Its ID is stable for that path within the thread. Updating the same path emits `artifact.updated`; downloading the file reads its current contents, not a versioned copy.
- An **external artifact** carries a service name (`source`) and opaque `external_file_id`. Runtime stores the declaration without contacting the service. A client with a resolver can offer an action; other clients can show the name and media type. Treat even a URL-shaped ID as opaque. An ID is persisted, so producers should use stable identifiers rather than signed URLs.
- `artifact.truncated` means the list is incomplete. A failed tool contributes no artifacts, but a failed turn can still contain files produced by earlier successful calls.

## Collection and replay limits

Workspace publications and external references have separate per-turn budgets, so filling one does not crowd out the other. File citations are bounded per reply text part and distinct source URLs per reply. Each optional stream group also has its own replay window: expiry in one group need not prevent another from resuming. The [limit table](../shared/contracts/src/instance-budgets.ts) gives the counts and units.

## Reading a reply

| Group | Live stream | Thread history |
|---|---|---|
| `artifacts` | Apply `artifact.available` and `artifact.updated`; retain truncation notices. | Read the page-level `turn_artifacts` list by `turn_id`. Several assistant messages can share one turn. The turn result also accepts `include=artifacts`. |
| `citations` | `citation.added` locates a file reference in a completed root reply text part. | The assistant item's offsets apply to its returned text, in UTF-16 code units, start inclusive and end exclusive. Use the supplied target rather than searching the text again. |
| `sources` | `sources.updated` replaces the source list for a reply message. | Show the snapshot once per message, even if its text spans several history items. These pages were observed by search or fetch; the list does not establish that they support a claim. |

Unselected groups are omitted. On a replay gap, use [turn stream recovery](../runtime-service/README.md#events-history-and-trace) and read missing references from history. Group artifacts once per turn; a `cited` workspace artifact can be shown ahead of other changed files. For call-level ownership, read the execution trace. See the [history schemas](../shared/contracts/src/runtime-api.ts), [registration tests](../runtime-service/src/runtime/references.test.ts) and [persistence tests](../runtime-service/src/runtime/reference-store.test.ts).
