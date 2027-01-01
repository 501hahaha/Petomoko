const { runPetAISelfTest } = require("../out/pet-state-self-test/src/ai/tests/PetAITest.js");
const { runPetStyleStateMappingSelfTest } = require("../out/pet-state-self-test/src/pet/tests/PetStyleStateMappingTest.js");
const { runPetActionDurationWaiterSelfTest } = require("../out/pet-state-self-test/src/pet/tests/PetActionDurationWaiterTest.js");

void runPetAISelfTest().then(() => {
  runPetStyleStateMappingSelfTest();
  return runPetActionDurationWaiterSelfTest();
}).then(() => {
  console.log("Pet state self-test passed");
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
