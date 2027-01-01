import { lookup } from "node:dns/promises";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";
import { app, net, session } from "electron";
import { getQuickJS } from "quickjs-emscripten";
import { ProxyAgent } from "undici";
import type { AgentProvider } from "../settings/types";
import { createHash, randomUUID } from "node:crypto";
import type { CcSwitchUsageContext } from "./ccSwitch";
import { DshHarnessWalletError, dshWalletTargetIdentity, queryDshHarnessWallet, type DshHarnessWalletRuntime } from "./dshHarnessWallet";

export type BalanceQuotaState = "idle" | "loading" | "success" | "expired" | "stale" | "error" | "unsupported";

export type BalanceQuotaWindowKind = "primary" | "secondary";

export interface BalanceQuotaEntry {
  id: string;
  label: string;
  windowKind?: BalanceQuotaWindowKind;
  durationSeconds?: number;
  remaining?: number;
  total?: number;
  used?: number;
  unit?: string;
  percentage?: number;
  resetAt?: string;
  planName?: string;
  /** Balance observed at the start of the current local day. */
  dayBaseline?: number;
  /** Amount spent so far in the current local day, accumulated from observations. */
  dayUsed?: number;
  dailyUsageKnown?: boolean;
  /** false for non-metered wallets whose changes cannot be attributed to consumption. */
  trackDailyUsage?: boolean;
  /** false for account wallets that have no applicable quota meter. */
  showBalanceMeter?: boolean;
}

export interface BalanceQuotaDisplayEntry {
  id: string;
  label: string;
  windowKind?: BalanceQuotaWindowKind;
  durationSeconds?: number;
  remaining?: number;
  total?: number;
  used?: number;
  unit?: string;
  percentage?: number;
  resetAt?: string;
  dayBaseline?: number;
  dayUsed?: number;
  dailyUsageKnown?: boolean;
  showBalanceMeter?: boolean;
}

export interface BalanceQuotaSnapshot {
  state: BalanceQuotaState;
  entries: BalanceQuotaDisplayEntry[];
  fetchedAt: string | null;
  expiresAt: string | null;
  detail: string;
}

/** Renderer-safe snapshot for one eligible Bot route. */
export interface BalanceQuotaProviderSnapshot {
  /** Ephemeral, non-secret fan-out identity for one exact collection query target. */
  displayGroupId?: string;
  botLabel: string;
  agentName: string;
  providerName: string;
  model: string;
  channelLabels: string[];
  snapshot: BalanceQuotaSnapshot;
}

export interface BalanceQuotaBotRouteDisplay {
  botLabel: string;
  agentName: string;
  providerName: string;
  model: string;
}

export interface BalanceQuotaQueryTarget {
  enabled: boolean;
  botLabel?: string;
  agentId: string;
  agentName: string;
  provider: AgentProvider;
  providerName: string;
  model: string;
  ccSwitchAgentSourceId: string | null;
  ccSwitchApiSourceId: string | null;
  ccSwitchModelId: string | null;
  ccSwitchProfileId: string | null;
  usage: CcSwitchUsageContext | null;
  /** Main-only invocation identity for the official DSH account wallet. */
  dshRuntime?: DshHarnessWalletRuntime;
  /**
   * User-configured minutes between automatic queries, overriding the Provider's own
   * `autoQueryIntervalMinutes`. Absent means follow the Provider, which is the only source
   * that existed before this became configurable — and is absent for most Providers, so
   * nothing refreshed on a timer without it.
   */
  autoQueryIntervalOverrideMinutes?: number;
  /** Generated, renderer-safe source labels. Never use persisted account fields here. */
  channelLabels?: string[];
  /** Per-route display metadata fans out after query identities are deduplicated. */
  botRoutes?: BalanceQuotaBotRouteDisplay[];
}

/** Stable opaque identity for the non-Codex collection; credential values never enter map keys. */
export function balanceQuotaCollectionTargetKey(target: BalanceQuotaQueryTarget): string {
  const usage = target.usage;
  const identity = [
    // Provider selects the built-in implementation (Codex, Claude, or script).
    target.provider,
    target.model,
    target.enabled,
    usage?.app,
    usage?.providerId,
    usage?.providerType,
    usage?.model,
    usage?.baseUrl,
    usage?.apiKey,
    usage?.accessToken,
    usage?.userId,
    usage?.usageEnabled,
    stableJson(usage?.usageScript),
    usage?.usageTemplateType,
    usage?.timeoutSeconds,
    usage?.proxyUrl,
    usage?.proxyUrlInvalid,
    target.dshRuntime ? dshWalletTargetIdentity(target.dshRuntime) : undefined,
  ];
  return createHash("sha256").update(JSON.stringify(identity), "utf8").digest("hex");
}

function stableJson(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => stableJson(entry) ?? "null").join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key]) ?? "null"}`).join(",")}}`;
}

const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_SCRIPT_LENGTH = 64 * 1024;
const MAX_RESPONSE_LENGTH = 1024 * 1024;
const QUICKJS_MEMORY_LIMIT = 8 * 1024 * 1024;
const QUICKJS_STACK_LIMIT = 512 * 1024;
const QUICKJS_CPU_LIMIT_MS = 1_000;
const BUILT_IN_TEMPLATES_WITHOUT_CODE = new Set(["balance", "general", "newapi", "token_plan"]);

function warnQuotaCallbackFailure(stage: "listener" | "collection status"): void {
  // Do not include provider errors, response data, or callback details in logs.
  console.warn(`[BalanceQuota] ${stage} callback failed`);
}

class UnsupportedUsageError extends Error {}

function isUnsupportedQuery(error: unknown): boolean {
  return error instanceof UnsupportedUsageError
    || error instanceof DshHarnessWalletError && error.kind === "unsupported";
}

function text(value: unknown, max = 180): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function rendererQuotaText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  let cleaned = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  cleaned = cleaned
    .replace(/\bBearer\s+[^\s,;]+/gi, "[redacted]")
    .replace(/\b(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|secret|authorization)\s*[:=]\s*[^\s,;]+/gi, "[redacted]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AIza[A-Za-z0-9_-]{30,})\b/g, "[redacted]")
    .replace(/(?:[A-Za-z]:\\(?:Users|Documents and Settings)\\[^\s,;"'<>|]+|\\\\[^\\\s]+\\[^\s,;"'<>|]+|\/(?:Users|home|private|var|tmp)\/[^\s,;"'<>|]+)/gi, "[redacted path]")
    .replace(/\s+/g, " ").trim();
  return cleaned.slice(0, max);
}

