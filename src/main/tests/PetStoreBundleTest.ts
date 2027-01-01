import { strict as assert } from "node:assert";
import { createHash, randomBytes } from "node:crypto";
import {
  openPetStoreBundle,
  petStoreBundleAssetBytes,
  sealPetStoreBundle,
  PET_STORE_BUNDLE_MAGIC,
  MAX_BUNDLE_BYTES,
  type PetStoreBundleManifest,
} from "../petStoreBundle";

const KEY = Buffer.alloc(32, 3);
const OTHER_KEY = Buffer.alloc(32, 4);
const NONCE = Buffer.alloc(12, 9);

function asset(state: string, fileName: string, content: string) {
  const bytes = Buffer.from(content, "utf8");
  return { state, fileName, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length, data: bytes.toString("base64") };
}

function manifest(overrides: Partial<PetStoreBundleManifest> = {}): PetStoreBundleManifest {
  return {
    itemId: "style.penguin.noir",
    version: "1.0.0",
    assets: [asset("idle", "idle.webm", "idle-bytes"), asset("walk", "walk.webm", "walk-bytes")],
    ...overrides,
  };
}

/** Seals an arbitrary (possibly invalid) manifest object, bypassing the typed signature. */
function sealRaw(raw: unknown, key: Buffer = KEY): Buffer {
  return sealPetStoreBundle(raw as PetStoreBundleManifest, key, NONCE);
}

function reasonOf(bytes: unknown, key: Buffer = KEY): string {
  const result = openPetStoreBundle(bytes, key);
  assert.equal(result.ok, false, "expected the bundle to be refused");
  return result.ok ? "unexpected-success" : result.reason;
}

