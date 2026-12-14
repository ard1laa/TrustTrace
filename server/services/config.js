// Production safety checks, proxy trust and CORS.
//
// In production (NODE_ENV=production) the server refuses to start when a
// required secret is missing or still set to a publicly known development
// value, or when MONGODB_URI is not set. Development and test keep working
// without any of this, but print a warning when they fall back to defaults.
import { KNOWN_DEV_JWT_SECRETS } from './auth.js';
import { keyringConfigProblems, keyringConfigWarnings, keyring as institutionKeyring } from '../crypto/institutionKeys.js';
import { ipfsConfigProblems, ipfsProviderName } from './ipfs.js';
import { chainConfigProblems, chainProviderName } from './blockchain.js';
import { emailConfigProblems, emailTransport } from './mailer.js';
import { ocrCapabilities } from './ocrLayout.js';
import { originalStorageConfigProblems, storageDriver } from './originalStorage.js';

export const isProduction = () => process.env.NODE_ENV === 'production';

const MIN_SECRET_LENGTH = 32;

// Returns a list of problems; an empty list means the configuration is usable.
export function productionConfigProblems(env = process.env) {
  const problems = [];
  const jwt = (env.JWT_SECRET || '').trim();
  if (!jwt) problems.push('JWT_SECRET is not set.');
  else if (KNOWN_DEV_JWT_SECRETS.includes(jwt)) problems.push('JWT_SECRET is set to a publicly known development value.');
  else if (jwt.length < MIN_SECRET_LENGTH) problems.push(`JWT_SECRET must be at least ${MIN_SECRET_LENGTH} characters.`);

  // Institution signing keys (Stage 5). The old shared registrar key can only
  // verify legacy credentials now, so it needs no secret. Issuing needs the
  // encrypted institution keyring; production may start without it only in
  // explicit verification-only mode (ISSUING_DISABLED=true).
  const keyring = keyringConfigProblems(env);
  if (keyring.length && env.ISSUING_DISABLED !== 'true') {
    problems.push(...keyring.map((p) => `${p} (Set ISSUING_DISABLED=true to start in verification-only mode.)`));
  }

  if (!(env.MONGODB_URI || '').trim()) problems.push('MONGODB_URI is not set. Production does not use the local JSON file.');
  // Email: unset is allowed (email-dependent flows are then refused), but a
  // set transport must be Resend with a complete configuration. The
  // development outbox is never accepted in production.
  // (Always judged by production rules here, whatever NODE_ENV says.)
  problems.push(...emailConfigProblems({ ...env, NODE_ENV: 'production' }));
  // Original certificate storage: unset is allowed (originals are then not
  // kept), but a configured store must be complete and encrypted with a real key.
  problems.push(...originalStorageConfigProblems({ ...env, NODE_ENV: 'production' }));
  // IPFS (Stage 6): off unless configured; a configured provider must be complete.
  problems.push(...ipfsConfigProblems({ ...env, NODE_ENV: 'production' }));
  // Blockchain (Stage 7): a local development network only — off in production.
  problems.push(...chainConfigProblems({ ...env, NODE_ENV: 'production' }));
  return problems;
}

export function assertProductionConfig() {
  if (!isProduction()) return;
  const problems = productionConfigProblems();
  if (problems.length) {
    const message = `TrustTrace will not start in production:\n  - ${problems.join('\n  - ')}`;
    console.error(`[config] ${message}`);
    const err = new Error(message);
    err.code = 'UNSAFE_PRODUCTION_CONFIG';
    throw err;
  }
}

// Certificate OCR: the macOS Vision helper only exists on a Mac. Without a
// usable provider every upload is "unable to verify automatically" (sent to a
// registrar, never marked valid) — safe, but worth knowing at start-up.
export function warnAboutOcr() {
  const ocr = ocrCapabilities();
  if (ocr.setting === 'none') console.warn('[config] OCR_PROVIDER=none: certificate text is not read; every upload goes to a registrar.');
  else if (!ocr.any) console.warn('[config] No certificate OCR available (set GOOGLE_VISION_API_KEY on non-Mac servers): every upload will be "unable to verify automatically" and go to a registrar.');
}

// Blockchain status layer (Stage 7).
export function warnAboutBlockchain(env = process.env) {
  if (chainProviderName(env) === 'off') return;
  const problems = chainConfigProblems(env);
  if (problems.length) console.warn(`[config] The blockchain layer is disabled: ${problems.join(' ')}`);
  else console.warn('[config] BLOCKCHAIN_PROVIDER=besu: anchoring credentials on the LOCAL development network (development keys; not production-secure).');
}

