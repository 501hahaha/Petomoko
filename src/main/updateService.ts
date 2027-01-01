import { createHash, verify } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { join } from "node:path";
import type { UpdateAssetSummary, UpdateCheckResult, UpdateDownloadProgress, UpdateDownloadResult } from "./systemTypes";
import { UPDATE_MANIFEST_PUBLIC_KEY_PEM } from "./updateManifestSigningKey";

type UnknownRecord = Record<string, unknown>;
const MAX_MANIFEST_BYTES = 256 * 1024;
const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024;
const UPDATE_REQUEST_TIMEOUT_MS = 8_000;
type VerifiedUpdateAsset = Omit<UpdateAssetSummary, "sizeBytes"> & { kind: "nsis" | "portable"; sizeBytes: number; downloadUrl: string; mirrorUrl: string | null };

function isRecord(value: unknown): value is UnknownRecord {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function safeHttpsUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || url.username || url.password) return null;
    url.hash = "";
    return url.toString().slice(0, 1000);
  } catch {
    return null;
  }
}

function versionParts(value: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(value.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareVersions(left: string, right: string): number {
  const a = versionParts(left);
  const b = versionParts(right);
  if (!a || !b) return 0;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
  }
  return 0;
}

function textArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map((item) => item.trim().slice(0, 240)).slice(0, 5);
}

function parseAssets(value: unknown): VerifiedUpdateAsset[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((candidate) => {
    if (!isRecord(candidate)) return [];
    const kind: VerifiedUpdateAsset["kind"] | null = candidate.kind === "portable" || candidate.kind === "nsis" ? candidate.kind : null;
    const downloadUrl = safeHttpsUrl(candidate.downloadUrl);
    const mirrorUrl = safeHttpsUrl(candidate.mirrorUrl);
    const sha256 = typeof candidate.sha256 === "string" && /^[a-f0-9]{64}$/i.test(candidate.sha256.trim()) ? candidate.sha256.trim().toLowerCase() : null;
    const sizeBytes = typeof candidate.sizeBytes === "number" && Number.isSafeInteger(candidate.sizeBytes) && candidate.sizeBytes > 0 && candidate.sizeBytes <= MAX_DOWNLOAD_BYTES ? candidate.sizeBytes : null;
    if (!kind || !downloadUrl || !sha256 || sizeBytes === null || candidate.platform !== "win32" || candidate.arch !== "x64") return [];
    return [{ kind, platform: "win32" as const, arch: "x64" as const, sizeBytes, sha256, mirrorAvailable: Boolean(mirrorUrl), downloadUrl, mirrorUrl }];
  }).slice(0, 2);
}

function manifestResult(currentVersion: string, manifest: UnknownRecord): UpdateCheckResult | null {
  const latestVersion = typeof manifest.latestVersion === "string" ? manifest.latestVersion.trim() : "";
  const releasePageUrl = safeHttpsUrl(manifest.releasePageUrl);
  if (manifest.product !== "penguin-desktop-pet" || !versionParts(latestVersion)) return null;
  const assets = parseAssets(manifest.assets);
  const comparison = compareVersions(latestVersion, currentVersion);
  return {
    state: comparison > 0 ? "available" : comparison < 0 ? "error" : "current",
    versionSource: "signed-manifest",
    currentVersion,
    latestVersion,
    publishedAt: typeof manifest.publishedAt === "string" ? manifest.publishedAt.slice(0, 40) : null,
    releaseNotes: textArray(manifest.releaseNotes),
    releasePageUrl,
    assets: assets.map(({ downloadUrl: _downloadUrl, mirrorUrl: _mirrorUrl, ...summary }) => summary),
    checkedAt: Date.now(),
    detail: comparison > 0
      ? assets.length > 0 ? "发现新版本，可下载并验证安装包。" : "发现新版本，但更新清单没有可验证的安装包；请打开 GitHub Releases 手动获取。"
      : comparison < 0
        ? "更新清单版本低于当前安装版本，无法确认是否有更新；请打开 GitHub Releases 检查最新版本。"
        : "当前已经是最新版本。",
  };
}

export const GITHUB_UPDATE_MANIFEST_URL = "https://raw.githubusercontent.com/501hahaha/PenguinDesktopPet/main/update-manifest.json";
const GITHUB_RELEASES_URL = "https://github.com/501hahaha/PenguinDesktopPet/releases";
const GITHUB_LATEST_RELEASE_API_URL = "https://api.github.com/repos/501hahaha/PenguinDesktopPet/releases/latest";
const verifiedManifestAssets = new Map<string, VerifiedUpdateAsset>();

function manifestUrls(): string[] {
  return [process.env.PENGUIN_UPDATE_MIRROR_MANIFEST_URL, process.env.PENGUIN_UPDATE_MANIFEST_URL, GITHUB_UPDATE_MANIFEST_URL]
    .filter((value): value is string => typeof value === "string" && Boolean(value.trim()))
    .map(safeHttpsUrl)
    .filter((value): value is string => Boolean(value))
    .filter((value, index, values) => values.indexOf(value) === index);
}

