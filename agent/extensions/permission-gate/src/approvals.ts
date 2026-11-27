import { stripVTControlCharacters } from "node:util";
import type { ExtensionContext, ExtensionUIContext, ExtensionUISelectItem } from "@oh-my-pi/pi-coding-agent";
import { DEFAULT_HOST_TIMEOUT_MS, type PermissionLevel } from "./config";
import { isPathWithin } from "./paths";
import { patternMatches } from "./policy";

export interface SessionRule {
  surface: string;
  pattern: string;
}

export interface ApprovalItem {
  label: string;
  value?: string;
  allowed: boolean;
  rule?: SessionRule;
}

export interface ApprovalRequest {
  key: string;
  title: string;
  description: string;
  preview?: string;
  principal: string;
  items: ApprovalItem[];
  requiresExact?: boolean;
  persistable?: boolean;
}

export type ApprovalResult =
  | { kind: "once" }
  | { kind: "deny" }
  | { kind: "exact" }
  | { kind: "rules"; rules: SessionRule[]; exact: boolean }
  /**
   * The handler stopped waiting on a prompt that does not pause its own host
   * clock (a subagent's, shown on the parent's screen); the answer still lands.
   */
  | { kind: "deferred" };

interface SessionGrants {
  exact: Set<string>;
  rules: SessionRule[];
}

interface ApprovalBroker {
  parentSessionId?: string;
  parentUi?: ExtensionUIContext;
  /**
   * Outstanding prompt per request key. A retry for the same key waits on the
   * prompt that is already on screen instead of stacking an identical dialog,
   * so an unattended session cannot accumulate one per model retry.
   */
  pending?: Map<string, Promise<ApprovalResult>>;
  /** Keys whose waiting call was handed back before the user answered. */
  deferred?: Set<string>;
  /** Keys answered "once" after their call was handed back, awaiting the retry. */
  oneShot: Set<string>;
  grants: Map<string, SessionGrants>;
  levels: Map<string, PermissionLevel>;
}

const BROKER_SYMBOL = Symbol.for("omp.permission-gate.approval-broker.v1");
const MAX_APPROVAL_ROUNDS = 20;
const ACTION_ALL = "Allow all patterns";
const ACTION_APPLY = "Apply selected patterns";
const ACTION_EXACT = "Allow only this exact request";
const ACTION_SELECT_SESSION = "Choose commands for this session…";
const ACTION_EXACT_SESSION = "Allow exact request for this session";
const ACTION_BACK = "← Back";
const ACTION_ONCE = "Approve once";
const ACTION_DENY = "Deny";

function broker(): ApprovalBroker {
  const processGlobal = globalThis as typeof globalThis & { [BROKER_SYMBOL]?: ApprovalBroker };
  processGlobal[BROKER_SYMBOL] ??= {
    oneShot: new Set(),
    grants: new Map(),
    levels: new Map(),
  };
  return processGlobal[BROKER_SYMBOL];
}

/** Lazily created so a broker published by an earlier build keeps its grants. */
function pendingPrompts(): Map<string, Promise<ApprovalResult>> {
  const state = broker();
  state.pending ??= new Map();
  return state.pending;
}

let budgetOverrideMs: number | undefined;

/**
 * A subagent session has no UI of its own, so nothing pauses its `tool_call`
 * clock while its prompt sits on the parent's screen. The host fails that
 * handler closed at `extensionHandlers.toolCallTimeoutMs`, so a wait the host
 * cannot pause stops a margin before it and hands the call back.
 */
function answerBudgetMs(hostTimeoutMs: number): number {
  return budgetOverrideMs ?? Math.max(hostTimeoutMs / 2, hostTimeoutMs - 5_000);
}

/** Test seam, mirroring `testSetExtensionHandlerTimeoutMs` in the host. */
export function testSetAnswerBudgetMs(timeoutMs: number): void {
  budgetOverrideMs = timeoutMs;
}

/**
 * Grants belong to the interactive session that owns the approval UI, so the
 * main agent and every subagent it spawns resolve to one namespace. A main
 * session without a UI (print mode) keeps its own: it never borrows the grants
 * of an unrelated interactive session.
 */
