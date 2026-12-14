import { publicKeyFromDidDocument, verifyCredentialSignature, verifyDigest, pointFromHex, sha256Hex } from './p256.js';
import { decodeOfflineQr, extractShareCode, isRetiredOfflineQr } from './portfolioQr.js';
import { canonicalCredentialV2, validateCredentialV2, isCredentialV2, expandCredentialV2 } from '../../shared/credentialV2.js';
import { loadSnapshot, saveSnapshot } from './offlineStore.js';
import { apiFetch } from './api.js';

const ISSUER_KEY = 'issuer-did-document';
const REGISTRY_KEY = 'key-registry';
const timeout = (ms) => (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined);

// The legacy registrar DID document (verification of pre-Stage-5 credentials).
export async function cacheIssuerDid(didDocument) {
  if (didDocument?.verificationMethod) await saveSnapshot(ISSUER_KEY, didDocument);
}

// ---------------------------------------------------------------------------
// Public key registry: every institution's current and historical keys, plus
// the legacy registrar key. Network first (and cached); the cached copy lets
// a device check Offline QR signatures with no connection.
// ---------------------------------------------------------------------------
function buildRegistry(data) {
  const keys = new Map();
  for (const doc of data?.institutions || []) {
    for (const vm of doc.verificationMethod || []) {
      const point = pointFromHex(vm.publicKeyHex);
      if (point) keys.set(vm.id, { point, status: vm.trusttraceKeyStatus, issuerDid: doc.id, institutionName: doc.name });
    }
  }
  return { keys, legacy: publicKeyFromDidDocument(data?.legacy) };
}

export async function refreshKeyRegistry() {
  try {
    const res = await fetch('/api/did/registry', { cache: 'no-store', signal: timeout(8000) });
    if (res.ok) {
      const data = await res.json();
      await saveSnapshot(REGISTRY_KEY, data);
      if (data.legacy) await cacheIssuerDid(data.legacy);
      return { registry: buildRegistry(data), source: 'network' };
    }
  } catch {
    // offline
  }
  return null;
}

export async function getKeyRegistry() {
  const fresh = await refreshKeyRegistry();
  if (fresh) return fresh;
  const cached = await loadSnapshot(REGISTRY_KEY);
  if (cached) return { registry: buildRegistry(cached.value), source: 'cache', cachedAt: cached.savedAt };
  // Older caches held only the legacy registrar document.
  const legacyOnly = await loadSnapshot(ISSUER_KEY);
  return legacyOnly ? { registry: { keys: new Map(), legacy: publicKeyFromDidDocument(legacyOnly.value) }, source: 'cache' } : { registry: null, source: 'none' };
}

