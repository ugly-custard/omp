import { rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentEndEvent, ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { z } from "zod";
import { loadConfig, type BellEvent } from "./config";
import { TerminalNotifier } from "./notifier";

const EXTENSION_DIR = dirname(dirname(fileURLToPath(import.meta.url)));

export function classifyAgentEnd(event: Pick<AgentEndEvent, "messages" | "willContinue">): BellEvent | undefined {
  if (event.willContinue) return undefined;
  const lastAssistant = event.messages.findLast((message) => message.role === "assistant");
  const reason = lastAssistant?.role === "assistant" ? lastAssistant.stopReason : undefined;
  if (reason === "aborted") return undefined;
  return reason === "error" ? "agent.error" : "agent.complete";
}

export interface BellNotifier {
  readonly enabled: boolean;
  notify(event: BellEvent): Promise<boolean>;
  setEnabled(enabled: boolean): void;
}

export function registerBellHandlers(pi: ExtensionAPI, notifier: Promise<BellNotifier | undefined>): void {
  const ring = async (event: BellEvent) => (await notifier)?.notify(event);
  const onGateApproval = () => void ring("approval.requested");
  let listening = false;

  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI || listening) return;
    process.on("omp:approval-requested", onGateApproval);
    listening = true;
  });

  pi.on("session_shutdown", () => {
    process.off("omp:approval-requested", onGateApproval);
    listening = false;
  });

  // Covers tools the permission-gate leaves to OMP's own prompt (MCP, exec-tier
  // xd:// devices, write-tier tools) and OMP's critical-pattern bash check.
  pi.on("tool_approval_requested", async (_event, ctx) => {
    if (ctx.hasUI) await ring("approval.requested");
  });

  // ask blocks on the user without entering any approval path.
  pi.on("tool_call", async (event, ctx) => {
    if (ctx.hasUI && event.toolName === "ask") await ring("input.requested");
  });

  // Plan review opens without an approval or ask, then OMP aborts the turn
  // silently, so agent_end sees "aborted" and never rings for it.
  pi.on("plan_review_requested", async (_event, ctx) => {
    if (ctx.hasUI) await ring("input.requested");
  });

  pi.on("agent_end", async (event, ctx) => {
    if (!ctx.hasUI) return;
    const bellEvent = classifyAgentEnd(event);
    if (bellEvent) await ring(bellEvent);
  });
}

async function persistBellEnabled(extensionDir: string, enabled: boolean): Promise<void> {
  const configPath = join(extensionDir, "config.json");
  // Parse first so an unreadable config fails the toggle instead of being clobbered.
  const raw = z.record(z.string(), z.unknown()).parse(await Bun.file(configPath).json());
  const tmpPath = `${configPath}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify({ ...raw, enabled }, null, 2)}\n`);
  await rename(tmpPath, configPath);
}

export function registerBellCommand(
  pi: ExtensionAPI,
  notifier: Promise<BellNotifier | undefined>,
  extensionDir: string,
): void {
  pi.registerCommand("bell", {
    description: "Test or toggle terminal bell notifications",
    handler: async (args, ctx) => {
      const command = args.trim().toLowerCase();
      if (command !== "test" && command !== "toggle") {
        ctx.ui.notify("Usage: /bell test | toggle", "warning");
        return;
      }
      const resolved = await notifier;
      if (!resolved) {
        ctx.ui.notify("Terminal bell is unavailable: config.json failed to load", "error");
        return;
      }
      if (command === "test") {
        await resolved.notify("agent.complete");
        return;
      }
      const enabled = !resolved.enabled;
      await persistBellEnabled(extensionDir, enabled);
      resolved.setEnabled(enabled);
      if (enabled) await resolved.notify("agent.complete");
      ctx.ui.notify(`Terminal bell ${enabled ? "enabled" : "disabled"}`, "info");
    },
  });
}

export default function terminalBell(pi: ExtensionAPI): void {
  const notifier = loadConfig(EXTENSION_DIR)
    .then((config) => new TerminalNotifier(config, EXTENSION_DIR))
    .catch((error: unknown) => {
      pi.logger.error("Terminal bell config failed to load", {
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    });
  registerBellHandlers(pi, notifier);
  registerBellCommand(pi, notifier, EXTENSION_DIR);
}
