import { defaultAgentCapabilityPolicy, type AgentCapability, type AgentConfig } from "../../agents/types";
import { PetAgentCore } from "./PetAgentCore";
import type { PetTaskStatus, RuntimeAttemptStatus } from "./petAgentCoreTypes";
import { DESKTOP_COMMAND_CAPABILITIES, type DesktopCommandApproval, type DesktopCommandCancel, type DesktopCommandFeedback, type DesktopCommandRequest, type DesktopCommandResult } from "./petAgentDesktopCommandTypes";

const MAX_TEXT = 2_000;
const MAX_RESULT = 2_000;
const MAX_TASKS = 64;
const SECRET = /(bearer\s+|api[_-]?key|token|cookie|secret|password)\s*[:=]?\s*[^\s,;]+|\bsk-[A-Za-z0-9_-]+\b/gi;
const ABSOLUTE_PATH = /(?:[A-Za-z]:[\\/]|\\\\)[^\r\n\s]+/g;

export interface PetAgentDesktopCommandOptions {
  getActiveAgent: () => AgentConfig | null;
  generateReadOnly: (input: { agent: AgentConfig; instruction: string; conversationId: string; signal: AbortSignal }) => Promise<unknown>;
  now?: () => Date;
  core?: PetAgentCore;
  timeoutMs?: number;
}

function clean(value: unknown, max = MAX_RESULT): string {
  let text = typeof value === "string" ? value : value instanceof Error ? value.message : String(value ?? "");
  text = text.replace(SECRET, "$1[redacted]").replace(ABSOLUTE_PATH, "[path-redacted]");
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ").trim().slice(0, max);
}

export class PetAgentDesktopCommandService {
  private readonly core: PetAgentCore;
  private readonly now: () => Date;
  private readonly sessions = new Map<string, { taskId: string; usedApproval: boolean }>();
  private readonly activeRuns = new Map<string, { attemptId: string; controller: AbortController; settle: (kind: "cancel") => void }>();
  private readonly listeners = new Set<(feedback: DesktopCommandFeedback) => void>();

  public constructor(private readonly options: PetAgentDesktopCommandOptions) {
    this.core = options.core ?? new PetAgentCore();
    this.now = options.now ?? (() => new Date());
  }

  public submit(raw: unknown): DesktopCommandResult {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return this.invalid("命令请求无效");
    const request = raw as Partial<DesktopCommandRequest>;
    if (typeof request.text !== "string" || !request.text.trim() || request.text.length > MAX_TEXT) return this.invalid("命令文本无效或过长");
    if (request.requestId !== undefined && (typeof request.requestId !== "string" || request.requestId.length > 128)) return this.invalid("requestId 无效");
    if (this.sessions.size >= MAX_TASKS) return this.invalid("桌面任务容量已达上限");
    const session = this.core.createSession({ ownerScope: "desktop", originScope: "desktop", channelScope: "desktop", continuityKey: request.requestId });
    const text = request.text.trim();
    const requested: readonly AgentCapability[] = /\b(shell|command|execute|write|delete|remove|process|network|send|message|kill|terminal)\b|命令|执行|写入|删除|进程|网络|发送/i.test(text)
      ? ["shell.exec"]
      : /\b(file|path)\b|文件|路径/i.test(text) ? [...DESKTOP_COMMAND_CAPABILITIES, "file.read"] : DESKTOP_COMMAND_CAPABILITIES;
    const task = this.core.createTask({ petSessionId: session.sessionId, origin: "desktop", actor: "desktop-user", goal: text, requestedCapabilities: requested, riskClass: "read", policy: defaultAgentCapabilityPolicy() });
    this.sessions.set(session.sessionId, { taskId: task.taskId, usedApproval: false });
    if (task.status === "rejected") return this.finish(task.taskId, session.sessionId, "rejected", "只读命令能力未获允许");
    if (task.status === "awaiting-approval") return this.finish(task.taskId, session.sessionId, "awaiting-approval", "需要人工确认", undefined, true);
    return this.run(task.taskId, session.sessionId, text);
  }

