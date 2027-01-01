import type { AgentConfig } from "./types";
import { managedCliAdapter } from "./cliIdentity";

export function parseCommandArgs(value: string): string[] {
  const args: string[] = [];
  const matcher = /"([^"]*)"|'([^']*)'|([^\s]+)/g;
  for (const match of value.matchAll(matcher)) {
    args.push(match[1] ?? match[2] ?? match[3] ?? "");
  }
  // Empty quoted values are meaningful CLI arguments (for example, CodeBuddy
  // uses `--tools ""` to disable all built-in tools).
  return args;
}

/**
 * Configured arguments that a `--version` probe may reuse. They are task
 * arguments, not version flags: DSH starts with its headless subcommand and
 * CodeBuddy CLI with print mode, so neither belongs in a version probe.
 */
export function versionProbeArgs(config: Pick<AgentConfig, "args" | "sourceApp" | "command">): string[] {
  if (managedCliAdapter(config)) return [];
  const args = parseCommandArgs(config.args);
  return args[args.length - 1] === "-" ? args.slice(0, -1) : args;
}
