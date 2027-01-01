const { spawn } = require("node:child_process");

const suites = [
  "test:agent-cli-runtime",
  "test:bili-plugin-reply",
  "test:screen-capture",
  "test:agent-tasks",
  "test:pet-agent-core",
  "test:pet-agent-desktop-command",
  "test:claude-agent-hook",
  "test:qq-inbound",
  "test:balance-quota",
  "test:bot-status-presentation",
  "test:zerotoken-agent-contract",
];
const timeoutMs = 180_000;
const totalSuites = suites.length;
const npmCli = process.env.npm_execpath;
if (!npmCli) {
  console.error("Agent onboarding suite must be run through npm.");
  process.exit(2);
}

function runSuite(name) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [npmCli, "run", name], {
      cwd: process.cwd(),
      env: process.env,
      windowsHide: true,
      stdio: "ignore",
    });
    let settled = false;
    let terminationRequested = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      terminationRequested = true;
      if (process.platform === "win32" && child.pid) {
        let killerSettled = false;
        const fallback = setTimeout(() => {
          if (killerSettled) return;
          killerSettled = true;
          child.kill();
          finish({ name, ok: false, timeout: true });
        }, 5_000);
        const completeKill = () => {
          if (killerSettled) return;
          killerSettled = true;
          clearTimeout(fallback);
          finish({ name, ok: false, timeout: true });
        };
        const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        killer.once("close", completeKill);
        killer.once("error", () => { child.kill(); completeKill(); });
      } else {
        child.kill("SIGTERM");
        finish({ name, ok: false, timeout: true });
      }
    }, timeoutMs);
    child.once("error", () => finish({ name, ok: false }));
    child.once("close", (code) => {
      if (!terminationRequested) finish({ name, ok: code === 0 });
    });
  });
}

(async () => {
  const results = [];
  for (const suite of suites) {
    const result = await runSuite(suite);
    results.push(result);
    console.log(`${result.ok ? "PASS" : "FAIL"} ${result.name}${result.timeout ? " (timeout)" : ""}`);
    if (!result.ok) break;
  }
  const failed = results.find((result) => !result.ok);
  const passed = results.filter((result) => result.ok).length;
  const skipped = totalSuites - results.length;
  console.log(`Agent onboarding local suites: ${passed}/${totalSuites} passed, ${skipped} skipped`);
  process.exitCode = failed ? 1 : 0;
})().catch(() => {
  console.error("Agent onboarding local suite runner failed.");
  process.exitCode = 1;
});
