import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import type { PetState } from "../../pet/PetStateMachine";
import { resolvePetStyleFallbackState, resolvePetStyleVideoUrl } from "../../pet/petStyleRuntime";
import { PetActionDurationWaiters } from "../../pet/PetActionDurationWaiters";
import type { Character3DQuality, Character3DStatus, PetStyleAssetUrls } from "../../settings/types";
import type { PenguinPetApi, WindowShapeRect } from "../types";
import type { ProtectedPetPlaybackInfo } from "../../settings/types";
import { CharacterRuntime } from "./CharacterRuntime";
import { characterRuntimeSignature, DEFAULT_CHARACTER_ASSET_PATH, LEGACY_CHARACTER_RUNTIME_SIGNATURE } from "./characterTypes";
import type { CharacterLoadSummary, CharacterRuntimeConfig } from "./characterTypes";

export interface PetVisualBounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface CharacterRuntimeStatus {
  phase: "loading" | "ready" | "fallback";
  status?: Character3DStatus;
  summary?: CharacterLoadSummary;
  message?: string;
}

export interface ThreePetSceneOptions {
  petStyleAssets?: PetStyleAssetUrls;
  petStyleIsCustom?: boolean;
  protectedPlayback?: Pick<PenguinPetApi["petStyles"], "protectedStart" | "protectedFrame" | "protectedStop">;
  characterRuntime?: CharacterRuntimeConfig;
  onTap?: () => void;
  onMoveWindowStart?: () => void;
  onMoveWindow?: () => void;
  onMoveWindowEnd?: () => void;
  onWindowShapeChange?: (rects: WindowShapeRect[]) => void;
  onPetVisualBoundsChange?: (bounds: PetVisualBounds) => void;
  onContextMenu?: () => void;
  onHoverChange?: (hovered: boolean) => void;
  onVideoWarning?: (message: string) => void;
  onCharacterRuntimeStatus?: (status: CharacterRuntimeStatus) => void;
}

interface SpriteFrame {
  row: number;
  y: number;
  duration: number;
}

const ALPHA_VIDEO_FILES: Record<PetState, string> = {
  idle: "IDLE.webm",
  walk: "WALK.webm",
  happy: "HAPPY.webm",
  shy: "SHY.webm",
  sleep: "SLEEP.webm",
  eat: "EAT.webm",
  angry: "ANGRY.webm",
};

const DEFAULT_PET_STYLE_ASSETS: PetStyleAssetUrls = {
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
    { id: "idle", name: "待机", description: "安静陪伴", fallbackState: "idle" },
    { id: "walk", name: "行走", description: "准备出发", fallbackState: "walk" },
    { id: "happy", name: "开心", description: "开心互动", fallbackState: "happy" },
    { id: "shy", name: "害羞", description: "害羞回应", fallbackState: "shy" },
    { id: "sleep", name: "睡觉", description: "安静休息", fallbackState: "sleep" },
    { id: "eat", name: "吃东西", description: "享受美食", fallbackState: "eat" },
    { id: "angry", name: "生气", description: "情绪表达", fallbackState: "angry" },
  ],
};

const SHAPE_MASK_SIZE = 192;
const SHAPE_ALPHA_THRESHOLD = 8;
const SHAPE_UPDATE_INTERVAL_MS = 400;
const RENDER_INTERVAL_MS = 1000 / 30;
const MAX_STABLE_SHAPE_RECTS = 1536;
const MIN_STABLE_SHAPE_COVERAGE = 0.08;
const VIDEO_PLANE_HEIGHT = 1.377;
const VIDEO_PLANE_ASPECT = 1.62 / VIDEO_PLANE_HEIGHT;
const MAX_WIDE_VIDEO_ASPECT = 1.85;
const MAX_EXPANDED_HEIGHT = 1.45;
const EXPANDED_VIDEO_REFERENCE_SIZE = 512;
const VIDEO_CANVAS_SIZE = 360;
const VIDEO_ALPHA_PROBE_GRACE_MS = 200;
const STATE_TRANSITION_DURATION_MS = 520;

export interface VideoFrameLayout {
  planeAspect: number;
  planeHeight: number;
  drawX: number;
  drawY: number;
  drawWidth: number;
  drawHeight: number;
}

/**
 * Map a video into the existing square alpha canvas without cropping or
 * distorting its content. Wide styles use a bounded wide plane; precompressing
 * the texture rectangle by that plane ratio is undone by the mesh scale.
 */
export function resolveVideoFrameLayout(
  sourceWidth: number,
  sourceHeight: number,
  videoLayout?: PetStyleAssetUrls["videoLayout"],
): VideoFrameLayout {
  const width = Number.isFinite(sourceWidth) && sourceWidth > 0 ? sourceWidth : 720;
  const height = Number.isFinite(sourceHeight) && sourceHeight > 0 ? sourceHeight : 720;
  if (videoLayout === "expanded") {
    const widthRatio = width / EXPANDED_VIDEO_REFERENCE_SIZE;
    const heightRatio = height / EXPANDED_VIDEO_REFERENCE_SIZE;
    const fit = Math.min(1, MAX_WIDE_VIDEO_ASPECT / widthRatio, MAX_EXPANDED_HEIGHT / heightRatio);
    const planeAspect = Math.max(1, widthRatio * fit);
    const planeHeight = Math.max(1, heightRatio * fit);
    const drawWidth = Math.max(1, Math.round(VIDEO_CANVAS_SIZE * widthRatio * fit / planeAspect));
    const drawHeight = Math.max(1, Math.round(VIDEO_CANVAS_SIZE * heightRatio * fit / planeHeight));
    return {
      planeAspect,
      planeHeight,
      drawX: Math.round((VIDEO_CANVAS_SIZE - drawWidth) / 2),
      drawY: VIDEO_CANVAS_SIZE - drawHeight,
      drawWidth,
      drawHeight,
    };
  }

  const sourceAspect = width / height;
  if (videoLayout === "wide") {
    const planeAspect = Math.min(MAX_WIDE_VIDEO_ASPECT, Math.max(1, sourceAspect));
    if (sourceAspect <= planeAspect) {
      const drawWidth = Math.max(1, Math.round(VIDEO_CANVAS_SIZE * sourceAspect / planeAspect));
      return {
        planeAspect,
        planeHeight: 1,
        drawX: Math.round((VIDEO_CANVAS_SIZE - drawWidth) / 2),
        drawY: 0,
        drawWidth,
        drawHeight: VIDEO_CANVAS_SIZE,
      };
    }
    const drawHeight = Math.max(1, Math.round(VIDEO_CANVAS_SIZE * planeAspect / sourceAspect));
    return {
      planeAspect,
      planeHeight: 1,
      drawX: 0,
      drawY: Math.round((VIDEO_CANVAS_SIZE - drawHeight) / 2),
      drawWidth: VIDEO_CANVAS_SIZE,
      drawHeight,
    };
  }

  const fitScale = Math.min(VIDEO_CANVAS_SIZE / width, VIDEO_CANVAS_SIZE / height);
  const drawWidth = Math.max(1, Math.round(width * fitScale));
  const drawHeight = Math.max(1, Math.round(height * fitScale));
  return {
    planeAspect: 1,
    planeHeight: 1,
    drawX: Math.round((VIDEO_CANVAS_SIZE - drawWidth) / 2),
    drawY: Math.round((VIDEO_CANVAS_SIZE - drawHeight) / 2),
    drawWidth,
    drawHeight,
  };
}

function videoPlaneScaleX(planeAspect: number): number {
  return planeAspect / VIDEO_PLANE_ASPECT;
}

function isManagedPetStyleVideoUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "penguin-pet:" && url.hostname !== "default-penguin";
  } catch {
    return false;
  }
}

/**
 * 2.5D scene built from the original penguin sprite sheet.
 *
 * The artwork remains the source of truth for the penguin's appearance and
 * actions. Three.js adds depth, lighting, shadow, floating and rotation around
 * the sprite card, so the character stays recognizable instead of becoming a
 * different procedural model.
 */
export class ThreePetScene {
  public readonly available: boolean;

