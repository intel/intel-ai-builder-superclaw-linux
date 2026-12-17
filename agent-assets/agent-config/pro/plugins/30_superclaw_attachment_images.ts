// SPDX-License-Identifier: Apache-2.0
/**
 * attachment_images — gives the model the images the user provided on its first request.
 *
 * Two sources, both named by the user rather than chosen by the model:
 * - turn attachments, which the Adapter delivers as one synthetic text part with the workspace-relative
 *   paths in `superclaw_attachments` metadata;
 * - `@/workspace/...` paths ending in .png, .jpg, .jpeg, .gif or .webp written in the user's own text; a path
 *   may contain spaces (synthetic and non-user parts are not scanned, other files are left to their readers).
 *
 * Before every model request this plugin appends each image to its user message as an inline file part,
 * in memory only: nothing is written to the session, and an overflow replay (which keeps the text and
 * its metadata) gets the images again. A path must resolve inside the workspace. Images over 2000x2000
 * or 5 MB of base64 are downscaled with the same rule as OpenCode's native image normaliser. A file that
 * is not a PNG, JPEG, GIF or WebP image is left to its reader. An image that cannot be shown (over the
 * limit, already sent in this request, unreadable, undecodable, too large, missing or outside the workspace) gets an
 * `[Image not shown (reason)]` note instead, and the attachment note lists only the images actually attached.
 * At most `MAX_IMAGES` images are sent per request, each path once. The current turn keeps its first images: the
 * newest user message's (attachments, then @ paths, in order), then those `read` after it, oldest first. Earlier
 * messages fill the places left, newest first and each from its end, so their oldest images go first, the way LRM
 * replaces them. Encoded results are cached by path, modification time and size.
 * Images that `read` returned are stored in the session and re-sent by OpenCode; they count against the same
 * limit and duplicate check. One that is over the limit, repeats a file already in the request, or whose file is
 * gone or changed since the read (recorded in `tool.execute.after`) has its image removed from that request only,
 * with an `[Image not shown (reason): path]` note in the tool output; a kept one gets an `[Image: path]` line first.
 * A current-turn image left without a place is not viewed in the turn: its note tells the model to tell the user.
 * An earlier turn's image over the limit stays readable; reading it makes it an image of the current turn.
 * Each image is preceded by an `[Image: path]` label, so when LRM replaces an earlier image with a note to
 * save context, the model still knows which file to read again.
 *
 * The hook may run again over the same message objects; what each message already received is remembered, so
 * the limit, the duplicate check and the read guard stay correct. The compaction summary call (announced by
 * `experimental.session.compacting`) is skipped: it serializes images as text and must not replace the read
 * guard of the turn being compacted.
 *
 * A `read` of a current-turn image the session's latest model request showed (inlined into the newest user
 * message or kept from a `read` of this turn) is refused in `tool.execute.before`: the model sometimes reads it
 * anyway, which puts another copy into the stored history that every later request re-sends. Once the current
 * turn's images use every slot, a `read` of any image is refused too: it could never be shown in this turn. The
 * next user message starts a new turn with every slot free. Images of earlier user messages stay readable: LRM may
 * replace exactly those in an over-window request, which the plugin cannot see, and only ever before the
 * newest user message. Logs carry counts and reason codes only, never paths; they go to
 * OpenCode's own log (`$XDG_DATA_HOME/opencode/log/opencode.log`), whose default level drops DEBUG.
 */
import type { Plugin } from "@opencode-ai/plugin";
import { open, readFile, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, resolve, sep } from "node:path";

