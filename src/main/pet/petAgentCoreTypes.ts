import type {
  AgentCapability,
  AgentCapabilityPermission,
  AgentCapabilityPolicy,
} from "../../agents/types";
import type { ModelProviderId } from "../runtime/types";

/**
 * P0 的桌宠会话来源。来源是桌宠自己的上下文维度，不等同于 Agent 或
 * Provider；Bot 的账号和会话隔离仍由现有 Bot Channel 管理器负责。
 */
export type PetSessionOrigin = "desktop" | "bot" | "background" | "proactive";

/** 桌宠控制平面的 canonical Task 状态。终态不会被观察事件直接改写。 */
export type PetTaskStatus =
  | "created"
  | "planning"
  | "awaiting-approval"
  | "starting"
  | "running"
  | "waiting-input"
  | "cancelling"
  | "succeeded"
  | "failed"
  | "timed-out"
  | "cancelled"
  | "rejected"
  | "unknown";

export type RuntimeAttemptStatus =
  | "created"
  | "starting"
  | "running"
  | "waiting-input"
  | "succeeded"
  | "failed"
  | "timed-out"
  | "cancelled"
  | "unknown";

export type PetTaskRiskClass = "read" | "write" | "execute" | "external-send";
export type PetAgentHarnessId = "existing" | "codex" | "deepseek";
export type PetAgentRuntimeRouteMode = "disabled" | "observation-only";

/** 只描述连接点，不代表该 Harness 已经安装、可用或已被生产接入。 */
export interface PetAgentRuntimeRoute {
  agentId: string;
  harnessId: PetAgentHarnessId;
  adapterId: string;
  providerRoute?: ModelProviderId;
  mode: PetAgentRuntimeRouteMode;
}

