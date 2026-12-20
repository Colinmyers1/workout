import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * AES-256-GCM wire format shared with `services/garmin/crypto.py`:
 * - Key: 32 bytes from `GARMIN_TOKEN_ENCRYPTION_KEY` (44-char base64 OR 64-char hex)
 * - IV: 12 random bytes (base64-encoded in `iv`)
 * - Plaintext: compact UTF-8 JSON (`JSON.stringify(value)`)
 * - Ciphertext: raw AES-256-GCM ciphertext bytes without tag (base64-encoded in `ciphertext`)
 * - Auth tag: 16-byte GCM authentication tag (base64-encoded in `authTag`)
 *
 * Canonical cross-language test vector:
 * - key_b64: "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=" (ASCII "0123456789abcdef0123456789abcdef")
 * - iv_b64:  "AAECAwQFBgcICQoL" (bytes 0x00..0x0b)
 * - plaintext JSON: {"hello":"pathfit","n":1}
 */
export interface EncryptedPayload {
  ciphertext: string;
  iv: string;
  authTag: string;
}

const ALGORITHM = "aes-256-gcm";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

export function parseEncryptionKey(keyOverride?: string): Buffer {
  const raw = (keyOverride ?? process.env.GARMIN_TOKEN_ENCRYPTION_KEY ?? "").trim();
  if (!raw) {
    throw new Error("GARMIN_TOKEN_ENCRYPTION_KEY is not configured");
  }

  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    key = Buffer.from(raw, "hex");
  } else {
    key = Buffer.from(raw, "base64");
  }

  if (key.length !== KEY_BYTES) {
    throw new Error(
      `GARMIN_TOKEN_ENCRYPTION_KEY must decode to ${KEY_BYTES} bytes (got ${key.length})`
    );
  }
  return key;
}

export function encryptJson(
  value: unknown,
  keyOverride?: string,
  ivOverride?: Buffer | string
): EncryptedPayload {
  const key = parseEncryptionKey(keyOverride);
  const iv =
    ivOverride === undefined
      ? randomBytes(IV_BYTES)
      : typeof ivOverride === "string"
        ? Buffer.from(ivOverride, "base64")
        : ivOverride;

  if (iv.length !== IV_BYTES) {
    throw new Error(`AES-256-GCM IV must be ${IV_BYTES} bytes (got ${iv.length})`);
  }

  const cipher = createCipheriv(ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_BYTES,
  });
  const plaintext = Buffer.from(JSON.stringify(value), "utf8");
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    ciphertext: encrypted.toString("base64"),
    iv: iv.toString("base64"),
    authTag: authTag.toString("base64"),
  };
}

export function decryptJson<T>(
  payload: EncryptedPayload,
  keyOverride?: string
): T {
  const key = parseEncryptionKey(keyOverride);
  const iv = Buffer.from(payload.iv, "base64");
  const authTag = Buffer.from(payload.authTag, "base64");
  const ciphertext = Buffer.from(payload.ciphertext, "base64");

  if (iv.length !== IV_BYTES) {
    throw new Error(`AES-256-GCM IV must be ${IV_BYTES} bytes (got ${iv.length})`);
  }
  if (authTag.length !== AUTH_TAG_BYTES) {
    throw new Error(
      `AES-256-GCM authTag must be ${AUTH_TAG_BYTES} bytes (got ${authTag.length})`
    );
  }

  const decipher = createDecipheriv(ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_BYTES,
  });
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);
  return JSON.parse(decrypted.toString("utf8")) as T;
}
