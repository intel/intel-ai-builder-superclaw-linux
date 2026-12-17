// SPDX-License-Identifier: Apache-2.0
import { getSystemErrorName } from "node:util";
import { dlopen, ptr, toArrayBuffer } from "bun:ffi";

/** Linux supports no-replace moves and atomic exchange of nonempty directories. */
export function atomicRename(source: string, destination: string, mode: "noreplace" | "exchange"): void {
  const libc = dlopen("libc.so.6", {
    renameat2: { args: ["i32", "ptr", "i32", "ptr", "u32"], returns: "i32" },
    __errno_location: { args: [], returns: "ptr" },
  });
  try {
    const from = Buffer.from(`${source}\0`), to = Buffer.from(`${destination}\0`);
    // AT_FDCWD = -100, RENAME_NOREPLACE = 1, RENAME_EXCHANGE = 2.
    if (libc.symbols.renameat2(-100, ptr(from), -100, ptr(to), mode === "exchange" ? 2 : 1) === 0) return;
    const address = libc.symbols.__errno_location();
    if (!address) throw new Error("Atomic rename failed: errno unavailable");
    const error = new Error("Atomic rename failed") as NodeJS.ErrnoException;
    error.code = getSystemErrorName(-new Int32Array(toArrayBuffer(address, 0, 4))[0]!);
    throw error;
  } finally { libc.close(); }
}
