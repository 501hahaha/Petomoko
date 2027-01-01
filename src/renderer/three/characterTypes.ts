export type CharacterHitRegion =
  | "head"
  | "face"
  | "body"
  | "left-hand"
  | "right-hand"
  | "foot"
  | "ear"
  | "tail";

export const DEFAULT_CHARACTER_ASSET_PATH = "assets/characters/default/character.glb";

export interface CharacterNodeMap {
  head?: string;
  eyes?: string[];
  body?: string;
  hands?: string[];
  feet?: string[];
  ears?: string[];
  tail?: string;
}

export interface CharacterPhysicsChain {
  nodes: string[];
  mass?: number;
  stiffness?: number;
  damping?: number;
  gravity?: number;
  limit?: number;
}

/**
 * The renderer-side contract for a GLB character package.
 *
 * The manifest describes semantic nodes and animation names without exposing
 * bone indices to the rest of the application. Future behavior systems can
 * therefore target "head" or "tail" while each character package keeps its
 * own rig naming.
 */
export interface CharacterManifest {
  schemaVersion: 1;
  id: string;
  name?: string;
  nodes?: CharacterNodeMap;
  hitRegions?: Partial<Record<CharacterHitRegion, string[]>>;
  physicsChains?: CharacterPhysicsChain[];
  expressionMapping?: Record<string, string>;
  animationMapping?: Record<string, string>;
  groundOffset?: number;
  characterScale?: number;
}

export interface CharacterRuntimeConfig {
  assetUrl: string;
  assetId?: string;
  manifest?: unknown;
  /** A resolver-side validation error; when present the scene must stay on Legacy. */
  error?: string;
  status?: import("../../settings/types").Character3DStatus;
  scale?: number;
  offsetX?: number;
  offsetY?: number;
  rotationY?: import("../../settings/types").Character3DRotationY;
  quality?: import("../../settings/types").Character3DQuality;
}

export interface CharacterScreenBounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface CharacterLoadSummary {
  id: string;
  name: string;
  triangleCount: number;
  animationCount: number;
  bounds: {
    width: number;
    height: number;
    depth: number;
  };
}

export const LEGACY_CHARACTER_RUNTIME_SIGNATURE = "legacy";

export function characterRuntimeSignature(requested: boolean, assetUrl = "", error = ""): string {
  return requested
    ? `character3d:${assetUrl.trim() || "missing"}:${error}`
    : LEGACY_CHARACTER_RUNTIME_SIGNATURE;
}

const CHARACTER_HIT_REGIONS: readonly CharacterHitRegion[] = [
  "head",
  "face",
  "body",
  "left-hand",
  "right-hand",
  "foot",
  "ear",
  "tail",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function boundedText(value: unknown, fallback: string, maxLength: number): string {
  if (typeof value !== "string") return fallback;
  const normalized = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return normalized ? Array.from(normalized).slice(0, maxLength).join("") : fallback;
}

function boundedNumber(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function boundedStringList(value: unknown, maxItems = 24): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => boundedText(item, "", 120))
    .filter(Boolean)
    .slice(0, maxItems);
}

function normalizeMapping(value: unknown, maxEntries = 32): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value)
    .map(([key, mappedValue]) => [boundedText(key, "", 80), boundedText(mappedValue, "", 120)] as const)
    .filter(([key, mappedValue]) => Boolean(key && mappedValue))
    .slice(0, maxEntries);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function normalizeNodes(value: unknown): CharacterNodeMap | undefined {
  if (!isRecord(value)) return undefined;
  const nodes: CharacterNodeMap = {};
  const singleKeys = ["head", "body", "tail"] as const;
  for (const key of singleKeys) {
    const name = boundedText(value[key], "", 120);
    if (name) nodes[key] = name;
  }
  const listKeys = ["eyes", "hands", "feet", "ears"] as const;
  for (const key of listKeys) {
    const names = boundedStringList(value[key]);
    if (names.length > 0) nodes[key] = names;
  }
  return Object.keys(nodes).length > 0 ? nodes : undefined;
}

function normalizeHitRegions(value: unknown): Partial<Record<CharacterHitRegion, string[]>> | undefined {
  if (!isRecord(value)) return undefined;
  const regions: Partial<Record<CharacterHitRegion, string[]>> = {};
  for (const region of CHARACTER_HIT_REGIONS) {
    const names = boundedStringList(value[region]);
    if (names.length > 0) regions[region] = names;
  }
  return Object.keys(regions).length > 0 ? regions : undefined;
}

function normalizePhysicsChains(value: unknown): CharacterPhysicsChain[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const chains: CharacterPhysicsChain[] = [];
  for (const item of value.slice(0, 16)) {
    if (!isRecord(item)) continue;
    const nodes = boundedStringList(item.nodes, 32);
    if (nodes.length < 2) continue;
    chains.push({
      nodes,
      mass: boundedNumber(item.mass, 1, 0.01, 20),
      stiffness: boundedNumber(item.stiffness, 0.65, 0, 1),
      damping: boundedNumber(item.damping, 0.78, 0, 1),
      gravity: boundedNumber(item.gravity, 1, -4, 4),
      limit: boundedNumber(item.limit, 0.45, 0, Math.PI),
    });
  }
  return chains.length > 0 ? chains : undefined;
}

export function normalizeCharacterManifest(value: unknown, fallbackId = "character"): CharacterManifest {
  const raw = isRecord(value) ? value : {};
  const id = boundedText(raw.id, fallbackId, 80).replace(/[\\/]/g, "-");
  const manifest: CharacterManifest = {
    schemaVersion: 1,
    id: id || fallbackId,
    name: boundedText(raw.name, id || fallbackId, 80),
    nodes: normalizeNodes(raw.nodes),
    hitRegions: normalizeHitRegions(raw.hitRegions),
    physicsChains: normalizePhysicsChains(raw.physicsChains),
    expressionMapping: normalizeMapping(raw.expressionMapping),
    animationMapping: normalizeMapping(raw.animationMapping, 50),
    groundOffset: boundedNumber(raw.groundOffset, 0.01, -0.25, 0.5),
    characterScale: boundedNumber(raw.characterScale, 0, 0, 100),
  };
  if (!manifest.name) delete manifest.name;
  if (!manifest.nodes) delete manifest.nodes;
  if (!manifest.hitRegions) delete manifest.hitRegions;
  if (!manifest.physicsChains) delete manifest.physicsChains;
  if (!manifest.expressionMapping) delete manifest.expressionMapping;
  if (!manifest.animationMapping) delete manifest.animationMapping;
  if (manifest.characterScale === 0) delete manifest.characterScale;
  return manifest;
}
