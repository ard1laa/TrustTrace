// TrustTrace Credential v2 — canonical form (Stage 5).
//
// Used by the server (signing, registry checks), the website (offline QR and
// signature checks) and mirrored byte-for-byte in Dart
// (flutter_app/lib/core/credential_v2.dart). docs/STAGE5.md §3 is the
// specification future verifiers and Besu contracts should follow.
//
// Canonicalization rules (a strict subset of RFC 8785 / JCS):
//   • Values: objects, arrays, strings, safe integers and null only (no
//     floats, booleans or undefined).
//   • Object keys sorted by UTF-16 code units; no whitespace anywhere.
//   • Strings must already be Unicode NFC and contain no control characters
//     (U+0000–U+001F, U+007F) and no lone surrogates, so the only escapes are
//     \" and \\ — identical in every JSON implementation.
//   • Dates: UTC "YYYY-MM-DDTHH:mm:ss.sssZ".
//   • Every field of the schema is always present; "not applicable" is null.
//     A missing or extra field is rejected, never defaulted.
//   • Credential hash = SHA-256 over the UTF-8 bytes of the canonical string.
//   • Signature = ECDSA P-256 over SHA-256 of those bytes; r‖s (64 bytes),
//     base64url, in proof.proofValue.
// The proof object itself is not part of the signed bytes. The credential's
// current status (revoked or not) changes over time, so it is NOT signed:
// the signed credentialStatus only says where status must be checked (the
// TrustTrace registry, later the Besu contract).

export const V2_SCHEMA = 'trusttrace-credential-v2';
export const V2_CRYPTOSUITE = 'trusttrace-ecdsa-p256-jcs-2026';
export const V2_CONTEXT = ['https://www.w3.org/ns/credentials/v2'];
export const V2_TYPE = ['VerifiableCredential', 'TrustTraceMicroCredential'];
export const V2_STATUS = { type: 'TrustTraceRegistryStatus', statusPurpose: 'revocation' };

export const CREDENTIAL_ID_PREFIX = 'urn:trusttrace:vc:';
export const INSTITUTION_DID_PREFIX = 'did:trusttrace:institution:';
export const SUBJECT_DID_PREFIX = 'did:trusttrace:subject:';

const DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

export class CanonicalError extends Error {
  constructor(message) {
    super(message);
    this.code = 'NOT_CANONICAL';
  }
}

function checkString(s, where) {
  if (CONTROL_RE.test(s)) throw new CanonicalError(`${where}: control characters are not allowed`);
  if (LONE_SURROGATE_RE.test(s)) throw new CanonicalError(`${where}: invalid Unicode`);
  if (typeof s.normalize === 'function' && s.normalize('NFC') !== s) throw new CanonicalError(`${where}: text must be Unicode NFC`);
}

