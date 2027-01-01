import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname as pathDirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseCommandArgs } from "../agents/command";
import { resolveAgentCommand, type ResolvedAgentCommand } from "./agents/cliRuntime";
import type { BalanceQuotaEntry } from "./balanceQuota";

export interface DshHarnessWalletRuntime {
  command: string;
  args: string;
  workingDirectory: string;
  credentialGeneration: string;
}

interface DshWalletSdk {
  Context: new () => Record<string, unknown> & { fiber: { dispose(): void | Promise<void> } };
  PlatformAccount: new (ctx: Record<string, unknown>, config: Record<string, unknown>) => {
    getBalance(client: Record<string, unknown>): Promise<unknown>;
  };
  credentialKey: (scope: string, id: string) => string;
  parseCredentialsDocument: (text: string, filename: string) => { records: Map<string, unknown> };
  resolveCredentialPath: (dshHome: string) => string;
  resolveDshHome: (configured?: string, env?: NodeJS.ProcessEnv) => string;
}

export class DshHarnessWalletError extends Error {
  public constructor(public readonly kind: "unsupported" | "authentication" | "timeout" | "network" | "invalid") {
    super(`DeepSeek Harness wallet ${kind}`);
    this.name = "DshHarnessWalletError";
  }
}

function explicitProfile(args: readonly string[]): string | null {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === "--profile" || arg === "-P") return args[index + 1]?.trim() || "";
    if (arg.startsWith("--profile=")) return arg.slice("--profile=".length).trim();
  }
  return null;
}

export function isSupportedDshWalletArgs(configuredArgs: string): boolean {
  const args = parseCommandArgs(configuredArgs);
  if (args.some((arg) => ["--patch", "--home", "--dsh-home", "--config"].includes(arg) || arg.startsWith("--patch=") || arg.startsWith("--home=") || arg.startsWith("--dsh-home=") || arg.startsWith("--config="))) return false;
  const profile = explicitProfile(args);
  if (profile !== null && profile !== "headless") return false;
  const first = args.find((arg) => !arg.startsWith("-"));
  return first === undefined || first === "headless";
}

export function dshWalletTargetIdentity(target: DshHarnessWalletRuntime, dshHome = process.env.DSH_HOME ?? ""): string {
  const identity = [target.command, target.args, target.workingDirectory, dshHome, target.credentialGeneration];
  return createHash("sha256").update(JSON.stringify(identity), "utf8").digest("hex");
}

function resolvedDshHome(env: NodeJS.ProcessEnv): string {
  const configuredHome = env.DSH_HOME ?? "";
  const hasConfiguredHome = configuredHome.trim().length > 0;
  const expandedHome = configuredHome === "~"
    ? homedir()
    : configuredHome.startsWith("~/") || configuredHome.startsWith("~\\")
      ? join(homedir(), configuredHome.slice(2))
      : hasConfiguredHome ? configuredHome : join(homedir(), ".dsh");
  return resolve(expandedHome);
}

