// SPDX-License-Identifier: Apache-2.0
import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { chmod, mkdir, mkdtemp, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PhotonImage } from "@silvia-odwyer/photon-node";
import { loadPlugin } from "../harness";

async function workspace(files: Record<string, Buffer | string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "attachment-images-"));
  await mkdir(join(root, "uploads"));
  for (const [path, data] of Object.entries(files)) await writeFile(join(root, path), data);
  return root;
}

function png(width: number, height: number): Buffer {
  const image = new PhotonImage(new Uint8Array(width * height * 4).fill(180), width, height);
  try {
    return Buffer.from(image.get_bytes());
  } finally {
    image.free();
  }
}

function userMessage(paths: string[]) {
  return {
    info: { role: "user", id: "msg_1", sessionID: "ses_1" },
    parts: [
      { id: "prt_1", type: "text", text: "describe" },
      { id: "prt_2", type: "text", synthetic: true, metadata: { superclaw_attachments: paths }, text: "[Attached files]" },
    ],
  };
}

async function transform(directory: string, messages: ReturnType<typeof userMessage>[]): Promise<void> {
  const hooks = await loadPlugin("30_superclaw_attachment_images.ts", { directory });
  await hooks["experimental.chat.messages.transform"]?.({}, { messages } as never);
}

function size(url: string): [number, number] {
  const image = PhotonImage.new_from_byteslice(new Uint8Array(Buffer.from(url.split(",")[1] ?? "", "base64")));
  try {
    return [image.get_width(), image.get_height()];
  } finally {
    image.free();
  }
}

describe("attachment images", () => {
  test("an attached image is inlined after the attachment note under its path, and other files are left to their readers", async () => {
    const root = await workspace({ "uploads/chart.png": png(320, 200), "uploads/notes.txt": "plain text" });
    const message = userMessage(["uploads/chart.png", "uploads/notes.txt"]);
    await transform(root, [message]);
    expect(message.parts.map((part) => part.type)).toEqual(["text", "text", "text", "file"]);
    // The label survives LRM replacing the image, so the model can still tell which file to read again.
    expect(message.parts[2]).toMatchObject({ synthetic: true, text: `[Image: ${join(root, "uploads/chart.png")}]` });
    expect(message.parts[3]).toMatchObject({ mime: "image/png", filename: "chart.png", messageID: "msg_1", sessionID: "ses_1" });
    expect(size(String((message.parts[3] as { url?: string }).url))).toEqual([320, 200]);
    expect(message.parts[1]?.text).toContain("attached directly to this message");
  });

  test("an image over 2000 pixels is downscaled to fit, keeping its aspect ratio", async () => {
    const root = await workspace({ "uploads/wide.png": png(3000, 1500) });
    const message = userMessage(["uploads/wide.png"]);
    await transform(root, [message]);
    expect(size(String((message.parts[3] as { url?: string }).url))).toEqual([2000, 1000]);
  });

  test("running the hook again on the same messages does not inject twice", async () => {
    const root = await workspace({ "uploads/chart.png": png(64, 64) });
    const message = userMessage(["uploads/chart.png"]);
    const hooks = await loadPlugin("30_superclaw_attachment_images.ts", { directory: root });
    for (let i = 0; i < 2; i++) await hooks["experimental.chat.messages.transform"]?.({}, { messages: [message] } as never);
    expect(message.parts.filter((part) => part.type === "file")).toHaveLength(1);
    expect(message.parts[1]?.text.match(/attached directly/g)).toHaveLength(1);
  });

  test("a non-image file is left to its reader; a missing image gets a note and no attached claim", async () => {
    const root = await workspace({ "uploads/fake.png": "not an image" });
    const message = userMessage(["uploads/fake.png", "uploads/gone.png"]);
    await transform(root, [message]);
    expect(message.parts.filter((part) => part.type === "file")).toHaveLength(0);
    expect(message.parts[1]?.text).toBe("[Attached files]");
    const note = message.parts.find((part) => part.text?.startsWith("[Image not shown"))?.text ?? "";
    expect(note).toContain("(not found)");
    expect(note).toContain("gone.png");
    expect(note).not.toContain("fake.png");
  });

  test("the attachment note lists only the images attached; an image skipped by the limit gets its own note", async () => {
    const images = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`uploads/${i}.png`, png(8, 8)]));
    const root = await workspace(images);
    const message = userMessage(Array.from({ length: 11 }, (_, i) => `uploads/${i}.png`));
    await transform(root, [message]);
    expect(message.parts.filter((part) => part.type === "file")).toHaveLength(10);
    const marker = message.parts[1]?.text ?? "";
    expect(marker).toContain(join(root, "uploads/9.png"));
    expect(marker).not.toContain(join(root, "uploads/10.png"));
    const note = message.parts.find((part) => part.text?.startsWith("[Image not shown"))?.text ?? "";
    expect(note).toContain("more than 10 images");
    // An image of the current turn without a place is not viewed: the model is told not to read it and to say so.
    expect(note).toContain("do not read it and tell the user it was not viewed");
    expect(note).toContain(join(root, "uploads/10.png"));
  });
});

