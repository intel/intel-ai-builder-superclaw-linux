/**
 * Prevents the model from re-running the same tool call repeatedly without
 * making progress. Complements 91_step_horizon / 92_lineage_budget, which cap
 * the total step count but can't stop the model from burning all those steps on
 * a single repeated command.
 *
 * Common failure patterns this addresses:
 *  (A) Bash loop — model runs a script, dislikes the output, and reruns the
 *      exact same command over and over instead of fixing the script.
 *  (B) Invalid-write loop — an oversized write fails and is routed to the
 *      `invalid` tool; model keeps retrying the same broken call.
 *  (C) Identical-edit loop — a weak model re-submits the SAME `edit` (same
 *      file + oldString + newString) after it fails ("oldString and newString
 *      are identical", or an oldString that never matches). Keyed on
 *      file+old+new so only truly identical retries trip; progressive edits pass.
 *
 * Identical attempts without a successful intervening change are blocked.
 * Successful edits/writes reset counters, so checks after a fix are allowed.
 *
 * SC_REPEAT_MAX defaults to 2 (one attempt + one retry). Set it higher to
 * loosen the guard, or to a very large number to disable it.
 */
import type { Plugin } from "@opencode-ai/plugin";

const DEFAULT_MAX = 2;
const MAX_TRACKED_KEYS = 64;
const GUARDED_TOOLS = new Set(["bash", "invalid", "edit"]);

function resolveMax(): number {
  const raw = process.env.SC_REPEAT_MAX;
  if (raw !== undefined) {
    const n = Number.parseInt(raw, 10);
    if (Number.isFinite(n) && n >= 1) return n;
  }
  return DEFAULT_MAX;
}

function normalize(s: unknown): string {
  return String(s ?? "")
    .trim()
    .replace(/\s+/g, " ");
}

/** Returns a stable string key for a tool call, or null if the tool is not guarded. */
function actionKey(tool: string, args: any): string | null {
  if (tool === "bash") {
    const cmd = normalize(args?.command);
    return cmd ? "bash:" + cmd : null;
  }
  if (tool === "invalid") {
    // Args shape: { tool: "<intended tool name>", error: "<parse error message>" }
    const intended = normalize(args?.tool);
    const err = normalize(args?.error).slice(0, 120);
    return `invalid:${intended}|${err}`;
  }
  if (tool === "edit") {
    // Identity = target file + the exact old/new strings. A weak model on a
    // failing edit (e.g. "oldString and newString are identical", or an
    // oldString that never matches) re-submits the IDENTICAL edit over and
    // over. Keying on file+old+new blocks only truly identical retries;
    // progressive edits (different old/new) get distinct keys and pass.
    return JSON.stringify(["edit", args?.filePath ?? args?.file ?? args?.path,
      args?.oldString ?? args?.old_string, args?.newString ?? args?.new_string]);
  }
  return null;
}

