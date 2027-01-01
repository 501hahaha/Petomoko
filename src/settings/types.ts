import type { AgentApprovalMode, AgentCapabilityPolicy, AgentConfig } from "../agents/types";
import type { PetState } from "../pet/PetStateMachine";

export type AgentProvider = "claude" | "codex" | "hermes" | "custom";
export type CodexSandboxMode = "read-only" | "workspace-write" | "danger-full-access";
export type AgentPermissionPolicy = "chat-only" | "allow-tools";
export type PetTheme = "minimal" | "soft" | "night";
export type PetVisualMode = "legacy" | "character3d";
export type Character3DQuality = "power-saving" | "balanced" | "high";
export type Character3DRotationY = 0 | 90 | 180 | 270;
export type Character3DStatus =
  | "unconfigured"
  | "configured"
  | "loading"
  | "loaded"
  | "missing"
  | "manifest-error"
  | "load-error"
  | "renderer-error";
export type PetStyleSource = "builtin" | "public" | "imported" | "cloud";

export function isPresetPetStyleSource(source: unknown): source is "builtin" | "public" {
  return source === "builtin" || source === "public";
}

export function isProtectedPetStyle(id: string): boolean {
  return /^style-protected-[a-f0-9]{64}$/.test(id);
}
export type TaskNotificationPlatform = "qq" | "wechat" | "feishu" | "dingtalk";
export type TaskNotificationMode = "detail" | "timed" | "completion" | "plan";
export type PetStatusLightMotion = "static" | "orbit" | "square" | "wingman";
export const DEFAULT_TASK_NOTIFICATION_PLATFORM: TaskNotificationPlatform = "qq";
export const DEFAULT_TASK_NOTIFICATION_MODE: TaskNotificationMode = "completion";
export const DEFAULT_PET_STATUS_LIGHT_MOTION: PetStatusLightMotion = "static";
export const DEFAULT_PET_VISUAL_MODE: PetVisualMode = "legacy";
export const DEFAULT_CHARACTER_3D_SETTINGS: Character3DSettings = {
  schemaVersion: 1,
  assetId: "",
  scale: 1,
  offsetX: 0,
  offsetY: 0,
  rotationY: 0,
  quality: "balanced",
};

export interface Character3DSettings {
  schemaVersion: 1;
  assetId: string;
  scale: number;
  offsetX: number;
  offsetY: number;
  rotationY: Character3DRotationY;
  quality: Character3DQuality;
}

export interface Character3DAssetInfo {
  assetId: string;
  name: string;
  fileName: string;
  status: Character3DStatus;
  detail: string;
}

export interface Character3DStatusSnapshot extends Character3DAssetInfo {}

export interface Character3DResolveResult extends Character3DStatusSnapshot {
  ok: boolean;
  assetUrl?: string;
  manifest?: Record<string, unknown>;
}

export interface Character3DActionResult {
  ok: boolean;
  canceled?: boolean;
  detail: string;
  asset?: Character3DAssetInfo;
  settings?: PetSettings;
}

export interface Character3DRuntimeStatusReport {
  assetId: string;
  status: Character3DStatus;
  detail?: string;
}

function clampCharacter3D(value: unknown, min: number, max: number, fallback: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback;
}

export function defaultCharacter3DSettings(): Character3DSettings {
  return { ...DEFAULT_CHARACTER_3D_SETTINGS };
}

export function normalizeCharacter3DSettings(value: unknown): Character3DSettings {
  const defaults = defaultCharacter3DSettings();
  if (!value || typeof value !== "object" || Array.isArray(value)) return defaults;
  const raw = value as Record<string, unknown>;
  const rotationY = raw.rotationY === 90 || raw.rotationY === 180 || raw.rotationY === 270 ? raw.rotationY : 0;
  const quality = raw.quality === "power-saving" || raw.quality === "high" ? raw.quality : defaults.quality;
  const assetId = typeof raw.assetId === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/.test(raw.assetId.trim())
    ? raw.assetId.trim()
    : defaults.assetId;
  return {
    schemaVersion: 1,
    assetId,
    scale: Math.round(clampCharacter3D(raw.scale, 0.5, 2, defaults.scale) * 100) / 100,
    offsetX: Math.round(clampCharacter3D(raw.offsetX, -1, 1, defaults.offsetX) * 100) / 100,
    offsetY: Math.round(clampCharacter3D(raw.offsetY, -1, 1, defaults.offsetY) * 100) / 100,
    rotationY: rotationY as Character3DRotationY,
    quality: quality as Character3DQuality,
  };
}

