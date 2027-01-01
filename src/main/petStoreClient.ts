import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { PetStoreCatalogItem, PetStoreEntitlement, PetStoreOrderSummary } from "../settings/types";
import { decodePetStoreLicense, type PetStoreLicensePayload, type PetStoreLicenseResult } from "./petStoreLicense";
import { PET_STORE_LICENSE_PUBLIC_KEYS } from "./petStoreLicenseKey";
import { isPetStoreLicenseKeyAllowedForItem } from "./petStoreLicenseKeyPolicy";
import { MAX_BUNDLE_BYTES } from "./petStoreBundle";
import type { PetStoreSession, PetStoreSessionStore } from "./petStoreSessionStore";
import { resolvePetStoreBaseUrl } from "./petStoreEndpoint";
import type { PetStoreDeviceKey } from "./petStoreDeviceKey";
import { MAX_PROTECTED_PACKAGE_BYTES, PROTECTED_PACKAGE_MIME, openProtectedPetPackage, parsePetStoreDevicePublicKey, petStoreDeviceFingerprint, protectedPetOwner, protectedPlaybackProof } from "./petStoreProtectedBundle";

export { resolvePetStoreBaseUrl } from "./petStoreEndpoint";

const JSON_LIMIT = 256 * 1024;
const MAX_PREVIEW_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_PREVIEW_BYTES = 5 * 1024 * 1024;
const MAX_PAYMENT_URL_LENGTH = 2048;
const MAX_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Network latency makes the server-issued expiry land a few milliseconds past 30 days. */
const MAX_SESSION_TTL_SKEW_MS = 5 * 60_000;
const ACCOUNT_NAME = /^[A-Za-z0-9._-]{3,64}$/;
const ACCOUNT_ID = /^[A-Za-z0-9._~-]{1,128}$/;
const ORDER_ID = /^[A-Za-z0-9._~-]{1,128}$/;
const ITEM_ID = /^[A-Za-z0-9._~-]{1,128}$/;
const ORDER_STATUSES: readonly PetStoreOrderSummary["status"][] = ["pending-payment", "paid", "payment-failed", "closed", "refund-pending", "refund-review", "access-revoked", "refunded"];
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const SHA256 = /^[0-9a-f]{64}$/;

interface ApprovedImageDescriptor {
  sha256: string;
  size: number;
  contentType: "image/png";
}

interface ParsedCatalogItem {
  item: PetStoreCatalogItem;
  approvedImage?: ApprovedImageDescriptor;
}

export type PetStoreClientErrorCode =
  | "not-configured" | "invalid-configuration" | "authentication-required" | "session-expired" | "order-replay-terminal" | "payment-presentation-unavailable" | "payment-claim-already-confirmed"
  | "invalid-input" | "account-name-unavailable" | "credentials-invalid" | "rate-limited"
  | "encryption-unavailable" | "payment-not-configured" | "item-unavailable" | "order-not-found"
  | "order-not-paid" | "refund-review" | "entitlement-not-active" | "bundle-unavailable" | "download-invalid"
  | "license-invalid" | "network-error" | "route-not-found" | "server-error";

export class PetStoreClientError extends Error {
  constructor(readonly code: PetStoreClientErrorCode, readonly orderId?: string, readonly orderStatus?: string) {
    super(code);
    this.name = "PetStoreClientError";
  }
}

export function petStoreClientErrorDetail(error: PetStoreClientError): string {
  switch (error.code) {
    case "not-configured": return "线上商店暂不可用。";
    case "invalid-configuration": return "线上商店暂不可用。";
    case "authentication-required": return "请先登录宠物商店账号。";
    case "session-expired": return "登录已过期，请重新登录。";
    case "invalid-input": return "账号名或密码格式不符合要求。";
    case "account-name-unavailable": return "这个账号名已被使用。";
    case "credentials-invalid": return "账号名或密码不正确。";
    case "rate-limited": return "尝试次数过多，请稍后再试。";
    case "encryption-unavailable": return "系统安全存储不可用，当前无法安全保存登录状态。";
    case "payment-not-configured": return "购买和广告试用暂未开放。";
    case "item-unavailable": return "这件商品暂不可购买。";
    case "order-not-found": return "没有找到这个订单。";
    case "order-replay-terminal": return "该订单已有最新状态，已为你恢复订单信息。";
    case "payment-claim-already-confirmed": return "此订单已在微信小程序确认，请在小程序的订单中继续。";
    case "payment-presentation-unavailable": return "付款码已失效；订单状态仍可查询。";
    case "order-not-paid": return "订单付款完成后才能下载。";
    case "refund-review": return "订单退款正在核对，暂不可下载。";
    case "entitlement-not-active": return "当前账号没有这件商品的有效授权。";
    case "bundle-unavailable": return "商品文件暂不可用，请稍后重试。";
    case "download-invalid": return "下载内容校验失败，请重新获取下载。";
    case "license-invalid": return "授权校验失败，尚未安装风格。";
    case "network-error": return "无法连接宠物商店服务，请检查网络后重试。";
    case "route-not-found":
    case "server-error": return "宠物商店暂时无法完成请求，请稍后重试。";
  }
}

export interface PetStoreHttpSessionStore {
  readonly available: boolean;
  load(): PetStoreSession | null;
  save(session: PetStoreSession): boolean;
  clear(): boolean;
}

export interface PetStoreOrderCreateResponse {
  order: PetStoreOrderSummary;
  paymentQrDataUrl?: string;
  paymentExpiresAt?: string;
  paymentMode?: "wechat-native" | "wechat-mini-program";
  recoveredExisting?: boolean;
}

export interface VerifiedPetStoreDownload {
  order: PetStoreOrderSummary;
  payload: PetStoreLicensePayload;
  bundleBytes: Buffer;
}

export interface PetStoreClientOptions {
  baseUrl?: string;
  isPackaged: boolean;
  allowLegacyPilotLogin?: boolean;
  sessionStore: PetStoreHttpSessionStore;
  fetchImpl?: typeof fetch;
  now?: () => number;
  createId?: () => string;
  qrEncoder?: (payload: string) => Promise<string>;
  /** Main production defaults to the pinned key table; tests may inject an isolated verifier. */
  licenseVerifier?: (code: unknown, now?: number) => PetStoreLicenseResult;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeApiCode(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-z0-9-]{1,80}$/.test(value) ? value : undefined;
}

