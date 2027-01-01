import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodePetStoreLicense, encodePetStoreLicense } from "../petStoreLicense";
import { sealPetStoreBundle } from "../petStoreBundle";
import { installPetStoreBundle } from "../petStoreInstall";
import { PetStoreClient, PetStoreClientError, resolvePetStoreBaseUrl } from "../petStoreClient";
import { selectPetStoreEndpoint } from "../petStoreEndpoint";
import { isPetStoreLicenseKeyAllowedForItem } from "../petStoreLicenseKeyPolicy";
import { PetStoreSessionStore, type PetStoreSafeStorage, type PetStoreSession } from "../petStoreSessionStore";

const ACCOUNT_NAME = "pet.store.user";
const PASSWORD = randomBytes(16).toString("hex");
const ACCESS_TOKEN = randomBytes(32).toString("base64url");
const DOWNLOAD_TOKEN = randomBytes(32).toString("base64url");
const ITEM_ID = "fixture-style-v1";
const ORDER_ID = "order-owner-1";
let rejectAuthorizedRequests = false;

class TestSafeStorage implements PetStoreSafeStorage {
  enabled = true;
  isEncryptionAvailable(): boolean { return this.enabled; }
  encryptString(value: string): Buffer { return Buffer.from([...Buffer.from(value, "utf8")].reverse()); }
  decryptString(value: Buffer): string { return Buffer.from([...value].reverse()).toString("utf8"); }
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const raw = JSON.stringify(body);
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": String(Buffer.byteLength(raw)), "Cache-Control": "no-store" });
  response.end(raw);
}

async function requestBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const pieces: Buffer[] = [];
  for await (const piece of request) pieces.push(Buffer.from(piece));
  return JSON.parse(Buffer.concat(pieces).toString("utf8")) as Record<string, unknown>;
}

function assertAuth(request: IncomingMessage): boolean {
  return !rejectAuthorizedRequests && request.headers.authorization === `Bearer ${ACCESS_TOKEN}`;
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof PetStoreClientError && error.code === code);
}

