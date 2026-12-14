// Credential v2 signing and verification on the server (Stage 5).
// The canonical form is defined in shared/credentialV2.js (docs/STAGE5.md §3).
import crypto from 'crypto';
import {
  V2_CONTEXT,
  V2_SCHEMA,
  V2_TYPE,
  V2_STATUS,
  V2_CRYPTOSUITE,
  CREDENTIAL_ID_PREFIX,
  canonicalCredentialV2,
  validateCredentialV2,
  cleanText,
  optionalText,
  isoDate
} from '../../shared/credentialV2.js';
import { keyring, publicEntry, issuerDidFor, verifyP256, SigningKeyError } from './institutionKeys.js';
import { assertKeyringBinding } from './keyringBinding.js';
import { ecdsaMathSteps, generateIpfsCid, isPseudonymousDid } from './ecdsaEngine.js';

const sha256Hex = (text) => crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');

// Key states only move forward: active → retired → compromised. A restored
// (older) keyring must never bring a retired or compromised key back.
const STATUS_RANK = { active: 0, retired: 1, compromised: 2 };
const rankOf = (status) => STATUS_RANK[status] ?? 2;
const laterState = (a, b) => (rankOf(b.status) > rankOf(a.status) ? b : a);

/**
 * Copies the keyring's public keys onto the institution records (the public
 * key registry in the database). Returns true when something changed.
 * Never overwrites a database record whose public key differs (a conflict
 * stays visible — and untrusted — instead of being silently replaced), and
 * never moves a key back to an earlier state.
 */
export function syncInstitutionKeys(state, ring = keyring()) {
  let changed = false;
  const entries = ring.publicEntries();
  const inRing = new Set(entries.map((k) => k.keyId));
  // A key the database lists as active but whose private half is not in the
  // keyring (e.g. a lost keyring file) can no longer sign: it is retired, and
  // keeps verifying the credentials it signed.
  if (ring.available && inRing.size) {
    for (const inst of state.institutions || []) {
      for (const k of inst.signingKeys || []) {
        if (k.status === 'active' && !inRing.has(k.keyId)) {
          Object.assign(k, { status: 'retired', retiredAt: new Date().toISOString(), retiredReason: 'private key not in the keyring' });
          changed = true;
        }
      }
    }
  }
  for (const entry of entries) {
    const inst = (state.institutions || []).find((i) => i.id === entry.institutionId);
    if (!inst) continue;
    if (!inst.issuerDid) {
      inst.issuerDid = entry.issuerDid;
      changed = true;
    }
    inst.signingKeys ||= [];
    const i = inst.signingKeys.findIndex((k) => k.keyId === entry.keyId);
    if (i === -1) {
      inst.signingKeys.push(entry);
      changed = true;
      continue;
    }
    const existing = inst.signingKeys[i];
    if (existing.publicKeyHex !== entry.publicKeyHex) continue; // conflict: left for the Operator; verification distrusts it
    const winner = laterState(entry, existing);
    const merged = {
      ...entry,
      status: winner.status,
      retiredAt: entry.retiredAt || existing.retiredAt || null,
      compromisedAt: existing.compromisedAt || entry.compromisedAt || null,
      ...(existing.retiredReason ? { retiredReason: existing.retiredReason } : {}),
      ...(existing.compromisedReason ? { compromisedReason: existing.compromisedReason } : {})
    };
    if (JSON.stringify(existing) !== JSON.stringify(merged)) {
      inst.signingKeys[i] = merged;
      changed = true;
    }
  }
  return changed;
}

/** Database records of a key id: [{ institution, record }]. */
export function databaseKeyRecords(state, keyId) {
  const out = [];
  for (const inst of state.institutions || []) for (const record of inst.signingKeys || []) if (record.keyId === keyId) out.push({ institution: inst, record });
  return out;
}

/**
 * The public key registry: key id → { entry, institution, trusted }.
 * Built from the institution records and the keyring's public halves; a key
 * id with two different public keys is not trusted. When both sources hold
 * the same key, the later state wins (a key compromised in either place is
 * compromised).
 */
