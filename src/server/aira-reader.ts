import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { QuestionInbox } from "./aira-questions.js";

const providers = ["codex", "claude", "antigravity"] as const;
type Provider = (typeof providers)[number];
type Reader = (id?: string, cursor?: string) => Promise<unknown>;
type Readers = Partial<Record<Provider, Reader>>;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const uuid = z.uuid();
const cursorSchema = z
  .object({ cursor: z.string().min(1).max(2048).optional() })
  .strict();

// No network endpoint can grant itself access. The trusted local host issues the
// pairing code; read-only by default. Answering needs a separate explicit scope.
export class AiraDevices {
  private ticket?:
    | {
        digest: string;
        until: number;
        allowed: Provider[];
        attempts: number;
        answers: Provider[];
      }
    | undefined;
  private grants = new Map<
    string,
    { id: string; until: number; allowed: Provider[]; answers: Provider[] }
  >();
  constructor(
    readonly gatewayId: string,
    private now: () => number = Date.now,
  ) {
    uuid.parse(gatewayId);
  }
  issue(allowed: Provider[], answers: Provider[] = []) {
    const code = randomBytes(18).toString("base64url");
    this.ticket = {
      digest: hash(code),
      until: this.now() + 120000,
      allowed: [...new Set(allowed)],
      answers: answers.filter((p) => allowed.includes(p)),
      attempts: 0,
    };
    return { gatewayId: this.gatewayId, code };
  }
  exchange(code: string) {
    const ticket = this.ticket;
    if (!ticket || this.now() >= ticket.until || ticket.attempts >= 5) return;
    ticket.attempts++;
    if (hash(code) !== ticket.digest) return;
    this.ticket = undefined;
    for (const [key, value] of this.grants)
      if (value.until <= this.now()) this.grants.delete(key);
    if (this.grants.size >= 16) return;
    const token = randomBytes(32).toString("base64url");
    const grant = {
      id: randomUUID(),
      until: this.now() + 15 * 60000,
      allowed: ticket.allowed,
      answers: ticket.answers,
    };
    this.grants.set(hash(token), grant);
    return { token, grant };
  }
  check(header?: string) {
    if (!header || !/^Bearer [\w-]{43}$/.test(header)) return;
    const grant = this.grants.get(hash(header.slice(7)));
    if (grant && grant.until > this.now()) return grant;
  }
  revoke(id: string) {
    for (const [key, value] of this.grants)
      if (value.id === id) this.grants.delete(key);
  }
  revokeAll() {
    this.ticket = undefined;
    this.grants.clear();
  }
}

type Row = Record<string, unknown>;
const row = (o: unknown): Row =>
  o && typeof o === "object" && !Array.isArray(o) ? (o as Row) : {};
