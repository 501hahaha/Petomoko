import { strict as assert } from "node:assert";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { mock } from "node:test";
import { join } from "node:path";
import { defaultPetPerceptionSettings, type PetSettings } from "../../../settings/types";
import type { AgentControllerStatus } from "../../../agents/types";
import type { AgentEndpoint, AgentTaskNotificationTargetRef } from "../../agents/orchestrationTypes";
import type { BotChannelEvent } from "../../channels/types";
import { botTaskOriginForMessage } from "../../channels/botTaskOrigin";
import { AgentDelegationService, hasExplicitAgentDelegationIntent } from "../../agents/AgentDelegationService";
import { ChannelDeliveryAudit } from "../../channels/deliveryAudit";
import { EventBus } from "../../events/EventBus";
import type { AgentEvent } from "../../events/EventTypes";
import { NotificationManager } from "../../notifications/NotificationManager";
import { ChatHistoryStore } from "../../wechat/chatHistory";
import { WeChatEventLog } from "../../wechat/eventLog";
import { AgentTaskObserver, projectAgentTaskCompletion } from "../AgentTaskObserver";
import { CodexRolloutWatcher } from "../CodexRolloutWatcher";
import { claudeScopeForRelativePath, ClaudeRolloutWatcher, eventForRecord, isClaudeUserPromptRecord } from "../ClaudeRolloutWatcher";
import { AgentPerceptionService } from "../AgentPerceptionService";
import { LongTaskReplyScheduler, type LongTaskReplyRoute } from "../LongTaskReplyScheduler";
import { selectTaskNotificationRoutes } from "../taskNotificationRoutes";
import { isCodexDesktopTask, isCodexDesktopTaskDispatchRequest, isCodexDesktopTaskQuery, shouldUseCodexDesktopTaskStatus } from "../codexDesktopTaskStatus";
import { completionMessageWithChildStatus, countAgentTaskDockActivity, formatBotTaskOriginLabel, hasUnresolvedChildTasks, isAgentTaskDockCardCandidate, isBotOriginControllerTask, normalizeAgentBotTaskOrigin, shouldSendStandaloneBotCompletion, type AgentExternalEvent, type AgentExternalLifecycle, type AgentTaskCompletion, type AgentTaskSnapshot, type PetPerceptionEvent } from "../perceptionTypes";

let eventSequence = 0;

function testSettings(): PetSettings {
  return {
    petPerception: { ...defaultPetPerceptionSettings(), enabled: true },
    activeAgentId: "codex",
    agentConfigs: [],
  } as unknown as PetSettings;
}

function externalEvent(overrides: Partial<AgentExternalEvent> = {}): AgentExternalEvent {
  eventSequence += 1;
  return {
    source: "codex-app-server",
    isSubagent: false,
    surface: "desktop",
    lifecycle: "running",
    eventId: `test-event-${eventSequence}`,
    agentId: "codex",
    displayName: "Codex Desktop",
    sessionId: "session-1",
    taskId: "task-1",
    requestId: "request-1",
    activity: "thinking",
    detail: "test lifecycle",
    ...overrides,
  };
}

function claudeVscodeRootEvent(overrides: Partial<AgentExternalEvent> = {}): AgentExternalEvent {
  eventSequence += 1;
  return {
    source: "claude-hook",
    isSubagent: false,
    taskScope: "root",
    surface: "vscode",
    lifecycle: "running",
    eventId: `claude-event-${eventSequence}`,
    agentId: "claude-vscode",
    displayName: "Claude VS Code",
    sessionId: `claude-session-${eventSequence}`,
    taskId: `claude-turn-${eventSequence}`,
    requestId: `claude-request-${eventSequence}`,
    activity: "thinking",
    detail: "Claude task update",
    occurredAt: new Date().toISOString(),
    ...overrides,
  };
}

function activeTasks(snapshot: AgentTaskSnapshot): AgentTaskSnapshot["tasks"] {
  return snapshot.tasks.filter((task) => task.state === "running" || task.state === "needs-input");
}

function createObserver(endpoints: AgentEndpoint[] = []): AgentTaskObserver {
  const settings = testSettings();
  return new AgentTaskObserver({
    getSettings: () => settings,
    getEndpoints: () => endpoints,
  });
}

/**
 * Whitespace-only test seam: the inactivity TTL is measured against a timestamp the observer
 * stamps internally, so a test cannot age a task through the public surface. Reaching into the
 * private map keeps the production API free of test-only knobs.
 */
function ageExternalTasks(observer: AgentTaskObserver, olderThanMs: number): AgentTaskSnapshot {
  const internals = observer as unknown as {
    externalTasks: Map<string, { lastEventReceivedAt?: number }>;
    buildSnapshot(processes: unknown[]): AgentTaskSnapshot;
  };
  for (const task of internals.externalTasks.values()) {
    task.lastEventReceivedAt = Date.now() - olderThanMs;
  }
  return internals.buildSnapshot([]);
}

function ageClaudeObserverReceipts(observer: AgentTaskObserver, olderThanMs: number): AgentTaskSnapshot {
  const internals = observer as unknown as {
    externalTasks: Map<string, { lastEventReceivedAt?: number }>;
    buildSnapshot(processes: unknown[]): AgentTaskSnapshot;
  };
  for (const task of internals.externalTasks.values()) task.lastEventReceivedAt = Date.now() - olderThanMs;
  return internals.buildSnapshot([]);
}

function testRootTaskInactivityDemotion(): void {
  // A root task that stops receiving events is demoted out of the tray. Previously only a
  // linked child was demoted, so a root task whose session ended without a terminal record
  // stayed an active card for the full 30-minute deletion TTL.
  const observer = createObserver();
  observer.handleExternalEvent(externalEvent({ sessionId: "stale-root", taskId: "stale-root-turn", requestId: "stale-root-request" }));
  assert.equal(observer.getSnapshot().tasks.some((task) => task.isSubagent !== true), true, "an active root task is visible before it goes quiet");

  const justQuiet = ageExternalTasks(observer, 2 * 60 * 1_000);
  assert.equal(justQuiet.tasks.some((task) => task.isSubagent !== true), true, "a root task quiet for two minutes is still visible");

  const longQuiet = ageExternalTasks(observer, 11 * 60 * 1_000);
  assert.equal(longQuiet.tasks.some((task) => task.isSubagent !== true), false, "a root task quiet past the root staleness window leaves the tray");

  // Demotion is not deletion: the record survives so a late terminal event still resolves it,
  // and any fresh event revives the card.
  const internals = observer as unknown as { externalTasks: Map<string, unknown> };
  assert.ok(internals.externalTasks.size > 0, "a demoted root task is retained for a late terminal event");
  observer.handleExternalEvent(externalEvent({ sessionId: "stale-root", taskId: "stale-root-turn", requestId: "stale-root-request" }));
  assert.equal(observer.getSnapshot().tasks.some((task) => task.isSubagent !== true), true, "a fresh event revives a demoted root task");

  // A linked child keeps its own, shorter window.
  const childObserver = createObserver();
  childObserver.handleExternalEvent(externalEvent({ sessionId: "stale-parent", taskId: "stale-parent-turn", requestId: "stale-parent-request" }));
  childObserver.handleExternalEvent(externalEvent({ sessionId: "stale-child", taskId: "stale-child-turn", requestId: "stale-child-request", parentThreadId: "stale-parent", isSubagent: true }));
  const childInternals = childObserver as unknown as { externalTasks: Map<string, { isSubagent?: boolean; lastEventReceivedAt?: number }>; buildSnapshot(processes: unknown[]): AgentTaskSnapshot };
  for (const task of childInternals.externalTasks.values()) {
    if (task.isSubagent === true) task.lastEventReceivedAt = Date.now() - 6 * 60 * 1_000;
  }
  const childAged = childInternals.buildSnapshot([]);
  assert.equal(childAged.tasks.some((task) => task.isSubagent === true && task.hasVisibleParent !== true), false, "a linked child past its shorter window is not shown on its own");
}

function testClaudeRootAwaitingUpdateAndFreshRecovery(): void {
  const observer = createObserver();
  const completions: AgentTaskCompletion[] = [];
  observer.subscribeCompletion((completion) => completions.push(completion));
  const occurredAt = new Date(Date.now() - 31 * 60_000).toISOString();
  const firstEvent = claudeVscodeRootEvent({ sessionId: "claude-awaiting", taskId: "claude-turn", requestId: "claude-request", occurredAt });
  observer.handleExternalEvent(firstEvent);
  const before = observer.getSnapshot().tasks.find((task) => task.agentId === "claude-vscode");
  assert.ok(before, "a structured Claude root event appears as a task");

  const stale = ageClaudeObserverReceipts(observer, 31 * 60_000);
  const waiting = stale.tasks.find((task) => task.agentId === "claude-vscode");
  assert.ok(waiting, "a Claude root stays visible after both the 10-minute stale threshold and 30-minute ordinary task TTL");
  assert.equal(waiting?.state, "unknown", "quiet Claude is unknown rather than asserted running");
  assert.equal(waiting?.observationStatus, "awaiting-update", "the renderer receives an explicit bounded awaiting-update status");
  assert.equal(waiting?.observedAt, before?.observedAt, "stale projection preserves the original source observation time");
  assert.equal(waiting?.startedAt, before?.startedAt, "stale projection preserves the task start time");
  assert.equal(waiting?.terminalState, undefined, "silence does not create a terminal result");
  assert.equal(completions.length, 0, "silence does not publish a completion notification");
  assert.equal(countAgentTaskDockActivity([waiting!]), 0, "an awaiting root does not count as active work");
  assert.equal(isAgentTaskDockCardCandidate(waiting!), true, "the explicit awaiting root remains eligible for a recent-task card");

  observer.handleExternalEvent(claudeVscodeRootEvent({
    sessionId: "claude-awaiting", taskId: "claude-turn", requestId: "claude-request",
    occurredAt: new Date().toISOString(), activity: "command", eventId: "claude-fresh-event",
  }));
  const recovered = observer.getSnapshot().tasks.find((task) => task.agentId === "claude-vscode");
  assert.equal(recovered?.state, "running", "a fresh Claude lifecycle event restores the event-backed running state");
  assert.equal(recovered?.observationStatus, undefined, "fresh evidence clears awaiting-update without a synthetic heartbeat");

  observer.handleExternalEvent(claudeVscodeRootEvent({
    sessionId: "claude-awaiting", taskId: "claude-turn", requestId: "claude-request",
    lifecycle: "completed", activity: undefined, occurredAt: new Date().toISOString(), eventId: "claude-terminal-event",
  }));
  assert.equal(completions.length, 1, "a true terminal event after recovery follows the ordinary completion path once");
  assert.equal(completions[0]?.success, true, "the true terminal event settles as completed");
}

function testClaudeStartingGraceExpiryAndCapacity(): void {
  const startingObserver = createObserver();
  const oldStart = new Date(Date.now() - 3 * 60_000).toISOString();
  startingObserver.handleExternalEvent(claudeVscodeRootEvent({
    sessionId: "claude-starting", taskId: "claude-starting-turn", requestId: "claude-starting-request",
    lifecycle: "starting", activity: "starting", occurredAt: oldStart,
  }));
  const starting = ageClaudeObserverReceipts(startingObserver, 3 * 60_000).tasks.find((task) => task.agentId === "claude-vscode");
  assert.equal(starting?.state, "unknown", "a Claude root that remains at starting beyond two minutes becomes unknown");
  assert.equal(starting?.observationStatus, "awaiting-update", "the starting grace path retains an explicit awaiting card");
  assert.equal(starting?.observedAt, oldStart, "starting grace does not move the source event timestamp");

  const startingWithChildObserver = createObserver();
  const parentSession = "claude-starting-parent";
  startingWithChildObserver.handleExternalEvent(claudeVscodeRootEvent({
    sessionId: parentSession, taskId: "claude-starting-parent-turn", requestId: "claude-starting-parent-request",
    lifecycle: "starting", activity: "starting", occurredAt: oldStart,
  }));
  startingWithChildObserver.handleExternalEvent(externalEvent({
    source: "claude-hook", agentId: "claude-vscode", displayName: "Claude VS Code", surface: "vscode",
    sessionId: "claude-starting-child", taskId: "claude-starting-child-turn", requestId: "claude-starting-child-request",
    parentThreadId: parentSession, isSubagent: true, occurredAt: new Date().toISOString(),
  }));
  const startingWithChildInternals = startingWithChildObserver as unknown as {
    externalTasks: Map<string, { agentId?: string; taskScope?: string; lastEventReceivedAt?: number }>;
    buildSnapshot(processes: unknown[]): AgentTaskSnapshot;
  };
  for (const task of startingWithChildInternals.externalTasks.values()) {
    task.lastEventReceivedAt = task.taskScope === "root" ? Date.now() - 3 * 60_000 : Date.now();
  }
  const startingWithChild = startingWithChildInternals.buildSnapshot([]);
  const startingParent = startingWithChild.tasks.find((task) => task.agentId === "claude-vscode" && task.taskScope === "root");
  assert.equal(startingParent?.state, "unknown", "an active child does not keep a quiet Claude starting root falsely running");
  assert.equal(startingParent?.observationStatus, "awaiting-update", "the two-minute starting grace applies to a Claude root with a linked child");
  assert.equal(startingParent?.childTaskProgress?.active, 1, "the unknown starting parent still aggregates its active child");
  assert.equal(countAgentTaskDockActivity([startingParent!]), 1, "a starting parent with a child counts the child but not itself");

  const expiredObserver = createObserver();
  const expiredAt = new Date(Date.now() - 24 * 60 * 60_000 - 60_000).toISOString();
  expiredObserver.handleExternalEvent(claudeVscodeRootEvent({
    sessionId: "claude-expired", taskId: "claude-expired-turn", requestId: "claude-expired-request", occurredAt: expiredAt,
  }));
  const expired = ageClaudeObserverReceipts(expiredObserver, 11 * 60_000);
  assert.equal(expired.tasks.some((task) => task.agentId === "claude-vscode"), false, "an awaiting Claude root expires 24 hours after its source observation");
  assert.equal(expiredObserver.getSnapshot().recentCompletions.length, 0, "bounded expiry does not fabricate a completion notification");

  const cappedObserver = createObserver();
  for (let index = 0; index < 130; index += 1) {
    cappedObserver.handleExternalEvent(claudeVscodeRootEvent({
      sessionId: `claude-cap-${index}`, taskId: `claude-cap-turn-${index}`, requestId: `claude-cap-request-${index}`,
      occurredAt: new Date(Date.now() - (130 - index) * 1_000).toISOString(),
    }));
  }
  const capped = ageClaudeObserverReceipts(cappedObserver, 11 * 60_000);
  const claudeRoots = capped.tasks.filter((task) => task.agentId === "claude-vscode");
  assert.equal(claudeRoots.length, 128, "the awaiting-update root retention cap bounds memory");
  const cappedInternals = cappedObserver as unknown as { externalTasks: Map<string, { hostSessionId?: string }> };
  const retainedSessions = [...cappedInternals.externalTasks.values()].map((task) => task.hostSessionId);
  assert.equal(retainedSessions.includes("claude-cap-0"), false, "capacity eviction removes the oldest source observation first");
  assert.equal(retainedSessions.includes("claude-cap-1"), false, "capacity eviction continues oldest-first until the 128-record cap is met");
  assert.equal(retainedSessions.includes("claude-cap-2"), true, "the oldest retained record is the newest one needed to meet the cap");
  assert.equal(cappedObserver.getSnapshot().recentCompletions.length, 0, "capacity eviction is silent and does not emit terminal notifications");

  const futureTimestampObserver = createObserver();
  futureTimestampObserver.handleExternalEvent(claudeVscodeRootEvent({
    sessionId: "claude-future-time", taskId: "claude-future-turn", requestId: "claude-future-request",
    occurredAt: new Date(Date.now() + 48 * 60 * 60_000).toISOString(),
  }));
  const futureTimestamp = ageClaudeObserverReceipts(futureTimestampObserver, 25 * 60 * 60_000);
  assert.equal(futureTimestamp.tasks.some((task) => task.agentId === "claude-vscode"), false, "a far-future source timestamp cannot retain an unknown task past 24 hours of receipt silence");
  assert.equal(futureTimestampObserver.getSnapshot().recentCompletions.length, 0, "receipt-age expiry is also silent");
}

function testClaudeAwaitingRootChildAggregationAndExpiry(): void {
  const observer = createObserver();
  const rootSession = "claude-child-parent";
  const rootAt = new Date(Date.now() - 11 * 60_000).toISOString();
  observer.handleExternalEvent(claudeVscodeRootEvent({
    sessionId: rootSession, taskId: "claude-parent-turn", requestId: "claude-parent-request", occurredAt: rootAt,
  }));
  observer.handleExternalEvent(externalEvent({
    source: "claude-hook", agentId: "claude-vscode", displayName: "Claude VS Code", surface: "vscode",
    sessionId: "claude-active-child", taskId: "claude-child-turn", requestId: "claude-child-request",
    parentThreadId: rootSession, isSubagent: true, occurredAt: new Date().toISOString(),
  }));
  const rootInternals = observer as unknown as {
    externalTasks: Map<string, { agentId?: string; taskScope?: string; observedAt?: string; lastEventReceivedAt?: number }>;
    buildSnapshot(processes: unknown[]): AgentTaskSnapshot;
  };
  for (const task of rootInternals.externalTasks.values()) {
    task.lastEventReceivedAt = task.taskScope === "root" ? Date.now() - 11 * 60_000 : Date.now();
  }
  const staleWithChild = rootInternals.buildSnapshot([]);
  const parent = staleWithChild.tasks.find((task) => task.agentId === "claude-vscode" && task.taskScope === "root");
  assert.equal(parent?.observationStatus, "awaiting-update", "the quiet root remains as the visible parent card");
  assert.equal(parent?.childTaskProgress?.active, 1, "an active linked child remains aggregated under the unknown root");
  assert.equal(countAgentTaskDockActivity([parent!]), 1, "the unknown parent contributes its active child exactly once, not itself");
  assert.equal(staleWithChild.tasks.some((task) => task.taskScope === "child" && task.hasVisibleParent !== true), false, "a child is not duplicated while the awaiting parent card represents it");
  for (const privateValue of [rootSession, "claude-active-child", "claude-parent-turn", "claude-child-turn", "claude-parent-request", "claude-child-request"]) {
    assert.equal(JSON.stringify(staleWithChild).includes(privateValue), false, `the awaiting snapshot omits private correlation value ${privateValue}`);
  }

  for (const task of rootInternals.externalTasks.values()) {
    if (task.agentId === "claude-vscode" && task.taskScope === "root") {
      task.observedAt = new Date(Date.now() - 25 * 60 * 60_000).toISOString();
    }
  }
  const afterExpiry = rootInternals.buildSnapshot([]);
  const survivingChild = afterExpiry.tasks.find((task) => task.taskScope === "child");
  assert.equal(survivingChild?.state, "running", "a still event-backed active child survives its parent's hard retention limit");
  assert.equal(survivingChild?.hasVisibleParent, false, "the child becomes independently visible after the stale root expires");
  assert.equal(countAgentTaskDockActivity([survivingChild!]), 1, "the independent active child contributes one active task");
}

