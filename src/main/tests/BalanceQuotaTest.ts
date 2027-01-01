import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BalanceQuotaCollectionManager,
  BalanceQuotaDailyTracker,
  BalanceQuotaManager,
  BalanceQuotaNetworkError,
  deepSeekBalanceEntries,
  entriesFromExtractor,
  isDeepSeekOfficialBaseUrl,
  officialClaudeEntries,
  officialEntries,
  queryBalanceQuota,
  snapshotFor,
  type BalanceQuotaProviderSnapshot,
  type BalanceQuotaEntry,
  type BalanceQuotaQueryTarget,
} from "../balanceQuota";
import { readCcSwitchUsageContext } from "../ccSwitch";
import { DshHarnessWalletError, currentDshWalletGeneration, dshWalletTargetIdentity, isSupportedDshWalletArgs, parseDshWalletEntries, queryDshHarnessWallet } from "../dshHarnessWallet";
import { resolveBalanceQuotaBotRoutes, resolveBoundBalanceQuotaBotRoutes } from "../balanceQuotaBotRoutes";
import { balanceQuotaBandKind, balanceQuotaBandPercent, balanceQuotaDayBalanceText, balanceQuotaDayDetailText, balanceQuotaDisplayLabel, balanceQuotaDisplayValue, balanceQuotaUsageLevel, balanceQuotaVisibleEntries } from "../../renderer/balanceQuotaPresentation";
import { balanceQuotaDockModelCaption, groupBalanceQuotaDockSnapshots } from "../../renderer/balanceQuotaDockGrouping";

function target(provider: "codex" | "claude" | "custom" = "codex", providerName = "Test provider"): BalanceQuotaQueryTarget {
  return {
    enabled: true, agentId: providerName, agentName: providerName, provider, providerName, model: "model",
    ccSwitchAgentSourceId: null, ccSwitchApiSourceId: null, ccSwitchModelId: null, ccSwitchProfileId: null,
    usage: null,
  };
}

function entry(remaining = 75): BalanceQuotaEntry {
  return { id: "quota", label: "Weekly", remaining, total: 100, used: 100 - remaining, unit: "%" };
}

async function testParsersAndSanitization(): Promise<void> {
  for (const missing of [null, "", "   ", false, true, [], {}]) {
    assert.deepEqual(officialEntries({ rate_limit: { primary_window: { used_percent: missing } }, credits: { balance: missing } }), [], "missing or invalid numbers must not become zero");
    assert.deepEqual(officialClaudeEntries({ five_hour: { utilization: missing } }), []);
    assert.deepEqual(entriesFromExtractor({ remaining: missing, used: missing, total: missing, percentage: missing }), []);
  }
  for (const zero of [0, "0"]) {
    const parsed = officialEntries({ rate_limit: { primary_window: { used_percent: zero, limit_window_seconds: 18000 } }, credits: { has_credits: true, balance: zero } });
    assert.equal(parsed[0]?.used, 0);
    assert.equal(balanceQuotaDisplayValue(parsed[0]!), "已用 0%");
    assert.equal(balanceQuotaDisplayValue(parsed[1]!), "0 积分");
  }
  assert.deepEqual(officialEntries({ credits: { has_credits: false, balance: "0" } }), [], "unavailable optional credits do not create a balance row");
  const periods = officialClaudeEntries({ five_hour: { utilization: 0 }, seven_day: { utilization: 15 }, seven_day_sonnet: { utilization: 82 } });
  assert.deepEqual(periods.map((item) => item.durationSeconds), [18000, 604800, 604800]);
  assert.deepEqual(periods.slice(0, 2).map((item) => balanceQuotaDisplayValue(item)), ["已用 0%", "已用 15%"]);
  assert.deepEqual(periods.slice(0, 2).map((item) => balanceQuotaDisplayLabel(item)), ["5小时", "7天"]);
  assert.equal(balanceQuotaDisplayLabel(periods[2]!), "7天 · sonnet");
  const scoped = { id: "scoped", label: "Sonnet", durationSeconds: 18000, unit: "%", remaining: 20 };
  assert.equal(balanceQuotaDisplayLabel(scoped), "5小时 · Sonnet");
  const general = { id: "tokens", label: "Token balance", unit: "tokens", remaining: 42 };
  assert.equal(balanceQuotaVisibleEntries(snapshotFor("success", "ok", [...periods, scoped, general])).length, 5, "model-scoped and generic balances stay visible");
  assert.equal(balanceQuotaDisplayValue(general), "42 tokens");
  const codex = officialEntries({ rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 3600, reset_at: 1_800_000_000 } }, credits: { balance: 12, currency: "credits" } });
  assert.equal(codex.length, 2);
  assert.equal(codex[0]?.remaining, 75);
  assert.equal(codex[0]?.windowKind, "primary");
  assert.equal(codex[1]?.remaining, 12);
  const claude = officialClaudeEntries({ five_hour: { utilization: 42, resets_at: "2026-10-03T12:00:00Z" }, seven_day: { utilization: 55 } });
  assert.equal(claude.length, 2);
  assert.equal(claude[0]?.remaining, 58);
  assert.equal(claude[0]?.resetAt, "2026-10-03T12:00:00.000Z");
  const extracted = entriesFromExtractor({ entries: [
    { name: "  Plan\nName  ", remaining: 150, total: 100, reset_at_seconds: 1_800_000_000, token: "secret-token" },
    { name: "no numbers", token: "secret-token" },
  ] });
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0]?.label, "Plan Name");
  assert.equal(extracted[0]?.percentage, undefined);
  assert.equal(JSON.stringify(extracted).includes("secret-token"), false);
  assert.equal(entriesFromExtractor({ entries: Array.from({ length: 15 }, () => ({ remaining: 1 })) }).length, 12);

  const weeklyAndSonnet = officialClaudeEntries({
    seven_day_sonnet: { utilization: 31 },
    limits: [{ scope: { model: { display_name: "Claude Sonnet 4.5" } }, percent: 31 }],
  });
  const creditsUsd = officialEntries({ credits: { balance: 42, currency: "USD" } });
  const rendererQuota = snapshotFor("success", "ok", [...weeklyAndSonnet, ...creditsUsd]);
  assert.ok(rendererQuota.entries.some((item) => item.label === "seven day sonnet" && item.unit === "%"));
  assert.ok(rendererQuota.entries.some((item) => item.label.includes("Claude Sonnet 4.5") && item.unit === "%"));
  assert.ok(rendererQuota.entries.some((item) => item.unit === "USD"));

  const sentinel = "sk-proj-0123456789abcdefghijklmnop";
  const dtoSource = entriesFromExtractor({ entries: [
    { planName: `Weekly ${sentinel} C:\\Users\\private-user\\quota.json`, remaining: 7, unit: `API_KEY=${sentinel}` },
    { name: "Weekly\nAllowance\tPlan", remaining: 8, unit: "USD" },
    { name: "x".repeat(120), remaining: 9 },
    { name: "Home /home/private-user/quota.json weekly", remaining: 10 },
  ] });
  const rendererDto = snapshotFor("success", "ok", dtoSource);
  assert.equal(JSON.stringify(rendererDto).includes(sentinel), false);
  assert.equal(JSON.stringify(rendererDto).includes("private-user"), false);
  assert.equal(Object.hasOwn(rendererDto.entries[0]!, "planName"), false, "private planName never crosses the renderer DTO boundary");
  assert.ok(rendererDto.entries[0]!.label.includes("Weekly"));
  assert.equal(rendererDto.entries[1]?.label, "Weekly Allowance Plan");
  assert.equal(rendererDto.entries[2]?.label.length, 80);
  assert.equal(rendererDto.entries[3]?.label.includes("[redacted path]"), true);
  assert.equal(rendererDto.entries[1]?.unit, "USD");
}

