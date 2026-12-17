// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { loadPlugin } from "../../harness";

const PAGE = "https://example.com/Case_(x)?q=Keep#section";
const IMAGE = "https://images.example.com/photo.jpg";

async function setup(unreadable = false, loggingUnavailable = false) {
  const logs: string[] = [];
  const hooks = await loadPlugin("94_superclaw_web_citations.ts", { client: {
    app: { log: async ({ body }: { body: { message: string } }) => {
      if (loggingUnavailable) throw new Error("logging unavailable");
      logs.push(body.message);
    } },
    session: { get: async () => {
      if (unreadable) throw new Error("lookup failed");
      return { data: { id: "ses_resumed", parentID: "root" }, response: { status: 200 } };
    } },
  } as never });
  const user = (sessionID = "root") => hooks["chat.message"]?.({ sessionID } as never, { message: { sessionID }, parts: [] } as never);
  const before = (tool: string, args: unknown = {}, sessionID = "root") => hooks["tool.execute.before"]?.({ tool, sessionID, callID: "call" }, { args });
  const after = (tool: string, metadata: object = {}, args: unknown = {}, sessionID = "root", output = "") =>
    hooks["tool.execute.after"]?.({ tool, sessionID, callID: "call", args }, { title: "", metadata, output });
  const complete = async (text: string, sessionID = "root") => {
    const output = { text };
    await hooks["experimental.text.complete"]?.({ sessionID, messageID: "message", partID: "part" }, output);
    return output.text;
  };
  await user();
  return { hooks, logs, user, before, after, complete };
}

test("observed URLs work in prose, Markdown and optional source lists without format warnings", async () => {
  const { after, complete, logs } = await setup();
  await after("sc_search_web", { source_pages: [{ url: PAGE, title: "Page" }] });
  for (const text of ["Plain answer without links", `See ${PAGE}.`, `查看${PAGE}。`, `[Page](${PAGE})`,
    `**${PAGE}**`, `_${PAGE}_`, `~~${PAGE}~~`,
    `### Sources\n- ${PAGE}`, `Claim [1]\nreference:\n[1] ${PAGE}`, `See ${PAGE.replace("https:", "HTTPS:")}`]) {
    expect(await complete(text)).toBe(text);
  }
  expect(logs).toEqual([]);
});

test("only structured metadata verifies links, preserving path, query and fragment case", async () => {
  const { after, complete, logs } = await setup();
  await after("sc_search_web", { source_pages: [{ url: PAGE }], sources: ["https://invented.example"] }, {}, "root", "https://invented.example");
  const text = `See ${PAGE.replace("Case", "case")} and https://invented.example twice https://invented.example`;
  const checked = await complete(text);
  expect(checked).toBe(text + "\n\nNote: 2 link(s) did not appear in this turn's search results or successfully fetched URLs; their sources are unverified.");
  expect(await complete(checked)).toBe(checked);
  expect(logs).toEqual(["source.unverified session_id=root unverified_urls=2"]);
  expect(logs.join()).not.toContain("example");
  for (const url of [PAGE.replace("Keep", "keep"), PAGE.replace("section", "Section")]) {
    expect(await complete(`See ${url}`)).toContain("sources are unverified");
  }
});

test("a trailing slash, a leading www. and host case do not make an observed link unverified", async () => {
  const { after, complete } = await setup();
  await after("sc_search_web", { source_pages: [{ url: "https://www.example.com/news/Item" }, { url: "https://example.org/" }] });
  for (const text of ["See https://example.com/news/Item/.", "See https://WWW.Example.com/news/Item", "See https://example.org"]) {
    expect(await complete(text)).toBe(text);
  }
  expect(await complete("See https://example.com/news/item")).toContain("sources are unverified");
});

test("webfetch accepts only successfully completed fetches as sources", async () => {
  const { before, after, complete } = await setup();
  await before("webfetch", { url: PAGE });
  expect(await complete(`See ${PAGE}`)).toContain("sources are unverified");
  await after("webfetch", {}, { url: PAGE });
  expect(await complete(`See ${PAGE}`)).toBe(`See ${PAGE}`);
});

