// What may be published to IPFS (Stage 6) — checked before EVERY upload.
//
// IPFS content is public and effectively permanent (unpinning does not delete
// copies others hold), so the rule is "deny unless explicitly approved":
//   1. The content must be declared as one of the approved PUBLIC categories,
//      with an explicit attestation: public, no personal data, not an original
//      certificate. Anything unclassified is refused.
//   2. Its real type (magic bytes / valid JSON) must be allowed for that
//      category, within that category's size limit.
//   3. It must not be any student's original certificate (hash match against
//      every stored certificate hash) nor look like a credential, review,
//      audit or account record.
//   4. It must contain no personal data the platform knows of (any user's
//      name, email, student ID, DID or wallet address), no email addresses,
//      Malaysian IC numbers or phone numbers (text content), and no secrets
//      (private keys, tokens, environment files, configured secret values).
// Refusals never echo the matched value back.
import crypto from 'crypto';
import { detectFileType } from './originalFiles.js';

const IMAGE = ['image/png', 'image/jpeg', 'image/webp'];
const MB = 1024 * 1024;
export const IPFS_CATEGORIES = {
  'certificate-template': { label: 'Public certificate template (blank, no recipient)', types: [...IMAGE, 'application/pdf'], maxBytes: 5 * MB },
  'institution-template': { label: 'Public institution template', types: [...IMAGE, 'application/pdf'], maxBytes: 5 * MB },
  'institution-logo': { label: 'Public institution logo or seal', types: IMAGE, maxBytes: 1 * MB },
  'public-metadata': { label: 'Approved non-personal metadata (JSON)', types: ['application/json'], maxBytes: 256 * 1024 },
  'project-asset': { label: 'Other explicitly public project asset', types: [...IMAGE, 'application/pdf', 'application/json'], maxBytes: 5 * MB }
};

const fail = (status, code, error) => ({ ok: false, status, code, error });

// File names that suggest secrets or private material.
const FORBIDDEN_NAME = /(^|[\\/._-])(env|dotenv|secret|secrets|password|passwd|credential|credentials|private|keyring|keystore|wallet|seed|mnemonic|token|id_rsa|id_ed25519)([\\/._-]|$)|\.(env|pem|key|p12|pfx|jks|kdbx|der|crt|sqlite|db)$/i;

// JSON keys that only appear in personal, private or credential records.
const FORBIDDEN_KEYS = new Set(
  [
    'studentname', 'studentid', 'studentuserid', 'studentdid', 'email', 'emailaddress', 'phone', 'phonenumber', 'mobile', 'ic', 'nric', 'mykad',
    'passport', 'address', 'homeaddress', 'dateofbirth', 'dob', 'birthdate', 'fullname', 'holdername', 'holder', 'did', 'walletaddress', 'holderaddress',
    'password', 'passwordhash', 'token', 'accesstoken', 'refreshtoken', 'apikey', 'secret', 'clientsecret', 'jwt', 'privatekey', 'privatekeyhex',
    'seedphrase', 'mnemonic', 'encryptedprivatekey', 'credentialsubject', 'verifiablecredential', 'proof', 'subjectref', 'review', 'decisions',
    'auditlog', 'aiforensics', 'original', 'filebase64', 'verificationproof', 'sessions'
  ]
);

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?(?:PRIVATE KEY|KEY BLOCK)/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, // a JWT (session, Pinata, Google)
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}/,
  /\bre_[A-Za-z0-9]{16,}/, // Resend-style API key
  /\bAIza[0-9A-Za-z_-]{30,}/, // Google API key
  /\bmongodb(?:\+srv)?:\/\/[^\s"']+/i,
  /\brt1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\./, // TrustTrace refresh token
  /\b(?:privateKeyHex|seedPhrase|encryptedPrivateKey|passwordHash)\b/
];
// "KEY=value" lines with secret-looking names: an environment file.
// A line may also start right after a NUL or other control byte (text inside file metadata).
const ENV_FILE = /(?:^|[\x00-\x1f])(?:export\s+)?[A-Z][A-Z0-9_]{2,}\s*=\s*\S+/;
const ENV_SECRET_NAME = /(?:^|[\x00-\x1f])(?:export\s+)?[A-Z0-9_]*(?:SECRET|TOKEN|KEY|PASSWORD|JWT|SEED|URI)[A-Z0-9_]*\s*=\s*\S+/;

