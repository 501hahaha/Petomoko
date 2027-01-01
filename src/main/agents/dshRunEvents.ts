export type DshRunProgressStatus = "starting" | "thinking" | "tool" | "waiting" | "response-ready" | "failed";

export type DshRunProgressListener = (status: DshRunProgressStatus, detail: string) => void;

export interface DshTurnEndReason {
  kind?: string;
  error?: {
    message?: string;
    code?: string;
  };
}

export interface DshRunProjectionState {
  sessionId?: string;
  cwd?: string;
  turn: number;
  step: number;
  toolCalls: number;
  finalText: string;
  endReason: DshTurnEndReason | null;
  sawFinal: boolean;
}

/**
 * Insert DSH's machine-readable event flag before the positional task/stdin
 * marker. `dsh headless --json -` is the supported form; appending after `-`
 * would turn the flag into task text.
 */
export function withDshJsonFlag(args: readonly string[]): string[] {
  const stdinIndex = args.lastIndexOf("-");
  const beforeTask = stdinIndex >= 0 ? args.slice(0, stdinIndex) : args;
  if (beforeTask.includes("--json")) return [...args];
  if (stdinIndex >= 0) return [...args.slice(0, stdinIndex), "--json", ...args.slice(stdinIndex)];
  // No stdin marker: append so launcher-owned flags (--profile/--patch) stay
  // before this app-owned flag. Inserting after `headless` would make the
  // launcher stop before a trailing account patch and treat it as task text.
  return [...args, "--json"];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown, maxLength: number): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, maxLength) : "";
}

function safeToolName(value: unknown): string {
  const name = text(value, 40);
  return /^[A-Za-z0-9._:-]+$/.test(name) ? name : "工具";
}

/**
 * Projects DSH `--json` run events into bounded progress updates and the final
 * answer. Reasoning and assistant text stay out of progress details; only the
 * terminal `final` text is returned to the Agent reply path.
 */
export function createDshRunProjection(onProgress?: DshRunProgressListener): {
  state: DshRunProjectionState;
  handleLine: (line: string) => void;
} {
  const state: DshRunProjectionState = {
    turn: 0,
    step: 0,
    toolCalls: 0,
    finalText: "",
    endReason: null,
    sawFinal: false,
  };

  const handleLine = (line: string): void => {
    if (!line.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(parsed)) return;
    const event = parsed;
    switch (text(event.type, 32)) {
      case "session": {
        const sessionId = text(event.sessionId, 120);
        const cwd = text(event.cwd, 500);
        if (sessionId) state.sessionId = sessionId;
        if (cwd) state.cwd = cwd;
        return;
      }
      case "status": {
        const phase = text(event.phase, 32);
        const turn = Number(event.turn);
        const step = Number(event.step);
        if (Number.isFinite(turn) && turn > 0) state.turn = Math.floor(turn);
        if (Number.isFinite(step) && step > 0) state.step = Math.floor(step);
        if (phase === "turn_start") {
          onProgress?.("thinking", `第 ${state.turn || 1} 轮已开始`);
        } else if (phase === "step_start") {
          onProgress?.("thinking", `第 ${state.turn || 1} 轮 · 第 ${state.step || 1} 步`);
        } else if (phase === "turn_end") {
          const reason = isRecord(event.reason) ? event.reason : null;
          const kind = text(reason?.kind, 32);
          const error = isRecord(reason?.error) ? reason.error : null;
          state.endReason = {
            ...(kind ? { kind } : {}),
            ...(error
              ? {
                error: {
                  ...(text(error.message, 500) ? { message: text(error.message, 500) } : {}),
                  ...(text(error.code, 120) ? { code: text(error.code, 120) } : {}),
                },
              }
              : {}),
          };
          if (kind && kind !== "completed") onProgress?.("waiting", "DeepSeek Harness 本轮未正常结束");
        }
        return;
      }
      case "tool_call": {
        state.toolCalls += 1;
        onProgress?.("tool", `调用工具 ${safeToolName(event.tool)}`);
        return;
      }
      case "tool_result": {
        const status = text(event.status, 24);
        onProgress?.("tool", status === "error" ? "工具执行失败" : "工具执行完成");
        return;
      }
      case "final": {
        state.sawFinal = true;
        state.finalText = typeof event.text === "string" ? event.text : "";
        onProgress?.("response-ready", "DeepSeek Harness 已生成回复，正在准备发送…");
        return;
      }
      default:
        return;
    }
  };

  return { state, handleLine };
}

/** Combine a recorded turn failure for classification without exposing raw output. */
export function dshRunFailureText(state: DshRunProjectionState): string {
  if (!state.endReason) return "";
  return [
    state.endReason.kind,
    state.endReason.error?.code,
    state.endReason.error?.message,
  ].filter((value): value is string => Boolean(value?.trim())).join(" ");
}
