<!-- SPDX-License-Identifier: Apache-2.0 -->
# Reduced pro: mock only the business logic, not the loading chain

This directory is a test fixture, **not a replacement for the production pro, and it does not contain the original production plugins**. It mimics the configuration shape of the product pro and several kinds of extension behavior, verifying that they still connect to the Adapter after passing through real OpenCode; it does not fill in business logic such as mail, research, search, scheduler, MCP or a real router.

The loading path is: `OpenCodeAdapter(profile)` → `materializePro()` → `OPENCODE_CONFIG_DIR` → the pin automatically scans `plugins/` / `tools/` and reads the agents and prompts. The tests import no plugins by hand and do not substitute a native HTTP stand-in for OpenCode.

| File | Real shape it mimics |
|---|---|
| `profile.json`, `package.json` | A valid pro descriptor without a sidecar; pre-installed dependency declarations |
| `opencode.jsonc`, `prompts/*.txt` | File-referenced main / sub agent prompts, default agent, permission configuration |
| `plugins/00_mock_pro.js` | Local plugin discovery; configuration, system prompt, model parameters / headers, tool definitions, before / after and event observation hooks; plugin-registered tools |
| `tools/mock_status.js` | An extension tool discovered as a separate file, using the Zod the scaffold provides |

The business logic only normalizes input, writes a fixed test file and returns a fixed marker; the after hook replaces the mock raw value with `[MASKED]`. `[MASKED]` only proves that the hook took effect and is not the production credential redaction implementation.

For dependencies, [`mock-pro.ts`](../mock-pro.ts) reuses the Zod 4.1.8 already installed in the repository with a matching version and generates a one-off test scaffold / lock description. It is not a release dependency build output, downloads no packages and does not require the `@opencode-ai/plugin` runtime helper: the plugin registers Zod tools in the object shape the pin supports.

## Assertions and evidence

The four real pin tests in [`real-pro.test.ts`](../../real-pro.test.ts) cover:

1. **Loading and effect**: the file prompt, system hook, parameters / headers and tool definition markers appear in the actual model request; the plugin tool and the file tool actually run, and the Adapter tool events / history contain the after result and not the mock raw value.
2. **Permission comparison**: the same tool calls `context.ask()` in both cases; with the original configuration `allow` there are zero approvals, and only after the config hook changes it to `ask` is an approval produced. `MOCK_PRO_KEEP_PERMISSION=1` is injected explicitly only by the test constructor to keep the original rule, so users need not configure an environment variable.
3. **Failure paths**: neither a rejected approval nor a throwing before hook may write the business file. By default the pin stops the loop after a rejection, with no complete final text, and the Adapter returns `failed / incomplete_reply`; an ordinary before hook error blocks the tool and lets the model handle the error and continue. The tests keep this difference and do not change the production configuration to work around it.
4. **Sub agent**: the task's before hook corrects an invalid task ID, and the real sub agent uses the file prompt; the sub-agent's tool / approval / text events belong to the sub agent and do not mix into the root reply.

An extra native event is produced as a real `session.updated` through `client.session.update()` of the plugin SDK, and the plugin event hook records the observation evidence; it is not passed through as a new public Adapter event. **This is not an arbitrary custom event publishing interface**. Ignoring SSE of unknown types is verified separately in the HTTP stand-in of `adapter.test.ts` and is not counted as real pin plugin evidence.

The pin has no call site that actually triggers the plugin `permission.ask` hook; this fixture verifies the config hook's change to the native rules and the chain tool `context.ask()` → native approval → Adapter reply. It does not claim to cover all hooks, ordering conflicts between plugins, npm plugin installation, the complete pro, background tasks or real business dependencies.

## Running and reverting

From the repository root, point `SUPERCLAW_OPENCODE_BIN` at the binary matching `agent-assets/PIN`, then run `pnpm --filter @superclaw/runtime-service test:adapter:pin` (14 real tests), or `test:adapter` to verify the current component and the real group together. Without a binary the real group is skipped, which does not count as passing evidence.

Both the model and the business logic are deterministic mocks with no real secrets.

The batch that first added this fixture only added the test fixture, helper, tests and notes, without changing the production Adapter, the original pro or the fork; later Adapter fixes are in separate commits. All business side effects stay in a one-off test workspace. Reverting the fixture commits involves no user data recovery or database migration.
