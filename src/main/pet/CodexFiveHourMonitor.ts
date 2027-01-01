import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import type { AgentExternalSurface } from "./perceptionTypes";
import type { AgentConfig } from "../../agents/types";
import type { PetSettings } from "../../settings/types";import type { BotPlatform } from "../channels/types";
import { CODEX_FIVE_HOUR_WINDOW_MINUTES, type CodexRateLimitObservation } from "./codexRateLimit";
import { workspaceLabelFromPath } from "./taskNotificationFormatter";

const RESET_GRACE_MS = 5 * 60_000;
const RESET_DELAY_MS = 15_000;
const MAX_OBSERVATION_AGE_MS = 6 * 60 * 60_000;
const MAX_TIMER_DELAY_MS = 2_147_000_000;
const MAX_ARMED_WINDOWS = 8;
const MAX_PENDING_RESUMES = 8;
const MAX_NOTIFIED_WINDOWS = 64;
const PENDING_TTL_MS = 12 * 60 * 60_000;
const NOTICE_MAX_LENGTH = 700;
const WORKSPACE_DISPLAY_MAX_LENGTH = 200;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

type TimerHandle = ReturnType<typeof setTimeout>;

/** Structurally compatible with the main process's Agent task-notification target. */
export interface CodexFiveHourMonitorTarget {
  channelId: string;
  platform: BotPlatform;
  botAccountId?: string;
  accountId?: string;
  conversationId: string;
  conversationType: "direct" | "group" | "channel";
  messageId: string;
  contextToken?: string;
}

export interface CodexFiveHourPolicy {
  enabled: boolean;
  autoContinue: boolean;
  agentId: string;
  canExecuteTools: boolean;
}

export interface CodexFiveHourResumeRequest {
  threadId: string;
  workspacePath: string;
  prompt: string;
}

export interface CodexFiveHourResumeReply {
  handled: boolean;
  reply?: string;
}

export interface CodexFiveHourReplyInput {
  platform: BotPlatform;
  channelId?: string;
  botAccountId?: string;
  accountId?: string;
  conversationId: string;
  text: string;
}

export interface CodexFiveHourMonitorDependencies {
  getSettings: () => PetSettings;
  getTargets: () => CodexFiveHourMonitorTarget[];
  deliverText: (target: CodexFiveHourMonitorTarget, text: string) => Promise<boolean>;
  deliverMedia?: (target: CodexFiveHourMonitorTarget, path: string, caption: string) => Promise<boolean>;
  captureScreenshot?: () => Promise<string | null>;
  /** Best-effort removal of the temporary screenshot after delivery attempts. */
  cleanupScreenshot?: (path: string) => void | Promise<void>;
  /** Main-process filesystem check; tests inject a deterministic result. */
  isWorkspaceAvailable?: (path: string) => boolean;
  resume: (request: CodexFiveHourResumeRequest) => Promise<{ ok: boolean; detail: string }>;
  now?: () => number;
  schedule?: (callback: () => void, delayMs: number) => TimerHandle;
  cancel?: (handle: TimerHandle) => void;
  generateCode?: () => string;
  log?: (message: string) => void;
}

interface CodexFiveHourSession {
  threadId: string;
  surface: AgentExternalSurface;
  displayName: string;
  workspaceLabel?: string;
  workspacePath?: string;
  observedAtMs: number;
}

interface ArmedWindow {
  windowKey: string;
  windowMinutes: number;
  resetsAtMs: number;
  sessions: CodexFiveHourSession[];
  timer: TimerHandle | null;
  notified: boolean;
}

export interface PendingCodexResume {
  code: string;
  windowKey: string;
  threadId: string;
  agentLabel: string;
  workspaceLabel?: string;
  workspacePath?: string;
  targets: CodexFiveHourMonitorTarget[];
  autoContinue: boolean;
  limitObservedAtMs: number;
  createdAt: number;
  expiresAt: number;
  resuming: boolean;
}

export type CodexFiveHourCommand =
  | { kind: "continue"; code?: string }
  | { kind: "cancel"; code?: string };

