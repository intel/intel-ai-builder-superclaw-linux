import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  contextWindow,
  ContextWindowSchema,
  CONTEXT_WINDOW_ERRORS,
  ContextWindowErrorBodySchema,
  LRM_RESPONSE_HEADERS,
  LrmResponseHeadersSchema,
  RUNTIME_REQUEST_HEADERS,
  RuntimeRequestHeadersSchema,
  type ContextWindow,
} from "./context-window.js";

const GEN_PYTHON = join(dirname(fileURLToPath(import.meta.url)), "..", "generated", "python", "contracts");

const FIELDS: Omit<ContextWindow, "usable"> = {
  alias: "local-model",
  physical_model: "qwen3.6-35b-a3b",
  tokenizer: "llama.cpp:local-35b",
  context: 100_000,
  output_reserve: 8_192,
  safety: 1_024,
  slots: { parallel: 1, kv_unified: false },
  source: "probe",
  version: 1,
};

describe("ContextWindow", () => {
  it("usable is derived: context − output_reserve − safety", () => {
    expect(contextWindow(FIELDS).usable).toBe(90_784);
    expect(contextWindow({ ...FIELDS, output_reserve: 0, safety: 0 }).usable).toBe(100_000);
  });

  it("a usable that differs from the derivation is refused", () => {
    const window = contextWindow(FIELDS);
    expect(ContextWindowSchema.safeParse(window).success).toBe(true);
    expect(ContextWindowSchema.safeParse({ ...window, usable: window.usable + 1 }).success).toBe(false);
  });

  it("constructing a window without a source fails", () => {
    const { source: _source, ...noSource } = FIELDS;
    expect(() => contextWindow(noSource as Omit<ContextWindow, "usable">)).toThrow();
    expect(() => contextWindow({ ...FIELDS, source: "default" as ContextWindow["source"] })).toThrow();
  });

  it("a window with nothing usable is refused", () => {
    expect(() => contextWindow({ ...FIELDS, output_reserve: 99_000, safety: 1_000 })).toThrow();
  });

  it("an endpoint window has one slot, not kv-unified", () => {
    expect(contextWindow({ ...FIELDS, source: "endpoint" }).slots).toEqual({ parallel: 1, kv_unified: false });
    expect(() => contextWindow({ ...FIELDS, source: "endpoint", slots: { parallel: 2, kv_unified: false } })).toThrow();
    expect(contextWindow({ ...FIELDS, slots: { parallel: 4, kv_unified: true } }).usable).toBe(90_784);
  });

  it("the alias and version are checked", () => {
    expect(() => contextWindow({ ...FIELDS, alias: "local" as ContextWindow["alias"] })).toThrow();
    expect(() => contextWindow({ ...FIELDS, version: 0 })).toThrow();
  });
});

describe("the context-window route's errors: wait or stop", () => {
  it("a commit in progress is 503 context_window_unknown; a failed commit is 502 local_slot_failed, with its cause", () => {
    expect(CONTEXT_WINDOW_ERRORS).toEqual({ context_window_unknown: 503, local_slot_failed: 502 });
    const failed = { error: { code: "local_slot_failed", message: "model_binding_activation_failed: process exited early with code 1" } };
    expect(ContextWindowErrorBodySchema.parse(failed)).toEqual(failed);
    expect(ContextWindowErrorBodySchema.safeParse({ error: { code: "context_window_unknown", message: "the requested local slot is not committed yet" } }).success).toBe(true);
  });

  it("refuses an unknown code, an empty cause, or anything extra", () => {
    const body = (error: object, extra: object = {}) => ContextWindowErrorBodySchema.safeParse({ error, ...extra }).success;
    expect(body({ code: "upstream_error", message: "x" })).toBe(false);
    expect(body({ code: "local_slot_failed", message: "" })).toBe(false);
    expect(body({ code: "local_slot_failed", message: "x", retry: true })).toBe(false);
    expect(body({ code: "local_slot_failed", message: "x" }, { ok: false })).toBe(false);
  });

  it("the generated Pydantic model reads the router's body", () => {
    const script = [
      "import json, sys",
      "from pydantic import ValidationError",
      "from context_window_error_body import ContextWindowErrorBody",
      "b = ContextWindowErrorBody.model_validate(json.loads(sys.argv[1]))",
      "assert b.error.code.value == 'local_slot_failed', b",
      "try:",
      "    ContextWindowErrorBody.model_validate({'error': {'code': 'nope', 'message': 'x'}})",
      "except ValidationError:",
      "    pass",
      "else:",
      "    raise AssertionError('accepted an unknown code')",
    ].join("\n");
    const failed = { error: { code: "local_slot_failed", message: "model_binding_activation_failed: process exited early with code 1" } };
    expect(() => execFileSync("uv", ["run", "--no-project", "--with", "pydantic", "python", "-c", script, JSON.stringify(failed)], { cwd: GEN_PYTHON })).not.toThrow();
  });
});

