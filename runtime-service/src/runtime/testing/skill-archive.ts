// SPDX-License-Identifier: Apache-2.0
export function skillArchive(files: Record<string, string | Uint8Array>, type = "0"): Buffer {
  const chunks: Buffer[] = [];
  for (const [path, content] of Object.entries(files)) {
    const bytes = typeof content === "string" ? Buffer.from(content) : Buffer.from(content);
    const header = Buffer.alloc(512);
    header.write(path, 0, 100, "utf8");
    const number = (value: number, offset: number, length: number) => header.write(value.toString(8).padStart(length - 1, "0") + "\0", offset, length);
    number(0o644, 100, 8); number(0, 108, 8); number(0, 116, 8);
    number(bytes.length, 124, 12); number(0, 136, 12);
    header.fill(32, 148, 156);
    header.write(type, 156, 1);
    header.write("ustar\0", 257, 6);
    header.write("00", 263, 2);
    number(header.reduce((sum, byte) => sum + byte, 0), 148, 8);
    chunks.push(header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
  }
  return Buffer.concat([...chunks, Buffer.alloc(1024)]);
}
export const skillMarkdown = (name: string, body = "Body"): string => `---\nname: ${name}\ndescription: A test skill\n---\n${body}\n`;
