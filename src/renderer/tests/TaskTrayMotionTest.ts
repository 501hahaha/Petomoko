import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TaskTrayMotion, type TaskTrayMotionPort } from "../taskTrayMotion";
import { confirmTaskTrayViewportHeight, contentViewportHeightMatches } from "../../main/pet/taskTrayViewport";

class FakePort implements TaskTrayMotionPort {
  readonly calls: string[] = [];
  readonly frameCallbacks = new Map<number, () => void>();
  readonly viewportResolvers: Array<(ready: boolean) => void> = [];
  transitionDone: (() => void) | undefined;
  rejectNextViewport = false;
  private nextFrameId = 1;

  ensureViewport(expanded: boolean): Promise<boolean> {
    this.calls.push(`viewport:${expanded}`);
    if (this.rejectNextViewport) {
      this.rejectNextViewport = false;
      return Promise.reject(new Error("native resize failed"));
    }
    return new Promise((resolve) => this.viewportResolvers.push(resolve));
  }
  setViewportHeight(expanded: boolean): void { this.calls.push(`height:${expanded}`); }
  setExpandedAria(expanded: boolean): void { this.calls.push(`aria:${expanded}`); }
  showStartingStyle(): void { this.calls.push("starting"); }
  startOpening(): void { this.calls.push("open"); }
  startClosing(): void { this.calls.push("closing"); }
  hide(): void { this.calls.push("hide"); }
  requestFrame(callback: () => void): number {
    const id = this.nextFrameId++;
    this.frameCallbacks.set(id, callback);
    return id;
  }
  cancelFrame(id: number): void { this.frameCallbacks.delete(id); }
  waitForTransition(callback: () => void): () => void {
    this.transitionDone = callback;
    return () => {
      this.transitionDone = undefined;
      callback();
    };
  }
  resolveViewport(index: number, ready: boolean): void { this.viewportResolvers[index](ready); }
  paintNextFrame(): void {
    const [id, callback] = this.frameCallbacks.entries().next().value as [number, () => void];
    this.frameCallbacks.delete(id);
    callback();
  }
}

