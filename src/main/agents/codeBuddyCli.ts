import { app } from "electron";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentPermissionPolicy, CodexSandboxMode } from "../../settings/types";
import { parseCommandArgs } from "../../agents/command";

export type CodeBuddyOutputFormat = "text" | "json" | "stream-json";
export type CodeBuddyInvocationKind = "reply" | "health";

export const CODEBUDDY_CLI_CONFIG_ERROR = "ECODEBUDDYCONFIG";
export const CODEBUDDY_CLI_OUTPUT_ERROR = "ECODEBUDDYOUTPUT";

const CODEBUDDY_WORKSPACE = join("agent-workspaces", "codebuddy");

export class CodeBuddyCliConfigError extends Error {
  readonly code = CODEBUDDY_CLI_CONFIG_ERROR;

  constructor(message: string) {
    super(message);
    this.name = "CodeBuddyCliConfigError";
  }
}

export class CodeBuddyCliOutputError extends Error {
  readonly code = CODEBUDDY_CLI_OUTPUT_ERROR;

  constructor(message: string) {
    super(message);
    this.name = "CodeBuddyCliOutputError";
  }
}

export type CodeBuddyFailureKind = "authentication" | "rate-limited" | "timeout" | "unknown";

/** The managed default avoids launching an explicitly full-access CLI in the entire user home. */
export function resolveCodeBuddyWorkingDirectory(options: {
  agentWorkingDirectory?: string;
  globalWorkspace?: string;
}): string {
  const explicit = options.agentWorkingDirectory?.trim() || options.globalWorkspace?.trim() || "";
  if (explicit) return explicit;
  const workspace = join(app.getPath("userData"), CODEBUDDY_WORKSPACE);
  mkdirSync(workspace, { recursive: true });
  return workspace;
}