export function normalizePetVisualMode(value: unknown): PetVisualMode {
  return value === "character3d" ? "character3d" : DEFAULT_PET_VISUAL_MODE;
}

export type ZeroTokenMode = "chat-only" | "webpage-reverse";

export interface ZeroTokenSettings {
  enabled: boolean;
  /** Selects plain Zero Token chat or a best-effort local Agent webpage operation attempt. */
  mode: ZeroTokenMode;
  /** Web site used for the embedded login Session. */
  provider: "chatgpt-web" | "claude-web" | "gemini-web";
  baseUrl: string;
  /** Absolute path to a ZeroToken executable, Node script, Python script, or its containing directory. */
  runtimePath: string;
  /** Empty means resolve the first model advertised by WebModel. */
  model: string;
  timeout: number;
  autoStart: boolean;
}

export const DEFAULT_ZERO_TOKEN_SETTINGS: ZeroTokenSettings = {
  enabled: false,
  mode: "chat-only",
  provider: "chatgpt-web",
  baseUrl: "http://127.0.0.1:3456/v1",
  runtimePath: "",
  model: "",
  timeout: 120_000,
  autoStart: true,
};

export function defaultZeroTokenSettings(): ZeroTokenSettings {
  return { ...DEFAULT_ZERO_TOKEN_SETTINGS };
}

export function normalizeZeroTokenSettings(value: unknown): ZeroTokenSettings {
  const defaults = defaultZeroTokenSettings();
  if (!value || typeof value !== "object" || Array.isArray(value)) return defaults;
  const raw = value as Record<string, unknown>;
  const baseUrl = typeof raw.baseUrl === "string" && raw.baseUrl.trim()
    ? raw.baseUrl.trim().replace(/\/+$/, "")
    : defaults.baseUrl;
  const runtimePath = typeof raw.runtimePath === "string" ? raw.runtimePath.trim().slice(0, 500) : defaults.runtimePath;
  const provider = raw.provider === "claude-web" || raw.provider === "gemini-web" || raw.provider === "chatgpt-web"
    ? raw.provider
    : defaults.provider;
  const model = typeof raw.model === "string" ? raw.model.trim().slice(0, 180) : defaults.model;
  const timeoutValue = typeof raw.timeout === "number" ? raw.timeout : Number(raw.timeout);
  const timeout = Number.isFinite(timeoutValue)
    ? Math.max(5_000, Math.min(300_000, Math.round(timeoutValue / 1_000) * 1_000))
    : defaults.timeout;
  return {
    enabled: raw.enabled === true,
    mode: raw.mode === "webpage-reverse" ? "webpage-reverse" : "chat-only",
    provider,
    baseUrl,
    runtimePath,
    model,
    timeout,
    autoStart: typeof raw.autoStart === "boolean" ? raw.autoStart : defaults.autoStart,
  };
}

export function normalizeTaskNotificationPlatform(value: unknown): TaskNotificationPlatform {
  return value === "wechat" || value === "feishu" || value === "dingtalk" ? value : DEFAULT_TASK_NOTIFICATION_PLATFORM;
}

export function normalizeTaskNotificationMode(value: unknown): TaskNotificationMode {
  return value === "detail" || value === "timed" || value === "plan" ? value : DEFAULT_TASK_NOTIFICATION_MODE;
}

export function normalizePetStatusLightMotion(value: unknown): PetStatusLightMotion {
  return value === "orbit" || value === "square" || value === "wingman" ? value : DEFAULT_PET_STATUS_LIGHT_MOTION;
}

export const DEFAULT_PET_NAME = "企鹅";
export const DEFAULT_USER_NAME = "主人";
export const MAX_CALL_NAME_LENGTH = 24;

export function normalizeCallName(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const normalized = value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return normalized ? Array.from(normalized).slice(0, MAX_CALL_NAME_LENGTH).join("") : fallback;
}

