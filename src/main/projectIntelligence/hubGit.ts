import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { resolve, relative, sep } from "node:path";
import type { HubCommit, HubFileChange, HubGitSummary } from "./hubTypes";
const exec = promisify(execFile);
const baseArgs = ["-c", "core.hooksPath=NUL", "-c", "core.fsmonitor=false", "-c", "diff.external=", "-c", "diff.renames=true", "-c", "pager.diff=cat", "-c", "pager.status=false"];
function cleanEnv(): NodeJS.ProcessEnv { const env = { ...process.env }; for (const key of Object.keys(env)) if (/^GIT_(CONFIG|DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)/i.test(key)) delete env[key]; env.GIT_OPTIONAL_LOCKS = "0"; env.GIT_PAGER = "cat"; env.GIT_CONFIG_NOSYSTEM = "1"; env.GIT_CONFIG_GLOBAL = "NUL"; return env; }
async function run(root: string, args: string[], allowFailure = false): Promise<Buffer> {
  try { const result = await exec("git", [...baseArgs, ...args], { cwd: root, windowsHide: true, timeout: 12000, maxBuffer: 4 * 1024 * 1024, encoding: "buffer", env: cleanEnv() }); return Buffer.from(result.stdout as unknown as Buffer); }
  catch (error) { if (allowFailure) return Buffer.from((error as { stdout?: Buffer }).stdout ?? ""); throw error; }
}
const text = (v: Buffer) => v.toString("utf8");
/** One child process for a whole batch; `execFile` cannot feed stdin. */
function runWithInput(root: string, args: string[], input: string): Promise<Buffer> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("git", [...baseArgs, ...args], { cwd: root, windowsHide: true, env: cleanEnv(), stdio: ["pipe", "pipe", "ignore"] });
    const chunks: Buffer[] = []; let size = 0, settled = false;
    const finish = (error: Error | null): void => { if (settled) return; settled = true; clearTimeout(timer); error ? rejectPromise(error) : resolvePromise(Buffer.concat(chunks)); };
    const timer = setTimeout(() => { child.kill(); finish(new Error("git-timeout")); }, 12000);
    child.stdout.on("data", (chunk: Buffer) => { size += chunk.length; if (size > 8 * 1024 * 1024) { child.kill(); finish(new Error("git-output-limit")); return; } chunks.push(chunk); });
    child.on("error", () => finish(new Error("git-spawn-failed")));
    child.on("close", (code) => finish(code === 0 ? null : new Error("git-failed")));
    child.stdin.on("error", () => undefined);
    child.stdin.end(input, "utf8");
  });
}
/**
 * Resolve every historical blob id in a single `git cat-file --batch-check` run.
 * One process per changed file made a dirty worktree take tens of seconds.
 */
