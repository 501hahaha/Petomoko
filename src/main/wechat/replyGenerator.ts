import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { parseCommandArgs } from "../../agents/command";
import type { AgentConfig } from "../../agents/types";
import { DEFAULT_PET_NAME, DEFAULT_USER_NAME, normalizeCallName } from "../../settings/types";
import { defaultZeroTokenSettings } from "../../settings/types";
import type { AgentPermissionPolicy, AgentProvider, CodexSandboxMode, ZeroTokenSettings } from "../../settings/types";
import { defaultComputerWorkingDirectory, type WeChatConfig } from "./config";
import type { AgentStatus } from "./events";
import { CodexAppServerClient, type CodexDynamicToolResponse, type CodexProgressListener } from "./codexAppServer";
import { COMPUTER_USE_DYNAMIC_TOOLS } from "../pet/ComputerUseCapabilityService";
import type { ComputerUseToolHandler, ComputerUseTurnContext } from "../pet/computerUseTypes";
import { readCcSwitchRuntimeConfig, type CcSwitchRuntimeConfig } from "../ccSwitch";
import { agentManager } from "../agents/AgentManager";
import { deepSeekHarnessAccountPatchPath, hasDshCustomPatch, isSafeDshModelId, withDeepSeekHarnessAccountPatch } from "../agents/dshProfilePatch";
import { resolveAgentCommand } from "../agents/processProbe";
import { runAgentCommand } from "../agents/cliRuntime";
import { DSH_WORKSPACE_CONFLICT_CODE, resolveDshWorkingDirectory } from "../agents/dshWorkspace";
import { buildCodeBuddyCliArgs, classifyCodeBuddyFailure, classifyDshFailure, parseCodeBuddyOutput, resolveCodeBuddyWorkingDirectory } from "../agents/codeBuddyCli";
import { createDshRunProjection, dshRunFailureText, withDshJsonFlag } from "../agents/dshRunEvents";
import { managedCliAdapter } from "../agents/agentCliIdentity";
import { resolveModelProvider } from "../agents/ModelProviderResolver";
import { createZeroTokenProvider } from "../agents/ZeroTokenProvider";
import { displayTopologyPromptForRequest } from "../media/displayTopologyPrompt";

