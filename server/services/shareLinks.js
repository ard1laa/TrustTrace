// Short share links for QR codes.
//
// A QR used to carry the full signed portfolio (~1 KB), which made it dense and
// hard to scan from a distance. It now carries only a short URL:
//   https://<host>/v/<code>        e.g. https://trusttrace.app/v/7kq2m9xd
// The scanner sends the code to /api/verify, receives the signed credentials,
// and checks each ECDSA signature locally against the issuer's DID key.
//
// Codes are derived from the record id, so every server instance (and every
// restart) produces the same code with no migration or extra storage.
import crypto from 'crypto';

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz'; // Crockford base32, no i/l/o/u
const CODE_LENGTH = 8; // 40 bits

export function shareCodeFor(id) {
  const digest = crypto.createHash('sha256').update(`trusttrace-share:${id}`).digest();
  let bits = 0n;
  for (let i = 0; i < 5; i++) bits = (bits << 8n) | BigInt(digest[i]);
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    code = ALPHABET[Number(bits & 31n)] + code;
    bits >>= 5n;
  }
  return code;
}

// Accepts a bare code, "/v/<code>" URL, or "trusttrace:v:<code>"; tolerant of
// case and of the characters people confuse when typing (o→0, i/l→1).
export function parseShareCode(raw) {
  const text = String(raw || '').trim();
  const match = text.match(/(?:\/v\/|^trusttrace:v:)([0-9a-z-]{8,12})(?:[/?#]|$)/i) || text.match(/^([0-9a-z]{4}-?[0-9a-z]{4})$/i);
  if (!match) return null;
  const code = match[1]
    .toLowerCase()
    .replace(/-/g, '')
    .replace(/o/g, '0')
    .replace(/[il]/g, '1');
  return code.length === CODE_LENGTH && [...code].every((c) => ALPHABET.includes(c)) ? code : null;
}

// Finds the student or credential a code points to.
export function resolveShareCode(state, code) {
  if (!code) return null;
  const user = state.users.find((u) => (u.shareCode || shareCodeFor(u.id)) === code);
  if (user) return { kind: 'portfolio', user };
  const credential = state.credentials.find((c) => (c.shareCode || shareCodeFor(c.id)) === code);
  return credential ? { kind: 'credential', credential } : null;
}

// ---------------------------------------------------------------------------
// Expiring share links (Stage 1A).
//
// New QR codes carry a random code that is stored on the server with an
// expiry (30 days) and can be withdrawn. The URL shape is unchanged
// (/v/<code>), so existing scanners keep working. Codes derived from record ids
// (above) are "legacy" links: they are no longer accepted (the API answers
// 410 LEGACY_LINK_UNSUPPORTED) and new random codes never collide with them.
// ---------------------------------------------------------------------------
export const SHARE_LINK_TTL_DAYS = Math.max(1, Number(process.env.SHARE_LINK_TTL_DAYS || 30));
const DAY_MS = 24 * 60 * 60 * 1000;
// A link is reused while it still has at least this long to run, so opening the
// QR screen repeatedly doesn't create a new link every time.
const REUSE_MIN_REMAINING_MS = 14 * DAY_MS;
const PRUNE_AFTER_MS = 90 * DAY_MS;

function randomCode() {
  const bytes = crypto.randomBytes(CODE_LENGTH);
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) code += ALPHABET[bytes[i] % ALPHABET.length];
  return code;
}

function isLegacyCode(state, code) {
  return state.users.some((u) => (u.shareCode || shareCodeFor(u.id)) === code) || state.credentials.some((c) => (c.shareCode || shareCodeFor(c.id)) === code);
}

export function findShareLink(state, code) {
  return code ? (state.shareLinks || []).find((l) => l.code === code) || null : null;
}

export function createShareLink(state, { ownerId, kind, targetId, now = Date.now() }) {
  state.shareLinks ||= [];
  // Drop links that expired or were withdrawn long ago.
  state.shareLinks = state.shareLinks.filter((l) => now - Date.parse(l.revokedAt || l.expiresAt) < PRUNE_AFTER_MS);
  const reusable = state.shareLinks.find(
    (l) => l.ownerId === ownerId && l.kind === kind && l.targetId === targetId && !l.revokedAt && Date.parse(l.expiresAt) - now > REUSE_MIN_REMAINING_MS
  );
  if (reusable) return reusable;
  let code;
  do code = randomCode();
  while (findShareLink(state, code) || isLegacyCode(state, code));
  const link = {
    code,
    ownerId,
    kind,
    targetId,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + SHARE_LINK_TTL_DAYS * DAY_MS).toISOString(),
    revokedAt: null
  };
  state.shareLinks.push(link);
  return link;
}