function number(value: unknown): number | undefined {
  if (typeof value !== "number" && (typeof value !== "string" || value.trim() === "")) return undefined;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function date(value: unknown): string | undefined {
  const parsed = number(value);
  const result = parsed !== undefined
    ? new Date(parsed < 10_000_000_000 ? parsed * 1000 : parsed)
    : new Date(String(value ?? ""));
  return Number.isFinite(result.getTime()) ? result.toISOString() : undefined;
}

function boundedDurationSeconds(value: unknown): number | undefined {
  const parsed = number(value);
  if (parsed === undefined || parsed <= 0 || parsed > 365 * 24 * 60 * 60) return undefined;
  return Math.floor(parsed);
}

function clamp(value: number | undefined, min = 0, max = 100): number | undefined {
  return value === undefined ? undefined : Math.max(min, Math.min(max, value));
}

function replaceTemplates(value: string, context: Record<string, string>): string {
  return value.replace(/\{\{(apiKey|baseUrl|accessToken|userId)\}\}/g, (_match, key: string) => context[key] ?? "");
}

function loopback(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "0.0.0.0";
}

function privateIp(address: string): boolean {
  if (isIP(address) === 6) {
    const normalized = address.toLowerCase();
    return normalized === "::1" || normalized.startsWith("fc") || normalized.startsWith("fd") || normalized.startsWith("fe8")
      || normalized.startsWith("fe9") || normalized.startsWith("fea") || normalized.startsWith("feb");
  }
  if (isIP(address) !== 4) return false;
  const parts = address.split(".").map(Number);
  return parts[0] === 0 || parts[0] === 10 || parts[0] === 127 || (parts[0] === 169 && parts[1] === 254)
    || (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) || (parts[0] === 192 && parts[1] === 168)
    || parts[0] >= 224;
}

async function validateUrl(raw: string, base?: string, allowCustomHttp = false): Promise<URL> {
  const url = new URL(raw, base);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback(url.hostname))) {
    throw new Error("usage endpoint must use HTTPS or loopback HTTP");
  }
  if (!allowCustomHttp && base) {
    const baseUrl = new URL(base);
    if (url.origin !== baseUrl.origin) throw new Error("usage endpoint must use the CC Switch provider origin");
  }
  if (!loopback(url.hostname)) {
    if (privateIp(url.hostname)) throw new Error("usage endpoint resolves to a private address");
    const addresses = await lookup(url.hostname, { all: true, verbatim: true });
    if (addresses.some((item) => privateIp(item.address))) throw new Error("usage endpoint resolves to a private address");
  }
  return url;
}

function jsonPath(root: unknown, path: string): unknown {
  const normalized = path.replace(/^\$\.?/, "").replace(/\[(\d+)\]/g, ".$1");
  if (!normalized) return root;
  return normalized.split(".").filter(Boolean).reduce<unknown>((current, key) => {
    if (current && typeof current === "object") return (current as Record<string, unknown>)[key];
    return undefined;
  }, root);
}

function normalizedEntry(raw: unknown, index: number): BalanceQuotaEntry | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const remaining = number(value.remaining);
  const total = number(value.total ?? value.limit);
  const used = number(value.used);
  const percentage = clamp(number(value.percentage ?? value.remaining_percent));
  if (remaining === undefined && total === undefined && used === undefined && percentage === undefined) return null;
  return {
    id: `quota-${index + 1}`,
    label: text(value.label ?? value.name ?? value.planName, 80) || `额度 ${index + 1}`,
    remaining,
    total,
    used,
    unit: text(value.unit, 24) || undefined,
    percentage,
    resetAt: date(value.resetAt ?? value.reset_at ?? value.reset_at_seconds),
    durationSeconds: boundedDurationSeconds(value.durationSeconds ?? value.duration_seconds),
    planName: text(value.planName, 80) || undefined,
  };
}

export function entriesFromExtractor(raw: unknown): BalanceQuotaEntry[] {
  if (!raw || typeof raw !== "object") return [];
  const value = raw as Record<string, unknown>;
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(value.entries)
      ? value.entries
      : Array.isArray(value.balances)
        ? value.balances
        : [value];
  return list.map((item, index) => normalizedEntry(item, index)).filter((entry): entry is BalanceQuotaEntry => entry !== null).slice(0, 12);
}

/** Parses DeepSeek's official /user/balance response without implying a quota limit. */
export function deepSeekBalanceEntries(response: unknown): BalanceQuotaEntry[] {
  if (!response || typeof response !== "object" || Array.isArray(response)) return [];
  const infos = (response as Record<string, unknown>).balance_infos;
  if (!Array.isArray(infos)) return [];
  return infos.slice(0, 12).flatMap((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    const info = raw as Record<string, unknown>;
    const currency = text(info.currency, 16).trim().toUpperCase();
    const remaining = number(info.total_balance);
    if (!/^[A-Z][A-Z0-9_-]{0,15}$/.test(currency) || remaining === undefined) return [];
    return [{
      id: `deepseek-balance-${index + 1}`,
      label: "DeepSeek API余额",
      remaining,
      unit: currency,
    }];
  });
}

// The balance endpoint is a fixed path on the official host, so the base path only
// identifies which documented DeepSeek API surface the provider is configured for:
// the OpenAI-compatible root, its /v1 alias, the Anthropic-compatible /anthropic
// surface used by Claude Code, and the documented /beta surface. Anything deeper or
// unknown stays unsupported instead of guessing a credential destination.
const DEEPSEEK_OFFICIAL_BASE_PATHS = new Set(["", "/v1", "/anthropic", "/anthropic/v1", "/beta"]);

/** Only accepts the official host and one of its documented API base paths. */
export function isDeepSeekOfficialBaseUrl(raw: string | null | undefined): boolean {
  if (!raw) return false;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:"
      || url.hostname.toLowerCase() !== "api.deepseek.com"
      || url.username
      || url.password
      || url.port
      || url.search
      || url.hash) return false;
    return DEEPSEEK_OFFICIAL_BASE_PATHS.has(url.pathname.replace(/\/+$/, ""));
  } catch {
    return false;
  }
}

export function officialEntries(response: unknown): BalanceQuotaEntry[] {
  const root = response && typeof response === "object" ? response as Record<string, unknown> : {};
  const limits = (root.rate_limit ?? root.rateLimit ?? root.usage ?? root) as Record<string, unknown>;
  const entries: BalanceQuotaEntry[] = [];
  const seenWindows = new Set<unknown>();
  const appendWindow = (raw: unknown, windowKind: BalanceQuotaWindowKind, limitName = ""): void => {
    if (!raw || typeof raw !== "object" || seenWindows.has(raw)) return;
    seenWindows.add(raw);
    const item = raw as Record<string, unknown>;
    const used = clamp(number(item.used_percent ?? item.usedPercent ?? item.used_percentage), 0, 100);
    if (used === undefined) return;
    entries.push({
      id: `official-${entries.length + 1}`,
      label: limitName || "额度用量",
      windowKind,
      durationSeconds: boundedDurationSeconds(item.limit_window_seconds ?? item.limitWindowSeconds),
      remaining: 100 - used,
      total: 100,
      used,
      unit: "%",
      percentage: 100 - used,
      resetAt: date(item.reset_at ?? item.resetAt ?? item.reset_at_seconds),
    });
  };

  appendWindow(limits.primary_window ?? limits.primaryWindow, "primary");
  appendWindow(limits.secondary_window ?? limits.secondaryWindow, "secondary");

  const additional = root.additional_rate_limits ?? root.additionalRateLimits;
  const additionalItems = Array.isArray(additional)
    ? additional
    : additional && typeof additional === "object"
      ? Object.values(additional as Record<string, unknown>)
      : [];
  for (const raw of additionalItems) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const nested = item.rate_limit ?? item.rateLimit ?? item;
    const name = text(item.limit_name ?? item.limitName ?? item.name ?? item.metered_feature ?? item.meteredFeature, 60);
    if (nested && typeof nested === "object") {
      const nestedLimits = nested as Record<string, unknown>;
      appendWindow(nestedLimits.primary_window ?? nestedLimits.primaryWindow, "primary", name);
      appendWindow(nestedLimits.secondary_window ?? nestedLimits.secondaryWindow, "secondary", name);
    }
  }

  const credits = root.credits;
  if (credits && typeof credits === "object") {
    const value = credits as Record<string, unknown>;
    if (value.has_credits === false || value.hasCredits === false) return entries.slice(0, 12);
    const balance = number(value.balance ?? value.amount);
    const remaining = balance ?? number(value.remaining);
    const total = number(value.total ?? value.limit);
    const used = number(value.used);
    if (remaining !== undefined || total !== undefined || used !== undefined) {
      entries.push({
        id: "official-credits",
        label: "余额",
        remaining,
        total,
        used,
        unit: text(value.unit ?? value.currency, 24) || "credits",
      });
    }
  }

  return entries.slice(0, 12);
}

