import assert from "node:assert/strict";
import type { AgentConfig } from "../../../agents/types";
import { AgentWindowTracker, toAgentWindowFollowStatus, type NativeScanResult } from "../AgentWindowTracker";
import {
  captureDisplayImage,
  createCaptureOutputPath,
  ScreenCaptureError,
  type CaptureImageLike,
  type CaptureSourceLike,
  type DesktopCapturerLike,
} from "../desktopCaptureCore";
import {
  mapPhysicalMonitorToDisplay,
  readDisplayTopology,
  selectDisplayCaptureTarget,
  DisplayTopologyEpoch,
  subscribeDisplayTopologyInvalidation,
  type DisplayLike,
  type DisplayRect,
  type DisplayTopologyScreen,
} from "../displayTopology";
import { ComputerUseCapabilityService } from "../../pet/ComputerUseCapabilityService";
import type { ComputerUseOrigin, ComputerUseTurnContext } from "../../pet/computerUseTypes";
import type { CodexDynamicToolCall } from "../../wechat/codexAppServer";
import { configureDisplayPromptContextProvider } from "../displayTopologyPrompt";
import { buildReplyPrompt } from "../../wechat/replyGenerator";

interface FakeDisplay extends DisplayLike {
  id: string;
  physicalBounds: DisplayRect;
}

class FakeScreen implements DisplayTopologyScreen<FakeDisplay> {
  constructor(public displays: FakeDisplay[], public primaryId = displays[0]?.id ?? "") {}
  getAllDisplays(): readonly FakeDisplay[] { return this.displays; }
  getPrimaryDisplay(): FakeDisplay {
    const primary = this.displays.find((display) => display.id === this.primaryId);
    if (!primary) throw new Error("no primary");
    return primary;
  }
  dipToScreenRect(_window: null, rect: DisplayRect): DisplayRect {
    const display = this.displays.find((item) => sameRect(item.bounds, rect));
    if (!display) throw new Error("unknown DIP rect");
    return { ...display.physicalBounds };
  }
  screenToDipRect(_window: null, rect: DisplayRect): DisplayRect {
    const display = this.displays.find((item) => sameRect(item.physicalBounds, rect));
    if (!display) throw new Error("unknown physical rect");
    return { ...display.bounds };
  }
}

