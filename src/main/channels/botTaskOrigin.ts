import type { BotPlatform } from "./types";
import { normalizeAgentBotTaskOrigin, type AgentBotTaskOrigin } from "../pet/perceptionTypes";

export interface BotTaskOriginAccount {
  id: string;
  displayName: string;
}

/** Build a safe display attribution from the exact Bot account and Agent bound to this task. */
export function botTaskOriginForMessage(
  platform: BotPlatform,
  botAccountId: string,
  accounts: readonly BotTaskOriginAccount[],
  controllerAgent: { id: string; displayName: string },
): AgentBotTaskOrigin | undefined {
  const accountLabel = accounts.find((account) => account.id === botAccountId)?.displayName;
  return normalizeAgentBotTaskOrigin({
    platform,
    accountLabel,
    controllerAgentId: controllerAgent.id,
    controllerAgentName: controllerAgent.displayName,
  });
}
