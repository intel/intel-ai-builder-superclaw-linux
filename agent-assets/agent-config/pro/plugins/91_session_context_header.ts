/**
 * session_context_header — forwards the opencode session id to the instance LRM.
 *
 * Injects a `Superclaw-Session` header on every LLM call via the `chat.headers`
 * hook. LRM keys its per-session context policy on it, uses it with the
 * message and agent headers from 91_agent_context_header.ts as the local
 * queue key, and stores it with each call's usage. The headers are declared
 * as `LRM_CORRELATION_HEADERS` in shared/contracts/src/lrm-instance.ts.
 *
 * Without the header LRM treats each call as a fresh session and the call
 * gets no queue place across retries; nothing breaks.
 */
import type { Plugin } from "@opencode-ai/plugin";

const HEADER_NAME = "Superclaw-Session";
const MAX_LEN = 64;

// opencode session ids are already url-safe (ses_...), but sanitise defensively
// so a malformed id can never break the HTTP header or the router's log format.
function sanitizeSessionId(raw: string): string {
  return raw
    .replace(/[^A-Za-z0-9_-]/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_LEN);
}

const SessionContextHeader: Plugin = async ({ client }) => {
  await client.app.log({
    body: {
      service: "session-context-header",
      level: "info",
      message:
        "Plugin initialised — will inject Superclaw-Session header via chat.headers hook",
    },
  });

  return {
    "chat.headers": async (input, output) => {
      const raw = (input as { sessionID?: string }).sessionID;
      if (!raw || typeof raw !== "string") return;

      const safe = sanitizeSessionId(raw);
      if (!safe) return;

      output.headers = {
        ...output.headers,
        [HEADER_NAME]: safe,
      };
    },
  };
};

export default SessionContextHeader;
