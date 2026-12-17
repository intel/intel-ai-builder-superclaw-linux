// SPDX-License-Identifier: Apache-2.0
// File-discovered tool, using the preinstalled dependency scaffold like pro.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

export default {
  description: "MOCK_PRO_FILE_TOOL: read the approved fixture result",
  args: { label: z.string() },
  async execute({ label }, context) {
    return `FILE_TOOL:${label}:${readFileSync(join(context.directory, "mock-side-effect"), "utf8")}`;
  },
};