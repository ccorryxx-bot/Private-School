import { base64UrlDecode, base64UrlEncode, hmacSha256, utf8, utf8Decode } from "./encoding";

const VERSION = "v1";

async function aesKey(keyMaterial: string): Promise<CryptoKey> {
  const raw = await hmacSha256(utf8(keyMaterial), utf8("private-school/bot-token-enc/v1"));
  return crypto.subtle.importKey("raw", raw as BufferSource, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** AES-GCM with a random IV. `aad` binds the ciphertext to its row so it cannot be moved to another. */
export async function encryptSecret(
  keyMaterial: string,
  aad: string,
  plaintext: string,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv as BufferSource, additionalData: utf8(aad) as BufferSource },
    await aesKey(keyMaterial),
    utf8(plaintext) as BufferSource,
  );
  return `${VERSION}.${base64UrlEncode(iv)}.${base64UrlEncode(new Uint8Array(ct))}`;
}

export async function decryptSecret(
  keyMaterial: string,
  aad: string,
  blob: string,
): Promise<string | null> {
  const parts = blob.split(".");
  if (parts.length !== 3 || parts[0] !== VERSION) return null;
  const iv = base64UrlDecode(parts[1] ?? "");
  const ct = base64UrlDecode(parts[2] ?? "");
  if (!iv || !ct || iv.length !== 12) return null;
  try {
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource, additionalData: utf8(aad) as BufferSource },
      await aesKey(keyMaterial),
      ct as BufferSource,
    );
    return utf8Decode(new Uint8Array(pt));
  } catch {
    return null;
  }
}