// Text-content personal data patterns.
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const MY_IC = /\b\d{6}-\d{2}-\d{4}\b/; // Malaysian MyKad number
const PHONE = /(?:\+?60|\b0)1\d[-\s]?\d{3,4}[-\s]?\d{4}\b|\+\d{1,3}[-\s]?\d{2,4}[-\s]?\d{3,4}[-\s]?\d{3,4}\b/;
const PSEUDONYM = /did:trusttrace:(?:subject|student):[a-z0-9]+/i;

// Environment values that must never leave the server.
const SECRET_ENV = [
  'JWT_SECRET', 'PINATA_JWT', 'PINATA_GATEWAY_TOKEN', 'KEYRING_ENCRYPTION_KEY', 'KEYRING_PREVIOUS_KEYS', 'ORIGINALS_ENCRYPTION_KEY',
  'ORIGINALS_PREVIOUS_KEYS', 'ORIGINALS_S3_SECRET_ACCESS_KEY', 'RESEND_API_KEY', 'GOOGLE_VISION_API_KEY', 'GEMINI_API_KEY',
  'DEVELOPER_ACCESS_KEY', 'MONGODB_URI', 'REGISTRAR_PRIVATE_SEED', 'BRAVE_SEARCH_API_KEY', 'GOOGLE_SEARCH_API_KEY'
];

function walkJson(value, visit, depth = 0) {
  if (depth > 40) return;
  if (Array.isArray(value)) value.forEach((v) => walkJson(v, visit, depth + 1));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      visit(k, null);
      walkJson(v, visit, depth + 1);
    }
  } else if (typeof value === 'string') visit(null, value);
}

// Personal values the platform holds (lower-cased), long enough to match reliably.
function knownPersonalValues(state) {
  const out = new Set();
  const add = (v, min = 4) => {
    const s = String(v || '').trim().toLowerCase();
    if (s.length >= min) out.add(s);
  };
  for (const u of state?.users || []) {
    add(u.email, 5);
    if (String(u.name || '').trim().split(/\s+/).length >= 2) add(u.name, 6);
    add(u.studentId, 5);
    add(u.did, 10);
    add(u.walletAddress, 10);
    for (const d of u.legacyDids || []) add(d, 10);
  }
  for (const c of state?.credentials || []) {
    if (String(c.studentName || '').trim().split(/\s+/).length >= 2) add(c.studentName, 6);
    add(c.studentId, 5);
    add(c.subjectRef, 10);
  }
  return out;
}

// Hashes of every certificate file the platform holds (scanned uploads and originals).
function certificateHashes(state) {
  const out = new Set();
  const add = (h) => h && out.add(String(h).toLowerCase().replace(/^0x/, ''));
  for (const c of state?.credentials || []) {
    add(c.fileHash);
    add(c.original?.sha256);
    add(c.aiForensics?.fileHash);
  }
  return out;
}