export interface PetPerceptionSettings {
  enabled: boolean;
  agentRuntime: boolean;
  taskActivity: boolean;
  /** Include tasks started by Bot conversations in desktop-pet task supervision. */
  superviseBotAgents: boolean;
  taskCompletionNotice: boolean;
  statusLightMotion: PetStatusLightMotion;
  longTaskReplyEnabled: boolean;
  longTaskReplyIntervalSeconds: number;
  longTaskReplyTemplate: string;
  botActivity: boolean;
  actionFeedback: boolean;
  bubbleFeedback: boolean;
}

export const DEFAULT_LONG_TASK_REPLY_INTERVAL_SECONDS = 30;
export const DEFAULT_LONG_TASK_REPLY_TEMPLATE = "⏳ {agent} 进度简报 · 已用时 {elapsed} · 阶段 {phase}：{status} · 最新状态：{detail}";
const LEGACY_LONG_TASK_REPLY_TEMPLATES = new Set([
  "Agent 还在处理这条消息，我会继续盯着，稍等一下～",
  "⏳ Agent 还在处理 · 已用时 {elapsed} 秒 · 阶段 {phase}（{status}）",
]);

function normalizeLongTaskReplyInterval(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_LONG_TASK_REPLY_INTERVAL_SECONDS;
  return Math.max(15, Math.min(300, Math.round(parsed / 5) * 5));
}

function normalizeLongTaskReplyTemplate(value: unknown): string {
  if (typeof value !== "string") return DEFAULT_LONG_TASK_REPLY_TEMPLATE;
  const normalized = value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized || LEGACY_LONG_TASK_REPLY_TEMPLATES.has(normalized)) return DEFAULT_LONG_TASK_REPLY_TEMPLATE;
  return Array.from(normalized).slice(0, 160).join("");
}

export function defaultPetPerceptionSettings(): PetPerceptionSettings {
  return {
    enabled: false,
    agentRuntime: false,
    taskActivity: true,
    superviseBotAgents: true,
    taskCompletionNotice: true,
    statusLightMotion: DEFAULT_PET_STATUS_LIGHT_MOTION,
    longTaskReplyEnabled: true,
    longTaskReplyIntervalSeconds: DEFAULT_LONG_TASK_REPLY_INTERVAL_SECONDS,
    longTaskReplyTemplate: DEFAULT_LONG_TASK_REPLY_TEMPLATE,
    botActivity: true,
    actionFeedback: true,
    bubbleFeedback: true,
  };
}

export function normalizePetPerceptionSettings(value: unknown): PetPerceptionSettings {
  const defaults = defaultPetPerceptionSettings();
  if (!value || typeof value !== "object" || Array.isArray(value)) return defaults;
  const raw = value as Record<string, unknown>;
  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : defaults.enabled,
    agentRuntime: typeof raw.agentRuntime === "boolean" ? raw.agentRuntime : defaults.agentRuntime,
    taskActivity: typeof raw.taskActivity === "boolean" ? raw.taskActivity : defaults.taskActivity,
    superviseBotAgents: typeof raw.superviseBotAgents === "boolean" ? raw.superviseBotAgents : defaults.superviseBotAgents,
    taskCompletionNotice: true,
    statusLightMotion: normalizePetStatusLightMotion(raw.statusLightMotion),
    longTaskReplyEnabled: typeof raw.longTaskReplyEnabled === "boolean" ? raw.longTaskReplyEnabled : defaults.longTaskReplyEnabled,
    longTaskReplyIntervalSeconds: normalizeLongTaskReplyInterval(raw.longTaskReplyIntervalSeconds),
    longTaskReplyTemplate: normalizeLongTaskReplyTemplate(raw.longTaskReplyTemplate),
    botActivity: typeof raw.botActivity === "boolean" ? raw.botActivity : defaults.botActivity,
    actionFeedback: typeof raw.actionFeedback === "boolean" ? raw.actionFeedback : defaults.actionFeedback,
    bubbleFeedback: typeof raw.bubbleFeedback === "boolean" ? raw.bubbleFeedback : defaults.bubbleFeedback,
  };
}

export interface PetStyleCustomState {
  id: string;
  name: string;
  fileName: string;
  createdAt?: string;
  builtin?: true;
}

