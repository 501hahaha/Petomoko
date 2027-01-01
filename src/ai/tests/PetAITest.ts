import { strict as assert } from "node:assert";
import { PetAI } from "../PetAI";
import { shouldResetAfterPetStyleAssetsApply } from "../petRotationStartup";
import { PET_STATES, PetStateMachine } from "../../pet/PetStateMachine";

interface ScheduledTask {
  id: number;
  callback: () => void;
  delay: number;
  dueAt: number;
}

class FakeTimerQueue {
  private nextId = 0;
  private readonly tasks: ScheduledTask[] = [];
  private readonly allTasks = new Map<number, ScheduledTask>();
  now = 0;

  schedule(callback: () => void, delay: number): number {
    const task = { id: ++this.nextId, callback, delay, dueAt: this.now + delay };
    this.tasks.push(task);
    this.tasks.sort((left, right) => left.dueAt - right.dueAt || left.id - right.id);
    this.allTasks.set(task.id, task);
    return task.id;
  }

  cancel(id: number): void {
    const index = this.tasks.findIndex((task) => task.id === id);
    if (index >= 0) this.tasks.splice(index, 1);
  }

  runNext(): void {
    const task = this.tasks.shift();
    assert.ok(task, "expected a scheduled PetAI callback");
    this.now = Math.max(this.now, task.dueAt);
    task.callback();
  }

  runEvenIfCancelled(id: number): void {
    const task = this.allTasks.get(id);
    assert.ok(task, `expected timer ${id} to have been scheduled`);
    this.now = Math.max(this.now, task.dueAt);
    task.callback();
  }

  nextTask(): ScheduledTask | undefined {
    return this.tasks[0];
  }
}

function withFakeRuntime(hour: number, run: (timers: FakeTimerQueue) => void | Promise<void>): void | Promise<void> {
  const timers = new FakeTimerQueue();
  const originalDate = globalThis.Date;
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const originalRandom = Math.random;
  const fakeNow = new originalDate(2026, 8, 29, hour, 0, 0).getTime();

  class FixedDate extends originalDate {
    constructor(value?: string | number) { super(value ?? fakeNow); }
    static now(): number { return fakeNow; }
  }

  const restore = (): void => {
    Object.defineProperty(globalThis, "Date", { configurable: true, value: originalDate });
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
    Math.random = originalRandom;
  };
  try {
    Object.defineProperty(globalThis, "Date", { configurable: true, value: FixedDate });
    globalThis.setTimeout = ((callback: unknown, delay = 0) => timers.schedule(callback as () => void, delay)) as typeof setTimeout;
    globalThis.clearTimeout = ((handle: unknown) => timers.cancel(handle as number)) as typeof clearTimeout;
    Math.random = () => 0;
    const result = run(timers);
    if (result instanceof Promise) return result.finally(restore);
    restore();
  } catch (error) {
    restore();
    throw error;
  }
}

function testFiftyStateRotationBalancesVisitsAndElapsedMediaTime(): void {
  withFakeRuntime(12, (timers) => {
    const ids = [...PET_STATES, ...Array.from({ length: 43 }, (_, index) => `custom-${index + 1}`)];
    const eligible = ids.filter((state) => state !== "angry");
    const durations = new Map(eligible.map((state) => [state, 5066]));
    durations.set("shy", 10066);
    durations.set("custom-1", 10066);
    durations.set("custom-2", 5700);
    const starts: Array<{ state: string; at: number }> = [];
    const elapsed = new Map<string, number>();
    let previousState = "idle";
    let previousAt = timers.now;
    let ai: PetAI;
    ai = new PetAI((state) => {
      elapsed.set(previousState, (elapsed.get(previousState) ?? 0) + timers.now - previousAt);
      starts.push({ state, at: timers.now });
      previousState = state;
      previousAt = timers.now;
      // This mirrors repeated settings broadcasts returning the same DTO.
      ai.setActionPool(ids);
    }, (state) => durations.get(state), () => durations.get(previousState));

    ai.setActionPool(ids);
    ai.start();
    while (starts.length < eligible.length * 2 + 1) timers.runNext();
    ai.stop();

    assert.equal(starts[0].at, 250, "initial automatic rotation starts after only a short warmup");
    const twoCycles = starts.slice(0, eligible.length * 2).map((entry) => entry.state);
    const visits = new Map<string, number>();
    twoCycles.forEach((state, index) => {
      visits.set(state, (visits.get(state) ?? 0) + 1);
      assert.notEqual(state, twoCycles[index + 1], "automatic transitions do not repeat the preceding state");
    });
    assert.deepEqual([...visits.keys()].sort(), [...eligible].sort(), "idle and every custom/canonical state participate; angry does not");
    assert.ok([...visits.values()].every((count) => count === 2), "each eligible state appears once per shuffled bag");

    for (const state of eligible) {
      const expected: number = 2 * (durations.get(state) ?? 0) + (state === "idle" ? starts[0].at : 0);
      assert.equal(elapsed.get(state), expected, `${state} holds exactly its two media loops (plus startup warmup for idle)`);
    }
  });
}