function errorCodeForResponse(status: number, code?: string): PetStoreClientErrorCode {
  if (code === "credentials-invalid") return "credentials-invalid";
  if (status === 401 || code === "authentication-required" || code === "session-invalid-or-expired") return "authentication-required";
  if (code === "account-name-unavailable") return "account-name-unavailable";
  if (code === "account-input-invalid") return "invalid-input";
  if (status === 429 || code === "rate-limited") return "rate-limited";
  if (code === "payment-not-configured") return "payment-not-configured";
  if (code === "item-unavailable") return "item-unavailable";
  if (code === "order-not-found") return "order-not-found";
  if (code === "payment-claim-already-confirmed") return code;
  if (code === "entitlement-not-active") return "entitlement-not-active";
  if (code === "bundle-unavailable") return "bundle-unavailable";
  if (code === "order-payment-presentation-unavailable" || code === "order-payment-presentation-expired") return "payment-presentation-unavailable";
  if (code === "download-token-invalid" || code === "download-token-invalid-or-used" || code === "bundle-integrity-failed") return "download-invalid";
  return "server-error";
}

function validIso(value: unknown): value is string {
  return typeof value === "string" && value.length <= 40 && Number.isFinite(Date.parse(value));
}

function isWeChatPaymentPayload(value: string): boolean {
  if (value.length > MAX_PAYMENT_URL_LENGTH) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "weixin:" && parsed.hostname === "wxpay" && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function isApprovedMiniProgramCodeDataUrl(value: string): boolean {
  if (value.length > 360_000 || !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(value)) return false;
  try {
    const bytes = Buffer.from(value.slice("data:image/png;base64,".length), "base64");
    return bytes.length >= 128 && bytes.length <= 256 * 1024
      && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      && bytes.toString("ascii", 12, 16) === "IHDR"
      && bytes.readUInt32BE(16) >= 180 && bytes.readUInt32BE(16) <= 1280
      && bytes.readUInt32BE(20) >= 180 && bytes.readUInt32BE(20) <= 1280;
  } catch { return false; }
}

function parseCatalogItem(value: unknown): ParsedCatalogItem | null {
  if (!isRecord(value)
    || typeof value.itemId !== "string" || !ITEM_ID.test(value.itemId)
    || typeof value.name !== "string" || !value.name.trim() || value.name.length > 120
    || typeof value.version !== "string" || value.version.length > 40
    || !Number.isSafeInteger(value.priceMinor) || (value.priceMinor as number) < 0
    || value.currency !== "CNY"
    || (value.availability !== "available" && value.availability !== "unavailable")) return null;
  let approvedImage: ApprovedImageDescriptor | undefined;
  if (isRecord(value.preview) && value.preview.kind === "approved-image"
    && value.preview.contentType === "image/png"
    && typeof value.preview.sha256 === "string" && SHA256.test(value.preview.sha256)
    && Number.isSafeInteger(value.preview.size) && (value.preview.size as number) > 0 && (value.preview.size as number) <= MAX_PREVIEW_BYTES) {
    approvedImage = {
      sha256: value.preview.sha256,
      size: value.preview.size as number,
      contentType: "image/png",
    };
  }
  return {
    item: {
      itemId: value.itemId,
      name: value.name.trim(),
      version: value.version,
      priceMinor: value.priceMinor as number,
      currency: "CNY",
      availability: value.availability,
      releaseStatus: value.availability === "available" ? "released" : "coming-soon",
    },
    ...(approvedImage ? { approvedImage } : {}),
  };
}

function parseEntitlement(value: unknown): PetStoreEntitlement | null {
  if (!isRecord(value)
    || typeof value.entitlementId !== "string" || !ITEM_ID.test(value.entitlementId)
    || typeof value.itemId !== "string" || !ITEM_ID.test(value.itemId)
    || (value.kind !== "permanent" && value.kind !== "time-limited")
    || (value.status !== "active" && value.status !== "expired" && value.status !== "revoked")
    || !validIso(value.grantedAt)
    || (value.expiresAt !== undefined && !validIso(value.expiresAt))
    || (value.source !== "payment" && value.source !== "verified-reward" && value.source !== "manual-adjustment")) return null;
  return {
    entitlementId: value.entitlementId,
    itemId: value.itemId,
    kind: value.kind,
    status: value.status,
    grantedAt: value.grantedAt,
    ...(typeof value.expiresAt === "string" ? { expiresAt: value.expiresAt } : {}),
    source: value.source,
  };
}

function parseOrder(value: unknown): PetStoreOrderSummary | null {
  if (!isRecord(value)
    || typeof value.orderId !== "string" || !ORDER_ID.test(value.orderId)
    || typeof value.itemId !== "string" || !ITEM_ID.test(value.itemId)
    || !ORDER_STATUSES.includes(value.status as PetStoreOrderSummary["status"])
    || !Number.isSafeInteger(value.amountMinor) || (value.amountMinor as number) < 0
    || value.currency !== "CNY"
    || (value.buyerConfirmed !== undefined && typeof value.buyerConfirmed !== "boolean")
    || !validIso(value.createdAt) || !validIso(value.expiresAt)) return null;
  return {
    orderId: value.orderId,
    itemId: value.itemId,
    status: value.status as PetStoreOrderSummary["status"],
    amountMinor: value.amountMinor as number,
    currency: "CNY",
    createdAt: value.createdAt,
    expiresAt: value.expiresAt,
    ...(typeof value.buyerConfirmed === "boolean" ? { buyerConfirmed: value.buyerConfirmed } : {}),
  };
}

function expirePendingOrder(order: PetStoreOrderSummary, now: number): PetStoreOrderSummary {
  return order.status === "pending-payment" && order.buyerConfirmed !== true && Date.parse(order.expiresAt) <= now
    ? { ...order, status: "closed" }
    : order;
}

function sameHex(left: string, right: string): boolean {
  if (!SHA256.test(left) || !SHA256.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

async function readBoundedResponse(response: Response, limit: number): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new PetStoreClientError("server-error");
      }
      chunks.push(Buffer.from(part.value));
    }
  } catch (error) {
    if (error instanceof PetStoreClientError) throw error;
    throw new PetStoreClientError("network-error");
  } finally {
    try { reader.releaseLock(); } catch { /* stream already cancelled */ }
  }
  return Buffer.concat(chunks, size);
}

