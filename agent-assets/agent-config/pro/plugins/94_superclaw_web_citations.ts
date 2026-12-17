// SPDX-License-Identifier: Apache-2.0
/** Disclose reply links absent from this turn's observed web sources, without imposing a citation format. */
import type { Plugin } from "@opencode-ai/plugin";
import { SessionLineage } from "../lib/session-lineage";

type Turn = { active: boolean; incomplete: boolean; pages: Set<string>; images: Set<string> };
const MAX_ROOTS = 64;
const MAX_URLS = 512;
const CODE = /```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`/g;
const URL_TOKEN = /https?:\/\/[^\s<>"'`]+/gi;
const CJK_PUNCTUATION = /[\u3000-\u303f\uff00-\uffef]/;
const TRAILING = /[.,;:!?*_~，。；：！？、）】》」』\]]+$/;
const normalized = (url: string) => url.replace(/^https?:/i, (scheme) => scheme.toLowerCase());
/** Comparison key: the host ignores case and a leading `www.`, the path a trailing `/`; path, query and fragment keep case. */
function key(url: string): string {
  const match = /^(https?:\/\/)(?:www\.)?([^/?#]*)([^?#]*)(.*)$/i.exec(url);
  if (!match) return url;
  const [, scheme, host, path, rest] = match;
  return `${scheme.toLowerCase()}${host.toLowerCase()}${path.replace(/\/+$/, "")}${rest}`;
}
const object = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

function source(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048 || !/^https?:\/\/\S+$/i.test(value)) return;
  try {
    const url = new URL(value);
    if (!url.username && !url.password) return normalized(value);
  } catch { /* Malformed tool metadata supplies no source. */ }
}

/** Keep the exact token first: punctuation and balanced parentheses can legitimately belong to a URL. */
function spellings(raw: string): string[] {
  const cut = raw.search(CJK_PUNCTUATION);
  let value = cut < 0 ? raw : raw.slice(0, cut);
  const candidates = new Set([normalized(raw), normalized(value)]);
  for (let previous = ""; previous !== value;) {
    previous = value;
    value = value.replace(TRAILING, "");
    if (value.endsWith(")") && (value.match(/\)/g)?.length ?? 0) > (value.match(/\(/g)?.length ?? 0)) value = value.slice(0, -1);
    candidates.add(normalized(value));
  }
  return [...candidates];
}

function unknownLinks(text: string, turn: Turn): number {
  // Inline images are presentation, not webpage citations; the image-display plugin owns image provenance.
  const prose = text.replace(CODE, "").replace(/!\[[^\]\n]*\]\([^\s]+?(?:\s+"[^"\n]*")?\)/g, "");
  const unknown = new Set<string>();
  for (const match of prose.matchAll(URL_TOKEN)) {
    const candidates = spellings(match[0]);
    if (!candidates.some((url) => turn.pages.has(key(url)) || turn.images.has(key(url)))) unknown.add(candidates.at(-1)!); // Every token supplies a spelling.
  }
  return unknown.size;
}

const SuperclawWebCitations: Plugin = async ({ client }) => {
  const turns = new Map<string, Turn>();
  const log = async (message: string): Promise<void> => {
    try { await client.app.log({ body: { service: "superclaw-web-citations", level: "warn", message } }); }
    catch { /* A diagnostic transport failure must not fail a tool or alter the reply. */ }
  };
  const lineage = new SessionLineage(client, log);
  const remember = (turn: Turn, into: Set<string>, value: unknown): void => {
    const found = source(value);
    if (!found) return;
    const url = key(found);
    if (into.has(url)) return;
    if (into.size === MAX_URLS) { turn.incomplete = true; return; }
    into.add(url);
  };

  return {
    event: async ({ event }) => {
      lineage.event(event);
      if (event.type === "session.deleted") turns.delete(event.properties.info.id);
    },
    "chat.message": async (_input, { message }) => {
      if (lineage.rootOf(message.sessionID) !== message.sessionID) return;
      lineage.recordRoot(message.sessionID);
      turns.delete(message.sessionID);
      turns.set(message.sessionID, { active: false, incomplete: false, pages: new Set(), images: new Set() });
      if (turns.size > MAX_ROOTS) {
        const oldest = turns.keys().next().value;
        if (oldest !== undefined) turns.delete(oldest);
      }
    },
    "tool.execute.before": async (input, output) => {
      if (input.tool === "task") {
        try { await lineage.resumeTask(input.sessionID, output.args); }
        catch {
          const turn = turns.get(lineage.rootOf(input.sessionID));
          if (turn) turn.incomplete = true; // Unknown child ownership makes this turn's evidence incomplete.
        }
      }
      if (input.tool === "sc_search_web" || input.tool === "webfetch") {
        const turn = turns.get(lineage.rootOf(input.sessionID));
        if (turn) turn.active = true;
      }
    },
    "tool.execute.after": async (input, output) => {
      const turn = turns.get(lineage.rootOf(input.sessionID));
      if (!turn) return; // An evicted turn has incomplete evidence; do not reconstruct a partial set.
      if (input.tool === "sc_search_web") {
        turn.active = true;
        const metadata = object(output.metadata);
        if (Array.isArray(metadata?.source_pages)) for (const page of metadata.source_pages) remember(turn, turn.pages, object(page)?.url);
        if (Array.isArray(metadata?.images)) for (const image of metadata.images) remember(turn, turn.images, object(image)?.url);
      }
      // The pinned native tool runner calls this hook only after webfetch returns successfully.
      if (input.tool === "webfetch") {
        turn.active = true;
        remember(turn, turn.pages, object(input.args)?.url);
      }
    },
    "experimental.text.complete": async (input, output) => {
      if (lineage.rootOf(input.sessionID) !== input.sessionID) return;
      const turn = turns.get(input.sessionID);
      if (!turn?.active || turn.incomplete) return;
      const count = unknownLinks(output.text, turn);
      if (!count) return;
      const note = /\p{Script=Han}/u.test(output.text)
        ? `注：${count} 个链接未出现在本轮搜索结果或成功读取的网页记录中，来源未验证。`
        : `Note: ${count} link(s) did not appear in this turn's search results or successfully fetched URLs; their sources are unverified.`;
      if (output.text.endsWith(note)) return;
      // Completed text must extend what the Adapter already streamed; never rewrite the model's text.
      output.text += `\n\n${note}`;
      await log(`source.unverified session_id=${input.sessionID} unverified_urls=${count}`);
    },
  };
};

export default SuperclawWebCitations;