export function officialClaudeEntries(response: unknown): BalanceQuotaEntry[] {
  const root = response && typeof response === "object" ? response as Record<string, unknown> : {};
  const entries: BalanceQuotaEntry[] = [];
  const names = ["five_hour", "seven_day", "seven_day_fable", "seven_day_opus", "seven_day_sonnet"];
  for (const name of names) {
    const raw = root[name];
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const used = clamp(number(item.utilization ?? item.percent ?? item.used_percent), 0, 100);
    if (used === undefined) continue;
    entries.push({
      id: `claude-${entries.length + 1}`,
      label: name === "five_hour" ? "5 小时窗口" : name === "seven_day" ? "7 天窗口" : name.replaceAll("_", " "),
      windowKind: name === "five_hour" ? "primary" : name === "seven_day" ? "secondary" : undefined,
      durationSeconds: name === "five_hour" ? 18_000 : name.startsWith("seven_day") ? 604_800 : undefined,
      remaining: 100 - used,
      total: 100,
      used,
      unit: "%",
      percentage: 100 - used,
      resetAt: date(item.resets_at ?? item.reset_at ?? item.resetAt),
    });
  }
  const limits = root.limits;
  if (Array.isArray(limits)) {
    for (const raw of limits) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      const used = clamp(number(item.percent ?? item.utilization), 0, 100);
      const model = item.scope && typeof item.scope === "object"
        ? (item.scope as Record<string, unknown>).model
        : undefined;
      const modelName = model && typeof model === "object"
        ? text((model as Record<string, unknown>).display_name ?? (model as Record<string, unknown>).name, 60)
        : "";
      if (used === undefined || !modelName) continue;
      entries.push({
        id: `claude-${entries.length + 1}`,
        label: `${modelName} 周额度`,
        remaining: 100 - used,
        total: 100,
        used,
        unit: "%",
        percentage: 100 - used,
        resetAt: date(item.resets_at ?? item.reset_at ?? item.resetAt),
      });
    }
  }
  return entries.slice(0, 12);
}

export class BalanceQuotaNetworkError extends Error {
  public constructor(public readonly kind: "proxy" | "network", message: string) {
    super(message);
    this.name = "BalanceQuotaNetworkError";
  }
}

function proxyAddress(raw: string, protocol: "http:" | "https:"): string {
  const authority = raw.trim();
  if (!authority || authority.includes("@") || authority.includes("/") || authority.includes("\\")) {
    throw new BalanceQuotaNetworkError("proxy", "invalid proxy address");
  }
  const parsed = new URL(`${protocol}//${authority}`);
  if (!parsed.hostname || parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
    throw new BalanceQuotaNetworkError("proxy", "invalid proxy address");
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new BalanceQuotaNetworkError("proxy", "invalid proxy port");
  }
  return parsed.toString();
}

function explicitProxyAddress(raw: string): string {
  try {
    const url = new URL(raw.trim());
    if ((url.protocol !== "http:" && url.protocol !== "https:")
      || !url.hostname
      || !url.port
      || url.username
      || url.password
      || url.pathname !== "/"
      || url.search
      || url.hash) throw new Error("invalid explicit proxy");
    const port = Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("invalid explicit proxy port");
    return url.origin;
  } catch {
    throw new BalanceQuotaNetworkError("proxy", "invalid proxy address");
  }
}

async function resolveRequestDispatcher(url: URL, explicitProxyUrl?: string | null, explicitProxyInvalid = false): Promise<ProxyAgent | undefined> {
  if (explicitProxyInvalid) throw new BalanceQuotaNetworkError("proxy", "invalid proxy address");
  if (explicitProxyUrl) return new ProxyAgent(explicitProxyAddress(explicitProxyUrl));
  if (!app.isReady()) return undefined;
  const rules = await session.defaultSession.resolveProxy(url.toString());
  const candidates = rules.split(";").map((item) => item.trim()).filter(Boolean);
  for (const candidate of candidates) {
    const separator = candidate.indexOf(" ");
    const kind = (separator < 0 ? candidate : candidate.slice(0, separator)).toUpperCase();
    const value = separator < 0 ? "" : candidate.slice(separator + 1).trim();
    if (kind === "DIRECT") return undefined;
    if (kind === "PROXY" || kind === "HTTPS") {
      return new ProxyAgent(proxyAddress(value, kind === "HTTPS" ? "https:" : "http:"));
    }
    throw new BalanceQuotaNetworkError("proxy", "unsupported proxy protocol");
  }
  return undefined;
}

function networkErrorKind(error: unknown, viaProxy: boolean): "proxy" | "network" {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current && !seen.has(current)) {
    seen.add(current);
    const value = current as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown };
    const code = typeof value.code === "string" ? value.code.toUpperCase() : "";
    const name = typeof value.name === "string" ? value.name.toUpperCase() : "";
    const message = typeof value.message === "string" ? value.message.toUpperCase() : "";
    if (code === "UND_ERR_PROXY"
      || code === "PROXYERROR"
      || name === "PROXYERROR"
      || message.includes("PROXY")) return "proxy";
    if (viaProxy && [
      "ECONNRESET",
      "ERR_CONNECTION_CLOSED",
      "UND_ERR_CONNECT_TIMEOUT",
      "UND_ERR_SOCKET",
      "ECONNREFUSED",
      "ETIMEDOUT",
      "EHOSTUNREACH",
      "ENETUNREACH",
    ].includes(code)) return "proxy";
    current = value.cause;
  }
  return "network";
}

