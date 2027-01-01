import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { EvidenceRef, IntelligenceFeature, IntelligenceModule, ProgressModel } from "./model";
import type { HubGraphReportStatus, HubGraphStatus } from "./hubTypes";
import { readProjectFile, relativeRef, text } from "./projectInput";
import { parseModelBytes } from "./model";

export interface GraphResult { status: HubGraphStatus; fingerprint: string | null; contentFingerprint: string | null; reportStatus: HubGraphReportStatus; reportFingerprint: string | null; modules: IntelligenceModule[]; features: IntelligenceFeature[]; sourceFiles: number; contentRead: number; model?: ProgressModel; error?: string; }
const sha = (b: Buffer): string => createHash("sha256").update(b).digest("hex");
const now = () => new Date().toISOString();
const MAX_GRAPH_BYTES = 32 * 1024 * 1024;
const MAX_NODES = 30_000;
const MAX_LINKS = 100_000;
const SENSITIVE_REF = /(^|\/)(\.git|\.env(?:\..*)?|credentials?|secrets?|tokens?|cookies?|.*\.(?:pem|key|p12|pfx|kdbx|sqlite|db|keystore))(\/|$)/i;

function safeInside(root: string, ref: string): string | null {
  try {
    relativeRef(ref);
    if (SENSITIVE_REF.test(ref)) return null;
    const target = realpathSync(resolve(root, ref));
    const actual = relative(root, target);
    if (!actual || isAbsolute(actual) || actual === ".." || actual.startsWith(`..${sep}`)) return null;
    return SENSITIVE_REF.test(actual.replace(/\\/g, "/")) ? null : target;
  } catch { return null; }
}

function readGraphDocument(bytes: Buffer): { nodes: unknown[]; links: unknown[] } {
  // Graphify writes many fields per node/edge. Its bounded document is projected through the
  // graph schema below without applying the manual report parser's total key limit.
  const raw: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid graph");
  const graph = raw as Record<string, unknown>;
  if (!Array.isArray(graph.nodes)) throw new Error("invalid graph nodes");
  return {
    nodes: graph.nodes.slice(0, MAX_NODES),
    links: (Array.isArray(graph.links) ? graph.links : Array.isArray(graph.edges) ? graph.edges : []).slice(0, MAX_LINKS),
  };
}

