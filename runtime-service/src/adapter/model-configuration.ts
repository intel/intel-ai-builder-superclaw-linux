// SPDX-License-Identifier: Apache-2.0
import { AdapterError } from "./errors";
import type { ModelConfiguration } from "./types";

export function checkModelConfig(config: ModelConfiguration): void {
  if (!config.revision || !["trusted", "phase1-simplified"].includes(config.source)) throw new AdapterError("invalid_input");
  const ids = new Set<string>();
  for (const model of config.models) {
    if (!/^[a-zA-Z0-9_.-]+$/.test(model.id) || ids.has(model.id)) throw new AdapterError("invalid_input");
    ids.add(model.id);
    for (const n of [model.context, model.output, ...(model.input === undefined ? [] : [model.input])]) {
      if (!Number.isSafeInteger(n) || n <= 0) throw new AdapterError("invalid_input");
    }
    if (model.output >= model.context || (model.input !== undefined && model.input > model.context)) throw new AdapterError("invalid_input");
    if (config.source === "phase1-simplified" && model.context !== 65536) throw new AdapterError("invalid_input");
  }
  if (config.compactionReserve !== undefined && (!Number.isSafeInteger(config.compactionReserve) || config.compactionReserve < 0 ||
      config.models.some((model) => config.compactionReserve !== undefined && config.compactionReserve >= model.context))) {
    throw new AdapterError("invalid_input");
  }
}
