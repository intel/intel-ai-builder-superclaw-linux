// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from "vitest";
import { RuntimeLrmProblemSchema, RuntimeModelSettingsStatusSchema } from "./runtime-lrm";
import { LrmInstanceErrorSchema } from "./lrm-instance";

describe("Runtime LRM facade", () => {
  it("publishes coordination state without configuration or credential copies", () => {
    const value = { state: "failed", saved_revision: 2, effective_revision: 1,
      error: { code: "storage_unavailable", message: "Model settings are unavailable" } };
    expect(RuntimeModelSettingsStatusSchema.safeParse(value).success).toBe(true);
    expect(RuntimeModelSettingsStatusSchema.safeParse({ ...value, api_key: "not-a-public-field" }).success).toBe(false);
  });
  it("includes every LRM business error in the Runtime Problem contract", () => {
    for (const code of LrmInstanceErrorSchema.shape.error.shape.code.options) {
      expect(RuntimeLrmProblemSchema.safeParse({
        type: `urn:superclaw:${code}`, title: code, status: 424, detail: "Safe hint", request_id: "request",
      }).success).toBe(true);
    }
    for (const code of ["unauthorized", "not_ready", "internal"]) {
      expect(RuntimeLrmProblemSchema.safeParse({
        type: `urn:superclaw:${code}`, title: code, status: 500, detail: "Safe hint", request_id: "request",
      }).success).toBe(true);
    }
    expect(RuntimeLrmProblemSchema.safeParse({ error: { code: "invalid_request", message: "Invalid" } }).success).toBe(false);
  });
});
