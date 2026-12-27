import React, { useId, useRef, useState } from "react";
import type { ApprovalRequest } from "../../src/shared/types";
import { MAX_USER_INPUT_LENGTH, userInputQuestions, validUserInputAnswers, type UserInputAnswers } from "../../src/shared/user-input";

export type AnswerUserInput = (requestId: string | number, answers: UserInputAnswers) => Promise<void>;

export function userInputTitle(request: ApprovalRequest): string {
  return request.params.isBlocking === false ? "Codex 有问题待回答" : "Codex 等待你的回答";
}

export function UserInputForm({ request, onAnswer }: { request: ApprovalRequest; onAnswer: AnswerUserInput }) {
  const groupId = useId();
  const sending = useRef(false);
  const [choices, setChoices] = useState<Record<string, number>>({});
  const [texts, setTexts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const questions = userInputQuestions(request);
  const answers: UserInputAnswers = Object.fromEntries(questions.map(question => {
    const index = choices[question.id] ?? -1;
    return [question.id, { answers: [index >= 0 ? question.options[index]!.label : (texts[question.id] ?? "").trim()] }];
  }));
  const valid = validUserInputAnswers(questions, answers);
  return <form className="user-input-form" onSubmit={async event => {
    event.preventDefault();
    if (!valid || sending.current) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    try { await onAnswer(request.id, answers); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "回答提交失败，请重试"); }
    finally { sending.current = false; setBusy(false); }
  }}>
    {request.params.isBlocking === false && <p className="user-input-hint">任务可以继续进行；问题会保留到回答或失效。</p>}
    {!questions.length && <p role="alert">提问格式暂不支持，请在桌面端处理。</p>}
    {questions.map(question => <fieldset key={question.id} disabled={busy}>
      <legend>{question.header && <small>{question.header}</small>}{question.question}</legend>
      {question.options.map((option, index) => <label className="user-input-option" key={index}>
        <input type="radio" name={`${groupId}-${question.id}`} checked={choices[question.id] === index} onChange={() => setChoices(current => ({ ...current, [question.id]: index }))} />
        <span><strong>{option.label}</strong>{option.description && <small>{option.description}</small>}</span>
      </label>)}
      {(question.isOther || question.options.length === 0) && <label className="user-input-custom">
        <span>{question.options.length ? "其他回答" : "你的回答"}</span>
        <input type={question.isSecret ? "password" : "text"} autoComplete="off" maxLength={MAX_USER_INPUT_LENGTH}
          value={texts[question.id] ?? ""} onFocus={() => setChoices(current => ({ ...current, [question.id]: -1 }))}
          onChange={event => { setChoices(current => ({ ...current, [question.id]: -1 })); setTexts(current => ({ ...current, [question.id]: event.target.value })); }} />
      </label>}
    </fieldset>)}
    {error && <p className="approval-error" role="alert">{error}</p>}
    <button className="approval-button accept" type="submit" disabled={busy || !valid}>{busy ? "正在提交…" : "提交回答"}</button>
  </form>;
}