export function buildCodeBuddyCliArgs(
  configuredArgs: string,
  options: {
    permissionPolicy: AgentPermissionPolicy;
    sandboxMode: CodexSandboxMode;
    kind: CodeBuddyInvocationKind;
    selectedModelId?: string | null;
    fallbackModelId?: string | null;
  },
): { args: string[]; outputFormat: CodeBuddyOutputFormat } {
  const parsed = parseCommandArgs(configuredArgs);
  const userArgs: string[] = [];
  let outputFormat: CodeBuddyOutputFormat = "text";
  let explicitOutputFormat = false;
  const effectivePolicy = options.kind === "health" ? "chat-only" : options.permissionPolicy;
  const mode = effectivePolicy === "chat-only" ? "read-only" : options.sandboxMode;
  const noTools = effectivePolicy === "chat-only" || options.kind === "health" || mode === "read-only";
  if (options.kind === "reply" && effectivePolicy === "allow-tools" && mode === "workspace-write") {
    throw new CodeBuddyCliConfigError("当前 CodeBuddy CLI 无法保证桌宠工作区写入边界，任务未启动。请切换为只读模式或由你明确选择完全权限。");
  }
  const tools = noTools ? "" : "default";
  const permissionMode = noTools ? "plan" : mode === "workspace-write" ? "acceptEdits" : "bypassPermissions";
  const fullMode = effectivePolicy === "allow-tools" && mode === "danger-full-access";
  const selectedModelId = options.selectedModelId?.trim() ?? "";
  if (selectedModelId && !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(selectedModelId)) {
    throw new CodeBuddyCliConfigError("CodeBuddy 模型 ID 格式无效。只能使用 1–160 位字母、数字、点、下划线、冒号、斜杠或连字符。");
  }
  let foundConfiguredModel = false;
  const valueFlags = new Set([
    "--model", "--fallback-model", "--effort", "--append-system-prompt", "--system-prompt",
    "--system-prompt-file", "--json-schema", "--max-turns", "--language", "--setting-sources",
  ]);

  for (let index = 0; index < parsed.length; index += 1) {
    const token = parsed[index];
    const lower = token.toLowerCase();
    const [rawFlag, inlineValue] = token.split(/=(.*)/s, 2);
    const flag = rawFlag.toLowerCase();

    if (["-p", "--print", "--no-session-persistence", "--strict-mcp-config"].includes(lower)) continue;
    if (["-y", "--dangerously-skip-permissions"].includes(flag)) {
      if (fullMode) continue;
      throw new CodeBuddyCliConfigError("当前桌宠权限模式不允许 -y；只有显式完全权限并允许工具时才能启用。");
    }
    if (["--tools", "--allowedtools", "--disallowedtools"].includes(flag)) {
      throw new CodeBuddyCliConfigError("CodeBuddy CLI 权限参数由桌宠访问模式管理，请从自定义启动参数中移除后重试。");
    }
    if (["--mcp-config", "--plugin-dir", "--agents", "--settings", "--setting-sources", "--add-dir", "--cwd", "--brief"].includes(flag)) {
      throw new CodeBuddyCliConfigError("CodeBuddy CLI 的外部 MCP/插件参数与 Bot 会话隔离策略冲突，请移除后重试。");
    }
    if (["--resume", "-r", "--continue", "-c", "--session-id", "--serve", "--acp", "--ide", "--bg"].includes(flag)) {
      throw new CodeBuddyCliConfigError("CodeBuddy CLI 启动参数不能复用历史会话或进入交互/服务模式，请移除冲突参数后重试。");
    }
    if (flag === "--permission-mode") {
      const value = inlineValue ?? parsed[index + 1];
      if (value !== permissionMode && !(fullMode && value === "bypassPermissions")) {
        throw new CodeBuddyCliConfigError("CodeBuddy CLI 权限模式与桌宠访问模式冲突，请移除自定义权限参数后重试。");
      }
      if (inlineValue === undefined) index += 1;
      continue;
    }
    if (flag === "--input-format") {
      const value = inlineValue ?? parsed[index + 1];
      if (value !== undefined && value !== "text") {
        throw new CodeBuddyCliConfigError("CodeBuddy CLI Bot 适配只支持文本 stdin；请移除 stream-json 输入参数后重试。");
      }
      if (inlineValue === undefined && parsed[index + 1] !== undefined) index += 1;
      continue;
    }
    if (flag === "--output-format") {
      const value = inlineValue ?? parsed[index + 1];
      if (value !== "text" && value !== "json" && value !== "stream-json") {
        throw new CodeBuddyCliConfigError("CodeBuddy CLI 输出格式仅支持 text、json 或 stream-json。");
      }
      outputFormat = value;
      explicitOutputFormat = true;
      if (inlineValue === undefined) index += 1;
      continue;
    }
    if (token === "--") {
      throw new CodeBuddyCliConfigError("CodeBuddy CLI Bot 适配不支持 -- 后的位置提示词；任务文本必须通过 stdin 传入。");
    }
    if (token.startsWith("-") && !valueFlags.has(flag) && flag !== "--verbose") {
      throw new CodeBuddyCliConfigError("CodeBuddy CLI 参数尚未纳入桌宠权限策略，请移除该参数后重试。");
    }
    if (!token.startsWith("-") && !valueFlags.has(parsed[index - 1]?.toLowerCase() ?? "")) {
      throw new CodeBuddyCliConfigError("CodeBuddy CLI 任务文本必须通过 stdin 传入；请从自定义启动参数中移除位置提示词。");
    }
    if (valueFlags.has(flag)) {
      const value = inlineValue ?? parsed[index + 1];
      if (value === undefined) throw new CodeBuddyCliConfigError("CodeBuddy CLI 参数缺少对应的值。");
      if (flag === "--model") {
        if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(value)) {
          throw new CodeBuddyCliConfigError("CodeBuddy CLI 模型 ID 格式无效。");
        }
        foundConfiguredModel = true;
        if (!selectedModelId) userArgs.push(token);
      } else {
        userArgs.push(token);
      }
      if (inlineValue === undefined) {
        if (flag !== "--model" || !selectedModelId) userArgs.push(value);
        index += 1;
      }
      continue;
    }
    userArgs.push(token);
  }

  if (selectedModelId) userArgs.push("--model", selectedModelId);
  else if (!foundConfiguredModel && options.fallbackModelId?.trim()) {
    const fallback = options.fallbackModelId.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(fallback)) throw new CodeBuddyCliConfigError("Agent 模型 ID 格式无效。");
    userArgs.push("--model", fallback);
  }

  const args = [
    "-p",
    ...userArgs,
    "--input-format",
    "text",
    "--output-format",
    explicitOutputFormat ? outputFormat : "text",
    "--permission-mode",
    permissionMode,
    "--tools",
    tools,
    "--strict-mcp-config",
    "--no-session-persistence",
  ];
  // The CLI's bypass permission mode is intentionally available only after
  // the user selected the matching app mode and allowed tools.
  if (effectivePolicy === "allow-tools" && mode === "danger-full-access") {
    args.push("--dangerously-skip-permissions");
  }
  return { args, outputFormat };
}

export function parseCodeBuddyOutput(stdout: string, format: CodeBuddyOutputFormat): string {
  const clean = stdout.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").trim();
  if (format === "text") return clean;
  if (!clean) throw new CodeBuddyCliOutputError("CodeBuddy CLI 返回了空结果。");

  if (format === "json") {
    let value: unknown;
    try {
      value = JSON.parse(clean) as unknown;
    } catch {
      throw new CodeBuddyCliOutputError("CodeBuddy CLI JSON 输出无效，未将原始日志转发到 Bot。");
    }
    if (Array.isArray(value)) {
      const last = value[value.length - 1];
      return terminalText(isTerminalResult(last) ? last : undefined);
    }
    if (!isRecord(value)) throw new CodeBuddyCliOutputError("CodeBuddy CLI JSON 输出没有最终回复。");
    if (isTerminalResult(value)) return terminalText(value);
    throw new CodeBuddyCliOutputError("CodeBuddy CLI JSON 输出没有最终回复。");
  }

  const events: unknown[] = [];
  try {
    for (const line of clean.split(/\r?\n/).filter(Boolean)) events.push(JSON.parse(line) as unknown);
  } catch {
    throw new CodeBuddyCliOutputError("CodeBuddy CLI stream-json 输出无效，未将原始日志转发到 Bot。");
  }
  const last = events[events.length - 1];
  return terminalText(isTerminalResult(last) ? last : undefined);
}

