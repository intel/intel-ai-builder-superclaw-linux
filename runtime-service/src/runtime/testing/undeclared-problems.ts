// SPDX-License-Identifier: Apache-2.0
// Test preload helper: every Problem a test provokes must be declared by its route in RUNTIME_ROUTES.
import { afterEach } from "bun:test";
import { watchUndeclaredProblems, type UndeclaredProblem } from "../http";

let seen: UndeclaredProblem[] = [];
watchUndeclaredProblems((problem) => { seen.push(problem); });

/** The undeclared Problems seen since the last call; a test that provokes one on purpose takes it here. */
export function takeUndeclaredProblems(): UndeclaredProblem[] {
  const taken = seen;
  seen = [];
  return taken;
}

afterEach(() => {
  const left = takeUndeclaredProblems();
  if (left.length) {
    throw new Error(`Undeclared Problems (add them to the route's errors in RUNTIME_ROUTES): ${
      left.map((p) => `${p.method} ${p.route} ${p.code}`).join("; ")}`);
  }
});