export class PetStoreClient {
  private readonly baseUrl: URL | null;
  private readonly legacyPilotLogin: boolean;
  private wechatLoginAttempt: { id: string; pollTicket: string; expiresAt: number; legacy: boolean } | null = null;
  private readonly pendingOrderRequests = new Map<string, Promise<PetStoreOrderCreateResponse>>();
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly createId: () => string;
  private readonly qrEncoder: (payload: string) => Promise<string>;
  private readonly licenseVerifier: (code: unknown, now?: number) => PetStoreLicenseResult;

  constructor(private readonly options: PetStoreClientOptions) {
    this.baseUrl = resolvePetStoreBaseUrl(options.baseUrl, options.isPackaged);
    this.legacyPilotLogin = !options.isPackaged && options.allowLegacyPilotLogin === true;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.createId = options.createId ?? randomUUID;
    this.qrEncoder = options.qrEncoder ?? (async (payload) => {
      const QRCode = await import("qrcode");
      return QRCode.toDataURL(payload, { errorCorrectionLevel: "M", margin: 2, width: 280 });
    });
    this.licenseVerifier = options.licenseVerifier ?? ((code, now) => decodePetStoreLicense(code, PET_STORE_LICENSE_PUBLIC_KEYS, now));
  }

  get configured(): boolean { return this.baseUrl !== null; }
  get sessionStoreAvailable(): boolean { return this.options.sessionStore.available; }

  snapshot(): { configured: boolean; authenticated: boolean; accountName?: string; sessionExpiresAt?: string; status: "ready" | "not-configured" | "invalid-configuration" | "authentication-required" | "session-expired" | "encryption-unavailable" } {
    if (!this.configured) return {
      configured: false,
      authenticated: false,
      status: this.options.baseUrl?.trim() ? "invalid-configuration" : "not-configured",
    };
    if (!this.sessionStoreAvailable) return { configured: true, authenticated: false, status: "encryption-unavailable" };
    const session = this.options.sessionStore.load();
    if (!session) return { configured: true, authenticated: false, status: "authentication-required" };
    if (Date.parse(session.expiresAt) <= this.now()) {
      this.options.sessionStore.clear();
      return { configured: true, authenticated: false, status: "session-expired" };
    }
    return { configured: true, authenticated: true, accountName: session.accountName, sessionExpiresAt: session.expiresAt, status: "ready" };
  }

  async register(accountName: string, password: string): Promise<{ accountName: string }> {
    this.assertConfigured();
    this.validateCredentials(accountName, password);
    const response = await this.requestJson("/v1/accounts", { method: "POST", body: { accountName, password } });
    if (!isRecord(response) || typeof response.accountId !== "string" || !ACCOUNT_ID.test(response.accountId)) throw new PetStoreClientError("server-error");
    return { accountName };
  }

  async login(accountName: string, password: string): Promise<{ accountName: string; expiresAt: string }> {
    this.wechatLoginAttempt = null;
    this.assertConfigured();
    this.validateCredentials(accountName, password);
    if (!this.sessionStoreAvailable) throw new PetStoreClientError("encryption-unavailable");
    const response = await this.requestJson("/v1/sessions", { method: "POST", body: { accountName, password } });
    if (!isRecord(response)
      || typeof response.accountId !== "string" || !ACCOUNT_ID.test(response.accountId)
      || typeof response.accessToken !== "string" || !TOKEN.test(response.accessToken)
      || response.tokenType !== "Bearer" || !validIso(response.expiresAt)
      || Date.parse(response.expiresAt) <= this.now()
      || Date.parse(response.expiresAt) > this.now() + MAX_SESSION_TTL_MS + MAX_SESSION_TTL_SKEW_MS) throw new PetStoreClientError("server-error");
    const session: PetStoreSession = {
      accountId: response.accountId,
      accountName,
      accessToken: response.accessToken,
      expiresAt: response.expiresAt,
      pendingOrderKeys: Object.create(null) as Record<string, string>,
      pendingOrderIds: Object.create(null) as Record<string, string>,
    };
    if (!this.options.sessionStore.save(session)) {
      try { await this.requestJson("/v1/sessions/current", { method: "DELETE", accessToken: session.accessToken }); } catch { /* do not retain an unpersisted token */ }
      throw new PetStoreClientError("encryption-unavailable");
    }
    return { accountName, expiresAt: session.expiresAt };
  }

  /**
   * Desktop sign-in with WeChat instead of a store account. The desktop shows the
   * returned Mini Program code; the phone confirms and `wechatLoginStatus` exchanges
   * that confirmation for this machine's own bearer. The Renderer sees a local
   * attempt ID; the polling credential is kept in Main.
   */
  async wechatLoginStart(): Promise<{ ticket: string; qrDataUrl: string; expiresAt: string }> {
    this.assertConfigured();
    if (!this.sessionStoreAvailable) throw new PetStoreClientError("encryption-unavailable");
    const attempt = { id: randomUUID(), pollTicket: "", expiresAt: 0, legacy: false };
    this.wechatLoginAttempt = attempt;
    let response: unknown;
    try {
      response = await this.requestJson("/v1/desktop/wechat-login/secure/start", {
        method: "POST", body: {}, detectMissingRoute: this.legacyPilotLogin,
      });
    } catch (error) {
      if (!this.legacyPilotLogin || this.wechatLoginAttempt !== attempt
        || !(error instanceof PetStoreClientError) || error.code !== "route-not-found") throw error;
      response = await this.requestJson("/v1/desktop/wechat-login/start", { method: "POST", body: {} });
      attempt.legacy = true;
    }
    if (this.wechatLoginAttempt !== attempt) throw new PetStoreClientError("session-expired");
    if (!isRecord(response)
      || typeof response.ticket !== "string" || !/^[A-Za-z0-9_-]{32}$/.test(response.ticket)
      || typeof response.code !== "string" || !isApprovedMiniProgramCodeDataUrl(response.code)
      || !validIso(response.expiresAt) || Date.parse(response.expiresAt) <= this.now()) throw new PetStoreClientError("server-error");
    attempt.pollTicket = response.ticket;
    attempt.expiresAt = Date.parse(response.expiresAt);
    return { ticket: attempt.id, qrDataUrl: response.code, expiresAt: response.expiresAt };
  }

