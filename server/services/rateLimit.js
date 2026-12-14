// Small in-memory rate limiter (no extra dependency).
//
// Fixed windows per key. TrustTrace runs as a single instance (the database
// adapter requires it), so in-memory counters are consistent. Client IPs come
// from req.ip, which is only trustworthy when Express's `trust proxy` setting
// matches the hosting (see server/services/config.js).
//
// RATE_LIMIT_MULTIPLIER scales every limit (e.g. 1000 for the API test suite,
// which signs in many times from one address). Values below 1 are ignored.

const buckets = new Map();
let sweepTimer = null;

function multiplier() {
  const m = Number(process.env.RATE_LIMIT_MULTIPLIER || 1);
  return Number.isFinite(m) && m >= 1 ? m : 1;
}

function sweep() {
  const now = Date.now();
  for (const [key, entry] of buckets) if (entry.resetAt <= now) buckets.delete(key);
}

function hit(key, limit, windowMs) {
  if (!sweepTimer) {
    sweepTimer = setInterval(sweep, 60 * 1000);
    sweepTimer.unref?.();
  }
  const now = Date.now();
  let entry = buckets.get(key);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + windowMs };
    buckets.set(key, entry);
  }
  entry.count += 1;
  return { allowed: entry.count <= limit, retryAfterS: Math.ceil((entry.resetAt - now) / 1000) };
}

/**
 * rateLimit({ name, limit, windowMs, key })
 *   key(req) → extra string (e.g. an email or user id) added to the IP key.
 *   perUser: also count per signed-in user instead of only per IP.
 *   ipKey: false counts only per extra key (e.g. per email address), for
 *     limits that must not lock out many people behind one shared address.
 */
export function rateLimit({ name, limit, windowMs, key, perUser = false, ipKey = true }) {
  return (req, res, next) => {
    const max = Math.floor(limit * multiplier());
    const parts = [name, req.ip || 'unknown'];
    if (perUser && req.user?.id) parts[1] = `user:${req.user.id}`;
    const keys = ipKey ? [parts.join('|')] : [];
    const extra = key?.(req);
    if (extra) keys.push(`${name}|k:${String(extra).toLowerCase().slice(0, 200)}`);
    for (const k of keys) {
      const { allowed, retryAfterS } = hit(k, max, windowMs);
      if (!allowed) {
        res.set('Retry-After', String(retryAfterS));
        return res.status(429).json({
          error: `Too many attempts. Please wait ${retryAfterS > 90 ? `${Math.ceil(retryAfterS / 60)} minutes` : `${retryAfterS} seconds`} and try again.`,
          code: 'RATE_LIMITED',
          retryAfterSeconds: retryAfterS
        });
      }
    }
    next();
  };
}

const MIN = 60 * 1000;

// Shared limits for the sensitive endpoints.
export const limits = {
  login: rateLimit({ name: 'login', limit: 20, windowMs: 15 * MIN, key: (req) => req.body?.email }),
  register: rateLimit({ name: 'register', limit: 10, windowMs: 60 * MIN }),
  refresh: rateLimit({ name: 'refresh', limit: 120, windowMs: 15 * MIN }),
  oauth: rateLimit({ name: 'oauth', limit: 30, windowMs: 15 * MIN }),
  demo: rateLimit({ name: 'demo', limit: 30, windowMs: 15 * MIN }),
  password: rateLimit({ name: 'password', limit: 10, windowMs: 15 * MIN, perUser: true }),
  upload: rateLimit({ name: 'upload', limit: 30, windowMs: 60 * MIN, perUser: true }),
  issue: rateLimit({ name: 'issue', limit: 60, windowMs: 60 * MIN, perUser: true }),
  verify: rateLimit({ name: 'verify', limit: 60, windowMs: 1 * MIN }),
  // Live-update stream (re)connections. A healthy client reconnects rarely;
  // this stops reconnect storms from one address.
  sse: rateLimit({ name: 'sse', limit: 30, windowMs: 1 * MIN }),
  // Email-address changes: per signed-in user, and per target address.
  emailChange: rateLimit({ name: 'email-change', limit: 5, windowMs: 60 * MIN, perUser: true, key: (req) => req.body?.email }),
  search: rateLimit({ name: 'search', limit: 60, windowMs: 1 * MIN, perUser: true }),
  shareLink: rateLimit({ name: 'share-link', limit: 30, windowMs: 60 * MIN, perUser: true }),
  // Opening original certificate files (metadata + content count separately).
  original: rateLimit({ name: 'original', limit: 120, windowMs: 1 * MIN, perUser: true }),
  // Publishing / verifying approved public assets on IPFS (Platform Operator).
  ipfs: rateLimit({ name: 'ipfs', limit: 60, windowMs: 60 * MIN, perUser: true }),
  // Blockchain administration (Platform Operator): each call may send a transaction.
  chain: rateLimit({ name: 'chain', limit: 60, windowMs: 60 * MIN, perUser: true }),
  // Institution signing-key management (set-up, rotation, compromise): rare,
  // deliberate actions. Counted per signed-in account after the role check.
  keys: rateLimit({ name: 'keys', limit: 20, windowMs: 60 * MIN, perUser: true }),
  institutionRequest: rateLimit({ name: 'institution-request', limit: 5, windowMs: 60 * MIN }),
  walletRecover: rateLimit({ name: 'wallet-recover', limit: 10, windowMs: 15 * MIN }),
  // Placeholder-account claims: requests (each sends an email) and token checks.
  claimRequest: rateLimit({ name: 'claim-request', limit: 3, windowMs: 60 * MIN, key: (req) => req.body?.email }),
  claimVerify: rateLimit({ name: 'claim-verify', limit: 10, windowMs: 15 * MIN, key: (req) => req.body?.email }),
  // Opening an emailed email-change confirmation link (per address).
  emailChangeConfirm: rateLimit({ name: 'email-change-confirm', limit: 10, windowMs: 15 * MIN }),
  // Sign-up emails per address (every sign-up sends one; IP volume is capped by `register`).
  signupEmail: rateLimit({ name: 'signup-email', limit: 3, windowMs: 60 * MIN, key: (req) => String(req.body?.email || '').trim().toLowerCase(), ipKey: false }),
  // Opening an emailed sign-up confirmation link.
  signupConfirm: rateLimit({ name: 'signup-confirm', limit: 10, windowMs: 15 * MIN })
};

export function resetRateLimits() {
  buckets.clear();
}