export function keyRegistry(state, ring = keyring()) {
  const map = new Map();
  const add = (entry, inst) => {
    const prev = map.get(entry.keyId);
    if (prev && prev.entry.publicKeyHex !== entry.publicKeyHex) {
      map.set(entry.keyId, { ...prev, trusted: false, conflict: true });
      return;
    }
    if (!prev) map.set(entry.keyId, { entry: publicEntry(entry), institution: inst, trusted: true });
    else if (rankOf(entry.status) > rankOf(prev.entry.status)) map.set(entry.keyId, { ...prev, entry: { ...prev.entry, status: entry.status, compromisedAt: entry.compromisedAt || prev.entry.compromisedAt, retiredAt: prev.entry.retiredAt || entry.retiredAt || null } });
  };
  for (const inst of state.institutions || []) for (const k of inst.signingKeys || []) add(k, inst);
  for (const k of ring.publicEntries()) add(k, (state.institutions || []).find((i) => i.id === k.institutionId) || null);
  return map;
}

/** DID documents of every institution that has keys (public; current and historical keys). */
export function institutionDidDocuments(state) {
  return (state.institutions || [])
    .filter((i) => (i.signingKeys || []).length)
    .map((inst) => ({
      '@context': ['https://www.w3.org/ns/did/v1', 'https://w3id.org/security/jws/v1'],
      id: inst.issuerDid || issuerDidFor(inst),
      name: inst.name,
      institutionCode: inst.code,
      verificationMethod: inst.signingKeys.map((k) => ({
        id: k.keyId,
        type: 'JsonWebKey2020',
        controller: k.issuerDid,
        publicKeyJwk: k.publicKeyJwk,
        publicKeyHex: k.publicKeyHex,
        trusttraceKeyStatus: k.status,
        created: k.createdAt,
        retired: k.retiredAt || null,
        compromised: k.compromisedAt || null
      })),
      assertionMethod: inst.signingKeys.filter((k) => k.status === 'active').map((k) => k.keyId)
    }));
}

/**
 * The signed v2 document for a credential record. Every field that affects its
 * meaning is included; text is normalised (NFC, no control characters) here.
 */
export function buildCredentialV2({ credentialId, issuer, keyId, subjectDid, issuanceDate, validUntil = null, achievement, eventOrganiser = null }) {
  if (!isPseudonymousDid(subjectDid)) throw new SigningKeyError('The credential subject must be a pseudonymous reference.', 'SUBJECT_NOT_PSEUDONYMOUS');
  return {
    '@context': [...V2_CONTEXT],
    schema: V2_SCHEMA,
    id: `${CREDENTIAL_ID_PREFIX}${credentialId}`,
    type: [...V2_TYPE],
    issuer: { id: issuer.issuerDid, name: cleanText(issuer.name, 200) },
    verificationMethod: keyId,
    validFrom: isoDate(issuanceDate),
    validUntil: validUntil ? isoDate(validUntil) : null,
    credentialSubject: {
      id: subjectDid,
      achievement: {
        title: cleanText(achievement.title, 200),
        category: cleanText(achievement.category || 'Other', 60),
        issuingOrganization: cleanText(achievement.issuingOrganization, 200),
        competencyDomain: cleanText(achievement.competencyDomain, 80),
        attainedLevel: cleanText(achievement.attainedLevel, 60),
        masteryScore: Math.max(0, Math.min(100, Math.round(Number(achievement.masteryScore) || 0))),
        result: optionalText(achievement.result, 60),
        description: optionalText(achievement.description, 280)
      },
      event: { organiser: optionalText(eventOrganiser, 160) }
    },
    credentialStatus: { ...V2_STATUS }
  };
}

/**
 * Signs a credential with the institution's active key. Never creates a key
 * (Stage 9B: an institution's first key is an explicit setup action), and
 * refuses a key the database registry says is retired, compromised or
 * recorded with a different public key. Throws SigningKeyError — never falls
 * back to another key. `registryChanged` tells the caller to save the
 * institution record (the key's public half was added to it).
 */