  async wechatLoginStatus(ticket: string): Promise<{ status: "pending" | "confirmed"; accountName?: string; expiresAt?: string }> {
    this.assertConfigured();
    if (!this.sessionStoreAvailable) throw new PetStoreClientError("encryption-unavailable");
    const attempt = this.wechatLoginAttempt;
    if (!attempt || attempt.id !== ticket || attempt.expiresAt <= this.now()) throw new PetStoreClientError("session-expired");
    const response = attempt.legacy
      ? await this.requestJson(`/v1/desktop/wechat-login/status?ticket=${encodeURIComponent(attempt.pollTicket)}`)
      : await this.requestJson("/v1/desktop/wechat-login/secure/status", { method: "POST", body: { ticket: attempt.pollTicket } });
    if (this.wechatLoginAttempt !== attempt) throw new PetStoreClientError("session-expired");
    if (!isRecord(response)) throw new PetStoreClientError("server-error");
    if (response.status === "pending") return { status: "pending" };
    if (response.status !== "confirmed"
      || typeof response.accountId !== "string" || !ACCOUNT_ID.test(response.accountId)
      || typeof response.accessToken !== "string" || !TOKEN.test(response.accessToken)
      || !validIso(response.expiresAt) || Date.parse(response.expiresAt) <= this.now()
      || Date.parse(response.expiresAt) > this.now() + MAX_SESSION_TTL_MS + MAX_SESSION_TTL_SKEW_MS
      || typeof response.accountLabel !== "string" || !/^wx[0-9a-f]{6}$/.test(response.accountLabel)) {
      throw new PetStoreClientError("server-error");
    }
    const session: PetStoreSession = {
      accountId: response.accountId,
      accountName: response.accountLabel,
      accessToken: response.accessToken,
      expiresAt: response.expiresAt,
      pendingOrderKeys: Object.create(null) as Record<string, string>,
      pendingOrderIds: Object.create(null) as Record<string, string>,
    };
    this.wechatLoginAttempt = null;
    if (!this.options.sessionStore.save(session)) {
      try { await this.requestJson("/v1/sessions/current", { method: "DELETE", accessToken: session.accessToken }); } catch { /* do not retain an unpersisted token */ }
      throw new PetStoreClientError("encryption-unavailable");
    }
    return { status: "confirmed", accountName: session.accountName, expiresAt: session.expiresAt };
  }

  async logout(): Promise<{ remotelyRevoked: boolean }> {
    this.wechatLoginAttempt = null;
    const session = this.options.sessionStore.load();
    if (!session) return { remotelyRevoked: true };
    if (!this.configured) { this.options.sessionStore.clear(); return { remotelyRevoked: false }; }
    let remotelyRevoked = false;
    try {
      this.assertConfigured();
      await this.requestJson("/v1/sessions/current", { method: "DELETE", accessToken: session.accessToken, acceptStatuses: [204] });
      remotelyRevoked = true;
    } catch (error) {
      // A 401 means the server already discarded this session. For every other failure the local
      // token is still erased; it naturally expires server-side and never remains usable here.
      if (error instanceof PetStoreClientError && error.code === "authentication-required") remotelyRevoked = true;
    }
    this.clearExpiredSession(session.accessToken);
    return { remotelyRevoked };
  }

  async catalog(skipApprovedPreviewFor: ReadonlySet<string> = new Set()): Promise<PetStoreCatalogItem[]> {
    const session = this.requireSession();
    const response = await this.requestJson("/v1/store/catalog", { accessToken: session.accessToken });
    if (!isRecord(response) || !Array.isArray(response.items) || response.items.length > 100) throw new PetStoreClientError("server-error");
    const parsedItems = response.items.map(parseCatalogItem);
    if (parsedItems.some((item) => !item) || new Set(parsedItems.map((item) => item!.item.itemId)).size !== parsedItems.length) throw new PetStoreClientError("server-error");
    const items = (parsedItems as ParsedCatalogItem[]).map((entry) => entry.item);
    let previewBudget = MAX_TOTAL_PREVIEW_BYTES;
    let previewCount = 0;
    for (const entry of parsedItems as ParsedCatalogItem[]) {
      if (!entry.approvedImage || skipApprovedPreviewFor.has(entry.item.itemId)
        || entry.approvedImage.size > previewBudget || previewCount >= 4) continue;
      try {
        const dataUrl = await this.fetchApprovedPreview(entry.item.itemId, entry.approvedImage, session.accessToken);
        entry.item.preview = { kind: "approved-inline", dataUrl };
        previewBudget -= entry.approvedImage.size;
        previewCount += 1;
      } catch (error) {
        if (error instanceof PetStoreClientError && error.code === "authentication-required") throw error;
        // An approved image is optional presentation data; keep the verified product facts usable.
      }
    }
    return items;
  }

  async entitlements(): Promise<PetStoreEntitlement[]> {
    const session = this.requireSession();
    const response = await this.requestJson("/v1/accounts/me/entitlements", { accessToken: session.accessToken });
    if (!isRecord(response) || response.status !== "ready" || !Array.isArray(response.entitlements)) throw new PetStoreClientError("server-error");
    const items = response.entitlements.map(parseEntitlement);
    if (items.some((item) => !item)) throw new PetStoreClientError("server-error");
    return items as PetStoreEntitlement[];
  }