async function requestJson(
  url: URL,
  init: RequestInit,
  timeoutMs: number,
  externalSignal?: AbortSignal,
  transport: "node" | "electron" = "node",
  explicitProxyUrl?: string | null,
  explicitProxyInvalid = false,
): Promise<unknown> {
  const controller = new AbortController();
  const abortFromCaller = () => controller.abort();
  externalSignal?.addEventListener("abort", abortFromCaller, { once: true });
  if (externalSignal?.aborted) controller.abort();
  const timer = setTimeout(() => controller.abort(), Math.max(1_000, Math.min(15_000, timeoutMs)));
  let dispatcher: ProxyAgent | undefined;
  try {
    dispatcher = explicitProxyUrl || explicitProxyInvalid || transport === "node"
      ? await resolveRequestDispatcher(url, explicitProxyUrl, explicitProxyInvalid)
      : undefined;
    const requestInit = dispatcher
      ? { ...init, redirect: "error" as const, signal: controller.signal, dispatcher }
      : { ...init, redirect: "error" as const, signal: controller.signal };
    let response: Response;
    let body: string;
    try {
      response = transport === "electron" && !explicitProxyUrl
        ? await net.fetch(url.toString(), requestInit)
        : await fetch(url, requestInit as RequestInit & { dispatcher?: ProxyAgent });
      body = await response.text();
    } catch (error) {
      if (controller.signal.aborted) throw error;
      throw new BalanceQuotaNetworkError(networkErrorKind(error, Boolean(dispatcher)), "usage query network request failed");
    }
    if (body.length > MAX_RESPONSE_LENGTH) throw new Error("usage response is too large");
    let parsed: unknown = body;
    try { parsed = JSON.parse(body) as unknown; } catch { /* extractor may accept text */ }
    if (!response.ok) throw new Error(`usage endpoint returned HTTP ${response.status}`);
    return parsed;
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", abortFromCaller);
    if (dispatcher) {
      try { await dispatcher.close(); } catch { /* request result must not be masked by dispatcher cleanup */ }
    }
  }
}

let quickJsModulePromise: ReturnType<typeof getQuickJS> | null = null;

class QuickJsUsageRunner {
  private readonly runtime;
  private readonly context;
  private readonly script: string;
  private readonly executionLimitMs: number;
  private deadline = 0;

  private constructor(module: Awaited<ReturnType<typeof getQuickJS>>, script: string, timeoutMs: number) {
    this.runtime = module.newRuntime();
    this.context = this.runtime.newContext();
    this.script = script;
    this.executionLimitMs = Math.min(QUICKJS_CPU_LIMIT_MS, Math.max(100, timeoutMs));
    this.runtime.setMemoryLimit(QUICKJS_MEMORY_LIMIT);
    this.runtime.setMaxStackSize(QUICKJS_STACK_LIMIT);
    this.runtime.setInterruptHandler(() => Date.now() >= this.deadline);
    const hardening = this.context.evalCode("globalThis.eval = undefined; globalThis.Function = undefined; globalThis.WebAssembly = undefined;");
    if ("error" in hardening && hardening.error) hardening.error.dispose();
    else hardening.value.dispose();
  }

  public static async create(script: string, timeoutMs: number): Promise<QuickJsUsageRunner> {
    quickJsModulePromise ??= getQuickJS();
    return new QuickJsUsageRunner(await quickJsModulePromise, script, timeoutMs);
  }

  private evaluate(code: string): unknown {
    this.deadline = Date.now() + this.executionLimitMs;
    const result = this.context.evalCode(code, "cc-switch-usage.js");
    if ("error" in result && result.error) {
      const error = this.context.dump(result.error);
      result.error.dispose();
      throw new Error(text((error as { message?: unknown })?.message) || "usage script execution failed");
    }
    const value = this.context.dump(result.value!);
    result.value!.dispose();
    return value;
  }

  public request(): Record<string, unknown> {
    const value = this.evaluate(`(() => { const usage = (${this.script}); return usage && usage.request; })()`);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("usage script request is missing");
    return value as Record<string, unknown>;
  }

  public extract(response: unknown): unknown {
    const responseLiteral = JSON.stringify(JSON.stringify(response));
    const value = this.evaluate(`(() => {
      const usage = (${this.script});
      const response = JSON.parse(${responseLiteral});
      const extractor = usage && usage.extractor;
      if (typeof extractor === "function") return { kind: "value", value: extractor(response) };
      if (extractor && typeof extractor === "object") return { kind: "mapping", value: extractor };
      return { kind: "value", value: response };
    })()`);
    if (!value || typeof value !== "object") return value;
    const wrapper = value as Record<string, unknown>;
    if (wrapper.kind === "mapping" && wrapper.value && typeof wrapper.value === "object") {
      return Object.fromEntries(Object.entries(wrapper.value as Record<string, unknown>).map(([key, path]) => [key, jsonPath(response, text(path, 256))]));
    }
    return wrapper.value;
  }

  public dispose(): void {
    this.context.dispose();
    this.runtime.dispose();
  }
}

async function queryOfficialCodex(target: BalanceQuotaQueryTarget, signal?: AbortSignal): Promise<BalanceQuotaEntry[]> {
  const usage = target.usage;
  if (!usage?.accessToken) throw new UnsupportedUsageError("official Codex OAuth token unavailable");
  const endpoint = await validateUrl("https://chatgpt.com/backend-api/wham/usage");
  const headers: Record<string, string> = {
    Authorization: `Bearer ${usage.accessToken}`,
    Accept: "application/json",
    "User-Agent": "codex-cli",
  };
  if (usage.userId) headers["ChatGPT-Account-Id"] = usage.userId;
  const response = await requestJson(endpoint, { method: "GET", headers }, usage.timeoutSeconds * 1000, signal, "electron", usage.proxyUrl, usage.proxyUrlInvalid);
  const entries = officialEntries(response);
  if (entries.length === 0) throw new Error("official Codex usage windows were not found");
  return entries;
}

async function queryOfficialClaude(target: BalanceQuotaQueryTarget, signal?: AbortSignal): Promise<BalanceQuotaEntry[]> {
  const usage = target.usage;
  if (!usage?.accessToken) throw new UnsupportedUsageError("official Claude OAuth token unavailable");
  const endpoint = await validateUrl("https://api.anthropic.com/api/oauth/usage");
  const headers: Record<string, string> = {
    Authorization: `Bearer ${usage.accessToken}`,
    Accept: "application/json",
    "anthropic-beta": "oauth-2025-04-20",
  };
  const response = await requestJson(endpoint, { method: "GET", headers }, usage.timeoutSeconds * 1000, signal, "electron", usage.proxyUrl, usage.proxyUrlInvalid);
  const entries = officialClaudeEntries(response);
  if (entries.length === 0) throw new Error("official Claude usage windows were not found");
  return entries;
}

async function queryDeepSeekBalance(target: BalanceQuotaQueryTarget, signal?: AbortSignal): Promise<BalanceQuotaEntry[]> {
  const usage = target.usage;
  if (!usage?.apiKey) throw new UnsupportedUsageError("DeepSeek usage credential unavailable");
  const endpoint = new URL("https://api.deepseek.com/user/balance");
  const response = await requestJson(endpoint, {
    method: "GET",
    headers: { Authorization: `Bearer ${usage.apiKey}`, Accept: "application/json" },
  }, usage.timeoutSeconds * 1000, signal, "node", usage.proxyUrl, usage.proxyUrlInvalid);
  const entries = deepSeekBalanceEntries(response);
  if (entries.length === 0) throw new Error("DeepSeek balance response had no supported currency balances");
  return entries;
}

