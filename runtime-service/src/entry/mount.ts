// SPDX-License-Identifier: Apache-2.0
// The image already contains a writable home directory. Requiring its own mount prevents
// persistent LRM and Runtime state from silently landing in the disposable container layer.
import { resolve } from "node:path";

export function assertHomeMounted(home: string, mountinfo: string): void {
  const target = resolve(home).replace(/[\\ \t\n]/g, (char) => `\\${char.charCodeAt(0).toString(8).padStart(3, "0")}`);
  if (!mountinfo.split("\n").some((line) => line.split(" ")[4] === target)) {
    throw new Error("SUPERCLAW_HOME must be a mounted volume");
  }
}
