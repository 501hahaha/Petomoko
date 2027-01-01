import { createHash, timingSafeEqual } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PET_STATES, PET_STYLE_ACTION_FILES, type PetState } from "../pet/PetStateMachine";
import { MAX_BUNDLE_BYTES, openPetStoreBundle, petStoreBundleAssetBytes, type PetStoreBundleManifest } from "./petStoreBundle";
import { petStoreLicenseContentKey, type PetStoreLicensePayload } from "./petStoreLicense";

/**
 * Installs a redeemed, signed license code's style bundle onto disk.
 *
 * This is the step that turns an offline code into a usable style. It is deliberately a separate
 * Electron-free module: everything here is reachable from a file the buyer obtained out of band,
 * so the module has to be testable without an app window, and it never throws on that input.
 *
 * What each check is defending against:
 *
 * - The content key comes from the verified license payload, so it is the only thing that opens
 *   the bundle. A code for another item decrypts nothing.
 * - `contentId` is compared against the actual bytes before decrypting. The license signature
 *   already binds key to `contentId`, so this is the check that ties *this file* to *this code*.
 * - GCM then authenticates the container itself. The header check is the cheap, precise failure;
 *   the AEAD tag is the authority.
 * - The manifest's `itemId` must match the payload's. Otherwise a bundle for a cheaper item could
 *   be handed to a code for a more expensive one.
 * - Every asset must name a built-in state, name it once, and use the file name this client
 *   actually reads back. Positional or fuzzy mapping is refused: an install has no human
 *   confirming the file order, so a wrong guess would silently swap the pet's animations.
 *
 * The style directory is never overwritten. A collision means another install already owns that
 * id, which is not something to resolve by deleting a user's style.
 */

export type PetStoreInstallFailureReason =
  | "content-key-unavailable"
  | "content-id-mismatch"
  | "bundle-unreadable"
  | "wrong-content-key"
  | "item-mismatch"
  | "unsupported-asset-state"
  | "duplicate-asset-state"
  | "unsupported-asset-name"
  | "style-directory-in-use"
  | "write-failed";

export interface PetStoreInstallResult {
  ok: boolean;
  reason?: PetStoreInstallFailureReason;
  detail: string;
  /** Built-in states installed, in `PET_STATES` order. Empty on failure. */
  states: PetState[];
  totalBytes: number;
  /** Style name proposed by the manifest title, already sanitized. Undefined when absent. */
  title?: string;
}

export interface PetStoreInstallRequest {
  /** A payload that already passed signature verification. Never a raw code. */
  payload: PetStoreLicensePayload;
  /** Bytes read from the buyer's bundle file. Attacker-supplied. */
  bundleBytes: unknown;
  /** Root under which `pet-styles/<styleId>/` is created. */
  stylesRoot: string;
  /** Directory name inside `stylesRoot`. Must be a bare name, never a path. */
  styleId: string;
}

function failure(reason: PetStoreInstallFailureReason, detail: string): PetStoreInstallResult {
  return { ok: false, reason, detail, states: [], totalBytes: 0 };
}

/** Constant-time compare of a computed digest against the payload's declared content id. */
function contentIdMatches(bytes: Buffer, expectedHex: string): boolean {
  const digest = createHash("sha256").update(bytes).digest();
  const expected = Buffer.from(expectedHex, "hex");
  return digest.length === expected.length && timingSafeEqual(digest, expected);
}

type OrderedAssets =
  | { failure: PetStoreInstallResult }
  | { assets: Array<{ state: PetState; bytes: Buffer }>; totalBytes: number };

/**
 * Validates the manifest against what this client can actually install.
 *
 * Returns the assets in `PET_STATES` order, so the caller writes files in a fixed order rather
 * than whatever order the manifest happened to list.
 */
