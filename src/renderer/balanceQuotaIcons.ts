export type BalanceQuotaInlineIcon = "calendar" | "chart" | "clock";

/** Static, decorative quota glyphs shared by the dock and Agent settings. */
export function balanceQuotaInlineIcon(name: BalanceQuotaInlineIcon): string {
  if (name === "clock") {
    return '<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><circle cx="8" cy="8" r="5.8" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M8 4.7v3.6l2.4 1.5" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.4"/></svg>';
  }
  if (name === "calendar") {
    return '<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><rect x="2.5" y="3.5" width="11" height="10" rx="2" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M5 2.2v2.6M11 2.2v2.6M3 6.3h10" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.4"/><path d="M5.5 9h.01M8 9h.01M5.5 11.2h.01" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="2"/></svg>';
  }
  return '<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><rect x="2" y="9" width="3" height="5" rx="1" fill="currentColor"/><rect x="6.5" y="6" width="3" height="8" rx="1" fill="currentColor"/><rect x="11" y="3" width="3" height="11" rx="1" fill="currentColor"/></svg>';
}

/** Resolve only generated Bot labels to the existing channel artwork. */
export function balanceQuotaChannelIconUrl(botLabel: string): string {
  const label = botLabel.trim().toLowerCase();
  const icon = /^(?:wechat|微信)/.test(label) ? "wechat"
    : /^qq\b/.test(label) ? "qq"
      : /^(?:feishu|飞书)/.test(label) ? "feishu"
        : /^(?:dingtalk|钉钉)/.test(label) ? "dingtalk"
          : undefined;
  if (!icon) return "";
  return new URL(`../../assets/platform-icons/${icon}.jpg`, import.meta.url).href;
}
