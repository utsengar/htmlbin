// Minimal Web Crypto helpers — Workers ships Web Crypto by default.

const ALPHABET_BASE62 =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const ALPHABET_HUMAN = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no I, O, 0, 1

export function randomBase62(length: number): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += ALPHABET_BASE62[bytes[i]! % ALPHABET_BASE62.length];
  }
  return out;
}

// Short, human-readable, easy to type (no ambiguous chars).
// Format: AAAA-BBBB (8 chars, ~32 bits of entropy — fine for 10-min TTL codes).
export function randomHumanCode(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < 8; i++) {
    out += ALPHABET_HUMAN[bytes[i]! % ALPHABET_HUMAN.length];
    if (i === 3) out += "-";
  }
  return out;
}

// Per-user prefix lets humans recognize htmlbin tokens at a glance.
// Short prefix (`hb_`) keeps the token from feeling visually heavy.
export function newApiToken(): string {
  return `hb_${randomBase62(40)}`;
}

export function newPollToken(): string {
  return randomBase62(48);
}

export function newUserId(): string {
  return `u_${randomBase62(16)}`;
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(input)
  );
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// Hash an API token for storage. Pepper from env binds it to this deployment.
export async function hashToken(token: string, pepper: string): Promise<string> {
  return sha256Hex(`${pepper}::${token}`);
}

// Password hashing for prototype password protection.
// PBKDF2 + SHA-256, 100k iterations — Workers-native, no extra deps.
export async function hashPassword(
  password: string,
  saltHex?: string
): Promise<{ hash: string; salt: string }> {
  const saltBytes = saltHex
    ? hexToBytes(saltHex)
    : crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    { name: "PBKDF2" },
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: saltBytes, iterations: 100_000 },
    keyMaterial,
    256
  );
  return {
    hash: bytesToHex(new Uint8Array(bits)),
    salt: bytesToHex(saltBytes),
  };
}

export async function verifyPassword(
  password: string,
  saltHex: string,
  expectedHashHex: string
): Promise<boolean> {
  const { hash } = await hashPassword(password, saltHex);
  return constantTimeEqual(hash, expectedHashHex);
}

// Sign a tiny opaque cookie value for unlocked drops.
// Cookie body: `${slug}.${expEpoch}.${hmacHex}`
export async function signUnlockToken(
  slug: string,
  expEpoch: number,
  pepper: string
): Promise<string> {
  const mac = await hmacHex(`${slug}|${expEpoch}`, pepper);
  return `${slug}.${expEpoch}.${mac}`;
}

export async function verifyUnlockToken(
  token: string,
  slug: string,
  pepper: string
): Promise<boolean> {
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const [s, expStr, mac] = parts;
  if (s !== slug) return false;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const expected = await hmacHex(`${slug}|${exp}`, pepper);
  return constantTimeEqual(mac!, expected);
}

// Signs the GitHub identity shown on the approve screen, so the form that
// comes back can't be pointed at a different account or a different code.
// The leading tag keeps these signatures distinct from unlock tokens.
export type Approval = {
  code: string;
  githubUserId: number;
  githubLogin: string;
  expiresAt: number;
};

export async function signApproval(a: Approval, pepper: string): Promise<string> {
  return hmacHex(approvalMessage(a), pepper);
}

export async function verifyApproval(
  a: Approval,
  signature: string,
  pepper: string
): Promise<boolean> {
  return constantTimeEqual(signature, await hmacHex(approvalMessage(a), pepper));
}

function approvalMessage(a: Approval): string {
  return JSON.stringify([
    "github-approval",
    a.code,
    a.githubUserId,
    a.githubLogin,
    a.expiresAt,
  ]);
}

async function hmacHex(message: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(message)
  );
  return bytesToHex(new Uint8Array(sig));
}

function bytesToHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

// ----- Stored API keys ----------------------------------------------------
//
// AES-GCM under a key derived from TOKEN_PEPPER, so there is no extra Worker
// secret to manage. Rotating the pepper makes stored keys unreadable.
// `context` is authenticated, not secret: it ties a ciphertext to its owner,
// name and host, so a row can't be moved to another one.

async function secretsKey(pepper: string): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const base = await crypto.subtle.importKey("raw", enc.encode(pepper), "HKDF", false, [
    "deriveKey",
  ]);
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(0),
      info: enc.encode("htmlbin:stored-api-keys:v1"),
    },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export async function encryptSecret(
  value: string,
  context: string,
  pepper: string
): Promise<{ iv: string; ciphertext: string }> {
  const enc = new TextEncoder();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const out = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: enc.encode(context) },
    await secretsKey(pepper),
    enc.encode(value)
  );
  return { iv: bytesToHex(iv), ciphertext: bytesToHex(new Uint8Array(out)) };
}

export async function decryptSecret(
  row: { iv: string; ciphertext: string },
  context: string,
  pepper: string
): Promise<string> {
  const out = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: hexToBytes(row.iv),
      additionalData: new TextEncoder().encode(context),
    },
    await secretsKey(pepper),
    hexToBytes(row.ciphertext)
  );
  return new TextDecoder().decode(out);
}
