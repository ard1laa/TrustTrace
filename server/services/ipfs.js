// IPFS publishing for approved public assets (Stage 6).
//
// One interface, replaceable providers (IPFS_PROVIDER):
//   off     (default everywhere) — nothing is published or fetched
//   mock    local store for development and tests (<data folder>/ipfs-mock);
//           CIDs are real CIDv1 (raw, sha2-256) of the content
//   pinata  Pinata's pinning API (server-side only):
//             upload      POST {PINATA_API_URL}/pinning/pinFileToIPFS  (multipart; Bearer PINATA_JWT)
//             pin status  GET  {PINATA_API_URL}/data/pinList?cid=…&status=pinned
//             retrieval   GET  {PINATA_GATEWAY_URL}/ipfs/<cid>  (x-pinata-gateway-token if set)
//           Uploads additionally require IPFS_ALLOW_PUBLIC_UPLOADS=true — the
//           explicit go-ahead to publish publicly and permanently.
//
// Every upload goes through ipfsClassification.js first (in the caller).
// Retrieved bytes are only trusted after their SHA-256 equals the recorded
// content hash. There is no unpin or delete operation: unpinning does not
// remove copies from IPFS, and nothing is removed automatically.
// Errors never contain credentials, URLs with tokens, or response bodies.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { parseCid, rawCidFor, CODEC_RAW } from './cid.js';

export class IpfsError extends Error {
  constructor(code, message, status = 502) {
    super(message);
    this.code = code; // DISABLED | NOT_CONFIGURED | UPLOADS_NOT_APPROVED | INVALID_CID | NOT_FOUND | TOO_LARGE | TIMEOUT | UNAVAILABLE | REJECTED | INTEGRITY
    this.status = status;
  }
}

const isProduction = (env) => env.NODE_ENV === 'production';
const DEFAULT_PINATA_API = 'https://api.pinata.cloud';
export const IPFS_MAX_BYTES = 5 * 1024 * 1024;

export function ipfsProviderName(env = process.env) {
  return String(env.IPFS_PROVIDER || 'off').trim().toLowerCase() || 'off';
}

/** Problems with the IPFS configuration (empty = usable). Never includes secret values. */
export function ipfsConfigProblems(env = process.env) {
  const provider = ipfsProviderName(env);
  if (!['off', 'mock', 'pinata'].includes(provider)) return [`IPFS_PROVIDER must be off, mock or pinata (got "${provider}").`];
  const problems = [];
  if (provider === 'mock' && isProduction(env)) problems.push('IPFS_PROVIDER=mock is for development and tests only.');
  if (provider === 'pinata') {
    if (!String(env.PINATA_JWT || '').trim()) problems.push('PINATA_JWT is required for IPFS_PROVIDER=pinata.');
    const gateway = String(env.PINATA_GATEWAY_URL || '').trim();
    if (!gateway) problems.push('PINATA_GATEWAY_URL (your dedicated gateway, https://<name>.mypinata.cloud) is required for IPFS_PROVIDER=pinata.');
    else {
      try {
        const u = new URL(gateway);
        if (u.protocol !== 'https:' && isProduction(env)) problems.push('PINATA_GATEWAY_URL must use https.');
        if (u.username || u.password || u.search) problems.push('PINATA_GATEWAY_URL must not contain credentials or query parameters (use PINATA_GATEWAY_TOKEN).');
      } catch {
        problems.push('PINATA_GATEWAY_URL is not a valid URL.');
      }
    }
  }
  return problems;
}

const timeoutMs = (env) => Math.min(120000, Math.max(1000, Number(env.IPFS_TIMEOUT_MS) || 30000));

