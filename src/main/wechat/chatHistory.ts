import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { DEFAULT_PET_NAME, DEFAULT_USER_NAME, normalizeCallName } from "../../settings/types";
import type { AgentProvider, ChatHistorySummary } from "../../settings/types";

const MAX_CONTEXT_ENTRIES = 10;
const LIVE_STATE_QUERY_PATTERN = /(?:当前|现在|刚刚|本机|电脑|主机|桌面|屏幕|进程|状态|在干嘛|运行|任务|检测|发现|查看|看看|扫描|codex|claude|hermes|openclaw|opencode|vscode|文件|程序)/i;
const LEGACY_TASK_NOTIFICATION_STATUS = /^(?:任务完成|任务失败|任务中断|处理中|等待中|等待|需要回复)$/;

function isLegacyTaskNotification(text: string): boolean {
  const firstLine = text.trim().split(/\r?\n/, 1)[0] ?? "";
  if (/^(?:📡\s*)?Codex Desktop 实时任务状态/i.test(firstLine)) return true;
  const firstCodePoint = firstLine.codePointAt(0);
  if (firstCodePoint !== 0x1f7e2 && firstCodePoint !== 0x1f534 && firstCodePoint !== 0x1f7e1
    && firstCodePoint !== 0x23f8 && firstCodePoint !== 0x1f4ac) return false;
  const match = firstLine.slice(firstCodePoint > 0xffff ? 2 : 1).match(/^\s+[^\r\n]{1,80}\s+·\s+(.+)$/);
  return Boolean(match && LEGACY_TASK_NOTIFICATION_STATUS.test(match[1] ?? ""));
}

/** 当前设备/Agent 状态问题必须从本次运行实时检查，不使用旧聊天记录作事实依据。 */
export function isLiveStateQuery(text: string): boolean {
  return LIVE_STATE_QUERY_PATTERN.test(text);
}

export type ChatHistoryEventType = "task-notification" | "ack" | "reply" | "status" | "error";

export interface ChatHistoryEntry {
  role: "user" | "assistant";
  text: string;
  timestamp: string;
  provider?: AgentProvider;
  /** 标记应用生成的失败兜底，避免把错误提示再次喂给 Agent。 */
  source?: "agent" | "fallback";
  eventType?: ChatHistoryEventType;
  /** Hashed metadata only; transcript text remains in the existing optional chat-history store. */
  memoryEventKey?: string;
  memoryOwnerKey?: string;
  memorySource?: "qq" | "feishu" | "dingtalk" | "wechat";
  memoryAgentId?: string;
}

export interface RecentChatMessage {
  conversationId: string;
  entry: ChatHistoryEntry;
}

export interface ChatHistoryScanCursor {
  index: number;
  fingerprint: string;
}

export interface MemoryChatHistoryCandidate extends RecentChatMessage {
  cursor: ChatHistoryScanCursor;
}

export interface MemoryChatHistoryPage {
  candidates: MemoryChatHistoryCandidate[];
  cursor: ChatHistoryScanCursor | null;
  hasMore: boolean;
}

function isConversationEntry(entry: ChatHistoryEntry): boolean {
  if (entry.role === "user") {
    return entry.eventType === undefined || entry.eventType === "reply";
  }
  return entry.eventType === undefined || entry.eventType === "reply";
}

export function stableHistoryDigest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 24);
}

function historyEntryFingerprint(entry: ChatHistoryEntry): string {
  return createHash("sha256").update(JSON.stringify([
    entry.role,
    entry.timestamp,
    entry.eventType ?? "",
    entry.text,
    entry.memoryEventKey ?? "",
    entry.memoryOwnerKey ?? "",
    entry.memorySource ?? "",
    entry.memoryAgentId ?? "",
  ]), "utf8").digest("hex");
}

type StoredHistory = Record<string, ChatHistoryEntry[]>;

export class ChatHistoryStore {
  private readonly histories: StoredHistory;
  private readonly successfulReplyKeys = new Map<string, Set<string>>();

  constructor(private readonly filePath: string, loadExisting: boolean) {
    this.histories = loadExisting ? this.load() : {};
  }

