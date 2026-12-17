// SPDX-License-Identifier: Apache-2.0
// Runtime checks of what the Adapter reports as artifacts and citations; both are supplementary to the reply.
import type { LocatedCitation } from "../adapter/types";
import type { CitationInput } from "./reference-store";

const MEDIA_TYPES: Readonly<Record<string, string>> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  md: "text/markdown", txt: "text/plain", csv: "text/csv", json: "application/json", html: "text/html", htm: "text/html",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
  zip: "application/zip",
};

/** By extension, case-insensitive; `application/octet-stream` for any other. */
export function mediaTypeOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return (dot > 0 ? MEDIA_TYPES[name.slice(dot + 1).toLowerCase()] : undefined) ?? "application/octet-stream";
}

export type CitationDropReason = "range" | "text_mismatch" | "artifact_unknown" | "file_unavailable" | "limit";

/**
 * The citations of one completed text part that hold against its text: integer, in-range, non-overlapping ranges whose
 * text matches and a file target, at most `limit`. A file target that is
 * an artifact of the turn becomes that artifact; other file targets still need the caller's existence check.
 */
export function checkCitations(text: string, citations: readonly LocatedCitation[], artifact: (path: string) => string | null,
  limit: number): { accepted: CitationInput[]; dropped: Map<CitationDropReason, number> } {
  const accepted: CitationInput[] = [];
  const dropped = new Map<CitationDropReason, number>();
  const drop = (reason: CitationDropReason) => dropped.set(reason, (dropped.get(reason) ?? 0) + 1);
  for (const citation of [...citations].sort((a, b) => a.start - b.start)) {
    const { start, end } = citation;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > text.length ||
      (accepted.length && start < accepted.at(-1)!.end)) { drop("range"); continue; }
    if (text.slice(start, end) !== citation.text) { drop("text_mismatch"); continue; }
    const id = artifact(citation.target.path);
    if (!id && citation.target.kind === "artifact") { drop("artifact_unknown"); continue; }
    const target: CitationInput["target"] = id ? { kind: "artifact", artifactId: id } : { kind: "file", path: citation.target.path };
    if (accepted.length === limit) { drop("limit"); continue; }
    accepted.push({ start, end, text: citation.text, target });
  }
  return { accepted, dropped };
}
