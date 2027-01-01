import type { AgentCapability } from "../../agents/types";
import type { PetTaskStatus, RuntimeAttemptStatus } from "./petAgentCoreTypes";

export interface DesktopCommandRequest { text: string; requestId?: string }
export interface DesktopCommandApproval { taskId: string; sessionId: string; approved: true }
export interface DesktopCommandCancel { taskId: string; sessionId: string }
export interface DesktopCommandFeedback {
  taskId: string; sessionId: string; status: PetTaskStatus; attemptStatus?: RuntimeAttemptStatus;
  detail: string; result?: string; approvalRequired?: boolean; timestamp: string;
}
export interface DesktopCommandResult {
  ok: boolean; taskId?: string; sessionId?: string; feedback: DesktopCommandFeedback;
}
export interface DesktopCommandSubscription { subscriptionId: string }
export const DESKTOP_COMMAND_CAPABILITIES: readonly AgentCapability[] = ["agent.status", "thread.read"];
