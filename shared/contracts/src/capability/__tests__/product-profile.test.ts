// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { ProductProfileDescriptorSchema } from "../product-profile.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..");
const PRO_DESCRIPTOR = join(REPO_ROOT, "agent-assets", "agent-config", "pro", "profile.json");

describe("ProductProfileDescriptorSchema", () => {
  const shipped: unknown = JSON.parse(readFileSync(PRO_DESCRIPTOR, "utf8"));

  it("accepts the shipped pro descriptor", () => {
    expect(ProductProfileDescriptorSchema.parse(shipped).profile).toBe("pro");
  });

  it("rejects unknown fields", () => {
    const descriptor = ProductProfileDescriptorSchema.parse(shipped);
    expect(ProductProfileDescriptorSchema.safeParse({ ...descriptor, extra: true }).success).toBe(false);
    expect(
      ProductProfileDescriptorSchema.safeParse({
        ...descriptor,
        feature_flags: { ...descriptor.feature_flags, extra: true },
      }).success,
    ).toBe(false);
  });
});
