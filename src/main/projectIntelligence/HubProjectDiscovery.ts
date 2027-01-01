import { randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { readProjectFile, text } from "./projectInput";

export interface ConfiguredProjectRoot { path: string; label: string; source: string }
export interface ProjectDiscoveryCandidate { candidateId: string; label: string; sources: string[]; available: boolean }
interface RootEntry { path: string; label: string; sources: Set<string> }
const MAX_ROOTS = 128;

/** Read only the immediate keys of the top-level JSON `projects` object; other values are skipped as opaque text. */
function claudeProjectKeys(source: string): string[] {
  let index = 0;
  const whitespace = (): void => { while (/\s/u.test(source[index] ?? "") && index < source.length) index++; };
  const string = (): string => {
    if (source[index] !== '"') throw new Error("expected JSON key");
    const start = index++;
    let escaped = false;
    while (index < source.length) {
      const char = source[index++];
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') return JSON.parse(source.slice(start, index)) as string;
    }
    throw new Error("unterminated JSON string");
  };
  const skipValue = (): void => {
    let nested = 0, inString = false, escaped = false;
    while (index < source.length) {
      const char = source[index];
      if (inString) {
        index++;
        if (escaped) escaped = false; else if (char === "\\") escaped = true; else if (char === '"') inString = false;
        continue;
      }
      if (char === '"') { inString = true; index++; continue; }
      if (char === "{" || char === "[") { nested++; index++; continue; }
      if (char === "}" || char === "]") { if (nested === 0) return; nested--; index++; continue; }
      if (char === "," && nested === 0) return;
      index++;
    }
  };
  const objectKeys = (): string[] => {
    const keys: string[] = [];
    if (source[index++] !== "{") throw new Error("expected projects object");
    whitespace();
    while (index < source.length && source[index] !== "}") {
      const key = string(); whitespace(); if (source[index++] !== ":") throw new Error("expected key separator"); whitespace();
      if (keys.length < MAX_ROOTS) keys.push(key);
      skipValue(); whitespace();
      if (source[index] === ",") { index++; whitespace(); continue; }
      if (source[index] !== "}") throw new Error("expected projects end");
    }
    if (source[index++] !== "}") throw new Error("unterminated projects object");
    return keys;
  };
  whitespace(); if (source[index++] !== "{") throw new Error("expected root object"); whitespace();
  while (index < source.length && source[index] !== "}") {
    const key = string(); whitespace(); if (source[index++] !== ":") throw new Error("expected key separator"); whitespace();
    if (key === "projects" && source[index] === "{") return objectKeys();
    skipValue(); whitespace();
    if (source[index] === ",") { index++; whitespace(); continue; }
    if (source[index] !== "}") throw new Error("expected root end");
  }
  return [];
}

/** Main-only metadata discovery. Candidate ids are opaque and resolve only inside this instance. */
export class ProjectDiscovery {
  private readonly roots = new Map<string, RootEntry>();
  private readonly issued = new Map<string, { path: string; expiresAt: number }>();
  constructor(private readonly options: { homePath?: string; codexHome?: string; configuredRoots?: () => ConfiguredProjectRoot[]; source?: "Codex" | "Claude" | "configured" }) {}

  private add(pathValue: string, source: string, label = ""): void {
    const candidatePath = pathValue.trim();
    if (!candidatePath || !isAbsolute(candidatePath) || candidatePath.startsWith("\\\\")) return;
    try {
      if (!existsSync(candidatePath)) return;
      const canonical = realpathSync(candidatePath);
      if (!statSync(canonical).isDirectory()) return;
      const key = process.platform === "win32" ? canonical.toLowerCase() : canonical;
      let safeLabel = basename(canonical);
      try { safeLabel = text(label || safeLabel, "项目名称", 80, false); } catch { try { safeLabel = text(basename(canonical), "项目名称", 80, false); } catch { safeLabel = "本地项目"; } }
      const sourceLabel = ["Codex", "Claude", "已配置 Agent", "当前 Agent 工作区", "用户选择"].includes(source) ? source : "已配置 Agent";
      const current = this.roots.get(key) ?? { path: canonical, label: safeLabel, sources: new Set<string>() };
      if (current.label === basename(canonical) && label) current.label = safeLabel;
      current.sources.add(sourceLabel);
      this.roots.set(key, current);
    } catch { /* one malformed or inaccessible source must not hide other sources */ }
  }

  private readCodexConfig(): void {
    const home = this.options.homePath ?? homedir();
    const file = join(this.options.codexHome || join(home, ".codex"), "config.toml");
    if (!existsSync(file)) return;
    try {
      const bytes = readProjectFile(file, 256 * 1024);
      const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const lines = source.split(/\r?\n/u);
      const header = /^\s*\[projects\.(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')\]\s*(?:#.*)?$/u;
      let count = 0;
      for (const line of lines) {
        const match = header.exec(line);
        if (!match) continue;
        const raw = match[1] ?? match[2];
        let projectPath = raw;
        if (match[1] !== undefined) { try { projectPath = JSON.parse(`"${raw}"`) as string; } catch { continue; } }
        this.add(projectPath, "Codex");
        if (++count >= MAX_ROOTS) break;
      }
    } catch { /* malformed/oversized Codex config is isolated */ }
  }

  private readClaudeProjects(): void {
    const home = this.options.homePath ?? homedir();
    const file = join(home, ".claude.json");
    if (!existsSync(file)) return;
    try {
      const bytes = readProjectFile(file, 512 * 1024);
      const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      for (const pathValue of claudeProjectKeys(source)) this.add(pathValue, "Claude");
    } catch { /* malformed/oversized Claude metadata is isolated */ }
  }

  private collect(): void {
    this.roots.clear();
    if (!this.options.source || this.options.source === "Codex") this.readCodexConfig();
    if (!this.options.source || this.options.source === "Claude") this.readClaudeProjects();
    if (!this.options.source || this.options.source === "configured") {
      try {
        for (const root of (this.options.configuredRoots?.() ?? []).slice(0, MAX_ROOTS)) {
          this.add(root.path, "已配置 Agent", root.label);
        }
      } catch { /* configured agent settings are an independent source */ }
    }
  }

  private issue(path: string): string {
    const now = Date.now();
    for (const [id, entry] of this.issued) if (entry.expiresAt <= now) this.issued.delete(id);
    if (this.issued.size >= 256) this.issued.delete(this.issued.keys().next().value!);
    const candidateId = randomUUID(); this.issued.set(candidateId, { path, expiresAt: now + 10 * 60 * 1000 });
    return candidateId;
  }

  discover(): ProjectDiscoveryCandidate[] {
    this.collect();
    for (const [id, entry] of this.issued) if (entry.expiresAt <= Date.now() || !this.rootsHasPath(entry.path)) this.issued.delete(id);
    const candidates: ProjectDiscoveryCandidate[] = [];
    for (const entry of [...this.roots.values()].slice(0, MAX_ROOTS)) {
      const key = process.platform === "win32" ? entry.path.toLowerCase() : entry.path;
      let candidateId = [...this.issued.entries()].find(([, issued]) => (process.platform === "win32" ? issued.path.toLowerCase() : issued.path) === key)?.[0];
      if (!candidateId) candidateId = this.issue(entry.path);
      candidates.push({ candidateId, label: entry.label, sources: [...entry.sources].sort(), available: true });
    }
    return candidates;
  }

  addFolder(path: string): ProjectDiscoveryCandidate | null {
    this.add(path, "用户选择");
    let canonical: string;
    try { canonical = realpathSync(path); } catch { return null; }
    const key = process.platform === "win32" ? canonical.toLowerCase() : canonical;
    const entry = this.roots.get(key);
    if (!entry) return null;
    const candidateId = this.issue(entry.path);
    return { candidateId, label: entry.label, sources: [...entry.sources].sort(), available: true };
  }

  pathFor(candidateId: string): string | null {
    if (typeof candidateId !== "string") return null;
    const issued = this.issued.get(candidateId);
    if (!issued || issued.expiresAt <= Date.now()) { this.issued.delete(candidateId); return null; }
    return issued.path;
  }

  labelFor(candidateId: string): string | null {
    const path = this.pathFor(candidateId);
    if (!path) return null;
    return [...this.roots.values()].find((entry) => (process.platform === "win32" ? entry.path.toLowerCase() === path.toLowerCase() : entry.path === path))?.label ?? null;
  }

  forget(candidateId: string): void { this.issued.delete(candidateId); }
  reset(): void { this.roots.clear(); this.issued.clear(); }
  private rootsHasPath(path: string): boolean {
    try { return this.roots.has(process.platform === "win32" ? realpathSync(path).toLowerCase() : realpathSync(path)); } catch { return false; }
  }
}