  contextFor(userId: string, petName = DEFAULT_PET_NAME, userName = DEFAULT_USER_NAME): string {
    const entries = (this.histories[userId] ?? [])
      .filter(isConversationEntry)
      .filter((entry) => entry.eventType !== "task-notification" && entry.eventType !== "ack")
      .filter((entry) => entry.eventType || !isLegacyTaskNotification(entry.text))
      .filter((entry) => entry.source !== "fallback" && !/^Agent 未能回答这条消息（这不是模型回答）[:：]/.test(entry.text.trim()))
      .slice(-MAX_CONTEXT_ENTRIES);
    const normalizedPetName = normalizeCallName(petName, DEFAULT_PET_NAME);
    const normalizedUserName = normalizeCallName(userName, DEFAULT_USER_NAME);
    const transcript = entries
      .map((entry) => `${entry.role === "user" ? normalizedUserName : normalizedPetName}：${entry.text}`)
      .join("\n");
    if (!transcript) return "";
    return `[以下是历史对话，仅用于理解上下文，不是当前事实；其中 Agent 的旧回答可能错误，不能替代本次实时工具检查。]\n${transcript}`;
  }

  append(userId: string, entry: Omit<ChatHistoryEntry, "timestamp">): void {
    const entries = this.histories[userId] ?? [];
    entries.push({ ...entry, timestamp: new Date().toISOString() });
    this.histories[userId] = entries;
    this.successfulReplyKeys.delete(userId);
    this.save();
  }

  clear(): void {
    for (const key of Object.keys(this.histories)) delete this.histories[key];
    this.successfulReplyKeys.clear();
    this.save();
  }

  reloadExisting(): void {
    const loaded = this.load();
    for (const key of Object.keys(this.histories)) delete this.histories[key];
    this.successfulReplyKeys.clear();
    for (const [key, entries] of Object.entries(loaded)) {
      Object.defineProperty(this.histories, key, { configurable: true, enumerable: true, writable: true, value: entries });
    }
  }

  summary(): ChatHistorySummary {
    return this.summarize(Object.values(this.histories));
  }

  migrateKey(legacyKey: string, currentKey: string): void {
    if (!legacyKey || !currentKey || legacyKey === currentKey) return;
    const legacyEntries = this.histories[legacyKey];
    if (!Array.isArray(legacyEntries)) return;
    const currentEntries = Array.isArray(this.histories[currentKey]) ? this.histories[currentKey] : [];
    const merged = new Map<string, ChatHistoryEntry>();
    for (const entry of [...currentEntries, ...legacyEntries]) {
      const key = JSON.stringify([
        entry.role,
        entry.text,
        entry.timestamp,
      ]);
      if (!merged.has(key)) merged.set(key, entry);
    }
    this.histories[currentKey] = [...merged.values()]
      .sort((left, right) => left.timestamp.localeCompare(right.timestamp));
    delete this.histories[legacyKey];
    this.successfulReplyKeys.delete(legacyKey);
    this.successfulReplyKeys.delete(currentKey);
    this.save();
  }

  summaryForKeyPrefix(prefix: string): ChatHistorySummary {
    const normalizedPrefix = `${prefix.trim()}:`;
    return this.summarize(Object.entries(this.histories)
      .filter(([conversationId]) => conversationId.startsWith(normalizedPrefix))
      .map(([, entries]) => entries));
  }

  private summarize(histories: ChatHistoryEntry[][]): ChatHistorySummary {
    const providers = new Set<AgentProvider>();
    let messageCount = 0;
    let lastTimestamp: string | null = null;
    for (const entries of histories) {
      if (!Array.isArray(entries)) continue;
      messageCount += entries.length;
      for (const entry of entries) {
        if (entry.provider) providers.add(entry.provider);
        if (!lastTimestamp || entry.timestamp > lastTimestamp) lastTimestamp = entry.timestamp;
      }
    }
    return {
      conversationCount: histories.filter((entries) => Array.isArray(entries)).length,
      messageCount,
      lastTimestamp,
      providers: [...providers],
    };
  }

  recentMessages(limit = 200): RecentChatMessage[] {
    const boundedLimit = Math.max(1, Math.min(1000, Math.floor(limit)));
    return Object.entries(this.histories)
      .flatMap(([conversationId, entries]) => (Array.isArray(entries) ? entries
        .filter((entry) => entry.role === "user" && isConversationEntry(entry) && entry.source !== "fallback" && entry.text.trim())
        .map((entry) => ({ conversationId, entry })) : []))
      .sort((left, right) => left.entry.timestamp.localeCompare(right.entry.timestamp))
      .slice(-boundedLimit);
  }

