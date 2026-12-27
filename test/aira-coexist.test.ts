import { EventEmitter, once } from "node:events";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:https";
import { WebSocket } from "ws";
import { it, expect } from "vitest";
import { createGatewayApp } from "../src/server/app.js";
import { AiraDevices } from "../src/server/aira-reader.js";
import type { AppServerClient } from "../src/protocol/app-server-client.js";

// Ephemeral loopback HTTPS, synthetic upstream, no access to deployment files.
it("serves legacy and read-only clients on one TLS listener without sharing grants", async () => {
  const dir = await mkdtemp(join(tmpdir(), "aira-tls-"));
  const cert = join(dir, "test.crt"),
    key = join(dir, "test.key"),
    staticRoot = join(dir, "web");
  const id = randomUUID(),
    secret = randomUUID();
  const devices = new AiraDevices(randomUUID());
  const upstream = Object.assign(new EventEmitter(), {
    connectionState: "open",
    listThreads: async () => ({
      data: [{ id, title: "sample", cwd: "D:/private/demo" }],
    }),
    listThreadTurns: async () => ({
      data: [
        {
          id: "turn",
          items: [{ id: "i", type: "agentMessage", text: "hello" }],
        },
      ],
    }),
  });
  try {
    await mkdir(staticRoot, { recursive: true });
    await writeFile(join(staticRoot, "index.html"), "<main>sign in</main>");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
        "-keyout",
        key,
        "-out",
        cert,
      ],
      { windowsHide: true, stdio: "ignore" },
    );
    const ca = await readFile(cert);
    const app = await createGatewayApp(
      {
        airaDevices: devices,
        authRequired: true,
        tls: { cert, key },
        host: "127.0.0.1",
        port: 0,
        appServerUrl: "ws://127.0.0.1:1",
        pairingSecret: secret,
        logFile: null,
        staticRoot,
        sessionStoreFile: null,
        sessionTtlMs: 60000,
      },
      upstream as unknown as AppServerClient,
    );
    try {
      const base = await app.listen({ host: "127.0.0.1", port: 0 });
      const path = "/api/aira/v1";
      const loginPage = await app.inject({ method: "GET", url: "/" });
      expect(loginPage.statusCode).toBe(200);
      expect(loginPage.body).toContain("sign in");
      expect((await app.inject({ method: "GET", url: "/api/threads" })).statusCode).toBe(401);
      function call(
        suffix: string,
        headers: Record<string, string> = {},
        body?: object,
        method = body ? "POST" : "GET",
      ) {
        return new Promise<{ code: number; body: string; cookie: string }>(
          (ok, fail) => {
            const req = request(
              base + suffix,
              {
                ca,
                method,
                headers: {
                  ...headers,
                  ...(body ? { "content-type": "application/json" } : {}),
                },
                signal: AbortSignal.timeout(3500),
              },
              (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (c) => chunks.push(c));
                res.on("error", fail);
                res.on("end", () =>
                  ok({
                    code: res.statusCode!,
                    body: Buffer.concat(chunks).toString(),
                    cookie: res.headers["set-cookie"]?.[0]?.split(";")[0] ?? "",
                  }),
                );
              },
            );
            req.on("error", fail);
            req.end(body ? JSON.stringify(body) : undefined);
          },
        );
      }
      const list = path + "/codex/sessions";
      const login = await call("/api/auth/session", {}, { token: secret });
      expect(login.code).toBe(200);
      expect(login.cookie).toContain("codex_mobile_session=");
      const tlsCookie = String((await app.inject({ method: "POST", url: "/api/auth/session", payload: { token: secret } })).headers["set-cookie"]);
      expect(tlsCookie).toMatch(/HttpOnly/i);
      expect(tlsCookie).toMatch(/SameSite=Strict/i);
      expect(tlsCookie).toMatch(/Secure/i);
      const web = { cookie: login.cookie };
      const pair = await call(path + "/pair", {}, devices.issue(["codex"]));
      expect(pair.code).toBe(200);
      expect(pair.cookie).toBe("");
      const auth = { authorization: "Bearer " + JSON.parse(pair.body).token };
      expect((await call(list)).code).toBe(401);
      expect((await call(list, web)).code).toBe(401);
      expect((await call(list, { ...auth, ...web })).code).toBe(401);
      expect(
        (await call(list, { ...auth, origin: "https://wrong.test" })).code,
      ).toBe(403);
      const [legacy, native] = await Promise.all([
        call("/api/threads", web),
        call(list, auth),
      ]);
      expect(legacy.code).toBe(200);
      expect(native.code).toBe(200);
      expect(native.body).not.toContain("private");
      expect(JSON.parse(native.body).data[0].id).toBe(id);
      expect((await call(list + "/" + id, auth)).body).toContain("hello");
      expect((await call(path + "/codex/questions", auth)).code).toBe(403);
      for (const endpoint of [
        "/api/threads",
        "/api/approvals",
        "/api/images/x",
        "/api/claude/sessions",
        "/api/diagnostics/status",
      ]) {
        expect((await call(endpoint, auth)).code).toBe(403);
        expect((await call(endpoint)).code).toBe(401);
      }
      expect((await call("/api/threads", { ...auth, ...web }, {})).code).toBe(
        403,
      );
      const ws = new WebSocket(base.replace("https:", "wss:") + "/api/events", {
        ca,
        headers: auth,
      });
      const [response] = await once(ws, "error");
      expect(response.message).toContain("403");
      const legacyWs = new WebSocket(
        base.replace("https:", "wss:") + "/api/events",
        { ca, headers: web },
      );
      try {
        await once(legacyWs, "open");
      } finally {
        legacyWs.close();
      }
      expect(
        (await call(path + "/device", auth, undefined, "DELETE")).code,
      ).toBe(204);
      expect((await call(list, auth)).code).toBe(401);
      expect((await call("/api/threads", web)).code).toBe(200);
    } finally {
      await app.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);
