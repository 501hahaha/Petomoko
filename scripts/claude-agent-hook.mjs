#!/usr/bin/env node
// Claude Code Hook adapter. Configure UserPromptSubmit, Notification, Stop, StopFailure, SubagentStart and SubagentStop.
// TaskCompleted is a task-board event and is intentionally ignored. No transcript or message body is forwarded.
import {
  agentIdentity,
  envValue,
  readJsonInput,
  sendToPet,
  stableEventId,
  surfaceFromEnv,
} from "./agent-event-adapter-utils.mjs";
import { createHash } from "node:crypto";

const input = readJsonInput();
const hookName = typeof input.hook_event_name === "string" ? input.hook_event_name : "";
const sessionId = typeof input.session_id === "string" ? input.session_id : "";
const notificationType = typeof input.notification_type === "string" ? input.notification_type : "";
const agentId = typeof input.agent_id === "string" ? input.agent_id : "";

// TaskCompleted describes Claude's task-board item, not the main session turn.
// It must never be translated into an Agent session terminal completion.
if (hookName === "TaskCompleted") process.exit(0);

const lifecycleByHook = {
  SessionStart: "starting",
  UserPromptSubmit: "running",
  PreToolUse: "running",
  PostToolUse: "running",
  Stop: "completed",
  StopFailure: "failed",
  SubagentStart: "running",
  SubagentStop: "completed",
  SessionEnd: "stopped",
};
let lifecycle = lifecycleByHook[hookName];
if (hookName === "Notification") {
  lifecycle = /permission|input|question/i.test(notificationType) ? "needs-input" : "waiting";
}
if (!lifecycle) process.exit(0);

const identity = agentIdentity("claude", "Claude Code");
const isSubagent = hookName === "SubagentStart" || hookName === "SubagentStop";
if (isSubagent && (!sessionId || !agentId)) process.exit(0);
const subagentIdentity = isSubagent
  ? createHash("sha256").update(`${sessionId}\u001f${agentId}`).digest("hex").slice(0, 32)
  : "";
const detail = lifecycle === "completed"
  ? envValue("PENGUIN_CLAUDE_COMPLETION_DETAIL", "Claude Code 任务已完成")
  : lifecycle === "failed"
    ? "Claude Code 任务失败"
    : lifecycle === "needs-input"
      ? "Claude Code 正在等待输入"
      : lifecycle === "waiting"
        ? "Claude Code 正在等待"
        : "Claude Code 正在处理";

sendToPet("claude-hook", {
  source: "claude-hook",
  surface: surfaceFromEnv(),
  lifecycle,
  eventId: stableEventId("claude-hook", hookName, sessionId, notificationType, subagentIdentity, lifecycle === "completed" ? Date.now() : ""),
  sessionId: sessionId || undefined,
  ...(isSubagent ? {
    isSubagent: true,
    parentThreadId: sessionId || undefined,
    taskId: subagentIdentity,
    requestId: subagentIdentity,
  } : { isSubagent: false }),
  agentId: identity.agentId,
  displayName: identity.displayName,
  detail,
  occurredAt: new Date().toISOString(),
});
