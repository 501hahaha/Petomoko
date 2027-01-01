import type { PetState } from "../../pet/PetStateMachine";

export type BotPlatform = "wechat" | "qq" | "feishu" | "dingtalk";

/** Renderer-safe attribution captured from a Bot message and its bound controller Agent. */
export interface BotTaskOrigin {
  platform: BotPlatform;
  accountLabel?: string;
  controllerAgentId: string;
  controllerAgentName: string;
}

export type ChannelConnectionState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "paused"
  | "reconnecting"
  | "failed"
  | "logged-out";

export interface ChannelStatus {
  channelId: string;
  platform: BotPlatform;
  accountId?: string;
  state: ChannelConnectionState;
  connected: boolean;
  detail: string;
  lastError: string;
  retryCount: number;
  nextRetryAt: number | null;
}

export interface NormalizedInboundMessage {
  id: string;
  channelId: string;
  platform: BotPlatform;
  accountId?: string;
  conversationId: string;
  senderId: string;
  senderName?: string;
  conversationType: "direct" | "group";
  text: string;
  /** Bounded, sanitized QQ quoted-message text; never the raw platform quote. */
  quotedText?: string;
  timestamp: number;
  action?: PetState;
  /** Platform-specific conversation context used by WeChat's sendmessage API. */
  contextToken?: string;
}

export interface OutboundMessage {
  conversationId?: string;
  conversationType?: "direct" | "group" | "channel";
  text: string;
  replyToMessageId?: string;
  /** Platform-specific conversation context used by WeChat's sendmessage API. */
  contextToken?: string;
  /** Internal WeChat account binding; ignored by other channel adapters. */
  expectedAccountId?: string;
  /** Keep background notices out of the normal conversational reply event. */
  eventType?: "reply" | "ack" | "status" | "task-notification";
}

export interface OutboundMediaMessage {
  conversationId?: string;
  conversationType?: "direct" | "group" | "channel";
  media: {
    kind: "image" | "file";
    source: string;
    caption?: string;
    fileName?: string;
  };
  replyToMessageId?: string;
  /** Platform-specific conversation context used by WeChat's sendmessage API. */
  contextToken?: string;
}

export type ChannelSendErrorCategory = "connection" | "target" | "delivery" | "agent";

export interface ChannelSendResult {
  ok: boolean;
  detail: string;
  /** False means retrying will not change the outcome (for example, unsupported media). */
  retryable?: boolean;
  /** Stable failure category for diagnostics; absence means a successful send. */
  errorCategory?: ChannelSendErrorCategory;
  /** Number of adapter attempts made by BotChannelManager. */
  attempts?: number;
}

export interface ChannelActionResult {
  ok: boolean;
  detail: string;
}

export type ChannelAgentStatus =
  | "starting"
  | "thinking"
  | "tool"
  | "command"
  | "network"
  | "waiting"
  | "response-ready"
  | "sending"
  | "completed"
  | "failed";

export type BotChannelEvent =
  | { type: "status"; status: ChannelStatus }
  | { type: "message"; message: NormalizedInboundMessage }
  | {
      type: "agent-status";
      channelId: string;
      platform: BotPlatform;
      conversationId: string;
      messageId?: string;
      status: ChannelAgentStatus;
      detail: string;
      /** Present only for a task started from an inbound Bot message. */
      botOrigin?: BotTaskOrigin;
    }
  | {
      type: "reply";
      channelId: string;
      platform: BotPlatform;
      conversationId: string;
      messageId?: string;
      text: string;
      delivered: boolean;
      /** Immediate acknowledgement is not a normal Agent reply. */
      eventType?: "reply" | "ack" | "status";
    }
  | {
      /** A background Agent task notice, not a conversational reply. */
      type: "task-notification";
      channelId: string;
      platform: BotPlatform;
      conversationId: string;
      messageId?: string;
      text: string;
      delivered: boolean;
    }
  | {
      type: "error";
      channelId: string;
      platform: BotPlatform;
      message: string;
      messageId?: string;
      category?: "connection" | "delivery" | "agent" | "target";
    };

export type ChannelEventListener = (event: BotChannelEvent) => void;

export interface BotChannelAdapter {
  readonly channelId: string;
  readonly platform: BotPlatform;
  start(): Promise<void>;
  stop(): Promise<void>;
  reconnect(): Promise<ChannelActionResult>;
  getStatus(): ChannelStatus;
  send(message: OutboundMessage): Promise<boolean>;
  /** Optional structured send contract. Boolean send remains the compatibility path. */
  sendDetailed?(message: OutboundMessage): Promise<ChannelSendResult>;
  sendMedia(message: OutboundMediaMessage): Promise<ChannelSendResult>;
  shouldRetrySend?(): boolean;
  subscribe(listener: ChannelEventListener): () => void;
}