/** Inspect only the terminal CLI error fields; never return raw frames to the Bot. */
export function classifyCodeBuddyFailure(stdout: string, stderr: string, format: CodeBuddyOutputFormat): CodeBuddyFailureKind {
  const fields: string[] = [stderr];
  const clean = stdout.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").trim();
  if (format === "text") {
    fields.push(clean);
  } else {
    try {
      const parsed = format === "json"
        ? JSON.parse(clean) as unknown
        : clean.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as unknown);
      const records: Record<string, unknown>[] = Array.isArray(parsed)
        ? parsed.filter(isRecord)
        : isRecord(parsed) ? [parsed] : [];
      const terminal = [...records].reverse().find(isTerminalResult)
        ?? [...records].reverse().find((item) => item.is_error === true);
      if (terminal) {
        for (const key of ["result", "response", "error", "message", "error_details", "subtype"]) {
          const value = terminal[key];
          if (typeof value === "string") fields.push(value);
          else if (value && typeof value === "object") fields.push(JSON.stringify(value));
        }
      } else if (isRecord(parsed)) {
        for (const key of ["error", "message", "error_details"]) {
          const value = parsed[key];
          if (typeof value === "string") fields.push(value);
        }
      }
    } catch {
      // A malformed frame is an unknown CLI failure; never surface its contents.
    }
  }
  const detail = fields.join(" ").toLowerCase();
  return classifyFailureText(detail);
}

export function classifyDshFailure(stdout: string, stderr: string): CodeBuddyFailureKind {
  const clean = `${stdout}\n${stderr}`.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").slice(-64 * 1024);
  const fields = [clean];
  for (const line of clean.split(/\r?\n/)) {
    const start = line.indexOf("{");
    if (start < 0) continue;
    try {
      const value = JSON.parse(line.slice(start)) as unknown;
      collectErrorFields(value, fields, 0);
    } catch {
      // DSH diagnostics are often plain text; keep scanning structured lines.
    }
  }
  return classifyFailureText(fields.join(" ").toLowerCase());
}

function collectErrorFields(value: unknown, fields: string[], depth: number): void {
  if (depth > 4 || !value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value.slice(-20)) collectErrorFields(item, fields, depth + 1);
    return;
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (/^(code|type|message|error|status|detail|subtype)$/i.test(key)) {
      if (typeof child === "string" || typeof child === "number") fields.push(String(child));
      else if (child && typeof child === "object") collectErrorFields(child, fields, depth + 1);
    }
  }
}

function classifyFailureText(detail: string): CodeBuddyFailureKind {
  const normalized = detail.replace(/[_-]+/g, " ");
  if (/\bauth\b|\bauthentication\b|\bcredential\b|\bhttp\s*(401|403)\b|\b(401|403)\s+(?:unauthori[sz]ed|forbidden|invalid)\b|unauthori[sz]ed|login required|not logged in|sign in to deepseek|account sign in required|account token invalid|invalid api key|invalid token|未登录|认证失败/.test(normalized)) return "authentication";
  if (/\brate\s*limit\b|\bquota\b|\bcredit\b|\bbilling\b|\bhttp\s*(402|429)\b|\b(402|429)\s+(?:payment|required|too many|rate|quota)\b|account quota exceeded|限流|额度|配额/.test(normalized)) return "rate-limited";
  if (/\btimeout\b|\btimed out\b|\bdeadline exceeded\b|\betimedout\b|请求超时|超时/.test(normalized)) return "timeout";
  return "unknown";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isTerminalResult(value: unknown): value is Record<string, unknown> & { type: "result" | "system" } {
  if (!isRecord(value)) return false;
  return value.type === "result" || (value.type === "system" && value.subtype === "result");
}

function terminalText(value: Record<string, unknown> | undefined): string {
  if (!value) throw new CodeBuddyCliOutputError("CodeBuddy CLI 没有返回最终结果，未将中间事件转发到 Bot。");
  if (value.is_error !== false || value.subtype !== "success" || value.error !== undefined) {
    throw new CodeBuddyCliOutputError("CodeBuddy CLI 执行失败；未将错误事件转发到 Bot。");
  }
  const result = typeof value.result === "string"
    ? value.result
    : typeof value.response === "string" ? value.response : "";
  const clean = result.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "").trim();
  if (!clean) throw new CodeBuddyCliOutputError("CodeBuddy CLI 最终回复为空。");
  return clean;
}