const METADATA_KEY = "superclaw_attachments";
const MAX_WIDTH = 2000;
const MAX_HEIGHT = 2000;
const MAX_BASE64_BYTES = 5 * 1024 * 1024;
const JPEG_QUALITIES = [80, 85, 70, 55, 40];
const CACHE_BYTES = 64 * 1024 * 1024;
// Matches the per-turn attachment limit; older images beyond it are not re-sent.
const MAX_IMAGES = 10;
// `@` then an absolute path ending in an image extension. The path may contain spaces: it runs to the first
// image extension not followed by another file-name character (a letter, digit, `_`, `-`, or `.` plus a
// letter or digit), so text written straight after it, such as Chinese, ends the path; never across another `@/`.
const MENTION = /@["'`]?(\/(?:(?!@\/)[^\n"'`])*?\.(?:png|jpe?g|gif|webp))(?![A-Za-z0-9_-]|\.[A-Za-z0-9])/gi;
const ATTACHED_MARKER = "\nThese images are attached directly to this message; view them there and do not read them again with `read`: ";
const MENTION_MARKER = "[The images named with @ in this message are attached directly to it; view them there and do not read them with `read`.]";
const READ_BLOCKED = "This image is already attached and visible to you in this turn. Answer from it; do not read it again.";
const READ_FULL = `At most ${MAX_IMAGES} images are viewed per turn, and this turn already has ${MAX_IMAGES}. Do not read more images; answer from the images shown and tell the user which images were not viewed and that they can be viewed in a later message.`;
// An image of the current turn without a place: not viewed in this turn, and reading it is refused.
const TURN_OVER_LIMIT = `more than ${MAX_IMAGES} images in this turn; only the first ${MAX_IMAGES} are viewed, so do not read it and tell the user it was not viewed`;
// Sessions whose latest-request injections are remembered for the read guard; oldest are dropped first.
const MAX_SESSIONS = 256;
// Attachments that are not usable images go to their readers without a note: a non-image file, or an image
// `read` can still normalise when this plugin has no decoder.
// Only image files count against the limit or get a duplicate note; anything else is left to its reader.
const IMAGE_PATH = /\.(?:png|jpe?g|gif|webp)$/i;
const LEFT_TO_READER = new Set<SkipCode>(["not_image", "no_decoder"]);
// A compaction call marks its session just before running the transform hook on the compacted messages.
const COMPACTION_WINDOW_MS = 10_000;
// Tool metadata recording the file an image `read` returned, so a later request can tell it changed.
const READ_STATE_KEY = "superclaw_image_source";
const DROP_REASONS = {
  duplicate: "shown elsewhere in this request",
  limit: `more than ${MAX_IMAGES} images in this request`,
  changed: "the file changed after it was read; read it again if you need it",
  missing: "the file is no longer available",
} as const;
type ReadDrop = keyof typeof DROP_REASONS;

type Image = { mime: string; url: string };
type Outcome = Image | { reason: string; code: SkipCode };
type SkipCode = "not_found" | "outside_workspace" | "not_file" | "unreadable" | "not_image" | "undecodable" | "too_large" | "no_decoder" | "limit" | "duplicate";
type Photon = typeof import("@silvia-odwyer/photon-node");
type Part = Record<string, unknown>;

const cache = new Map<string, { value: Outcome; bytes: number }>();
let cached = 0;
let photon: Promise<Photon | null> | undefined;

function loadPhoton(): Promise<Photon | null> {
  photon ??= import("@silvia-odwyer/photon-node").then((module) => module as Photon, () => null);
  return photon;
}

function sniff(data: Buffer): string | null {
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (/^GIF8[79]a$/.test(data.subarray(0, 6).toString("latin1"))) return "image/gif";
  if (data.subarray(0, 4).toString("latin1") === "RIFF" && data.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

async function encode(data: Buffer, mime: string): Promise<Outcome> {
  const base64 = data.toString("base64");
  const lib = await loadPhoton();
  // Without the decoder the size limits cannot be checked; leave the image to `read`, which normalises it.
  if (!lib) return { reason: "image decoder unavailable", code: "no_decoder" };
  let decoded: InstanceType<Photon["PhotonImage"]>;
  try {
    decoded = lib.PhotonImage.new_from_byteslice(new Uint8Array(data));
  } catch {
    return { reason: "the image cannot be decoded", code: "undecodable" };
  }
  try {
    const width = decoded.get_width();
    const height = decoded.get_height();
    if (width <= MAX_WIDTH && height <= MAX_HEIGHT && base64.length <= MAX_BASE64_BYTES)
      return { mime, url: `data:${mime};base64,${base64}` };
    const scale = Math.min(1, MAX_WIDTH / width, MAX_HEIGHT / height);
    let size = { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
    for (let attempt = 0; attempt < 32; attempt++) {
      const resized = lib.resize(decoded, size.width, size.height, lib.SamplingFilter.Lanczos3);
      try {
        const candidates = [
          { mime: "image/png", data: () => Buffer.from(resized.get_bytes()).toString("base64") },
          ...JPEG_QUALITIES.map((quality) => ({
            mime: "image/jpeg", data: () => Buffer.from(resized.get_bytes_jpeg(quality)).toString("base64"),
          })),
        ];
        for (const candidate of candidates) {
          const value = candidate.data();
          if (value.length <= MAX_BASE64_BYTES) return { mime: candidate.mime, url: `data:${candidate.mime};base64,${value}` };
        }
      } finally {
        resized.free();
      }
      if (size.width === 1 && size.height === 1) break;
      size = { width: Math.max(1, Math.floor(size.width * 0.75)), height: Math.max(1, Math.floor(size.height * 0.75)) };
    }
    return { reason: "too large to show", code: "too_large" };
  } finally {
    decoded.free();
  }
}

/** Reads, validates and encodes one workspace image; `real` is the resolved path when it exists. Never throws:
 * one file that cannot be read must not cost the other images of the request. */
async function workspaceImage(root: string, path: string): Promise<Outcome & { real?: string }> {
  let real: string;
  try {
    real = await realpath(path);
  } catch {
    return { reason: "not found", code: "not_found" };
  }
  if (real !== root && !real.startsWith(root + sep)) return { reason: "outside the workspace", code: "outside_workspace" };
  try {
    const info = await stat(real);
    if (!info.isFile()) return { reason: "not a file", code: "not_file" };
    const key = `${real}\0${info.mtimeMs}\0${info.size}`;
    const hit = cache.get(key);
    if (hit) return { ...hit.value, real };
    const data = await readFile(real);
    const mime = sniff(data);
    const value: Outcome = mime ? await encode(data, mime) : { reason: "not a PNG, JPEG, GIF or WebP image", code: "not_image" };
    const bytes = "url" in value ? value.url.length : 0;
    while (cached + bytes > CACHE_BYTES && cache.size) {
      const [oldest, entry] = cache.entries().next().value as [string, { bytes: number }];
      cache.delete(oldest);
      cached -= entry.bytes;
    }
    cache.set(key, { value, bytes });
    cached += bytes;
    return { ...value, real };
  } catch {
    // Permission denied, removed while reading, or a decoder failure: not cached, so a later request retries.
    return { reason: "the file cannot be read", code: "unreadable" };
  }
}

/** `@/abs/path.png` mentions of PNG, JPEG, GIF or WebP files in the user's own text. */
function mentions(parts: Part[]): string[] {
  return parts.flatMap((part) => part.type === "text" && part.synthetic !== true && typeof part.text === "string"
    ? [...part.text.matchAll(MENTION)].flatMap((match) => {
      const path = match[1] ?? "";
      return path && isAbsolute(path) ? [path] : [];
    })
    : []);
}

function isImageAttachment(attachment: Part): boolean {
  return typeof attachment.mime === "string" && attachment.mime.toLowerCase().startsWith("image/");
}

type Source = { mtimeMs: number; size: number };

/** Whether native `read` returns this file as an image: like it, by the file's leading bytes, else by the extension
 * of the path the model asked for (a `.png` symlink to a file with another name still reads as an image). */
async function readsAsImage(real: string, requested: string): Promise<boolean> {
  const header = Buffer.alloc(12);
  const file = await open(real, "r").catch(() => null);
  if (file) {
    try {
      await file.read(header, 0, header.length, 0);
    } catch {
      // Unreadable: native read fails too, so only the name is left to decide.
    } finally {
      await file.close();
    }
  }
  return sniff(header) !== null || IMAGE_PATH.test(requested);
}

/** The file a stored `read` result showed, as `tool.execute.after` recorded it. */
function recordedSource(state: Record<string, unknown>): Source | undefined {
  const recorded = (state.metadata as Record<string, unknown> | undefined)?.[READ_STATE_KEY] as Partial<Source> | undefined;
  return typeof recorded?.mtimeMs === "number" && typeof recorded.size === "number"
    ? { mtimeMs: recorded.mtimeMs, size: recorded.size } : undefined;
}

/** Why an image `read` stored is not re-sent: the file is gone or changed since the read, else null. */
async function readSourceChange(path: string, recorded: unknown): Promise<ReadDrop | null> {
  const info = await stat(path).catch(() => null);
  if (!info) return "missing";
  if (!recorded || typeof recorded !== "object") return null;
  const { mtimeMs, size } = recorded as { mtimeMs?: unknown; size?: unknown };
  return mtimeMs === info.mtimeMs && size === info.size ? null : "changed";
}

const AttachmentImages: Plugin = async ({ directory, client }) => {
  let root: string | undefined;
  // Per session, from its latest model request: resolved paths of the current turn's images it showed (inlined into
  // the newest user message or kept from a `read` of this turn), and whether they used every slot. A kept read
  // records the file it showed, so a read after the file changed is not mistaken for a repeat.
  // `left` counts the places still free for the turn; each image read the guard lets through takes one, and
  // `pending` holds its path, so reads issued together in one step cannot all pass on the same count.
  const latest = new Map<string, { shown: Map<string, Source | undefined>; left: number; pending: Set<string>;
    readQueue: Promise<void> }>();
  // Per message object: what was inlined into it, so a second run over the same objects restores the state.
  const handled = new WeakMap<object, { keys: string[]; shown: string[]; reals: string[] }>();
  // Per stored `read` tool part object: whether its image was kept, so a second run decides the same way.
  const handledReads = new WeakMap<object, { kept: boolean }>();
  // Sessions whose next transform is a compaction summary request, with the time it was announced.
  const compacting = new Map<string, number>();
  const log = (level: "info", message: string, extra: Record<string, unknown>) =>
    client?.app?.log({ body: { service: "superclaw-attachment-images", level, message, extra } }).catch(() => undefined);
  return {
    "experimental.session.compacting": async (input) => {
      compacting.set(input.sessionID, Date.now());
    },
    "experimental.chat.messages.transform": async (_input, output) => {
      const newestUser = [...output.messages].reverse().find((message) => message.info.role === "user");
      const sessionID = newestUser?.info.sessionID;
      const announced = sessionID === undefined ? undefined : compacting.get(sessionID);
      if (sessionID !== undefined && announced !== undefined) {
        compacting.delete(sessionID);
        // The summary request serializes images as text and must not replace the read guard of the turn.
        if (Date.now() - announced <= COMPACTION_WINDOW_MS) return;
      }
      // Forget the previous request's images first, so a run that does not finish never guards stale images.
      if (sessionID) latest.delete(sessionID);
      root ??= await realpath(directory);
      const seen = new Set<string>();
      // Paths whose image this request actually carries; a later copy of one of them is noted as a duplicate.
      const sentPaths = new Set<string>();
      let sent = 0;
      const skipped: Record<string, number> = {};
      const skip = (code: SkipCode) => { skipped[code] = (skipped[code] ?? 0) + 1; };
      const guarded = new Map<string, Source | undefined>();
      // Places the current turn's images use; set once they are all placed.
      let turnUsed: number | undefined;
      const real = (path: string) => realpath(path).catch(() => path);
      let inlinedNewest = 0;
      const readKept = { count: 0 };
      const readRemoved: Record<string, number> = {};

      /** Applies the same limit and duplicate check to images `read` stored in this assistant message; `inTurn` is
       * true after the newest user message. */
      const readImages = async (message: (typeof output.messages)[number], inTurn: boolean) => {
        const parts = message.parts as unknown as Part[];
        // In order within the current turn (first come, first served); last first in earlier messages, so the oldest
        // reads go first, the same way LRM replaces them.
        for (const raw of inTurn ? parts : [...parts].reverse()) {
          if (raw.type !== "tool" || raw.tool !== "read") continue;
          const state = raw.state as Record<string, unknown> | undefined;
          if (state?.status !== "completed") continue;
          // A compacted tool result is sent without its attachments anyway.
          if ((state.time as Record<string, unknown> | undefined)?.compacted) continue;
          const attachments = Array.isArray(state.attachments) ? (state.attachments as Part[]) : [];
          if (!attachments.some(isImageAttachment)) continue;
          const input = (state.input ?? {}) as Record<string, unknown>;
          const requested = input.filePath ?? input.file_path;
          if (typeof requested !== "string" || !requested) continue;
          const path = isAbsolute(requested) ? resolve(requested) : resolve(root!, requested);
          const previous = handledReads.get(raw);
          if (previous) {
            // The hook ran on this object before: its decision is already applied.
            seen.add(path);
            if (previous.kept) {
              sentPaths.add(path);
              sent++;
              readKept.count++;
              if (inTurn) guarded.set(await real(path), recordedSource(state));
            }
            continue;
          }
          const duplicate = sentPaths.has(path);
          seen.add(path);
          const drop = duplicate ? "duplicate"
            : sent >= MAX_IMAGES ? "limit"
            : await readSourceChange(path, (state.metadata as Record<string, unknown> | undefined)?.[READ_STATE_KEY]);
          handledReads.set(raw, { kept: !drop });
          const text = typeof state.output === "string" ? state.output : "";
          if (!drop) {
            sentPaths.add(path);
            sent++;
            readKept.count++;
            if (inTurn) guarded.set(await real(path), recordedSource(state));
            raw.state = { ...state, output: `[Image: ${path}]\n${text}` };
            continue;
          }
          readRemoved[drop] = (readRemoved[drop] ?? 0) + 1;
          const reason = drop === "limit" && inTurn ? TURN_OVER_LIMIT : DROP_REASONS[drop];
          raw.state = {
            ...state,
            attachments: attachments.filter((attachment) => !isImageAttachment(attachment)),
            output: `${text}\n[Image not shown (${reason}): ${path}]`,
          };
        }
      };

      // The current turn first, in the order its images arrived, so the turn keeps its first images: the newest user
      // message (attachments, then @ paths), then the images `read` after it, oldest first. Then earlier messages,
      // newest first, in the places left.
      const start = newestUser ? output.messages.lastIndexOf(newestUser) : output.messages.length;
      const turn = output.messages.slice(start + 1);
      const earlier = output.messages.slice(0, Math.max(start, 0)).reverse();
      const ordered = [...(newestUser ? [newestUser] : []), ...turn, ...earlier];
      const inCurrentTurn = new Set<object>(ordered.slice(0, ordered.length - earlier.length));
      for (const message of ordered) {
        if (turnUsed === undefined && !inCurrentTurn.has(message)) turnUsed = sent;
        if (message.info.role === "assistant") {
          await readImages(message, inCurrentTurn.has(message));
          continue;
        }
        if (message.info.role !== "user") continue;
        const parts = message.parts as unknown as Part[];
        const previous = handled.get(message);
        if (previous) {
          // The hook ran on these objects before: count what is already inlined instead of adding it again.
          for (const key of previous.keys) seen.add(key);
          for (const key of previous.shown) sentPaths.add(key);
          for (const real of previous.reals) {
            if (message !== newestUser) continue;
            inlinedNewest++;
            // An inlined image is read afresh by every request, so a changed file shows up without a read.
            guarded.set(real, undefined);
          }
          sent += previous.reals.length;
          continue;
        }
        // Injected parts without a record (a copy of an earlier run): never inject a second time.
        if (parts.some((part) => typeof part.id === "string" && part.id.includes("-image-"))) continue;
        const record = { keys: [] as string[], shown: [] as string[], reals: [] as string[] };
        handled.set(message, record);
        const base = { sessionID: message.info.sessionID, messageID: message.info.id };
        const overLimit = message === newestUser ? TURN_OVER_LIMIT : DROP_REASONS.limit;
        const inlined = (path: string, real: string | undefined) => {
          const key = resolve(path);
          sentPaths.add(key);
          record.shown.push(key);
          if (!real) return;
          record.reals.push(real);
          if (message !== newestUser) return;
          inlinedNewest++;
          guarded.set(real, undefined);
        };
        // The label stays when LRM replaces the image after it, so the model knows which file to read again.
        const labelled = (id: string, path: string, image: Image, filename: string): Part[] => [
          { ...base, id: `${id}-label`, type: "text", synthetic: true, text: `[Image: ${path}]` },
          { ...base, id, type: "file", mime: image.mime, filename, url: image.url },
        ];

        // Every image this message names, in its own order: the attachments, then the @ paths.
        type Item = { path: string; attachment?: { part: Part; index: number; position: number; relative: string };
          image?: Image; note?: string };
        const items: Item[] = [];
        for (let index = 0; index < parts.length; index++) {
          const part = parts[index]!;
          if (part.type !== "text" || part.synthetic !== true) continue;
          const paths = (part.metadata as Record<string, unknown> | undefined)?.[METADATA_KEY];
          if (!Array.isArray(paths)) continue;
          for (const [position, relative] of paths.entries()) {
            if (typeof relative === "string") items.push({ path: join(root, relative), attachment: { part, index, position, relative } });
          }
        }
        for (const path of mentions(parts)) items.push({ path });
        // Places go front first in the current turn, which keeps a message's first images; back first in earlier
        // messages, so their oldest images go first, the same way LRM replaces them.
        for (const item of inCurrentTurn.has(message) ? items : [...items].reverse()) {
          const key = resolve(item.path);
          if (seen.has(key)) {
            // A path already in this request is not sent again; say so when that copy was sent.
            if (sentPaths.has(key) && IMAGE_PATH.test(item.path)) {
              item.note = `[Image not shown (${DROP_REASONS.duplicate}): ${key}]`;
              skip("duplicate");
            }
            continue;
          }
          seen.add(key);
          record.keys.push(key);
          if (sent >= MAX_IMAGES) {
            // Only image files count against the limit; any other attachment is left to its reader.
            if (!item.attachment || IMAGE_PATH.test(item.attachment.relative)) {
              item.note = `[Image not shown (${overLimit}): ${item.path}]`;
              skip("limit");
            }
            continue;
          }
          const outcome = await workspaceImage(root, item.path);
          if (!("url" in outcome)) {
            // An attachment that is not a usable image goes to its reader without a note.
            if (!item.attachment || !LEFT_TO_READER.has(outcome.code)) {
              item.note = `[Image not shown (${outcome.reason}): ${item.path}]`;
              skip(outcome.code);
            }
            continue;
          }
          item.image = outcome;
          inlined(item.path, outcome.real);
          sent++;
        }

        // The images and notes go back in the message's own order. `note` is the attachment text that announces
        // the images; it changes only when they are inserted.
        const additions: { after: number; parts: Part[]; note?: Part; names?: string[] }[] = [];
        const byPart = new Map<Part, Item[]>();
        for (const item of items) {
          if (item.attachment) byPart.set(item.attachment.part, [...(byPart.get(item.attachment.part) ?? []), item]);
        }
        for (const [part, attached] of byPart) {
          const images = attached.flatMap(({ image, path, attachment }) => image && attachment
            ? labelled(`${String(part.id)}-image-${attachment.position}`, path, image, basename(attachment.relative)) : []);
          const names = attached.flatMap(({ image, path }) => image ? [path] : []);
          const notes = attached.flatMap(({ note }) => note ? [note] : []);
          if (notes.length) images.push({ ...base, id: `${String(part.id)}-image-skipped`, type: "text", synthetic: true, text: notes.join("\n") });
          if (!images.length) continue;
          additions.push({ after: attached[0]!.attachment!.index, parts: images, ...(names.length ? { note: part, names } : {}) });
        }
        const named = items.filter((item) => !item.attachment);
        const images = named.flatMap(({ image, path }) => image ? [{ image, path }] : [])
          .flatMap(({ image, path }, index) => labelled(`${message.info.id}-image-mention-${index}`, path, image, basename(path)));
        const notes = named.flatMap(({ note }) => note ? [note] : []);
        const tail: Part[] = [];
        if (images.length) tail.push({ ...base, id: `${message.info.id}-image-mention-note`, type: "text", synthetic: true, text: MENTION_MARKER }, ...images);
        if (notes.length) tail.push({ ...base, id: `${message.info.id}-image-mention-skipped`, type: "text", synthetic: true, text: notes.join("\n") });
        if (tail.length) additions.push({ after: parts.length - 1, parts: tail });

        // Insert from the end so earlier indexes stay valid.
        for (const { after, parts: added, note, names } of additions.sort((a, b) => b.after - a.after)) {
          message.parts.splice(after + 1, 0, ...(added as unknown as typeof message.parts));
          if (note && names) note.text = `${String(note.text)}${ATTACHED_MARKER}${names.join(", ")}`;
        }
      }
      turnUsed ??= sent;
      if (sessionID) {
        latest.set(sessionID, { shown: guarded, left: Math.max(0, MAX_IMAGES - turnUsed), pending: new Set(), readQueue: Promise.resolve() });
        while (latest.size > MAX_SESSIONS) latest.delete(latest.keys().next().value as string);
      }
      const skippedCount = Object.values(skipped).reduce((sum, n) => sum + n, 0);
      const readRemovedCount = Object.values(readRemoved).reduce((sum, n) => sum + n, 0);
      if (sent || skippedCount || readRemovedCount) {
        await log("info", "image.injected", { session_id: sessionID, injected: sent - readKept.count,
          latest_message: inlinedNewest, skipped: skippedCount, skipped_reasons: skipped,
          read_kept: readKept.count, read_removed: readRemovedCount, read_removed_reasons: readRemoved });
      }
    },
    "tool.execute.after": async (input, output) => {
      if (input.tool !== "read") return;
      const result = output as unknown as { attachments?: Part[]; metadata?: Record<string, unknown> };
      if (!Array.isArray(result.attachments) || !result.attachments.some(isImageAttachment)) return;
      const args = (input.args ?? {}) as Record<string, unknown>;
      const requested = args.filePath ?? args.file_path;
      if (typeof requested !== "string" || !requested) return;
      root ??= await realpath(directory);
      try {
        const info = await stat(isAbsolute(requested) ? requested : resolve(root, requested));
        result.metadata = { ...(result.metadata ?? {}), [READ_STATE_KEY]: { mtimeMs: info.mtimeMs, size: info.size } };
      } catch {
        // Gone already: the next request notices it is missing.
      }
    },
    "tool.execute.before": async (input, output) => {
      if (input.tool !== "read") return;
      const guard = latest.get(input.sessionID);
      if (!guard) return;
      const args = (output.args ?? {}) as Record<string, unknown>;
      const requested = args.filePath ?? args.file_path;
      if (typeof requested !== "string" || !requested) return;
      // Queue before the first await so filesystem completion order cannot decide who gets a place.
      // Only guard checks are serialized; native reads and other sessions remain independent.
      const check = guard.readQueue.then(async () => {
        root ??= await realpath(directory);
        let real: string;
        try {
          real = await realpath(isAbsolute(requested) ? requested : resolve(root, requested));
        } catch {
          return;
        }
        let changed = false;
        if (guard.shown.has(real)) {
          // A changed read image replaces its stale copy without taking another place.
          const source = guard.shown.get(real);
          const info = source ? await stat(real).catch(() => null) : null;
          changed = Boolean(source && info && (info.mtimeMs !== source.mtimeMs || info.size !== source.size));
        }
        const image = changed || guard.shown.has(real) || await readsAsImage(real, requested);
        if (!image) return;
        const reason = guard.pending.has(real) || (guard.shown.has(real) && !changed) ? "shown"
          : !changed && guard.left <= 0 ? "limit" : null;
        if (!reason) {
          guard.pending.add(real);
          if (!changed) guard.left--;
          return;
        }
        await log("info", "image.read_blocked", { session_id: input.sessionID, call_id: input.callID, reason });
        throw new Error(reason === "shown" ? READ_BLOCKED : READ_FULL);
      });
      // Reject this caller without poisoning the queue for subsequent checks.
      guard.readQueue = check.then(() => undefined, () => undefined);
      return check;
    },
  };
};

export default AttachmentImages;
