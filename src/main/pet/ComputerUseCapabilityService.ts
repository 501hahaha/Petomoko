import { createHash, randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { desktopCapturer, screen } from "electron";
import type { CodexDynamicToolCall, CodexDynamicToolResponse } from "../wechat/codexAppServer";
import type { ComputerUseOrigin, ComputerUseTurnContext } from "./computerUseTypes";
import { captureDisplayImage } from "../media/desktopCaptureCore";
import { readDisplayTopology, sameDisplayTopology, type DisplayTopologyScreen } from "../media/displayTopology";

const MAX_ACTIONS = 8;
const MAX_TYPED_TEXT = 160;
const APPROVAL_TIMEOUT_MS = 120_000;
const SCREEN_CAPTURE_SIZE = { width: 1280, height: 720 };
export type Action = { type: "click"; x: number; y: number } | { type: "typeText"; text: string } | { type: "pressKey"; key: string } | { type: "scroll"; delta: number };
export interface Frame {
  width: number;
  height: number;
  displayId: string;
  topologyEpoch: number;
  topologyFingerprint: string;
  physicalBounds: { x: number; y: number; width: number; height: number };
  scopeKey: string;
  conversationId: string;
  turnId: string;
}
interface Pending {
  origin: ComputerUseOrigin; turnKey: string; turnId: string; actionDigest: string; positiveVerb: "CONSENT" | "APPROVE";
  resolve: (approved: boolean) => void; timer: NodeJS.Timeout;
}

const KEY_CODES: Record<string, number> = { ENTER: 13, ESCAPE: 27, TAB: 9, BACKSPACE: 8, DELETE: 46, SPACE: 32, LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, HOME: 36, END: 35, PAGEUP: 33, PAGEDOWN: 34 };
const ACTION_SCHEMA = { oneOf: [
  { type: "object", properties: { type: { const: "click" }, x: { type: "integer", minimum: 0 }, y: { type: "integer", minimum: 0 } }, required: ["type", "x", "y"], additionalProperties: false },
  { type: "object", properties: { type: { const: "typeText" }, text: { type: "string", minLength: 1, maxLength: MAX_TYPED_TEXT } }, required: ["type", "text"], additionalProperties: false },
  { type: "object", properties: { type: { const: "pressKey" }, key: { type: "string", enum: Object.keys(KEY_CODES) } }, required: ["type", "key"], additionalProperties: false },
  { type: "object", properties: { type: { const: "scroll" }, delta: { type: "integer", minimum: -600, maximum: 600 } }, required: ["type", "delta"], additionalProperties: false },
] };
export const COMPUTER_USE_DYNAMIC_TOOLS = [
  {
    type: "function", name: "capture_screen",
    description: "Capture the sole active display after explicit user consent in this direct Bot conversation.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    type: "function", name: "perform_actions",
    description: "Request approval for a batch of up to eight typed Windows screen actions. Never submit shell commands or scripts.",
    inputSchema: {
      type: "object",
      properties: { actions: { type: "array", minItems: 1, maxItems: MAX_ACTIONS, items: ACTION_SCHEMA } },
      required: ["actions"], additionalProperties: false,
    },
  },
] as unknown[];

function isRecord(value: unknown): value is Record<string, unknown> { return Boolean(value && typeof value === "object" && !Array.isArray(value)); }
function scopeKey(origin: ComputerUseOrigin): string { return JSON.stringify([origin.platform, origin.accountId, origin.channelId, origin.conversationId, origin.conversationType, origin.senderId, origin.agentId, origin.sessionGeneration ?? null]); }
function turnScopeKey(origin: ComputerUseOrigin, conversationId: string, turnId: string): string { return `${scopeKey(origin)}:${conversationId}:${turnId}`; }
function originFromTurnContext(rawContext: unknown): ComputerUseOrigin | null {
  if (!isRecord(rawContext) || !isRecord(rawContext.origin)) return null;
  const origin = rawContext.origin;
  if (typeof origin.platform !== "string" || typeof origin.accountId !== "string"
    || typeof origin.channelId !== "string" || typeof origin.conversationId !== "string"
    || typeof origin.senderId !== "string" || typeof origin.agentId !== "string"
    || (origin.conversationType !== "direct" && origin.conversationType !== "group")
    || (origin.sessionGeneration !== undefined && typeof origin.sessionGeneration !== "number")) return null;
  return origin as unknown as ComputerUseOrigin;
}
function clean(value: string, max = 300): string { return value.replace(/(?:bearer\s+|api[_-]?key|token|cookie|secret|password)\s*[:=]?\s*[^\s,;]+|\bsk-[A-Za-z0-9_-]+\b/gi, "[redacted]").replace(/(?:[A-Za-z]:[\\/]|\\\\)[^\r\n\s]+/g, "[path]").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, " ").trim().slice(0, max); }
function validateActions(raw: unknown, frame: Frame | undefined): Action[] | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_ACTIONS) return null;
  const result: Action[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.type !== "string") return null;
    if (item.type === "click" && frame && Object.keys(item).every((k) => ["type", "x", "y"].includes(k)) && Number.isInteger(item.x) && Number.isInteger(item.y) && (item.x as number) >= 0 && (item.x as number) < frame.width && (item.y as number) >= 0 && (item.y as number) < frame.height) result.push({ type: "click", x: item.x as number, y: item.y as number });
    else if (item.type === "typeText" && Object.keys(item).every((k) => ["type", "text"].includes(k)) && typeof item.text === "string" && item.text.length > 0 && item.text.length <= MAX_TYPED_TEXT && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(item.text)) result.push({ type: "typeText", text: item.text });
    else if (item.type === "pressKey" && Object.keys(item).every((k) => ["type", "key"].includes(k)) && typeof item.key === "string" && Object.hasOwn(KEY_CODES, item.key)) result.push({ type: "pressKey", key: item.key });
    else if (item.type === "scroll" && Object.keys(item).every((k) => ["type", "delta"].includes(k)) && Number.isInteger(item.delta) && (item.delta as number) !== 0 && Math.abs(item.delta as number) <= 600) result.push({ type: "scroll", delta: item.delta as number });
    else return null;
  }
  return result;
}

