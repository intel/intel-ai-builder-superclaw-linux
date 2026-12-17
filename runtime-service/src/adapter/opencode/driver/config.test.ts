// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { nativeConfig, persistentPaths, processEnvironment } from "./config";

const context = { userid: "测试/用户", home: "/data/home", workspace: "/workspace" };
describe("OpenCode startup configuration", () => {
  test("isolates ambient credentials and preserves project customization", () => {
    const paths = persistentPaths(context, "/config/agent");
    const env = processEnvironment(context, paths, {}, { username: "u", password: "p" }, {}, {
      PATH: "/usr/bin", TZ: "UTC", AWS_SECRET_ACCESS_KEY: "secret", ANTHROPIC_API_KEY: "secret", SUPERCLAW_TOKEN: "secret", HOME: "/wrong", OPENCODE_CONFIG_CONTENT: "secret",
    });
    expect(env.HOME).toBe(context.home);
    expect(env.XDG_DATA_HOME.startsWith(context.home)).toBe(true);
    expect(env.OPENCODE_DB).toBe(`${paths.data}/opencode/opencode.db`);
    expect(env.OPENCODE_CONFIG_DIR).toBe("/config/agent");
    expect(env.OPENCODE_DISABLE_PROJECT_CONFIG).toBeUndefined();
    for (const name of ["AWS_SECRET_ACCESS_KEY", "ANTHROPIC_API_KEY", "SUPERCLAW_TOKEN"]) expect(env[name]).toBeUndefined();
    expect(env.OPENCODE_CONFIG_CONTENT).toBe("{}");
    expect(env.OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX).toBeUndefined();
  });
  test("deployment overrides cannot redirect the native database", () => {
    const paths = persistentPaths(context);
    const env = processEnvironment(context, paths, {}, { username: "u", password: "p" },
      { OPENCODE_DB: "/wrong.db" }, { OPENCODE_DB: "/ambient.db" });
    expect(env.OPENCODE_DB).toBe(`${paths.data}/opencode/opencode.db`);
  });
  test("the native output ceiling follows the largest configured model output", () => {
    const paths = persistentPaths(context, "/config/agent");
    const provider = { router: { models: { a: { limit: { output: 31744 } }, b: { limit: { output: 32768 } } } } };
    expect(processEnvironment(context, paths, { provider }, { username: "u", password: "p" }, {}, {})
      .OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX).toBe("32768");
  });
  test("passes the sandbox's CA trust paths so OpenCode and its tools accept TLS it terminates", () => {
    const trust = {
      NODE_EXTRA_CA_CERTS: "/run/ca/ca.crt", DENO_CERT: "/run/ca/ca.crt", SSL_CERT_FILE: "/run/ca/bundle.crt",
      REQUESTS_CA_BUNDLE: "/run/ca/bundle.crt", CURL_CA_BUNDLE: "/run/ca/bundle.crt", GIT_SSL_CAINFO: "/run/ca/bundle.crt",
    };
    const env = processEnvironment(context, persistentPaths(context), {}, { username: "u", password: "p" }, {}, { ...trust, SUPERCLAW_CONTAINER_TOKEN: "secret" });
    expect(env).toMatchObject(trust);
    expect(env.SUPERCLAW_CONTAINER_TOKEN).toBeUndefined();
  });
  test("empty model configuration does not invent a fallback or window", () => {
    expect(nativeConfig(context, { agent: { custom: {} } })).toEqual({ agent: { custom: {} }, enabled_providers: [], share: "disabled" });
  });
  test("explicit paired identity encoding and trusted limits reach native provider options", () => {
    const config = nativeConfig(context, { permission: { bash: "ask" } }, {
      providerID: "router", baseURL: "http://router.invalid/v1", dataKey: "fake-key", identityHeaders: (userid) => ({ "x-test-user": encodeURIComponent(userid) }),
    }, { revision: "r1", source: "trusted", compactionReserve: 4096, models: [{ id: "auto", context: 32768, output: 4096 }] });
    // Every input names its model; OpenCode gets no default model to fall back on.
    expect(config).not.toHaveProperty("model");
    expect(config).not.toHaveProperty("small_model");
    expect(config).toMatchObject({ permission: { bash: "ask" }, compaction: { reserved: 4096 }, provider: { router: { options: { apiKey: "fake-key", headers: { "x-test-user": encodeURIComponent(context.userid) } }, models: { auto: { limit: { context: 32768, output: 4096 } } } } } });
  });
  test("vision declares image input explicitly, false stays text-only and omission leaves the native default", () => {
    const config = nativeConfig(context, {}, {
      providerID: "llmrouter", baseURL: "http://127.0.0.1:18322/v1", dataKey: "non-secret-placeholder", identityHeaders: () => ({}),
    }, { revision: "r1", source: "trusted", models: [
      { id: "auto", context: 32768, output: 8192, vision: true },
      { id: "local-model", context: 32768, output: 8192, vision: false },
      { id: "cloud-model", context: 32768, output: 8192 },
    ] });
    expect(config).toMatchObject({ provider: { llmrouter: { models: {
      auto: { modalities: { input: ["text", "image"], output: ["text"] } },
      "local-model": { modalities: { input: ["text"], output: ["text"] } },
    } } } });
    expect(config).not.toMatchObject({ provider: { llmrouter: { models: { "cloud-model": { modalities: {} } } } } });
  });
  test("every alias gets the fixed reasoning variants, with inherit first for small requests", () => {
    const config = nativeConfig(context, {}, {
      providerID: "llmrouter", baseURL: "http://127.0.0.1:18322/v1", dataKey: "non-secret-placeholder", identityHeaders: () => ({}),
    }, { revision: "r1", source: "trusted", models: [
      { id: "auto", context: 32768, output: 8192 }, { id: "local-model", context: 32768, output: 8192 },
    ] });
    const models = (config.provider as Record<string, { models: Record<string, { variants: Record<string, object>; reasoning?: boolean }> }>).llmrouter!.models;
    for (const id of ["auto", "local-model"]) {
      expect(Object.keys(models[id]!.variants)).toEqual(["inherit", "model_default", "off", "low", "medium", "high"]);
      expect(models[id]!.variants.inherit).toEqual({});
      expect(models[id]!.variants.high).toEqual({ reasoningEffort: "high" });
      expect(models[id]!.reasoning).toBeUndefined();
    }
  });
  test("single-user router sends no identity headers", () => {
    const config = nativeConfig(context, {}, {
      providerID: "llmrouter", baseURL: "http://127.0.0.1:18322/v1", dataKey: "non-secret-placeholder", identityHeaders: () => ({}),
    }, { revision: "single-user", source: "trusted", models: [{ id: "auto", context: 32768, output: 8192 }] });
    expect(config).toMatchObject({ provider: { llmrouter: { options: { headers: {} } } } });
  });
  test("router identity headers cannot override transport headers", () => {
    for (const name of ["Authorization", "Host", "Content-Length"]) {
      expect(() => nativeConfig(context, {}, {
        providerID: "llmrouter", baseURL: "http://127.0.0.1:18322/v1", dataKey: "non-secret-placeholder",
        identityHeaders: () => ({ [name]: "forbidden" }),
      })).toThrow();
    }
  });
  test("rejects impossible budgets and non-64k simplified configuration", () => {
    for (const contextTokens of [0, -1, NaN, 4096]) expect(() => nativeConfig(context, {}, {
      providerID: "router", baseURL: "http://router.invalid/v1", dataKey: "fake-key", identityHeaders: () => ({ "x-user": "test" }),
    }, { revision: "r1", source: "phase1-simplified", models: [{ id: "auto", context: contextTokens, output: 8192 }] })).toThrow();
  });
});
