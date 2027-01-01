import { createHash } from "node:crypto";
import { readdirSync, realpathSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { readProjectFile, relativeRef } from "./projectInput";
import type { ProgressModel } from "./model";
import type { GraphResult } from "./hubGraph";

const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".c", ".h", ".cc", ".cpp", ".hpp", ".rs", ".go", ".java", ".cs", ".dart", ".kt", ".swift", ".vue", ".svelte", ".html", ".css", ".wxml"]);
const PROJECT_DOCUMENT = /^(?:readme|architecture|design|requirements)\.(?:md|rst|adoc)$/i;
const SKIP = new Set([".git", ".hg", ".svn", "node_modules", "vendor", "dist", "build", "out", "coverage", "target", ".next", ".venv", "venv", "graphify-out", "credentials", "secrets", "private", "certs"]);
const digest = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

export interface HubLocalFile { path: string; bytes: Buffer; }
export function readHubLocalFiles(root: string): HubLocalFile[] {
  const canonical = realpathSync(root), files: HubLocalFile[] = [];
  let totalBytes = 0, entriesSeen = 0;
  const walk = (directory: string): void => {
    if (entriesSeen >= 2500 || files.length >= 500 || totalBytes >= 4 * 1024 * 1024) return;
    let entries; try { entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch { return; }
    for (const entry of entries) {
      if (++entriesSeen > 2500 || files.length >= 500 || totalBytes >= 4 * 1024 * 1024) break;
      if (entry.name.startsWith(".") || SKIP.has(entry.name.toLowerCase()) || /(?:credential|secret|token|cookie|private|\.pem$|\.key$)/i.test(entry.name) || entry.isSymbolicLink()) continue;
      const absolute = join(directory, entry.name);
      if (entry.isDirectory()) { walk(absolute); continue; }
      if (!entry.isFile() || !(CODE_EXTENSIONS.has(extname(entry.name).toLowerCase()) || PROJECT_DOCUMENT.test(entry.name))) continue;
      try {
        const actual = realpathSync(absolute), rel = relative(canonical, actual).replace(/\\/g, "/");
        relativeRef(rel);
        if (!rel || rel === ".." || rel.startsWith("../")) continue;
        const stat = statSync(actual); if (!stat.isFile() || !stat.size || stat.size > 128 * 1024 || totalBytes + stat.size > 4 * 1024 * 1024) continue;
        const bytes = readProjectFile(actual, 128 * 1024);
        if (bytes.includes(0) || totalBytes + bytes.length > 4 * 1024 * 1024) continue;
        files.push({ path: rel, bytes }); totalBytes += bytes.length;
      } catch { /* inaccessible, invalid, or changing paths are omitted */ }
    }
  };
  walk(canonical); return files;
}

/** Read-only, bounded fallback used when a safe local Graphify invocation is unavailable. */
export function buildLocalContentInventory(root: string): GraphResult {
  const scanned = readHubLocalFiles(root);
  const files = scanned.map(({ path, bytes }) => ({ path, sha256: digest(bytes) }));
  if (!files.length) return { status: "missing", fingerprint: null, contentFingerprint: null, reportStatus: "missing", reportFingerprint: null, modules: [], features: [], sourceFiles: 0, contentRead: 0 };

  const grouped = new Map<string, typeof files>();
  for (const file of files) { const key = file.path.includes("/") ? file.path.split("/")[0] : ""; const bucket = grouped.get(key) ?? []; bucket.push(file); grouped.set(key, bucket); }
  const at = new Date().toISOString();
  const groupedEntries = [...grouped].sort(([a], [b]) => a.localeCompare(b)).slice(0, 64);
  const modules = groupedEntries.map(([path, entries]) => {
    const stableId = digest(Buffer.from(path, "utf8")).slice(0, 16);
    return {
      id: `module:content-${stableId}`, path: path || "_root", featureIds: [`feature:content-${stableId}`], dependencies: [],
    files: entries.slice(0, 200).map((file) => ({ ...file, semanticReview: "inventory-only" as const })),
    coverage: { contentRead: entries.length, focused: 0, partial: 0, inventoryOnly: entries.length }, pathReviewed: false, status: "unknown" as const, lastCheckedAt: new Date(0).toISOString(),
  }; });
  const features = modules.map((module) => ({
    id: module.featureIds[0], title: `源码目录：${module.path}`, description: "本机有界源码内容索引；需求、实现和运行验证尚未评估。", kind: "engineering-support" as const,
    moduleIds: [module.id], implementation: "UNKNOWN" as const, verification: "unknown" as const, reportedVerificationStatus: "unknown" as const,
    weight: 1, weightConfirmed: false, weightBasis: "Provisional inventory unit; not a completion score.", priority: "normal" as const,
    priorityReason: "Content inventory only.", confidence: 0.1, confidenceBasis: "No semantic review performed.", lastCheckedAt: at,
    sourceRefs: module.files.slice(0, 20).map((file) => ({ ref: file.path, sha256: file.sha256, kind: PROJECT_DOCUMENT.test(file.path.split("/").at(-1) ?? "") ? "document" as const : "source" as const, freshness: "current-bound" as const })),
    verificationClaims: [], audit: [{ at, actor: "analyzer" as const, action: "content-inventory", reason: "Implementation and verification remain unknown." }],
  }));
  const fingerprint = digest(Buffer.from(JSON.stringify(files), "utf8"));
  const model: ProgressModel = {
    schemaVersion: 1, documentType: "project-intelligence-candidate", projectId: "", version: 1, parentHash: null, operationId: "bounded-content-inventory", createdAt: at,
    source: { p1Ref: "local-content-inventory", p1Sha256: fingerprint, p2Ref: "local-content-inventory", p2Sha256: fingerprint, head: "unavailable" },
    coverage: { modules: modules.length, sourceFiles: files.length, contentRead: files.length, focused: 0, partial: 0, inventoryOnly: files.length, unreviewedRisk: ["Bounded content inventory only; requirements, implementation, and runtime behavior are unknown."] },
    features, modules, workItems: [], manualLocks: [], audit: [{ at, actor: "analyzer", action: "content-inventory", target: "local-content-inventory", reason: "Graphify unavailable; content-based unknown candidate created." }],
    changeSets: [], reviewStatus: "pending", applicationReady: false, delta: null, firstBaselineAt: at, lastFullReviewAt: null, fullReviewCadenceDays: 90,
  };
  return { status: "available", fingerprint, contentFingerprint: fingerprint, reportStatus: "missing", reportFingerprint: null, modules, features, sourceFiles: files.length, contentRead: files.length, model };
}