export class ComputerUseCapabilityService {
  private readonly pending = new Map<string, Pending>();
  private readonly expired = new Map<string, number>();
  private readonly consents = new Set<string>();
  private readonly frames = new Map<string, Frame>();
  private readonly inputProcesses = new Map<string, ChildProcess>();
  private disposed = false;
  private topologyGeneration = 0;
  private readonly endedTurns = new Set<string>();
  private readonly displayScreen: DisplayTopologyScreen;
  private readonly captureScreen: typeof desktopCapturer;
  private readonly platform: string;
  private readonly executeActionsOverride?: (turnKey: string, frame: Frame, actions: Action[]) => Promise<void>;

  constructor(options: {
    screen?: DisplayTopologyScreen;
    desktopCapturer?: typeof desktopCapturer;
    platform?: string;
    executeActions?: (turnKey: string, frame: Frame, actions: Action[]) => Promise<void>;
  } = {}) {
    this.displayScreen = options.screen ?? screen;
    this.captureScreen = options.desktopCapturer ?? desktopCapturer;
    this.platform = options.platform ?? process.platform;
    this.executeActionsOverride = options.executeActions;
  }

  public async dispose(): Promise<void> {
    this.disposed = true;
    for (const [token, pending] of this.pending) { clearTimeout(pending.timer); pending.resolve(false); this.pending.delete(token); }
    for (const process of this.inputProcesses.values()) process.kill();
    this.inputProcesses.clear(); this.consents.clear(); this.frames.clear();
  }
  public invalidateTopology(): void {
    this.topologyGeneration += 1;
    for (const [token, pending] of this.pending) { clearTimeout(pending.timer); pending.resolve(false); this.pending.delete(token); }
    for (const process of this.inputProcesses.values()) {
      try { process.kill(); } catch { /* The owned input process may already have exited. */ }
    }
    this.inputProcesses.clear();
    this.consents.clear();
    this.frames.clear();
  }

  public handleInboundApproval(origin: ComputerUseOrigin, text: string): { handled: boolean; reply?: string } {
    const match = /^\s*(APPROVE|CONSENT|DENY)\s+([A-Fa-f0-9]{32})\s*$/i.exec(text);
    if (!match) return { handled: false };
    const token = match[2].toUpperCase();
    const pending = this.pending.get(token);
    if (!pending) return this.expired.has(token) ? { handled: true, reply: "This Computer Use approval expired. Please request the action again." } : { handled: false };
    if (scopeKey(pending.origin) !== scopeKey(origin)) return { handled: true, reply: "This approval must come from the original Bot account, conversation, and sender." };
    const command = match[1].toUpperCase();
    if (command !== "DENY" && command !== pending.positiveVerb) return { handled: true, reply: `Reply ${pending.positiveVerb} ${token} or DENY ${token}.` };
    const approved = command !== "DENY";
    this.pending.delete(token); clearTimeout(pending.timer);
    pending.resolve(approved);
    return { handled: true, reply: approved ? "Confirmed. The approved action may proceed." : "Denied. No input was sent." };
  }
  public turnEnded(conversationId: string, turnId: string, rawContext?: unknown): void {
    const origin = originFromTurnContext(rawContext);
    // Without the originating Bot scope, never cancel another account's turn.
    if (!origin) return;
    const turnKey = turnScopeKey(origin, conversationId, turnId);
    this.endedTurns.add(turnKey);
    while (this.endedTurns.size > 512) this.endedTurns.delete(this.endedTurns.values().next().value!);
    for (const [token, pending] of this.pending) if (pending.turnKey === turnKey) { clearTimeout(pending.timer); this.pending.delete(token); pending.resolve(false); }
    for (const [key, frame] of this.frames) if (key === turnKey && frame.turnId === turnId && frame.scopeKey === scopeKey(origin)) this.frames.delete(key);
    this.consents.delete(turnKey);
    const process = this.inputProcesses.get(turnKey);
    process?.kill();
    this.inputProcesses.delete(turnKey);
  }

