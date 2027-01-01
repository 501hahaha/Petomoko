import {
  AGENT_CAPABILITY_IDS,
  defaultAgentCapabilityPolicy,
  normalizeAgentCapabilityPolicy,
} from "../../agents/types";
import type {
  AgentCapability,
  AgentCapabilityPolicy,
} from "../../agents/types";
import {
  normalizeIdentityId,
  normalizeSafeText,
} from "../agents/orchestrationTypes";
import {
  canTransitionPetTask,
  canTransitionRuntimeAttempt,
  isPetTaskTerminal,
  isRuntimeAttemptTerminal,
} from "./petAgentCoreTypes";
import type {
  CreatePetSessionInput,
  CreatePetTaskInput,
  CreateRuntimeAttemptInput,
  PetAgentCapabilityDecision,
  PetAgentCapabilityEvaluation,
  PetAgentCapabilitySnapshot,
  PetAgentEvidence,
  PetAgentEvidenceAuthority,
  PetAgentEvidenceKind,
  PetAgentEvidenceSource,
  PetAgentEvent,
  PetAgentEventType,
  PetSession,
  PetTask,
  PetTaskStatus,
  RecordPetAgentEvidenceInput,
  RecordPetAgentEventInput,
  RuntimeAttempt,
  RuntimeAttemptStatus,
} from "./petAgentCoreTypes";

export const DEFAULT_PET_AGENT_MAX_SESSIONS = 64;
export const DEFAULT_PET_AGENT_MAX_TASKS = 256;
export const DEFAULT_PET_AGENT_MAX_ATTEMPTS = 512;
export const DEFAULT_PET_AGENT_MAX_CAPABILITY_SNAPSHOTS = 256;
export const DEFAULT_PET_AGENT_MAX_EVENTS = 512;
export const DEFAULT_PET_AGENT_MAX_EVIDENCE = 512;

export class PetAgentCoreError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "PetAgentCoreError";
  }
}

export interface PetAgentCoreOptions {
  now?: () => Date;
  /** 注入可预测 ID 便于契约测试；默认 ID 只用于本地内存关联。 */
  idFactory?: (prefix: string) => string;
  maxSessions?: number;
  maxTasks?: number;
  maxAttempts?: number;
  maxCapabilitySnapshots?: number;
  maxEvents?: number;
  maxEvidence?: number;
}

export interface PetAgentCoreSnapshot {
  sessions: PetSession[];
  tasks: PetTask[];
  attempts: RuntimeAttempt[];
  capabilitySnapshots: PetAgentCapabilitySnapshot[];
  events: PetAgentEvent[];
  evidence: PetAgentEvidence[];
}

type ObservationInput = Omit<RecordPetAgentEvidenceInput, "source" | "authority" | "kind"> & {
  source?: Extract<PetAgentEvidenceSource, "observer" | "watcher" | "bridge">;
};

type RuntimeEvidenceInput = Omit<RecordPetAgentEvidenceInput, "source" | "authority" | "kind"> & {
  kind?: Extract<PetAgentEvidenceKind, "runtime-result" | "system">;
};

const VALID_RISK_CLASSES = new Set<CreatePetTaskInput["riskClass"]>([
  "read",
  "write",
  "execute",
  "external-send",
]);

const VALID_SESSION_ORIGINS = new Set<CreatePetTaskInput["origin"]>([
  "desktop",
  "bot",
  "background",
  "proactive",
]);

const VALID_HARNESSES = new Set<CreateRuntimeAttemptInput["harnessId"]>([
  "existing",
  "codex",
  "deepseek",
]);

const VALID_PROVIDER_ROUTES = new Set<NonNullable<CreateRuntimeAttemptInput["providerRoute"]>>([
  "api",
  "ccs",
  "deepseek",
  "zerotoken",
]);

const VALID_EVIDENCE_AUTHORITIES = new Set<PetAgentEvidenceAuthority>(["a0", "a1", "a2", "a3"]);
const VALID_EVIDENCE_SOURCES = new Set<PetAgentEvidenceSource>([
  "control-plane",
  "runtime",
  "observer",
  "watcher",
  "bridge",
  "system",
]);