async function queryUsageScript(target: BalanceQuotaQueryTarget, signal?: AbortSignal): Promise<BalanceQuotaEntry[]> {
  const usage = target.usage;
  if (!usage || usage.usageEnabled === false) throw new UnsupportedUsageError("CC Switch usage query is disabled");
  const scriptConfig = typeof usage.usageScript === "object" ? usage.usageScript : null;
  const script = typeof usage.usageScript === "string"
    ? usage.usageScript
    : scriptConfig && typeof scriptConfig.code === "string" ? scriptConfig.code : "";
  const templateType = (usage.usageTemplateType ?? "").trim().toLowerCase();
  if (!script.trim()) {
    const label = BUILT_IN_TEMPLATES_WITHOUT_CODE.has(templateType) ? templateType : "当前 Provider";
    throw new UnsupportedUsageError(`CC Switch ${label} 模板没有可执行 usage script`);
  }
  if (script.length > MAX_SCRIPT_LENGTH) throw new Error("usage script is too large");
  const runner = await QuickJsUsageRunner.create(replaceTemplates(script, {
    apiKey: usage.apiKey ?? "",
    baseUrl: usage.baseUrl ?? "",
    accessToken: usage.accessToken ?? "",
    userId: usage.userId ?? "",
  }), usage.timeoutSeconds * 1000);
  try {
    const request = runner.request();
    const url = await validateUrl(text(request.url ?? request.endpoint), usage.baseUrl ?? undefined, templateType === "custom");
    const method = text(request.method, 8).toUpperCase() || "GET";
    if (!["GET", "POST", "PUT", "PATCH"].includes(method)) throw new Error("usage script method is not allowed");
    const headers = request.headers && typeof request.headers === "object"
      ? Object.fromEntries(Object.entries(request.headers as Record<string, unknown>).slice(0, 32).map(([key, value]) => [text(key, 80), text(value, 512)]))
      : {};
    const bodyValue = request.body;
    const body = bodyValue === undefined ? undefined : typeof bodyValue === "string" ? bodyValue : JSON.stringify(bodyValue);
    if (body && body.length > 256 * 1024) throw new Error("usage request body is too large");
    const response = await requestJson(url, { method, headers, body: method === "GET" ? undefined : body }, usage.timeoutSeconds * 1000, signal, "node", usage.proxyUrl, usage.proxyUrlInvalid);
    const extracted = runner.extract(response);
    if (extracted && typeof extracted === "object" && (extracted as Record<string, unknown>).isValid === false) {
      throw new Error(text((extracted as Record<string, unknown>).invalidMessage) || "CC Switch usage query returned invalid");
    }
    const entries = entriesFromExtractor(extracted);
    if (entries.length === 0) throw new Error("usage extractor returned no supported balance fields");
    return entries;
  } finally {
    runner.dispose();
  }
}

function hasExecutableUsageScript(usage: CcSwitchUsageContext | null): boolean {
  if (!usage || usage.usageEnabled !== true) return false;
  const scriptConfig = typeof usage.usageScript === "object" ? usage.usageScript : null;
  const script = typeof usage.usageScript === "string"
    ? usage.usageScript
    : scriptConfig && typeof scriptConfig.code === "string" ? scriptConfig.code : "";
  return script.trim().length > 0;
}

export async function queryBalanceQuota(target: BalanceQuotaQueryTarget, signal: AbortSignal): Promise<BalanceQuotaEntry[]> {
  if (target.dshRuntime && target.provider === "custom" && !target.usage) {
    return queryDshHarnessWallet(target.dshRuntime, signal);
  }
  const templateType = target.usage?.usageTemplateType?.trim().toLowerCase() ?? "";
  if (templateType === "official_subscription" && target.provider === "codex") return queryOfficialCodex(target, signal);
  if (templateType === "official_subscription" && target.provider === "claude") return queryOfficialClaude(target, signal);
  if (hasExecutableUsageScript(target.usage)) return queryUsageScript(target, signal);
  if (templateType === "balance" && target.usage?.usageEnabled === true && isDeepSeekOfficialBaseUrl(target.usage.baseUrl)) {
    return queryDeepSeekBalance(target, signal);
  }
  throw new UnsupportedUsageError("Provider has no supported usage query");
}

export function snapshotFor(state: BalanceQuotaState, detail: string, entries: BalanceQuotaEntry[] = [], fetchedAt: string | null = null, expiresAt: string | null = null): BalanceQuotaSnapshot {
  return {
    state,
    entries: entries.map((entry) => ({
      id: entry.id,
      label: rendererQuotaText(entry.label, 80),
      windowKind: entry.windowKind,
      durationSeconds: entry.durationSeconds,
      remaining: entry.remaining,
      total: entry.total,
      used: entry.used,
      unit: rendererQuotaText(entry.unit, 24) || undefined,
      percentage: entry.percentage,
      resetAt: entry.resetAt,
      dayBaseline: entry.dayBaseline,
      dayUsed: entry.dayUsed,
      dailyUsageKnown: entry.dailyUsageKnown,
      showBalanceMeter: entry.showBalanceMeter,
    })),
    fetchedAt,
    expiresAt,
    detail: text(detail, 220),
  };
}

function cacheKey(target: BalanceQuotaQueryTarget): string {
  return [target.agentId, balanceQuotaCollectionTargetKey(target)].join("\u001f");
}

function publicQueryError(error: unknown): string {
  if (error instanceof DshHarnessWalletError) {
    if (error.kind === "unsupported") return "Harness账户余额暂无可用查询来源";
    if (error.kind === "authentication") return "Harness账户凭据不可用；本次查询未更改登录状态";
    if (error.kind === "timeout") return "Harness钱包查询超时";
    if (error.kind === "invalid") return "Harness钱包响应格式暂不兼容";
    return "Harness钱包服务暂时不可用";
  }
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  if (error instanceof UnsupportedUsageError) {
    if (message.includes("token") || message.includes("oauth") || message.includes("credential") || message.includes("auth")) {
      return "Provider 登录凭据不可用，请重新登录";
    }
    return "当前 Provider 未配置可用的 CC Switch usage query";
  }
  if (error instanceof BalanceQuotaNetworkError && error.kind === "proxy") return "代理连接失败";
  if (error instanceof BalanceQuotaNetworkError && error.kind === "network") return "网络不可达";
  if (message.includes("401") || message.includes("403") || message.includes("unauthorized")) return "Provider 登录已失效，请重新登录。";
  if (message.includes("429")) return "Provider 请求过于频繁，请稍后重试";
  if (/\b5\d{2}\b/.test(message) || message.includes("service unavailable") || message.includes("bad gateway")) return "Provider 服务暂时不可用，请稍后重试";
  if (message.includes("abort") || message.includes("timeout")) return "查询超时，请稍后重试。";
  if (message.includes("https") || message.includes("private") || message.includes("origin") || message.includes("redirect")) return "CC Switch 查询地址未通过安全校验。";
  if (message.includes("no supported") || message.includes("not found") || message.includes("invalid") || message.includes("missing") || message.includes("too large") || message.includes("format")) {
    return "Provider 返回格式暂不兼容";
  }
  return "余额/额度查询失败";
}

const DAILY_TRACKING_FILE = "balance-quota-daily.json";
const DAILY_TRACKING_VERSION = 2;
const DAILY_KEY_SEPARATOR = "\u001f";
const MAX_DAILY_RECORDS = 64;
const DAILY_RECORD_RETENTION_DAYS = 7;
const DAY_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

