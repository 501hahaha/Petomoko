import { PET_STATES, type PetState } from "./PetStateMachine";
import { PET_STYLE_STATE_PRESETS } from "../settings/types";

export interface PetStyleVideoAssignment {
  fileName: string;
  state?: PetState;
  customName?: string;
}

function normalizeStateName(value: string): string {
  return value.trim().toLocaleLowerCase("zh-Hans-CN").replace(/[ _]+/g, "-");
}

function uniqueName(name: string, used: Set<string>): string {
  const base = name.slice(0, 24);
  if (!used.has(base.toLocaleLowerCase())) return base;
  for (let index = 2; ; index += 1) {
    const suffix = ` ${index}`;
    const candidate = `${name.slice(0, 24 - suffix.length)}${suffix}`;
    if (!used.has(candidate.toLocaleLowerCase())) return candidate;
  }
}

/**
 * Map named style files to their semantic slot. Unnamed files keep the historic
 * sorted positional behavior: seven canonical actions, then the preset names.
 */
export function mapPetStyleVideoFiles(fileNames: readonly string[]): PetStyleVideoAssignment[] {
  const sorted = [...fileNames].sort((left, right) =>
    left.localeCompare(right, "zh-Hans-CN", { sensitivity: "base" }),
  );
  const canonicalIds = new Set<string>(PET_STATES);
  const presetByName = new Map(PET_STYLE_STATE_PRESETS.map((preset) => [normalizeStateName(preset.name), preset]));
  const presetById = new Map(PET_STYLE_STATE_PRESETS.map((preset) => [normalizeStateName(preset.id), preset]));
  const matches = sorted.map((fileName) => {
    const stem = fileName.replace(/\.[^.]*$/, "");
    const key = normalizeStateName(stem);
    return { fileName, preset: presetById.get(key) ?? presetByName.get(key) };
  });
  const assigned: Array<PetStyleVideoAssignment | undefined> = Array(matches.length);
  const usedCanonical = new Set<PetState>();
  const usedCustomNames = new Set<string>(PET_STYLE_STATE_PRESETS.slice(0, PET_STATES.length).map((preset) => preset.name.toLocaleLowerCase()));

  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index];
    if (!match.preset) continue;
    if (canonicalIds.has(match.preset.id) && !usedCanonical.has(match.preset.id as PetState)) {
      const state = match.preset.id as PetState;
      usedCanonical.add(state);
      assigned[index] = { fileName: match.fileName, state };
    } else {
      const customName = uniqueName(match.preset.name, usedCustomNames);
      usedCustomNames.add(customName.toLocaleLowerCase());
      assigned[index] = { fileName: match.fileName, customName };
    }
  }

  const unusedCanonical = PET_STATES.filter((state) => !usedCanonical.has(state));
  let nextCanonical = 0;
  const usedPresetIds = new Set(
    assigned.flatMap((item, index) => {
      if (!item?.customName) return [];
      const presetId = matches[index].preset?.id;
      return presetId ? [presetId] : [];
    }),
  );
  let nextCustomPreset = PET_STATES.length;

  for (let index = 0; index < matches.length; index += 1) {
    if (assigned[index]) continue;
    const match = matches[index];
    if (nextCanonical < unusedCanonical.length) {
      const state = unusedCanonical[nextCanonical++];
      usedCanonical.add(state);
      assigned[index] = { fileName: match.fileName, state };
      continue;
    }
    while (nextCustomPreset < PET_STYLE_STATE_PRESETS.length && usedPresetIds.has(PET_STYLE_STATE_PRESETS[nextCustomPreset].id)) {
      nextCustomPreset += 1;
    }
    const fallbackName = PET_STYLE_STATE_PRESETS[nextCustomPreset]?.name ?? `自定义状态 ${index + 1}`;
    const customName = uniqueName(match.preset?.name ?? fallbackName, usedCustomNames);
    usedCustomNames.add(customName.toLocaleLowerCase());
    const matchingPreset = PET_STYLE_STATE_PRESETS.find((preset) => preset.name.toLocaleLowerCase() === customName.toLocaleLowerCase());
    if (matchingPreset) usedPresetIds.add(matchingPreset.id);
    if (nextCustomPreset < PET_STYLE_STATE_PRESETS.length) nextCustomPreset += 1;
    assigned[index] = { fileName: match.fileName, customName };
  }

  return assigned as PetStyleVideoAssignment[];
}
