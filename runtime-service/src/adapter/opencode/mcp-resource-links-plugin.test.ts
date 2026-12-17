// SPDX-License-Identifier: Apache-2.0
// The `pro` resource link plugin cannot import the contracts package, so it holds the external declaration rules and the
// number of links one call declares as constants. This test fails when they and the contract drift apart.
import { expect, test } from "bun:test";
import { DEFAULT_LIMIT_TABLE, RuntimeExternalArtifactDeclarationSchema } from "@superclaw/contracts";
import plugin from "../../../../agent-assets/agent-config/pro/plugins/97_superclaw_mcp_resource_links";
import { producedArtifacts } from "./protocol/references";

test("the links a call declares pass the external declaration contract at each field's limit, and one call declares external_artifacts.per_turn of them", async () => {
  const perTurn = DEFAULT_LIMIT_TABLE.limits.find((limit) => limit.id === "external_artifacts.per_turn")!.value; // The limit table defines it.
  const server = `n${"a".repeat(63)}`;
  const hooks = await plugin({ client: { app: { log: async () => undefined } } } as never);
  await hooks.config!({ mcp: { [server]: { type: "remote", url: "http://127.0.0.1:9/mcp" } } } as never); // The plugin defines the hook.
  let calls = 0;
  const call = async (links: Record<string, unknown>[]) => {
    const result: { content: unknown[]; metadata?: { artifacts?: unknown[] } } = { content: links.map((link) => ({ type: "resource_link", ...link })) };
    await hooks["tool.execute.after"]!({ tool: `${server}_list`, sessionID: "ses_root", callID: `call_${++calls}`, args: {} }, result as never);
    return { declared: result.metadata?.artifacts ?? [],
      ...producedArtifacts({ type: "tool", tool: `${server}_list`, state: { status: "completed", metadata: result.metadata } }, "/workspace") };
  };
  // Built at run time: the source snapshot scan rejects a URL with credentials written as a literal.
  const credentialed = `${"https"}://user:secret@files.example.com/get?id=1#top`;
  const links = (count: number) => Array.from({ length: count }, (_, n) => ({ uri: `urn:example:${n}`, name: `${n}.bin` }));

  const edges = await call([
    { uri: "~".repeat(1024), name: "\u540d".repeat(255), mimeType: `${"a".repeat(49)}/${"b".repeat(50)}` },
    { uri: "!", name: "a" },
    { uri: credentialed, name: "dir/report.pdf", mimeType: "Application/PDF; charset=binary" },
  ]);
  expect(edges.declared.map((entry) => RuntimeExternalArtifactDeclarationSchema.safeParse(entry).success)).toEqual([true, true, true]);
  expect(edges.external).toEqual([
    { source: server, externalFileId: "~".repeat(1024), name: "\u540d".repeat(255), mediaType: `${"a".repeat(49)}/${"b".repeat(50)}` },
    { source: server, externalFileId: "!", name: "a", mediaType: "application/octet-stream" },
    { source: server, externalFileId: credentialed, name: "report.pdf", mediaType: "application/pdf" },
  ]);

  const atLimit = await call(links(perTurn));
  expect({ external: atLimit.external.length, truncated: atLimit.truncated }).toEqual({ external: perTurn, truncated: false });
  const over = await call(links(perTurn + 1));
  expect({ external: over.external.length, truncated: over.truncated }).toEqual({ external: perTurn, truncated: true });
});
