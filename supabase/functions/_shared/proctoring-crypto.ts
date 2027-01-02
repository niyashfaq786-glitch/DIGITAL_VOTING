const MAGIC = new TextEncoder().encode("DVENC1");
const HKDF_INFO = new TextEncoder().encode("digital-vote-proctoring-aes-256-gcm-v1");

function getMasterSecret(): string {
  const key = Deno.env.get("PROCTORING_RECORDING_KEY")?.trim() || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")?.trim() || "";
  if (!key) {
    throw new Error("KMS_UNAVAILABLE: Missing server encryption key material.");
  }
  return key;
}

async function deriveAes256GcmKey(salt: Uint8Array, usage: ("encrypt" | "decrypt")[]): Promise<CryptoKey> {
  const raw = new TextEncoder().encode(getMasterSecret());
  const baseKey = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info: HKDF_INFO },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    usage,
  );
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function encryptEnvelope(plainBytes: Uint8Array): Promise<Uint8Array> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAes256GcmKey(salt, ["encrypt"]);
  const cipherBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plainBytes);
  const cipher = new Uint8Array(cipherBuf);

  const out = new Uint8Array(MAGIC.length + salt.length + iv.length + cipher.length);
  out.set(MAGIC, 0);
  out.set(salt, MAGIC.length);
  out.set(iv, MAGIC.length + salt.length);
  out.set(cipher, MAGIC.length + salt.length + iv.length);
  return out;
}

export async function decryptEnvelope(envelope: Uint8Array): Promise<Uint8Array> {
  const minLen = MAGIC.length + 16 + 12 + 16;
  if (envelope.length < minLen) {
    throw new Error("Encrypted envelope is truncated or invalid.");
  }
  for (let i = 0; i < MAGIC.length; i++) {
    if (envelope[i] !== MAGIC[i]) {
      throw new Error("Invalid encrypted envelope header.");
    }
  }
  const saltStart = MAGIC.length;
  const ivStart = saltStart + 16;
  const cipherStart = ivStart + 12;

  const salt = envelope.slice(saltStart, ivStart);
  const iv = envelope.slice(ivStart, cipherStart);
  const cipher = envelope.slice(cipherStart);

  const key = await deriveAes256GcmKey(salt, ["decrypt"]);
  const plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, cipher);
  return new Uint8Array(plainBuf);
}
