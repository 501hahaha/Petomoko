import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import assert from "node:assert/strict";
import type { AgentConfig } from "../../../agents/types";
import { canonicalizeAgentConfigs, normalizeAgentConfigs } from "../../../agents/types";
import { parseCommandArgs, versionProbeArgs } from "../../../agents/command";
import { resolveAgentCommand, runAgentCommand, runVersionProbe } from "../cliRuntime";
import { resolveDshWorkingDirectory } from "../dshWorkspace";
import { createDshRunProjection, dshRunFailureText, withDshJsonFlag } from "../dshRunEvents";
import { buildCodeBuddyCliArgs, classifyCodeBuddyFailure, classifyDshFailure, parseCodeBuddyOutput, resolveCodeBuddyWorkingDirectory } from "../codeBuddyCli";
import { managedCliAdapter } from "../agentCliIdentity";
import { discoverAgentModelOptions } from "../modelCatalog";
import { testAgentRequest, testLocalAgent } from "../discovery";
import { probeAgentRuntime } from "../processProbe";
import { deepSeekHarnessAccountPatchPath, hasDshCustomPatch, withDeepSeekHarnessAccountPatch } from "../dshProfilePatch";
import { dshReplyTimeoutMs, generateReply } from "../../wechat/replyGenerator";
import type { WeChatConfig } from "../../wechat/config";
import { checkRealtimeWeChatReply } from "../../wechat/tests/RealtimeWeChatReplyTest";
import { configureDisplayPromptContextProvider } from "../../media/displayTopologyPrompt";
import type { DisplayTopology } from "../../media/displayTopology";

function fixtureAgent(sourceApp: "dsh" | "workbuddy", command: string, args: string, cwd: string): AgentConfig {
  return {
    id: "cli-fixture-" + sourceApp,
    displayName: sourceApp === "dsh" ? "DSH fixture" : "CodeBuddy fixture",
    provider: "custom",
    protocol: "custom",
    command,
    args,
    workingDirectory: cwd,
    enabled: true,
    agentCardVisible: true,
    source: "manual",
    sourceApp,
    model: null,
  } as AgentConfig;
}

async function checkClaudeChatOnlyCredential(): Promise<void> {
  const envName = "PENGUIN_WECHAT_CLAUDE_AUTH_TOKEN";
  const originalToken = process.env[envName];
  const originalFetch = globalThis.fetch;
  const token = randomBytes(24).toString("base64url");
  let requests = 0;
  let failRequest = false;
  const chat = (claudeBaseUrl: string) => generateReply(
    { claudeBaseUrl, claudeModel: "fixture-model" } as WeChatConfig,
    "fixture prompt", "claude", "", "read-only", undefined, "fixture-claude-chat", undefined, "chat-only",
  );
  globalThis.fetch = async (resource, options) => {
    requests += 1;
    assert.equal(String(resource), "http://127.0.0.1:15721/v1/messages");
    assert.equal(new Headers(options?.headers).get("Authorization"), `Bearer ${token}`);
    assert.equal(options?.redirect, "error");
    return failRequest ? new Response(token, { status: 401 }) : Response.json({ content: [{ type: "text", text: "fixture reply" }] });
  };
  try {
    delete process.env[envName];
    await assert.rejects(chat("http://127.0.0.1:15721"), /缺少凭据/);
    process.env[envName] = token + " invalid";
    await assert.rejects(chat("http://127.0.0.1:15721"), /凭据格式无效/);
    process.env[envName] = token;
    await assert.rejects(chat("http://example.invalid"), /地址无效/);
    assert.equal(requests, 0);
    assert.equal(await chat("http://127.0.0.1:15721"), "fixture reply");
    failRequest = true;
    await assert.rejects(chat("http://127.0.0.1:15721"), { message: "Claude 代理请求失败（HTTP 401）" });
    assert.equal(requests, 2);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) delete process.env[envName];
    else process.env[envName] = originalToken;
  }
}

