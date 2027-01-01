const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const crypto = require("node:crypto");
const { constants, zstdCompressSync, zstdDecompressSync } = require("node:zlib");
const { spawn } = require("node:child_process");
const { connect } = require("./cdp.cjs");

const root = path.resolve(__dirname, "../..");
const outputRoot = path.join(root, "out");
const scratch = path.join(outputRoot, `agent-settings-ui-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
const userData = path.join(scratch, "user-data");
const dshHome = path.join(scratch, "dsh-home");
const isolatedProfile = path.join(scratch, "fake-home");
const sessions = path.join(dshHome, "sessions");
const workspace = path.join(scratch, "workspace");
const bin = path.join(scratch, "fixture-bin");
const fixture = path.join(bin, "dsh-fixture.cjs");
const nodeShim = path.join(bin, "node.exe");
const projectKey = encodeProject(workspace);
const sessionRoot = path.join(sessions, projectKey);
const report = { passed: false, visiblePetWindow: false, actualMainSnapshot: false, rootStarted: false, childAggregated: false, childCompletionSilent: false, rootCompletion: false, interrupted: false, failed: false, duplicateScanStable: false, privacySafe: false, nativeTrayExpanded: false };
let child;
let page;
let inspector;
let currentStage = "bootstrap";
let eventTime = Date.now();
const sessionIds = { root: "ui-root-session", child: "ui-child-session" };
const promptMarker = "RAW_PROMPT_PRIVATE_" + crypto.randomBytes(5).toString("hex");
const toolMarker = "RAW_TOOL_PRIVATE_" + crypto.randomBytes(5).toString("hex");

function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function encodeProject(value) {
  let out = "", run = false;
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (ch === "/" || ch === "\\" || ch === ":") { if (!run) out += "-"; run = true; }
    else if (ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch)) { out += ch; run = false; }
    else { out += "~" + code.toString(16).toUpperCase().padStart(4, "0"); run = false; }
  }
  return "--" + ((out.replace(/^-+/, "") || "root").slice(0, 251)) + "--";
}
function encodeSession(value) { return value.replace(/[^A-Za-z0-9._-]/g, (ch) => "~" + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")); }
function waitFor(predicate, message, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  return (async () => {
    while (Date.now() < deadline) {
      try { const value = await predicate(); if (value) return value; } catch {}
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
async function targets(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
  return response.ok ? response.json() : [];
}
async function evaluate(client, expression) {
  const result = await client.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new Error("CDP expression failed");
  return result.result?.value;
}
async function appEvaluate(expression) {
  return evaluate(inspector, `(${expression})()`);
}
function writeFixture() {
  fs.mkdirSync(bin, { recursive: true });
  fs.copyFileSync(process.execPath, nodeShim);
  fs.writeFileSync(fixture, "process.stdin.resume(); process.stdin.on('end',()=>process.stdout.write('FIXTURE_NO_NETWORK_REPLY'));\n", "utf8");
  fs.writeFileSync(path.join(bin, "dsh.cmd"), '@echo off\r\n"%~dp0\\node.exe" "%~dp0\\dsh-fixture.cjs" %*\r\n', "utf8");
}
function writeSettings() {
  const settings = {
    schemaVersion: 36,
    theme: "soft",
    agentConfigs: [{ id: "ui-dsh", displayName: "DSH UI fixture", provider: "custom", protocol: "custom", source: "manual", sourceApp: "dsh", command: path.join(bin, "dsh.cmd"), args: "headless -", workingDirectory: workspace, enabled: true, agentCardVisible: true, selectedModelId: null, model: null, modelOptions: [] }],
    activeAgentId: "ui-dsh", ccSwitchSyncEnabled: false, autoMemory: false, saveChatHistory: false,
    wechatEnabled: false, wechatAccounts: [], qqAccounts: [], feishuAccounts: [], dingtalkAccounts: [],
    launchAtStartup: false, zeroToken: { enabled: false },
    petPerception: { enabled: true, agentRuntime: false, taskActivity: true, superviseBotAgents: false, taskCompletionNotice: false, statusLightMotion: "orbit", longTaskReplyEnabled: false, longTaskReplyIntervalSeconds: 30, longTaskReplyTemplate: "", botActivity: false, actionFeedback: false, bubbleFeedback: false },
  };
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(path.join(userData, "pet-settings.json"), JSON.stringify(settings, null, 2) + "\n", "utf8");
}
function zstd(text) { return zstdCompressSync(Buffer.from(text, "utf8"), { params: { [constants.ZSTD_c_checksumFlag]: 1 } }); }
function header(id, parentSession, origin) {
  return JSON.stringify({ type: "session", version: 4, id, createdAt: Date.now(), cwd: workspace, isSeeded: false, delegationDepth: parentSession ? 1 : 0, ...(parentSession ? { parentSession, origin: origin || "subagent" } : {}) }) + "\n";
}
function append(session, contents, isNew = false) {
  const directory = path.join(sessionRoot, encodeSession(session.id));
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, "session.v4.jsonl.zstd");
  const lines = [];
  if (isNew) session.seq = -1;
  if (isNew) lines.push(header(session.id, session.parentSession, session.parentSession ? "subagent" : undefined));
  for (const item of contents) {
    session.seq += 1;
    eventTime = Math.max(Date.now(), eventTime + 1);
    lines.push(JSON.stringify({ seq: session.seq, time: eventTime, type: item.type, data: { turn: session.turn, ...(item.step ? { step: item.step } : {}), ...(item.reason ? { reason: { kind: item.reason } } : {}), ...(item.private ? { prompt: promptMarker, toolOutput: toolMarker, cwd: workspace } : {}) } }) + "\n");
  }
  if (isNew) {
    fs.writeFileSync(file, zstd(lines.shift()));
    if (lines.length) fs.appendFileSync(file, zstd(lines.join("")));
  } else if (lines.length) fs.appendFileSync(file, zstd(lines.join("")));
  const records = zstdDecompressSync(fs.readFileSync(file)).toString("utf8").trim().split(/\r?\n/).slice(1).map((line) => JSON.parse(line));
  assert(records.every((record, index) => record.seq === index), `Fixture session ${session.id} must contain zero-based contiguous seq values`);
  return file;
}
async function startApp() {
  const rendererPort = await freePort();
  let inspectorPort = await freePort();
  while (rendererPort === inspectorPort) inspectorPort = await freePort();
  const env = { ...process.env, PENGUIN_AGENT_UI_USER_DATA: userData, DSH_HOME: dshHome, CODEX_HOME: path.join(isolatedProfile, ".codex"), USERPROFILE: isolatedProfile };
  for (const key of ["ELECTRON_RUN_AS_NODE", "ELECTRON_RENDERER_URL", "PENGUIN_WECHAT_AGENT_WORKSPACE", "DSH_PERMISSION_MODE", "PENGUIN_AGENT_TEST_ARGV_FILE"]) delete env[key];
  child = spawn(require("electron"), [path.join(__dirname, "agent-settings-ui-bootstrap.cjs"), "--remote-debugging-address=127.0.0.1", `--remote-debugging-port=${rendererPort}`, `--inspect=127.0.0.1:${inspectorPort}`], { cwd: root, env, windowsHide: true, stdio: "ignore" });
  inspector = await waitFor(async () => {
    for (const item of await targets(inspectorPort)) {
      if (!item.webSocketDebuggerUrl) continue;
      let client;
      try {
        client = await connect(item.webSocketDebuggerUrl);
        const ready = await evaluate(client, `(()=>{const e=process.getBuiltinModule('module').createRequire(process.cwd()+'/package.json')('electron');return process.pid===${child.pid}&&e.BrowserWindow.getAllWindows().length>0})()`);
        if (ready) return client;
      } catch {}
      client?.close();
    }
    return false;
  }, "Main process inspector did not attach");
  const shown = await appEvaluate(() => { const e=process.getBuiltinModule('module').createRequire(process.cwd()+'/package.json')('electron');const w=e.BrowserWindow.getAllWindows().find(x=>!x.webContents.getURL().includes('settings'));if(!w)return false;w.show();w.focus();return w.isVisible()&&!w.webContents.isCrashed(); });
  report.visiblePetWindow = shown === true;
  const target = await waitFor(async () => (await targets(rendererPort)).find((item) => item.type === "page" && !item.url.includes("settings")), "Visible pet renderer page did not load");
  page = await connect(target.webSocketDebuggerUrl);
  await waitFor(() => evaluate(page, "Boolean(window.penguinPet?.agentTasks?.getStatus && document.querySelector('.task-tray-toggle'))"), "Pet task tray API did not initialize");
  await evaluate(page, `window.__dshUiEvents=[];window.__dshUiUnsubscribe=window.penguinPet.agentEvents.subscribe(e=>window.__dshUiEvents.push(JSON.parse(JSON.stringify(e))))`);
}
async function snapshot() { return evaluate(page, "window.penguinPet.agentTasks.getStatus()"); }
async function visibleRows() {
  return evaluate(page, `(()=>({rows:[...document.querySelectorAll('#task-tray .task-tray__list .task-tray__agent-row')].map(x=>({text:x.innerText,cls:x.className,child:x.querySelector('.task-tray__child-summary')?.textContent||''})),count:document.querySelector('.task-tray-toggle__count')?.textContent,expanded:document.querySelector('.task-tray-toggle')?.getAttribute('aria-expanded'),trayHidden:document.querySelector('#task-tray')?.hidden}))()`);
}
async function triggerScan() {
  // Atomically replace the unchanged valid terminal transcript to trigger the real directory watcher.
  const file = path.join(sessionRoot, encodeSession(sessionIds.root), "session.v4.jsonl.zstd");
  const bytes = fs.readFileSync(file);
  const replacement = `${file}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(replacement, bytes);
  fs.renameSync(replacement, file);
  await delay(300);
}
async function events() { return evaluate(page, "window.__dshUiEvents"); }
function assertPrivacy(value, label) {
  const serialized = JSON.stringify(value);
  const escapedWorkspace = JSON.stringify(workspace).slice(1, -1);
  assert(!serialized.includes(promptMarker) && !serialized.includes(toolMarker) && !serialized.includes(workspace) && !serialized.includes(escapedWorkspace), `${label} exposed raw prompt, tool output, or full cwd`);
}
async function waitForNoRows(label) {
  await waitFor(async () => (await visibleRows()).rows.length === 0, `${label}: rendered task row was not removed`);
}
async function cleanup() {
  try { await evaluate(page, "window.__dshUiUnsubscribe?.();true"); } catch {}
  page?.close(); page = undefined;
  if (inspector && child && child.exitCode === null) {
    try { await inspector.send("Runtime.evaluate", { expression: "setTimeout(()=>{process.getBuiltinModule('inspector').close();process.getBuiltinModule('module').createRequire(process.cwd()+'/package.json')('electron').app.quit()},20);true" }); } catch {}
  }
  inspector?.close(); inspector = undefined;
  if (child && child.exitCode === null && child.pid) {
    const done = await waitFor(() => child.exitCode !== null, "owned Electron process did not exit", 8000).catch(() => false);
    if (!done) await new Promise((resolve) => { const killer=spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide:true, stdio:"ignore" });killer.once("close",resolve);killer.once("error",()=>{child?.kill();resolve()});setTimeout(()=>{child?.kill();resolve()},5000); });
  }
  child = undefined;
}
function assert(condition, message) { if (!condition) throw new Error(message); }

