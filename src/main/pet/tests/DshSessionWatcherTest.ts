import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { constants, zstdCompressSync } from "node:zlib";
import assert from "node:assert/strict";
import { DshSessionWatcher } from "../DshSessionWatcher";
import type { AgentExternalEvent } from "../perceptionTypes";

const cwd = "E:\\work\\ProjectAlpha";
let nextSeq = 0;
let fakeNow = 1_000_000;
function projectKey(value: string): string {
  let out = "", run = false;
  for (let i = 0; i < value.length; i++) { const ch = value[i]!, n = value.charCodeAt(i);
    if (ch === "/" || ch === "\\" || ch === ":") { if (!run) out += "-"; run = true; }
    else if (ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch)) { out += ch; run = false; }
    else { out += "~" + n.toString(16).toUpperCase().padStart(4, "0"); run = false; }
  }
  return "--" + ((out.replace(/^-+/, "") || "root").slice(0, 251)) + "--";
}
function sessionDir(root: string, id: string): string {
  const encoded = id.replace(/[^A-Za-z0-9._-]/g, (ch) => "~" + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0"));
  return join(root, projectKey(cwd), encoded);
}
function header(id: string, parentSession?: string, options: { origin?: string; isSeeded?: boolean } = {}): string {
  return JSON.stringify({ type: "session", version: 4, id, createdAt: Date.now(), cwd, isSeeded: options.isSeeded ?? false, delegationDepth: 0, ...(parentSession ? { parentSession } : {}), ...(options.origin ? { origin: options.origin } : {}) });
}
function event(type: string, turn: number, data: Record<string, unknown> = {}): string {
  nextSeq++; fakeNow += 10;
  return JSON.stringify({ seq: nextSeq, time: fakeNow, type, data: { turn, ...data } });
}
function logText(id: string, events: string[], parent?: string, options: { origin?: string; isSeeded?: boolean } = {}): string { return [header(id, parent, options), ...events, ""].join("\n"); }
function writeLog(root: string, id: string, text: string, compressed = true): string {
  const dir = sessionDir(root, id); mkdirSync(dir, { recursive: true });
  const file = join(dir, compressed ? "session.v4.jsonl.zstd" : "session.v4.jsonl");
  if (!compressed) writeFileSync(file, text);
  else {
    const lines = text.split("\n").filter(Boolean);
    // Match the official writer: header and each append batch are independent, checksummed frames.
    writeFileSync(file, Buffer.concat([zstd(lines[0] + "\n"), zstd(lines.slice(1).join("\n") + "\n")]));
  }
  return file;
}
function appendFrame(file: string, payload: string): void {
  const fs = require("node:fs") as typeof import("node:fs");
  fs.appendFileSync(file, zstd(payload));
}
function zstd(value: string): Buffer { return zstdCompressSync(value, { params: { [constants.ZSTD_c_checksumFlag!]: 1 } }); }
async function watcherFor(root: string, events: AgentExternalEvent[]) {
  const watcher = new DshSessionWatcher({ sessionsDir: root, onEvent: (value) => events.push(value), now: () => fakeNow });
  const internal = watcher as unknown as { running: boolean; scan(): Promise<void> };
  internal.running = true;
  return { watcher, scan: internal.scan.bind(watcher) };
}
async function testWatcher(): Promise<void> {
  const unicodeRoot = mkdtempSync(join(tmpdir(), "penguin-dsh-unicode-"));
  try {
    const outputs: AgentExternalEvent[] = [];
    const file = writeLog(unicodeRoot, "unicode", logText("unicode", [event("turn/start", 1), event("step/start", 1, { step: 1 })]).replace('"version":4', '"version":4,"note":"literal �"'));
    const setup = await watcherFor(unicodeRoot, outputs);
    try {
      await setup.scan();
      assert.equal((setup.watcher as unknown as { readCache: Map<string, unknown> }).readCache.size, 1, "valid UTF-8 replacement glyph is accepted");
      const rawFile = join(sessionDir(unicodeRoot, "malformed"), "session.v4.jsonl");
      mkdirSync(sessionDir(unicodeRoot, "malformed"), { recursive: true });
      const malformed = Buffer.from(logText("malformed", [event("turn/start", 1), event("step/start", 1, { step: 1 })]));
      malformed[malformed.indexOf(0x7b) + 1] = 0xff;
      writeFileSync(rawFile, malformed);
      await setup.scan();
      assert.equal((setup.watcher as unknown as { readCache: Map<string, unknown> }).readCache.size, 1, "malformed UTF-8 bytes are rejected");
      void file;
    } finally { setup.watcher.stop(); }
  } finally { rmSync(unicodeRoot, { recursive: true, force: true }); }

  const expandedRoot = mkdtempSync(join(tmpdir(), "penguin-dsh-expanded-"));
  try {
    const outputs: AgentExternalEvent[] = [];
    const dir = sessionDir(expandedRoot, "expanded"); mkdirSync(dir, { recursive: true });
    const file = join(dir, "session.v4.jsonl.zstd");
    const prefix = logText("expanded", [event("turn/start", 1), event("step/start", 1, { step: 1 })]);
    const padding = "x".repeat(7 * 1024 * 1024);
    const frames = [zstd(prefix), zstd(JSON.stringify({ seq: nextSeq + 1, time: ++fakeNow, type: "noise", data: { padding } }) + "\n"), zstd(JSON.stringify({ seq: nextSeq + 2, time: ++fakeNow, type: "noise", data: { padding } }) + "\n"), zstd(JSON.stringify({ seq: nextSeq + 3, time: ++fakeNow, type: "noise", data: { padding } }) + "\n")];
    writeFileSync(file, Buffer.concat(frames));
    assert.ok(frames.reduce((sum, frame) => sum + frame.length, 0) < 16 * 1024 * 1024, "fixture stays below compressed input limit");
    const setup = await watcherFor(expandedRoot, outputs);
    try {
      await setup.scan();
      assert.equal((setup.watcher as unknown as { readCache: Map<string, unknown> }).readCache.size, 1, "realistic compressed fixture with decoded output above 16 MiB is accepted");
    } finally { setup.watcher.stop(); }
  } finally { rmSync(expandedRoot, { recursive: true, force: true }); }

  const oversizedRoot = mkdtempSync(join(tmpdir(), "penguin-dsh-oversized-"));
  try {
    const outputs: AgentExternalEvent[] = [];
    const dir = sessionDir(oversizedRoot, "oversized"); mkdirSync(dir, { recursive: true });
    const file = join(dir, "session.v4.jsonl.zstd");
    const prefix = logText("oversized", [event("turn/start", 1), event("step/start", 1, { step: 1 })]);
    const padding = "y".repeat(7 * 1024 * 1024);
    const frames = [zstd(prefix), ...Array.from({ length: 5 }, (_, i) => zstd(JSON.stringify({ seq: nextSeq + i + 1, time: ++fakeNow, type: "noise", data: { padding } }) + "\n"))];
    writeFileSync(file, Buffer.concat(frames));
    assert.ok(frames.reduce((sum, frame) => sum + frame.length, 0) < 16 * 1024 * 1024, "oversized fixture stays below compressed input limit");
    const setup = await watcherFor(oversizedRoot, outputs);
    try { await setup.scan(); assert.equal((setup.watcher as unknown as { readCache: Map<string, unknown> }).readCache.size, 0, "decoded total above 32 MiB is rejected"); }
    finally { setup.watcher.stop(); }
  } finally { rmSync(oversizedRoot, { recursive: true, force: true }); }

  const root = mkdtempSync(join(tmpdir(), "penguin-dsh-authoritative-"));
  try {
    const events: AgentExternalEvent[] = [];
    const live = logText("live-session", [event("turn/start", 1), event("step/start", 1, { step: 1, transcript: "PRIVATE TOOL ARGUMENT" })]);
    const liveFile = writeLog(root, "live-session", live);
    const setup = await watcherFor(root, events);
    try {
      await setup.scan();
      assert.equal(events.length, 0, "startup history is baseline only, even when open");
      const cached = (setup.watcher as unknown as { readCache: Map<string, { log: unknown }> }).readCache;
      assert.ok(!JSON.stringify([...cached.values()]).includes("PRIVATE TOOL ARGUMENT"), "the internal cache retains only allowlisted lifecycle fields");
      appendFrame(liveFile, event("step/start", 1, { step: 2 }) + "\n");
      await setup.scan();
      assert.equal(events.at(-1)?.lifecycle, "progress");
      assert.equal(events.at(-1)?.occurredAt, new Date(fakeNow).toISOString(), "progress time comes from the recorded step event");
      assert.equal(events.at(-1)?.sessionId, "live-session");
      assert.equal(events.at(-1)?.workspaceLabel, "ProjectAlpha");
      assert.equal(events.at(-1)?.cwd, undefined);
      const beforeEnd = events.length;
      appendFrame(liveFile, event("turn/end", 1, { reason: { kind: "completed" } }) + "\n");
      await setup.scan();
      assert.equal(events.length, beforeEnd + 1);
      assert.equal(events.at(-1)?.lifecycle, "completed");
      assert.equal(events.at(-1)?.occurredAt, new Date(fakeNow).toISOString(), "terminal time comes from the recorded turn/end event");
      assert.equal(events.at(-1)?.turnId, "turn-1");
      await setup.scan();
      assert.equal(events.length, beforeEnd + 1, "terminal is deduplicated");
    } finally { setup.watcher.stop(); }

    const reasonRoot = mkdtempSync(join(tmpdir(), "penguin-dsh-reasons-"));
    try {
      const outputs: AgentExternalEvent[] = [];
      for (const [id, kind, lifecycle] of [
        ["failed", "error", "failed"], ["blocked", "blocked", "failed"], ["aborted", "aborted", "aborted"],
        ["interrupted", "interrupted", "stopped"], ["unknown", "max-tokens", undefined],
      ] as const) {
        const text = logText(id, [event("turn/start", 1), event("step/start", 1, { step: 1 })]);
        writeLog(reasonRoot, id, text);
      }
      const setup = await watcherFor(reasonRoot, outputs);
      try {
        await setup.scan();
        for (const id of ["failed", "blocked", "aborted", "interrupted", "unknown"]) {
          const file = join(sessionDir(reasonRoot, id), "session.v4.jsonl.zstd");
          const kind = id === "failed" ? "error" : id === "unknown" ? "max-tokens" : id;
          appendFrame(file, event("step/start", 1, { step: 2 }) + "\n" + event("turn/end", 1, { reason: { kind, error: { message: "private transcript", code: "SECRET" } } }) + "\n");
        }
        await setup.scan();
        assert.deepEqual(outputs.map((e) => e.lifecycle).sort(), ["aborted", "failed", "failed", "stopped"].sort());
        assert.ok(outputs.every((e) => !JSON.stringify(e).includes("private transcript") && !JSON.stringify(e).includes("SECRET")));
      } finally { setup.watcher.stop(); }
    } finally { rmSync(reasonRoot, { recursive: true, force: true }); }

    const rapidRoot = mkdtempSync(join(tmpdir(), "penguin-dsh-rapid-"));
    try {
      const outputs: AgentExternalEvent[] = [];
      const file = writeLog(rapidRoot, "rapid", logText("rapid", [event("turn/start", 1), event("step/start", 1, { step: 1 })]));
      const setup = await watcherFor(rapidRoot, outputs);
      try {
        await setup.scan();
        appendFrame(file, event("turn/start", 2) + "\n" + event("step/start", 2, { step: 1 }) + "\n");
        await setup.scan();
        assert.deepEqual(outputs.map((e) => e.lifecycle), ["running"], "without a recorded old turn/end, a turn switch does not synthesize a terminal result");
        assert.deepEqual(outputs.map((e) => e.turnId), ["turn-2"]);
      } finally { setup.watcher.stop(); }
    } finally { rmSync(rapidRoot, { recursive: true, force: true }); }

    const rapidTerminalRoot = mkdtempSync(join(tmpdir(), "penguin-dsh-rapid-terminal-"));
    try {
      const outputs: AgentExternalEvent[] = [];
      const file = writeLog(rapidTerminalRoot, "rapid-terminal", logText("rapid-terminal", [event("turn/start", 1), event("step/start", 1, { step: 1 })]));
      const setup = await watcherFor(rapidTerminalRoot, outputs);
      try {
        await setup.scan();
        appendFrame(file, event("step/start", 1, { step: 2 }) + "\n");
        await setup.scan();
        appendFrame(file, event("turn/end", 1, { reason: { kind: "completed" } }) + "\n" + event("turn/start", 2) + "\n" + event("step/start", 2, { step: 1 }) + "\n");
        await setup.scan();
        assert.deepEqual(outputs.map((e) => [e.turnId, e.lifecycle]), [["turn-1", "progress"], ["turn-1", "completed"], ["turn-2", "running"]]);
      } finally { setup.watcher.stop(); }
    } finally { rmSync(rapidTerminalRoot, { recursive: true, force: true }); }

    const startupCloseRoot = mkdtempSync(join(tmpdir(), "penguin-dsh-startup-close-"));
    try {
      const outputs: AgentExternalEvent[] = [];
      const file = writeLog(startupCloseRoot, "startup-close", logText("startup-close", [event("turn/start", 1), event("step/start", 1, { step: 1 })]));
      const setup = await watcherFor(startupCloseRoot, outputs);
      try { await setup.scan(); appendFrame(file, event("turn/end", 1, { reason: { kind: "completed" } }) + "\n"); await setup.scan(); assert.equal(outputs.length, 0, "a baseline open turn closing without observed post-start evidence is silent"); }
      finally { setup.watcher.stop(); }
    } finally { rmSync(startupCloseRoot, { recursive: true, force: true }); }

    const shortSessionRoot = mkdtempSync(join(tmpdir(), "penguin-dsh-short-session-"));
    try {
      const outputs: AgentExternalEvent[] = [];
      writeLog(shortSessionRoot, "baseline", logText("baseline", [event("turn/start", 1), event("step/start", 1, { step: 1 })]));
      const setup = await watcherFor(shortSessionRoot, outputs);
      try {
        await setup.scan();
        const created = writeLog(shortSessionRoot, "short-session", logText("short-session", [event("turn/start", 1), event("step/start", 1, { step: 1 }), event("turn/end", 1, { reason: { kind: "completed" } })]));
        utimesSync(created, 1, 1);
        await setup.scan();
        assert.deepEqual(outputs.map((e) => e.lifecycle), ["running", "completed"], "event times detect a complete between-poll session even when mtime is old");
      } finally { setup.watcher.stop(); }
    } finally { rmSync(shortSessionRoot, { recursive: true, force: true }); }

    const childRoot = mkdtempSync(join(tmpdir(), "penguin-dsh-child-"));
    try {
      const outputs: AgentExternalEvent[] = [];
      writeLog(childRoot, "root", logText("root", [event("turn/start", 1), event("step/start", 1, { step: 1 })]));
      const child = writeLog(childRoot, "child-id", logText("child-id", [event("turn/start", 1), event("step/start", 1, { step: 1 })], "root", { origin: "subagent" }));
      const setup = await watcherFor(childRoot, outputs);
      try {
        await setup.scan();
        appendFrame(child, event("step/start", 1, { step: 2 }) + "\n" + event("turn/end", 1, { reason: { kind: "aborted" } }) + "\n");
        await setup.scan();
        assert.equal(outputs.at(-1)?.sessionId, "child-id");
        assert.equal(outputs.at(-1)?.parentThreadId, "root");
        assert.equal(outputs.at(-1)?.taskScope, "child");
        assert.equal(outputs.at(-1)?.lifecycle, "aborted");
      } finally { setup.watcher.stop(); }
    } finally { rmSync(childRoot, { recursive: true, force: true }); }


    const forkRoot = mkdtempSync(join(tmpdir(), "penguin-dsh-fork-marker-"));
    try {
      const outputs: AgentExternalEvent[] = [];
      const seededEvents = [event("turn/start", 7), event("step/start", 7, { step: 3 }), event("session/end-seed", 7, { inherited: true, privateTranscript: "must be discarded" }), event("turn/start", 8), event("session/end-seed", 8), event("step/start", 8, { step: 9 }), event("session/end-seed", 8, { inherited: true, copiedPrivate: "discard this copied region too" }), event("turn/start", 1), event("step/start", 1, { step: 1 })];
      writeLog(forkRoot, "seeded", logText("seeded", seededEvents, undefined, { isSeeded: true }));
      const ordinaryForkFile = writeLog(forkRoot, "ordinary-fork", logText("ordinary-fork", [event("turn/start", 1), event("step/start", 1, { step: 1 })], "seeded", { origin: "fork" }));
      writeLog(forkRoot, "unmarked-seeded", logText("unmarked-seeded", [event("turn/start", 1), event("session/end-seed", 1), event("step/start", 1, { step: 1 })], undefined, { isSeeded: true }));
      const setup = await watcherFor(forkRoot, outputs);
      try {
        await setup.scan();
        assert.equal(outputs.length, 0);
        const cache = (setup.watcher as unknown as { readCache: Map<string, { log: { events: unknown[] } }> }).readCache;
        const seeded = [...cache.values()].find((entry) => JSON.stringify(entry.log).includes('"id":"seeded"'));
        assert.ok(seeded);
        assert.ok(!JSON.stringify(seeded).includes("must be discarded"));
        assert.ok(!JSON.stringify(seeded).includes("copiedPrivate"), "the last tagged inherited marker is authoritative");
        assert.equal((setup.watcher as unknown as { states: Map<string, { turn: number }> }).states.get("seeded")?.turn, 1, "events before the last official inherited marker are ignored");
        assert.equal((setup.watcher as unknown as { states: Map<string, unknown> }).states.has("unmarked-seeded"), false, "seeded history without the official marker fails closed");
        appendFrame(ordinaryForkFile, event("step/start", 1, { step: 2 }) + "\n");
        await setup.scan();
        assert.equal(outputs.at(-1)?.sessionId, "ordinary-fork");
        assert.equal(outputs.at(-1)?.taskScope, "root", "ordinary fork metadata does not classify a child");
        assert.equal(outputs.at(-1)?.parentThreadId, undefined);
      } finally { setup.watcher.stop(); }
    } finally { rmSync(forkRoot, { recursive: true, force: true }); }

    const nestedRoot = mkdtempSync(join(tmpdir(), "penguin-dsh-nested-"));
    try {
      const outputs: AgentExternalEvent[] = [];
      const grandchild = writeLog(nestedRoot, "grandchild", logText("grandchild", [event("turn/start", 1), event("step/start", 1, { step: 1 })], "child", { origin: "subagent" }));
      writeLog(nestedRoot, "child", logText("child", [event("turn/start", 1), event("step/start", 1, { step: 1 })], "root", { origin: "subagent" }));
      writeLog(nestedRoot, "root", logText("root", [event("turn/start", 1), event("step/start", 1, { step: 1 })]));
      writeLog(nestedRoot, "orphan", logText("orphan", [event("turn/start", 1), event("step/start", 1, { step: 1 })], "absent", { origin: "subagent" }));
      writeLog(nestedRoot, "cycle-a", logText("cycle-a", [event("turn/start", 1), event("step/start", 1, { step: 1 })], "cycle-b", { origin: "subagent" }));
      writeLog(nestedRoot, "cycle-b", logText("cycle-b", [event("turn/start", 1), event("step/start", 1, { step: 1 })], "cycle-a", { origin: "subagent" }));
      const setup = await watcherFor(nestedRoot, outputs);
      try {
        await setup.scan();
        const child = join(sessionDir(nestedRoot, "child"), "session.v4.jsonl.zstd");
        const root = join(sessionDir(nestedRoot, "root"), "session.v4.jsonl.zstd");
        appendFrame(grandchild, event("step/start", 1, { step: 2 }) + "\n");
        appendFrame(child, event("step/start", 1, { step: 2 }) + "\n");
        appendFrame(root, event("step/start", 1, { step: 2 }) + "\n");
        await setup.scan();
        assert.deepEqual(outputs.map((item) => item.sessionId), ["root", "child", "grandchild"], "exact parent transcripts are processed topologically");
        const states = (setup.watcher as unknown as { states: Map<string, unknown> }).states;
        assert.equal(states.has("orphan"), false, "a child with an unavailable parent fails closed");
        assert.equal(states.has("cycle-a"), false, "cyclic parent chains fail closed");
        assert.equal(states.has("cycle-b"), false, "cyclic parent chains fail closed");
        assert.equal(outputs.at(-1)?.sessionId, "grandchild");
        assert.equal(outputs.at(-1)?.parentThreadId, "child");
        assert.equal(outputs.at(-1)?.occurredAt, new Date(fakeNow - 20).toISOString());
        assert.equal(outputs.at(-1)?.lifecycle, "progress");
      } finally { setup.watcher.stop(); }
    } finally { rmSync(nestedRoot, { recursive: true, force: true }); }

    const invalidRoot = mkdtempSync(join(tmpdir(), "penguin-dsh-invalid-"));
    try {
      const outputs: AgentExternalEvent[] = [];
      const file = writeLog(invalidRoot, "partial", logText("partial", [event("turn/start", 1), event("step/start", 1, { step: 1 })]));
      const setup = await watcherFor(invalidRoot, outputs);
      try {
        await setup.scan();
        const fs = require("node:fs") as typeof import("node:fs");
        fs.appendFileSync(file, Buffer.from([0x28, 0xb5, 0x2f]));
        await setup.scan();
        assert.equal(outputs.length, 0, "incomplete final zstd frame rejects entire snapshot");
        fs.truncateSync(file, fs.statSync(file).size - 3);
        appendFrame(file, event("step/start", 1, { step: 2 }) + "\n");
        await setup.scan();
        assert.equal(outputs.at(-1)?.lifecycle, "progress", "a retained state recovers when a torn append becomes readable");
      } finally { setup.watcher.stop(); }
    } finally { rmSync(invalidRoot, { recursive: true, force: true }); }

    const rawRoot = mkdtempSync(join(tmpdir(), "penguin-dsh-raw-"));
    try {
      const outputs: AgentExternalEvent[] = [];
      const rawFile = writeLog(rawRoot, "raw-session", logText("raw-session", [event("turn/start", 1), event("step/start", 1, { step: 1 })]), false);
      const setup = await watcherFor(rawRoot, outputs);
      try {
        await setup.scan();
        const fs = require("node:fs") as typeof import("node:fs");
        fs.appendFileSync(rawFile, event("step/start", 1, { step: 2 }) + "\n" + event("turn/end", 1, { reason: { kind: "interrupted" } }) + "\n");
        await setup.scan();
        assert.equal(outputs.at(-1)?.lifecycle, "stopped", "raw JSONL recognizes recorded interruption");
        assert.equal(outputs.at(-1)?.terminalReason, "interrupted");
      } finally { setup.watcher.stop(); }
    } finally { rmSync(rawRoot, { recursive: true, force: true }); }
  } finally { rmSync(root, { recursive: true, force: true }); }
}
testWatcher().then(() => console.log("DSH session watcher self-test passed")).catch((error) => { console.error(error); process.exit(1); });
