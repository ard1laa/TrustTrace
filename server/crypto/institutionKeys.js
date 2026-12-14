// Institutional signing keys (Stage 5; hardened in Stage 9B).
//
// Every registered institution signs with its own ECDSA P-256 key:
//   issuer DID  did:trusttrace:institution:<institution code>
//   key id      did:trusttrace:institution:<institution code>#key-<version>
//
// Private keys live only in the encrypted keyring file (never in MongoDB, the
// repository, API responses or browsers). Each private key is encrypted with
// AES-256-GCM under the keyring encryption key (KEK: KEYRING_ENCRYPTION_KEY_FILE,
// or KEYRING_ENCRYPTION_KEY), with the key id as authenticated data, so an
// entry can't be moved to another key id. The public halves are also copied to
// the institution record in the database, so verification never depends on
// the private keyring.
//
// Key states: active (signs new credentials; one per institution),
// retired (verification only, after a rotation), compromised (not trusted).
// Nothing here falls back to the old shared registrar key: if an institution
// key is missing or cannot be decrypted, signing stops with an error.
//
// Stage 9B:
//   - Keys are never created as a side effect of signing. An institution's
//     first key is created only by an explicit setup action (initializeKey).
//   - The KEK is checked against every existing entry before the keyring is
//     used to sign or changed (a wrong KEK fails closed; nothing is created).
//   - Changes take a lock file and re-read the latest file first, and every
//     read notices when another process replaced the file.
//   - ISSUING_DISABLED=true blocks signing and key creation (verification only).
//
// Stage 9C: a keyring may record the identity of the database it belongs to
// (databaseId, see keyringBinding.js). Key set-up stamps it on a new keyring;
// a keyring bound to another database is never used or re-bound.
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { INSTITUTION_DID_PREFIX } from '../../shared/credentialV2.js';

const FORMAT = 'trusttrace-keyring/v1';
const STATUSES = new Set(['active', 'retired', 'compromised']);
export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export class SigningKeyError extends Error {
  constructor(message, code = 'SIGNING_KEY_UNAVAILABLE', status = 503) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const isProduction = (env) => env.NODE_ENV === 'production';
const sha256 = (data) => crypto.createHash('sha256').update(data).digest();
const flagOn = (v) => String(v || '').trim().toLowerCase() === 'true';

function defaultDataDir(env) {
  return env.TRUSTTRACE_DATA_DIR ? path.resolve(env.TRUSTTRACE_DATA_DIR) : path.join(PROJECT_ROOT, 'server', 'data');
}

export function keyringPath(env = process.env) {
  return path.resolve(env.KEYRING_PATH || path.join(defaultDataDir(env), 'keyring', 'institution-keys.json'));
}

/** True when ISSUING_DISABLED=true (verification-only mode). */
export const issuingDisabledIn = (env = process.env) => flagOn(env.ISSUING_DISABLED);

/** A 32-byte key from base64 or hex text, or null. */
export function parseKek(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  if (/^[0-9a-f]{64}$/i.test(raw)) return Buffer.from(raw, 'hex');
  const buf = Buffer.from(raw, 'base64');
  return buf.length === 32 && /^[A-Za-z0-9+/_-]+=*$/.test(raw) ? buf : null;
}

const kekIdOf = (kek) => `kek-${sha256(Buffer.concat([Buffer.from('trusttrace-keyring-kek:'), kek])).toString('hex').slice(0, 12)}`;

// Resolves symlinks where the path (or its nearest existing parent) exists, so
// "inside the project" checks can't be dodged with a link.
function realish(p) {
  let current = path.resolve(p);
  const rest = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...rest);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(p);
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
}