/** Hash the active credential and account-source patches only in memory. */
export function currentDshWalletGeneration(env: NodeJS.ProcessEnv = process.env): string {
  const home = resolvedDshHome(env);
  const files = [".credentials.yaml", "cordis.patch.yml", join("profiles", "headless", "cordis.patch.yml")];
  const hash = createHash("sha256").update(home, "utf8");
  for (const filename of files) {
    hash.update("\0").update(filename, "utf8").update("\0");
    try {
      hash.update("present\0").update(readFileSync(join(home, filename)));
    } catch (error) {
      hash.update((error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unavailable");
    }
  }
  return hash.digest("hex");
}

function assertWalletGeneration(target: DshHarnessWalletRuntime, env: NodeJS.ProcessEnv): void {
  const current = currentDshWalletGeneration(env);
  if (!target.credentialGeneration || target.credentialGeneration !== current) throw new DshHarnessWalletError("unsupported");
}

export function parseDshWalletEntries(value: unknown): BalanceQuotaEntry[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new DshHarnessWalletError("invalid");
  const balance = value as Record<string, unknown>;
  if (balance.status !== "ready" || !Array.isArray(balance.value) || !Array.isArray(balance.bonusWallets)) {
    throw new DshHarnessWalletError("network");
  }
  const entries: BalanceQuotaEntry[] = [];
  const appendWallets = (wallets: unknown[], kind: "normal" | "bonus"): void => {
    for (const [index, walletValue] of wallets.entries()) {
      if (!walletValue || typeof walletValue !== "object" || Array.isArray(walletValue)) throw new DshHarnessWalletError("invalid");
      const wallet = walletValue as Record<string, unknown>;
      const currency = wallet.currency;
      const amountText = wallet.balance;
      if ((currency !== "CNY" && currency !== "USD") || typeof amountText !== "string"
        || !/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(amountText)) throw new DshHarnessWalletError("invalid");
      const amount = Number(amountText);
      if (!Number.isFinite(amount) || amount < 0) throw new DshHarnessWalletError("invalid");
      entries.push({
        id: `dsh-harness-${kind}-${currency.toLowerCase()}-${index}`,
        label: kind === "normal" ? `Harness 充值钱包（${currency}）` : `Harness 赠送钱包（${currency}）`,
        remaining: amount,
        unit: currency,
        trackDailyUsage: false,
        showBalanceMeter: false,
      });
    }
  };
  appendWallets(balance.value, "normal");
  appendWallets(balance.bonusWallets, "bonus");
  return entries;
}

function findDshPackageRoot(target: ResolvedAgentCommand): string | null {
  for (const candidate of [target.prefixArgs[0], target.file]) {
    if (!candidate || !isAbsolute(candidate)) continue;
    let current = resolve(candidate);
    try { if (!existsSync(current) || !statSync(current).isDirectory()) current = pathDirname(current); } catch { current = pathDirname(current); }
    for (let depth = 0; depth < 14; depth += 1) {
      const manifest = join(current, "package.json");
      try {
        const parsed = JSON.parse(readFileSync(manifest, "utf8")) as { name?: unknown };
        if (parsed.name === "@deepseek-ai/dsh") return current;
      } catch { /* walk only through the resolved shim's package ancestors */ }
      const parent = pathDirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return null;
}

async function loadDshSdk(packageRoot: string): Promise<DshWalletSdk> {
  const requireFromDsh = createRequire(join(packageRoot, "package.json"));
  const importExport = async (name: string): Promise<Record<string, unknown>> => {
    const modulePath = requireFromDsh.resolve(name);
    const nativeImport = new Function("url", "return import(url)") as (url: string) => Promise<Record<string, unknown>>;
    return nativeImport(pathToFileURL(modulePath).href);
  };
  const [cordis, credentials, localCredentials, account] = await Promise.all([
    importExport("@deepseek-ai/cordis"),
    importExport("@deepseek-ai/dsh-credentials"),
    importExport("@deepseek-ai/dsh-credentials-local"),
    importExport("@deepseek-ai/dsh-deepseek-account-platform"),
  ]);
  const homePaths = await importExport("@deepseek-ai/dsh-home-paths");
  const Context = cordis.Context as DshWalletSdk["Context"] | undefined;
  const PlatformAccount = account.PlatformAccount as DshWalletSdk["PlatformAccount"] | undefined;
  const credentialKey = credentials.credentialKey as DshWalletSdk["credentialKey"] | undefined;
  const parseCredentialsDocument = localCredentials.parseCredentialsDocument as DshWalletSdk["parseCredentialsDocument"] | undefined;
  const resolveSpec = localCredentials.resolveSpec as ((config: { dshHome: string; watch: false }) => { filename: string }) | undefined;
  const resolveDshHome = homePaths.resolveDshHome as DshWalletSdk["resolveDshHome"] | undefined;
  if (!Context || !PlatformAccount || !credentialKey || !parseCredentialsDocument || !resolveSpec || !resolveDshHome) {
    throw new DshHarnessWalletError("unsupported");
  }
  return {
    Context,
    PlatformAccount,
    credentialKey,
    parseCredentialsDocument,
    resolveCredentialPath: (dshHome) => resolveSpec({ dshHome, watch: false }).filename,
    resolveDshHome,
  };
}

function validateAccountPatchFiles(dshHome: string, args: readonly string[]): void {
  const paths = [join(dshHome, "cordis.patch.yml"), join(dshHome, "profiles", "headless", "cordis.patch.yml")];
  for (const path of paths) {
    try {
      const patch = readFileSync(path, "utf8");
      // The wallet query uses the fixed official origin and the official
      // CredentialStore path. A profile patch that touches either boundary is
      // not evaluated for a balance query; unrelated profile patches may stay.
      if (/deepseek-account|credential|platformorigin|\.credentials\.yaml|dsh[_ -]?home/i.test(patch)) {
        throw new DshHarnessWalletError("unsupported");
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") throw error instanceof DshHarnessWalletError ? error : new DshHarnessWalletError("unsupported");
    }
  }
  const argsPatch = args.flatMap((arg, index) => arg === "--patch" ? [args[index + 1] ?? ""] : arg.startsWith("--patch=") ? [arg.slice(8)] : []);
  if (argsPatch.length > 0) throw new DshHarnessWalletError("unsupported");
}

function credentialFingerprint(record: unknown): string {
  if (!record || typeof record !== "object") return "";
  const value = record as { kind?: unknown; payload?: { token?: unknown; issuer?: unknown } };
  if (value.kind !== "grant" || typeof value.payload?.token !== "string" || typeof value.payload.issuer !== "string") return "";
  return createHash("sha256").update(`${value.payload.issuer}\0${value.payload.token}`, "utf8").digest("hex");
}

export async function queryDshHarnessWallet(
  target: DshHarnessWalletRuntime,
  signal: AbortSignal,
  resolvedCommand?: ResolvedAgentCommand,
  sdkLoader = loadDshSdk,
  env: NodeJS.ProcessEnv = process.env,
): Promise<BalanceQuotaEntry[]> {
  if (!isSupportedDshWalletArgs(target.args)) throw new DshHarnessWalletError("unsupported");
  assertWalletGeneration(target, env);
  if (signal.aborted) throw new DshHarnessWalletError("timeout");
  const resolved = resolvedCommand ?? await resolveAgentCommand(target.command || "dsh");
  const packageRoot = findDshPackageRoot(resolved);
  if (!packageRoot) throw new DshHarnessWalletError("unsupported");
  const sdk = await sdkLoader(packageRoot);
  const dshHome = sdk.resolveDshHome(undefined, env);
  validateAccountPatchFiles(dshHome, parseCommandArgs(target.args));
  const credentialPath = sdk.resolveCredentialPath(dshHome);
  const credentialsFile = (): { records: Map<string, unknown> } => {
    try {
      const raw = readFileSync(credentialPath, "utf8");
      return sdk.parseCredentialsDocument(raw, ".credentials.yaml");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { records: new Map() };
      throw new DshHarnessWalletError("invalid");
    }
  };
  const key = sdk.credentialKey("deepseek-account-platform", "default");
  const readGrant = (): unknown => credentialsFile().records.get(key);
  const firstGrant = readGrant();
  const firstFingerprint = credentialFingerprint(firstGrant);
  if (!firstFingerprint) throw new DshHarnessWalletError("authentication");
  const payload = (firstGrant as { payload?: { issuer?: unknown } }).payload;
  if (payload?.issuer !== "https://platform.deepseek.com") throw new DshHarnessWalletError("authentication");

  const ctx = new sdk.Context();
  const readOnlyCredentials = {
    readRecord: async (recordKey: string) => credentialsFile().records.get(recordKey),
    deleteRecord: async () => { throw Object.assign(new Error("Read-only credential query"), { code: "EREADONLY" }); },
    modifyRecord: async () => { throw Object.assign(new Error("Read-only credential query"), { code: "EREADONLY" }); },
    set: async () => { throw Object.assign(new Error("Read-only credential query"), { code: "EREADONLY" }); },
    unset: async () => { throw Object.assign(new Error("Read-only credential query"), { code: "EREADONLY" }); },
  };
  ctx.credentials = readOnlyCredentials;
  ctx.authorization = { registerFlow: () => undefined };
  let primaryError: unknown;
  try {
    if (signal.aborted) throw new DshHarnessWalletError("timeout");
    const account = new sdk.PlatformAccount(ctx, {
      platformOrigin: "https://platform.deepseek.com",
      desktopPlatform: process.platform === "win32" ? "win32" : null,
      requestTimeoutMs: 15_000,
      balanceTimeoutMs: 15_000,
    });
    const balancePromise = account.getBalance({
      version: "1",
      locale: "zh-CN",
      timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
    });
    let abortListener: (() => void) | undefined;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      abortListener = () => reject(new DshHarnessWalletError("timeout"));
      signal.addEventListener("abort", abortListener, { once: true });
      if (signal.aborted) abortListener();
    });
    let result: unknown;
    try {
      result = await Promise.race([balancePromise, abortPromise]);
    } finally {
      if (abortListener) signal.removeEventListener("abort", abortListener);
    }
    if (signal.aborted) throw new DshHarnessWalletError("timeout");
    assertWalletGeneration(target, env);
    const currentFingerprint = credentialFingerprint(readGrant());
    if (!currentFingerprint || currentFingerprint !== firstFingerprint) throw new DshHarnessWalletError("authentication");
    if (result === null) throw new DshHarnessWalletError("authentication");
    const entries = parseDshWalletEntries(result);
    if (entries.length === 0) throw new DshHarnessWalletError("invalid");
    assertWalletGeneration(target, env);
    return entries;
  } catch (error) {
    const mapped = signal.aborted
      ? new DshHarnessWalletError("timeout")
      : error instanceof DshHarnessWalletError
        ? error
        : (error as NodeJS.ErrnoException).code === "EREADONLY"
          ? new DshHarnessWalletError("authentication")
          : new DshHarnessWalletError("network");
    primaryError = mapped;
    throw mapped;
  } finally {
    try {
      await Promise.resolve(ctx.fiber.dispose());
    } catch {
      if (!primaryError) throw new DshHarnessWalletError("network");
    }
  }
}
