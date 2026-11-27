// Internal omp path, not public API: if an update moves it, every debug action
// asks rather than the gate failing to load.
const DEBUG_READONLY_ACTIONS: ReadonlySet<string> = await import("@oh-my-pi/pi-coding-agent/tools/debug")
  .then((module) => module.DEBUG_READONLY_ACTIONS)
  .catch(() => new Set<string>());

/**
 * Filesystem targets for the non-Bash tools Permission Gate guards.
 *
 * Extraction is pure: it never assesses policy, touches the filesystem, or
 * reports file contents. `complete` is false when a payload clearly intends a
 * filesystem write whose target could not be identified, so the caller can ask
 * without offering a reusable grant.
 */
export interface ToolPathExtraction {
  paths: string[];
  complete: boolean;
  preview: string;
}

export type GatedPathTool = "edit" | "write" | "ast_edit";

/** Lines of an exec tool's payload shown in its prompt; the rest is summarized. */
const PREVIEW_LINES = 30;

/** `[relative/path.ts#A1B2]` snapshot headers used by hashline edits. */
const HASHLINE_HEADER = /^\s*\[([^#\]\r\n]+)(?:#[0-9A-Za-z]*)?\]\s*$/;
/** `*** Update File: path` markers used by apply-patch payloads. */
const PATCH_FILE_MARKER = /^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s*(.+?)\s*$/;

/** Device and remote URIs are routed by OMP itself, not by filesystem policy. */
export function isInternalToolUri(value: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(value) && !value.startsWith("file://");
}

function unwrapHashlinePath(value: string): string {
  const match = HASHLINE_HEADER.exec(value.trimEnd());
  return match?.[1] ?? value;
}

function readString(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function collectEditListPaths(input: Record<string, unknown>): string[] {
  const edits = input.edits;
  if (!Array.isArray(edits)) return [];
  const paths: string[] = [];
  for (const entry of edits) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    const candidate = readString(record, "path") ?? readString(record, "filePath");
    if (candidate) paths.push(candidate);
  }
  return paths;
}

function collectTextPaths(payload: string): string[] {
  const paths: string[] = [];
  for (const line of payload.split("\n")) {
    const header = HASHLINE_HEADER.exec(line);
    if (header?.[1]) {
      paths.push(header[1]);
      continue;
    }
    const marker = PATCH_FILE_MARKER.exec(line.trim());
    if (marker?.[1]) paths.push(marker[1]);
  }
  return paths;
}

export function extractToolPaths(toolName: GatedPathTool, input: unknown): ToolPathExtraction {
  if (!input || typeof input !== "object") {
    return { paths: [], complete: false, preview: `${toolName} payload is not an object` };
  }
  const record = input as Record<string, unknown>;

  if (toolName === "ast_edit") {
    const targets = Array.isArray(record.paths) ? record.paths : [];
    if (targets.length === 0 || !targets.every((target): target is string => typeof target === "string" && target.length > 0)) {
      return { paths: [], complete: false, preview: "ast_edit targets are missing" };
    }
    return { paths: targets.filter((target) => !isInternalToolUri(target)), complete: true, preview: targets.join(", ") };
  }

  if (toolName === "write") {
    const target = readString(record, "path");
    if (!target) return { paths: [], complete: false, preview: "write target is missing" };
    if (isInternalToolUri(target)) return { paths: [], complete: true, preview: target };
    const unwrapped = unwrapHashlinePath(target);
    return { paths: [unwrapped], complete: true, preview: unwrapped };
  }

  const candidates = [
    ...(readString(record, "path") ? [readString(record, "path")!] : []),
    ...collectEditListPaths(record),
    ...collectTextPaths(readString(record, "input") ?? ""),
    ...collectTextPaths(readString(record, "patch") ?? ""),
  ];
  const paths: string[] = [];
  for (const candidate of candidates) {
    const unwrapped = unwrapHashlinePath(candidate);
    if (isInternalToolUri(unwrapped) || paths.includes(unwrapped)) continue;
    paths.push(unwrapped);
  }

  const payloadPresent = (readString(record, "input") ?? readString(record, "patch") ?? "").trim().length > 0
    || Array.isArray(record.edits)
    || readString(record, "path") !== undefined;
  const routedInternally = candidates.length > 0 && paths.length === 0;
  return {
    paths,
    complete: paths.length > 0 || routedInternally || !payloadPresent,
    preview: paths.length > 0 ? paths.join(", ") : "unrecognized edit target",
  };
}

function clipPreview(text: string): string {
  const lines = text.split("\n");
  if (lines.length <= PREVIEW_LINES) return text;
  return `${lines.slice(0, PREVIEW_LINES).join("\n")}\n… ${lines.length - PREVIEW_LINES} more lines`;
}

/**
 * Preview of a call to a tool that runs code the gate cannot inspect, or
 * `undefined` when the call runs none. `eval` cells reach the shell through
 * `sh()` and the language runtime without ever emitting a `bash` tool call, so
 * Bash policy would never see them.
 */
export function execToolPreview(toolName: string, input: unknown): string | undefined {
  const record = input && typeof input === "object" ? input as Record<string, unknown> : {};
  switch (toolName) {
    case "eval":
      return clipPreview(readString(record, "code") ?? "eval cell");
    case "vibe_spawn":
      return clipPreview(readString(record, "prompt") ?? "vibe worker");
    case "vibe_send":
      return clipPreview(readString(record, "message") ?? "vibe message");
    case "debug": {
      // Same split omp uses to tier the tool: inspecting a paused process runs nothing.
      const action = (readString(record, "action") ?? "").toLowerCase();
      if (DEBUG_READONLY_ACTIONS.has(action)) return undefined;
      return [`debug ${action || "(no action)"}`, readString(record, "program")].filter(Boolean).join(" ");
    }
    default:
      return undefined;
  }
}
