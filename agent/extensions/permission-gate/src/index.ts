import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
  currentLevel,
  hasExactGrant,
  registerSession,
  requestApproval,
  selectCompactOption,
  sessionAllows,
  setLevel,
  unregisterSession,
  type ApprovalItem,
} from "./approvals";
import { canonicalizeCommand, type CommandIdentity } from "./command-identity";
import {
  LEVEL_ORDER,
  errorMessage,
  hostToolCallTimeoutMs,
  loadConfig,
  scalePolicy,
  type PathRules,
  type PermissionGateConfig,
  type PermissionLevel,
} from "./config";
import { assessPath, externalGrantRoot, type PathAssessment } from "./paths";
import { commandGrantPattern, resolveCommand } from "./policy";
import { analyzeBash, safetyRequiresApproval, warmBashParser, type BashAnalysis } from "./shell";
import { execToolPreview, extractToolPaths, type GatedPathTool } from "./tool-paths";

interface RuntimeState {
  config?: PermissionGateConfig;
  error?: Error;
}

const EXTENSION_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const DEFAULT_AGENT_DIR = dirname(dirname(EXTENSION_DIR));
const SCHEMA_URL = pathToFileURL(join(EXTENSION_DIR, "config.schema.json")).href;
const STATUS_KEY = "permission-gate-level";
const PERMISSION_USAGE = "Usage: /permission [low|medium|high]";
/** Marks the /permission command row; OMP sanitizes styling out of status text, so levels differ by glyph only. */
const COMMAND_ICON = "\u{F0483}";
/** Nerd Font shields, from locked-down to open: md-shield_lock, md-shield_half_full, md-shield_off_outline. */
const LEVEL_ICONS: Record<PermissionLevel, string> = {
  low: "\u{F099D}",
  medium: "\u{F0780}",
  high: "\u{F099C}",
};
const LEVEL_DESCRIPTIONS: Record<PermissionLevel, string> = {
  low: "File edits and known low-risk/read-only commands",
  medium: "Reversible workspace changes, installs, builds, tests, and local Git",
  high: "All commands except blocklist and explicit high-level denylist asks",
};

function showLevel(ctx: ExtensionContext, level: PermissionLevel): void {
  if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, LEVEL_ICONS[level]);
}

/** Single write path so direct and interactive changes cannot diverge. */
function applyLevel(ctx: ExtensionContext, level: PermissionLevel): void {
  setLevel(ctx, level);
  showLevel(ctx, level);
  if (ctx.hasUI) ctx.ui.notify(`Permission Gate: ${level}`, "info");
}

/** `main`, or the subagent's registry id (e.g. `0-Explore`), so prompts say which agent is asking. */
function principal(ctx: ExtensionContext): string {
  return ctx.agent.kind === "main" ? "main" : ctx.agent.id;
}

function deny(reason: string, value: string): { block: true; reason: string } {
  return { block: true, reason: `${reason}: ${value}` };
}

