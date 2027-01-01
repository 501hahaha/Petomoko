import {
  readDisplayTopology,
  sameDisplayTopology,
  selectDisplayCaptureTarget,
  type DisplayTopology,
  type DisplayTopologyScreen,
  type DisplayTopologyEntry,
  type CaptureTargetSource,
  type DisplayTopologyEpoch,
} from "./displayTopology";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

export type ScreenCaptureErrorCode =
  | "NO_ACTIVE_DISPLAY"
  | "DISPLAY_TARGET_UNAVAILABLE"
  | "DISPLAY_TARGET_UNRESOLVED"
  | "DISPLAY_SOURCE_UNIDENTIFIED"
  | "DISPLAY_SOURCE_AMBIGUOUS"
  | "DISPLAY_SOURCE_EMPTY"
  | "CAPTURE_IMAGE_EMPTY"
  | "CAPTURE_IMAGE_BLACK"
  | "CAPTURE_IMAGE_SIZE_MISMATCH"
  | "DISPLAY_TOPOLOGY_CHANGED"
  | "DISPLAY_CAPTURE_FAILED";

export class ScreenCaptureError extends Error {
  constructor(readonly code: ScreenCaptureErrorCode, message: string) {
    super(message);
    this.name = "ScreenCaptureError";
  }
}

export interface CaptureImageLike {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  toBitmap(): Buffer;
  toPNG(): Buffer;
  toJPEG?(quality: number): Buffer;
  resize?(options: { width: number; height: number; quality?: "good" | "better" | "best" }): CaptureImageLike;
}

export interface CaptureSourceLike {
  id: string;
  display_id?: string;
  name?: string;
  thumbnail: CaptureImageLike;
}

export interface DesktopCapturerLike {
  getSources(options: {
    types: ["screen"];
    thumbnailSize: { width: number; height: number };
  }): Promise<readonly CaptureSourceLike[]>;
}

export interface AgentWindowCaptureTarget {
  displayId: string;
  topologyEpoch: number;
  topologyFingerprint: string;
  source: "native-window" | "last-known" | "single-display" | "unresolved";
  visible: boolean;
  minimized: boolean;
  updatedAt: number;
}

export interface ScreenCaptureDiagnostics {
  displayId: string;
  displayLabel: string;
  targetSource: Exclude<CaptureTargetSource, "unresolved">;
  topologyEpoch: number;
  topologyFingerprint: string;
  observedAt: string;
  displayCount: number;
  mode: "single" | "extended";
  primaryDisplayId: string;
  logicalBounds: { x: number; y: number; width: number; height: number };
  logicalWorkArea: { x: number; y: number; width: number; height: number };
  physicalBounds: { x: number; y: number; width: number; height: number };
  physicalWidth: number;
  physicalHeight: number;
  actualImageWidth: number;
  actualImageHeight: number;
  scaleFactor: number;
  effectiveDpiX: number;
  effectiveDpiY: number;
  sourceDisplayId: string;
  attempt: number;
}

export interface CapturedDisplayImage {
  image: CaptureImageLike;
  diagnostics: ScreenCaptureDiagnostics;
  display: DisplayTopologyEntry;
  topology: DisplayTopology;
}

export function createCaptureOutputPath(outputDirectory: string, processId: number, requestId: string = randomUUID()): string {
  if (!Number.isInteger(processId) || processId < 1 || !/^[A-Za-z0-9_-]{8,80}$/.test(requestId)) {
    throw new Error("Invalid screen capture request identifier");
  }
  return join(outputDirectory, `penguin-desktop-${processId}-${requestId}.png`);
}

export interface CaptureDisplayImageOptions<TDisplay extends { id: number | string; label?: string; bounds: { x: number; y: number; width: number; height: number }; workArea: { x: number; y: number; width: number; height: number }; scaleFactor: number; rotation?: number }> {
  screen: DisplayTopologyScreen<TDisplay>;
  desktopCapturer: DesktopCapturerLike;
  preferredDisplayId?: string;
  agentTarget?: AgentWindowCaptureTarget | null;
  epoch?: DisplayTopologyEpoch;
  maxAttempts?: number;
  maximumImageSize?: { width: number; height: number };
}