export const MAX_PET_STYLE_STATE_COUNT = 50;

/** Seven built-in states followed by the 43 common custom-state name presets. */
export const PET_STYLE_STATE_PRESETS: ReadonlyArray<{ id: string; name: string }> = [
  { id: "idle", name: "待机" },
  { id: "walk", name: "行走" },
  { id: "happy", name: "开心" },
  { id: "shy", name: "害羞" },
  { id: "sleep", name: "睡觉" },
  { id: "eat", name: "吃东西" },
  { id: "angry", name: "生气" },
  { id: "curious", name: "好奇" },
  { id: "thinking", name: "思考" },
  { id: "listening", name: "倾听" },
  { id: "talking", name: "说话" },
  { id: "waving", name: "挥手" },
  { id: "dancing", name: "跳舞" },
  { id: "jumping", name: "跳跃" },
  { id: "sitting", name: "坐下" },
  { id: "stretching", name: "伸懒腰" },
  { id: "yawning", name: "打哈欠" },
  { id: "surprised", name: "惊讶" },
  { id: "sad", name: "难过" },
  { id: "crying", name: "哭泣" },
  { id: "scared", name: "害怕" },
  { id: "confused", name: "困惑" },
  { id: "excited", name: "兴奋" },
  { id: "tired", name: "疲倦" },
  { id: "working", name: "工作" },
  { id: "reading", name: "阅读" },
  { id: "writing", name: "写字" },
  { id: "drinking", name: "喝水" },
  { id: "celebrating", name: "庆祝" },
  { id: "cheering", name: "欢呼" },
  { id: "clapping", name: "鼓掌" },
  { id: "laughing", name: "大笑" },
  { id: "love", name: "比心" },
  { id: "embarrassed", name: "尴尬" },
  { id: "greeting", name: "打招呼" },
  { id: "farewell", name: "告别" },
  { id: "looking-around", name: "东张西望" },
  { id: "sneezing", name: "打喷嚏" },
  { id: "coughing", name: "咳嗽" },
  { id: "shivering", name: "发抖" },
  { id: "sweating", name: "流汗" },
  { id: "panicking", name: "慌张" },
  { id: "proud", name: "得意" },
  { id: "apologizing", name: "道歉" },
  { id: "comforting", name: "安慰" },
  { id: "playing", name: "玩耍" },
  { id: "peeking", name: "偷看" },
  { id: "sleepy", name: "困倦" },
  { id: "relaxing", name: "放松" },
  { id: "praying", name: "祈祷" },
];

export interface PetStyle {
  id: string;
  name: string;
  source: PetStyleSource;
  createdAt?: string;
  configuredStates?: PetState[];
  customStates?: PetStyleCustomState[];
  videoLayout?: "wide" | "expanded";
}

export interface PetStyleRuntimeState {
  id: string;
  name: string;
  description: string;
  fallbackState: PetState;
}

export interface PetStyleAssetUrls {
  assets: Record<string, string>;
  cycleStates: PetStyleRuntimeState[];
  videoLayout?: "wide" | "expanded";
  protectedStyleId?: string;
  protectedRevision?: string;
}

export interface ProtectedPetPlaybackInfo {
  id: string;
  width: number;
  height: number;
  sourceWidth: number;
  sourceHeight: number;
  durationMs: number;
}

export interface ProtectedPetFrame {
  time: number;
  rgba: Uint8ClampedArray;
}

export interface WeChatAccount {
  id: string;
  displayName: string;
  tokenFile: string;
  /** The only Agent allowed to handle this bot account. */
  agentId: string;
  /** External host-agent task notices only; pet-controller replies are separate. */
  taskNotificationEnabled: boolean;
  taskNotificationMode: TaskNotificationMode;
}

export interface QQAccount {
  id: string;
  displayName: string;
  appId: string;
  enabled: boolean;
  /** The only Agent allowed to handle this bot account. */
  agentId: string;
  /** External host-agent task notices only; pet-controller replies are separate. */
  taskNotificationEnabled: boolean;
  taskNotificationMode: TaskNotificationMode;
}