  private readonly canvas: HTMLCanvasElement;
  private readonly onTap?: () => void;
  private readonly onMoveWindowStart?: () => void;
  private readonly onMoveWindow?: () => void;
  private readonly onMoveWindowEnd?: () => void;
  private readonly onWindowShapeChange?: (rects: WindowShapeRect[]) => void;
  private readonly onPetVisualBoundsChange?: (bounds: PetVisualBounds) => void;
  private readonly onContextMenu?: () => void;
  private readonly onHoverChange?: (hovered: boolean) => void;
  private readonly onVideoWarning?: (message: string) => void;
  private readonly onCharacterRuntimeStatus?: (status: CharacterRuntimeStatus) => void;
  private characterRuntime: CharacterRuntime | undefined;
  private renderer: THREE.WebGLRenderer | undefined;
  private scene: THREE.Scene | undefined;
  private camera: THREE.PerspectiveCamera | undefined;
  private keyLight: THREE.DirectionalLight | undefined;
  private characterEnvironment: THREE.Texture | undefined;
  private petRoot: THREE.Group | undefined;
  private spriteCard: THREE.Group | undefined;
  private spriteTexture: THREE.Texture | undefined;
  private spriteMaterial: THREE.MeshStandardMaterial | undefined;
  private videoElement: HTMLVideoElement | undefined;
  private readonly protectedPlayback: ThreePetSceneOptions["protectedPlayback"];
  private protectedInfo?: ProtectedPetPlaybackInfo;
  private protectedFrameCanvas?: HTMLCanvasElement;
  private protectedFramePending = false;
  private protectedFrameAt = 0;
  private protectedFailed = false;
  private videoRequestId = 0;
  private videoLayoutForRequest: PetStyleAssetUrls["videoLayout"];
  private requestedVideoState = "idle";
  private readonly failedVideoUrls = new Set<string>();
  private readonly pendingDurationWaiters = new PetActionDurationWaiters({
    set: (callback, delayMs) => window.setTimeout(callback, delayMs),
    clear: (handle) => window.clearTimeout(handle as number),
  });
  private videoCanvas: HTMLCanvasElement | undefined;
  private videoContext: CanvasRenderingContext2D | undefined;
  private videoTexture: THREE.CanvasTexture | undefined;
  private spriteMesh: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshStandardMaterial> | undefined;
  private transitionMesh: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshStandardMaterial> | undefined;
  private spriteHeightScale = 1;
  private spriteHeightOffset = 0;
  private outgoingHeightScale = 1;
  private outgoingHeightOffset = 0;
  private transitionMaterial: THREE.MeshStandardMaterial | undefined;
  private transitionCanvas: HTMLCanvasElement | undefined;
  private transitionContext: CanvasRenderingContext2D | undefined;
  private transitionTexture: THREE.CanvasTexture | undefined;
  private spriteMaskImage: CanvasImageSource | undefined;
  private spriteMaskCanvas: HTMLCanvasElement | undefined;
  private spriteMaskContext: CanvasRenderingContext2D | undefined;
  private usingVideo = false;
  private videoHasAlpha = false;
  private videoAlphaCheckPending = false;
  private videoAlphaProbeDeadline?: number;
  private videoAlphaProbeTime?: number;
  private styleAssets: PetStyleAssetUrls;
  private styleAssetSignature = "";
  private styleIsCustom = false;
  private lastVideoTime = -1;
  private transitionActive = false;
  private transitionAwaitingVideoFrame = false;
  private transitionElapsed = 0;
  private readonly raycaster = new THREE.Raycaster();
  private readonly pointer = new THREE.Vector2();
  private readonly clock = new THREE.Clock();
  private frameId: number | undefined;
  private lastRenderTime = 0;
  private elapsed = 0;
  private frameElapsed = 0;
  private frameIndex = 0;
  private state: string = "idle";
  private targetYaw = 0;
  private currentYaw = 0;
  private currentPetOffsetY = 0;
  private currentPetTilt = 0;
  private currentCardRotationZ = 0;
  private currentCardRotationX = 0;
  private characterRuntimeActive = false;
  private characterRuntimeConfig: CharacterRuntimeConfig | undefined;
  private characterRuntimeRequestSignature = LEGACY_CHARACTER_RUNTIME_SIGNATURE;
  private characterRuntimeRequestId = 0;
  private characterQuality: Character3DQuality = "balanced";
  private renderIntervalMs = RENDER_INTERVAL_MS;
  private pointerDown = false;
  private dragging = false;
  private pointerStartX = 0;
  private pointerStartY = 0;
  private yawAtPointerStart = 0;
  private moveWindowDrag = true;
  private hovered = false;
  private shapeDirty = true;
  private lastShapeUpdate = 0;
  private lastShapeSignature = "";
  private lastVisualBoundsSignature = "";