interface BalanceQuotaDailyRecord {
  /** Local calendar day this record was last written for. */
  day: string;
  /** Balance observed at the start of that day. */
  baseline: number;
  /** Most recent observed balance. */
  last: number;
  /** Amount spent so far in that day, accumulated from successive observations. */
  used: number;
  observations: number;
}

function localDayKey(now: number): string {
  const date = new Date(now);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function previousLocalDayKey(day: string): string {
  const [year, month, date] = day.split("-").map(Number);
  const previous = new Date(year, month - 1, date);
  previous.setDate(previous.getDate() - 1);
  return localDayKey(previous.getTime());
}

/**
 * Stable per-provider identity for daily tracking. Routes that share one provider
 * share one record, so two Bots reading the same account cannot disagree. The value
 * is hashed because it carries the CC Switch provider identity, not a secret.
 */
function dailyTrackingIdentity(target: BalanceQuotaQueryTarget): string {
  return createHash("sha256")
    .update([target.ccSwitchApiSourceId ?? "", target.usage?.providerId ?? "", target.provider, target.agentId].join(DAILY_KEY_SEPARATOR), "utf8")
    .digest("hex")
    .slice(0, 32);
}

function dailyRecordKey(identity: string, entry: BalanceQuotaEntry): string {
  return createHash("sha256").update([identity, entry.id, entry.unit ?? ""].join(DAILY_KEY_SEPARATOR), "utf8").digest("hex").slice(0, 32);
}

function readDailyRecord(value: unknown): BalanceQuotaDailyRecord | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const day = typeof record.day === "string" && DAY_KEY_PATTERN.test(record.day) ? record.day : "";
  const baseline = number(record.baseline);
  const last = number(record.last);
  const used = number(record.used);
  if (!day || baseline === undefined || last === undefined || used === undefined) return null;
  const observations = number(record.observations);
  return {
    day,
    baseline: Math.max(0, baseline),
    last: Math.max(0, last),
    used: Math.max(0, used),
    observations: observations !== undefined && Number.isInteger(observations) && observations >= 1
      ? observations
      : used > 0 ? 2 : 1,
  };
}

/**
 * Tracks how much of a currency or credit balance has been spent today.
 *
 * Providers report only the current balance, so the day start is reconstructed from
 * this process's own observations: the last balance seen on the previous day stands in
 * for the 00:00 value. The spent amount is accumulated from successive readings rather
 * than subtracted from the baseline, so a top-up cannot make today's usage disappear.
 * The file holds opaque hashed keys and plain balances; no credentials are written.
 */
export class BalanceQuotaDailyTracker {
  private readonly records = new Map<string, BalanceQuotaDailyRecord>();
  private loaded = false;
  private dirty = false;

  public constructor(private readonly filePath: () => string) {}

  /** Adds the day-baseline fields to every balance row; percentage rows stay untouched. */
  public apply(identity: string, entries: BalanceQuotaEntry[], now = Date.now()): BalanceQuotaEntry[] {
    this.load();
    const day = localDayKey(now);
    return entries.map((entry) => {
      const remaining = entry.remaining;
      if (entry.trackDailyUsage === false || entry.unit?.trim() === "%" || typeof remaining !== "number" || !Number.isFinite(remaining)) return entry;
      const key = dailyRecordKey(identity, entry);
      const previous = this.records.get(key);
      let record: BalanceQuotaDailyRecord;
      if (!previous) {
        // First observation for this balance: today's usage is unknown, so tracking starts here.
        record = { day, baseline: remaining, last: remaining, used: 0, observations: 1 };
      } else if (previous.day === day) {
        record = {
          day,
          baseline: previous.baseline,
          last: remaining,
          used: previous.used + Math.max(0, previous.last - remaining),
          observations: previous.observations + 1,
        };
      } else if (previous.day === previousLocalDayKey(day)) {
        record = { day, baseline: previous.last, last: remaining, used: Math.max(0, previous.last - remaining), observations: previous.observations + 1 };
      } else {
        // A gap of more than one day makes the previous reading unusable as a 00:00 value.
        record = { day, baseline: remaining, last: remaining, used: 0, observations: 1 };
      }
      this.records.set(key, record);
      this.dirty = true;
      const usageKnown = record.observations > 1;
      return {
        ...entry,
        dayBaseline: record.baseline,
        ...(usageKnown ? { dayUsed: record.used } : { dayUsed: undefined }),
        dailyUsageKnown: usageKnown,
      };
    });
  }

  public flush(now = Date.now()): void {
    if (!this.dirty) return;
    const filePath = this.safePath();
    if (!filePath) return;
    this.dirty = false;
    this.prune(now);
    try {
      writeFileSync(filePath, `${JSON.stringify({ version: DAILY_TRACKING_VERSION, records: Object.fromEntries(this.records) })}\n`, "utf8");
    } catch {
      // A failed write only loses the baseline across restarts; this session keeps tracking.
    }
  }

  private safePath(): string | null {
    try {
      return this.filePath();
    } catch {
      // Electron `app` is unavailable (unit tests, early shutdown): track in memory only.
      return null;
    }
  }

  private prune(now: number): void {
    const earliest = localDayKey(now - DAILY_RECORD_RETENTION_DAYS * 24 * 60 * 60 * 1000);
    for (const [key, record] of this.records) {
      if (record.day < earliest) this.records.delete(key);
    }
    if (this.records.size <= MAX_DAILY_RECORDS) return;
    const oldestFirst = [...this.records].sort((left, right) => left[1].day.localeCompare(right[1].day));
    for (const [key] of oldestFirst.slice(0, this.records.size - MAX_DAILY_RECORDS)) this.records.delete(key);
  }

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    const filePath = this.safePath();
    if (!filePath) return;
    try {
      if (!existsSync(filePath)) return;
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
      const records = parsed?.records;
      if (!records || typeof records !== "object" || Array.isArray(records)) return;
      for (const [key, value] of Object.entries(records as Record<string, unknown>).slice(0, MAX_DAILY_RECORDS)) {
        const record = readDailyRecord(value);
        if (record) this.records.set(key.slice(0, 64), record);
      }
    } catch {
      // A damaged file only loses today's baseline; the next observation starts a new day.
    }
  }
}

let defaultDailyTracker: BalanceQuotaDailyTracker | null = null;

function resolveDailyTracker(): BalanceQuotaDailyTracker {
  defaultDailyTracker ??= new BalanceQuotaDailyTracker(() => join(app.getPath("userData"), DAILY_TRACKING_FILE));
  return defaultDailyTracker;
}

export class BalanceQuotaManager {
  private readonly cache = new Map<string, { snapshot: BalanceQuotaSnapshot; expiresAt: number }>();
  private readonly failures = new Map<string, BalanceQuotaSnapshot>();
  private readonly inFlight = new Map<string, Promise<BalanceQuotaSnapshot>>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly listeners = new Set<(snapshot: BalanceQuotaSnapshot) => void>();
  private manualInFlight: { key: string; promise: Promise<BalanceQuotaSnapshot> } | null = null;
  private disposed = false;
  private autoRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private autoRefreshKey = "";
  private autoRefreshDelayMs: number | null = null;