function sourceRef(root: string, raw: unknown): string | null {
  if (typeof raw !== "string" || !raw || raw.length > 1024) return null;
  const normalized = raw.replace(/\\/g, "/");
  const ref = isAbsolute(normalized) ? relative(root, normalized).replace(/\\/g, "/") : normalized.replace(/^\.\//, "");
  const target = safeInside(root, ref);
  if (!target) return null;
  try { return statSync(target).isFile() ? ref : null; } catch { return null; }
}
/** Read a pinned P3 model or bounded Graphify inventory; graph counts never imply completion. */
export function readHubGraph(rootPath: string, options: { readSourceContent?: boolean; artifactRoot?: string } = {}): GraphResult {
  const root = realpathSync(rootPath); const candidatePath = join(root, "docs", "project-intelligence", "p3", "candidates", "v1", "PROJECT_BASELINE.P3.candidate.json");
  try {
    if (!options.artifactRoot && existsSync(candidatePath) && safeInside(root, "docs/project-intelligence/p3/candidates/v1/PROJECT_BASELINE.P3.candidate.json")) { const bytes = readProjectFile(candidatePath, 4 * 1024 * 1024), digest = sha(bytes), model = parseModelBytes(bytes); return { status: "available", fingerprint: digest, contentFingerprint: digest, reportStatus: "available", reportFingerprint: digest, modules: model.modules, features: model.features, sourceFiles: model.coverage.sourceFiles, contentRead: model.coverage.contentRead, model }; }
  } catch { return { status: "invalid", fingerprint: null, contentFingerprint: null, reportStatus: "invalid", reportFingerprint: null, modules: [], features: [], sourceFiles: 0, contentRead: 0, error: "候选基线格式无效" }; }
  const artifactRoot = options.artifactRoot ?? root;
  const graphRef = "graphify-out/graph.json";
  try {
    const graphPath = safeInside(artifactRoot, graphRef);
    if (!graphPath) return { status: "missing", fingerprint: null, contentFingerprint: null, reportStatus: "missing", reportFingerprint: null, modules: [], features: [], sourceFiles: 0, contentRead: 0 };
    const bytes = readProjectFile(graphPath, MAX_GRAPH_BYTES);
    const doc = readGraphDocument(bytes);
    const reportPath = safeInside(artifactRoot, "graphify-out/GRAPH_REPORT.md");
    let reportStatus: HubGraphReportStatus = "missing", reportFingerprint: string | null = null;
    try { if (reportPath) { reportFingerprint = sha(readProjectFile(reportPath, 1024 * 1024)); reportStatus = "available"; } } catch { reportStatus = "invalid"; }
    const nodes = doc.nodes.filter((n): n is Record<string, unknown> => !!n && typeof n === "object" && !Array.isArray(n));
    const names = new Map<string, string>(), filesByCommunity = new Map<string, Set<string>>(), nodeCommunity = new Map<string, string>();
    const refs = new Map<string, string | null>();
    for (const n of nodes) {
      const rawSource = n.source_file ?? n.path;
      if (typeof rawSource !== "string") continue;
      if (!refs.has(rawSource)) refs.set(rawSource, sourceRef(root, rawSource));
      const source = refs.get(rawSource);
      if (!source) continue;
      const rawCommunity = Number.isSafeInteger(n.community) ? String(n.community) : "unassigned"; const key = `graph:community-${rawCommunity.replace(/[^A-Za-z0-9_-]/g, "_")}`;
      let title = `Graphify community ${rawCommunity}`; try { if (typeof n.community_name === "string") title = text(n.community_name.replace(/https?:\/\/[^\s]+/gi, "[url omitted]"), "Graphify community", 160, false); } catch { /* treat untrusted labels as absent */ } names.set(key, title);
      const paths = filesByCommunity.get(key) ?? new Set<string>(); paths.add(source.replace(/\\/g, "/")); filesByCommunity.set(key, paths);
      if (typeof n.id === "string" && n.id.length <= 240) nodeCommunity.set(n.id, key);
    }
    const depMap = new Map<string, Set<string>>();
    for (const raw of doc.links) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const e = raw as Record<string, unknown>;
      const from = e.source ?? e.from, to = e.target ?? e.to;
      if (typeof from !== "string" || typeof to !== "string") continue;
      const a = nodeCommunity.get(from), b = nodeCommunity.get(to);
      if (a && b && a !== b) { (depMap.get(a) ?? (depMap.set(a, new Set()), depMap.get(a)!)).add(b); (depMap.get(b) ?? (depMap.set(b, new Set()), depMap.get(b)!)).add(a); }
    }
    const retained = [...filesByCommunity.entries()].slice(0, 128);
    const entries = retained.map(([id, paths]) => [id, [...paths].sort().slice(0, 40)] as const);
    const kept = new Set(entries.map(([id]) => id)), at = now();
    const sourceFiles = new Set([...filesByCommunity.values()].flatMap((paths) => [...paths]));
    const retainedFiles = new Set(entries.flatMap(([, paths]) => paths));
    let bytesRead = 0;
    const fileHashes = new Map<string, string>();
    if (options.readSourceContent !== false) {
      for (const file of [...retainedFiles].slice(0, 500)) {
        const actual = safeInside(root, file);
        if (!actual) continue;
        try {
          const data = readProjectFile(actual, 128 * 1024);
          if (bytesRead + data.length > 4 * 1024 * 1024) continue;
          bytesRead += data.length;
          fileHashes.set(file, sha(data));
        } catch { /* retain inventory path without content proof */ }
      }
    }
    const modules: IntelligenceModule[] = entries.map(([id, paths]) => ({ id: `module:${id.replace(/^graph:/, "graph/")}`, path: `graphify/${id.replace(/^graph:/, "").replace(/[^A-Za-z0-9._/-]/g, "_")}`, featureIds: [id], dependencies: [...(depMap.get(id) ?? [])].filter((d) => kept.has(d)).map((d) => `module:${d.replace(/^graph:/, "graph/")}`).slice(0, 100), files: paths.map((path) => ({ path, sha256: fileHashes.get(path) ?? "0".repeat(64), semanticReview: "inventory-only" as const })), coverage: { contentRead: paths.filter((p) => fileHashes.has(p)).length, focused: 0, partial: 0, inventoryOnly: paths.length }, pathReviewed: false, status: "unknown", lastCheckedAt: at }));
    const productTerms = /agent|bot|pet|memory|quota|payment|style|perception|login|channel|desktop|wechat|qq|feishu|dingtalk/i;
    const features: IntelligenceFeature[] = entries.map(([id, set]) => { const refs: EvidenceRef[] = [...set].slice(0, 20).map((ref) => ({ ref, ...(fileHashes.get(ref) ? { sha256: fileHashes.get(ref) } : {}), kind: "source", freshness: fileHashes.has(ref) ? "current-bound" : "pending" })); const title = names.get(id) ?? id; return { id, title, description: "Graphify 社区线索；类别是结构候选。需求、实现及运行验收仍须人工核对。", kind: productTerms.test(title) ? "product" : "engineering-support", moduleIds: [`module:${id.replace(/^graph:/, "graph/")}`], implementation: "UNKNOWN", verification: "unknown", reportedVerificationStatus: "unknown", weight: 1, weightConfirmed: false, weightBasis: "Provisional unit weight; not a completion score.", priority: "normal", priorityReason: "Inventory-only candidate.", confidence: 0.2, confidenceBasis: "Graph inventory does not review semantics.", lastCheckedAt: at, sourceRefs: refs, verificationClaims: [], audit: [{ at, actor: "analyzer", action: "graph-inventory", reason: "Unknown until human review; no completion inferred." }] }; });
    const fingerprint = sha(bytes), contentFingerprint = sha(Buffer.from(JSON.stringify({ graph: fingerprint, report: reportFingerprint, files: [...sourceFiles].sort().map((ref) => [ref, fileHashes.get(ref) ?? null]) }), "utf8"));
    const contentRead = fileHashes.size;
    if (!modules.length || !features.length) return { status: "missing", fingerprint, contentFingerprint, reportStatus, reportFingerprint, modules: [], features: [], sourceFiles: sourceFiles.size, contentRead };
    return { status: "available", fingerprint, contentFingerprint, reportStatus, reportFingerprint, modules, features, sourceFiles: sourceFiles.size, contentRead };
  } catch { return { status: "invalid", fingerprint: null, contentFingerprint: null, reportStatus: "invalid", reportFingerprint: null, modules: [], features: [], sourceFiles: 0, contentRead: 0, error: "Graphify 数据无法读取" }; }
}