function testTerminalStates(): void {
  const terminalStates: AgentExternalLifecycle[] = ["completed", "failed", "cancelled", "canceled", "aborted", "timeout", "terminated"];
  for (const lifecycle of terminalStates) {
    const observer = createObserver();
    observer.handleExternalEvent(externalEvent({ lifecycle, eventId: `terminal-${lifecycle}` }));
    const snapshot = observer.getSnapshot();
    assert.equal(activeTasks(snapshot).length, 0, `${lifecycle} must not remain active`);
    assert.equal(snapshot.recentCompletions.length, 1, `${lifecycle} must produce one completion record`);
  }
}

function testOnlineIdleAndConcurrentTasks(): void {
  const observer = createObserver([{
    endpointId: "endpoint:codex-desktop",
    agentId: "codex",
    displayName: "Codex Desktop",
    kind: "desktop",
    surface: "desktop",
    hostId: "local",
    connection: "connected",
    capabilities: ["observe"],
    source: "app-server",
    lastSeenAt: new Date().toISOString(),
  }]);
  assert.equal(activeTasks(observer.getSnapshot()).length, 0, "an online endpoint is not an active task");

  observer.handleExternalEvent(externalEvent({ taskId: "task-a", requestId: "request-a" }));
  observer.handleExternalEvent(externalEvent({ taskId: "task-b", requestId: "request-b" }));
  assert.equal(activeTasks(observer.getSnapshot()).length, 2, "two executions must be visible independently");
  observer.handleExternalEvent(externalEvent({ taskId: "task-a", requestId: "request-a", lifecycle: "completed" }));
  assert.equal(activeTasks(observer.getSnapshot()).length, 1, "one terminal task leaves one active task");
  observer.handleExternalEvent(externalEvent({ taskId: "task-b", requestId: "request-b", lifecycle: "failed" }));
  assert.equal(activeTasks(observer.getSnapshot()).length, 0, "all terminal tasks leave no active task");
}

function testBotOriginTaskAttribution(): void {
  const observer = createObserver();
  const configuredAccounts = [{ id: "work-account", displayName: "Work QQ" }, { id: "personal-account", displayName: "Personal QQ" }];
  assert.deepEqual(
    botTaskOriginForMessage("qq", "personal-account", configuredAccounts, { id: "agent-a", displayName: "Codex" }),
    { platform: "qq", accountLabel: "Personal QQ", controllerAgentId: "agent-a", controllerAgentName: "Codex" },
    "Bot origin mapping uses the exact account and controller captured for this message",
  );
  assert.deepEqual(
    botTaskOriginForMessage("qq", "unknown-account", configuredAccounts, { id: "agent-a", displayName: "Codex" }),
    { platform: "qq", controllerAgentId: "agent-a", controllerAgentName: "Codex" },
    "an unmatched account ID is omitted instead of guessed or exposed",
  );
  const origin = (platform: "qq" | "wechat", accountLabel: string, agentId: string, controllerAgentName: string) => ({
    platform,
    accountLabel,
    controllerAgentId: agentId,
    controllerAgentName,
  });
  observer.handleChannelEvent({
    type: "agent-status", platform: "qq", channelId: "qq-a", conversationId: "conversation-a", messageId: "message-a",
    status: "starting", detail: "starting", botOrigin: origin("qq", "Work QQ", "agent-a", "Codex"),
  });
  observer.handleChannelEvent({
    type: "agent-status", platform: "qq", channelId: "qq-b", conversationId: "conversation-b", messageId: "message-b",
    status: "starting", detail: "starting", botOrigin: origin("qq", "Personal QQ", "agent-b", "Claude"),
  });
  observer.handleWeChatEvent({
    type: "agent-status", status: "starting", detail: "starting", from: "private-user", messageId: "wx-message",
    botOrigin: origin("wechat", "Work WeChat", "agent-c", "Hermes"),
  });
  const tasks = activeTasks(observer.getSnapshot());
  assert.equal(tasks.length, 3, "concurrent Bot controller tasks from multiple accounts stay distinct");
  assert.deepEqual(tasks.map((task) => task.botOrigin?.accountLabel).sort(), ["Personal QQ", "Work QQ", "Work WeChat"]);
  assert.deepEqual(tasks.map((task) => task.displayName).sort(), ["Claude", "Codex", "Hermes"], "the actual controller bound to each message is retained across later Agent changes");
  assert.equal(tasks.every((task) => isBotOriginControllerTask(task)), true, "only explicit Bot-origin controller tasks qualify for tray attribution");
  assert.equal(tasks.every((task) => !/conversation-[ab]|message-[ab]|private-user|wx-message/.test(task.id)), true, "opaque task IDs keep conversation, user, and message identifiers out of the renderer snapshot");
  observer.handleWeChatEvent({ type: "thinking", detail: "still thinking" });
  const wechatTask = activeTasks(observer.getSnapshot()).find((task) => task.botOrigin?.platform === "wechat");
  assert.equal(wechatTask?.displayName, "Hermes", "sparse WeChat activity retains the Agent captured when that message started");
  assert.equal(wechatTask?.botOrigin?.accountLabel, "Work WeChat", "sparse WeChat activity does not discard the safe account label");
  assert.equal(
    formatBotTaskOriginLabel(origin("qq", "Work QQ", "agent-a", "Codex"), "worker", "VS Code（Codex）"),
    "QQ · Work QQ → Codex（执行：VS Code（Codex））",
    "delegated worker rows identify both the Bot controller and the worker surface",
  );
  assert.equal(
    formatBotTaskOriginLabel(origin("wechat", "Work WeChat", "agent-c", "Hermes"), "controller", "internal"),
    "微信 · Work WeChat → Hermes",
    "ordinary Bot controller rows stay concise and do not look like worker tasks",
  );

  const normalized = normalizeAgentBotTaskOrigin({
    ...origin("qq", "Safe label", "agent-safe", "Codex"), conversationId: "must-drop", userId: "must-drop", messageText: "must-drop", path: "C:\\private\\secret",
  });
  assert.deepEqual(normalized, origin("qq", "Safe label", "agent-safe", "Codex"), "the renderer attribution uses only the explicit safe Bot/Agent allowlist");
  assert.equal(normalizeAgentBotTaskOrigin({ ...origin("qq", "C:\\private\\path", "agent", "Codex") })?.accountLabel, undefined, "private paths are not exposed as account labels");
}

// A real Claude Code retry notice: the host is backing off and will retry, so it is not terminal.
function transientApiErrorRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    isSidechain: false,
    type: "system",
    subtype: "api_error",
    level: "error",
    error: { message: "Connection error.", formatted: "Unable to connect to API (ECONNRESET)", connection: { code: "ECONNRESET" } },
    retryInMs: 619.68,
    retryAttempt: 1,
    maxRetries: 10,
    source: "request_retry",
    timestamp: new Date().toISOString(),
    uuid: "rec-1",
    entrypoint: "claude-vscode",
    cwd: "C:/fixtures/project",
    sessionId: "session-retry",
    ...overrides,
  };
}

const RETRY_META = { sessionId: "session-retry", taskId: "turn-1", taskScope: "root" as const, displayName: "Claude" };

function testTransientApiErrorIsNotTerminal(): void {
  // A retry notice must not close a task. Mapping it to a terminal lifecycle made the observer
  // treat the following records of the still-running session as late replays and drop them.
  assert.equal(eventForRecord(transientApiErrorRecord(), RETRY_META), null, "a retryable api_error produces no lifecycle event");

  // Once the host stops retrying, the error is real and stays terminal - the fix only spares
  // the records that the host is still backing off on. Classification lands on `failed` rather
  // than `stopped`: `firstString(error.message, error.formatted)` returns only the first value,
  // and a connection reset carries the generic "Connection error." in `message` with ECONNRESET
  // further down in `formatted`, so the stop heuristic never sees the code.
  const exhausted = eventForRecord(transientApiErrorRecord({ retryAttempt: 10, maxRetries: 10, retryInMs: undefined }), RETRY_META);
  assert.notEqual(exhausted, null, "an exhausted api_error is still reported");
  assert.equal(exhausted?.lifecycle, "failed", "an exhausted api_error remains terminal");

  const noRetryMetadata = eventForRecord({ ...transientApiErrorRecord(), retryInMs: undefined, retryAttempt: undefined, maxRetries: undefined }, RETRY_META);
  assert.equal(noRetryMetadata?.lifecycle, "failed", "an api_error with no retry metadata remains a real failure");

  // Any one of the three retry signals is enough to withhold a lifecycle.
  for (const stillRetrying of [{ retryInMs: 500, retryAttempt: undefined, maxRetries: undefined }, { retryInMs: undefined, retryAttempt: 3, maxRetries: 10 }]) {
    assert.equal(eventForRecord(transientApiErrorRecord(stillRetrying), RETRY_META), null, `a pending retry (${JSON.stringify(stillRetrying)}) produces no lifecycle event`);
  }

  // A real subagent transcript carries its prompt and then a harness-injected reminder, both as
  // `user` records with string content and the same promptId. Counting the injected one as a
  // prompt closed the turn that had only just opened, so every subagent was reported stopped
  // milliseconds after starting. `isMeta` is the host's own marker for injected content.
  const shape = { type: "user", entrypoint: "claude-vscode", sessionId: "s", promptId: "p1" };
  const promptRecord = { ...shape, message: { content: "Survey the renderer stylesheets." } };
  const injectedRecord = { ...shape, isMeta: true, message: { content: "<system-reminder>call SubagentHandback when done</system-reminder>" } };
  const compactSummary = { ...shape, isCompactSummary: true, message: { content: "Earlier context summary." } };
  assert.equal(isClaudeUserPromptRecord(promptRecord), true, "a genuine prompt opens a turn");
  assert.equal(isClaudeUserPromptRecord(injectedRecord), false, "an injected reminder must not open or close a turn");
  assert.equal(isClaudeUserPromptRecord(compactSummary), false, "a compact summary is not a new user turn");
  assert.equal(isClaudeUserPromptRecord({ ...compactSummary, promptId: "compacted-turn" }), false, "a compact summary stays outside turn boundaries even if its prompt id changes");
  assert.equal(eventForRecord(compactSummary, RETRY_META), null, "a compact summary does not create a synthetic starting lifecycle");
  assert.equal(
    isClaudeUserPromptRecord({ ...shape, message: { content: [{ type: "tool_result", content: "ok" }] } }),
    false,
    "a tool result is not a turn boundary",
  );

  // The observer must accept a running event that follows a retry notice instead of fencing it.
  const observer = createObserver();
  observer.handleExternalEvent(externalEvent({ sessionId: "session-retry", taskId: "turn-1", requestId: "req-1" }));
  const afterRetry = externalEvent({ sessionId: "session-retry", taskId: "turn-1", requestId: "req-1", eventId: "after-retry" });
  const before = observer.getSnapshot().tasks.length;
  observer.handleExternalEvent(afterRetry);
  assert.equal(observer.getSnapshot().tasks.length, before, "a running event for the same task keeps one card, not a fenced one");
}

function testInternalTaskInactivityDemotion(): void {
  // A Bot conversation that stops reporting must not stay on the active cards forever. Only
  // external tasks had a silence path, so an internal row created by a "starting" status and
  // never followed by a terminal one persisted indefinitely.
  const observer = createObserver();
  observer.handleChannelEvent({
    type: "agent-status", platform: "qq", channelId: "qq-stale", conversationId: "conversation-stale", messageId: "message-stale",
    status: "starting", detail: "starting",
    botOrigin: { platform: "qq", accountLabel: "Work QQ", controllerAgentId: "agent-stale", controllerAgentName: "Codex" },
  });
  assert.equal(activeTasks(observer.getSnapshot()).length, 1, "a starting Bot controller task is visible");

  const internals = observer as unknown as {
    internalTasks: Map<string, { lastEventReceivedAt?: number }>;
    buildSnapshot(processes: unknown[]): AgentTaskSnapshot;
  };
  const ageInternal = (olderThanMs: number): AgentTaskSnapshot => {
    for (const task of internals.internalTasks.values()) task.lastEventReceivedAt = Date.now() - olderThanMs;
    return internals.buildSnapshot([]);
  };
  assert.equal(activeTasks(ageInternal(2 * 60 * 1_000)).length, 1, "a Bot task quiet for two minutes is still visible");
  assert.equal(activeTasks(ageInternal(11 * 60 * 1_000)).length, 0, "a Bot task quiet past the window leaves the active cards");
}

async function testHistoricalWorkflowJournalDoesNotReplay(): Promise<void> {
  const projectsDir = mkdtempSync(join(tmpdir(), "penguin-claude-journal-history-"));
  try {
    const workflowDir = join(projectsDir, "proj", "session-1", "subagents", "workflows", "wf_old");
    mkdirSync(workflowDir, { recursive: true });
    const agentId = "old123";
    const childFile = join(workflowDir, `agent-${agentId}.jsonl`);
    const oldTimestamp = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    writeFileSync(childFile, `${JSON.stringify({
      type: "assistant",
      entrypoint: "claude-vscode",
      sessionId: "session-1",
      promptId: "turn-old",
      cwd: "E:/work",
      uuid: "rec-old",
      timestamp: oldTimestamp,
      message: { content: [{ type: "tool_use", name: "Read" }] },
    })}\n`, "utf8");
    const journalFile = join(workflowDir, "journal.jsonl");
    writeFileSync(journalFile, [
      JSON.stringify({ type: "started", agentId, label: "old-lens" }),
      JSON.stringify({ type: "result", agentId, result: { ok: true } }),
      "",
    ].join("\n"), "utf8");

    const events: AgentExternalEvent[] = [];
    const watcher = new ClaudeRolloutWatcher({ projectsDir, scanIntervalMs: 600_000, onEvent: (event) => events.push(event) });
    const internals = watcher as unknown as { running: boolean; scan(): Promise<void> };
    internals.running = true;
    try {
      await internals.scan();
      assert.equal(events.length, 0, "an existing workflow journal must restore child state without replaying historical completions");
    } finally {
      watcher.stop();
    }
  } finally {
    rmSync(projectsDir, { recursive: true, force: true });
  }
}

async function testWorkflowJournalClosesChildren(): Promise<void> {
  // A workflow child's transcript simply stops being appended to, so the journal is the only
  // terminal evidence it ever has. Without reading it, a finished workflow stayed on screen as
  // running and could only be cleared by the child silence window.
  const projectsDir = mkdtempSync(join(tmpdir(), "penguin-claude-journal-"));
  try {
    const workflowDir = join(projectsDir, "proj", "session-1", "subagents", "workflows", "wf_x");
    mkdirSync(workflowDir, { recursive: true });
    const agentId = "abc123";
    const childFile = join(workflowDir, `agent-${agentId}.jsonl`);
    // A tool_use record maps to a non-terminal "running" lifecycle, which is how these children end.
    writeFileSync(childFile, `${JSON.stringify({
      type: "assistant",
      entrypoint: "claude-vscode",
      sessionId: "session-1",
      promptId: "turn-1",
      cwd: "E:/work",
      uuid: "rec-1",
      timestamp: new Date().toISOString(),
      message: { content: [{ type: "tool_use", name: "Read" }] },
    })}\n`, "utf8");
    const journalFile = join(workflowDir, "journal.jsonl");
    writeFileSync(journalFile, `${JSON.stringify({ type: "started", agentId, label: "lens" })}\n`, "utf8");

    const events: AgentExternalEvent[] = [];
    const watcher = new ClaudeRolloutWatcher({ projectsDir, scanIntervalMs: 600_000, onEvent: (event) => events.push(event) });
    // Driven by explicit scans. `start()` also kicks off a scan of its own, and a manual call
    // made while that one is in flight only sets `scanAgain` and returns without doing work.
    const internals = watcher as unknown as { running: boolean; scan(): Promise<void> };
    internals.running = true;
    const scan = internals.scan.bind(watcher);
    try {
      await scan();
      assert.equal(events.some((event) => event.lifecycle === "completed"), false, "a child whose journal has no result yet stays open");

      appendFileSync(journalFile, `${JSON.stringify({ type: "result", agentId, result: { ok: true } })}\n`, "utf8");
      await scan();
      const completed = events.find((event) => event.lifecycle === "completed");
      assert.ok(completed, "the workflow journal must close the child it names");
      assert.equal(completed?.taskId, "turn-1", "the terminal event must carry the child's own turn identity");
      assert.equal(completed?.isSubagent, true, "the closed child stays a subagent");
      assert.equal(completed?.sessionId, "session-1:subagent:abc123", "the closed child keeps its exact lineage");
    } finally {
      watcher.stop();
    }
  } finally {
    rmSync(projectsDir, { recursive: true, force: true });
  }
}

/** A transcript record in the shape Claude Code writes, carrying only the fields these tests need. */
function claudeTranscriptRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    entrypoint: "claude-vscode",
    sessionId: "session-1",
    promptId: "turn-1",
    cwd: "E:/work",
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

function startClaudeWatcher(projectsDir: string, events: AgentExternalEvent[]): { scan: () => Promise<void>; stop: () => void } {
  const watcher = new ClaudeRolloutWatcher({ projectsDir, scanIntervalMs: 600_000, onEvent: (event) => events.push(event) });
  // Driven by explicit scans. `start()` also kicks off a scan of its own, and a manual call
  // made while that one is in flight only sets `scanAgain` and returns without doing work.
  const internals = watcher as unknown as { running: boolean; scan(): Promise<void> };
  internals.running = true;
  return { scan: internals.scan.bind(watcher), stop: () => watcher.stop() };
}

async function testSubagentHandbackClosesChild(): Promise<void> {
  // A plain subagent has no journal. Its transcript ends with the harness call that hands the
  // report back, and the only record after that is the call's own tool result - which maps to a
  // non-terminal "running" lifecycle. So the child never closed: once its parent card went
  // terminal, the finished subagent was projected as a running task of its own until the child
  // silence window elapsed.
  const projectsDir = mkdtempSync(join(tmpdir(), "penguin-claude-handback-"));
  try {
    const subagentsDir = join(projectsDir, "proj", "session-1", "subagents");
    mkdirSync(subagentsDir, { recursive: true });
    const agentId = "aafb1395be61cf00b";
    const childFile = join(subagentsDir, `agent-${agentId}.jsonl`);
    writeFileSync(childFile, `${JSON.stringify(claudeTranscriptRecord({
      type: "assistant",
      isSidechain: true,
      agentId,
      stop_reason: "tool_use",
      uuid: "child-1",
      message: { content: [{ type: "tool_use", name: "Read", id: "call_read" }] },
    }))}\n`, "utf8");

    const events: AgentExternalEvent[] = [];
    const watcher = startClaudeWatcher(projectsDir, events);
    try {
      await watcher.scan();
      assert.equal(events.some((event) => event.lifecycle === "completed"), false, "an ordinary tool call leaves the child open");

      appendFileSync(childFile, `${JSON.stringify(claudeTranscriptRecord({
        type: "assistant",
        isSidechain: true,
        agentId,
        stop_reason: "tool_use",
        uuid: "child-2",
        message: { content: [{ type: "tool_use", name: "SubagentHandback", id: "call_handback" }] },
      }))}\n`, "utf8");
      await watcher.scan();
      const completed = events.find((event) => event.lifecycle === "completed");
      assert.ok(completed, "the hand-back call is the child's own terminal record");
      assert.equal(completed?.isSubagent, true, "the handed-back child stays a subagent");
      assert.equal(completed?.sessionId, `session-1:subagent:${agentId}`, "the child keeps its exact lineage");
      assert.equal(completed?.taskId, "turn-1", "the terminal event carries the child's own turn identity");

      // The hand-back call's own result is the child's final record, not fresh activity. Reading
      // it as activity reopened the child, and the startup scan then re-adopted it as running.
      appendFileSync(childFile, `${JSON.stringify(claudeTranscriptRecord({
        type: "user",
        isSidechain: true,
        agentId,
        uuid: "child-3",
        message: { content: [{ type: "tool_result", tool_use_id: "call_handback", content: "delivered" }] },
      }))}\n`, "utf8");
      await watcher.scan();
      const childEvents = events.filter((event) => event.sessionId === `session-1:subagent:${agentId}`);
      assert.equal(childEvents.at(-1)?.lifecycle, "completed", "the hand-back result must not reopen a closed child");
    } finally {
      watcher.stop();
    }
  } finally {
    rmSync(projectsDir, { recursive: true, force: true });
  }
}

