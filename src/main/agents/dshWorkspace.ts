import { app } from "electron";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";

export const DSH_WORKSPACE_CONFLICT_CODE = "EDSHWORKSPACE";
const DSH_WORKSPACE_DIRECTORY = join("agent-workspaces", "dsh");

export class DshWorkspaceConflictError extends Error {
  readonly code = DSH_WORKSPACE_CONFLICT_CODE;

  constructor() {
    super("DSH 工作目录包含 Windows 临时目录，请为 DSH 选择更窄的项目目录后重试。");
    this.name = "DshWorkspaceConflictError";
  }
}

function canonicalPath(input: string): string {
  const absolute = resolve(input);
  if (existsSync(absolute)) return realpathSync.native(absolute);

  const suffix: string[] = [];
  let existing = absolute;
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) break;
    suffix.unshift(basename(existing));
    existing = parent;
  }
  const canonicalParent = existsSync(existing) ? realpathSync.native(existing) : resolve(existing);
  return resolve(canonicalParent, ...suffix);
}

function containsDirectory(root: string, candidate: string): boolean {
  const relation = relative(root, candidate);
  return relation === "" || (!isAbsolute(relation) && relation !== ".." && !relation.startsWith(".." + sep));
}

/**
 * Keep DSH's Windows workspace separate from the ambient temp root, which the
 * headless Windows ACL sandbox requires to be outside the writable workspace.
 * Explicit per-Agent and channel workspaces remain authoritative.
 */
export function resolveDshWorkingDirectory(options: {
  agentWorkingDirectory?: string;
  globalWorkspace?: string;
  fallbackDirectory: string;
}): string {
  const configured = options.agentWorkingDirectory?.trim() || options.globalWorkspace?.trim() || "";
  let workspace = configured;
  if (!workspace && process.platform === "win32") {
    workspace = join(app.getPath("userData"), DSH_WORKSPACE_DIRECTORY);
    mkdirSync(workspace, { recursive: true });
  }
  if (!workspace) workspace = options.fallbackDirectory;

  if (process.platform === "win32") {
    const canonicalWorkspace = canonicalPath(workspace);
    const canonicalTempRoot = canonicalPath(tmpdir());
    if (containsDirectory(canonicalWorkspace, canonicalTempRoot)) throw new DshWorkspaceConflictError();
  }
  return workspace;
}
