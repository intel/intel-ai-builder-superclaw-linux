# Agent-container plugin unit tests

These tests cover the OpenCode plugins the **agent-assets actually ships**
(`agent-assets/agent-config/pro/plugins/*.ts`). Each test folder starts with
the same number and plugin name as its source file.

The container plugins are the reduced "basic general agent" variants and expose
only a `default` export per plugin. Keep coverage here so it asserts exactly what
the current container ships.

## How to run

From the repository root:

```bash
pnpm install --frozen-lockfile        # once; provides @opencode-ai/plugin
bun test agent-assets/tests/plugins/            # all container plugin tests
bun test agent-assets/tests/plugins/20_superclaw_mcp_status/ # one plugin
```

The exact pass count changes when tests are added. A successful run exits with
code 0 and reports `0 fail`.

No Docker, container, port, or network is involved: each test constructs the
plugin with a fake `client` and drives its hooks directly.

## Writing a new plugin test

Use `harness.ts`:

- `loadPlugin(file, input)` — imports the container plugin's default export
  (handling both a bare `Plugin` function and a `{ server: Plugin }` module),
  then constructs it with a partial `PluginInput`. Each load gets a fresh module
  instance so environment variables and module-level state are isolated.
- `toolContext(overrides?)` — a minimal `ToolContext` for driving a registered
  tool's `execute()`.

Each suite imports the container's actual plugin file through `loadPlugin`.
Keep only assertions for behavior that the container plugin provides.

## Coverage status

| Plugin file | Test |
| --- | --- |
| `01_projects_delete_guard.ts` | `01_projects_delete_guard/` |
| `04_question_guidance.ts` | `04_question_guidance/` — appended bilingual question rules and JSON examples, original description and schema preservation, unrelated tools unchanged |
| `05_file_path_arg_rename.ts` | `05_file_path_arg_rename/` |
| `07_task_id_fresh_dispatch_strip.ts` | `07_task_id_fresh_dispatch_strip/` |
| `10_superclaw_tool_output_redactor.ts` | `10_superclaw_tool_output_redactor/` |
| `20_superclaw_mcp_status.ts` | `20_superclaw_mcp_status/` |
| `91_agent_context_header.ts` | `91_agent_context_header/` |
| `91_session_context_header.ts` | `91_session_context_header/` |
| `91_superclaw_step_horizon.ts` | `91_superclaw_step_horizon/` |
| `92_superclaw_lineage_budget.ts` | `92_superclaw_lineage_budget/` |
| `93_superclaw_repeat_command_guard.ts` | `93_superclaw_repeat_command_guard/` |
| `94_superclaw_web_citations.ts` | `94_superclaw_web_citations/` — source membership, successful fetches, marker-free replies, images, lineage and turn limits |
| `95_superclaw_image_display.ts` | `95_superclaw_image_display/` |
| `96_superclaw_workspace_artifacts.ts` | `96_superclaw_workspace_artifacts/` — changed, unchanged, hidden, linked and outside files, ignore files, dependency and cache directories, order, partial scans and limits, slow and failed scans |
| `97_superclaw_mcp_resource_links.ts` | `97_superclaw_mcp_resource_links/` — mapping of MCP resource links to external declarations, URI schemes, name and media type rules, audience, attribution to a server, rejected server names, the link limit, log events, and both artifact plugins on one result |
| `98_superclaw_connected_source_hint.ts` | `98_superclaw_connected_source_hint/` — missing workspace paths with a connected MCP server or workspace skill, `read` outside the workspace left to the reader, other readers outside it, nested and `skill/` layouts, `read` suggestions, failed status and log calls, no sources, existing files, other tools, order after every other `tool.execute.before` hook and budget counting of hinted misses |
