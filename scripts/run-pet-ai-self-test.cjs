const { runPetAISelfTest } = require("../out/pet-ai-self-test/src/ai/tests/PetAITest.js");

void runPetAISelfTest().then(() => {
  console.log("PetAI self-test passed");
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
