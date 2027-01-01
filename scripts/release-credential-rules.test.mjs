import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { inspectCredentialFile } from "./release-credential-rules.mjs";

const generatedToken = () => randomBytes(24).toString("base64url");
const scan = (file, content) => inspectCredentialFile(file, Buffer.from(content));

test("finds provider, bot and configuration credentials without returning values", () => {
  const openAiKey = "sk-proj-" + generatedToken();
  const botToken = "123456789:" + generatedToken() + "a";
  const configKey = generatedToken();
  assert.deepEqual(scan(".env", [
    "OPENAI_API_KEY=" + openAiKey,
    "TELEGRAM_BOT_TOKEN=" + botToken,
    "FEISHU_APP_SECRET=" + configKey,
  ].join("\n")), [
    { kind: "provider-or-bot-token", line: 1 },
    { kind: "provider-or-bot-token", line: 2 },
    { kind: "credential-literal", line: 1 },
    { kind: "credential-literal", line: 2 },
    { kind: "credential-literal", line: 3 },
  ]);
});

test("handles escaped JSON and UTF-16 configuration", () => {
  const settings = JSON.stringify({ botToken: generatedToken() });
  assert.deepEqual(scan("bundle.js", JSON.stringify(settings)), [
    { kind: "credential-literal", line: 1 },
  ]);
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(settings, "utf16le")]);
  assert.deepEqual(inspectCredentialFile("settings.json", utf16), [
    { kind: "credential-literal", line: 1 },
  ]);
});

test("blocks a short hardcoded authorization header", () => {
  const header = JSON.stringify({ Authorization: "Bearer " + generatedToken().slice(0, 13) });
  assert.deepEqual(scan("request.js", header), [{ kind: "literal-authorization", line: 1 }]);
  assert.deepEqual(scan("request.js", '({ Authorization: `Bearer ${authToken}` })'), []);
});

test("distinguishes private PEM and DER from public verification keys", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ type: "pkcs8", format: "pem" });
  const der = privateKey.export({ type: "pkcs8", format: "der" });
  assert.deepEqual(scan("signing.pem", pem), [{ kind: "private-key", line: 1 }]);
  assert.deepEqual(inspectCredentialFile("payload.dat", der), [{ kind: "binary-private-key", line: 0 }]);
  assert.ok(scan("signing.json", JSON.stringify({ privateKeyBase64: der.toString("base64") }))
    .some(({ kind }) => kind === "encoded-private-key"));
  assert.deepEqual(scan("verification.pem", publicKey.export({ type: "spki", format: "pem" })), []);
  assert.deepEqual(scan("backup.pfx", Buffer.alloc(0)), [{ kind: "credential-container", line: 0 }]);
});

test("keeps evaluated fields out of findings and scans alongside exempt fixtures", () => {
  assert.deepEqual(scan("app.js", 'const x = {\n  appSecret: credentials.appSecret\n};'), []);
  const file = "src/main/tests/BalanceQuotaTest.ts";
  const fixture = readFileSync(new URL("../" + file, import.meta.url), "utf8");
  assert.deepEqual(scan(file, fixture), []);
  const additional = '\nexport const data = { apiKey: "' + generatedToken() + '" };\n';
  assert.deepEqual(scan(file, fixture + additional).map(({ kind }) => kind), ["credential-literal"]);
});
