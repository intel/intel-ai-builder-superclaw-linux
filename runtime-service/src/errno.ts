// SPDX-License-Identifier: Apache-2.0
/** The errno name of a Node file system error (`ENOENT`, `EROFS`, ...), or undefined for any other value. */
export function errno(error: unknown): string | undefined {
  return error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
}
