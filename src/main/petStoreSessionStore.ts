import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface PetStoreSession {
  accountId: string;
  accountName: string;
  accessToken: string;
  expiresAt: string;
  pendingOrderKeys: Record<string, string>;
  pendingOrderIds: Record<string, string>;
}

export interface PetStoreSafeStorage {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
}

interface EncryptedSessionFile {
  schemaVersion: 2;
  ciphertext: string;
}

const ACCOUNT_ID = /^[A-Za-z0-9._~-]{1,128}$/;
const ACCESS_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._~-]{16,128}$/;
const ACCOUNT_NAME = /^[A-Za-z0-9._-]{3,64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateSession(value: unknown): PetStoreSession | null {
  if (!isRecord(value)
    || typeof value.accountId !== "string" || !ACCOUNT_ID.test(value.accountId)
    || typeof value.accountName !== "string" || !ACCOUNT_NAME.test(value.accountName)
    || typeof value.accessToken !== "string" || !ACCESS_TOKEN.test(value.accessToken)
    || typeof value.expiresAt !== "string" || !Number.isFinite(Date.parse(value.expiresAt))) return null;
  const pendingOrderKeys: Record<string, string> = Object.create(null) as Record<string, string>;
  if (isRecord(value.pendingOrderKeys)) {
    for (const [itemId, key] of Object.entries(value.pendingOrderKeys)) {
      if (/^[A-Za-z0-9._~-]{1,128}$/.test(itemId) && typeof key === "string" && IDEMPOTENCY_KEY.test(key)) pendingOrderKeys[itemId] = key;
    }
  }
  const pendingOrderIds: Record<string, string> = Object.create(null) as Record<string, string>;
  if (isRecord(value.pendingOrderIds)) {
    for (const [itemId, orderId] of Object.entries(value.pendingOrderIds)) {
      if (/^[A-Za-z0-9._~-]{1,128}$/.test(itemId) && typeof orderId === "string" && /^[A-Za-z0-9._~-]{1,128}$/.test(orderId)) pendingOrderIds[itemId] = orderId;
    }
  }
  return {
    accountId: value.accountId,
    accountName: value.accountName,
    accessToken: value.accessToken,
    expiresAt: value.expiresAt,
    pendingOrderKeys,
    pendingOrderIds,
  };
}

/** Stores the complete session as one Electron safeStorage-encrypted blob. */
export class PetStoreSessionStore {
  constructor(
    private readonly filePath: string,
    private readonly safeStorage: PetStoreSafeStorage,
    private readonly origin: string | null,
  ) {}

  get available(): boolean {
    try { return this.safeStorage.isEncryptionAvailable(); } catch { return false; }
  }

  load(): PetStoreSession | null {
    if (!this.available || !this.origin) return null;
    try {
      const file: unknown = JSON.parse(readFileSync(this.filePath, "utf8"));
      if (!isRecord(file) || file.schemaVersion !== 2 || typeof file.ciphertext !== "string" || file.ciphertext.length > 65536) return null;
      const plaintext = this.safeStorage.decryptString(Buffer.from(file.ciphertext, "base64"));
      const data: unknown = JSON.parse(plaintext);
      if (!isRecord(data) || data.origin !== this.origin) return null;
      return validateSession(data.session);
    } catch {
      return null;
    }
  }

  save(session: PetStoreSession): boolean {
    if (!this.available || !this.origin) return false;
    const validated = validateSession(session);
    if (!validated) return false;
    let ciphertext: string;
    try { ciphertext = this.safeStorage.encryptString(JSON.stringify({ origin: this.origin, session: validated })).toString("base64"); }
    catch { return false; }
    const temporaryPath = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const encrypted: EncryptedSessionFile = { schemaVersion: 2, ciphertext };
      writeFileSync(temporaryPath, JSON.stringify(encrypted) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
      renameSync(temporaryPath, this.filePath);
      return true;
    } catch {
      try { rmSync(temporaryPath, { force: true }); } catch { /* best effort cleanup */ }
      return false;
    }
  }

  clear(): boolean {
    try { rmSync(this.filePath, { force: true }); return true; } catch { return false; }
  }
}
