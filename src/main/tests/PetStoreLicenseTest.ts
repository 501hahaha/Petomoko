import { strict as assert } from "node:assert";
import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import {
  decodePetStoreLicense,
  encodePetStoreLicense,
  petStoreLicenseContentKey,
  MAX_LICENSE_CODE_LENGTH,
  type PetStoreLicensePayload,
} from "../petStoreLicense";
import { PET_STORE_LICENSE_PUBLIC_KEYS } from "../petStoreLicenseKey";
import { isPetStoreLicenseKeyAllowedForItem } from "../petStoreLicenseKeyPolicy";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();

const otherKeys = generateKeyPairSync("ed25519");
const otherPublicKeyPem = otherKeys.publicKey.export({ type: "spki", format: "pem" }).toString();
const otherPrivateKeyPem = otherKeys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const KEYS = { k1: publicKeyPem };
const CONTENT_ID = "a".repeat(64);

/** Unpadded base64url, as the wire format requires. */
function base64url(bytes: Buffer): string {
  return bytes.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function payload(overrides: Partial<PetStoreLicensePayload> = {}): PetStoreLicensePayload {
  return {
    licenseId: "lic-0001",
    itemId: "style.penguin.noir",
    issuedAt: "2026-10-01T00:00:00.000Z",
    contentKey: base64url(Buffer.alloc(32, 7)),
    contentId: CONTENT_ID,
    ...overrides,
  };
}

function issue(overrides: Partial<PetStoreLicensePayload> = {}, keyId = "k1"): string {
  return encodePetStoreLicense(payload(overrides), keyId, privateKeyPem);
}

function reasonOf(code: unknown, keys: Readonly<Record<string, string>> = KEYS, now?: number): string {
  const result = decodePetStoreLicense(code, keys, now);
  assert.equal(result.ok, false, `expected failure for ${JSON.stringify(code)}`);
  return result.ok ? "unexpected-success" : result.reason;
}

/** Builds a code with a valid signature over an arbitrary (possibly invalid) payload object. */
function signRawPayload(rawPayload: unknown, keyId = "k1"): string {
  const payloadPart = Buffer.from(JSON.stringify(rawPayload), "utf8").toString("base64")
    .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  const signature = sign(null, Buffer.from(`PPS1.${keyId}.${payloadPart}`, "ascii"), privateKeyPem);
  const sigPart = signature.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return `PPS1.${keyId}.${payloadPart}.${sigPart}`;
}

function run(): void {
  const future = Date.parse("2026-10-01T00:00:00.000Z");

  // The dedicated first-SKU key is scoped, while the legacy key and injected test keys retain
  // their previous unrestricted behavior.
  assert.equal(isPetStoreLicenseKeyAllowedForItem("guga-v1-20261012", "style.penguin.fixture.v1"), false);
  assert.equal(isPetStoreLicenseKeyAllowedForItem("k1", "style.penguin.fixture.v1"), true);
  assert.equal(isPetStoreLicenseKeyAllowedForItem("test_k1", "style.penguin.fixture.v1"), true);

  // The shipped table pins the owner's issuance keys, so the paid path is live. Two properties
  // have to keep holding: an unconfigured table still fails every code closed, and every pinned
  // entry is a usable Ed25519 key rather than a placeholder or a truncated paste.
  assert.equal(decodePetStoreLicense(issue(), {}).ok, false, "an empty key table must never produce a payload");
  assert.equal(reasonOf(issue(), {}), "key-not-configured", "an unconfigured key table must fail every code");
  const shippedKeyIds = Object.keys(PET_STORE_LICENSE_PUBLIC_KEYS);
  assert.ok(shippedKeyIds.length > 0, "the shipped table must pin at least one issuance key");
  for (const keyId of shippedKeyIds) {
    assert.match(keyId, /^[A-Za-z0-9_-]{1,32}$/, `shipped key id ${keyId} must satisfy the codec's own pattern`);
    const pinned = createPublicKey(PET_STORE_LICENSE_PUBLIC_KEYS[keyId]!);
    assert.equal(pinned.asymmetricKeyType, "ed25519", `shipped key ${keyId} must be Ed25519`);
    // A code signed by another key must fail on the signature, not on `unknown-key`: the second
    // would mean the id the CLI mints under is not the id this build pins, and every real code
    // would be refused for a reason that looks like the buyer's fault.
    assert.equal(
      reasonOf(issue(), PET_STORE_LICENSE_PUBLIC_KEYS, future),
      "invalid-signature",
      `a foreign signature must be rejected by pinned key ${keyId}, not by a missing pin`,
    );
  }

  // Round-trip.
  const issued = issue();
  const verified = decodePetStoreLicense(issued, KEYS, future);
  assert.equal(verified.ok, true, "a freshly issued code must verify");
  if (verified.ok) {
    assert.equal(verified.keyId, "k1", "the verified result must report the signing key id");
    assert.deepEqual(verified.payload, payload(), "the verified payload must survive the round-trip unchanged");
    assert.equal(petStoreLicenseContentKey(verified.payload).length, 32, "the content key must decode to 32 bytes");
  }

  // Pasted codes carry stray whitespace and line wrapping.
  assert.equal(decodePetStoreLicense(`  ${issued.slice(0, 20)}\n${issued.slice(20)}  `, KEYS, future).ok, true, "surrounding whitespace must be tolerated");

  // Tamper detection.
  const [prefix, keyId, payloadPart, sigPart] = issued.split(".");
  const flippedPayload = `${payloadPart.slice(0, -1)}${payloadPart.endsWith("A") ? "B" : "A"}`;
  assert.equal(reasonOf(`${prefix}.${keyId}.${flippedPayload}.${sigPart}`, KEYS, future), "invalid-signature", "a mutated payload must not verify");
  // Mutate a middle byte so the signature still decodes to 64 bytes and actually reaches the
  // verification step, rather than being rejected earlier as a malformed encoding.
  const signatureMidpoint = Math.floor(sigPart.length / 2);
  const flippedSig = `${sigPart.slice(0, signatureMidpoint)}${sigPart[signatureMidpoint] === "A" ? "B" : "A"}${sigPart.slice(signatureMidpoint + 1)}`;
  assert.notEqual(flippedSig, sigPart, "the fixture must actually change the signature");
  assert.equal(reasonOf(`${prefix}.${keyId}.${payloadPart}.${flippedSig}`, KEYS, future), "invalid-signature", "a mutated signature must not verify");

  // Non-canonical base64url is refused outright. Trailing bits that do not round-trip would
  // otherwise let one signature be re-spelled into a second valid-looking code string, so a
  // code has exactly one canonical spelling. "B" and "C" both carry non-zero trailing bits.
  const nonCanonicalSig = `${sigPart.slice(0, -1)}${sigPart.endsWith("B") ? "C" : "B"}`;
  assert.notEqual(nonCanonicalSig, sigPart, "the fixture must actually change the signature encoding");
  assert.equal(reasonOf(`${prefix}.${keyId}.${payloadPart}.${nonCanonicalSig}`, KEYS, future), "malformed-code", "a non-canonical signature encoding must be refused");
  // A signature is bound to one exact byte string: grafting it onto another code must fail.
  const otherPayloadPart = issue({ contentId: "b".repeat(64) }).split(".")[2];
  assert.notEqual(otherPayloadPart, payloadPart, "the fixture must actually differ");
  assert.equal(decodePetStoreLicense(`${prefix}.${keyId}.${otherPayloadPart}.${sigPart}`, KEYS, future).ok, false, "a signature must not transfer to a different payload");

  // The key id is part of the signed input. Relabel a code to a DIFFERENT id that resolves to
  // the SAME public key: rejecting this is the only thing that actually demonstrates the id is
  // signed. Swapping to an unpinned id would be caught by the table lookup and prove nothing.
  const bothIdsSameKey = { k1: publicKeyPem, k2: publicKeyPem };
  assert.equal(
    reasonOf(`${prefix}.k2.${payloadPart}.${sigPart}`, bothIdsSameKey, future),
    "invalid-signature",
    "relabelling the key id must break the signature even when both ids resolve to the same key",
  );

  // The key id is inside the signed input, so it cannot be swapped or hidden.
  assert.equal(reasonOf(issue({}, "k1").replace(".k1.", ".k2."), KEYS, future), "unknown-key", "swapping to an unpinned key id must fail");
  // The key id comes from the code, so only own properties may be resolved.
  //
  // This is deliberately built so a plain `publicKeys[keyId]` index FAILS it: the inherited
  // value has to be a *usable* key, otherwise both lookups fail identically and the test
  // proves nothing. Rewriting `__proto__`/`constructor` ids into the code cannot show this,
  // because that also changes the signed input and the signature check rejects it first.
  const inheritedKeys = Object.create({ k1: publicKeyPem }) as Record<string, string>;
  const inheritedResult = decodePetStoreLicense(issue(), inheritedKeys, future);
  assert.equal(inheritedResult.ok, false, "a key reachable only through the prototype chain must not verify a code");
  assert.equal(
    inheritedResult.ok ? "verified" : inheritedResult.reason,
    "key-not-configured",
    "an inherited key must not count as a configured key",
  );
  assert.equal(reasonOf(issue({}, "k1"), { k1: otherPublicKeyPem }, future), "invalid-signature", "a key id pinned to the wrong key must not verify");
  // Rotation must be additive: introducing a new key id cannot invalidate already-issued codes.
  assert.equal(
    decodePetStoreLicense(issue({}, "k1"), { k1: publicKeyPem, k2: otherPublicKeyPem }, future).ok,
    true,
    "pinning an additional key id must keep codes issued under the existing id verifiable",
  );
  // A genuine second-key code, signed by that key: the table must dispatch on the key id.
  const secondKeyCode = encodePetStoreLicense(payload(), "k2", otherPrivateKeyPem);
  const rotated = decodePetStoreLicense(secondKeyCode, { k1: publicKeyPem, k2: otherPublicKeyPem }, future);
  assert.equal(rotated.ok, true, "a code issued under the new key id must verify while the old id is still pinned");
  if (rotated.ok) assert.equal(rotated.keyId, "k2", "the result must report the key id that verified it");
  assert.equal(
    decodePetStoreLicense(secondKeyCode, { k1: publicKeyPem }, future).ok,
    false,
    "a code under an unpinned key id must fail even when its bytes are valid",
  );

  // Format tag is authenticated too.
  assert.equal(reasonOf(issued.replace("PPS1.", "PPS2."), KEYS, future), "unsupported-format", "a different format tag must be rejected");
  assert.equal(reasonOf(issued.replace("PPS1.", "pps1."), KEYS, future), "unsupported-format", "the format tag is case-sensitive");

  // Structural rejections.
  assert.equal(reasonOf(undefined, KEYS, future), "malformed-code", "a non-string must be rejected");
  assert.equal(reasonOf(42, KEYS, future), "malformed-code", "a number must be rejected");
  assert.equal(reasonOf("", KEYS, future), "malformed-code", "an empty string must be rejected");
  assert.equal(reasonOf("PPS1.k1.only-three", KEYS, future), "malformed-code", "a three-part code must be rejected");
  assert.equal(reasonOf(`${issued}.extra`, KEYS, future), "malformed-code", "a five-part code must be rejected");
  assert.equal(reasonOf(`PPS1.k1.!!!.${sigPart}`, KEYS, future), "malformed-code", "non-base64url payload characters must be rejected");
  assert.equal(reasonOf(`PPS1.k1.${payloadPart}.short`, KEYS, future), "malformed-code", "a short signature must be rejected");
  // The outer length bound is a cheap pre-filter, not an independently reachable rule: the
  // largest well-formed code is ~2857 chars (a 2048-byte payload and an 86-char signature), so
  // anything over MAX_LICENSE_CODE_LENGTH would also fail the payload bound. Removing the
  // pre-filter therefore changes only how much work bad input causes, not the verdict - which
  // is why this assertion is stated as "rejected", not "rejected for being too long".
  assert.ok("x".repeat(MAX_LICENSE_CODE_LENGTH + 1).length > MAX_LICENSE_CODE_LENGTH, "the fixture must exceed the bound");
  assert.equal(reasonOf("x".repeat(MAX_LICENSE_CODE_LENGTH + 1), KEYS, future), "malformed-code", "an oversized input must be rejected");
  const wellFormedButLarge = `PPS1.k1.${"A".repeat(MAX_LICENSE_CODE_LENGTH)}.${"A".repeat(86)}`;
  assert.equal(reasonOf(wellFormedButLarge, KEYS, future), "malformed-code", "a well-formed but oversized code must be rejected");

  // Signature-valid but semantically invalid payloads must still be refused.
  assert.equal(reasonOf(signRawPayload({ ...payload(), contentId: "not-a-hash" }), KEYS, future), "invalid-payload", "a malformed content id must be refused");
  assert.equal(reasonOf(signRawPayload({ ...payload(), itemId: "bad item id!" }), KEYS, future), "invalid-payload", "a malformed item id must be refused");
  assert.equal(reasonOf(signRawPayload({ ...payload(), issuedAt: "not-a-date" }), KEYS, future), "invalid-payload", "a malformed issue time must be refused");
  assert.equal(reasonOf(signRawPayload({ ...payload(), contentKey: "AAAA" }), KEYS, future), "invalid-payload", "a content key that is not 32 bytes must be refused");
  assert.equal(reasonOf(signRawPayload({ ...payload(), expiresAt: "whenever" }), KEYS, future), "invalid-payload", "a malformed expiry must be refused");
  assert.equal(reasonOf(signRawPayload("not-an-object"), KEYS, future), "invalid-payload", "a non-object payload must be refused");
  assert.equal(reasonOf(signRawPayload({ ...payload(), itemId: undefined }), KEYS, future), "invalid-payload", "a missing required field must be refused");

  // Expiry.
  const expired = issue({ expiresAt: "2026-09-30T00:00:00.000Z" });
  assert.equal(reasonOf(expired, KEYS, future), "expired", "a past expiry must be refused");
  assert.equal(decodePetStoreLicense(expired, KEYS, Date.parse("2026-09-29T00:00:00.000Z")).ok, true, "a code must verify before its expiry");
  assert.equal(decodePetStoreLicense(issue({ expiresAt: "2026-10-02T00:00:00.000Z" }), KEYS, future).ok, true, "a future expiry must verify");
  assert.equal(decodePetStoreLicense(issued, KEYS, Date.parse("2099-01-01T00:00:00.000Z")).ok, true, "a non-expiring code must not age out");

  // The content key round-trips across DIFFERENT spellings of the same code. Comparing two
  // decodes of one string would be vacuous: encoding is deterministic, so both would be
  // byte-identical. The re-wrapped spelling is what actually varies the input.
  const keyA = decodePetStoreLicense(issued, KEYS, future);
  const keyFromWrapped = decodePetStoreLicense(`  ${issued.slice(0, 30)}\n${issued.slice(30)}\t`, KEYS, future);
  assert.equal(keyFromWrapped.ok, true, "a whitespace-wrapped spelling must verify");
  assert.equal(
    keyA.ok && keyFromWrapped.ok && keyA.payload.contentKey === keyFromWrapped.payload.contentKey,
    true,
    "the content key must be identical across spellings of the same code",
  );
  assert.notEqual(
    keyA.ok && keyFromWrapped.ok && keyA.payload.licenseId === keyFromWrapped.payload.licenseId,
    false,
    "the whole payload must be identical across spellings, not just the key",
  );
  const reKeyed = encodePetStoreLicense(payload({ contentKey: base64url(Buffer.alloc(32, 9)) }), "k1", privateKeyPem);
  const reKeyedResult = decodePetStoreLicense(reKeyed, KEYS, future);
  assert.equal(reKeyedResult.ok, true, "a differently-keyed payload must still verify when signed correctly");
  if (reKeyedResult.ok) {
    assert.notEqual(reKeyedResult.payload.contentKey, keyA.ok ? keyA.payload.contentKey : "", "a different content key must decode differently");
    assert.equal(petStoreLicenseContentKey(reKeyedResult.payload).length, 32, "the alternate content key must still decode to 32 bytes");
  }
  // Standard base64 padding is not part of the wire format; the validator must not accept it.
  assert.equal(
    reasonOf(signRawPayload({ ...payload(), contentKey: Buffer.alloc(32, 9).toString("base64") }), KEYS, future),
    "invalid-payload",
    "a padded (non-url-safe) content key must be refused",
  );
}

run();
console.log("Pet store license self-test passed");