describe("channel 2 headers", () => {
  const response = {
    "x-lrm-prompt-tokens": "40000",
    "x-lrm-context-window": "90784",
    "x-lrm-context-version": "1",
    "content-type": "text/event-stream",
  };

  it("the header names and the schemas list the same headers", () => {
    expect(Object.keys(LrmResponseHeadersSchema.shape).sort()).toEqual(Object.values(LRM_RESPONSE_HEADERS).sort());
    expect(Object.keys(RuntimeRequestHeadersSchema.shape).sort()).toEqual(Object.values(RUNTIME_REQUEST_HEADERS).sort());
  });

  it("a response carries all three context x-lrm-* headers, each well formed", () => {
    expect(LrmResponseHeadersSchema.parse(response)).toEqual(response);
    for (const name of Object.values(LRM_RESPONSE_HEADERS)) {
      expect(LrmResponseHeadersSchema.safeParse({ ...response, [name]: undefined }).success).toBe(false);
    }
    for (const bad of ["abc", "-5", "", "0", "4.5"]) {
      expect(LrmResponseHeadersSchema.safeParse({ ...response, "x-lrm-prompt-tokens": bad }).success).toBe(false);
    }
  });

  it("request headers are optional, and well formed when present", () => {
    expect(RuntimeRequestHeadersSchema.safeParse({}).success).toBe(true);
    expect(RuntimeRequestHeadersSchema.safeParse({ "x-opencode-request-kind": "compaction", "x-opencode-message-count": "0" }).success).toBe(true);
    expect(RuntimeRequestHeadersSchema.safeParse({ "x-opencode-request-kind": "chat" }).success).toBe(false);
    expect(RuntimeRequestHeadersSchema.safeParse({ "x-opencode-next-request-estimate": "12k" }).success).toBe(false);
    expect(RuntimeRequestHeadersSchema.safeParse({ "x-opencode-context-version": "1" }).success).toBe(true);
    expect(RuntimeRequestHeadersSchema.safeParse({ "x-opencode-context-version": "0" }).success).toBe(false);
  });
});

describe("generated Pydantic bindings", () => {
  it("accept what TS accepts and reject what TS rejects, except the derived fields", () => {
    const script = [
      "import json, sys",
      "from pydantic import ValidationError",
      "from context_window import ContextWindow",
      "from lrm_response_headers import LrmResponseHeaders",
      "from runtime_request_headers import RuntimeRequestHeaders",
      "window = json.loads(sys.argv[1])",
      "ContextWindow.model_validate(window)",
      "headers = {'x-lrm-prompt-tokens': '40000', 'x-lrm-context-window': '90784', 'x-lrm-context-version': '1'}",
      "LrmResponseHeaders.model_validate(headers)",
      "RuntimeRequestHeaders.model_validate({'x-opencode-request-kind': 'agent', 'x-opencode-message-count': '12'})",
      "invalid = [",
      "    (ContextWindow, {k: v for k, v in window.items() if k != 'source'}),",
      "    (ContextWindow, {**window, 'source': 'default'}),",
      "    (LrmResponseHeaders, {**headers, 'x-lrm-prompt-tokens': '-5'}),",
      "    (LrmResponseHeaders, {k: v for k, v in headers.items() if k != 'x-lrm-context-window'}),",
      "    (RuntimeRequestHeaders, {'x-opencode-request-kind': 'chat'}),",
      "    (RuntimeRequestHeaders, {'x-opencode-context-version': '0'}),",
      "]",
      "for model, payload in invalid:",
      "    try:",
      "        model.model_validate(payload)",
      "    except ValidationError:",
      "        pass",
      "    else:",
      "        raise AssertionError(f'{model.__name__} accepted {payload}')",
    ].join("\n");
    expect(() =>
      execFileSync("uv", ["run", "--no-project", "--with", "pydantic", "python", "-c", script, JSON.stringify(contextWindow(FIELDS))], {
        cwd: GEN_PYTHON,
      }),
    ).not.toThrow();
  });
});
