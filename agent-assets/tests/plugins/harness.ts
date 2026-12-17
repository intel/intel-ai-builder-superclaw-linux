// SPDX-License-Identifier: Apache-2.0
/**
 * Test harness for the agent-assets's own opencode plugins.
 *
 * These are the plugins the container actually ships
 * (agent-assets/agent-config/pro/plugins/*.ts), which are the reduced
 * "basic general agent" variants. Keep coverage here so it asserts what the
 * container ships.
 *
 * The container plugins expose only a `default` export (no named exports), so
 * loadPlugin() imports the default and tolerates both shapes opencode accepts:
 * a bare Plugin function, or a { server: Plugin } module.
 */
import type {
  Hooks,
  Plugin,
  PluginInput,
  PluginModule,
  ToolContext,
} from "@opencode-ai/plugin";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
let importId = 0;

/** Directory holding the plugins the container ships. */
export const PLUGINS_DIR = resolve(HERE, "../../agent-config/pro/plugins");

type PluginDefault = Plugin | PluginModule;

/**
 * Load a container plugin by file name and construct it with a (partial) input.
 *
 * `PluginInput.client` is the full opencode SDK client; tests only stub the few
 * methods a plugin touches, so the partial input is cast to PluginInput once
 * here, at the harness boundary, to keep individual tests free of casts.
 */
export async function loadPlugin(
  file: string,
  input: Partial<PluginInput>,
): Promise<Hooks> {
  const mod = (await import(`${resolve(PLUGINS_DIR, file)}?test=${++importId}`)) as {
    default: PluginDefault;
  };
  const def = mod.default;
  const plugin: Plugin = typeof def === "function" ? def : def.server;
  return plugin(input as PluginInput);
}

/**
 * A minimal ToolContext for driving a plugin tool's execute() directly.
 * Container tools under test read none of these fields; the cast documents that
 * the stub is deliberately partial.
 */
export function toolContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    sessionID: "test-session",
    messageID: "test-message",
    callID: "test-call",
    agent: "superclaw-default",
    abort: new AbortController().signal,
    metadata: async () => {},
    ...overrides,
  } as ToolContext;
}
