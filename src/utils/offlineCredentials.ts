// Offline login must still check the password. After a successful online login we keep a salted,
// slow hash of the password on this device, and an offline login is only accepted when the typed
// password matches it. The password itself is never stored.

export interface OfflineKey {
  salt: string;
  hash: string;
  iterations: number;
}

const ITERATIONS = 150_000;

const toHex = (buf: ArrayBuffer | Uint8Array) =>
  Array.from(buf instanceof Uint8Array ? buf : new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');

const fromHex = (hex: string): Uint8Array<ArrayBuffer> => new Uint8Array((hex.match(/.{2}/g) || []).map(h => parseInt(h, 16)));

async function derive(password: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('Secure storage is not available on this device.');
  const material = await subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, material, 256);
  return toHex(bits);
}

export async function makeOfflineKey(password: string): Promise<OfflineKey | null> {
  try {
    const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
    return { salt: toHex(salt), hash: await derive(password, salt, ITERATIONS), iterations: ITERATIONS };
  } catch {
    return null; // no Web Crypto: this device simply cannot log in offline
  }
}

export async function verifyOfflineKey(password: string, key: OfflineKey | undefined | null): Promise<boolean> {
  if (!key?.salt || !key?.hash) return false;
  try {
    const hash = await derive(password, fromHex(key.salt), key.iterations || ITERATIONS);
    if (hash.length !== key.hash.length) return false;
    let diff = 0;
    for (let i = 0; i < hash.length; i++) diff |= hash.charCodeAt(i) ^ key.hash.charCodeAt(i);
    return diff === 0;
  } catch {
    return false;
  }
}
