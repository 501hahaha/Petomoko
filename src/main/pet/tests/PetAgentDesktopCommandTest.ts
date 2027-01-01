import assert from "node:assert/strict";
import { PetAgentDesktopCommandService } from "../PetAgentDesktopCommandService";
import { PetAgentCore } from "../PetAgentCore";
import type { AgentConfig } from "../../../agents/types";

const agent: AgentConfig = { id: "claude", displayName: "Claude", provider: "claude", protocol: "claude-cli", command: "claude", args: "", workingDirectory: "C:\\private", enabled: true };
const make = (generateReadOnly: (input: { agent: AgentConfig; instruction: string; conversationId: string }) => Promise<unknown>, timeoutMs = 1000) => new PetAgentDesktopCommandService({ getActiveAgent: () => agent, generateReadOnly, timeoutMs });

export async function runPetAgentDesktopCommandTests(): Promise<void> {
  let calls = 0;
  const seen: string[] = [];
  const service = make(async () => { calls += 1; return "状态正常"; });
  const unsubscribe = service.subscribe((feedback) => seen.push(feedback.status));
  const running = service.submit({ text: "查看当前 Agent 状态", requestId: "client-1" });
  assert.equal(running.ok, true); assert.equal(running.feedback.status, "running");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls, 1); assert.equal(seen.at(-1), "succeeded");
  unsubscribe();
  const seenAfterUnsubscribe = seen.length;
  service.submit({ text: "再次查看状态" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(seen.length, seenAfterUnsubscribe);
  assert.equal(service.submit({ text: "" }).ok, false);
  assert.equal(service.submit({ text: "x".repeat(2001) }).ok, false);
  assert.equal(service.submit({ text: 4 as unknown as string }).ok, false);
  assert.equal(service.submit({ text: "执行 shell 命令" }).feedback.status, "rejected");

  let approvalCalls = 0;
  const approvalService = make(async () => { approvalCalls += 1; return "文件摘要"; });
  const awaiting = approvalService.submit({ text: "读取文件摘要" });
  assert.equal(awaiting.feedback.status, "awaiting-approval"); assert.equal(approvalCalls, 0);
  const taskId = awaiting.taskId!; const sessionId = awaiting.sessionId!;
  const otherAwaiting = approvalService.submit({ text: "读取另一个文件" });
  assert.equal(approvalService.approve({ taskId, sessionId: otherAwaiting.sessionId!, approved: true }).ok, false);
  assert.equal(approvalService.approve({ taskId, sessionId, approved: true }).feedback.status, "running");
  assert.equal(approvalService.approve({ taskId, sessionId, approved: true }).ok, false);
  await new Promise((resolve) => setTimeout(resolve, 0)); assert.equal(approvalCalls, 1);
  assert.equal(approvalService.approve({ taskId: "wrong", sessionId, approved: true }).ok, false);

  const approvalCancel = approvalService.submit({ text: "读取待取消文件" });
  assert.equal(approvalService.cancel({ taskId: approvalCancel.taskId!, sessionId: approvalCancel.sessionId! }).feedback.status, "cancelled");
  assert.equal(approvalService.cancel({ taskId: approvalCancel.taskId!, sessionId: approvalCancel.sessionId! }).ok, false);

  const syncCore = new PetAgentCore();
  const syncService = new PetAgentDesktopCommandService({
    getActiveAgent: () => agent,
    generateReadOnly: () => { throw new Error("synchronous runtime failure"); },
    core: syncCore,
  });
  const sync = syncService.submit({ text: "查看状态" });
  assert.equal(sync.feedback.status, "running");
  await new Promise((resolve) => setTimeout(resolve, 0));
  const syncTask = syncCore.getTask(sync.taskId!);
  assert.equal(syncTask?.status, "failed");
  assert.equal(syncCore.getRuntimeAttempt(syncTask!.runtimeAttemptIds[0])?.status, "failed");

  const errorService = make(async () => { throw new Error("token=abc C:\\secret\\x"); });
  const errorFeedback: string[] = [];
  errorService.subscribe((feedback) => errorFeedback.push(`${feedback.status}:${feedback.detail}`));
  const error = errorService.submit({ text: "查看状态" }); await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(error.feedback.status, "running");
  assert.match(errorFeedback.at(-1) ?? "", /^failed:/);
  assert.ok(!errorFeedback.at(-1)?.includes("abc"));
  assert.ok(!errorFeedback.at(-1)?.includes("C:\\secret"));

  const emptyService = make(async () => "");
  const emptyFeedback: string[] = [];
  emptyService.subscribe((feedback) => emptyFeedback.push(feedback.status));
  const empty = emptyService.submit({ text: "查看状态" }); await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(empty.feedback.status, "running");
  assert.equal(emptyFeedback.at(-1), "failed");

  const timeoutService = make(() => new Promise(() => undefined), 100);
  const timeoutFeedback: string[] = [];
  timeoutService.subscribe((feedback) => timeoutFeedback.push(feedback.status));
  const timeout = timeoutService.submit({ text: "查看状态" }); await new Promise((resolve) => setTimeout(resolve, 130));
  assert.equal(timeout.feedback.status, "running");
  assert.equal(timeoutFeedback.at(-1), "timed-out");

  let resolveLate!: (value: unknown) => void;
  const lateCore = new PetAgentCore();
  const lateFeedback: string[] = [];
  const lateService = new PetAgentDesktopCommandService({
    getActiveAgent: () => agent,
    generateReadOnly: () => new Promise((resolve) => { resolveLate = resolve; }),
    timeoutMs: 100,
    core: lateCore,
  });
  lateService.subscribe((feedback) => lateFeedback.push(feedback.status));
  const late = lateService.submit({ text: "查看状态" });
  await new Promise((resolve) => setTimeout(resolve, 130));
  resolveLate("late result");
  await new Promise((resolve) => setTimeout(resolve, 0));
  const lateTask = lateCore.getTask(late.taskId!);
  assert.equal(lateTask?.status, "timed-out");
  assert.equal(lateCore.getRuntimeAttempt(lateTask!.runtimeAttemptIds[0])?.status, "timed-out");
  assert.equal(lateFeedback.includes("succeeded"), false);

  let preCancelCalls = 0;
  const preCancelService = make(async () => { preCancelCalls += 1; return "must not start"; });
  const preCancel = preCancelService.submit({ text: "查看状态" });
  assert.equal(preCancelService.cancel({ taskId: preCancel.taskId!, sessionId: preCancel.sessionId! }).feedback.status, "cancelled");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(preCancelCalls, 0);

  let resolveCancelled!: (value: unknown) => void;
  const cancelCore = new PetAgentCore();
  const cancelFeedback: string[] = [];
  const cancelService = new PetAgentDesktopCommandService({
    getActiveAgent: () => agent,
    generateReadOnly: () => new Promise((resolve) => { resolveCancelled = resolve; }),
    core: cancelCore,
  });
  cancelService.subscribe((feedback) => cancelFeedback.push(feedback.status));
  const active = cancelService.submit({ text: "查看状态" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(cancelService.cancel({ taskId: active.taskId!, sessionId: active.sessionId! }).feedback.status, "cancelled");
  resolveCancelled("late after cancel");
  await new Promise((resolve) => setTimeout(resolve, 0));
  const cancelledTask = cancelCore.getTask(active.taskId!);
  assert.equal(cancelledTask?.status, "cancelled");
  assert.equal(cancelCore.getRuntimeAttempt(cancelledTask!.runtimeAttemptIds[0])?.status, "cancelled");
  assert.equal(cancelFeedback.filter((status) => status === "cancelled").length, 1);
  assert.equal(cancelFeedback.includes("succeeded"), false);

  let unsupportedCalls = 0;
  const unsupportedAgent = { ...agent, id: "custom", provider: "custom", protocol: "custom" } as AgentConfig;
  const unsupportedService = new PetAgentDesktopCommandService({
    getActiveAgent: () => unsupportedAgent,
    generateReadOnly: async () => { unsupportedCalls += 1; return "must not run"; },
  });
  const unsupported = unsupportedService.submit({ text: "查看状态" });
  assert.equal(unsupported.feedback.status, "failed");
  assert.equal(unsupportedCalls, 0);
  // Runtime feedback is delivered asynchronously and sanitized; the assertion is made through subscription.
  const sanitized: string[] = []; const safeService = make(async () => "token=abc C:\\secret\\x " + "z".repeat(3000)); safeService.subscribe((f) => sanitized.push(f.result ?? f.detail));
  safeService.submit({ text: "查看状态" }); await new Promise((resolve) => setTimeout(resolve, 0));
  assert.ok(sanitized.every((value) => !value.includes("abc") && !value.includes("C:\\secret")));
}

if (require.main === module) void runPetAgentDesktopCommandTests().then(() => console.log("PetAgentDesktopCommand self-test passed"));
