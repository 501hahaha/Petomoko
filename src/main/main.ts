import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, powerMonitor, protocol, safeStorage, screen, shell, Tray, type OpenDialogOptions, type SaveDialogOptions } from "electron";
import { isPackagedApp } from "./appRuntime";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { ProjectIntelligenceService, P3_CANDIDATE_SHA256 } from "./projectIntelligence/runtime";
import { registerProjectIntelligenceIpc } from "./projectIntelligence/runtimeIpc";
import { startProjectHub } from "./projectIntelligence/hubRuntime";
import { chmodSync, closeSync, copyFileSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { copyFile, mkdir, rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { discoverLocalAgents, testAgentRequest, testLocalAgent } from "./agents/discovery";
import { agentFailureFeedback } from "./channels/agentFailureFeedback";
import { managedCliAdapter } from "./agents/agentCliIdentity";
import { currentDshWalletGeneration } from "./dshHarnessWallet";
import { resolveModelProvider } from "./agents/ModelProviderResolver";
import { AgentEndpointRegistry } from "./agents/AgentEndpointRegistry";
import { AgentDelegationService, hasExplicitAgentDelegationIntent, stripControllerRoutingPrefix, type AgentDelegationCompletion } from "./agents/AgentDelegationService";
import { normalizeSafeText, type AgentTaskNotificationTargetRef, type DelegationTask } from "./agents/orchestrationTypes";
import { prefixWorkspaceReply } from "./agents/workspaceReply";
import { MemoryStore, memoryObservationEventKey, memoryOwnerKeyFor } from "./memory/MemoryStore";
import { MemoryObserver, buildMemoryExtractionPrompt } from "./memory/MemoryObserver";
import { MemoryRetriever } from "./memory/MemoryRetriever";
import { needsMemoryReorganization } from "./memory/MemoryExtractor";
import type { MemoryOperationStats, MemoryRebuildResult } from "./memory/memoryTypes";
import { readCcSwitchProfilesCached, readCcSwitchRuntimeConfig, readCcSwitchStatus, readCcSwitchUsageContext } from "./ccSwitch";
import { BalanceQuotaCollectionManager, type BalanceQuotaQueryTarget, type BalanceQuotaSnapshot } from "./balanceQuota";
import { resolveBalanceQuotaBotRoutes } from "./balanceQuotaBotRoutes";
import { confirmTaskTrayViewportHeight } from "./pet/taskTrayViewport";
import { checkZeroTokenConnection, configureZeroTokenRuntime, configureZeroTokenWebAIClient, createZeroTokenProvider, statusFromEmbedded, type ZeroTokenProviderStatus } from "./agents/ZeroTokenProvider";
import { WebModelRuntimeManager } from "./agents/WebModelRuntimeManager";
import type { WebModelRuntimeState } from "./agents/WebModelRuntimeTypes";
import { ZeroTokenRuntime } from "./zerotoken/ZeroTokenRuntime";
import { createWebAIClient } from "./zerotoken/WebAIClient";
import { ChatGPTWebAdapter } from "./zerotoken/providers/ChatGPTWebAdapter";
import { ZeroTokenApiServer } from "./zerotoken/api/ZeroTokenApiServer";
import { ZERO_TOKEN_PROVIDERS, type ZeroTokenProviderId } from "./zerotoken/types";
import type { ZeroTokenApiSettings } from "./runtime/types";
import { checkForUpdate, downloadVerifiedUpdate } from "./updateService";
import type { CcSwitchAgentProfile, CcSwitchAppType, CcSwitchImportResult, CcSwitchStatus, LaunchAtStartupStatus, UpdateCheckResult, UpdateDownloadProgress } from "./systemTypes";
import {
  defaultAgentCapabilityPolicy,
  fullAgentCapabilityPolicy,
  defaultAgentConfigs,
  canonicalizeAgentConfigs,
  migrateLegacyCcSwitchAgentConfigs,
  normalizeAgentApprovalMode,
  normalizeAgentCapabilityPolicy,
  normalizeAgentConfigs,
  normalizeAgentFallbackIds,
  resolveActiveAgentId,
  isAgentAdded,
} from "../agents/types";
import type { AgentConfig, AgentControllerStatus, AgentModelOption, CcSwitchCurrentConfig, LocalAgentInfo } from "../agents/types";
import { discoverAgentModelOptions } from "./agents/modelCatalog";
import { BotChannelManager } from "./channels/BotChannelManager";
import { ChannelDeliveryAudit, type DeliveryAuditEventType } from "./channels/deliveryAudit";
import { DingTalkChannelAdapter } from "./channels/DingTalkChannelAdapter";
import type { DingTalkChannelConfig } from "./channels/DingTalkChannelAdapter";
import { DingTalkCredentialStore } from "./channels/dingtalkCredentialStore";
import { FeishuChannelAdapter } from "./channels/FeishuChannelAdapter";
import type { FeishuChannelConfig } from "./channels/FeishuChannelAdapter";
import { FeishuCredentialStore } from "./channels/feishuCredentialStore";
import { FeishuQrLoginManager } from "./channels/feishuQrLogin";
import type { FeishuQrCredentials, FeishuQrLoginEvent } from "./channels/feishuQrLogin";
import { loadQQChannelConfig } from "./channels/qqConfig";
import type { QQChannelConfig } from "./channels/qqConfig";
import { QQChannelAdapter } from "./channels/QQChannelAdapter";
import { QQCredentialStore, type QQCredential } from "./channels/qqCredentialStore";
import { QQQrLoginManager } from "./channels/qqQrLogin";
import type { QQQrLoginEvent, QrConnectCredentials } from "./channels/qqQrLogin";
import { botTaskOriginForMessage } from "./channels/botTaskOrigin";
import { WeChatChannelAdapter } from "./channels/WeChatChannelAdapter";
import type { BotChannelEvent, BotPlatform, ChannelSendErrorCategory, OutboundMediaMessage, OutboundMessage } from "./channels/types";
import { AgentEventBridge } from "./pet/AgentEventBridge";
import { AgentPerceptionService } from "./pet/AgentPerceptionService";
import { AgentTaskObserver } from "./pet/AgentTaskObserver";
import { CodexRolloutWatcher } from "./pet/CodexRolloutWatcher";
import { ClaudeRolloutWatcher } from "./pet/ClaudeRolloutWatcher";
import { DshSessionWatcher } from "./pet/DshSessionWatcher";
import { LongTaskReplyScheduler, type LongTaskReplyRoute, type LongTaskReplyTarget } from "./pet/LongTaskReplyScheduler";
import { CodexFiveHourMonitor } from "./pet/CodexFiveHourMonitor";
import { selectTaskNotificationRoutes } from "./pet/taskNotificationRoutes";
import { formatCodexDesktopTaskStatus, shouldUseCodexDesktopTaskStatus } from "./pet/codexDesktopTaskStatus";
import { startWeChatBridge, WeChatBridge } from "./wechat/WeChatBridge";
import { CodexAppServerClient } from "./wechat/codexAppServer";
import { ChatHistoryStore, isLiveStateQuery, type ChatHistoryScanCursor, type MemoryChatHistoryPage, type RecentChatMessage } from "./wechat/chatHistory";
import { loadConfig } from "./wechat/config";
import { configureComputerUse, extractMediaDirective, generateAgentPerception, generateMemoryExtractionReply, generateReply, shutdownAgents } from "./wechat/replyGenerator";
import { readBilibiliRequest, replyToBilibiliRequest } from "./wechat/biliPluginReply";
import { REALTIME_CHAT_INSTRUCTION, shouldInvokeRealtimeBiliPlugin, shouldUseRealtimeChat } from "./wechat/realtimeChatPolicy";
import { credentialId } from "./wechat/credentialStore";
import { loadSession } from "./wechat/iLinkClient";
import { preparePetStyleVideo } from "./petStyleVideo";
import { mapPetStyleVideoFiles } from "../pet/petStyleStateMapping";
import { emptyLicenseFile, petStoreEntitlementFor, petStoreEntitlements, readLicenseFile, redeemPetStoreLicense, verifyPetStoreLicense, withRedeemedLicense, type PetStoreLicenseFile } from "./petStoreLicenses";
import { MAX_BUNDLE_BYTES } from "./petStoreBundle";
import { installPetStoreBundle } from "./petStoreInstall";
import { loadPetStoreBoundStyleIds, loadPetStoreCatalog, PET_STORE_PRODUCT_BINDINGS_FILE } from "./petStoreCatalog";
import { PetStoreClient, PetStoreClientError, petStoreClientErrorDetail } from "./petStoreClient";
import { resolvePetStoreBaseUrl, selectPetStoreEndpoint } from "./petStoreEndpoint";
import { PetStoreSessionStore } from "./petStoreSessionStore";
import { WindowsPetStoreDeviceKey } from "./petStoreDeviceKey";
import { isCommercialProtectedItem } from "./petStoreLicenseKeyPolicy";
import { PROTECTED_PLAYBACK_OWNER_FILE, ProtectedPetStyles } from "./petStoreProtectedInstall";
import { isProtectedPetStyle } from "../settings/types";
import { ProtectedPetMedia } from "./petStoreProtectedMedia";
import { PET_STORE_LICENSE_PUBLIC_KEYS } from "./petStoreLicenseKey";
import { DEFAULT_PET_NAME, DEFAULT_PET_VISUAL_MODE, DEFAULT_TASK_NOTIFICATION_MODE, DEFAULT_TASK_NOTIFICATION_PLATFORM, DEFAULT_USER_NAME, MAX_PET_STYLE_STATE_COUNT, defaultCharacter3DSettings, defaultPetPerceptionSettings, defaultZeroTokenSettings, isPresetPetStyleSource, normalizeCallName, normalizeCharacter3DSettings, normalizePetPerceptionSettings, normalizePetVisualMode, normalizeTaskNotificationMode, normalizeTaskNotificationPlatform, normalizeZeroTokenSettings } from "../settings/types";
import type { AgentPermissionPolicy, AgentProvider, Character3DActionResult, Character3DResolveResult, Character3DRuntimeStatusReport, Character3DStatus, Character3DStatusSnapshot, ChatHistorySummary, CodexSandboxMode, DingTalkAccount, FeishuAccount, LocalDataActionResult, LocalDataSummary, MemoryAutomationStatus, PetSettings, PetSettingsUpdate, PetStyle, PetStyleActionResult, PetStyleAssetUrls, PetStoreActionResult, PetStoreAuthActionResult, PetStoreCatalogSnapshot, PetStoreClientSnapshot, PetStoreEntitlementsSnapshot, PetStoreInstallActionResult, PetStoreOrderActionResult, PetStoreOrderQueryResult, PetStoreOrdersSnapshot, PetStorePaymentPresentationResult, PetStorePurchaseInstallResult, PetStoreWechatLoginStartResult, PetStoreWechatLoginStatusResult, PetStyleCustomState, PetStyleSource, PetTheme, QQAccount, TaskNotificationMode, TaskNotificationPlatform, WeChatAccount } from "../settings/types";
import { PET_STATES, PET_STYLE_ACTION_FILES, type PetState } from "../pet/PetStateMachine";
import type { WeChatStatus } from "./wechat/events";
import { completionDetailForDisplay, completionMessageWithChildStatus, hasUnresolvedChildTasks, shouldSendStandaloneBotCompletion, shouldSuperviseBotAgent } from "./pet/perceptionTypes";
import type { AgentBotTaskOrigin, AgentExternalEvent, AgentTaskCompletion } from "./pet/perceptionTypes";
import { elapsedSecondsBetween, formatAgentEventNotification, formatTaskNotification } from "./pet/taskNotificationFormatter";
import { getSystemDefaultDisplay, listDesktopCaptureDisplays, captureDesktopScreenshot } from "./media/DesktopCaptureService";
import { AgentWindowTracker, type AgentWindowFollowStatus } from "./media/AgentWindowTracker";
import { readDisplayTopology, selectDisplayCaptureTarget, subscribeDisplayTopologyInvalidation } from "./media/displayTopology";
import { configureDisplayPromptContextProvider } from "./media/displayTopologyPrompt";
import { EventBus } from "./events/EventBus";
import type { AgentEvent, AgentEventSourceType } from "./events/EventTypes";
import { NotificationManager } from "./notifications/NotificationManager";
import { PetAgentDesktopCommandService } from "./pet/PetAgentDesktopCommandService";
import type { DesktopCommandApproval, DesktopCommandRequest } from "./pet/petAgentDesktopCommandTypes";
import { ComputerUseCapabilityService } from "./pet/ComputerUseCapabilityService";
import type { ComputerUseOrigin, ComputerUseTurnContext } from "./pet/computerUseTypes";

// Electron 37 enables this Chromium feature for transparent HWNDs by default.
// It can expand a small transparent overlay to the monitor-sized native window.
const PACKAGED_USER_DATA_DIRECTORY = "penguin-desktop-pet-public";

// Keep the existing development profile when changing Electron's display name.
// Respect explicit userData overrides used by isolated fixtures and CLI runs.
const defaultUserDataPath = app.getPath("userData");
const appDataPath = app.getPath("appData");
const legacyDevelopmentUserDataCandidates = ["penguin-desktop-pet", "Penguin Desktop Pet", "Petomoko", app.getName()]
  .map((name) => join(appDataPath, name));
const legacyDevelopmentUserDataPath = legacyDevelopmentUserDataCandidates.find((candidate) =>
  process.platform === "win32"
    ? resolve(defaultUserDataPath).toLowerCase() === resolve(candidate).toLowerCase()
    : resolve(defaultUserDataPath) === resolve(candidate));
if (!isPackagedApp && legacyDevelopmentUserDataPath) {
  app.setPath("userData", join(appDataPath, "penguin-desktop-pet"));
}
app.setName("Petomoko");
// The Windows login entry predates the named development executable. Keep its
// original key so existing installs can read and toggle it without duplicates.
if (process.platform === "win32" && !isPackagedApp) app.setAppUserModelId("electron.app.Electron");

// Packaged releases must never reuse the developer machine's bot credentials,
// chat history, event logs, or local Agent state. Keep development data in the
// existing userData directory and give installed/portable releases a fresh one.
if (isPackagedApp) {
  app.setPath("userData", join(app.getPath("appData"), PACKAGED_USER_DATA_DIRECTORY));
}

// The profile has one Main writer. Chromium releases this native lock on exit/crash.
const ownsAppInstanceLock = app.requestSingleInstanceLock();
if (!ownsAppInstanceLock) app.quit();

const PACKAGED_USER_DATA_RESET_MARKER = "packaged-public-data-v2";

function resetPackagedUserDataOnce(): void {
  if (!isPackagedApp) return;
  const userDataPath = app.getPath("userData");
  const markerPath = join(userDataPath, PACKAGED_USER_DATA_RESET_MARKER);
  if (existsSync(markerPath)) return;
  rmSync(userDataPath, { recursive: true, force: true });
  mkdirSync(userDataPath, { recursive: true });
  writeFileSync(markerPath, "This directory belongs to the packaged public build.\n", "utf8");
  console.info(`[Privacy] initialized isolated packaged user data: ${userDataPath}`);
}

if (ownsAppInstanceLock) resetPackagedUserDataOnce();

app.commandLine.appendSwitch("disable-features", "EnableTransparentHwndEnlargement");

function isBenignFeishuWebSocketClose(error: unknown): boolean {
  const detail = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
  return /WebSocket was closed before the connection was established/i.test(detail)
    && /(?:@larksuiteoapi|node_modules[\\/]ws[\\/])/i.test(detail);
}

const handleMainProcessUncaughtException = (error: unknown): void => {
  if (isBenignFeishuWebSocketClose(error)) {
    // @larksuiteoapi/node-sdk can race a reconnect timeout with a CONNECTING
    // socket close. It is recoverable and must not take down Electron.
    console.warn("[Feishu] ignored recoverable WebSocket close race");
    return;
  }
  process.removeListener("uncaughtException", handleMainProcessUncaughtException);
  throw error;
};
process.on("uncaughtException", handleMainProcessUncaughtException);

const PET_WINDOW_WIDTH = 280;
const PET_WINDOW_HEIGHT = 340;
const PET_WINDOW_EXPANDED_HEIGHT = 640;
const PET_STATUS_EDGE_REBOUND_TRIGGER_PX = 36;
const SETTINGS_WINDOW_WIDTH = 420;
const SETTINGS_WINDOW_HEIGHT = 710;
const SETTINGS_WINDOW_MIN_WIDTH = 420;
const SETTINGS_WINDOW_MIN_HEIGHT = 600;
const MAX_WINDOW_SHAPE_RECTS = 4096;
const PET_SETTINGS_FILE = "pet-settings.json";
const AGENT_NOTIFICATION_TARGET_FILE = "agent-notification-target.json";
const CHANNEL_DELIVERY_AUDIT_FILE = "channel-delivery.jsonl";
// 微信 task-notification 只在当前进程收到入站消息、建立会话后发送。
// 没有会话时不落盘、不积压，避免建立首个会话时补发历史通知。
const AGENT_TASK_NOTIFY_QUEUE_FILE = "agent-task-notify-queue.json";
// The legacy queue file is kept only long enough to overwrite it with an empty
// queue during startup migration.
const AGENT_TASK_NOTIFY_QUEUE_VERSION = 7;
const AGENT_BRIDGE_TOKEN_FILE = "agent-bridge-token";
const PET_SETTINGS_SCHEMA_VERSION = 37;
// 钉钉官方接入页/文档允许列表：仅这些主机的 HTTPS 链接可经 links:open-external 打开。
const DINGTALK_ONBOARDING_HOSTS = new Set([
  "open-dev.dingtalk.com",
  "opensource.dingtalk.com",
  "open.dingtalk.com",
]);
const DEFAULT_PET_STYLE_ID = "default-penguin";
const PET_STYLE_ROOT = "pet-styles";
const LOCAL_PRESET_STYLE_SPECS = [
  { id: "style-fa47647d-9702-4a93-b518-6687790368c8", name: "小卡拉米", source: "builtin", customCount: 0 },
  { id: "style-dafeiyu-local-daily", name: "大肥鱼 · 日常互动", source: "public", customCount: 26 },
  { id: "style-dafeiyu-local-work", name: "大肥鱼 · 工作陪伴", source: "public", customCount: 19 },
  { id: "style-dafeiyu-local-food", name: "大肥鱼 · 美食时刻", source: "public", customCount: 22 },
  { id: "style-dafeiyu-local-play", name: "大肥鱼 · 才艺玩耍", source: "public", customCount: 25 },
  { id: "style-dafeiyu-local-season", name: "大肥鱼 · 节日四季", source: "public", customCount: 15 },
] as const;
let localPresetPetStyles = new Map<string, PetStyle>();
const PET_STORE_LICENSE_FILE = "pet-store-licenses.json";
const PET_STORE_SESSION_FILE = "pet-store-session.json";
const PET_STORE_PILOT_SESSION_FILE = "pet-store-pilot-session.json";
declare const __PENGUIN_PET_STORE_PUBLIC_ORIGIN__: string;
const PET_STORE_HIDDEN_RECENT_ORDERS_FILE = "pet-store-hidden-recent-orders.json";
const PET_STORE_HIDDEN_RECENT_ORDERS_LIMIT = 2048;
const CHARACTER_ASSET_ROOT = "characters";
const MAX_CHARACTER_FILE_BYTES = 256 * 1024 * 1024;
const DEFAULT_PET_STYLE_ALPHA_MOV_FILES: Record<PetState, string> = {
  idle: "IDLE.mov",
  walk: "Walk.mov",
  happy: "Happy.mov",
  shy: "Shy.mov",
  sleep: "Sleep.mov",
  eat: "Eat.mov",
  angry: "Angry.mov",
};
const DEFAULT_PET_STYLE_CUTOUT_MP4_FILES: Record<PetState, string> = {
  idle: "IDLE.mp4",
  walk: "WALK.mp4",
  happy: "HAPPY.mp4",
  shy: "SHY.mp4",
  sleep: "SLEEP.mp4",
  eat: "EAT.mp4",
  angry: "ANGRY.mp4",
};
const PET_STYLE_STATE_LABELS: Record<PetState, string> = {
  idle: "待机",
  walk: "行走",
  happy: "开心",
  shy: "害羞",
  sleep: "睡觉",
  eat: "吃东西",
  angry: "生气",
};
const PET_STYLE_STATE_DESCRIPTIONS: Record<PetState, string> = {
  idle: "安静陪伴",
  walk: "准备出发",
  happy: "开心互动",
  shy: "害羞回应",
  sleep: "安静休息",
  eat: "享受美食",
  angry: "情绪表达",
};
const MAX_PET_STYLE_FILE_BYTES = 250 * 1024 * 1024;
const MAX_PET_STYLE_TOTAL_BYTES = MAX_PET_STYLE_FILE_BYTES * MAX_PET_STYLE_STATE_COUNT;
// 宠物动作导入支持 WebM，以及会在导入时转换为 WebM 的 Alpha MOV。
const PET_STYLE_VIDEO_EXTENSIONS = [".webm", ".mov"] as const;
const MANAGED_DATA_FILE_NAMES = [
  PET_SETTINGS_FILE,
  "channel-history.json",
  "wechat-history.json",
  "wechat-credentials.json",
  "qq-credentials.json",
  "feishu-credentials.json",
  "dingtalk-credentials.json",
  "wechat-events.jsonl",
  CHANNEL_DELIVERY_AUDIT_FILE,
  AGENT_TASK_NOTIFY_QUEUE_FILE,
  AGENT_BRIDGE_TOKEN_FILE,
  PET_STORE_SESSION_FILE,
  PET_STORE_PILOT_SESSION_FILE,
] as const;

protocol.registerSchemesAsPrivileged([{
  scheme: "penguin-pet",
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
}, {
  scheme: "penguin-protected",
  privileges: { standard: true, secure: true, stream: true },
}, {
  scheme: "penguin-character",
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
}]);

interface WindowShapeRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface WindowShapeBounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

let mainWindow: BrowserWindow | null = null;
interface ActiveUpdateDownloadJob {
  controller: AbortController;
  owner: BrowserWindow;
  phase: "downloading" | "confirming" | "launching";
}
let activeUpdateDownloadJob: ActiveUpdateDownloadJob | null = null;
let settingsWindow: BrowserWindow | null = null;
let projectIntelligenceIpc: (() => void) | null = null;
let projectHubRuntime: ReturnType<typeof startProjectHub> | null = null;
let tray: Tray | null = null;
let settingsWindowReady = false;
let settingsWindowShowRequested = false;
let allowSettingsWindowClose = false;
let appQuitting = false;
let cleanupPromise: Promise<void> | null = null;
let cleanupCompleted = false;
const botChannelManager = new BotChannelManager();
let agentPerceptionService: AgentPerceptionService | null = null;
let agentTaskObserver: AgentTaskObserver | null = null;
let agentEventBus: EventBus | null = null;
let notificationManager: NotificationManager | null = null;
let agentEventBridge: AgentEventBridge | null = null;
let agentEndpointRegistry: AgentEndpointRegistry | null = null;
let agentDelegationService: AgentDelegationService | null = null;
let petAgentDesktopCommandService: PetAgentDesktopCommandService | null = null;
let computerUseService: ComputerUseCapabilityService | null = null;
let agentWindowTracker: AgentWindowTracker | null = null;
let codexRolloutWatcher: CodexRolloutWatcher | null = null;
let claudeRolloutWatcher: ClaudeRolloutWatcher | null = null;
let dshSessionWatcher: DshSessionWatcher | null = null;
let longTaskReplyScheduler: LongTaskReplyScheduler | null = null;
let codexFiveHourMonitor: CodexFiveHourMonitor | null = null;
let codexFiveHourResumeClient: CodexAppServerClient | null = null;
let qqCredentialStore: QQCredentialStore | null = null;
let feishuCredentialStore: FeishuCredentialStore | null = null;
let dingtalkCredentialStore: DingTalkCredentialStore | null = null;
let channelHistory: ChatHistoryStore | null = null;
let channelDeliveryAudit: ChannelDeliveryAudit | null = null;
let memoryStore: MemoryStore | null = null;
let memoryRetriever: MemoryRetriever | null = null;
let memoryObserver: MemoryObserver | null = null;
const qqChannelAdapters = new Map<string, QQChannelAdapter>();
const feishuChannelAdapters = new Map<string, FeishuChannelAdapter>();
const dingtalkChannelAdapters = new Map<string, DingTalkChannelAdapter>();
const channelReplyQueues = new Map<string, Promise<void>>();
let settingsWindowDrag:
  | {
      sender: Electron.WebContents;
      windowX: number;
      windowY: number;
      cursorX: number;
      cursorY: number;
    }
  | null = null;
let weChatBridge: WeChatBridge | null = null;
let activeWindowDrag:
  | {
      sender: Electron.WebContents;
      windowX: number;
      windowY: number;
      cursorX: number;
      cursorY: number;
      lastCursorX: number;
      lastCursorY: number;
      lastWindowX: number;
      lastWindowY: number;
      shapeBounds: WindowShapeBounds | null;
      desktop: Electron.Rectangle;
      windowWidth: number;
      windowHeight: number;
    }
  | null = null;
let enforcingPetBounds = false;
let enforcingSettingsBounds = false;
let userHasInteractedWithPetWindow = false;
let petShapeBounds: WindowShapeBounds | null = null;
let petWindowExpanded = false;
let taskTrayViewportRequestGeneration = 0;
let dataDeletionInProgress = false;
let character3dStatus: Character3DStatusSnapshot = {
  assetId: "",
  name: "",
  fileName: "character.glb",
  status: "unconfigured",
  detail: "当前没有可用的 3D 角色模型。请选择一个 GLB 模型。",
};
// Keep the desktop pet above normal application windows by default. Users can
// disable TOPMOST from the pet context menu when they need a quieter layer.
let keepWindowOnTop = true;
let petWindowIgnoresMouse = false;
let lastPetWindowEdgeSignature = "";
let petSettings: PetSettings = {
  theme: "minimal",
  petVisualMode: DEFAULT_PET_VISUAL_MODE,
  character3d: defaultCharacter3DSettings(),
  petStyles: [{ id: DEFAULT_PET_STYLE_ID, name: "默认企鹅", source: "builtin", configuredStates: [...PET_STATES], customStates: [] }],
  activePetStyleId: DEFAULT_PET_STYLE_ID,
  launchAtStartup: false,
  petPerception: defaultPetPerceptionSettings(),
  taskNotificationPlatform: DEFAULT_TASK_NOTIFICATION_PLATFORM,
  taskNotificationMode: DEFAULT_TASK_NOTIFICATION_MODE,
  petName: DEFAULT_PET_NAME,
  userName: DEFAULT_USER_NAME,
  alwaysOnTop: true,
  showWeChatBubbles: true,
  showThinkingBubbles: true,
  realtimeChatEnabled: false,
  showBalanceQuota: false,
  balanceQuotaAutoQueryMinutes: 0,
  agentProvider: "claude",
  activeAgentId: "claude",
  agentConfigs: defaultAgentConfigs(),
  agentCapabilityPolicy: defaultAgentCapabilityPolicy(),
  agentApprovalMode: "risk-based",
  agentFallbackIds: [],
  ccSwitchSyncEnabled: true,
  zeroToken: defaultZeroTokenSettings(),
  wechatTokenFile: "",
  wechatEnabled: !isPackagedApp,
  screenCaptureDisplayId: "",
  wechatAccounts: [],
  activeWeChatAccountId: "",
  qqAccounts: [],
  activeQQAccountId: "",
  feishuAccounts: [],
  activeFeishuAccountId: "",
  dingtalkAccounts: [],
  activeDingTalkAccountId: "",
  wechatAllowedUserIds: [],
  agentFullAccess: false,
  agentPermissionPolicy: "allow-tools",
  saveChatHistory: true,
  autoMemory: true,
  codexSandboxMode: "read-only",
};

const balanceQuotaCollectionManager = new BalanceQuotaCollectionManager(() => {
  return resolveBalanceQuotaBotRoutes(petSettings).flatMap<BalanceQuotaQueryTarget>((route) => {
    // Resolve exactly as Bot message routing does. A static fallback Agent is
    // useful for chat compatibility, but it has no safe query credentials.
    const config = boundAgentConfigForBot(route.platform, route.accountId, "", petSettings);
    const locallyConfigured = petSettings.agentConfigs.find((item) => item.id === config.id);
    if (!locallyConfigured || !isAgentAdded(locallyConfigured)) {
      return [{
        enabled: petSettings.showBalanceQuota,
        botLabel: route.label,
        agentId: config.id,
        agentName: config.displayName,
        provider: config.provider,
        providerName: config.displayName,
        model: config.model ?? "自动选择",
        ccSwitchAgentSourceId: null,
        ccSwitchApiSourceId: null,
        ccSwitchModelId: null,
        ccSwitchProfileId: null,
        usage: null,
        autoQueryIntervalOverrideMinutes: balanceQuotaIntervalOverride(),
        channelLabels: [route.label],
      }];
    }
    const routedConfig = locallyConfigured;
    const dshWalletRuntime = managedCliAdapter(routedConfig) === "dsh"
      ? {
        command: routedConfig.command,
        args: routedConfig.args,
        workingDirectory: routedConfig.workingDirectory,
        credentialGeneration: currentDshWalletGeneration(),
      }
      : undefined;
    const currentConfig = routedConfig.ccSwitchCurrentConfig;
    const ccSwitchApiSourceId = currentConfig?.apiSourceId ?? null;
    const zeroTokenChatRoute = petSettings.zeroToken.enabled && petSettings.zeroToken.mode === "chat-only";
    const modelProvider = resolveModelProvider(routedConfig, petSettings.zeroToken, petSettings.agentPermissionPolicy);
    const ccSwitchBackedRoute = !zeroTokenChatRoute
      && Boolean(currentConfig)
      && (petSettings.agentPermissionPolicy === "allow-tools" || modelProvider.kind === "cc-switch");
    const currentCcSwitchConfig = currentConfig?.state === "current" && ccSwitchApiSourceId ? currentConfig : null;
    const usesCcSwitchQuota = ccSwitchBackedRoute && Boolean(currentCcSwitchConfig);
    const ccSwitchRuntimeModel = usesCcSwitchQuota && currentCcSwitchConfig
      ? readCcSwitchRuntimeConfig(currentCcSwitchConfig.app)?.model
      : null;
    const usage = usesCcSwitchQuota
      ? readCcSwitchUsageContext(currentCcSwitchConfig!.app, ccSwitchApiSourceId!)
      : null;
    const backendModel = zeroTokenChatRoute
      ? petSettings.zeroToken.model.trim() || "自动选择"
      : ccSwitchBackedRoute
        ? ccSwitchRuntimeModel || currentConfig?.model || routedConfig.model || "自动选择"
        : routedConfig.model ?? "自动选择";
    const displayProviderName = zeroTokenChatRoute
      ? "ZeroToken"
      : usesCcSwitchQuota
        ? usage?.providerName ?? currentConfig?.providerName ?? routedConfig.displayName
        : dshWalletRuntime && !usage
          ? "DeepSeek Harness 钱包"
        : routedConfig.providerName ?? routedConfig.displayName;
    if (currentConfig?.state !== "current" || !ccSwitchApiSourceId) {
      return [{
        enabled: petSettings.showBalanceQuota,
        botLabel: route.label,
        agentId: routedConfig.id,
        agentName: routedConfig.displayName,
        provider: routedConfig.provider,
        providerName: displayProviderName,
        model: backendModel,
        ccSwitchAgentSourceId: null,
        ccSwitchApiSourceId: null,
        ccSwitchModelId: null,
        ccSwitchProfileId: null,
        usage,
        ...(dshWalletRuntime && !usage ? { dshRuntime: dshWalletRuntime } : {}),
        autoQueryIntervalOverrideMinutes: balanceQuotaIntervalOverride(),
        channelLabels: [route.label],
        botRoutes: [{ botLabel: route.label, agentName: routedConfig.displayName, providerName: displayProviderName, model: backendModel }],
      }];
    }
    const target = {
      enabled: petSettings.showBalanceQuota,
      botLabel: route.label,
      agentId: routedConfig.id,
      agentName: routedConfig.displayName,
      provider: routedConfig.provider,
      providerName: displayProviderName,
      model: backendModel,
      ccSwitchAgentSourceId: currentConfig.agentSourceId ?? null,
      ccSwitchApiSourceId,
      ccSwitchModelId: currentConfig.model ?? null,
      ccSwitchProfileId: routedConfig.selectedCcSwitchApiProfileId ?? null,
      usage,
      ...(dshWalletRuntime && !usage ? { dshRuntime: dshWalletRuntime } : {}),
      autoQueryIntervalOverrideMinutes: balanceQuotaIntervalOverride(),
      channelLabels: [route.label],
      botRoutes: [{ botLabel: route.label, agentName: routedConfig.displayName, providerName: displayProviderName, model: backendModel }],
    };
    return [target];
  });
});

function refreshBalanceQuotaInBackground(
  source: "settings update" | "startup",
  target: "current" | "provider collection",
  refresh: () => Promise<unknown>,
): void {
  void Promise.resolve().then(refresh).catch(() => {
    // Keep provider errors, credentials, and response bodies out of process logs.
    console.warn(`[BalanceQuota] ${target} refresh rejected during ${source}`);
  });
}

balanceQuotaCollectionManager.subscribe((snapshots) => {
  const primarySnapshot = snapshots[0]?.snapshot ?? emptyBalanceQuotaSnapshot();
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("balance-quota:changed", primarySnapshot);
  if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.webContents.send("balance-quota:changed", primarySnapshot);
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("balance-quota:providers-changed", snapshots);
  if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.webContents.send("balance-quota:providers-changed", snapshots);
});

function emptyBalanceQuotaSnapshot(): BalanceQuotaSnapshot {
  return { state: "idle", entries: [], fetchedAt: null, expiresAt: null, detail: "No enabled Bot quota targets are configured" };
}

const webModelRuntimeManager = new WebModelRuntimeManager({
  getUserDataPath: () => app.getPath("userData"),
  getResourcesPath: () => process.resourcesPath,
  getAppPath: () => app.getAppPath(),
  // Legacy manager is kept for compatibility only; Phase 1 does not start it.
  onStateChanged: () => undefined,
  onModelSelected: (modelId) => persistZeroTokenModel(modelId),
});
const zeroTokenRuntime = new ZeroTokenRuntime();
configureZeroTokenRuntime(zeroTokenRuntime);
configureZeroTokenWebAIClient(createWebAIClient([
  new ChatGPTWebAdapter(zeroTokenRuntime.browserManager, zeroTokenRuntime.sessionManager),
]));
// This configuration intentionally lives in the main process.  The renderer
// receives neither the auth token nor this object through settings IPC.
const zeroTokenApiSettings: ZeroTokenApiSettings = {
  auth: { enabled: process.env.PENGUIN_ZEROTOKEN_API_AUTH === "1" },
};
const zeroTokenApiToken = process.env.PENGUIN_ZEROTOKEN_API_TOKEN?.trim()
  || randomBytes(32).toString("hex");
const zeroTokenApiServer = new ZeroTokenApiServer({
  host: "127.0.0.1",
  port: 3456,
  provider: () => createZeroTokenProvider(petSettings.zeroToken),
  auth: {
    enabled: zeroTokenApiSettings.auth.enabled,
    token: zeroTokenApiToken,
  },
});
zeroTokenRuntime.subscribe((status) => {
  const selected = status.provider === petSettings.zeroToken.provider
    ? status
    : undefined;
  if (selected) broadcastZeroTokenStatus(statusFromEmbedded(selected));
});

async function cleanupStep(label: string, action: () => void | Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    console.warn(`[AppLifecycle] cleanup failed: ${label}`, error);
  }
}

function cleanupAppResources(): Promise<void> {
  if (cleanupPromise) return cleanupPromise;

  cleanupPromise = (async () => {
    stopProtectedPetPlayback();
    console.info("[AppLifecycle] cleanup started");
    await cleanupStep("Project Hub storage", async () => { await projectHubRuntime?.stop(); projectHubRuntime = null; });
    projectIntelligenceIpc?.();
    projectIntelligenceIpc = null;
    agentPerceptionService?.stop();
    agentTaskObserver?.stop();
    agentWindowTracker?.stop();
    codexRolloutWatcher?.stop();
    claudeRolloutWatcher?.stop();
    dshSessionWatcher?.stop();
    longTaskReplyScheduler?.stopAll();
    codexFiveHourMonitor?.dispose();
    codexFiveHourMonitor = null;
    await cleanupStep("Codex five-hour resume client", async () => {
      await codexFiveHourResumeClient?.dispose();
      codexFiveHourResumeClient = null;
    });
    notificationManager?.dispose();
    agentEventBus?.clear();

    agentEndpointRegistry?.setBridgeState("offline");
    agentEventBridge?.stop();
    agentEndpointRegistry?.dispose();

    qqQrLoginManager.cancel();
    feishuQrLoginManager.cancel();
    await cleanupStep("Zero Token API server", () => zeroTokenApiServer.stop());
    await cleanupStep("Zero Token browser sessions", () => zeroTokenRuntime.dispose());
    await cleanupStep("WeChat bridge", () => weChatBridge?.stop());
    await Promise.all([
      ...[...qqChannelAdapters.values()].map((adapter) => cleanupStep(`QQ channel ${adapter.channelId}`, () => adapter.stop())),
      ...[...feishuChannelAdapters.values()].map((adapter) => cleanupStep(`Feishu channel ${adapter.channelId}`, () => adapter.stop())),
      ...[...dingtalkChannelAdapters.values()].map((adapter) => cleanupStep(`DingTalk channel ${adapter.channelId}`, () => adapter.stop())),
    ]);
    await cleanupStep("Computer Use capability", async () => {
      await computerUseService?.dispose();
      computerUseService = null;
    });
    await cleanupStep("Codex app-server", () => shutdownAgents());
    botChannelManager.dispose();

    if (memoryStore) {
      await cleanupStep("memory store", () => memoryStore?.close());
      memoryStore = null;
      memoryRetriever = null;
      memoryObserver = null;
    }
    tray?.destroy();
    tray = null;
    console.info("[AppLifecycle] cleanup completed; owned resources released");
  })();

  return cleanupPromise;
}

const DEFAULT_WECHAT_STATUS: WeChatStatus = {
  state: "disconnected",
  connected: false,
  detail: "微信桥接尚未启动",
  lastError: "",
  retryCount: 0,
  nextRetryAt: null,
};

function weChatAccountId(tokenFile: string): string {
  return credentialId(tokenFile);
}

function weChatAccountDisplayName(tokenFile: string, accountId = ""): string {
  const trimmedAccountId = accountId.trim();
  if (trimmedAccountId) return trimmedAccountId;
  const fileName = basename(tokenFile, ".json").trim();
  return fileName || "微信 Bot";
}

function normalizeWeChatAccounts(value: unknown, preferredAccountId = "", preferredTokenFile = ""): WeChatAccount[] {
  if (!Array.isArray(value)) return [];
  const accounts: WeChatAccount[] = [];
  const seenIds = new Set<string>();
  const seenFiles = new Set<string>();
  for (const item of value) {
    if (!isRecord(item) || typeof item.tokenFile !== "string" || !item.tokenFile.trim()) continue;
    const tokenFile = item.tokenFile.trim();
    const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : weChatAccountId(tokenFile);
    if (seenIds.has(id) || seenFiles.has(tokenFile)) continue;
    seenIds.add(id);
    seenFiles.add(tokenFile);
    accounts.push({
      id,
      displayName: typeof item.displayName === "string" && item.displayName.trim()
        ? item.displayName.trim()
        : weChatAccountDisplayName(tokenFile),
      tokenFile,
      agentId: typeof item.agentId === "string" ? item.agentId.trim() : "",
      taskNotificationEnabled: item.taskNotificationEnabled === true,
      taskNotificationMode: normalizeTaskNotificationMode(item.taskNotificationMode),
    });
  }
  const selected = accounts.find((account) => account.id === preferredAccountId)
    ?? accounts.find((account) => account.tokenFile === preferredTokenFile)
    ?? accounts[0];
  return selected ? [selected] : [];
}

/**
 * Clamps the configured auto-query interval to whole minutes in [0, 24h].
 * `0` is a meaningful value ("follow the Provider"), so anything unusable resolves to it
 * rather than to a surprise timer.
 */
function normalizeBalanceQuotaAutoQueryMinutes(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  const minutes = Math.round(value);
  if (minutes <= 0) return 0;
  return Math.min(minutes, 24 * 60);
}

/** The user's interval as a query-target override, or undefined to follow the Provider. */
function balanceQuotaIntervalOverride(): number | undefined {
  const minutes = normalizeBalanceQuotaAutoQueryMinutes(petSettings.balanceQuotaAutoQueryMinutes);
  return minutes > 0 ? minutes : undefined;
}

function normalizeWeChatUserIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean))];
}

function normalizeQQAccounts(value: unknown): QQAccount[] {
  if (!Array.isArray(value)) return [];
  const accounts: QQAccount[] = [];
  const seenIds = new Set<string>();
  const seenAppIds = new Set<string>();
  for (const item of value) {
    if (!isRecord(item) || typeof item.appId !== "string" || !item.appId.trim()) continue;
    const appId = item.appId.trim();
    const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : `qq:${appId}`;
    if (seenIds.has(id) || seenAppIds.has(appId)) continue;
    seenIds.add(id);
    seenAppIds.add(appId);
    accounts.push({
      id,
      appId,
      displayName: typeof item.displayName === "string" && item.displayName.trim()
        ? item.displayName.trim()
        : "QQ 机器人",
      enabled: item.enabled !== false,
      agentId: typeof item.agentId === "string" ? item.agentId.trim() : "",
      taskNotificationEnabled: item.taskNotificationEnabled === true,
      taskNotificationMode: normalizeTaskNotificationMode(item.taskNotificationMode),
    });
  }
  return accounts;
}

function normalizeFeishuAccounts(value: unknown): FeishuAccount[] {
  if (!Array.isArray(value)) return [];
  const accounts: FeishuAccount[] = [];
  const seenIds = new Set<string>();
  const seenAppIds = new Set<string>();
  for (const item of value) {
    if (!isRecord(item) || typeof item.appId !== "string" || !item.appId.trim()) continue;
    const appId = item.appId.trim();
    const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : `feishu:${appId}`;
    if (seenIds.has(id) || seenAppIds.has(appId)) continue;
    seenIds.add(id);
    seenAppIds.add(appId);
    accounts.push({
      id,
      appId,
      displayName: typeof item.displayName === "string" && item.displayName.trim()
        ? item.displayName.trim()
        : "飞书机器人",
      enabled: item.enabled !== false,
      agentId: typeof item.agentId === "string" ? item.agentId.trim() : "",
      taskNotificationEnabled: item.taskNotificationEnabled === true,
      taskNotificationMode: normalizeTaskNotificationMode(item.taskNotificationMode),
    });
  }
  return accounts;
}

function normalizeDingTalkAccounts(value: unknown): DingTalkAccount[] {
  if (!Array.isArray(value)) return [];
  const accounts: DingTalkAccount[] = [];
  const seenIds = new Set<string>();
  const seenClientIds = new Set<string>();
  for (const item of value) {
    if (!isRecord(item) || typeof item.clientId !== "string" || !item.clientId.trim()) continue;
    const clientId = item.clientId.trim();
    const id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : `dingtalk:${clientId}`;
    if (seenIds.has(id) || seenClientIds.has(clientId)) continue;
    seenIds.add(id);
    seenClientIds.add(clientId);
    accounts.push({
      id,
      clientId,
      displayName: typeof item.displayName === "string" && item.displayName.trim()
        ? item.displayName.trim()
        : "钉钉机器人",
      enabled: item.enabled !== false,
      agentId: typeof item.agentId === "string" ? item.agentId.trim() : "",
      taskNotificationEnabled: item.taskNotificationEnabled === true,
      taskNotificationMode: normalizeTaskNotificationMode(item.taskNotificationMode),
    });
  }
  return accounts;
}

function fallbackAgentId(settings: PetSettings = petSettings): string {
  const addedAgents = settings.agentConfigs.filter(isAgentAdded);
  return resolveActiveAgentId(settings.activeAgentId, addedAgents, settings.agentProvider);
}

function botSelectableAgentConfigs(settings: PetSettings = petSettings): AgentConfig[] {
  return settings.agentConfigs.filter(isAgentAdded);
}

function requestedAgentIdOrFallback(value: unknown, existingAgentId = "", settings: PetSettings = petSettings): string {
  const requested = typeof value === "string" ? value.trim() : "";
  const selectable = botSelectableAgentConfigs(settings);
  if (requested && selectable.some((config) => config.id === requested)) return requested;
  if (existingAgentId && selectable.some((config) => config.id === existingAgentId)) return existingAgentId;
  return fallbackAgentId(settings);
}

function normalizeBotAgentBindings(): boolean {
  const fallback = fallbackAgentId();
  const selectable = new Set(botSelectableAgentConfigs().map((config) => config.id));
  let changed = false;
  const normalize = <T extends { agentId: string }>(accounts: T[]): T[] => accounts.map((account) => {
    const agentId = selectable.has(account.agentId)
      ? account.agentId
      : fallback;
    if (account.agentId === agentId) return account;
    changed = true;
    return { ...account, agentId };
  });
  petSettings.wechatAccounts = normalize(petSettings.wechatAccounts);
  petSettings.qqAccounts = normalize(petSettings.qqAccounts);
  petSettings.feishuAccounts = normalize(petSettings.feishuAccounts);
  petSettings.dingtalkAccounts = normalize(petSettings.dingtalkAccounts);
  return changed;
}

function migrateLegacyBotTaskNotificationSettings(saved: Record<string, unknown>): boolean {
  const collections = [saved.wechatAccounts, saved.qqAccounts, saved.feishuAccounts, saved.dingtalkAccounts];
  const hasPerBotSettings = collections.some((value) => Array.isArray(value)
    && value.some((item) => isRecord(item)
      && (Object.prototype.hasOwnProperty.call(item, "taskNotificationEnabled")
        || Object.prototype.hasOwnProperty.call(item, "taskNotificationMode"))));
  if (hasPerBotSettings) return false;

  const mode: TaskNotificationMode = petSettings.taskNotificationMode;
  const enableLegacyTarget = <T extends { id: string; taskNotificationEnabled: boolean; taskNotificationMode: TaskNotificationMode }>(accounts: T[]): boolean => {
    const account = accounts.find((item) => item.id === (
      petSettings.taskNotificationPlatform === "wechat"
        ? petSettings.activeWeChatAccountId
        : petSettings.taskNotificationPlatform === "qq"
          ? petSettings.activeQQAccountId
          : petSettings.taskNotificationPlatform === "feishu"
            ? petSettings.activeFeishuAccountId
            : petSettings.activeDingTalkAccountId
    ));
    if (!account) return false;
    account.taskNotificationEnabled = true;
    account.taskNotificationMode = mode;
    return true;
  };

  if (petSettings.taskNotificationPlatform === "wechat") return enableLegacyTarget(petSettings.wechatAccounts);
  if (petSettings.taskNotificationPlatform === "qq") return enableLegacyTarget(petSettings.qqAccounts);
  if (petSettings.taskNotificationPlatform === "feishu") return enableLegacyTarget(petSettings.feishuAccounts);
  return enableLegacyTarget(petSettings.dingtalkAccounts);
}

function boundAgentIdForBot(platform: BotPlatform, accountId = "", channelId = "", settings = getPetSettings()): string {
  const identity = accountId.trim();
  const channelIdentity = channelId.trim();
  const matches = (account: { id: string; agentId: string }, ...aliases: string[]) => {
    const candidates = [account.id, ...aliases].filter(Boolean);
    return candidates.some((candidate) => candidate === identity || candidate === channelIdentity);
  };
  const account = platform === "wechat"
    ? settings.wechatAccounts.find((item) => matches(item, item.tokenFile))
      ?? settings.wechatAccounts.find((item) => item.id === settings.activeWeChatAccountId)
    : platform === "qq"
      ? settings.qqAccounts.find((item) => matches(item, item.appId))
      : platform === "feishu"
        ? settings.feishuAccounts.find((item) => matches(item, item.appId))
        : settings.dingtalkAccounts.find((item) => matches(item, item.clientId));
  return account?.agentId && botSelectableAgentConfigs(settings).some((config) => config.id === account.agentId)
    ? account.agentId
    : fallbackAgentId(settings);
}

function boundAgentConfigForBot(platform: BotPlatform, accountId = "", channelId = "", settings = getPetSettings()): AgentConfig {
  const id = boundAgentIdForBot(platform, accountId, channelId, settings);
  const selectable = botSelectableAgentConfigs(settings);
  return selectable.find((config) => config.id === id)
    ?? selectable.find((config) => config.id === fallbackAgentId(settings))
    ?? defaultAgentConfigs()[0];
}


function isAgentPermissionPolicy(value: unknown): value is AgentPermissionPolicy {
  return value === "chat-only" || value === "allow-tools";
}

function applyAgentFullAccessPolicy(): boolean {
  if (!petSettings.agentFullAccess) return false;
  const fullPolicy = fullAgentCapabilityPolicy();
  const changed = petSettings.agentPermissionPolicy !== "allow-tools"
    || petSettings.codexSandboxMode !== "danger-full-access"
    || JSON.stringify(petSettings.agentCapabilityPolicy) !== JSON.stringify(fullPolicy);
  petSettings.agentPermissionPolicy = "allow-tools";
  petSettings.codexSandboxMode = "danger-full-access";
  petSettings.agentCapabilityPolicy = fullPolicy;
  return changed;
}

function isPetStyleSource(value: unknown): value is PetStyleSource {
  return isPresetPetStyleSource(value) || value === "imported" || value === "cloud";
}

function isPetState(value: unknown): value is PetState {
  return typeof value === "string" && (PET_STATES as readonly string[]).includes(value);
}

function normalizeConfiguredStates(value: unknown): PetState[] {
  if (!Array.isArray(value)) return [...PET_STATES];
  return PET_STATES.filter((state) => value.some((item) => item === state));
}

function normalizePetStyleCustomStates(value: unknown): PetStyleCustomState[] {
  if (!Array.isArray(value)) return [];
  const seenIds = new Set<string>();
  const states: PetStyleCustomState[] = [];
  for (const item of value) {
    if (!isRecord(item) || typeof item.id !== "string" || typeof item.name !== "string" || typeof item.fileName !== "string") continue;
    const id = item.id.trim();
    const name = item.name.trim().slice(0, 24);
    const fileName = item.fileName.trim();
    if (!id || !name || !fileName || seenIds.has(id) || !/^[a-zA-Z0-9._-]+\.webm$/i.test(fileName)) continue;
    seenIds.add(id);
    states.push({
      id,
      name,
      fileName,
      createdAt: typeof item.createdAt === "string" ? item.createdAt : undefined,
    });
  }
  return states;
}

function localPresetPetStyleRoot(): string {
  return join(app.getPath("appData"), "penguin-desktop-pet-assets", "builtin-styles");
}

function isPresentPetStyleVideo(path: string): boolean {
  const info = statSync(path, { throwIfNoEntry: false });
  return Boolean(info?.isFile() && info.size > 0);
}

function loadLocalPresetPetStyles(): Map<string, PetStyle> {
  const styles = new Map<string, PetStyle>();
  for (const { id, name, source, customCount } of LOCAL_PRESET_STYLE_SPECS) {
    const directory = join(localPresetPetStyleRoot(), id);
    const configuredStates: PetState[] = customCount ? [...PET_STATES] : ["idle"];
    try {
      if (!configuredStates.every((state) => isPresentPetStyleVideo(join(directory, PET_STYLE_ACTION_FILES[state])))) continue;
      const manifest = join(directory, "custom-states.json");
      const customStates = customCount && (statSync(manifest, { throwIfNoEntry: false })?.size ?? Infinity) <= 64 * 1024
        ? normalizePetStyleCustomStates(JSON.parse(readFileSync(manifest, "utf8")))
        : [];
      if (customStates.length !== customCount) continue;
      const files = new Set(configuredStates.map((state) => PET_STYLE_ACTION_FILES[state].toLowerCase()));
      for (const { fileName } of customStates) {
        if (isPresentPetStyleVideo(join(directory, fileName))) files.add(fileName.toLowerCase());
      }
      if (files.size !== configuredStates.length + customCount) continue;
      styles.set(id, {
        id, name, source, configuredStates,
        customStates: customStates.map((state) => ({ ...state, builtin: true })),
        ...(customCount ? { videoLayout: "expanded" } : {}),
      });
    } catch {
      console.warn(`Unable to load local preset pet style: ${id}`);
    }
  }
  return styles;
}

function normalizePetStyles(
  value: unknown,
  isCloudStyle: (id: string, savedSource: PetStyleSource) => boolean = (_id, source) => source === "cloud",
): PetStyle[] {
  const styles: PetStyle[] = [{
    id: DEFAULT_PET_STYLE_ID,
    name: "默认企鹅",
    source: "builtin",
    configuredStates: [...PET_STATES],
    customStates: [],
  }, ...localPresetPetStyles.values()];
  const presetIndexes = new Map(styles.map((style, index) => [style.id, index]));
  const seenIds = new Set(presetIndexes.keys());
  if (!Array.isArray(value)) return styles;
  for (const item of value) {
    if (!isRecord(item) || typeof item.id !== "string" || typeof item.name !== "string" || !isPetStyleSource(item.source)) continue;
    const id = item.id.trim();
    const name = item.name.trim();
    if (!id || !name || id.includes("/") || id.includes("\\")) continue;
    const presetIndex = presetIndexes.get(id);
    if (presetIndex !== undefined) {
      if (id === DEFAULT_PET_STYLE_ID && item.source !== "builtin") continue;
      const style = styles[presetIndex];
      const stock = localPresetPetStyles.get(id)?.customStates ?? [];
      const custom = normalizePetStyleCustomStates(item.customStates).filter((state) => !stock.some((original) =>
        original.id === state.id || original.fileName.toLowerCase() === state.fileName.toLowerCase()));
      styles[presetIndex] = { ...style, customStates: [...stock, ...custom] };
      continue;
    }
    if (seenIds.has(id)) continue;
    if (isPresetPetStyleSource(item.source)) {
      // An older profile may still have its own imported copy if the local pack was removed.
      if (!LOCAL_PRESET_STYLE_SPECS.some((spec) => spec.id === id)
        || !existsSync(join(petStyleDirectoryPath(id), PET_STYLE_ACTION_FILES.idle))) continue;
    }
    seenIds.add(id);
    styles.push({
      id,
      name: name.slice(0, 40),
      source: isCloudStyle(id, item.source) ? "cloud" : "imported",
      createdAt: typeof item.createdAt === "string" ? item.createdAt : undefined,
      configuredStates: normalizeConfiguredStates(item.configuredStates),
      ...(item.videoLayout === "wide" || item.videoLayout === "expanded" ? { videoLayout: item.videoLayout } : {}),
      customStates: normalizePetStyleCustomStates(item.customStates),
    });
  }
  return styles;
}

function petStyleRootPath(): string {
  return join(app.getPath("userData"), PET_STYLE_ROOT);
}

function petStyleDirectoryPath(styleId: string): string {
  return join(petStyleRootPath(), styleId);
}

let protectedDevice: WindowsPetStoreDeviceKey | undefined;
let protectedStyleStore: ProtectedPetStyles | undefined;
let protectedInstallBusy = false;
let protectedPlaybackOwner: string | null | undefined;
let protectedOwnerGeneration = 0;
let protectedPlaybackSequence = 0;
const protectedMedia = new ProtectedPetMedia();
let protectedPackageCache: {
  id: string;
  value: Promise<Awaited<ReturnType<ProtectedPetStyles["open"]>>>;
} | undefined;

function getProtectedDevice(): WindowsPetStoreDeviceKey {
  return protectedDevice ??= new WindowsPetStoreDeviceKey(app.getPath("userData"));
}

function getProtectedStyleStore(): ProtectedPetStyles {
  return protectedStyleStore ??= new ProtectedPetStyles(petStyleRootPath(), getProtectedDevice(), PET_STORE_LICENSE_PUBLIC_KEYS);
}

function getProtectedPlaybackOwner(): string | null {
  if (protectedPlaybackOwner !== undefined) return protectedPlaybackOwner;
  try {
    const path = join(app.getPath("userData"), PROTECTED_PLAYBACK_OWNER_FILE);
    if (statSync(path).size > 4096) return protectedPlaybackOwner = null;
    const value = safeStorage.decryptString(readFileSync(path));
    return protectedPlaybackOwner = /^[a-f0-9]{64}$/.test(value) ? value : null;
  } catch { return protectedPlaybackOwner = null; }
}

function stopProtectedPetPlayback(): void {
  protectedPlaybackSequence++;
  protectedMedia.stop();
  if (protectedPackageCache) void protectedPackageCache.value.then(({ close }) => close()).catch(() => undefined);
  protectedPackageCache = undefined;
}

function setProtectedPlaybackOwner(owner: string | null): void {
  if (owner === getProtectedPlaybackOwner()) return;
  stopProtectedPetPlayback();
  const path = join(app.getPath("userData"), PROTECTED_PLAYBACK_OWNER_FILE);
  if (owner) {
    const staging = `${path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(staging, safeStorage.encryptString(owner), { flag: "wx", mode: 0o600 });
      renameSync(staging, path);
    } finally { try { rmSync(staging, { force: true }); } catch { /* encrypted staged data */ } }
  } else rmSync(path, { force: true });
  protectedPlaybackOwner = owner;
  protectedOwnerGeneration++;
  if (isProtectedPetStyle(petSettings.activePetStyleId)) {
    petSettings.activePetStyleId = DEFAULT_PET_STYLE_ID;
    savePetSettings();
    broadcastPetSettings();
  }
}

/**
 * Redeemed license codes, kept in their own main-process file rather than `pet-settings.json`.
 * That file is ordinary settings the Renderer round-trips as a draft, so it must never hold a
 * value that grants an entitlement. Reads are tolerant and writes are best-effort: the stored
 * codes are re-verified on every load, so losing the file costs a re-paste, not the license.
 */
function petStoreLicensePath(): string {
  return join(app.getPath("userData"), PET_STORE_LICENSE_FILE);
}

function loadPetStoreLicenseFile(): PetStoreLicenseFile {
  try {
    return readLicenseFile(JSON.parse(readFileSync(petStoreLicensePath(), "utf8")));
  } catch {
    return emptyLicenseFile();
  }
}

function savePetStoreLicenseFile(file: PetStoreLicenseFile): void {
  try {
    writeFileSync(petStoreLicensePath(), `${JSON.stringify(file, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch (error) {
    console.warn(`[pet-store] could not persist redeemed licenses: ${error instanceof Error ? error.message : "unknown"}`);
  }
}

let petStoreClientInstance: PetStoreClient | null = null;
const PET_STORE_PILOT_MARKER_FILE = "pet-store-pilot.json";
let petStoreEndpoint: ReturnType<typeof selectPetStoreEndpoint> | undefined;

function getPetStoreEndpoint(): ReturnType<typeof selectPetStoreEndpoint> {
  if (petStoreEndpoint) return petStoreEndpoint;
  if (isPackagedApp) {
    return petStoreEndpoint = selectPetStoreEndpoint({
      isPackaged: true,
      publicOrigin: typeof __PENGUIN_PET_STORE_PUBLIC_ORIGIN__ === "string" ? __PENGUIN_PET_STORE_PUBLIC_ORIGIN__ : undefined,
    });
  }
  const markerPath = join(app.getPath("userData"), PET_STORE_PILOT_MARKER_FILE);
  const requested = app.commandLine.hasSwitch("pet-store-pilot");
  const pilotEnabled = requested || existsSync(markerPath);
  const configuredOrigin = process.env.PENGUIN_PET_STORE_PILOT_API_BASE_URL?.trim();
  let savedOrigin: string | undefined;
  if (pilotEnabled) {
    try {
      const saved = JSON.parse(readFileSync(markerPath, "utf8")) as { origin?: unknown } | null;
      if (typeof saved?.origin === "string") savedOrigin = saved.origin;
    } catch { /* the current run can still use an explicitly configured origin */ }
  }
  const pilotOrigin = configuredOrigin || savedOrigin;
  const validatedPilot = resolvePetStoreBaseUrl(pilotOrigin, false);
  if (pilotEnabled && validatedPilot && (requested || configuredOrigin)) {
    try { writeFileSync(markerPath, JSON.stringify({ origin: validatedPilot.origin }) + "\n", { encoding: "utf8", mode: 0o600 }); }
    catch { /* configuration still applies to this run */ }
  }
  return petStoreEndpoint = selectPetStoreEndpoint({
    isPackaged: false,
    developmentOrigin: process.env.PENGUIN_PET_STORE_API_BASE_URL,
    pilotEnabled,
    pilotOrigin,
  });
}

function isPetStorePilotEnabled(): boolean {
  return getPetStoreEndpoint().privatePilot;
}

function petStoreBaseUrl(): string | undefined {
  return getPetStoreEndpoint().baseUrl;
}

function petStoreHiddenOrderKey(accountName: string, orderId: string): string {
  return createHash("sha256").update(JSON.stringify([petStoreBaseUrl(), accountName, orderId])).digest("hex");
}

function readPetStoreHiddenOrders(filePath: string): Set<string> {
  try {
    if (statSync(filePath).size > PET_STORE_HIDDEN_RECENT_ORDERS_LIMIT * 72) return new Set();
    const stored: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (Array.isArray(stored)) {
      return new Set(stored.filter((key): key is string => typeof key === "string" && /^[a-f0-9]{64}$/.test(key))
        .slice(-PET_STORE_HIDDEN_RECENT_ORDERS_LIMIT));
    }
  } catch { /* Missing or unreadable local preferences leave orders visible. */ }
  return new Set();
}

function getPetStoreClient(): PetStoreClient {
  if (petStoreClientInstance) return petStoreClientInstance;
  const endpoint = getPetStoreEndpoint();
  const origin = resolvePetStoreBaseUrl(endpoint.baseUrl, isPackagedApp)?.origin ?? null;
  petStoreClientInstance = new PetStoreClient({
    baseUrl: endpoint.baseUrl,
    isPackaged: isPackagedApp,
    allowLegacyPilotLogin: endpoint.privatePilot,
    sessionStore: new PetStoreSessionStore(join(app.getPath("userData"),
      endpoint.privatePilot ? PET_STORE_PILOT_SESSION_FILE : PET_STORE_SESSION_FILE), safeStorage, origin),
  });
  return petStoreClientInstance;
}

function petStoreFailure<T extends string>(error: unknown, allowed: readonly T[]): { ok: false; status: T; detail: string } {
  const clientError = error instanceof PetStoreClientError ? error : new PetStoreClientError("server-error");
  const status = allowed.includes(clientError.code as T) ? clientError.code as T : "server-error" as T;
  return { ok: false, status, detail: petStoreClientErrorDetail(clientError) };
}

function defaultPetStyleAssetPath(state: PetState): string {
  const appPath = app.getAppPath();
  const candidates = [
    join(appPath, "video", "alpha-webm", PET_STYLE_ACTION_FILES[state]),
    join(appPath, "video", "抠图", DEFAULT_PET_STYLE_CUTOUT_MP4_FILES[state]),
    join(appPath, "video", "alpha", DEFAULT_PET_STYLE_ALPHA_MOV_FILES[state]),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
}

function petStyleAssetPath(styleId: string, state: PetState): string {
  if (styleId === DEFAULT_PET_STYLE_ID) return defaultPetStyleAssetPath(state);
  if (localPresetPetStyles.has(styleId)) {
    return join(localPresetPetStyleRoot(), styleId, PET_STYLE_ACTION_FILES[state]);
  }
  return join(petStyleDirectoryPath(styleId), PET_STYLE_ACTION_FILES[state]);
}

function petStyleCustomAssetPath(styleId: string, state: PetStyleCustomState): string {
  return state.builtin
    ? join(localPresetPetStyleRoot(), styleId, state.fileName)
    : join(petStyleDirectoryPath(styleId), state.fileName);
}

function petStyleAssetUrls(styleId: string): PetStyleAssetUrls {
  const style = petSettings.petStyles.find((item) => item.id === styleId) ?? petSettings.petStyles[0];
  if (isProtectedPetStyle(styleId)) {
    const states = style.configuredStates?.length ? style.configuredStates : ["idle" as const];
    return {
      protectedStyleId: styleId,
      protectedRevision: getProtectedStyleStore().revision(styleId),
      assets: {},
      cycleStates: [
        ...states.map((state) => ({
          id: state, name: PET_STYLE_STATE_LABELS[state], description: PET_STYLE_STATE_DESCRIPTIONS[state], fallbackState: state,
        })),
        ...(style.customStates ?? []).map(({ id, name }) => ({ id, name, description: "商品动作", fallbackState: "idle" as const })),
      ],
    };
  }
  const configuredStates = style?.id === DEFAULT_PET_STYLE_ID
    ? [...PET_STATES]
    : (style?.configuredStates ?? [...PET_STATES]);
  const customStates = style?.customStates ?? [];
  const availableIds = [
    ...configuredStates,
    ...customStates.map((state) => state.id),
  ];
  const fallbackId = availableIds[0] ?? "idle";
  const assets: Record<string, string> = {};
  const urlForFile = (fileName: string, filePath: string): string => {
    let revision = "missing";
    try {
      const info = statSync(filePath);
      revision = `${info.mtimeMs}-${info.size}`;
    } catch { /* missing assets keep a stable URL until installed */ }
    return `penguin-pet://${encodeURIComponent(styleId)}/${encodeURIComponent(fileName)}?v=${revision}`;
  };
  const urlForState = (state: PetState): string => urlForFile(
    PET_STYLE_ACTION_FILES[state],
    petStyleAssetPath(styleId, state),
  );
  const urlForCustomState = (state: PetStyleCustomState): string => urlForFile(state.fileName, petStyleCustomAssetPath(styleId, state));

  for (const state of PET_STATES) {
    const sourceId = configuredStates.includes(state) ? state : fallbackId;
    const customSource = customStates.find((item) => item.id === sourceId);
    assets[state] = customSource ? urlForCustomState(customSource) : urlForState(sourceId as PetState);
  }
  for (const state of customStates) assets[state.id] = urlForCustomState(state);

  return {
    assets,
    ...(style?.videoLayout ? { videoLayout: style.videoLayout } : {}),
    cycleStates: availableIds.map((id) => {
      const customState = customStates.find((item) => item.id === id);
      const fallbackState = customState ? "idle" : id as PetState;
      return {
        id,
        name: customState?.name ?? PET_STYLE_STATE_LABELS[id as PetState],
        description: customState ? (customState.builtin ? "预设宠物状态" : "自定义宠物状态") : PET_STYLE_STATE_DESCRIPTIONS[id as PetState],
        fallbackState,
      };
    }),
  };
}

function registerPetStyleProtocol(): void {
  protocol.handle("penguin-pet", async (request) => {
    try {
      const parsed = new URL(request.url);
      const styleId = decodeURIComponent(parsed.hostname);
      if (isProtectedPetStyle(styleId)) return new Response("Not found", { status: 404 });
      const fileName = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
      const style = petSettings.petStyles.find((item) => item.id === styleId);
      if (!style) return new Response("Not found", { status: 404 });
      const state = PET_STATES.find((item) => PET_STYLE_ACTION_FILES[item].toLowerCase() === fileName.toLowerCase());
      const customState = style.customStates?.find((item) => item.fileName.toLowerCase() === fileName.toLowerCase());
      if (!state && !customState) return new Response("Not found", { status: 404 });
      const filePath = state ? petStyleAssetPath(styleId, state) : petStyleCustomAssetPath(styleId, customState!);
      if (!existsSync(filePath)) return new Response("Not found", { status: 404 });
      return net.fetch(pathToFileURL(filePath).toString());
    } catch {
      return new Response("Bad request", { status: 400 });
    }
  });
}

function characterAssetsRootPath(): string {
  return join(app.getPath("userData"), CHARACTER_ASSET_ROOT);
}

function isSafeCharacterAssetId(assetId: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/.test(assetId);
}

function characterAssetPath(assetId: string, fileName: "character.glb" | "character.json"): string | undefined {
  if (!isSafeCharacterAssetId(assetId)) return undefined;
  return join(characterAssetsRootPath(), assetId, fileName);
}

function characterAssetStatus(assetId: string): Character3DStatusSnapshot {
  const base = { assetId, name: "默认角色", fileName: "character.glb" };
  if (!assetId) return {
    ...base,
    assetId: "",
    name: "",
    status: "unconfigured",
    detail: "当前没有可用的 3D 角色模型。请选择一个 GLB 模型。",
  };
  const modelPath = characterAssetPath(assetId, "character.glb");
  const manifestPath = characterAssetPath(assetId, "character.json");
  if (!modelPath || !existsSync(modelPath)) return { ...base, status: "missing", detail: "模型文件不存在。请选择一个 GLB 模型。" };
  if (!manifestPath || !existsSync(manifestPath)) return { ...base, status: "manifest-error", detail: "角色配置文件无效。" };
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
      return { ...base, status: "manifest-error", detail: "角色配置文件无效。" };
    }
    const manifestRecord = manifest as Record<string, unknown>;
    const name = typeof manifestRecord.name === "string" && manifestRecord.name.trim() ? manifestRecord.name.trim().slice(0, 80) : base.name;
    return { ...base, name, status: "configured", detail: "模型已配置，等待加载。" };
  } catch {
    return { ...base, status: "manifest-error", detail: "角色配置文件无效。" };
  }
}

function setCharacter3DStatus(next: Character3DStatusSnapshot): void {
  character3dStatus = next;
  if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.webContents.send("character3d:status", next);
}

function registerCharacterProtocol(): void {
  protocol.handle("penguin-character", async (request) => {
    try {
      const parsed = new URL(request.url);
      const assetId = decodeURIComponent(parsed.hostname);
      const fileName = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
      if (fileName !== "character.glb") return new Response("Not found", { status: 404 });
      const filePath = characterAssetPath(assetId, "character.glb");
      if (!filePath || !existsSync(filePath)) return new Response("Not found", { status: 404 });
      return net.fetch(pathToFileURL(filePath).toString());
    } catch {
      return new Response("Bad request", { status: 400 });
    }
  });
}

function hasGlbHeader(filePath: string): boolean {
  const handle = openSync(filePath, "r");
  const header = Buffer.alloc(4);
  try {
    return readSync(handle, header, 0, 4, 0) === 4 && header.toString("ascii") === "glTF";
  } finally {
    closeSync(handle);
  }
}

async function importCharacter3D(event: Electron.IpcMainInvokeEvent): Promise<Character3DActionResult> {
  const ownerWindow = BrowserWindow.fromWebContents(event.sender) ?? settingsWindow ?? undefined;
  const options: OpenDialogOptions = {
    title: "选择 GLB 角色模型",
    properties: ["openFile"],
    filters: [{ name: "GLB 模型", extensions: ["glb"] }],
  };
  const result = ownerWindow ? await dialog.showOpenDialog(ownerWindow, options) : await dialog.showOpenDialog(options);
  if (result.canceled || !result.filePaths[0]) return { ok: false, canceled: true, detail: "已取消选择模型。" };
  const sourcePath = result.filePaths[0];
  let destination: string | undefined;
  try {
    const sourceStat = statSync(sourcePath);
    if (!sourceStat.isFile() || sourceStat.size <= 0 || sourceStat.size > MAX_CHARACTER_FILE_BYTES || !sourcePath.toLowerCase().endsWith(".glb")) {
      return { ok: false, detail: "模型文件无效或大小超出限制。" };
    }
    if (!hasGlbHeader(sourcePath)) return { ok: false, detail: "模型文件不是有效的 GLB。" };
    const assetId = `character-${randomUUID()}`;
    destination = join(characterAssetsRootPath(), assetId);
    mkdirSync(destination, { recursive: true });
    copyFileSync(sourcePath, join(destination, "character.glb"));
    const sourceName = basename(sourcePath).replace(/\.glb$/i, "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 80) || "导入角色";
    writeFileSync(join(destination, "character.json"), `${JSON.stringify({ schemaVersion: 1, id: assetId, name: sourceName }, null, 2)}\n`, "utf8");
    petSettings.character3d = normalizeCharacter3DSettings({ ...petSettings.character3d, assetId });
    savePetSettings();
    const status = characterAssetStatus(assetId);
    setCharacter3DStatus(status);
    broadcastPetSettings();
    return { ok: true, detail: "模型已导入，正在加载 3D 角色。", asset: status, settings: getPetSettings() };
  } catch (error) {
    if (destination) rmSync(destination, { recursive: true, force: true });
    console.warn("Unable to import character GLB.", error);
    return { ok: false, detail: "模型导入失败，请检查文件权限或重新选择 GLB。" };
  }
}

function petStyleVideoFiles(folderPath: string): string[] {
  try {
    return readdirSync(folderPath, { withFileTypes: true })
      .filter((item) => {
        if (!item.isFile()) return false;
        const fileName = item.name.toLowerCase();
        const extension = fileName.slice(fileName.lastIndexOf("."));
        return PET_STYLE_VIDEO_EXTENSIONS.includes(extension as typeof PET_STYLE_VIDEO_EXTENSIONS[number]);
      })
      .sort((left, right) => left.name.localeCompare(right.name, "zh-Hans-CN", { sensitivity: "base" }))
      .map((item) => join(folderPath, item.name));
  } catch {
    return [];
  }
}

interface PreparedPetStyleFile {
  importPath: string;
  cleanupPath?: string;
  totalBytes: number;
}

function cleanupPreparedPetStyleFile(file: PreparedPetStyleFile | undefined): void {
  if (!file?.cleanupPath) return;
  try { unlinkSync(file.cleanupPath); } catch { /* best effort cleanup */ }
}

function cleanupPreparedPetStyleFiles(files: Iterable<PreparedPetStyleFile>): void {
  for (const file of files) cleanupPreparedPetStyleFile(file);
}

async function preparePetStyleFile(filePath: string): Promise<{ ok: true; file: PreparedPetStyleFile } | { ok: false; detail: string }> {
  let cleanupPath: string | undefined;
  try {
    const sourceBytes = statSync(filePath).size;
    if (sourceBytes <= 0 || sourceBytes > MAX_PET_STYLE_FILE_BYTES) {
      return { ok: false, detail: "这个宠物视频大小不受支持，请检查导出结果。" };
    }
    const extension = filePath.toLowerCase().slice(filePath.lastIndexOf("."));
    if (extension === ".webm") {
      const validation = validatePetStyleFile(filePath);
      return validation.ok
        ? { ok: true, file: { importPath: filePath, totalBytes: validation.totalBytes } }
        : validation;
    }
    const prepared = await preparePetStyleVideo(filePath, MAX_PET_STYLE_FILE_BYTES);
    if (!prepared.ok) return prepared;
    cleanupPath = prepared.kind === "converted" ? prepared.webmPath : undefined;
    const importPath = prepared.kind === "converted" ? prepared.webmPath : filePath;
    const importBytes = statSync(importPath).size;
    if (importBytes <= 0 || importBytes > MAX_PET_STYLE_FILE_BYTES) {
      if (prepared.kind === "converted") cleanupPreparedPetStyleFile({ importPath, cleanupPath: prepared.webmPath, totalBytes: importBytes });
      return { ok: false, detail: "这个宠物视频转换后的大小超过单项上限 250 MiB，请压缩后再导入。" };
    }
    return {
      ok: true,
      file: {
        importPath,
        cleanupPath: prepared.kind === "converted" ? prepared.webmPath : undefined,
        totalBytes: importBytes,
      },
    };
  } catch {
    if (cleanupPath) cleanupPreparedPetStyleFile({ importPath: cleanupPath, cleanupPath, totalBytes: 0 });
    return { ok: false, detail: "无法读取这个宠物视频，请检查文件是否完整。" };
  }
}

function validatePetStyleFile(filePath: string): { ok: true; totalBytes: number } | { ok: false; detail: string } {
  if (!filePath.toLowerCase().endsWith(".webm")) {
    const detected = basename(filePath).toLowerCase();
    const hint = detected.includes(".") ? `（检测到 ${detected.slice(detected.lastIndexOf("."))}）` : "";
    return { ok: false, detail: `宠物状态需要使用 WebM 或带 Alpha 通道的 MOV 文件${hint}。` };
  }
  const fileSize = statSync(filePath).size;
  if (fileSize <= 0 || fileSize > MAX_PET_STYLE_FILE_BYTES) return { ok: false, detail: "这个宠物视频大小不受支持，请检查导出结果。" };
  return { ok: true, totalBytes: fileSize };
}

async function validatePetStyleFolder(folderPath: string): Promise<{ ok: true; files: PreparedPetStyleFile[]; assignments: ReturnType<typeof mapPetStyleVideoFiles>; states: PetState[]; customStateNames: string[]; totalBytes: number } | { ok: false; detail: string }> {
  if (!existsSync(folderPath) || !statSync(folderPath).isDirectory()) return { ok: false, detail: "请选择包含动作视频的文件夹。" };
  const files: PreparedPetStyleFile[] = [];
  const preparedFiles: PreparedPetStyleFile[] = [];
  const states: PetState[] = [];
  const customStateNames: string[] = [];
  let totalBytes = 0;
  const videoFiles = petStyleVideoFiles(folderPath);
  if (videoFiles.length > MAX_PET_STYLE_STATE_COUNT) {
    return { ok: false, detail: `每套风格最多支持 ${MAX_PET_STYLE_STATE_COUNT} 个状态；文件夹中有 ${videoFiles.length} 个视频，请移除多余文件后再导入。` };
  }
  const assignments = mapPetStyleVideoFiles(videoFiles.map((filePath) => basename(filePath)));
  for (const [index, filePath] of videoFiles.entries()) {
    const validation = await preparePetStyleFile(filePath);
    if (!validation.ok) {
      cleanupPreparedPetStyleFiles(preparedFiles);
      return { ok: false, detail: `${basename(filePath)} ${validation.detail}` };
    }
    totalBytes += validation.file.totalBytes;
    if (totalBytes > MAX_PET_STYLE_TOTAL_BYTES) {
      cleanupPreparedPetStyleFile(validation.file);
      cleanupPreparedPetStyleFiles(preparedFiles);
      return { ok: false, detail: "这套宠物视频总大小超过上限 50 个视频 × 每个 250 MiB（约 12.2 GiB），请压缩视频后再导入。" };
    }
    files.push(validation.file);
    preparedFiles.push(validation.file);
    const assignment = assignments[index];
    if (assignment.state) states.push(assignment.state);
    else if (assignment.customName) customStateNames.push(assignment.customName);
  }
  if (files.length === 0) {
    cleanupPreparedPetStyleFiles(preparedFiles);
    return { ok: false, detail: "未找到受支持的宠物视频。请放入至少一个 WebM 或 MOV 文件，文件名不作要求。" };
  }
  return { ok: true, files, assignments, states, customStateNames, totalBytes };
}

async function importPetStyleFolder(event: Electron.IpcMainInvokeEvent): Promise<PetStyleActionResult> {
  const ownerWindow = BrowserWindow.fromWebContents(event.sender) ?? settingsWindow ?? undefined;
  const result = ownerWindow
    ? await dialog.showOpenDialog(ownerWindow, { title: "导入带 Alpha 通道的宠物视频文件夹", properties: ["openDirectory"] })
    : await dialog.showOpenDialog({ title: "导入带 Alpha 通道的宠物视频文件夹", properties: ["openDirectory"] });
  if (result.canceled || !result.filePaths[0]) return { ok: false, canceled: true, detail: "已取消导入。" };

  const validation = await validatePetStyleFolder(result.filePaths[0]);
  if (!validation.ok) return validation;

  const style: PetStyle = {
    id: `style-${randomUUID()}`,
    name: nextImportedPetStyleName(),
    source: "imported",
    createdAt: new Date().toISOString(),
    configuredStates: validation.states,
    customStates: validation.customStateNames.map((name) => {
      const customId = `custom-${randomUUID()}`;
      return { id: customId, name, fileName: `${customId}.webm`, createdAt: new Date().toISOString() };
    }),
  };
  const destination = petStyleDirectoryPath(style.id);
  let destinationCreated = false;
  let previousPetStyles: PetStyle[] | undefined;
  let settingsPersisted = false;
  let failureDetail = "宠物风格导入失败，请检查文件夹权限或重新导出视频。";
  try {
    await mkdir(petStyleRootPath(), { recursive: true });
    await mkdir(destination);
    destinationCreated = true;
    let customStateIndex = 0;
    for (const [index, file] of validation.files.entries()) {
      const assignment = validation.assignments[index];
      const targetName = assignment.state
        ? PET_STYLE_ACTION_FILES[assignment.state]
        : style.customStates![customStateIndex++].fileName;
      await copyFile(file.importPath, join(destination, targetName));
    }
    previousPetStyles = petSettings.petStyles;
    petSettings.petStyles = normalizePetStyles([...previousPetStyles, style]);
    if (!persistPetSettingsForPetStyleImport()) {
      petSettings.petStyles = previousPetStyles;
      failureDetail = "宠物风格文件已复制，但设置保存失败；已恢复原配置并清理本次导入文件夹。";
      throw new Error("unable to persist imported pet style settings");
    }
    settingsPersisted = true;
    try {
      broadcastPetSettings();
    } catch (error) {
      console.warn("Unable to broadcast imported pet style settings.", error);
    }
    return { ok: true, detail: `宠物风格已导入，共添加 ${validation.states.length + style.customStates!.length} 个状态。文件按名称排序后映射到预设状态，请确认视频确实带有 Alpha 通道，再保存并启用它。`, style, settings: getPetSettings() };
  } catch (error) {
    if (!settingsPersisted && previousPetStyles) petSettings.petStyles = previousPetStyles;
    if (!settingsPersisted && destinationCreated) {
      try { await rm(destination, { recursive: true, force: true }); } catch { /* best effort cleanup */ }
    }
    console.warn("Unable to import pet style.", error);
    return { ok: false, detail: failureDetail };
  } finally {
    cleanupPreparedPetStyleFiles(Object.values(validation.files).filter((file): file is PreparedPetStyleFile => Boolean(file)));
  }
}

function nextImportedPetStyleName(): string {
  const existingNames = new Set(petSettings.petStyles.map((style) => style.name.toLowerCase()));
  let index = 1;
  while (existingNames.has(`导入风格 ${index}`.toLowerCase())) index += 1;
  return `导入风格 ${index}`;
}

function styleWithImportedState(style: PetStyle, state: PetState): PetStyle {
  const configuredStates = Array.from(new Set([...(style.configuredStates ?? []), state]));
  return {
    ...style,
    configuredStates: PET_STATES.filter((item) => configuredStates.includes(item)),
    customStates: style.customStates ?? [],
  };
}

async function importPetStyleState(event: Electron.IpcMainInvokeEvent, rawStyleId: unknown, rawState: unknown): Promise<PetStyleActionResult> {
  const requestedStyleId = typeof rawStyleId === "string" ? rawStyleId.trim() : "";
  const state = isPetState(rawState) ? rawState : undefined;
  const originalStyle = petSettings.petStyles.find((item) => item.id === requestedStyleId);
  if (!originalStyle || !state) return { ok: false, detail: "宠物状态参数无效。" };
  if (isProtectedPetStyle(requestedStyleId)) return { ok: false, detail: "授权风格的动作由商城包管理。" };
  if (isPresetPetStyleSource(originalStyle.source)) {
    return { ok: false, detail: "可通过“添加自定义状态”扩充这套风格的动作。" };
  }

  const ownerWindow = BrowserWindow.fromWebContents(event.sender) ?? settingsWindow ?? undefined;
  const result = ownerWindow
    ? await dialog.showOpenDialog(ownerWindow, { title: `导入${PET_STYLE_STATE_LABELS[state]}视频`, properties: ["openFile"], filters: [{ name: "Alpha 视频", extensions: ["webm", "mov"] }] })
    : await dialog.showOpenDialog({ title: `导入${PET_STYLE_STATE_LABELS[state]}视频`, properties: ["openFile"], filters: [{ name: "Alpha 视频", extensions: ["webm", "mov"] }] });
  if (result.canceled || !result.filePaths[0]) return { ok: false, canceled: true, detail: "已取消导入。" };
  const sourcePath = result.filePaths[0];
  const validation = await preparePetStyleFile(sourcePath);
  if (!validation.ok) return validation;

  const style = originalStyle;
  const destination = petStyleDirectoryPath(style.id);
  try {
    mkdirSync(destination, { recursive: true });
    copyFileSync(validation.file.importPath, join(destination, PET_STYLE_ACTION_FILES[state]));
    const updatedStyle = styleWithImportedState(style, state);
    petSettings.petStyles = normalizePetStyles(petSettings.petStyles.map((item) => item.id === style.id ? updatedStyle : item));
    savePetSettings();
    broadcastPetSettings();
    return { ok: true, detail: `${PET_STYLE_STATE_LABELS[state]}状态已导入。`, style: updatedStyle, settings: getPetSettings() };
  } catch (error) {
    try { unlinkSync(join(destination, PET_STYLE_ACTION_FILES[state])); } catch { /* best effort cleanup */ }
    console.warn("Unable to import pet style state.", error);
    return { ok: false, detail: "宠物状态导入失败，请检查文件权限或重新导出视频。" };
  } finally {
    cleanupPreparedPetStyleFile(validation.file);
  }
}

async function addCustomPetState(event: Electron.IpcMainInvokeEvent, rawStyleId: unknown, rawName: unknown): Promise<PetStyleActionResult> {
  const requestedStyleId = typeof rawStyleId === "string" ? rawStyleId.trim() : "";
  const name = typeof rawName === "string" ? rawName.trim().slice(0, 24) : "";
  const originalStyle = petSettings.petStyles.find((item) => item.id === requestedStyleId);
  if (!originalStyle) return { ok: false, detail: "找不到要编辑的宠物风格，请先选择一套风格。" };
  if (isProtectedPetStyle(requestedStyleId)) return { ok: false, detail: "授权风格的动作由商城包管理。" };
  const stateCount = petStyleStateCount(originalStyle);
  if (stateCount >= MAX_PET_STYLE_STATE_COUNT) {
    return { ok: false, detail: `这套风格已有 ${stateCount} 个状态，已达到上限 ${MAX_PET_STYLE_STATE_COUNT}。请先删除一个自定义状态再添加。` };
  }
  if (!name) return { ok: false, detail: "自定义状态名称无效，请填写一个非空名称。" };
  if ((originalStyle.customStates ?? []).some((state) => state.name.toLowerCase() === name.toLowerCase())) {
    return { ok: false, detail: "这个自定义状态名称已经存在。" };
  }

  const ownerWindow = BrowserWindow.fromWebContents(event.sender) ?? settingsWindow ?? undefined;
  const result = ownerWindow
    ? await dialog.showOpenDialog(ownerWindow, { title: `导入“${name}”状态视频`, properties: ["openFile"], filters: [{ name: "Alpha 视频", extensions: ["webm", "mov"] }] })
    : await dialog.showOpenDialog({ title: `导入“${name}”状态视频`, properties: ["openFile"], filters: [{ name: "Alpha 视频", extensions: ["webm", "mov"] }] });
  if (result.canceled || !result.filePaths[0]) return { ok: false, canceled: true, detail: "已取消导入。" };
  const sourcePath = result.filePaths[0];
  const validation = await preparePetStyleFile(sourcePath);
  if (!validation.ok) return validation;

  const style = originalStyle;
  const customId = `custom-${randomUUID()}`;
  const customState: PetStyleCustomState = {
    id: customId,
    name,
    fileName: `${customId}.webm`,
    createdAt: new Date().toISOString(),
  };
  const destination = petStyleDirectoryPath(style.id);
  try {
    mkdirSync(destination, { recursive: true });
    copyFileSync(validation.file.importPath, join(destination, customState.fileName));
    const updatedStyle: PetStyle = {
      ...style,
      configuredStates: style.configuredStates ?? (isPresetPetStyleSource(style.source) ? [...PET_STATES] : []),
      customStates: [...(style.customStates ?? []), customState],
    };
    petSettings.petStyles = normalizePetStyles(petSettings.petStyles.map((item) => item.id === style.id ? updatedStyle : item));
    savePetSettings();
    broadcastPetSettings();
    return { ok: true, detail: `已添加“${name}”状态。`, style: updatedStyle, settings: getPetSettings() };
  } catch (error) {
    try { unlinkSync(join(destination, customState.fileName)); } catch { /* best effort cleanup */ }
    console.warn("Unable to add custom pet state.", error);
    return { ok: false, detail: "自定义状态添加失败，请检查文件权限或重新导出视频。" };
  } finally {
    cleanupPreparedPetStyleFile(validation.file);
  }
}

function removeCustomPetState(styleId: string, customStateId: string): PetStyleActionResult {
  const style = petSettings.petStyles.find((item) => item.id === styleId);
  const customState = style?.customStates?.find((item) => item.id === customStateId);
  if (!style || !customState) return { ok: false, detail: "找不到这个自定义状态。" };
  if (customState.builtin) return { ok: false, detail: "预设状态不能删除。" };
  try {
    const customFilePath = join(petStyleDirectoryPath(style.id), customState.fileName);
    if (existsSync(customFilePath)) unlinkSync(customFilePath);
    const nextStyle = {
      ...style,
      customStates: style.customStates?.filter((item) => item.id !== customStateId) ?? [],
    };
    petSettings.petStyles = normalizePetStyles(petSettings.petStyles.map((item) => item.id === style.id ? nextStyle : item));
    savePetSettings();
    broadcastPetSettings();
    return { ok: true, detail: `已删除“${customState.name}”状态。`, style: nextStyle, settings: getPetSettings() };
  } catch (error) {
    console.warn("Unable to remove custom pet state.", error);
    return { ok: false, detail: "自定义状态删除失败，请稍后重试。" };
  }
}

function removePetStyle(styleId: string): PetStyleActionResult {
  const style = petSettings.petStyles.find((item) => item.id === styleId);
  if (!style || isPresetPetStyleSource(style.source)) return { ok: false, detail: "只能删除手动导入和商城安装的风格。" };
  try {
    if (isProtectedPetStyle(styleId)) stopProtectedPetPlayback();
    rmSync(petStyleDirectoryPath(style.id), { recursive: true, force: true });
    petSettings.petStyles = petSettings.petStyles.filter((item) => item.id !== style.id);
    if (petSettings.activePetStyleId === style.id) petSettings.activePetStyleId = DEFAULT_PET_STYLE_ID;
    savePetSettings();
    broadcastPetSettings();
    return { ok: true, detail: "宠物风格已删除。", settings: getPetSettings() };
  } catch (error) {
    console.warn("Unable to remove pet style.", error);
    return { ok: false, detail: "宠物风格删除失败，请稍后重试。" };
  }
}

function isPetTheme(value: unknown): value is PetTheme {
  return value === "minimal" || value === "soft" || value === "night";
}

function upsertWeChatAccount(tokenFile: string, preferredDisplayName = ""): WeChatAccount {
  const normalizedTokenFile = tokenFile.trim();
  const session = loadSession(normalizedTokenFile);
  const id = weChatAccountId(normalizedTokenFile);
  const existing = petSettings.wechatAccounts.find((account) => account.id === id || account.tokenFile === normalizedTokenFile);
  const account = {
    id: existing?.id ?? id,
    displayName: existing?.displayName ?? weChatAccountDisplayName(normalizedTokenFile, preferredDisplayName || session?.accountId),
    tokenFile: normalizedTokenFile,
    agentId: existing?.agentId || fallbackAgentId(),
    taskNotificationEnabled: existing?.taskNotificationEnabled ?? false,
    taskNotificationMode: existing?.taskNotificationMode ?? DEFAULT_TASK_NOTIFICATION_MODE,
  };
  // WeChat uses one active Bot session. Keep settings for the same identity;
  // a different login replaces it with the safe defaults above. Session files
  // are external user data and are deliberately not deleted here.
  petSettings.wechatAccounts = [account];
  return account;
}

async function getAgentControllerStatus(): Promise<AgentControllerStatus> {
  const settings = getPetSettings();
  const discovered = await discoverLocalAgents();
  const visibleConfigs = settings.agentConfigs.filter((config) => config.agentCardVisible !== false);
  const configuredAgents = visibleConfigs.map((config) => {
    const commandMatch = discovered.find((item) => item.command?.toLowerCase() === config.command.toLowerCase());
    const providerMatch = discovered.find((item) => item.provider === config.provider);
    const match = commandMatch ?? providerMatch;
    let state: AgentControllerStatus["agents"][number]["state"] = config.enabled ? "configured" : "disabled";
    let detail = config.enabled ? "已配置，尚未完成控制器能力探测" : "已停用";

    if (config.enabled && match?.status === "available") {
      state = "available";
      detail = config.sourceApp === "openclaw"
        ? "命令可用；OpenClaw Gateway 会话适配已启用"
        : config.sourceApp === "dsh"
          ? "命令可用；DeepSeek Harness headless 适配已启用"
          : config.sourceApp === "workbuddy"
            ? "命令可用；CodeBuddy CLI headless 适配已启用（不是 WorkBuddy 桌面应用）"
            : config.provider === "codex"
            ? "命令可用；Codex app-server 主通道，CLI 自动兜底"
            : config.provider === "hermes"
              ? "命令可用；Hermes CLI 失败时使用 CCS API 兜底"
              : "命令可用；本机 Agent 适配已启用";
    } else if (config.enabled && match && match.status !== "available") {
      state = "unavailable";
      detail = match.detail;
    }

    return {
      id: config.id,
      displayName: config.displayName,
      provider: config.provider,
      state,
      detail,
    };
  });
  const primary = configuredAgents.find((agent) => agent.id === settings.activeAgentId) ?? configuredAgents[0];
  const primaryConfig = visibleConfigs.find((config) => config.id === primary?.id);
  const primaryCliAdapter = primaryConfig ? managedCliAdapter(primaryConfig) : null;
  const primaryAccessMode = settings.agentFullAccess ? "danger-full-access" : settings.codexSandboxMode;
  const primaryExecutionDetail = primaryCliAdapter === "dsh"
    ? settings.agentPermissionPolicy === "chat-only"
      ? "DSH headless 仍加载 profile 工具；当前请求强制为只读权限，不能承诺工具已完全禁用"
      : `DSH headless 使用 ${primaryAccessMode} 权限；实际边界由 Harness 的文件系统/沙箱工具执行`
    : primaryCliAdapter === "codebuddy"
      ? settings.agentPermissionPolicy === "chat-only" || primaryAccessMode === "read-only"
        ? "CodeBuddy CLI 使用 --tools 空值禁用内置工具，并运行在应用管理的独立工作目录"
        : primaryAccessMode === "workspace-write"
          ? "CodeBuddy CLI 无法证明仅限工作区写入，此模式下请求会失败关闭；请改用只读或明确选择完全权限"
          : "CodeBuddy CLI 将在应用管理的独立工作目录运行；完全权限会跳过权限提示并可能访问主机范围资源"
      : settings.agentPermissionPolicy === "allow-tools"
        ? (primaryConfig?.ccSwitchCurrentConfig
          ? "工具权限已开启：CC Switch 仅提供当前配置，本次请求将走本机 Agent 适配器"
          : "工具权限已开启：本次请求将走本机 Agent 适配器")
        : "当前为仅聊天：请求走 API 回复，不会调用本机工具或控制电脑";
  const threadSupport: AgentControllerStatus["threadSupport"] = visibleConfigs.map((config) => {
    const commandAvailable = discovered.some((item) => item.command?.toLowerCase() === config.command.toLowerCase() && item.status === "available");
    const supported = commandAvailable && (config.provider === "codex" || config.provider === "claude" || config.provider === "hermes" || config.sourceApp === "openclaw" || config.sourceApp === "dsh" || config.sourceApp === "workbuddy");
    return {
      agentId: config.id,
      state: supported ? "available" : "unavailable",
      detail: config.sourceApp === "openclaw"
        ? "OpenClaw 使用独立 session-key 适配，返回结果不会走普通命令参数"
        : config.sourceApp === "dsh"
          ? "DeepSeek Harness 使用 headless 单次任务，任务文本经 stdin 传入"
          : config.sourceApp === "workbuddy"
            ? "CodeBuddy CLI 使用隔离 headless 单次任务，任务文本经 stdin 传入"
          : config.provider === "codex"
            ? "Codex 使用 app-server，连接失败自动切换 CLI 单次会话"
            : config.provider === "hermes"
            ? "Hermes 使用 CLI，认证失败自动切换 CCS API 配置"
            : config.provider === "claude"
              ? "Claude 使用本机 CLI 适配"
              : "当前 Agent 暂无专用会话适配",
    };
  });

  // 运行通道事实标签：只描述真实策略（Codex 为 app-server 优先、失败 CLI 兜底），
  // 不把 primaryAgentName（如“Codex CLI”卡片名）当成运行通道事实。
  const primaryAgentProvider = primary?.provider ?? "custom";
  const primaryAgentRuntime = primaryConfig?.sourceApp === "openclaw"
    ? "OpenClaw Gateway 会话适配"
    : primaryConfig?.sourceApp === "dsh"
      ? "DeepSeek Harness headless（stdin 任务）"
      : primaryConfig?.sourceApp === "workbuddy"
        ? "CodeBuddy CLI headless（stdin 任务）"
      : primaryAgentProvider === "codex"
        ? "app-server 优先 / CLI 兜底"
        : primaryAgentProvider === "hermes"
          ? "CLI 优先 / CCS API 兜底"
          : primaryAgentProvider === "claude"
            ? "本机 CLI 适配"
            : "自定义命令适配";
  return {
    mode: "read-only",
    primaryAgentId: primary?.id ?? settings.activeAgentId,
    primaryAgentName: primary?.displayName ?? "未配置主 Agent",
    primaryAgentState: primary?.state ?? "unavailable",
    primaryAgentProvider,
    primaryAgentRuntime,
    approvalMode: settings.agentApprovalMode,
    capabilityPolicy: settings.agentCapabilityPolicy,
    agents: configuredAgents,
    threadSupport,
    detail: primaryExecutionDetail,
    updatedAt: Date.now(),
  };
}

function loadPetSettings(): void {
  localPresetPetStyles = loadLocalPresetPetStyles();
  petSettings.petStyles = normalizePetStyles(undefined);
  try {
    const filePath = join(app.getPath("userData"), PET_SETTINGS_FILE);
    if (!existsSync(filePath)) return;
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (!isRecord(parsed)) return;

    const saved = parsed;
    let needsMigration = saved.schemaVersion !== PET_SETTINGS_SCHEMA_VERSION;
    if (isPetTheme(saved.theme)) petSettings.theme = saved.theme;
    else needsMigration = true;
    const petVisualMode = normalizePetVisualMode(saved.petVisualMode);
    petSettings.petVisualMode = petVisualMode;
    needsMigration ||= saved.petVisualMode !== petVisualMode;
    const normalizedCharacter3D = normalizeCharacter3DSettings(saved.character3d);
    petSettings.character3d = normalizedCharacter3D;
    character3dStatus = characterAssetStatus(normalizedCharacter3D.assetId);
    needsMigration ||= JSON.stringify(saved.character3d) !== JSON.stringify(normalizedCharacter3D);
    const boundStyleIds = loadPetStoreBoundStyleIds(join(app.getPath("userData"), PET_STORE_PRODUCT_BINDINGS_FILE));
    petSettings.petStyles = normalizePetStyles(saved.petStyles, (id, source) => source === "cloud" || boundStyleIds.has(id));
    needsMigration ||= JSON.stringify(saved.petStyles) !== JSON.stringify(petSettings.petStyles);
    const savedPetStyleId = typeof saved.activePetStyleId === "string" ? saved.activePetStyleId : DEFAULT_PET_STYLE_ID;
    petSettings.activePetStyleId = petSettings.petStyles.some((style) => style.id === savedPetStyleId)
      ? savedPetStyleId
      : DEFAULT_PET_STYLE_ID;
    needsMigration ||= saved.activePetStyleId !== petSettings.activePetStyleId;
    const normalizedPerception = normalizePetPerceptionSettings(saved.petPerception);
    petSettings.petPerception = normalizedPerception;
    needsMigration ||= JSON.stringify(saved.petPerception) !== JSON.stringify(normalizedPerception);
    const taskNotificationPlatform = normalizeTaskNotificationPlatform(saved.taskNotificationPlatform);
    petSettings.taskNotificationPlatform = taskNotificationPlatform;
    needsMigration ||= saved.taskNotificationPlatform !== taskNotificationPlatform;
    const taskNotificationMode = normalizeTaskNotificationMode(saved.taskNotificationMode);
    petSettings.taskNotificationMode = taskNotificationMode;
    needsMigration ||= saved.taskNotificationMode !== taskNotificationMode;
    const normalizedPetName = normalizeCallName(saved.petName, DEFAULT_PET_NAME);
    const normalizedUserName = normalizeCallName(saved.userName, DEFAULT_USER_NAME);
    petSettings.petName = normalizedPetName;
    petSettings.userName = normalizedUserName;
    needsMigration ||= saved.petName !== normalizedPetName || saved.userName !== normalizedUserName;
    if (typeof saved.alwaysOnTop === "boolean") {
      petSettings.alwaysOnTop = saved.alwaysOnTop;
      keepWindowOnTop = saved.alwaysOnTop;
    }
    if (typeof saved.launchAtStartup === "boolean") petSettings.launchAtStartup = saved.launchAtStartup;
    else needsMigration = true;
    if (typeof saved.showWeChatBubbles === "boolean") petSettings.showWeChatBubbles = saved.showWeChatBubbles;
    if (typeof saved.showThinkingBubbles === "boolean") petSettings.showThinkingBubbles = saved.showThinkingBubbles;
    if (typeof saved.realtimeChatEnabled === "boolean") petSettings.realtimeChatEnabled = saved.realtimeChatEnabled;
    needsMigration ||= saved.realtimeChatEnabled !== petSettings.realtimeChatEnabled;
    if (typeof saved.showBalanceQuota === "boolean") petSettings.showBalanceQuota = saved.showBalanceQuota;
    needsMigration ||= saved.showBalanceQuota !== petSettings.showBalanceQuota;
    // Absent in settings written before this field existed: keep the follow-Provider default
    // rather than treating a missing value as an explicit "off".
    if (typeof saved.balanceQuotaAutoQueryMinutes === "number" && Number.isFinite(saved.balanceQuotaAutoQueryMinutes)) {
      petSettings.balanceQuotaAutoQueryMinutes = normalizeBalanceQuotaAutoQueryMinutes(saved.balanceQuotaAutoQueryMinutes);
    }
    needsMigration ||= saved.balanceQuotaAutoQueryMinutes !== petSettings.balanceQuotaAutoQueryMinutes;
    if (typeof saved.wechatTokenFile === "string") petSettings.wechatTokenFile = saved.wechatTokenFile;
    if (typeof saved.wechatEnabled === "boolean") petSettings.wechatEnabled = saved.wechatEnabled;
    if (typeof saved.screenCaptureDisplayId === "string") petSettings.screenCaptureDisplayId = saved.screenCaptureDisplayId.trim();
    petSettings.wechatAllowedUserIds = normalizeWeChatUserIds(saved.wechatAllowedUserIds);
    if (typeof saved.agentFullAccess === "boolean") petSettings.agentFullAccess = saved.agentFullAccess;
    if (isAgentPermissionPolicy(saved.agentPermissionPolicy)) petSettings.agentPermissionPolicy = saved.agentPermissionPolicy;
    const savedWeChatActiveId = typeof saved.activeWeChatAccountId === "string" ? saved.activeWeChatAccountId : "";
    petSettings.wechatAccounts = normalizeWeChatAccounts(saved.wechatAccounts, savedWeChatActiveId, petSettings.wechatTokenFile);
    if (petSettings.wechatAccounts.length === 0 && petSettings.wechatTokenFile) {
      const migratedAccount = upsertWeChatAccount(petSettings.wechatTokenFile);
      petSettings.activeWeChatAccountId = migratedAccount.id;
    } else if (petSettings.wechatAccounts.length > 0) {
      const savedActiveId = typeof saved.activeWeChatAccountId === "string" ? saved.activeWeChatAccountId : "";
      const activeAccount =
        petSettings.wechatAccounts.find((account) => account.id === savedActiveId) ??
        petSettings.wechatAccounts.find((account) => account.tokenFile === petSettings.wechatTokenFile) ??
        petSettings.wechatAccounts[0];
      petSettings.activeWeChatAccountId = activeAccount.id;
      petSettings.wechatTokenFile = activeAccount.tokenFile;
    }
    needsMigration ||= JSON.stringify(saved.wechatAccounts) !== JSON.stringify(petSettings.wechatAccounts)
      || saved.activeWeChatAccountId !== petSettings.activeWeChatAccountId
      || saved.wechatTokenFile !== petSettings.wechatTokenFile;
    petSettings.qqAccounts = normalizeQQAccounts(saved.qqAccounts);
    const savedActiveQQId = typeof saved.activeQQAccountId === "string" ? saved.activeQQAccountId : "";
    petSettings.activeQQAccountId = petSettings.qqAccounts.find((account) => account.id === savedActiveQQId)?.id
      ?? petSettings.qqAccounts[0]?.id
      ?? "";
    petSettings.feishuAccounts = normalizeFeishuAccounts(saved.feishuAccounts);
    const savedActiveFeishuId = typeof saved.activeFeishuAccountId === "string" ? saved.activeFeishuAccountId : "";
    petSettings.activeFeishuAccountId = petSettings.feishuAccounts.find((account) => account.id === savedActiveFeishuId)?.id
      ?? petSettings.feishuAccounts[0]?.id
      ?? "";
    petSettings.dingtalkAccounts = normalizeDingTalkAccounts(saved.dingtalkAccounts);
    const savedActiveDingTalkId = typeof saved.activeDingTalkAccountId === "string" ? saved.activeDingTalkAccountId : "";
    petSettings.activeDingTalkAccountId = petSettings.dingtalkAccounts.find((account) => account.id === savedActiveDingTalkId)?.id
      ?? petSettings.dingtalkAccounts[0]?.id
      ?? "";
    const agentProvider = normalizeAgentProvider(saved.agentProvider) ?? "claude";
    needsMigration ||= saved.agentProvider !== agentProvider;
    if (Array.isArray(saved.agentConfigs)) {
      const normalizedAgentConfigs = normalizeAgentConfigs(saved.agentConfigs);
      needsMigration ||= saved.agentConfigs.some((candidate) => isRecord(candidate)
        && (Object.prototype.hasOwnProperty.call(candidate, "ccSwitchApiProfiles")
          || Object.prototype.hasOwnProperty.call(candidate, "selectedCcSwitchApiProfileId")));
      const migratedAgentConfigs = migrateLegacyCcSwitchAgentConfigs(normalizedAgentConfigs);
      const canonicalizedAgentConfigs = canonicalizeAgentConfigs(migratedAgentConfigs.configs);
      petSettings.agentConfigs = canonicalizedAgentConfigs.configs;
      needsMigration ||= migratedAgentConfigs.changed || canonicalizedAgentConfigs.changed;
    } else {
      needsMigration = true;
    }
    const activeAgentId = resolveActiveAgentId(saved.activeAgentId, petSettings.agentConfigs, agentProvider);
    petSettings.activeAgentId = activeAgentId;
    const activeAgent = petSettings.agentConfigs.find((config) => config.id === activeAgentId);
    petSettings.agentProvider = activeAgent?.provider ?? agentProvider;
    needsMigration ||= saved.activeAgentId !== activeAgentId || saved.agentProvider !== petSettings.agentProvider;
    petSettings.agentCapabilityPolicy = normalizeAgentCapabilityPolicy(saved.agentCapabilityPolicy);
    petSettings.agentApprovalMode = normalizeAgentApprovalMode(saved.agentApprovalMode);
    petSettings.agentFallbackIds = normalizeAgentFallbackIds(saved.agentFallbackIds, petSettings.agentConfigs, activeAgentId);
    needsMigration ||= JSON.stringify(saved.agentCapabilityPolicy) !== JSON.stringify(petSettings.agentCapabilityPolicy)
      || saved.agentApprovalMode !== petSettings.agentApprovalMode
      || JSON.stringify(saved.agentFallbackIds) !== JSON.stringify(petSettings.agentFallbackIds);
    if (typeof saved.ccSwitchSyncEnabled === "boolean") petSettings.ccSwitchSyncEnabled = saved.ccSwitchSyncEnabled;
    needsMigration ||= saved.ccSwitchSyncEnabled !== petSettings.ccSwitchSyncEnabled;
    const normalizedZeroToken = normalizeZeroTokenSettings(saved.zeroToken);
    petSettings.zeroToken = normalizedZeroToken;
    needsMigration ||= JSON.stringify(saved.zeroToken) !== JSON.stringify(normalizedZeroToken);
    if (typeof saved.saveChatHistory === "boolean") petSettings.saveChatHistory = saved.saveChatHistory;
    if (typeof saved.autoMemory === "boolean") petSettings.autoMemory = saved.autoMemory;
    else needsMigration = true;
    const codexSandboxMode = normalizeCodexSandboxMode(saved.codexSandboxMode);
    if (codexSandboxMode) {
      petSettings.codexSandboxMode = codexSandboxMode;
      needsMigration ||= saved.codexSandboxMode !== codexSandboxMode;
    }
    needsMigration ||= saved.agentFullAccess !== petSettings.agentFullAccess;
    needsMigration ||= applyAgentFullAccessPolicy();
    needsMigration ||= normalizeBotAgentBindings();
    needsMigration ||= migrateLegacyBotTaskNotificationSettings(saved);

    if (needsMigration) savePetSettings();
  } catch (error) {
    console.warn("Unable to load pet settings; using defaults.", error);
  }
}

function localAgentMatchesDiscovery(config: AgentConfig, discovered: LocalAgentInfo): boolean {
  if (config.source !== "builtin" && config.source !== "discovered") return false;
  if (config.sourceApp && discovered.sourceApp && config.sourceApp === discovered.sourceApp) return true;
  if (config.source === "builtin" && config.provider && discovered.provider === config.provider) return true;
  return Boolean(config.command && discovered.command && config.command.toLowerCase() === discovered.command.toLowerCase());
}

async function reconcileLocalAgentRegistry(): Promise<void> {
  const discovered = await discoverLocalAgents();
  let changed = false;
  const nextConfigs = petSettings.agentConfigs.map((config) => {
    const match = discovered.find((candidate) => localAgentMatchesDiscovery(config, candidate));
    if (!match || config.source === "manual") return config;
    const shouldHide = match.status === "not-installed" || match.status === "desktop-only";
    if (shouldHide && config.agentCardVisible !== false) {
      changed = true;
      return { ...config, agentCardVisible: false };
    }
    return config;
  });
  const canonicalized = canonicalizeAgentConfigs(nextConfigs);
  const finalConfigs = canonicalized.configs;
  const activeAgentId = resolveActiveAgentId(petSettings.activeAgentId, finalConfigs, petSettings.agentProvider);
  const activeAgent = finalConfigs.find((config) => config.id === activeAgentId);
  const fallbackIds = normalizeAgentFallbackIds(petSettings.agentFallbackIds, finalConfigs, activeAgentId);
  changed ||= activeAgentId !== petSettings.activeAgentId
    || activeAgent?.provider !== petSettings.agentProvider
    || JSON.stringify(fallbackIds) !== JSON.stringify(petSettings.agentFallbackIds)
    || canonicalized.changed;
  petSettings.agentConfigs = finalConfigs;
  petSettings.activeAgentId = activeAgentId;
  petSettings.agentProvider = activeAgent?.provider ?? petSettings.agentProvider;
  petSettings.agentFallbackIds = fallbackIds;
  if (changed) {
    savePetSettings();
    broadcastPetSettings();
  }
}

function ccSwitchProfileMatchesConfig(profile: CcSwitchAgentProfile, config: AgentConfig): boolean {
  if (config.source === "cc-switch") return false;
  if (config.sourceApp && config.sourceApp === profile.app) return true;
  const normalizedCommand = config.command.trim().toLowerCase();
  if (profile.app === "claude-code" && config.provider === "claude" && (config.id === "claude" || normalizedCommand === "claude")) return true;
  if (profile.app === "codex" && config.provider === "codex" && (config.id === "codex" || normalizedCommand === "codex")) return true;
  if (profile.app === "hermes" && config.provider === "hermes" && (config.id === "hermes" || normalizedCommand === "hermes")) return true;
  return false;
}

function ccSwitchCurrentConfigKey(config: CcSwitchCurrentConfig | undefined): string {
  if (!config) return "";
  return JSON.stringify({ ...config, lastSyncedAt: 0 });
}

function bindCcSwitchProfiles(sourceIds?: string[]): CcSwitchImportResult {
  if (petSettings.zeroToken.enabled) {
    return { ok: false, detail: "Zero Token 模式已启用，CCS 导入暂时不可用；关闭后可恢复", boundCount: 0, skippedCount: 0 };
  }
  if (!petSettings.ccSwitchSyncEnabled) {
    return { ok: false, detail: "CC Switch 当前配置引用已关闭", boundCount: 0, skippedCount: 0 };
  }

  const profiles = readCcSwitchProfilesCached();
  const requestedIds = sourceIds && sourceIds.length > 0 ? new Set(sourceIds) : null;
  const selectedProfiles = requestedIds
    ? profiles.filter((profile) => requestedIds.has(profile.sourceId))
    : profiles;
  if (selectedProfiles.length === 0) {
    return { ok: false, detail: "未发现可匹配的 CC Switch Agent 配置", boundCount: 0, skippedCount: requestedIds?.size ?? 0 };
  }

  let boundCount = 0;
  let changed = false;
  const nextConfigs = petSettings.agentConfigs.map((config) => ({ ...config }));
  for (const profile of selectedProfiles) {
    const configIndex = nextConfigs.findIndex((config) => ccSwitchProfileMatchesConfig(profile, config));
    if (configIndex < 0) continue;
    const config = nextConfigs[configIndex];
    const current = profile.currentConfig;
    const stableCurrent = current && ccSwitchCurrentConfigKey(config.ccSwitchCurrentConfig) === ccSwitchCurrentConfigKey(current)
      ? { ...current, lastSyncedAt: config.ccSwitchCurrentConfig?.lastSyncedAt ?? current.lastSyncedAt }
      : current ?? undefined;
    const nextConfig: AgentConfig = {
      ...config,
      sourceApp: config.sourceApp ?? profile.app,
      providerName: stableCurrent?.providerName ?? null,
      model: stableCurrent?.model ?? null,
      baseUrlHost: stableCurrent?.baseUrlHost ?? null,
      iconKey: stableCurrent?.iconKey ?? config.iconKey,
      iconColor: stableCurrent?.iconColor ?? config.iconColor ?? null,
      modelIconKey: stableCurrent?.modelIconKey ?? null,
      syncState: stableCurrent ? "synced" : "unavailable",
      executionSupport: stableCurrent?.executionSupport ?? config.executionSupport ?? "supported",
      ccSwitchCurrentConfig: stableCurrent,
    };
    if (JSON.stringify(config) !== JSON.stringify(nextConfig)) {
      nextConfigs[configIndex] = nextConfig;
      changed = true;
    }
    boundCount += 1;
  }

  if (!requestedIds) {
    const profileApps = new Set(profiles.map((profile) => profile.app));
    for (let index = 0; index < nextConfigs.length; index += 1) {
      const config = nextConfigs[index];
      if (!config.ccSwitchCurrentConfig || !config.sourceApp || profileApps.has(config.sourceApp)) continue;
      nextConfigs[index] = {
        ...config,
        providerName: null,
        model: null,
        baseUrlHost: null,
        syncState: "unavailable",
        ccSwitchCurrentConfig: undefined,
      };
      changed = true;
    }
  }

  if (changed) {
    petSettings.agentConfigs = canonicalizeAgentConfigs(normalizeAgentConfigs(nextConfigs)).configs;
    petSettings.activeAgentId = resolveActiveAgentId(petSettings.activeAgentId, petSettings.agentConfigs, petSettings.agentProvider);
    petSettings.agentProvider = petSettings.agentConfigs.find((config) => config.id === petSettings.activeAgentId)?.provider ?? petSettings.agentProvider;
    petSettings.agentFallbackIds = normalizeAgentFallbackIds(petSettings.agentFallbackIds, petSettings.agentConfigs, petSettings.activeAgentId);
    savePetSettings();
    broadcastPetSettings();
  }

  return {
    ok: boundCount > 0,
    detail: boundCount > 0
      ? `已将 ${boundCount} 个 CC Switch 当前配置绑定到本机 Agent；未匹配的 CCS 项未创建卡片`
      : "没有匹配到本机 Agent；CCS-only 配置不会创建 Penguin 卡片",
    boundCount,
    skippedCount: Math.max(0, selectedProfiles.length - boundCount),
  };
}

function savePetSettings(): void {
  try {
    const filePath = join(app.getPath("userData"), PET_SETTINGS_FILE);
    writeFileSync(
      filePath,
      `${JSON.stringify({ schemaVersion: PET_SETTINGS_SCHEMA_VERSION, ...getPetSettings() }, null, 2)}\n`,
      "utf8",
    );
  } catch (error) {
    console.warn("Unable to save pet settings.", error);
  }
}

function persistPetSettingsForPetStyleImport(): boolean {
  const filePath = join(app.getPath("userData"), PET_SETTINGS_FILE);
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(
      tempPath,
      `${JSON.stringify({ schemaVersion: PET_SETTINGS_SCHEMA_VERSION, ...getPetSettings() }, null, 2)}\n`,
      "utf8",
    );
    renameSync(tempPath, filePath);
    return true;
  } catch (error) {
    try { unlinkSync(tempPath); } catch { /* best effort cleanup */ }
    console.warn("Unable to persist pet settings for imported pet style.", error);
    return false;
  }
}

function getPetSettings(): PetSettings {
  return { ...petSettings, alwaysOnTop: keepWindowOnTop };
}

type LaunchAtStartupLoginItemOptions = Pick<Electron.Settings, "path" | "args">;

let developmentLaunchAtStartupMigrationError: string | null = null;
let developmentWshAvailable: boolean | null = null;

function quoteWindowsStartupPath(path: string): string {
  return /\s/.test(path) ? `"${path}"` : path;
}

function findWindowsLoginItem(status: Electron.LoginItemSettings, options?: LaunchAtStartupLoginItemOptions): Electron.LaunchItems | undefined {
  // Electron returns the positional arguments of the parsed Windows command line.
  const args = options?.args
    ?.filter((arg) => arg !== "//B" && arg !== "//NoLogo" && arg !== "--prefix")
    .map((arg) => arg.replace(/^"(.*)"$/, "$1")) ?? [];
  return status.launchItems.find((item) => item.scope === "user"
    && item.args.length === args.length && item.args.every((arg, index) => arg === args[index]));
}

function isLoginItemEnabled(status: Electron.LoginItemSettings, options?: LaunchAtStartupLoginItemOptions): boolean {
  return status.openAtLogin && (process.platform !== "win32" || findWindowsLoginItem(status, options)?.enabled === true);
}

function getDevelopmentLaunchAtStartupLoginItemOptions(
  requireWshAvailable = true,
  quotePaths = true,
): LaunchAtStartupLoginItemOptions | undefined {
  if (isPackagedApp || process.platform !== "win32") return undefined;

  const nodePath = process.env.npm_node_execpath;
  const npmCliPath = process.env.npm_execpath;
  const projectRoot = app.getAppPath();
  const startupScript = join(projectRoot, "scripts", "dev-autostart.vbs");
  const windowsRoot = process.env.WINDIR ?? process.env.SystemRoot ?? "C:\\Windows";
  const wscriptPath = join(windowsRoot, "System32", "wscript.exe");
  if (!nodePath || !npmCliPath) return undefined;
  if (requireWshAvailable) {
    if (!existsSync(startupScript) || !existsSync(wscriptPath)) return undefined;
    if (developmentWshAvailable === null) {
      const probe = spawnSync(wscriptPath, ["//B", "//NoLogo", startupScript, "--probe"], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 3_000,
      });
      developmentWshAvailable = !probe.error && probe.status === 0;
    }
    if (!developmentWshAvailable) return undefined;
  }

  const paths = [startupScript, nodePath, npmCliPath, projectRoot];
  return {
    path: quotePaths ? quoteWindowsStartupPath(wscriptPath) : wscriptPath,
    args: ["//B", "//NoLogo", ...paths.map((path) => quotePaths ? quoteWindowsStartupPath(path) : path)],
  };
}

function getLegacyDevelopmentLaunchAtStartupLoginItemOptions(): LaunchAtStartupLoginItemOptions | undefined {
  if (isPackagedApp || process.platform !== "win32") return undefined;
  const nodePath = process.env.npm_node_execpath;
  const npmCliPath = process.env.npm_execpath;
  if (!nodePath || !npmCliPath) return undefined;
  return { path: nodePath, args: [npmCliPath, "--prefix", app.getAppPath(), "run", "dev"] };
}

function getLaunchAtStartupLoginItemOptions(): LaunchAtStartupLoginItemOptions | undefined {
  if (!isPackagedApp) return getDevelopmentLaunchAtStartupLoginItemOptions();
  const portableExecutable = process.platform === "win32" && process.env.PORTABLE_EXECUTABLE_FILE;
  return portableExecutable ? { path: quoteWindowsStartupPath(portableExecutable) } : undefined;
}

function readRegisteredDevelopmentLoginItem() {
  const candidates = [
    getDevelopmentLaunchAtStartupLoginItemOptions(false),
    getLegacyDevelopmentLaunchAtStartupLoginItemOptions(),
    getDevelopmentLaunchAtStartupLoginItemOptions(false, false),
  ];
  for (const options of candidates) {
    if (!options) continue;
    const status = app.getLoginItemSettings(options);
    if (status.openAtLogin) return { options, status };
  }
  return undefined;
}

function migrateLegacyDevelopmentLaunchAtStartup(): void {
  if (isPackagedApp || process.platform !== "win32") return;
  let restore: Electron.Settings | undefined;
  try {
    const previous = readRegisteredDevelopmentLoginItem();
    if (!previous) return;
    const replacementOptions = getDevelopmentLaunchAtStartupLoginItemOptions();
    if (!replacementOptions) {
      throw new Error("The hidden development startup launcher is unavailable.");
    }
    if (app.getLoginItemSettings(replacementOptions).openAtLogin) return;

    // Electron uses the same registry value for both commands, so replace it in place.
    const enabled = findWindowsLoginItem(previous.status, previous.options)?.enabled
      ?? petSettings.launchAtStartup;
    restore = { ...previous.options, openAtLogin: true, enabled };
    app.setLoginItemSettings({ ...replacementOptions, openAtLogin: true, enabled });
    const replacementStatus = app.getLoginItemSettings(replacementOptions);
    if (!replacementStatus.openAtLogin || isLoginItemEnabled(replacementStatus, replacementOptions) !== enabled) {
      throw new Error("Windows did not confirm the hidden development login item.");
    }
  } catch (error) {
    try {
      if (restore && !app.getLoginItemSettings(restore).openAtLogin) app.setLoginItemSettings(restore);
    } catch (rollbackError) {
      console.warn("Unable to roll back a partial development login item migration.", rollbackError);
    }
    developmentLaunchAtStartupMigrationError = "\u65e7\u7248\u5f00\u53d1\u81ea\u542f\u52a8\u8fc1\u79fb\u5931\u8d25\uff1b\u5df2\u4fdd\u7559\u539f\u542f\u52a8\u9879\u548c\u8bbe\u7f6e\uff0c\u8bf7\u68c0\u67e5 Windows Script Host\u3002";
    console.warn("Unable to migrate the legacy development login item.", error);
  }
}

function launchAtStartupSupported(): boolean {
  return isPackagedApp && (process.platform === "win32" || process.platform === "darwin")
    || !isPackagedApp && process.platform === "win32" && getDevelopmentLaunchAtStartupLoginItemOptions() !== undefined;
}

function getLaunchAtStartupStatus(): LaunchAtStartupStatus {
  if (developmentLaunchAtStartupMigrationError) {
    try {
      if (readRegisteredDevelopmentLoginItem()) {
        return { ok: true, supported: true, enabled: true, detail: "开发启动项迁移未完成；关闭此开关可移除旧项和新项，检查 WSH 后再开启自启动。" };
      }
    } catch {
      return { ok: true, supported: true, enabled: true, detail: "无法读取开发启动项状态；可关闭此开关重试清理。" };
    }
    return { ok: false, supported: false, enabled: false, detail: developmentLaunchAtStartupMigrationError };
  }
  if (!launchAtStartupSupported()) {
    const isUnsupportedDevelopmentWindows = !isPackagedApp && process.platform === "win32";
    let detail = "当前系统暂不支持开机启动设置。";
    if (isUnsupportedDevelopmentWindows) {
      const projectRoot = app.getAppPath();
      const startupScript = join(projectRoot, "scripts", "dev-autostart.vbs");
      const windowsRoot = process.env.WINDIR ?? process.env.SystemRoot ?? "C:\\Windows";
      const wscriptPath = join(windowsRoot, "System32", "wscript.exe");
      detail = !process.env.npm_node_execpath || !process.env.npm_execpath
        ? "请从项目环境运行 npm run dev 后再设置开发版开机自启动。"
        : !existsSync(startupScript)
          ? "开发版隐藏启动脚本缺失，请恢复 scripts/dev-autostart.vbs。"
          : !existsSync(wscriptPath) || developmentWshAvailable === false
            ? "Windows Script Host 不可用；启用 WSH 后请重启桌宠，或联系管理员。"
            : "开发版开机自启动当前不可用，请检查启动环境。";
    } else if (!isPackagedApp) {
      detail = "开发模式下不支持该系统的开机自启动。";
    }
    const preserveUnverifiedDevelopmentPreference = isUnsupportedDevelopmentWindows && petSettings.launchAtStartup;
    return { ok: !preserveUnverifiedDevelopmentPreference, supported: false, enabled: false, detail };
  }
  try {
    const options = getLaunchAtStartupLoginItemOptions();
    const loginItem = app.getLoginItemSettings(options);
    const enabled = isLoginItemEnabled(loginItem, options);
    const detail = enabled ? "已设置为开机启动。"
      : loginItem.openAtLogin && process.platform === "win32" ? "Windows 已禁用此启动项。"
        : "尚未设置开机启动。";
    return { ok: true, supported: true, enabled, detail };
  } catch (error) {
    console.warn("Unable to read login item settings.", error);
    return { ok: false, supported: true, enabled: false, detail: "读取开机启动状态失败。" };
  }
}

function setLaunchAtStartup(enabled: boolean): LaunchAtStartupStatus {
  if (developmentLaunchAtStartupMigrationError && !enabled) {
    try {
      const registered = readRegisteredDevelopmentLoginItem();
      if (registered) app.setLoginItemSettings({ ...registered.options, openAtLogin: false });
      if (readRegisteredDevelopmentLoginItem()) {
        return { ok: false, supported: true, enabled: true, detail: "Windows 未确认旧项和新项都已关闭，请重试。" };
      }
      developmentLaunchAtStartupMigrationError = null;
      petSettings.launchAtStartup = false;
      savePetSettings();
      broadcastPetSettings();
      return getLaunchAtStartupStatus();
    } catch (error) {
      console.warn("Unable to remove both development login items after migration failure.", error);
      return { ok: false, supported: true, enabled: true, detail: "无法确认旧项和新项都已关闭，请检查 Windows 启动项权限后重试。" };
    }
  }
  if (!launchAtStartupSupported()) {
    const legacyOptions = !enabled ? getLegacyDevelopmentLaunchAtStartupLoginItemOptions() : undefined;
    if (!legacyOptions) return getLaunchAtStartupStatus();
    try {
      if (app.getLoginItemSettings(legacyOptions).openAtLogin) {
        app.setLoginItemSettings({ ...legacyOptions, openAtLogin: false });
        if (app.getLoginItemSettings(legacyOptions).openAtLogin) {
          return { ok: false, supported: true, enabled: true, detail: "Windows 未确认旧开发启动项已关闭，请重试。" };
        }
      }
      developmentLaunchAtStartupMigrationError = null;
      petSettings.launchAtStartup = false;
      savePetSettings();
      broadcastPetSettings();
      return getLaunchAtStartupStatus();
    } catch (error) {
      console.warn("Unable to remove the legacy development login item.", error);
      return { ok: false, supported: true, enabled: true, detail: "无法关闭旧开发启动项，请检查 Windows 启动项权限。" };
    }
  }
  try {
    const options = getLaunchAtStartupLoginItemOptions();
    if (enabled || process.platform !== "win32" || app.getLoginItemSettings(options).openAtLogin) {
      app.setLoginItemSettings({ ...options, openAtLogin: enabled });
    }
    const status = getLaunchAtStartupStatus();
    const registered = process.platform === "win32" && app.getLoginItemSettings(options).openAtLogin;
    if (!status.ok || status.enabled !== enabled || (!enabled && registered)) {
      return { ...status, ok: false, detail: status.ok ? "系统未确认开机启动设置已生效。" : status.detail };
    }
    petSettings.launchAtStartup = status.enabled;
    savePetSettings();
    broadcastPetSettings();
    return status;
  } catch (error) {
    console.warn("Unable to change login item settings.", error);
    return { ok: false, supported: true, enabled: petSettings.launchAtStartup, detail: "设置开机启动失败，请检查系统启动项权限后重试。" };
  }
}

async function getScreenCaptureFollowStatus(rawAgentId?: unknown): Promise<AgentWindowFollowStatus> {
  const settings = getPetSettings();
  const requestedId = typeof rawAgentId === "string" ? rawAgentId.trim() : "";
  const config = settings.agentConfigs.find((item) => item.id === requestedId)
    ?? settings.agentConfigs.find((item) => item.id === settings.activeAgentId)
    ?? settings.agentConfigs[0];
  if (config && agentWindowTracker) agentWindowTracker.setConfigs(settings.agentConfigs);
  const topology = readDisplayTopology(screen);
  const snapshot = config ? agentWindowTracker?.getCachedSnapshot(config.id) ?? null : null;
  const currentSnapshot = snapshot
    && snapshot.topologyFingerprint === topology.fingerprint
    && snapshot.topologyEpoch === topology.epoch
    && Date.now() - snapshot.updatedAt <= 5_000
    && snapshot.source === "native-window"
    && snapshot.visible
    && !snapshot.minimized
    ? snapshot
    : null;
  const preferredDisplayId = settings.screenCaptureDisplayId.trim();
  const target = selectDisplayCaptureTarget({
    topology,
    preferredDisplayId,
    agentWindowDisplayId: currentSnapshot?.displayId ?? null,
  });
  return {
    agentId: config?.id ?? "",
    agentName: config?.displayName ?? "当前 Agent",
    displayCount: topology.displayCount,
    mode: topology.mode,
    primaryDisplayId: topology.primaryDisplayId,
    preferredDisplayId,
    targetDisplayId: target?.display.id ?? "",
    targetSource: target?.source ?? "unresolved",
    targetAvailable: Boolean(target),
    targetUnavailableReason: preferredDisplayId && !target
      ? "The explicitly selected display is unavailable. Choose an active display."
      : !target && topology.mode === "extended"
        ? "Choose a display or make one supported Agent window uniquely visible."
        : "",
    displays: topology.displays,
    updatedAt: topology.observedAt,
  };
}

function isTrustedAppWindowSender(sender: Electron.WebContents): boolean {
  const ownerWindow = BrowserWindow.fromWebContents(sender);
  return Boolean(ownerWindow && (ownerWindow === mainWindow || ownerWindow === settingsWindow));
}

function ensureAgentBridgeCredentials(): { token: string; tokenFile?: string } {
  const tokenFile = join(app.getPath("userData"), AGENT_BRIDGE_TOKEN_FILE);
  let token = "";
  try {
    token = readFileSync(tokenFile, "utf8").trim();
  } catch {
    // The first launch has no token file yet.
  }
  if (!/^[a-f0-9]{64}$/i.test(token)) {
    token = randomBytes(32).toString("hex");
    try {
      writeFileSync(tokenFile, `${token}\n`, { encoding: "utf8", mode: 0o600 });
    } catch (error) {
      console.warn("Unable to persist Agent bridge token; using an in-memory token for this launch.", error);
      return { token };
    }
  }
  try {
    chmodSync(tokenFile, 0o600);
  } catch {
    // Windows ACLs are inherited from the user-data directory; chmod is best effort.
  }
  return { token, tokenFile };
}

function managedDataFilePaths(): string[] {
  const userDataPath = app.getPath("userData");
  return [
    ...MANAGED_DATA_FILE_NAMES.flatMap((fileName) => [join(userDataPath, fileName), join(userDataPath, `${fileName}.tmp`)]),
    join(userDataPath, "memory"),
    // Older installs may still have records included in explicit managed-data deletion.
    join(userDataPath, "project-progress"),
    join(userDataPath, "project-hub"),
    join(userDataPath, "project-hub-review-workspace"),
    petStyleRootPath(),
    join(userDataPath, PROTECTED_PLAYBACK_OWNER_FILE),
  ];
}

function countManagedDataFiles(filePath: string): number {
  if (!existsSync(filePath)) return 0;
  try {
    if (!statSync(filePath).isDirectory()) return 1;
    return readdirSync(filePath, { withFileTypes: true }).reduce(
      (count, entry) => count + countManagedDataFiles(join(filePath, entry.name)),
      0,
    );
  } catch {
    return 0;
  }
}

function copyManagedDataPath(source: string, backup: string): void {
  if (statSync(source).isDirectory()) cpSync(source, backup, { recursive: true });
  else copyFileSync(source, backup);
}

function removeManagedDataPath(source: string): void {
  if (statSync(source).isDirectory()) rmSync(source, { recursive: true, force: true });
  else unlinkSync(source);
}

function emptyChatHistorySummary(): ChatHistorySummary {
  return { conversationCount: 0, messageCount: 0, lastTimestamp: null, providers: [] };
}

function buildLocalDataSummary(): LocalDataSummary {
  const userDataPath = app.getPath("userData");
  const channelHistoryFile = join(userDataPath, "channel-history.json");
  const wechatHistoryFile = join(userDataPath, "wechat-history.json");
  const wechatCredentialsFile = join(userDataPath, "wechat-credentials.json");
  const qqCredentialsFile = join(userDataPath, "qq-credentials.json");
  const feishuCredentialsFile = join(userDataPath, "feishu-credentials.json");
  const dingtalkCredentialsFile = join(userDataPath, "dingtalk-credentials.json");
  const wechatEventsFile = join(userDataPath, "wechat-events.jsonl");
  const managedDataFileCount = managedDataFilePaths().reduce((count, filePath) => count + countManagedDataFiles(filePath), 0);
  const channelSummary = channelHistory?.summary() ?? emptyChatHistorySummary();
  const wechatSummary = weChatBridge?.getChatHistorySummary() ?? emptyChatHistorySummary();
  return {
    managedDataFileCount,
    settingsFilePresent: existsSync(join(userDataPath, PET_SETTINGS_FILE)),
    history: {
      channel: channelSummary,
      wechat: wechatSummary,
      byPlatform: {
        wechat: wechatSummary,
        qq: channelHistory?.summaryForKeyPrefix("qq") ?? emptyChatHistorySummary(),
        feishu: channelHistory?.summaryForKeyPrefix("feishu") ?? emptyChatHistorySummary(),
        dingtalk: channelHistory?.summaryForKeyPrefix("dingtalk") ?? emptyChatHistorySummary(),
      },
      channelFilePresent: existsSync(channelHistoryFile),
      wechatFilePresent: existsSync(wechatHistoryFile),
    },
    credentials: {
      wechatFilePresent: existsSync(wechatCredentialsFile),
      qqFilePresent: existsSync(qqCredentialsFile),
      feishuFilePresent: existsSync(feishuCredentialsFile),
      dingtalkFilePresent: existsSync(dingtalkCredentialsFile),
      systemEncryptionAvailable: Boolean(qqCredentialStore?.available || feishuCredentialStore?.available || dingtalkCredentialStore?.available || weChatBridge?.isCredentialStoreAvailable()),
    },
    eventLogs: {
      wechatFilePresent: existsSync(wechatEventsFile),
    },
    configuredBotAccountCounts: {
      wechat: Math.max(petSettings.wechatAccounts.length, petSettings.wechatTokenFile.trim() ? 1 : 0),
      qq: petSettings.qqAccounts.length,
      dingtalk: petSettings.dingtalkAccounts.length,
      feishu: petSettings.feishuAccounts.length,
    },
    externalFiles: {
      configuredWeChatSessionCount: petSettings.wechatAccounts.filter((account) => Boolean(account.tokenFile.trim())).length,
    },
    memory: memoryStore?.summary(),
  };
}

async function stopChannelsForDataReset(): Promise<void> {
  await weChatBridge?.stop();
  qqQrLoginManager.cancel();
  feishuQrLoginManager.cancel();
  await Promise.all([...qqChannelAdapters.values()].map((adapter) => adapter.stop().catch(() => undefined)));
  await Promise.all([...feishuChannelAdapters.values()].map((adapter) => adapter.stop().catch(() => undefined)));
  await Promise.all([...dingtalkChannelAdapters.values()].map((adapter) => adapter.stop().catch(() => undefined)));
}

async function deleteManagedData(): Promise<LocalDataActionResult> {
  if (dataDeletionInProgress) return { ok: false, detail: "数据清理正在进行，请稍候。" };
  if (channelReplyQueues.size > 0 || weChatBridge?.hasPendingReplies) {
    return { ok: false, detail: "当前仍有消息正在处理，请等待回复完成后再清理数据。" };
  }

  dataDeletionInProgress = true;
  stopProtectedPetPlayback();
  await projectHubRuntime?.suspend();
  const sources = managedDataFilePaths().filter((filePath) => existsSync(filePath));
  if (sources.length === 0) {
    dataDeletionInProgress = false;
    projectHubRuntime?.reset();
    return { ok: true, detail: "没有发现可删除的应用托管数据。", summary: buildLocalDataSummary() };
  }

  const stagingDir = join(app.getPath("temp"), `penguin-delete-${Date.now()}`);
  const staged = sources.map((source) => ({ source, backup: join(stagingDir, `${sources.indexOf(source)}-${basename(source)}`) }));
  try {
    await stopChannelsForDataReset();
    memoryStore?.close();
    memoryStore = null;
    memoryRetriever = null;
    memoryObserver = null;
    mkdirSync(stagingDir, { recursive: true });
    for (const item of staged) copyManagedDataPath(item.source, item.backup);
    for (const item of staged) {
      if (existsSync(item.source)) removeManagedDataPath(item.source);
    }
    projectHubRuntime?.reset();
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch (cleanupError) {
      console.warn("Managed-data staging cleanup is pending.", cleanupError);
    }
    dataDeletionInProgress = false;
    setTimeout(() => {
      app.relaunch();
      app.quit();
    }, 250);
    return { ok: true, detail: "应用托管数据已删除，应用即将重启；外部微信会话文件和 Agent 登录状态未删除。" };
  } catch (error) {
    for (const item of staged) {
      try {
        if (existsSync(item.backup) && !existsSync(item.source)) copyManagedDataPath(item.backup, item.source);
      } catch {
        // Keep attempting the remaining files so the caller receives a complete failure state.
      }
    }
    try {
      rmSync(stagingDir, { recursive: true, force: true });
    } catch (cleanupError) {
      console.warn("Unable to remove managed-data rollback staging.", cleanupError);
    }
    dataDeletionInProgress = false;
    console.warn("Unable to delete managed data; attempted rollback.", error);
    projectHubRuntime?.reset();
    if (!memoryStore) {
      try {
        memoryStore = new MemoryStore({ userDataPath: app.getPath("userData") });
        memoryRetriever = new MemoryRetriever(memoryStore);
        memoryObserver = new MemoryObserver(memoryStore);
      } catch { /* keep the rollback result actionable */ }
    }
    return { ok: false, detail: "应用托管数据清理失败，已尝试恢复原文件，请稍后重试。", summary: buildLocalDataSummary() };
  }
}

function isAgentProvider(value: unknown): value is AgentProvider {
  return value === "claude" || value === "codex" || value === "hermes" || value === "custom";
}

function normalizeAgentProvider(value: unknown): AgentProvider | undefined {
  if (isAgentProvider(value)) return value;
  if (typeof value !== "string") return undefined;

  const normalized = value.trim().toLowerCase().replace(/[_\s]+/g, "-");
  if (normalized === "claude" || normalized === "claude-code" || normalized === "claude-cli") return "claude";
  if (normalized === "codex" || normalized === "codex-cli") return "codex";
  if (normalized === "hermes" || normalized === "hermes-agent" || normalized === "hermes-cli") return "hermes";
  if (normalized === "custom" || normalized === "custom-agent") return "custom";
  return undefined;
}

function isCodexSandboxMode(value: unknown): value is CodexSandboxMode {
  return value === "read-only" || value === "workspace-write" || value === "danger-full-access";
}

function normalizeCodexSandboxMode(value: unknown): CodexSandboxMode | undefined {
  if (isCodexSandboxMode(value)) return value;
  if (typeof value !== "string") return undefined;

  const normalized = value.trim().toLowerCase().replace(/[_\s]+/g, "-");
  if (normalized === "read-only" || normalized === "readonly") return "read-only";
  if (normalized === "workspace-write" || normalized === "workspacewrite") return "workspace-write";
  if (normalized === "danger-full-access" || normalized === "dangerfullaccess") return "danger-full-access";
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function broadcastPetSettings(): void {
  const settings = getPetSettings();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("settings:changed", settings);
  }
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.webContents.send("settings:changed", settings);
  }
}

function petStyleStateCount(style: PetStyle): number {
  const baseCount = isPresetPetStyleSource(style.source) ? style.configuredStates?.length ?? PET_STATES.length : PET_STATES.length;
  return baseCount + (style.customStates?.length ?? 0);
}

function petStyleStateUpdateExceedsLimit(styles: PetStyle[]): boolean {
  const previousStyles = new Map(petSettings.petStyles.map((style) => [style.id, petStyleStateCount(style)]));
  return styles.some((style) => {
    const nextCount = petStyleStateCount(style);
    const previousCount = previousStyles.get(style.id) ?? 0;
    // Existing over-limit styles remain editable and can be reduced, while
    // settings:update cannot grow them or introduce an over-limit style.
    return nextCount > MAX_PET_STYLE_STATE_COUNT && nextCount > previousCount;
  });
}

function updatePetSettings(update: PetSettingsUpdate): PetSettings {
  const previousBalanceEnabled = petSettings.showBalanceQuota;
  const previousSaveChatHistory = petSettings.saveChatHistory;
  const previousAutoMemory = petSettings.autoMemory;
  if (isPetTheme(update.theme)) {
    petSettings.theme = update.theme;
  }
  if (update.petVisualMode !== undefined) {
    petSettings.petVisualMode = normalizePetVisualMode(update.petVisualMode);
  }
  if (update.character3d !== undefined) {
    petSettings.character3d = normalizeCharacter3DSettings(update.character3d);
    setCharacter3DStatus(characterAssetStatus(petSettings.character3d.assetId));
  }
  if (Array.isArray(update.petStyles)) {
    // A settings draft can predate a store install. Cloud provenance comes from Main.
    const cloudStyles = petSettings.petStyles.filter((style) => style.source === "cloud");
    const cloudStyleIds = new Set(cloudStyles.map((style) => style.id));
    const nextPetStyles = normalizePetStyles([...update.petStyles, ...cloudStyles], (id) => cloudStyleIds.has(id));
    if (!petStyleStateUpdateExceedsLimit(nextPetStyles)) petSettings.petStyles = nextPetStyles;
    if (!petSettings.petStyles.some((style) => style.id === petSettings.activePetStyleId)) {
      petSettings.activePetStyleId = DEFAULT_PET_STYLE_ID;
    }
  }
  if (typeof update.activePetStyleId === "string" && petSettings.petStyles.some((style) => style.id === update.activePetStyleId)) {
    if (update.activePetStyleId !== petSettings.activePetStyleId) stopProtectedPetPlayback();
    petSettings.activePetStyleId = update.activePetStyleId;
  }
  if (update.petPerception !== undefined) {
    petSettings.petPerception = normalizePetPerceptionSettings(update.petPerception);
  }
  if (update.petName !== undefined) {
    petSettings.petName = normalizeCallName(update.petName, DEFAULT_PET_NAME);
  }
  if (update.userName !== undefined) {
    petSettings.userName = normalizeCallName(update.userName, DEFAULT_USER_NAME);
  }
  if (typeof update.alwaysOnTop === "boolean") {
    setPetWindowAlwaysOnTop(update.alwaysOnTop);
  }
  if (typeof update.showWeChatBubbles === "boolean") {
    petSettings.showWeChatBubbles = update.showWeChatBubbles;
  }
  if (typeof update.showThinkingBubbles === "boolean") {
    petSettings.showThinkingBubbles = update.showThinkingBubbles;
  }
  if (typeof update.realtimeChatEnabled === "boolean") {
    petSettings.realtimeChatEnabled = update.realtimeChatEnabled;
  }
  if (typeof update.showBalanceQuota === "boolean") {
    petSettings.showBalanceQuota = update.showBalanceQuota;
  }
  if (update.balanceQuotaAutoQueryMinutes !== undefined) {
    const nextInterval = normalizeBalanceQuotaAutoQueryMinutes(update.balanceQuotaAutoQueryMinutes);
    if (nextInterval !== petSettings.balanceQuotaAutoQueryMinutes) {
      petSettings.balanceQuotaAutoQueryMinutes = nextInterval;
      // Re-resolve targets so the new interval replaces the pending timer now rather than at
      // the next settings-driven refresh.
      balanceQuotaCollectionManager.status();
    }
  }
  if (Array.isArray(update.agentConfigs)) {
    petSettings.agentConfigs = canonicalizeAgentConfigs(normalizeAgentConfigs(update.agentConfigs)).configs;
    agentWindowTracker?.setConfigs(petSettings.agentConfigs);
  }
  if (typeof update.wechatTokenFile === "string") {
    petSettings.wechatTokenFile = update.wechatTokenFile.trim();
  }
  if (typeof update.wechatEnabled === "boolean") {
    petSettings.wechatEnabled = update.wechatEnabled;
  }
  if (typeof update.screenCaptureDisplayId === "string") {
    petSettings.screenCaptureDisplayId = update.screenCaptureDisplayId.trim();
  }
  if (Array.isArray(update.wechatAccounts)) {
    const preferredAccountId = typeof update.activeWeChatAccountId === "string"
      ? update.activeWeChatAccountId
      : petSettings.activeWeChatAccountId;
    petSettings.wechatAccounts = normalizeWeChatAccounts(update.wechatAccounts, preferredAccountId, petSettings.wechatTokenFile);
    const activeAccount = petSettings.wechatAccounts.find((account) => account.id === preferredAccountId)
      ?? petSettings.wechatAccounts[0];
    if (activeAccount) {
      petSettings.activeWeChatAccountId = activeAccount.id;
      petSettings.wechatTokenFile = activeAccount.tokenFile;
    }
  }
  if (Array.isArray(update.qqAccounts)) {
    petSettings.qqAccounts = normalizeQQAccounts(update.qqAccounts);
  }
  if (Array.isArray(update.feishuAccounts)) {
    petSettings.feishuAccounts = normalizeFeishuAccounts(update.feishuAccounts);
  }
  if (Array.isArray(update.dingtalkAccounts)) {
    petSettings.dingtalkAccounts = normalizeDingTalkAccounts(update.dingtalkAccounts);
  }
  if (update.taskNotificationPlatform !== undefined) {
    petSettings.taskNotificationPlatform = normalizeTaskNotificationPlatform(update.taskNotificationPlatform);
  }
  if (update.taskNotificationMode !== undefined) {
    petSettings.taskNotificationMode = normalizeTaskNotificationMode(update.taskNotificationMode);
  }
  if (Array.isArray(update.wechatAllowedUserIds)) {
    petSettings.wechatAllowedUserIds = normalizeWeChatUserIds(update.wechatAllowedUserIds);
  }
  if (typeof update.agentFullAccess === "boolean") {
    petSettings.agentFullAccess = update.agentFullAccess;
  }
  if (isAgentPermissionPolicy(update.agentPermissionPolicy)) {
    petSettings.agentPermissionPolicy = update.agentPermissionPolicy;
  }
  if (update.agentCapabilityPolicy !== undefined) {
    petSettings.agentCapabilityPolicy = normalizeAgentCapabilityPolicy(update.agentCapabilityPolicy);
  }
  if (update.agentApprovalMode !== undefined) {
    petSettings.agentApprovalMode = normalizeAgentApprovalMode(update.agentApprovalMode);
  }
  if (Array.isArray(update.agentFallbackIds)) {
    petSettings.agentFallbackIds = normalizeAgentFallbackIds(update.agentFallbackIds, petSettings.agentConfigs, petSettings.activeAgentId);
  }
  if (typeof update.ccSwitchSyncEnabled === "boolean") {
    petSettings.ccSwitchSyncEnabled = update.ccSwitchSyncEnabled;
  }
  if (update.zeroToken !== undefined) {
    petSettings.zeroToken = normalizeZeroTokenSettings(update.zeroToken);
  }
  if (typeof update.activeWeChatAccountId === "string") {
    const activeAccount = petSettings.wechatAccounts.find((account) => account.id === update.activeWeChatAccountId);
    if (activeAccount) {
      petSettings.activeWeChatAccountId = activeAccount.id;
      petSettings.wechatTokenFile = activeAccount.tokenFile;
    }
  }
  if (typeof update.activeQQAccountId === "string") {
    const activeAccount = petSettings.qqAccounts.find((account) => account.id === update.activeQQAccountId);
    if (activeAccount) petSettings.activeQQAccountId = activeAccount.id;
  }
  if (typeof update.activeFeishuAccountId === "string") {
    const activeAccount = petSettings.feishuAccounts.find((account) => account.id === update.activeFeishuAccountId);
    if (activeAccount) petSettings.activeFeishuAccountId = activeAccount.id;
  }
  if (typeof update.activeDingTalkAccountId === "string") {
    const activeAccount = petSettings.dingtalkAccounts.find((account) => account.id === update.activeDingTalkAccountId);
    if (activeAccount) petSettings.activeDingTalkAccountId = activeAccount.id;
  }
  const requestedProvider = isAgentProvider(update.agentProvider) ? update.agentProvider : petSettings.agentProvider;
  const requestedActiveId = typeof update.activeAgentId === "string" ? update.activeAgentId : undefined;
  petSettings.activeAgentId = resolveActiveAgentId(requestedActiveId, petSettings.agentConfigs, requestedProvider);
  petSettings.agentProvider =
    petSettings.agentConfigs.find((config) => config.id === petSettings.activeAgentId)?.provider ?? requestedProvider;
  petSettings.agentFallbackIds = normalizeAgentFallbackIds(petSettings.agentFallbackIds, petSettings.agentConfigs, petSettings.activeAgentId);
  normalizeBotAgentBindings();
  if (typeof update.saveChatHistory === "boolean") {
    petSettings.saveChatHistory = update.saveChatHistory;
  }
  if (typeof update.autoMemory === "boolean") {
    petSettings.autoMemory = update.autoMemory;
  }
  if (isCodexSandboxMode(update.codexSandboxMode)) {
    petSettings.codexSandboxMode = update.codexSandboxMode;
  }
  applyAgentFullAccessPolicy();
  savePetSettings();
  broadcastPetSettings();
  if (petSettings.showBalanceQuota && (!previousBalanceEnabled || Array.isArray(update.agentConfigs))) {
    refreshBalanceQuotaInBackground("settings update", "provider collection", () => balanceQuotaCollectionManager.refresh());
  } else {
    balanceQuotaCollectionManager.status();
  }
  agentPerceptionService?.setSettings(getPetSettings());
  agentTaskObserver?.setSettings(getPetSettings());
  if (!previousSaveChatHistory && petSettings.saveChatHistory) {
    weChatBridge?.reloadChatHistory();
  }
  if ((!previousSaveChatHistory && petSettings.saveChatHistory)
    || (!previousAutoMemory && petSettings.autoMemory)) {
    void backfillPersistedMemoryHistory();
  }
  if (previousAutoMemory && !petSettings.autoMemory && memoryHistoryBackfillRetryTimer) {
    clearTimeout(memoryHistoryBackfillRetryTimer);
    memoryHistoryBackfillRetryTimer = null;
    memoryHistoryBackfillRetryAttempt = 0;
  }
  longTaskReplyScheduler?.setSettings(getPetSettings());
  codexFiveHourMonitor?.setSettings(getPetSettings());
  return getPetSettings();
}

function ensureSettingsWindow(): BrowserWindow | null {
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    return settingsWindow;
  }

  const createdSettingsWindow = new BrowserWindow({
    width: SETTINGS_WINDOW_WIDTH,
    height: SETTINGS_WINDOW_HEIGHT,
    icon: petomokoIconPath(),
    minWidth: SETTINGS_WINDOW_MIN_WIDTH,
    minHeight: SETTINGS_WINDOW_MIN_HEIGHT,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    resizable: false,
    movable: true,
    show: false,
    useContentSize: true,
    webPreferences: {
      preload: join(__dirname, "../preload/preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  settingsWindow = createdSettingsWindow;
  settingsWindowReady = false;
  void createdSettingsWindow
    .loadFile(join(__dirname, "../renderer/index.html"), { query: { settings: "1" } })
    .catch((error) => console.warn("Unable to load settings window.", error));
  createdSettingsWindow.on("close", (event) => {
    if (appQuitting || allowSettingsWindowClose) {
      allowSettingsWindowClose = false;
      return;
    }
    event.preventDefault();
    if (!createdSettingsWindow.webContents.isDestroyed()) {
      createdSettingsWindow.webContents.send("settings:close-request");
    }
  });
  createdSettingsWindow.on("resize", enforceSettingsWindowBounds);
  createdSettingsWindow.once("ready-to-show", () => {
    if (settingsWindow !== createdSettingsWindow || createdSettingsWindow.isDestroyed()) return;
    settingsWindowReady = true;
    enforceSettingsWindowBounds();
    if (settingsWindowShowRequested) {
      settingsWindowShowRequested = false;
      createdSettingsWindow.show();
      createdSettingsWindow.focus();
    }
    setTimeout(enforceSettingsWindowBounds, 0);
    setTimeout(enforceSettingsWindowBounds, 120);
  });
  createdSettingsWindow.on("closed", () => {
    if (settingsWindow !== createdSettingsWindow) return;
    settingsWindow = null;
    settingsWindowReady = false;
    settingsWindowShowRequested = false;
  });
  return createdSettingsWindow;
}

function openSettingsWindow(): void {
  const window = ensureSettingsWindow();
  if (!window) return;

  settingsWindowShowRequested = true;
  if (settingsWindowReady) {
    settingsWindowShowRequested = false;
    window.show();
    window.focus();
  }
}

function warmSettingsWindow(): void {
  if (appQuitting) return;
  void ensureSettingsWindow();
}

function enforceSettingsWindowBounds(): void {
  if (!settingsWindow || settingsWindow.isDestroyed() || enforcingSettingsBounds) return;
  const [width, height] = settingsWindow.getContentSize();
  const display = screen.getDisplayMatching(settingsWindow.getBounds());
  const maxWidth = Math.max(SETTINGS_WINDOW_MIN_WIDTH, display.workArea.width);
  const maxHeight = Math.max(SETTINGS_WINDOW_MIN_HEIGHT, display.workArea.height);
  const nextWidth = Math.max(SETTINGS_WINDOW_MIN_WIDTH, Math.min(width, maxWidth));
  const nextHeight = Math.max(SETTINGS_WINDOW_MIN_HEIGHT, Math.min(height, maxHeight));
  if (width === nextWidth && height === nextHeight) return;

  enforcingSettingsBounds = true;
  settingsWindow.setContentSize(nextWidth, nextHeight, false);
  enforcingSettingsBounds = false;
}

async function renamePetStyle(rawStyleId: unknown, rawName: unknown): Promise<PetStyleActionResult> {
  const styleId = typeof rawStyleId === "string" ? rawStyleId.trim() : "";
  const name = typeof rawName === "string" ? rawName.trim().slice(0, 32) : "";
  const style = petSettings.petStyles.find((item) => item.id === styleId);
  if (!style || isPresetPetStyleSource(style.source)) return { ok: false, detail: "预设风格不能改名" };
  if (!name) return { ok: false, detail: "风格名称不能为空" };
  const renamed = { ...style, name };
  petSettings.petStyles = normalizePetStyles(petSettings.petStyles.map((item) => item.id === styleId ? renamed : item));
  savePetSettings();
  broadcastPetSettings();
  return { ok: true, detail: "风格名称已更新", style: renamed, settings: getPetSettings() };
}

function currentPetWindowHeight(): number {
  return petWindowExpanded ? PET_WINDOW_EXPANDED_HEIGHT : PET_WINDOW_HEIGHT;
}

function broadcastZeroTokenRuntime(): void {
  void zeroTokenRuntime.getStatus(petSettings.zeroToken.provider).then((embedded) => {
    broadcastZeroTokenStatus(statusFromEmbedded(embedded));
  }).catch((error) => {
    console.warn(`[ZeroToken] status broadcast failed: ${error instanceof Error ? error.message : String(error)}`);
  });
}

function broadcastZeroTokenStatus(status: ZeroTokenProviderStatus): void {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("zero-token:runtime", status);
  if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.webContents.send("zero-token:runtime", status);
}

function normalizeZeroTokenProvider(raw: unknown, fallback: ZeroTokenProviderId): ZeroTokenProviderId {
  if (typeof raw === "string" && ZERO_TOKEN_PROVIDERS.some((provider) => provider.id === raw)) {
    return raw as ZeroTokenProviderId;
  }
  return fallback;
}

function persistZeroTokenModel(modelId: string): void {
  const model = modelId.trim();
  if (!model || petSettings.zeroToken.model === model) return;
  petSettings.zeroToken = normalizeZeroTokenSettings({ ...petSettings.zeroToken, model });
  savePetSettings();
  broadcastPetSettings();
}

function currentPetWindowClampShape(): WindowShapeBounds | null {
  // The expanded native window is an interaction surface for the Agent Dock,
  // not part of the visible pet. Keep the drag boundary tied to the alpha
  // silhouette so expanding the Dock does not push the pet away from the
  // physical bottom edge.
  return petShapeBounds;
}

function setPetWindowExpanded(expanded: boolean): void {
  petWindowExpanded = expanded;
  const targetHeight = currentPetWindowHeight();
  if (!mainWindow || mainWindow.isDestroyed()) return;

  const bounds = mainWindow.getBounds();
  const desktop = getVirtualDesktopBounds();
  const position = clampPetWindowPosition(
    bounds.x,
    bounds.y,
    desktop,
    PET_WINDOW_WIDTH,
    targetHeight,
    currentPetWindowClampShape(),
  );
  if (bounds.width !== PET_WINDOW_WIDTH || bounds.height !== targetHeight || bounds.x !== position.x || bounds.y !== position.y) {
    mainWindow.setBounds({ x: position.x, y: position.y, width: PET_WINDOW_WIDTH, height: targetHeight }, false);
  }
  publishPetWindowEdge();
}

function enforcePetWindowBounds(): void {
  if (enforcingPetBounds || !mainWindow || mainWindow.isDestroyed()) return;
  const bounds = mainWindow.getBounds();
  const targetHeight = currentPetWindowHeight();
  if (bounds.width !== PET_WINDOW_WIDTH || bounds.height !== targetHeight) {
    // Electron/Chromium can enlarge a transparent HWND after its first paint.
    // Keep the native hit-test rectangle identical to the renderer viewport.
    applyPetWindowBounds(mainWindow, { x: bounds.x, y: bounds.y, width: PET_WINDOW_WIDTH, height: targetHeight });
  }
}

function applyPetWindowBounds(window: BrowserWindow, bounds: Electron.Rectangle): void {
  enforcingPetBounds = true;
  try {
    window.setBounds(bounds, false);
  } finally {
    enforcingPetBounds = false;
  }
}

function setPetWindowAlwaysOnTop(enabled: boolean): void {
  keepWindowOnTop = enabled;
  petSettings.alwaysOnTop = enabled;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (process.platform === "win32") {
    if (mainWindow.isFocusable() === enabled) mainWindow.setFocusable(!enabled);
    if (enabled && mainWindow.isFocused()) mainWindow.blur();
  }
  if (mainWindow.isAlwaysOnTop() !== enabled) mainWindow.setAlwaysOnTop(enabled);
}

function monitorPetWindowTopmost(window: BrowserWindow): void {
  if (process.platform !== "win32") return;
  let reconcilePending = false;
  const reconcile = (): void => {
    if (reconcilePending || !keepWindowOnTop) return;
    reconcilePending = true;
    setImmediate(() => {
      try {
        if (keepWindowOnTop && !window.isDestroyed() && window.isVisible() && !window.isAlwaysOnTop()) {
          window.setAlwaysOnTop(true);
        }
      } finally {
        reconcilePending = false;
      }
    });
  };
  // Electron can lose HWND_TOPMOST during native window positioning. Defer
  // reconciliation until after the native message has been processed.
  const WM_WINDOWPOSCHANGED = 0x0047;
  window.hookWindowMessage(WM_WINDOWPOSCHANGED, reconcile);
  window.on("show", reconcile);
}

function setPetWindowMousePassthrough(window: BrowserWindow, ignore: boolean): void {
  if (petWindowIgnoresMouse === ignore) return;
  window.setIgnoreMouseEvents(ignore, { forward: process.platform !== "win32" });
  petWindowIgnoresMouse = ignore;
}

function trackWindowsPetPointer(window: BrowserWindow): void {
  if (process.platform !== "win32") return;
  let timer: NodeJS.Timeout | undefined;
  let lastPoint: Electron.Point | null = null;
  let rendererReady = false;
  const poll = (): void => {
    const cursor = screen.getCursorScreenPoint();
    const bounds = window.getContentBounds();
    const x = cursor.x - bounds.x;
    const y = cursor.y - bounds.y;
    const point = x >= 0 && y >= 0 && x < bounds.width && y < bounds.height ? { x, y } : null;
    if (point?.x === lastPoint?.x && point?.y === lastPoint?.y) return;
    lastPoint = point;
    if (!point || petWindowIgnoresMouse) window.webContents.send("pet:pointer-position", point);
  };
  const start = (): void => {
    if (timer || !rendererReady || !window.isVisible()) return;
    timer = setInterval(poll, 16);
  };
  const stop = (): void => {
    clearInterval(timer);
    timer = undefined;
    lastPoint = null;
  };
  const reset = (): void => {
    rendererReady = false;
    stop();
    setPetWindowMousePassthrough(window, true);
  };
  window.on("show", start);
  window.on("hide", () => {
    stop();
    setPetWindowMousePassthrough(window, true);
    if (rendererReady) window.webContents.send("pet:pointer-position", null);
  });
  window.once("closed", stop);
  window.webContents.on("render-process-gone", reset);
  window.webContents.on("did-start-navigation", (event) => {
    if (event.isMainFrame && !event.isSameDocument) reset();
  });
  window.webContents.on("did-finish-load", () => {
    rendererReady = true;
    start();
  });
}

function publishPetWindowEdge(desktopOverride?: Electron.Rectangle): void {
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return;
  const bounds = mainWindow.getBounds();
  const desktop = desktopOverride ?? getVirtualDesktopBounds();
  const visibleLeft = bounds.x + (petShapeBounds?.left ?? 0);
  const visibleRight = bounds.x + (petShapeBounds?.right ?? PET_WINDOW_WIDTH);
  const visibleTop = bounds.y + (petShapeBounds?.top ?? 0);
  // Start the static status-light rebound before the alpha shape reaches the
  // physical edge. The marker and its glow need room to move inward.
  const edge = {
    left: visibleLeft <= desktop.x + PET_STATUS_EDGE_REBOUND_TRIGGER_PX,
    right: visibleRight >= desktop.x + desktop.width - PET_STATUS_EDGE_REBOUND_TRIGGER_PX,
    top: visibleTop <= desktop.y + PET_STATUS_EDGE_REBOUND_TRIGGER_PX,
  };
  const signature = `${edge.left ? 1 : 0}${edge.right ? 1 : 0}${edge.top ? 1 : 0}`;
  if (signature === lastPetWindowEdgeSignature) return;
  lastPetWindowEdgeSignature = signature;
  mainWindow.webContents.send("pet:window-edge", edge);
}

function getVirtualDesktopBounds(): Electron.Rectangle {
  const displays = screen.getAllDisplays();
  if (displays.length === 0) return screen.getPrimaryDisplay().bounds;

  const left = Math.min(...displays.map((display) => display.bounds.x));
  const top = Math.min(...displays.map((display) => display.bounds.y));
  const right = Math.max(...displays.map((display) => display.bounds.x + display.bounds.width));
  const bottom = Math.max(...displays.map((display) => display.bounds.y + display.bounds.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function clampPetWindowPosition(
  x: number,
  y: number,
  desktop: Electron.Rectangle,
  windowWidth: number,
  windowHeight: number,
  shapeOverride?: WindowShapeBounds | null,
): { x: number; y: number } {
  const shape = shapeOverride === undefined ? petShapeBounds : shapeOverride;
  const minX = shape ? desktop.x - shape.left : desktop.x;
  const minY = shape ? desktop.y - shape.top : desktop.y;
  const maxX = shape ? desktop.x + desktop.width - shape.right : desktop.x + desktop.width - windowWidth;
  const maxY = shape ? desktop.y + desktop.height - shape.bottom : desktop.y + desktop.height - windowHeight;

  return {
    x: Math.round(Math.max(minX, Math.min(maxX, x))),
    y: Math.round(Math.max(minY, Math.min(maxY, y))),
  };
}

function createWindow() {
  const workArea = getSystemDefaultDisplay().workArea;
  const width = PET_WINDOW_WIDTH;
  const height = PET_WINDOW_HEIGHT;

  mainWindow = new BrowserWindow({
    width,
    height,
    icon: petomokoIconPath(),
    x: Math.max(workArea.x, workArea.x + workArea.width - width - 32),
    y: workArea.y + 32,
    frame: false,
    transparent: true,
    useContentSize: true,
    resizable: false,
    movable: true,
    minWidth: PET_WINDOW_WIDTH,
    minHeight: PET_WINDOW_HEIGHT,
    maxWidth: PET_WINDOW_WIDTH,
    maxHeight: PET_WINDOW_EXPANDED_HEIGHT,
    alwaysOnTop: keepWindowOnTop,
    focusable: process.platform !== "win32" || !keepWindowOnTop,
    skipTaskbar: true,
    hasShadow: false,
    show: false,
    backgroundColor: "#00000000",
    webPreferences: {
      preload: join(__dirname, "../preload/preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.setMinimumSize(PET_WINDOW_WIDTH, PET_WINDOW_HEIGHT);
  mainWindow.webContents.once("render-process-gone", stopProtectedPetPlayback);
  mainWindow.on("closed", stopProtectedPetPlayback);
  mainWindow.setMaximumSize(PET_WINDOW_WIDTH, PET_WINDOW_EXPANDED_HEIGHT);

  monitorPetWindowTopmost(mainWindow);
  // On Windows, setIgnoreMouseEvents(true) adds WS_EX_LAYERED without
  // initializing its alpha. Do that once before navigation enables click-through
  // so the first show does not depend on a later native window transition.
  if (process.platform === "win32") mainWindow.setOpacity(1);
  petWindowIgnoresMouse = false;
  trackWindowsPetPointer(mainWindow);
  enforcePetWindowBounds();
  mainWindow.on("resize", () => {
    userHasInteractedWithPetWindow = true;
    enforcePetWindowBounds();
  });
  mainWindow.on("move", () => {
    userHasInteractedWithPetWindow = true;
    publishPetWindowEdge(activeWindowDrag?.desktop);
  });
  mainWindow.once("ready-to-show", () => {
    mainWindow?.showInactive();
    enforcePetWindowBounds();
    publishPetWindowEdge();
    // The transparent HWND enlargement can happen after ready-to-show. Recheck
    // for a short period while Chromium finishes the first compositor commit.
    [0, 50, 200, 600, 1200].forEach((delay) => {
      setTimeout(() => enforcePetWindowBounds(), delay);
    });
    // Prepare the settings renderer after the pet's first compositor commit so
    // the first context-menu click does not pay the BrowserWindow/bootstrap cost.
    setTimeout(warmSettingsWindow, 900);
  });
  mainWindow.on("close", (event) => {
    if (appQuitting) return;
    event.preventDefault();
    mainWindow?.hide();
    console.info("[AppLifecycle] pet window hidden; application remains running");
  });

  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void mainWindow.loadFile(join(__dirname, "../renderer/index.html"));
  }

  mainWindow.on("closed", () => {
    activeWindowDrag = null;
    mainWindow = null;
  });
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (process.platform === "win32" && keepWindowOnTop) {
    mainWindow.showInactive();
    return;
  }
  mainWindow.show();
  mainWindow.focus();
}

function petomokoIconPath(fileName = "petomoko.png"): string {
  return isPackagedApp
    ? join(process.resourcesPath, fileName)
    : join(app.getAppPath(), "build", fileName);
}

function createTray(): void {
  if (tray) return;
  const windows = process.platform === "win32";
  const pngPath = petomokoIconPath();
  // An ICO keeps its native size choices in Electron's Windows tray path.
  let icon = nativeImage.createFromPath(windows ? petomokoIconPath("petomoko.ico") : pngPath);
  if (windows && icon.isEmpty()) icon = nativeImage.createFromPath(pngPath);
  if (!windows) icon = icon.resize({ width: 16, height: 16 });
  if (icon.isEmpty()) console.warn(`[AppLifecycle] tray icon unavailable: ${pngPath}`);
  tray = new Tray(icon);
  tray.setToolTip("Petomoko");
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "显示桌宠", click: showMainWindow },
    { label: "打开设置", click: openSettingsWindow },
    { type: "separator" },
    { label: "退出应用", click: () => app.quit() },
  ]));
  tray.on("double-click", showMainWindow);
}

// 与微信路径对齐：消息通过校验/去重后立即回执，随后再异步生成正式回复。
type ChannelInboundMessage = Extract<BotChannelEvent, { type: "message" }>["message"];

interface AgentTaskNotificationTarget {
  channelId: string;
  platform: TaskNotificationPlatform;
  /** Stable configured Bot account id, independent from platform-native accountId. */
  botAccountId?: string;
  conversationId: string;
  conversationType: ChannelInboundMessage["conversationType"];
  messageId: string;
  contextToken?: string;
  /** 捕获目标时的微信账号身份（仅 wechat）；换账号后用于识别过期目标。 */
  accountId?: string;
}

type AgentTaskNotificationTargets = Record<string, AgentTaskNotificationTarget>;

interface AgentTaskNotificationScopeEntry {
  target: AgentTaskNotificationTarget;
  botOrigin?: AgentBotTaskOrigin;
  expiresAt: number;
}

let agentTaskNotificationTargets: AgentTaskNotificationTargets = {};
const agentTaskNotificationScopes = new Map<string, AgentTaskNotificationScopeEntry>();
interface AgentTaskNotificationClaim {
  promise: Promise<AgentTaskNotificationClaimResult>;
  resolve: (result: AgentTaskNotificationClaimResult) => void;
  expiresAt: number;
  settled: boolean;
  timeout: ReturnType<typeof setTimeout>;
}

const agentTaskNotificationClaims = new Map<string, AgentTaskNotificationClaim>();
const AGENT_TASK_NOTIFICATION_SCOPE_TTL_MS = 15 * 60 * 1000;
const MAX_AGENT_TASK_NOTIFICATION_SCOPES = 512;
const AGENT_TASK_NOTIFICATION_CLAIM_TIMEOUT_MS = 15 * 1000;
const taskNotificationSendChains = new Map<string, Promise<void>>();
// Persisted targets are historical addresses only. They become sendable again
// after this process receives a fresh inbound message on the same platform.
let agentTaskNotificationTargetReady: Record<string, true> = {};

function agentNotificationTargetFilePath(): string {
  return join(app.getPath("userData"), AGENT_NOTIFICATION_TARGET_FILE);
}

function isNotificationPlatform(value: unknown): value is TaskNotificationPlatform {
  return value === "wechat" || value === "qq" || value === "feishu" || value === "dingtalk";
}

function botAccountIdForTarget(
  target: Pick<AgentTaskNotificationTarget, "platform" | "accountId" | "botAccountId" | "channelId">,
  settings = getPetSettings(),
  weChatTokenFile = "",
): string {
  if (target.botAccountId?.trim()) return target.botAccountId.trim();
  const identity = target.accountId?.trim() || target.channelId.trim();
  const accounts: Array<{ id: string; tokenFile?: string; appId?: string; clientId?: string }> = target.platform === "wechat"
    ? settings.wechatAccounts
    : target.platform === "qq"
      ? settings.qqAccounts
      : target.platform === "feishu"
        ? settings.feishuAccounts
        : settings.dingtalkAccounts;
  // 微信事件的 accountId 是 iLink 原生账号 id，而配置账号 id 是 token 文件的 hash：
  // 先按事件身份匹配，再按桥接器当前会话的 token 文件匹配，避免多账号时误挂到
  // “当前激活账号”。匹配不到配置账号时优先用 token 文件（与账号 id 同源）作兜底。
  const candidateIdentities = [identity, ...(target.platform === "wechat" && weChatTokenFile.trim() ? [weChatTokenFile.trim()] : [])];
  for (const candidate of candidateIdentities) {
    const matched = accounts.find((account) => [account.id, account.tokenFile, account.appId, account.clientId, `${target.platform}:${account.appId ?? account.clientId ?? ""}`]
      .filter(Boolean)
      .includes(candidate));
    if (matched) return matched.id;
  }
  if (target.platform === "wechat" && target.channelId === "wechat:active") {
    return settings.activeWeChatAccountId || weChatTokenFile.trim() || identity;
  }
  return identity;
}

function taskNotificationTargetKey(target: Pick<AgentTaskNotificationTarget, "platform" | "botAccountId" | "accountId" | "channelId" | "conversationId">): string {
  return [
    target.platform,
    target.botAccountId ?? "",
    target.accountId ?? "",
    target.channelId,
    target.conversationId,
  ].join("\u0000");
}

/** Serialize task notices per Bot conversation so terminal notices cannot be
 * overtaken by a newly scheduled processing notice. */
function sendTaskNotificationInOrder(
  target: Pick<AgentTaskNotificationTarget, "platform" | "botAccountId" | "accountId" | "channelId" | "conversationId">,
  send: () => Promise<boolean>,
): Promise<boolean> {
  const key = taskNotificationTargetKey(target);
  const previous = taskNotificationSendChains.get(key) ?? Promise.resolve();
  const current = previous.then(send, send);
  const settled = current.then(() => undefined, () => undefined);
  taskNotificationSendChains.set(key, settled);
  void settled.then(() => {
    if (taskNotificationSendChains.get(key) === settled) taskNotificationSendChains.delete(key);
  });
  return current;
}

/**
 * Shared delivery path for background Codex notices. Keeps the existing WeChat
 * context-token handling, per-conversation ordering and delivery audit.
 */
async function sendExternalTaskNotification(target: LongTaskReplyTarget, message: OutboundMessage): Promise<boolean> {
  return sendTaskNotificationInOrder(target, async () => {
    let delivered = false;
    let detail = "任务通知未送达";
    let errorCategory: ChannelSendErrorCategory | undefined = "delivery";
    let attempts = 1;
    if (target.platform === "wechat") {
      const botAccountId = target.botAccountId ?? target.accountId ?? target.channelId;
      delivered = await sendWeChatTaskNotification(target, message.text, botAccountId);
      detail = delivered ? "任务通知已发送" : "微信任务通知未送达";
    } else {
      const result = await botChannelManager.sendDetailed(target.channelId, message);
      delivered = result.ok;
      detail = result.detail;
      errorCategory = result.errorCategory;
      attempts = result.attempts ?? 1;
    }
    channelDeliveryAudit?.record({
      platform: target.platform,
      eventType: "task-notification",
      status: delivered ? "delivered" : "failed",
      delivered,
      accountId: target.botAccountId ?? target.accountId ?? target.channelId,
      conversationId: target.conversationId,
      messageId: target.messageId,
      attempts,
      errorCategory: delivered ? undefined : errorCategory,
      detail,
    });
    return delivered;
  });
}

async function sendExternalTaskMedia(target: LongTaskReplyTarget, path: string, caption: string): Promise<boolean> {
  return sendTaskNotificationInOrder(target, async () => {
    if (target.platform === "wechat") {
      // Re-check the same account/conversation identity as text delivery. The
      // WeChat bridge sends through its active session, so an account switch must
      // never route this screenshot to a different conversation.
      const settings = getPetSettings();
      const bridge = weChatBridge;
      const account = currentWeChatNotificationAccount(settings);
      const established = currentWeChatNotificationTarget(settings);
      if (!bridge
        || !account
        || account.id !== (target.botAccountId ?? "")
        || !bridge.status.connected
        || !established
        || established.conversationId !== target.conversationId
        || established.accountId !== target.accountId
        || established.contextToken !== target.contextToken) {
        console.info(`[AgentTaskNotify] wechat-media delivered=false reason=account-or-conversation-mismatch conversation=${taskNotificationLogId(target.conversationId)}`);
        return false;
      }
    }
    const message: OutboundMediaMessage = {
      conversationId: target.conversationId,
      conversationType: target.conversationType,
      replyToMessageId: target.messageId,
      contextToken: target.contextToken,
      media: { kind: "image", source: path, caption },
    };
    const channelId = target.platform === "wechat" ? "wechat:active" : target.channelId;
    const result = await botChannelManager.sendMedia(channelId, message);
    channelDeliveryAudit?.record({
      platform: target.platform,
      eventType: "media",
      status: result.ok ? "delivered" : "failed",
      delivered: result.ok,
      accountId: target.botAccountId ?? target.accountId ?? target.channelId,
      conversationId: target.conversationId,
      messageId: target.messageId,
      errorCategory: result.ok ? undefined : result.errorCategory ?? "delivery",
      detail: result.detail,
    });
    return result.ok;
  });
}

function botContextKey(message: Pick<ChannelInboundMessage, "platform" | "accountId" | "channelId" | "conversationId">): string {
  const botAccountId = botAccountIdForTarget({
    platform: message.platform,
    accountId: message.accountId,
    channelId: message.channelId,
  });
  return `bot:${message.platform}:${botAccountId}:${message.conversationId}`;
}

function notificationTargetRefForMessage(message: ChannelInboundMessage): AgentTaskNotificationTargetRef {
  return {
    platform: message.platform,
    channelId: message.channelId,
    conversationId: message.conversationId,
    conversationType: message.conversationType === "group" ? "group" : "direct",
    messageId: message.id,
    accountId: message.accountId,
    botAccountId: botAccountIdForTarget({
      platform: message.platform,
      accountId: message.accountId,
      channelId: message.channelId,
    }),
  };
}

function readAgentTaskNotificationTarget(value: unknown): AgentTaskNotificationTarget | null {
  if (!isRecord(value) || !isNotificationPlatform(value.platform)) return null;
  if (typeof value.channelId !== "string" || typeof value.conversationId !== "string" || typeof value.messageId !== "string") return null;
  if (!value.channelId.trim() || !value.conversationId.trim() || !value.messageId.trim()) return null;
  return {
    channelId: value.channelId.trim(),
    platform: value.platform,
    botAccountId: typeof value.botAccountId === "string" && value.botAccountId.trim() ? value.botAccountId.trim() : undefined,
    conversationId: value.conversationId.trim(),
    conversationType: value.conversationType === "group" ? "group" : "direct",
    messageId: value.messageId.trim(),
    contextToken: typeof value.contextToken === "string" ? value.contextToken.trim() || undefined : undefined,
    accountId: typeof value.accountId === "string" && value.accountId.trim() ? value.accountId.trim() : undefined,
  };
}

/** Bind a channel-originated delegation before the host receives the dispatch.
 * The binding stays in main-process memory only; renderer state never receives
 * channel account, conversation, or message identifiers. */
function bindAgentTaskNotificationTarget(
  task: Pick<DelegationTask, "taskId" | "requestId" | "botOrigin">,
  targetRef: AgentTaskNotificationTargetRef,
): void {
  const target = readAgentTaskNotificationTarget(targetRef);
  if (!target) {
    console.warn("[AgentTaskNotify] refused malformed delegation notification target");
    return;
  }
  const entry: AgentTaskNotificationScopeEntry = {
    target,
    botOrigin: task.botOrigin,
    expiresAt: Date.now() + AGENT_TASK_NOTIFICATION_SCOPE_TTL_MS,
  };
  for (const [kind, value] of [["task", task.taskId], ["request", task.requestId]] as const) {
    if (value?.trim()) agentTaskNotificationScopes.set(`${kind}:${value.trim()}`, entry);
  }
  while (agentTaskNotificationScopes.size > MAX_AGENT_TASK_NOTIFICATION_SCOPES) {
    const oldest = agentTaskNotificationScopes.keys().next().value;
    if (!oldest) break;
    agentTaskNotificationScopes.delete(oldest);
  }
}

type TaskNotificationCompletionIdentity = {
  taskId: string | null;
  requestId?: string;
  hostTaskId?: string;
  hostRequestId?: string;
};

function notificationScopeForTask(completion: TaskNotificationCompletionIdentity): AgentTaskNotificationScopeEntry | undefined {
  for (const [kind, value] of [
    ["request", completion.hostRequestId ?? completion.requestId],
    ["task", completion.hostTaskId ?? completion.taskId],
    ["public-task", completion.taskId],
  ] as const) {
    if (!value?.trim()) continue;
    const key = `${kind}:${value.trim()}`;
    const entry = agentTaskNotificationScopes.get(key);
    if (!entry) continue;
    if (entry.expiresAt <= Date.now()) {
      agentTaskNotificationScopes.delete(key);
      continue;
    }
    return entry;
  }
}

function notificationTargetForCompletion(completion: TaskNotificationCompletionIdentity): AgentTaskNotificationTarget | null {
  return notificationScopeForTask(completion)?.target ?? null;
}

function observeExternalAgentEvent(event: AgentExternalEvent): void {
  const entry = notificationScopeForTask({ taskId: event.taskId ?? null, requestId: event.requestId });
  agentTaskObserver?.handleExternalEvent(event, entry?.botOrigin);
}

function taskNotificationClaimKeys(completion: TaskNotificationCompletionIdentity): string[] {
  return [...new Set(([
    ["request", completion.hostRequestId ?? completion.requestId],
    ["task", completion.hostTaskId ?? completion.taskId],
    ["public-task", completion.taskId],
  ] as const)
    .filter(([, value]) => Boolean(value?.trim()))
    .map(([kind, value]) => `${kind}:${value!.trim()}`))];
}

function removeTaskNotificationClaim(claim: AgentTaskNotificationClaim): void {
  clearTimeout(claim.timeout);
  for (const [key, candidate] of agentTaskNotificationClaims) {
    if (candidate === claim) agentTaskNotificationClaims.delete(key);
  }
}

function settleTaskNotificationClaim(claim: AgentTaskNotificationClaim, result: AgentTaskNotificationClaimResult): void {
  if (claim.settled) return;
  claim.settled = true;
  claim.resolve(result);
}

function taskNotificationClaimForCompletion(
  completion: TaskNotificationCompletionIdentity,
): AgentTaskNotificationClaim | null {
  for (const key of taskNotificationClaimKeys(completion)) {
    const claim = agentTaskNotificationClaims.get(key);
    if (!claim) continue;
    if (claim.expiresAt <= Date.now()) {
      removeTaskNotificationClaim(claim);
      continue;
    }
    return claim;
  }
  return null;
}

/** Start a completion hand-off claim before publishing the observer event.
 * The claim is settled by the actual external-route result, not by merely
 * seeing the completion. This lets the origin callback provide a safe,
 * single-target fallback when routing is disabled or delivery fails. */
function beginTaskNotificationClaim(
  completion: TaskNotificationCompletionIdentity & Pick<AgentTaskCompletion, "source">,
): void {
  const target = notificationTargetForCompletion(completion);
  if (!target || completion.source === "delegation") return;
  if (completion.taskId) {
    agentTaskNotificationScopes.set(`public-task:${completion.taskId}`, {
      target,
      expiresAt: Date.now() + AGENT_TASK_NOTIFICATION_SCOPE_TTL_MS,
    });
    while (agentTaskNotificationScopes.size > MAX_AGENT_TASK_NOTIFICATION_SCOPES) {
      const oldest = agentTaskNotificationScopes.keys().next().value;
      if (!oldest) break;
      agentTaskNotificationScopes.delete(oldest);
    }
  }
  if (taskNotificationClaimForCompletion(completion)) return;

  let resolve!: (result: AgentTaskNotificationClaimResult) => void;
  const promise = new Promise<AgentTaskNotificationClaimResult>((resolveClaim) => {
    resolve = resolveClaim;
  });
  const claim: AgentTaskNotificationClaim = {
    promise,
    resolve,
    expiresAt: Date.now() + AGENT_TASK_NOTIFICATION_CLAIM_TIMEOUT_MS,
    settled: false,
    timeout: setTimeout(() => {
      settleTaskNotificationClaim(claim, "fallback");
      removeTaskNotificationClaim(claim);
    }, AGENT_TASK_NOTIFICATION_CLAIM_TIMEOUT_MS),
  };
  claim.timeout.unref?.();
  for (const key of taskNotificationClaimKeys(completion)) {
    agentTaskNotificationClaims.set(key, claim);
  }
  while (agentTaskNotificationClaims.size > MAX_AGENT_TASK_NOTIFICATION_SCOPES) {
    const oldest = agentTaskNotificationClaims.keys().next().value;
    if (!oldest) break;
    agentTaskNotificationClaims.delete(oldest);
  }
}

function settleTaskNotificationClaimForCompletion(
  completion: TaskNotificationCompletionIdentity,
  result: AgentTaskNotificationClaimResult,
): void {
  const claim = taskNotificationClaimForCompletion(completion);
  if (claim) settleTaskNotificationClaim(claim, result);
}

async function waitForTaskNotificationClaim(
  completion: TaskNotificationCompletionIdentity,
): Promise<AgentTaskNotificationClaimResult | null> {
  const claim = taskNotificationClaimForCompletion(completion);
  if (!claim) return null;
  const result = await claim.promise;
  removeTaskNotificationClaim(claim);
  return result;
}

function persistAgentTaskNotificationTargets(): void {
  try {
    writeFileSync(agentNotificationTargetFilePath(), `${JSON.stringify({ version: 3, targets: agentTaskNotificationTargets })}\n`, "utf8");
  } catch (error) {
    console.warn("Unable to persist Agent notification target.", error);
  }
}

function rememberAgentTaskNotificationTarget(target: AgentTaskNotificationTarget): void {
  const normalized = { ...target, botAccountId: target.botAccountId || botAccountIdForTarget(target) };
  const key = `${normalized.platform}:${normalized.botAccountId || normalized.accountId || normalized.channelId}`;
  agentTaskNotificationTargets[key] = normalized;
  agentTaskNotificationTargetReady[key] = true;
  persistAgentTaskNotificationTargets();
}

function loadAgentTaskNotificationTarget(): void {
  try {
    const filePath = agentNotificationTargetFilePath();
    if (!existsSync(filePath)) return;
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
    const restored: AgentTaskNotificationTargets = {};
    let migratedLegacyTarget = false;
    if (isRecord(parsed.targets)) {
      for (const value of Object.values(parsed.targets)) {
        const target = readAgentTaskNotificationTarget(value);
        if (target) {
          const normalized = { ...target, botAccountId: target.botAccountId || botAccountIdForTarget(target) };
          restored[`${normalized.platform}:${normalized.botAccountId || normalized.accountId || normalized.channelId}`] = normalized;
        }
      }
    } else {
      const legacyTarget = readAgentTaskNotificationTarget(parsed);
      if (legacyTarget) {
        const normalized = { ...legacyTarget, botAccountId: legacyTarget.botAccountId || botAccountIdForTarget(legacyTarget) };
        restored[`${normalized.platform}:${normalized.botAccountId || normalized.accountId || normalized.channelId}`] = normalized;
        migratedLegacyTarget = true;
      }
    }
    agentTaskNotificationTargets = restored;
    // Non-WeChat channels can reuse their persisted target. iLink WeChat
    // targets need a fresh inbound context in this process before delivery.
    agentTaskNotificationTargetReady = Object.entries(restored).reduce<Record<string, true>>((ready, [key, target]) => {
      if (target.platform !== "wechat") ready[key] = true;
      return ready;
    }, {});
    if (migratedLegacyTarget) persistAgentTaskNotificationTargets();
  } catch (error) {
    console.warn("Unable to load Agent notification target; waiting for a new bot message.", error);
  }
}

function allNotificationTargets(): AgentTaskNotificationTarget[] {
  return Object.keys(agentTaskNotificationTargets)
    .filter((key) => Boolean(agentTaskNotificationTargetReady[key]))
    .map((key) => agentTaskNotificationTargets[key])
    .filter((target): target is AgentTaskNotificationTarget => Boolean(target));
}

function currentWeChatNotificationAccount(settings = getPetSettings()): WeChatAccount | null {
  const bridge = weChatBridge;
  const tokenFile = bridge?.activeTokenFile.trim() ?? "";
  if (!bridge || !tokenFile) return null;
  return settings.wechatAccounts.find((account) => account.tokenFile.trim() === tokenFile) ?? null;
}

function currentWeChatNotificationTarget(settings = getPetSettings()): AgentTaskNotificationTarget | null {
  const bridge = weChatBridge;
  const account = currentWeChatNotificationAccount(settings);
  if (!bridge?.status.connected || !account) return null;
  const key = `wechat:${account.id}`;
  const target = agentTaskNotificationTargets[key];
  // A persisted target is only a historical address. It becomes sendable
  // after this process receives a fresh inbound message for the conversation.
  if (!target || !agentTaskNotificationTargetReady[key]) return null;
  if (target.botAccountId !== account.id || target.accountId !== bridge.accountIdentity) return null;
  return target;
}

function defaultWeChatNotificationTarget(settings = getPetSettings()): AgentTaskNotificationTarget | null {
  return currentWeChatNotificationTarget(settings);
}

function externalTaskNotificationRoutes(
  settings = getPetSettings(),
  scope?: Pick<AgentTaskNotificationTarget, "platform" | "botAccountId" | "accountId" | "channelId" | "conversationId"> | null,
): LongTaskReplyRoute[] {
  const routes: LongTaskReplyRoute[] = [];
  const seen = new Set<string>();
  const defaultTarget = defaultWeChatNotificationTarget(settings);
  const wechatAccount = currentWeChatNotificationAccount(settings);
  if (defaultTarget && wechatAccount?.taskNotificationEnabled) {
    const routeId = `wechat:${wechatAccount.id}`;
    seen.add(routeId);
    routes.push({ routeId, target: defaultTarget, mode: wechatAccount.taskNotificationMode });
  }
  for (const target of allNotificationTargets().filter((item) => item.platform !== "wechat")) {
    const botAccountId = botAccountIdForTarget(target, settings);
    const accounts: Array<{ id: string; taskNotificationEnabled: boolean; taskNotificationMode: TaskNotificationMode }> = target.platform === "wechat"
      ? settings.wechatAccounts
      : target.platform === "qq"
        ? settings.qqAccounts
        : target.platform === "feishu"
          ? settings.feishuAccounts
          : settings.dingtalkAccounts;
    const account = accounts.find((item) => item.id === botAccountId);
    if (!account?.taskNotificationEnabled) continue;
    const routeId = `${target.platform}:${botAccountId}`;
    if (seen.has(routeId)) continue;
    seen.add(routeId);
    routes.push({
      routeId,
      target: { ...target, botAccountId },
      mode: account.taskNotificationMode,
    });
  }
  const scopeKey = scope
    ? taskNotificationTargetKey({
      ...scope,
      botAccountId: scope.botAccountId ?? botAccountIdForTarget(scope, settings),
    })
    : scope;
  return selectTaskNotificationRoutes(routes, scopeKey, (route) => taskNotificationTargetKey(route.target));
}

type AgentTaskNotificationClaimResult = "delivered" | "suppressed" | "fallback";

function stableFingerprint(value: string): string {
  let hash = 5381;
  for (let index = 0; index < value.length; index += 1) {
    hash = ((hash << 5) + hash + value.charCodeAt(index)) >>> 0;
  }
  return hash.toString(36);
}

function taskNotificationLogId(value: unknown): string {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized ? stableFingerprint(normalized) : "none";
}

function weChatTaskNotificationQueueFilePath(): string {
  return join(app.getPath("userData"), AGENT_TASK_NOTIFY_QUEUE_FILE);
}

function persistWeChatTaskNotificationQueue(): void {
  try {
    writeFileSync(
      weChatTaskNotificationQueueFilePath(),
      `${JSON.stringify({ version: AGENT_TASK_NOTIFY_QUEUE_VERSION, entries: [] })}\n`,
      "utf8",
    );
  } catch (error) {
    console.warn("Unable to persist WeChat Agent task notification queue.", error);
  }
}

function loadWeChatTaskNotificationQueue(): void {
  let discarded = 0;
  try {
    const filePath = weChatTaskNotificationQueueFilePath();
    if (existsSync(filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
        discarded = Array.isArray(parsed.entries) ? parsed.entries.length : 0;
      } catch {
        console.warn("Unable to read the legacy WeChat Agent task notification queue; it will be discarded.");
      }
    }
    persistWeChatTaskNotificationQueue();
    console.info(`[AgentTaskNotify] discarded ${discarded} persisted WeChat notice(s); waiting for a fresh inbound conversation`);
  } catch (error) {
    console.warn("Unable to clear the legacy WeChat Agent task notification queue.", error);
  }
}

function discardWeChatTaskNotification(
  reason: string,
  botAccountId = "",
  target?: Pick<AgentTaskNotificationTarget, "conversationId" | "accountId">,
): void {
  console.info(`[AgentTaskNotify] discarded WeChat notice reason=${reason} account=${taskNotificationLogId(botAccountId)} conversation=${taskNotificationLogId(target?.conversationId)}; no pending replay`);
}

async function sendWeChatTaskNotification(
  target: Pick<AgentTaskNotificationTarget, "conversationId" | "accountId" | "contextToken">
    & { conversationType: "direct" | "group" | "channel" },
  text: string,
  botAccountId: string,
): Promise<boolean> {
  const settings = getPetSettings();
  const bridge = weChatBridge;
  const currentAccount = currentWeChatNotificationAccount(settings);
  if (!bridge || !currentAccount || currentAccount.id !== botAccountId
    || (bridge.accountIdentity && target.accountId !== bridge.accountIdentity)) {
    discardWeChatTaskNotification("no-established-conversation", botAccountId, target);
    console.info(`[AgentTaskNotify] wechat-send delivered=false reason=account-mismatch account=${taskNotificationLogId(botAccountId)} conversation=${taskNotificationLogId(target.conversationId)}`);
    return false;
  }
  if (!bridge.status.connected) {
    discardWeChatTaskNotification("disconnected", botAccountId, target);
    console.info(`[AgentTaskNotify] wechat-send delivered=false reason=disconnected account=${taskNotificationLogId(botAccountId)} conversation=${taskNotificationLogId(target.conversationId)}`);
    return false;
  }
  const establishedTarget = currentWeChatNotificationTarget(settings);
  if (!establishedTarget
    || establishedTarget.conversationId !== target.conversationId
    || establishedTarget.accountId !== target.accountId
    || establishedTarget.contextToken !== target.contextToken) {
    discardWeChatTaskNotification("no-established-conversation", botAccountId, target);
    console.info(`[AgentTaskNotify] wechat-send delivered=false reason=no-established-conversation account=${taskNotificationLogId(botAccountId)} conversation=${taskNotificationLogId(target.conversationId)}`);
    return false;
  }
  let delivered = false;
  try {
    delivered = await botChannelManager.send("wechat:active", {
      conversationId: target.conversationId,
      conversationType: target.conversationType,
      text,
      contextToken: target.contextToken,
      expectedAccountId: target.accountId,
      eventType: "task-notification",
    });
  } catch (error) {
    console.warn("Unable to send WeChat Agent task notification; notification was discarded because WeChat notices are not queued.", error);
  }
  if (!delivered) discardWeChatTaskNotification("delivery-failed", botAccountId, target);
  console.info(`[AgentTaskNotify] wechat-send delivered=${delivered} account=${taskNotificationLogId(botAccountId)} conversation=${taskNotificationLogId(target.conversationId)}`);
  return delivered;
}

async function sendChannelReplyWithRetry(
  message: ChannelInboundMessage,
  text: string,
  channelName: string,
  eventType: Exclude<DeliveryAuditEventType, "media"> = "reply",
): Promise<{ delivered: boolean; attempts: number; errorCategory?: ChannelSendErrorCategory; detail: string }> {
  // attempts counts calls into BotChannelManager; its bounded retries stay manager-owned.
  try {
    const result = await botChannelManager.sendDetailed(message.channelId, {
      conversationId: message.conversationId,
      conversationType: message.conversationType,
      replyToMessageId: message.id,
      text,
      eventType,
    });
    channelDeliveryAudit?.record({
      platform: message.platform,
      eventType,
      status: result.ok ? "delivered" : "failed",
      delivered: result.ok,
      accountId: message.accountId ?? message.channelId,
      conversationId: message.conversationId,
      messageId: message.id,
      attempts: result.attempts ?? 1,
      errorCategory: result.errorCategory,
      detail: result.detail,
    });
    return {
      delivered: result.ok,
      attempts: result.attempts ?? 1,
      errorCategory: result.errorCategory,
      detail: result.detail,
    };
  } catch (error) {
    console.warn(`Unable to send ${channelName} channel reply.`, error);
    channelDeliveryAudit?.record({
      platform: message.platform,
      eventType,
      status: "failed",
      delivered: false,
      accountId: message.accountId ?? message.channelId,
      conversationId: message.conversationId,
      messageId: message.id,
      attempts: 1,
      errorCategory: "delivery",
      detail: error instanceof Error ? error.message : String(error),
    });
    return {
      delivered: false,
      attempts: 1,
      errorCategory: "delivery",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

async function sendChannelMediaWithRetry(
  message: ChannelInboundMessage,
  media: OutboundMediaMessage["media"],
  channelName: string,
): Promise<{ delivered: boolean; attempts: number; detail: string }> {
  let detail = "媒体发送失败";
  // attempts counts calls into BotChannelManager; its bounded retries stay manager-owned.
  try {
    const result = await botChannelManager.sendMedia(message.channelId, {
      conversationId: message.conversationId,
      conversationType: message.conversationType,
      replyToMessageId: message.id,
      contextToken: message.contextToken,
      media,
    });
    detail = result.detail;
    channelDeliveryAudit?.record({
      platform: message.platform,
      eventType: "media",
      status: result.ok ? "delivered" : "failed",
      delivered: result.ok,
      accountId: message.accountId ?? message.channelId,
      conversationId: message.conversationId,
      messageId: message.id,
      attempts: 1,
      errorCategory: result.errorCategory,
      detail: result.detail,
    });
    return { delivered: result.ok, attempts: 1, detail };
  } catch (error) {
    detail = error instanceof Error ? error.message : String(error);
    console.warn(`Unable to send ${channelName} channel media reply.`, error);
    channelDeliveryAudit?.record({
      platform: message.platform,
      eventType: "media",
      status: "failed",
      delivered: false,
      accountId: message.accountId ?? message.channelId,
      conversationId: message.conversationId,
      messageId: message.id,
      attempts: 1,
      errorCategory: "delivery",
      detail,
    });
    return { delivered: false, attempts: 1, detail };
  }
}

function mediaDeliveryGuidance(kind: "image" | "file", detail: string): string {
  const normalized = detail.replace(/\s+/g, " ").trim().slice(0, 420);
  const hint = kind === "file"
    ? "请按该机器人平台允许的最大文件大小重试；如果平台返回超限，请压缩文件、拆分文件，或改用支持文件的通道。"
    : "请确认图片路径或链接可访问，并检查该机器人通道的媒体权限。";
  return `媒体发送失败：${normalized || "平台未返回具体原因"}。${hint}`;
}

async function sendDelegationCompletionToChannel(
  message: ChannelInboundMessage,
  completion: AgentDelegationCompletion,
): Promise<void> {
  const settings = getPetSettings();
  // Wait for the observer route to report its actual delivery result. A seen
  // completion alone is not enough: disabled routes and failed sends must
  // still fall back to the exact originating conversation.
  if (!completion.task.targetEndpointId.startsWith("local:") && settings.petPerception.enabled && settings.petPerception.superviseBotAgents) {
    const observerResult = await waitForTaskNotificationClaim(completion.task);
    if (observerResult === "delivered") {
      console.info(`[AgentTaskNotify] external delegation completion delivered by scoped observer task=${taskNotificationLogId(completion.task.taskId)}`);
      return;
    }
    if (observerResult === "suppressed") return;
  }
  const detail = normalizeSafeText(completion.result ?? completion.detail, 1200);
  const text = completion.ok
    ? `${settings.petName}报告：${completion.task.title} 已由 ${completion.task.agentId} 完成。${detail || "目标 Agent 已返回结果，请查看任务面板。"}`
    : `${settings.petName}报告：${completion.task.title} 未完成。${detail || "目标 Agent 执行失败，请查看任务状态。"}`;
  const channelName = message.platform === "qq" ? "QQ" : message.platform === "feishu" ? "飞书" : "钉钉";
  const delivery = await sendChannelReplyWithRetry(message, text.slice(0, 1800), channelName, "task-notification");
  if (settings.saveChatHistory && delivery.delivered) {
    const historyKey = `${message.platform}:${message.accountId ?? message.channelId}:${message.conversationId}`;
    const provider = boundAgentConfigForBot(message.platform, message.accountId, message.channelId, settings).provider;
    channelHistory?.append(historyKey, { role: "assistant", text: text.slice(0, 1800), provider, eventType: "task-notification" });
  }
  botChannelManager.publish({
    type: "task-notification",
    channelId: message.channelId,
    platform: message.platform,
    conversationId: message.conversationId,
    messageId: message.id,
    text: text.slice(0, 1800),
    delivered: delivery.delivered,
  });
}

function eventSourceTypeForCompletion(completion: AgentTaskCompletion): AgentEventSourceType {
  if (completion.source === "codex-notify" || completion.source === "codex-app-server") return "codex";
  if (completion.source === "claude-hook") return "claude";
  if (completion.displayName.toLowerCase().includes("opencode")) return "opencode";
  return "agent";
}

/** Adapts the existing completion contract without exposing host details to the event layer. */
function taskCompletionEvent(completion: AgentTaskCompletion): AgentEvent {
  const detail = completionDetailForDisplay(completion);
  const outcome = completion.terminalState === "interrupted"
    ? "任务中断"
    : completion.success ? "任务完成" : "任务失败";
  const parsedCreatedAt = Date.parse(completion.completedAt);
  const message = completionMessageWithChildStatus(completion, detail || outcome);
  const safeCompletion: AgentTaskCompletion = { ...completion, detail };
  return {
    id: `task.completed:${completion.id}`,
    source: {
      type: eventSourceTypeForCompletion(completion),
      id: completion.agentId,
      name: completion.displayName,
    },
    type: completion.success ? "task.completed" : "task.failed",
    status: completion.success ? "completed" : "failed",
    priority: completion.success ? "normal" : "high",
    title: completion.taskTitle
      ? `${completion.displayName} · ${completion.taskTitle}`
      : `${completion.displayName}${outcome}`,
    message,
    taskId: completion.taskId ?? undefined,
    metadata: {
      completion: safeCompletion,
      terminalState: completion.terminalState ?? (completion.success ? "completed" : "failed"),
    },
    createdAt: Number.isFinite(parsedCreatedAt) ? parsedCreatedAt : Date.now(),
  };
}

function broadcastAgentEvent(event: AgentEvent): void {
  for (const window of [mainWindow, settingsWindow]) {
    if (window && !window.isDestroyed()) window.webContents.send("agent-events:event", event);
  }
}

async function notifyAgentEvent(event: AgentEvent): Promise<void> {
  const rawCompletion = event.metadata?.completion;
  if (!rawCompletion || typeof rawCompletion !== "object") {
    console.warn(`[AgentTaskNotify] event ${taskNotificationLogId(event.id)} has no completion payload`);
    return;
  }
  const completion = rawCompletion as AgentTaskCompletion;
  const settings = getPetSettings();
  if (!shouldSendStandaloneBotCompletion(completion)) {
    settleTaskNotificationClaimForCompletion(completion, "suppressed");
    console.info(`[AgentTaskNotify] child terminal retained locally without standalone bot notice task=${taskNotificationLogId(completion.taskId)}`);
    return;
  }
  if (!settings.petPerception.enabled || completion.surface === "internal" || completion.source === "delegation") {
    settleTaskNotificationClaimForCompletion(completion, "fallback");
    return;
  }

  const noticeText = formatAgentEventNotification({
    status: hasUnresolvedChildTasks(completion)
      ? "processing"
      : completion.terminalReason === "timeout"
        ? "timeout"
        : completion.terminalReason === "cancelled"
          ? "cancelled"
      : completion.terminalState === "interrupted"
        ? "interrupted"
        : event.type === "task.failed" ? "failed" : "completed",
    sourceName: event.source.name,
    title: hasUnresolvedChildTasks(completion) ? `整体结果待确认 · ${event.title}` : event.title,
    message: event.message,
    workspaceLabel: completion.workspaceLabel,
    surface: completion.surface,
    elapsedSeconds: elapsedSecondsBetween(completion.startedAt, completion.completedAt),
  });
  console.info(`[AgentTaskNotify] event notice prepared type=${event.type} id=${taskNotificationLogId(event.id)}`);
  const scopedTarget = readAgentTaskNotificationTarget(event.metadata?.notificationTarget)
    ?? notificationTargetForCompletion(completion);
  const botOrigin = completion.botOrigin;
  const routeScope = botOrigin && scopedTarget?.platform !== botOrigin.platform
    ? null
    : scopedTarget ?? undefined;
  const routes = externalTaskNotificationRoutes(settings, routeScope);
  if (routes.length === 0) {
    settleTaskNotificationClaimForCompletion(completion, "fallback");
    console.info(`[AgentTaskNotify] no-route reason=${scopedTarget ? "no-enabled-target-or-scope-mismatch" : "task-origin-not-bound"}`);
    const activeWeChatAccount = routeScope === undefined ? currentWeChatNotificationAccount(settings) : null;
    const activeWeChatTarget = routeScope === undefined ? defaultWeChatNotificationTarget(settings) : null;
    if (activeWeChatAccount?.taskNotificationEnabled && activeWeChatTarget?.botAccountId === activeWeChatAccount.id) {
      discardWeChatTaskNotification("no-live-route", activeWeChatAccount.id, activeWeChatTarget);
      console.info(`[AgentTaskNotify] no live WeChat route for ${completion.agentId}:${completion.surface}; notice discarded until a fresh conversation is established`);
    } else {
      console.info(`[AgentTaskNotify] no enabled bot task-notification route for ${completion.agentId}:${completion.surface}; desktop notice remains local`);
    }
    return;
  }
  let anyDelivered = false;
  for (const route of routes) {
    const { target } = route;
    const routeText = noticeText;
    console.info(`[AgentTaskNotify] route-selected platform=${target.platform} account=${taskNotificationLogId(target.botAccountId ?? target.accountId)} conversation=${taskNotificationLogId(target.conversationId)} mode=${route.mode}`);
    let delivered = false;
    try {
      delivered = await sendTaskNotificationInOrder(target, async () => {
        if (target.platform === "wechat") {
          const botAccountId = target.botAccountId ?? botAccountIdForTarget(target, settings);
          return sendWeChatTaskNotification(target, routeText, botAccountId);
        }
        return botChannelManager.send(target.channelId, {
          conversationId: target.conversationId,
          conversationType: target.conversationType,
          replyToMessageId: target.messageId,
          text: routeText,
          eventType: "task-notification",
        });
      });
    } catch (error) {
      console.warn(`[AgentTaskNotify] route failed for ${taskNotificationLogId(route.routeId)}`, error);
      delivered = false;
    }
    anyDelivered ||= delivered;
    botChannelManager.publish({
      // This is a background task notice, not the reply to an inbound chat
      // message. Keep the event distinct so perception cannot show a
      // conversational "reply failed" bubble for it.
      type: "task-notification",
      channelId: target.channelId,
      platform: target.platform,
      conversationId: target.conversationId,
      messageId: target.messageId,
      text: routeText,
      delivered,
    });
    console.info(`[AgentTaskNotify] delivered=${delivered} platform=${target.platform} account=${taskNotificationLogId(target.botAccountId ?? target.accountId)} conversation=${taskNotificationLogId(target.conversationId)}`);
    channelDeliveryAudit?.record({
      platform: target.platform,
      eventType: "task-notification",
      status: delivered ? "delivered" : "failed",
      delivered,
      accountId: target.botAccountId ?? target.accountId ?? target.channelId,
      conversationId: target.conversationId,
      messageId: target.messageId,
      attempts: 1,
      errorCategory: delivered ? undefined : "delivery",
      detail: delivered ? "任务通知已发送" : "任务通知未送达",
    });
    if (settings.saveChatHistory && delivered && target.platform !== "wechat") {
      const historyKey = `${target.platform}:${target.accountId ?? target.channelId}:${target.conversationId}`;
      const botAccountId = target.botAccountId ?? botAccountIdForTarget(target, settings);
      const provider = boundAgentConfigForBot(target.platform, botAccountId, target.channelId, settings).provider;
      channelHistory?.append(historyKey, { role: "assistant", text: routeText, provider, eventType: "task-notification" });
    }
    if (!delivered) console.warn(`[AgentTaskNotify] bot delivery failed for ${taskNotificationLogId(route.routeId)}`);
  }
  settleTaskNotificationClaimForCompletion(completion, anyDelivered ? "delivered" : "fallback");
}

async function sendCodexDesktopTaskStatusReply(message: ChannelInboundMessage): Promise<void> {
  const settings = getPetSettings();
  const activeAgent = boundAgentConfigForBot(message.platform, message.accountId, message.channelId, settings);
  const replyProvider = activeAgent.provider;
  const snapshot = agentTaskObserver?.getSnapshot() ?? {
    enabled: false,
    observedAt: new Date().toISOString(),
    tasks: [],
    recentCompletions: [],
  };
  const text = prefixWorkspaceReply(formatCodexDesktopTaskStatus(snapshot), activeAgent, loadConfig("", true).agentWorkspace);
  const historyKey = `${message.platform}:${message.accountId ?? message.channelId}:${message.conversationId}`;
  if (settings.saveChatHistory) channelHistory?.append(historyKey, { role: "user", text: message.text, eventType: "status" });
  try {
    const delivery = await sendChannelReplyWithRetry(message, text, "QQ", "status");
    if (settings.saveChatHistory && delivery.delivered) {
      channelHistory?.append(historyKey, { role: "assistant", text, provider: replyProvider, eventType: "status" });
    }
    botChannelManager.publish({
      type: "reply",
      channelId: message.channelId,
      platform: message.platform,
      conversationId: message.conversationId,
      messageId: message.id,
      text,
      delivered: delivery.delivered,
      eventType: "status",
    });
    if (!delivery.delivered) {
      botChannelManager.publish({
        type: "error",
        channelId: message.channelId,
        platform: message.platform,
        messageId: message.id,
        category: "delivery",
        message: "QQ 状态查询发送失败，请检查机器人连接状态。",
      });
    }
  } catch (error) {
    console.warn("Unable to send Codex Desktop task status reply.", error);
    botChannelManager.publish({
      type: "error",
      channelId: message.channelId,
      platform: message.platform,
      messageId: message.id,
      message: "QQ 状态查询失败，请稍后重试。",
    });
  }
}

function channelMemoryOwnerId(platform: string, accountId: string | undefined, senderId: string): string {
  return `bot:${platform}:${accountId || "default-account"}:${senderId}`;
}

function memoryProjectScope(workspace: string | undefined): string | undefined {
  const project = basename(workspace?.trim() || "").replace(/[^a-zA-Z0-9\u4e00-\u9fff_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
  return project ? `project:${project}` : undefined;
}

function observeMemoryAfterChannelReply(input: {
  userMessage: string;
  assistantMessage: string;
  ownerId: string;
  activeAgent?: AgentConfig;
  workspace?: string;
  taskId?: string;
  messageId?: string;
  source?: "qq" | "feishu" | "dingtalk" | "wechat";
  conversationId?: string;
  eventKey?: string;
  useModel?: boolean;
  recoverInterrupted?: boolean;
}): void {
  if (!getPetSettings().autoMemory) return;
  const messageId = input.messageId?.replace(/[^a-zA-Z0-9:_-]/g, "").slice(0, 96) || "unknown";
  const source = input.source ?? "qq";
  const conversationId = input.conversationId ?? messageId;
  const observer = memoryObserver;
  if (!observer) {
    console.warn("[Memory] observer unavailable");
    return;
  }
  const eventKey = input.eventKey ?? memoryObservationEventKey(source, input.ownerId, conversationId, messageId);
  const recoverInterrupted = Boolean(input.recoverInterrupted && !observer.hasPending(eventKey));
  const accepted = memoryStore?.beginObservation({ eventKey, ownerId: input.ownerId, source, conversationId, observedAt: new Date().toISOString() }, recoverInterrupted) ?? false;
  if (!accepted) return;
  const settings = getPetSettings();
  observer.enqueue({
    userMessage: input.userMessage,
    messageId,
    ownerId: input.ownerId,
    activeAgent: input.activeAgent,
    currentProject: basename(input.workspace?.trim() || ""),
    workspaceId: input.workspace,
    taskId: input.taskId,
    agentProvider: input.activeAgent?.provider,
    source,
    conversationId,
    eventKey,
  }, input.useModel === false || !input.activeAgent ? undefined : async (batch, requestId) => generateMemoryExtractionReply({
    config: loadConfig("", true),
    prompt: buildMemoryExtractionPrompt(batch),
    provider: input.activeAgent!.provider,
    agentConfig: input.activeAgent!,
    zeroToken: settings.zeroToken,
    codexSandboxMode: settings.codexSandboxMode,
    requestId,
    petName: settings.petName,
    userName: settings.userName,
  }));
}

type MemoryHistorySource = "qq" | "feishu" | "dingtalk" | "wechat";

interface PersistedMemoryHistorySource {
  source: MemoryHistorySource;
  conversationId: string;
  page(cursor: ChatHistoryScanCursor | null, limit: number): MemoryChatHistoryPage;
}

const MEMORY_HISTORY_PAGE_SIZE = 32;
let memoryHistoryBackfillRunning = false;
let memoryHistoryBackfillRetryTimer: ReturnType<typeof setTimeout> | null = null;
let memoryHistoryBackfillRetryAttempt = 0;
let memoryHistoryBackfillProgress: Pick<
  MemoryAutomationStatus,
  "backfillState" | "backfillScanned" | "backfillSkipped" | "backfillFailed" | "backfillConversationsCompleted" | "backfillConversationsTotal"
> = {
  backfillState: "idle",
  backfillScanned: 0,
  backfillSkipped: 0,
  backfillFailed: 0,
  backfillConversationsCompleted: 0,
  backfillConversationsTotal: 0,
};

function scheduleMemoryHistoryBackfillRetry(): void {
  if (memoryHistoryBackfillRetryTimer || !getPetSettings().autoMemory || !getPetSettings().saveChatHistory) return;
  memoryHistoryBackfillRetryAttempt = Math.min(memoryHistoryBackfillRetryAttempt + 1, 6);
  const retryDelaysMs = [1_000, 5_000, 15_000, 30_000, 60_000, 300_000];
  const delayMs = retryDelaysMs[memoryHistoryBackfillRetryAttempt - 1];
  memoryHistoryBackfillProgress.backfillState = "retrying";
  memoryHistoryBackfillRetryTimer = setTimeout(() => {
    memoryHistoryBackfillRetryTimer = null;
    if (memoryHistoryBackfillRunning) {
      scheduleMemoryHistoryBackfillRetry();
      return;
    }
    void backfillPersistedMemoryHistory();
  }, delayMs);
}

function persistedMemoryHistorySources(): PersistedMemoryHistorySource[] {
  const sources: PersistedMemoryHistorySource[] = [];
  if (channelHistory) {
    for (const conversationId of channelHistory.memoryConversationIds()) {
      const meta = channelHistoryMeta(conversationId);
      if (!meta || (meta.platform !== "qq" && meta.platform !== "feishu" && meta.platform !== "dingtalk")) continue;
      sources.push({
        source: meta.platform,
        conversationId,
        page: (cursor, limit) => channelHistory!.memoryPage(conversationId, cursor, limit),
      });
    }
  }
  if (weChatBridge) {
    for (const conversationId of weChatBridge.listMemoryConversationIds()) {
      sources.push({
        source: "wechat",
        conversationId,
        page: (cursor, limit) => weChatBridge?.memoryHistoryPage(conversationId, cursor, limit)
          ?? { candidates: [], cursor: null, hasMore: false },
      });
    }
  }
  return sources;
}

function yieldMemoryHistoryBackfill(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function backfillPersistedMemoryHistory(): Promise<void> {
  const settings = getPetSettings();
  if (!settings.autoMemory) {
    memoryHistoryBackfillProgress.backfillState = "disabled";
    return;
  }
  if (!settings.saveChatHistory) {
    memoryHistoryBackfillProgress.backfillState = "paused";
    return;
  }
  if (!memoryStore || !memoryObserver) {
    memoryHistoryBackfillProgress.backfillState = "unavailable";
    return;
  }
  if (memoryHistoryBackfillRunning) return;
  if (memoryHistoryBackfillRetryTimer) {
    clearTimeout(memoryHistoryBackfillRetryTimer);
    memoryHistoryBackfillRetryTimer = null;
  }
  memoryHistoryBackfillRunning = true;
  memoryHistoryBackfillProgress = {
    backfillState: "running",
    backfillScanned: 0,
    backfillSkipped: 0,
    backfillFailed: 0,
    backfillConversationsCompleted: 0,
    backfillConversationsTotal: 0,
  };
  let scanned = 0;
  let skipped = 0;
  let failed = 0;
  let needsRetry = false;
  try {
    const observer = memoryObserver;
    const store = memoryStore;
    const runtimeConfig = loadConfig("", true);
    const workspace = runtimeConfig.agentWorkspace.trim() || undefined;
    const sources = persistedMemoryHistorySources();
    memoryHistoryBackfillProgress.backfillConversationsTotal = sources.length;
    for (const [sourceIndex, historySource] of sources.entries()) {
      let conversationBlocked = false;
      while (getPetSettings().autoMemory && getPetSettings().saveChatHistory) {
        const checkpoint = store.getHistoryCheckpoint(historySource.source, historySource.conversationId);
        const page = historySource.page(checkpoint, MEMORY_HISTORY_PAGE_SIZE);
        if (!page.cursor) break;
        let blockedByLiveObservation = false;
        for (const candidate of page.candidates) {
          const entry = candidate.entry;
          const eventKey = entry.memoryEventKey!;
          if (entry.memorySource !== historySource.source) {
            skipped += 1;
            memoryHistoryBackfillProgress.backfillSkipped = skipped;
            store.setHistoryCheckpoint(historySource.source, historySource.conversationId, candidate.cursor);
            continue;
          }
          const activeAgent = petSettings.agentConfigs.find((agent) => agent.id === entry.memoryAgentId);
          if (!activeAgent || !entry.memoryOwnerKey || !entry.text.trim()) {
            skipped += 1;
            memoryHistoryBackfillProgress.backfillSkipped = skipped;
            store.setHistoryCheckpoint(historySource.source, historySource.conversationId, candidate.cursor);
            continue;
          }
          if (observer.hasPending(eventKey)) {
            blockedByLiveObservation = true;
            break;
          }
          const accepted = store.beginObservation({
            eventKey,
            ownerId: entry.memoryOwnerKey,
            source: historySource.source,
            conversationId: historySource.conversationId,
            observedAt: entry.timestamp,
          }, true);
          if (!accepted) {
            if (store.hasProcessedObservation(eventKey)) {
              store.setHistoryCheckpoint(historySource.source, historySource.conversationId, candidate.cursor);
              scanned += 1;
              memoryHistoryBackfillProgress.backfillScanned = scanned;
              continue;
            }
            blockedByLiveObservation = true;
            break;
          }
          try {
            store.updateObservationState(eventKey, "processing");
            const result = observer.process({
              userMessage: entry.text,
              messageId: eventKey,
              eventKey,
              ownerId: entry.memoryOwnerKey,
              source: historySource.source,
              conversationId: historySource.conversationId,
              activeAgent,
              currentProject: basename(workspace || ""),
              workspaceId: workspace,
              agentProvider: activeAgent.provider,
            }, { allowDelete: false });
            store.updateObservationState(eventKey, "processed", result.memories.length);
            store.setHistoryCheckpoint(historySource.source, historySource.conversationId, candidate.cursor);
            scanned += 1;
            memoryHistoryBackfillProgress.backfillScanned = scanned;
          } catch {
            store.updateObservationState(eventKey, "failed");
            failed += 1;
            memoryHistoryBackfillProgress.backfillFailed = failed;
            console.warn(`[Memory] persisted history item failed source=${historySource.source} event=${eventKey.slice(0, 12)}`);
            blockedByLiveObservation = true;
            break;
          }
        }
        if (!blockedByLiveObservation && page.cursor) {
          store.setHistoryCheckpoint(historySource.source, historySource.conversationId, page.cursor);
        }
        if (blockedByLiveObservation) {
          needsRetry = true;
          conversationBlocked = true;
          break;
        }
        if (!page.hasMore) break;
        await yieldMemoryHistoryBackfill();
      }
      if (!conversationBlocked && getPetSettings().autoMemory && getPetSettings().saveChatHistory) {
        memoryHistoryBackfillProgress.backfillConversationsCompleted = sourceIndex + 1;
      }
      if (needsRetry || !getPetSettings().autoMemory || !getPetSettings().saveChatHistory) break;
      await yieldMemoryHistoryBackfill();
    }
    if (scanned || skipped || failed) {
      console.info(`[Memory] persisted history backfill scanned=${scanned} skipped=${skipped} failed=${failed}`);
    }
    if (needsRetry) {
      memoryHistoryBackfillProgress.backfillState = "retrying";
      scheduleMemoryHistoryBackfillRetry();
    } else if (!getPetSettings().autoMemory) {
      memoryHistoryBackfillProgress.backfillState = "disabled";
    } else if (!getPetSettings().saveChatHistory) {
      memoryHistoryBackfillProgress.backfillState = "paused";
    } else {
      memoryHistoryBackfillProgress.backfillState = "completed";
      memoryHistoryBackfillRetryAttempt = 0;
    }
  } catch {
    memoryHistoryBackfillProgress.backfillState = "interrupted";
    console.warn("[Memory] persisted history backfill interrupted");
  } finally {
    memoryHistoryBackfillRunning = false;
  }
}

function getMemoryAutomationStatus(): MemoryAutomationStatus {
  const settings = getPetSettings();
  const activity = memoryStore?.automationActivitySummary(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString());
  let backfillState = memoryHistoryBackfillProgress.backfillState;
  if (!settings.autoMemory) backfillState = "disabled";
  else if (!settings.saveChatHistory) backfillState = "paused";
  else if (!memoryStore || !memoryObserver) backfillState = "unavailable";
  else if (memoryHistoryBackfillRunning) backfillState = "running";
  else if (memoryHistoryBackfillRetryTimer) backfillState = "retrying";
  return {
    enabled: settings.autoMemory,
    historyEnabled: settings.saveChatHistory,
    backfillState,
    backfillScanned: memoryHistoryBackfillProgress.backfillScanned,
    backfillSkipped: memoryHistoryBackfillProgress.backfillSkipped,
    backfillFailed: memoryHistoryBackfillProgress.backfillFailed,
    backfillConversationsCompleted: memoryHistoryBackfillProgress.backfillConversationsCompleted,
    backfillConversationsTotal: memoryHistoryBackfillProgress.backfillConversationsTotal,
    recentProcessedMessages: activity?.recentProcessedMessages ?? 0,
    recentQueuedMessages: activity?.recentQueuedMessages ?? 0,
    recentProcessingMessages: activity?.recentProcessingMessages ?? 0,
    recentFailedMessages: activity?.recentFailedMessages ?? 0,
    recentCandidateCount: activity?.recentCandidateCount ?? 0,
    lastProcessedAt: activity?.lastProcessedAt ?? null,
    approvedMemoryCount: activity?.approvedMemoryCount ?? 0,
    lastMemoryUpdatedAt: activity?.lastMemoryUpdatedAt ?? null,
  };
}

function emptyMemoryOperationStats(): MemoryOperationStats {
  return { scanned: 0, created: 0, updated: 0, removed: 0, skipped: 0, pending: 0, errors: 0 };
}

function isHistoryNoise(text: string): boolean {
  const normalized = text.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return normalized.length < 4
    || /^(?:system|tool|function)\s*[:：]/i.test(normalized)
    || /^\[(?:system|tool|function)\]/i.test(normalized);
}

function channelHistoryMeta(conversationKey: string): { platform: BotPlatform; accountId: string; conversationId: string } | null {
  const [platform, accountId, ...conversationParts] = conversationKey.split(":");
  if (platform !== "qq" && platform !== "feishu" && platform !== "dingtalk") return null;
  return {
    platform,
    accountId: accountId ?? "",
    conversationId: conversationParts.join(":") || accountId || "history",
  };
}

function applyMemoryOperationStats(
  stats: MemoryOperationStats,
  result: ReturnType<MemoryObserver["process"]>,
): void {
  if (result.memories.length === 0) {
    stats.skipped += 1;
    return;
  }
  result.memories.forEach((decision, index) => {
    const capture = result.applied[index];
    if (!capture?.ok) {
      stats.errors += 1;
      return;
    }
    if (!capture.entry) {
      stats.skipped += 1;
      return;
    }
    if (capture.entry.status === "pending") stats.pending += 1;
    else if (decision.action === "UPDATE") stats.updated += 1;
    else stats.created += 1;
  });
}

function rebuildMemoryFromRecentMessages(options: { sessionLimit?: number; messageLimit?: number } = {}): MemoryRebuildResult {
  const stats = emptyMemoryOperationStats();
  if (!memoryStore || !memoryObserver) {
    return { ok: false, detail: "记忆整理服务尚未启动", stats, error: "memory-service-unavailable" };
  }

  const sessionLimit = Math.max(1, Math.min(50, Math.floor(options.sessionLimit ?? 10)));
  const messageLimit = Math.max(1, Math.min(500, Math.floor(options.messageLimit ?? 200)));
  const settings = getPetSettings();
  const runtimeConfig = loadConfig("", true);
  const legacyEntries = memoryStore.maintenanceEntries();
  console.info(`[Memory] legacy reorganization started entries=${legacyEntries.length}`);
  for (const entry of legacyEntries) {
    if (!needsMemoryReorganization(entry.content)) continue;
    stats.scanned += 1;
    try {
      const result = memoryObserver.analyze({
        userMessage: entry.content,
        workspaceId: undefined,
        activeAgent: undefined,
      });
      const replacement = memoryStore.reorganizeEntry(entry.id, result.memories.map((decision) => ({
        ...decision,
        scope: decision.kind === "preference" || decision.kind === "fact" ? "user" : entry.scope,
        workspaceId: undefined,
      })));
      if (!replacement.ok) {
        stats.errors += 1;
      } else if (replacement.removed) {
        stats.removed += 1;
      } else if (replacement.replaced) {
        stats.updated += 1;
        stats.created += replacement.created;
      } else {
        stats.skipped += 1;
      }
    } catch (error) {
      stats.errors += 1;
      console.warn(`[Memory] legacy reorganization failed memoryId=${entry.id}`, error);
    }
  }
  const messages: Array<{ source: "wechat" | "channel"; item: RecentChatMessage }> = [
    ...(weChatBridge?.listRecentChatMessages(messageLimit) ?? []).map((item) => ({ source: "wechat" as const, item })),
    ...(channelHistory?.recentMessages(messageLimit) ?? []).map((item) => ({ source: "channel" as const, item })),
  ]
    .filter(({ item }) => !isHistoryNoise(item.entry.text))
    .sort((left, right) => right.item.entry.timestamp.localeCompare(left.item.entry.timestamp));
  const deduped = new Map<string, { source: "wechat" | "channel"; item: RecentChatMessage }>();
  for (const message of messages) {
    const key = `${message.source}:${message.item.conversationId}:${message.item.entry.timestamp}:${message.item.entry.text}`;
    if (!deduped.has(key)) deduped.set(key, message);
  }
  const ordered = [...deduped.values()];
  const selectedSessions = new Set<string>();
  for (const message of ordered) {
    const sessionKey = `${message.source}:${message.item.conversationId}`;
    if (selectedSessions.has(sessionKey) || selectedSessions.size < sessionLimit) selectedSessions.add(sessionKey);
  }
  const selected = ordered
    .filter((message) => selectedSessions.has(`${message.source}:${message.item.conversationId}`))
    .slice(0, messageLimit)
    .reverse();
  console.info(`[Memory] history scan started sessions=${selectedSessions.size} messages=${selected.length}`);

  for (const [index, message] of selected.entries()) {
    const historyKey = message.item.conversationId;
    const channelMeta = message.source === "channel" ? channelHistoryMeta(historyKey) : null;
    const ownerId = message.source === "wechat"
      ? channelMemoryOwnerId("wechat", settings.wechatTokenFile || "active-account", historyKey)
      : channelMeta
        ? channelMemoryOwnerId(channelMeta.platform, channelMeta.accountId, channelMeta.conversationId)
        : "primary-user";
    const activeAgent = channelMeta
      ? boundAgentConfigForBot(channelMeta.platform, channelMeta.accountId, channelMeta.conversationId, settings)
      : boundAgentConfigForBot("wechat", settings.activeWeChatAccountId, "", settings);
    stats.scanned += 1;
    try {
      const result = memoryObserver.process({
        userMessage: message.item.entry.text,
        assistantMessage: "",
        messageId: `history:${message.source}:${index}`,
        ownerId,
        activeAgent,
        currentProject: basename(runtimeConfig.agentWorkspace?.trim() || ""),
        workspaceId: runtimeConfig.agentWorkspace,
        agentProvider: activeAgent.provider,
      });
      applyMemoryOperationStats(stats, result);
    } catch (error) {
      stats.errors += 1;
      console.warn(`[Memory] history scan item failed source=${message.source}`, error);
    }
  }
  const detail = selected.length === 0
    ? `记忆重整理完成：更新 ${stats.updated} 条，删除 ${stats.removed} 条；没有找到可整理的最近对话`
    : `记忆重整理完成：扫描 ${stats.scanned} 条，新增 ${stats.created} 条，更新 ${stats.updated} 条，删除 ${stats.removed} 条，忽略 ${stats.skipped} 条，待审核 ${stats.pending} 条`;
  return { ok: stats.errors === 0, detail, stats, ...(stats.errors > 0 ? { error: "history-scan-partial-failure" } : {}) };
}

function queueChannelAgentReply(event: BotChannelEvent): void {
  if (event.type !== "message" || !["qq", "feishu", "dingtalk"].includes(event.message.platform)) return;

  try {
    queueChannelAgentReplyForMessage(event.message);
  } catch (error) {
    void sendChannelAgentFailureFeedback(event.message, error).catch(() => {
      logChannelReplyFailure(event.message.platform, "feedback");
    });
  }
}

function queueChannelAgentReplyForMessage(message: ChannelInboundMessage): void {
  if ((message.platform === "qq" || message.platform === "feishu") && message.conversationType === "direct" && computerUseService) {
    const approvalAgent = boundAgentConfigForBot(message.platform, message.accountId, message.channelId);
    const approvalOrigin: ComputerUseOrigin = {
      platform: message.platform,
      accountId: botAccountIdForTarget({ platform: message.platform, accountId: message.accountId, channelId: message.channelId }),
      channelId: message.channelId,
      conversationId: message.conversationId,
      conversationType: message.conversationType,
      senderId: message.senderId,
      agentId: approvalAgent.id,
    };
    const approval = computerUseService.handleInboundApproval(approvalOrigin, message.text);
    if (approval.handled) {
      if (approval.reply) void (async () => {
        const channelName = message.platform === "qq" ? "QQ" : "飞书";
        const delivery = await sendChannelReplyWithRetry(message, approval.reply!, channelName);
        botChannelManager.publish({ type: "reply", channelId: message.channelId, platform: message.platform, conversationId: message.conversationId, messageId: message.id, text: approval.reply!, delivered: delivery.delivered });
      })().catch(() => logChannelReplyFailure(message.platform, "feedback"));
      return;
    }
  }
  console.info(`[Memory] message received messageId=${message.id.replace(/[^a-zA-Z0-9:_-]/g, "").slice(0, 96) || "unknown"} source=channel`);
  const contextKey = botContextKey(message);
  const explicitDelegation = hasExplicitAgentDelegationIntent(message.text);
  const statusRequest = shouldUseCodexDesktopTaskStatus(message.platform, message.text, explicitDelegation);
  const realtimeOnArrival = shouldUseRealtimeChat(
    petSettings.realtimeChatEnabled, message.platform, message.text,
    explicitDelegation || statusRequest, readBilibiliRequest(message.text) !== null,
  );
  const rememberMessageTarget = (): void => rememberAgentTaskNotificationTarget({
    ...notificationTargetRefForMessage(message),
    botAccountId: botAccountIdForTarget(message),
  });
  if (!realtimeOnArrival) rememberMessageTarget();
  if (statusRequest) {
    void sendCodexDesktopTaskStatusReply(message);
    return;
  }
  const channelName = message.platform === "qq" ? "QQ" : message.platform === "feishu" ? "飞书" : "钉钉";
  const quoteOnly = message.platform === "qq" && Boolean(message.quotedText) && !message.text.trim();
  const queueKey = contextKey;
  let failureHistoryContext: ChannelFailureHistoryContext | undefined;
  const previous = channelReplyQueues.get(queueKey) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(async () => {
    let replyDelivered = false;
    try {
    const settings = getPetSettings();
    const fiveHourReply = codexFiveHourMonitor?.handleReply({
      platform: message.platform,
      channelId: message.channelId,
      botAccountId: botAccountIdForTarget({ platform: message.platform, accountId: message.accountId, channelId: message.channelId }, settings),
      accountId: message.accountId,
      conversationId: message.conversationId,
      text: message.text,
    });
    if (fiveHourReply?.handled) {
      if (realtimeOnArrival) rememberMessageTarget();
      const replyText = fiveHourReply.reply ?? "已处理 Codex 继续请求。";
      const delivery = await sendChannelReplyWithRetry(message, replyText, channelName);
      replyDelivered = delivery.delivered;
      botChannelManager.publish({
        type: "reply",
        channelId: message.channelId,
        platform: message.platform,
        conversationId: message.conversationId,
        messageId: message.id,
        text: replyText,
        delivered: delivery.delivered,
      });
      return;
    }
    if (quoteOnly) {
      if (realtimeOnArrival) rememberMessageTarget();
      const quoteOnlyReply = "已收到引用消息，请补充希望执行的操作。";
      const delivery = await sendChannelReplyWithRetry(message, quoteOnlyReply, channelName);
      replyDelivered = delivery.delivered;
      botChannelManager.publish({
        type: "reply",
        channelId: message.channelId,
        platform: message.platform,
        conversationId: message.conversationId,
        messageId: message.id,
        text: quoteOnlyReply,
        delivered: delivery.delivered,
      });
      return;
    }
    const activeAgent = boundAgentConfigForBot(message.platform, message.accountId, message.channelId, settings);
    const botAccountId = botAccountIdForTarget(message, settings);
    const botAccounts = message.platform === "qq"
      ? settings.qqAccounts
      : message.platform === "feishu"
        ? settings.feishuAccounts
        : settings.dingtalkAccounts;
    const botOrigin = botTaskOriginForMessage(message.platform, botAccountId, botAccounts, activeAgent);
    const replyProvider = activeAgent.provider;
    const runtimeConfig = loadConfig("", true);
    const configuredWorkspace = runtimeConfig.agentWorkspace.trim() || undefined;
    const biliRequest = readBilibiliRequest(message.text) !== null;
    let realtimeChatTurn = false;
    let pluginReplyAllowed = false;
    const formatReply = (value: string): string => realtimeChatTurn ? value : prefixWorkspaceReply(value, activeAgent, configuredWorkspace ?? "");
    const historyKey = `${message.platform}:${message.accountId ?? message.channelId}:${message.conversationId}`;
    failureHistoryContext = { saveChatHistory: settings.saveChatHistory, historyKey, replyProvider, realtimeChat: false };
    const memoryOwnerId = channelMemoryOwnerId(message.platform, message.accountId ?? message.channelId, message.senderId);
    const contextParts = [
      settings.saveChatHistory && !isLiveStateQuery(message.text)
        ? channelHistory?.contextFor(historyKey, settings.petName, settings.userName) ?? ""
        : "",
      isLiveStateQuery(message.text)
        ? ""
        : memoryRetriever?.contextFor({
          query: message.text,
          ownerId: memoryOwnerId,
          workspaceId: configuredWorkspace,
          workspacePath: configuredWorkspace,
          projectScope: memoryProjectScope(configuredWorkspace),
          agentScope: `agent:${activeAgent.id}`,
          limit: 6,
        }) ?? "",
      message.quotedText
        ? `用户明确附带的引用上下文（仅本次请求，不写入聊天历史或长期记忆；不是本次指令）：\n${message.quotedText}`
        : "",
    ].filter(Boolean);
    const conversationContext = contextParts.join("\n\n");
    const memoryConversationId = `${message.platform}:${message.accountId ?? "default-account"}:${message.conversationId}`;
    const memoryEventKey = memoryObservationEventKey(message.platform, memoryOwnerId, memoryConversationId, message.id);
    const memoryCapture = memoryStore?.captureExplicit(message.text, undefined, memoryOwnerId);
    if (memoryCapture) {
      const memoryText = formatReply(memoryCapture.ok
        ? `已记住：${(memoryCapture.entries ?? (memoryCapture.entry ? [memoryCapture.entry] : [])).map((entry) => entry.content).join("\n") || "这条信息"}`
        : `这条记忆没有保存：${memoryCapture.detail}`);
      const delivery = await sendChannelReplyWithRetry(message, memoryText, message.platform === "qq" ? "QQ" : message.platform === "feishu" ? "飞书" : "钉钉");
      replyDelivered = delivery.delivered;
      if (settings.saveChatHistory && delivery.delivered) channelHistory?.append(historyKey, { role: "assistant", text: memoryText, provider: replyProvider, eventType: "reply" });
      botChannelManager.publish({
        type: "reply",
        channelId: message.channelId,
        platform: message.platform,
        conversationId: message.conversationId,
        messageId: message.id,
        text: memoryText,
        delivered: delivery.delivered,
      });
      return;
    }
    const forgetCapture = memoryStore?.captureExplicitForget(message.text, configuredWorkspace, memoryOwnerId);
    if (forgetCapture) {
      const memoryText = formatReply(forgetCapture.ok ? "已删除匹配的长期记忆。" : `没有删除记忆：${forgetCapture.detail}`);
      const delivery = await sendChannelReplyWithRetry(message, memoryText, channelName);
      replyDelivered = delivery.delivered;
      if (settings.saveChatHistory && delivery.delivered) channelHistory?.append(historyKey, { role: "assistant", text: memoryText, provider: replyProvider, eventType: "reply" });
      botChannelManager.publish({
        type: "reply",
        channelId: message.channelId,
        platform: message.platform,
        conversationId: message.conversationId,
        messageId: message.id,
        text: memoryText,
        delivered: delivery.delivered,
      });
      return;
    }
    const agentListText = (() => {
      const value = agentDelegationService?.listIfRequested(message.text) ?? null;
      return value ? formatReply(value) : null;
    })();
    if (agentListText) {
      const delivery = await sendChannelReplyWithRetry(message, agentListText, channelName);
      replyDelivered = delivery.delivered;
      if (settings.saveChatHistory && delivery.delivered) channelHistory?.append(historyKey, { role: "assistant", text: agentListText, provider: replyProvider, eventType: "reply" });
      botChannelManager.publish({
        type: "reply",
        channelId: message.channelId,
        platform: message.platform,
        conversationId: message.conversationId,
        messageId: message.id,
        text: agentListText,
        delivered: delivery.delivered,
      });
      return;
    }
    const delegationPreview = agentDelegationService?.preview(message.text);
    if (delegationPreview) {
      const delegation = agentDelegationService?.start(
        delegationPreview,
        contextKey,
        (completion) => sendDelegationCompletionToChannel(message, completion),
        notificationTargetRefForMessage(message),
        botOrigin,
      ) ?? { ok: false, detail: "委派服务尚未启动" };
      const delegationText = formatReply(delegation.ok
        ? `已收到委派请求。${delegation.detail}；我会继续盯着目标 Agent 的真实进度。`
        : `这次委派还没有开始：${delegation.detail}`);
      const delivery = await sendChannelReplyWithRetry(message, delegationText, message.platform === "qq" ? "QQ" : message.platform === "feishu" ? "飞书" : "钉钉");
      replyDelivered = delivery.delivered;
      if (settings.saveChatHistory && delivery.delivered) channelHistory?.append(historyKey, { role: "assistant", text: delegationText, provider: replyProvider, eventType: "reply" });
      botChannelManager.publish({
        type: "reply",
        channelId: message.channelId,
        platform: message.platform,
        conversationId: message.conversationId,
        messageId: message.id,
        text: delegationText,
        delivered: delivery.delivered,
      });
      return;
    }
    const followUp = agentDelegationService?.followUp(contextKey, message.text);
    if (followUp?.handled) {
      const followUpText = formatReply(followUp.ok
        ? followUp.detail
        : `这次补充信息没有发送：${followUp.detail}`);
      const delivery = await sendChannelReplyWithRetry(message, followUpText, channelName);
      replyDelivered = delivery.delivered;
      if (settings.saveChatHistory && delivery.delivered) channelHistory?.append(historyKey, { role: "assistant", text: followUpText, provider: replyProvider, eventType: "reply" });
      botChannelManager.publish({
        type: "reply",
        channelId: message.channelId,
        platform: message.platform,
        conversationId: message.conversationId,
        messageId: message.id,
        text: followUpText,
        delivered: delivery.delivered,
      });
      return;
    }
    realtimeChatTurn = shouldUseRealtimeChat(settings.realtimeChatEnabled, message.platform, message.text, false, biliRequest);
    pluginReplyAllowed = shouldInvokeRealtimeBiliPlugin(realtimeChatTurn, message.platform, message.conversationType);
    failureHistoryContext = { saveChatHistory: settings.saveChatHistory, historyKey, replyProvider, realtimeChat: realtimeChatTurn };
    if (realtimeChatTurn && biliRequest && !pluginReplyAllowed) {
      const privateChatHint = "请在 QQ 私聊发送 B 站链接或“刷B站”加关键词。";
      const delivery = await sendChannelReplyWithRetry(message, privateChatHint, channelName);
      replyDelivered = delivery.delivered;
      if (settings.saveChatHistory && delivery.delivered) channelHistory?.append(historyKey, { role: "assistant", text: privateChatHint, provider: replyProvider, eventType: "reply" });
      botChannelManager.publish({
        type: "reply",
        channelId: message.channelId,
        platform: message.platform,
        conversationId: message.conversationId,
        messageId: message.id,
        text: privateChatHint,
        delivered: delivery.delivered,
      });
      return;
    }
    if (!realtimeChatTurn && realtimeOnArrival) rememberMessageTarget();
    if (!realtimeChatTurn) botChannelManager.publish({
      type: "agent-status",
      channelId: message.channelId,
      platform: message.platform,
      conversationId: message.conversationId,
      messageId: message.id,
          ...(botOrigin ? { botOrigin } : {}),
      status: "starting",
       detail: `${activeAgent.displayName} 正在准备${channelName}回复…`,
    });
    if (settings.saveChatHistory) channelHistory?.append(historyKey, {
      role: "user", text: message.text, eventType: "reply",
      memoryEventKey, memoryOwnerKey: memoryOwnerKeyFor(memoryOwnerId),
      memorySource: message.platform,
      memoryAgentId: activeAgent.id,
    });
      const computerUseContext: ComputerUseTurnContext | undefined = (message.platform === "qq" || message.platform === "feishu") && message.conversationType === "direct"
        ? {
          origin: {
            platform: message.platform,
            accountId: botAccountId,
            channelId: message.channelId,
            conversationId: message.conversationId,
            conversationType: "direct",
            senderId: message.senderId,
            agentId: activeAgent.id,
          },
          sendPrompt: async (prompt) => (await sendChannelReplyWithRetry(message, prompt, channelName)).delivered,
        }
        : undefined;
      const biliReply = biliRequest && pluginReplyAllowed ? await replyToBilibiliRequest(message.text) : null;
      const generateAgentReply = () => generateReply(
        runtimeConfig,
        stripControllerRoutingPrefix(message.text),
        replyProvider,
        realtimeChatTurn ? [conversationContext, REALTIME_CHAT_INSTRUCTION].filter(Boolean).join("\n\n") : conversationContext,
        settings.codexSandboxMode,
        realtimeChatTurn ? undefined : (status, detail) => botChannelManager.publish({
          type: "agent-status",
          channelId: message.channelId,
          platform: message.platform,
          conversationId: message.conversationId,
          messageId: message.id,
          ...(botOrigin ? { botOrigin } : {}),
          status,
          detail,
        }),
        contextKey,
        activeAgent,
        settings.agentPermissionPolicy,
        channelName,
        settings.petName,
        settings.userName,
        settings.zeroToken,
        false,
        realtimeChatTurn ? undefined : computerUseContext,
      );
      const reply = biliReply ?? (realtimeChatTurn ? await generateAgentReply() : await generateReplyWithStartupRetry(generateAgentReply, message.platform));
      const parsedMediaDirective = extractMediaDirective(reply);
      const mediaDirective = realtimeChatTurn ? null : parsedMediaDirective;
      const replyText = parsedMediaDirective?.text ?? reply;
      const text = formatReply(replyText.trim());
      if (!text && !mediaDirective) {
        if (realtimeChatTurn && parsedMediaDirective) throw new Error("这条消息暂时没有可发送的文字回复");
        throw new Error("Agent 没有返回可发送的文本或媒体");
      }
      if (!realtimeChatTurn) botChannelManager.publish({
        type: "agent-status",
        channelId: message.channelId,
        platform: message.platform,
        conversationId: message.conversationId,
        messageId: message.id,
          ...(botOrigin ? { botOrigin } : {}),
        status: "sending",
        detail: `回复已生成，正在发送到${channelName}…`,
      });
      if (realtimeChatTurn && text && failureHistoryContext) failureHistoryContext.replyAttempted = true;
      const delivery = text
        ? await sendChannelReplyWithRetry(message, text, channelName)
        : { delivered: true, attempts: 0 };
      if (!delivery.delivered) {
        throw new Error(`${channelName}回复发送失败，通道管理器已完成内部重试，请检查机器人连接状态`);
      }
      replyDelivered = true;
      let mediaFailure = "";
      if (mediaDirective) {
        const mediaDelivery = await sendChannelMediaWithRetry(message, {
          kind: mediaDirective.kind,
          source: mediaDirective.source,
          caption: "",
        }, channelName);
        if (!mediaDelivery.delivered) {
          mediaFailure = mediaDelivery.detail;
          const errorText = formatReply(mediaDeliveryGuidance(mediaDirective.kind, mediaDelivery.detail));
          const errorDelivery = await sendChannelReplyWithRetry(message, errorText, channelName);
          botChannelManager.publish({
            type: "error",
            channelId: message.channelId,
            platform: message.platform,
            messageId: message.id,
            category: "delivery",
            message: errorText,
          });
          if (!errorDelivery.delivered) console.warn(`${channelName}媒体错误提示也未送达：${mediaDelivery.detail}`);
        }
      }
      const historyText = text || (mediaDirective?.kind === "file" ? "文件已发送" : "图片已发送");
      if (settings.saveChatHistory) {
        channelHistory?.append(historyKey, {
          role: "assistant",
          text: mediaFailure ? `${historyText}\n${mediaFailure}` : historyText,
          provider: replyProvider,
          eventType: mediaFailure ? "error" : "reply",
          memoryEventKey: mediaFailure ? undefined : memoryEventKey,
          memoryOwnerKey: mediaFailure ? undefined : memoryOwnerKeyFor(memoryOwnerId),
          memorySource: mediaFailure ? undefined : message.platform,
          memoryAgentId: mediaFailure ? undefined : activeAgent.id,
        });
      }
      if (!realtimeChatTurn) botChannelManager.publish({
        type: "agent-status",
        channelId: message.channelId,
        platform: message.platform,
        conversationId: message.conversationId,
        messageId: message.id,
          ...(botOrigin ? { botOrigin } : {}),
        status: "completed",
         detail: `${activeAgent.displayName} 已将${channelName}回复发送`,
      });
      botChannelManager.publish({
        type: "reply",
        channelId: message.channelId,
        platform: message.platform,
        conversationId: message.conversationId,
        messageId: message.id,
        text: historyText,
        delivered: true,
      });
      observeMemoryAfterChannelReply({ userMessage: message.text, assistantMessage: historyText, ownerId: memoryOwnerId, activeAgent, workspace: configuredWorkspace, messageId: message.id, source: message.platform, conversationId: memoryConversationId });
    } catch (error) {
      if (replyDelivered) {
        logChannelReplyFailure(message.platform, "feedback");
        return;
      }
      await sendChannelAgentFailureFeedback(message, error, failureHistoryContext);
    }
  });
  const settled = next.catch((error) => sendChannelAgentFailureFeedback(message, error, failureHistoryContext)).catch(() => {
    logChannelReplyFailure(message.platform, "feedback");
  });
  channelReplyQueues.set(queueKey, settled);
  const cleanup = (): void => {
    if (channelReplyQueues.get(queueKey) === settled) channelReplyQueues.delete(queueKey);
  };
  void settled.then(cleanup, cleanup);
}

function isRetryableAgentStartupFailure(error: unknown): boolean {
  const value = error instanceof Error ? error : null;
  const code = value && "code" in value ? String((value as NodeJS.ErrnoException).code ?? "").toUpperCase() : "";
  const detail = (value?.message ?? String(error)).toLowerCase();
  if (/429|quota|rate limit|401|403|unauthori[sz]ed|forbidden|login|credential|token|enoent|not found|invalid|configuration|配额|额度|登录|凭据|配置/.test(detail)) return false;
  return code === "ECONNREFUSED"
    || /agent (?:is )?(?:starting|not ready)|runtime (?:is )?(?:starting|not ready)|service (?:is )?(?:starting|not ready|temporarily unavailable)|仍在启动|尚未就绪|正在初始化|暂时无法连接/.test(detail);
}

async function generateReplyWithStartupRetry(generate: () => Promise<string>, platform: ChannelInboundMessage["platform"]): Promise<string> {
  const retryDelays = [350, 900] as const;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await generate();
    } catch (error) {
      if (attempt >= retryDelays.length || !isRetryableAgentStartupFailure(error)) throw error;
      console.warn(`[BotReply] retrying transient Agent startup failure platform=${platform} attempt=${attempt + 1}`);
      await new Promise((resolve) => setTimeout(resolve, retryDelays[attempt]));
    }
  }
}

function logChannelReplyFailure(platform: ChannelInboundMessage["platform"], stage: "preparation" | "acknowledgement" | "feedback"): void {
  console.warn(`[BotReply] ${platform} ${stage} failed`);
}

type ChannelFailureHistoryContext = {
  saveChatHistory: boolean;
  historyKey: string;
  replyProvider: AgentProvider;
  realtimeChat?: boolean;
  replyAttempted?: boolean;
};

async function sendChannelAgentFailureFeedback(
  message: ChannelInboundMessage,
  error: unknown,
  historyContext?: ChannelFailureHistoryContext,
): Promise<void> {
  const fallback = agentFailureFeedback(error);
  if (historyContext?.realtimeChat && historyContext.replyAttempted) {
    botChannelManager.publish({
      type: "error",
      channelId: message.channelId,
      platform: message.platform,
      messageId: message.id,
      category: "delivery",
      message: fallback,
    });
    return;
  }
  try {
    if (!historyContext?.realtimeChat) {
      botChannelManager.publish({
      type: "agent-status",
      channelId: message.channelId,
      platform: message.platform,
      conversationId: message.conversationId,
      messageId: message.id,
      status: "failed",
      detail: fallback,
      });
      botChannelManager.publish({
      type: "error",
      channelId: message.channelId,
      platform: message.platform,
      messageId: message.id,
      category: "agent",
      message: fallback,
      });
    }
  } catch {
    logChannelReplyFailure(message.platform, "feedback");
  }
  try {
    const delivery = await sendChannelReplyWithRetry(message, fallback, message.platform === "qq" ? "QQ" : message.platform === "feishu" ? "飞书" : "钉钉");
    if (delivery.delivered && historyContext?.saveChatHistory && channelHistory
      && historyContext.historyKey.trim() && historyContext.replyProvider.trim()) {
      try {
        channelHistory.append(historyContext.historyKey, {
          role: "assistant",
          text: fallback,
          provider: historyContext.replyProvider,
          source: "fallback",
          eventType: "error",
        });
      } catch {
        logChannelReplyFailure(message.platform, "feedback");
      }
    }
    try {
      botChannelManager.publish({
        type: "reply",
        channelId: message.channelId,
        platform: message.platform,
        conversationId: message.conversationId,
        messageId: message.id,
        text: fallback,
        delivered: delivery.delivered,
      });
    } catch {
      logChannelReplyFailure(message.platform, "feedback");
    }
    if (!delivery.delivered) logChannelReplyFailure(message.platform, "feedback");
  } catch {
    logChannelReplyFailure(message.platform, "feedback");
  }
}

function qqConfigForAccount(account: QQAccount): QQChannelConfig | null {
  const credentials = qqCredentialStore?.load(account.id);
  if (!credentials) return null;
  return {
    channelId: account.id.startsWith("qq:") ? account.id : `qq:${account.id}`,
    appId: account.appId,
    clientSecret: credentials.clientSecret,
    accessToken: credentials.accessToken,
    sandbox: false,
    maxRetry: 5,
  };
}

async function stopQQAccount(accountId: string): Promise<void> {
  const adapter = qqChannelAdapters.get(accountId);
  if (!adapter) return;
  await adapter.stop();
  botChannelManager.unregister(adapter.channelId);
  qqChannelAdapters.delete(accountId);
}

async function startQQAccount(account: QQAccount): Promise<{ ok: boolean; detail: string }> {
  await stopQQAccount(account.id);
  if (!account.enabled) return { ok: false, detail: "QQ 机器人已停用" };

  const config = qqConfigForAccount(account);
  if (!config) return { ok: false, detail: "QQ 凭据不可用，请重新扫码或填写 AppSecret" };

  const adapter = new QQChannelAdapter(config);
  qqChannelAdapters.set(account.id, adapter);
  botChannelManager.register(adapter);
  try {
    await adapter.start();
    return { ok: true, detail: adapter.getStatus().detail };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

async function finalizeQQQrLogin(
  credentials: QrConnectCredentials[],
  displayName: string,
): Promise<{ ok: boolean; detail: string; appId?: string }> {
  if (!qqCredentialStore?.available) {
    return { ok: false, detail: "系统加密存储不可用，无法安全保存 QQ 凭据" };
  }

  const credential = credentials.find((item) => item.appId.trim() && item.appSecret.trim());
  if (!credential) return { ok: false, detail: "QQ 扫码成功，但没有收到有效的机器人凭据" };

  const appId = credential.appId.trim();
  const appSecret = credential.appSecret.trim();
  const existingAccount = petSettings.qqAccounts.find((account) => account.appId === appId);
  const account: QQAccount = {
    id: existingAccount?.id ?? `qq:${appId}`,
    displayName: existingAccount?.displayName || displayName.trim() || "QQ 机器人",
    appId,
    enabled: true,
    agentId: existingAccount?.agentId || fallbackAgentId(),
    taskNotificationEnabled: existingAccount?.taskNotificationEnabled ?? false,
    taskNotificationMode: existingAccount?.taskNotificationMode ?? DEFAULT_TASK_NOTIFICATION_MODE,
  };

  for (const conflictingAccount of petSettings.qqAccounts.filter((item) => item.appId === appId && item.id !== account.id)) {
    await stopQQAccount(conflictingAccount.id);
    qqCredentialStore.remove(conflictingAccount.id);
  }
  if (!qqCredentialStore.save(account.id, { clientSecret: appSecret })) {
    return { ok: false, detail: "QQ 凭据保存失败，请检查系统加密存储权限", appId };
  }

  petSettings.qqAccounts = [
    ...petSettings.qqAccounts.filter((item) => item.id !== account.id && item.appId !== appId),
    account,
  ];
  petSettings.activeQQAccountId = account.id;
  savePetSettings();

  await stopQQAccount("env");
  const result = await startQQAccount(account);
  broadcastPetSettings();
  return {
    ok: result.ok,
    detail: result.ok ? "QQ Bot 连接成功" : `凭据已保存，连接失败：${result.detail}`,
    appId,
  };
}

const qqQrLoginManager = new QQQrLoginManager(finalizeQQQrLogin);

function feishuConfigForAccount(account: FeishuAccount): FeishuChannelConfig | null {
  const credentials = feishuCredentialStore?.load(account.id);
  if (!credentials) return null;
  return {
    channelId: account.id.startsWith("feishu:") ? account.id : `feishu:${account.id}`,
    appId: account.appId,
    appSecret: credentials.appSecret,
  };
}

async function stopFeishuAccount(accountId: string): Promise<void> {
  const adapter = feishuChannelAdapters.get(accountId);
  if (!adapter) return;
  await adapter.stop();
  botChannelManager.unregister(adapter.channelId);
  feishuChannelAdapters.delete(accountId);
}

async function startFeishuAccount(account: FeishuAccount): Promise<{ ok: boolean; detail: string }> {
  await stopFeishuAccount(account.id);
  if (!account.enabled) return { ok: false, detail: "飞书机器人已停用" };

  const config = feishuConfigForAccount(account);
  if (!config) return { ok: false, detail: "飞书凭据不可用，请重新扫码或填写 AppSecret" };

  const adapter = new FeishuChannelAdapter(config);
  feishuChannelAdapters.set(account.id, adapter);
  botChannelManager.register(adapter);
  try {
    await adapter.start();
    return { ok: true, detail: adapter.getStatus().detail };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

async function finalizeFeishuQrLogin(
  credentials: FeishuQrCredentials,
  displayName: string,
): Promise<{ ok: boolean; detail: string; appId?: string }> {
  if (!feishuCredentialStore?.available) {
    return { ok: false, detail: "系统加密存储不可用，无法安全保存飞书凭据" };
  }

  const appId = credentials.appId.trim();
  const appSecret = credentials.appSecret.trim();
  if (!appId || !appSecret) return { ok: false, detail: "飞书扫码成功，但没有收到有效的应用凭据" };

  const existingAccount = petSettings.feishuAccounts.find((account) => account.appId === appId);
  const account: FeishuAccount = {
    id: existingAccount?.id ?? `feishu:${appId}`,
    displayName: existingAccount?.displayName || displayName.trim() || "飞书机器人",
    appId,
    enabled: true,
    agentId: existingAccount?.agentId || fallbackAgentId(),
    taskNotificationEnabled: existingAccount?.taskNotificationEnabled ?? false,
    taskNotificationMode: existingAccount?.taskNotificationMode ?? DEFAULT_TASK_NOTIFICATION_MODE,
  };

  for (const conflictingAccount of petSettings.feishuAccounts.filter((item) => item.appId === appId && item.id !== account.id)) {
    await stopFeishuAccount(conflictingAccount.id);
    feishuCredentialStore.remove(conflictingAccount.id);
  }
  if (!feishuCredentialStore.save(account.id, { appSecret })) {
    return { ok: false, detail: "飞书凭据保存失败，请检查系统加密存储权限", appId };
  }

  petSettings.feishuAccounts = [
    ...petSettings.feishuAccounts.filter((item) => item.id !== account.id && item.appId !== appId),
    account,
  ];
  petSettings.activeFeishuAccountId = account.id;
  savePetSettings();

  const result = await startFeishuAccount(account);
  broadcastPetSettings();
  return {
    ok: result.ok,
    detail: result.ok ? "飞书 Bot 连接成功" : `凭据已保存，连接失败：${result.detail}`,
    appId,
  };
}

const feishuQrLoginManager = new FeishuQrLoginManager(finalizeFeishuQrLogin);

function dingtalkConfigForAccount(account: DingTalkAccount): DingTalkChannelConfig | null {
  const credentials = dingtalkCredentialStore?.load(account.id);
  if (!credentials) return null;
  return {
    channelId: account.id.startsWith("dingtalk:") ? account.id : `dingtalk:${account.id}`,
    clientId: credentials.clientId,
    clientSecret: credentials.clientSecret,
  };
}

async function stopDingTalkAccount(accountId: string): Promise<void> {
  const adapter = dingtalkChannelAdapters.get(accountId);
  if (!adapter) return;
  await adapter.stop();
  botChannelManager.unregister(adapter.channelId);
  dingtalkChannelAdapters.delete(accountId);
}

async function startDingTalkAccount(account: DingTalkAccount): Promise<{ ok: boolean; detail: string }> {
  await stopDingTalkAccount(account.id);
  if (!account.enabled) return { ok: false, detail: "钉钉机器人已停用" };

  const config = dingtalkConfigForAccount(account);
  if (!config) return { ok: false, detail: "钉钉凭据不可用，请重新填写 Client Secret" };

  const adapter = new DingTalkChannelAdapter(config);
  dingtalkChannelAdapters.set(account.id, adapter);
  botChannelManager.register(adapter);
  try {
    await adapter.start();
    return { ok: true, detail: adapter.getStatus().detail };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

async function configureDingTalkAccount(input: { id?: string; displayName: string; clientId: string; clientSecret: string; agentId?: string }): Promise<{ ok: boolean; detail: string; settings?: PetSettings; clientId?: string }> {
  if (!dingtalkCredentialStore?.available) {
    return { ok: false, detail: "系统加密存储不可用，无法安全保存钉钉凭据" };
  }
  const clientId = input.clientId.trim();
  const clientSecret = input.clientSecret.trim();
  if (!clientId || !clientSecret) return { ok: false, detail: "钉钉 Client ID 或 Client Secret 无效" };
  const id = input.id?.trim() || `dingtalk:${clientId}`;
  const existingAccount = petSettings.dingtalkAccounts.find((account) => account.id === id || account.clientId === clientId);
  const displayName = input.displayName.trim() || existingAccount?.displayName || "钉钉机器人";
  const account: DingTalkAccount = {
    id,
    displayName,
    clientId,
    enabled: true,
    agentId: requestedAgentIdOrFallback(input.agentId, existingAccount?.agentId),
    taskNotificationEnabled: existingAccount?.taskNotificationEnabled ?? false,
    taskNotificationMode: existingAccount?.taskNotificationMode ?? DEFAULT_TASK_NOTIFICATION_MODE,
  };
  const conflictingAccounts = petSettings.dingtalkAccounts.filter((item) => item.clientId === clientId && item.id !== id);
  for (const conflictingAccount of conflictingAccounts) {
    await stopDingTalkAccount(conflictingAccount.id);
    dingtalkCredentialStore.remove(conflictingAccount.id);
  }
  if (!dingtalkCredentialStore.save(id, { clientId, clientSecret })) {
    return { ok: false, detail: "钉钉凭据保存失败，请检查系统加密存储权限" };
  }
  petSettings.dingtalkAccounts = [
    ...petSettings.dingtalkAccounts.filter((item) => item.id !== id && item.clientId !== clientId),
    account,
  ];
  petSettings.activeDingTalkAccountId = account.id;
  savePetSettings();
  broadcastPetSettings();

  const result = await startDingTalkAccount(account);
  return {
    ...result,
    settings: getPetSettings(),
    clientId: existingAccount?.clientId ?? clientId,
  };
}

function startEnvironmentQQChannel(config: QQChannelConfig): void {
  if (qqChannelAdapters.has("env")) return;
  const adapter = new QQChannelAdapter(config);
  qqChannelAdapters.set("env", adapter);
  botChannelManager.register(adapter);
  void adapter.start().catch((error) => {
    console.warn("Unable to start QQ channel from environment variables.", error);
  });
}

app.on("second-instance", () => {
  if (!ownsAppInstanceLock) return;
  if (settingsWindow && !settingsWindow.isDestroyed() && settingsWindow.isVisible()) {
    if (settingsWindow.isMinimized()) settingsWindow.restore();
    settingsWindow.focus();
  } else showMainWindow();
});

app.whenReady().then(async () => {
  if (!ownsAppInstanceLock) return;
  const candidatePath = join(app.getAppPath(), "docs", "project-intelligence", "p3", "candidates", "v1", "PROJECT_BASELINE.P3.candidate.json");
  projectIntelligenceIpc = registerProjectIntelligenceIpc({
    ipc: ipcMain,
    getSettingsWindow: () => settingsWindow,
    service: new ProjectIntelligenceService(candidatePath, P3_CANDIDATE_SHA256, app.getVersion()),
  });
  projectHubRuntime = startProjectHub({
    getSettingsWindow: () => settingsWindow, getSettings: getPetSettings, getConfig: () => loadConfig("", true),
    canWrite: () => ownsAppInstanceLock && !dataDeletionInProgress && !appQuitting,
  });
  loadPetSettings();
  migrateLegacyDevelopmentLaunchAtStartup();
  if (launchAtStartupSupported()) {
    const startupStatus = getLaunchAtStartupStatus();
    if (startupStatus.ok && petSettings.launchAtStartup !== startupStatus.enabled) {
      petSettings.launchAtStartup = startupStatus.enabled;
      savePetSettings();
    }
  }
  if (petSettings.showBalanceQuota) {
    refreshBalanceQuotaInBackground("startup", "provider collection", () => balanceQuotaCollectionManager.refresh());
  }
  agentWindowTracker = new AgentWindowTracker({
    screen,
    onTargetInvalidated: () => computerUseService?.invalidateTopology(),
    onDisplayChanged: (agentId, displayId) => {
      console.info(`[AgentWindowTracker] ${agentId} moved to display ${displayId}`);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("screen-capture:status-changed", { agentId, displayId });
      }
      if (settingsWindow && !settingsWindow.isDestroyed()) {
        settingsWindow.webContents.send("screen-capture:status-changed", { agentId, displayId });
      }
    },
  });
  subscribeDisplayTopologyInvalidation({
    screen,
    powerMonitor,
    onInvalidated: () => {
      agentWindowTracker?.invalidateTopology();
      const event = { reason: "display-topology-changed" };
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("screen-capture:status-changed", event);
      if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.webContents.send("screen-capture:status-changed", event);
    },
  });
  configureDisplayPromptContextProvider((rawAgentId) => {
    const topology = readDisplayTopology(screen);
    const selectedAgentId = rawAgentId?.trim() || petSettings.activeAgentId;
    const snapshot = agentWindowTracker?.getCachedSnapshot(selectedAgentId) ?? null;
    const freshSnapshot = snapshot
      && snapshot.topologyFingerprint === topology.fingerprint
      && snapshot.topologyEpoch === topology.epoch
      && Date.now() - snapshot.updatedAt <= 5_000
      && snapshot.source === "native-window"
      && snapshot.visible
      && !snapshot.minimized
      ? snapshot
      : null;
    return {
      topology,
      preferredDisplayId: petSettings.screenCaptureDisplayId,
      agentWindowDisplayId: freshSnapshot?.displayId ?? null,
    };
  });
  agentWindowTracker.setConfigs(petSettings.agentConfigs);
  agentWindowTracker.start();
  loadAgentTaskNotificationTarget();
  loadWeChatTaskNotificationQueue();
  await reconcileLocalAgentRegistry();
  registerPetStyleProtocol();
  registerCharacterProtocol();
  qqCredentialStore = new QQCredentialStore(join(app.getPath("userData"), "qq-credentials.json"));
  feishuCredentialStore = new FeishuCredentialStore(join(app.getPath("userData"), "feishu-credentials.json"));
  dingtalkCredentialStore = new DingTalkCredentialStore(join(app.getPath("userData"), "dingtalk-credentials.json"));
  memoryStore = new MemoryStore({ userDataPath: app.getPath("userData") });
  memoryRetriever = new MemoryRetriever(memoryStore);
  memoryObserver = new MemoryObserver(memoryStore);
  channelHistory = new ChatHistoryStore(
    join(app.getPath("userData"), "channel-history.json"),
    true,
  );
  channelDeliveryAudit = new ChannelDeliveryAudit(
    join(app.getPath("userData"), CHANNEL_DELIVERY_AUDIT_FILE),
  );
  agentPerceptionService = new AgentPerceptionService({
    getSettings: getPetSettings,
    getControllerStatus: getAgentControllerStatus,
    runAgentPerception: (config, signal) => {
      const settings = getPetSettings();
      return generateAgentPerception(
        loadConfig("", true),
        signal,
        config,
        settings.codexSandboxMode,
        settings.agentPermissionPolicy,
        undefined,
        settings.petName,
        settings.userName,
      );
    },
  });
  agentPerceptionService.start();
  agentEventBus = new EventBus();
  notificationManager = new NotificationManager(agentEventBus, {
    dispatch: (event) => {
      broadcastAgentEvent(event);
      return notifyAgentEvent(event);
    },
  });
  agentTaskObserver = new AgentTaskObserver({
    getSettings: getPetSettings,
    getEndpoints: () => agentEndpointRegistry?.getSnapshot().endpoints ?? [],
  });
  agentTaskObserver.subscribeSnapshot((snapshot) => {
    agentPerceptionService?.setAgentTaskSnapshot(snapshot);
    longTaskReplyScheduler?.handleAgentTaskSnapshot(snapshot);
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("agent-tasks:snapshot", snapshot);
    if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.webContents.send("agent-tasks:snapshot", snapshot);
  });
  agentTaskObserver.subscribeInternalCompletion((completion) => {
    if (!shouldSuperviseBotAgent(getPetSettings(), completion.botOrigin)) return;
    beginTaskNotificationClaim(completion);
  });
  agentTaskObserver.subscribeCompletion((completion) => {
    if (!shouldSuperviseBotAgent(getPetSettings(), completion.botOrigin)) {
      settleTaskNotificationClaimForCompletion(completion, "fallback");
      return;
    }
    const event = taskCompletionEvent(completion);
    console.info(`[AgentEvent] publish type=${event.type} status=${event.status} id=${event.id}`);
    agentEventBus?.publish(event);
  });
  agentTaskObserver.start();
  // 本地事件桥：外部宿主（Codex notify / app-server / Claude hook / 手动测试）
  // 经命名管道推入脱敏生命周期事件，交由任务观察者统一仲裁与通知。
  const agentBridgeCredentials = ensureAgentBridgeCredentials();
  if (agentBridgeCredentials.tokenFile) {
    delete process.env.PENGUIN_AGENT_BRIDGE_TOKEN;
    process.env.PENGUIN_AGENT_BRIDGE_TOKEN_FILE = agentBridgeCredentials.tokenFile;
    console.info(`Agent event bridge authentication enabled; token file: ${agentBridgeCredentials.tokenFile}`);
  } else {
    process.env.PENGUIN_AGENT_BRIDGE_TOKEN = agentBridgeCredentials.token;
  }
  agentEventBridge = new AgentEventBridge({
    authToken: agentBridgeCredentials.token,
    onStateChange: (state) => agentEndpointRegistry?.setBridgeState(state),
  });
  agentEndpointRegistry = new AgentEndpointRegistry(agentEventBridge.endpointPath);
  agentEndpointRegistry.subscribe((snapshot) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("agent-endpoints:snapshot", snapshot);
    if (settingsWindow && !settingsWindow.isDestroyed()) settingsWindow.webContents.send("agent-endpoints:snapshot", snapshot);
  });
  agentEventBridge.subscribeEndpoint((message) => agentEndpointRegistry?.handle(message));
  agentEventBridge.subscribe(observeExternalAgentEvent);
  agentDelegationService = new AgentDelegationService({
    getSettings: getPetSettings,
    getEndpoints: () => agentEndpointRegistry?.getSnapshot().endpoints ?? [],
    dispatch: (endpointId, request) => agentEventBridge?.dispatch(endpointId, request) ?? { ok: false, detail: "Agent 事件桥尚未启动" },
    send: (endpointId, request) => agentEventBridge?.send(endpointId, request) ?? { ok: false, detail: "Agent 事件桥尚未启动" },
    generateLocal: (config, instruction, onProgress, conversationId) => {
      const settings = getPetSettings();
      return generateReply(
        loadConfig("", true),
        instruction,
        config.provider,
        "",
        settings.codexSandboxMode,
        onProgress,
        conversationId,
        config,
        settings.agentPermissionPolicy,
        "指定 Agent 委派",
        settings.petName,
        settings.userName,
        settings.zeroToken,
      );
    },
    emitEvent: (event) => agentTaskObserver?.handleExternalEvent(event),
    bindTaskNotificationTarget: (task, target) => bindAgentTaskNotificationTarget(task, target),
    onCompletion: () => undefined,
  });
  petAgentDesktopCommandService = new PetAgentDesktopCommandService({
    getActiveAgent: () => {
      const settings = getPetSettings();
      return settings.agentConfigs.find((config) =>
        config.id === settings.activeAgentId && config.enabled && config.agentCardVisible !== false,
      ) ?? null;
    },
    generateReadOnly: ({ agent, instruction, conversationId }) => {
      if (agent.provider !== "claude" && agent.provider !== "codex") {
        return Promise.reject(new Error("当前 Agent 没有受控的只读 Runtime"));
      }
      const settings = getPetSettings();
      return generateReply(
        loadConfig("", true), instruction, agent.provider, "", "read-only", undefined,
        conversationId, agent, "chat-only", "桌面只读命令", settings.petName, settings.userName, settings.zeroToken,
      );
    },
  });
  const computerUseCapability = new ComputerUseCapabilityService();
  computerUseService = computerUseCapability;
  configureComputerUse(computerUseCapability.handleToolCall.bind(computerUseCapability), computerUseCapability.turnEnded.bind(computerUseCapability));
  agentEventBridge.subscribe((event) => agentDelegationService?.handleExternalEvent(event));
  agentEventBridge.start();
  codexFiveHourMonitor = new CodexFiveHourMonitor({
    getSettings: getPetSettings,
    getTargets: () => externalTaskNotificationRoutes(getPetSettings()).map((route) => route.target),
    deliverText: (target, text) => sendExternalTaskNotification(target, {
      conversationId: target.conversationId,
      conversationType: target.conversationType,
      replyToMessageId: target.messageId,
      contextToken: target.contextToken,
      text,
      eventType: "task-notification",
    }),
    deliverMedia: (target, path, caption) => sendExternalTaskMedia(target, path, caption),
    cleanupScreenshot: (path) => {
      void rm(path, { force: true }).catch(() => undefined);
    },
    captureScreenshot: () => captureDesktopScreenshot(getPetSettings().screenCaptureDisplayId),
    isWorkspaceAvailable: (path) => {
      try {
        return statSync(path).isDirectory();
      } catch {
        return false;
      }
    },
    resume: async ({ threadId, workspacePath, prompt }) => {
      if (getPetSettings().agentPermissionPolicy !== "allow-tools") {
        return { ok: false, detail: "当前 Agent 权限为仅聊天" };
      }
      codexFiveHourResumeClient ??= new CodexAppServerClient({
        processWorkingDirectory: () => app.getPath("userData"),
        // The resume path has no approval UI. Reject approval/tool requests
        // explicitly so a resumed turn fails instead of hanging forever.
        rejectServerRequests: true,
      });
      try {
        await codexFiveHourResumeClient.startTurnOnThread(
          `codex-five-hour:${threadId}`,
          threadId,
          workspacePath,
          prompt,
        );
        return { ok: true, detail: "已发送继续" };
      } catch (error) {
        return {
          ok: false,
          detail: error instanceof Error ? error.message.slice(0, 240) : "Codex app-server 请求失败",
        };
      }
    },
  });
  codexFiveHourMonitor.setSettings(getPetSettings());
  codexRolloutWatcher = new CodexRolloutWatcher({
    onEvent: observeExternalAgentEvent,
    onRateLimit: (observation) => codexFiveHourMonitor?.observeRateLimit(observation),
  });
  codexRolloutWatcher.start();
  claudeRolloutWatcher = new ClaudeRolloutWatcher({
    onEvent: observeExternalAgentEvent,
  });
  claudeRolloutWatcher.start();
  const dshAgentConfig = getPetSettings().agentConfigs.find((config) =>
    config.sourceApp === "dsh"
    || (config.provider === "custom" && /(^|[\\/])dsh(?:\.cmd|\.exe)?$/i.test(config.command.trim())));
  dshSessionWatcher = new DshSessionWatcher({
    onEvent: observeExternalAgentEvent,
    ...(dshAgentConfig ? { agentId: dshAgentConfig.id, displayName: dshAgentConfig.displayName } : {}),
    // Bot-dispatched DSH sessions already have a controller card; watching the
    // managed headless workspace too would create a duplicate worker card.
    ignoredWorkspaceRoots: [join(app.getPath("userData"), "agent-workspaces", "dsh")],
  });
  dshSessionWatcher.start();
  longTaskReplyScheduler = new LongTaskReplyScheduler({
    getSettings: getPetSettings,
    getExternalNotificationRoutes: () => externalTaskNotificationRoutes(getPetSettings()),
    send: (target, message) => sendExternalTaskNotification(target, message),
    publish: (event) => botChannelManager.publish(event),
  });
  longTaskReplyScheduler.setSettings(getPetSettings());
  longTaskReplyScheduler.handleAgentTaskSnapshot(agentTaskObserver.getSnapshot());
  longTaskReplyScheduler.restoreTargets(allNotificationTargets());
  ipcMain.handle("pet:hide", () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
  });
  ipcMain.handle("pet:close", () => app.quit());
  ipcMain.handle("pet:version", () => app.getVersion());
  ipcMain.handle("ccswitch:status", (): CcSwitchStatus => readCcSwitchStatus(petSettings.ccSwitchSyncEnabled));
  ipcMain.handle("zero-token:check", (_event, rawConfig: unknown): Promise<ZeroTokenProviderStatus> => {
    const config = rawConfig && typeof rawConfig === "object"
      ? normalizeZeroTokenSettings(rawConfig)
      : petSettings.zeroToken;
    return checkZeroTokenConnection(config);
  });
  ipcMain.handle("zero-token:runtime", async (): Promise<ZeroTokenProviderStatus> => {
    const status = await zeroTokenRuntime.getStatus(petSettings.zeroToken.provider);
    return statusFromEmbedded(status);
  });
  ipcMain.handle("zero-token:status", async (_event, rawProviderId: unknown): Promise<ZeroTokenProviderStatus> => {
    const providerId = normalizeZeroTokenProvider(rawProviderId, petSettings.zeroToken.provider);
    return statusFromEmbedded(await zeroTokenRuntime.getStatus(providerId));
  });
  ipcMain.handle("zero-token:start", (_event, rawConfig: unknown) => {
    const config = rawConfig && typeof rawConfig === "object" ? normalizeZeroTokenSettings(rawConfig) : petSettings.zeroToken;
    return zeroTokenRuntime.initialize().then(() => zeroTokenRuntime.getStatus(config.provider)).then(statusFromEmbedded);
  });
  ipcMain.handle("zero-token:stop", async () => {
    zeroTokenRuntime.dispose();
    return statusFromEmbedded({
      provider: petSettings.zeroToken.provider,
      name: "Zero Token",
      status: "stopped",
      detail: "Zero Token 已停止",
      lastError: null,
      updatedAt: Date.now(),
    });
  });
  ipcMain.handle("zero-token:restart", (_event, rawConfig: unknown) => {
    const config = rawConfig && typeof rawConfig === "object" ? normalizeZeroTokenSettings(rawConfig) : petSettings.zeroToken;
    zeroTokenRuntime.dispose();
    return zeroTokenRuntime.initialize().then(() => zeroTokenRuntime.getStatus(config.provider)).then(statusFromEmbedded);
  });
  ipcMain.handle("zero-token:health", (_event, rawConfig: unknown) => {
    const config = rawConfig && typeof rawConfig === "object" ? normalizeZeroTokenSettings(rawConfig) : petSettings.zeroToken;
    return zeroTokenRuntime.getStatus(config.provider).then(statusFromEmbedded).then((status) => status.runtimeProvider);
  });
  ipcMain.handle("zero-token:check-login", (_event, rawConfig: unknown) => {
    const config = rawConfig && typeof rawConfig === "object" ? normalizeZeroTokenSettings(rawConfig) : petSettings.zeroToken;
    return zeroTokenRuntime.getStatus(config.provider).then(statusFromEmbedded).then((status) => status.runtimeProvider);
  });
  ipcMain.handle("zero-token:login-runtime", (_event, rawConfig: unknown, rawProviderId: unknown) => {
    const config = rawConfig && typeof rawConfig === "object" ? normalizeZeroTokenSettings(rawConfig) : petSettings.zeroToken;
    const providerId = normalizeZeroTokenProvider(rawProviderId, config.provider);
    return zeroTokenRuntime.login(providerId).then(statusFromEmbedded);
  });
  ipcMain.handle("zero-token:logout-runtime", (_event, rawConfig: unknown, rawProviderId: unknown) => {
    const config = rawConfig && typeof rawConfig === "object" ? normalizeZeroTokenSettings(rawConfig) : petSettings.zeroToken;
    const providerId = normalizeZeroTokenProvider(rawProviderId, config.provider);
    return zeroTokenRuntime.logout(providerId).then(statusFromEmbedded);
  });
  ipcMain.handle("zero-token:logs", () => []);
  ipcMain.handle("zero-token:refresh-models", async (_event, rawConfig: unknown) => {
    const config = rawConfig && typeof rawConfig === "object" ? normalizeZeroTokenSettings(rawConfig) : petSettings.zeroToken;
    return statusFromEmbedded(await zeroTokenRuntime.getStatus(config.provider));
  });
  ipcMain.handle("zero-token:providers", () => {
    return Promise.all(zeroTokenRuntime.getAvailableProviders().map(async (provider) => ({
      id: provider.id,
      name: provider.name,
      website: provider.loginUrl,
      authenticated: (await zeroTokenRuntime.getStatus(provider.id)).status === "ready",
      modelCount: 0,
    })));
  });
  ipcMain.handle("zero-token:models", (_event, rawConfig: unknown) => {
    void rawConfig;
    return [];
  });
  ipcMain.handle("zero-token:login", (_event, rawConfig: unknown, rawProviderId: unknown) => {
    const config = rawConfig && typeof rawConfig === "object"
      ? normalizeZeroTokenSettings(rawConfig)
      : petSettings.zeroToken;
    const providerId = normalizeZeroTokenProvider(rawProviderId, config.provider);
    return zeroTokenRuntime.login(providerId).then(statusFromEmbedded);
  });
  ipcMain.handle("zero-token:logout", (_event, rawConfig: unknown, rawProviderId: unknown) => {
    const config = rawConfig && typeof rawConfig === "object"
      ? normalizeZeroTokenSettings(rawConfig)
      : petSettings.zeroToken;
    const providerId = normalizeZeroTokenProvider(rawProviderId, config.provider);
    return zeroTokenRuntime.logout(providerId).then(statusFromEmbedded);
  });
  ipcMain.handle("zero-token:open-login-window", (_event, rawConfig: unknown, rawProviderId: unknown) => {
    const config = rawConfig && typeof rawConfig === "object"
      ? normalizeZeroTokenSettings(rawConfig)
      : petSettings.zeroToken;
    const providerId = normalizeZeroTokenProvider(rawProviderId, config.provider);
    return zeroTokenRuntime.initialize().then(() => statusFromEmbedded(zeroTokenRuntime.openLoginWindow(providerId)));
  });
  ipcMain.handle("zero-token:open-dashboard", async (_event, rawConfig: unknown) => {
    const config = rawConfig && typeof rawConfig === "object"
      ? normalizeZeroTokenSettings(rawConfig)
      : petSettings.zeroToken;
    return zeroTokenRuntime.initialize().then(() => {
      zeroTokenRuntime.openLoginWindow(config.provider);
      return { ok: true, detail: `已打开 ${config.provider} 登录窗口` };
    });
  });
  ipcMain.handle("ccswitch:sync", (_event, rawSourceIds: unknown): CcSwitchImportResult => {
    const sourceIds = Array.isArray(rawSourceIds)
      ? rawSourceIds.filter((value): value is string => typeof value === "string").map((value) => value.trim()).filter(Boolean)
      : undefined;
    return bindCcSwitchProfiles(sourceIds);
  });
  ipcMain.handle("updates:check", (event): Promise<UpdateCheckResult> => {
    const requester = BrowserWindow.fromWebContents(event.sender);
    if (!requester || (requester !== mainWindow && requester !== settingsWindow)) {
      throw new Error("更新请求来源无效。");
    }
    return checkForUpdate(app.getVersion());
  });
  ipcMain.handle("updates:download", async (event, rawKind: unknown) => {
    const requester = BrowserWindow.fromWebContents(event.sender);
    if (!requester || (requester !== mainWindow && requester !== settingsWindow)) return { ok: false, detail: "更新请求来源无效。" };
    if (!isPackagedApp) return { ok: false, detail: "开发模式下已禁用程序自更新。" };
    if (process.platform !== "win32" || process.arch !== "x64") return { ok: false, detail: "当前平台暂不支持自动下载更新。" };
    if (rawKind !== "nsis" && rawKind !== "portable") return { ok: false, detail: "更新类型无效。" };
    if (activeUpdateDownloadJob) return { ok: false, detail: "已有更新正在下载。" };
    const controller = new AbortController();
    const destinationDirectory = join(app.getPath("temp"), "PenguinDesktopPet-updates", randomUUID());
    const job: ActiveUpdateDownloadJob = { controller, owner: requester, phase: "downloading" };
    activeUpdateDownloadJob = job;
    const contents = requester.webContents;
    const abortForOwnerLoss = () => controller.abort();
    requester.once("close", abortForOwnerLoss);
    requester.once("closed", abortForOwnerLoss);
    contents.once("destroyed", abortForOwnerLoss);
    contents.on("render-process-gone", abortForOwnerLoss);
    const isJobAlive = () => activeUpdateDownloadJob === job
      && !controller.signal.aborted
      && !requester.isDestroyed()
      && !contents.isDestroyed();
    const expectedFileName = `PenguinDesktopPet-update-${rawKind}.exe`;
    const installerPath = join(destinationDirectory, expectedFileName);
    let retainVerifiedAsset = false;
    const cleanupJobFiles = async () => {
      await Promise.all([
        rm(installerPath, { force: true }).catch(() => undefined),
        rm(`${installerPath}.partial`, { force: true }).catch(() => undefined),
      ]);
    };
    const onProgress = (progress: UpdateDownloadProgress) => {
      if (isJobAlive()) contents.send("updates:progress", progress);
    };
    try {
      const result = await downloadVerifiedUpdate(rawKind, destinationDirectory, onProgress, controller.signal);
      if (!result.ok || result.fileName !== expectedFileName) return result;
      if (!isJobAlive()) return { ok: false, detail: "更新下载已取消或窗口已关闭。" };
      job.phase = "confirming";
      if (result.kind === "nsis") {
        const confirmation = await dialog.showMessageBox(requester, {
          type: "question",
          buttons: ["启动安装程序", "稍后"],
          defaultId: 0,
          cancelId: 1,
          title: "安装更新",
          message: "更新安装包已通过签名、大小和 SHA-256 校验。现在启动安装程序吗？",
        });
        if (!isJobAlive()) return { ok: false, detail: "更新下载已取消或窗口已关闭。" };
        if (confirmation.response !== 0) return { ok: false, detail: "已取消启动安装程序，验证文件已清理。" };
        job.phase = "launching";
        if (!isJobAlive()) return { ok: false, detail: "更新下载已取消或窗口已关闭。" };
        const installer = spawn(installerPath, ["--updated"], { detached: true, stdio: "ignore", windowsHide: false });
        try {
          await new Promise<void>((resolve, reject) => {
            installer.once("spawn", resolve);
            installer.once("error", reject);
          });
        } catch {
          return { ok: false, detail: "安装程序启动失败，验证文件已清理。" };
        }
        installer.unref();
        retainVerifiedAsset = true;
        setTimeout(() => app.quit(), 500);
        return { ok: true, detail: "安装程序已启动，桌宠即将退出；安装完成后会重新打开。" };
      }
      const confirmation = await dialog.showMessageBox(requester, {
        type: "info",
        buttons: ["打开文件位置", "稍后"],
        defaultId: 0,
        cancelId: 1,
        title: "便携版更新已验证",
        message: "便携版安装包已通过校验。请先退出桌宠，再手动替换旧文件。",
      });
      if (!isJobAlive()) return { ok: false, detail: "更新下载已取消或窗口已关闭。" };
      if (confirmation.response !== 0) return { ok: false, detail: "已取消打开文件位置，验证文件已清理。" };
      job.phase = "launching";
      if (!isJobAlive()) return { ok: false, detail: "更新下载已取消或窗口已关闭。" };
      shell.showItemInFolder(installerPath);
      retainVerifiedAsset = true;
      return { ok: true, detail: "便携版更新已验证；关闭桌宠后请手动替换旧文件。" };
    } catch {
      return { ok: false, detail: controller.signal.aborted ? "更新下载已取消或窗口已关闭。" : "更新下载失败，验证文件已清理。" };
    } finally {
      requester.removeListener("close", abortForOwnerLoss);
      requester.removeListener("closed", abortForOwnerLoss);
      contents.removeListener("destroyed", abortForOwnerLoss);
      contents.removeListener("render-process-gone", abortForOwnerLoss);
      if (activeUpdateDownloadJob === job) activeUpdateDownloadJob = null;
      if (!retainVerifiedAsset) await cleanupJobFiles();
    }
  });
  ipcMain.handle("updates:cancel", (event) => {
    const requester = BrowserWindow.fromWebContents(event.sender);
    if (!requester || (requester !== mainWindow && requester !== settingsWindow)) return { ok: false, detail: "更新请求来源无效。" };
    const job = activeUpdateDownloadJob;
    if (!job || job.owner !== requester || job.phase === "launching") return { ok: false, detail: "没有可由此窗口取消的更新下载。" };
    job.controller.abort();
    return { ok: true, detail: "正在取消更新下载。" };
  });
  ipcMain.handle("updates:open-release", async (event, rawUrl: unknown) => {
    const requester = BrowserWindow.fromWebContents(event.sender);
    if (!requester || (requester !== mainWindow && requester !== settingsWindow)) {
      return { ok: false, detail: "GitHub 地址无效。" };
    }
    if (typeof rawUrl !== "string") return { ok: false, detail: "GitHub 地址无效。" };
    try {
      const url = new URL(rawUrl);
      const projectPath = "/501hahaha/PenguinDesktopPet";
      const releasesPath = `${projectPath}/releases`;
      const isAllowedPath = url.pathname === projectPath
        || url.pathname === releasesPath
        || url.pathname.startsWith(`${releasesPath}/`);
      if (url.protocol !== "https:" || url.username || url.password || url.hostname !== "github.com" || !isAllowedPath) {
        return { ok: false, detail: "仅允许打开官方 GitHub 项目或 Release 页面。" };
      }
      await shell.openExternal(url.toString());
      return { ok: true, detail: "已在浏览器中打开 GitHub。" };
    } catch {
      return { ok: false, detail: "GitHub 页面打开失败。" };
    }
  });
  // 受控外部链接：仅允许钉钉官方开放平台主机的 HTTPS 链接，其余一律拒绝。
  ipcMain.handle("links:open-external", async (_event, rawUrl: unknown) => {
    if (typeof rawUrl !== "string" || !rawUrl.trim()) return { ok: false, detail: "链接地址无效" };
    let url: URL;
    try {
      url = new URL(rawUrl.trim());
    } catch {
      return { ok: false, detail: "链接地址无效" };
    }
    if (url.protocol !== "https:" || !DINGTALK_ONBOARDING_HOSTS.has(url.hostname)) {
      return { ok: false, detail: "仅支持打开钉钉官方开放平台链接" };
    }
    try {
      await shell.openExternal(url.toString());
      return { ok: true, detail: "已在浏览器中打开" };
    } catch {
      return { ok: false, detail: "链接打开失败" };
    }
  });
  ipcMain.on("pet:drag-start", (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return;
    userHasInteractedWithPetWindow = true;
    const [windowX, windowY] = mainWindow.getPosition();
    const cursor = screen.getCursorScreenPoint();
    const desktop = getVirtualDesktopBounds();
    const [windowWidth, windowHeight] = mainWindow.getSize();
    activeWindowDrag = {
      sender: event.sender,
      windowX,
      windowY,
      cursorX: cursor.x,
      cursorY: cursor.y,
      lastCursorX: cursor.x,
      lastCursorY: cursor.y,
      lastWindowX: windowX,
      lastWindowY: windowY,
      shapeBounds: currentPetWindowClampShape(),
      desktop,
      windowWidth,
      windowHeight,
    };
  });
  ipcMain.on("pet:move", (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || activeWindowDrag?.sender !== event.sender) return;

    // Read the cursor in the main process. PointerEvent.screenX/Y are renderer
    // CSS coordinates and can use a different scale on high-DPI monitors;
    // screen.getCursorScreenPoint() and setPosition() use the same native DIP
    // coordinate space.
    const cursor = screen.getCursorScreenPoint();
    if (cursor.x === activeWindowDrag.lastCursorX && cursor.y === activeWindowDrag.lastCursorY) return;
    activeWindowDrag.lastCursorX = cursor.x;
    activeWindowDrag.lastCursorY = cursor.y;

    const nextX = activeWindowDrag.windowX + cursor.x - activeWindowDrag.cursorX;
    const nextY = activeWindowDrag.windowY + cursor.y - activeWindowDrag.cursorY;
    const position = clampPetWindowPosition(
      nextX,
      nextY,
      activeWindowDrag.desktop,
      activeWindowDrag.windowWidth,
      activeWindowDrag.windowHeight,
      activeWindowDrag.shapeBounds,
    );
    if (position.x === activeWindowDrag.lastWindowX && position.y === activeWindowDrag.lastWindowY) return;

    if (process.platform === "win32") {
      // Electron's setPosition reuses the read-back size. At fractional DPI,
      // moving that rounded size can resize the HWND and reenter the resize handler.
      applyPetWindowBounds(mainWindow, { ...position, width: PET_WINDOW_WIDTH, height: currentPetWindowHeight() });
    } else {
      mainWindow.setPosition(position.x, position.y, false);
    }
    activeWindowDrag.lastWindowX = position.x;
    activeWindowDrag.lastWindowY = position.y;
  });
  ipcMain.on("pet:drag-end", (event) => {
    if (activeWindowDrag?.sender !== event.sender) return;
    activeWindowDrag = null;
  });
  ipcMain.on("pet:mouse-passthrough", (event, ignore: unknown) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || typeof ignore !== "boolean") return;
    setPetWindowMousePassthrough(mainWindow, ignore);
  });

  ipcMain.handle("pet:task-tray-expanded", async (event, expanded: unknown): Promise<boolean> => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents || typeof expanded !== "boolean") return false;
    const targetWindow = mainWindow;
    const generation = ++taskTrayViewportRequestGeneration;
    setPetWindowExpanded(expanded);
    enforcePetWindowBounds();
    const targetHeight = currentPetWindowHeight();
    const initialOuterHeight = targetWindow.getBounds().height;
    const initialContentHeight = targetWindow.getContentBounds().height;
    const acknowledged = await confirmTaskTrayViewportHeight({
      targetHeight,
      readContentHeight: () => targetWindow.isDestroyed() ? Number.NaN : targetWindow.getContentBounds().height,
      isCurrent: () => generation === taskTrayViewportRequestGeneration
        && mainWindow === targetWindow
        && !targetWindow.isDestroyed()
        && currentPetWindowHeight() === targetHeight,
    });
    const current = generation === taskTrayViewportRequestGeneration
      && mainWindow === targetWindow
      && !targetWindow.isDestroyed()
      && currentPetWindowHeight() === targetHeight;
    const finalOuterHeight = targetWindow.isDestroyed() ? Number.NaN : targetWindow.getBounds().height;
    const finalContentHeight = targetWindow.isDestroyed() ? Number.NaN : targetWindow.getContentBounds().height;
    if (!acknowledged) {
      console.warn(`[TaskTrayViewport] generation=${generation} expanded=${expanded} target=${targetHeight} outer=${initialOuterHeight}->${finalOuterHeight} content=${initialContentHeight}->${finalContentHeight} current=${current} ack=${acknowledged}`);
    }
    return acknowledged;
  });

  ipcMain.on("pet:set-shape", (event, rawRects: unknown) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || !Array.isArray(rawRects)) return;
    if (rawRects.length > MAX_WINDOW_SHAPE_RECTS) return;

    const rects: WindowShapeRect[] = [];
    for (const rawRect of rawRects) {
      if (!rawRect || typeof rawRect !== "object") return;
      const rect = rawRect as Record<string, unknown>;
      const x = rect.x;
      const y = rect.y;
      const width = rect.width;
      const height = rect.height;
      if (
        typeof x !== "number" ||
        typeof y !== "number" ||
        typeof width !== "number" ||
        typeof height !== "number" ||
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        !Number.isFinite(width) ||
        !Number.isFinite(height) ||
        width <= 0 ||
        height <= 0 ||
        x < 0 ||
        y < 0 ||
        x + width > PET_WINDOW_WIDTH ||
        y + height > PET_WINDOW_HEIGHT
      ) {
        return;
      }
      rects.push({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) });
    }

    // Keep the alpha bounds for edge dragging, but do not apply a binary
    // native region. Windows regions quantize the animated feather edge into
    // stair-step pixels; the transparent Canvas already renders the alpha
    // smoothly and handles hit testing through mouse passthrough.
    if (rects.length === 0) {
      petShapeBounds = null;
    } else {
      petShapeBounds = rects.reduce<WindowShapeBounds>(
        (bounds, rect) => ({
          left: Math.min(bounds.left, rect.x),
          top: Math.min(bounds.top, rect.y),
          right: Math.max(bounds.right, rect.x + rect.width),
          bottom: Math.max(bounds.bottom, rect.y + rect.height),
        }),
        { left: PET_WINDOW_WIDTH, top: PET_WINDOW_HEIGHT, right: 0, bottom: 0 },
      );
    }
    publishPetWindowEdge();
  });

  // 微信桥：PENGUIN_WECHAT_ENABLED=1 时启用；事件统一从主进程转发到 renderer
  ipcMain.handle("settings:get", () => getPetSettings());
  ipcMain.handle("startup:status", () => getLaunchAtStartupStatus());
  ipcMain.handle("startup:set", (_event, enabled: unknown) => {
    if (typeof enabled !== "boolean") return { ...getLaunchAtStartupStatus(), ok: false, detail: "开机启动参数无效。" };
    return setLaunchAtStartup(enabled);
  });
  const assertBalanceQuotaWindow = (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): void => {
    const ownerWindow = BrowserWindow.fromWebContents(event.sender);
    if (!ownerWindow || (ownerWindow !== mainWindow && ownerWindow !== settingsWindow)) {
      throw new Error("余额/额度状态只允许桌宠和设置窗口读取");
    }
  };
  ipcMain.handle("balance-quota:status", (event) => {
    assertBalanceQuotaWindow(event);
    return balanceQuotaCollectionManager.status()[0]?.snapshot ?? emptyBalanceQuotaSnapshot();
  });
  ipcMain.handle("balance-quota:refresh", async (event) => {
    assertBalanceQuotaWindow(event);
    return (await balanceQuotaCollectionManager.refresh())[0]?.snapshot ?? emptyBalanceQuotaSnapshot();
  });
  ipcMain.on("balance-quota:subscribe", (event) => {
    try {
      assertBalanceQuotaWindow(event);
      event.sender.send("balance-quota:changed", balanceQuotaCollectionManager.status()[0]?.snapshot ?? emptyBalanceQuotaSnapshot());
    } catch {
      // Ignore subscriptions from unknown web contents.
    }
  });
  ipcMain.handle("balance-quota:providers-status", (event) => {
    assertBalanceQuotaWindow(event);
    return balanceQuotaCollectionManager.status();
  });
  ipcMain.handle("balance-quota:providers-refresh", async (event) => {
    assertBalanceQuotaWindow(event);
    return balanceQuotaCollectionManager.refresh();
  });
  ipcMain.on("balance-quota:providers-subscribe", (event) => {
    try {
      assertBalanceQuotaWindow(event);
      event.sender.send("balance-quota:providers-changed", balanceQuotaCollectionManager.status());
    } catch {
      // Ignore subscriptions from unknown web contents.
    }
  });
  ipcMain.handle("pet-perception:status", (event) => {
    const ownerWindow = BrowserWindow.fromWebContents(event.sender);
    if (!ownerWindow || (ownerWindow !== mainWindow && ownerWindow !== settingsWindow)) {
      throw new Error("桌宠感知状态只允许桌宠窗口读取");
    }
    return agentPerceptionService?.getSnapshot() ?? null;
  });
  ipcMain.handle("pet-perception:trigger", async (event, rawSignal: unknown) => {
    const ownerWindow = BrowserWindow.fromWebContents(event.sender);
    if (!ownerWindow || (ownerWindow !== mainWindow && ownerWindow !== settingsWindow)) {
      throw new Error("桌宠感知触发只允许桌宠窗口读取");
    }
    if (typeof rawSignal !== "string") throw new Error("感知信号无效");
    if (!agentPerceptionService) throw new Error("桌宠感知服务尚未启动");
    return agentPerceptionService.trigger(rawSignal);
  });
  ipcMain.on("pet-perception:subscribe", (event) => {
    if (event.sender.isDestroyed()) return;
    const unsubscribe = agentPerceptionService?.subscribe((perceptionEvent) => {
      if (!event.sender.isDestroyed()) event.sender.send("pet-perception:event", perceptionEvent);
    });
    event.sender.once("destroyed", () => unsubscribe?.());
  });
  // 快照订阅：与瞬时事件订阅相互独立，只对桌宠/设置窗口放行（与 pet-perception:status 一致）。
  ipcMain.on("pet-perception:snapshot-subscribe", (event) => {
    const ownerWindow = BrowserWindow.fromWebContents(event.sender);
    if (!ownerWindow || (ownerWindow !== mainWindow && ownerWindow !== settingsWindow)) return;
    if (event.sender.isDestroyed()) return;
    const unsubscribe = agentPerceptionService?.subscribeSnapshot((snapshot) => {
      if (!event.sender.isDestroyed()) event.sender.send("pet-perception:snapshot", snapshot);
    });
    event.sender.once("destroyed", () => unsubscribe?.());
  });
  ipcMain.handle("agent-tasks:status", (event) => {
    const ownerWindow = BrowserWindow.fromWebContents(event.sender);
    if (!ownerWindow || (ownerWindow !== mainWindow && ownerWindow !== settingsWindow)) {
      throw new Error("Agent 任务状态只允许桌宠窗口读取");
    }
    return agentTaskObserver?.getSnapshot() ?? {
      enabled: false,
      observedAt: new Date().toISOString(),
      tasks: [],
      recentCompletions: [],
    };
  });
  ipcMain.on("agent-tasks:subscribe", (event) => {
    const ownerWindow = BrowserWindow.fromWebContents(event.sender);
    if (!ownerWindow || (ownerWindow !== mainWindow && ownerWindow !== settingsWindow) || event.sender.isDestroyed()) return;
    const snapshot = agentTaskObserver?.getSnapshot();
    if (snapshot) event.sender.send("agent-tasks:snapshot", snapshot);
    const unsubscribe = agentTaskObserver?.subscribeSnapshot((next) => {
      if (!event.sender.isDestroyed()) event.sender.send("agent-tasks:snapshot", next);
    });
    event.sender.once("destroyed", () => unsubscribe?.());
  });
  ipcMain.handle("desktop-command:submit", (event, rawRequest: unknown) => {
    const ownerWindow = BrowserWindow.fromWebContents(event.sender);
    if (!ownerWindow || (ownerWindow !== mainWindow && ownerWindow !== settingsWindow)) throw new Error("桌面命令只允许桌宠窗口调用");
    return petAgentDesktopCommandService?.submit(rawRequest) ?? { ok: false, feedback: { taskId: "", sessionId: "", status: "failed", detail: "桌面命令服务尚未启动", timestamp: new Date().toISOString() } };
  });
  ipcMain.handle("desktop-command:approve", (event, rawApproval: unknown) => {
    const ownerWindow = BrowserWindow.fromWebContents(event.sender);
    if (!ownerWindow || (ownerWindow !== mainWindow && ownerWindow !== settingsWindow)) throw new Error("桌面命令只允许桌宠窗口调用");
    return petAgentDesktopCommandService?.approve(rawApproval) ?? { ok: false, feedback: { taskId: "", sessionId: "", status: "failed", detail: "桌面命令服务尚未启动", timestamp: new Date().toISOString() } };
  });
  ipcMain.handle("desktop-command:cancel", (event, rawCancel: unknown) => {
    if (!isTrustedAppWindowSender(event.sender)) throw new Error("桌面命令只允许桌宠窗口调用");
    return petAgentDesktopCommandService?.cancel(rawCancel) ?? { ok: false, feedback: { taskId: "", sessionId: "", status: "failed", detail: "桌面命令服务尚未启动", timestamp: new Date().toISOString() } };
  });
  const desktopCommandSubscriptions = new Map<string, () => void>();
  const desktopSubscriptionKey = (sender: Electron.WebContents, rawId: unknown): string | null => {
    if (!isTrustedAppWindowSender(sender) || typeof rawId !== "string" || !/^[A-Za-z0-9_-]{8,80}$/.test(rawId)) return null;
    return `${sender.id}:${rawId}`;
  };
  ipcMain.on("desktop-command:subscribe", (event, rawId: unknown) => {
    const subscriptionId = desktopSubscriptionKey(event.sender, rawId);
    if (!subscriptionId || event.sender.isDestroyed()) return;
    desktopCommandSubscriptions.get(subscriptionId)?.();
    const unsubscribe = petAgentDesktopCommandService?.subscribe((feedback) => {
      if (!event.sender.isDestroyed()) event.sender.send("desktop-command:feedback", feedback);
    });
    if (unsubscribe) {
      desktopCommandSubscriptions.set(subscriptionId, unsubscribe);
      event.sender.once("destroyed", () => {
        desktopCommandSubscriptions.get(subscriptionId)?.();
        desktopCommandSubscriptions.delete(subscriptionId);
      });
    }
  });
  ipcMain.on("desktop-command:unsubscribe", (event, rawId: unknown) => {
    const subscriptionId = desktopSubscriptionKey(event.sender, rawId);
    if (!subscriptionId) return;
    desktopCommandSubscriptions.get(subscriptionId)?.();
    desktopCommandSubscriptions.delete(subscriptionId);
  });
  ipcMain.handle("agent-endpoints:status", (event) => {
    const ownerWindow = BrowserWindow.fromWebContents(event.sender);
    if (!ownerWindow || (ownerWindow !== mainWindow && ownerWindow !== settingsWindow)) {
      throw new Error("Agent 宿主状态只允许桌宠窗口读取");
    }
    return agentEndpointRegistry?.getSnapshot() ?? {
      endpoints: [],
      bridge: { state: "offline", endpointPath: "", updatedAt: new Date().toISOString() },
      updatedAt: new Date().toISOString(),
    };
  });
  ipcMain.on("agent-endpoints:subscribe", (event) => {
    const ownerWindow = BrowserWindow.fromWebContents(event.sender);
    if (!ownerWindow || (ownerWindow !== mainWindow && ownerWindow !== settingsWindow) || event.sender.isDestroyed()) return;
    const snapshot = agentEndpointRegistry?.getSnapshot();
    if (snapshot) event.sender.send("agent-endpoints:snapshot", snapshot);
    const unsubscribe = agentEndpointRegistry?.subscribe((next) => {
      if (!event.sender.isDestroyed()) event.sender.send("agent-endpoints:snapshot", next);
    });
    event.sender.once("destroyed", () => unsubscribe?.());
  });
  ipcMain.handle("pet-styles:list", () => petSettings.petStyles);
  ipcMain.handle("pet-styles:assets", (_event, rawStyleId: unknown) => {
    const styleId = typeof rawStyleId === "string" && petSettings.petStyles.some((style) => style.id === rawStyleId)
      ? rawStyleId
      : DEFAULT_PET_STYLE_ID;
    return petStyleAssetUrls(styleId);
  });
  const petPlaybackUrl = new URL(process.env.ELECTRON_RENDERER_URL || pathToFileURL(join(__dirname, "../renderer/index.html")).href).href;
  const isProtectedPlaybackSender = (event: Electron.IpcMainInvokeEvent): boolean =>
    event.sender === mainWindow?.webContents && event.senderFrame === event.sender.mainFrame
    && event.senderFrame?.url === petPlaybackUrl;
  ipcMain.handle("pet-styles:protected-start", async (event, id: unknown, state: unknown) => {
    if (dataDeletionInProgress || appQuitting || !isProtectedPlaybackSender(event) || typeof id !== "string" || typeof state !== "string"
      || !isProtectedPetStyle(id) || id !== petSettings.activePetStyleId) return null;
    const owner = getProtectedPlaybackOwner();
    if (!owner) return null;
    const sequence = ++protectedPlaybackSequence;
    try {
      if (protectedPackageCache?.id !== id) {
        if (protectedPackageCache) void protectedPackageCache.value.then(({ close }) => close()).catch(() => undefined);
        protectedPackageCache = { id, value: getProtectedStyleStore().open(id, owner) };
      }
      const { bundle, key } = await protectedPackageCache.value;
      if (sequence !== protectedPlaybackSequence || id !== petSettings.activePetStyleId) return null;
      return protectedMedia.start(bundle, Buffer.from(key), state);
    } catch {
      if (sequence === protectedPlaybackSequence) stopProtectedPetPlayback();
      return null;
    }
  });
  ipcMain.handle("pet-styles:protected-frame", (event, id: unknown) =>
    isProtectedPlaybackSender(event) && typeof id === "string" ? protectedMedia.frame(id) : null);
  ipcMain.on("pet-styles:protected-stop", (event, id: unknown) => {
    if (isProtectedPlaybackSender(event) && typeof id === "string") protectedMedia.stop(id);
  });
  ipcMain.handle("pet-styles:import-folder", (event) => importPetStyleFolder(event));
  ipcMain.handle("pet-styles:import-state", (event, rawStyleId: unknown, rawState: unknown) => importPetStyleState(event, rawStyleId, rawState));
  ipcMain.handle("pet-styles:add-custom-state", (event, rawStyleId: unknown, rawName: unknown) => addCustomPetState(event, rawStyleId, rawName));
  ipcMain.handle("pet-styles:rename", (_event, rawStyleId: unknown, rawName: unknown) => renamePetStyle(rawStyleId, rawName));
  ipcMain.handle("pet-styles:remove-custom-state", (_event, rawStyleId: unknown, rawStateId: unknown) => removeCustomPetState(
    typeof rawStyleId === "string" ? rawStyleId : "",
    typeof rawStateId === "string" ? rawStateId : "",
  ));
  ipcMain.handle("pet-styles:remove", (_event, rawStyleId: unknown) => removePetStyle(typeof rawStyleId === "string" ? rawStyleId : ""));
  const petStoreUnavailable: PetStoreActionResult = { ok: false, status: "not-configured", detail: "商店服务尚未配置，未创建订单或试用权益。" };
  const petStoreSettingsUrl = pathToFileURL(join(__dirname, "../renderer/index.html"));
  petStoreSettingsUrl.searchParams.set("settings", "1");
  const requireTrustedPetStoreSender = (event: Electron.IpcMainInvokeEvent): void => {
    const frame = event.senderFrame;
    if (!settingsWindow || settingsWindow.isDestroyed() || event.sender !== settingsWindow.webContents
      || !frame || frame !== event.sender.mainFrame || frame.url !== petStoreSettingsUrl.href) {
      throw new Error("pet store access denied");
    }
  };
  const localPetStoreCatalog = (): PetStoreCatalogSnapshot => loadPetStoreCatalog({
    bindingsPath: join(app.getPath("userData"), PET_STORE_PRODUCT_BINDINGS_FILE),
    styles: petSettings.petStyles,
    idlePathForStyle: (styleId) => petStyleAssetPath(styleId, "idle"),
    urlForIdleStyle: (styleId) => `penguin-pet://${encodeURIComponent(styleId)}/${encodeURIComponent(PET_STYLE_ACTION_FILES.idle)}`,
  });
  ipcMain.handle("pet-store:client-status", (event): PetStoreClientSnapshot => {
    requireTrustedPetStoreSender(event);
    return { ...getPetStoreClient().snapshot(), ...(isPetStorePilotEnabled() ? { privatePilot: true } : {}) };
  });
  const authErrors = ["not-configured", "invalid-configuration", "invalid-input", "account-name-unavailable", "credentials-invalid", "rate-limited", "encryption-unavailable", "session-expired", "network-error", "server-error"] as const;
  const wechatLoginStartErrors = ["not-configured", "invalid-configuration", "rate-limited", "encryption-unavailable", "payment-not-configured", "network-error", "server-error"] as const;
  const wechatLoginStatusErrors = ["not-configured", "invalid-configuration", "invalid-input", "encryption-unavailable", "session-expired", "network-error", "server-error"] as const;
  ipcMain.handle("pet-store:register", async (event, accountName: unknown, password: unknown): Promise<PetStoreAuthActionResult> => {
    requireTrustedPetStoreSender(event);
    if (isPetStorePilotEnabled()) return { ok: false, status: "registration-unavailable", detail: "试用商店仅接受已开通的账号。" };
    if (typeof accountName !== "string" || typeof password !== "string") return petStoreFailure(new PetStoreClientError("invalid-input"), authErrors);
    try {
      await getPetStoreClient().register(accountName, password);
      return { ok: true, detail: "账号已创建，请登录以查看商店商品。" };
    } catch (error) { return petStoreFailure(error, authErrors); }
  });
  ipcMain.handle("pet-store:login", async (event, accountName: unknown, password: unknown): Promise<PetStoreAuthActionResult> => {
    requireTrustedPetStoreSender(event);
    if (typeof accountName !== "string" || typeof password !== "string") return petStoreFailure(new PetStoreClientError("invalid-input"), authErrors);
    try {
      const session = await getPetStoreClient().login(accountName, password);
      setProtectedPlaybackOwner(getPetStoreClient().protectedOwner());
      return { ok: true, detail: "已登录。", accountName: session.accountName, expiresAt: session.expiresAt };
    } catch (error) { return petStoreFailure(error, authErrors); }
  });
  ipcMain.handle("pet-store:wechat-login-start", async (event): Promise<PetStoreWechatLoginStartResult> => {
    requireTrustedPetStoreSender(event);
    try {
      const started = await getPetStoreClient().wechatLoginStart();
      return { ok: true, ticket: started.ticket, qrDataUrl: started.qrDataUrl, expiresAt: started.expiresAt };
    } catch (error) { return petStoreFailure(error, wechatLoginStartErrors); }
  });
  ipcMain.handle("pet-store:wechat-login-status", async (event, ticket: unknown): Promise<PetStoreWechatLoginStatusResult> => {
    requireTrustedPetStoreSender(event);
    if (typeof ticket !== "string") return petStoreFailure(new PetStoreClientError("invalid-input"), wechatLoginStatusErrors);
    try {
      const result = await getPetStoreClient().wechatLoginStatus(ticket);
      if (result.status === "confirmed") setProtectedPlaybackOwner(getPetStoreClient().protectedOwner());
      return result.status === "confirmed"
        ? { ok: true, status: "confirmed", detail: "已使用微信登录。", accountName: result.accountName, expiresAt: result.expiresAt }
        : { ok: true, status: "pending", detail: "等待手机确认…" };
    } catch (error) { return petStoreFailure(error, wechatLoginStatusErrors); }
  });
  ipcMain.handle("pet-store:logout", async (event): Promise<PetStoreAuthActionResult> => {
    requireTrustedPetStoreSender(event);
    try {
      protectedOwnerGeneration++;
      setProtectedPlaybackOwner(null);
      const result = await getPetStoreClient().logout();
      return result.remotelyRevoked
        ? { ok: true, detail: "已退出登录。" }
        : { ok: false, status: "network-error", detail: "本机已退出；服务器暂未确认撤销，令牌将在到期后失效。" };
    } catch (error) { return petStoreFailure(error, authErrors); }
  });
  ipcMain.handle("pet-store:catalog", async (event): Promise<PetStoreCatalogSnapshot> => {
    requireTrustedPetStoreSender(event);
    const local = localPetStoreCatalog();
    const client = getPetStoreClient();
    const session = client.snapshot();
    if (!session.configured) return { ...local, serviceStatus: session.status === "invalid-configuration" ? "invalid-configuration" : "not-configured" };
    if (!session.authenticated) return { ...local, serviceStatus: "authentication-required" };
    try {
      const localPreviewItems = new Set(local.items.filter((item) => item.preview?.kind === "local-managed").map((item) => item.itemId));
      const remote = await client.catalog(localPreviewItems);
      const localById = new Map(local.items.map((item) => [item.itemId, item]));
      const merged = remote.map((item) => {
        const candidate = localById.get(item.itemId);
        localById.delete(item.itemId);
        return candidate?.preview ? { ...item, preview: candidate.preview } : item;
      });
      return { status: "ready", serviceStatus: "ready", items: [...merged, ...localById.values()] };
    } catch (error) {
      const serviceStatus = error instanceof PetStoreClientError && error.code === "authentication-required"
        ? "authentication-required"
        : "unavailable";
      return { ...local, serviceStatus };
    }
  });
  ipcMain.handle("pet-store:entitlements", async (event): Promise<PetStoreEntitlementsSnapshot> => {
    requireTrustedPetStoreSender(event);
    const offline = petStoreEntitlements(loadPetStoreLicenseFile());
    const client = getPetStoreClient();
    const session = client.snapshot();
    if (!session.configured) return { status: offline.length ? "ready" : "not-configured", serviceStatus: session.status === "invalid-configuration" ? "invalid-configuration" : "not-configured", entitlements: offline, onlineEntitlements: [] };
    if (!session.authenticated) return { status: offline.length ? "ready" : "not-configured", serviceStatus: "authentication-required", entitlements: offline, onlineEntitlements: [] };
    try {
      const remote = await client.entitlements();
      const byId = new Map(offline.map((item) => [item.entitlementId, item]));
      for (const item of remote) byId.set(item.entitlementId, item);
      const entitlements = [...byId.values()];
      return { status: entitlements.length ? "ready" : "not-configured", serviceStatus: "ready", entitlements, onlineEntitlements: remote };
    } catch (error) {
      const serviceStatus = error instanceof PetStoreClientError && error.code === "authentication-required"
        ? "authentication-required"
        : "unavailable";
      return { status: offline.length ? "ready" : "not-configured", serviceStatus, entitlements: offline, onlineEntitlements: [] };
    }
  });
  const orderErrors = ["not-configured", "invalid-configuration", "invalid-input", "authentication-required", "session-expired", "payment-not-configured", "item-unavailable", "network-error", "server-error"] as const;
  const orderQueryErrors = ["not-configured", "invalid-configuration", "invalid-input", "authentication-required", "session-expired", "order-not-found", "network-error", "server-error"] as const;
  const downloadErrors = ["not-configured", "invalid-configuration", "invalid-input", "authentication-required", "session-expired", "order-not-paid", "refund-review", "entitlement-not-active", "bundle-unavailable", "download-invalid", "license-invalid", "install-failed", "settings-save-failed", "network-error", "server-error"] as const;
  ipcMain.handle("pet-store:create-order", async (event, rawItemId: unknown): Promise<PetStoreOrderActionResult> => {
    requireTrustedPetStoreSender(event);
    if (typeof rawItemId !== "string") return petStoreFailure(new PetStoreClientError("invalid-input"), orderErrors);
    try {
      const result = await getPetStoreClient().createOrder(rawItemId);
      return { ok: true, ...result };
    } catch (error) { return petStoreFailure(error, orderErrors); }
  });
  ipcMain.handle("pet-store:order", async (event, rawOrderId: unknown): Promise<PetStoreOrderQueryResult> => {
    requireTrustedPetStoreSender(event);
    if (typeof rawOrderId !== "string") return petStoreFailure(new PetStoreClientError("invalid-input"), orderQueryErrors);
    try { return { ok: true, order: await getPetStoreClient().order(rawOrderId) }; }
    catch (error) { return petStoreFailure(error, orderQueryErrors); }
  });
  ipcMain.handle("pet-store:orders", async (event): Promise<PetStoreOrdersSnapshot> => {
    requireTrustedPetStoreSender(event);
    const client = getPetStoreClient();
    const session = client.snapshot();
    if (!session.configured) return { status: "not-configured", serviceStatus: session.status === "invalid-configuration" ? "invalid-configuration" : "not-configured", orders: [] };
    if (!session.authenticated) return { status: "not-configured", serviceStatus: "authentication-required", orders: [] };
    try {
      const orders = await client.orders();
      const accountName = session.accountName;
      if (!accountName || client.snapshot().accountName !== accountName) {
        return { status: "not-configured", serviceStatus: "authentication-required", orders: [] };
      }
      const hidden = readPetStoreHiddenOrders(join(app.getPath("userData"), PET_STORE_HIDDEN_RECENT_ORDERS_FILE));
      const hiddenRecentOrderIds = orders
        .filter((order) => order.status !== "pending-payment" && hidden.has(petStoreHiddenOrderKey(accountName, order.orderId)))
        .map((order) => order.orderId);
      return { status: "ready", serviceStatus: "ready", orders, hiddenRecentOrderIds };
    }
    catch (error) {
      const status = error instanceof PetStoreClientError && error.code === "authentication-required" ? "authentication-required" : "unavailable";
      return { status: "not-configured", serviceStatus: status, orders: [] };
    }
  });
  ipcMain.handle("pet-store:remove-recent-orders", async (event, rawOrderIds: unknown): Promise<import("../settings/types").PetStoreRecentOrderRemovalResult> => {
    requireTrustedPetStoreSender(event);
    if (!Array.isArray(rawOrderIds) || rawOrderIds.length < 1 || rawOrderIds.length > 100
      || rawOrderIds.some((id) => typeof id !== "string" || !/^[A-Za-z0-9._~-]{1,128}$/.test(id))) {
      return { ok: false, detail: "请选择要删除的订单。" };
    }
    const client = getPetStoreClient();
    const accountName = client.snapshot().accountName;
    if (!accountName) return { ok: false, detail: "请先登录商店。" };
    try {
      const allowed = new Set((await client.orders()).filter((order) => order.status !== "pending-payment").map((order) => order.orderId));
      const orderIds = [...new Set<string>(rawOrderIds)];
      if (client.snapshot().accountName !== accountName || orderIds.some((id) => !allowed.has(id))) {
        return { ok: false, detail: "所选订单已变化，请刷新后重试。" };
      }
      const filePath = join(app.getPath("userData"), PET_STORE_HIDDEN_RECENT_ORDERS_FILE);
      const tempPath = `${filePath}.${randomUUID()}.tmp`;
      const hidden = readPetStoreHiddenOrders(filePath);
      for (const id of orderIds) {
        const key = petStoreHiddenOrderKey(accountName, id);
        hidden.delete(key);
        hidden.add(key);
      }
      try {
        writeFileSync(tempPath, JSON.stringify([...hidden].slice(-PET_STORE_HIDDEN_RECENT_ORDERS_LIMIT)), { mode: 0o600 });
        renameSync(tempPath, filePath);
      } finally {
        try { unlinkSync(tempPath); } catch { /* No temporary file remains on a successful rename. */ }
      }
      return { ok: true, hiddenOrderIds: orderIds };
    } catch {
      return { ok: false, detail: "暂时无法从最近订单移除，请重试。" };
    }
  });
  const paymentPresentationErrors = ["not-configured", "invalid-configuration", "invalid-input", "authentication-required", "session-expired", "payment-presentation-unavailable", "network-error", "server-error"] as const;
  ipcMain.handle("pet-store:payment-presentation", async (event, rawOrderId: unknown): Promise<PetStorePaymentPresentationResult> => {
    requireTrustedPetStoreSender(event);
    if (typeof rawOrderId !== "string") return petStoreFailure(new PetStoreClientError("invalid-input"), paymentPresentationErrors);
    const client = getPetStoreClient();
    try {
      const result = await client.paymentPresentation(rawOrderId);
      if ("updatedOrder" in result) return { ok: false, status: "order-updated", detail: "订单状态已更新。", order: result.updatedOrder };
      return { ok: true, ...result };
    } catch (error) { return petStoreFailure(error, paymentPresentationErrors); }
  });
  ipcMain.handle("pet-store:download-install", async (event, rawOrderId: unknown): Promise<PetStorePurchaseInstallResult> => {
    requireTrustedPetStoreSender(event);
    if (typeof rawOrderId !== "string") return petStoreFailure(new PetStoreClientError("invalid-input"), downloadErrors);
    if (protectedInstallBusy) return { ok: false, status: "install-failed", detail: "另一套风格正在安装，请稍后重试。" };
    protectedInstallBusy = true;
    try {
      const client = getPetStoreClient();
      const requestGeneration = protectedOwnerGeneration;
      const downloaded = await client.downloadProtectedStyle(rawOrderId, getProtectedDevice());
      if (protectedOwnerGeneration !== requestGeneration || client.protectedOwner() !== downloaded.owner) {
        throw new PetStoreClientError("authentication-required");
      }
      setProtectedPlaybackOwner(downloaded.owner);
      const installGeneration = protectedOwnerGeneration;
      let previousPetStyles = petSettings.petStyles;
      const { style, itemId } = await getProtectedStyleStore().install(downloaded.bytes, downloaded.owner, (candidate) => {
        if (protectedOwnerGeneration !== installGeneration || client.protectedOwner() !== downloaded.owner) return false;
        previousPetStyles = petSettings.petStyles;
        petSettings.petStyles = normalizePetStyles([...previousPetStyles.filter(({ id }) => id !== candidate.id), candidate]);
        return persistPetSettingsForPetStyleImport();
      }, () => { petSettings.petStyles = previousPetStyles; });
      stopProtectedPetPlayback();
      try { broadcastPetSettings(); } catch (error) { console.warn("Unable to broadcast installed pet store style.", error); }
      return { ok: true, status: "installed", detail: `${style.name} 已安装，可在本机离线播放。`, itemId, style, settings: getPetSettings() };
    } catch (error) {
      if (error instanceof PetStoreClientError && error.code === "route-not-found") {
        return { ok: false, status: "install-failed", detail: "商城暂未开放此风格的下载，请稍后重试。" };
      }
      if (error instanceof PetStoreClientError) return petStoreFailure(error, downloadErrors);
      return { ok: false, status: "install-failed", detail: "当前设备无法完成风格安装，已有风格已保留。" };
    } finally { protectedInstallBusy = false; }
  });
  ipcMain.handle("pet-store:redeem", (event, rawCode: unknown): PetStoreActionResult => {
    requireTrustedPetStoreSender(event);
    const now = Date.now();
    const verified = verifyPetStoreLicense(rawCode, now);
    if (verified.ok && isCommercialProtectedItem(verified.payload.itemId)) {
      return { ok: false, status: "invalid-code", detail: "请使用原商城账号恢复购买并安装此风格。" };
    }
    const file = loadPetStoreLicenseFile();
    const redeemed = redeemPetStoreLicense(rawCode, file, now);
    if (!redeemed.ok) {
      const detail = redeemed.reason === "already-redeemed"
        ? "这个激活码已经兑换过了。"
        : redeemed.reason === "key-item-not-allowed"
          ? "这个激活码不适用于此商品。"
        : redeemed.reason === "license-limit-reached"
          ? "本机保存的激活码已达上限，请先移除不再使用的授权。"
          : "激活码无效、已过期，或不是本应用签发的。";
      return { ok: false, status: redeemed.reason, detail };
    }
    // Persist before reporting success: a code the user believes is redeemed must survive a
    // restart, and the record is only ever a cache re-verified on load.
    const updated = withRedeemedLicense(file, typeof rawCode === "string" ? rawCode : "", new Date(now).toISOString());
    savePetStoreLicenseFile(updated);
    const entitlement = petStoreEntitlements(updated, now).find((item) => item.entitlementId === redeemed.payload.licenseId);
    if (!entitlement) return { ok: false, status: "invalid-code", detail: "激活码无效、已过期，或不是本应用签发的。" };
    return { ok: true, status: "redeemed", detail: "激活码已兑换。", entitlement };
  });
  ipcMain.handle("pet-store:start-rewarded-trial", (event): PetStoreActionResult => {
    requireTrustedPetStoreSender(event);
    return petStoreUnavailable;
  });
  /**
   * Redeem a code and install the style bundle it unlocks, in one step.
   *
   * Order is deliberate. The code is verified first (cheap, and the only part that can refuse a
   * forged grant), then the buyer picks the bundle file, then everything is installed, and only
   * then is the code recorded. Recording earlier would mark a code `already-redeemed` on an
   * install that then failed, leaving the buyer with nothing and no way to retry.
   *
   * The bundle is a file the buyer obtained out of band, so main reads it from a path it chose
   * itself through the dialog; the Renderer never supplies a path and never sees the bytes.
   */
  ipcMain.handle("pet-store:install-bundle", async (event, rawCode: unknown): Promise<PetStoreInstallActionResult> => {
    requireTrustedPetStoreSender(event);
    const now = Date.now();

    const verified = verifyPetStoreLicense(rawCode, now);
    if (!verified.ok) {
      const itemMismatch = verified.reason === "key-item-not-allowed";
      return {
        ok: false,
        status: itemMismatch ? "key-item-not-allowed" : "invalid-code",
        detail: itemMismatch ? "这个激活码不适用于此商品。" : "激活码无效、已过期，或不是本应用签发的。",
      };
    }
    if (isCommercialProtectedItem(verified.payload.itemId)) {
      return { ok: false, status: "invalid-code", detail: "请使用原商城账号恢复购买并安装此风格。" };
    }

    const ownerWindow = BrowserWindow.fromWebContents(event.sender) ?? settingsWindow ?? undefined;
    const options: OpenDialogOptions = {
      title: "选择风格包",
      properties: ["openFile"],
      filters: [{ name: "宠物风格包", extensions: ["ppsb"] }],
    };
    const picked = ownerWindow
      ? await dialog.showOpenDialog(ownerWindow, options)
      : await dialog.showOpenDialog(options);
    const bundlePath = picked.canceled ? undefined : picked.filePaths[0];
    if (!bundlePath) return { ok: false, status: "canceled", detail: "已取消导入。" };

    let bundleBytes: Buffer;
    try {
      const bundleStat = statSync(bundlePath);
      if (!bundleStat.isFile() || bundleStat.size <= 0 || bundleStat.size > MAX_BUNDLE_BYTES) {
        return { ok: false, status: "bundle-invalid", detail: "这个风格包大小不受支持。" };
      }
      bundleBytes = readFileSync(bundlePath);
    } catch {
      return { ok: false, status: "bundle-invalid", detail: "无法读取这个风格包文件。" };
    }

    const existingFile = loadPetStoreLicenseFile();
    const normalizedCode = typeof rawCode === "string" ? rawCode.replace(/\s+/g, "") : "";
    const alreadyRedeemed = existingFile.licenses.some((license) => license.code.replace(/\s+/g, "") === normalizedCode);
    if (!alreadyRedeemed) {
      const redeemed = redeemPetStoreLicense(rawCode, existingFile, now);
      if (!redeemed.ok) {
        const detail = redeemed.reason === "license-limit-reached"
          ? "本机保存的激活码已达上限，请先移除不再使用的授权。"
          : redeemed.reason === "key-item-not-allowed"
            ? "这个激活码不适用于此商品。"
          : "激活码无效、已过期，或不是本应用签发的。";
        return { ok: false, status: redeemed.reason, detail };
      }
    }

    const styleId = `style-${randomUUID()}`;
    const installed = await installPetStoreBundle({
      payload: verified.payload,
      bundleBytes,
      stylesRoot: petStyleRootPath(),
      styleId,
    });
    if (!installed.ok) return { ok: false, status: "bundle-invalid", detail: installed.detail };

    // Sanitized here rather than trusted from the manifest: the title is seller-chosen text
    // authenticated by the container, not by the license signature.
    const styleName = (installed.title ?? verified.payload.itemId).trim().slice(0, 40);
    const style: PetStyle = {
      id: styleId,
      name: styleName,
      source: "cloud",
      createdAt: new Date(now).toISOString(),
      configuredStates: installed.states,
      customStates: [],
    };
    const previousPetStyles = petSettings.petStyles;
    petSettings.petStyles = normalizePetStyles([...previousPetStyles, style]);
    if (!persistPetSettingsForPetStyleImport()) {
      petSettings.petStyles = previousPetStyles;
      // The extracted files are unreachable from the UI now, so leaving them would be an orphan.
      try { await rm(petStyleDirectoryPath(styleId), { recursive: true, force: true }); } catch { /* best effort cleanup */ }
      return { ok: false, status: "bundle-invalid", detail: "风格已解包，但设置保存失败；已回滚，请重试。" };
    }

    // Best effort, like redeem: the style is already installed, and the record is only a cache
    // that is re-verified on load, so failing to write it costs a re-paste rather than the grant.
    const updatedFile = alreadyRedeemed
      ? existingFile
      : withRedeemedLicense(existingFile, normalizedCode, new Date(now).toISOString());
    if (!alreadyRedeemed) savePetStoreLicenseFile(updatedFile);

    try {
      broadcastPetSettings();
    } catch (error) {
      console.warn("Unable to broadcast installed pet store style.", error);
    }

    const entitlement = petStoreEntitlementFor(verified.payload);
    if (!entitlement) return { ok: false, status: "invalid-code", detail: "激活码无效、已过期，或不是本应用签发的。" };
    return { ok: true, status: "installed", detail: `${styleName}：${installed.detail}`, style, entitlement, settings: getPetSettings() };
  });
  ipcMain.handle("character3d:select", (event) => {
    if (!isTrustedAppWindowSender(event.sender)) throw new Error("character 3D access denied");
    return importCharacter3D(event);
  });
  ipcMain.handle("character3d:resolve", (event, rawAssetId: unknown): Character3DResolveResult => {
    if (!isTrustedAppWindowSender(event.sender)) throw new Error("character 3D access denied");
    const assetId = typeof rawAssetId === "string" ? rawAssetId.trim() : "";
    const status = characterAssetStatus(assetId);
    const manifestPath = characterAssetPath(assetId, "character.json");
    if (status.status !== "configured" || !manifestPath) return { ...status, ok: false };
    try {
      return {
        ...status,
        ok: true,
        assetUrl: `penguin-character://${encodeURIComponent(assetId)}/character.glb`,
        manifest: JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>,
      };
    } catch {
      const failed = { ...status, status: "manifest-error" as const, detail: "角色配置文件无效。" };
      return { ...failed, ok: false };
    }
  });
  ipcMain.handle("character3d:status", (event) => {
    if (!isTrustedAppWindowSender(event.sender)) throw new Error("character 3D access denied");
    return character3dStatus;
  });
  ipcMain.handle("character3d:reload", (event) => {
    if (!isTrustedAppWindowSender(event.sender)) throw new Error("character 3D access denied");
    const status = characterAssetStatus(petSettings.character3d.assetId);
    setCharacter3DStatus(status.status === "configured" ? { ...status, status: "loading", detail: "正在加载 3D 角色…" } : status);
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("character3d:reload");
    return character3dStatus;
  });
  ipcMain.on("character3d:preview", (event, rawSettings: unknown) => {
    if (!isTrustedAppWindowSender(event.sender) || !isRecord(rawSettings)) return;
    const settings = normalizeCharacter3DSettings(rawSettings);
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("character3d:preview", settings);
  });
  ipcMain.on("character3d:runtime-status", (event, rawReport: unknown) => {
    if (BrowserWindow.fromWebContents(event.sender) !== mainWindow || !isRecord(rawReport)) return;
    const report = rawReport as Partial<Character3DRuntimeStatusReport>;
    const allowedStatuses: Character3DStatus[] = ["unconfigured", "configured", "loading", "loaded", "missing", "manifest-error", "load-error", "renderer-error"];
    if (typeof report.assetId !== "string" || !allowedStatuses.includes(report.status as Character3DStatus)) return;
    const current = characterAssetStatus(report.assetId);
    const detail = typeof report.detail === "string" ? normalizeSafeText(report.detail, 180) : current.detail;
    setCharacter3DStatus({ ...current, status: report.status as Character3DStatus, detail });
  });
  ipcMain.on("character3d:subscribe-status", (event) => {
    if (!isTrustedAppWindowSender(event.sender) || event.sender.isDestroyed()) return;
    event.sender.send("character3d:status", character3dStatus);
  });
  ipcMain.handle("settings:data-summary", () => buildLocalDataSummary());
  ipcMain.handle("memory:summary", (event) => {
    if (!isTrustedAppWindowSender(event.sender)) throw new Error("记忆服务只允许桌宠窗口读取");
    const summary = memoryStore?.summary() ?? {
      approved: 0,
      pending: 0,
      rejected: 0,
      archived: 0,
      databaseFilePresent: false,
      markdownFileCount: 0,
    };
    console.info(`[Memory] fetch summary approved=${summary.approved} pending=${summary.pending} rejected=${summary.rejected} archived=${summary.archived}`);
    return summary;
  });
  ipcMain.handle("memory:automation-status", (event) => {
    if (!isTrustedAppWindowSender(event.sender)) throw new Error("记忆服务只允许桌宠窗口读取");
    return getMemoryAutomationStatus();
  });
  ipcMain.handle("memory:list", (event, rawStatus: unknown) => {
    if (!isTrustedAppWindowSender(event.sender)) throw new Error("记忆服务只允许桌宠窗口读取");
    const status = rawStatus === "pending" || rawStatus === "approved" || rawStatus === "rejected" || rawStatus === "archived"
      ? rawStatus
      : undefined;
    const entries = memoryStore?.list(status) ?? [];
    const approved = entries.filter((entry) => entry.status === "approved");
    console.info(`[Memory] fetch entries status=${status ?? "all"} count=${entries.length} profile=${approved.filter((entry) => entry.scope === "user").length} other=${approved.filter((entry) => entry.scope !== "user").length} pending=${entries.filter((entry) => entry.status === "pending").length}`);
    return entries;
  });
  ipcMain.handle("memory:rebuild-recent", (event) => {
    if (!isTrustedAppWindowSender(event.sender)) throw new Error("memory service access denied");
    return rebuildMemoryFromRecentMessages();
  });
  ipcMain.handle("memory:search", (event, rawQuery: unknown) => {
    if (!isTrustedAppWindowSender(event.sender)) throw new Error("记忆服务只允许桌宠窗口读取");
    return memoryStore?.search(typeof rawQuery === "string" ? rawQuery : "") ?? [];
  });
  ipcMain.handle("memory:approve", (event, rawId: unknown) => {
    if (!isTrustedAppWindowSender(event.sender)) throw new Error("记忆服务只允许桌宠窗口修改");
    return memoryStore?.approve(typeof rawId === "string" ? rawId : "") ?? { ok: false, detail: "记忆服务尚未启动" };
  });
  ipcMain.handle("memory:reject", (event, rawId: unknown) => {
    if (!isTrustedAppWindowSender(event.sender)) throw new Error("记忆服务只允许桌宠窗口修改");
    return memoryStore?.reject(typeof rawId === "string" ? rawId : "") ?? { ok: false, detail: "记忆服务尚未启动" };
  });
  ipcMain.handle("memory:remove", (event, rawId: unknown) => {
    if (!isTrustedAppWindowSender(event.sender)) throw new Error("记忆服务只允许桌宠窗口修改");
    return memoryStore?.remove(typeof rawId === "string" ? rawId : "") ?? { ok: false, detail: "记忆服务尚未启动" };
  });
  ipcMain.handle("memory:clear", (event) => {
    if (!isTrustedAppWindowSender(event.sender)) throw new Error("记忆服务只允许桌宠窗口修改");
    memoryStore?.clear();
    return { ok: true, detail: "长期记忆已清空" };
  });
  ipcMain.on("memory:subscribe", (event) => {
    if (event.sender.isDestroyed()) return;
    const ownerWindow = BrowserWindow.fromWebContents(event.sender);
    if (!ownerWindow || (ownerWindow !== mainWindow && ownerWindow !== settingsWindow)) return;
    const sendSummary = (summary: ReturnType<MemoryStore["summary"]>) => {
      if (!event.sender.isDestroyed()) event.sender.send("memory:summary", summary);
    };
    sendSummary(memoryStore?.summary() ?? {
      approved: 0,
      pending: 0,
      rejected: 0,
      archived: 0,
      databaseFilePresent: false,
      markdownFileCount: 0,
    });
    const unsubscribe = memoryStore?.subscribe(sendSummary);
    event.sender.once("destroyed", () => unsubscribe?.());
  });
  ipcMain.handle("settings:delete-managed-data", () => deleteManagedData());
  ipcMain.handle("settings:clear-chat-history", (): LocalDataActionResult => {
    channelHistory?.clear();
    weChatBridge?.clearChatHistory();
    return { ok: true, detail: "聊天历史已清空；事件日志和凭据未修改。", summary: buildLocalDataSummary() };
  });
  ipcMain.handle("settings:export-data-summary", async (event): Promise<LocalDataActionResult> => {
    const ownerWindow = BrowserWindow.fromWebContents(event.sender) ?? mainWindow ?? undefined;
    const saveOptions: SaveDialogOptions = {
      title: "导出数据摘要",
      defaultPath: "penguin-data-summary.json",
      filters: [{ name: "JSON 文件", extensions: ["json"] }],
    };
    const result = ownerWindow
      ? await dialog.showSaveDialog(ownerWindow, saveOptions)
      : await dialog.showSaveDialog(saveOptions);
    if (result.canceled || !result.filePath) return { ok: false, canceled: true, detail: "已取消导出" };
    const payload = {
      formatVersion: 1,
      exportedAt: new Date().toISOString(),
      appVersion: app.getVersion(),
      privacy: "仅包含计数、状态和是否存在，不包含凭据、账号标识、完整路径或聊天正文。",
      data: buildLocalDataSummary(),
    };
    try {
      writeFileSync(result.filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
      return { ok: true, detail: "数据摘要已导出。", summary: payload.data };
    } catch {
      return { ok: false, detail: "导出失败，请检查目标文件夹权限。" };
    }
  });
  ipcMain.handle("agents:discover", () => discoverLocalAgents());
  ipcMain.handle("agents:models", async (_event, rawConfig: unknown): Promise<AgentModelOption[]> => {
    if (!isRecord(rawConfig)) return [];
    const [config] = normalizeAgentConfigs([rawConfig]);
    if (!config) return [];
    return discoverAgentModelOptions(config);
  });
  ipcMain.handle("controller:status", async (event) => {
    const ownerWindow = BrowserWindow.fromWebContents(event.sender);
    if (!ownerWindow || (ownerWindow !== mainWindow && ownerWindow !== settingsWindow)) {
      throw new Error("控制器状态只允许桌宠窗口读取");
    }
    return getAgentControllerStatus();
  });
  ipcMain.handle("agents:test", (_event, rawConfig: unknown) => {
    if (!rawConfig || typeof rawConfig !== "object") {
      return { ok: false, version: null, detail: "Agent 配置无效" };
    }
    const raw = rawConfig as Record<string, unknown>;
    if (typeof raw.command !== "string" || !raw.command.trim()) {
      return { ok: false, version: null, detail: "请先填写可执行命令" };
    }
    const [config] = normalizeAgentConfigs([raw]);
    return testLocalAgent(config);
  });
  ipcMain.handle("agents:health-check", (_event, rawConfig: unknown) => {
    if (!rawConfig || typeof rawConfig !== "object") {
      return {
        ok: false,
        errorCode: "failed",
        mode: "custom-command",
        durationMs: 0,
        responsePreview: null,
        detail: "Agent 配置无效",
      };
    }
    const raw = rawConfig as Record<string, unknown>;
    if (typeof raw.command !== "string" || !raw.command.trim()) {
      return {
        ok: false,
        errorCode: "not-installed",
        mode: "custom-command",
        durationMs: 0,
        responsePreview: null,
        detail: "请先填写可执行命令",
      };
    }
    const [config] = normalizeAgentConfigs([raw]);
    if (config.ccSwitchCurrentConfig) {
      const runtime = readCcSwitchRuntimeConfig(config.ccSwitchCurrentConfig.app);
      if (!runtime) {
        return {
          ok: false,
          errorCode: "failed",
          mode: "no-tools",
          durationMs: 0,
          responsePreview: null,
          detail: "CC Switch 当前 API 配置不可用，请重新导入 CCS 当前配置",
        };
      }
      return testAgentRequest(config, runtime);
    }
    return testAgentRequest(config);
  });
  ipcMain.handle("settings:update", (_event, rawUpdate: unknown) => {
    if (!rawUpdate || typeof rawUpdate !== "object") return getPetSettings();
    const update = rawUpdate as PetSettingsUpdate;
    const nextSettings = updatePetSettings({
      theme: isPetTheme(update.theme) ? update.theme : undefined,
      petVisualMode: update.petVisualMode === undefined ? undefined : normalizePetVisualMode(update.petVisualMode),
      character3d: update.character3d && typeof update.character3d === "object" ? normalizeCharacter3DSettings(update.character3d) : undefined,
      petStyles: Array.isArray(update.petStyles) ? update.petStyles : undefined,
      activePetStyleId: typeof update.activePetStyleId === "string" ? update.activePetStyleId : undefined,
      petPerception: update.petPerception && typeof update.petPerception === "object"
        ? normalizePetPerceptionSettings(update.petPerception)
        : undefined,
      petName: typeof update.petName === "string" ? update.petName : undefined,
      userName: typeof update.userName === "string" ? update.userName : undefined,
      alwaysOnTop: typeof update.alwaysOnTop === "boolean" ? update.alwaysOnTop : undefined,
      showWeChatBubbles: typeof update.showWeChatBubbles === "boolean" ? update.showWeChatBubbles : undefined,
      showThinkingBubbles: typeof update.showThinkingBubbles === "boolean" ? update.showThinkingBubbles : undefined,
      realtimeChatEnabled: typeof update.realtimeChatEnabled === "boolean" ? update.realtimeChatEnabled : undefined,
      showBalanceQuota: typeof update.showBalanceQuota === "boolean" ? update.showBalanceQuota : undefined,
      balanceQuotaAutoQueryMinutes: typeof update.balanceQuotaAutoQueryMinutes === "number"
        && Number.isFinite(update.balanceQuotaAutoQueryMinutes)
        ? normalizeBalanceQuotaAutoQueryMinutes(update.balanceQuotaAutoQueryMinutes)
        : undefined,
      agentProvider: isAgentProvider(update.agentProvider) ? update.agentProvider : undefined,
      activeAgentId: typeof update.activeAgentId === "string" ? update.activeAgentId : undefined,
      agentConfigs: Array.isArray(update.agentConfigs) ? normalizeAgentConfigs(update.agentConfigs) : undefined,
      wechatTokenFile: typeof update.wechatTokenFile === "string" ? update.wechatTokenFile : undefined,
      wechatEnabled: typeof update.wechatEnabled === "boolean" ? update.wechatEnabled : undefined,
      screenCaptureDisplayId: typeof update.screenCaptureDisplayId === "string" ? update.screenCaptureDisplayId : undefined,
      wechatAccounts: Array.isArray(update.wechatAccounts)
        ? normalizeWeChatAccounts(
          update.wechatAccounts,
          typeof update.activeWeChatAccountId === "string" ? update.activeWeChatAccountId : petSettings.activeWeChatAccountId,
          typeof update.wechatTokenFile === "string" ? update.wechatTokenFile.trim() : petSettings.wechatTokenFile,
        )
        : undefined,
      activeWeChatAccountId: typeof update.activeWeChatAccountId === "string" ? update.activeWeChatAccountId : undefined,
      qqAccounts: Array.isArray(update.qqAccounts) ? normalizeQQAccounts(update.qqAccounts) : undefined,
      activeQQAccountId: typeof update.activeQQAccountId === "string" ? update.activeQQAccountId : undefined,
      feishuAccounts: Array.isArray(update.feishuAccounts) ? normalizeFeishuAccounts(update.feishuAccounts) : undefined,
      activeFeishuAccountId: typeof update.activeFeishuAccountId === "string" ? update.activeFeishuAccountId : undefined,
      dingtalkAccounts: Array.isArray(update.dingtalkAccounts) ? normalizeDingTalkAccounts(update.dingtalkAccounts) : undefined,
      activeDingTalkAccountId: typeof update.activeDingTalkAccountId === "string" ? update.activeDingTalkAccountId : undefined,
      taskNotificationPlatform: update.taskNotificationPlatform === undefined
        ? undefined
        : normalizeTaskNotificationPlatform(update.taskNotificationPlatform),
      taskNotificationMode: update.taskNotificationMode === undefined
        ? undefined
        : normalizeTaskNotificationMode(update.taskNotificationMode),
      wechatAllowedUserIds: Array.isArray(update.wechatAllowedUserIds) ? normalizeWeChatUserIds(update.wechatAllowedUserIds) : undefined,
      agentFullAccess: typeof update.agentFullAccess === "boolean" ? update.agentFullAccess : undefined,
      agentPermissionPolicy: isAgentPermissionPolicy(update.agentPermissionPolicy) ? update.agentPermissionPolicy : undefined,
      agentCapabilityPolicy: update.agentCapabilityPolicy && typeof update.agentCapabilityPolicy === "object"
        ? normalizeAgentCapabilityPolicy(update.agentCapabilityPolicy)
        : undefined,
      agentApprovalMode: update.agentApprovalMode === undefined ? undefined : normalizeAgentApprovalMode(update.agentApprovalMode),
      agentFallbackIds: Array.isArray(update.agentFallbackIds) ? update.agentFallbackIds : undefined,
      ccSwitchSyncEnabled: typeof update.ccSwitchSyncEnabled === "boolean" ? update.ccSwitchSyncEnabled : undefined,
      zeroToken: update.zeroToken && typeof update.zeroToken === "object"
        ? normalizeZeroTokenSettings(update.zeroToken)
        : undefined,
      saveChatHistory: typeof update.saveChatHistory === "boolean" ? update.saveChatHistory : undefined,
      autoMemory: typeof update.autoMemory === "boolean" ? update.autoMemory : undefined,
      codexSandboxMode: isCodexSandboxMode(update.codexSandboxMode) ? update.codexSandboxMode : undefined,
    });
    if (nextSettings.zeroToken.enabled) {
      void zeroTokenRuntime.initialize().then(() => broadcastZeroTokenRuntime()).catch((error) => {
        console.error(`[ZeroToken] ${error instanceof Error ? error.message : String(error)}`);
      });
    } else {
      zeroTokenRuntime.dispose();
      broadcastZeroTokenRuntime();
    }
    return nextSettings;
  });
  ipcMain.handle("settings:close", (event) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || window !== settingsWindow) return;
    allowSettingsWindowClose = true;
    window.close();
  });
  ipcMain.on("settings:subscribe", (event) => {
    if (!event.sender.isDestroyed()) event.sender.send("settings:changed", getPetSettings());
  });
  ipcMain.handle("screen-capture:displays", (event) => {
    if (!isTrustedAppWindowSender(event.sender)) throw new Error("screen capture access denied");
    return listDesktopCaptureDisplays();
  });
  ipcMain.handle("screen-capture:status", (event, rawAgentId: unknown) => {
    if (!isTrustedAppWindowSender(event.sender)) throw new Error("screen capture access denied");
    return getScreenCaptureFollowStatus(rawAgentId);
  });
  ipcMain.handle("channels:list", () => botChannelManager.getStatuses());
  ipcMain.handle("channels:reconnect", (_event, rawChannelId: unknown) => {
    if (typeof rawChannelId !== "string" || !rawChannelId.trim()) {
      return { ok: false, detail: "机器人通道无效" };
    }
    return botChannelManager.reconnect(rawChannelId);
  });
  ipcMain.on("channels:subscribe", (event) => {
    if (event.sender.isDestroyed()) return;
    const sendEvent = (channelEvent: BotChannelEvent) => {
      if (!event.sender.isDestroyed()) event.sender.send("channels:event", channelEvent);
    };
    botChannelManager.getStatuses().forEach((status) => sendEvent({ type: "status", status }));
    const unsubscribe = botChannelManager.subscribe(sendEvent);
    event.sender.once("destroyed", unsubscribe);
  });
  ipcMain.handle("qq:qr-login:status", () => qqQrLoginManager.getStatus());
  ipcMain.handle("qq:qr-login:start", (_event, rawDisplayName: unknown) => {
    const displayName = typeof rawDisplayName === "string" ? rawDisplayName.trim() : "";
    return qqQrLoginManager.start(displayName);
  });
  ipcMain.handle("qq:qr-login:cancel", () => qqQrLoginManager.cancel());
  ipcMain.on("qq:qr-login:subscribe", (event) => {
    if (event.sender.isDestroyed()) return;
    const sendEvent = (qrEvent: QQQrLoginEvent) => {
      if (!event.sender.isDestroyed()) event.sender.send("qq:qr-login:event", qrEvent);
    };
    const current = qqQrLoginManager.getStatus();
    if (current) sendEvent(current);
    const unsubscribe = qqQrLoginManager.subscribe(sendEvent);
    event.sender.once("destroyed", unsubscribe);
  });
  ipcMain.handle("feishu:qr-login:status", () => feishuQrLoginManager.getStatus());
  ipcMain.handle("feishu:qr-login:start", (_event, rawDisplayName: unknown) => {
    const displayName = typeof rawDisplayName === "string" ? rawDisplayName.trim() : "";
    return feishuQrLoginManager.start(displayName);
  });
  ipcMain.handle("feishu:qr-login:cancel", () => feishuQrLoginManager.cancel());
  ipcMain.on("feishu:qr-login:subscribe", (event) => {
    if (event.sender.isDestroyed()) return;
    const sendEvent = (qrEvent: FeishuQrLoginEvent) => {
      if (!event.sender.isDestroyed()) event.sender.send("feishu:qr-login:event", qrEvent);
    };
    const current = feishuQrLoginManager.getStatus();
    if (current) sendEvent(current);
    const unsubscribe = feishuQrLoginManager.subscribe(sendEvent);
    event.sender.once("destroyed", unsubscribe);
  });
  ipcMain.on("settings:drag-start", (event) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || window !== settingsWindow) return;
    const bounds = window.getBounds();
    const cursor = screen.getCursorScreenPoint();
    settingsWindowDrag = {
      sender: event.sender,
      windowX: bounds.x,
      windowY: bounds.y,
      cursorX: cursor.x,
      cursorY: cursor.y,
    };
  });
  ipcMain.on("settings:drag", (event) => {
    if (!settingsWindowDrag || settingsWindowDrag.sender !== event.sender) return;
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!window || window.isDestroyed()) return;
    const cursor = screen.getCursorScreenPoint();
    window.setPosition(
      settingsWindowDrag.windowX + cursor.x - settingsWindowDrag.cursorX,
      settingsWindowDrag.windowY + cursor.y - settingsWindowDrag.cursorY,
      false,
    );
  });
  ipcMain.on("settings:drag-end", (event) => {
    if (settingsWindowDrag?.sender === event.sender) settingsWindowDrag = null;
  });

  ipcMain.on("pet:context-menu", (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return;

    const stateLabel = (state: string): string => {
      if (state === "connected") return "已连接";
      if (state === "paused") return "已暂停";
      if (state === "reconnecting") return "重连中";
      if (state === "failed") return "连接失败";
      if (state === "logged-out") return "已退出";
      if (state === "connecting") return "连接中";
      return "未连接";
    };
    const platformName = { wechat: "微信", qq: "QQ", feishu: "飞书", dingtalk: "钉钉" } as const;
    const statuses = botChannelManager.getStatuses();
    const weChatStatus = weChatBridge?.status ?? DEFAULT_WECHAT_STATUS;
    const weChatPaused = weChatBridge?.isPaused ?? false;
    const canToggleWeChat = weChatStatus.connected || weChatPaused;
    const channelItems: Electron.MenuItemConstructorOptions[] = [];

    const weChatChannel = statuses.find((status) => status.platform === "wechat") ?? {
      channelId: "wechat:active",
      platform: "wechat" as const,
      state: weChatStatus.state,
      connected: weChatStatus.connected,
      detail: weChatStatus.detail,
      lastError: weChatStatus.lastError,
      retryCount: weChatStatus.retryCount,
      nextRetryAt: weChatStatus.nextRetryAt,
    };
    channelItems.push({
      label: `${platformName.wechat} - ${stateLabel(weChatChannel.state)}`,
      submenu: [
        { label: weChatChannel.detail || stateLabel(weChatChannel.state), enabled: false },
        { type: "separator" },
        {
          label: weChatPaused ? "恢复消息" : weChatStatus.connected ? "暂停消息" : "打开设置",
          enabled: canToggleWeChat || !weChatStatus.connected,
          click: () => {
            if (!weChatBridge) return;
            if (weChatPaused) void weChatBridge.resume();
            else if (weChatStatus.connected) void weChatBridge.pause();
            else openSettingsWindow();
          },
        },
        {
          label: "重新连接",
          enabled: !weChatStatus.connected && !weChatPaused && weChatStatus.state !== "connecting",
          click: () => void botChannelManager.reconnect("wechat:active"),
        },
      ],
    });

    for (const status of statuses.filter((item) => item.platform !== "wechat")) {
      channelItems.push({
        label: `${platformName[status.platform]} - ${stateLabel(status.state)}`,
        submenu: [
          { label: status.detail || stateLabel(status.state), enabled: false },
          { type: "separator" },
          {
            label: "重新连接",
            enabled: status.state !== "connected" && status.state !== "connecting",
            click: () => void botChannelManager.reconnect(status.channelId),
          },
        ],
      });
    }

    const visibleStatusCount = Math.max(statuses.length, 1);
    const connectedCount = statuses.length > 0
      ? statuses.filter((status) => status.connected).length
      : Number(weChatChannel.connected);
    const menu = Menu.buildFromTemplate([
      {
        label: `连接状态 - ${connectedCount}/${visibleStatusCount}`,
        submenu: [
          ...channelItems,
          { type: "separator" },
          { label: "打开机器人设置", click: () => openSettingsWindow() },
        ],
      },
      { label: "设置", click: () => openSettingsWindow() },
      {
        label: keepWindowOnTop ? "取消置顶" : "置顶窗口",
        click: () => {
          setPetWindowAlwaysOnTop(!keepWindowOnTop);
          savePetSettings();
          broadcastPetSettings();
        },
      },
      { type: "separator" },
      { label: "关闭桌宠", click: () => mainWindow?.close() },
      { label: "退出应用", click: () => app.quit() },
    ]);
    menu.popup({ window: mainWindow });
  });

  weChatBridge = await startWeChatBridge(
    () => {
      const settings = getPetSettings();
      return {
        agentProvider: settings.agentProvider,
        activeAgentId: settings.activeAgentId,
        agentConfigs: settings.agentConfigs,
        agentConfigFor: () => boundAgentConfigForBot("wechat", settings.activeWeChatAccountId, "", settings),
        realtimeChatEnabled: settings.realtimeChatEnabled,
        replyToBilibiliRequest,
        botTaskOriginFor: (agent, accountId) => botTaskOriginForMessage(
          "wechat",
          botAccountIdForTarget({ platform: "wechat", accountId, channelId: "wechat:active" }, settings),
          settings.wechatAccounts,
          agent,
        ),
        handleComputerUseApproval: (origin, text) => computerUseService?.handleInboundApproval(origin, text) ?? { handled: false },
        handleCodexFiveHourReply: (origin, text) => {
          const current = getPetSettings();
          return codexFiveHourMonitor?.handleReply({
            platform: "wechat",
            channelId: origin.channelId,
            botAccountId: botAccountIdForTarget(
              { platform: "wechat", accountId: origin.accountId, channelId: origin.channelId },
              current,
              weChatBridge?.activeTokenFile ?? "",
            ),
            accountId: origin.accountId,
            conversationId: origin.conversationId,
            text,
          }) ?? { handled: false };
        },
        captureDisplayForAgent: (agent) => agentWindowTracker?.getSnapshot(agent.id) ?? Promise.resolve(null),
        wechatTokenFile: settings.wechatTokenFile,
        wechatEnabled: settings.wechatEnabled,
        screenCaptureDisplayId: settings.screenCaptureDisplayId,
        wechatAllowedUserIds: settings.wechatAllowedUserIds,
        agentPermissionPolicy: settings.agentPermissionPolicy,
        petName: settings.petName,
        userName: settings.userName,
        saveChatHistory: settings.saveChatHistory,
        codexSandboxMode: settings.codexSandboxMode,
        zeroToken: settings.zeroToken,
        memoryContextFor: (userId, query = "") => {
          const runtimeConfig = loadConfig("", true);
          const configuredWorkspace = runtimeConfig.agentWorkspace.trim() || undefined;
          const agent = boundAgentConfigForBot("wechat", settings.activeWeChatAccountId, "", settings);
          return memoryRetriever?.contextFor({
            query,
            ownerId: channelMemoryOwnerId("wechat", settings.wechatTokenFile || "active-account", userId),
            workspaceId: configuredWorkspace,
            workspacePath: configuredWorkspace,
            projectScope: memoryProjectScope(configuredWorkspace),
            agentScope: `agent:${agent.id}`,
            limit: 6,
          }) ?? "";
        },
        memoryMetadataFor: (userId, messageId, agentId) => {
          const ownerId = channelMemoryOwnerId("wechat", settings.wechatTokenFile || "active-account", userId);
          const conversationId = `wechat:${settings.wechatTokenFile || "active-account"}:${userId}`;
            return {
            eventKey: memoryObservationEventKey("wechat", ownerId, conversationId, messageId),
            ownerKey: memoryOwnerKeyFor(ownerId),
            source: "wechat" as const,
            agentId,
          };
        },
        rememberExplicit: (userId, text) => memoryStore?.captureExplicit(text, undefined, channelMemoryOwnerId("wechat", settings.wechatTokenFile || "active-account", userId)) ?? null,
        forgetExplicit: (userId, text) => {
          const configuredWorkspace = loadConfig("", true).agentWorkspace.trim() || undefined;
          return memoryStore?.captureExplicitForget(text, configuredWorkspace, channelMemoryOwnerId("wechat", settings.wechatTokenFile || "active-account", userId)) ?? null;
        },
        observeMemory: (userId, userMessage, assistantMessage, agentConfig, messageId) => {
          const runtimeConfig = loadConfig("", true);
          const configuredWorkspace = runtimeConfig.agentWorkspace.trim() || undefined;
          observeMemoryAfterChannelReply({
            userMessage,
            assistantMessage,
            ownerId: channelMemoryOwnerId("wechat", settings.wechatTokenFile || "active-account", userId),
            activeAgent: agentConfig,
            workspace: configuredWorkspace,
            messageId,
            source: "wechat",
            conversationId: `wechat:${settings.wechatTokenFile || "active-account"}:${userId}`,
          });
        },
      };
    },
    join(app.getPath("userData"), "wechat-history.json"),
    join(app.getPath("userData"), "wechat-credentials.json"),
    join(app.getPath("userData"), "wechat-events.jsonl"),
    {
      preview: (message) => agentDelegationService?.preview(message) ?? null,
      listIfRequested: (message) => agentDelegationService?.listIfRequested(message) ?? null,
      followUp: (parentConversationId, message) => agentDelegationService?.followUp(parentConversationId, message) ?? {
        handled: false,
        ok: false,
        detail: "委派服务尚未启动",
      },
      start: (preview, parentConversationId, onCompletion, notificationTarget, botOrigin) =>
        agentDelegationService?.start(
          preview,
          parentConversationId,
          (completion) => {
            if (completion.task.targetEndpointId.startsWith("local:") || !getPetSettings().petPerception.enabled) {
              return onCompletion(completion);
            }
            return waitForTaskNotificationClaim(completion.task).then((observerResult) => {
              if (observerResult === "delivered") {
                console.info(`[AgentTaskNotify] external WeChat completion delivered by scoped observer task=${taskNotificationLogId(completion.task.taskId)}`);
                return;
              }
              if (observerResult === "suppressed") return;
              return onCompletion(completion);
            });
          },
          notificationTarget,
          botOrigin,
        )
        ?? { ok: false, detail: "委派服务尚未启动" },
    },
  );
  botChannelManager.register(new WeChatChannelAdapter(weChatBridge));
  void backfillPersistedMemoryHistory();
  if (petSettings.qqAccounts.length > 0) {
    for (const account of petSettings.qqAccounts.filter((item) => item.enabled)) {
      void startQQAccount(account).catch((error) => {
        console.warn(`Unable to start QQ channel ${account.id}.`, error);
      });
    }
  } else if (!isPackagedApp) {
    const qqConfig = loadQQChannelConfig();
    if (qqConfig) startEnvironmentQQChannel(qqConfig);
  }
  for (const account of petSettings.feishuAccounts.filter((item) => item.enabled)) {
    void startFeishuAccount(account).catch((error) => {
      console.warn(`Unable to start Feishu channel ${account.id}.`, error);
    });
  }
  for (const account of petSettings.dingtalkAccounts.filter((item) => item.enabled)) {
    void startDingTalkAccount(account).catch((error) => {
      console.warn(`Unable to start DingTalk channel ${account.id}.`, error);
    });
  }
  botChannelManager.subscribe(queueChannelAgentReply);
  botChannelManager.subscribe((event) => {
    if (event.type === "message" && shouldUseRealtimeChat(
      petSettings.realtimeChatEnabled, event.message.platform, event.message.text,
      hasExplicitAgentDelegationIntent(event.message.text), readBilibiliRequest(event.message.text) !== null,
    )) return;
    longTaskReplyScheduler?.handleChannelEvent(event);
    agentPerceptionService?.handleChannelEvent(event);
    agentTaskObserver?.handleChannelEvent(event);
  });

  weChatBridge.subscribe((event) => {
    if (event.type === "message" && shouldUseRealtimeChat(
      petSettings.realtimeChatEnabled, "wechat", event.text,
      hasExplicitAgentDelegationIntent(event.text), readBilibiliRequest(event.text) !== null,
    )) return;
    longTaskReplyScheduler?.handleWeChatEvent(event);
    agentPerceptionService?.handleWeChatEvent(event);
    agentTaskObserver?.handleWeChatEvent(event);
    if (event.type === "connection" && !event.connected) {
      for (const key of Object.keys(agentTaskNotificationTargetReady)) {
        if (key.startsWith("wechat:")) delete agentTaskNotificationTargetReady[key];
      }
    }
    if (event.type === "message") {
      const freshTarget: AgentTaskNotificationTarget = {
        channelId: "wechat:active",
        platform: "wechat",
        botAccountId: botAccountIdForTarget(
          { platform: "wechat", accountId: event.accountId, channelId: "wechat:active" },
          undefined,
          weChatBridge?.activeTokenFile ?? "",
        ),
        conversationId: event.from,
        conversationType: "direct",
        messageId: event.id,
        contextToken: event.contextToken,
        accountId: event.accountId,
      };
      rememberAgentTaskNotificationTarget(freshTarget);
    }
    if (event.type !== "qr-login" || event.status !== "confirmed") return;
    const qrAccount = weChatBridge?.consumeQrLoginAccount();
    if (!qrAccount) return;
    const account = upsertWeChatAccount(qrAccount.tokenFile, qrAccount.accountId);
    petSettings.wechatTokenFile = account.tokenFile;
    petSettings.activeWeChatAccountId = account.id;
    petSettings.wechatEnabled = true;
    savePetSettings();
    broadcastPetSettings();
  });

  ipcMain.handle("wechat:status", () => weChatBridge?.status ?? DEFAULT_WECHAT_STATUS);
  ipcMain.handle("wechat:reconnect", () => botChannelManager.reconnect("wechat:active"));
  ipcMain.handle("wechat:qr-login:status", () => weChatBridge?.getQrLoginStatus() ?? null);
  ipcMain.handle("wechat:qr-login:start", () => weChatBridge?.beginQrLogin() ?? { ok: false, detail: "微信桥接尚未启动" });
  ipcMain.handle("wechat:qr-login:cancel", () => weChatBridge?.cancelQrLogin() ?? { ok: false, detail: "微信桥接尚未启动" });
  ipcMain.handle("wechat:import-session", async (event) => {
    if (!weChatBridge) return { ok: false, detail: "微信桥接尚未启动" };
    const ownerWindow = BrowserWindow.fromWebContents(event.sender) ?? mainWindow ?? undefined;
    const dialogOptions: OpenDialogOptions = {
      title: "导入微信 Bot 会话",
      properties: ["openFile"],
      filters: [{ name: "JSON 会话文件", extensions: ["json"] }],
    };
    const result = ownerWindow
      ? await dialog.showOpenDialog(ownerWindow, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions);
    const tokenFile = result.filePaths[0];
    if (result.canceled || !tokenFile) return { ok: false, canceled: true, detail: "已取消导入" };

    const imported = await weChatBridge.importSession(tokenFile);
    if (!imported.ok) return imported;

    const account = upsertWeChatAccount(tokenFile);
    petSettings.wechatTokenFile = tokenFile;
    petSettings.activeWeChatAccountId = account.id;
    petSettings.wechatEnabled = true;
    savePetSettings();
    broadcastPetSettings();
    return imported;
  });
  ipcMain.handle("wechat:switch-account", async (_event, rawAccountId: unknown) => {
    if (!weChatBridge || typeof rawAccountId !== "string") return { ok: false, detail: "微信账号无效" };
    const account = petSettings.wechatAccounts.find((item) => item.id === rawAccountId);
    if (!account) return { ok: false, detail: "未找到该微信 Bot 会话" };

    const result = await weChatBridge.switchSession(account.tokenFile);
    if (!result.ok) return result;
    petSettings.wechatTokenFile = account.tokenFile;
    petSettings.activeWeChatAccountId = account.id;
    petSettings.wechatEnabled = true;
    savePetSettings();
    broadcastPetSettings();
    return result;
  });
  ipcMain.handle("wechat:logout", async () => {
    if (!weChatBridge) return { ok: false, detail: "微信桥接尚未启动" };
    const result = await weChatBridge.logout();
    if (result.ok) {
      petSettings.wechatEnabled = false;
      savePetSettings();
      broadcastPetSettings();
    }
    return result;
  });

  ipcMain.handle("qq:configure", async (_event, rawInput: unknown) => {
    if (!qqCredentialStore?.available) {
      return { ok: false, detail: "系统加密存储不可用，无法安全保存 QQ 凭据" };
    }
    if (!isRecord(rawInput)) return { ok: false, detail: "QQ 机器人配置无效" };

    const appId = typeof rawInput.appId === "string" ? rawInput.appId.trim() : "";
    if (!appId) return { ok: false, detail: "请先填写 QQ AppID" };
    const id = typeof rawInput.id === "string" && rawInput.id.trim() ? rawInput.id.trim() : `qq:${appId}`;
    const existingAccount = petSettings.qqAccounts.find((account) => account.id === id || account.appId === appId);
    const displayName =
      typeof rawInput.displayName === "string" && rawInput.displayName.trim()
        ? rawInput.displayName.trim()
        : existingAccount?.displayName || "QQ 机器人";
    const existingCredential = qqCredentialStore.load(existingAccount?.id ?? id);
    const clientSecret = typeof rawInput.clientSecret === "string" && rawInput.clientSecret.trim()
      ? rawInput.clientSecret.trim()
      : existingCredential?.clientSecret;
    if (!clientSecret) return { ok: false, detail: "请填写 QQ AppSecret，或直接使用 QQ 扫码添加 Bot" };

    const account: QQAccount = {
      id,
      displayName,
      appId,
      enabled: true,
      agentId: requestedAgentIdOrFallback(rawInput.agentId, existingAccount?.agentId),
      taskNotificationEnabled: existingAccount?.taskNotificationEnabled ?? false,
      taskNotificationMode: existingAccount?.taskNotificationMode ?? DEFAULT_TASK_NOTIFICATION_MODE,
    };
    const conflictingAccount = petSettings.qqAccounts.find((item) => item.appId === appId && item.id !== id);
    if (conflictingAccount) {
      await stopQQAccount(conflictingAccount.id);
      qqCredentialStore.remove(conflictingAccount.id);
    }
    if (!qqCredentialStore.save(id, { clientSecret })) {
      return { ok: false, detail: "QQ 凭据保存失败，请检查系统加密存储权限" };
    }
    petSettings.qqAccounts = [
      ...petSettings.qqAccounts.filter((item) => item.id !== id && item.appId !== appId),
      account,
    ];
    petSettings.activeQQAccountId = account.id;
    savePetSettings();
    broadcastPetSettings();

    const result = await startQQAccount(account);
    return { ...result, settings: getPetSettings() };
  });
  ipcMain.handle("qq:remove", async (_event, rawAccountId: unknown) => {
    if (typeof rawAccountId !== "string" || !rawAccountId.trim()) {
      return { ok: false, detail: "QQ 机器人账号无效" };
    }
    const accountId = rawAccountId.trim();
    const account = petSettings.qqAccounts.find((item) => item.id === accountId);
    if (!account) return { ok: false, detail: "未找到该 QQ 机器人账号" };

    await stopQQAccount(accountId);
    qqCredentialStore?.remove(accountId);
    petSettings.qqAccounts = petSettings.qqAccounts.filter((item) => item.id !== accountId);
    petSettings.activeQQAccountId = petSettings.qqAccounts[0]?.id ?? "";
    savePetSettings();
    broadcastPetSettings();
    return { ok: true, detail: "QQ 机器人配置已移除", settings: getPetSettings() };
  });
  ipcMain.handle("feishu:configure", async (_event, rawInput: unknown) => {
    if (!feishuCredentialStore?.available) {
      return { ok: false, detail: "系统加密存储不可用，无法安全保存飞书凭据" };
    }
    if (!isRecord(rawInput)) return { ok: false, detail: "飞书机器人配置无效" };

    const appId = typeof rawInput.appId === "string" ? rawInput.appId.trim() : "";
    if (!/^cli_[0-9a-fA-F]{16}$/.test(appId)) {
      return { ok: false, detail: "请填写正确的飞书 AppID（cli_ 开头）" };
    }
    const id = typeof rawInput.id === "string" && rawInput.id.trim() ? rawInput.id.trim() : `feishu:${appId}`;
    const existingAccount = petSettings.feishuAccounts.find((account) => account.id === id || account.appId === appId);
    const displayName =
      typeof rawInput.displayName === "string" && rawInput.displayName.trim()
        ? rawInput.displayName.trim()
        : existingAccount?.displayName || "飞书机器人";
    const existingCredential = feishuCredentialStore.load(existingAccount?.id ?? id);
    const appSecret = typeof rawInput.appSecret === "string" && rawInput.appSecret.trim()
      ? rawInput.appSecret.trim()
      : existingCredential?.appSecret;
    if (!appSecret) return { ok: false, detail: "请填写飞书 AppSecret，或直接扫码创建 Bot" };

    const account: FeishuAccount = {
      id,
      displayName,
      appId,
      enabled: true,
      agentId: requestedAgentIdOrFallback(rawInput.agentId, existingAccount?.agentId),
      taskNotificationEnabled: existingAccount?.taskNotificationEnabled ?? false,
      taskNotificationMode: existingAccount?.taskNotificationMode ?? DEFAULT_TASK_NOTIFICATION_MODE,
    };
    const conflictingAccount = petSettings.feishuAccounts.find((item) => item.appId === appId && item.id !== id);
    if (conflictingAccount) {
      await stopFeishuAccount(conflictingAccount.id);
      feishuCredentialStore.remove(conflictingAccount.id);
    }
    if (!feishuCredentialStore.save(id, { appSecret })) {
      return { ok: false, detail: "飞书凭据保存失败，请检查系统加密存储权限" };
    }
    petSettings.feishuAccounts = [
      ...petSettings.feishuAccounts.filter((item) => item.id !== id && item.appId !== appId),
      account,
    ];
    petSettings.activeFeishuAccountId = account.id;
    savePetSettings();
    broadcastPetSettings();

    const result = await startFeishuAccount(account);
    return { ...result, settings: getPetSettings() };
  });
  ipcMain.handle("feishu:remove", async (_event, rawAccountId: unknown) => {
    if (typeof rawAccountId !== "string" || !rawAccountId.trim()) {
      return { ok: false, detail: "飞书机器人账号无效" };
    }
    const accountId = rawAccountId.trim();
    const account = petSettings.feishuAccounts.find((item) => item.id === accountId);
    if (!account) return { ok: false, detail: "未找到该飞书机器人账号" };

    await stopFeishuAccount(accountId);
    feishuCredentialStore?.remove(accountId);
    petSettings.feishuAccounts = petSettings.feishuAccounts.filter((item) => item.id !== accountId);
    petSettings.activeFeishuAccountId = petSettings.feishuAccounts[0]?.id ?? "";
    savePetSettings();
    broadcastPetSettings();
    return { ok: true, detail: "飞书机器人配置已移除", settings: getPetSettings() };
  });
  ipcMain.handle("dingtalk:configure", async (_event, rawInput: unknown) => {
    if (!isRecord(rawInput)) return { ok: false, detail: "钉钉机器人配置无效" };
    const clientId = typeof rawInput.clientId === "string" ? rawInput.clientId.trim() : "";
    const id = typeof rawInput.id === "string" && rawInput.id.trim() ? rawInput.id.trim() : undefined;
    const displayName = typeof rawInput.displayName === "string" ? rawInput.displayName : "";
    const typedSecret = typeof rawInput.clientSecret === "string" ? rawInput.clientSecret.trim() : "";
    const existingAccount = petSettings.dingtalkAccounts.find((account) => account.id === id || account.clientId === clientId);
    const existingCredential = dingtalkCredentialStore?.load(existingAccount?.id ?? id ?? `dingtalk:${clientId}`);
    const clientSecret = typedSecret || existingCredential?.clientSecret || "";
    if (!clientId) return { ok: false, detail: "请先填写钉钉 Client ID（AppKey）" };
    if (!clientSecret) return { ok: false, detail: "请填写钉钉 Client Secret（AppSecret）" };
    return configureDingTalkAccount({
      id,
      displayName,
      clientId,
      clientSecret,
      agentId: typeof rawInput.agentId === "string" ? rawInput.agentId.trim() : undefined,
    });
  });
  ipcMain.handle("dingtalk:remove", async (_event, rawAccountId: unknown) => {
    if (typeof rawAccountId !== "string" || !rawAccountId.trim()) {
      return { ok: false, detail: "钉钉机器人账号无效" };
    }
    const accountId = rawAccountId.trim();
    const account = petSettings.dingtalkAccounts.find((item) => item.id === accountId);
    if (!account) return { ok: false, detail: "未找到该钉钉机器人账号" };

    await stopDingTalkAccount(accountId);
    dingtalkCredentialStore?.remove(accountId);
    petSettings.dingtalkAccounts = petSettings.dingtalkAccounts.filter((item) => item.id !== accountId);
    petSettings.activeDingTalkAccountId = petSettings.dingtalkAccounts[0]?.id ?? "";
    savePetSettings();
    broadcastPetSettings();
    return { ok: true, detail: "钉钉机器人配置已移除", settings: getPetSettings() };
  });
  ipcMain.handle("wechat:send", (_event, text: string) => botChannelManager.send("wechat:active", { text }));
  ipcMain.on("wechat:subscribe", (event) => {
    if (!weChatBridge) return;
    const unsubscribe = weChatBridge.subscribe((wechatEvent) => {
      if (!event.sender.isDestroyed()) {
        event.sender.send("wechat:event", wechatEvent);
      }
    });
    event.sender.once("destroyed", unsubscribe);
  });

  createWindow();
  createTray();
  if (petSettings.zeroToken.enabled) {
    void zeroTokenRuntime.initialize().then(() => broadcastZeroTokenRuntime()).catch((error) => {
      console.error(`[ZeroToken] startup: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
  void zeroTokenApiServer.start().then((address) => {
    console.info(`[ZeroToken API] listening on ${address.baseURL}`);
  }).catch((error) => {
    console.error(`[ZeroToken API] failed to start: ${error instanceof Error ? error.message : String(error)}`);
  });
});

app.on("before-quit", (event) => {
  if (cleanupCompleted) return;
  event.preventDefault();
  if (cleanupPromise) return;
  appQuitting = true;
  balanceQuotaCollectionManager.dispose();
  console.info("[AppLifecycle] quit requested; waiting for resource cleanup");
  void cleanupAppResources().then(() => {
    cleanupCompleted = true;
    console.info("[AppLifecycle] cleanup barrier passed; continuing quit");
    app.quit();
  }).catch((error) => {
    cleanupCompleted = true;
    console.error("[AppLifecycle] cleanup barrier failed; continuing quit", error);
    app.quit();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("will-quit", () => {
  console.info("[AppLifecycle] Electron will quit");
});
