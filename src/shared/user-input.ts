import type { ApprovalRequest } from "./types.js";

export const USER_INPUT_METHOD = "item/tool/requestUserInput";
export const MAX_USER_INPUT_LENGTH = 10_000;
export type UserInputAnswers = Record<string, { answers: string[] }>;
export interface UserInputQuestion {
  id: string;
  header: string;
  question: string;
  isOther: boolean;
  isSecret: boolean;
  options: { label: string; description: string }[];
}

export function isUserInputRequest(request: ApprovalRequest): boolean {
  return request.method === USER_INPUT_METHOD;
}

export function userInputQuestions(request: ApprovalRequest): UserInputQuestion[] {
  if (!isUserInputRequest(request) || !Array.isArray(request.params.questions)) return [];
  const result: UserInputQuestion[] = [];
  for (const value of request.params.questions) {
    if (!record(value) || typeof value.id !== "string" || !value.id || typeof value.question !== "string" || !value.question.trim()) return [];
    if (result.some(question => question.id === value.id)) return [];
    if (value.options != null && !Array.isArray(value.options)) return [];
    const options: UserInputQuestion["options"] = [];
    for (const option of (value.options ?? []) as unknown[]) {
      if (!record(option) || typeof option.label !== "string" || !option.label.trim()) return [];
      options.push({ label: option.label, description: typeof option.description === "string" ? option.description : "" });
    }
    result.push({ id: value.id, header: typeof value.header === "string" ? value.header : "", question: value.question,
      isOther: value.isOther === true, isSecret: value.isSecret === true, options });
  }
  return result;
}

export function validUserInputAnswers(questions: UserInputQuestion[], value: unknown): value is UserInputAnswers {
  if (!questions.length || !record(value) || Object.keys(value).length !== questions.length) return false;
  return questions.every(question => {
    if (!Object.hasOwn(value, question.id)) return false;
    const answer = value[question.id];
    if (!record(answer) || !Array.isArray(answer.answers) || answer.answers.length !== 1) return false;
    const text = answer.answers[0];
    return typeof text === "string" && text.trim().length > 0 && text.length <= MAX_USER_INPUT_LENGTH &&
      (question.options.length === 0 || question.isOther || question.options.some(option => option.label === text));
  });
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
