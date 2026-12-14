// Private, encrypted storage for original certificate files (Stage 4).
//
// The files never go into the database: the database holds only metadata and
// an opaque reference (see `original` on a credential). Each file is encrypted
// on the server before it is written anywhere (AES-256-GCM with a fresh data
// key per file, wrapped with the master key), so the storage provider only
// ever holds ciphertext. The object's id and the uploader are bound into the
// authenticated data, so a stored object cannot be swapped for another one or
// re-attached to someone else without decryption failing.
//
// Storage drivers (ORIGINALS_STORAGE):
//   local   encrypted files in a private folder (default for development;
//           ORIGINALS_DIR, default <data folder>/originals). Never served
//           over HTTP: the only way to read a file is the authorised API.
//   s3      any S3-compatible object store (AWS S3, Cloudflare R2, Backblaze
//           B2, MinIO, …) using a private bucket, signed with AWS Signature V4.
//           No SDK and no public URLs: the server fetches and streams.
//   memory  in-process (tests only; refused in production).
//   off     originals are not kept (default in production until configured).
//
// There is deliberately no delete operation: originals are never removed
// automatically (see docs/STAGE4.md for the retention decisions still open).
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const FORMAT_MAGIC = Buffer.from('TTOF'); // TrustTrace original file
const FORMAT_VERSION = 1;
const OBJECT_ID_RE = /^[a-f0-9]{32}$/;
export const ORIGINAL_ENCRYPTION = 'AES-256-GCM (per-file key, wrapped)';

export class OriginalStorageError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code; // NOT_FOUND | INTEGRITY | UNAVAILABLE | DISABLED | MISCONFIGURED
  }
}

const isProduction = (env) => env.NODE_ENV === 'production';
const sha256 = (data) => crypto.createHash('sha256').update(data).digest();

function defaultDataDir(env) {
  return env.TRUSTTRACE_DATA_DIR
    ? path.resolve(env.TRUSTTRACE_DATA_DIR)
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
}

/** A 32-byte key from base64 or hex text, or null. */
export function parseKey(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  if (/^[0-9a-f]{64}$/i.test(raw)) return Buffer.from(raw, 'hex');
  try {
    const buf = Buffer.from(raw, 'base64');
    return buf.length === 32 ? buf : null;
  } catch {
    return null;
  }
}

// A key's id is a fingerprint of the key (it reveals nothing about it), so
// objects written under an older key can find it after a key rotation.
const keyIdOf = (key) => `k-${sha256(Buffer.concat([Buffer.from('trusttrace-original-key-id:'), key])).toString('hex').slice(0, 12)}`;

export function storageDriver(env = process.env) {
  const raw = String(env.ORIGINALS_STORAGE || '').trim().toLowerCase();
  if (raw) return raw;
  return isProduction(env) ? 'off' : 'local';
}

