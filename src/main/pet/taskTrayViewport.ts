export interface TaskTrayViewportConfirmationOptions {
  targetHeight: number;
  readContentHeight: () => number;
  isCurrent: () => boolean;
  now?: () => number;
  wait?: (milliseconds: number) => Promise<void>;
  timeoutMs?: number;
  pollIntervalMs?: number;
}

export function contentViewportHeightMatches(actualHeight: number, targetHeight: number): boolean {
  return Number.isFinite(actualHeight)
    && Number.isFinite(targetHeight)
    && Math.abs(Math.round(actualHeight) - Math.round(targetHeight)) <= 1;
}

/** Confirm a native content viewport after setBounds, allowing short OS/DPI settling. */
export async function confirmTaskTrayViewportHeight({
  targetHeight,
  readContentHeight,
  isCurrent,
  now = Date.now,
  wait = (milliseconds) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)),
  timeoutMs = 240,
  pollIntervalMs = 16,
}: TaskTrayViewportConfirmationOptions): Promise<boolean> {
  const deadline = now() + timeoutMs;
  while (isCurrent()) {
    if (contentViewportHeightMatches(readContentHeight(), targetHeight)) return true;
    const remaining = deadline - now();
    if (remaining <= 0) return false;
    await wait(Math.min(pollIntervalMs, remaining));
  }
  return false;
}