type Message = { info: { role: string; id: string; sessionID: string }; parts: { id: string; type: string; text?: string; synthetic?: boolean; url?: string }[] };
const said = (id: string, text: string, role = "user"): Message => ({ info: { role, id, sessionID: "ses_1" }, parts: [{ id: `${id}_t`, type: "text", text }] });
const files = (message: Message) => message.parts.filter((part) => part.type === "file");
const notes = (message: Message) => message.parts.filter((part) => part.synthetic && part.text?.startsWith("[Image not shown")).map((part) => part.text).join("\n");
async function run(root: string, messages: Message[]) {
  const hooks = await loadPlugin("30_superclaw_attachment_images.ts", { directory: root });
  await hooks["experimental.chat.messages.transform"]?.({}, { messages } as never);
}

describe("@-named workspace images", () => {
  test("an @/workspace path in the user's text is inlined; trailing punctuation is ignored", async () => {
    const root = await workspace({ "uploads/photo.png": png(40, 30) });
    const message = said("msg_1", `what is in @${join(root, "uploads/photo.png")}?`);
    await run(root, [message]);
    expect(files(message)).toHaveLength(1);
    expect(size(String(files(message)[0]?.url))).toEqual([40, 30]);
    expect(message.parts.some((part) => part.text?.includes("named with @"))).toBe(true);
  });

  test("assistant text and synthetic text are never scanned for @ paths", async () => {
    const root = await workspace({ "uploads/photo.png": png(8, 8) });
    const path = `@${join(root, "uploads/photo.png")}`;
    const synthetic: Message = { info: { role: "user", id: "msg_1", sessionID: "ses_1" }, parts: [{ id: "p", type: "text", synthetic: true, text: path }] };
    const assistant = said("msg_2", path, "assistant");
    await run(root, [synthetic, assistant]);
    expect([...files(synthetic), ...files(assistant)]).toEqual([]);
  });

  test("a path with spaces or Chinese characters is found up to its image extension", async () => {
    const root = await workspace({});
    await mkdir(join(root, "Photos/2026-07 兰州"), { recursive: true });
    await writeFile(join(root, "Photos/2026-07 兰州/牛肉 面.JPG"), png(8, 8));
    const message = said("msg_1", `这张 @${join(root, "Photos/2026-07 兰州/牛肉 面.JPG")}，里面是什么？`);
    await run(root, [message]);
    expect(files(message)).toHaveLength(1);
    expect(notes(message)).toBe("");
  });

  test("Chinese text written straight after the extension, without a space, ends the path", async () => {
    const root = await workspace({ "uploads/waybill.png": png(8, 8), "uploads/chart.png": png(8, 8) });
    // An ASCII letter straight after `.png` could still be part of a name (`chart.pngx`), so it is not split there.
    const message = said("msg_1", `读一下@${join(root, "uploads/waybill.png")}这个图片，再看@${join(root, "uploads/chart.png")}和 @${join(root, "uploads/chart.pngx")}`);
    await run(root, [message]);
    expect(files(message).map((part) => (part as { filename?: string }).filename)).toEqual(["waybill.png", "chart.png"]);
    expect(notes(message)).toBe("");
  });

  test("an @ path that is not a PNG, JPEG, GIF or WebP name is ignored and left to its reader", async () => {
    const root = await workspace({ "uploads/report.pdf": "%PDF-1.4", "uploads/photo.bmp": "BM" });
    const message = said("msg_1", `see @${join(root, "uploads/report.pdf")} and @${join(root, "uploads/photo.bmp")} and @${root}/uploads/`);
    const before = message.parts.length;
    await run(root, [message]);
    expect(message.parts).toHaveLength(before);
  });

  test("a non-image @ path does not swallow the image path named after it", async () => {
    const root = await workspace({ "uploads/report.pdf": "%PDF-1.4", "uploads/chart.png": png(8, 8) });
    const message = said("msg_1", `compare @${join(root, "uploads/report.pdf")} with @${join(root, "uploads/chart.png")}`);
    await run(root, [message]);
    expect(files(message)).toMatchObject([{ filename: "chart.png" }]);
  });

  test("an @ path outside the workspace, through a symlink, missing or not an image gets a note instead", async () => {
    const outside = await workspace({ "uploads/secret.png": png(8, 8) });
    const root = await workspace({ "uploads/fake.png": "not an image" });
    await symlink(join(outside, "uploads/secret.png"), join(root, "uploads/link.png"));
    const message = said("msg_1", ["secret", "link", "gone", "fake"].map((name, i) =>
      `@${i === 0 ? join(outside, "uploads/secret.png") : join(root, `uploads/${name}.png`)}`).join(" "));
    await run(root, [message]);
    expect(files(message)).toEqual([]);
    expect(notes(message).match(/outside the workspace/g)).toHaveLength(2);
    expect(notes(message)).toContain("(not found)");
    expect(notes(message)).toContain("not a PNG, JPEG, GIF or WebP image");
  });

  test("an image named again in a later turn is sent once, with the newest message, and noted where it is not", async () => {
    const root = await workspace({ "uploads/photo.png": png(8, 8) });
    const first = userMessage(["uploads/photo.png"]) as unknown as Message;
    const later = said("msg_2", `again @${join(root, "uploads/photo.png")}`);
    await run(root, [first, later]);
    expect(files(first)).toEqual([]);
    expect(notes(first)).toContain(`[Image not shown (shown elsewhere in this request): ${join(root, "uploads/photo.png")}]`);
    expect(files(later)).toHaveLength(1);
    expect(notes(later)).toBe("");
  });

  test("a repeat of an image that could not be sent gets no duplicate note, only its own reason once", async () => {
    const root = await workspace({});
    const missing = join(root, "uploads/gone.png");
    const first = said("msg_1", `@${missing}`);
    const later = said("msg_2", `@${missing}`);
    await run(root, [first, later]);
    expect(notes(later)).toContain("(not found)");
    expect(notes(first)).toBe("");
  });

  test("at most ten images are sent per request, keeping the newest", async () => {
    const images = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`uploads/${i}.png`, png(8, 8)]));
    const root = await workspace(images);
    const messages = Array.from({ length: 12 }, (_, i) => said(`msg_${i}`, `@${join(root, `uploads/${i}.png`)}`));
    await run(root, messages);
    expect(messages.slice(2).every((message) => files(message).length === 1)).toBe(true);
    expect(messages.slice(0, 2).flatMap(files)).toEqual([]);
    expect(notes(messages[0]!)).toContain("more than 10 images");
    // An earlier message's image only lost its place to newer ones and may still be read.
    expect(notes(messages[0]!)).not.toContain("do not read");
  });
});