  public constructor(
    private readonly resolveTarget: () => BalanceQuotaQueryTarget | null,
    private readonly query: (target: BalanceQuotaQueryTarget, signal: AbortSignal) => Promise<BalanceQuotaEntry[]> = queryBalanceQuota,
    private readonly daily: BalanceQuotaDailyTracker = resolveDailyTracker(),
  ) {}

  public subscribe(listener: (snapshot: BalanceQuotaSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public status(): BalanceQuotaSnapshot {
    if (this.disposed) return snapshotFor("idle", "余额查询已取消");
    const target = this.resolveTarget();
    this.scheduleAutoRefresh(target);
    if (!target) return snapshotFor("unsupported", "未找到当前 Agent");
    if (!target.enabled) return snapshotFor("idle", "余额/额度显示已关闭");
    const key = cacheKey(target);
    const failure = this.failures.get(key);
    if (failure) return failure;
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.snapshot;
    if (cached) return { ...cached.snapshot, state: "expired", detail: "上次成功结果已过期，等待更新" };
    return snapshotFor("idle", "尚未查询");
  }

  public syncAutoRefresh(): void {
    if (this.disposed) return;
    this.scheduleAutoRefresh(this.resolveTarget());
  }

  public refresh(force = false, options: { manual?: boolean; bypassManualGate?: boolean } = {}): Promise<BalanceQuotaSnapshot> {
    if (this.disposed) return Promise.resolve(snapshotFor("idle", "余额查询已取消"));
    if (options.manual && !options.bypassManualGate && this.manualInFlight) {
      const gate = this.manualInFlight;
      return gate.promise.then((snapshot) => {
        if (this.disposed) return snapshotFor("idle", "余额查询已取消");
        const target = this.resolveTarget();
        if (target && cacheKey(target) === gate.key) return snapshot;
        return this.refresh(true, { manual: true, bypassManualGate: true });
      });
    }
    const target = this.resolveTarget();
    this.scheduleAutoRefresh(target);
    if (!target) return Promise.resolve(this.status());
    if (!target.enabled) return Promise.resolve(snapshotFor("idle", "余额/额度显示已关闭"));
    const key = cacheKey(target);
    const cached = this.cache.get(key);
    if (!force && cached && cached.expiresAt > Date.now()) return Promise.resolve(this.failures.get(key) ?? cached.snapshot);
    const existing = this.inFlight.get(key);
    if (existing) {
      if (!options.manual) return existing;
      const manualRefresh = existing.then(
        () => this.refresh(true, { manual: true, bypassManualGate: true }),
        () => this.refresh(true, { manual: true, bypassManualGate: true }),
      );
      this.manualInFlight = { key, promise: manualRefresh };
      void manualRefresh.then(() => {
        if (this.manualInFlight?.promise === manualRefresh) this.manualInFlight = null;
      }, () => {
        if (this.manualInFlight?.promise === manualRefresh) this.manualInFlight = null;
      });
      return manualRefresh;
    }
    this.emit(snapshotFor("loading", "正在读取当前 Provider 的余额/额度…"));
    const controller = new AbortController();
    this.controllers.set(key, controller);
    const task = (async () => {
      try {
        const entries = await this.query(target, controller.signal);
        const now = Date.now();
        const tracked = this.daily.apply(dailyTrackingIdentity(target), entries, now);
        this.daily.flush(now);
        const snapshot = snapshotFor("success", "查询成功", tracked, new Date(now).toISOString(), new Date(now + CACHE_TTL_MS).toISOString());
        this.cache.set(key, { snapshot, expiresAt: now + CACHE_TTL_MS });
        this.failures.delete(key);
        this.emit(snapshot);
        return snapshot;
      } catch (error) {
        if (controller.signal.aborted) return snapshotFor("idle", "余额/额度查询已取消");
        const cached = this.cache.get(key);
        const errorDetail = publicQueryError(error);
        const snapshot = cached
          ? { ...cached.snapshot, state: "stale" as const, detail: `${errorDetail}，显示上次成功结果` }
          : snapshotFor(isUnsupportedQuery(error) ? "unsupported" : "error", errorDetail);
        this.failures.set(key, snapshot);
        this.emit(snapshot);
        return snapshot;
      } finally {
        this.inFlight.delete(key);
        if (this.controllers.get(key) === controller) this.controllers.delete(key);
      }
    })();
    this.inFlight.set(key, task);
    if (options.manual) {
      this.manualInFlight = { key, promise: task };
      void task.then(() => {
        if (this.manualInFlight?.promise === task) this.manualInFlight = null;
      }, () => {
        if (this.manualInFlight?.promise === task) this.manualInFlight = null;
      });
    }
    return task;
  }

  public dispose(): void {
    this.disposed = true;
    if (this.autoRefreshTimer) clearTimeout(this.autoRefreshTimer);
    this.autoRefreshTimer = null;
    this.autoRefreshKey = "";
    this.autoRefreshDelayMs = null;
    this.controllers.forEach((controller) => controller.abort());
    this.controllers.clear();
    this.inFlight.clear();
    this.failures.clear();
    this.manualInFlight = null;
    this.listeners.clear();
  }

  private scheduleAutoRefresh(target: BalanceQuotaQueryTarget | null): void {
    if (this.disposed) return;
    const key = target && target.enabled ? cacheKey(target) : "";
    // An explicit user interval wins and applies even when the Provider has no usage context,
    // so the control works for targets CC Switch never configured a schedule for.
    const interval = target?.enabled
      ? target.autoQueryIntervalOverrideMinutes ?? target.usage?.autoQueryIntervalMinutes ?? null
      : null;
    this.controllers.forEach((controller, queryKey) => {
      if (queryKey !== key) controller.abort();
    });
    const delayMs = typeof interval === "number" && Number.isFinite(interval) && interval > 0
      ? Math.max(1, Math.min(24 * 60, interval)) * 60 * 1000
      : null;
    if (!key || delayMs === null) {
      if (this.autoRefreshTimer) clearTimeout(this.autoRefreshTimer);
      this.autoRefreshTimer = null;
      this.autoRefreshKey = "";
      this.autoRefreshDelayMs = null;
      return;
    }
    if (this.autoRefreshTimer && this.autoRefreshKey === key && this.autoRefreshDelayMs === delayMs) return;
    if (this.autoRefreshTimer) clearTimeout(this.autoRefreshTimer);
    this.autoRefreshKey = key;
    this.autoRefreshDelayMs = delayMs;
    this.autoRefreshTimer = setTimeout(() => {
      try {
        if (this.disposed) return;
        this.autoRefreshTimer = null;
        const current = this.resolveTarget();
        if (!current || !current.enabled || cacheKey(current) !== key) return;
        void this.refresh(true)
          .then(() => {
            if (this.disposed) return;
            try {
              this.scheduleAutoRefresh(this.resolveTarget());
            } catch {
              console.warn("[BalanceQuota] automatic refresh scheduling failed");
            }
          })
          .catch(() => {
            console.warn("[BalanceQuota] automatic refresh failed");
            if (this.disposed) return;
            try {
              this.scheduleAutoRefresh(this.resolveTarget());
            } catch {
              console.warn("[BalanceQuota] automatic refresh scheduling failed");
            }
          });
      } catch {
        console.warn("[BalanceQuota] automatic refresh callback failed");
      }
    }, delayMs);
  }

  private emit(snapshot: BalanceQuotaSnapshot): void {
    this.listeners.forEach((listener) => {
      try {
        listener(snapshot);
      } catch {
        warnQuotaCallbackFailure("listener");
      }
    });
  }
}

/** Queries Bot-bound provider targets independently while preserving each target's cache and failure state. */
export class BalanceQuotaCollectionManager {
  private readonly managers = new Map<string, { target: BalanceQuotaQueryTarget; interval: number | null; displayGroupId: string; manager: BalanceQuotaManager; unsubscribe: () => void }>();
  private readonly listeners = new Set<(snapshots: BalanceQuotaProviderSnapshot[]) => void>();
  private disposed = false;
  private overflowCount = 0;

  public constructor(
    private readonly resolveTargets: () => BalanceQuotaQueryTarget[],
    private readonly query?: (target: BalanceQuotaQueryTarget, signal: AbortSignal) => Promise<BalanceQuotaEntry[]>,
    private readonly daily: BalanceQuotaDailyTracker = resolveDailyTracker(),
  ) {}

  public subscribe(listener: (snapshots: BalanceQuotaProviderSnapshot[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public status(): BalanceQuotaProviderSnapshot[] {
    this.syncTargets();
    const snapshots: BalanceQuotaProviderSnapshot[] = [...this.managers.values()].flatMap(({ target, displayGroupId, manager }) => {
      const routes = target.botRoutes?.length
        ? target.botRoutes
        : [{
          botLabel: target.botLabel ?? target.channelLabels?.[0] ?? "Bot",
          agentName: target.agentName,
          providerName: target.providerName,
          model: target.model,
        }];
      const snapshot = manager.status();
      return routes.map((route) => {
        const botLabel = safeCollectionLabel(route.botLabel, 64);
        return {
          displayGroupId,
          botLabel,
          agentName: safeCollectionLabel(route.agentName, 64),
          providerName: safeCollectionLabel(route.providerName, 64),
          model: safeCollectionLabel(route.model, 64),
          channelLabels: [botLabel],
          snapshot,
        };
      });
    });
    if (this.overflowCount > 0) snapshots.push({
      botLabel: "Bot quota query limit",
      agentName: "",
      providerName: "Bot quota query limit",
      model: "",
      channelLabels: [],
      snapshot: {
        state: "unsupported", entries: [], fetchedAt: null, expiresAt: null,
        detail: `${this.overflowCount} additional configured Bot quota target(s) were skipped to keep refresh bounded.`,
      },
    });
    return snapshots;
  }

  public async refresh(): Promise<BalanceQuotaProviderSnapshot[]> {
    this.syncTargets();
    await Promise.all([...this.managers.values()].map(({ manager }) => manager.refresh(true, { manual: true })));
    return this.status();
  }

  public dispose(): void {
    this.disposed = true;
    this.managers.forEach(({ manager, unsubscribe }) => {
      unsubscribe();
      manager.dispose();
    });
    this.managers.clear();
    this.listeners.clear();
  }

  private syncTargets(): void {
    if (this.disposed) return;
    const targets = this.resolveTargets();
    const groupedTargets = new Map<string, BalanceQuotaQueryTarget>();
    for (const inputTarget of targets) {
      const routeLabels = inputTarget.botRoutes?.length
        ? inputTarget.botRoutes
        : inputTarget.channelLabels?.length
          ? inputTarget.channelLabels.map((botLabel) => ({
            botLabel,
            agentName: inputTarget.agentName,
            providerName: inputTarget.providerName,
            model: inputTarget.model,
          }))
          : [{
            botLabel: inputTarget.botLabel ?? "Bot",
            agentName: inputTarget.agentName,
            providerName: inputTarget.providerName,
            model: inputTarget.model,
          }];
      const uniqueRoutes = [...new Map(routeLabels.map((route) => [
        JSON.stringify([route.botLabel, route.agentName, route.providerName, route.model]), route,
      ])).values()];
      const target = { ...inputTarget, botRoutes: uniqueRoutes };
      const key = balanceQuotaCollectionTargetKey(target);
      const existing = groupedTargets.get(key);
      if (!existing) {
        groupedTargets.set(key, target);
        continue;
      }
      // Duplicate aliases share one query. Use the shortest configured interval
      // so deduplication can never make refresh less frequent than requested.
      const intervals = [existing.usage?.autoQueryIntervalMinutes, target.usage?.autoQueryIntervalMinutes]
        .filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0);
      const interval = intervals.length ? Math.min(...intervals) : null;
      const botRoutes = [...(existing.botRoutes ?? []), ...(target.botRoutes ?? [])];
      groupedTargets.set(key, {
        ...existing,
        channelLabels: [...new Set([...(existing.channelLabels ?? []), ...(target.channelLabels ?? [])])],
        botRoutes: botRoutes.length ? botRoutes : undefined,
        usage: existing.usage ? { ...existing.usage, autoQueryIntervalMinutes: interval } : existing.usage,
      });
    }
    this.overflowCount = Math.max(0, groupedTargets.size - 8);
    const nextKeys = new Set<string>();
    for (const [key, target] of [...groupedTargets].slice(0, 8)) {
      nextKeys.add(key);
      const interval = target.usage?.autoQueryIntervalMinutes ?? null;
      const existing = this.managers.get(key);
      if (existing && existing.interval === interval) {
        existing.target = target;
        existing.manager.syncAutoRefresh();
        continue;
      }
      if (existing) {
        existing.unsubscribe();
        existing.manager.dispose();
        this.managers.delete(key);
      }
      const entry: { target: BalanceQuotaQueryTarget; interval: number | null; displayGroupId: string; manager: BalanceQuotaManager; unsubscribe: () => void } = {
        target,
        interval,
        displayGroupId: existing?.displayGroupId ?? randomUUID(),
        manager: null as unknown as BalanceQuotaManager,
        unsubscribe: () => undefined,
      };
      entry.manager = new BalanceQuotaManager(() => entry.target, this.query, this.daily);
      const manager = entry.manager;
      const unsubscribe = manager.subscribe(() => this.emit());
      entry.unsubscribe = unsubscribe;
      manager.syncAutoRefresh();
      this.managers.set(key, entry);
    }
    for (const [key, entry] of this.managers) {
      if (nextKeys.has(key)) continue;
      entry.unsubscribe();
      entry.manager.dispose();
      this.managers.delete(key);
    }
  }

  private emit(): void {
    if (this.disposed) return;
    let snapshots: BalanceQuotaProviderSnapshot[];
    try {
      snapshots = this.status();
    } catch {
      warnQuotaCallbackFailure("collection status");
      return;
    }
    this.listeners.forEach((listener) => {
      try {
        listener(snapshots);
      } catch {
        warnQuotaCallbackFailure("listener");
      }
    });
  }
}

function safeCollectionLabel(value: string, max: number): string {
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (/(?:[A-Za-z]:[\\/]|^\\\\[^\\]+\\|^\/(?:Users|home|private|var)\/)/i.test(cleaned)) return "";
  return cleaned.slice(0, max);
}

function safeChannelLabels(values: string[]): string[] {
  return [...new Set(values.map((value) => safeCollectionLabel(value, 48)).filter(Boolean))].slice(0, 32);
}