function isNearPixelSize(actual: number, expected: number): boolean {
  return Number.isInteger(actual) && actual > 0 && Math.abs(actual - expected) <= 1;
}

function isAllBlack(image: CaptureImageLike): boolean {
  const size = image.getSize();
  const pixels = image.toBitmap();
  const pixelCount = size.width * size.height;
  if (pixelCount < 1 || pixels.length < pixelCount * 4) return true;
  for (let offset = 0; offset < pixelCount * 4; offset += 4) {
    if (pixels[offset] > 2 || pixels[offset + 1] > 2 || pixels[offset + 2] > 2) return false;
  }
  return true;
}

function selectSource(sources: readonly CaptureSourceLike[], targetId: string, displayCount: number): CaptureSourceLike {
  const screenSources = sources.filter((source) => source.id.startsWith("screen:"));
  const labelled = screenSources.filter((source) => typeof source.display_id === "string" && source.display_id.length > 0);
  const exact = labelled.filter((source) => source.display_id === targetId);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) throw new ScreenCaptureError("DISPLAY_SOURCE_AMBIGUOUS", "More than one screen source reported the selected display ID");
  if (labelled.length > 0) {
    throw new ScreenCaptureError("DISPLAY_SOURCE_UNIDENTIFIED", "The capture API did not return a source for the selected display ID");
  }
  if (displayCount === 1 && screenSources.length === 1 && screenSources[0].display_id === undefined) return screenSources[0];
  if (screenSources.length === 0) throw new ScreenCaptureError("DISPLAY_SOURCE_EMPTY", "The capture API returned no screen sources");
  throw new ScreenCaptureError("DISPLAY_SOURCE_UNIDENTIFIED", "The screen source did not identify the selected display");
}

function explicitTarget(topology: DisplayTopology, preferredDisplayId: string): DisplayTopologyEntry | null {
  return topology.displays.find((display) => display.id === preferredDisplayId) ?? null;
}

function targetForTopology(
  topology: DisplayTopology,
  preferredDisplayId: string,
  agentTarget?: AgentWindowCaptureTarget | null,
): { display: DisplayTopologyEntry; source: Exclude<CaptureTargetSource, "unresolved"> } {
  if (preferredDisplayId.trim()) {
    const display = explicitTarget(topology, preferredDisplayId.trim());
    if (!display) throw new ScreenCaptureError("DISPLAY_TARGET_UNAVAILABLE", "The explicitly selected display is no longer available; choose an active display");
    return { display, source: "explicit" };
  }

  if (topology.displays.length === 1) return { display: topology.displays[0], source: "single-display" };
  if (agentTarget
    && agentTarget.topologyEpoch === topology.epoch
    && agentTarget.topologyFingerprint === topology.fingerprint
    && agentTarget.displayId
    && agentTarget.source === "native-window"
    && agentTarget.visible
    && !agentTarget.minimized
    && Date.now() - agentTarget.updatedAt >= 0
    && Date.now() - agentTarget.updatedAt <= 5_000) {
    const display = topology.displays.find((item) => item.id === agentTarget.displayId);
    if (display) return { display, source: "agent-window" };
  }
  throw new ScreenCaptureError("DISPLAY_TARGET_UNRESOLVED", "The target display is ambiguous; choose a display or make one Agent window uniquely visible");
}

function scaleToMaximum(image: CaptureImageLike, maximum?: { width: number; height: number }): CaptureImageLike {
  if (!maximum) return image;
  const size = image.getSize();
  const ratio = Math.min(1, maximum.width / size.width, maximum.height / size.height);
  if (ratio >= 1) return image;
  if (!image.resize) throw new ScreenCaptureError("CAPTURE_IMAGE_SIZE_MISMATCH", "The image cannot be reduced to the requested transfer size");
  return image.resize({
    width: Math.max(1, Math.round(size.width * ratio)),
    height: Math.max(1, Math.round(size.height * ratio)),
    quality: "best",
  });
}