function sniffJson(bytes) {
  try {
    const text = bytes.toString('utf8');
    if (!/^\s*[[{]/.test(text)) return null;
    return { text, value: JSON.parse(text) };
  } catch {
    return null;
  }
}

/**
 * Decides whether content may be published. Returns
 *   { ok: true, mimeType, sha256, size } or { ok: false, status, code, error }.
 * context: { state, env } — the platform data (for personal-data and
 * original-certificate checks) and the environment (secret values).
 */
export function classifyForIpfs({ bytes, fileName = '', declaredMime = '', category, attestation }, { state = null, env = process.env } = {}) {
  // 1. Explicit classification — unknown means no.
  const rule = IPFS_CATEGORIES[category];
  if (!rule) return fail(422, 'UNCLASSIFIED', 'Only content in an approved public category can be published to IPFS. This content is not classified, so it was refused.');
  const a = attestation || {};
  if (a.dataClassification !== 'public' || a.containsPersonalData !== false || a.notAnOriginalCertificate !== true) {
    return fail(422, 'UNCLASSIFIED', 'Publishing needs an explicit statement that the content is public, contains no personal data and is not an original certificate. IPFS content is public and effectively permanent.');
  }
  if (FORBIDDEN_NAME.test(String(fileName || ''))) return fail(422, 'NOT_PUBLIC', 'This file name suggests private or secret material; it cannot be published.');

  // 2. Type and size.
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) return fail(400, 'EMPTY_FILE', 'The file is empty.');
  if (bytes.length > rule.maxBytes) return fail(413, 'FILE_TOO_LARGE', `Files in this category may be at most ${Math.round(rule.maxBytes / 1024)} KB.`);
  const json = sniffJson(bytes);
  const binaryType = detectFileType(bytes);
  const mimeType = binaryType?.mime || (json ? 'application/json' : null);
  if (!mimeType || !rule.types.includes(mimeType)) return fail(415, 'UNSUPPORTED_FILE_TYPE', `Allowed for this category: ${rule.types.join(', ')}.`);
  const declared = String(declaredMime || '').split(';')[0].trim().toLowerCase();
  const family = (m) => (m === 'application/pdf' ? 'pdf' : m === 'application/json' ? 'json' : m.startsWith('image/') ? 'image' : m);
  if (declared && declared !== 'application/octet-stream' && family(declared) !== family(mimeType)) return fail(415, 'FILE_TYPE_MISMATCH', 'The file’s contents do not match its declared type.');

  // 3. Never an original certificate or a private record.
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  if (certificateHashes(state).has(sha256)) return fail(422, 'ORIGINAL_CERTIFICATE', 'This is a student’s certificate file. Original certificates are never published to IPFS.');

  // 4. No secrets, no personal data.
  const text = json ? json.text : bytes.toString('latin1');
  if (SECRET_PATTERNS.some((re) => re.test(text)) || (ENV_FILE.test(text) && ENV_SECRET_NAME.test(text))) {
    return fail(422, 'SECRET_DETECTED', 'The content looks like it contains keys, tokens or other secrets; it cannot be published.');
  }
  for (const name of SECRET_ENV) {
    for (const v of String(env?.[name] || '').split(',').map((s) => s.trim())) {
      if (v.length >= 8 && text.includes(v)) return fail(422, 'SECRET_DETECTED', 'The content contains a server secret; it cannot be published.');
    }
  }
  const lower = text.toLowerCase();
  for (const value of knownPersonalValues(state)) {
    if (lower.includes(value)) return fail(422, 'PERSONAL_DATA', 'The content contains personal information of a TrustTrace user; it cannot be published.');
  }
  if (PSEUDONYM.test(text)) return fail(422, 'PERSONAL_DATA', 'The content contains a student identifier (DID or subject reference); it cannot be published.');
  if (EMAIL.test(text)) return fail(422, 'PERSONAL_DATA', 'The content contains an email address; it cannot be published.');
  if (json) {
    if (MY_IC.test(text) || PHONE.test(text)) return fail(422, 'PERSONAL_DATA', 'The content contains an identity-card or phone number; it cannot be published.');
    let forbidden = false;
    walkJson(json.value, (key) => {
      if (key && FORBIDDEN_KEYS.has(key.toLowerCase().replace(/[^a-z]/g, ''))) forbidden = true;
    });
    if (forbidden) return fail(422, 'NOT_PUBLIC', 'The JSON has fields that belong to personal, credential, review or account records; only approved non-personal metadata can be published.');
  }
  return { ok: true, mimeType, sha256, size: bytes.length };
}

/** Text for an asset's purpose/name fields: short, no personal data patterns. */
export function safeLabel(value, max = 120) {
  const s = String(value || '').normalize('NFC').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  return EMAIL.test(s) || MY_IC.test(s) || PSEUDONYM.test(s) ? null : s;
}
