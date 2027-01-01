import { appendFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import type { WeChatEvent } from "./events";

type LogCategory = "connection" | "task" | "error" | "delivery";
export type DeliveryEventType = "reply" | "task-notification" | "ack" | "status" | "media";
export type DeliveryStatus = "delivered" | "failed" | "skipped";
type EventLogEntry = { category: LogCategory; detail: string; status?: string; errorCategory?: string };
export interface DeliveryLogEntry {
  eventType: DeliveryEventType;
  status: DeliveryStatus;
  delivered: boolean;
  accountId?: string;
  target?: string;
  errorCategory?: string;
  detail?: string;
}

function summary(value: string | undefined): string | undefined {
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

export class WeChatEventLog {
  private lastPayload: string | null = null;

  constructor(private readonly filePath: string) {}

  record(event: WeChatEvent): void {
    const entry = this.toEntry(event);
    if (!entry) return;

    try {
      const payload = JSON.stringify(entry);
      if (payload === this.lastPayload) return;
      mkdirSync(dirname(this.filePath), { recursive: true });
      appendFileSync(this.filePath, `${JSON.stringify({ timestamp: new Date().toISOString(), ...entry })}\n`, "utf8");
      this.lastPayload = payload;
    } catch {
      // Logging must never interrupt message polling or Agent replies.
    }
  }

  recordDelivery(entry: DeliveryLogEntry): void {
    const safeEntry: EventLogEntry & Record<string, unknown> = {
      category: "delivery",
      eventType: entry.eventType,
      status: entry.status,
      delivered: entry.delivered,
      ...(summary(entry.accountId) ? { account: summary(entry.accountId) } : {}),
      ...(summary(entry.target) ? { target: summary(entry.target) } : {}),
      ...(entry.errorCategory ? { errorCategory: safeDetail(entry.errorCategory) } : {}),
      detail: safeDetail(entry.detail),
    };
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      appendFileSync(this.filePath, `${JSON.stringify({ timestamp: new Date().toISOString(), ...safeEntry })}\n`, "utf8");
    } catch {
      // Logging must never interrupt message polling or Agent replies.
    }
  }

  private toEntry(event: WeChatEvent): EventLogEntry | null {
    if (event.type === "connection") {
      return { category: "connection", detail: event.detail, status: event.connected ? "connected" : "disconnected" };
    }
    if (event.type === "agent-status") {
      return { category: "task", detail: event.detail, status: event.status };
    }
    if (event.type === "error") {
      return { category: "error", detail: event.message, errorCategory: event.category };
    }
    return null;
  }
}