// IPFS publishing (Stage 6). Never prints credential values.
export function warnAboutIpfs(env = process.env) {
  const provider = ipfsProviderName(env);
  if (provider === 'off') return;
  const problems = ipfsConfigProblems(env);
  if (problems.length) console.warn(`[config] IPFS is disabled: ${problems.join(' ')}`);
  else if (provider === 'pinata' && env.IPFS_ALLOW_PUBLIC_UPLOADS !== 'true') console.warn('[config] IPFS_PROVIDER=pinata: retrieval and pin checks only — public uploads are not approved (IPFS_ALLOW_PUBLIC_UPLOADS).');
}

// Original certificate files (Stage 4).
export function warnAboutOriginalStorage(env = process.env) {
  const driver = storageDriver(env);
  const problems = originalStorageConfigProblems(env);
  if (problems.length) console.warn(`[config] Original certificate storage is disabled: ${problems.join(' ')}`);
  else if (driver === 'off') console.warn('[config] ORIGINALS_STORAGE is off: uploaded certificate files are checked but not kept (students and registrars cannot reopen them).');
  else if (!String(env.ORIGINALS_ENCRYPTION_KEY || '').trim() && driver !== 'memory') console.warn('[config] ORIGINALS_ENCRYPTION_KEY is not set: original certificates are encrypted with a development key stored beside them (development only).');
}

export function warnAboutEmailConfig() {
  // Say plainly whether sign-up emails really leave this computer.
  const t = emailTransport();
  if (t === 'gmail') console.log('[email] Real delivery: sign-up and account emails are sent through Gmail SMTP.');
  if (t === 'resend') console.log('[email] Real delivery: account emails are sent through Resend.');
  if (t === 'outbox') console.log('[email] OFFLINE: emails are saved to the local outbox folder and are NOT sent.');
  if (t) return;
  const problems = emailConfigProblems();
  if (problems.length) console.warn(`[config] Email is disabled: ${problems.join(' ')}`);
  else if (isProduction()) console.warn('[config] EMAIL_TRANSPORT is not set: email verification (placeholder-account claims) is unavailable.');
}

export function warnAboutDevelopmentDefaults() {
  if (isProduction()) return;
  if (!(process.env.JWT_SECRET || '').trim()) console.warn('[config] JWT_SECRET is not set: using a random per-process secret (sign-ins end when the server restarts; never run production like this).');
  const keyring = keyringConfigProblems();
  if (keyring.length) console.warn(`[config] ${keyring.join(' ')} Run "npm run keyring -- init-dev" for a development key outside the project (docs/STAGE9B.md).`);
  for (const w of keyringConfigWarnings()) console.warn(`[config] ${w}`);
}

// Start-up report of the institution keyring (every mode). States and error
// codes only — never key material or file contents.
export function warnAboutKeyring() {
  const status = institutionKeyring().status();
  if (status.issuingDisabled) console.warn('[keyring] Verification-only mode (ISSUING_DISABLED=true): no credential is signed and no signing key is created.');
  if (['corrupt', 'kek-incorrect', 'undecryptable'].includes(status.state)) {
    console.error(`[keyring] The keyring is ${status.state} (${status.errorCode}): signing and key changes are refused until it is fixed. Existing credentials still verify. See docs/STAGE9B.md.`);
  }
}

// Render (and most PaaS hosts) sit behind one reverse proxy. TRUST_PROXY can
// override: a hop count, "true", "false", or an Express trust-proxy value.
export function trustProxySetting(env = process.env) {
  const raw = (env.TRUST_PROXY || '').trim();
  if (!raw) return isProduction() ? 1 : 'loopback';
  if (/^\d+$/.test(raw)) return Number(raw);
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return raw;
}

// ---------------------------------------------------------------------------
// CORS. The website is served from the same origin as the API, so production
// allows no other origins unless CORS_ALLOWED_ORIGINS lists them. Development
// without a list keeps the old permissive behaviour (the Vite proxy and LAN
// device testing rely on it).
// ---------------------------------------------------------------------------
export function allowedOrigins(env = process.env) {
  return (env.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((o) => o.trim().replace(/\/$/, '').toLowerCase())
    .filter(Boolean);
}

function sameOrigin(req, origin) {
  try {
    return new URL(origin).host.toLowerCase() === String(req.get('host') || '').toLowerCase();
  } catch {
    return false;
  }
}

export function corsMiddleware() {
  return (req, res, next) => {
    const origin = req.get('origin');
    if (!origin) return next(); // same-origin navigation, native apps, server-to-server
    const list = allowedOrigins();
    const permissiveDev = !isProduction() && list.length === 0;
    const allowed = permissiveDev || sameOrigin(req, origin) || list.includes(origin.replace(/\/$/, '').toLowerCase());
    if (!allowed) {
      return res.status(403).json({ error: 'This origin is not allowed to use the TrustTrace API.', code: 'ORIGIN_NOT_ALLOWED' });
    }
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    if (req.method === 'OPTIONS') {
      res.set('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
      res.set('Access-Control-Allow-Headers', req.get('access-control-request-headers') || 'Content-Type, Authorization');
      res.set('Access-Control-Max-Age', '600');
      return res.status(204).end();
    }
    next();
  };
}
