// SPDX-License-Identifier: Apache-2.0
import { randomBytes } from "node:crypto";

/** Match the pin's 48-bit time/counter prefix and 14-character base62 suffix. */
export function inputMessageID(now = Date.now()): string {
  // Reserve counter zero for external inputs: native successors start at one.
  // Inputs in one root are serialized by the Adapter; IDs are not a wall clock.
  const time = ((BigInt(now) << 12n) & 0xffffffffffffn).toString(16).padStart(12, "0");
  const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  const suffix = [...randomBytes(14)].map((byte) => alphabet[byte % alphabet.length]).join("");
  return `msg_${time}${suffix}`;
}