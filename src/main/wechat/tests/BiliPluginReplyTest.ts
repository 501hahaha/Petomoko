import assert from "node:assert/strict";
import { mkdtemp, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatBilibiliResult, readBilibiliRequest, replyToBilibiliRequest } from "../biliPluginReply";

const bvid = "BV1d8pU6xEZX";

async function main(): Promise<void> {
  assert.equal(readBilibiliRequest("今天好累，聊会儿"), null);
  assert.equal(readBilibiliRequest("不要刷B站"), null);
  assert.deepEqual(readBilibiliRequest("帮我刷B站：电子设计"), { kind: "search", keyword: "电子设计" });
  assert.deepEqual(readBilibiliRequest("帮我在 B 站搜 桌宠"), { kind: "search", keyword: "桌宠" });
  assert.deepEqual(readBilibiliRequest("刷B站 " + "字".repeat(100)), { kind: "search", keyword: "字".repeat(80) });
  assert.deepEqual(readBilibiliRequest("看看 https://www.bilibili.com/video/" + bvid + "/?share=1"), { kind: "video", bvid });
  assert.deepEqual(readBilibiliRequest(bvid), { kind: "video", bvid });
  assert.equal(readBilibiliRequest("https://bilibili.com.example.com/video/" + bvid), null);
  assert.equal(readBilibiliRequest("https://example.com/video/" + bvid), null);

  const sample = { bvid, title: "演示视频", author: "发布者" };
  const description = "机密位置 D:\\private\\data";
  const video = formatBilibiliResult({ kind: "video", video: sample, description, excerpt: "模拟字幕" });
  assert.match(video, /https:\/\/www\.bilibili\.com\/video\/BV1d8pU6xEZX/);
  assert.match(video, /字幕片段：模拟字幕/);
  assert.doesNotMatch(video, /private/);
  assert.match(formatBilibiliResult({ kind: "video", video: sample, description: "", excerpt: "" }), /没有读到字幕/);
  assert.match(formatBilibiliResult({ kind: "search", videos: [] }), /没找到/);
  assert.doesNotMatch(formatBilibiliResult({ kind: "search", videos: [{ ...sample, bvid: "untrusted" }] }), /https/);
  const list = formatBilibiliResult({ kind: "search", videos: Array.from({ length: 5 }, () => sample) });
  assert.equal((list.match(/https:\/\//g) ?? []).length, 3);
  assert.match(formatBilibiliResult({ kind: "login" }), /扫码登录/);

  const originalHome = process.env.DSH_HOME;
  const emptyHome = await mkdtemp(join(tmpdir(), "penguin-bili-reply-test-"));
  process.env.DSH_HOME = emptyHome;
  try {
    assert.equal(await replyToBilibiliRequest("今天好累，聊会儿"), null);
    assert.match(await replyToBilibiliRequest("刷B站") ?? "", /关键词/);
    assert.match(await replyToBilibiliRequest(bvid) ?? "", /还没准备好/);
  } finally {
    if (originalHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = originalHome;
    await rmdir(emptyHome);
  }
}

void main().then(
  () => console.log("Bilibili plugin reply self-test passed"),
  (error) => { console.error(error); process.exitCode = 1; },
);
