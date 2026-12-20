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
 * - ciphertext_b64: "VsfTGbV0vY6S/gHfBae3bZIqL6VSnk66XQ=="
 * - authTag_b64:    "Lz4uMWj8xCBF2yS2aTKMgA=="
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
const MAX_CIPHERTEXT_BYTES = 65_536;
const STRICT_BASE64_RE =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function decodeStrictBase64(value: string, label: string): Buffer {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${label} must be a non-empty base64 string`);
  }
  if (!STRICT_BASE64_RE.test(value)) {
    throw new Error(`${label} contains invalid base64 characters or padding`);
  }
  const decoded = Buffer.from(value, "base64");
  if (decoded.toString("base64") !== value) {
    throw new Error(`${label} is not canonical RFC 4648 base64`);
  }
  return decoded;
}

export function parseEncryptionKey(keyOverride?: string): Buffer {
  const raw = keyOverride ?? process.env.GARMIN_TOKEN_ENCRYPTION_KEY ?? "";
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error("GARMIN_TOKEN_ENCRYPTION_KEY is not configured");
  }

  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    key = Buffer.from(raw, "hex");
  } else {
    key = decodeStrictBase64(raw, "GARMIN_TOKEN_ENCRYPTION_KEY");
  }

  if (key.length !== KEY_BYTES) {
    throw new Error(
      `GARMIN_TOKEN_ENCRYPTION_KEY must decode to ${KEY_BYTES} bytes (got ${key.length})`
    );
  }
  if (key.every((byte) => byte === 0)) {
    throw new Error("GARMIN_TOKEN_ENCRYPTION_KEY must not be all zeros");
  }
  return key;
}

export function encryptJson(
  value: unknown,
  keyOverride?: string,
  ivOverride?: Buffer | string
): EncryptedPayload {
  if (value === undefined) {
    throw new Error("Cannot encrypt undefined value");
  }
  const serialized = JSON.stringify(value);
  if (serialized === undefined) {
    throw new Error("Value is not JSON-serializable");
  }

  const key = parseEncryptionKey(keyOverride);
  const iv =
    ivOverride === undefined
      ? randomBytes(IV_BYTES)
      : typeof ivOverride === "string"
        ? decodeStrictBase64(ivOverride, "AES-256-GCM IV")
        : ivOverride;

  if (iv.length !== IV_BYTES) {
    throw new Error(`AES-256-GCM IV must be ${IV_BYTES} bytes (got ${iv.length})`);
  }

  const cipher = createCipheriv(ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_BYTES,
  });
  const plaintext = Buffer.from(serialized, "utf8");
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
  const iv = decodeStrictBase64(payload.iv, "AES-256-GCM IV");
  const authTag = decodeStrictBase64(payload.authTag, "AES-256-GCM authTag");
  const ciphertext = decodeStrictBase64(
    payload.ciphertext,
    "AES-256-GCM ciphertext"
  );

  if (iv.length !== IV_BYTES) {
    throw new Error(`AES-256-GCM IV must be ${IV_BYTES} bytes (got ${iv.length})`);
  }
  if (authTag.length !== AUTH_TAG_BYTES) {
    throw new Error(
      `AES-256-GCM authTag must be ${AUTH_TAG_BYTES} bytes (got ${authTag.length})`
    );
  }
  if (ciphertext.length > MAX_CIPHERTEXT_BYTES) {
    throw new Error(
      `AES-256-GCM ciphertext exceeds ${MAX_CIPHERTEXT_BYTES} bytes`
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
