import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { readOnlyConsole } from "../src/server/aira-console.js";

const cfg = { authRequired: true, tls: { cert: "fixture", key: "fixture" } };
function fixture() {
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
  }) as unknown as typeof process.stdin;
  const output = Object.assign(new PassThrough(), {
    isTTY: true,
  }) as unknown as typeof process.stdout;
  return { input, output };
}

it("refuses unattended, redirected, unverified or unidentified hosts", () => {
  const { input, output } = fixture();
  const id = randomUUID();
  expect(() =>
    readOnlyConsole({ ...cfg, authRequired: false }, id, input, output),
  ).toThrow();
  expect(() =>
    readOnlyConsole({ authRequired: true }, id, input, output),
  ).toThrow();
  expect(() => readOnlyConsole(cfg, undefined, input, output)).toThrow();
  expect(() =>
    readOnlyConsole(cfg, id, input, Object.assign(output, { isTTY: false })),
  ).toThrow();
  expect(() =>
    readOnlyConsole(
      cfg,
      id,
      Object.assign(input, { isTTY: false }),
      fixture().output,
    ),
  ).toThrow();
});

it.each([false, true])(
  "issues read-only tickets only on demand and revokes them (ACP %s)",
  (agy) => {
    const { input, output } = fixture();
    const id = randomUUID();
    const menu = readOnlyConsole(
      agy ? { ...cfg, antigravityExe: "fixture" } : cfg,
      id,
      input,
      output,
    );
    let screen = "";
    output.on("data", (chunk) => {
      screen += chunk.toString();
    });
    const close = menu.start();
    try {
      expect(screen.includes(id)).toBe(false);
      function ticket() {
        screen = "";
        input.emit("data", Buffer.from("1\r"));
        const code = screen.split(id + ".")[1]?.slice(0, 24);
        if (!code) throw Error("missing ticket");
        return code;
      }
      const old = ticket();
      const next = ticket();
      expect(menu.devices.exchange(old)).toBeUndefined();
      const session = menu.devices.exchange(next)!;
      expect(session.grant.answers).toEqual([]);
      expect(session.grant.allowed).toEqual(
        agy ? ["codex", "claude", "antigravity"] : ["codex", "claude"],
      );
      expect(menu.devices.exchange(next)).toBeUndefined();
      const pending = ticket();
      input.emit("data", Buffer.from("2\r"));
      expect(menu.devices.check("Bearer " + session.token)).toBeUndefined();
      expect(menu.devices.exchange(pending)).toBeUndefined();
      const last = menu.devices.exchange(ticket())!;
      close();
      expect(menu.devices.check("Bearer " + last.token)).toBeUndefined();
    } finally {
      close();
    }
  },
);
