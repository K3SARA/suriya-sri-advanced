import * as crypto from 'crypto';

// ============================================================================
// Password / PIN hashing (scrypt, no extra dependencies)
// Stored format: scrypt$<saltHex>$<hashHex>. Anything else is a legacy
// plain-text value that is upgraded to a hash on the next successful login.
// ============================================================================
const SCRYPT_PREFIX = 'scrypt$';

export function hashSecret(plain: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(plain, salt, 32);
  return `${SCRYPT_PREFIX}${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function isHashed(stored: string | null | undefined): boolean {
  return typeof stored === 'string' && stored.startsWith(SCRYPT_PREFIX);
}

/** Returns whether `plain` matches `stored`, and whether the stored value is legacy plain text. */
export function verifySecret(plain: string, stored: string | null | undefined): { ok: boolean; legacy: boolean } {
  if (!stored || typeof plain !== 'string') return { ok: false, legacy: false };
  if (!isHashed(stored)) {
    const a = Buffer.from(plain);
    const b = Buffer.from(stored);
    return { ok: a.length === b.length && crypto.timingSafeEqual(a, b), legacy: true };
  }
  const [, saltHex, hashHex] = stored.split('$');
  if (!saltHex || !hashHex) return { ok: false, legacy: false };
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(plain, Buffer.from(saltHex, 'hex'), expected.length);
  return { ok: crypto.timingSafeEqual(actual, expected), legacy: false };
}

/** Short fingerprint of a stored credential: changing the password/PIN invalidates old tokens. */
export function credentialVersion(stored: string | null | undefined): string {
  return crypto.createHash('sha256').update(String(stored || '')).digest('hex').slice(0, 12);
}

// ============================================================================
// Signed session tokens (HMAC-SHA256), valid for 30 days so field reps can
// keep working offline and sync later without logging in again.
// ============================================================================
export const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface TokenPayload {
  kind: 'user' | 'lorry';
  sub: string; // user id or lorry id
  v: string; // credential version
  exp: number; // epoch ms
}

let signingSecret: Buffer | null = null;

export function setSigningSecret(secret: string) {
  signingSecret = Buffer.from(secret, 'utf8');
}

export function isAuthReady(): boolean {
  return signingSecret !== null;
}

export function generateSecret(): string {
  return crypto.randomBytes(48).toString('hex');
}

function sign(data: string): string {
  if (!signingSecret) throw new Error('Auth signing secret not initialised');
  return crypto.createHmac('sha256', signingSecret).update(data).digest('base64url');
}

export function issueToken(payload: Omit<TokenPayload, 'exp'>): string {
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Date.now() + TOKEN_TTL_MS })).toString('base64url');
  return `${body}.${sign(body)}`;
}

export function readToken(token: string | undefined | null): TokenPayload | null {
  if (!token || !signingSecret) return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sig = Buffer.from(token.slice(dot + 1));
  const expected = Buffer.from(sign(body));
  if (sig.length !== expected.length || !crypto.timingSafeEqual(sig, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as TokenPayload;
    if (!payload || typeof payload.exp !== 'number' || payload.exp < Date.now()) return null;
    if (payload.kind !== 'user' && payload.kind !== 'lorry') return null;
    return payload;
  } catch {
    return null;
  }
}

// ============================================================================
// Failed-attempt lockout (per account): 5 failures -> locked for 5 minutes.
// ============================================================================
const MAX_FAILURES = 5;
const LOCK_MS = 5 * 60 * 1000;
const failures = new Map<string, { count: number; lockedUntil: number }>();

/** Minutes remaining if locked, otherwise 0. */
export function lockedMinutes(key: string): number {
  const entry = failures.get(key);
  if (!entry || entry.lockedUntil <= Date.now()) return 0;
  return Math.ceil((entry.lockedUntil - Date.now()) / 60000);
}

export function recordFailure(key: string) {
  const entry = failures.get(key) || { count: 0, lockedUntil: 0 };
  if (entry.lockedUntil && entry.lockedUntil <= Date.now()) {
    entry.count = 0;
    entry.lockedUntil = 0;
  }
  entry.count += 1;
  if (entry.count >= MAX_FAILURES) entry.lockedUntil = Date.now() + LOCK_MS;
  failures.set(key, entry);
}

export function clearFailures(key: string) {
  failures.delete(key);
}

/** Known default passwords that must be changed before the account is used. */
export const DEFAULT_PASSWORDS = new Set(['admin123', 'supplier123']);
