import { createHash } from "node:crypto";
import { id, readProjectFile } from "./projectInput";
import { calculate, parseModelBytes, type CalculatedProgress, type IntelligenceFeature, type ProgressModel } from "./model";

export interface ProjectIntelligenceOverview {
  projectId: string;
  name: string;
  applicationVersion: string;
  candidateVersion: number;
  reviewStatus: "pending";
  applicationReady: false;
  source: { p1Sha256: string; p2Sha256: string; head: string };
  progress: CalculatedProgress;
  featureCounts: { product: number; engineeringSupport: number };
  moduleCount: number;
  remainingWorkCount: number;
  latestAudit: { at: string; actor: string; action: string; reason: string } | null;
  readOnly: true;
}

export interface ProjectIntelligenceModule {
  id: string;
  path: string;
  featureIds: string[];
  dependencies: string[];
  coverage: ProgressModel["modules"][number]["coverage"];
  fileCount: number;
  status: ProgressModel["modules"][number]["status"];
  lastCheckedAt: string;
}

export interface ProjectIntelligenceFeature {
  id: string;
  title: string;
  description: string;
  kind: IntelligenceFeature["kind"];
  moduleIds: string[];
  implementation: IntelligenceFeature["implementation"];
  verification: IntelligenceFeature["verification"];
  reportedVerificationStatus: IntelligenceFeature["reportedVerificationStatus"];
  priority: IntelligenceFeature["priority"];
  confidence: number;
  weight: number;
  weightConfirmed: boolean;
  lastCheckedAt: string;
  manualLocked: boolean;
}

export interface ProjectIntelligenceWork {
  id: string;
  key: string;
  kind: ProgressModel["workItems"][number]["kind"];
  title: string;
  description: string;
  status: ProgressModel["workItems"][number]["status"];
  priority: ProgressModel["workItems"][number]["priority"];
  moduleIds: string[];
  featureIds: string[];
  dependsOn: string[];
  evidenceRefs: string[];
  mainLink: ProgressModel["workItems"][number]["mainLink"] | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  acceptanceEvidenceRequired: boolean;
  manualConfirmation: "required";
}

export interface ProjectIntelligenceEvidence {
  featureId: string;
  refs: IntelligenceFeature["sourceRefs"];
  claims: IntelligenceFeature["verificationClaims"];
}

export interface ProjectIntelligenceHistory {
  version: number;
  createdAt: string;
  firstBaselineAt: string;
  source: { p1Sha256: string; p2Sha256: string; head: string };
  operationId: string;
  parentHash: string | null;
  delta: ProgressModel["delta"];
  audit: ProgressModel["audit"];
  changeSets: ProgressModel["changeSets"];
}

export interface ProjectIntelligenceAnalysisStatus {
  modules: number;
  modulesReviewed: number;
  sourceFiles: number;
  contentRead: number;
  focused: number;
  focusedPartial: number;
  inventoryOnly: number;
  currentVerificationProduct: number;
  currentVerificationEngineering: number;
  readOnly: true;
}

export interface ProjectIntelligenceApi {
  getProjectOverview(): Promise<ProjectIntelligenceOverview>;
  getProjectModules(): Promise<ProjectIntelligenceModule[]>;
  getFeatureStatus(): Promise<ProjectIntelligenceFeature[]>;
  getRemainingWork(): Promise<ProjectIntelligenceWork[]>;
  getProgressHistory(): Promise<ProjectIntelligenceHistory>;
  getEvidence(featureId?: string): Promise<ProjectIntelligenceEvidence[]>;
  getAnalysisStatus(): Promise<ProjectIntelligenceAnalysisStatus>;
}

export const P3_CANDIDATE_SHA256 = "9df44ca52625c0210740411bb4a94bdf44f74e36d97c8cf55aa5610f472f264e";