async function testDeepSeekBalanceAndTemplateGates(): Promise<void> {
  const parsed = deepSeekBalanceEntries({
    is_available: true,
    balance_infos: [
      { currency: "CNY", total_balance: "12.5", granted_balance: "10", topped_up_balance: "2.5" },
      { currency: "USD", total_balance: 0 },
      { currency: "", total_balance: 3 },
      { currency: "EUR", total_balance: "not-a-number" },
    ],
  });
  assert.deepEqual(parsed.map(({ remaining, unit }) => [remaining, unit]), [[12.5, "CNY"], [0, "USD"]]);
  assert.equal(parsed[0]?.label, "DeepSeek API余额", "API balance is visibly distinct from the Harness wallet");
  assert.deepEqual(deepSeekBalanceEntries({ balance_infos: [{ currency: "CNY" }] }), []);

  for (const value of [
    "https://api.deepseek.com",
    "https://api.deepseek.com/",
    "https://api.deepseek.com/v1",
    "https://api.deepseek.com/v1/",
    "https://api.deepseek.com/anthropic",
    "https://api.deepseek.com/anthropic/",
    "https://api.deepseek.com/anthropic/v1",
    "https://api.deepseek.com/beta",
  ]) {
    assert.equal(isDeepSeekOfficialBaseUrl(value), true, `${value} is an accepted official provider base`);
  }
  for (const value of [
    "http://api.deepseek.com",
    "https://api.deepseek.com.evil.example/v1",
    "https://user@api.deepseek.com/v1",
    "https://api.deepseek.com:8443/v1",
    "https://api.deepseek.com/admin/v1",
    "https://api.deepseek.com/v1?next=https://evil.example",
    "https://api.deepseek.com/v1/chat/completions",
    "https://api.deepseek.com/anthropic/messages",
    "https://api.deepseek.com/other",
  ]) assert.equal(isDeepSeekOfficialBaseUrl(value), false, `${value} is rejected`);

  // Claude Code binds DeepSeek through the official Anthropic-compatible surface; the
  // built-in balance template must stay reachable for that bound Bot route. Dropping the
  // credential proves the branch was selected without issuing any request.
  const anthropicDeepSeek = target("claude", "Anthropic-compatible DeepSeek route");
  anthropicDeepSeek.usage = {
    app: "claude-code", providerId: "p", apiSourceId: "source", providerType: "deepseek", model: "deepseek-chat",
    baseUrl: "https://api.deepseek.com/anthropic", apiKey: null, accessToken: null, userId: null,
    usageEnabled: true, usageScript: { enabled: true, language: "javascript", code: "" }, usageTemplateType: "balance",
    timeoutSeconds: 1, proxyUrl: null, proxyUrlInvalid: false, providerName: "DeepSeek", autoQueryIntervalMinutes: 0,
  };
  await assert.rejects(queryBalanceQuota(anthropicDeepSeek, new AbortController().signal), /DeepSeek usage credential unavailable/);
  anthropicDeepSeek.usage.baseUrl = "https://api.deepseek.com/anthropic/messages";
  await assert.rejects(queryBalanceQuota(anthropicDeepSeek, new AbortController().signal), /Provider has no supported usage query/);

  const deepSeekTarget = target("claude", "DeepSeek route");
  deepSeekTarget.usage = {
    app: "claude-code", providerId: "p", apiSourceId: "source", providerType: "deepseek", model: "deepseek-chat",
    baseUrl: "https://api.deepseek.com/v1", apiKey: "fixture-key", accessToken: null, userId: null,
    usageEnabled: false, usageScript: null, usageTemplateType: "balance", timeoutSeconds: 1,
    proxyUrl: null, proxyUrlInvalid: false, providerName: "DeepSeek", autoQueryIntervalMinutes: 0,
  };
  await assert.rejects(queryBalanceQuota(deepSeekTarget, new AbortController().signal), /Provider has no supported usage query/);
  deepSeekTarget.usage.usageEnabled = true;
  deepSeekTarget.usage.baseUrl = "https://api.deepseek.com.evil.example/v1";
  await assert.rejects(queryBalanceQuota(deepSeekTarget, new AbortController().signal), /Provider has no supported usage query/);

  // An executable CC Switch script remains authoritative and runs before the built-in template.
  deepSeekTarget.usage.baseUrl = "https://api.deepseek.com/v1";
  deepSeekTarget.usage.usageScript = "({ request: null })";
  await assert.rejects(queryBalanceQuota(deepSeekTarget, new AbortController().signal), /usage script request is missing/);

  const officialClaude = target("claude", "Official Claude semantics");
  officialClaude.usage = { ...deepSeekTarget.usage, usageEnabled: false, usageScript: null, usageTemplateType: "official_subscription", accessToken: null };
  await assert.rejects(queryBalanceQuota(officialClaude, new AbortController().signal), /official Claude OAuth token unavailable/);
}