/** Problems with the original-storage configuration (empty list = usable). */
export function originalStorageConfigProblems(env = process.env) {
  const driver = storageDriver(env);
  const problems = [];
  if (!['local', 's3', 'memory', 'off'].includes(driver)) {
    return [`ORIGINALS_STORAGE must be local, s3, memory or off (got "${driver}").`];
  }
  if (driver === 'off') return problems;
  if (driver === 'memory' && isProduction(env)) problems.push('ORIGINALS_STORAGE=memory is for tests only and loses every file on restart.');
  const keyText = String(env.ORIGINALS_ENCRYPTION_KEY || '').trim();
  if (keyText && !parseKey(keyText)) problems.push('ORIGINALS_ENCRYPTION_KEY must be 32 random bytes, as base64 (44 characters) or hex (64 characters).');
  if (!keyText && (isProduction(env) || driver === 's3')) problems.push(`ORIGINALS_ENCRYPTION_KEY is required for ORIGINALS_STORAGE=${driver}.`);
  for (const item of String(env.ORIGINALS_PREVIOUS_KEYS || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    if (!parseKey(item)) problems.push('ORIGINALS_PREVIOUS_KEYS must be a comma-separated list of 32-byte keys (base64 or hex).');
  }
  if (driver === 's3') {
    for (const name of ['ORIGINALS_S3_ENDPOINT', 'ORIGINALS_S3_BUCKET', 'ORIGINALS_S3_ACCESS_KEY_ID', 'ORIGINALS_S3_SECRET_ACCESS_KEY']) {
      if (!String(env[name] || '').trim()) problems.push(`${name} is required for ORIGINALS_STORAGE=s3.`);
    }
    const endpoint = String(env.ORIGINALS_S3_ENDPOINT || '').trim();
    if (endpoint) {
      try {
        const u = new URL(endpoint);
        if (isProduction(env) && u.protocol !== 'https:') problems.push('ORIGINALS_S3_ENDPOINT must use https in production.');
      } catch {
        problems.push('ORIGINALS_S3_ENDPOINT is not a valid URL.');
      }
    }
    if (env.ORIGINALS_S3_BUCKET && !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(env.ORIGINALS_S3_BUCKET)) problems.push('ORIGINALS_S3_BUCKET is not a valid bucket name.');
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Envelope encryption. Layout of a stored object:
//   "TTOF" | version (1 byte) | key-id length (1) | key id |
//   wrap IV (12) | wrapped data key (32) | wrap tag (16) |
//   IV (12) | tag (16) | ciphertext
// ---------------------------------------------------------------------------
const aadFor = (objectId, ownerId) => Buffer.from(`trusttrace-original:v${FORMAT_VERSION}:${objectId}:${ownerId}`);

function gcmEncrypt(key, plaintext, aad) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { iv, ct, tag: cipher.getAuthTag() };
}

function gcmDecrypt(key, iv, ct, tag, aad) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

export function encryptObject({ keyId, key }, objectId, ownerId, plaintext) {
  const aad = aadFor(objectId, ownerId);
  const dataKey = crypto.randomBytes(32);
  const wrapped = gcmEncrypt(key, dataKey, aad);
  const body = gcmEncrypt(dataKey, plaintext, aad);
  dataKey.fill(0);
  const id = Buffer.from(keyId, 'utf8');
  return Buffer.concat([FORMAT_MAGIC, Buffer.from([FORMAT_VERSION, id.length]), id, wrapped.iv, wrapped.ct, wrapped.tag, body.iv, body.tag, body.ct]);
}

export function decryptObject(keys, objectId, ownerId, blob) {
  const fail = () => new OriginalStorageError('INTEGRITY', 'The stored original failed its integrity check.');
  if (!Buffer.isBuffer(blob) || blob.length < 6 || !blob.subarray(0, 4).equals(FORMAT_MAGIC) || blob[4] !== FORMAT_VERSION) throw fail();
  let at = 5;
  const idLen = blob[at++];
  const keyId = blob.subarray(at, at + idLen).toString('utf8');
  at += idLen;
  const take = (n) => {
    if (at + n > blob.length) throw fail();
    const part = blob.subarray(at, at + n);
    at += n;
    return part;
  };
  const wrapIv = take(12);
  const wrappedKey = take(32);
  const wrapTag = take(16);
  const iv = take(12);
  const tag = take(16);
  const ct = blob.subarray(at);
  const master = keys.get(keyId);
  if (!master) throw new OriginalStorageError('INTEGRITY', 'The key this original was encrypted with is not configured.');
  const aad = aadFor(objectId, ownerId);
  try {
    const dataKey = gcmDecrypt(master, wrapIv, wrappedKey, wrapTag, aad);
    const plain = gcmDecrypt(dataKey, iv, ct, tag, aad);
    dataKey.fill(0);
    return plain;
  } catch {
    throw fail();
  }
}

// ---------------------------------------------------------------------------
// Drivers: put(objectId, bytes) — never overwrites; get(objectId) → bytes | null.
// ---------------------------------------------------------------------------
function localDriver(dir) {
  const root = path.resolve(dir);
  const fileFor = (objectId) => {
    if (!OBJECT_ID_RE.test(objectId)) throw new OriginalStorageError('NOT_FOUND', 'Original not found.');
    const file = path.resolve(root, objectId.slice(0, 2), `${objectId}.ttenc`);
    if (!file.startsWith(root + path.sep)) throw new OriginalStorageError('NOT_FOUND', 'Original not found.');
    return file;
  };
  return {
    name: 'local',
    async put(objectId, bytes) {
      const file = fileFor(objectId);
      await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      await fs.promises.writeFile(tmp, bytes, { mode: 0o600, flag: 'wx' });
      try {
        // link() fails if the name exists, so an object is never overwritten.
        await fs.promises.link(tmp, file);
      } finally {
        await fs.promises.unlink(tmp).catch(() => {});
      }
    },
    async get(objectId) {
      try {
        return await fs.promises.readFile(fileFor(objectId));
      } catch (err) {
        if (err.code === 'ENOENT' || err instanceof OriginalStorageError) return null;
        throw new OriginalStorageError('UNAVAILABLE', 'Original storage is unavailable.');
      }
    }
  };
}

function memoryDriver() {
  const objects = new Map();
  return {
    name: 'memory',
    async put(objectId, bytes) {
      if (objects.has(objectId)) throw new OriginalStorageError('UNAVAILABLE', 'Object already exists.');
      objects.set(objectId, Buffer.from(bytes));
    },
    async get(objectId) {
      return objects.has(objectId) ? Buffer.from(objects.get(objectId)) : null;
    }
  };
}

// AWS Signature Version 4 (used by every S3-compatible store).
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
const hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const encodeSegment = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function signS3Request({ method, url, headers = {}, payloadHash, accessKeyId, secretAccessKey, region, date = new Date(), service = 's3' }) {
  const u = new URL(url);
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const all = { ...headers, host: u.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  const names = Object.keys(all).map((n) => n.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(all).map(([k, v]) => [k.toLowerCase(), String(v).trim().replace(/\s+/g, ' ')]));
  const canonicalUri = u.pathname.split('/').map((seg) => encodeSegment(decodeURIComponent(seg))).join('/') || '/';
  const query = [...u.searchParams.entries()].map(([k, v]) => `${encodeSegment(k)}=${encodeSegment(v)}`).sort().join('&');
  const canonical = [method, canonicalUri, query, names.map((n) => `${n}:${lower[n]}\n`).join(''), names.join(';'), payloadHash].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, hex(canonical)].join('\n');
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), service), 'aws4_request');
  const signature = hmac(signingKey, toSign).toString('hex');
  return {
    ...all,
    authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`
  };
}

function s3Driver(env, fetchImpl = fetch) {
  const endpoint = String(env.ORIGINALS_S3_ENDPOINT).trim().replace(/\/+$/, '');
  const bucket = String(env.ORIGINALS_S3_BUCKET).trim();
  const region = String(env.ORIGINALS_S3_REGION || 'us-east-1').trim();
  const prefix = String(env.ORIGINALS_S3_PREFIX || 'originals/').trim().replace(/^\/+/, '');
  const pathStyle = String(env.ORIGINALS_S3_FORCE_PATH_STYLE || 'true').toLowerCase() !== 'false';
  const creds = { accessKeyId: String(env.ORIGINALS_S3_ACCESS_KEY_ID).trim(), secretAccessKey: String(env.ORIGINALS_S3_SECRET_ACCESS_KEY).trim(), region };
  const urlFor = (objectId) => {
    if (!OBJECT_ID_RE.test(objectId)) throw new OriginalStorageError('NOT_FOUND', 'Original not found.');
    const key = `${prefix}${objectId}.ttenc`.split('/').map(encodeSegment).join('/');
    if (pathStyle) return `${endpoint}/${bucket}/${key}`;
    const u = new URL(endpoint);
    return `${u.protocol}//${bucket}.${u.host}${u.pathname.replace(/\/$/, '')}/${key}`;
  };
  // Errors never include the endpoint, bucket or keys.
  const request = async (method, objectId, body) => {
    const url = urlFor(objectId);
    const payloadHash = body ? hex(body) : hex('');
    const headers = signS3Request({ method, url, headers: body ? { 'content-type': 'application/octet-stream' } : {}, payloadHash, ...creds });
    delete headers.host;
    try {
      return await fetchImpl(url, { method, headers, body, signal: AbortSignal.timeout(20000) });
    } catch {
      throw new OriginalStorageError('UNAVAILABLE', 'Original storage is unavailable.');
    }
  };
  return {
    name: 's3',
    async put(objectId, bytes) {
      const res = await request('PUT', objectId, bytes);
      if (!res.ok) throw new OriginalStorageError('UNAVAILABLE', `Original storage refused the file (HTTP ${res.status}).`);
    },
    async get(objectId) {
      const res = await request('GET', objectId);
      if (res.status === 404) return null;
      if (!res.ok) throw new OriginalStorageError('UNAVAILABLE', `Original storage is unavailable (HTTP ${res.status}).`);
      return Buffer.from(await res.arrayBuffer());
    }
  };
}

