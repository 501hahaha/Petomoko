import { randomUUID, createHash } from "node:crypto";
import { existsSync, lstatSync, opendirSync, realpathSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { calculate, effectiveVerification, parseModelBytes, recordVerification, type ProgressModel, type AxisStatus, type VerificationClaim } from "./model";
import { id, list, readProjectFile, text as safeText, timestamp } from "./projectInput";
import { HubStore, hubHash } from "./HubStore";
import { observeGit } from "./hubGit";
import { readHubGraph, type GraphResult } from "./hubGraph";
import { buildLocalContentInventory } from "./localContentInventory";
import { generateHubGraph } from "./hubGraphifyRunner";
import type { HubAnalyzer, HubBatchReviewResult, HubCompareResult, HubFileChange, HubGitSummary, HubObservation, HubProject, HubProjectData, HubProjectState, HubSourceBinding, HubStoredProject, HubSuggestion, HubServiceApi, HubVerificationInput } from "./hubTypes";

const NOW = () => new Date().toISOString();
const canonicalRootKey = (root: string): string => process.platform === "win32" ? root.toLowerCase() : root;
const BATCH_REVIEW_REASON = "批量审核通过：确认已复核的源码变化维持当前实现状态；不改变实现或验证结论。";
const BATCH_CLOSED_REASON = "批量复核：该建议未关联可锁定的能力或缺少正式基线，仅关闭建议，不改变实现或验证状态。";
const BATCH_SUPERSEDED_REASON = "批量复核：源码来源已被更新的检测结果取代，仅关闭建议，不改变实现或验证状态。";
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const clone = <T>(value: T): T => structuredClone(value);
function scrub<T>(value: T): T { if (typeof value === "string") return redactSnippet(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ") as T; if (Array.isArray(value)) return value.map((x) => scrub(x)) as T; if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v)])) as T; return value; }
const emptyGit = (): HubGitSummary => ({ available: false, head: null, branch: null, upstream: null, ahead: 0, behind: 0, changed: 0, added: 0, deleted: 0, renamed: 0, resetOrRewrite: false, fingerprint: null, observedAt: NOW() });
const SAFE_EVIDENCE_EXT = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".css", ".html", ".md", ".txt", ".json", ".jsonc", ".py", ".c", ".h", ".cc", ".cpp", ".hpp", ".rs", ".go", ".java", ".vue", ".svelte", ".yaml", ".yml", ".toml", ".xml", ".sql"]);
const VERIFICATION_FILE_BYTES = 2 * 1024 * 1024;
const SENSITIVE_REF = /(^|\/)(\.env(?:\..*)?|credentials?|secrets?|tokens?|cookies?|.*\.(pem|key|p12|pfx|kdbx|sqlite|db|keystore))(\/|$)/i;
const safeEvidenceRef = (ref: string): boolean => !!ref && ref.length <= 240 && !ref.startsWith("/") && !/^[A-Za-z]:/.test(ref) && !ref.includes("\\") && !SENSITIVE_REF.test(ref) && !ref.split("/").some((p) => !p || p === "." || p === "..") && /^[^%?#:]+$/.test(ref);
function redactSnippet(value: string): string {
  return value
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, "[redacted-private-key]")
    .replace(/(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|Bearer\s+[^\s"'<>]+)/gi, "[redacted]")
    .replace(/(["']?(?:client[_-]?secret|access[_-]?token|refresh[_-]?token|api[_-]?key|password|secret|token|connectionstring|authorization)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}\]]+)/gi, '$1"[redacted]"')
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[url omitted]")
    .replace(/[A-Za-z]:[\\/][^\s"'<>]+/g, "[private-path]")
    .replace(/\\\\[^\\\s]+\\[^\\\s]+/g, "[private-path]")
    .replace(/(^|[\s"'=(:])\/[A-Za-z0-9_.~-]+(?:\/[^\s"'`<>;,)}\]]*)*/gm, "$1[private-path]");
}
function hashEvidenceFile(root: string, ref: string, cap = 128 * 1024): { hash: string | null; size: number | null } {
  const unavailable = { hash: null, size: null };
  if (!safeEvidenceRef(ref)) return unavailable;
  try {
    const canonical = realpathSync(root), target = realpathSync(resolve(canonical, ref)), rel = relative(canonical, target);
    if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`) || !safeEvidenceRef(rel.replace(/\\/g, "/"))) return unavailable;
    const bytes = readProjectFile(target, cap);
    return { hash: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
  } catch { return unavailable; }
}
function projectCategory(p: HubStoredProject): HubProject["category"] {
  if (p.graph.source === "p3") return "desktop";
  const model = p.candidateVersion ? p.snapshots[p.candidateVersion - 1]?.model : p.snapshots.at(-1)?.model;
  const paths = model?.modules.flatMap((module) => module.files.map((file) => file.path.toLowerCase())) ?? [];
  const rootFiles = new Set(paths.filter((path) => !path.includes("/")));
  if (p.location === "available") {
    try {
      const directory = opendirSync(p.rootPath);
      try {
        for (let index = 0; index < 256; index++) {
          const entry = directory.readSync();
          if (!entry) break;
          if (!entry.isSymbolicLink()) rootFiles.add(entry.name.toLowerCase());
        }
      } finally { directory.closeSync(); }
    } catch { /* use recorded snapshot paths when the directory disappears */ }
  }
  const rootNames = [...rootFiles];
  const hasRoot = (pattern: RegExp): boolean => rootNames.some(name => pattern.test(name));
  if (rootFiles.has(".eide") || hasRoot(/\.(?:ioc|uvprojx|ewp|syscfg|ccxml)$|^platformio\.ini$/u)) return "firmware";
  if (hasRoot(/\.(?:prjpcb|schdoc|pcbdoc|kicad_pro|kicad_sch|kicad_pcb)$/u)) return "hardware";
  const dependencies = new Set<string>();
  if (rootFiles.has("package.json") && p.location === "available") {
    try {
      const manifest = join(p.rootPath, "package.json");
      if (lstatSync(manifest).isFile()) {
        const { dependencies: runtime, devDependencies } = JSON.parse(readProjectFile(manifest, 128 * 1024).toString("utf8").replace(/^\uFEFF/, ""));
        for (const group of [runtime, devDependencies]) if (group && typeof group === "object" && !Array.isArray(group)) {
          for (const name of Object.keys(group)) dependencies.add(name);
        }
      }
    } catch { /* an invalid manifest does not decide project type */ }
  }
  const uses = (...names: string[]): boolean => names.some(name => dependencies.has(name));
  if (uses("electron", "@tauri-apps/api", "@tauri-apps/cli") || rootFiles.has("src-tauri")) return "desktop";
  if (rootFiles.has("project.config.json") && (rootFiles.has("app.json") || rootFiles.has("miniprogram")) || hasRoot(/\.wxml$/u)) return "mini-program";
  if (uses("react-dom", "vue", "svelte", "@angular/core", "next", "nuxt") || hasRoot(/^index\.html$|\.(?:vue|svelte)$/u)) return "frontend";
  if (uses("express", "fastify", "koa", "@nestjs/core") || hasRoot(/^(?:server|backend)\.(?:ts|js|py|go)$/u)) return "service";
  if (paths.some(ref => /^(?:drivers\/(?:cmsis|stm32)|sourcecode\/bsp)\//u.test(ref)) || /\b(?:stm32\w*|mspm0\w*|firmware|embedded)\b/i.test(p.name)) return "firmware";
  if (paths.some(ref => /\.(?:vue|svelte|tsx|jsx)$/u.test(ref))) return "frontend";
  if (rootFiles.has("package.json") || [...paths, ...rootNames].some(ref => /\.(?:ts|js|py|go|rs|java|cs|c|h|cpp|dart|swift|kt)$/u.test(ref))) return "general";
  return hasRoot(/\.(?:md|rst|adoc)$/u) || paths.some(ref => /\.(?:md|rst|adoc)$/u.test(ref)) ? "documentation" : "unrecognized";
}
const publicProject = (p: HubStoredProject): HubProject => scrub(clone({ projectId: p.projectId, name: p.name, category: projectCategory(p), analysisStatus: p.graph.source === "content" ? "unavailable" : p.graph.source ? "ready" : p.graph.status === "missing" ? "missing" : "unavailable", revision: p.revision, activeVersion: p.activeVersion, candidateHash: p.candidateHash, candidateVersion: p.candidateVersion, candidatePending: p.candidatePending, location: p.location, graphStatus: p.graphStatus, automatic: p.automatic, registeredAt: p.registeredAt, updatedAt: p.updatedAt, removedAt: p.removedAt }));
function modelFromGraph(projectId: string, graph: ReturnType<typeof readHubGraph>, head: string | null): ProgressModel {
  const at = NOW(); const modules = graph.modules; const features = graph.features;
  return { schemaVersion: 1, documentType: "project-intelligence-candidate", projectId, version: 1, parentHash: null, operationId: "graphify-inventory", createdAt: at,
    source: { p1Ref: "graphify-out/graph.json", p1Sha256: graph.fingerprint ?? hash("missing:graph.json"), p2Ref: "graphify-out/GRAPH_REPORT.md", p2Sha256: graph.reportFingerprint ?? hash("missing:GRAPH_REPORT.md"), head: head ?? "unavailable" },
    coverage: { modules: graph.modules.length, sourceFiles: graph.sourceFiles, contentRead: graph.contentRead, focused: 0, partial: 0, inventoryOnly: graph.sourceFiles, unreviewedRisk: ["Graphify inventory only; it does not establish product requirements or completion."] },
    features, modules, workItems: [], manualLocks: [], audit: [{ at, actor: "analyzer", action: "graph-inventory", target: projectId, reason: "Graph structure indexed as unknown; no completion inferred." }], changeSets: [], reviewStatus: "pending", applicationReady: false, delta: null, firstBaselineAt: at, lastFullReviewAt: null, fullReviewCadenceDays: 90 };
}
/**
 * A verification claim is bound to snapshot source hashes. Once the working tree no longer matches the
 * analysed snapshot the claim cannot still be "current", so it is projected as stale until re-analysed.
 */
const MAX_VERIFICATION_BINDINGS = 32;
function featureSourceBindings(model: ProgressModel, feature: ProgressModel["features"][number]): VerificationClaim["sourceBindings"] {
  const files = new Map<string, string>();
  for (const moduleId of feature.moduleIds) {
    const module = model.modules.find((item) => item.id === moduleId); if (!module) continue;
    for (const file of module.files) { if (!/^[a-f0-9]{64}$/u.test(file.sha256) || /^0+$/u.test(file.sha256) || files.has(file.path)) continue; files.set(file.path, file.sha256); }
  }
  return [...files].slice(0, MAX_VERIFICATION_BINDINGS).map(([ref, sha256]) => ({ ref, sha256 }));
}
function dataFor(p: HubStoredProject, version?: number): HubProjectData | null {
  const selectedVersion = version ?? p.activeVersion ?? p.candidateVersion ?? p.snapshots.length; const snap = p.snapshots[selectedVersion - 1]; if (!snap) return null; const m = snap.model;
  const hashes = new Map<string, string | null>();
  const matchesProjectSource = (binding: VerificationClaim["sourceBindings"][number]): boolean => {
    if (!hashes.has(binding.ref)) hashes.set(binding.ref, hashEvidenceFile(p.rootPath, binding.ref).hash);
    return hashes.get(binding.ref) === binding.sha256;
  };
  const view: ProgressModel = { ...m, features: m.features.map(feature => ({ ...feature, verificationClaims: p.location === "available"
    ? feature.verificationClaims.filter(claim => claim.sourceBindings.every(matchesProjectSource)) : [] })) };
  const progress = calculate(view);
  const features = clone(m.features).map((feature, index) => {
    const observed = view.features[index];
    const verification = effectiveVerification(observed, view);
    return { ...feature, verification: verification === "unknown" && observed.verificationClaims.length < feature.verificationClaims.length ? "stale" as const : verification };
  });
  return { overview: { progress, featureCounts: { product: m.features.filter((f) => f.kind === "product").length, engineeringSupport: m.features.filter((f) => f.kind === "engineering-support").length }, moduleCount: m.modules.length, remainingWorkCount: m.workItems.length, activeVersion: p.activeVersion, candidateHash: p.candidateHash }, modules: clone(m.modules), features, work: clone(m.workItems), history: p.snapshots.map((s, i) => ({ version: i + 1, hash: s.hash, parentHash: i ? p.snapshots[i - 1].hash : null, createdAt: s.model.createdAt, operation: s.model.operationId })), analysis: { graphStatus: p.graph.status, graphReportStatus: p.graph.reportStatus, sourceFiles: m.coverage.sourceFiles, contentRead: m.coverage.contentRead, focused: m.coverage.focused, partial: m.coverage.partial, inventoryOnly: m.coverage.inventoryOnly, stale: p.graph.status === "stale" }, evidence: m.features.map((f) => ({ featureId: f.id, refs: clone(f.sourceRefs), claims: clone(f.verificationClaims) })) };
}
function state(p: HubStoredProject): HubProjectState { return scrub({ project: publicProject(p), data: dataFor(p), candidateData: p.candidatePending && p.activeVersion && p.candidateVersion !== p.activeVersion ? dataFor(p, p.candidateVersion ?? undefined) : null, git: clone(p.git), versions: p.snapshots.map((s, i) => ({ version: i + 1, hash: s.hash, parentHash: i ? p.snapshots[i - 1].hash : null, createdAt: s.model.createdAt, operation: s.model.operationId })), suggestions: clone(p.suggestions), observations: clone(p.observations), audit: clone(p.audit) }); }
function audit(p: HubStoredProject, action: string, target: string, reason: string, beforeHash: string | null, afterHash: string | null, actor: "system" | "human" = "system"): void { if (p.audit.length >= 10000) throw new Error("项目审计记录达到容量上限；请导出并归档后再操作。"); p.audit.push({ auditId: randomUUID(), at: NOW(), actor, action, target, reason, beforeHash, afterHash }); }
function buildSourceBindings(root: string, refs: string[], changes: HubFileChange[], expected: Map<string, string | null>): { bindings: HubSourceBinding[]; needsCheck: boolean } {
  const uniqueRefs = [...new Set(refs)], selected = uniqueRefs.slice(0, 64), changeByPath = new Map<string, HubFileChange>(); for (const c of changes) { changeByPath.set(c.path, c); if (c.previousPath) changeByPath.set(c.previousPath, c); }
  const bindings: HubSourceBinding[] = []; let needsCheck = uniqueRefs.length > selected.length, totalBytes = 0;
  for (const ref of selected) {
    if (!safeEvidenceRef(ref)) { needsCheck = true; continue; }
    const change = changeByPath.get(ref); let afterHash: string | null, beforeHash = expected.get(ref) ?? null; let status: HubSourceBinding["status"];
    if (change) { const sourceDeleted = change.status === "deleted" || change.status === "renamed" && change.previousPath === ref; const currentRef = change.status === "renamed" && change.previousPath === ref ? null : ref; status = sourceDeleted ? "deleted" : change.status; if (sourceDeleted) afterHash = null; else if (change.afterHash && currentRef) afterHash = change.afterHash; else { const current = hashEvidenceFile(root, ref); afterHash = current.hash; totalBytes += current.size ?? 0; if (!current.hash || totalBytes > 4 * 1024 * 1024) needsCheck = true; } beforeHash = change.beforeHash ?? beforeHash; }
    else { const current = hashEvidenceFile(root, ref); afterHash = current.hash; totalBytes += current.size ?? 0; status = "unknown"; if (!current.hash || totalBytes > 4 * 1024 * 1024) needsCheck = true; }
    if (!beforeHash && status !== "added") needsCheck = true;
    bindings.push({ ref, status, beforeHash, afterHash });
  }
  return { bindings, needsCheck };
}
function verifySourceBindings(root: string, bindings: HubSourceBinding[]): boolean {
  if (!bindings.length) return false;
  for (const binding of bindings) { if (!safeEvidenceRef(binding.ref)) return false; const current = hashEvidenceFile(root, binding.ref); if (binding.afterHash !== current.hash) return false; if (!current.hash && existsSync(resolve(root, binding.ref))) return false; }
  return true;
}
function addSuggestion(p: HubStoredProject, moduleIds: string[], paths: string[], sourceHash: string, featureId: string | null = null, sourceBindings: HubSuggestion["sourceBindings"] = [], needsCheck = false): void {
  const model = p.candidateVersion ? p.snapshots[p.candidateVersion - 1]?.model : p.snapshots.at(-1)?.model; const feature = model?.features.find((f) => f.id === featureId); const title = feature ? `复核能力：${feature.title}` : paths.length ? `复核源码变更（${paths.length} 项）` : "复核项目状态"; const key = hash({ sourceHash, moduleIds: [...moduleIds].sort(), paths: [...paths].sort(), featureId });
  if (p.suggestions.some((s) => s.key === key)) return; if (p.suggestions.length >= 5000) throw new Error("项目建议历史达到容量上限；请先归档项目。");
  const suggestion: HubSuggestion = { suggestionId: randomUUID(), key, title, detail: "Git 变更仅作为复核线索。请检查关联模块及证据后人工决定实现状态；不会自动改变能力状态或验证结论。", featureId, evidence: sourceBindings.slice(0, 40).map((binding) => ({ ref: binding.ref, ...(binding.afterHash ? { sha256: binding.afterHash } : {}), kind: "source", freshness: binding.afterHash ? "current-bound" : "pending" })), sourceHash, sourceBindings: clone(sourceBindings), needsCheck, status: "pending", decisionReason: "", createdAt: NOW(), updatedAt: NOW() }; p.suggestions.push(suggestion);
}

export interface ProjectHubServiceOptions { userDataPath: string; candidatePath?: string; expectedCandidateHash?: string; builtinRootPath?: string; analyzer?: HubAnalyzer; now?: () => string; graphGenerator?: (root: string) => Promise<GraphResult | null>; }
export class ProjectHubService implements HubServiceApi {
  readonly store: HubStore;
  constructor(private readonly options: ProjectHubServiceOptions) { this.store = new HubStore(options.userDataPath, { now: options.now }); }
  private generateGraph(root: string): Promise<GraphResult | null> { return this.options.graphGenerator ? this.options.graphGenerator(root) : generateHubGraph(root); }
  async flush(): Promise<void> { await this.store.flush(); }
  async listProjects(): Promise<HubProject[]> { return this.store.view((doc) => doc.projects.filter((p) => !p.removedAt).map(publicProject)); }
  isRegisteredRoot(rootPath: string): boolean {
    try { const rootKey = canonicalRootKey(realpathSync(rootPath)); return this.store.read().projects.some((project) => canonicalRootKey(project.rootPath) === rootKey); } catch { return false; }
  }
  async addProject(rootPath: string): Promise<{ project: HubProject; state: HubProjectState }> {
    let root: string; try { root = realpathSync(rootPath); if (!statSync(root).isDirectory()) throw new Error(); } catch { throw new Error("请选择可读取的本地工程目录。"); }
    const current = await observeGit(root); let graph = readHubGraph(root); let candidate = graph.model ?? null;
    if (graph.model && this.hasStaleSources(root, graph.model.modules)) graph = { ...graph, status: "stale" };
    const builtin = !!this.options.builtinRootPath && canonicalRootKey(root) === (() => { try { return canonicalRootKey(realpathSync(this.options.builtinRootPath!)); } catch { return ""; } })();
    if (!candidate && !builtin && graph.status !== "available") { const generated = await this.generateGraph(root); if (generated?.status === "available") graph = generated; else { const fallback = buildLocalContentInventory(root); if (fallback.model) graph = fallback; } candidate = graph.model ?? null; }
    if (builtin && graph.model && this.options.expectedCandidateHash && graph.fingerprint !== this.options.expectedCandidateHash) { graph = { ...graph, status: "invalid", model: undefined, error: "Pinned P3 hash mismatch" }; candidate = null; }
    if (!candidate && builtin && this.options.candidatePath) candidate = this.loadP3(this.options.candidatePath);
    return this.store.transaction((doc) => {
      const rootKey = canonicalRootKey(root);
      let p = doc.projects.find((x) => canonicalRootKey(x.rootPath) === rootKey);
      if (p) { p.location = "available"; const reopened = !!p.removedAt; p.removedAt = null; p.revision++; p.updatedAt = NOW(); if (reopened) audit(p, "project-reopened", p.projectId, "已重新登记原本地工程；保留既有 Hub 历史。", null, p.candidateHash, "human"); return { value: { project: publicProject(p), state: state(p) }, write: true }; }
      if (!builtin && graph.status === "available" && this.hasStaleSources(root, graph.modules)) throw new Error("项目内容在导入分析期间已变化，请重试导入。");
      const projectId = `hub:${randomUUID()}`; const model = candidate ?? (graph.status === "available" ? modelFromGraph(projectId, graph, current.summary.head) : null);
      if (model) model.projectId = projectId;
      const snapshots = model ? [{ hash: hash(model), model }] : []; const candidateHash = snapshots[0]?.hash ?? null;
      p = { projectId, name: this.safeProjectLabel(basename(root) || "本地工程"), revision: 0, activeVersion: null, candidateHash, candidateVersion: snapshots.length ? 1 : null, candidatePending: snapshots.length > 0, location: "available", graphStatus: graph.status, automatic: false, registeredAt: NOW(), updatedAt: NOW(), removedAt: null, rootPath: root, git: current.summary, graph: { status: graph.status, fingerprint: graph.fingerprint, contentFingerprint: graph.contentFingerprint, reportStatus: graph.reportStatus, reportFingerprint: graph.reportFingerprint, source: candidate?.operationId === "bounded-content-inventory" ? "content" : graph.model || candidate ? "p3" : graph.status === "available" ? "graphify" : null }, snapshots, suggestions: [], observations: [], audit: [], gitState: { head: current.summary.head, fingerprint: current.summary.fingerprint, branch: current.summary.branch } };
      audit(p, "project-added", projectId, "本地项目已登记；候选基线尚未启用。", null, candidateHash); doc.projects.push(p); return { value: { project: publicProject(p), state: state(p) }, write: true };
    });
  }
  private safeProjectLabel(value: string): string { const label = redactSnippet(value.replace(/[\u0000-\u001f\u007f]/g, " ")).trim().slice(0, 80); return label && !/[A-Za-z]:[\\/]|\\\\/.test(label) ? label : "本地工程"; }
  private hasStaleSources(root: string, modules: ProgressModel["modules"]): boolean {
    let bytesRead = 0;
    const checked = new Map<string, string | null>();
    for (const module of modules) for (const file of module.files) {
      if (!file.sha256 || /^0+$/.test(file.sha256)) continue;
      if (!checked.has(file.path)) {
        const current = hashEvidenceFile(root, file.path);
        checked.set(file.path, current.hash);
        bytesRead += current.size ?? 0;
      }
      if (checked.get(file.path) !== file.sha256 || bytesRead > 8 * 1024 * 1024 || checked.size > 4096) return true;
    }
    return false;
  }
  private loadP3(path: string): ProgressModel | null { try { const bytes = readProjectFile(path, 4 * 1024 * 1024); const digest = createHash("sha256").update(bytes).digest("hex"); if (this.options.expectedCandidateHash && digest !== this.options.expectedCandidateHash) return null; const m = parseModelBytes(bytes); if (m.reviewStatus !== "pending" || m.applicationReady !== false) return null; return m; } catch { return null; } }
  private get(doc: { projects: HubStoredProject[] }, id: string): HubStoredProject { const p = doc.projects.find((x) => x.projectId === id); if (!p) throw new Error("项目不存在。"); return p; }
  async getState(projectId: string): Promise<HubProjectState> { return this.store.view((doc) => state(this.get(doc, projectId))); }
  async refresh(projectId: string): Promise<HubProjectState> { return this.refreshInternal(projectId, false); }
  async refreshAnalysis(projectId: string): Promise<HubProjectState> { return this.refreshInternal(projectId, true); }
  private async refreshInternal(projectId: string, fullAnalysis: boolean): Promise<HubProjectState> {
    const read = this.get(this.store.read(), projectId); const available = existsSync(read.rootPath); const git = available ? await observeGit(read.rootPath, read.gitState) : { summary: emptyGit(), paths: [], files: [], commits: [], historyUncertain: !!read.gitState.head };
    const recordedCandidate = read.candidateVersion ? read.snapshots[read.candidateVersion - 1]?.model : read.snapshots.at(-1)?.model;
    let graph = fullAnalysis && available ? readHubGraph(read.rootPath, { readSourceContent: true }) : { status: read.graph.status, fingerprint: read.graph.fingerprint, contentFingerprint: read.graph.contentFingerprint, reportStatus: read.graph.reportStatus, reportFingerprint: read.graph.reportFingerprint, modules: recordedCandidate?.modules ?? [], features: recordedCandidate?.features ?? [], sourceFiles: recordedCandidate?.coverage.sourceFiles ?? 0, contentRead: 0 };
    if (fullAnalysis && available && graph.status !== "available" && read.graph.source !== "p3") { const generated = await this.generateGraph(read.rootPath); if (generated?.status === "available") graph = generated; else { const fallback = buildLocalContentInventory(read.rootPath); if (fallback.model) graph = fallback; } }
    const graphChanged = git.files.some((change) => change.path === "graphify-out/graph.json" && change.afterHash !== graph.fingerprint || change.path === "graphify-out/GRAPH_REPORT.md" && change.afterHash !== graph.reportFingerprint);
    const sourceChanged = git.files.some((change) => graph.modules.some((m) => m.files.some((f) =>
      f.path === change.path && change.afterHash !== f.sha256
      || change.status === "renamed" && f.path === change.previousPath && change.path !== f.path,
    )));
    const p3Changed = read.graph.source === "p3" && git.paths.some((path) => path === "docs/project-intelligence/p3/candidates/v1/PROJECT_BASELINE.P3.candidate.json");
    if (available && graph.status === "available" && (fullAnalysis ? this.hasStaleSources(read.rootPath, graph.modules) : graphChanged || sourceChanged || p3Changed)) graph = { ...graph, status: "stale" };
    return this.store.transaction((doc) => { const p = this.get(doc, projectId); if (fullAnalysis && p.revision !== read.revision) throw new Error("项目在分析期间已变化，请刷新后重新分析。"); if (fullAnalysis && available && graph.status === "available" && this.hasStaleSources(read.rootPath, graph.modules)) graph = { ...graph, status: "stale" }; const gitChanged = available && p.git.fingerprint !== git.summary.fingerprint; const candidateChanged = fullAnalysis && graph.status === "available" && (p.graph.contentFingerprint !== graph.contentFingerprint || p.graph.reportFingerprint !== graph.reportFingerprint || !p.candidateVersion); const stateChanged = p.location !== (available ? "available" : "missing") || gitChanged || p.graphStatus !== graph.status || p.graph.fingerprint !== graph.fingerprint || p.graph.contentFingerprint !== graph.contentFingerprint || p.graph.reportFingerprint !== graph.reportFingerprint; p.location = available ? "available" : "missing"; if (available) p.git = git.summary; p.graphStatus = graph.status; p.graph = { ...p.graph, status: graph.status, fingerprint: graph.fingerprint, contentFingerprint: graph.contentFingerprint, reportStatus: graph.reportStatus, reportFingerprint: graph.reportFingerprint }; p.updatedAt = NOW();
      const old = p.gitState; const changed = available && git.summary.fingerprint !== old.fingerprint; const oldHead = old.head; const rewrote = !!oldHead && !!git.summary.head && oldHead !== git.summary.head && !git.paths.length && git.summary.branch === old.branch;
      if (changed) { const candidate = p.candidateVersion ? p.snapshots[p.candidateVersion - 1]?.model : p.snapshots.at(-1)?.model; const modules = candidate?.modules ?? []; const maps = (m: typeof modules[number], path: string) => path === m.path || path.startsWith(`${m.path}/`) || m.files.some((f) => path === f.path || path.startsWith(`${f.path}/`)); let impact = modules.filter((m) => git.paths.some((path) => maps(m, path))).map((m) => m.id); const neighbors = modules.filter((m) => m.dependencies.some((d) => impact.includes(d)) || impact.some((id) => modules.find((x) => x.id === id)?.dependencies.includes(m.id))).map((m) => m.id); impact = [...new Set([...impact, ...neighbors])]; const unmapped = git.paths.filter((path) => !modules.some((m) => maps(m, path))); if (git.historyUncertain) unmapped.push("git-history-unavailable-or-truncated"); const impactedFeatures = candidate?.features.filter((f) => f.moduleIds.some((id) => impact.includes(id))) ?? []; const sourceHash = hash({ git: p.git.fingerprint, graph: p.graph.fingerprint });
        if (impactedFeatures.length) for (const f of impactedFeatures) { const refs = [...new Set([...f.sourceRefs.map((r) => r.ref), ...modules.filter((m) => f.moduleIds.includes(m.id)).flatMap((m) => m.files.map((x) => x.path)), ...git.paths])].slice(0, 64); const expected = new Map([...f.sourceRefs.map((r) => [r.ref, r.sha256 ?? null] as const), ...modules.filter((m) => f.moduleIds.includes(m.id)).flatMap((m) => m.files.map((x) => [x.path, x.sha256] as const))]); const built = buildSourceBindings(read.rootPath, refs, git.files, expected); addSuggestion(p, f.moduleIds.filter((id) => impact.includes(id)), git.paths, sourceHash, f.id, built.bindings, built.needsCheck || git.historyUncertain); }
        else { const refs = [...new Set([...modules.filter((m) => impact.includes(m.id)).flatMap((m) => m.files.map((x) => x.path)), ...git.paths])].slice(0, 64); const expected = new Map(modules.filter((m) => impact.includes(m.id)).flatMap((m) => m.files.map((x) => [x.path, x.sha256] as const))); const built = buildSourceBindings(read.rootPath, refs, git.files, expected); addSuggestion(p, impact, git.paths, sourceHash, null, built.bindings, built.needsCheck || git.historyUncertain); }
        const obs: HubObservation = { observationId: randomUUID(), kind: "git", fingerprint: sourceHash, observedAt: NOW(), head: git.summary.head, graphStatus: graph.status, changedPaths: git.paths.slice(0, 500), impactedModules: impact, unmappedPaths: unmapped.slice(0, 500), git: git.summary, files: git.files, commits: git.commits, historyUncertain: git.historyUncertain }; if (p.observations.length >= 500) throw new Error("Git 变化历史达到容量上限；请归档项目后再刷新。"); p.observations.push(obs); audit(p, rewrote ? "git-reset-or-rewrite-observed" : "git-change-observed", projectId, rewrote ? "HEAD changed without a working-tree path change; review history for reset or rewrite." : "Git change observed; no candidate status changed.", old.fingerprint, git.summary.fingerprint); p.gitState = { head: git.summary.head, fingerprint: git.summary.fingerprint, branch: git.summary.branch }; }
      let appendedCandidate = false;
      if (candidateChanged && graph.status === "available") { const base = graph.model ? clone(graph.model) : modelFromGraph(p.projectId, graph, git.summary.head); const contentInventory = base.operationId === "bounded-content-inventory"; const previous = p.snapshots.at(-1); const active = p.activeVersion ? p.snapshots[p.activeVersion - 1]?.model : previous?.model; base.projectId = p.projectId; base.version = p.snapshots.length + 1; base.parentHash = previous?.hash ?? null; base.operationId = contentInventory ? "bounded-content-inventory" : `analysis-refresh-${randomUUID()}`; base.createdAt = NOW();
        if (active) for (const feature of base.features) { const oldFeature = active.features.find((item) => item.id === feature.id); if (oldFeature && active.manualLocks.includes(feature.id)) { feature.implementation = oldFeature.implementation; if (!base.manualLocks.includes(feature.id)) base.manualLocks.push(feature.id); feature.audit.push({ at: NOW(), actor: "human", action: "manual-lock-preserved", reason: "保留匹配能力已有的人工实现判断；新源码仍需单独核验。" }); } }
        base.audit.push({ at: NOW(), actor: "analyzer", action: contentInventory ? "content-inventory" : "graph-refresh", target: `v${base.version}`, reason: contentInventory ? "Graphify unavailable; generated a bounded content candidate with unknown implementation and verification." : "生成新的待审核结构快照；正式基线未自动改变。" }); const digest = hash(base); p.snapshots.push({ hash: digest, model: base }); p.candidateHash = digest; p.candidateVersion = p.snapshots.length; p.candidatePending = true; p.graph.source = contentInventory ? "content" : graph.model ? "p3" : "graphify"; audit(p, "candidate-refreshed", `v${p.candidateVersion}`, "显式重读分析生成待确认候选；正式基线保持不变。", previous?.hash ?? null, digest); appendedCandidate = true; }
      if (changed || stateChanged || appendedCandidate) p.revision++;
      return { value: state(p), write: changed || stateChanged || appendedCandidate };
    });
  }
  async setAutomatic(projectId: string, enabled: boolean): Promise<HubProjectState> { return this.store.transaction((doc) => { const p = this.get(doc, projectId); p.automatic = enabled; p.revision++; p.updatedAt = NOW(); audit(p, "automatic-review-setting", projectId, enabled ? "按请求刷新分析" : "关闭自动刷新", null, null, "human"); return { value: state(p), write: true }; }); }
  async activateBaseline(input: { projectId: string; expectedRevision: number; candidateHash: string; confirmed: boolean }): Promise<HubProjectState | null> { if (!input.confirmed) return null; await this.refresh(input.projectId); return this.store.transaction((doc) => { const p = this.get(doc, input.projectId); if (p.revision !== input.expectedRevision) throw new Error("项目已变化，请刷新后重试。"); const candidate = p.candidatePending && p.candidateVersion ? p.snapshots[p.candidateVersion - 1] : null; if (!candidate || candidate.hash !== input.candidateHash || p.candidateHash !== input.candidateHash) throw new Error("候选基线来源已变化。"); if (p.location !== "available") throw new Error("工程目录不可访问；不能确认候选基线。"); if (p.graph.source !== "p3" && this.hasStaleSources(p.rootPath, candidate.model.modules)) throw new Error("候选分析期间工程源码已变化；请重新分析后再确认。"); if (p.graph.source === "p3") { const latest = readHubGraph(p.rootPath); if (!latest.model || latest.fingerprint !== p.graph.fingerprint || this.options.expectedCandidateHash && this.options.builtinRootPath && canonicalRootKey(p.rootPath) === canonicalRootKey(realpathSync(this.options.builtinRootPath)) && latest.fingerprint !== this.options.expectedCandidateHash) throw new Error("原始 P3 候选 hash 已变化；拒绝启用。"); } const before = p.activeVersion ? p.snapshots[p.activeVersion - 1]?.hash ?? null : null; p.activeVersion = p.candidateVersion; p.candidatePending = false; p.revision++; p.updatedAt = NOW(); audit(p, "baseline-activated", `v${p.activeVersion}`, "用户明确确认候选基线；候选仍保持 applicationReady=false，不写入项目进度任务。", before, candidate.hash, "human"); return { value: state(p), write: true }; }); }
  async reviewSuggestion(input: { projectId: string; expectedRevision: number; suggestionId: string; decision: "accept" | "reject"; implementation?: AxisStatus; reason: string; confirmed: boolean }): Promise<HubProjectState | null> {
    if (!input.confirmed) return null; const reason = safeText(input.reason, "复核理由", 600, false); if (input.decision !== "accept" && input.decision !== "reject") throw new Error("复核操作无效。"); if (input.implementation !== undefined && !["IMPLEMENTED", "PARTIAL", "DEFECT", "NOT_FOUND", "UNKNOWN"].includes(input.implementation)) throw new Error("实现状态无效。"); await this.refresh(input.projectId);
    return this.store.transaction((doc) => { const p = this.get(doc, input.projectId); const s = p.suggestions.find((x) => x.suggestionId === input.suggestionId); const targetStatus = input.decision === "accept" ? "accepted" : "rejected"; if (s && s.status === targetStatus && s.decisionReason === reason) return { value: state(p), write: false };
      if (p.revision !== input.expectedRevision) throw new Error("项目已变化，请刷新后重试。"); if (!s || s.status !== "pending") throw new Error("建议已处理或不存在。");
      if (input.decision === "reject") { s.status = "rejected"; s.decisionReason = reason; s.updatedAt = NOW(); p.revision++; p.updatedAt = NOW(); audit(p, "suggestion-rejected", s.suggestionId, reason, s.sourceHash, s.sourceHash, "human"); return { value: state(p), write: true }; }
      if (!p.activeVersion || !s.featureId || !input.implementation) throw new Error("接受实现建议需先启用基线，并选择关联能力的实现状态。");
      if (s.sourceHash !== hash({ git: p.git.fingerprint, graph: p.graph.fingerprint })) throw new Error("该建议的源码来源已变化；请重新检测并审核最新建议。");
      if (p.location !== "available" || s.needsCheck || !verifySourceBindings(p.rootPath, s.sourceBindings)) throw new Error("建议所绑定的源码已变化、缺失或无法完整核验；请重新检测后审核最新建议。");
      const before = p.snapshots[p.activeVersion - 1]; const next = clone(before.model); const feature = next.features.find((f) => f.id === s.featureId); if (!feature) throw new Error("关联能力不存在。"); const oldStatus = feature.implementation; feature.implementation = input.implementation; feature.sourceRefs.push(...s.evidence.filter((e) => !feature.sourceRefs.some((r) => r.ref === e.ref && r.sha256 === e.sha256))); feature.audit.push({ at: NOW(), actor: "human", action: "manual-review", reason }); if (!next.manualLocks.includes(feature.id)) next.manualLocks.push(feature.id);
      const pendingCandidate = p.candidatePending && p.candidateVersion && p.candidateVersion !== p.activeVersion ? clone(p.snapshots[p.candidateVersion - 1].model) : null;
      s.status = "accepted"; s.decisionReason = reason; s.updatedAt = NOW(); next.version = p.snapshots.length + 1; next.parentHash = p.snapshots.at(-1)?.hash ?? null; next.operationId = `review-${randomUUID()}`; next.createdAt = NOW(); next.audit.push({ at: NOW(), actor: "human", action: "suggestion-accepted", target: s.suggestionId, reason, before: oldStatus, after: input.implementation }); const nextHash = hash(next); p.snapshots.push({ hash: nextHash, model: next }); p.activeVersion = p.snapshots.length;
      if (pendingCandidate) { const candidateFeature = pendingCandidate.features.find((f) => f.id === s.featureId); if (candidateFeature) { candidateFeature.implementation = input.implementation; candidateFeature.sourceRefs.push(...s.evidence.filter((e) => !candidateFeature.sourceRefs.some((r) => r.ref === e.ref && r.sha256 === e.sha256))); candidateFeature.audit.push({ at: NOW(), actor: "human", action: "manual-lock-preserved", reason: "保留刚确认的人工实现判断；验证状态仍未改变。" }); if (!pendingCandidate.manualLocks.includes(s.featureId)) pendingCandidate.manualLocks.push(s.featureId); }
        pendingCandidate.version = p.snapshots.length + 1; pendingCandidate.parentHash = nextHash; pendingCandidate.operationId = `candidate-preserve-${randomUUID()}`; pendingCandidate.createdAt = NOW(); pendingCandidate.audit.push({ at: NOW(), actor: "human", action: "accepted-status-preserved", target: s.suggestionId, reason: "同步已确认的实现状态；候选仍需独立确认启用。" }); const candidateHash = hash(pendingCandidate); p.snapshots.push({ hash: candidateHash, model: pendingCandidate }); p.candidateVersion = p.snapshots.length; p.candidateHash = candidateHash; p.candidatePending = true; audit(p, "candidate-manual-review-preserved", `v${p.candidateVersion}`, "将人工确认的实现状态复制进待确认候选版本。", nextHash, candidateHash, "human"); }
      p.revision++; p.updatedAt = NOW(); audit(p, "suggestion-accepted", s.suggestionId, reason, before ? hash(before.model) : null, nextHash, "human"); return { value: state(p), write: true }; });
  }
  /**
   * Close out every pending suggestion with one human decision.
   * Suggestions whose source is still current and that map to an ability lock the current implementation
   * status; everything else is closed without touching any state. It never promotes an AI proposal and
   * never changes verification. Closing the stale ones keeps superseded observations from blocking the queue.
   */
  async acceptAllSuggestions(input: { projectId: string; expectedRevision: number; confirmed: boolean }): Promise<HubBatchReviewResult | null> {
    if (!input.confirmed) return null;
    await this.refresh(input.projectId);
    return this.store.transaction((doc) => {
      const p = this.get(doc, input.projectId);
      if (p.revision !== input.expectedRevision) throw new Error("项目已变化，请刷新后重试。");
      const pending = p.suggestions.filter((suggestion) => suggestion.status === "pending");
      if (!pending.length) return { value: { state: state(p), accepted: 0, closed: 0 }, write: false };
      const at = NOW(), sourceHash = hash({ git: p.git.fingerprint, graph: p.graph.fingerprint });
      const active = p.activeVersion ? p.snapshots[p.activeVersion - 1] : null;
      const pendingCandidate = p.candidatePending && p.candidateVersion && p.candidateVersion !== p.activeVersion ? clone(p.snapshots[p.candidateVersion - 1].model) : null;
      const reviewed = active ? clone(active.model) : null;
      const reviewedFeatures = reviewed?.features ?? [];
      const touched = new Set<string>();
      let accepted = 0, closed = 0;
      for (const suggestion of pending) {
        const sourceCurrent = suggestion.sourceHash === sourceHash && !suggestion.needsCheck
          && (!suggestion.sourceBindings.length || (p.location === "available" && verifySourceBindings(p.rootPath, suggestion.sourceBindings)));
        const feature = sourceCurrent && suggestion.featureId && reviewed ? reviewedFeatures.find((item) => item.id === suggestion.featureId) : undefined;
        suggestion.status = "accepted"; suggestion.updatedAt = at;
        if (feature && reviewed) {
          feature.audit.push({ at, actor: "human", action: "batch-review", reason: BATCH_REVIEW_REASON });
          if (!reviewed.manualLocks.includes(feature.id)) reviewed.manualLocks.push(feature.id);
          touched.add(feature.id); suggestion.decisionReason = BATCH_REVIEW_REASON; accepted++;
        } else { suggestion.decisionReason = sourceCurrent ? BATCH_CLOSED_REASON : BATCH_SUPERSEDED_REASON; closed++; }
      }
      const summary = `接受 ${accepted} 项，仅关闭 ${closed} 项`;
      if (reviewed && touched.size) {
        const previous = p.snapshots.at(-1);
        reviewed.version = p.snapshots.length + 1; reviewed.parentHash = previous?.hash ?? null;
        reviewed.operationId = `batch-review-${randomUUID()}`; reviewed.createdAt = at;
        reviewed.audit.push({ at, actor: "human", action: "suggestion-batch-accepted", target: `${touched.size} 项能力`, reason: BATCH_REVIEW_REASON });
        const digest = hash(reviewed);
        p.snapshots.push({ hash: digest, model: reviewed });
        p.activeVersion = p.snapshots.length;
        if (pendingCandidate) {
          for (const featureId of touched) {
            const feature = pendingCandidate.features.find((item) => item.id === featureId); if (!feature) continue;
            feature.audit.push({ at, actor: "human", action: "batch-review-preserved", reason: BATCH_REVIEW_REASON });
            if (!pendingCandidate.manualLocks.includes(featureId)) pendingCandidate.manualLocks.push(featureId);
          }
          pendingCandidate.version = p.snapshots.length + 1; pendingCandidate.parentHash = digest;
          pendingCandidate.operationId = `candidate-batch-review-${randomUUID()}`; pendingCandidate.createdAt = at;
          pendingCandidate.audit.push({ at, actor: "human", action: "batch-review-preserved", target: `${touched.size} 项能力`, reason: "批量审核的人工锁定已同步到待确认候选；候选仍需独立确认启用。" });
          const candidateDigest = hash(pendingCandidate);
          p.snapshots.push({ hash: candidateDigest, model: pendingCandidate });
          p.candidateVersion = p.snapshots.length; p.candidateHash = candidateDigest; p.candidatePending = true;
        }
        audit(p, "suggestion-batch-accepted", summary, BATCH_REVIEW_REASON, previous?.hash ?? null, digest, "human");
      } else audit(p, "suggestion-batch-accepted", summary, BATCH_REVIEW_REASON, null, null, "human");
      p.revision++; p.updatedAt = NOW();
      return { value: { state: state(p), accepted, closed }, write: true };
    });
  }
  /**
   * Record a human verification result against the active baseline. Main derives the source bindings from
   * the snapshot's own module hashes, so a caller cannot claim a verification without current source proof.
   * It never changes the implementation axis and never promotes an AI proposal.
   */
  async pickVerificationEvidence(projectId: string, pickFiles: (root: string) => Promise<string[]>): Promise<string[]> {
    const before = this.store.view(doc => this.get(doc, projectId));
    if (before.removedAt || !before.activeVersion || before.location !== "available") throw new Error("请先启用可访问工程的正式基线。");
    let root: string;
    try { root = realpathSync(before.rootPath); } catch { throw new Error("工程目录不可访问。"); }
    const files = await pickFiles(root);
    if (!files.length) return [];
    const after = this.store.view(doc => this.get(doc, projectId));
    let currentRoot: string;
    try { currentRoot = realpathSync(after.rootPath); } catch { throw new Error("工程目录不可访问。"); }
    if (after.removedAt || after.activeVersion !== before.activeVersion || canonicalRootKey(currentRoot) !== canonicalRootKey(root)) throw new Error("工程或基线已变化，请重新选择证据。");
    if (files.length > 16) throw new Error("一次最多选择 16 份验收证据。");
    const refs = new Set<string>();
    for (const file of files) {
      let ref: string;
      try { ref = relative(root, realpathSync(file)).replace(/\\/g, "/"); }
      catch { throw new Error("有证据文件无法读取，请重新选择。"); }
      if (!safeEvidenceRef(ref) || !hashEvidenceFile(root, ref, VERIFICATION_FILE_BYTES).hash) {
        throw new Error("请选择工程内可读取的证据文件，每份不超过 2 MiB。");
      }
      refs.add(ref);
    }
    return [...refs];
  }
  async recordVerification(input: HubVerificationInput & { confirmed: boolean }): Promise<HubProjectState | null> {
    if (!input.confirmed) return null;
    const featureId = id(input.featureId);
    if (input.result !== "pass" && input.result !== "fail") throw new Error("验证结果无效。");
    const gate = safeText(input.gate, "验证门禁", 240, false);
    const reason = safeText(input.reason, "验证说明", 600, false);
    if (reason.trim().length < 8) throw new Error("请填写至少 8 个字的验证说明。");
    const evidenceRefs = [...new Set(list(input.evidenceRefs, 16).map(String))];
    if (!evidenceRefs.length || evidenceRefs.some((ref) => !safeEvidenceRef(ref))) throw new Error("验证需要工程内的相对证据引用。");
    const validUntil = input.validUntil === null ? null : timestamp(input.validUntil);
    if (validUntil && Date.parse(validUntil) <= Date.parse(NOW())) throw new Error("有效期必须晚于当前时间。");
    await this.refresh(input.projectId);
    return this.store.transaction((doc) => {
      const p = this.get(doc, input.projectId);
      if (p.revision !== input.expectedRevision) throw new Error("项目已变化，请刷新后重试。");
      if (!p.activeVersion) throw new Error("请先启用正式基线，再记录验证证据。");
      if (p.location !== "available") throw new Error("工程目录不可访问，请恢复访问后再记录验证。");
      const active = p.snapshots[p.activeVersion - 1]; const next = clone(active.model);
      const feature = next.features.find((item) => item.id === featureId);
      if (!feature) throw new Error("关联能力不存在。");
      for (const ref of evidenceRefs) if (!hashEvidenceFile(p.rootPath, ref, VERIFICATION_FILE_BYTES).hash) throw new Error("有证据文件不存在或不可读取，请重新选择。");
      const sourceBindings = featureSourceBindings(next, feature);
      if (!sourceBindings.length) throw new Error("该能力没有已记录内容 hash 的源码文件，无法绑定验证结论。");
      if (!sourceBindings.every(binding => hashEvidenceFile(p.rootPath, binding.ref).hash === binding.sha256)) throw new Error("能力源码已变化；请重新分析后再记录验证。");
      const checkedAt = NOW();
      const updated = recordVerification(next, featureId, { result: input.result, gate, checkedAt, validUntil, sourceBindings, evidenceRefs, actor: "human", reason });
      const previous = p.snapshots.at(-1);
      updated.version = p.snapshots.length + 1; updated.parentHash = previous?.hash ?? null;
      updated.operationId = `verification-${randomUUID()}`; updated.createdAt = checkedAt;
      const digest = hash(updated);
      p.snapshots.push({ hash: digest, model: updated });
      p.activeVersion = p.snapshots.length;
      p.revision++; p.updatedAt = NOW();
      audit(p, "verification-recorded", featureId, `${gate}（${input.result === "pass" ? "通过" : "未通过"}）`, previous?.hash ?? null, digest, "human");
      return { value: state(p), write: true };
    });
  }
  async analyzeSuggestion(projectId: string, suggestionId: string): Promise<HubProjectState> {
    const before = this.get(this.store.read(), projectId); const sug = before.suggestions.find((s) => s.suggestionId === suggestionId); if (!sug) throw new Error("建议不存在。"); if (sug.sourceHash !== hash({ git: before.git.fingerprint, graph: before.graph.fingerprint })) throw new Error("该建议的源码来源已变化；请刷新后选择最新建议。");
    if (!this.options.analyzer) return this.store.transaction((doc) => { const p = this.get(doc, projectId), s = p.suggestions.find((x) => x.suggestionId === suggestionId)!; s.detail = "AI 未配置；此项仍待人工核查。"; s.updatedAt = NOW(); audit(p, "ai-review-unavailable", s.suggestionId, "未调用外部服务或模型。", null, s.sourceHash); return { value: state(p), write: true }; });
    const feature = sug.featureId ? before.snapshots.at(-1)?.model.features.find((f) => f.id === sug.featureId) : null; if (!feature) throw new Error("当前没有可供 AI 复核的关联能力。");
    const projectRoot = realpathSync(before.rootPath); const candidates = [...new Set([...feature.sourceRefs.map((e) => e.ref), ...sug.evidence.map((e) => e.ref)])].slice(0, 12); const sources: Array<{ ref: string; sha256: string; text: string; truncated: boolean }> = []; let totalChars = 0;
    for (const ref of candidates) { if (totalChars >= 16_000) break; if (!safeEvidenceRef(ref) || !SAFE_EVIDENCE_EXT.has(extname(ref).toLowerCase())) continue; try { const target = realpathSync(resolve(projectRoot, ref)); const rel = relative(projectRoot, target); if (!rel || rel.startsWith(`..${sep}`) || rel === "..") continue; const bytes = readProjectFile(target, 24 * 1024); let excerpt = bytes.toString("utf8"); if (excerpt.includes("\0")) continue; excerpt = redactSnippet(excerpt); const remaining = Math.min(8000, 16_000 - totalChars); const text = excerpt.slice(0, remaining); if (!text) break; totalChars += text.length; sources.push({ ref: rel.replace(/\\/g, "/"), sha256: createHash("sha256").update(bytes).digest("hex"), text, truncated: text.length < excerpt.length }); } catch { /* inaccessible evidence is omitted */ } }
    if (!sources.length) throw new Error("没有可安全提供给 AI 的有界源码证据。");
    const sourceHash = hash({ git: before.git.fingerprint, graph: before.graph.fingerprint, sources: sources.map(({ ref, sha256 }) => ({ ref, sha256 })) });
    if (sug.aiReview?.sourceHash === sourceHash) return this.getState(projectId);
    const proposed = await this.options.analyzer({ title: redactSnippet(feature.title), description: redactSnippet(feature.description), implementation: feature.implementation, sourceHash, sources });
    const validBeforeRefresh = sources.every((source) => hashEvidenceFile(projectRoot, source.ref).hash === source.sha256); await this.refresh(projectId);
    const fresh = this.get(this.store.read(), projectId); const current = fresh.suggestions.find((s) => s.suggestionId === suggestionId); if (!validBeforeRefresh || !sources.every((source) => hashEvidenceFile(projectRoot, source.ref).hash === source.sha256) || !current || current.status !== "pending" || fresh.git.fingerprint !== before.git.fingerprint || fresh.graph.fingerprint !== before.graph.fingerprint) throw new Error("AI 分析期间工程来源已变化，请重新分析。");
    const allowed = new Map(sources.map((s) => [s.ref, s.sha256]));
    if (!proposed || !["IMPLEMENTED", "PARTIAL", "DEFECT", "NOT_FOUND", "UNKNOWN"].includes(proposed.implementation) || proposed.sourceHash !== sourceHash || !Array.isArray(proposed.evidenceRefs) || !proposed.evidenceRefs.length || proposed.evidenceRefs.length > 12 || proposed.evidenceRefs.some((e) => allowed.get(e.ref) !== e.sha256) || typeof proposed.reason !== "string" || proposed.reason.length > 1000) throw new Error("AI 分析缺少可核验的当前来源绑定。");
    const reason = safeText(proposed.reason, "AI 建议", 600, false);
    return this.store.transaction((doc) => { const p = this.get(doc, projectId), s = p.suggestions.find((x) => x.suggestionId === suggestionId)!; if (!sources.every((source) => hashEvidenceFile(projectRoot, source.ref).hash === source.sha256)) throw new Error("AI 分析来源在写入前发生变化。"); s.aiReview = { implementation: proposed.implementation, reason, sourceHash, evidenceRefs: clone(proposed.evidenceRefs), model: "configured-reviewer", at: NOW() }; s.detail = `AI 建议 ${proposed.implementation}：${reason.slice(0, 500)}（仍待人工确认）`; s.evidence = proposed.evidenceRefs.map((e) => ({ ref: e.ref, sha256: e.sha256, kind: "source", freshness: "current-bound" })); s.updatedAt = NOW(); p.revision++; audit(p, "ai-review-suggestion", s.suggestionId, "只产生待人工确认的分析建议；未改变实现或验证状态。", sug.sourceHash, sourceHash); return { value: state(p), write: true }; });
  }
  async compareVersions(input: { projectId: string; fromVersion: number; toVersion: number }): Promise<HubCompareResult> { const p = this.get(this.store.read(), input.projectId), a = p.snapshots[input.fromVersion - 1], b = p.snapshots[input.toVersion - 1]; if (!a || !b) throw new Error("快照版本不存在。"); const map = <T extends { id: string }>(x: T[]) => new Map(x.map((v) => [v.id, hash(v)])); const changed = <T extends { id: string }>(x: T[], y: T[]) => { const m = map(x), n = map(y); return [...new Set([...m.keys(), ...n.keys()])].filter((id) => m.get(id) !== n.get(id)); }; const beforeFeatures = new Map(a.model.features.map((f) => [f.id, f])), afterFeatures = new Map(b.model.features.map((f) => [f.id, f])); const changedFeatures = changed(a.model.features, b.model.features); return { projectId: p.projectId, fromVersion: input.fromVersion, toVersion: input.toVersion, changedFeatureIds: changedFeatures, changedModuleIds: changed(a.model.modules, b.model.modules), changedWorkIds: changed(a.model.workItems, b.model.workItems), featureChanges: changedFeatures.map((id) => { const before = beforeFeatures.get(id), after = afterFeatures.get(id); return { featureId: id, title: after?.title ?? before!.title, before: before?.implementation ?? null, after: after?.implementation ?? null, beforeVerification: before?.verification ?? null, afterVerification: after?.verification ?? null }; }), progressBefore: calculate(a.model), progressAfter: calculate(b.model), beforeHash: a.hash, afterHash: b.hash }; }
  async rollback(input: { projectId: string; expectedRevision: number; version: number; confirmed: boolean }): Promise<HubProjectState | null> { if (!input.confirmed) return null; await this.refresh(input.projectId); return this.store.transaction((doc) => { const p = this.get(doc, input.projectId); if (p.revision !== input.expectedRevision) throw new Error("项目已变化，请刷新后重试。"); const source = p.snapshots[input.version - 1]; if (!source) throw new Error("快照版本不存在。"); const prev = p.snapshots.at(-1)!; const restored = clone(source.model); restored.version = p.snapshots.length + 1; restored.parentHash = prev.hash; restored.operationId = `rollback-v${input.version}-${randomUUID()}`; restored.createdAt = NOW(); restored.audit.push({ at: NOW(), actor: "human", action: "rollback-copy", target: `v${input.version}`, reason: "恢复为新的候选快照；历史快照未修改。" }); const digest = hash(restored); p.snapshots.push({ hash: digest, model: restored }); p.candidateHash = digest; p.candidateVersion = p.snapshots.length; p.candidatePending = false; p.activeVersion = p.snapshots.length; p.revision++; p.updatedAt = NOW(); audit(p, "rollback-copy", `v${input.version}`, "将历史状态复制为新快照；未修改本地 Git 或源码。", prev.hash, digest, "human"); return { value: state(p), write: true }; }); }
  async removeProject(input: { projectId: string; expectedRevision: number; confirmed: boolean }): Promise<boolean> { if (!input.confirmed) return false; return this.store.transaction((doc) => { const p = this.get(doc, input.projectId); if (p.revision !== input.expectedRevision) throw new Error("项目已变化，请刷新后重试。"); p.removedAt = NOW(); p.revision++; p.updatedAt = NOW(); audit(p, "project-removed", p.projectId, "从项目列表隐藏；本地工程和 Hub 历史均保留。", p.candidateHash, null, "human"); return { value: true, write: true }; }); }
}
