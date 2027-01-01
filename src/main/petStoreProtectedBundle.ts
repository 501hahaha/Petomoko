import { constants, createCipheriv, createDecipheriv, createHash, createPublicKey, publicEncrypt, randomBytes, randomUUID, sign, verify, type KeyObject } from "node:crypto";
import { PET_STATES, type PetState } from "../pet/PetStateMachine";
import { MAX_PET_STYLE_STATE_COUNT } from "../settings/types";
import { isPetStoreLicenseKeyAllowedForItem } from "./petStoreLicenseKeyPolicy";

export const MAX_PROTECTED_PACKAGE_BYTES = 64 * 1024 * 1024;
const CHUNK_BYTES = 256 * 1024;
const TAG_BYTES = 16;
const MAX_HEADER_BYTES = 16 * 1024;
const MAGIC = Buffer.from("PPSB2");
const IDENTIFIER = /^[A-Za-z0-9._~-]{1,128}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const CUSTOM_ACTION = /^custom-[a-z0-9][a-z0-9_-]{0,55}$/;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

export const PROTECTED_PACKAGE_MIME = "application/vnd.penguin.pet-style-purchase";

export interface PetStoreDevicePublicKey {
  kty: "RSA";
  n: string;
  e: string;
}

export interface ProtectedPetHeader {
  packageId: string;
  itemId: string;
  version: string;
  title: string;
  owner: string;
  device: string;
  wrappedKey: string;
  payloadHash: string;
  assets: Array<ProtectedPetAction & { size: number }>;
}

export type ProtectedPetAction = { state: PetState; name?: undefined } | { state: `custom-${string}`; name: string };

export function parseProtectedPetAction(state: unknown, name: unknown): ProtectedPetAction | undefined {
  if (typeof state !== "string") return undefined;
  const builtIn = PET_STATES.find((candidate) => candidate === state);
  if (builtIn) return name === undefined ? { state: builtIn } : undefined;
  if (!CUSTOM_ACTION.test(state) || typeof name !== "string" || !name || name.length > 24
    || name !== name.trim() || CONTROL_CHARACTER.test(name)) return undefined;
  return { state: state as `custom-${string}`, name };
}

export interface ProtectedPetPackage {
  header: ProtectedPetHeader;
  readCiphertext(offset: number, length: number): Buffer | Promise<Buffer>;
}

export const PROTECTED_PACKAGE_PREFIX_BYTES = 9;

export function petStoreProtectedHash(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function protectedPetOwner(accountId: string): string {
  return petStoreProtectedHash(JSON.stringify(["penguin-store-owner-v2", accountId]));
}

export function decodeProtectedBase64(value: unknown, length?: number): Buffer | undefined {
  if (typeof value !== "string" || value.length > MAX_HEADER_BYTES || !/^[A-Za-z0-9_-]+$/.test(value)) return undefined;
  const bytes = Buffer.from(value, "base64url");
  return bytes.toString("base64url") === value && (length === undefined || bytes.length === length) ? bytes : undefined;
}

export function parsePetStoreDevicePublicKey(value: unknown): KeyObject | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { kty, n, e } = value as Record<string, unknown>;
  if (kty !== "RSA" || e !== "AQAB" || !decodeProtectedBase64(n, 256)) return undefined;
  try {
    const key = createPublicKey({ key: { kty, n: n as string, e }, format: "jwk" });
    return key.asymmetricKeyDetails?.modulusLength === 2048 ? key : undefined;
  } catch { return undefined; }
}

export function petStoreDeviceFingerprint(key: KeyObject): string {
  return petStoreProtectedHash(key.export({ format: "der", type: "spki" }));
}

export function protectedPlaybackProof(challenge: string, orderId: string, device: string): Buffer {
  return Buffer.from(JSON.stringify(["penguin-protected-purchase-v2", challenge, orderId, device]));
}

function chunkNonce(assetIndex: number, chunkIndex: number): Buffer {
  const nonce = Buffer.alloc(12);
  nonce.writeUInt32BE(assetIndex, 4);
  nonce.writeUInt32BE(chunkIndex, 8);
  return nonce;
}

function chunkAad(header: Pick<ProtectedPetHeader, "packageId" | "itemId" | "version">, assetIndex: number, chunkIndex: number): Buffer {
  return Buffer.from(JSON.stringify(["PPSB2", header.packageId, header.itemId, header.version, assetIndex, chunkIndex]));
}

