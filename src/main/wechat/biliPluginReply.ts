import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { runAgentCommand } from "../agents/cliRuntime";
import { normalizeSafeText } from "../agents/orchestrationTypes";

const BVID = /^BV[A-Za-z0-9]{10}$/;
const DESKTOP_PLUGIN = "dsh-bili-scroll";
const SUPPORTED_PLUGIN_VERSION = "2.5.3";

type BilibiliRequest =
  | { kind: "video"; bvid: string }
  | { kind: "search"; keyword: string };

type BilibiliItem = { bvid: string; title: string; author: string };
type BilibiliResult =
  | { kind: "video"; video: BilibiliItem; description: string; excerpt: string }
  | { kind: "search"; videos: BilibiliItem[] }
  | { kind: "login" }
  | { kind: "failed" };

export function readBilibiliRequest(text: string): BilibiliRequest | null {
  const input = text.trim();
  const link = input.match(/(?:^|[\s：:（(])https?:\/\/(?:www\.)?bilibili\.com\/video\/(BV[A-Za-z0-9]{10})(?=$|[\s/?#，。！、)）])/iu);
  const id = input.match(/(?:^|[^A-Za-z0-9])(BV[A-Za-z0-9]{10})(?![A-Za-z0-9])/iu);
  const explicitVideoRequest = /^BV[A-Za-z0-9]{10}$/iu.test(input) || /看|总结|分析|介绍|讲讲|字幕/u.test(input);
  const bvid = link?.[1] ?? (explicitVideoRequest ? id?.[1] : undefined);
  if (bvid) return { kind: "video", bvid: "BV" + bvid.slice(2) };

  const search = input.match(/^(?:(?:帮我|请)\s*)?(?:刷(?:一轮|一下)?\s*B\s*站|(?:搜索|搜(?:一下)?|找(?:一下)?)\s*B\s*站(?:视频)?|(?:在\s*)?B\s*站(?:上)?\s*(?:搜索|搜|找))\s*[:：]?\s*(.*)$/iu);
  return search ? { kind: "search", keyword: search[1].trim().slice(0, 80) } : null;
}

// Use the installed plugin's own MCP environment and credential handling. Only
// fixed read tools are exposed to this client, independent of the Bot Agent.
const MCP_CLIENT = String.raw`
import asyncio
import json
import sys

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


class LoginRequired(Exception):
    pass


def text_field(data, key, limit):
    value = data.get(key, "")
    return value[:limit] if isinstance(value, str) else ""


def video_fields(data):
    return {
        "bvid": text_field(data, "bvid", 12),
        "title": text_field(data, "title", 120),
        "author": text_field(data, "author", 48),
    }


async def call(session, name, arguments):
    result = await session.call_tool(name, arguments)
    text = "".join(getattr(item, "text", "") for item in result.content)
    if result.isError:
        if any(marker in text for marker in ("未登录B站", "扫码登录", "账号未登录")):
            raise LoginRequired()
        raise ValueError("Plugin returned an error")
    data = json.loads(text)
    if not isinstance(data, dict) or data.get("error"):
        raise ValueError("Invalid plugin result")
    return data


async def run(request):
    search = request["kind"] == "search"
    tools = {"bili_search"} if search else {"bili_video_info", "bili_subtitle"}
    server = StdioServerParameters(
        command=sys.executable,
        args=["-X", "utf8", "-I", sys.argv[1]],
        env={"BILI_MCP_TOOLS": ",".join(sorted(tools))},
    )
    async with stdio_client(server) as (reader, writer):
        async with ClientSession(reader, writer) as session:
            await session.initialize()
            registered = await session.list_tools()
            if registered.nextCursor or {tool.name for tool in registered.tools} != tools:
                raise ValueError("Unexpected plugin tool registry")
            try:
                if search:
                    result = await call(session, "bili_search", {"keyword": request["keyword"], "num": 3})
                    return {"kind": "search", "videos": [video_fields(item) for item in result["videos"][:3]]}
                arguments = {"bvid": request["bvid"]}
                result = await call(session, "bili_video_info", arguments)
            except LoginRequired:
                return {"kind": "login"}
            video = video_fields(result)
            if video["bvid"] != request["bvid"] or not video["title"]:
                raise ValueError("Missing or mismatched video")
            try:
                subtitles = await call(session, "bili_subtitle", arguments)
                excerpt = " ".join(text_field(subtitles, "text", 80).split())
            except (LoginRequired, ValueError):
                excerpt = ""
            return {
                "kind": "video",
                "video": video,
                "description": text_field(result, "description", 180),
                "excerpt": excerpt,
            }


try:
    request = json.load(sys.stdin)
    answer = asyncio.run(asyncio.wait_for(run(request), timeout=24))
except Exception:
    answer = {"kind": "failed"}
print(json.dumps(answer, ensure_ascii=True))
`;

async function getInstalledPlugin(): Promise<{ python: string; server: string } | null> {
  const configuredHome = process.env.DSH_HOME?.trim();
  const home = configuredHome
    ? configuredHome.startsWith("~/") || configuredHome.startsWith("~\\")
      ? join(homedir(), configuredHome.slice(2))
      : configuredHome
    : join(homedir(), ".dsh");
  if (!isAbsolute(home)) return null;
  const profile = join(home, "profiles", "desktop");
  const packageRoot = join(profile, "node_modules", DESKTOP_PLUGIN);
  const stateDir = join(home, "bili-duty");
  const server = join(stateDir, "mcp_server.py");
  const python = process.platform === "win32"
    ? join(stateDir, ".venv", "Scripts", "python.exe")
    : join(stateDir, ".venv", "bin", "python");
  const [profileManifest, pluginManifest, shippedServer, liveServer] = await Promise.all([
    readFile(join(profile, "package.json"), "utf8"),
    readFile(join(packageRoot, "package.json"), "utf8"),
    readFile(join(packageRoot, "vendor", "bilibili-mcp", "mcp_server.py")),
    readFile(server),
  ]);
  const bundles: unknown = JSON.parse(profileManifest).dsh?.profile?.bundles;
  const plugin = JSON.parse(pluginManifest);
  if (!Array.isArray(bundles) || !bundles.includes(DESKTOP_PLUGIN) || plugin.name !== DESKTOP_PLUGIN
    || plugin.version !== SUPPORTED_PLUGIN_VERSION || !liveServer.equals(shippedServer)) return null;
  return { python, server };
}

function videoLabel(video: BilibiliItem): string {
  const title = normalizeSafeText(video?.title, 100);
  if (!title || typeof video?.bvid !== "string" || !BVID.test(video.bvid)) return "";
  const author = normalizeSafeText(video.author, 40);
  const heading = author ? `${title} · ${author}` : title;
  return `${heading}\nhttps://www.bilibili.com/video/${video.bvid}`;
}

export function formatBilibiliResult(result: BilibiliResult): string {
  const failed = "这次没能从「刷B站」读取视频，可以稍后再试。";
  if (result?.kind === "login") return "要看这条视频，先在 DeepSeek Harness 的「刷B站」里扫码登录。";
  if (result?.kind === "search" && Array.isArray(result.videos)) {
    const items = result.videos.slice(0, 3).map(videoLabel).filter(Boolean);
    return items.length ? items.join("\n\n") : "这次没找到匹配的 B 站视频，可以换个关键词。";
  }
  if (result?.kind === "video") {
    const label = videoLabel(result.video);
    if (!label) return failed;
    const description = normalizeSafeText(result.description, 180);
    const excerpt = normalizeSafeText(result.excerpt, 80);
    return [label, description, excerpt ? `字幕片段：${excerpt}` : "这次没有读到字幕。"].filter(Boolean).join("\n");
  }
  return failed;
}

export async function replyToBilibiliRequest(text: string): Promise<string | null> {
  const request = readBilibiliRequest(text);
  if (!request) return null;
  if (request.kind === "search" && !request.keyword) return "你想找哪类视频？发我「刷B站 加上关键词」就行。";
  const runtime = await getInstalledPlugin().catch(() => null);
  if (!runtime) return "「刷B站」还没准备好。请在 DeepSeek Harness 确认插件 2.5.3 已安装并完成初始化。";
  try {
    const { stdout } = await runAgentCommand({ file: runtime.python, prefixArgs: [] },
      ["-X", "utf8", "-I", "-c", MCP_CLIENT, runtime.server], {
        timeoutMs: 30_000,
        maxOutputBytes: 8_192,
        maxStderrBytes: 4_096,
        stdinText: JSON.stringify(request),
      });
    return formatBilibiliResult(JSON.parse(stdout) as BilibiliResult);
  } catch {
    return formatBilibiliResult({ kind: "failed" });
  }
}