function positiveLimit(value: number | undefined, fallback: number): number {
  if (!Number.isInteger(value) || value === undefined || value < 1) return fallback;
  return value;
}

function safeId(value: unknown, field: string, maxLength = 128): string {
  const normalized = normalizeIdentityId(value, maxLength);
  if (!normalized) throw new PetAgentCoreError(`${field} must not be empty`);
  return normalized;
}

function optionalSafeId(value: unknown, maxLength = 128): string | undefined {
  return normalizeIdentityId(value, maxLength) ?? undefined;
}

function safeScope(value: unknown, fallback: string): string {
  return normalizeSafeText(value, 128) || fallback;
}

function safeSummary(value: unknown, fallback: string, maxLength = 240): string {
  return normalizeSafeText(value, maxLength) || fallback;
}

function normalizedTimestamp(value: unknown, fallback: Date): string {
  if (typeof value !== "string") return fallback.toISOString();
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? fallback.toISOString() : new Date(parsed).toISOString();
}

function cloneSession(session: PetSession): PetSession {
  return { ...session };
}

function cloneTask(task: PetTask): PetTask {
  return {
    ...task,
    requestedCapabilities: [...task.requestedCapabilities],
    runtimeAttemptIds: [...task.runtimeAttemptIds],
  };
}

function cloneAttempt(attempt: RuntimeAttempt): RuntimeAttempt {
  return { ...attempt };
}

function cloneCapabilitySnapshot(snapshot: PetAgentCapabilitySnapshot): PetAgentCapabilitySnapshot {
  return {
    ...snapshot,
    policy: { ...snapshot.policy },
  };
}

function cloneEvent(event: PetAgentEvent): PetAgentEvent {
  return { ...event };
}

function cloneEvidence(evidence: PetAgentEvidence): PetAgentEvidence {
  return { ...evidence };
}

/**
 * P0 桌宠控制平面骨架。
 *
 * 该类只负责安全的内存态关联、能力决策、显式状态转移和窄证据记录，
 * 不执行工具、不 dispatch Agent、不连接 Harness、不写持久化，也不暴露 IPC。
 * 观察器、Watcher 和未来 Harness Adapter 必须通过显式证据入口接入，
 * 不能因为收到观察事件就替 Task 伪造完成状态。
 */
export class PetAgentCore {
  private readonly now: () => Date;
  private readonly idFactory?: (prefix: string) => string;
  private readonly maxSessions: number;
  private readonly maxTasks: number;
  private readonly maxAttempts: number;
  private readonly maxCapabilitySnapshots: number;
  private readonly maxEvents: number;
  private readonly maxEvidence: number;
  private sequence = 0;
  private ledgerSequence = 0;
  private readonly sessions = new Map<string, PetSession>();
  private readonly tasks = new Map<string, PetTask>();
  private readonly attempts = new Map<string, RuntimeAttempt>();
  private readonly capabilitySnapshots = new Map<string, PetAgentCapabilitySnapshot>();
  private readonly evaluations = new Map<string, PetAgentCapabilityEvaluation>();
  private readonly events: PetAgentEvent[] = [];
  private readonly evidence: PetAgentEvidence[] = [];

  public constructor(options: PetAgentCoreOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.idFactory = options.idFactory;
    this.maxSessions = positiveLimit(options.maxSessions, DEFAULT_PET_AGENT_MAX_SESSIONS);
    this.maxTasks = positiveLimit(options.maxTasks, DEFAULT_PET_AGENT_MAX_TASKS);
    this.maxAttempts = positiveLimit(options.maxAttempts, DEFAULT_PET_AGENT_MAX_ATTEMPTS);
    this.maxCapabilitySnapshots = positiveLimit(options.maxCapabilitySnapshots, DEFAULT_PET_AGENT_MAX_CAPABILITY_SNAPSHOTS);
    this.maxEvents = positiveLimit(options.maxEvents, DEFAULT_PET_AGENT_MAX_EVENTS);
    this.maxEvidence = positiveLimit(options.maxEvidence, DEFAULT_PET_AGENT_MAX_EVIDENCE);
  }

