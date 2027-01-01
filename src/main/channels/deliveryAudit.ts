import { appendFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import type { BotPlatform, ChannelSendErrorCategory } from "./types";

export type DeliveryAuditEventType = "reply" | "ack" | "status" | "task-notification" | "media";
export type DeliveryAuditStatus = "delivered" | "failed" | "skipped";

export interface DeliveryAuditEntry {
  platform: BotPlatform;
  eventType: DeliveryAuditEventType;
  status: DeliveryAuditStatus;
  delivered: boolean;
  accountId?: string;
  conversationId?: string;
  messageId?: string;
  attempts?: number;
  errorCategory?: ChannelSendErrorCategory;
  detail?: string;
}

function digest(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized ? createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 24) : undefined;
}

function safeDetail(value: string | undefined): string {
  return (value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/(?:token|cookie|authorization|context[_ -]?token|session[_ -]?token)\s*[=:]\s*[^\s,;]+/gi, "$1=[redacted]")
    .replace(/(?:account|user|conversation|session|message|msg|client|request|task)[_ -]?id\s*[=:]\s*[^\s,;]+/gi, "$1-id=[redacted]")
    .replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, "[id]")
    .replace(/[A-Za-z]:\\[^\r\n ]+|\\\\[^\r\n ]+|\/(?:[^\r\n ]+\/)+[^\r\n ]*/g, "[path]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

/** Best-effort delivery evidence; logging must never interrupt a channel send. */
export class ChannelDeliveryAudit {
  constructor(private readonly filePath: string) {}

  record(entry: DeliveryAuditEntry): void {
    const safeEntry = {
      category: "delivery",
      platform: entry.platform,
      eventType: entry.eventType,
      status: entry.status,
      delivered: entry.delivered,
      ...(digest(entry.accountId) ? { account: digest(entry.accountId) } : {}),
      ...(digest(entry.conversationId) ? { target: digest(entry.conversationId) } : {}),
      ...(digest(entry.messageId) ? { message: digest(entry.messageId) } : {}),
      ...(entry.attempts !== undefined ? { attempts: entry.attempts } : {}),
      ...(entry.errorCategory ? { errorCategory: entry.errorCategory } : {}),
      detail: safeDetail(entry.detail),
    };
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      appendFileSync(this.filePath, `${JSON.stringify({ timestamp: new Date().toISOString(), ...safeEntry })}\n`, "utf8");
    } catch {
      // Diagnostics must never interrupt message routing.
    }
  }
}
