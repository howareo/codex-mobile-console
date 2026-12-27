import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import type { FastifyInstance, preHandlerHookHandler } from "fastify";

export interface AgySummary {
  id: string;
  title: string;
  project: string;
  updatedAt: string | null;
  status: "unknown";
}
type Obj = Record<string, unknown>;
const object = (v: unknown): Obj =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {};
type Request = (
  method: "initialize" | "session/list",
  params: Obj,
) => Promise<Obj>;

export async function listAgy(request: Request) {
  const info = await request("initialize", {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: "aira-mobile", version: "0.1.0" },
  });
  const capabilities = object(
    object(info.agentCapabilities).sessionCapabilities,
  );
  if (info.protocolVersion !== 1 || !capabilities.list)
    throw new Error("Unsupported ACP session list");
  const rows = new Map<string, AgySummary>();
  const seen = new Set<string>();
  let cursor = "";
  for (let n = 0; n < 50; n++) {
    const page = await request("session/list", cursor ? { cursor } : {});
    if (!Array.isArray(page.sessions)) throw new Error("Invalid ACP sessions");
    for (const raw of page.sessions) {
      const item = object(raw);
      const id = item.sessionId;
      if (typeof id !== "string" || !id || id.length > 256)
        throw new Error("Invalid ACP session ID");
      if (rows.has(id)) continue;
      const project =
        typeof item.cwd === "string"
          ? item.cwd.split(/[\\/]/).filter(Boolean).pop()
          : "";
      const title =
        typeof item.title === "string" ? item.title.trim().slice(0, 180) : "";
      const updatedAt =
        typeof item.updatedAt === "string" &&
        Number.isFinite(Date.parse(item.updatedAt))
          ? item.updatedAt
          : null;
      rows.set(id, {
        id,
        title: title || "未命名会话",
        project: project || "",
        updatedAt,
        status: "unknown",
      });
      if (rows.size > 5000) throw new Error("ACP session limit");
    }
    if (page.nextCursor == null || page.nextCursor === "")
      return { data: [...rows.values()], readOnly: true as const };
    if (typeof page.nextCursor !== "string" || seen.has(page.nextCursor))
      throw new Error("Invalid ACP cursor");
    cursor = page.nextCursor;
    seen.add(cursor);
  }
  throw new Error("ACP page limit");
}

// The gateway supplies a trusted local path. No request data ever becomes a command.
export async function readAgy(exe: string) {
  if (!isAbsolute(exe))
    throw new Error("Expected absolute agy executable path");
  const child = spawn(exe, ["acp"], {
    windowsHide: true,
    stdio: ["pipe", "pipe", "ignore"],
    shell: false,
  });
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const lines = output[Symbol.asyncIterator]();
  let seq = 0,
    bytes = 0,
    failed = false;
  const stop = () => {
    failed = true;
    output.close();
    if (child.pid && child.exitCode === null && !child.killed) child.kill();
  };
  child.on("error", stop);
  child.stdin.on("error", stop);
  child.stdout.on("error", stop);
  child.stdout.on("data", (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > 8 * 1024 * 1024) stop();
  });
  const timeout = setTimeout(stop, 15000);
  try {
    const result = await listAgy(async (method, params) => {
      const id = ++seq;
      child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
      );
      while (!failed) {
        const line = await lines.next();
        if (line.done) break;
        const message = object(JSON.parse(line.value));
        if (message.method && message.id != null)
          throw new Error("Unexpected ACP request");
        if (message.id !== id) continue;
        if (message.error || message.jsonrpc !== "2.0")
          throw new Error("ACP rejected request");
        return object(message.result);
      }
      throw new Error("ACP transport interrupted");
    });
    if (failed) throw new Error("ACP unavailable");
    return result;
  } finally {
    clearTimeout(timeout);
    output.close();
    child.stdin.end();
    if (child.pid && child.exitCode === null && !child.killed) {
      await new Promise<void>((done) => {
        const grace = setTimeout(() => {
          stop();
          done();
        }, 1500);
        child.once("exit", () => {
          clearTimeout(grace);
          done();
        });
      });
    }
  }
}

export function registerAgy(
  app: FastifyInstance,
  auth: preHandlerHookHandler,
  exe?: string,
  read = readAgy,
) {
  let pending: ReturnType<typeof read> | undefined;
  let until = 0;
  const sessions = () => {
    if (!exe) throw new Error("AGY_DISABLED");
    if (!pending || Date.now() >= until) {
      until = Infinity;
      pending = Promise.resolve().then(() => read(exe)).then(
        value => { until = Date.now() + 30000; return value; },
        err => { until = Date.now() + 5000; throw err; },
      );
    }
    return pending;
  };
  app.get(
    "/api/antigravity/sessions",
    { preHandler: auth },
    async (_request, reply) => {
      reply.header("Cache-Control", "no-store");
      if (!exe)
        return reply
          .code(503)
          .send({ code: "AGY_DISABLED", error: "尚未启用 Antigravity" });
      // Share a single process, cache successes for 30s and throttle failures.
      try {
        return await sessions();
      } catch {
        return reply
          .code(503)
          .send({
            code: "AGY_UNAVAILABLE",
            error: "Antigravity 会话列表暂不可用",
          });
      }
    },
  );
  return exe ? sessions : undefined;
}
