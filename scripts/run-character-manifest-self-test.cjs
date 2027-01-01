const { runCharacterManifestContractSelfTest } = require("../out/character-manifest-self-test/src/renderer/three/tests/CharacterManifestContractTest.js");

try {
  runCharacterManifestContractSelfTest();
  console.log("Character manifest contract self-test passed");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
