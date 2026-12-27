import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadGatewayConfig } from "../src/server/config.js";

describe("gateway authentication defaults", () => {
  let directory: string | undefined;

  afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
    directory = undefined;
  });

  async function config(auth?: string) {
    directory = await mkdtemp(join(tmpdir(), "codex-mobile-auth-config-"));
    const secretPath = join(directory, "pairing-secret.txt");
    await writeFile(secretPath, "p".repeat(44));
    return loadGatewayConfig({
      CODEX_MOBILE_APP_SERVER_URL: "ws://127.0.0.1:4500",
      CODEX_MOBILE_PAIRING_SECRET_FILE: secretPath,
      CODEX_MOBILE_HOST: "127.0.0.1",
      CODEX_MOBILE_TLS_CERT: "test.crt",
      CODEX_MOBILE_TLS_KEY: "test.key",
      ...(auth === undefined ? {} : { CODEX_MOBILE_AUTH_REQUIRED: auth })
    } as NodeJS.ProcessEnv);
  }

  it("requires a pairing session when no override is supplied", async () => {
    expect((await config()).authRequired).toBe(true);
  });

  it("allows the explicit local development override only at loopback", async () => {
    expect((await config("0")).authRequired).toBe(false);
  });
});
