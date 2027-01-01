import { createHash } from "node:crypto";
import { createReadStream, promises as fs, watch, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import type {
  AgentExternalEvent,
  AgentExternalLifecycle,
  AgentExternalSurface,
  AgentTaskActivity,
} from "./perceptionTypes";

const DEFAULT_SCAN_INTERVAL_MS = 1_500;
const MAX_TRACKED_EVENTS = 2_048;
const MAX_HISTORY_BYTES = 256 * 1024;
const WORKFLOW_JOURNAL_NAME = "journal.jsonl";
/** The parent turn's tool call that starts a subagent; its result names the child. */
const PARENT_SUBAGENT_TOOL_NAME = "agent";
/**
 * The harness tool a subagent calls to hand its report back to the parent. It is the child
 * transcript's own terminal record, and the only one a plain subagent ever gets: the record
 * that follows it is that call's tool result, which maps to a non-terminal "running" lifecycle.
 */
const SUBAGENT_HANDBACK_TOOL_NAME = "subagenthandback";

type ClaudeMeta = {
  sessionId: string;
  taskId: string;
  taskScope: "root" | "child" | "unknown";
  parentThreadId?: string;
  workspaceLabel?: string;
  workspaceId?: string;
  endpointId?: string;
  hostId?: string;
  displayName: string;
};

type TrackedFile = {
  offset: number;
  pending: string;
  meta: ClaudeMeta | null;
  active: AgentExternalEvent | null;
  activeObserved?: boolean;
  scope: ClaudeFileScope;
  /** Subagent tool-call ids seen in a parent transcript whose result has not been read yet. */
  pendingSubagentCalls?: Set<string>;
  /** A child's hand-back call, whose own tool result is that child's last record. */
  handbackCallId?: string;
};

export type ClaudeFileScope = { kind: "root" | "child" | "unknown"; parentSessionId?: string; childAgentId?: string };

export interface ClaudeRolloutWatcherOptions {
  onEvent: (event: AgentExternalEvent) => void;
  projectsDir?: string;
  scanIntervalMs?: number;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function recordObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function firstString(...values: unknown[]): string {
  return values.map(asString).find(Boolean) ?? "";
}

function recordBlocks(record: Record<string, unknown>): Record<string, unknown>[] {
  const message = recordObject(record.message);
  const content = Array.isArray(message?.content) ? message.content : [];
  return content.map(recordObject).filter((block): block is Record<string, unknown> => Boolean(block));
}

function toolUseCallId(record: Record<string, unknown>, toolName: string): string {
  for (const block of recordBlocks(record)) {
    if (firstString(block.type).toLowerCase() !== "tool_use") continue;
    if (firstString(block.name).toLowerCase() !== toolName) continue;
    return firstString(block.id);
  }
  return "";
}

function toolResultCallId(record: Record<string, unknown>): string {
  for (const block of recordBlocks(record)) {
    if (firstString(block.type).toLowerCase() !== "tool_result") continue;
    return firstString(block.tool_use_id, block.toolUseId);
  }
  return "";
}

function toolResultText(block: Record<string, unknown>): string {
  const content = block.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => firstString(recordObject(part)?.text)).filter(Boolean).join(" ");
}

/**
 * The child agent id the host writes into a subagent tool result, e.g.
 * `agentId: aafb1395be61cf00b (use SendMessage with to: '...')`. It is the same id that forms
 * that child's transcript file name, so it identifies the child exactly.
 */
function subagentIdFromHandbackResult(text: string): string {
  return text.match(/\bagentId\s*:\s*([A-Za-z0-9_-]+)/)?.[1] ?? "";
}

function isClaudeVsCodeRecord(record: Record<string, unknown>): boolean {
  const entrypoint = firstString(record.entrypoint, record.source, record.message && recordObject(record.message)?.entrypoint).toLowerCase();
  return entrypoint === "claude-vscode" || entrypoint === "claude_vscode";
}

function isClaudeCompactSummaryRecord(record: Record<string, unknown>): boolean {
  return record.isCompactSummary === true;
}

export function claudeScopeForRelativePath(relativePath: string): ClaudeFileScope {
  const parts = relativePath.split(/[\\/]+/).filter(Boolean);
  const subagentsIndex = parts.lastIndexOf("subagents");
  if (subagentsIndex < 0) return { kind: "root" };
  const filename = parts.at(-1) ?? "";
  const match = filename.match(/^agent-([A-Za-z0-9_-]+)\.jsonl$/);
  // Any depth of grouping directory between `subagents` and the transcript counts as a child:
  // alongside `<session>/subagents/agent-*.jsonl`, Claude Code nests workflow agents at
  // `<session>/subagents/workflows/wf_<id>/agent-*.jsonl`. Requiring exactly one level left
  // those files classified as `unknown`, which is not `child` - so they missed the linked-child
  // inactivity window, never collapsed into their parent card, and stayed on screen as
  // standalone running tasks long after the agent had finished.
  if (subagentsIndex < parts.length - 1 && subagentsIndex > 0 && match) {
    return { kind: "child", parentSessionId: parts[subagentsIndex - 1], childAgentId: match[1] };
  }
  return { kind: "unknown" };
}

/**
 * Scan order: parent transcripts, then child transcripts, then workflow journals.
 * Parents must precede the children that attach to them, and a journal can only close a child
 * whose transcript has already been read into state - so it has to come last.
 */
function scopeRank(projectsDir: string, file: string): number {
  if (basename(file) === WORKFLOW_JOURNAL_NAME) return 2;
  return scopeForFile(projectsDir, file).kind === "child" ? 1 : 0;
}

function scopeForFile(projectsDir: string, file: string): ClaudeFileScope {
  return claudeScopeForRelativePath(relative(projectsDir, file));
}

function workspaceLabelForCwd(cwd: string): string | undefined {
  const normalized = cwd.replace(/[\\/]+$/, "").replace(/\\/g, "/");
  const label = normalized.split("/").at(-1)?.trim();
  return label && label !== "." ? label.slice(0, 80) : undefined;
}

/**
 * Claude Code marks every record of a subagent transcript with `isSidechain: true` and its own
 * `agentId`, while `sessionId` stays the parent session's. The path layout stays the primary
 * source because it names the exact parent directory; this record-level marker is the host's
 * own, so a transcript that lands anywhere else still attaches to its exact parent instead of
 * being read as a second root task.
 */
function childScopeFromSidechainMarker(record: Record<string, unknown>): ClaudeFileScope | null {
  if (record.isSidechain !== true) return null;
  const childAgentId = firstString(record.agentId);
  const parentSessionId = firstString(record.sessionId, record.session_id);
  if (!childAgentId || !parentSessionId) return null;
  return { kind: "child", parentSessionId, childAgentId };
}

function metaForRecord(record: Record<string, unknown>, previous: ClaudeMeta | null, pathScope: ClaudeFileScope): ClaudeMeta | null {
  // An exact path-derived child keeps its lineage; everything else defers to the host marker.
  const scope = pathScope.kind === "child" ? pathScope : childScopeFromSidechainMarker(record) ?? pathScope;
  if (!isClaudeVsCodeRecord(record) && scope.kind !== "child") return previous;
  const message = recordObject(record.message);
  const rawSessionId = firstString(record.sessionId, record.session_id, message?.sessionId, message?.session_id, previous?.sessionId);
  const parentThreadId = scope.kind === "child" ? scope.parentSessionId : undefined;
  const sessionId = scope.kind === "child" ? `${parentThreadId}:subagent:${scope.childAgentId}` : rawSessionId;
  if (!sessionId) return previous;
  const promptId = firstString(record.promptId, record.prompt_id, message?.promptId, message?.prompt_id);
  const cwd = firstString(record.cwd, message?.cwd, previous?.workspaceLabel);
  const workspaceLabel = workspaceLabelForCwd(cwd) ?? previous?.workspaceLabel;
  const workspaceId = firstString(record.workspaceId, record.workspace_id, message?.workspaceId, message?.workspace_id, previous?.workspaceId) || undefined;
  const endpointId = firstString(record.endpointId, record.endpoint_id, message?.endpointId, message?.endpoint_id, previous?.endpointId)
    || `vscode:claude:${createHash("sha256").update(workspaceId ?? workspaceLabel ?? "default").digest("hex").slice(0, 20)}`;
  const hostId = firstString(record.hostId, record.host_id, message?.hostId, message?.host_id, previous?.hostId) || process.env.COMPUTERNAME || process.env.HOSTNAME || "local";
  // `promptId` is present in current Claude VS Code records. Older records
  // may omit it, but user records still carry a per-turn uuid/timestamp. Do
  // not reuse the previous task id across a new user prompt: doing so merges a
  // stopped turn with the next turn and makes processing reappear after stop.
  const promptBoundary = isClaudeUserPromptRecord(record);
  const taskId = promptId
    || (promptBoundary ? firstString(record.uuid, record.id, record.messageId, message?.id, record.timestamp) : "")
    || previous?.taskId
    || sessionId;
  return {
    sessionId,
    taskId,
    taskScope: scope.kind === "child" ? "child" : scope.kind === "unknown" ? "unknown" : "root",
    parentThreadId,
    workspaceLabel,
    workspaceId,
    endpointId,
    hostId,
    displayName: "Claude VS Code",
  };
}

function eventTimestamp(record: Record<string, unknown>): string {
  const raw = firstString(record.timestamp, record.createdAt, record.created_at);
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date().toISOString();
}

function eventId(meta: ClaudeMeta, marker: string, lifecycle: AgentExternalLifecycle): string {
  return createHash("sha256").update(`claude-vscode:${meta.sessionId}:${meta.taskId}:${lifecycle}:${marker}`).digest("hex").slice(0, 48);
}

/**
 * Whether a record opens a new turn. Exported because this decision silently closes the
 * previous turn and any running task under it, so it is worth testing directly.
 */
export function isClaudeUserPromptRecord(record: Record<string, unknown>): boolean {
  if (firstString(record.type).toLowerCase() !== "user") return false;
  // Claude Code preserves compacted context as a user record, but marks it as
  // synthetic context rather than a new user turn.
  if (isClaudeCompactSummaryRecord(record)) return false;
  // Harness-injected content is written as a `user` record too, but it is not a turn boundary.
  // A subagent transcript carries one immediately after its prompt (same promptId, isMeta
  // true), so treating it as a prompt closed the turn that had only just opened and the child
  // was reported stopped within milliseconds of starting.
  if (record.isMeta === true) return false;
  const message = recordObject(record.message);
  const content = Array.isArray(message?.content) ? message.content : [];
  const blocks = content.map(recordObject).filter((block): block is Record<string, unknown> => Boolean(block));
  // Tool results are also stored as `user` records. They belong to the
  // current turn and must not close it or create another processing task.
  if (blocks.some((block) => firstString(block.type).toLowerCase() === "tool_result")) return false;
  return true;
}

function activityForTool(name: string): AgentTaskActivity {
  const normalized = name.toLowerCase();
  if (/(?:shell|bash|powershell|terminal|command|exec|run)/.test(normalized)) return "command";
  if (/(?:edit|write|patch|replace|notebook)/.test(normalized)) return "editing";
  if (/(?:web|search|browser|fetch|http|network)/.test(normalized)) return "network";
  return "tool";
}

/**
 * Maps one transcript record to a lifecycle event, or to nothing when the record carries no
 * lifecycle meaning. Exported so the record-shape decisions below are testable directly: the
 * watcher's whole contract with the observer is this mapping, and it was previously only
 * reachable by writing real transcript files.
 */
export function eventForRecord(record: Record<string, unknown>, meta: ClaudeMeta): AgentExternalEvent | null {
  if (isClaudeCompactSummaryRecord(record)) return null;
  const type = firstString(record.type).toLowerCase();
  const subtype = firstString(record.subtype, record.event, record.hook_event_name).toLowerCase();
  const message = recordObject(record.message);
  const content = Array.isArray(message?.content) ? message.content : [];
  const blocks = content.map(recordObject).filter((block): block is Record<string, unknown> => Boolean(block));
  const toolBlock = blocks.find((block) => firstString(block.type).toLowerCase() === "tool_use");
  const hasToolResult = blocks.some((block) => firstString(block.type).toLowerCase() === "tool_result");
  const hasThinking = blocks.some((block) => firstString(block.type).toLowerCase() === "thinking");
  const hasText = blocks.some((block) => firstString(block.type).toLowerCase() === "text");
  const stopReason = firstString(record.stop_reason, message?.stop_reason).toLowerCase();
  const toolDenialKind = firstString(record.toolDenialKind, record.tool_denial_kind).toLowerCase();
  const error = recordObject(record.error);
  const errorSignal = [
    firstString(record.errorCode, record.error_code, error?.code),
    firstString(error?.message, error?.formatted),
  ].filter(Boolean).join(" ").toLowerCase();
  const stopSignal = [stopReason, subtype, toolDenialKind]
    .filter(Boolean)
    .join(" ");
  const stoppedByUser = /(?:user-rejected|user_rejected|cancel|cancell|abort|interrupt|stop|terminate|killed)/.test(stopSignal);
  // A `system/api_error` record is only terminal when the host has stopped retrying it. Claude
  // Code writes one per failed attempt while it backs off, carrying retryInMs/retryAttempt/
  // maxRetries and source `request_retry`. Those transient failures (an ECONNRESET reaches here
  // with a retry still pending) were mapped to a terminal stop, which the observer treats as a
  // hard boundary - so every later event for the still-running session was dropped. A pending
  // retry yields no lifecycle at all rather than a fabricated one, leaving the task's real
  // state to be decided by the records that follow.
  const retryAttempt = Number(record.retryAttempt);
  const maxRetries = Number(record.maxRetries);
  const retryInMs = Number(record.retryInMs);
  const retryPending = (Number.isFinite(retryInMs) && retryInMs > 0)
    || (Number.isFinite(retryAttempt) && Number.isFinite(maxRetries) && retryAttempt < maxRetries);
  const apiError = type === "system" && subtype === "api_error" && !retryPending;
  // VS Code Claude records a user pressing Stop as an API connection reset in
  // some versions. Treat that reset as a stop, while keeping other API errors
  // as real failures.
  const apiErrorWasStopped = /(?:cancel|cancell|abort|interrupt|stop|terminate|killed|econnreset|connection\s+reset|request\s+cancel)/.test(errorSignal);
  const finalText = type === "assistant"
    && hasText
    && !toolBlock
    && !hasToolResult
    && !hasThinking
    && ["end_turn", "stop_sequence", "stop", "complete", "completed"].includes(stopReason);
  const toolName = firstString(toolBlock?.name);
  // A subagent's last act is handing its report back to the parent, and the host writes that
  // call into the child transcript. It is the child's terminal record: the only record after it
  // is that call's tool result, which maps to a non-terminal "running" lifecycle. Without this
  // the child never closed, so once its parent card went terminal the finished subagent stayed
  // on screen as its own running task until the child silence window elapsed.
  const handback = meta.taskScope === "child" && Boolean(toolBlock) && toolName.toLowerCase() === SUBAGENT_HANDBACK_TOOL_NAME;
  let lifecycle: AgentExternalLifecycle | null = null;
  let activity: AgentTaskActivity | undefined;
  if (stoppedByUser) {
    lifecycle = /(?:cancel|cancell)/.test(stopSignal) ? "cancelled" : "stopped";
  } else if (apiError) {
    lifecycle = apiErrorWasStopped ? "stopped" : "failed";
  } else if (handback) {
    lifecycle = "completed";
  } else if (type === "result" || type === "completion" || finalText || (type === "system" && /(?:stop|end|complete|done|success|finish)/.test(subtype))) {
    lifecycle = "completed";
  } else if (toolBlock) {
    lifecycle = "running";
    activity = activityForTool(toolName);
  } else if (hasToolResult) {
    lifecycle = "running";
    activity = "tool";
  } else if (type === "user") {
    lifecycle = "starting";
    activity = "starting";
  } else if (hasThinking) {
    lifecycle = "planning";
    activity = "thinking";
  } else if (hasText || type === "progress" || type === "tool_result") {
    lifecycle = "running";
    activity = type === "progress" ? "tool" : "response-ready";
  }
  if (!lifecycle) return null;
  const marker = firstString(record.uuid, record.id, record.messageId, message?.id, record.timestamp) || `${type}:${lifecycle}`;
  const detail = lifecycle === "completed"
    ? handback ? "Claude · 子代理已交回结果" : "Claude · VS Code 任务已完成"
    : lifecycle === "failed"
      ? "Claude · VS Code 任务失败"
    : lifecycle === "cancelled"
      ? "Claude · VS Code 任务已取消"
      : lifecycle === "stopped"
        ? "Claude · VS Code 任务已停止"
    : activity === "editing"
      ? "Claude · VS Code 正在编辑文件"
      : activity === "command"
        ? "Claude · VS Code 正在执行命令"
        : activity === "tool" || activity === "network"
          ? "Claude · VS Code 正在调用工具"
          : lifecycle === "planning"
            ? "Claude · VS Code 正在分析与规划"
            : "Claude · VS Code 正在处理任务";
  return {
    source: "claude-hook",
    surface: "vscode",
    lifecycle,
    eventId: eventId(meta, marker, lifecycle),
    endpointId: meta.endpointId,
    hostId: meta.hostId,
    workspaceId: meta.workspaceId,
    workspaceLabel: meta.workspaceLabel,
    sessionId: meta.sessionId,
    parentThreadId: meta.parentThreadId,
    isSubagent: meta.taskScope === "child" ? true : meta.taskScope === "root" ? false : undefined,
    taskScope: meta.taskScope,
    taskId: meta.taskId,
    agentId: "claude-vscode",
    displayName: meta.displayName,
    activity,
    detail,
    occurredAt: eventTimestamp(record),
  };
}

export class ClaudeRolloutWatcher {
  private readonly projectsDir: string;
  private readonly scanIntervalMs: number;
  private readonly files = new Map<string, TrackedFile>();
  private readonly seenEvents = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private watcher: FSWatcher | null = null;
  private running = false;
  private scanInFlight = false;
  private scanAgain = false;
  private initialScan = true;
  private startedAtMs = 0;

  constructor(private readonly options: ClaudeRolloutWatcherOptions) {
    this.projectsDir = resolve(options.projectsDir ?? join(homedir(), ".claude", "projects"));
    this.scanIntervalMs = Math.max(500, options.scanIntervalMs ?? DEFAULT_SCAN_INTERVAL_MS);
  }

  get directory(): string {
    return this.projectsDir;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.initialScan = true;
    this.startedAtMs = Date.now();
    console.info(`[ClaudeRolloutWatcher] watching ${this.projectsDir}`);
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
      this.watcher = watch(this.projectsDir, { recursive: true }, () => void this.scan());
      this.watcher.on("error", () => {
        this.watcher?.close();
        this.watcher = null;
      });
    } catch {
      // The interval scan remains active when the directory is not created yet.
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
      const files = await this.findFiles();
      const activeFiles = new Set(files);
      for (const file of this.files.keys()) if (!activeFiles.has(file)) this.files.delete(file);
      // Process parent transcripts before child ones. A child event can only attach to a parent
      // task that already exists, so emitting children first left every early subagent as an
      // orphan card shown on its own - which is exactly what a restart produced, since the
      // initial scan reads every transcript at once.
      const ordered = [...files].sort((a, b) => scopeRank(this.projectsDir, a) - scopeRank(this.projectsDir, b));
      for (const file of ordered) await this.processFile(file);
      // The initial records restore turn and child identity. File recency
      // alone cannot establish that an open-looking turn is still running.
      this.initialScan = false;
    } finally {
      this.scanInFlight = false;
      if (this.scanAgain) {
        this.scanAgain = false;
        void this.scan();
      }
    }
  }

  private async findFiles(): Promise<string[]> {
    try {
      const entries = await fs.readdir(this.projectsDir, { recursive: true, withFileTypes: true });
      return entries
        .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
        .map((entry) => join(entry.parentPath ?? entry.path, entry.name))
        .filter((file) => {
          const rel = relative(this.projectsDir, resolve(file));
          return rel && !rel.startsWith("..") && !resolve(file).includes("\0");
        });
    } catch {
      return [];
    }
  }

  private async processFile(file: string): Promise<void> {
    let stat;
    try { stat = await fs.stat(file); } catch { return; }
    if (!stat.isFile()) return;
    if (basename(file) === WORKFLOW_JOURNAL_NAME) {
      await this.processWorkflowJournal(file, stat.size, !this.initialScan);
      return;
    }
    let state = this.files.get(file);
    if (!state) {
      state = { offset: 0, pending: "", meta: null, active: null, scope: scopeForFile(this.projectsDir, file) };
      this.files.set(file, state);
      if (this.initialScan && stat.size > 0) {
        const start = Math.max(0, stat.size - MAX_HISTORY_BYTES);
        await this.readRange(file, state, start, stat.size, false);
        state.offset = stat.size;
      } else if (stat.birthtimeMs >= this.startedAtMs) {
        await this.readRange(file, state, 0, stat.size, true, this.startedAtMs);
      } else {
        state.offset = stat.size;
      }
      return;
    }
    if (stat.size < state.offset) {
      state.offset = 0;
      state.pending = "";
    }
    if (stat.size > state.offset) await this.readRange(file, state, state.offset, stat.size, true);
  }

  /**
   * Reads a workflow journal for its `result` records and closes the matching child.
   *
   * This is the only terminal evidence a workflow child ever has: its transcript simply stops
   * being appended to, so without the journal the watcher could only wait out a silence timer.
   * The journal is written by the host itself and names the child by the same agent id that
   * forms its transcript file name, so the link is exact rather than inferred.
   */
  private async processWorkflowJournal(file: string, size: number, emit: boolean): Promise<void> {
    const state = this.files.get(file);
    const start = state?.offset ?? 0;
    if (state && size < state.offset) state.offset = 0;
    const from = state ? state.offset : 0;
    if (size <= from) { if (!state) this.files.set(file, { offset: size, pending: "", meta: null, active: null, scope: { kind: "unknown" } }); return; }
    let text = "";
    try {
      const stream = createReadStream(file, { start: from, end: Math.max(from, size - 1), encoding: "utf8" });
      for await (const chunk of stream) text += String(chunk);
    } catch {
      return;
    }
    const next = { offset: size, pending: "", meta: null, active: null, scope: { kind: "unknown" as const } };
    if (state) state.offset = size; else this.files.set(file, next);
    const dir = dirname(file);
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let record: Record<string, unknown> | null = null;
      try { record = recordObject(JSON.parse(line)); } catch { continue; }
      if (!record || firstString(record.type).toLowerCase() !== "result") continue;
      const agentId = firstString(record.agentId);
      if (!agentId) continue;
      const childFile = this.trackedChildFile(dir, agentId);
      if (childFile) this.closeChild(childFile, agentId, "workflow-journal", emit);
    }
  }

  /**
   * The tracked-file key for a journal-declared child. Matched on the file name inside the
   * journal's own directory rather than by rebuilding the path: the directory listing and a
   * joined path can differ in case or separator form on Windows, and a missed lookup would
   * silently leave the child open.
   */
  private trackedChildFile(workflowDir: string, agentId: string): string | undefined {
    const wanted = `agent-${agentId}.jsonl`;
    const direct = join(workflowDir, wanted);
    if (this.files.has(direct)) return direct;
    for (const key of this.files.keys()) {
      if (basename(key) !== wanted) continue;
      if (dirname(key).toLowerCase() === workflowDir.toLowerCase()) return key;
    }
    return undefined;
  }

  /**
   * The tracked child of one parent session, matched on the exact parent session and the agent
   * id the host named. Any grouping directory below `subagents/` is allowed, so plain and
   * workflow children resolve alike.
   */
  private trackedChildForParent(parentSessionId: string, agentId: string): string | undefined {
    const wanted = `agent-${agentId}.jsonl`.toLowerCase();
    for (const [key, state] of this.files) {
      if (state.scope.kind !== "child") continue;
      if (state.scope.parentSessionId !== parentSessionId) continue;
      if (basename(key).toLowerCase() !== wanted) continue;
      return key;
    }
    return undefined;
  }

  /**
   * Reads the parent side of a subagent's life. A root transcript records the tool call that
   * started a subagent and, once that child hands back, the call's result - which names the
   * child by the agent id that forms its file name. That is the host's own completion record
   * for the child, and it is exact: only a result belonging to a subagent call is read, so a
   * transcript that merely quotes an agent id cannot close anything.
   *
   * This is the live case; a startup scan reads the parent before the child files are tracked,
   * so it can legitimately find nothing there. The child's own hand-back record covers that.
   */
  private noteParentSubagentLifecycle(state: TrackedFile, record: Record<string, unknown>, emit: boolean): void {
    if (state.scope.kind === "child" || state.meta?.taskScope !== "root") return;
    const parentSessionId = state.meta.sessionId;
    for (const block of recordBlocks(record)) {
      const blockType = firstString(block.type).toLowerCase();
      if (blockType === "tool_use") {
        if (firstString(block.name).toLowerCase() !== PARENT_SUBAGENT_TOOL_NAME) continue;
        const callId = firstString(block.id);
        if (callId) (state.pendingSubagentCalls ??= new Set()).add(callId);
        continue;
      }
      if (blockType !== "tool_result") continue;
      const callId = firstString(block.tool_use_id, block.toolUseId);
      if (!callId || !state.pendingSubagentCalls?.delete(callId)) continue;
      const agentId = subagentIdFromHandbackResult(toolResultText(block));
      if (!agentId) continue;
      const childFile = this.trackedChildForParent(parentSessionId, agentId);
      if (childFile) this.closeChild(childFile, agentId, "parent-result", emit);
    }
  }

  /** Emits the terminal event for a child the host reports as finished, once. */
  private closeChild(childFile: string, agentId: string, evidence: "workflow-journal" | "parent-result", emit: boolean): void {
    const state = this.files.get(childFile);
    const active = state?.active;
    if (!state || !state.meta || !active) return;
    const meta = state.meta;
    state.active = null;
    state.activeObserved = false;
    const marker = `${evidence}:${agentId}`;
    const completed: AgentExternalEvent = {
      ...active,
      lifecycle: "completed",
      activity: undefined,
      terminalReason: "unknown",
      detail: evidence === "workflow-journal" ? "Claude · 工作流子代理已完成" : "Claude · 子代理已完成",
      eventId: eventId({ ...meta, taskId: active.taskId ?? meta.taskId }, marker, "completed"),
      occurredAt: new Date().toISOString(),
    };
    const key = `${completed.sessionId}:${completed.taskId}:${completed.lifecycle}:${completed.eventId}`;
    if (this.seenEvents.has(key)) return;
    this.seenEvents.add(key);
    // A startup scan reads existing journals to restore child state, not to
    // replay every old completion as a fresh Bot/task event.
    if (!emit) return;
    console.info(`[ClaudeRolloutWatcher] completed activity=${evidence}`);
    this.options.onEvent(completed);
  }

  private async readRange(file: string, state: TrackedFile, start: number, end: number, emit: boolean, liveSinceMs?: number): Promise<void> {
    try {
      const stream = createReadStream(file, { start, end: Math.max(start, end - 1), encoding: "utf8" });
      let text = "";
      for await (const chunk of stream) text += String(chunk);
      state.offset = end;
      const lines = `${state.pending}${text}`.split(/\r?\n/);
      state.pending = lines.pop() ?? "";
      for (const line of lines) this.handleLine(state, line, emit, liveSinceMs);
    } catch {
      // Claude may be appending while the file is read; the next scan retries.
    }
  }

  private handleLine(state: TrackedFile, line: string, emit: boolean, liveSinceMs?: number): void {
    if (!line.trim()) return;
    let raw: unknown;
    try { raw = JSON.parse(line); } catch { return; }
    const record = recordObject(raw);
    if (!record) return;
    if (liveSinceMs !== undefined && liveSinceMs > 0) {
      emit &&= Date.parse(firstString(record.timestamp, record.createdAt, record.created_at)) >= liveSinceMs;
    }
    // Do not let an injected summary replace the tracked turn metadata, stop
    // its active event, or become the new active event itself.
    if (isClaudeCompactSummaryRecord(record)) return;
    // Claude's terminal `result` record commonly omits entrypoint. Once this
    // file has been positively identified as a VS Code Claude session, keep
    // consuming lifecycle records from the same transcript.
    if (!isClaudeVsCodeRecord(record) && !state.meta) return;
    const previousMeta = state.meta;
    const previousActive = state.active;
    const nextMeta = metaForRecord(record, previousMeta, state.scope);
    if (!nextMeta) return;
    const promptBoundary = isClaudeUserPromptRecord(record);

    // Claude's JSONL transcript does not always contain an explicit stop
    // record. A new user prompt is nevertheless an unambiguous turn boundary:
    // close the old turn before exposing the new one, otherwise both remain
    // visible as processing tasks.
    if (emit && previousActive && state.activeObserved && promptBoundary) {
      const stoppedEvent: AgentExternalEvent = {
        ...previousActive,
        lifecycle: "stopped",
        eventId: eventId({ ...nextMeta, taskId: previousActive.taskId ?? nextMeta.taskId }, `turn_replaced:${nextMeta.taskId}`, "stopped"),
        activity: undefined,
        detail: "Claude · VS Code 任务已停止",
        occurredAt: eventTimestamp(record),
      };
      console.info(`[ClaudeRolloutWatcher] ${stoppedEvent.lifecycle} activity=unknown`);
      this.options.onEvent(stoppedEvent);
    }
    if (promptBoundary) {
      state.active = null;
      state.activeObserved = false;
    }
    state.meta = nextMeta;
    // Runs even while history is read without emitting: a parent turn's subagent call must be
    // known before its result is seen, whether that happens live or during the startup scan.
    this.noteParentSubagentLifecycle(state, record, emit);
    // A child's hand-back call and the tool result it returns are that child's last two
    // records. Reading the result as ordinary activity would reopen the child the hand-back had
    // just closed - including on a restart, where the startup scan re-adopts a recently written
    // transcript and showed a finished subagent as running again.
    const handbackCallId = toolUseCallId(record, SUBAGENT_HANDBACK_TOOL_NAME);
    if (handbackCallId) {
      state.handbackCallId = handbackCallId;
    } else if (state.handbackCallId && toolResultCallId(record) === state.handbackCallId) {
      state.handbackCallId = undefined;
      return;
    }
    const event = eventForRecord(record, state.meta);
    if (!event) return;
    const key = `${event.sessionId}:${event.taskId}:${event.lifecycle}:${event.eventId}`;
    if (this.seenEvents.has(key)) return;
    this.seenEvents.add(key);
    if (this.seenEvents.size > MAX_TRACKED_EVENTS) {
      const oldest = this.seenEvents.values().next().value;
      if (oldest) this.seenEvents.delete(oldest);
    }
    if (event.lifecycle === "completed" || event.lifecycle === "failed" || event.lifecycle === "cancelled" || event.lifecycle === "stopped") {
      state.active = null;
      state.activeObserved = false;
    } else {
      state.active = event;
      state.activeObserved = emit;
    }
    if (emit) {
      console.info(`[ClaudeRolloutWatcher] ${event.lifecycle} activity=${event.activity ?? "unknown"}`);
      this.options.onEvent(event);
    }
  }
}