async function flushMicrotasks(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function testNativeAckAndTwoPaintsBeforeOpening(): Promise<void> {
  const port = new FakePort();
  const motion = new TaskTrayMotion(port);
  const opening = motion.open();
  assert.deepEqual(port.calls, ["aria:true", "viewport:true"]);
  port.resolveViewport(0, true);
  await flushMicrotasks();
  assert.equal(motion.isNativeViewportExpanded(), true);
  assert.ok(port.calls.includes("starting"));
  assert.ok(!port.calls.includes("open"));
  port.paintNextFrame();
  assert.ok(!port.calls.includes("open"));
  port.paintNextFrame();
  await opening;
  assert.equal(port.calls.at(-1), "open");
}

async function testCloseWaitsForExitBeforeShrinking(): Promise<void> {
  const port = new FakePort();
  const motion = new TaskTrayMotion(port);
  const opening = motion.open();
  port.resolveViewport(0, true);
  await flushMicrotasks();
  port.paintNextFrame();
  port.paintNextFrame();
  await opening;

  const closing = motion.close();
  assert.equal(port.calls.at(-1), "closing");
  assert.ok(!port.calls.includes("viewport:false"));
  assert.equal(motion.isNativeViewportExpanded(), true);
  port.transitionDone?.();
  await flushMicrotasks();
  assert.deepEqual(port.calls.slice(-2), ["hide", "viewport:false"]);
  port.resolveViewport(1, true);
  await closing;
  assert.equal(port.calls.at(-1), "height:false");
  assert.equal(motion.isNativeViewportExpanded(), false);
}

async function testLateOpenAckCannotResurrectAfterClose(): Promise<void> {
  const port = new FakePort();
  const motion = new TaskTrayMotion(port);
  const opening = motion.open();
  const closing = motion.close();
  port.resolveViewport(0, true);
  port.resolveViewport(1, true);
  await Promise.all([opening, closing]);
  assert.ok(!port.calls.includes("starting"));
  assert.ok(!port.calls.includes("open"));
  assert.equal(port.calls.at(-1), "height:false");
  assert.equal(motion.isOpen(), false);
}

async function testReopenDuringVisibleCloseReversesWithoutReset(): Promise<void> {
  const port = new FakePort();
  const motion = new TaskTrayMotion(port);
  const opening = motion.open();
  port.resolveViewport(0, true);
  await flushMicrotasks();
  port.paintNextFrame();
  port.paintNextFrame();
  await opening;
  const closing = motion.close();
  const reopening = motion.open();
  await reopening;
  await closing;
  assert.equal(port.calls.filter((call) => call === "viewport:true").length, 1);
  assert.equal(port.calls.filter((call) => call === "starting").length, 1);
  assert.equal(port.frameCallbacks.size, 0);
  assert.equal(port.calls.filter((call) => call === "open").length, 2);
  assert.equal(port.calls.filter((call) => call === "hide").length, 0);
  assert.equal(motion.isOpen(), true);
}

async function testReopenWhileShrinkIsPendingWaitsForLatestAck(): Promise<void> {
  const port = new FakePort();
  const motion = new TaskTrayMotion(port);
  const opening = motion.open();
  port.resolveViewport(0, true);
  await flushMicrotasks();
  port.paintNextFrame();
  port.paintNextFrame();
  await opening;

  const closing = motion.close();
  port.transitionDone?.();
  await flushMicrotasks();
  assert.deepEqual(port.calls.slice(-2), ["hide", "viewport:false"]);
  const startingCount = port.calls.filter((call) => call === "starting").length;
  const reopening = motion.open();
  assert.equal(port.calls.at(-1), "viewport:true");
  assert.equal(port.calls.filter((call) => call === "starting").length, startingCount);
  port.resolveViewport(1, true);
  await flushMicrotasks();
  port.resolveViewport(2, true);
  await flushMicrotasks();
  assert.ok(port.calls.includes("starting"));
  port.paintNextFrame();
  port.paintNextFrame();
  await Promise.all([closing, reopening]);
  assert.equal(motion.isNativeViewportExpanded(), true);
  assert.equal(motion.isOpen(), true);
}

async function testFailedReopenAppliesFallbackCollapsedHeightDespiteStaleShrinkAck(): Promise<void> {
  const port = new FakePort();
  const motion = new TaskTrayMotion(port);
  const opening = motion.open();
  port.resolveViewport(0, true);
  await flushMicrotasks();
  port.paintNextFrame();
  port.paintNextFrame();
  await opening;

  const closing = motion.close();
  port.transitionDone?.();
  await flushMicrotasks();
  assert.equal(port.calls.at(-1), "viewport:false");

  port.rejectNextViewport = true;
  const reopening = motion.open();
  await flushMicrotasks();
  assert.equal(port.calls.at(-1), "viewport:false");
  port.resolveViewport(2, true);
  await reopening;
  assert.equal(port.calls.filter((call) => call === "height:false").length, 1);
  assert.equal(port.calls.at(-1), "height:false");
  assert.equal(motion.isNativeViewportExpanded(), false);

  port.resolveViewport(1, true);
  await closing;
  assert.equal(port.calls.filter((call) => call === "height:false").length, 1);
  assert.equal(motion.isNativeViewportExpanded(), false);
}

async function testReducedMotionKeepsOpacitySequenceAndWaitsBeforeShrink(): Promise<void> {
  const port = new FakePort();
  const css = readFileSync("src/renderer/styles.css", "utf8");
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?transition: opacity 110ms ease;[\s\S]*?transform: none;/);
  const motion = new TaskTrayMotion(port);
  const opening = motion.open();
  port.resolveViewport(0, true);
  await flushMicrotasks();
  assert.equal(port.frameCallbacks.size, 1);
  assert.ok(!port.calls.includes("open"));
  port.paintNextFrame();
  port.paintNextFrame();
  await opening;
  assert.equal(port.calls.at(-1), "open");
  assert.equal(port.frameCallbacks.size, 0);
  const closing = motion.close();
  await flushMicrotasks();
  assert.equal(port.calls.at(-1), "closing");
  assert.ok(!port.calls.includes("hide"));
  assert.ok(!port.calls.includes("viewport:false"));
  port.transitionDone?.();
  await flushMicrotasks();
  assert.deepEqual(port.calls.slice(-2), ["hide", "viewport:false"]);
  port.resolveViewport(1, true);
  await closing;
  assert.equal(port.calls.at(-1), "height:false");
}

