import Fastify from "fastify";
import { describe, it, expect, vi } from "vitest";
import { listAgy, registerAgy, readAgy } from "../src/server/antigravity.js";
const init = {
  protocolVersion: 1,
  agentCapabilities: { sessionCapabilities: { list: {} } },
};
describe("Antigravity read-only", () => {
  it("requests only list, paginates, drops extra fields, keeps one ID", async () => {
    const calls: string[] = [];
    const result = await listAgy(async (method, p) => {
      calls.push(method);
      if (method === "initialize") return init;
      if (p.cursor === "two")
        return { sessions: [{ sessionId: "abc" }, { sessionId: "def" }] };
      return {
        sessions: [
          {
            sessionId: "abc",
            cwd: "C:\\user\\product",
            title: " Test ",
            secret: "foo",
          },
        ],
        nextCursor: "two",
      };
    });
    expect(calls).toEqual(["initialize", "session/list", "session/list"]);
    expect(result.data).toHaveLength(2);
    expect(result.data[0]).toEqual({
      id: "abc",
      title: "Test",
      project: "product",
      updatedAt: null,
      status: "unknown",
    });
  });
  it("refuses unsupported ACP and broken pagination", async () => {
    await expect(listAgy(async () => ({}))).rejects.toThrow("Unsupported");
    await expect(
      listAgy(async (m) =>
        m === "initialize" ? init : { sessions: [], nextCursor: "x" },
      ),
    ).rejects.toThrow("cursor");
    await expect(readAgy("relative.exe")).rejects.toThrow("absolute");
  });
  it("shares concurrent lookups and checks auth before any access", async () => {
    const app = Fastify();
    const read = vi.fn(async () => ({ data: [], readOnly: true as const }));
    registerAgy(
      app,
      async (req, reply) => {
        if (!req.headers.authorization) return reply.code(401).send();
      },
      "unused",
      read,
    );
    const url = "/api/antigravity/sessions";
    expect((await app.inject({ url })).statusCode).toBe(401);
    expect(read).not.toHaveBeenCalled();
    const results = await Promise.all(
      [1, 2, 3].map(() =>
        app.inject({ url, headers: { authorization: "test" } }),
      ),
    );
    expect(
      results.every(
        (r) =>
          r.statusCode === 200 && r.headers["cache-control"] === "no-store",
      ),
    ).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
    await app.close();
  });
  it("stays opt-in and redacts errors", async () => {
    for (const path of [undefined, "configured"]) {
      const app = Fastify();
      const read = vi.fn(async () => {
        throw Error("private path");
      });
      registerAgy(app, async () => {}, path, read);
      const response = await app.inject({ url: "/api/antigravity/sessions" });
      expect(response.statusCode).toBe(503);
      expect(response.json().code).toBe(
        path ? "AGY_UNAVAILABLE" : "AGY_DISABLED",
      );
      expect(response.body).not.toContain("private");
      expect(read).toHaveBeenCalledTimes(path ? 1 : 0);
      await app.close();
    }
  });
});
