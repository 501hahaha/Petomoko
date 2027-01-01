/// <reference types="vite/client" />

import "./styles.css";
import { PetAI } from "../ai/PetAI";
import { shouldResetAfterPetStyleAssetsApply } from "../ai/petRotationStartup";
import { AnimationManager, type AnimationDefinition } from "../animation/AnimationManager";
import { PetStateMachine, type PetState } from "../pet/PetStateMachine";
import { ThreePetScene } from "./three/ThreePetScene";
import { PetReactionCoordinator } from "./pet/PetReactionCoordinator";
import type { AgentStatus, AgentTaskActivity, AgentTaskCompletion, AgentTaskSnapshot, BotChannelEvent, BotPlatform, PenguinPetApi, PetPerceptionEvent, PetPerceptionSnapshot, WeChatEvent, WeChatStatus } from "./types";
import { completionDetailForDisplay, countAgentTaskDockActivity, formatBotTaskOriginLabel, isAgentTaskDockCardCandidate, resolveAgentTaskRole, resolveAgentTaskScope, type AgentTaskSurface } from "../main/pet/perceptionTypes";
import { DEFAULT_PET_NAME } from "../settings/types";
import type { Character3DSettings, Character3DStatus, PetPerceptionSettings, PetSettings, PetStyleAssetUrls, PetVisualMode } from "../settings/types";
import type { AgentEndpointSnapshot } from "../main/agents/AgentEndpointRegistry";
import type { AgentEndpoint } from "../main/agents/orchestrationTypes";
import type { AgentEvent } from "../main/events/EventTypes";
import type { BalanceQuotaProviderSnapshot, BalanceQuotaSnapshot } from "../main/balanceQuota";
import { balanceQuotaDisplayLabel, balanceQuotaDisplayValue, balanceQuotaBandKind, balanceQuotaBandPercent, balanceQuotaDayBalanceText, balanceQuotaDayDetailText, balanceQuotaHasDailyUsage, balanceQuotaUsageLevel, balanceQuotaResetCountdown, balanceQuotaVisibleEntries } from "./balanceQuotaPresentation";
import { balanceQuotaChannelIconUrl, balanceQuotaInlineIcon } from "./balanceQuotaIcons";
import { balanceQuotaDockModelCaption, groupBalanceQuotaDockSnapshots } from "./balanceQuotaDockGrouping";
import { TaskTrayMotion } from "./taskTrayMotion";
import { setTaskTrayExposed } from "./taskTrayExposure";
import { DEFAULT_CHARACTER_ASSET_PATH } from "./three/characterTypes";
import type { CharacterRuntimeConfig } from "./three/characterTypes";

const api = (window as Window & { penguinPet: PenguinPetApi }).penguinPet;
const app = document.querySelector<HTMLDivElement>("#app");

if (!app) {
  throw new Error("Renderer root #app is missing.");
}

if (new URLSearchParams(window.location.search).has("settings")) {
  void import("./settings");
} else {
  const spriteSheetUrl = new URL("../../assets/penguin/_sheet_top.png", import.meta.url).href;

const labels: Record<PetState, string> = {
  idle: "待机",
  walk: "行走",
  happy: "开心",
  shy: "害羞",
  sleep: "睡觉",
  eat: "吃东西",
  angry: "生气",
};

const descriptions: Record<PetState, string> = {
  idle: "正在看着你",
  walk: "准备出发啦",
  happy: "今天也很开心",
  shy: "被发现了……",
  sleep: "嘘，小声一点",
  eat: "吧唧吧唧",
  angry: "哼！",
};

const defaultPetStyleAssets: PetStyleAssetUrls = {
  assets: {
    idle: "penguin-pet://default-penguin/IDLE.webm",
    walk: "penguin-pet://default-penguin/WALK.webm",
    happy: "penguin-pet://default-penguin/HAPPY.webm",
    shy: "penguin-pet://default-penguin/SHY.webm",
    sleep: "penguin-pet://default-penguin/SLEEP.webm",
    eat: "penguin-pet://default-penguin/EAT.webm",
    angry: "penguin-pet://default-penguin/ANGRY.webm",
  },
  cycleStates: [
    { id: "idle", name: labels.idle, description: descriptions.idle, fallbackState: "idle" },
    { id: "walk", name: labels.walk, description: descriptions.walk, fallbackState: "walk" },
    { id: "happy", name: labels.happy, description: descriptions.happy, fallbackState: "happy" },
    { id: "shy", name: labels.shy, description: descriptions.shy, fallbackState: "shy" },
    { id: "sleep", name: labels.sleep, description: descriptions.sleep, fallbackState: "sleep" },
    { id: "eat", name: labels.eat, description: descriptions.eat, fallbackState: "eat" },
    { id: "angry", name: labels.angry, description: descriptions.angry, fallbackState: "angry" },
  ],
};

const bundledRealtimeCharacterAssets = import.meta.glob("../../assets/characters/*/character.glb", {
  eager: true,
  import: "default",
  query: "?url",
}) as Record<string, string>;
const bundledRealtimeCharacterManifests = import.meta.glob("../../assets/characters/*/character.json", {
  eager: true,
  import: "default",
  query: "?raw",
}) as Record<string, string>;
function resolveRealtimeCharacterConfig(): CharacterRuntimeConfig | undefined {
  const assetEntry = Object.entries(bundledRealtimeCharacterAssets)
    .sort(([left], [right]) => {
      const leftIsDefault = /[\\/]default[\\/]character\.glb$/i.test(left);
      const rightIsDefault = /[\\/]default[\\/]character\.glb$/i.test(right);
      return Number(rightIsDefault) - Number(leftIsDefault) || left.localeCompare(right);
    })[0];
  if (!assetEntry) return undefined;
  const [assetPath, assetUrl] = assetEntry;
  const manifestSource = assetPath
    ? bundledRealtimeCharacterManifests[assetPath.replace(/character\.glb$/, "character.json")]
    : undefined;
  const assetLabel = assetPath.replace(/^(?:\.\.\/)+/, "");
  if (!manifestSource) {
    const error = `缺少 ${assetLabel.replace(/character\.glb$/, "character.json")}`;
    console.warn(`[CharacterAsset] ${error}.`);
    return { assetUrl, error };
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(manifestSource) as unknown;
  } catch (error) {
    console.warn("[CharacterAsset] Unable to parse the realtime character manifest.", error);
    return { assetUrl, error: "character.json 格式错误" };
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    console.warn("[CharacterAsset] Realtime character manifest must be a JSON object.");
    return { assetUrl, error: "character.json 不是有效的对象" };
  }
  return { assetUrl, manifest };
}

const characterRuntimeDebugOverride = new URLSearchParams(window.location.search).get("character-runtime") === "glb";
const bundledRealtimeCharacterConfig = resolveRealtimeCharacterConfig();

function shouldUseCharacterRuntime(mode: PetVisualMode): boolean {
  return characterRuntimeDebugOverride || mode === "character3d";
}

function character3DPresentation(settings: PetSettings): Character3DSettings {
  return settings.character3d ?? {
    schemaVersion: 1,
    assetId: "",
    scale: 1,
    offsetX: 0,
    offsetY: 0,
    rotationY: 0,
    quality: "balanced",
  };
}

function withCharacter3DPresentation(config: CharacterRuntimeConfig, settings: PetSettings): CharacterRuntimeConfig {
  const presentation = character3DPresentation(settings);
  return {
    ...config,
    assetId: presentation.assetId,
    scale: presentation.scale,
    offsetX: presentation.offsetX,
    offsetY: presentation.offsetY,
    rotationY: presentation.rotationY,
    quality: presentation.quality,
  };
}

async function resolveCharacterRuntimeConfig(settings: PetSettings): Promise<CharacterRuntimeConfig | undefined> {
  if (characterRuntimeDebugOverride) {
    if (bundledRealtimeCharacterConfig) return withCharacter3DPresentation(bundledRealtimeCharacterConfig, settings);
    return withCharacter3DPresentation({
      assetUrl: "",
      status: "missing",
      error: `缺少 ${DEFAULT_CHARACTER_ASSET_PATH}`,
    }, settings);
  }
  if (settings.petVisualMode !== "character3d") return undefined;

  const presentation = character3DPresentation(settings);
  if (!presentation.assetId) {
    return {
      assetUrl: "",
      assetId: "",
      status: "unconfigured",
      error: "未配置 3D 角色",
      scale: presentation.scale,
      offsetX: presentation.offsetX,
      offsetY: presentation.offsetY,
      rotationY: presentation.rotationY,
      quality: presentation.quality,
    };
  }

  try {
    const resolved = await api.character3d.resolve(presentation.assetId);
    const common = {
      assetId: presentation.assetId,
      scale: presentation.scale,
      offsetX: presentation.offsetX,
      offsetY: presentation.offsetY,
      rotationY: presentation.rotationY,
      quality: presentation.quality,
    };
    if (!resolved.ok || !resolved.assetUrl) {
      return {
        assetUrl: "",
        ...common,
        status: resolved.status,
        error: resolved.detail,
      };
    }
    return {
      assetUrl: resolved.assetUrl,
      manifest: resolved.manifest,
      status: "configured",
      ...common,
    };
  } catch (error) {
    console.warn("Unable to resolve the selected realtime character.", error);
    return {
      assetUrl: "",
      assetId: presentation.assetId,
      status: "load-error",
      error: "模型无法加载，请检查 GLB 文件是否有效。",
      scale: presentation.scale,
      offsetX: presentation.offsetX,
      offsetY: presentation.offsetY,
      rotationY: presentation.rotationY,
      quality: presentation.quality,
    };
  }
}

const animations: Record<PetState, AnimationDefinition> = {
  idle: { row: 0, frameCount: 12, frameDuration: 110 },
  walk: { row: 1, frameCount: 12, frameDuration: 90 },
  happy: { row: 2, frameCount: 12, frameDuration: 100 },
  shy: { row: 3, frameCount: 12, frameDuration: 125 },
  sleep: { row: 4, frameCount: 12, frameDuration: 140 },
  eat: { row: 5, frameCount: 12, frameDuration: 100 },
  angry: { row: 6, frameCount: 12, frameDuration: 95 },
};

let threePetScene: ThreePetScene | undefined;
let appliedPetStyleAssetsSignature = JSON.stringify(defaultPetStyleAssets);
let petStyleRuntimeAssetsInitialized = false;

const stateMachine = new PetStateMachine();
const animationManager = new AnimationManager(animations);
const petAI = new PetAI(
  (state) => stateMachine.setState(state),
  (state) => threePetScene?.getCurrentActionDurationMs(state),
  () => threePetScene?.getCurrentActionDurationMs(stateMachine.getState()),
);

app.innerHTML = `
  <main class="pet-shell" aria-label="企鹅桌面宠物">
    <button class="close-button" type="button" aria-label="关闭">×</button>
    <button class="task-tray-toggle" type="button" aria-label="查看在线 Agent" aria-expanded="false" aria-controls="task-tray" hidden>
      <span class="task-tray-toggle__count" aria-hidden="true">0</span>
      <span class="task-tray-toggle__balance" aria-live="polite" hidden></span>
    </button>
    <section id="task-tray" class="task-tray" aria-label="在线 Agent" inert aria-hidden="true" hidden>
      <header class="task-tray__header">
        <strong>在线 Agent</strong>
        <span class="task-tray__summary"></span>
        <button class="task-tray__close" type="button" aria-label="收起任务面板">×</button>
      </header>
      <div id="task-tray-balance" class="task-tray__balance" aria-live="polite" hidden></div>
      <div class="task-tray__list" aria-live="polite"></div>
    </section>
    <section class="pet-card">
      <div class="speech-bubble" aria-live="polite">正在看着你</div>
      <div class="pet-visual">
        <div class="status-light" data-motion="static" role="status" tabindex="0" aria-label="桌宠感知状态" aria-describedby="perception-status-label" title="桌宠感知开关位于设置中心 · 桌宠感知" ></div>
        <div id="perception-status-label" class="perception-status-label" role="tooltip" aria-live="polite" hidden></div>
        <button class="pet-stage" type="button" aria-label="和企鹅互动，点击切换动作">
          <canvas class="pet-canvas" aria-hidden="true"></canvas>
          <span class="sprite-frame sprite-frame--active" aria-hidden="true"></span>
          <span class="sprite-frame sprite-frame--transition" aria-hidden="true"></span>
          <span class="sparkle sparkle--one" aria-hidden="true">✦</span>
          <span class="sparkle sparkle--two" aria-hidden="true">·</span>
        </button>
      </div>
      <div class="pet-caption">
        <span class="pet-name">小企鹅</span>
        <span class="pet-state">· 待机</span>
      </div>
      <div class="wechat-status" data-status="offline">微信桥接检查中</div>
      <section class="wechat-feed" aria-live="polite">
        <div class="wechat-feed__meta">微信消息</div>
        <div class="wechat-feed__body">在微信里给机器人发消息，企鹅会回应。</div>
      </section>
      <div class="action-bar" role="toolbar" aria-label="动作选择">
        <button type="button" data-state="happy" aria-label="开心">❤</button>
        <button type="button" data-state="eat" aria-label="吃东西">●</button>
        <button type="button" data-state="sleep" aria-label="睡觉">Zz</button>
        <button type="button" data-state="walk" aria-label="行走">→</button>
      </div>
    </section>
  </main>
`;

const canvas = app.querySelector<HTMLCanvasElement>(".pet-canvas");
const sprite = app.querySelector<HTMLElement>(".sprite-frame--active");
const spriteTransition = app.querySelector<HTMLElement>(".sprite-frame--transition");
const speechBubble = app.querySelector<HTMLElement>(".speech-bubble");
const petVisual = app.querySelector<HTMLElement>(".pet-visual");
const perceptionStatusLight = app.querySelector<HTMLElement>(".status-light");
const perceptionStatusLabel = app.querySelector<HTMLElement>(".perception-status-label");
const stateLabel = app.querySelector<HTMLElement>(".pet-state");
const petStage = app.querySelector<HTMLButtonElement>(".pet-stage");
const wechatStatus = app.querySelector<HTMLElement>(".wechat-status");
const wechatFeedMeta = app.querySelector<HTMLElement>(".wechat-feed__meta");
const wechatFeedBody = app.querySelector<HTMLElement>(".wechat-feed__body");
const taskTrayToggle = app.querySelector<HTMLButtonElement>(".task-tray-toggle");
const taskTrayToggleCount = app.querySelector<HTMLElement>(".task-tray-toggle__count");
const taskTrayToggleBalance = app.querySelector<HTMLElement>(".task-tray-toggle__balance");
const taskTray = app.querySelector<HTMLElement>("#task-tray");
const taskTrayClose = app.querySelector<HTMLButtonElement>(".task-tray__close");
const taskTraySummary = app.querySelector<HTMLElement>(".task-tray__summary");
const taskTrayBalance = app.querySelector<HTMLElement>("#task-tray-balance");
const taskTrayList = app.querySelector<HTMLElement>(".task-tray__list");

if (
  !canvas ||
  !sprite ||
  !spriteTransition ||
  !speechBubble ||
  !petVisual ||
  !perceptionStatusLight ||
  !perceptionStatusLabel ||
  !stateLabel ||
  !petStage ||
  !wechatStatus ||
  !wechatFeedMeta ||
  !wechatFeedBody ||
  !taskTrayToggle ||
  !taskTrayToggleCount ||
  !taskTrayToggleBalance ||
  !taskTray ||
  !taskTrayClose ||
  !taskTraySummary ||
  !taskTrayBalance ||
  !taskTrayList
) {
  throw new Error("Pet renderer elements are missing.");
}

const canvasElement = canvas;
const spriteElement = sprite;
const spriteTransitionElement = spriteTransition;
const speechBubbleElement = speechBubble;
const petVisualElement = petVisual;
const perceptionStatusLightElement = perceptionStatusLight;
const perceptionStatusLabelElement = perceptionStatusLabel;
const stateLabelElement = stateLabel;
const petStageElement = petStage;
const wechatStatusElement = wechatStatus;
const wechatFeedMetaElement = wechatFeedMeta;
const wechatFeedBodyElement = wechatFeedBody;
const taskTrayToggleElement = taskTrayToggle;
const taskTrayToggleCountElement = taskTrayToggleCount;
const taskTrayToggleBalanceElement = taskTrayToggleBalance;
const taskTrayElement = taskTray;
const taskTrayCloseElement = taskTrayClose;
const taskTraySummaryElement = taskTraySummary;
const taskTrayBalanceElement = taskTrayBalance;
const taskTrayListElement = taskTrayList;

const PET_WINDOW_HEIGHT = 340;
const TASK_TRAY_WINDOW_HEIGHT = 640;
const TASK_TRAY_TRANSITION_MS = 180;
const TASK_TRAY_REDUCED_TRANSITION_MS = 110;
let taskTrayHideTimer: number | undefined;

function ensureTaskTrayViewport(expanded: boolean): Promise<boolean> {
  return api.setTaskTrayExpanded(expanded).catch(() => false);
}

function waitForTaskTrayTransition(callback: () => void): () => void {
  let finished = false;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    if (taskTrayHideTimer !== undefined) window.clearTimeout(taskTrayHideTimer);
    taskTrayHideTimer = undefined;
    taskTrayElement.removeEventListener("transitionend", onTransitionEnd);
    callback();
  };
  const onTransitionEnd = (event: TransitionEvent): void => {
    if (event.target !== taskTrayElement || (event.propertyName !== "opacity" && event.propertyName !== "transform")) return;
    finish();
  };
  taskTrayElement.addEventListener("transitionend", onTransitionEnd);
  const fallbackMs = window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ? TASK_TRAY_REDUCED_TRANSITION_MS + 100
    : TASK_TRAY_TRANSITION_MS + 100;
  taskTrayHideTimer = window.setTimeout(finish, fallbackMs);
  return () => {
    if (finished) return;
    finished = true;
    if (taskTrayHideTimer !== undefined) window.clearTimeout(taskTrayHideTimer);
    taskTrayHideTimer = undefined;
    taskTrayElement.removeEventListener("transitionend", onTransitionEnd);
    callback();
  };
}

