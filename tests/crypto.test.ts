import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  decryptJson,
  encryptJson,
  parseEncryptionKey,
} from "../lib/crypto";

const VECTOR_KEY_B64 = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=";
const VECTOR_KEY_HEX = Buffer.from(VECTOR_KEY_B64, "base64").toString("hex");
const VECTOR_IV_B64 = "AAECAwQFBgcICQoL";
const VECTOR_PLAINTEXT = { hello: "pathfit", n: 1 };
const VECTOR_CIPHERTEXT_B64 = "VsfTGbV0vY6S/gHfBae3bZIqL6VSnk66XQ==";
const VECTOR_AUTH_TAG_B64 = "Lz4uMWj8xCBF2yS2aTKMgA==";

describe("AES-256-GCM crypto", () => {
  it("matches the canonical cross-language test vector byte-for-byte", () => {
    const encrypted = encryptJson(
      VECTOR_PLAINTEXT,
      VECTOR_KEY_B64,
      VECTOR_IV_B64
    );

    expect(encrypted).toEqual({
      ciphertext: VECTOR_CIPHERTEXT_B64,
      iv: VECTOR_IV_B64,
      authTag: VECTOR_AUTH_TAG_B64,
    });

    const decrypted = decryptJson<typeof VECTOR_PLAINTEXT>(
      encrypted,
      VECTOR_KEY_B64
    );
    expect(decrypted).toEqual(VECTOR_PLAINTEXT);
  });

  it("supports both base64 (44-char) and hex (64-char) 32-byte keys", () => {
    const keyFromB64 = parseEncryptionKey(VECTOR_KEY_B64);
    const keyFromHex = parseEncryptionKey(VECTOR_KEY_HEX);
    expect(keyFromB64.equals(keyFromHex)).toBe(true);
    expect(keyFromHex.length).toBe(32);

    const encrypted = encryptJson(
      VECTOR_PLAINTEXT,
      VECTOR_KEY_HEX,
      VECTOR_IV_B64
    );
    expect(encrypted.ciphertext).toBe(VECTOR_CIPHERTEXT_B64);
    expect(encrypted.authTag).toBe(VECTOR_AUTH_TAG_B64);

    const decrypted = decryptJson<typeof VECTOR_PLAINTEXT>(
      encrypted,
      VECTOR_KEY_B64
    );
    expect(decrypted).toEqual(VECTOR_PLAINTEXT);
  });

  it("round-trips arbitrary token objects with random IVs", () => {
    const key = randomBytes(32).toString("base64");
    const tokenDump = {
      oauth1: { token: "tok_123", secret: "sec_456" },
      oauth2: { access_token: "acc_789", expires_at: 1800000000 },
      nested: ["a", "b"],
    };

    const first = encryptJson(tokenDump, key);
    const second = encryptJson(tokenDump, key);
    expect(first.iv).not.toBe(second.iv);
    expect(first.ciphertext).not.toBe(second.ciphertext);

    expect(decryptJson<typeof tokenDump>(first, key)).toEqual(tokenDump);
    expect(decryptJson<typeof tokenDump>(second, key)).toEqual(tokenDump);
  });

  it("rejects wrong key, tampered ciphertext, and tampered auth tag", () => {
    const wrongKey = randomBytes(32).toString("base64");
    const valid = {
      ciphertext: VECTOR_CIPHERTEXT_B64,
      iv: VECTOR_IV_B64,
      authTag: VECTOR_AUTH_TAG_B64,
    };

    expect(() => decryptJson(valid, wrongKey)).toThrow();

    const tamperedCipher = Buffer.from(VECTOR_CIPHERTEXT_B64, "base64");
    tamperedCipher[0] ^= 0xff;
    expect(() =>
      decryptJson(
        { ...valid, ciphertext: tamperedCipher.toString("base64") },
        VECTOR_KEY_B64
      )
    ).toThrow();

    const tamperedTag = Buffer.from(VECTOR_AUTH_TAG_B64, "base64");
    tamperedTag[tamperedTag.length - 1] ^= 0x01;
    expect(() =>
      decryptJson(
        { ...valid, authTag: tamperedTag.toString("base64") },
        VECTOR_KEY_B64
      )
    ).toThrow();
  });

  it("rejects invalid key, IV, and authTag lengths", () => {
    expect(() => parseEncryptionKey(Buffer.from("too-short").toString("base64"))).toThrow();
    expect(() =>
      encryptJson(VECTOR_PLAINTEXT, VECTOR_KEY_B64, Buffer.alloc(8))
    ).toThrow();
    expect(() =>
      decryptJson(
        {
          ciphertext: VECTOR_CIPHERTEXT_B64,
          iv: Buffer.alloc(8).toString("base64"),
          authTag: VECTOR_AUTH_TAG_B64,
        },
        VECTOR_KEY_B64
      )
    ).toThrow();
    expect(() =>
      decryptJson(
        {
          ciphertext: VECTOR_CIPHERTEXT_B64,
          iv: VECTOR_IV_B64,
          authTag: Buffer.alloc(12).toString("base64"),
        },
        VECTOR_KEY_B64
      )
    ).toThrow();
  });
});
