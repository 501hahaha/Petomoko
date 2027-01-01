import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { inspectCredentialFile } from "./release-credential-rules.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(import.meta.url);
const maxBytes = 32 * 1024 * 1024;
const binaryExtensions = new Set([
  ".bmp", ".gif", ".ico", ".jpeg", ".jpg", ".png", ".webp",
  ".avi", ".mkv", ".mov", ".mp3", ".mp4", ".wav", ".webm", ".glb",
  ".dll", ".exe", ".node", ".woff", ".woff2",
]);

function git(...args) {
  return execFileSync("git", args, { cwd: root, maxBuffer: maxBytes, stdio: ["ignore", "pipe", "ignore"] });
}

function gitFiles(...args) {
  return git(...args).toString("utf8").split("\0").filter(Boolean);
}

let scanned = 0;
let skipped = 0;
let found = 0;

function inspect(name, size, read, displayName = name) {
  if (binaryExtensions.has(extname(name).toLowerCase())) {
    skipped++;
    return;
  }
  if (size > maxBytes) {
    console.error(JSON.stringify({ file: displayName, kind: "credential-scan-size-limit" }));
    found++;
    return;
  }
  scanned++;
  for (const finding of inspectCredentialFile(name, read())) {
    console.error(JSON.stringify({ file: displayName, ...finding }));
    found++;
  }
}

function scanWorkingTree() {
  const candidateFiles = gitFiles("ls-files", "-z", "--cached", "--others", "--exclude-standard");
  for (const file of new Set(candidateFiles)) {
    const fullPath = resolve(root, file);
    let entry;
    try {
      entry = lstatSync(fullPath);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (entry.isFile()) inspect(file, entry.size, () => readFileSync(fullPath));
  }
  // If a tracked file differs from the index, the on-disk version can be
  // clean while a staged secret would still be included in the next commit.
  const changed = gitFiles("diff", "--name-only", "-z", "--diff-filter=MDT");
  const staged = new Set(gitFiles("diff", "--cached", "--name-only", "-z", "--diff-filter=ACMRT"));
  for (const file of changed) {
    if (!staged.has(file) || binaryExtensions.has(extname(file).toLowerCase())) continue;
    const size = Number(git("cat-file", "-s", ":" + file).toString("utf8").trim());
    inspect(file, size, () => git("show", ":" + file), "index:" + file);
  }
}

function scanArchive(archive) {
  // electron-builder already installs @electron/asar for the Windows build.
  const asar = require("@electron/asar");
  function descend(entries, directory) {
    for (const [entry, info] of Object.entries(entries)) {
      const name = directory ? directory + "/" + entry : entry;
      if (info.files) {
        descend(info.files, name);
      } else if (!info.link) {
        inspect(name, info.size, () => asar.extractFile(archive, name.split("/").join(sep)));
      }
    }
  }
  descend(asar.getRawHeader(archive).header.files, "");
}

const args = process.argv.slice(2);
try {
  if (args.length === 0) {
    scanWorkingTree();
  } else if (args.length === 2 && args[0] === "--asar") {
    scanArchive(resolve(args[1]));
  } else {
    console.error("Usage: node scripts/check-release-credentials.mjs [--asar path/to/app.asar]");
    process.exit(2);
  }
} catch {
  // Parser and subprocess errors may contain credential-bearing file content.
  console.error("Release credential scan could not read or parse an input.");
  process.exit(2);
}

const summary = "Release credential scan: " + scanned + " inputs checked, " + skipped
  + " media/native binaries skipped, " + found + " findings.";
console.log(summary);
process.exitCode = found ? 1 : 0;
