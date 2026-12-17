/**
 * superclaw_lineage_budget — cross-session step budget. Complements
 * plugin 91 (per-session budget) for the case where the parent agent
 * repeatedly spawns fresh subagent sessions to escape its per-session
 * cap, accumulating unbounded total work.
 *
 * Strategy:
 *   1. Listen on the `event` hook for `session.created`. Each event
 *      carries `info.id` (child) and `info.parentID` (parent or "").
 *      Build a child -> parent map.
 *   2. Track the active root-session user turn from prompt admission. A
 *      subagent inherits the parent session's active turn when it is
 *      created.
 *   3. On `tool.execute.before`, walk parents up to the root session
 *      and bump that root+turn cumulative tool-call counter. When the
 *      counter exceeds LINEAGE_BUDGET, throw a "stop, emit final
 *      partial answer" directive in the iter-3 machine-shaped style.
 *      The error blocks execution but cannot remove tools from the next
 *      model request without a pinned OpenCode runtime/binary change.
 *
 * See FINDINGS.md F-007.
 */
import type { Plugin } from "@opencode-ai/plugin";

// Match the product's default when the profile is used outside the Runtime image.
const LINEAGE_BUDGET = Number(process.env.SUPERCLAW_LINEAGE_BUDGET ?? "250");
if (!Number.isSafeInteger(LINEAGE_BUDGET) || LINEAGE_BUDGET < 1) throw new Error("Invalid SUPERCLAW_LINEAGE_BUDGET");

const parentOf = new Map<string, string>();
const lineageState = new Map<string, { turn: string; count: number; tripped: boolean; calls: Set<string> }>();
const activeTurnOfRoot = new Map<string, string>();
const turnOfSession = new Map<string, string>();

function getRoot(sid: string): string {
  let cur = sid;
  // Bounded walk to defend against accidental cycles.
  for (let i = 0; i < 64; i++) {
    const p = parentOf.get(cur);
    if (!p) return cur;
    cur = p;
  }
  return cur;
}

function getBudgetKey(sessionID: string): { root: string; turn: string } {
  const root = getRoot(sessionID);
  const turn =
    activeTurnOfRoot.get(root) ??
    turnOfSession.get(sessionID) ??
    `session:${root}`;
  return { root, turn };
}

const SuperclawLineageBudget: Plugin = async ({ client }) => {
  await client.app.log({
    body: {
      service: "superclaw-lineage-budget",
      level: "info",
      message: `Plugin initialised; cross-session lineage budget=${LINEAGE_BUDGET}`,
    },
  });

  return {
    event: async (input) => {
      const e = input.event as any;
      if (e?.type === "session.deleted") {
        const sid = e?.properties?.sessionID ?? e?.properties?.info?.id;
        if (typeof sid === "string") {
          parentOf.delete(sid);
          turnOfSession.delete(sid);
          activeTurnOfRoot.delete(sid);
          lineageState.delete(sid);
        }
        return;
      }
      if (e?.type !== "session.created") return;
      const info = e?.properties?.info ?? {};
      const sid = info.id;
      const parent = info.parentID;
      if (typeof sid === "string" && sid && typeof parent === "string" && parent) {
        parentOf.set(sid, parent);
        const parentTurn = turnOfSession.get(parent) ?? activeTurnOfRoot.get(getRoot(parent));
        if (parentTurn) turnOfSession.set(sid, parentTurn);
      }
    },

    "chat.message": async (_input, { message }) => {
      // Compaction and child prompts must not re-arm the root request budget.
      const root = getRoot(message.sessionID);
      if (root !== message.sessionID) return;
      activeTurnOfRoot.set(root, message.id);
      turnOfSession.set(message.sessionID, message.id);
    },

    "tool.execute.before": async (input) => {
      const { root, turn } = getBudgetKey(input.sessionID);

      const state = lineageState.get(root);
      const current = state?.turn === turn ? state : { turn, count: 0, tripped: false, calls: new Set<string>() };
      lineageState.set(root, current);
      const callKey = `${input.sessionID}:${input.callID}`;
      if (current.calls.has(callKey)) {
        if (current.tripped) throw new Error("LINEAGE BUDGET ALREADY EXHAUSTED. Stop calling tools.");
        return;
      }
      current.calls.add(callKey);
      const n = ++current.count;

      if (n <= LINEAGE_BUDGET) return;

      if (current.tripped) {
        throw new Error(
          `LINEAGE BUDGET ALREADY EXHAUSTED (call #${n} across this request's session lineage). Stop calling tools.`,
        );
      }
      current.tripped = true;

      await client.app.log({
        body: {
          service: "superclaw-lineage-budget",
          level: "warn",
          message: `Lineage budget exhausted root=...${root.slice(-12)} turn=...${turn.slice(-12)} at call #${n} (tool=${input.tool}, sessionID=...${input.sessionID.slice(-12)}, callID=${input.callID.slice(0, 10)})`,
        },
      });

      throw new Error(
        `CROSS-SESSION BUDGET EXHAUSTED: this request's session tree has fired ${n - 1} ` +
          `tool calls in total across the parent and all spawned subagents. ` +
          `Required next action: do NOT call any more tools (including task). ` +
          `Emit a single final text response that (1) summarises what you found from previous tool results, ` +
          `(2) explicitly flags any portion of the request you could not complete within the budget, ` +
          `and (3) stops. Do not retry, do not spawn more subagents.`,
      );
    },
    "experimental.chat.system.transform": async (input, output) => {
      const sessionID = input.sessionID;
      if (!sessionID) return;
      const { root, turn } = getBudgetKey(sessionID);
      const state = lineageState.get(root);
      if (!state || state.turn !== turn || state.count < Math.floor(LINEAGE_BUDGET * 0.8)) return;
      output.system.push(`Shared execution budget: remaining tool calls: ${Math.max(0, LINEAGE_BUDGET - state.count)} across this request and its subagents. Finish and verify required deliverables.`);
    },
  };
};

// PATCH plugin-export-form: opencode SDK expects a direct function as default export.
export default SuperclawLineageBudget;
