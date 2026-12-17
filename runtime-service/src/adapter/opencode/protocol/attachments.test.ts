// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { attachmentPart, attachmentPaths } from "./attachments";

const code = (run: () => unknown): string | null => {
  try { run(); return null; } catch (error) { return (error as { code?: string }).code ?? "unknown"; }
};

test("only a synthetic text part with non-empty string paths is an attachment part", () => {
  const part = attachmentPart("/workspace", ["a.md", "docs/b.pdf"]);
  expect(part && attachmentPaths(part)).toEqual(["a.md", "docs/b.pdf"]);
  expect(attachmentPart("/workspace", [])).toBeNull();
  expect(code(() => attachmentPart("/workspace", ["/etc/passwd"]))).toBe("invalid_input");
  expect(attachmentPaths({ type: "text", text: "typed by the user", metadata: { superclaw_attachments: ["a.md"] } })).toBeNull();
  expect(attachmentPaths({ type: "text", synthetic: true, text: "another synthetic part" })).toBeNull();
  expect(attachmentPaths({ type: "file", synthetic: true, metadata: { superclaw_attachments: ["a.md"] } })).toBeNull();
  for (const paths of [[], "a.md", [1], [""]]) {
    expect(code(() => attachmentPaths({ type: "text", synthetic: true, text: "x", metadata: { superclaw_attachments: paths } }))).toBe("protocol_error");
  }
});
