import type { LongTaskReplyRoute } from "./LongTaskReplyScheduler";

/**
 * Select notification routes after the caller has applied account opt-in and
 * target-readiness checks. A scoped task is returned only to its exact origin
 * conversation; an unscoped desktop task can use one direct target per opted-
 * in bot account, never a group target or multiple conversations per account.
 * A known Bot origin with a missing or invalid conversation scope uses null.
 */
export function selectTaskNotificationRoutes(
  routes: readonly LongTaskReplyRoute[],
  scopeKey: string | null | undefined,
  targetKey: (route: LongTaskReplyRoute) => string,
): LongTaskReplyRoute[] {
  if (scopeKey === null) return [];
  const candidates = scopeKey === undefined
    ? routes.filter((route) => route.target.conversationType === "direct")
    : routes.filter((route) => targetKey(route) === scopeKey);
  const selected: LongTaskReplyRoute[] = [];
  const seenRoutes = new Set<string>();
  for (const route of candidates) {
    if (seenRoutes.has(route.routeId)) continue;
    seenRoutes.add(route.routeId);
    selected.push(route);
  }
  return selected;
}
