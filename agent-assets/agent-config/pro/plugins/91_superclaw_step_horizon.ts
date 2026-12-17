/**
 * superclaw_step_horizon — per-turn tool-call budget. Rejects calls when a
 * user turn does not converge; the model is asked to return a partial answer.
 * This hook cannot remove tools from the next model request: hard text-only
 * termination still needs a change to the pinned OpenCode runtime/binary.
 *
 * Applies to every session (parent and subagent) uniformly. The budget is
 * scoped to the active user turn: it resets on each new user message so a
 * follow-up interaction re-arms the full allowance. When a
 * session exceeds STEP_BUDGET tool-call attempts within one turn, the next
 * `tool.execute.before` for that session+turn throws a machine-shaped
 * directive that tells the model to emit a final partial answer and stop.
 *
 * Turn tracking mirrors plugin 92 (lineage budget): the active turn is the
 * admitted user message id, learned from `chat.message`,
 * and subagents inherit their parent session's active turn on `session.created`.
 *
 * See FINDINGS.md F-007 — framework primitive #3.
 */
import type { Plugin } from "@opencode-ai/plugin";

// Match the product's default when the profile is used outside the Runtime image.
const STEP_BUDGET = Number(process.env.SUPERCLAW_STEP_BUDGET ?? "100");
if (!Number.isSafeInteger(STEP_BUDGET) || STEP_BUDGET < 1) throw new Error("Invalid SUPERCLAW_STEP_BUDGET");

// Keep only the active turn per session; a new user message re-arms the budget.
const turnState = new Map<string, { turn: string; count: number; tripped: boolean; calls: Set<string> }>();

// Turn tracking, mirroring plugin 92. `parentOf` lets a subagent resolve its
// root session; `activeTurnOfRoot`/`turnOfSession` record the latest user turn.
const parentOf = new Map<string, string>();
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

// Budget is per session (not per lineage like plugin 92), scoped to the active
// user turn. Subagents still resolve the turn via their root so a mid-turn
// subagent shares the turn rather than getting a spurious fresh budget.
function getBudgetTurn(sessionID: string): string {
  const turn =
    activeTurnOfRoot.get(getRoot(sessionID)) ??
    turnOfSession.get(sessionID) ??
    `session:${sessionID}`;
  return turn;
}

const SuperclawStepHorizon: Plugin = async ({ client }) => {
  await client.app.log({
    body: {
      service: "superclaw-step-horizon",
      level: "info",
      message: `Plugin initialised; budget=${STEP_BUDGET} tool calls per user turn`,
    },
  });

  return {
    event: async (input) => {
      const e = input.event as any;
      if (e?.type === "session.deleted") {
        const sid = e?.properties?.sessionID ?? e?.properties?.info?.id;
        if (typeof sid === "string") {
          turnState.delete(sid);
          parentOf.delete(sid);
          turnOfSession.delete(sid);
          activeTurnOfRoot.delete(sid);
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
      // Only prompt admission starts a turn. History transforms also run during
      // compaction, whose replay messages have fresh IDs but are not new input.
      const root = getRoot(message.sessionID);
      if (root !== message.sessionID) return;
      activeTurnOfRoot.set(root, message.id);
      turnOfSession.set(message.sessionID, message.id);
    },

    "tool.execute.before": async (input, output) => {
      const turn = getBudgetTurn(input.sessionID);
      const sid = input.sessionID;

      // The search tool is invoked with this already-validated per-turn marker;
      // it is not part of the model-facing tool schema.
      if (input.tool === "sc_search_web" && output.args && typeof output.args === "object") {
        output.args.__sc_turn = turn;
      }

      const state = turnState.get(sid);
      const current = state?.turn === turn ? state : { turn, count: 0, tripped: false, calls: new Set<string>() };
      turnState.set(sid, current);
      if (current.calls.has(input.callID)) {
        if (current.tripped) throw new Error("STEP BUDGET ALREADY EXHAUSTED. Stop calling tools.");
        return;
      }
      current.calls.add(input.callID);
      const n = ++current.count;

      if (n <= STEP_BUDGET) return;

      // Only emit the throw once per turn — after the first trip, subsequent
      // tool calls (if any) should already be blocked, but be defensive in case
      // the model retries despite the directive.
      if (current.tripped) {
        throw new Error(
          `STEP BUDGET ALREADY EXHAUSTED (call #${n}). Stop calling tools. Emit your final partial answer now.`,
        );
      }
      current.tripped = true;

      await client.app.log({
        body: {
          service: "superclaw-step-horizon",
          level: "warn",
          message: `Budget exhausted on sessionID=...${sid.slice(-12)} turn=...${turn.slice(-12)} at call #${n} (tool=${input.tool}, callID=${input.callID.slice(0, 10)})`,
        },
      });

      throw new Error(
        `STEP BUDGET EXHAUSTED: this turn has fired ${n - 1} tool calls without converging. ` +
          `Required next action: do NOT call any more tools. ` +
          `Emit a single final text response that (1) summarises what you found so far from the previous tool results, ` +
          `(2) explicitly flags any portion of the user's request that you could not complete within the budget, ` +
          `and (3) stops. Do not retry this call or any other tool.`,
      );
    },
    "experimental.chat.system.transform": async (input, output) => {
      const sessionID = input.sessionID;
      if (!sessionID) return;
      const state = turnState.get(sessionID);
      if (!state || state.turn !== getBudgetTurn(sessionID) || state.count < Math.floor(STEP_BUDGET * 0.8)) return;
      output.system.push(`Execution budget: remaining tool calls: ${Math.max(0, STEP_BUDGET - state.count)} in this session. Finish and verify required deliverables before optional exploration.`);
    },
  };
};

// PATCH plugin-export-form: opencode SDK expects a direct function as default
// export, not a `{ server: fn }` wrapper.
export default SuperclawStepHorizon;
