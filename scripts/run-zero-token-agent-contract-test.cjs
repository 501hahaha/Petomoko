const { runZeroTokenAgentContractTest } = require("../out/agent-onboarding-zerotoken/src/main/zerotoken/tests/ZeroTokenAgentContractTest.js");

runZeroTokenAgentContractTest()
  .then(() => console.log("ZeroToken fake-provider, queue, and loopback gateway contracts PASS"))
  .catch((error) => {
    console.error(`ZeroToken local contract failed: ${error instanceof Error ? error.name : "Error"}`);
    process.exitCode = 1;
  });
