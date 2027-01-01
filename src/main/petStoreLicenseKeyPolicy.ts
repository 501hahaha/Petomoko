import { createHash } from "node:crypto";

// Keep the offline redemption restriction without bundling the prelaunch catalog.
export function isCommercialProtectedItem(itemId: string): boolean {
  return createHash("sha256").update(itemId, "utf8").digest("hex") === "ec636a45ddce1561a2782d18971d2c27e72af1e548b08b88ea17145fe6eac341";
}

export function isPetStoreLicenseKeyAllowedForItem(keyId: string, itemId: string): boolean {
  // Only the dedicated signing key is restricted to this item.
  return keyId !== "guga-v1-20261012" || isCommercialProtectedItem(itemId);
}