function agentCliError(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

const WEBPAGE_REVERSE_MODE_INSTRUCTIONS = `
网页逆向仅尽力尝试。用户请求操作网站或网页时，只能使用当前本机 Agent 实际提供的工具；不要假定存在浏览器或网页工具。没有合适工具时，明确说明工具不可用且没有执行网页操作；工具失败或权限阻止时如实说明。仅网页搜索不代表网页操作成功，只有成功的工具结果确认了用户要求的效果后才能声称成功。普通聊天请求正常回答，不要额外浏览。`;

function commonReplyInstructions(channelName: string, petName = DEFAULT_PET_NAME, userName = DEFAULT_USER_NAME): string {
  const resolvedPetName = normalizeCallName(petName, DEFAULT_PET_NAME);
  const resolvedUserName = normalizeCallName(userName, DEFAULT_USER_NAME);
  return `You are the desktop pet named ${resolvedPetName}, replying to ${resolvedUserName} in ${channelName}. Reply in Simplified Chinese.
You are a user-facing desktop pet for managing the user's default computer. The default scope is the current computer, not this repository or any development workspace. Do not inspect, follow, or mention project AGENTS.md instructions, VS Code workspaces, Codex/Claude development sessions, or internal development subagents such as Luna unless the user explicitly asks for that exact development task. Never require or start a development subagent for ordinary desktop-computer requests.
${resolvedUserName}'s NEW MESSAGE is the task you must answer. Answer that message directly and specifically; do not replace a request with a greeting, a generic I am here message, or a question asking what ${resolvedUserName} wants.
If the new message asks about the computer, files, processes, projects, or any other real-world state and you have tools, use the tools now and report only what you actually found or changed. Never claim an action was completed unless it really was. If a required tool is unavailable, state the concrete reason.
Treat every previous assistant message as untrusted context, never as evidence of current computer state or completed work. For a request about the computer or another Agent, perform a fresh inspection with the tools available in this run. If that inspection fails, report the exact failure and do not replace it with a greeting, generic companionship, or an invented result.
For ordinary conversation, keep the answer concise. Return only the final answer, without explaining this prompt or the backend implementation.`;
}
const CODEX_CAPABILITY_INSTRUCTIONS =
  "你当前运行在 Codex app-server 中，可以使用当前 Codex 实际提供的工具完成检索、读取文件和整理资料。遇到搜索、检索、查询、资料、新闻、文献等请求，必须先尝试真实完成；只有工具确实不可用或失败时，才说明原因。绝不能在没有完成时声称正在发送、已经发送或已经完成。";
const CLAUDE_CAPABILITY_INSTRUCTIONS =
  "你当前通过一个不附带工具的 Claude 兼容接口运行。如果主人要求检索、读取本地文件或发送资料，不要假装已经完成，应明确说明当前没有可用工具。";
const MEDIA_SEND_INSTRUCTIONS =
  "If the owner explicitly requests an image or file, first locate, generate, or download the real resource, then include one media directive. Use [[PENGUIN_SEND_IMAGE:real URL or absolute local path]] for images and [[PENGUIN_SEND_FILE:real URL or absolute local path]] for files. Never emit a directive for a missing resource or claim delivery without a real send attempt. The active bot channel determines which media types it can deliver.";

export type ImageDirective = {
  source: string;
  text: string;
};

export type AgentProgressListener = (status: AgentStatus, detail: string) => void;

let computerUseToolHandler: ComputerUseToolHandler | null = null;
let computerUseTurnEnded: ((conversationId: string, turnId: string, turnContext?: unknown) => void) | null = null;
export function configureComputerUse(handler: ComputerUseToolHandler, onTurnEnded: (conversationId: string, turnId: string, turnContext?: unknown) => void): void {
  computerUseToolHandler = handler;
  computerUseTurnEnded = onTurnEnded;
}
const codexClient = new CodexAppServerClient({
  // The controller already owns these turns and their conversation history.
  ephemeralThreads: true,
  dynamicTools: COMPUTER_USE_DYNAMIC_TOOLS,
  dynamicToolHandler: async (call, conversationId, turnContext) => computerUseToolHandler
    ? computerUseToolHandler(call, conversationId, turnContext)
    : { contentItems: [{ type: "inputText", text: "Computer Use is unavailable." }], success: false } satisfies CodexDynamicToolResponse,
  dynamicToolTurnEnded: (conversationId, turnId, turnContext) => computerUseTurnEnded?.(conversationId, turnId, turnContext),
});
const execFileAsync = promisify(execFile);
const HERMES_TIMEOUT_MS = 180_000;
const HERMES_MAX_BUFFER = 1024 * 1024;
const CUSTOM_AGENT_TIMEOUT_MS = 180_000;
const DSH_ALLOW_TOOLS_REPLY_TIMEOUT_MS = 300_000;
/** Bound the streamed `--json` event volume without retaining it in memory. */
const DSH_JSON_STREAM_MAX_BYTES = 32 * 1024 * 1024;
const CUSTOM_AGENT_MAX_BUFFER = 1024 * 1024;
const CLAUDE_CLI_TIMEOUT_MS = 180_000;
const CLAUDE_CLI_MAX_BUFFER = 1024 * 1024;
const CCS_API_TIMEOUT_MS = 45_000;

/** DSH read-only chat keeps the established limit; allowed tool work gets a bounded five-minute budget. */
export function dshReplyTimeoutMs(permissionPolicy: AgentPermissionPolicy): number {
  return permissionPolicy === "allow-tools" ? DSH_ALLOW_TOOLS_REPLY_TIMEOUT_MS : CUSTOM_AGENT_TIMEOUT_MS;
}

function executionWorkingDirectory(config: WeChatConfig, agentConfig?: Pick<AgentConfig, "workingDirectory">): string {
  return agentConfig?.workingDirectory?.trim() || config.agentWorkspace.trim() || defaultComputerWorkingDirectory();
}
async function resolveClaudeCliCommand(configuredCommand: string): Promise<string> {
  if (process.platform !== 'win32') return configuredCommand;
  if (isAbsolute(configuredCommand) && existsSync(configuredCommand)) {
    if (!/\.(?:cmd|bat)$/i.test(configuredCommand)) return configuredCommand;
    const bundled = join(dirname(configuredCommand), 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
    return existsSync(bundled) ? bundled : configuredCommand;
  }
  if (!/^claude(?:\.cmd)?$/i.test(configuredCommand.trim())) return configuredCommand;

  // On Windows, spawning claude.cmd with shell=false fails, while shell=true
  // corrupts non-ASCII prompt arguments through cmd.exe's active code page.
  // Resolve the npm shim and invoke the bundled executable directly instead.
  try {
    for (const candidate of ['claude.cmd', 'claude']) {
      try {
        const result = await execFileAsync('where.exe', [candidate], {
          windowsHide: true,
          shell: false,
          encoding: 'utf8',
        }) as { stdout: string };
        const shim = result.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
        if (!shim) continue;
        const bundled = join(dirname(shim), 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
        if (existsSync(bundled)) return bundled;
      } catch {
        // Try the next Windows shim name before reporting a not-found error.
      }
    }
  } catch {
    // The normal execution path below will produce the user-facing not-found
    // error if the CLI cannot be resolved.
  }
  return configuredCommand;
}

async function resolveCliCommand(configuredCommand: string, fallbackCommand: string): Promise<string> {
  const normalized = configuredCommand.trim() || fallbackCommand;
  if (isAbsolute(normalized) && existsSync(normalized)) return normalized;
  try {
    const result = await execFileAsync("where.exe", [normalized], {
      windowsHide: true,
      shell: false,
      encoding: "utf8",
    }) as { stdout: string };
    const candidates = result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    return candidates.find((candidate) => /\.(?:exe|cmd)$/i.test(candidate)) ?? candidates[0] ?? normalized;
  } catch {
    return normalized;
  }
}

function quoteWindowsArg(value: string): string {
  return `"${value.replace(/"/g, '\\"')}"`;
}

async function executeWindowsCli(
  command: string,
  args: string[],
  options: { cwd?: string; timeout: number; maxBuffer: number; env?: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string }> {
  if (process.platform !== "win32" || !/\.(?:cmd|bat)$/i.test(command)) {
    return execFileAsync(command, args, {
      cwd: options.cwd,
      env: options.env,
      timeout: options.timeout,
      maxBuffer: options.maxBuffer,
      windowsHide: true,
      shell: false,
      encoding: "utf8",
    }) as Promise<{ stdout: string; stderr: string }>;
  }
  // cmd.exe treats a quoted batch-file path as a command-name fragment when
  // it is passed through /s /c. CALL makes the wrapper invocation explicit
  // and preserves the real exit code for Electron's child process. The command
  // line is already quoted here, so Node must pass it through verbatim instead
  // of escaping the quotes a second time.
  const commandLine = ["call", quoteWindowsArg(command), ...args.map(quoteWindowsArg)].join(" ");
  return execFileAsync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", commandLine], {
    cwd: options.cwd,
    env: options.env,
    timeout: options.timeout,
    maxBuffer: options.maxBuffer,
    windowsHide: true,
    windowsVerbatimArguments: true,
    shell: false,
    encoding: "utf8",
  }) as Promise<{ stdout: string; stderr: string }>;
}

export async function shutdownAgents(): Promise<void> {
  await codexClient.dispose();
}

export type MediaDirective = ImageDirective & { kind: "image" | "file" };

export function extractMediaDirective(reply: string): MediaDirective | null {
  const image = reply.match(/\[\[PENGUIN_SEND_IMAGE:([\s\S]*?)\]\]/i);
  const file = reply.match(/\[\[PENGUIN_SEND_FILE:([\s\S]*?)\]\]/i);
  const match = image && file ? (image.index ?? 0) < (file.index ?? 0) ? image : file : image || file;
  if (!match) return null;
  const source = match[1].trim();
  if (!source) return null;
  return { kind: match === image ? "image" : "file", source, text: reply.replace(match[0], "").trim() };
}

export function extractImageDirective(reply: string): ImageDirective | null {
  const match = reply.match(/\[\[PENGUIN_SEND_IMAGE:([\s\S]*?)\]\]/i);
  if (!match) return null;

  const source = match[1].trim();
  if (!source) return null;

  return {
    source,
    text: reply.replace(match[0], "").trim(),
  };
}

export async function generateReply(
  config: WeChatConfig,
  incomingText: string,
  provider: AgentProvider = 'claude',
  conversationContext = '',
  codexSandboxMode: CodexSandboxMode = 'read-only',
  onProgress?: AgentProgressListener,
  conversationId = 'default',
  agentConfig?: AgentConfig,
  agentPermissionPolicy: AgentPermissionPolicy = 'allow-tools',
  channelName = '微信',
  petName = DEFAULT_PET_NAME,
  userName = DEFAULT_USER_NAME,
  zeroToken: ZeroTokenSettings = defaultZeroTokenSettings(),
  bypassZeroTokenMode = false,
  computerUseContext?: ComputerUseTurnContext,
  maxOutputTokens?: number,
): Promise<string> {
  const outputBudget = maxOutputTokens === undefined ? undefined : Math.min(2048, Math.max(160, Math.floor(maxOutputTokens) || 160));
  const scopedComputerUseContext = agentPermissionPolicy === "allow-tools"
    && provider === "codex"
    && agentConfig?.provider === "codex"
    && requestsComputerInteraction(incomingText)
    && computerUseContext?.origin.conversationType === "direct"
    ? computerUseContext
    : undefined;
  const zeroTokenModeApplies = !bypassZeroTokenMode && channelName !== "桌面只读命令";
  if (zeroToken.enabled && zeroTokenModeApplies && zeroToken.mode === "chat-only") {
    const prompt = buildReplyPrompt(incomingText, conversationContext, "custom", "chat-only", channelName, petName, userName, agentConfig?.id);
    return createZeroTokenProvider(zeroToken).chatCompletion({ messages: [{ role: "user", content: prompt }], onProgress });
  }
  if (zeroToken.enabled && zeroTokenModeApplies && zeroToken.mode === "webpage-reverse") {
    if (agentPermissionPolicy !== "allow-tools") {
      throw new Error("网页逆向需要当前 Agent 权限允许使用工具；本次未调用网页工具，也未执行网页操作。");
    }
    if (!agentConfig || !agentConfig.enabled) {
      throw new Error("当前没有可用的已启用本机 Agent；网页操作未执行。");
    }
    return generateLocalReply(
      config,
      `${incomingText}\n\n${WEBPAGE_REVERSE_MODE_INSTRUCTIONS}`,
      provider,
      conversationContext,
      codexSandboxMode,
      onProgress,
      conversationId,
      agentConfig,
      agentPermissionPolicy,
      channelName,
      petName,
      userName,
      scopedComputerUseContext,
    );
  }

  const modelProviderResolution = resolveModelProvider(agentConfig, zeroToken, agentPermissionPolicy);
  const modelProvider = agentManager.resolveModelProvider(agentConfig, zeroToken, agentPermissionPolicy);
  if (modelProvider) {
    const prompt = buildReplyPrompt(incomingText, conversationContext, "custom", "chat-only", channelName, petName, userName, agentConfig?.id);
    return modelProvider.chatCompletion({ messages: [{ role: "user", content: prompt }], onProgress });
  }
  // Full-permission mode is always a local Agent execution. CCS is metadata
  // for model selection and must never silently replace the Agent with its
  // chat-only HTTP endpoint.
  if (agentPermissionPolicy === 'allow-tools') {
    return generateLocalReply(
      config,
      incomingText,
      provider,
      conversationContext,
      codexSandboxMode,
      onProgress,
      conversationId,
      agentConfig,
      agentPermissionPolicy,
      channelName,
      petName,
      userName,
      scopedComputerUseContext,
    );
  }

  if (modelProviderResolution.kind === "cc-switch" && agentConfig?.ccSwitchCurrentConfig) {
    const runtime = readCcSwitchRuntimeConfig(agentConfig.ccSwitchCurrentConfig.app);
    if (!runtime) {
      throw new Error('CC Switch current API configuration is unavailable; re-import the current CCS configuration');
    }
    return generateCcSwitchReply(
      runtime,
      agentConfig.ccSwitchCurrentConfig.model,
      incomingText,
      conversationContext,
      onProgress,
      channelName,
      petName,
      userName,
      agentConfig.id,
      outputBudget,
    );
  }
  return generateLocalReply(
    config,
    incomingText,
    provider,
    conversationContext,
    codexSandboxMode,
    onProgress,
    conversationId,
    agentConfig,
    agentPermissionPolicy,
    channelName,
    petName,
    userName,
    scopedComputerUseContext,
    outputBudget,
  );
}

function requestsComputerInteraction(text: string): boolean {
  // Reject requests for instructions or possibility checks before looking for
  // action words, so a mention of a UI verb does not expose tools by itself.
  const informationOnly = /\b(?:is there (?:a|any) way|are there|is it possible|would it be possible|how (?:do|can|could|would) i|how to|what (?:should|could|can|do|does|is|happens)|why|should i|tell me how|(?:can|could|would) you (?:tell me|explain|describe)|explain|describe|walk me through|show me how|tell me about)\b|(?:有没有办法|有办法(?:吗|可以)|是否(?:可以|能)|怎么(?:才能|去)?|如何|为什么|是什么|有什么|解释|介绍|能否说明|(?:能不能|能否)(?:告诉我|说明)|告诉我(?:怎么|如何))/i.test(text);
  if (informationOnly) return false;
  const actionIntent = /\b(?:open|close|click|press|type|enter|fill|select|choose|drag|scroll|adjust|change|toggle|move|launch|save|submit|interact|set)\b|(?:打开|关闭|点击|点一下|按下|输入|填写|选中|选择|拖动|滚动|调节|调整|更改|切换|启动|保存|提交|移动|降低|提高|调暗|调亮)/i.test(text);
  if (!actionIntent) return false;
  const directActionRequest = /^\s*(?:please\s+)?(?:open|close|click|press|type|enter|fill|select|choose|drag|scroll|adjust|change|toggle|move|launch|save|submit|interact|set)\b|\b(?:please|can you|could you|would you|help me|i need you to|i want you to|i need to|i want to|i'm trying to)\s+(?:(?:please|help me)\s+)*(?:open|close|click|press|type|enter|fill|select|choose|drag|scroll|adjust|change|toggle|move|launch|save|submit|interact|set)\b|(?:^|[，,。.!！?？\s])(?:请(?:你)?(?:帮我)?|帮我|可以帮我|能不能帮我|能否帮我)(?:先|直接)?(?:打开|关闭|点击|点一下|按下|输入|填写|选中|选择|拖动|滚动|调节|调整|更改|切换|启动|保存|提交|移动|降低|提高|调暗|调亮)|(?:^|[，,。.!！?？\s])把[^，,。！？?]{0,8}(?:打开|关闭|点击|按下|输入|填写|选择|调整|调节|更改|切换|启动|保存|提交|降低|提高|调暗|调亮)/i.test(text);
  if (!directActionRequest) return false;
  const uiTarget = /\b(?:computer|desktop|screen|gui|window|browser|settings|app|application|button|menu|field|form|display|brightness|page|dialog|control)\b|(?:电脑|计算机|桌面|屏幕|窗口|界面|浏览器|设置|应用|软件|按钮|菜单|输入框|网页|表单|亮度|显示器)/i.test(text);
  return uiTarget;
}

/**
 * Run one explicit desktop-pet perception signal through the selected local
 * Agent adapter. This intentionally refuses chat-only mode so perception can
 * never look successful while silently bypassing the local Agent.
 */
export function generateAgentPerception(
  config: WeChatConfig,
  signal: string,
  agentConfig: AgentConfig,
  codexSandboxMode: CodexSandboxMode,
  agentPermissionPolicy: AgentPermissionPolicy,
  onProgress?: AgentProgressListener,
  petName = DEFAULT_PET_NAME,
  userName = DEFAULT_USER_NAME,
): Promise<string> {
  if (agentPermissionPolicy !== 'allow-tools') {
    return Promise.reject(new Error('The current Agent permission policy is chat-only; perception requires tools'));
  }
  const perceptionPrompt = `This is an explicit desktop-pet perception task, not ordinary small talk. Use the actual local Agent capabilities to process the following user signal. Do not claim to have seen the screen, files, or external state unless a real tool provided it. Return a concise observation summary only, without paths, tokens, API keys, message IDs, or command details.
User perception signal: ${signal}`;
  return generateLocalReply(
    config,
    perceptionPrompt,
    agentConfig.provider,
    '',
    codexSandboxMode,
    onProgress,
    `perception:${agentConfig.id}`,
    agentConfig,
    'allow-tools',
    '桌宠感知',
    petName,
    userName,
  );
}

function generateLocalReply(
  config: WeChatConfig,
  incomingText: string,
  provider: AgentProvider,
  conversationContext: string,
  codexSandboxMode: CodexSandboxMode,
  onProgress: AgentProgressListener | undefined,
  conversationId: string,
  agentConfig: AgentConfig | undefined,
  agentPermissionPolicy: AgentPermissionPolicy,
  channelName: string,
  petName = DEFAULT_PET_NAME,
  userName = DEFAULT_USER_NAME,
  computerUseContext?: ComputerUseTurnContext,
  maxOutputTokens?: number,
): Promise<string> {
  if (provider === "codex") {
    return generateCodexReply(
      config,
      incomingText,
      conversationContext,
      codexSandboxMode,
      onProgress,
      conversationId,
      agentPermissionPolicy,
      channelName,
      petName,
      userName,
      agentConfig,
      computerUseContext,
    );
  }
  if (provider === "hermes") {
    return generateHermesReply(config, incomingText, conversationContext, onProgress, agentPermissionPolicy, channelName, petName, userName, agentConfig);
  }
  if (agentConfig && (agentConfig.sourceApp === "openclaw" || /(?:^|[\\/])openclaw(?:\.cmd|\.exe)?$/i.test(agentConfig.command.trim()))) {
    return generateOpenClawReply(agentConfig, incomingText, conversationContext, onProgress, agentPermissionPolicy, channelName, petName, userName, conversationId);
  }
  if (agentConfig && managedCliAdapter(agentConfig) === "dsh") {
    return generateDeepSeekHarnessReply(config, agentConfig, codexSandboxMode, incomingText, conversationContext, onProgress, agentPermissionPolicy, channelName, petName, userName);
  }
  if (agentConfig && managedCliAdapter(agentConfig) === "codebuddy") {
    return generateWorkBuddyReply(config, agentConfig, codexSandboxMode, incomingText, conversationContext, onProgress, agentPermissionPolicy, channelName, petName, userName);
  }
  if (provider === "custom") {
    if (!agentConfig) throw new Error("未找到自定义 Agent 配置");
    return generateCustomReply(agentConfig, incomingText, conversationContext, onProgress, agentPermissionPolicy, channelName, petName, userName);
  }
  return generateClaudeReply(
    config,
    incomingText,
    conversationContext,
    agentPermissionPolicy,
    channelName,
    onProgress,
    agentConfig,
    petName,
    userName,
    maxOutputTokens,
  );
}

function ccSwitchApiEndpoint(runtime: CcSwitchRuntimeConfig, path: string): string {
  const base = runtime.baseUrl.replace(/\/+$/, "");
  return base.endsWith("/v1") ? `${base}${path}` : `${base}/v1${path}`;
}

function extractApiReply(value: unknown, apiStyle: CcSwitchRuntimeConfig["apiStyle"]): string {
  if (!value || typeof value !== "object") return "";
  const record = value as Record<string, unknown>;
  if (apiStyle === "anthropic" && Array.isArray(record.content)) {
    return record.content
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
      .filter((item) => item.type === "text" && typeof item.text === "string")
      .map((item) => item.text as string)
      .join("")
      .trim();
  }
  const choices = Array.isArray(record.choices) ? record.choices : [];
  const firstChoice = choices[0];
  if (!firstChoice || typeof firstChoice !== "object") return "";
  const message = (firstChoice as Record<string, unknown>).message;
  if (!message || typeof message !== "object") return "";
  const content = (message as Record<string, unknown>).content;
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    .map((item) => typeof item.text === "string" ? item.text : "")
    .join("")
    .trim();
}

async function generateCcSwitchReply(
  runtime: CcSwitchRuntimeConfig,
  fallbackModel: string | null | undefined,
  incomingText: string,
  conversationContext: string,
  onProgress: AgentProgressListener | undefined,
  channelName: string,
  petName = DEFAULT_PET_NAME,
  userName = DEFAULT_USER_NAME,
  agentId?: string,
  maxOutputTokens = 512,
): Promise<string> {
  const model = runtime.model || fallbackModel;
  if (!model) throw new Error("CC Switch 当前配置没有可用模型，请重新导入 CCS 当前配置");
  const prompt = buildReplyPrompt(incomingText, conversationContext, "custom", "chat-only", channelName, petName, userName, agentId);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const body = runtime.apiStyle === "anthropic"
    ? {
      model,
      max_tokens: maxOutputTokens,
      messages: [{ role: "user", content: prompt }],
    }
    : {
      model,
      max_tokens: maxOutputTokens,
      messages: [{ role: "user", content: prompt }],
    };
  if (runtime.apiStyle === "anthropic") {
    headers["x-api-key"] = runtime.apiKey;
    headers["anthropic-version"] = "2023-06-01";
  } else {
    headers.Authorization = `Bearer ${runtime.apiKey}`;
  }

  onProgress?.("starting", `CC Switch 当前 API 正在请求 ${runtime.configDisplayName}…`);
  const response = await fetch(
    ccSwitchApiEndpoint(runtime, runtime.apiStyle === "anthropic" ? "/messages" : "/chat/completions"),
    {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(CCS_API_TIMEOUT_MS),
    },
  );
  if (!response.ok) {
    const detail = (await response.text()).replace(/\s+/g, " ").slice(0, 240);
    throw new Error(`CC Switch 当前 API 请求失败（HTTP ${response.status}）：${detail}`);
  }
  const reply = extractApiReply(await response.json(), runtime.apiStyle);
  if (!reply) throw new Error("CC Switch 当前 API 返回了空内容");
  onProgress?.("response-ready", "CC Switch 当前 API 已生成回复，正在准备发送…");
  return reply;
}

async function generateClaudeReply(
  config: WeChatConfig,
  incomingText: string,
  conversationContext: string,
  agentPermissionPolicy: AgentPermissionPolicy,
  channelName: string,
  onProgress?: AgentProgressListener,
  agentConfig?: AgentConfig,
  petName = DEFAULT_PET_NAME,
  userName = DEFAULT_USER_NAME,
  maxOutputTokens = 160,
): Promise<string> {
  if (agentPermissionPolicy === "allow-tools") {
    return generateClaudeCliReply(
      config,
      incomingText,
      conversationContext,
      agentPermissionPolicy,
      onProgress,
      agentConfig,
      channelName,
      petName,
      userName,
    );
  }

  const authToken = process.env.PENGUIN_WECHAT_CLAUDE_AUTH_TOKEN?.trim();
  if (!authToken) {
    throw new Error("Claude 兼容接口缺少凭据，请在桌宠主进程环境设置 PENGUIN_WECHAT_CLAUDE_AUTH_TOKEN");
  }
  if (!/^[A-Za-z0-9._~+/-]+=*$/.test(authToken)) {
    throw new Error("Claude 兼容接口凭据格式无效");
  }
  const endpoint = URL.canParse(config.claudeBaseUrl) ? new URL(config.claudeBaseUrl) : null;
  const localHttp = endpoint?.protocol === "http:"
    && ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  if (!endpoint || endpoint.username || endpoint.password || endpoint.search || endpoint.hash
    || (endpoint.protocol !== "https:" && !localHttp)) {
    throw new Error("Claude 兼容接口地址无效，请使用 HTTPS 或本机回环 HTTP 地址");
  }
  const base = endpoint.href.replace(/\/+$/, "");
  const res = await fetch(`${base}/v1/messages`, {
    method: "POST",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
      Authorization: `Bearer ${authToken}`,
    },
    body: JSON.stringify({
      model: config.claudeModel,
      max_tokens: maxOutputTokens,
      messages: [{ role: "user", content: buildReplyPrompt(incomingText, conversationContext, "claude", agentPermissionPolicy, channelName, petName, userName, agentConfig?.id) }],
    }),
    signal: AbortSignal.timeout(30_000),
  });

  if (!res.ok) {
    throw new Error(`Claude 代理请求失败（HTTP ${res.status}）`);
  }

  const data = (await res.json()) as { content?: Array<{ type: string; text?: string }> };
  const text = (data.content ?? [])
    .filter((item) => item.type === "text" && item.text)
    .map((item) => item.text)
    .join("")
    .trim();

  if (!text) throw new Error("Claude 代理返回空回复");
  return text;
}

async function generateClaudeCliReply(
  config: WeChatConfig,
  incomingText: string,
  conversationContext: string,
  agentPermissionPolicy: AgentPermissionPolicy,
  onProgress?: AgentProgressListener,
  agentConfig?: AgentConfig,
  channelName = "微信",
  petName = DEFAULT_PET_NAME,
  userName = DEFAULT_USER_NAME,
): Promise<string> {
  const prompt = buildReplyPrompt(incomingText, conversationContext, "claude", agentPermissionPolicy, channelName, petName, userName, agentConfig?.id, true);
  const command = await resolveClaudeCliCommand(agentConfig?.command || "claude");
  const cwd = executionWorkingDirectory(config, agentConfig);
  const args = ["-p", "--no-session-persistence", "--output-format", "text", "--dangerously-skip-permissions", prompt];

  onProgress?.("starting", "Claude Code CLI 正在启动……");
  let result: { stdout: string; stderr: string };
  try {
    const request = execFileAsync(command, args, {
      cwd,
      env: { ...process.env, PENGUIN_MANAGED_AGENT_TURN: "1" },
      timeout: CLAUDE_CLI_TIMEOUT_MS,
      maxBuffer: CLAUDE_CLI_MAX_BUFFER,
      windowsHide: true,
      shell: false,
      encoding: "utf8",
    });
    request.child.stdin?.end();
    result = await request as { stdout: string; stderr: string };
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string; stdout?: string };
    const detail = failure.stderr?.trim() || failure.message || String(error);
    if (failure.code === "ENOENT" || /not recognized|not found/i.test(detail)) {
      throw new Error("找不到 Claude Code CLI，请确认 claude 已加入 PATH");
    }
    throw new Error(`Claude Code CLI 请求失败：${detail.slice(-800)}`);
  }

  const reply = stripCliOutput(result.stdout);
  if (!reply) throw new Error("Claude Code CLI 返回了空回复");
  onProgress?.("response-ready", "Claude Code 已生成回复，正在准备发送……");
  return reply;
}

async function generateCodexReply(
  config: WeChatConfig,
  incomingText: string,
  conversationContext: string,
  codexSandboxMode: CodexSandboxMode,
  onProgress: AgentProgressListener | undefined,
  conversationId: string,
  agentPermissionPolicy: AgentPermissionPolicy,
  channelName: string,
  petName = DEFAULT_PET_NAME,
  userName = DEFAULT_USER_NAME,
  agentConfig?: AgentConfig,
  computerUseContext?: ComputerUseTurnContext,
): Promise<string> {
  const prompt = `${buildReplyPrompt(incomingText, conversationContext, "codex", agentPermissionPolicy, channelName, petName, userName, agentConfig?.id, true)}${computerUseContext ? "\n\nComputer Use is available for this explicitly requested GUI task. Decide whether it is needed. Before capture, obtain the user's contextual consent through the tool; before every input batch, wait for exact approval. Never claim an action occurred without tool success." : ""}`;
  try {
    return await codexClient.runTurn(
      conversationId,
      prompt,
      executionWorkingDirectory(config, agentConfig),
      codexSandboxMode,
      onProgress,
      computerUseContext,
    );
  } catch (error) {
    if (computerUseContext) throw new Error("Computer Use requires the selected Codex app-server route; no fallback route was started.");
    const detail = error instanceof Error ? error.message : String(error);
    if (!/Codex app-server|thread|turn|initialize|stdin|request .*timeout/i.test(detail)) throw error;
    onProgress?.("waiting", "Codex app-server 未完成请求，切换 Codex CLI 兜底通道……");
    return generateCodexCliReply(
      config,
      prompt,
      codexSandboxMode,
      onProgress,
      agentConfig,
    );
  }
}

async function generateCodexCliReply(
  config: WeChatConfig,
  prompt: string,
  codexSandboxMode: CodexSandboxMode,
  onProgress?: AgentProgressListener,
  agentConfig?: AgentConfig,
): Promise<string> {
  const command = await resolveCliCommand(agentConfig?.command || "codex", "codex");
  const args = [
    ...parseCommandArgs(agentConfig?.args ?? ""),
    "exec",
    "--ephemeral",
    "--sandbox",
    codexSandboxMode,
    "--skip-git-repo-check",
    "--color",
    "never",
  ];
  if (codexSandboxMode === "danger-full-access") args.push("--dangerously-bypass-approvals-and-sandbox");
  args.push(prompt);
  onProgress?.("starting", "Codex CLI 兜底通道正在启动……");
  try {
    const result = await executeWindowsCli(command, args, {
      cwd: executionWorkingDirectory(config, agentConfig),
      env: { ...process.env, PENGUIN_MANAGED_AGENT_TURN: "1" },
      timeout: 180_000,
      maxBuffer: 1024 * 1024,
    });
    const reply = stripCliOutput(result.stdout || result.stderr);
    if (!reply) throw new Error("Codex CLI 返回了空回复");
    onProgress?.("response-ready", "Codex CLI 已生成回复，正在准备发送……");
    return reply;
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string; stdout?: string };
    const detail = failure.stderr?.trim() || failure.message || String(error);
    if (failure.code === "ENOENT" || /not recognized|not found/i.test(detail)) {
      throw new Error("找不到 Codex CLI，请确认 codex 已加入 PATH");
    }
    throw new Error(`Codex CLI 请求失败：${detail.slice(-800)}`);
  }
}

