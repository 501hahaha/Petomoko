import { strict as assert } from "node:assert";
import { defaultAgentCapabilityPolicy, type AgentCapabilityPolicy } from "../../../agents/types";
import { PetAgentCore, PetAgentCoreError } from "../PetAgentCore";
import type { PetTask, RuntimeAttempt } from "../petAgentCoreTypes";

let nextId = 0;

function createCore(options: ConstructorParameters<typeof PetAgentCore>[0] = {}): PetAgentCore {
  return new PetAgentCore({
    now: () => new Date("2026-08-28T00:00:00.000Z"),
    idFactory: (prefix) => `${prefix}-test-${++nextId}`,
    ...options,
  });
}

function expectCoreError(action: () => unknown, message: string): void {
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof PetAgentCoreError);
    assert.match(error.message, new RegExp(message));
    return true;
  });
}

function createSession(core: PetAgentCore, sessionId = "pet-session-1"): void {
  const session = core.createSession({
    sessionId,
    ownerScope: "owner:test",
    originScope: "desktop",
    continuityKey: "continuity:test",
    channelScope: "desktop:local",
  });
  assert.equal(session.sessionId, sessionId);
  assert.equal(session.ownerScope, "owner:test");
  assert.equal(session.originScope, "desktop");
}

function createTask(
  core: PetAgentCore,
  overrides: Partial<Parameters<PetAgentCore["createTask"]>[0]> = {},
): PetTask {
  return core.createTask({
    taskId: "pet-task-1",
    petSessionId: "pet-session-1",
    origin: "desktop",
    actor: "desktop-user",
    goal: "read the current status",
    requestedCapabilities: ["agent.status"],
    riskClass: "read",
    ...overrides,
  });
}

function startTask(core: PetAgentCore, taskId: string): PetTask {
  return core.transitionTask(taskId, "starting", "explicit start");
}

function testCapabilityDecisionsAndApproval(): void {
  const core = createCore();
  createSession(core);

  const policy: AgentCapabilityPolicy = {
    ...defaultAgentCapabilityPolicy(),
    "file.read": "ask",
    "file.write": "deny",
  };
  const evaluation = core.evaluateCapabilities(["agent.status", "file.read", "file.write"], policy);
  assert.equal(evaluation.decision, "deny");
  assert.deepEqual(evaluation.requestedCapabilities, ["agent.status", "file.read", "file.write"]);
  assert.equal(evaluation.decisions.find((item) => item.capability === "file.read")?.decision, "ask");
  assert.equal(evaluation.decisions.find((item) => item.capability === "file.write")?.decision, "deny");

  const approvalTask = createTask(core, {
    taskId: "approval-task",
    requestedCapabilities: ["file.read"],
    riskClass: "read",
    policy,
  });
  assert.equal(approvalTask.status, "awaiting-approval");
  expectCoreError(() => core.transitionTask(approvalTask.taskId, "starting"), "approved explicitly");

  const approved = core.approveTask(approvalTask.taskId, "owner approved read-only access");
  assert.equal(approved.status, "starting");
  assert.equal(core.listEvents(approvalTask.taskId).at(-1)?.type, "approval.recorded");
  assert.equal(core.listEvidence(approvalTask.taskId).at(-1)?.kind, "approval");

  const rejectedTask = createTask(core, {
    taskId: "rejected-task",
    requestedCapabilities: ["file.write"],
    riskClass: "write",
    policy,
  });
  assert.equal(rejectedTask.status, "rejected");
  expectCoreError(() => core.createRuntimeAttempt({
    taskId: rejectedTask.taskId,
    agentId: "codex",
    adapterId: "existing",
    harnessId: "existing",
  }), "terminal Task");
}

