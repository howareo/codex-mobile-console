import Fastify from "fastify";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import {
  AiraDevices,
  registerAira,
  projectRead,
} from "../src/server/aira-reader.js";
import {
  AgyQuestionChannel,
  QuestionInbox,
} from "../src/server/aira-questions.js";

const session = randomUUID(),
  gatewayId = randomUUID();
const params = {
  threadId: session,
  turnId: "turn",
  itemId: "item",
  isBlocking: false,
  questions: [
    {
      id: "color",
      question: "Color?",
      options: [{ label: "Blue" }, { label: "Green" }],
    },
  ],
};
const question = { id: 7, method: "item/tool/requestUserInput", params };
const body = (id: string) => ({
  id,
  gatewayId,
  session,
  values: [{ picks: [1], text: "" }],
});
const agy = {
  id: 7,
  method: "elicitation/create",
  params: {
    sessionId: session,
    mode: "form",
    message: "Choose",
    requestedSchema: {
      type: "object",
      properties: {
        q1: {
          type: "string",
          oneOf: [
            { const: "1", title: "A" },
            { const: "2", title: "B" },
          ],
        },
        q1_other: { type: "string", title: "Other" },
      },
    },
  },
};
it("isolates grants and sites, no auto approval, exactly one answer under contention", async () => {
  const app = Fastify({ trustProxy: true }),
    devices = new AiraDevices(gatewayId),
    inbox = new QuestionInbox();
  const send = vi.fn();
  registerAira(
    app,
    devices,
    { codex: async () => ({ data: [] }) },
    { codex: inbox },
  );
  try {
    const auth = (answer: boolean) => ({
      "x-forwarded-proto": "https",
      authorization:
        "Bearer " +
        devices.exchange(
          devices.issue(["codex"], answer ? ["codex"] : []).code,
        )!.token,
    });
    const url = "/api/aira/v1/codex/questions";
    expect(inbox.offer("codex", question, send)).toBe(true);
    expect((await app.inject({ url, headers: auth(false) })).statusCode).toBe(
      403,
    );
    const headers = auth(true);
    const list = (await app.inject({ url, headers })).json().questions;
    expect(list[0].blocking).toBe(false);
    const payload = body(list[0].id);
    const post = (payload: object) =>
      app.inject({ method: "POST", url, headers, payload });
    expect(
      (await post({ ...payload, gatewayId: randomUUID() })).statusCode,
    ).toBe(400);
    expect((await post({ ...payload, session: randomUUID() })).statusCode).toBe(
      409,
    );
    expect(
      (await post({ ...payload, values: [{ picks: [0, 1], text: "" }] }))
        .statusCode,
    ).toBe(400);
    expect(
      (await post({ ...payload, values: [{ picks: [], text: "invalid" }] }))
        .statusCode,
    ).toBe(400);
    expect(send).not.toHaveBeenCalled();
    expect(
      (await Promise.all([post(payload), post(payload)]))
        .map((r) => r.statusCode)
        .sort(),
    ).toEqual([200, 409]);
    expect(send).toHaveBeenCalledExactlyOnceWith({
      answers: { color: { answers: ["Green"] } },
    });
  } finally {
    await app.close();
  }
});
it("invalidates desktop answers, repeated ids and lost upstream; rejects secret and URL requests", () => {
  const inbox = new QuestionInbox(),
    send = vi.fn();
  inbox.offer("codex", question, send);
  const stale = body(inbox.list()[0]!.id);
  inbox.remove(7, "wrong");
  expect(inbox.list()).toHaveLength(1);
  inbox.remove(7, session);
  expect(inbox.list()).toHaveLength(0);
  inbox.offer("codex", question, send);
  expect(inbox.answer("codex", gatewayId, stale)).toBe("stale");
  inbox.clear();
  expect(inbox.list()).toHaveLength(0);
  expect(
    inbox.offer(
      "codex",
      {
        ...question,
        params: {
          ...params,
          questions: [{ id: "secret", question: "pass", isSecret: true }],
        },
      },
      send,
    ),
  ).toBe(false);
  expect(
    inbox.offer(
      "codex",
      {
        ...question,
        method: "mcpServer/elicitation/request",
        params: { ...params, mode: "url" },
      },
      send,
    ),
  ).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect(
    projectRead("codex", {
      data: [
        {
          id: session,
          status: { type: "active", activeFlags: ["waitingOnUserInput"] },
        },
      ],
    }),
  ).toMatchObject({ data: [{ status: "question" }] });
});
it("ACP pairs Other with choice, routes original constants on the owning transport only", () => {
  const inbox = new QuestionInbox(),
    a = vi.fn(),
    b = vi.fn(),
    one = new AgyQuestionChannel(inbox, a),
    two = new AgyQuestionChannel(inbox, b);
  expect(one.receive("other", agy)).toBe(false);
  expect(one.receive(session, agy)).toBe(true);
  expect(two.receive(session, agy)).toBe(true);
  const [first, second] = inbox.list();
  expect(first!.fields).toHaveLength(1);
  one.close();
  expect(inbox.answer("antigravity", gatewayId, body(first!.id))).toBe("stale");
  expect(inbox.answer("antigravity", gatewayId, body(second!.id))).toBe(
    "submitted",
  );
  expect(b).toHaveBeenCalledWith({
    jsonrpc: "2.0",
    id: 7,
    result: { action: "accept", content: { q1: "2" } },
  });
  expect(a).not.toHaveBeenCalled();
  two.receive(session, agy);
  expect(
    inbox.answer("antigravity", gatewayId, {
      ...body(inbox.list()[0]!.id),
      values: [{ picks: [], text: "custom" }],
    }),
  ).toBe("submitted");
  expect(b.mock.calls[1]![0].result.content).toEqual({ q1_other: "custom" });
});
it("MCP multi-select validates counts, prevents repeats and never retries ambiguous dispatch", () => {
  const inbox = new QuestionInbox(),
    send = vi.fn(() => {
      throw Error("broken");
    });
  const form = {
    id: "form",
    method: "mcpServer/elicitation/request",
    params: {
      threadId: session,
      mode: "form",
      message: "Select",
      requestedSchema: {
        type: "object",
        properties: {
          pick: {
            type: "array",
            minItems: 2,
            items: { type: "string", enum: ["a", "b"] },
          },
        },
      },
    },
  };
  expect(inbox.offer("codex", form, send)).toBe(true);
  const v = body(inbox.list()[0]!.id);
  for (const picks of [[0], [1, 1], [0, 2]])
    expect(
      inbox.answer("codex", gatewayId, { ...v, values: [{ picks, text: "" }] }),
    ).toBe("invalid");
  v.values[0]!.picks = [1, 0];
  expect(inbox.answer("codex", gatewayId, v)).toBe("unknown");
  expect(inbox.answer("codex", gatewayId, v)).toBe("stale");
  expect(send).toHaveBeenCalledExactlyOnceWith({
    action: "accept",
    content: { pick: ["b", "a"] },
  });
});
