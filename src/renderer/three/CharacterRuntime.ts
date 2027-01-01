import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import type {
  CharacterLoadSummary,
  CharacterManifest,
  CharacterRuntimeConfig,
  CharacterScreenBounds,
} from "./characterTypes";
import { normalizeCharacterManifest } from "./characterTypes";

export interface CharacterRuntimeOptions {
  targetHeight?: number;
  contactShadowOpacity?: number;
}

interface CharacterBounds {
  size: THREE.Vector3;
}

const DEFAULT_TARGET_HEIGHT = 1.85;
const DEFAULT_CONTACT_SHADOW_OPACITY = 0.24;
const CHARACTER_OFFSET_WORLD_UNITS = 0.7;

/**
 * GLB-backed character runtime for the optional realtime visual path.
 *
 * The runtime owns only character presentation. It does not know about
 * Agents, persistence, IPC, or desktop-window policy. The surrounding
 * ThreePetScene decides when to attach it and keeps the Legacy 2.5D path as
 * the fallback when an asset is unavailable.
 */
export class CharacterRuntime {
  public readonly root = new THREE.Group();

  private readonly modelRoot = new THREE.Group();
  private readonly shadowRoot = new THREE.Group();
  private readonly loader = new GLTFLoader();
  private readonly targetHeight: number;
  private readonly contactShadowOpacity: number;
  private model: THREE.Object3D | undefined;
  private shadowMesh: THREE.Mesh<THREE.PlaneGeometry, THREE.ShadowMaterial> | undefined;
  private mixer: THREE.AnimationMixer | undefined;
  private clips: THREE.AnimationClip[] = [];
  private activeAction: THREE.AnimationAction | undefined;
  private manifest: CharacterManifest = normalizeCharacterManifest(undefined);
  private loadGeneration = 0;
  private presentationConfig: CharacterRuntimeConfig = { assetUrl: "" };

  constructor(options: CharacterRuntimeOptions = {}) {
    this.targetHeight = Number.isFinite(options.targetHeight) && (options.targetHeight ?? 0) > 0
      ? options.targetHeight!
      : DEFAULT_TARGET_HEIGHT;
    this.contactShadowOpacity = THREE.MathUtils.clamp(
      Number.isFinite(options.contactShadowOpacity) ? options.contactShadowOpacity! : DEFAULT_CONTACT_SHADOW_OPACITY,
      0,
      0.65,
    );
    this.root.name = "character-runtime";
    this.root.visible = false;
    this.modelRoot.name = "character-visual";
    this.shadowRoot.name = "character-contact-shadow";
    this.root.add(this.modelRoot, this.shadowRoot);
  }

  get isLoaded(): boolean {
    return Boolean(this.model);
  }

  get currentManifest(): CharacterManifest {
    return this.manifest;
  }

  async load(config: CharacterRuntimeConfig): Promise<CharacterLoadSummary> {
    const assetUrl = typeof config.assetUrl === "string" ? config.assetUrl.trim() : "";
    if (!assetUrl) throw new Error("Character asset URL is empty.");

    const generation = ++this.loadGeneration;
    this.presentationConfig = config;
    this.root.visible = false;
    const gltf = await this.loader.loadAsync(assetUrl);
    if (generation !== this.loadGeneration) throw new Error("Character asset load was superseded.");

    this.disposeLoadedModel();
    this.modelRoot.position.set(0, 0, 0);
    this.modelRoot.rotation.set(0, 0, 0);
    this.modelRoot.scale.set(1, 1, 1);
    this.shadowRoot.position.set(0, 0, 0);
    this.shadowRoot.scale.set(1, 1, 1);
    this.manifest = normalizeCharacterManifest(config.manifest, this.assetIdFromUrl(assetUrl));
    this.model = gltf.scene;
    this.model.name = this.model.name || this.manifest.name || this.manifest.id;
    this.modelRoot.add(this.model);

    const normalizedBounds = this.normalizeModel(this.model, this.manifest);
    const triangleCount = this.configureModel(this.model, this.manifest);
    this.buildContactShadow(normalizedBounds);
    this.updateConfig(this.presentationConfig);
    this.clips = gltf.animations.slice(0, 64);
    this.mixer = this.clips.length > 0 ? new THREE.AnimationMixer(this.model) : undefined;
    this.activeAction = undefined;
    this.playStateAnimation("idle");
    this.root.visible = true;

    return {
      id: this.manifest.id,
      name: this.manifest.name ?? this.manifest.id,
      triangleCount,
      animationCount: this.clips.length,
      bounds: {
        width: normalizedBounds.size.x,
        height: normalizedBounds.size.y,
        depth: normalizedBounds.size.z,
      },
    };
  }

  setState(state: string, fallbackState = "idle"): void {
    this.playStateAnimation(state, fallbackState);
  }

  getStateAnimationDurationMs(state: string, fallbackState = "idle"): number | undefined {
    const clip = this.clipForState(state, fallbackState);
    return clip && Number.isFinite(clip.duration) && clip.duration > 0 ? clip.duration * 1000 : undefined;
  }

