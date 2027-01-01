import { createPublicKey, sign, verify, type KeyObject } from "node:crypto";

/**
 * Offline license codes for pet-store styles.
 *
 * A code is a compact four-part envelope:
 *
 *   PPS1.<keyId>.<base64url(payloadJson)>.<base64url(ed25519Signature)>
 *
 * The signature covers the ASCII bytes of `PPS1.<keyId>.<payload>`, so the format tag
 * and the key id are both authenticated. A code cannot have its format downgraded or
 * its key id swapped for another pinned key without the signature failing.
 *
 * This module is main-process only and intentionally depends on nothing but
 * `node:crypto`, so the issuance CLI can compile against it without Electron.
 * It never throws on untrusted input: a code is attacker-supplied text, so every
 * failure is a returned reason. `decodePetStoreLicense` is the only entry point that
 * should be exposed to IPC.
 */

export const PET_STORE_LICENSE_PREFIX = "PPS1";

/** Generous next to a real code (~300 chars) while still bounding paste input. */
export const MAX_LICENSE_CODE_LENGTH = 4096;

const MAX_PAYLOAD_BYTES = 2048;
const CONTENT_KEY_BYTES = 32;
const ED25519_SIGNATURE_BYTES = 64;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9._~-]{1,128}$/;
const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

/** What a verified code asserts. Everything here is covered by the signature. */
export interface PetStoreLicensePayload {
  /** Unique per issued code. Recorded locally so a re-paste can be recognized. */
  licenseId: string;
  /** The store item this unlocks. */
  itemId: string;
  /** ISO 8601 issue time. Informational; the signature is the authority. */
  issuedAt: string;
  /** ISO 8601 expiry. Absent means the grant does not expire. */
  expiresAt?: string;
  /** base64url AES-256-GCM key for the encrypted style bundle. */
  contentKey: string;
  /** SHA-256 of the encrypted bundle this key unlocks, binding key to content. */
  contentId: string;
}

export type PetStoreLicenseFailureReason =
  | "malformed-code"
  | "unsupported-format"
  | "key-not-configured"
  | "unknown-key"
  | "invalid-signature"
  | "invalid-payload"
  | "expired";

export type PetStoreLicenseResult =
  | { ok: true; keyId: string; payload: PetStoreLicensePayload }
  | { ok: false; reason: PetStoreLicenseFailureReason };

function toBase64Url(bytes: Buffer): string {
  return bytes.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

/** Strict: rejects padding, non-url-safe characters and any length that cannot round-trip. */
function fromBase64Url(text: string): Buffer | undefined {
  if (!BASE64URL_PATTERN.test(text)) return undefined;
  const padded = text.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(text.length / 4) * 4, "=");
  let bytes: Buffer;
  try {
    bytes = Buffer.from(padded, "base64");
  } catch {
    return undefined;
  }
  // Buffer.from is lenient; re-encoding catches inputs it silently truncated.
  return toBase64Url(bytes) === text ? bytes : undefined;
}

const MAX_ISO_DATE_LENGTH = 40;

/**
 * Validates an ISO 8601 instant exactly as the payload decoder does.
 *
 * Exported so issuance validates with this predicate rather than a looser one: `Date.parse`
 * alone accepts long non-ISO strings that the client then rejects as `invalid-payload`, so a
 * seller could mint a code no buyer can activate.
 */
export function isPetStoreLicenseIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || value.length > MAX_ISO_DATE_LENGTH) return false;
  return Number.isFinite(Date.parse(value));
}

const isIsoDate = isPetStoreLicenseIsoDate;

function signingInput(keyId: string, payloadBase64Url: string): Buffer {
  return Buffer.from(`${PET_STORE_LICENSE_PREFIX}.${keyId}.${payloadBase64Url}`, "ascii");
}

function readPayloadJson(bytes: Buffer): PetStoreLicensePayload | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const value = parsed as Record<string, unknown>;

  if (typeof value.licenseId !== "string" || !IDENTIFIER_PATTERN.test(value.licenseId)) return undefined;
  if (typeof value.itemId !== "string" || !IDENTIFIER_PATTERN.test(value.itemId)) return undefined;
  if (!isIsoDate(value.issuedAt)) return undefined;
  if (typeof value.contentId !== "string" || !SHA256_HEX_PATTERN.test(value.contentId)) return undefined;
  if (typeof value.contentKey !== "string") return undefined;
  const contentKey = fromBase64Url(value.contentKey);
  if (!contentKey || contentKey.length !== CONTENT_KEY_BYTES) return undefined;

  // Kept in its own block so the type guard actually narrows: combined with `!== undefined`
  // in one negated condition, TypeScript cannot prove the narrowed type here.
  let expiresAt: string | undefined;
  if (value.expiresAt !== undefined) {
    if (!isIsoDate(value.expiresAt)) return undefined;
    expiresAt = value.expiresAt;
  }

  const payload: PetStoreLicensePayload = {
    licenseId: value.licenseId,
    itemId: value.itemId,
    issuedAt: value.issuedAt,
    contentKey: value.contentKey,
    contentId: value.contentId,
  };
  if (expiresAt !== undefined) payload.expiresAt = expiresAt;
  return payload;
}