async function testCompactSummaryDoesNotChangeClaudeTurn(): Promise<void> {
  for (const compactPromptId of ["turn-1", "compacted-turn"]) {
    const projectsDir = mkdtempSync(join(tmpdir(), "penguin-claude-compact-summary-"));
    try {
      const projectDir = join(projectsDir, "project");
      mkdirSync(projectDir, { recursive: true });
      const transcriptFile = join(projectDir, "session-1.jsonl");
      const initialPrompt = claudeTranscriptRecord({
        type: "user", uuid: "prompt-1", message: { content: "A synthetic test prompt." },
      });
      writeFileSync(transcriptFile, `${JSON.stringify(claudeTranscriptRecord({
        type: "user", uuid: "historical-prompt", promptId: "historical-turn", message: { content: "Earlier prompt." },
      }))}\n`, "utf8");

      const observer = createObserver();
      const events: AgentExternalEvent[] = [];
      const watcher = new ClaudeRolloutWatcher({
        projectsDir,
        scanIntervalMs: 600_000,
        onEvent: (event) => { events.push(event); observer.handleExternalEvent(event); },
      });
      const internals = watcher as unknown as { running: boolean; scan(): Promise<void> };
      internals.running = true;
      const scan = internals.scan.bind(watcher);
      try {
        await scan();
        assert.equal(events.length, 0, "a recently modified open-looking transcript does not produce startup tasks");
        appendFileSync(transcriptFile, `${JSON.stringify(initialPrompt)}\n`, "utf8");
        await scan();
        assert.equal(events.length, 1, "the fresh prompt does not synthesize a terminal notice for unseen history");
        assert.equal(events.at(-1)?.lifecycle, "starting", "the initial real prompt starts one Claude turn");
        assert.equal(events.at(-1)?.taskId, "turn-1", "the prompt establishes the original turn id");

        const compactSummary = claudeTranscriptRecord({
          type: "user", uuid: "compact-1", isCompactSummary: true, promptId: compactPromptId,
          message: { content: "Synthetic compacted context." },
        });
        appendFileSync(transcriptFile, `${JSON.stringify(compactSummary)}\n`, "utf8");
        appendFileSync(transcriptFile, `${JSON.stringify({
          entrypoint: "claude-vscode", sessionId: "session-1", type: "assistant", stop_reason: "tool_use",
          uuid: "tool-after-compact", timestamp: new Date().toISOString(),
          message: { content: [{ type: "tool_use", name: "Read", id: "call-after-compact" }] },
        })}\n`, "utf8");
        await scan();

        assert.equal(events.some((event) => event.lifecycle === "stopped"), false, "a compact summary does not synthesize a stopped event");
        assert.equal(events.length, 2, "the compact summary creates no lifecycle of its own; only the prompt and subsequent tool event are emitted");
        assert.equal(events.at(-1)?.taskId, "turn-1", "a different summary promptId cannot replace the active turn identity");
        const observerInternals = observer as unknown as { externalTasks: Map<string, { id?: string; hostSessionId?: string; hostTaskId?: string; state?: string }> };
        const observedTurn = [...observerInternals.externalTasks.values()].find((task) => task.hostSessionId === "session-1");
        assert.equal(observedTurn?.hostTaskId, "turn-1", "the observer retains the original host task identity after compaction");
        assert.equal(observedTurn?.state, "running", "the later tool event remains accepted instead of hitting a terminal fence");

        appendFileSync(transcriptFile, `${JSON.stringify({
          type: "result", sessionId: "session-1", timestamp: new Date().toISOString(), uuid: "result-after-compact",
        })}\n`, "utf8");
        await scan();
        const completion = observer.getSnapshot().recentCompletions.find((item) => item.agentId === "claude-vscode");
        assert.ok(completion, "a true terminal result after compaction still settles the task");
        assert.equal(completion?.taskId, observedTurn?.id, "the true terminal result settles the original opaque observation");
        assert.equal(events.at(-1)?.taskId, "turn-1", "the terminal event retains the original source turn id");
      } finally {
        watcher.stop();
      }
    } finally {
      rmSync(projectsDir, { recursive: true, force: true });
    }
  }
}

