import { promises as fs, watch, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import type { AgentExternalEvent, AgentExternalLifecycle, AgentTaskActivity, AgentTaskScope } from "./perceptionTypes";

const DEFAULT_SCAN_INTERVAL_MS = 1500, MAX_IDLE_MS = 10 * 60_000;
const MAX_LOG_BYTES = 16 * 1024 * 1024, MAX_DECODED_LOG_BYTES = 32 * 1024 * 1024, MAX_FRAME_OUTPUT = 8 * 1024 * 1024, MAX_EVENTS = 100_000;
const MAX_PROJECT_DIRS = 256, MAX_SESSION_LOGS = 1024;
const MAX_ZSTD_FRAMES = 4096;
const ZSTD_MAGIC = 0xfd2fb528, SESSION_ID = /^[A-Za-z0-9._~-]{1,200}$/;
interface EventRecord { type: string; data: Record<string, unknown>; seq: number; time: number; }
interface SessionLog { id: string; cwd?: string; parentSession?: string; isSubagent: boolean; isSeeded: boolean; events: EventRecord[]; mtimeMs: number; }
interface SessionState { turn: number; open: boolean; step: number; mtimeMs: number; workspaceLabel: string; startTime?: number; progressTime?: number; end?: Record<string, unknown>; endTime?: number; observed: boolean; }
interface CachedRead { size: number; mtimeMs: number; log: SessionLog; }
export interface DshSessionWatcherOptions {
  onEvent: (event: AgentExternalEvent) => void;
  sessionsDir?: string;
  agentId?: string;
  displayName?: string;
  ignoredWorkspaceRoots?: string[];
  scanIntervalMs?: number;
  now?: () => number;
}
function isRecord(value: unknown): value is Record<string, unknown> { return Boolean(value) && typeof value === "object" && !Array.isArray(value); }
function validEventTime(value: number | undefined): value is number { return value !== undefined && Number.isFinite(value) && Math.abs(value) <= 8.64e15; }
function homeDsh(): string { return process.env.DSH_HOME?.trim() || join(homedir(), ".dsh"); }
function normalizePath(path: string): string { return resolve(path).replace(/[\\/]+$/, "").toLowerCase(); }
function isUnder(path: string, root: string): boolean { const p = normalizePath(path), r = normalizePath(root); return p === r || p.startsWith(r + "\\") || p.startsWith(r + "/"); }
function encodeSegment(raw: string): string {
  if (raw === ".") return "~002E"; if (raw === "..") return "~002E~002E"; if (!raw) return "";
  let out = "";
  for (let i = 0; i < raw.length; i++) { const ch = raw[i]!, code = raw.charCodeAt(i); out += ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch) ? ch : "~" + code.toString(16).toUpperCase().padStart(4, "0"); }
  return out;
}
function projectKey(cwd: string): string {
  let out = "", separatorRun = false;
  for (let i = 0; i < cwd.length; i++) {
    const ch = cwd[i]!, code = cwd.charCodeAt(i);
    if (ch === "/" || ch === "\\" || ch === ":") { if (!separatorRun) out += "-"; separatorRun = true; }
    else if (ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch)) { out += ch; separatorRun = false; }
    else { out += "~" + code.toString(16).toUpperCase().padStart(4, "0"); separatorRun = false; }
  }
  return "--" + ((out.replace(/^-+/, "") || "root").slice(0, 251)) + "--";
}
function scanFrames(bytes: Buffer): Buffer[] | null {
  const frames: Buffer[] = []; let offset = 0;
  while (offset < bytes.length) {
    const start = offset;
    if (bytes.length - offset < 5 || bytes.readUInt32LE(offset) !== ZSTD_MAGIC) return null;
    offset += 4; const descriptor = bytes[offset++]!;
    if ((descriptor & 24) !== 0) return null;
    const flag = descriptor >>> 6, single = Boolean(descriptor & 32), checksum = Boolean(descriptor & 4);
    if (!checksum) return null;
    const dictionaryBytes = [0, 1, 2, 4][descriptor & 3]!;
    const contentBytes = flag === 0 ? (single ? 1 : 0) : 1 << flag;
    const rest = (single ? 0 : 1) + dictionaryBytes + contentBytes;
    if (bytes.length - offset < rest) return null;
    offset += rest; let last = false;
    while (!last) {
      if (bytes.length - offset < 3) return null;
      const block = bytes.readUIntLE(offset, 3); offset += 3;
      last = Boolean(block & 1); const type = (block >>> 1) & 3, size = block >>> 3;
      if (type === 3) return null;
      const payload = type === 1 ? 1 : size;
      if (bytes.length - offset < payload) return null;
      offset += payload;
    }
    if (checksum) { if (bytes.length - offset < 4) return null; offset += 4; }
    frames.push(bytes.subarray(start, offset));
    if (frames.length > MAX_ZSTD_FRAMES) return null;
  }
  return frames.length ? frames : null;
}
function parseLines(buffer: Buffer): { header: Record<string, unknown>; events: EventRecord[] } | null {
  if (buffer.length === 0 || buffer[buffer.length - 1] !== 10) return null;
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(buffer); } catch { return null; }
  if (!text) return null;
  const lines = text.split("\n"); if (lines.at(-1) === "") lines.pop();
  if (!lines.length || lines.length > MAX_EVENTS + 1 || lines.some((line) => !line.trim())) return null;
  const values: unknown[] = [];
  try { for (const line of lines) values.push(JSON.parse(line)); } catch { return null; }
  const header = values[0];
  if (!isRecord(header) || header.type !== "session" || typeof header.id !== "string" || !Number.isSafeInteger(header.version) || header.version !== 4) return null;
  const events: EventRecord[] = [];
  let previousSeq = -1, previousTime = -Infinity;
  for (const value of values.slice(1)) {
    if (!isRecord(value) || typeof value.type !== "string" || !isRecord(value.data) || !Number.isSafeInteger(value.seq) || Number(value.seq) <= previousSeq || typeof value.time !== "number" || !Number.isFinite(value.time) || value.time < previousTime) return null;
    previousSeq = Number(value.seq); previousTime = Number(value.time);
    const data: Record<string, unknown> = {};
    if (["turn/start", "step/start", "turn/end"].includes(value.type) && Number.isSafeInteger(value.data.turn)) data.turn = Number(value.data.turn);
    if (value.type === "step/start" && Number.isSafeInteger(value.data.step)) data.step = Number(value.data.step);
    if (value.type === "turn/end" && isRecord(value.data.reason) && typeof value.data.reason.kind === "string") data.reason = { kind: value.data.reason.kind };
    if (value.type === "session/end-seed" && value.data.inherited === true) data.inherited = true;
    events.push({ type: value.type, data, seq: Number(value.seq), time: Number(value.time) });
  }
  return { header, events };
}
function turnMap(events: EventRecord[]): Map<number, { open: boolean; step: number; startTime?: number; progressTime?: number; end?: Record<string, unknown>; endTime?: number }> {
  const map = new Map<number, { open: boolean; step: number; startTime?: number; progressTime?: number; end?: Record<string, unknown>; endTime?: number }>();
  for (const event of events) {
    const data = event.data!, n = data.turn;
    if (!Number.isSafeInteger(n) || Number(n) < 1) continue;
    const turn = Number(n), current = map.get(turn);
    if (event.type === "turn/start") map.set(turn, { open: true, step: 0, ...(validEventTime(event.time) ? { startTime: event.time } : {}) });
    else if (event.type === "step/start" && current) { current.step = Math.max(current.step, Number.isSafeInteger(data.step) ? Number(data.step) : current.step + 1); if (validEventTime(event.time)) current.progressTime = event.time; }
    else if (event.type === "turn/end" && current) { current.open = false; current.end = data; if (validEventTime(event.time)) current.endTime = event.time; }
  }
  return map;
}
function effectiveEvents(log: SessionLog): EventRecord[] | null {
  const boundary = log.events.map((event, index) => event.type === "session/end-seed" && event.data.inherited === true ? index : -1).filter((index) => index >= 0).at(-1) ?? -1;
  if (log.isSeeded && boundary < 0) return null;
  return boundary < 0 ? log.events : log.events.slice(boundary + 1);
}
export class DshSessionWatcher {
  private readonly sessionsDir: string;
  private readonly agentId: string;
  private readonly displayName: string;
  private readonly ignoredWorkspaceRoots: string[];
  private readonly scanIntervalMs: number;
  private readonly now: () => number;
  private readonly states = new Map<string, SessionState>();
  private readonly readCache = new Map<string, CachedRead>();
  private readonly startupWatermark: number;
  private initialScan = true;
  private running = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private watcher: FSWatcher | null = null;
  private scanInFlight = false;
  private scanAgain = false;
  constructor(private readonly options: DshSessionWatcherOptions) {
    this.sessionsDir = options.sessionsDir ?? join(homeDsh(), "sessions");
    this.agentId = options.agentId ?? "local:dsh"; this.displayName = options.displayName ?? "DeepSeek Harness";
    this.ignoredWorkspaceRoots = options.ignoredWorkspaceRoots ?? [];
    this.scanIntervalMs = Math.max(500, options.scanIntervalMs ?? DEFAULT_SCAN_INTERVAL_MS); this.now = options.now ?? Date.now; this.startupWatermark = this.now();
  }
  start(): void {
    if (this.running) return; this.running = true;
    this.timer = setInterval(() => void this.scan(), this.scanIntervalMs);
    try { this.watcher = watch(this.sessionsDir, { recursive: true }, () => void this.scan()); this.watcher.on("error", () => { this.watcher?.close(); this.watcher = null; }); } catch { /* periodic scan recovers */ }
    void this.scan();
  }
  stop(): void { this.running = false; if (this.timer) clearInterval(this.timer); this.timer = null; this.watcher?.close(); this.watcher = null; this.states.clear(); }
  private async scan(): Promise<void> {
    if (!this.running) return;
    if (this.scanInFlight) { this.scanAgain = true; return; }
    this.scanInFlight = true; let enumerated = false;
    try {
      const roots = await fs.readdir(this.sessionsDir, { withFileTypes: true }).catch(() => null); if (!roots) return;
      if (roots.length > MAX_PROJECT_DIRS) return;
      const paths: string[] = [];
      for (const project of roots) if (project.isDirectory()) {
        const projectPath = join(this.sessionsDir, project.name);
        for (const session of await fs.readdir(projectPath, { withFileTypes: true }).catch(() => [])) if (session.isDirectory()) {
          const dir = join(projectPath, session.name);
          for (const file of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) if (file.isFile() && /^session\.v\d+\.jsonl(?:\.zstd)?$/.test(file.name)) {
            paths.push(join(dir, file.name));
            if (paths.length > MAX_SESSION_LOGS) return;
          }
        }
      }
      enumerated = true;
      const highestBySessionDir = new Map<string, string>();
      for (const path of paths) { const key = dirname(path), version = Number(path.match(/session\.v(\d+)/)?.[1]), old = highestBySessionDir.get(key); if (!old || version > Number(old.match(/session\.v(\d+)/)?.[1])) highestBySessionDir.set(key, path); }
      const logs: SessionLog[] = [];
      for (const path of highestBySessionDir.values()) { const log = await this.readLog(path).catch(() => null); if (log) { const events = effectiveEvents(log); if (events) logs.push({ ...log, events }); } }
      const byId = new Map(logs.map((log) => [log.id, log]));
      const ordered: SessionLog[] = [], visiting = new Set<string>(), visited = new Set<string>(), invalid = new Set<string>();
      const visit = (log: SessionLog): boolean => {
        if (visited.has(log.id)) return !invalid.has(log.id);
        if (visiting.has(log.id)) { invalid.add(log.id); return false; }
        visiting.add(log.id);
        if (log.isSubagent) { const parent = log.parentSession ? byId.get(log.parentSession) : undefined; if (!parent || !visit(parent)) invalid.add(log.id); }
        visiting.delete(log.id); visited.add(log.id);
        if (!invalid.has(log.id)) ordered.push(log);
        return !invalid.has(log.id);
      };
      for (const log of logs) visit(log);
      const seen = new Set<string>();
      for (const log of ordered) {
        const cwd = log.cwd ?? "";
        if (cwd && this.ignoredWorkspaceRoots.some((root) => isUnder(cwd, root))) continue;
        const turns = turnMap(log.events), latest = [...turns.entries()].sort((a, b) => b[0] - a[0])[0];
        if (!latest) continue;
        const [turn, current] = latest, previous = this.states.get(log.id);
        const next: SessionState = { turn, open: current.open, step: current.step, mtimeMs: log.mtimeMs, workspaceLabel: cwd ? basename(cwd) : "", ...(current.startTime !== undefined ? { startTime: current.startTime } : {}), ...(current.progressTime !== undefined ? { progressTime: current.progressTime } : {}), ...(current.end ? { end: current.end } : {}), ...(current.endTime !== undefined ? { endTime: current.endTime } : {}), observed: Boolean(previous?.observed) };
        const parent = log.isSubagent && log.parentSession ? { parentThreadId: log.parentSession } : {};
        if (this.initialScan) { this.states.set(log.id, { ...next, observed: false }); seen.add(log.id); continue; }
        if (!previous) {
          if (next.startTime !== undefined && next.startTime > this.startupWatermark && next.endTime !== undefined && next.endTime > this.startupWatermark) { this.emit(log.id, next, "running", parent); if (!next.open) this.emitTerminal(log.id, next, next.end, parent); }
          else if (next.startTime !== undefined && next.startTime > this.startupWatermark && next.open && next.step > 0) this.emit(log.id, next, "running", parent);
          this.states.set(log.id, { ...next, observed: next.startTime !== undefined && next.startTime > this.startupWatermark }); seen.add(log.id);
          continue;
        }
        seen.add(log.id);
        if (next.turn !== previous.turn) {
          if (previous.open && previous.observed) this.emitTerminal(log.id, { ...previous, turn: previous.turn }, turns.get(previous.turn)?.end, parent);
          if (next.open) this.emit(log.id, next, "running", parent);
          else this.emitTerminal(log.id, next, current.end, parent);
        } else if (!previous.open && next.open) this.emit(log.id, next, "running", parent);
        else if (next.open && next.step > previous.step) this.emit(log.id, next, "progress", parent);
        else if (previous.open && !next.open && (previous.observed || (next.startTime !== undefined && next.startTime > this.startupWatermark) || next.step > previous.step)) this.emitTerminal(log.id, next, current.end, parent);
        this.states.set(log.id, { ...next, observed: previous.observed || (next.startTime !== undefined && next.startTime > this.startupWatermark) || (next.open && next.step > previous.step) || (!previous.open && next.open) });
      }
      // Missing, unreadable, truncated, or temporarily replaced files do not prove session deletion.
    } finally {
      this.scanInFlight = false; if (enumerated) this.initialScan = false;
      if (this.scanAgain) { this.scanAgain = false; void this.scan(); }
    }
  }
  private async readLog(path: string): Promise<SessionLog | null> {
    const stat = await fs.stat(path); if (!stat.isFile() || stat.size < 1 || stat.size > MAX_LOG_BYTES) return null;
    const cached = this.readCache.get(path); if (cached?.size === stat.size && cached.mtimeMs === stat.mtimeMs) return cached.log;
    const sessionDir = basename(resolve(path, "..")), projectDir = basename(resolve(path, "..", ".."));
    const bytes = await fs.readFile(path); let parsed: ReturnType<typeof parseLines>;
    if (path.endsWith(".zstd")) {
      const frames = scanFrames(bytes); if (!frames) return null;
      const chunks: Buffer[] = []; let total = 0;
      for (const frame of frames) { const decoded = zstdDecompressSync(frame, { maxOutputLength: MAX_FRAME_OUTPUT }); total += decoded.length; if (total > MAX_DECODED_LOG_BYTES) return null; chunks.push(decoded); }
      parsed = parseLines(Buffer.concat(chunks, total));
    } else parsed = parseLines(bytes);
    if (!parsed) return null;
    const h = parsed.header, id = h.id as string, cwd = h.cwd;
    if (!SESSION_ID.test(id) || encodeSegment(id) !== sessionDir || (cwd !== undefined && typeof cwd !== "string")) return null;
    const physicalVersion = Number(path.match(/session\.v(\d+)\.jsonl/)?.[1]);
    if (physicalVersion !== h.version || (typeof cwd === "string" ? projectKey(cwd) : "_no-cwd") !== projectDir) return null;
    const log = { id, ...(typeof cwd === "string" ? { cwd } : {}), ...(typeof h.parentSession === "string" ? { parentSession: h.parentSession } : {}), isSubagent: h.origin === "subagent", isSeeded: h.isSeeded === true, events: parsed.events, mtimeMs: stat.mtimeMs };
    this.readCache.set(path, { size: stat.size, mtimeMs: stat.mtimeMs, log }); return log;
  }
  private emitTerminal(id: string, state: SessionState, end: Record<string, unknown> | undefined, lineage: { parentThreadId?: string }): void {
    const reason = isRecord(end?.reason) ? end!.reason as Record<string, unknown> : null, kind = reason?.kind;
    if (kind === "completed") this.emit(id, state, "completed", lineage, "unknown");
    else if (kind === "error" || kind === "blocked") this.emit(id, state, "failed", lineage, "host-failure");
    else if (kind === "aborted") this.emit(id, state, "aborted", lineage, "interrupted");
    else if (kind === "interrupted") this.emit(id, state, "stopped", lineage, "interrupted");
  }
  private emit(sessionId: string, state: SessionState, lifecycle: AgentExternalLifecycle, lineage: { parentThreadId?: string }, terminalReason?: "unknown" | "host-failure" | "interrupted"): void {
    const activity: AgentTaskActivity | undefined = lifecycle === "running" || lifecycle === "progress" ? "thinking" : undefined;
    const taskScope: AgentTaskScope = lineage.parentThreadId ? "child" : "root";
    const event: AgentExternalEvent = {
      source: "dsh-session", surface: "cli", lifecycle, eventId: "dsh:" + sessionId + ":" + state.turn + ":" + lifecycle,
      agentId: this.agentId, displayName: this.displayName, sessionId, taskId: "turn-" + state.turn, turnId: "turn-" + state.turn,
      taskScope, isSubagent: Boolean(lineage.parentThreadId), ...(lineage.parentThreadId ? { parentThreadId: lineage.parentThreadId } : {}),
      ...(state.workspaceLabel ? { workspaceLabel: state.workspaceLabel } : {}), ...(activity ? { activity } : {}),
      detail: lifecycle === "completed" ? "DeepSeek Harness task completed" : lifecycle === "failed" ? "DeepSeek Harness task failed" :
        lifecycle === "aborted" || lifecycle === "stopped" ? "DeepSeek Harness task interrupted" : lifecycle === "progress" ? "DeepSeek Harness task progressed" : "DeepSeek Harness task started",
      ...(terminalReason ? { terminalReason } : {}), occurredAt: new Date(lifecycle === "running" ? (validEventTime(state.startTime) ? state.startTime : this.now()) : lifecycle === "progress" ? (validEventTime(state.progressTime) ? state.progressTime : this.now()) : (validEventTime(state.endTime) ? state.endTime : this.now())).toISOString(),
    };
    this.options.onEvent(event);
  }
}