  createOrder(itemId: string): Promise<PetStoreOrderCreateResponse> {
    let session: PetStoreSession;
    try { session = this.requireSession(); }
    catch (error) { return Promise.reject(error); }
    const requestKey = session.accessToken + ":" + itemId;
    const pending = this.pendingOrderRequests.get(requestKey);
    if (pending) return pending;
    const operation = this.createOrderInternal(itemId, undefined, session);
    this.pendingOrderRequests.set(requestKey, operation);
    const clearPending = () => {
      if (this.pendingOrderRequests.get(requestKey) === operation) this.pendingOrderRequests.delete(requestKey);
    };
    void operation.then(clearPending, clearPending);
    return operation;
  }

  private async createOrderInternal(itemId: string, expectedOrderId?: string, session = this.requireSession()): Promise<PetStoreOrderCreateResponse> {
    if (!ITEM_ID.test(itemId)) throw new PetStoreClientError("invalid-input");
    const pendingKey = session.pendingOrderKeys[itemId];
    if (expectedOrderId && (session.pendingOrderIds[itemId] !== expectedOrderId || !pendingKey)) {
      throw new PetStoreClientError("payment-presentation-unavailable");
    }
    const catalog = await this.catalog();
    const item = catalog.find((candidate) => candidate.itemId === itemId);
    if (!item || item.availability !== "available") throw new PetStoreClientError("item-unavailable");
    const idempotencyKey = pendingKey ?? this.createId();
    if (!/^[A-Za-z0-9._~-]{16,128}$/.test(idempotencyKey)) throw new PetStoreClientError("server-error");
    if (!pendingKey) {
      session.pendingOrderKeys[itemId] = idempotencyKey;
      if (!this.saveCurrentSession(session)) throw new PetStoreClientError("encryption-unavailable");
    }
    let response: unknown;
    try {
      response = await this.requestJson(`/v1/orders`, {
        method: "POST",
        accessToken: session.accessToken,
        body: { itemId },
        headers: { "Idempotency-Key": idempotencyKey },
      });
    } catch (error) {
      if (error instanceof PetStoreClientError && error.code === "order-replay-terminal" && error.orderId) {
        if (expectedOrderId && error.orderId !== expectedOrderId) throw new PetStoreClientError("payment-presentation-unavailable");
        const order = await this.order(error.orderId);
        if (order.itemId !== itemId || order.status === "pending-payment") throw new PetStoreClientError("server-error");
        delete session.pendingOrderKeys[itemId];
        delete session.pendingOrderIds[itemId];
        this.saveCurrentSession(session);
        return { order, recoveredExisting: true };
      }
      throw error;
    }
    if (!isRecord(response) || typeof response.orderId !== "string" || !ORDER_ID.test(response.orderId)
      || (expectedOrderId !== undefined && response.orderId !== expectedOrderId)
      || response.status !== "pending-payment" || !Number.isSafeInteger(response.amountMinor) || (response.amountMinor as number) < 0
      || response.currency !== "CNY" || !validIso(response.expiresAt) || !isRecord(response.paymentPresentation)
      || typeof response.paymentPresentation.value !== "string"
      || !((response.paymentPresentation.kind === "qr-payload" && isWeChatPaymentPayload(response.paymentPresentation.value))
        || (response.paymentPresentation.kind === "mini-program-code" && isApprovedMiniProgramCodeDataUrl(response.paymentPresentation.value)))
      || !validIso(response.paymentPresentation.expiresAt)
      || Date.parse(response.paymentPresentation.expiresAt) <= this.now()) throw new PetStoreClientError("server-error");
    const order = await this.order(response.orderId);
    if (order.itemId !== itemId || order.amountMinor !== response.amountMinor || order.currency !== response.currency) {
      throw new PetStoreClientError("server-error");
    }
    if (order.status !== "pending-payment") {
      delete session.pendingOrderKeys[itemId];
      delete session.pendingOrderIds[itemId];
      this.saveCurrentSession(session);
      return { order, recoveredExisting: true };
    }
    session.pendingOrderIds[itemId] = order.orderId;
    this.saveCurrentSession(session);
    if (order.buyerConfirmed) return { order, recoveredExisting: true };
    const miniProgram = response.paymentPresentation.kind === "mini-program-code";
    const paymentQrDataUrl = miniProgram ? response.paymentPresentation.value : await this.encodePaymentQr(response.paymentPresentation.value);
    return { order, paymentQrDataUrl, paymentExpiresAt: response.paymentPresentation.expiresAt,
      paymentMode: miniProgram ? "wechat-mini-program" : "wechat-native" };
  }

  async order(orderId: string): Promise<PetStoreOrderSummary> {
    const session = this.requireSession();
    if (!ORDER_ID.test(orderId)) throw new PetStoreClientError("invalid-input");
    const response = await this.requestJson(`/v1/orders/${encodeURIComponent(orderId)}`, { accessToken: session.accessToken });
    const parsedOrder = parseOrder(response);
    const order = parsedOrder ? expirePendingOrder(parsedOrder, this.now()) : null;
    if (!order || order.orderId !== orderId) throw new PetStoreClientError("server-error");
    if (order.status !== "pending-payment" && session.pendingOrderIds[order.itemId] === order.orderId) {
      delete session.pendingOrderKeys[order.itemId];
      delete session.pendingOrderIds[order.itemId];
      this.saveCurrentSession(session);
    }
    return order;
  }

  async orders(): Promise<PetStoreOrderSummary[]> {
    const session = this.requireSession();
    const response = await this.requestJson("/v1/accounts/me/orders?limit=20", { accessToken: session.accessToken });
    if (!isRecord(response) || response.status !== "ready" || !Array.isArray(response.orders) || response.orders.length > 100) {
      throw new PetStoreClientError("server-error");
    }
    const orders = response.orders.map(parseOrder).map((item) => item ? expirePendingOrder(item, this.now()) : null);
    if (orders.some((item) => !item) || new Set(orders.map((item) => item!.orderId)).size !== orders.length) throw new PetStoreClientError("server-error");
    let cleared = false;
    for (const order of orders as PetStoreOrderSummary[]) {
      if (order.status === "pending-payment" || session.pendingOrderIds[order.itemId] !== order.orderId) continue;
      delete session.pendingOrderKeys[order.itemId];
      delete session.pendingOrderIds[order.itemId];
      cleared = true;
    }
    if (cleared) this.saveCurrentSession(session);
    return orders as PetStoreOrderSummary[];
  }

