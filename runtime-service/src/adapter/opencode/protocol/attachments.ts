// SPDX-License-Identifier: Apache-2.0
// Turn attachments reach the agent as one synthetic text part after the user's text: a file
// reference the agent reads with its tools, never a native `file` part (which inlines content
// and sends PDFs and images as media). The metadata keeps the workspace-relative paths so
// history can show them without parsing the text.
import { isAbsolute, join } from "node:path";
import { AdapterError } from "../../errors";
import { object, type NativeObject } from "./values";

const METADATA_KEY = "superclaw_attachments";

/** Paths are workspace-relative and were checked by Runtime at submission. */
export function attachmentPart(workspace: string, paths: readonly string[]): NativeObject | null {
  if (!paths.length) return null;
  if (paths.some((path) => !path || isAbsolute(path))) throw new AdapterError("invalid_input");
  return {
    type: "text",
    synthetic: true,
    metadata: { [METADATA_KEY]: [...paths] },
    text: [
      "[Attached files]",
      "The user attached these workspace files to this message:",
      ...paths.map((path) => `- ${join(workspace, path)}`),
      "Read each one with the reader that matches its extension.",
    ].join("\n"),
  };
}

/** The workspace-relative paths an attachment part carries, or null for any other part. */
export function attachmentPaths(part: NativeObject): string[] | null {
  if (part.type !== "text" || part.synthetic !== true) return null;
  const paths = object(part.metadata)?.[METADATA_KEY];
  if (paths === undefined) return null;
  if (!Array.isArray(paths) || !paths.length || paths.some((path) => typeof path !== "string" || !path)) {
    throw new AdapterError("protocol_error");
  }
  return paths as string[];
}
