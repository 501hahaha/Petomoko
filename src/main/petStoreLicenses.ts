import { decodePetStoreLicense, type PetStoreLicensePayload } from "./petStoreLicense";
import { PET_STORE_LICENSE_PUBLIC_KEYS } from "./petStoreLicenseKey";
import { isPetStoreLicenseKeyAllowedForItem } from "./petStoreLicenseKeyPolicy";
import type { PetStoreEntitlement } from "../settings/types";

/**
 * Local record of redeemed license codes.
 *
 * The stored file is a cache of raw codes, never a authority: every code is re-verified
 * against the pinned keys on load and silently dropped if it no longer verifies. That makes
 * the file safe to keep in userData even though the user can edit it - forging an entry
 * requires the signing key, not write access to the file.
 *
 * Records live in their own main-process file rather than `pet-settings.json`, which is
 * ordinary settings the Renderer round-trips and must never be a trust boundary.
 */

const MAX_RECORDS = 128;
const MAX_RECORDED_CODE_LENGTH = 4096;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9._~-]{1,128}$/;

export interface PetStoreLicenseRecord {
  /** The code exactly as redeemed, re-verified on every load. */
  code: string;
  /** ISO 8601 local receipt time; not covered by the signature. */
  redeemedAt: string;
}

export interface PetStoreLicenseFile {
  version: 1;
  licenses: PetStoreLicenseRecord[];
}

export function emptyLicenseFile(): PetStoreLicenseFile {
  return { version: 1, licenses: [] };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Tolerates a missing or corrupt file: an unreadable record set is an empty one. */
export function readLicenseFile(value: unknown): PetStoreLicenseFile {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.licenses)) return emptyLicenseFile();
  const licenses: PetStoreLicenseRecord[] = [];
  for (const raw of value.licenses) {
    if (!isRecord(raw)) continue;
    const { code, redeemedAt } = raw;
    if (typeof code !== "string" || code.length === 0 || code.length > MAX_RECORDED_CODE_LENGTH) continue;
    if (typeof redeemedAt !== "string" || !Number.isFinite(Date.parse(redeemedAt))) continue;
    licenses.push({ code, redeemedAt });
    if (licenses.length >= MAX_RECORDS) break;
  }
  return { version: 1, licenses };
}

/**
 * Verifies a code against the pinned keys without recording it.
 *
 * Separate from `redeemPetStoreLicense` because installation can still fail after verification.
 * Recording first would burn the code as `already-redeemed` on a failure the buyer then has to
 * ask support to undo, so the caller records only once the install has committed.
 */
export function verifyPetStoreLicense(rawCode: unknown, now: number = Date.now()) {
  const verified = decodePetStoreLicense(rawCode, PET_STORE_LICENSE_PUBLIC_KEYS, now);
  if (verified.ok && !isPetStoreLicenseKeyAllowedForItem(verified.keyId, verified.payload.itemId)) {
    return { ok: false as const, reason: "key-item-not-allowed" as const };
  }
  return verified;
}

export type PetStoreRedeemFailureReason =
  | "invalid-code"
  | "key-item-not-allowed"
  | "already-redeemed"
  | "license-limit-reached";

export type PetStoreRedeemResult =
  | { ok: true; payload: PetStoreLicensePayload }
  | { ok: false; reason: PetStoreRedeemFailureReason };

/**
 * Verifies a code and returns the record to persist.
 *
 * Verification uses the pinned key table, so with the shipped empty table every redemption
 * fails as `invalid-code`. Expiry is evaluated at redemption time, which is the only moment
 * this module has a reason to care: an expired code grants nothing.
 */
export function redeemPetStoreLicense(
  rawCode: unknown,
  existing: PetStoreLicenseFile,
  now: number = Date.now(),
): PetStoreRedeemResult {
  const verified = verifyPetStoreLicense(rawCode, now);
  if (!verified.ok) {
    return { ok: false, reason: verified.reason === "key-item-not-allowed" ? "key-item-not-allowed" : "invalid-code" };
  }
  const code = typeof rawCode === "string" ? rawCode.replace(/\s+/g, "") : "";
  if (existing.licenses.some((license) => license.code.replace(/\s+/g, "") === code)) {
    return { ok: false, reason: "already-redeemed" };
  }
  if (existing.licenses.length >= MAX_RECORDS) return { ok: false, reason: "license-limit-reached" };
  return { ok: true, payload: verified.payload };
}

/** Appends a redeemed code, keeping the newest entries when trimming to the cap. */
export function withRedeemedLicense(file: PetStoreLicenseFile, code: string, redeemedAt: string): PetStoreLicenseFile {
  const normalized = code.replace(/\s+/g, "");
  const licenses = [...file.licenses, { code: normalized, redeemedAt }];
  return { version: 1, licenses: licenses.slice(Math.max(0, licenses.length - MAX_RECORDS)) };
}

export type { PetStoreEntitlement } from "../settings/types";

/**
 * Projects stored codes into the entitlement snapshot the Renderer sees.
 *
 * A code that no longer verifies (rotated key, tampered file, elapsed term) yields nothing
 * rather than an error: the local record is a cache, and main derives every field here so
 * the Renderer never supplies or interprets one.
 */
export function petStoreEntitlements(file: PetStoreLicenseFile, now: number = Date.now()): PetStoreEntitlement[] {
  const entitlements: PetStoreEntitlement[] = [];
  for (const record of file.licenses) {
    const verified = verifyPetStoreLicense(record.code, now);
    if (!verified.ok) continue;
    const entitlement = petStoreEntitlementFor(verified.payload);
    if (entitlement) entitlements.push(entitlement);
  }
  return entitlements;
}

/**
 * Projects one already-verified payload into the entitlement the Renderer sees.
 *
 * Shared with the install path so a freshly installed style reports the same shape the redeemed
 * list will show after a restart. Returns undefined when the payload carries an identifier the
 * projection refuses, which callers treat as "no entitlement", never as a forged one.
 */
export function petStoreEntitlementFor(payload: PetStoreLicensePayload): PetStoreEntitlement | undefined {
  const { licenseId, itemId, issuedAt, expiresAt } = payload;
  if (!IDENTIFIER_PATTERN.test(licenseId) || !IDENTIFIER_PATTERN.test(itemId)) return undefined;
  const entitlement: PetStoreEntitlement = {
    entitlementId: licenseId,
    itemId,
    kind: expiresAt ? "time-limited" : "permanent",
    status: "active",
    grantedAt: issuedAt,
    // Offline activation codes are the owner's own instrument; this is not a reward grant.
    source: "manual-adjustment",
  };
  if (expiresAt) entitlement.expiresAt = expiresAt;
  return entitlement;
}
