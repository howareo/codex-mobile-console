import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ApprovalRequest } from "../shared/types.js";
import {
  USER_INPUT_METHOD,
  userInputQuestions,
  validUserInputAnswers,
} from "../shared/user-input.js";

type Source = "codex" | "antigravity";
type Field = {
  title: string;
  description: string;
  options: { label: string; description: string }[];
  multiple: boolean;
  other: boolean;
  min: number;
  max: number;
};
type Prompt = {
  provider: Source;
  session: string;
  id: string;
  blocking: boolean;
  message: string;
  fields: Field[];
};
type Slot = {
  view: Prompt;
  accept: (values: Values) => unknown;
  send: (result: unknown) => void;
};
type Values = { picks: number[]; text: string }[];
const str = z.string().min(1).max(2048);
const input = z
  .object({
    session: z.string().min(1).max(256),
    id: z.uuid(),
    gatewayId: z.uuid(),
    values: z
      .array(
        z
          .object({
            picks: z.array(z.number().int().min(0).max(63)).max(64),
            text: z.string().max(10000),
          })
          .strict(),
      )
      .min(1)
      .max(12),
  })
  .strict();
const labels = z.array(str).min(1).max(64);
const option = z.object({ const: str, title: str }).strict();
const choices = z
  .object({
    type: z.literal("string").optional(),
    enum: labels.optional(),
    oneOf: z.array(option).min(1).max(64).optional(),
    anyOf: z.array(option).min(1).max(64).optional(),
  })
  .strict();
const property = choices
  .extend({
    type: z.enum(["string", "array"]),
    title: str.nullish(),
    description: z.string().max(2048).nullish(),
    items: choices.optional(),
    minItems: z.number().int().min(0).max(64).nullish(),
    maxItems: z.number().int().positive().max(64).nullish(),
  })
  .strict();
const form = z
  .object({
    type: z.literal("object"),
    properties: z.record(z.string().regex(/^[\w.-]{1,128}$/), property),
    required: z.array(str).nullish(),
    additionalProperties: z.literal(false).optional(),
  })
  .strict();

function fieldsForForm(raw: unknown, agy: boolean) {
  const data = form.safeParse(raw);
  if (!data.success) return;
  const { properties, required } = data.data;
  const keys = Object.keys(properties);
  if (
    !keys.length ||
    keys.length > 24 ||
    required?.some((k) => !keys.includes(k))
  )
    return;
  const fields: Field[] = [],
    map: { key: string; codes: string[]; otherKey?: string }[] = [];
  const others = new Set<string>();
  if (agy)
    for (const key of keys) {
      const prop = properties[key]!,
        other = properties[key + "_other"];
      if (
        other &&
        other.type === "string" &&
        !other.enum &&
        !other.oneOf &&
        !other.items &&
        !other.anyOf &&
        prop.type === "string" &&
        (prop.enum || prop.oneOf) &&
        !required?.includes(key + "_other") &&
        !required?.includes(key)
      )
        others.add(key + "_other");
    }
  for (const key of keys) {
    if (others.has(key)) continue;
    const p = properties[key]!,
      multiple = p.type === "array";
    if (
      multiple !== !!p.items ||
      (multiple && (p.enum || p.oneOf || p.anyOf)) ||
      (!multiple && (p.anyOf || p.minItems != null || p.maxItems != null))
    )
      return;
    const c = p.items ?? p;
    if ([c.enum, c.oneOf, c.anyOf].filter(Boolean).length > 1) return;
    const opts =
      c.oneOf ?? c.anyOf ?? c.enum?.map((v) => ({ const: v, title: v })) ?? [];
    const codes = opts.map((o) => o.const);
    if (
      new Set(codes).size !== codes.length ||
      new Set(opts.map((o) => o.title)).size !== codes.length ||
      (multiple && !codes.length)
    )
      return;
    const otherKey = key + "_other";
    const min = multiple ? Math.max(1, p.minItems ?? 1) : 1,
      max = multiple ? Math.min(codes.length, p.maxItems ?? 64) : 1;
    if (min > max || ["__proto__", "prototype", "constructor"].includes(key))
      return;
    fields.push({
      title: p.title || key,
      description: p.description ?? "",
      options: opts.map((o) => ({ label: o.title, description: "" })),
      other: !codes.length || others.has(otherKey),
      multiple,
      min,
      max,
    });
    map.push({ key, codes, ...(others.has(otherKey) ? { otherKey } : {}) });
  }
  if (!fields.length || fields.length > 12) return;
  return {
    fields,
    accept: (values: Values) => {
      const content = Object.fromEntries(
        values.map(({ picks, text }, i) => {
          const { key, codes, otherKey } = map[i]!;
          if (!picks.length) return [otherKey ?? key, text];
          const selected = picks.map((n) => codes[n]!);
          return [key, fields[i]!.multiple ? selected : selected[0]];
        }),
      );
      return { action: "accept", content };
    },
  };
}

