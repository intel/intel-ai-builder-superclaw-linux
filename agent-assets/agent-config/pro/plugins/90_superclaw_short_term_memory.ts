// SPDX-License-Identifier: Apache-2.0
/**
 * superclaw_short_term_memory — gives the main agent the short-term memory notes of the turn it is answering.
 *
 * The notes are the Runtime's. For each turn it hands the OpenCode Adapter a snapshot of them; this plugin asks the
 * Adapter for it before every model call and appends it to the system content, so it reaches the model on every step of
 * the turn, also after a compaction, and never enters the session's messages. The Adapter's loopback callback names the
 * address and token (SC_ADAPTER_CALLBACK_URL, SC_ADAPTER_CALLBACK_TOKEN), as for the `sc_schedule` and `sc_memory` tools.
 *
 * Only the main agent's calls get the snapshot. The hook is given no agent name, so they are told by their prompt: the
 * first system content starts with the first line of the main agent's prompt (SC_MEMORY_ROOT_PROMPT_HEAD, which the Adapter
 * reads from this profile), whereas title generation, compaction and the like start with their own. This relies on that
 * prompt being at the start of the first system content, and on no plugin numbered below 90 rewriting it; re-check both when
 * the OpenCode pin changes. The Adapter answers with no snapshot for a subagent's session, so a subagent gets none either.
 *
 * Numbered 90 so that the snapshot comes first among what plugins append, ahead of the execution budget notes of 91 and 92,
 * which change as the turn goes on.
 *
 * A snapshot that cannot be fetched (network error, timeout, a status other than 200, a malformed answer) costs this model
 * call its notes and nothing else, and is not retried. The deadline bounds how long a stuck Adapter can hold up a step. Every
 * model call of a turn asks, so a failing Adapter would fail on all of them: the log, which is OpenCode's own, says when the
 * failures begin, and when they end with how many calls they cost.
 */
import type { Plugin } from "@opencode-ai/plugin";

const TIMEOUT_MS = 2_000;
const SERVICE = "superclaw-short-term-memory";

/** A failure to fetch, described by what it was and the HTTP status if there was one; never by its message, which may carry the address. */
function failure(type: string, status?: number): Error & { status?: number } {
  return Object.assign(new Error(type), { name: type, status });
}

async function fetchSnapshot(url: string, token: string, session: string): Promise<string | null> {
  const response = await fetch(new URL("memory/snapshot", url), {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ session_id: session }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (response.status !== 200) throw failure("UnexpectedStatus", response.status);
  const body: unknown = await response.json();
  const snapshot = body !== null && typeof body === "object" ? (body as { snapshot?: unknown }).snapshot : undefined;
  if (snapshot !== null && typeof snapshot !== "string") throw failure("InvalidResponse");
  return snapshot;
}

const SuperclawShortTermMemory: Plugin = async ({ client }) => {
  const url = process.env.SC_ADAPTER_CALLBACK_URL;
  const token = process.env.SC_ADAPTER_CALLBACK_TOKEN;
  const head = process.env.SC_MEMORY_ROOT_PROMPT_HEAD;
  // The Adapter sets all three when it can offer the notes; without them, or without the prompt line, nothing is added.
  if (!url || !token || !head) return {};

  /** Fetches that failed in a row; the log is written when this becomes more than 0, and when it goes back to 0. */
  let failures = 0;
  const log = async (level: "warn" | "info", message: string, extra: Record<string, unknown>) => {
    // The log is OpenCode's own: say what happened, and never let the logging itself fail the model call.
    try { await client.app.log({ body: { service: SERVICE, level, message, extra } }); } catch { /* nothing more to do */ }
  };

  return {
    "experimental.chat.system.transform": async (input, output) => {
      const session = input.sessionID;
      if (!session || !output.system[0]?.startsWith(head)) return;
      let snapshot: string | null;
      try {
        snapshot = await fetchSnapshot(url, token, session);
      } catch (error) {
        if (++failures === 1) {
          const known = error as { name?: unknown; status?: unknown };
          await log("warn", "memory.snapshot_fetch_failed", { error_type: typeof known.name === "string" ? known.name : typeof error,
            ...(typeof known.status === "number" ? { status_code: known.status } : {}) });
        }
        return;
      }
      if (failures > 0) {
        const failed = failures;
        failures = 0;
        await log("info", "memory.snapshot_fetch_recovered", { failures: failed });
      }
      if (snapshot) output.system.push(snapshot);
    },
  };
};

export default SuperclawShortTermMemory;