export function signCredentialV2(state, institution, fields, ring = keyring()) {
  if (!institution) throw new SigningKeyError('Credentials can only be issued by a registered institution.', 'NO_ISSUING_INSTITUTION', 409);
  // Stage 9C: the keyring must belong to this database (keyringBinding.js).
  // Checked first when issuing is possible at all, so another database's
  // keyring is reported as such rather than as a missing key.
  if (ring.available && !ring.issuingDisabled) assertKeyringBinding(ring, state);
  const entry = ring.activeKey(institution);
  const records = databaseKeyRecords(state, entry.keyId);
  if (records.some(({ record }) => record.publicKeyHex !== entry.publicKeyHex)) {
    throw new SigningKeyError(`${entry.keyId} is recorded with a different public key in the registry. Nothing was signed; the Platform Operator must resolve it (mark it compromised and set up a new key).`, 'KEY_CONFLICT', 409);
  }
  if (records.some(({ record }) => record.status === 'compromised')) {
    throw new SigningKeyError(`${entry.keyId} is marked compromised. Nothing was signed; the institution needs a new signing key.`, 'KEY_COMPROMISED', 409);
  }
  if (records.some(({ record }) => record.status === 'retired')) {
    throw new SigningKeyError(`${entry.keyId} is retired in the registry. Nothing was signed; rotate or set up the institution's key.`, 'KEY_NOT_ACTIVE', 409);
  }
  const registryChanged = records.length === 0 ? syncInstitutionKeys(state, ring) : false;
  const doc = buildCredentialV2({ ...fields, issuer: { issuerDid: entry.issuerDid, name: institution.name }, keyId: entry.keyId });
  const canonical = canonicalCredentialV2(doc);
  const signature = ring.sign(entry.keyId, Buffer.from(canonical, 'utf8'));
  const vc = {
    ...doc,
    proof: {
      type: 'DataIntegrityProof',
      cryptosuite: V2_CRYPTOSUITE,
      verificationMethod: entry.keyId,
      proofPurpose: 'assertionMethod',
      created: new Date().toISOString(),
      proofValue: signature.toString('base64url')
    }
  };
  const problems = validateCredentialV2(vc);
  if (problems.length) throw new SigningKeyError(`The credential could not be signed: ${problems[0]}`, 'NOT_CANONICAL');
  const hex = sha256Hex(canonical);
  return { verifiableCredential: vc, credentialHash: `0x${hex}`, sha256Hex: hex, canonical, keyId: entry.keyId, issuerDid: entry.issuerDid, registryChanged, ipfsCid: generateIpfsCid(JSON.stringify(vc)) };
}

/**
 * Checks a v2 credential's SIGNATURE: well-formed signed fields, a known key
 * that belongs to the issuer and isn't compromised, and a valid ECDSA P-256
 * signature. This says the signed data is intact and came from that key —
 * not that the certificate behind it is genuine, and not whether the
 * credential is still valid (that is the registry/status check).
 */
export function verifyCredentialV2Signature(vc, state, ring = keyring()) {
  const problems = validateCredentialV2(vc);
  let canonical = null;
  let hashHex = null;
  try {
    canonical = canonicalCredentialV2(vc);
    hashHex = sha256Hex(canonical);
  } catch {
    // reported by validateCredentialV2
  }
  const keyId = vc?.verificationMethod || vc?.proof?.verificationMethod || null;
  const known = keyId ? keyRegistry(state, ring).get(keyId) : null;
  const key = known?.entry || null;
  let keyProblem = null;
  if (!known) keyProblem = 'The signing key is not in the TrustTrace key registry.';
  else if (!known.trusted) keyProblem = 'The signing key is recorded inconsistently and is not trusted.';
  else if (key.status === 'compromised') keyProblem = 'The signing key was marked compromised; signatures made with it are not trusted.';
  else if (key.issuerDid !== vc?.issuer?.id) keyProblem = 'The signing key does not belong to the stated issuer.';

  let sig = Buffer.alloc(0);
  try {
    sig = Buffer.from(String(vc?.proof?.proofValue || ''), 'base64url');
  } catch {
    // invalid encoding
  }
  const rHex = sig.length === 64 ? sig.subarray(0, 32).toString('hex') : '';
  const sHex = sig.length === 64 ? sig.subarray(32).toString('hex') : '';
  const signatureValid = !problems.length && !keyProblem && Boolean(canonical) && verifyP256(Buffer.from(canonical, 'utf8'), sig, key);
  const math = ecdsaMathSteps(hashHex || '0', rHex, sHex, key?.publicKeyHex);
  return {
    valid: signatureValid,
    problems: keyProblem ? [...problems, keyProblem] : problems,
    hash: hashHex ? `0x${hashHex}` : null,
    keyId,
    keyStatus: key?.status || 'unknown',
    issuerDid: vc?.issuer?.id || null,
    institution: known?.institution ? { id: known.institution.id, code: known.institution.code, name: known.institution.name } : null,
    math: { ...math, valid: signatureValid && math.valid }
  };
}
