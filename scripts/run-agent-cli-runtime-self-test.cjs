const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const scratch = path.resolve(process.cwd(), "out/agent-cli-runtime-self-test/fixture-userdata");
fs.mkdirSync(scratch, { recursive: true });
process.env.PENGUIN_AGENT_CLI_TEST_USERDATA = scratch;
const originalLoad = Module._load;
const electronStub = new Proxy({ app: { getPath: () => scratch } }, { get(target, key) { return key in target ? target[key] : undefined; } });
Module._load = function (request, parent, isMain) {
  if (request === "electron") return electronStub;
  if (request.endsWith("/agents/AgentManager") || request.endsWith("\\agents\\AgentManager")) {
    return { agentManager: { resolveModelProvider: () => null } };
  }
  if (request.endsWith("/agents/ModelProviderResolver") || request.endsWith("\\agents\\ModelProviderResolver")) {
    return { resolveModelProvider: () => ({ kind: "existing", providerId: "api", detail: "fixture" }) };
  }
  return originalLoad.call(this, request, parent, isMain);
};
const testPath = path.resolve(process.cwd(), "out/agent-cli-runtime-self-test/src/main/agents/tests/AgentCliRuntimeTest.js");
try {
  const { runAgentCliRuntimeSelfTest } = require(testPath);
  Promise.resolve(runAgentCliRuntimeSelfTest()).then(() => {
    console.log("Agent CLI runtime production-export fixture tests passed");
  }).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  }).finally(() => {
    Module._load = originalLoad;
    fs.rmSync(scratch, { recursive: true, force: true });
  });
} catch (error) {
  Module._load = originalLoad;
  fs.rmSync(scratch, { recursive: true, force: true });
  console.error(error);
  process.exitCode = 1;
}