async function blobHashesAt(root: string, rev: string, paths: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(paths.filter((path) => path && !/[\r\n]/u.test(path)))];
  if (!unique.length) return new Map();
  try {
    const output = text(await runWithInput(root, ["cat-file", "--batch-check"], `${unique.map((path) => `${rev}:${path}`).join("\n")}\n`));
    const lines = output.split("\n"); const result = new Map<string, string>();
    for (let index = 0; index < unique.length; index++) {
      const match = /^([a-f0-9]{40,64}) blob \d+$/u.exec((lines[index] ?? "").trim());
      if (match) result.set(unique[index], `git-blob:${match[1]}`);
    }
    return result;
  } catch { return new Map(); }
}
function inside(root: string, path: string): string | null { try { const joined = resolve(root, path); if (joined !== root && !joined.startsWith(`${root}${sep}`)) return null; if (!existsSync(joined)) return null; const actual = realpathSync(joined), rel = relative(root, actual); if (rel === ".." || rel.startsWith(`..${sep}`)) return null; return actual; } catch { return null; } }
function parseNameStatus(bytes: Buffer, files: HubFileChange[]): void {
  const tokens = text(bytes).split("\0").filter(Boolean);
  for (let i = 0; i < tokens.length;) { const statusToken = tokens[i++]; const code = statusToken[0]; const rename = code === "R" || code === "C"; const from = tokens[i++] ?? ""; const to = rename ? (tokens[i++] ?? "") : from; const status = code === "A" ? "added" : code === "D" ? "deleted" : code === "R" ? "renamed" : code === "C" ? "copied" : code === "M" || code === "T" ? "modified" : "unknown"; files.push({ path: to, previousPath: rename ? from : null, status, beforeHash: null, afterHash: null }); }
}
export interface GitObservation { summary: HubGitSummary; paths: string[]; files: HubFileChange[]; commits: HubCommit[]; historyUncertain: boolean; }
/** Bounded read-only Git inventory with byte-sensitive worktree fingerprints and commit-range changes. */
export async function observeGit(rootPath: string, previous: { head: string | null; fingerprint: string | null; branch: string | null } = { head: null, fingerprint: null, branch: null }, now = new Date().toISOString()): Promise<GitObservation> {
  const empty: HubGitSummary = { available: false, head: null, branch: null, upstream: null, ahead: 0, behind: 0, changed: 0, added: 0, deleted: 0, renamed: 0, resetOrRewrite: false, fingerprint: null, observedAt: now };
  try {
    const root = realpathSync(resolve(rootPath)); if (!lstatSync(root).isDirectory()) throw new Error("not-directory");
    await run(root, ["rev-parse", "--show-toplevel"]);
    const head = text(await run(root, ["rev-parse", "--verify", "HEAD"], true)).trim() || null;
    const branch = text(await run(root, ["symbolic-ref", "--quiet", "--short", "HEAD"], true)).trim() || "(detached)";
    const upstream = text(await run(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], true)).trim() || null;
    const statusBytes = await run(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--renames"]); const indexBytes = await run(root, ["diff", "--cached", "--raw", "-z", "--no-abbrev", "--no-ext-diff", "--no-textconv"]); const statusTokens = text(statusBytes).split("\0").filter(Boolean);
    const files: HubFileChange[] = []; const worktreeFiles: HubFileChange[] = [];
    for (let i = 0; i < statusTokens.length;) { const row = statusTokens[i++], xy = row.slice(0, 2), status = xy.includes("R") ? "renamed" : xy.includes("C") ? "copied" : xy.includes("D") ? "deleted" : xy.includes("A") || xy === "??" ? "added" : "modified"; const path = row.slice(3); const previousPath = status === "renamed" || status === "copied" ? (statusTokens[i++] ?? "") : null; const change = { path, previousPath, status, beforeHash: null, afterHash: null } as HubFileChange; files.push(change); worktreeFiles.push(change); }
    // Commit-range diff is essential: a clean worktree can still have new/deleted/renamed commits.
    if (!previous.head && head && previous.fingerprint !== null) parseNameStatus(await run(root, ["diff-tree", "--no-ext-diff", "--no-textconv", "--root", "--no-commit-id", "--name-status", "-r", "-z", "-M", head, "--"], true), files);
    if (previous.head && head && previous.head !== head) parseNameStatus(await run(root, ["diff", "--no-ext-diff", "--no-textconv", "--name-status", "-z", "-M", previous.head, head, "--"], true), files);
    let resetOrRewrite = false;
    if (previous.head && head && previous.head !== head && previous.branch === branch) {
      const oldObject = text(await run(root, ["rev-parse", "--verify", `${previous.head}^{commit}`], true)).trim();
      const mergeBase = oldObject ? text(await run(root, ["merge-base", previous.head, head], true)).trim() : "";
      resetOrRewrite = !oldObject || mergeBase !== previous.head;
    }
    const unique = new Map<string, HubFileChange>(); for (const f of files) { const key = `${f.status}\0${f.previousPath ?? ""}\0${f.path}`; if (!unique.has(key)) unique.set(key, f); }
    const allFiles = [...unique.values()]; const bounded = allFiles.slice(0, 512); let historyUncertain = allFiles.length > bounded.length;
    const h = createHash("sha256"); h.update(`${head ?? "empty"}\0${branch}\0${statusBytes.toString("base64")}\0${indexBytes.toString("base64")}\0`);
    let readBudget = 0;
    const beforeLookups: Array<{ change: HubFileChange; path: string }> = [];
    for (const f of bounded) {
      const target = inside(root, f.path);
      if (target) { try { const info = lstatSync(target); if (info.isFile() && info.size <= 2 * 1024 * 1024 && readBudget + info.size <= 8 * 1024 * 1024) { const bytes = readFileSync(target); readBudget += bytes.length; f.afterHash = createHash("sha256").update(bytes).digest("hex"); } else if (info.isFile()) historyUncertain = true; } catch { /* unreadable is represented by null */ } }
      if ((f.status === "deleted" || f.status === "renamed" || f.status === "modified") && (previous.head || head)) beforeLookups.push({ change: f, path: f.previousPath ?? f.path });
      if (worktreeFiles.includes(f)) h.update(`${f.status}\0${f.previousPath ?? ""}\0${f.path}\0${f.afterHash ?? ""}\0`);
    }
    if (beforeLookups.length) { const hashes = await blobHashesAt(root, previous.head ?? head!, beforeLookups.map((entry) => entry.path)); for (const entry of beforeLookups) { const digest = hashes.get(entry.path); if (digest) entry.change.beforeHash = digest; } }
    let ahead = 0, behind = 0; if (upstream) { const parts = text(await run(root, ["rev-list", "--left-right", "--count", `HEAD...${upstream}`], true)).trim().split(/\s+/); ahead = Number(parts[0]) || 0; behind = Number(parts[1]) || 0; }
    const historyOutput = head && previous.head !== head ? text(await run(root, ["log", "--max-count=100", "--format=%H%x00%P%x00%cI", ...(previous.head ? [`${previous.head}..${head}`] : [head])], true)) : "";
    const commits: HubCommit[] = historyOutput.split(/\r?\n/).filter(Boolean).slice(0, 100).flatMap((line) => { const [id, parents, committedAt] = line.split("\0"); return /^[a-f0-9]{40,64}$/.test(id ?? "") && Number.isFinite(Date.parse(committedAt ?? "")) ? [{ id, parents: (parents ?? "").split(" ").filter((x) => /^[a-f0-9]{40,64}$/.test(x)), committedAt: new Date(committedAt).toISOString() }] : []; });
    const oldObject = previous.head ? text(await run(root, ["rev-parse", "--verify", `${previous.head}^{commit}`], true)).trim() : null; historyUncertain ||= !!previous.head && !oldObject || commits.length === 100;
    const count = (x: HubFileChange["status"]) => bounded.filter((f) => f.status === x).length;
    return { summary: { ...empty, available: true, head, branch, upstream, ahead, behind, changed: count("modified"), added: count("added"), deleted: count("deleted"), renamed: count("renamed"), resetOrRewrite, fingerprint: h.digest("hex"), observedAt: now }, paths: [...new Set(bounded.flatMap((f) => [f.path, ...(f.previousPath ? [f.previousPath] : [])]))], files: bounded, commits, historyUncertain };
  } catch { return { summary: empty, paths: [], files: [], commits: [], historyUncertain: !!previous.head }; }
}
