import type { AgentConfig } from "./types";

export type ManagedCliAdapter = "dsh" | "codebuddy" | null;

/** Shared identity rule for every production entry point that invokes a local CLI. */
export function managedCliAdapter(config: Pick<AgentConfig, "sourceApp" | "command">): ManagedCliAdapter {
  if (config.sourceApp === "dsh" || config.sourceApp === "workbuddy") {
    return config.sourceApp === "dsh" ? "dsh" : "codebuddy";
  }
  const command = config.command.trim().split(/[\\/]/).pop()?.replace(/\.(?:cmd|bat|exe|ps1)$/i, "").toLowerCase();
  if (command === "dsh") return "dsh";
  if (command === "codebuddy" || command === "cbc" || command === "workbuddy") return "codebuddy";
  return null;
}