export interface FeishuAccount {
  id: string;
  displayName: string;
  appId: string;
  enabled: boolean;
  /** The only Agent allowed to handle this bot account. */
  agentId: string;
  /** External host-agent task notices only; pet-controller replies are separate. */
  taskNotificationEnabled: boolean;
  taskNotificationMode: TaskNotificationMode;
}

export interface DingTalkAccount {
  id: string;
  displayName: string;
  clientId: string;
  enabled: boolean;
  /** The only Agent allowed to handle this bot account. */
  agentId: string;
  /** External host-agent task notices only; pet-controller replies are separate. */
  taskNotificationEnabled: boolean;
  taskNotificationMode: TaskNotificationMode;
}

export interface PetSettings {
  theme: PetTheme;
  petVisualMode: PetVisualMode;
  character3d: Character3DSettings;
  petStyles: PetStyle[];
  activePetStyleId: string;
  launchAtStartup: boolean;
  petPerception: PetPerceptionSettings;
  taskNotificationPlatform: TaskNotificationPlatform;
  taskNotificationMode: TaskNotificationMode;
  petName: string;
  userName: string;
  alwaysOnTop: boolean;
  showWeChatBubbles: boolean;
  showThinkingBubbles: boolean;
  /** Quiet final-reply behavior for ordinary QQ and WeChat conversations. */
  realtimeChatEnabled: boolean;
  showBalanceQuota: boolean;
  /**
   * Minutes between automatic usage/balance queries. `0` follows the Provider's own
   * `autoQueryIntervalMinutes` from CC Switch, which is the historical behaviour and the only
   * source that existed before this setting; any positive value overrides it. Kept as a number
   * rather than an enum so a future custom interval needs no schema change.
   */
  balanceQuotaAutoQueryMinutes: number;
  agentProvider: AgentProvider;
  activeAgentId: string;
  agentConfigs: AgentConfig[];
  agentCapabilityPolicy: AgentCapabilityPolicy;
  agentApprovalMode: AgentApprovalMode;
  agentFallbackIds: string[];
  ccSwitchSyncEnabled: boolean;
  zeroToken: ZeroTokenSettings;
  wechatTokenFile: string;
  wechatEnabled: boolean;
  /** Empty uses the sole display or a fresh uniquely mapped Agent window on an extended desktop. */
  screenCaptureDisplayId: string;
  wechatAccounts: WeChatAccount[];
  activeWeChatAccountId: string;
  qqAccounts: QQAccount[];
  activeQQAccountId: string;
  feishuAccounts: FeishuAccount[];
  activeFeishuAccountId: string;
  dingtalkAccounts: DingTalkAccount[];
  activeDingTalkAccountId: string;
  wechatAllowedUserIds: string[];
  agentFullAccess: boolean;
  agentPermissionPolicy: AgentPermissionPolicy;
  saveChatHistory: boolean;
  autoMemory: boolean;
  codexSandboxMode: CodexSandboxMode;
}

export type PetSettingsUpdate = Partial<PetSettings>;

export type MemoryBackfillState = "idle" | "running" | "retrying" | "completed" | "paused" | "disabled" | "interrupted" | "unavailable";

/** Sanitized counters and timestamps for the Settings memory activity panel. */
export interface MemoryAutomationStatus {
  enabled: boolean;
  historyEnabled: boolean;
  backfillState: MemoryBackfillState;
  backfillScanned: number;
  backfillSkipped: number;
  backfillFailed: number;
  backfillConversationsCompleted: number;
  backfillConversationsTotal: number;
  recentProcessedMessages: number;
  recentQueuedMessages: number;
  recentProcessingMessages: number;
  recentFailedMessages: number;
  recentCandidateCount: number;
  lastProcessedAt: string | null;
  approvedMemoryCount: number;
  lastMemoryUpdatedAt: string | null;
}

export interface ChatHistorySummary {
  conversationCount: number;
  messageCount: number;
  lastTimestamp: string | null;
  providers: AgentProvider[];
}

