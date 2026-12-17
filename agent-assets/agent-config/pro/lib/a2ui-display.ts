// SPDX-License-Identifier: Apache-2.0
import { tool } from "@opencode-ai/plugin"
import { randomUUID } from "node:crypto"
import { lstat } from "node:fs/promises"
import { isAbsolute, join, relative, resolve, sep } from "node:path"

// These tools run in the agent container without the contracts package. The Adapter's tool tests guard parity.
export const TEXT_LIMIT = 4000
export const DESCRIPTION_LIMIT = 500
export const SLIDE_LIMIT = 20
const SUMMARY_LIMIT = 500

export type Component =
  | { id: string; component: "Card"; child: string }
  | { id: string; component: "Column" | "Carousel"; children: string[] }
  | { id: string; component: "Text"; text: string; variant: "caption" | "body" }
  | { id: string; component: "Image"; url: string; description?: string; fit: "cover"; variant?: "header" }

export const sourceSchema = tool.schema.string().describe(
  "An image reference. Copy an asset ID or image URL exactly from the user or a tool result, " +
  "including any prefix: a bare UUID, urn:uuid:<uuid>, or an ID in its own scheme such as vid://<id>. " +
  "For a workspace file, give its path; an ordinary file inside the workspace becomes a workspace: reference. " +
  "Any other reference reaches the client unchanged, and the client decides how to resolve it."
)
export const altSchema = tool.schema.string().max(DESCRIPTION_LIMIT).optional().describe("Alternative text, at most 500 characters.")

/** Reject invalid arguments with guidance before assembling a snapshot. */
export function validated<T>(result: { success: true; data: T } | { success: false; error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] } }): T {
  if (!result.success) {
    const problems = result.error.issues.map((issue) => `${issue.path.map(String).join(".") || "arguments"}: ${issue.message}`)
    throw new Error(`Invalid display arguments. Shorten or correct them and retry. ${problems.join("; ")}`)
  }
  return result.data
}

/**
 * Turn a path to an ordinary file inside the calling session's workspace into a `workspace:` reference.
 * Every other source, including a reference with a scheme and an opaque ID that names no such file, reaches the client unchanged.
 */
export async function imageUrl(source: string, directory: string): Promise<string> {
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(source)) return source
  const root = resolve(directory)
  const local = relative(root, resolve(root, source))
  if (!local || local === ".." || local.startsWith(`..${sep}`) || isAbsolute(local)) return source
  const parts = local.split(sep)
  let current = root
  for (const [index, part] of parts.entries()) {
    current = join(current, part)
    // A source that cannot name a file here (missing, too long, invalid characters) is an opaque reference, not an error.
    const stat = await lstat(current).catch(() => undefined)
    // The Files API serves neither symbolic links nor special files, so those paths are not converted either.
    if (!stat || stat.isSymbolicLink()) return source
    if (index < parts.length - 1 ? !stat.isDirectory() : !stat.isFile()) return source
  }
  return `workspace:${parts.join("/")}`
}

export function image(id: string, url: string, alt?: string, header = false): Component {
  return { id, component: "Image", url, ...(alt === undefined ? {} : { description: alt }), fit: "cover", ...(header ? { variant: "header" as const } : {}) }
}

/** The summary is for model context and non-rendering clients, not a claim that rendering succeeded. */
export function display(kind: "card" | "carousel", components: Component[], summary: string) {
  const points = Array.from(summary)
  const output = points.length > SUMMARY_LIMIT ? points.slice(0, SUMMARY_LIMIT - 1).join("") + "…" : summary
  return { output, metadata: { a2ui: [{ version: "1.0", createSurface: {
    surfaceId: `${kind}-${randomUUID()}`, catalogId: "urn:superclaw:a2ui:catalog:v1", components,
  } }] } }
}
