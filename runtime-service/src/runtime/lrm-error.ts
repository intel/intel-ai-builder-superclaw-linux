// SPDX-License-Identifier: Apache-2.0
export class LrmError extends Error {
  constructor(readonly code: string, readonly status: number, message: string, readonly allow?: string) { super(message); }
}