  async paymentPresentation(orderId: string): Promise<{ paymentQrDataUrl: string; paymentExpiresAt: string; paymentMode: "wechat-native" | "wechat-mini-program" } | { updatedOrder: PetStoreOrderSummary }> {
    const session = this.requireSession();
    if (!ORDER_ID.test(orderId)) throw new PetStoreClientError("invalid-input");
    const order = await this.order(orderId);
    if (order.status !== "pending-payment" || order.buyerConfirmed) return { updatedOrder: order };
    try {
      const response = await this.requestJson(`/v1/orders/${encodeURIComponent(orderId)}/payment-presentation`, { accessToken: session.accessToken });
      if (!isRecord(response) || typeof response.value !== "string"
        || !((response.kind === "qr-payload" && isWeChatPaymentPayload(response.value))
          || (response.kind === "mini-program-code" && isApprovedMiniProgramCodeDataUrl(response.value)))
        || !validIso(response.expiresAt) || Date.parse(response.expiresAt) <= this.now()) {
        throw new PetStoreClientError("payment-presentation-unavailable");
      }
      const miniProgram = response.kind === "mini-program-code";
      return { paymentQrDataUrl: miniProgram ? response.value : await this.encodePaymentQr(response.value),
        paymentExpiresAt: response.expiresAt, paymentMode: miniProgram ? "wechat-mini-program" : "wechat-native" };
    } catch (error) {
      if (error instanceof PetStoreClientError && ((error.code === "order-replay-terminal" && error.orderId === orderId)
        || error.code === "payment-claim-already-confirmed")) {
        const latest = await this.order(orderId);
        if (latest.status !== "pending-payment" || latest.buyerConfirmed) return { updatedOrder: latest };
        throw new PetStoreClientError("server-error");
      }
      if (!(error instanceof PetStoreClientError) || error.code !== "payment-presentation-unavailable"
        || session.pendingOrderIds[order.itemId] !== orderId) throw error;
      const refreshed = await this.createOrderInternal(order.itemId, orderId);
      if (refreshed.order.orderId === orderId && (refreshed.order.status !== "pending-payment" || refreshed.order.buyerConfirmed)) {
        return { updatedOrder: refreshed.order };
      }
      if (refreshed.order.orderId !== orderId || !refreshed.paymentQrDataUrl || !refreshed.paymentExpiresAt) {
        throw new PetStoreClientError("payment-presentation-unavailable");
      }
      return { paymentQrDataUrl: refreshed.paymentQrDataUrl, paymentExpiresAt: refreshed.paymentExpiresAt, paymentMode: refreshed.paymentMode ?? "wechat-native" };
    }
  }

  async verifiedDownload(orderId: string): Promise<VerifiedPetStoreDownload> {
    const session = this.requireSession();
    const order = await this.order(orderId);
    if (order.status === "access-revoked" || order.status === "refunded") throw new PetStoreClientError("entitlement-not-active");
    if (order.status === "refund-pending" || order.status === "refund-review") throw new PetStoreClientError("refund-review");
    if (order.status !== "paid") throw new PetStoreClientError("order-not-paid");
    const entitlements = await this.entitlements();
    if (!entitlements.some((item) => item.itemId === order.itemId && item.status === "active" && (!item.expiresAt || Date.parse(item.expiresAt) > this.now()))) {
      throw new PetStoreClientError("entitlement-not-active");
    }
    const grant = await this.requestJson(`/v1/orders/${encodeURIComponent(orderId)}/download-link`, {
      method: "POST",
      accessToken: session.accessToken,
    });
    if (!isRecord(grant) || grant.orderId !== orderId || typeof grant.downloadToken !== "string" || !TOKEN.test(grant.downloadToken)
      || typeof grant.licenseCode !== "string" || grant.licenseCode.length > 4096 || !validIso(grant.expiresAt)
      || Date.parse(grant.expiresAt) <= this.now() || !isRecord(grant.manifest)
      || grant.manifest.itemId !== order.itemId || typeof grant.manifest.contentId !== "string" || !SHA256.test(grant.manifest.contentId)
      || typeof grant.manifest.sha256 !== "string" || !SHA256.test(grant.manifest.sha256)
      || !Number.isSafeInteger(grant.manifest.size) || (grant.manifest.size as number) < 1 || (grant.manifest.size as number) > MAX_BUNDLE_BYTES
      || !sameHex(grant.manifest.contentId, grant.manifest.sha256)) throw new PetStoreClientError("download-invalid");
    const verification = this.licenseVerifier(grant.licenseCode, this.now());
    if (!verification.ok
      || (this.options.licenseVerifier === undefined && !Object.hasOwn(PET_STORE_LICENSE_PUBLIC_KEYS, verification.keyId))
      || !isPetStoreLicenseKeyAllowedForItem(verification.keyId, verification.payload.itemId)
      || verification.payload.itemId !== grant.manifest.itemId
      || verification.payload.contentId !== grant.manifest.contentId) throw new PetStoreClientError("license-invalid");
    const bundleBytes = await this.downloadBundle(grant.downloadToken, session.accessToken, grant.manifest.size as number, grant.manifest.sha256);
    return { order, payload: verification.payload, bundleBytes };
  }

  protectedOwner(): string | null {
    const session = this.options.sessionStore.load();
    return session ? protectedPetOwner(session.accountId) : null;
  }

