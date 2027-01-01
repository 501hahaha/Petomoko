import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { id, parseProjectJson, readProjectFile, timestamp } from "./projectInput";

const workStatuses = ["not-started", "in-progress", "development-complete", "pending-acceptance", "accepted", "blocked", "cancelled", "unknown"] as const;
type WorkStatus = (typeof workStatuses)[number];

function workStatus(value: unknown): WorkStatus {
  const status = workStatuses.find(item => item === value);
  if (!status) throw new Error("任务状态不受支持。");
  return status;
}

export type AxisStatus = "IMPLEMENTED" | "PARTIAL" | "DEFECT" | "NOT_FOUND" | "UNKNOWN";
export type EvidenceFreshness = "current-bound" | "historical" | "pending" | "unknown" | "stale";
export interface EvidenceRef { ref: string; sha256?: string; kind: "source" | "historical" | "test-definition" | "document"; freshness: EvidenceFreshness; }
export interface VerificationClaim { result: "pass" | "fail"; gate: string; checkedAt: string; validUntil: string | null; sourceBindings: Array<{ ref: string; sha256: string }>; evidenceRefs: string[]; actor: "human" | "analyzer"; reason: string; }
export interface IntelligenceFeature {
  id: string; title: string; description: string; kind: "product" | "engineering-support"; moduleIds: string[];
  implementation: AxisStatus; verification: EvidenceFreshness; reportedVerificationStatus: EvidenceFreshness; weight: number; weightConfirmed: boolean;
  weightBasis: string; priority: "high" | "normal" | "low"; priorityReason: string; confidence: number; confidenceBasis: string;
  lastCheckedAt: string; sourceRefs: EvidenceRef[]; verificationClaims: VerificationClaim[]; audit: Array<{ at: string; actor: "import" | "human" | "analyzer"; action: string; reason: string }>;
}
export interface IntelligenceModule {
  id: string; path: string; featureIds: string[]; dependencies: string[]; files: Array<{ path: string; sha256: string; semanticReview: "focused" | "focused-partial" | "inventory-only" }>;
  coverage: { contentRead: number; focused: number; partial: number; inventoryOnly: number }; pathReviewed: boolean; status: "current" | "stale" | "unknown"; lastCheckedAt: string;
}
export interface IntelligenceWork {
  id: string; key: string; kind: "implementation" | "verification" | "module-review" | "human-decision" | "full-review";
  title: string; description: string; status: WorkStatus | "candidate"; priority: "high" | "normal" | "low";
  moduleIds: string[]; featureIds: string[]; dependsOn: string[]; evidenceRefs: string[];
  existingWorkItemId?: string; mainLink?: { projectId: string; workItemId: string; projectRevision: number; scopeRevision: number; contentRevision: number; status: WorkStatus; observedAt: string };
  createdAt: string; updatedAt: string; completedAt: string | null;
  acceptanceEvidenceRequired: boolean;
}
export interface AuditEntry { at: string; actor: "import" | "human" | "analyzer" | "system"; action: string; target: string; reason: string; before?: unknown; after?: unknown; }
export interface ModelDelta {
  changedFeatureIds: string[]; changedModuleIds: string[]; changedWorkIds: string[]; changedFiles: string[];
  progressBefore: CalculatedProgress; progressAfter: CalculatedProgress; reason: string;
}
export interface ProgressModel {
  schemaVersion: 1; documentType: "project-intelligence-candidate"; projectId: string; version: number;
  parentHash: string | null; operationId: string; createdAt: string; source: { p1Ref: string; p1Sha256: string; p2Ref: string; p2Sha256: string; head: string };
  coverage: { modules: number; sourceFiles: number; contentRead: number; focused: number; partial: number; inventoryOnly: number; unreviewedRisk: string[] };
  features: IntelligenceFeature[]; modules: IntelligenceModule[]; workItems: IntelligenceWork[];
  manualLocks: string[]; audit: AuditEntry[]; changeSets: Array<{ at: string; files: string[]; gitRefs: string[]; impactedModules: string[]; unmappedPaths: string[] }>;
  reviewStatus: "pending"; applicationReady: false; delta: ModelDelta | null; firstBaselineAt: string; lastFullReviewAt: string | null; fullReviewCadenceDays: number;
}
export interface AxisProgress { knownLower: number; knownUpper: number; denominator: number; unknown: number; partial: number; }
export interface CalculatedProgress {
  implementation: Record<"product" | "engineering-support", AxisProgress>;
  verification: Record<"product" | "engineering-support", AxisProgress>;
  analysis: AxisProgress & { contentRead: number; focused: number; partial: number; inventoryOnly: number; modulePathReview: AxisProgress };
  weighted: null | { implementation: Record<"product" | "engineering-support", { lower: number; upper: number }>; verification: Record<"product" | "engineering-support", { lower: number; upper: number }> }; weightedStatus: "not-confirmed" | "confirmed";
}
const sha = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
function stableHash(value: unknown): string {
  let keys = 0;
  const stable = (item: unknown, depth = 0): string => {
    if (++keys > 50000 || depth > 32 || (typeof item === "string" && item.length > 1024 * 1024)) throw new Error("candidate hash input exceeds schema bounds");
    if (Array.isArray(item)) return `[${item.map((child) => stable(child, depth + 1)).join(",")}]`;
    if (item && typeof item === "object") return `{${Object.keys(item).sort().filter((key) => (item as Record<string, unknown>)[key] !== undefined).map((key) => `${JSON.stringify(key)}:${stable((item as Record<string, unknown>)[key], depth + 1)}`).join(",")}}`;
    return JSON.stringify(item) ?? "null";
  };
  const serialized = stable(value); if (Buffer.byteLength(serialized) > 4 * 1024 * 1024) throw new Error("candidate hash input exceeds byte bound");
  return sha(serialized);
}
const isoNow = (): string => new Date().toISOString();
type UnknownRecord = Record<string, unknown>;
const isRecord = (v: unknown): v is UnknownRecord => !!v && typeof v === "object" && !Array.isArray(v);
const fileOrCommitBasis = (basis: string): boolean => /file|commit|\bgit\s+log\b|lines?\s+changed|文件|提交|代码行/i.test(basis);
function safeRef(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 240 || value.startsWith("/") || value.startsWith("~") || value.includes("\\") || /[%?#:]/.test(value) || value.split("/").some((part) => !part || part === "." || part === "..")) throw new Error("invalid relative source reference");
  return value;
}
function validUtcTimestamp(value: unknown): value is string {
  try { timestamp(value); return true; } catch { return false; }
}
function requiredNullableTimestamp(value: unknown): string | null {
  if (value === null) return null;
  return timestamp(value);
}
function moduleIdentifier(value: unknown): string {
  if (typeof value !== "string" || !/^module:[A-Za-z0-9._/-]{1,180}$/.test(value)) throw new Error("invalid source module identifier");
  return value;
}
function requiredArray(value: unknown, name: string): UnknownRecord[] { if (!Array.isArray(value) || value.some((v) => !isRecord(v))) throw new Error(`invalid P2 ${name}`); return value as UnknownRecord[]; }
function p2Text(value: unknown, field: string): string { if (typeof value !== "string" || value.length > 1000) throw new Error(`invalid P2 ${field}`); return value; }
function p2Count(value: unknown, field: string): number { if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(`invalid P2 ${field}`); return value as number; }

/** Import the P2 candidate as analysis input; it never upgrades evidence or weights. */
export function importP2(raw: unknown, now = isoNow()): ProgressModel {
  if (!isRecord(raw) || raw.documentType !== "project-implementation-review-candidate" || raw.applicationReady !== false || raw.reviewStatus !== "pending") throw new Error("P2 candidate contract mismatch");
  const featuresIn = requiredArray(raw.features, "features"); const modulesIn = requiredArray(raw.modules, "modules"); const cov = raw.analysisCoverage;
  if (!Array.isArray(featuresIn) || featuresIn.length !== 55 || !Array.isArray(modulesIn) || modulesIn.length !== 46 || !isRecord(cov)) throw new Error("P2 inventory bounds mismatch");
  const source = raw.sourceBaseline; const git = raw.gitSources;
  if (!isRecord(source) || typeof source.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(source.sha256) || !isRecord(git) || typeof git.head !== "string") throw new Error("P2 source binding missing");
  const modules: IntelligenceModule[] = modulesIn.map((m) => {
    const fileList = requiredArray(m.files, "module files"); const deps = Array.isArray(m.sourceImportDependencyModules) ? m.sourceImportDependencyModules.map(moduleIdentifier) : [];
    const featureIds = Array.isArray(m.featureIds) ? m.featureIds.map((v) => { if (typeof v !== "string") throw new Error("invalid feature mapping"); return id(v); }) : [];
    const semantic = (x: UnknownRecord): "focused" | "focused-partial" | "inventory-only" => x.semanticReview === "focused" ? "focused" : x.semanticReview === "focused-partial" ? "focused-partial" : "inventory-only";
    return { id: moduleIdentifier(m.id), path: safeRef(m.path), featureIds, dependencies: deps,
      files: fileList.map((f) => { const hash = p2Text(f.sha256, "file hash"); if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("invalid P2 file hash"); return { path: safeRef(f.path), sha256: hash, semanticReview: semantic(f) }; }),
      coverage: { contentRead: p2Count(m.contentReadFileCount, "content count"), focused: p2Count(m.semanticReviewFileCount, "focused count"), partial: p2Count(m.semanticPartialFileCount, "partial count"),
        inventoryOnly: Math.max(0, p2Count(m.fileCount, "file count") - p2Count(m.semanticReviewFileCount, "focused count") - p2Count(m.semanticPartialFileCount, "partial count")) }, pathReviewed: m.reviewStatus === "examined", status: "current", lastCheckedAt: now };
  });
  const features: IntelligenceFeature[] = featuresIn.map((f) => {
    const featureId = id(f.id); const sources = requiredArray(f.sourceEvidence, "source evidence"); const historical = requiredArray(f.historicalEvidence, "historical evidence");
    const testRefs = f.testDefinitionRefs; if (!Array.isArray(testRefs)) throw new Error(`evidence contract missing for ${featureId}`);
    if (f.implementationStatus !== "IMPLEMENTED" && f.implementationStatus !== "PARTIAL" && f.implementationStatus !== "DEFECT" && f.implementationStatus !== "NOT_FOUND" && f.implementationStatus !== "UNKNOWN") throw new Error("invalid P2 implementation status");
    if (f.kind !== "product" && f.kind !== "engineering-support") throw new Error("invalid P2 feature kind");
    const moduleIds = Array.isArray(f.moduleIds) ? f.moduleIds.map(moduleIdentifier) : [];
    const evidence: EvidenceRef[] = [
      ...sources.map((e) => ({ ref: safeRef(e.path), sha256: p2Text(e.sha256, "source hash"), kind: "source" as const, freshness: "current-bound" as const })),
      ...historical.map((e) => ({ ref: safeRef(p2Text(e.ref, "historical ref").split("#")[0]), sha256: typeof e.recordSha256 === "string" ? e.recordSha256 : undefined, kind: "historical" as const, freshness: "historical" as const })),
      ...testRefs.map((entry) => { const e = typeof entry === "string" ? { path: entry } : entry; if (!isRecord(e)) throw new Error("invalid test definition reference"); return { ref: safeRef(e.path), sha256: typeof e.sha256 === "string" ? e.sha256 : undefined, kind: "test-definition" as const, freshness: "pending" as const }; }),
      ...(Array.isArray(f.documentScopeRefs) ? requiredArray(f.documentScopeRefs, "document refs").map((entry) => ({ ref: safeRef(p2Text(entry.ref, "document ref").split("#")[0]), kind: "document" as const, freshness: "unknown" as const })) : []),
    ];
    const verification = f.verificationStatus;
    if (verification !== "VERIFIED" && verification !== "PENDING" && verification !== "HISTORICAL" && verification !== "UNKNOWN") throw new Error("invalid P2 verification status");
    return { id: featureId, title: p2Text(f.title, "feature title"), description: p2Text(f.statusRationale ?? f.title, "feature description"), kind: f.kind,
      moduleIds, implementation: f.implementationStatus, verification: "unknown", reportedVerificationStatus: verification === "VERIFIED" ? "current-bound" : verification.toLowerCase() as EvidenceFreshness,
      weight: 1, weightConfirmed: false, weightBasis: "Provisional equal weight for candidate comparison; requires human confirmation and rationale unrelated to source-file or commit counts.",
      priority: f.implementationStatus === "DEFECT" ? "high" : "normal", priorityReason: f.implementationStatus === "DEFECT" ? "P2 identified a contract-backed implementation defect." : "Imported review priority; requires human confirmation.",
      confidence: f.implementationStatus === "UNKNOWN" ? 0.25 : 0.7, confidenceBasis: "Static P2 source review confidence; not runtime validation.", lastCheckedAt: now, sourceRefs: evidence, verificationClaims: [],
      audit: [{ at: now, actor: "import", action: "p2-import", reason: "Imported without promoting review or evidence state." }] };
  });
  const workItems = buildBacklog(features, modules, now);
  return { schemaVersion: 1, documentType: "project-intelligence-candidate", projectId: "penguin-desktop-pet", version: 1, parentHash: null,
    operationId: "p3-first-baseline", createdAt: now,
    source: { p1Ref: safeRef(source.path), p1Sha256: source.sha256, p2Ref: "docs/project-intelligence/p2/PROJECT_BASELINE.P2.candidate.json", p2Sha256: "dcb7d77f026acacb541a608e64b1984ac501308044b9ee98b93b8f724e1fbad3", head: git.head },
    coverage: { modules: 46, sourceFiles: 256, contentRead: p2Count(cov.sourceFilesContentRead, "source file coverage"), focused: p2Count(cov.sourceFilesSemanticFocused, "focused coverage"), partial: p2Count(cov.sourceFilesSemanticPartial, "partial coverage"),
      inventoryOnly: p2Count(cov.sourceFilesContentRead, "source file coverage") - p2Count(cov.sourceFilesSemanticFocused, "focused coverage") - p2Count(cov.sourceFilesSemanticPartial, "partial coverage"),
      unreviewedRisk: ["170/256 files/regions are not fully semantically reviewed: 64 focused-partial with omitted regions plus 106 inventory-only.", "Semantic review scope does not establish requirement completeness or runtime acceptance."] },
    features, modules, workItems, manualLocks: [], audit: [{ at: now, actor: "import", action: "first-baseline", target: "project", reason: "Immutable P2-derived candidate; reviewStatus remains pending." }], changeSets: [], reviewStatus: "pending", applicationReady: false, delta: null, firstBaselineAt: now, lastFullReviewAt: null, fullReviewCadenceDays: 90 };
}

function addWork(out: IntelligenceWork[], item: Omit<IntelligenceWork, "id" | "createdAt" | "updatedAt" | "completedAt">, now: string): void {
  const key = item.key; out.push({ ...item, id: `work:${sha(key).slice(0, 32)}`, createdAt: now, updatedAt: now, completedAt: null });
}
export function buildBacklog(features: IntelligenceFeature[], modules: IntelligenceModule[], now = isoNow()): IntelligenceWork[] {
  const out: IntelligenceWork[] = [];
  const defect = features.find((f) => f.id === "prd:updates");
  if (defect?.implementation === "DEFECT") addWork(out, { key: "implementation:prd-updates-bounded-read", kind: "implementation", title: "修复更新响应的有界读取", description: "readBounded 当前先 arrayBuffer 完整读取后检查上限；需增量读取并在 limit+1 取消。P3 只追踪候选，不修改原源码。", status: "candidate", priority: "high", moduleIds: defect.moduleIds, featureIds: [defect.id], dependsOn: [], evidenceRefs: ["src/main/updateService.ts"], acceptanceEvidenceRequired: true }, now);
  for (const f of features) if (f.verification !== "current-bound") addWork(out, { key: `verification:${f.id}`, kind: "verification", title: `补齐能力验证证据：${f.title}`, description: `当前状态 ${f.verification}；这是待审核证据工作，不代表测试失败或能力缺陷。`, status: "candidate", priority: "normal", moduleIds: f.moduleIds, featureIds: [f.id], dependsOn: [], evidenceRefs: f.sourceRefs.filter((e) => e.kind === "test-definition" || e.kind === "historical").map((e) => e.ref), acceptanceEvidenceRequired: true }, now);
  for (const m of modules) if (m.coverage.partial || m.coverage.inventoryOnly) addWork(out, { key: `review:${m.id}`, kind: "module-review", title: `复核模块覆盖缺口：${m.path}`, description: `按模块/风险组审阅 ${m.coverage.partial} 个partial与 ${m.coverage.inventoryOnly} 个inventory-only文件，不逐文件创建工作项。`, status: "candidate", priority: "low", moduleIds: [m.id], featureIds: m.featureIds, dependsOn: [], evidenceRefs: m.files.slice(0, 3).map((f) => f.path), acceptanceEvidenceRequired: true }, now);
  addWork(out, { key: "decision:zerotoken-chat-scope", kind: "human-decision", title: "确认 ZeroToken Claude/Gemini 聊天适配范围意图", description: "P2仅发现现有聊天adapter范围与UI选项不同；未确认需求，不创建补适配实现任务。", status: "candidate", priority: "low", moduleIds: ["module:src/main/zerotoken"], featureIds: ["prd:zerotoken-chat"], dependsOn: [], evidenceRefs: ["docs/project-intelligence/p2/REMAINING_WORK.md"], acceptanceEvidenceRequired: false }, now);
  addWork(out, { key: "review:periodic-full", kind: "full-review", title: "按周期计划全量复核", description: "需要人工审核后执行完整源覆盖复核；不启动扫描器、Agent或应用定时任务。", status: "candidate", priority: "normal", moduleIds: modules.map((m) => m.id), featureIds: [], dependsOn: [], evidenceRefs: [], acceptanceEvidenceRequired: true }, now);
  const reviewId = new Map(out.filter((w) => w.kind === "module-review").flatMap((w) => w.moduleIds.map((moduleId) => [moduleId, w.id] as const)));
  for (const item of out) {
    if (item.kind === "verification") item.dependsOn = [...new Set(item.moduleIds.map((moduleId) => reviewId.get(moduleId)).filter((v): v is string => !!v))];
    if (item.kind === "full-review") item.dependsOn = [...new Set([...reviewId.values()])];
  }
  assertWorkDag(out);
  return out;
}
export function assertWorkDag(items: IntelligenceWork[]): void {
  const byId = new Map(items.map((w) => [w.id, w])); if (byId.size !== items.length) throw new Error("duplicate candidate work ID");
  const visiting = new Set<string>(), done = new Set<string>();
  const visit = (key: string) => { if (visiting.has(key)) throw new Error("candidate work dependency cycle"); if (done.has(key)) return; const item = byId.get(key); if (!item) throw new Error("missing candidate work dependency"); visiting.add(key); for (const dep of item.dependsOn) visit(dep); visiting.delete(key); done.add(key); };
  for (const key of byId.keys()) visit(key);
  for (const w of items) { workStatus(w.status === "candidate" ? "unknown" : w.status); timestamp(w.createdAt); timestamp(w.updatedAt); if (w.completedAt) timestamp(w.completedAt); }
}
export function calculate(model: ProgressModel, now = Date.now()): CalculatedProgress {
  const groups = ["product", "engineering-support"] as const;
  const implementation = {} as CalculatedProgress["implementation"], verification = {} as CalculatedProgress["verification"];
  for (const group of groups) {
    const fs = model.features.filter((f) => f.kind === group); const denominator = fs.length;
    const known = fs.filter((f) => f.implementation !== "UNKNOWN");
    const done = known.filter((f) => f.implementation === "IMPLEMENTED").length;
    implementation[group] = { knownLower: done, knownUpper: done + fs.filter((f) => f.implementation === "UNKNOWN").length, denominator, unknown: fs.filter((f) => f.implementation === "UNKNOWN").length, partial: fs.filter((f) => f.implementation === "PARTIAL").length };
    const verified = fs.filter((f) => effectiveVerification(f, model, now) === "current-bound").length;
    const failed = fs.filter((f) => hasCurrentVerificationFailure(f, model, now)).length;
    verification[group] = { knownLower: verified, knownUpper: denominator - failed, denominator, unknown: denominator - failed - verified, partial: failed };
  }
  const c = model.coverage;
  const confirmed = model.features.length > 0 && model.features.every((f) => f.weightConfirmed);
  const weighted = confirmed ? {
    implementation: Object.fromEntries(groups.map((g) => { const fs = model.features.filter((f) => f.kind === g); const total = fs.reduce((n, f) => n + f.weight, 0); const lower = fs.reduce((n, f) => n + (f.implementation === "IMPLEMENTED" ? f.weight : 0), 0); const upper = lower + fs.reduce((n, f) => n + (f.implementation === "UNKNOWN" ? f.weight : 0), 0); return [g, total ? { lower: lower / total * 100, upper: upper / total * 100 } : { lower: 0, upper: 0 }]; })) as Record<typeof groups[number], { lower: number; upper: number }>,
    verification: Object.fromEntries(groups.map((g) => { const fs = model.features.filter((f) => f.kind === g); const total = fs.reduce((n, f) => n + f.weight, 0); const lower = fs.reduce((n, f) => n + (effectiveVerification(f, model, now) === "current-bound" ? f.weight : 0), 0); const failed = fs.reduce((n, f) => n + (hasCurrentVerificationFailure(f, model, now) ? f.weight : 0), 0); return [g, total ? { lower: lower / total * 100, upper: (total - failed) / total * 100 } : { lower: 0, upper: 0 }]; })) as Record<typeof groups[number], { lower: number; upper: number }>,
  } : null;
    const reviewedModules = model.modules.filter((m) => m.pathReviewed).length;
  return { implementation, verification, analysis: { knownLower: c.focused, knownUpper: c.focused + c.partial + c.inventoryOnly, denominator: c.sourceFiles, unknown: c.partial + c.inventoryOnly, partial: c.partial, contentRead: c.contentRead, focused: c.focused, inventoryOnly: c.inventoryOnly, modulePathReview: { knownLower: reviewedModules, knownUpper: reviewedModules + model.modules.filter((m) => m.status === "unknown").length, denominator: c.modules, unknown: model.modules.filter((m) => m.status === "unknown").length, partial: model.modules.filter((m) => m.status === "stale").length } }, weighted, weightedStatus: confirmed ? "confirmed" : "not-confirmed" };
}
function currentVerificationClaim(feature: IntelligenceFeature, model: ProgressModel, now: number): VerificationClaim | undefined {
  const moduleFiles = new Map(model.modules.flatMap((m) => m.files.map((f) => [f.path, f.sha256] as const)));
  const invalidation = Math.max(0, ...model.changeSets.filter((c) => c.impactedModules.some((id) => feature.moduleIds.includes(id))).map((c) => Date.parse(c.at)));
  return [...feature.verificationClaims]
    .filter((claim) => (claim.result === "pass" || claim.result === "fail")
      && validUtcTimestamp(claim.checkedAt) && Date.parse(claim.checkedAt) <= now && Date.parse(claim.checkedAt) > invalidation
      && typeof claim.gate === "string" && claim.gate.trim().length > 0
      && Array.isArray(claim.sourceBindings) && claim.sourceBindings.length > 0
      && claim.sourceBindings.every((binding) => moduleFiles.get(binding.ref) === binding.sha256)
      && Array.isArray(claim.evidenceRefs) && claim.evidenceRefs.length > 0
      && claim.evidenceRefs.every((ref) => typeof ref === "string" && ref.trim().length > 0)
      && (claim.validUntil === null || (validUtcTimestamp(claim.validUntil) && Date.parse(claim.validUntil) >= now)))
    .sort((a, b) => Date.parse(b.checkedAt) - Date.parse(a.checkedAt))[0];
}
export function effectiveVerification(feature: IntelligenceFeature, model: ProgressModel, now = Date.now()): EvidenceFreshness {
  const invalidation = Math.max(0, ...model.changeSets.filter((c) => c.impactedModules.some((id) => feature.moduleIds.includes(id))).map((c) => Date.parse(c.at)));
  const current = currentVerificationClaim(feature, model, now);
  return current?.result === "pass" ? "current-bound" : invalidation ? "stale" : "unknown";
}
function hasCurrentVerificationFailure(feature: IntelligenceFeature, model: ProgressModel, now: number): boolean {
  return currentVerificationClaim(feature, model, now)?.result === "fail";
}
export function recordVerification(model: ProgressModel, featureId: string, claim: VerificationClaim): ProgressModel {
  if (!claim || typeof claim !== "object") throw new Error("verification claim required");
  const checkedAt = timestamp(claim.checkedAt);
  const validUntil = requiredNullableTimestamp(claim.validUntil);
  const next = structuredClone(model); const f = next.features.find((x) => x.id === id(featureId)); if (!f) throw new Error("unknown feature");
  if (claim.actor === "analyzer" && next.manualLocks.includes(f.id)) { next.audit.push({ at: checkedAt, actor: "analyzer", action: "manual-lock-protected", target: f.id, reason: "Automatic evidence proposal retained for review; manual claim was not replaced.", after: claim }); return next; }
  if (!claim.gate.trim() || claim.reason.trim().length < 8 || !claim.evidenceRefs.length || !claim.sourceBindings.length || claim.result !== "pass" && claim.result !== "fail") throw new Error("verification requires a defined gate, source binding and evidence");
  const files = new Map(next.modules.flatMap((m) => m.files.map((x) => [x.path, x.sha256] as const)));
  for (const binding of claim.sourceBindings) if (files.get(safeRef(binding.ref)) !== binding.sha256 || !f.moduleIds.some((moduleId) => next.modules.find((m) => m.id === moduleId)?.files.some((file) => file.path === binding.ref && file.sha256 === binding.sha256))) throw new Error("verification source hash is not bound to this feature module");
  for (const ref of claim.evidenceRefs) safeRef(ref);
  f.verificationClaims.push(structuredClone(claim)); f.verification = effectiveVerification(f, next);
  f.audit.push({ at: checkedAt, actor: claim.actor, action: "verification-evidence", reason: claim.reason });
  next.audit.push({ at: checkedAt, actor: claim.actor, action: "verification-evidence", target: f.id, reason: claim.reason, after: { ...claim, checkedAt, validUntil } });
  return next;
}
export function confirmWeight(model: ProgressModel, featureId: string, weight: number, basis: string, at = isoNow()): ProgressModel {
  if (!(weight > 0 && Number.isFinite(weight)) || basis.trim().length < 12 || fileOrCommitBasis(basis)) throw new Error("weight requires a positive value and rationale not based on file or commit counts");
  const next = structuredClone(model); const f = next.features.find((x) => x.id === id(featureId)); if (!f) throw new Error("unknown feature");
  next.audit.push({ at, actor: "human", action: "confirm-weight", target: f.id, reason: basis, before: { weight: f.weight, confirmed: f.weightConfirmed }, after: { weight, confirmed: true } });
  f.weight = weight; f.weightBasis = basis; f.weightConfirmed = true; f.audit.push({ at, actor: "human", action: "weight-confirmed", reason: basis }); return next;
}
export function correctFeature(model: ProgressModel, featureId: string, patch: Partial<Pick<IntelligenceFeature, "implementation" | "description" | "priority" | "confidence">>, reason: string, at = isoNow()): ProgressModel {
  if (reason.trim().length < 8) throw new Error("manual correction requires reason"); const next = structuredClone(model); const f = next.features.find((x) => x.id === id(featureId)); if (!f) throw new Error("unknown feature");
  const before = Object.fromEntries(Object.keys(patch).map((k) => [k, (f as any)[k]])); Object.assign(f, patch); next.manualLocks = [...new Set([...next.manualLocks, f.id])];
  f.audit.push({ at, actor: "human", action: "manual-correction", reason }); next.audit.push({ at, actor: "human", action: "manual-correction", target: f.id, reason, before, after: patch }); return next;
}
export interface ChangeSet extends Record<string, unknown> { added?: string[]; modified?: string[]; deleted?: string[]; renamed?: Array<{ from: string; to: string }>; gitRefs?: string[]; }
export async function reanalyzeAffected(model: ProgressModel, changes: ChangeSet, analyze: (moduleId: string) => Promise<Partial<IntelligenceModule>> | Partial<IntelligenceModule>, at = isoNow()): Promise<{ model: ProgressModel; impacted: string[]; unmappedPaths: string[] }> {
  const paths = [...(changes.added ?? []), ...(changes.modified ?? []), ...(changes.deleted ?? []), ...(changes.renamed ?? []).flatMap((r) => [r.from, r.to])].map(safeRef);
  const changed = new Set(paths.map(safeRef));
  const direct = new Set<string>(); const unmappedPaths: string[] = [];
  for (const path of changed) {
    const exact = model.modules.filter((m) => m.files.some((f) => f.path === path));
    const candidates = exact.length ? exact : model.modules.filter((m) => m.path !== "_root" && (path.startsWith(m.path + "/") || path === m.path)).sort((a, b) => b.path.length - a.path.length).slice(0, 1);
    if (candidates.length) candidates.forEach((m) => direct.add(m.id)); else unmappedPaths.push(path);
  }
  const impacted = new Set(direct); let again = true; while (again) { again = false; for (const m of model.modules) if (!impacted.has(m.id) && m.dependencies.some((dep) => impacted.has(dep))) { impacted.add(m.id); again = true; } }
  const next = structuredClone(model);
  for (const m of next.modules) {
    if (!impacted.has(m.id)) continue; m.status = "stale"; m.lastCheckedAt = at; const result = await analyze(m.id);
    if (result.files && result.coverage) {
      m.files = result.files.map((file) => ({ path: safeRef(file.path), sha256: file.sha256, semanticReview: file.semanticReview }));
      m.coverage = result.coverage; m.status = "current";
    } else m.status = "unknown";
  }
  for (const f of next.features) if (f.moduleIds.some((moduleId) => impacted.has(moduleId))) {
    if (!next.manualLocks.includes(f.id)) f.verification = "stale";
    for (const source of f.sourceRefs) if (source.kind === "source") source.freshness = "stale";
    f.lastCheckedAt = at; f.audit.push({ at, actor: "analyzer", action: "source-invalidated", reason: "Source change invalidated any older source/verification evidence; reanalysis is required." });
  }
  const gitRefs = (changes.gitRefs ?? []).map((ref) => { if (!/^[A-Za-z0-9._/-]{1,200}$/.test(ref)) throw new Error("invalid Git change reference"); return ref; });
  next.changeSets.push({ at, files: [...changed].sort(), gitRefs, impactedModules: [...impacted].sort(), unmappedPaths: [...unmappedPaths].sort() });
  next.audit.push({ at, actor: "system", action: "change-set", target: "modules", reason: "Source change set imported for scoped invalidation.", before: { files: [], gitRefs: [] }, after: { files: [...changed].sort(), gitRefs, impactedModules: [...impacted].sort(), unmappedPaths: [...unmappedPaths].sort() } });
  return { model: next, impacted: [...impacted].sort(), unmappedPaths };
}
export function fullReviewPlan(model: ProgressModel, now = new Date(), cadenceDays = model.fullReviewCadenceDays): { due: boolean; dueAt: string; workItem: IntelligenceWork | null } {
  const dueAt = new Date(Date.parse(model.lastFullReviewAt ?? model.firstBaselineAt) + cadenceDays * 86400000).toISOString(); const due = now.getTime() >= Date.parse(dueAt);
  return { due, dueAt, workItem: due ? model.workItems.find((w) => w.key === "review:periodic-full") ?? null : null };
}
export function recordFullReview(model: ProgressModel, reason: string, at = isoNow()): ProgressModel {
  if (reason.trim().length < 12) throw new Error("full review record requires scope and result summary");
  const next = structuredClone(model); const before = next.lastFullReviewAt; next.lastFullReviewAt = timestamp(at);
  next.audit.push({ at, actor: "human", action: "full-review-recorded", target: "project", reason, before, after: at }); return next;
}
export function updateCandidateWork(model: ProgressModel, workId: string, status: WorkStatus, reason: string, evidenceRefs: string[] = [], at = isoNow()): ProgressModel {
  workStatus(status); if (reason.trim().length < 8) throw new Error("candidate work transition requires a reason");
  const next = structuredClone(model); const item = next.workItems.find((w) => w.id === id(workId)); if (!item) throw new Error("unknown candidate work");
  if (item.existingWorkItemId) throw new Error("linked historical Main work is read-only");
  if (status === "accepted" && evidenceRefs.length === 0) throw new Error("accepted candidate work requires evidence refs");
  if (status === "accepted" && item.dependsOn.some((dep) => !["accepted", "development-complete"].includes(String(next.workItems.find((w) => w.id === dep)?.status)))) throw new Error("candidate dependencies must be complete first");
  if (status === "accepted" && evidenceRefs.some((ref) => !item.evidenceRefs.includes(safeRef(ref)))) throw new Error("acceptance evidence must be declared for this work item");
  const before = { status: item.status, completedAt: item.completedAt }; item.status = status; item.updatedAt = timestamp(at);
  if (status === "accepted" || status === "development-complete") item.completedAt = at; else if (status !== "cancelled") item.completedAt = null;
  next.audit.push({ at, actor: "human", action: "candidate-work-transition", target: item.id, reason, before, after: { status, completedAt: item.completedAt } });
  return next;
}
export function linkMainWorkItem(model: ProgressModel, workId: string, existingWorkItemId: string, reason: string, at = isoNow()): ProgressModel {
  const next = structuredClone(model); const item = next.workItems.find((w) => w.id === id(workId)); if (!item) throw new Error("unknown candidate work");
  if (item.existingWorkItemId && item.existingWorkItemId !== id(existingWorkItemId)) throw new Error("Main work item link conflict");
  item.existingWorkItemId = id(existingWorkItemId); item.updatedAt = timestamp(at); next.audit.push({ at, actor: "human", action: "link-main-work-item", target: item.id, reason, after: { existingWorkItemId: item.existingWorkItemId } }); return next;
}

export type CandidatePublisher = (destination: string, bytes: Buffer) => void;
function publishNoReplace(destination: string, bytes: Buffer): void {
  const temporary = `${destination}.${randomUUID()}.tmp`;
  writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600 });
  try { linkSync(temporary, destination); } finally { try { unlinkSync(temporary); } catch { /* published hard link remains complete and immutable */ } }
}

