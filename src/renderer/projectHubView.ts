import type { PenguinPetApi } from "./types";
import type { ProjectIntelligenceEvidence, ProjectIntelligenceFeature, ProjectIntelligenceModule } from "../main/projectIntelligence/runtime";
import type { HubImportCandidate, HubImportSource, HubProject, HubProjectCategory, HubProjectState } from "../main/projectIntelligence/hubTypes";
import type { AxisStatus } from "../main/projectIntelligence/model";

type HubTab = "overview" | "structure" | "features" | "acceptance" | "work" | "history";
type PortfolioStatus = "progress" | "complete" | "unassessed" | "unavailable";
const tabs: Record<HubTab, string> = { overview: "项目概况", structure: "工程结构", features: "功能进度", acceptance: "验收", work: "任务与风险", history: "历史" };
const portfolioStatusLabels: Record<PortfolioStatus, string> = { progress: "进行中", complete: "已完成", unassessed: "待评估", unavailable: "暂不可读" };
const emptyVerificationDraft = () => ({ result: "" as "" | "pass" | "fail", gate: "", reason: "", evidenceRefs: [] as string[], validUntil: "" });
const esc = (value: unknown): string => String(value ?? "").replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[char]!));
const projectAvatarUrl = new URL("../../build/petomoko.png", import.meta.url).href;
const isCanonicalProjectName = (name: string): boolean => {
  const normalized = name.trim().toLowerCase();
  return normalized === "petomoko" || normalized === "penguin desktop pet" || normalized === "penguindesktoppet";
};
const displayProjectName = (name: string): string => isCanonicalProjectName(name) ? "Petomoko" : name;
const iconPaths: Record<string, string> = {
  layers: '<path d="m12 3 9 5-9 5-9-5 9-5Z"/><path d="m3 12 9 5 9-5M3 16l9 5 9-5"/>',
  folder: '<path d="M3.5 6.5h6l2 2h9v10h-17z"/><path d="M3.5 9h17"/>',
  shield: '<path d="M12 3 19 6v5c0 4.5-3 7.8-7 10-4-2.2-7-5.5-7-10V6z"/><path d="m9 12 2 2 4-4"/>',
  refresh: '<path d="M20 7v5h-5M4 17v-5h5"/><path d="M6 9a7 7 0 0 1 12-2l2 2M4 15l2 2a7 7 0 0 0 12-2"/>',
  check: '<path d="M5 4h14v17H5z"/><path d="M9 4V2h6v2M8 10h8M8 14h3l2 2 3-4"/>',
  activity: '<path d="M3 12h4l3-7 4 14 3-7h4"/>',
  cube: '<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9z"/><path d="m4 7.5 8 4.5 8-4.5M12 12v9"/>',
  grid: '<rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><rect x="14" y="14" width="6" height="6" rx="1"/>',
  file: '<path d="M6 3h8l5 5v13H6z"/><path d="M14 3v6h5M9 13h7M9 17h7"/>',
  code: '<path d="m8 7-5 5 5 5M16 7l5 5-5 5M14 4l-4 16"/>',
  add: '<path d="M12 5v14M5 12h14"/>',
  work: '<path d="M4 5h16v15H4z"/><path d="M9 5V3h6v2M4 10h16M10 13l2 2 4-4"/>',
  warning: '<path d="m12 3 9 17H3z"/><path d="M12 9v5M12 17h.01"/>',
  play: '<path d="M8 5.5v13L19 12z"/>',
  checkCircle: '<circle cx="12" cy="12" r="9"/><path d="m8 12 2.5 2.5L16.5 9"/>',
  git: '<circle cx="7" cy="6" r="2"/><circle cx="17" cy="18" r="2"/><circle cx="7" cy="18" r="2"/><path d="M7 8v8M9 6h4a4 4 0 0 1 4 4v6"/>',
  chevron: '<path d="m9 5 7 7-7 7"/>',
};
function svgIcon(name: keyof typeof iconPaths, className = ""): string { return `<svg class="${className}" aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${iconPaths[name]}</svg>`; }
function projectAvatar(name: string): string { return isCanonicalProjectName(name) ? `<img class="project-hub__project-avatar" src="${projectAvatarUrl}" alt="">` : `<span class="project-hub__project-avatar project-hub__project-avatar--neutral">${svgIcon("folder")}</span>`; }
const dateLabel = (value: string): string => { const date = new Date(value); return Number.isFinite(date.getTime()) ? date.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }) : "时间未记录"; };
const projectTypes: Record<HubProjectCategory, string> = {
  desktop: "桌面应用", frontend: "Web 前端", service: "后端服务", firmware: "嵌入式固件",
  hardware: "硬件设计", "mini-program": "小程序", documentation: "文档项目", general: "通用软件",
  unrecognized: "本地工程 · 类型待识别",
};
const projectTypeLabel = (project: HubProject): string => projectTypes[project.category] ?? projectTypes.unrecognized;
function analysisFeedback(state: HubProjectState): string {
  const { project } = state;
  if (project.location === "missing") return "工程目录暂不可访问，可以查看已保存的历史。";
  const method = project.analysisStatus === "unavailable" ? "已读取本地工程内容" : "已读取 Graphify 分析";
  if (!state.data) return "未找到可建立基线的工程内容，可以补充源码或工程文档后重试。";
  if (project.graphStatus === "stale") return "源码与已保存的分析存在差异，请核对工程结构与证据。";
  if (project.candidatePending) return `${method}，候选基线 v${project.candidateVersion} 待审核。`;
  return `${method}，可查看工程结构和验证记录。`;
}
function label(status: string): string {
  const actions: Record<string, string> = { "project-added": "添加工程", "project-reopened": "恢复工程记录", "project-removed": "移除工程", "baseline-activated": "人工启用基线", "suggestion-accepted": "接受状态建议", "suggestion-rejected": "拒绝状态建议", "ai-review-suggestion": "AI 生成建议", "ai-review-unavailable": "AI 审核不可用", "git-change-observed": "记录 Git 变化", "git-reset-or-rewrite-observed": "记录 Git 回退或重写", "rollback-copy": "恢复历史版本", "candidate-generated": "生成候选基线", "analysis-candidate-generated": "生成分析候选", "candidate-manual-review-preserved": "保留人工确认状态", "automatic-review-setting": "修改自动检测设置" };
  if (actions[status]) return actions[status];
  return ({ IMPLEMENTED: "已实现", PARTIAL: "部分实现", DEFECT: "存在缺陷", NOT_FOUND: "未发现实现", UNKNOWN: "无法判断", "current-bound": "当前已绑定", historical: "历史记录", pending: "待审核 / 待验证", stale: "已失效", unknown: "未知", candidate: "候选", high: "高", normal: "普通", low: "低", import: "导入", human: "人工", analyzer: "分析器", system: "系统", current: "当前", implementation: "实现", verification: "验证", "module-review": "模块复核", "human-decision": "人工决策", "full-review": "全量复核", source: "源码", "test-definition": "测试定义", document: "文档" } as Record<string, string>)[status] ?? status;
}
function versionTitle(operation: string): string {
  if (operation.startsWith("review-")) return "人工状态审核";
  if (operation.startsWith("rollback-")) return "历史恢复";
  if (operation.includes("graph") || operation.includes("analysis")) return "工程分析候选";
  if (operation.startsWith("p3-")) return "P3 初始候选";
  if (operation.includes("manual")) return "保留人工确认状态";
  return "基线快照";
}
function portfolioRegion(markup: string | null): string {
  return `<div data-hub-global-overview aria-busy="${markup === null}">${markup ?? `<div class="project-hub__global-loading">正在读取登记工程…</div>`}</div>`;
}
export function renderProjectHubShell(): string {
  return `<section class="settings-page project-hub" data-project-hub-root data-hub-screen="portfolio">
    <header class="project-hub__header">
      <span class="project-hub__brand-mark" data-hub-brand-mark>${svgIcon("layers")}</span>
      <img class="project-hub__avatar" data-hub-avatar src="${projectAvatarUrl}" alt="" hidden>
      <span class="project-hub__project-mark project-hub__avatar--neutral" data-hub-project-mark hidden>${svgIcon("folder")}</span>
      <div class="project-hub__title"><h2><span data-hub-title>Project Hub</span></h2><p class="project-hub__notice" data-hub-notice>所有登记工程全局总览</p></div>
      <img class="project-hub__hero-art" data-hub-hero-art src="${projectAvatarUrl}" alt="">
    </header>
    <div class="project-hub__quick-add" data-hub-header-actions><button type="button" class="project-hub__add-action" data-hub-action="add">${svgIcon("add")}<span>\u6dfb\u52a0\u5de5\u7a0b</span></button><details class="project-hub__management-wrap" hidden><summary>${svgIcon("activity")}<span>\u5de5\u7a0b\u7ba1\u7406</span></summary><div class="project-hub__management" data-hub-management></div></details><button type="button" class="project-hub__history-action" data-hub-tab="history" aria-pressed="false" hidden>\u5386\u53f2</button></div>
    <p class="project-hub__feedback" data-hub-feedback role="status"></p>
    <nav class="project-hub__tabs" aria-label="工程工作区" hidden>${Object.entries(tabs).filter(([tab]) => tab !== "history").map(([tab, title]) => `<button type="button" data-hub-tab="${tab}" aria-pressed="${tab === "overview"}">${title}</button>`).join("")}</nav>
    <p class="project-hub__context" data-hub-project-context hidden></p>
    <div class="project-hub__body" data-hub-body aria-live="polite">${portfolioRegion(null)}</div>
  </section>`;
}
export class ProjectHubView {
  private root: HTMLElement | null = null;
  private generation = 0;
  private tab: HubTab = "overview";
  private screen: "portfolio" | "project" = "portfolio";
  private portfolioMarkup: string | null = null;
  private portfolioScrollTop = 0;
  private kind = "product";
  private status = "all";
  private projects: HubProject[] = [];
  private selected = "";
  private loadingSelected = false;
  private state: HubProjectState | null = null;
  private busy = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private renderedScope = "";
  private overviewGeneration = 0;
  private previewCandidate = false;
  private managementKey = "";
  private verificationFeatureId: string | null = null;
  private verificationScope = "";
  private importOpen = false;
  private importSources: HubImportSource[] = [];
  private importSourceId = "";
  private importCandidates: HubImportCandidate[] = [];
  private importCandidateId = "";
  private importLoading = false;
  private importGeneration = 0;
  private importPreviousScreen: "portfolio" | "project" = "portfolio";
  private verificationDraft = emptyVerificationDraft();
  private data: {
    overview: Awaited<ReturnType<PenguinPetApi["projectIntelligence"]["getProjectOverview"]>>;
    modules: Awaited<ReturnType<PenguinPetApi["projectIntelligence"]["getProjectModules"]>>;
    features: ProjectIntelligenceFeature[];
    work: Awaited<ReturnType<PenguinPetApi["projectIntelligence"]["getRemainingWork"]>>;
    history: Awaited<ReturnType<PenguinPetApi["projectIntelligence"]["getProgressHistory"]>>;
    analysis: Awaited<ReturnType<PenguinPetApi["projectIntelligence"]["getAnalysisStatus"]>>;
    evidence: ProjectIntelligenceEvidence[];
  } | null = null;
  constructor(private readonly api: PenguinPetApi["projectHub"], private readonly onScreenChange?: (screen: "portfolio" | "project") => void) {}
  returnToPortfolio(): boolean {
    if (this.screen !== "project") return false;
    this.feedback("");
    this.screen = "portfolio"; this.tab = "overview"; this.renderManagement(); this.render(false);
    void this.load();
    return true;
  }
  attach(root: HTMLElement): void {
    this.leave(); this.root = root;
    root.addEventListener("click", this.onClick); root.addEventListener("keydown", this.onKeyDown); root.addEventListener("change", this.onChange); root.addEventListener("input", this.onInput);
    this.loadingSelected = this.screen === "project";
    this.render(false);
    void this.load();
    this.timer = setInterval(() => {
      const automatic = this.screen === "project" ? this.state?.project.automatic : this.projects.some(project => project.automatic);
      if (automatic && !this.busy) void this.poll();
    }, 30000);
  }
  /** Cheap liveness check: only pull the full project state when its public metadata moved. */
  private async poll(): Promise<void> {
    if (!this.root || this.busy) return;
    const generation = this.generation;
    let projects: HubProject[];
    try { projects = await this.api.listProjects(); } catch { return; }
    if (!this.root || generation !== this.generation) return;
    const listKey = (items: HubProject[]): string => items.map((project) => `${project.projectId}:${project.revision}:${project.updatedAt}:${project.category}:${project.analysisStatus}:${project.activeVersion}:${project.candidateVersion}:${project.candidatePending}:${project.location}:${project.automatic}:${project.graphStatus}`).join("|");
    const current = projects.find((project) => project.projectId === this.selected);
    const known = this.state?.project;
    if (listKey(projects) === listKey(this.projects) && (this.screen === "portfolio" || !current || (known && current.revision === known.revision && current.updatedAt === known.updatedAt))) return;
    await this.load(false);
  }
  leave(): void {
    this.generation++; this.overviewGeneration++; this.root?.removeEventListener("click", this.onClick); this.root?.removeEventListener("keydown", this.onKeyDown); this.root?.removeEventListener("change", this.onChange); this.root?.removeEventListener("input", this.onInput);
    if (this.timer) clearInterval(this.timer); this.timer = null;
    this.importGeneration++; this.importOpen = false; this.importSources = []; this.importCandidates = []; this.importSourceId = ""; this.importCandidateId = "";
    this.root = null; this.data = null; this.loadingSelected = false; this.selectVerificationFeature(null);
  }
  private async load(renderBody = true): Promise<void> {
    const generation = ++this.generation;
    try {
      const projects = await this.api.listProjects();
      if (!this.root || generation !== this.generation) return;
      if (!projects.some(p => p.projectId === this.selected)) this.selected = projects[0]?.projectId ?? "";
      if (this.screen === "portfolio") {
        this.projects = projects;
        if (!this.importOpen) await this.loadGlobalOverview();
        return;
      }
      const state = this.selected ? await this.api.getState(this.selected) : null;
      if (!this.root || generation !== this.generation) return;
      this.loadingSelected = false;
      const previous = JSON.stringify(this.state); this.projects = projects; this.state = state;
      if (!state?.candidateData) this.previewCandidate = false;
      this.adapt(); this.renderManagement();
      if (renderBody || previous !== JSON.stringify(state)) this.render();
    } catch {
      if (!this.root || generation !== this.generation) return;
      this.loadingSelected = false;
      const body = this.root.querySelector<HTMLElement>("[data-hub-global-overview]") ?? this.root.querySelector<HTMLElement>("[data-hub-body]");
      if (body) {
        body.innerHTML = `<div class="project-hub__error"><strong>工程数据读取失败</strong><p>原有历史已保留。请检查数据或目录后重试。</p><button type="button" data-hub-action="reload">重新加载</button></div>`;
        body.removeAttribute("aria-busy");
      }
    }
  }
  private adapt(): void {
    const s = this.state, d = this.previewCandidate ? s?.candidateData ?? s?.data : s?.data; if (!s || !d) { this.data = null; return; }
    if (!d.features.some(f => f.kind === this.kind)) this.kind = d.features[0]?.kind ?? "product";
    this.data = {
      overview: { projectId: s.project.projectId, name: s.project.name, applicationVersion: "", candidateVersion: s.project.candidateVersion ?? 1, reviewStatus: "pending", applicationReady: false, source: { p1Sha256: "", p2Sha256: "", head: s.git.head ?? "" }, progress: d.overview.progress, featureCounts: d.overview.featureCounts, moduleCount: d.overview.moduleCount, remainingWorkCount: d.overview.remainingWorkCount, latestAudit: s.audit.at(-1) ?? null, readOnly: true },
      modules: d.modules.map(m => ({ ...m, fileCount: m.files.length })),
      features: d.features.map(f => ({ ...f, manualLocked: f.audit.some(a => a.actor === "human") })),
      work: d.work.map(w => ({ ...w, mainLink: w.mainLink ?? null, manualConfirmation: "required" })),
      history: { version: s.project.activeVersion ?? s.project.candidateVersion ?? 1, createdAt: s.project.updatedAt, firstBaselineAt: s.project.registeredAt, source: { p1Sha256: "", p2Sha256: "", head: s.git.head ?? "" }, operationId: "project-hub", parentHash: null, delta: null, audit: [], changeSets: [] },
      analysis: { modules: d.modules.length, modulesReviewed: d.modules.filter(m => m.pathReviewed).length, sourceFiles: d.analysis.sourceFiles, contentRead: d.analysis.contentRead, focused: d.analysis.focused, focusedPartial: d.analysis.partial, inventoryOnly: d.analysis.inventoryOnly, currentVerificationProduct: d.overview.progress.verification.product.knownLower, currentVerificationEngineering: d.overview.progress.verification["engineering-support"].knownLower, readOnly: true },
      evidence: d.evidence,
    };
  }
  private renderManagement(): void {
    const host = this.root?.querySelector<HTMLElement>("[data-hub-management]"); if (!host) return;
    const p = this.state?.project;
    const pendingCandidate = Boolean(this.state?.candidateData);
    const report = this.state?.candidateData?.analysis.graphReportStatus ?? this.state?.data?.analysis.graphReportStatus ?? "missing";
    const key = JSON.stringify({ projects: this.projects.map(p => [p.projectId, p.name]), selected: this.selected, screen: this.screen, importing: this.importOpen, active: p?.activeVersion, candidate: p?.candidateVersion, pendingCandidate, location: p?.location, graph: p?.graphStatus, analysis: p?.analysisStatus, automatic: p?.automatic, report, preview: this.previewCandidate, busy: this.busy });
    if (key === this.managementKey && host.childElementCount) return; this.managementKey = key;
    const graphLabel = p?.analysisStatus === "unavailable" ? "不可用，已尝试本地内容分析" : p ? ({ available: "可用", missing: "暂无图谱", stale: "已过期，关联需核查", invalid: "校验失败" })[p.graphStatus] : "";
    host.innerHTML = this.screen === "project" && !this.importOpen ? `${this.projects.length > 1 ? `<label>当前工程<select data-hub-project aria-label="当前工程">${this.projects.map(p => `<option value="${esc(p.projectId)}"${p.projectId === this.selected ? " selected" : ""}>${esc(displayProjectName(p.name))}</option>`).join("")}</select></label>` : ""}<div class="project-hub__actions">${p ? `<button type="button" data-hub-action="remove">移除工程</button><button type="button" data-hub-action="refresh">检测 Git 更新</button><button type="button" data-hub-action="analysis">分析项目</button><button type="button" data-hub-action="reload">手动刷新</button>` : ""}</div>${p ? `<label class="project-hub__automatic"><input type="checkbox" data-hub-automatic ${p.automatic ? "checked" : ""}> 自动检测 Git 变化</label><small>目录：${p.location === "available" ? "可访问" : "已失效，保留历史"} · Graphify：${esc(graphLabel)}</small>` : ""}` : "";
    if (p && this.screen === "project" && !this.importOpen) host.insertAdjacentHTML("beforeend", `<small>GRAPH_REPORT.md：${esc(({ available: "已读取", missing: "缺失，仅使用当前分析数据", invalid: "读取或校验失败" })[report])}</small>${p.activeVersion && pendingCandidate ? `<label>基线视图<select data-hub-baseline-view aria-label="基线视图"><option value="formal"${!this.previewCandidate ? " selected" : ""}>正式 v${p.activeVersion}</option><option value="candidate"${this.previewCandidate ? " selected" : ""}>候选 v${p.candidateVersion} · 待确认</option></select></label>` : ""}`);
    this.updateProjectContext();
    this.syncBusyControls();
  }
  private updateProjectContext(): void {
    const notice = this.root?.querySelector<HTMLElement>("[data-hub-notice]"), p = this.state?.project;
    if (notice) notice.textContent = this.importOpen ? "选择来源，预览后确认加入"
      : this.screen === "portfolio" ? "所有登记工程全局总览"
      : this.previewCandidate && this.state?.candidateData ? `候选 v${p?.candidateVersion ?? ""} 预览`
      : p?.activeVersion && p.candidatePending ? `正式 v${p.activeVersion} · 候选 v${p.candidateVersion} 待审核`
      : p?.activeVersion ? `正式 v${p.activeVersion}`
      : p?.candidatePending ? `候选 v${p.candidateVersion} 待审核 · 待建立正式基线` : "待建立基线";
    const context = this.root?.querySelector<HTMLElement>("[data-hub-project-context]");
    if (!context) return;
    const current = this.projects.find(project => project.projectId === this.selected);
    context.hidden = true;
    context.textContent = "";
    const title = this.root?.querySelector<HTMLElement>("[data-hub-title]"); if (title) title.textContent = this.screen === "project" && current ? displayProjectName(current.name) : "Project Hub";
  }
  private syncBusyControls(): void {
    this.root?.querySelectorAll<HTMLButtonElement>("[data-hub-action]").forEach(button => { button.disabled = this.busy || button.dataset.hubSafetyDisabled === "true"; });
    this.root?.querySelectorAll<HTMLSelectElement | HTMLInputElement | HTMLTextAreaElement>("[data-hub-project], [data-hub-baseline-view], [data-hub-automatic], [data-hub-acceptance-feature], [data-hub-verification]").forEach(control => { control.disabled = this.busy; });
  }
  private currentVerificationScope(): string { return `${this.state?.project.projectId ?? ""}:${this.state?.project.activeVersion ?? ""}`; }
  private selectVerificationFeature(id: string | null): void {
    this.verificationFeatureId = id;
    this.verificationScope = this.currentVerificationScope();
    this.verificationDraft = emptyVerificationDraft();
  }
  private showAcceptance(): void {
    this.tab = "acceptance";
    const management = this.root?.querySelector<HTMLDetailsElement>(".project-hub__management-wrap");
    if (management) management.open = false;
  }
  private feedback(message: string): void { const node = this.root?.querySelector<HTMLElement>("[data-hub-feedback]"); if (node) node.textContent = message; }
  private async action(name: string, id?: string): Promise<void> {
    if (this.busy) return;
    const actionRoot = this.root;
    this.busy = true; this.renderManagement(); this.syncBusyControls();
    this.feedback(name === "analysis" ? "正在分析本地工程…" : name === "manual-add" || name === "add-import-candidate" ? "正在登记和分析工程…" : "正在处理…");
    const p = this.state?.project, projectId = p?.projectId ?? this.selected;
    try {
      if (name === "add") {
        this.importPreviousScreen = this.screen; this.screen = "portfolio";
        const management = this.root?.querySelector<HTMLDetailsElement>(".project-hub__management-wrap"); if (management) management.open = false;
        this.importOpen = true; this.importLoading = true; this.importCandidateId = ""; this.importSourceId = ""; this.importCandidates = []; this.render();
        const generation = ++this.importGeneration;
        const sources = await this.api.listImportSources();
        if (generation !== this.importGeneration || !this.root || !this.importOpen) return;
        this.importSources = sources; this.importLoading = false; this.render();
      }
      else if (name === "close-import") { this.importGeneration++; this.importOpen = false; this.screen = this.importPreviousScreen; this.importCandidateId = ""; this.importCandidates = []; this.renderManagement(); this.render(); return; }
      else if (name === "manual-add") {
        const added = await this.api.addProject();
        if (added) {
          this.selected = added.project.projectId; this.previewCandidate = false; this.screen = "project"; this.importOpen = false; this.tab = "overview";
          await this.load(); this.feedback(analysisFeedback(added.state));
        } else this.feedback("已取消，工程未登记。");
        return;
      }
      else if (name === "select-import-source" && id) {
        const generation = ++this.importGeneration; this.importSourceId = id; this.importCandidateId = ""; this.importCandidates = []; this.importLoading = true; this.render();
        const candidates = await this.api.listImportCandidates(id);
        if (generation !== this.importGeneration || !this.root || !this.importOpen || this.importSourceId !== id) return;
        this.importCandidates = candidates; this.importLoading = false; this.render(); return;
      }
      else if (name === "select-import-candidate" && id) { this.importCandidateId = id; this.render(); return; }
      else if (name === "add-import-candidate" && this.importSourceId && this.importCandidateId) {
        const sourceId = this.importSourceId, candidateId = this.importCandidateId, generation = this.importGeneration;
        const added = await this.api.addDiscoveredProject({ sourceId, candidateId });
        if (generation !== this.importGeneration || !this.root || !this.importOpen) return;
        if (added) { this.selected = added.project.projectId; this.previewCandidate = false; this.screen = "project"; this.tab = "overview"; this.importOpen = false; await this.load(); this.feedback(analysisFeedback(added.state)); return; }
        this.feedback("已取消，工程未登记。"); return;
      }
      else if (name === "remove" && p) await this.api.removeProject({ projectId, expectedRevision: p.revision });
      else if (name === "refresh") await this.api.refresh(projectId);
      else if (name === "analysis") {
        const analysed = await this.api.refreshAnalysis(projectId);
        if (this.root === actionRoot && actionRoot?.isConnected && this.selected === projectId) {
          this.previewCandidate = Boolean(analysed.candidateData);
          await this.load(); this.feedback(analysisFeedback(analysed));
        }
        return;
      }
      else if (name === "activate" && p?.candidateHash && p.candidatePending) {
        const reviewedProjectId = p.projectId, reviewedCandidateHash = p.candidateHash;
        const prepared = await this.api.refresh(reviewedProjectId);
        const fresh = prepared.project;
        if (this.root !== actionRoot || !actionRoot?.isConnected) return;
        if (this.screen !== "project" || this.selected !== reviewedProjectId || fresh.projectId !== reviewedProjectId) {
          await this.load(); this.feedback("工程选择已变化，基线未启用；请重新检查。"); return;
        }
        if (fresh.candidateHash !== reviewedCandidateHash || !fresh.candidatePending) {
          await this.load(); this.feedback("工程或候选已更新，基线未启用；请核对最新状态后重新操作。"); return;
        }
        const activated = await this.api.activateBaseline({ projectId: reviewedProjectId, expectedRevision: fresh.revision, candidateHash: reviewedCandidateHash });
        if (this.root === actionRoot && actionRoot?.isConnected) { await this.load(); this.feedback(activated ? "正式基线已启用；验证状态仍按现有证据显示。" : "已取消，正式基线未更改。"); } return;
      }
      else if (name === "rollback" && p) await this.api.rollback({ projectId, expectedRevision: p.revision, version: Number(id) });
      else if (name === "accept-all" && p) {
        const batch = await this.api.acceptAllSuggestions({ projectId, expectedRevision: p.revision });
        await this.load();
        if (this.root === actionRoot && actionRoot?.isConnected) this.feedback(batch
          ? `批量复核完成：接受 ${batch.accepted} 项${batch.closed ? `，仅关闭 ${batch.closed} 项（来源已更新或未关联能力）` : ""}。实现与验证结论未改变。`
          : "已取消，建议状态未更改。");
        return;
      }
      else if (name === "record-verification" && id) {
        this.selectVerificationFeature(id);
        this.showAcceptance();
        this.render();
        const scroller = this.root?.closest<HTMLElement>(".settings-card"); if (scroller) scroller.scrollTop = 0;
        this.root?.querySelector<HTMLElement>("[data-hub-acceptance-feature]")?.focus({ preventScroll: true });
        return;
      }
      else if (name === "pick-verification-evidence" && this.verificationFeatureId) {
        const scope = this.verificationScope;
        const refs = await this.api.pickVerificationEvidence(projectId);
        if (this.root === actionRoot && actionRoot?.isConnected && this.tab === "acceptance" && scope === this.currentVerificationScope()) {
          if (refs.length) { this.verificationDraft.evidenceRefs = refs; this.render(); }
          this.feedback(refs.length ? "" : "已取消文件选择。");
        }
        return;
      }
      else if (name === "cancel-verification") { this.selectVerificationFeature(null); this.render(); return; }
      else if (name === "submit-verification" && p && this.verificationFeatureId && this.verificationScope === this.currentVerificationScope()) {
        const draft = this.verificationDraft;
        const featureId = this.verificationFeatureId;
        if (!draft.result || !draft.gate.trim() || draft.reason.trim().length < 8 || !draft.evidenceRefs.length) {
          this.feedback("请选择结论和证据文件，并填写验收标准及至少 8 个字的说明。"); return;
        }
        const prepared = await this.api.refresh(projectId);
        if (this.root !== actionRoot || !actionRoot?.isConnected || this.selected !== projectId || this.tab !== "acceptance") return;
        if (prepared.project.activeVersion !== p.activeVersion || prepared.project.location !== "available") {
          await this.load(); this.feedback("工程或正式基线已变化，请重新选择验收项。"); return;
        }
        const recorded = await this.api.recordVerification({ projectId, expectedRevision: prepared.project.revision, featureId, result: draft.result, gate: draft.gate.trim(), reason: draft.reason.trim(), evidenceRefs: draft.evidenceRefs, validUntil: draft.validUntil ? `${draft.validUntil}T23:59:59.000Z` : null });
        await this.load();
        if (this.root === actionRoot && actionRoot?.isConnected && this.selected === projectId) {
          if (recorded) { this.selectVerificationFeature(featureId); this.render(); }
          this.feedback(recorded ? "验收结论已记录。" : "已取消提交。");
        }
        return;
      }
      else if (name === "analyze" && id) await this.api.analyzeSuggestion(projectId, id);
      else if ((name === "accept" || name === "reject") && p && id) {
        const card = Array.from(this.root?.querySelectorAll<HTMLElement>("[data-hub-suggestion]") ?? []).find(c => c.dataset.hubSuggestion === id);
        const reason = card?.querySelector<HTMLTextAreaElement>("textarea")?.value.trim() ?? "";
        if (reason.length < 8) { this.feedback("请填写至少 8 字审核依据，并检查证据引用。"); return; }
        const implementation = card?.querySelector<HTMLSelectElement>("select")?.value as AxisStatus;
        await this.api.reviewSuggestion({ projectId, expectedRevision: p.revision, suggestionId: id, decision: name === "accept" ? "accept" : "reject", implementation, reason });
      } else if (name === "compare" && p) {
        const fromVersion = Number(this.root?.querySelector<HTMLSelectElement>("[data-hub-compare-from]")?.value);
        const toVersion = Number(this.root?.querySelector<HTMLSelectElement>("[data-hub-compare-to]")?.value);
        const result = await this.api.compareVersions({ projectId, fromVersion, toVersion });
        const output = this.root?.querySelector<HTMLElement>("[data-hub-comparison]"); if (output) output.textContent = `v${fromVersion} → v${toVersion}\n变化功能 ${result.changedFeatureIds.length} · 模块 ${result.changedModuleIds.length} · 候选工作 ${result.changedWorkIds.length}\n${result.featureChanges.map(f => `${f.title}：${f.before ? label(f.before) : "无"} → ${f.after ? label(f.after) : "无"}；验证 ${f.beforeVerification ? label(f.beforeVerification) : "无"} → ${f.afterVerification ? label(f.afterVerification) : "无"}`).join("\n") || "实现和验证状态无变化。"}`;
        this.feedback("版本对比已生成。"); return;
      }
      await this.load(); this.feedback("已刷新。正式状态以当前基线和审计记录为准。");
    } catch (error) { if (this.root === actionRoot && actionRoot?.isConnected) { const message = (error instanceof Error ? error.message : "操作失败，原有状态已保留。").replace(/^Error invoking remote method '[^']+': (?:Error: )?/, ""); if (this.importOpen) { this.importLoading = false; this.render(); } else await this.load(); this.feedback(message); } }
    finally {
      this.busy = false; this.renderManagement(); this.syncBusyControls(); if (this.importOpen) this.render();
      if (this.root === actionRoot && actionRoot?.isConnected) {
        const feedback = actionRoot?.querySelector<HTMLElement>("[data-hub-feedback]");
        if (feedback?.textContent === "正在处理…") feedback.textContent = "";
      }
    }
  }
  private enterProject(projectId: string): void {
    this.portfolioScrollTop = this.root?.closest<HTMLElement>(".settings-card")?.scrollTop ?? this.portfolioScrollTop;
    const preservePreview = projectId === this.selected && this.previewCandidate;
    this.screen = "project"; this.selected = projectId; this.previewCandidate = preservePreview;
    this.state = null; this.data = null; this.tab = "overview"; this.loadingSelected = true;
    this.renderManagement();
    this.render(); const scroller = this.root?.closest<HTMLElement>(".settings-card"); if (scroller) scroller.scrollTop = 0;
    void this.load();
  }
  private onKeyDown = (event: Event): void => {
    const keyboard = event as KeyboardEvent;
    if (keyboard.key !== "Enter" && keyboard.key !== " ") return;
    const card = (event.target as HTMLElement).closest<HTMLElement>("article[data-hub-open-project][tabindex]");
    if (!card || event.target !== card) return;
    keyboard.preventDefault(); this.enterProject(card.dataset.hubOpenProject ?? "");
  };
  private onClick = (event: Event): void => {
    const openReview = (event.target as HTMLElement).closest<HTMLElement>("[data-hub-open-review-project]");
    if (openReview) { this.portfolioScrollTop = this.root?.closest<HTMLElement>(".settings-card")?.scrollTop ?? this.portfolioScrollTop; this.screen = "project"; this.selected = openReview.dataset.hubOpenReviewProject ?? ""; this.previewCandidate = false; this.state = null; this.data = null; this.tab = "work"; this.loadingSelected = true; this.renderManagement(); this.render(); const scroller = this.root?.closest<HTMLElement>(".settings-card"); if (scroller) scroller.scrollTop = 0; void this.load(); return; }
    const openProject = (event.target as HTMLElement).closest<HTMLElement>("[data-hub-open-project]");
    if (openProject && (!openProject.matches("article[tabindex]") || !(event.target as HTMLElement).closest("details"))) { this.enterProject(openProject.dataset.hubOpenProject ?? ""); return; }
    const action = (event.target as HTMLElement).closest<HTMLElement>("[data-hub-action]");
    if (action) { void this.action(action.dataset.hubAction!, action.dataset.hubId); return; }
    const jump = (event.target as HTMLElement).closest<HTMLElement>("[data-hub-jump]");
    if (jump && this.screen === "project") {
      const destination = jump.dataset.hubJump;
      if (destination === "features") { this.kind = jump.dataset.hubKind === "engineering-support" ? "engineering-support" : "product"; this.status = "all"; this.tab = "features"; }
      else if (destination === "structure") this.tab = "structure";
      else if (destination === "work") this.tab = "work";
      else return;
      const focus = jump.dataset.hubFocus;
      const root = this.root, selected = this.selected, targetTab = this.tab, generation = this.generation;
      this.render();
      requestAnimationFrame(() => {
        if (this.root !== root || generation !== this.generation || this.selected !== selected || this.tab !== targetTab || this.screen !== "project") return;
        const section = focus ? root?.querySelector<HTMLElement>(`[data-hub-section="${focus}"]`) : root?.querySelector<HTMLElement>("[data-hub-body]");
        if (!section) return;
        if (section instanceof HTMLDetailsElement) section.open = true;
        if (focus) section.scrollIntoView({ block: "start" });
        const target = section instanceof HTMLDetailsElement ? section.querySelector<HTMLElement>(":scope > summary")
          : destination === "features" ? section.querySelector<HTMLElement>("[data-hub-filter=kind]")
          : section.querySelector<HTMLElement>("h3, h4");
        if (!target) return;
        if (target.tabIndex < 0 && !target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
        target.focus({ preventScroll: true });
      });
      const scroller = this.root?.closest<HTMLElement>(".settings-card"); if (scroller && !focus) scroller.scrollTop = 0;
      return;
    }
    const tab = (event.target as HTMLElement).closest<HTMLElement>("[data-hub-tab]")?.dataset.hubTab;
    if (tab && Object.hasOwn(tabs, tab) && this.screen === "project") { this.tab = tab as HubTab; if (this.tab === "acceptance") this.showAcceptance(); this.feedback(""); this.render(); const scroller = this.root?.closest<HTMLElement>(".settings-card"); if (scroller) scroller.scrollTop = 0; }
  };
  private onInput = (event: Event): void => {
    const target = event.target as HTMLElement | null;
    const field = target?.dataset.hubVerification;
    if (!field || !(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement)) return;
    const draft = { ...this.verificationDraft };
    if (field === "result") draft.result = target.value === "fail" || target.value === "pass" ? target.value : "";
    else if (field === "gate") draft.gate = target.value;
    else if (field === "reason") draft.reason = target.value;
    else if (field === "validUntil") draft.validUntil = target.value;
    this.verificationDraft = draft;
  };
  private onChange = (event: Event): void => {
    if (this.busy) return;
    const select = event.target as HTMLSelectElement;
    if (select.hasAttribute("data-hub-acceptance-feature")) {
      this.selectVerificationFeature(select.value || null);
      const form = this.root?.querySelector<HTMLElement>("[data-hub-acceptance-form]");
      const feature = this.state?.data?.features.find(item => item.id === this.verificationFeatureId);
      if (form) form.innerHTML = feature ? this.renderVerificationForm(feature.id) : "";
      this.feedback("");
      return;
    }
    if (select.hasAttribute("data-hub-project")) { this.selected = select.value; this.previewCandidate = false; this.state = null; this.data = null; this.loadingSelected = true; this.render(); void this.load(); return; }
    if (select.hasAttribute("data-hub-baseline-view")) { this.previewCandidate = select.value === "candidate"; this.adapt(); this.renderManagement(); this.render(); return; }
    if (select.hasAttribute("data-hub-automatic")) { void this.api.setAutomatic(this.selected, (select as unknown as HTMLInputElement).checked).then(() => this.load()).catch(() => this.feedback("自动检测设置保存失败。")); return; }
    if (select.dataset.hubFilter === "kind") this.kind = select.value;
    else if (select.dataset.hubFilter === "status") this.status = select.value;
    else return;
    // Keep the filter controls and keyboard focus stable.
    const list = this.root?.querySelector<HTMLElement>("[data-hub-feature-list]");
    if (list) list.innerHTML = this.featureRows();
    const progress = this.root?.querySelector<HTMLElement>("[data-hub-feature-progress]");
    if (progress) progress.innerHTML = this.featureProgress();
  };
  private render(refreshPortfolio = true): void {
    if (!this.root) return;
    this.root.dataset.hubScreen = this.screen;
    this.onScreenChange?.(this.screen);
    const brand = this.root.querySelector<HTMLElement>("[data-hub-brand-mark]"); if (brand) brand.hidden = this.screen !== "portfolio";
    const heroArt = this.root.querySelector<HTMLElement>("[data-hub-hero-art]"); if (heroArt) heroArt.hidden = this.screen !== "portfolio" || this.importOpen;
    const currentProject = this.projects.find(project => project.projectId === this.selected);
    const avatar = this.root.querySelector<HTMLImageElement>("[data-hub-avatar]"); if (avatar) avatar.hidden = this.screen !== "project" || !currentProject || !isCanonicalProjectName(currentProject.name);
    const projectMark = this.root.querySelector<HTMLElement>("[data-hub-project-mark]"); if (projectMark) projectMark.hidden = this.screen !== "project" || !currentProject || isCanonicalProjectName(currentProject.name);
    const tabs = this.root.querySelector<HTMLElement>(".project-hub__tabs"); if (tabs) tabs.hidden = this.screen !== "project";
    const history = this.root.querySelector<HTMLButtonElement>(".project-hub__history-action"); if (history) { history.hidden = this.screen !== "project" || this.importOpen; history.setAttribute("aria-pressed", String(this.tab === "history")); }
    const actionRow = this.root.querySelector<HTMLElement>("[data-hub-header-actions]"); if (actionRow) actionRow.hidden = this.importOpen;
    const management = this.root.querySelector<HTMLDetailsElement>(".project-hub__management-wrap"); if (management) { management.hidden = this.screen !== "project" || this.importOpen; if (management.hidden) management.open = false; }
    this.root.querySelectorAll<HTMLElement>("[data-hub-tab]").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.hubTab === this.tab)));
    this.updateProjectContext();
    const body = this.root.querySelector<HTMLElement>("[data-hub-body]"); if (!body) return;
    body.dataset.hubStateProject = this.state?.project.projectId ?? "";
    if (this.screen === "portfolio" && !this.importOpen) {
      const overview = body.querySelector<HTMLElement>("[data-hub-global-overview]");
      if (!overview) body.innerHTML = portfolioRegion(this.portfolioMarkup);
      else if (this.portfolioMarkup !== null && overview.getAttribute("aria-busy") === "true") {
        overview.innerHTML = this.portfolioMarkup;
        overview.setAttribute("aria-busy", "false");
      }
      if (!overview) {
        const scroller = this.root.closest<HTMLElement>(".settings-card");
        if (scroller) scroller.scrollTop = this.portfolioScrollTop;
      }
      this.syncBusyControls();
      if (refreshPortfolio) void this.loadGlobalOverview();
      return;
    }
    if (this.screen === "project" && this.loadingSelected) { body.innerHTML = `<article class="project-hub__loading-card" role="status">正在读取所选工程…</article>`; return; }
    if (this.screen === "project" && !this.data && (this.tab === "structure" || this.tab === "features")) {
      body.innerHTML = `<article class="project-hub__card"><strong>${this.tab === "structure" ? "工程结构" : "功能进度"} · 分析数据待补充</strong><p>请补充 Graphify 分析后，从工程管理中重新读取分析数据。</p></article>`; return;
    }
    const scope = `${this.screen}:${this.selected}:${this.tab}`, preserve = scope === this.renderedScope;
    const drafts = preserve ? Array.from(body.querySelectorAll<HTMLElement>("[data-hub-suggestion]")).map(card => ({ id: card.dataset.hubSuggestion, reason: card.querySelector<HTMLTextAreaElement>("textarea")?.value, status: card.querySelector<HTMLSelectElement>("select")?.value })) : [];
    const openKeys = preserve ? Array.from(body.querySelectorAll<HTMLDetailsElement>("details[open]")).map(d => d.dataset.hubDetail ?? d.dataset.hubEvidence ?? d.dataset.hubModule ?? d.dataset.hubFeature ?? (d.hasAttribute("data-hub-baseline-review") ? "baseline-review" : d.id)) : [];
    const focused = document.activeElement as HTMLTextAreaElement | HTMLSelectElement | null;
    const importerFocused = this.importOpen ? (document.activeElement as HTMLElement | null)?.closest<HTMLElement>("[data-hub-action][data-hub-id]") : null;
    const importerFocusKey = importerFocused ? [importerFocused.dataset.hubAction, importerFocused.dataset.hubId] as const : null;
    const sourceScroll = this.importOpen ? body.querySelector<HTMLElement>("[data-hub-import-source-list]")?.scrollTop : undefined;
    const candidateScroll = this.importOpen ? body.querySelector<HTMLElement>("[data-hub-import-candidate-list]")?.scrollTop : undefined;
    const focusedCard = focused?.closest<HTMLElement>("[data-hub-suggestion]")?.dataset.hubSuggestion;
    const acceptanceFocus = focused?.dataset.hubVerification ? `[data-hub-verification="${focused.dataset.hubVerification}"]`
      : focused?.hasAttribute("data-hub-acceptance-feature") ? "[data-hub-acceptance-feature]" : "";
    const selection = focused?.tagName === "TEXTAREA" ? [(focused as HTMLTextAreaElement).selectionStart, (focused as HTMLTextAreaElement).selectionEnd] : null;
    const scroller = this.root.closest<HTMLElement>(".settings-card"), scrollTop = scroller?.scrollTop;
    body.innerHTML = this.importOpen ? this.renderImporter() : this.tab === "overview" ? this.renderProjectOverview() : this.tab === "structure" ? this.renderStructure() : this.tab === "features" ? this.renderFeatures() : this.tab === "acceptance" ? this.renderAcceptance() : this.tab === "work" ? this.renderWork() : this.renderHistory();
    if (this.importOpen) {
      const sourceList = body.querySelector<HTMLElement>("[data-hub-import-source-list]"), candidateList = body.querySelector<HTMLElement>("[data-hub-import-candidate-list]");
      if (sourceList && sourceScroll !== undefined) sourceList.scrollTop = sourceScroll;
      if (candidateList && candidateScroll !== undefined) candidateList.scrollTop = candidateScroll;
      if (importerFocusKey) Array.from(body.querySelectorAll<HTMLElement>("[data-hub-action][data-hub-id]")).find((item) => item.dataset.hubAction === importerFocusKey[0] && item.dataset.hubId === importerFocusKey[1])?.focus({ preventScroll: true });
    }
    this.syncBusyControls();
    this.renderedScope = scope;
    if (preserve && acceptanceFocus) {
      const target = body.querySelector<HTMLElement>(acceptanceFocus);
      target?.focus({ preventScroll: true });
      if (target instanceof HTMLTextAreaElement && selection) target.setSelectionRange(selection[0], selection[1]);
    }
    for (const draft of drafts) {
      const card = Array.from(body.querySelectorAll<HTMLElement>("[data-hub-suggestion]")).find(c => c.dataset.hubSuggestion === draft.id);
      const reason = card?.querySelector<HTMLTextAreaElement>("textarea"), status = card?.querySelector<HTMLSelectElement>("select");
      if (reason && draft.reason !== undefined) reason.value = draft.reason;
      if (status && draft.status !== undefined) status.value = draft.status;
      if (focusedCard === draft.id) { const target = focused?.tagName === "TEXTAREA" ? reason : status; target?.focus({ preventScroll: true }); if (reason && selection && target === reason) reason.setSelectionRange(selection[0], selection[1]); }
    }
    if (preserve) { body.querySelectorAll<HTMLDetailsElement>("details").forEach(d => { const key = d.dataset.hubDetail ?? d.dataset.hubEvidence ?? d.dataset.hubModule ?? d.dataset.hubFeature ?? (d.hasAttribute("data-hub-baseline-review") ? "baseline-review" : d.id); if (key && openKeys.includes(key)) d.open = true; }); if (scroller && scrollTop !== undefined) scroller.scrollTop = scrollTop; }
  }
  private renderProjectOverview(): string {
    const d = this.data, project = this.state?.project;
    const category = project ? esc(projectTypeLabel(project)) : "本地工程";
    const analyze = project?.location === "available" ? `<button type="button" data-hub-action="analysis">分析项目</button>` : "";
    if (!d) return `<section class="project-hub__detail project-hub__overview"><p>${category} · 尚无可用的分析数据</p><div class="project-hub__actions">${analyze}</div></section>`;
    const features = d.features.filter(feature => feature.kind === "product");
    const engineering = d.features.filter(feature => feature.kind === "engineering-support");
    const primary = features.length ? features : engineering;
    const scope = features.length ? "产品" : "工程";
    const implemented = primary.filter(feature => feature.implementation === "IMPLEMENTED").length;
    const current = primary.filter(feature => feature.verification === "current-bound").length;
    const assessed = features.filter(feature => feature.implementation !== "UNKNOWN").length;
    const engineeringImplemented = engineering.filter(feature => feature.implementation === "IMPLEMENTED").length;
    const engineeringCurrent = engineering.filter(feature => feature.verification === "current-bound").length;
    const risks = this.riskItems().length;
    const summaryButton = (jump: string, title: string, value: string, detail: string, kind?: string, focus?: string) => `<button type="button" class="project-hub__summary-jump" data-hub-jump="${jump}"${kind ? ` data-hub-kind="${kind}"` : ""}${focus ? ` data-hub-focus="${focus}"` : ""}><span>${title}</span><strong>${value}</strong><small>${detail}</small></button>`;
    return `<section class="project-hub__detail project-hub__overview">
      <div class="project-hub__overview-summary-card">
        <div class="project-hub__overview-summary-head"><strong>产品与工程支持进度</strong><small>${category}</small></div>
        <p class="project-hub__candidate-note">${project?.analysisStatus === "unavailable" ? "当前基线来自本地内容分析。" : ""}${project?.activeVersion ? "在「验收」页签选择要验收的项目能力。" : "在「验收」页签审核并启用候选基线。"}</p>
        <div class="project-hub__overview-axes">
          <section class="project-hub__axis"><h4><span>${svgIcon("code")}${scope}实现</span><small>${implemented} / ${primary.length} 已实现</small></h4>${this.compactStatusBar(primary.map(feature => feature.implementation))}<p>${this.implementationSummary(primary)}</p></section>
          <section class="project-hub__axis"><h4><span>${svgIcon("check")}${scope}验证</span><small>当前有效 ${current} / ${primary.length}</small></h4>${this.compactVerificationBar(primary)}<p>${this.verificationSummary(primary, false)}</p></section>
        </div>
      </div>
      <div class="project-hub__overview-jumps" aria-label="工程详情摘要">
        ${summaryButton("features", "产品能力", `${features.length} 项`, `已评估 ${assessed} 项 · 点击查看实现与验证明细`, "product")}
        ${summaryButton("features", "工程支持", `${engineering.length} 项`, `实现 ${engineeringImplemented} 项 · 当前有效验证 ${engineeringCurrent} 项`, "engineering-support")}
        ${summaryButton("structure", "模块结构", `${d.overview.moduleCount} 个模块`, "查看完整模块树与源码分析覆盖")}
        ${summaryButton("work", "剩余工作", `${d.work.length} 项`, "查看候选工作清单", undefined, "work")}
        ${summaryButton("work", "风险与待核查", `${risks} 项`, "查看风险明细", undefined, "risks")}
      </div>
    </section>`;
  }
  private async loadGlobalOverview(): Promise<void> {
    const generation = ++this.overviewGeneration;
    const projectsSnapshot = this.projects.slice();
    const results = await Promise.all(projectsSnapshot.map(async registered => {
      const state = await this.api.getState(registered.projectId).catch(() => null);
      const project = state?.project ?? registered;
      return { project, state, ...this.renderPortfolioCard(project, state) };
    }));
    if (!this.root || generation !== this.overviewGeneration || this.screen !== "portfolio" || this.importOpen) return;
    const host = this.root.querySelector<HTMLElement>("[data-hub-global-overview]");
    if (!host) return;
    const unreadable = results.filter(item => !item.state).length;
    const pendingBaseline = results.filter(item => item.project.candidatePending).length;
    const pendingSuggestions = results.reduce((count, item) => count + item.pending, 0);
    const pendingCount = pendingBaseline + pendingSuggestions;
    const now = Date.now();
    const sevenDaysAgo = now - 7 * 24 * 60 * 60 * 1000;
    const recentActivityCount = results.filter(({ project }) => { const time = Date.parse(project.updatedAt); return time <= now && time >= sevenDaysAgo; }).length;
    const activity = results.flatMap(({ project, state }) => state?.audit.slice(-4).map(entry => ({ name: project.name, ...entry })) ?? []).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 4);
    const pendingRows = results.filter(({ project, state, pending }) => project.candidatePending || !state || pending).map(({ project, state, pending }) => {
      const detail = [project.candidatePending ? "候选基线待审" : "", pending ? `${pending} 项建议待审` : "", !state ? "状态读取失败；建议数未知" : ""].filter(Boolean).join(" · ");
      return `<div class="project-hub__pending-row"><span><strong>${esc(displayProjectName(project.name))}</strong><small>${esc(detail)}</small></span><button type="button" data-hub-open-review-project="${esc(project.projectId)}">${state ? "去审核" : "重试打开"}</button></div>`;
    }).join("");
    const pendingValue = unreadable ? (pendingCount ? `至少 ${pendingCount}` : "待确认") : String(pendingCount);
    const pendingLabel = unreadable ? `${pendingBaseline} 项候选基线已知 · 建议数未知；${unreadable} 个工程详情未读取` : `基线 ${pendingBaseline} · 建议 ${pendingSuggestions}`;
    const activityList = activity.map(item => `<p><strong>${esc(displayProjectName(item.name))}</strong> · ${esc(label(item.action))} · ${esc(dateLabel(item.at))}</p>`).join("");
    const markup = `<div class="project-hub__global-metrics">
        ${this.metric("项目总数", String(results.length), "已接入的项目", "folder")}
        ${this.metric("正在推进", String(results.filter(item => item.status === "progress").length), "评估或验收中", "play")}
        ${this.metric("已完成", String(results.filter(item => item.status === "complete").length), "实现与验证齐备", "checkCircle")}
        ${this.metric("近 7 日更新", String(recentActivityCount), "有更新的项目", "refresh")}
      </div>
      <div class="project-hub__portfolio-layout">
        <div class="project-hub__project-grid">${results.map(item => item.card).join("") || "<p>添加一个工程以开始管理。</p>"}</div>
        <aside class="project-hub__activity-grid">
          <section><h4>${svgIcon("shield")}待处理事项</h4><p class="project-hub__pending-summary"><strong>${esc(pendingValue)}</strong><span>${esc(pendingLabel)}</span></p>${pendingRows || "<p>暂无待审核事项。</p>"}</section>
          <section><h4>${svgIcon("activity")}最近活动</h4>${activityList || "<p>暂无审计活动。</p>"}${unreadable ? `<p class="project-hub__partial-state">${unreadable} 个工程的最近活动暂不可读取。</p>` : ""}</section>
        </aside>
      </div>`;
    if (markup !== this.portfolioMarkup || !host.querySelector(".project-hub__global-metrics")) {
      const scroller = this.root.closest<HTMLElement>(".settings-card");
      const scrollTop = scroller?.scrollTop ?? 0;
      const focused = (document.activeElement as HTMLElement | null)?.dataset.hubOpenProject;
      this.portfolioMarkup = markup;
      host.innerHTML = markup;
      if (focused) Array.from(host.querySelectorAll<HTMLElement>("[data-hub-open-project]")).find(card => card.dataset.hubOpenProject === focused)?.focus({ preventScroll: true });
      if (scroller) scroller.scrollTop = scrollTop;
    }
    host.setAttribute("aria-busy", "false");
  }
  private renderPortfolioCard(project: HubProject, state: HubProjectState | null): { card: string; pending: number; status: PortfolioStatus } {
    const features = state?.data?.features ?? [];
    const productFeatures = features.filter(feature => feature.kind === "product");
    const scope = productFeatures.length ? productFeatures : features;
    const implemented = scope.filter(feature => feature.implementation === "IMPLEMENTED");
    const verified = scope.filter(feature => feature.verification === "current-bound").length;
    const available = Boolean(state) && project.location === "available";
    const complete = project.activeVersion && scope.every(feature => feature.implementation === "IMPLEMENTED" && feature.verification === "current-bound");
    const status: PortfolioStatus = !available ? "unavailable" : !scope.length ? "unassessed" : complete ? "complete" : "progress";
    const pending = state?.suggestions.filter(item => item.status === "pending").length ?? 0;
    const baseline = project.activeVersion ? `正式基线 v${project.activeVersion}` : project.candidatePending ? `待建立基线 · 候选 v${project.candidateVersion} 待审核` : "待建立基线";
    const noScope = state ? "暂无评估范围" : "暂不可读取";
    const risk = !available || project.graphStatus !== "available" || features.some(feature => feature.implementation === "DEFECT") || state?.suggestions.some(item => item.needsCheck && item.status === "pending");
    const tone = !state ? "--unavailable" : !scope.length ? "--empty" : risk ? "--risk" : "";
    const card = `<article role="button" tabindex="0" aria-label="${esc(displayProjectName(project.name))} · 打开工程概况" data-hub-open-project="${esc(project.projectId)}" class="project-hub__project-card${tone ? ` project-hub__project-card${tone}` : ""}">
      <header class="project-hub__project-card-head">
        ${projectAvatar(project.name)}
        <div class="project-hub__project-heading"><strong>${esc(displayProjectName(project.name))}</strong><small class="project-hub__kind">${projectTypeLabel(project)}</small></div>
        <div class="project-hub__card-trailing"><span class="project-hub__project-status" data-hub-project-status="${status}">${portfolioStatusLabels[status]}</span><span class="project-hub__card-open-hint" aria-hidden="true">${svgIcon("chevron")}</span></div>
      </header>
      <div class="project-hub__card-baseline"><span>基线状态</span><span class="project-hub__status-chip${project.activeVersion ? " project-hub__status-chip--formal" : " project-hub__status-chip--candidate"}">${esc(baseline)}</span></div>
      ${scope.length ? `<div class="project-hub__mini-progress">
        <div><span>${svgIcon("code")}实现</span>${this.compactStatusBar(scope.map(feature => feature.implementation))}<small>${implemented.length} / ${scope.length}</small></div>
        <div><span>${svgIcon("shield")}验证</span>${this.compactVerificationBar(scope)}<small>${verified} / ${scope.length}</small></div>
        ${this.portfolioOverallProgress(scope, project, state)}
      </div>` : `<div class="project-hub__mini-progress"><div><span>${svgIcon("code")}实现</span><span class="project-hub__empty-track" aria-hidden="true"></span><small>—</small></div><div><span>${svgIcon("shield")}验证</span><span class="project-hub__empty-track" aria-hidden="true"></span><small>—</small></div>${this.portfolioOverallProgress(scope, project, state, noScope)}</div>`}
      <small class="project-hub__card-updated">${svgIcon("refresh")}最近更新 ${esc(dateLabel(project.updatedAt))}${pending ? ` · ${pending} 项状态建议待审` : ""}</small>
    </article>`;
    return { card, pending, status };
  }
  private portfolioOverallProgress(scope: ReadonlyArray<Pick<ProjectIntelligenceFeature, "implementation" | "verification">>, project: HubProject, state: HubProjectState | null, unknownReason = ""): string {
    const current = Boolean(state && project.location === "available" && project.activeVersion && scope.length);
    if (!current) {
      const reason = !state ? "工程状态不可读取" : project.location !== "available" ? "工程目录不可用" : !project.activeVersion ? "尚无正式基线" : !scope.length ? unknownReason || "暂无评估范围" : "整体范围未知";
      return `<div class="project-hub__overall-progress" title="整体进度不可计算：${esc(reason)}"><span>${svgIcon("layers")}进度</span><span class="project-hub__empty-track" aria-hidden="true"></span><small class="project-hub__overall-unknown" aria-label="整体进度未知：${esc(reason)}">—</small></div>`;
    }
    const completed = scope.filter(feature => feature.implementation === "IMPLEMENTED" && feature.verification === "current-bound").length;
    const percent = Math.floor(completed * 100 / scope.length);
    return `<div class="project-hub__overall-progress" title="正式基线范围：${scope.length} 项能力；同时已实现且当前验证：${completed} 项"><span>${svgIcon("layers")}进度</span><span class="project-hub__status-bar project-hub__status-bar--coverage" role="img" aria-label="整体进度 ${completed} / ${scope.length} 项能力，${percent}%"><i style="width:${percent}%"></i></span><small class="project-hub__overall-percent">${percent}%</small></div>`;
  }
  private implementationSummary(features: ReadonlyArray<Pick<ProjectIntelligenceFeature, "implementation">>): string {
    if (!features.length) return "暂无评估范围";
    const counts = { IMPLEMENTED: 0, PARTIAL: 0, DEFECT: 0, NOT_FOUND: 0, UNKNOWN: 0 };
    for (const feature of features) counts[feature.implementation]++;
    return ([
      this.countPart(counts.IMPLEMENTED, "项已实现", "green"),
      this.countPart(counts.PARTIAL, "项部分实现", "orange"),
      this.countPart(counts.DEFECT, "项存在缺陷", "orange"),
      this.countPart(counts.NOT_FOUND, "项未发现", "blue"),
      this.countPart(counts.UNKNOWN, "项待核实", "muted"),
    ].filter(Boolean).join(" · ")) || "尚无实现状态";
  }
  private countPart(count: number, caption: string, tone: "green" | "orange" | "blue" | "muted"): string { const semanticTone = tone === "muted" ? "project-hub__count-text--muted" : `icon-badge--${tone}`; return count ? `<span class="project-hub__count-text ${semanticTone}">${count}${caption}</span>` : ""; }
  private verificationSummary(features: ReadonlyArray<Pick<ProjectIntelligenceFeature, "verification">>, includeCurrent = true): string {
    if (!features.length) return "暂无评估范围";
    const count = (status: string) => features.filter(feature => feature.verification === status).length;
    const current = count("current-bound"), pending = count("pending") + count("unknown"), historical = count("historical"), stale = count("stale");
    const parts = [includeCurrent ? `<span class="project-hub__count-text${current ? " icon-badge--green" : " project-hub__count-text--muted"}">当前有效 ${current} / ${features.length}</span>` : "", this.countPart(pending, "项待验证", "orange"), this.countPart(historical, "项仅有历史记录", "blue"), this.countPart(stale, "项证据已过期", "orange")];
    return parts.filter(Boolean).join(" · ") || "暂无待处理验证";
  }
  private compactStatusBar(statuses: string[]): string {
    const counts = [
      { values: ["IMPLEMENTED", "current-bound"], tone: "good" },
      { values: ["PARTIAL", "historical"], tone: "partial" },
      { values: ["DEFECT", "stale"], tone: "risk" },
      { values: ["NOT_FOUND"], tone: "plain" },
      { values: ["UNKNOWN", "pending", "unknown"], tone: "muted" },
    ].map(group => ({ ...group, count: statuses.filter(status => group.values.includes(status)).length })).filter(group => group.count > 0);
    return `<div class="project-hub__status-bar" aria-hidden="true">${counts.map(group => `<span class="project-hub__status-bar-segment project-hub__status-bar-segment--${group.tone}" style="flex:${group.count}"></span>`).join("") || `<span class="project-hub__status-bar-empty"></span>`}</div>`;
  }
  private compactVerificationBar(features: ReadonlyArray<Pick<ProjectIntelligenceFeature, "verification">>): string {
    const current = features.filter(feature => feature.verification === "current-bound").length;
    const width = features.length ? current / features.length * 100 : 0;
    return `<div class="project-hub__status-bar project-hub__status-bar--coverage" role="img" aria-label="当前有效验证 ${current} / ${features.length}">${current ? `<span class="project-hub__status-bar-segment project-hub__status-bar-segment--good" style="width:${width}%"></span>` : ""}</div>`;
  }
  private metric(title: string, value: string, detail: string, icon: "folder" | "play" | "checkCircle" | "refresh"): string { return `<article class="project-hub__metric"><span class="project-hub__metric-label">${svgIcon(icon)}${esc(title)}</span><strong>${esc(value)}</strong><small>${esc(detail)}</small></article>`; }
  private moduleNames(ids: string[]): string { return ids.map((id) => esc(this.data!.modules.find((m) => m.id === id)?.path ?? id)).join("、") || "无"; }
  private featureNames(ids: string[]): string { return ids.map((id) => esc(this.data!.features.find((f) => f.id === id)?.title ?? id)).join("、") || "无"; }
  private evidence(featureId: string, sources = this.data?.evidence): string {
    const item = sources?.find((e) => e.featureId === featureId);
    return `<details class="project-hub__evidence" data-hub-evidence="${esc(featureId)}"><summary>查看证据 · ${item?.refs.length ?? 0} 条引用 / ${item?.claims.length ?? 0} 条验证声明</summary>${item?.refs.map((ref) => `<div><code>${esc(ref.ref)}</code><small>${label(ref.kind)} · ${label(ref.freshness)}${ref.sha256 ? ` · SHA256 ${esc(ref.sha256)}` : " · 未绑定 hash"}</small></div>`).join("") || "<p>未记录来源引用</p>"}${item?.claims.map((claim) => `<div><strong>${esc(claim.gate)} · ${claim.result === "pass" ? "通过" : "未通过"}</strong><small>${label(claim.actor)} · ${esc(claim.checkedAt)} · 有效期 ${esc(claim.validUntil ?? "未指定")}</small><p>${esc(claim.reason)}</p>${claim.evidenceRefs.map(ref => `<code>${esc(ref)}</code>`).join("")}</div>`).join("") || "<p>暂无验收记录。</p>"}</details>`;
  }
  private renderAcceptance(): string {
    const project = this.state?.project, snapshot = this.state?.data;
    const header = `<header class="project-hub__detail-head"><div><h3>验收</h3>${project?.activeVersion ? `<p>正式基线 v${project.activeVersion}</p>` : ""}</div></header>`;
    if (project?.location !== "available") return `<section class="project-hub__detail">${header}<p>恢复工程目录访问后，可以记录验收。</p></section>`;
    if (!project.activeVersion || !snapshot) {
      const action = project.candidatePending
        ? `<p>审核候选基线 v${project.candidateVersion} 后即可选择验收项。</p><button type="button" data-hub-action="activate">确认范围并启用正式基线…</button>`
        : `<p>先分析工程，生成验收范围。</p><button type="button" data-hub-action="analysis">分析项目</button>`;
      return `<section class="project-hub__detail">${header}${action}</section>`;
    }
    const boundModules = new Set(snapshot.modules.filter(module => module.files.some(file => /^[a-f0-9]{64}$/u.test(file.sha256) && !/^0+$/u.test(file.sha256))).map(module => module.id));
    const scopeMatches = this.verificationScope === this.currentVerificationScope();
    const eligible = snapshot.features.filter(feature => feature.moduleIds.some(id => boundModules.has(id)));
    const selected = scopeMatches ? eligible.find(feature => feature.id === this.verificationFeatureId) : undefined;
    if (!eligible.length) return `<section class="project-hub__detail">${header}<p>当前基线缺少可绑定的源码。重新分析工程后再审核基线。</p><button type="button" data-hub-action="analysis">分析项目</button></section>`;
    const group = (kind: ProjectIntelligenceFeature["kind"], title: string) => {
      const features = eligible.filter(feature => feature.kind === kind);
      return features.length ? `<optgroup label="${title}">${features.map(feature => {
        const ref = /^(?:Graphify )?community \d+$/i.test(feature.title) ? feature.sourceRefs[0]?.ref : null;
        return `<option value="${esc(feature.id)}"${feature.id === selected?.id ? " selected" : ""}>${esc(feature.title)}${ref ? ` · ${esc(ref)}` : ""} · ${label(feature.verification)}</option>`;
      }).join("")}</optgroup>` : "";
    };
    return `<section class="project-hub__detail" data-hub-acceptance>${header}
      <label>验收项<select data-hub-acceptance-feature><option value="">请选择验收项</option>${group("product", "产品能力")}${group("engineering-support", "工程支持")}</select></label>
      <div data-hub-acceptance-form>${selected ? this.renderVerificationForm(selected.id) : ""}</div>
    </section>`;
  }
  private renderVerificationForm(featureId: string): string {
    const draft = this.verificationDraft;
    return `<div class="project-hub__verification">
      <label>验收结论<select data-hub-verification="result"><option value="">请选择结论</option><option value="pass"${draft.result === "pass" ? " selected" : ""}>通过</option><option value="fail"${draft.result === "fail" ? " selected" : ""}>未通过</option></select></label>
      <label>验收标准<input data-hub-verification="gate" maxlength="240" value="${esc(draft.gate)}" placeholder="例如构建通过、界面操作正常" /></label>
      <label>验收说明<textarea data-hub-verification="reason" maxlength="600" rows="2" placeholder="至少 8 个字，写明实际核验了什么">${esc(draft.reason)}</textarea></label>
      <div class="project-hub__actions"><button type="button" data-hub-action="pick-verification-evidence">${draft.evidenceRefs.length ? "重新选择证据文件…" : "选择证据文件…"}</button></div>
      ${draft.evidenceRefs.length ? `<ul class="project-hub__overview-list" data-hub-selected-evidence>${draft.evidenceRefs.map(ref => `<li>${esc(ref)}</li>`).join("")}</ul>` : `<p class="project-hub__note">可选择工程内的测试报告、日志或截图。</p>`}
      <label>有效期（可选）<input type="date" data-hub-verification="validUntil" value="${esc(draft.validUntil)}" /></label>
      <div class="project-hub__actions"><button type="button" data-hub-action="submit-verification">提交验收结论…</button><button type="button" data-hub-action="cancel-verification">取消</button></div>
      ${this.evidence(featureId, this.state?.data?.evidence)}
    </div>`;
  }
  private renderVerificationControls(feature: ProjectIntelligenceFeature): string {
    if (!this.state?.project.activeVersion || this.previewCandidate || this.state.project.location !== "available") return "";
    const sourceBound = this.state.data?.modules.some(module => feature.moduleIds.includes(module.id) && module.files.some(file => /^[a-f0-9]{64}$/u.test(file.sha256) && !/^0+$/u.test(file.sha256)));
    return sourceBound ? `<div class="project-hub__actions"><button type="button" data-hub-action="record-verification" data-hub-id="${esc(feature.id)}">去验收…</button></div>` : "";
  }
  private renderModule(module: ProjectIntelligenceModule, children: string): string {
    return `<details class="project-hub__module" data-hub-module="${esc(module.id)}"><summary>${esc(module.path)} <small>${module.fileCount} 文件 · ${label(module.status)}</small></summary><p>${module.coverage.focused} focused / ${module.coverage.partial} partial / ${module.coverage.inventoryOnly} inventory-only · 最近检查 ${esc(module.lastCheckedAt)}</p><p>依赖：${this.moduleNames(module.dependencies)}</p><p>关联功能：${this.featureNames(module.featureIds)}</p>${module.featureIds.map((id) => this.evidence(id)).join("")}${children}</details>`;
  }
  private renderImporter(): string {
    const selectedSource = this.importSources.find((source) => source.sourceId === this.importSourceId);
    const selectedCandidate = this.importCandidates.find((candidate) => candidate.candidateId === this.importCandidateId);
    const sources = this.importSources.map((source) => `<button type="button" class="project-hub__import-source${source.sourceId === this.importSourceId ? " is-selected" : ""}" aria-pressed="${source.sourceId === this.importSourceId}" data-hub-action="select-import-source" data-hub-id="${esc(source.sourceId)}"><strong>${esc(source.name)}</strong><small>${esc(source.detail)}</small></button>`).join("");
    const candidates = this.importLoading ? `<p role="status">正在读取此 Agent 可发现的本地工程…</p>` : !this.importSourceId ? `<p>请选择一个 Agent 或元数据来源。</p>` : !this.importCandidates.length ? `<p>此来源没有可用的本地工程候选。仍可手动选择目录加入。</p>` : this.importCandidates.map((candidate) => `<button type="button" class="project-hub__import-candidate${candidate.candidateId === this.importCandidateId ? " is-selected" : ""}" aria-pressed="${candidate.candidateId === this.importCandidateId}" data-hub-action="select-import-candidate" data-hub-id="${esc(candidate.candidateId)}"><strong>${esc(displayProjectName(candidate.name))}</strong><small>${candidate.alreadyRegistered ? "已在 Hub 登记；确认后会打开现有记录" : "本地工程候选"}</small></button>`).join("");
    const preview = selectedCandidate ? `<section class="project-hub__import-preview"><strong>${esc(displayProjectName(selectedCandidate.name))}</strong><p>${selectedCandidate.alreadyRegistered ? "该目录已登记。继续会打开现有工程记录。" : "导入时分析本地内容并生成待审核基线。"}</p><button type="button" data-hub-action="add-import-candidate">加入 Project Hub…</button></section>` : "";
    return `<section class="project-hub__importer"><header><div><h3>按 Agent 导入工程</h3><p>读取本机项目元数据或配置的 Agent 工作目录；不会读取聊天记录或运行 Agent。</p></div><button type="button" data-hub-action="close-import" aria-label="关闭导入">关闭</button></header><div class="project-hub__import-layout"><nav aria-label="Agent 来源" data-hub-import-source-list>${this.importLoading && !this.importSources.length ? "正在读取来源…" : sources}</nav><div class="project-hub__import-candidates"><h4>${esc(selectedSource?.name ?? "候选工程")}</h4><div class="project-hub__import-candidate-list" data-hub-import-candidate-list>${candidates}</div>${preview}</div></div><footer><button type="button" data-hub-action="manual-add">手动选择目录…</button></footer></section>`;
  }
  private renderStructure(): string {
    const d = this.data;
    if (!d) return `<section class="project-hub__detail"><h3>${esc(displayProjectName(this.state?.project.name ?? "工程结构"))}</h3><p>分析项目后可查看模块和来源证据。</p></section>`;
    const modules = d.modules.slice().sort((a, b) => a.path.localeCompare(b.path));
    const productFeatures = d.features.filter(feature => feature.kind === "product");
    const moduleIds = new Set(modules.map(module => module.id));
    const assessed = productFeatures.filter(feature => feature.implementation !== "UNKNOWN").length;
    const linked = productFeatures.filter(feature => feature.moduleIds.some(moduleId => moduleIds.has(moduleId))).length;
    interface Node { name: string; module?: ProjectIntelligenceModule; children: Map<string, Node>; }
    const root: Node = { name: "", children: new Map() };
    for (const module of modules) {
      let node = root;
      for (const part of module.path.split("/")) {
        if (!node.children.has(part)) node.children.set(part, { name: part, children: new Map() });
        node = node.children.get(part)!;
      }
      node.module = module;
    }
    const draw = (node: Node): string => {
      const children = [...node.children.values()].sort((a, b) => a.name.localeCompare(b.name)).map(draw).join("");
      if (node.module) return this.renderModule(node.module, children);
      return node === root ? children : `<details class="project-hub__directory" open data-hub-detail="directory-${esc(node.name)}"><summary>${esc(node.name)} /</summary>${children}</details>`;
    };
    const sourceSummary = `${d.analysis.focused} / ${d.analysis.sourceFiles} 个源码文件纳入重点分析；${d.analysis.contentRead} 个已读取，${d.analysis.focusedPartial} 个部分读取，${d.analysis.inventoryOnly} 个仅有目录清单。`;
    return `<section class="project-hub__detail project-hub__structure" data-hub-section="structure">
      <header class="project-hub__detail-head"><div><h3>工程结构</h3><p>${modules.length} 个模块</p></div></header>
      <p class="project-hub__note">按源码目录组织模块与子模块；展开模块查看依赖、关联能力及来源证据。分析覆盖描述读取情况，不代表完成进度。</p>
      <div class="project-hub__structure-coverage"><span>产品能力已评估 <strong>${assessed} / ${productFeatures.length}</strong></span><span>已关联模块 <strong>${linked} / ${productFeatures.length}</strong></span></div>
      <div class="project-hub__tree">${draw(root)}</div>
      <div class="project-hub__analysis-stats">${esc(sourceSummary)} 模块路径审阅 ${d.analysis.modulesReviewed} / ${d.analysis.modules}。</div>
    </section>`;
  }
  private featureProgress(): string {
    const features = this.data!.features.filter(feature => feature.kind === this.kind);
    if (!features.length) return `<p class="project-hub__feature-progress">暂无评估功能</p>`;
    const count = (status: AxisStatus) => features.filter(feature => feature.implementation === status).length;
    const current = features.filter(feature => feature.verification === "current-bound").length;
    const segments: Array<[number, string, string]> = [[count("IMPLEMENTED"), "good", "已实现"], [count("PARTIAL"), "partial", "部分实现"], [count("DEFECT"), "risk", "存在缺陷"], [count("NOT_FOUND"), "plain", "未发现"], [count("UNKNOWN"), "muted", "未知"]];
    const summary = `${count("IMPLEMENTED")} 已实现 · ${count("PARTIAL")} 部分 · ${current} 项当前验证 / ${features.length} 项评估`;
    return `<p class="project-hub__feature-progress">${summary}</p><div class="project-hub__status-bar" role="img" aria-label="${esc(summary)}">${segments.filter(([n]) => n > 0).map(([n, tone, title]) => `<span class="project-hub__status-bar-segment project-hub__status-bar-segment--${tone}" style="flex:${n}" title="${title} ${n}"></span>`).join("")}</div>`;
  }
  private renderFeatures(): string {
    const options = (values: Array<[string, string]>, selected: string) => values.map(([value, text]) => `<option value="${value}"${value === selected ? " selected" : ""}>${text}</option>`).join("");
    return `<div data-hub-feature-progress>${this.featureProgress()}</div><div class="project-hub__filters"><label>\u80fd\u529b\u5206\u7c7b<select data-hub-filter="kind">${options([["product", `\u4ea7\u54c1\u80fd\u529b\uff08${this.data!.overview.featureCounts.product}\uff09`], ["engineering-support", `\u5de5\u7a0b\u652f\u6301\uff08${this.data!.overview.featureCounts.engineeringSupport}\uff09`]], this.kind)}</select></label><label>\u72b6\u6001\u7b5b\u9009<select data-hub-filter="status">${options([["all", "\u5168\u90e8"], ["implemented", "\u5df2\u5b9e\u73b0"], ["partial", "\u90e8\u5206\u5b9e\u73b0"], ["pendingverification", "\u5f85\u9a8c\u8bc1"], ["notfound", "\u672a\u53d1\u73b0\u5b9e\u73b0"], ["defect", "\u5b58\u5728\u7f3a\u9677"], ["unknown", "\u672a\u77e5"]], this.status)}</select></label></div><div class="project-hub__list" data-hub-feature-list>${this.featureRows()}</div>`;
  }
  private featureRows(): string {
    const matches = (feature: ProjectIntelligenceFeature): boolean => this.status === "all" || (this.status === "pendingverification" ? feature.verification !== "current-bound" : feature.implementation.toLowerCase().replace("_", "") === this.status);
    const items = this.data!.features.filter((feature) => feature.kind === this.kind && matches(feature));
    return `<p class="project-hub__note">${this.kind === "product" ? "产品能力" : "工程支持"} · 当前显示 ${items.length} 项；展开单项查看技术详情。</p>${items.map((f) => `<details class="project-hub__feature" data-hub-feature="${esc(f.id)}"><summary><strong>${esc(f.title)}</strong><span>实现 ${label(f.implementation)} · 验证 ${label(f.verification)}</span></summary><div class="project-hub__feature-detail"><small>${esc(f.id)} · ${f.kind === "product" ? "产品能力" : "工程支持"}</small><p>${esc(f.description)}</p><p>模块：${this.moduleNames(f.moduleIds)}</p><small>优先级 ${label(f.priority)} · 置信度 ${esc(f.confidence)} · 权重 ${f.weight}（${f.weightConfirmed ? "已确认" : "待人工确认"}） · 人工锁 ${f.manualLocked ? "是" : "否"}<br>检查 ${esc(f.lastCheckedAt)} · 导入验证状态 ${label(f.reportedVerificationStatus)}（不作为当前通过证据）</small>${this.evidence(f.id)}${this.renderVerificationControls(f)}</div></details>`).join("") || "<p>没有符合筛选条件的功能。</p>"}`;
  }
  private riskItems(): string[] {
    const project = this.state?.project;
    if (!project) return [];
    const features = this.data?.features.filter(feature => feature.kind === "product") ?? [];
    const stale = features.filter(feature => feature.verification === "stale").length;
    return [
      ...(project.location !== "available" ? ["工程目录不可用，已保留历史记录。"] : []),
      ...(project.graphStatus !== "available" ? [`源码分析${label(project.graphStatus)}，相关状态需核查。`] : []),
      ...features.filter(feature => feature.implementation === "DEFECT").map(feature => `实现缺陷：${feature.title}`),
      ...(this.data?.work ?? []).filter(item => item.priority === "high").map(item => `高优先级候选工作：${item.title}`),
      ...(stale ? [`${stale} 项产品验证证据已失效。`] : []),
    ];
  }
  private renderWork(): string {
    const p = this.state?.project;
    const work = this.data?.work ?? [];
    const risks = this.riskItems();
    const baseline = p?.candidatePending ? `<details class="project-hub__review-card" data-hub-baseline-review><summary>候选基线审核 · v${p.candidateVersion} ${p.activeVersion ? "更新待审" : "尚未启用"}</summary><p>检查工程范围、功能状态与证据后，再明确确认启用。仅创建本工程正式快照，不创建 Main 任务。</p><code>候选摘要 SHA256 ${esc(p.candidateHash)}</code><button type="button" data-hub-action="activate">确认范围并启用正式基线…</button></details>` : "";
    const rows = work.map(w => `<article class="project-hub__card" data-hub-work="${esc(w.id)}"><strong>${esc(w.title)}</strong><small>${label(w.kind)} · ${label(w.status)} · 优先级 ${label(w.priority)}</small><p>${esc(w.description)}</p><p>模块：${this.moduleNames(w.moduleIds)}</p><p>关联功能：${this.featureNames(w.featureIds)}</p><p>依赖候选：${w.dependsOn.map(id => esc(work.find(item => item.id === id)?.title ?? id)).join("、") || "无"}</p><small>人工确认：待确认 · ${w.acceptanceEvidenceRequired ? "验收需证据" : "需人工决策"} · Main 关联：${w.mainLink ? "已有快照（只读）" : "未启用"}<br>更新 ${esc(w.updatedAt)}</small><details class="project-hub__evidence" data-hub-evidence="work-${esc(w.id)}"><summary>候选来源引用 · ${w.evidenceRefs.length}</summary>${w.evidenceRefs.map(ref => `<code>${esc(ref)}</code>`).join("") || "<p>未记录独立引用</p>"}</details></article>`).join("");
    return `<section class="project-hub__review-center">
      <header><h3>审核中心</h3><p>候选变更均需人工确认；源码变化不会自动改变正式状态。</p></header>
      ${baseline}${this.renderSuggestions()}
      <details class="project-hub__remaining-work" data-hub-detail="risks" data-hub-section="risks"><summary>风险与待核查 · ${risks.length} 项</summary><ul class="project-hub__overview-list">${risks.map(risk => `<li>${esc(risk)}</li>`).join("") || "<li>当前未发现已标记风险，不代表完成验收。</li>"}</ul></details>
      <details class="project-hub__remaining-work" data-hub-detail="remaining-work" data-hub-section="work"><summary>候选工作清单 · ${this.data ? `${work.length} 项` : "未评估"}</summary><p class="project-hub__candidate-note">只读分析建议，不是正式任务或验收记录。</p><div class="project-hub__list">${rows || `<p>${this.data ? "暂无候选工作项。" : "尚无分析数据，候选工作范围未评估。"}</p>`}</div></details>
    </section>`;
  }
  private renderSuggestions(): string {
    const s = this.state; if (!s) return "";
    if (this.previewCandidate && s.project.activeVersion && s.candidateData) return `<p class="project-hub__note">当前预览新候选范围。切换正式基线视图可处理进度变化建议。</p>`;
    const pendingCount = s.suggestions.filter((item) => item.status === "pending").length;
    const batch = pendingCount ? `<div class="project-hub__actions"><button type="button" data-hub-action="accept-all">一键审核通过 ${pendingCount} 项…</button></div>` : "";
    return `<section class="project-hub__list" data-hub-suggestions><h3>进度变化建议</h3><p class="project-hub__note">Git ${s.git.available ? `${esc(s.git.branch ?? "detached")} · ${esc(s.git.head?.slice(0, 12) ?? "尚无 Commit")}` : "不可用 / 普通工程"} · ${s.git.changed + s.git.added + s.git.deleted + s.git.renamed} 个变化文件${s.git.resetOrRewrite ? " · 检测到回退或历史重写" : ""}。Commit 数量不参与进度计算。</p>${batch}${s.suggestions.length ? s.suggestions.slice().reverse().map(item => `<article class="project-hub__card" data-hub-suggestion="${esc(item.suggestionId)}"><strong>${esc(item.title)}</strong><small>${esc(({pending:"待审核",accepted:"已接受",rejected:"已拒绝"})[item.status])} · ${esc(item.updatedAt)}</small><p>${esc(item.detail)}</p><details class="project-hub__evidence" data-hub-evidence="suggestion-${esc(item.suggestionId)}"><summary>变化证据 · ${item.evidence.length}</summary>${item.evidence.map(e => `<code>${esc(e.ref)}</code><small>${esc(e.sha256 ?? "删除 / 未绑定")} · ${label(e.freshness)}</small>`).join("")}<code>变化指纹 ${esc(item.sourceHash)}</code></details>${item.status === "pending" ? `<button type="button" data-hub-action="analyze" data-hub-id="${esc(item.suggestionId)}">AI 分析相关实现…</button><label>人工确认实现状态<select aria-label="人工确认实现状态">${["UNKNOWN","NOT_FOUND","PARTIAL","IMPLEMENTED","DEFECT"].map(v => `<option value="${v}"${v === (item.aiReview?.implementation ?? this.data?.features.find(f => f.id === item.featureId)?.implementation ?? "UNKNOWN") ? " selected" : ""}>${label(v)}</option>`).join("")}</select></label><label>审核依据<textarea maxlength="500" placeholder="请填写至少 8 字审核依据；代码变化不代表验收通过" aria-label="审核依据"></textarea></label><div class="project-hub__actions"><button type="button" data-hub-action="accept" data-hub-id="${esc(item.suggestionId)}" data-hub-safety-disabled="${!s.project.activeVersion || !item.featureId || item.needsCheck}"${!s.project.activeVersion || !item.featureId || item.needsCheck ? " disabled" : ""}>确认状态变更…</button><button type="button" data-hub-action="reject" data-hub-id="${esc(item.suggestionId)}">拒绝建议…</button></div>${!item.featureId ? "<small>模块或功能无法可靠关联，保留待核查。</small>" : ""}` : `<p>人工审核依据：${esc(item.decisionReason)}</p>`}</article>`).join("") : "<p class=\"project-hub__note\">尚无变化建议，点击“检测 Git 更新”检查。</p>"}</section>`;
  }
  private renderVersions(): string {
    const s = this.state; if (!s) return "";
    const options = s.versions.map(v => `<option value="${v.version}">v${v.version} · ${esc(versionTitle(v.operation))}</option>`).join("");
    return `<section class="project-hub__history"><h3>版本历史及回滚</h3><p class="project-hub__note">来源 SHA256 绑定各快照；人工审核和恢复均保留审计记录。</p>${s.versions.map(v => `<article class="project-hub__history-card"><strong>v${v.version} · ${esc(versionTitle(v.operation))}</strong><small>${esc(v.createdAt)}</small><code>${esc(v.hash)}</code>${s.project.activeVersion && v.version !== s.project.activeVersion ? `<button type="button" data-hub-action="rollback" data-hub-id="${v.version}">恢复此版本…</button>` : ""}</article>`).join("") || "<p>尚无正式版本，候选未启用。</p>"}${s.versions.length > 1 ? `<div class="project-hub__filters"><label>对比起点<select data-hub-compare-from>${options}</select></label><label>对比终点<select data-hub-compare-to>${options}</select></label></div><button type="button" data-hub-action="compare">查看进度变化对比</button><pre data-hub-comparison></pre>` : ""}<h3>操作审计</h3>${s.audit.slice().reverse().map(a => `<article class="project-hub__audit"><strong>${label(a.action)} · ${label(a.actor)}</strong><small>${esc(a.at)}</small><p>${esc(a.reason)}</p><code>${esc(a.beforeHash ?? "无前序")} → ${esc(a.afterHash ?? "未变更基线")}</code></article>`).join("")}<h3>变化证据历史</h3>${s.observations.slice().reverse().map(o => `<details class="project-hub__history-card" data-hub-detail="observation-${esc(o.fingerprint)}"><summary>${esc(o.observedAt)} · ${o.changedPaths.length} 个文件</summary><code>${esc(o.fingerprint)}</code><p>${o.changedPaths.map(esc).join("、") || "无源码变化"}</p><p>影响模块：${o.impactedModules.map(esc).join("、") || "待核查"}</p><p>未映射：${o.unmappedPaths.map(esc).join("、") || "无"}</p></details>`).join("")}</section>`;
  }
  private renderHistory(): string {
    return this.renderVersions();
  }
}
