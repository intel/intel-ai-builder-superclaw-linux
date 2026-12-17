// SPDX-License-Identifier: Apache-2.0
/**
 * Declare the resource links an MCP tool returns as external file declarations in the call's `metadata.artifacts`,
 * where the Adapter reads artifacts for every tool. A resource link is the `resource_link` content block of the MCP
 * specification, so the plugin holds no list of servers, tools or URI schemes, and it changes only metadata: the
 * output the model reads is untouched.
 */
import type { Plugin } from "@opencode-ai/plugin";

/** Links declared per call: the value of `external_artifacts.per_turn`, which this profile cannot import. */
const MAX_DECLARED = 100;
// The field rules of `RuntimeExternalArtifactDeclarationSchema`, which this profile cannot import either.
const SOURCE = /^(?!workspace$)[a-z][a-z0-9_.-]{0,63}$/;
const EXTERNAL_FILE_ID = /^[\x21-\x7e]{1,1024}$/;
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;
const MAX_MEDIA_TYPE = 100;
const MAX_NAME = 255;
const FALLBACK_MEDIA_TYPE = "application/octet-stream";

type Declaration = { source: string; external_file_id: string; name: string; media_type: string };

const object = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** How the pin names the tools of an MCP server: the sanitized server name, `_`, the sanitized tool name. */
const toolPrefix = (server: string): string => `${server.replace(/[^a-zA-Z0-9_-]/g, "_")}_`;

/** The file name of a link: its `name`, or the last part of one written as a path; undefined when that is no valid name. */
function fileName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.slice(Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\")) + 1);
  const characters = Array.from(name);
  if (characters.length > MAX_NAME || name.trim() === "" || name === "." || name === "..") return undefined;
  return characters.some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) ? undefined : name;
}

function mediaType(value: unknown): string {
  if (typeof value !== "string") return FALLBACK_MEDIA_TYPE;
  const type = value.replace(/;.*/s, "").trim().toLowerCase();
  return type.length <= MAX_MEDIA_TYPE && MEDIA_TYPE.test(type) ? type : FALLBACK_MEDIA_TYPE;
}

const SuperclawMcpResourceLinks: Plugin = async ({ client }) => {
  // The MCP server of each tool prefix, or `undefined` for a prefix two server names share.
  const servers = new Map<string, string | undefined>();
  // How many server names have each lower-case spelling: a `source` two servers share names neither.
  const spellings = new Map<string, number>();
  // Tool prefixes whose rejection this process has logged; each is logged once.
  const rejected = new Set<string>();
  // A repeated condition is logged when it starts, not for every call.
  let dropping = false;
  const log = async (message: string, extra: Record<string, unknown>): Promise<void> => {
    try { await client.app.log({ body: { service: "superclaw-mcp-resource-links", level: "warn", message, extra } }); }
    catch { /* A diagnostic transport failure must not fail a tool. */ }
  };

  return {
    config: async (config) => {
      servers.clear();
      spellings.clear();
      for (const name of Object.keys(config.mcp ?? {})) {
        const prefix = toolPrefix(name);
        servers.set(prefix, servers.has(prefix) ? undefined : name);
        spellings.set(name.toLowerCase(), (spellings.get(name.toLowerCase()) ?? 0) + 1);
      }
    },
    "tool.execute.after": async (input, output) => {
      // For an MCP tool the pin passes the server's result, whose `content` holds the links.
      const result = object(output);
      const content = result && Array.isArray(result.content) ? result.content : [];
      const links = content.map((block) => object(block))
        .filter((block): block is Record<string, unknown> => block?.type === "resource_link");
      if (!result || !links.length) return;
      const prefix = [...servers.keys()].filter((candidate) => input.tool.startsWith(candidate))
        .sort((a, b) => b.length - a.length)[0];
      if (prefix === undefined) return;
      // Server and tool names are configuration a log must not carry.
      const fields = { session_id: input.sessionID, call_id: input.callID };
      const source = servers.get(prefix)?.toLowerCase();
      const ambiguous = source === undefined || (spellings.get(source) ?? 0) > 1;
      if (source === undefined || ambiguous || !SOURCE.test(source)) {
        if (rejected.has(prefix)) return;
        rejected.add(prefix);
        await log("resource_links.source_rejected", { ...fields, reason: ambiguous ? "ambiguous" : "invalid" });
        return;
      }

      const declared: Declaration[] = [];
      const uris = new Set<string>();
      const dropped = { invalid_uri: 0, invalid_name: 0 };
      let truncated = false;
      for (const link of links) {
        const audience = object(link.annotations)?.audience;
        if (Array.isArray(audience) && !audience.includes("user")) continue;
        const uri = link.uri;
        if (typeof uri !== "string" || !EXTERNAL_FILE_ID.test(uri)) { dropped.invalid_uri++; continue; }
        const name = fileName(link.name);
        if (name === undefined) { dropped.invalid_name++; continue; }
        if (uris.has(uri)) continue;
        if (declared.length === MAX_DECLARED) { truncated = true; break; }
        uris.add(uri);
        declared.push({ source, external_file_id: uri, name, media_type: mediaType(link.mimeType) });
      }
      if (declared.length) {
        const metadata = object(result.metadata);
        const own = Array.isArray(metadata?.artifacts) ? metadata.artifacts : [];
        result.metadata = { ...metadata, artifacts: [...own, ...declared], ...(truncated ? { artifacts_truncated: true } : {}) };
      }
      const drops = dropped.invalid_uri + dropped.invalid_name > 0;
      const dropStarts = drops && !dropping;
      dropping = drops;
      if (dropStarts) await log("resource_links.dropped", { ...fields, ...dropped });
    },
  };
};

export default SuperclawMcpResourceLinks;
