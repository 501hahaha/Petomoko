import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

function git(...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" });
}

function splitNullSeparated(value) {
  return value.split("\0").map((item) => item.trim()).filter(Boolean);
}

const privateSourcePaths = [
  ".agents",
  ".claude",
  ".codex",
  "AGENTS.md",
  "PROJECT_MEMORY.md",
  "graphify-out",
  "docs/project-intelligence",
  "docs/private-plans",
  "docs/plans",
  "docs/validation",
  "docs/deploy",
  "promo",
  "scripts/promo",
  "scripts/pet-store",
  "miniprogram",
  "scripts/wechat-mini-program",
  "out/wechat-mini-program",
  "src/main/petStoreService",
  "scripts/pet-store-service",
];

function isPrivateSourcePath(file) {
  const path = file.toLowerCase();
  return privateSourcePaths.some((entry) => {
    const root = entry.toLowerCase();
    return path === root || path.startsWith(root + "/");
  });
}

function checkSourceRef(ref) {
  try {
    const commit = git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}").trim();
    const privateCommit = git(
      "log", "--full-history", "-1", "--format=%h", commit, "--",
      ...privateSourcePaths.map((path) => ":(icase,literal)" + path),
    ).trim();
    if (privateCommit) {
      console.error("Public source boundary failed: the selected ref reaches private project files (commit " + privateCommit + ").");
      process.exitCode = 1;
      return;
    }
    console.log("Public source boundary passed for the history reachable from " + commit.slice(0, 12) + ".");
  } catch {
    console.error("Could not inspect the selected public source ref.");
    process.exitCode = 2;
  }
}

const args = process.argv.slice(2);
if (args.length) {
  if (args.length === 2 && args[0] === "--source-ref") {
    checkSourceRef(args[1]);
  } else {
    console.error("Usage: node scripts/check-public-release.mjs [--source-ref <ref>]");
    process.exitCode = 2;
  }
  // The explicit-ref mode checks history independently of the working tree.
  process.exit();
}

function candidateFiles() {
  const tracked = splitNullSeparated(git("ls-files", "-z"));
  const untracked = splitNullSeparated(git("ls-files", "-z", "--others", "--exclude-standard"));
  return [...new Set([...tracked, ...untracked])].sort();
}

function readTextFile(file) {
  const absolutePath = resolve(root, file);
  if (!existsSync(absolutePath) || !lstatSync(absolutePath).isFile()) return null;
  const extension = extname(file).toLowerCase();
  const textExtensions = new Set([
    ".cjs", ".css", ".html", ".js", ".json", ".mjs", ".md", ".ps1", ".sh", ".ts", ".tsx", ".txt", ".yml", ".yaml",
  ]);
  if (!textExtensions.has(extension)) return null;
  const buffer = readFileSync(absolutePath);
  if (buffer.includes(0)) return null;
  return buffer.toString("utf8");
}