  private readonly handleResize = (): void => this.resize();
  private readonly handleVisibility = (): void => {
    if (document.hidden) {
      if (this.pointerDown && this.dragging && this.moveWindowDrag) this.onMoveWindowEnd?.();
      this.pointerDown = false;
      this.dragging = false;
      this.setHovered(false);
      return;
    }
    this.clock.start();
  };
  private readonly handlePointerDown = (event: PointerEvent): void => {
    const hit = this.updatePointer(event);
    this.setHovered(hit);
    if (!hit) return;
    if (event.button !== 0) return;

    this.pointerDown = true;
    this.dragging = false;
    this.pointerStartX = event.clientX;
    this.pointerStartY = event.clientY;
    this.yawAtPointerStart = this.targetYaw;
    this.moveWindowDrag = !event.shiftKey;
    this.canvas.setPointerCapture(event.pointerId);
    event.preventDefault();
    event.stopPropagation();
  };
  private readonly handlePointerMove = (event: PointerEvent): void => {
    if (this.pointerDown && this.dragging && this.moveWindowDrag) {
      if (event.buttons === 0) {
        this.handlePointerUp(event);
        return;
      }
      this.onMoveWindow?.();
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    if (!this.pointerDown) {
      this.setHovered(this.updatePointer(event));
      return;
    }

    if (event.buttons === 0) {
      this.handlePointerUp(event);
      return;
    }

    const deltaX = event.clientX - this.pointerStartX;
    const deltaY = event.clientY - this.pointerStartY;
    if (!this.dragging && Math.hypot(deltaX, deltaY) > 6) {
      this.dragging = true;
      if (this.moveWindowDrag) this.onMoveWindowStart?.();
    }
    if (this.dragging) {
      if (!this.moveWindowDrag) {
        this.targetYaw = THREE.MathUtils.clamp(this.yawAtPointerStart + deltaX * 0.012, -1.35, 1.35);
      }
    }
    event.preventDefault();
    event.stopPropagation();
  };
  private readonly handleContextMenu = (event: MouseEvent): void => {
    if (!this.updatePointer(event)) return;
    event.preventDefault();
    event.stopPropagation();
    this.onContextMenu?.();
  };
  private readonly handlePointerUp = (event: PointerEvent): void => {
    const hit = this.updatePointer(event);
    if (this.pointerDown && !this.dragging && hit) this.onTap?.();
    if (this.pointerDown && this.dragging && this.moveWindowDrag) this.onMoveWindowEnd?.();
    this.pointerDown = false;
    this.dragging = false;
    this.setHovered(hit);
    if (this.canvas.hasPointerCapture(event.pointerId)) {
      this.canvas.releasePointerCapture(event.pointerId);
    }
    event.preventDefault();
    event.stopPropagation();
  };
  private readonly handlePointerCancel = (event: PointerEvent): void => {
    if (!this.pointerDown) return;
    if (this.pointerDown && this.dragging && this.moveWindowDrag) this.onMoveWindowEnd?.();
    this.pointerDown = false;
    this.dragging = false;
    this.setHovered(false);
    if (this.canvas.hasPointerCapture(event.pointerId)) {
      this.canvas.releasePointerCapture(event.pointerId);
    }
    event.preventDefault();
    event.stopPropagation();
  };
  private readonly handleWindowBlur = (): void => {
    if (this.pointerDown && this.dragging && this.moveWindowDrag) this.onMoveWindowEnd?.();
    this.pointerDown = false;
    this.dragging = false;
    this.setHovered(false);
  };
  private readonly handlePointerLeave = (): void => {
    if (!this.pointerDown) {
      this.setHovered(false);
      this.targetYaw = 0;
    }
  };

  constructor(canvas: HTMLCanvasElement, options: ThreePetSceneOptions = {}) {
    this.canvas = canvas;
    this.protectedPlayback = options.protectedPlayback;
    this.onTap = options.onTap;
    this.onMoveWindowStart = options.onMoveWindowStart;
    this.onMoveWindow = options.onMoveWindow;
    this.onMoveWindowEnd = options.onMoveWindowEnd;
    this.onWindowShapeChange = options.onWindowShapeChange;
    this.onPetVisualBoundsChange = options.onPetVisualBoundsChange;
    this.onContextMenu = options.onContextMenu;
    this.onHoverChange = options.onHoverChange;
    this.onVideoWarning = options.onVideoWarning;
    this.onCharacterRuntimeStatus = options.onCharacterRuntimeStatus;
    this.styleAssets = options.petStyleAssets ?? DEFAULT_PET_STYLE_ASSETS;
    this.styleIsCustom = options.petStyleIsCustom === true;
    this.styleAssetSignature = JSON.stringify(this.styleAssets);

    try {
      const renderer = new THREE.WebGLRenderer({
        canvas,
        alpha: true,
        antialias: true,
        powerPreference: "low-power",
      });
      renderer.setClearColor(0x000000, 0);
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.25));
      renderer.shadowMap.enabled = false;
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      this.renderer = renderer;

      this.scene = new THREE.Scene();
      this.camera = new THREE.PerspectiveCamera(30, 1, 0.1, 100);
      this.camera.position.set(0, 1.05, 5.25);
      this.camera.lookAt(0, 1.05, 0);

      this.addLights();
      this.buildSpritePet();
      if (options.characterRuntime) this.setCharacterRuntimeMode(true, options.characterRuntime);
      this.resize();
      this.bindEvents();
      this.start();
      this.onHoverChange?.(false);
      this.available = true;
    } catch (error) {
      console.warn("3D pet unavailable; falling back to the sprite pet.", error);
      this.available = false;
      this.renderer?.dispose();
      this.canvas.style.display = "none";
      this.onHoverChange?.(false);
    }
  }

  setState(state: string): void {
    if (this.state !== state) {
      if (this.characterRuntimeActive) {
        this.state = state;
        this.characterRuntime?.setState(state, resolvePetStyleFallbackState(state, this.styleAssets.cycleStates));
        this.shapeDirty = true;
        return;
      }
      const transitionCaptured = this.captureTransitionFrame();
      const waitForVideoFrame = transitionCaptured && this.usingVideo;
      this.state = state;
      this.frameIndex = 0;
      this.frameElapsed = 0;
      this.prepareVideo(state);
      this.setFrame(0);
      this.transitionAwaitingVideoFrame = waitForVideoFrame;
      this.shapeDirty = true;
    }
  }

  setCharacterRuntimeMode(requested: boolean, config?: CharacterRuntimeConfig, forceReload = false): boolean {
    const assetUrl = config?.assetUrl?.trim() ?? "";
    const signature = characterRuntimeSignature(requested, assetUrl, config?.error ?? "");
    if (!forceReload && signature === this.characterRuntimeRequestSignature) {
      this.characterRuntimeConfig = config;
      if (requested && config) this.updateCharacterRuntimeConfig(config);
      return false;
    }

    this.characterRuntimeRequestSignature = signature;
    this.characterRuntimeRequestId += 1;
    this.characterRuntimeActive = false;
    this.characterRuntimeConfig = config;
    const previousRuntime = this.characterRuntime;
    this.characterRuntime = undefined;
    previousRuntime?.dispose();
    if (previousRuntime && this.petRoot) this.petRoot.remove(previousRuntime.root);

    if (this.spriteCard) this.spriteCard.visible = true;
    this.disableCharacterLighting();
    this.lastShapeSignature = "";
    this.lastVisualBoundsSignature = "";
    this.shapeDirty = true;
    this.frameElapsed = 0;
    this.frameIndex = 0;
    this.transitionActive = false;
    this.transitionAwaitingVideoFrame = false;

    if (!requested) {
      this.restoreLegacyVisual();
      return true;
    }

    if (!this.renderer || !this.scene || !this.petRoot || !this.spriteCard) {
      this.onCharacterRuntimeStatus?.({
        phase: "fallback",
        status: "renderer-error",
        message: "实时 3D 角色加载失败：当前设备无法创建 WebGL 渲染器，已使用经典动画。",
      });
      return true;
    }

    if (config?.error) {
      this.restoreLegacyVisual();
      this.onCharacterRuntimeStatus?.({
        phase: "fallback",
        status: config.status ?? "load-error",
        message: `实时 3D 角色加载失败：${config.error}，已使用经典动画。`,
      });
      return true;
    }

    if (!assetUrl) {
      this.restoreLegacyVisual();
      this.onCharacterRuntimeStatus?.({
        phase: "fallback",
        status: config?.status ?? "missing",
        message: `实时 3D 角色加载失败：缺少 ${DEFAULT_CHARACTER_ASSET_PATH}，已使用经典动画。`,
      });
      return true;
    }

    const runtime = new CharacterRuntime();
    const requestId = this.characterRuntimeRequestId;
    this.characterRuntime = runtime;
    this.petRoot.add(runtime.root);
    this.onCharacterRuntimeStatus?.({ phase: "loading", status: "loading" });
    void this.loadCharacterRuntime(runtime, config!, requestId);
    return true;
  }

  updateCharacterRuntimeConfig(config: CharacterRuntimeConfig): void {
    this.characterRuntimeConfig = config;
    this.characterRuntime?.updateConfig(config);
    if (config.quality && config.quality !== this.characterQuality) {
      this.applyCharacterQuality(config.quality);
    }
  }

  reloadCharacterRuntime(config?: CharacterRuntimeConfig): boolean {
    return this.setCharacterRuntimeMode(true, config ?? this.characterRuntimeConfig ?? {
      assetUrl: "",
      status: "missing",
      error: "未配置 3D 角色",
    }, true);
  }

  setPetStyleAssets(assets: PetStyleAssetUrls, isCustom: boolean): void {
    const signature = JSON.stringify(assets);
    if (signature === this.styleAssetSignature && isCustom === this.styleIsCustom) return;

    const transitionCaptured = this.captureTransitionFrame();
    const waitForVideoFrame = transitionCaptured && Boolean(this.videoElement);
    this.finishPendingDurationWaiters(undefined);
    this.styleAssets = assets;
    this.styleAssetSignature = signature;
    this.styleIsCustom = isCustom;
    this.protectedFailed = false;
    this.failedVideoUrls.clear();
    if (this.characterRuntimeActive) {
      this.characterRuntime?.setState(this.state, resolvePetStyleFallbackState(this.state, assets.cycleStates));
    } else {
      this.prepareVideo(this.state);
    }
    this.transitionAwaitingVideoFrame = waitForVideoFrame;
    this.shapeDirty = true;
  }

  getCurrentActionDurationMs(state = this.state): number | Promise<number | undefined> | undefined {
    if (state !== this.state) return undefined;
    const fallbackState = resolvePetStyleFallbackState(state, this.styleAssets.cycleStates);
    if (this.characterRuntimeActive) return this.characterRuntime?.getStateAnimationDurationMs(state, fallbackState);
    if (this.protectedInfo && this.lastVideoTime >= 0) return this.protectedInfo.durationMs;
    const video = this.videoElement;
    if (this.usingVideo && this.lastVideoTime >= 0 && video && Number.isFinite(video.duration) && video.duration > 0) return video.duration * 1000;
    if (!video || this.requestedVideoState !== this.state) return undefined;
    return this.pendingDurationWaiters.wait(15_000);
  }

  resize(): void {
    if (!this.renderer || !this.camera) return;
    const width = Math.max(1, this.canvas.clientWidth);
    const height = Math.max(1, this.canvas.clientHeight);
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  destroy(): void {
    if (this.frameId !== undefined) {
      cancelAnimationFrame(this.frameId);
      this.frameId = undefined;
    }
    window.removeEventListener("resize", this.handleResize);
    document.removeEventListener("visibilitychange", this.handleVisibility);
    window.removeEventListener("blur", this.handleWindowBlur);
    this.canvas.removeEventListener("pointerdown", this.handlePointerDown);
    this.canvas.removeEventListener("contextmenu", this.handleContextMenu);
    this.canvas.removeEventListener("pointermove", this.handlePointerMove);
    this.canvas.removeEventListener("pointerup", this.handlePointerUp);
    this.canvas.removeEventListener("pointercancel", this.handlePointerCancel);
    this.canvas.removeEventListener("lostpointercapture", this.handlePointerCancel);
    this.canvas.removeEventListener("pointerleave", this.handlePointerLeave);
    if (this.pointerDown && this.dragging && this.moveWindowDrag) this.onMoveWindowEnd?.();
    this.setHovered(false);
    this.finishPendingDurationWaiters(undefined);
    this.videoRequestId += 1;

    this.characterRuntime?.dispose();
    this.characterRuntime = undefined;
    this.characterRuntimeActive = false;
    if (this.scene) this.scene.environment = null;
    this.characterEnvironment?.dispose();
    this.characterEnvironment = undefined;

    this.scene?.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      object.geometry.dispose();
      const materials = Array.isArray(object.material) ? object.material : [object.material];
      materials.forEach((material) => material.dispose());
    });
    this.disposeLegacyVideo();
    this.spriteTexture?.dispose();
    this.renderer?.dispose();
  }

  private addLights(): void {
    if (!this.scene) return;

    this.scene.add(new THREE.HemisphereLight(0xf7f9ff, 0x8ba1c0, 1.7));

    const key = new THREE.DirectionalLight(0xffffff, 2.4);
    key.position.set(-3, 4.5, 4);
    key.castShadow = true;
    key.shadow.mapSize.set(512, 512);
    key.shadow.camera.near = 0.5;
    key.shadow.camera.far = 12;
    key.shadow.camera.left = -3;
    key.shadow.camera.right = 3;
    key.shadow.camera.top = 3;
    key.shadow.camera.bottom = -2;
    key.shadow.bias = -0.0005;
    key.shadow.normalBias = 0.03;
    this.keyLight = key;
    this.scene.add(key);

    const fill = new THREE.DirectionalLight(0x9fc7ff, 1.05);
    fill.position.set(3, 2, 3);
    this.scene.add(fill);
  }

  private buildSpritePet(): void {
    if (!this.scene) return;

    const root = new THREE.Group();
    root.position.y = 0.02;
    this.petRoot = root;

    const card = new THREE.Group();
    card.position.set(0, 1.02, 0.04);
    card.scale.set(1.06, 1.06, 1.06);
    this.spriteCard = card;
    root.add(card);

    const material = new THREE.MeshStandardMaterial({
      transparent: true,
      alphaTest: 0.025,
      roughness: 0.9,
      metalness: 0,
      side: THREE.DoubleSide,
    });
    this.spriteMaterial = material;

    const spriteMesh = new THREE.Mesh(new THREE.PlaneGeometry(1.62, VIDEO_PLANE_HEIGHT), material);
    spriteMesh.castShadow = false;
    this.spriteMesh = spriteMesh;
    card.add(spriteMesh);

    const transitionMaterial = new THREE.MeshStandardMaterial({
      transparent: true,
      alphaTest: 0.025,
      opacity: 0,
      depthTest: false,
      depthWrite: false,
      roughness: 0.9,
      metalness: 0,
      side: THREE.DoubleSide,
    });
    this.transitionMaterial = transitionMaterial;

    const transitionMesh = new THREE.Mesh(new THREE.PlaneGeometry(1.62, VIDEO_PLANE_HEIGHT), transitionMaterial);
    transitionMesh.visible = false;
    transitionMesh.renderOrder = 1;
    this.transitionMesh = transitionMesh;
    card.add(transitionMesh);

    const textureUrl = new URL("../../../assets/penguin/_sheet_top.png", import.meta.url).href;
    const texture = new THREE.TextureLoader().load(
      textureUrl,
      (loadedTexture) => {
        loadedTexture.colorSpace = THREE.SRGBColorSpace;
        loadedTexture.wrapS = THREE.ClampToEdgeWrapping;
        loadedTexture.wrapT = THREE.ClampToEdgeWrapping;
        loadedTexture.magFilter = THREE.LinearFilter;
        loadedTexture.minFilter = THREE.LinearFilter;
        this.spriteMaskImage = loadedTexture.image as CanvasImageSource;
        this.spriteMaskCanvas = document.createElement("canvas");
        this.spriteMaskCanvas.width = 80;
        this.spriteMaskCanvas.height = 68;
        this.spriteMaskContext = this.spriteMaskCanvas.getContext("2d", { willReadFrequently: true }) ?? undefined;
        loadedTexture.needsUpdate = true;
        this.setFrame(0);
      },
      undefined,
      (error) => console.warn("Unable to load the original penguin sprite sheet.", error),
    );
    this.spriteTexture = texture;
    material.map = texture;
    material.needsUpdate = true;
    this.setupVideo();

    this.scene.add(root);
    this.setFrame(0);
  }

  private async loadCharacterRuntime(runtime: CharacterRuntime, config: CharacterRuntimeConfig, requestId: number): Promise<void> {
    try {
      const summary = await runtime.load(config);
      if (
        this.characterRuntime !== runtime
        || this.characterRuntimeRequestId !== requestId
        || !this.renderer
        || !this.scene
        || !this.spriteCard
      ) {
        runtime.dispose();
        this.petRoot?.remove(runtime.root);
        return;
      }
      this.enableCharacterLighting();
      this.characterRuntimeActive = true;
      this.spriteCard.visible = false;
      this.disposeLegacyVideo();
      runtime.setState(this.state, resolvePetStyleFallbackState(this.state, this.styleAssets.cycleStates));
      this.shapeDirty = true;
      this.onCharacterRuntimeStatus?.({ phase: "ready", status: "loaded", summary });
    } catch (error) {
      if (this.characterRuntime !== runtime || this.characterRuntimeRequestId !== requestId) {
        runtime.dispose();
        this.petRoot?.remove(runtime.root);
        return;
      }
      this.characterRuntimeActive = false;
      this.characterRuntime = undefined;
      runtime.root.visible = false;
      runtime.dispose();
      this.petRoot?.remove(runtime.root);
      if (this.spriteCard) this.spriteCard.visible = true;
      this.disableCharacterLighting();
      this.restoreLegacyVisual();
      this.shapeDirty = true;
      console.warn("Unable to load realtime character; using the Legacy 2.5D pet instead.", error);
      this.onCharacterRuntimeStatus?.({
        phase: "fallback",
        status: "load-error",
        message: "实时 3D 角色加载失败，已使用经典动画。",
      });
    }
  }

  private enableCharacterLighting(): void {
    if (!this.renderer || !this.scene) return;

    this.applyCharacterQuality(this.characterRuntimeConfig?.quality ?? "balanced");
    this.renderer.shadowMap.enabled = this.characterQuality !== "power-saving";
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    if (this.keyLight) {
      this.keyLight.castShadow = this.characterQuality !== "power-saving";
      this.keyLight.shadow.needsUpdate = true;
    }
    if (this.characterEnvironment) return;

    const pmremGenerator = new THREE.PMREMGenerator(this.renderer);
    const environment = new RoomEnvironment();
    this.characterEnvironment = pmremGenerator.fromScene(environment).texture;
    this.scene.environment = this.characterEnvironment;
    environment.dispose();
    pmremGenerator.dispose();
  }

  private disableCharacterLighting(): void {
    if (this.scene) this.scene.environment = null;
    this.characterEnvironment?.dispose();
    this.characterEnvironment = undefined;
    if (this.renderer) {
      this.renderer.shadowMap.enabled = false;
      this.renderer.toneMapping = THREE.NoToneMapping;
      this.renderer.toneMappingExposure = 1;
      this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.25));
      this.renderIntervalMs = RENDER_INTERVAL_MS;
      this.resize();
    }
    if (this.keyLight) {
      this.keyLight.castShadow = false;
      this.keyLight.intensity = 2.4;
    }
  }

  private applyCharacterQuality(quality: Character3DQuality): void {
    const profile = quality === "power-saving"
      ? { maxDpr: 1, interval: 1000 / 30, keyIntensity: 1.8 }
      : quality === "high"
        ? { maxDpr: 2, interval: 1000 / 60, keyIntensity: 2.4 }
        : { maxDpr: 1.5, interval: 1000 / 45, keyIntensity: 2.2 };
    this.characterQuality = quality;
    this.renderIntervalMs = profile.interval;
    if (this.renderer) {
      this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, profile.maxDpr));
      this.resize();
      if (this.characterRuntimeActive) this.renderer.shadowMap.enabled = quality !== "power-saving";
    }
    if (this.keyLight) {
      this.keyLight.intensity = profile.keyIntensity;
      if (this.characterRuntimeActive) this.keyLight.castShadow = quality !== "power-saving";
    }
  }

  private restoreLegacyVisual(): void {
    if (this.spriteCard) this.spriteCard.visible = true;
    if (!this.videoElement) this.setupVideo();
    this.prepareVideo(this.state);
    this.setFrame(0);
  }

  private setupVideo(): void {
    if (!this.spriteMaterial) return;

    const canvas = document.createElement("canvas");
    canvas.width = VIDEO_CANVAS_SIZE;
    canvas.height = VIDEO_CANVAS_SIZE;
    this.videoCanvas = canvas;
    this.videoContext = canvas.getContext("2d", { willReadFrequently: true }) ?? undefined;

    const transitionCanvas = document.createElement("canvas");
    transitionCanvas.width = canvas.width;
    transitionCanvas.height = canvas.height;
    this.transitionCanvas = transitionCanvas;
    this.transitionContext = transitionCanvas.getContext("2d", { willReadFrequently: true }) ?? undefined;

    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.minFilter = THREE.LinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.needsUpdate = true;
    this.videoTexture = texture;

    const transitionTexture = new THREE.CanvasTexture(transitionCanvas);
    transitionTexture.colorSpace = THREE.SRGBColorSpace;
    transitionTexture.minFilter = THREE.LinearFilter;
    transitionTexture.magFilter = THREE.LinearFilter;
    transitionTexture.needsUpdate = true;
    this.transitionTexture = transitionTexture;
    if (this.transitionMaterial) {
      this.transitionMaterial.map = transitionTexture;
      this.transitionMaterial.needsUpdate = true;
    }

    const video = document.createElement("video");
    video.muted = true;
    video.loop = true;
    video.playsInline = true;
    video.preload = "auto";
    video.setAttribute("aria-hidden", "true");
    video.style.display = "none";
    this.videoElement = video;
    document.body.appendChild(video);
    this.prepareVideo(this.state);

  }

  private disposeLegacyVideo(): void {
    this.videoRequestId += 1;
    this.stopProtectedVideo();
    this.pendingDurationWaiters.finishAll(undefined);
    if (this.videoElement) {
      this.videoElement.onloadeddata = null;
      this.videoElement.onerror = null;
      this.videoElement.pause();
      this.videoElement.removeAttribute("src");
      this.videoElement.load();
      this.videoElement.remove();
    }
    this.videoElement = undefined;
    this.videoCanvas = undefined;
    this.videoContext = undefined;
    this.transitionCanvas = undefined;
    this.transitionContext = undefined;
    this.videoTexture?.dispose();
    this.videoTexture = undefined;
    this.transitionTexture?.dispose();
    this.transitionTexture = undefined;
    if (this.transitionMaterial) {
      this.transitionMaterial.map = null;
      this.transitionMaterial.needsUpdate = true;
    }
    if (this.spriteMaterial) {
      this.spriteMaterial.map = this.spriteTexture ?? null;
      this.spriteMaterial.opacity = 1;
      this.spriteMaterial.needsUpdate = true;
    }
    this.transitionActive = false;
    this.transitionAwaitingVideoFrame = false;
    this.setSpritePlane(1, 1);
    if (this.transitionMesh) {
      this.transitionMesh.scale.set(1, 1, 1);
      this.transitionMesh.position.y = 0;
      this.transitionMesh.visible = false;
    }
    this.usingVideo = false;
    this.videoHasAlpha = false;
    this.videoLayoutForRequest = undefined;
    this.videoAlphaCheckPending = false;
    this.lastVideoTime = -1;
  }

  private prepareVideo(state: string, retryOnDecodeError = true): void {
    if (!this.videoElement) return;
    if (this.requestedVideoState !== state) this.finishPendingDurationWaiters(undefined);
    this.requestedVideoState = state;
    const requestId = ++this.videoRequestId;
    this.stopProtectedVideo();
    if (requestId > 1) {
      const previousVideo = this.videoElement;
      previousVideo.onloadedmetadata = null;
      previousVideo.onloadeddata = null;
      previousVideo.onerror = null;
      previousVideo.pause();
      previousVideo.removeAttribute("src");
      previousVideo.load();
      previousVideo.remove();
      const nextVideo = document.createElement("video");
      nextVideo.muted = true;
      nextVideo.loop = true;
      nextVideo.playsInline = true;
      nextVideo.preload = "auto";
      nextVideo.setAttribute("aria-hidden", "true");
      nextVideo.style.display = "none";
      this.videoElement = nextVideo;
      document.body.appendChild(nextVideo);
    }
    const video = this.videoElement;
    if (this.styleAssets.protectedStyleId && this.protectedPlayback && !this.protectedFailed) {
      this.prepareProtectedVideo(this.styleAssets.protectedStyleId, state, requestId);
      return;
    }
    const videoUrl = resolvePetStyleVideoUrl(
      state,
      this.styleAssets.cycleStates,
      this.styleAssets.assets,
      this.failedVideoUrls,
      (fallbackState) => new URL(`../../../video/alpha-webm/${ALPHA_VIDEO_FILES[fallbackState as PetState] ?? ALPHA_VIDEO_FILES.idle}`, import.meta.url).href,
    );
    this.videoLayoutForRequest = isManagedPetStyleVideoUrl(videoUrl) ? this.styleAssets.videoLayout : undefined;
    this.usingVideo = false;
    this.videoHasAlpha = false;
    this.videoAlphaCheckPending = true;
    this.videoAlphaProbeDeadline = undefined;
    this.videoAlphaProbeTime = undefined;
    this.lastVideoTime = -1;
    this.shapeDirty = true;
    const isCurrentRequest = (): boolean => requestId === this.videoRequestId && video === this.videoElement;
    video.onloadedmetadata = () => {
      if (!isCurrentRequest()) return;
    };
    video.onloadeddata = () => {
      if (!isCurrentRequest()) return;
      const layout = resolveVideoFrameLayout(video.videoWidth, video.videoHeight, this.videoLayoutForRequest);
      this.usingVideo = true;
      this.videoAlphaCheckPending = true;
      this.lastVideoTime = -1;
      this.shapeDirty = true;
      this.setSpritePlane(videoPlaneScaleX(layout.planeAspect), layout.planeHeight);
      this.spriteMaterial!.map = this.videoTexture ?? null;
      this.spriteMaterial!.needsUpdate = true;
    };
    video.onerror = () => {
      if (!isCurrentRequest()) return;
      const code = video.error?.code;
      if (retryOnDecodeError && (code === MediaError.MEDIA_ERR_NETWORK || code === MediaError.MEDIA_ERR_DECODE)) {
        this.prepareVideo(state, false);
        return;
      }
      this.handleVideoFailure(requestId, videoUrl, "当前动作无法播放，已切换到备用动作。");
    };
    video.src = videoUrl;
    video.load();
    void video.play().catch(() => {
      if (requestId !== this.videoRequestId) return;
      // Muted autoplay can be rejected until user interaction; keep the state
      // and source so the next gesture can start the same action.
    });
  }

  private stopProtectedVideo(): void {
    if (this.protectedInfo) this.protectedPlayback?.protectedStop(this.protectedInfo.id);
    this.protectedInfo = undefined;
    this.protectedFramePending = false;
  }

  private failProtectedVideo(requestId: number): void {
    if (this.videoRequestId !== requestId) return;
    this.protectedFailed = true;
    this.onVideoWarning?.("已购风格暂时无法播放，已切换到默认动作。请在商店恢复购买。");
    this.prepareVideo(this.state);
  }

  private prepareProtectedVideo(styleId: string, state: string, requestId: number): void {
    this.usingVideo = false;
    this.videoHasAlpha = false;
    this.videoAlphaCheckPending = true;
    this.videoAlphaProbeDeadline = undefined;
    this.videoAlphaProbeTime = undefined;
    this.lastVideoTime = -1;
    this.videoLayoutForRequest = this.styleAssets.videoLayout;
    this.shapeDirty = true;
    void this.protectedPlayback!.protectedStart(styleId, state).then((info) => {
      if (requestId !== this.videoRequestId) {
        if (info) this.protectedPlayback?.protectedStop(info.id);
        return;
      }
      if (!info || !this.spriteMaterial) return this.failProtectedVideo(requestId);
      this.protectedInfo = info;
      this.protectedFrameAt = performance.now();
      this.usingVideo = true;
      const layout = resolveVideoFrameLayout(info.sourceWidth, info.sourceHeight, this.videoLayoutForRequest);
      this.setSpritePlane(videoPlaneScaleX(layout.planeAspect), layout.planeHeight);
      this.spriteMaterial.map = this.videoTexture ?? null;
      this.spriteMaterial.needsUpdate = true;
    }).catch(() => this.failProtectedVideo(requestId));
  }

  private updateProtectedVideoFrame(info: ProtectedPetPlaybackInfo): void {
    if (this.protectedFramePending) return;
    const requestId = this.videoRequestId;
    this.protectedFramePending = true;
    void this.protectedPlayback!.protectedFrame(info.id).then((frame) => {
      if (requestId !== this.videoRequestId || this.protectedInfo !== info) return;
      if (!frame) {
        if (performance.now() - this.protectedFrameAt > 2500) this.failProtectedVideo(requestId);
        return;
      }
      if (frame.rgba.length !== info.width * info.height * 4) return this.failProtectedVideo(requestId);
      this.protectedFrameAt = performance.now();
      const canvas = this.protectedFrameCanvas ??= document.createElement("canvas");
      if (canvas.width !== info.width) canvas.width = info.width;
      if (canvas.height !== info.height) canvas.height = info.height;
      const context = canvas.getContext("2d");
      if (!context) return this.failProtectedVideo(requestId);
      context.putImageData(new ImageData(new Uint8ClampedArray(frame.rgba), info.width, info.height), 0, 0);
      this.paintVideoFrame(canvas, info.sourceWidth, info.sourceHeight, frame.time, info.durationMs);
    }).catch(() => this.failProtectedVideo(requestId)).finally(() => {
      if (requestId === this.videoRequestId) this.protectedFramePending = false;
    });
  }

  private finishPendingDurationWaiters(durationMs: number | undefined): void {
    this.pendingDurationWaiters.finishAll(durationMs);
  }

  private handleVideoFailure(requestId: number, videoUrl: string, warning: string): void {
    if (requestId !== this.videoRequestId) return;
    this.failedVideoUrls.add(videoUrl);
    const fallbackUrl = resolvePetStyleVideoUrl(
      this.state,
      this.styleAssets.cycleStates,
      this.styleAssets.assets,
      this.failedVideoUrls,
      (fallbackState) => new URL(`../../../video/alpha-webm/${ALPHA_VIDEO_FILES[fallbackState as PetState] ?? ALPHA_VIDEO_FILES.idle}`, import.meta.url).href,
    );
    if (fallbackUrl !== videoUrl) {
      this.onVideoWarning?.(warning);
      this.prepareVideo(this.state);
      return;
    }
    this.finishPendingDurationWaiters(undefined);
    this.usingVideo = false;
    this.videoHasAlpha = false;
    this.videoLayoutForRequest = undefined;
    this.transitionAwaitingVideoFrame = false;
    this.shapeDirty = true;
    this.setSpritePlane(1, 1);
    if (this.transitionMesh && !this.transitionActive) this.transitionMesh.scale.x = 1;
    this.spriteMaterial!.map = this.spriteTexture ?? null;
    this.spriteMaterial!.needsUpdate = true;
  }

  private setSpritePlane(widthScale: number, heightScale: number): void {
    this.spriteHeightScale = heightScale;
    // Raising the center by half the added height keeps the bottom edge fixed.
    this.spriteHeightOffset = VIDEO_PLANE_HEIGHT * (heightScale - 1) / 2;
    if (this.spriteMesh) this.spriteMesh.scale.x = widthScale;
    this.setSpriteVerticalPose(this.transitionActive ? 0.96 : 1, this.transitionActive ? -0.012 : 0);
  }

  private setSpriteVerticalPose(scale: number, offset: number): void {
    if (!this.spriteMesh) return;
    this.spriteMesh.scale.y = this.spriteHeightScale * scale;
    this.spriteMesh.position.y = this.spriteHeightOffset + offset;
  }

  private captureTransitionFrame(): boolean {
    if (this.transitionActive && this.transitionAwaitingVideoFrame) return true;

    const context = this.transitionContext;
    const texture = this.transitionTexture;
    const material = this.transitionMaterial;
    const mesh = this.transitionMesh;
    if (!context || !texture || !material || !mesh) return false;

    context.clearRect(0, 0, context.canvas.width, context.canvas.height);
    if (this.usingVideo && this.videoCanvas) {
      context.drawImage(this.videoCanvas, 0, 0, context.canvas.width, context.canvas.height);
    } else if (this.spriteMaskImage) {
      const definition = this.frameDefinition();
      const x = 143 + this.frameIndex * 80;
      context.drawImage(this.spriteMaskImage, x, definition.y, 80, 68, 0, 0, context.canvas.width, context.canvas.height);
    } else {
      return false;
    }

    // Keep the outgoing frame at the exact geometry used to render it while
    // the incoming video loads with its own layout.
    mesh.scale.x = this.spriteMesh?.scale.x ?? mesh.scale.x;
    this.outgoingHeightScale = this.spriteMesh?.scale.y ?? 1;
    this.outgoingHeightOffset = this.spriteMesh?.position.y ?? 0;
    texture.needsUpdate = true;
    material.opacity = 1;
    this.spriteMaterial!.opacity = 0;
    this.setSpriteVerticalPose(0.96, -0.012);
    mesh.scale.y = this.outgoingHeightScale * 1.018;
    mesh.position.y = this.outgoingHeightOffset + 0.012;
    mesh.visible = true;
    this.transitionActive = true;
    this.transitionElapsed = 0;
    return true;
  }

  private updateTransition(delta: number): void {
    if (!this.transitionActive || this.transitionAwaitingVideoFrame || !this.transitionMaterial || !this.transitionMesh) {
      return;
    }

    this.transitionElapsed += delta * 1000;
    const progress = Math.min(1, this.transitionElapsed / STATE_TRANSITION_DURATION_MS);
    const eased = 0.5 - Math.cos(progress * Math.PI) * 0.5;
    this.transitionMaterial.opacity = 1 - eased;
    this.spriteMaterial!.opacity = eased;
    this.setSpriteVerticalPose(0.96 + eased * 0.04, -0.012 * (1 - eased));
    this.transitionMesh.scale.y = this.outgoingHeightScale * (1 + (1 - eased) * 0.018);
    this.transitionMesh.position.y = this.outgoingHeightOffset + 0.012 * (1 - eased);
    if (progress >= 1) {
      this.transitionActive = false;
      this.transitionMesh.visible = false;
      this.transitionMaterial.opacity = 0;
      this.spriteMaterial!.opacity = 1;
      this.setSpriteVerticalPose(1, 0);
      this.transitionMesh.scale.x = this.spriteMesh!.scale.x;
      this.transitionMesh.scale.y = 1;
      this.transitionMesh.position.y = 0;
    }
  }

  private updateVideoFrame(): void {
    if (this.protectedInfo) {
      this.updateProtectedVideoFrame(this.protectedInfo);
      return;
    }
    const video = this.videoElement;
    if (!this.usingVideo || !video || video.readyState < 2 || video.currentTime === this.lastVideoTime) return;
    this.paintVideoFrame(video, video.videoWidth || 720, video.videoHeight || 720, video.currentTime, video.duration * 1000);
  }

  private paintVideoFrame(source: HTMLVideoElement | HTMLCanvasElement, sourceWidth: number, sourceHeight: number, time: number, durationMs: number): void {
    const canvas = this.videoCanvas;
    const context = this.videoContext;
    const texture = this.videoTexture;
    if (!canvas || !context || !texture) return;

    const layout = resolveVideoFrameLayout(sourceWidth, sourceHeight, this.videoLayoutForRequest);
    const { drawX, drawY, drawWidth, drawHeight } = layout;

    context.clearRect(0, 0, canvas.width, canvas.height);
    context.drawImage(source, drawX, drawY, drawWidth, drawHeight);
    if (this.videoAlphaCheckPending) {
      if (this.videoAlphaProbeTime !== time) {
        this.videoAlphaProbeTime = time;
        this.videoHasAlpha = this.detectVideoAlpha(context, drawX, drawY, drawWidth, drawHeight);
      }
      const requiresAlpha = this.styleIsCustom
        && (!(source instanceof HTMLVideoElement) || isManagedPetStyleVideoUrl(source.src));
      if (!this.videoHasAlpha && requiresAlpha) {
        const now = performance.now();
        this.videoAlphaProbeDeadline ??= now + VIDEO_ALPHA_PROBE_GRACE_MS;
        if (now < this.videoAlphaProbeDeadline) return;
        if (source instanceof HTMLVideoElement) {
          this.handleVideoFailure(this.videoRequestId, source.src, "当前动作没有解出透明画面，已切换到备用动作。");
        } else this.failProtectedVideo(this.videoRequestId);
        return;
      }
      this.videoAlphaCheckPending = false;
    }
    if (Number.isFinite(durationMs) && durationMs > 0) this.finishPendingDurationWaiters(durationMs);
    if (!this.videoHasAlpha) {
      const image = context.getImageData(0, 0, canvas.width, canvas.height);
      this.removeConnectedBlackBackground(image);
      context.putImageData(image, 0, 0);
    }
    texture.needsUpdate = true;
    this.lastVideoTime = time;
    if (this.transitionAwaitingVideoFrame) {
      this.transitionAwaitingVideoFrame = false;
      this.transitionElapsed = 0;
    }
    this.shapeDirty = true;
  }

  private detectVideoAlpha(context: CanvasRenderingContext2D, drawX: number, drawY: number, drawWidth: number, drawHeight: number): boolean {
    const image = context.getImageData(0, 0, context.canvas.width, context.canvas.height);
    const stride = 8;
    const left = Math.max(0, drawX);
    const top = Math.max(0, drawY);
    const right = Math.min(image.width, drawX + drawWidth);
    const bottom = Math.min(image.height, drawY + drawHeight);
    for (let y = top; y < bottom; y += stride) {
      for (let x = left; x < right; x += stride) {
        if (image.data[(y * image.width + x) * 4 + 3] < 245) return true;
      }
    }
    return false;
  }

  /**
   * Extract a soft alpha matte from the black background.
   *
   * Only pixels connected to the video edge are treated as background. This
   * keeps the penguin's internal black feathers, eyes and feet intact while
   * retaining the feathered transition from the original cutout.
   */
  private removeConnectedBlackBackground(image: ImageData): void {
    const { data, width, height } = image;
    const background = new Uint8Array(width * height);
    const floodQueue: number[] = [];
    const softDistance = new Int16Array(width * height);
    softDistance.fill(-1);
    const backgroundThreshold = 48;

    const isBackgroundBlack = (pixel: number): boolean => {
      const offset = pixel * 4;
      return (
        data[offset] < backgroundThreshold &&
        data[offset + 1] < backgroundThreshold &&
        data[offset + 2] < backgroundThreshold
      );
    };
    const pushIfBlack = (x: number, y: number): void => {
      const pixel = y * width + x;
      if (!background[pixel] && isBackgroundBlack(pixel)) floodQueue.push(pixel);
    };

    for (let x = 0; x < width; x += 1) {
      pushIfBlack(x, 0);
      pushIfBlack(x, height - 1);
    }
    for (let y = 1; y < height - 1; y += 1) {
      pushIfBlack(0, y);
      pushIfBlack(width - 1, y);
    }

    while (floodQueue.length > 0) {
      const pixel = floodQueue.pop()!;
      if (background[pixel] || !isBackgroundBlack(pixel)) continue;
      background[pixel] = 1;
      const x = pixel % width;
      const y = Math.floor(pixel / width);
      if (x > 0) pushIfBlack(x - 1, y);
      if (x < width - 1) pushIfBlack(x + 1, y);
      if (y > 0) pushIfBlack(x, y - 1);
      if (y < height - 1) pushIfBlack(x, y + 1);
    }

    // Build a very small distance field around the detected background. The
    // soft band is deliberately limited to three pixels so it cannot eat into
    // the penguin's dark feathers.
    const softQueue: number[] = [];
    for (let pixel = 0; pixel < background.length; pixel += 1) {
      if (background[pixel]) {
        softDistance[pixel] = 0;
        softQueue.push(pixel);
      }
    }
    let softQueueIndex = 0;
    while (softQueueIndex < softQueue.length) {
      const pixel = softQueue[softQueueIndex];
      softQueueIndex += 1;
      const distance = softDistance[pixel];
      if (distance >= 3) continue;
      const x = pixel % width;
      const y = Math.floor(pixel / width);
      for (const [nextX, nextY] of [
        [x - 1, y - 1],
        [x, y - 1],
        [x + 1, y - 1],
        [x - 1, y],
        [x + 1, y],
        [x - 1, y + 1],
        [x, y + 1],
        [x + 1, y + 1],
      ]) {
        if (nextX < 0 || nextX >= width || nextY < 0 || nextY >= height) continue;
        const nextPixel = nextY * width + nextX;
        if (softDistance[nextPixel] === -1) {
          softDistance[nextPixel] = distance + 1;
          softQueue.push(nextPixel);
        }
      }
    }

    for (let pixel = 0; pixel < softDistance.length; pixel += 1) {
      const distance = softDistance[pixel];
      if (distance < 0 || distance > 3) continue;
      const alpha = distance === 0 ? 0 : distance === 1 ? 0.32 : distance === 2 ? 0.72 : 0.96;
      const offset = pixel * 4;
      if (alpha === 0) {
        data[offset + 3] = 0;
      } else {
        // Restore the edge color after making its alpha soft, preventing a
        // dark/gray fringe from the original black compositing background.
        data[offset] = Math.min(255, data[offset] / alpha);
        data[offset + 1] = Math.min(255, data[offset + 1] / alpha);
        data[offset + 2] = Math.min(255, data[offset + 2] / alpha);
        data[offset + 3] = Math.round(alpha * 255);
      }
    }
  }

  private bindEvents(): void {
    window.addEventListener("resize", this.handleResize);
    window.addEventListener("blur", this.handleWindowBlur);
    document.addEventListener("visibilitychange", this.handleVisibility);
    this.canvas.addEventListener("pointerdown", this.handlePointerDown);
    this.canvas.addEventListener("contextmenu", this.handleContextMenu);
    this.canvas.addEventListener("pointermove", this.handlePointerMove);
    this.canvas.addEventListener("pointerup", this.handlePointerUp);
    this.canvas.addEventListener("pointercancel", this.handlePointerCancel);
    this.canvas.addEventListener("lostpointercapture", this.handlePointerCancel);
    this.canvas.addEventListener("pointerleave", this.handlePointerLeave);
  }

  private start(): void {
    const tick = (): void => {
      if (!this.renderer || !this.scene || !this.camera) return;
      this.frameId = requestAnimationFrame(tick);
      if (document.hidden) return;

      const now = performance.now();
      if (now - this.lastRenderTime < this.renderIntervalMs) return;
      this.lastRenderTime = now;

      const delta = Math.min(this.clock.getDelta(), 0.05);
      this.elapsed += delta;
      this.update(delta);
      this.renderer.render(this.scene, this.camera);
    };
    this.clock.start();
    tick();
  }

  private update(delta: number): void {
    if (!this.petRoot) return;
    if (this.characterRuntimeActive && this.characterRuntime) {
      this.updateRealtimeCharacter(delta);
      this.updateWindowShape();
      return;
    }
    if (!this.spriteCard) return;

    this.updateVideoFrame();
    this.updateTransition(delta);

    const frame = this.frameDefinition();
    this.frameElapsed += delta * 1000;
    if (this.frameElapsed >= frame.duration) {
      this.frameElapsed %= frame.duration;
      this.frameIndex = (this.frameIndex + 1) % 12;
      this.setFrame(this.frameIndex);
    }

    const time = this.elapsed;
    const breath = Math.sin(time * 2.15) * 0.025;
    const targetBob = this.state === "happy" ? Math.abs(Math.sin(time * 6.4)) * 0.09 : breath;
    const targetTilt = this.state === "angry" ? Math.sin(time * 9) * 0.035 : Math.sin(time * 1.1) * 0.018;
    const targetPetOffsetY = targetBob + (this.state === "sleep" ? -0.05 : 0);
    const targetCardRotationZ = this.state === "shy" ? -0.08 : 0;
    const targetCardRotationX = this.state === "sleep" ? 0.08 : 0;

    this.currentYaw = THREE.MathUtils.damp(this.currentYaw, this.targetYaw, 7, delta);
    this.currentPetOffsetY = THREE.MathUtils.damp(this.currentPetOffsetY, targetPetOffsetY, 12, delta);
    this.currentPetTilt = THREE.MathUtils.damp(this.currentPetTilt, targetTilt, 12, delta);
    this.currentCardRotationZ = THREE.MathUtils.damp(this.currentCardRotationZ, targetCardRotationZ, 10, delta);
    this.currentCardRotationX = THREE.MathUtils.damp(this.currentCardRotationX, targetCardRotationX, 10, delta);
    this.petRoot.rotation.y = this.currentYaw;
    this.petRoot.rotation.z = this.currentPetTilt;
    this.petRoot.position.y = this.currentPetOffsetY;
    this.spriteCard.rotation.z = this.currentCardRotationZ;
    this.spriteCard.rotation.x = this.currentCardRotationX;
    this.spriteCard.position.y = 1.02 + (this.state === "sleep" ? -0.04 : 0);
    this.updateWindowShape();
  }

  private updateRealtimeCharacter(delta: number): void {
    if (!this.petRoot || !this.characterRuntime) return;

    this.characterRuntime.update(delta);
    const time = this.elapsed;
    const breath = Math.sin(time * 2.15) * 0.018;
    const targetBob = this.state === "happy" ? Math.abs(Math.sin(time * 6.4)) * 0.07 : breath;
    const targetTilt = this.state === "angry" ? Math.sin(time * 9) * 0.035 : Math.sin(time * 1.1) * 0.012;
    const targetPetOffsetY = targetBob + (this.state === "sleep" ? -0.04 : 0);
    const targetCardRotationZ = this.state === "shy" ? -0.06 : 0;
    const targetCardRotationX = this.state === "sleep" ? 0.06 : 0;

    this.currentYaw = THREE.MathUtils.damp(this.currentYaw, this.targetYaw, 7, delta);
    this.currentPetOffsetY = THREE.MathUtils.damp(this.currentPetOffsetY, targetPetOffsetY, 12, delta);
    this.currentPetTilt = THREE.MathUtils.damp(this.currentPetTilt, targetTilt, 12, delta);
    this.currentCardRotationZ = THREE.MathUtils.damp(this.currentCardRotationZ, targetCardRotationZ, 10, delta);
    this.currentCardRotationX = THREE.MathUtils.damp(this.currentCardRotationX, targetCardRotationX, 10, delta);

    this.petRoot.rotation.y = this.currentYaw;
    this.petRoot.rotation.z = this.currentPetTilt;
    this.petRoot.position.y = this.currentPetOffsetY;
    this.characterRuntime.root.rotation.z = this.currentCardRotationZ;
    this.characterRuntime.root.rotation.x = this.currentCardRotationX;
  }

  private updateWindowShape(): void {
    if ((!this.onWindowShapeChange && !this.onPetVisualBoundsChange) || !this.camera || (!this.spriteMesh && !this.characterRuntimeActive)) return;
    // Do not replace the native hit-test region while the pointer is held.
    // Animated alpha edges can otherwise make a border drag jump between
    // neighboring pixel rows.
    if (this.pointerDown) return;

    const now = performance.now();
    if (now - this.lastShapeUpdate < SHAPE_UPDATE_INTERVAL_MS) return;

    if (this.characterRuntimeActive && this.characterRuntime) {
      const bounds = this.characterRuntime.projectedBounds(this.camera, this.canvas.clientWidth, this.canvas.clientHeight);
      if (!bounds) return;
      const visualSignature = [bounds.left, bounds.top, bounds.width, bounds.height].join(",");
      if (visualSignature !== this.lastVisualBoundsSignature) {
        this.lastVisualBoundsSignature = visualSignature;
        this.onPetVisualBoundsChange?.(bounds);
      }
      const rect: WindowShapeRect = {
        x: bounds.left,
        y: bounds.top,
        width: bounds.width,
        height: bounds.height,
      };
      const signature = `${rect.x},${rect.y},${rect.width},${rect.height}`;
      if (signature !== this.lastShapeSignature) {
        this.lastShapeSignature = signature;
        this.onWindowShapeChange?.([rect]);
      }
      this.shapeDirty = false;
      this.lastShapeUpdate = now;
      return;
    }

    const sourceCanvas = this.usingVideo ? this.videoCanvas : this.spriteMaskCanvas;
    const sourceContext = this.usingVideo ? this.videoContext : this.spriteMaskContext;
    if (!sourceCanvas || !sourceContext || sourceCanvas.width <= 0 || sourceCanvas.height <= 0) return;

    const bounds = this.projectedSpriteBounds();
    if (!bounds) return;

    const image = sourceContext.getImageData(0, 0, sourceCanvas.width, sourceCanvas.height);
    const rects = this.alphaImageToShapeRects(image, bounds);
    const shapeArea = rects.reduce((area, rect) => area + rect.width * rect.height, 0);
    const boundsArea = Math.max(1, bounds.width * bounds.height);
    if (
      rects.length === 0 ||
      rects.length > MAX_STABLE_SHAPE_RECTS ||
      shapeArea / boundsArea < MIN_STABLE_SHAPE_COVERAGE
    ) {
      // Keep the last known-good native region when a video frame is only
      // partially decoded and produces scattered alpha samples.
      this.lastShapeUpdate = now;
      return;
    }

    const visualBounds = this.alphaShapeBounds(rects);
    if (visualBounds) {
      const visualSignature = [
        visualBounds.left,
        visualBounds.top,
        visualBounds.width,
        visualBounds.height,
      ].join(",");
      if (visualSignature !== this.lastVisualBoundsSignature) {
        this.lastVisualBoundsSignature = visualSignature;
        this.onPetVisualBoundsChange?.(visualBounds);
      }
    }

    const signature = rects.map((rect) => `${rect.x},${rect.y},${rect.width},${rect.height}`).join(";");
    if (signature !== this.lastShapeSignature) {
      this.lastShapeSignature = signature;
      this.onWindowShapeChange?.(rects);
    }
    this.shapeDirty = false;
    this.lastShapeUpdate = now;
  }

  private alphaShapeBounds(rects: WindowShapeRect[]): PetVisualBounds | undefined {
    if (rects.length === 0) return undefined;

    let left = Number.POSITIVE_INFINITY;
    let top = Number.POSITIVE_INFINITY;
    let right = Number.NEGATIVE_INFINITY;
    let bottom = Number.NEGATIVE_INFINITY;
    for (const rect of rects) {
      left = Math.min(left, rect.x);
      top = Math.min(top, rect.y);
      right = Math.max(right, rect.x + rect.width);
      bottom = Math.max(bottom, rect.y + rect.height);
    }

    if (!Number.isFinite(left) || !Number.isFinite(top) || right <= left || bottom <= top) {
      return undefined;
    }
    return { left, top, width: right - left, height: bottom - top };
  }

  private projectedSpriteBounds(): PetVisualBounds | undefined {
    if (!this.camera || !this.spriteMesh) return undefined;
    const position = this.spriteMesh.geometry.getAttribute("position");
    if (!position) return undefined;

    this.scene?.updateMatrixWorld(true);
    const projected = new THREE.Vector3();
    const canvasWidth = this.canvas.clientWidth;
    const canvasHeight = this.canvas.clientHeight;
    let left = Number.POSITIVE_INFINITY;
    let top = Number.POSITIVE_INFINITY;
    let right = Number.NEGATIVE_INFINITY;
    let bottom = Number.NEGATIVE_INFINITY;

    for (let index = 0; index < position.count; index += 1) {
      projected.fromBufferAttribute(position, index).applyMatrix4(this.spriteMesh.matrixWorld).project(this.camera);
      const x = (projected.x * 0.5 + 0.5) * canvasWidth;
      const y = (-projected.y * 0.5 + 0.5) * canvasHeight;
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x);
      bottom = Math.max(bottom, y);
    }

    const clippedLeft = Math.max(0, Math.floor(left));
    const clippedTop = Math.max(0, Math.floor(top));
    const clippedRight = Math.min(canvasWidth, Math.ceil(right));
    const clippedBottom = Math.min(canvasHeight, Math.ceil(bottom));
    if (clippedRight <= clippedLeft || clippedBottom <= clippedTop) return undefined;
    return {
      left: clippedLeft,
      top: clippedTop,
      width: clippedRight - clippedLeft,
      height: clippedBottom - clippedTop,
    };
  }

  private alphaImageToShapeRects(
    image: ImageData,
    bounds: { left: number; top: number; width: number; height: number },
  ): WindowShapeRect[] {
    const rects: WindowShapeRect[] = [];
    let active = new Map<string, WindowShapeRect>();

    for (let maskY = 0; maskY < SHAPE_MASK_SIZE; maskY += 1) {
      const sourceY = Math.min(image.height - 1, Math.floor(((maskY + 0.5) * image.height) / SHAPE_MASK_SIZE));
      const spans: Array<{ start: number; end: number }> = [];
      let spanStart = -1;

      for (let maskX = 0; maskX < SHAPE_MASK_SIZE; maskX += 1) {
        const sourceX = Math.min(image.width - 1, Math.floor(((maskX + 0.5) * image.width) / SHAPE_MASK_SIZE));
        const alpha = image.data[(sourceY * image.width + sourceX) * 4 + 3];
        if (alpha >= SHAPE_ALPHA_THRESHOLD && spanStart < 0) spanStart = maskX;
        if ((alpha < SHAPE_ALPHA_THRESHOLD || maskX === SHAPE_MASK_SIZE - 1) && spanStart >= 0) {
          spans.push({ start: spanStart, end: alpha >= SHAPE_ALPHA_THRESHOLD ? maskX + 1 : maskX });
          spanStart = -1;
        }
      }

      const nextActive = new Map<string, WindowShapeRect>();
      for (const span of spans) {
        const left = Math.max(0, Math.floor(bounds.left + (span.start / SHAPE_MASK_SIZE) * bounds.width));
        const right = Math.min(
          this.canvas.clientWidth,
          Math.ceil(bounds.left + (span.end / SHAPE_MASK_SIZE) * bounds.width),
        );
        const top = Math.max(0, Math.floor(bounds.top + (maskY / SHAPE_MASK_SIZE) * bounds.height));
        const bottom = Math.min(
          this.canvas.clientHeight,
          Math.ceil(bounds.top + ((maskY + 1) / SHAPE_MASK_SIZE) * bounds.height),
        );
        if (right <= left || bottom <= top) continue;

        const key = `${left}:${right}`;
        const previous = active.get(key);
        if (previous && previous.y + previous.height === top) {
          previous.height = bottom - previous.y;
          nextActive.set(key, previous);
        } else {
          const rect = { x: left, y: top, width: right - left, height: bottom - top };
          rects.push(rect);
          nextActive.set(key, rect);
        }
      }
      active = nextActive;
    }

    return rects;
  }

  private frameDefinition(): SpriteFrame {
    const rows: Record<PetState, SpriteFrame> = {
      idle: { row: 0, y: 0, duration: 110 },
      walk: { row: 1, y: 80, duration: 90 },
      happy: { row: 2, y: 158, duration: 100 },
      shy: { row: 3, y: 236, duration: 125 },
      sleep: { row: 4, y: 315, duration: 140 },
      eat: { row: 5, y: 395, duration: 100 },
      angry: { row: 6, y: 478, duration: 95 },
    };
    const state = this.state in rows ? this.state as PetState : "idle";
    return rows[state];
  }

  private setFrame(frameIndex: number): void {
    if (!this.spriteTexture) return;
    const definition = this.frameDefinition();
    const sheetWidth = 1054;
    const sheetHeight = 760;
    const frameWidth = 80;
    const frameHeight = 68;
    const x = 143 + frameIndex * frameWidth;

    this.spriteTexture.repeat.set(frameWidth / sheetWidth, frameHeight / sheetHeight);
    this.spriteTexture.offset.set(x / sheetWidth, 1 - (definition.y + frameHeight) / sheetHeight);
    this.spriteTexture.needsUpdate = true;
    this.updateSpriteMask(x, definition.y, frameWidth, frameHeight);
    this.shapeDirty = true;
  }

  updatePassivePointer(point: { x: number; y: number } | null): void {
    if (this.pointerDown) return;
    if (!point) this.targetYaw = 0;
    this.setHovered(point !== null && this.updatePointer({ clientX: point.x, clientY: point.y }));
  }

  private updatePointer(event: Pick<MouseEvent, "clientX" | "clientY">): boolean {
    const bounds = this.canvas.getBoundingClientRect();
    this.pointer.x = ((event.clientX - bounds.left) / bounds.width) * 2 - 1;
    this.pointer.y = -((event.clientY - bounds.top) / bounds.height) * 2 + 1;
    if (!this.camera || !this.petRoot) return false;

    this.raycaster.setFromCamera(this.pointer, this.camera);
    if (this.characterRuntimeActive && this.characterRuntime) {
      const hit = this.characterRuntime.intersect(this.raycaster).length > 0;
      if (!this.pointerDown && hit) {
        this.targetYaw = THREE.MathUtils.clamp(this.pointer.x * 0.5, -0.5, 0.5);
      }
      return hit;
    }
    const intersection = this.spriteMesh ? this.raycaster.intersectObject(this.spriteMesh, false)[0] : undefined;
    if (!intersection?.uv) return false;

    const textureX = Math.max(0, Math.min(0.999999, intersection.uv.x));
    const textureY = Math.max(0, Math.min(0.999999, 1 - intersection.uv.y));
    let alpha = 0;
    if (this.usingVideo && this.videoContext && this.videoCanvas) {
      const pixelX = Math.floor(textureX * this.videoCanvas.width);
      const pixelY = Math.floor(textureY * this.videoCanvas.height);
      alpha = this.videoContext.getImageData(pixelX, pixelY, 1, 1).data[3];
    } else if (this.spriteMaskContext && this.spriteMaskCanvas) {
      const pixelX = Math.floor(textureX * this.spriteMaskCanvas.width);
      const pixelY = Math.floor(textureY * this.spriteMaskCanvas.height);
      alpha = this.spriteMaskContext.getImageData(pixelX, pixelY, 1, 1).data[3];
    }

    const hit = alpha > 18;
    if (!this.pointerDown && hit) {
      this.targetYaw = THREE.MathUtils.clamp(this.pointer.x * 0.5, -0.5, 0.5);
    }
    return hit;
  }

  private setHovered(value: boolean): void {
    if (value === this.hovered) return;
    this.hovered = value;
    this.canvas.dataset.hovered = value ? "true" : "false";
    this.onHoverChange?.(value);
  }

  private updateSpriteMask(sourceX: number, sourceY: number, sourceWidth: number, sourceHeight: number): void {
    if (!this.spriteMaskImage || !this.spriteMaskContext || !this.spriteMaskCanvas) return;
    this.spriteMaskContext.clearRect(0, 0, this.spriteMaskCanvas.width, this.spriteMaskCanvas.height);
    this.spriteMaskContext.drawImage(
      this.spriteMaskImage,
      sourceX,
      sourceY,
      sourceWidth,
      sourceHeight,
      0,
      0,
      this.spriteMaskCanvas.width,
      this.spriteMaskCanvas.height,
    );
  }
}