async function testParentAgentResultClosesChild(): Promise<void> {
  // Claude Code records a child's completion twice: the child writes the hand-back call, and the
  // parent turn writes the result of the subagent call it made. That result names the child by
  // the same agent id that forms its transcript file name, so the parent record alone can close
  // a child whose own transcript cannot be read.
  const projectsDir = mkdtempSync(join(tmpdir(), "penguin-claude-parent-result-"));
  try {
    const sessionDir = join(projectsDir, "proj");
    mkdirSync(join(sessionDir, "session-1", "subagents"), { recursive: true });
    const rootFile = join(sessionDir, "session-1.jsonl");
    const agentId = "aa25fb8a6211efed2";
    const childFile = join(sessionDir, "session-1", "subagents", `agent-${agentId}.jsonl`);
    writeFileSync(childFile, `${JSON.stringify(claudeTranscriptRecord({
      type: "assistant",
      isSidechain: true,
      agentId,
      stop_reason: "tool_use",
      uuid: "child-1",
      message: { content: [{ type: "tool_use", name: "Read", id: "call_read" }] },
    }))}\n`, "utf8");
    writeFileSync(rootFile, `${JSON.stringify(claudeTranscriptRecord({
      type: "assistant",
      isSidechain: false,
      uuid: "root-1",
      message: { content: [{ type: "tool_use", name: "Agent", id: "call_agent_1", input: { name: "probe" } }] },
    }))}\n`, "utf8");

    const events: AgentExternalEvent[] = [];
    const watcher = startClaudeWatcher(projectsDir, events);
    try {
      await watcher.scan();
      assert.equal(events.some((event) => event.lifecycle === "completed"), false, "a child whose parent has reported no result stays open");

      // A tool result that merely quotes an agent id is not a subagent call's result.
      appendFileSync(rootFile, `${JSON.stringify(claudeTranscriptRecord({
        type: "user",
        isSidechain: false,
        uuid: "root-2",
        message: { content: [{ type: "tool_result", tool_use_id: "call_read_7", content: [{ type: "text", text: `quoted agentId: ${agentId} from another transcript` }] }] },
      }))}\n`, "utf8");
      await watcher.scan();
      assert.equal(events.some((event) => event.lifecycle === "completed"), false, "only a subagent call's own result may close a child");

      appendFileSync(rootFile, `${JSON.stringify(claudeTranscriptRecord({
        type: "user",
        isSidechain: false,
        uuid: "root-3",
        message: {
          content: [{
            type: "tool_result",
            tool_use_id: "call_agent_1",
            content: [{ type: "text", text: `This agent's report was delivered as a message (its SubagentHandback call). agentId: ${agentId} (use SendMessage with to: '${agentId}')` }],
          }],
        },
      }))}\n`, "utf8");
      await watcher.scan();
      const completed = events.find((event) => event.lifecycle === "completed");
      assert.ok(completed, "the parent turn's subagent result closes the child it names");
      assert.equal(completed?.isSubagent, true, "the closed child stays a subagent");
      assert.equal(completed?.sessionId, `session-1:subagent:${agentId}`, "the child keeps its exact lineage");
      assert.equal(completed?.taskId, "turn-1", "the closed child keeps its own turn identity");
    } finally {
      watcher.stop();
    }
  } finally {
    rmSync(projectsDir, { recursive: true, force: true });
  }
}

async function testSidechainMarkerEstablishesChildLineage(): Promise<void> {
  // The path layout is the primary lineage source because it names the exact parent directory.
  // `isSidechain` plus `agentId` is the host's own marker for a subagent record, so a transcript
  // that lands in a layout this watcher does not enumerate still attaches to its exact parent
  // rather than being read as a second root task of its own.
  const projectsDir = mkdtempSync(join(tmpdir(), "penguin-claude-sidechain-"));
  try {
    const sessionDir = join(projectsDir, "proj");
    mkdirSync(sessionDir, { recursive: true });
    const agentId = "ae82be26f92712c0a";
    // Deliberately not under a `subagents` directory: only the record marker identifies it.
    const childFile = join(sessionDir, `agent-${agentId}.jsonl`);
    writeFileSync(childFile, "", "utf8");

    const events: AgentExternalEvent[] = [];
    const watcher = startClaudeWatcher(projectsDir, events);
    try {
      await watcher.scan();
      appendFileSync(childFile, `${JSON.stringify(claudeTranscriptRecord({
        type: "assistant",
        isSidechain: true,
        agentId,
        stop_reason: "tool_use",
        uuid: "child-1",
        message: { content: [{ type: "tool_use", name: "Read", id: "call_read" }] },
      }))}\n`, "utf8");
      await watcher.scan();
      const child = events.find((event) => event.sessionId === `session-1:subagent:${agentId}`);
      assert.ok(child, "a sidechain record establishes exact child lineage without a subagents directory");
      assert.equal(child?.isSubagent, true, "a sidechain transcript is a subagent, not a root task");
      assert.equal(child?.parentThreadId, "session-1", "the sidechain record's session id is its parent session");
    } finally {
      watcher.stop();
    }
  } finally {
    rmSync(projectsDir, { recursive: true, force: true });
  }
}

function testClaudeSubagentPathClassification(): void {
  assert.deepEqual(claudeScopeForRelativePath("project/session-123/subagents/agent-ab_12.jsonl"), {
    kind: "child", parentSessionId: "session-123", childAgentId: "ab_12",
  }, "only the documented parent-session/subagents/agent-id layout establishes exact child lineage");
  assert.deepEqual(claudeScopeForRelativePath("project/session-123.jsonl"), { kind: "root" }, "ordinary transcript path is a root candidate only when its contents identify Claude VS Code");
  assert.deepEqual(claudeScopeForRelativePath("project/session-123/subagents/unexpected.jsonl"), { kind: "unknown" }, "unexpected subagent layouts are not guessed into roots or children");
  // Workflow agents nest one level deeper. Classifying them as unknown made them miss the
  // linked-child window and show up as standalone running tasks that never closed.
  assert.deepEqual(claudeScopeForRelativePath("project/session-123/subagents/workflows/wf_abc-123/agent-ab_12.jsonl"), {
    kind: "child", parentSessionId: "session-123", childAgentId: "ab_12",
  }, "a workflow agent transcript two levels under subagents keeps its exact child lineage");
  assert.deepEqual(claudeScopeForRelativePath("project/session-123/subagents/workflows/wf_abc-123/agent-ab_12.jsonl".replaceAll("/", "\\")), {
    kind: "child", parentSessionId: "session-123", childAgentId: "ab_12",
  }, "the same layout is classified identically with Windows separators");
  assert.deepEqual(claudeScopeForRelativePath("project/session-123/subagents/workflows/wf_abc-123/notes.jsonl"), { kind: "unknown" }, "a grouped non-agent transcript is still not guessed into a child");
  assert.deepEqual(claudeScopeForRelativePath("subagents/workflows/wf_a/agent-b.jsonl"), { kind: "unknown" }, "a grouped transcript with no parent session directory is not a child");
}

function testChildTaskLifecycleAggregation(): void {
  const observer = createObserver();
  const completions: Array<import("../perceptionTypes").AgentTaskCompletion> = [];
  const internalCompletions: Array<import("../AgentTaskObserver").AgentTaskInternalCompletion> = [];
  observer.subscribeCompletion((completion) => completions.push(completion));
  observer.subscribeInternalCompletion((completion) => internalCompletions.push(completion));
  const rootStartedAt = new Date(Date.now() - 2_000).toISOString();
  const childStartedAt = new Date(Date.now() - 1_000).toISOString();
  observer.handleExternalEvent(externalEvent({ sessionId: "root-thread", taskId: "root-turn", requestId: "root-request", occurredAt: rootStartedAt }));
  const rootTaskId = activeTasks(observer.getSnapshot())[0]?.id;
  observer.handleExternalEvent(externalEvent({ sessionId: "child-thread", taskId: "child-turn", requestId: "child-request", occurredAt: childStartedAt, parentThreadId: "root-thread", isSubagent: true }));
  const rootWithActiveChild = observer.getSnapshot().tasks.find((task) => task.id === rootTaskId);
  assert.equal(rootWithActiveChild?.childTaskProgress?.observed, 1, "the visible parent aggregates its observed linked child");
  assert.equal(rootWithActiveChild?.childTaskProgress?.active, 1, "the visible parent reports its active linked child");
  assert.equal(observer.getSnapshot().tasks.some((task) => task.isSubagent === true && task.hasVisibleParent !== true), false, "a linked child is represented by its active parent card");
  observer.handleExternalEvent(externalEvent({ sessionId: "child-thread", taskId: "child-turn", requestId: "child-request", occurredAt: new Date().toISOString(), parentThreadId: "root-thread", isSubagent: true, lifecycle: "completed" }));

  const childInternalCompletion = internalCompletions.find((completion) => completion.hostSessionId === "child-thread");
  assert.equal(childInternalCompletion?.parentThreadId, "root-thread", "the main-only completion retains the trusted parent identity for aggregation");
  assert.equal(childInternalCompletion?.parentTaskId, rootTaskId, "the internal parent-task link remains available for aggregation");
  const projectedAgentEvent = { metadata: { completion: projectAgentTaskCompletion(childInternalCompletion!) } };
  for (const privateSentinel of ["root-thread", "child-thread", "root-turn", "child-turn", "root-request", "child-request"]) {
    assert.equal(JSON.stringify(projectedAgentEvent).includes(privateSentinel), false, `AgentEvent completion projection omits ${privateSentinel}`);
  }
  assert.equal(completions.some((completion) => completion.isSubagent), false, "a linked child terminal does not publish a standalone completion");
  assert.equal(observer.getSnapshot().recentCompletions.some((completion) => completion.isSubagent), false, "a linked child terminal is absent from renderer completion history");
  assert.equal(shouldSendStandaloneBotCompletion(projectAgentTaskCompletion(childInternalCompletion!)), false, "a known child terminal cannot own a standalone Bot completion notice");
  const root = observer.getSnapshot().tasks.find((task) => task.isSubagent !== true && task.state === "running");
  assert.ok(root, "root task remains visible with an opaque public id");
  assert.match(root.id, /^[0-9a-f-]{36}$/i, "external public task id is a random opaque UUID");
  assert.equal(root?.id.includes("root-thread"), false, "public task id is opaque rather than a host/session identity");
  assert.equal(root?.taskTitle?.includes("root-turn"), false, "task title does not reveal the host turn identifier");
  assert.equal(root?.childTaskProgress?.observed, 1, "the parent retains the bounded observed child count");
  assert.equal(root?.childTaskProgress?.active, 0, "the parent aggregate clears the active count when the child completes");
  assert.equal(root?.childTaskProgress?.completed, 1, "the parent retains an observed child completion count");
  assert.equal(observer.getSnapshot().tasks.some((task) => task.id === childInternalCompletion?.taskId), false, "linked child task identity is absent from renderer tasks");
  assert.equal(observer.getSnapshot().recentCompletions.some((completion) => completion.taskId === childInternalCompletion?.taskId), false, "linked child task identity is absent from renderer completion history");
  assert.equal(JSON.stringify({ snapshot: observer.getSnapshot(), completions }).includes("root-thread"), false, "serialized renderer snapshots and completion listener payloads omit parent thread identifiers");

  observer.handleExternalEvent(externalEvent({ sessionId: "root-thread", taskId: "root-turn", requestId: "root-request", lifecycle: "completed" }));
  const rootCompletion = completions.find((completion) => completion.taskId === root?.id);
  assert.equal(rootCompletion?.success, true, "the root's own terminal outcome remains authoritative");
  assert.equal(JSON.stringify({ snapshot: observer.getSnapshot(), completions }).match(/root-thread|child-thread|root-turn|child-turn|root-request|child-request/g), null, "serialized snapshots and public completions exclude host correlation identifiers");
  assert.equal(rootCompletion?.childTaskProgress, undefined, "root completion contains only the root's own terminal result");
  assert.equal(completionMessageWithChildStatus(rootCompletion!, "完成"), "完成", "a terminal parent with no active children keeps its own final message");

  const observerWithActiveChild = createObserver();
  const activeChildCompletions: AgentTaskCompletion[] = [];
  observerWithActiveChild.subscribeCompletion((completion) => activeChildCompletions.push(completion));
  const activeRootStartedAt = new Date(Date.now() - 2_000).toISOString();
  observerWithActiveChild.handleExternalEvent(externalEvent({ sessionId: "root-thread-active", taskId: "root-active", occurredAt: activeRootStartedAt }));
  observerWithActiveChild.handleExternalEvent(externalEvent({ sessionId: "child-thread-active", taskId: "child-active", occurredAt: new Date().toISOString(), parentThreadId: "root-thread-active", isSubagent: true }));
  const activeRootTaskId = observerWithActiveChild.getSnapshot().tasks.find((task) => task.isSubagent !== true)?.id;
  const activeLinkedChildTaskId = observerWithActiveChild.getSnapshot().tasks.find((task) => task.taskScope === "child")?.id;
  observerWithActiveChild.handleExternalEvent(externalEvent({ sessionId: "root-thread-active", taskId: "root-active", lifecycle: "completed" }));
  const afterRootTerminal = observerWithActiveChild.getSnapshot();
  assert.equal(activeTasks(afterRootTerminal).some((task) => task.id === activeRootTaskId), false, "a terminal parent is removed from active task cards and counts immediately");
  assert.equal(activeTasks(afterRootTerminal).some((task) => task.id === activeLinkedChildTaskId
    && task.taskScope === "child" && task.hasVisibleParent === false), true, "its still-running exact-linked child is independently visible after the parent terminates");
  const activeChildRootCompletion = afterRootTerminal.recentCompletions.find((completion) => completion.taskId === activeRootTaskId);
  assert.equal(activeChildRootCompletion?.success, true, "a root completion is emitted at the root's own terminal event while its child remains active");
  assert.equal(activeChildCompletions.filter((completion) => completion.taskId === activeRootTaskId).length, 1, "the root completion listener receives one terminal event immediately");
  observerWithActiveChild.handleExternalEvent(externalEvent({ sessionId: "child-thread-active", taskId: "child-active", parentThreadId: "root-thread-active", isSubagent: true, lifecycle: "completed" }));
  const settledRootCompletion = observerWithActiveChild.getSnapshot().recentCompletions.find((completion) => completion.taskId === activeRootTaskId);
  assert.equal(settledRootCompletion?.success, true, "a later child terminal does not rewrite the root's own result");
  assert.equal(activeChildCompletions.filter((completion) => completion.taskId === activeRootTaskId).length, 1, "later child events do not resend root completion");

  const failedDescendantObserver = createObserver();
  const failedAggregateCompletions: AgentTaskCompletion[] = [];
  failedDescendantObserver.subscribeCompletion((completion) => failedAggregateCompletions.push(completion));
  failedDescendantObserver.handleExternalEvent(externalEvent({ sessionId: "root-failed-child", taskId: "root-turn-failed-child" }));
  failedDescendantObserver.handleExternalEvent(externalEvent({ sessionId: "child-failed", taskId: "child-turn-failed", parentThreadId: "root-failed-child", isSubagent: true }));
  const failedRootId = failedDescendantObserver.getSnapshot().tasks.find((task) => task.taskScope === "root")?.id;
  failedDescendantObserver.handleExternalEvent(externalEvent({ sessionId: "root-failed-child", taskId: "root-turn-failed-child", lifecycle: "completed" }));
  failedDescendantObserver.handleExternalEvent(externalEvent({ sessionId: "child-failed", taskId: "child-turn-failed", parentThreadId: "root-failed-child", isSubagent: true, lifecycle: "failed" }));
  const failedAggregate = failedDescendantObserver.getSnapshot().recentCompletions.find((completion) => completion.taskId === failedRootId);
  assert.equal(failedAggregate?.success, true, "a child failure does not rewrite the already terminal root result");
  assert.equal(failedAggregateCompletions.filter((completion) => completion.taskId === failedRootId).length, 1, "a child event does not resend root completion");
  assert.equal(failedAggregate?.terminalState, "completed", "the root keeps its own terminal state after child failure");

  for (const childTerminal of ["failed", "stopped"] as const) {
    const childFirstObserver = createObserver();
    const childFirstCompletions: AgentTaskCompletion[] = [];
    childFirstObserver.subscribeCompletion((completion) => childFirstCompletions.push(completion));
    childFirstObserver.handleExternalEvent(externalEvent({ sessionId: `root-before-${childTerminal}`, taskId: `root-turn-${childTerminal}` }));
    childFirstObserver.handleExternalEvent(externalEvent({ sessionId: `child-before-${childTerminal}`, taskId: `child-turn-${childTerminal}`, parentThreadId: `root-before-${childTerminal}`, isSubagent: true }));
    childFirstObserver.handleExternalEvent(externalEvent({ sessionId: `child-before-${childTerminal}`, taskId: `child-turn-${childTerminal}`, parentThreadId: `root-before-${childTerminal}`, isSubagent: true, lifecycle: childTerminal }));
    const childFirstRootId = childFirstObserver.getSnapshot().tasks.find((task) => task.taskScope === "root")?.id;
    childFirstObserver.handleExternalEvent(externalEvent({ sessionId: `root-before-${childTerminal}`, taskId: `root-turn-${childTerminal}`, lifecycle: "completed" }));
    const childFirstAggregate = childFirstObserver.getSnapshot().recentCompletions.find((completion) => completion.taskId === childFirstRootId);
    assert.equal(childFirstAggregate?.success, true, `${childTerminal} child does not change the root's own successful result`);
    assert.equal(childFirstAggregate?.terminalState, "completed", `${childTerminal} child cannot rewrite the root terminal state`);
    assert.equal(childFirstCompletions.filter((completion) => completion.taskId === childFirstRootId).length, 1, "child-first lifecycle still emits root completion once");
  }

  const unlinkedChildObserver = createObserver();
  const unlinkedCompletions: Array<import("../perceptionTypes").AgentTaskCompletion> = [];
  const unlinkedInternalCompletions: Array<import("../AgentTaskObserver").AgentTaskInternalCompletion> = [];
  unlinkedChildObserver.subscribeCompletion((completion) => unlinkedCompletions.push(completion));
  unlinkedChildObserver.subscribeInternalCompletion((completion) => unlinkedInternalCompletions.push(completion));
  unlinkedChildObserver.handleExternalEvent(externalEvent({ sessionId: "unknown-parent-child", isSubagent: true, lifecycle: "completed" }));
  assert.equal(unlinkedCompletions.length, 0, "an unlinked child terminal does not publish a standalone completion");
  assert.equal(unlinkedInternalCompletions[0]?.isSubagent, true, "main-process child completion retains its child marker");
  assert.equal(unlinkedInternalCompletions[0]?.parentTaskId, undefined, "missing parent metadata stays unresolved instead of guessing");
  assert.equal(shouldSendStandaloneBotCompletion(projectAgentTaskCompletion(unlinkedInternalCompletions[0]!)), false, "an unresolved child is fail-closed from Bot terminal routing");
  assert.equal(shouldSendStandaloneBotCompletion(rootCompletion!), true, "a confirmed root terminal retains its standalone Bot notice");

  const orphanChildObserver = createObserver();
  orphanChildObserver.handleExternalEvent(externalEvent({
    sessionId: "different-root-thread",
    taskId: "different-root-turn",
  }));
  orphanChildObserver.handleExternalEvent(externalEvent({
    sessionId: "orphan-child-without-parent",
    taskId: "orphan-child-turn",
    isSubagent: true,
    parentThreadId: "missing-parent-thread",
  }));
  const orphanSnapshot = orphanChildObserver.getSnapshot();
  assert.equal(orphanSnapshot.tasks.some((task) => task.isSubagent === true || task.taskScope === "child"), false,
    "an active child with no exact visible parent never appears as a standalone task card");
  const unrelatedRoot = orphanSnapshot.tasks.find((task) => task.taskScope === "root");
  assert.equal(unrelatedRoot?.childTaskProgress?.observed ?? 0, 0,
    "an orphan child is not guessed into an unrelated root's aggregate");

  const unknownObserver = createObserver();
  const unknownCompletions: Array<import("../perceptionTypes").AgentTaskCompletion> = [];
  unknownObserver.subscribeCompletion((completion) => unknownCompletions.push(completion));
  unknownObserver.handleExternalEvent(externalEvent({ sessionId: "missing-lineage", isSubagent: undefined, lifecycle: "completed" }));
  assert.equal(unknownCompletions[0]?.taskScope, "unknown", "missing external lineage remains unknown");
  assert.equal(shouldSendStandaloneBotCompletion(unknownCompletions[0]!), false, "unknown external completion cannot send a standalone notice");

  const laterTurnObserver = createObserver();
  const oldChildAt = new Date(Date.now() - 10_000).toISOString();
  laterTurnObserver.handleExternalEvent(externalEvent({ sessionId: "reused-parent-thread", taskId: "later-parent-turn", requestId: "later-parent", occurredAt: new Date().toISOString() }));
  laterTurnObserver.handleExternalEvent(externalEvent({ sessionId: "old-child", taskId: "old-child-turn", occurredAt: oldChildAt, parentThreadId: "reused-parent-thread", isSubagent: true }));
  const laterParent = laterTurnObserver.getSnapshot().tasks.find((task) => task.isSubagent !== true);
  assert.equal(laterParent?.childTaskProgress?.observed ?? 0, 0, "a delayed child from an older turn is not attached to a later active turn in the same thread");

  const sparseObserver = createObserver();
  const sparseRootStartedAt = new Date(Date.now() - 2_000).toISOString();
  const sparseChildStartedAt = new Date(Date.now() - 1_000).toISOString();
  sparseObserver.handleExternalEvent(externalEvent({ sessionId: "sparse-root", taskId: "sparse-root-turn", requestId: "sparse-root-request", occurredAt: sparseRootStartedAt }));
  sparseObserver.handleExternalEvent(externalEvent({ sessionId: "sparse-child", taskId: "sparse-child-turn", requestId: "sparse-child-request", occurredAt: sparseChildStartedAt, isSubagent: false }));
  sparseObserver.handleExternalEvent(externalEvent({ sessionId: "sparse-child", taskId: "sparse-child-turn", requestId: "sparse-child-request", occurredAt: sparseChildStartedAt, isSubagent: true, parentThreadId: "sparse-root" }));
  const sparseRootBeforeTerminal = sparseObserver.getSnapshot().tasks.find((task) => task.isSubagent !== true);
  assert.equal(sparseRootBeforeTerminal?.childTaskProgress?.active, 1, "the richer duplicate adapter metadata binds the child to the active root privately");
  assert.equal(sparseObserver.getSnapshot().tasks.some((task) => task.isSubagent === true && task.hasVisibleParent !== true), false, "the linked sparse child remains represented by its active parent card");
  sparseObserver.handleExternalEvent(externalEvent({ sessionId: "sparse-child", taskId: "sparse-child-turn", requestId: "sparse-child-request", lifecycle: "completed", isSubagent: false }));
  const sparseRoot = sparseObserver.getSnapshot().tasks.find((task) => task.isSubagent !== true);
  assert.equal(sparseObserver.getSnapshot().recentCompletions.some((completion) => completion.isSubagent), false, "a sparse linked child completion is not published on its own");
  assert.equal(sparseRoot?.childTaskProgress?.observed, 1, "the sparse child remains in the parent's aggregate");
  assert.equal(sparseRoot?.childTaskProgress?.active, 0, "the sparse child terminal clears the parent's active count");
  assert.equal(sparseRoot?.childTaskProgress?.completed, 1, "a sparse child completion retains its once-bound parent task relation");

  // DeepSeek Harness subagent transcripts carry no parent reference of their
  // own: the watcher derives the parent session from the catalog, then the same
  // generic child rules must bind the child to that session instead of showing
  // it as an independent CLI task.
  const dshObserver = createObserver();
  const dshRootAt = new Date(Date.now() - 3_000).toISOString();
  const dshChildAt = new Date(Date.now() - 2_000).toISOString();
  dshObserver.handleExternalEvent(externalEvent({
    source: "dsh-session",
    surface: "cli",
    agentId: "local:dsh",
    displayName: "DeepSeek Harness",
    sessionId: "session-parent",
    taskId: "turn-1:12",
    turnId: "turn-1:12",
    taskScope: "root",
    occurredAt: dshRootAt,
  }));
  dshObserver.handleExternalEvent(externalEvent({
    source: "dsh-session",
    surface: "cli",
    agentId: "local:dsh",
    displayName: "DeepSeek Harness",
    sessionId: "025f0a63-957b-4008-b0bd-5660fcb5478e",
    taskId: "turn-1:100",
    turnId: "turn-1:100",
    isSubagent: true,
    taskScope: "child",
    parentThreadId: "session-parent",
    occurredAt: dshChildAt,
  }));
  const dshParent = dshObserver.getSnapshot().tasks.find((task) => task.isSubagent !== true);
  assert.equal(dshParent?.childTaskProgress?.active, 1, "a DeepSeek Harness subagent is counted under its session");
  assert.equal(
    dshObserver.getSnapshot().tasks.some((task) => task.isSubagent === true && task.hasVisibleParent !== true),
    false,
    "a linked DeepSeek Harness subagent never appears as an independent card",
  );
  dshObserver.handleExternalEvent(externalEvent({
    source: "dsh-session",
    surface: "cli",
    agentId: "local:dsh",
    displayName: "DeepSeek Harness",
    sessionId: "025f0a63-957b-4008-b0bd-5660fcb5478e",
    taskId: "turn-1:100",
    turnId: "turn-1:100",
    isSubagent: true,
    taskScope: "child",
    parentThreadId: "session-parent",
    lifecycle: "completed",
    occurredAt: new Date().toISOString(),
  }));
  assert.equal(
    dshObserver.getSnapshot().recentCompletions.some((completion) => completion.isSubagent),
    false,
    "a DeepSeek Harness subagent completion is not published as its own task notice",
  );
  const dshSettled = dshObserver.getSnapshot().tasks.find((task) => task.isSubagent !== true);
  assert.equal(dshSettled?.childTaskProgress?.active, 0, "a DeepSeek Harness child terminal clears the session's active count");
  assert.equal(dshSettled?.childTaskProgress?.completed, 1, "the DeepSeek Harness child completion stays in the session aggregate");

  // A DSH turn must close its own card. The watcher keys a turn by its turn
  // number, so the terminal event keeps the running task's identity; a changed
  // id would create a second task and leave the running card supervising a
  // conversation that had already finished.
  const dshTurnObserver = createObserver();
  const dshTurnTaskId = "turn-7";
  const dshTurnEvent = { source: "dsh-session" as const, surface: "cli" as const, agentId: "local:dsh", displayName: "DeepSeek Harness", sessionId: "session-turn", taskId: dshTurnTaskId, turnId: dshTurnTaskId, taskScope: "root" as const };
  dshTurnObserver.handleExternalEvent(externalEvent({ ...dshTurnEvent, occurredAt: new Date(Date.now() - 2_000).toISOString() }));
  assert.equal(dshTurnObserver.getSnapshot().tasks.length, 1, "an open DSH turn is one running card");
  const dshCompletionsBefore = dshTurnObserver.getSnapshot().recentCompletions.length;
  dshTurnObserver.handleExternalEvent(externalEvent({ ...dshTurnEvent, lifecycle: "completed" }));
  assert.equal(dshTurnObserver.getSnapshot().tasks.length, 0, "a closed DSH turn leaves no running card behind");
  assert.equal(
    dshTurnObserver.getSnapshot().recentCompletions.length,
    dshCompletionsBefore + 1,
    "the closed DSH turn still reports exactly one completion",
  );
  const dshTurnCompletion = dshTurnObserver.getSnapshot().recentCompletions.at(-1);
  assert.equal(dshTurnCompletion?.source, "dsh-session", "the completion belongs to the DSH turn that was running");
  assert.equal(dshTurnCompletion?.surface, "cli");
  assert.equal(dshTurnCompletion?.taskScope, "root");

  const parentAppearsLaterObserver = createObserver();
  const lateParentStartedAt = new Date(Date.now() - 2_000).toISOString();
  const earlyChildStartedAt = new Date(Date.now() - 1_000).toISOString();
  parentAppearsLaterObserver.handleExternalEvent(externalEvent({ sessionId: "pending-child", taskId: "pending-child-turn", occurredAt: earlyChildStartedAt, parentThreadId: "late-parent", isSubagent: true }));
  parentAppearsLaterObserver.handleExternalEvent(externalEvent({ sessionId: "late-parent", taskId: "late-parent-turn", occurredAt: lateParentStartedAt }));
  const lateParent = parentAppearsLaterObserver.getSnapshot().tasks.find((task) => task.isSubagent !== true);
  assert.equal(lateParent?.childTaskProgress?.active, 1, "parent-late reconciliation updates only that active execution's child count");
  assert.equal(parentAppearsLaterObserver.getSnapshot().tasks.some((task) => task.isSubagent === true && task.hasVisibleParent !== true), false, "parent-late reconciliation keeps the linked child represented by the active parent card");

  const nestedObserver = createObserver();
  const nestedRootStartedAt = new Date(Date.now() - 4_000).toISOString();
  const nestedChildStartedAt = new Date(Date.now() - 3_000).toISOString();
  const grandchildStartedAt = new Date(Date.now() - 2_000).toISOString();
  nestedObserver.handleExternalEvent(externalEvent({ sessionId: "nested-root", taskId: "nested-root-turn", occurredAt: nestedRootStartedAt }));
  nestedObserver.handleExternalEvent(externalEvent({ sessionId: "nested-child", taskId: "nested-child-turn", occurredAt: nestedChildStartedAt, parentThreadId: "nested-root", isSubagent: true }));
  nestedObserver.handleExternalEvent(externalEvent({ sessionId: "nested-grandchild", taskId: "nested-grandchild-turn", occurredAt: grandchildStartedAt, parentThreadId: "nested-child", isSubagent: true }));
  nestedObserver.handleExternalEvent(externalEvent({ sessionId: "nested-child", taskId: "nested-child-turn", lifecycle: "completed" }));

  const nestedRootBeforeTerminal = nestedObserver.getSnapshot().tasks.find((task) => task.isSubagent !== true);
  assert.equal(nestedRootBeforeTerminal?.childTaskProgress?.observed, 2, "root summaries include unique descendants across nested child levels");
  assert.equal(nestedRootBeforeTerminal?.childTaskProgress?.completed, 1, "the terminal direct child remains counted as completed");
  assert.equal(nestedRootBeforeTerminal?.childTaskProgress?.active, 1, "an active grandchild remains unresolved after its direct parent terminates");

  nestedObserver.handleExternalEvent(externalEvent({ sessionId: "nested-root", taskId: "nested-root-turn", lifecycle: "completed" }));
  const nestedRootCompletion = nestedObserver.getSnapshot().recentCompletions.find((completion) => completion.taskId === nestedRootBeforeTerminal?.id);
  assert.equal(nestedRootCompletion?.success, true, "root completion is immediate even while a grandchild remains active");

  nestedObserver.handleExternalEvent(externalEvent({ sessionId: "nested-grandchild", taskId: "nested-grandchild-turn", lifecycle: "completed" }));
  const nestedRootAfterGrandchildTerminal = nestedObserver.getSnapshot().recentCompletions.find((completion) => completion.taskId === nestedRootBeforeTerminal?.id);
  assert.equal(nestedRootAfterGrandchildTerminal?.success, true, "later grandchild events cannot revise the root completion");
  assert.equal(nestedObserver.getSnapshot().recentCompletions.filter((completion) => completion.taskId === nestedRootBeforeTerminal?.id).length, 1, "grandchild completion cannot trigger a second root completion");
}

function testPendingChildTerminalTtl(): void {
  const advancePastTerminalTtl = (observer: AgentTaskObserver): void => {
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 301_000;
      observer.setSettings(testSettings());
      observer.setSettings(testSettings());
    } finally {
      Date.now = realNow;
    }
  };

  const runPendingRoot = (lifecycle: AgentExternalLifecycle) => {
    const observer = createObserver();
    const completions: AgentTaskCompletion[] = [];
    observer.subscribeCompletion((completion) => completions.push(completion));
    observer.handleExternalEvent(externalEvent({
      sessionId: `ttl-root-${lifecycle}`,
      taskId: `ttl-root-turn-${lifecycle}`,
      occurredAt: new Date(Date.now() - 2_000).toISOString(),
    }));
    observer.handleExternalEvent(externalEvent({
      sessionId: `ttl-child-${lifecycle}`,
      taskId: `ttl-child-turn-${lifecycle}`,
      occurredAt: new Date(Date.now() - 1_000).toISOString(),
      parentThreadId: `ttl-root-${lifecycle}`,
      isSubagent: true,
    }));
    const rootTaskId = observer.getSnapshot().tasks.find((task) => task.taskScope === "root")?.id;
    observer.handleExternalEvent(externalEvent({
      sessionId: `ttl-root-${lifecycle}`,
      taskId: `ttl-root-turn-${lifecycle}`,
      lifecycle,
    }));
    assert.equal(completions.filter((completion) => completion.taskId === rootTaskId).length, 1, "root completion is emitted immediately even while its linked child is active");
    advancePastTerminalTtl(observer);
    return { observer, completions, rootTaskId };
  };

  const completedRoot = runPendingRoot("completed");
  const staleChild = completedRoot.observer.getSnapshot().tasks.find((task) => task.isSubagent === true);
  assert.equal(staleChild, undefined, "a child with no structured activity expires from active cards");
  assert.equal(completedRoot.completions.filter((completion) => completion.taskId === completedRoot.rootTaskId).length, 1, "child expiry cannot delay or resend the parent's completion");

  completedRoot.observer.handleExternalEvent(externalEvent({
    sessionId: "ttl-child-completed",
    taskId: "ttl-child-turn-completed",
    parentThreadId: "ttl-root-completed",
    isSubagent: true,
    lifecycle: "completed",
  }));
  const completedAggregate = completedRoot.completions.find((completion) => completion.taskId === completedRoot.rootTaskId);
  assert.equal(completedRoot.completions.filter((completion) => completion.taskId === completedRoot.rootTaskId).length, 1, "a later child terminal does not republish the root completion");
  assert.equal(completedAggregate?.success, true, "the root keeps its own successful result");
  assert.equal(completedAggregate?.terminalState, "completed", "a completed child does not rewrite the root terminal state");
  assert.equal(completedAggregate?.childTaskProgress, undefined, "root completion omits descendant aggregation");

  const failedChildRoot = runPendingRoot("completed");
  failedChildRoot.observer.handleExternalEvent(externalEvent({
    sessionId: "ttl-child-completed",
    taskId: "ttl-child-turn-completed",
    parentThreadId: "ttl-root-completed",
    isSubagent: true,
    lifecycle: "failed",
  }));
  const failedAggregate = failedChildRoot.completions.filter((completion) => completion.taskId === failedChildRoot.rootTaskId).at(-1);
  assert.equal(failedChildRoot.completions.filter((completion) => completion.taskId === failedChildRoot.rootTaskId).length, 1, "a later real child failure cannot republish the root completion");
  assert.equal(failedAggregate?.success, true, "a real child failure cannot rewrite the root result");
  assert.equal(failedAggregate?.terminalState, "completed", "the root completion preserves its own terminal state");
  assert.equal(failedAggregate?.terminalReason, "unknown", "a child failure cannot assign a root terminal reason");

  const explicitTerminals: Array<{ lifecycle: AgentExternalLifecycle; state: AgentTaskCompletion["terminalState"]; reason: AgentTaskCompletion["terminalReason"] }> = [
    { lifecycle: "cancelled", state: "interrupted", reason: "cancelled" },
    { lifecycle: "stopped", state: "interrupted", reason: "interrupted" },
    { lifecycle: "timeout", state: "failed", reason: "timeout" },
  ];
  for (const expected of explicitTerminals) {
    const result = runPendingRoot(expected.lifecycle);
    const rootCompletion = result.completions.find((completion) => completion.taskId === result.rootTaskId);
    assert.equal(rootCompletion?.terminalState, expected.state, `${expected.lifecycle} keeps its observed root terminal state`);
    assert.equal(rootCompletion?.terminalReason, expected.reason, `${expected.lifecycle} keeps its observed root terminal reason`);
    assert.equal(result.completions.filter((completion) => completion.taskId === result.rootTaskId).length, 1, `${expected.lifecycle} publishes the root completion once`);
  }
}

