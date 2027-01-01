export interface PetActionDurationTimerScheduler {
  set(callback: () => void, delayMs: number): unknown;
  clear(handle: unknown): void;
}

interface PendingDurationWaiter {
  finish(durationMs: number | undefined): void;
}

/** Resolves once when media is ready, superseded, disposed, or timed out. */
export class PetActionDurationWaiters {
  private readonly pending = new Set<PendingDurationWaiter>();

  constructor(private readonly timers: PetActionDurationTimerScheduler) {}

  wait(timeoutMs: number): Promise<number | undefined> {
    return new Promise((resolve) => {
      let timer: unknown;
      let settled = false;
      const waiter: PendingDurationWaiter = {
        finish: (durationMs) => {
          if (settled) return;
          settled = true;
          this.pending.delete(waiter);
          if (timer !== undefined) this.timers.clear(timer);
          resolve(durationMs);
        },
      };
      this.pending.add(waiter);
      timer = this.timers.set(() => waiter.finish(undefined), timeoutMs);
    });
  }

  finishAll(durationMs: number | undefined): void {
    for (const waiter of [...this.pending]) waiter.finish(durationMs);
  }
}
