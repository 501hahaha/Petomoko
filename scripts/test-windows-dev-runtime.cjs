const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const os = require("node:os");
const ts = require("typescript");

if (process.platform !== "win32") process.exit(0);
const { windowsDevRuntime } = require("./windows-dev-runtime.cjs");
const image = windowsDevRuntime();
assert.equal(path.basename(image), "Petomoko.exe");
assert.equal(windowsDevRuntime(), image);
assert.notEqual(image, require("electron"));
const root = fs.mkdtempSync(path.join(os.tmpdir(), "petomoko-runtime-"));
try {
  const src = fs.readFileSync(path.join(__dirname, "../src/main/appRuntime.ts"), "utf8");
  const compiled = ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  fs.writeFileSync(path.join(root, "appRuntime.js"), compiled);
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "petomoko", main: "probe.cjs" }));
  fs.writeFileSync(path.join(root, "probe.cjs"), [
    "const { app } = require('electron');",
    "const { isPackagedApp } = require('./appRuntime');",
    "const fs = require('node:fs');",
    "fs.writeFileSync('probe.json', JSON.stringify({ isPackagedApp, defaultApp: process.defaultApp, profile: app.getPath('userData') }));",
    "app.exit(0);",
  ].join("\n"));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const profile = path.join(root, "isolated");
  const result = spawnSync(image, [".", "--user-data-dir=" + profile], {
    cwd: root, env, windowsHide: true, timeout: 15000, encoding: "utf8",
  });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, "probe.json"), "utf8")),
    { isPackagedApp: false, defaultApp: true, profile });
  const packaged = {};
  require("node:vm").runInNewContext(compiled, {
    exports: packaged, process: { platform: "win32", execPath: image },
    require: (name) => name === "electron" ? { app: { isPackaged: true } } : require(name),
  });
  assert.equal(packaged.isPackagedApp, true, "a packaged app must keep its separate profile");
  console.log("Petomoko Windows development runtime checks passed");
} finally {
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