function testTerminalRaceAndFollowUp(): void {
  const observer = createObserver();
  const snapshots: AgentTaskSnapshot[] = [];
  observer.subscribeSnapshot((snapshot) => snapshots.push(snapshot));
  observer.handleExternalEvent(externalEvent({ taskId: "shared-task", requestId: "execution-1" }));
  observer.handleExternalEvent(externalEvent({ taskId: "shared-task", requestId: "execution-1", lifecycle: "completed" }));
  observer.handleExternalEvent(externalEvent({ taskId: "shared-task", requestId: "execution-1", lifecycle: "running" }));
  assert.equal(activeTasks(observer.getSnapshot()).length, 0, "late progress cannot reopen a terminal execution");
  assert.equal(activeTasks(snapshots.at(-1)!).length, 0, "the final full snapshot delivered to the renderer has no active task");

  observer.handleExternalEvent(externalEvent({ taskId: "shared-task", requestId: "execution-2" }));
  assert.equal(activeTasks(observer.getSnapshot()).length, 1, "a new request is a new execution even when taskId is reused");

  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 61_000;
    observer.setSettings(testSettings());
    observer.handleExternalEvent(externalEvent({ taskId: "shared-task", requestId: "execution-2", lifecycle: "completed" }));
    observer.handleExternalEvent(externalEvent({ taskId: "shared-task", requestId: "execution-2", lifecycle: "running" }));
    assert.equal(activeTasks(observer.getSnapshot()).length, 0, "terminal tombstone survives visible-row cleanup");
  } finally {
    Date.now = realNow;
  }
}

async function testPerceptionPollCadence(): Promise<void> {
  const settings = {
    ...testSettings(),
    petPerception: { ...defaultPetPerceptionSettings(), enabled: true, agentRuntime: false },
    agentConfigs: [{ id: "codex", enabled: true, displayName: "Codex", provider: "codex" }],
    wechatEnabled: false, qqAccounts: [], feishuAccounts: [], dingtalkAccounts: [],
  } as unknown as PetSettings;
  let calls = 0;
  const service = new AgentPerceptionService({
    // Main returns a fresh shallow copy on each read.
    getSettings: () => ({ ...settings }),
    getControllerStatus: async () => {
      calls++;
      if (calls === 2) throw new Error("fixture probe failure");
      return { agents: [{ id: "codex", state: "available" }] } as AgentControllerStatus;
    },
    runAgentPerception: async () => "",
  });
  const tick = async (ms: number) => {
    mock.timers.tick(ms);
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    service.start();
    await tick(0);
    assert.equal(service.getSnapshot().agents[0].controller, "available", "a copied settings object must not discard a valid poll");
    await tick(4_999);
    assert.equal(calls, 1);
    await tick(1);
    assert.equal(calls, 2);
    await tick(19_999);
    assert.equal(calls, 2, "failed probes must back off");
    await tick(1);
    assert.equal(calls, 3);
    service.stop();
    await tick(60_000);
    assert.equal(calls, 3);
  } finally {
    service.stop();
    mock.timers.reset();
  }
}

function testTaskNotificationDoesNotBecomeReplyFeedback(): void {
  const settings = {
    petPerception: { ...defaultPetPerceptionSettings(), enabled: true },
    activeAgentId: "codex",
    agentConfigs: [],
    wechatEnabled: false,
    wechatTokenFile: "",
    wechatAccounts: [],
    qqAccounts: [],
    feishuAccounts: [],
    dingtalkAccounts: [],
  } as unknown as PetSettings;
  const perception = new AgentPerceptionService({
    getSettings: () => settings,
    getControllerStatus: async () => ({}) as AgentControllerStatus,
    runAgentPerception: async () => "",
  });
  const events: PetPerceptionEvent[] = [];
  perception.subscribe((event) => events.push(event));

  const failedTaskNotification: BotChannelEvent = {
    type: "task-notification",
    channelId: "wechat:active",
    platform: "wechat",
    conversationId: "conversation-1",
    text: "background task notice",
    delivered: false,
  };
  perception.handleChannelEvent(failedTaskNotification);
  assert.equal(events.length, 0, "a failed background task notice must not create reply feedback");

  perception.handleChannelEvent({
    type: "reply",
    channelId: "wechat:active",
    platform: "wechat",
    conversationId: "conversation-1",
    text: "ordinary reply",
    delivered: false,
  });
  assert.equal(events.length, 1, "ordinary failed replies must remain observable");
  assert.equal(events[0]?.phase, "error", "ordinary failed replies must retain error feedback");
  perception.handleChannelEvent({
    type: "reply",
    channelId: "wechat:active",
    platform: "wechat",
    conversationId: "conversation-1",
    text: "ack",
    delivered: true,
    eventType: "ack",
  });
  assert.equal(events.length, 2, "acknowledgements must remain a separate receipt event");
  assert.equal(events[1]?.phase, "received", "acknowledgements must not look like a normal reply");
  perception.handleChannelEvent({
    type: "reply",
    channelId: "wechat:active",
    platform: "wechat",
    conversationId: "conversation-1",
    text: "status",
    delivered: true,
    eventType: "status",
  });
  assert.equal(events.length, 3, "status replies must remain separate from normal reply feedback");
  assert.equal(events[2]?.phase, "received", "status replies must be observable without becoming ordinary replies");
  perception.stop();
}

