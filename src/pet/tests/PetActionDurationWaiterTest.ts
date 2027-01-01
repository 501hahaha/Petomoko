import { strict as assert } from "node:assert";
import { PetActionDurationWaiters } from "../PetActionDurationWaiters";

class FakeDurationTimers {
  private nextId = 0;
  readonly callbacks = new Map<number, () => void>();
  readonly cleared: number[] = [];

  set(callback: () => void): number {
    const id = ++this.nextId;
    this.callbacks.set(id, callback);
    return id;
  }

  clear(handle: unknown): void {
    this.cleared.push(handle as number);
  }

  fire(id: number): void {
    this.callbacks.get(id)?.();
  }
}

export async function runPetActionDurationWaiterSelfTest(): Promise<void> {
  const timers = new FakeDurationTimers();
  const waiters = new PetActionDurationWaiters({
    set: (callback) => timers.set(callback),
    clear: (handle) => timers.clear(handle),
  });

  const superseded = waiters.wait(15_000);
  waiters.finishAll(undefined);
  assert.deepEqual(timers.cleared, [1], "supersession cancels its timeout as well as resolving the waiter");
  assert.equal(await superseded, undefined);
  timers.fire(1);

  const loaded = waiters.wait(15_000);
  waiters.finishAll(4200);
  assert.deepEqual(timers.cleared, [1, 2]);
  assert.equal(await loaded, 4200, "a ready clip supplies its duration");
}