  async downloadProtectedStyle(orderId: string, device: PetStoreDeviceKey): Promise<{ bytes: Buffer; owner: string }> {
    if (!ORDER_ID.test(orderId)) throw new PetStoreClientError("invalid-input");
    const session = this.requireSession();
    const order = await this.order(orderId);
    if (order.status === "access-revoked" || order.status === "refunded") throw new PetStoreClientError("entitlement-not-active");
    if (order.status === "refund-pending" || order.status === "refund-review") throw new PetStoreClientError("refund-review");
    if (order.status !== "paid") throw new PetStoreClientError("order-not-paid");
    const publicKey = await device.publicKey();
    const parsedKey = parsePetStoreDevicePublicKey(publicKey);
    if (!parsedKey) throw new PetStoreClientError("encryption-unavailable");
    const path = `/v1/orders/${encodeURIComponent(orderId)}/protected-package`;
    const challengeResult = await this.requestJson(`${path}/challenge`, {
      method: "POST", accessToken: session.accessToken, body: { publicKey }, detectMissingRoute: true,
    });
    if (!isRecord(challengeResult) || typeof challengeResult.challenge !== "string" || !TOKEN.test(challengeResult.challenge)) {
      throw new PetStoreClientError("download-invalid");
    }
    const challenge = challengeResult.challenge;
    const fingerprint = petStoreDeviceFingerprint(parsedKey);
    const proof = (await device.prove(protectedPlaybackProof(challenge, orderId, fingerprint))).toString("base64url");
    this.assertCurrentSession(session.accessToken);
    let response: Response;
    try {
      response = await this.fetchImpl(this.url(path), {
        method: "POST", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(90_000),
        headers: { Authorization: `Bearer ${session.accessToken}`, Accept: PROTECTED_PACKAGE_MIME, "Content-Type": "application/json" },
        body: JSON.stringify({ publicKey, challenge, proof }),
      });
    } catch { throw new PetStoreClientError("network-error"); }
    this.assertResponseOrigin(response);
    if (!response.ok) {
      if (response.status === 401) this.clearExpiredSession(session.accessToken);
      let code: string | undefined;
      try {
        const body: unknown = JSON.parse((await readBoundedResponse(response, JSON_LIMIT)).toString("utf8"));
        if (isRecord(body)) code = safeApiCode(body.error);
      } catch { /* HTTP status is sufficient for a bounded error */ }
      throw new PetStoreClientError(errorCodeForResponse(response.status, code));
    }
    if (response.headers.get("content-type")?.split(";", 1)[0].trim() !== PROTECTED_PACKAGE_MIME) {
      throw new PetStoreClientError("download-invalid");
    }
    const bytes = await readBoundedResponse(response, MAX_PROTECTED_PACKAGE_BYTES);
    const packageOwner = protectedPetOwner(session.accountId);
    const bundle = openProtectedPetPackage(bytes, PET_STORE_LICENSE_PUBLIC_KEYS);
    this.assertCurrentSession(session.accessToken);
    if (bundle?.header.owner !== packageOwner || bundle.header.device !== fingerprint || bundle.header.itemId !== order.itemId) {
      throw new PetStoreClientError("license-invalid");
    }
    return { bytes, owner: packageOwner };
  }

  private async fetchApprovedPreview(itemId: string, descriptor: ApprovedImageDescriptor, accessToken: string): Promise<string> {
    this.assertConfigured();
    this.assertCurrentSession(accessToken);
    if (!ITEM_ID.test(itemId) || descriptor.contentType !== "image/png" || descriptor.size < 1 || descriptor.size > MAX_PREVIEW_BYTES || !SHA256.test(descriptor.sha256)) {
      throw new PetStoreClientError("server-error");
    }
    let response: Response;
    try {
      response = await this.fetchImpl(this.url(`/v1/store/items/${encodeURIComponent(itemId)}/preview`), {
        method: "GET",
        headers: { Authorization: `Bearer ${accessToken}`, Accept: "image/png" },
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(12_000),
      });
    } catch { throw new PetStoreClientError("network-error"); }
    this.assertResponseOrigin(response);
    if (response.status === 401) { this.clearExpiredSession(accessToken); throw new PetStoreClientError("authentication-required"); }
    if (!response.ok) throw new PetStoreClientError(errorCodeForResponse(response.status));
    if (response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "image/png") throw new PetStoreClientError("download-invalid");
    const declaredSize = response.headers.get("content-length");
    if (declaredSize && (!/^\d+$/.test(declaredSize) || Number(declaredSize) !== descriptor.size || Number(declaredSize) > MAX_PREVIEW_BYTES)) {
      throw new PetStoreClientError("download-invalid");
    }
    const headerHash = response.headers.get("x-content-sha256");
    if (!headerHash || !sameHex(headerHash, descriptor.sha256)) throw new PetStoreClientError("download-invalid");
    const bytes = await readBoundedResponse(response, MAX_PREVIEW_BYTES);
    if (bytes.length !== descriptor.size || !sameHex(createHash("sha256").update(bytes).digest("hex"), descriptor.sha256)) throw new PetStoreClientError("download-invalid");
    const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    if (bytes.length < 24 || !bytes.subarray(0, 8).equals(pngSignature) || bytes.readUInt32BE(8) !== 13 || bytes.toString("ascii", 12, 16) !== "IHDR") {
      throw new PetStoreClientError("download-invalid");
    }
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    if (width < 1 || height < 1 || width > 2048 || height > 2048 || width * height > 4_194_304) throw new PetStoreClientError("download-invalid");
    this.assertCurrentSession(accessToken);
    return `data:image/png;base64,${bytes.toString("base64")}`;
  }

