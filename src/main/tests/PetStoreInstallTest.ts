import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sealPetStoreBundle, type PetStoreBundleManifest } from "../petStoreBundle";
import type { PetStoreLicensePayload } from "../petStoreLicense";
import { installPetStoreBundle } from "../petStoreInstall";

const KEY = Buffer.alloc(32, 7);
const OTHER_KEY = Buffer.alloc(32, 8);
const NONCE = Buffer.alloc(12, 5);
const ITEM_ID = "style.penguin.noir";

/**
 * The layer between "a verified code" and "a usable style on disk".
 *
 * Every input here is reachable from files a buyer obtained out of band, so each case feeds
 * something the previous layer would have accepted and checks that this one still refuses it.
 * The happy path asserts the exact bytes and file names, because a style that installs under a
 * name the runtime never looks for is a silent failure that only shows up as a default penguin.
 */

const workspace = mkdtempSync(join(tmpdir(), "pet-store-install-"));
const stylesRoot = join(workspace, "pet-styles");

function asset(state: string, fileName: string, content: string) {
  const bytes = Buffer.from(content, "utf8");
  return { state, fileName, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length, data: bytes.toString("base64") };
}

function manifest(overrides: Partial<PetStoreBundleManifest> = {}): PetStoreBundleManifest {
  return {
    itemId: ITEM_ID,
    version: "1.0.0",
    title: "暗夜企鹅",
    assets: [asset("idle", "IDLE.webm", "idle-bytes"), asset("happy", "HAPPY.webm", "happy-bytes")],
    ...overrides,
  };
}

/** Seals an arbitrary object, bypassing the typed signature the way a hostile seller would. */
function sealRaw(raw: unknown, key: Buffer = KEY): Buffer {
  return sealPetStoreBundle(raw as PetStoreBundleManifest, key, NONCE);
}

/** A payload whose contentId matches the container, as a genuine code for this bundle would be. */
function payloadFor(container: Buffer, overrides: Partial<PetStoreLicensePayload> = {}): PetStoreLicensePayload {
  return {
    licenseId: "lic-1",
    itemId: ITEM_ID,
    issuedAt: "2026-10-10T00:00:00.000Z",
    contentKey: KEY.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", ""),
    contentId: createHash("sha256").update(container).digest("hex"),
    ...overrides,
  };
}

let counter = 0;
function freshStyleId(): string {
  counter += 1;
  return `style-test-${counter}`;
}

async function install(container: unknown, payload: PetStoreLicensePayload, styleId = freshStyleId()) {
  return installPetStoreBundle({ payload, bundleBytes: container, stylesRoot, styleId });
}

