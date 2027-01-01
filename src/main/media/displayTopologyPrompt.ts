import {
  formatDisplayTopologyPromptContext,
  selectDisplayCaptureTarget,
  type DisplayTopology,
} from "./displayTopology";

export interface DisplayPromptContext {
  topology: DisplayTopology;
  preferredDisplayId: string;
  agentWindowDisplayId?: string | null;
}

export type DisplayPromptContextProvider = (agentId?: string) => DisplayPromptContext | null;

let provider: DisplayPromptContextProvider | null = null;

const SCREEN_REQUEST_PATTERN = /\b(?:screen|screens|display|displays|monitor|monitors|resolution|screenshot|screen[- ]?capture|desktop[- ]?capture|dpi|virtual desktop|extended display)\b|(?:屏幕|显示器|显示屏|屏幕截图|桌面截图|截屏|截图|分辨率|多屏|扩展屏|虚拟桌面|DPI)/i;

export function configureDisplayPromptContextProvider(next: DisplayPromptContextProvider): () => void {
  const previous = provider;
  provider = next;
  return () => { provider = previous; };
}

export function displayTopologyPromptForRequest(
  incomingText: string,
  channelName: string,
  agentId?: string,
): string {
  if (channelName === "memory-extraction" || !SCREEN_REQUEST_PATTERN.test(incomingText)) return "";
  try {
    const context = provider?.(agentId);
    if (!context) throw new Error("No current display topology provider is configured");
    const preferredDisplayId = context.preferredDisplayId.trim();
    const target = selectDisplayCaptureTarget({
      topology: context.topology,
      preferredDisplayId,
      agentWindowDisplayId: context.agentWindowDisplayId,
    });
    return formatDisplayTopologyPromptContext({
      topology: context.topology,
      preferredDisplayId,
      targetSource: target?.source ?? "unresolved",
      targetDisplayId: target?.display.id,
    });
  } catch {
    return "Fresh display topology is unavailable for this screen-related request. Do not infer screen count, resolution, target, or contents from chat history; ask the user to retry or select a display.";
  }
}