  private async downloadBundle(token: string, accessToken: string, expectedSize: number, expectedSha256: string): Promise<Buffer> {
    this.assertConfigured();
    this.assertCurrentSession(accessToken);
    if (!TOKEN.test(token)) throw new PetStoreClientError("download-invalid");
    let response: Response;
    try {
      response = await this.fetchImpl(this.url(`/v1/downloads/${encodeURIComponent(token)}`), {
        method: "GET",
        headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/vnd.penguin.pet-style-bundle" },
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(5 * 60_000),
      });
    } catch { throw new PetStoreClientError("network-error"); }
    this.assertResponseOrigin(response);
    if (response.status === 401) { this.clearExpiredSession(accessToken); throw new PetStoreClientError("authentication-required"); }
    if (!response.ok) {
      let errorCode: string | undefined;
      try {
        const errorBody: unknown = JSON.parse((await readBoundedResponse(response, JSON_LIMIT)).toString("utf8"));
        if (isRecord(errorBody)) errorCode = safeApiCode(errorBody.code) ?? safeApiCode(errorBody.error);
      } catch { /* status still maps to a safe generic error */ }
      const mapped = errorCodeForResponse(response.status, errorCode);
      throw new PetStoreClientError(mapped);
    }
    if (response.headers.get("content-type")?.split(";", 1)[0].trim() !== "application/vnd.penguin.pet-style-bundle") throw new PetStoreClientError("download-invalid");
    const declaredSize = response.headers.get("content-length");
    if (declaredSize && (!/^\d+$/.test(declaredSize) || Number(declaredSize) !== expectedSize || Number(declaredSize) > MAX_BUNDLE_BYTES)) {
      throw new PetStoreClientError("download-invalid");
    }
    const headerHash = response.headers.get("x-content-sha256");
    if (!headerHash || !sameHex(headerHash, expectedSha256)) throw new PetStoreClientError("download-invalid");
    const reader = response.body?.getReader();
    if (!reader) throw new PetStoreClientError("download-invalid");
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > MAX_BUNDLE_BYTES || size > expectedSize) {
          await reader.cancel();
          throw new PetStoreClientError("download-invalid");
        }
        chunks.push(Buffer.from(part.value));
      }
    } catch (error) {
      if (error instanceof PetStoreClientError) throw error;
      throw new PetStoreClientError("network-error");
    } finally {
      try { reader.releaseLock(); } catch { /* stream already cancelled */ }
    }
    if (size !== expectedSize) throw new PetStoreClientError("download-invalid");
    const bytes = Buffer.concat(chunks, size);
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (!sameHex(digest, expectedSha256)) throw new PetStoreClientError("download-invalid");
    this.assertCurrentSession(accessToken);
    return bytes;
  }

  private validateCredentials(accountName: string, password: string): void {
    if (!ACCOUNT_NAME.test(accountName) || typeof password !== "string" || password.length < 12 || password.length > 128) {
      throw new PetStoreClientError("invalid-input");
    }
  }

  private async encodePaymentQr(payload: string): Promise<string> {
    let dataUrl: string;
    try { dataUrl = await this.qrEncoder(payload); }
    catch { throw new PetStoreClientError("server-error"); }
    if (!/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(dataUrl) || dataUrl.length > 1_000_000) throw new PetStoreClientError("server-error");
    return dataUrl;
  }

  private assertConfigured(): void {
    if (!this.configured) throw new PetStoreClientError(this.options.baseUrl?.trim() ? "invalid-configuration" : "not-configured");
  }

  private requireSession(): PetStoreSession {
    this.assertConfigured();
    if (!this.sessionStoreAvailable) throw new PetStoreClientError("encryption-unavailable");
    const session = this.options.sessionStore.load();
    if (!session) throw new PetStoreClientError("authentication-required");
    if (Date.parse(session.expiresAt) <= this.now()) {
      this.options.sessionStore.clear();
      throw new PetStoreClientError("session-expired");
    }
    return session;
  }

  private clearExpiredSession(accessToken: string): void {
    if (this.options.sessionStore.load()?.accessToken === accessToken) this.options.sessionStore.clear();
  }

  private assertCurrentSession(accessToken: string): void {
    if (this.requireSession().accessToken !== accessToken) throw new PetStoreClientError("authentication-required");
  }

  private saveCurrentSession(session: PetStoreSession): boolean {
    this.assertCurrentSession(session.accessToken);
    return this.options.sessionStore.save(session);
  }

  private url(path: string): string {
    this.assertConfigured();
    return new URL(path, this.baseUrl!).toString();
  }

  private assertResponseOrigin(response: Response): void {
    if (response.redirected || (response.url && new URL(response.url).origin !== this.baseUrl!.origin)) throw new PetStoreClientError("server-error");
  }

  private async requestJson(path: string, input: {
    method?: string;
    accessToken?: string;
    body?: Record<string, unknown>;
    headers?: Record<string, string>;
    acceptStatuses?: number[];
    detectMissingRoute?: boolean;
  } = {}): Promise<unknown> {
    this.assertConfigured();
    const activeToken = input.method !== "DELETE" ? input.accessToken : undefined;
    if (activeToken) this.assertCurrentSession(activeToken);
    const headers: Record<string, string> = { Accept: "application/json", ...input.headers };
    if (input.accessToken) headers.Authorization = `Bearer ${input.accessToken}`;
    if (input.body) headers["Content-Type"] = "application/json";
    let response: Response;
    try {
      response = await this.fetchImpl(this.url(path), {
        method: input.method ?? "GET",
        headers,
        ...(input.body ? { body: JSON.stringify(input.body) } : {}),
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(12_000),
      });
    } catch { throw new PetStoreClientError("network-error"); }
    this.assertResponseOrigin(response);
    if (input.detectMissingRoute && response.status === 404) throw new PetStoreClientError("route-not-found");
    if (input.acceptStatuses?.includes(response.status)) return undefined;
    if (response.status === 204) return undefined;
    const rawLength = response.headers.get("content-length");
    if (rawLength && (!/^\d+$/.test(rawLength) || Number(rawLength) > JSON_LIMIT)) throw new PetStoreClientError("server-error");
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().startsWith("application/json")) throw new PetStoreClientError("server-error");
    const jsonBytes = await readBoundedResponse(response, JSON_LIMIT);
    let data: unknown;
    try { data = JSON.parse(jsonBytes.toString("utf8")); } catch { throw new PetStoreClientError("server-error"); }
    if (!response.ok) {
      const code = isRecord(data) ? safeApiCode(data.code) ?? safeApiCode(data.error) : undefined;
      if (code === "order-already-terminal" && isRecord(data)
        && typeof data.orderId === "string" && ORDER_ID.test(data.orderId)
        && typeof data.status === "string" && ORDER_STATUSES.includes(data.status as PetStoreOrderSummary["status"])) {
        throw new PetStoreClientError("order-replay-terminal", data.orderId, data.status);
      }
      const mapped = errorCodeForResponse(response.status, code);
      if (response.status === 401 && input.accessToken) this.clearExpiredSession(input.accessToken);
      throw new PetStoreClientError(mapped);
    }
    if (activeToken) this.assertCurrentSession(activeToken);
    return data;
  }
}
