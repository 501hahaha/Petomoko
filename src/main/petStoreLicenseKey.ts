/**
 * Pinned Ed25519 public keys for offline pet-store license codes, keyed by key id.
 *
 * An empty table fails every code closed, the same shape as an unconfigured update source. The
 * entries below are the owner's issuance keys; the matching private key is held outside the
 * repository and is never named in source.
 *
 * Generate a separate pair for this path. NEVER reuse `UPDATE_MANIFEST_PUBLIC_KEY_PEM` here:
 * that key signs release integrity, so handing it to license issuance would let anyone who can
 * sign a manifest mint permanent entitlements offline, and one leak would force rotating the
 * update feed and every entitlement at once.
 *
 * Key rotation: `k1` is signed into every code, so adding `k2` here keeps all existing `k1` codes
 * verifiable while new ones are minted under `k2`. Removing an entry invalidates every code
 * issued under it — only remove one once its codes have been reissued or written off.
 */
export const PET_STORE_LICENSE_PUBLIC_KEYS: Readonly<Record<string, string>> = {
  k1: `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAs63212US1/i9sfVFclXqS1S41LN5Ba0QODrBPIY6pvY=
-----END PUBLIC KEY-----`,
  "guga-v1-20261012": `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA7zoFu37PFFx4yypgzk1AVpLt9zPuHNi1m8rNOsa7XK4=
-----END PUBLIC KEY-----`,
};
