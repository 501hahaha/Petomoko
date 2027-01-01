export type AgentFailureKind = "quota" | "authentication" | "configuration" | "timeout" | "output-limit" | "startup" | "unavailable";

export function classifyAgentFailure(error: unknown): AgentFailureKind {
  const value = error instanceof Error ? error : null;
  const code = value && "code" in value ? String((value as NodeJS.ErrnoException).code ?? "").toUpperCase() : "";
  const detail = (value?.message ?? String(error)).toLowerCase();
  if (["EDSHWORKSPACE", "ECODEBUDDYCONFIG", "EDSHCUSTOMPATCH", "EDSHMODEL", "ENOENT", "EINVAL"].includes(code)
    || /not found|not recognized|invalid config|configuration|配置无效|找不到.*命令/.test(detail)) return "configuration";
  if (code === "EAGENTAUTH" || /401|403|unauthori[sz]ed|forbidden|login required|未登录|认证不可用|认证失败|登录凭据|重新登录/.test(detail)) return "authentication";
  if (code === "EAGENTQUOTA" || /429|quota exhausted|rate limit|配额|额度/.test(detail)) return "quota";
  if (["EAGENTTIMEOUT", "ETIMEDOUT", "TIMEOUT"].includes(code) || /timed out|timeout|请求超时|超时/.test(detail)) return "timeout";
  if (["EOUTPUT", "EOUTPUTLIMIT"].includes(code)) return "output-limit";
  if (code === "ECONNREFUSED" || /agent (?:is )?(?:starting|not ready)|runtime (?:is )?(?:starting|not ready)|service (?:is )?(?:starting|not ready|temporarily unavailable)|仍在启动|尚未就绪|正在初始化|暂时无法连接/.test(detail)) return "startup";
  return "unavailable";
}

export function agentFailureFeedback(error: unknown): string {
  const errorCode = error instanceof Error && "code" in error ? String((error as NodeJS.ErrnoException).code ?? "") : "";
  if (errorCode === "EDSHWORKSPACE") {
    return "DeepSeek Harness 的工作目录与 Windows 临时目录冲突，安全 shell 未启动。请为 DSH 设置独立工作目录后重试。";
  }
  switch (classifyAgentFailure(error)) {
    case "quota": return "Agent 未能回答这条消息：当前额度或速率受限，请切换 Agent 或稍后重试。";
    case "authentication": return "Agent 未能回答这条消息：登录或认证不可用，请在本机 Agent 中重新登录后重试。";
    case "configuration": return "Agent 未能回答这条消息：命令或配置无效，请检查 Agent 设置和诊断结果后重试。";
    case "timeout": return "Agent 请求超时，本次未完成。请稍后重试或拆分任务；若重复发生，请检查 Agent 的网络和运行状态。";
    case "output-limit": return "Agent 输出超过处理上限，本次未完成。请拆分任务或缩短输出要求后重试。";
    case "startup": return "Agent 尚未就绪，本次未完成。请稍后重试；若持续发生，请检查 Agent 是否已启动。";
    default: return "Agent 未能生成可用回复，本次未完成。请稍后重试；若重复发生，请检查所选 Agent 的命令和运行状态。";
  }
}