export interface LocalDataSummary {
  managedDataFileCount: number;
  settingsFilePresent: boolean;
  history: {
    channel: ChatHistorySummary;
    wechat: ChatHistorySummary;
    byPlatform: {
      wechat: ChatHistorySummary;
      qq: ChatHistorySummary;
      feishu: ChatHistorySummary;
      dingtalk: ChatHistorySummary;
    };
    channelFilePresent: boolean;
    wechatFilePresent: boolean;
  };
  credentials: {
    wechatFilePresent: boolean;
    qqFilePresent: boolean;
    feishuFilePresent: boolean;
    dingtalkFilePresent: boolean;
    systemEncryptionAvailable: boolean;
  };
  eventLogs: {
    wechatFilePresent: boolean;
  };
  configuredBotAccountCounts: {
    wechat: number;
    qq: number;
    dingtalk: number;
    feishu: number;
  };
  externalFiles: {
    configuredWeChatSessionCount: number;
  };
  memory?: {
    approved: number;
    pending: number;
    rejected: number;
    archived: number;
    databaseFilePresent: boolean;
    markdownFileCount: number;
  };
}

export interface LocalDataActionResult {
  ok: boolean;
  canceled?: boolean;
  detail: string;
  summary?: LocalDataSummary;
}

/** Renderer-facing store facts and approved preview references; private bindings stay in Main. */
export interface PetStoreCatalogItem {
  itemId: string;
  name: string;
  version: string;
  priceMinor: number;
  /** ISO 4217. The plan currently prices in CNY only; main rejects what it cannot render. */
  currency: string;
  availability: "available" | "unavailable";
  releaseStatus: "coming-soon" | "released";
  preview?:
    | { kind: "approved-preview"; url: string; expiresAt: string }
    | { kind: "local-managed"; url: string }
    | { kind: "approved-inline"; dataUrl: string };
}

export interface PetStoreCatalogSnapshot {
  status: "not-configured" | "ready";
  serviceStatus?: "not-configured" | "ready" | "unavailable" | "authentication-required" | "invalid-configuration";
  items: PetStoreCatalogItem[];
}

export type PetStoreOrderStatus = "pending-payment" | "paid" | "payment-failed" | "closed" | "refund-pending" | "refund-review" | "access-revoked" | "refunded";

export interface PetStoreOrderSummary {
  orderId: string;
  itemId: string;
  status: PetStoreOrderStatus;
  amountMinor: number;
  currency: string;
  createdAt: string;
  expiresAt: string;
  buyerConfirmed?: boolean;
}

export interface PetStoreOrdersSnapshot {
  status: "not-configured" | "ready";
  serviceStatus?: "not-configured" | "ready" | "unavailable" | "authentication-required" | "invalid-configuration";
  orders: PetStoreOrderSummary[];
  hiddenRecentOrderIds?: string[];
}

export type PetStoreRecentOrderRemovalResult =
  | { ok: true; hiddenOrderIds: string[] }
  | { ok: false; detail: string };

export type PetStorePaymentPresentationResult =
  | { ok: true; paymentQrDataUrl: string; paymentExpiresAt: string; paymentMode: "wechat-native" | "wechat-mini-program" }
  | { ok: false; status: "order-updated"; detail: string; order: PetStoreOrderSummary }
  | { ok: false; status: "not-configured" | "invalid-configuration" | "invalid-input" | "authentication-required" | "session-expired" | "payment-presentation-unavailable" | "network-error" | "server-error"; detail: string };

export interface PetStoreClientSnapshot {
  configured: boolean;
  authenticated: boolean;
  privatePilot?: boolean;
  accountName?: string;
  sessionExpiresAt?: string;
  status: "ready" | "not-configured" | "invalid-configuration" | "authentication-required" | "session-expired" | "encryption-unavailable";
}

export type PetStoreAuthActionResult =
  | { ok: true; detail: string; accountName?: string; expiresAt?: string }
  | { ok: false; status: "not-configured" | "invalid-configuration" | "invalid-input" | "account-name-unavailable" | "registration-unavailable" | "credentials-invalid" | "rate-limited" | "encryption-unavailable" | "session-expired" | "network-error" | "server-error"; detail: string };

/** Desktop WeChat sign-in: the QR the desktop shows and the poll that ends it. */
export type PetStoreWechatLoginStartResult =
  | { ok: true; ticket: string; qrDataUrl: string; expiresAt: string }
  | { ok: false; status: "not-configured" | "invalid-configuration" | "rate-limited" | "encryption-unavailable" | "payment-not-configured" | "network-error" | "server-error"; detail: string };

