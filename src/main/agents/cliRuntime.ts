import { execFile, spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const RESOLVE_TIMEOUT_MS = 1_500;
const WRAPPER_MAX_BYTES = 32 * 1024;
const DEFAULT_OUTPUT_MAX_BYTES = 2 * 1024 * 1024;

export interface ResolvedAgentCommand {
  file: string;
  prefixArgs: string[];
}

export interface AgentCommandResult {
  stdout: string;
  stderr: string;
}

export interface AgentCommandOptions {
  cwd?: string;
  timeoutMs: number;
  maxOutputBytes?: number;
  /** Separate stderr retention cap; defaults to maxOutputBytes. */
  maxStderrBytes?: number;
  stdinText?: string;
  /** Per-child environment overrides; the Main process environment is never mutated. */
  envOverrides?: NodeJS.ProcessEnv;
  /** Receives complete stdout lines without requiring the caller to buffer stdout. */
  onStdoutLine?: (line: string) => void;
  /** Streaming mode: only count stdout bytes, never retain them in the result. */
  captureStdout?: boolean;
}

export interface CommandResolutionOptions {
  platform?: NodeJS.Platform;
  /** Test seam. Production resolves PATH entries with where.exe. */
  candidates?: readonly string[];
}

function missingCommand(message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code: "ENOENT" });
}

function readWrapper(file: string): string | null {
  try {
    return readFileSync(file, { encoding: "utf8", flag: "r" }).slice(0, WRAPPER_MAX_BYTES);
  } catch {
    return null;
  }
}

function hasNodeOrBunShebang(file: string): boolean {
  try {
    const line = readFileSync(file, { encoding: "utf8", flag: "r" }).slice(0, 256).split(/\r?\n/, 1)[0];
    if (!line.startsWith("#!")) return false;
    return /(?:^|[\\/\s])(?:env(?:\s+-S)?\s+)?(?:node|bun)(?:\.exe)?(?:\s|$)/i.test(line.slice(2).trim());
  } catch {
    return false;
  }
}

