// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, test } from "bun:test";
import { MIN_INTERVAL_ENV, scheduleLimits } from "./schedule-store";

afterEach(() => { delete process.env[MIN_INTERVAL_ENV]; });

test("the shortest schedule gap is 5 minutes unless the environment sets it", () => {
  expect(scheduleLimits().minIntervalMinutes).toBe(5);
  process.env[MIN_INTERVAL_ENV] = "1";
  expect(scheduleLimits().minIntervalMinutes).toBe(1);
  expect(scheduleLimits({ minIntervalMinutes: 7 }).minIntervalMinutes).toBe(7);
});

test("an environment value that is not a whole number of minutes fails explicitly", () => {
  for (const bad of ["0", "1.5", "abc"]) {
    process.env[MIN_INTERVAL_ENV] = bad;
    expect(() => scheduleLimits()).toThrow(MIN_INTERVAL_ENV);
  }
});
