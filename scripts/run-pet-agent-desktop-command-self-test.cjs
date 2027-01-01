require('../out/pet-agent-desktop-command-self-test/src/main/pet/tests/PetAgentDesktopCommandTest.js').runPetAgentDesktopCommandTests()
  .then(() => console.log('PetAgentDesktopCommand self-test passed'))
  .catch((error) => { console.error(error); process.exitCode = 1; });
