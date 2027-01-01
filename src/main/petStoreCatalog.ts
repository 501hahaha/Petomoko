import { existsSync, readFileSync } from "node:fs";
import { isPresetPetStyleSource, type PetStoreCatalogItem, type PetStyle } from "../settings/types";

export const PET_STORE_PRODUCT_BINDINGS_FILE = "pet-store-product-bindings.json";

interface PetStoreProductBindings {
  schemaVersion: 1;
  bindings: Record<string, { sourceStyleId: string }>;
}

type CatalogProducts = ReadonlyArray<Omit<PetStoreCatalogItem, "preview">>;
// No prelaunch products are bundled with the public desktop client.
const PRELAUNCH_PRODUCTS: CatalogProducts = [];

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readBindings(filePath: string, products: CatalogProducts): PetStoreProductBindings | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (!isRecord(parsed) || parsed.schemaVersion !== 1 || !isRecord(parsed.bindings)) return null;
    const bindings = Object.create(null) as PetStoreProductBindings["bindings"];
    for (const [sku, value] of Object.entries(parsed.bindings)) {
      if (!products.some((product) => product.itemId === sku)) continue;
      if (!isRecord(value) || typeof value.sourceStyleId !== "string") continue;
      const sourceStyleId = value.sourceStyleId.trim();
      if (!sourceStyleId || sourceStyleId.length > 128 || /[\\/\u0000-\u001f]/.test(sourceStyleId)) continue;
      bindings[sku] = { sourceStyleId };
    }
    return { schemaVersion: 1, bindings };
  } catch {
    return null;
  }
}

export function loadPetStoreBoundStyleIds(filePath: string, products = PRELAUNCH_PRODUCTS): ReadonlySet<string> {
  const bindings = readBindings(filePath, products);
  return new Set(Object.values(bindings?.bindings ?? {}).map(({ sourceStyleId }) => sourceStyleId));
}

/**
 * Projects the locally configured prelaunch SKU into a Renderer-safe catalog snapshot.
 * The style ID is used only in Main to resolve the existing managed IDLE video URL.
 */
export function loadPetStoreCatalog(input: {
  bindingsPath: string;
  styles: PetStyle[];
  idlePathForStyle: (styleId: string) => string;
  urlForIdleStyle: (styleId: string) => string;
}, products = PRELAUNCH_PRODUCTS): { status: "ready"; items: PetStoreCatalogItem[] } {
  const bindings = readBindings(input.bindingsPath, products);
  const items = products.map((product): PetStoreCatalogItem => {
    const binding = bindings?.bindings[product.itemId];
    const style = binding
      ? input.styles.find((candidate) => candidate.id === binding.sourceStyleId && !isPresetPetStyleSource(candidate.source))
      : undefined;
    const idleConfigured = style?.configuredStates?.includes("idle") ?? false;
    const preview = style && idleConfigured && existsSync(input.idlePathForStyle(style.id))
      ? { kind: "local-managed" as const, url: input.urlForIdleStyle(style.id) }
      : undefined;
    return { ...product, ...(preview ? { preview } : {}) };
  });
  return { status: "ready", items };
}
