// SPDX-License-Identifier: Apache-2.0
// One-line stderr logging shared by the Runtime entry, Runtime and Adapter. The layout matches the
// LRM instance (`<UTC time> <LEVEL> <component> <message>`), so docker logs read as one stream.
//
// Records carry identifiers, codes and counts only. There is deliberately no free-text message
// parameter: callers name an event and pass scalar fields, so prompts, replies, file contents,
// tokens and keys cannot reach the log by accident. Never pass native error text or user input as a
// field value.
export type LogFields = Readonly<Record<string, string | number | boolean | null | undefined>>;
export type LogLevel = "DEBUG" | "INFO" | "WARNING" | "ERROR";
export interface Logger {
  debug(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
}

export const LOG_LEVEL_ENV = "SUPERCLAW_LOG_LEVEL";
const RANK: Record<LogLevel, number> = { DEBUG: 10, INFO: 20, WARNING: 30, ERROR: 40 };
const MAX_VALUE = 200;
const BARE = /^[\w.:/@+*-]*$/;

export type LogSink = (line: string) => void;
const stderrSink: LogSink = (line) => { process.stderr.write(`${line}\n`); };
let sink: LogSink = stderrSink;
let context: LogFields = {};

/** Replace the output (tests) and return the previous one so it can be restored. Passing nothing selects stderr. */
export function setLogSink(next: LogSink = stderrSink): LogSink {
  const previous = sink;
  sink = next;
  return previous;
}

/** Fields added to every record after the event name, such as this boot's id. */
export function setLogContext(fields: LogFields): void { context = fields; }

function threshold(): number {
  const raw = process.env[LOG_LEVEL_ENV]?.trim().toUpperCase();
  return raw && raw in RANK ? RANK[raw as LogLevel] : RANK.INFO;
}

function format(value: string | number | boolean | null): string {
  if (typeof value !== "string") return String(value);
  const clipped = value.length > MAX_VALUE ? `${value.slice(0, MAX_VALUE)}...` : value;
  // JSON quoting escapes newlines and control characters, so a value can never start a new record.
  return value.length > 0 && BARE.test(clipped) ? clipped : JSON.stringify(clipped);
}

function write(level: LogLevel, component: string, event: string, fields: LogFields): void {
  if (RANK[level] < threshold()) return;
  const parts = [new Date().toISOString(), level, component, event];
  for (const source of [context, fields]) {
    for (const [key, value] of Object.entries(source)) {
      if (value === undefined) continue;
      parts.push(`${key.replace(/[^a-z0-9_]/gi, "_")}=${format(value)}`);
    }
  }
  try { sink(parts.join(" ")); } catch { /* A closed stderr must never fail the request being logged. */ }
}

export function logger(component: string): Logger {
  return {
    debug: (event, fields = {}) => write("DEBUG", component, event, fields),
    info: (event, fields = {}) => write("INFO", component, event, fields),
    warn: (event, fields = {}) => write("WARNING", component, event, fields),
    error: (event, fields = {}) => write("ERROR", component, event, fields),
  };
}

/**
 * The class and short code of a failure, never its message: messages can carry bodies and prompts.
 * `code` is kept only when it is an identifier (AdapterError, RuntimeStoreError, ENOENT, ...).
 */
export function errorFields(error: unknown): LogFields {
  if (!(error instanceof Error)) return { error_type: typeof error };
  const code = (error as { code?: unknown }).code;
  return { error_type: error.name, ...(typeof code === "string" && /^[A-Za-z0-9_]{1,64}$/.test(code) ? { error_code: code } : {}) };
}