async function run() {
  assert(process.platform === "win32", "This acceptance requires Windows Electron and cmd shim behavior");
  fs.mkdirSync(outputRoot, { recursive: true }); fs.mkdirSync(sessions, { recursive: true }); fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(path.join(isolatedProfile, ".claude", "projects"), { recursive: true });
  fs.mkdirSync(path.join(isolatedProfile, ".codex", "sessions"), { recursive: true });
  assert(fs.readdirSync(sessions).length === 0, "DSH sessions must be empty before launch");
  writeFixture(); writeSettings();
  currentStage = "actual-main-launch";
  await startApp();
  const initial = await snapshot();
  report.actualMainSnapshot = Boolean(initial && Array.isArray(initial.tasks));
  assert(report.actualMainSnapshot, "agentTasks.getStatus did not return the actual main-process snapshot");
  currentStage = "root-start";
  const rootSession = { id: sessionIds.root, turn: 1 };
  append(rootSession, [{ type: "turn/start" }, { type: "step/start", step: 1, private: true }], true);
  await waitFor(async () => (await snapshot()).tasks?.some((task) => task.source === "dsh-session" && task.agentId === "ui-dsh" && task.state === "running"), "Root DSH task did not appear in actual snapshot");
  await waitFor(async () => { const rows=await visibleRows();return rows.rows.length===1&&rows.rows[0].text.includes("DSH UI fixture")&&rows.rows[0].text.includes("workspace"); }, "Root DSH identity and workspace did not render as one task row");
  report.rootStarted = true;
  const rootSnapshot = await snapshot();
  const rootTask = rootSnapshot.tasks.find((task) => task.source === "dsh-session" && task.agentId === "ui-dsh");
  assert(rootTask && rootTask.workspaceLabel === "workspace", "Root task workspace identity was not sanitized/projected correctly");
  assertPrivacy({ snapshot: rootSnapshot, events: await events() }, "Active root public projection");

  currentStage = "native-tray-expand";
  const heightBeforeExpand = await appEvaluate(() => { const e=process.getBuiltinModule('module').createRequire(process.cwd()+'/package.json')('electron');return e.BrowserWindow.getAllWindows().find(w=>!w.webContents.getURL().includes('settings')).getContentBounds().height; });
  await evaluate(page, "document.querySelector('.task-tray-toggle')?.click();true");
  await waitFor(async () => { const r=await visibleRows();return r.expanded==="true"&&!r.trayHidden; }, "Native task tray viewport expansion was not acknowledged");
  const heightAfterExpand = await waitFor(async () => appEvaluate(() => { const e=process.getBuiltinModule('module').createRequire(process.cwd()+'/package.json')('electron');return e.BrowserWindow.getAllWindows().find(w=>!w.webContents.getURL().includes('settings')).getContentBounds().height; }).then(h=>h>heightBeforeExpand?h:false), "Native pet window did not grow with task tray expansion");
  report.nativeTrayExpanded = heightAfterExpand > heightBeforeExpand;

  currentStage = "child-aggregate";
  const childSession = { id: sessionIds.child, parentSession: sessionIds.root, turn: 1 };
  append(childSession, [{ type: "turn/start" }, { type: "step/start", step: 1, private: true }], true);
  await waitFor(async () => { const s=await snapshot();const root=s.tasks?.find(t=>t.source==="dsh-session"&&t.agentId==="ui-dsh"&&t.taskScope==="root");const r=await visibleRows();const child=r.rows[0]?.child||"";return root?.childTaskProgress?.active===1&&r.rows.length===1&&child.includes("子代理")&&child.includes("1"); }, "Exact child was not aggregated as one active root with one tray row and child summary");
  report.childAggregated = true;
  assertPrivacy({ snapshot: await snapshot(), events: await events() }, "Active root and child public projection");
  append(childSession, [{ type: "turn/end", reason: "completed" }]);
  await waitFor(async () => { const s=await snapshot();const root=s.tasks?.find(t=>t.source==="dsh-session"&&t.agentId==="ui-dsh"&&t.taskScope==="root");return root?.childTaskProgress?.active===0; }, "Child completion did not update root aggregate");
  assertPrivacy({ snapshot: await snapshot(), events: await events() }, "Child terminal public projection");
  await delay(500);
  const childEvents = await events();
  report.childCompletionSilent = !childEvents.some((e) => e.metadata?.completion?.taskScope === "child" || e.metadata?.completion?.sessionId === sessionIds.child);
  assert(report.childCompletionSilent, "Child completion emitted a standalone completion event");

  currentStage = "root-completion";
  append(rootSession, [{ type: "turn/end", reason: "completed" }]);
  await waitFor(async () => !(await snapshot()).tasks?.some((task) => task.source === "dsh-session" && task.agentId === "ui-dsh"), "Completed root remained in active snapshot");
  await waitForNoRows("Completed root");
  await waitFor(async () => { const e=await events();return e.filter(x=>x.type==="task.completed"&&x.metadata?.completion?.source==="dsh-session"&&x.metadata.completion?.taskScope==="root").length===1; }, "Root completion event was not emitted exactly once");
  const completeEvents = (await events()).filter(x=>x.type==="task.completed"&&x.metadata?.completion?.source==="dsh-session"&&x.metadata.completion?.taskScope==="root");
  report.rootCompletion = completeEvents.length === 1 && completeEvents[0].metadata.completion.terminalState === "completed";
  assert(report.rootCompletion, "Root completion event metadata did not carry one correct completed outcome");

  currentStage = "interrupted-turn";
  rootSession.turn = 2;
  append(rootSession, [{ type: "turn/start" }, { type: "step/start", step: 1, private: true }]);
  await waitFor(async () => (await snapshot()).tasks?.some(t=>t.source==="dsh-session"&&t.agentId==="ui-dsh"&&t.state==="running"), "Second DSH turn did not start");
  append(rootSession, [{ type: "turn/end", reason: "interrupted" }]);
  await waitFor(async () => (await events()).some(e=>e.type==="task.failed"&&e.metadata?.completion?.source==="dsh-session"&&e.metadata.completion.terminalState==="interrupted"), "Interrupted DSH turn did not map to interrupted completion");
  await waitForNoRows("Interrupted root");
  report.interrupted = true;

  currentStage = "failed-turn";
  rootSession.turn = 3;
  append(rootSession, [{ type: "turn/start" }, { type: "step/start", step: 1, private: true }]);
  await waitFor(async () => (await snapshot()).tasks?.some(t=>t.source==="dsh-session"&&t.agentId==="ui-dsh"&&t.state==="running"), "Third DSH turn did not start");
  append(rootSession, [{ type: "turn/end", reason: "error" }]);
  await waitFor(async () => (await events()).some(e=>e.type==="task.failed"&&e.metadata?.completion?.source==="dsh-session"&&e.metadata.completion.terminalState==="failed"), "Error DSH turn did not map to failed completion");
  await waitForNoRows("Failed root");
  report.failed = true;
  const eventCount = (await events()).length;
  const cardSnapshot = (await snapshot()).tasks?.map(({ id, agentId, source, state, taskScope, title }) => ({ id, agentId, source, state, taskScope, title })) || [];
  const renderedRows = (await visibleRows()).rows.map(({ text, cls, child }) => ({ text, cls, child }));
  const rowCount = (await visibleRows()).rows.length;
  await triggerScan();
  await waitFor(async () => (await events()).length === eventCount, "Identical terminal transcript replacement emitted duplicate events");
  await triggerScan();
  await delay(500);
  const rescannedCards = (await snapshot()).tasks?.map(({ id, agentId, source, state, taskScope, title }) => ({ id, agentId, source, state, taskScope, title })) || [];
  const rescannedRows = (await visibleRows()).rows.map(({ text, cls, child }) => ({ text, cls, child }));
  report.duplicateScanStable = (await events()).length === eventCount && JSON.stringify(rescannedCards) === JSON.stringify(cardSnapshot) && JSON.stringify(rescannedRows) === JSON.stringify(renderedRows) && (await visibleRows()).rows.length === rowCount;

  currentStage = "privacy-boundary";
  assertPrivacy({ snapshot: await snapshot(), events: await events() }, "Final public projection");
  report.privacySafe = true;
  assert(report.rootStarted && report.childAggregated && report.childCompletionSilent && report.rootCompletion && report.interrupted && report.failed && report.duplicateScanStable && report.nativeTrayExpanded, "One or more DSH UI acceptance assertions failed");
  report.passed = true;
}

(async () => {
  try { await run(); }
  catch (error) { report.passed = false; report.failureStage = currentStage; report.error = String(error?.message || error).slice(0, 240); }
  finally {
    try { await cleanup(); } catch (error) { report.passed = false; report.failureStage ||= "cleanup"; report.error ||= String(error?.message || error).slice(0, 240); }
    const resolved = path.resolve(scratch); const relative = path.relative(outputRoot, resolved);
    if (relative.startsWith("..") || path.isAbsolute(relative) || !/^agent-settings-ui-[0-9]+-[a-f0-9]+$/i.test(path.basename(resolved))) {
      report.passed = false; report.failureStage ||= "cleanup-path"; report.error ||= "scratch path rejected";
    } else {
      try { fs.rmSync(resolved, { recursive: true, force: true }); }
      catch (error) { report.passed = false; report.failureStage ||= "cleanup-scratch"; report.error ||= String(error?.message || error).slice(0, 160); }
    }
    console.log(JSON.stringify(report));
  }
  if (!report.passed) process.exitCode = 1;
})();