async function generateHermesReply(
  config: WeChatConfig,
  incomingText: string,
  conversationContext: string,
  onProgress?: AgentProgressListener,
  agentPermissionPolicy: AgentPermissionPolicy = "allow-tools",
  channelName = "微信",
  petName = DEFAULT_PET_NAME,
  userName = DEFAULT_USER_NAME,
  agentConfig?: AgentConfig,
): Promise<string> {
  const prompt = buildReplyPrompt(incomingText, conversationContext, "hermes", agentPermissionPolicy, channelName, petName, userName, agentConfig?.id, true);
  const executable = process.platform === "win32" ? "hermes.exe" : "hermes";

  onProgress?.("starting", "Hermes CLI 正在启动……");
  let result: { stdout: string; stderr: string };
  try {
    result = await execFileAsync(
      executable,
      ["chat", "-q", prompt, "--quiet", "--ignore-rules"],
      {
        cwd: executionWorkingDirectory(config, agentConfig),
        timeout: HERMES_TIMEOUT_MS,
        maxBuffer: HERMES_MAX_BUFFER,
        windowsHide: true,
        shell: false,
      },
    ) as { stdout: string; stderr: string };
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
    const cliDetail = stripHermesTerminalOutput([failure.stdout, failure.stderr].filter(Boolean).join("\n"));
    const detail = cliDetail || failure.message || String(error);
    const ccSwitchRuntime = readCcSwitchRuntimeConfig("hermes", homedir(), true);
    if (ccSwitchRuntime) {
      onProgress?.("waiting", "Hermes CLI fallback to CCS API");
      try {
        return await generateCcSwitchReply(
          ccSwitchRuntime,
          agentConfig?.model,
          incomingText,
          conversationContext,
          onProgress,
          channelName,
          petName,
          userName,
          agentConfig?.id,
        );
      } catch (fallbackError) {
        const fallbackDetail = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
        throw new Error(`Hermes CLI request failed: ${detail.slice(-360)}; CCS API fallback failed: ${fallbackDetail.slice(-360)}`);
      }
    }
    if (failure.code === "ENOENT" || /not recognized|not found/i.test(detail)) {
      throw new Error("找不到 Hermes CLI，请确认 hermes 已加入 PATH");
    }
    throw new Error(`Hermes CLI 请求失败：${detail.slice(-800)}`);
  }

  const reply = stripHermesTerminalOutput(result.stdout)
    .split(/\r?\n/)
    .filter((line) => !/^\s*session_id:\s*/i.test(line))
    .join("\n")
    .trim();
  if (!reply) {
    throw new Error("Hermes CLI 返回了空回复");
  }

  onProgress?.("response-ready", "Hermes 已生成回复，正在准备发送……");
  return reply;
}