  public async handleToolCall(call: CodexDynamicToolCall, conversationId: string, rawContext?: unknown): Promise<CodexDynamicToolResponse> {
    const context = rawContext as ComputerUseTurnContext | undefined;
    if (this.disposed || !context || !context.origin || context.origin.conversationType !== "direct" || !context.sendPrompt || call.namespace && call.namespace !== "penguinComputer") return this.reply("Computer Use is unavailable for this request.", false);
    if (this.platform !== "win32") return this.reply("Computer Use is supported only on Windows with one display.", false);
    let topology;
    try { topology = readDisplayTopology(this.displayScreen); } catch { return this.reply("No active display is available; Computer Use is unavailable.", false); }
    if (topology.displayCount !== 1) return this.reply(`Computer Use is supported only with one active display; ${topology.displayCount} are active.`, false);
    const turnKey = turnScopeKey(context.origin, conversationId, call.turnId);
    const operationGeneration = this.topologyGeneration;
    const isOperationCurrent = () => !this.disposed
      && this.topologyGeneration === operationGeneration
      && !this.endedTurns.has(turnKey);
    if (call.tool === "capture_screen") {
      if (call.arguments !== undefined && (!isRecord(call.arguments) || Object.keys(call.arguments).length > 0)) return this.reply("Screen capture accepts no arguments.", false);
      this.frames.delete(turnKey);
    if (!await this.obtainConsent(context, turnKey, call.turnId, isOperationCurrent)) return this.reply("The user did not consent to screen capture.", false);
      if (!isOperationCurrent()) return this.reply("The screen request ended or its display context changed. Request a fresh capture.", false);
      try {
        const captured = await captureDisplayImage({ screen: this.displayScreen, desktopCapturer: this.captureScreen, maximumImageSize: SCREEN_CAPTURE_SIZE });
        if (!isOperationCurrent()) return this.reply("The screen request ended or its display context changed. Request a fresh capture.", false);
        const freshTopology = readDisplayTopology(this.displayScreen);
        if (!sameDisplayTopology(captured.topology, freshTopology) || freshTopology.displayCount !== 1) return this.reply("The display layout changed during capture. Capture again before using Computer Use.", false);
        const image = captured.image; const size = image.getSize();
        const jpeg = image.toJPEG?.(60);
        if (!jpeg?.length) return this.reply("The selected display image could not be encoded safely.", false);
        this.frames.set(turnKey, {
          width: size.width, height: size.height, displayId: captured.display.id,
          topologyEpoch: captured.topology.epoch, topologyFingerprint: captured.topology.fingerprint,
          physicalBounds: { ...captured.display.physicalBounds }, scopeKey: scopeKey(context.origin),
          conversationId, turnId: call.turnId,
        });
        return { contentItems: [{ type: "inputText", text: `Current display id ${captured.display.id}; active displays=${captured.topology.displayCount}; image coordinates are pixels in this ${size.width}x${size.height} image. Display coordinates are physical pixels; the screen image is capped at ${SCREEN_CAPTURE_SIZE.width}x${SCREEN_CAPTURE_SIZE.height}.` }, { type: "inputImage", imageUrl: `data:image/jpeg;base64,${jpeg.toString("base64")}` }], success: true };
      } catch { this.frames.delete(turnKey); return this.reply("Screen capture failed.", false); }
    }
    if (call.tool !== "perform_actions" || !isRecord(call.arguments) || Object.keys(call.arguments).some((key) => key !== "actions")) return this.reply("Unsupported Computer Use request.", false);
    const frame = this.frames.get(turnKey); const actions = validateActions(call.arguments.actions, frame);
    if (!actions || !frame) return this.reply("Action batch failed validation. Capture a fresh screen and use only bounded typed actions.", false);
    if (!this.isFrameCurrent(frame, context, conversationId, call.turnId)) return this.reply("The captured screen is stale or belongs to another request. Capture it again before acting.", false);
    if (!await this.obtainConsent(context, turnKey, call.turnId, isOperationCurrent)) return this.reply("The user did not consent to screen interaction.", false);
    if (!isOperationCurrent() || !this.isFrameCurrent(frame, context, conversationId, call.turnId)) return this.reply("The screen request ended or its display context changed. No input was sent.", false);
    const summary = actions.map((action) => action.type === "click" ? `Click at image coordinates ${action.x}, ${action.y}` : action.type === "typeText" ? `Type text: "${clean(action.text, 100)}"` : action.type === "pressKey" ? `Press ${action.key}` : `Scroll ${action.delta > 0 ? "down" : "up"} ${Math.abs(action.delta)} units`);
    const token = await this.requestApproval(context, turnKey, call.turnId, JSON.stringify(actions), `Review this exact action batch:\n${summary.map((line) => `- ${line}`).join("\n")}\n\nReply exactly: APPROVE {token} or DENY {token}. Expires in 2 minutes.`);
    if (!token) return this.reply("The action batch was not approved. No input was sent.", false);
    if (!isOperationCurrent() || this.frames.get(turnKey) !== frame || !this.isFrameCurrent(frame, context, conversationId, call.turnId)) {
      return this.reply("The screen request ended or its display context changed. No input was sent.", false);
    }
    try {
      await this.execute(turnKey, frame, actions);
      this.frames.delete(turnKey);
      return this.reply(`Approved and completed ${actions.length} typed actions. Capture a fresh screen before more actions.`);
    }
    catch { this.frames.delete(turnKey); return this.reply("Windows input failed; some earlier actions may already have taken effect. Stop and inspect the screen.", false); }
  }

