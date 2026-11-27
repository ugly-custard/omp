import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEndEvent, ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { DEFAULT_CONFIG, loadConfig, type BellConfig } from "../src/config";
import { classifyAgentEnd, registerBellCommand, registerBellHandlers, type BellNotifier } from "../src/index";
import { buildPlayCommand, TerminalNotifier } from "../src/notifier";

const temporaryDirectories: string[] = [];
afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

function config(overrides: Partial<BellConfig> = {}): BellConfig {
  return {
    ...structuredClone(DEFAULT_CONFIG),
    ...overrides,
  };
}

describe("terminal notifier", () => {
  test("plays mapped sounds, rings optionally, and debounces globally", async () => {
    const commands: string[][] = [];
    let rings = 0;
    let now = 1_000;
    const notifier = new TerminalNotifier(config({ focusTerminal: true }), "/extension", {
      now: () => now,
      spawn: (command) => commands.push(command),
      ring: () => { rings++; },
    });

    expect(await notifier.notify("agent.complete")).toBe(true);
    expect(commands).toEqual([["paplay", "/extension/sounds/complete.oga"]]);
    expect(rings).toBe(1);

    now = 1_499;
    expect(await notifier.notify("approval.requested")).toBe(false);
    now = 1_500;
    expect(await notifier.notify("approval.requested")).toBe(true);
    expect(commands[1]).toEqual(["paplay", "/extension/sounds/minecraft_item_drop.mp3"]);
    expect(rings).toBe(2);
  });

  test("does nothing when the plugin or selected sound is disabled", async () => {
    const spawned: string[][] = [];
    const runtime = { now: () => 1, spawn: (command: string[]) => void spawned.push(command), ring: () => undefined };

    const pluginOff = new TerminalNotifier(config({ enabled: false }), "/extension", runtime);
    expect(await pluginOff.notify("agent.complete")).toBe(false);

    const soundOff = config();
    soundOff.sounds.complete = { enabled: false, file: "complete.oga" };
    const notifier = new TerminalNotifier(soundOff, "/extension", runtime);
    expect(await notifier.notify("agent.complete")).toBe(false);
    expect(spawned).toEqual([]);

    // A suppressed sound must not consume the shared debounce window.
    expect(await notifier.notify("agent.error")).toBe(true);
    expect(spawned).toEqual([["paplay", "/extension/sounds/message.oga"]]);
  });

  test("builds native player commands", () => {
    expect(buildPlayCommand("/sound.oga", "linux")).toEqual(["paplay", "/sound.oga"]);
    expect(buildPlayCommand("/sound.oga", "darwin")).toEqual(["afplay", "/sound.oga"]);
    expect(buildPlayCommand("C:\\it's.wav", "win32")[3]).toContain("it''s.wav");
  });
});