  public createSession(input: CreatePetSessionInput): PetSession {
    if (this.sessions.size >= this.maxSessions) {
      throw new PetAgentCoreError("PetSession capacity reached");
    }

    const sessionId = optionalSafeId(input.sessionId) ?? this.nextId("pet-session");
    if (this.sessions.has(sessionId)) throw new PetAgentCoreError(`PetSession already exists: ${sessionId}`);

    const timestamp = this.now().toISOString();
    const session: PetSession = {
      sessionId,
      ownerScope: safeScope(input.ownerScope, "owner:unknown"),
      originScope: safeScope(input.originScope, "origin:unknown"),
      continuityKey: optionalSafeId(input.continuityKey),
      channelScope: optionalSafeId(input.channelScope),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.sessions.set(sessionId, session);
    this.appendEvent({
      petSessionId: sessionId,
      source: "control-plane",
      authority: "a3",
      type: "session.created",
      safeDetail: "桌宠会话已创建",
    });
    this.appendEvidence({
      petSessionId: sessionId,
      source: "control-plane",
      authority: "a3",
      kind: "session",
      safeSummary: "桌宠会话已创建",
    });
    return cloneSession(session);
  }

  public createCapabilitySnapshot(policy?: AgentCapabilityPolicy): PetAgentCapabilitySnapshot {
    if (this.capabilitySnapshots.size >= this.maxCapabilitySnapshots) {
      throw new PetAgentCoreError("capability snapshot capacity reached");
    }
    const snapshotId = this.nextId("capability");
    if (this.capabilitySnapshots.has(snapshotId)) {
      throw new PetAgentCoreError(`capability snapshot already exists: ${snapshotId}`);
    }
    const snapshot: PetAgentCapabilitySnapshot = {
      snapshotId,
      policy: normalizeAgentCapabilityPolicy(policy ?? defaultAgentCapabilityPolicy()),
      capturedAt: this.now().toISOString(),
      sideEffectBudget: 0,
      hostMutationBudget: 0,
    };
    this.capabilitySnapshots.set(snapshotId, snapshot);
    return cloneCapabilitySnapshot(snapshot);
  }

  public evaluateCapabilities(
    requestedCapabilities: readonly AgentCapability[],
    policy: AgentCapabilityPolicy = defaultAgentCapabilityPolicy(),
  ): PetAgentCapabilityEvaluation {
    const normalizedCapabilities = this.normalizeCapabilities(requestedCapabilities);
    const normalizedPolicy = normalizeAgentCapabilityPolicy(policy);
    const decisions: PetAgentCapabilityDecision[] = normalizedCapabilities.map((capability) => {
      const permission = normalizedPolicy[capability];
      return {
        capability,
        permission,
        decision: permission,
        reason: permission === "allow"
          ? "能力在当前策略中允许"
          : permission === "ask"
            ? "能力需要显式审批"
            : "能力在当前策略中拒绝",
      };
    });

    const decision = decisions.some((item) => item.decision === "deny")
      ? "deny"
      : decisions.some((item) => item.decision === "ask")
        ? "ask"
        : "allow";
    return {
      decision,
      requestedCapabilities: [...normalizedCapabilities],
      decisions,
      reason: decision === "deny"
        ? "至少一个请求能力被策略拒绝"
        : decision === "ask"
          ? "至少一个请求能力需要人工审批"
          : "请求能力均被当前策略允许",
    };
  }

  public createTask(input: CreatePetTaskInput): PetTask {
    const session = this.requireSession(input.petSessionId);
    if (this.tasks.size >= this.maxTasks) throw new PetAgentCoreError("Task capacity reached");
    if (!VALID_SESSION_ORIGINS.has(input.origin)) throw new PetAgentCoreError("unsupported PetSession origin");
    if (!VALID_RISK_CLASSES.has(input.riskClass)) throw new PetAgentCoreError("unsupported Task risk class");

    const taskId = optionalSafeId(input.taskId) ?? this.nextId("pet-task");
    if (this.tasks.has(taskId)) throw new PetAgentCoreError(`Task already exists: ${taskId}`);
    const policy = normalizeAgentCapabilityPolicy(input.policy ?? defaultAgentCapabilityPolicy());
    const evaluation = this.evaluateCapabilities(input.requestedCapabilities, policy);
    const snapshot = this.createCapabilitySnapshot(policy);
    const timestamp = this.now().toISOString();
    const task: PetTask = {
      taskId,
      petSessionId: session.sessionId,
      origin: input.origin,
      actor: safeSummary(input.actor, "actor:unknown", 120),
      goal: safeSummary(input.goal, "未提供任务摘要"),
      requestedCapabilities: evaluation.requestedCapabilities,
      riskClass: input.riskClass,
      policySnapshotId: snapshot.snapshotId,
      sideEffectBudget: 0,
      hostMutationBudget: 0,
      status: evaluation.decision === "deny"
        ? "rejected"
        : evaluation.decision === "ask"
          ? "awaiting-approval"
          : "created",
      runtimeAttemptIds: [],
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.tasks.set(taskId, task);
    this.evaluations.set(taskId, evaluation);
    this.appendEvent({
      petSessionId: task.petSessionId,
      taskId,
      source: "control-plane",
      authority: "a3",
      type: "task.created",
      safeDetail: `任务已创建：${evaluation.reason}`,
    });
    this.appendEvidence({
      petSessionId: task.petSessionId,
      taskId,
      source: "control-plane",
      authority: "a3",
      kind: "task",
      safeSummary: `任务已创建：${evaluation.reason}`,
    });
    return cloneTask(task);
  }

  public getCapabilityEvaluation(taskId: string): PetAgentCapabilityEvaluation | null {
    const task = this.requireTask(taskId);
    const evaluation = this.evaluations.get(task.taskId);
    if (!evaluation) return null;
    return {
      ...evaluation,
      requestedCapabilities: [...evaluation.requestedCapabilities],
      decisions: evaluation.decisions.map((decision) => ({ ...decision })),
    };
  }

  public transitionTask(taskId: string, status: PetTaskStatus, detail = ""): PetTask {
    const task = this.requireTask(taskId);
    if (task.status === "awaiting-approval" && status === "starting") {
      throw new PetAgentCoreError("awaiting-approval Task must be approved explicitly");
    }
    return this.applyTaskTransition(task, status, detail);
  }

  /** 审批是控制平面显式动作，不能用通用状态转移悄悄绕过。 */
  public approveTask(taskId: string, detail = "任务已获人工审批"): PetTask {
    const task = this.requireTask(taskId);
    if (task.status !== "awaiting-approval") {
      throw new PetAgentCoreError(`Task is not awaiting approval: ${task.status}`);
    }
    return this.applyTaskTransition(task, "starting", detail, "approval");
  }

  private applyTaskTransition(
    task: PetTask,
    status: PetTaskStatus,
    detail: string,
    evidenceKind: Extract<PetAgentEvidenceKind, "task" | "approval"> = "task",
  ): PetTask {
    if (!canTransitionPetTask(task.status, status)) {
      throw new PetAgentCoreError(`invalid Task transition: ${task.status} -> ${status}`);
    }

    const updated: PetTask = {
      ...task,
      status,
      updatedAt: this.now().toISOString(),
    };
    this.tasks.set(task.taskId, updated);
    const safeDetail = safeSummary(detail, `任务状态已更新为 ${status}`, 160);
    this.appendEvent({
      petSessionId: task.petSessionId,
      taskId: task.taskId,
      source: "control-plane",
      authority: "a3",
      type: evidenceKind === "approval" ? "approval.recorded" : "task.transitioned",
      safeDetail: `${status}：${safeDetail}`,
    });
    this.appendEvidence({
      petSessionId: task.petSessionId,
      taskId: task.taskId,
      source: "control-plane",
      authority: "a3",
      kind: evidenceKind,
      safeSummary: `${status}：${safeDetail}`,
    });
    return cloneTask(updated);
  }

  public createRuntimeAttempt(input: CreateRuntimeAttemptInput): RuntimeAttempt {
    const task = this.requireTask(input.taskId);
    if (this.attempts.size >= this.maxAttempts) throw new PetAgentCoreError("RuntimeAttempt capacity reached");
    if (isPetTaskTerminal(task.status)) {
      throw new PetAgentCoreError(`cannot create RuntimeAttempt for terminal Task: ${task.status}`);
    }
    if (!["starting", "running", "waiting-input"].includes(task.status)) {
      throw new PetAgentCoreError(`Task must be explicitly started before creating RuntimeAttempt: ${task.status}`);
    }
    if (task.runtimeAttemptIds.some((attemptId) => this.attempts.get(attemptId)?.status === "unknown")) {
      throw new PetAgentCoreError("cannot blindly retry a Task with an unknown RuntimeAttempt");
    }
    if (!VALID_HARNESSES.has(input.harnessId)) throw new PetAgentCoreError("unsupported Harness");
    if (input.providerRoute !== undefined && !VALID_PROVIDER_ROUTES.has(input.providerRoute)) {
      throw new PetAgentCoreError("unsupported Provider route");
    }

    const expectedRetryIndex = task.runtimeAttemptIds.length;
    const retryIndex = input.retryIndex ?? expectedRetryIndex;
    if (!Number.isInteger(retryIndex) || retryIndex < 0 || retryIndex !== expectedRetryIndex) {
      throw new PetAgentCoreError(`RuntimeAttempt retryIndex must be ${expectedRetryIndex}`);
    }
    const capabilitySnapshotId = optionalSafeId(input.capabilitySnapshotId) ?? task.policySnapshotId;
    if (!this.capabilitySnapshots.has(capabilitySnapshotId)) {
      throw new PetAgentCoreError(`unknown capability snapshot: ${capabilitySnapshotId}`);
    }

    const attemptId = optionalSafeId(input.attemptId) ?? this.nextId("runtime-attempt");
    if (this.attempts.has(attemptId)) throw new PetAgentCoreError(`RuntimeAttempt already exists: ${attemptId}`);
    const timestamp = this.now().toISOString();
    const attempt: RuntimeAttempt = {
      attemptId,
      taskId: task.taskId,
      petSessionId: task.petSessionId,
      agentId: safeId(input.agentId, "agentId"),
      adapterId: safeId(input.adapterId, "adapterId"),
      harnessId: input.harnessId,
      providerRoute: input.providerRoute,
      nativeSessionId: optionalSafeId(input.nativeSessionId),
      nativeTurnId: optionalSafeId(input.nativeTurnId),
      retryIndex,
      capabilitySnapshotId,
      status: "created",
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.attempts.set(attemptId, attempt);
    const updatedTask: PetTask = {
      ...task,
      runtimeAttemptIds: [...task.runtimeAttemptIds, attemptId],
      updatedAt: timestamp,
    };
    this.tasks.set(task.taskId, updatedTask);
    this.appendEvent({
      petSessionId: task.petSessionId,
      taskId: task.taskId,
      attemptId,
      source: "control-plane",
      authority: "a3",
      type: "attempt.created",
      safeDetail: "RuntimeAttempt 已创建",
    });
    this.appendEvidence({
      petSessionId: task.petSessionId,
      taskId: task.taskId,
      attemptId,
      source: "control-plane",
      authority: "a3",
      kind: "attempt",
      safeSummary: "RuntimeAttempt 已创建",
    });
    return cloneAttempt(attempt);
  }

  public transitionRuntimeAttempt(attemptId: string, status: RuntimeAttemptStatus, detail = ""): RuntimeAttempt {
    const attempt = this.requireAttempt(attemptId);
    if (!canTransitionRuntimeAttempt(attempt.status, status)) {
      throw new PetAgentCoreError(`invalid RuntimeAttempt transition: ${attempt.status} -> ${status}`);
    }

    const updated: RuntimeAttempt = {
      ...attempt,
      status,
      updatedAt: this.now().toISOString(),
    };
    this.attempts.set(attempt.attemptId, updated);
    const safeDetail = safeSummary(detail, `RuntimeAttempt 状态已更新为 ${status}`, 160);
    this.appendEvent({
      petSessionId: attempt.petSessionId,
      taskId: attempt.taskId,
      attemptId: attempt.attemptId,
      source: "control-plane",
      authority: "a3",
      type: "attempt.transitioned",
      safeDetail: `${status}：${safeDetail}`,
    });
    this.appendEvidence({
      petSessionId: attempt.petSessionId,
      taskId: attempt.taskId,
      attemptId: attempt.attemptId,
      source: "control-plane",
      authority: "a3",
      kind: "attempt",
      safeSummary: `${status}：${safeDetail}`,
    });
    return cloneAttempt(updated);
  }

  /** 观察证据固定为 A1，且绝不触碰 canonical Task/Attempt 状态。 */
  public recordObservation(input: ObservationInput): PetAgentEvidence {
    return this.recordEvidence({
      ...input,
      source: input.source ?? "observer",
      authority: "a1",
      kind: "observation",
    });
  }

  /** Runtime 返回的显式结果固定为 A2；是否结束 Task 仍须由控制平面显式转移。 */
  public recordRuntimeEvidence(input: RuntimeEvidenceInput): PetAgentEvidence {
    return this.recordEvidence({
      ...input,
      source: "runtime",
      authority: "a2",
      kind: input.kind ?? "runtime-result",
    });
  }

  /** 通用窄事件入口只记录事件，不执行任何状态转移。 */
  public recordEvent(input: RecordPetAgentEventInput): PetAgentEvent {
    this.assertReferences(input.petSessionId, input.taskId, input.attemptId);
    return this.appendEvent(input);
  }

  /** 通用窄证据入口；摘要会再次脱敏和限长，账本仅保留最近的有界窗口。 */
  public recordEvidence(input: RecordPetAgentEvidenceInput): PetAgentEvidence {
    this.assertReferences(input.petSessionId, input.taskId, input.attemptId);
    return this.appendEvidence(input);
  }

  public getSession(sessionId: string): PetSession | null {
    const session = this.sessions.get(safeId(sessionId, "sessionId"));
    return session ? cloneSession(session) : null;
  }

  public getTask(taskId: string): PetTask | null {
    const task = this.tasks.get(safeId(taskId, "taskId"));
    return task ? cloneTask(task) : null;
  }

  public getRuntimeAttempt(attemptId: string): RuntimeAttempt | null {
    const attempt = this.attempts.get(safeId(attemptId, "attemptId"));
    return attempt ? cloneAttempt(attempt) : null;
  }

  public listEvidence(taskId?: string): PetAgentEvidence[] {
    const normalizedTaskId = taskId === undefined ? undefined : safeId(taskId, "taskId");
    return this.evidence
      .filter((item) => normalizedTaskId === undefined || item.taskId === normalizedTaskId)
      .map(cloneEvidence);
  }

  public listEvents(taskId?: string): PetAgentEvent[] {
    const normalizedTaskId = taskId === undefined ? undefined : safeId(taskId, "taskId");
    return this.events
      .filter((item) => normalizedTaskId === undefined || item.taskId === normalizedTaskId)
      .map(cloneEvent);
  }

  public snapshot(): PetAgentCoreSnapshot {
    return {
      sessions: [...this.sessions.values()].map(cloneSession),
      tasks: [...this.tasks.values()].map(cloneTask),
      attempts: [...this.attempts.values()].map(cloneAttempt),
      capabilitySnapshots: [...this.capabilitySnapshots.values()].map(cloneCapabilitySnapshot),
      events: this.events.map(cloneEvent),
      evidence: this.evidence.map(cloneEvidence),
    };
  }

  private nextId(prefix: string): string {
    const candidate = this.idFactory?.(prefix);
    if (candidate) return safeId(candidate, `${prefix} id`);
    this.sequence += 1;
    return `${prefix}-${this.now().getTime().toString(36)}-${this.sequence}`;
  }

  private normalizeCapabilities(requestedCapabilities: readonly AgentCapability[]): AgentCapability[] {
    const result: AgentCapability[] = [];
    for (const capability of requestedCapabilities) {
      if (!AGENT_CAPABILITY_IDS.includes(capability)) {
        throw new PetAgentCoreError(`unsupported capability: ${String(capability)}`);
      }
      if (!result.includes(capability)) result.push(capability);
    }
    return result;
  }

  private requireSession(sessionId: string): PetSession {
    const normalizedId = safeId(sessionId, "petSessionId");
    const session = this.sessions.get(normalizedId);
    if (!session) throw new PetAgentCoreError(`PetSession not found: ${normalizedId}`);
    return session;
  }

  private requireTask(taskId: string): PetTask {
    const normalizedId = safeId(taskId, "taskId");
    const task = this.tasks.get(normalizedId);
    if (!task) throw new PetAgentCoreError(`Task not found: ${normalizedId}`);
    return task;
  }

  private requireAttempt(attemptId: string): RuntimeAttempt {
    const normalizedId = safeId(attemptId, "attemptId");
    const attempt = this.attempts.get(normalizedId);
    if (!attempt) throw new PetAgentCoreError(`RuntimeAttempt not found: ${normalizedId}`);
    return attempt;
  }

  private assertReferences(petSessionId: string, taskId?: string, attemptId?: string): void {
    const session = this.requireSession(petSessionId);
    if (attemptId !== undefined && taskId === undefined) {
      throw new PetAgentCoreError("attemptId requires taskId");
    }
    if (taskId !== undefined) {
      const task = this.requireTask(taskId);
      if (task.petSessionId !== session.sessionId) throw new PetAgentCoreError("Task does not belong to PetSession");
      if (attemptId !== undefined) {
        const attempt = this.requireAttempt(attemptId);
        if (attempt.taskId !== task.taskId || attempt.petSessionId !== session.sessionId) {
          throw new PetAgentCoreError("RuntimeAttempt correlation mismatch");
        }
      }
    }
  }

  private appendEvent(input: RecordPetAgentEventInput): PetAgentEvent {
    if (!VALID_EVIDENCE_AUTHORITIES.has(input.authority)) throw new PetAgentCoreError("unsupported evidence authority");
    if (!VALID_EVIDENCE_SOURCES.has(input.source)) throw new PetAgentCoreError("unsupported evidence source");
    this.assertReferences(input.petSessionId, input.taskId, input.attemptId);
    const timestamp = this.now();
    const eventId = this.nextId("pet-event");
    if (this.events.some((item) => item.eventId === eventId)) throw new PetAgentCoreError(`event already exists: ${eventId}`);
    const event: PetAgentEvent = {
      eventId,
      seq: ++this.ledgerSequence,
      timestamp: normalizedTimestamp(input.timestamp, timestamp),
      petSessionId: safeId(input.petSessionId, "petSessionId"),
      taskId: optionalSafeId(input.taskId),
      attemptId: optionalSafeId(input.attemptId),
      source: input.source,
      authority: input.authority,
      type: input.type,
      safeDetail: safeSummary(input.safeDetail, "无更多安全详情", 160),
    };
    this.events.push(event);
    this.trim(this.events, this.maxEvents);
    return cloneEvent(event);
  }

  private appendEvidence(input: RecordPetAgentEvidenceInput): PetAgentEvidence {
    if (!VALID_EVIDENCE_AUTHORITIES.has(input.authority)) throw new PetAgentCoreError("unsupported evidence authority");
    if (!VALID_EVIDENCE_SOURCES.has(input.source)) throw new PetAgentCoreError("unsupported evidence source");
    this.assertReferences(input.petSessionId, input.taskId, input.attemptId);
    const timestamp = this.now();
    const evidenceId = this.nextId("pet-evidence");
    if (this.evidence.some((item) => item.evidenceId === evidenceId)) throw new PetAgentCoreError(`evidence already exists: ${evidenceId}`);
    const evidence: PetAgentEvidence = {
      evidenceId,
      seq: ++this.ledgerSequence,
      timestamp: normalizedTimestamp(input.timestamp, timestamp),
      petSessionId: safeId(input.petSessionId, "petSessionId"),
      taskId: optionalSafeId(input.taskId),
      attemptId: optionalSafeId(input.attemptId),
      source: input.source,
      authority: input.authority,
      kind: input.kind,
      safeSummary: safeSummary(input.safeSummary, "无更多安全摘要", 240),
      redactionLevel: "strict",
    };
    this.evidence.push(evidence);
    this.trim(this.evidence, this.maxEvidence);
    return cloneEvidence(evidence);
  }

  private trim<T>(items: T[], limit: number): void {
    if (items.length > limit) items.splice(0, items.length - limit);
  }
}

export function isPetAgentTaskTerminal(status: PetTaskStatus): boolean {
  return isPetTaskTerminal(status);
}

export function isPetAgentRuntimeAttemptTerminal(status: RuntimeAttemptStatus): boolean {
  return isRuntimeAttemptTerminal(status);
}
