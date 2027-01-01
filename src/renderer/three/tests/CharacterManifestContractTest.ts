import { strict as assert } from "node:assert";
import { characterRuntimeSignature, LEGACY_CHARACTER_RUNTIME_SIGNATURE, normalizeCharacterManifest } from "../characterTypes";

export function runCharacterManifestContractSelfTest(): void {
  assert.equal(characterRuntimeSignature(false), LEGACY_CHARACTER_RUNTIME_SIGNATURE, "the initially active classic scene starts with an already-settled mode signature");
  assert.notEqual(characterRuntimeSignature(true, "character.glb"), LEGACY_CHARACTER_RUNTIME_SIGNATURE);
  const manifest = normalizeCharacterManifest({
    schemaVersion: 99,
    id: "na/itang",
    name: " 奶糖 ",
    nodes: {
      head: "Head",
      eyes: ["Eye.L", 42, "Eye.R"],
    },
    hitRegions: {
      head: ["Head"],
      body: ["Body"],
    },
    animationMapping: {
      idle: "Idle",
    },
    groundOffset: 9,
    characterScale: -1,
  });

  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.id, "na-itang");
  assert.equal(manifest.name, "奶糖");
  assert.deepEqual(manifest.nodes, { head: "Head", eyes: ["Eye.L", "Eye.R"] });
  assert.deepEqual(manifest.hitRegions, { head: ["Head"], body: ["Body"] });
  assert.deepEqual(manifest.animationMapping, { idle: "Idle" });
  assert.equal(manifest.groundOffset, 0.5);
  assert.equal(manifest.characterScale, undefined);

  const defaults = normalizeCharacterManifest(undefined, "default-character");
  assert.equal(defaults.id, "default-character");
  assert.equal(defaults.schemaVersion, 1);
  assert.equal(defaults.groundOffset, 0.01);

  const allStates = normalizeCharacterManifest({
    animationMapping: Object.fromEntries(Array.from({ length: 51 }, (_, index) => [`custom-${index + 1}`, `Clip-${index + 1}`])),
    expressionMapping: Object.fromEntries(Array.from({ length: 51 }, (_, index) => [`expression-${index + 1}`, `Expression-${index + 1}`])),
  });
  assert.equal(Object.keys(allStates.animationMapping ?? {}).length, 50, "animation mappings cover the full supported pet-state count");
  assert.equal(allStates.animationMapping?.["custom-50"], "Clip-50");
  assert.equal(allStates.animationMapping?.["custom-51"], undefined);
  assert.equal(Object.keys(allStates.expressionMapping ?? {}).length, 32, "expression mapping keeps its existing bound");
}
