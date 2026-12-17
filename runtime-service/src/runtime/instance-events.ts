// SPDX-License-Identifier: Apache-2.0
// `GET /v1/events`: the instance event stream as SSE, resumable with `Last-Event-ID`.
import { RUNTIME_EVENTS_KEEPALIVE_SECONDS } from "@superclaw/contracts";
import { EventReplayWindowError, type InstanceEventLog } from "./event-log";
import { errorFields, logger } from "../log";

const log = logger("runtime");
const encoder = new TextEncoder();
const BATCH = 100;

/** The event number to resume after, or null to start with the next new event; throws when the header cannot be a cursor. */
function resumeAfter(header: string | null): number | null {
  if (header === null) return null;
  const cursor = /^(0|[1-9]\d*)$/.test(header) ? Number(header) : Number.NaN;
  if (!Number.isSafeInteger(cursor)) throw new EventReplayWindowError();
  return cursor;
}

/**
 * Subscribes before the response is returned, so no event between the request and the first byte is lost; without a
 * `Last-Event-ID` the stream begins after the newest event, with one it replays the events after it. Throws
 * `EventReplayWindowError` for a cursor outside the kept events.
 */
export function instanceEventStream(events: InstanceEventLog, req: Request, keepaliveMs = RUNTIME_EVENTS_KEEPALIVE_SECONDS * 1000): Response {
  const resume = resumeAfter(req.headers.get("last-event-id"));
  if (resume !== null) events.assertReplayable(resume);
  let cursor = resume ?? events.head();
  let unsubscribe: (() => void) | undefined;
  let keepalive: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let draining = false;
  let drain: () => void = () => {};
  const stop = (): void => {
    if (closed) return;
    closed = true;
    unsubscribe?.();
    clearInterval(keepalive);
    req.signal.removeEventListener("abort", stop);
  };
  // One chunk per event, so the client's room is counted in events.
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      drain = () => {
        // Enqueueing can call `pull` while this still runs; the loop below already goes on for as long as there is room.
        if (closed || draining) return;
        draining = true;
        try {
          // Only as many events as the client has room for: a slow client holds nothing but its own cursor.
          while ((controller.desiredSize ?? 1) > 0) {
            const batch = events.read(cursor, Math.min(BATCH, controller.desiredSize ?? BATCH));
            if (batch.length === 0) return;
            for (const event of batch) {
              controller.enqueue(encoder.encode(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
              cursor = event.seq;
            }
          }
        } catch (error) {
          // The client fell so far behind that events it has not read were trimmed; it must subscribe again.
          log.warn("events.subscriber_dropped", { cursor, ...errorFields(error) });
          stop();
          controller.close();
        } finally { draining = false; }
      };
      unsubscribe = events.subscribe(drain);
      // Bun sends the response headers with the first bytes, and a stream with nothing to say yet would leave the client waiting
      // for them until the first keep-alive: a comment line, which the SSE parsers of clients ignore, gets them out at once.
      controller.enqueue(encoder.encode(": subscribed\n\n"));
      keepalive = setInterval(() => {
        if (!closed && (controller.desiredSize ?? 1) > 0) controller.enqueue(encoder.encode(": keepalive\n\n"));
      }, keepaliveMs);
      req.signal.addEventListener("abort", stop, { once: true });
      drain();
    },
    pull() { drain(); },
    cancel() { stop(); },
  }, { highWaterMark: 16 });
  log.debug("events.subscribed", { cursor, resumed: resume !== null });
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
}
