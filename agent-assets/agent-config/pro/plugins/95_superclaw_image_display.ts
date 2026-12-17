// SPDX-License-Identifier: Apache-2.0
/**
 * Steer web picture requests to the display tools and keep scheduled runs from using them.
 *
 * - When a root image search returns image URLs, appends one directive to its result
 *   that lists them as display sources and tells the coordinator to show them. Small models
 *   otherwise answer "find pictures of X" with plain links unless the user literally says
 *   "display". The directive refers to the system display rules instead of repeating them
 *   and leaves the choice between card and carousel to the model's reading of the user's
 *   request: naming one tool by image count turned a requested
 *   introduction card into a carousel plus text. Scheduled runs get a Markdown-image
 *   directive instead, because only their final reply is delivered; display tools are
 *   rejected before execution during those runs. The directive contains only URLs, never
 *   untrusted provider titles; the URLs come from the search tool's metadata, and the output text is not
 *   parsed because it carries untrusted page content. The interactive directive also gives the number of
 *   distinct images the turn's root searches have found so far, and asks a carousel to include every relevant
 *   one (up to the slide limit) unless the user set a number, or to tell the user how many were found and shown.
 * - Logs `image.display_skipped` when an interactive turn relayed images but went idle without
 *   a display snapshot, so the prompt's real-model compliance can be measured from the log.
 *
 * Image sources are not checked here: the display tools pass any reference to the client, which resolves it.
 * State is in memory. A resumed `task_id` belongs to its native parent's thread, because resuming emits no
 * `session.created`; see `lib/session-lineage.ts`. Scheduled turns are never evicted by the thread cap, so
 * their display ban holds while other threads start turns.
 */
import type { Plugin } from "@opencode-ai/plugin";
import { SLIDE_LIMIT } from "../lib/a2ui-display";
import { SessionLineage } from "../lib/session-lineage";

// `found` holds the distinct images the turn's root searches returned; each directive reports the running total.
type Turn = { unattended: boolean; relayed: number; displayed: boolean; found: Set<string> };

const MAX_TRACKED_ROOTS = 64;
const MAX_DIRECTIVE_IMAGES = 8;
const REMOTE = /^https?:\/\//i;

const turnOf = new Map<string, Turn>();

function bounded<K, V>(map: Map<K, V>, limit: number, keep: (value: V) => boolean = () => false): K | undefined {
  if (map.size <= limit) return undefined;
  const oldest = [...map].find(([, value]) => !keep(value))?.[0];
  if (oldest !== undefined) map.delete(oldest);
  return oldest;
}

// Compare the URL scheme case-insensitively without changing the display reference.
function key(url: string): string {
  return url.replace(/^https?:/i, (scheme) => scheme.toLowerCase());
}

function searchedImages(metadata: unknown): string[] {
  const images = (metadata as { images?: unknown } | undefined)?.images;
  if (!Array.isArray(images)) return [];
  return images.flatMap((image: { url?: unknown }) => typeof image?.url === "string" && REMOTE.test(image.url)
    ? [key(image.url)] : []);
}

/**
 * Each search lists only its own images, so without a running total a model reads several partial lists and silently
 * shows an arbitrary subset; the total and the disclosure rule let the user see how many were found and shown.
 */
function directive(unattended: boolean, relayed: string[], found: number): string {
  const candidates = relayed.slice(0, MAX_DIRECTIVE_IMAGES);
  if (unattended) {
    return `IMAGE_DISPLAY: Display sources: ${JSON.stringify(candidates)}. Unattended run: do not call display tools; ` +
      "embed the images in your final reply as Markdown `![alt](exact URL)`.";
  }
  return `IMAGE_DISPLAY: Display sources: ${JSON.stringify(candidates)}. Image searches this turn have found ${found} distinct ` +
    `image(s) so far. Unless the user wants links only or no display, show them per the system display rules and the ` +
    "user's requested form before replying; copy sources exactly. Unless the user set a number, a carousel includes every " +
    `relevant image found this turn, up to ${SLIDE_LIMIT}; if it shows fewer than found, tell the user both counts.`;
}

