// SPDX-License-Identifier: Apache-2.0
import { RuntimeInfoSchema } from "@superclaw/contracts";

declare const SUPERCLAW_BUILD_METADATA: string | undefined;

/** Throws when the package version or injected build metadata is invalid. */
export function runtimeVersion(base: string, metadata: string | undefined): string {
  if (base.includes("+") || !RuntimeInfoSchema.shape.version.safeParse(base).success) {
    throw new Error("Runtime package version must be SemVer without build metadata");
  }
  if (metadata === undefined) return `${base}+source.unbuilt`;
  if (typeof metadata !== "string" || !/^g\.[0-9a-f]{40}(\.dirty)?$/.test(metadata)) {
    throw new Error("Runtime build metadata must contain a full Git SHA and optional dirty marker");
  }
  return `${base}+${metadata}`;
}

export const BUILD_METADATA: string | undefined =
  typeof SUPERCLAW_BUILD_METADATA === "undefined" ? undefined : SUPERCLAW_BUILD_METADATA;