function unavailable(currentVersion: string, state: "not-configured" | "error", detail: string): UpdateCheckResult {
  return { state, versionSource: null, currentVersion, latestVersion: null, publishedAt: null, releaseNotes: [], releasePageUrl: GITHUB_RELEASES_URL, assets: [], checkedAt: Date.now(), detail };
}

async function readBounded(response: Response, limit: number): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error("response-too-large");
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, total);
      total += value.byteLength;
      if (total > limit) {
        void reader.cancel().catch(() => undefined);
        throw new Error("response-too-large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

function signatureUrl(manifestUrl: string): URL {
  const url = new URL(manifestUrl);
  url.pathname += ".sig";
  return url;
}

async function checkGithubRelease(currentVersion: string): Promise<UpdateCheckResult> {
  const response = await fetch(GITHUB_LATEST_RELEASE_API_URL, {
    signal: AbortSignal.timeout(UPDATE_REQUEST_TIMEOUT_MS),
    redirect: "error",
    cache: "no-store",
    headers: { accept: "application/vnd.github+json", "user-agent": "PenguinDesktopPet" },
  });
  if (!response.ok) throw new Error("release-api-unavailable");
  const release: unknown = JSON.parse((await readBounded(response, MAX_MANIFEST_BYTES)).toString("utf8"));
  if (!isRecord(release) || release.draft !== false || release.prerelease !== false
    || typeof release.tag_name !== "string" || !/^v?\d+\.\d+\.\d+$/.test(release.tag_name) || !versionParts(currentVersion)) {
    throw new Error("release-version-unavailable");
  }
  const tag = release.tag_name;
  const latestVersion = tag.replace(/^v/, "");
  const comparison = compareVersions(latestVersion, currentVersion);
  const detail = comparison > 0
    ? `GitHub 已发布 v${latestVersion}。当前没有可验证的更新安装包，请前往发布页查看。`
    : comparison < 0
      ? `当前版本 v${currentVersion} 高于 GitHub 最新公开版 v${latestVersion}。`
      : `当前版本与 GitHub 最新公开版 v${latestVersion} 一致。`;
  return {
    state: comparison > 0 ? "available" : "current",
    versionSource: "github-release",
    currentVersion,
    latestVersion,
    publishedAt: typeof release.published_at === "string" ? release.published_at.slice(0, 40) : null,
    releaseNotes: [],
    releasePageUrl: `${GITHUB_RELEASES_URL}/tag/${encodeURIComponent(tag)}`,
    assets: [],
    checkedAt: Date.now(),
    detail,
  };
}

export async function checkForUpdate(currentVersion: string): Promise<UpdateCheckResult> {
  verifiedManifestAssets.clear();
  const signingConfigured = Boolean(UPDATE_MANIFEST_PUBLIC_KEY_PEM.trim());
  let lastFailure = "更新源暂时不可用";
  const urls = signingConfigured ? manifestUrls() : [];
  let allSourcesStale = urls.length > 0;
  let currentResult: UpdateCheckResult | null = null;
  let bestAvailable: { result: UpdateCheckResult; assets: VerifiedUpdateAsset[] } | null = null;
  for (const url of urls) {
    try {
      const signal = AbortSignal.timeout(UPDATE_REQUEST_TIMEOUT_MS);
      const response = await fetch(url, { cache: "no-store", signal, headers: { accept: "application/json", "cache-control": "no-cache" } });
      if (!response.ok) {
        allSourcesStale = false;
        lastFailure = `更新清单请求失败（HTTP ${response.status}）`;
        continue;
      }
      const bytes = await readBounded(response, MAX_MANIFEST_BYTES);
      const signatureResponse = await fetch(signatureUrl(url), { cache: "no-store", signal, headers: { accept: "text/plain", "cache-control": "no-cache" } });
      if (!signatureResponse.ok) {
        allSourcesStale = false;
        lastFailure = signatureResponse.status === 404
          ? "更新清单缺少 Ed25519 签名文件（.sig）"
          : `更新清单签名请求失败（HTTP ${signatureResponse.status}）`;
        continue;
      }
      const signatureText = (await readBounded(signatureResponse, 1024)).toString("utf8").trim();
      const signature = Buffer.from(signatureText, "base64");
      if (!signature.length || signature.toString("base64") !== signatureText || !verify(null, bytes, UPDATE_MANIFEST_PUBLIC_KEY_PEM, signature)) {
        allSourcesStale = false;
        lastFailure = "更新清单 Ed25519 签名无效";
        continue;
      }
      const parsed = JSON.parse(bytes.toString("utf8")) as unknown;
      if (!isRecord(parsed)) {
        allSourcesStale = false;
        lastFailure = "更新清单格式无效";
        continue;
      }
      const result = manifestResult(currentVersion, parsed);
      if (!result) {
        allSourcesStale = false;
        lastFailure = "更新清单缺少有效版本或产品信息";
        continue;
      }
      if (result.state === "error") {
        lastFailure = result.detail;
        continue;
      }
      if (result.state === "current") {
        currentResult ??= result;
        continue;
      }
      const assets = parseAssets(parsed.assets);
      if (!bestAvailable
        || compareVersions(result.latestVersion ?? "", bestAvailable.result.latestVersion ?? "") > 0
        || (compareVersions(result.latestVersion ?? "", bestAvailable.result.latestVersion ?? "") === 0 && assets.length > bestAvailable.assets.length)) {
        bestAvailable = { result, assets };
      }
    } catch (error) {
      allSourcesStale = false;
      lastFailure = error instanceof Error && error.message === "response-too-large"
        ? "更新清单超过允许大小"
        : "更新源连接失败或响应无法解析";
    }
  }
  if (bestAvailable) {
    for (const asset of bestAvailable.assets) verifiedManifestAssets.set(asset.kind, asset);
    return bestAvailable.result;
  }
  if (currentResult) return currentResult;
  try {
    return await checkGithubRelease(currentVersion);
  } catch {
    // The public API can provide version information only. Installer downloads still require a signed manifest.
  }
  if (!signingConfigured) {
    return unavailable(currentVersion, "not-configured", "更新签名公钥尚未配置，GitHub 公开版本查询失败。");
  }
  if (allSourcesStale) {
    return unavailable(currentVersion, "error", "已验签更新源的版本均低于当前版本，GitHub 公开版本查询失败。");
  }
  return unavailable(currentVersion, "error", `${lastFailure}，GitHub 公开版本查询失败。`);
}

export async function downloadVerifiedUpdate(
  kind: "nsis" | "portable",
  destinationDirectory: string,
  onProgress: (progress: UpdateDownloadProgress) => void,
  signal: AbortSignal,
): Promise<UpdateDownloadResult> {
  const asset = verifiedManifestAssets.get(kind);
  if (!asset || !UPDATE_MANIFEST_PUBLIC_KEY_PEM.trim()) return { ok: false, detail: "没有已验证的更新安装包，请重新检查更新。" };
  await mkdir(destinationDirectory, { recursive: true });
  const fileName = `PenguinDesktopPet-update-${kind}.exe`;
  const destination = join(destinationDirectory, fileName);
  const candidates = [asset.mirrorUrl, asset.downloadUrl].filter((url): url is string => Boolean(url));
  let lastDetail = "下载失败，请稍后重试。";
  for (const candidate of candidates) {
    const temporary = `${destination}.partial`;
    const hash = createHash("sha256");
    let received = 0;
    try {
      await rm(temporary, { force: true });
      const response = await fetch(candidate, { redirect: "follow", signal, headers: { "cache-control": "no-cache" } });
      if (!response.ok) throw new Error(`download-http-${response.status}`);
      if (!response.body || new URL(response.url).protocol !== "https:") throw new Error("download-unavailable");
      const contentLength = response.headers.get("content-length");
      if (contentLength !== null && /^\d+$/.test(contentLength)) {
        const declared = Number(contentLength);
        if (Number.isSafeInteger(declared) && declared !== asset.sizeBytes) throw new Error("download-size-mismatch");
      }
      const meter = new Transform({ transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length;
        if (received > asset.sizeBytes || received > MAX_DOWNLOAD_BYTES) return callback(new Error("download-size-mismatch"));
        hash.update(chunk);
        onProgress({ receivedBytes: received, totalBytes: asset.sizeBytes, percent: Math.floor(received / asset.sizeBytes * 100), state: "downloading" });
        callback(null, chunk);
      } });
      await pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), meter, createWriteStream(temporary, { flags: "wx" }), { signal });
      if (signal.aborted) {
        await rm(temporary, { force: true });
        return { ok: false, detail: "更新下载已取消。" };
      }
      if (received !== asset.sizeBytes || hash.digest("hex") !== asset.sha256) throw new Error("download-integrity-failed");
      const { rename } = await import("node:fs/promises");
      if (signal.aborted) {
        await rm(temporary, { force: true });
        return { ok: false, detail: "更新下载已取消。" };
      }
      await rename(temporary, destination);
      if (signal.aborted) {
        await rm(destination, { force: true });
        return { ok: false, detail: "更新下载已取消。" };
      }
      onProgress({ receivedBytes: received, totalBytes: asset.sizeBytes, percent: 100, state: "verified" });
      return { ok: true, kind, fileName, detail: kind === "nsis" ? "安装包已验证。确认后将启动安装程序。" : "便携版已验证。请关闭程序后手动替换旧文件。" };
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      if (signal.aborted) return { ok: false, detail: "更新下载已取消。" };
      lastDetail = error instanceof Error && error.message === "download-integrity-failed"
        ? "安装包大小或 SHA-256 校验失败，文件已删除。"
        : error instanceof Error && error.message === "download-size-mismatch"
          ? "安装包大小与已签名清单不符，文件已删除。"
          : error instanceof Error && error.message.startsWith("download-http-")
            ? `发布安装包请求失败（HTTP ${error.message.slice("download-http-".length)}）。`
            : "下载源连接失败或响应无效。";
    }
  }
  return { ok: false, detail: lastDetail };
}