export function grantSessionId(ctx: ExtensionContext): string {
  const own = ctx.sessionManager.getSessionId();
  if (ctx.agent.kind === "main") return own;
  return broker().parentSessionId ?? own;
}

function sessionGrants(ctx: ExtensionContext): SessionGrants {
  const state = broker();
  const sessionId = grantSessionId(ctx);
  let grants = state.grants.get(sessionId);
  if (!grants) {
    grants = { exact: new Set(), rules: [] };
    state.grants.set(sessionId, grants);
  }
  return grants;
}

export function registerSession(ctx: ExtensionContext, defaultLevel: PermissionLevel): void {
  if (!ctx.hasUI) return;
  const state = broker();
  const sessionId = ctx.sessionManager.getSessionId();
  state.levels.set(sessionId, defaultLevel);
  state.parentSessionId = sessionId;
  state.parentUi = ctx.ui;
}

export function unregisterSession(ctx: ExtensionContext): void {
  const state = broker();
  const sessionId = ctx.sessionManager.getSessionId();
  if (state.parentSessionId === sessionId) {
    state.parentSessionId = undefined;
    state.parentUi = undefined;
  }
  // Removing only this session's bucket keeps shared parent grants intact while
  // still reclaiming anything stored before a parent registered.
  state.grants.delete(sessionId);
  state.levels.delete(sessionId);
}

export function currentLevel(ctx: ExtensionContext, fallback: PermissionLevel): PermissionLevel {
  return broker().levels.get(grantSessionId(ctx)) ?? fallback;
}

export function setLevel(ctx: ExtensionContext, level: PermissionLevel): void {
  broker().levels.set(grantSessionId(ctx), level);
}

export function hasExactGrant(ctx: ExtensionContext, key: string): boolean {
  return broker().grants.get(grantSessionId(ctx))?.exact.has(key) ?? false;
}

export function sessionAllows(ctx: ExtensionContext, surface: string, value: string): boolean {
  const rules = broker().grants.get(grantSessionId(ctx))?.rules;
  return rules?.some((rule) => rule.surface === surface
    && (rule.surface === "external_directory"
      ? isPathWithin(rule.pattern, value)
      : patternMatches(value, rule.pattern))) ?? false;
}

export function addSessionRules(ctx: ExtensionContext, rules: SessionRule[]): void {
  if (rules.length === 0) return;
  const grants = sessionGrants(ctx);
  const existing = new Set(grants.rules.map((rule) => `${rule.surface}\0${rule.pattern}`));
  for (const rule of rules) {
    const key = `${rule.surface}\0${rule.pattern}`;
    if (existing.has(key)) continue;
    existing.add(key);
    grants.rules.push(rule);
  }
}

export function addExactGrant(ctx: ExtensionContext, key: string): void {
  sessionGrants(ctx).exact.add(key);
}

type SelectorResult = { kind: "back" } | Extract<ApprovalResult, { kind: "deny" | "exact" | "rules" }>;

type GrantableItem = ApprovalItem & { rule: SessionRule };

