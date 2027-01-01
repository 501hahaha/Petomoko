export interface DisplayRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DisplayLike {
  id: number | string;
  label?: string;
  bounds: DisplayRect;
  workArea: DisplayRect;
  scaleFactor: number;
  rotation?: number;
}

export interface DisplayTopologyScreen<TDisplay extends DisplayLike = DisplayLike> {
  getAllDisplays(): readonly TDisplay[];
  getPrimaryDisplay(): TDisplay;
  dipToScreenRect(window: null, rect: DisplayRect): DisplayRect;
  screenToDipRect(window: null, rect: DisplayRect): DisplayRect;
  on?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
}

export interface PowerResumeEvents {
  on?(event: string, listener: (...args: unknown[]) => void): void;
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
}

export interface DisplayTopologyEntry {
  id: string;
  label: string;
  primary: boolean;
  bounds: DisplayRect;
  workArea: DisplayRect;
  scaleFactor: number;
  physicalBounds: DisplayRect;
  pixelWidth: number;
  pixelHeight: number;
  effectiveDpiX: number;
  effectiveDpiY: number;
  rotation: number;
}

export interface DisplayTopology {
  displayCount: number;
  mode: "single" | "extended";
  primaryDisplayId: string;
  displays: DisplayTopologyEntry[];
  virtualBounds: DisplayRect;
  epoch: number;
  fingerprint: string;
  observedAt: string;
}

export type CaptureTargetSource = "explicit" | "single-display" | "agent-window" | "unresolved";

export interface DisplayCaptureTarget {
  display: DisplayTopologyEntry;
  source: Exclude<CaptureTargetSource, "unresolved">;
}

export class DisplayTopologyEpoch {
  private generation = 0;
  private observedFingerprint = "";

  invalidate(): number {
    this.generation += 1;
    this.observedFingerprint = "";
    return this.generation;
  }

  observe(fingerprint: string): number {
    if (this.observedFingerprint && this.observedFingerprint !== fingerprint) this.generation += 1;
    this.observedFingerprint = fingerprint;
    return this.generation;
  }

  current(): number {
    return this.generation;
  }
}

export const displayTopologyEpoch = new DisplayTopologyEpoch();

function validRect(rect: DisplayRect): boolean {
  return [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)
    && rect.width > 0
    && rect.height > 0;
}

function rectRight(rect: DisplayRect): number {
  return rect.x + rect.width;
}

function rectBottom(rect: DisplayRect): number {
  return rect.y + rect.height;
}

function virtualBounds(displays: readonly DisplayTopologyEntry[]): DisplayRect {
  const x = Math.min(...displays.map((display) => display.bounds.x));
  const y = Math.min(...displays.map((display) => display.bounds.y));
  const right = Math.max(...displays.map((display) => rectRight(display.bounds)));
  const bottom = Math.max(...displays.map((display) => rectBottom(display.bounds)));
  return { x, y, width: right - x, height: bottom - y };
}

function topologyFingerprint(primaryDisplayId: string, displays: readonly DisplayTopologyEntry[]): string {
  return JSON.stringify({
    primaryDisplayId,
    displays: [...displays]
      .sort((left, right) => left.id.localeCompare(right.id))
      .map(({ id, bounds, workArea, scaleFactor, physicalBounds, rotation }) => ({
        id, bounds, workArea, scaleFactor, physicalBounds, rotation,
      })),
  });
}

