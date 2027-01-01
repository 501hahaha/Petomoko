import type { BalanceQuotaDisplayEntry, BalanceQuotaSnapshot } from "../main/balanceQuota";

const FALLBACK_CURRENCY_CODES = new Set([
  "AUD", "CAD", "CHF", "CNY", "EUR", "GBP", "HKD", "INR", "JPY", "KRW", "NZD", "RUB", "SGD", "TWD", "USD",
]);
const CURRENCY_CODES = new Set((Intl as unknown as { supportedValuesOf?: (key: "currency") => string[] }).supportedValuesOf?.("currency") ?? FALLBACK_CURRENCY_CODES);

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function balanceQuotaRemainingPercent(entry: BalanceQuotaDisplayEntry): number | undefined {
  if (entry.unit?.trim() !== "%") return undefined;
  const raw = finite(entry.remaining)
    ? entry.remaining
    : finite(entry.percentage)
      ? entry.percentage
      : finite(entry.used)
        ? 100 - entry.used
        : undefined;
  return raw === undefined ? undefined : Math.max(0, Math.min(100, raw));
}

/**
 * A currency or credit balance with a recorded spend for the current local day.
 * Quota windows are excluded (they are rate limits, not metered accounts). A day that
 * opened at zero is still meterable once a top-up is spent: the tracker only accumulates
 * observed decreases, so the top-up itself never counts as usage, and a zero baseline
 * must not hide the spend for the rest of the day.
 */
export function balanceQuotaHasDailyUsage(entry: BalanceQuotaDisplayEntry): entry is BalanceQuotaDisplayEntry & { dayUsed: number } {
  return entry.dailyUsageKnown !== false
    && entry.unit?.trim() !== "%"
    && finite(entry.dayUsed)
    && finite(entry.dayBaseline)
    && (entry.dayBaseline > 0 || entry.dayUsed > 0);
}

/** Text and the period background share the same bounded used percentage. */
export function balanceQuotaUsedPercent(entry: BalanceQuotaDisplayEntry): number | undefined {
  if (entry.unit?.trim() !== "%") return undefined;
  if (finite(entry.used)) return Math.max(0, Math.min(100, entry.used));
  const remaining = balanceQuotaRemainingPercent(entry);
  return remaining === undefined ? undefined : 100 - remaining;
}

/** Severity bucket for the used percentage, shared by the dock and the Agent page value text. */
export function balanceQuotaUsageLevel(entry: BalanceQuotaDisplayEntry): "low" | "medium" | "high" | undefined {
  const used = balanceQuotaUsedPercent(entry);
  if (used === undefined) return undefined;
  return used < 70 ? "low" : used < 90 ? "medium" : "high";
}

export type BalanceQuotaBandKind = "five-hour" | "seven-day" | "balance";

/** Period windows keep their own background color; every other balance row uses the balance tint. */
export function balanceQuotaBandKind(entry: BalanceQuotaDisplayEntry): BalanceQuotaBandKind {
  if (entry.durationSeconds === 18_000) return "five-hour";
  if (entry.durationSeconds === 604_800) return "seven-day";
  return "balance";
}

/**
 * Row background width as a bounded percentage. Percentage rows reuse the same used value
 * as their text and stay band-less while it is unknown; balance rows show the remaining
 * share when the provider reports a total and otherwise fill the row.
 */
export function balanceQuotaBandPercent(entry: BalanceQuotaDisplayEntry): number | undefined {
  if (entry.showBalanceMeter === false) return undefined;
  if (entry.unit?.trim() === "%") return balanceQuotaUsedPercent(entry);
  const remaining = entry.remaining;
  const total = entry.total;
  if (finite(remaining) && finite(total) && total > 0) {
    return Math.max(0, Math.min(100, (remaining / total) * 100));
  }
  return 100;
}

export function balanceQuotaVisibleEntries(snapshot: BalanceQuotaSnapshot | null): BalanceQuotaDisplayEntry[] {
  const entries = snapshot?.entries ?? [];
  const percentEntries = entries.filter((entry) => entry.unit?.trim() === "%");
  const valueEntries = entries.filter((entry) => entry.unit?.trim() !== "%" && finite(entry.remaining));
  return [...percentEntries, ...valueEntries];
}

