// SPDX-License-Identifier: Apache-2.0
// Failures of the services the Runtime entry starts and watches, and the exit codes they map to.
// The entry never exits 0 on a service failure; only a requested stop exits 0.
import { RUNTIME_EXIT_CODES as EXIT_CODES } from "@superclaw/contracts";
export { EXIT_CODES };

export type ManagedServiceName = "lrm" | "agent";

/** A managed service exited (during startup or after it) or did not become ready within its limit. */
export class ManagedServiceError extends Error {
  constructor(readonly service: ManagedServiceName, readonly kind: "exited" | "timeout") {
    super(`${service} ${kind === "exited" ? "exited unexpectedly" : "did not become ready in time"}`);
  }
}

export function exitCodeFor(error: unknown): number {
  if (!(error instanceof ManagedServiceError)) return EXIT_CODES.failure;
  return error.kind === "timeout" ? EXIT_CODES.serviceTimeout : EXIT_CODES.serviceExited;
}

/** A child process the entry starts after listening, waits for and stops last. */
export interface ManagedProcess {
  start(): void;
  /** Resolves once healthy; rejects with ManagedServiceError, or with the signal's reason when aborted. */
  waitReady(signal?: AbortSignal): Promise<void>;
  readonly ready: boolean;
  /** Resolves with the exit code once the process has exited; requires start(). */
  readonly exited: Promise<number>;
  stop(): Promise<void>;
}
