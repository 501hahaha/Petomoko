import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from "electron";
import { validateFeatureId, type ProjectIntelligenceApi } from "./runtime";

/** Injectable registrar keeps the same production guards testable without starting Electron. */
export function registerProjectIntelligenceIpc(options: { ipc: Pick<IpcMain, "handle" | "removeHandler">; getSettingsWindow: () => BrowserWindow | null; service: ProjectIntelligenceApi }): () => void {
  const trusted = (event: IpcMainInvokeEvent): boolean => {
    const window = options.getSettingsWindow();
    return Boolean(window && !window.isDestroyed() && !window.webContents.isDestroyed() && event.sender === window.webContents && !event.sender.isDestroyed() && event.senderFrame && event.senderFrame === window.webContents.mainFrame);
  };
  const channels = [
    ["project-intelligence:get-project-overview", () => options.service.getProjectOverview()],
    ["project-intelligence:get-project-modules", () => options.service.getProjectModules()],
    ["project-intelligence:get-feature-status", () => options.service.getFeatureStatus()],
    ["project-intelligence:get-remaining-work", () => options.service.getRemainingWork()],
    ["project-intelligence:get-progress-history", () => options.service.getProgressHistory()],
    ["project-intelligence:get-analysis-status", () => options.service.getAnalysisStatus()],
  ] as const;
  const registrations: string[] = [];
  for (const [channel, handler] of channels) {
    options.ipc.handle(channel, async (event, ...args: unknown[]) => {
      if (!trusted(event)) throw new Error("Project Hub 仅可由设置窗口主框架读取。");
      if (args.length) throw new Error("不支持的读取参数。");
      try { return await handler(); } catch { throw new Error("候选基线读取失败，请检查只读候选数据。"); }
    });
    registrations.push(channel);
  }
  options.ipc.handle("project-intelligence:get-evidence", async (event, ...args: unknown[]) => {
    if (!trusted(event)) throw new Error("Project Hub 仅可由设置窗口主框架读取。");
    if (args.length > 1) throw new Error("不支持的读取参数。");
    const featureId = args[0] === undefined ? undefined : validateFeatureId(args[0]);
    try { return await options.service.getEvidence(featureId); } catch { throw new Error("候选证据读取失败，请检查功能标识及候选数据。"); }
  });
  registrations.push("project-intelligence:get-evidence");
  return () => { for (const channel of registrations) options.ipc.removeHandler(channel); };
}