/** Resolve the effective monitor policy from the local Agent directory. */
export function resolveCodexFiveHourPolicy(settings: PetSettings): CodexFiveHourPolicy {
  const configs = (settings.agentConfigs ?? []).filter((config): config is AgentConfig =>
    Boolean(config)
    && config.provider === "codex"
    && config.enabled !== false
    && config.agentCardVisible !== false,
  );
  const agent = configs.find((config) => config.codexFiveHourMonitorEnabled === true);
  return {
    enabled: Boolean(agent),
    autoContinue: Boolean(agent?.codexFiveHourAutoContinue),
    agentId: agent?.id ?? "",
    canExecuteTools: settings.agentPermissionPolicy === "allow-tools",
  };
}

/** One upstream five-hour window is shared by every Codex surface/thread. */
export function codexFiveHourWindowKey(observation: Pick<CodexRateLimitObservation, "windowMinutes" | "resetsAt">): string {
  return `${observation.windowMinutes}:${Date.parse(observation.resetsAt)}`;
}

/**
 * Matches only a whole-message command. A sentence such as
 * "继续帮我改登录页" stays an ordinary Agent request.
 */
export function matchCodexFiveHourCommand(text: string): CodexFiveHourCommand | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 32) return null;
  const continueMatch = /^(?:请|麻烦)?\s*(?:继续|continue|resume)(?:吧|一下|运行|继续)?(?:\s+([A-Za-z0-9]{4,8}))?[\s。.!！,，]*$/i.exec(trimmed);
  if (continueMatch) return { kind: "continue", ...(continueMatch[1] ? { code: continueMatch[1].toUpperCase() } : {}) };
  const cancelMatch = /^(?:取消|cancel)(?:\s+([A-Za-z0-9]{4,8}))?[\s。.!！,，]*$/i.exec(trimmed);
  if (cancelMatch) return { kind: "cancel", ...(cancelMatch[1] ? { code: cancelMatch[1].toUpperCase() } : {}) };
  const codeOnly = /^([A-Za-z0-9]{4,8})[\s。.!！,，]*$/.exec(trimmed);
  if (codeOnly) return { kind: "continue", code: codeOnly[1].toUpperCase() };
  return null;
}

function displayPath(path: string): string {
  const normalized = path.trim().replace(/[\\/]+$/, "");
  const home = homedir().trim().replace(/[\\/]+$/, "");
  const display = home && normalized.toLowerCase().startsWith(home.toLowerCase())
    ? `~${normalized.slice(home.length)}`
    : normalized;
  return display.length > WORKSPACE_DISPLAY_MAX_LENGTH ? `…${display.slice(-(WORKSPACE_DISPLAY_MAX_LENGTH - 1))}` : display;
}

