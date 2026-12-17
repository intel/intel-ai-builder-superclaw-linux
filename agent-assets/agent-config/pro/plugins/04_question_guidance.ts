// SPDX-License-Identifier: Apache-2.0
import type { Plugin } from "@opencode-ai/plugin";

// Model-facing bilingual examples show the argument shape without changing native validation or answers.
const GUIDANCE = [
  "The client already provides a free-text input. Options are complete answers, not input actions; use [] for open values. Preserve real Other categories. Match the user's language.",
  "客户端已有自由输入框。选项只放完整答案，不放输入操作；开放值用空数组。保留真实的其他类别，跟随用户语言。",
  "Argument shapes, not text to copy / 参数形状，不要照抄文字:",
  '{"questions":[{"question":"What is the project code?","header":"Code","options":[]}]}',
  '{"questions":[{"question":"项目代号是什么？","header":"代号","options":[]}]}',
  '{"questions":[{"question":"Notification frequency?","header":"Frequency","options":[{"label":"Daily","description":"Once a day"},{"label":"Weekly","description":"Once a week"}]}]}',
  '{"questions":[{"question":"通知频率？","header":"频率","options":[{"label":"每天","description":"每日一次"},{"label":"每周","description":"每周一次"}]}]}',
].join("\n");

const QuestionGuidance: Plugin = async () => ({
  "tool.definition": async (input, output) => {
    if (input.toolID === "question") output.description += "\n" + GUIDANCE;
  },
});

export default QuestionGuidance;