export function validateFeatureId(value: unknown): string {
  try { return id(value); } catch { throw new Error("功能 ID 无效。"); }
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

export class ProjectIntelligenceService implements ProjectIntelligenceApi {
  private cached: { model: ProgressModel; sha256: string } | null = null;

  constructor(private readonly candidatePath: string, private readonly expectedSha256 = P3_CANDIDATE_SHA256, private readonly applicationVersion = "unknown") {}

  private load(): { model: ProgressModel; sha256: string } {
    try {
      // Every request rechecks the file, including when a validated model is cached.
      const bytes = readProjectFile(this.candidatePath, 4 * 1024 * 1024);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      if (sha256 !== this.expectedSha256) throw new Error("hash mismatch");
      if (this.cached?.sha256 === sha256) return this.cached;
      const model = parseModelBytes(bytes);
      if (model.version !== 1 || model.reviewStatus !== "pending" || model.applicationReady !== false) throw new Error("candidate state mismatch");
      this.cached = { model, sha256 };
      return this.cached;
    } catch {
      throw new Error("P3 候选基线校验失败，已拒绝加载。");
    }
  }

  getProjectOverview(): Promise<ProjectIntelligenceOverview> {
    const { model } = this.load();
    const progress = calculate(model);
    return Promise.resolve({
      projectId: model.projectId,
      name: "Petomoko",
      applicationVersion: this.applicationVersion,
      candidateVersion: model.version,
      reviewStatus: model.reviewStatus,
      applicationReady: model.applicationReady,
      source: { p1Sha256: model.source.p1Sha256, p2Sha256: model.source.p2Sha256, head: model.source.head },
      progress,
      featureCounts: {
        product: model.features.filter((feature) => feature.kind === "product").length,
        engineeringSupport: model.features.filter((feature) => feature.kind === "engineering-support").length,
      },
      moduleCount: model.modules.length,
      remainingWorkCount: model.workItems.length,
      latestAudit: model.audit.length ? ((entry) => ({ at: entry.at, actor: entry.actor, action: entry.action, reason: entry.reason }))(model.audit[model.audit.length - 1]) : null,
      readOnly: true,
    });
  }

  getProjectModules(): Promise<ProjectIntelligenceModule[]> {
    const { model } = this.load();
    return Promise.resolve(model.modules.map((module) => ({
      id: module.id, path: module.path, featureIds: [...module.featureIds], dependencies: [...module.dependencies],
      coverage: clone(module.coverage), fileCount: module.files.length, status: module.status, lastCheckedAt: module.lastCheckedAt,
    })));
  }

  getFeatureStatus(): Promise<ProjectIntelligenceFeature[]> {
    const { model } = this.load();
    return Promise.resolve(model.features.map((feature) => ({
      id: feature.id, title: feature.title, description: feature.description, kind: feature.kind,
      moduleIds: [...feature.moduleIds], implementation: feature.implementation, verification: feature.verification,
      reportedVerificationStatus: feature.reportedVerificationStatus, priority: feature.priority,
      confidence: feature.confidence, weight: feature.weight, weightConfirmed: feature.weightConfirmed,
      lastCheckedAt: feature.lastCheckedAt, manualLocked: model.manualLocks.includes(feature.id),
    })));
  }

  getRemainingWork(): Promise<ProjectIntelligenceWork[]> {
    const { model } = this.load();
    return Promise.resolve(model.workItems.map((work) => ({
      id: work.id, key: work.key, kind: work.kind, title: work.title, description: work.description,
      status: work.status, priority: work.priority, mainLink: work.mainLink ? clone(work.mainLink) : null,
      moduleIds: [...work.moduleIds], featureIds: [...work.featureIds], dependsOn: [...work.dependsOn], evidenceRefs: [...work.evidenceRefs],
      createdAt: work.createdAt, updatedAt: work.updatedAt, completedAt: work.completedAt,
      acceptanceEvidenceRequired: work.acceptanceEvidenceRequired, manualConfirmation: "required" as const,
    })));
  }

  getProgressHistory(): Promise<ProjectIntelligenceHistory> {
    const { model } = this.load();
    return Promise.resolve({ version: model.version, createdAt: model.createdAt, firstBaselineAt: model.firstBaselineAt, source: { p1Sha256: model.source.p1Sha256, p2Sha256: model.source.p2Sha256, head: model.source.head }, operationId: model.operationId, parentHash: model.parentHash, delta: clone(model.delta), audit: model.audit.map((entry) => ({ at: entry.at, actor: entry.actor, action: entry.action, target: entry.target, reason: entry.reason })), changeSets: clone(model.changeSets) });
  }

  getEvidence(featureId?: string): Promise<ProjectIntelligenceEvidence[]> {
    if (featureId !== undefined) validateFeatureId(featureId);
    const { model } = this.load();
    const features = featureId ? model.features.filter((feature) => feature.id === featureId) : model.features;
    if (featureId && !features.length) throw new Error("功能不存在。");
    return Promise.resolve(features.map((feature) => ({ featureId: feature.id, refs: clone(feature.sourceRefs), claims: clone(feature.verificationClaims) })));
  }

  getAnalysisStatus(): Promise<ProjectIntelligenceAnalysisStatus> {
    const { model } = this.load();
    const progress = calculate(model);
    return Promise.resolve({
      modules: model.coverage.modules,
      modulesReviewed: progress.analysis.modulePathReview.knownLower,
      sourceFiles: model.coverage.sourceFiles,
      contentRead: model.coverage.contentRead,
      focused: model.coverage.focused,
      focusedPartial: model.coverage.partial,
      inventoryOnly: model.coverage.inventoryOnly,
      currentVerificationProduct: progress.verification.product.knownLower,
      currentVerificationEngineering: progress.verification["engineering-support"].knownLower,
      readOnly: true,
    });
  }
}