// Development only: a random key kept next to the encrypted files, so
// originals stay readable across restarts without any setup. Production must
// set ORIGINALS_ENCRYPTION_KEY (and keep it somewhere other than the files).
function developmentKey(dir) {
  const file = path.join(dir, '.dev-encryption-key');
  try {
    const key = parseKey(fs.readFileSync(file, 'utf8'));
    if (key) return key;
  } catch {
    // not created yet
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = crypto.randomBytes(32);
  try {
    fs.writeFileSync(file, key.toString('base64'), { mode: 0o600, flag: 'wx' });
    return key;
  } catch {
    return parseKey(fs.readFileSync(file, 'utf8'));
  }
}

/** Builds the store from the environment. */
export function createOriginalStore(env = process.env, { fetchImpl } = {}) {
  const driverName = storageDriver(env);
  const problems = originalStorageConfigProblems(env);
  if (driverName === 'off' || problems.length) {
    return { enabled: false, driver: driverName, problems, async save() { throw new OriginalStorageError('DISABLED', 'Original storage is not configured.'); }, async load() { throw new OriginalStorageError('DISABLED', 'Original storage is not configured.'); } };
  }
  const dir = path.resolve(env.ORIGINALS_DIR || path.join(defaultDataDir(env), 'originals'));
  const driver = driverName === 's3' ? s3Driver(env, fetchImpl) : driverName === 'memory' ? memoryDriver() : localDriver(dir);
  const configured = parseKey(env.ORIGINALS_ENCRYPTION_KEY);
  const master = configured || (driverName === 'memory' ? crypto.randomBytes(32) : developmentKey(dir));
  const current = { keyId: keyIdOf(master), key: master };
  const keys = new Map([[current.keyId, master]]);
  for (const item of String(env.ORIGINALS_PREVIOUS_KEYS || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const k = parseKey(item);
    if (k) keys.set(keyIdOf(k), k);
  }

  return {
    enabled: true,
    driver: driver.name,
    usingDevelopmentKey: !configured,
    problems: [],
    /** Encrypts and stores a file. Returns the reference kept in the database. */
    async save(bytes, { ownerId }) {
      const objectId = crypto.randomBytes(16).toString('hex');
      const blob = encryptObject(current, objectId, ownerId, bytes);
      await driver.put(objectId, blob);
      return { objectId, storageRef: `${driver.name}:${objectId}`, keyId: current.keyId, encryption: ORIGINAL_ENCRYPTION };
    },
    /** Reads and decrypts a stored file; throws NOT_FOUND / INTEGRITY / UNAVAILABLE. */
    async load(objectId, { ownerId }) {
      if (!OBJECT_ID_RE.test(String(objectId || ''))) throw new OriginalStorageError('NOT_FOUND', 'Original not found.');
      const blob = await driver.get(objectId);
      if (!blob) throw new OriginalStorageError('NOT_FOUND', 'Original not found.');
      return decryptObject(keys, objectId, ownerId, blob);
    }
  };
}

let singleton = null;
export function originalStore() {
  if (!singleton) singleton = createOriginalStore(process.env);
  return singleton;
}