const SuperclawRepeatCommandGuard: Plugin = async ({ client }) => {
  const MAX = resolveMax();
  await client.app.log({
    body: {
      service: "repeat-command-guard",
      level: "info",
      message: `Plugin initialised — blocks identical bash/edit/invalid calls after ${MAX} repeats`,
    },
  });

  // Turn tracking mirrors plugins 91/92. Child sessions inherit the active
  // root turn when they are created, while retaining independent counters.
  const parentOf = new Map<string, string>();
  const activeTurnOfRoot = new Map<string, string>();
  const turnOfSession = new Map<string, string>();

  const getRoot = (sessionID: string): string => {
    let current = sessionID;
    for (let i = 0; i < 64; i++) {
      const parent = parentOf.get(current);
      if (!parent) return current;
      current = parent;
    }
    return current;
  };

  // Keep only the current turn's bounded attempt counters per session.
  const bySession = new Map<
    string,
    { turn: string; counts: Map<string, number> }
  >();
  const stateFor = (sid: string) => {
    const turn =
      activeTurnOfRoot.get(getRoot(sid)) ??
      turnOfSession.get(sid) ??
      `session:${sid}`;
    const current = bySession.get(sid);
    if (current !== undefined && current.turn === turn) return current;

    const state = { turn, counts: new Map<string, number>() };
    bySession.set(sid, state);
    return state;
  };

  const clearSessionState = (sessionID: string): void => {
    const root = getRoot(sessionID);
    bySession.delete(sessionID);
    turnOfSession.delete(sessionID);
    parentOf.delete(sessionID);
    if (root === sessionID) activeTurnOfRoot.delete(sessionID);
  };

  return {
    event: async (input) => {
      const event = input.event as any;
      const info = event?.properties?.info ?? {};
      if (event?.type === "session.created") {
        const sessionID = info.id;
        const parentID = info.parentID;
        if (
          typeof sessionID === "string" &&
          sessionID &&
          typeof parentID === "string" &&
          parentID
        ) {
          parentOf.set(sessionID, parentID);
          const parentTurn =
            turnOfSession.get(parentID) ?? activeTurnOfRoot.get(getRoot(parentID));
          if (parentTurn) turnOfSession.set(sessionID, parentTurn);
        }
        return;
      }

      if (event?.type !== "session.deleted") return;
      const sessionID = event?.properties?.sessionID ?? info.id;
      if (typeof sessionID === "string" && sessionID) clearSessionState(sessionID);
    },

    "chat.message": async (_input, { message }) => {
      // History replay is not prompt admission, even when it has a new user ID.
      const root = getRoot(message.sessionID);
      if (root !== message.sessionID) return;
      activeTurnOfRoot.set(root, message.id);
      turnOfSession.set(message.sessionID, message.id);
    },

    "tool.execute.before": async (input, output) => {
      const state = stateFor(input.sessionID);
      const key = GUARDED_TOOLS.has(input.tool) ? actionKey(input.tool, (output as { args?: any })?.args) : null;
      if (!key) return;
      const attempt = (state.counts.get(key) ?? 0) + 1;
      state.counts.delete(key);
      state.counts.set(key, attempt);
      if (state.counts.size > MAX_TRACKED_KEYS) state.counts.delete(state.counts.keys().next().value as string);

      if (attempt > MAX) {
        const isInvalid = input.tool === "invalid";
        const isEdit = input.tool === "edit";
        const what = isInvalid
          ? `this tool call has already FAILED ${MAX} times and was attempted ${attempt} times with the same error`
          : isEdit
            ? `this exact edit (same file, same oldString/newString) has already been attempted ${attempt} times; only the first ${MAX} attempts ran`
            : `this exact command has already run ${MAX} times and was attempted ${attempt} times`;
        throw new Error(
          `blocked: ${what} — re-running it wastes turns and context.\n\n` +
            (isInvalid
              ? `The call keeps failing to parse (usually a write whose content is ` +
                `too long, so its JSON is truncated). Do NOT retry the same write:\n` +
                `1. Split the file into a FIRST small write, then APPEND the rest in ` +
                `follow-up writes (or have a Python script write it with encoding='utf-8').\n` +
                `2. If most of the work is already on disk, stop and finish.\n`
              : isEdit
                ? `Re-submitting the identical edit changes nothing. Do NOT send it again:\n` +
                  `1. If the file already contains what you need, STOP editing and finish the task.\n` +
                  `2. If the edit keeps failing, your oldString does not uniquely match the file ` +
                  `(or equals newString). Re-read the file, then use a DIFFERENT oldString that ` +
                  `appears verbatim, or write the whole file directly.\n`
                : `Do NOT repeat this command without changing the inputs or fixing the cause:\n` +
                  `1. If its output already has what you need, STOP running commands ` +
                  `and write the final deliverable file the task asks for.\n` +
                  `2. If the output is wrong/empty, YOUR SCRIPT is the problem — EDIT ` +
                  `the script (fix parsing/paths/logic) and try again.\n`),
        );
      }
    },
    "tool.execute.after": async (input) => {
      // This hook only runs after a tool succeeds. A denied or failed write
      // must not allow the same test command to run again unchanged.
      if (["edit", "write", "apply_patch", "patch"].includes(input.tool)) stateFor(input.sessionID).counts.clear();
    },
  };
};

export default SuperclawRepeatCommandGuard;