function grantableItems(request: ApprovalRequest): GrantableItem[] {
  const seen = new Set<string>();
  return request.items.filter((item): item is GrantableItem => {
    if (item.rule === undefined || item.allowed) return false;
    const key = `${item.rule.surface}\0${item.rule.pattern}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export interface CompactSelectOption {
  label: string;
  description?: string;
}

export interface CompactSelectRequest {
  title: string;
  heading: string;
  preview?: string;
  options: readonly CompactSelectOption[];
  initialIndex?: number;
  helpText?: string;
}

function safeUiText(value: string): string {
  return stripVTControlCharacters(value)
    .replaceAll("\r", "")
    .replaceAll("\t", "   ")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "");
}

export async function selectCompactOption(
  ui: ExtensionUIContext,
  request: CompactSelectRequest,
): Promise<string | undefined> {
  if (request.options.length === 0) return undefined;
  // `select` rather than `custom`: the host pauses the calling handler's 30s
  // clock for the whole `select` call, including time queued behind another
  // dialog, but pauses a `custom` component only once it is presented.
  const heading = [request.title, safeUiText(request.heading)].join("  ·  ");
  return ui.select(
    request.preview ? `${heading}\n${safeUiText(request.preview)}` : heading,
    request.options.map((option) => ({
      label: safeUiText(option.label),
      ...(option.description ? { description: safeUiText(option.description) } : {}),
    })),
    {
      outline: true,
      selectionMarker: "radio",
      markableCount: request.options.length,
      initialIndex: request.initialIndex,
      helpText: request.helpText ?? "up/down navigate  enter select  esc cancel",
    },
  );
}

function requestCovered(ctx: ExtensionContext, request: ApprovalRequest): boolean {
  if (hasExactGrant(ctx, request.key)) return true;
  const pending = request.items.filter((item) => !item.allowed);
  return pending.length > 0 && pending.every(
    (item) => item.rule !== undefined && sessionAllows(ctx, item.rule.surface, item.value ?? item.label),
  );
}

function persistApproval(ctx: ExtensionContext, request: ApprovalRequest, result: ApprovalResult): void {
  if (request.persistable === false) return;
  if (result.kind === "exact") {
    addExactGrant(ctx, request.key);
    return;
  }
  if (result.kind !== "rules") return;
  addSessionRules(ctx, result.rules);
  if (result.exact) addExactGrant(ctx, request.key);
}

async function selectApprovalAction(
  ui: ExtensionUIContext,
  title: string,
  description: string,
  preview: string,
  actions: readonly CompactSelectOption[],
): Promise<string | undefined> {
  const heading = description ? `${title}  ·  ${description}` : title;
  return selectCompactOption(ui, {
    title: "Permission Gate",
    heading,
    preview,
    options: actions,
    helpText: "↑/↓ move  ·  Enter select  ·  Esc deny",
  });
}

async function selectSessionRules(ui: ExtensionUIContext, request: ApprovalRequest): Promise<SelectorResult> {
  const grantable = grantableItems(request);
  const already = [...new Set(request.items.filter((item) => item.allowed).map((item) => item.label))];
  const checked = new Set<number>();
  let cursor = 0;
  const heading = already.length > 0
    ? `Allow for this session\n${already.length} already allowed: ${already.join(", ")}`
    : "Allow for this session";

  while (true) {
    const options: ExtensionUISelectItem[] = grantable.map((item) => ({
      label: item.rule.pattern,
      description: item.label,
    }));
    const markableCount = options.length;
    if (markableCount > 0) options.push(ACTION_ALL);
    if (checked.size > 0) options.push(ACTION_APPLY);
    options.push(ACTION_EXACT, ACTION_BACK, ACTION_DENY);
    const prefix = checked.size > 0 ? `(${checked.size} selected) ` : "";
    const choice = await ui.select(`${prefix}${heading}`, options, {
      outline: true,
      selectionMarker: "checkbox",
      checkedIndices: [...checked],
      markableCount,
      initialIndex: Math.min(cursor, options.length - 1),
      helpText: "up/down navigate  enter toggle or select  esc back",
    });
    if (choice === undefined || choice === ACTION_BACK) return { kind: "back" };
    if (choice === ACTION_DENY) return { kind: "deny" };
    if (choice === ACTION_EXACT) return { kind: "exact" };
    if (choice === ACTION_ALL) {
      const rules = grantable.map((item) => item.rule);
      return { kind: "rules", rules, exact: request.requiresExact === true || rules.length === 0 };
    }
    if (choice === ACTION_APPLY) {
      const rules = grantable.filter((_, index) => checked.has(index)).map((item) => item.rule);
      return rules.length > 0 ? { kind: "rules", rules, exact: false } : { kind: "back" };
    }
    const index = grantable.findIndex((item) => item.rule.pattern === choice);
    if (index < 0) return { kind: "back" };
    cursor = index;
    if (checked.has(index)) checked.delete(index);
    else checked.add(index);
  }
}

/** Run the two-stage prompt on `ui` and return the user's answer. */
async function askForApproval(
  ui: ExtensionUIContext,
  ctx: ExtensionContext,
  request: ApprovalRequest,
): Promise<ApprovalResult> {
  const heading = ctx.agent.kind === "main" ? request.title : `Subagent ${request.principal}: ${request.title}`;
  process.emit("omp:approval-requested", {
    source: "permission-gate", title: heading, description: request.description, principal: request.principal,
  });
  const grantable = request.persistable === false ? [] : grantableItems(request);
  const singleRule = grantable.length === 1 ? grantable[0]?.rule : undefined;
  const sessionChoice = singleRule ? `Allow ${singleRule.pattern} for this session` : ACTION_SELECT_SESSION;
  const stageOne: CompactSelectOption[] = request.persistable === false
    ? [
      { label: ACTION_ONCE, description: "Run this request once and store nothing." },
      { label: ACTION_DENY, description: "Block this request." },
    ]
    : [
      { label: ACTION_ONCE, description: "Run this request once and store nothing." },
      {
        label: sessionChoice,
        description: singleRule
          ? `Reuse ${singleRule.pattern} for the remainder of this session.`
          : "Choose reusable command patterns in a second step.",
      },
      {
        label: ACTION_EXACT_SESSION,
        description: "Reuse only this exact request for this session.",
      },
      { label: ACTION_DENY, description: "Block this request." },
    ];

  for (let round = 0; round < MAX_APPROVAL_ROUNDS; round++) {
    const choice = await selectApprovalAction(
      ui,
      heading,
      request.description,
      request.preview ?? request.items.map((item) => item.label).join(" && "),
      stageOne,
    );
    if (choice === ACTION_ONCE) return { kind: "once" };
    if (choice === ACTION_DENY || choice === undefined) return { kind: "deny" };
    if (choice === ACTION_EXACT_SESSION) return { kind: "exact" };
    if (singleRule && choice === sessionChoice) return { kind: "rules", rules: [singleRule], exact: false };
    if (choice !== sessionChoice || request.persistable === false) return { kind: "deny" };
    const selection = await selectSessionRules(ui, request);
    if (selection.kind === "back") continue;
    return selection;
  }
  return { kind: "deny" };
}

/**
 * Ask the user, then commit the grant.
 *
 * The host pauses a `tool_call` handler's clock while that handler's own
 * `ctx.ui` dialog is pending, queued or on screen, so a main-session prompt
 * waits with no deadline. A wait the host cannot pause (a subagent's prompt on
 * the parent's screen, or a retry joining a prompt another call opened) is
 * bounded by the answer budget and hands the call back; the answer still
 * commits, and a "once" answer is banked for that retry.
 */
export async function requestApproval(
  ctx: ExtensionContext,
  request: ApprovalRequest,
  hostTimeoutMs: number = DEFAULT_HOST_TIMEOUT_MS,
): Promise<ApprovalResult> {
  const state = broker();
  const ui = ctx.hasUI ? ctx.ui : state.parentUi;
  if (!ui) return { kind: "deny" };
  // An answered "once" authorizes the retry of this exact request and nothing
  // else, so it is consumed before any reusable grant is considered.
  if (state.oneShot.delete(request.key)) return { kind: "once" };
  if (request.persistable !== false && requestCovered(ctx, request)) return { kind: "once" };

  const pending = pendingPrompts();
  state.deferred ??= new Set();
  const deferred = state.deferred;
  const outstanding = pending.get(request.key);
  const answered = outstanding
    ?? askForApproval(ui, ctx, request).catch((): ApprovalResult => ({ kind: "deny" }));
  if (!outstanding) {
    pending.set(request.key, answered);
    // Commit from the answer itself, not from whoever is still waiting: a call
    // that was handed back must not lose the grant the user gave.
    void answered.then((result) => {
      pending.delete(request.key);
      const handedBack = deferred.delete(request.key);
      if (result.kind !== "once") persistApproval(ctx, request, result);
      else if (handedBack) state.oneShot.add(request.key);
    });
    if (ctx.hasUI) return answered;
  }

  const { promise: expired, resolve: expire } = Promise.withResolvers<ApprovalResult>();
  const timer = ctx.setTimeout(() => {
    deferred.add(request.key);
    expire({ kind: "deferred" });
  }, answerBudgetMs(hostTimeoutMs));
  try {
    return await Promise.race([answered, expired]);
  } finally {
    ctx.clearTimer(timer);
  }
}