async function testCcSwitchUsageRuntimeCredentialFallback(): Promise<void> {
  const homePath = mkdtempSync(join(tmpdir(), "penguin-quota-ccs-"));
  const configDirectory = join(homePath, ".cc-switch");
  mkdirSync(configDirectory);
  const database = new DatabaseSync(join(configDirectory, "cc-switch.db"));
  try {
    database.exec(`CREATE TABLE providers (
      id TEXT, app_type TEXT, name TEXT, provider_type TEXT, is_current INTEGER, sort_index INTEGER,
      settings_config TEXT, meta TEXT, usage_enabled INTEGER, usage_script TEXT, usage_api_key TEXT,
      usage_base_url TEXT, usage_access_token TEXT, usage_user_id TEXT, usage_timeout INTEGER
    )`);
    database.exec("CREATE TABLE provider_endpoints (provider_id TEXT, app_type TEXT, url TEXT)");
    database.exec("CREATE TABLE settings (key TEXT, value TEXT)");
    const settings = JSON.stringify({
      api_base: "https://api.deepseek.com/v1",
      env: { ANTHROPIC_AUTH_TOKEN: "fixture-runtime-token" },
      usageEnabled: true,
      templateType: "balance",
    });
    database.prepare(`INSERT INTO providers (id, app_type, name, provider_type, is_current, sort_index, settings_config,
      meta, usage_enabled, usage_script, usage_api_key, usage_base_url, usage_access_token, usage_user_id, usage_timeout)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      "selected-provider", "claude-code", "Fixture provider", "deepseek", 1, 0, settings, "{}", 1, null, null, null, null, null, 5,
    );
    const dshSettings = JSON.stringify({
      api_base: "https://api.deepseek.com/v1",
      env: { DEEPSEEK_API_KEY: "fixture-dsh-runtime-key" },
      usageEnabled: true,
      templateType: "balance",
    });
    database.prepare(`INSERT INTO providers (id, app_type, name, provider_type, is_current, sort_index, settings_config,
      meta, usage_enabled, usage_script, usage_api_key, usage_base_url, usage_access_token, usage_user_id, usage_timeout)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      "selected-dsh-provider", "dsh", "Fixture DSH provider", "deepseek", 1, 0, dshSettings, "{}", 1, null, null, null, null, null, 5,
    );
    database.prepare("INSERT INTO provider_endpoints (provider_id, app_type, url) VALUES (?, ?, ?)")
      .run("selected-provider", "claude-code", "https://api.deepseek.com/v1");
    database.prepare("INSERT INTO provider_endpoints (provider_id, app_type, url) VALUES (?, ?, ?)")
      .run("selected-dsh-provider", "dsh", "https://api.deepseek.com/v1");
  } finally {
    database.close();
  }
  try {
    const selectedSource = "cc-switch:api:claude-code:selected-provider";
    const context = readCcSwitchUsageContext("claude-code", selectedSource, homePath);
    assert.equal(context?.apiKey, "fixture-runtime-token", "runtime auth token is used only as a same-provider usage-key fallback");
    assert.equal(context?.usageTemplateType, "balance");
    assert.equal(readCcSwitchUsageContext("claude-code", "cc-switch:api:claude-code:other-provider", homePath), null,
      "a nonmatching selected-source identity cannot receive the provider credential");
    const dshContext = readCcSwitchUsageContext("dsh", "cc-switch:api:dsh:selected-dsh-provider", homePath);
    assert.equal(dshContext?.app, "dsh");
    assert.equal(dshContext?.apiKey, "fixture-dsh-runtime-key", "the selected DSH provider's own runtime key is available to its balance query");
    assert.equal(dshContext?.usageTemplateType, "balance");
    const dshRoute = { ...target("custom", "DeepSeek Harness Bot"), usage: { ...dshContext!, apiKey: null } };
    await assert.rejects(queryBalanceQuota(dshRoute, new AbortController().signal), /DeepSeek usage credential unavailable/,
      "a DSH balance query fails closed when its own API key is absent");
    assert.equal(readCcSwitchUsageContext("dsh", "cc-switch:api:dsh:selected-provider", homePath), null,
      "a credential from another app/source cannot be reused for the DSH Bot route");
  } finally {
    rmSync(homePath, { recursive: true, force: true });
  }
}

async function testErrorClassificationAndUnsupported(): Promise<void> {
  const cases: unknown[] = [
    new Error("HTTP 401 unauthorized SECRET"), new Error("HTTP 429 rate limit"),
    new BalanceQuotaNetworkError("network", "private endpoint"), new Error("request timeout private detail"),
  ];
  const details: string[] = [];
  for (const failure of cases) {
    const manager = new BalanceQuotaManager(() => target(), async () => { throw failure; });
    const snapshot = await manager.refresh(true);
    assert.equal(snapshot.state, "error");
    assert.equal(manager.status().state, "error", "the latest failure remains visible to a status poll");
    details.push(snapshot.detail);
    assert.equal(snapshot.detail.includes("SECRET"), false);
    assert.equal(snapshot.detail.includes("private detail"), false);
    assert.equal(snapshot.detail.includes("private endpoint"), false);
    manager.dispose();
  }
  assert.equal(new Set(details).size, cases.length, "authentication, rate, network, and timeout failures remain distinguishable");
  const unsupported = new BalanceQuotaManager(() => target("custom"));
  assert.equal((await unsupported.refresh(true)).state, "unsupported");
  unsupported.dispose();
  const staticFallback = target("claude", "static-default");
  await assert.rejects(queryBalanceQuota(staticFallback, new AbortController().signal), /Provider has no supported usage query/);
}

async function testCacheStaleAndManualOverlap(): Promise<void> {
  let fail = false;
  let count = 0;
  const manager = new BalanceQuotaManager(() => target(), async () => {
    count += 1;
    if (fail) throw new Error("HTTP 503 private response");
    return [entry()];
  });
  const first = await manager.refresh(true);
  assert.equal(first.state, "success");
  fail = true;
  const stale = await manager.refresh(true);
  assert.equal(stale.state, "stale");
  assert.equal(stale.entries[0]?.remaining, 75);
  assert.equal(stale.detail.includes("private response"), false);
  assert.equal(manager.status().state, "stale", "status polls retain a failed refresh while the cache is fresh");
  assert.equal(manager.status().detail, stale.detail, "status polls preserve the sanitized failure explanation");
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 11 * 60 * 1000;
    assert.equal(manager.status().state, "stale", "cache expiry does not replace a real refresh failure with a generic cache label");
    assert.equal(manager.status().detail, stale.detail);
    fail = false;
    assert.equal((await manager.refresh(true)).state, "success");
    assert.equal(manager.status().state, "success", "the next success clears the retained failure");
  } finally {
    Date.now = realNow;
  }
  manager.dispose();

  let selectedTarget = {
    ...target("custom", "DeepSeek Harness Bot"),
    ccSwitchApiSourceId: "cc-switch:api:dsh:provider-1",
    usage: {
      app: "dsh" as const, providerId: "provider-1", apiSourceId: "cc-switch:api:dsh:provider-1",
      providerType: "deepseek", model: "deepseek-chat", baseUrl: "https://api.deepseek.com/v1",
      apiKey: "first-fixture-key", accessToken: null, userId: null, usageEnabled: true,
      usageScript: null, usageTemplateType: "balance", timeoutSeconds: 5, proxyUrl: null,
      proxyUrlInvalid: false, providerName: "DeepSeek", autoQueryIntervalMinutes: 0,
    },
  } satisfies BalanceQuotaQueryTarget;
  let dshCalls = 0;
  const dshManager = new BalanceQuotaManager(() => selectedTarget, async () => [entry(++dshCalls === 1 ? 70 : 20)]);
  assert.equal((await dshManager.refresh(true)).entries[0]?.remaining, 70);
  selectedTarget = { ...selectedTarget, usage: { ...selectedTarget.usage!, apiKey: "second-fixture-key" } };
  assert.equal(dshManager.status().state, "idle", "changing DSH usage credentials invalidates the old query snapshot");
  assert.equal((await dshManager.refresh()).entries[0]?.remaining, 20);
  assert.equal(dshCalls, 2, "a changed DSH query identity performs a fresh Bot-bound query");
  dshManager.dispose();

  const expired = new BalanceQuotaManager(() => target(), async () => [entry()]);
  await expired.refresh(true);
  const realNowForExpiry = Date.now;
  try {
    Date.now = () => realNowForExpiry() + 11 * 60 * 1000;
    const snapshot = expired.status();
    assert.equal(snapshot.state, "expired", "expiry without a failed attempt has its own state");
    assert.equal(snapshot.entries[0]?.remaining, 75, "expired success data remains visible");
  } finally {
    Date.now = realNowForExpiry;
    expired.dispose();
  }

  const releases: Array<(entries: BalanceQuotaEntry[]) => void> = [];
  let calls = 0;
  const overlap = new BalanceQuotaManager(() => target(), async () => {
    calls += 1;
    return new Promise((resolve) => { releases.push(resolve); });
  });
  const ordinary = overlap.refresh(true);
  const manualOne = overlap.refresh(true, { manual: true });
  const manualTwo = overlap.refresh(true, { manual: true });
  releases.shift()!([entry()]);
  for (let attempt = 0; attempt < 20 && releases.length === 0; attempt += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(releases.length, 1, "the manual refresh starts after the original in-flight query settles");
  releases.shift()!([entry()]);
  await Promise.all([ordinary, manualOne, manualTwo]);
  assert.equal(calls, 2, "one pending query is followed by one shared forced manual refresh");
  overlap.dispose();
}

