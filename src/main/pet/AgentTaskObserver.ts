import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AgentConfig } from "../../agents/types";
import type { PetSettings } from "../../settings/types";
import type { BotChannelEvent, ChannelAgentStatus } from "../channels/types";
import type { WeChatEvent } from "../wechat/events";
import { agentTaskIdentityKey } from "../agents/orchestrationTypes";
import type { AgentEndpoint } from "../agents/orchestrationTypes";
import { agentTaskRoleForSource, isAgentTaskDockCardCandidate, isAgentTaskTerminalReason, normalizeAgentBotTaskOrigin, resolveAgentTaskScope, shouldSuperviseBotAgent, terminalReasonForLifecycle } from "./perceptionTypes";
import { workspaceLabelFromPath } from "./taskNotificationFormatter";
import type {
  AgentBotTaskOrigin,
  AgentChildTaskProgress,
  AgentExternalEvent,
  AgentExternalLifecycle,
  AgentTaskActivity,
  AgentTaskCompletion,
  AgentTaskConfidence,
  AgentTaskObservation,
  AgentTaskRole,
  AgentTaskMatchState,
  AgentTaskSnapshot,
  AgentTaskSource,
  AgentTaskState,
  AgentTaskSurface,
} from "./perceptionTypes";

const execFileAsync = promisify(execFile);
const POLL_INTERVAL_MS = 8_000;
const FAILURE_BACKOFF_MS = 20_000;
const TERMINAL_TASK_TTL_MS = 60_000;
const EXTERNAL_TASK_INACTIVITY_TTL_MS = 30 * 60 * 1_000;
const EXTERNAL_CHILD_TASK_INACTIVITY_TTL_MS = 5 * 60 * 1_000;
/**
 * A root task that stops receiving lifecycle events is demoted out of the tray after this
 * long. Only a linked child used to be demoted, so a root task whose session ended without a
 * terminal record stayed an active card until the 30-minute deletion above - the tray showed
 * a finished session as still running. Demotion is not deletion: the record survives for a
 * late terminal event, and any new event rebuilds the observation without the stale flag.
 */
const EXTERNAL_ROOT_TASK_STALE_MS = 10 * 60 * 1_000;
/** A quiet Claude VS Code root remains visible as unknown for at most one day after source evidence. */
const CLAUDE_AWAITING_UPDATE_MAX_AGE_MS = 24 * 60 * 60 * 1_000;
/** Bound retained unknown Claude roots even if a host produces many concurrent sessions. */
const MAX_CLAUDE_AWAITING_UPDATE_ROOTS = 128;
/** A Bot conversation whose channel stopped reporting is not evidence of an active task. */
const INTERNAL_TASK_STALE_MS = 10 * 60 * 1_000;
const EXTERNAL_STARTING_STALE_MS = 2 * 60 * 1_000;
const COMPLETION_DEDUPE_TTL_MS = 60_000;
const MAX_RECENT_COMPLETIONS = 8;
const MAX_TERMINAL_EXTERNAL_TOMBSTONES = 4_096;
const MAX_CHILD_TASK_DESCENDANTS = 4_096;
const MAX_PROCESS_OUTPUT = 256 * 1024;
const MAX_LIFECYCLE_DIAGNOSTIC_RECORDS = 512;
/** Ignore terminal rollout records older than this when no active row exists. */
const MAX_HISTORICAL_TERMINAL_AGE_MS = 10 * 60_000;

const LIFECYCLE_DIAGNOSTIC_ENUMS = {
  phase: ["event", "completion", "pending"] as const,
  surface: ["desktop", "vscode", "cli", "gateway", "service", "internal"] as const,
  lifecycle: ["accepted", "starting", "planning", "progress", "running", "waiting", "completed", "failed", "cancelled", "canceled", "stopped", "aborted", "timeout", "terminated", "needs-input", "interrupted"] as const,
  state: ["needs-input", "blocked", "running", "ready", "unknown", "idle"] as const,
  reason: ["host-failure", "timeout", "cancelled", "interrupted", "related-child-failure", "unknown"] as const,
  scope: ["root", "child", "unknown"] as const,
  match: ["new", "active", "terminal", "completion"] as const,
  parentLinkGate: [
    "not-child", "missing-parent-reference", "parent-thread-unobserved", "agent-or-surface-mismatch",
    "self-reference", "invalid-event-time", "parent-not-active-or-terminal-time", "root-turn-mismatch",
    "no-unique-time-match", "ambiguous-parent", "linked-retained", "linked-exact-turn",
    "linked-exact-turn-time-skew", "linked-thread-time",
  ] as const,
} as const;

type LifecycleDiagnosticEnumKey = keyof typeof LIFECYCLE_DIAGNOSTIC_ENUMS;

function lifecycleDiagnosticEnum<K extends LifecycleDiagnosticEnumKey>(key: K, value: unknown): (typeof LIFECYCLE_DIAGNOSTIC_ENUMS)[K][number] | "other" {
  const allowed = LIFECYCLE_DIAGNOSTIC_ENUMS[key] as readonly string[];
  return typeof value === "string" && allowed.includes(value)
    ? value as (typeof LIFECYCLE_DIAGNOSTIC_ENUMS)[K][number]
    : "other";
}

function lifecycleDiagnosticCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(99, Math.floor(value)));
}

interface ProcessRecord {
  pid: number;
  name: string;
  commandLine: string;
}

interface ProcessAgentMatch {
  agentId: string;
  displayName: string;
  surface: AgentTaskSurface;
  detail: string;
}

interface InternalTask extends AgentTaskObservation {
  terminalAt: number | null;
  hostEventId?: string;
  hostSessionId?: string;
  hostRequestId?: string;
  hostExecutionId?: string;
  hostExecutionStartedAt?: string;
  lastEventReceivedAt?: number;
  hostRootTurnId?: string;
  hostTaskId?: string;
  hostTurnId?: string;
  parentThreadId?: string;
  parentTaskId?: string;
  activityStale?: boolean;
}

function isClaudeVscodeRootTask(task: Pick<AgentTaskObservation, "source" | "agentId" | "surface" | "taskScope" | "isSubagent">): boolean {
  return task.source === "claude-hook"
    && task.agentId.replace(/^external:/, "").toLowerCase() === "claude-vscode"
    && task.surface === "vscode"
    && resolveAgentTaskScope(task) === "root"
    && task.isSubagent !== true;
}

function markAwaitingUpdate(task: InternalTask): void {
  task.state = "unknown";
  task.activityStale = true;
  task.observationStatus = "awaiting-update";
  // Keep observedAt/startedAt untouched: the renderer must show source evidence age,
  // not a synthetic heartbeat or a fresh local observation time.
}

export interface AgentTaskInternalCompletion extends AgentTaskCompletion {
  hostSessionId?: string;
  hostRequestId?: string;
  hostTaskId?: string;
  parentThreadId?: string;
  parentTaskId?: string;
}

interface LifecycleDiagnosticInput {
  phase: unknown;
  agentId?: string;
  surface?: unknown;
  lifecycle?: unknown;
  state?: unknown;
  terminalReason?: unknown;
  taskScope?: unknown;
  match?: unknown;
  eventId?: string;
  taskId?: string;
  sessionId?: string;
  taskReference?: string;
  requestId?: string;
  executionId?: string;
  rootTurnId?: string;
  parentThreadId?: string;
  parentTaskId?: string;
  parentMatched?: boolean;
  parentRetained?: boolean;
  parentLinkGate?: unknown;
  requestIdsComparable?: boolean;
  requestIdsConsistent?: boolean;
  executionIdsComparable?: boolean;
  executionIdsConsistent?: boolean;
  occurredAt?: string | null;
  counts?: AgentChildTaskProgress;
}

type CompletionListener = (completion: AgentTaskCompletion) => void;
type SnapshotListener = (snapshot: AgentTaskSnapshot) => void;

/** Project a main-process completion into the renderer-safe public DTO. */
export function projectAgentTaskCompletion(completion: AgentTaskInternalCompletion): AgentTaskCompletion {
  return {
    id: completion.id,
    taskId: completion.taskId,
    taskTitle: completion.taskTitle,
    endpointId: completion.endpointId,
    agentId: completion.agentId,
    displayName: completion.displayName,
    role: completion.role,
    botOrigin: normalizeAgentBotTaskOrigin(completion.botOrigin),
    surface: completion.surface,
    hostId: completion.hostId,
    workspaceId: completion.workspaceId,
    workspaceLabel: completion.workspaceLabel,
    isSubagent: completion.isSubagent,
    taskScope: completion.taskScope,
    childTaskProgress: completion.childTaskProgress ? { ...completion.childTaskProgress } : undefined,
    source: completion.source,
    terminalReason: completion.terminalReason,
    terminalState: completion.terminalState,
    success: completion.success,
    detail: completion.detail,
    startedAt: completion.startedAt,
    completedAt: completion.completedAt,
  };
}

