import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HubDocument } from "./hubTypes";
import { parseModelBytes } from "./model";

const LIMIT = 32 * 1024 * 1024;
export const hubHash = (v: unknown): string => createHash("sha256").update(typeof v === "string" ? v : JSON.stringify(v)).digest("hex");
export interface HubStoreOptions { now?: () => string; writer?: (file: string, bytes: string) => void; seed?: HubDocument["projects"]; }
/** Main-only serialized store. A failed read never overwrites the unreadable original. */
export class HubStore {
  private doc: HubDocument;
  private tail: Promise<void> = Promise.resolve();
  private failure = "";
  /** Snapshot hashes already parsed and validated in this process; the hash link is still re-checked every write. */
  private readonly verified = new Set<string>();
  private readonly file: string;
  private readonly now: () => string;
  private readonly writer: (file: string, bytes: string) => void;
  constructor(userDataPath: string, options: HubStoreOptions = {}) {
    this.file = join(userDataPath, "project-hub", "hub-v1.json"); this.now = options.now ?? (() => new Date().toISOString());
    this.writer = options.writer ?? ((file, bytes) => { mkdirSync(dirname(file), { recursive: true }); const tmp = `${file}.${randomUUID()}.tmp`; try { writeFileSync(tmp, bytes, { encoding: "utf8", flag: "wx", mode: 0o600 }); renameSync(tmp, file); } catch (e) { try { unlinkSync(tmp); } catch { /* absent */ } throw e; } });
    this.doc = { schemaVersion: 1, revision: 0, updatedAt: this.now(), projects: options.seed ?? [] };
    if (existsSync(this.file)) try { if (statSync(this.file).size > LIMIT) throw new Error("oversize"); this.doc = this.validate(JSON.parse(readFileSync(this.file, "utf8"))); } catch { this.failure = "Project Hub 数据无法读取，原文件已保留。"; }
  }
  get error(): string { return this.failure; }
  read(): HubDocument { if (this.failure) throw new Error(this.failure); return structuredClone(this.doc); }
  /** Read-only projection over the live document; clone only what leaves the store instead of the whole ledger. */
  view<T>(project: (doc: HubDocument) => T): T { if (this.failure) throw new Error(this.failure); return project(this.doc); }
  async flush(): Promise<void> { await this.tail; }
  private validate(v: unknown): HubDocument {
    if (!v || typeof v !== "object" || (v as HubDocument).schemaVersion !== 1 || !Number.isSafeInteger((v as HubDocument).revision) || !Array.isArray((v as HubDocument).projects) || (v as HubDocument).projects.length > 64) throw new Error("invalid document");
    const doc = v as HubDocument;
    for (const p of doc.projects) {
      if (!p || typeof p.projectId !== "string" || typeof p.rootPath !== "string" || !Array.isArray(p.snapshots) || p.snapshots.length > 200 || !Array.isArray(p.audit) || p.audit.length > 10000 || !Array.isArray(p.observations) || p.observations.length > 500 || !Array.isArray(p.suggestions) || p.suggestions.length > 5000) throw new Error("invalid project");
      if (!p.graph || !["available", "missing", "stale", "invalid"].includes(p.graph.status) || !(p.graph.fingerprint === null || /^[a-f0-9]{64}$/.test(p.graph.fingerprint)) || !(p.graph.reportFingerprint === null || /^[a-f0-9]{64}$/.test(p.graph.reportFingerprint)) || !["available", "missing", "invalid"].includes(p.graph.reportStatus) || !(p.graph.source === null || p.graph.source === "p3" || p.graph.source === "graphify" || p.graph.source === "content")) throw new Error("invalid graph binding");
      if (!Object.hasOwn(p.graph, "contentFingerprint")) { p.graph.contentFingerprint = p.graph.fingerprint; p.graph.status = "stale"; p.graphStatus = "stale"; }
      if (!(p.graph.contentFingerprint === null || /^[a-f0-9]{64}$/.test(p.graph.contentFingerprint))) throw new Error("invalid graph content binding");
      if (typeof p.candidatePending !== "boolean") p.candidatePending = p.candidateVersion !== null && p.candidateVersion !== p.activeVersion;
      if (!Number.isSafeInteger(p.revision) || p.revision < 0 || !(p.removedAt === null || typeof p.removedAt === "string") || !(p.activeVersion === null || Number.isSafeInteger(p.activeVersion) && p.activeVersion >= 1 && p.activeVersion <= p.snapshots.length) || !(p.candidateVersion === null || Number.isSafeInteger(p.candidateVersion) && p.candidateVersion >= 1 && p.candidateVersion <= p.snapshots.length)) throw new Error("invalid project revisions");
      for (let index = 0; index < p.snapshots.length; index++) {
        const s = p.snapshots[index]; if (!s || !/^[a-f0-9]{64}$/.test(s.hash) || !s.model || s.model.applicationReady !== false) throw new Error("invalid snapshot");
        if (createHash("sha256").update(JSON.stringify(s.model)).digest("hex") !== s.hash) throw new Error("snapshot hash chain mismatch");
        const parentHash = index ? p.snapshots[index - 1].hash : null;
        if (!this.verified.has(s.hash)) { const model = parseModelBytes(Buffer.from(JSON.stringify(s.model), "utf8")); if (createHash("sha256").update(JSON.stringify(model)).digest("hex") !== s.hash || model.version !== index + 1 || model.parentHash !== parentHash) throw new Error("snapshot hash chain mismatch"); this.verified.add(s.hash); }
        else if (s.model.version !== index + 1 || s.model.parentHash !== parentHash) throw new Error("snapshot hash chain mismatch");
      }
      if (p.snapshots.length && (p.candidateVersion === null || p.candidateHash !== p.snapshots[p.candidateVersion - 1].hash) || !p.snapshots.length && (p.candidateVersion !== null || p.candidateHash !== null || p.activeVersion !== null)) throw new Error("invalid candidate binding");
      if (p.candidatePending && (p.candidateVersion === null || p.candidateVersion === p.activeVersion)) throw new Error("invalid pending candidate state");
      for (const a of p.audit) if (!a || typeof a.auditId !== "string" || typeof a.action !== "string" || typeof a.reason !== "string" || a.reason.length > 1000) throw new Error("invalid audit");
      for (const s of p.suggestions) { if (!s || typeof s.suggestionId !== "string" || typeof s.key !== "string" || !/^[a-f0-9]{64}$/.test(s.key) || !/^[a-f0-9]{64}$/.test(s.sourceHash) || !["pending", "accepted", "rejected"].includes(s.status)) throw new Error("invalid suggestion"); if (!Array.isArray(s.sourceBindings)) { s.sourceBindings = []; s.needsCheck = true; } if (typeof s.needsCheck !== "boolean") throw new Error("invalid suggestion binding status"); for (const binding of s.sourceBindings) if (!binding || typeof binding.ref !== "string" || binding.ref.length > 240 || binding.ref.startsWith("/") || binding.ref.includes("\\") || binding.ref.split("/").some((part) => !part || part === "." || part === "..") || !["added", "modified", "deleted", "renamed", "copied", "unknown"].includes(binding.status) || !(binding.beforeHash === null || /^[a-f0-9]{64}$/.test(binding.beforeHash) || /^git-blob:[a-f0-9]{40,64}$/.test(binding.beforeHash)) || !(binding.afterHash === null || /^[a-f0-9]{64}$/.test(binding.afterHash))) throw new Error("invalid source binding"); }
    }
    if (Buffer.byteLength(JSON.stringify(doc)) > LIMIT) throw new Error("oversize"); return doc;
  }
  transaction<T>(mutate: (draft: HubDocument) => { value: T; write: boolean } | Promise<{ value: T; write: boolean }>): Promise<T> {
    const task = this.tail.then(async () => { if (this.failure) throw new Error(this.failure); const draft = this.read(); const result = await mutate(draft); if (!result.write) return result.value; draft.revision++; draft.updatedAt = this.now(); const valid = this.validate(draft), bytes = JSON.stringify(valid, null, 2); if (Buffer.byteLength(bytes) > LIMIT) throw new Error("Project Hub 数据达到容量限制。"); try { this.writer(this.file, bytes); } catch { throw new Error("Project Hub 原子保存失败。"); } this.doc = valid; return result.value; });
    this.tail = task.then(() => undefined, () => undefined); return task;
  }
}