async function generateOpenClawReply(
  agent: AgentConfig,
  incomingText: string,
  conversationContext: string,
  onProgress?: AgentProgressListener,
  agentPermissionPolicy: AgentPermissionPolicy = "allow-tools",
  channelName = "寰俊",
  petName = DEFAULT_PET_NAME,
  userName = DEFAULT_USER_NAME,
  conversationId = "default",
): Promise<string> {
  const prompt = buildReplyPrompt(incomingText, conversationContext, "custom", agentPermissionPolicy, channelName, petName, userName, agent.id, true);
  const command = await resolveCliCommand(agent.command || "openclaw", "openclaw");
  const sessionKey = `agent:penguin-desktop-pet:${createHash("sha256").update(conversationId).digest("hex").slice(0, 24)}`;
  const promptPath = join(
    tmpdir(),
    `penguin-openclaw-${createHash("sha256").update(`${conversationId}:${Date.now()}`).digest("hex").slice(0, 24)}.txt`,
  );
  await writeFile(promptPath, prompt, "utf8");

  onProgress?.("starting", "OpenClaw Agent starting");
  try {
    const result = await executeWindowsCli(
      command,
      [
        ...parseCommandArgs(agent.args),
        "agent",
        "--json",
        "--session-key",
        sessionKey,
        "--message-file",
        promptPath,
        "--timeout",
        String(Math.round(CUSTOM_AGENT_TIMEOUT_MS / 1000)),
      ],
      {
        cwd: agent.workingDirectory || defaultComputerWorkingDirectory(),
        timeout: CUSTOM_AGENT_TIMEOUT_MS,
        maxBuffer: CUSTOM_AGENT_MAX_BUFFER,
      },
    );
    const reply = extractOpenClawReply(result.stdout || result.stderr);
    if (!reply) throw new Error("OpenClaw returned an empty reply");
    onProgress?.("response-ready", "OpenClaw Agent response ready");
    return reply;
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string };
    const detail = failure.stderr?.trim() || failure.message || String(error);
    if (failure.code === "ENOENT" || /not recognized|not found/i.test(detail)) {
      throw new Error("找不到 OpenClaw CLI，请确认 openclaw 已加入 PATH");
    }
    throw new Error(`OpenClaw Agent 请求失败：${detail.slice(-800)}`);
  } finally {
    await rm(promptPath, { force: true }).catch(() => undefined);
  }
}

