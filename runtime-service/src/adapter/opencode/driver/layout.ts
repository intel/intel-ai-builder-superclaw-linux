// SPDX-License-Identifier: Apache-2.0
import type { ProjectExtensionLayout } from "../../types";

/** Workspace-root configuration files OpenCode reads in addition to `.opencode/opencode.json`. */
export const ROOT_PROJECT_CONFIG_NAMES = ["opencode.json", "opencode.jsonc"] as const;

/** Where OpenCode reads project extensions: `.opencode/skills/<name>/SKILL.md` and `.opencode/opencode.json`. */
export const OPENCODE_EXTENSION_LAYOUT: ProjectExtensionLayout = {
  root: ".opencode",
  skills: "skills",
  reservedWorkspaceEntries: [".opencode", ...ROOT_PROJECT_CONFIG_NAMES],
};
