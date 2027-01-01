import type { CalculatedProgress, EvidenceFreshness, EvidenceRef, IntelligenceFeature, IntelligenceModule, IntelligenceWork, ProgressModel, VerificationClaim, AxisStatus } from "./model";

export type HubLocation = "available" | "missing";
export type HubGraphStatus = "available" | "missing" | "stale" | "invalid";
export type HubGraphReportStatus = "available" | "missing" | "invalid";
export type HubProjectCategory = "firmware" | "desktop" | "frontend" | "service" | "mini-program" | "hardware" | "documentation" | "general" | "unrecognized";
export type HubAnalysisStatus = "ready" | "unavailable" | "missing";
export interface HubProject {
  projectId: string; name: string; category: HubProjectCategory; analysisStatus: HubAnalysisStatus; revision: number; activeVersion: number | null;
  candidateHash: string | null; candidateVersion: number | null; candidatePending: boolean; location: HubLocation;
  graphStatus: HubGraphStatus; automatic: boolean; registeredAt: string; updatedAt: string; removedAt: string | null;
}
export interface HubGitSummary {
  available: boolean; head: string | null; branch: string | null; upstream: string | null;
  ahead: number; behind: number; changed: number; added: number; deleted: number; renamed: number;
  resetOrRewrite: boolean; fingerprint: string | null; observedAt: string;
}
export interface HubFileChange { path: string; previousPath: string | null; status: "added" | "modified" | "deleted" | "renamed" | "copied" | "unknown"; beforeHash: string | null; afterHash: string | null; }
export interface HubCommit { id: string; parents: string[]; committedAt: string; }
export interface HubVersion { version: number; hash: string; parentHash: string | null; createdAt: string; operation: string; }
export interface HubSuggestion {
  suggestionId: string; key: string; title: string; detail: string; featureId: string | null;
  evidence: EvidenceRef[]; sourceHash: string; status: "pending" | "accepted" | "rejected";
  decisionReason: string; createdAt: string; updatedAt: string;
  aiReview?: { implementation: AxisStatus; reason: string; sourceHash: string; evidenceRefs: Array<{ ref: string; sha256: string }>; model: string; at: string };
  sourceBindings: HubSourceBinding[]; needsCheck: boolean;
}
export interface HubSourceBinding { ref: string; status: HubFileChange["status"]; beforeHash: string | null; afterHash: string | null; }
export interface HubObservation {
  observationId: string; kind: "git" | "graph" | "analysis"; fingerprint: string; observedAt: string;
  head: string | null; graphStatus: HubGraphStatus; changedPaths: string[]; impactedModules: string[]; unmappedPaths: string[];
  git: HubGitSummary; files: HubFileChange[]; commits: HubCommit[]; historyUncertain: boolean;
}
export interface HubAudit { auditId: string; at: string; actor: "system" | "human"; action: string; target: string; reason: string; beforeHash: string | null; afterHash: string | null; }
export interface HubProjectData {
  overview: { progress: CalculatedProgress; featureCounts: { product: number; engineeringSupport: number }; moduleCount: number; remainingWorkCount: number; activeVersion: number | null; candidateHash: string | null };
  modules: IntelligenceModule[]; features: IntelligenceFeature[]; work: IntelligenceWork[];
  history: HubVersion[]; analysis: { graphStatus: HubGraphStatus; graphReportStatus: HubGraphReportStatus; sourceFiles: number; contentRead: number; focused: number; partial: number; inventoryOnly: number; stale: boolean };
  evidence: Array<{ featureId: string; refs: EvidenceRef[]; claims: VerificationClaim[] }>;
}
export interface HubProjectState {
  project: HubProject; data: HubProjectData | null; candidateData: HubProjectData | null; git: HubGitSummary;
  versions: HubVersion[]; suggestions: HubSuggestion[]; observations: HubObservation[]; audit: HubAudit[];
}
export interface HubSnapshot { hash: string; model: ProgressModel; }
export interface HubStoredProject extends Omit<HubProject, "category" | "analysisStatus"> {
  rootPath: string; removedAt: string | null; git: HubGitSummary; graph: { status: HubGraphStatus; fingerprint: string | null; contentFingerprint: string | null; reportStatus: HubGraphReportStatus; reportFingerprint: string | null; source: "p3" | "graphify" | "content" | null };
  snapshots: HubSnapshot[]; suggestions: HubSuggestion[]; observations: HubObservation[]; audit: HubAudit[];
  gitState: { head: string | null; fingerprint: string | null; branch: string | null };
}
export interface HubDocument { schemaVersion: 1; revision: number; updatedAt: string; projects: HubStoredProject[]; }
export interface AddHubProjectResult { project: HubProject; state: HubProjectState; }
export interface HubImportSource { sourceId: string; kind: "codex" | "claude" | "configured-agent"; name: string; detail: string; }
export interface HubImportCandidate { candidateId: string; name: string; alreadyRegistered: boolean; }
export interface HubActionResult { ok: boolean; status: "ok" | "invalid" | "conflict" | "unavailable" | "cancelled"; detail: string; state?: HubProjectState; }
/** Batch review records the human decision; it never promotes AI proposals or changes verification. */
export interface HubBatchReviewResult { state: HubProjectState; accepted: number; closed: number; }
/** A human verification result; Main derives the source bindings from the active snapshot, never from the caller. */
export interface HubVerificationInput { projectId: string; expectedRevision: number; featureId: string; result: "pass" | "fail"; gate: string; reason: string; evidenceRefs: string[]; validUntil: string | null; }
export interface HubAnalysisProposal { implementation: AxisStatus; reason: string; evidenceRefs: Array<{ ref: string; sha256: string }>; sourceHash: string; }
export type HubAnalyzer = (input: { title: string; description: string; implementation: AxisStatus; sourceHash: string; sources: Array<{ ref: string; sha256: string; text: string; truncated: boolean }> }) => Promise<HubAnalysisProposal | null>;
export interface HubCompareResult { projectId: string; fromVersion: number; toVersion: number; changedFeatureIds: string[]; changedModuleIds: string[]; changedWorkIds: string[]; featureChanges: Array<{ featureId: string; title: string; before: AxisStatus | null; after: AxisStatus | null; beforeVerification: EvidenceFreshness | null; afterVerification: EvidenceFreshness | null }>; progressBefore: CalculatedProgress; progressAfter: CalculatedProgress; beforeHash: string; afterHash: string; }
export interface ProjectHubApi {
  listImportSources(): Promise<HubImportSource[]>; listImportCandidates(sourceId: string): Promise<HubImportCandidate[]>;
  addDiscoveredProject(input: { sourceId: string; candidateId: string }): Promise<AddHubProjectResult | null>;
  listProjects(): Promise<HubProject[]>; addProject(): Promise<AddHubProjectResult | null>; getState(projectId: string): Promise<HubProjectState>;
  refresh(projectId: string): Promise<HubProjectState>; refreshAnalysis(projectId: string): Promise<HubProjectState>; setAutomatic(projectId: string, enabled: boolean): Promise<HubProjectState>;
  activateBaseline(input: { projectId: string; expectedRevision: number; candidateHash: string }): Promise<HubProjectState | null>;
  reviewSuggestion(input: { projectId: string; expectedRevision: number; suggestionId: string; decision: "accept" | "reject"; implementation?: AxisStatus; reason: string }): Promise<HubProjectState | null>;
  acceptAllSuggestions(input: { projectId: string; expectedRevision: number }): Promise<HubBatchReviewResult | null>;
  pickVerificationEvidence(projectId: string): Promise<string[]>;
  recordVerification(input: HubVerificationInput): Promise<HubProjectState | null>;
  analyzeSuggestion(projectId: string, suggestionId: string): Promise<HubProjectState>;
  compareVersions(input: { projectId: string; fromVersion: number; toVersion: number }): Promise<HubCompareResult>;
  rollback(input: { projectId: string; expectedRevision: number; version: number }): Promise<HubProjectState | null>;
  removeProject(input: { projectId: string; expectedRevision: number }): Promise<boolean>;
}
export interface HubServiceApi extends Omit<ProjectHubApi, "listImportSources" | "listImportCandidates" | "addDiscoveredProject" | "addProject" | "activateBaseline" | "reviewSuggestion" | "acceptAllSuggestions" | "pickVerificationEvidence" | "recordVerification" | "rollback" | "removeProject"> {
  addProject(rootPath: string): Promise<AddHubProjectResult>;
  activateBaseline(input: { projectId: string; expectedRevision: number; candidateHash: string; confirmed: boolean }): Promise<HubProjectState | null>;
  reviewSuggestion(input: { projectId: string; expectedRevision: number; suggestionId: string; decision: "accept" | "reject"; implementation?: AxisStatus; reason: string; confirmed: boolean }): Promise<HubProjectState | null>;
  acceptAllSuggestions(input: { projectId: string; expectedRevision: number; confirmed: boolean }): Promise<HubBatchReviewResult | null>;
  pickVerificationEvidence(projectId: string, pickFiles: (root: string) => Promise<string[]>): Promise<string[]>;
  recordVerification(input: HubVerificationInput & { confirmed: boolean }): Promise<HubProjectState | null>;
  rollback(input: { projectId: string; expectedRevision: number; version: number; confirmed: boolean }): Promise<HubProjectState | null>;
  removeProject(input: { projectId: string; expectedRevision: number; confirmed: boolean }): Promise<boolean>;
}