const b64urlToHex = (s) => {
  try {
    const bin = atob(String(s).replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((String(s).length + 3) % 4));
    return Array.from(bin, (c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
  } catch {
    return '';
  }
};

/**
 * Checks a credential's SIGNATURE on this device. Credential v2: the issuing
 * institution's key from the registry; legacy: the old shared key (labelled
 * legacy — the registry, not that signature, confirms such credentials).
 * A valid signature shows the signed data is intact and came from that key;
 * it does not prove the certificate behind it is genuine.
 */
export function checkCredentialSignature(vc, registry) {
  if (!vc || !registry) return { valid: false, problem: 'no-key' };
  if (isCredentialV2(vc)) {
    const problems = validateCredentialV2(vc);
    if (problems.length) return { valid: false, version: 2, problem: 'malformed', detail: problems[0] };
    const hash = sha256Hex(canonicalCredentialV2(vc));
    const key = registry.keys.get(vc.verificationMethod);
    if (!key) return { valid: false, version: 2, hash: `0x${hash}`, problem: 'unknown-key', keyId: vc.verificationMethod };
    if (key.status === 'compromised' || key.issuerDid !== vc.issuer.id) return { valid: false, version: 2, hash: `0x${hash}`, problem: 'untrusted-key', keyId: vc.verificationMethod };
    const sig = b64urlToHex(vc.proof.proofValue);
    const valid = sig.length === 128 && verifyDigest(hash, sig.slice(0, 64), sig.slice(64), key.point);
    return { valid, version: 2, hash: `0x${hash}`, keyId: vc.verificationMethod, keyStatus: key.status, issuerName: key.institutionName };
  }
  if (!vc.proof?.r || !registry.legacy) return { valid: false, version: 1, legacy: true, problem: 'no-key' };
  const result = verifyCredentialSignature(vc, vc.proof.r, vc.proof.s, registry.legacy);
  return { valid: result.valid, version: 1, legacy: true, hash: result.hash };
}

export function verifyStoredCredential(cred, registry) {
  return checkCredentialSignature(cred?.verifiableCredential, registry).valid;
}

// The Offline QR: check each embedded credential's signature here, then — if
// there is a connection — its live status in the registry (by credential id
// and hash only; no session, no identity).
async function verifyOfflineQr(payload, registry, keySource) {
  const credentials = payload.c.map((compact) => {
    let vc;
    try {
      vc = expandCredentialV2(compact);
    } catch {
      return { id: String(compact?.i || ''), achievementTitle: 'Unreadable credential', signatureValid: false, offline: true };
    }
    const a = vc.credentialSubject.achievement;
    const check = checkCredentialSignature(vc, registry);
    return {
      id: compact.i,
      achievementTitle: a.title,
      issuingOrganization: a.issuingOrganization,
      issuanceDate: vc.validFrom,
      competencyDomain: a.competencyDomain,
      attainedLevel: a.attainedLevel,
      masteryScore: a.masteryScore,
      achievementType: a.category,
      achievementResult: a.result || '',
      requiresScoring: Boolean(a.result),
      issuerName: vc.issuer.name,
      issuerDid: vc.issuer.id,
      keyId: vc.verificationMethod,
      credentialHash: check.hash,
      signatureValid: check.valid,
      keyUnknown: check.problem === 'unknown-key',
      // validUntil is signed, so expiry can be judged on the device too.
      expired: Boolean(vc.validUntil) && Date.parse(vc.validUntil) <= Date.now(),
      validUntil: vc.validUntil,
      state: 'Locked',
      offline: true
    };
  });

  let liveChecked = false;
  try {
    const res = await fetch('/api/verify/status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credentials: credentials.filter((c) => c.credentialHash).map((c) => ({ id: c.id, hash: c.credentialHash })) }),
      credentials: 'omit',
      signal: timeout(10000)
    });
    if (res.ok) {
      const { results = [] } = await res.json();
      for (const c of credentials) {
        const r = results.find((x) => x.id === c.id);
        c.registryStatus = !r ? 'unknown' : r.status === 'registered' ? (r.valid ? 'valid' : r.revoked ? 'revoked' : r.expired ? 'expired' : 'not-valid') : r.status;
        c.revoked = c.registryStatus === 'revoked';
        c.expired = c.expired || Boolean(r?.expired);
        // The blockchain status, as checked by the TrustTrace backend (never the chain directly).
        if (r?.chain) c.chain = r.chain;
        c.unconfirmed = false;
      }
      liveChecked = true;
    }
  } catch {
    // offline: signatures only
  }
  if (!liveChecked) for (const c of credentials) Object.assign(c, { registryStatus: 'unknown', revoked: false, unconfirmed: true });
  return { mode: 'offline-qr', liveChecked, keySource, holder: { name: null, pseudonymous: true }, credentials, generatedAt: payload.x };
}

// Accepts anything a QR or pasted link may contain. Returns one shape:
// { mode: 'online'|'offline-qr', holder, credentials[{…, signatureValid, revoked}], link?, error? }
export async function verifyScannedText(text) {
  if (isRetiredOfflineQr(text)) {
    return { error: 'This is an older Offline QR format that is no longer accepted (it carried personal details). Ask the candidate for a new TrustTrace QR code.' };
  }
  const offlinePayload = decodeOfflineQr(text);
  const { registry, source } = await getKeyRegistry();

  // Without public keys no signature can be checked — say so rather than
  // marking every credential as invalid.
  if (!registry) {
    return {
      error: navigator.onLine === false
        ? 'This device has never been online, so it has no institution keys to verify against. Connect once, then try again.'
        : "Couldn't load the institutions' public keys to check signatures. Check the connection and try again."
    };
  }
  if (offlinePayload) return verifyOfflineQr(offlinePayload, registry, source);
  const lookup = extractLookup(text);

  try {
    // Sent with the signed-in session, so verified recruiters can also look up by ID.
    const res = await apiFetch('/api/verify', { method: 'POST', body: JSON.stringify({ candidateLookup: lookup }), timeoutMs: 25000 });
    const data = await res.json();
    if (!res.ok) throw Object.assign(new Error(data.error || 'Not found'), { status: res.status });

    const credentials = (data.candidateCredentials || []).map((c) => {
      const check = checkCredentialSignature(c.verifiableCredential, registry);
      const vu = c.verifiableCredential?.validUntil;
      return {
        ...c,
        signatureValid: check.valid,
        legacySignature: Boolean(check.legacy),
        keyId: check.keyId,
        expired: Boolean(vu) && Date.parse(vu) <= Date.now(),
        revoked: c.state === 'Revoked' || c.chain?.onChainStatus === 'revoked'
      };
    });
    return {
      mode: 'online',
      holder: data.candidate,
      credentials,
      latencyMs: data.verification?.latencyMs,
      link: data.link,
      // Signed with the public legacy key: the registry record, not the signature, is what confirms these.
      legacySigningKey: credentials.some((c) => c.legacySignature)
    };
  } catch (err) {
    // The server answered (e.g. 404: account deleted or link withdrawn).
    if (err.status) return { error: err.message };
    if (err.kind === 'timeout') {
      return { error: 'The server took too long to respond (slow connection, or it is starting up). Try again in a moment.' };
    }
    return {
      error: extractShareCode(text)
        ? "You're offline. Quick-scan QR links need a connection to fetch the signed credentials — reconnect, or ask for the Offline QR."
        : "You're offline. Reconnect and try again."
    };
  }
}

function extractLookup(text) {
  const code = extractShareCode(text);
  if (code) return code;
  const raw = String(text || '').trim();
  try {
    const parsed = JSON.parse(raw);
    return parsed.credentialId || parsed.tokenId || raw;
  } catch {
    // not JSON
  }
  try {
    const url = new URL(raw);
    return url.searchParams.get('verify') || url.searchParams.get('student') || url.searchParams.get('did') || raw;
  } catch {
    return raw;
  }
}