function projectAgentTaskObservation(task: InternalTask): AgentTaskObservation {
  return {
    id: task.id,
    endpointId: task.endpointId,
    agentId: task.agentId,
    displayName: task.displayName,
    botOrigin: task.botOrigin,
    role: task.role,
    surface: task.surface,
    hostId: task.hostId,
    workspaceId: task.workspaceId,
    workspaceLabel: task.workspaceLabel,
    isSubagent: task.isSubagent,
    taskScope: task.taskScope,
    childTaskProgress: task.childTaskProgress ? { ...task.childTaskProgress } : undefined,
    terminalReason: task.terminalReason,
    terminalState: task.terminalState,
    observationStatus: task.observationStatus,
    state: task.state,
    confidence: task.confidence,
    matchState: task.matchState,
    source: task.source,
    activity: task.activity,
    detail: task.detail,
    taskTitle: task.taskTitle,
    startedAt: task.startedAt,
    pid: task.pid,
    observedAt: task.observedAt,
  };
}

function nowIso(): string {
  return new Date().toISOString();
}

function safeDetail(value: string): string {
  return value
    .replace(/[A-Za-z]:\\[^\s"'<>]+/g, "<local-path>")
    .replace(/\/(?:Users|home|private|var)\/[^\s"'<>]+/gi, "<local-path>")
    .replace(/\b(?:bearer|token|api[- ]?key|secret|password)\s*[:=]?\s*[^\s,;]+/gi, "$1: <redacted>")
    .replace(/\r?\n+/g, " ")
    .trim()
    .slice(0, 160);
}

function surfaceForConfig(config: AgentConfig): AgentTaskSurface {
  if (config.sourceApp === "claude-desktop") return "desktop";
  if (config.sourceApp === "claude-code" || config.sourceApp === "hermes" || config.provider) return "cli";
  return "internal";
}

function stateForChannelStatus(status: ChannelAgentStatus): AgentTaskState {
  if (status === "completed") return "ready";
  if (status === "failed") return "blocked";
  if (status === "waiting") return "needs-input";
  return "running";
}

function activityForChannelStatus(status: ChannelAgentStatus): AgentTaskActivity | undefined {
  if (status === "starting" || status === "thinking" || status === "tool" || status === "command" || status === "network" || status === "waiting" || status === "response-ready") return status;
  return undefined;
}

/** 外部生命周期 → 任务状态：completed 视为 ready，failed/stopped 视为 blocked（终态）。 */
function stateForExternalLifecycle(lifecycle: AgentExternalLifecycle): AgentTaskState {
  if (lifecycle === "completed") return "ready";
  if (lifecycle === "failed" || lifecycle === "stopped" || lifecycle === "cancelled" || lifecycle === "canceled" || lifecycle === "aborted" || lifecycle === "timeout" || lifecycle === "terminated") return "blocked";
  if (lifecycle === "waiting" || lifecycle === "needs-input") return "needs-input";
  return "running";
}

function isTerminalLifecycle(lifecycle: AgentExternalLifecycle): boolean {
  return lifecycle === "completed" || lifecycle === "failed" || lifecycle === "stopped" || lifecycle === "cancelled" || lifecycle === "canceled" || lifecycle === "aborted" || lifecycle === "timeout" || lifecycle === "terminated";
}

function confidenceForSource(source: AgentTaskSource): AgentTaskConfidence {
  if (source === "app-event" || source === "codex-app-server" || source === "codex-notify" || source === "claude-hook" || source === "manual-test" || source === "delegation" || source === "event-bridge" || source === "gateway") return "event";
  if (source === "process") return "process";
  return "registry";
}

/** 同一外部任务的多条生命周期更新按 Agent/宿主 + 任务>轮次>会话>事件ID 归并。 */
function externalTaskKey(event: AgentExternalEvent): string {
  const taskReference = externalTaskReference(event);
  const requestReference = event.requestId?.trim() ?? "";
  const executionId = event.executionId?.trim() ?? "";
  const executionReference = taskReference
    ? executionId ? `${taskReference}:${requestReference}:${executionId}` : `${taskReference}:${requestReference}`
    : requestReference
      ? executionId ? `${requestReference}:${executionId}` : requestReference
      : executionId || event.eventId;
  return agentTaskIdentityKey({
    agentId: event.agentId,
    surface: event.surface,
    hostId: event.hostId ?? event.endpointId,
    workspaceId: event.workspaceId,
    sessionId: event.sessionId,
    // Keep requestId in the execution reference. A follow-up may intentionally
    // reuse taskId while representing a new invocation.
    reference: executionReference,
  });
}

function externalTaskReference(value: {
  hostTaskId?: string;
  hostTurnId?: string;
  hostRequestId?: string;
  taskId?: string;
  turnId?: string;
  requestId?: string;
}): string {
  return value.hostTaskId?.trim()
    || value.hostTurnId?.trim()
    || value.hostRequestId?.trim()
    || value.taskId?.trim()
    || value.turnId?.trim()
    || value.requestId?.trim()
    || "";
}

/**
 * Codex notify and the rollout watcher can report the same turn through two
 * adapters. Optional host/workspace fields are not allowed to split that
 * turn into two completion notifications; populated conflicting identities
 * still remain separate so concurrent tasks cannot be merged accidentally.
 */
function isSameExternalTask(candidate: InternalTask, event: AgentExternalEvent): boolean {
  if (candidate.agentId !== event.agentId) return false;
  // A shared agent id (notably `codex`) is used by multiple host surfaces.
  // Surface is part of the task identity; otherwise a Desktop terminal event
  // can close or overwrite a VS Code task, and vice versa.
  if (candidate.surface !== event.surface) return false;
  // An explicit execution ID is stronger than a reused host task/turn ID.
  // Preserve cross-adapter matching when only one side has a generation, but
  // never let a verified new start inherit a terminal from an older run.
  const candidateExecutionId = candidate.hostExecutionId?.trim() ?? "";
  const eventExecutionId = event.executionId?.trim() ?? "";
  if (candidateExecutionId && eventExecutionId && candidateExecutionId !== eventExecutionId) return false;
  if (event.startsExecution && eventExecutionId && candidateExecutionId !== eventExecutionId
    && (candidate.state === "ready" || candidate.state === "blocked")) return false;
  if (!eventExecutionId && candidateExecutionId && candidate.hostExecutionStartedAt && event.occurredAt) {
    const generationStartedAt = Date.parse(candidate.hostExecutionStartedAt);
    const incomingOccurredAt = Date.parse(event.occurredAt);
    if (Number.isFinite(generationStartedAt) && Number.isFinite(incomingOccurredAt)
      && incomingOccurredAt < generationStartedAt) return false;
  }
  const candidateReference = externalTaskReference(candidate);
  const eventReference = externalTaskReference({
    hostTaskId: event.taskId,
    hostTurnId: event.turnId,
    hostRequestId: event.requestId,
  });
  if (!candidateReference || !eventReference || candidateReference !== eventReference) return false;
  // Same taskId can be reused for a follow-up. When both sides carry a
  // requestId, it is the execution boundary and must match exactly.
  if (candidate.hostRequestId && event.requestId && candidate.hostRequestId !== event.requestId) return false;
  if (candidate.hostSessionId && event.sessionId && candidate.hostSessionId !== event.sessionId) return false;
  if (candidate.hostId && event.hostId && candidate.hostId !== event.hostId) return false;
  if (candidate.workspaceId && event.workspaceId && candidate.workspaceId !== event.workspaceId) return false;
  return true;
}

function stableChildIdentity(task: InternalTask): string | undefined {
  const sessionId = task.hostSessionId?.trim();
  const reference = externalTaskReference(task);
  if (task.isSubagent !== true || !sessionId || !reference) return undefined;
  return JSON.stringify([task.agentId, task.surface, sessionId, reference]);
}

function activeChildTask(task: InternalTask): boolean {
  return task.isSubagent === true && task.terminalAt === null
    && (task.state === "running" || task.state === "needs-input");
}

/**
 * Collapse only duplicate active child observations with the same exact
 * agent/surface/session/task reference and no conflicting generation or host
 * metadata. Terminal observations are retained as lifecycle evidence.
 */
function deduplicateActiveLinkedChildren(
  tasks: InternalTask[],
  visibleParentIds?: ReadonlySet<string>,
): InternalTask[] {
  const groups = new Map<string, InternalTask[]>();
  for (const task of tasks) {
    const identity = stableChildIdentity(task);
    if (!identity) continue;
    const group = groups.get(identity) ?? [];
    group.push(task);
    groups.set(identity, group);
  }

  const duplicates = new Set<string>();
  for (const group of groups.values()) {
    const active = group.filter(activeChildTask);
    if (active.length < 2) continue;
    const agreesOnKnownContext = (field: "hostId" | "workspaceId"): boolean =>
      new Set(active.map((task) => task[field]?.trim()).filter((value): value is string => Boolean(value))).size <= 1;
    const requestIds = new Set(active.map((task) => task.hostRequestId?.trim() ?? ""));
    const executionIds = new Set(active.map((task) => task.hostExecutionId?.trim() ?? ""));
    if (requestIds.size !== 1
      || executionIds.size !== 1
      || !agreesOnKnownContext("hostId")
      || !agreesOnKnownContext("workspaceId")) continue;

    const linkedParentIds = new Set(active.map((task) => task.parentTaskId).filter((value): value is string => Boolean(value)));
    if (linkedParentIds.size !== 1) continue;
    const parentTaskId = [...linkedParentIds][0]!;
    if (visibleParentIds && !visibleParentIds.has(parentTaskId)) continue;
    const canonical = active.find((task) => task.parentTaskId === parentTaskId);
    if (!canonical) continue;
    for (const duplicate of active) {
      if (duplicate.id !== canonical.id) duplicates.add(duplicate.id);
    }
  }

  return tasks.filter((task) => !duplicates.has(task.id));
}

function taskTitleForExternalEvent(event: AgentExternalEvent, opaqueTaskId: string): string | null {
  return event.taskId || event.turnId ? `任务 ${opaqueTaskId.slice(0, 8)}` : null;
}

function processNameFromCommand(command: string): string {
  const normalized = command.trim().replace(/\\/g, "/");
  return normalized.split("/").at(-1)?.replace(/\.(?:cmd|bat|exe|ps1)$/i, "").toLowerCase() ?? "";
}

function classifyProcess(record: ProcessRecord, configs: AgentConfig[]): ProcessAgentMatch | null {
  const commandLine = `${record.name} ${record.commandLine}`.toLowerCase();
  const name = record.name.toLowerCase();
  const configMatch = configs.find((config) => {
    const configuredName = processNameFromCommand(config.command);
    if (!configuredName) return false;
    if (name === `${configuredName}.exe`) return true;
    const escapedName = configuredName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const tokenPattern = new RegExp(`(?:^|[\\s"'\\\\/])${escapedName}(?:\\.cmd|\\.exe)?(?:$|[\\s"'/\\-])`);
    return tokenPattern.test(commandLine);
  });
  if (configMatch) {
    return {
      agentId: configMatch.id,
      displayName: configMatch.displayName,
      surface: surfaceForConfig(configMatch),
      detail: `${configMatch.displayName} 进程已发现，但当前宿主没有公开任务事件；任务完成不可观测`,
    };
  }

  const vscodeAgent = /openai\.codex|codex[_-]?vscode|github\.copilot|claude[-_]?dev|continue[-_]dev/.test(commandLine);
  if ((name === "code.exe" || name === "code-insiders.exe") && vscodeAgent) {
    if (/openai\.codex|codex[_-]?vscode/.test(commandLine)) {
      return { agentId: "external:vscode-codex", displayName: "Codex · VS Code", surface: "vscode", detail: "已发现 VS Code Codex 宿主，但扩展任务事件未接入；任务完成不可观测" };
    }
    if (/github\.copilot/.test(commandLine)) {
      return { agentId: "external:vscode-copilot", displayName: "Copilot · VS Code", surface: "vscode", detail: "已发现 VS Code Copilot 宿主，但扩展任务事件未接入；任务完成不可观测" };
    }
    return { agentId: "external:vscode-agent", displayName: "Agent · VS Code", surface: "vscode", detail: "已发现 VS Code Agent 宿主，但扩展任务事件未接入；任务完成不可观测" };
  }

  if (name === "chatgpt.exe" || /codex[-_ ]?desktop/.test(commandLine)) {
    return { agentId: "external:codex-desktop", displayName: "Codex Desktop", surface: "desktop", detail: "已发现 Codex Desktop 进程，但桌面端任务事件未公开；任务完成不可观测" };
  }
  if (/\bcodex(?:\.cmd|\.exe)?\b/.test(commandLine) && /\b(?:exec|run)\b/.test(commandLine)) {
    return { agentId: "external:codex-cli", displayName: "Codex CLI", surface: "cli", detail: "已发现 Codex CLI 任务进程，但当前任务流未接入；任务完成不可观测" };
  }
  if (/\bclaude(?:\.cmd|\.exe)?\b/.test(commandLine)) {
    return { agentId: "external:claude-code", displayName: "Claude Code", surface: "cli", detail: "已发现 Claude Code 进程，但当前任务流未接入；任务完成不可观测" };
  }
  if (/\b(?:hermes|opencode|openclaw)(?:\.cmd|\.exe)?\b/.test(commandLine)) {
    const nameMatch = commandLine.match(/\b(hermes|opencode|openclaw)\b/);
    const displayName = nameMatch?.[1] === "hermes" ? "Hermes Agent" : nameMatch?.[1] === "opencode" ? "OpenCode" : "OpenClaw";
    return { agentId: `external:${nameMatch?.[1] ?? "agent"}`, displayName, surface: "cli", detail: `已发现 ${displayName} 进程，但当前任务流未接入；任务完成不可观测` };
  }
  return null;
}

async function readProcessRecords(): Promise<ProcessRecord[]> {
  if (process.platform === "win32") {
    const script = [
      "$ErrorActionPreference='SilentlyContinue'",
      "$names=@('codex.exe','chatgpt.exe','Code.exe','code-insiders.exe','claude.exe','hermes.exe','opencode.exe','openclaw.exe')",
      "Get-CimInstance Win32_Process | Where-Object { $names -contains $_.Name -or $_.CommandLine -match 'openai\\.codex|codex[_-]?vscode|github\\.copilot|claude[-_]?dev' } | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress",
    ].join("; ");
    try {
      const result = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
        windowsHide: true,
        timeout: 3_500,
        maxBuffer: MAX_PROCESS_OUTPUT,
      });
      const parsed = JSON.parse(String(result.stdout || "[]")) as unknown;
      const rows = Array.isArray(parsed) ? parsed : [parsed];
      return rows.flatMap((row) => {
        if (!row || typeof row !== "object") return [];
        const raw = row as Record<string, unknown>;
        const pid = typeof raw.ProcessId === "number" ? raw.ProcessId : Number(raw.ProcessId);
        const name = typeof raw.Name === "string" ? raw.Name : "";
        if (!Number.isInteger(pid) || pid <= 0 || !name) return [];
        return [{ pid, name, commandLine: typeof raw.CommandLine === "string" ? raw.CommandLine : "" }];
      });
    } catch {
      return [];
    }
  }

  try {
    const result = await execFileAsync("ps", ["-axo", "pid=,comm=,args="], { timeout: 3_500, maxBuffer: MAX_PROCESS_OUTPUT });
    return String(result.stdout || "").split(/\r?\n/).flatMap((line) => {
      const match = line.trim().match(/^(\d+)\s+(\S+)\s*(.*)$/);
      if (!match) return [];
      return [{ pid: Number(match[1]), name: match[2], commandLine: match[3] ?? "" }];
    });
  } catch {
    return [];
  }
}

export interface AgentTaskObserverOptions {
  getSettings: () => PetSettings;
  getEndpoints?: () => AgentEndpoint[];
}

/**
 * Aggregates app-owned Agent events with a deliberately conservative process probe.
 * A process match is surfaced as unknown, never as running/completed, because a
 * desktop or IDE Agent can remain alive while it is idle.
 */
export class AgentTaskObserver {
  private settings: PetSettings;
  private running = false;
  private pollInFlight = false;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly internalTasks = new Map<string, InternalTask>();
  private readonly externalTasks = new Map<string, InternalTask>();
  /**
   * Terminal executions stay fenced after the visible terminal row expires.
   * This is not task retention: it is a bounded identity tombstone preventing
   * replayed progress from reopening the same execution after one minute.
   */
  private readonly terminalExternalTaskTombstones = new Map<string, InternalTask>();
  private readonly recentCompletionKeys = new Map<string, number>();
  private readonly snapshotListeners = new Set<SnapshotListener>();
  private readonly completionListeners = new Set<CompletionListener>();
  private readonly internalCompletionListeners = new Set<(completion: AgentTaskInternalCompletion) => void>();
  private readonly lifecycleDiagnosticSalt = randomBytes(32);
  private lifecycleDiagnosticRecords = 0;
  private snapshot: AgentTaskSnapshot;

  constructor(private readonly options: AgentTaskObserverOptions) {
    this.settings = options.getSettings();
    this.snapshot = this.emptySnapshot(this.settings);
  }

  /** Main-process-only bounded diagnostics. Never serialize caller-owned objects or text. */
  private recordLifecycleDiagnostic(input: LifecycleDiagnosticInput): void {
    if (this.lifecycleDiagnosticRecords >= MAX_LIFECYCLE_DIAGNOSTIC_RECORDS) return;
    this.lifecycleDiagnosticRecords += 1;
    try {
      const fingerprint = (kind: string, value: string | undefined): string | undefined => {
        const normalized = value?.trim();
        if (!normalized) return undefined;
        return createHmac("sha256", this.lifecycleDiagnosticSalt)
          .update(kind, "utf8")
          .update("\u0000", "utf8")
          .update(normalized.slice(0, 512), "utf8")
          .digest("hex")
          .slice(0, 16);
      };
      const parsedOccurredAt = input.occurredAt ? Date.parse(input.occurredAt) : Number.NaN;
      const occurredAtMs = Number.isSafeInteger(parsedOccurredAt) && parsedOccurredAt >= 0
        ? parsedOccurredAt
        : undefined;
      const counts = input.counts
        ? {
            observed: lifecycleDiagnosticCount(input.counts.observed),
            active: lifecycleDiagnosticCount(input.counts.active),
            completed: lifecycleDiagnosticCount(input.counts.completed),
            failed: lifecycleDiagnosticCount(input.counts.failed),
            interrupted: lifecycleDiagnosticCount(input.counts.interrupted),
          }
        : undefined;
      const safeRecord = {
        at: Date.now(),
        phase: lifecycleDiagnosticEnum("phase", input.phase),
        agent: fingerprint("agent", input.agentId),
        surface: lifecycleDiagnosticEnum("surface", input.surface),
        lifecycle: lifecycleDiagnosticEnum("lifecycle", input.lifecycle),
        state: lifecycleDiagnosticEnum("state", input.state),
        terminalReason: lifecycleDiagnosticEnum("reason", input.terminalReason),
        taskScope: lifecycleDiagnosticEnum("scope", input.taskScope),
        match: lifecycleDiagnosticEnum("match", input.match),
        event: fingerprint("event", input.eventId),
        task: fingerprint("task", input.taskId),
        session: fingerprint("session", input.sessionId),
        taskReference: fingerprint("task-reference", input.taskReference),
        request: fingerprint("request", input.requestId),
        execution: fingerprint("execution", input.executionId),
        rootTurn: fingerprint("root-turn", input.rootTurnId),
        parentThread: fingerprint("parent-thread", input.parentThreadId),
        parent: fingerprint("parent-task", input.parentTaskId),
        parentMatched: input.parentMatched === true,
        parentRetained: input.parentRetained === true,
        parentLinkGate: lifecycleDiagnosticEnum("parentLinkGate", input.parentLinkGate),
        requestIdsComparable: input.requestIdsComparable === true,
        requestIdsConsistent: input.requestIdsConsistent === true,
        executionIdsComparable: input.executionIdsComparable === true,
        executionIdsConsistent: input.executionIdsConsistent === true,
        occurredAtMs,
        counts,
      };
      console.info(`[AgentTaskLifecycle] ${JSON.stringify(safeRecord)}`);
    } catch {
      // Diagnostics must never affect event handling or task state.
    }
  }

  getSnapshot(): AgentTaskSnapshot {
    return structuredClone(this.snapshot);
  }

  subscribeSnapshot(listener: SnapshotListener): () => void {
    this.snapshotListeners.add(listener);
    return () => this.snapshotListeners.delete(listener);
  }

  subscribeCompletion(listener: CompletionListener): () => void {
    this.completionListeners.add(listener);
    return () => this.completionListeners.delete(listener);
  }

  subscribeInternalCompletion(listener: (completion: AgentTaskInternalCompletion) => void): () => void {
    this.internalCompletionListeners.add(listener);
    return () => this.internalCompletionListeners.delete(listener);
  }

  private matchState(task: Pick<AgentTaskObservation, "source" | "endpointId" | "role">): AgentTaskMatchState {
    if (task.source === "process" || task.source === "registry" || task.role === "discovered") return "discovered";
    if (task.endpointId && (task.endpointId.startsWith("local:") || (this.options.getEndpoints?.() ?? []).some((endpoint) => endpoint.endpointId === task.endpointId))) {
      return "matched";
    }
    return "unmatched";
  }

  setSettings(settings: PetSettings): void {
    this.settings = settings;
    if (!settings.petPerception.superviseBotAgents) {
      this.snapshot.recentCompletions = this.snapshot.recentCompletions.filter((completion) =>
        !normalizeAgentBotTaskOrigin(completion.botOrigin),
      );
    }
    if (!settings.petPerception.enabled) {
      this.internalTasks.clear();
      this.externalTasks.clear();
      this.terminalExternalTaskTombstones.clear();
    }
    this.publishSnapshot(this.buildSnapshot([]));
    if (this.running && settings.petPerception.enabled) this.schedulePoll(0);
  }

  /**
   * 接收本地事件桥推入的已脱敏外部生命周期事件。以 event-confidence 进入
   * 任务观察：事件声称的 running/completed 状态可信，终态可触发完成通知；
   * 但进程探测结果仍保持 unknown，绝不因进程存在而升级为运行态。
   * 终态任务与内部任务共享相同的 60s TTL 清理与 recentCompletions 去重。
   */
  handleExternalEvent(event: AgentExternalEvent, trustedBotOrigin?: AgentTaskObservation["botOrigin"]): void {
    if (!this.settings.petPerception.enabled) return;
    const activeMatch = [...this.externalTasks.entries()].find(([, candidate]) => isSameExternalTask(candidate, event));
    const terminalMatch = activeMatch
      ? undefined
      : [...this.terminalExternalTaskTombstones.entries()].find(([, candidate]) => isSameExternalTask(candidate, event));
    // A terminal rollout record from before this process started is history,
    // not a task that just finished. Without an active row to close, replaying
    // it would create a fresh recent-completion and a ghost Dock card after a
    // restart (especially after an abnormal shutdown). The age of the record
    // decides this, never the presence of a row: a replayed running record
    // opens a row first, and that row must not let the replayed terminal
    // through as a completion notice.
    if (isTerminalLifecycle(event.lifecycle) && event.occurredAt) {
      const occurredAtMs = Date.parse(event.occurredAt);
      if (Number.isFinite(occurredAtMs) && Date.now() - occurredAtMs > MAX_HISTORICAL_TERMINAL_AGE_MS) return;
    }
    const key = activeMatch?.[0] ?? terminalMatch?.[0] ?? externalTaskKey(event);
    const previous = activeMatch?.[1] ?? terminalMatch?.[1];
    const state = stateForExternalLifecycle(event.lifecycle);
    // A terminal lifecycle is a hard boundary for one external task identity.
    // Late/replayed running records must not resurrect the desktop pet or
    // restart the bot's long-task progress after an interruption/completion.
    const previousIsTerminal = previous?.state === "ready" || previous?.state === "blocked";
    if (previousIsTerminal && (state === "running" || state === "needs-input")) {
      console.info(`[AgentTaskObserver] ignored late ${event.lifecycle} event after terminal state for ${event.agentId}/${event.surface}`);
      return;
    }
    if (previousIsTerminal && isTerminalLifecycle(event.lifecycle)) {
      // Preserve the first terminal result. Duplicate or conflicting terminal
      // records must not recreate a completion-only observation after the
      // visible row expires.
      return;
    }
    const eventOccurredAt = event.occurredAt ?? nowIso();
    // The rollout timestamp describes when the external agent wrote the event,
    // not when the desktop pet actually received the terminal state. Completion
    // records and notifications must use the local receipt time so delayed or
    // replayed rollout records cannot show a stale completion time.
    const completedAt = isTerminalLifecycle(event.lifecycle) ? nowIso() : null;
    const terminalReason = completedAt
      ? isAgentTaskTerminalReason(event.terminalReason) ? event.terminalReason : terminalReasonForLifecycle(event.lifecycle) ?? "unknown"
      : undefined;
    const observedAt = completedAt ?? eventOccurredAt;
    const startedAt = previous && previous.state !== "ready" && previous.state !== "blocked"
      ? previous.startedAt
      : state === "running" || state === "needs-input"
        ? observedAt
        : null;
    // 外部事件映射为 worker；manual-test 为 diagnostic，只留在快照，不进入生产通知。
    const role: AgentTaskRole = agentTaskRoleForSource(event.source);
    const parentThreadId = event.parentThreadId ?? previous?.parentThreadId;
    const incomingScope = resolveAgentTaskScope({ isSubagent: event.isSubagent, parentThreadId, source: event.source });
    const taskScope = previous?.taskScope === "child" || incomingScope === "child"
      ? "child"
      : event.isSubagent === false || previous?.taskScope === "root" || incomingScope === "root"
        ? "root"
        : "unknown";
    const isSubagent = taskScope === "child" ? true : event.isSubagent === false || previous?.isSubagent === false ? false : undefined;
    const rootTurnId = event.rootTurnId ?? previous?.hostRootTurnId;
    const botOrigin = previous?.botOrigin
      ?? normalizeAgentBotTaskOrigin(trustedBotOrigin ?? (event.source === "delegation" ? event.botOrigin : undefined));
    const eventWithRetainedParent = parentThreadId === event.parentThreadId
      && isSubagent === event.isSubagent
      && rootTurnId === event.rootTurnId
      && Boolean(event.occurredAt)
      ? event
      : { ...event, parentThreadId, isSubagent, rootTurnId, occurredAt: event.occurredAt ?? eventOccurredAt };
    const parentResolution = previous?.parentTaskId
      ? { parentTaskId: previous.parentTaskId, gate: "linked-retained" as const }
      : this.resolveParentTask(eventWithRetainedParent);
    const parentTaskId = parentResolution.parentTaskId;
    const opaqueTaskId = previous?.id ?? randomUUID();
    // User cancellation/stop is a visible terminal boundary, not a failure.
    const isRealFailure = state === "blocked" && (event.lifecycle === "failed" || event.lifecycle === "timeout");
    const isInterrupted = state === "blocked" && ["stopped", "cancelled", "canceled", "aborted", "terminated"].includes(event.lifecycle);
    const observation: InternalTask = {
      id: opaqueTaskId,
      hostEventId: event.eventId,
      endpointId: event.endpointId,
      agentId: event.agentId,
      displayName: event.displayName ?? event.agentId,
      botOrigin,
      role,
      surface: event.surface,
      hostId: event.hostId,
      workspaceId: event.workspaceId,
      workspaceLabel: event.workspaceLabel ?? workspaceLabelFromPath(event.cwd),
      hostSessionId: event.sessionId,
      hostExecutionId: event.executionId ?? previous?.hostExecutionId,
      hostExecutionStartedAt: event.startsExecution
        ? event.occurredAt ?? eventOccurredAt
        : previous?.hostExecutionStartedAt,
      lastEventReceivedAt: Date.now(),
      hostRootTurnId: rootTurnId,
      parentThreadId,
      parentTaskId,
      isSubagent,
      taskScope,
      terminalReason,
      hostRequestId: event.requestId ?? previous?.hostRequestId,
      hostTaskId: event.taskId ?? previous?.hostTaskId,
      hostTurnId: event.turnId,
      state,
      confidence: "event",
      matchState: this.matchState({ source: event.source, endpointId: event.endpointId, role }),
      source: event.source,
      activity: event.activity,
      detail: safeDetail(event.detail ?? "") || "外部 Agent 任务状态已更新",
      taskTitle: taskTitleForExternalEvent(event, opaqueTaskId),
      startedAt,
      pid: null,
      observedAt,
      terminalAt: completedAt ? Date.parse(completedAt) : null,
      terminalState: completedAt
        ? isInterrupted ? "interrupted" : state === "ready" ? "completed" : "failed"
        : undefined,
    };
    if (terminalMatch) this.terminalExternalTaskTombstones.delete(key);
    if (observation.hostSessionId) {
      observation.childTaskProgress = this.childProgressForParent(observation, previous?.childTaskProgress);
    }
    this.externalTasks.set(key, observation);
    if (event.sessionId) this.reconcilePendingChildLinks(observation);
    if (observation.isSubagent) this.refreshParentChildProgress(observation);
    const requestIdsComparable = Boolean(previous?.hostRequestId?.trim() && event.requestId?.trim());
    const executionIdsComparable = Boolean(previous?.hostExecutionId?.trim() && event.executionId?.trim());
    const generationChanged = event.startsExecution === true
      || (requestIdsComparable && previous?.hostRequestId !== event.requestId)
      || (executionIdsComparable && previous?.hostExecutionId !== event.executionId);
    if (!previous || previous.state !== state || parentTaskId !== previous.parentTaskId || generationChanged || isTerminalLifecycle(event.lifecycle)) {
      const linkedParent = parentTaskId ? this.externalTasks.get(parentTaskId) : undefined;
      this.recordLifecycleDiagnostic({
        phase: "event",
        agentId: event.agentId,
        surface: event.surface,
        lifecycle: event.lifecycle,
        state,
        terminalReason: observation.terminalReason,
        taskScope: observation.taskScope,
        match: activeMatch ? "active" : terminalMatch ? "terminal" : "new",
        eventId: event.eventId,
        taskId: observation.id,
        sessionId: observation.hostSessionId,
        taskReference: externalTaskReference({ taskId: observation.hostTaskId, turnId: observation.hostTurnId, requestId: observation.hostRequestId }),
        requestId: observation.hostRequestId,
        executionId: observation.hostExecutionId,
        rootTurnId: observation.hostRootTurnId,
        parentThreadId: observation.parentThreadId,
        parentTaskId,
        parentMatched: Boolean(parentTaskId),
        parentRetained: Boolean(previous?.parentTaskId && previous.parentTaskId === parentTaskId),
        parentLinkGate: parentResolution.gate,
        requestIdsComparable,
        requestIdsConsistent: requestIdsComparable && previous?.hostRequestId === event.requestId,
        executionIdsComparable,
        executionIdsConsistent: executionIdsComparable && previous?.hostExecutionId === event.executionId,
        occurredAt: eventOccurredAt,
        counts: observation.isSubagent ? linkedParent?.childTaskProgress : observation.childTaskProgress,
      });
    }
    // Keep cancellation out of the active snapshot, but retain its own terminal state.
    if ((state === "ready" || isRealFailure || isInterrupted) && role !== "diagnostic" && previous?.state !== state && this.shouldEmitCompletion(observation.id, state)) {
      const completion: AgentTaskInternalCompletion = {
        id: `${observation.id}:${state}:${observation.observedAt}`,
        taskId: observation.id,
        taskTitle: observation.taskTitle,
        endpointId: observation.endpointId,
        agentId: event.agentId,
        displayName: observation.displayName,
        botOrigin: normalizeAgentBotTaskOrigin(observation.botOrigin),
        role,
        surface: event.surface,
        hostId: observation.hostId,
        workspaceId: observation.workspaceId,
        workspaceLabel: observation.workspaceLabel,
        hostSessionId: observation.hostSessionId,
        parentThreadId: observation.parentThreadId,
        parentTaskId: observation.parentTaskId,
        isSubagent: observation.isSubagent,
        taskScope: observation.taskScope,
        // Parent completion reports the root task's own terminal result. Child
        // lifecycle remains independently supervised and cannot revise it later.
        childTaskProgress: resolveAgentTaskScope(observation) === "child" && observation.childTaskProgress
          ? { ...observation.childTaskProgress }
          : undefined,
        terminalReason: observation.terminalReason,
        hostRequestId: observation.hostRequestId,
        hostTaskId: observation.hostTaskId,
        source: observation.source,
        terminalState: isInterrupted ? "interrupted" : state === "ready" ? "completed" : "failed",
        success: state === "ready",
        detail: observation.detail,
        startedAt: observation.startedAt,
        completedAt: completedAt ?? observation.observedAt,
      };
      this.emitCompletion(completion);
    }
    if (isTerminalLifecycle(event.lifecycle)) {
      this.terminalExternalTaskTombstones.set(key, observation);
      while (this.terminalExternalTaskTombstones.size > MAX_TERMINAL_EXTERNAL_TOMBSTONES) {
        const oldest = this.terminalExternalTaskTombstones.keys().next().value;
        if (oldest) this.terminalExternalTaskTombstones.delete(oldest);
        else break;
      }
    }
    this.publishSnapshot(this.buildSnapshot([]));
  }

  private emitCompletion(completion: AgentTaskInternalCompletion): void {
    if (completion.isSubagent || (completion.childTaskProgress?.observed ?? 0) > 0) {
      this.recordLifecycleDiagnostic({
        phase: ((completion.childTaskProgress?.active ?? 0) > 0 || (completion.childTaskProgress?.unresolved ?? 0) > 0)
          ? "pending"
          : "completion",
        agentId: completion.agentId,
        surface: completion.surface,
        lifecycle: completion.terminalState,
        state: completion.terminalState === "completed" ? "ready" : "blocked",
        terminalReason: completion.terminalReason,
        taskScope: completion.taskScope,
        match: "completion",
        taskId: completion.taskId ?? undefined,
        sessionId: completion.hostSessionId,
        taskReference: externalTaskReference({ hostTaskId: completion.hostTaskId, hostRequestId: completion.hostRequestId }),
        requestId: completion.hostRequestId,
        parentThreadId: completion.parentThreadId,
        parentTaskId: completion.parentTaskId,
        parentMatched: Boolean(completion.parentTaskId),
        occurredAt: completion.completedAt,
        counts: completion.childTaskProgress,
      });
    }
    const publicCompletion = projectAgentTaskCompletion(completion);
    if (resolveAgentTaskScope(completion) !== "child" && shouldSuperviseBotAgent(this.settings, completion.botOrigin)) {
      this.snapshot.recentCompletions = [publicCompletion, ...this.snapshot.recentCompletions.filter((item) => item.taskId !== publicCompletion.taskId)].slice(0, MAX_RECENT_COMPLETIONS);
      this.completionListeners.forEach((listener) => listener(publicCompletion));
    }
    this.internalCompletionListeners.forEach((listener) => listener(completion));
  }

  private childProgressForParent(parent: InternalTask, previous?: AgentChildTaskProgress): AgentChildTaskProgress {
    const tasksById = new Map<string, InternalTask>();
    const childObservations = deduplicateActiveLinkedChildren([
      ...this.terminalExternalTaskTombstones.values(),
      ...this.externalTasks.values(),
    ]);
    for (const task of childObservations) {
      tasksById.set(task.id, task);
    }
    const childrenByParentId = new Map<string, InternalTask[]>();
    for (const task of tasksById.values()) {
      if (task.isSubagent !== true || !task.parentTaskId) continue;
      const children = childrenByParentId.get(task.parentTaskId) ?? [];
      children.push(task);
      childrenByParentId.set(task.parentTaskId, children);
    }

    // Walk the known task tree with a global visited set so duplicate adapter
    // observations and malformed cyclic parent links cannot inflate counts.
    const descendants: InternalTask[] = [];
    const visitedTaskIds = new Set<string>([parent.id]);
    const pendingParentIds = [parent.id];
    while (pendingParentIds.length > 0 && descendants.length < MAX_CHILD_TASK_DESCENDANTS) {
      const parentId = pendingParentIds.pop()!;
      for (const child of childrenByParentId.get(parentId) ?? []) {
        if (visitedTaskIds.has(child.id)) continue;
        visitedTaskIds.add(child.id);
        descendants.push(child);
        pendingParentIds.push(child.id);
        if (descendants.length >= MAX_CHILD_TASK_DESCENDANTS) break;
      }
    }

    const count = (predicate: (task: InternalTask) => boolean): number => Math.min(99, descendants.filter(predicate).length);
    const current = {
      observed: Math.min(99, descendants.length),
      active: count((task) => task.terminalAt === null && (task.state === "running" || task.state === "needs-input")),
      unresolved: count((task) => task.terminalAt === null && task.activityStale === true),
      completed: count((task) => task.terminalState === "completed"),
      failed: count((task) => task.terminalState === "failed"),
      interrupted: count((task) => task.terminalState === "interrupted"),
    };
    return previous ? {
      observed: Math.max(previous.observed, current.observed),
      active: current.active,
      unresolved: current.unresolved,
      completed: Math.max(previous.completed, current.completed),
      failed: Math.max(previous.failed, current.failed),
      interrupted: Math.max(previous.interrupted, current.interrupted),
    } : current;
  }

  private refreshParentChildProgress(child: InternalTask): void {
    if (!child.parentTaskId) return;
    const tasksById = new Map<string, InternalTask>();
    for (const task of [...this.terminalExternalTaskTombstones.values(), ...this.externalTasks.values()]) {
      tasksById.set(task.id, task);
    }
    const visitedParentIds = new Set<string>([child.id]);
    let parentId: string | undefined = child.parentTaskId;
    let ancestors = 0;
    while (parentId && ancestors < MAX_CHILD_TASK_DESCENDANTS && !visitedParentIds.has(parentId)) {
      visitedParentIds.add(parentId);
      ancestors += 1;
      const parent = tasksById.get(parentId);
      if (!parent) break;
      parent.childTaskProgress = this.childProgressForParent(parent, parent.childTaskProgress);
      this.rehydrateRetainedParentWithLinkedDescendants(parent);
      parentId = parent.parentTaskId;
    }
  }

  private retainExternalTaskTombstone(key: string, task: InternalTask): void {
    this.terminalExternalTaskTombstones.set(key, task);
    while (this.terminalExternalTaskTombstones.size > MAX_TERMINAL_EXTERNAL_TOMBSTONES) {
      const oldest = this.terminalExternalTaskTombstones.keys().next().value;
      if (!oldest) break;
      this.terminalExternalTaskTombstones.delete(oldest);
    }
  }

  /** Recompute exact ancestors after a stale child leaves active accounting, without emitting completion. */
  private recomputeAncestorChildProgress(parentTaskId: string): void {
    const tasksById = new Map<string, InternalTask>();
    for (const task of [...this.terminalExternalTaskTombstones.values(), ...this.externalTasks.values()]) {
      tasksById.set(task.id, task);
    }
    const visited = new Set<string>();
    let parentId: string | undefined = parentTaskId;
    let ancestors = 0;
    while (parentId && ancestors < MAX_CHILD_TASK_DESCENDANTS && !visited.has(parentId)) {
      visited.add(parentId);
      ancestors += 1;
      const parent = tasksById.get(parentId);
      if (!parent) break;
      parent.childTaskProgress = this.childProgressForParent(parent, parent.childTaskProgress);
      this.rehydrateRetainedParentWithLinkedDescendants(parent);
      parentId = parent.parentTaskId;
    }
  }

  /** Restore an exact retained parent while one of its linked descendants still needs supervision. */
  private rehydrateRetainedParentWithLinkedDescendants(parent: InternalTask): void {
    const progress = parent.childTaskProgress;
    if ((progress?.active ?? 0) === 0 && (progress?.unresolved ?? 0) === 0) return;
    const retainedEntry = [...this.terminalExternalTaskTombstones.entries()]
      .find(([, candidate]) => candidate.id === parent.id);
    if (!retainedEntry) return;
    const [key, retainedParent] = retainedEntry;
    this.terminalExternalTaskTombstones.delete(key);
    this.externalTasks.set(key, retainedParent);
  }

  private resolveParentTask(event: Pick<AgentExternalEvent, "isSubagent" | "parentThreadId" | "rootTurnId" | "occurredAt" | "sessionId" | "agentId" | "surface"> & { source: AgentTaskSource }): { parentTaskId?: string; gate: string } {
    if (event.isSubagent !== true) return { gate: "not-child" };
    if (!event.parentThreadId) return { gate: "missing-parent-reference" };
    const candidatesById = new Map<string, InternalTask>();
    for (const task of [...this.terminalExternalTaskTombstones.values(), ...this.externalTasks.values()]) {
      candidatesById.set(task.id, task);
    }
    const threadMatches = [...candidatesById.values()].filter((task) => task.hostSessionId === event.parentThreadId);
    if (!threadMatches.length) return { gate: "parent-thread-unobserved" };
    const identityMatches = threadMatches.filter((task) => task.agentId === event.agentId && task.surface === event.surface);
    if (!identityMatches.length) return { gate: "agent-or-surface-mismatch" };
    const nonSelf = identityMatches.filter((task) => task.hostSessionId !== event.sessionId);
    if (!nonSelf.length) return { gate: "self-reference" };
    const occurredAt = Date.parse(event.occurredAt ?? "");
    if (!Number.isFinite(occurredAt)) return { gate: "invalid-event-time" };
    const eligible = nonSelf.filter((task) => {
      // A nested child can itself be the exact parent session. Do not link an
      // event back to its own session, but allow confirmed child candidates;
      // their exact hostSessionId match and the same turn/time/uniqueness gates
      // below keep lineage explicit and fail-closed.
      const active = task.terminalAt === null && (task.state === "running" || task.state === "needs-input");
      if (!active && task.terminalAt === null) return false;
      const exactTurnMatch = Boolean(event.rootTurnId
        && (task.hostTurnId === event.rootTurnId || task.hostRootTurnId === event.rootTurnId));
      const startedAt = Date.parse(task.startedAt ?? "");
      // A matching root turn is stronger than wall-clock ordering: the host and
      // main process can append/observe those records in opposite timestamp order.
      if (Number.isFinite(startedAt) && startedAt > occurredAt && !exactTurnMatch) return false;
      if (!Number.isFinite(startedAt) && !exactTurnMatch) return false;
      if (task.terminalAt !== null && occurredAt > task.terminalAt) return false;
      // When a turn reference is present it is a hard identity boundary; a
      // mismatch must not fall back to timestamp or thread-only correlation.
      if (event.rootTurnId
        && task.hostTurnId !== event.rootTurnId
        && task.hostRootTurnId !== event.rootTurnId) return false;
      return true;
    });
    if (!eligible.length) {
      const hasTurnMatch = nonSelf.some((task) => Boolean(event.rootTurnId
        && (task.hostTurnId === event.rootTurnId || task.hostRootTurnId === event.rootTurnId)));
      return { gate: hasTurnMatch ? "parent-not-active-or-terminal-time" : event.rootTurnId ? "root-turn-mismatch" : "no-unique-time-match" };
    }
    if (eligible.length > 1) return { gate: "ambiguous-parent" };
    const task = eligible[0]!;
    const exactTurnMatch = Boolean(event.rootTurnId
      && (task.hostTurnId === event.rootTurnId || task.hostRootTurnId === event.rootTurnId));
    const startedAt = Date.parse(task.startedAt ?? "");
    const timeSkew = Number.isFinite(startedAt) && startedAt > occurredAt;
    return { parentTaskId: task.id, gate: exactTurnMatch ? timeSkew ? "linked-exact-turn-time-skew" : "linked-exact-turn" : "linked-thread-time" };
  }

  private reconcilePendingChildLinks(parent: InternalTask): void {
    if (!parent.hostSessionId) return;
    const childrenById = new Map<string, InternalTask>();
    for (const child of [...this.terminalExternalTaskTombstones.values(), ...this.externalTasks.values()]) {
      childrenById.set(child.id, child);
    }
    for (const child of childrenById.values()) {
      if (!child.isSubagent || child.parentTaskId || child.parentThreadId !== parent.hostSessionId) continue;
      const parentTaskId = this.resolveParentTask({
        source: child.source,
        parentThreadId: child.parentThreadId,
        rootTurnId: child.hostRootTurnId,
        isSubagent: true,
        sessionId: child.hostSessionId,
        agentId: child.agentId,
        surface: child.surface as AgentExternalEvent["surface"],
        occurredAt: child.startedAt ?? child.observedAt,
      }).parentTaskId;
      if (!parentTaskId || parentTaskId !== parent.id) continue;
      child.parentTaskId = parentTaskId;
      parent.childTaskProgress = this.childProgressForParent(parent, parent.childTaskProgress);
      this.refreshParentChildProgress(child);
    }
    this.refreshParentChildProgress(parent);
  }

  start(): void {
    this.running = true;
    if (this.settings.petPerception.enabled) this.schedulePoll(0);
  }

  stop(): void {
    this.running = false;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
    this.snapshotListeners.clear();
    this.completionListeners.clear();
    this.internalCompletionListeners.clear();
    this.recentCompletionKeys.clear();
  }

  handleChannelEvent(event: BotChannelEvent): void {
    if (!this.settings.petPerception.enabled || event.type !== "agent-status") return;
    const key = `${event.platform}:${event.channelId}:${event.conversationId}:${event.messageId ?? ""}`;
    const previous = this.internalTasks.get(key);
    const botOrigin = normalizeAgentBotTaskOrigin(event.botOrigin) ?? previous?.botOrigin;
    if (!shouldSuperviseBotAgent(this.settings, botOrigin)) return;
    const agentId = botOrigin?.controllerAgentId ?? previous?.agentId ?? this.settings.activeAgentId;
    const agentName = botOrigin?.controllerAgentName
      ?? previous?.displayName
      ?? this.settings.agentConfigs.find((config) => config.id === this.settings.activeAgentId)?.displayName
      ?? "Agent";
    this.handleStatus(
      key,
      agentId,
      agentName,
      "internal",
      "app-event",
      event.status,
      event.detail,
      true,
      botOrigin,
    );
  }

  handleWeChatEvent(event: WeChatEvent): void {
    if (!this.settings.petPerception.enabled || event.type !== "agent-status" && event.type !== "thinking") return;
    if (!this.settings.petPerception.superviseBotAgents) return;
    const activeWeChatEntries = [...this.internalTasks.entries()].filter(([taskKey, task]) =>
      taskKey.startsWith("wechat:active:") && (task.state === "running" || task.state === "needs-input"),
    );
    if (event.type === "thinking" && activeWeChatEntries.length !== 1) return;
    const key = event.type === "agent-status"
      ? `wechat:active:${event.from?.trim() || "unknown"}:${event.messageId?.trim() || "latest"}`
      : activeWeChatEntries[0]![0];
    const previous = this.internalTasks.get(key);
    const botOrigin = (event.type === "agent-status" ? normalizeAgentBotTaskOrigin(event.botOrigin) : undefined)
      ?? previous?.botOrigin;
    const config = this.settings.agentConfigs.find((item) => item.id === this.settings.activeAgentId);
    if (!key) return;
    this.handleStatus(
      key,
      botOrigin?.controllerAgentId ?? previous?.agentId ?? config?.id ?? this.settings.activeAgentId,
      botOrigin?.controllerAgentName ?? previous?.displayName ?? config?.displayName ?? "?? Agent",
      "internal",
      "app-event",
      event.type === "thinking" ? "thinking" : event.status,
      event.detail,
      event.type === "agent-status" && (event.status === "completed" || event.status === "failed"),
      botOrigin,
    );
  }

  private emptySnapshot(settings: PetSettings): AgentTaskSnapshot {
    return { enabled: settings.petPerception.enabled, observedAt: nowIso(), tasks: [], recentCompletions: [] };
  }

  private isBotRootOrLinkedDescendant(task: InternalTask): boolean {
    const tasksById = new Map<string, InternalTask>([
      ...this.terminalExternalTaskTombstones.values(),
      ...this.externalTasks.values(),
    ].map((item) => [item.id, item]));
    const visited = new Set<string>();
    let current: InternalTask | undefined = task;
    while (current && !visited.has(current.id)) {
      visited.add(current.id);
      if (normalizeAgentBotTaskOrigin(current.botOrigin)) return true;
      current = current.parentTaskId ? tasksById.get(current.parentTaskId) : undefined;
    }
    return false;
  }

  private handleStatus(
    key: string,
    agentId: string,
    displayName: string,
    surface: AgentTaskSurface,
    source: AgentTaskSource,
    status: ChannelAgentStatus | "thinking",
    detail: string,
    removeWhenTerminal = false,
    botOrigin?: AgentBotTaskOrigin,
  ): void {
    const state = stateForChannelStatus(status === "thinking" ? "thinking" : status);
    const previous = this.internalTasks.get(key);
    const observedAt = nowIso();
    const startedAt = previous && previous.state !== "ready" && previous.state !== "blocked"
      ? previous.startedAt
      : state === "running" || state === "needs-input"
        ? observedAt
        : null;
    // 内部 app-event 代表桌宠主 Agent（controller）的活动，不是外部工作 Agent。
    const role: AgentTaskRole = agentTaskRoleForSource(source);
    const observation: InternalTask = {
      // Private Bot conversation/message IDs stay in this main-process map key.
      id: previous?.id ?? randomUUID(),
      agentId,
      displayName,
      botOrigin: normalizeAgentBotTaskOrigin(botOrigin),
      role,
      taskScope: "root",
      surface,
      state,
      confidence: confidenceForSource(source),
      matchState: source === "process" || source === "registry" ? "discovered" : undefined,
      source,
      activity: activityForChannelStatus(status === "thinking" ? "thinking" : status),
      detail: safeDetail(detail) || "Agent 任务状态已更新",
      taskTitle: null,
      startedAt,
      pid: null,
      observedAt,
      lastEventReceivedAt: Date.now(),
      terminalAt: state === "ready" || state === "blocked" ? Date.now() : null,
    };
    this.internalTasks.set(key, observation);
    if ((state === "ready" || state === "blocked") && previous?.state !== state && this.shouldEmitCompletion(observation.id, state)) {
      const completion: AgentTaskCompletion = {
        id: `${observation.id}:${state}:${observation.observedAt}`,
        taskId: observation.id,
        taskTitle: observation.taskTitle,
        agentId,
        displayName,
        botOrigin: normalizeAgentBotTaskOrigin(observation.botOrigin),
        role,
        taskScope: "root",
        surface,
        source,
        terminalReason: state === "blocked" ? "unknown" : undefined,
        terminalState: state === "ready" ? "completed" : "failed",
        success: state === "ready",
        detail: observation.detail,
        startedAt: observation.startedAt,
        completedAt: observation.observedAt,
      };
      this.emitCompletion(completion);
    }
    if (removeWhenTerminal && (state === "ready" || state === "blocked")) this.internalTasks.delete(key);
    this.publishSnapshot(this.buildSnapshot([]));
  }

  private buildSnapshot(processes: ProcessRecord[]): AgentTaskSnapshot {
    const settings = this.settings;
    if (!settings.petPerception.enabled) return this.emptySnapshot(settings);
    const tasks = new Map<string, AgentTaskObservation>();
    for (const config of settings.agentConfigs.filter((item) => item.enabled)) {
      tasks.set(`registry:${config.id}`, {
        id: `registry:${config.id}`,
        agentId: config.id,
        displayName: config.displayName,
        role: "discovered",
        surface: surfaceForConfig(config),
        state: "idle",
        confidence: "registry",
        source: "registry",
        detail: "暂未观察到活动任务",
        taskTitle: null,
        startedAt: null,
        pid: null,
        observedAt: this.snapshot.tasks.find((task) => task.agentId === config.id)?.observedAt ?? nowIso(),
      });
    }

    for (const record of processes) {
      const match = classifyProcess(record, settings.agentConfigs);
      if (!match) continue;
      const key = `process:${match.agentId}:${match.surface}`;
      const previous = this.snapshot.tasks.find((task) => task.id === `${key}:${record.pid}`);
      tasks.set(match.agentId.startsWith("external:") ? key : `registry:${match.agentId}`, {
        id: `${key}:${record.pid}`,
        agentId: match.agentId,
        displayName: match.displayName,
        role: "discovered",
        surface: match.surface,
        state: "unknown",
        confidence: "process",
        source: "process",
        detail: match.detail,
        taskTitle: null,
        startedAt: null,
        pid: record.pid,
        observedAt: previous?.observedAt ?? nowIso(),
      });
    }

    for (const [key, task] of this.internalTasks) {
      if (task.terminalAt && Date.now() - task.terminalAt > TERMINAL_TASK_TTL_MS) {
        this.internalTasks.delete(key);
        continue;
      }
      if (task.terminalAt) continue;
      // Same rule as external tasks: silence past the window means the row is no longer
      // evidence of running work. Without this an internal row created by a "starting" status
      // and never followed by a terminal one stayed on the active cards indefinitely, since
      // only external tasks had a silence path.
      const internalLastEventAt = typeof task.lastEventReceivedAt === "number" ? task.lastEventReceivedAt : Date.parse(task.observedAt);
      if (task.state === "running" && !task.activityStale
        && Number.isFinite(internalLastEventAt) && Date.now() - internalLastEventAt > INTERNAL_TASK_STALE_MS) {
        task.activityStale = true;
        task.state = "unknown";
      }
      if (task.activityStale) continue;
      if (!settings.petPerception.superviseBotAgents && normalizeAgentBotTaskOrigin(task.botOrigin)) continue;
      // Keep each conversation/message task distinct. The Agent and surface
      // are not sufficient identity when one Agent serves multiple chats.
      tasks.set(task.id, projectAgentTaskObservation(task));
    }
    for (const [key, task] of this.externalTasks) {
      const observedAt = Date.parse(task.observedAt);
      const lastEventAt = typeof task.lastEventReceivedAt === "number" && Number.isFinite(task.lastEventReceivedAt)
        ? task.lastEventReceivedAt
        : observedAt;
      const inactiveForMs = Number.isFinite(lastEventAt) ? Date.now() - lastEventAt : Number.POSITIVE_INFINITY;
      // Silence is not evidence of running, for a root task either. Origin differs only in
      // how long a gap is tolerated, never in whether one is tolerated at all.
      const staleAfterMs = task.isSubagent === true
        ? EXTERNAL_CHILD_TASK_INACTIVITY_TTL_MS
        : EXTERNAL_ROOT_TASK_STALE_MS;
      if (task.state === "running" && !task.activityStale && inactiveForMs > staleAfterMs) {
        if (isClaudeVscodeRootTask(task)) markAwaitingUpdate(task);
        else {
          task.activityStale = true;
          task.state = "unknown";
        }
        if (task.parentTaskId) this.recomputeAncestorChildProgress(task.parentTaskId);
      }
      const hasLinkedDescendant = (task.childTaskProgress?.active ?? 0) > 0
        || (task.childTaskProgress?.unresolved ?? 0) > 0;
      if (task.terminalAt === null && task.isSubagent !== true && task.activity === "starting"
        && inactiveForMs > EXTERNAL_STARTING_STALE_MS
        && (isClaudeVscodeRootTask(task) || !hasLinkedDescendant)) {
        if (isClaudeVscodeRootTask(task)) markAwaitingUpdate(task);
        else {
          this.externalTasks.delete(key);
          continue;
        }
      }
      const awaitingUpdate = task.observationStatus === "awaiting-update" && isClaudeVscodeRootTask(task);
      const sourceObservedAt = Date.parse(task.observedAt);
      const awaitingUpdateExpired = awaitingUpdate
        && (!Number.isFinite(sourceObservedAt)
          || Date.now() - sourceObservedAt >= CLAUDE_AWAITING_UPDATE_MAX_AGE_MS
          || inactiveForMs >= CLAUDE_AWAITING_UPDATE_MAX_AGE_MS);
      if (awaitingUpdateExpired) {
        this.externalTasks.delete(key);
        if (task.parentTaskId) this.recomputeAncestorChildProgress(task.parentTaskId);
        continue;
      }
      if (!Number.isFinite(observedAt) || inactiveForMs > EXTERNAL_TASK_INACTIVITY_TTL_MS) {
        if (!hasLinkedDescendant && !awaitingUpdate) {
          if (task.activityStale && task.isSubagent === true) {
            // Keep the unresolved outcome and exact task identity available for a late terminal event.
            this.retainExternalTaskTombstone(key, task);
          }
          this.externalTasks.delete(key);
          if (task.parentTaskId) this.recomputeAncestorChildProgress(task.parentTaskId);
          continue;
        }
      }
      if (task.terminalAt && Date.now() - task.terminalAt > TERMINAL_TASK_TTL_MS) {
        if ((task.childTaskProgress?.active ?? 0) === 0 && (task.childTaskProgress?.unresolved ?? 0) === 0) {
          this.externalTasks.delete(key);
          continue;
        }
        // Keep the exact terminal parent projectable until its linked descendants settle.
      }
      if (task.activityStale && !awaitingUpdate) continue;
      if (task.terminalAt && (task.childTaskProgress?.observed ?? 0) === 0) continue;
      if (!settings.petPerception.superviseBotAgents && this.isBotRootOrLinkedDescendant(task)) continue;
      tasks.set(task.id, projectAgentTaskObservation(task));
    }

    // A long quiet window is time-bounded and globally capped. Keep the newest
    // source observations; eviction is silent and never creates a completion.
    const awaitingClaudeRoots = [...this.externalTasks.entries()]
      .filter(([, task]) => task.observationStatus === "awaiting-update" && isClaudeVscodeRootTask(task))
      .sort((left, right) => Date.parse(left[1].observedAt) - Date.parse(right[1].observedAt));
    for (const [key, task] of awaitingClaudeRoots.slice(0, Math.max(0, awaitingClaudeRoots.length - MAX_CLAUDE_AWAITING_UPDATE_ROOTS))) {
      this.externalTasks.delete(key);
      tasks.delete(task.id);
    }

    // Expiry may update an already-projected parent while iterating its child later in the map.
    for (const task of this.externalTasks.values()) {
      const projected = tasks.get(task.id);
      if (!projected || task.activityStale) continue;
      if (JSON.stringify(projected.childTaskProgress) === JSON.stringify(task.childTaskProgress)) continue;
      tasks.set(task.id, {
        ...projected,
        childTaskProgress: task.childTaskProgress ? { ...task.childTaskProgress } : undefined,
      });
    }

    // 事件级观察（内部 app-event 或外部桥事件）存在时，同一 Agent 的保守
    // 进程/注册表观察让位；外部事件彼此独立保留（同一 Agent 可同时有多个任务）。
    // Internal channel events represent the configured Agent and therefore
    // suppress its registry row. External events are surface-specific: a
    // Codex Desktop task must not hide the configured Codex CLI row merely
    // because both use the stable agent id `codex`.
    const eventAgentIdsWithInternalActivity = new Set(
      [...this.internalTasks.values()]
        .filter((task) => task.source === "app-event")
        .map((task) => task.agentId),
    );
    const eventAgentSurfaces = new Set(
      [...this.internalTasks.values(), ...this.externalTasks.values()]
        .map((task) => `${task.agentId}:${task.surface}`),
    );
    for (const [key, task] of tasks) {
      const hasMatchingInternalActivity = eventAgentIdsWithInternalActivity.has(task.agentId);
      const hasMatchingExternalSurface = eventAgentSurfaces.has(`${task.agentId}:${task.surface}`);
      if ((task.source === "process" || task.source === "registry")
        && (hasMatchingInternalActivity || hasMatchingExternalSurface)) {
        tasks.delete(key);
      }
    }

    for (const [key, task] of tasks) {
      if (task.terminalState && (task.childTaskProgress?.active ?? 0) === 0
        && (task.childTaskProgress?.unresolved ?? 0) === 0) {
        tasks.delete(key);
      }
    }

    // A second adapter can leave a second active record when it reports the
    // same exact child identity with weaker lineage. Keep the record linked to
    // the visible parent, and collapse only records with matching stable IDs
    // and no conflicting request/generation/host/workspace evidence.
    const visibleParentIds = new Set([...tasks.values()]
      .filter(isAgentTaskDockCardCandidate)
      .map((task) => task.id));
    const canonicalVisibleChildren = new Set(deduplicateActiveLinkedChildren(
      [...this.externalTasks.values()],
      visibleParentIds,
    ).map((task) => task.id));
    for (const [key, observation] of tasks) {
      if (observation.isSubagent !== true) continue;
      const internal = this.externalTasks.get(key);
      if (internal && activeChildTask(internal) && stableChildIdentity(internal)
        && !canonicalVisibleChildren.has(internal.id)) tasks.delete(key);
    }

    // Keep exact lineage private: expose only whether an eligible active
    // ancestor already represents this child in the Dock.
    const linkedTasksById = new Map<string, InternalTask>([
      ...this.terminalExternalTaskTombstones.values(),
      ...this.externalTasks.values(),
    ].map((task) => [task.id, task]));
    for (const [key, observation] of tasks) {
      if (resolveAgentTaskScope(observation) !== "child") continue;
      let parentId = linkedTasksById.get(observation.id)?.parentTaskId;
      if (!parentId) {
        tasks.delete(key);
        continue;
      }
      const hasResolvedParent = Boolean(parentId);
      const visited = new Set<string>();
      let hasVisibleParent = false;
      while (parentId && !visited.has(parentId)) {
        visited.add(parentId);
        const parentObservation = tasks.get(parentId);
        if (parentObservation && isAgentTaskDockCardCandidate(parentObservation)) {
          hasVisibleParent = true;
          break;
        }
        parentId = linkedTasksById.get(parentId)?.parentTaskId;
      }
      tasks.set(key, { ...observation, hasVisibleParent: hasResolvedParent ? hasVisibleParent : undefined });
    }

    const ordered = [...tasks.values()].sort((left, right) => {
      const rank: Record<AgentTaskState, number> = { "needs-input": 0, blocked: 1, running: 2, ready: 3, unknown: 4, idle: 5 };
      return rank[left.state] - rank[right.state] || left.displayName.localeCompare(right.displayName);
    });
    const next = {
      enabled: true,
      observedAt: this.snapshot.observedAt,
      tasks: ordered,
      recentCompletions: this.snapshot.recentCompletions.slice(0, MAX_RECENT_COMPLETIONS),
    };
    if (JSON.stringify(next.tasks) === JSON.stringify(this.snapshot.tasks)
      && JSON.stringify(next.recentCompletions) === JSON.stringify(this.snapshot.recentCompletions)) {
      return this.snapshot;
    }
    return { ...next, observedAt: nowIso() };
  }

  private shouldEmitCompletion(taskId: string, state: "ready" | "blocked"): boolean {
    const now = Date.now();
    for (const [key, expiresAt] of this.recentCompletionKeys) {
      if (expiresAt <= now) this.recentCompletionKeys.delete(key);
    }
    const key = `${taskId}:${state}`;
    if (this.recentCompletionKeys.has(key)) return false;
    this.recentCompletionKeys.set(key, now + COMPLETION_DEDUPE_TTL_MS);
    return true;
  }

  private publishSnapshot(snapshot: AgentTaskSnapshot): void {
    if (JSON.stringify(snapshot) === JSON.stringify(this.snapshot)) return;
    this.snapshot = structuredClone(snapshot);
    this.snapshotListeners.forEach((listener) => listener(structuredClone(this.snapshot)));
  }

  private schedulePoll(delayMs: number): void {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    if (!this.running || !this.settings.petPerception.enabled) return;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.pollProcesses();
    }, delayMs);
  }

  private async pollProcesses(): Promise<void> {
    if (this.pollInFlight || !this.running || !this.settings.petPerception.enabled) return;
    this.pollInFlight = true;
    const settings = this.settings;
    try {
      const processes = await readProcessRecords();
      if (this.settings === settings && this.running && this.settings.petPerception.enabled) {
        this.publishSnapshot(this.buildSnapshot(processes));
      }
      this.schedulePoll(POLL_INTERVAL_MS);
    } catch {
      this.schedulePoll(FAILURE_BACKOFF_MS);
    } finally {
      this.pollInFlight = false;
    }
  }
}
