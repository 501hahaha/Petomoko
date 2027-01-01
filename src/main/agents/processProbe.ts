import type { AgentConfig } from "../../agents/types";
import { versionProbeArgs } from "../../agents/command";
import type { PetPerceptionAgentSummary } from "../pet/perceptionTypes";
import { resolveAgentCommand, runVersionProbe } from "./cliRuntime";

export { resolveAgentCommand, runVersionProbe } from "./cliRuntime";

const PROBE_TIMEOUT_MS = 3_500;

function isCommandMissing(error: unknown): boolean {
  const candidate = error as NodeJS.ErrnoException & { stderr?: string };
  if (candidate.code === "ENOENT") return true;
  const detail = (candidate.message ?? "") + " " + (candidate.stderr ?? "");
  return /not recognized|not found|cannot find|unsupported.*shim/i.test(detail);
}

/** Read-only, bounded executable availability check for visible enabled Agents. */
export async function probeAgentRuntime(configs: AgentConfig[]): Promise<
  Record<string, PetPerceptionAgentSummary["runtime"]>
> {
  const result: Record<string, PetPerceptionAgentSummary["runtime"]> = {};
  await Promise.all(configs.map(async (config) => {
    if (!config.command.trim()) {
      result[config.id] = "unknown";
      return;
    }
    try {
      const target = await resolveAgentCommand(config.command);
      await runVersionProbe(target, [...versionProbeArgs(config), "--version"], {
        cwd: config.workingDirectory || undefined,
        timeoutMs: PROBE_TIMEOUT_MS,
      });
      result[config.id] = "online";
    } catch (error) {
      result[config.id] = isCommandMissing(error) ? "offline" : "unknown";
    }
  }));
  return result;
}