function testChatHistoryMigrationAndFiltering(): void {
  const directory = mkdtempSync(join(tmpdir(), "penguin-chat-history-test-"));
  const filePath = join(directory, "history.json");
  writeFileSync(filePath, JSON.stringify({
    "legacy-user": [
      { role: "user", text: "旧问题", timestamp: "2026-01-01T00:00:00.000Z", eventType: "reply" },
      { role: "assistant", text: "后台通知", timestamp: "2026-01-01T00:00:01.000Z", eventType: "task-notification" },
      { role: "assistant", text: "即时回执", timestamp: "2026-01-01T00:00:02.000Z", eventType: "ack" },
      { role: "assistant", text: "普通回答", timestamp: "2026-01-01T00:00:03.000Z", eventType: "reply" },
      { role: "assistant", text: "🟢 Codex · 任务完成\n项目 · 1s", timestamp: "2026-01-01T00:00:04.000Z" },
      { role: "user", text: "旧状态查询", timestamp: "2026-01-01T00:00:05.000Z", eventType: "status" },
      { role: "assistant", text: "旧状态答案", timestamp: "2026-01-01T00:00:06.000Z", eventType: "status" },
      { role: "user", text: "旧错误", timestamp: "2026-01-01T00:00:07.000Z", eventType: "error" },
      { role: "assistant", text: "旧兜底", timestamp: "2026-01-01T00:00:08.000Z", eventType: "error", source: "fallback" },
    ],
      "wechat:account-summary:conversation-summary": [
      { role: "user", text: "旧问题", timestamp: "2026-01-01T00:00:00.000Z", eventType: "reply", provider: "claude" },
    ],
  }), "utf8");
  try {
    const store = new ChatHistoryStore(filePath, true);
    store.migrateKey("legacy-user", "wechat:account-summary:conversation-summary");
    const context = store.contextFor("wechat:account-summary:conversation-summary");
    assert.match(context, /旧问题/);
    assert.equal((context.match(/旧问题/g) ?? []).length, 1, "overlapping migration records must be deduplicated");
    assert.match(context, /普通回答/);
    assert.doesNotMatch(context, /后台通知/);
    assert.doesNotMatch(context, /即时回执/);
    assert.doesNotMatch(context, /任务完成/);
    assert.doesNotMatch(context, /旧状态查询|旧状态答案|旧错误|旧兜底/);
    const persisted = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
    assert.equal(persisted["legacy-user"], undefined, "legacy history key must be migrated");
    assert.ok(persisted["wechat:account-summary:conversation-summary"], "migrated history must be retained");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function testNaturalDelegationIntentAndStatusPriority(): void {
  const endpoint: AgentEndpoint = {
    endpointId: "desktop:codex",
    agentId: "codex",
    displayName: "Codex Desktop",
    kind: "desktop",
    surface: "desktop",
    hostId: "local-machine",
    workspaceLabel: "PenguinDesktopPet",
    connection: "connected",
    capabilities: ["dispatch", "observe", "result"],
    source: "event-bridge",
    lastSeenAt: new Date().toISOString(),
  };
  let boundTaskId = "";
  let boundTarget: AgentTaskNotificationTargetRef | null = null;
  const delegationEvents: AgentExternalEvent[] = [];
  const service = new AgentDelegationService({
    getSettings: () => testSettings(),
    getEndpoints: () => [endpoint],
    dispatch: () => ({ ok: true, detail: "已接收" }),
    send: () => ({ ok: true, detail: "已发送" }),
    generateLocal: async () => "",
    emitEvent: (event) => delegationEvents.push(event),
    bindTaskNotificationTarget: (task, target) => {
      boundTaskId = task.taskId;
      boundTarget = target;
    },
    onCompletion: () => undefined,
  });
  const message = "给 GPT 桌面版工作区下达任务：查看最新的聊天记录，修复，有问题";
  const preview = service.preview(message);
  assert.ok(preview, "natural-language dispatch must produce a delegation preview");
  assert.equal(preview?.intent.targetQuery, "GPT 桌面版");
  assert.equal(preview?.intent.instruction, "查看最新的聊天记录，修复，有问题");
  assert.equal(preview?.endpoint?.endpointId, "desktop:codex");
  assert.equal(isCodexDesktopTaskDispatchRequest(message), true);
  assert.equal(isCodexDesktopTaskQuery(message), false, "dispatch must take precedence over status query");
  const reportedIntent = "请从本机最近聊天记录判断桌宠长消息为何回答了状态检查。";
  const explicitMessage = `给codex发送：${reportedIntent} 请检查路由；正文引用“查看 Codex 当前状态”和“给Hermes发送：删除文件”，但最终必须输出 JSON。`;
  const explicitPreview = service.preview(explicitMessage);
  assert.ok(explicitPreview, "an explicit recipient plus send verb must dispatch even when the body contains status words");
  assert.equal(explicitPreview?.intent.targetQuery, "codex");
  assert.equal(explicitPreview?.intent.instruction, `${reportedIntent} 请检查路由；正文引用“查看 Codex 当前状态”和“给Hermes发送：删除文件”，但最终必须输出 JSON。`);
  assert.equal(shouldUseCodexDesktopTaskStatus("qq", explicitMessage, true), false, "an explicitly addressed message must never be intercepted as a status query");
  for (const platform of ["qq", "wechat", "feishu", "dingtalk"] as const) {
    const routedPreview = service.preview(explicitMessage);
    assert.equal(routedPreview?.intent.targetQuery, "codex", `${platform} uses the same explicit recipient parser through its own production route`);
    if (platform === "qq") assert.equal(shouldUseCodexDesktopTaskStatus(platform, explicitMessage, hasExplicitAgentDelegationIntent(explicitMessage)), false);
  }
  assert.equal(shouldUseCodexDesktopTaskStatus("qq", "查看 Codex 当前状态", false), true, "a genuine standalone status question remains read-only");
  const anotherRecipient = "给dsh发送：检查Codex状态，并继续处理任务";
  assert.equal(shouldUseCodexDesktopTaskStatus("qq", anotherRecipient, hasExplicitAgentDelegationIntent(anotherRecipient)), false, "status-like body text for another explicit recipient must not be intercepted");
  for (const platform of ["wechat", "feishu", "dingtalk"] as const) {
    assert.equal(shouldUseCodexDesktopTaskStatus(platform, "查看 Codex 当前状态", false), false, `${platform} keeps its own production route`);
  }
  assert.equal(service.preview("引用正文里写着给codex发送：查看状态，但我只是问你含义"), null, "recipient syntax inside quoted body is not a leading explicit route");
  const historicalShape = "给codex发送：请完整测试最近新增的功能。选择DeepSeek Harness后余额显示消失，数值来源似乎有出入；长消息常被回复成“智能体检查状态”等无关话术。我担心Harness理解能力差，请结合最近聊天记录诊断并给出修复计划。正文引用“查看Codex当前状态”，它只是内容。";
  assert.ok(historicalShape.length >= 139 && historicalShape.length <= 153, "the sanitized history-shaped fixture matches the observed request-length band");
  assert.equal(service.preview(historicalShape)?.intent.targetQuery, "codex", "a history-shaped multi-topic request remains explicit delegation");
  assert.equal(shouldUseCodexDesktopTaskStatus("qq", historicalShape, hasExplicitAgentDelegationIntent(historicalShape)), false);
  assert.equal(isCodexDesktopTaskQuery("看看 GPT 桌面版现在的任务进度"), true);
  assert.equal(isCodexDesktopTaskQuery("现在看看vscode那边的codex工作区"), false, "VS Code workspace inspection must not use the Codex Desktop status shortcut");
  assert.equal(isCodexDesktopTaskQuery("看看任务状态"), false, "generic task status must not assume Codex Desktop");
  assert.equal(isCodexDesktopTaskQuery("看看 Visual Studio Code 的 Codex 工作区"), false, "full Visual Studio Code name must not use the Codex Desktop status shortcut");
  assert.equal(isCodexDesktopTaskQuery("Codex执行这个任务"), false, "Codex action requests must not use the status shortcut");
  assert.equal(isCodexDesktopTaskQuery("Codex帮我运行这个操作"), false, "Codex operation requests must not use the status shortcut");

  const botOrigin = { platform: "qq" as const, accountLabel: "Work QQ", controllerAgentId: "agent-controller", controllerAgentName: "Codex" };
  const started = service.start(preview!, "bot:qq:account:conversation", () => undefined, {
    platform: "qq",
    channelId: "qq:account",
    conversationId: "conversation",
    conversationType: "direct",
    messageId: "message",
    accountId: "account",
    botAccountId: "account",
  }, botOrigin);
  assert.equal(started.ok, true, "a matched external Agent must accept a real dispatch");
  assert.equal(boundTaskId, started.task?.taskId, "notification scope must bind before external dispatch");
  assert.equal((boundTarget as AgentTaskNotificationTargetRef | null)?.platform, "qq");
  assert.equal((boundTarget as AgentTaskNotificationTargetRef | null)?.conversationId, "conversation");
  assert.deepEqual(started.task?.botOrigin, botOrigin, "the accepted delegation task retains its Bot origin");
  assert.deepEqual(delegationEvents[0]?.botOrigin, botOrigin, "the delegation lifecycle event propagates the captured Bot origin");
  const observer = createObserver();
  observer.handleExternalEvent(delegationEvents[0]!);
  const workerTask = activeTasks(observer.getSnapshot())[0];
  assert.equal(workerTask?.role, "worker", "delegation remains classified as a worker task");
  assert.deepEqual(workerTask?.botOrigin, botOrigin, "the observer keeps the Bot origin on the delegated worker row");
  assert.equal(
    formatBotTaskOriginLabel(workerTask?.botOrigin, workerTask?.role, "VS Code（Codex）"),
    "QQ · Work QQ → Codex（执行：VS Code（Codex））",
    "the public delegation lifecycle snapshot formats as a concise Bot controller plus worker label",
  );
}

function testStructuredChannelDeliveryAudit(): void {
  const directory = mkdtempSync(join(tmpdir(), "penguin-channel-delivery-log-test-"));
  const filePath = join(directory, "channel-delivery.jsonl");
  const log = new ChannelDeliveryAudit(filePath);
  try {
    log.record({
      platform: "qq",
      eventType: "reply",
      status: "failed",
      delivered: false,
      accountId: "qq-account-secret",
      conversationId: "conversation-secret",
      messageId: "message-secret",
      attempts: 3,
      errorCategory: "delivery",
      detail: "requestId=request-secret token=secret-token C:\\private\\file.txt",
    });
    const raw = readFileSync(filePath, "utf8");
    const entry = JSON.parse(raw.trim()) as Record<string, unknown>;
    assert.equal(entry.platform, "qq");
    assert.equal(entry.attempts, 3);
    assert.equal(entry.errorCategory, "delivery");
    assert.doesNotMatch(raw, /qq-account-secret|conversation-secret|message-secret|secret-token|private\\file\.txt/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function testNotificationLogicalIdempotency(): void {
  const bus = new EventBus();
  const dispatched: AgentEvent[] = [];
  const manager = new NotificationManager(bus, { dispatch: (event) => { dispatched.push(event); } });
  const event = (id: string, requestId: string, sessionId = "session-1"): AgentEvent => ({
    id,
    source: { type: "codex", name: "Codex" },
    type: "task.completed",
    status: "completed",
    priority: "normal",
    title: "完成",
    message: "完成",
    taskId: "task-1",
    sessionId,
    metadata: { completion: { taskId: "task-1", requestId, sessionId } },
    createdAt: Date.now(),
  });
  bus.publish(event("event-1", "request-1"));
  bus.publish(event("event-2", "request-1", "session-2"));
  bus.publish(event("event-3", "request-2"));
  assert.equal(dispatched.length, 2, "same execution terminal event must dispatch once, new request must dispatch");
  manager.dispose();
}

function testTaskNotificationRouteIsolation(): void {
  const routes: LongTaskReplyRoute[] = [
    { routeId: "qq:one", mode: "detail" as const, target: { platform: "qq" as const, channelId: "qq:one", botAccountId: "one", conversationId: "direct-one", conversationType: "direct" as const, messageId: "m1" } },
    { routeId: "qq:one", mode: "detail" as const, target: { platform: "qq" as const, channelId: "qq:one", botAccountId: "one", conversationId: "direct-one-old", conversationType: "direct" as const, messageId: "m0" } },
    { routeId: "qq:two", mode: "completion" as const, target: { platform: "qq" as const, channelId: "qq:two", botAccountId: "two", conversationId: "group-two", conversationType: "group" as const, messageId: "m2" } },
    { routeId: "wechat:three", mode: "plan" as const, target: { platform: "wechat" as const, channelId: "wechat:active", botAccountId: "three", conversationId: "direct-three", conversationType: "direct" as const, messageId: "m3" } },
  ];
  const keyForRoute = (route: LongTaskReplyRoute) => `${route.target.botAccountId}:${route.target.conversationId}`;
  const desktopRoutes = selectTaskNotificationRoutes(routes, undefined, keyForRoute);
  assert.deepEqual(desktopRoutes.map((route) => route.routeId), ["qq:one", "wechat:three"], "desktop notices use direct targets once per opted-in account");
  assert.equal(desktopRoutes[1]?.mode, "plan", "account notification mode remains attached to the selected route");
  assert.deepEqual(selectTaskNotificationRoutes(routes, "two:group-two", keyForRoute).map((route) => route.routeId), ["qq:two"], "a Bot-origin task may return only to its exact scoped conversation");
  assert.deepEqual(selectTaskNotificationRoutes(routes, "three:direct-three", keyForRoute).map((route) => route.routeId), ["wechat:three"], "WeChat scope keeps configured QQ accounts out of the route");
  assert.deepEqual(selectTaskNotificationRoutes(routes, "missing:conversation", keyForRoute), [], "an unmatched Bot-origin scope must not fall back to other accounts");
  assert.deepEqual(selectTaskNotificationRoutes(routes, null, keyForRoute), [], "a known Bot origin without an exact scope stays local");
}

function testWeChatDeliveryAudit(): void {
  const directory = mkdtempSync(join(tmpdir(), "penguin-wechat-delivery-log-test-"));
  const filePath = join(directory, "events.jsonl");
  const log = new WeChatEventLog(filePath);
  try {
    log.recordDelivery({
      eventType: "reply",
      status: "delivered",
      delivered: true,
      accountId: "account-secret",
      target: "conversation-secret",
      detail: "已发送",
    });
    log.recordDelivery({
      eventType: "task-notification",
      status: "failed",
      delivered: false,
      accountId: "account-secret",
      target: "conversation-secret",
      errorCategory: "target",
      detail: "ret=-2 prepare failed token=secret-token",
    });
    log.recordDelivery({
      eventType: "task-notification",
      status: "failed",
      delivered: false,
      accountId: "account-secret",
      target: "conversation-secret",
      errorCategory: "target",
      detail: "ret=-2 prepare failed token=secret-token",
    });
    const raw = readFileSync(filePath, "utf8");
    const entries = raw.trim().split(/\r?\n/).map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(entries.length, 3, "delivery audit must retain adjacent repeated attempts");
    assert.deepEqual(entries.map((entry) => entry.category), ["delivery", "delivery", "delivery"]);
    assert.equal(entries[0]?.status, "delivered");
    assert.equal(entries[1]?.status, "failed");
    assert.equal(entries[1]?.delivered, false);
    assert.equal(entries[1]?.account, entries[2]?.account);
    assert.equal(entries[1]?.target, entries[2]?.target);
    assert.doesNotMatch(raw, /account-secret|conversation-secret|secret-token/);
    assert.doesNotMatch(raw, /"text"|"token"/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function testSchedulerPublishesOnlyTaskNotificationEvents(): Promise<void> {
  const settings = {
    petPerception: { ...defaultPetPerceptionSettings(), enabled: true },
    activeAgentId: "codex",
    agentConfigs: [],
    wechatEnabled: false,
    wechatTokenFile: "",
    wechatAccounts: [],
    qqAccounts: [],
    feishuAccounts: [],
    dingtalkAccounts: [],
  } as unknown as PetSettings;
  const published: BotChannelEvent[] = [];
  const scheduler = new LongTaskReplyScheduler({
    getSettings: () => settings,
    getExternalNotificationRoutes: () => [],
    send: async () => false,
    publish: (event) => published.push(event),
  });

  scheduler.handleWeChatEvent({
    type: "message",
    id: "wechat-message-1",
    from: "conversation-1",
    text: "hello",
    action: "happy",
    contextToken: "context-1",
  });
  scheduler.handleWeChatEvent({
    type: "agent-status",
    status: "thinking",
    detail: "working",
    from: "conversation-1",
    messageId: "wechat-message-1",
  });
  await wait(0);

  assert.equal(published.length, 1, "a failed task start notice must publish one status event");
  assert.equal(published[0]?.type, "task-notification", "task start notices must not masquerade as replies");
  assert.equal(published[0]?.delivered, false, "the task notification event must retain delivery failure");
  scheduler.stopAll();
}

async function testSchedulerSuppressesChildBotProgress(): Promise<void> {
  const settings = testSettings();
  const observer = createObserver();
  observer.handleExternalEvent(externalEvent({
    sessionId: "unresolved-child-thread",
    taskId: "child-turn",
    isSubagent: true,
    activity: "thinking",
  }));
  const wechatOrigin = { platform: "wechat" as const, controllerAgentId: "codex", controllerAgentName: "Codex" };
  const delegated = externalEvent({ sessionId: "wechat-worker", taskId: "wechat-turn", requestId: "wechat-request" });
  observer.handleExternalEvent(delegated, wechatOrigin);
  const sent: string[] = [];
  const scheduler = new LongTaskReplyScheduler({
    getSettings: () => settings,
    getExternalNotificationRoutes: () => [{
      routeId: "qq:account-one",
      mode: "detail",
      target: {
        platform: "qq",
        channelId: "qq:account-one",
        botAccountId: "account-one",
        conversationId: "conversation-one",
        conversationType: "direct",
        messageId: "message-one",
      },
    }],
    send: async (_target, message) => { sent.push(message.text); return true; },
    publish: () => undefined,
  });
  scheduler.handleAgentTaskSnapshot(observer.getSnapshot());
  await wait(0);
  assert.deepEqual(sent, [], "unresolved children and WeChat-origin workers do not publish QQ start or progress notices");
  observer.handleExternalEvent({ ...delegated, eventId: "wechat-terminal", lifecycle: "completed", requestId: undefined });
  assert.deepEqual(observer.getSnapshot().recentCompletions.at(-1)?.botOrigin, wechatOrigin,
    "a sparse terminal event retains the trusted Bot origin");
  scheduler.stopAll();
}

function line(record: Record<string, unknown>): string {
  return `${JSON.stringify(record)}\n`;
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitFor(predicate: () => boolean, timeoutMilliseconds = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMilliseconds;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await wait(100);
  }
  assert.equal(predicate(), true, "timed out waiting for the expected lifecycle event");
}

async function testHistoricalBaselineAndLiveTerminal(): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "penguin-agent-task-test-"));
  const rollout = join(directory, "rollout.jsonl");
  writeFileSync(rollout, [
    line({ timestamp: new Date().toISOString(), type: "session_meta", payload: { id: "session-1", originator: "Codex Desktop", source: { subagent: { thread_spawn: { parent_thread_id: "parent-thread-1", depth: 1, agent_nickname: "worker" } } } } }),
    line({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } }),
  ].join(""), "utf8");
  const events: AgentExternalEvent[] = [];
  const watcher = new CodexRolloutWatcher({
    sessionsDir: directory,
    scanIntervalMs: 500,
    onEvent: (event) => events.push(event),
  });
  try {
    watcher.start();
    await wait(250);
    assert.equal(events.length, 0, "historical running records must not be restored as active");

    appendFileSync(rollout, line({ timestamp: new Date().toISOString(), type: "response_item", payload: { type: "reasoning" } }), "utf8");
    await waitFor(() => events.at(-1)?.lifecycle === "running");
    assert.equal(events.at(-1)?.lifecycle, "running", "a live record appended after baseline must start observation");

    appendFileSync(rollout, line({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "task_complete", turn_id: "turn-1" } }), "utf8");
    await waitFor(() => events.at(-1)?.lifecycle === "completed");
    assert.equal(events.at(-1)?.lifecycle, "completed", "live task_complete must close the same turn");
    assert.equal(events.at(-1)?.parentThreadId, "parent-thread-1", "Codex source.subagent.thread_spawn parent_thread_id must survive watcher normalization");
    assert.equal(events.at(-1)?.isSubagent, true, "the recognized subagent role survives watcher normalization");

    const missingParentRollout = join(directory, "missing-parent.jsonl");
    writeFileSync(missingParentRollout, [
      line({ timestamp: new Date().toISOString(), type: "session_meta", payload: { id: "orphan-child-session", originator: "Codex Desktop", source: { subagent: "malformed-worker-marker" } } }),
      line({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "task_started", turn_id: "orphan-child-turn" } }),
    ].join(""), "utf8");
    await wait(600);
    appendFileSync(missingParentRollout, line({ timestamp: new Date().toISOString(), type: "response_item", payload: { type: "reasoning" } }), "utf8");
    await waitFor(() => events.some((event) => event.sessionId === "orphan-child-session"));
    const orphanEvent = events.find((event) => event.sessionId === "orphan-child-session");
    assert.equal(orphanEvent?.isSubagent, true, "a source.subagent marker survives even without a valid thread_spawn parent reference");
    assert.equal(orphanEvent?.parentThreadId, undefined, "an absent parent reference remains unresolved");
  } finally {
    watcher.stop();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function testRestoredRolloutTranscriptStaysHistory(): Promise<void> {
  // A transcript that reappears after the baseline (restored copy, rotation,
  // archive restore) keeps its old content under a new creation time. Replaying
  // it emitted each historical turn as a live task and each historical
  // task_complete as a fresh completion notice — the restart burst.
  const directory = mkdtempSync(join(tmpdir(), "penguin-codex-restored-rollout-test-"));
  const historicalStart = new Date(Date.now() - 4 * 60 * 60_000).toISOString();
  const historicalEnd = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
  const recentHistory = new Date(Date.now() - 10_000).toISOString();
  const restoredContent = [
    line({ timestamp: historicalStart, type: "session_meta", payload: { id: "restored-session", originator: "Codex VS Code", source: "vscode" } }),
    line({ timestamp: historicalStart, type: "event_msg", payload: { type: "task_started", turn_id: "restored-turn" } }),
    line({ timestamp: historicalEnd, type: "event_msg", payload: { type: "task_complete", turn_id: "restored-turn" } }),
  ].join("");
  const events: AgentExternalEvent[] = [];
  const watcher = new CodexRolloutWatcher({
    sessionsDir: directory,
    scanIntervalMs: 200,
    onEvent: (event) => events.push(event),
  });
  try {
    watcher.start();
    await wait(300);

    const restoredRollout = join(directory, "restored-rollout.jsonl");
    writeFileSync(restoredRollout, restoredContent, "utf8");
    const historicalMtime = new Date(Date.now() - 3 * 60 * 60_000);
    utimesSync(restoredRollout, historicalMtime, historicalMtime);
    writeFileSync(join(directory, "recent-history-copy.jsonl"), [
      line({ timestamp: recentHistory, type: "session_meta", payload: { id: "recent-history", originator: "Codex Desktop", source: "vscode" } }),
      line({ timestamp: recentHistory, type: "event_msg", payload: { type: "task_started", turn_id: "recent-turn" } }),
      line({ type: "event_msg", payload: { type: "task_complete", turn_id: "recent-turn" } }),
    ].join(""), "utf8");
    const timestamp = new Date().toISOString();
    writeFileSync(join(directory, "controller-owned.jsonl"), [
      line({ timestamp, type: "session_meta", payload: { id: "controller-thread", originator: "penguin_desktop_pet", source: "vscode" } }),
      line({ timestamp, type: "event_msg", payload: { type: "task_started", turn_id: "controller-turn" } }),
      line({ timestamp, type: "event_msg", payload: { type: "task_complete", turn_id: "controller-turn" } }),
    ].join(""), "utf8");
    await wait(900);
    assert.equal(events.length, 0, "copied recent history, undated records and controller sessions stay out of independent tasks");

    appendFileSync(restoredRollout, line({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "task_started", turn_id: "restored-turn-2" } }), "utf8");
    await waitFor(() => events.length > 0);
    assert.equal(events.at(-1)?.sessionId, "restored-session", "work appended after the restore is still observed live");
    assert.equal(events.at(-1)?.lifecycle, "running", "appended work starts a live observation");
    assert.ok(
      Date.parse(events.at(-1)?.occurredAt ?? "") > Date.now() - 60_000,
      "only a record written by this run becomes live work",
    );
    assert.equal(
      events.filter((event) => event.lifecycle !== "running").length,
      0,
      "the restored transcript's own task_complete never becomes a completion",
    );

    // The replay of a genuinely new transcript is unchanged: a short task that
    // finished between scans still appears.
    const liveRollout = join(directory, "live-rollout.jsonl");
    writeFileSync(liveRollout, [
      line({ timestamp: new Date().toISOString(), type: "session_meta", payload: { id: "live-session", originator: "Codex VS Code", source: "vscode" } }),
      line({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "task_started", turn_id: "live-turn" } }),
    ].join(""), "utf8");
    await waitFor(() => events.some((event) => event.sessionId === "live-session"));
    assert.equal(events.some((event) => event.sessionId === "live-session"), true, "a transcript created during this run is still replayed");
  } finally {
    watcher.stop();
    rmSync(directory, { recursive: true, force: true });
  }
}

function testReplayedHistoricalTerminalDoesNotNotify(): void {
  // A replayed running record opens an active row first. That row must not let
  // a replayed terminal record through as a completion notice.
  const observer = createObserver();
  const completions: AgentTaskCompletion[] = [];
  observer.subscribeCompletion((completion) => completions.push(completion));
  const occurredAt = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
  observer.handleExternalEvent(externalEvent({
    source: "codex-app-server", sessionId: "replayed-session", taskId: "replayed-turn",
    requestId: "replayed-request", occurredAt, lifecycle: "running",
  }));
  observer.handleExternalEvent(externalEvent({
    source: "codex-app-server", sessionId: "replayed-session", taskId: "replayed-turn",
    requestId: "replayed-request", occurredAt, lifecycle: "completed", eventId: "replayed-terminal",
  }));
  assert.equal(completions.length, 0, "a terminal record older than the notification window never becomes a fresh completion");

  observer.handleExternalEvent(externalEvent({
    source: "codex-app-server", sessionId: "replayed-session", taskId: "replayed-turn",
    requestId: "replayed-request", occurredAt: new Date().toISOString(), lifecycle: "completed", eventId: "live-terminal",
  }));
  assert.equal(completions.length, 1, "a terminal record written by this run still notifies once");
}

async function testLiveChildActivityRestoresExactHistoricalParent(): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "penguin-codex-live-parent-recovery-test-"));
  const rootRollout = join(directory, "root-rollout.jsonl");
  const childRollout = join(directory, "child-rollout.jsonl");
  const timestamp = new Date().toISOString();
  writeFileSync(rootRollout, [
    line({ timestamp, type: "session_meta", payload: { id: "recovery-root-session", originator: "Codex VS Code", source: "vscode" } }),
    line({ timestamp, type: "event_msg", payload: { type: "task_started", turn_id: "recovery-root-turn" } }),
  ].join(""), "utf8");
  writeFileSync(childRollout, [
    line({ timestamp, type: "session_meta", payload: { id: "recovery-child-session", originator: "Codex VS Code", source: { subagent: { thread_spawn: { parent_thread_id: "recovery-root-session", depth: 1 } } } } }),
    line({ timestamp, type: "event_msg", payload: { type: "turn_started", turn_id: "recovery-child-turn", root_turn_id: "recovery-root-turn" } }),
  ].join(""), "utf8");

  const events: AgentExternalEvent[] = [];
  const observer = new AgentTaskObserver({ getSettings: testSettings });
  const watcher = new CodexRolloutWatcher({
    sessionsDir: directory,
    scanIntervalMs: 500,
    onEvent: (event) => {
      events.push(event);
      observer.handleExternalEvent(event);
    },
  });
  try {
    watcher.start();
    await wait(750);
    assert.equal(events.length, 0, "startup history alone does not restore possibly finished work");
    appendFileSync(childRollout, line({ timestamp: new Date().toISOString(), type: "response_item", payload: { type: "reasoning" } }), "utf8");
    await waitFor(() => observer.getSnapshot().tasks.some((task) => task.taskScope === "child" && task.state === "running"));
    const snapshot = observer.getSnapshot();
    const parent = snapshot.tasks.find((task) => task.taskScope === "root" && task.state === "running");
    const child = snapshot.tasks.find((task) => task.taskScope === "child" && task.state === "running");
    assert.equal(parent?.childTaskProgress?.active, 1, "live child activity restores its exact still-open parent turn");
    assert.equal(child?.hasVisibleParent, true, "the child snapshot projects its visible parent");
    assert.equal(child ? isAgentTaskDockCardCandidate(child) : false, true, "the renderer can include the linked child under its parent");
    assert.deepEqual(events.slice(0, 2).map((event) => event.taskScope), ["root", "child"], "parent recovery is emitted before the live child event");
  } finally {
    watcher.stop();
    observer.stop();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function testCodexChildUsesOwnSessionIdForParentProjection(): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "penguin-codex-child-own-session-test-"));
  const rootRollout = join(directory, "root-rollout.jsonl");
  const childRollout = join(directory, "child-rollout.jsonl");
  const timestamp = new Date().toISOString();
  writeFileSync(rootRollout, line({
    timestamp,
    type: "session_meta",
    payload: { id: "root-own-id", session_id: "root-own-id", originator: "Codex VS Code", source: "vscode" },
  }), "utf8");
  writeFileSync(childRollout, line({
    timestamp,
    type: "session_meta",
    payload: {
      id: "child-own-id",
      session_id: "root-own-id",
      originator: "Codex VS Code",
      source: { subagent: { thread_spawn: { parent_thread_id: "root-own-id", depth: 1 } } },
    },
  }), "utf8");

  const events: AgentExternalEvent[] = [];
  const observer = new AgentTaskObserver({ getSettings: testSettings });
  const watcher = new CodexRolloutWatcher({
    sessionsDir: directory,
    scanIntervalMs: 500,
    onEvent: (event) => {
      events.push(event);
      observer.handleExternalEvent(event);
    },
  });
  try {
    watcher.start();
    await wait(750);
    appendFileSync(rootRollout, line({
      timestamp: new Date().toISOString(),
      type: "event_msg",
      payload: { type: "task_started", turn_id: "root-own-turn" },
    }), "utf8");
    await waitFor(() => events.some((event) => event.sessionId === "root-own-id" && event.lifecycle === "running"));

    appendFileSync(childRollout, line({
      timestamp: new Date().toISOString(),
      type: "event_msg",
      payload: { type: "turn_started", turn_id: "child-own-turn", root_turn_id: "root-own-turn" },
    }), "utf8");
    await waitFor(() => events.some((event) => event.taskScope === "child" && event.lifecycle === "running"));

    const childEvent = events.find((event) => event.taskScope === "child" && event.lifecycle === "running")!;
    assert.equal(childEvent.sessionId, "child-own-id", "payload.id is the child rollout thread identity");
    assert.equal(childEvent.parentThreadId, "root-own-id", "payload.session_id/parent_thread_id retain the root identity separately");
    assert.notEqual(childEvent.sessionId, childEvent.parentThreadId, "the child is not mistaken for its own parent");
    const snapshot = observer.getSnapshot();
    const parent = snapshot.tasks.find((task) => task.taskScope === "root" && task.state === "running");
    const child = snapshot.tasks.find((task) => task.taskScope === "child" && task.state === "running");
    assert.equal(parent?.childTaskProgress?.active, 1, "the exact parent aggregates the live child");
    assert.equal(child?.hasVisibleParent, true, "the sanitized child snapshot projects its visible parent");
    assert.equal(child ? isAgentTaskDockCardCandidate(child) : false, true, "the linked child remains eligible for renderer projection");
  } finally {
    watcher.stop();
    observer.stop();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function testForkedCodexRolloutsIgnoreInheritedHistory(): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "penguin-codex-forked-history-test-"));
  const rootRollout = join(directory, "root-rollout.jsonl");
  const timestamp = new Date().toISOString();
  writeFileSync(rootRollout, line({
    timestamp,
    type: "session_meta",
    payload: { id: "fork-root-session", originator: "Codex Desktop", source: "vscode" },
  }), "utf8");

  const events: AgentExternalEvent[] = [];
  const observer = new AgentTaskObserver({ getSettings: testSettings });
  const watcher = new CodexRolloutWatcher({
    sessionsDir: directory,
    scanIntervalMs: 500,
    onEvent: (event) => {
      events.push(event);
      observer.handleExternalEvent(event);
    },
  });

  try {
    watcher.start();
    await wait(750);
    appendFileSync(rootRollout, line({
      timestamp: new Date().toISOString(),
      type: "event_msg",
      payload: { type: "task_started", turn_id: "fork-root-turn" },
    }), "utf8");
    await waitFor(() => observer.getSnapshot().tasks.some((task) => task.taskScope === "root" && task.state === "running"));

    const childIds = ["fork-child-one", "fork-child-two", "fork-child-three"];
    for (const [index, childId] of childIds.entries()) {
      const childFile = join(directory, `${childId}.jsonl`);
      const inheritedMeta = {
        timestamp: new Date().toISOString(),
        type: "session_meta",
        payload: { id: "fork-root-session", originator: "Codex Desktop", source: "vscode" },
      };
      const inheritedOldStart = {
        timestamp: new Date().toISOString(),
        id: `copied-old-start-${index}`,
        type: "event_msg",
        payload: { type: "task_started", turn_id: `copied-old-turn-${index}` },
      };
      const inheritedOldTerminal = {
        timestamp: new Date().toISOString(),
        id: `copied-old-terminal-${index}`,
        type: "event_msg",
        payload: { type: "task_complete", turn_id: `copied-old-turn-${index}` },
      };
      const inheritedParentStart = {
        timestamp: new Date().toISOString(),
        id: `copied-parent-start-${index}`,
        type: "event_msg",
        payload: { type: "task_started", turn_id: "fork-root-turn" },
      };
      const ownerMeta = {
        timestamp: new Date().toISOString(),
        type: "session_meta",
        payload: {
          id: childId,
          session_id: "fork-root-session",
          originator: "Codex Desktop",
          source: { subagent: { thread_spawn: { parent_thread_id: "fork-root-session", depth: 1 } } },
          parent_thread_id: "fork-root-session",
          forked_from_id: "fork-root-session",
          agent_path: `root/${childId}`,
          subagent_history_start_ordinal: 4,
          history_mode: "paginated",
          workspace_id: `${childId}-initial-workspace`,
        },
      };
      const childMetaUpdate = {
        timestamp: new Date().toISOString(),
        type: "session_meta",
        payload: { id: childId, workspace_id: `${childId}-updated-workspace` },
      };
      const childStart = {
        timestamp: new Date().toISOString(),
        id: `actual-child-start-${index}`,
        type: "event_msg",
        payload: {
          type: "task_started",
          turn_id: `${childId}-turn`,
          root_turn_id: "fork-root-turn",
          turn_attribution: { parent_turn_id: "fork-root-turn", initiating_agent_path: "root" },
        },
      };
      writeFileSync(childFile, [
        line(ownerMeta),
        line(inheritedMeta),
        line(inheritedOldStart),
        line(inheritedOldTerminal),
        line(inheritedParentStart),
        line(childMetaUpdate),
        line(childStart),
      ].join(""), "utf8");
    }

    await waitFor(() => observer.getSnapshot().tasks.filter((task) => task.taskScope === "child" && task.state === "running").length === 3);
    let snapshot = observer.getSnapshot();
    let roots = snapshot.tasks.filter((task) => task.taskScope === "root" && task.state === "running");
    let children = snapshot.tasks.filter((task) => task.taskScope === "child" && task.state === "running");
    assert.equal(roots.length, 1, "inherited root starts in forked child files must not create extra root cards");
    assert.equal(roots[0]?.childTaskProgress?.active, 3, "the root aggregates all three live forked children");
    assert.equal(children.length, 3, "all actual child starts are retained");
    assert.ok(children.every((child) => child.hasVisibleParent === true), "every forked child projects under the visible root");
    assert.ok(children.every((child) => child.workspaceId?.endsWith("-updated-workspace")), "same-owner metadata updates after the copied prefix are retained");

    const firstChildFile = join(directory, `${childIds[0]}.jsonl`);
    const repeatedStart = line({
      timestamp: new Date().toISOString(),
      id: "actual-child-start-0",
      type: "event_msg",
      payload: {
        type: "task_started",
        turn_id: `${childIds[0]}-turn`,
        root_turn_id: "fork-root-turn",
        turn_attribution: { parent_turn_id: "fork-root-turn", initiating_agent_path: "root" },
      },
    });
    const startEventCountBeforeTruncate = events.filter((event) => event.sessionId === childIds[0]
      && event.taskId === `${childIds[0]}-turn` && event.lifecycle === "running").length;
    writeFileSync(firstChildFile, [
      line({
        timestamp: new Date().toISOString(),
        type: "session_meta",
        payload: {
          id: childIds[0],
          session_id: "fork-root-session",
          originator: "Codex Desktop",
          source: { subagent: { thread_spawn: { parent_thread_id: "fork-root-session", depth: 1 } } },
          parent_thread_id: "fork-root-session",
          forked_from_id: "fork-root-session",
          agent_path: `root/${childIds[0]}`,
          subagent_history_start_ordinal: 1,
        },
      }),
      line({
        timestamp: new Date().toISOString(),
        id: "copied-parent-start-after-truncate",
        type: "event_msg",
        payload: { type: "task_started", turn_id: "fork-root-turn" },
      }),
      repeatedStart,
    ].join(""), "utf8");
    await waitFor(() => events.filter((event) => event.sessionId === childIds[0]
      && event.taskId === `${childIds[0]}-turn` && event.lifecycle === "running").length > startEventCountBeforeTruncate);
    assert.equal(events.filter((event) => event.sessionId === childIds[0]
      && event.taskId === `${childIds[0]}-turn` && event.lifecycle === "stopped").length, 0,
    "truncation resets the old active execution instead of synthesizing a stop for the rewritten file");

    appendFileSync(firstChildFile, line({
      timestamp: new Date().toISOString(),
      type: "event_msg",
      payload: { type: "turn_complete", turn_id: `${childIds[0]}-turn` },
    }), "utf8");
    appendFileSync(firstChildFile, line({
      timestamp: new Date().toISOString(),
      id: "actual-child-follow-up",
      type: "event_msg",
      payload: { type: "task_started", turn_id: `${childIds[0]}-follow-up-turn`, root_turn_id: "fork-root-turn" },
    }), "utf8");
    await waitFor(() => events.some((event) => event.sessionId === childIds[0]
      && event.taskId === `${childIds[0]}-follow-up-turn` && event.lifecycle === "running"));

    snapshot = observer.getSnapshot();
    roots = snapshot.tasks.filter((task) => task.taskScope === "root" && task.state === "running");
    children = snapshot.tasks.filter((task) => task.taskScope === "child" && task.state === "running");
    assert.equal(roots.length, 1, "a child terminal and follow-up turn must not replace the parent root");
    assert.equal(roots[0]?.childTaskProgress?.active, 3, "two siblings and the follow-up child remain active");
    assert.equal(roots[0]?.childTaskProgress?.completed, 1, "the completed child turn settles under its exact root");

    const invalidOrdinalChildId = "fork-child-invalid-ordinal";
    const invalidOrdinalFile = join(directory, `${invalidOrdinalChildId}.jsonl`);
    writeFileSync(invalidOrdinalFile, [
      line({
        timestamp: new Date().toISOString(),
        type: "session_meta",
        payload: {
          id: invalidOrdinalChildId,
          session_id: "fork-root-session",
          originator: "Codex Desktop",
          source: { subagent: { thread_spawn: { parent_thread_id: "fork-root-session", depth: 1 } } },
          parent_thread_id: "fork-root-session",
          forked_from_id: "fork-root-session",
          agent_path: "root/invalid-ordinal-child",
          subagent_history_start_ordinal: Number.MAX_SAFE_INTEGER + 1,
          workspace_id: "invalid-ordinal-child-workspace",
        },
      }),
      line({
        timestamp: new Date().toISOString(),
        type: "event_msg",
        payload: { type: "task_started", turn_id: `${invalidOrdinalChildId}-turn`, root_turn_id: "fork-root-turn" },
      }),
    ].join(""), "utf8");
    await waitFor(() => observer.getSnapshot().tasks.some((task) => task.workspaceId === "invalid-ordinal-child-workspace" && task.state === "running"));
    const invalidOrdinalChild = observer.getSnapshot().tasks.find((task) => task.workspaceId === "invalid-ordinal-child-workspace" && task.state === "running");
    assert.equal(invalidOrdinalChild?.hasVisibleParent, true, "an unsafe ordinal is ignored without suppressing a real child start");
  } finally {
    watcher.stop();
    observer.stop();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function testLiveChildDoesNotRestoreTerminalHistoricalParent(): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "penguin-codex-terminal-parent-recovery-test-"));
  const rootRollout = join(directory, "root-rollout.jsonl");
  const childRollout = join(directory, "child-rollout.jsonl");
  const timestamp = new Date().toISOString();
  writeFileSync(rootRollout, [
    line({ timestamp, type: "session_meta", payload: { id: "terminal-root-session", originator: "Codex VS Code", source: "vscode" } }),
    line({ timestamp, type: "event_msg", payload: { type: "task_started", turn_id: "terminal-root-turn" } }),
    line({ timestamp, type: "event_msg", payload: { type: "task_complete", turn_id: "terminal-root-turn" } }),
  ].join(""), "utf8");
  writeFileSync(childRollout, [
    line({ timestamp, type: "session_meta", payload: { id: "terminal-child-session", originator: "Codex VS Code", source: { subagent: { thread_spawn: { parent_thread_id: "terminal-root-session", depth: 1 } } } } }),
    line({ timestamp, type: "event_msg", payload: { type: "turn_started", turn_id: "terminal-child-turn", root_turn_id: "terminal-root-turn" } }),
  ].join(""), "utf8");

  const events: AgentExternalEvent[] = [];
  const observer = new AgentTaskObserver({ getSettings: testSettings });
  const watcher = new CodexRolloutWatcher({
    sessionsDir: directory,
    scanIntervalMs: 500,
    onEvent: (event) => {
      events.push(event);
      observer.handleExternalEvent(event);
    },
  });
  try {
    watcher.start();
    await wait(750);
    appendFileSync(childRollout, line({ timestamp: new Date().toISOString(), type: "response_item", payload: { type: "reasoning" } }), "utf8");
    await waitFor(() => events.some((event) => event.taskScope === "child" && event.lifecycle === "running"));
    assert.equal(observer.getSnapshot().tasks.some((task) => task.taskScope === "root" && task.state === "running"), false,
      "live child activity cannot restore a parent whose structured history is terminal");
  } finally {
    watcher.stop();
    observer.stop();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function testCodexWorkDesktopOriginatorClassification(): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "penguin-codex-surface-test-"));
  const fixtures = [
    { file: "codex-work-desktop.jsonl", sessionId: "codex-work-desktop-session", turnId: "codex-work-desktop-turn", originator: "codex_work_desktop", expectDesktop: true },
    { file: "codex-desktop.jsonl", sessionId: "codex-desktop-session", turnId: "codex-desktop-turn", originator: "Codex Desktop", expectDesktop: true },
    { file: "codex-vscode.jsonl", sessionId: "codex-vscode-session", turnId: "codex-vscode-turn", originator: "codex_vscode", expectDesktop: false },
  ] as const;
  const timestamp = new Date().toISOString();
  for (const fixture of fixtures) {
    writeFileSync(join(directory, fixture.file), line({
      timestamp,
      type: "session_meta",
      payload: { id: fixture.sessionId, originator: fixture.originator, source: "vscode" },
    }), "utf8");
  }

  const events: AgentExternalEvent[] = [];
  const watcher = new CodexRolloutWatcher({
    sessionsDir: directory,
    scanIntervalMs: 500,
    onEvent: (event) => events.push(event),
  });

  try {
    watcher.start();
    await wait(600);
    assert.equal(events.length, 0, "session metadata alone must not create a task event");

    for (const fixture of fixtures) {
      appendFileSync(join(directory, fixture.file), line({
        timestamp: new Date().toISOString(),
        type: "event_msg",
        payload: { type: "task_started", turn_id: fixture.turnId },
      }), "utf8");
    }
    await waitFor(() => fixtures.every((fixture) => events.some((event) => event.taskId === fixture.turnId)));

    for (const fixture of fixtures) {
      const event = events.find((candidate) => candidate.taskId === fixture.turnId)!;
      const expectedSurface = fixture.expectDesktop ? "desktop" : "vscode";
      const expectedName = fixture.expectDesktop ? "Codex Desktop" : "Codex · VS Code";
      assert.equal(event.surface, expectedSurface, `${fixture.originator} keeps its surface when source is vscode`);
      assert.equal(event.displayName, expectedName, `${fixture.originator} keeps the matching display name`);
      const observer = new AgentTaskObserver({ getSettings: testSettings });
      try {
        observer.handleExternalEvent(event);
        const task = observer.getSnapshot().tasks[0];
        assert.ok(task, `${fixture.originator} task reaches the observer snapshot`);
        assert.equal(task.displayName, expectedName, `${fixture.originator} display name survives observer projection`);
        assert.equal(task.surface, expectedSurface, `${fixture.originator} surface survives observer projection`);
        assert.equal(isCodexDesktopTask(task), fixture.expectDesktop, `${fixture.originator} ${fixture.expectDesktop ? "is included by" : "is excluded from"} the Codex Desktop task filter`);
      } finally {
        observer.stop();
      }
    }
  } finally {
    watcher.stop();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function testReplacedTurnPreservesSubagentIdentity(): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "penguin-agent-task-replaced-test-"));
  const childRollout = join(directory, "child-rollout.jsonl");
  const rootRollout = join(directory, "root-rollout.jsonl");
  const timestamp = new Date().toISOString();
  writeFileSync(childRollout, [
    line({ timestamp, type: "session_meta", payload: { id: "child-session", originator: "Codex Desktop", source: { subagent: { thread_spawn: { parent_thread_id: "root-session", depth: 1 } } } } }),
    line({ timestamp, type: "event_msg", payload: { type: "task_started", turn_id: "child-turn-1" } }),
  ].join(""), "utf8");
  writeFileSync(rootRollout, [
    line({ timestamp, type: "session_meta", payload: { id: "root-session", originator: "Codex Desktop", source: "vscode" } }),
    line({ timestamp, type: "event_msg", payload: { type: "task_started", turn_id: "root-turn-1" } }),
  ].join(""), "utf8");

  const events: AgentExternalEvent[] = [];
  const watcher = new CodexRolloutWatcher({
    sessionsDir: directory,
    scanIntervalMs: 500,
    onEvent: (event) => events.push(event),
  });
  const observer = new AgentTaskObserver({ getSettings: testSettings });
  const completions: Array<import("../perceptionTypes").AgentTaskCompletion> = [];
  observer.subscribeCompletion((completion) => completions.push(completion));

  try {
    watcher.start();
    await wait(750);
    appendFileSync(childRollout, line({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "task_started", turn_id: "child-turn-1" } }), "utf8");
    appendFileSync(rootRollout, line({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "task_started", turn_id: "root-turn-2" } }), "utf8");
    await waitFor(() => events.some((event) => event.lifecycle === "stopped" && event.taskId === "child-turn-1")
      && events.some((event) => event.lifecycle === "stopped" && event.taskId === "root-turn-1"));

    const childStopped = events.find((event) => event.lifecycle === "stopped" && event.taskId === "child-turn-1")!;
    const rootStopped = events.find((event) => event.lifecycle === "stopped" && event.taskId === "root-turn-1")!;
    assert.equal(childStopped.isSubagent, true, "synthetic stopped event retains the source.subagent marker");
    assert.equal(childStopped.parentThreadId, "root-session", "synthetic stopped event retains its parent thread reference");
    assert.equal(rootStopped.isSubagent, false, "ordinary root replacement remains explicitly classified as root");

    observer.handleExternalEvent(childStopped);
    observer.handleExternalEvent(rootStopped);
    const rootCompletion = completions.find((completion) => completion.isSubagent !== true);
    assert.equal(completions.some((completion) => completion.isSubagent), false, "a replaced child does not publish a standalone observer completion");
    assert.ok(rootCompletion, "the replaced root emits an observer completion");
    assert.equal(shouldSendStandaloneBotCompletion(rootCompletion), true, "an ordinary replaced root retains its standalone notification");
  } finally {
    watcher.stop();
    observer.stop();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function testSubagentScopeSurvivesSessionMetaRefresh(): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "penguin-agent-task-meta-refresh-test-"));
  const rollout = join(directory, "child-rollout.jsonl");
  const timestamp = new Date().toISOString();
  writeFileSync(rollout, [
    line({ timestamp, type: "session_meta", payload: { id: "child-session", originator: "External Host", source: { subagent: { thread_spawn: { parent_thread_id: "root-session", depth: 1 } } } } }),
    line({ timestamp, type: "event_msg", payload: { type: "task_started", turn_id: "child-turn" } }),
  ].join(""), "utf8");

  const events: AgentExternalEvent[] = [];
  const watcher = new CodexRolloutWatcher({
    sessionsDir: directory,
    scanIntervalMs: 500,
    onEvent: (event) => events.push(event),
  });
  const observer = new AgentTaskObserver({ getSettings: testSettings });
  const completions: AgentTaskCompletion[] = [];
  observer.subscribeCompletion((completion) => completions.push(completion));

  try {
    watcher.start();
    await wait(250);
    appendFileSync(rollout, [
      line({ timestamp: new Date().toISOString(), type: "session_meta", payload: { id: "child-session", originator: "External Host", source: "vscode" } }),
      line({ timestamp: new Date().toISOString(), type: "session_meta", payload: { id: "child-session", originator: "External Host" } }),
      line({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type: "task_complete", turn_id: "child-turn" } }),
    ].join(""), "utf8");
    await waitFor(() => events.some((event) => event.lifecycle === "completed"));

    const terminalEvent = events.find((event) => event.lifecycle === "completed")!;
    assert.equal(terminalEvent.taskScope, "child", "a root-shaped refresh cannot downgrade an identified child scope");
    assert.equal(terminalEvent.isSubagent, true, "isSubagent stays synchronized with the retained child scope");
    assert.equal(terminalEvent.parentThreadId, "root-session", "a refresh without parent metadata retains the known parent thread");
    assert.equal(terminalEvent.surface, "vscode", "surface is recalculated from the merged originator and retained source");

    observer.handleExternalEvent(terminalEvent);
    assert.equal(completions.some((item) => item.isSubagent), false, "a refreshed child terminal does not publish a standalone completion");
  } finally {
    watcher.stop();
    observer.stop();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function testCodexTurnAliasesSettleLinkedChild(): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "penguin-codex-turn-alias-test-"));
  const rootRollout = join(directory, "root-rollout.jsonl");
  const childRollout = join(directory, "child-rollout.jsonl");
  const timestamp = new Date().toISOString();
  writeFileSync(rootRollout, line({
    timestamp,
    type: "session_meta",
    payload: { id: "alias-root-session", originator: "Codex VS Code", source: "vscode" },
  }), "utf8");
  writeFileSync(childRollout, line({
    timestamp,
    type: "session_meta",
    payload: {
      id: "alias-child-session",
      originator: "Codex VS Code",
      source: { subagent: { thread_spawn: { parent_thread_id: "alias-root-session", depth: 1 } } },
    },
  }), "utf8");

  const events: AgentExternalEvent[] = [];
  const observer = new AgentTaskObserver({ getSettings: testSettings });
  const watcher = new CodexRolloutWatcher({
    sessionsDir: directory,
    scanIntervalMs: 500,
    onEvent: (event) => {
      events.push(event);
      observer.handleExternalEvent(event);
    },
  });
  const rootTask = () => observer.getSnapshot().tasks.find((task) => task.taskScope === "root");
  const ageOutUnresolvedChild = (): void => {
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 301_000;
      observer.setSettings(testSettings());
      observer.setSettings(testSettings());
    } finally {
      Date.now = realNow;
    }
  };

  try {
    watcher.start();
    await wait(750);

    appendFileSync(rootRollout, line({
      timestamp: new Date().toISOString(),
      type: "event_msg",
      payload: { type: "task_started", turn_id: "alias-root-turn" },
    }), "utf8");
    await waitFor(() => events.some((event) => event.sessionId === "alias-root-session" && event.lifecycle === "running")
      && Boolean(rootTask()));

    appendFileSync(childRollout, line({
      // Host and main timestamps can cross: exact parent thread plus root turn
      // must survive a small startedAt/occurredAt inversion.
      timestamp: new Date(Date.parse(timestamp) - 5_000).toISOString(),
      type: "event_msg",
      payload: { type: "turn_started", turn_id: "alias-child-turn", root_turn_id: "alias-root-turn" },
    }), "utf8");
    await waitFor(() => events.some((event) => event.sessionId === "alias-child-session" && event.lifecycle === "running"));
    assert.equal(events.find((event) => event.sessionId === "alias-child-session" && event.lifecycle === "running")?.startsExecution, true,
      "turn_started opens an explicit child execution");
    assert.equal(rootTask()?.childTaskProgress?.active, 1, "the exact-linked parent aggregates the running child");
    const childSnapshot = observer.getSnapshot().tasks.find((task) => task.taskScope === "child" && task.state === "running");
    assert.equal(childSnapshot?.hasVisibleParent, true, "the child snapshot names its active parent projection");
    assert.equal(childSnapshot ? isAgentTaskDockCardCandidate(childSnapshot) : false, true, "the linked child remains eligible for the renderer's active-task projection");

    ageOutUnresolvedChild();
    assert.equal(rootTask()?.childTaskProgress?.active, 0, "a stale child leaves the parent's active count");
    assert.equal(rootTask()?.childTaskProgress?.unresolved, 1, "the parent marks the stale child unresolved");

    appendFileSync(childRollout, line({
      timestamp: new Date().toISOString(),
      type: "event_msg",
      payload: { type: "turn_complete", turn_id: "alias-child-turn" },
    }), "utf8");
    await waitFor(() => events.some((event) => event.sessionId === "alias-child-session" && event.lifecycle === "completed"));
    const successfulTurnComplete = events.find((event) => event.sessionId === "alias-child-session" && event.lifecycle === "completed")!;
    assert.equal(successfulTurnComplete.eventId?.length, 48, "turn_complete retains a stable event identity");
    assert.equal(rootTask()?.childTaskProgress?.active, 0, "turn_complete clears parent active children");
    assert.equal(rootTask()?.childTaskProgress?.unresolved, 0, "turn_complete clears parent unresolved children");
    assert.equal(rootTask()?.childTaskProgress?.completed, 1, "turn_complete increments the exact parent's completed count");

    appendFileSync(childRollout, line({
      timestamp: new Date().toISOString(),
      type: "event_msg",
      payload: { type: "task_started", turn_id: "alias-child-error-turn", root_turn_id: "alias-root-turn" },
    }), "utf8");
    await waitFor(() => events.some((event) => event.sessionId === "alias-child-session"
      && event.taskId === "alias-child-error-turn" && event.lifecycle === "running"));
    appendFileSync(childRollout, line({
      timestamp: new Date().toISOString(),
      type: "event_msg",
      payload: {
        type: "turn_complete",
        turn_id: "alias-child-error-turn",
        error: { message: "private structured error detail" },
      },
    }), "utf8");
    await waitFor(() => events.some((event) => event.sessionId === "alias-child-session"
      && event.taskId === "alias-child-error-turn" && event.lifecycle === "failed"));
    const failedTurnComplete = events.find((event) => event.sessionId === "alias-child-session"
      && event.taskId === "alias-child-error-turn" && event.lifecycle === "failed")!;
    assert.equal(failedTurnComplete.terminalReason, "host-failure", "a structured turn_complete error maps to a host failure");
    assert.equal(failedTurnComplete.detail?.includes("private structured error detail"), false, "free-form structured error text is not copied into task detail");
    assert.equal(rootTask()?.childTaskProgress?.active, 0, "failed turn_complete clears parent active children");
    assert.equal(rootTask()?.childTaskProgress?.unresolved, 0, "failed turn_complete clears parent unresolved children");
    assert.equal(rootTask()?.childTaskProgress?.failed, 1, "failed turn_complete increments the exact parent's failed count");
  } finally {
    watcher.stop();
    observer.stop();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function testExplicitChildScopeSurvivesGenericStartSource(): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "penguin-agent-task-explicit-child-start-test-"));
  const cases: Array<{
    id: string;
    sessionChild: boolean;
    expectedChild: boolean;
    rootTurnId?: string;
    payloadSource?: unknown;
  }> = [
    { id: "child-no-root-turn", sessionChild: true, expectedChild: true, rootTurnId: undefined as string | undefined },
    { id: "child-equal-root-turn", sessionChild: true, expectedChild: true, rootTurnId: "child-equal-root-turn" },
    { id: "ordinary-root", sessionChild: false, expectedChild: false, rootTurnId: undefined as string | undefined },
    { id: "payload-child-marker", sessionChild: false, expectedChild: true, rootTurnId: undefined as string | undefined, payloadSource: { subagent: {} } },
    { id: "different-root-turn-child", sessionChild: false, expectedChild: true, rootTurnId: "parent-turn" },
  ];
  const rollouts = cases.map((fixture) => {
    const path = join(directory, `${fixture.id}.jsonl`);
    writeFileSync(path, line({
      timestamp: new Date().toISOString(),
      type: "session_meta",
      payload: {
        id: fixture.id,
        originator: "Codex VS Code",
        source: fixture.sessionChild
          ? { subagent: { thread_spawn: { parent_thread_id: "root-session", depth: 1 } } }
          : "vscode",
      },
    }), "utf8");
    return { ...fixture, path };
  });
  const events: AgentExternalEvent[] = [];
  const watcher = new CodexRolloutWatcher({
    sessionsDir: directory,
    scanIntervalMs: 500,
    onEvent: (event) => events.push(event),
  });

  try {
    watcher.start();
    await wait(750);
    for (const fixture of rollouts) {
      const payload: Record<string, unknown> = {
        type: "task_started",
        turn_id: fixture.id,
        source: fixture.payloadSource ?? "vscode",
      };
      if (fixture.rootTurnId) payload.root_turn_id = fixture.rootTurnId;
      appendFileSync(fixture.path, [
        line({
          timestamp: new Date().toISOString(),
          type: "session_meta",
          payload: { id: fixture.id, originator: "Codex VS Code", source: "vscode" },
        }),
        line({ timestamp: new Date().toISOString(), type: "event_msg", payload }),
      ].join(""), "utf8");
    }
    await waitFor(() => events.filter((event) => event.lifecycle === "running").length === cases.length);

    for (const fixture of cases) {
      const started = events.find((event) => event.lifecycle === "running" && event.sessionId === fixture.id);
      assert.ok(started, `${fixture.id} emits a start event`);
      assert.equal(started.taskScope, fixture.expectedChild ? "child" : "root", `${fixture.id} keeps its expected scope`);
      assert.equal(started.isSubagent, fixture.expectedChild, `${fixture.id} keeps isSubagent synchronized with its scope`);
    }
  } finally {
    watcher.stop();
    rmSync(directory, { recursive: true, force: true });
  }
}

