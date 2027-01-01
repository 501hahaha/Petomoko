import { createHash, createPrivateKey } from "node:crypto";

const providerTokens = [
  /\bsk-(?:(?:proj|svcacct|admin|ant-api\d+)-)?[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{28,}|github_pat_[A-Za-z0-9_]{40,}|AIza[A-Za-z0-9_-]{35}|(?:AKIA|ASIA)[A-Z0-9]{16})\b/g,
  /\b(?:xox[baprs]-[A-Za-z0-9-]{20,}|(?:pplx|hf|dapi|gsk|rk_live|sk_live)[_-][A-Za-z0-9_-]{24,})\b/g,
  /\b\d{7,13}:[A-Za-z0-9_-]{33,48}\b/g,
  /\b(?:mfa\.[A-Za-z0-9_-]{75,}|[A-Za-z0-9_-]{23,28}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,})\b/g,
];

const credentialField = "(?:api[_-]?(?:key|token)|app[_-]?(?:secret|key)|bot[_-]?token|access[_-]?token|refresh[_-]?token|client[_-]?secret|auth[_-]?token|service[_-]?(?:bearer[_-]?token|hmac[_-]?secret)|signing[_-]?(?:key|secret)|private[_-]?key)";
const quotedCredential = new RegExp(
  "(?<![\\w.])(?:[A-Z][A-Z0-9_]*_)?" + credentialField + "[\"']?\\s*[:=]\\s*([\"'])([A-Za-z0-9_+./:=@-]{12,})\\1",
  "gi",
);
const unquotedCredential = new RegExp(
  "^[ \\t]*(?:export[ \\t]+)?[\"']?(?:[A-Z][A-Z0-9_]*_)?" + credentialField + "[\"']?[ \\t]*[:=][ \\t]*([A-Za-z0-9_+./:=@-]{12,})(?=[ \\t]*(?:#.*)?\\r?$)",
  "gim",
);
const privateKeyHeader = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g;
const publicKeyHeader = /-----BEGIN (?:[A-Z0-9]+ )?(?:PUBLIC KEY|CERTIFICATE)-----/;
const encodedKeyField = /\b(?:private[_-]?key|signing[_-]?key)(?:[_-]?(?:base64|b64))?["']?\s*[:=]\s*["']([A-Za-z0-9+/_=-]{40,})["']/gi;
const literalAuthorization = /\bauthorization["']?\s*[:=,]\s*["'\x60]?(?:bearer|bot)[ \t]+([A-Za-z0-9._~+/=-]{8,})(?=["'\x60\s,]|$)/gi;

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function isPrivateDer(bytes) {
  // The outer ASN.1 SEQUENCE is common to PKCS#8, PKCS#1 and SEC1.
  if (bytes[0] !== 0x30 || bytes.length > 1024 * 1024) return false;
  for (const type of ["pkcs8", "pkcs1", "sec1"]) {
    try {
      createPrivateKey({ key: bytes, format: "der", type });
      return true;
    } catch {
      // Try the next private-key container format.
    }
  }
  return false;
}

