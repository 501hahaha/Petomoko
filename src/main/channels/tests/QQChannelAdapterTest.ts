import { strict as assert } from "node:assert";
import {
  MAX_QUOTED_TEXT_LENGTH,
  normalizeQQInboundMessage,
} from "../QQChannelAdapter";
import { agentFailureFeedback, classifyAgentFailure } from "../agentFailureFeedback";
import { shouldInvokeRealtimeBiliPlugin, shouldUseRealtimeChat } from "../../wechat/realtimeChatPolicy";

function testRealtimeChatRoutingPolicy(): void {
  assert.equal(shouldUseRealtimeChat(false, "qq", "你好"), false, "the global preference defaults off");
  assert.equal(shouldUseRealtimeChat(true, "qq", "你好"), true);
  assert.equal(shouldUseRealtimeChat(true, "wechat", "你好"), true);
  assert.equal(shouldUseRealtimeChat(true, "feishu", "你好"), false, "other Bot channels are unchanged");
  assert.equal(shouldUseRealtimeChat(true, "qq", "查看 Codex 当前任务状态"), false, "explicit status controls keep their route");
  assert.equal(shouldUseRealtimeChat(true, "wechat", "帮我打开浏览器"), false, "tool-specific tasks keep their route");
  assert.equal(shouldUseRealtimeChat(true, "qq", "看看屏幕"), false, "screen viewing keeps the media-capable route");
  assert.equal(shouldUseRealtimeChat(true, "wechat", "画面发我啊"), false, "screenshot delivery keeps the media-capable route");
  assert.equal(shouldUseRealtimeChat(true, "qq", "放一下画面"), false, "showing the screen keeps the media-capable route");
  assert.equal(shouldUseRealtimeChat(true, "wechat", "发我一张截图"), false, "image requests keep the media-capable route");
  assert.equal(shouldUseRealtimeChat(true, "qq", "帮我搜 B 站视频", false, true), true, "explicit Bili requests use the quiet final-reply path");
  assert.equal(shouldInvokeRealtimeBiliPlugin(true, "wechat", "direct"), true);
  assert.equal(shouldInvokeRealtimeBiliPlugin(true, "qq", "direct"), true);
  assert.equal(shouldInvokeRealtimeBiliPlugin(true, "qq", "group"), false, "QQ plugin access is direct-chat only");
  assert.equal(shouldInvokeRealtimeBiliPlugin(true, "feishu", "direct"), false);
}

function testPlainMessage(): void {
  const result = normalizeQQInboundMessage({ content: "  hello  " });
  assert.deepEqual(result, {
    text: "hello",
    hasQuote: false,
    shouldEmit: true,
  });
}

function testOrdinaryMsgElementsAreNotAQuote(): void {
  const result = normalizeQQInboundMessage({
    content: "普通正文",
    msgElements: [{ content: "普通消息元素" }],
  });
  assert.equal(result.text, "普通正文");
  assert.equal(result.hasQuote, false);
  assert.equal(result.quotedText, undefined);
  assert.equal(result.shouldEmit, true);
}

function testMessageWithBodyAndQuote(): void {
  const result = normalizeQQInboundMessage({
    content: "执行这个",
    refMsgIdx: "42",
    msgType: 103,
    msgElements: [{ content: "任务完成\u0000\n" }],
  });
  assert.equal(result.text, "执行这个");
  assert.equal(result.quotedText, "任务完成");
  assert.equal(result.hasQuote, true);
  assert.equal(result.shouldEmit, true);
}

function testQuoteWithRefMsgIdxOnly(): void {
  const result = normalizeQQInboundMessage({
    content: "正文引用",
    refMsgIdx: "44",
    msgElements: [{ content: "仅有引用索引" }],
  });
  assert.equal(result.quotedText, "仅有引用索引");
  assert.equal(result.hasQuote, true);
  assert.equal(result.shouldEmit, true);
}

function testQuoteWithMsgTypeOnly(): void {
  const result = normalizeQQInboundMessage({
    content: "正文引用",
    msgType: 103,
    msgElements: [{ content: "仅有引用类型" }],
  });
  assert.equal(result.quotedText, "仅有引用类型");
  assert.equal(result.hasQuote, true);
  assert.equal(result.shouldEmit, true);
}

function testQuoteOnlyMessage(): void {
  const result = normalizeQQInboundMessage({
    content: "",
    refMsgIdx: "43",
    msgType: 103,
    msgElements: [{ content: "请查看这条任务通知" }],
  });
  assert.equal(result.text, "");
  assert.equal(result.quotedText, "请查看这条任务通知");
  assert.equal(result.shouldEmit, true);
}

function testEmptyMessageIsDropped(): void {
  const result = normalizeQQInboundMessage({ content: "\t\n" });
  assert.equal(result.hasQuote, false);
  assert.equal(result.quotedText, undefined);
  assert.equal(result.shouldEmit, false);
}

function testQuoteBoundaryAndControlCharacters(): void {
  const result = normalizeQQInboundMessage({
    content: "正文",
    msgType: 103,
    msgElements: [{ content: `\u0000${"x".repeat(MAX_QUOTED_TEXT_LENGTH + 80)}\u007F` }],
  });
  assert.equal(result.quotedText?.length, MAX_QUOTED_TEXT_LENGTH);
  assert.doesNotMatch(result.quotedText ?? "", /[\u0000-\u001F\u007F-\u009F]/);
  assert.equal(result.shouldEmit, true);
}

function codedFailure(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

function testAgentFailureFeedbackCategories(): void {
  assert.equal(classifyAgentFailure(codedFailure("EAGENTTIMEOUT", "timed out")), "timeout");
  assert.match(agentFailureFeedback(codedFailure("ETIMEDOUT", "Agent CLI timed out")), /超时.*拆分任务/);
  assert.equal(classifyAgentFailure(codedFailure("EAGENTAUTH", "authentication unavailable")), "authentication");
  assert.match(agentFailureFeedback(codedFailure("EAGENTAUTH", "secret token")), /重新登录/);
  assert.equal(classifyAgentFailure(codedFailure("EAGENTQUOTA", "rate limited")), "quota");
  assert.match(agentFailureFeedback(codedFailure("EAGENTQUOTA", "private response")), /额度或速率/);
  assert.equal(classifyAgentFailure(codedFailure("EOUTPUT", "large output")), "output-limit");
  assert.match(agentFailureFeedback(new Error("opaque provider response")), /未能生成可用回复/);
  assert.doesNotMatch(agentFailureFeedback(new Error("secret token C:\\Users\\private\\auth.json")), /secret|C:\\Users/);
}

export function runQQInboundSelfTest(): void {
  testRealtimeChatRoutingPolicy();
  testPlainMessage();
  testOrdinaryMsgElementsAreNotAQuote();
  testMessageWithBodyAndQuote();
  testQuoteWithRefMsgIdxOnly();
  testQuoteWithMsgTypeOnly();
  testQuoteOnlyMessage();
  testEmptyMessageIsDropped();
  testQuoteBoundaryAndControlCharacters();
  testAgentFailureFeedbackCategories();
}

if (require.main === module) {
  runQQInboundSelfTest();
  console.log("QQ inbound self-test passed");
}
