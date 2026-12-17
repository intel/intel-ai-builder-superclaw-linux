// SPDX-License-Identifier: Apache-2.0
import { LRM_ALIASES, type LrmInstanceInternalModelInfo } from "@superclaw/contracts";
import type { ModelConfiguration } from "../adapter/types";
import { LrmError } from "./lrm-error";

// An alias whose image input LRM could not determine (always auto, for now) keeps declaring it, so its images still
// reach the upstream; LRM then names an upstream refusal. A known text-only alias gets no images: the pinned OpenCode
// replaces them with a note telling the model to inform the user. A changed value changes the configuration key and
// replaces OpenCode.
const UNKNOWN_VISION = true;

export function modelConfiguration(info: LrmInstanceInternalModelInfo): ModelConfiguration {
  if (info.aliases.length !== LRM_ALIASES.length ||
      new Set(info.aliases.map((item) => item.alias)).size !== LRM_ALIASES.length) {
    throw new LrmError("lrm_invalid_response", 502, "LRM must report each fixed model alias exactly once");
  }
  const models: ModelConfiguration["models"][number][] = [];
  for (const item of info.aliases) {
    if (item.status !== "ready") {
      if (item.window !== null) throw new LrmError("lrm_invalid_response", 502, "An unavailable alias must not report a window");
      continue;
    }
    const window = item.window;
    if (!window || !item.model) throw new LrmError("lrm_invalid_response", 502, "A ready alias must report its model and window");
    if (window.output_reserve <= 0 || window.output_reserve >= window.context ||
        window.safety < 0 || window.usable !== window.context - window.output_reserve - window.safety ||
        window.usable <= 0 ||
        item.model.model_id !== window.model_id || item.model.upstream_id !== window.upstream_id) {
      throw new LrmError("lrm_invalid_response", 502, "LRM returned inconsistent model windows");
    }
    models.push({ id: item.alias, context: window.context, input: window.usable, output: window.max_output, vision: item.vision ?? UNKNOWN_VISION });
  }
  // limit.input is already net of LRM's output reserve and safety margin.
  // The pinned OpenCode subtracts compaction.reserved from it again unless explicitly zero.
  return { revision: `lrm-${info.effective_revision}`, source: "trusted", compactionReserve: 0,
    models: LRM_ALIASES.flatMap((alias) => models.filter((model) => model.id === alias)) };
}
