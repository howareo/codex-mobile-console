import { createInterface } from "node:readline";
import { z } from "zod";
import { AiraDevices } from "./aira-reader.js";
import type { GatewayConfig } from "./config.js";

// Only an operator deliberately launching the interactive host may issue a
// ticket. No HTTP issuer, no fallback to legacy browser credentials.
export function readOnlyConsole(
  config: Pick<GatewayConfig, "authRequired" | "tls" | "antigravityExe">,
  gatewayId: string | undefined,
  input = process.stdin,
  output = process.stdout,
) {
  if (
    !input.isTTY ||
    !output.isTTY ||
    !config.tls ||
    config.authRequired !== true
  )
    throw Error("只读配对需要本机交互终端、HTTPS 和已开启验证的网关。");
  if (!gatewayId || !z.uuid().safeParse(gatewayId).success)
    throw Error("请为此站点配置固定且独立的 AIRA_GATEWAY_ID（UUID）。");
  const devices = new AiraDevices(gatewayId);
  const includeAgy = !!config.antigravityExe;
  return {
    devices,
    start() {
      const terminal = createInterface({ input, output, terminal: true });
      const menu =
        "Aira 只读配对：1 生成一次性配对码  ·  2 撤销全部 Aira 授权\n";
      output.write(menu);
      terminal.on("line", (line) => {
        switch (line.trim()) {
          case "1": {
            const ticket = devices.issue(
              includeAgy
                ? ["codex", "claude", "antigravity"]
                : ["codex", "claude"],
            );
            output.write("仅供本人使用，2 分钟内有效，配对后只读 15 分钟。\n");
            output.write(ticket.gatewayId + "." + ticket.code + "\n");
            break;
          }
          case "2":
            devices.revokeAll();
            output.write("已撤销全部 Aira 设备和未使用的配对码。\n");
            break;
          default:
            output.write(menu);
        }
      });
      terminal.once("close", () => devices.revokeAll());
      terminal.on("SIGINT", () => process.emit("SIGINT", "SIGINT"));
      return () => terminal.close();
    },
  };
}