  public approve(raw: unknown): DesktopCommandResult {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return this.invalid("确认请求无效");
    const approval = raw as Partial<DesktopCommandApproval>;
    if (approval.approved !== true || typeof approval.taskId !== "string" || typeof approval.sessionId !== "string") return this.invalid("确认请求无效");
    const entry = this.sessions.get(approval.sessionId);
    const task = this.core.getTask(approval.taskId);
    if (!entry || entry.taskId !== approval.taskId || entry.usedApproval || !task || task.petSessionId !== approval.sessionId) return this.invalid("确认已拒绝");
    try {
      const approved = this.core.approveTask(task.taskId);
      entry.usedApproval = true;
      return this.run(approved.taskId, approval.sessionId, approved.goal);
    } catch { return this.invalid("确认已拒绝"); }
  }

  public cancel(raw: unknown): DesktopCommandResult {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return this.invalid("取消请求无效");
    const request = raw as Partial<DesktopCommandCancel>;
    if (typeof request.taskId !== "string" || typeof request.sessionId !== "string") return this.invalid("取消请求无效");
    const entry = this.sessions.get(request.sessionId);
    const task = this.core.getTask(request.taskId);
    if (!entry || entry.taskId !== request.taskId || !task || task.petSessionId !== request.sessionId) return this.invalid("取消已拒绝");
    if (task.status === "awaiting-approval") return this.finish(task.taskId, request.sessionId, "cancelled", "桌面命令已取消");
    const active = this.activeRuns.get(task.taskId);
    if (!active || !["starting", "running", "waiting-input"].includes(task.status)) return this.invalid("任务当前不可取消");
    try {
      this.core.transitionTask(task.taskId, "cancelling", "桌面命令取消中");
      active.settle("cancel");
      const feedback = this.feedback(task.taskId, request.sessionId, "cancelled", "桌面命令已取消", "cancelled");
      return { ok: true, taskId: task.taskId, sessionId: request.sessionId, feedback };
    } catch { return this.invalid("取消已拒绝"); }
  }

  public subscribe(listener: (feedback: DesktopCommandFeedback) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }

