export type PetAIListener = (state: string) => void;
export type PetAIDuration = number | undefined | Promise<number | undefined>;

const INITIAL_ACTION_DELAY_MIN_MS = 250;
const INITIAL_ACTION_DELAY_MAX_MS = 500;
const DEFAULT_ACTION_DWELL_MS = 2600;
const DEFAULT_OVERRIDE_HOLD_MS = 3200;

export class PetAI {
  private nextActionTimer: ReturnType<typeof setTimeout> | undefined;
  private actionDwellTimer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  private actionPool: string[] = ["walk", "happy", "shy", "eat"];
  private actionBag: string[] = [];
  private lastAction: string | undefined;
  private generation = 0;
  private hasSelectedAutomaticAction = false;

  constructor(
    private readonly listener: PetAIListener,
    private readonly getActionDurationMs: (state: string) => PetAIDuration = () => undefined,
    private readonly getCurrentStateDurationMs: () => PetAIDuration = () => undefined,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.hasSelectedAutomaticAction = false;
    const delay = INITIAL_ACTION_DELAY_MIN_MS
      + Math.floor(Math.random() * (INITIAL_ACTION_DELAY_MAX_MS - INITIAL_ACTION_DELAY_MIN_MS + 1));
    this.scheduleNextAction(delay);
  }

  stop(): void {
    this.running = false;
    this.generation += 1;
    this.clearTimers();
  }

  /** Hold the state currently shown through one media loop before resuming automatic rotation. */
  reset(): void {
    if (!this.running) return;
    this.clearTimers();
    this.generation += 1;
    const generation = this.generation;
    try {
      this.scheduleAfterDuration(this.getCurrentStateDurationMs(), generation, DEFAULT_OVERRIDE_HOLD_MS);
    } catch {
      this.scheduleAfterDuration(undefined, generation, DEFAULT_OVERRIDE_HOLD_MS);
    }
  }

  setActionPool(states: readonly string[]): void {
    const nextPool = Array.from(new Set(states.filter((state) => state.trim())));
    if (nextPool.length === 0) return;

    const poolChanged = this.actionPool.length !== nextPool.length
      || this.actionPool.some((state, index) => state !== nextPool[index]);

    this.actionPool = nextPool;
    if (poolChanged) this.actionBag = [];
  }

  isPendingInitialWarmup(): boolean {
    return this.running
      && !this.hasSelectedAutomaticAction
      && this.nextActionTimer !== undefined
      && this.actionDwellTimer === undefined;
  }

  private scheduleNextAction(delayMs: number): void {
    const generation = this.generation;
    this.nextActionTimer = setTimeout(() => {
      if (!this.running || generation !== this.generation) return;
      this.nextActionTimer = undefined;

      const state = this.pickAction();
      this.hasSelectedAutomaticAction = true;
      this.listener(state);
      if (!this.running || generation !== this.generation) return;

      try {
        this.scheduleAfterDuration(this.getActionDurationMs(state), generation, DEFAULT_ACTION_DWELL_MS);
      } catch {
        this.scheduleAfterDuration(undefined, generation, DEFAULT_ACTION_DWELL_MS);
      }
    }, delayMs);
  }

  private scheduleAfterDuration(duration: PetAIDuration, generation: number, fallbackDelayMs: number): void {
    const scheduleNext = (requestedDuration: number | undefined): void => {
      if (!this.running || generation !== this.generation) return;
      const dwellDuration = Number.isFinite(requestedDuration) && (requestedDuration ?? 0) > 0
        ? requestedDuration!
        : fallbackDelayMs;
      this.actionDwellTimer = setTimeout(() => {
        if (!this.running || generation !== this.generation) return;
        this.actionDwellTimer = undefined;
        // The next state begins directly after this state's validated loop.
        this.scheduleNextAction(0);
      }, dwellDuration);
    };

    if (duration instanceof Promise) void duration.then(scheduleNext, () => scheduleNext(undefined));
    else scheduleNext(duration);
  }

  private pickAction(): string {
    const candidates = this.actionCandidates();
    if (candidates.length === 0) return this.restState();

    if (this.actionBag.length === 0) {
      this.actionBag = [...candidates];
      for (let index = this.actionBag.length - 1; index > 0; index -= 1) {
        const swapIndex = Math.floor(Math.random() * (index + 1));
        [this.actionBag[index], this.actionBag[swapIndex]] = [this.actionBag[swapIndex], this.actionBag[index]];
      }

      if (this.actionBag.length > 1 && this.actionBag[0] === this.lastAction) {
        const swapIndex = 1 + Math.floor(Math.random() * (this.actionBag.length - 1));
        [this.actionBag[0], this.actionBag[swapIndex]] = [this.actionBag[swapIndex], this.actionBag[0]];
      }
    }

    this.lastAction = this.actionBag.shift();
    return this.lastAction ?? this.restState();
  }

  private actionCandidates(states: readonly string[] = this.actionPool): string[] {
    // Idle and sleep are ordinary members of the rotation. Angry remains an
    // explicit reaction state and is never selected by the autonomous loop.
    return states.filter((state) => state !== "angry");
  }

  private restState(states: readonly string[] = this.actionPool): string {
    return states.includes("idle") ? "idle" : states.find((state) => state !== "angry") ?? "idle";
  }

  private clearTimers(): void {
    if (this.nextActionTimer !== undefined) {
      clearTimeout(this.nextActionTimer);
      this.nextActionTimer = undefined;
    }
    if (this.actionDwellTimer !== undefined) {
      clearTimeout(this.actionDwellTimer);
      this.actionDwellTimer = undefined;
    }
  }
}
