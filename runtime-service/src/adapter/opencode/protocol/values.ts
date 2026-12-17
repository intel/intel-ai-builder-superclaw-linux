// SPDX-License-Identifier: Apache-2.0
import { AdapterError } from "../../errors";
import type { MessageModel, MessageTokens } from "../../types";

export type NativeObject = Record<string, unknown>;
export function object(value: unknown): NativeObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as NativeObject : undefined;
}
export function record(value: unknown): NativeObject {
  const result = object(value);
  if (!result) throw new AdapterError("protocol_error");
  return result;
}
export function string(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) throw new AdapterError("protocol_error");
  return value;
}
export function text(value: unknown): string { return typeof value === "string" ? value : ""; }
export function messageModel(info: NativeObject): MessageModel | null {
  return typeof info.providerID === "string" && info.providerID.length > 0 &&
    typeof info.modelID === "string" && info.modelID.length > 0
    ? { providerID: info.providerID, modelID: info.modelID } : null;
}
const count = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
/** An assistant message's counts, or null when absent. This pin stores missing upstream usage as zeros. */
export function messageTokens(info: NativeObject): MessageTokens | null {
  const tokens = object(info.tokens), cache = object(tokens?.cache);
  const input = count(tokens?.input), output = count(tokens?.output), reasoning = count(tokens?.reasoning);
  const cacheRead = count(cache?.read), cacheWrite = count(cache?.write);
  if (input === null || output === null || reasoning === null || cacheRead === null || cacheWrite === null) return null;
  if (input + output + reasoning + cacheRead + cacheWrite === 0) return null;
  return { input, output, reasoning, cacheRead, cacheWrite };
}
export interface NativeMessage { info: NativeObject; parts: NativeObject[] }
export function message(value: unknown): NativeMessage {
  const item = record(value);
  const info = record(item.info);
  string(info.id);
  string(info.sessionID);
  if (!Array.isArray(item.parts)) throw new AdapterError("protocol_error");
  return { info, parts: item.parts.map(record) };
}
export interface NativeEvent { type: string; properties: NativeObject }
export function nativeEvent(value: unknown): NativeEvent {
  const item = record(value);
  const payload = object(item.payload) ?? item;
  return { type: string(payload.type), properties: record(payload.properties) };
}