test("code examples and image presentation do not become webpage citations", async () => {
  const { after, complete } = await setup();
  await after("sc_search_web", { images: [{ url: IMAGE }] });
  const text = `![photo](${IMAGE}) [download image](${IMAGE})\n\`https://code.example\`\n\`\`\`text\nhttps://code.example\n\`\`\`\n~~~\nhttps://code.example\n~~~`;
  expect(await complete(text)).toBe(text);
  expect(await complete("![photo](https://unobserved.example/picture.jpg)")).toBe("![photo](https://unobserved.example/picture.jpg)");
  expect(await complete("参考 https://unobserved.example/report")).toBe("参考 https://unobserved.example/report\n\n注：1 个链接未出现在本轮搜索结果或成功读取的网页记录中，来源未验证。");
});

test("child and resumed-child observations belong to the root turn; child text is left alone", async () => {
  const { hooks, before, after, user, complete } = await setup();
  await hooks.event?.({ event: { type: "session.created", properties: { info: { id: "child", parentID: "root" } } } } as never);
  await after("sc_search_web", { source_pages: [{ url: PAGE }] }, {}, "child");
  await user("child");
  expect(await complete(`See ${PAGE}`)).toBe(`See ${PAGE}`);
  expect(await complete("See https://unknown.example", "child")).toBe("See https://unknown.example");
  await before("task", { task_id: "ses_resumed" });
  await after("webfetch", {}, { url: "https://fetched.example" }, "ses_resumed");
  expect(await complete("See https://fetched.example")).toBe("See https://fetched.example");
});

test("a new turn clears observations, threads stay separate and deleting a root forgets it", async () => {
  const { hooks, after, before, user, complete } = await setup();
  await after("webfetch", {}, { url: PAGE });
  await user("other");
  await before("sc_search_web", {}, "other");
  expect(await complete(`See ${PAGE}`, "other")).toContain("sources are unverified");
  await user();
  expect(await complete(`See ${PAGE}`)).toBe(`See ${PAGE}`); // No web tool this turn: no provenance claim.
  await before("sc_search_web");
  expect(await complete(`See ${PAGE}`)).toContain("sources are unverified");
  await hooks.event?.({ event: { type: "session.deleted", properties: { info: { id: "root" } } } } as never);
  expect(await complete(`See ${PAGE}`)).toBe(`See ${PAGE}`);
});

test("tracking limits disable checks rather than flagging links whose evidence was lost", async () => {
  const { after, complete, user } = await setup();
  const pages = Array.from({ length: 512 }, (_, n) => ({ url: `https://example.com/${n}` }));
  await after("sc_search_web", { source_pages: pages });
  expect(await complete("See https://unknown.example")).toContain("sources are unverified");
  await after("sc_search_web", { source_pages: [{ url: "https://example.com/overflow" }] });
  expect(await complete("See https://unknown.example")).toBe("See https://unknown.example");
  await user();
  await after("webfetch", {}, { url: PAGE });
  for (let n = 0; n < 64; n++) await user(`other-${n}`);
  await after("webfetch", {}, { url: "https://other.example" });
  expect(await complete(`See ${PAGE}`)).toBe(`See ${PAGE}`);
});

test("unconfirmed resumed ownership skips disclosure without rejecting the task", async () => {
  const { before, complete } = await setup(true);
  await before("sc_search_web");
  await expect(before("task", { task_id: "ses_resumed" })).resolves.toBeUndefined();
  expect(await complete("See https://unknown.example")).toBe("See https://unknown.example");
});

test("logging transport failures do not block the source note or resumed task", async () => {
  const { before, after, complete } = await setup(true, true);
  await after("sc_search_web", { source_pages: [{ url: PAGE }] });
  expect(await complete("See https://unknown.example")).toContain("sources are unverified");
  await expect(before("task", { task_id: "ses_resumed" })).resolves.toBeUndefined();
  expect(await complete("See https://unknown.example")).toBe("See https://unknown.example");
});
