const { runPetAgentCoreContractSelfTest } = require("../out/pet-agent-core-self-test/src/main/pet/tests/PetAgentCoreContractTest.js");

try {
  runPetAgentCoreContractSelfTest();
  console.log("PetAgentCore contract self-test passed");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