  private async obtainConsent(context: ComputerUseTurnContext, turnKey: string, turnId: string, isCurrent: () => boolean): Promise<boolean> {
    const key = turnKey; if (this.consents.has(key)) return true;
    const accepted = await this.ask(context, turnKey, turnId, "Screen access is needed for this task. A screen image will be sent only to the selected Codex Agent for this reply. Refusal sends no image. Reply CONSENT {token} or DENY {token}.", "consent", "CONSENT");
    if (accepted && isCurrent()) this.consents.add(key);
    else if (!isCurrent()) return false;
    return accepted;
  }

  private isFrameCurrent(frame: Frame, context: ComputerUseTurnContext, conversationId: string, turnId: string): boolean {
    if (frame.scopeKey !== scopeKey(context.origin) || frame.conversationId !== conversationId || frame.turnId !== turnId) return false;
    try {
      const topology = readDisplayTopology(this.displayScreen);
      return topology.displayCount === 1
        && topology.epoch === frame.topologyEpoch
        && topology.fingerprint === frame.topologyFingerprint
        && topology.displays.some((display) => display.id === frame.displayId);
    } catch {
      return false;
    }
  }

  private async requestApproval(context: ComputerUseTurnContext, turnKey: string, turnId: string, digestSource: string, prompt: string): Promise<boolean> {
    const digest = createHash("sha256").update(digestSource).digest("hex");
    return this.ask(context, turnKey, turnId, prompt, digest, "APPROVE");
  }

  private async ask(context: ComputerUseTurnContext, turnKey: string, turnId: string, prompt: string, digest: string, positiveVerb: "CONSENT" | "APPROVE"): Promise<boolean> {
    if (this.pending.size >= 128 || [...this.pending.values()].some((pending) => pending.turnKey === turnKey)) return false;
    const token = randomBytes(16).toString("hex").toUpperCase();
    const body = `${prompt.replaceAll("{token}", token)}\nReply exactly: ${positiveVerb} ${token} or DENY ${token}.`;
    let resolve!: (approved: boolean) => void;
    const response = new Promise<boolean>((done) => { resolve = done; });
    const timer = setTimeout(() => { this.pending.delete(token); this.expired.set(token, Date.now() + 10 * 60_000); for (const [id, expiry] of this.expired) if (expiry <= Date.now()) this.expired.delete(id); resolve(false); }, APPROVAL_TIMEOUT_MS);
    this.pending.set(token, { origin: context.origin, turnKey, turnId, actionDigest: digest, positiveVerb, resolve, timer });
    const delivered = await context.sendPrompt(body).catch(() => false);
    if (!delivered) { clearTimeout(timer); this.pending.delete(token); resolve(false); }
    return response;
  }

