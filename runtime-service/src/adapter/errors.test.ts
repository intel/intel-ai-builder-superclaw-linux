// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { LrmInstanceDataPlaneErrorCodeSchema } from "@superclaw/contracts";
import { nativeErrorFields, nativeFailure } from "./errors";

describe("nativeErrorFields", () => {
  test("keeps only the class name and integer status, never message, body or odd names", () => {
    expect(nativeErrorFields({ name: "APIError", data: { message: "Bearer secret prompt", statusCode: 502, responseBody: "{\"k\":1}" } }))
      .toEqual({ native_name: "APIError", status_code: 502 });
    expect(nativeErrorFields({ name: "has spaces and a secret", data: { statusCode: "502" } })).toEqual({});
    expect(nativeErrorFields({ name: "UnknownError", data: null })).toEqual({ native_name: "UnknownError" });
    expect(nativeErrorFields(undefined)).toEqual({});
  });
});

describe("nativeFailure", () => {
  test.each(["upstream_not_found", "upstream_managed_by_deployment", "catalog_provider_reserved",
    "key_managed_by_deployment", "api_key_required", "upstream_probe_failed", "context_window_required",
    "model_not_selectable", "model_probe_failed"])("management-only LRM %s uses the safe native fallbacks", (code) => {
    const error = { code, message: "Management diagnostic" };
    expect(nativeFailure({ name: "APIError", data: { statusCode: 424, responseBody: JSON.stringify({ error }) } }))
      .toEqual({ code: "model_unavailable", message: "The configured model is missing or unavailable." });
    expect(nativeFailure({ name: "UnknownError", data: { message: JSON.stringify(error) } }))
      .toEqual({ code: "execution_failed", message: "The agent execution failed." });
  });

  test.each(LrmInstanceDataPlaneErrorCodeSchema.options)("preserves LRM %s through HTTP and stream wrappers", (code) => {
    const error = { code, message: "LRM developer hint" };
    expect(nativeFailure({ name: "APIError", data: { statusCode: 424, responseBody: JSON.stringify({ error }) } }))
      .toMatchObject(error);
    // The pinned Chat Completions SDK emits only the error object, serialized by OpenCode.
    expect(nativeFailure({ name: "UnknownError", data: { message: JSON.stringify(error) } })).toMatchObject(error);
  });

  test("a final native overflow retains the LRM cause when its body is available", () => {
    const error = { code: "context_length_exceeded", message: "Compact and retry." };
    expect(nativeFailure({ name: "ContextOverflowError", data: { responseBody: JSON.stringify({ error }) } }))
      .toMatchObject(error);
  });

  test("only validated LRM fields survive; native diagnostics and malformed HTTP bodies do not", () => {
    const error = { code: "upstream_auth", message: "The model provider rejected the router's credentials" } as const;
    expect(nativeFailure({ name: "APIError", data: { message: "native secret", responseBody: JSON.stringify({
      error: { ...error, type: "provider_error", diagnostic: "native secret" }, request: "native secret",
    }) } })).toEqual(error);
    for (const responseBody of ["not JSON", "null", JSON.stringify({ error: { code: "unknown", message: "native secret" } }),
      JSON.stringify({ error: { code: "upstream_auth", message: 42 } })]) {
      expect(nativeFailure({ name: "APIError", data: { statusCode: 502, responseBody } })).toEqual({
        code: "execution_failed", message: "The agent execution failed.",
      });
    }
    expect(nativeFailure({ name: "APIError", data: { message: JSON.stringify(error) } }).code).toBe("execution_failed");
    expect(nativeFailure({ name: "MessageAbortedError", data: { responseBody: JSON.stringify({ error }) } }).code)
      .toBe("execution_interrupted");
  });

  test.each([
    "not JSON", "null", "[]", JSON.stringify({ code: "unknown_lrm_code", message: "native secret" }),
    JSON.stringify({ code: "upstream_auth" }), JSON.stringify({ code: "upstream_auth", message: 42 }),
    JSON.stringify({ code: "upstream_auth", message: "" }),
  ])("unrecognized stream errors keep the safe fallback: %s", (message) => {
    expect(nativeFailure({ name: "UnknownError", data: { message } })).toMatchObject({
      code: "execution_failed", message: "The agent execution failed.",
    });
  });

  test("maps the router's 424 (model not configured) from the structured status only", () => {
    const failure = nativeFailure({ name: "APIError", data: { message: "No model is configured for auto", statusCode: 424, responseBody: "{\"error\":{}}" } });
    expect(failure.code).toBe("model_unavailable");
    expect(failure.message).not.toContain("No model");
  });

  test("other upstream statuses and malformed data stay execution_failed", () => {
    for (const data of [{ statusCode: 400 }, { statusCode: 500 }, { statusCode: "424" }, {}, null, "424"]) {
      expect(nativeFailure({ name: "APIError", data }).code).toBe("execution_failed");
    }
    expect(nativeFailure({ name: "UnknownError", data: { statusCode: 424 } }).code).toBe("execution_failed");
    expect(nativeFailure(undefined).code).toBe("execution_failed");
  });

  test("unrecognized HTTP 504 uses a static fallback without exposing native diagnostics", () => {
    for (const responseBody of [undefined, "not JSON", JSON.stringify({ error: { code: "unknown", message: "native secret" } })]) {
      expect(nativeFailure({ name: "APIError", data: { statusCode: 504, responseBody, message: "native secret" } }))
        .toEqual({ code: "model_unavailable", message: "The configured model is missing or unavailable." });
    }
    expect(nativeFailure({ name: "APIError", data: { statusCode: "504" } }).code).toBe("execution_failed");
    expect(nativeFailure({ name: "UnknownError", data: { statusCode: 504 } }).code).toBe("execution_failed");
  });

  test.each([400, 403, 422])("explicit upstream rejection at HTTP %i is preserved, not called model unavailable", (statusCode) => {
    const error = { code: "upstream_rejected", message: "The model provider rejected the request" } as const;
    expect(nativeFailure({ name: "APIError", data: { statusCode, responseBody: JSON.stringify({ error }) } })).toEqual(error);
  });

  test("confirmed HTTP 504 preserves the current LRM timeout contract before the status fallback", () => {
    const error = { code: "upstream_timeout", message: "The model provider timed out" } as const;
    expect(nativeFailure({ name: "APIError", data: { statusCode: 504, responseBody: JSON.stringify({ error }) } })).toEqual(error);
  });

  test("existing name mappings are unchanged", () => {
    expect(nativeFailure({ name: "MessageAbortedError" }).code).toBe("execution_interrupted");
    expect(nativeFailure({ name: "ContextOverflowError" }).code).toBe("context_exceeded");
    expect(nativeFailure({ name: "ProviderNoProvidersError" }).code).toBe("model_unavailable");
  });
});