  updateConfig(config: CharacterRuntimeConfig): void {
    this.presentationConfig = config;
    const scale = THREE.MathUtils.clamp(
      Number.isFinite(config.scale) ? config.scale! : 1,
      0.5,
      2,
    );
    const offsetX = THREE.MathUtils.clamp(
      Number.isFinite(config.offsetX) ? config.offsetX! : 0,
      -1,
      1,
    );
    const offsetY = THREE.MathUtils.clamp(
      Number.isFinite(config.offsetY) ? config.offsetY! : 0,
      -1,
      1,
    );
    const rotationY = config.rotationY === 90 || config.rotationY === 180 || config.rotationY === 270
      ? config.rotationY
      : 0;

    this.modelRoot.scale.setScalar(scale);
    this.modelRoot.position.x = offsetX * CHARACTER_OFFSET_WORLD_UNITS;
    this.modelRoot.position.y = offsetY * CHARACTER_OFFSET_WORLD_UNITS;
    this.modelRoot.rotation.y = THREE.MathUtils.degToRad(rotationY);
    // Keep the contact shadow beneath the model when horizontal alignment is
    // adjusted, while vertical alignment remains a visual-only correction.
    this.shadowRoot.position.x = offsetX * CHARACTER_OFFSET_WORLD_UNITS;
    this.shadowRoot.scale.set(scale, 1, scale);
  }

  update(delta: number): void {
    this.mixer?.update(Math.min(Math.max(delta, 0), 0.05));
  }

  intersect(raycaster: THREE.Raycaster): THREE.Intersection<THREE.Object3D>[] {
    if (!this.model || !this.root.visible) return [];
    return raycaster.intersectObject(this.modelRoot, true);
  }

  projectedBounds(camera: THREE.Camera, canvasWidth: number, canvasHeight: number): CharacterScreenBounds | undefined {
    if (!this.model || canvasWidth <= 0 || canvasHeight <= 0) return undefined;
    const box = new THREE.Box3().setFromObject(this.modelRoot);
    if (box.isEmpty()) return undefined;

    const min = box.min;
    const max = box.max;
    const points = [
      new THREE.Vector3(min.x, min.y, min.z),
      new THREE.Vector3(min.x, min.y, max.z),
      new THREE.Vector3(min.x, max.y, min.z),
      new THREE.Vector3(min.x, max.y, max.z),
      new THREE.Vector3(max.x, min.y, min.z),
      new THREE.Vector3(max.x, min.y, max.z),
      new THREE.Vector3(max.x, max.y, min.z),
      new THREE.Vector3(max.x, max.y, max.z),
    ];
    camera.updateMatrixWorld(true);
    let left = Number.POSITIVE_INFINITY;
    let top = Number.POSITIVE_INFINITY;
    let right = Number.NEGATIVE_INFINITY;
    let bottom = Number.NEGATIVE_INFINITY;
    for (const point of points) {
      point.project(camera);
      const x = (point.x * 0.5 + 0.5) * canvasWidth;
      const y = (-point.y * 0.5 + 0.5) * canvasHeight;
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x);
      bottom = Math.max(bottom, y);
    }