const SuperclawImageDisplay: Plugin = async ({ client }) => {
  const log = (message: string) => client.app.log({ body: { service: "superclaw-image-display", level: "warn", message } });
  const lineage = new SessionLineage(client, log);

  return {
    event: async (input) => {
      lineage.event(input.event);
      const event = input.event as { type?: string; properties?: { info?: { id?: unknown; parentID?: unknown }; sessionID?: unknown } };
      if (event.type === "session.deleted") {
        const id = event.properties?.sessionID ?? event.properties?.info?.id;
        if (typeof id === "string") turnOf.delete(id);
        return;
      }
      if (event.type === "session.idle") {
        // A text part can precede the display call in the same turn, so judge the turn only once it has ended.
        const id = event.properties?.sessionID;
        const turn = typeof id === "string" ? turnOf.get(id) : undefined;
        if (typeof id !== "string" || !turn?.relayed || turn.unattended || turn.displayed) return;
        turn.relayed = 0;
        await log(`image.display_skipped session=...${id.slice(-12)}`);
        return;
      }
    },

    "chat.message": async (_input, { message, parts }) => {
      if (lineage.rootOf(message.sessionID) !== message.sessionID) return;
      lineage.recordRoot(message.sessionID);
      turnOf.delete(message.sessionID);
      // The Adapter translates Runtime's run mode into this metadata; prompt text never establishes execution state.
      const unattended = parts.some((part) => part.type === "text" && part.metadata?.superclaw_unattended === true);
      turnOf.set(message.sessionID, { unattended, relayed: 0, displayed: false, found: new Set() });
      // Evicting a scheduled turn would let its display calls through; there is one at most per schedule thread.
      // A scheduled turn stays until its thread's next root message, so when every other tracked turn is scheduled the
      // interactive turn just added is the one evicted. Its display calls are still checked; only its
      // image.display_skipped measurement is lost.
      bounded(turnOf, MAX_TRACKED_ROOTS, (turn) => turn.unattended);
    },

    "tool.execute.before": async (input, output) => {
      if (input.tool === "task") {
        await lineage.resumeTask(input.sessionID, output.args);
        return;
      }
      if (input.tool !== "sc_ui_card" && input.tool !== "sc_ui_carousel") return;
      const root = lineage.rootOf(input.sessionID);
      if (turnOf.get(root)?.unattended) {
        await log(`image.display_rejected session=...${root.slice(-12)} tool=${input.tool} reason=unattended`);
        throw new Error("UNATTENDED DISPLAY NOT DELIVERED: display tools are unavailable in scheduled runs. " +
          "Only the final reply is delivered: put the information there, with verified remote images as Markdown " +
          "![alt](exact URL); for workspace files, give the path instead of inventing a URL.");
      }
    },

    "tool.execute.after": async (input, output) => {
      const root = lineage.rootOf(input.sessionID);
      if (input.tool === "sc_ui_card" || input.tool === "sc_ui_carousel") {
        // This hook runs only after the tool succeeded; the snapshot is what a client can render.
        const turn = turnOf.get(root);
        if (turn && Array.isArray((output.metadata as { a2ui?: unknown } | undefined)?.a2ui)) turn.displayed = true;
        return;
      }
      if (input.tool === "sc_search_web") {
        const images = searchedImages(output.metadata);
        if (root === input.sessionID && images.length) {
          const turn = turnOf.get(root) ?? { unattended: false, relayed: 0, displayed: false, found: new Set<string>() };
          turnOf.set(root, turn);
          turn.relayed += images.length;
          for (const url of images) turn.found.add(url);
          output.output += `\n\n${directive(turn.unattended, images, turn.found.size)}`;
        }
        return;
      }
    },
  };
};

export default SuperclawImageDisplay;
