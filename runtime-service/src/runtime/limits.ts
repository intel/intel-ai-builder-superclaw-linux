// SPDX-License-Identifier: Apache-2.0
import { DEFAULT_LIMIT_TABLE, type LimitId } from "@superclaw/contracts";

/** A value of the contract's limit table; the Runtime reads its limits from there and keeps no constant of its own. */
export function limitValue(id: LimitId): number {
  const row = DEFAULT_LIMIT_TABLE.limits.find((entry) => entry.id === id);
  if (!row) throw new Error(`The limit table has no ${id}`);
  return row.value;
}