    const clippedLeft = Math.max(0, Math.floor(left));
    const clippedTop = Math.max(0, Math.floor(top));
    const clippedRight = Math.min(canvasWidth, Math.ceil(right));
    const clippedBottom = Math.min(canvasHeight, Math.ceil(bottom));
    if (clippedRight <= clippedLeft || clippedBottom <= clippedTop) return undefined;
    return {
      left: clippedLeft,
      top: clippedTop,
      width: clippedRight - clippedLeft,
      height: clippedBottom - clippedTop,
    };
  }

  dispose(): void {
    this.loadGeneration += 1;
    this.root.visible = false;
    this.disposeLoadedModel();
    this.disposeContactShadow();
    this.root.remove(this.modelRoot, this.shadowRoot);
  }

  private normalizeModel(model: THREE.Object3D, manifest: CharacterManifest): CharacterBounds {
    const initialBox = new THREE.Box3().setFromObject(model);
    if (initialBox.isEmpty()) throw new Error("Character GLB has no visible geometry.");

    const initialSize = initialBox.getSize(new THREE.Vector3());
    const explicitScale = manifest.characterScale && manifest.characterScale > 0 ? manifest.characterScale : undefined;
    const scale = explicitScale ?? this.targetHeight / Math.max(initialSize.y, 0.0001);
    model.scale.multiplyScalar(scale);
    model.updateMatrixWorld(true);

    const scaledBox = new THREE.Box3().setFromObject(model);
    const scaledCenter = scaledBox.getCenter(new THREE.Vector3());
    model.position.x -= scaledCenter.x;
    model.position.z -= scaledCenter.z;
    model.updateMatrixWorld(true);

    const centeredBox = new THREE.Box3().setFromObject(model);
    model.position.y += (manifest.groundOffset ?? 0.01) - centeredBox.min.y;
    model.updateMatrixWorld(true);

    const normalizedBox = new THREE.Box3().setFromObject(model);
    return {
      size: normalizedBox.getSize(new THREE.Vector3()),
    };
  }

  private configureModel(model: THREE.Object3D, manifest: CharacterManifest): number {
    let triangleCount = 0;
    model.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      object.castShadow = true;
      object.receiveShadow = true;
      object.userData.characterHitRegion = this.hitRegionForNode(object.name, manifest);
      const position = object.geometry.getAttribute("position");
      triangleCount += object.geometry.index ? object.geometry.index.count / 3 : (position?.count ?? 0) / 3;

      const objectMaterials = Array.isArray(object.material) ? object.material : [object.material];
      for (const material of objectMaterials) {
        if (!(material instanceof THREE.MeshStandardMaterial)) continue;
        material.envMapIntensity = Math.max(material.envMapIntensity, 1);
        material.roughness = THREE.MathUtils.clamp(material.roughness, 0.35, 1);
        this.markColorTexture(material.map);
        this.markColorTexture(material.emissiveMap);
        material.needsUpdate = true;
      }
    });
    return Math.round(triangleCount);
  }

  private buildContactShadow(bounds: CharacterBounds): void {
    this.disposeContactShadow();
    const width = THREE.MathUtils.clamp(bounds.size.x * 1.3, 0.65, 2.8);
    const depth = THREE.MathUtils.clamp(Math.max(bounds.size.z * 2.2, width * 0.42), 0.34, 1.8);
    const material = new THREE.ShadowMaterial({
      color: 0x1d2638,
      opacity: this.contactShadowOpacity,
      transparent: true,
      depthWrite: false,
    });
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(width, depth), material);
    mesh.name = "character-contact-shadow-plane";
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.y = (this.manifest.groundOffset ?? 0.01) - 0.006;
    mesh.renderOrder = -1;
    mesh.receiveShadow = true;
    mesh.userData.isCharacterContactShadow = true;
    this.shadowMesh = mesh;
    this.shadowRoot.add(mesh);
  }

  private playStateAnimation(state: string, fallbackState = "idle"): void {
    if (!this.mixer || this.clips.length === 0) return;
    const clip = this.clipForState(state, fallbackState);
    if (!clip) return;

    const action = this.mixer.clipAction(clip);
    if (action === this.activeAction) return;
    action.reset().fadeIn(0.18).play();
    this.activeAction?.fadeOut(0.18);
    this.activeAction = action;
  }

  private clipForState(state: string, fallbackState: string): THREE.AnimationClip | undefined {
    if (this.clips.length === 0) return undefined;
    const mappedName = this.manifest.animationMapping?.[state] ?? state;
    return this.clips.find((item) => item.name === mappedName)
      ?? this.clips.find((item) => item.name.toLowerCase() === mappedName.toLowerCase())
      ?? this.clips.find((item) => item.name === (this.manifest.animationMapping?.[fallbackState] ?? fallbackState))
      ?? this.clips.find((item) => item.name.toLowerCase() === (this.manifest.animationMapping?.[fallbackState] ?? fallbackState).toLowerCase())
      ?? this.clips.find((item) => item.name.toLowerCase() === "idle")
      ?? this.clips[0];
  }

  private hitRegionForNode(nodeName: string, manifest: CharacterManifest): string | undefined {
    if (!manifest.hitRegions) return undefined;
    for (const [region, names] of Object.entries(manifest.hitRegions)) {
      if (names?.some((name) => name === nodeName)) return region;
    }
    return undefined;
  }

  private markColorTexture(texture: THREE.Texture | null): void {
    if (!texture) return;
    texture.colorSpace = THREE.SRGBColorSpace;
  }

  private disposeLoadedModel(): void {
    this.mixer?.stopAllAction();
    this.mixer = undefined;
    this.activeAction = undefined;
    this.clips = [];
    if (!this.model) return;
    this.modelRoot.remove(this.model);
    this.disposeObject(this.model);
    this.model = undefined;
  }

  private disposeContactShadow(): void {
    if (!this.shadowMesh) return;
    this.shadowRoot.remove(this.shadowMesh);
    this.shadowMesh.geometry.dispose();
    this.shadowMesh.material.dispose();
    this.shadowMesh = undefined;
  }

  private disposeObject(object: THREE.Object3D): void {
    const materials = new Set<THREE.Material>();
    const textures = new Set<THREE.Texture>();
    object.traverse((child) => {
      if (!(child instanceof THREE.Mesh)) return;
      child.geometry.dispose();
      const objectMaterials = Array.isArray(child.material) ? child.material : [child.material];
      objectMaterials.forEach((material) => materials.add(material));
    });
    materials.forEach((material) => {
      const materialRecord = material as unknown as Record<string, unknown>;
      for (const value of Object.values(materialRecord)) {
        if (value instanceof THREE.Texture) textures.add(value);
      }
      material.dispose();
    });
    textures.forEach((texture) => texture.dispose());
  }

  private assetIdFromUrl(assetUrl: string): string {
    try {
      const parsed = new URL(assetUrl, window.location.href);
      const fileName = parsed.pathname.split("/").pop() ?? "character";
      return fileName.replace(/\.[^.]+$/, "").replace(/[\\/]/g, "-") || "character";
    } catch {
      return "character";
    }
  }
}
