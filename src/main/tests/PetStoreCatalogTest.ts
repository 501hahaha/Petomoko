import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PetStyle } from "../../settings/types";
import { loadPetStoreBoundStyleIds, loadPetStoreCatalog } from "../petStoreCatalog";

const PET_STORE_PRELAUNCH_ITEM_ID = "fixture-style-v1";
const products = [{
  itemId: PET_STORE_PRELAUNCH_ITEM_ID, name: "Fixture style", version: "1.0.0", priceMinor: 500,
  currency: "CNY", availability: "unavailable", releaseStatus: "coming-soon",
}] as const;

const importedStyle: PetStyle = {
  id: "style-managed-preview",
  name: "Approved local preview",
  source: "imported",
  configuredStates: ["idle"],
  customStates: [],
};
const defaultStyle: PetStyle = {
  id: "default-penguin",
  name: "Default",
  source: "builtin",
  configuredStates: ["idle"],
  customStates: [],
};

function makeCatalog(options: {
  bindingsJson?: string;
  styles?: PetStyle[];
  idleExists?: boolean;
} = {}) {
  const workspace = mkdtempSync(join(tmpdir(), "pet-store-catalog-test-"));
  const bindingsPath = join(workspace, "pet-store-product-bindings.json");
  const idlePath = join(workspace, "managed-style", "IDLE.webm");
  const requestedStyleIds: string[] = [];
  if (options.bindingsJson !== undefined) writeFileSync(bindingsPath, options.bindingsJson, "utf8");
  if (options.idleExists) {
    mkdirSync(join(workspace, "managed-style"), { recursive: true });
    writeFileSync(idlePath, "managed video bytes");
  }

  try {
    const snapshot = loadPetStoreCatalog({
      bindingsPath,
      styles: options.styles ?? [defaultStyle, importedStyle],
      idlePathForStyle: (styleId) => {
        requestedStyleIds.push(styleId);
        return idlePath;
      },
      urlForIdleStyle: (styleId) => `penguin-pet://${encodeURIComponent(styleId)}/IDLE.webm`,
    }, products);
    return { snapshot, requestedStyleIds, workspace, idlePath, bindingsPath };
  } catch (error) {
    rmSync(workspace, { recursive: true, force: true });
    throw error;
  }
}

function binding(sourceStyleId: string): string {
  return JSON.stringify({
    schemaVersion: 1,
    bindings: { [PET_STORE_PRELAUNCH_ITEM_ID]: { sourceStyleId } },
  });
}

function assertUnavailableWithoutPreview(result: ReturnType<typeof makeCatalog>): void {
  assert.equal(result.snapshot.items.length, 1, "the candidate remains visible");
  assert.equal(result.snapshot.items[0]?.preview, undefined, "invalid or missing bindings never gain a preview");
  assert.deepEqual(result.requestedStyleIds, [], "invalid bindings do not resolve any style path");
}

try {
  {
    const result = makeCatalog({ bindingsJson: binding(importedStyle.id), idleExists: true });
    try {
      assert.deepEqual(loadPetStoreCatalog({
        bindingsPath: result.bindingsPath, styles: [importedStyle],
        idlePathForStyle: () => assert.fail("unlisted style"), urlForIdleStyle: () => assert.fail("unlisted style"),
      }).items, []);
      assert.equal(loadPetStoreBoundStyleIds(result.bindingsPath).size, 0);
      const item = result.snapshot.items[0]!;
      assert.equal(result.snapshot.status, "ready");
      assert.equal(item.itemId, PET_STORE_PRELAUNCH_ITEM_ID);
      assert.equal(item.name, "Fixture style");
      assert.equal(item.priceMinor, 500);
      assert.equal(item.currency, "CNY");
      assert.equal(item.availability, "unavailable");
      assert.equal(item.releaseStatus, "coming-soon");
      assert.deepEqual(item.preview, { kind: "local-managed", url: "penguin-pet://style-managed-preview/IDLE.webm" });
      assert.deepEqual(result.requestedStyleIds, [importedStyle.id]);
      const serialized = JSON.stringify(item);
      assert.equal(serialized.includes(result.workspace), false, "the DTO must not expose an absolute filesystem path");
      assert.equal("sourceStyleId" in item, false);
      assert.equal("bindingsPath" in item, false);
      assert.equal("styleId" in item, false, "the binding is not a separate DTO field");
    } finally {
      rmSync(result.workspace, { recursive: true, force: true });
    }
  }

  {
    const result = makeCatalog({
      bindingsJson: binding(importedStyle.id),
      styles: [{ ...importedStyle, source: "cloud" }],
      idleExists: true,
    });
    try {
      assert.deepEqual([...loadPetStoreBoundStyleIds(result.bindingsPath, products)], [importedStyle.id]);
      assert.equal(result.snapshot.items[0]?.preview?.kind, "local-managed");
    } finally {
      rmSync(result.workspace, { recursive: true, force: true });
    }
  }

  {
    const result = makeCatalog();
    try {
      assertUnavailableWithoutPreview(result);
      assert.equal(loadPetStoreBoundStyleIds(result.bindingsPath).size, 0);
    }
    finally { rmSync(result.workspace, { recursive: true, force: true }); }
  }

  {
    const result = makeCatalog({ bindingsJson: "{broken json", idleExists: true });
    try { assertUnavailableWithoutPreview(result); }
    finally { rmSync(result.workspace, { recursive: true, force: true }); }
  }

  {
    const result = makeCatalog({ bindingsJson: binding("../default-penguin"), idleExists: true });
    try { assertUnavailableWithoutPreview(result); }
    finally { rmSync(result.workspace, { recursive: true, force: true }); }
  }

  for (const presetStyle of [defaultStyle, { ...importedStyle, source: "public" as const }]) {
    const result = makeCatalog({
      bindingsJson: binding(presetStyle.id),
      styles: [presetStyle],
      idleExists: true,
    });
    try { assertUnavailableWithoutPreview(result); }
    finally { rmSync(result.workspace, { recursive: true, force: true }); }
  }

  {
    const bindingsJson = `{"schemaVersion":1,"bindings":{"unapproved-sku":{"sourceStyleId":"${importedStyle.id}"},"__proto__":{"sourceStyleId":"${importedStyle.id}"},"constructor":{"sourceStyleId":"${importedStyle.id}"}}}`;
    const result = makeCatalog({ bindingsJson, idleExists: true });
    try { assertUnavailableWithoutPreview(result); }
    finally { rmSync(result.workspace, { recursive: true, force: true }); }
  }

  {
    const result = makeCatalog({ bindingsJson: binding(importedStyle.id), styles: [{ ...importedStyle, configuredStates: ["walk"] }] });
    try { assertUnavailableWithoutPreview(result); }
    finally { rmSync(result.workspace, { recursive: true, force: true }); }
  }

  {
    const result = makeCatalog({ bindingsJson: binding(importedStyle.id), idleExists: false });
    try {
      assert.equal(result.snapshot.items[0]?.preview, undefined, "a registered style without an IDLE file has no preview");
      assert.deepEqual(result.requestedStyleIds, [importedStyle.id]);
    } finally {
      rmSync(result.workspace, { recursive: true, force: true });
    }
  }

  console.log("Pet store catalog self-test passed");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
