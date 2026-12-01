import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";

export type ApiKeyHash = {
  label: string;
  hash: Buffer;
};

const LABEL = /^[\w.-]{1,64}$/;
const HASH = /^[a-f0-9]{64}$/;
const DUMMY_HASH = Buffer.alloc(32, 7);

export type ApiKeyLoad = {
  keys: ApiKeyHash[];
  configured: boolean;
  error: boolean;
};

/** SHA-256 of the key's UTF-8 bytes. Both sides of the compare use this digest. */
export function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Constant-time equality for two equal-length digests. */
export function hashesEqual(left: Buffer, right: Buffer): boolean {
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * COMMISSION_API_KEY_HASHES is a comma-separated list of SHA-256 hex digests.
 * Each entry may be `label:hash` or a bare hash. Labels are letters, numbers,
 * `.`, `_`, or `-`. The plaintext key is never stored here.
 */
export function parseApiKeyHashes(raw: string | undefined | null): ApiKeyHash[] {
  const text = raw?.trim() ?? "";
  if (!text) return [];
  const parts = text
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return [];
  const seenLabels = new Set<string>();
  const seenHashes = new Set<string>();
  return parts.map((part, index) => {
    const colon = part.indexOf(":");
    const label = colon === -1 ? `key-${index + 1}` : part.slice(0, colon).trim();
    const hex = (colon === -1 ? part : part.slice(colon + 1)).trim().toLowerCase();
    if (!LABEL.test(label)) {
      throw new Error(
        "COMMISSION_API_KEY_HASHES labels must be 1–64 characters: letters, numbers, dot, underscore, or hyphen.",
      );
    }
    if (!HASH.test(hex)) {
      throw new Error(
        "COMMISSION_API_KEY_HASHES entries must be SHA-256 hex digests, optionally prefixed with label:.",
      );
    }
    if (seenLabels.has(label) || seenHashes.has(hex)) {
      throw new Error("COMMISSION_API_KEY_HASHES labels and hashes must be unique.");
    }
    seenLabels.add(label);
    seenHashes.add(hex);
    return { label, hash: Buffer.from(hex, "hex") };
  });
}

export function loadApiKeyHashes(): ApiKeyLoad {
  const raw = process.env.COMMISSION_API_KEY_HASHES;
  if (!raw?.trim()) return { keys: [], configured: false, error: false };
  try {
    const keys = parseApiKeyHashes(raw);
    if (keys.length === 0) return { keys: [], configured: false, error: false };
    return { keys, configured: true, error: false };
  } catch {
    return { keys: [], configured: false, error: true };
  }
}

/**
 * Bearer token, or `x-api-key` when the bearer token is absent.
 * Differing values in both places are rejected. The key is not read from the query string.
 */
export function presentedApiKey(headers: { get(name: string): string | null }): string | null {
  const authorization = headers.get("authorization");
  let bearer: string | null = null;
  if (authorization) {
    const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization.trim());
    if (match) bearer = match[1];
  }
  const header = headers.get("x-api-key")?.trim() || null;
  if (bearer && header && bearer !== header) return null;
  const key = bearer || header;
  if (!key || key.length > 256 || /\s/.test(key)) return null;
  return key;
}

/**
 * Label of the matching key, or null.
 * Every configured digest is compared, and a missing key still runs one compare,
 * so a hit is not faster than a miss.
 */
export function identifyApiKey(presented: string | null, keys: readonly ApiKeyHash[]): string | null {
  const digest = sha256(presented || "\0");
  if (keys.length === 0) {
    hashesEqual(digest, DUMMY_HASH);
    return null;
  }
  let match: string | null = null;
  for (const key of keys) {
    if (hashesEqual(digest, key.hash) && match == null && presented) match = key.label;
  }
  return match;
}