function wrapperRelativePath(value: string, wrapperFile: string): string {
  const normalized = value
    .replace(/^['"]|['"]$/g, "")
    .replace(/%~?dp0%/gi, "")
    .replace(/\$basedir/gi, "")
    .replace(/[\\/]+/g, "\\")
    .replace(/^\\+/, "");
  return resolve(dirname(wrapperFile), normalized);
}

function resolvePackageWrapper(wrapperFile: string): ResolvedAgentCommand | null {
  const text = readWrapper(wrapperFile);
  if (!text) return null;
  const prefix = "(?:%~?dp0%|\\$basedir)";
  const runtimeMatch = text.match(new RegExp("['\\\"]?" + prefix + "[\\\\/]((?:node|bun)(?:\\.exe)?)(?![A-Za-z0-9_.-])[ '\\\"]?", "i"));
  const scriptMatch = text.match(new RegExp(prefix + "[\\\\/](node_modules[\\\\/][^'\\\"\\r\\n]+?)(?=['\\\"]|\\s+(?:%\\*|\\$args)|\\s*$)", "i"));
  if (runtimeMatch && scriptMatch) {
    const scriptParts = scriptMatch[1].split(/[\\/]+/);
    if (scriptParts[0]?.toLowerCase() !== "node_modules" || scriptParts.length < 2 || scriptParts.some((part) => part === "." || part === "..")) return null;
    const script = wrapperRelativePath(scriptMatch[1], wrapperFile);
    const nodeModulesRoot = resolve(dirname(wrapperFile), "node_modules");
    const scriptFromModules = relative(nodeModulesRoot, script);
    if (!scriptFromModules || isAbsolute(scriptFromModules) || scriptFromModules === ".." || scriptFromModules.startsWith(".." + sep)) return null;
    if (!existsSync(script)) return null;
    const scriptExtension = extname(script).toLowerCase();
    if (![".js", ".mjs", ".cjs", ".ts", ".tsx"].includes(scriptExtension)
      && (scriptExtension !== "" || !hasNodeOrBunShebang(script))) return null;
    const localRuntime = wrapperRelativePath(runtimeMatch[1], wrapperFile);
    if (existsSync(localRuntime)) return { file: localRuntime, prefixArgs: [script] };
    const runtimeName = runtimeMatch[1].toLowerCase().replace(/\.exe$/, "");
    return { file: runtimeName, prefixArgs: [script] };
  }
  const executableMatch = text.match(new RegExp("['\\\"]?" + prefix + "[\\\\/](node_modules[\\\\/][^'\\\"\\r\\n]+?\\.(?:exe|com))['\\\"]?", "i"));
  if (executableMatch) {
    const file = wrapperRelativePath(executableMatch[1], wrapperFile);
    const pathParts = executableMatch[1].split(/[\\/]+/);
    const nodeModulesRoot = resolve(dirname(wrapperFile), "node_modules");
    const relativeTarget = relative(nodeModulesRoot, file);
    if (pathParts[0]?.toLowerCase() !== "node_modules"
      || pathParts.some((part) => part === "." || part === "..")
      || !relativeTarget
      || isAbsolute(relativeTarget)
      || relativeTarget === ".."
      || relativeTarget.startsWith(".." + sep)
      || !existsSync(file)) return null;
    if (extname(file).toLowerCase() === ".exe" && !isPeExecutable(file)) return null;
    return { file, prefixArgs: [] };
  }
  return null;
}

function isPeExecutable(file: string): boolean {
  let descriptor: number | null = null;
  try {
    descriptor = openSync(file, "r");
    const header = Buffer.alloc(2);
    return readSync(descriptor, header, 0, header.length, 0) === 2 && header.toString("ascii") === "MZ";
  } catch {
    return false;
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

async function whereCandidates(command: string): Promise<string[]> {
  const names = extname(command)
    ? [command]
    : [command, ...[".exe", ".com", ".cmd", ".bat", ".ps1"].map((suffix) => command + suffix)];
  // where accepts multiple patterns in order. Missing extensions go to stderr.
  try {
    const result = await execFileAsync("where.exe", names, {
      timeout: RESOLVE_TIMEOUT_MS,
      windowsHide: true,
      shell: false,
      encoding: "buffer",
      maxBuffer: WRAPPER_MAX_BYTES * names.length,
    });
    // On Chinese Windows where.exe can emit CP936 even with redirected stdout.
    const utf8 = result.stdout.toString("utf8");
    const output = utf8.includes("\uFFFD") ? new TextDecoder("gbk").decode(result.stdout) : utf8;
    const paths = output.split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
    return [...new Set(paths)].filter((file) => isAbsolute(file) && existsSync(file));
  } catch {
    return [];
  }
}

/** Resolve npm/Bun wrappers to their real runtime and entry script. */
export async function resolveAgentCommand(
  command: string,
  options: CommandResolutionOptions = {},
): Promise<ResolvedAgentCommand> {
  const trimmed = command.trim();
  if (!trimmed) throw missingCommand("Agent command is empty");
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") return { file: trimmed, prefixArgs: [] };

  const requestedExt = extname(trimmed).toLowerCase();
  if (requestedExt === ".exe" || requestedExt === ".com") return { file: trimmed, prefixArgs: [] };
  const candidates = options.candidates
    ? [...options.candidates]
    : isAbsolute(trimmed) && requestedExt
      ? [trimmed]
      : await whereCandidates(trimmed);
  const rank = (file: string): number => {
    const ext = extname(file).toLowerCase();
    return ext === ".cmd" || ext === ".bat" || ext === ".ps1" ? 0 : ext === ".exe" || ext === ".com" ? 1 : 2;
  };
  const ordered = [...new Set(candidates)].sort((left, right) => rank(left) - rank(right));
  for (const candidate of ordered) {
    const ext = extname(candidate).toLowerCase();
    if (ext === ".exe" || ext === ".com") return { file: candidate, prefixArgs: [] };
    if (ext === ".cmd" || ext === ".bat" || ext === ".ps1") {
      const target = resolvePackageWrapper(candidate);
      if (target) return target;
      continue;
    }
    if (existsSync(candidate) && isPeExecutable(candidate)) return { file: candidate, prefixArgs: [] };
  }
  if (ordered.length === 0 && !isAbsolute(trimmed)) return { file: trimmed, prefixArgs: [] };
  throw missingCommand("Agent command is missing or uses an unsupported Windows CLI shim");
}

async function stopProcessTree(child: ReturnType<typeof spawn>): Promise<void> {
  if (!child.pid) return;
  if (process.platform === "win32") {
    try {
      await new Promise<void>((resolveStop) => {
        const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
          windowsHide: true,
          shell: false,
          stdio: "ignore",
        });
        let settled = false;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolveStop();
        };
        const timer = setTimeout(() => {
          killer.kill();
          finish();
        }, 3_000);
        killer.once("error", finish);
        killer.once("close", finish);
      });
    } catch {
      // Fall through to direct-child termination after the tree attempt.
    }
  }
  try {
    child.kill();
  } catch {
    // The process may already have exited.
  }
}

/** Run one bounded CLI invocation without putting task text in a shell command. */
export function runAgentCommand(
  target: ResolvedAgentCommand,
  args: readonly string[],
  options: AgentCommandOptions & { outputGraceMs?: number },
): Promise<AgentCommandResult> {
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_OUTPUT_MAX_BYTES;
  const maxStderrBytes = options.maxStderrBytes ?? maxOutputBytes;
  const env = mergeEnvironmentOverrides(options.envOverrides);
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(target.file, [...target.prefixArgs, ...args], {
      cwd: options.cwd,
      ...(env ? { env } : {}),
      windowsHide: true,
      shell: false,
      stdio: [options.stdinText === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stdoutBytes = 0;
    let lineBuffer = "";
    let stderr = "";
    let settled = false;
    let terminationRequested = false;
    let outputGraceTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (outputGraceTimer) clearTimeout(outputGraceTimer);
      if (error) {
        const annotated = error as Error & { stdout?: string; stderr?: string };
        annotated.stdout = stdout;
        annotated.stderr = stderr;
        rejectPromise(annotated);
      } else {
        resolvePromise({ stdout, stderr });
      }
    };
    const terminateWith = (error?: Error): void => {
      if (settled || terminationRequested) return;
      terminationRequested = true;
      clearTimeout(timer);
      if (outputGraceTimer) clearTimeout(outputGraceTimer);
      child.stdout?.pause();
      child.stderr?.pause();
      void stopProcessTree(child).finally(() => finish(error));
    };
    const timer = setTimeout(() => {
      terminateWith(Object.assign(new Error("Agent CLI request timed out"), { code: "ETIMEDOUT" }));
    }, options.timeoutMs);

    const onOutput = (): void => {
      if (options.outputGraceMs === undefined || outputGraceTimer) return;
      outputGraceTimer = setTimeout(() => {
        terminateWith();
      }, options.outputGraceMs);
    };
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    const captureStdout = options.captureStdout !== false;
    child.stdout?.on("data", (chunk: Buffer | string) => {
      const value = chunk.toString();
      stdoutBytes += Buffer.byteLength(value);
      if (stdoutBytes > maxOutputBytes) {
        terminateWith(Object.assign(new Error("Agent CLI stdout exceeded the output limit"), { code: "EOUTPUT" }));
        return;
      }
      if (captureStdout) stdout += value;
      if (options.onStdoutLine) {
        lineBuffer += value;
        let newline = lineBuffer.indexOf("\n");
        while (newline >= 0) {
          const line = lineBuffer.slice(0, newline).replace(/\r$/, "");
          lineBuffer = lineBuffer.slice(newline + 1);
          if (line.trim()) {
            try {
              options.onStdoutLine(line);
            } catch {
              // A projection callback must not break the CLI stream.
            }
          }
          newline = lineBuffer.indexOf("\n");
        }
      }
      if (value.trim()) onOutput();
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      const value = chunk.toString();
      if (Buffer.byteLength(stderr) + Buffer.byteLength(value) > maxStderrBytes) {
        terminateWith(Object.assign(new Error("Agent CLI stderr exceeded the output limit"), { code: "EOUTPUT" }));
        return;
      }
      stderr += value;
    });
    child.stdin?.on("error", () => undefined);
    child.once("error", (error) => {
      if (!terminationRequested) finish(error instanceof Error ? error : new Error(String(error)));
    });
    child.once("close", (code, signal) => {
      if (terminationRequested) return;
      if (options.onStdoutLine && lineBuffer.trim()) {
        try {
          options.onStdoutLine(lineBuffer.replace(/\r$/, ""));
        } catch {
          // Ignore a malformed trailing projection line.
        }
      }
      lineBuffer = "";
      if (code === 0) finish();
      else finish(Object.assign(new Error("Agent CLI exited with " + (signal ?? "code " + (code ?? "unknown"))), { code: "EXIT_" + (code ?? signal ?? "unknown") }));
    });
    if (options.stdinText !== undefined) child.stdin?.end(options.stdinText);
  });
}

function mergeEnvironmentOverrides(overrides: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv | undefined {
  if (!overrides) return undefined;
  const merged = { ...process.env };
  const caseInsensitive = process.platform === "win32";
  for (const [key, value] of Object.entries(overrides)) {
    // `undefined` means no override; it must not erase an inherited value.
    if (value === undefined) continue;
    if (caseInsensitive) {
      for (const inheritedKey of Object.keys(merged)) {
        if (inheritedKey.toLowerCase() === key.toLowerCase() && inheritedKey !== key) delete merged[inheritedKey];
      }
    }
    merged[key] = value;
  }
  return merged;
}

export function runVersionProbe(
  target: ResolvedAgentCommand,
  args: readonly string[],
  options: { cwd?: string; timeoutMs: number },
): Promise<AgentCommandResult> {
  return runAgentCommand(target, args, {
    cwd: options.cwd,
    timeoutMs: options.timeoutMs,
    maxOutputBytes: WRAPPER_MAX_BYTES,
    outputGraceMs: 120,
  });
}
