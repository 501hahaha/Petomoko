import { PET_STATES } from "./PetStateMachine";
import type { PetStyleRuntimeState } from "../settings/types";

export function resolvePetStyleFallbackState(state: string, cycleStates: readonly PetStyleRuntimeState[]): string {
  const metadata = cycleStates.find((item) => item.id === state);
  if (metadata?.fallbackState) return metadata.fallbackState;
  return (PET_STATES as readonly string[]).includes(state) ? state : "idle";
}

export function resolvePetStyleVideoUrl(
  state: string,
  cycleStates: readonly PetStyleRuntimeState[],
  assets: Readonly<Record<string, string>>,
  failedUrls: ReadonlySet<string>,
  builtinUrl: (fallbackState: string) => string,
): string {
  const fallbackState = resolvePetStyleFallbackState(state, cycleStates);
  const candidates = [assets[state], assets[fallbackState], builtinUrl(fallbackState)];
  return candidates.find((url): url is string => Boolean(url) && !failedUrls.has(url))
    ?? candidates[candidates.length - 1]
    ?? builtinUrl("idle");
}
