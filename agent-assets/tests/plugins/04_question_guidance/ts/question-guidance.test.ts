// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { loadPlugin } from "../../harness";

describe("question tool guidance", () => {
  test("appends bilingual rules and valid argument examples while preserving the original description and schema", async () => {
    const hooks = await loadPlugin("04_question_guidance.ts", {});
    const original = 'When custom is enabled, do not include Other or catch-all options. Set multiple: true for multiple answers.';
    const parameters = { type: "object", properties: { questions: { type: "array" } }, required: ["questions"] };
    const output = { description: original, parameters };
    await hooks["tool.definition"]?.({ toolID: "question" }, output as never);

    expect(output.description.startsWith(original + "\n")).toBe(true);
    expect(output.parameters).toBe(parameters);
    expect(output.parameters).toEqual({ type: "object", properties: { questions: { type: "array" } }, required: ["questions"] });
    expect(output.description).toContain("Options are complete answers, not input actions");
    expect(output.description).toContain("Preserve real Other categories");
    expect(output.description).toContain("Match the user's language");
    expect(output.description).toContain("选项只放完整答案，不放输入操作");
    const examples = output.description.split("\n").filter((line) => line.startsWith('{"questions":')).map((line) => JSON.parse(line));
    expect(examples).toEqual([
      { questions: [{ question: "What is the project code?", header: "Code", options: [] }] },
      { questions: [{ question: "项目代号是什么？", header: "代号", options: [] }] },
      { questions: [{ question: "Notification frequency?", header: "Frequency", options: [
        { label: "Daily", description: "Once a day" }, { label: "Weekly", description: "Once a week" },
      ] }] },
      { questions: [{ question: "通知频率？", header: "频率", options: [
        { label: "每天", description: "每日一次" }, { label: "每周", description: "每周一次" },
      ] }] },
    ]);
  });

  test("leaves other tools and custom tools unchanged", async () => {
    const hooks = await loadPlugin("04_question_guidance.ts", {});
    for (const toolID of ["bash", "sc_schedule", "sc_memory", "custom_question"]) {
      const output = { description: "Original description.", parameters: { type: "object" } };
      await hooks["tool.definition"]?.({ toolID }, output as never);
      expect(output).toEqual({ description: "Original description.", parameters: { type: "object" } });
    }
  });
});