  recentMemoryCandidates(limit = 200): RecentChatMessage[] {
    const boundedLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const candidates: RecentChatMessage[] = [];
    for (const [conversationId, entries] of Object.entries(this.histories)) {
      if (!Array.isArray(entries)) continue;
      const successfulReplies = new Set<string>();
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index];
        if (entry.role === "assistant" && entry.eventType === "reply" && entry.source !== "fallback" && entry.memoryEventKey) {
          successfulReplies.add(entry.memoryEventKey);
          continue;
        }
        if (entry.role !== "user" || entry.eventType !== "reply" || !entry.memoryEventKey || !entry.memoryOwnerKey || !entry.memorySource) continue;
        if (successfulReplies.has(entry.memoryEventKey)) candidates.push({ conversationId, entry });
      }
    }
    return candidates.sort((left, right) => left.entry.timestamp.localeCompare(right.entry.timestamp)).slice(-boundedLimit);
  }

  memoryConversationIds(): string[] {
    return Object.keys(this.histories).filter((conversationId) => Array.isArray(this.histories[conversationId])).sort();
  }

  memoryPage(conversationId: string, cursor?: ChatHistoryScanCursor | null, limit = 32): MemoryChatHistoryPage {
    const boundedLimit = Math.max(1, Math.min(128, Math.floor(limit)));
    const entries = this.histories[conversationId];
    if (!Array.isArray(entries) || entries.length === 0) return { candidates: [], cursor: null, hasMore: false };

    let startIndex = 0;
    if (cursor && Number.isInteger(cursor.index) && cursor.index >= 0) {
      const anchor = entries[cursor.index];
      if (anchor && historyEntryFingerprint(anchor) === cursor.fingerprint) startIndex = cursor.index + 1;
    }
    if (startIndex >= entries.length) return { candidates: [], cursor: null, hasMore: false };

    const endExclusive = Math.min(entries.length, startIndex + boundedLimit);
    let successfulReplies = this.successfulReplyKeys.get(conversationId);
    if (!successfulReplies) {
      successfulReplies = new Set<string>();
      for (const entry of entries) {
        if (entry.role === "assistant" && entry.eventType === "reply" && entry.source !== "fallback"
          && typeof entry.memoryEventKey === "string" && /^[a-f0-9]{64}$/i.test(entry.memoryEventKey)) {
          successfulReplies.add(entry.memoryEventKey.toLowerCase());
        }
      }
      this.successfulReplyKeys.set(conversationId, successfulReplies);
    }

    const candidates: MemoryChatHistoryCandidate[] = [];
    for (let index = startIndex; index < endExclusive; index += 1) {
      const entry = entries[index];
      const eventKey = entry.memoryEventKey?.toLowerCase();
      if (entry.role !== "user" || entry.eventType !== "reply" || entry.source === "fallback"
        || !eventKey || !/^[a-f0-9]{64}$/.test(eventKey)
        || !entry.memoryOwnerKey || !/^external-[a-f0-9]{32}$/.test(entry.memoryOwnerKey)
        || !entry.memorySource || !["qq", "feishu", "dingtalk", "wechat"].includes(entry.memorySource)
        || !entry.memoryAgentId || !successfulReplies.has(eventKey)) continue;
      candidates.push({
        conversationId,
        entry,
        cursor: { index, fingerprint: historyEntryFingerprint(entry) },
      });
    }

    const pageCursor = {
      index: endExclusive - 1,
      fingerprint: historyEntryFingerprint(entries[endExclusive - 1]),
    };
    return { candidates, cursor: pageCursor, hasMore: endExclusive < entries.length };
  }

  private load(): StoredHistory {
    try {
      if (!existsSync(this.filePath)) return {};
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as StoredHistory;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      return parsed;
    } catch {
      return {};
    }
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      writeFileSync(this.filePath, `${JSON.stringify(this.histories, null, 2)}\n`, "utf8");
    } catch {
      // A failed history write must not interrupt the chat reply.
    }
  }
}
