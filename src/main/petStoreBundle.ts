import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Encrypted style-bundle container for store delivery.
 *
 * Layout: `PPSB1` magic | 12-byte GCM nonce | ciphertext | 16-byte GCM tag.
 * The whole bundle is one AEAD operation rather than per-file encryption: per-file keys mean
 * many nonces to track, and a partial failure would leave some files decrypted on disk. One
 * operation either yields the complete plaintext or nothing.
 *
 * The plaintext is a JSON manifest carrying the item identity and each asset inline. Inlining
 * base64 costs ~33% but keeps the container a single self-describing file; the per-asset hash
 * is what actually binds each file, so a truncated or reordered manifest is rejected.
 *
 * Main-process only, `node:crypto` only. Nothing here ever throws on attacker-supplied bytes.
 */

export const PET_STORE_BUNDLE_MAGIC = "PPSB1";
const MAGIC_BYTES = Buffer.from(PET_STORE_BUNDLE_MAGIC, "ascii");
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const CONTENT_KEY_BYTES = 32;
/** 2 GiB of in-memory plaintext, inclusive of the manifest's JSON overhead. */
export const MAX_BUNDLE_BYTES = 2 * 1024 * 1024 * 1024;
/** Per-asset cap. Exported so the seller-side bundler enforces the same number the opener does. */
export const MAX_ASSET_BYTES = 250 * 1024 * 1024;
export const MAX_ASSETS = 50;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const FILE_NAME_PATTERN = /^[A-Za-z0-9._-]{1,80}$/;
/** Matches the client's own style-name cap, checked before the name reaches settings. */
const MAX_TITLE_LENGTH = 40;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;

export interface PetStoreBundleAsset {
  /** Logical pet state this file fills, e.g. `idle`. */
  state: string;
  /** Display name for an explicitly mapped custom action in a protected seller bundle. */
  name?: string;
  /** Bare file name; never a path. */
  fileName: string;
  /** SHA-256 of the decoded bytes, binding the name to the content. */
  sha256: string;
  bytes: number;
  /** base64 of the asset bytes. */
  data: string;
}

export interface PetStoreBundleManifest {
  itemId: string;
  version: string;
  /**
   * Display name for the installed style. Seller-chosen, and authenticated by the container's
   * GCM tag rather than by the license signature, so the client still sanitizes and caps it
   * before it becomes a style name. Absent means the client falls back to the item id.
   */
  title?: string;
  assets: PetStoreBundleAsset[];
}

export type PetStoreBundleFailureReason =
  | "malformed-container"
  | "unsupported-format"
  | "invalid-key"
  | "decryption-failed"
  | "invalid-manifest"
  | "asset-integrity-failed";

export type PetStoreBundleResult =
  | { ok: true; manifest: PetStoreBundleManifest }
  | { ok: false; reason: PetStoreBundleFailureReason };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function contentKeyBytes(contentKey: Buffer | Uint8Array): Buffer | undefined {
  const key = Buffer.from(contentKey);
  return key.length === CONTENT_KEY_BYTES ? key : undefined;
}

/**
 * Seals a manifest into a container. Seller-side; the client only ever opens.
 * `nonce` is injectable so tests can be deterministic - never reuse a nonce with one key.
 */
export function sealPetStoreBundle(manifest: PetStoreBundleManifest, contentKey: Buffer | Uint8Array, nonce?: Buffer): Buffer {
  const key = contentKeyBytes(contentKey);
  if (!key) throw new Error("pet store bundle content key must be 32 bytes");
  const iv = nonce ? Buffer.from(nonce) : randomBytes(NONCE_BYTES);
  if (iv.length !== NONCE_BYTES) throw new Error("pet store bundle nonce must be 12 bytes");
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(manifest), "utf8")), cipher.final()]);
  return Buffer.concat([MAGIC_BYTES, iv, ciphertext, cipher.getAuthTag()]);
}

/**
 * Opens a container and validates every asset against the manifest that was authenticated
 * with it. Never throws: the bytes are attacker-supplied, so each failure is a reason code.
 */