/** Build a fresh snapshot. Every rectangle is tagged by units in the field name. */
export function readDisplayTopology<TDisplay extends DisplayLike>(
  screen: DisplayTopologyScreen<TDisplay>,
  epoch = displayTopologyEpoch,
): DisplayTopology {
  const nativeDisplays = [...screen.getAllDisplays()];
  if (nativeDisplays.length === 0) throw new Error("No active displays are available");
  const primary = screen.getPrimaryDisplay();
  const primaryId = String(primary.id);
  if (!nativeDisplays.some((display) => String(display.id) === primaryId)) {
    throw new Error("The primary display is missing from the active display list");
  }

  const displays = nativeDisplays.map((display): DisplayTopologyEntry => {
    if (!validRect(display.bounds) || !validRect(display.workArea)) {
      throw new Error("An active display returned invalid logical bounds");
    }
    const scaleFactor = Number.isFinite(display.scaleFactor) && display.scaleFactor > 0 ? display.scaleFactor : 1;
    const physicalBounds = screen.dipToScreenRect(null, { ...display.bounds });
    if (!validRect(physicalBounds)) throw new Error("An active display returned invalid physical bounds");
    return {
      id: String(display.id),
      label: typeof display.label === "string" ? display.label.trim() : "",
      primary: String(display.id) === primaryId,
      bounds: { ...display.bounds },
      workArea: { ...display.workArea },
      scaleFactor,
      physicalBounds: { ...physicalBounds },
      pixelWidth: Math.round(physicalBounds.width),
      pixelHeight: Math.round(physicalBounds.height),
      effectiveDpiX: Math.round(physicalBounds.width / display.bounds.width * 96),
      effectiveDpiY: Math.round(physicalBounds.height / display.bounds.height * 96),
      rotation: Number.isFinite(display.rotation) ? display.rotation! : 0,
    };
  });
  const fingerprint = topologyFingerprint(primaryId, displays);
  return {
    displayCount: displays.length,
    mode: displays.length === 1 ? "single" : "extended",
    primaryDisplayId: primaryId,
    displays,
    virtualBounds: virtualBounds(displays),
    epoch: epoch.observe(fingerprint),
    fingerprint,
    observedAt: new Date().toISOString(),
  };
}

export function sameDisplayTopology(left: DisplayTopology, right: DisplayTopology): boolean {
  return left.epoch === right.epoch && left.fingerprint === right.fingerprint;
}

/** Map a native physical monitor rectangle into Electron's logical coordinate space. */
export function nativePhysicalRectToDip<TDisplay extends DisplayLike>(
  screen: DisplayTopologyScreen<TDisplay>,
  physicalRect: DisplayRect,
): DisplayRect | null {
  if (!validRect(physicalRect)) return null;
  try {
    const dipRect = screen.screenToDipRect(null, { ...physicalRect });
    return validRect(dipRect) ? { ...dipRect } : null;
  } catch {
    return null;
  }
}

function overlapArea(left: DisplayRect, right: DisplayRect): number {
  const width = Math.max(0, Math.min(rectRight(left), rectRight(right)) - Math.max(left.x, right.x));
  const height = Math.max(0, Math.min(rectBottom(left), rectBottom(right)) - Math.max(left.y, right.y));
  return width * height;
}

export function mapPhysicalMonitorToDisplay(
  screen: DisplayTopologyScreen,
  topology: DisplayTopology,
  physicalMonitorBounds: DisplayRect,
  deviceName = "",
): DisplayTopologyEntry | null {
  const normalizedName = deviceName.toLowerCase().replace(/[^a-z0-9]/g, "");
  const dipBounds = nativePhysicalRectToDip(screen, physicalMonitorBounds);
  if (!dipBounds) return null;
  const mapped = mapDipMonitorToDisplay(topology, dipBounds);
  if (!mapped || !normalizedName) return mapped;
  const named = topology.displays.filter((display) => {
    const label = display.label.toLowerCase().replace(/[^a-z0-9]/g, "");
    return label && label === normalizedName;
  });
  if (named.length > 1 || named.length === 1 && named[0].id !== mapped.id) return null;
  return mapped;
}

export function mapDipMonitorToDisplay(
  topology: DisplayTopology,
  dipMonitorBounds: DisplayRect,
  tolerance = 1,
): DisplayTopologyEntry | null {
  if (!validRect(dipMonitorBounds)) return null;
  const matches = topology.displays.filter((display) => {
    const bounds = display.bounds;
    return Math.abs(bounds.x - dipMonitorBounds.x) <= tolerance
      && Math.abs(bounds.y - dipMonitorBounds.y) <= tolerance
      && Math.abs(bounds.width - dipMonitorBounds.width) <= tolerance
      && Math.abs(bounds.height - dipMonitorBounds.height) <= tolerance;
  });
  if (matches.length === 1) return matches[0];
  const overlaps = topology.displays
    .map((display) => ({ display, area: overlapArea(dipMonitorBounds, display.bounds) }))
    .filter((item) => item.area > 0)
    .sort((left, right) => right.area - left.area);
  if (overlaps.length === 1) return overlaps[0].display;
  return null;
}

