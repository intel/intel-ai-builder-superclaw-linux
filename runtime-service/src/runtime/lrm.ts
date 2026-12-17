// SPDX-License-Identifier: Apache-2.0
import {
  LRM_DEADLINE_HEADER, LrmInstanceErrorSchema, LrmInstanceInternalModelInfoSchema, LrmLocalQueueSchema,
} from "@superclaw/contracts";

import { limitValue } from "./limits";
import { LrmError } from "./lrm-error";

export async function boundedLrmBody(stream: ReadableStream<Uint8Array> | null, limit: number): Promise<string> {
  if (!stream) return "";
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel();
        throw new LrmError("payload_too_large", 413, "LRM management payload is too large");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks).toString("utf8");
}

type ResponseSchema<T> = { safeParse(value: unknown): { success: true; data: T } | { success: false } };
type ExchangeOptions = {
  method: string;
  path: string;
  body?: string;
  statuses: readonly number[];
  signal?: AbortSignal;
};
type ValidatedResponse<T> = { status: number; value: T; body: string | null };

/** Typed, bounded loopback transport; HTTP allowlisting and coordination wiring live in the facade. */
export class LrmManagement {
  private readonly origin: string;
  /**
   * The wait LRM is told it has (`LRM_DEADLINE_HEADER`): this client's own wait less `lrm.deadline_margin_ms`, so a
   * save that runs out answers `model_probe_timeout`, having saved nothing, before this client gives up with
   * `lrm_timeout`. A wait shorter than the margin (tests) keeps half of it.
   */
  private readonly deadlineMs: number;
  constructor(base: string, private readonly timeoutMs = limitValue("lrm.management_wait_ms")) {
    const url = new URL(base);
    if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) ||
        url.username || url.password || url.search || url.hash || url.pathname !== "/" ||
        !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
      throw new Error("LRM management requires an HTTP loopback origin and a positive timeout");
    }
    this.origin = url.origin;
    const margin = limitValue("lrm.deadline_margin_ms");
    this.deadlineMs = timeoutMs > margin ? timeoutMs - margin : Math.max(1, Math.floor(timeoutMs / 2));
  }

  async apply(signal?: AbortSignal) {
    return (await this.exchange({ method: "POST", path: "/model-settings/apply",
      schema: LrmInstanceInternalModelInfoSchema, statuses: [200], signal })).value;
  }

  async modelInfo(signal?: AbortSignal) {
    return (await this.exchange({ method: "GET", path: "/model-info",
      schema: LrmInstanceInternalModelInfoSchema, statuses: [200], signal })).value;
  }

  /** The local model queue; this route ignores the deadline header. */
  async localQueue(signal?: AbortSignal) {
    return (await this.exchange({ method: "GET", path: "/local-queue", schema: LrmLocalQueueSchema, statuses: [200], signal })).value;
  }

  /** A client of the same LRM with its own wait, such as the local queue reads. */
  withTimeout(timeoutMs: number): LrmManagement { return new LrmManagement(this.origin, timeoutMs); }

  async exchange<T>(options: ExchangeOptions & { schema: ResponseSchema<T> }): Promise<ValidatedResponse<T>>;
  async exchange(options: ExchangeOptions & { schema: null }): Promise<ValidatedResponse<null>>;
  async exchange<T>(options: ExchangeOptions & { schema: ResponseSchema<T> | null }): Promise<ValidatedResponse<T | null>> {
    const { method, path, body, schema, statuses, signal } = options;
    const timeout = AbortSignal.timeout(this.timeoutMs);
    let response: Response;
    let text: string;
    try {
      response = await fetch(`${this.origin}/llm-router/v1${path}`, {
        method, redirect: "manual", signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        headers: { [LRM_DEADLINE_HEADER]: String(this.deadlineMs),
          ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body }),
      });
      text = await boundedLrmBody(response.body, 4 * 1024 * 1024);
    } catch (error) {
      if (timeout.aborted) throw new LrmError("lrm_timeout", 504, "LRM management timed out; a write may have committed; query its state before retrying");
      if (error instanceof LrmError) throw new LrmError("lrm_invalid_response", 502, "LRM management response is too large");
      throw new LrmError("lrm_unavailable", 503, "LRM management is unavailable; a write may have committed; query its state before retrying");
    }
    if (response.status === 204 && schema === null && statuses.includes(204) && !text) {
      return { status: 204, value: null, body: null };
    }
    let value: unknown;
    try { value = JSON.parse(text); }
    catch { throw new LrmError("lrm_invalid_response", 502, "LRM management returned an invalid response"); }
    if (response.status >= 400 && response.status < 600) {
      const parsed = LrmInstanceErrorSchema.safeParse(value);
      if (!parsed.success) throw new LrmError("lrm_invalid_response", 502, "LRM management returned an invalid response");
      throw new LrmError(parsed.data.error.code, response.status, parsed.data.error.message);
    }
    if (!statuses.includes(response.status) || schema === null) {
      throw new LrmError("lrm_invalid_response", 502, "LRM management returned an invalid response");
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new LrmError("lrm_invalid_response", 502, "LRM management returned an invalid response");
    return { status: response.status, value: parsed.data, body: text };
  }
}