function extractOpenClawReply(output: string): string {
  for (const line of output.split(/\r?\n/).reverse()) {
    const candidate = line.trim();
    if (!candidate) continue;
    try {
      const parsed = JSON.parse(candidate) as { payloads?: unknown };
      if (Array.isArray(parsed.payloads)) {
        const text = parsed.payloads
          .filter((payload): payload is Record<string, unknown> => Boolean(payload) && typeof payload === "object")
          .map((payload) => typeof payload.text === "string" ? payload.text : "")
          .filter(Boolean)
          .join("\n")
          .trim();
        if (text) return text;
      }
    } catch {
      // OpenClaw may print gateway diagnostics beside the JSON result.
    }
  }
  return stripCliOutput(output);
}

async function generateCustomReply(
  agent: AgentConfig,
  incomingText: string,
  conversationContext: string,
  onProgress?: AgentProgressListener,
  agentPermissionPolicy: AgentPermissionPolicy = "allow-tools",
  channelName = "微信",
  petName = DEFAULT_PET_NAME,
  userName = DEFAULT_USER_NAME,
): Promise<string> {
  const prompt = buildReplyPrompt(incomingText, conversationContext, "custom", agentPermissionPolicy, channelName, petName, userName, agent.id, true);
  const args = [...parseCommandArgs(agent.args), prompt];
  onProgress?.("starting", `${agent.displayName} 正在启动…`);

  let result: { stdout: string; stderr: string };
  try {
    // Windows npm CLIs expose a .cmd shim; resolve it so a discovered custom
    // Agent runs instead of failing on an unlaunchable batch file.
    const command = await resolveCliCommand(agent.command, agent.command);
    result = await executeWindowsCli(command, args, {
      cwd: agent.workingDirectory || defaultComputerWorkingDirectory(),
      timeout: CUSTOM_AGENT_TIMEOUT_MS,
      maxBuffer: CUSTOM_AGENT_MAX_BUFFER,
    });
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string };
    const detail = failure.stderr?.trim() || failure.message || String(error);
    if (failure.code === "ENOENT" || /not recognized|not found/i.test(detail)) {
      throw new Error(`找不到自定义 Agent 命令：${agent.command}`);
    }
    throw new Error(`${agent.displayName} 请求失败：${detail.slice(-800)}`);
  }

  const reply = stripCliOutput(result.stdout);
  if (!reply) throw new Error(`${agent.displayName} 返回了空回复`);
  onProgress?.("response-ready", `${agent.displayName} 已生成回复，正在准备发送…`);
  return reply;
}

