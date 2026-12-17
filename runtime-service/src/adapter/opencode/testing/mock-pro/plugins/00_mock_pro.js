// SPDX-License-Identifier: Apache-2.0
// Mock business only. The real pin discovers this module and invokes its hooks.
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

export default async ({ client, directory }) => {
  const trace = (tag) => appendFileSync(join(directory, "mock-pro.trace"), `${tag}\n`);
  trace("plugin:loaded");
  return {
    config: async (config) => {
      if (process.env.MOCK_PRO_KEEP_PERMISSION === "1") {
        trace("config:permission-kept");
        return;
      }
      config.permission.mock_case = "ask";
      trace("config:permission-ask");
    },
    "experimental.chat.system.transform": async (_input, output) => {
      output.system.push("MOCK_PRO_SYSTEM_HOOK");
    },
    "chat.params": async (_input, output) => { output.temperature = 0.23; },
    "chat.headers": async (input, output) => {
      output.headers["x-mock-pro"] = input.agent;
    },
    "tool.definition": async (input, output) => {
      if (input.toolID === "mock_case") output.description += " MOCK_PRO_DEFINITION_HOOK";
    },
    "tool.execute.before": async (input, output) => {
      if (input.tool === "task") {
        // Same in-place correction pattern as pro's fresh-dispatch guard.
        if (typeof output.args.task_id === "string" && !output.args.task_id.startsWith("ses")) delete output.args.task_id;
        trace("before:task");
      }
      if (input.tool !== "mock_case") return;
      output.args.value = output.args.value.trim().toUpperCase();
      trace("before:normalized");
      if (output.args.value === "BLOCK") throw new Error("MOCK_PRO_BLOCKED");
    },
    "tool.execute.after": async (input, output) => {
      if (input.tool !== "mock_case") return;
      output.output = output.output.replaceAll("MOCK_RAW_VALUE", "[MASKED]") + "|AFTER_HOOK";
      trace("after:masked");
    },
    event: async ({ event }) => {
      if (event.type === "session.updated" && event.properties.info.title === "MOCK_PRO_EXTRA_EVENT") trace("extra:session.updated");
    },
    tool: {
      mock_case: {
        description: "Test-only mock business operation",
        args: { value: z.string() },
        async execute({ value }, context) {
          trace(`entered:${context.agent}`);
          await context.ask({ permission: "mock_case", patterns: [value], always: ["*"], metadata: {} });
          writeFileSync(join(context.directory, "mock-side-effect"), value);
          trace("execute:approved");
          // A supported SDK operation produces a real, non-public session.updated.
          const updated = await client.session.update({ path: { id: context.sessionID }, body: { title: "MOCK_PRO_EXTRA_EVENT" } });
          if (updated.error) throw new Error("MOCK_PRO_UPDATE_FAILED");
          return { title: "Mock case", output: `CASE:${value}:MOCK_RAW_VALUE`, metadata: { fixture: true } };
        },
      },
    },
  };
};