/** Deterministic serialization (throws CanonicalError on anything outside the rules). */
export function canonicalize(value, where = '$') {
  if (value === null) return 'null';
  if (typeof value === 'string') {
    checkString(value, where);
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new CanonicalError(`${where}: only whole numbers are allowed`);
    return String(value);
  }
  if (Array.isArray(value)) return `[${value.map((v, i) => canonicalize(v, `${where}[${i}]`)).join(',')}]`;
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => {
      checkString(k, `${where} key`);
      if (value[k] === undefined) throw new CanonicalError(`${where}.${k}: missing (use null)`);
      return `${JSON.stringify(k)}:${canonicalize(value[k], `${where}.${k}`)}`;
    }).join(',')}}`;
  }
  throw new CanonicalError(`${where}: unsupported value type ${typeof value}`);
}

// The exact shape of the signed document: [type, children]. 'str?' = string or null.
const SHAPE = {
  '@context': 'context',
  schema: 'schema',
  id: 'credentialId',
  type: 'type',
  issuer: { id: 'issuerDid', name: 'str' },
  verificationMethod: 'str',
  validFrom: 'date',
  validUntil: 'date?',
  credentialSubject: {
    id: 'subjectDid',
    achievement: {
      title: 'str',
      category: 'str',
      issuingOrganization: 'str',
      competencyDomain: 'str',
      attainedLevel: 'str',
      masteryScore: 'score',
      result: 'str?',
      description: 'str?'
    },
    event: { organiser: 'str?' }
  },
  credentialStatus: 'status'
};

function checkField(kind, v, where, errors) {
  const isStr = typeof v === 'string';
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  switch (kind) {
    case 'str':
      if (!isStr || !v.trim()) errors.push(`${where} must be non-empty text`);
      break;
    case 'str?':
      if (v !== null && (!isStr || !v.trim())) errors.push(`${where} must be text or null`);
      break;
    case 'date':
      if (!isStr || !DATE_RE.test(v) || Number.isNaN(Date.parse(v))) errors.push(`${where} must be a UTC date (YYYY-MM-DDTHH:mm:ss.sssZ)`);
      break;
    case 'date?':
      if (v !== null && (!isStr || !DATE_RE.test(v))) errors.push(`${where} must be a UTC date or null`);
      break;
    case 'score':
      if (!Number.isSafeInteger(v) || v < 0 || v > 100) errors.push(`${where} must be a whole number 0–100`);
      break;
    case 'context':
      if (!same(v, V2_CONTEXT)) errors.push(`${where} is not the v2 context`);
      break;
    case 'schema':
      if (v !== V2_SCHEMA) errors.push(`${where} is not ${V2_SCHEMA}`);
      break;
    case 'type':
      if (!same(v, V2_TYPE)) errors.push(`${where} is not the v2 type`);
      break;
    case 'status':
      if (!same(v, V2_STATUS)) errors.push(`${where} is not the registry status reference`);
      break;
    case 'credentialId':
      if (!isStr || !v.startsWith(CREDENTIAL_ID_PREFIX) || !/^[a-z0-9-]{4,64}$/.test(v.slice(CREDENTIAL_ID_PREFIX.length))) errors.push(`${where} is not a TrustTrace credential id`);
      break;
    case 'issuerDid':
      if (!isStr || !/^did:trusttrace:institution:[a-z0-9-]{2,40}$/.test(v)) errors.push(`${where} is not an institution DID`);
      break;
    case 'subjectDid':
      if (!isStr || !/^did:trusttrace:subject:[a-f0-9]{32}$/.test(v)) errors.push(`${where} is not a pseudonymous subject DID`);
      break;
    default:
      errors.push(`${where}: unknown field kind`);
  }
}

function checkShape(shape, value, where, errors) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    errors.push(`${where} must be an object`);
    return;
  }
  const expected = Object.keys(shape);
  for (const k of Object.keys(value)) if (!expected.includes(k)) errors.push(`${where}.${k} is not a v2 field`);
  for (const k of expected) {
    if (!(k in value)) {
      errors.push(`${where}.${k} is missing`);
      continue;
    }
    if (typeof shape[k] === 'object') checkShape(shape[k], value[k], `${where}.${k}`, errors);
    else checkField(shape[k], value[k], `${where}.${k}`, errors);
  }
}

/** The signed part of a v2 credential (everything except proof). */
export function signedPortion(vc) {
  if (!vc || typeof vc !== 'object') return null;
  const { proof, ...rest } = vc;
  return rest;
}

/** Problems with a v2 credential's signed fields (empty = well-formed). */
export function validateCredentialV2(vc) {
  const errors = [];
  const doc = signedPortion(vc);
  checkShape(SHAPE, doc, '$', errors);
  if (!errors.length) {
    if (!doc.verificationMethod.startsWith(`${doc.issuer.id}#key-`)) errors.push('$.verificationMethod does not belong to the issuer');
    if (doc.validUntil && doc.validUntil <= doc.validFrom) errors.push('$.validUntil is before validFrom');
    try {
      canonicalize(doc);
    } catch (err) {
      errors.push(err.message);
    }
  }
  const p = vc?.proof;
  if (!p || p.type !== 'DataIntegrityProof' || p.cryptosuite !== V2_CRYPTOSUITE || typeof p.proofValue !== 'string') errors.push('$.proof is not a v2 proof');
  else if (p.verificationMethod !== doc?.verificationMethod) errors.push('$.proof.verificationMethod differs from the signed verificationMethod');
  return errors;
}

