export interface PetStyleRotationStartupState {
  initialAssets: boolean;
  assetsChanged: boolean;
  currentStateWillChange: boolean;
  initialWarmupPending: boolean;
}

export function shouldResetAfterPetStyleAssetsApply(state: PetStyleRotationStartupState): boolean {
  if (state.currentStateWillChange) return true;
  if (!state.assetsChanged) return false;
  return !state.initialAssets || !state.initialWarmupPending;
}
