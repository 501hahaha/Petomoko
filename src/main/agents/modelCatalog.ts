import type { AgentConfig, AgentModelOption } from "../../agents/types";
import { agentModelOptionId, normalizeAgentModelOptions } from "../../agents/types";
import { runAgentCommand, resolveAgentCommand } from "./cliRuntime";
import { managedCliAdapter } from "./agentCliIdentity";

const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const MODEL_HELP_TIMEOUT_MS = 8_000;
const MODEL_HELP_MAX_BYTES = 256 * 1024;

export function isSafeAgentModelId(value: string): boolean {
  return value.length <= 160 && MODEL_ID_PATTERN.test(value);
}

function option(config: AgentConfig, modelId: string, displayName: string, source: AgentModelOption["source"]): AgentModelOption {
  return {
    id: agentModelOptionId(config.id, modelId),
    modelId,
    displayName: displayName.slice(0, 180),
    source,
    isCurrentCcSwitch: false,
    selected: false,
    lastSeenAt: Date.now(),
  };
}

function parseCodeBuddyModelHelp(help: string, config: AgentConfig): AgentModelOption[] {
  const line = help.split(/\r?\n/).find((item) => /--model\s+<model>/i.test(item) && /currently supported:/i.test(item));
  const match = line?.match(/currently supported:\s*\(([^)]*)\)/i);
  if (!match) return [];
  return [...new Set(match[1].split(",").map((value) => value.trim()).filter(isSafeAgentModelId))]
    .map((modelId) => option(config, modelId, modelId, "cli-help"));
}

async function codeBuddyModelOptions(config: AgentConfig): Promise<AgentModelOption[]> {
  if (!config.command.trim()) return [];
  try {
    const target = await resolveAgentCommand(config.command);
    const result = await runAgentCommand(target, ["--help"], {
      timeoutMs: MODEL_HELP_TIMEOUT_MS,
      maxOutputBytes: MODEL_HELP_MAX_BYTES,
      outputGraceMs: 120,
    });
    return parseCodeBuddyModelHelp(result.stdout + "\n" + result.stderr, config);
  } catch {
    // A missing/unsupported CLI leaves the manual model field available.
    return [];
  }
}

export async function discoverAgentModelOptions(config: AgentConfig): Promise<AgentModelOption[]> {
  const existing: AgentModelOption[] = [...(config.modelOptions ?? [])];
  if (config.model) existing.push(option(config, config.model, config.model, "local-config"));
  for (const model of config.ccSwitchCurrentConfig?.availableModels ?? []) {
    if (model.modelId) existing.push(option(config, model.modelId, model.displayName, "cc-switch-catalog"));
  }
  const adapter = managedCliAdapter(config);
  let discovered: AgentModelOption[] = [];
  if (adapter === "dsh") {
    // Verified in the installed DSH 0.2.0-rc.2 provider bundle. These are
    // defaults, not proof that the signed-in account can use either model.
    discovered = [
      option(config, "deepseek-flash", "DeepSeek-V41-Flash (Harness 默认)", "dsh-default"),
      option(config, "deepseek-v4-pro", "DeepSeek-V4-Pro (Harness 默认)", "dsh-default"),
    ];
  } else if (adapter === "codebuddy") {
    discovered = await codeBuddyModelOptions(config);
  }
  return normalizeAgentModelOptions([...discovered, ...existing], config.id);
}