function isCredentialLiteral(value) {
  // These whole-value examples describe substitution, without exempting arbitrary
  // values containing words such as "test" or "sample".
  return !/^(?:your[-_](?:api[-_]?)?(?:key|token|secret)(?:[-_]here)?|replace[-_](?:me|with[-_]your[-_](?:key|token|secret))|change[-_]?me|[xX*_-]{12,})$/i.test(value)
    && !/^(?:process\.env\.|(?:\.\.?\/|\/)(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.(?:pem|key|p12|json)$)/.test(value);
}

// Each exemption is restricted to an independently reviewed literal in one
// repository-relative fixture file. Path matching alone never exempts a file.
const fixtureValues = new Map([
  ["src/main/projectIntelligence/tests/ProjectHubSafetyTest.ts", new Set([
    "8307bf0bb5bde6d43e40a3c05fa029cfa8e99ae639824deec3f26a0f4b67ac87",
  ])],
  ["src/main/zerotoken/tests/ZeroTokenApiTest.ts", new Set([
    "0683265c0d09a96ba9abec78f19fa7242f80c27bc58945f934a19e7af7628fb7",
  ])],
  ["src/main/tests/BalanceQuotaTest.ts", new Set([
    "46f5e651c1e373d31f0f764a91cadc7040543b3a16489aadbff856571d76a48d",
    "96d8c659e9688788b2d1de8e95ed22f05d7bdc2381d5d384f34b7a5344dda0b4",
    "cb31b02b933b9125c4fe437eb187b548474d4e0a069b5a58013d9b43225596ec",
    "d2e6ac1e0f809e83dd15d5927c8ce55ebd9c2edf4c675c67fbe3e9efd9281e1a",
    "982de655b82e05c8e5477c28827c32c2250c99fa92c038e186fb505b545fd4f0",
    "adeb7ea2c231d5effa5e02b0d17c635135a48d9da0041c70568c3747bc7d97fc",
  ])],
]);

export function inspectCredentialFile(file, bytes) {
  const canonical = file.replaceAll("\\", "/");
  const sourceCode = /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(canonical);
  const allowed = fixtureValues.get(canonical);
  const findings = new Map();
  const output = (kind, content, offset, value) => {
    if (value && allowed?.has(digest(value))) return;
    const line = content ? content.slice(0, offset).split("\n").length : 0;
    findings.set(kind + ":" + line, { kind, line });
  };
  if (/\.(?:p12|pfx|jks|keystore|kdbx)$/i.test(canonical)) {
    output("credential-container", "", 0);
  }
  if (isPrivateDer(bytes)) output("binary-private-key", "", 0);

  let content = bytes.toString("utf8");
  if (bytes[0] === 0xff && bytes[1] === 0xfe) content = bytes.subarray(2).toString("utf16le");
  if (bytes[0] === 0xfe && bytes[1] === 0xff) content = Buffer.from(bytes.subarray(2, bytes.length - bytes.length % 2)).swap16().toString("utf16le");
  const variants = [content];
  if (content.includes('\\"')) {
    variants.push(content.replaceAll('\\"', '"'));
  }
  for (const text of variants) {
    for (const match of text.matchAll(privateKeyHeader)) output("private-key", text, match.index);
    for (const rule of providerTokens) {
      for (const match of text.matchAll(rule)) output("provider-or-bot-token", text, match.index, match[0]);
    }
    for (const match of text.matchAll(literalAuthorization)) {
      if (isCredentialLiteral(match[1])) {
        output("literal-authorization", text, match.index, match[1]);
      }
    }
    for (const [rule, group] of [[quotedCredential, 2], [unquotedCredential, 1]]) {
      for (const match of text.matchAll(rule)) {
        const value = match[group];
        // Unquoted JS properties usually refer to a variable or field. Shell
        // and env assignments also appear as text inside test template strings.
        const unquotedCodeProperty = sourceCode && rule === unquotedCredential
          && !match[0].slice(0, -value.length).includes("=");
        const oauthGrantType = /^GRANT_TYPE_REFRESH_TOKEN\s*=\s*["']refresh_token["']$/i.test(match[0].trim());
        if (!unquotedCodeProperty && !oauthGrantType && isCredentialLiteral(value)) {
          output("credential-literal", text, match.index, value);
        }
      }
    }
    for (const match of text.matchAll(encodedKeyField)) {
      const key = Buffer.from(match[1], "base64");
      if (isPrivateDer(key) || privateKeyHeader.test(key.toString("utf8"))) {
        output("encoded-private-key", text, match.index);
      }
      privateKeyHeader.lastIndex = 0;
    }
  }
  if (/\.(?:pem|key|der)$/i.test(canonical) && !publicKeyHeader.test(content) && !findings.size) {
    output("unverified-key-file", "", 0);
  }
  return [...findings.values()];
}
