import { strict as assert } from "node:assert";
import { PET_STATES, PetStateMachine } from "../PetStateMachine";
import { mapPetStyleVideoFiles } from "../petStyleStateMapping";
import { resolvePetStyleFallbackState, resolvePetStyleVideoUrl } from "../petStyleRuntime";
import { PET_STYLE_STATE_PRESETS } from "../../settings/types";

function testUnnamedFoldersKeepLegacySortedMapping(): void {
  const fileNames = Array.from({ length: 50 }, (_, index) => `action-${String(index + 1).padStart(2, "0")}.webm`);
  const mapped = mapPetStyleVideoFiles(fileNames);
  assert.deepEqual(mapped.slice(0, PET_STATES.length).map((item) => item.state), PET_STATES);
  assert.deepEqual(mapped.slice(PET_STATES.length).map((item) => item.customName), PET_STYLE_STATE_PRESETS.slice(PET_STATES.length).map((item) => item.name));
}

function testNamedStatesMapIndependentlyOfFilenameSortOrder(): void {
  const fileNames = ["SLEEP.webm", "working.webm", "IDLE.webm", "WALK.webm", "happy.webm", "SHY.webm", "eat.webm", "angry.webm"];
  const mapped = mapPetStyleVideoFiles(fileNames);
  const byFile = new Map(mapped.map((item) => [item.fileName, item]));
  assert.equal(byFile.get("IDLE.webm")?.state, "idle");
  assert.equal(byFile.get("WALK.webm")?.state, "walk");
  assert.equal(byFile.get("SLEEP.webm")?.state, "sleep");
  assert.equal(byFile.get("working.webm")?.customName, PET_STYLE_STATE_PRESETS.find((item) => item.id === "working")?.name);
}

function testNamedCustomOnlyFolderIsAValidStyle(): void {
  const mapped = mapPetStyleVideoFiles(["working.webm", "curious.webm"]);
  assert.ok(mapped.every((item) => item.customName), "named noncanonical clips remain importable without a canonical base clip");
  assert.ok(mapped.every((item) => item.state === undefined));
}

function testDuplicateLabelsRemainDistinctPredictably(): void {
  const mapped = mapPetStyleVideoFiles(["idle.webm", "IDLE.MOV", "curious.webm", "好奇.mov", "unknown.webm"]);
  const customNames = mapped.flatMap((item) => item.customName ? [item.customName] : []);
  assert.equal(new Set(customNames.map((item) => item.toLocaleLowerCase())).size, customNames.length);
  assert.equal(mapped.filter((item) => item.state === "idle").length, 1);
  assert.ok(customNames.includes("待机 2"));
}

function testCustomFallbackUsesStyleIdleWithoutDisablingOtherAssets(): void {
  const cycleStates = [
    { id: "idle", name: "待机", description: "", fallbackState: "idle" as const },
    { id: "custom-bad", name: "坏动作", description: "", fallbackState: "idle" as const },
    { id: "custom-good", name: "好动作", description: "", fallbackState: "idle" as const },
  ];
  const assets = { idle: "style/IDLE.webm?v=1", "custom-bad": "style/BAD.webm?v=1", "custom-good": "style/GOOD.webm?v=1" };
  assert.equal(resolvePetStyleFallbackState("custom-good", cycleStates), "idle");
  assert.equal(resolvePetStyleVideoUrl("custom-good", cycleStates, assets, new Set([assets["custom-bad"]]), () => "builtin/IDLE.webm"), assets["custom-good"]);
  assert.equal(resolvePetStyleVideoUrl("custom-bad", cycleStates, assets, new Set([assets["custom-bad"]]), () => "builtin/IDLE.webm"), assets.idle);
  const replacedAssets = { ...assets, "custom-bad": "style/BAD.webm?v=2" };
  assert.equal(resolvePetStyleVideoUrl("custom-bad", cycleStates, replacedAssets, new Set([assets["custom-bad"]]), () => "builtin/IDLE.webm"), replacedAssets["custom-bad"], "a changed asset revision can recover after a previous failure");
  assert.equal(resolvePetStyleVideoUrl("custom-bad", cycleStates, assets, new Set([assets["custom-bad"], assets.idle]), () => "builtin/IDLE.webm"), "builtin/IDLE.webm");
  assert.equal(resolvePetStyleVideoUrl("custom-bad", cycleStates, assets, new Set(["builtin/IDLE.webm", assets["custom-bad"], assets.idle]), () => "builtin/IDLE.webm"), "builtin/IDLE.webm", "last resort remains bounded if the bundled fallback also failed");
}

function testCycleTraversesAllFiftyLoadedIdsAndCorrectsRemovedState(): void {
  const machine = new PetStateMachine();
  const ids = [...PET_STATES, ...Array.from({ length: 43 }, (_, index) => `custom-${index + 1}`)];
  machine.setCycleStates(ids);
  const seen = [machine.getState()];
  for (let index = 1; index < ids.length; index += 1) seen.push(machine.cycle());
  assert.deepEqual(seen, ids);
  machine.setState("custom-43");
  machine.setCycleStates(["idle", "walk"]);
  assert.equal(machine.getState(), "idle", "removing the selected ID immediately selects the first available state");
}

export function runPetStyleStateMappingSelfTest(): void {
  testUnnamedFoldersKeepLegacySortedMapping();
  testNamedStatesMapIndependentlyOfFilenameSortOrder();
  testNamedCustomOnlyFolderIsAValidStyle();
  testDuplicateLabelsRemainDistinctPredictably();
  testCustomFallbackUsesStyleIdleWithoutDisablingOtherAssets();
  testCycleTraversesAllFiftyLoadedIdsAndCorrectsRemovedState();
}
