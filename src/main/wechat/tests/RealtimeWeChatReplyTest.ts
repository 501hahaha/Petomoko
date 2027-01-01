import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentConfig } from "../../../agents/types";
import { defaultZeroTokenSettings } from "../../../settings/types";
import { WeChatBridge } from "../WeChatBridge";
import { readBilibiliRequest } from "../biliPluginReply";
import type { WeChatEvent } from "../events";
import type { WeChatMessage, WeChatSession } from "../iLinkClient";

export async function checkRealtimeWeChatReply(agent: AgentConfig, root: string): Promise<void> {
  const sent: string[] = [];
  const events: WeChatEvent[] = [];
  let enabled = false;
  let pluginCalls = 0;
  const bridge = new WeChatBridge(() => ({
    agentProvider: agent.provider,
    activeAgentId: agent.id,
    agentConfigs: [agent],
    wechatTokenFile: "",
    wechatEnabled: true,
    wechatAllowedUserIds: [],
    agentPermissionPolicy: "chat-only",
    saveChatHistory: false,
    codexSandboxMode: "read-only",
    petName: "测试企鹅",
    userName: "测试用户",
    screenCaptureDisplayId: "",
    zeroToken: defaultZeroTokenSettings(),
    realtimeChatEnabled: enabled,
    replyToBilibiliRequest: async (text) => {
      if (!readBilibiliRequest(text)) return null;
      pluginCalls += 1;
      return "插件的最终回复";
    },
  }), join(root, "quiet-history.json"), join(root, "quiet-credentials.json"), join(root, "quiet-events.jsonl"));

  const transport = bridge as unknown as {
    session: WeChatSession;
    handleMessage(message: WeChatMessage): Promise<void>;
    sendTextWithContextRecovery(...args: unknown[]): Promise<{ ok: true }>;
  };
  transport.session = { accountId: "fixture-account", userId: "fixture-bot", token: "fixture", baseUrl: "http://127.0.0.1" };
  transport.sendTextWithContextRecovery = async (_session, _from, text) => {
    sent.push(String(text));
    return { ok: true };
  };
  bridge.subscribe((event) => events.push(event));

  async function receive(id: string, text: string): Promise<void> {
    await transport.handleMessage({
      msg_id: id,
      from_user_id: "fixture-user",
      context_token: "fixture-context",
      item_list: [{ type: 1, text_item: { text } }],
    });
    const deadline = Date.now() + 10_000;
    while (bridge.hasPendingReplies && Date.now() < deadline) await delay(20);
    assert.equal(bridge.hasPendingReplies, false);
  }

  const hasAgentStatus = (): boolean => events.some((event) => event.type === "agent-status");

  await receive("fixture-off", "刷B站 桌宠");
  assert.equal(sent.length, 2, "switch off retains the existing acknowledgement and final response");
  assert.equal(hasAgentStatus(), true);
  assert.equal(pluginCalls, 0);

  enabled = true;
  sent.length = 0;
  events.length = 0;
  await receive("fixture-on", "你好");
  assert.deepEqual(sent, ["PENGUIN_AGENT_REPLY_OK"]);
  assert.equal(hasAgentStatus(), false);

  sent.length = 0;
  events.length = 0;
  await receive("fixture-bili", "刷B站 桌宠");
  await receive("fixture-bili", "刷B站 桌宠");
  assert.deepEqual(sent, ["插件的最终回复"], "duplicate inbound video requests send exactly one reply");
  assert.equal(pluginCalls, 1);
  assert.equal(hasAgentStatus(), false);
}