const findings = [];
const sensitiveFileName = /(^|\/)(?:\.env(?:\.[^/]+)?|(?:credentials?|secrets?|tokens?|sessions?|cookies?)\.(?:json|txt|yaml|yml)|[^/]+\.(?:pem|key|p12|pfx|jks|keystore|db|sqlite|sqlite3|log|bak|backup|jsonl)|(?:release|diagnostics?|diag-export|screenshots?|display-check(?:-[^/]+)?)(?:\/|$)|(?:actual-primary-fullscreen|after-prompt-sent|current-page-screenshot|current-primary-fullscreen|external-agent-screen[^/]*|external-fullscreen[^/]*|full-screen[^/]*|fullscreen[^/]*|primary-screen-screenshot|verify-chatgpt-send)\.(?:png|jpe?g))/i;
const personalPathPatterns = [
  /[A-Za-z]:\/+Users\/+(?!\.\.\.|<)[A-Za-z0-9][A-Za-z0-9._-]{1,}(?:\/|$)/,
  /[A-Za-z]:\\+Users\\+(?!\.\.\.|<)[A-Za-z0-9][A-Za-z0-9._-]{1,}(?:\\|$)/,
  /\/Users\/(?!\.\.\.|<)[A-Za-z0-9][A-Za-z0-9._-]{1,}(?:\/|$)/,
  /\/home\/(?!\.\.\.|<)[A-Za-z0-9][A-Za-z0-9._-]{1,}(?:\/|$)/,
];
const emailPattern = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
const privateKeyPattern = /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/;
const tokenPattern = /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AIza[A-Za-z0-9_-]{20,})\b/;
const assignedSecretPattern = /\b(?:api[_-]?key|app[_-]?secret|access[_-]?token|refresh[_-]?token|client[_-]?secret|password)\b\s*[:=]\s*["'`][^"'`\r\n]{8,}["'`]/i;

function addFinding(file, reason) {
  findings.push(`${file}: ${reason}`);
}

/**
 * Fixture matches that are known test data rather than live secrets, keyed by repository-relative
 * path and then by the SHA-256 of the matched text.
 *
 * Hashed rather than written out, for two reasons. This scanner is itself a scanned file, so
 * embedding the literals would make it report itself; and exempting a whole file would blind the
 * check. Keying on the matched value keeps every file under full scrutiny - a real secret added to
 * one of these files later has a different hash and is still reported. Adding an entry asserts
 * that the underlying value is not a credential, so keep the list minimal and value-exact.
 *
 * `src/main/tests/BalanceQuotaTest.ts` is the quota-sanitizer regression test. It deliberately
 * pushes path-shaped, token-shaped and key-shaped strings through the sanitizer, so its fixtures
 * are exactly what these patterns exist to catch: one Windows-style user path, one POSIX-style
 * user path, one token-shaped string, one email-shaped URL authority, and four key-shaped
 * assignments. The remaining fixtures use disposable Git identities, example URLs, synthetic
 * home paths for redaction checks and mock quota values. Deliberately left unexempted: a private-key header or a tracked-but-ignored file.
 */
const fixtureAllowlist = new Map([
  ["src/main/projectIntelligence/tests/ProjectHubTest.ts", new Set([
    "4ada13041b00bcbe2e1e21586c350cd6796d2590d0026437021105570494e146",
    "f69a09bbcae4c313f0342f581223bdfc4a9188f2d941c9ffe4c30465ab14ceb0",
  ])],
  ["src/main/projectIntelligence/tests/ProjectHubSafetyTest.ts", new Set([
    "64b67961ac65cf17073d8bb28a595850c6258658cf22b46f92b122e6f04f1e8a",
  ])],
  ["src/main/channels/tests/QQChannelAdapterTest.ts", new Set([
    "005f41a0b15449b547e18f4827fa132c9c477e061dd9947eaaf6376e1b644df5",
  ])],
  ["src/main/tests/PetStoreClientTest.ts", new Set([
    "8e2f9bb6125ffc2efa31037a41a35c3d83805dd9824e4f52298741d40778fa28",
  ])],
  ["src/main/tests/BalanceQuotaTest.ts", new Set([
    "95837ca454f5458065c4a775dea06d5f51a76dcaea100943874ff076887e8496",
    "e0e4727e02fcead33f5976234a4f2b8c664085f7e519144923cb9a575b06ab15",
    "a1126d54810ba2ff31a1eb18e31fa7f65240d7fbfb9ddda7bcf188b07928658a",
    "d72e040c8c34bfb598dfe969cd26264b9f65026ae57aa1d9096dc98103d6f590",
    "bf62144d282176d9063e2d4aa6d29e69fd096415a58a651d81e4719afe1e99a8",
    "46f5e651c1e373d31f0f764a91cadc7040543b3a16489aadbff856571d76a48d",
    "ce851de977e7479b8dd254f43e0fbfcf099db9759e749a095d88f3101a00d28b",
    "5ec6df92470167b2178a868971417f715cea04b80bb389fd47a578723500305f",
    "e752eb2c392f8542acdcc67a6ecfccf03cdb2cec4521aadf20558761628a9dfe",
    "f49cf9cf5c4ed5f5e6bb69e05068266da99d73669046dd19793214df4e935dc0",
  ])],
]);

/** Matches are compared by digest so this file never has to contain the value it exempts. */
function fixtureKey(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** Pattern groups paired with the reason reported when they match unexempted text. */
const contentRules = [
  [personalPathPatterns, "contains a concrete personal home/project path"],
  [[emailPattern], "contains an email address; use a placeholder such as <SECURITY_CONTACT>"],
  [[privateKeyPattern], "contains a private-key header"],
  [[tokenPattern], "contains a token-shaped value"],
  [[assignedSecretPattern], "contains a likely assigned secret value"],
];

const exemptedMatches = [];

let files;
try {
  files = candidateFiles();
} catch (error) {
  console.error("Public release check could not read the Git file list.");
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(2);
}

for (const file of files) {
  const normalized = file.replaceAll("\\", "/");
  if (isPrivateSourcePath(normalized)) {
    addFinding(file, "belongs to private project tooling, the WeChat Mini Program, or the store service");
  }
  if (/^electron\.vite\.config\..+\.mjs$/i.test(normalized)) {
    addFinding(file, "generated Vite configuration can include local paths");
  }
  if (sensitiveFileName.test(normalized) && !normalized.endsWith(".env.example")) {
    addFinding(file, "looks like local credentials, runtime data, diagnostics, backups, or a release artifact");
  }

  const content = readTextFile(file);
  if (content === null) continue;
  const allowed = fixtureAllowlist.get(normalized);
  for (const [patterns, reason] of contentRules) {
    for (const pattern of patterns) {
      // Every match, not just the first: one allowlisted fixture must never mask a real value
      // that appears later in the same file.
      const global = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
      for (const match of content.matchAll(global)) {
        if (allowed?.has(fixtureKey(match[0]))) {
          exemptedMatches.push(`${file}: ${reason}`);
          continue;
        }
        addFinding(file, reason);
      }
    }
  }
}

const trackedIgnored = splitNullSeparated(git("ls-files", "-z", "-ci", "--exclude-standard"));
for (const file of trackedIgnored) addFinding(file, "is tracked even though Git ignores it");

// Report exemptions even on success: a silent skip would read as "everything was scanned".
if (exemptedMatches.length > 0) {
  for (const entry of [...new Set(exemptedMatches)].sort()) {
    console.log(`Exempted known test fixture: ${entry}`);
  }
}

const uniqueFindings = [...new Set(findings)].sort();
if (uniqueFindings.length > 0) {
  console.error("Public release check failed. Review these files before publishing:");
  for (const finding of uniqueFindings) console.error(`- ${finding}`);
  process.exit(1);
}

console.log(`Public release check passed for ${files.length} repository files.`);
