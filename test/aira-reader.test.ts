import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import {
  AiraDevices,
  registerAira,
  projectRead,
} from "../src/server/aira-reader.js";
import { isCodexMaintenanceRequest } from "../src/server/maintenance.js";
const prefix = "/api/aira/v1";
const gatewayId = randomUUID(),
  id = randomUUID();
const headers = { "x-forwarded-proto": "https" };
it("keeps a new Claude session distinct from failed, busy or filtered history", () => {
  const empty = { session: { id, pending: true }, messages: [] };
  expect(projectRead("claude", empty, id).session).toEqual({id, pending: true});
  expect(projectRead("claude", { ...empty, olderCursor: id }, id).session).toEqual({id});
  expect(projectRead("claude", { ...empty, messages: [{items: []}] }, id).session).toEqual({id});
  const rows = {data: ["unknown", "active", "error"].map(status => ({id, status, pending: true}))};
  expect(projectRead("claude", rows).data?.map(t => t.status)).toEqual(["pending", "active", "error"]);
  expect(projectRead("codex", rows).data?.[0]?.status).toBe("unknown");
});
it("rejects insecure transport, anonymous and old cookie access, replay and unavailable capabilities", async () => {
  const devices = new AiraDevices(gatewayId);
  const app = Fastify({ trustProxy: true });
  const codex = vi.fn(async () => ({
    data: [
      {
        id,
        preview: "sample",
        cwd: "C:\\private\\demo",
        status: { type: "active" },
      },
    ],
  }));
  const claude = vi.fn(async () => ({ data: [] }));
  registerAira(app, devices, { codex, claude });
  const url = prefix + "/codex/sessions";
  const payload = devices.issue(["codex"]);
  const redeem = () =>
    app.inject({ method: "POST", url: prefix + "/pair", headers, payload });
  try {
    expect((await app.inject({ url })).statusCode).toBe(403);
    expect(
      (
        await app.inject({
          url,
          headers: { ...headers, cookie: "codex_mobile_session=legacy" },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          url,
          headers: { ...headers, origin: "https://other.test" },
        })
      ).statusCode,
    ).toBe(403);
    expect(codex).not.toHaveBeenCalled();
    const batch = await Promise.all([redeem(), redeem()]);
    expect(batch.map((r) => r.statusCode).sort()).toEqual([200, 401]);
    const paired = batch.find((r) => r.statusCode === 200)!.json();
    const auth = { ...headers, authorization: "Bearer " + paired.token };
    const list = await app.inject({ url, headers: auth });
    expect(list.json().data[0]).toMatchObject({
      id,
      title: "sample",
      project: "demo",
      status: "active",
    });
    expect(list.body).not.toContain("private");
    expect(list.headers["cache-control"]).toContain("no-store");
    expect(
      (await app.inject({ url: prefix + "/claude/sessions", headers: auth }))
        .statusCode,
    ).toBe(403);
    expect(claude).not.toHaveBeenCalled();
    expect(
      (await app.inject({ method: "POST", url, headers: auth })).statusCode,
    ).toBe(404);
    expect(
      (await app.inject({ url: url + "/bad", headers: auth })).statusCode,
    ).toBe(400);
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: prefix + "/device",
          headers: auth,
        })
      ).statusCode,
    ).toBe(204);
    expect((await app.inject({ url, headers: auth })).statusCode).toBe(401);
    expect(codex).toHaveBeenCalledTimes(1);
  } finally {
    await app.close();
  }
});
it("enforces ticket lifetime, attempt budget, grant expiry and per-device revocation during reads", async () => {
  let clock = 0;
  const devices = new AiraDevices(gatewayId, () => clock);
  const ticket = devices.issue(["codex"]);
  clock = 120000;
  expect(devices.exchange(ticket.code)).toBeUndefined();
  const next = devices.issue(["codex"]);
  for (let i = 0; i < 5; i++) devices.exchange("invalid");
  expect(devices.exchange(next.code)).toBeUndefined();
  const first = devices.exchange(devices.issue(["codex"]).code)!;
  clock += 900000;
  expect(devices.check("Bearer " + first.token)).toBeUndefined();
  const second = devices.exchange(devices.issue(["codex"]).code)!;
  const app = Fastify({ trustProxy: true });
  registerAira(app, devices, {
    codex: async () => {
      devices.revoke(second.grant.id);
      return { data: [{ id }] };
    },
  });
  try {
    const response = await app.inject({
      url: prefix + "/codex/sessions",
      headers: { ...headers, authorization: "Bearer " + second.token },
    });
    expect(response.statusCode).toBe(401);
    expect(response.body).not.toContain(id);
  } finally {
    await app.close();
  }
});
it("uses one read shape, excludes private tool fields and reasoning, validates session and cursor", () => {
  const turns = [
    {
      id: "t",
      items: [
        { type: "userMessage", content: [{ text: "hello" }] },
        { type: "reasoning", summary: ["private"] },
        { type: "commandExecution", command: "private", exitCode: 1 },
        {
          type: "fileChange",
          changes: [{ path: "/private/test.ts", added: 3, removed: 1 }],
        },
        { type: "agentMessage", text: "done" },
      ],
    },
  ];
  const codex = projectRead(
    "codex",
    { thread: { id, turns }, history: { olderCursor: "prev" } },
    id,
  );
  const claude = projectRead(
    "claude",
    { session: { id }, messages: turns, olderCursor: "prev" },
    id,
  );
  expect(claude).toEqual(codex);
  expect(JSON.stringify(codex)).not.toContain("private");
  expect(JSON.stringify(codex)).toContain("test.ts");
  expect(() =>
    projectRead("codex", { thread: { id: "other", turns } }, id),
  ).toThrow();
  expect(() =>
    projectRead(
      "claude",
      { session: { id }, messages: turns, olderCursor: 123 },
      id,
    ),
  ).toThrow();
});
it("drains only Codex including history; static preview and other providers remain independent", () => {
  expect(
    isCodexMaintenanceRequest(prefix + "/codex/sessions/:id?cursor=1"),
  ).toBe(true);
  for (const path of [
    "/api/aira-preview/index.html",
    prefix + "/claude/sessions",
    prefix + "/antigravity/sessions",
    prefix + "/pair",
  ])
    expect(isCodexMaintenanceRequest(path)).toBe(false);
});