/** Read, validate and publish without yielding. The atomic hard link never replaces an artifact. */
export class CandidateRepository {
  constructor(private readonly outputDir: string, private readonly baselineFilename = "candidate-v1.json", private readonly publisher: CandidatePublisher = publishNoReplace) {
    if (!/^[A-Za-z0-9._-]{1,100}\.json$/.test(baselineFilename)) throw new Error("invalid candidate baseline filename");
  }
  async append(model: ProgressModel, operationId: string): Promise<{ path: string; hash: string; duplicate: boolean }> {
    id(operationId);
    const candidate = structuredClone(model); candidate.operationId = operationId;
    validateCandidateModel(candidate);
    mkdirSync(this.outputDir, { recursive: true });
    const versionDirs = readdirSync(this.outputDir, { withFileTypes: true }).filter((entry) => entry.isDirectory() && /^v\d+$/.test(entry.name)).map((entry) => entry.name).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
    const files = versionDirs.map((versionDir) => join(this.outputDir, versionDir, this.baselineFilename)).filter(existsSync);
    const existing = files.map((file) => readModel(file));
    const seenOperations = new Set<string>();
    for (let i = 0; i < existing.length; i++) {
      const item = existing[i];
      if (seenOperations.has(item.operationId) || item.version !== i + 1) throw new Error("candidate history version/operation conflict");
      seenOperations.add(item.operationId);
      if (i === 0 ? item.parentHash !== null : item.parentHash !== stableHash(existing[i - 1])) throw new Error("candidate history parent hash conflict");
      if (i === 0 ? item.delta !== null : !deltaMatches(existing[i - 1], item)) throw new Error("candidate history delta conflict");
    }
    const sameOp = existing.find((item) => item.operationId === operationId);
    if (sameOp) {
      if (stableHash({ ...sameOp, parentHash: undefined }) !== stableHash({ ...candidate, parentHash: undefined })) throw new Error("operationId conflict");
      return { path: files[existing.indexOf(sameOp)], hash: stableHash(sameOp), duplicate: true };
    }
    const parent = existing.at(-1) ?? null;
    if (parent && (candidate.parentHash !== stableHash(parent) || candidate.version !== parent.version + 1)) throw new Error("candidate parent/version conflict");
    if (!parent && (candidate.version !== 1 || candidate.parentHash !== null)) throw new Error("first baseline must be version 1 without parent");
    if (parent) {
      const delta = candidate.delta;
      if (!delta) throw new Error("candidate revision delta required");
      const expected = buildDelta(parent, candidate, candidate.createdAt, delta.reason);
      if (stableHash(expected) !== stableHash(delta)) throw new Error("candidate revision delta does not match parent and child");
    } else if (candidate.delta !== null) throw new Error("first baseline delta must be null");
    const serialized = JSON.stringify(candidate, null, 2) + "\n";
    if (Buffer.byteLength(serialized) > 4 * 1024 * 1024) throw new Error("candidate artifact exceeds size bound");
    const bytes = Buffer.from(serialized, "utf8");
    const contentHash = stableHash(candidate);
    const destination = join(this.outputDir, `v${candidate.version}`, this.baselineFilename);
    mkdirSync(dirname(destination), { recursive: true });
    this.publisher(destination, bytes);
    return { path: destination, hash: contentHash, duplicate: false };
  }
}