function ciphertextLength(size: number): number {
  return size + TAG_BYTES * Math.ceil(size / CHUNK_BYTES);
}

function validAssetSizes(assets: ProtectedPetHeader["assets"]): boolean {
  return assets.length > 0 && assets.length <= MAX_PET_STYLE_STATE_COUNT
    && assets.every((asset) => asset && parseProtectedPetAction(asset.state, asset.name)
      && Number.isSafeInteger(asset.size) && asset.size > 0 && asset.size <= MAX_PROTECTED_PACKAGE_BYTES)
    && new Set(assets.map((asset) => asset.state)).size === assets.length
    && assets.some((asset) => asset.state === "idle")
    && assets.reduce((total, asset) => total + ciphertextLength(asset.size), 0) <= MAX_PROTECTED_PACKAGE_BYTES - MAX_HEADER_BYTES - 9;
}

export function sealProtectedPetPackage(input: {
  itemId: string; version: string; title: string; owner: string; deviceKey: KeyObject;
  assets: Array<ProtectedPetAction & { bytes: Buffer }>; keyId: string; signingKey: string | KeyObject;
}): Buffer {
  const assets = input.assets.map(({ bytes, ...action }) => ({ ...action, size: bytes.length }));
  if (!validAssetSizes(assets) || !IDENTIFIER.test(input.itemId) || !/^[A-Za-z0-9_-]{1,128}$/.test(input.keyId)
    || !isPetStoreLicenseKeyAllowedForItem(input.keyId, input.itemId) || !DIGEST.test(input.owner)
    || !input.title.trim() || !input.version.trim()) throw new Error("protected-package-input-invalid");

  const identity = { packageId: randomUUID(), itemId: input.itemId, version: input.version.slice(0, 40) };
  const contentKey = randomBytes(32);
  try {
    const encrypted: Buffer[] = [];
    input.assets.forEach(({ bytes }, assetIndex) => {
      for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
        const chunkIndex = offset / CHUNK_BYTES;
        const cipher = createCipheriv("aes-256-gcm", contentKey, chunkNonce(assetIndex, chunkIndex));
        cipher.setAAD(chunkAad(identity, assetIndex, chunkIndex));
        const ciphertext = cipher.update(bytes.subarray(offset, offset + CHUNK_BYTES));
        encrypted.push(ciphertext, cipher.final(), cipher.getAuthTag());
      }
    });
    const payload = Buffer.concat(encrypted);
    const header: ProtectedPetHeader = {
      ...identity,
      title: input.title.trim().slice(0, 40),
      owner: input.owner,
      device: petStoreDeviceFingerprint(input.deviceKey),
      wrappedKey: publicEncrypt({ key: input.deviceKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, contentKey).toString("base64url"),
      payloadHash: petStoreProtectedHash(payload),
      assets,
    };
    const headerPayload = Buffer.from(JSON.stringify(header)).toString("base64url");
    const signed = `PPSB2.${input.keyId}.${headerPayload}`;
    const envelope = Buffer.from(`${signed}.${sign(null, Buffer.from(signed), input.signingKey).toString("base64url")}`);
    if (envelope.length > MAX_HEADER_BYTES) throw new Error("protected-package-input-invalid");
    const size = Buffer.alloc(4);
    size.writeUInt32BE(envelope.length);
    return Buffer.concat([MAGIC, size, envelope, payload]);
  } finally { contentKey.fill(0); }
}

export function protectedPetPayloadOffset(bytes: Buffer, totalSize: number): number | undefined {
  if (bytes.length < PROTECTED_PACKAGE_PREFIX_BYTES || totalSize > MAX_PROTECTED_PACKAGE_BYTES
    || !bytes.subarray(0, 5).equals(MAGIC)) return undefined;
  const headerLength = bytes.readUInt32BE(5);
  const offset = PROTECTED_PACKAGE_PREFIX_BYTES + headerLength;
  if (headerLength === 0 || headerLength > MAX_HEADER_BYTES || offset >= totalSize) return undefined;
  return offset;
}

