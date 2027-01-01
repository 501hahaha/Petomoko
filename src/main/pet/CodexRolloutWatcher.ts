import { createHash } from "node:crypto";
import { createReadStream, promises as fs, watch, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import type {
  AgentExternalEvent,
  AgentExternalLifecycle,
  AgentExternalSurface,
  AgentTaskActivity,
  AgentTaskTerminalReason,
} from "./perceptionTypes";
import { workspaceLabelFromPath } from "./taskNotificationFormatter";
import { parseCodexRateLimitObservation, type CodexRateLimitObservation } from "./codexRateLimit";

const DEFAULT_SCAN_INTERVAL_MS = 1_500;
const MAX_TRACKED_EVENTS = 2_048;
const MAX_TRACKED_EXECUTIONS = 4_096;
const MAX_SUBAGENT_HISTORY_START_ORDINAL = 100_000;
const HEAD_BYTES = 16 * 1024;

type RolloutMeta = {
  sessionId: string;
  parentThreadId?: string;
  isSubagent?: boolean;
  taskScope: "root" | "child" | "unknown";
  originator: string;
  source: string;
  surface: AgentExternalSurface;
  displayName: string;
  endpointId?: string;
  endpointIdExplicit: boolean;
  hostId?: string;
  workspaceId?: string;
  workspaceLabel?: string;
  /** Real session cwd. Main-process only; never projected to Renderer. */
  workingDirectory?: string;
  subagentHistoryStartOrdinal?: number;
};

type TrackedFile = {
  inode: number;
  birthtimeMs: number;
  offset: number;
  pending: string;
  meta: RolloutMeta | null;
  ownerSessionId?: string;
  ownerMetaSeen: boolean;
  controllerOwned: boolean;
  inheritedHistoryRecordsRemaining: number;
  activeExecutions: Map<string, {
    executionId: string;
    rootTurnId: string | null;
    taskScope: RolloutMeta["taskScope"];
    isSubagent?: boolean;
  }>;
  emittedExecutions: Set<string>;
  executions: Array<{ turnId: string; executionId: string; startedAt: number }>;
  prunedExecutionsThrough: number | null;
};

export interface CodexRolloutWatcherOptions {
  onEvent: (event: AgentExternalEvent) => void;
  /** Live five-hour usage-window observations from appended `token_count` records. */
  onRateLimit?: (observation: CodexRateLimitObservation) => void;
  sessionsDir?: string;
  scanIntervalMs?: number;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function surfaceForMeta(originator: string, source: string): AgentExternalSurface {
  const normalizedOriginator = originator.trim().toLowerCase();
  const normalizedSource = source.trim().toLowerCase();

  // `originator` is the host identity. Current Codex Desktop builds also
  // write `source: vscode`, so source cannot override an explicit Desktop
  // originator. Use source only when the originator is absent/ambiguous.
  if (normalizedOriginator.includes("codex desktop")
    || normalizedOriginator.includes("codex_desktop")
    || normalizedOriginator.includes("codex_work_desktop")
    || normalizedOriginator === "desktop") return "desktop";
  if (normalizedOriginator.includes("vscode")
    || normalizedOriginator.includes("vs code")
    || normalizedOriginator.includes("visual studio code")
    || normalizedSource === "vscode") return "vscode";
  return "cli";
}

function displayNameForSurface(surface: AgentExternalSurface): string {
  if (surface === "desktop") return "Codex Desktop";
  if (surface === "vscode") return "Codex · VS Code";
  return "Codex CLI";
}

function metaFromRecord(record: Record<string, unknown>): RolloutMeta | null {
  const payload = record.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const data = payload as Record<string, unknown>;
  // For child metadata, `session_id` is shared with the root conversation;
  // `id` identifies this rollout thread. The direct parent remains separate.
  const sessionId = asString(data.id) || asString(data.session_id);
  if (!sessionId) return null;
  const originator = asString(data.originator);
  const rawSource = data.source;
  const source = asString(rawSource);
  const sourceRecord = rawSource && typeof rawSource === "object" && !Array.isArray(rawSource)
    ? rawSource as Record<string, unknown>
    : undefined;
  const subagent = sourceRecord?.subagent;
  const subagentRecord = subagent && typeof subagent === "object" && !Array.isArray(subagent)
    ? subagent as Record<string, unknown>
    : undefined;
  const threadSpawn = subagentRecord?.thread_spawn;
  const threadSpawnRecord = threadSpawn && typeof threadSpawn === "object" && !Array.isArray(threadSpawn)
    ? threadSpawn as Record<string, unknown>
    : undefined;
  const parentThreadId = asString(threadSpawnRecord?.parent_thread_id) || undefined;
  const hasSubagentMarker = Boolean(sourceRecord && Object.prototype.hasOwnProperty.call(sourceRecord, "subagent"));
  const taskScope = hasSubagentMarker
    ? "child"
    : typeof rawSource === "string" && rawSource.trim()
      ? "root"
      : "unknown";
  const isSubagent = taskScope === "child" ? true : taskScope === "root" ? false : undefined;
  const surface = surfaceForMeta(originator, source);
  const hostId = asString(data.host_id) || process.env.COMPUTERNAME || process.env.HOSTNAME || "local";
  const workspaceId = asString(data.workspace_id) || undefined;
  const workspaceLabel = workspaceLabelFromPath(asString(data.workspace_label))
    || workspaceLabelFromPath(asString(data.cwd) || asString(data.working_directory) || asString(data.workspace_path));
  const workingDirectory = asString(data.cwd) || asString(data.working_directory) || asString(data.workspace_path);
  const explicitEndpointId = asString(data.endpoint_id);
  const endpointId = explicitEndpointId
    || (surface === "vscode" ? `vscode:codex:${createHash("sha256").update(`${originator}:${source}:${workspaceId ?? workspaceLabel ?? "default"}`).digest("hex").slice(0, 20)}` : undefined);
  return {
    sessionId,
    parentThreadId,
    isSubagent,
    taskScope,
    originator,
    source,
    surface,
    displayName: displayNameForSurface(surface),
    endpointId,
    endpointIdExplicit: Boolean(explicitEndpointId),
    hostId,
    workspaceId,
    workspaceLabel,
    workingDirectory: workingDirectory || undefined,
    subagentHistoryStartOrdinal: taskScope === "child"
      && Number.isSafeInteger(data.subagent_history_start_ordinal)
      && (data.subagent_history_start_ordinal as number) >= 0
      && (data.subagent_history_start_ordinal as number) <= MAX_SUBAGENT_HISTORY_START_ORDINAL
      ? data.subagent_history_start_ordinal as number
      : undefined,
  };
}

function mergeRolloutMeta(previous: RolloutMeta | null, incoming: RolloutMeta | null): RolloutMeta | null {
  if (!incoming) return previous;
  if (previous && previous.sessionId !== incoming.sessionId) return previous;
  if (!previous) return incoming;

  const scopeRank = { unknown: 0, root: 1, child: 2 } as const;
  const taskScope = scopeRank[incoming.taskScope] >= scopeRank[previous.taskScope]
    ? incoming.taskScope
    : previous.taskScope;
  const originator = incoming.originator || previous.originator;
  const source = incoming.source || previous.source;
  const surface = originator || source ? surfaceForMeta(originator, source) : previous.surface;
  const endpointIdExplicit = incoming.endpointIdExplicit || previous.endpointIdExplicit;
  const endpointId = incoming.endpointIdExplicit
    ? incoming.endpointId
    : previous.endpointIdExplicit
      ? previous.endpointId
      : surface === "vscode"
        ? `vscode:codex:${createHash("sha256").update(`${originator}:${source}:${incoming.workspaceId ?? previous.workspaceId ?? incoming.workspaceLabel ?? previous.workspaceLabel ?? "default"}`).digest("hex").slice(0, 20)}`
        : undefined;

  return {
    ...previous,
    ...incoming,
    parentThreadId: incoming.parentThreadId ?? previous.parentThreadId,
    isSubagent: taskScope === "child" ? true : taskScope === "root" ? false : undefined,
    taskScope,
    originator,
    source,
    surface,
    displayName: displayNameForSurface(surface),
    endpointId,
    endpointIdExplicit,
    hostId: incoming.hostId || previous.hostId,
    workspaceId: incoming.workspaceId ?? previous.workspaceId,
    workspaceLabel: incoming.workspaceLabel ?? previous.workspaceLabel,
    workingDirectory: incoming.workingDirectory ?? previous.workingDirectory,
  };
}

function eventTimestamp(record: Record<string, unknown>): string | undefined {
  const raw = asString(record.timestamp);
  if (!raw) return undefined;
  const timestamp = Date.parse(raw);
  return Number.isNaN(timestamp) ? undefined : new Date(timestamp).toISOString();
}

const TIMEOUT_EVENT_TYPES = new Set(["timeout", "task_timeout", "turn_timeout", "task_timed_out", "turn_timed_out"]);
const TIMEOUT_STATUS_MARKERS = new Set(["timeout", "timed_out", "deadline_exceeded"]);
const TIMEOUT_ERROR_CODES = new Set([
  "timeout",
  "timed_out",
  "request_timeout",
  "operation_timeout",
  "turn_timeout",
  "task_timeout",
  "deadline_exceeded",
]);
const CANCELLATION_EVENT_TYPES = new Set(["task_cancelled", "turn_cancelled", "task_canceled", "turn_canceled"]);
const CANCELLATION_MARKERS = new Set(["cancelled", "canceled"]);
const CANCELLATION_ERROR_CODES = new Set([
  "cancelled",
  "canceled",
  "user_cancelled",
  "user_canceled",
  "request_cancelled",
  "request_canceled",
  "operation_cancelled",
  "operation_canceled",
]);
const INTERRUPTED_EVENT_TYPES = new Set([
  "task_aborted",
  "turn_aborted",
  "task_stopped",
  "turn_stopped",
  "task_interrupted",
  "turn_interrupted",
  "task_terminated",
  "turn_terminated",
]);
const INTERRUPTED_MARKERS = new Set(["aborted", "stopped", "interrupted", "terminated", "killed"]);
const INTERRUPTED_ERROR_CODES = new Set([
  "aborted",
  "stopped",
  "interrupted",
  "terminated",
  "killed",
  "process_killed",
  "agent_stopped",
  "user_stopped",
]);

/** Timeout requires an exact structured marker; arbitrary error text is not a classifier input. */
function hasBoundedTimeoutMarker(type: string, payload: Record<string, unknown>): boolean {
  if (TIMEOUT_EVENT_TYPES.has(type.trim().toLowerCase())) return true;
  if ([payload.status, payload.state].some((value) => TIMEOUT_STATUS_MARKERS.has(asString(value).toLowerCase()))) return true;
  return [payload.error_code, payload.errorCode].some((value) => TIMEOUT_ERROR_CODES.has(asString(value).toLowerCase()));
}

function terminalLifecycleForMetadata(type: string, payload: Record<string, unknown>): AgentExternalLifecycle | null {
  const normalizedType = type.trim().toLowerCase();
  const statuses = [payload.status, payload.state].map((value) => asString(value).toLowerCase());
  const errorCodes = [payload.error_code, payload.errorCode].map((value) => asString(value).toLowerCase());
  if (CANCELLATION_EVENT_TYPES.has(normalizedType)
    || statuses.some((value) => CANCELLATION_MARKERS.has(value))
    || errorCodes.some((value) => CANCELLATION_ERROR_CODES.has(value))
    || payload.cancelled === true || payload.canceled === true) return "cancelled";
  if (INTERRUPTED_EVENT_TYPES.has(normalizedType)
    || statuses.some((value) => INTERRUPTED_MARKERS.has(value))
    || errorCodes.some((value) => INTERRUPTED_ERROR_CODES.has(value))
    || payload.aborted === true) return "stopped";
  if (hasBoundedTimeoutMarker(type, payload)) return "timeout";
  return null;
}

function terminalReasonForEvent(type: string, payload: Record<string, unknown>, lifecycle: AgentExternalLifecycle): AgentTaskTerminalReason | undefined {
  if (lifecycle === "completed" || lifecycle === "running") return undefined;
  if (lifecycle === "cancelled" || lifecycle === "canceled") return "cancelled";
  if (lifecycle === "stopped" || lifecycle === "aborted" || lifecycle === "terminated") return "interrupted";
  if (lifecycle === "timeout") return "timeout";
  if (lifecycle !== "failed") return "unknown";

  if ((type === "task_complete" || type === "turn_complete") && isPlainRecord(payload.error)) return "host-failure";
  if (hasBoundedTimeoutMarker(type, payload)) return "timeout";
  if (["task_failed", "task_error", "turn_failed", "turn_error", "task_complete", "turn_complete"].includes(type)) return "host-failure";
  return "unknown";
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isStartEventType(type: string): boolean {
  return type === "task_started" || type === "turn_started";
}

function isCompleteEventType(type: string): boolean {
  return type === "task_complete" || type === "turn_complete";
}

function lifecycleForEventType(type: string, payload: Record<string, unknown> = {}): AgentExternalLifecycle | null {
  const terminalLifecycle = terminalLifecycleForMetadata(type, payload);
  if (terminalLifecycle) return terminalLifecycle;
  if (["task_started", "turn_started", "agent_reasoning", "agent_message", "mcp_tool_call_end", "web_search_end", "patch_apply_end"].includes(type)) return "running";
  if (isCompleteEventType(type)) return isPlainRecord(payload.error) ? "failed" : "completed";
  if (["task_failed", "task_error", "turn_failed", "turn_error", "turn_aborted", "task_aborted"].includes(type)) return "failed";
  return null;
}

function activityForEventType(type: string, phase = ""): AgentTaskActivity | null {
  if (isStartEventType(type)) return "starting";
  if (type === "agent_reasoning") return "thinking";
  if (type === "agent_message") return phase === "final_answer" ? "response-ready" : "thinking";
  if (type === "web_search_end") return "network";
  if (type === "patch_apply_end") return "editing";
  if (type === "mcp_tool_call_end") return "tool";
  return null;
}

function activityForToolName(name: string): AgentTaskActivity {
  const normalized = name.trim().toLowerCase();
  if (/^(?:exec|shell|command|run)$/.test(normalized)) return "command";
  if (/(?:web|search|browser|fetch|http|network)/.test(normalized)) return "network";
  if (/(?:apply[_-]?patch|edit|write|file[_-]?change)/.test(normalized)) return "editing";
  return "tool";
}

function signalForResponseItem(payload: Record<string, unknown>): { eventType: string; lifecycle: AgentExternalLifecycle; activity: AgentTaskActivity } | null {
  const type = asString(payload.type).toLowerCase();
  const terminalLifecycle = terminalLifecycleForMetadata(type, payload);
  if (terminalLifecycle) {
    return { eventType: `response_item:${type}:${terminalLifecycle}`, lifecycle: terminalLifecycle, activity: "tool" };
  }
  if (type === "reasoning" || type === "plan") return { eventType: `response_item:${type}`, lifecycle: "running", activity: "thinking" };
  if (type === "message") {
    const phase = asString(payload.phase).toLowerCase();
    return { eventType: `response_item:message:${phase || "unknown"}`, lifecycle: "running", activity: phase === "final_answer" ? "response-ready" : "thinking" };
  }
  if (type === "custom_tool_call" || type === "function_call") {
    return { eventType: `response_item:${type}`, lifecycle: "running", activity: activityForToolName(asString(payload.name)) };
  }
  if (type === "custom_tool_call_output" || type === "function_call_output") {
    return { eventType: `response_item:${type}`, lifecycle: "running", activity: "tool" };
  }
  return null;
}

function eventId(
  sessionId: string,
  turnId: string,
  lifecycle: AgentExternalLifecycle,
  eventType: string,
  eventMarker: string,
  executionId?: string,
): string {
  const executionSegment = executionId ? `:${executionId}` : "";
  return createHash("sha256").update(`codex-rollout:${sessionId}:${turnId}${executionSegment}:${lifecycle}:${eventType}:${eventMarker}`).digest("hex").slice(0, 48);
}

function executionIdForStart(sessionId: string, turnId: string, eventMarker: string): string {
  return createHash("sha256").update(`codex-rollout-execution:${sessionId}:${turnId}:${eventMarker}`).digest("hex").slice(0, 48);
}

function executionForEvent(
  state: TrackedFile,
  turnId: string,
  occurredAt: string | undefined,
): { executionId?: string; stale: boolean } {
  const executions = state.executions.filter((execution) => execution.turnId === turnId);
  if (occurredAt) {
    const occurredAtMs = Date.parse(occurredAt);
    if (Number.isFinite(occurredAtMs)) {
      const matching = executions.filter((execution) => execution.startedAt <= occurredAtMs);
      if (matching.length > 0) return { executionId: matching.at(-1)?.executionId, stale: false };
      if (executions.length > 0) return { stale: true };
      if (state.prunedExecutionsThrough !== null && occurredAtMs <= state.prunedExecutionsThrough) return { stale: true };
    }
  }
  const active = state.activeExecutions.get(turnId);
  if (active) return { executionId: active.executionId, stale: false };
  return { executionId: executions.at(-1)?.executionId, stale: false };
}

function implicitTurnId(state: TrackedFile): string {
  const active = [...state.activeExecutions.entries()].filter(([, execution]) =>
    execution.taskScope !== "child"
      || !execution.rootTurnId
      // A subagent's root_turn_id belongs to its parent session, not this
      // transcript. A single active execution in a trusted child transcript
      // is still unambiguous for response items that omit turn_id.
      || (state.meta?.taskScope === "child" && Boolean(state.meta.parentThreadId))
      || state.activeExecutions.has(execution.rootTurnId));
  const roots = active.filter(([, execution]) => execution.taskScope === "root");
  if (roots.length === 1) return roots[0][0];
  return active.length === 1 ? active[0][0] : "";
}

function taskScopeForStart(
  payload: Record<string, unknown>,
  turnId: string,
  rootTurnId: string,
  meta: RolloutMeta,
): RolloutMeta["taskScope"] {
  const source = payload.source;
  if (source && typeof source === "object" && !Array.isArray(source)
    && Object.prototype.hasOwnProperty.call(source, "subagent")) return "child";
  if (rootTurnId && rootTurnId !== turnId) return "child";
  if (meta.taskScope === "child") return "child";
  if (typeof source === "string" && source.trim()) return "root";
  if (rootTurnId === turnId && rootTurnId) return "root";
  return meta.taskScope;
}

function detailFor(meta: RolloutMeta, lifecycle: AgentExternalLifecycle, eventType: string, activity: AgentTaskActivity | null): string {
  if (isStartEventType(eventType)) return `${meta.displayName} 已接收任务，开始处理`;
  if (eventType === "agent_reasoning") return `${meta.displayName} 正在分析和规划任务`;
  if (eventType === "agent_message") return activity === "response-ready" ? `${meta.displayName} 正在整理最终答复` : `${meta.displayName} 正在整理回复`;
  if (eventType === "web_search_end") return `${meta.displayName} 已完成一次网络检索，继续处理任务`;
  if (eventType === "patch_apply_end") return `${meta.displayName} 已完成一次文件修改，继续处理任务`;
  if (eventType === "mcp_tool_call_end") return `${meta.displayName} 已完成一次工具调用，继续处理任务`;
  if (eventType === "response_item:plan") return `${meta.displayName} 已完成一项规划拆解，继续制定后续步骤`;
  if (eventType === "response_item:reasoning") return `${meta.displayName} 正在分析和规划任务`;
  if (eventType.startsWith("response_item:message:")) return activity === "response-ready" ? `${meta.displayName} 正在整理最终答复` : `${meta.displayName} 正在整理回复`;
  if (eventType === "response_item:custom_tool_call" || eventType === "response_item:function_call") {
    return activity === "command"
      ? `${meta.displayName} 正在执行命令`
      : activity === "network"
        ? `${meta.displayName} 正在访问网络`
        : activity === "editing"
          ? `${meta.displayName} 正在编辑文件`
          : `${meta.displayName} 正在调用工具`;
  }
  if (eventType === "response_item:custom_tool_call_output" || eventType === "response_item:function_call_output") return `${meta.displayName} 已完成工具调用，继续处理任务`;
  if (lifecycle === "running") return `${meta.displayName} 正在处理任务`;
  if (lifecycle === "completed") return `${meta.displayName} 任务已完成`;
  return `${meta.displayName} 任务未正常完成`;
}

/**
 * Watches Codex's local rollout lifecycle records. Codex Desktop does not
 * invoke the CLI `notify` command for its private app-server session, but it
 * does append task lifecycle records to ~/.codex/sessions/*.jsonl.
 *
 * Only session identity, lifecycle fields, bounded phase markers, the final
 * directory segment derived from cwd, and the five-hour usage window are read.
 * The real cwd stays in the main process for the explicit 5-hour monitor; chat
 * text, tool output, prompts, full paths in Renderer, and last_agent_message are
 * deliberately kept out of task observations.
 */
export class CodexRolloutWatcher {
  private readonly sessionsDir: string;
  private readonly scanIntervalMs: number;
  private readonly files = new Map<string, TrackedFile>();
  private readonly seenEvents = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private watcher: FSWatcher | null = null;
  private scanInFlight = false;
  private scanAgain = false;
  private running = false;
  private initialScan = true;
  private startedAtMs = 0;

  constructor(private readonly options: CodexRolloutWatcherOptions) {
    const codexHome = (process.env.CODEX_HOME ?? "").trim() || join(homedir(), ".codex");
    this.sessionsDir = resolve(options.sessionsDir ?? join(codexHome, "sessions"));
    this.scanIntervalMs = Math.max(500, options.scanIntervalMs ?? DEFAULT_SCAN_INTERVAL_MS);
  }

  get directory(): string {
    return this.sessionsDir;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.startedAtMs = Date.now();
    console.info(`[CodexRolloutWatcher] watching ${this.sessionsDir}`);
    this.timer = setInterval(() => void this.scan(), this.scanIntervalMs);
    this.attachWatcher();
    void this.scan();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.watcher?.close();
    this.watcher = null;
    this.files.clear();
    this.seenEvents.clear();
    this.scanInFlight = false;
    this.scanAgain = false;
    this.initialScan = true;
    this.startedAtMs = 0;
  }

  private attachWatcher(): void {
    try {
      this.watcher = watch(this.sessionsDir, { recursive: true }, () => void this.scan());
      this.watcher.on("error", () => {
        this.watcher?.close();
        this.watcher = null;
      });
    } catch {
      // The interval scan remains active. The directory can be created later.
    }
  }

  private async scan(): Promise<void> {
    if (!this.running) return;
    if (this.scanInFlight) {
      this.scanAgain = true;
      return;
    }
    this.scanInFlight = true;
    try {
      const files = await this.findRolloutFiles();
      const baselineSizes = this.initialScan ? await this.captureBaselineSizes(files) : new Map<string, number>();
      const active = new Set(files);
      for (const file of this.files.keys()) {
        if (!active.has(file)) this.files.delete(file);
      }
      for (const file of files) await this.processFile(file, baselineSizes.get(file));
      this.initialScan = false;
    } finally {
      this.scanInFlight = false;
      if (this.scanAgain) {
        this.scanAgain = false;
        void this.scan();
      }
    }
  }

  private async captureBaselineSizes(files: string[]): Promise<Map<string, number>> {
    const sizes = new Map<string, number>();
    await Promise.all(files.map(async (file) => {
      try {
        const stat = await fs.stat(file);
        if (stat.isFile()) sizes.set(file, stat.size);
      } catch {
        // The file may be rotated or removed while the initial baseline is collected.
      }
    }));
    return sizes;
  }

  private async findRolloutFiles(): Promise<string[]> {
    try {
      const entries = await fs.readdir(this.sessionsDir, { recursive: true, withFileTypes: true });
      return entries
        .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
        .map((entry) => join(entry.parentPath ?? entry.path, entry.name))
        .filter((file) => {
          const rel = relative(this.sessionsDir, resolve(file));
          return rel && !rel.startsWith("..") && !resolve(file).includes("\0");
        });
    } catch {
      return [];
    }
  }

  private async processFile(file: string, baselineSize?: number): Promise<void> {
    let stat;
    try {
      stat = await fs.stat(file);
    } catch {
      return;
    }
    if (!stat.isFile()) return;

    const existing = this.files.get(file);
    if (!existing) {
      const state: TrackedFile = {
        inode: stat.ino,
        birthtimeMs: stat.birthtimeMs,
        offset: 0,
        pending: "",
        meta: null,
        ownerSessionId: undefined,
        ownerMetaSeen: false,
        controllerOwned: false,
        inheritedHistoryRecordsRemaining: 0,
        activeExecutions: new Map(),
        executions: [],
        emittedExecutions: new Set(),
        prunedExecutionsThrough: null,
      };
      this.files.set(file, state);
      state.meta = await this.readMeta(file);
      if (baselineSize === undefined) {
        // A file created after startup contains only live events; replay its
        // current contents so a short task cannot disappear between scans.
        // Creation time alone cannot prove that: a restored/rotated copy keeps
        // old content under a new creation time, so require a recent write as
        // well and never replay records older than this run.
        if (this.startedAtMs > 0 && stat.birthtimeMs >= this.startedAtMs && stat.mtimeMs >= this.startedAtMs) {
          await this.readAppended(file, state, stat.size, this.startedAtMs);
        } else {
          // A pre-existing file first observed after startup may contain
          // historical events; establish a tail position without replaying them.
          state.offset = stat.size;
        }
        return;
      }
      const historicalEnd = Math.min(baselineSize, stat.size);
      if (historicalEnd > 0) await this.readHistorical(file, state, historicalEnd);
      state.offset = Math.min(baselineSize, stat.size);
      if (stat.size > state.offset) await this.readAppended(file, state, stat.size);
      return;
    }

    const replaced = stat.size < existing.offset || stat.ino !== existing.inode || stat.birthtimeMs !== existing.birthtimeMs;
    if (replaced) {
      const previousOwnerSessionId = existing.ownerSessionId;
      if (previousOwnerSessionId) {
        const prefix = `${previousOwnerSessionId}:`;
        for (const eventKey of this.seenEvents) {
          if (eventKey.startsWith(prefix)) this.seenEvents.delete(eventKey);
        }
      }
      existing.offset = 0;
      existing.inode = stat.ino;
      existing.birthtimeMs = stat.birthtimeMs;
      existing.pending = "";
      existing.emittedExecutions.clear();
      existing.meta = null;
      existing.ownerSessionId = undefined;
      existing.ownerMetaSeen = false;
      existing.controllerOwned = false;
      existing.inheritedHistoryRecordsRemaining = 0;
      existing.activeExecutions.clear();
      existing.executions = [];
      existing.prunedExecutionsThrough = null;
    }
    if (stat.size > existing.offset) {
      await this.readAppended(file, existing, stat.size, replaced && this.startedAtMs > 0 ? this.startedAtMs : undefined);
    }
  }

  private async readMeta(file: string): Promise<RolloutMeta | null> {
    try {
      const stream = createReadStream(file, { start: 0, end: HEAD_BYTES - 1, encoding: "utf8" });
      let text = "";
      for await (const chunk of stream) {
        text += String(chunk);
        if (text.includes("\n")) break;
      }
      const firstLine = text.split(/\r?\n/, 1)[0]?.trim();
      if (!firstLine) return null;
      const record = JSON.parse(firstLine) as unknown;
      if (!record || typeof record !== "object" || Array.isArray(record)) return null;
      return (record as Record<string, unknown>).type === "session_meta" ? metaFromRecord(record as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }

  private async readAppended(file: string, state: TrackedFile, end: number, liveSinceMs?: number): Promise<void> {
    try {
      const stream = createReadStream(file, { start: state.offset, end: Math.max(state.offset, end - 1), encoding: "utf8" });
      let text = "";
      for await (const chunk of stream) text += String(chunk);
      state.offset = end;
      state.pending += text;
      const lines = state.pending.split(/\r?\n/);
      state.pending = lines.pop() ?? "";
      for (const line of lines) this.handleLine(file, state, line, true, liveSinceMs);
    } catch {
      // The file may be rotated or temporarily locked while Codex appends.
    }
  }

  private async readHistorical(file: string, state: TrackedFile, end: number): Promise<void> {
    try {
      const stream = createReadStream(file, { start: 0, end: end - 1, encoding: "utf8" });
      let text = "";
      for await (const chunk of stream) text += String(chunk);
      const lines = text.split(/\r?\n/);
      for (const line of lines) this.handleLine(file, state, line, false);
    } catch {
      // The file may be rotated or temporarily locked while Codex appends.
    }
  }

  private handleLine(file: string, state: TrackedFile, line: string, emit: boolean, liveSinceMs?: number): void {
    if (!line.trim()) return;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const record = raw as Record<string, unknown>;
    if (state.ownerMetaSeen && state.inheritedHistoryRecordsRemaining > 0) {
      state.inheritedHistoryRecordsRemaining -= 1;
      return;
    }
    if (record.type === "session_meta") {
      const incoming = metaFromRecord(record);
      if (!incoming) return;
      if (!state.ownerSessionId) state.ownerSessionId = incoming.sessionId;
      if (incoming.sessionId !== state.ownerSessionId) return;
      state.meta = mergeRolloutMeta(state.meta, incoming);
      // Older controller sessions can still exist in the shared Codex log directory.
      state.controllerOwned ||= incoming.originator.toLowerCase() === "penguin_desktop_pet";
      if (!state.ownerMetaSeen) {
        state.ownerMetaSeen = true;
        state.inheritedHistoryRecordsRemaining = incoming.subagentHistoryStartOrdinal ?? 0;
      }
      return;
    }
    if (state.controllerOwned || state.meta?.originator.toLowerCase() === "penguin_desktop_pet") return;
    if (!record.payload || typeof record.payload !== "object" || Array.isArray(record.payload)) return;
    const payload = record.payload as Record<string, unknown>;
    const isEventMessage = record.type === "event_msg";
    const responseSignal = record.type === "response_item" ? signalForResponseItem(payload) : null;
    if (!isEventMessage && !responseSignal) return;
    const eventType = isEventMessage ? asString(payload.type) : responseSignal!.eventType;
    // Usage windows are account-wide, so only a root thread may arm a monitor.
    // Historical records may re-arm a still-future reset after a restart; the
    // monitor itself rejects stale observations and past reset times.
    if (isEventMessage && eventType === "token_count") {
      const meta = state.meta;
      if (this.options.onRateLimit && meta && meta.taskScope === "root" && !meta.parentThreadId) {
        const observation = parseCodexRateLimitObservation({
          sessionId: meta.sessionId,
          surface: meta.surface,
          displayName: meta.displayName,
          isRoot: true,
          workspaceLabel: meta.workspaceLabel,
          workspacePath: meta.workingDirectory,
          observedAt: eventTimestamp(record),
          rateLimits: payload.rate_limits,
        });
        if (observation) this.options.onRateLimit(observation);
      }
      return;
    }
    const lifecycle = isEventMessage ? lifecycleForEventType(eventType, payload) : responseSignal!.lifecycle;
    const activity = isEventMessage ? activityForEventType(eventType, asString(payload.phase)) : responseSignal!.activity;
    const payloadTurnId = isEventMessage ? asString(payload.turn_id) : "";
    const turnId = payloadTurnId || implicitTurnId(state);
    const meta = state.meta;
    if (!meta || !lifecycle || !turnId) return;

    const eventMarker = asString(record.id)
      || asString(payload.id)
      || asString(payload.call_id)
      || asString(record.timestamp)
      || `${eventType}:${this.seenEvents.size}`;
    const occurredAt = eventTimestamp(record);
    // A record may only become live work when it was written for this run.
    // Replayed content keeps its own (older) timestamp even when the file that
    // carried it appeared after startup.
    const occurredAtMs = occurredAt ? Date.parse(occurredAt) : Number.NaN;
    const live = emit && (liveSinceMs === undefined || occurredAtMs >= liveSinceMs);
    const rawEventKey = `${meta.sessionId}:${turnId}:${lifecycle}:${eventType}:${eventMarker}`;
    if (this.seenEvents.has(rawEventKey)) return;
    this.seenEvents.add(rawEventKey);
    if (this.seenEvents.size > MAX_TRACKED_EVENTS) {
      const oldest = this.seenEvents.values().next().value;
      if (oldest) this.seenEvents.delete(oldest);
    }

    const isExplicitStart = isStartEventType(eventType) && Boolean(payloadTurnId);
    const rootTurnId = isExplicitStart ? asString(payload.root_turn_id) : "";
    const taskScope = isExplicitStart ? taskScopeForStart(payload, payloadTurnId, rootTurnId, meta) : undefined;
    const startExecutionId = isExplicitStart
      ? executionIdForStart(meta.sessionId, payloadTurnId, eventMarker)
      : undefined;
    // The raw event key above handles ordinary rescans. Keep generation IDs
    // deterministic too, so an older start replayed after the dedupe window
    // cannot roll the active session back to a prior execution.
    if (startExecutionId && state.executions.some((execution) => execution.executionId === startExecutionId)) return;
    let executionId: string | undefined;

    if (isExplicitStart && startExecutionId) {
      const previousForTurn = state.activeExecutions.get(payloadTurnId);
      const previousRoot = taskScope === "root"
        ? [...state.activeExecutions.entries()].find(([, execution]) => execution.taskScope === "root")
        : undefined;
      // Nested child turns coexist with their parent. A root start still
      // replaces the active root, and a reused turn ID still starts a new
      // generation for that same turn.
      const previous = previousForTurn
        ? [payloadTurnId, previousForTurn] as const
        : previousRoot;
      if (previous && previous[1].executionId !== startExecutionId) {
        const previousTurnId = previous[0];
        const previousExecution = previous[1];
        const previousEvent: AgentExternalEvent = {
          source: "codex-app-server",
          surface: meta.surface,
          lifecycle: "stopped",
          eventId: eventId(meta.sessionId, previousTurnId, "stopped", "task_replaced", `${payloadTurnId}:${startExecutionId}`, previousExecution.executionId),
          endpointId: meta.endpointId,
          hostId: meta.hostId,
          workspaceId: meta.workspaceId,
          workspaceLabel: meta.workspaceLabel,
          sessionId: meta.sessionId,
          executionId: previousExecution.executionId,
          rootTurnId: previousExecution.rootTurnId ?? undefined,
          parentThreadId: meta.parentThreadId,
          isSubagent: previousExecution.isSubagent,
          taskScope: previousExecution.taskScope,
          turnId: previousTurnId,
          taskId: previousTurnId,
          agentId: "codex",
          displayName: meta.displayName,
          detail: `${meta.displayName} 任务已停止`,
          occurredAt: eventTimestamp(record),
        };
        if (live) {
          console.info(`[CodexRolloutWatcher] ${previousEvent.surface} stopped activity=unknown`);
          this.options.onEvent(previousEvent);
        }
        state.activeExecutions.delete(previousTurnId);
      }
    }
    if (isExplicitStart) {
      executionId = startExecutionId;
      if (executionId) {
        const startedAt = occurredAt ? Date.parse(occurredAt) : Date.now();
        state.executions.push({
          turnId: payloadTurnId,
          executionId,
          startedAt,
        });
        if (state.executions.length > MAX_TRACKED_EXECUTIONS) {
          const removed = state.executions.splice(0, state.executions.length - MAX_TRACKED_EXECUTIONS);
          for (const execution of removed) state.emittedExecutions.delete(execution.executionId);
          const removedThrough = removed.reduce((latest, execution) => Math.max(latest, execution.startedAt), Number.NEGATIVE_INFINITY);
          if (Number.isFinite(removedThrough)) {
            state.prunedExecutionsThrough = Math.max(state.prunedExecutionsThrough ?? removedThrough, removedThrough);
          }
        }
      }
      if (!executionId) return;
      state.activeExecutions.set(payloadTurnId, {
        executionId,
        rootTurnId: rootTurnId || (taskScope === "root" ? payloadTurnId : null),
        taskScope: taskScope ?? meta.taskScope,
        isSubagent: taskScope === "child" ? true : taskScope === "root" ? false : meta.isSubagent,
      });
    } else {
      const resolvedExecution = executionForEvent(state, turnId, occurredAt);
      if (resolvedExecution.stale) return;
      executionId = resolvedExecution.executionId;
    }

    const event: AgentExternalEvent = {
      source: "codex-app-server",
      surface: meta.surface,
      lifecycle,
      terminalReason: terminalReasonForEvent(eventType, payload, lifecycle),
      eventId: eventId(meta.sessionId, turnId, lifecycle, eventType, eventMarker, executionId),
      endpointId: meta.endpointId,
      hostId: meta.hostId,
      workspaceId: meta.workspaceId,
      workspaceLabel: meta.workspaceLabel,
      sessionId: meta.sessionId,
      executionId,
      rootTurnId: state.activeExecutions.get(turnId)?.rootTurnId ?? undefined,
      startsExecution: isExplicitStart,
      parentThreadId: meta.parentThreadId,
      isSubagent: state.activeExecutions.get(turnId)?.isSubagent ?? meta.isSubagent,
      taskScope: state.activeExecutions.get(turnId)?.taskScope ?? meta.taskScope,
      turnId,
      taskId: turnId,
      agentId: "codex",
      displayName: meta.displayName,
      activity: activity ?? undefined,
      detail: detailFor(meta, lifecycle, eventType, activity),
      occurredAt,
    };
    if (!live) {
      // Historical records establish the current turn so that a later live
      // response item without its own turn_id can still be correlated. They
      // are not proof that the execution is still alive: the pet may have
      // been closed while the host continued, or the terminal record may
      // have been written while no watcher was running. Only records appended
      // after the watcher baseline are emitted as active work.
      if (lifecycle !== "running" && state.activeExecutions.get(turnId)?.executionId === executionId) state.activeExecutions.delete(turnId);
      return;
    }
    if (event.lifecycle === "running" && event.isSubagent === true && event.parentThreadId && event.rootTurnId) {
      this.emitObservedParentForLiveChild(event);
    }
    console.info(`[CodexRolloutWatcher] ${event.surface} ${event.lifecycle} activity=${event.activity ?? "unknown"}`);
    if (executionId) state.emittedExecutions.add(executionId);
    this.options.onEvent(event);
    if (lifecycle !== "running" && state.activeExecutions.get(turnId)?.executionId === executionId) state.activeExecutions.delete(turnId);
  }

  /** A live child event can safely restore its exact still-open parent turn after startup. */
  private emitObservedParentForLiveChild(child: AgentExternalEvent): void {
    if (!child.parentThreadId || !child.rootTurnId) return;
    const parents = [...this.files.values()].filter((state) => {
      const meta = state.meta;
      return Boolean(meta && meta.sessionId === child.parentThreadId && meta.surface === child.surface);
    });
    if (parents.length !== 1) return;
    const parentState = parents[0]!;
    const meta = parentState.meta;
    if (!meta) return;
    const executions = [...parentState.activeExecutions.entries()].filter(([, execution]) =>
      execution.rootTurnId === child.rootTurnId
      && (execution.taskScope === "root" || execution.taskScope === "child"),
    );
    if (executions.length !== 1) return;
    const [turnId, execution] = executions[0]!;
    if (parentState.emittedExecutions.has(execution.executionId)) return;
    const occurredAt = child.occurredAt ?? new Date().toISOString();
    const event: AgentExternalEvent = {
      source: "codex-app-server",
      surface: meta.surface,
      lifecycle: "running",
      eventId: eventId(meta.sessionId, turnId, "running", "live-child-parent-recovery", child.eventId, execution.executionId),
      endpointId: meta.endpointId,
      hostId: meta.hostId,
      workspaceId: meta.workspaceId,
      workspaceLabel: meta.workspaceLabel,
      sessionId: meta.sessionId,
      executionId: execution.executionId,
      rootTurnId: execution.rootTurnId ?? undefined,
      startsExecution: true,
      parentThreadId: meta.parentThreadId,
      isSubagent: execution.isSubagent,
      taskScope: execution.taskScope,
      turnId,
      taskId: turnId,
      agentId: "codex",
      displayName: meta.displayName,
      activity: "thinking",
      detail: `${meta.displayName} 正在处理任务`,
      occurredAt,
    };
    parentState.emittedExecutions.add(execution.executionId);
    console.info(`[CodexRolloutWatcher] ${event.surface} running activity=thinking`);
    this.options.onEvent(event);
  }

}
