import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, renameSync, rmSync, writeFileSync, copyFileSync, constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { PET_STATES } from "../pet/PetStateMachine";
import { isProtectedPetStyle, type PetStyle } from "../settings/types";
import type { PetStoreDeviceKey } from "./petStoreDeviceKey";
import { MAX_PROTECTED_PACKAGE_BYTES, openProtectedPetDirectory, openProtectedPetPackage, parsePetStoreDevicePublicKey, petStoreDeviceFingerprint, petStoreProtectedHash, protectedPetPayloadOffset, PROTECTED_PACKAGE_PREFIX_BYTES, readProtectedPetChunk, type ProtectedPetPackage } from "./petStoreProtectedBundle";

export const PROTECTED_PLAYBACK_OWNER_FILE = "pet-store-playback-owner";
const FILE_NAME = "style.ppsb";

async function readExact(file: FileHandle, start: number, length: number): Promise<Buffer> {
  const bytes = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await file.read(bytes, offset, length - offset, start + offset);
    if (!bytesRead) throw new Error("protected-style-invalid");
    offset += bytesRead;
  }
  return bytes;
}

function styleIdFor(bundle: ProtectedPetPackage): string {
  return `style-protected-${petStoreProtectedHash(JSON.stringify([bundle.header.owner, bundle.header.itemId]))}`;
}

export class ProtectedPetStyles {
  constructor(
    private readonly root: string,
    private readonly device: PetStoreDeviceKey,
    private readonly publicKeys: Readonly<Record<string, string>>,
  ) {}

  revision(id: string): string | undefined {
    if (!isProtectedPetStyle(id)) return undefined;
    try {
      const stat = lstatSync(join(this.root, id, FILE_NAME));
      return stat.isFile() ? `${stat.mtimeMs}:${stat.size}` : undefined;
    } catch { return undefined; }
  }

  private verify(bytes: Buffer, owner: string): ProtectedPetPackage {
    const bundle = openProtectedPetPackage(bytes, this.publicKeys);
    if (bundle?.header.owner !== owner) throw new Error("protected-style-invalid");
    return bundle;
  }

  private async unlock(bundle: ProtectedPetPackage): Promise<Buffer> {
    const key = parsePetStoreDevicePublicKey(await this.device.publicKey());
    if (!key || petStoreDeviceFingerprint(key) !== bundle.header.device) throw new Error("protected-device-mismatch");
    return this.device.unwrap(bundle.header.wrappedKey);
  }

  async install(
    bytes: Buffer, owner: string,
    register: (style: PetStyle) => boolean,
    rollback: () => void,
  ): Promise<{ style: PetStyle; itemId: string }> {
    const bundle = this.verify(bytes, owner);
    const key = await this.unlock(bundle);
    try { (await readProtectedPetChunk(bundle, key, 0, 0)).fill(0); }
    finally { key.fill(0); }

    const id = styleIdFor(bundle);
    const style: PetStyle = {
      id, source: "cloud", name: bundle.header.title,
      configuredStates: PET_STATES.filter((state) => bundle.header.assets.some((action) => action.state === state)),
      customStates: bundle.header.assets.flatMap((action) => typeof action.name !== "string" ? [] : [
        { id: action.state, name: action.name, fileName: `${action.state}.webm` },
      ]),
    };
    const directory = join(this.root, id);
    const finalFile = join(directory, FILE_NAME);
    const token = randomUUID();
    const partial = join(directory, `${token}.part`);
    const previous = join(directory, `${token}.previous.ppsb`);
    mkdirSync(directory, { recursive: true });
    if (lstatSync(directory).isSymbolicLink() || lstatSync(this.root).isSymbolicLink()) throw new Error("protected-style-directory-invalid");
    const existing = lstatSync(finalFile, { throwIfNoEntry: false });
    if (existing && (!existing.isFile() || existing.isSymbolicLink() || existing.size > MAX_PROTECTED_PACKAGE_BYTES)) {
      throw new Error("protected-style-directory-invalid");
    }
    let committed = false;
    let keepBackup = false;
    try {
      writeFileSync(partial, bytes, { flag: "wx", mode: 0o600 });
      if (existing) copyFileSync(finalFile, previous, constants.COPYFILE_EXCL);
      renameSync(partial, finalFile);
      committed = true;
      if (!register(style)) throw new Error("protected-style-settings-failed");
      return { style, itemId: bundle.header.itemId };
    } catch (error) {
      if (committed) {
        try {
          if (existing) renameSync(previous, finalFile);
          else rmSync(finalFile, { force: true });
        } catch { keepBackup = true; }
        rollback();
      }
      throw error;
    } finally {
      try { rmSync(partial, { force: true }); } catch { /* encrypted staged data only */ }
      if (!keepBackup) {
        try { rmSync(previous, { force: true }); } catch { /* encrypted staged data only */ }
      }
    }
  }

  async open(id: string, owner: string): Promise<{ bundle: ProtectedPetPackage; key: Buffer; close: () => Promise<void> }> {
    if (!isProtectedPetStyle(id)) throw new Error("protected-style-invalid");
    const directory = join(this.root, id);
    const path = join(directory, FILE_NAME);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || lstatSync(directory).isSymbolicLink() || lstatSync(this.root).isSymbolicLink()
      || stat.size > MAX_PROTECTED_PACKAGE_BYTES || stat.size === 0) throw new Error("protected-style-invalid");
    const file = await open(path, "r");
    try {
      const opened = await file.stat();
      if (!opened.isFile() || opened.size !== stat.size || opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error("protected-style-invalid");
      const prefix = await readExact(file, 0, PROTECTED_PACKAGE_PREFIX_BYTES);
      const payloadOffset = protectedPetPayloadOffset(prefix, stat.size);
      if (payloadOffset === undefined) throw new Error("protected-style-invalid");
      const directory = openProtectedPetDirectory(await readExact(file, 0, payloadOffset), stat.size, this.publicKeys);
      if (!directory || directory.header.owner !== owner) throw new Error("protected-style-invalid");
      const bundle: ProtectedPetPackage = {
        header: directory.header,
        readCiphertext: (offset, length) => readExact(file, directory.payloadOffset + offset, length),
      };
      if (styleIdFor(bundle) !== id) throw new Error("protected-style-invalid");
      const key = await this.unlock(bundle);
      return {
        bundle, key,
        close: async () => { key.fill(0); await file.close(); },
      };
    } catch (error) {
      await file.close().catch(() => undefined);
      throw error;
    }
  }
}