export const isCredentialV2 = (vc) => vc?.schema === V2_SCHEMA;

/** The exact bytes (as a string) that are hashed and signed. */
export function canonicalCredentialV2(vc) {
  return canonicalize(signedPortion(vc));
}

// ---------------------------------------------------------------------------
// Text preparation at issuance: NFC, no control characters, trimmed.
// ---------------------------------------------------------------------------
export function cleanText(value, max = 300) {
  const s = String(value ?? '')
    .normalize('NFC')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
  // Slicing may split a surrogate pair; drop a dangling half.
  return s.replace(/[\ud800-\udbff]$/, '').normalize('NFC');
}
export const optionalText = (value, max) => cleanText(value, max) || null;
export const isoDate = (value) => new Date(value).toISOString();

// ---------------------------------------------------------------------------
// Offline QR ("Offline QR", payload tt2). Carries complete v2 credentials so a
// browser can check their signatures with no server, using only short keys.
//   URL: <origin>/verify#tt2=<base64url(UTF-8 JSON)>
//   JSON: { v: 2, x: <generated at>, c: [compact credential, …] }
// The fragment (#…) is never sent to a web server. No names, student IDs,
// emails or files are included — only what the credential itself signs.
// ---------------------------------------------------------------------------
export function compactCredentialV2(vc) {
  const d = signedPortion(vc);
  const a = d.credentialSubject.achievement;
  const strip = (s, prefix) => {
    if (!String(s).startsWith(prefix)) throw new CanonicalError(`${s} does not start with ${prefix}`);
    return s.slice(prefix.length);
  };
  return {
    i: strip(d.id, CREDENTIAL_ID_PREFIX),
    is: strip(d.issuer.id, INSTITUTION_DID_PREFIX),
    in: d.issuer.name,
    k: strip(d.verificationMethod, `${d.issuer.id}#`),
    f: d.validFrom,
    u: d.validUntil,
    s: strip(d.credentialSubject.id, SUBJECT_DID_PREFIX),
    t: a.title,
    ca: a.category,
    o: a.issuingOrganization,
    cd: a.competencyDomain,
    l: a.attainedLevel,
    m: a.masteryScore,
    r: a.result,
    d: a.description,
    eo: d.credentialSubject.event.organiser,
    g: vc.proof.proofValue
  };
}

export function expandCredentialV2(c) {
  const issuerDid = `${INSTITUTION_DID_PREFIX}${c.is}`;
  const verificationMethod = `${issuerDid}#${c.k}`;
  const nul = (v) => (v === undefined ? null : v);
  return {
    '@context': [...V2_CONTEXT],
    schema: V2_SCHEMA,
    id: `${CREDENTIAL_ID_PREFIX}${c.i}`,
    type: [...V2_TYPE],
    issuer: { id: issuerDid, name: c.in },
    verificationMethod,
    validFrom: c.f,
    validUntil: nul(c.u),
    credentialSubject: {
      id: `${SUBJECT_DID_PREFIX}${c.s}`,
      achievement: {
        title: c.t,
        category: c.ca,
        issuingOrganization: c.o,
        competencyDomain: c.cd,
        attainedLevel: c.l,
        masteryScore: c.m,
        result: nul(c.r),
        description: nul(c.d)
      },
      event: { organiser: nul(c.eo) }
    },
    credentialStatus: { ...V2_STATUS },
    proof: { type: 'DataIntegrityProof', cryptosuite: V2_CRYPTOSUITE, verificationMethod, proofPurpose: 'assertionMethod', proofValue: c.g }
  };
}

// The fields a QR's fragment can be found under.
export const OFFLINE_QR_RE = /[#&]tt2=([A-Za-z0-9_-]+)/;
export const OFFLINE_QR_MAX_URL = 1600; // keeps the code scannable by a phone camera from a screen