export async function runAgentCliRuntimeSelfTest(): Promise<void> {
  await checkClaudeChatOnlyCredential();
  assert.equal(dshReplyTimeoutMs("chat-only"), 180_000, "DSH chat-only keeps the existing reply bound");
  assert.equal(dshReplyTimeoutMs("allow-tools"), 300_000, "DSH tool-enabled replies get a bounded five-minute budget");
  assert.deepEqual(withDshJsonFlag(["headless", "-"]), ["headless", "--json", "-"], "DSH --json must precede the stdin marker");
  assert.deepEqual(withDshJsonFlag(["headless", "--patch=x.yml", "-"]), ["headless", "--patch=x.yml", "--json", "-"], "DSH --json must precede the stdin marker after custom patch args");
  assert.deepEqual(withDshJsonFlag(["headless", "--json", "-"]), ["headless", "--json", "-"], "an explicit DSH --json must not be duplicated");
  assert.deepEqual(withDshJsonFlag(["headless", "--session-id", "s1", "--patch", "x.yml"]), ["headless", "--session-id", "s1", "--patch", "x.yml", "--json"], "no-stdin custom args must keep launcher flags before the appended --json");
  assert.deepEqual(withDshJsonFlag(["headless", "-", "--json"]), ["headless", "--json", "-", "--json"], "a task word --json after the stdin marker must not suppress the real flag");
  const projected: Array<{ status: string; detail: string }> = [];
  const projection = createDshRunProjection((status, detail) => projected.push({ status, detail }));
  projection.handleLine(JSON.stringify({ type: "thinking", text: "SECRET-REASONING" }));
  projection.handleLine(JSON.stringify({ type: "text", text: "SECRET-INTERMEDIATE" }));
  projection.handleLine(JSON.stringify({ type: "tool_call", callId: "c1", tool: "C:\\private\\tool.exe", input: { secret: "SECRET-INPUT" } }));
  projection.handleLine("not json");
  projection.handleLine(JSON.stringify({ type: "status", phase: "turn_end", turn: 1, reason: { kind: "error", error: { message: "MISSING_CREDENTIAL", code: "AUTH" } } }));
  projection.handleLine(JSON.stringify({ type: "final", text: "FINAL-ANSWER" }));
  assert.equal(projection.state.finalText, "FINAL-ANSWER");
  assert.ok(!JSON.stringify(projected).includes("SECRET"), "reasoning/intermediate/tool input must not enter progress");
  assert.ok(projected.some((entry) => entry.detail === "调用工具 工具"), "unsafe tool names must be redacted");
  assert.ok(dshRunFailureText(projection.state).includes("MISSING_CREDENTIAL"), "turn errors must retain a classification token");
  const root = await mkdtemp(join(tmpdir(), "penguin agent cli 验证-"));
  const ownedTreePids = new Set<number>();
  const bin = join(root, "runtime with spaces");
  const entry = join(bin, "node_modules", "fixture-agent", "cli.cjs");
  const userData = join(root, "isolated user data");
  await mkdir(join(bin, "node_modules", "fixture-agent"), { recursive: true });
  await mkdir(userData, { recursive: true });
  assert.deepEqual(parseCommandArgs('--tools ""'), ["--tools", ""], "quoted empty CLI values must be preserved");
  assert.deepEqual(parseCommandArgs("--model gpt-5 -p"), ["--model", "gpt-5", "-p"]);
  const isolatedUserData = process.env.PENGUIN_AGENT_CLI_TEST_USERDATA || userData;
  const codeBuddyWorkspace = resolveCodeBuddyWorkingDirectory({});
  assert.equal(codeBuddyWorkspace, join(isolatedUserData, "agent-workspaces", "codebuddy"));
  assert.equal(existsSync(codeBuddyWorkspace), true);
  assert.equal(resolveCodeBuddyWorkingDirectory({ agentWorkingDirectory: userData }), userData, "explicit Agent workspace must win");
  assert.equal(resolveCodeBuddyWorkingDirectory({ globalWorkspace: userData }), userData, "explicit global workspace must win");

  const chatArgs = buildCodeBuddyCliArgs("-p", { permissionPolicy: "chat-only", sandboxMode: "danger-full-access", kind: "reply" });
  assert.deepEqual(chatArgs.args.slice(chatArgs.args.indexOf("--tools"), chatArgs.args.indexOf("--tools") + 2), ["--tools", ""]);
  assert.equal(chatArgs.args.includes("--dangerously-skip-permissions"), false, "chat-only must never inherit full access");
  assert.equal(chatArgs.args[chatArgs.args.indexOf("--permission-mode") + 1], "plan");
  assert.equal(chatArgs.args.includes("--strict-mcp-config"), true);
  assert.equal(chatArgs.args.includes("--no-session-persistence"), true);
  const readOnlyArgs = buildCodeBuddyCliArgs("-p", { permissionPolicy: "allow-tools", sandboxMode: "read-only", kind: "reply" });
  assert.equal(readOnlyArgs.args.includes("--dangerously-skip-permissions"), false);
  assert.throws(() => buildCodeBuddyCliArgs("-p", { permissionPolicy: "allow-tools", sandboxMode: "workspace-write", kind: "reply" }), /无法保证桌宠工作区写入边界/);
  const fullArgs = buildCodeBuddyCliArgs("-p", { permissionPolicy: "allow-tools", sandboxMode: "danger-full-access", kind: "reply" });
  assert.equal(fullArgs.args[fullArgs.args.indexOf("--tools") + 1], "default");
  assert.equal(fullArgs.args[fullArgs.args.indexOf("--permission-mode") + 1], "bypassPermissions");
  assert.equal(fullArgs.args.includes("--dangerously-skip-permissions"), true);
  assert.throws(() => buildCodeBuddyCliArgs("-p -y", { permissionPolicy: "allow-tools", sandboxMode: "workspace-write", kind: "reply" }), { code: "ECODEBUDDYCONFIG" });
  assert.throws(() => buildCodeBuddyCliArgs("-p --permission-mode bypassPermissions", { permissionPolicy: "allow-tools", sandboxMode: "workspace-write", kind: "reply" }), { code: "ECODEBUDDYCONFIG" });
  assert.throws(() => buildCodeBuddyCliArgs("-p --resume previous", { permissionPolicy: "allow-tools", sandboxMode: "workspace-write", kind: "reply" }), { code: "ECODEBUDDYCONFIG" });
  assert.throws(() => buildCodeBuddyCliArgs("-p --input-format stream-json", { permissionPolicy: "allow-tools", sandboxMode: "workspace-write", kind: "reply" }), { code: "ECODEBUDDYCONFIG" });
  assert.throws(() => buildCodeBuddyCliArgs("-p do this prompt", { permissionPolicy: "allow-tools", sandboxMode: "workspace-write", kind: "reply" }), { code: "ECODEBUDDYCONFIG" });
  const selectedModelArgs = buildCodeBuddyCliArgs("-p --model argument-model --model=duplicate-model", {
    permissionPolicy: "allow-tools", sandboxMode: "read-only", kind: "reply", selectedModelId: "fixture-selected",
  }).args;
  assert.deepEqual(selectedModelArgs.filter((argument) => argument === "--model"), ["--model"]);
  assert.equal(selectedModelArgs[selectedModelArgs.indexOf("--model") + 1], "fixture-selected", "an explicitly selected model must replace duplicate CLI --model flags");
  assert.throws(() => buildCodeBuddyCliArgs("-p", { permissionPolicy: "chat-only", sandboxMode: "read-only", kind: "reply", selectedModelId: "x\n--dangerously-skip-permissions" }), { code: "ECODEBUDDYCONFIG" });
  const retainedArgs = buildCodeBuddyCliArgs("-p --model argument-model", { permissionPolicy: "chat-only", sandboxMode: "read-only", kind: "reply", fallbackModelId: "saved-model" }).args;
  assert.equal(retainedArgs[retainedArgs.indexOf("--model") + 1], "argument-model", "explicit CLI model args stay authoritative until a model is selected in Agent detail");
  assert.equal(classifyCodeBuddyFailure("The report contains the number 401 in a row", "", "text"), "unknown", "ordinary response numbers must not be misclassified as login errors");
  assert.equal(classifyCodeBuddyFailure("", "HTTP 401 invalid API key", "text"), "authentication");
  assert.equal(classifyDshFailure("", "ACCOUNT_SIGN_IN_REQUIRED: Sign in to DeepSeek"), "authentication");
  assert.equal(classifyDshFailure("", "ACCOUNT_TOKEN_INVALID"), "authentication");
  assert.equal(classifyDshFailure("", "ACCOUNT_QUOTA_EXCEEDED"), "rate-limited");
  assert.equal(classifyDshFailure("", '{"error":{"code":"REQUEST_TIMEOUT","message":"task timed out"}}'), "timeout");
  assert.equal(classifyDshFailure("", "MISSING_CREDENTIAL"), "authentication");
  assert.equal(classifyDshFailure("", '{"error":{"code":"RATE_LIMIT","message":"limited"}}'), "rate-limited");
  assert.equal(managedCliAdapter({ sourceApp: "unknown", command: "C:\\tools\\dsh.cmd" } as AgentConfig), "dsh");
  assert.equal(managedCliAdapter({ sourceApp: "unknown", command: "cbc" } as AgentConfig), "codebuddy");
  for (const command of ["dsh", "dsh.cmd", "cbc", "codebuddy", "workbuddy.exe"]) {
    assert.deepEqual(versionProbeArgs({ sourceApp: "unknown", command, args: "headless --patch=profile.yml - -p --model task-model" } as AgentConfig), [], `${command} version probes must not inherit task arguments`);
  }
  assert.deepEqual(versionProbeArgs({ sourceApp: "claude-code", command: "claude", args: "--setting-sources user" } as AgentConfig), ["--setting-sources", "user"]);
  assert.deepEqual(versionProbeArgs({ sourceApp: "hermes", command: "hermes", args: "--verbose" } as AgentConfig), ["--verbose"]);
  const canonicalizeFixture = (config: AgentConfig): AgentConfig => canonicalizeAgentConfigs(normalizeAgentConfigs([config])).configs[0];
  const clearedDsh = canonicalizeFixture({
    ...fixtureAgent("dsh", "C:\\tools\\dsh.cmd", "headless --patch=fixture.yml -", ""),
    sourceApp: "unknown",
    selectedModelId: null,
    model: null,
    modelOptions: [{ id: "dsh:flash", modelId: "deepseek-flash", displayName: "DeepSeek Flash", source: "dsh-default", isCurrentCcSwitch: false, selected: true, lastSeenAt: 1 }],
  });
  assert.equal(clearedDsh.selectedModelId, null, "empty DSH model selection must survive normalization/canonicalization");
  assert.equal(clearedDsh.modelOptions?.some((option) => option.selected), false, "a DSH catalog candidate must not be promoted to selected");
  const clearedBuddy = canonicalizeFixture({
    ...fixtureAgent("workbuddy", "cbc", "-p --model argument-model", ""),
    sourceApp: "unknown",
    selectedModelId: null,
    model: null,
    modelOptions: [{ id: "buddy:candidate", modelId: "catalog-model", displayName: "Catalog Model", source: "cli-help", isCurrentCcSwitch: false, selected: true, lastSeenAt: 1 }],
  });
  assert.equal(clearedBuddy.selectedModelId, null, "a CodeBuddy candidate must not replace the saved CLI model argument");
  assert.equal(clearedBuddy.modelOptions?.some((option) => option.selected), false);
  assert.equal(clearedBuddy.args, "-p --model argument-model");
  const manualDsh = canonicalizeFixture({ ...clearedDsh, id: "dsh-manual", selectedModelId: "private-compatible-model", model: null });
  assert.equal(manualDsh.selectedModelId, "private-compatible-model", "manual selected IDs outside the catalog must survive canonicalization");
  assert.equal(manualDsh.modelOptions?.find((option) => option.modelId === "private-compatible-model")?.selected, true);
  assert.equal(manualDsh.modelOptions?.find((option) => option.modelId === "private-compatible-model")?.source, "manual");
  const legacyClaude = canonicalizeFixture({
    ...fixtureAgent("workbuddy", "claude", "", ""),
    id: "claude-legacy-model",
    provider: "claude",
    sourceApp: "claude-code",
    selectedModelId: null,
    model: null,
    modelOptions: [{ id: "claude:first", modelId: "legacy-first", displayName: "Legacy first", source: "local-config", isCurrentCcSwitch: false, selected: false, lastSeenAt: 0 }],
  });
  assert.equal(legacyClaude.selectedModelId, "legacy-first", "legacy Agent model selection rules must remain unchanged");
  assert.equal(parseCodeBuddyOutput(JSON.stringify([{ type: "message", role: "assistant", content: "ignored" }, { type: "result", subtype: "success", is_error: false, result: "FINAL_JSON" }]), "json"), "FINAL_JSON");
  assert.throws(() => parseCodeBuddyOutput(JSON.stringify({ response: "UNVERIFIED_OBJECT" }), "json"), { code: "ECODEBUDDYOUTPUT" });
  assert.equal(parseCodeBuddyOutput('{"type":"system","subtype":"init"}\n{"type":"assistant","message":{}}\n{"type":"result","subtype":"success","is_error":false,"result":"FINAL_STREAM"}\n', "stream-json"), "FINAL_STREAM");
  assert.throws(() => parseCodeBuddyOutput(JSON.stringify([{ type: "result", subtype: "error_max_turns", is_error: false, result: "do not return" }]), "json"), { code: "ECODEBUDDYOUTPUT" });
  assert.throws(() => parseCodeBuddyOutput('{"type":"assistant","message":{"content":"partial only"}}', "stream-json"), { code: "ECODEBUDDYOUTPUT" });
  const runtime = join(bin, process.platform === "win32" ? "node.exe" : "node");
  await copyFile(process.execPath, runtime);
  if (process.platform === "win32") await copyFile(process.execPath, join(bin, "bun.exe"));
  await writeFile(entry, [
    "const fs = require('node:fs');",
    "const args = process.argv.slice(2);",
    "const input = fs.readFileSync(0, 'utf8');",
    "if (process.env.PENGUIN_AGENT_CLI_CAPTURE_INPUT_FILE) fs.writeFileSync(process.env.PENGUIN_AGENT_CLI_CAPTURE_INPUT_FILE, input);",
    "if (process.env.PENGUIN_AGENT_CLI_EXPECT_SCREEN_CONTEXT && !input.includes('id=' + process.env.PENGUIN_AGENT_CLI_EXPECT_SCREEN_CONTEXT)) { process.stderr.write('expected screen context was not bound to this Agent'); process.exit(17); }",
    "if (process.env.PENGUIN_AGENT_CLI_EXPECT_NO_SCREEN_CONTEXT === '1' && input.includes('Fresh display topology')) { process.stderr.write('ordinary chat received display metadata'); process.exit(18); }",
    "if (process.env.PENGUIN_AGENT_TEST_ARGV_FILE) fs.appendFileSync(process.env.PENGUIN_AGENT_TEST_ARGV_FILE, JSON.stringify(args) + '\\n');",
    "if (process.env.PENGUIN_AGENT_CLI_EXPECTED_CWD && require('node:path').resolve(process.cwd()) !== require('node:path').resolve(process.env.PENGUIN_AGENT_CLI_EXPECTED_CWD)) { process.stderr.write('unexpected working directory'); process.exit(7); }",
    "if (process.env.PENGUIN_AGENT_CLI_EXPECTED_DSH_MODE && process.env.DSH_PERMISSION_MODE !== process.env.PENGUIN_AGENT_CLI_EXPECTED_DSH_MODE) { process.stderr.write('unexpected DSH permission mode'); process.exit(8); }",
    "const expectedTools = process.env.PENGUIN_CODEBUDDY_EXPECTED_TOOLS;",
    "if (expectedTools !== undefined) { const i = args.indexOf('--tools'); if (i < 0 || args[i + 1] !== expectedTools) { process.stderr.write('unexpected CodeBuddy tools'); process.exit(9); } }",
    "const expectedPermission = process.env.PENGUIN_CODEBUDDY_EXPECTED_PERMISSION;",
    "if (expectedPermission !== undefined) { const i = args.indexOf('--permission-mode'); if (i < 0 || args[i + 1] !== expectedPermission) { process.stderr.write('unexpected CodeBuddy permission'); process.exit(10); } }",
    "if (process.env.PENGUIN_CODEBUDDY_EXPECT_NO_SESSION === '1' && !args.includes('--no-session-persistence')) { process.stderr.write('session persistence was not disabled'); process.exit(11); }",
    "if (process.env.PENGUIN_CODEBUDDY_EXPECT_NO_BRIEF === '1' && /^(1|true|yes)$/i.test(process.env.CODEBUDDY_BRIEF || '')) { process.stderr.write('CodeBuddy user-message tool must stay disabled for Bot isolation'); process.exit(12); }",
    "if (process.env.PENGUIN_CODEBUDDY_EXPECT_NO_SANDBOX_BYPASS === '1' && /^(1|true|yes|on)$/i.test(process.env.CODEBUDDY_IS_SANDBOX || '')) { process.stderr.write('the local process must not claim to be sandboxed'); process.exit(13); }",
    "if (process.env.PENGUIN_CODEBUDDY_EXPECT_DISABLE_AUTO_MEMORY === '1' && (process.env.CODEBUDDY_CODE_DISABLE_AUTO_MEMORY !== '1' || process.env.CODEBUDDY_DISABLE_AUTO_MEMORY !== '1' || process.env.CODEBUDDY_MEMORY_EXTRACTION_ENABLED !== '0' || process.env.CODEBUDDY_MEMORY_EXTRACTION_DISABLED !== '1')) { process.stderr.write('CodeBuddy native auto-memory and background extraction must be disabled for isolated Bot turns'); process.exit(14); }",
    "const outputFormat = args[args.indexOf('--output-format') + 1] || 'text';",
    "if (args.includes('--help')) { process.stdout.write('  --model <model> Currently supported: (fixture-alpha, fixture-beta, bad;model)\\n'); process.exit(0); }",
    "if (process.env.PENGUIN_CODEBUDDY_EXPECT_MODEL) { const i = args.lastIndexOf('--model'); if (i < 0 || args[i + 1] !== process.env.PENGUIN_CODEBUDDY_EXPECT_MODEL) { process.stderr.write('unexpected CodeBuddy model'); process.exit(15); } }",
    "if (process.env.PENGUIN_DSH_EXPECT_MODEL) { const i = args.indexOf('--patch'); if (i < 0 || !fs.readFileSync(args[i + 1], 'utf8').includes('model: \\\"' + process.env.PENGUIN_DSH_EXPECT_MODEL + '\\\"')) { process.stderr.write('unexpected DSH model patch'); process.exit(16); } }",
    "const emit = (text, failure = false) => { if (outputFormat === 'json') process.stdout.write(JSON.stringify([{type:'message',role:'assistant',content:[{type:'text',text:'intermediate must not escape'}]},{type:'result',subtype:failure?'error_max_turns':'success',is_error:failure,result:text}])); else if (outputFormat === 'stream-json') process.stdout.write(JSON.stringify({type:'system',subtype:'init'})+'\\n'+JSON.stringify({type:'assistant',message:{content:[{type:'text',text:'intermediate'}]}})+'\\n'+JSON.stringify({type:'result',subtype:failure?'error_max_turns':'success',is_error:failure,result:text})+'\\n'); else process.stdout.write(text); };",
    "if (args.includes('--version')) { process.stdout.write('fixture-agent 1.0\\n'); if (args.includes('--hang-version')) setInterval(() => {}, 1000); else process.exit(0); }",
    "else if (args.includes('fixture-stderr-only')) process.stderr.write('PENGUIN_AGENT_HEALTH_OK');",
    "else if (args.includes('fixture-echo-marker')) process.stdout.write('startup log: PENGUIN_AGENT_HEALTH_OK');",
    "else if (args.includes('-y') && process.env.PENGUIN_CODEBUDDY_EXPECTED_PERMISSION !== 'bypassPermissions') { process.stderr.write('unexpected permission bypass'); process.exit(5); }",
    "else if (args.includes('--dangerously-skip-permissions') && process.env.PENGUIN_CODEBUDDY_EXPECTED_PERMISSION !== 'bypassPermissions') { process.stderr.write('unexpected permission bypass'); process.exit(5); }",
    "else if (args.includes('fixture-auth-result')) emit('HTTP 401 authentication failed: login required', true);",
    "else if (args.includes('fixture-rate-result')) emit('429 rate limit exceeded', true);",
    "else if (args.includes('fixture-stderr-auth')) process.stderr.write('401 Invalid API key for local probe');",
    "else if (args.includes('fixture-stderr-rate')) process.stderr.write('HTTP 429 rate limit exceeded');",
    "else if (args.includes('fixture-number-401')) process.stdout.write('The identifier 401 appears in this ordinary answer');",
    "else if (args.includes('--dsh-auth')) process.stderr.write('ACCOUNT_SIGN_IN_REQUIRED: Sign in to DeepSeek');",
    "else if (args.includes('--dsh-quota')) process.stderr.write('ACCOUNT_QUOTA_EXCEEDED');",
    "else if (args.includes('--dsh-timeout')) { process.stderr.write('REQUEST_TIMEOUT: task timed out'); process.exit(1); }",
    "else if (args.includes('fixture-stream-lines')) { process.stdout.write('{\"type\":\"status\"'); setTimeout(() => { process.stdout.write('}\\n{\"type\":\"final\",\"text\":\"TRAILING\"}'); }, 10); }",
    "else if (args.includes('--json')) { const w = (event) => process.stdout.write(JSON.stringify(event) + '\\n'); w({type:'session',sessionId:'fixture-dsh',cwd:process.cwd()}); w({type:'status',phase:'turn_start',turn:1}); w({type:'status',phase:'step_start',turn:1,step:1}); w({type:'tool_call',callId:'fixture-call',tool:'fixture_tool',input:{}}); w({type:'tool_result',callId:'fixture-call',status:'completed',result:'ok'}); w({type:'status',phase:'turn_end',turn:1,reason:{kind:'completed'}}); w({type:'final',text:'PENGUIN_AGENT_REPLY_OK'}); }",
    "else if (args.includes('fixture-auth-error')) { emit('authentication failed: login required', true); setTimeout(() => process.exit(1), 10); }",
    "else if (args.includes('fixture-rate-error')) { emit('429 rate limit exceeded', true); setTimeout(() => process.exit(1), 10); }",
    "else if (args.includes('fixture-error-result')) emit('failure body should not be returned', true);",
    "else if (args.includes('-p') && input.includes('PENGUIN_AGENT_HEALTH_OK')) emit('PENGUIN_AGENT_HEALTH_OK');",
    "else if (args.includes('headless') && args.includes('-') && args.some(arg => arg === '--patch' || arg.startsWith('--patch=')) && input.includes('PENGUIN_AGENT_HEALTH_OK')) process.stdout.write('PENGUIN_AGENT_HEALTH_OK');",
    "else if (input.includes('PENGUIN_REPLY_INPUT') || input.includes('new message:')) emit('PENGUIN_AGENT_REPLY_OK');",
    "else { process.stderr.write('fixture did not receive expected stdin/args'); process.exit(6); }",
  ].join("\n"), "utf8");
  try {
    if (process.platform !== "win32") return;
    const cmdPath = join(bin, "fixture.cmd");
    const bunPath = join(bin, "fixture-bun.cmd");
    const ps1Path = join(bin, "fixture.ps1");
    await writeFile(cmdPath, '@echo off\r\n"%~dp0%\\node.exe" "%~dp0%\\node_modules\\fixture-agent\\cli.cjs" %*\r\n', "utf8");
    await writeFile(bunPath, '@echo off\r\n"%~dp0%\\bun.exe" "%~dp0%\\node_modules\\fixture-agent\\cli.cjs" %*\r\n', "utf8");
    await writeFile(ps1Path, '& "$basedir\\node.exe" "$basedir\\node_modules\\fixture-agent\\cli.cjs" $args\n', "utf8");

    await checkRealtimeWeChatReply(fixtureAgent("dsh", cmdPath, "headless -", root), root);

    const target = await resolveAgentCommand(cmdPath, { platform: "win32" });
    assert.equal(target.prefixArgs.length, 1);
    assert.match(target.prefixArgs[0], /cli\.cjs$/i);
    const version = await runVersionProbe(target, ["--version"], { timeoutMs: 1500 });
    assert.match(version.stdout, /fixture-agent 1\.0/);
    const globalBin = join(root, "global npm shim");
    await mkdir(join(globalBin, "node_modules", "fixture-agent"), { recursive: true });
    await copyFile(entry, join(globalBin, "node_modules", "fixture-agent", "cli.cjs"));
    const globalCmd = join(globalBin, "fixture-global.cmd");
    await writeFile(globalCmd, '@echo off\r\n"%~dp0%\\node.exe" "%~dp0%\\node_modules\\fixture-agent\\cli.cjs" %*\r\n', "utf8");
    const globalTarget = await resolveAgentCommand(globalCmd, { platform: "win32" });
    const previousPath = process.env.PATH;
    try {
      process.env.PATH = [globalBin, previousPath].join(";");
      assert.deepEqual(await resolveAgentCommand("fixture-global"), globalTarget,
        "a single matching .cmd among missing extensions must resolve on PATH");
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
    assert.equal(globalTarget.file.toLowerCase(), "node", "npm global shims must fall back to Node on PATH");
    assert.match((await runVersionProbe(globalTarget, ["--version"], { timeoutMs: 1500 })).stdout, /fixture-agent 1\.0/);
    const bunTarget = await resolveAgentCommand(bunPath, { platform: "win32" });
    assert.match(bunTarget.file, /bun\.exe$/i);
    assert.match(bunTarget.prefixArgs[0], /cli\.cjs$/i);
    const ps1Target = await resolveAgentCommand(ps1Path, { platform: "win32" });
    assert.match(ps1Target.file, /node\.exe$/i);
    assert.match(ps1Target.prefixArgs[0], /cli\.cjs$/i);

    const nativePackageDirectory = join(bin, "node_modules", "fixture-native", "bin");
    await mkdir(nativePackageDirectory, { recursive: true });
    const nativePackageExe = join(nativePackageDirectory, "agent.exe");
    await copyFile(process.execPath, nativePackageExe);
    const nativeCmd = join(bin, "fixture-native.cmd");
    const nativePs1 = join(bin, "fixture-native.ps1");
    await writeFile(nativeCmd, '@echo off\r\n"%dp0%\\node_modules\\fixture-native\\bin\\agent.exe" %*\r\n', "utf8");
    await writeFile(nativePs1, '& "$basedir\\node_modules\\fixture-native\\bin\\agent.exe" $args\n', "utf8");
    for (const shim of [nativeCmd, nativePs1]) {
      let nativeTarget;
      try {
        nativeTarget = await resolveAgentCommand(shim, { platform: "win32" });
      } catch (error) {
        throw new Error(`native ${shim.endsWith(".cmd") ? "cmd" : "PowerShell"} wrapper resolution failed: ${(error as NodeJS.ErrnoException).code ?? "unknown"}`);
      }
      assert.equal(nativeTarget.file, nativePackageExe, "native npm package binaries may be reached through recognized basedir wrappers");
      assert.deepEqual(nativeTarget.prefixArgs, []);
    }
    const nestedWrapperDirectory = join(bin, "nested");
    await mkdir(nestedWrapperDirectory, { recursive: true });
    const outsideNativeExe = join(bin, "outside.exe");
    await copyFile(process.execPath, outsideNativeExe);
    const escapingNativePs1 = join(nestedWrapperDirectory, "escaping-native.ps1");
    await writeFile(escapingNativePs1, '& "$basedir\\node_modules\\..\\..\\outside.exe" $args\n', "utf8");
    await assert.rejects(resolveAgentCommand(escapingNativePs1, { platform: "win32" }), { code: "ENOENT" }, "native executable references must remain inside the wrapper's node_modules tree");

    const codeBuddyEntry = join(bin, "node_modules", "@tencent-ai", "codebuddy-code", "bin", "codebuddy");
    await mkdir(join(bin, "node_modules", "@tencent-ai", "codebuddy-code", "bin"), { recursive: true });
    await writeFile(codeBuddyEntry, "#!/usr/bin/env node\n" + await readFile(entry, "utf8"), "utf8");
    const codeBuddyCmd = join(bin, "codebuddy.cmd");
    const cbcAliasCmd = join(bin, "cbc.cmd");
    const workbuddyAliasCmd = join(bin, "workbuddy.cmd");
    const codeBuddyPs1 = join(bin, "codebuddy.ps1");
    await writeFile(codeBuddyCmd, '@echo off\r\n"%~dp0%\\node.exe" "%~dp0%\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy" %*\r\n', "utf8");
    await writeFile(cbcAliasCmd, '@echo off\r\n"%~dp0%\\node.exe" "%~dp0%\\node_modules\\fixture-agent\\cli.cjs" %*\r\n', "utf8");
    await writeFile(workbuddyAliasCmd, '@echo off\r\n"%~dp0%\\node.exe" "%~dp0%\\node_modules\\fixture-agent\\cli.cjs" %*\r\n', "utf8");
    await writeFile(codeBuddyPs1, '& "$basedir\\node.exe" "$basedir\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy" $args\n', "utf8");
    for (const shim of [codeBuddyCmd, codeBuddyPs1]) {
      const resolvedCodeBuddy = await resolveAgentCommand(shim, { platform: "win32" });
      assert.match(resolvedCodeBuddy.file, /node\.exe$/i);
      assert.equal(resolvedCodeBuddy.prefixArgs[0], codeBuddyEntry, "the official extensionless node_modules entry should resolve only through its Node shebang");
      assert.match((await runVersionProbe(resolvedCodeBuddy, ["--version"], { timeoutMs: 1_500 })).stdout, /fixture-agent 1\.0/);
    }
    const nestedShimDirectory = join(bin, "nested-shims");
    await mkdir(nestedShimDirectory, { recursive: true });
    const escapedPayload = join(bin, "outside.cjs");
    const escapeMarker = join(root, "wrapper-traversal-ran.txt");
    await writeFile(escapedPayload, `require('node:fs').writeFileSync(${JSON.stringify(escapeMarker)}, 'ran');`, "utf8");
    const traversalShim = join(nestedShimDirectory, "traversal.cmd");
    await writeFile(traversalShim, '@echo off\r\n"%~dp0%\\node.exe" "%~dp0%\\node_modules\\..\\..\\outside.cjs" %*\r\n', "utf8");
    await assert.rejects(resolveAgentCommand(traversalShim, { platform: "win32" }), { code: "ENOENT" }, "npm wrapper scripts must not escape node_modules with parent-directory traversal");
    assert.equal(existsSync(escapeMarker), false, "resolving an escaped wrapper must never execute its payload");
    const discoveredModels = await discoverAgentModelOptions(fixtureAgent("workbuddy", codeBuddyCmd, "-p", ""));
    assert.deepEqual(discoveredModels.filter((option) => option.source === "cli-help").map((option) => option.modelId), ["fixture-alpha", "fixture-beta"], "CodeBuddy models must be parsed from local help and unsafe IDs rejected");

    const extensionless = join(bin, "posix-shim");
    await writeFile(extensionless, "#!/usr/bin/env node\n", "utf8");
    await assert.rejects(resolveAgentCommand("dsh", { platform: "win32", candidates: [extensionless] }), { code: "ENOENT" });
    const patchPath = await deepSeekHarnessAccountPatchPath();
    const proPatchPath = await deepSeekHarnessAccountPatchPath("deepseek-v4-pro");
    assert.notEqual(patchPath, proPatchPath, "different model patches need separate paths for concurrent requests");
    assert.equal(await deepSeekHarnessAccountPatchPath(), patchPath, "the same model reuses its deterministic patch path");
    assert.equal(patchPath.includes("deepseek-flash"), false, "model IDs must not appear in generated patch filenames");
    const proPatch = await readFile(proPatchPath, "utf8");
    assert.match(proPatch, /model: "deepseek-v4-pro"/);
    assert.doesNotMatch(proPatch, /sk-[A-Za-z0-9]{12,}/, "generated profile patches must never contain credentials");
    assert.deepEqual(withDeepSeekHarnessAccountPatch(["headless", "-"], patchPath), ["headless", "--patch", patchPath, "-"]);
    assert.deepEqual(withDeepSeekHarnessAccountPatch(["headless", "--patch", "user.yml", "-"], "generated.yml"), ["headless", "--patch", "user.yml", "-"]);
    assert.deepEqual(withDeepSeekHarnessAccountPatch(["headless", "--patch=user.yml", "-"], "generated.yml"), ["headless", "--patch=user.yml", "-"]);
    assert.equal(hasDshCustomPatch(["headless", "--patch=user.yml", "-"]), true);

    const isolatedUserData = process.env.PENGUIN_AGENT_CLI_TEST_USERDATA || userData;
    const managedDshWorkspace = resolveDshWorkingDirectory({ fallbackDirectory: root });
    if (process.platform === "win32") {
      assert.equal(managedDshWorkspace, join(isolatedUserData, "agent-workspaces", "dsh"));
      assert.equal(existsSync(managedDshWorkspace), true);
      const tempRelation = relative(managedDshWorkspace, tmpdir());
      assert.ok(tempRelation === ".." || tempRelation.startsWith("..\\") || isAbsolute(tempRelation), "system temp must remain outside DSH workspace");
      assert.equal(resolveDshWorkingDirectory({ agentWorkingDirectory: isolatedUserData, fallbackDirectory: root }), isolatedUserData, "explicit per-Agent workspace must win");
      assert.equal(resolveDshWorkingDirectory({ globalWorkspace: isolatedUserData, fallbackDirectory: root }), isolatedUserData, "explicit global workspace must win");
      assert.throws(() => resolveDshWorkingDirectory({ agentWorkingDirectory: homedir(), fallbackDirectory: root }), { code: "EDSHWORKSPACE" }, "unsafe explicit home workspace must fail clearly");
    }

    const dsh = fixtureAgent("dsh", cmdPath, "headless -", root);
    const dshAliasCmd = join(bin, "dsh.cmd");
    await copyFile(cmdPath, dshAliasCmd);
    const argvFile = join(root, "cli-argv.jsonl");
    const originalArgvFile = process.env.PENGUIN_AGENT_TEST_ARGV_FILE;
    process.env.PENGUIN_AGENT_TEST_ARGV_FILE = argvFile;
    const dshUnknownSource = { ...dsh, sourceApp: "unknown" as const, command: dshAliasCmd, args: "headless --patch=fixture.yml -" };
    const commandCheck = await testLocalAgent(dshUnknownSource);
    assert.equal(commandCheck.ok, true);
    assert.deepEqual(JSON.parse((await readFile(argvFile, "utf8")).trim()), ["--version"], "testLocalAgent must send only --version to a DSH command alias");
    await writeFile(argvFile, "", "utf8");
    assert.deepEqual(await probeAgentRuntime([dshUnknownSource]), { [dsh.id]: "online" });
    assert.deepEqual(JSON.parse((await readFile(argvFile, "utf8")).trim()), ["--version"], "runtime probes must use the same alias-safe version argv");
    const missingCommand = await testLocalAgent({ ...dsh, command: join(root, "private", "missing.cmd") });
    assert.equal(missingCommand.ok, false);
    assert.equal(missingCommand.detail.includes(root), false, "command errors must not expose private paths");
    const originalHealthPermissionMode = process.env.DSH_PERMISSION_MODE;
    const originalHealthExpectedMode = process.env.PENGUIN_AGENT_CLI_EXPECTED_DSH_MODE;
    process.env.DSH_PERMISSION_MODE = "danger-full-access";
    process.env.PENGUIN_AGENT_CLI_EXPECTED_DSH_MODE = "read-only";
    let dshHealth: Awaited<ReturnType<typeof testAgentRequest>>;
    try {
      dshHealth = await testAgentRequest(dsh);
      assert.equal(process.env.DSH_PERMISSION_MODE, "danger-full-access", "health checks must not mutate Main's permission environment");
      const dshAliasConfig = { ...dsh, sourceApp: "unknown" as const, command: dshAliasCmd };
      assert.equal((await testAgentRequest(dshAliasConfig)).ok, true, "the explicit dsh executable alias must use the DSH health adapter");
      const aliasHealthArgs = JSON.parse((await readFile(argvFile, "utf8")).trim().split(/\r?\n/).at(-1)!) as string[];
      assert.ok(aliasHealthArgs.includes("headless") && aliasHealthArgs.includes("-"), "DSH health should retain only the health task arguments");
      assert.equal(aliasHealthArgs.includes("--version"), false, "DSH health must not be confused with version probing");
      const dshAuthHealth = await testAgentRequest({ ...dsh, args: "headless --dsh-auth -" });
      assert.equal(dshAuthHealth.errorCode, "authentication", "structured DSH account sign-in code must classify on exit zero");
      const dshQuotaHealth = await testAgentRequest({ ...dsh, args: "headless --dsh-quota -" });
      assert.equal(dshQuotaHealth.errorCode, "rate-limited", "structured DSH account quota code must classify on exit zero");
    } finally {
      if (originalHealthPermissionMode === undefined) delete process.env.DSH_PERMISSION_MODE;
      else process.env.DSH_PERMISSION_MODE = originalHealthPermissionMode;
      if (originalHealthExpectedMode === undefined) delete process.env.PENGUIN_AGENT_CLI_EXPECTED_DSH_MODE;
      else process.env.PENGUIN_AGENT_CLI_EXPECTED_DSH_MODE = originalHealthExpectedMode;
    }
    assert.equal(dshHealth.ok, true);
    assert.equal(dshHealth.mode, "custom-command");
    assert.equal(dshHealth.responsePreview, "PENGUIN_AGENT_HEALTH_OK");
    const patchText = await readFile(patchPath, "utf8");
    assert.match(patchText, /id: credentials\s+disabled: false/);
    assert.match(patchText, /id: authorization\s+disabled: false/);
    assert.match(patchText, /id: deepseek-account\s+disabled: false/);

    const expectedDshWorkspace = process.platform === "win32" ? managedDshWorkspace : process.cwd();
    const originalExpectedCwd = process.env.PENGUIN_AGENT_CLI_EXPECTED_CWD;
    const originalExpectedDshMode = process.env.PENGUIN_AGENT_CLI_EXPECTED_DSH_MODE;
    const originalDshPermissionMode = process.env.DSH_PERMISSION_MODE;
    const originalDshGlobalWorkspace = process.env.PENGUIN_WECHAT_AGENT_WORKSPACE;
    process.env.PENGUIN_AGENT_CLI_EXPECTED_CWD = expectedDshWorkspace;
    process.env.DSH_PERMISSION_MODE = "parent-sentinel";
    delete process.env.PENGUIN_WECHAT_AGENT_WORKSPACE;
    try {
      const dshDefaultCwd = fixtureAgent("dsh", cmdPath, "headless -", "");
      const defaultHealth = await testAgentRequest(dshDefaultCwd);
      assert.equal(defaultHealth.ok, true, "DSH health should use its isolated managed default workspace");
      assert.equal(defaultHealth.responsePreview, "PENGUIN_AGENT_HEALTH_OK");
      await writeFile(argvFile, "", "utf8");
      for (const testCase of [
        { sandbox: "read-only" as const, policy: "allow-tools" as const, expected: "read-only" },
        { sandbox: "workspace-write" as const, policy: "allow-tools" as const, expected: "workspace-write" },
        { sandbox: "danger-full-access" as const, policy: "allow-tools" as const, expected: "danger-full-access" },
        { sandbox: "danger-full-access" as const, policy: "chat-only" as const, expected: "read-only" },
      ]) {
        process.env.PENGUIN_AGENT_CLI_EXPECTED_DSH_MODE = testCase.expected;
        const progress: Array<{ status: string; detail: string }> = [];
        const reply = await generateReply({} as WeChatConfig, "PENGUIN_REPLY_INPUT", "custom", "", testCase.sandbox, (status, detail) => progress.push({ status, detail }), "fixture-dsh-default", dshDefaultCwd, testCase.policy, "本地测试");
        assert.equal(reply, "PENGUIN_AGENT_REPLY_OK", `DSH reply should work in ${testCase.expected} mode`);
        assert.ok(progress.some((entry) => entry.status === "tool"), "DSH --json tool events must surface as progress");
        assert.ok(progress.some((entry) => entry.status === "thinking" && entry.detail.includes("第 1 轮")), "DSH --json turn/step events must surface as progress");
        assert.ok(progress.some((entry) => entry.status === "response-ready"), "DSH --json final event must surface as response-ready");
        assert.equal(process.env.DSH_PERMISSION_MODE, "parent-sentinel", "the Main process DSH mode must remain unchanged");
      }
      const dshArgv = (await readFile(argvFile, "utf8")).split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as string[]);
      const jsonInvocations = dshArgv.filter((args) => args.includes("--json"));
      assert.ok(jsonInvocations.length > 0, "DSH reply must pass --json to the real child");
      for (const args of jsonInvocations) {
        const stdinIndex = args.indexOf("-");
        const jsonIndex = args.indexOf("--json");
        assert.ok(stdinIndex >= 0 && jsonIndex >= 0 && jsonIndex < stdinIndex, "DSH --json must precede the stdin marker in the real child argv");
        const patchIndex = args.findIndex((arg) => arg === "--patch" || arg.startsWith("--patch="));
        if (patchIndex >= 0) assert.ok(patchIndex < jsonIndex, "the DSH account patch must precede --json");
      }
      const streamedLines: string[] = [];
      const streamed = await runAgentCommand(
        { file: runtime, prefixArgs: [entry] },
        ["fixture-stream-lines"],
        { cwd: expectedDshWorkspace, timeoutMs: 1_500, captureStdout: false, onStdoutLine: (line) => streamedLines.push(line), envOverrides: { DSH_PERMISSION_MODE: "read-only" } },
      );
      assert.equal(streamed.stdout, "", "streaming mode must not retain stdout");
      assert.deepEqual(streamedLines, ['{"type":"status"}', '{"type":"final","text":"TRAILING"}'], "split and unterminated stdout lines must be delivered");

      process.env.PENGUIN_AGENT_CLI_EXPECTED_CWD = root;
      process.env.PENGUIN_AGENT_CLI_EXPECTED_DSH_MODE = "parent-sentinel";
      const undefinedOverride = await runAgentCommand(
        { file: runtime, prefixArgs: [entry] },
        ["-p"],
        { cwd: root, timeoutMs: 1_500, stdinText: "PENGUIN_AGENT_HEALTH_OK", envOverrides: { DSH_PERMISSION_MODE: undefined } },
      );
      assert.equal(undefinedOverride.stdout, "PENGUIN_AGENT_HEALTH_OK", "undefined env overrides must preserve inherited values");

      process.env.PENGUIN_AGENT_CLI_EXPECTED_DSH_MODE = "case-override";
      const caseOverride = await runAgentCommand(
        { file: runtime, prefixArgs: [entry] },
        ["-p"],
        { cwd: root, timeoutMs: 1_500, stdinText: "PENGUIN_AGENT_HEALTH_OK", envOverrides: { DSH_PERMISSION_MODE: "superseded", dsh_permission_mode: "case-override" } },
      );
      assert.equal(caseOverride.stdout, "PENGUIN_AGENT_HEALTH_OK", "Windows environment overrides must replace keys case-insensitively");
      assert.equal(process.env.DSH_PERMISSION_MODE, "parent-sentinel", "case-insensitive child overrides must not mutate the parent");
    } finally {
      if (originalExpectedCwd === undefined) delete process.env.PENGUIN_AGENT_CLI_EXPECTED_CWD;
      else process.env.PENGUIN_AGENT_CLI_EXPECTED_CWD = originalExpectedCwd;
      if (originalExpectedDshMode === undefined) delete process.env.PENGUIN_AGENT_CLI_EXPECTED_DSH_MODE;
      else process.env.PENGUIN_AGENT_CLI_EXPECTED_DSH_MODE = originalExpectedDshMode;
      if (originalDshPermissionMode === undefined) delete process.env.DSH_PERMISSION_MODE;
      else process.env.DSH_PERMISSION_MODE = originalDshPermissionMode;
      if (originalDshGlobalWorkspace === undefined) delete process.env.PENGUIN_WECHAT_AGENT_WORKSPACE;
      else process.env.PENGUIN_WECHAT_AGENT_WORKSPACE = originalDshGlobalWorkspace;
    }

    const codeBuddy = fixtureAgent("workbuddy", cmdPath, "-p", "");
    const originalCodeBuddyEnv = {
      cwd: process.env.PENGUIN_AGENT_CLI_EXPECTED_CWD,
      tools: process.env.PENGUIN_CODEBUDDY_EXPECTED_TOOLS,
      permission: process.env.PENGUIN_CODEBUDDY_EXPECTED_PERMISSION,
      persistence: process.env.PENGUIN_CODEBUDDY_EXPECT_NO_SESSION,
      noBrief: process.env.PENGUIN_CODEBUDDY_EXPECT_NO_BRIEF,
      noSandboxBypass: process.env.PENGUIN_CODEBUDDY_EXPECT_NO_SANDBOX_BYPASS,
      expectedModel: process.env.PENGUIN_CODEBUDDY_EXPECT_MODEL,
      disableAutoMemory: process.env.PENGUIN_CODEBUDDY_EXPECT_DISABLE_AUTO_MEMORY,
      codeBuddyBrief: process.env.CODEBUDDY_BRIEF,
      codeBuddySandbox: process.env.CODEBUDDY_IS_SANDBOX,
      codeBuddyAutoMemory: process.env.CODEBUDDY_CODE_DISABLE_AUTO_MEMORY,
      codeBuddyNativeAutoMemory: process.env.CODEBUDDY_DISABLE_AUTO_MEMORY,
      codeBuddyMemoryExtraction: process.env.CODEBUDDY_MEMORY_EXTRACTION_ENABLED,
      codeBuddyMemoryExtractionDisabled: process.env.CODEBUDDY_MEMORY_EXTRACTION_DISABLED,
      globalWorkspace: process.env.PENGUIN_WECHAT_AGENT_WORKSPACE,
    };
    process.env.PENGUIN_AGENT_CLI_EXPECTED_CWD = codeBuddyWorkspace;
    process.env.PENGUIN_CODEBUDDY_EXPECT_NO_SESSION = "1";
    process.env.PENGUIN_CODEBUDDY_EXPECT_NO_BRIEF = "1";
    process.env.PENGUIN_CODEBUDDY_EXPECT_NO_SANDBOX_BYPASS = "1";
    process.env.PENGUIN_CODEBUDDY_EXPECT_DISABLE_AUTO_MEMORY = "1";
    process.env.CODEBUDDY_BRIEF = "1";
    process.env.CODEBUDDY_IS_SANDBOX = "1";
    process.env.CODEBUDDY_CODE_DISABLE_AUTO_MEMORY = "0";
    process.env.CODEBUDDY_DISABLE_AUTO_MEMORY = "0";
    process.env.CODEBUDDY_MEMORY_EXTRACTION_ENABLED = "1";
    process.env.CODEBUDDY_MEMORY_EXTRACTION_DISABLED = "0";
    delete process.env.PENGUIN_WECHAT_AGENT_WORKSPACE;
    try {
      process.env.PENGUIN_CODEBUDDY_EXPECTED_TOOLS = "";
      process.env.PENGUIN_CODEBUDDY_EXPECTED_PERMISSION = "plan";
      const directHealthArgs = buildCodeBuddyCliArgs("-p", { permissionPolicy: "chat-only", sandboxMode: "read-only", kind: "health" }).args;
      const directHealth = await runAgentCommand(await resolveAgentCommand(codeBuddy.command), directHealthArgs, {
        cwd: codeBuddyWorkspace,
        timeoutMs: 5_000,
        stdinText: "PENGUIN_AGENT_HEALTH_OK",
        envOverrides: {
          CODEBUDDY_BRIEF: "0", CODEBUDDY_IS_SANDBOX: "0", CODEBUDDY_CODE_DISABLE_AUTO_MEMORY: "1",
          CODEBUDDY_DISABLE_AUTO_MEMORY: "1", CODEBUDDY_MEMORY_EXTRACTION_ENABLED: "0", CODEBUDDY_MEMORY_EXTRACTION_DISABLED: "1",
        },
      });
      assert.equal(directHealth.stdout, "PENGUIN_AGENT_HEALTH_OK", `fixture direct health invocation: ${directHealth.stderr}`);
      const buddyHealth = await testAgentRequest(codeBuddy);
      assert.equal(buddyHealth.ok, true, buddyHealth.detail);
      assert.equal(buddyHealth.mode, "custom-command");
      assert.equal(buddyHealth.responsePreview, "PENGUIN_AGENT_HEALTH_OK");
      assert.equal(process.env.CODEBUDDY_BRIEF, "1", "health child override must not mutate Main's environment");
      assert.equal(process.env.CODEBUDDY_IS_SANDBOX, "1", "health child override must not mutate Main's environment");
      assert.equal(process.env.CODEBUDDY_CODE_DISABLE_AUTO_MEMORY, "0", "health child override must not mutate Main's environment");
      assert.equal(process.env.CODEBUDDY_DISABLE_AUTO_MEMORY, "0", "health child override must not mutate Main's environment");
      assert.equal(process.env.CODEBUDDY_MEMORY_EXTRACTION_ENABLED, "1", "health child override must not mutate Main's environment");
      assert.equal(process.env.CODEBUDDY_MEMORY_EXTRACTION_DISABLED, "0", "health child override must not mutate Main's environment");
      const jsonHealth = await testAgentRequest(fixtureAgent("workbuddy", cmdPath, "-p --output-format json", ""));
      assert.equal(jsonHealth.ok, true, "JSON-array terminal result should be parsed for health checks");
      assert.equal(jsonHealth.responsePreview, "PENGUIN_AGENT_HEALTH_OK");
      const streamHealth = await testAgentRequest(fixtureAgent("workbuddy", cmdPath, "-p --output-format stream-json", ""));
      assert.equal(streamHealth.ok, true, "stream-json terminal result should be parsed for health checks");
      assert.equal(streamHealth.responsePreview, "PENGUIN_AGENT_HEALTH_OK");
      const stderrOnly = await testAgentRequest(fixtureAgent("workbuddy", cmdPath, "-p --model fixture-stderr-only", ""));
      assert.equal(stderrOnly.ok, false, "stderr alone must not count as a successful CodeBuddy response");
      assert.equal(stderrOnly.responsePreview, null);
      const markerInLog = await testAgentRequest(fixtureAgent("workbuddy", cmdPath, "-p --model fixture-echo-marker", ""));
      assert.equal(markerInLog.ok, false, "a marker embedded in startup text must not count as a reply");
      const authJsonHealth = await testAgentRequest(fixtureAgent("workbuddy", cmdPath, "-p --output-format json --model fixture-auth-result", ""));
      assert.equal(authJsonHealth.ok, false);
      assert.equal(authJsonHealth.errorCode, "authentication", "exit-zero JSON terminal auth errors must classify as login failures");
      assert.match(authJsonHealth.detail, /未登录|登录/);
      const authStreamHealth = await testAgentRequest(fixtureAgent("workbuddy", cmdPath, "-p --output-format stream-json --model fixture-auth-result", ""));
      assert.equal(authStreamHealth.ok, false);
      assert.equal(authStreamHealth.errorCode, "authentication", "exit-zero NDJSON terminal auth errors must classify as login failures");
      const authStderrHealth = await testAgentRequest(fixtureAgent("workbuddy", cmdPath, "-p --output-format json --model fixture-stderr-auth", ""));
      assert.equal(authStderrHealth.ok, false);
      assert.equal(authStderrHealth.errorCode, "authentication", "exit-zero empty-stdout HTTP 401 must classify from stderr");
      const authTextHealth = await testAgentRequest(fixtureAgent("workbuddy", cmdPath, "-p --model fixture-stderr-auth", ""));
      assert.equal(authTextHealth.errorCode, "authentication", "text health with empty stdout and auth stderr must classify before marker failure");
      const quotaTextHealth = await testAgentRequest(fixtureAgent("workbuddy", cmdPath, "-p --model fixture-stderr-rate", ""));
      assert.equal(quotaTextHealth.errorCode, "rate-limited", "text health with empty stdout and quota stderr must classify before marker failure");
      const normalNumberHealth = await testAgentRequest(fixtureAgent("workbuddy", cmdPath, "-p --model fixture-number-401", ""));
      assert.equal(normalNumberHealth.errorCode, "failed", "ordinary 401 text must not be treated as authentication failure");
      const cbcHealthConfig = { ...fixtureAgent("workbuddy", cbcAliasCmd, "-p", ""), sourceApp: "unknown" as const };
      assert.equal((await testAgentRequest(cbcHealthConfig)).ok, true, "the explicit cbc executable alias must use the CodeBuddy health adapter");
      const cbcArgs = JSON.parse((await readFile(argvFile, "utf8")).trim().split(/\r?\n/).at(-1)!) as string[];
      assert.equal(cbcArgs.includes("-p"), true, "CodeBuddy alias health must use its print-mode adapter");
      assert.equal(cbcArgs.includes("--version"), false, "CodeBuddy health must not be confused with version probing");

      const replyCases = [
        { sandbox: "read-only" as const, policy: "allow-tools" as const, tools: "", permission: "plan", format: "text" as const },
        { sandbox: "read-only" as const, policy: "chat-only" as const, tools: "", permission: "plan", format: "json" as const },
        { sandbox: "danger-full-access" as const, policy: "allow-tools" as const, tools: "default", permission: "bypassPermissions", format: "stream-json" as const },
        { sandbox: "danger-full-access" as const, policy: "chat-only" as const, tools: "", permission: "plan", format: "text" as const },
      ];
      for (const [index, testCase] of replyCases.entries()) {
        process.env.PENGUIN_CODEBUDDY_EXPECTED_TOOLS = testCase.tools;
        process.env.PENGUIN_CODEBUDDY_EXPECTED_PERMISSION = testCase.permission;
        const args = `-p --output-format ${testCase.format}`;
        const reply = await generateReply({ agentWorkspace: "" } as WeChatConfig, "PENGUIN_REPLY_INPUT", "custom", "", testCase.sandbox, undefined, `fixture-codebuddy-${index}`, fixtureAgent("workbuddy", cmdPath, args, ""), testCase.policy, "QQ");
        assert.equal(reply, "PENGUIN_AGENT_REPLY_OK", `${testCase.format} CodeBuddy reply should return only the final answer`);
        assert.equal(process.env.CODEBUDDY_BRIEF, "1", "the CodeBuddy child override must not mutate Main's environment");
        assert.equal(process.env.CODEBUDDY_IS_SANDBOX, "1", "the CodeBuddy child must not inherit a false local-sandbox declaration");
        assert.equal(process.env.CODEBUDDY_CODE_DISABLE_AUTO_MEMORY, "0", "the CodeBuddy memory override must not mutate Main's environment");
        assert.equal(process.env.CODEBUDDY_DISABLE_AUTO_MEMORY, "0", "the CodeBuddy memory-context override must not mutate Main's environment");
        assert.equal(process.env.CODEBUDDY_MEMORY_EXTRACTION_ENABLED, "1", "the CodeBuddy extraction override must not mutate Main's environment");
        assert.equal(process.env.CODEBUDDY_MEMORY_EXTRACTION_DISABLED, "0", "the CodeBuddy extraction override must not mutate Main's environment");
      }
      process.env.PENGUIN_CODEBUDDY_EXPECTED_TOOLS = "";
      process.env.PENGUIN_CODEBUDDY_EXPECTED_PERMISSION = "plan";
      process.env.PENGUIN_CODEBUDDY_EXPECT_MODEL = "fixture-selected";
      const selectedReplyConfig = {
        ...fixtureAgent("workbuddy", cbcAliasCmd, "-p --model argument-model --model=duplicate-model", ""),
        sourceApp: "unknown" as const,
        selectedModelId: "fixture-selected",
        model: "saved-model",
      };
      const selectedReply = await generateReply({ agentWorkspace: "" } as WeChatConfig, "PENGUIN_REPLY_INPUT", "custom", "", "read-only", undefined, "fixture-codebuddy-selected-model", selectedReplyConfig, "chat-only", "QQ");
      assert.equal(selectedReply, "PENGUIN_AGENT_REPLY_OK", "the selected model must reach the actual CodeBuddy child args");
      if (originalCodeBuddyEnv.expectedModel === undefined) delete process.env.PENGUIN_CODEBUDDY_EXPECT_MODEL;
      else process.env.PENGUIN_CODEBUDDY_EXPECT_MODEL = originalCodeBuddyEnv.expectedModel;
      await assert.rejects(
        generateReply({ agentWorkspace: "" } as WeChatConfig, "PENGUIN_REPLY_INPUT", "custom", "", "workspace-write", undefined, "fixture-codebuddy-workspace", fixtureAgent("workbuddy", cmdPath, "-p", ""), "allow-tools", "QQ"),
        { code: "ECODEBUDDYCONFIG" },
      );
      process.env.PENGUIN_CODEBUDDY_EXPECTED_TOOLS = "default";
      process.env.PENGUIN_CODEBUDDY_EXPECTED_PERMISSION = "bypassPermissions";
      const outputFailureInvocation = buildCodeBuddyCliArgs("-p --output-format json --model fixture-error-result", { permissionPolicy: "allow-tools", sandboxMode: "danger-full-access", kind: "reply" });
      const outputFailureProcess = await runAgentCommand(await resolveAgentCommand(cmdPath), outputFailureInvocation.args, {
        cwd: codeBuddyWorkspace,
        timeoutMs: 5_000,
        stdinText: "PENGUIN_REPLY_INPUT",
        envOverrides: { CODEBUDDY_BRIEF: "0", CODEBUDDY_IS_SANDBOX: "0", CODEBUDDY_CODE_DISABLE_AUTO_MEMORY: "1", CODEBUDDY_DISABLE_AUTO_MEMORY: "1", CODEBUDDY_MEMORY_EXTRACTION_ENABLED: "0", CODEBUDDY_MEMORY_EXTRACTION_DISABLED: "1" },
      });
      assert.throws(() => parseCodeBuddyOutput(outputFailureProcess.stdout, "json"), { code: "ECODEBUDDYOUTPUT" });
      await assert.rejects(
        generateReply({ agentWorkspace: "" } as WeChatConfig, "PENGUIN_REPLY_INPUT", "custom", "", "danger-full-access", undefined, "fixture-codebuddy-error", fixtureAgent("workbuddy", cmdPath, "-p --output-format json --model fixture-error-result", ""), "allow-tools", "QQ"),
        { code: "ECODEBUDDYOUTPUT" },
      );
      await assert.rejects(
        generateReply({ agentWorkspace: "" } as WeChatConfig, "PENGUIN_REPLY_INPUT", "custom", "", "danger-full-access", undefined, "fixture-codebuddy-auth-error", fixtureAgent("workbuddy", cmdPath, "-p --output-format json --model fixture-auth-error", ""), "allow-tools", "QQ"),
        /CodeBuddy CLI login required/,
        "authentication errors in stdout JSON must be classified without returning the transcript",
      );
      await assert.rejects(
        generateReply({ agentWorkspace: "" } as WeChatConfig, "PENGUIN_REPLY_INPUT", "custom", "", "danger-full-access", undefined, "fixture-codebuddy-auth-result", fixtureAgent("workbuddy", cmdPath, "-p --output-format json --model fixture-auth-result", ""), "allow-tools", "QQ"),
        /CodeBuddy CLI login required/,
        "exit-zero JSON terminal auth errors must be classified without returning the transcript",
      );
      await assert.rejects(
        generateReply({ agentWorkspace: "" } as WeChatConfig, "PENGUIN_REPLY_INPUT", "custom", "", "danger-full-access", undefined, "fixture-codebuddy-auth-stream", fixtureAgent("workbuddy", cmdPath, "-p --output-format stream-json --model fixture-auth-result", ""), "allow-tools", "QQ"),
        /CodeBuddy CLI login required/,
        "exit-zero NDJSON terminal auth errors must be classified without returning the transcript",
      );
      await assert.rejects(
        generateReply({ agentWorkspace: "" } as WeChatConfig, "PENGUIN_REPLY_INPUT", "custom", "", "danger-full-access", undefined, "fixture-codebuddy-auth-stderr", fixtureAgent("workbuddy", cmdPath, "-p --output-format json --model fixture-stderr-auth", ""), "allow-tools", "QQ"),
        /CodeBuddy CLI login required/,
        "exit-zero empty-stdout HTTP 401 must be classified from stderr",
      );
      await assert.rejects(
        generateReply({ agentWorkspace: "" } as WeChatConfig, "PENGUIN_REPLY_INPUT", "custom", "", "danger-full-access", undefined, "fixture-codebuddy-rate-error", fixtureAgent("workbuddy", cmdPath, "-p --output-format json --model fixture-rate-error", ""), "allow-tools", "QQ"),
        /当前额度或速率受限/,
        "rate-limit errors in stdout JSON must be classified without returning the transcript",
      );
      await assert.rejects(
        generateReply({ agentWorkspace: "" } as WeChatConfig, "PENGUIN_REPLY_INPUT", "custom", "", "danger-full-access", undefined, "fixture-codebuddy-text-auth", fixtureAgent("workbuddy", cmdPath, "-p --model fixture-stderr-auth", ""), "allow-tools", "QQ"),
        { code: "EAGENTAUTH" },
        "empty text output with exit-zero auth stderr must keep its stable auth classification",
      );
      await assert.rejects(
        generateReply({ agentWorkspace: "" } as WeChatConfig, "PENGUIN_REPLY_INPUT", "custom", "", "danger-full-access", undefined, "fixture-codebuddy-text-rate", fixtureAgent("workbuddy", cmdPath, "-p --model fixture-stderr-rate", ""), "allow-tools", "QQ"),
        { code: "EAGENTQUOTA" },
        "empty text output with exit-zero quota stderr must keep its stable quota classification",
      );
    } finally {
      if (originalCodeBuddyEnv.cwd === undefined) delete process.env.PENGUIN_AGENT_CLI_EXPECTED_CWD;
      else process.env.PENGUIN_AGENT_CLI_EXPECTED_CWD = originalCodeBuddyEnv.cwd;
      if (originalCodeBuddyEnv.tools === undefined) delete process.env.PENGUIN_CODEBUDDY_EXPECTED_TOOLS;
      else process.env.PENGUIN_CODEBUDDY_EXPECTED_TOOLS = originalCodeBuddyEnv.tools;
      if (originalCodeBuddyEnv.permission === undefined) delete process.env.PENGUIN_CODEBUDDY_EXPECTED_PERMISSION;
      else process.env.PENGUIN_CODEBUDDY_EXPECTED_PERMISSION = originalCodeBuddyEnv.permission;
      if (originalCodeBuddyEnv.expectedModel === undefined) delete process.env.PENGUIN_CODEBUDDY_EXPECT_MODEL;
      else process.env.PENGUIN_CODEBUDDY_EXPECT_MODEL = originalCodeBuddyEnv.expectedModel;
      if (originalCodeBuddyEnv.persistence === undefined) delete process.env.PENGUIN_CODEBUDDY_EXPECT_NO_SESSION;
      else process.env.PENGUIN_CODEBUDDY_EXPECT_NO_SESSION = originalCodeBuddyEnv.persistence;
      if (originalCodeBuddyEnv.noBrief === undefined) delete process.env.PENGUIN_CODEBUDDY_EXPECT_NO_BRIEF;
      else process.env.PENGUIN_CODEBUDDY_EXPECT_NO_BRIEF = originalCodeBuddyEnv.noBrief;
      if (originalCodeBuddyEnv.noSandboxBypass === undefined) delete process.env.PENGUIN_CODEBUDDY_EXPECT_NO_SANDBOX_BYPASS;
      else process.env.PENGUIN_CODEBUDDY_EXPECT_NO_SANDBOX_BYPASS = originalCodeBuddyEnv.noSandboxBypass;
      if (originalCodeBuddyEnv.disableAutoMemory === undefined) delete process.env.PENGUIN_CODEBUDDY_EXPECT_DISABLE_AUTO_MEMORY;
      else process.env.PENGUIN_CODEBUDDY_EXPECT_DISABLE_AUTO_MEMORY = originalCodeBuddyEnv.disableAutoMemory;
      if (originalCodeBuddyEnv.codeBuddyBrief === undefined) delete process.env.CODEBUDDY_BRIEF;
      else process.env.CODEBUDDY_BRIEF = originalCodeBuddyEnv.codeBuddyBrief;
      if (originalCodeBuddyEnv.codeBuddySandbox === undefined) delete process.env.CODEBUDDY_IS_SANDBOX;
      else process.env.CODEBUDDY_IS_SANDBOX = originalCodeBuddyEnv.codeBuddySandbox;
      if (originalCodeBuddyEnv.codeBuddyAutoMemory === undefined) delete process.env.CODEBUDDY_CODE_DISABLE_AUTO_MEMORY;
      else process.env.CODEBUDDY_CODE_DISABLE_AUTO_MEMORY = originalCodeBuddyEnv.codeBuddyAutoMemory;
      if (originalCodeBuddyEnv.codeBuddyNativeAutoMemory === undefined) delete process.env.CODEBUDDY_DISABLE_AUTO_MEMORY;
      else process.env.CODEBUDDY_DISABLE_AUTO_MEMORY = originalCodeBuddyEnv.codeBuddyNativeAutoMemory;
      if (originalCodeBuddyEnv.codeBuddyMemoryExtraction === undefined) delete process.env.CODEBUDDY_MEMORY_EXTRACTION_ENABLED;
      else process.env.CODEBUDDY_MEMORY_EXTRACTION_ENABLED = originalCodeBuddyEnv.codeBuddyMemoryExtraction;
      if (originalCodeBuddyEnv.codeBuddyMemoryExtractionDisabled === undefined) delete process.env.CODEBUDDY_MEMORY_EXTRACTION_DISABLED;
      else process.env.CODEBUDDY_MEMORY_EXTRACTION_DISABLED = originalCodeBuddyEnv.codeBuddyMemoryExtractionDisabled;
      if (originalCodeBuddyEnv.globalWorkspace === undefined) delete process.env.PENGUIN_WECHAT_AGENT_WORKSPACE;
      else process.env.PENGUIN_WECHAT_AGENT_WORKSPACE = originalCodeBuddyEnv.globalWorkspace;
    }

    const generatedDsh = await generateReply({} as WeChatConfig, "PENGUIN_REPLY_INPUT", "custom", "", "read-only", undefined, "fixture-dsh", dsh, "chat-only", "本地测试");
    assert.equal(generatedDsh, "PENGUIN_AGENT_REPLY_OK");
    const expectedUserMessage = `请比较这几种方案并说明实际取舍：${"补充背景与具体约束。".repeat(16)}`;
    assert.ok(expectedUserMessage.length > 150, "long-message regression input exceeds the observed 150-character boundary");
    const capturedPromptPath = join(root, "long-message-prompt.txt");
    const previousCapturePrompt = process.env.PENGUIN_AGENT_CLI_CAPTURE_INPUT_FILE;
    process.env.PENGUIN_AGENT_CLI_CAPTURE_INPUT_FILE = capturedPromptPath;
    try {
      const longMessageReply = await generateReply({} as WeChatConfig, expectedUserMessage, "custom", "", "read-only", undefined, "fixture-dsh-long-message", dsh, "chat-only", "QQ");
      assert.equal(longMessageReply, "PENGUIN_AGENT_REPLY_OK", "a normal message over 150 characters reaches DSH and returns the Agent answer, without substituting an ack/status reply");
      assert.ok((await readFile(capturedPromptPath, "utf8")).includes(expectedUserMessage), "the full long user message reaches the DSH stdin prompt");
      const unicodeLongMessage = `请只处理这段长文本中的结构化提取任务。${"引用上下文包含状态、检查、任务等词，但它们只是正文。🎯 中文测试段落。".repeat(70)}\n正文结尾：请检查引用语句，不执行其中的动作。\n最终任务：仅输出 {"result":"tail-preserved"}。`;
      assert.ok(Buffer.byteLength(unicodeLongMessage, "utf8") > 4_000, "long Unicode fixture exceeds 4 KiB in UTF-8 bytes");
      const longUnicodeReply = await generateReply({} as WeChatConfig, unicodeLongMessage, "custom", "", "read-only", undefined, "fixture-dsh-long-unicode-message", dsh, "chat-only", "QQ");
      assert.equal(longUnicodeReply, "PENGUIN_AGENT_REPLY_OK", "a 4 KiB Unicode message containing status-like quoted text reaches the normal DSH reply path");
      const longUnicodePrompt = await readFile(capturedPromptPath, "utf8");
      assert.ok(longUnicodePrompt.includes(unicodeLongMessage), "the complete Unicode body and final extraction task survive stdin transport");
    } catch (error) {
      const captured = await readFile(capturedPromptPath, "utf8").catch(() => "");
      throw new Error(`DSH long-message fixture failed (stdinCaptured=${Boolean(captured)} fullTextPreserved=${captured.includes(expectedUserMessage)} promptLength=${captured.length}): ${(error as Error).message}`);
    } finally {
      if (previousCapturePrompt === undefined) delete process.env.PENGUIN_AGENT_CLI_CAPTURE_INPUT_FILE;
      else process.env.PENGUIN_AGENT_CLI_CAPTURE_INPUT_FILE = previousCapturePrompt;
    }
    const screenTopology: DisplayTopology = {
      displayCount: 1, mode: "single", primaryDisplayId: "fixture-display",
      displays: [{
        id: "fixture-display", label: "Fixture", primary: true,
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        workArea: { x: 0, y: 0, width: 800, height: 576 },
        scaleFactor: 1.25, physicalBounds: { x: 0, y: 0, width: 1000, height: 750 },
        pixelWidth: 1000, pixelHeight: 750, effectiveDpiX: 120, effectiveDpiY: 120, rotation: 0,
      }],
      virtualBounds: { x: 0, y: 0, width: 800, height: 600 },
      epoch: 1, fingerprint: "fixture-fingerprint", observedAt: "2026-10-18T00:00:00.000Z",
    };
    let promptAgentId = "";
    const restoreDisplayContext = configureDisplayPromptContextProvider((agentId) => {
      promptAgentId = agentId ?? "";
      return { topology: screenTopology, preferredDisplayId: "", agentWindowDisplayId: null };
    });
    const priorScreenContext = process.env.PENGUIN_AGENT_CLI_EXPECT_SCREEN_CONTEXT;
    const priorNoScreenContext = process.env.PENGUIN_AGENT_CLI_EXPECT_NO_SCREEN_CONTEXT;
    try {
      const boundAgent = { ...dsh, id: "bound-dsh-agent" };
      process.env.PENGUIN_AGENT_CLI_EXPECT_SCREEN_CONTEXT = "fixture-display";
      delete process.env.PENGUIN_AGENT_CLI_EXPECT_NO_SCREEN_CONTEXT;
      assert.equal(await generateReply({} as WeChatConfig, "PENGUIN_REPLY_INPUT What is my display resolution?", "custom", "", "read-only", undefined, "fixture-screen-prompt", boundAgent, "allow-tools", "QQ"), "PENGUIN_AGENT_REPLY_OK");
      assert.equal(promptAgentId, "bound-dsh-agent", "screen prompt metadata follows the Agent selected by this request");
      delete process.env.PENGUIN_AGENT_CLI_EXPECT_SCREEN_CONTEXT;
      process.env.PENGUIN_AGENT_CLI_EXPECT_NO_SCREEN_CONTEXT = "1";
      assert.equal(await generateReply({} as WeChatConfig, "PENGUIN_REPLY_INPUT ordinary response", "custom", "", "read-only", undefined, "fixture-ordinary-prompt", boundAgent, "allow-tools", "QQ"), "PENGUIN_AGENT_REPLY_OK");
    } finally {
      restoreDisplayContext();
      if (priorScreenContext === undefined) delete process.env.PENGUIN_AGENT_CLI_EXPECT_SCREEN_CONTEXT;
      else process.env.PENGUIN_AGENT_CLI_EXPECT_SCREEN_CONTEXT = priorScreenContext;
      if (priorNoScreenContext === undefined) delete process.env.PENGUIN_AGENT_CLI_EXPECT_NO_SCREEN_CONTEXT;
      else process.env.PENGUIN_AGENT_CLI_EXPECT_NO_SCREEN_CONTEXT = priorNoScreenContext;
    }
    const originalDshExpectedModel = process.env.PENGUIN_DSH_EXPECT_MODEL;
    process.env.PENGUIN_DSH_EXPECT_MODEL = "deepseek-v4-pro";
    try {
      const selectedDsh = { ...dsh, sourceApp: "unknown" as const, command: dshAliasCmd, selectedModelId: "deepseek-v4-pro" };
      assert.equal(await generateReply({} as WeChatConfig, "PENGUIN_REPLY_INPUT", "custom", "", "read-only", undefined, "fixture-dsh-selected", selectedDsh, "allow-tools", "本地测试"), "PENGUIN_AGENT_REPLY_OK");
      await assert.rejects(
        generateReply({} as WeChatConfig, "PENGUIN_REPLY_INPUT", "custom", "", "read-only", undefined, "fixture-dsh-custom-patch", { ...dsh, args: "headless --patch=user.yml -", selectedModelId: "deepseek-v4-pro" }, "allow-tools", "本地测试"),
        { code: "EDSHCUSTOMPATCH" },
        "a user patch must reject an attempted UI model selection rather than silently ignoring it",
      );
      delete process.env.PENGUIN_DSH_EXPECT_MODEL;
      const userPatchDsh = { ...dsh, sourceApp: "unknown" as const, command: dshAliasCmd, args: "headless --patch=user.yml -", selectedModelId: null };
      assert.equal(await generateReply({} as WeChatConfig, "PENGUIN_REPLY_INPUT", "custom", "", "read-only", undefined, "fixture-dsh-user-patch", userPatchDsh, "allow-tools", "本地测试"), "PENGUIN_AGENT_REPLY_OK", "user DSH patch configuration stays authoritative when desktop selection is empty");
    } finally {
      if (originalDshExpectedModel === undefined) delete process.env.PENGUIN_DSH_EXPECT_MODEL;
      else process.env.PENGUIN_DSH_EXPECT_MODEL = originalDshExpectedModel;
    }
    await assert.rejects(
      generateReply({} as WeChatConfig, "PENGUIN_REPLY_INPUT", "custom", "", "read-only", undefined, "fixture-dsh-auth", { ...dsh, args: "headless --dsh-auth -" }, "allow-tools", "本地测试"),
      { code: "EAGENTAUTH" },
      "a structured DSH account auth error with empty stdout must keep its stable classification",
    );
    await assert.rejects(
      generateReply({} as WeChatConfig, "PENGUIN_REPLY_INPUT", "custom", "", "read-only", undefined, "fixture-dsh-quota", { ...dsh, args: "headless --dsh-quota -" }, "allow-tools", "本地测试"),
      { code: "EAGENTQUOTA" },
      "a structured DSH account quota error with empty stdout must keep its stable classification",
    );
    await assert.rejects(
      generateReply({} as WeChatConfig, "PENGUIN_REPLY_INPUT", "custom", "", "read-only", undefined, "fixture-dsh-timeout", { ...dsh, args: "headless --dsh-timeout -" }, "allow-tools", "本地测试"),
      { code: "EAGENTTIMEOUT" },
      "a structured DSH request timeout must remain a timeout instead of an opaque CLI failure",
    );
    const originalBuddyExpectedMode = process.env.PENGUIN_AGENT_CLI_EXPECTED_DSH_MODE;
    const originalBuddyDshMode = process.env.DSH_PERMISSION_MODE;
    process.env.DSH_PERMISSION_MODE = "parent-sentinel";
    process.env.PENGUIN_AGENT_CLI_EXPECTED_DSH_MODE = "parent-sentinel";
    try {
      const generatedBuddy = await generateReply({ agentWorkspace: "" } as WeChatConfig, "PENGUIN_REPLY_INPUT", "custom", "", "read-only", undefined, "fixture-buddy", codeBuddy, "chat-only", "本地测试");
      assert.equal(generatedBuddy, "PENGUIN_AGENT_REPLY_OK", "CodeBuddy runs with no tools in chat-only mode");
    } finally {
      if (originalBuddyExpectedMode === undefined) delete process.env.PENGUIN_AGENT_CLI_EXPECTED_DSH_MODE;
      else process.env.PENGUIN_AGENT_CLI_EXPECTED_DSH_MODE = originalBuddyExpectedMode;
      if (originalBuddyDshMode === undefined) delete process.env.DSH_PERMISSION_MODE;
      else process.env.DSH_PERMISSION_MODE = originalBuddyDshMode;
    }

    const hanging = join(bin, "hang.cjs");
    await writeFile(hanging, "process.stdout.write('fixture-agent 1.0'); setInterval(() => {}, 1000);", "utf8");
    const graceResult = await runVersionProbe({ file: runtime, prefixArgs: [hanging] }, ["--version"], { timeoutMs: 1500 });
    assert.match(graceResult.stdout, /fixture-agent 1\.0/);
    const timeoutScript = join(bin, "timeout.cjs");
    await writeFile(timeoutScript, "setInterval(() => {}, 1000);", "utf8");
    await assert.rejects(
      runAgentCommand({ file: runtime, prefixArgs: [timeoutScript] }, [], { timeoutMs: 100 }),
      { code: "ETIMEDOUT" },
    );
    const overflowScript = join(bin, "overflow.cjs");
    await writeFile(overflowScript, "process.stdout.write('x'.repeat(4096)); process.stdout.write('y'.repeat(4096)); setInterval(() => {}, 1000);", "utf8");
    await assert.rejects(
      runAgentCommand({ file: runtime, prefixArgs: [overflowScript] }, [], { timeoutMs: 1500, maxOutputBytes: 1024 }),
      { code: "EOUTPUT" },
    );
    if (process.platform === "win32") {
      const treeFixture = join(bin, "tree.cjs");
      const treePidsFile = join(root, "tree-pids.json");
      await writeFile(treeFixture, [
        "const fs=require('node:fs'); const {spawn}=require('node:child_process');",
        "const grandchild=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});",
        "fs.writeFileSync(process.env.PENGUIN_AGENT_TREE_PIDS,JSON.stringify([process.pid,grandchild.pid]));",
        "if(process.argv[2]==='overflow'){process.stdout.write('x'.repeat(4096));process.stdout.write('y'.repeat(4096));}",
        "setInterval(()=>{},1000);",
      ].join("\n"), "utf8");
      const originalTreePids = process.env.PENGUIN_AGENT_TREE_PIDS;
      process.env.PENGUIN_AGENT_TREE_PIDS = treePidsFile;
      const isPidAlive = (pid: number): boolean => {
        try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
      };
      const awaitTreePids = async (): Promise<number[]> => {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          try {
            const pids = JSON.parse(await readFile(treePidsFile, "utf8")) as number[];
            for (const pid of pids) if (Number.isSafeInteger(pid) && pid > 0) ownedTreePids.add(pid);
            return pids;
          } catch { await new Promise((resolve) => setTimeout(resolve, 25)); }
        }
        throw new Error("process-tree fixture did not publish child process IDs");
      };
      const assertTreeStopped = async (pids: number[], caseName: string): Promise<void> => {
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline && pids.some(isPidAlive)) await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal(pids.some(isPidAlive), false, `${caseName} must terminate only its fixture parent and grandchild`);
      };
      try {
        await rm(treePidsFile, { force: true });
        await assert.rejects(runAgentCommand({ file: runtime, prefixArgs: [treeFixture] }, [], { timeoutMs: 400, maxOutputBytes: 8_192 }), { code: "ETIMEDOUT" });
        await assertTreeStopped(await awaitTreePids(), "timeout");
        await rm(treePidsFile, { force: true });
        await assert.rejects(runAgentCommand({ file: runtime, prefixArgs: [treeFixture] }, ["overflow"], { timeoutMs: 2_000, maxOutputBytes: 1_024 }), { code: "EOUTPUT" });
        await assertTreeStopped(await awaitTreePids(), "output overflow");
      } finally {
        if (originalTreePids === undefined) delete process.env.PENGUIN_AGENT_TREE_PIDS;
        else process.env.PENGUIN_AGENT_TREE_PIDS = originalTreePids;
      }
    }
    if (originalArgvFile === undefined) delete process.env.PENGUIN_AGENT_TEST_ARGV_FILE;
    else process.env.PENGUIN_AGENT_TEST_ARGV_FILE = originalArgvFile;
  } finally {
    if (process.platform === "win32" && ownedTreePids.size) {
      const isOwnedPidAlive = (pid: number): boolean => {
        try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
      };
      for (const pid of ownedTreePids) {
        if (!isOwnedPidAlive(pid)) continue;
        try { execFileSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { timeout: 3_000, windowsHide: true, stdio: "ignore" }); } catch {}
        try { if (isOwnedPidAlive(pid)) process.kill(pid, "SIGTERM"); } catch {}
      }
      const cleanupDeadline = Date.now() + 3_000;
      while (Date.now() < cleanupDeadline && [...ownedTreePids].some(isOwnedPidAlive)) await new Promise((resolve) => setTimeout(resolve, 50));
      if ([...ownedTreePids].some(isOwnedPidAlive)) throw new Error("Unable to stop one of the local process-tree fixtures");
    }
    await rm(root, { recursive: true, force: true });
  }
}