function testAutoRefreshIntervalChangesReschedule(): void {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const delays: number[] = [];
  let timerId = 0;
  globalThis.setTimeout = ((handler: (...args: never[]) => void, delay?: number) => {
    delays.push(delay ?? 0);
    return ++timerId as unknown as ReturnType<typeof setTimeout>;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = (() => undefined) as typeof clearTimeout;
  let current: BalanceQuotaQueryTarget = { ...target(), autoQueryIntervalOverrideMinutes: 5 };
  const defaultUsage = { autoQueryIntervalMinutes: 30 } as NonNullable<BalanceQuotaQueryTarget["usage"]>;
  const manager = new BalanceQuotaManager(() => current, async () => [entry()]);
  try {
    manager.syncAutoRefresh();
    current = { ...current, autoQueryIntervalOverrideMinutes: 15 };
    manager.syncAutoRefresh();
    current = { ...current, autoQueryIntervalOverrideMinutes: undefined, usage: defaultUsage };
    manager.syncAutoRefresh();
    assert.deepEqual(delays, [5 * 60_000, 15 * 60_000, 30 * 60_000], "override and Provider default changes replace the timer without changing target identity");
  } finally {
    manager.dispose();
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
}

async function testCollectionPartialFailure(): Promise<void> {
  const targets = [target("claude", "Good provider"), target("codex", "Bad provider")];
  const manager = new BalanceQuotaCollectionManager(() => targets, async (item) => {
    if (item.providerName === "Bad provider") throw new Error("401 secret response body");
    return [entry(40)];
  });
  const snapshots = await manager.refresh();
  assert.equal(snapshots.length, 2);
  assert.equal(snapshots.find((item) => item.providerName === "Good provider")?.snapshot.state, "success");
  const failed = snapshots.find((item) => item.providerName === "Bad provider")?.snapshot;
  assert.equal(failed?.state, "error");
  assert.equal(failed?.detail.includes("secret"), false);
  manager.dispose();
}

async function testBotRoutesAndCollectionIdentityFanout(): Promise<void> {
  const routes = resolveBalanceQuotaBotRoutes({
    wechatEnabled: true,
    activeWeChatAccountId: "wx-active",
    wechatAccounts: [{ id: "wx-old" }, { id: "wx-active" }],
    qqAccounts: [{ id: "qq-on", enabled: true }, { id: "qq-off", enabled: false }],
    feishuAccounts: [{ id: "fs-on", enabled: true }],
    dingtalkAccounts: [{ id: "dt-off", enabled: false }, { id: "dt-on", enabled: true }],
  });
  assert.deepEqual(routes.map(({ platform, label }) => [platform, label]), [
    ["wechat", "WeChat Bot 1"], ["qq", "QQ Bot 1"], ["feishu", "Feishu Bot 1"], ["dingtalk", "DingTalk Bot 1"],
  ]);
  assert.equal(routes[0]?.accountId, "wx-active", "WeChat uses the configured active record");
  const inactiveWechat = resolveBalanceQuotaBotRoutes({
    wechatEnabled: false, activeWeChatAccountId: "wx-active", wechatAccounts: [{ id: "wx-active" }],
    qqAccounts: [], feishuAccounts: [], dingtalkAccounts: [],
  });
  assert.equal(inactiveWechat.length, 0, "WeChat global disable excludes the active record");
  const boundCalls: Array<[string, string]> = [];
  const bound = resolveBoundBalanceQuotaBotRoutes({
    wechatEnabled: true, activeWeChatAccountId: "wx-active", wechatAccounts: [{ id: "wx-active" }],
    qqAccounts: [{ id: "qq-on", enabled: true }], feishuAccounts: [], dingtalkAccounts: [],
  }, (platform, accountId) => {
    boundCalls.push([platform, accountId]);
    return accountId === "qq-on" ? "fallback-agent" : "";
  });
  assert.deepEqual(boundCalls, [["wechat", "wx-active"], ["qq", "qq-on"]]);
  assert.deepEqual(bound.map((route) => route.agentId), ["fallback-agent"], "unbound/unsupported routes fail closed when binding resolution returns no eligible Agent");

  const shared = { ...target("claude", "Shared auth"), usage: { app: "claude-code" as const, providerId: "p", apiSourceId: "source", providerType: "claude", model: "m", baseUrl: "https://example.invalid", apiKey: "fake-key", accessToken: null, userId: null, usageEnabled: true, usageScript: null, usageTemplateType: "official_subscription", timeoutSeconds: 10, proxyUrl: null, proxyUrlInvalid: false, providerName: "Shared", autoQueryIntervalMinutes: 0 } };
  const sameWithSecondAgentAlias = { ...shared, agentName: "Feishu bound agent", providerName: "Display alias" };
  const sameWithDifferentModel = { ...shared, model: "model-2", usage: { ...shared.usage, model: "m-2" } };
  const sameWithSecondAuth = { ...shared, providerName: "Distinct auth", usage: { ...shared.usage, apiKey: "other-fake-key" } };
  let queryTargets: BalanceQuotaQueryTarget[] = [
    { ...shared, channelLabels: ["QQ Bot 1"] },
    { ...sameWithSecondAgentAlias, channelLabels: ["Feishu Bot 1"] },
    { ...sameWithDifferentModel, channelLabels: ["DingTalk Bot 1"] },
    { ...sameWithSecondAuth, channelLabels: ["DingTalk Bot 1"] },
  ];
  let calls = 0;
  const collection = new BalanceQuotaCollectionManager(() => queryTargets, async () => { calls += 1; return [entry(33)]; });
  const snapshots = await collection.refresh();
  assert.equal(calls, 3, "same provider/model/auth/query context is queried once; distinct model and auth remain separate");
  assert.equal(snapshots.length, 4, "one renderer row per Bot even when the query is shared");
  assert.deepEqual(snapshots.map((item) => item.botLabel), ["QQ Bot 1", "Feishu Bot 1", "DingTalk Bot 1", "DingTalk Bot 1"]);
  assert.deepEqual(snapshots.map((item) => item.channelLabels), [["QQ Bot 1"], ["Feishu Bot 1"], ["DingTalk Bot 1"], ["DingTalk Bot 1"]]);
  assert.equal(snapshots[1]?.agentName, "Feishu bound agent", "dedup must preserve each Bot's bound Agent metadata");
  assert.equal(snapshots[0]?.displayGroupId, snapshots[1]?.displayGroupId, "same query target fan-out shares an ephemeral Dock grouping id");
  assert.match(snapshots[0]?.displayGroupId ?? "", /^[0-9a-f-]{36}$/i, "the display grouping id is a random opaque UUID");
  assert.notEqual(snapshots[0]?.displayGroupId, snapshots[2]?.displayGroupId, "a different backing model gets a separate Dock grouping id");
  assert.notEqual(snapshots[0]?.displayGroupId, snapshots[3]?.displayGroupId, "a different credential context gets a separate Dock grouping id");
  const dockGroups = groupBalanceQuotaDockSnapshots(snapshots);
  assert.equal(dockGroups.length, 3, "actual collection fan-out rows group by target identity and exact model");
  assert.deepEqual(dockGroups[0]?.members.map((member) => member.botLabel), ["QQ Bot 1", "Feishu Bot 1"]);
  assert.equal(snapshots[0]?.snapshot.entries[0]?.remaining, 33);
  assert.equal(snapshots[0]?.snapshot, snapshots[1]?.snapshot, "the same collection manager fans out one snapshot object to all Bot routes");
  assert.deepEqual(snapshots[0]?.snapshot.entries, snapshots[1]?.snapshot.entries);
  assert.equal(JSON.stringify(snapshots).includes("fake-key"), false);
  assert.equal(JSON.stringify(snapshots).includes("other-fake-key"), false);
  assert.equal(JSON.stringify(snapshots).includes("wx-active"), false);
  assert.equal(JSON.stringify(snapshots).includes("accountId"), false);

  const firstGroupId = snapshots[0]?.displayGroupId;
  queryTargets = queryTargets.map((item) => ({
    ...item,
    usage: item.usage ? { ...item.usage, autoQueryIntervalMinutes: 5 } : null,
  }));
  const afterIntervalChange = collection.status();
  assert.deepEqual(afterIntervalChange.map((item) => item.displayGroupId), snapshots.map((item) => item.displayGroupId), "rebuilding a manager for an interval change preserves its ephemeral grouping id");
  assert.equal(afterIntervalChange[0]?.displayGroupId, firstGroupId, "the same collection target keeps one grouping id across status calls");
  assert.equal(calls, 3, "status and interval replacement do not issue another quota query");
  collection.dispose();
}

function testBalanceQuotaDockGrouping(): void {
  const sharedSnapshot = snapshotFor("success", "ok", [entry(33)]);
  const row = (overrides: Partial<BalanceQuotaProviderSnapshot> = {}): BalanceQuotaProviderSnapshot => ({
    displayGroupId: "ephemeral-group-1",
    botLabel: "QQ Bot 1",
    agentName: "Agent One",
    providerName: "Provider One",
    model: "model-a",
    channelLabels: ["QQ Bot 1"],
    snapshot: sharedSnapshot,
    ...overrides,
  });
  const providers = [
    row(),
    row({ botLabel: "Feishu Bot 1", agentName: "Agent Alias", providerName: "Display Alias", channelLabels: ["Feishu Bot 1"] }),
    row({ botLabel: "DingTalk Bot 1", model: "model-b", channelLabels: ["DingTalk Bot 1"] }),
    row({ botLabel: "QQ Bot 2", displayGroupId: "ephemeral-group-2", channelLabels: ["QQ Bot 2"] }),
    row({ botLabel: "WeChat Bot 1", displayGroupId: undefined, channelLabels: ["WeChat Bot 1"] }),
    row({ botLabel: "WeChat Bot 2", displayGroupId: undefined, channelLabels: ["WeChat Bot 2"] }),
    row({ botLabel: "QQ Bot 3", model: "", channelLabels: ["QQ Bot 3"] }),
    row({ botLabel: "QQ Bot 4", model: "", channelLabels: ["QQ Bot 4"] }),
    row({ botLabel: "OpenAI Bot 1", displayGroupId: "codex-account-group", model: "自动选择", channelLabels: ["OpenAI Bot 1"] }),
    row({ botLabel: "OpenAI Bot 2", displayGroupId: "codex-account-group", model: " 自动选择 ", channelLabels: ["OpenAI Bot 2"] }),
    row({ botLabel: "OpenAI Bot 3", displayGroupId: "codex-account-group", model: "gpt-concrete", channelLabels: ["OpenAI Bot 3"] }),
  ];
  const before = providers.map((provider) => ({ ...provider, channelLabels: [...provider.channelLabels] }));
  const groups = groupBalanceQuotaDockSnapshots(providers);
  assert.equal(groups.length, 9, "only the same opaque collection id and exact model are grouped");
  assert.deepEqual(groups[0]?.members.map((member) => member.botLabel), ["QQ Bot 1", "Feishu Bot 1"], "Agent/provider display aliases do not split a real shared target");
  assert.deepEqual(groups[0]?.members.map((member) => member.agentName), ["Agent One", "Agent Alias"], "all member Agent labels remain available to the Dock header tooltip");
  assert.equal(groups[0]?.snapshot, sharedSnapshot, "grouping renders one source snapshot rather than summing the same quota entries");
  assert.equal(groups[1]?.model, "model-b", "a different model stays in its own group");
  assert.equal(groups[2]?.members[0]?.displayGroupId, "ephemeral-group-2", "different authorization groups stay separate");
  assert.equal(groups[3]?.members.length, 1, "rows without a grouping id fail closed");
  assert.equal(groups[4]?.members.length, 1, "missing grouping ids do not merge other Bot rows");
  assert.equal(groups[5]?.members.length, 1, "rows without a known model fail closed");
  assert.equal(groups[6]?.members.length, 1, "unknown-model rows stay separate from each other");
  assert.equal(groups[7]?.model, "自动选择", "Dock caption filtering does not rewrite the raw model used by grouping");
  assert.equal(groups[7]?.members.length, 2, "the same account-level automatic target still groups by its raw model identity");
  assert.equal(groups[8]?.model, "gpt-concrete", "a concrete model remains a separate raw-model group");
  assert.equal(balanceQuotaDockModelCaption(" 自动选择 "), "", "the automatic-selection sentinel is omitted from the Dock caption");
  assert.equal(balanceQuotaDockModelCaption("  "), "", "missing model text is omitted from the Dock caption");
  assert.equal(balanceQuotaDockModelCaption(" gpt-concrete "), "gpt-concrete", "a concrete model remains visible without guessing an alias");
  assert.deepEqual(providers, before, "Dock grouping does not mutate the per-Bot provider rows");
}

async function testCollectionOverflowIsExplicit(): Promise<void> {
  const targets = Array.from({ length: 10 }, (_, index) => ({
    ...target("custom", `Provider ${index}`),
    usage: { usageEnabled: true, usageTemplateType: "custom", apiKey: `fake-${index}` } as unknown as BalanceQuotaQueryTarget["usage"],
    channelLabels: [`QQ Bot ${index + 1}`],
  }));
  let calls = 0;
  const collection = new BalanceQuotaCollectionManager(() => targets, async () => { calls += 1; return [entry()]; });
  const snapshots = await collection.refresh();
  assert.equal(calls, 8);
  assert.equal(snapshots.length, 9);
  assert.match(snapshots.at(-1)?.snapshot.detail ?? "", /2 additional configured Bot quota target/);
  assert.equal(JSON.stringify(snapshots).includes("fake-"), false);
  collection.dispose();
}

async function testBalanceQuotaBandContract(): Promise<void> {
  const periods = officialClaudeEntries({ five_hour: { utilization: 0 }, seven_day: { utilization: 15 }, seven_day_sonnet: { utilization: 82 } });
  const scoped = { id: "scoped", label: "Sonnet", durationSeconds: 18_000, unit: "%", remaining: 20 };
  const credits = { id: "credits", label: "余额", unit: "credits", remaining: 30, total: 120 };
  const currency = { id: "cny", label: "账户余额", unit: "CNY", remaining: 43.71 };
  const unknownPercent = { id: "unknown", label: "额度用量", durationSeconds: 3_600, unit: "%" };
  assert.deepEqual(
    [...periods, scoped, credits, currency].map((item) => [balanceQuotaBandKind(item), balanceQuotaBandPercent(item)]),
    [["five-hour", 0], ["seven-day", 15], ["seven-day", 82], ["five-hour", 80], ["balance", 25], ["balance", 100]],
    "period rows keep their used width and identity; balances use the balance tint with remaining/total or a full row",
  );
  assert.equal(balanceQuotaBandPercent(unknownPercent), undefined, "an unmeasurable percentage row stays band-less");
  assert.equal(balanceQuotaBandKind(unknownPercent), "balance");
}

function balance(remaining: number, unit = "CNY"): BalanceQuotaEntry {
  return { id: "deepseek-balance-1", label: "账户余额", remaining, unit };
}

async function testDshHarnessWalletContract(): Promise<void> {
  assert.equal(isSupportedDshWalletArgs("headless -"), true);
  assert.equal(isSupportedDshWalletArgs(""), true, "the production default invocation is headless");
  assert.equal(isSupportedDshWalletArgs("custom-profile -"), false, "unknown positional profiles cannot query the default wallet");
  assert.equal(isSupportedDshWalletArgs("headless --profile=custom -"), false);
  assert.equal(isSupportedDshWalletArgs("headless --patch=user.yml -"), false);
  const parsed = parseDshWalletEntries({
    status: "ready",
    value: [{ currency: "CNY", balance: "12.50" }, { currency: "USD", balance: "3.25" }],
    bonusWallets: [{ currency: "CNY", balance: "2.00" }],
  });
  assert.deepEqual(parsed.map((item) => [item.label, item.remaining, item.unit]), [
    ["Harness 充值钱包（CNY）", 12.5, "CNY"],
    ["Harness 充值钱包（USD）", 3.25, "USD"],
    ["Harness 赠送钱包（CNY）", 2, "CNY"],
  ]);
  assert.ok(parsed.every((item) => item.trackDailyUsage === false), "wallet balance changes are not inferred as daily usage");
  assert.ok(parsed.every((item) => balanceQuotaBandPercent(item) === undefined), "Harness wallets have no quota percentage meter");
  assert.throws(() => parseDshWalletEntries({ status: "ready", value: [{ currency: "CNY", balance: "Infinity" }], bonusWallets: [] }), DshHarnessWalletError);

  const directory = mkdtempSync(join(tmpdir(), "penguin-dsh-wallet-contract-"));
  const packageRoot = join(directory, "node_modules", "@deepseek-ai", "dsh");
  const scriptFile = join(packageRoot, "lib", "bin.js");
  const dshHome = join(directory, "dsh-home");
  mkdirSync(join(packageRoot, "lib"), { recursive: true });
  mkdirSync(dshHome, { recursive: true });
  writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "@deepseek-ai/dsh" }));
  writeFileSync(scriptFile, "fixture");
  writeFileSync(join(dshHome, ".credentials.yaml"), "fixture-credential-store");
  const credentialFile = join(dshHome, ".credentials.yaml");
  const profilePatch = join(dshHome, "profiles", "headless", "cordis.patch.yml");
  const fixtureEnv = { ...process.env, DSH_HOME: dshHome };
  let fixtureTarget = { command: "dsh", args: "headless -", workingDirectory: directory, credentialGeneration: currentDshWalletGeneration(fixtureEnv) };
  let disposed = false;
  let disposeThrows = false;
  let changeGrantAfterRequest = false;
  let changeProfilePatchDuringRequest = false;
  let parsedReads = 0;
  const accountRecord = (token: string) => ({ kind: "grant", payload: { version: 1, issuer: "https://platform.deepseek.com", token } });
  const sdk = {
    Context: class { credentials!: Record<string, (...args: never[]) => unknown>; authorization?: unknown; fiber = { dispose() { disposed = true; if (disposeThrows) throw new Error("fixture cleanup failure"); } }; },
    PlatformAccount: class {
      constructor(private readonly ctx: { credentials: { readRecord(key: string): Promise<unknown>; deleteRecord(): Promise<void> } }, config: Record<string, unknown>) {
        assert.equal(config.platformOrigin, "https://platform.deepseek.com", "the official account origin is fixed");
        assert.equal(config.balanceTimeoutMs, 15_000);
      }
      async getBalance(client: Record<string, unknown>): Promise<unknown> {
        assert.deepEqual(client, { version: "1", locale: "zh-CN", timezoneOffsetSeconds: client.timezoneOffsetSeconds });
        assert.ok(await this.ctx.credentials.readRecord("deepseek-account-platform/default"));
        await assert.rejects(this.ctx.credentials.deleteRecord(), { code: "EREADONLY" }, "SDK cleanup cannot mutate the account file");
        if (changeProfilePatchDuringRequest) writeFileSync(profilePatch, "- id: fixture-model-overlay\n  enabled: false\n", "utf8");
        return { status: "ready", value: [{ currency: "CNY", balance: "12.50" }], bonusWallets: [{ currency: "USD", balance: "1.00" }] };
      }
    },
    credentialKey: () => "deepseek-account-platform/default",
    parseCredentialsDocument: () => {
      parsedReads += 1;
      const token = changeGrantAfterRequest && parsedReads >= 3 ? "fixture-token-b" : "fixture-token-a";
      return { records: new Map([["deepseek-account-platform/default", accountRecord(token)]]) };
    },
    resolveCredentialPath: () => credentialFile,
    resolveDshHome: () => dshHome,
  };
  const resolved = { file: process.execPath, prefixArgs: [scriptFile] };
  const loader = async () => sdk as never;
  const query = (target = fixtureTarget) => queryDshHarnessWallet(target, new AbortController().signal, resolved, loader, fixtureEnv);
  try {
    const initialGeneration = fixtureTarget.credentialGeneration;
    const entries = await query();
    assert.deepEqual(entries.map((item) => [item.unit, item.remaining]), [["CNY", 12.5], ["USD", 1]]);
    assert.equal(disposed, true, "the isolated SDK context is disposed after the query");
    mkdirSync(join(dshHome, "profiles", "headless"), { recursive: true });
    writeFileSync(profilePatch, "- id: fixture-model-overlay\n  enabled: !!js/function () => true\n", "utf8");
    fixtureTarget = { ...fixtureTarget, credentialGeneration: currentDshWalletGeneration(fixtureEnv) };
    assert.notEqual(fixtureTarget.credentialGeneration, initialGeneration, "adding a headless account-control patch changes the wallet generation");
    disposed = false;
    const patchedProfileEntries = await query();
    assert.equal(patchedProfileEntries.length, 2, "an unrelated standard profile JS patch does not hide the official wallet source");
    assert.equal(disposed, true);
    const profileAddedGeneration = fixtureTarget.credentialGeneration;
    writeFileSync(profilePatch, "- id: fixture-model-overlay\n  enabled: false\n", "utf8");
    const profileModifiedGeneration = currentDshWalletGeneration(fixtureEnv);
    assert.notEqual(profileModifiedGeneration, profileAddedGeneration, "modifying a profile account-control patch changes the wallet generation");
    fixtureTarget = { ...fixtureTarget, credentialGeneration: profileModifiedGeneration };
    writeFileSync(profilePatch, "- id: deepseek-account-platform\n  platformOrigin: https://custom.invalid\n", "utf8");
    fixtureTarget = { ...fixtureTarget, credentialGeneration: currentDshWalletGeneration(fixtureEnv) };
    await assert.rejects(
      query(),
      { kind: "unsupported" },
      "account-origin or credential-store overrides are not evaluated or queried",
    );
    const profileBeforeDelete = fixtureTarget.credentialGeneration;
    rmSync(profilePatch);
    const profileDeletedGeneration = currentDshWalletGeneration(fixtureEnv);
    assert.notEqual(profileDeletedGeneration, profileBeforeDelete, "deleting a profile patch changes the wallet generation");
    fixtureTarget = { ...fixtureTarget, credentialGeneration: profileDeletedGeneration };
    const generationA = currentDshWalletGeneration(fixtureEnv);
    const homePatch = join(dshHome, "cordis.patch.yml");
    writeFileSync(homePatch, "- id: fixture-home-overlay\n  enabled: false\n", "utf8");
    const homePatchGeneration = currentDshWalletGeneration(fixtureEnv);
    assert.notEqual(homePatchGeneration, generationA, "adding the global account-control patch changes the wallet generation");
    writeFileSync(homePatch, "- id: fixture-home-overlay\n  enabled: true\n", "utf8");
    const homePatchModifiedGeneration = currentDshWalletGeneration(fixtureEnv);
    assert.notEqual(homePatchModifiedGeneration, homePatchGeneration, "modifying the global account-control patch changes the wallet generation");
    rmSync(homePatch);
    const homePatchDeletedGeneration = currentDshWalletGeneration(fixtureEnv);
    assert.notEqual(homePatchDeletedGeneration, homePatchModifiedGeneration, "deleting the global account-control patch changes the wallet generation");
    writeFileSync(credentialFile, "credential-store-changed");
    const generationB = currentDshWalletGeneration(fixtureEnv);
    fixtureTarget = { ...fixtureTarget, credentialGeneration: generationB };
    assert.notEqual(generationA, generationB, "a grant replacement immediately changes the cache generation");
    assert.notEqual(
      dshWalletTargetIdentity({ ...fixtureTarget, credentialGeneration: generationA }),
      dshWalletTargetIdentity({ ...fixtureTarget, credentialGeneration: generationB }),
      "same Agent/profile cannot keep the previous account's cached wallet after a grant change",
    );

    const managerDir = join(directory, "quota-cache");
    mkdirSync(managerDir, { recursive: true });
    let managerRuntime = { ...fixtureTarget, credentialGeneration: "cached-source-a" };
    const manager = new BalanceQuotaManager(
      () => ({ ...target("custom", "Harness cache fixture"), dshRuntime: managerRuntime }),
      async (resolvedTarget) => {
        if (resolvedTarget.dshRuntime?.credentialGeneration === "cached-source-a") return [balance(55)];
        throw new DshHarnessWalletError("unsupported");
      },
      new BalanceQuotaDailyTracker(() => join(managerDir, "daily.json")),
    );
    const cachedA = await manager.refresh(true);
    assert.equal(cachedA.entries[0]?.remaining, 55);
    managerRuntime = { ...managerRuntime, credentialGeneration: "cached-source-b" };
    const switchedStatus = manager.status();
    assert.equal(switchedStatus.state, "idle");
    assert.equal(switchedStatus.entries.length, 0, "changing DSH account-source generation cannot show the previous wallet cache");
    const switchedQuery = await manager.refresh(true);
    assert.equal(switchedQuery.state, "unsupported");
    assert.equal(switchedQuery.entries.length, 0, "an unsupported replacement source does not retain stale account A values");
    manager.dispose();

    parsedReads = 0;
    disposed = false;
    disposeThrows = true;
    changeGrantAfterRequest = false;
    changeProfilePatchDuringRequest = true;
    writeFileSync(profilePatch, "- id: fixture-model-overlay\n  enabled: true\n", "utf8");
    fixtureTarget = { ...fixtureTarget, credentialGeneration: currentDshWalletGeneration(fixtureEnv) };
    await assert.rejects(
      query(),
      { kind: "unsupported" },
      "an account-control patch changed during the request discards the result",
    );
    assert.equal(disposed, true);
    disposeThrows = false;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function testDailyBalanceTracking(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "penguin-quota-daily-"));
  const filePath = join(dir, "balance-quota-daily.json");
  // Fixed local times so the assertions do not depend on the machine clock.
  const morning = new Date(2026, 9, 9, 9, 0, 0).getTime();
  const noon = new Date(2026, 9, 9, 13, 0, 0).getTime();
  const evening = new Date(2026, 9, 9, 20, 0, 0).getTime();
  const nextMorning = new Date(2026, 9, 10, 9, 0, 0).getTime();
  const laterWeek = new Date(2026, 9, 13, 9, 0, 0).getTime();

  try {
    const tracker = new BalanceQuotaDailyTracker(() => filePath);
    const first = tracker.apply("provider", [balance(45)], morning);
    assert.equal(first[0]?.dayBaseline, 45, "the first reading of a day becomes that day's baseline");
    assert.equal(first[0]?.dayUsed, undefined, "one observation cannot establish daily usage");
    assert.equal(first[0]?.dailyUsageKnown, false);
    assert.equal(balanceQuotaDisplayValue(first[0]!), "¥45.00", "the first balance shows the amount without claiming zero usage");
    assert.equal(balanceQuotaDisplayValue({ ...first[0]!, dayUsed: 0, dailyUsageKnown: false }), "¥45.00", "an explicit unknown marker suppresses a misleading zero-use label");

    const later = tracker.apply("provider", [balance(43.71)], noon);
    assert.equal(later[0]?.dayBaseline, 45, "the day baseline stays fixed once it is set");
    assert.ok(Math.abs((later[0]?.dayUsed ?? 0) - 1.29) < 1e-9);
    assert.equal(balanceQuotaDisplayValue(later[0]!), "已用 ¥1.29", "a metered balance reports today's spend, not a share of it");
    assert.equal(balanceQuotaDisplayLabel(later[0]!), "今日用量");
    assert.match(balanceQuotaDayBalanceText(later[0]!), /^余 .*43\.71$/);
    assert.equal(balanceQuotaDayBalanceText({ ...later[0]!, remaining: undefined }), "", "a missing balance cannot produce a trailing amount");
    assert.match(balanceQuotaDayDetailText(later[0]!), /^今日起点 .*45\.00 · 今日已用 .*1\.29 · 当前余额 .*43\.71$/);
    assert.equal(balanceQuotaDayDetailText(entry()), "", "quota rows carry no daily hover detail");
    assert.equal(balanceQuotaBandKind(later[0]!), "balance");
    assert.equal(balanceQuotaBandPercent(later[0]!), 100, "a metered account is not a quota, so its row keeps the plain tint");
    assert.equal(balanceQuotaUsageLevel(later[0]!), undefined, "a currency amount carries no quota severity");
    assert.equal(balanceQuotaUsageLevel(entry(5)), "high", "quota windows keep their severity buckets");

    const topped = tracker.apply("provider", [balance(50)], evening);
    assert.ok(Math.abs((topped[0]?.dayUsed ?? 0) - 1.29) < 1e-9, "a top-up does not erase the amount already spent today");
    const spentAgain = tracker.apply("provider", [balance(48.71)], evening);
    assert.ok(Math.abs((spentAgain[0]?.dayUsed ?? 0) - 2.58) < 1e-9, "usage keeps accumulating from successive readings");

    const rollover = tracker.apply("provider", [balance(47)], nextMorning);
    assert.equal(rollover[0]?.dayBaseline, 48.71, "the last reading of the previous day stands in for the 00:00 value");
    assert.ok(Math.abs((rollover[0]?.dayUsed ?? 0) - 1.71) < 1e-9, "spend between the last reading and the new day counts toward the new day");
    assert.equal(tracker.apply("provider", [entry(50)], nextMorning)[0]?.dayUsed, undefined, "quota window rows are never given a day baseline");

    const gap = tracker.apply("provider", [balance(30)], laterWeek);
    assert.equal(gap[0]?.dayBaseline, 30, "a gap longer than one day has no usable baseline, so tracking restarts");
    assert.equal(gap[0]?.dayUsed, undefined, "a gap restart also leaves usage unknown until a second reading");

    const empty = tracker.apply("empty-account", [balance(0)], laterWeek);
    assert.equal(empty[0]?.dayBaseline, 0);
    assert.equal(balanceQuotaDisplayValue(empty[0]!), "¥0.00", "an empty account has nothing to meter, so it keeps the plain balance");
    assert.equal(balanceQuotaDayBalanceText(empty[0]!), "");
    assert.equal(balanceQuotaBandPercent(empty[0]!), 100, "an empty account keeps the plain full-width tint");

    // A day that opens at zero can still be metered after a top-up is spent. The
    // zero baseline must not hide observed spend until the next calendar day.
    const zeroStart = tracker.apply("funded-account", [balance(0)], morning);
    assert.equal(zeroStart[0]?.dayBaseline, 0);
    assert.equal(balanceQuotaDisplayValue(zeroStart[0]!), "¥0.00");
    const toppedUp = tracker.apply("funded-account", [balance(50)], noon);
    assert.equal(toppedUp[0]?.dayUsed, 0, "a top-up is not spend");
    assert.equal(balanceQuotaDisplayValue(toppedUp[0]!), "¥50.00", "a funded account without observed spend keeps the plain balance");
    const spentAfterTopUp = tracker.apply("funded-account", [balance(48.75)], evening);
    assert.ok(Math.abs((spentAfterTopUp[0]?.dayUsed ?? 0) - 1.25) < 1e-9);
    assert.equal(balanceQuotaDisplayValue(spentAfterTopUp[0]!), "已用 ¥1.25", "spend observed after a zero-baseline top-up is still daily usage");
    assert.equal(balanceQuotaDisplayLabel(spentAfterTopUp[0]!), "今日用量");
    assert.match(balanceQuotaDayBalanceText(spentAfterTopUp[0]!), /^余 .*48\.75$/);

    tracker.flush(laterWeek);
    const restored = new BalanceQuotaDailyTracker(() => filePath);
    const afterRestart = restored.apply("provider", [balance(30)], laterWeek);
    assert.equal(afterRestart[0]?.dayBaseline, 30, "the day baseline survives a restart");
    const restoredSpend = restored.apply("provider", [balance(28)], laterWeek);
    assert.ok(Math.abs((restoredSpend[0]?.dayUsed ?? 0) - 2) < 1e-9, "accumulated usage also survives a restart");

    let manager = new BalanceQuotaManager(() => target("codex", "DeepSeek"), async () => [balance(45)], new BalanceQuotaDailyTracker(() => filePath));
    const opened = await manager.refresh(true);
    assert.equal(opened.entries[0]?.dayBaseline, 45, "the manager attaches the day baseline to a successful snapshot");
    assert.equal(opened.entries[0]?.dayUsed, undefined, "the public snapshot does not claim first-read usage is zero");
    manager.dispose();

    manager = new BalanceQuotaManager(() => target("codex", "DeepSeek"), async () => { throw new Error("boom"); }, new BalanceQuotaDailyTracker(() => filePath));
    const failed = await manager.refresh(true);
    assert.equal(failed.state, "error");
    assert.equal(failed.entries.length, 0, "a failed query produces no day baseline");
    manager.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function run(): Promise<void> {
  await testParsersAndSanitization();
  await testBalanceQuotaBandContract();
  await testDshHarnessWalletContract();
  await testDailyBalanceTracking();
  await testDeepSeekBalanceAndTemplateGates();
  await testCcSwitchUsageRuntimeCredentialFallback();
  await testErrorClassificationAndUnsupported();
  await testCacheStaleAndManualOverlap();
  testAutoRefreshIntervalChangesReschedule();
  await testCollectionPartialFailure();
  await testBotRoutesAndCollectionIdentityFanout();
  testBalanceQuotaDockGrouping();
  await testCollectionOverflowIsExplicit();
}

run().then(() => console.log("Balance quota self-test passed")).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
