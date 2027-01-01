import type { BotPlatform } from "../channels/types";

export const REALTIME_CHAT_INSTRUCTION = "请像日常聊天一样自然、简洁地直接回复这条消息。省略处理过程、进度和工作区说明。";

export type RealtimeChatPlatform = Extract<BotPlatform, "qq" | "wechat">;

export function isRealtimeChatPlatform(platform: BotPlatform): platform is RealtimeChatPlatform {
  return platform === "qq" || platform === "wechat";
}

function isExplicitToolOrTaskRequest(text: string): boolean {
  const value = text.trim();
  if (!value) return false;
  return /^(?:\/(?:task|delegate|followup|follow-up|continue|agent|pet|主控|委派|继续)\b|继续(?:任务|执行)|(?:查看|查询|查|看看|汇报|告诉我).{0,12}(?:任务|进度|状态)|(?:任务|Agent|Codex).{0,8}(?:状态|进度|完成)|(?:请|帮我|替我|麻烦你).{0,10}(?:打开|关闭|点击|输入|运行|执行|安装|卸载|修改|编辑|删除|保存|下载|发送|截图|截屏|操作|搜索网页|访问网页)|(?:打开|关闭|点击|输入|运行|执行|安装|卸载|修改|编辑|删除|保存|下载|截图|截屏|网页操作)|(?:看看|看下|看一下|看|瞅瞅|瞄|截|拍|录).{0,8}(?:屏幕|桌面|画面|全屏|截图|截屏|图片|照片)|(?:屏幕|桌面|画面|全屏|截图|截屏|图片|照片).{0,12}(?:发|给|来|放|显示|亮|看|截|拍)|(?:发|放|显示|展示|亮|截|拍).{0,6}(?:屏幕|桌面|画面|全屏|截图|截屏|图片|照片))/iu.test(value);
}

export function shouldUseRealtimeChat(
  enabled: boolean,
  platform: BotPlatform,
  text: string,
  hasExplicitControl = false,
  isExplicitBilibiliRequest = false,
): boolean {
  return enabled
    && isRealtimeChatPlatform(platform)
    && !hasExplicitControl
    && (isExplicitBilibiliRequest || !isExplicitToolOrTaskRequest(text));
}

export function shouldInvokeRealtimeBiliPlugin(
  enabled: boolean,
  platform: BotPlatform,
  conversationType: "direct" | "group",
): boolean {
  if (!enabled) return false;
  if (platform === "wechat") return true;
  return platform === "qq" && conversationType === "direct";
}