const taskTrayMotion = new TaskTrayMotion({
  ensureViewport: ensureTaskTrayViewport,
  setViewportHeight: (expanded) => {
    document.documentElement.style.setProperty("--pet-window-height", `${expanded ? TASK_TRAY_WINDOW_HEIGHT : PET_WINDOW_HEIGHT}px`);
    syncBalanceQuotaCountdownTimer();
  },
  setExpandedAria: (expanded) => taskTrayToggleElement.setAttribute("aria-expanded", String(expanded)),
  showStartingStyle: () => {
    taskTrayElement.hidden = false;
    taskTrayElement.classList.remove("task-tray--closing", "task-tray--open");
    setTaskTrayExposed(taskTrayElement, taskTrayToggleElement, false);
  },
  startOpening: () => {
    taskTrayElement.classList.remove("task-tray--closing");
    setTaskTrayExposed(taskTrayElement, taskTrayToggleElement, true);
    taskTrayElement.classList.add("task-tray--open");
  },
  startClosing: () => {
    setTaskTrayExposed(taskTrayElement, taskTrayToggleElement, false);
    taskTrayElement.classList.remove("task-tray--open");
    taskTrayElement.classList.add("task-tray--closing");
  },
  hide: () => {
    setTaskTrayExposed(taskTrayElement, taskTrayToggleElement, false);
    taskTrayElement.classList.remove("task-tray--closing", "task-tray--open");
    taskTrayElement.hidden = true;
  },
  requestFrame: (callback) => window.requestAnimationFrame(callback),
  cancelFrame: (id) => window.cancelAnimationFrame(id),
  waitForTransition: waitForTaskTrayTransition,
});

function setTaskTrayOpen(opened: boolean, focusAfterClose = false): void {
  if (opened) {
    // The quota DOM is already current from snapshot/settings updates. Rebuilding
    // it on click adds synchronous layout work directly to the opening gesture.
    void taskTrayMotion.open();
  } else {
    void taskTrayMotion.close().then(() => {
      if (!taskTrayMotion.isOpen() && focusAfterClose) taskTrayToggleElement.focus();
    });
  }
}

let petName = DEFAULT_PET_NAME;

function visiblePetName(): string {
  return petName === DEFAULT_PET_NAME ? "小企鹅" : petName;
}

function updatePetIdentity(): void {
  const displayName = visiblePetName();
  const petShell = app!.querySelector<HTMLElement>(".pet-shell");
  const petNameElement = app!.querySelector<HTMLElement>(".pet-name");
  if (petShell) petShell.setAttribute("aria-label", `${displayName}桌面宠物`);
  if (petNameElement) petNameElement.textContent = displayName;
  petStageElement.setAttribute("aria-label", `和${displayName}互动，点击切换动作`);
  if (!wechatFeedBodyElement.dataset.hasRuntimeMessage) {
    wechatFeedBodyElement.textContent = `在微信里给机器人发消息，${petName}会回应。`;
  }
}

let speechTimer: number | undefined;
let thinkingTimer: number | undefined;
let thinkingIndex = 0;
let showBotBubbles = true;
let showThinkingBubbles = true;
let realtimeChatEnabled = false;
let petPerceptionSettings: PetPerceptionSettings = {
  enabled: false,
  agentRuntime: false,
  taskActivity: true,
  superviseBotAgents: true,
  taskCompletionNotice: true,
  statusLightMotion: "static",
  longTaskReplyEnabled: true,
  longTaskReplyIntervalSeconds: 30,
  longTaskReplyTemplate: "⏳ {agent} 进度简报 · 已用时 {elapsed} · 阶段 {phase}：{status} · 最新状态：{detail}",
  botActivity: true,
  actionFeedback: true,
  bubbleFeedback: true,
};
let petReactionCoordinator: PetReactionCoordinator | null = null;
let currentPetPerceptionSnapshot: PetPerceptionSnapshot | null = null;
let currentAgentTaskSnapshot: AgentTaskSnapshot | null = null;
let currentAgentEndpointSnapshot: AgentEndpointSnapshot | null = null;
let taskTrayTaskSnapshotReady = false;
let taskTrayEndpointSnapshotReady = false;
let currentBalanceQuotaSnapshot: BalanceQuotaSnapshot | null = null;
let currentBalanceQuotaProviders: BalanceQuotaProviderSnapshot[] = [];
let balanceQuotaCountdownTimer: number | undefined;
let balanceQuotaEnabled = false;
let taskTrayActionLabel = "查看在线 Agent";
interface AgentCompletionNotice {
  event: AgentEvent;
  completion: AgentTaskCompletion;
}

let agentCompletionQueue: AgentCompletionNotice[] = [];
let agentCompletionQueueTimer: number | undefined;
let spriteTransitionFrameId: number | undefined;

const thinkingMessages = (): readonly (readonly [string, string])[] => [
  ["收到啦，正在认真想～", "小脑袋转呀转"],
  ["我还在努力组织语言中…", "马上就好，再等我一下呀"],
  [`${petName}正在查找答案～`, "不会把你晾在这里的"],
  ["快好啦快好啦！", "再给我一点点时间"],
];

function compactMessage(text: string, maxLength: number): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length > maxLength ? `${compact.slice(0, maxLength)}…` : compact;
}

