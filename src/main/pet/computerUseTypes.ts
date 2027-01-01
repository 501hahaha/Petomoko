import type { BotPlatform } from "../channels/types";
import type { CodexDynamicToolCall, CodexDynamicToolResponse } from "../wechat/codexAppServer";

export interface ComputerUseOrigin {
  platform: Extract<BotPlatform, "wechat" | "qq" | "feishu">;
  accountId: string;
  channelId: string;
  conversationId: string;
  conversationType: "direct" | "group";
  senderId: string;
  agentId: string;
  sessionGeneration?: number;
}

export interface ComputerUseTurnContext {
  origin: ComputerUseOrigin;
  sendPrompt: (text: string) => Promise<boolean>;
}

export type ComputerUseToolHandler = (
  call: CodexDynamicToolCall,
  conversationId: string,
  turnContext?: unknown,
) => Promise<CodexDynamicToolResponse>;