/** Captures only an identifiable target and rejects stale topology or invalid pixels. */
export async function captureDisplayImage<TDisplay extends { id: number | string; label?: string; bounds: { x: number; y: number; width: number; height: number }; workArea: { x: number; y: number; width: number; height: number }; scaleFactor: number; rotation?: number }>(
  options: CaptureDisplayImageOptions<TDisplay>,
): Promise<CapturedDisplayImage> {
  const epoch = options.epoch;
  const initialTopology = readDisplayTopology(options.screen, epoch);
  const target = targetForTopology(initialTopology, options.preferredDisplayId ?? "", options.agentTarget);
  const fixedTargetId = target.display.id;
  const maxAttempts = Math.max(1, Math.min(2, Math.floor(options.maxAttempts ?? 2)));
  let lastError: ScreenCaptureError | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const before = readDisplayTopology(options.screen, epoch);
      if (!sameDisplayTopology(initialTopology, before)) {
        throw new ScreenCaptureError("DISPLAY_TOPOLOGY_CHANGED", "The display layout changed after selection; refresh topology and select the target again");
      }
      const display = before.displays.find((item) => item.id === fixedTargetId);
      if (!display) throw new ScreenCaptureError("DISPLAY_TARGET_UNAVAILABLE", "The selected display was removed before capture");
      const sources = await options.desktopCapturer.getSources({
        types: ["screen"],
        thumbnailSize: { width: display.pixelWidth, height: display.pixelHeight },
      });
      const source = selectSource(sources, display.id, before.displayCount);
      if (source.thumbnail.isEmpty()) throw new ScreenCaptureError("CAPTURE_IMAGE_EMPTY", "The selected display returned an empty image");
      const rawSize = source.thumbnail.getSize();
      if (!isNearPixelSize(rawSize.width, display.pixelWidth) || !isNearPixelSize(rawSize.height, display.pixelHeight)) {
        throw new ScreenCaptureError("CAPTURE_IMAGE_SIZE_MISMATCH", "The selected display image dimensions do not match the active display");
      }
      if (isAllBlack(source.thumbnail)) throw new ScreenCaptureError("CAPTURE_IMAGE_BLACK", "The selected display returned a blank image");

      const after = readDisplayTopology(options.screen, epoch);
      if (!sameDisplayTopology(initialTopology, after)) {
        throw new ScreenCaptureError("DISPLAY_TOPOLOGY_CHANGED", "The display layout changed during capture; retry without changing the selected display");
      }
      const image = scaleToMaximum(source.thumbnail, options.maximumImageSize);
      const actual = image.getSize();
      const diagnostics: ScreenCaptureDiagnostics = {
        displayId: display.id,
        displayLabel: display.label,
        targetSource: target.source,
        topologyEpoch: after.epoch,
        topologyFingerprint: after.fingerprint,
        observedAt: after.observedAt,
        displayCount: after.displayCount,
        mode: after.mode,
        primaryDisplayId: after.primaryDisplayId,
        logicalBounds: { ...display.bounds },
        logicalWorkArea: { ...display.workArea },
        physicalBounds: { ...display.physicalBounds },
        physicalWidth: display.pixelWidth,
        physicalHeight: display.pixelHeight,
        actualImageWidth: actual.width,
        actualImageHeight: actual.height,
        scaleFactor: display.scaleFactor,
        effectiveDpiX: display.effectiveDpiX,
        effectiveDpiY: display.effectiveDpiY,
        sourceDisplayId: source.display_id ?? "",
        attempt,
      };
      return { image, diagnostics, display, topology: after };
    } catch (error) {
      const safeError = error instanceof ScreenCaptureError
        ? error
        : new ScreenCaptureError("DISPLAY_CAPTURE_FAILED", "The selected display capture failed");
      lastError = safeError;
      if (safeError.code === "DISPLAY_TARGET_UNAVAILABLE" || safeError.code === "DISPLAY_TARGET_UNRESOLVED" || safeError.code === "DISPLAY_TOPOLOGY_CHANGED") throw safeError;
    }
  }
  throw lastError ?? new ScreenCaptureError("DISPLAY_CAPTURE_FAILED", "The selected display capture failed");
}