// Every entry belongs to the connection that received it. Never replay a
// response after a disconnect, even if a new connection reuses its RPC ids.
export class QuestionInbox {
  private slots = new Map<string | number, Slot>();
  constructor(private online: () => boolean = () => true) {}
  list() {
    return this.online() ? Array.from(this.slots.values(), (s) => s.view) : [];
  }
  clear() {
    this.slots.clear();
  }
  remove(id: string | number, session?: unknown) {
    const slot = this.slots.get(id);
    if (slot && (session === undefined || slot.view.session === session))
      this.slots.delete(id);
  }
  offer(provider: Source, r: ApprovalRequest, send: Slot["send"]) {
    const p = r.params,
      session = provider === "codex" ? p.threadId : p.sessionId;
    this.remove(r.id);
    if (
      typeof session !== "string" ||
      !session ||
      session.length > 256 ||
      this.slots.size >= 128
    )
      return false;
    let fields: Field[],
      accept: Slot["accept"],
      message = "";
    if (provider === "codex" && r.method === USER_INPUT_METHOD) {
      const qs = userInputQuestions(r);
      if (
        !qs.length ||
        qs.length > 12 ||
        qs.some(
          (q) =>
            q.isSecret ||
            q.options.length > 64 ||
            q.options.length !== new Set(q.options.map((o) => o.label)).size,
        )
      )
        return false;
      fields = qs.map((q) => ({
        title: q.question,
        description: q.header,
        options: q.options,
        other: q.isOther || !q.options.length,
        multiple: false,
        min: 1,
        max: 1,
      }));
      accept = (values) => {
        const answers = Object.fromEntries(
          qs.map((q, i) => {
            const v = values[i]!;
            return [
              q.id,
              {
                answers: [
                  v.picks.length ? q.options[v.picks[0]!]!.label : v.text,
                ],
              },
            ];
          }),
        );
        return validUserInputAnswers(qs, answers) ? { answers } : undefined;
      };
    } else if (
      r.method ===
        (provider === "codex"
          ? "mcpServer/elicitation/request"
          : "elicitation/create") &&
      p.mode === "form"
    ) {
      const parsed = fieldsForForm(
        p.requestedSchema,
        provider === "antigravity",
      );
      if (!parsed || typeof p.message !== "string") return false;
      ({ fields, accept } = parsed);
      message = p.message;
    } else return false;
    const view = {
      provider,
      session,
      id: randomUUID(),
      blocking: p.isBlocking !== false,
      message,
      fields,
    };
    if (JSON.stringify(view).length > 32000) return false;
    this.slots.set(r.id, { view, accept, send });
    return true;
  }
  answer(provider: Source, gatewayId: string, body: unknown) {
    const parsed = input.safeParse(body);
    if (!parsed.success || parsed.data.gatewayId !== gatewayId)
      return "invalid";
    const { session, id, values } = parsed.data;
    if (!this.online()) return "stale";
    for (const [key, slot] of this.slots) {
      const v = slot.view;
      if (v.id !== id || v.session !== session || v.provider !== provider)
        continue;
      if (
        values.length !== v.fields.length ||
        !values.every(({ picks, text }, i) => {
          const f = v.fields[i]!;
          if (!picks.length) return f.other && !!text.trim();
          return (
            !text &&
            picks.length >= f.min &&
            picks.length <= f.max &&
            new Set(picks).size === picks.length &&
            picks.every((n) => n < f.options.length)
          );
        })
      )
        return "invalid";
      const result = slot.accept(values);
      if (!result) return "invalid";
      this.slots.delete(key);
      try {
        slot.send(result);
        return "submitted";
      } catch {
        return "unknown";
      }
    }
    return "stale";
  }
}

// For an ACP transport owned by this gateway only. Never open a second
// connection to answer somebody else's interactive CLI prompt.
export class AgyQuestionChannel {
  private readonly pending = new Map<
    string | number,
    { key: string; session: string }
  >();
  constructor(
    private inbox: QuestionInbox,
    private write: (packet: unknown) => void,
  ) {}
  receive(session: string, request: ApprovalRequest) {
    if (
      request.method !== "elicitation/create" ||
      request.params.sessionId !== session ||
      this.pending.has(request.id)
    )
      return false;
    const key = randomUUID();
    const ok = this.inbox.offer(
      "antigravity",
      { ...request, id: key },
      (result) => {
        if (this.pending.get(request.id)?.key !== key) throw Error("stale");
        this.pending.delete(request.id);
        this.write({ jsonrpc: "2.0", id: request.id, result });
      },
    );
    if (ok) this.pending.set(request.id, { key, session });
    return ok;
  }
  close(session?: string) {
    for (const [id, p] of this.pending)
      if (session === undefined || session === p.session) {
        this.inbox.remove(p.key);
        this.pending.delete(id);
      }
  }
}