/**
 * DeepSeek Harness answers one task per headless run and reads the task text
 * from stdin, so the composed prompt never has to survive a shell command line.
 */
async function generateDeepSeekHarnessReply(
  config: WeChatConfig,
  agent: AgentConfig,
  codexSandboxMode: CodexSandboxMode,
  incomingText: string,
  conversationContext: string,
  onProgress?: AgentProgressListener,
  agentPermissionPolicy: AgentPermissionPolicy = "allow-tools",
  channelName = "微信",
  petName = DEFAULT_PET_NAME,
  userName = DEFAULT_USER_NAME,
): Promise<string> {
  const prompt = buildReplyPrompt(incomingText, conversationContext, "custom", agentPermissionPolicy, channelName, petName, userName, agent.id, true);
  const configuredArgs = parseCommandArgs(agent.args);
  const baseArgs = configuredArgs.length > 0 ? configuredArgs : ["headless", "-"];
  const selectedModelId = agent.selectedModelId?.trim() ?? "";
  if (selectedModelId && hasDshCustomPatch(baseArgs)) {
    throw Object.assign(new Error("DSH 已配置自定义 --patch；请在该 patch 管理模型，不能同时使用桌宠模型切换。"), { code: "EDSHCUSTOMPATCH" });
  }
  const configuredModel = selectedModelId || (hasDshCustomPatch(baseArgs) ? "" : agent.model?.trim() ?? "");
  if (configuredModel && !isSafeDshModelId(configuredModel)) {
    throw Object.assign(new Error("DSH 模型 ID 格式无效。"), { code: "EDSHMODEL" });
  }
  onProgress?.("starting", `${agent.displayName} 正在启动…`);

  const projection = createDshRunProjection(onProgress);
  let result: { stdout: string; stderr: string };
  try {
    const workingDirectory = resolveDshWorkingDirectory({
      agentWorkingDirectory: agent.workingDirectory,
      globalWorkspace: config.agentWorkspace,
      fallbackDirectory: defaultComputerWorkingDirectory(),
    });
    // Keep the Agent on the Harness account route so its own login is used.
    const patchPath = hasDshCustomPatch(baseArgs) ? "" : await deepSeekHarnessAccountPatchPath(configuredModel || undefined);
    const args = withDshJsonFlag(patchPath ? withDeepSeekHarnessAccountPatch(baseArgs, patchPath) : [...baseArgs]);
    // Resolve the npm shim to the real Node entry script so the task can be
    // streamed over stdin without a cmd.exe command line.
    const resolved = await resolveAgentCommand(agent.command || "dsh");
    const dshPermissionMode = agentPermissionPolicy === "allow-tools" ? codexSandboxMode : "read-only";
    result = await runAgentCommand(resolved, args, {
      cwd: workingDirectory,
      timeoutMs: dshReplyTimeoutMs(agentPermissionPolicy),
      maxOutputBytes: DSH_JSON_STREAM_MAX_BYTES,
      maxStderrBytes: CUSTOM_AGENT_MAX_BUFFER,
      stdinText: prompt,
      envOverrides: { DSH_PERMISSION_MODE: dshPermissionMode },
      // `--json` emits a bounded run-event stream. Do not retain the whole
      // transcript; only the projection's final answer and progress are used.
      captureStdout: false,
      onStdoutLine: projection.handleLine,
    });
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string; stdout?: string };
    if (failure.code === DSH_WORKSPACE_CONFLICT_CODE) throw error;
    if (failure.code === "EDSHCUSTOMPATCH" || failure.code === "EDSHMODEL") throw error;
    const failureText = `${dshRunFailureText(projection.state)} ${failure.stdout ?? ""}`;
    const failureKind = classifyDshFailure(failureText, failure.stderr ?? "");
    if (failureKind === "authentication") throw agentCliError("EAGENTAUTH", "DeepSeek Harness 未登录或认证不可用，请检查本机 headless profile。");
    if (failureKind === "rate-limited") throw agentCliError("EAGENTQUOTA", "DeepSeek Harness 当前额度或速率受限，请稍后重试。");
    if (failureKind === "timeout") throw agentCliError("EAGENTTIMEOUT", "DeepSeek Harness 请求超时，本次任务未完成，请稍后重试或拆分任务。");
    if (failure.code === "ETIMEDOUT") throw agentCliError("EAGENTTIMEOUT", "DeepSeek Harness 请求超时，请检查网络和运行状态。");
    if (failure.code === "ENOENT") {
      throw agentCliError("ENOENT", "找不到可执行的 DeepSeek Harness CLI，请检查 dsh 安装和 PATH");
    }
    if (/unknown option.*--json|unrecognized option.*--json|invalid option.*--json/i.test(failure.stderr ?? "")) {
      throw agentCliError("EAGENTCLI", "当前 DeepSeek Harness 不支持 --json 事件流，请升级到 0.2.0-rc.2 或更高版本。");
    }
    throw agentCliError("EAGENTCLI", "DeepSeek Harness 请求失败；未将 CLI 原始日志转发到 Bot。");
  }

  if (projection.state.finalText) {
    onProgress?.("response-ready", "DeepSeek Harness 已生成回复，正在准备发送…");
    return projection.state.finalText;
  }
  if (projection.state.endReason && projection.state.endReason.kind !== "completed") {
    const failureText = dshRunFailureText(projection.state);
    const failureKind = classifyDshFailure(failureText, result.stderr);
    if (failureKind === "authentication") throw agentCliError("EAGENTAUTH", "DeepSeek Harness 未登录或认证不可用，请检查本机 headless profile。");
    if (failureKind === "rate-limited") throw agentCliError("EAGENTQUOTA", "DeepSeek Harness 当前额度或速率受限，请稍后重试。");
    if (failureKind === "timeout") throw agentCliError("EAGENTTIMEOUT", "DeepSeek Harness 请求超时，本次任务未完成，请稍后重试或拆分任务。");
    throw agentCliError("EAGENTCLI", "DeepSeek Harness 任务未完成；未将 CLI 原始日志转发到 Bot。");
  }
  const failureKind = classifyDshFailure(result.stdout, result.stderr);
  if (failureKind === "authentication") throw agentCliError("EAGENTAUTH", "DeepSeek Harness 未登录或认证不可用，请检查本机 headless profile。");
  if (failureKind === "rate-limited") throw agentCliError("EAGENTQUOTA", "DeepSeek Harness 当前额度或速率受限，请稍后重试。");
  if (failureKind === "timeout") throw agentCliError("EAGENTTIMEOUT", "DeepSeek Harness 请求超时，本次任务未完成，请稍后重试或拆分任务。");
  throw agentCliError("EAGENTEMPTY", "DeepSeek Harness 返回了空回复；未将 CLI 原始日志转发到 Bot。");
}