  private run(taskId: string, sessionId: string, instruction: string): DesktopCommandResult {
    let agent: AgentConfig | null;
    try {
      agent = this.options.getActiveAgent();
    } catch (error) {
      return this.finish(taskId, sessionId, "failed", `当前 Agent 不可用：${clean(error, 160)}`);
    }
    if (!agent || !agent.enabled || agent.agentCardVisible === false || (agent.provider !== "claude" && agent.provider !== "codex")) return this.finish(taskId, sessionId, "failed", "当前 Agent 不可用");
    let attemptId = "";
    try {
      const task = this.core.getTask(taskId);
      if (task?.status === "created") this.core.transitionTask(taskId, "starting");
      const attempt = this.core.createRuntimeAttempt({ taskId, agentId: agent.id, adapterId: "existing-generate-reply", harnessId: "existing", providerRoute: agent.provider === "codex" ? "ccs" : "api" });
      attemptId = attempt.attemptId;
      this.core.transitionRuntimeAttempt(attemptId, "starting");
      this.core.transitionTask(taskId, "running");
      this.core.transitionRuntimeAttempt(attemptId, "running");
      const controller = new AbortController();
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settle = (kind: "cancel" | "timeout" | "success" | "empty" | "failure", raw?: unknown) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        this.activeRuns.delete(taskId);
        if (kind === "cancel") {
          controller.abort();
          this.core.transitionRuntimeAttempt(attemptId, "cancelled", "桌面命令已取消");
          this.core.transitionTask(taskId, "cancelled", "桌面命令已取消");
          this.emit(this.feedback(taskId, sessionId, "cancelled", "桌面命令已取消", "cancelled"));
          return;
        }
        if (kind === "success" || kind === "empty") {
          const result = clean(raw);
          if (!result) {
            this.core.recordRuntimeEvidence({ petSessionId: sessionId, taskId, attemptId, kind: "runtime-result", safeSummary: "Runtime 返回空结果" });
            this.core.transitionRuntimeAttempt(attemptId, "failed", "空结果");
            this.finish(taskId, sessionId, "failed", "Runtime 返回空结果", "failed");
            return;
          }
          this.core.recordRuntimeEvidence({ petSessionId: sessionId, taskId, attemptId, kind: "runtime-result", safeSummary: result });
          this.core.transitionRuntimeAttempt(attemptId, "succeeded");
          this.core.transitionTask(taskId, "succeeded");
          this.emit(this.feedback(taskId, sessionId, "succeeded", "只读命令已完成", "succeeded", result));
          return;
        }
        const timedOut = kind === "timeout";
        const detail = timedOut ? "Runtime 超时" : `Runtime 失败：${clean(raw, 240)}`;
        this.core.recordRuntimeEvidence({ petSessionId: sessionId, taskId, attemptId, kind: "runtime-result", safeSummary: detail });
        this.core.transitionRuntimeAttempt(attemptId, timedOut ? "timed-out" : "failed", detail);
        this.finish(taskId, sessionId, timedOut ? "timed-out" : "failed", detail, timedOut ? "timed-out" : "failed");
      };
      this.activeRuns.set(taskId, { attemptId, controller, settle: (kind) => settle(kind) });
      const runtime = Promise.resolve().then(() => {
        if (settled || controller.signal.aborted) return undefined;
        return this.options.generateReadOnly({ agent, instruction, conversationId: `desktop:${sessionId}`, signal: controller.signal });
      });
      timer = setTimeout(() => settle("timeout"), Math.max(100, this.options.timeoutMs ?? 30_000));
      void runtime.then((value) => settle("success", value), (error) => settle("failure", error));
      return this.feedbackResult(this.feedback(taskId, sessionId, "running", "只读命令正在执行", "running"));
    } catch (error) {
      if (attemptId) { try { this.core.transitionRuntimeAttempt(attemptId, "failed", "Runtime 启动失败"); } catch { /* terminal guard */ } }
      return this.finish(taskId, sessionId, "failed", `无法启动只读 Runtime：${clean(error, 240)}`, attemptId ? "failed" : undefined);
    }
  }

  private finish(taskId: string, sessionId: string, status: PetTaskStatus, detail: string, attemptStatus?: RuntimeAttemptStatus, approvalRequired = false): DesktopCommandResult {
    const task = this.core.getTask(taskId);
    if (task && task.status !== status) { try { this.core.transitionTask(taskId, status, detail); } catch { /* terminal guard */ } }
    return this.feedbackResult(this.feedback(taskId, sessionId, status, detail, attemptStatus, undefined, approvalRequired));
  }
  private feedback(taskId: string, sessionId: string, status: PetTaskStatus, detail: string, attemptStatus?: RuntimeAttemptStatus, result?: string, approvalRequired = false): DesktopCommandFeedback { return { taskId, sessionId, status, attemptStatus, detail: clean(detail, 240), result: result ? clean(result) : undefined, approvalRequired: approvalRequired || undefined, timestamp: this.now().toISOString() }; }
  private feedbackResult(feedback: DesktopCommandFeedback): DesktopCommandResult { this.emit(feedback); return { ok: !["rejected", "failed"].includes(feedback.status), taskId: feedback.taskId || undefined, sessionId: feedback.sessionId || undefined, feedback }; }
  private emit(feedback: DesktopCommandFeedback): void { for (const listener of this.listeners) { try { listener({ ...feedback }); } catch { /* subscriber isolation */ } } }
  private invalid(detail: string): DesktopCommandResult { return { ok: false, feedback: this.feedback("", "", "rejected", detail) }; }
}
