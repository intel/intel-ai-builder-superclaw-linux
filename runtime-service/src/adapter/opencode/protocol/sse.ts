// SPDX-License-Identifier: Apache-2.0
import { AdapterError } from "../../errors";

/** Native stream has no replay. Decode UTF-8, CR/LF and multi-line data incrementally. */
export async function* sseData(body: ReadableStream<Uint8Array>, maxFrameBytes = 4 * 1024 * 1024): AsyncGenerator<unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let line = "";
  let data: string[] = [];
  let size = 0;
  let cr = false;
  const consume = (): { value: unknown } | undefined => {
    const current = line;
    line = "";
    if (current === "") {
      if (data.length === 0) return;
      const value = data.join("\n");
      data = [];
      size = 0;
      try { return { value: JSON.parse(value) as unknown }; }
      catch { throw new AdapterError("protocol_error"); }
    }
    if (current.startsWith(":")) return;
    const colon = current.indexOf(":");
    const field = colon === -1 ? current : current.slice(0, colon);
    let value = colon === -1 ? "" : current.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") data.push(value);
    return undefined;
  };
  try {
    while (true) {
      const chunk = await reader.read();
      const chars = decoder.decode(chunk.value, { stream: !chunk.done });
      for (const char of chars) {
        if (cr && char === "\n") { cr = false; continue; }
        cr = char === "\r";
        size += Buffer.byteLength(char);
        if (size > maxFrameBytes) throw new AdapterError("protocol_error");
        if (char === "\r" || char === "\n") {
          const frame = consume();
          if (frame) yield frame.value;
          if (data.length === 0 && line.length === 0) size = 0;
        } else line += char;
      }
      if (chunk.done) break;
    }
    // A partial frame at EOF is not an event; the caller treats EOF as stream loss.
  } catch (error) {
    if (error instanceof TypeError) throw new AdapterError("protocol_error");
    throw error;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}