/** Bot-visible resume errors must not echo provider stderr paths/credentials. */
function sanitizeResumeDetail(value: string): string {
  return value
    .replace(/\b(bearer|token|api[- ]?key|secret|password)\s*[:=]?\s*[^\s,;]+/gi, "$1: <redacted>")
    .replace(/[A-Za-z]:\\[^\s"'<>]+/g, "<local-path>")
    .replace(/\/(?:Users|home|private|var)\/[^\s"'<>]+/gi, "<local-path>")
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

function formatResetTime(iso: string): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return "已到重置时间";
  try {
    return new Date(time).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" });
  } catch {
    return new Date(time).toISOString().slice(11, 16);
  }
}

export interface CodexFiveHourNoticeInput {
  agentLabel: string;
  workspaceLabel?: string;
  workspacePath?: string;
  threadId: string;
  resetsAt: string;
  code: string;
  autoContinue: boolean;
  additionalSessions?: number;
}

/** Bounded, mobile-friendly notice. It intentionally omits transcripts/tool output. */
export function formatCodexFiveHourNotice(input: CodexFiveHourNoticeInput): string {
  const label = input.workspaceLabel?.trim() || "未记录";
  const additional = Math.max(0, Math.min(4, Math.floor(input.additionalSessions ?? 0)));
  const lines = [
    "⏳ Codex 5 小时额度已重置",
    `来源：${input.agentLabel || "Codex"}`,
    `工作区：${label}`,
    ...(input.workspacePath ? [`路径：${displayPath(input.workspacePath)}`] : []),
    `线程：${input.threadId.replace(/[^A-Za-z0-9]/g, "").slice(0, 8) || "未知"}`,
    `额度窗口已于 ${formatResetTime(input.resetsAt)} 重置。`,
    ...(additional > 0 ? [`另有 ${additional} 个 Codex 会话共用同一窗口。`] : []),
    input.autoContinue
      ? "正在自动发送「继续」，Codex 会在原工作区继续执行。"
      : `回复「继续 ${input.code}」让 Codex 在原工作区继续；回复「取消 ${input.code}」忽略。`,
  ];
  return lines.join("\n").slice(0, NOTICE_MAX_LENGTH);
}

function defaultGenerateCode(): string {
  let code = "";
  for (let index = 0; index < 6; index += 1) {
    code += CODE_ALPHABET[randomBytes(1)[0] % CODE_ALPHABET.length];
  }
  return code;
}

function sessionFromObservation(observation: CodexRateLimitObservation): CodexFiveHourSession {
  const workspaceLabel = observation.workspaceLabel?.trim()
    || workspaceLabelFromPath(observation.workspacePath);
  return {
    threadId: observation.sessionId,
    surface: observation.surface,
    displayName: observation.displayName,
    ...(workspaceLabel ? { workspaceLabel } : {}),
    ...(observation.workspacePath ? { workspacePath: observation.workspacePath } : {}),
    observedAtMs: Date.parse(observation.observedAt),
  };
}

function latestSession(sessions: readonly CodexFiveHourSession[]): CodexFiveHourSession | null {
  return [...sessions].sort((left, right) => right.observedAtMs - left.observedAtMs)[0] ?? null;
}

/**
 * Tracks live Codex five-hour usage windows and one Bot-driven resume flow.
 *
 * It is deliberately Electron-free so its state machine can be tested with an
 * injected clock/timers. All workspace paths and thread ids remain in memory.
 */
export class CodexFiveHourMonitor {
  private readonly armed = new Map<string, ArmedWindow>();
  private readonly pending = new Map<string, PendingCodexResume>();
  private readonly notifiedKeys = new Set<string>();
  private lastObservation: CodexRateLimitObservation | null = null;
  private readonly now: () => number;
  private readonly schedule: (callback: () => void, delayMs: number) => TimerHandle;
  private readonly cancel: (handle: TimerHandle) => void;
  private readonly generateCode: () => string;
  private readonly log: (message: string) => void;

  constructor(private readonly dependencies: CodexFiveHourMonitorDependencies) {
    this.now = dependencies.now ?? (() => Date.now());
    this.schedule = dependencies.schedule ?? ((callback, delayMs) => setTimeout(callback, delayMs));
    this.cancel = dependencies.cancel ?? ((handle) => clearTimeout(handle));
    this.generateCode = dependencies.generateCode ?? defaultGenerateCode;
    this.log = dependencies.log ?? ((message) => console.info(`[CodexFiveHour] ${message}`));
  }

  setSettings(settings: PetSettings): void {
    if (!resolveCodexFiveHourPolicy(settings).enabled) {
      this.cancelAll();
      this.pending.clear();
      return;
    }
    if (this.lastObservation) this.consider(this.lastObservation);
  }

  observeRateLimit(observation: CodexRateLimitObservation): void {
    const observedAtMs = Date.parse(observation.observedAt);
    const previousMs = this.lastObservation ? Date.parse(this.lastObservation.observedAt) : Number.NaN;
    // Rollout files are read in directory order, not global chronological order.
    // Never let an older record roll back a newer window state.
    if (Number.isFinite(observedAtMs) && Number.isFinite(previousMs) && observedAtMs < previousMs - 5_000) return;
    if (!this.lastObservation || (Number.isFinite(observedAtMs) && (!Number.isFinite(previousMs) || observedAtMs >= previousMs))) {
      this.lastObservation = observation;
    }
    this.consider(observation);
  }

  /** Returns handled=false for ordinary messages so normal Agent routing continues. */
  handleReply(input: CodexFiveHourReplyInput): CodexFiveHourResumeReply {
    const policy = resolveCodexFiveHourPolicy(this.dependencies.getSettings());
    if (!policy.enabled) return { handled: false };
    const command = matchCodexFiveHourCommand(input.text);
    if (!command) return { handled: false };
    this.prunePending();
    const code = command.code;
    const matches = [...this.pending.values()].filter((entry) =>
      this.matchesScope(entry, input) && (!code || entry.code.toUpperCase() === code));
    if (matches.length === 0) return { handled: false };

    if (command.kind === "cancel") {
      if (matches.some((entry) => entry.resuming)) {
        return { handled: true, reply: "继续请求正在提交，暂时无法取消；请先在 Codex 中确认。" };
      }
      if (matches.length > 1 && !code) return { handled: true, reply: this.ambiguousReply(matches) };
      for (const match of matches) this.pending.delete(match.code);
      return { handled: true, reply: `已取消 ${matches.map((entry) => entry.code).join(" / ")} 的 Codex 继续请求。` };
    }

    if (matches.length > 1) return { handled: true, reply: this.ambiguousReply(matches) };
    const pending = matches[0]!;
    if (pending.resuming) return { handled: true, reply: "正在让 Codex 继续，请稍候…" };
    if (!policy.canExecuteTools) {
      return { handled: true, reply: "当前 Agent 权限为仅聊天，未发送继续。请切换为允许工具后再试。" };
    }
    if (!pending.workspacePath || !this.workspaceAvailable(pending.workspacePath)) {
      return { handled: true, reply: "该 Codex 会话记录的工作区不可用，未发送继续。" };
    }
    void this.resumePending(pending).catch((error) => {
      this.log(`resume failed before request: ${error instanceof Error ? error.message.slice(0, 120) : "unknown"}`);
    });
    return { handled: true, reply: `收到，正在让「${this.sessionLabel(pending)}」继续…` };
  }

  dispose(): void {
    this.cancelAll();
    this.pending.clear();
    this.lastObservation = null;
  }

  private consider(observation: CodexRateLimitObservation): void {
    const policy = resolveCodexFiveHourPolicy(this.dependencies.getSettings());
    if (!policy.enabled) {
      this.cancelAll();
      return;
    }
    const observedAtMs = Date.parse(observation.observedAt);
    const resetsAtMs = Date.parse(observation.resetsAt);
    const key = codexFiveHourWindowKey(observation);
    if (!Number.isFinite(observedAtMs) || !Number.isFinite(resetsAtMs)) return;
    if (!observation.rateLimitReached) {
      const existing = this.armed.get(key);
      const latest = existing ? latestSession(existing.sessions) : null;
      if (existing && latest && observedAtMs <= latest.observedAtMs) return;
      this.cancelWindow(key);
      this.cancelSupersededWindows(observation.windowMinutes, observedAtMs);
      this.dropPendingForSession(observation.sessionId, observedAtMs);
      return;
    }
    if (!observation.isRoot || observation.windowMinutes !== CODEX_FIVE_HOUR_WINDOW_MINUTES) return;
    const now = this.now();
    if (resetsAtMs <= now) return;
    if (resetsAtMs - now > CODEX_FIVE_HOUR_WINDOW_MINUTES * 60_000 + RESET_GRACE_MS) return;
    if (now - observedAtMs > MAX_OBSERVATION_AGE_MS) return;
    if (!observation.workspacePath || !isAbsolute(observation.workspacePath)) return;
    if (!this.workspaceAvailable(observation.workspacePath)) return;
    if (this.notifiedKeys.has(key)) return;

    this.cancelStaleWindows(observation.windowMinutes, resetsAtMs);
    const session = sessionFromObservation(observation);
    const existing = this.armed.get(key);
    if (existing) {
      existing.sessions = [...existing.sessions.filter((item) => item.threadId !== session.threadId), session]
        .sort((left, right) => right.observedAtMs - left.observedAtMs)
        .slice(0, 4);
      return;
    }

    const delayMs = Math.min(MAX_TIMER_DELAY_MS, Math.max(0, resetsAtMs - now) + RESET_DELAY_MS);
    const armed: ArmedWindow = {
      windowKey: key,
      windowMinutes: observation.windowMinutes,
      resetsAtMs,
      sessions: [session],
      timer: null,
      notified: false,
    };
    this.armed.set(key, armed);
    this.trimArmed();
    armed.timer = this.schedule(() => {
      void this.fire(key).catch((error) => {
        this.log(`window fire failed: ${error instanceof Error ? error.message.slice(0, 120) : "unknown"}`);
      });
    }, delayMs);
    this.log(`armed window=${key} delayMs=${delayMs}`);
  }

  private async fire(windowKey: string): Promise<void> {
    const armed = this.armed.get(windowKey);
    if (!armed || armed.notified) return;
    const now = this.now();
    if (now < armed.resetsAtMs) {
      armed.timer = this.schedule(
        () => {
          void this.fire(windowKey).catch((error) => {
            this.log(`window fire failed: ${error instanceof Error ? error.message.slice(0, 120) : "unknown"}`);
          });
        },
        Math.min(MAX_TIMER_DELAY_MS, armed.resetsAtMs - now + RESET_DELAY_MS),
      );
      return;
    }
    if (armed.timer) {
      this.cancel(armed.timer);
      armed.timer = null;
    }
    const policy = resolveCodexFiveHourPolicy(this.dependencies.getSettings());
    if (!policy.enabled) {
      this.cancelWindow(windowKey);
      return;
    }
    armed.notified = true;
    this.rememberNotified(windowKey);
    const session = latestSession(armed.sessions);
    if (!session) return;
    await this.notify(armed, session, policy, armed.sessions.length - 1);
  }

  private async notify(
    armed: ArmedWindow,
    session: CodexFiveHourSession,
    policy: CodexFiveHourPolicy,
    additionalSessions: number,
  ): Promise<void> {
    const targets = this.dependencies.getTargets()
      .filter((target) => target.conversationType === "direct");
    const code = this.generateCode();
    const notice = formatCodexFiveHourNotice({
      agentLabel: session.displayName,
      ...(session.workspaceLabel ? { workspaceLabel: session.workspaceLabel } : {}),
      ...(session.workspacePath ? { workspacePath: session.workspacePath } : {}),
      threadId: session.threadId,
      resetsAt: new Date(armed.resetsAtMs).toISOString(),
      code,
      autoContinue: policy.autoContinue,
      additionalSessions,
    });

    let pending: PendingCodexResume | null = null;
    let delivered = false;
    if (targets.length > 0) {
      const createdAt = this.now();
      pending = {
        code,
        windowKey: armed.windowKey,
        threadId: session.threadId,
        agentLabel: session.displayName,
        ...(session.workspaceLabel ? { workspaceLabel: session.workspaceLabel } : {}),
        ...(session.workspacePath ? { workspacePath: session.workspacePath } : {}),
        targets,
        autoContinue: policy.autoContinue,
        limitObservedAtMs: session.observedAtMs,
        createdAt,
        expiresAt: Math.min(armed.resetsAtMs + PENDING_TTL_MS, createdAt + PENDING_TTL_MS),
        resuming: false,
      };
      this.pending.set(code, pending);
      this.trimPending();
      // Text first: the notice must not wait for a slow desktop capture.
      for (const target of targets) {
        if (await this.deliverText(target, notice)) delivered = true;
      }
      const screenshot = await this.captureScreenshotSafely();
      if (screenshot) {
        try {
          if (this.dependencies.deliverMedia) {
            for (const target of targets) {
              try {
                await this.dependencies.deliverMedia(target, screenshot, "Codex 任务工作区截图");
              } catch {
                this.log("screenshot delivery failed");
              }
            }
          }
        } finally {
          try {
            await this.dependencies.cleanupScreenshot?.(screenshot);
          } catch {
            this.log("screenshot cleanup failed");
          }
        }
      }
    }
    if (!delivered && pending) this.log(`notice not delivered code=${pending.code}`);
    if (targets.length === 0) this.log("no direct task-notification target; Codex five-hour notice skipped");

    if (policy.autoContinue) {
      await this.resumeSession(session, pending);
    }
  }

  private async resumePending(pending: PendingCodexResume): Promise<void> {
    if (pending.resuming) return;
    await this.resumeSession({
      threadId: pending.threadId,
      surface: "desktop",
      displayName: pending.agentLabel,
      ...(pending.workspaceLabel ? { workspaceLabel: pending.workspaceLabel } : {}),
      ...(pending.workspacePath ? { workspacePath: pending.workspacePath } : {}),
      observedAtMs: pending.limitObservedAtMs,
    }, pending);
  }

  private async resumeSession(
    session: CodexFiveHourSession,
    pending: PendingCodexResume | null,
  ): Promise<void> {
    const policy = resolveCodexFiveHourPolicy(this.dependencies.getSettings());
    if (!policy.enabled) return;
    const label = this.sessionLabel(session);
    if (!policy.canExecuteTools) {
      await this.broadcast(pending, `⚠️ 已到 5 小时额度重置时间，但当前 Agent 权限为仅聊天，未发送继续。${pending ? `可切换权限后回复「继续 ${pending.code}」。` : ""}`);
      return;
    }
    if (!session.workspacePath || !this.workspaceAvailable(session.workspacePath)) {
      await this.broadcast(pending, `⚠️ 无法继续「${label}」：记录的工作区不可用。`);
      return;
    }
    if (pending) pending.resuming = true;
    let result: { ok: boolean; detail: string };
    try {
      result = await this.dependencies.resume({
        threadId: session.threadId,
        workspacePath: session.workspacePath,
        prompt: "继续",
      });
    } catch (error) {
      result = { ok: false, detail: sanitizeResumeDetail(error instanceof Error ? error.message : "未知错误") || "未知错误" };
    } finally {
      if (pending) pending.resuming = false;
    }
    if (result.ok) {
      if (pending) this.pending.delete(pending.code);
      await this.broadcast(pending, `✅ 已恢复「${label}」的原会话并提交「继续」；后续进度以 Codex 实际运行和任务监督为准。`);
    } else {
      const detail = sanitizeResumeDetail(result.detail) || "Codex app-server 请求失败";
      const activeWriter = /active writer|already has an active writer/i.test(detail);
      const timeout = /超时|timeout/i.test(detail);
      await this.broadcast(
        pending,
        activeWriter
          ? `⚠️ VS Code 仍持有「${label}」的 Codex 会话，桌宠没有打断它。请在该 VS Code Codex 面板发送「继续」${pending ? `，或关闭该会话标签后回复「继续 ${pending.code}」` : ""}。`
          : timeout
            ? `⚠️ 提交「继续」超时，可能已经提交，请先在 Codex 中确认，避免重复。${pending ? `（会话码 ${pending.code}）` : ""}`
            : `⚠️ 无法继续「${label}」：${detail}${pending ? `。可稍后回复「继续 ${pending.code}」重试。` : ""}`,
      );
    }
  }

  private async broadcast(pending: PendingCodexResume | null, text: string): Promise<void> {
    if (!pending) return;
    for (const target of pending.targets) await this.deliverText(target, text);
  }

  private async deliverText(target: CodexFiveHourMonitorTarget, text: string): Promise<boolean> {
    try {
      return await this.dependencies.deliverText(target, text);
    } catch {
      return false;
    }
  }

  private async captureScreenshotSafely(): Promise<string | null> {
    if (!this.dependencies.captureScreenshot) return null;
    let timeout: TimerHandle | null = null;
    try {
      return await Promise.race([
        this.dependencies.captureScreenshot(),
        new Promise<null>((resolve) => {
          timeout = setTimeout(() => resolve(null), 10_000);
        }),
      ]);
    } catch {
      this.log("screenshot capture failed");
      return null;
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }

  private workspaceAvailable(path: string): boolean {
    if (!this.dependencies.isWorkspaceAvailable) return true;
    try {
      return this.dependencies.isWorkspaceAvailable(path);
    } catch {
      return false;
    }
  }

  private matchesScope(pending: PendingCodexResume, input: CodexFiveHourReplyInput): boolean {
    return pending.targets.some((target) => {
      if (target.platform !== input.platform || target.conversationId !== input.conversationId) return false;
      if (input.botAccountId && target.botAccountId && input.botAccountId !== target.botAccountId) return false;
      if (!input.botAccountId && input.accountId && target.accountId && input.accountId !== target.accountId) return false;
      return true;
    });
  }

  private ambiguousReply(matches: readonly PendingCodexResume[]): string {
    const codes = matches.slice(0, 4).map((entry) => entry.code).join(" / ");
    return `有 ${matches.length} 个待继续的 Codex 会话，请回复「继续 会话码」：${codes}`;
  }

  private sessionLabel(session: { workspaceLabel?: string; displayName?: string; agentLabel?: string }): string {
    return session.workspaceLabel?.trim() || session.agentLabel?.trim() || session.displayName?.trim() || "Codex";
  }

  private cancelWindow(windowKey: string): void {
    const armed = this.armed.get(windowKey);
    if (!armed) return;
    if (armed.timer) this.cancel(armed.timer);
    this.armed.delete(windowKey);
  }

  /** A rolled window supersedes an older timer for the same window length. */
  private cancelStaleWindows(windowMinutes: number, resetsAtMs: number): void {
    for (const armed of [...this.armed.values()]) {
      if (armed.windowMinutes !== windowMinutes) continue;
      if (armed.resetsAtMs >= resetsAtMs) continue;
      this.cancelWindow(armed.windowKey);
    }
  }

  /** A fresher non-exhausted snapshot proves an older arm is no longer current. */
  private cancelSupersededWindows(windowMinutes: number, observedAtMs: number): void {
    for (const armed of [...this.armed.values()]) {
      if (armed.windowMinutes !== windowMinutes) continue;
      const latest = latestSession(armed.sessions);
      if (latest && latest.observedAtMs >= observedAtMs) continue;
      this.cancelWindow(armed.windowKey);
    }
  }

  private cancelAll(): void {
    for (const key of [...this.armed.keys()]) this.cancelWindow(key);
  }

  private trimArmed(): void {
    while (this.armed.size > MAX_ARMED_WINDOWS) {
      const oldest = [...this.armed.values()].sort((left, right) => left.resetsAtMs - right.resetsAtMs)[0];
      if (!oldest) break;
      this.cancelWindow(oldest.windowKey);
    }
  }

  private trimPending(): void {
    this.prunePending();
    while (this.pending.size > MAX_PENDING_RESUMES) {
      const oldest = [...this.pending.values()].sort((left, right) => left.createdAt - right.createdAt)[0];
      if (!oldest) break;
      this.pending.delete(oldest.code);
    }
  }

  private prunePending(): void {
    const now = this.now();
    for (const [code, pending] of this.pending) {
      if (pending.expiresAt <= now && !pending.resuming) this.pending.delete(code);
    }
    this.trimPendingOnly();
  }

  private trimPendingOnly(): void {
    while (this.pending.size > MAX_PENDING_RESUMES) {
      const oldest = [...this.pending.values()].sort((left, right) => left.createdAt - right.createdAt)[0];
      if (!oldest) break;
      this.pending.delete(oldest.code);
    }
  }

  private dropPendingForSession(sessionId: string, observedAtMs: number): void {
    for (const [code, pending] of this.pending) {
      if (pending.threadId !== sessionId) continue;
      if (pending.limitObservedAtMs > observedAtMs) continue;
      if (pending.resuming) continue;
      this.pending.delete(code);
    }
  }

  private rememberNotified(windowKey: string): void {
    this.notifiedKeys.add(windowKey);
    while (this.notifiedKeys.size > MAX_NOTIFIED_WINDOWS) {
      const oldest = this.notifiedKeys.values().next().value;
      if (!oldest) break;
      this.notifiedKeys.delete(oldest);
    }
  }
}