function sameRect(a: DisplayRect, b: DisplayRect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function makeDisplay(id: string, dip: DisplayRect, scale: number, primary = false, label = `DISPLAY-${id}`): FakeDisplay {
  return {
    id,
    label,
    bounds: { ...dip },
    workArea: { ...dip, height: Math.max(1, dip.height - 24) },
    scaleFactor: scale,
    rotation: 0,
    physicalBounds: {
      x: dip.x * scale,
      y: dip.y * scale,
      width: dip.width * scale,
      height: dip.height * scale,
    },
  };
}

class FakeImage implements CaptureImageLike {
  private readonly pixels: Buffer;
  constructor(private readonly width: number, private readonly height: number, color = 255, brightPixels: number[] = []) {
    this.pixels = Buffer.alloc(width * height * 4, color);
    for (const pixel of brightPixels) {
      const offset = pixel * 4;
      if (offset >= 0 && offset + 2 < this.pixels.length) this.pixels[offset] = 255;
    }
  }
  isEmpty(): boolean { return this.width < 1 || this.height < 1; }
  getSize(): { width: number; height: number } { return { width: this.width, height: this.height }; }
  toBitmap(): Buffer { return this.pixels; }
  toPNG(): Buffer { return Buffer.from("fixture-png"); }
  toJPEG(): Buffer { return Buffer.from("fixture-jpeg"); }
  resize(options: { width: number; height: number }): CaptureImageLike { return new FakeImage(options.width, options.height); }
}

function source(id: string, displayId: string | undefined, width: number, height: number, color = 255, brightPixels: number[] = []): CaptureSourceLike {
  return { id, ...(displayId === undefined ? {} : { display_id: displayId }), name: "Fixture", thumbnail: new FakeImage(width, height, color, brightPixels) };
}

function capturer(getSources: DesktopCapturerLike["getSources"]): DesktopCapturerLike { return { getSources }; }

function expectCode(error: unknown, code: string): void {
  assert.ok(error instanceof ScreenCaptureError);
  assert.equal(error.code, code);
}

function agentConfig(): AgentConfig {
  return { id: "fixture-agent", displayName: "Fixture Agent", command: "codex", sourceApp: "codex", enabled: true } as AgentConfig;
}

const origin: ComputerUseOrigin = {
  platform: "qq", accountId: "account-a", channelId: "channel-a", conversationId: "conversation-a",
  conversationType: "direct", senderId: "sender-a", agentId: "fixture-agent", sessionGeneration: 1,
};

function toolCall(tool: string, turnId: string, args?: unknown): CodexDynamicToolCall {
  return { tool, turnId, arguments: args } as CodexDynamicToolCall;
}

async function autoApproveContext(service: ComputerUseCapabilityService, owner: ComputerUseOrigin): Promise<ComputerUseTurnContext> {
  return {
    origin: owner,
    sendPrompt: async (prompt) => {
      const match = /Reply exactly: (CONSENT|APPROVE) ([A-Fa-f0-9]{32}) or DENY/.exec(prompt);
      if (!match) return false;
      service.handleInboundApproval(owner, `${match[1]} ${match[2]}`);
      return true;
    },
  };
}

export async function runScreenCaptureSelfTest(): Promise<void> {
  const single = new FakeScreen([makeDisplay("screen-a", { x: 0, y: 0, width: 100, height: 50 }, 2, true)]);
  const singleTopology = readDisplayTopology(single);
  assert.equal(singleTopology.displays[0].pixelWidth, 200);
  assert.equal(singleTopology.displays[0].pixelHeight, 100);
  assert.equal(singleTopology.displays[0].workArea.height, 26);

  let promptReads = 0;
  let requestedAgent = "";
  const boundTopology = readDisplayTopology(new FakeScreen([makeDisplay("bound-screen", { x: 0, y: 0, width: 100, height: 50 }, 1, true)]));
  const restorePromptProvider = configureDisplayPromptContextProvider((agentId) => {
    promptReads += 1;
    requestedAgent = agentId ?? "";
    return { topology: boundTopology, preferredDisplayId: "", agentWindowDisplayId: null };
  });
  const screenPrompt = buildReplyPrompt("How many displays are active?", "", "custom", "allow-tools", "QQ", "Pet", "User", "bound-agent", true);
  assert.equal(requestedAgent, "bound-agent", "the prompt uses the actual bound Agent id");
  assert.ok(screenPrompt.includes("id=bound-screen"));
  const readsAfterScreenRequest = promptReads;
  buildReplyPrompt("Hello", "", "custom", "allow-tools", "QQ", "Pet", "User", "other-agent");
  assert.equal(promptReads, readsAfterScreenRequest, "ordinary chat does not read or attach host display metadata");
  buildReplyPrompt("How many displays?", "", "custom", "chat-only", "QQ", "Pet", "User", "bound-agent");
  assert.equal(promptReads, readsAfterScreenRequest, "remote/provider routes do not receive local display metadata");
  buildReplyPrompt("How many displays?", "", "custom", "allow-tools", "memory-extraction", "Pet", "User", "bound-agent", true);
  assert.equal(promptReads, readsAfterScreenRequest, "memory extraction never receives display metadata");
  restorePromptProvider();
  const restoreFailedPromptProvider = configureDisplayPromptContextProvider(() => { throw new Error("fixture failure"); });
  const unavailablePrompt = buildReplyPrompt("Take a screenshot", "", "custom", "allow-tools", "QQ", "Pet", "User", "bound-agent", true);
  assert.ok(unavailablePrompt.includes("display topology is unavailable"));
  assert.ok(!unavailablePrompt.includes("active displays=1"), "a failed topology read does not fabricate metadata");
  restoreFailedPromptProvider();

  const primary = makeDisplay("primary", { x: 0, y: 0, width: 1920, height: 1080 }, 2, true);
  primary.physicalBounds = { x: 0, y: 0, width: 3840, height: 2160 };
  const right = makeDisplay("right", { x: 1920, y: 0, width: 1920, height: 1080 }, 1, false);
  right.physicalBounds = { x: 3840, y: 0, width: 1920, height: 1080 };
  const mixed = new FakeScreen([right, primary], "primary");
  const mixedTopology = readDisplayTopology(mixed);
  assert.equal(mixedTopology.primaryDisplayId, "primary");
  assert.equal(mixedTopology.displays.find((item) => item.id === "right")?.physicalBounds.x, 3840);
  assert.equal(mixedTopology.displays.find((item) => item.id === "right")?.bounds.x, 1920);
  assert.equal(mixedTopology.displays[0].primary, false, "primary need not be the first array entry");
  assert.equal(mixedTopology.mode, "extended");
  assert.equal(selectDisplayCaptureTarget({ topology: mixedTopology }), null);
  assert.equal(selectDisplayCaptureTarget({ topology: mixedTopology, preferredDisplayId: "removed" }), null);

  const negativeLeft = makeDisplay("left", { x: -1280, y: -200, width: 1280, height: 1024 }, 1.25);
  negativeLeft.physicalBounds = { x: -1600, y: -250, width: 1600, height: 1280 };
  const negativeScreen = new FakeScreen([primary, negativeLeft], "primary");
  const negativeTopology = readDisplayTopology(negativeScreen);
  assert.equal(negativeTopology.virtualBounds.x, -1280);
  assert.equal(negativeTopology.virtualBounds.y, -200);
  const fractional = new FakeScreen([
    makeDisplay("dpi-125", { x: 0, y: 0, width: 800, height: 600 }, 1.25, true),
    makeDisplay("dpi-150", { x: 800, y: 0, width: 800, height: 600 }, 1.5),
  ], "dpi-125");
  const fractionalTopology = readDisplayTopology(fractional);
  assert.deepEqual(fractionalTopology.displays.map((display) => display.scaleFactor).sort(), [1.25, 1.5]);
  assert.deepEqual(fractionalTopology.displays.map((display) => display.effectiveDpiX).sort(), [120, 144]);
  const eventCallbacks = new Map<string, () => void>();
  const eventEpoch = new DisplayTopologyEpoch();
  let invalidations = 0;
  const eventScreen = Object.assign(single, {
    on: (event: string, callback: () => void) => { eventCallbacks.set(event, callback); },
    removeListener: (event: string) => { eventCallbacks.delete(event); },
  });
  const powerCallbacks = new Map<string, () => void>();
  const unsubscribe = subscribeDisplayTopologyInvalidation({
    screen: eventScreen,
    powerMonitor: { on: (event, callback) => powerCallbacks.set(event, callback as () => void) },
    epoch: eventEpoch,
    onInvalidated: () => { invalidations += 1; },
  });
  eventCallbacks.get("display-metrics-changed")?.();
  powerCallbacks.get("lock-screen")?.();
  powerCallbacks.get("resume")?.();
  assert.equal(invalidations, 3, "display metrics and session/lock lifecycle invalidate cached geometry");
  unsubscribe();

  assert.equal(mapPhysicalMonitorToDisplay(mixed, mixedTopology, right.physicalBounds, "DISPLAY-right")?.id, "right");
  assert.equal(mapPhysicalMonitorToDisplay(mixed, mixedTopology, { x: 9000, y: 5000, width: 1920, height: 1080 }, "DISPLAY-right"), null, "a matching monitor label cannot map a non-overlapping old monitor");
  const duplicateLabelDisplay = { ...right, label: "DUPLICATE" };
  const duplicatePrimary = { ...primary, label: "DUPLICATE" };
  const duplicateLabelScreen = new FakeScreen([duplicatePrimary, duplicateLabelDisplay], "primary");
  const duplicateLabelTopology = readDisplayTopology(duplicateLabelScreen);
  assert.equal(mapPhysicalMonitorToDisplay(duplicateLabelScreen, duplicateLabelTopology, right.physicalBounds, "DUPLICATE"), null, "duplicate device labels cannot disambiguate a display");

  let captureCalls = 0;
  const selectedCapture = await captureDisplayImage({
    screen: single,
    desktopCapturer: capturer(async () => {
      captureCalls += 1;
      return [source("screen:wrong-array-first", "other", 200, 100), source("screen:exact", "screen-a", 200, 100)];
    }),
  });
  assert.equal(selectedCapture.diagnostics.displayId, "screen-a");
  assert.equal(selectedCapture.diagnostics.actualImageWidth, 200);
  assert.equal(captureCalls, 1);
  const unmarkedSingle = await captureDisplayImage({
    screen: single,
    desktopCapturer: capturer(async () => [source("screen:single-no-display-id", undefined, 200, 100)]),
  });
  assert.equal(unmarkedSingle.diagnostics.sourceDisplayId, "");

  let forbiddenCaptureCalls = 0;
  await assert.rejects(() => captureDisplayImage({
    screen: single,
    preferredDisplayId: "missing",
    desktopCapturer: capturer(async () => { forbiddenCaptureCalls += 1; return []; }),
  }), (error) => error instanceof ScreenCaptureError && error.code === "DISPLAY_TARGET_UNAVAILABLE");
  assert.equal(forbiddenCaptureCalls, 0);

  await assert.rejects(() => captureDisplayImage({
    screen: single,
    desktopCapturer: capturer(async () => [source("window:fake", undefined, 200, 100)]),
  }), (error) => error instanceof ScreenCaptureError && error.code === "DISPLAY_SOURCE_EMPTY");
  await assert.rejects(() => captureDisplayImage({
    screen: single,
    desktopCapturer: capturer(async () => [source("screen:empty", "screen-a", 0, 0)]),
  }), (error) => error instanceof ScreenCaptureError && error.code === "CAPTURE_IMAGE_EMPTY");
  await assert.rejects(() => captureDisplayImage({
    screen: mixed,
    preferredDisplayId: "right",
    desktopCapturer: capturer(async () => [source("screen:unmarked", undefined, 1920, 1080)]),
  }), (error) => error instanceof ScreenCaptureError && error.code === "DISPLAY_SOURCE_UNIDENTIFIED");

  let wrongSizeCalls = 0;
  await assert.rejects(() => captureDisplayImage({
    screen: single,
    desktopCapturer: capturer(async () => { wrongSizeCalls += 1; return [source("screen:fixture", "screen-a", 99, 50)]; }),
  }), (error) => error instanceof ScreenCaptureError && error.code === "CAPTURE_IMAGE_SIZE_MISMATCH");
  assert.equal(wrongSizeCalls, 2, "bounded retry remains on the chosen target");

  await assert.rejects(() => captureDisplayImage({
    screen: single,
    desktopCapturer: capturer(async () => [source("screen:fixture", "screen-a", 200, 100, 0)]),
  }), (error) => error instanceof ScreenCaptureError && error.code === "CAPTURE_IMAGE_BLACK");
  const sparseBrightCapture = await captureDisplayImage({
    screen: single,
    desktopCapturer: capturer(async () => [source("screen:sparse-bright", "screen-a", 200, 100, 0, [1])]),
  });
  assert.equal(sparseBrightCapture.diagnostics.sourceDisplayId, "screen-a", "a single bright pixel cannot be missed by approximate sampling");

  const changing = new FakeScreen([makeDisplay("screen-a", { x: 0, y: 0, width: 100, height: 50 }, 2, true)]);
  let topologyCaptureCalls = 0;
  await assert.rejects(() => captureDisplayImage({
    screen: changing,
    desktopCapturer: capturer(async () => {
      topologyCaptureCalls += 1;
      changing.displays = [makeDisplay("screen-b", { x: 0, y: 0, width: 120, height: 60 }, 1, true)];
      changing.primaryId = "screen-b";
      return [source("screen:fixture", "screen-a", 200, 100)];
    }),
  }), (error) => error instanceof ScreenCaptureError && error.code === "DISPLAY_TOPOLOGY_CHANGED");
  assert.equal(topologyCaptureCalls, 1, "topology changes terminate the request instead of publishing a new-session image");
  assert.notEqual(createCaptureOutputPath("C:/out", 10, "request-0001"), createCaptureOutputPath("C:/out", 10, "request-0002"));

  const trackerScreen = new FakeScreen([makeDisplay("screen-a", { x: 0, y: 0, width: 100, height: 50 }, 2, true)]);
  const tracker = new AgentWindowTracker({
    screen: trackerScreen,
    scanWindows: async () => ({ windows: [] }),
  });
  tracker.setConfigs([agentConfig()]);
  assert.equal((await tracker.getSnapshot("fixture-agent"))?.displayId, "screen-a");
  trackerScreen.displays = [];
  await tracker.refresh();
  assert.equal(tracker.getCachedSnapshot("fixture-agent"), null, "invalid/empty topology clears old tracker snapshots without rejecting the polling path");
  tracker.stop();

  const mappedTracker = new AgentWindowTracker({
    screen: single,
    scanWindows: async () => ({ windows: [{
      hwnd: "fixture", pid: 123, processName: "codex", executable: "codex.exe", title: "fixture",
      visible: true, minimized: false, foreground: true,
      rect: { left: 10, top: 10, right: 70, bottom: 40, width: 60, height: 30 },
      monitor: { deviceName: "DISPLAY-screen-a", left: 0, top: 0, right: 200, bottom: 100, width: 200, height: 100, dpiX: 192, dpiY: 192 },
    }] } as unknown as NativeScanResult),
  });
  mappedTracker.setConfigs([agentConfig()]);
  const mappedSnapshot = await mappedTracker.getSnapshot("fixture-agent");
  assert.equal(mappedSnapshot?.source, "native-window");
  assert.equal(mappedSnapshot?.displayId, "screen-a");
  assert.equal(toAgentWindowFollowStatus(mappedSnapshot!).targetSource, "agent-window");
  const singleLastKnown = toAgentWindowFollowStatus({ ...mappedSnapshot!, source: "last-known", visible: false });
  assert.equal(singleLastKnown.targetAvailable, true);
  assert.equal(singleLastKnown.targetSource, "single-display");
  const multiLastKnown = toAgentWindowFollowStatus({
    ...mappedSnapshot!, source: "last-known", visible: false, topology: mixedTopology,
    displayId: "right", display: mixedTopology.displays.find((item) => item.id === "right")!,
  });
  assert.equal(multiLastKnown.targetAvailable, false);
  assert.equal(multiLastKnown.targetSource, "unresolved", "extended-desktop last-known state is not advertised as available");
  mappedTracker.stop();

  const computerScreen = new FakeScreen([makeDisplay("screen-a", { x: 0, y: 0, width: 100, height: 50 }, 2, true)]);
  const executorCalls: string[] = [];
  const computer = new ComputerUseCapabilityService({
    platform: "win32",
    screen: computerScreen,
    desktopCapturer: { getSources: async () => [source("screen:fixture", "screen-a", 200, 100)] } as unknown as typeof import("electron").desktopCapturer,
    executeActions: async (turnKey) => { executorCalls.push(turnKey); },
  });
  const context = await autoApproveContext(computer, origin);
  const captured = await computer.handleToolCall(toolCall("capture_screen", "turn-1"), origin.conversationId, context);
  assert.equal(captured.success, true);
  const executed = await computer.handleToolCall(toolCall("perform_actions", "turn-1", { actions: [{ type: "click", x: 10, y: 10 }] }), origin.conversationId, context);
  assert.equal(executed.success, true);
  assert.equal(executorCalls.length, 1);
  const stale = await computer.handleToolCall(toolCall("perform_actions", "turn-1", { actions: [{ type: "click", x: 10, y: 10 }] }), origin.conversationId, context);
  assert.equal(stale.success, false, "successful input consumes the frame");

  const otherOrigin = { ...origin, accountId: "account-b", senderId: "sender-b" };
  const isolated = await computer.handleToolCall(toolCall("perform_actions", "turn-1", { actions: [{ type: "click", x: 10, y: 10 }] }), otherOrigin.conversationId, await autoApproveContext(computer, otherOrigin));
  assert.equal(isolated.success, false, "frames do not cross Bot accounts or senders");

  const concurrent = new ComputerUseCapabilityService({
    platform: "win32",
    screen: computerScreen,
    desktopCapturer: { getSources: async () => [source("screen:fixture", "screen-a", 200, 100)] } as unknown as typeof import("electron").desktopCapturer,
    executeActions: async (turnKey) => { executorCalls.push(turnKey); },
  });
  const firstRawWeChatOrigin: ComputerUseOrigin = { ...origin, platform: "wechat", conversationId: "raw-from-a" };
  const secondOrigin: ComputerUseOrigin = { ...origin, platform: "wechat", accountId: "account-b", senderId: "sender-b", conversationId: "raw-from-b" };
  const internalConversationId = "bot:wechat:account-a:user-a";
  const firstConcurrentContext = await autoApproveContext(concurrent, firstRawWeChatOrigin);
  const secondConcurrentContext = await autoApproveContext(concurrent, secondOrigin);
  const concurrentCaptures = await Promise.all([
    concurrent.handleToolCall(toolCall("capture_screen", "same-turn"), internalConversationId, firstConcurrentContext),
    concurrent.handleToolCall(toolCall("capture_screen", "same-turn"), internalConversationId, secondConcurrentContext),
  ]);
  assert.ok(concurrentCaptures.every((result) => result.success), "same turn ids from different Bot accounts do not collide");

  let secondApprovalPrompt = "";
  const secondApprovalRelease: { current?: (value: boolean) => void } = {};
  const secondApprovalContext: ComputerUseTurnContext = {
    origin: secondOrigin,
    sendPrompt: async (prompt) => {
      if (prompt.includes("APPROVE")) {
        secondApprovalPrompt = prompt;
        return new Promise<boolean>((resolve) => { secondApprovalRelease.current = resolve; });
      }
      const match = /Reply exactly: (CONSENT|APPROVE) ([A-Fa-f0-9]{32}) or DENY/.exec(prompt);
      if (!match) return false;
      concurrent.handleInboundApproval(secondOrigin, `${match[1]} ${match[2]}`);
      return true;
    },
  };
  const secondPendingAction = concurrent.handleToolCall(toolCall("perform_actions", "same-turn", { actions: [{ type: "click", x: 5, y: 5 }] }), internalConversationId, secondApprovalContext);
  for (let index = 0; index < 10 && !secondApprovalPrompt; index += 1) await Promise.resolve();
  assert.ok(secondApprovalPrompt.includes("APPROVE"));
  concurrent.turnEnded(internalConversationId, "same-turn", firstConcurrentContext);
  const endedOriginAction = await concurrent.handleToolCall(toolCall("perform_actions", "same-turn", { actions: [{ type: "click", x: 5, y: 5 }] }), internalConversationId, firstConcurrentContext);
  assert.equal(endedOriginAction.success, false, "the ended origin cannot reuse its frame");
  const secondApprovalToken = /APPROVE ([A-Fa-f0-9]{32})/.exec(secondApprovalPrompt)?.[1];
  assert.ok(secondApprovalToken);
  assert.equal(concurrent.handleInboundApproval(secondOrigin, `APPROVE ${secondApprovalToken}`).handled, true, "ending one origin does not cancel another origin's approval");
  secondApprovalRelease.current?.(true);
  assert.equal((await secondPendingAction).success, true, "the other origin's frame and in-flight approval remain usable");
  concurrent.turnEnded(internalConversationId, "same-turn");
  assert.equal((await concurrent.handleToolCall(toolCall("capture_screen", "no-origin-cleanup"), internalConversationId, firstConcurrentContext)).success, true, "missing turn origin does not globally clear or poison scoped state");
  await concurrent.dispose();

  const staleScreen = new FakeScreen([makeDisplay("screen-a", { x: 0, y: 0, width: 100, height: 50 }, 2, true)]);
  const staleService = new ComputerUseCapabilityService({
    platform: "win32",
    screen: staleScreen,
    desktopCapturer: { getSources: async () => [source("screen:fixture", "screen-a", 200, 100)] } as unknown as typeof import("electron").desktopCapturer,
    executeActions: async () => { executorCalls.push("stale-frame-should-not-run"); },
  });
  const staleContext = await autoApproveContext(staleService, origin);
  assert.equal((await staleService.handleToolCall(toolCall("capture_screen", "stale-turn"), origin.conversationId, staleContext)).success, true);
  staleScreen.displays = [makeDisplay("screen-a", { x: 0, y: 0, width: 120, height: 60 }, 2, true)];
  const staleAction = await staleService.handleToolCall(toolCall("perform_actions", "stale-turn", { actions: [{ type: "click", x: 10, y: 10 }] }), origin.conversationId, staleContext);
  assert.equal(staleAction.success, false, "same display ID with changed geometry invalidates the captured frame");
  assert.equal(executorCalls.includes("stale-frame-should-not-run"), false);
  await staleService.dispose();

  let pendingPrompt = "";
  const pendingPromptRelease: { current?: (value: boolean) => void } = {};
  const pendingService = new ComputerUseCapabilityService({
    platform: "win32",
    screen: computerScreen,
    desktopCapturer: { getSources: async () => [source("screen:fixture", "screen-a", 200, 100)] } as unknown as typeof import("electron").desktopCapturer,
  });
  const pendingContext: ComputerUseTurnContext = {
    origin,
    sendPrompt: async (prompt) => { pendingPrompt = prompt; return new Promise<boolean>((resolve) => { pendingPromptRelease.current = resolve; }); },
  };
  const pendingCapture = pendingService.handleToolCall(toolCall("capture_screen", "turn-ended"), origin.conversationId, pendingContext);
  for (let index = 0; index < 10 && !pendingPrompt; index += 1) await Promise.resolve();
  assert.ok(pendingPrompt.includes("CONSENT"));
  pendingService.turnEnded(origin.conversationId, "turn-ended", pendingContext);
  pendingPromptRelease.current?.(true);
  assert.equal((await pendingCapture).success, false, "turn end during consent cannot resurrect a frame");
  await pendingService.dispose();

  let approvalPrompt = "";
  const approvalPromptRelease: { current?: (value: boolean) => void } = {};
  const approvalService = new ComputerUseCapabilityService({
    platform: "win32",
    screen: computerScreen,
    desktopCapturer: { getSources: async () => [source("screen:fixture", "screen-a", 200, 100)] } as unknown as typeof import("electron").desktopCapturer,
    executeActions: async () => { executorCalls.push("approved-after-invalidation"); },
  });
  const approvalContext: ComputerUseTurnContext = {
    origin,
    sendPrompt: async (prompt) => {
      if (prompt.includes("APPROVE")) {
        approvalPrompt = prompt;
        return new Promise<boolean>((resolve) => { approvalPromptRelease.current = resolve; });
      }
      const match = /Reply exactly: (CONSENT|APPROVE) ([A-Fa-f0-9]{32}) or DENY/.exec(prompt);
      if (!match) return false;
      approvalService.handleInboundApproval(origin, `${match[1]} ${match[2]}`);
      return true;
    },
  };
  assert.equal((await approvalService.handleToolCall(toolCall("capture_screen", "approval-turn"), origin.conversationId, approvalContext)).success, true);
  const pendingAction = approvalService.handleToolCall(toolCall("perform_actions", "approval-turn", { actions: [{ type: "click", x: 10, y: 10 }] }), origin.conversationId, approvalContext);
  for (let index = 0; index < 10 && !approvalPrompt; index += 1) await Promise.resolve();
  assert.ok(approvalPrompt.includes("APPROVE"));
  approvalService.invalidateTopology();
  approvalPromptRelease.current?.(true);
  assert.equal((await pendingAction).success, false, "topology invalidation during approval prevents late input");
  assert.equal(executorCalls.includes("approved-after-invalidation"), false);
  await approvalService.dispose();

  const multiComputer = new ComputerUseCapabilityService({
    platform: "win32",
    screen: mixed,
    desktopCapturer: { getSources: async () => [] } as unknown as typeof import("electron").desktopCapturer,
  });
  const refused = await multiComputer.handleToolCall(toolCall("capture_screen", "turn-multi"), origin.conversationId, context);
  assert.equal(refused.success, false, "multi-screen Computer Use input remains unsupported");
  await computer.dispose();
  await multiComputer.dispose();
}
