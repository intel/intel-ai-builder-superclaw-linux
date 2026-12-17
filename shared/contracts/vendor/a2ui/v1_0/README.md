<!-- SPDX-License-Identifier: Apache-2.0 -->
# A2UI v1.0 validation schemas

These files are copied byte-for-byte from the npm package
[`@a2ui/web_core@0.15.0`](https://www.npmjs.com/package/@a2ui/web_core/v/0.15.0),
under `src/v1_0/schemas/` (`package/src/v1_0/schemas/` in the npm tarball).
The source package's `package.json` was checked for version `0.15.0` before copying.
Upstream: [A2UI](https://github.com/a2ui-project/a2ui), licensed under Apache-2.0.

| File | SHA-256 |
|---|---|
| `common_types.json` | `e68e5c6acfbf62098e5695fea89702097d1ff10a5b5fade5df824795be577620` |
| `agent_to_renderer.json` | `1b1ab874ce338fd11e827397b8140e60ae9143106a91772119475a272cfe6531` |
| `catalog_definition.json` | `7dac9e3acf00453c6dceff2c2b89516e921c915e0bb53cdb51b4c79e199c66ef` |

Keep the upstream JSON unchanged. The contract tests load these local files;
they do not fetch schemas from the network. The official message schema's
`catalog.json` reference is mapped to the generated SuperClaw catalog in Ajv.