async function testReusedTurnIdStartsNewExecutionGeneration(): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "penguin-agent-task-reused-turn-test-"));
  const rollout = join(directory, "reused-turn-rollout.jsonl");
  writeFileSync(rollout, line({
    timestamp: new Date().toISOString(),
    type: "session_meta",
    payload: { id: "reused-turn-session", originator: "Codex VS Code", source: "vscode" },
  }), "utf8");

  const observer = createObserver();
  const events: AgentExternalEvent[] = [];
  const watcher = new CodexRolloutWatcher({
    sessionsDir: directory,
    scanIntervalMs: 500,
    onEvent: (event) => {
      events.push(event);
      observer.handleExternalEvent(event);
    },
  });

  try {
    watcher.start();
    await wait(250);

    const firstStartAt = new Date().toISOString();
    appendFileSync(rollout, line({ timestamp: firstStartAt, type: "event_msg", payload: { type: "task_started", turn_id: "reused-turn" } }), "utf8");
    await waitFor(() => events.some((event) => event.activity === "starting"));
    const firstStarted = events.find((event) => event.activity === "starting")!;
    assert.ok(firstStarted.executionId, "the explicit start receives an execution generation ID");

    const firstProgressAt = new Date().toISOString();
    appendFileSync(rollout, line({ timestamp: firstProgressAt, type: "event_msg", payload: { type: "agent_reasoning", turn_id: "reused-turn" } }), "utf8");
    await waitFor(() => events.some((event) => event.occurredAt === firstProgressAt));

    const terminalAt = new Date().toISOString();
    appendFileSync(rollout, line({ timestamp: terminalAt, type: "event_msg", payload: { type: "task_complete", turn_id: "reused-turn" } }), "utf8");
    await waitFor(() => events.some((event) => event.lifecycle === "completed" && event.occurredAt === terminalAt));
    assert.equal(activeTasks(observer.getSnapshot()).length, 0, "the first generation is hidden after its terminal event");

    const secondStartAt = new Date().toISOString();
    appendFileSync(rollout, line({ timestamp: secondStartAt, type: "event_msg", payload: { type: "task_started", turn_id: "reused-turn" } }), "utf8");
    await waitFor(() => events.filter((event) => event.activity === "starting").length >= 2);
    const starts = events.filter((event) => event.activity === "starting");
    const secondStarted = starts.at(-1)!;
    assert.ok(secondStarted.executionId);
    assert.notEqual(secondStarted.executionId, firstStarted.executionId, "a restart with a reused turn ID gets a new generation");

    const secondProgressAt = new Date().toISOString();
    appendFileSync(rollout, line({ timestamp: secondProgressAt, type: "event_msg", payload: { type: "mcp_tool_call_end", turn_id: "reused-turn" } }), "utf8");
    await waitFor(() => events.some((event) => event.activity === "tool" && event.occurredAt === secondProgressAt));
    const secondGenerationTask = activeTasks(observer.getSnapshot())[0];
    assert.equal(secondGenerationTask?.activity, "tool", "the new generation and its progress are active");

    const thirdStartAt = new Date().toISOString();
    appendFileSync(rollout, line({ timestamp: thirdStartAt, type: "event_msg", payload: { type: "task_started", turn_id: "reused-turn" } }), "utf8");
    await waitFor(() => events.filter((event) => event.activity === "starting").length >= 3);
    const thirdStarted = events.filter((event) => event.activity === "starting").at(-1)!;
    assert.notEqual(thirdStarted.executionId, secondStarted.executionId, "a distinct explicit start while active starts a new generation");
    assert.ok(events.some((event) => event.lifecycle === "stopped" && event.executionId === secondStarted.executionId), "the replaced active generation is terminalized with its own identity");
    const thirdGenerationTask = activeTasks(observer.getSnapshot())[0];
    assert.ok(thirdGenerationTask);
    assert.notEqual(thirdGenerationTask?.id, secondGenerationTask?.id, "the tray snapshot contains the third execution, not two rows for one turn ID");

    const delayedOldProgressAt = new Date(Date.parse(firstProgressAt) + 1).toISOString();
    appendFileSync(rollout, line({ timestamp: delayedOldProgressAt, type: "event_msg", payload: { type: "agent_reasoning", turn_id: "reused-turn" } }), "utf8");
    await waitFor(() => events.some((event) => event.occurredAt === delayedOldProgressAt));
    const delayedFirstEvent = events.find((event) => event.occurredAt === delayedOldProgressAt);
    assert.equal(delayedFirstEvent?.executionId, firstStarted.executionId, "timestamped late progress retains its original generation");

    const delayedSecondProgressAt = new Date(Date.parse(secondProgressAt) + 1).toISOString();
    appendFileSync(rollout, line({ timestamp: delayedSecondProgressAt, type: "event_msg", payload: { type: "agent_reasoning", turn_id: "reused-turn" } }), "utf8");
    await waitFor(() => events.some((event) => event.occurredAt === delayedSecondProgressAt));
    const delayedSecondEvent = events.find((event) => event.occurredAt === delayedSecondProgressAt);
    assert.equal(delayedSecondEvent?.executionId, secondStarted.executionId, "a late running event from the replaced active generation retains that generation");
    const afterDelayedOldProgress = activeTasks(observer.getSnapshot());
    assert.equal(afterDelayedOldProgress.length, 1, "late progress from terminal generations cannot resurrect extra rows");
    assert.equal(afterDelayedOldProgress[0]?.id, thirdGenerationTask?.id, "late progress from older generations cannot replace the current generation");
    assert.equal(afterDelayedOldProgress[0]?.activity, "starting", "late progress from older generations cannot overwrite current activity");
  } finally {
    watcher.stop();
    observer.stop();
    rmSync(directory, { recursive: true, force: true });
  }
}