describe("read guard and logs", () => {
  async function hooksFor(root: string) {
    const logs: { level: string; message: string; extra?: Record<string, unknown> }[] = [];
    const hooks = await loadPlugin("30_superclaw_attachment_images.ts", {
      directory: root, client: { app: { log: async ({ body }: { body: (typeof logs)[number] }) => { logs.push(body); } } } as never,
    });
    const transform = (messages: Message[]) => hooks["experimental.chat.messages.transform"]?.({}, { messages } as never);
    const read = (filePath: string, sessionID = "ses_1") =>
      hooks["tool.execute.before"]?.({ tool: "read", sessionID, callID: "call_1" } as never, { args: { filePath } } as never);
    const compacting = (sessionID = "ses_1") =>
      hooks["experimental.session.compacting"]?.({ sessionID }, { context: [], prompt: undefined });
    return { logs, transform, read, compacting };
  }

  test("a read of an image inlined into the latest user message is refused, in any path form", async () => {
    const root = await workspace({ "uploads/photo.png": png(8, 8) });
    const { transform, read, logs } = await hooksFor(root);
    await transform([said("msg_1", `look @${join(root, "uploads/photo.png")}`)]);
    for (const path of [join(root, "uploads/photo.png"), "uploads/photo.png", join(root, "uploads/../uploads/photo.png")]) {
      await expect(read(path)).rejects.toThrow(/already attached/);
    }
    expect(logs.filter((log) => log.message === "image.read_blocked")).toHaveLength(3);
  });

  test("a message over the limit keeps its first images, and the full turn reads no further image", async () => {
    const images = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`uploads/${i}.png`, png(8, 8)]));
    const root = await workspace({ ...images, "uploads/other.png": png(8, 8), "uploads/notes.txt": "x" });
    const { transform, read, logs } = await hooksFor(root);
    const message = said("msg_1", Array.from({ length: 12 }, (_, i) => `@${join(root, `uploads/${i}.png`)}`).join(" "));
    await transform([message]);
    expect(files(message)).toHaveLength(10);
    for (const name of ["10", "11", "other"]) await expect(read(join(root, `uploads/${name}.png`))).rejects.toThrow(/per turn/);
    await expect(read(join(root, "uploads/0.png"))).rejects.toThrow(/already attached/);
    // Native read returns an image by its bytes, or by the requested name: a .png link to another name, or PNG bytes
    // under another extension, read as images too.
    await writeFile(join(root, "uploads/unseen.data"), png(8, 8));
    await symlink(join(root, "uploads/unseen.data"), join(root, "uploads/unseen.png"));
    for (const name of ["unseen.png", "unseen.data"]) await expect(read(join(root, `uploads/${name}`))).rejects.toThrow(/per turn/);
    await expect(read(join(root, "uploads/notes.txt"))).resolves.toBeUndefined();
    await expect(read(join(root, "uploads/10.png"), "ses_other")).resolves.toBeUndefined();
    expect(logs.filter((log) => log.message === "image.read_blocked").map((log) => log.extra?.reason))
      .toEqual(["limit", "limit", "limit", "shown", "limit", "limit"]);
  });

  test("images read in a turn use the places its message left and stay; once full, the next turn may read again", async () => {
    const images = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`uploads/${i}.png`, png(8, 8)]));
    const root = await workspace({ ...images, "uploads/a.png": png(8, 8), "uploads/b.png": png(8, 8), "uploads/c.png": png(8, 8) });
    const { transform, read } = await hooksFor(root);
    const message = () => said("msg_1", Array.from({ length: 8 }, (_, i) => `@${join(root, `uploads/${i}.png`)}`).join(" "));
    await transform([message()]);
    for (const name of ["a", "b"]) await expect(read(join(root, `uploads/${name}.png`))).resolves.toBeUndefined();
    const current = message();
    const readA = readMessage("msg_2", join(root, "uploads/a.png"));
    const readB = readMessage("msg_3", join(root, "uploads/b.png"));
    await transform([current, readA, readB]);
    expect([files(current).length, readState(readA).attachments.length, readState(readB).attachments.length]).toEqual([8, 1, 1]);
    await expect(read(join(root, "uploads/c.png"))).rejects.toThrow(/per turn/);
    await expect(read(join(root, "uploads/a.png"))).rejects.toThrow(/already attached/);
    // A new user message starts a new turn with every place free.
    await transform([message(), readMessage("msg_2", join(root, "uploads/a.png")), readMessage("msg_3", join(root, "uploads/b.png")),
      said("msg_4", "and now?")]);
    await expect(read(join(root, "uploads/c.png"))).resolves.toBeUndefined();
  });

  test("reads issued together in one step share the places left: the extra ones and repeats are refused", async () => {
    const images = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`uploads/${i}.png`, png(8, 8)]));
    const root = await workspace({ ...images, "uploads/a.png": png(8, 8), "uploads/b.png": png(8, 8), "uploads/c.png": png(8, 8) });
    const { transform, read } = await hooksFor(root);
    const message = () => said("msg_1", Array.from({ length: 8 }, (_, i) => `@${join(root, `uploads/${i}.png`)}`).join(" "));
    await transform([message()]);
    // One step reads three new images and one of them twice; two places are left.
    const otherMessage = message();
    otherMessage.info.sessionID = "ses_other";
    await transform([otherMessage]);
    // Hold the first path lookup: later calls must not take its place while it is awaiting I/O.
    const realpath = fs.realpath;
    let release!: () => void; // Assigned synchronously by the Promise executor before the hook runs.
    let entered!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const lookups: string[] = [];
    const lookup = spyOn(fs, "realpath").mockImplementation(async (path, options) => {
      lookups.push(String(path));
      if (lookups.length === 1) {
        entered();
        await held;
      }
      return realpath(path, options);
    });
    const pending = Promise.allSettled(["a", "b", "c", "a"].map((name) => read(join(root, `uploads/${name}.png`))));
    let results: Awaited<typeof pending>;
    try {
      await started;
      expect(lookups).toEqual([join(root, "uploads/a.png")]);
      // Another active session must finish even while this session's first check is held.
      await expect(read(join(root, "uploads/c.png"), "ses_other")).resolves.toBeUndefined();
    } finally {
      release();
      results = await pending;
      lookup.mockRestore();
    }
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled", "rejected", "rejected"]);
    expect(String((results[2] as PromiseRejectedResult).reason)).toMatch(/per turn/);
    expect(String((results[3] as PromiseRejectedResult).reason)).toMatch(/already attached/);
    // Both rejections leave the queue usable; non-images still bypass the image limit.
    await writeFile(join(root, "uploads/notes.txt"), "plain text");
    await expect(read(join(root, "uploads/notes.txt"))).resolves.toBeUndefined();
    // The next request counts what the step stored; both kept reads fill the turn.
    await transform([message(), readMessage("msg_2", join(root, "uploads/a.png")), readMessage("msg_3", join(root, "uploads/b.png"))]);
    await expect(read(join(root, "uploads/c.png"))).rejects.toThrow(/per turn/);
  });

  test("an earlier message over the places left loses its first images, the same way LRM replaces them", async () => {
    const images = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`uploads/${i + 1}.png`, png(8, 8)]));
    const root = await workspace({ ...images, "uploads/a.png": png(8, 8) });
    const { transform } = await hooksFor(root);
    const older = said("msg_1", Array.from({ length: 10 }, (_, i) => `@${join(root, `uploads/${i + 1}.png`)}`).join(" "));
    const readA = readMessage("msg_3", join(root, "uploads/a.png"));
    await transform([older, said("msg_2", "and a?"), readA]);
    expect(readState(readA).attachments).toHaveLength(1);
    // Images 2 to 10 keep their places, still in the message's own order; image 1 gets the note.
    expect(older.parts.filter((part) => part.text?.startsWith("[Image: ")).map((part) => part.text))
      .toEqual(Array.from({ length: 9 }, (_, i) => `[Image: ${join(root, `uploads/${i + 2}.png`)}]`));
    expect(notes(older)).toBe(`[Image not shown (more than 10 images in this request): ${join(root, "uploads/1.png")}]`);
  });

  test("of the images an earlier step read together, the first read loses its place first", async () => {
    const images = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`uploads/${i}.png`, png(8, 8)]));
    const root = await workspace({ ...images, "uploads/r1.png": png(8, 8), "uploads/r2.png": png(8, 8) });
    const { transform } = await hooksFor(root);
    // One earlier assistant step that read two images in parallel.
    const step = readMessage("msg_1", join(root, "uploads/r1.png"));
    step.parts.push({ ...readMessage("msg_1", join(root, "uploads/r2.png")).parts[0]!, id: "msg_1_tool2" });
    const newest = said("msg_2", Array.from({ length: 9 }, (_, i) => `@${join(root, `uploads/${i}.png`)}`).join(" "));
    await transform([step, newest]);
    expect(files(newest)).toHaveLength(9);
    expect(step.parts.map((part) => part.state!.attachments.length)).toEqual([0, 1]);
  });

  test("an earlier turn's image over the limit stays readable while the current turn has places", async () => {
    const images = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`uploads/${i}.png`, png(8, 8)]));
    const root = await workspace(images);
    const { transform, read } = await hooksFor(root);
    const older = said("msg_1", `@${join(root, "uploads/9.png")} @${join(root, "uploads/10.png")}`);
    const newer = said("msg_2", Array.from({ length: 9 }, (_, i) => `@${join(root, `uploads/${i}.png`)}`).join(" "));
    await transform([older, newer]);
    expect(files(older)).toHaveLength(1);
    expect(notes(older)).toContain("more than 10 images in this request");
    await expect(read(join(root, "uploads/10.png"))).resolves.toBeUndefined();
  });

  test("only images of the newest user message are guarded; earlier ones, other files and sessions stay readable", async () => {
    const root = await workspace({ "uploads/old.png": png(8, 8), "uploads/new.png": png(8, 8), "uploads/notes.txt": "x" });
    const { transform, read } = await hooksFor(root);
    const older = said("msg_1", `first @${join(root, "uploads/old.png")}`);
    const newer = userMessage(["uploads/new.png"]) as unknown as Message;
    newer.info.id = "msg_2";
    await transform([older, newer]);
    expect(files(older)).toHaveLength(1);
    await expect(read(join(root, "uploads/new.png"))).rejects.toThrow(/already attached/);
    // LRM may have replaced the earlier image in this very request; refusing its read would leave the model blind.
    await expect(read(join(root, "uploads/old.png"))).resolves.toBeUndefined();
    await expect(read(join(root, "uploads/notes.txt"))).resolves.toBeUndefined();
    await expect(read(join(root, "uploads/new.png"), "ses_other")).resolves.toBeUndefined();
  });

  test("the guard follows the latest request: the next turn releases the previous turn's images", async () => {
    const root = await workspace({ "uploads/0.png": png(8, 8), "uploads/1.png": png(8, 8) });
    const { transform, read } = await hooksFor(root);
    const first = () => said("msg_0", `look @${join(root, "uploads/0.png")}`);
    await transform([first()]);
    await expect(read(join(root, "uploads/0.png"))).rejects.toThrow();
    // OpenCode reloads the stored messages for every request, so the first one arrives without injected parts.
    const resent = first();
    await transform([resent, said("msg_1", `and @${join(root, "uploads/1.png")}`)]);
    expect(files(resent)).toHaveLength(1);
    await expect(read(join(root, "uploads/0.png"))).resolves.toBeUndefined();
    await expect(read(join(root, "uploads/1.png"))).rejects.toThrow();
  });

  // Root reads a mode-0 file anyway.
  test.skipIf(process.getuid?.() === 0)("an unreadable file costs only itself: the other images are still inlined and announced", async () => {
    const root = await workspace({ "uploads/card.png": png(8, 8), "uploads/locked.png": png(8, 8), "uploads/named.png": png(8, 8) });
    for (const name of ["locked.png", "named.png"]) await chmod(join(root, "uploads", name), 0);
    const { transform, read } = await hooksFor(root);
    const message = userMessage(["uploads/card.png", "uploads/locked.png"]) as unknown as Message;
    message.parts[0]!.text = `describe, and @${join(root, "uploads/named.png")}?`;
    await transform([message]);
    expect(files(message)).toMatchObject([{ filename: "card.png" }]);
    expect(message.parts[1]?.text).toContain("attached directly");
    expect(notes(message)).toContain("(the file cannot be read)");
    await expect(read(join(root, "uploads/card.png"))).rejects.toThrow(/already attached/);
    await expect(read(join(root, "uploads/locked.png"))).resolves.toBeUndefined();
  });

  test("an injection summary is logged with counts and reason codes, never paths", async () => {
    const root = await workspace({ "uploads/photo.png": png(8, 8) });
    const { transform, logs } = await hooksFor(root);
    await transform([said("msg_1", `@${join(root, "uploads/photo.png")} @${join(root, "uploads/gone.png")}`)]);
    const entry = logs.find((log) => log.message === "image.injected");
    expect(entry?.extra).toMatchObject({ session_id: "ses_1", injected: 1, latest_message: 1, skipped: 1, skipped_reasons: { not_found: 1 } });
    expect(JSON.stringify(logs)).not.toContain(root);
  });

  test("a second run over the same messages keeps the read guard, the limit and the duplicate check", async () => {
    const images = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`uploads/${i}.png`, png(8, 8)]));
    const root = await workspace(images);
    const { transform, read } = await hooksFor(root);
    // Ten images in the older message; the newer one names the first of them again and an eleventh.
    const older = said("msg_1", Array.from({ length: 10 }, (_, i) => `@${join(root, `uploads/${i}.png`)}`).join(" "));
    const newer = said("msg_2", `@${join(root, "uploads/0.png")} @${join(root, "uploads/10.png")}`);
    const messages = [older, newer];
    await transform(messages);
    await transform(messages);
    expect(messages.flatMap(files)).toHaveLength(10);
    expect(files(newer)).toHaveLength(2);
    // The guard covers the newest message's images; an earlier message's image stays readable.
    for (const name of ["0", "10"]) await expect(read(join(root, `uploads/${name}.png`))).rejects.toThrow(/already attached/);
    await expect(read(join(root, "uploads/1.png"))).resolves.toBeUndefined();
  });

  test("a compaction summary request does not replace the read guard of the turn", async () => {
    const root = await workspace({ "uploads/old.png": png(8, 8), "uploads/new.png": png(8, 8) });
    const { transform, read, compacting } = await hooksFor(root);
    const older = said("msg_1", `@${join(root, "uploads/old.png")}`);
    const newer = said("msg_2", `@${join(root, "uploads/new.png")}`);
    await transform([older, newer]);
    // OpenCode announces compaction, then runs the hook over the older messages, freshly loaded from the session.
    await compacting();
    const head = [said("msg_1", `@${join(root, "uploads/old.png")}`)];
    await transform(head);
    expect(head.flatMap(files)).toEqual([]);
    await expect(read(join(root, "uploads/new.png"))).rejects.toThrow(/already attached/);
  });
});