export type PetStoreWechatLoginStatusResult =
  | { ok: true; status: "pending"; detail: string }
  | { ok: true; status: "confirmed"; detail: string; accountName?: string; expiresAt?: string }
  | { ok: false; status: "not-configured" | "invalid-configuration" | "invalid-input" | "encryption-unavailable" | "session-expired" | "network-error" | "server-error"; detail: string };

export type PetStoreOrderActionResult =
  | { ok: true; order: PetStoreOrderSummary; paymentQrDataUrl?: string; paymentExpiresAt?: string; paymentMode?: "wechat-native" | "wechat-mini-program"; recoveredExisting?: boolean }
  | { ok: false; status: "not-configured" | "invalid-configuration" | "invalid-input" | "authentication-required" | "session-expired" | "payment-not-configured" | "item-unavailable" | "network-error" | "server-error"; detail: string };

export type PetStoreOrderQueryResult =
  | { ok: true; order: PetStoreOrderSummary }
  | { ok: false; status: "not-configured" | "invalid-configuration" | "invalid-input" | "authentication-required" | "session-expired" | "order-not-found" | "network-error" | "server-error"; detail: string };

export type PetStorePurchaseInstallResult =
  | { ok: true; status: "installed"; detail: string; itemId: string; style: PetStyle; settings: PetSettings }
  | { ok: false; status: "not-configured" | "invalid-configuration" | "invalid-input" | "authentication-required" | "session-expired" | "order-not-paid" | "refund-review" | "entitlement-not-active" | "bundle-unavailable" | "download-invalid" | "license-invalid" | "install-failed" | "settings-save-failed" | "network-error" | "server-error"; detail: string };

/** Matches the contract's shared Entitlement: a permanent grant never carries an expiry. */
export interface PetStoreEntitlement {
  entitlementId: string;
  itemId: string;
  kind: "permanent" | "time-limited";
  status: "active" | "expired" | "revoked";
  grantedAt: string;
  expiresAt?: string;
  source: "payment" | "verified-reward" | "manual-adjustment";
}

export interface PetStoreEntitlementsSnapshot {
  status: "not-configured" | "ready";
  serviceStatus?: "not-configured" | "ready" | "unavailable" | "authentication-required" | "invalid-configuration";
  entitlements: PetStoreEntitlement[];
  /** Account-bound grants only; local offline codes never satisfy a server order's download gate. */
  onlineEntitlements?: PetStoreEntitlement[];
}

/**
 * A discriminated union rather than a permanently-failing shape.
 *
 * Redemption is the one store operation that can succeed with no server: a signed code is
 * verified offline against the pinned key table. Every failure state stays enumerated so the
 * Renderer renders a specific reason instead of a generic error. While the shipped key table
 * is empty this still cannot report success - `redeemPetStoreLicense` refuses every code.
 */
export type PetStoreActionResult =
  | { ok: true; status: "redeemed"; detail: string; entitlement: PetStoreEntitlement }
  | { ok: false; status: "not-configured"; detail: string }
  | { ok: false; status: "invalid-code"; detail: string }
  | { ok: false; status: "key-item-not-allowed"; detail: string }
  | { ok: false; status: "already-redeemed"; detail: string }
  | { ok: false; status: "license-limit-reached"; detail: string };

/**
 * Installing a bought style is redeem plus a filesystem write, so it carries more outcomes than
 * redemption alone. `canceled` is its own status because the buyer closing the file picker is
 * not an error and must not be reported as one.
 */
export type PetStoreInstallActionResult =
  | { ok: true; status: "installed"; detail: string; style: PetStyle; entitlement: PetStoreEntitlement; settings: PetSettings }
  | { ok: false; status: "canceled"; detail: string }
  | { ok: false; status: "invalid-code"; detail: string }
  | { ok: false; status: "key-item-not-allowed"; detail: string }
  | { ok: false; status: "not-configured"; detail: string }
  | { ok: false; status: "already-redeemed"; detail: string }
  | { ok: false; status: "license-limit-reached"; detail: string }
  | { ok: false; status: "bundle-invalid"; detail: string };

export interface PetStyleActionResult {
  ok: boolean;
  canceled?: boolean;
  detail: string;
  style?: PetStyle;
  settings?: PetSettings;
}
