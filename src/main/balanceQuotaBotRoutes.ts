export type BalanceQuotaBotPlatform = "wechat" | "qq" | "feishu" | "dingtalk";

export interface BalanceQuotaBotRouteSettings {
  wechatEnabled: boolean;
  activeWeChatAccountId: string;
  wechatAccounts: Array<{ id: string }>;
  qqAccounts: Array<{ id: string; enabled: boolean }>;
  feishuAccounts: Array<{ id: string; enabled: boolean }>;
  dingtalkAccounts: Array<{ id: string; enabled: boolean }>;
}

/** Account ids stay main-process-only; labels are generated and contain no saved account fields. */
export interface BalanceQuotaBotRoute {
  platform: BalanceQuotaBotPlatform;
  accountId: string;
  label: string;
}

export interface BoundBalanceQuotaBotRoute extends BalanceQuotaBotRoute {
  agentId: string;
}

export function resolveBalanceQuotaBotRoutes(settings: BalanceQuotaBotRouteSettings): BalanceQuotaBotRoute[] {
  const routes: BalanceQuotaBotRoute[] = [];
  const add = (platform: BalanceQuotaBotPlatform, accountId: string): void => {
    if (!accountId.trim()) return;
    const ordinal = routes.filter((route) => route.platform === platform).length + 1;
    const name = platform === "wechat" ? "WeChat" : platform === "qq" ? "QQ" : platform === "feishu" ? "Feishu" : "DingTalk";
    routes.push({ platform, accountId, label: `${name} Bot ${ordinal}` });
  };

  if (settings.wechatEnabled) {
    const active = settings.wechatAccounts.find((account) => account.id === settings.activeWeChatAccountId)
      ?? settings.wechatAccounts[0];
    if (active) add("wechat", active.id);
  }
  for (const [platform, accounts] of [
    ["qq", settings.qqAccounts],
    ["feishu", settings.feishuAccounts],
    ["dingtalk", settings.dingtalkAccounts],
  ] as const) {
    for (const account of accounts) if (account.enabled) add(platform, account.id);
  }
  return routes;
}

/** The supplied callback must be the channel's existing account-binding resolver. */
export function resolveBoundBalanceQuotaBotRoutes(
  settings: BalanceQuotaBotRouteSettings,
  boundAgentIdForBot: (platform: BalanceQuotaBotPlatform, accountId: string) => string,
): BoundBalanceQuotaBotRoute[] {
  return resolveBalanceQuotaBotRoutes(settings).flatMap((route) => {
    const agentId = boundAgentIdForBot(route.platform, route.accountId).trim();
    return agentId ? [{ ...route, agentId }] : [];
  });
}
