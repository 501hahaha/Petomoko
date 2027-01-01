import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename } from "node:path";
import type { AgentConfig } from "../../agents/types";
import { ProjectDiscovery } from "./HubProjectDiscovery";
import { text as safeText } from "./projectInput";

export interface HubImportSource { sourceId: string; kind: "codex" | "claude" | "configured-agent"; name: string; detail: string }
export interface HubImportCandidate { candidateId: string; name: string; alreadyRegistered: boolean }
type SourceRecord = HubImportSource & { key: string; discovery: ProjectDiscovery };

/** Main-only bridge from local Agent metadata to the existing Hub directory registration flow. */
export class HubProjectImportDiscovery {
  private readonly sourceIds = new Map<string, string>();
  private readonly candidates = new Map<string, { sourceId: string; innerId: string; root: string }>();
  private sources: SourceRecord[] = [];
  constructor(private readonly getAgents: () => AgentConfig[], private readonly isRegistered: (root: string) => boolean, private readonly options: { homePath?: string; codexHome?: string } = {}) {}

  listSources(): HubImportSource[] {
    this.candidates.clear();
    const next: SourceRecord[] = [];
    const add = (key: string, kind: HubImportSource["kind"], name: string, detail: string, discovery: ProjectDiscovery): void => {
      let sourceId = this.sourceIds.get(key);
      if (!sourceId) { sourceId = randomUUID(); this.sourceIds.set(key, sourceId); }
      next.push({ key, sourceId, kind, name: safeName(name), detail, discovery });
    };
    add("metadata:codex", "codex", "Codex", "读取本机 Codex 项目配置", new ProjectDiscovery({ source: "Codex", homePath: this.options.homePath, codexHome: this.options.codexHome ?? process.env.CODEX_HOME }));
    add("metadata:claude", "claude", "Claude Code", "读取本机 Claude 项目元数据", new ProjectDiscovery({ source: "Claude", homePath: this.options.homePath }));
    const agents = this.getAgents().filter((agent) => agent.workingDirectory.trim());
    for (const agent of agents.slice(0, 64)) {
      add(`agent:${agent.id}`, "configured-agent", safeName(agent.displayName), "该 Agent 配置的工作目录", new ProjectDiscovery({ source: "configured", homePath: this.options.homePath, configuredRoots: () => [{ path: agent.workingDirectory, label: "", source: "configured-agent" }] }));
    }
    const liveKeys = new Set(next.map((item) => item.key));
    for (const key of this.sourceIds.keys()) if (!liveKeys.has(key)) this.sourceIds.delete(key);
    this.sources = next;
    return next.map(({ sourceId, kind, name, detail }) => ({ sourceId, kind, name, detail }));
  }

  listCandidates(sourceId: string): HubImportCandidate[] {
    const source = this.sources.find((item) => item.sourceId === sourceId);
    if (!source) throw new Error("Agent 来源已失效，请重新选择。");
    const found = source.discovery.discover();
    for (const [id, value] of this.candidates) if (value.sourceId === sourceId) this.candidates.delete(id);
    return found.map((item) => {
      const path = source.discovery.pathFor(item.candidateId);
      if (!path || this.candidates.size >= 512) return null;
      const candidateId: string = randomUUID();
      this.candidates.set(candidateId, { sourceId, innerId: item.candidateId, root: path });
      return { candidateId, name: safeName(item.label || (path ? basename(path) : "本地工程")), alreadyRegistered: path ? this.isRegistered(path) : false };
    }).filter((item): item is HubImportCandidate => item !== null);
  }

  sourceName(sourceId: string): string { return this.sources.find((item) => item.sourceId === sourceId)?.name ?? "Agent"; }

  resolve(sourceId: string, candidateId: string): string | null {
    const candidate = this.candidates.get(candidateId);
    if (!candidate || candidate.sourceId !== sourceId) return null;
    const source = this.sources.find((item) => item.sourceId === sourceId);
    if (!source) return null;
    const path = source.discovery.pathFor(candidate.innerId);
    if (!path) { this.candidates.delete(candidateId); return null; }
    try { const canonical = realpathSync(path); if (canonical !== candidate.root) { this.candidates.delete(candidateId); return null; } return canonical; } catch { this.candidates.delete(candidateId); return null; }
  }

  reset(): void { this.sources = []; this.candidates.clear(); this.sourceIds.clear(); }
}

function safeName(value: string): string {
  try {
    const cleaned = safeText(value, "项目名称", 80, false).trim();
    if (!cleaned || /^[\\/]/.test(cleaned) || /[\\/]/.test(cleaned) || /(?:[A-Za-z]:|https?:\/\/|\b(?:token|secret|password|api[_-]?key)\b)/i.test(cleaned)) return "本地工程";
    return cleaned;
  } catch { return "本地工程"; }
}