function buildDelta(previous: ProgressModel, edited: ProgressModel, at: string, reason: string): ModelDelta {
  const byHash = <T extends { id: string }>(items: T[]) => new Map(items.map((item) => [item.id, stableHash(item)]));
  const changed = <T extends { id: string }>(before: T[], after: T[]) => { const a = byHash(before), b = byHash(after); return [...new Set([...a.keys(), ...b.keys()])].filter((key) => a.get(key) !== b.get(key)).sort(); };
  const oldFiles = new Map(previous.modules.flatMap((m) => m.files.map((f) => [f.path, f.sha256] as const)));
  const newFiles = new Map(edited.modules.flatMap((m) => m.files.map((f) => [f.path, f.sha256] as const)));
  const asOf = Date.parse(at);
  return {
    changedFeatureIds: changed(previous.features, edited.features), changedModuleIds: changed(previous.modules, edited.modules), changedWorkIds: changed(previous.workItems, edited.workItems),
    changedFiles: [...new Set([...oldFiles.keys(), ...newFiles.keys()])].filter((p) => oldFiles.get(p) !== newFiles.get(p)).sort(),
    progressBefore: calculate(previous, asOf), progressAfter: calculate(edited, asOf), reason,
  };
}
function deltaMatches(previous: ProgressModel, next: ProgressModel): boolean {
  if (!next.delta) return false;
  return stableHash(buildDelta(previous, next, next.createdAt, next.delta.reason)) === stableHash(next.delta);
}
export function reviseCandidate(previous: ProgressModel, editedDraft: ProgressModel, operationId: string, now = isoNow()): ProgressModel {
  id(operationId); timestamp(now);
  if (editedDraft.audit.length < previous.audit.length || stableHash(editedDraft.audit.slice(0, previous.audit.length)) !== stableHash(previous.audit)) throw new Error("revision draft must retain the parent audit prefix");
  const next = structuredClone(editedDraft);
  next.schemaVersion = 1; next.documentType = "project-intelligence-candidate"; next.projectId = previous.projectId;
  next.version = previous.version + 1; next.parentHash = stableHash(previous); next.operationId = operationId; next.createdAt = now;
  next.firstBaselineAt = previous.firstBaselineAt;
  const reasons = editedDraft.audit.slice(previous.audit.length).map((entry) => entry.reason).filter(Boolean);
  const reason = reasons.join("; ") || "Candidate revision derived from the explicit previous and edited snapshots.";
  next.delta = buildDelta(previous, next, now, reason);
  next.audit.push({ at: now, actor: "system", action: "revision-created", target: `revision:${next.version}`, reason, before: next.delta.progressBefore, after: next.delta.progressAfter });
  return next;
}
/** Compatibility helper for a no-edit revision. Use reviseCandidate for user edits. */
export function nextVersion(model: ProgressModel, operationId: string, now = isoNow()): ProgressModel { return reviseCandidate(model, model, operationId, now); }