async function testRejectedResizeIsCaughtAndCollapsedAgain(): Promise<void> {
  const port = new FakePort();
  port.rejectNextViewport = true;
  const motion = new TaskTrayMotion(port);
  const opening = motion.open();
  await flushMicrotasks();
  assert.ok(port.calls.includes("viewport:false"));
  assert.ok(!port.calls.includes("starting"));
  port.resolveViewport(0, true);
  await opening;
  assert.equal(motion.isOpen(), false);
}

async function testCloseCancelsStartingFramesWithoutLeavingPromisePending(): Promise<void> {
  const port = new FakePort();
  const motion = new TaskTrayMotion(port);
  const opening = motion.open();
  port.resolveViewport(0, true);
  await flushMicrotasks();
  assert.equal(port.frameCallbacks.size, 1);
  const closing = motion.close();
  assert.equal(port.frameCallbacks.size, 0);
  port.resolveViewport(1, true);
  await Promise.all([opening, closing]);
  assert.ok(!port.calls.includes("open"));
  assert.equal(motion.isOpen(), false);
}

async function testViewportConfirmationAllowsDpiRoundingAndDelayedResize(): Promise<void> {
  assert.equal(contentViewportHeightMatches(640.4, 640), true);
  assert.equal(contentViewportHeightMatches(641, 640), true);
  assert.equal(contentViewportHeightMatches(642, 640), false);
  assert.equal(contentViewportHeightMatches(Number.NaN, 640), false);

  let now = 0;
  let contentHeight = 340;
  let waits = 0;
  const ready = await confirmTaskTrayViewportHeight({
    targetHeight: 640,
    readContentHeight: () => contentHeight,
    isCurrent: () => true,
    now: () => now,
    wait: async (milliseconds) => {
      waits += 1;
      now += milliseconds;
      if (waits === 2) contentHeight = 640;
    },
  });
  assert.equal(ready, true, "a delayed native content resize should be acknowledged");
  assert.equal(waits, 2);
}

async function testViewportConfirmationRejectsExpiredGeneration(): Promise<void> {
  let now = 0;
  let current = true;
  const ready = await confirmTaskTrayViewportHeight({
    targetHeight: 640,
    readContentHeight: () => 340,
    isCurrent: () => current,
    now: () => now,
    wait: async (milliseconds) => {
      now += milliseconds;
      current = false;
    },
  });
  assert.equal(ready, false, "an obsolete true/false/true request must not receive an ACK");
}

async function testViewportConfirmationFailsClosedOnTimeoutOrDestroyedWindow(): Promise<void> {
  let now = 0;
  let waits = 0;
  const timedOut = await confirmTaskTrayViewportHeight({
    targetHeight: 640,
    readContentHeight: () => 340,
    isCurrent: () => true,
    now: () => now,
    timeoutMs: 40,
    pollIntervalMs: 16,
    wait: async (milliseconds) => {
      waits += 1;
      now += milliseconds;
    },
  });
  assert.equal(timedOut, false, "a viewport that never reaches the target must fail closed");
  assert.equal(now, 40, "confirmation must stop at its bounded deadline");

  const destroyed = await confirmTaskTrayViewportHeight({
    targetHeight: 640,
    readContentHeight: () => 340,
    isCurrent: () => false,
    wait: async () => assert.fail("destroyed windows must not leave a pending confirmation timer"),
  });
  assert.equal(destroyed, false, "a destroyed or replaced window must not be acknowledged");
}

async function run(): Promise<void> {
  await testNativeAckAndTwoPaintsBeforeOpening();
  await testCloseWaitsForExitBeforeShrinking();
  await testLateOpenAckCannotResurrectAfterClose();
  await testReopenDuringVisibleCloseReversesWithoutReset();
  await testReopenWhileShrinkIsPendingWaitsForLatestAck();
  await testFailedReopenAppliesFallbackCollapsedHeightDespiteStaleShrinkAck();
  await testReducedMotionKeepsOpacitySequenceAndWaitsBeforeShrink();
  await testRejectedResizeIsCaughtAndCollapsedAgain();
  await testCloseCancelsStartingFramesWithoutLeavingPromisePending();
  await testViewportConfirmationAllowsDpiRoundingAndDelayedResize();
  await testViewportConfirmationRejectsExpiredGeneration();
  await testViewportConfirmationFailsClosedOnTimeoutOrDestroyedWindow();
  console.log("Task tray motion sequencing checks passed.");
}

void run();
