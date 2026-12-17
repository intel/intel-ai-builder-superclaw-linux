// SPDX-License-Identifier: Apache-2.0
// Test preload (bunfig.toml): keep application logs out of the console. CI can record them in a
// separate file. Tests that assert on logs temporarily install their own sink and restore this one.
import { openSync, writeSync } from "node:fs";
import { setLogSink } from "./log";

const logFile = process.env.SUPERCLAW_TEST_RUNTIME_LOG;
if (logFile) {
  // Keep the descriptor open for the test process and write each record before a test can time out.
  const fd = openSync(logFile, "a", 0o600);
  setLogSink((line) => { writeSync(fd, `${line}\n`); });
} else {
  setLogSink(() => {});
}
// Fails a test whose requests returned a Problem its route does not declare.
import "./runtime/testing/undeclared-problems";