async function main(): Promise<void> {
  assert.equal(resolvePetStoreBaseUrl(undefined, false), null);
  assert.equal(resolvePetStoreBaseUrl("http://127.0.0.1:49381", false)?.origin, "http://127.0.0.1:49381");
  assert.equal(resolvePetStoreBaseUrl("http://localhost:49381", true), null);
  assert.equal(resolvePetStoreBaseUrl("https://127.0.0.1", true), null);
  assert.equal(resolvePetStoreBaseUrl("http://192.0.2.10:49381", false), null);
  assert.equal(resolvePetStoreBaseUrl("https://store.example.test", true)?.origin, "https://store.example.test");
  assert.equal(resolvePetStoreBaseUrl("https://user:pass@store.example.test", true), null);
  assert.equal(resolvePetStoreBaseUrl("https://store.example.test/path", true), null);
  assert.equal(resolvePetStoreBaseUrl("https://store.example.test/?token=x", true), null);
  for (const address of ["https://127.1", "https://[::1]", "https://[::ffff:127.0.0.1]", "https://localhost.",
    "https://0.0.0.0", "https://[::]", "https://store.example.test/?", "https://store.example.test/#",
    "https://store.example.test/a/..", "https://@store.example.test", "http://api.qiebanpet.ltd"]) {
    assert.equal(resolvePetStoreBaseUrl(address, true), null);
  }
  assert.equal(resolvePetStoreBaseUrl("http://example.localhost", false), null);
  const official = { baseUrl: "https://api.qiebanpet.ltd", privatePilot: false };
  assert.equal(resolvePetStoreBaseUrl(official.baseUrl, true)?.origin, official.baseUrl);
  for (const isPackaged of [true, false]) {
    assert.deepEqual(selectPetStoreEndpoint({ isPackaged }), official);
    const disabled = selectPetStoreEndpoint({ isPackaged, publicOrigin: "", developmentOrigin: "" });
    assert.equal(resolvePetStoreBaseUrl(disabled.baseUrl, isPackaged), null);
    const invalid = selectPetStoreEndpoint({ isPackaged, publicOrigin: "bad", developmentOrigin: "bad" });
    assert.equal(resolvePetStoreBaseUrl(invalid.baseUrl, isPackaged), null);
  }
  const endpoints = {
    publicOrigin: "https://store.example.test",
    developmentOrigin: "http://127.0.0.1:49381",
    pilotOrigin: "https://pilot.example.test",
    pilotEnabled: true,
  };
  assert.deepEqual(selectPetStoreEndpoint({ ...endpoints, isPackaged: true }), { baseUrl: endpoints.publicOrigin, privatePilot: false });
  assert.deepEqual(selectPetStoreEndpoint({ ...endpoints, isPackaged: false }), { baseUrl: endpoints.pilotOrigin, privatePilot: true });
  assert.deepEqual(selectPetStoreEndpoint({ ...endpoints, isPackaged: true, publicOrigin: undefined }), official);
  assert.deepEqual(selectPetStoreEndpoint({ ...endpoints, isPackaged: false, pilotOrigin: undefined }), { baseUrl: undefined, privatePilot: true });
  assert.equal(isPetStoreLicenseKeyAllowedForItem("guga-v1-20261012", ITEM_ID), false);
  assert.equal(isPetStoreLicenseKeyAllowedForItem("guga-v1-20261012", "another-sku"), false);
  assert.equal(isPetStoreLicenseKeyAllowedForItem("test-k1", "another-sku"), true, "isolated injected test verifiers stay testable");

  const workspace = mkdtempSync(join(tmpdir(), "pet-store-client-test-"));
  const sessionFile = join(workspace, "pet-store-session.json");
  const safeStorage = new TestSafeStorage();
  const account = { accountId: "account-owner-1", accountName: ACCOUNT_NAME, accessToken: ACCESS_TOKEN, expiresAt: new Date(Date.now() + 3_600_000).toISOString(), pendingOrderKeys: {}, pendingOrderIds: {} } satisfies PetStoreSession;
  const pollTicket = randomBytes(24).toString("base64url");
  const qrImage = Buffer.alloc(256);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(qrImage);
  qrImage.write("IHDR", 12, "ascii");
  qrImage.writeUInt32BE(280, 16);
  qrImage.writeUInt32BE(280, 20);
  let pollRequests = 0;

  const keyPair = generateKeyPairSync("ed25519");
  const privateKeyPem = keyPair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const publicKeyPem = keyPair.publicKey.export({ type: "spki", format: "pem" }).toString();
  const asset = Buffer.from("verified managed style idle bytes");
  const key = randomBytes(32);
  const assetHash = createHash("sha256").update(asset).digest("hex");
  const bundle = sealPetStoreBundle({
    itemId: ITEM_ID,
    version: "1.0.0",
    title: "Fixture style",
    assets: [{ state: "idle", fileName: "IDLE.webm", sha256: assetHash, bytes: asset.length, data: asset.toString("base64") }],
  }, key);
  const bundleHash = createHash("sha256").update(bundle).digest("hex");
  const approvedPreviewBytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6WQAAAABJRU5ErkJggg==", "base64");
  const approvedPreviewHash = createHash("sha256").update(approvedPreviewBytes).digest("hex");
  const payload = {
    licenseId: "license-order-1",
    itemId: ITEM_ID,
    issuedAt: new Date().toISOString(),
    contentKey: key.toString("base64url"),
    contentId: bundleHash,
  };
  const licenseCode = encodePetStoreLicense(payload, "test-k1", privateKeyPem);
  const publicKeys = { "test-k1": publicKeyPem };
  let wrongScopedLicense = false;
  const licenseVerifier = (code: unknown, now?: number) => wrongScopedLicense
    ? { ok: true as const, keyId: "guga-v1-20261012", payload: { ...payload, itemId: "another-sku" } }
    : decodePetStoreLicense(code, publicKeys, now);

  let currentOrderStatus = "pending-payment";
  let entitlementActive = true;
  let loseFirstOrderResponse = true;
  let terminalReplayNext = false;
  let terminalDuringPresentationNext = false;
  let confirmDuringPresentationNext = false;
  let buyerConfirmed: boolean | undefined;
  let orderExpired = false;
  let presentationExpired = false;
  let redirectLogin = false;
  let rejectCredentials = false;
  let useBadDownloadBytes = false;
  let paymentNotConfigured = false;
  let orderCreateCount = 0;
  let presentationRequestCount = 0;
  let downloadGrantCount = 0;
  let downloadRequestCount = 0;
  let previewRequestCount = 0;
  let badPreviewHash = false;
  let unauthorizedRequests = 0;
  let evilRedirectRequests = 0;
  const idempotencyKeys: string[] = [];
  const createdByKey = new Map<string, string>();

  const server = createServer(async (request, response) => {
    const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (path === "/v1/desktop/wechat-login/secure/start" && request.method === "POST") {
      sendJson(response, 201, { ticket: pollTicket, code: "data:image/png;base64," + qrImage.toString("base64"), expiresAt: new Date(Date.now() + 60_000).toISOString() });
      return;
    }
    if (path === "/v1/desktop/wechat-login/secure/status" && request.method === "POST") {
      assert.equal(request.url, path, "the polling secret stays out of the URL");
      assert.deepEqual(await requestBody(request), { ticket: pollTicket });
      pollRequests++;
      if (pollRequests === 1) sendJson(response, 200, { status: "pending" });
      else sendJson(response, 200, { status: "confirmed", accountId: account.accountId, accountLabel: "wx000001", accessToken: ACCESS_TOKEN, expiresAt: account.expiresAt });
      return;
    }
    if (path === "/evil") { evilRedirectRequests += 1; sendJson(response, 200, {}); return; }
    if (path === "/v1/accounts" && request.method === "POST") {
      const body = await requestBody(request);
      assert.equal(body.accountName, ACCOUNT_NAME);
      assert.equal(body.password, PASSWORD);
      sendJson(response, 201, { accountId: "account-owner-1" });
      return;
    }
    if (path === "/v1/sessions" && request.method === "POST") {
      if (redirectLogin) {
        response.writeHead(302, { Location: "/evil" });
        response.end();
        return;
      }
      const body = await requestBody(request);
      assert.equal(body.accountName, ACCOUNT_NAME);
      assert.equal(body.password, PASSWORD);
      if (rejectCredentials) { sendJson(response, 401, { code: "credentials-invalid" }); return; }
      sendJson(response, 201, { accountId: "account-owner-1", accessToken: ACCESS_TOKEN, tokenType: "Bearer", expiresAt: account.expiresAt });
      return;
    }
    if (path === "/v1/sessions/current" && request.method === "DELETE") {
      if (!assertAuth(request)) { sendJson(response, 401, { code: "authentication-required" }); return; }
      response.writeHead(204);
      response.end();
      return;
    }
    if (path === "/v1/store/catalog" && request.method === "GET") {
      if (!assertAuth(request)) { unauthorizedRequests += 1; sendJson(response, 401, { code: "authentication-required" }); return; }
      sendJson(response, 200, { items: [{ itemId: ITEM_ID, name: "Fixture style", version: "1.0.0", priceMinor: 500, currency: "CNY", availability: "available", preview: { kind: "approved-image", sha256: approvedPreviewHash, size: approvedPreviewBytes.length, contentType: "image/png" } }] });
      return;
    }
    if (path === `/v1/store/items/${ITEM_ID}/preview` && request.method === "GET") {
      if (!assertAuth(request)) { sendJson(response, 401, { code: "authentication-required" }); return; }
      previewRequestCount += 1;
      response.writeHead(200, { "Content-Type": "image/png", "Content-Length": String(approvedPreviewBytes.length), "X-Content-SHA256": badPreviewHash ? "0".repeat(64) : approvedPreviewHash });
      response.end(approvedPreviewBytes);
      return;
    }
    if (path === "/v1/accounts/me/entitlements" && request.method === "GET") {
      if (!assertAuth(request)) { sendJson(response, 401, { code: "authentication-required" }); return; }
      sendJson(response, 200, { status: "ready", entitlements: entitlementActive ? [{ entitlementId: "entitlement-1", itemId: ITEM_ID, kind: "permanent", status: "active", grantedAt: new Date().toISOString(), source: "payment" }] : [] });
      return;
    }
    if (path === "/v1/orders" && request.method === "POST") {
      if (!assertAuth(request)) { sendJson(response, 401, { code: "authentication-required" }); return; }
      const body = await requestBody(request);
      assert.equal(body.itemId, ITEM_ID);
      const idempotencyKey = String(request.headers["idempotency-key"] ?? "");
      idempotencyKeys.push(idempotencyKey);
      if (paymentNotConfigured) { sendJson(response, 503, { code: "payment-not-configured" }); return; }
      if (terminalReplayNext && createdByKey.has(idempotencyKey)) {
        terminalReplayNext = false;
        sendJson(response, 409, { error: "order-already-terminal", orderId: ORDER_ID, status: currentOrderStatus });
        return;
      }
      let orderId = createdByKey.get(idempotencyKey);
      if (!orderId) {
        orderCreateCount += 1;
        orderId = ORDER_ID;
        createdByKey.set(idempotencyKey, orderId);
      }
      if (loseFirstOrderResponse) {
        loseFirstOrderResponse = false;
        request.socket.destroy();
        return;
      }
      sendJson(response, 201, { orderId, status: "pending-payment", amountMinor: 500, currency: "CNY", expiresAt: new Date(Date.now() + 300_000).toISOString(), paymentPresentation: { kind: "qr-payload", value: "weixin://wxpay/bizpayurl?pr=test", expiresAt: new Date(Date.now() + 240_000).toISOString() } });
      return;
    }
    if (path === `/v1/orders/${ORDER_ID}` && request.method === "GET") {
      if (!assertAuth(request)) { sendJson(response, 401, { code: "authentication-required" }); return; }
      sendJson(response, 200, { orderId: ORDER_ID, itemId: ITEM_ID, status: currentOrderStatus, amountMinor: 500, currency: "CNY",
        buyerConfirmed, createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + (orderExpired ? -1_000 : 300_000)).toISOString() });
      return;
    }
    if (path === "/v1/accounts/me/orders" && request.method === "GET") {
      if (!assertAuth(request)) { sendJson(response, 401, { code: "authentication-required" }); return; }
      const order = { orderId: ORDER_ID, itemId: ITEM_ID, status: currentOrderStatus, amountMinor: 500, currency: "CNY", createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 300_000).toISOString() };
      sendJson(response, 200, { status: "ready", orders: [order] });
      return;
    }
    if (path === `/v1/orders/${ORDER_ID}/payment-presentation` && request.method === "GET") {
      if (!assertAuth(request)) { sendJson(response, 401, { code: "authentication-required" }); return; }
      presentationRequestCount += 1;
      if (confirmDuringPresentationNext) {
        confirmDuringPresentationNext = false;
        buyerConfirmed = true;
        sendJson(response, 409, { error: "payment-claim-already-confirmed" });
        return;
      }
      if (terminalDuringPresentationNext) {
        terminalDuringPresentationNext = false;
        currentOrderStatus = "paid";
        sendJson(response, 409, { error: "order-already-terminal", orderId: ORDER_ID, status: currentOrderStatus });
        return;
      }
      if (currentOrderStatus !== "pending-payment") { sendJson(response, 409, { error: "order-payment-presentation-unavailable" }); return; }
      if (presentationExpired) { sendJson(response, 409, { error: "order-payment-presentation-expired" }); return; }
      sendJson(response, 200, { kind: "qr-payload", value: "weixin://wxpay/bizpayurl?pr=test", expiresAt: new Date(Date.now() + 240_000).toISOString() });
      return;
    }
    if (path === `/v1/orders/${ORDER_ID}/download-link` && request.method === "POST") {
      if (!assertAuth(request)) { sendJson(response, 401, { code: "authentication-required" }); return; }
      downloadGrantCount += 1;
      sendJson(response, 201, { orderId: ORDER_ID, licenseCode, downloadToken: DOWNLOAD_TOKEN, expiresAt: new Date(Date.now() + 60_000).toISOString(), manifest: { itemId: ITEM_ID, contentId: bundleHash, sha256: bundleHash, size: bundle.length } });
      return;
    }
    if (path === `/v1/downloads/${DOWNLOAD_TOKEN}` && request.method === "GET") {
      if (!assertAuth(request)) { sendJson(response, 401, { code: "authentication-required" }); return; }
      downloadRequestCount += 1;
      const bytes = useBadDownloadBytes ? Buffer.from("tampered") : bundle;
      response.writeHead(200, { "Content-Type": "application/vnd.penguin.pet-style-bundle", "Content-Length": String(bytes.length), "X-Content-SHA256": bundleHash });
      response.end(bytes);
      return;
    }
    sendJson(response, 404, { code: "route-not-found" });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("local test server did not bind a TCP port");
  const baseUrl = "http://127.0.0.1:" + address.port;
  const sessionStore = new PetStoreSessionStore(sessionFile, safeStorage, baseUrl);
  const client = new PetStoreClient({
    baseUrl,
    isPackaged: false,
    sessionStore,
    qrEncoder: async (value) => {
      assert.equal(value, "weixin://wxpay/bizpayurl?pr=test");
      return "data:image/png;base64,UE5H";
    },
    licenseVerifier,
  });

  try {
    writeFileSync(sessionFile, JSON.stringify({ schemaVersion: 1, ciphertext: safeStorage.encryptString(JSON.stringify(account)).toString("base64") }));
    assert.equal(client.snapshot().status, "authentication-required");
    await expectCode(client.catalog(), "authentication-required");
    assert.equal(unauthorizedRequests, 0, "the client does not make catalog requests without a session");
    const attempt = await client.wechatLoginStart();
    assert.notEqual(attempt.ticket, pollTicket, "the Renderer handle is different from the polling secret");
    await expectCode(client.wechatLoginStatus(pollTicket), "session-expired");
    assert.equal(pollRequests, 0);
    assert.equal((await client.wechatLoginStatus(attempt.ticket)).status, "pending");
    assert.equal((await client.wechatLoginStatus(attempt.ticket)).status, "confirmed");
    await expectCode(client.wechatLoginStatus(attempt.ticket), "session-expired");
    assert.equal((await client.logout()).remotelyRevoked, true);
    const visitedPaths: string[] = [];
    const legacyFixture: typeof fetch = async (input) => {
      const path = new URL(String(input)).pathname;
      visitedPaths.push(path);
      if (path === "/v1/desktop/wechat-login/secure/start") return Response.json({ code: "route-not-found" }, { status: 404 });
      return Response.json({ ticket: pollTicket, code: "data:image/png;base64," + qrImage.toString("base64"), expiresAt: new Date(Date.now() + 60_000).toISOString() });
    };
    for (const isPackaged of [true, false]) {
      visitedPaths.length = 0;
      const strict = new PetStoreClient({ ...official, sessionStore, isPackaged, fetchImpl: legacyFixture });
      await expectCode(strict.wechatLoginStart(), "server-error");
      assert.deepEqual(visitedPaths, ["/v1/desktop/wechat-login/secure/start"], "no legacy login downgrade");
    }
    let checkedPoll = false;
    const strictLogin = new PetStoreClient({
      ...official, sessionStore, isPackaged: true,
      fetchImpl: async (url, options) => {
        const target = new URL(String(url));
        assert.equal(target.origin, official.baseUrl);
        assert.equal(target.search, "");
        assert.equal(options?.redirect, "error");
        assert.equal(options?.cache, "no-store");
        assert.equal(options?.method, "POST");
        assert.equal(new Headers(options.headers).has("Authorization"), false);
        if (target.pathname.endsWith("/start")) {
          return Response.json({ ticket: pollTicket, code: "data:image/png;base64," + qrImage.toString("base64"),
            expiresAt: new Date(Date.now() + 60_000).toISOString() });
        }
        assert.equal(target.pathname, "/v1/desktop/wechat-login/secure/status");
        assert.deepEqual(JSON.parse(String(options.body)), { ticket: pollTicket });
        checkedPoll = true;
        const other = Response.json({ status: "pending" });
        Object.defineProperty(other, "url", { value: "https://other.example.test/" });
        return other;
      },
    });
    const handle = await strictLogin.wechatLoginStart();
    assert.equal(JSON.stringify(handle).includes(pollTicket), false);
    await expectCode(strictLogin.wechatLoginStatus(handle.ticket), "server-error");
    assert.equal(checkedPoll, true);
    assert.equal(strictLogin.snapshot().authenticated, false);
    await client.register(ACCOUNT_NAME, PASSWORD);
    rejectCredentials = true;
    await expectCode(client.login(ACCOUNT_NAME, PASSWORD), "credentials-invalid");
    assert.equal(client.snapshot().authenticated, false);
    rejectCredentials = false;
    await client.login(ACCOUNT_NAME, PASSWORD);
    assert.equal(client.snapshot().authenticated, true);
    const wrongOriginStore = new PetStoreSessionStore(sessionFile, safeStorage, "https://another-store.example.test");
    assert.equal(wrongOriginStore.load(), null, "a different origin cannot load the previous store's bearer");
    assert.equal(sessionStore.load()?.accessToken, ACCESS_TOKEN);
    let finishCatalog!: (response: Response) => void;
    const pendingCatalog = new Promise<Response>((resolve) => { finishCatalog = resolve; });
    const delayedClient = new PetStoreClient({ baseUrl, isPackaged: false, sessionStore, fetchImpl: () => pendingCatalog });
    const staleCatalog = delayedClient.catalog();
    const secondToken = randomBytes(32).toString("base64url");
    assert.equal(sessionStore.save({ ...account, accountId: "other-account", accessToken: secondToken }), true);
    finishCatalog(Response.json({ items: [] }));
    await expectCode(staleCatalog, "authentication-required");
    assert.equal(sessionStore.load()?.accessToken, secondToken, "late responses cannot reattach an earlier account");
    await client.login(ACCOUNT_NAME, PASSWORD);
    const encryptedSessionText = readFileSync(sessionFile, "utf8");
    assert.equal(encryptedSessionText.includes(ACCESS_TOKEN), false, "the bearer token is not stored in plaintext");
    assert.equal(encryptedSessionText.includes(PASSWORD), false, "the password is not stored in the session file");

    redirectLogin = true;
    await expectCode(client.login(ACCOUNT_NAME, PASSWORD), "network-error");
    assert.equal(evilRedirectRequests, 0, "HTTP redirects are not followed");
    redirectLogin = false;

    const catalog = await client.catalog();
    assert.equal(catalog[0]?.availability, "available");
    assert.deepEqual(catalog[0]?.preview, { kind: "approved-inline", dataUrl: `data:image/png;base64,${approvedPreviewBytes.toString("base64")}` });
    assert.equal(previewRequestCount, 1, "only the fixed same-origin item preview route is fetched");
    const localPreviewPreferred = await client.catalog(new Set([ITEM_ID]));
    assert.equal(localPreviewPreferred[0]?.preview, undefined, "Main can skip approved PNG fetch when its local managed preview is preferred");
    assert.equal(previewRequestCount, 1);
    badPreviewHash = true;
    const unverifiedPreview = await client.catalog();
    assert.equal(unverifiedPreview[0]?.preview, undefined, "preview hash mismatch omits the image but preserves catalog facts");
    badPreviewHash = false;
    assert.equal(unauthorizedRequests, 0);

    await expectCode(client.createOrder(ITEM_ID), "network-error");
    const persistedAfterRetryableFailure = sessionStore.load();
    const retryKey = persistedAfterRetryableFailure?.pendingOrderKeys[ITEM_ID];
    assert.ok(retryKey, "a retryable order attempt persists its idempotency key encrypted");
    const beforeRetry = await client.order(ORDER_ID);
    assert.deepEqual({ orderId: beforeRetry.orderId, itemId: beforeRetry.itemId, status: beforeRetry.status, amountMinor: beforeRetry.amountMinor, currency: beforeRetry.currency }, {
      orderId: ORDER_ID, itemId: ITEM_ID, status: "pending-payment", amountMinor: 500, currency: "CNY",
    });
    const created = await client.createOrder(ITEM_ID);
    assert.equal(created.order.orderId, ORDER_ID);
    assert.equal(created.paymentQrDataUrl, "data:image/png;base64,UE5H");
    assert.equal(JSON.stringify(created).includes("weixin://"), false, "raw payment payload never leaves Main");
    assert.equal(orderCreateCount, 1, "the retry did not create a duplicate order");
    assert.equal(idempotencyKeys[0], idempotencyKeys[1]);
    assert.equal(sessionStore.load()?.pendingOrderKeys[ITEM_ID], retryKey, "a pending payment keeps its encrypted idempotency key for recovery");
    assert.equal(sessionStore.load()?.pendingOrderIds[ITEM_ID], ORDER_ID);

    const history = await client.orders();
    assert.equal(history[0]?.orderId, ORDER_ID, "the authenticated account can recover its recent orders");
    const restoredPayment = await client.paymentPresentation(ORDER_ID);
    if (!("paymentQrDataUrl" in restoredPayment)) throw new Error("pending order did not restore its cached payment QR");
    assert.equal(restoredPayment.paymentQrDataUrl, "data:image/png;base64,UE5H", "pending orders restore their cached server QR");
    presentationExpired = true;
    const renewedPayment = await client.paymentPresentation(ORDER_ID);
    if (!("paymentQrDataUrl" in renewedPayment)) throw new Error("same-device pending order did not renew its expired QR");
    assert.equal(renewedPayment.paymentQrDataUrl, "data:image/png;base64,UE5H", "a same-device pending retry refreshes an expired cached QR with the original idempotency key");
    assert.equal(orderCreateCount, 1, "refreshing the cached QR does not create a duplicate order");
    presentationExpired = false;
    currentOrderStatus = "paid";
    terminalReplayNext = true;
    const terminalReplay = await client.createOrder(ITEM_ID);
    assert.equal(terminalReplay.recoveredExisting, true, "terminal idempotency replay recovers the owner order instead of a stale QR");
    assert.equal(terminalReplay.order.status, "paid");
    assert.equal(terminalReplay.paymentQrDataUrl, undefined);
    assert.equal(sessionStore.load()?.pendingOrderKeys[ITEM_ID], undefined);
    assert.equal(sessionStore.load()?.pendingOrderIds[ITEM_ID], undefined);

    currentOrderStatus = "pending-payment";
    const newPending = await client.createOrder(ITEM_ID);
    assert.equal(newPending.paymentQrDataUrl, "data:image/png;base64,UE5H");
    terminalDuringPresentationNext = true;
    const racedPresentation = await client.paymentPresentation(ORDER_ID);
    assert.ok("updatedOrder" in racedPresentation, "a payment-presentation race returns the latest owner order summary");
    assert.equal(racedPresentation.updatedOrder.status, "paid");
    const beforeConfirmed = presentationRequestCount;
    const alreadyPaid = await client.paymentPresentation(ORDER_ID);
    assert.ok("updatedOrder" in alreadyPaid);
    assert.equal(alreadyPaid.updatedOrder.status, "paid");
    assert.equal(presentationRequestCount, beforeConfirmed, "restoring a paid order does not request another QR");

    currentOrderStatus = "pending-payment";
    buyerConfirmed = false;
    confirmDuringPresentationNext = true;
    const claimedPresentation = await client.paymentPresentation(ORDER_ID);
    assert.ok("updatedOrder" in claimedPresentation);
    assert.equal(claimedPresentation.updatedOrder.buyerConfirmed, true);
    assert.equal(claimedPresentation.updatedOrder.status, "pending-payment");
    orderExpired = true;
    const stillReconciling = await client.paymentPresentation(ORDER_ID);
    assert.ok("updatedOrder" in stillReconciling);
    assert.equal(stillReconciling.updatedOrder.status, "pending-payment", "an elapsed desktop expiry does not close a claimed order");
    assert.equal(presentationRequestCount, beforeConfirmed + 1, "the claimed order does not make repeat QR requests");
    buyerConfirmed = undefined;
    orderExpired = false;
    currentOrderStatus = "paid";

    currentOrderStatus = "refund-review";
    const review = await client.order(ORDER_ID);
    assert.equal(review.status, "refund-review");
    await expectCode(client.verifiedDownload(ORDER_ID), "refund-review");
    assert.equal(downloadGrantCount, 0, "refund-review cannot request a download grant");

    currentOrderStatus = "paid";
    entitlementActive = false;
    await expectCode(client.verifiedDownload(ORDER_ID), "entitlement-not-active");
    assert.equal(downloadGrantCount, 0, "inactive entitlement cannot request a download grant");

    entitlementActive = true;
    const downloaded = await client.verifiedDownload(ORDER_ID);
    assert.equal(downloaded.payload.itemId, ITEM_ID);
    assert.equal(downloaded.bundleBytes.equals(bundle), true);
    assert.equal("licenseCode" in downloaded, false, "the online grant is consumed as a verified payload without an offline redemption code");
    assert.equal(downloadRequestCount, 1);
    const installation = await installPetStoreBundle({
      payload: downloaded.payload,
      bundleBytes: downloaded.bundleBytes,
      stylesRoot: join(workspace, "pet-styles"),
      styleId: "style-test-order-install",
    });
    assert.equal(installation.ok, true, "verified download enters the existing bundle installer");

    wrongScopedLicense = true;
    const beforeScopedReject = downloadRequestCount;
    await expectCode(client.verifiedDownload(ORDER_ID), "license-invalid");
    assert.equal(downloadRequestCount, beforeScopedReject, "a key scoped to another SKU is rejected before content download");
    wrongScopedLicense = false;

    useBadDownloadBytes = true;
    await expectCode(client.verifiedDownload(ORDER_ID), "download-invalid");

    paymentNotConfigured = true;
    await expectCode(client.createOrder(ITEM_ID), "payment-not-configured");
    paymentNotConfigured = false;

    currentOrderStatus = "pending-payment";
    const beforeParallel = orderCreateCount;
    await Promise.all([client.createOrder(ITEM_ID), client.createOrder(ITEM_ID)]);
    assert.equal(orderCreateCount, beforeParallel + 1, "concurrent clicks share one in-flight create-order request");

    rejectAuthorizedRequests = true;
    await expectCode(client.catalog(), "authentication-required");
    assert.equal(client.snapshot().authenticated, false, "a server 401 clears the encrypted local session");
    rejectAuthorizedRequests = false;
    await client.login(ACCOUNT_NAME, PASSWORD);
    const logout = await client.logout();
    assert.equal(logout.remotelyRevoked, true);
    assert.equal(client.snapshot().authenticated, false);
    assert.equal(sessionStore.load(), null);

    assert.equal(sessionStore.save({ ...account, expiresAt: new Date(Date.now() - 1_000).toISOString() }), true);
    assert.equal(client.snapshot().status, "session-expired");
    assert.equal(sessionStore.load(), null, "an expired encrypted session is removed locally");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(workspace, { recursive: true, force: true });
  }

  const unavailableStorage = new TestSafeStorage();
  unavailableStorage.enabled = false;
  const unavailableStore = new PetStoreSessionStore(join(tmpdir(), "pet-store-session-unavailable.json"), unavailableStorage, "https://store.example.test");
  assert.equal(unavailableStore.save(account), false, "sessions are never written unencrypted");
  console.log("Pet store client integration self-test passed");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
