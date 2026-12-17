// SPDX-License-Identifier: Apache-2.0
import { RuntimeScheduleEventSchema } from "@superclaw/contracts";
import { logger } from "./log";

export function parseScheduleEvent(value: unknown, component: "adapter" | "runtime") {
  const decimal = typeof value === "object" && value !== null && !Array.isArray(value)
    && "kind" in value && value.kind === "event" && "duration_minutes" in value
    && typeof value.duration_minutes === "string" && /^[1-9]\d{0,3}$/.test(value.duration_minutes)
    ? value.duration_minutes : undefined;
  const input = decimal === undefined || typeof value !== "object" || value === null
    ? value : { ...value, duration_minutes: Number(decimal) };
  const parsed = RuntimeScheduleEventSchema.optional().safeParse(input);
  if (parsed.success && decimal !== undefined) {
    logger(component).warn("schedule.event_duration_normalized", { from: "decimal_string" });
  }
  return parsed;
}
