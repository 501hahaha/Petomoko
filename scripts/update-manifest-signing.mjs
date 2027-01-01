import { sign, verify, createPrivateKey } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Canonical absolute path for repository-boundary comparisons.
 *
 * `fs.realpathSync` does NOT expand Windows 8.3 short names: `realpathSync('E:\\...\\PENGUI~1')`
 * returns the alias unchanged. An aliased path then misses the repository prefix match, so
 * `relative()` yields a `..` path that this gate reads as "outside the repository" and lets
 * through - which would accept a signing key physically stored inside the checkout. The native
 * implementation resolves through the file handle and returns the long path.
 */
function canonicalPath(candidate) {
  const resolved = resolve(candidate);
  try {
    return realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

const root = canonicalPath(resolve(fileURLToPath(new URL("..", import.meta.url))));
const keySource = resolve(root, "src/main/updateManifestSigningKey.ts");
const publicErrorCodes = new Set([
  "usage: node scripts/update-manifest-signing.mjs <sign|verify> [manifest-path]",
  "signing-key-not-configured",
  "signing-key-unavailable",
  "signing-key-repository-path-rejected",
  "signing-key-must-be-ed25519",
  "pinned-update-public-key-unavailable",
  "detached-signature-unavailable",
  "update-manifest-signature-invalid",
]);

class SigningCliError extends Error {
  constructor(code) {
    super(code);
    this.name = "SigningCliError";
    this.code = code;
  }
}

function fail(code) {
  throw new SigningCliError(code);
}

export function getPinnedPublicKeyPem() {
  let source;
  try {
    source = readFileSync(keySource, "utf8");
  } catch {
    fail("pinned-update-public-key-unavailable");
  }
  const match = /^export const UPDATE_MANIFEST_PUBLIC_KEY_PEM = ("(?:\\.|[^"\\])*");$/m.exec(source);
  if (!match) fail("pinned-update-public-key-unavailable");
  let key;
  try {
    key = JSON.parse(match[1]);
  } catch {
    fail("pinned-update-public-key-unavailable");
  }
  if (!key.includes("BEGIN PUBLIC KEY") || !key.includes("END PUBLIC KEY")) fail("pinned-update-public-key-unavailable");
  return key;
}

export function signManifestBytes(manifestBytes, privateKeyPem) {
  const privateKey = createPrivateKey(privateKeyPem);
  if (privateKey.asymmetricKeyType !== "ed25519") fail("signing-key-must-be-ed25519");
  return sign(null, manifestBytes, privateKey).toString("base64");
}

export function verifyManifestBytes(manifestBytes, signatureText, publicKeyPem) {
  const signature = Buffer.from(signatureText.trim(), "base64");
  if (!signature.length || signature.toString("base64") !== signatureText.trim()) return false;
  return verify(null, manifestBytes, publicKeyPem, signature);
}

function privateKeyFromEnvironment() {
  const configuredPath = process.env.PENGUIN_UPDATE_SIGNING_KEY_PATH?.trim();
  if (!configuredPath) fail("signing-key-not-configured");
  const candidate = resolve(configuredPath);
  if (!existsSync(candidate) || !lstatSync(candidate).isFile() || lstatSync(candidate).isSymbolicLink()) fail("signing-key-unavailable");
  const realPath = canonicalPath(candidate);
  // `relative` returns an absolute path when root and the key sit on different Windows volumes;
  // that counts as outside the repository. Comparing `isAbsolute(realPath)` here would be
  // always-false for a realpath result and would silently disable this gate.
  const relativePath = relative(root, realPath);
  if (!relativePath || relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath)) {
    fail("signing-key-repository-path-rejected");
  }
  return readFileSync(realPath);
}

function manifestPathFromArgs() {
  const candidate = process.argv[3] || "update-manifest.json";
  return resolve(process.cwd(), candidate);
}

function run() {
  const mode = process.argv[2];
  const manifestPath = manifestPathFromArgs();
  const signaturePath = `${manifestPath}.sig`;
  const manifestBytes = readFileSync(manifestPath);
  if (mode === "sign") {
    const signature = signManifestBytes(manifestBytes, privateKeyFromEnvironment());
    writeFileSync(signaturePath, `${signature}\n`, { mode: 0o600 });
    process.stdout.write("Update manifest signed. Detached signature written beside the manifest.\n");
    return;
  }
  if (mode === "verify") {
    if (!existsSync(signaturePath) || !lstatSync(signaturePath).isFile()) fail("detached-signature-unavailable");
    const signatureText = readFileSync(signaturePath, "utf8").trim();
    if (!verifyManifestBytes(manifestBytes, signatureText, getPinnedPublicKeyPem())) fail("update-manifest-signature-invalid");
    process.stdout.write("Update manifest signature is valid for the pinned public key.\n");
    return;
  }
  fail("usage: node scripts/update-manifest-signing.mjs <sign|verify> [manifest-path]");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    run();
  } catch (error) {
    const code = error instanceof SigningCliError && publicErrorCodes.has(error.code) ? error.code : "update-manifest-signing-failed";
    process.stderr.write(`${code}\n`);
    process.exitCode = 1;
  }
}