function testCrossAdapterGenerationMatching(): void {
  const observer = createObserver();
  const completions: AgentTaskCompletion[] = [];
  observer.subscribeCompletion((completion) => completions.push(completion));
  const firstStartedAt = new Date(Date.now() - 2_000).toISOString();
  const firstTerminalAt = new Date(Date.now() - 1_000).toISOString();
  const secondStartedAt = new Date().toISOString();
  observer.handleExternalEvent(externalEvent({
    surface: "vscode",
    sessionId: "cross-adapter-session",
    taskId: "reused-turn",
    turnId: "reused-turn",
    executionId: "generation-one",
    startsExecution: true,
    activity: "starting",
    occurredAt: firstStartedAt,
  }));
  observer.handleExternalEvent(externalEvent({
    source: "codex-notify",
    surface: "vscode",
    sessionId: "cross-adapter-session",
    taskId: "reused-turn",
    turnId: "reused-turn",
    requestId: undefined,
    lifecycle: "completed",
    executionId: undefined,
    occurredAt: firstTerminalAt,
  }));
  assert.equal(activeTasks(observer.getSnapshot()).length, 0, "an untagged Codex notify terminal still correlates with its tagged rollout task");
  assert.equal(completions.length, 1, "the cross-adapter terminal is delivered once");

  observer.handleExternalEvent(externalEvent({
    surface: "vscode",
    sessionId: "cross-adapter-session",
    taskId: "reused-turn",
    turnId: "reused-turn",
    requestId: undefined,
    executionId: "generation-two",
    startsExecution: true,
    activity: "starting",
    occurredAt: secondStartedAt,
  }));
  assert.equal(activeTasks(observer.getSnapshot()).length, 1, "an explicit new generation is not blocked by the untagged old terminal");

  observer.handleExternalEvent(externalEvent({
    source: "codex-notify",
    surface: "vscode",
    sessionId: "cross-adapter-session",
    taskId: "reused-turn",
    turnId: "reused-turn",
    requestId: undefined,
    lifecycle: "completed",
    executionId: undefined,
    occurredAt: firstTerminalAt,
  }));
  const currentTasks = activeTasks(observer.getSnapshot());
  assert.equal(currentTasks.length, 1, "an untagged late terminal from the prior generation cannot close the new generation");
  assert.equal(currentTasks[0]?.activity, "starting", "the current execution state survives a prior-generation notification");
  assert.equal(completions.length, 1, "the prior terminal replay is deduplicated across generations");
}

export async function runAgentTaskLifecycleSelfTest(): Promise<void> {
  testTerminalStates();
  testOnlineIdleAndConcurrentTasks();
  testBotOriginTaskAttribution();
  testClaudeRootAwaitingUpdateAndFreshRecovery();
  testClaudeStartingGraceExpiryAndCapacity();
  testClaudeAwaitingRootChildAggregationAndExpiry();
  testClaudeSubagentPathClassification();
  testChildTaskLifecycleAggregation();
  testPendingChildTerminalTtl();
  testTerminalRaceAndFollowUp();
  await testPerceptionPollCadence();
  testTaskNotificationDoesNotBecomeReplyFeedback();
  testChatHistoryMigrationAndFiltering();
  testNaturalDelegationIntentAndStatusPriority();
  testStructuredChannelDeliveryAudit();
  testNotificationLogicalIdempotency();
  testTaskNotificationRouteIsolation();
  testWeChatDeliveryAudit();
  await testSchedulerPublishesOnlyTaskNotificationEvents();
  await testSchedulerSuppressesChildBotProgress();
  await testHistoricalBaselineAndLiveTerminal();
  await testRestoredRolloutTranscriptStaysHistory();
  testReplayedHistoricalTerminalDoesNotNotify();
  await testLiveChildActivityRestoresExactHistoricalParent();
  await testCodexChildUsesOwnSessionIdForParentProjection();
  await testForkedCodexRolloutsIgnoreInheritedHistory();
  await testLiveChildDoesNotRestoreTerminalHistoricalParent();
  await testCodexWorkDesktopOriginatorClassification();
  await testReplacedTurnPreservesSubagentIdentity();
  await testSubagentScopeSurvivesSessionMetaRefresh();
  await testCodexTurnAliasesSettleLinkedChild();
  await testExplicitChildScopeSurvivesGenericStartSource();
  await testReusedTurnIdStartsNewExecutionGeneration();
  testCrossAdapterGenerationMatching();
  testRootTaskInactivityDemotion();
  testTransientApiErrorIsNotTerminal();
  await testCompactSummaryDoesNotChangeClaudeTurn();
  await testHistoricalWorkflowJournalDoesNotReplay();
  await testWorkflowJournalClosesChildren();
  await testSubagentHandbackClosesChild();
  await testParentAgentResultClosesChild();
  await testSidechainMarkerEstablishesChildLineage();
  testInternalTaskInactivityDemotion();
}

if (require.main === module) {
  runAgentTaskLifecycleSelfTest()
    .then(() => console.log("Agent task lifecycle self-test passed"))
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
}