function testTaskAndAttemptLifecycle(): void {
  const core = createCore();
  createSession(core);
  const task = createTask(core);

  expectCoreError(() => core.transitionTask(task.taskId, "succeeded"), "invalid Task transition");
  const starting = startTask(core, task.taskId);
  assert.equal(starting.status, "starting");
  const running = core.transitionTask(task.taskId, "running");
  assert.equal(running.status, "running");

  const attempt = core.createRuntimeAttempt({
    taskId: task.taskId,
    agentId: "codex",
    adapterId: "existing",
    harnessId: "codex",
    providerRoute: "ccs",
    nativeSessionId: "native-session-1",
    nativeTurnId: "native-turn-1",
  });
  assert.equal(attempt.status, "created");
  assert.equal(attempt.retryIndex, 0);
  assert.deepEqual(core.getTask(task.taskId)?.runtimeAttemptIds, [attempt.attemptId]);

  expectCoreError(() => core.transitionRuntimeAttempt(attempt.attemptId, "succeeded"), "invalid RuntimeAttempt transition");
  const attemptStarting = core.transitionRuntimeAttempt(attempt.attemptId, "starting");
  assert.equal(attemptStarting.status, "starting");
  const attemptRunning = core.transitionRuntimeAttempt(attempt.attemptId, "running");
  assert.equal(attemptRunning.status, "running");
  const waiting = core.transitionRuntimeAttempt(attempt.attemptId, "waiting-input");
  assert.equal(waiting.status, "waiting-input");
  const resumed = core.transitionRuntimeAttempt(attempt.attemptId, "running");
  assert.equal(resumed.status, "running");

  const observation = core.recordObservation({
    petSessionId: "pet-session-1",
    taskId: task.taskId,
    attemptId: attempt.attemptId,
    source: "watcher",
    safeSummary: "token=fixture-value C:\\PROJECT_DIR\\fixture.txt observer saw progress",
  });
  assert.equal(observation.authority, "a1");
  assert.equal(observation.source, "watcher");
  assert.equal(observation.kind, "observation");
  assert.doesNotMatch(observation.safeSummary, /fixture-value|C:\\PROJECT_DIR\\fixture\.txt/);
  assert.match(observation.safeSummary, /<redacted>|<local-path>/);
  assert.equal(core.getTask(task.taskId)?.status, "running", "observation cannot change canonical task state");
  assert.equal(core.getRuntimeAttempt(attempt.attemptId)?.status, "running", "observation cannot change attempt state");

  const runtimeEvidence = core.recordRuntimeEvidence({
    petSessionId: "pet-session-1",
    taskId: task.taskId,
    attemptId: attempt.attemptId,
    safeSummary: "runtime returned a bounded result",
  });
  assert.equal(runtimeEvidence.authority, "a2");
  assert.equal(runtimeEvidence.source, "runtime");
  assert.equal(runtimeEvidence.kind, "runtime-result");

  const succeededAttempt = core.transitionRuntimeAttempt(attempt.attemptId, "succeeded", "runtime completed");
  assert.equal(succeededAttempt.status, "succeeded");
  const succeededTask = core.transitionTask(task.taskId, "succeeded", "control plane accepted runtime result");
  assert.equal(succeededTask.status, "succeeded");
  expectCoreError(() => core.transitionTask(task.taskId, "running"), "invalid Task transition");
  expectCoreError(() => core.transitionRuntimeAttempt(attempt.attemptId, "running"), "invalid RuntimeAttempt transition");
}

function testUnknownAttemptBlocksBlindRetry(): void {
  const core = createCore();
  createSession(core);
  const task = createTask(core, { taskId: "unknown-task" });
  startTask(core, task.taskId);
  const attempt = core.createRuntimeAttempt({
    taskId: task.taskId,
    agentId: "codex",
    adapterId: "existing",
    harnessId: "existing",
  });
  const unknown = core.transitionRuntimeAttempt(attempt.attemptId, "unknown", "runtime disconnected before side effects were known");
  assert.equal(unknown.status, "unknown");
  expectCoreError(() => core.createRuntimeAttempt({
    taskId: task.taskId,
    agentId: "codex",
    adapterId: "existing",
    harnessId: "existing",
    retryIndex: 1,
  }), "unknown RuntimeAttempt");
}

function testBoundedSnapshotAndIsolation(): void {
  const core = createCore({ maxSessions: 1, maxEvents: 2, maxEvidence: 2 });
  createSession(core);
  expectCoreError(() => createSession(core, "second-session"), "capacity reached");

  const task = createTask(core);
  startTask(core, task.taskId);
  const snapshot = core.snapshot();
  assert.ok(snapshot.sessions.length <= 1);
  assert.ok(snapshot.events.length <= 2);
  assert.ok(snapshot.evidence.length <= 2);
  assert.equal(snapshot.tasks[0]?.sideEffectBudget, 0);
  assert.equal(snapshot.tasks[0]?.hostMutationBudget, 0);
  assert.equal(snapshot.capabilitySnapshots[0]?.sideEffectBudget, 0);
  assert.equal(snapshot.capabilitySnapshots[0]?.hostMutationBudget, 0);

  const clonedTask = core.getTask(task.taskId);
  assert.ok(clonedTask);
  (clonedTask.requestedCapabilities as string[]).push("file.write");
  assert.deepEqual(core.getTask(task.taskId)?.requestedCapabilities, ["agent.status"]);

  const clonedSnapshot = core.snapshot();
  (clonedSnapshot.tasks[0]?.runtimeAttemptIds as string[]).push("forged-attempt");
  assert.deepEqual(core.snapshot().tasks[0]?.runtimeAttemptIds, []);
}

function testReferenceAndInputValidation(): void {
  const core = createCore();
  createSession(core);
  expectCoreError(() => createTask(core, { taskId: "bad-task", requestedCapabilities: ["not-a-capability" as never] }), "unsupported capability");
  const task = createTask(core, { taskId: "validation-task" });
  expectCoreError(() => core.createRuntimeAttempt({
    taskId: task.taskId,
    agentId: "codex",
    adapterId: "existing",
    harnessId: "existing",
  }), "explicitly started");
  startTask(core, task.taskId);
  expectCoreError(() => core.recordObservation({
    petSessionId: "pet-session-1",
    taskId: task.taskId,
    attemptId: "missing-attempt",
    source: "observer",
    safeSummary: "invalid reference",
  }), "RuntimeAttempt not found");
}

export function runPetAgentCoreContractSelfTest(): void {
  testCapabilityDecisionsAndApproval();
  testTaskAndAttemptLifecycle();
  testUnknownAttemptBlocksBlindRetry();
  testBoundedSnapshotAndIsolation();
  testReferenceAndInputValidation();
}

if (require.main === module) {
  try {
    runPetAgentCoreContractSelfTest();
    console.log("PetAgentCore contract self-test passed");
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
