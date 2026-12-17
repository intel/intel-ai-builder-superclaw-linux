// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { LRM_ALIASES, LrmInstanceInternalModelInfoSchema } from "@superclaw/contracts";
import { nativeConfig } from "../adapter/opencode/driver/config";
import { checkModelConfig } from "../adapter/model-configuration";
import { modelConfiguration } from "./model-configuration";

function info(local = 32768, cloud = 196608, vision: Record<string, boolean | null> = {}) {
  return LrmInstanceInternalModelInfoSchema.parse({
    saved_revision: 0,
    contract_version: 1, effective_revision: 7, pending: false,
    aliases: LRM_ALIASES.map((alias) => {
      const context = alias === "cloud-model" ? cloud : alias === "local-model" ? local : Math.min(local, cloud);
      return { alias, status: "ready", model: { upstream_id: "local", model_id: "selected" },
        window: { upstream_id: "local", model_id: "selected", tokenizer: "unknown", context,
          output_reserve: 8192, safety: 1024, usable: context - 9216, max_output: Math.min(32768, context - 1024),
          source: "deployment" }, vision: vision[alias] ?? null,
          reasoning_effort: alias === "auto" ? null : "model_default" as const, reasoning_efforts: alias === "auto" ? null : ["model_default" as const] };
    }),
  });
}

test("LRM supplies distinct alias windows including the auto common budget, without fixed context guesses", () => {
  const config = modelConfiguration(info());
  expect(() => checkModelConfig(config)).not.toThrow();
  expect(config.models.map((model) => model.id)).toEqual([...LRM_ALIASES]);
  expect(config.models.find((model) => model.id === "local-model")).toMatchObject({ context: 32768, input: 23552, output: 31744 });
  expect(config.models.find((model) => model.id === "cloud-model")).toMatchObject({ context: 196608, input: 187392, output: 32768 });
  expect(config.models.find((model) => model.id === "auto")?.context).toBe(32768);
  expect(modelConfiguration(info(262144)).models.find((model) => model.id === "auto")?.context).toBe(196608);
});

test.each([32768, 65536, 262144])("LRM net windows override the native compaction reserve (%i local context)", (local) => {
  const metadata = info(local);
  const native = nativeConfig({ home: "/home/agent", workspace: "/workspace", userid: "test" },
    { compaction: { reserved: 20000, prune: false } },
    { providerID: "llmrouter", baseURL: "http://127.0.0.1:18322/v1", dataKey: "placeholder", identityHeaders: () => ({}) },
    modelConfiguration(metadata));
  expect(native).toMatchObject({
    compaction: { reserved: 0, prune: false },
    provider: { llmrouter: { models: Object.fromEntries(metadata.aliases.map((item) => {
      if (!item.window) throw new Error("The fixture must supply each alias window");
      return [item.alias, { limit: { context: item.window.context, input: item.window.usable,
        output: item.window.max_output } }];
    })) } },
  });
});

test("32K generation is independent of the 8K input reserve and auto uses the smaller window", () => {
  for (const [local, cloud] of [[65536, 196608], [196608, 65536], [16384, 196608]]) {
    const config = modelConfiguration(info(local, cloud));
    expect(() => checkModelConfig(config)).not.toThrow();
    const common = Math.min(local, cloud);
    expect(config.models.find((model) => model.id === "auto")).toMatchObject({
      context: common, input: common - 9216, output: Math.min(32768, common - 1024),
    });
    expect(config.models.find((model) => model.id === "cloud-model")?.output).toBe(32768);
  }
});

test("each alias declares the image input LRM reports, and one LRM could not determine keeps declaring it", () => {
  const config = modelConfiguration(info(32768, 196608, { "local-model": false, "cloud-model": true, auto: null }));
  expect(config.models.map((model) => [model.id, model.vision])).toEqual([["local-model", false], ["cloud-model", true], ["auto", true]]);
  const native = nativeConfig({ home: "/home/agent", workspace: "/workspace", userid: "test" }, {},
    { providerID: "llmrouter", baseURL: "http://127.0.0.1:18322/v1", dataKey: "placeholder", identityHeaders: () => ({}) }, config);
  expect(native).toMatchObject({ provider: { llmrouter: { models: {
    "local-model": { modalities: { input: ["text"], output: ["text"] } },
    "cloud-model": { modalities: { input: ["text", "image"], output: ["text"] } },
    auto: { modalities: { input: ["text", "image"], output: ["text"] } },
  } } } });
});

test("missing windows are never fabricated, and an unavailable auto never selects local implicitly", () => {
  const value = info();
  for (const item of value.aliases.filter((item) => item.alias !== "local-model")) {
    item.status = "model_not_configured"; item.model = null; item.window = null;
  }
  const config = modelConfiguration(value);
  expect(config.models.map((model) => model.id)).toEqual(["local-model"]);
  const native = nativeConfig({ home: "/home/agent", workspace: "/workspace", userid: "test" }, {},
    { providerID: "llmrouter", baseURL: "http://127.0.0.1:18322/v1", dataKey: "placeholder", identityHeaders: () => ({}) }, config);
  expect(native).not.toHaveProperty("model");
  expect(native).not.toHaveProperty("small_model");
});

test("the output limit is the LRM-reported max_output, not a Runtime derivation", () => {
  const value = info(16384);
  for (const alias of value.aliases) {
    if (!alias.window) throw new Error("Missing test window");
    alias.window.max_output = 1000;
  }
  const config = modelConfiguration(value);
  expect(() => checkModelConfig(config)).not.toThrow();
  expect(config.models.map((model) => model.output)).toEqual([1000, 1000, 1000]);
});

test("missing, duplicate, inconsistent and malformed alias metadata fails explicitly", () => {
  const duplicate = info(); duplicate.aliases.push(duplicate.aliases[0]!);
  expect(() => modelConfiguration(duplicate)).toThrow("exactly once");
  const missing = info(); missing.aliases.pop();
  expect(() => modelConfiguration(missing)).toThrow("exactly once");
  const invalid = info(); invalid.aliases[0]!.window = null;
  expect(() => modelConfiguration(invalid)).toThrow("ready alias");
  const wrong = info(); wrong.aliases[0]!.window!.model_id = "different";
  expect(() => modelConfiguration(wrong)).toThrow("inconsistent");
  const unusable = info(); unusable.aliases[0]!.window!.usable = 0;
  expect(() => modelConfiguration(unusable)).toThrow("inconsistent");
  const inconsistent = info(); inconsistent.aliases[0]!.window!.usable += 1;
  expect(() => modelConfiguration(inconsistent)).toThrow("inconsistent");
});