export default function permissionGate(pi: ExtensionAPI, agentDirectory: string = DEFAULT_AGENT_DIR): void {
  pi.setLabel("Permission Gate");

  let runtimePromise: Promise<RuntimeState> | undefined;
  let errorNotified = false;
  const initialize = async (): Promise<RuntimeState> => {
    runtimePromise ??= loadConfig(agentDirectory, SCHEMA_URL)
      .then((config) => ({ config }))
      .catch((error: unknown) => ({ error: new Error(errorMessage(error)) }));
    return runtimePromise;
  };

  pi.registerCommand("permission", {
    // OMP renders one shared icon for every extension command, so the shield
    // leads the description to mark this row specifically.
    description: `${COMMAND_ICON} Switch Permission Gate autonomy (low, medium, high)`,
    getArgumentCompletions: (argumentPrefix) => {
      const prefix = argumentPrefix.trim().toLowerCase();
      return LEVEL_ORDER
        .filter((level) => level.startsWith(prefix))
        .map((level) => ({ value: level, label: level, description: LEVEL_DESCRIPTIONS[level] }));
    },
    handler: async (args, ctx) => {
      const runtime = await initialize();
      if (!runtime.config || !ctx.hasUI) return;
      const requested = args.trim().toLowerCase();
      if (requested.length > 0) {
        const direct = LEVEL_ORDER.find((level) => level === requested);
        if (!direct) {
          ctx.ui.notify(PERMISSION_USAGE, "error");
          return;
        }
        applyLevel(ctx, direct);
        return;
      }
      const active = currentLevel(ctx, runtime.config.defaultLevel);
      const options = LEVEL_ORDER.map((level) => ({
        label: level === active ? `${level} (active)` : level,
        description: LEVEL_DESCRIPTIONS[level],
      }));
      const choice = await selectCompactOption(ctx.ui, {
        title: "Permission Gate",
        heading: `Autonomy  ·  Current: ${active}`,
        options,
        initialIndex: LEVEL_ORDER.indexOf(active),
        helpText: "↑/↓ move  ·  Enter select  ·  Esc cancel",
      });
      if (choice === undefined) return;
      const selected = LEVEL_ORDER.find((level) => choice.startsWith(level));
      if (selected) applyLevel(ctx, selected);
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    const runtime = await initialize();
    if (!runtime.config) {
      if (ctx.hasUI && !errorNotified) {
        errorNotified = true;
        ctx.ui.notify(runtime.error?.message ?? "Permission Gate failed to initialize", "error");
      }
      return;
    }
    registerSession(ctx, runtime.config.defaultLevel);
    showLevel(ctx, currentLevel(ctx, runtime.config.defaultLevel));
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    unregisterSession(ctx);
    if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
  });

  pi.on("before_agent_start", async () => {
    await initialize();
    await warmBashParser().catch(() => undefined);
  });

  pi.on("tool_call", async (event, ctx) => {
    const gatedPathTool: GatedPathTool | undefined =
      event.toolName === "edit" || event.toolName === "write" || event.toolName === "ast_edit"
        ? event.toolName
        : undefined;
    const execPreview = execToolPreview(event.toolName, event.input);
    if (event.toolName !== "bash" && gatedPathTool === undefined && execPreview === undefined) return;
    const runtime = await initialize();
    if (!runtime.config) {
      return deny(runtime.error?.message ?? "Permission Gate failed to initialize", event.toolName);
    }
    const config = runtime.config;
    const input = event.input as Record<string, unknown>;
    const level = currentLevel(ctx, config.defaultLevel);
    const extraction = gatedPathTool ? extractToolPaths(gatedPathTool, input) : undefined;
    const summary = execPreview ?? (extraction ? extraction.preview : String(input.command ?? "").trim());
    const items: ApprovalItem[] = [];
    const reasons: string[] = [];
    const pathContexts: string[] = [];
    let persistable = true;
    let analysis: BashAnalysis | undefined;
    let bashPaths: string[] = [];
    let needsApproval = false;

    if (execPreview !== undefined) {
      // The code itself is opaque to Bash policy, so the reach the level grants
      // decides: `high` trusts the session, lower levels ask per tool.
      if (level === "high" || sessionAllows(ctx, "tool", event.toolName)) return;
      needsApproval = true;
      reasons.push(`${event.toolName} runs code Permission Gate cannot inspect`);
      items.push({
        label: event.toolName,
        value: event.toolName,
        allowed: false,
        rule: { surface: "tool", pattern: event.toolName },
      });
    }

    const ptyPolicy = scalePolicy(config.pty, level);
    if (input.pty === true && ptyPolicy === "deny") return deny("PTY execution denied", summary);
    if (input.pty === true && ptyPolicy === "ask") {
      needsApproval = true;
      persistable = false;
      reasons.push("PTY execution can expose interactive shell behavior");
    }

    if (extraction) {
      bashPaths = extraction.paths;
      if (!extraction.complete) {
        needsApproval = true;
        persistable = false;
        reasons.push(`Could not identify every ${event.toolName} target`);
      }
    } else if (execPreview === undefined) {
      try {
        analysis = await analyzeBash(String(input.command ?? ""));
        bashPaths = analysis.paths;
      } catch (error) {
        needsApproval = true;
        persistable = false;
        reasons.push(`Bash parser unavailable: ${errorMessage(error)}`);
      }
      if (analysis?.catastrophicReason) return deny(analysis.catastrophicReason, summary);
      if (analysis?.malformed) {
        needsApproval = true;
        persistable = false;
        reasons.push("Malformed or incomplete Bash syntax");
      }
      if (analysis && analysis.commands.length === 0 && summary) {
        needsApproval = true;
        persistable = false;
        reasons.push("No executable command could be resolved");
      }
    }

    const identities: CommandIdentity[] = (analysis?.commands ?? []).map(canonicalizeCommand);
    const seenItems = new Set<string>();
    for (const identity of identities) {
      const commandDecision = resolveCommand(config, level, identity);
      if (commandDecision.policy === "deny") return deny(commandDecision.reason, identity.display);
      bashPaths.push(...identity.paths);
      const floorAsks = safetyRequiresApproval(identity.safety, level);
      const commandPersistable = commandDecision.persistable && (identity.safety?.persistable ?? true);
      const granted = commandPersistable && sessionAllows(ctx, "bash", identity.canonical);
      const asks = commandDecision.policy === "ask" || floorAsks;
      if (!asks || granted) {
        items.push({ label: identity.display, value: identity.canonical, allowed: true });
        continue;
      }
      needsApproval = true;
      persistable &&= commandPersistable;
      reasons.push(floorAsks && identity.safety ? identity.safety.reason : commandDecision.reason);
      const rule = commandPersistable
        ? { surface: "bash", pattern: commandGrantPattern(identity) }
        : undefined;
      // One tool call must not raise the same decision twice.
      const fingerprint = `${identity.canonical}\0${rule?.pattern ?? ""}`;
      if (seenItems.has(fingerprint)) continue;
      seenItems.add(fingerprint);
      items.push({
        label: identity.display,
        value: identity.canonical,
        allowed: false,
        ...(rule ? { rule } : {}),
      });
    }

    const baseCwd = typeof input.cwd === "string" ? input.cwd : ctx.cwd;
    const pathRules: PathRules = {
      ...config.paths,
      externalDirectory: scalePolicy(config.paths.externalDirectory, level),
    };
    const readOnlyPaths = analysis !== undefined && !analysis.malformed && identities.length > 0
      && identities.every((identity) =>
        !safetyRequiresApproval(identity.safety, "low") && resolveCommand(config, "low", identity).policy === "allow"
      );
    const pathAccess = readOnlyPaths ? "read" : "write";
    const paths = [...new Set(bashPaths)];
    for (const path of paths) {
      let assessment: PathAssessment;
      try {
        assessment = await assessPath(path, baseCwd, ctx.cwd, pathRules, pathAccess);
      } catch (error) {
        needsApproval = true;
        persistable = false;
        pathContexts.push(`${path}=>unresolved`);
        reasons.push(`Path could not be resolved safely: ${errorMessage(error)}`);
        continue;
      }
      pathContexts.push(`${path}=>${assessment.canonical}`);
      if (assessment.policy === "deny") return deny(assessment.reason ?? "Path denied", path);
      if (assessment.policy !== "ask") continue;
      // A device write is approved for this request only: a session grant on
      // `/dev` would silence every later one.
      const reusable = assessment.persistable !== false;
      const root = await externalGrantRoot(assessment.canonical);
      const granted = reusable && sessionAllows(ctx, "external_directory", assessment.canonical);
      items.push({
        label: path,
        value: assessment.canonical,
        allowed: granted,
        ...(reusable && !granted ? { rule: { surface: "external_directory", pattern: root } } : {}),
      });
      if (!granted) {
        needsApproval = true;
        persistable &&= reusable;
        reasons.push(assessment.reason ?? "External path");
      }
    }

    if (!needsApproval) return;
    if (items.length === 0) items.push({ label: summary, allowed: false });
    const approvalKey = [ctx.cwd, baseCwd, event.toolName, JSON.stringify(input), ...pathContexts.sort()].join("\0");
    if (persistable && hasExactGrant(ctx, approvalKey)) return;
    const description = [...new Set(reasons)].join("; ");
    const approved = await requestApproval(ctx, {
      key: approvalKey,
      title: `Allow ${event.toolName}?`,
      description,
      preview: summary,
      principal: principal(ctx),
      items,
      requiresExact: items.every((item) => item.rule === undefined),
      persistable,
    }, hostToolCallTimeoutMs());
    if (approved.kind === "deny") return deny("Denied by user", summary);
    if (approved.kind === "deferred") {
      // The prompt is queued for the parent session; this handler cannot wait
      // for it without spending the host's handler budget.
      return deny(
        "Approval requested — wait for the user to answer the permission prompt, then rerun this exact request",
        summary,
      );
    }
  });
}