export function openPetStoreBundle(bytes: unknown, contentKey: Buffer | Uint8Array): PetStoreBundleResult {
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) return { ok: false, reason: "malformed-container" };
  const container = Buffer.from(bytes);
  const key = contentKeyBytes(contentKey);
  if (!key) return { ok: false, reason: "invalid-key" };
  if (container.length > MAX_BUNDLE_BYTES) return { ok: false, reason: "malformed-container" };
  if (container.length < MAGIC_BYTES.length + NONCE_BYTES + TAG_BYTES) return { ok: false, reason: "malformed-container" };
  if (!container.subarray(0, MAGIC_BYTES.length).equals(MAGIC_BYTES)) {
    // A different magic means a different container generation, not corruption.
    const head = container.subarray(0, MAGIC_BYTES.length).toString("ascii");
    return { ok: false, reason: /^PPSB\d$/.test(head) ? "unsupported-format" : "malformed-container" };
  }

  const nonce = container.subarray(MAGIC_BYTES.length, MAGIC_BYTES.length + NONCE_BYTES);
  const tag = container.subarray(container.length - TAG_BYTES);
  const ciphertext = container.subarray(MAGIC_BYTES.length + NONCE_BYTES, container.length - TAG_BYTES);

  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    // Authentication failed: wrong key, or the container was altered. Nothing is returned.
    return { ok: false, reason: "decryption-failed" };
  }

  const manifest = parseManifest(plaintext);
  if (!manifest) return { ok: false, reason: "invalid-manifest" };
  if (!assetsIntact(manifest)) return { ok: false, reason: "asset-integrity-failed" };
  return { ok: true, manifest };
}

function parseManifest(plaintext: Buffer): PetStoreBundleManifest | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext.toString("utf8"));
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const { itemId, version, title, assets } = parsed;
  if (typeof itemId !== "string" || !itemId.length || itemId.length > 128) return undefined;
  if (typeof version !== "string" || !version.length || version.length > 40) return undefined;
  // Kept in its own block so the type guard actually narrows: the asset loop below returns from
  // inside a nested scope, and TypeScript widens `title` back to `unknown` across it.
  // Control characters would let a title carry newlines or terminal escapes into the UI.
  let manifestTitle: string | undefined;
  if (title !== undefined) {
    if (typeof title !== "string" || !title.trim().length || title.length > MAX_TITLE_LENGTH || CONTROL_CHARACTER_PATTERN.test(title)) {
      return undefined;
    }
    manifestTitle = title;
  }
  if (!Array.isArray(assets) || assets.length === 0 || assets.length > MAX_ASSETS) return undefined;

  const result: PetStoreBundleAsset[] = [];
  const seen = new Set<string>();
  for (const raw of assets) {
    if (!isRecord(raw)) return undefined;
    const { state, name, fileName, sha256, bytes, data } = raw;
    if (typeof state !== "string" || !state.length || state.length > (name === undefined ? 40 : 63)) return undefined;
    if (name !== undefined && (typeof name !== "string" || !name.trim() || name.length > 24 || CONTROL_CHARACTER_PATTERN.test(name))) return undefined;
    // A bare name only: a separator or `..` would let a bundle write outside its own directory.
    if (typeof fileName !== "string" || !FILE_NAME_PATTERN.test(fileName)) return undefined;
    if (typeof sha256 !== "string" || !SHA256_HEX_PATTERN.test(sha256)) return undefined;
    if (typeof bytes !== "number" || !Number.isInteger(bytes) || bytes <= 0 || bytes > MAX_ASSET_BYTES) return undefined;
    if (typeof data !== "string") return undefined;
    if (seen.has(fileName)) return undefined;
    seen.add(fileName);
    result.push({ state, fileName, sha256, bytes, data, ...(typeof name === "string" ? { name } : {}) });
  }
  return manifestTitle === undefined ? { itemId, version, assets: result } : { itemId, version, title: manifestTitle, assets: result };
}

/** Re-hashes every declared asset, so a name-to-content rebinding cannot survive. */
function assetsIntact(manifest: PetStoreBundleManifest): boolean {
  for (const asset of manifest.assets) {
    let decoded: Buffer;
    try {
      decoded = Buffer.from(asset.data, "base64");
    } catch {
      return false;
    }
    if (decoded.length !== asset.bytes) return false;
    const digest = createHash("sha256").update(decoded).digest();
    const expected = Buffer.from(asset.sha256, "hex");
    if (digest.length !== expected.length || !timingSafeEqual(digest, expected)) return false;
  }
  return true;
}

/** Decoded bytes of one asset from an already-verified manifest. */
export function petStoreBundleAssetBytes(asset: PetStoreBundleAsset): Buffer {
  return Buffer.from(asset.data, "base64");
}