export interface PetSession {
  sessionId: string;
  ownerScope: string;
  originScope: string;
  continuityKey?: string;
  channelScope?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PetTask {
  taskId: string;
  petSessionId: string;
  origin: PetSessionOrigin;
  actor: string;
  /** 仅允许保存限长、脱敏摘要；原始 prompt 不属于 P0 Task 数据。 */
  goal: string;
  requestedCapabilities: readonly AgentCapability[];
  riskClass: PetTaskRiskClass;
  policySnapshotId: string;
  /** P0 固定为 0；未来阶段也必须显式扩大预算。 */
  sideEffectBudget: 0;
  hostMutationBudget: 0;
  status: PetTaskStatus;
  runtimeAttemptIds: readonly string[];
  createdAt: string;
  updatedAt: string;
}

export interface RuntimeAttempt {
  attemptId: string;
  taskId: string;
  petSessionId: string;
  agentId: string;
  /** Harness 适配层身份，与 Agent 和 Provider 身份分开。 */
  adapterId: string;
  harnessId: PetAgentHarnessId;
  /** Provider transport 选择，不代表 Agent 身份或 Harness。 */
  providerRoute?: ModelProviderId;
  nativeSessionId?: string;
  nativeTurnId?: string;
  retryIndex: number;
  capabilitySnapshotId: string;
  status: RuntimeAttemptStatus;
  createdAt: string;
  updatedAt: string;
}

export type PetAgentEvidenceAuthority = "a0" | "a1" | "a2" | "a3";
export type PetAgentEvidenceSource = "control-plane" | "runtime" | "observer" | "watcher" | "bridge" | "system";
export type PetAgentEvidenceKind = "session" | "task" | "attempt" | "observation" | "runtime-result" | "approval" | "system";

export type PetAgentEventType =
  | "session.created"
  | "task.created"
  | "task.transitioned"
  | "attempt.created"
  | "attempt.transitioned"
  | "observation.received"
  | "runtime.evidence"
  | "approval.recorded"
  | "system.note";

/** 面向事件总线的窄事件；只带安全摘要，不带原始 prompt、工具输出或凭据。 */
export interface PetAgentEvent {
  eventId: string;
  seq: number;
  timestamp: string;
  petSessionId: string;
  taskId?: string;
  attemptId?: string;
  source: PetAgentEvidenceSource;
  authority: PetAgentEvidenceAuthority;
  type: PetAgentEventType;
  safeDetail: string;
}

/** 账本中的最小证据项；authority 明确区分观察与 canonical 控制结果。 */
export interface PetAgentEvidence {
  evidenceId: string;
  seq: number;
  timestamp: string;
  petSessionId: string;
  taskId?: string;
  attemptId?: string;
  source: PetAgentEvidenceSource;
  authority: PetAgentEvidenceAuthority;
  kind: PetAgentEvidenceKind;
  safeSummary: string;
  redactionLevel: "strict";
}

export interface PetAgentCapabilitySnapshot {
  snapshotId: string;
  policy: AgentCapabilityPolicy;
  capturedAt: string;
  sideEffectBudget: 0;
  hostMutationBudget: 0;
}

export interface PetAgentCapabilityDecision {
  capability: AgentCapability;
  permission: AgentCapabilityPermission;
  decision: AgentCapabilityPermission;
  reason: string;
}

export interface PetAgentCapabilityEvaluation {
  decision: AgentCapabilityPermission;
  requestedCapabilities: readonly AgentCapability[];
  decisions: readonly PetAgentCapabilityDecision[];
  reason: string;
}

export interface CreatePetSessionInput {
  sessionId?: string;
  ownerScope: string;
  originScope: string;
  continuityKey?: string;
  channelScope?: string;
}

export interface CreatePetTaskInput {
  taskId?: string;
  petSessionId: string;
  origin: PetSessionOrigin;
  actor: string;
  goal: string;
  requestedCapabilities: readonly AgentCapability[];
  riskClass: PetTaskRiskClass;
  policy?: AgentCapabilityPolicy;
}

export interface CreateRuntimeAttemptInput {
  attemptId?: string;
  taskId: string;
  agentId: string;
  adapterId: string;
  harnessId: PetAgentHarnessId;
  providerRoute?: ModelProviderId;
  nativeSessionId?: string;
  nativeTurnId?: string;
  retryIndex?: number;
  capabilitySnapshotId?: string;
}

export interface RecordPetAgentEvidenceInput {
  petSessionId: string;
  taskId?: string;
  attemptId?: string;
  source: PetAgentEvidenceSource;
  authority: PetAgentEvidenceAuthority;
  kind: PetAgentEvidenceKind;
  safeSummary: string;
  timestamp?: string;
}

export interface RecordPetAgentEventInput {
  petSessionId: string;
  taskId?: string;
  attemptId?: string;
  source: PetAgentEvidenceSource;
  authority: PetAgentEvidenceAuthority;
  type: PetAgentEventType;
  safeDetail: string;
  timestamp?: string;
}

const PET_TASK_TRANSITIONS: Readonly<Record<PetTaskStatus, readonly PetTaskStatus[]>> = {
  created: ["planning", "awaiting-approval", "starting", "cancelled", "rejected", "unknown"],
  planning: ["awaiting-approval", "starting", "cancelled", "rejected", "unknown"],
  "awaiting-approval": ["starting", "cancelled", "rejected", "unknown"],
  starting: ["running", "failed", "timed-out", "cancelled", "unknown"],
  running: ["waiting-input", "cancelling", "succeeded", "failed", "timed-out", "unknown"],
  "waiting-input": ["running", "cancelling", "cancelled", "unknown"],
  cancelling: ["cancelled", "unknown"],
  succeeded: [],
  failed: [],
  "timed-out": [],
  cancelled: [],
  rejected: [],
  unknown: [],
};

const RUNTIME_ATTEMPT_TRANSITIONS: Readonly<Record<RuntimeAttemptStatus, readonly RuntimeAttemptStatus[]>> = {
  created: ["starting", "cancelled", "unknown"],
  starting: ["running", "failed", "timed-out", "cancelled", "unknown"],
  running: ["waiting-input", "succeeded", "failed", "timed-out", "cancelled", "unknown"],
  "waiting-input": ["running", "cancelled", "unknown"],
  succeeded: [],
  failed: [],
  "timed-out": [],
  cancelled: [],
  unknown: [],
};

export const PET_TASK_TERMINAL_STATUSES: readonly PetTaskStatus[] = [
  "succeeded",
  "failed",
  "timed-out",
  "cancelled",
  "rejected",
  "unknown",
];

export const RUNTIME_ATTEMPT_TERMINAL_STATUSES: readonly RuntimeAttemptStatus[] = [
  "succeeded",
  "failed",
  "timed-out",
  "cancelled",
  "unknown",
];

export function canTransitionPetTask(from: PetTaskStatus, to: PetTaskStatus): boolean {
  return PET_TASK_TRANSITIONS[from].includes(to);
}

export function canTransitionRuntimeAttempt(from: RuntimeAttemptStatus, to: RuntimeAttemptStatus): boolean {
  return RUNTIME_ATTEMPT_TRANSITIONS[from].includes(to);
}

export function isPetTaskTerminal(status: PetTaskStatus): boolean {
  return PET_TASK_TERMINAL_STATUSES.includes(status);
}

export function isRuntimeAttemptTerminal(status: RuntimeAttemptStatus): boolean {
  return RUNTIME_ATTEMPT_TERMINAL_STATUSES.includes(status);
}
