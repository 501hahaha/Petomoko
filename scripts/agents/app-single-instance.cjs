const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { connect } = require("./cdp.cjs");
const root = path.resolve(__dirname, "../..");
const output = path.join(root, "out");
const profiles = [];
const children = [];
const clients = [];
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const result = { passed: false, primaryOwnsLock: false, duplicateExited: false, primarySurvived: false, independentProfileOwnsLock: false };
let stage = "primary";

async function port() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const value = server.address().port; await new Promise((resolve) => server.close(resolve)); return value;
}
function profile() {
  const scratch = path.join(output, "agent-settings-ui-" + process.pid + "-" + crypto.randomBytes(6).toString("hex"));
  const userData = path.join(scratch, "user-data"), fakeHome = path.join(scratch, "fake-home");
  fs.mkdirSync(userData, { recursive: true }); fs.mkdirSync(fakeHome, { recursive: true });
  fs.writeFileSync(path.join(userData, "pet-settings.json"), JSON.stringify({ schemaVersion: 36, showBalanceQuota: false, theme: "soft", agentConfigs: [], activeAgentId: "", ccSwitchSyncEnabled: false, autoMemory: false, saveChatHistory: false, wechatEnabled: false, wechatAccounts: [], qqAccounts: [], feishuAccounts: [], dingtalkAccounts: [], launchAtStartup: false, zeroToken: { enabled: false }, petPerception: { enabled: false } }));
  const bootstrap = path.join(scratch, "bootstrap.cjs");
  fs.writeFileSync(bootstrap, "const {app}=require('electron');require('node:os').homedir=()=>" + JSON.stringify(fakeHome) + ";app.setPath('home'," + JSON.stringify(fakeHome) + ");app.setPath('userData'," + JSON.stringify(userData) + ");app.getAppPath=()=>" + JSON.stringify(root) + ";app.commandLine.appendSwitch('disable-gpu');require(" + JSON.stringify(path.join(root, "out/main/main.js")) + ");");
  const item = { scratch, userData, fakeHome, bootstrap }; profiles.push(item); return item;
}
function launch(item, inspectorPort) {
  const env = { ...process.env, CODEX_HOME: path.join(item.fakeHome, ".codex"), DSH_HOME: path.join(item.fakeHome, ".dsh"), CLAUDE_CONFIG_DIR: path.join(item.fakeHome, ".claude") };
  delete env.ELECTRON_RUN_AS_NODE; delete env.ELECTRON_RENDERER_URL;
  const args = [item.bootstrap]; if (inspectorPort) args.push("--inspect=127.0.0.1:" + inspectorPort);
  const child = spawn(require("electron"), args, { cwd: root, env, windowsHide: true, stdio: "ignore" });
  const entry = { child, closed: false }; child.once("close", () => { entry.closed = true; }); children.push(entry); return entry;
}
async function attach(entry, inspectorPort) {
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    if (entry.closed) throw new Error("owned-process-exited-before-inspection");
    try {
      const list = await (await fetch("http://127.0.0.1:" + inspectorPort + "/json/list", { signal: AbortSignal.timeout(700) })).json();
      for (const target of list) {
        const client = await connect(target.webSocketDebuggerUrl);
        const state = await client.send("Runtime.evaluate", { expression: "(()=>{const e=process.getBuiltinModule('module').createRequire(process.cwd()+'/package.json')('electron');return {pidMatches:process.pid===" + entry.child.pid + ",ready:e.app.isReady(),windows:e.BrowserWindow.getAllWindows().length,ownsLock:e.app.hasSingleInstanceLock()}})()", returnByValue: true });
        entry.lastState = state.result?.value;
        if (entry.lastState?.pidMatches && entry.lastState.ready && entry.lastState.windows > 0) { clients.push(client); return client; }
        client.close();
      }
    } catch {}
    await delay(150);
  }
  result.lastState = entry.lastState;
  throw new Error("owned-inspector-timed-out");
}
async function owns(client) {
  const response = await client.send("Runtime.evaluate", { expression: "(()=>{const e=process.getBuiltinModule('module').createRequire(process.cwd()+'/package.json')('electron');e.BrowserWindow.getAllWindows().forEach(w=>w.hide());return e.app.hasSingleInstanceLock()})()", returnByValue: true });
  return response.result?.value === true;
}
async function cleanup() {
  for (const client of clients) {
    try { await client.send("Runtime.evaluate", { expression: "setTimeout(()=>{process.getBuiltinModule('inspector').close();process.getBuiltinModule('module').createRequire(process.cwd()+'/package.json')('electron').app.quit()},20);true" }); } catch {}
    client.close();
  }
  for (const entry of children) {
    for (let n = 0; n < 100 && !entry.closed; n++) await delay(100);
    if (!entry.closed && entry.child.pid) {
      await new Promise((resolve) => { const killer = spawn("taskkill.exe", ["/PID", String(entry.child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }); killer.once("close", resolve); killer.once("error", resolve); });
      for (let n = 0; n < 20 && !entry.closed; n++) await delay(100);
    }
  }
  for (const item of profiles) {
    const local = path.relative(output, path.resolve(item.scratch));
    if (local.startsWith("..") || path.isAbsolute(local) || !/^agent-settings-ui-[0-9]+-[a-f0-9]+$/i.test(local)) throw new Error("Unsafe cleanup target");
    let removed = false;
    for (let n = 0; n < 20; n++) { try { fs.rmSync(item.scratch, { recursive: true, force: true }); removed = true; break; } catch { await delay(200); } }
    if (!removed) throw new Error("fixture-cleanup-pending");
  }
}
(async () => {
  try {
    const firstProfile = profile(), firstPort = await port();
    const first = launch(firstProfile, firstPort), firstClient = await attach(first, firstPort);
    result.primaryOwnsLock = await owns(firstClient);
    stage = "duplicate";
    const duplicate = launch(firstProfile);
    for (let n = 0; n < 80 && !duplicate.closed; n++) await delay(100);
    result.duplicateExited = duplicate.closed && duplicate.child.exitCode === 0;
    result.primarySurvived = !first.closed && await owns(firstClient);
    stage = "independent-profile";
    const secondPort = await port(), independent = launch(profile(), secondPort);
    result.independentProfileOwnsLock = await owns(await attach(independent, secondPort));
    result.passed = result.primaryOwnsLock && result.duplicateExited && result.primarySurvived && result.independentProfileOwnsLock;
  } catch (error) { result.error = error.message; result.failureStage = stage; }
  finally { try { await cleanup(); } catch (error) { result.passed = false; result.cleanupError = error.message; } console.log(JSON.stringify(result)); }
  if (!result.passed) process.exitCode = 1;
})();