function run(): void {
  // Round-trip.
  const sealed = sealPetStoreBundle(manifest(), KEY, NONCE);
  assert.ok(sealed.subarray(0, 5).toString("ascii") === PET_STORE_BUNDLE_MAGIC, "the container must start with its magic");
  const opened = openPetStoreBundle(sealed, KEY);
  assert.equal(opened.ok, true, "a sealed bundle must open with its own key");
  if (opened.ok) {
    assert.deepEqual(opened.manifest, manifest(), "the manifest must survive the round-trip unchanged");
    assert.equal(petStoreBundleAssetBytes(opened.manifest.assets[0]!).toString("utf8"), "idle-bytes", "asset bytes must decode");
  }

  // Key handling.
  assert.equal(reasonOf(sealed, OTHER_KEY), "decryption-failed", "a different key must not open the bundle");
  assert.equal(reasonOf(sealed, Buffer.alloc(31, 3)), "invalid-key", "a key that is not 32 bytes must be refused");
  assert.equal(reasonOf(sealed, Buffer.alloc(0)), "invalid-key", "an empty key must be refused");

  // Every byte of an AEAD container must matter, including the nonce and the tag.
  const flip = (offset: number) => {
    const copy = Buffer.from(sealed);
    copy[offset] ^= 0xff;
    return copy;
  };
  assert.equal(reasonOf(flip(sealed.length - 1)), "decryption-failed", "a modified tag must be refused");
  assert.equal(reasonOf(flip(5)), "decryption-failed", "a modified nonce must be refused");
  assert.equal(reasonOf(flip(20)), "decryption-failed", "a modified ciphertext byte must be refused");
  assert.equal(reasonOf(flip(0)), "malformed-container", "a modified magic must be refused");

  // Container-level rejections.
  assert.equal(reasonOf(Buffer.from("PPSB2", "ascii")), "malformed-container", "a short container must be refused");
  const otherVersion = Buffer.from(sealed);
  otherVersion.write("PPSB2", 0, "ascii");
  assert.equal(reasonOf(otherVersion), "unsupported-format", "an unknown container generation must be reported as such");
  assert.equal(reasonOf(sealed.subarray(0, sealed.length - 1)), "decryption-failed", "a truncated container must be refused");
  assert.equal(reasonOf(Buffer.alloc(MAX_BUNDLE_BYTES + 1)), "malformed-container", "an oversized container must be refused");
  assert.equal(reasonOf("not-a-buffer"), "malformed-container", "a non-buffer must be refused");
  assert.equal(reasonOf(undefined), "malformed-container", "a missing container must be refused");
  assert.equal(reasonOf(new Uint8Array(0)), "malformed-container", "an empty container must be refused");
  assert.equal(openPetStoreBundle(new Uint8Array(sealed), KEY).ok, true, "a Uint8Array container must be accepted");

  // Manifest validation. Each case is sealed with a real key, so these fail on the manifest
  // and not on authentication - which is the point: the manifest is only as trustworthy as
  // the checks applied after decryption.
  const base = manifest();
  assert.equal(reasonOf(sealRaw({ ...base, itemId: "" })), "invalid-manifest", "a bundle must carry an item id");
  assert.equal(reasonOf(sealRaw({ ...base, version: "" })), "invalid-manifest", "a bundle must carry a version");
  assert.equal(reasonOf(sealRaw({ ...base, assets: [] })), "invalid-manifest", "a bundle must carry at least one asset");
  assert.equal(reasonOf(sealRaw({ ...base, assets: [asset("idle", "idle.webm", "x"), asset("idle", "idle.webm", "y")] })), "invalid-manifest", "duplicate file names must be refused");
  assert.equal(reasonOf(sealRaw("not-an-object")), "invalid-manifest", "a non-object manifest must be refused");
  assert.equal(reasonOf(sealRaw([])), "invalid-manifest", "an array manifest must be refused");

  // A file name must never be able to escape the style directory.
  for (const hostile of ["../escape.webm", "sub/dir.webm", "..\\escape.webm", "C:evil.webm", ""]) {
    assert.equal(
      reasonOf(sealRaw({ ...base, assets: [asset("idle", hostile, "x")] })),
      "invalid-manifest",
      `a file name of ${JSON.stringify(hostile)} must be refused`,
    );
  }

  // The per-asset hash is what binds a name to its content.
  const honest = asset("idle", "idle.webm", "real-bytes");
  const forgedHash = { ...honest, sha256: createHash("sha256").update(Buffer.from("other-bytes")).digest("hex") };
  assert.equal(reasonOf(sealRaw({ ...base, assets: [forgedHash] })), "asset-integrity-failed", "a mismatched asset hash must be refused");
  const wrongSize = { ...honest, bytes: honest.bytes + 1 };
  assert.equal(reasonOf(sealRaw({ ...base, assets: [wrongSize] })), "asset-integrity-failed", "a mismatched byte count must be refused");
  const swapped = { ...honest, data: Buffer.from("other-bytes").toString("base64") };
  assert.equal(reasonOf(sealRaw({ ...base, assets: [swapped] })), "asset-integrity-failed", "swapped asset data must be refused");
  const oversized = { ...honest, bytes: 250 * 1024 * 1024 + 1, sha256: honest.sha256 };
  assert.equal(reasonOf(sealRaw({ ...base, assets: [oversized] })), "invalid-manifest", "an over-cap asset must be refused");

  // Sealing is deterministic for a fixed key and nonce, and distinct across nonces.
  assert.deepEqual(sealPetStoreBundle(base, KEY, NONCE), sealPetStoreBundle(base, KEY, NONCE), "a fixed key and nonce must be deterministic");
  assert.notDeepEqual(sealPetStoreBundle(base, KEY, randomBytes(12)), sealPetStoreBundle(base, KEY, randomBytes(12)), "random nonces must produce different containers");
  assert.throws(() => sealPetStoreBundle(base, Buffer.alloc(31)), /32 bytes/, "sealing with a short key must throw");
  assert.throws(() => sealPetStoreBundle(base, KEY, Buffer.alloc(11)), /12 bytes/, "sealing with a short nonce must throw");
}

run();
console.log("Pet store bundle self-test passed");
