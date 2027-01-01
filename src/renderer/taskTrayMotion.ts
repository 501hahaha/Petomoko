export interface TaskTrayMotionPort {
  ensureViewport(expanded: boolean): Promise<boolean>;
  setViewportHeight(expanded: boolean): void;
  setExpandedAria(expanded: boolean): void;
  showStartingStyle(): void;
  startOpening(): void;
  startClosing(): void;
  hide(): void;
  requestFrame(callback: () => void): number;
  cancelFrame(id: number): void;
  waitForTransition(callback: () => void): () => void;
}

type Phase = "closed" | "waiting-open" | "starting" | "open" | "closing";

/** Coordinates native viewport readiness with the tray's composited enter/exit. */
export class TaskTrayMotion {
  private generation = 0;
  private desiredOpen = false;
  private nativeViewportExpanded = false;
  private phase: Phase = "closed";
  private frameIds: number[] = [];
  private finishFrameSequence: (() => void) | undefined;
  private cancelTransition: (() => void) | undefined;

  constructor(private readonly port: TaskTrayMotionPort) {}

  isOpen(): boolean {
    return this.desiredOpen;
  }

  isNativeViewportExpanded(): boolean {
    return this.nativeViewportExpanded;
  }

  async open(): Promise<void> {
    if (this.desiredOpen) return;
    const priorPhase = this.phase;
    const generation = ++this.generation;
    this.desiredOpen = true;
    this.phase = "waiting-open";
    this.cancelPendingWork();
    this.port.setExpandedAria(true);

    if (priorPhase === "closing" && this.nativeViewportExpanded) {
      this.port.startOpening();
      this.phase = "open";
      return;
    }

    const ready = await this.ensureViewport(true, generation);
    if (generation !== this.generation || !this.desiredOpen) return;
    if (!ready) {
      this.desiredOpen = false;
      this.phase = "closed";
      this.port.setExpandedAria(false);
      this.port.hide();
      if (await this.ensureViewport(false, generation) && generation === this.generation) {
        this.port.setViewportHeight(false);
      }
      return;
    }

    this.port.setViewportHeight(true);
    this.port.showStartingStyle();
    this.phase = "starting";
    await this.waitForTwoFrames(generation);
    if (generation !== this.generation || !this.desiredOpen) return;
    this.port.startOpening();
    this.phase = "open";
  }

  async close(): Promise<void> {
    if (!this.desiredOpen) return;
    const generation = ++this.generation;
    this.desiredOpen = false;
    this.port.setExpandedAria(false);
    this.cancelPendingWork();

    if (this.phase === "waiting-open" || this.phase === "starting" || this.phase === "closed") {
      this.port.hide();
      this.phase = "closed";
      if (await this.ensureViewport(false, generation) && generation === this.generation) {
        this.port.setViewportHeight(false);
      }
      return;
    }

    this.port.startClosing();
    this.phase = "closing";
    await new Promise<void>((resolve) => {
      this.cancelTransition = this.port.waitForTransition(resolve);
    });
    this.cancelTransition = undefined;
    if (generation !== this.generation) return;
    this.port.hide();
    this.phase = "closed";
    if (await this.ensureViewport(false, generation) && generation === this.generation) {
      this.port.setViewportHeight(false);
    }
  }

  private async ensureViewport(expanded: boolean, generation: number): Promise<boolean> {
    try {
      const applied = await this.port.ensureViewport(expanded);
      if (applied && generation === this.generation) this.nativeViewportExpanded = expanded;
      return applied;
    } catch {
      return false;
    }
  }

  private waitForTwoFrames(generation: number): Promise<void> {
    return new Promise((resolve) => {
      let finished = false;
      const finish = (): void => {
        if (finished) return;
        finished = true;
        for (const id of this.frameIds) this.port.cancelFrame(id);
        this.frameIds = [];
        this.finishFrameSequence = undefined;
        resolve();
      };
      this.finishFrameSequence = finish;
      const first = this.port.requestFrame(() => {
        this.frameIds = this.frameIds.filter((id) => id !== first);
        if (generation !== this.generation) return finish();
        const second = this.port.requestFrame(() => {
          this.frameIds = this.frameIds.filter((id) => id !== second);
          finish();
        });
        this.frameIds.push(second);
      });
      this.frameIds.push(first);
    });
  }

  private cancelPendingWork(): void {
    this.finishFrameSequence?.();
    this.finishFrameSequence = undefined;
    for (const id of this.frameIds) this.port.cancelFrame(id);
    this.frameIds = [];
    this.cancelTransition?.();
    this.cancelTransition = undefined;
  }
}
