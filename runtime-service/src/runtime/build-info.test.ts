// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { runtimeVersion } from "./build-info";

test("source Runtime reports an explicit unbuilt version", () => {
  expect(runtimeVersion("2.1.0", undefined)).toBe("2.1.0+source.unbuilt");
});

test.each(["g." + "a".repeat(40), "g." + "b".repeat(40) + ".dirty"])(
  "Runtime preserves injected build metadata %s", (metadata) => {
    expect(runtimeVersion("2.1.0", metadata)).toBe(`2.1.0+${metadata}`);
  },
);

test("Runtime preserves a prerelease base version", () => {
  expect(runtimeVersion("2.1.0-rc.1", "g." + "a".repeat(40))).toBe(`2.1.0-rc.1+g.${"a".repeat(40)}`);
});

test.each(["2.1.0+existing", "2.1", "02.1.0", "2.1.0-rc.01", "not-a-version"])(
  "Runtime rejects invalid or metadata-bearing base version %s", (base) => {
    expect(() => runtimeVersion(base, undefined)).toThrow();
  },
);

test.each(["g.abcdef123456", "g." + "A".repeat(40), "g." + "a".repeat(40) + ".extra", "source.unbuilt", ""])(
  "Runtime rejects invalid injected metadata %s without a source fallback", (metadata) => {
    expect(() => runtimeVersion("2.1.0", metadata)).toThrow();
  },
);

test.each([null, 42, true])("Runtime rejects non-string injected metadata %j", (metadata) => {
  // Build-time replacement can bypass the declaration's TypeScript type.
  expect(() => runtimeVersion("2.1.0", metadata as unknown as string)).toThrow();
});
