import assert from "node:assert/strict";
import { collectBotStatusIdentifiers, presentBotStatusDetail } from "../botStatusPresentation";

const knownIds = collectBotStatusIdentifiers([
  "  cli.a+b  ",
  "client[one]",
  "cli.a+b",
  "",
  undefined,
]);

assert.deepEqual(knownIds, ["client[one]", "cli.a+b"]);
assert.equal(presentBotStatusDetail("已连接 · AppID cli.a+b", knownIds, "connected"), "已连接");
assert.equal(presentBotStatusDetail("已连接 · Client ID client[one]", knownIds, "connected"), "已连接");
assert.equal(presentBotStatusDetail("已连接（Bot: acct-9）", ["acct-9"], "connected"), "已连接");
assert.equal(
  presentBotStatusDetail("已连接（Bot: acct-9），会话上下文已失效", ["acct-9"], "connected"),
  "已连接（Bot: ***），会话上下文已失效",
);
assert.equal(
  presentBotStatusDetail("已连接 · AppID cli.a+b · 网络警告", knownIds, "connected"),
  "已连接 · AppID *** · 网络警告",
);

const warning = "连接异常：cli.a+b 重试；client[one] 未通过校验；再次检查 cli.a+b";
assert.equal(
  presentBotStatusDetail(warning, knownIds, "reconnecting"),
  "连接异常：*** 重试；*** 未通过校验；再次检查 ***",
);
assert.equal(
  presentBotStatusDetail("配置失败：secret-safe text", knownIds, "failed"),
  "配置失败：secret-safe text",
);

console.log("Bot status presentation tests passed.");
