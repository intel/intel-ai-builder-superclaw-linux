// SPDX-License-Identifier: Apache-2.0
import type { PluginInput } from "@opencode-ai/plugin";

// The delegation depth the OpenCode Adapter follows when it resolves a session to its thread.
const MAX_DEPTH = 32;

/**
 * Shared session ownership rules; each plugin keeps its own instance and business state.
 * An in-process approximation of the OpenCode Adapter's thread resolution, which follows native parent links: plugins run
 * inside OpenCode and cannot call the Adapter, so ownership is kept from session events and the native store.
 */
export class SessionLineage {
  private readonly parents = new Map<string, string>();
  private readonly roots = new Set<string>();

  constructor(private readonly client: PluginInput["client"], private readonly log: (message: string) => Promise<unknown>) {}

  rootOf(sessionID: string): string {
    let current = sessionID;
    for (let depth = 0; depth < MAX_DEPTH; depth++) {
      const parent = this.parents.get(current);
      if (!parent) return current;
      current = parent;
    }
    return current;
  }

  recordRoot(sessionID: string): void {
    this.roots.add(sessionID);
  }

  event(input: unknown): void {
    const event = input as { type?: string; properties?: { info?: { id?: unknown; parentID?: unknown }; sessionID?: unknown } };
    if (event.type === "session.deleted") {
      const id = event.properties?.sessionID ?? event.properties?.info?.id;
      if (typeof id === "string") {
        this.parents.delete(id);
        this.roots.delete(id);
      }
      return;
    }
    if (event.type !== "session.created") return;
    const id = event.properties?.info?.id;
    const parent = event.properties?.info?.parentID;
    if (typeof id === "string" && typeof parent === "string" && parent) this.parents.set(id, parent);
  }

  /**
   * Native task resumption emits no session.created, and the native task tool adopts any existing session by ID with its
   * native parent, including one this process has not seen since a restart. Follows the native parent links up to a
   * known session or a root, as the Adapter does. Throws, so the task call is rejected, when the native store cannot
   * confirm the owner: guessing one would attribute the session's results to the wrong thread.
   */
  async resumeTask(sessionID: string, args: unknown): Promise<void> {
    if (typeof args !== "object" || args === null) return;
    const resumed = (args as { task_id?: unknown }).task_id;
    // Keep any already-known ownership, and never turn an observed root prompt into a child just because a task names its ID.
    if (typeof resumed !== "string" || !resumed.startsWith("ses") || resumed === sessionID || this.known(resumed)) return;
    const links = new Map<string, string>();
    let current = resumed;
    for (let depth = 0; depth < MAX_DEPTH; depth++) {
      const session = await this.nativeSession(resumed, current);
      if (session === null) {
        // The native task tool starts a fresh session for an unknown ID, and session.created records its owner.
        if (current === resumed) return;
        return this.reject(resumed, "parent_not_found");
      }
      if (!session.parentID) {
        this.adopt(links);
        this.roots.add(current);
        return;
      }
      if (session.parentID === current || links.has(session.parentID)) return this.reject(resumed, "parent_loop");
      links.set(current, session.parentID);
      if (this.known(session.parentID)) {
        this.adopt(links);
        return;
      }
      current = session.parentID;
    }
    return this.reject(resumed, "too_deep");
  }

  private known(sessionID: string): boolean {
    return this.parents.has(sessionID) || this.roots.has(sessionID);
  }

  private adopt(links: Map<string, string>): void {
    for (const [child, parent] of links) this.parents.set(child, parent);
  }

  /** The native session's parent link, or null when the native store does not have the session. */
  private async nativeSession(resumed: string, id: string): Promise<{ parentID?: string } | null> {
    // The request is built outside the catch so a programming error is not mistaken for an unavailable store.
    const request = this.client.session.get({ path: { id } });
    let result: Awaited<typeof request>;
    try {
      result = await request;
    } catch (error) {
      return this.reject(resumed, error instanceof Error ? error.name : typeof error);
    }
    if (result.response.status === 404) return null;
    if (result.error !== undefined) return this.reject(resumed, `http_${result.response.status}`);
    if (!result.data || result.data.id !== id) return this.reject(resumed, "invalid_response");
    return { parentID: typeof result.data.parentID === "string" ? result.data.parentID : undefined };
  }

  private async reject(resumed: string, reason: string): Promise<never> {
    await this.log(`session.lineage_lookup_failed session=...${resumed.slice(-12)} reason=${reason} outcome=rejected`);
    throw new Error("TASK RESUME REJECTED: the conversation that owns this task_id could not be confirmed, so the subagent " +
      "was not resumed. Call task again without task_id to start a fresh subagent.");
  }
}
