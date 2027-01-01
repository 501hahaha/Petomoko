const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { connect } = require("./cdp.cjs");

const root = path.resolve(__dirname, "../..");
const outputRoot = path.join(root, "out");
const scratch = path.join(outputRoot, `agent-settings-ui-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
const userData = path.join(scratch, "user-data");
const bin = path.join(scratch, "fixture-bin");
const fixtureDirectory = path.join(bin, "node_modules", "fixture-agent");
const fixture = path.join(fixtureDirectory, "agent-fixture.cjs");
const nodeShim = path.join(bin, "node.exe");
const report = { visibleSettingsWindow: false, dshMetadata: false, codeBuddyMetadata: false, codexMonitorUi: false, codexSectionScoped: false, codexMonitorPersisted: false, modelRefreshPreservedFocus: false, manualAndSelectSync: false, selectedModelsRestored: false, clearedSelectionRestored: false, dshPatchRecovered: false, dshIcon: false, codeBuddyIcon: false, displayMetadata: false, unavailableDisplayPreserved: false, screenRefreshPreservedFocus: false, harnessUnavailableVisible: false, harnessUnavailableDiagnostics: {}, walletSourceLabels: false, walletStatesPreserved: false, balanceRefreshPreservedFocus: false, balanceRefreshDiagnostics: {}, passed: false };
let child;
let page;
let inspector;
let currentStage = "bootstrap";

function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function waitFor(predicate, message, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  return (async () => {
    while (Date.now() < deadline) {
      try {
        const value = await predicate();
        if (value) return value;
      } catch {}
      await delay(200);
    }
    throw new Error(message);
  })();
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function evaluate(client, expression) {
  const result = await client.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error("Agent settings UI evaluation failed");
  return result.result?.value;
}

async function targets(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2_000) });
  if (!response.ok) return [];
  return response.json();
}

function fixtureConfig(id, sourceApp, command, args) {
  return {
    id,
    displayName: sourceApp === "dsh" ? "DSH local fixture" : "CodeBuddy local fixture",
    provider: "custom",
    protocol: "custom",
    source: "manual",
    sourceApp,
    command,
    args,
    workingDirectory: "",
    enabled: true,
    agentCardVisible: true,
    selectedModelId: null,
    model: null,
    modelOptions: [],
  };
}

function writeFixture() {
  fs.mkdirSync(fixtureDirectory, { recursive: true });
  fs.copyFileSync(process.execPath, nodeShim);
  fs.writeFileSync(fixture, [
    "const fs=require('node:fs');",
    "const args=process.argv.slice(2);",
    "let input='';try{input=fs.readFileSync(0,'utf8')}catch{}",
    "if(args.includes('--help')){process.stdout.write('  --model <model> Currently supported: (fixture-alpha, fixture-beta)\\n');process.exit(0);}",
    "if(args.includes('--version')){process.stdout.write('local-fixture 1.0\\n');process.exit(0);}",
    "if(input.includes('PENGUIN_AGENT_HEALTH_OK')){process.stdout.write('PENGUIN_AGENT_HEALTH_OK');process.exit(0);}",
    "process.stdout.write('PENGUIN_AGENT_REPLY_OK');",
  ].join("\n"), "utf8");
  const wrapper = '@echo off\r\n"%~dp0%\\node.exe" "%~dp0%\\node_modules\\fixture-agent\\agent-fixture.cjs" %*\r\n';
  fs.writeFileSync(path.join(bin, "dsh.cmd"), wrapper, "utf8");
  fs.writeFileSync(path.join(bin, "codebuddy.cmd"), wrapper, "utf8");
  fs.writeFileSync(path.join(bin, "codex.cmd"), wrapper, "utf8");
}

function writeInitialSettings() {
  const settings = {
    schemaVersion: 36,
    theme: "soft",
    agentConfigs: [
      fixtureConfig("onboarding-dsh", "dsh", path.join(bin, "dsh.cmd"), "headless -"),
      fixtureConfig("onboarding-codebuddy", "workbuddy", path.join(bin, "codebuddy.cmd"), "-p --model existing-cli-model"),
      {
        id: "onboarding-codex",
        displayName: "Codex local fixture",
        provider: "codex",
        protocol: "codex-cli",
        source: "manual",
        sourceApp: "codex",
        command: path.join(bin, "codex.cmd"),
        args: "",
        workingDirectory: "",
        enabled: true,
        agentCardVisible: true,
      },
    ],
    activeAgentId: "onboarding-dsh",
    screenCaptureDisplayId: "missing-screen-fixture",
    ccSwitchSyncEnabled: false,
    autoMemory: false,
    saveChatHistory: false,
    wechatEnabled: false,
    wechatAccounts: [],
    qqAccounts: [],
    feishuAccounts: [],
    dingtalkAccounts: [],
    launchAtStartup: false,
    zeroToken: { enabled: false },
    petPerception: { enabled: false },
  };
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(path.join(userData, "pet-settings.json"), `${JSON.stringify(settings, null, 2)}\n`, "utf8");
}

async function startApp() {
  const rendererPort = await freePort();
  let inspectorPort = await freePort();
  while (inspectorPort === rendererPort) inspectorPort = await freePort();
  const env = { ...process.env, PENGUIN_AGENT_UI_USER_DATA: userData };
  for (const key of ["ELECTRON_RUN_AS_NODE", "ELECTRON_RENDERER_URL", "PENGUIN_WECHAT_AGENT_WORKSPACE", "DSH_PERMISSION_MODE", "PENGUIN_AGENT_TEST_ARGV_FILE"]) delete env[key];
  child = spawn(require("electron"), [
    path.join(__dirname, "agent-settings-ui-bootstrap.cjs"),
    `--remote-debugging-address=127.0.0.1`, `--remote-debugging-port=${rendererPort}`,
    `--inspect=127.0.0.1:${inspectorPort}`,
  ], { cwd: root, env, windowsHide: true, stdio: "ignore" });

  inspector = await waitFor(async () => {
    const list = await targets(inspectorPort);
    for (const item of list) {
      if (!item.webSocketDebuggerUrl) continue;
      let client;
      try {
        client = await connect(item.webSocketDebuggerUrl);
        const ready = await evaluate(client, `(() => { const e=process.getBuiltinModule('module').createRequire(process.cwd()+'/package.json')('electron'); return process.pid===${child.pid} && e.BrowserWindow.getAllWindows().some(w=>w.webContents.getURL().includes('settings')); })()`);
        if (ready) return client;
      } catch {}
      client?.close();
    }
    return false;
  }, "Isolated application settings window did not start");

  report.visibleSettingsWindow = await evaluate(inspector, `(() => { const e=process.getBuiltinModule('module').createRequire(process.cwd()+'/package.json')('electron'); const w=e.BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().includes('settings')); w.show(); w.focus(); return w.isVisible()&&!w.webContents.isCrashed(); })()`);
  const pageTarget = await waitFor(async () => (await targets(rendererPort)).find((item) => item.type === "page" && item.url.includes("settings")), "Isolated renderer settings page did not load");
  page = await connect(pageTarget.webSocketDebuggerUrl);
  await waitFor(() => evaluate(page, "Boolean(window.penguinPet && document.querySelector('#open-agent-config'))"), "Settings UI did not initialize");
  await evaluate(page, "document.querySelector('#open-agent-config').click(); true");
  await waitFor(() => evaluate(page, "Boolean(document.querySelector('.settings-page--agents'))"), "Agent settings did not render");
}

async function stopApp() {
  page?.close();
  page = undefined;
  if (inspector && child && child.exitCode === null) {
    try {
      await inspector.send("Runtime.evaluate", {
        expression: "setTimeout(()=>{process.getBuiltinModule('inspector').close();process.getBuiltinModule('module').createRequire(process.cwd()+'/package.json')('electron').app.quit();},25); true",
      });
    } catch {}
  }
  inspector?.close();
  inspector = undefined;
  if (child && child.exitCode === null) {
    const exited = await waitFor(() => child.exitCode !== null, "Isolated application did not exit cleanly", 10_000).catch(() => false);
    if (!exited && child.pid) {
      await new Promise((resolve) => {
        let settled = false;
        const finish = () => { if (!settled) { settled = true; clearTimeout(timer); resolve(); } };
        const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        const timer = setTimeout(() => { child?.kill(); finish(); }, 5_000);
        killer.once("close", finish);
        killer.once("error", () => { child?.kill(); finish(); });
      });
    }
  }
  child = undefined;
}

async function openAgent(id) {
  await evaluate(page, `document.querySelector('[data-open-agent-detail="${id}"]').click(); true`);
  await waitFor(() => evaluate(page, "Boolean(document.querySelector('#agent-model-id'))"), "Agent model controls did not render");
}

async function saveDetail() {
  await evaluate(page, "document.querySelector('#save-agent-detail').click(); true");
  await waitFor(() => evaluate(page, "Boolean(document.querySelector('.settings-page--agents'))"), "Agent settings save did not finish");
}

async function readConfig(id) {
  return evaluate(page, `(async()=>{const s=await window.penguinPet.settings.get();const a=s.agentConfigs.find(item=>item.id===${JSON.stringify(id)});return a?{selectedModelId:a.selectedModelId??null,model:a.model??null,args:a.args,codexFiveHourMonitorEnabled:a.codexFiveHourMonitorEnabled===true,codexFiveHourAutoContinue:a.codexFiveHourAutoContinue===true}:null;})()`);
}

async function openCodexAgent(id) {
  await evaluate(page, `document.querySelector('[data-open-agent-detail="${id}"]').click(); true`);
  await waitFor(() => evaluate(page, "Boolean(document.querySelector('[data-agent-setting=\"codexFiveHourMonitorEnabled\"]'))"), "Codex five-hour controls did not render");
}

async function pushQuotaProviders(snapshots) {
  const payload = JSON.stringify(snapshots);
  await evaluate(inspector, `(()=>{const e=process.getBuiltinModule('module').createRequire(process.cwd()+'/package.json')('electron');const w=e.BrowserWindow.getAllWindows().find(x=>x.webContents.getURL().includes('settings'));w.webContents.send('balance-quota:providers-changed',${payload});return true;})()`);
}

async function restartApp() {
  await stopApp();
  await startApp();
}

async function openPersonalization() {
  await evaluate(page, "document.querySelector('#settings-back').click(); true");
  await waitFor(() => evaluate(page, "Boolean(document.querySelector('#open-personalization'))"), "Settings home did not render");
  await evaluate(page, "document.querySelector('#open-personalization').click(); true");
  await waitFor(() => evaluate(page, "Boolean(document.querySelector('.personalization-preferences-card [data-setting=realtimeChatEnabled]'))"), "Realtime chat switch did not render in Interaction Preferences");
}

async function setRealtimeChat(value) {
  await evaluate(page, "document.querySelector('[data-setting=realtimeChatEnabled]').click(); document.querySelector('#settings-save').click(); true");
  await waitFor(() => evaluate(page, "(async()=>{const s=await window.penguinPet.settings.get();return s.realtimeChatEnabled===" + value + "&&s.showThinkingBubbles===true&&document.querySelector('#settings-save').disabled;})()"), "Realtime chat setting did not persist independently of thinking bubbles");
}

async function startRealtimeChatFixture() {
  try {
    await startApp();
  } catch {
    await stopApp();
    await delay(300);
    await startApp();
  }
}

async function checkRealtimeChat() {
  currentStage = "realtime-chat-default";
  await openPersonalization();
  report.realtimeChatDefaultOff = await evaluate(page, "(async()=>{const input=document.querySelector('[data-setting=realtimeChatEnabled]');return input.type==='checkbox'&&!input.checked&&(await window.penguinPet.settings.get()).realtimeChatEnabled===false;})()");
  if (!report.realtimeChatDefaultOff) throw new Error("Existing settings did not migrate to realtime chat off");
  await setRealtimeChat(true);

  currentStage = "realtime-chat-enabled-restart";
  await stopApp();
  await startRealtimeChatFixture();
  await openPersonalization();
  report.realtimeChatRestored = await evaluate(page, "document.querySelector('[data-setting=realtimeChatEnabled]').checked");
  if (!report.realtimeChatRestored) throw new Error("Realtime chat did not survive application restart");
  await setRealtimeChat(false);

  currentStage = "realtime-chat-disabled-restart";
  await stopApp();
  await startRealtimeChatFixture();
  await openPersonalization();
  report.realtimeChatDisabledRestored = await evaluate(page, "!(document.querySelector('[data-setting=realtimeChatEnabled]').checked)");
  report.passed = report.visibleSettingsWindow && report.realtimeChatDefaultOff && report.realtimeChatRestored && report.realtimeChatDisabledRestored;
  if (!report.passed) throw new Error("Realtime chat setting did not persist");
}

async function run() {
  currentStage = "fixture-setup";
  if (process.platform !== "win32") throw new Error("Agent settings UI fixture currently requires Windows CLI shim behavior");
  fs.mkdirSync(outputRoot, { recursive: true });
  writeFixture();
  writeInitialSettings();
  if (process.argv.includes("--realtime-chat-only")) {
    await startRealtimeChatFixture();
    return checkRealtimeChat();
  }
  await startApp();
  if (process.argv.includes("--pet-store-ipc-only")) {
    currentStage = "pet-store-ipc";
    report.storeFromSettings = await evaluate(page, "(async()=>{const result=await window.penguinPet.petStore.status();return typeof result.configured==='boolean'&&!('accessToken' in result);})()");
    const denied = "(async()=>{try{await window.penguinPet.petStore.status();return false;}catch(error){return String(error.message).includes('pet store access denied');}})()";
    report.storeFromPetDenied = await evaluate(inspector,
      "(async()=>{const e=process.getBuiltinModule('module').createRequire(process.cwd()+'/package.json')('electron');"
      + "const w=e.BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().endsWith('/index.html'));"
      + "return w ? w.webContents.executeJavaScript(" + JSON.stringify(denied) + ") : false;})()");
    report.passed = report.visibleSettingsWindow && report.storeFromSettings && report.storeFromPetDenied;
    if (!report.passed) throw new Error("Pet store IPC isolation failed");
    return;
  }

  currentStage = "agent-settings";
  await openAgent("onboarding-dsh");
  report.dshMetadata = await evaluate(page, "document.querySelector('.agent-detail-summary__copy strong')?.textContent==='DSH local fixture'");
  if (!report.dshMetadata) throw new Error("DSH Agent metadata did not render");
  report.codexSectionScoped = await evaluate(page, "!document.querySelector('[data-agent-setting=\"codexFiveHourMonitorEnabled\"]')");
  if (!report.codexSectionScoped) throw new Error("Codex five-hour controls leaked onto a non-Codex Agent detail page");
  await waitFor(() => evaluate(page, "document.querySelector('#screen-capture-display')?.options.length>1"), "Display metadata did not populate");
  report.displayMetadata = await evaluate(page, `(async()=>{const displays=await window.penguinPet.screenCapture.listDisplays();const selected=Array.from(document.querySelector('#screen-capture-display').options).find(o=>o.value==='missing-screen-fixture');const d=displays[0];return Boolean(d&&document.querySelector('#screen-capture-display-details').textContent.includes(String(d.pixelWidth)+'×'+String(d.pixelHeight))&&displays.every(x=>Number.isFinite(x.bounds.x)&&Number.isFinite(x.physicalBounds.x)));})()`);
  report.unavailableDisplayPreserved = await evaluate(page, `(()=>{const s=document.querySelector('#screen-capture-display');const o=Array.from(s.options).find(x=>x.value==='missing-screen-fixture');return s.value==='missing-screen-fixture'&&Boolean(o?.disabled)&&document.querySelector('#screen-capture-display-status').textContent.includes('unavailable');})()`);
  if (!report.displayMetadata || !report.unavailableDisplayPreserved) throw new Error("Display metadata or unavailable explicit target did not render safely");
  await evaluate(page, `(()=>{const input=document.querySelector('#agent-model-id');input.focus();input.value='draft-model';input.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('#refresh-agent-models').click();return true;})()`);
  await waitFor(() => evaluate(page, "!document.querySelector('#refresh-agent-models')?.disabled"), "DSH model list refresh did not complete");
  report.modelRefreshPreservedFocus = await evaluate(page, "document.querySelector('#agent-model-id').value==='draft-model'&&document.activeElement?.id==='agent-model-id'");
  if (!report.modelRefreshPreservedFocus) throw new Error("Model refresh changed the focused draft");
  const screenSequence = await evaluate(page, "Number(document.querySelector('#screen-capture-display-status').dataset.screenRefreshSequence||0)");
  await evaluate(inspector, `(()=>{const e=process.getBuiltinModule('module').createRequire(process.cwd()+'/package.json')('electron');const w=e.BrowserWindow.getAllWindows().find(x=>x.webContents.getURL().includes('settings'));w.webContents.send('screen-capture:status-changed',{reason:'fixture-topology-refresh'});return true;})()`);
  await waitFor(() => evaluate(page, `Number(document.querySelector('#screen-capture-display-status')?.dataset.screenRefreshSequence||0)>${screenSequence}`), "Screen status refresh did not complete");
  report.screenRefreshPreservedFocus = await evaluate(page, "document.querySelector('#agent-model-id').value==='draft-model'&&document.activeElement?.id==='agent-model-id'");
  if (!report.screenRefreshPreservedFocus) throw new Error("Screen status refresh changed the focused Agent draft");
  const dshManualSynced = await evaluate(page, `(()=>{const input=document.querySelector('#agent-model-id');input.value='deepseek-v4-pro';input.dispatchEvent(new Event('input',{bubbles:true}));const options=document.querySelector('#agent-model-options');return options.value==='deepseek-v4-pro';})()`);
  if (!dshManualSynced) throw new Error("Manual DSH model input did not synchronize with the candidate list");
  report.manualAndSelectSync = true;
  const dshIcon = await evaluate(page, "document.querySelector('.agent-detail-summary__icon svg.agent-brand-icon--dsh title')?.textContent");
  report.dshIcon = dshIcon === "DeepSeek Harness";
  await saveDetail();
  const dshSaved = await readConfig("onboarding-dsh");
  if (dshSaved?.selectedModelId !== "deepseek-v4-pro" || dshSaved?.model !== "deepseek-v4-pro") throw new Error("DSH model selection did not persist");

  const dshWithoutSource = {
    botLabel: "QQ fixture",
    agentName: "DSH local fixture",
    providerName: "DeepSeek Harness 钱包",
    model: "deepseek-v4-pro",
    channelLabels: ["QQ fixture"],
    snapshot: { state: "unsupported", entries: [], fetchedAt: null, expiresAt: null, detail: "Harness账户余额暂无可用查询来源" },
  };
  const otherAgentBalance = {
    botLabel: "Feishu fixture",
    agentName: "Other API fixture",
    providerName: "Other API",
    model: "fixture-model",
    channelLabels: ["Feishu fixture"],
    snapshot: { state: "success", entries: [{ id: "other-api", label: "账户余额", remaining: 999, unit: "CNY" }], fetchedAt: new Date().toISOString(), expiresAt: null, detail: "查询成功" },
  };
  currentStage = "harness-unavailable-render";
  await pushQuotaProviders([dshWithoutSource, otherAgentBalance]);
  await waitFor(() => evaluate(page, `Boolean(document.querySelector('#balance-quota-providers [data-balance-state="unsupported"]'))`), "Harness unavailable wallet state did not render");
  const unavailableChecks = await evaluate(page, `(()=>{const cards=[...document.querySelectorAll('#balance-quota-providers article')];const cardFor=label=>cards.find(x=>x.querySelector('header strong')?.textContent===label);const dsh=cardFor('QQ fixture');const other=cardFor('Feishu fixture');const dshMeta=dsh?.querySelector('.balance-quota-provider-list__channels');const dshState=dsh?.querySelector('.balance-quota-panel__state');const otherMeta=other?.querySelector('.balance-quota-provider-list__channels');return {cardCount:cards.length,qqCard:Boolean(dsh),feishuCard:Boolean(other),providerName:Boolean(dshMeta?.textContent.includes('DeepSeek Harness 钱包')),agentMetadata:Boolean(dshMeta?.title.includes('DSH local fixture')),unsupportedState:dshState?.textContent==='未接入查询',dshNoOtherAmount:Boolean(dsh&&!dsh.textContent.includes('999')),otherProvider:Boolean(otherMeta?.textContent.includes('Other API')),otherAmount:Boolean(other?.textContent.includes('999'))};})()`);
  report.harnessUnavailableDiagnostics = unavailableChecks;
  report.harnessUnavailableVisible = unavailableChecks.qqCard && unavailableChecks.feishuCard && unavailableChecks.providerName && unavailableChecks.agentMetadata && unavailableChecks.unsupportedState && unavailableChecks.dshNoOtherAmount && unavailableChecks.otherProvider && unavailableChecks.otherAmount;
  if (!report.harnessUnavailableVisible) throw new Error("Harness with no wallet source borrowed or hid the wrong Agent balance");
  const walletEntries = [
    { id: "normal-cny", label: "Harness 充值钱包（CNY）", remaining: 12.5, unit: "CNY", trackDailyUsage: false, showBalanceMeter: false },
    { id: "normal-usd", label: "Harness 充值钱包（USD）", remaining: 3.25, unit: "USD", trackDailyUsage: false, showBalanceMeter: false },
    { id: "bonus-cny", label: "Harness 赠送钱包（CNY）", remaining: 2, unit: "CNY", trackDailyUsage: false, showBalanceMeter: false },
    { id: "bonus-usd", label: "Harness 赠送钱包（USD）", remaining: 0.5, unit: "USD", trackDailyUsage: false, showBalanceMeter: false },
  ];
  const dshWalletSuccess = { ...dshWithoutSource, snapshot: { state: "success", entries: walletEntries, fetchedAt: new Date().toISOString(), expiresAt: null, detail: "查询成功" } };
  currentStage = "harness-wallet-source-labels";
  await pushQuotaProviders([dshWalletSuccess]);
  report.walletSourceLabels = await evaluate(page, `(()=>{const e=document.querySelector('#balance-quota-providers article');const t=e?.textContent||'';return ['Harness 充值钱包（CNY）','Harness 充值钱包（USD）','Harness 赠送钱包（CNY）','Harness 赠送钱包（USD）'].every(x=>t.includes(x))&&t.includes('¥12.50')&&t.includes('$3.25')&&!e?.querySelector('.balance-quota-panel__progress');})()`);
  if (!report.walletSourceLabels) throw new Error("Harness normal/bonus CNY/USD wallet source labels did not render correctly");
  currentStage = "harness-wallet-statuses";
  await pushQuotaProviders([{ ...dshWalletSuccess, snapshot: { state: "loading", entries: [], fetchedAt: null, expiresAt: null, detail: "正在读取Harness钱包" } }]);
  const loadingState = await evaluate(page, `document.querySelector('#balance-quota-providers .balance-quota-panel__state')?.dataset.balanceState==='loading'&&document.querySelector('#balance-quota-providers .balance-quota-panel__state')?.textContent==='正在查询'`);
  await pushQuotaProviders([{ ...dshWalletSuccess, snapshot: { state: "error", entries: [], fetchedAt: null, expiresAt: null, detail: "Harness钱包服务暂时不可用" } }]);
  const errorState = await evaluate(page, `document.querySelector('#balance-quota-providers .balance-quota-panel__state')?.dataset.balanceState==='error'&&document.querySelector('#balance-quota-providers .balance-quota-panel__state')?.textContent==='查询失败'`);
  await pushQuotaProviders([{ ...dshWalletSuccess, snapshot: { state: "stale", entries: walletEntries, fetchedAt: new Date().toISOString(), expiresAt: null, detail: "Harness钱包服务暂时不可用，显示上次成功结果" } }]);
  const staleState = await evaluate(page, `(()=>{const card=document.querySelector('#balance-quota-providers article');const state=card?.querySelector('.balance-quota-panel__state');return state?.dataset.balanceState==='stale'&&state.textContent.includes('显示上次结果')&&card?.textContent.includes('Harness 充值钱包（CNY）');})()`);
  report.walletStatesPreserved = Boolean(loadingState && errorState && staleState);
  if (!report.walletStatesPreserved) throw new Error("Harness wallet loading/error/stale states were not represented safely");
  const quotaInputExists = await evaluate(page, `Boolean(document.querySelector('#balance-quota-panel input[aria-label="自定义自动查询间隔（分钟）"]'))`);
  if (!quotaInputExists) throw new Error("Balance settings input is unavailable for focus preservation check");
  const beforeBalanceRefresh = await evaluate(page, `(()=>{const panel=document.querySelector('#balance-quota-panel');panel.open=true;const e=panel.querySelector('input[aria-label="自定义自动查询间隔（分钟）"]');e.focus();e.value='17';e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return {valuePreserved:e.value==='17',focusPreserved:document.activeElement===e};})()`);
  report.balanceRefreshDiagnostics.beforeValuePreserved = beforeBalanceRefresh.valuePreserved;
  report.balanceRefreshDiagnostics.beforeFocusPreserved = beforeBalanceRefresh.focusPreserved;
  await pushQuotaProviders([{ ...dshWalletSuccess, snapshot: { state: "success", entries: walletEntries, fetchedAt: new Date().toISOString(), expiresAt: null, detail: "查询成功" } }]);
  currentStage = "balance-refresh-focus";
  const afterBalanceRefresh = await evaluate(page, `(()=>{const e=document.querySelector('#balance-quota-panel input[aria-label="自定义自动查询间隔（分钟）"]');return {input:Boolean(e),valuePreserved:e?.value==='17',focusPreserved:document.activeElement===e,activeElementTag:document.activeElement?.tagName||'',activeElementId:document.activeElement?.id||'',walletVisible:Boolean(document.querySelector('#balance-quota-providers article')?.textContent.includes('Harness 赠送钱包（USD）'))};})()`);
  report.balanceRefreshDiagnostics = { ...report.balanceRefreshDiagnostics, ...afterBalanceRefresh };
  report.balanceRefreshPreservedFocus = report.balanceRefreshDiagnostics.input && report.balanceRefreshDiagnostics.valuePreserved && report.balanceRefreshDiagnostics.focusPreserved && report.balanceRefreshDiagnostics.walletVisible;
  if (!report.balanceRefreshPreservedFocus) throw new Error("Balance refresh changed the focused draft or wallet view");

  await openAgent("onboarding-codebuddy");
  report.codeBuddyMetadata = await evaluate(page, "document.querySelector('.agent-detail-summary__copy strong')?.textContent==='CodeBuddy local fixture'");
  if (!report.codeBuddyMetadata) throw new Error("CodeBuddy Agent metadata did not render");
  await waitFor(() => evaluate(page, "!document.querySelector('#refresh-agent-models')?.disabled"), "CodeBuddy fixture model list did not load");
  const codeBuddySelectionSynced = await evaluate(page, `(()=>{const options=document.querySelector('#agent-model-options');options.value='fixture-beta';options.dispatchEvent(new Event('change',{bubbles:true}));return document.querySelector('#agent-model-id').value==='fixture-beta'&&options.value==='fixture-beta';})()`);
  if (!codeBuddySelectionSynced) throw new Error("CodeBuddy dropdown selection did not synchronize with the manual model field");
  report.manualAndSelectSync = report.manualAndSelectSync && codeBuddySelectionSynced;
  const codeBuddyIcon = await evaluate(page, "document.querySelector('.agent-detail-summary__icon svg.agent-brand-icon--workbuddy title')?.textContent");
  report.codeBuddyIcon = codeBuddyIcon === "CodeBuddy CLI";
  await saveDetail();
  const codeBuddySaved = await readConfig("onboarding-codebuddy");
  if (codeBuddySaved?.selectedModelId !== "fixture-beta" || codeBuddySaved?.model !== "fixture-beta") throw new Error("CodeBuddy model selection did not persist");

  currentStage = "codex-five-hour-controls";
  await openCodexAgent("onboarding-codex");
  report.codexMonitorUi = await evaluate(page, `(()=>{
    const monitor=document.querySelector('[data-agent-setting="codexFiveHourMonitorEnabled"]');
    const auto=document.querySelector('[data-agent-setting="codexFiveHourAutoContinue"]');
    if(!(monitor instanceof HTMLInputElement)||!(auto instanceof HTMLInputElement))return false;
    if(monitor.checked||auto.checked||!auto.disabled)return false;
    monitor.checked=true;
    monitor.dispatchEvent(new Event('change',{bubbles:true}));
    const autoEnabled=!auto.disabled;
    auto.checked=true;
    auto.dispatchEvent(new Event('change',{bubbles:true}));
    return autoEnabled&&monitor.checked&&auto.checked;
  })()`);
  if (!report.codexMonitorUi) throw new Error("Codex five-hour toggles did not render or enforce the auto-continue dependency");
  await saveDetail();
  const codexMonitorSaved = await readConfig("onboarding-codex");
  if (!codexMonitorSaved?.codexFiveHourMonitorEnabled || !codexMonitorSaved?.codexFiveHourAutoContinue) throw new Error("Codex five-hour toggles did not persist");

  await restartApp();
  await openAgent("onboarding-dsh");
  const restoredDsh = await evaluate(page, "document.querySelector('#agent-model-id').value");
  await evaluate(page, "document.querySelector('#cancel-agent-detail').click(); true");
  currentStage = "codex-five-hour-restart";
  await openCodexAgent("onboarding-codex");
  const codexRestored = await evaluate(page, `(()=>{
    const monitor=document.querySelector('[data-agent-setting="codexFiveHourMonitorEnabled"]');
    const auto=document.querySelector('[data-agent-setting="codexFiveHourAutoContinue"]');
    return monitor instanceof HTMLInputElement&&auto instanceof HTMLInputElement&&monitor.checked&&auto.checked&&!auto.disabled;
  })()`);
  const codexDisabledDependency = await evaluate(page, `(()=>{
    const monitor=document.querySelector('[data-agent-setting="codexFiveHourMonitorEnabled"]');
    const auto=document.querySelector('[data-agent-setting="codexFiveHourAutoContinue"]');
    if(!(monitor instanceof HTMLInputElement)||!(auto instanceof HTMLInputElement))return false;
    monitor.checked=false;
    monitor.dispatchEvent(new Event('change',{bubbles:true}));
    return auto.disabled&&!auto.checked&&!monitor.checked;
  })()`);
  await saveDetail();
  const codexOff = await readConfig("onboarding-codex");
  report.codexMonitorPersisted = Boolean(codexRestored && codexDisabledDependency && codexOff && !codexOff.codexFiveHourMonitorEnabled && !codexOff.codexFiveHourAutoContinue);
  if (!report.codexMonitorPersisted) throw new Error("Codex five-hour toggles did not survive restart or disable auto-continue cleanly");
  await openAgent("onboarding-codebuddy");
  const restoredCodeBuddy = await evaluate(page, "document.querySelector('#agent-model-id').value");
  report.selectedModelsRestored = restoredDsh === "deepseek-v4-pro" && restoredCodeBuddy === "fixture-beta";
  if (!report.selectedModelsRestored) throw new Error("Selected models did not survive application restart");

  await evaluate(page, "document.querySelector('#agent-model-id').value='';document.querySelector('#agent-model-id').dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('#refresh-agent-models').click();true");
  await waitFor(() => evaluate(page, "!document.querySelector('#refresh-agent-models')?.disabled"), "Cleared model list refresh did not complete");
  const clearView = await evaluate(page, "document.querySelector('#agent-model-id').value===''&&document.querySelector('#agent-model-options').value==='' ");
  if (!clearView) throw new Error("Refreshing a cleared model selection restored a candidate");
  await saveDetail();
  const cleared = await readConfig("onboarding-codebuddy");
  if (cleared?.selectedModelId !== null || cleared?.model !== null || cleared?.args !== "-p --model existing-cli-model") throw new Error("Clearing the model changed the CLI fallback or did not persist null");

  await evaluate(page, `(async()=>{const s=await window.penguinPet.settings.get();await window.penguinPet.settings.update({agentConfigs:s.agentConfigs.map(a=>a.id==='onboarding-dsh'?{...a,args:'headless --patch=fixture.yml -'}:a)});return true;})()`);
  await evaluate(page, "location.reload(); true");
  await waitFor(() => evaluate(page, "Boolean(document.querySelector('#open-agent-config'))"), "Settings reload did not finish");
  await evaluate(page, "document.querySelector('#open-agent-config').click(); true");
  await waitFor(() => evaluate(page, "Boolean(document.querySelector('.settings-page--agents'))"), "Agent settings did not reload");
  await openAgent("onboarding-dsh");
  const patchState = await evaluate(page, "Boolean(document.querySelector('#agent-model-id').disabled&&document.querySelector('#clear-agent-model'))");
  if (!patchState) throw new Error("DSH custom patch did not own model selection");
  await evaluate(page, "document.querySelector('#clear-agent-model').click(); true");
  await saveDetail();
  const patchRecovered = await readConfig("onboarding-dsh");
  report.dshPatchRecovered = patchRecovered?.selectedModelId === null && patchRecovered?.model === null && patchRecovered?.args === "headless --patch=fixture.yml -";
  await restartApp();
  const afterRestartDsh = await readConfig("onboarding-dsh");
  const afterRestartCodeBuddy = await readConfig("onboarding-codebuddy");
  report.clearedSelectionRestored = afterRestartDsh?.selectedModelId === null && afterRestartDsh?.model === null && afterRestartCodeBuddy?.selectedModelId === null && afterRestartCodeBuddy?.model === null;
  report.passed = report.visibleSettingsWindow && report.dshMetadata && report.codeBuddyMetadata && report.codexMonitorUi && report.codexSectionScoped && report.codexMonitorPersisted && report.modelRefreshPreservedFocus && report.manualAndSelectSync && report.selectedModelsRestored && report.clearedSelectionRestored && report.dshPatchRecovered && report.dshIcon && report.codeBuddyIcon && report.displayMetadata && report.unavailableDisplayPreserved && report.screenRefreshPreservedFocus && report.harnessUnavailableVisible && report.walletSourceLabels && report.walletStatesPreserved && report.balanceRefreshPreservedFocus;
  if (!report.passed) throw new Error("One or more Agent settings UI acceptance checks failed");
}

(async () => {
  try {
    await run();
  } catch {
    report.passed = false;
    report.error = "acceptance-failed";
    report.failureStage = currentStage;
  } finally {
    try {
      await stopApp();
    } catch {
      report.passed = false;
      report.error = "cleanup-stop-failed";
    }
    const resolvedScratch = path.resolve(scratch);
    const relativeScratch = path.relative(outputRoot, resolvedScratch);
    if (relativeScratch.startsWith("..") || path.isAbsolute(relativeScratch) || !path.basename(resolvedScratch).startsWith("agent-settings-ui-")) {
      report.passed = false;
      report.error = "cleanup-path-rejected";
    } else {
      const maxRetries = 4;
      const retryDelayMs = 150;
      let removed = false;
      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        try {
          fs.rmSync(resolvedScratch, { recursive: true, force: true });
          removed = true;
          break;
        } catch {
          if (attempt < maxRetries) await delay(retryDelayMs);
        }
      }
      if (!removed) {
        report.passed = false;
        report.error = "cleanup-fixture-failed";
      }
    }
    console.log(JSON.stringify(report));
  }
  if (!report.passed) process.exitCode = 1;
})();
