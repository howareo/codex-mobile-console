import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ApprovalRequest } from "../src/shared/types";
import { MAX_USER_INPUT_LENGTH, USER_INPUT_METHOD, userInputQuestions, validUserInputAnswers } from "../src/shared/user-input";
import { UserInputForm, userInputTitle } from "../web/src/user-input-form";

const request: ApprovalRequest = { id: 41, method: USER_INPUT_METHOD, params: {
  threadId: "thread-1", turnId: "turn-1", itemId: "question-1", isBlocking: false,
  questions: [{ id: "deploy", header: "上线", question: "现在上线吗？", isOther: true, isSecret: false,
    options: [{ label: "上线", description: "仅更新网页" }, { label: "暂不上线", description: "保留修改" }] }]
} };

describe("Codex structured questions", () => {
  it("preserves question IDs and validates a choice or custom answer without inventing a default", () => {
    const questions = userInputQuestions(request);
    expect(questions[0]).toMatchObject({ id: "deploy", header: "上线", isOther: true });
    expect(validUserInputAnswers(questions, { deploy: { answers: ["上线"] } })).toBe(true);
    expect(validUserInputAnswers(questions, { deploy: { answers: ["明天再上线"] } })).toBe(true);
    for (const value of [{}, { wrong: { answers: ["上线"] } }, { deploy: { answers: [] } },
      { deploy: { answers: [" "] } }, { deploy: { answers: ["上线", "暂不上线"] } },
      { deploy: { answers: ["x".repeat(MAX_USER_INPUT_LENGTH + 1)] } },
      { deploy: { answers: ["上线"] }, extra: { answers: ["伪造"] } }]) {
      expect(validUserInputAnswers(questions, value)).toBe(false);
    }
    const fixedChoice = questions.map(question => ({ ...question, isOther: false }));
    expect(validUserInputAnswers(fixedChoice, { deploy: { answers: ["未提供的选项"] } })).toBe(false);
    expect(validUserInputAnswers(fixedChoice, { deploy: { answers: ["暂不上线"] } })).toBe(true);
  });

  it("rejects malformed questions and handles IDs without prototype mutation", () => {
    expect(userInputQuestions({ ...request, params: { questions: [{ id: "x", question: "Q", options: [null] }] } })).toEqual([]);
    expect(userInputQuestions({ ...request, params: { questions: [{ id: "x", question: "Q" }, { id: "x", question: "Q2" }] } })).toEqual([]);
    const questions = userInputQuestions({ ...request, params: { questions: [{ id: "__proto__", question: "Q" }] } });
    expect(validUserInputAnswers(questions, Object.fromEntries([["__proto__", { answers: ["A"] }]]))).toBe(true);
    expect(validUserInputAnswers(questions, {})).toBe(false);
  });

  it("renders real unselected options, descriptions and a disabled submit instead of approval buttons", () => {
    const html = renderToStaticMarkup(createElement(UserInputForm, { request, onAnswer: async () => {} }));
    expect(html).toContain('type="radio"');
    expect(html).toContain("仅更新网页");
    expect(html).toContain("其他回答");
    expect(html).not.toContain("checked=");
    expect(html).toMatch(/type="submit" disabled/);
    expect(html).not.toContain("允许一次");
    expect(userInputTitle(request)).toBe("Codex 有问题待回答");
    expect(userInputTitle({ ...request, params: { ...request.params, isBlocking: true } })).toBe("Codex 等待你的回答");
  });

  it("masks secret answers and escapes question text", () => {
    const secret = { ...request, params: { questions: [{ id: "token", question: "<script>alert(1)</script>", isSecret: true }] } };
    const html = renderToStaticMarkup(createElement(UserInputForm, { request: secret, onAnswer: async () => {} }));
    expect(html).toContain('type="password"');
    expect(html).toContain('&lt;script&gt;');
    expect(html).not.toContain('<script>');
  });
});