describe("OMP event mapping", () => {
  test("distinguishes settled completion, errors, continuations, and aborts", () => {
    // Only role and stopReason matter to classification; the rest of AssistantMessage is noise here.
    const ended = (stopReason: string, willContinue?: boolean) => ({
      messages: [{ role: "assistant", stopReason } as AgentEndEvent["messages"][number]],
      willContinue,
    });
    expect(classifyAgentEnd(ended("stop"))).toBe("agent.complete");
    expect(classifyAgentEnd(ended("error"))).toBe("agent.error");
    expect(classifyAgentEnd(ended("stop", true))).toBeUndefined();
    expect(classifyAgentEnd(ended("aborted"))).toBeUndefined();
    expect(classifyAgentEnd({ messages: [] })).toBe("agent.complete");
  });

  test("rings permission-gate and native OMP approval prompts", async () => {
    type Handler = (event: unknown, ctx: { hasUI: boolean }) => unknown;
    const handlers = new Map<string, Handler>();
    const pi = {
      on: (event: string, handler: unknown) => handlers.set(event, handler as Handler),
    } as unknown as ExtensionAPI;
    const notifications: string[] = [];
    registerBellHandlers(pi, Promise.resolve({
      enabled: true,
      notify: async (event) => {
        notifications.push(event);
        return true;
      },
      setEnabled: () => undefined,
    }));

    await handlers.get("session_start")?.({}, { hasUI: true });
    process.emit("omp:approval-requested", { source: "permission-gate" });
    await Promise.resolve();
    expect(notifications).toEqual(["approval.requested"]);

    await handlers.get("tool_approval_requested")?.({ toolName: "eval" }, { hasUI: true });
    expect(notifications).toEqual(["approval.requested", "approval.requested"]);

    // Headless subagents must not ring on the parent's terminal.
    await handlers.get("tool_approval_requested")?.({ toolName: "eval" }, { hasUI: false });
    expect(notifications).toHaveLength(2);

    await handlers.get("session_shutdown")?.({}, { hasUI: true });
    process.emit("omp:approval-requested", { source: "permission-gate" });
    await Promise.resolve();
    expect(notifications).toHaveLength(2);
  });

  test("rings when the agent asks the user a question", async () => {
    type Handler = (event: unknown, ctx: { hasUI: boolean }) => unknown;
    const handlers = new Map<string, Handler>();
    const pi = {
      on: (event: string, handler: unknown) => handlers.set(event, handler as Handler),
    } as unknown as ExtensionAPI;
    const notifications: string[] = [];
    registerBellHandlers(pi, Promise.resolve({
      enabled: true,
      notify: async (event) => {
        notifications.push(event);
        return true;
      },
      setEnabled: () => undefined,
    }));
    await handlers.get("session_start")?.({}, { hasUI: true });

    await handlers.get("tool_call")?.({ toolName: "ask", input: {} }, { hasUI: true });
    expect(notifications).toEqual(["input.requested"]);

    // Unrelated tools stay silent.
    await handlers.get("tool_call")?.({ toolName: "bash", input: {} }, { hasUI: true });
    await handlers.get("tool_call")?.({ toolName: "edit", input: {} }, { hasUI: true });
    expect(notifications).toEqual(["input.requested"]);

    // Headless subagents must not ring on the parent's terminal.
    await handlers.get("tool_call")?.({ toolName: "ask", input: {} }, { hasUI: false });
    expect(notifications).toEqual(["input.requested"]);

    await handlers.get("plan_review_requested")?.({ type: "plan_review_requested" }, { hasUI: true });
    expect(notifications).toEqual(["input.requested", "input.requested"]);
  });

  test("/bell toggle persists enabled and /bell test rings", async () => {
    const directory = await mkdtemp(join(tmpdir(), "omp-terminal-bell-"));
    temporaryDirectories.push(directory);
    const configPath = join(directory, "config.json");
    await writeFile(configPath, JSON.stringify({ enabled: true, debounceMs: 900 }));

    let enabled = true;
    let notified = 0;
    const notifier: Promise<BellNotifier | undefined> = Promise.resolve({
      get enabled() {
        return enabled;
      },
      notify: async () => {
        notified++;
        return true;
      },
      setEnabled: (next: boolean) => {
        enabled = next;
      },
    });
    type Handler = (args: string, ctx: unknown) => Promise<void>;
    const commands = new Map<string, { handler: Handler }>();
    const pi = {
      registerCommand: (name: string, command: { handler: Handler }) => commands.set(name, command),
    } as unknown as ExtensionAPI;
    const toasts: string[] = [];
    const ctx = { ui: { notify: (message: string) => toasts.push(message) } };
    registerBellCommand(pi, notifier, directory);
    const bell = (args: string) => commands.get("bell")!.handler(args, ctx);

    await bell("test");
    expect(notified).toBe(1);

    await bell("toggle");
    expect(enabled).toBe(false);
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({ enabled: false, debounceMs: 900 });
    expect(notified).toBe(1);

    await bell("toggle");
    expect(enabled).toBe(true);
    expect(notified).toBe(2);

    await bell("nope");
    expect(toasts.at(-1)).toContain("Usage");
    expect(notified).toBe(2);

    await writeFile(configPath, "{ broken");
    await expect(bell("toggle")).rejects.toThrow();
    expect(await readFile(configPath, "utf8")).toBe("{ broken");
    expect(enabled).toBe(true);
  });
});

describe("configuration", () => {
  test("deep-merges sound overrides and event mappings", async () => {
    const directory = await mkdtemp(join(tmpdir(), "omp-terminal-bell-"));
    temporaryDirectories.push(directory);
    await writeFile(join(directory, "config.json"), JSON.stringify({
      debounceMs: 900,
      sounds: { input: { file: "custom.oga" } },
      events: { "approval.requested": "input" },
    }));

    const loaded = await loadConfig(directory);
    expect(loaded.debounceMs).toBe(900);
    expect(loaded.sounds.input).toEqual({ enabled: true, file: "custom.oga" });
    expect(loaded.sounds.complete).toEqual(DEFAULT_CONFIG.sounds.complete);
  });

  test("rejects invalid config instead of guessing", async () => {
    const directory = await mkdtemp(join(tmpdir(), "omp-terminal-bell-"));
    temporaryDirectories.push(directory);
    const configPath = join(directory, "config.json");

    await writeFile(configPath, JSON.stringify({ enabeld: false }));
    await expect(loadConfig(directory)).rejects.toThrow();

    await writeFile(configPath, JSON.stringify({ sounds: { custom: { enabled: true } } }));
    await expect(loadConfig(directory)).rejects.toThrow('Sound "custom" must define enabled and file');
  });
});
