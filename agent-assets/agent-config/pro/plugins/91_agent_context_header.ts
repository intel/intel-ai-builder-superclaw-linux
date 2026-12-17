// SPDX-License-Identifier: Apache-2.0
/**
 * agent_context_header — forwards SuperClaw request context to LLMRouter.
 *
 * Injects SuperClaw context headers on every LLM call via the `chat.headers`
 * hook so the instance LRM can recognise compaction requests and correlate
 * usage with the originating OpenCode message. Session context is supplied
 * separately by 91_session_context_header.ts through Superclaw-Session.
 *
 * X-Opencode-Turn-Id names the root session turn a call belongs to, so the
 * LRM local model queue keeps a turn's order for the calls of the agents it
 * delegates to. A root session call carries its own message; a delegated
 * session walks the `session.created` parent chain to the root and carries
 * the root's active turn. When neither is known the header is left out.
 */
import type { Plugin } from "@opencode-ai/plugin";

const AGENT_HEADER_NAME = "Superclaw-Agent";
const MESSAGE_HEADER_NAME = "X-Opencode-Message-Id";
const TURN_HEADER_NAME = "X-Opencode-Turn-Id";
const MAX_LEN = 64;
// A bounded walk, so an accidental cycle in the parent map cannot hang a call.
const MAX_DEPTH = 64;

function sanitizeAgentName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_LEN);
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function eventSession(event: unknown): { id?: unknown; parentID?: unknown; sessionID?: unknown } {
  const properties = (event as { properties?: Record<string, unknown> } | undefined)?.properties;
  const info = (properties?.info ?? {}) as { id?: unknown; parentID?: unknown };
  return { id: info.id, parentID: info.parentID, sessionID: properties?.sessionID };
}

const AgentContextHeader: Plugin = async ({ client }) => {
  const parentOf = new Map<string, string>();
  // The turn a root session is running, from its latest prompt admission.
  const activeTurnOfRoot = new Map<string, string>();
  // The turn that was running when a delegated session was created.
  const turnOfSession = new Map<string, string>();

  const rootOf = (sessionID: string): string => {
    let current = sessionID;
    for (let depth = 0; depth < MAX_DEPTH; depth++) {
      const parent = parentOf.get(current);
      if (!parent) return current;
      current = parent;
    }
    return current;
  };

  await client.app.log({
    body: {
      service: "agent-context-header",
      level: "info",
      message:
        "Plugin initialised — will inject Superclaw-Agent, X-Opencode-Message-Id and X-Opencode-Turn-Id via chat.headers hook",
    },
  });

  return {
    event: async ({ event }) => {
      const { id, parentID, sessionID } = eventSession(event);
      if (event.type === "session.created") {
        if (typeof id !== "string" || !id || typeof parentID !== "string" || !parentID) return;
        parentOf.set(id, parentID);
        const turn = turnOfSession.get(parentID) ?? activeTurnOfRoot.get(rootOf(parentID));
        if (turn) turnOfSession.set(id, turn);
        return;
      }
      if (event.type !== "session.deleted") return;
      const deleted = typeof sessionID === "string" && sessionID ? sessionID : id;
      if (typeof deleted !== "string" || !deleted) return;
      parentOf.delete(deleted);
      turnOfSession.delete(deleted);
      activeTurnOfRoot.delete(deleted);
    },

    "chat.message": async (_input, { message }) => {
      // A delegated session's prompt does not start a turn of its own.
      if (rootOf(message.sessionID) === message.sessionID) activeTurnOfRoot.set(message.sessionID, message.id);
    },

    "chat.headers": async (input, output) => {
      const source = input as Record<string, unknown>;
      const message = source.message as Record<string, unknown> | undefined;
      const rawName = input.agent;
      // `input.message.id` is the originating user message id, per the real
      // `chat.headers` contract (`message: UserMessage`). The legacy
      // top-level fields never populated it in practice, but are kept as a
      // harmless fallback in case a future OpenCode fork stops nesting it.
      const messageId = firstString(
        message?.id,
        source.messageID,
        source.messageId,
        source.assistantMessageID,
        source.assistantMessageId,
      );

      output.headers = {
        ...output.headers,
      };
      const safe = rawName ? sanitizeAgentName(rawName) : "";
      if (safe) output.headers[AGENT_HEADER_NAME] = safe;
      if (messageId) output.headers[MESSAGE_HEADER_NAME] = messageId;
      const sessionID = typeof input.sessionID === "string" ? input.sessionID : "";
      const root = sessionID ? rootOf(sessionID) : "";
      const turn = !sessionID
        ? ""
        : root === sessionID
          ? messageId
          : activeTurnOfRoot.get(root) ?? turnOfSession.get(sessionID) ?? "";
      if (turn) output.headers[TURN_HEADER_NAME] = turn;
    },
  };
};

export default AgentContextHeader;
