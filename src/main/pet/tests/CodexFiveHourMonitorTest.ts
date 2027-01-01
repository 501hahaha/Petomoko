import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentConfig } from "../../../agents/types";
import type { PetSettings } from "../../../settings/types";
import { defaultPetPerceptionSettings } from "../../../settings/types";
import type { CodexRateLimitObservation } from "../codexRateLimit";
import {
  CODEX_FIVE_HOUR_WINDOW_MINUTES,
  parseCodexRateLimitObservation,
} from "../codexRateLimit";
import { CodexRolloutWatcher } from "../CodexRolloutWatcher";
import {
  CodexFiveHourMonitor,
  formatCodexFiveHourNotice,
  matchCodexFiveHourCommand,
  resolveCodexFiveHourPolicy,
  type CodexFiveHourMonitorTarget,
} from "../CodexFiveHourMonitor";

const BASE_TIME = Date.parse("2026-10-27T12:00:00.000Z");
const HOUR = 60 * 60_000;

function codexSettings(overrides: Partial<AgentConfig> = {}, permission: PetSettings["agentPermissionPolicy"] = "allow-tools"): PetSettings {
  const config: AgentConfig = {
    id: "codex",
    displayName: "Codex",
    provider: "codex",
    protocol: "codex-cli",
    command: "codex",
    args: "",
    workingDirectory: "",
    enabled: true,
    agentCardVisible: true,
    codexFiveHourMonitorEnabled: true,
    ...overrides,
  };
  return {
    petPerception: defaultPetPerceptionSettings(),
    agentConfigs: [config],
    codexSandboxMode: "workspace-write",
    agentPermissionPolicy: permission,
  } as unknown as PetSettings;
}

function target(): CodexFiveHourMonitorTarget {
  return {
    channelId: "qq:account-1",
    platform: "qq",
    botAccountId: "qq-account-1",
    conversationId: "direct-conversation",
    conversationType: "direct",
    messageId: "message-1",
  };
}