/** Safe read-only projection; unbound candidate has no synthetic Main IDs/revisions/tasks. */
export function toProgressReport(model: ProgressModel, generatedAt = isoNow()): unknown {
  const candidateRef = `docs/project-intelligence/p3/candidates/v${model.version}/PROJECT_BASELINE.P3.candidate.json`;
    return { schemaVersion: 1, documentType: "progress-report", generatedAt,
    coverage: { complete: false, scope: "P3 project intelligence candidate; no Main project registration or accepted work-item scope", sources: [{ sourceId: "p3-candidate", ref: candidateRef, observedAt: generatedAt, freshness: "unknown" }], limitations: ["Unbound P3 overview: no Main projectId, revision, scopeRevision or work items are asserted.", "P3 implementation/verification/analysis axes are not Main acceptance progress."] },
    projects: [{ projectId: null, label: "PenguinDesktopPet", summary: "P3 review candidate; not a Main project snapshot.", status: "candidate", sourceObservations: [{ sourceId: "p3-candidate", ref: candidateRef, observedAt: generatedAt, freshness: "unknown" }], workItems: [] }] };
}
export interface MainWorkProjection { projectId: string; revision: number; scopeRevision: number; workItems: Array<{ workItemId: string; contentRevision: number; status: WorkStatus; title: string; dependsOn: string[] }>; status: string; observedAt: string; }
export function adaptMainProgressReport(reportJson: string): MainWorkProjection[] {
  const parsed = parseProjectJson(Buffer.from(reportJson, "utf8"));
  if (!isRecord(parsed) || parsed.documentType !== "progress-report" || !Array.isArray(parsed.projects)) throw new Error("invalid readonly progress report");
  if (typeof parsed.generatedAt !== "string") throw new Error("progress report observation time missing");
  return parsed.projects.filter(isRecord).flatMap((p) => {
    if (typeof p.projectId !== "string" || !Number.isSafeInteger(p.revision) || !Number.isSafeInteger(p.scopeRevision) || !Array.isArray(p.workItems)) return [];
    const items = p.workItems.filter(isRecord).map((w) => {
      const status = workStatus(w.status); if (typeof w.workItemId !== "string" || !Number.isSafeInteger(w.contentRevision) || typeof w.title !== "string") throw new Error("invalid Main work projection");
      return { workItemId: id(w.workItemId), contentRevision: w.contentRevision as number, status, title: w.title, dependsOn: Array.isArray(w.dependsOn) ? w.dependsOn.map((d) => id(d)) : [] };
    });
    return [{ projectId: id(p.projectId), revision: p.revision as number, scopeRevision: p.scopeRevision as number, workItems: items, status: String(p.status ?? "unknown"), observedAt: timestamp(parsed.generatedAt) }];
  });
}
export function bindExistingWorkItem(model: ProgressModel, workId: string, projectId: string, mainWorkItemId: string, reportJson: string): ProgressModel {
  const snapshot = adaptMainProgressReport(reportJson).find((p) => p.projectId === id(projectId)); if (!snapshot) throw new Error("Main project snapshot is unavailable");
  const mainItem = snapshot.workItems.find((item) => item.workItemId === id(mainWorkItemId)); if (!mainItem) throw new Error("Main work item is absent from snapshot");
  const next = structuredClone(model); const candidate = next.workItems.find((w) => w.id === id(workId)); if (!candidate) throw new Error("unknown candidate work");
  const link = { projectId: snapshot.projectId, workItemId: mainItem.workItemId, projectRevision: snapshot.revision, scopeRevision: snapshot.scopeRevision, contentRevision: mainItem.contentRevision, status: mainItem.status, observedAt: snapshot.observedAt };
  if (candidate.mainLink && (candidate.mainLink.projectId !== link.projectId || candidate.mainLink.workItemId !== link.workItemId)) throw new Error("Main work item binding conflict");
  if (candidate.mainLink) return syncMainWorkLinks(next, reportJson);
  candidate.existingWorkItemId = mainItem.workItemId; candidate.mainLink = link;
  next.audit.push({ at: snapshot.observedAt, actor: "human", action: "bind-main-work-item", target: candidate.id, reason: "Bound only after explicit existing Main IDs were supplied; Main remains status owner.", after: link });
  return next;
}
export function syncMainWorkLinks(model: ProgressModel, reportJson: string): ProgressModel {
  const snapshots = new Map(adaptMainProgressReport(reportJson).map((p) => [p.projectId, p])); const next = structuredClone(model);
  for (const item of next.workItems) {
    if (!item.mainLink) continue; const project = snapshots.get(item.mainLink.projectId); const work = project?.workItems.find((w) => w.workItemId === item.mainLink!.workItemId); if (!project || !work) continue;
    const before = item.mainLink;
    item.mainLink = { projectId: project.projectId, workItemId: work.workItemId, projectRevision: project.revision, scopeRevision: project.scopeRevision, contentRevision: work.contentRevision, status: work.status, observedAt: project.observedAt };
    if (before.projectRevision !== item.mainLink.projectRevision || before.contentRevision !== item.mainLink.contentRevision || before.status !== item.mainLink.status) next.audit.push({ at: project.observedAt, actor: "system", action: "main-work-link-refreshed", target: item.id, reason: "Read-only Main snapshot synchronized; official task remains Main-owned.", before, after: item.mainLink });
  }
  return next;
}
export function modelHash(model: ProgressModel): string { return stableHash(model); }
function validateCandidateModel(value: unknown): ProgressModel {
  const raw: unknown = value;
  if (!isRecord(raw) || raw.schemaVersion !== 1 || raw.documentType !== "project-intelligence-candidate" || raw.reviewStatus !== "pending" || raw.applicationReady !== false) throw new Error("invalid candidate artifact header");
  const allowed = new Set(["schemaVersion", "documentType", "projectId", "version", "parentHash", "operationId", "createdAt", "source", "coverage", "features", "modules", "workItems", "manualLocks", "audit", "changeSets", "reviewStatus", "applicationReady", "delta", "firstBaselineAt", "lastFullReviewAt", "fullReviewCadenceDays"]);
  if (Object.keys(raw).some((key) => !allowed.has(key))) throw new Error("unknown candidate artifact field");
  if (!Number.isSafeInteger(raw.version) || (raw.version as number) < 1 || !Array.isArray(raw.features) || !Array.isArray(raw.modules) || !Array.isArray(raw.workItems) || !Array.isArray(raw.audit) || !Array.isArray(raw.changeSets) || !Array.isArray(raw.manualLocks)) throw new Error("invalid candidate artifact shape");
  if (raw.features.length === 0 || raw.modules.length === 0 || raw.features.length > 256 || raw.modules.length > 128 || raw.workItems.length > 512 || raw.audit.length > 10000 || raw.changeSets.length > 10000) throw new Error("candidate artifact exceeds schema bounds");
  if (raw.parentHash !== null && (typeof raw.parentHash !== "string" || !/^[a-f0-9]{64}$/.test(raw.parentHash))) throw new Error("invalid candidate parent hash");
  timestamp(raw.createdAt); if (!isRecord(raw.source) || !/^[a-f0-9]{64}$/.test(String(raw.source.p1Sha256)) || !/^[a-f0-9]{64}$/.test(String(raw.source.p2Sha256))) throw new Error("invalid candidate source binding");
  const moduleIds = new Set<string>();
  for (const value of raw.modules) {
    if (!isRecord(value)) throw new Error("invalid candidate module"); const m = value;
    const mid = moduleIdentifier(m.id); if (moduleIds.has(mid)) throw new Error("duplicate candidate module"); moduleIds.add(mid);
    safeRef(m.path); timestamp(m.lastCheckedAt);
    if (!Array.isArray(m.featureIds) || !Array.isArray(m.dependencies) || !Array.isArray(m.files) || !isRecord(m.coverage) || typeof m.pathReviewed !== "boolean") throw new Error("invalid candidate module fields");
    for (const f of m.featureIds) id(f); for (const dep of m.dependencies) moduleIdentifier(dep);
    for (const file of m.files) { if (!isRecord(file) || !/^[a-f0-9]{64}$/.test(String(file.sha256))) throw new Error("invalid module file binding"); safeRef(file.path); if (!["focused", "focused-partial", "inventory-only"].includes(String(file.semanticReview))) throw new Error("invalid module review status"); }
  }
  for (const value of raw.modules) if (isRecord(value) && Array.isArray(value.dependencies) && value.dependencies.some((dep) => !moduleIds.has(moduleIdentifier(dep)))) throw new Error("candidate module dependency target missing");
  const featureIds = new Set<string>();
  for (const value of raw.features) {
    if (!isRecord(value)) throw new Error("invalid candidate feature"); const f = value;
    const featureId = id(f.id); if (featureIds.has(featureId)) throw new Error("duplicate feature id"); featureIds.add(featureId);
    timestamp(f.lastCheckedAt); if (f.kind !== "product" && f.kind !== "engineering-support") throw new Error("invalid feature kind");
    if (!["IMPLEMENTED", "PARTIAL", "DEFECT", "NOT_FOUND", "UNKNOWN"].includes(String(f.implementation)) || !["current-bound", "historical", "pending", "unknown", "stale"].includes(String(f.verification))) throw new Error("invalid feature axes");
    if (!Array.isArray(f.moduleIds) || f.moduleIds.some((x) => !moduleIds.has(moduleIdentifier(x))) || !Array.isArray(f.sourceRefs) || !Array.isArray(f.verificationClaims) || !Array.isArray(f.audit)) throw new Error("invalid feature links");
    if (typeof f.weight !== "number" || !Number.isFinite(f.weight) || f.weight <= 0 || typeof f.weightConfirmed !== "boolean" || typeof f.weightBasis !== "string" || (f.weightConfirmed && fileOrCommitBasis(f.weightBasis)) || typeof f.confidence !== "number" || f.confidence < 0 || f.confidence > 1 || typeof f.confidenceBasis !== "string") throw new Error("invalid feature assessment fields");
    if (!["high", "normal", "low"].includes(String(f.priority)) || typeof f.priorityReason !== "string" || typeof f.description !== "string" || !["current-bound", "historical", "pending", "unknown", "stale"].includes(String(f.reportedVerificationStatus))) throw new Error("invalid feature rationale fields");
    for (const ref of f.sourceRefs) { if (!isRecord(ref)) throw new Error("invalid feature evidence"); safeRef(ref.ref); if (ref.sha256 !== undefined && !/^[a-f0-9]{64}$/.test(String(ref.sha256))) throw new Error("invalid feature evidence hash"); }
    for (const claim of f.verificationClaims) { if (!isRecord(claim) || !Array.isArray(claim.sourceBindings) || !Array.isArray(claim.evidenceRefs) || !Object.prototype.hasOwnProperty.call(claim, "validUntil")) throw new Error("invalid verification evidence"); timestamp(claim.checkedAt); requiredNullableTimestamp(claim.validUntil); for (const binding of claim.sourceBindings) { if (!isRecord(binding) || !/^[a-f0-9]{64}$/.test(String(binding.sha256))) throw new Error("invalid verification source hash"); safeRef(binding.ref); } for (const ref of claim.evidenceRefs) safeRef(ref); }
  }
  for (const value of raw.modules) if (isRecord(value) && Array.isArray(value.featureIds) && value.featureIds.some((featureId) => !featureIds.has(id(featureId)))) throw new Error("candidate module feature target missing");
  for (const item of raw.workItems) {
    if (!isRecord(item)) throw new Error("invalid candidate work"); id(item.id); timestamp(item.createdAt); timestamp(item.updatedAt); if (item.completedAt !== null) timestamp(item.completedAt);
    if (!Array.isArray(item.dependsOn) || !Array.isArray(item.moduleIds) || !Array.isArray(item.featureIds) || !Array.isArray(item.evidenceRefs)) throw new Error("invalid candidate work links");
    for (const dep of item.dependsOn) id(dep); for (const module of item.moduleIds) moduleIdentifier(module); for (const feature of item.featureIds) id(feature);
    for (const ref of item.evidenceRefs) safeRef(ref); if (item.existingWorkItemId !== undefined) id(item.existingWorkItemId);
    if (item.mainLink !== undefined) {
      if (!isRecord(item.mainLink) || !Number.isSafeInteger(item.mainLink.projectRevision) || !Number.isSafeInteger(item.mainLink.scopeRevision) || !Number.isSafeInteger(item.mainLink.contentRevision)) throw new Error("invalid Main work link snapshot");
      id(item.mainLink.projectId); id(item.mainLink.workItemId); workStatus(item.mainLink.status); timestamp(item.mainLink.observedAt);
    }
  }
  assertWorkDag(raw.workItems as unknown as IntelligenceWork[]);
  if (!isRecord(raw.coverage) || !isRecord(raw.source)) throw new Error("invalid candidate coverage/source history");
  safeRef(raw.source.p1Ref); safeRef(raw.source.p2Ref);
  if (typeof raw.operationId !== "string") throw new Error("invalid candidate operation ID"); id(raw.operationId);
  if (raw.delta !== null) {
    if (!isRecord(raw.delta) || !Array.isArray(raw.delta.changedFeatureIds) || !Array.isArray(raw.delta.changedModuleIds) || !Array.isArray(raw.delta.changedWorkIds) || !Array.isArray(raw.delta.changedFiles) || typeof raw.delta.reason !== "string") throw new Error("invalid candidate delta");
    for (const feature of raw.delta.changedFeatureIds) id(feature); for (const module of raw.delta.changedModuleIds) moduleIdentifier(module); for (const work of raw.delta.changedWorkIds) id(work); for (const file of raw.delta.changedFiles) safeRef(file);
  }
  if (raw.lastFullReviewAt !== null) timestamp(raw.lastFullReviewAt);
  timestamp(raw.firstBaselineAt);
  for (const entry of raw.audit) { if (!isRecord(entry) || typeof entry.action !== "string" || typeof entry.target !== "string" || typeof entry.reason !== "string" || !["import", "human", "analyzer", "system"].includes(String(entry.actor))) throw new Error("invalid project audit entry"); timestamp(entry.at); }
  for (const lock of raw.manualLocks) id(lock);
  for (const entry of raw.changeSets) {
    if (!isRecord(entry) || !Array.isArray(entry.files) || !Array.isArray(entry.gitRefs) || !Array.isArray(entry.impactedModules) || !Array.isArray(entry.unmappedPaths)) throw new Error("invalid change set");
    timestamp(entry.at); for (const p of [...entry.files, ...entry.unmappedPaths]) safeRef(p); for (const gitRef of entry.gitRefs) if (typeof gitRef !== "string" || !/^[A-Za-z0-9._/-]{1,200}$/.test(gitRef)) throw new Error("invalid Git reference"); for (const m of entry.impactedModules) moduleIdentifier(m);
  }
  return raw as unknown as ProgressModel;
}
export function readModel(path: string): ProgressModel {
  return parseModelBytes(readProjectFile(path, 4 * 1024 * 1024));
}
/** Parse and validate the same bounded bytes used by a caller's source binding. */
export function parseModelBytes(bytes: Buffer): ProgressModel {
  const raw = parseProjectJson(bytes, 4 * 1024 * 1024);
  return validateCandidateModel(raw);
}
