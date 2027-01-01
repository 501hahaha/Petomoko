import assert from "node:assert/strict";
import { constants, generateKeyPairSync, privateDecrypt, sign } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { PetStoreDeviceKey } from "../petStoreDeviceKey";
import { openProtectedPetPackage, protectedPetByteStream, protectedPetOwner, sealProtectedPetPackage, type PetStoreDevicePublicKey } from "../petStoreProtectedBundle";
import { ProtectedPetStyles } from "../petStoreProtectedInstall";

function fixtureDevice() {
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const device: PetStoreDeviceKey = {
    async publicKey() { return keys.publicKey.export({ format: "jwk" }) as PetStoreDevicePublicKey; },
    async prove(message) { return sign("sha256", message, keys.privateKey); },
    async unwrap(wrapped) {
      return privateDecrypt({ key: keys.privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(wrapped, "base64url"));
    },
  };
  return { device, publicKey: keys.publicKey };
}

test("protected purchase stays encrypted and survives an offline reopen", async () => {
  const folder = mkdtempSync(join(tmpdir(), "penguin-protected-test-"));
  try {
    const signer = generateKeyPairSync("ed25519");
    const keys = { fixture: signer.publicKey.export({ type: "spki", format: "pem" }) as string };
    const allowed = fixtureDevice();
    const other = fixtureDevice();
    const video = readFileSync("video/alpha-webm/IDLE.webm");
    const owner = protectedPetOwner("purchased-user");
    const packageFor = (version: string) => sealProtectedPetPackage({
      itemId: "fixture-item", version, title: "Fixture", owner, deviceKey: allowed.publicKey,
      assets: [{ state: "idle", bytes: video }], keyId: "fixture", signingKey: signer.privateKey,
    });
    const original = packageFor("1");
    assert.equal(original.subarray(0, 5).toString(), "PPSB2");
    const store = new ProtectedPetStyles(folder, allowed.device, keys);
    const installed = await store.install(original, owner, () => true, () => assert.fail("unexpected rollback"));
    const directory = join(folder, installed.style.id);
    assert.deepEqual(readdirSync(directory), ["style.ppsb"]);
    assert.deepEqual(readFileSync(join(directory, "style.ppsb")), original);
    assert.equal(installed.style.source, "cloud");

    const reopened = await new ProtectedPetStyles(folder, allowed.device, keys).open(installed.style.id, owner);
    try {
      const stream = protectedPetByteStream(reopened.bundle, reopened.key, 0, 260_000, 280_000);
      assert.deepEqual(Buffer.from(await new Response(stream).arrayBuffer()), video.subarray(260_000, 280_001));
    } finally { await reopened.close(); }
    await assert.rejects(new ProtectedPetStyles(folder, other.device, keys).open(installed.style.id, owner), /protected-device-mismatch/);
    await assert.rejects(store.open(installed.style.id, protectedPetOwner("different-account")), /protected-style-invalid/);
    let rolledBack = false;
    await assert.rejects(store.install(packageFor("2"), owner, () => false, () => { rolledBack = true; }), /protected-style-settings-failed/);
    assert(rolledBack);
    assert.deepEqual(readdirSync(directory), ["style.ppsb"]);
    assert.deepEqual(readFileSync(join(directory, "style.ppsb")), original);

    const changed = Buffer.from(original);
    changed[changed.length - 1] ^= 1;
    assert.equal(openProtectedPetPackage(changed, keys), undefined);
    writeFileSync(join(directory, "style.ppsb"), changed);
    const changedOnDisk = await store.open(installed.style.id, owner);
    try {
      const first = protectedPetByteStream(changedOnDisk.bundle, changedOnDisk.key, 0, 0, 31);
      assert.deepEqual(Buffer.from(await new Response(first).arrayBuffer()), video.subarray(0, 32));
      const last = protectedPetByteStream(changedOnDisk.bundle, changedOnDisk.key, 0, video.length - 32, video.length - 1);
      await assert.rejects(new Response(last).arrayBuffer());
    } finally { await changedOnDisk.close(); }
    assert.equal(openProtectedPetPackage(Buffer.from("PPSB1"), keys), undefined);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test("protected purchases retain named custom actions and authenticate their bytes after reopening", async () => {
  const folder = mkdtempSync(join(tmpdir(), "penguin-protected-actions-"));
  try {
    const signer = generateKeyPairSync("ed25519");
    const allowed = fixtureDevice();
    const owner = protectedPetOwner("purchased-user");
    const store = new ProtectedPetStyles(folder, allowed.device, { fixture: signer.publicKey.export({ type: "spki", format: "pem" }) as string });
    const custom = { state: "custom-0a0f0976-2087-4b5a-825c-e0d7131f3b14", name: "思考", bytes: Buffer.alloc(300_000, 23) } as const;
    const input = { itemId: "fixture-item", version: "1", title: "Fixture", owner, deviceKey: allowed.publicKey,
      assets: [{ state: "idle", bytes: Buffer.alloc(100, 17) } as const, custom], keyId: "fixture", signingKey: signer.privateKey };
    assert.throws(() => sealProtectedPetPackage({ ...input, assets: [...input.assets, custom] }), /protected-package-input-invalid/);
    assert.throws(() => sealProtectedPetPackage({ ...input, assets: [input.assets[0], { ...custom, name: "bad\nname" }] }), /protected-package-input-invalid/);
    const packageBytes = sealProtectedPetPackage(input);
    const { style } = await store.install(packageBytes, owner, () => true, () => assert.fail("unexpected rollback"));
    assert.deepEqual(style.configuredStates, ["idle"]);
    assert.deepEqual(style.customStates, [{ id: custom.state, name: custom.name, fileName: `${custom.state}.webm` }]);
    assert.deepEqual(readdirSync(join(folder, style.id)), ["style.ppsb"]);
    const reopened = await store.open(style.id, owner);
    try {
      assert.deepEqual(reopened.bundle.header.assets[1], { state: custom.state, name: custom.name, size: custom.bytes.length });
      const stream = protectedPetByteStream(reopened.bundle, reopened.key, 1, 260_000, 280_000);
      assert.deepEqual(Buffer.from(await new Response(stream).arrayBuffer()), custom.bytes.subarray(260_000, 280_001));
    } finally { await reopened.close(); }
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
