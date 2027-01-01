import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from "electron";
import type { HubServiceApi } from "./hubTypes";
import type { HubProjectImportDiscovery } from "./HubProjectImportDiscovery";

export interface HubIpcDependencies { ipc: Pick<IpcMain, "handle" | "removeHandler">; getSettingsWindow: () => BrowserWindow | null; service: HubServiceApi; discovery: HubProjectImportDiscovery; pickDirectory: () => Promise<string | null>; pickEvidenceFiles: (root: string) => Promise<string[]>; confirm: (message: string) => Promise<boolean>; canWrite?: () => boolean; }
const opaqueId = (v: unknown): string => { if (typeof v !== "string" || !/^hub:[0-9a-f-]{36}$/.test(v)) throw new Error("项目标识无效。"); return v; };
const revision = (v: unknown): number => { if (!Number.isSafeInteger(v) || (v as number) < 0) throw new Error("项目版本无效。"); return v as number; };
const record = (v: unknown, keys: string[]): Record<string, unknown> => { if (!v || typeof v !== "object" || Array.isArray(v) || Object.keys(v).some((k) => !keys.includes(k))) throw new Error("参数格式无效。"); return v as Record<string, unknown>; };
const safeError = (error: unknown): Error => { const message = error instanceof Error ? error.message : ""; if (message && message.length <= 240 && !/[A-Za-z]:[\\/]|\\\\|(?:sk-|gh[pousr]_)[A-Za-z0-9_-]{12,}|https?:\/\//i.test(message) && /^[\u3400-\u9fff\w\s，。；：、！？《》(){}._-]+$/u.test(message)) return new Error(message); return new Error("Project Hub 操作失败。请检查目录和本地 Hub 数据后重试。"); };
export function registerProjectHubIpc(d: HubIpcDependencies): () => void {
  const trusted = (event: IpcMainInvokeEvent): boolean => { const w = d.getSettingsWindow(); return !!w && !w.isDestroyed() && !w.webContents.isDestroyed() && event.sender === w.webContents && !event.sender.isDestroyed() && !!event.senderFrame && event.senderFrame === w.webContents.mainFrame; };
  const canWrite = () => { if (d.canWrite && !d.canWrite()) throw new Error("Project Hub 当前不可写。"); };
  const registrations: string[] = [];
  const add = (name: string, fn: (...args: unknown[]) => unknown, write = false, count = 0) => { const channel = `project-hub:${name}`; d.ipc.handle(channel, async (event, ...args: unknown[]) => { if (!trusted(event)) throw new Error("Project Hub 仅允许设置窗口主框架访问。"); if (args.length !== count) throw new Error("参数数量无效。"); if (write) canWrite(); try { return await fn(...args); } catch (error) { throw safeError(error); } }); registrations.push(channel); };
  add("list-projects", (arg) => { if (arg !== undefined) throw new Error("不支持的参数。"); return d.service.listProjects(); });
  add("list-import-sources", (arg) => { if (arg !== undefined) throw new Error("不支持的参数。"); return d.discovery.listSources(); });
  add("list-import-candidates", (arg) => { const x = record(arg, ["sourceId"]); if (typeof x.sourceId !== "string" || !/^[-0-9a-f]{36}$/i.test(x.sourceId)) throw new Error("来源标识无效。"); return d.discovery.listCandidates(x.sourceId); }, false, 1);
  add("add-discovered-project", async (arg) => {
    const x = record(arg, ["sourceId", "candidateId"]);
    if (typeof x.sourceId !== "string" || !/^[-0-9a-f]{36}$/i.test(x.sourceId) || typeof x.candidateId !== "string" || !/^[-0-9a-f]{36}$/i.test(x.candidateId)) throw new Error("候选标识无效。");
    const root = d.discovery.resolve(x.sourceId, x.candidateId); if (!root) throw new Error("候选目录已变化或不可读取，请刷新候选后重试。");
    const sourceName = d.discovery.sourceName(x.sourceId);
    const name = root.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) || "本地工程";
    const ok = await d.confirm(`将「${name}」从「${sourceName}」登记到 Project Hub？桌宠会读取本地工程内容，生成待审核的候选基线。`);
    if (!ok) return null; canWrite();
    const currentRoot = d.discovery.resolve(x.sourceId, x.candidateId);
    if (!currentRoot || currentRoot !== root) throw new Error("候选目录在确认期间发生变化，请重新选择后重试。");
    return d.service.addProject(currentRoot);
  }, true, 1);
  add("add-project", async () => { canWrite(); const root = await d.pickDirectory(); if (!root) return null; canWrite(); return d.service.addProject(root); }, true);
  add("get-state", (arg) => d.service.getState(opaqueId(arg)), false, 1);
  add("refresh", (arg) => d.service.refresh(opaqueId(arg)), true, 1);
  add("refresh-analysis", (arg) => d.service.refreshAnalysis(opaqueId(arg)), true, 1);
  add("set-automatic", (arg) => { const x = record(arg, ["projectId", "enabled"]); if (typeof x.enabled !== "boolean") throw new Error("开关值无效。"); return d.service.setAutomatic(opaqueId(x.projectId), x.enabled); }, true, 1);
  add("activate-baseline", async (arg) => { const x = record(arg, ["projectId", "expectedRevision", "candidateHash"]); const projectId = opaqueId(x.projectId), expectedRevision = revision(x.expectedRevision); if (typeof x.candidateHash !== "string" || !/^[a-f0-9]{64}$/.test(x.candidateHash)) throw new Error("候选 hash 无效。"); const current = await d.service.getState(projectId); if (current.project.revision !== expectedRevision || current.project.candidateHash !== x.candidateHash) throw new Error("项目或候选已变化，请刷新后重试。"); const report = current.candidateData?.analysis.graphReportStatus ?? current.data?.analysis.graphReportStatus ?? "unknown"; const ok = await d.confirm(`确认启用「${current.project.name}」候选 v${current.project.candidateVersion}（SHA256 ${x.candidateHash.slice(0, 16)}）？Graph ${current.project.graphStatus}，Graphify 报告 ${report}。操作只记录 Hub 基线，不会创建项目进度任务。`); if (ok) canWrite(); return d.service.activateBaseline({ projectId, expectedRevision, candidateHash: x.candidateHash, confirmed: ok }); }, true, 1);
  add("review-suggestion", async (arg) => { const x = record(arg, ["projectId", "expectedRevision", "suggestionId", "decision", "implementation", "reason"]); const projectId = opaqueId(x.projectId), expectedRevision = revision(x.expectedRevision); if (typeof x.suggestionId !== "string" || !/^[0-9a-f-]{36}$/.test(x.suggestionId) || (x.decision !== "accept" && x.decision !== "reject") || typeof x.reason !== "string" || x.reason.length > 600 || (x.implementation !== undefined && !["IMPLEMENTED", "PARTIAL", "DEFECT", "NOT_FOUND", "UNKNOWN"].includes(x.implementation as string))) throw new Error("复核参数无效。"); const current = await d.service.getState(projectId); if (current.project.revision !== expectedRevision) throw new Error("项目已变化，请刷新后重试。"); const suggestion = current.suggestions.find(s => s.suggestionId === x.suggestionId); if (!suggestion) throw new Error("建议不存在。"); const feature = [...(current.data?.features ?? []), ...(current.candidateData?.features ?? [])].find(f => f.id === suggestion.featureId); const before = feature?.implementation ?? "未知"; const after = x.decision === "accept" ? String(x.implementation) : before; const ok = await d.confirm(`${x.decision === "accept" ? "接受" : "拒绝"}「${current.project.name}」建议「${suggestion.title}」？实现状态 ${before} → ${after}；验证状态不会变化。理由：${x.reason.slice(0, 200)}`); if (ok) canWrite(); return d.service.reviewSuggestion({ projectId, expectedRevision, suggestionId: x.suggestionId, decision: x.decision, implementation: x.implementation as never, reason: x.reason, confirmed: ok }); }, true, 1);
  add("accept-all-suggestions", async (arg) => {
    const x = record(arg, ["projectId", "expectedRevision"]); const projectId = opaqueId(x.projectId), expectedRevision = revision(x.expectedRevision);
    const current = await d.service.getState(projectId); if (current.project.revision !== expectedRevision) throw new Error("项目已变化，请刷新后重试。");
    const pending = current.suggestions.filter((suggestion) => suggestion.status === "pending").length;
    if (!pending) throw new Error("当前没有待审核建议。");
    const ok = await d.confirm(`确认将「${current.project.name}」的 ${pending} 项待审核建议全部标记为人工已复核？来源仍有效的建议只锁定当前实现状态；来源已更新或无法关联能力的建议仅关闭建议。实现与验证结论都不会改变。`);
    if (ok) canWrite(); return d.service.acceptAllSuggestions({ projectId, expectedRevision, confirmed: ok });
  }, true, 1);
  add("pick-verification-evidence", (arg) => d.service.pickVerificationEvidence(opaqueId(arg), async (root) => {
    const files = await d.pickEvidenceFiles(root);
    canWrite();
    return files;
  }), true, 1);
  add("record-verification", async (arg) => {
    const x = record(arg, ["projectId", "expectedRevision", "featureId", "result", "gate", "reason", "evidenceRefs", "validUntil"]);
    const projectId = opaqueId(x.projectId), expectedRevision = revision(x.expectedRevision);
    if (typeof x.featureId !== "string" || !x.featureId || x.featureId.length > 200) throw new Error("能力标识无效。");
    if (x.result !== "pass" && x.result !== "fail") throw new Error("验证结果无效。");
    if (typeof x.gate !== "string" || !x.gate.trim() || x.gate.length > 240) throw new Error("验证门禁无效。");
    if (typeof x.reason !== "string" || x.reason.trim().length < 8 || x.reason.length > 600) throw new Error("请填写至少 8 个字的验证说明。");
    if (!Array.isArray(x.evidenceRefs) || !x.evidenceRefs.length || x.evidenceRefs.length > 16 || x.evidenceRefs.some((ref) => typeof ref !== "string" || !ref || ref.length > 240)) throw new Error("验证证据引用无效。");
    if (x.validUntil !== null && typeof x.validUntil !== "string") throw new Error("有效期无效。");
    const current = await d.service.getState(projectId); if (current.project.revision !== expectedRevision) throw new Error("项目已变化，请刷新后重试。");
    const feature = [...(current.data?.features ?? []), ...(current.candidateData?.features ?? [])].find((item) => item.id === x.featureId);
    if (!feature) throw new Error("关联能力不存在。");
    const ok = await d.confirm(`确认记录「${current.project.name}」能力「${feature.title}」的验证结果「${x.result === "pass" ? "通过" : "未通过"}」？结论绑定当前快照的源码 SHA256，源码变化后会自动失效；不会改变实现状态。`);
    if (ok) canWrite();
    return d.service.recordVerification({ projectId, expectedRevision, featureId: x.featureId, result: x.result as "pass" | "fail", gate: x.gate, reason: x.reason, evidenceRefs: x.evidenceRefs as string[], validUntil: x.validUntil as string | null, confirmed: ok });
  }, true, 1);
  add("analyze-suggestion", (arg) => { const x = record(arg, ["projectId", "suggestionId"]); if (typeof x.suggestionId !== "string") throw new Error("建议标识无效。"); return d.service.analyzeSuggestion(opaqueId(x.projectId), x.suggestionId); }, true, 1);
  add("compare-versions", (arg) => { const x = record(arg, ["projectId", "fromVersion", "toVersion"]); return d.service.compareVersions({ projectId: opaqueId(x.projectId), fromVersion: revision(x.fromVersion), toVersion: revision(x.toVersion) }); }, false, 1);
  add("rollback", async (arg) => { const x = record(arg, ["projectId", "expectedRevision", "version"]); const projectId = opaqueId(x.projectId), expectedRevision = revision(x.expectedRevision), version = revision(x.version); const current = await d.service.getState(projectId); if (current.project.revision !== expectedRevision) throw new Error("项目已变化，请刷新后重试。"); const snapshot = current.versions.find(v => v.version === version); if (!snapshot) throw new Error("快照版本不存在。"); const ok = await d.confirm(`确认将「${current.project.name}」历史 v${version}（${snapshot.hash.slice(0, 16)}）恢复为新快照？不会修改本地 Git 或源码。`); if (ok) canWrite(); return d.service.rollback({ projectId, expectedRevision, version, confirmed: ok }); }, true, 1);
  add("remove-project", async (arg) => { const x = record(arg, ["projectId", "expectedRevision"]); const projectId = opaqueId(x.projectId), expectedRevision = revision(x.expectedRevision); const current = await d.service.getState(projectId); if (current.project.revision !== expectedRevision) throw new Error("项目已变化，请刷新后重试。"); const ok = await d.confirm(`确认移除「${current.project.name}」的 Hub 记录？当前基线 v${current.project.activeVersion ?? "未启用"}；工程目录和历史记录均会保留。`); if (ok) canWrite(); return d.service.removeProject({ projectId, expectedRevision, confirmed: ok }); }, true, 1);
  return () => { for (const channel of registrations) d.ipc.removeHandler(channel); };
}