function agentTaskCounts(snapshot: AgentTaskSnapshot | null): { active: number; waiting: number; ready: number; blocked: number } {
  const tasks = snapshot?.tasks ?? [];
  return {
    active: tasks.filter((task) => task.state === "running").length,
    waiting: tasks.filter((task) => task.state === "needs-input").length,
    ready: tasks.filter((task) => task.state === "ready").length,
    blocked: tasks.filter((task) => task.state === "blocked").length,
  };
}

function agentTaskActivityLabel(activity?: AgentTaskActivity): string {
  if (activity === "starting") return "启动中";
  if (activity === "thinking") return "思考/规划中";
  if (activity === "command") return "执行命令中";
  if (activity === "network") return "访问网络中";
  if (activity === "editing") return "编辑文件中";
  if (activity === "tool") return "调用工具中";
  if (activity === "waiting") return "等待中";
  if (activity === "response-ready") return "整理答复中";
  return "";
}

function elapsedTaskLabel(startedAt: string | null, observedAt: string): string {
  const start = Date.parse(startedAt ?? observedAt);
  const elapsed = Number.isNaN(start) ? 0 : Math.max(0, Math.floor((Date.now() - start) / 1000));
  const hours = Math.floor(elapsed / 3600);
  const minutes = Math.floor((elapsed % 3600) / 60);
  const seconds = elapsed % 60;
  return hours > 0
    ? `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
    : `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

let taskTrayClockTimer: number | undefined;

function dockAgentFamily(agentId: string): string {
  const normalized = agentId.replace(/^external:/, "").toLowerCase();
  if (normalized === "codex"
    || normalized === "codex-desktop"
    || normalized === "codex-cli"
    || normalized === "codex-vscode"
    || normalized === "vscode-codex") return "codex";
  return normalized;
}

function vscodeAgentLabel(agentId: string, displayName = ""): string {
  const normalized = agentId.replace(/^external:/, "").toLowerCase();
  if (normalized.includes("claude")) return "Claude Code";
  if (normalized.includes("codex")) return "Codex";
  if (normalized.includes("copilot")) return "GitHub Copilot";
  if (normalized.includes("continue")) return "Continue";

  const sanitized = displayName
    .replace(/\s*[·|｜-]\s*VS Code\s*$/i, "")
    .replace(/\s*[（(]\s*VS Code\s*[）)]\s*$/i, "")
    .trim();
  return sanitized && !/^agent$/i.test(sanitized) ? sanitized : "Agent";
}

const DEEPSEEK_HARNESS_LABEL = "DeepSeek Harness";

/**
 * DeepSeek Harness 的会话/任务和 Codex 一样是「有名有姓」的 Agent，
 * 不该在监督里退化成一个裸的宿主界面名（CLI）。
 */
function isDeepSeekHarnessIdentity(agentId: string, displayName = ""): boolean {
  if (/dsh|harness|deepseek/i.test(dockAgentFamily(agentId))) return true;
  return /deepseek\s*harness|(^|[^a-z])dsh([^a-z]|$)|harness/i.test(displayName);
}

function deepSeekHarnessLabel(displayName?: string): string {
  const label = (displayName ?? "").trim();
  return label && !/^agent$/i.test(label) ? label : DEEPSEEK_HARNESS_LABEL;
}

function endpointSurfaceLabel(endpoint: AgentEndpoint): string {
  if (dockAgentFamily(endpoint.agentId) === "codex" && endpoint.surface === "desktop") return "Codex Desktop";
  if (dockAgentFamily(endpoint.agentId) === "codex" && endpoint.surface === "cli") return "Codex CLI";
  if (endpoint.surface === "cli" && isDeepSeekHarnessIdentity(endpoint.agentId, endpoint.displayName)) {
    return deepSeekHarnessLabel(endpoint.displayName);
  }
  if (endpoint.surface === "vscode") return `VS Code（${vscodeAgentLabel(endpoint.agentId, endpoint.displayName)}）`;
  if (endpoint.surface === "desktop") return "桌面 Agent";
  if (endpoint.surface === "gateway") return "Gateway";
  if (endpoint.surface === "service") return "服务";
  if (endpoint.surface === "cli") return "CLI";
  return "外部 Agent";
}

function taskSurfaceLabel(task: AgentTaskSnapshot["tasks"][number]): string {
  if (dockAgentFamily(task.agentId) === "codex" && task.surface === "desktop") return "Codex Desktop";
  if (dockAgentFamily(task.agentId) === "codex" && task.surface === "cli") return "Codex CLI";
  if (task.surface === "cli"
    && (task.source === "dsh-session" || isDeepSeekHarnessIdentity(task.agentId, task.displayName))) {
    return deepSeekHarnessLabel(task.displayName);
  }
  if (task.surface === "vscode") return `VS Code（${vscodeAgentLabel(task.agentId, task.displayName)}）`;
  if (task.surface === "desktop") return "桌面 Agent";
  if (task.surface === "gateway") return "Gateway";
  if (task.surface === "service") return "服务";
  if (task.surface === "cli") return "CLI";
  return "本机事件";
}

function isHiddenDockCodexCli(agentId: string, surface: AgentTaskSurface): boolean {
  return dockAgentFamily(agentId) === "codex" && surface === "cli";
}

function endpointConnectionLabel(connection: AgentEndpoint["connection"]): string {
  if (connection === "degraded") return "连接不稳";
  if (connection === "discovered") return "已发现";
  return "在线";
}

function isOnlineExternalEndpoint(endpoint: AgentEndpoint): boolean {
  return endpoint.surface !== "internal"
    && (endpoint.connection === "connected" || endpoint.connection === "discovered" || endpoint.connection === "degraded");
}

function taskMatchesEndpointIdentity(task: AgentTaskSnapshot["tasks"][number], endpoint: AgentEndpoint): boolean {
  // A stable endpoint id is authoritative. Older/local Codex Desktop and CLI
  // rollout events may not carry one, so use their explicit Agent family and
  // surface as a fallback instead of incorrectly showing them as unregistered.
  if (task.endpointId) return task.endpointId === endpoint.endpointId;
  return task.surface === endpoint.surface
    && dockAgentFamily(task.agentId) === dockAgentFamily(endpoint.agentId);
}

function resolveTaskEndpoint(
  task: AgentTaskSnapshot["tasks"][number],
  endpoints: AgentEndpoint[],
): AgentEndpoint | undefined {
  const matches = endpoints.filter((endpoint) => taskMatchesEndpointIdentity(task, endpoint));
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Dock 中的活动任务：筛选有事件依据的 worker；只有没有活动父卡承接的活动 child 独立显示。
 * 排除 manual-test（diagnostic）与桌宠主 Agent 内部活动（controller）。
 */
function activeDockTasks(snapshot: AgentTaskSnapshot | null): AgentTaskSnapshot["tasks"] {
  return (snapshot?.tasks ?? []).filter((task) => {
    if (!isAgentTaskDockCardCandidate(task)) return false;
    if (resolveAgentTaskScope(task) !== "child") return true;
    return task.hasVisibleParent === false
      && (task.state === "running" || task.state === "needs-input");
  });
}

function safeDockIdentity(value: string | undefined, fallback: string): string {
  if (!value) return fallback;
  if (/(?:[A-Za-z]:[\\/]|^\\\\|^\/)/.test(value)) return fallback;
  return compactMessage(value, 42);
}

/**
 * 区分同一宿主界面的并发任务，只使用观察器已经脱敏、限长的身份元数据。
 * 任务标题是观察器生成的短引用；缺失时退回到任务/会话/事件 ID 的短后缀。
 */
function taskRowIdentitySuffix(task: AgentTaskSnapshot["tasks"][number]): string {
  // DSH 会话卡没有任务标题（标题来自首条提示，属于私密内容），
  // 用工作区名说明「监督的是哪一个会话」。
  if (task.source === "dsh-session" && task.workspaceLabel) return compactMessage(task.workspaceLabel, 32);
  if (task.taskTitle) return task.taskTitle;
  return safeDockIdentity(task.id, "").slice(0, 8);
}

function botTaskOriginLabel(task: AgentTaskSnapshot["tasks"][number]): string {
  return formatBotTaskOriginLabel(task.botOrigin, resolveAgentTaskRole(task), taskSurfaceLabel(task))
    ?? taskSurfaceLabel(task);
}

function balanceQuotaStatusText(snapshot: BalanceQuotaSnapshot | null): string {
  if (snapshot?.state === "success") return "暂无额度";
  return balanceQuotaDockStateLabel(snapshot?.state ?? "idle");
}

function balanceQuotaDockStateLabel(state: BalanceQuotaSnapshot["state"]): string {
  if (state === "loading") return "查询中";
  if (state === "success") return "";
  if (state === "expired") return "";
  if (state === "stale") return "更新失败 · 上次结果";
  if (state === "unsupported") return "未接入查询";
  if (state === "error") return "查询失败";
  return "未查询";
}

function refreshBalanceQuotaCountdownLabels(): void {
  if (!taskTrayMotion.isOpen() || latestPetSettings?.showBalanceQuota !== true) {
    syncBalanceQuotaCountdownTimer();
    return;
  }
  renderBalanceQuotaDock();
  syncBalanceQuotaCountdownTimer();
}

function syncBalanceQuotaCountdownTimer(): void {
  const shouldRun = taskTrayMotion.isOpen()
    && latestPetSettings?.showBalanceQuota === true
    && currentBalanceQuotaProviders.some(({ snapshot }) =>
      (snapshot.state === "success" || snapshot.state === "expired" || snapshot.state === "stale")
      && balanceQuotaVisibleEntries(snapshot).some((entry) => {
        const resetTime = entry.resetAt ? Date.parse(entry.resetAt) : Number.NaN;
        return Number.isFinite(resetTime) && resetTime > Date.now();
      }),
    );
  if (!shouldRun) {
    if (balanceQuotaCountdownTimer !== undefined) window.clearInterval(balanceQuotaCountdownTimer);
    balanceQuotaCountdownTimer = undefined;
    return;
  }
  if (balanceQuotaCountdownTimer === undefined) {
    balanceQuotaCountdownTimer = window.setInterval(() => {
      refreshBalanceQuotaCountdownLabels();
    }, 60_000);
  }
}

function syncTaskTrayToggleVisibility(): void {
  taskTrayToggleElement.hidden = latestPetSettings?.showBalanceQuota !== true
    && !taskTrayTaskSnapshotReady
    && !taskTrayEndpointSnapshotReady;
}

function syncTaskTrayAccessibility(actionLabel = taskTrayActionLabel): void {
  taskTrayActionLabel = actionLabel;
  if (latestPetSettings?.showBalanceQuota === true) {
    taskTrayToggleElement.setAttribute("aria-label", actionLabel);
    taskTrayToggleElement.title = "查看任务与用量详情";
    return;
  }
  taskTrayToggleElement.setAttribute("aria-label", actionLabel);
  taskTrayToggleElement.removeAttribute("title");
}

function renderBalanceQuotaDock(): void {
  syncTaskTrayToggleVisibility();
  syncBalanceQuotaCountdownTimer();
  if (latestPetSettings?.showBalanceQuota !== true) {
    taskTrayBalanceElement.hidden = true;
    taskTrayBalanceElement.replaceChildren();
    delete taskTrayBalanceElement.dataset.state;
    taskTrayToggleBalanceElement.hidden = true;
    taskTrayToggleBalanceElement.textContent = "";
    taskTrayToggleBalanceElement.removeAttribute("title");
    taskTrayToggleElement.classList.remove("task-tray-toggle--has-balance");
    taskTrayToggleElement.classList.remove("task-tray-toggle--multi-line-balance");
    delete taskTrayToggleElement.dataset.balanceState;
    syncTaskTrayAccessibility();
    return;
  }

  const snapshot = currentBalanceQuotaSnapshot;
  taskTrayBalanceElement.hidden = false;
  taskTrayBalanceElement.dataset.state = snapshot?.state ?? "idle";
  taskTrayBalanceElement.replaceChildren();
  if (!currentBalanceQuotaProviders.length) {
    const message = document.createElement("p");
    message.className = "task-tray__balance-message";
    message.textContent = balanceQuotaStatusText(snapshot);
    taskTrayBalanceElement.append(message);
  }

  for (const providerGroup of groupBalanceQuotaDockSnapshots(currentBalanceQuotaProviders)) {
    const provider = providerGroup.members[0]!;
    const botLabels = [...new Set(providerGroup.members.map((member) => member.botLabel).filter(Boolean))];
    const providerNames = [...new Set(providerGroup.members.map((member) => member.providerName).filter(Boolean))];
    const displayModel = balanceQuotaDockModelCaption(providerGroup.model);
    const agentDetails = providerGroup.members.map((member) => `${member.botLabel} · Agent ${member.agentName}`).join("\n");
    const detail = [agentDetails, ...providerNames, displayModel].filter(Boolean).join("\n");
    const group = document.createElement("section");
    group.className = "task-tray__balance-provider";
    const header = document.createElement("div");
    header.className = "task-tray__balance-provider-header";
    const iconUrls = [...new Set(botLabels.map(balanceQuotaChannelIconUrl).filter(Boolean))];
    const icons = document.createElement("span");
    icons.className = "task-tray__balance-provider-icons";
    if (iconUrls.length > 1) icons.classList.add("task-tray__balance-provider-icons--multiple");
    icons.setAttribute("aria-label", botLabels.join(", "));
    for (const iconUrl of iconUrls) {
      const icon = document.createElement("img");
      icon.className = "task-tray__balance-provider-icon";
      icon.src = iconUrl;
      icon.alt = "";
      icon.draggable = false;
      icon.setAttribute("aria-hidden", "true");
      icons.append(icon);
    }
    header.append(icons);
    const heading = document.createElement("strong");
    heading.className = "task-tray__balance-provider-title";
    heading.textContent = botLabels.join(" · ") || provider.botLabel;
    heading.title = detail;
    header.append(heading);
    // Keep the provider caption in its own header column, aligned with every row's right edge.
    const caption = displayModel
      ? [displayModel, ...providerNames].filter(Boolean).join(" · ")
      : providerNames.join(" · ");
    if (caption || provider.agentName) {
      const meta = document.createElement("span");
      meta.className = "task-tray__balance-provider-meta";
      meta.textContent = caption || provider.agentName;
      meta.title = detail;
      header.append(meta);
    }

    const state = document.createElement("span");
    state.className = "task-tray__balance-provider-state";
    state.dataset.balanceState = providerGroup.snapshot.state;
    state.textContent = balanceQuotaDockStateLabel(providerGroup.snapshot.state);
    state.title = providerGroup.snapshot.detail;
    header.append(state);
    group.append(header);

    const entries = balanceQuotaVisibleEntries(providerGroup.snapshot);
    if (entries.length && (providerGroup.snapshot.state === "success" || providerGroup.snapshot.state === "expired" || providerGroup.snapshot.state === "stale")) {
      const list = document.createElement("div");
      list.className = "task-tray__balance-list";
      for (const [index, entry] of entries.entries()) {
        const row = document.createElement("div");
        row.className = "task-tray__balance-row";
        const label = document.createElement("span");
        label.className = "task-tray__balance-label";
        const labelText = balanceQuotaDisplayLabel(entry, index);
        label.title = labelText;
        const bandKind = balanceQuotaBandKind(entry);
        const dailyUsage = balanceQuotaHasDailyUsage(entry);
        if (dailyUsage) row.classList.add("task-tray__balance-row--daily");
        if (bandKind === "balance" && entry.unit?.trim() !== "%") row.classList.add("task-tray__balance-row--amount");
        // Only period chips carry the colored identity; balance rows keep a neutral label.
        if (bandKind !== "balance") {
          label.dataset.windowKind = bandKind;
          const periodIcon = document.createElement("span");
          periodIcon.className = "task-tray__balance-period-icon";
          periodIcon.setAttribute("aria-hidden", "true");
          periodIcon.innerHTML = balanceQuotaInlineIcon(bandKind === "seven-day" ? "calendar" : "clock");
          label.prepend(periodIcon);
        } else if (dailyUsage) {
          const dailyIcon = document.createElement("span");
          dailyIcon.className = "task-tray__balance-daily-icon";
          dailyIcon.setAttribute("aria-hidden", "true");
          dailyIcon.innerHTML = balanceQuotaInlineIcon("chart");
          label.prepend(dailyIcon);
        }
        const labelContent = document.createElement("span");
        labelContent.className = "task-tray__balance-label-text";
        labelContent.textContent = labelText;
        label.append(labelContent);
        const value = document.createElement("span");
        value.className = "task-tray__balance-value";
        const valueText = document.createElement("span");
        valueText.className = "task-tray__balance-value-text";
        valueText.textContent = balanceQuotaDisplayValue(entry);
        value.append(valueText);
        const usageLevel = balanceQuotaUsageLevel(entry);
        if (usageLevel) value.dataset.usageLevel = usageLevel;
        const dayBalance = balanceQuotaDayBalanceText(entry);
        if (dayBalance) {
          const amount = document.createElement("small");
          amount.className = "task-tray__balance-amount";
          const divider = document.createElement("span");
          divider.className = "task-tray__balance-amount-divider";
          divider.setAttribute("aria-hidden", "true");
          const amountText = document.createElement("span");
          amountText.className = "task-tray__balance-amount-text";
          amountText.textContent = dayBalance;
          amount.append(divider, amountText);
          value.append(amount);
          row.title = balanceQuotaDayDetailText(entry);
        }
        const bandPercent = balanceQuotaBandPercent(entry);
        if (bandPercent !== undefined) {
          const progress = document.createElement("span");
          progress.className = "task-tray__balance-progress";
          progress.dataset.windowKind = bandKind;
          progress.setAttribute("role", "progressbar");
          progress.setAttribute("aria-label", `${label.textContent}占比`);
          progress.setAttribute("aria-valuemin", "0");
          progress.setAttribute("aria-valuemax", "100");
          progress.setAttribute("aria-valuenow", bandPercent.toFixed(2));
          const fill = document.createElement("span");
          fill.style.width = `${bandPercent.toFixed(2)}%`;
          progress.append(fill);
          row.append(progress);
        }
        row.append(label, value);
        const countdown = balanceQuotaResetCountdown(entry.resetAt);
        if (countdown) {
          const reset = document.createElement("small");
          reset.className = "task-tray__balance-reset";
          reset.setAttribute("aria-live", "off");
          const resetIcon = document.createElement("span");
          resetIcon.className = "task-tray__balance-reset-icon";
          resetIcon.innerHTML = balanceQuotaInlineIcon("clock");
          const resetText = document.createElement("span");
          resetText.className = "task-tray__balance-reset-text";
          resetText.textContent = countdown;
          reset.append(resetIcon, resetText);
          reset.title = "额度重置倒计时";
          row.append(reset);
        }
        list.append(row);
      }
      group.append(list);
    } else if (provider.snapshot.state === "success" || provider.snapshot.state === "expired") {
      const message = document.createElement("p");
      message.className = "task-tray__balance-message";
      message.textContent = "暂无额度";
      group.append(message);
    }
    taskTrayBalanceElement.append(group);
  }

  taskTrayToggleBalanceElement.hidden = true;
  taskTrayToggleBalanceElement.textContent = "";
  taskTrayToggleElement.dataset.balanceState = snapshot?.state ?? "idle";
  syncTaskTrayAccessibility();
}


function renderTaskTray(snapshot: AgentTaskSnapshot | null, endpointSnapshot = currentAgentEndpointSnapshot): void {
  renderBalanceQuotaDock();
  const onlineEndpoints = (endpointSnapshot?.endpoints ?? [])
    .filter(isOnlineExternalEndpoint)
    .filter((endpoint) => !isHiddenDockCodexCli(endpoint.agentId, endpoint.surface));
  const activeTasks = activeDockTasks(snapshot)
    .filter((task) => !isHiddenDockCodexCli(task.agentId, task.surface))
    .sort((left, right) => Date.parse(right.observedAt) - Date.parse(left.observedAt));
  // 每个活动外部任务/会话单独一行；同一任务的生命周期更新已经在观察器中
  // 归并到稳定 task.id，因此多个并发会话不会再被压成一个聚合行。
  const taskRows = new Map<string, AgentTaskSnapshot["tasks"][number]>();
  for (const task of activeTasks) {
    const key = task.id && task.id.trim()
      ? task.id
      : `${task.surface}:${task.observedAt}`;
    if (!taskRows.has(key)) taskRows.set(key, task);
  }
  const surfaceTaskCounts = new Map<string, number>();
  for (const task of taskRows.values()) {
    const surfaceKey = `${dockAgentFamily(task.agentId)}:${task.surface}`;
    surfaceTaskCounts.set(surfaceKey, (surfaceTaskCounts.get(surfaceKey) ?? 0) + 1);
  }
  // 在线 endpoint 仍按 Agent 家族 + 宿主界面去重；有活动任务时由任务行承载该界面状态。
  const endpointBySurface = new Map<string, AgentEndpoint>();
  for (const endpoint of onlineEndpoints) {
    const surfaceKey = `${dockAgentFamily(endpoint.agentId)}:${endpoint.surface}`;
    if (!endpointBySurface.has(surfaceKey)) endpointBySurface.set(surfaceKey, endpoint);
  }
  const onlineCount = onlineEndpoints.length;
  const onlineGroupCount = new Set(onlineEndpoints.map((endpoint) => `${dockAgentFamily(endpoint.agentId)}:${endpoint.surface}`)).size;
  const taskCount = countAgentTaskDockActivity(activeTasks);
  taskTrayToggleCountElement.textContent = String(taskCount);
  taskTrayToggleElement.classList.toggle("task-tray-toggle--has-tasks", taskCount > 0);
  // 没有 endpoint 注册但已经收到事件时，显示活动任务数量，不把合法事件误报为异常状态。
  taskTraySummaryElement.textContent = onlineCount > 0
    ? taskCount > 0
      ? `${onlineGroupCount} 个 Agent · ${taskCount} 任务`
      : `${onlineGroupCount} 个 Agent`
    : taskCount > 0
      ? `${taskCount} 活动任务`
      : taskRows.size > 0 ? "最近任务" : "无任务";
  syncTaskTrayToggleVisibility();
  const taskTrayAriaLabel = !taskTrayMotion.isOpen()
    ? onlineCount > 0
      ? `查看 ${onlineGroupCount} 个在线 Agent`
      : taskCount > 0
        ? `查看 ${taskCount} 个活动任务`
        : taskRows.size > 0 ? "查看最近任务"
        : "查看在线 Agent"
    : "收起在线 Agent";
  syncTaskTrayAccessibility(taskTrayAriaLabel);
  if (onlineCount === 0 && taskRows.size === 0) {
    if (taskTrayClockTimer !== undefined) {
      window.clearInterval(taskTrayClockTimer);
      taskTrayClockTimer = undefined;
    }
    taskTrayListElement.replaceChildren();
    return;
  }
  if (taskTrayClockTimer === undefined && (onlineCount > 0 || taskRows.size > 0)) {
    taskTrayClockTimer = window.setInterval(() => renderTaskTray(currentAgentTaskSnapshot), 1000);
  }

  const fragment = document.createDocumentFragment();
  for (const task of taskRows.values()) {
    const surfaceKey = `${dockAgentFamily(task.agentId)}:${task.surface}`;
    const waiting = task.state === "needs-input";
    const awaitingUpdate = task.observationStatus === "awaiting-update";
    const connection = endpointBySurface.get(surfaceKey)?.connection;
    const rawActiveChildCount = task.childTaskProgress?.active ?? 0;
    const activeChildCount = Number.isFinite(rawActiveChildCount)
      ? Math.min(99, Math.max(0, Math.floor(rawActiveChildCount)))
      : 0;
    const rawUnresolvedChildCount = task.childTaskProgress?.unresolved ?? 0;
    const unresolvedChildCount = Number.isFinite(rawUnresolvedChildCount)
      ? Math.min(99, Math.max(0, Math.floor(rawUnresolvedChildCount)))
      : 0;
    const outstandingChildCount = Math.min(99, activeChildCount + unresolvedChildCount);
    const row = document.createElement("article");
    row.className = `task-tray__row ${waiting ? "task-tray__row--waiting" : ""} task-tray__agent-row task-tray__agent-row--${awaitingUpdate ? "awaiting-update" : connection ?? (waiting ? "waiting" : "running")}`;
    const top = document.createElement("div");
    top.className = "task-tray__row-top";
    const identity = document.createElement("strong");
    const label = task.botOrigin ? botTaskOriginLabel(task) : taskSurfaceLabel(task);
    const suffix = task.botOrigin ? "" : taskRowIdentitySuffix(task);
    // DSH 会话即使只有一张卡也带上工作区，避免又变回一个看不出是谁的「CLI」。
    const showSuffix = (surfaceTaskCounts.get(surfaceKey) ?? 0) > 1
      || (task.source === "dsh-session" && Boolean(suffix));
    identity.textContent = showSuffix && suffix
      ? `${label} · ${suffix}`
      : label;
    if (resolveAgentTaskScope(task) === "child") {
      identity.textContent = `\u5b50\u4ee3\u7406 \u00b7 ${identity.textContent}`;
    }
    const count = document.createElement("span");
    count.textContent = elapsedTaskLabel(task.startedAt, task.observedAt);
    top.append(identity, count);

    const status = document.createElement("div");
    status.className = "task-tray__row-status";
    const statusMain = document.createElement("div");
    statusMain.className = "task-tray__row-status-main";
    const state = document.createElement("b");
    const terminalStateLabel = task.terminalState === "completed" ? "已完成"
      : task.terminalState === "interrupted" ? "已中断"
        : task.terminalState === "failed" ? "已失败" : "运行中";
    state.textContent = awaitingUpdate ? "等待 Claude 更新" : waiting ? "待输入" : terminalStateLabel;
    const behavior = document.createElement("span");
    behavior.textContent = awaitingUpdate
      ? activeChildCount > 0 ? "根状态未知，子代理仍活动" : "当前执行状态未知"
      : task.terminalState ? "子代理任务汇总"
        : task.activity ? agentTaskActivityLabel(task.activity) : "实际行为";
    statusMain.append(state, behavior);
    if (outstandingChildCount > 0) {
      const childCount = document.createElement("span");
      childCount.className = "task-tray__child-summary";
      childCount.textContent = awaitingUpdate
        ? activeChildCount > 0 ? `活动子代理 ${activeChildCount}` : `未决子代理 ${unresolvedChildCount}`
        : `子代理 ${outstandingChildCount}`;
      childCount.setAttribute("aria-label", childCount.textContent);
      status.append(statusMain, childCount);
    } else {
      status.append(statusMain);
    }
    row.append(top, status);
    fragment.append(row);
  }
  for (const [surfaceKey, endpoint] of endpointBySurface) {
    if (surfaceTaskCounts.has(surfaceKey)) continue;
    const connection = endpoint.connection;
    const row = document.createElement("article");
    row.className = `task-tray__row task-tray__agent-row task-tray__agent-row--${connection}`;
    const top = document.createElement("div");
    top.className = "task-tray__row-top";
    const identity = document.createElement("strong");
    identity.textContent = endpointSurfaceLabel(endpoint);
    const count = document.createElement("span");
    count.textContent = endpointConnectionLabel(connection ?? "discovered");
    top.append(identity, count);

    const status = document.createElement("div");
    status.className = "task-tray__row-status";
    const state = document.createElement("b");
    state.textContent = "在线";
    const behavior = document.createElement("span");
    behavior.textContent = "实际行为";
    status.append(state, behavior);
    row.append(top, status);
    fragment.append(row);
  }
  taskTrayListElement.replaceChildren(fragment);
}

const STATUS_LIGHT_ORBIT_NORMAL_DURATION_MS = 5800;
const STATUS_LIGHT_SQUARE_NORMAL_DURATION_MS = 5200;
const STATUS_LIGHT_ORBIT_THINKING_DURATION_MS = 2400;
const STATUS_LIGHT_SQUARE_THINKING_DURATION_MS = 2200;
let statusLightAnimationSpeedKey = "";
let statusLightAnimationSyncFrame: number | null = null;

function syncStatusLightAnimationSpeed(motion: string, activity?: AgentTaskActivity): void {
  const thinking = activity === "thinking";
  const speedKey = `${motion}:${thinking ? "thinking" : "normal"}`;
  if (speedKey === statusLightAnimationSpeedKey) return;
  statusLightAnimationSpeedKey = speedKey;
  if (statusLightAnimationSyncFrame !== null) window.cancelAnimationFrame(statusLightAnimationSyncFrame);
  statusLightAnimationSyncFrame = window.requestAnimationFrame(() => {
    statusLightAnimationSyncFrame = null;
    const currentMotion = perceptionStatusLightElement.dataset.motion ?? "static";
    if (currentMotion !== "orbit" && currentMotion !== "square") return;
    const currentThinking = perceptionStatusLightElement.dataset.activity === "thinking";
    const normalDuration = currentMotion === "orbit"
      ? STATUS_LIGHT_ORBIT_NORMAL_DURATION_MS
      : STATUS_LIGHT_SQUARE_NORMAL_DURATION_MS;
    const thinkingDuration = currentMotion === "orbit"
      ? STATUS_LIGHT_ORBIT_THINKING_DURATION_MS
      : STATUS_LIGHT_SQUARE_THINKING_DURATION_MS;
    const playbackRate = normalDuration / (currentThinking ? thinkingDuration : normalDuration);
    perceptionStatusLightElement.getAnimations().forEach((animation) => {
      animation.playbackRate = playbackRate;
    });
  });
}

function renderPetPerceptionStatus(snapshot: PetPerceptionSnapshot | null): void {
  perceptionStatusLightElement.dataset.motion = petPerceptionSettings.statusLightMotion || "static";
  const aggregate = petPerceptionSettings.enabled ? snapshot?.aggregate : undefined;
  if (!aggregate) {
    statusLightAnimationSpeedKey = "";
    if (statusLightAnimationSyncFrame !== null) {
      window.cancelAnimationFrame(statusLightAnimationSyncFrame);
      statusLightAnimationSyncFrame = null;
    }
    perceptionStatusLightElement.hidden = true;
    perceptionStatusLabelElement.hidden = true;
    perceptionStatusLightElement.removeAttribute("data-phase");
    perceptionStatusLightElement.removeAttribute("data-activity");
    perceptionStatusLightElement.removeAttribute("title");
    perceptionStatusLightElement.setAttribute("aria-label", "桌宠感知未开启");
    perceptionStatusLabelElement.textContent = "";
    return;
  }

  const phaseLabel = aggregate.phase === "working"
    ? "处理中"
    : aggregate.phase === "starting"
      ? "启动中"
      : aggregate.phase === "waiting"
        ? "等待中"
        : aggregate.phase === "offline"
          ? "已暂停"
          : aggregate.phase === "error"
            ? "需要注意"
            : aggregate.phase === "success"
              ? "已完成"
              : "感知中";
  const taskCounts = agentTaskCounts(currentAgentTaskSnapshot);
  const currentTask = currentAgentTaskSnapshot?.tasks
    .filter((task) => task.state === "running" || task.state === "needs-input")
    .sort((left, right) => Date.parse(right.observedAt) - Date.parse(left.observedAt))[0];
  const activityLabel = agentTaskActivityLabel(currentTask?.activity);
  const activeTaskCount = currentAgentTaskSnapshot
    ? taskCounts.active + taskCounts.waiting
    : aggregate.activeTaskCount;
  const taskStatus = currentAgentTaskSnapshot
    ? `任务 ${activeTaskCount}处理中${activityLabel ? ` · ${activityLabel}` : ""} · ${taskCounts.waiting}待输入 · ${taskCounts.ready}完成 · ${taskCounts.blocked}异常`
    : `任务 ${activeTaskCount}`;
  const compactCounts = `Agent ${aggregate.availableAgentCount}/${aggregate.configuredAgentCount} · ${taskStatus} · Bot ${aggregate.connectedChannelCount}/${aggregate.configuredChannelCount}`;
  perceptionStatusLightElement.hidden = false;
  perceptionStatusLabelElement.hidden = false;
  perceptionStatusLightElement.dataset.phase = aggregate.phase;
  perceptionStatusLightElement.dataset.activity = currentTask?.activity ?? "none";
  syncStatusLightAnimationSpeed(perceptionStatusLightElement.dataset.motion, currentTask?.activity);
  perceptionStatusLightElement.title = `桌宠感知 · ${aggregate.detail}${currentTask?.detail ? ` · ${currentTask.detail}` : ""}。开关位于设置中心 · 桌宠感知`;
  perceptionStatusLightElement.setAttribute("aria-label", `桌宠感知${phaseLabel}，${compactCounts}。开关位于设置中心 · 桌宠感知`);
  perceptionStatusLabelElement.textContent = `${phaseLabel}  ·  ${compactCounts}`;
}

function clearSpeechTimers(): void {
  if (speechTimer !== undefined) {
    window.clearTimeout(speechTimer);
    speechTimer = undefined;
  }
  if (thinkingTimer !== undefined) {
    window.clearInterval(thinkingTimer);
    thinkingTimer = undefined;
  }
}

function hasPetRuntimeStatusBubble(): boolean {
  return speechBubbleElement.dataset.source === "pet-runtime";
}

function renderSpeechBubble(kind: string, title: string, detail = ""): void {
  speechBubbleElement.dataset.kind = kind;
  delete speechBubbleElement.dataset.source;
  speechBubbleElement.textContent = detail ? `${title}\n${compactMessage(detail, 42)}` : title;
  speechBubbleElement.classList.remove("speech-bubble--visible");
  // Restart the pop animation when two messages arrive close together.
  void speechBubbleElement.offsetWidth;
  speechBubbleElement.classList.add("speech-bubble--visible");
}

function showBotBubble(
  kind: "online" | "received" | "thinking" | "sent" | "error" | "interrupted",
  title: string,
  detail = "",
  duration = 5200,
): void {
  if (!showBotBubbles || (kind === "thinking" && !showThinkingBubbles)) {
    if (!hasPetRuntimeStatusBubble()) {
      clearSpeechTimers();
      speechBubbleElement.classList.remove("speech-bubble--visible");
    }
    return;
  }
  if (kind === "thinking") {
    startThinkingBubble();
    return;
  }
  clearSpeechTimers();
  renderSpeechBubble(kind, title, detail);
  speechTimer = window.setTimeout(() => {
    speechBubbleElement.classList.remove("speech-bubble--visible");
    speechTimer = undefined;
  }, duration);
}

function showPetRuntimeStatusBubble(
  kind: "online" | "error",
  title: string,
  detail = "",
  duration = 5200,
): void {
  clearSpeechTimers();
  renderSpeechBubble(kind, title, detail);
  speechBubbleElement.dataset.source = "pet-runtime";
  speechTimer = window.setTimeout(() => {
    if (hasPetRuntimeStatusBubble()) {
      speechBubbleElement.classList.remove("speech-bubble--visible");
      delete speechBubbleElement.dataset.source;
    }
    speechTimer = undefined;
  }, duration);
}

function startThinkingBubble(): void {
  clearSpeechTimers();
  thinkingIndex = 0;
  const update = (): void => {
    const messages = thinkingMessages();
    const [title, detail] = messages[thinkingIndex];
    renderSpeechBubble("thinking", title, detail);
    thinkingIndex = (thinkingIndex + 1) % messages.length;
  };
  update();
  thinkingTimer = window.setInterval(update, 3000);
}

function showNextAgentCompletion(): void {
  agentCompletionQueueTimer = undefined;
  const notice = agentCompletionQueue.shift();
  if (!notice || !petPerceptionSettings.enabled || !petPerceptionSettings.taskCompletionNotice) return;
  const { event, completion } = notice;

  const interrupted = completion.terminalState === "interrupted";
  const cancelled = completion.terminalReason === "cancelled";
  const timedOut = completion.terminalReason === "timeout";
  const failed = !interrupted && (event.type === "task.failed" || event.status === "failed");
  stateMachine.setState(interrupted ? "idle" : failed ? "angry" : completion.success ? "happy" : "angry");
  petAI.reset();
  const title = cancelled
    ? `${completion.displayName}任务已取消`
    : timedOut
      ? `${completion.displayName}任务超时`
    : interrupted
      ? `${completion.displayName}任务已中断`
      : event.title || `${completion.displayName}${failed ? "任务失败" : "任务完成"}`;
  const detail = [
    interrupted
      ? (event.message || completionDetailForDisplay(completion)).replace(/任务失败/g, "任务已中断")
      : event.message || completionDetailForDisplay(completion),
    completion.workspaceLabel ? `工作区：${completion.workspaceLabel}` : "",
    completion.startedAt && completion.completedAt ? `耗时：${elapsedCompletionLabel(completion.startedAt, completion.completedAt)}` : "",
  ].filter(Boolean).join(" · ");
  showBotBubble(
    interrupted ? "interrupted" : failed ? "error" : "sent",
    title,
    detail,
    6200,
  );
  if (agentCompletionQueue.length > 0) {
    agentCompletionQueueTimer = window.setTimeout(showNextAgentCompletion, 6200);
  }
}

function elapsedCompletionLabel(startedAt: string, completedAt: string): string {
  const started = Date.parse(startedAt);
  const completed = Date.parse(completedAt);
  if (!Number.isFinite(started) || !Number.isFinite(completed) || completed < started) return "未知";
  const elapsed = Math.floor((completed - started) / 1000);
  if (elapsed < 60) return `${elapsed}s`;
  const minutes = Math.floor(elapsed / 60);
  const seconds = elapsed % 60;
  return seconds ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

function enqueueAgentEvent(event: AgentEvent, completion: AgentTaskCompletion): void {
  if (!agentCompletionQueue.some((item) => item.event.id === event.id)) {
    agentCompletionQueue.push({ event, completion });
  }
  if (agentCompletionQueueTimer === undefined) showNextAgentCompletion();
}

const agentStatusTitles: Record<AgentStatus, string> = {
  starting: "后台 Agent 启动中",
  thinking: "小脑袋转呀转",
  tool: "正在调用工具",
  command: "正在执行命令",
  network: "正在检索资料",
  waiting: "暂时等待一下",
  "response-ready": "回复已经准备好",
  sending: "正在发送回复",
  completed: "处理完成啦",
  failed: "Agent 这次没完成",
};

function showAgentStatus(status: AgentStatus, detail: string): void {
  if (!showBotBubbles || !showThinkingBubbles) {
    if (!hasPetRuntimeStatusBubble()) {
      clearSpeechTimers();
      speechBubbleElement.classList.remove("speech-bubble--visible");
    }
    return;
  }

  clearSpeechTimers();
  renderSpeechBubble("thinking", agentStatusTitles[status], detail);
  if (status === "completed" || status === "failed") {
    speechTimer = window.setTimeout(() => {
      speechBubbleElement.classList.remove("speech-bubble--visible");
      speechTimer = undefined;
    }, 3000);
  }
}

function applyAgentVisualState(status: AgentStatus): void {
  if (status === "starting" || status === "thinking") {
    stateMachine.setState("shy");
  } else if (status === "tool" || status === "command") {
    stateMachine.setState("walk");
  } else if (status === "network" || status === "waiting") {
    stateMachine.setState("sleep");
  } else if (status === "failed") {
    stateMachine.setState("angry");
  } else {
    stateMachine.setState("happy");
  }
  petAI.reset();
}

let petStyleRequestId = 0;
let mainThemeTransitionSequence = 0;
let petStatusCenterCalibrated = false;
let petStatusCenterStyleId = "";
let runtimeStateInfo = new Map<string, { name: string; description: string; fallbackState: PetState }>(
  defaultPetStyleAssets.cycleStates.map((state) => [state.id, state]),
);

function applyMainTheme(theme: string): void {
  const root = document.documentElement;
  if (root.dataset.theme === theme) return;
  const sequence = ++mainThemeTransitionSequence;
  root.classList.add("is-theme-transitioning");
  root.dataset.theme = theme;
  window.setTimeout(() => {
    if (mainThemeTransitionSequence === sequence) root.classList.remove("is-theme-transitioning");
  }, 560);
}

let latestPetSettings: PetSettings | undefined;
let activeCharacterRuntimeConfig: CharacterRuntimeConfig | undefined;
let characterRuntimeSyncRequestId = 0;

async function syncCharacterRuntime(settings: PetSettings, forceReload = false): Promise<void> {
  const requestId = ++characterRuntimeSyncRequestId;
  const config = await resolveCharacterRuntimeConfig(settings);
  if (requestId !== characterRuntimeSyncRequestId) return;
  activeCharacterRuntimeConfig = config;
  const requested = shouldUseCharacterRuntime(settings.petVisualMode);
  if (forceReload && requested) {
    threePetScene?.reloadCharacterRuntime(config);
  } else if (requested) {
    threePetScene?.setCharacterRuntimeMode(true, config);
  } else {
    if (threePetScene?.setCharacterRuntimeMode(false, config)) petAI.reset();
  }
}

function applyBalanceQuotaSnapshot(snapshot: BalanceQuotaSnapshot): void {
  currentBalanceQuotaSnapshot = snapshot;
  renderBalanceQuotaDock();
}

function showBalanceQuotaUnavailable(): void {
  currentBalanceQuotaSnapshot = {
    state: "error",
    entries: [],
    fetchedAt: null,
    expiresAt: null,
    detail: "余额暂不可用",
  };
  renderBalanceQuotaDock();
}

const unsubscribeBalanceQuota = api.balanceQuota.subscribe((snapshot) => {
  applyBalanceQuotaSnapshot(snapshot);
});
const unsubscribeBalanceQuotaProviders = api.balanceQuota.subscribeProviders((snapshots) => {
  currentBalanceQuotaProviders = snapshots;
  renderBalanceQuotaDock();
});

const unsubscribeSettings = api.settings.subscribe((settings) => {
  latestPetSettings = settings;
  applyMainTheme(settings.theme);
  petName = settings.petName || DEFAULT_PET_NAME;
  updatePetIdentity();
  showBotBubbles = settings.showWeChatBubbles;
  showThinkingBubbles = settings.showThinkingBubbles;
  realtimeChatEnabled = settings.realtimeChatEnabled;
  petPerceptionSettings = settings.petPerception;
  if (!petPerceptionSettings.enabled || !petPerceptionSettings.taskCompletionNotice) {
    agentCompletionQueue = [];
    if (agentCompletionQueueTimer !== undefined) {
      window.clearTimeout(agentCompletionQueueTimer);
      agentCompletionQueueTimer = undefined;
    }
  }
  petReactionCoordinator?.setSettings(settings.petPerception);
  renderPetPerceptionStatus(currentPetPerceptionSnapshot);
  if (settings.showBalanceQuota) {
    renderBalanceQuotaDock();
    // Provider/Agent changes are refreshed by the main-process manager. The
    // renderer only starts the first query on the false -> true transition,
    // avoiding duplicate requests on unrelated settings broadcasts.
    if (!balanceQuotaEnabled) {
      balanceQuotaEnabled = true;
      void api.balanceQuota.refresh().then(applyBalanceQuotaSnapshot).catch(() => showBalanceQuotaUnavailable());
    }
  } else {
    balanceQuotaEnabled = false;
    currentBalanceQuotaSnapshot = null;
    renderBalanceQuotaDock();
  }
  void syncCharacterRuntime(settings);
  const requestId = ++petStyleRequestId;
  void api.petStyles.assets(settings.activePetStyleId).then((assets) => {
    if (requestId !== petStyleRequestId) return;
    if (petStatusCenterStyleId !== settings.activePetStyleId) {
      petStatusCenterStyleId = settings.activePetStyleId;
      petStatusCenterCalibrated = false;
    }
    const stateIds = assets.cycleStates.map((state) => state.id);
    const assetSignature = JSON.stringify(assets);
    const styleAssetsChanged = assetSignature !== appliedPetStyleAssetsSignature;
    const initialAssets = !petStyleRuntimeAssetsInitialized;
    const currentState = stateMachine.getState();
    const currentStateWillChange = stateIds.length > 0 && !stateIds.includes(currentState);
    runtimeStateInfo = new Map(assets.cycleStates.map((state) => [state.id, state]));
    appliedPetStyleAssetsSignature = assetSignature;
    threePetScene?.setPetStyleAssets(assets, settings.activePetStyleId !== "default-penguin");
    stateMachine.setCycleStates(stateIds);
    petAI.setActionPool(stateIds);
    renderState(stateMachine.getState());
    if (shouldResetAfterPetStyleAssetsApply({
      initialAssets,
      assetsChanged: styleAssetsChanged,
      currentStateWillChange,
      initialWarmupPending: petAI.isPendingInitialWarmup(),
    })) petAI.reset();
    petStyleRuntimeAssetsInitialized = true;
  }).catch((error) => console.warn("Unable to load selected pet style.", error));
  if ((!showBotBubbles && !hasPetRuntimeStatusBubble()) || (settings.showThinkingBubbles === false && speechBubbleElement.dataset.kind === "thinking")) {
    clearSpeechTimers();
    speechBubbleElement.classList.remove("speech-bubble--visible");
  }
});

spriteElement.style.backgroundImage = `url("${spriteSheetUrl}")`;

const TASK_TRAY_IDLE_DELAY_MS = 1800;
const TASK_TRAY_HOVER_GRACE_MS = 96;
let petHovered = false;
let taskTrayHovered = false;
let taskTrayFocused = false;
let petMousePassthrough: boolean | undefined;
let taskTrayPointerInteraction = false;
let taskTrayIdleTimer: number | undefined;
let taskTrayHoverReleaseTimer: number | undefined;

function clearTaskTrayIdleTimer(): void {
  if (taskTrayIdleTimer === undefined) return;
  window.clearTimeout(taskTrayIdleTimer);
  taskTrayIdleTimer = undefined;
}

function clearTaskTrayHoverReleaseTimer(): void {
  if (taskTrayHoverReleaseTimer === undefined) return;
  window.clearTimeout(taskTrayHoverReleaseTimer);
  taskTrayHoverReleaseTimer = undefined;
}

function hasTaskTrayHoverTarget(): boolean {
  return petHovered || taskTrayHovered || taskTrayFocused;
}

function updatePetMousePassthrough(): void {
  const ignore = !petHovered && !taskTrayHovered;
  if (ignore === petMousePassthrough) return;
  petMousePassthrough = ignore;
  api.setMousePassthrough(ignore);
}

function scheduleTaskTrayHoverRelease(): void {
  clearTaskTrayHoverReleaseTimer();
  if (hasTaskTrayHoverTarget()) return;
  taskTrayHoverReleaseTimer = window.setTimeout(() => {
    taskTrayHoverReleaseTimer = undefined;
    if (hasTaskTrayHoverTarget()) return;
    collapseTaskTrayToggle();
  }, TASK_TRAY_HOVER_GRACE_MS);
}

function revealTaskTrayToggle(): void {
  clearTaskTrayHoverReleaseTimer();
  clearTaskTrayIdleTimer();
  taskTrayToggleElement.classList.remove("task-tray-toggle--idle");
}

function collapseTaskTrayToggle(): void {
  clearTaskTrayIdleTimer();
  taskTrayToggleElement.classList.add("task-tray-toggle--idle");
}

function scheduleTaskTrayIdle(): void {
  clearTaskTrayIdleTimer();
  if (petHovered || taskTrayHovered || taskTrayFocused) {
    revealTaskTrayToggle();
    return;
  }
  taskTrayToggleElement.classList.remove("task-tray-toggle--idle");
  taskTrayIdleTimer = window.setTimeout(() => {
    taskTrayIdleTimer = undefined;
    if (!petHovered && !taskTrayHovered && !taskTrayFocused && taskTrayElement.hidden) {
      taskTrayToggleElement.classList.add("task-tray-toggle--idle");
    }
  }, TASK_TRAY_IDLE_DELAY_MS);
}

function setPetHoverState(hovered: boolean): void {
  if (hovered === petHovered) return;
  petHovered = hovered;
  updatePetMousePassthrough();
  if (hovered) {
    revealTaskTrayToggle();
  } else {
    scheduleTaskTrayHoverRelease();
  }
}

function setTaskTrayHoverState(hovered: boolean): void {
  if (hovered === taskTrayHovered) return;
  taskTrayHovered = hovered;
  updatePetMousePassthrough();
  if (hovered) {
    revealTaskTrayToggle();
  } else {
    scheduleTaskTrayHoverRelease();
  }
}

let pendingWindowDragMoveFrame: number | null = null;
const requestWindowDragMove = (): void => {
  if (pendingWindowDragMoveFrame !== null) return;
  pendingWindowDragMoveFrame = window.requestAnimationFrame(() => {
    pendingWindowDragMoveFrame = null;
    api.moveWindow();
  });
};
const finishWindowDrag = (): void => {
  if (pendingWindowDragMoveFrame !== null) {
    window.cancelAnimationFrame(pendingWindowDragMoveFrame);
    pendingWindowDragMoveFrame = null;
  }
  // Flush the latest cursor position before ending the native drag session.
  api.moveWindow();
  api.endWindowDrag();
};

threePetScene = new ThreePetScene(canvasElement, {
  petStyleAssets: defaultPetStyleAssets,
  petStyleIsCustom: false,
  protectedPlayback: api.petStyles,
  characterRuntime: characterRuntimeDebugOverride ? bundledRealtimeCharacterConfig : undefined,
  onTap: () => {
    petReactionCoordinator?.markManualOverride();
    stateMachine.cycle();
    petAI.reset();
  },
  onMoveWindowStart: () => api.beginWindowDrag(),
  onMoveWindow: requestWindowDragMove,
  onMoveWindowEnd: finishWindowDrag,
  onWindowShapeChange: (rects) => api.setWindowShape(rects),
  onPetVisualBoundsChange: (bounds) => {
    if (!petStatusCenterCalibrated) {
      // Keep the Dock attached to the visible Alpha silhouette instead of
      // leaving it at the bottom of the transparent 340px window.
      app.style.setProperty("--pet-dock-top", `${Math.ceil(bounds.top + bounds.height + 8)}px`);
    }
    if (petStatusCenterCalibrated) return;
    petVisualElement.style.setProperty("--pet-status-center-x", `${bounds.left + bounds.width / 2}px`);
    petVisualElement.style.setProperty("--pet-status-center-y", `${bounds.top + bounds.height / 2}px`);
    petStatusCenterCalibrated = true;
  },
  onContextMenu: () => api.showContextMenu(),
  onHoverChange: (hovered) => {
    setPetHoverState(hovered);
  },
  onVideoWarning: (message) => showPetRuntimeStatusBubble("error", "宠物视频播放异常", message, 7000),
  onCharacterRuntimeStatus: (status) => {
    const assetId = activeCharacterRuntimeConfig?.assetId ?? latestPetSettings?.character3d?.assetId ?? "";
    const reportedStatus: Character3DStatus = status.status
      ?? (status.phase === "ready" ? "loaded" : status.phase === "loading" ? "loading" : "load-error");
    api.character3d.reportRuntimeStatus({
      assetId,
      status: reportedStatus,
      detail: status.phase === "ready"
        ? "3D 角色已加载。"
        : status.message,
    });
    if (status.phase === "loading" || status.phase === "ready" || status.phase === "fallback") petAI.reset();
    if (status.phase === "ready" && status.summary) {
      console.info("Realtime character runtime ready.", status.summary);
      showPetRuntimeStatusBubble("online", "实时 3D 已启用", status.summary.name, 4200);
    }
    if (status.phase === "fallback" && status.message) {
      console.warn(`[CharacterRuntime] ${status.message}`);
      showPetRuntimeStatusBubble("error", "实时 3D 加载失败", status.message, 7000);
    }
  },
});

const unsubscribeCharacterRuntimeReload = api.character3d.onReload(() => {
  const settings = latestPetSettings;
  if (settings) {
    void syncCharacterRuntime(settings, true);
    return;
  }
  void api.settings.get().then((next) => {
    latestPetSettings = next;
    void syncCharacterRuntime(next, true);
  }).catch((error) => console.warn("Unable to read settings before reloading the realtime character.", error));
});

const unsubscribeCharacterRuntimePreview = api.character3d.onPreview((preview) => {
  if (!activeCharacterRuntimeConfig || activeCharacterRuntimeConfig.assetId !== preview.assetId) return;
  activeCharacterRuntimeConfig = {
    ...activeCharacterRuntimeConfig,
    scale: preview.scale,
    offsetX: preview.offsetX,
    offsetY: preview.offsetY,
    rotationY: preview.rotationY,
    quality: preview.quality,
  };
  threePetScene?.updateCharacterRuntimeConfig(activeCharacterRuntimeConfig);
});

if (latestPetSettings) {
  void syncCharacterRuntime(latestPetSettings);
} else {
  void api.settings.get().then((settings) => {
    latestPetSettings = settings;
    void syncCharacterRuntime(settings);
  }).catch((error) => console.warn("Unable to read settings for the realtime character.", error));
}

if (threePetScene?.available) {
  spriteElement.hidden = true;
  spriteTransitionElement.hidden = true;
  petStageElement.classList.add("pet-stage--3d");
}

function startSpriteTransition(): void {
  if (!spriteElement.style.backgroundPosition) return;
  if (spriteTransitionFrameId !== undefined) {
    window.cancelAnimationFrame(spriteTransitionFrameId);
  }

  spriteTransitionElement.hidden = false;
  spriteTransitionElement.style.backgroundImage = spriteElement.style.backgroundImage;
  spriteTransitionElement.style.backgroundPosition = spriteElement.style.backgroundPosition;
  spriteTransitionElement.style.opacity = "1";
  spriteTransitionElement.style.transform = "translateX(-50%) scale(2.19)";
  spriteElement.style.opacity = "0";
  spriteElement.style.transform = "translateX(-50%) scale(2.07)";
  spriteTransitionFrameId = window.requestAnimationFrame(() => {
    spriteTransitionElement.style.opacity = "0";
    spriteTransitionElement.style.transform = "translateX(-50%) scale(2.15)";
    spriteElement.style.opacity = "1";
    spriteElement.style.transform = "translateX(-50%) scale(2.15)";
    spriteTransitionFrameId = undefined;
  });
}

let renderedState: string | undefined;

function renderState(state: string): void {
  const runtimeState = runtimeStateInfo.get(state);
  const fallbackState = runtimeState?.fallbackState ?? (state in animations ? state as PetState : "idle");
  const definition = animations[fallbackState];
  const stateChanged = renderedState !== undefined && renderedState !== state;
  if (!speechBubbleElement.classList.contains("speech-bubble--visible")) {
    speechBubbleElement.textContent = runtimeState?.description ?? descriptions[fallbackState];
  }
  stateLabelElement.textContent = `· ${runtimeState?.name ?? labels[fallbackState] ?? "自定义状态"}`;
  petStageElement.dataset.state = state;
  threePetScene?.setState(state);

  if (!threePetScene?.available) {
    if (stateChanged) startSpriteTransition();
    animationManager.play(fallbackState, (frame) => {
      const x = 143 + frame * 80;
      const y = definition.row === 0 ? 0 : [80, 158, 236, 315, 395, 478][definition.row - 1];
      spriteElement.style.backgroundPosition = `-${x}px -${y}px`;
    });
  }
  renderedState = state;
}


stateMachine.subscribe(({ to }) => renderState(to));

petStageElement.addEventListener("click", (event) => {
  if (threePetScene?.available && event.target !== petStageElement) return;
  petReactionCoordinator?.markManualOverride();
  stateMachine.cycle();
  petAI.reset();
});

taskTrayToggleElement.addEventListener("click", (event) => {
  event.stopPropagation();
  const nextOpen = !taskTrayMotion.isOpen();
  setTaskTrayOpen(nextOpen);
  if (!nextOpen) scheduleTaskTrayIdle();
  else revealTaskTrayToggle();
});

taskTrayCloseElement.addEventListener("click", (event) => {
  event.stopPropagation();
  setTaskTrayOpen(false);
  scheduleTaskTrayIdle();
});

function isDockInteractiveTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(".task-tray-toggle, .task-tray"));
}

function updateFallbackPetHover(point: { x: number; y: number } | null): void {
  const bounds = spriteElement.getBoundingClientRect();
  setPetHoverState(point !== null && point.x >= bounds.left && point.x < bounds.right
    && point.y >= bounds.top && point.y < bounds.bottom);
}

document.addEventListener("pointermove", (event) => {
  setTaskTrayHoverState(isDockInteractiveTarget(event.target));
  if (!threePetScene?.available) {
    updateFallbackPetHover({ x: event.clientX, y: event.clientY });
  }
});
const unsubscribePetPointerPosition = api.onPetPointerPosition((point) => {
  const target = point && document.elementFromPoint(point.x, point.y);
  setTaskTrayHoverState(isDockInteractiveTarget(target));
  if (threePetScene?.available) {
    threePetScene.updatePassivePointer(target === canvasElement ? point : null);
  } else {
    updateFallbackPetHover(point);
  }
});
window.addEventListener("pagehide", unsubscribePetPointerPosition, { once: true });
petStageElement.addEventListener("pointerleave", () => {
  if (!threePetScene?.available) setPetHoverState(false);
});

taskTrayToggleElement.addEventListener("pointerenter", () => setTaskTrayHoverState(true));
taskTrayToggleElement.addEventListener("pointerleave", () => setTaskTrayHoverState(false));
taskTrayToggleElement.addEventListener("pointerdown", () => {
  // Pointer activation must not leave a stale DOM focus flag that prevents
  // the Dock from shrinking when the mouse leaves the control.
  taskTrayPointerInteraction = true;
  taskTrayFocused = false;
});
taskTrayToggleElement.addEventListener("pointerup", () => {
  taskTrayPointerInteraction = false;
});
taskTrayToggleElement.addEventListener("pointercancel", () => {
  taskTrayPointerInteraction = false;
});
taskTrayElement.addEventListener("pointerenter", () => setTaskTrayHoverState(true));
taskTrayElement.addEventListener("pointerleave", () => setTaskTrayHoverState(false));
taskTrayToggleElement.addEventListener("focus", () => {
  taskTrayFocused = !taskTrayPointerInteraction;
  revealTaskTrayToggle();
});
taskTrayToggleElement.addEventListener("blur", () => {
  taskTrayFocused = false;
  scheduleTaskTrayIdle();
});

document.addEventListener("pointerdown", (event) => {
  if (!taskTrayMotion.isOpen()) return;
  const target = event.target;
  if (target instanceof Node && !taskTrayElement.contains(target) && !taskTrayToggleElement.contains(target)) {
    setTaskTrayOpen(false);
    scheduleTaskTrayIdle();
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || !taskTrayMotion.isOpen()) return;
  setTaskTrayOpen(false, true);
});

app.querySelectorAll<HTMLButtonElement>("[data-state]").forEach((button) => {
  button.addEventListener("click", () => {
    const nextState = button.dataset.state as PetState | undefined;
    if (nextState) {
      petReactionCoordinator?.markManualOverride();
      stateMachine.setState(nextState);
      petAI.reset();
    }
  });
});

petReactionCoordinator = new PetReactionCoordinator({
  setState: (state) => {
    if (!stateMachine.setState(state)) renderState(state);
  },
  resetPet: () => petAI.reset(),
  showBubble: (kind, title, detail, duration) => showBotBubble(kind, title, detail, duration),
  resolveState: (phase) => {
    const preferredState = phase === "error"
      ? "angry"
      : phase === "success" || phase === "received"
        ? "happy"
        : phase === "working"
          ? "walk"
          : phase === "starting"
            ? "shy"
            : phase === "waiting" || phase === "offline"
              ? "sleep"
              : "idle";
    const customState = runtimeStateInfo.get(preferredState);
    return customState?.fallbackState ?? preferredState;
  },
});
petReactionCoordinator.setSettings(petPerceptionSettings);

let currentWeChatStatus: WeChatStatus = {
  state: "disconnected",
  connected: false,
  detail: "正在检查微信连接…",
  lastError: "",
  retryCount: 0,
  nextRetryAt: null,
};

function renderWeChatStatus(status: WeChatStatus): void {
  currentWeChatStatus = status;
  wechatStatusElement.dataset.status = status.state;
  const detail = status.detail.trim();
  if (status.connected && detail.includes("会话上下文已失效")) {
    const refreshDetail = detail.replace(/^已连接/, "").replace(/^[，,]/, "").trim();
    wechatStatusElement.textContent = ["微信已连接", refreshDetail || "主动通知会自动重试"].join(String.fromCharCode(10));
    return;
  }
  wechatStatusElement.textContent = status.connected && detail.startsWith("已连接")
    ? `微信${detail}`
    : `${status.connected ? "微信已连接" : "微信"} · ${detail}`;
}

const platformNames: Record<BotPlatform, string> = {
  wechat: "微信",
  qq: "QQ",
  feishu: "飞书",
  dingtalk: "钉钉",
};

const unsubscribePetPerception = api.petPerception.subscribe((event: PetPerceptionEvent) => {
  petReactionCoordinator?.handleEvent(event);
});

const unsubscribePetPerceptionSnapshot = api.petPerception.subscribeSnapshot((snapshot) => {
  currentPetPerceptionSnapshot = snapshot;
  renderPetPerceptionStatus(snapshot);
});

const unsubscribePetWindowEdge = api.onWindowEdge(({ left, right, top }) => {
  perceptionStatusLightElement.dataset.edge = left ? "left" : right ? "right" : "none";
  perceptionStatusLightElement.dataset.topEdge = top ? "top" : "none";
});

const unsubscribeAgentTasks = api.agentTasks.subscribe((snapshot) => {
  taskTrayTaskSnapshotReady = true;
  currentAgentTaskSnapshot = snapshot;
  renderPetPerceptionStatus(currentPetPerceptionSnapshot);
  renderTaskTray(snapshot);
});

const unsubscribeAgentEvents = api.agentEvents.subscribe((event) => {
  if (event.type !== "task.completed" && event.type !== "task.failed") return;
  const rawCompletion = event.metadata?.completion;
  if (!rawCompletion || typeof rawCompletion !== "object") return;
  const completion = rawCompletion as AgentTaskCompletion;
  if (resolveAgentTaskScope(completion) !== "root") return;
  enqueueAgentEvent(event, completion);
});

const unsubscribeAgentEndpoints = api.agentEndpoints.subscribe((snapshot) => {
  taskTrayEndpointSnapshotReady = true;
  currentAgentEndpointSnapshot = snapshot;
  renderTaskTray(currentAgentTaskSnapshot, snapshot);
});

const unsubscribeChannels = api.channels.subscribe((event: BotChannelEvent) => {
  const platform = event.type === "status" ? event.status.platform : event.type === "message"
    ? event.message.platform
    : event.platform;
  // WeChat's normal inbound/reply stream is rendered by api.wechat below.
  // Task notifications have an explicit event type and are rendered only in
  // the robot information bar, never as conversational reply bubbles.
  if (event.type === "status") return;
  if (event.type === "task-notification") {
    wechatFeedMetaElement.textContent = event.delivered ? `${platformNames[platform]}任务通知已发送` : `${platformNames[platform]}任务通知未送达`;
    wechatFeedBodyElement.textContent = event.text;
    return;
  }
  if (platform === "wechat") return;
  const platformName = platformNames[platform];

  if (event.type === "message") {
    const sender = event.message.senderName || event.message.senderId;
    wechatFeedMetaElement.textContent = `收到${platformName}消息 · ${sender}`;
    wechatFeedBodyElement.textContent = event.message.text;
    if (petPerceptionSettings.enabled || (realtimeChatEnabled && platform === "qq")) return;
    const action = event.message.action ?? "happy";
    if (!stateMachine.setState(action)) renderState(action);
    petAI.reset();
    showBotBubble("received", `叮咚！收到${platformName}消息啦～`, event.message.text);
    return;
  }

  if (event.type === "agent-status") {
    wechatFeedMetaElement.textContent = `${platformName} Agent · ${agentStatusTitles[event.status]}`;
    wechatFeedBodyElement.textContent = event.detail;
    if (petPerceptionSettings.enabled) return;
    applyAgentVisualState(event.status);
    showAgentStatus(event.status, event.detail);
    return;
  }

  if (event.type === "reply") {
    const isAcknowledgement = event.eventType === "ack";
    const isStatusReply = event.eventType === "status";
    wechatFeedMetaElement.textContent = event.delivered
      ? isAcknowledgement ? `${platformName}已收到消息` : isStatusReply ? `${platformName}任务状态已发送` : `${platformName}回复已发送`
      : isAcknowledgement ? `${platformName}即时回执未送达` : isStatusReply ? `${platformName}任务状态未送达` : `${platformName}回复未送达`;
    wechatFeedBodyElement.textContent = event.text;
    if (isStatusReply) return;
    if (petPerceptionSettings.enabled) return;
    stateMachine.setState(event.delivered ? "happy" : "angry");
    petAI.reset();
    showBotBubble(
      event.delivered ? "sent" : "error",
      event.delivered
        ? isAcknowledgement ? `${platformName}已收到，正在处理啦～` : `${platformName}回复送达啦～`
        : isAcknowledgement ? `${platformName}即时回执没有送达` : `${platformName}回复没有送达`,
      event.text,
    );
    return;
  }

  wechatFeedMetaElement.textContent = `${platformName}机器人异常`;
  wechatFeedBodyElement.textContent = event.message;
  if (petPerceptionSettings.enabled) return;
  stateMachine.setState("angry");
  petAI.reset();
  showBotBubble("error", `${platformName}连接出了点问题`, event.message, 6500);
});

const unsubscribeWeChat = api.wechat.subscribe((event: WeChatEvent) => {
  if (event.type === "connection") {
    renderWeChatStatus(event);
    if (petPerceptionSettings.enabled) return;
    if (event.state === "connected") {
      stateMachine.setState("happy");
      petAI.reset();
      showBotBubble("online", "微信机器人上线啦～", "可以陪你聊天了");
    }
    return;
  }

  if (event.type === "thinking") {
    wechatFeedMetaElement.textContent = "微信机器人正在回复";
    wechatFeedBodyElement.dataset.hasRuntimeMessage = "true";
    wechatFeedBodyElement.textContent = `${petName}陪你等一下，后台 Agent 正在思考……`;
    if (petPerceptionSettings.enabled) return;
    stateMachine.setState("shy");
    petAI.reset();
    showBotBubble("thinking", "让我想一想呀～", `${petName}正在帮你回复`);
    return;
  }

  if (event.type === "agent-status") {
    wechatFeedMetaElement.textContent = `后台 Agent · ${agentStatusTitles[event.status]}`;
    wechatFeedBodyElement.textContent = event.detail;
    if (petPerceptionSettings.enabled) return;
    applyAgentVisualState(event.status);
    showAgentStatus(event.status, event.detail);
    return;
  }

  if (event.type === "message") {
    wechatFeedMetaElement.textContent = `收到微信消息 · ${event.from}`;
    wechatFeedBodyElement.textContent = event.text;
    if (petPerceptionSettings.enabled || realtimeChatEnabled) return;
    if (!stateMachine.setState(event.action)) renderState(event.action);
    petAI.reset();
    showBotBubble("received", "叮咚！收到消息啦～", event.text);
    return;
  }

  if (event.type === "blocked") {
    wechatFeedMetaElement.textContent = "微信白名单已拦截";
    wechatFeedBodyElement.textContent = `用户 ${event.from} 不在允许列表中`;
    showBotBubble("error", "这位用户暂未开放", "可在设置中心调整微信白名单");
    return;
  }

  if (event.type === "qr-login") return;

  if (event.type === "task-notification") {
    wechatFeedMetaElement.textContent = event.delivered ? "微信任务通知已发送" : "微信任务通知未送达";
    wechatFeedBodyElement.textContent = event.text;
    return;
  }

  if (event.type === "reply") {
    wechatFeedMetaElement.textContent = `机器人回复 · ${event.to}`;
    wechatFeedBodyElement.textContent = event.text;
    if (petPerceptionSettings.enabled) return;
    stateMachine.setState("happy");
    petAI.reset();
    showBotBubble("sent", "回复送达啦～", event.text);
    return;
  }

  const errorCategory = event.category ?? (
    /^回复失败（/.test(event.message)
      ? "agent"
      : /^(?:发送失败|即时回执发送失败)/.test(event.message)
        ? "delivery"
        : "connection"
  );
  const errorTitle = errorCategory === "agent"
    ? "Agent 执行失败"
    : errorCategory === "target"
      ? "等待机器人对话"
    : errorCategory === "delivery"
      ? "微信消息发送失败"
      : "微信连接异常";
  const errorBubbleTitle = errorCategory === "agent"
    ? "Agent 这次没有完成回复"
    : errorCategory === "target"
      ? "请先和机器人说句话哦"
    : errorCategory === "delivery"
      ? "微信消息没有送达"
      : "呜呜，微信连接打了个喷嚏…";
  wechatFeedMetaElement.textContent = errorTitle;
  wechatFeedBodyElement.textContent = event.message;
  if (petPerceptionSettings.enabled) return;
  stateMachine.setState("angry");
  petAI.reset();
  showBotBubble("error", errorBubbleTitle, event.message, 6500);
});

void api.wechat.getStatus().then(renderWeChatStatus);
app.querySelector<HTMLButtonElement>(".close-button")?.addEventListener("click", () => {
  void api.hide();
});

void api.version().then((version) => {
  const caption = app.querySelector<HTMLElement>(".pet-caption");
  if (caption) caption.title = `Electron ${version}`;
});

renderState(stateMachine.getState());
petAI.start();
}