// Reads a response body up to maxBytes (stops early instead of buffering more).
async function readCapped(res, maxBytes) {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw new IpfsError('TOO_LARGE', 'The retrieved content is larger than allowed.');
  if (!res.body?.getReader) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new IpfsError('TOO_LARGE', 'The retrieved content is larger than allowed.');
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new IpfsError('TOO_LARGE', 'The retrieved content is larger than allowed.');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

function requireCid(cid) {
  const parsed = parseCid(cid);
  if (!parsed) throw new IpfsError('INVALID_CID', 'That is not a valid IPFS content identifier.', 400);
  return parsed;
}

// ---------------------------------------------------------------------------
function mockProvider(env) {
  const dataDir = env.TRUSTTRACE_DATA_DIR ? path.resolve(env.TRUSTTRACE_DATA_DIR) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
  const dir = path.resolve(env.IPFS_MOCK_DIR || path.join(dataDir, 'ipfs-mock'));
  const fileFor = (cid) => {
    requireCid(cid);
    const file = path.join(dir, cid);
    if (!file.startsWith(dir + path.sep)) throw new IpfsError('INVALID_CID', 'That is not a valid IPFS content identifier.', 400);
    return file;
  };
  return {
    name: 'mock',
    async upload(bytes) {
      const cid = rawCidFor(bytes);
      fs.mkdirSync(dir, { recursive: true });
      const file = fileFor(cid);
      if (!fs.existsSync(file)) fs.writeFileSync(file, bytes, { mode: 0o644 });
      return { cid, size: bytes.length, duplicate: false };
    },
    async retrieve(cid, { maxBytes }) {
      const file = fileFor(cid);
      if (!fs.existsSync(file)) throw new IpfsError('NOT_FOUND', 'The content was not found on IPFS.', 404);
      const bytes = fs.readFileSync(file);
      if (bytes.length > maxBytes) throw new IpfsError('TOO_LARGE', 'The retrieved content is larger than allowed.');
      return bytes;
    },
    async pinStatus(cid) {
      return fs.existsSync(fileFor(cid)) ? 'pinned' : 'not_pinned';
    }
  };
}

function pinataProvider(env, fetchImpl) {
  // The API host can be changed only outside production (tests use a local mock).
  const api = String((!isProduction(env) && env.PINATA_API_URL) || DEFAULT_PINATA_API).replace(/\/+$/, '');
  const gateway = String(env.PINATA_GATEWAY_URL || '').trim().replace(/\/+$/, '');
  const jwt = String(env.PINATA_JWT || '').trim();
  const gatewayToken = String(env.PINATA_GATEWAY_TOKEN || '').trim();
  const limit = timeoutMs(env);
  const call = async (url, init, what) => {
    try {
      return await fetchImpl(url, { ...init, signal: AbortSignal.timeout(limit) });
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') throw new IpfsError('TIMEOUT', `Pinata did not answer in time (${what}).`, 504);
      throw new IpfsError('UNAVAILABLE', `Pinata could not be reached (${what}).`, 502);
    }
  };
  const statusError = (res, what) =>
    res.status === 401 || res.status === 403
      ? new IpfsError('REJECTED', `Pinata refused the request (${what}: HTTP ${res.status} — check the Pinata credentials).`, 502)
      : res.status === 429
      ? new IpfsError('UNAVAILABLE', `Pinata rate limit reached (${what}); try again later.`, 503)
      : new IpfsError('UNAVAILABLE', `Pinata returned HTTP ${res.status} (${what}).`, 502);

  return {
    name: 'pinata',
    async upload(bytes, { name, keyvalues, mimeType }) {
      const form = new FormData();
      form.append('file', new Blob([bytes], { type: mimeType || 'application/octet-stream' }), name);
      form.append('pinataMetadata', JSON.stringify({ name, keyvalues }));
      form.append('pinataOptions', JSON.stringify({ cidVersion: 1 }));
      const res = await call(`${api}/pinning/pinFileToIPFS`, { method: 'POST', headers: { Authorization: `Bearer ${jwt}` }, body: form }, 'upload');
      if (!res.ok) throw statusError(res, 'upload');
      let data;
      try {
        data = await res.json();
      } catch {
        throw new IpfsError('UNAVAILABLE', 'Pinata returned an unreadable answer (upload).');
      }
      const cid = String(data?.IpfsHash || '');
      if (!parseCid(cid)) throw new IpfsError('INVALID_CID', 'Pinata returned an invalid content identifier.');
      return { cid, size: Number(data.PinSize) || bytes.length, duplicate: data.isDuplicate === true };
    },
    async retrieve(cid, { maxBytes }) {
      requireCid(cid);
      const res = await call(`${gateway}/ipfs/${cid}`, { method: 'GET', headers: gatewayToken ? { 'x-pinata-gateway-token': gatewayToken } : {} }, 'retrieve');
      if (res.status === 404) throw new IpfsError('NOT_FOUND', 'The content was not found on IPFS.', 404);
      if (!res.ok) throw statusError(res, 'retrieve');
      return readCapped(res, maxBytes);
    },
    async pinStatus(cid) {
      requireCid(cid);
      const res = await call(`${api}/data/pinList?cid=${encodeURIComponent(cid)}&status=pinned&pageLimit=1`, { method: 'GET', headers: { Authorization: `Bearer ${jwt}` } }, 'pin status');
      if (!res.ok) throw statusError(res, 'pin status');
      const data = await res.json().catch(() => null);
      const rows = Array.isArray(data?.rows) ? data.rows : null;
      if (!rows) return 'unknown';
      return rows.some((r) => r?.ipfs_pin_hash === cid && !r.date_unpinned) ? 'pinned' : 'not_pinned';
    }
  };
}

/** Builds the IPFS service from the environment. */
export function createIpfsService(env = process.env, { fetchImpl = fetch } = {}) {
  const name = ipfsProviderName(env);
  const problems = ipfsConfigProblems(env);
  const enabled = name !== 'off' && problems.length === 0;
  const provider = !enabled ? null : name === 'mock' ? mockProvider(env) : pinataProvider(env, fetchImpl);
  const uploadsAllowed = enabled && (name === 'mock' || String(env.IPFS_ALLOW_PUBLIC_UPLOADS || '').trim() === 'true');
  const disabled = () => new IpfsError(name === 'off' ? 'DISABLED' : 'NOT_CONFIGURED', name === 'off' ? 'IPFS publishing is turned off on this server.' : 'IPFS is not configured correctly on this server.', 503);

  return {
    provider: name,
    enabled,
    uploadsAllowed,
    problems,
    /** Publishes already-classified bytes. Returns { cid, size, duplicate }. */
    async upload(bytes, meta) {
      if (!enabled) throw disabled();
      if (!uploadsAllowed) {
        throw new IpfsError('UPLOADS_NOT_APPROVED', 'Public IPFS uploads are not approved on this server (set IPFS_ALLOW_PUBLIC_UPLOADS=true only after approval).', 503);
      }
      const out = await provider.upload(bytes, meta);
      // A raw (single-block) CID can be checked against the content directly.
      const parsed = parseCid(out.cid);
      const digest = crypto.createHash('sha256').update(bytes).digest('hex');
      if (parsed.codec === CODEC_RAW && parsed.digestHex !== digest) throw new IpfsError('INTEGRITY', 'The provider’s content identifier does not match the uploaded content.');
      return out;
    },
    /** Fetches content by CID (size-capped). Call verifyContent before trusting it. */
    async retrieve(cid, { maxBytes = IPFS_MAX_BYTES } = {}) {
      if (!enabled) throw disabled();
      requireCid(cid);
      return provider.retrieve(cid, { maxBytes });
    },
    async pinStatus(cid) {
      if (!enabled) throw disabled();
      requireCid(cid);
      return provider.pinStatus(cid);
    }
  };
}

/**
 * Checks retrieved bytes against the recorded metadata: SHA-256, size, and —
 * for raw CIDs — the CID itself. Returns { ok, problems }.
 */
export function verifyContent(record, bytes) {
  const problems = [];
  const digest = crypto.createHash('sha256').update(bytes).digest('hex');
  if (digest !== record.contentHash) problems.push('content hash differs from the recorded hash');
  if (bytes.length !== record.size) problems.push('size differs from the recorded size');
  const parsed = parseCid(record.cid);
  if (!parsed) problems.push('recorded CID is invalid');
  else if (parsed.codec === CODEC_RAW && parsed.digestHex !== digest) problems.push('content does not match its CID');
  return { ok: problems.length === 0, problems, sha256: digest };
}

let singleton = null;
export function ipfsService() {
  if (!singleton) singleton = createIpfsService(process.env);
  return singleton;
}