export function balanceQuotaDisplayLabel(entry: BalanceQuotaDisplayEntry, index = 0): string {
  if (balanceQuotaHasDailyUsage(entry)) return "今日用量";
  const label = entry.label.trim();
  const generic = /^(?:额度用量|额度|quota(?:\s+usage)?|usage|primary|secondary|5\s*小时(?:窗口)?|7\s*天(?:窗口)?|five hour(?: window)?|seven day(?: window)?)$/i.test(label);
  const duration = entry.durationSeconds;
  const period = duration && Number.isFinite(duration) && duration > 0
    ? duration % 86400 === 0 ? `${duration / 86400}天`
      : duration % 3600 === 0 ? `${duration / 3600}小时`
        : duration % 60 === 0 ? `${duration / 60}分` : `${duration}秒`
    : "";
  if (period) {
    if (generic || !label) return period;
    if (label.replace(/\s/g, "").includes(period)) return label;
    const scope = label.replace(/^seven day\s+/i, "");
    return `${period} · ${scope}`;
  }
  if (label && !/^(?:额度用量|额度|quota(?:\s+usage)?|usage|primary|secondary)$/i.test(label)) return label;
  if (entry.windowKind === "primary") return "额度用量";
  if (entry.windowKind === "secondary") return `额度用量${index + 1}`;
  if (entry.unit?.trim().toLowerCase() === "credits" || CURRENCY_CODES.has(entry.unit?.trim().toUpperCase() ?? "")) return "余额";
  return label || "额度用量";
}

function formatQuotaAmount(value: number, unit: string | undefined): string {
  const normalized = unit?.trim() ?? "";
  const code = /^(?:RMB|¥)$/i.test(normalized) ? "CNY" : normalized.toUpperCase();
  if (CURRENCY_CODES.has(code)) {
    try {
      return new Intl.NumberFormat("zh-CN", { style: "currency", currency: code }).format(value);
    } catch { /* fall through to the provider unit */ }
  }
  if (normalized.toLowerCase() === "credits") return `${value.toLocaleString("zh-CN", { maximumFractionDigits: 2 })} 积分`;
  return `${value.toLocaleString("zh-CN", { maximumFractionDigits: 2 })}${normalized ? ` ${normalized}` : ""}`;
}

/** Provider-unit amount text; the caller decides whether a missing value is meaningful. */
export function balanceQuotaAmountText(value: number | undefined, unit: string | undefined): string {
  return finite(value) ? formatQuotaAmount(value, unit) : "";
}

/**
 * Remaining balance shown on the same line as today's spend. The `余` prefix keeps it
 * from reading as part of the used amount it sits next to.
 */
export function balanceQuotaDayBalanceText(entry: BalanceQuotaDisplayEntry): string {
  if (!balanceQuotaHasDailyUsage(entry)) return "";
  const amount = balanceQuotaAmountText(entry.remaining, entry.unit);
  return amount ? `余 ${amount}` : "";
}

/** Hover detail that explains which readings produced today's spend. */
export function balanceQuotaDayDetailText(entry: BalanceQuotaDisplayEntry): string {
  if (!balanceQuotaHasDailyUsage(entry)) return "";
  return [
    finite(entry.dayBaseline) ? `今日起点 ${formatQuotaAmount(entry.dayBaseline, entry.unit)}` : "",
    finite(entry.dayUsed) ? `今日已用 ${formatQuotaAmount(entry.dayUsed, entry.unit)}` : "",
    finite(entry.remaining) ? `当前余额 ${formatQuotaAmount(entry.remaining, entry.unit)}` : "",
  ].filter(Boolean).join(" · ");
}

export function balanceQuotaDisplayValue(entry: BalanceQuotaDisplayEntry): string {
  if (entry.unit?.trim() === "%") {
    const used = balanceQuotaUsedPercent(entry);
    return used === undefined ? "暂无数据" : `已用 ${used.toFixed(0)}%`;
  }
  // A metered balance reports today's spend rather than the snapshot amount. A share
  // of the day-start balance would read as a quota, and this is not a quota.
  if (balanceQuotaHasDailyUsage(entry)) return `已用 ${formatQuotaAmount(entry.dayUsed, entry.unit)}`;
  if (!finite(entry.remaining)) return "暂无数据";
  return formatQuotaAmount(entry.remaining, entry.unit);
}

export function balanceQuotaResetCountdown(resetAt: string | undefined, now = Date.now()): string {
  if (!resetAt) return "";
  const resetTime = Date.parse(resetAt);
  if (!Number.isFinite(resetTime)) return "";
  const remainingSeconds = Math.ceil((resetTime - now) / 1000);
  if (remainingSeconds <= 0) return "待刷新";
  const days = Math.floor(remainingSeconds / 86_400);
  const hours = Math.floor((remainingSeconds % 86_400) / 3_600);
  const totalMinutes = Math.ceil(remainingSeconds / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days}天${hours ? `${hours}小时` : ""}`;
  const wholeHours = Math.floor(totalMinutes / 60);
  if (wholeHours > 0) return `${wholeHours}小时${minutes ? `${minutes}分` : ""}`;
  return `${Math.max(1, totalMinutes)}分`;
}

export function balanceQuotaHasData(snapshot: BalanceQuotaSnapshot): boolean {
  return balanceQuotaVisibleEntries(snapshot).length > 0;
}
