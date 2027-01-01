import assert from "node:assert/strict";
import { test } from "node:test";
import { checkForUpdate, downloadVerifiedUpdate, GITHUB_UPDATE_MANIFEST_URL } from "../updateService";

const releaseApi = "https://api.github.com/repos/501hahaha/PenguinDesktopPet/releases/latest";

test("checks public releases when the signed feed is unavailable", async (t) => {
  let releaseResponse: () => Response;
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    if (url === GITHUB_UPDATE_MANIFEST_URL) {
      return Response.json({ product: "penguin-desktop-pet", latestVersion: "1.0.9" });
    }
    if (url === releaseApi) return releaseResponse();
    return new Response(null, { status: 404 });
  });

  for (const { tag, relation, state } of [
    { tag: "v1.0.9", relation: /高于/, state: "current" },
    { tag: "v1.0.10", relation: /一致/, state: "current" },
    { tag: "v1.0.11", relation: /请前往发布页/, state: "available" },
  ]) {
    releaseResponse = () => Response.json({ tag_name: tag, draft: false, prerelease: false, assets: [{ name: "setup.exe" }] });
    const result = await checkForUpdate("1.0.10");
    assert.equal(result.state, state);
    assert.equal(result.versionSource, "github-release");
    assert.equal(result.latestVersion, tag.slice(1));
    assert.match(result.detail, relation);
    assert.equal(result.releasePageUrl, `https://github.com/501hahaha/PenguinDesktopPet/releases/tag/${tag}`);
    assert.deepEqual(result.assets, []);
    assert.equal((await downloadVerifiedUpdate("nsis", "", () => undefined, new AbortController().signal)).ok, false);
  }

  releaseResponse = () => Response.json({ tag_name: "v1.1.0", draft: false, prerelease: true });
  assert.equal((await checkForUpdate("1.0.10")).state, "error");

  releaseResponse = () => new Response(null, { status: 503 });
  const unavailable = await checkForUpdate("1.0.10");
  assert.equal(unavailable.state, "error");
  assert.match(unavailable.detail, /缺少 Ed25519 签名文件/);
  assert.deepEqual(requests.slice(-3), [GITHUB_UPDATE_MANIFEST_URL, `${GITHUB_UPDATE_MANIFEST_URL}.sig`, releaseApi]);
});

test("cancels oversized responses while reading the update feed", async (t) => {
  let cancelled = false;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL) => {
    if (String(input) !== GITHUB_UPDATE_MANIFEST_URL) return new Response(null, { status: 404 });
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(256 * 1024 + 1)); },
      cancel() { cancelled = true; },
    }));
  });
  const result = await checkForUpdate("1.0.10");
  assert.equal(result.state, "error");
  assert.match(result.detail, /超过允许大小/);
  assert.equal(cancelled, true);
});