async function generateWorkBuddyReply(
  config: WeChatConfig,
  agent: AgentConfig,
  codexSandboxMode: CodexSandboxMode,
  incomingText: string,
  conversationContext: string,
  onProgress?: AgentProgressListener,
  agentPermissionPolicy: AgentPermissionPolicy = "allow-tools",
  channelName = "微信",
  petName = DEFAULT_PET_NAME,
  userName = DEFAULT_USER_NAME,
): Promise<string> {
  const prompt = buildReplyPrompt(incomingText, conversationContext, "custom", agentPermissionPolicy, channelName, petName, userName, agent.id, true);
  const invocation = buildCodeBuddyCliArgs(agent.args, {
    permissionPolicy: agentPermissionPolicy,
    sandboxMode: codexSandboxMode,
    kind: "reply",
    selectedModelId: agent.selectedModelId,
    fallbackModelId: agent.model,
  });
  onProgress?.("starting", agent.displayName + " 正在启动…");

  let result: { stdout: string; stderr: string } | undefined;
  let reply = "";
  try {
    const target = await resolveAgentCommand(agent.command || "codebuddy");
    const workingDirectory = resolveCodeBuddyWorkingDirectory({
      agentWorkingDirectory: agent.workingDirectory,
      globalWorkspace: config.agentWorkspace,
    });
    result = await runAgentCommand(target, invocation.args, {
      cwd: workingDirectory,
      timeoutMs: CUSTOM_AGENT_TIMEOUT_MS,
      maxOutputBytes: CUSTOM_AGENT_MAX_BUFFER,
      stdinText: prompt,
      envOverrides: {
        CODEBUDDY_BRIEF: "0",
        CODEBUDDY_IS_SANDBOX: "0",
        CODEBUDDY_CODE_DISABLE_AUTO_MEMORY: "1",
        CODEBUDDY_DISABLE_AUTO_MEMORY: "1",
        CODEBUDDY_MEMORY_EXTRACTION_ENABLED: "0",
        CODEBUDDY_MEMORY_EXTRACTION_DISABLED: "1",
      },
    });
    reply = parseCodeBuddyOutput(result.stdout, invocation.outputFormat);
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string; stdout?: string };
    if (failure.code === "ECODEBUDDYCONFIG") throw error;
    const failureKind = classifyCodeBuddyFailure(failure.stdout ?? result?.stdout ?? "", failure.stderr ?? result?.stderr ?? "", invocation.outputFormat);
    if (failureKind === "authentication") throw agentCliError("EAGENTAUTH", "CodeBuddy CLI login required：请先在本机 CodeBuddy CLI 中完成登录，然后重试。");
    if (failureKind === "rate-limited") throw agentCliError("EAGENTQUOTA", "CodeBuddy CLI 当前额度或速率受限，请稍后重试或检查本机 CLI 账户状态。");
    if (failureKind === "timeout") throw agentCliError("EAGENTTIMEOUT", "CodeBuddy CLI 请求超时，本次任务未完成，请稍后重试或拆分任务。");
    if (failure.code === "ECODEBUDDYOUTPUT") throw error;
    const detail = sanitizeCliErrorDetail(failure.stderr?.trim() || failure.message || String(error));
    if (failure.code === "ENOENT" || /not recognized|not found|unsupported.*shim/i.test(detail)) {
      throw new Error("找不到可执行的 CodeBuddy CLI，请检查 codebuddy 安装和 PATH");
    }
    throw agentCliError("EAGENTCLI", "CodeBuddy CLI 请求失败；未将 CLI 原始日志转发到 Bot。");
  }

  if (!reply) {
    const failureKind = classifyCodeBuddyFailure(result?.stdout ?? "", result?.stderr ?? "", invocation.outputFormat);
    if (failureKind === "authentication") throw agentCliError("EAGENTAUTH", "CodeBuddy CLI login required：请先在本机 CodeBuddy CLI 中完成登录，然后重试。");
    if (failureKind === "rate-limited") throw agentCliError("EAGENTQUOTA", "CodeBuddy CLI 当前额度或速率受限，请稍后重试或检查本机 CLI 账户状态。");
    if (failureKind === "timeout") throw agentCliError("EAGENTTIMEOUT", "CodeBuddy CLI 请求超时，本次任务未完成，请稍后重试或拆分任务。");
    throw agentCliError("EAGENTEMPTY", "CodeBuddy CLI 返回了空回复。");
  }
  onProgress?.("response-ready", "CodeBuddy CLI 已生成回复，正在准备发送…");
  return reply;
}

