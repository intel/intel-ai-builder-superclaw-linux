// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { AdapterError } from "../../errors";
import { object, string, type NativeObject } from "./values";

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  const item = object(value);
  return item ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, canonical(item[key])])) : value;
}
const hash = (value: unknown): string => createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
const fields = (info: NativeObject, keys: readonly string[]): string => hash(Object.fromEntries(keys.map((key) => [key, info[key]])));
interface User {
  readonly id: string;
  readonly identity: string;
  readonly fields: string;
  readonly previous?: string;
  readonly parts: Map<string, { exact: string; replay: string; continuation: boolean }>;
}
interface Pending {
  readonly marker: User;
  readonly source: User;
  readonly overflow: boolean;
  summary?: string;
  summaryDone: boolean;
  candidate?: User;
  invalid: boolean;
}

/** The pinned OpenCode's (agent-assets/PIN) ordered private-server protocol, not a generic "new user means continue" rule.
 * Replay has no source ID on this pin: additionally require exact cloned input fingerprints.
 * Adapter is the sole prompt writer; upgrading the pin requires revalidating this sequence.
 * Store fingerprints, not a second copy of user text / attachments. GET never enters here.
 */
export class CompactionChain {
  private current?: User;
  private staged?: User;
  private latest?: string;
  private pending?: Pending;
  private readonly markers = new Set<string>();
  private readonly seenUsers = new Map<string, string>();
  constructor(private initial?: string) {}
  get inputID(): string | undefined { return this.current?.id ?? this.initial; }
  isMarker(id: string): boolean { return this.markers.has(id); }
  message(info: NativeObject, owned: boolean): void {
    const id = string(info.id);
    if (info.role === "assistant") {
      const pending = this.pending;
      if (!pending || info.parentID !== pending.marker.id || info.summary !== true) return;
      if (pending.summary && pending.summary !== id) pending.invalid = true;
      pending.summary = id;
      pending.summaryDone = typeof object(info.time)?.completed === "number" && info.finish === "stop" && !info.error;
      return;
    }
    if (info.role !== "user") return;
    const immutable = fields(info, ["agent", "model", "format", "tools", "system"]);
    const seen = this.seenUsers.get(id);
    if (seen !== undefined) {
      // Native file-diff summaries republish old users. Metadata is mutable, input identity is not.
      if (seen !== immutable) throw new AdapterError("protocol_error");
      return;
    }
    // This pin creates users without summary, then file-diff background work adds it.
    // An update from a previous execution is not a new user even if unseen here.
    if (object(info.summary)) return;
    if (this.seenUsers.size >= 4096) throw new AdapterError("protocol_error");
    this.seenUsers.set(id, immutable);
    const user: User = { id, identity: fields(info, ["agent", "model"]), fields: immutable,
      previous: this.latest, parts: new Map() };
    this.latest = id;
    if (owned) { this.current = user; this.initial = id; return; }
    this.staged = user;
    if (this.pending) {
      if (!this.pending.summaryDone || this.pending.candidate) this.pending.invalid = true;
      this.pending.candidate = user;
    }
  }
  part(part: NativeObject): boolean {
    const mid = string(part.messageID), id = string(part.id);
    const user = [this.current, this.staged, this.pending?.marker, this.pending?.candidate].find((item) => item?.id === mid);
    if (!user) return false;
    if (part.type === "compaction") {
      if (this.markers.has(mid) || this.pending || part.auto !== true || !this.current || user.identity !== this.current.identity ||
          (user !== this.current && user.previous !== this.current.id)) return false;
      if (this.markers.size >= 256) throw new AdapterError("protocol_error");
      this.markers.add(mid);
      this.pending = { marker: user, source: this.current, overflow: part.overflow === true, summaryDone: false, invalid: false };
      return true;
    }
    if (user.parts.size >= 4096 && !user.parts.has(id)) throw new AdapterError("protocol_error");
    const body = Object.fromEntries(Object.entries(part).filter(([key]) => !["id", "messageID", "sessionID"].includes(key)));
    const media = part.type === "file" && typeof part.mime === "string" && (part.mime.startsWith("image/") || part.mime === "application/pdf");
    user.parts.set(id, { exact: hash(body), replay: hash(media ? { type: "text", text: `[Attached ${part.mime}: ${part.filename ?? "file"}]` } : body),
      continuation: part.type === "text" && part.synthetic === true && object(part.metadata)?.compaction_continue === true });
    return false;
  }
  complete(canceled: boolean): { completed: boolean; input?: string } {
    const pending = this.pending;
    if (!pending || !pending.summaryDone) return { completed: false };
    this.pending = undefined;
    const candidate = pending.candidate;
    if (!candidate || canceled || pending.invalid || candidate.previous !== pending.marker.id) return { completed: true };
    const parts = [...candidate.parts.values()];
    const continuation = candidate.identity === pending.marker.identity && parts.length === 1 && parts[0].continuation;
    const source = [...pending.source.parts.values()];
    const replay = pending.overflow && candidate.fields === pending.source.fields && source.length > 0 && source.length === parts.length &&
      source.every((part, index) => part.replay === parts[index].exact);
    if (!continuation && !replay) return { completed: true };
    this.current = candidate;
    this.staged = undefined;
    return { completed: true, input: candidate.id };
  }
}