// SPDX-License-Identifier: Apache-2.0
import { AdapterError } from "../../errors";
import { nativeEvent, type NativeEvent } from "./values";
import { sseData } from "./sse";

export interface NativeCredentials { readonly username: string; readonly password: string }
export interface JsonResponse { readonly value: unknown; readonly headers: Headers }

/**
 * Bun aborts every fetch after 300 s unless `timeout: false` is set (not yet declared in bun-types).
 * A prompt POST (no Adapter timer) and the /event stream must outlive that, so every bound on a
 * native request comes from the explicit abort signals only.
 */
export function nativeRequestInit(init: RequestInit): RequestInit & { readonly timeout: false } {
  return { ...init, timeout: false };
}

export class OpenCodeClient {
  private readonly authorization: string;
  private readonly closed = new AbortController();
  constructor(private readonly base: URL, private readonly workspace: string, credentials: NativeCredentials) {
    // The native listener must stay private, even if a process emits an unexpected URL.
    if (base.protocol !== "http:" || base.hostname !== "127.0.0.1" || base.username || base.password ||
        base.pathname !== "/" || base.search || base.hash || !base.port) throw new AdapterError("protocol_error");
    this.authorization = `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString("base64")}`;
  }
  private async request(path: string, init: RequestInit, timeoutMs?: number): Promise<Response> {
    const timeout = new AbortController();
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => timeout.abort(), timeoutMs);
    const url = new URL(path, this.base);
    if (url.origin !== this.base.origin) throw new AdapterError("invalid_input");
    url.searchParams.set("directory", this.workspace);
    try {
      const response = await fetch(url, nativeRequestInit({
        ...init,
        redirect: "error",
        signal: AbortSignal.any([this.closed.signal, timeout.signal, ...(init.signal ? [init.signal] : [])]),
        headers: { ...init.headers, authorization: this.authorization },
      }));
      if (!response.ok) {
        // Never include native bodies/statusText/URL in an exception.
        await response.body?.cancel();
        throw new AdapterError(response.status === 404 ? "not_found" : "transport_failed", response.status);
      }
      return response;
    } catch (error) {
      if (error instanceof AdapterError) throw error;
      throw new AdapterError(timeout.signal.aborted ? "request_timeout" : "transport_failed");
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  async json(method: "GET" | "POST" | "DELETE", path: string, body?: unknown, timeoutMs = 5000, signal?: AbortSignal): Promise<JsonResponse> {
    // Keep the timeout active through the body, not merely through response headers.
    const controller = new AbortController();
    const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
    try {
      const response = await this.request(path, {
        method, signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
        headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      let value: unknown;
      try { value = await response.json() as unknown; }
      catch { throw new AdapterError(controller.signal.aborted ? "request_timeout" : "protocol_error"); }
      return { value, headers: response.headers };
    } catch (error) {
      if (controller.signal.aborted) throw new AdapterError("request_timeout");
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  async *events(signal: AbortSignal): AsyncGenerator<NativeEvent> {
    const response = await this.request("/event", { headers: { accept: "text/event-stream" }, signal });
    if (!response.body || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
      await response.body?.cancel();
      throw new AdapterError("protocol_error");
    }
    for await (const value of sseData(response.body)) yield nativeEvent(value);
  }
  close(): void { this.closed.abort(); }
}