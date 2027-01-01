import type { BalanceQuotaProviderSnapshot, BalanceQuotaSnapshot } from "../main/balanceQuota";

export interface BalanceQuotaDockGroup {
  /** All sanitized Bot/Agent labels that share this exact query and model. */
  members: BalanceQuotaProviderSnapshot[];
  /** The provider/model value is shared by every member in a valid group. */
  model: string;
  snapshot: BalanceQuotaSnapshot;
}

/** Return only a concrete model name for the Dock caption; preserve the raw model elsewhere. */
export function balanceQuotaDockModelCaption(model: string | undefined): string {
  const normalized = model?.trim() ?? "";
  return normalized && normalized !== "自动选择" ? normalized : "";
}

/**
 * Group only Renderer-safe fan-out rows carrying the same ephemeral Main identity and
 * exact model label. Rows without either value remain separate so malformed/legacy DTOs
 * cannot merge unrelated account balances.
 */
export function groupBalanceQuotaDockSnapshots(
  providers: readonly BalanceQuotaProviderSnapshot[],
): BalanceQuotaDockGroup[] {
  const groups: BalanceQuotaDockGroup[] = [];
  const grouped = new Map<string, BalanceQuotaDockGroup>();

  for (const provider of providers) {
    const displayGroupId = typeof provider.displayGroupId === "string" ? provider.displayGroupId.trim() : "";
    const model = typeof provider.model === "string" ? provider.model.trim() : "";
    if (!displayGroupId || !model) {
      groups.push({ members: [provider], model, snapshot: provider.snapshot });
      continue;
    }

    const key = JSON.stringify([displayGroupId, model]);
    const existing = grouped.get(key);
    if (existing) {
      existing.members.push(provider);
      continue;
    }

    const group = { members: [provider], model, snapshot: provider.snapshot };
    grouped.set(key, group);
    groups.push(group);
  }

  return groups;
}