const text = (v: unknown, n = 6000) =>
  typeof v === "string"
    ? v.slice(0, n).replace(/\/api\/local-images\?t=[^\s)"']+/g, "[本机图片]")
    : "";
const file = (value: unknown) =>
  text(value, 1024).split(/[\\/]/).filter(Boolean).pop() || "";
const status = (value: unknown) => {
  const o = row(value);
  if (
    Array.isArray(o.activeFlags) &&
    o.activeFlags.includes("waitingOnUserInput")
  )
    return "question";
  if (
    Array.isArray(o.activeFlags) &&
    o.activeFlags.includes("waitingOnApproval")
  )
    return "approval";
  return text(o.type || value, 48) || "unknown";
};
function presentItem(raw: unknown) {
  const v = row(raw),
    type = text(v.type, 48);
  const base = {
    type,
    id: text(String(v.id ?? ""), 160),
    status: status(v.status),
  };
  if (type === "userMessage" || type === "agentMessage") {
    const parts = Array.isArray(v.content)
      ? v.content
          .slice(0, 40)
          .map((c) => text(row(c).text))
          .filter(Boolean)
      : [];
    const body = text(v.text, 32000) || text(parts.join("\n"), 32000);
    return { ...base, text: body || "[非文本消息]" };
  }
  if (type === "commandExecution")
    return {
      ...base,
      exitCode: typeof v.exitCode === "number" ? v.exitCode : null,
    };
  if (type === "dynamicToolCall" || type === "mcpToolCall")
    return { ...base, tool: text(v.tool, 100) };
  if (type === "fileChange" && Array.isArray(v.changes))
    return {
      ...base,
      changes: v.changes.slice(0, 32).map((c) => {
        const x = row(c);
        return {
          file: file(x.path),
          added: Number(x.added) || 0,
          removed: Number(x.removed) || 0,
        };
      }),
    };
  return null;
}
// Never send the raw upstream objects, hidden reasoning, tool arguments, URLs
// for local files, environment information, or absolute working directories.
export function projectRead(provider: Provider, data: unknown, id?: string) {
  const page = row(data);
  if (!id) {
    if (!Array.isArray(page.data) || page.data.length > 5000)
      throw Error("list");
    return {
      data: page.data.map((raw) => {
        const v = row(raw);
        return {
          id: text(v.id, 256),
          title: text(v.name || v.title || v.preview, 240),
          project: file(v.project || v.cwd),
          status: provider === "claude" && v.pending === true &&
            ["unknown", "idle"].includes(status(v.status))
            ? "pending"
            : status(v.status),
          updatedAt:
            typeof v.updatedAt === "number"
              ? v.updatedAt
              : text(v.updatedAt, 64),
        };
      }),
      nextCursor: text(page.nextCursor, 2048) || null,
    };
  }
  const codex = provider === "codex";
  const session = row(codex ? page.thread : page.session);
  const turns = codex ? session.turns : page.messages;
  if (session.id !== id || !Array.isArray(turns)) throw Error("history");
  const olderCursor = codex ? row(page.history).olderCursor : page.olderCursor;
  if (
    olderCursor != null &&
    (typeof olderCursor !== "string" || olderCursor.length > 2048)
  )
    throw Error("cursor");
  let size = 0;
  const messages = turns.map((raw) => {
    const v = row(raw);
    if (!Array.isArray(v.items)) throw Error("items");
    const items = [];
    for (const part of v.items) {
      const item = presentItem(part);
      if (!item) continue;
      size += JSON.stringify(item).length;
      if (size > 1000000) throw Error("oversize");
      items.push(item);
    }
    return { id: text(v.id, 160), items };
  });
  const pending = provider === "claude" && session.pending === true &&
    turns.length === 0 && !olderCursor;
  return { session: pending ? { id, pending: true } : { id }, messages, olderCursor: olderCursor || null };
}

export function registerAira(
  app: FastifyInstance,
  devices: AiraDevices,
  readers: Readers,
  inboxes: Partial<Record<"codex" | "antigravity", QuestionInbox>> = {},
) {
  const root = "/api/aira/v1";
  const info = { version: 1, gatewayId: devices.gatewayId };
  app.register(
    async (scoped) => {
      scoped.addHook("onRequest", async (req, res) => {
        res.header("cache-control", "private, no-store");
        if (req.headers.cookie !== undefined)
          return res.code(401).send({ code: "PAIR_REQUIRED" });
        if (
          req.protocol !== "https" ||
          (req.headers.origin &&
            req.headers.origin !== "https://" + req.headers.host)
        )
          return res.code(403).send({ code: "ORIGIN" });
      });
      scoped.get("/identity", async () => info);
      scoped.post("/pair", { bodyLimit: 512 }, async (req, res) => {
        const data = z
          .object({
            gatewayId: z.literal(devices.gatewayId),
            code: z.string().regex(/^[\w-]{24}$/),
          })
          .strict()
          .safeParse(req.body);
        const session = data.success
          ? devices.exchange(data.data.code)
          : undefined;
        if (!session) return res.code(401).send({ code: "PAIR_REQUIRED" });
        const { grant, token } = session;
        return {
          ...info,
          deviceId: grant.id,
          token,
          expiresAt: grant.until,
          providers: grant.allowed
            .filter((p) => readers[p])
            .map((provider) => ({
              provider,
              history: provider !== "antigravity",
              ...(provider !== "claude" &&
              grant.answers.includes(provider) &&
              inboxes[provider]
                ? { questions: true }
                : {}),
            })),
        };
      });
      scoped.delete("/device", async (req, res) => {
        const grant = devices.check(req.headers.authorization);
        if (!grant) return res.code(401).send({ code: "PAIR_REQUIRED" });
        devices.revoke(grant.id);
        return res.code(204).send();
      });
      for (const provider of ["codex", "antigravity"] as const) {
        const inbox = inboxes[provider];
        if (!inbox || !readers[provider]) continue;
        const path = "/" + provider + "/questions";
        scoped.route({
          method: ["GET", "POST"],
          url: path,
          bodyLimit: 65536,
          handler: async (req, res) => {
            const grant = devices.check(req.headers.authorization);
            if (!grant) return res.code(401).send({ code: "PAIR_REQUIRED" });
            if (
              !grant.allowed.includes(provider) ||
              !grant.answers.includes(provider)
            )
              return res.code(403).send({ code: "UNAVAILABLE" });
            if (req.method !== "POST")
              return { ...info, provider, questions: inbox.list() };
            const status = inbox.answer(provider, devices.gatewayId, req.body);
            if (status !== "submitted")
              return res
                .code(
                  status === "invalid" ? 400 : status === "stale" ? 409 : 502,
                )
                .send({ code: status });
            return { ...info, provider, status };
          },
        });
      }
      for (const provider of providers) {
        const reader = readers[provider];
        const path = "/" + provider + "/sessions";
        for (const route of provider === "antigravity"
          ? [path]
          : [path, path + "/:id"]) {
          scoped.get(route, async (req, res) => {
            const grant = devices.check(req.headers.authorization);
            if (!grant) return res.code(401).send({ code: "PAIR_REQUIRED" });
            if (!reader || !grant.allowed.includes(provider))
              return res.code(403).send({ code: "UNAVAILABLE" });
            const id = row(req.params).id;
            const q = cursorSchema.safeParse(req.query);
            if ((id !== undefined && !uuid.safeParse(id).success) || !q.success)
              return res.code(400).send({ code: "INVALID" });
            const cursor = q.data.cursor;
            if (
              cursor &&
              ((!id && provider !== "claude") ||
                (provider === "claude" &&
                  (id
                    ? !uuid.safeParse(cursor).success
                    : !/^\d{1,4}$/.test(cursor))))
            )
              return res.code(400).send({ code: "INVALID" });
            try {
              const data = await reader(id as string | undefined, cursor);
              if (devices.check(req.headers.authorization) !== grant)
                return res.code(401).send({ code: "PAIR_REQUIRED" });
              return {
                ...info,
                provider,
                ...projectRead(provider, data, id as string | undefined),
              };
            } catch {
              return res.code(503).send({ code: "READ_UNAVAILABLE" });
            }
          });
        }
      }
    },
    { prefix: root },
  );
}