function testAllHoursUseSameFullRotation(): void {
  withFakeRuntime(1, (timers) => {
    const states: string[] = [];
    const ai = new PetAI((state) => states.push(state), () => 100);
    ai.setActionPool(["idle", "walk", "sleep", "angry"]);
    ai.start();
    while (states.length < 7) timers.runNext();
    ai.stop();
    const twoCycles = states.slice(0, 6);
    assert.deepEqual(new Set(twoCycles), new Set(["idle", "walk", "sleep"]));
    assert.equal(twoCycles.filter((state) => state === "sleep").length, 2);
    assert.equal(twoCycles.includes("angry"), false);
  });
}

function testAutomaticActionTransitionsDirectlyAfterItsClip(): void {
  withFakeRuntime(12, (timers) => {
    const states: string[] = [];
    const ai = new PetAI((state) => states.push(state), () => 4100);
    ai.setActionPool(["idle", "walk"]);
    ai.start();
    timers.runNext();
    assert.equal(timers.nextTask()?.delay, 4100, "the selected media loop controls the dwell");
    timers.runNext();
    assert.equal(timers.nextTask()?.delay, 0, "the next bag state starts directly without an idle or long random gap");
    timers.runNext();
    assert.equal(states.length, 2);
    assert.notEqual(states[0], states[1]);
    ai.stop();
  });
}

function testInitialAsyncStyleHydrationPreservesOnlyThePendingWarmup(): void {
  withFakeRuntime(12, (timers) => {
    const ai = new PetAI(() => undefined);
    ai.setActionPool(["idle", "walk"]);
    ai.start();
    assert.equal(ai.isPendingInitialWarmup(), true);
    assert.equal(shouldResetAfterPetStyleAssetsApply({
      initialAssets: true,
      assetsChanged: true,
      currentStateWillChange: false,
      initialWarmupPending: ai.isPendingInitialWarmup(),
    }), false, "the first asynchronous style response keeps the short startup timer");
    assert.equal(timers.nextTask()?.delay, 250);

    assert.equal(shouldResetAfterPetStyleAssetsApply({
      initialAssets: true,
      assetsChanged: true,
      currentStateWillChange: true,
      initialWarmupPending: ai.isPendingInitialWarmup(),
    }), true, "a first-load state correction still receives a media hold");
    assert.equal(shouldResetAfterPetStyleAssetsApply({
      initialAssets: false,
      assetsChanged: true,
      currentStateWillChange: false,
      initialWarmupPending: true,
    }), true, "later real style changes restart dwell even during a warmup");
    assert.equal(shouldResetAfterPetStyleAssetsApply({
      initialAssets: false,
      assetsChanged: false,
      currentStateWillChange: false,
      initialWarmupPending: true,
    }), false, "unchanged settings/assets do not reset the rotation");

    timers.runNext();
    assert.equal(ai.isPendingInitialWarmup(), false, "after an automatic action begins, late initial hydration restarts against that media");
    assert.equal(shouldResetAfterPetStyleAssetsApply({
      initialAssets: true,
      assetsChanged: true,
      currentStateWillChange: false,
      initialWarmupPending: ai.isPendingInitialWarmup(),
    }), true);
    ai.stop();
  });
}

function testPoolUpdateStartsFreshBagButIdenticalRefreshPreservesIt(): void {
  withFakeRuntime(12, (timers) => {
    const states: string[] = [];
    const initialPool = ["idle", "walk", "happy", "shy"];
    const updatedPool = ["idle", "walk", "happy"];
    const ai = new PetAI((state) => states.push(state), () => 100, () => 700);
    ai.setActionPool(initialPool);
    ai.start();
    timers.runNext();
    const first = states[0];
    ai.setActionPool(updatedPool);
    ai.setActionPool(updatedPool);
    assert.equal(timers.nextTask()?.delay, 100, "pool refresh does not interrupt the active media loop");
    timers.runNext();
    timers.runNext();
    assert.notEqual(states[1], first, "the changed pool starts a fresh bag without repeating the active ID");
    assert.ok(updatedPool.includes(states[1]));
    ai.stop();
  });
}

