// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { assertHomeMounted } from "./mount";

test("home must be its own mount, not merely an existing directory under a mounted parent", () => {
  const mounts = "1 0 0:1 / / rw - overlay overlay rw\n2 1 0:2 / /home rw - tmpfs tmpfs rw\n";
  expect(() => assertHomeMounted("/home/agent", mounts)).toThrow("SUPERCLAW_HOME must be a mounted volume");
  expect(() => assertHomeMounted("/home/agent/../agent", `${mounts}3 2 0:3 / /home/agent rw - ext4 /dev/test rw\n`)).not.toThrow();
});

test("mountinfo encodes spaces and backslashes in mount targets", () => {
  expect(() => assertHomeMounted("/data/home dir\\name", "3 2 0:3 / /data/home\\040dir\\134name rw - ext4 /dev/test rw\n")).not.toThrow();
});