export function selectDisplayCaptureTarget(options: {
  topology: DisplayTopology;
  preferredDisplayId?: string;
  agentWindowDisplayId?: string | null;
}): DisplayCaptureTarget | null {
  const preferred = options.preferredDisplayId?.trim();
  if (preferred) {
    const display = options.topology.displays.find((item) => item.id === preferred);
    return display ? { display, source: "explicit" } : null;
  }
  if (options.topology.displays.length === 1) return { display: options.topology.displays[0], source: "single-display" };
  const agentDisplayId = options.agentWindowDisplayId?.trim();
  if (!agentDisplayId) return null;
  const display = options.topology.displays.find((item) => item.id === agentDisplayId);
  return display ? { display, source: "agent-window" } : null;
}

export function formatDisplayTopologyPromptContext(options: {
  topology: DisplayTopology;
  preferredDisplayId?: string;
  targetSource: CaptureTargetSource;
  targetDisplayId?: string;
}): string {
  const { topology } = options;
  const displays = topology.displays.map((display, index) => {
    const alias = `Display ${index + 1}`;
    const flags = [display.primary ? "primary" : "secondary", options.preferredDisplayId === display.id ? "explicitly selected" : ""]
      .filter(Boolean).join(", ");
    return `- ${alias}: id=${display.id}; ${flags}; DIP bounds=(${display.bounds.x},${display.bounds.y},${display.bounds.width},${display.bounds.height}); DIP workArea=(${display.workArea.x},${display.workArea.y},${display.workArea.width},${display.workArea.height}); physical bounds=(${display.physicalBounds.x},${display.physicalBounds.y},${display.pixelWidth},${display.pixelHeight}); scale=${display.scaleFactor}; effective DPI=${display.effectiveDpiX}x${display.effectiveDpiY}`;
  }).join("\n");
  return [
    "Fresh display topology for this screen-related request:",
    `Observed at ${topology.observedAt}; topology epoch=${topology.epoch}; mode=${topology.mode}; active displays=${topology.displayCount}; primary id=${topology.primaryDisplayId}; target source=${options.targetSource}${options.targetDisplayId ? `; target id=${options.targetDisplayId}` : ""}.`,
    options.preferredDisplayId && !options.targetDisplayId
      ? `The explicitly selected display id=${options.preferredDisplayId} is unavailable. Do not substitute another display.`
      : "",
    "Electron bounds and work areas use DIP; physical bounds and image pixels use physical pixels. Negative virtual-desktop coordinates are valid.",
    displays,
    "This metadata is not a screenshot. Re-read the topology and verify the selected display ID and actual image dimensions immediately before any capture; never infer screen contents or reuse dimensions from chat history. If the intended display is missing or ambiguous, ask the user to choose it.",
  ].join("\n");
}

export function subscribeDisplayTopologyInvalidation(options: {
  screen: DisplayTopologyScreen;
  powerMonitor?: PowerResumeEvents;
  onInvalidated?: (epoch: number, reason: string) => void;
  epoch?: DisplayTopologyEpoch;
}): () => void {
  const epoch = options.epoch ?? displayTopologyEpoch;
  const onScreenChange = (): void => {
    const next = epoch.invalidate();
    options.onInvalidated?.(next, "display-changed");
  };
  const onSessionChange = (): void => {
    const next = epoch.invalidate();
    options.onInvalidated?.(next, "session-resumed");
  };
  const screenEvents = ["display-added", "display-removed", "display-metrics-changed"];
  const powerEvents = ["suspend", "resume", "lock-screen", "unlock-screen"];
  for (const event of screenEvents) options.screen.on?.(event, onScreenChange);
  for (const event of powerEvents) options.powerMonitor?.on?.(event, onSessionChange);
  return () => {
    for (const event of screenEvents) options.screen.removeListener?.(event, onScreenChange);
    for (const event of powerEvents) options.powerMonitor?.removeListener?.(event, onSessionChange);
  };
}