const publicKeyCache = new Map<string, KeyObject>();

function publicKeyFromPem(pem: string): KeyObject | undefined {
  const cached = publicKeyCache.get(pem);
  if (cached) return cached;
  try {
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== "ed25519") return undefined;
    publicKeyCache.set(pem, key);
    return key;
  } catch {
    return undefined;
  }
}

/**
 * Signs a payload. Used by the issuance CLI and by tests; never called in the client.
 * Field order is fixed here so the encoding is byte-stable for a given payload.
 */
export function encodePetStoreLicense(
  payload: PetStoreLicensePayload,
  keyId: string,
  privateKeyPem: string,
): string {
  if (!KEY_ID_PATTERN.test(keyId)) throw new Error("invalid key id");
  const ordered: Record<string, string> = {
    licenseId: payload.licenseId,
    itemId: payload.itemId,
    issuedAt: payload.issuedAt,
    contentKey: payload.contentKey,
    contentId: payload.contentId,
  };
  if (payload.expiresAt !== undefined) ordered.expiresAt = payload.expiresAt;
  const payloadBase64Url = toBase64Url(Buffer.from(JSON.stringify(ordered), "utf8"));
  const signature = sign(null, signingInput(keyId, payloadBase64Url), privateKeyPem);
  return `${PET_STORE_LICENSE_PREFIX}.${keyId}.${payloadBase64Url}.${toBase64Url(signature)}`;
}

/**
 * Verifies an attacker-supplied code and returns its payload.
 *
 * `publicKeys` maps key id to pinned PEM. An empty map — the shipped default — fails
 * every code with `key-not-configured`, keeping the paid path dark until a key exists.
 * Never throws; `now` is injectable so expiry is testable.
 */
export function decodePetStoreLicense(
  code: unknown,
  publicKeys: Readonly<Record<string, string>>,
  now: number = Date.now(),
): PetStoreLicenseResult {
  if (typeof code !== "string") return { ok: false, reason: "malformed-code" };
  // Pasted codes arrive with stray whitespace and wrapping; strip it before bounding.
  const normalized = code.replace(/\s+/g, "");
  if (!normalized || normalized.length > MAX_LICENSE_CODE_LENGTH) return { ok: false, reason: "malformed-code" };

  const parts = normalized.split(".");
  if (parts.length !== 4) return { ok: false, reason: "malformed-code" };
  const [prefix, keyId, payloadBase64Url, signatureBase64Url] = parts;
  if (prefix !== PET_STORE_LICENSE_PREFIX) return { ok: false, reason: "unsupported-format" };
  if (!KEY_ID_PATTERN.test(keyId)) return { ok: false, reason: "malformed-code" };

  // Own-property lookup only: the key id is attacker-supplied and names like `__proto__` or
  // `constructor` satisfy the id pattern, so a plain index would walk the prototype chain.
  const publicKeyPem = Object.hasOwn(publicKeys, keyId) ? (publicKeys as Record<string, string>)[keyId] : undefined;
  if (!publicKeyPem) {
    return { ok: false, reason: Object.keys(publicKeys).length === 0 ? "key-not-configured" : "unknown-key" };
  }
  const publicKey = publicKeyFromPem(publicKeyPem);
  if (!publicKey) return { ok: false, reason: "unknown-key" };

  const payloadBytes = fromBase64Url(payloadBase64Url);
  const signature = fromBase64Url(signatureBase64Url);
  if (!payloadBytes || !signature) return { ok: false, reason: "malformed-code" };
  if (signature.length !== ED25519_SIGNATURE_BYTES) return { ok: false, reason: "malformed-code" };
  if (payloadBytes.length > MAX_PAYLOAD_BYTES) return { ok: false, reason: "malformed-code" };

  // Verify before parsing: an unauthenticated payload must never reach the validator.
  let signatureValid = false;
  try {
    signatureValid = verify(null, signingInput(keyId, payloadBase64Url), publicKey, signature);
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) return { ok: false, reason: "invalid-signature" };

  const payload = readPayloadJson(payloadBytes);
  if (!payload) return { ok: false, reason: "invalid-payload" };
  if (payload.expiresAt !== undefined) {
    const expiresAt = Date.parse(payload.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= now) return { ok: false, reason: "expired" };
  }
  return { ok: true, keyId, payload };
}

/** Decodes the AES-256-GCM content key of an already-verified payload. */
export function petStoreLicenseContentKey(payload: PetStoreLicensePayload): Buffer {
  const key = fromBase64Url(payload.contentKey);
  if (!key || key.length !== CONTENT_KEY_BYTES) throw new Error("pet store license content key is not 32 bytes");
  return key;
}