function observation(overrides: Partial<CodexRateLimitObservation> = {}): CodexRateLimitObservation {
  return {
    sessionId: "thread-1",
    surface: "vscode",
    displayName: "Codex · VS Code",
    isRoot: true,
    workspaceLabel: "ProjectAlpha",
    workspacePath: "C:\\work\\ProjectAlpha",
    usedPercent: 100,
    windowMinutes: CODEX_FIVE_HOUR_WINDOW_MINUTES,
    resetsAt: new Date(BASE_TIME + HOUR).toISOString(),
    rateLimitReached: true,
    observedAt: new Date(BASE_TIME - 5_000).toISOString(),
    ...overrides,
  };
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function runMonitorSelfTest(): Promise<void> {
  await testParserAndCommandHelpers();
  await testArmsAndNotifiesAtReset();
  await testAutoContinueResumesImmediately();
  await testIgnoresOtherWindowsAndIncompleteLimits();
  await testDedupesOneWindowAcrossThreads();
  await testManualReplyAndScope();
  await testDisabledAndStaleObservationsDoNotArm();
  await testResumeFailureKeepsPendingRetry();
  await testActiveWriterFailureExplainsVsCode();
  await testCancelAndExpiry();
  await testRolloutWatcherIntegration();
}

async function testParserAndCommandHelpers(): Promise<void> {
  const parsed = parseCodexRateLimitObservation({
    sessionId: "thread-1",
    surface: "vscode",
    displayName: "Codex · VS Code",
    isRoot: true,
    workspacePath: "C:\\work\\ProjectAlpha",
    observedAt: new Date(BASE_TIME).toISOString(),
    rateLimits: {
      primary: { used_percent: 100, window_minutes: 300, resets_at: 1_793_119_791 },
      rate_limit_reached_type: "primary",
    },
  });
  assert.ok(parsed, "expected a parsed 5-hour observation");
  assert.equal(parsed?.rateLimitReached, true);
  assert.equal(parsed?.windowMinutes, 300);
  assert.ok(parsed?.resetsAt.startsWith("2026-10-"), `unexpected reset: ${parsed?.resetsAt}`);

  assert.deepEqual(matchCodexFiveHourCommand("继续"), { kind: "continue" });
  assert.deepEqual(matchCodexFiveHourCommand("请继续吧"), { kind: "continue" });
  assert.deepEqual(matchCodexFiveHourCommand("继续 ABC123"), { kind: "continue", code: "ABC123" });
  assert.deepEqual(matchCodexFiveHourCommand("ABC123"), { kind: "continue", code: "ABC123" });
  assert.deepEqual(matchCodexFiveHourCommand("取消"), { kind: "cancel" });
  assert.equal(matchCodexFiveHourCommand("继续帮我改登录页"), null);
  assert.equal(matchCodexFiveHourCommand("今天继续做"), null);

  const notice = formatCodexFiveHourNotice({
    agentLabel: "Codex · VS Code",
    workspaceLabel: "ProjectAlpha",
    workspacePath: "C:\\work\\ProjectAlpha",
    threadId: "01a17dad-8af4",
    resetsAt: new Date(BASE_TIME + HOUR).toISOString(),
    code: "ABC123",
    autoContinue: false,
    additionalSessions: 1,
  });
  assert.ok(notice.includes("ProjectAlpha"));
  assert.ok(notice.includes("ABC123"));
  assert.ok(notice.includes("另有 1 个"));
  assert.ok(notice.length <= 700);
}

interface Harness {
  monitor: CodexFiveHourMonitor;
  settings: PetSettings;
  texts: Array<{ target: CodexFiveHourMonitorTarget; text: string }>;
  media: string[];
  resumes: Array<{ threadId: string; workspacePath: string; prompt: string }>;
  advanceBy: (ms: number) => Promise<void>;
  setResumeResult: (ok: boolean, detail?: string) => void;
  setSettings: (next: PetSettings) => void;
  pendingTimers: () => number;
}

function createHarness(options: { settings?: PetSettings; codes?: string[] } = {}): Harness {
  let now = BASE_TIME;
  let settings = options.settings ?? codexSettings();
  const codes = options.codes ?? ["ABC123", "DEF456", "GHI789"];
  let codeIndex = 0;
  let resumeOk = true;
  let resumeDetail = "会话不存在";
  const timers = new Map<number, { at: number; callback: () => void }>();
  let timerId = 0;
  const texts: Array<{ target: CodexFiveHourMonitorTarget; text: string }> = [];
  const media: string[] = [];
  const resumes: Harness["resumes"] = [];

  const monitor = new CodexFiveHourMonitor({
    getSettings: () => settings,
    getTargets: () => [target()],
    deliverText: async (entry, text) => {
      texts.push({ target: entry, text });
      return true;
    },
    deliverMedia: async (_entry, path) => {
      media.push(path);
      return true;
    },
    captureScreenshot: async () => "C:\\temp\\codex-shot.png",
    isWorkspaceAvailable: () => true,
    resume: async (request) => {
      resumes.push(request);
      return resumeOk ? { ok: true, detail: "已发送继续" } : { ok: false, detail: resumeDetail };
    },
    now: () => now,
    schedule: (callback, delayMs) => {
      timerId += 1;
      timers.set(timerId, { at: now + delayMs, callback });
      return timerId as unknown as ReturnType<typeof setTimeout>;
    },
    cancel: (handle) => {
      timers.delete(handle as unknown as number);
    },
    generateCode: () => codes[Math.min(codeIndex++, codes.length - 1)] ?? "ABC123",
    log: () => undefined,
  });
  monitor.setSettings(settings);

  return {
    monitor,
    get settings() {
      return settings;
    },
    texts,
    media,
    resumes,
    advanceBy: async (ms: number) => {
      now += ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= now)
          .sort((left, right) => left[1].at - right[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        due[1].callback();
        await flush();
      }
    },
    setResumeResult: (ok: boolean, detail?: string) => {
      resumeOk = ok;
      if (detail !== undefined) resumeDetail = detail;
    },
    setSettings: (next: PetSettings) => {
      settings = next;
      monitor.setSettings(next);
    },
    pendingTimers: () => timers.size,
  };
}

async function testArmsAndNotifiesAtReset(): Promise<void> {
  const harness = createHarness();
  harness.monitor.observeRateLimit(observation());
  assert.equal(harness.texts.length, 0, "must not notify before the reset time");
  assert.equal(harness.pendingTimers(), 1);
  await harness.advanceBy(HOUR + 30_000);
  assert.equal(harness.texts.length, 1, "expected one notice");
  assert.ok(harness.texts[0]?.text.includes("Codex 5 小时额度已重置"));
  assert.ok(harness.texts[0]?.text.includes("ProjectAlpha"));
  assert.ok(harness.texts[0]?.text.includes("ABC123"));
  assert.deepEqual(harness.media, ["C:\\temp\\codex-shot.png"]);
  assert.equal(harness.resumes.length, 0, "manual mode must wait for a Bot reply");
  assert.equal(harness.pendingTimers(), 0);

  harness.monitor.observeRateLimit(observation());
  await harness.advanceBy(1_000);
  assert.equal(harness.texts.length, 1, "a repeated observation must not re-notify the same window");
  assert.equal(harness.pendingTimers(), 0);
}

async function testAutoContinueResumesImmediately(): Promise<void> {
  const harness = createHarness({ settings: codexSettings({ codexFiveHourAutoContinue: true }) });
  harness.monitor.observeRateLimit(observation());
  await harness.advanceBy(HOUR + 30_000);
  assert.equal(harness.resumes.length, 1);
  assert.equal(harness.resumes[0]?.threadId, "thread-1");
  assert.equal(harness.resumes[0]?.workspacePath, "C:\\work\\ProjectAlpha");
  assert.equal(harness.resumes[0]?.prompt, "继续");
  assert.ok(harness.texts.at(-1)?.text.includes("提交「继续」"));
}

async function testIgnoresOtherWindowsAndIncompleteLimits(): Promise<void> {
  const weekly = createHarness();
  weekly.monitor.observeRateLimit(observation({ windowMinutes: 10_080 }));
  assert.equal(weekly.pendingTimers(), 0, "weekly window must not arm");

  const incomplete = createHarness();
  incomplete.monitor.observeRateLimit(observation({ usedPercent: 99, rateLimitReached: false }));
  assert.equal(incomplete.pendingTimers(), 0, "99% without a reached marker must not arm");

  const child = createHarness();
  child.monitor.observeRateLimit(observation({ isRoot: false }));
  assert.equal(child.pendingTimers(), 0, "child rollouts must not arm");

  const noWorkspace = createHarness();
  noWorkspace.monitor.observeRateLimit(observation({ workspacePath: undefined }));
  assert.equal(noWorkspace.pendingTimers(), 0, "missing workspace must not arm");

  const past = createHarness();
  past.monitor.observeRateLimit(observation({ resetsAt: new Date(BASE_TIME - HOUR).toISOString() }));
  assert.equal(past.pendingTimers(), 0, "past reset must not arm");

  const justPassed = createHarness();
  justPassed.monitor.observeRateLimit(observation({ resetsAt: new Date(BASE_TIME - 60_000).toISOString() }));
  assert.equal(justPassed.pendingTimers(), 0, "a reset that already passed must not replay after restart");

  const outOfOrder = createHarness();
  outOfOrder.monitor.observeRateLimit(observation({ observedAt: new Date(BASE_TIME - 1_000).toISOString() }));
  assert.equal(outOfOrder.pendingTimers(), 1);
  outOfOrder.monitor.observeRateLimit(observation({
    usedPercent: 90,
    rateLimitReached: false,
    observedAt: new Date(BASE_TIME - 60_000).toISOString(),
  }));
  assert.equal(outOfOrder.pendingTimers(), 1, "an older record must not roll back a newer armed window");
}

async function testDedupesOneWindowAcrossThreads(): Promise<void> {
  const harness = createHarness();
  harness.monitor.observeRateLimit(observation());
  harness.monitor.observeRateLimit(observation({
    sessionId: "thread-2",
    workspaceLabel: "ProjectBeta",
    workspacePath: "C:\\work\\ProjectBeta",
    observedAt: new Date(BASE_TIME - 1_000).toISOString(),
  }));
  assert.equal(harness.pendingTimers(), 1, "one upstream window must own one timer");
  await harness.advanceBy(HOUR + 30_000);
  assert.equal(harness.texts.length, 1, "one notice per window");
  assert.ok(harness.texts[0]?.text.includes("另有 1 个"));
}

async function testManualReplyAndScope(): Promise<void> {
  const harness = createHarness();
  harness.monitor.observeRateLimit(observation());
  await harness.advanceBy(HOUR + 30_000);

  const wrongScope = harness.monitor.handleReply({
    platform: "qq",
    botAccountId: "qq-account-1",
    conversationId: "other-conversation",
    text: "继续",
  });
  assert.equal(wrongScope.handled, false);

  const reply = harness.monitor.handleReply({
    platform: "qq",
    botAccountId: "qq-account-1",
    conversationId: "direct-conversation",
    text: "继续 ABC123",
  });
  assert.equal(reply.handled, true);
  await flush();
  assert.equal(harness.resumes.length, 1);
  assert.equal(harness.resumes[0]?.threadId, "thread-1");
}

async function testDisabledAndStaleObservationsDoNotArm(): Promise<void> {
  const disabled = createHarness({ settings: codexSettings({ codexFiveHourMonitorEnabled: false }) });
  disabled.monitor.observeRateLimit(observation());
  assert.equal(disabled.pendingTimers(), 0);
  assert.equal(resolveCodexFiveHourPolicy(disabled.settings).enabled, false);

  const stale = createHarness();
  stale.monitor.observeRateLimit(observation({ observedAt: new Date(BASE_TIME - 10 * HOUR).toISOString() }));
  assert.equal(stale.pendingTimers(), 0, "stale rollout history must not arm");

  const enabled = createHarness();
  enabled.monitor.observeRateLimit(observation());
  assert.equal(enabled.pendingTimers(), 1);
  enabled.setSettings(codexSettings({ codexFiveHourMonitorEnabled: false }));
  assert.equal(enabled.pendingTimers(), 0, "disabling must cancel the armed timer");
}

async function testResumeFailureKeepsPendingRetry(): Promise<void> {
  const harness = createHarness({ settings: codexSettings({ codexFiveHourAutoContinue: true }) });
  harness.setResumeResult(false);
  harness.monitor.observeRateLimit(observation());
  await harness.advanceBy(HOUR + 30_000);
  assert.equal(harness.resumes.length, 1);
  assert.ok(harness.texts.at(-1)?.text.includes("无法继续"));

  harness.setResumeResult(true);
  const retry = harness.monitor.handleReply({
    platform: "qq",
    botAccountId: "qq-account-1",
    conversationId: "direct-conversation",
    text: "继续 ABC123",
  });
  assert.equal(retry.handled, true);
  await flush();
  assert.equal(harness.resumes.length, 2);
  assert.ok(harness.texts.at(-1)?.text.includes("提交「继续」"));
}

async function testActiveWriterFailureExplainsVsCode(): Promise<void> {
  const harness = createHarness({ settings: codexSettings({ codexFiveHourAutoContinue: true }) });
  harness.setResumeResult(false, "thread 01a17dad already has an active writer");
  harness.monitor.observeRateLimit(observation());
  await harness.advanceBy(HOUR + 30_000);
  const text = harness.texts.at(-1)?.text ?? "";
  assert.ok(text.includes("VS Code 仍持有"), "active writer must be explained as a VS Code-owned session");
  assert.ok(text.includes("没有打断"), "the message must state that the pet did not interrupt");
  assert.ok(text.includes("继续 ABC123"), "the message must keep the retry path");
  assert.equal(harness.resumes.length, 1);
}

async function testCancelAndExpiry(): Promise<void> {
  const harness = createHarness();
  harness.monitor.observeRateLimit(observation());
  await harness.advanceBy(HOUR + 30_000);
  const cancel = harness.monitor.handleReply({
    platform: "qq",
    botAccountId: "qq-account-1",
    conversationId: "direct-conversation",
    text: "取消 ABC123",
  });
  assert.equal(cancel.handled, true);
  const afterCancel = harness.monitor.handleReply({
    platform: "qq",
    botAccountId: "qq-account-1",
    conversationId: "direct-conversation",
    text: "继续 ABC123",
  });
  assert.equal(afterCancel.handled, false);

  const expiring = createHarness();
  expiring.monitor.observeRateLimit(observation());
  await expiring.advanceBy(HOUR + 30_000);
  await expiring.advanceBy(13 * HOUR);
  const expired = expiring.monitor.handleReply({
    platform: "qq",
    botAccountId: "qq-account-1",
    conversationId: "direct-conversation",
    text: "继续 ABC123",
  });
  assert.equal(expired.handled, false);
}

async function testRolloutWatcherIntegration(): Promise<void> {
  const sessionsDir = mkdtempSync(join(tmpdir(), "codex-five-hour-watcher-"));
  const sessionId = "01a17dad-8af4-78d1-8745-764265792e39";
  const dayDirectory = join(sessionsDir, "2026", "10", "27");
  mkdirSync(dayDirectory, { recursive: true });
  const rolloutFile = join(dayDirectory, "rollout-fixture.jsonl");
  const resetEpochSeconds = Math.floor((BASE_TIME + HOUR) / 1_000);
  const lines = [
    JSON.stringify({
      timestamp: new Date(BASE_TIME - 60_000).toISOString(),
      type: "session_meta",
      payload: {
        id: sessionId,
        session_id: sessionId,
        cwd: "C:\\work\\ProjectAlpha",
        source: "vscode",
        originator: "codex_vscode",
        timestamp: new Date(BASE_TIME - 60_000).toISOString(),
      },
    }),
    JSON.stringify({
      timestamp: new Date(BASE_TIME - 5_000).toISOString(),
      type: "event_msg",
      payload: {
        type: "token_count",
        rate_limits: {
          primary: { used_percent: 100, window_minutes: 300, resets_at: resetEpochSeconds },
          rate_limit_reached_type: null,
        },
      },
    }),
  ];
  writeFileSync(rolloutFile, `${lines.join("\n")}\n`, "utf8");

  const harness = createHarness();
  const observations: CodexRateLimitObservation[] = [];
  const watcher = new CodexRolloutWatcher({
    sessionsDir,
    scanIntervalMs: 25,
    onEvent: () => undefined,
    onRateLimit: (observation) => {
      observations.push(observation);
      harness.monitor.observeRateLimit(observation);
    },
  });
  try {
    watcher.start();
    const deadline = Date.now() + 5_000;
    while (observations.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(observations.length, 1, "expected one rate-limit observation from the fixture rollout");
    assert.equal(observations[0]?.windowMinutes, 300);
    assert.equal(observations[0]?.usedPercent, 100);
    assert.equal(observations[0]?.workspacePath, "C:\\work\\ProjectAlpha");
    assert.equal(observations[0]?.sessionId, sessionId);
    assert.equal(harness.pendingTimers(), 1, "the monitor must arm from the watcher observation");
  } finally {
    watcher.stop();
    rmSync(sessionsDir, { recursive: true, force: true });
  }
}

runMonitorSelfTest()
  .then(() => {
    console.log("Codex 5-hour monitor self-test passed");
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
