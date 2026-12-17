// SPDX-License-Identifier: Apache-2.0
import { expect, jest, test } from "bun:test";
import { ToolHeartbeats } from "./tool-heartbeats";

test("elapsed_ms is the time measured since tool.started, not the beat count, so a late beat does not under-report", () => {
  let clock = 1_000;
  const beats: number[] = [];
  const heartbeats = new ToolHeartbeats((event) => { beats.push(event.elapsed_ms); }, 5_000, () => clock);
  jest.useFakeTimers();
  try {
    heartbeats.started({ type: "tool.started", agent_ref: "a", tool_call_id: "c", tool: "bash", input: null });
    clock += 5_000; jest.advanceTimersByTime(5_000);
    // The event loop stalled: the second beat fires 7.3 s after the first.
    clock += 7_300; jest.advanceTimersByTime(5_000);
    expect(beats).toEqual([5_000, 12_300]);
    heartbeats.finished("c");
    clock += 5_000; jest.advanceTimersByTime(5_000);
    expect(beats).toHaveLength(2);
  } finally { heartbeats.stop(); jest.useRealTimers(); }
});
