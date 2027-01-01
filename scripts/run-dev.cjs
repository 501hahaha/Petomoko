// Launch `electron-vite dev` with ELECTRON_RUN_AS_NODE removed.
// IDE terminals (VSCode extension host, Claude Code, Codex) can inherit
// ELECTRON_RUN_AS_NODE=1; electron would then start as plain Node and crash
// with "Cannot read properties of undefined (reading 'getPath')".
const { spawn } = require("node:child_process");
const path = require("node:path");

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const electronViteBin = path.join(path.dirname(require.resolve("electron-vite/package.json")), "bin", "electron-vite.js");
const args = process.argv.slice(2);
const mode = ["preview", "start"].includes(args[0]) ? args.shift() : "dev";
if (process.platform === "win32" && !env.ELECTRON_EXEC_PATH) {
  env.ELECTRON_EXEC_PATH = require("./windows-dev-runtime.cjs").windowsDevRuntime();
}
const child = mode === "start"
  ? spawn(env.ELECTRON_EXEC_PATH || require("electron"), [".", ...args], { stdio: "inherit", env })
  : spawn(process.execPath, [electronViteBin, mode, ...args], { stdio: "inherit", env });
child.once("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});
child.once("error", (error) => { console.error(error); process.exit(1); });