  private async execute(turnKey: string, frame: Frame, actions: Action[]): Promise<void> {
    if (this.executeActionsOverride) return this.executeActionsOverride(turnKey, frame, actions);
    const normalized = actions.map((action) => action.type === "click" ? { type: action.type, x: Math.round(frame.physicalBounds.x + action.x / frame.width * frame.physicalBounds.width), y: Math.round(frame.physicalBounds.y + action.y / frame.height * frame.physicalBounds.height) } : action.type === "scroll" ? { type: action.type, delta: action.delta, x: Math.round(frame.physicalBounds.x + frame.physicalBounds.width / 2), y: Math.round(frame.physicalBounds.y + frame.physicalBounds.height / 2) } : action.type === "pressKey" ? { type: action.type, virtualKey: KEY_CODES[action.key] } : action);
    const script = String.raw`$src=@'
using System; using System.Runtime.InteropServices;
public static class P { [StructLayout(LayoutKind.Sequential)] public struct M { public int x,y; public uint d,f,t; public UIntPtr e; } [StructLayout(LayoutKind.Sequential)] public struct K { public ushort v,s; public uint f,t; public UIntPtr e; } [StructLayout(LayoutKind.Explicit,Size=32)] public struct U { [FieldOffset(0)] public M m; [FieldOffset(0)] public K k; } [StructLayout(LayoutKind.Sequential)] public struct I { public uint type; public U u; } [DllImport("user32.dll")] public static extern bool SetCursorPos(int x,int y); [DllImport("user32.dll")] public static extern uint SendInput(uint n,I[] a,int size); [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value); public static bool Click(int x,int y){if(!SetCursorPos(x,y))return false; I[] a=new I[2];a[0].type=0;a[0].u.m.f=2;a[1].type=0;a[1].u.m.f=4;return SendInput(2,a,Marshal.SizeOf(typeof(I)))==2;} public static bool Key(ushort v){I[] a=new I[2];a[0].type=1;a[0].u.k.v=v;a[1].type=1;a[1].u.k.v=v;a[1].u.k.f=2;return SendInput(2,a,Marshal.SizeOf(typeof(I)))==2;} public static bool Text(string s){foreach(char c in s){I[] a=new I[2];a[0].type=1;a[0].u.k.s=c;a[0].u.k.f=4;a[1].type=1;a[1].u.k.s=c;a[1].u.k.f=6;if(SendInput(2,a,Marshal.SizeOf(typeof(I)))!=2)return false;}return true;} public static bool Scroll(int x,int y,int d){if(!SetCursorPos(x,y))return false;I[] a=new I[1];a[0].type=0;a[0].u.m.f=0x800;a[0].u.m.d=unchecked((uint)d);return SendInput(1,a,Marshal.SizeOf(typeof(I)))==1;} }
'@; Add-Type -TypeDefinition $src; $ctx=[P]::SetThreadDpiAwarenessContext([IntPtr](-4)); if($ctx -eq [IntPtr]::Zero){throw 'DPI context unavailable'}; $p=[Console]::In.ReadToEnd()|ConvertFrom-Json; foreach($a in $p.actions){$ok=$false;switch($a.type){click{$ok=[P]::Click($a.x,$a.y)} typeText{$ok=[P]::Text($a.text)} pressKey{$ok=[P]::Key($a.virtualKey)} scroll{$ok=[P]::Scroll($a.x,$a.y,$a.delta)} default{throw 'invalid'}};if(!$ok){throw 'input failed'}};[Console]::Out.WriteLine('{"ok":true}')`;
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    await new Promise<void>((resolve, reject) => {
      const child = spawn("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
      this.inputProcesses.set(turnKey, child); let stdout = "";
      let settled = false;
      const finish = (error?: Error) => { if (settled) return; settled = true; clearTimeout(timer); this.inputProcesses.delete(turnKey); if (error) reject(error); else resolve(); };
      const timer = setTimeout(() => { child.kill(); finish(new Error("typed input timed out")); }, 15_000);
      child.stdout?.on("data", (chunk: Buffer | string) => { stdout = `${stdout}${chunk}`.slice(-500); });
      child.once("error", () => finish(new Error("typed input process failed")));
      child.once("close", (code) => { if (code === 0 && stdout.includes('"ok":true')) finish(); else finish(new Error("typed input failed")); });
      child.stdin?.end(JSON.stringify({ actions: normalized }));
    });
  }

  private reply(text: string, success = true): CodexDynamicToolResponse { return { contentItems: [{ type: "inputText", text: clean(text) }], success }; }
}