type ReadState = { status: string; input: Record<string, unknown>; output: string; attachments: { type: string; mime: string; url: string }[];
  metadata?: Record<string, unknown>; time?: Record<string, unknown> };
type ToolMessage = { info: { role: string; id: string; sessionID: string }; parts: { id: string; type: string; tool?: string; state?: ReadState }[] };
const DATA = "data:image/png;base64,iVBORw0KGgo=";
const readMessage = (id: string, filePath: string, extra: Partial<ReadState> = {}): ToolMessage => ({
  info: { role: "assistant", id, sessionID: "ses_1" },
  parts: [{ id: `${id}_tool`, type: "tool", tool: "read", state: {
    status: "completed", input: { filePath }, output: "Image read successfully",
    attachments: [{ type: "file", mime: "image/png", url: DATA }], ...extra } }],
});
const readState = (message: ToolMessage) => message.parts[0]!.state!;

describe("images stored by read", () => {
  async function hooksFor(root: string) {
    const logs: { message: string; extra?: Record<string, unknown> }[] = [];
    const hooks = await loadPlugin("30_superclaw_attachment_images.ts", {
      directory: root, client: { app: { log: async ({ body }: { body: (typeof logs)[number] }) => { logs.push(body); } } } as never,
    });
    const transform = (messages: unknown[]) => hooks["experimental.chat.messages.transform"]?.({}, { messages } as never);
    // What the read tool hands to tool.execute.after; the metadata it records is stored with the tool result.
    const afterRead = async (filePath: string) => {
      const output = { title: "", output: "Image read successfully", metadata: {} as Record<string, unknown>,
        attachments: [{ type: "file", mime: "image/png", url: DATA }] };
      await hooks["tool.execute.after"]?.({ tool: "read", sessionID: "ses_1", callID: "call_1", args: { filePath } } as never, output as never);
      return output.metadata;
    };
    const read = (filePath: string) =>
      hooks["tool.execute.before"]?.({ tool: "read", sessionID: "ses_1", callID: "call_2" } as never, { args: { filePath } } as never);
    return { logs, transform, afterRead, read };
  }

  test("an image read in the turn may be read again once its file changes, even in a full turn", async () => {
    const images = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`uploads/${i}.png`, png(8, 8)]));
    const root = await workspace({ ...images, "uploads/chart.png": png(8, 8) });
    const { transform, afterRead, read } = await hooksFor(root);
    const chart = join(root, "uploads/chart.png");
    const message = () => said("msg_1", Array.from({ length: 9 }, (_, i) => `@${join(root, `uploads/${i}.png`)}`).join(" "));
    // Nine attached images and the chart read in the turn fill every place.
    const first = readMessage("msg_2", chart, { metadata: await afterRead(chart) });
    await transform([message(), first]);
    await expect(read(chart)).rejects.toThrow(/already attached/);
    // The agent redraws the chart within the same step: the model has only seen the old one.
    await writeFile(chart, png(16, 16));
    await expect(read(chart)).resolves.toBeUndefined();
    // The new read takes the stale copy's place.
    const stale = readMessage("msg_2", chart, { metadata: readState(first).metadata });
    const fresh = readMessage("msg_3", chart, { metadata: await afterRead(chart) });
    const current = message();
    await transform([current, stale, fresh]);
    expect([files(current).length, readState(stale).attachments.length, readState(fresh).attachments.length]).toEqual([9, 0, 1]);
    expect(readState(stale).output).toContain("(the file changed after it was read; read it again if you need it)");
  });

  test("a kept read image is labelled with its path and still sent", async () => {
    const root = await workspace({ "uploads/chart.png": png(8, 8) });
    const { transform, afterRead } = await hooksFor(root);
    const path = join(root, "uploads/chart.png");
    const read = readMessage("msg_2", path, { metadata: await afterRead(path) });
    await transform([said("msg_1", "look at the chart"), read]);
    expect(readState(read).attachments).toHaveLength(1);
    expect(readState(read).output).toBe(`[Image: ${path}]\nImage read successfully`);
  });

  test("read images count against the limit after the newest message's images and ahead of earlier ones", async () => {
    const images = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`uploads/${i}.png`, png(8, 8)]));
    const root = await workspace(images);
    const { transform } = await hooksFor(root);
    const older = said("msg_1", `@${join(root, "uploads/11.png")}`);
    const oldRead = readMessage("msg_2", join(root, "uploads/10.png"));
    const newest = said("msg_3", Array.from({ length: 9 }, (_, i) => `@${join(root, `uploads/${i}.png`)}`).join(" "));
    const currentRead = readMessage("msg_4", join(root, "uploads/9.png"));
    await transform([older, oldRead, newest, currentRead]);
    expect(files(newest)).toHaveLength(9);
    // The image read in the current turn takes the last place; every earlier image is over the limit.
    expect(readState(currentRead).attachments).toHaveLength(1);
    expect(readState(oldRead).attachments).toEqual([]);
    expect(readState(oldRead).output).toContain(`[Image not shown (more than 10 images in this request): ${join(root, "uploads/10.png")}]`);
    expect(files(older)).toEqual([]);
    expect(notes(older)).toContain("more than 10 images");
  });

  test("a file sent more than once in a request is sent with its newest copy only", async () => {
    const root = await workspace({ "uploads/photo.png": png(8, 8) });
    const { transform } = await hooksFor(root);
    const path = join(root, "uploads/photo.png");
    const attached = said("msg_1", `look @${path}`);
    const reread = readMessage("msg_2", path);
    const earlierRead = readMessage("msg_0", path);
    await transform([earlierRead, attached, reread]);
    // The newest user message comes first in its turn; both stored reads of the same file are dropped.
    expect(files(attached)).toHaveLength(1);
    for (const read of [reread, earlierRead]) {
      expect(readState(read).attachments).toEqual([]);
      expect(readState(read).output).toContain("(shown elsewhere in this request)");
    }
  });

  test("a read image whose file changed or is gone since the read is not re-sent", async () => {
    const root = await workspace({ "uploads/changed.png": png(8, 8), "uploads/gone.png": png(8, 8), "uploads/same.png": png(8, 8) });
    const { transform, afterRead } = await hooksFor(root);
    const reads = await Promise.all(["changed", "gone", "same"].map(async (name, i) => {
      const path = join(root, `uploads/${name}.png`);
      return readMessage(`msg_${i + 1}`, path, { metadata: await afterRead(path) });
    }));
    await writeFile(join(root, "uploads/changed.png"), png(16, 16));
    await unlink(join(root, "uploads/gone.png"));
    await transform([said("msg_0", "compare them"), ...reads]);
    const [changed, gone, same] = reads.map(readState);
    expect(changed!.attachments).toEqual([]);
    expect(changed!.output).toContain("(the file changed after it was read; read it again if you need it)");
    expect(gone!.attachments).toEqual([]);
    expect(gone!.output).toContain("(the file is no longer available)");
    expect(same!.attachments).toHaveLength(1);
  });

  test("a second run over the same objects keeps each decision without adding the label or note again", async () => {
    const root = await workspace({ "uploads/a.png": png(8, 8) });
    const { transform } = await hooksFor(root);
    const kept = readMessage("msg_2", join(root, "uploads/a.png"));
    const dropped = readMessage("msg_1", join(root, "uploads/gone.png"));
    const messages = [said("msg_0", "go"), dropped, kept];
    await transform(messages);
    await transform(messages);
    expect(readState(kept).output.match(/\[Image: /g)).toHaveLength(1);
    expect(readState(dropped).output.match(/Image not shown/g)).toHaveLength(1);
  });

  test("compacted, unfinished and non-image read results are left alone", async () => {
    const root = await workspace({});
    const { transform } = await hooksFor(root);
    const compacted = readMessage("msg_1", join(root, "uploads/gone.png"), { time: { compacted: 1 } });
    const running = readMessage("msg_2", join(root, "uploads/gone.png"), { status: "running" });
    const text = readMessage("msg_3", join(root, "uploads/gone.png"), { attachments: [] });
    const before = JSON.stringify([compacted, running, text]);
    await transform([said("msg_0", "go"), compacted, running, text]);
    expect(JSON.stringify([compacted, running, text])).toBe(before);
  });

  test("tool.execute.after records the file a read image came from, for absolute and relative paths", async () => {
    const root = await workspace({ "uploads/a.png": png(8, 8) });
    const { afterRead } = await hooksFor(root);
    expect(await afterRead(join(root, "uploads/a.png"))).toMatchObject({ superclaw_image_source: { size: expect.any(Number) } });
    expect(await afterRead("uploads/a.png")).toHaveProperty("superclaw_image_source");
  });

  test("the summary log counts kept and removed read images by reason, never paths", async () => {
    const root = await workspace({ "uploads/a.png": png(8, 8) });
    const { transform, logs } = await hooksFor(root);
    await transform([said("msg_0", "go"), readMessage("msg_1", join(root, "uploads/gone.png")), readMessage("msg_2", join(root, "uploads/a.png"))]);
    const entry = logs.find((log) => log.message === "image.injected");
    expect(entry?.extra).toMatchObject({ injected: 0, read_kept: 1, read_removed: 1, read_removed_reasons: { missing: 1 } });
    expect(JSON.stringify(logs)).not.toContain(root);
  });
});
