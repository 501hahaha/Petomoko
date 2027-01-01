import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { desktopCapturer, screen } from "electron";
import type { AgentWindowSnapshot } from "./AgentWindowTracker";
import { captureDisplayImage, createCaptureOutputPath, type AgentWindowCaptureTarget, type ScreenCaptureDiagnostics } from "./desktopCaptureCore";
import { readDisplayTopology, type DisplayTopologyEntry } from "./displayTopology";

export type DesktopCaptureDisplay = DisplayTopologyEntry;
export type DesktopCaptureRequestDiagnostics = ScreenCaptureDiagnostics;

export function getSystemDefaultDisplay(): Electron.Display {
  const primary = screen.getPrimaryDisplay();
  if (!primary) throw new Error("No active primary display is available");
  return primary;
}

export function listDesktopCaptureDisplays(): DesktopCaptureDisplay[] {
  return readDisplayTopology(screen).displays;
}

export async function captureDesktopImage(
  preferredDisplayId = "",
  agentSnapshot: AgentWindowSnapshot | null = null,
  maximumImageSize?: { width: number; height: number },
) {
  const agentTarget: AgentWindowCaptureTarget | null = agentSnapshot ? {
    displayId: agentSnapshot.displayId,
    topologyEpoch: agentSnapshot.topologyEpoch,
    topologyFingerprint: agentSnapshot.topologyFingerprint,
    source: agentSnapshot.source,
    visible: agentSnapshot.visible,
    minimized: agentSnapshot.minimized,
    updatedAt: agentSnapshot.updatedAt,
  } : null;
  return captureDisplayImage({ screen, desktopCapturer, preferredDisplayId, agentTarget, maximumImageSize });
}

export async function captureDesktopScreenshotWithDiagnostics(
  preferredDisplayId = "",
  agentSnapshot: AgentWindowSnapshot | null = null,
): Promise<{ path: string; diagnostics: ScreenCaptureDiagnostics }> {
  const result = await captureDesktopImage(preferredDisplayId, agentSnapshot);
  const outputPath = createCaptureOutputPath(tmpdir(), process.pid);
  await writeFile(outputPath, result.image.toPNG());
  console.info("[DesktopCapture] verified", JSON.stringify(result.diagnostics));
  return { path: outputPath, diagnostics: result.diagnostics };
}

/** Compatibility wrapper used by the WeChat media route. */
export async function captureDesktopScreenshot(
  preferredDisplayId = "",
  agentSnapshot: AgentWindowSnapshot | null = null,
): Promise<string> {
  const result = await captureDesktopScreenshotWithDiagnostics(preferredDisplayId, agentSnapshot);
  return result.path;
}