/** True when `child` is `parent` or inside it (after resolving symlinks). */
export function isInside(child, parent) {
  const rel = path.relative(realish(parent), realish(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Folders a secret key file (the KEK) must never be in: the project folder (it
 * is copied into project backups and could be committed), the keyring's folder
 * and the data folder that holds the database file and the keyring. A folder
 * that is the filesystem root or the home folder itself is never listed (that
 * would forbid everything).
 */
export function forbiddenSecretFolders(env = process.env) {
  const keyringDir = path.dirname(keyringPath(env));
  const tooBroad = new Set([path.parse(keyringDir).root, os.homedir()].map(realish));
  return [
    { dir: PROJECT_ROOT, label: 'the TrustTrace project folder' },
    { dir: keyringDir, label: 'the keyring folder' },
    { dir: defaultDataDir(env), label: 'the data folder' }
  ].filter(({ dir }) => !tooBroad.has(realish(dir)));
}

/** Why a KEK file at `file` is unsafe (empty = acceptable). Never reads the key itself. */
export function kekFileProblems(file, env = process.env) {
  const problems = [];
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return ['KEYRING_ENCRYPTION_KEY_FILE cannot be read.'];
  }
  if (!stat.isFile()) return ['KEYRING_ENCRYPTION_KEY_FILE must be a regular file.'];
  for (const { dir, label } of forbiddenSecretFolders(env)) {
    if (isInside(file, dir)) {
      problems.push(`KEYRING_ENCRYPTION_KEY_FILE must not be inside ${label}. Keep it in a private folder outside the project (for example ~/.trusttrace/).`);
      break;
    }
  }
  // POSIX permissions (macOS, Linux). Windows has no mode bits to check.
  if (process.platform !== 'win32') {
    const mode = stat.mode & 0o777;
    const others = mode & 0o007;
    const group = mode & 0o070;
    if (others || (group && !flagOn(env.KEYRING_KEY_FILE_ALLOW_GROUP_READ))) {
      problems.push(`KEYRING_ENCRYPTION_KEY_FILE can be read by other users (permissions ${mode.toString(8)}). Restrict it with: chmod 600 <the key file>.`);
    } else if (group & 0o020) {
      problems.push('KEYRING_ENCRYPTION_KEY_FILE must not be writable by its group.');
    }
  }
  return problems;
}

function readKekSetting(env) {
  if (String(env.KEYRING_ENCRYPTION_KEY || '').trim()) return { text: env.KEYRING_ENCRYPTION_KEY, source: 'env' };
  const file = String(env.KEYRING_ENCRYPTION_KEY_FILE || '').trim();
  if (file) {
    const resolved = path.resolve(file);
    try {
      return { text: fs.readFileSync(resolved, 'utf8'), source: 'file', file: resolved };
    } catch {
      return { text: '', source: 'file', file: resolved, unreadable: true };
    }
  }
  return { text: '', source: 'none' };
}

/** Problems with the keyring configuration (empty = usable). Messages never contain key material. */
export function keyringConfigProblems(env = process.env) {
  const problems = [];
  const setting = readKekSetting(env);
  if (setting.source === 'none') problems.push('KEYRING_ENCRYPTION_KEY_FILE (or KEYRING_ENCRYPTION_KEY) is not set: institution signing keys cannot be used, so issuing is disabled.');
  else if (setting.unreadable) problems.push('KEYRING_ENCRYPTION_KEY_FILE cannot be read.');
  else {
    if (setting.source === 'file') problems.push(...kekFileProblems(setting.file, env));
    if (!parseKek(setting.text)) problems.push('The keyring encryption key must be 32 random bytes, as base64 (44 characters) or hex (64 characters) — not a password.');
  }
  for (const item of String(env.KEYRING_PREVIOUS_KEYS || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    if (!parseKek(item)) {
      problems.push('KEYRING_PREVIOUS_KEYS must be a comma-separated list of 32-byte keys (base64 or hex).');
      break;
    }
  }
  return problems;
}

/** Advice that doesn't stop the keyring from working (development start-up warnings). */
export function keyringConfigWarnings(env = process.env) {
  const warnings = [];
  if (String(env.KEYRING_ENCRYPTION_KEY || '').trim() && !isProduction(env)) {
    warnings.push('The keyring encryption key is set directly in KEYRING_ENCRYPTION_KEY; for local use prefer KEYRING_ENCRYPTION_KEY_FILE (a mode-600 file outside the project), so the key is not in the environment.');
  }
  const kp = keyringPath(env);
  if (!isInside(kp, path.join(PROJECT_ROOT, 'server', 'data')) && isInside(kp, PROJECT_ROOT)) {
    warnings.push('KEYRING_PATH points inside the project but outside server/data, which Git does not ignore. Keep the keyring under server/data or outside the project.');
  }
  return warnings;
}

export const issuerDidFor = (institution) => `${INSTITUTION_DID_PREFIX}${String(institution.code || '').toLowerCase().replace(/[^a-z0-9-]/g, '')}`;

function publicHalf(publicKey) {
  const jwk = publicKey.export({ format: 'jwk' });
  const hex = `04${Buffer.from(jwk.x, 'base64url').toString('hex')}${Buffer.from(jwk.y, 'base64url').toString('hex')}`;
  return { publicKeyHex: hex, publicKeyJwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y } };
}

/** The public parts of a key entry (safe for the database and API). */
export function publicEntry(e) {
  return {
    keyId: e.keyId,
    issuerDid: e.issuerDid,
    institutionId: e.institutionId,
    version: e.version,
    status: e.status,
    publicKeyHex: e.publicKeyHex,
    publicKeyJwk: e.publicKeyJwk,
    createdAt: e.createdAt,
    retiredAt: e.retiredAt || null,
    compromisedAt: e.compromisedAt || null
  };
}

const KEY_ID_RE = /^did:trusttrace:institution:[a-z0-9-]+#key-[1-9][0-9]*$/;
/** Database identity format (Stage 9C): db- plus 32 hex characters. Not a secret. */
export const DATABASE_ID_RE = /^db-[0-9a-f]{32}$/;
/** Keyring identity format (Stage 11): kr- plus 32 hex characters. Not a secret. */
export const KEYRING_ID_RE = /^kr-[0-9a-f]{32}$/;
const newKeyringId = () => `kr-${crypto.randomBytes(16).toString('hex')}`;

/** Structural problems in a parsed keyring (no decryption). */
export function structureProblems(data) {
  if (data?.format !== FORMAT || !Array.isArray(data.keys)) return ['The file is not in the keyring format.'];
  const problems = [];
  if (data.databaseId !== undefined && !DATABASE_ID_RE.test(String(data.databaseId))) problems.push('malformed database identity');
  if (data.keyringId !== undefined && !KEYRING_ID_RE.test(String(data.keyringId))) problems.push('malformed keyring identity');
  const ids = new Set();
  const active = new Set();
  const versions = new Set();
  data.keys.forEach((e, i) => {
    const where = typeof e?.keyId === 'string' ? e.keyId : `entry ${i + 1}`;
    if (!e || typeof e !== 'object') return problems.push(`${where}: not an object`);
    if (!KEY_ID_RE.test(String(e.keyId || ''))) problems.push(`${where}: malformed key id`);
    else if (e.keyId !== `${e.issuerDid}#key-${e.version}`) problems.push(`${where}: key id does not match its issuer and version`);
    if (!e.institutionId || typeof e.institutionId !== 'string') problems.push(`${where}: no institution`);
    if (!Number.isInteger(e.version) || e.version < 1) problems.push(`${where}: bad version`);
    if (!STATUSES.has(e.status)) problems.push(`${where}: unknown status`);
    if (!/^04[0-9a-f]{128}$/.test(String(e.publicKeyHex || ''))) problems.push(`${where}: bad public key`);
    else {
      const jwk = e.publicKeyJwk || {};
      const x = Buffer.from(String(jwk.x || ''), 'base64url').toString('hex');
      const y = Buffer.from(String(jwk.y || ''), 'base64url').toString('hex');
      if (`04${x}${y}` !== e.publicKeyHex) problems.push(`${where}: public key forms disagree`);
    }
    const box = e.encryptedPrivateKey;
    if (!box || box.alg !== 'AES-256-GCM' || !box.kekId || !box.iv || !box.ct || !box.tag) problems.push(`${where}: no encrypted private key`);
    if (ids.has(e.keyId)) problems.push(`${where}: duplicate key id`);
    ids.add(e.keyId);
    const v = `${e.institutionId}#${e.version}`;
    if (versions.has(v)) problems.push(`${where}: duplicate version for its institution`);
    versions.add(v);
    if (e.status === 'active') {
      if (active.has(e.institutionId)) problems.push(`${where}: a second active key for the same institution`);
      active.add(e.institutionId);
    }
  });
  return problems;
}

// ---------------------------------------------------------------------------
// Cross-process lock: <keyring>.lock, created exclusively. A lock is stale
// when its process is gone (same host) or it is older than the stale limit
// (a change takes milliseconds). Waiting is bounded: after the timeout the
// operation fails with KEYRING_BUSY instead of blocking signing forever.
// ---------------------------------------------------------------------------
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function readLock(lockFile) {
  try {
    const stat = fs.statSync(lockFile);
    let info = null;
    try {
      info = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    } catch {
      // being written, or left half-written by a crash: judged by age
    }
    return { info, ageMs: Date.now() - stat.mtimeMs };
  } catch {
    return null;
  }
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function lockIsStale(lock, staleMs) {
  if (lock.ageMs > staleMs) return true;
  const { info } = lock;
  if (info && info.host === os.hostname() && Number.isInteger(info.pid) && info.pid !== process.pid) return !processAlive(info.pid);
  return false;
}

// Moves a stale lock aside. If what was moved turns out to be a fresh lock
// another process just took, it is put back (never deleted).
function breakStaleLock(lockFile, stale) {
  const aside = `${lockFile}.stale-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.renameSync(lockFile, aside);
  } catch {
    return;
  }
  let moved = null;
  try {
    moved = JSON.parse(fs.readFileSync(aside, 'utf8'));
  } catch {
    // unreadable: it was the stale one
  }
  if (moved?.token && stale.info?.token && moved.token !== stale.info.token) {
    try {
      fs.linkSync(aside, lockFile);
    } catch {
      // someone else holds the lock now; theirs stays
    }
  }
  try {
    fs.unlinkSync(aside);
  } catch {
    // already gone
  }
}

function acquireLock(lockFile, { timeoutMs, staleMs }) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
  const token = crypto.randomBytes(12).toString('hex');
  const body = JSON.stringify({ pid: process.pid, host: os.hostname(), token, at: new Date().toISOString() });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = fs.openSync(lockFile, 'wx', 0o600);
      try {
        fs.writeSync(fd, body);
      } finally {
        fs.closeSync(fd);
      }
      return token;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    const lock = readLock(lockFile);
    if (lock && lockIsStale(lock, staleMs)) {
      breakStaleLock(lockFile, lock);
      continue;
    }
    if (Date.now() > deadline) {
      throw new SigningKeyError('The keyring is busy: another TrustTrace process is changing it. Try again in a moment.', 'KEYRING_BUSY');
    }
    sleepSync(20);
  }
}

function releaseLock(lockFile, token) {
  try {
    const info = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    if (info.token === token) fs.unlinkSync(lockFile);
  } catch {
    // already released or broken as stale
  }
}

// Writes bytes to `target` atomically with mode 600: a new temporary file,
// flushed to disk, then renamed over the target.
function writeFileAtomic(target, bytes) {
  const tmp = `${target}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, target);
}

const fileStamp = (st) => (st ? `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}` : 'absent');

export function createKeyring(env = process.env) {
  const file = keyringPath(env);
  const lockFile = `${file}.lock`;
  const lockOptions = {
    timeoutMs: Number(env.KEYRING_LOCK_TIMEOUT_MS) > 0 ? Number(env.KEYRING_LOCK_TIMEOUT_MS) : 5000,
    staleMs: Number(env.KEYRING_LOCK_STALE_MS) > 0 ? Number(env.KEYRING_LOCK_STALE_MS) : 60000
  };
  const problems = keyringConfigProblems(env);
  const kekSetting = readKekSetting(env);
  const kek = problems.length ? null : parseKek(kekSetting.text);
  const issuingDisabled = issuingDisabledIn(env);
  const keks = new Map();
  if (kek) keks.set(kekIdOf(kek), kek);
  for (const item of String(env.KEYRING_PREVIOUS_KEYS || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const k = parseKek(item);
    if (k) keks.set(kekIdOf(k), k);
  }

  // The parsed file, re-read whenever the file on disk changed (another
  // process, a restore, the CLI) — a stale copy is never used or written back.
  let cache = null;
  let cacheStamp = null;
  const statFile = () => {
    try {
      return fs.statSync(file);
    } catch {
      return null;
    }
  };
  const readFromDisk = () => {
    const st = statFile();
    if (!st) return { data: { format: FORMAT, keys: [] }, stamp: 'absent', exists: false };
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      throw new SigningKeyError('The institution keyring file is unreadable (corrupt). Nothing was changed; restore it from a backup.', 'KEYRING_CORRUPT');
    }
    const structural = structureProblems(data);
    if (structural.length) {
      const code = data?.format === FORMAT && Array.isArray(data?.keys) ? 'KEYRING_INCONSISTENT' : 'KEYRING_CORRUPT';
      const err = new SigningKeyError(`The institution keyring file is ${code === 'KEYRING_CORRUPT' ? 'not in the expected format' : 'inconsistent'} (${structural.slice(0, 3).join('; ')}). Nothing was changed; restore it from a backup.`, code);
      err.details = structural;
      throw err;
    }
    return { data, stamp: fileStamp(st), exists: true };
  };
  const load = () => {
    const stamp = fileStamp(statFile());
    if (cache && stamp === cacheStamp) return cache;
    const fresh = readFromDisk();
    cache = fresh.data;
    cacheStamp = fresh.stamp;
    return cache;
  };

  // Every change: take the lock, re-read the latest file, apply, write
  // atomically (previous version kept as <file>.prev, mode 600), release.
  const mutate = (change) => {
    const token = acquireLock(lockFile, lockOptions);
    try {
      cache = null;
      const current = readFromDisk();
      const result = change(current.data);
      if (!result?.data) return result?.value;
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      if (current.exists) writeFileAtomic(`${file}.prev`, fs.readFileSync(file));
      writeFileAtomic(file, JSON.stringify(result.data, null, 2));
      try {
        const dirFd = fs.openSync(path.dirname(file), 'r');
        try {
          fs.fsyncSync(dirFd);
        } finally {
          fs.closeSync(dirFd);
        }
      } catch {
        // not supported on every platform
      }
      cache = result.data;
      cacheStamp = fileStamp(statFile());
      return result.value;
    } finally {
      releaseLock(lockFile, token);
    }
  };

  const requireKek = () => {
    if (!kek) throw new SigningKeyError('Institution signing keys are not available on this server (keyring encryption key not configured). Issuing is disabled; existing credentials can still be verified.');
    return kek;
  };
  const requireIssuing = () => {
    if (issuingDisabled) throw new SigningKeyError('Issuing is turned off on this server (verification-only mode, ISSUING_DISABLED=true). Existing credentials can still be verified.', 'ISSUING_DISABLED');
    requireKek();
  };

  const encrypt = (keyId, der) => {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', requireKek(), iv);
    cipher.setAAD(Buffer.from(`trusttrace-institution-key:${keyId}`));
    const ct = Buffer.concat([cipher.update(der), cipher.final()]);
    return { alg: 'AES-256-GCM', kekId: kekIdOf(kek), iv: iv.toString('base64'), ct: ct.toString('base64'), tag: cipher.getAuthTag().toString('base64') };
  };
  const decrypt = (entry) => {
    const box = entry.encryptedPrivateKey;
    const key = keks.get(box?.kekId);
    if (!key) throw new SigningKeyError(`The signing key ${entry.keyId} was encrypted with a keyring encryption key this server does not have (wrong or missing KEK).`, 'KEK_INCORRECT');
    let der = null;
    try {
      const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'));
      d.setAAD(Buffer.from(`trusttrace-institution-key:${entry.keyId}`));
      d.setAuthTag(Buffer.from(box.tag, 'base64'));
      der = Buffer.concat([d.update(Buffer.from(box.ct, 'base64')), d.final()]);
      return crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    } catch {
      throw new SigningKeyError(`The signing key ${entry.keyId} could not be decrypted (damaged entry).`, 'KEYRING_UNDECRYPTABLE');
    } finally {
      der?.fill(0);
    }
  };

  // Fix A: every entry must decrypt under a known KEK and match its recorded
  // public key before the keyring may sign or be changed. Results are kept per
  // file version, so this runs once per change, not once per signature.
  const verified = new WeakMap();
  const checkEntries = (data) => {
    if (verified.has(data)) return verified.get(data);
    const failures = [];
    for (const e of data.keys) {
      try {
        const priv = decrypt(e);
        const derived = publicHalf(crypto.createPublicKey(priv)).publicKeyHex;
        if (derived !== e.publicKeyHex) failures.push({ keyId: e.keyId, code: 'KEYRING_UNDECRYPTABLE' });
      } catch (err) {
        failures.push({ keyId: e.keyId, code: err.code || 'KEYRING_UNDECRYPTABLE' });
      }
    }
    const result = {
      ok: failures.length === 0,
      failures,
      code: failures.length === 0 ? null : failures.some((f) => f.code === 'KEK_INCORRECT') ? 'KEK_INCORRECT' : 'KEYRING_UNDECRYPTABLE'
    };
    verified.set(data, result);
    return result;
  };
  const assertHealthy = (data) => {
    const check = checkEntries(data);
    if (check.ok) return;
    const n = check.failures.length;
    if (check.code === 'KEK_INCORRECT') {
      throw new SigningKeyError(`The keyring encryption key does not match ${n} existing key entr${n === 1 ? 'y' : 'ies'} (wrong KEK, or the old one is missing from KEYRING_PREVIOUS_KEYS). Nothing was signed or changed.`, 'KEK_INCORRECT');
    }
    throw new SigningKeyError(`${n} keyring entr${n === 1 ? 'y' : 'ies'} could not be decrypted or don't match the recorded public key (damaged keyring). Nothing was signed or changed; restore the keyring from a backup.`, 'KEYRING_UNDECRYPTABLE');
  };

  // Never reuse a key id: continue after the highest version recorded in the
  // keyring OR on the institution record (the database keeps public keys even
  // if a keyring file was lost and replaced).
  const nextVersion = (keys, institution) =>
    Math.max(0, ...keys.filter((k) => k.institutionId === institution.id).map((k) => k.version), ...(institution.signingKeys || []).map((k) => Number(k.version) || 0)) + 1;

  const generate = (institution, version, keys) => {
    const issuerDid = institution.issuerDid || issuerDidFor(institution);
    const keyId = `${issuerDid}#key-${version}`;
    if (keys.some((k) => k.keyId === keyId) || (institution.signingKeys || []).some((k) => k.keyId === keyId)) {
      throw new SigningKeyError(`Refusing to reuse the key id ${keyId}.`, 'KEY_ID_REUSE');
    }
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const der = privateKey.export({ format: 'der', type: 'pkcs8' });
    try {
      return { keyId, issuerDid, institutionId: institution.id, version, status: 'active', createdAt: new Date().toISOString(), ...publicHalf(publicKey), encryptedPrivateKey: encrypt(keyId, der) };
    } finally {
      der.fill(0);
    }
  };

  const assertInstitution = (institution) => {
    if (!institution?.id || !institution.code) throw new SigningKeyError('The issuing institution is not registered.', 'NO_ISSUING_INSTITUTION', 409);
    if (institution.status && institution.status !== 'active') {
      throw new SigningKeyError(`${institution.name || 'This institution'} is not active in the registry, so it cannot issue credentials.`, 'INSTITUTION_INACTIVE', 409);
    }
  };

  // Stage 9C: refuses a change to a keyring that belongs to another database.
  // Checked again inside the lock, so a concurrent bind can't slip past.
  const assertSameDatabase = (data, databaseId) => {
    if (databaseId && data.databaseId && data.databaseId !== databaseId) {
      throw new SigningKeyError('This keyring belongs to a different database (its database identity does not match). Nothing was signed or changed; point KEYRING_PATH at this database\'s own keyring.', 'KEYRING_DATABASE_MISMATCH');
    }
  };
  // A new (empty) keyring is stamped with the database identity at its first
  // key set-up. An older keyring that already holds keys is left unbound
  // (binding it is an explicit step: npm run keyring -- bind).
  // Stage 11: a keyring also gets its own identity (keyringId) — when it is
  // first bound, or at its next change if it was bound before Stage 11 — so
  // the database can tell its own keyring from a second one.
  const stampIfNew = (data, databaseId) => {
    if (databaseId && !data.databaseId && data.keys.length === 0) return { databaseId, keyringId: data.keyringId || newKeyringId() };
    if (databaseId && data.databaseId === databaseId && !data.keyringId) return { keyringId: newKeyringId() };
    return {};
  };

  const api = {
    file,
    problems,
    /** { exists, databaseId, keyCount } without decrypting anything. Throws when the file is damaged. */
    header() {
      const data = load();
      return { exists: Boolean(statFile()), databaseId: data.databaseId || null, keyringId: data.keyringId || null, keyCount: data.keys.length };
    },
    /** True when a usable keyring encryption key is configured. */
    get available() {
      return Boolean(kek);
    },
    /** True in verification-only mode (ISSUING_DISABLED=true). */
    get issuingDisabled() {
      return issuingDisabled;
    },
    /** Public entries for verification. A damaged file yields [] here (the database keeps the public keys); use status() to report it. */
    publicEntries() {
      try {
        return load().keys.map(publicEntry);
      } catch {
        return [];
      }
    },
    /** One entry's public half, or null. Throws when the file is damaged. */
    findEntry(keyId) {
      const e = load().keys.find((k) => k.keyId === keyId);
      return e ? publicEntry(e) : null;
    },
    /** The institution's active entry (public), or null. Throws when the file is damaged. */
    activeEntry(institutionId) {
      const e = load().keys.find((k) => k.institutionId === institutionId && k.status === 'active');
      return e ? publicEntry(e) : null;
    },
    /**
     * The institution's active key, for signing. Never creates one: an
     * institution without a key gets SIGNING_KEY_NOT_INITIALIZED (409).
     */
    activeKey(institution) {
      requireIssuing();
      assertInstitution(institution);
      const data = load();
      assertHealthy(data);
      const entry = data.keys.find((k) => k.institutionId === institution.id && k.status === 'active');
      // Stage 13: after a compromise the message says so (not "no key yet").
      if (!entry && data.keys.some((k) => k.institutionId === institution.id && k.status === 'compromised')) {
        throw new SigningKeyError(
          `${institution.name || 'This institution'}'s signing key was marked compromised, so nothing was signed. The Platform Operator must set up a new key.`,
          'KEY_COMPROMISED',
          409
        );
      }
      if (!entry) {
        throw new SigningKeyError(
          `${institution.name || 'This institution'} has no signing key yet. A registrar of the institution or the Platform Operator must set it up first (one-time setup); nothing was signed.`,
          'SIGNING_KEY_NOT_INITIALIZED',
          409
        );
      }
      return publicEntry(entry);
    },
    /**
     * Explicit, one-time setup of an institution's signing key (version 1, or
     * the next version after a compromise or a lost keyring). Refuses when the
     * institution already has an active key.
     */
    initializeKey(institution, { databaseId = null } = {}) {
      requireIssuing();
      assertInstitution(institution);
      return mutate((data) => {
        assertHealthy(data);
        assertSameDatabase(data, databaseId);
        if (data.keys.some((k) => k.institutionId === institution.id && k.status === 'active')) {
          throw new SigningKeyError(`${institution.name || 'This institution'} already has an active signing key. Use rotation to replace it.`, 'KEY_ALREADY_ACTIVE', 409);
        }
        const entry = generate(institution, nextVersion(data.keys, institution), data.keys);
        return { data: { ...data, ...stampIfNew(data, databaseId), keys: [...data.keys, entry] }, value: publicEntry(entry) };
      });
    },
    /** Retires the active key and creates the next version. Needs an active key and an active institution. */
    rotate(institution, { databaseId = null } = {}) {
      requireIssuing();
      assertInstitution(institution);
      return mutate((data) => {
        assertHealthy(data);
        assertSameDatabase(data, databaseId);
        if (!data.keys.some((k) => k.institutionId === institution.id && k.status === 'active')) {
          throw new SigningKeyError(`${institution.name || 'This institution'} has no active signing key to rotate. Set one up instead.`, 'NO_ACTIVE_KEY', 409);
        }
        const now = new Date().toISOString();
        const keys = data.keys.map((k) => (k.institutionId === institution.id && k.status === 'active' ? { ...k, status: 'retired', retiredAt: now } : k));
        const entry = generate(institution, nextVersion(keys, institution), keys);
        return { data: { ...data, ...stampIfNew(data, databaseId), keys: [...keys, entry] }, value: publicEntry(entry) };
      });
    },
    /**
     * Marks a key as compromised (its signatures are no longer trusted). Works
     * without the KEK and in verification-only mode. Returns
     * { changed, entry } — changed is false when it was already compromised.
     */
    markCompromised(keyId) {
      return mutate((data) => {
        const found = data.keys.find((k) => k.keyId === keyId);
        if (!found) throw new SigningKeyError('No such key.', 'NO_SUCH_KEY', 404);
        if (found.status === 'compromised') return { value: { changed: false, entry: publicEntry(found) } };
        const now = new Date().toISOString();
        const keys = data.keys.map((k) => (k.keyId === keyId ? { ...k, status: 'compromised', compromisedAt: now } : k));
        return { data: { ...data, keys }, value: { changed: true, entry: publicEntry(keys.find((k) => k.keyId === keyId)) } };
      });
    },
    /**
     * Binds this keyring to a database identity (Stage 9C; explicit step).
     * Every entry must decrypt first. Never re-binds a keyring that already
     * belongs to another database. Returns { changed }.
     */
    bindDatabase(databaseId) {
      if (!DATABASE_ID_RE.test(String(databaseId || ''))) throw new SigningKeyError('Not a valid database identity.', 'BAD_DATABASE_ID', 400);
      requireKek();
      return mutate((data) => {
        assertHealthy(data);
        assertSameDatabase(data, databaseId);
        if (data.databaseId === databaseId && data.keyringId) return { value: { changed: false } };
        return { data: { ...data, databaseId, keyringId: data.keyringId || newKeyringId() }, value: { changed: true } };
      });
    },
    /** Signs bytes with an active key: ECDSA P-256 / SHA-256, r‖s (64 bytes). */
    sign(keyId, bytes) {
      requireIssuing();
      const data = load();
      assertHealthy(data);
      const entry = data.keys.find((k) => k.keyId === keyId);
      if (!entry) throw new SigningKeyError(`No signing key ${keyId}.`, 'NO_SUCH_KEY');
      if (entry.status !== 'active') throw new SigningKeyError(`${keyId} is ${entry.status} and can no longer sign.`, 'KEY_NOT_ACTIVE', 409);
      const privateKey = decrypt(entry);
      const signature = crypto.sign('sha256', bytes, { key: privateKey, dsaEncoding: 'ieee-p1363' });
      // Self-check against the recorded public key before anything is issued.
      const pub = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', ...entry.publicKeyJwk }, format: 'jwk' });
      if (!crypto.verify('sha256', bytes, { key: pub, dsaEncoding: 'ieee-p1363' }, signature)) {
        throw new SigningKeyError(`${keyId} does not match its recorded public key.`, 'KEY_MISMATCH');
      }
      return signature;
    },
    /** Re-encrypts every private key under the current keyring key (after a key change). */
    reencryptAll() {
      requireKek();
      return mutate((data) => {
        assertHealthy(data);
        const keys = data.keys.map((e) => {
          const der = decrypt(e).export({ format: 'der', type: 'pkcs8' });
          try {
            return { ...e, encryptedPrivateKey: encrypt(e.keyId, der) };
          } finally {
            der.fill(0);
          }
        });
        return { data: { ...data, keys }, value: keys.length };
      });
    },
    /**
     * Health report without secrets. state is one of:
     *   kek-missing      no keyring encryption key configured
     *   kek-rejected     a key is configured but unusable (unreadable, wrong length, unsafe file)
     *   not-initialized  no keyring file yet
     *   empty            keyring file exists with no keys
     *   healthy          every entry decrypts and matches its public key
     *   kek-incorrect    entries were encrypted with a key this server doesn't have
     *   undecryptable    entries are damaged (authentication failed / public key mismatch)
     *   corrupt          the file can't be parsed or is inconsistent
     */
    status() {
      const out = {
        state: null,
        healthy: false,
        configured: Boolean(kek),
        kekSource: kekSetting.source,
        issuingDisabled,
        fileExists: Boolean(statFile()),
        keyCount: null,
        databaseId: null,
        keyringId: null,
        errorCode: null,
        message: null,
        problems: [...problems],
        failedKeyIds: [],
        keys: []
      };
      let data;
      try {
        data = load();
      } catch (err) {
        return { ...out, state: 'corrupt', errorCode: err.code || 'KEYRING_CORRUPT', message: err.message };
      }
      out.keys = data.keys.map(publicEntry);
      out.keyCount = data.keys.length;
      out.databaseId = data.databaseId || null;
      out.keyringId = data.keyringId || null;
      if (!kek) {
        const state = kekSetting.source === 'none' ? 'kek-missing' : 'kek-rejected';
        return { ...out, state, errorCode: state === 'kek-missing' ? 'SIGNING_KEY_UNAVAILABLE' : 'KEK_REJECTED', message: problems[0] || null };
      }
      if (!out.fileExists) return { ...out, state: 'not-initialized', healthy: true, message: 'No keyring yet: no institution has a signing key.' };
      if (!data.keys.length) return { ...out, state: 'empty', healthy: true, message: 'The keyring exists and holds no keys.' };
      const check = checkEntries(data);
      if (check.ok) return { ...out, state: 'healthy', healthy: true, message: `${data.keys.length} key(s); every entry decrypts and matches its public key.` };
      const state = check.code === 'KEK_INCORRECT' ? 'kek-incorrect' : 'undecryptable';
      return {
        ...out,
        state,
        errorCode: check.code,
        failedKeyIds: check.failures.map((f) => f.keyId),
        message: state === 'kek-incorrect' ? 'The keyring encryption key does not match existing entries (wrong KEK, or the old KEK is missing from KEYRING_PREVIOUS_KEYS).' : 'Some entries are damaged and cannot be decrypted.'
      };
    },
    /** The keyring file's bytes, read under the lock (a consistent copy for backups). Refuses a damaged file. */
    snapshotBytes() {
      const token = acquireLock(lockFile, lockOptions);
      try {
        const current = readFromDisk();
        if (!current.exists) throw new SigningKeyError('There is no keyring yet (a key is created only when an institution\'s signing key is set up).', 'KEYRING_ABSENT', 404);
        return fs.readFileSync(file);
      } finally {
        releaseLock(lockFile, token);
      }
    },
    /**
     * Puts a keyring backup in place (under the lock). Refuses when a keyring
     * exists unless replace is true; the existing file is then kept as
     * <file>.replaced-<time> (never deleted). Returns { setAside }.
     */
    restoreBytes(bytes, { replace = false } = {}) {
      let parsed;
      try {
        parsed = JSON.parse(Buffer.from(bytes).toString('utf8'));
      } catch {
        throw new SigningKeyError('The backup is not a readable keyring file.', 'KEYRING_CORRUPT');
      }
      const structural = structureProblems(parsed);
      if (structural.length) throw new SigningKeyError(`The backup is not a valid keyring (${structural.slice(0, 3).join('; ')}).`, 'KEYRING_CORRUPT');
      const token = acquireLock(lockFile, lockOptions);
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        let setAside = null;
        if (statFile()) {
          if (!replace) throw new SigningKeyError('A keyring already exists here. Nothing was changed (pass --replace to set it aside and restore).', 'KEYRING_EXISTS', 409);
          setAside = `${file}.replaced-${new Date().toISOString().replace(/[:.]/g, '-')}`;
          writeFileAtomic(setAside, fs.readFileSync(file));
        }
        writeFileAtomic(file, Buffer.from(bytes));
        cache = null;
        cacheStamp = null;
        return { setAside };
      } finally {
        releaseLock(lockFile, token);
      }
    },
    /** Forget the cached copy (the next read goes to disk). */
    reload() {
      cache = null;
      cacheStamp = null;
    }
  };
  return api;
}

let singleton = null;
export function keyring() {
  if (!singleton) singleton = createKeyring(process.env);
  return singleton;
}

/** Verifies an ECDSA P-256 (r‖s) signature over bytes with a public key (JWK or uncompressed hex). */
export function verifyP256(bytes, signature, publicKey) {
  try {
    const jwk = publicKey.publicKeyJwk || {
      kty: 'EC',
      crv: 'P-256',
      x: Buffer.from(publicKey.publicKeyHex.slice(2, 66), 'hex').toString('base64url'),
      y: Buffer.from(publicKey.publicKeyHex.slice(66), 'hex').toString('base64url')
    };
    const key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, format: 'jwk' });
    return signature.length === 64 && crypto.verify('sha256', bytes, { key, dsaEncoding: 'ieee-p1363' }, signature);
  } catch {
    return false;
  }
}
