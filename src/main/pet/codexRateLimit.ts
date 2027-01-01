import type { AgentExternalSurface } from "./perceptionTypes";

/** Codex's subscription usage window is five hours; only that window is monitored. */
export const CODEX_FIVE_HOUR_WINDOW_MINUTES = 300;

/**
 * Main-process-only view of one Codex 5-hour window observation.
 *
 * `workspacePath` is the real `session_meta.payload.cwd`. It must stay inside the
 * main process: Bot notices may include it, but it is never sent to Renderer or
 * persisted in settings/memory.
 */
export interface CodexRateLimitObservation {
  sessionId: string;
  surface: AgentExternalSurface;
  displayName: string;
  /** True only for a root thread; child rollouts inherit the account-wide window. */
  isRoot: boolean;
  workspaceLabel?: string;
  workspacePath?: string;
  usedPercent: number;
  windowMinutes: number;
  /** ISO timestamp computed from `rate_limits.primary.resets_at`. */
  resetsAt: string;
  /** True when Codex reports exhaustion explicitly or the window is at 100%. */
  rateLimitReached: boolean;
  /** ISO timestamp of the rollout record that carried the usage snapshot. */
  observedAt: string;
}

export interface CodexRateLimitSource {
  sessionId: string;
  surface: AgentExternalSurface;
  displayName: string;
  isRoot: boolean;
  workspaceLabel?: string;
  workspacePath?: string;
  observedAt?: string;
  rateLimits: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function nonEmptyText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Codex writes `resets_at` as epoch seconds. A few builds use ISO text; accept
 * both without guessing a unit for small numbers.
 */
export function codexResetAtIso(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const milliseconds = value > 1_000_000_000_000 ? value : value * 1_000;
    const date = new Date(milliseconds);
    return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
  }
  return undefined;
}

/**
 * Parse the `token_count` record's `rate_limits` object. Returns null unless the
 * record carries a usable primary window; callers must not infer a reset time.
 */
export function parseCodexRateLimitObservation(source: CodexRateLimitSource): CodexRateLimitObservation | null {
  const sessionId = source.sessionId.trim();
  if (!sessionId) return null;
  const observed = Date.parse(source.observedAt ?? "");
  if (!Number.isFinite(observed)) return null;
  if (!isRecord(source.rateLimits)) return null;

  const limits = source.rateLimits;
  const primary = isRecord(limits.primary)
    ? limits.primary
    : isRecord(limits.primary_window)
      ? limits.primary_window
      : isRecord(limits.primaryWindow)
        ? limits.primaryWindow
        : null;
  if (!primary) return null;

  const used = finiteNumber(primary.used_percent ?? primary.usedPercent ?? primary.used_percentage);
  if (used === undefined) return null;
  const usedPercent = Math.max(0, Math.min(100, used));
  const windowMinutesRaw = finiteNumber(primary.window_minutes ?? primary.windowMinutes);
  const windowSeconds = finiteNumber(primary.limit_window_seconds ?? primary.limitWindowSeconds);
  const windowMinutes = windowMinutesRaw ?? (windowSeconds !== undefined ? windowSeconds / 60 : undefined);
  if (windowMinutes === undefined) return null;
  const resetsAt = codexResetAtIso(primary.resets_at ?? primary.resetsAt ?? primary.reset_at ?? primary.resetAt);
  if (!resetsAt) return null;

  const reachedMarker = nonEmptyText(limits.rate_limit_reached_type ?? limits.rateLimitReachedType)
    || nonEmptyText(primary.rate_limit_reached_type ?? primary.rateLimitReachedType);

  return {
    sessionId,
    surface: source.surface,
    displayName: source.displayName,
    isRoot: source.isRoot,
    ...(source.workspaceLabel?.trim() ? { workspaceLabel: source.workspaceLabel.trim().slice(0, 80) } : {}),
    ...(source.workspacePath?.trim() ? { workspacePath: source.workspacePath.trim().slice(0, 500) } : {}),
    usedPercent,
    windowMinutes,
    resetsAt,
    rateLimitReached: Boolean(reachedMarker) || usedPercent >= 100,
    observedAt: new Date(observed).toISOString(),
  };
}