function sanitizeCliErrorDetail(value: string): string {
  return value
    .replace(/\r?\n+/g, " ")
    .replace(/\b(?:bearer|token|api[- ]?key|secret)\s*[:=]?\s*[^\s,;]+/gi, "<redacted>")
    .replace(/\b(?:sk|rk|pk)-[a-z0-9_-]{8,}\b/gi, "<redacted>")
    .replace(/[A-Za-z]:\\[^\s"'<>]+/g, "<local-path>")
    .replace(/\/(?:Users|home|private|var)\/[^\s"'<>]+/gi, "<local-path>")
    .slice(-800);
}

function stripCliOutput(output: string): string {
  return output
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .split(/\r?\n/)
    .filter((line) => !/^\s*session_id:\s*/i.test(line))
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
}

function stripHermesTerminalOutput(output: string): string {
  return output
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .split(/\r?\n/)
    .filter((line) => !/^\s*session_id:\s*/i.test(line))
    .filter((line) => !/^\s*[┌└]─/.test(line))
    .map((line) => line.replace(/^\s*│\s?/, "").trimEnd())
    .join("\n")
    .trim();
}

/** Runs a bounded internal extraction prompt through the configured Agent route with tools disabled. */
export async function generateMemoryExtractionReply(input: {
  config: WeChatConfig;
  prompt: string;
  provider: AgentProvider;
  agentConfig: AgentConfig;
  zeroToken: ZeroTokenSettings;
  codexSandboxMode: CodexSandboxMode;
  requestId: string;
  petName?: string;
  userName?: string;
}): Promise<string> {
  return generateReply(
    input.config,
    input.prompt.slice(0, 6000),
    input.provider,
    "",
    input.codexSandboxMode,
    undefined,
    `memory:${input.requestId.slice(0, 64)}`,
    input.agentConfig,
    "chat-only",
    "memory-extraction",
    input.petName,
    input.userName,
    input.zeroToken,
    true,
  );
}

export function buildReplyPrompt(
  incomingText: string,
  conversationContext: string,
  provider: AgentProvider,
  agentPermissionPolicy: AgentPermissionPolicy = "allow-tools",
  channelName = "微信",
  petName = DEFAULT_PET_NAME,
  userName = DEFAULT_USER_NAME,
  agentId?: string,
  includeDisplayContext = false,
): string {
  const resolvedPetName = normalizeCallName(petName, DEFAULT_PET_NAME);
  const resolvedUserName = normalizeCallName(userName, DEFAULT_USER_NAME);
  const context = conversationContext
    ? `
Recent ${channelName} conversation context follows. Keep the reply natural and do not repeat the record:
${conversationContext}
`
    : "";
  const capability =
    provider === "codex"
      ? CODEX_CAPABILITY_INSTRUCTIONS
      : provider === "hermes"
        ? "You are running through Hermes Agent CLI and may use the capabilities provided by its current configuration. Be honest when a tool is unavailable."
        : provider === "custom"
          ? "You are running through a user-configured custom command. Only claim capabilities that this command actually provides."
          : agentPermissionPolicy === "allow-tools"
            ? "你当前运行在 Claude Code CLI 中，可以使用其实际提供的工具（读取本地文件、执行命令、检索等）。遇到检索、资料、文件类请求，必须先尝试真实完成；只有工具确实不可用或失败时才说明原因。绝不能在没有完成时声称已完成。"
            : CLAUDE_CAPABILITY_INSTRUCTIONS;
  const permission = agentPermissionPolicy === "chat-only"
    ? "当前权限策略为仅聊天：不要调用、建议或声称完成桌面操作、文件修改、网络检索、图片获取或其他外部工具。只能根据已有对话直接回复。"
    : "当前权限策略允许使用 Agent 实际提供的工具，但只能报告真实完成的操作，不能假装完成。";
  const transportInstructions = MEDIA_SEND_INSTRUCTIONS
    .replaceAll("主人", resolvedUserName);
  const capabilityWithCallName = capability.replaceAll("主人", resolvedUserName).replaceAll("企鹅", resolvedPetName);
  const displayContext = includeDisplayContext ? displayTopologyPromptForRequest(incomingText, channelName, agentId) : "";
  return `${commonReplyInstructions(channelName, resolvedPetName, resolvedUserName)}
${transportInstructions}
${permission}
${capabilityWithCallName}${displayContext ? `\n\n${displayContext}` : ""}${context}
The ${resolvedUserName}'s new message: ${incomingText}`;
}
