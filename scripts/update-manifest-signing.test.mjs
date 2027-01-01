import assert from "node:assert/strict";
import { generateKeyPairSync, createPublicKey } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getPinnedPublicKeyPem, signManifestBytes, verifyManifestBytes } from "./update-manifest-signing.mjs";

const scriptPath = fileURLToPath(new URL("./update-manifest-signing.mjs", import.meta.url));
const testRoot = mkdtempSync(join(tmpdir(), "penguin-update-signing-test-"));

try {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const manifestBytes = Buffer.from('{"product":"penguin-desktop-pet","latestVersion":"1.0.10"}\n', "utf8");
  const signature = signManifestBytes(manifestBytes, privateKey.export({ type: "pkcs8", format: "pem" }));

  assert.equal(verifyManifestBytes(manifestBytes, signature, publicKey), true, "temporary Ed25519 key should verify signed manifest bytes");
  assert.equal(verifyManifestBytes(Buffer.from(`${manifestBytes.toString("utf8")} `), signature, publicKey), false, "changed manifest bytes must fail verification");
  assert.equal(verifyManifestBytes(manifestBytes, "not-base64!", publicKey), false, "malformed signature text must fail verification");
  assert.throws(() => signManifestBytes(manifestBytes, "not-a-private-key"), "invalid private key must be rejected");

  const pinnedKey = createPublicKey(getPinnedPublicKeyPem());
  assert.equal(pinnedKey.asymmetricKeyType, "ed25519", "the CLI must extract a valid pinned Ed25519 public key");

  const manifestPath = join(testRoot, "manifest.json");
  const privateKeyPath = join(testRoot, "temporary-private.pem");
  writeFileSync(manifestPath, manifestBytes);
  writeFileSync(privateKeyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });

  const runCli = (args, extraEnvironment = {}) => spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: testRoot,
    encoding: "utf8",
    env: { ...process.env, ...extraEnvironment },
  });

  const signed = runCli(["sign", manifestPath], { PENGUIN_UPDATE_SIGNING_KEY_PATH: privateKeyPath });
  assert.equal(signed.status, 0, "CLI should sign with an external temporary test key");
  assert.equal(signed.stdout, "Update manifest signed. Detached signature written beside the manifest.\n");
  assert.equal(signed.stderr, "");
  assert.equal(signed.stdout.includes(testRoot), false, "success output must not expose local paths");
  assert.equal(signed.stdout.includes("PRIVATE KEY"), false, "success output must not expose key material");

  const verified = runCli(["verify", manifestPath]);
  assert.notEqual(verified.status, 0, "a temporary signature must not bypass the production pinned verifier key");
  assert.equal(verified.stderr, "update-manifest-signature-invalid\n");
  assert.equal(verified.stderr.includes(testRoot), false, "verification errors must not expose local paths");

  const repositoryKeyPath = fileURLToPath(import.meta.url);
  const rejected = runCli(["sign", manifestPath], { PENGUIN_UPDATE_SIGNING_KEY_PATH: repositoryKeyPath });
  assert.notEqual(rejected.status, 0, "CLI must reject repository-local key paths");
  assert.equal(rejected.stderr, "signing-key-repository-path-rejected\n");
  assert.equal(rejected.stderr.includes(resolve(repositoryKeyPath)), false, "key path rejection must not echo the path");

  const missingManifestPath = join(testRoot, "missing-private-location-must-not-appear.json");
  const ioFailure = runCli(["verify", missingManifestPath]);
  assert.notEqual(ioFailure.status, 0);
  assert.equal(ioFailure.stderr, "update-manifest-signing-failed\n", "filesystem exceptions must map to a stable generic error");
  assert.equal(ioFailure.stderr.includes(testRoot), false, "filesystem errors must not expose absolute paths");

  const detachedSignature = readFileSync(`${manifestPath}.sig`, "utf8");
  assert.equal(detachedSignature.trim(), signature, "CLI output must contain the raw manifest's Base64 Ed25519 signature");
  process.stdout.write("Temporary-key updater signing and CLI boundary checks passed.\n");
} finally {
  rmSync(testRoot, { recursive: true, force: true });
}