/** Authenticates the bounded directory before any encrypted block can be accessed. */
export function openProtectedPetDirectory(
  bytes: Buffer, totalSize: number, keys: Readonly<Record<string, string>>,
): { header: ProtectedPetHeader; payloadOffset: number } | undefined {
  const payloadOffset = protectedPetPayloadOffset(bytes, totalSize);
  if (payloadOffset === undefined || bytes.length < payloadOffset) return undefined;
  const text = bytes.subarray(PROTECTED_PACKAGE_PREFIX_BYTES, payloadOffset).toString("utf8");
  const [prefix, keyId, payload, signature, extra] = text.split(".");
  if (extra !== undefined || prefix !== "PPSB2" || !keyId || !Object.hasOwn(keys, keyId)) return undefined;
  const headerBytes = decodeProtectedBase64(payload);
  const signatureBytes = decodeProtectedBase64(signature, 64);
  if (!headerBytes || !signatureBytes) return undefined;
  try {
    if (!verify(null, Buffer.from(`${prefix}.${keyId}.${payload}`), keys[keyId]!, signatureBytes)) return undefined;
    const header = JSON.parse(headerBytes.toString("utf8")) as ProtectedPetHeader;
    if (!header || typeof header !== "object" || typeof header.packageId !== "string" || !IDENTIFIER.test(header.packageId)
      || typeof header.itemId !== "string" || !IDENTIFIER.test(header.itemId) || !isPetStoreLicenseKeyAllowedForItem(keyId, header.itemId)
      || typeof header.version !== "string" || !header.version || header.version.length > 40
      || typeof header.title !== "string" || !header.title || header.title.length > 40
      || typeof header.owner !== "string" || !DIGEST.test(header.owner)
      || typeof header.device !== "string" || !DIGEST.test(header.device)
      || typeof header.payloadHash !== "string" || !DIGEST.test(header.payloadHash) || !decodeProtectedBase64(header.wrappedKey, 256)
      || !Array.isArray(header.assets) || !validAssetSizes(header.assets)) return undefined;
    if (totalSize - payloadOffset !== header.assets.reduce((length, asset) => length + ciphertextLength(asset.size), 0)) return undefined;
    return { header, payloadOffset };
  } catch { return undefined; }
}

export function openProtectedPetPackage(bytes: Buffer, keys: Readonly<Record<string, string>>): ProtectedPetPackage | undefined {
  const directory = openProtectedPetDirectory(bytes, bytes.length, keys);
  if (!directory) return undefined;
  const ciphertext = bytes.subarray(directory.payloadOffset);
  if (petStoreProtectedHash(ciphertext) !== directory.header.payloadHash) return undefined;
  return { header: directory.header, readCiphertext: (offset, length) => ciphertext.subarray(offset, offset + length) };
}

/** Decrypts and authenticates one chunk before returning any bytes to the decoder. */
export async function readProtectedPetChunk(bundle: ProtectedPetPackage, key: Buffer, assetIndex: number, chunkIndex: number): Promise<Buffer> {
  const asset = bundle.header.assets[assetIndex];
  if (!asset || !Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex * CHUNK_BYTES >= asset.size) throw new Error("protected-chunk-invalid");
  let offset = chunkIndex * (CHUNK_BYTES + TAG_BYTES);
  for (let index = 0; index < assetIndex; index++) offset += ciphertextLength(bundle.header.assets[index].size);
  const size = Math.min(CHUNK_BYTES, asset.size - chunkIndex * CHUNK_BYTES);
  const bytes = await bundle.readCiphertext(offset, size + TAG_BYTES);
  if (bytes.length !== size + TAG_BYTES) throw new Error("protected-chunk-invalid");
  const decipher = createDecipheriv("aes-256-gcm", key, chunkNonce(assetIndex, chunkIndex));
  decipher.setAAD(chunkAad(bundle.header, assetIndex, chunkIndex));
  decipher.setAuthTag(bytes.subarray(size));
  const plaintext = decipher.update(bytes.subarray(0, size));
  try {
    decipher.final();
    return plaintext;
  } catch (error) {
    plaintext.fill(0);
    throw error;
  }
}

export function protectedPetByteStream(bundle: ProtectedPetPackage, key: Buffer, assetIndex: number, start: number, end: number): ReadableStream<Uint8Array> {
  let cursor = start;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (cursor > end) return controller.close();
      const chunk = await readProtectedPetChunk(bundle, key, assetIndex, Math.floor(cursor / CHUNK_BYTES));
      const offset = cursor % CHUNK_BYTES;
      const slice = chunk.subarray(offset, offset + end - cursor + 1);
      cursor += slice.length;
      controller.enqueue(slice);
    },
  });
}