function testOverridesHoldCurrentMediaAndCancelOldActionCallbacks(): void {
  withFakeRuntime(12, (timers) => {
    const states: string[] = [];
    const ai = new PetAI((state) => states.push(state), () => 100, () => 7000);
    ai.setActionPool(["idle", "walk"]);
    ai.start();
    timers.runNext();
    const oldActionTimer = timers.nextTask();
    assert.ok(oldActionTimer);
    ai.reset();
    assert.equal(timers.nextTask()?.delay, 7000, "an event/manual override holds its current media loop");
    timers.runEvenIfCancelled(oldActionTimer.id);
    assert.equal(states.length, 1, "a superseded automatic dwell cannot replace the override early");
    timers.runNext();
    timers.runNext();
    assert.equal(states.length, 2, "automatic rotation resumes after the override clip");
    ai.stop();
  });
}

function testAsyncDurationResolutionAndInterruption(): Promise<void> {
  let finishDuration!: (durationMs: number) => void;
  return withFakeRuntime(12, async (timers) => {
    const states: string[] = [];
    const duration = new Promise<number>((resolve) => { finishDuration = resolve; });
    const ai = new PetAI((state) => states.push(state), () => duration, () => 3200);
    ai.setActionPool(["idle", "walk"]);
    ai.start();
    timers.runNext();
    assert.equal(timers.nextTask(), undefined, "AI waits for the first valid media frame");
    ai.reset();
    finishDuration(9000);
    await Promise.resolve();
    assert.equal(timers.nextTask()?.delay, 3200, "the canceled state-duration promise cannot replace the override hold");
    ai.stop();
  }) as Promise<void>;
}

function testReentrantResetStopsDurationLookupAndInvalidPoolsDoNotBusyLoop(): void {
  withFakeRuntime(12, (timers) => {
    let lookups = 0;
    let ai: PetAI;
    ai = new PetAI((state) => { if (state === "walk") ai.reset(); }, () => { lookups += 1; return 8000; });
    ai.setActionPool(["idle", "walk"]);
    ai.start();
    timers.runNext();
    assert.equal(lookups, 0, "listener interruption is observed before reading stale media duration");
    ai.stop();

    const fallbackStates: string[] = [];
    const fallback = new PetAI((state) => fallbackStates.push(state));
    fallback.setActionPool(["angry"]);
    fallback.start();
    timers.runNext();
    assert.deepEqual(fallbackStates, ["idle"]);
    assert.equal(timers.nextTask()?.delay, 2600, "an empty eligible pool uses a bounded fallback dwell");
    fallback.stop();

    const oneState: string[] = [];
    const single = new PetAI((state) => oneState.push(state), () => 1234);
    single.setActionPool(["sleep"]);
    single.start();
    timers.runNext();
    assert.equal(oneState[0], "sleep");
    assert.equal(timers.nextTask()?.delay, 1234, "a one-state pool waits for its media loop instead of spinning");
    single.stop();
  });
}

function testExplicitAngryStateRemainsAvailable(): void {
  const machine = new PetStateMachine();
  assert.equal(machine.setState("angry"), true);
  assert.equal(machine.getState(), "angry");
}

export async function runPetAISelfTest(): Promise<void> {
  testFiftyStateRotationBalancesVisitsAndElapsedMediaTime();
  testAllHoursUseSameFullRotation();
  testAutomaticActionTransitionsDirectlyAfterItsClip();
  testInitialAsyncStyleHydrationPreservesOnlyThePendingWarmup();
  testPoolUpdateStartsFreshBagButIdenticalRefreshPreservesIt();
  testOverridesHoldCurrentMediaAndCancelOldActionCallbacks();
  await testAsyncDurationResolutionAndInterruption();
  testReentrantResetStopsDurationLookupAndInvalidPoolsDoNotBusyLoop();
  testExplicitAngryStateRemainsAvailable();
}

if (require.main === module) {
  void runPetAISelfTest().then(() => {
    console.log("PetAI self-test passed");
  }).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
