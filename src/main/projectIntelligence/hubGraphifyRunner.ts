import { spawn } from "node:child_process";
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";
import { terminateOwnedChildProcess } from "../processCleanup";
import { readHubGraph, type GraphResult } from "./hubGraph";
import { readHubLocalFiles } from "./localContentInventory";

const ANALYSIS_TIMEOUT_MS = 25_000;
const active = new Map<string, Promise<GraphResult | null>>();

function resolveGraphify(root: string): string | null {
  const filename = process.platform === "win32" ? "graphify.exe" : "graphify";
  const directories = [...(process.env.PATH ?? "").split(delimiter), join(homedir(), ".local", "bin")];
  for (const directory of directories) {
    if (!isAbsolute(directory)) continue;
    try {
      const executable = realpathSync(join(directory, filename));
      const ref = relative(root, executable);
      if (!ref || !isAbsolute(ref) && ref !== ".." && !ref.startsWith(`..${sep}`)) continue;
      if (!statSync(executable).isFile()) continue;
      accessSync(executable, constants.X_OK);
      return executable;
    } catch { /* check the next installed location */ }
  }
  return null;
}

function extractGraph(executable: string, input: string, workspace: string): Promise<boolean> {
  const env: NodeJS.ProcessEnv = {
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    PATH: (process.env.PATH ?? "").split(delimiter).filter(isAbsolute).join(delimiter),
    HOME: workspace,
    USERPROFILE: workspace,
    TMP: workspace,
    TEMP: workspace,
    PYTHONNOUSERSITE: "1",
    PYTHONUTF8: "1",
  };
  return new Promise((resolve) => {
    const child = spawn(executable, ["extract", input, "--out", workspace, "--code-only", "--max-workers", "1"], {
      cwd: workspace, env, shell: false, windowsHide: true, stdio: "ignore",
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void terminateOwnedChildProcess(child, "Project Hub Graphify").finally(() => resolve(false));
    }, ANALYSIS_TIMEOUT_MS);
    child.once("error", () => { clearTimeout(timer); resolve(false); });
    child.once("close", (code) => { clearTimeout(timer); if (!timedOut) resolve(code === 0); });
  });
}

async function runGraphify(root: string): Promise<GraphResult | null> {
  const executable = resolveGraphify(root);
  if (!executable) return null;
  const files = readHubLocalFiles(root);
  if (!files.length) return null;
  const workspace = await mkdtemp(join(tmpdir(), "petomoko-hub-graphify-"));
  try {
    const input = join(workspace, "sources");
    for (const { path, bytes } of files) {
      const destination = join(input, path);
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, bytes, { flag: "wx" });
    }
    if (!await extractGraph(executable, input, workspace)) return null;
    const graph = readHubGraph(input, { artifactRoot: workspace });
    return graph.status === "available" ? graph : null;
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 2 });
  }
}

/** Analyse a bounded copy of local files. The service rechecks snapshot hashes before publishing. */
export function generateHubGraph(root: string): Promise<GraphResult | null> {
  const key = process.platform === "win32" ? root.toLowerCase() : root;
  const existing = active.get(key);
  if (existing) return existing;
  const operation = runGraphify(root).catch(() => null).finally(() => active.delete(key));
  active.set(key, operation);
  return operation;
}