function orderedAssets(manifest: PetStoreBundleManifest, payload: PetStoreLicensePayload): OrderedAssets {
  if (manifest.itemId !== payload.itemId) {
    return { failure: failure("item-mismatch", "这个风格包与激活码不是同一件商品。") };
  }
  const byState = new Map<PetState, Buffer>();
  let totalBytes = 0;
  for (const asset of manifest.assets) {
    const state = (PET_STATES as readonly string[]).includes(asset.state) ? (asset.state as PetState) : undefined;
    if (!state) return { failure: failure("unsupported-asset-state", "这个风格包包含本应用不认识的动作。") };
    if (byState.has(state)) return { failure: failure("duplicate-asset-state", "这个风格包重复声明了同一个动作。") };
    // The client owns its own on-disk layout, so the manifest must agree with it rather than
    // dictate it. A name the app would not look for is a bundle this build cannot use.
    if (asset.fileName !== PET_STYLE_ACTION_FILES[state]) {
      return { failure: failure("unsupported-asset-name", "这个风格包的文件命名与当前版本不兼容。") };
    }
    const bytes = petStoreBundleAssetBytes(asset);
    totalBytes += bytes.length;
    byState.set(state, bytes);
  }
  return {
    assets: PET_STATES.filter((state) => byState.has(state)).map((state) => ({ state, bytes: byState.get(state)! })),
    totalBytes,
  };
}

/**
 * Writes a verified bundle into a fresh style directory.
 *
 * Failure after the directory exists removes it, so a half-written style never reaches settings:
 * the caller only registers a style after this returns ok, and a leftover directory would be an
 * orphan the user cannot delete from the UI.
 */
export async function installPetStoreBundle(request: PetStoreInstallRequest): Promise<PetStoreInstallResult> {
  if (!Buffer.isBuffer(request.bundleBytes) && !(request.bundleBytes instanceof Uint8Array)) {
    return failure("bundle-unreadable", "无法读取这个风格包文件。");
  }
  const container = Buffer.from(request.bundleBytes as Uint8Array);
  if (container.length === 0 || container.length > MAX_BUNDLE_BYTES) {
    return failure("bundle-unreadable", "这个风格包大小不受支持。");
  }

  let contentKey: Buffer;
  try {
    contentKey = petStoreLicenseContentKey(request.payload);
  } catch {
    return failure("content-key-unavailable", "这个激活码没有可用的内容密钥。");
  }

  // Tie the file to the code before decrypting: a precise answer for the common mistake of
  // pasting a code for a different version.
  if (!contentIdMatches(container, request.payload.contentId)) {
    return failure("content-id-mismatch", "这个风格包与激活码不匹配，请确认下载的是同一件商品。");
  }

  // Discriminated by property presence rather than by an `ok` flag: these self-tests compile
  // without `strictNullChecks`, where a boolean literal widens to `boolean` and stops narrowing.
  const opened = openPetStoreBundle(container, contentKey);
  if ("reason" in opened) {
    // The container authenticated by content id and still would not open: the key is wrong.
    const reason: PetStoreInstallFailureReason = opened.reason === "decryption-failed" ? "wrong-content-key" : "bundle-unreadable";
    return failure(reason, reason === "wrong-content-key" ? "无法用这个激活码解密风格包。" : "这个风格包已损坏或格式不受支持。");
  }

  const ordered = orderedAssets(opened.manifest, request.payload);
  if ("failure" in ordered) return ordered.failure;

  if (!/^[A-Za-z0-9._-]{1,64}$/.test(request.styleId) || request.styleId.startsWith(".")) {
    return failure("write-failed", "风格目录名无效。");
  }
  const styleDirectory = join(request.stylesRoot, request.styleId);

  let directoryCreated = false;
  try {
    await mkdir(request.stylesRoot, { recursive: true });
    // No `recursive`, and no prior check-then-create: an existing directory must fail the mkdir
    // rather than be joined, so a concurrent install cannot make two callers share one folder.
    await mkdir(styleDirectory);
    directoryCreated = true;
    for (const asset of ordered.assets) {
      await writeFile(join(styleDirectory, PET_STYLE_ACTION_FILES[asset.state]), asset.bytes);
    }
  } catch (error) {
    if (directoryCreated) {
      try { await rm(styleDirectory, { recursive: true, force: true }); } catch { /* best effort cleanup */ }
    }
    const inUse = error instanceof Error && (error as NodeJS.ErrnoException).code === "EEXIST";
    if (inUse) return failure("style-directory-in-use", "风格目录已存在，请重试。");
    return failure("write-failed", "风格包安装失败，请检查磁盘空间后重试。");
  }

  const title = opened.manifest.title;
  return {
    ok: true,
    detail: `已安装 ${ordered.assets.length} 个动作。`,
    states: ordered.assets.map((asset) => asset.state),
    totalBytes: ordered.totalBytes,
    ...(title === undefined ? {} : { title }),
  };
}