async function main(): Promise<void> {
  const sealed = sealRaw(manifest());
  const payload = payloadFor(sealed);

  // Happy path: exact file names, exact bytes, and only the declared states.
  const installed = await install(sealed, payload);
  assert.equal(installed.ok, true, `a matching bundle must install; got ${installed.reason ?? ""} ${installed.detail}`);
  assert.deepEqual(installed.states, ["idle", "happy"], "installed states must be reported in PET_STATES order");
  assert.equal(installed.title, "暗夜企鹅", "the manifest title must be surfaced for the style name");
  assert.equal(installed.totalBytes, "idle-bytes".length + "happy-bytes".length, "the reported size must cover every asset");
  const directories = readdirSync(stylesRoot);
  assert.equal(directories.length, 1, "exactly one style directory must be created");
  const styleDirectory = join(stylesRoot, directories[0]!);
  assert.deepEqual(readdirSync(styleDirectory).sort(), ["HAPPY.webm", "IDLE.webm"], "assets must land under the names the runtime reads");
  assert.equal(readFileSync(join(styleDirectory, "IDLE.webm"), "utf8"), "idle-bytes", "asset bytes must survive the install");

  // Reusing a directory name must fail rather than merge into an existing style.
  const collideId = directories[0]!;
  const collision = await install(sealed, payload, collideId);
  assert.equal(collision.ok, false, "an existing style directory must not be reused");
  assert.equal(collision.reason, "style-directory-in-use", "a directory collision must be reported as such");
  assert.equal(readdirSync(styleDirectory).length, 2, "a refused install must not touch the existing directory");

  // The container must be the one the code was issued against.
  assert.equal((await install(sealed, payloadFor(sealed, { contentId: "0".repeat(64) }))).reason, "content-id-mismatch", "a code for another bundle version must be refused");
  assert.equal((await install(sealed, payloadFor(sealRaw(manifest({ version: "2.0.0" }))))).reason, "content-id-mismatch", "a code issued against another release must be refused");

  // The key is the grant: a valid-looking bundle that this code cannot open is not an install.
  const otherKeyContainer = sealRaw(manifest(), OTHER_KEY);
  assert.equal((await install(otherKeyContainer, payloadFor(otherKeyContainer))).reason, "wrong-content-key", "a bundle encrypted under another key must be refused");

  // Item binding: a cheap bundle must not satisfy a code for an expensive item.
  const foreignItem = sealRaw(manifest({ itemId: "style.penguin.cheap" }));
  assert.equal((await install(foreignItem, payloadFor(foreignItem))).reason, "item-mismatch", "a bundle for another item must be refused");

  // States and file names the runtime cannot use.
  const unknownState = sealRaw(manifest({ assets: [asset("dance", "DANCE.webm", "x")] }));
  assert.equal((await install(unknownState, payloadFor(unknownState))).reason, "unsupported-asset-state", "a state the app does not play must be refused");
  // Two distinct file names for one state slip past the container's duplicate-name check, so the
  // install layer is what has to refuse them - otherwise the second would overwrite the first.
  const duplicated = sealRaw(manifest({ assets: [asset("idle", "IDLE.webm", "x"), asset("idle", "IDLE2.webm", "y")] }));
  assert.equal((await install(duplicated, payloadFor(duplicated))).reason, "duplicate-asset-state", "a state declared twice must be refused");
  const sameName = sealRaw(manifest({ assets: [asset("idle", "IDLE.webm", "x"), asset("idle", "IDLE.webm", "y")] }));
  assert.equal((await install(sameName, payloadFor(sameName))).reason, "bundle-unreadable", "an exactly repeated file name is refused by the container first");
  const misnamed = sealRaw(manifest({ assets: [asset("idle", "idle.webm", "x")] }));
  assert.equal((await install(misnamed, payloadFor(misnamed))).reason, "unsupported-asset-name", "a file name the runtime never reads must be refused");

  // Container-level refusals.
  assert.equal((await install("not-a-buffer", payload)).reason, "bundle-unreadable", "a non-buffer must be refused");
  assert.equal((await install(new Uint8Array(0), payload)).reason, "bundle-unreadable", "an empty file must be refused");
  assert.equal((await install(sealed.subarray(0, sealed.length - 1), payload)).reason, "content-id-mismatch", "a truncated file must fail the content binding first");

  // A corrupt key in the payload must not reach the cipher.
  const badKey = payloadFor(sealed, { contentKey: "short" });
  assert.equal((await install(sealed, badKey)).reason, "content-key-unavailable", "an unusable content key must be refused");

  // A hostile styleId must never become a path.
  const escape = await install(sealed, payload, "../../escaped");
  assert.equal(escape.ok, false, "a style id that is a path must be refused");
  assert.equal(existsSync(join(workspace, "escaped")), false, "a refused style id must not create anything");

  // Failure must leave no partial directory behind for the user to find.
  const before = readdirSync(stylesRoot).length;
  const tampered = Buffer.from(sealed);
  tampered[tampered.length - 1] ^= 0xff;
  await install(tampered, payload);
  assert.equal(readdirSync(stylesRoot).length, before, "a failed install must not leave an orphan directory");

  // A manifest without a title still installs; the caller falls back to the item id.
  const untitledWrite = sealRaw({ itemId: ITEM_ID, version: "1.0.0", assets: [asset("idle", "IDLE.webm", "x")] });
  const untitled = await install(untitledWrite, payloadFor(untitledWrite));
  assert.equal(untitled.ok, true, "a bundle without a title must still install");
  assert.equal(untitled.title, undefined, "an absent title must stay absent so the caller can substitute");

  // A title carrying control characters is rejected at the container layer, so it can never
  // reach a style name. This is the one place the seller's own text is unauthenticated.
  const hostileTitle = sealRaw({ itemId: ITEM_ID, version: "1.0.0", title: "bad\nname", assets: [asset("idle", "IDLE.webm", "x")] });
  assert.equal((await install(hostileTitle, payloadFor(hostileTitle))).reason, "bundle-unreadable", "a control character in the title must refuse the bundle");

  // Real files, not just buffers: the CLI writes bytes that must install unchanged.
  const filePath = join(workspace, "bundle.ppsb");
  writeFileSync(filePath, sealed);
  const fromDisk = await install(readFileSync(filePath), payload);
  assert.equal(fromDisk.ok, true, "a bundle read back from disk must install");

  const longTitle = "x".repeat(41);
  const oversizedTitle = sealRaw({ itemId: ITEM_ID, version: "1.0.0", title: longTitle, assets: [asset("idle", "IDLE.webm", "x")] });
  assert.equal((await install(oversizedTitle, payloadFor(oversizedTitle))).reason, "bundle-unreadable", "a title over the client's cap must refuse the bundle");

  assert.equal(KEY.length, 32, "the fixture key must be a full AES-256 key");
}

main().then(
  () => {
    rmSync(workspace, { recursive: true, force: true });
    console.log("Pet store install self-test passed");
  },
  (error) => {
    rmSync(workspace, { recursive: true, force: true });
    console.error(error);
    process.exitCode = 1;
  },
);
