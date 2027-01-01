import { strict as assert } from "node:assert";
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from "electron";
import { registerProjectHubIpc } from "../hubIpc";
import type { HubServiceApi } from "../hubTypes";
import type { HubProjectImportDiscovery } from "../HubProjectImportDiscovery";
import { HubProjectImportDiscovery as ImportDiscovery } from "../HubProjectImportDiscovery";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

async function run(): Promise<void> {
  const owned = mkdtempSync(join(tmpdir(), "hub-import-discovery-"));
  try {
    const home = join(owned, "home"), codexHome = join(home, ".codex"), codexRoot = join(owned, "codex-root"), claudeRoot = join(owned, "claude-root"), agentRoot = join(owned, "agent-root");
    for (const dir of [codexHome, codexRoot, claudeRoot, agentRoot]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(codexHome, "config.toml"), `[projects.${JSON.stringify(codexRoot)}]\ntrust_level = "trusted"\n`);
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ projects: { [claudeRoot]: { sessions: [] } } }));
    const configuredAgentRoot = process.platform === "win32" ? agentRoot.toLowerCase() : agentRoot;
    const discovered = new ImportDiscovery(() => [{ id: "agent-one", displayName: "Fixture Agent", provider: "custom", protocol: "custom", command: "", args: "", workingDirectory: configuredAgentRoot, enabled: false } as any], (root) => process.platform === "win32" ? root.toLowerCase() === agentRoot.toLowerCase() : root === agentRoot, { homePath: home, codexHome });
    const sources = discovered.listSources();
    assert.equal(sources.length, 3);
    const candidates = new Map<string, any[]>();
    for (const source of sources) candidates.set(source.kind, discovered.listCandidates(source.sourceId));
    for (const [kind, root] of [["codex", codexRoot], ["claude", claudeRoot], ["configured-agent", agentRoot]] as const) {
      const candidate = candidates.get(kind)!.find((item) => item.name === basename(root));
      assert(candidate, `Missing ${kind} candidate`);
      const source = sources.find((item) => item.kind === kind)!;
      const resolved = discovered.resolve(source.sourceId, candidate.candidateId);
      assert.equal(process.platform === "win32" ? resolved?.toLowerCase() : resolved, process.platform === "win32" ? root.toLowerCase() : root);
      assert.equal(candidate.alreadyRegistered, root === agentRoot);
      const other = sources.find((item) => item.kind !== kind)!;
      assert.equal(discovered.resolve(other.sourceId, candidate.candidateId), null);
    }
    const stale = candidates.get("codex")![0], codexSource = sources.find((item) => item.kind === "codex")!;
    discovered.listSources();
    assert.equal(discovered.resolve(codexSource.sourceId, stale.candidateId), null, "listSources must invalidate old candidate ids");
  } finally { rmSync(owned, { recursive: true, force: true }); }
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
  const frame = {}, sender = { isDestroyed: () => false, mainFrame: frame };
  const window = { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow;
  const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  const projectId = "hub:00000000-0000-4000-8000-000000000001";
  const suggestionId = "00000000-0000-4000-8000-000000000002";
  const calls: Array<{ method: string; args: any[] }> = [];
  let approved = false, confirms = 0, picks = 0, writable = true;
  const service = new Proxy({} as HubServiceApi, { get: (_t, method: string) => async (...args: any[]) => {
    calls.push({ method, args });
    if (method === "getState") return { project: { projectId, name: "Test project", revision: 0, candidateHash: "a".repeat(64) }, suggestions: [{ suggestionId, title: "Test change", status: "pending" }], data: { features: [{ id: "prd:demo", title: "Demo feature" }], analysis: { graphReportStatus: "available" } } };
    return args[0]?.confirmed === false ? null : [];
  } });
  const discovery = {
    listSources: () => [{ sourceId: "00000000-0000-4000-8000-000000000010", kind: "configured-agent", name: "Fixture Agent", detail: "workspace" }],
    listCandidates: (sourceId: string) => sourceId === "00000000-0000-4000-8000-000000000010" ? [{ candidateId: "00000000-0000-4000-8000-000000000011", name: "fixture", alreadyRegistered: false }] : [],
    sourceName: () => "Fixture Agent",
    resolve: (sourceId: string, candidateId: string) => sourceId === "00000000-0000-4000-8000-000000000010" && candidateId === "00000000-0000-4000-8000-000000000011" ? "C:\\private\\fixture" : null,
  } as unknown as HubProjectImportDiscovery;
  const dispose = registerProjectHubIpc({
    ipc: { handle: (name: string, handler: (...args: any[]) => unknown) => handlers.set(name, handler), removeHandler: (name: string) => { handlers.delete(name); } } as Pick<IpcMain, "handle" | "removeHandler">,
    getSettingsWindow: () => window, service, discovery, canWrite: () => writable,
    pickDirectory: async () => { picks++; return null; },
    pickEvidenceFiles: async () => [],
    confirm: async () => { confirms++; return approved; },
  });
  let checks = 0;
  const invoke = async (channel: string, ...args: unknown[]) => handlers.get(`project-hub:${channel}`)!(event, ...args);
  try {
    assert.equal(handlers.size, 18); checks++;
    for (const handler of handlers.values()) {
      for (const bad of [{ sender: { ...sender }, senderFrame: frame }, { sender, senderFrame: {} }, { sender, senderFrame: null }]) {
        await assert.rejects(Promise.resolve().then(() => handler(bad as IpcMainInvokeEvent)), /设置窗口/); checks++;
      }
    }
    assert.equal(calls.length, 0); assert.equal(confirms + picks, 0); checks++;
    await invoke("list-projects"); assert.equal(calls.at(-1)?.method, "listProjects"); checks++;
    assert.equal((await invoke("list-import-sources") as unknown[]).length, 1); checks++;
    assert.equal((await invoke("list-import-candidates", { sourceId: "00000000-0000-4000-8000-000000000010" }) as unknown[]).length, 1); checks++;
    await assert.rejects(invoke("list-import-candidates", { sourceId: "../../private" })); checks++;
    await assert.rejects(invoke("add-discovered-project", { sourceId: "00000000-0000-4000-8000-000000000010", candidateId: "00000000-0000-4000-8000-000000000011", path: "C:/private" })); checks++;
    await assert.rejects(invoke("add-discovered-project", { sourceId: "00000000-0000-4000-8000-000000000012", candidateId: "00000000-0000-4000-8000-000000000011" })); checks++;
    assert.equal(await invoke("add-discovered-project", { sourceId: "00000000-0000-4000-8000-000000000010", candidateId: "00000000-0000-4000-8000-000000000011" }), null); checks++;
    approved = true;
    await invoke("add-discovered-project", { sourceId: "00000000-0000-4000-8000-000000000010", candidateId: "00000000-0000-4000-8000-000000000011" });
    assert.equal(calls.at(-1)?.method, "addProject"); assert.equal(calls.at(-1)?.args[0], "C:\\private\\fixture"); checks++;
    approved = false;
    await assert.rejects(invoke("list-projects", "extra")); checks++;
    await assert.rejects(invoke("get-state", projectId, "extra")); checks++;
    for (const invalid of ["", "../../private", "C:/private", "hub:invalid", null]) {
      await assert.rejects(invoke("get-state", invalid)); checks++;
    }
    assert.equal(await invoke("add-project"), null); assert.equal(picks, 1); checks++;
    await assert.rejects(invoke("add-project", "C:/arbitrary/private")); assert.equal(picks, 1); checks++;
    const activation = { projectId, expectedRevision: 0, candidateHash: "a".repeat(64) };
    await assert.rejects(invoke("activate-baseline", { ...activation, confirmed: true })); checks++;
    await invoke("activate-baseline", activation); assert.equal(calls.at(-1)?.args[0].confirmed, false); checks++;
    approved = true;
    await invoke("activate-baseline", activation); assert.equal(calls.at(-1)?.args[0].confirmed, true); checks++;
    await invoke("review-suggestion", { projectId, expectedRevision: 0, suggestionId, decision: "reject", reason: "人工检查后拒绝当前状态建议" });
    assert.equal(calls.at(-1)?.method, "reviewSuggestion"); assert.equal(calls.at(-1)?.args[0].decision, "reject"); checks++;
    await assert.rejects(invoke("review-suggestion", { projectId, expectedRevision: 0, suggestionId, decision: "accept", reason: "审核依据充分", implementation: "accepted" })); checks++;
    await invoke("accept-all-suggestions", { projectId, expectedRevision: 0 });
    assert.equal(calls.at(-1)?.method, "acceptAllSuggestions"); assert.equal(calls.at(-1)?.args[0].confirmed, true); checks++;
    await assert.rejects(invoke("accept-all-suggestions", { projectId, expectedRevision: -1 })); checks++;
    await assert.rejects(invoke("accept-all-suggestions", { projectId, expectedRevision: 0, reason: "extra" })); checks++;
    const verification = { projectId, expectedRevision: 0, featureId: "prd:demo", result: "pass", gate: "npm run build", reason: "已实际执行构建并逐条核对输出", evidenceRefs: ["src/a.ts"], validUntil: null };
    await assert.rejects(invoke("pick-verification-evidence", "C:/private"));
    await assert.rejects(invoke("pick-verification-evidence", projectId, "C:/private"));
    await invoke("pick-verification-evidence", projectId);
    assert.equal(calls.at(-1)?.method, "pickVerificationEvidence");
    assert.equal(calls.at(-1)?.args[0], projectId); checks++;
    await invoke("record-verification", verification);
    assert.equal(calls.at(-1)?.method, "recordVerification"); assert.equal(calls.at(-1)?.args[0].confirmed, true); checks++;
    for (const bad of [{ ...verification, result: "maybe" }, { ...verification, evidenceRefs: [] }, { ...verification, reason: "太短" }, { ...verification, featureId: "missing", }, { ...verification, validUntil: 42 }]) {
      if (bad.featureId === "missing") await assert.rejects(invoke("record-verification", bad), /能力不存在/); else await assert.rejects(invoke("record-verification", bad));
      checks++;
    }
    await invoke("set-automatic", { projectId, enabled: true }); assert.deepEqual(calls.at(-1)?.args, [projectId, true]); checks++;
    await assert.rejects(invoke("set-automatic", { projectId, enabled: "true" })); checks++;
    await invoke("analyze-suggestion", { projectId, suggestionId }); assert.deepEqual(calls.at(-1)?.args, [projectId, suggestionId]); checks++;
    await invoke("compare-versions", { projectId, fromVersion: 1, toVersion: 2 }); assert.equal(calls.at(-1)?.method, "compareVersions"); checks++;
    writable = false;
    for (const channel of ["add-project", "refresh", "refresh-analysis", "set-automatic", "activate-baseline", "review-suggestion", "accept-all-suggestions", "pick-verification-evidence", "record-verification", "analyze-suggestion", "rollback", "remove-project"]) {
      await assert.rejects(invoke(channel, ...(channel === "add-project" ? [] : [projectId])), /不可写/); checks++;
    }
    assert(confirms >= 5); checks++;
    console.log(`Project Hub IPC: ${checks} checks passed.`);
  } finally { dispose(); assert.equal(handlers.size, 0); }
}
void run().catch(error => { console.error(error); process.exitCode = 1; });
