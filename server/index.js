import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import { db, localOnlyMode, databaseConfig } from './db/adapter.js';
import {
  getIssuerDIDDocument,
  verifyVerifiableCredentialMath,
  newHolderIdentity,
  isPseudonymousDid,
  isLegacyCredential,
  computeCredentialHash,
  LEGACY_KEY_ID
} from './crypto/ecdsaEngine.js';
import { keyring, SigningKeyError } from './crypto/institutionKeys.js';
import { signCredentialV2, verifyCredentialV2Signature, institutionDidDocuments, syncInstitutionKeys, keyRegistry, databaseKeyRecords } from './crypto/credentialV2.js';
import { keyringBinding, assertKeyringBinding, ensureDatabaseId, keyringBehindRegistry, recordKeyringId } from './crypto/keyringBinding.js';
import { isCredentialV2, canonicalCredentialV2, CREDENTIAL_ID_PREFIX } from '../shared/credentialV2.js';
import { emailDeliveryAvailable, emailTransport, sendEmail as deliverEmail, publicAppUrl } from './services/mailer.js';
import { lanInfo } from './services/lanAddress.js';
import QRCode from 'qrcode';
import { analyzeCertificateUpload } from './services/aiScanner.js';
import { warmUpLayoutOcr } from './services/ocrLayout.js';
import { CATEGORIES } from './services/certificateParser.js';
import {
  ACCOUNT_STATUS,
  requiresVerification,
  checkStaffRegistration,
  buildProofRecord,
  validateProof,
  verificationSummary,
  isActive,
  isDeveloperEmail,
  developerKeyConfigured,
  checkDeveloperKey,
  issueDeveloperToken,
  hasDeveloperAccess,
  hasDeveloperKeyAccess
} from './services/access.js';
import { runLiveSystemBenchmark } from './services/benchmarkEngine.js';
import {
  hashPassword,
  verifyPassword,
  createAuthMiddleware,
  sealPayload,
  openPayload,
  sealPrivatePayload,
  openPrivatePayload,
  createSession,
  parseRefreshToken,
  rotateSession,
  revokeSession,
  revokeOtherSessions,
  publicProviderConfig,
  verifyGoogleIdToken
} from './services/auth.js';
import { sseHandler, currentRevision } from './services/events.js';
import { securityHeaders } from './services/security.js';
import { similarity } from './services/nameMatch.js';
import { shareCodeFor, parseShareCode, resolveShareCode } from './services/shareLinks.js';
import { resolveField, isKnownFieldId, publicTaxonomy } from '../shared/skillTaxonomy.js';
import { assertProductionConfig, warnAboutDevelopmentDefaults, warnAboutKeyring, warnAboutEmailConfig, warnAboutOcr, warnAboutOriginalStorage, warnAboutIpfs, warnAboutBlockchain, trustProxySetting, corsMiddleware, isProduction } from './services/config.js';
import { validateOriginalUpload, contentDisposition } from './services/originalFiles.js';
import { originalStore, OriginalStorageError } from './services/originalStorage.js';
import { ipfsService, verifyContent, IpfsError, IPFS_MAX_BYTES } from './services/ipfs.js';
import { classifyForIpfs, safeLabel, IPFS_CATEGORIES } from './services/ipfsClassification.js';
import { chainService, credentialRefFor, institutionRefFor, ChainError } from './services/blockchain.js';
import { limits } from './services/rateLimit.js';
import {
  CATEGORIES as INSTITUTION_CATEGORIES,
  findInstitution,
  matchInstitution,
  createInstitution,
  publicInstitution,
  normalizeName,
  cleanName
} from './services/institutions.js';
import { createShareLink, findShareLink, SHARE_LINK_TTL_DAYS } from './services/shareLinks.js';
import { appendAudit, verifyAuditChain, auditHead, queryAudit } from './services/audit.js';
import {
  newReview,
  reviewOf,
  ensureReview,
  reviewRoleOf,
  relevantInstitutions,
  awaitingInstitutions,
  canInstitutionDecide,
  recordDecision,
  recordFinal,
  reviewSummary
} from './services/review.js';

// Refuses to start in production with missing or publicly known secrets.
try {
  assertProductionConfig();
} catch (err) {
  if (!process.env.VERCEL) process.exit(1);
  throw err;
}
warnAboutDevelopmentDefaults();
warnAboutKeyring();
warnAboutEmailConfig();
warnAboutOcr();
warnAboutOriginalStorage();
warnAboutIpfs();
warnAboutBlockchain();

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = express();
app.disable('x-powered-by');
// Correct client IPs behind Render's proxy (rate limits depend on it).
app.set('trust proxy', trustProxySetting());
// Security headers and the Content Security Policy (server/services/security.js).
app.use(securityHeaders());
app.use('/api', corsMiddleware());

// Request body size limits. Only certificate uploads need a large body; every
// other route accepts at most what its own content can legitimately reach.
// Anything larger is refused with 413 before it is read into memory.
// (No URL-encoded bodies: every client sends JSON.)
const BODY_LIMITS = [
  { pattern: /^\/api\/(certificates\/verify-upload|ai\/scan-certificate)$/, limit: '22mb' }, // certificate file (max 15 MB) as base64, plus OCR text
  { pattern: /^\/api\/auth\/(register|verification-proof|oauth\/google)$/, limit: '6mb' }, // staff/corporate ID document (max 4 MB) as base64
  { pattern: /^\/api\/auth\/profile\/[^/]+$/, limit: '1mb' }, // profile photo (max 600 KB)
  { pattern: /^\/api\/credentials\/issue$/, limit: '1mb' }, // sealed scan result and edited details
  { pattern: /^\/api\/verify$/, limit: '256kb' }, // a presented credential file
  { pattern: /^\/api\/operator\/ipfs\/assets$/, limit: '8mb' } // an approved public asset (max 5 MB) as base64
];
export const DEFAULT_BODY_LIMIT = '100kb';
// Async route handlers pass their errors to the error handler (Express 4
// does not catch rejected promises itself).
const safeAsync = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const jsonParsers = new Map();
function jsonParser(limit) {
  if (!jsonParsers.has(limit)) jsonParsers.set(limit, express.json({ limit }));
  return jsonParsers.get(limit);
}
app.use((req, res, next) => {
  const rule = BODY_LIMITS.find((r) => r.pattern.test(req.path));
  jsonParser(rule ? rule.limit : DEFAULT_BODY_LIMIT)(req, res, next);
});

// Demo accounts work without a developer key only on development servers.
const DEMO_LOGIN_ENABLED =
  process.env.ENABLE_DEMO_LOGIN === 'true' || (process.env.NODE_ENV !== 'production' && process.env.ENABLE_DEMO_LOGIN !== 'false');
const MAX_AVATAR_BYTES = 600 * 1024;

// Stage 12: refused attempts by signed-in users are audited
// (security.access_denied), at most once per user and route every 10 minutes
// so the append-only log can't be flooded. Anonymous 401s are not audited
// (no actor; the rate limits cover them).
const deniedSeen = new Map();
function auditDenied(req, reason) {
  if (!req.user?.id || !db.state) return;
  const route = `${req.method} ${req.route?.path || req.baseUrl + (req.path || '')}`;
  const key = `${req.user.id}|${route}|${reason}`;
  const now = Date.now();
  if (now - (deniedSeen.get(key) || 0) < 10 * 60 * 1000) return;
  deniedSeen.set(key, now);
  if (deniedSeen.size > 5000) deniedSeen.delete(deniedSeen.keys().next().value);
  appendAudit(db.state, { actor: { id: req.user.id, role: req.user.role }, action: 'security.access_denied', institutionId: req.user.institutionId || null, target: { type: 'route', id: route }, details: { reason } });
  db.save(['audit'], { notify: false });
}
const { optionalAuth, requireAuth, requireRole, requireSelfOr } = createAuthMiddleware((id) => db.findUserById(id), { onDenied: auditDenied });

app.use('/api', async (_req, res, next) => {
  try {
    await db.init();
    next();
  } catch (err) {
    if (err.code === 'DATABASE_UNAVAILABLE') return res.status(503).json({ error: 'TrustTrace is temporarily unavailable. Please try again shortly.' });
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Serialization
// ---------------------------------------------------------------------------
const SECRET_FIELDS = [
  'passwordHash', 'privateKeyHex', 'seedPhrase', 'verificationCode', 'authProviders', 'pendingClaim',
  'verificationProof', 'verificationNote', 'verificationReviewedBy', 'sessions', 'claimVerification', 'pendingEmailChange'
];

function publicUser(u) {
  if (!u) return null;
  const safe = { ...u };
  for (const key of SECRET_FIELDS) delete safe[key];
  return {
    ...safe,
    name: u.name || 'User',
    fullName: u.name || 'User',
    fieldOfStudy: u.fieldOfStudy || resolveField(u.program).id,
    accountStatus: u.accountStatus || ACCOUNT_STATUS.verified
  };
}

function institutionOf(u) {
  return u?.institutionId ? findInstitution(db.state, u.institutionId) : null;
}

function pendingInstitutionRequestOf(u) {
  const r = u?.pendingInstitutionRequestId && (db.state.institutionRequests || []).find((x) => x.id === u.pendingInstitutionRequestId);
  return r ? { id: r.id, name: r.name, category: r.category, status: r.status, note: r.note || '' } : null;
}

// The signed-in user's own record. Wallet private keys and recovery phrases
// are never sent to any client.
function selfUser(u) {
  if (!u) return null;
  const inst = institutionOf(u);
  return {
    ...publicUser(u),
    institution: publicInstitution(inst),
    institutionName: inst?.name || '',
    pendingInstitutionRequest: pendingInstitutionRequestOf(u),
    hasPassword: Boolean(u.passwordHash),
    linkedProviders: (u.authProviders || []).map((p) => p.provider),
    verification: verificationSummary(u),
    isDeveloper: isDeveloperEmail(u.email),
    // An email change waiting for its confirmation link (the address only).
    pendingEmail: u.pendingEmailChange && Date.parse(u.pendingEmailChange.expiresAt) > Date.now() ? u.pendingEmailChange.email : null
  };
}

// ---------------------------------------------------------------------------
// Access levels. Each audience gets only the fields it needs.
//   publicProfile     – anyone verifying a shared link (no email, no student ID)
//   recruiterProfile  – approved recruiters (adds bio/location)
//   publicUser        – the account owner, and registrars for students of their own institution
// ---------------------------------------------------------------------------
function publicProfile(u) {
  if (!u) return null;
  const inst = institutionOf(u);
  return {
    id: u.id,
    role: u.role,
    name: u.name || 'User',
    fullName: u.name || 'User',
    avatarUrl: u.avatarUrl || '',
    headline: u.headline || '',
    university: inst?.name || u.university || '',
    institutionId: u.institutionId || null,
    institutionName: inst?.name || '',
    fieldOfStudy: u.fieldOfStudy || resolveField(u.program).id,
    program: u.program || '',
    // No DID or wallet address: the pseudonymous reference ↔ person mapping is
    // only for the student and their institution (Stage 5).
    accountStatus: u.accountStatus || ACCOUNT_STATUS.verified
  };
}

function recruiterProfile(u) {
  if (!u) return null;
  return { ...publicProfile(u), bio: u.bio || '', location: u.location || '', visibleInTalentSearch: u.visibleInTalentSearch !== false };
}

// Credential fields safe to show outside the owner's institution. The scanner's
// internal findings, the certificate file hash and the wallet address stay private.
const PRIVATE_CREDENTIAL_FIELDS = ['aiForensics', 'fileHash', 'holderAddress', 'studentId', 'studentDid', 'shareCode', 'review', 'original'];
function publicCredential(c) {
  if (!c) return null;
  const safe = { ...c };
  for (const key of PRIVATE_CREDENTIAL_FIELDS) delete safe[key];
  return safe;
}

// The owner sees review decisions and reasons, not which staff member made them.
function ownerCredential(c) {
  if (!c) return null;
  const review = reviewOf(db.state, c);
  const view = { ...c, original: originalSummary(c, 'owner') };
  return review ? { ...view, review: reviewSummary(review, (id) => findInstitution(db.state, id)?.name || 'Unknown institution') } : view;
}

// ---------------------------------------------------------------------------
// Original certificate files (Stage 4). The credential holds only metadata and
// an opaque storage reference; the encrypted file lives in private storage
// (server/services/originalStorage.js) and is only ever streamed by
// GET /api/credentials/:id/original/content after the checks below.
// ---------------------------------------------------------------------------
const hasOriginal = (c) => Boolean(c?.original?.objectId);

// What each audience may know about an original — never the storage reference.
function originalSummary(c, audience) {
  if (!hasOriginal(c)) return { available: false };
  const o = c.original;
  const base = { available: true, fileName: o.fileName, mimeType: o.mimeType, size: o.size, uploadedAt: o.uploadedAt };
  if (audience === 'owner') return { ...base, sha256: o.sha256, sharedWithRecruiters: o.sharedWithRecruiters === true, sharingUpdatedAt: o.sharingUpdatedAt || null };
  if (audience === 'registrar') return { ...base, sha256: o.sha256 };
  return base; // the organiser institution, the Platform Operator, an allowed recruiter
}

// Who may open a credential's original, and in what capacity (null = nobody).
//   owner      the student, always (whatever the credential's state)
//   registrar  the student's institution, always — independent of sharing
//   organiser  the institution that reviews the certificate as the event organiser
//   operator   the Platform Operator, for certificates escalated to them
//   recruiter  an approved recruiter, only while the student shares the
//              original, the credential is issued (Locked), public and not
//              disputed, and the student's account is active
function originalAccessFor(viewer, c) {
  if (!viewer || !hasOriginal(c) || !isActive(viewer)) return null;
  if (viewer.role === 'student') return c.studentUserId === viewer.id ? 'owner' : null;
  if (viewer.role === 'admin') {
    if (!viewer.institutionId) return null;
    if (c.institutionId && c.institutionId === viewer.institutionId) return 'registrar';
    return reviewOf(db.state, c)?.organiserInstitutionId === viewer.institutionId ? 'organiser' : null;
  }
  if (viewer.role === 'operator') return c.review && ['conflict', 'resolved'].includes(c.review.status) ? 'operator' : null;
  if (viewer.role === 'recruiter') {
    if (c.original.sharedWithRecruiters !== true || c.state !== 'Locked' || c.isPublic === false || inConflict(c)) return null;
    const owner = db.findUserById(c.studentUserId);
    if (!owner || owner.role !== 'student' || owner.pendingClaim || !isActive(owner)) return null;
    return 'recruiter';
  }
  return null;
}

// A response that used to return the stored record keeps its shape; only the
// original's storage details are replaced by the audience's summary.
const withOriginalSummary = (c, audience) => ({ ...c, original: originalSummary(c, audience) });

// A credential as an approved recruiter sees it: the public view, plus the
// original's name and type only when they may open it.
function recruiterCredential(viewer, c) {
  const view = publicCredential(c);
  if (view && originalAccessFor(viewer, c) === 'recruiter') view.original = originalSummary(c, 'recruiter');
  return view;
}

// What a registrar sees of a credential: everything for their own
// institution's students; for a certificate they review only as the event
// organiser, what the review needs — not the student's ID, wallet address,
// file hash or share code.
const ORGANISER_HIDDEN_FIELDS = ['studentId', 'holderAddress', 'shareCode', 'fileHash'];
function registrarCredentialView(viewer, c) {
  const review = reviewOf(db.state, c);
  const own = Boolean(c.institutionId) && c.institutionId === viewer.institutionId;
  const view = {
    ...c,
    original: originalSummary(c, own ? 'registrar' : 'organiser'),
    review,
    reviewRole: review ? reviewRoleOf(review, viewer.institutionId) : null,
    awaitingYourDecision: review ? awaitingInstitutions(review).includes(viewer.institutionId) : false,
    reviewInstitutions: review ? relevantInstitutions(review).map((r) => ({ ...r, name: findInstitution(db.state, r.institutionId)?.name || '' })) : []
  };
  if (own) return view;
  for (const k of ORGANISER_HIDDEN_FIELDS) delete view[k];
  return view;
}

const isActiveRegistrar = (u) => u?.role === 'admin' && isActive(u);
const isApprovedRecruiter = (u) => u?.role === 'recruiter' && isActive(u);
const sameInstitution = (a, b) => Boolean(a?.institutionId) && a.institutionId === b?.institutionId;

// Registrar actions on institution records need a linked institution.
const requireRegistrar = [
  requireRole('admin'),
  (req, res, next) => {
    if (!req.user.institutionId || !institutionOf(req.user)) {
      auditDenied(req, 'no_institution');
      return res.status(403).json({ error: 'Your registrar account is not linked to an institution yet. The Platform Operator links it after approving your institution.', code: 'NO_INSTITUTION' });
    }
    next();
  }
];

// The account owner, or a registrar of the same institution acting on a student.
const requireSelfOrInstitutionRegistrar = (paramName) => [
  requireAuth,
  (req, res, next) => {
    if (req.user.id === req.params[paramName]) return next();
    const target = db.findUserById(req.params[paramName]);
    if (isActiveRegistrar(req.user) && target?.role === 'student' && sameInstitution(req.user, target)) return next();
    auditDenied(req, 'not_owner_or_institution');
    return res.status(403).json({ error: 'You can only change your own account, or students of your own institution.' });
  }
];

// Every sign-in opens a session: a short-lived (30-minute) access token plus a rotating refresh token.
function authResponse(user, message, req) {
  const tokens = createSession(user, { device: req?.get?.('user-agent') || '' });
  db.save(['users'], { notify: false });
  const response = { ...tokens, user: selfUser(user), message };
  if (isDeveloperEmail(user.email)) response.developerToken = issueDeveloperToken(user.email, 'email');
  return response;
}

const demoAllowed = (req) => DEMO_LOGIN_ENABLED || hasDeveloperAccess(req);

function logTx(entry) {
  const blockNumber = entry.blockNumber ?? db.state.meta.nextBlockNumber++;
  const tx = {
    id: `tx-${crypto.randomUUID().slice(0, 12)}`,
    txHash: entry.txHash || '0x' + crypto.createHash('sha256').update(`${entry.event}:${blockNumber}:${Date.now()}:${Math.random()}`).digest('hex'),
    blockNumber,
    gasUsed: 0,
    gasPriceGwei: 0,
    consensus: 'IBFT 2.0 PoA (0 Gas)',
    timestamp: new Date().toISOString(),
    ...entry
  };
  db.state.txLogs.unshift(tx);
  return tx;
}

// ---------------------------------------------------------------------------
// Audit log (append-only, hash-chained — see server/services/audit.js).
// `actor` defaults to the signed-in user. Callers pass ids and short facts,
// never passwords, tokens, emails or documents.
// ---------------------------------------------------------------------------
function audit(req, { actor, ...entry }) {
  const who = actor || (req?.user ? { id: req.user.id, role: req.user.role } : { id: null, role: 'anonymous' });
  return appendAudit(db.state, { actor: who, ...entry });
}

// ---------------------------------------------------------------------------
// Student IDs are unique within an institution (the same ID may exist at
// another institution). Compared case-insensitively, ignoring spaces.
// ---------------------------------------------------------------------------
const normalizeStudentId = (value) => String(value || '').replace(/\s+/g, '').toUpperCase();
function studentIdTaken(institutionId, studentId, exceptUserId = null) {
  const wanted = normalizeStudentId(studentId);
  if (!institutionId || !wanted) return false;
  return db.state.users.some((u) => u.id !== exceptUserId && u.role === 'student' && u.institutionId === institutionId && normalizeStudentId(u.studentId) === wanted);
}
// A platform-assigned student ID that is free at the institution.
function generatedStudentId(institutionId) {
  let id;
  do id = `STU-${new Date().getFullYear()}-${crypto.randomInt(100000, 999999)}`;
  while (studentIdTaken(institutionId, id));
  return id;
}
const studentIdConflict = (inst) => ({
  error: `This student ID is already registered at ${inst?.name || 'this institution'}. If it is yours, contact your registrar.`,
  code: 'STUDENT_ID_TAKEN'
});

// When a student becomes linked to an institution, credentials that had none
// (e.g. drafts sent before the institution was chosen or approved) follow
// them, so that institution's registrars can review the drafts.
function attachUnaffiliatedCredentials(user) {
  if (!user.institutionId) return 0;
  let n = 0;
  for (const c of db.state.credentials) {
    if (c.studentUserId !== user.id || c.institutionId) continue;
    c.institutionId = user.institutionId;
    if (c.review && !c.review.studentInstitutionId) {
      c.review.studentInstitutionId = user.institutionId;
      if (c.review.status === 'awaiting_institution') c.review.status = 'pending';
    }
    n += 1;
  }
  return n;
}

function normalizeField(value, program) {
  return isKnownFieldId(value) ? value : resolveField(value || program).id;
}

// A new account's identifiers (Stage 5): a random pseudonymous DID and wallet
// address — nothing derived from the email or student ID, and no private key
// or recovery phrase. (Arguments kept for older call sites; they are unused.)
function uniqueDidFor() {
  let identity = newHolderIdentity();
  while (db.state.users.some((u) => u.did === identity.did)) identity = newHolderIdentity();
  return identity;
}

function headlineFor(user) {
  if (user.role === 'student') return `${resolveField(user.fieldOfStudy).label} student${user.university ? ` @ ${user.university}` : ''}`;
  if (user.role === 'recruiter') return `${user.jobTitle || 'Talent Acquisition'} at ${user.companyName}`;
  return `${user.departmentRole || 'Office of the Registrar'}${user.university ? ` — ${user.university}` : ''}`;
}

// ---------------------------------------------------------------------------
// System, taxonomy, realtime
// ---------------------------------------------------------------------------
app.get('/api/status', (_req, res) => {
  let soliditySource = '';
  // The contract actually deployed on the local Besu network (Stage 7).
  const solPath = path.join(PROJECT_ROOT, 'contracts', 'TrustTraceCredentialRegistry.sol');
  if (fs.existsSync(solPath)) soliditySource = fs.readFileSync(solPath, 'utf-8');
  res.json({
    ok: true,
    revision: currentRevision(),
    status: { ...db.getStatus(), issuingEnabled: issuingAvailable() },
    issuerDidDocument: getIssuerDIDDocument(),
    // Public view only: no staff ids or change history.
    logoRegistry: activeLogoRegistry().map(publicLogoRule),
    soliditySource,
    // Ledger entries include wallet addresses; registrars get them via /api/users.
    txLogs: []
  });
});

app.get('/api/taxonomy', (_req, res) => res.json(publicTaxonomy()));

// Booth mode (isolated demo only): this computer's current Wi-Fi address, so
// QR codes and phones use a link other devices can open. { lan: false } otherwise.
app.get('/api/network', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(lanInfo());
});

// Clients cache this so signatures can be checked with no network.
// Public key registry (Stage 5): every institution's DID document with its
// current and historical public keys, plus the legacy registrar key
// (verification only). Apps cache this to check signatures offline.
app.get('/api/did/registry', (_req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.json({ institutions: institutionDidDocuments(db.state), legacy: getIssuerDIDDocument(), fetchedAt: new Date().toISOString() });
});

// Live status of credentials read from an Offline QR. Answers only for an
// exact credential id + credential hash pair and says nothing about who holds
// it — so it can't be used to look people up or to probe for ids.
app.post('/api/verify/status', limits.verify, safeAsync(async (req, res) => {
  const items = Array.isArray(req.body?.credentials) ? req.body.credentials.slice(0, 10) : [];
  if (!items.length) return res.status(400).json({ error: 'Send the credentials to check (id and hash).' });
  const registry = keyRegistry(db.state);
  const results = await Promise.all(items.map(async (item) => {
    const id = String(item?.id || '').slice(0, 120);
    const bare = id.startsWith(CREDENTIAL_ID_PREFIX) ? id.slice(CREDENTIAL_ID_PREFIX.length) : id;
    const want = String(item?.hash || '').toLowerCase();
    const cred = db.state.credentials.find((c) => c.id === bare);
    if (!cred || !want || String(cred.credentialHash || '').toLowerCase() !== want) return { id, status: 'not_registered' };
    if (cred.isPublic === false || inConflict(cred)) return { id, status: 'withdrawn' };
    const keyStatus = isCredentialV2(cred.verifiableCredential) ? registry.get(cred.verifiableCredential.verificationMethod)?.entry.status || 'unknown' : 'legacy';
    const expired = isExpired(cred.verifiableCredential);
    // The blockchain status layer (Stage 7), checked by the backend — the
    // browser or app never talks to the chain. Omitted when it is off.
    const chain = await chainSummary(cred);
    const chainBad = chain?.status === 'registered' && (chain.onChainStatus !== 'active' || !chain.hashMatches || !chain.institutionMatches);
    return {
      id,
      status: 'registered',
      state: cred.state,
      valid: ['Locked', 'Anchored'].includes(cred.state) && keyStatus !== 'compromised' && !expired && !chainBad,
      revoked: cred.state === 'Revoked' || chain?.onChainStatus === 'revoked',
      expired,
      keyStatus,
      ...(chain ? { chain } : {})
    };
  }));
  res.json({ ok: true, checkedAt: new Date().toISOString(), results });
}));

app.get('/api/did/issuer', (_req, res) => {
  res.set('Cache-Control', 'public, max-age=3600');
  res.json({ didDocument: getIssuerDIDDocument(), fetchedAt: new Date().toISOString() });
});

app.get('/api/events', limits.sse, sseHandler);

// ---------------------------------------------------------------------------
// Authentication
// ---------------------------------------------------------------------------
app.get('/api/auth/providers', (_req, res) => {
  // demoLogin tells the hidden developer panel whether it needs a key; the
  // panel itself is never shown until the developer gesture is used.
  // setupHints: outside production, unconfigured providers are still shown
  // (disabled) with the setting to add, so a developer can see what's missing.
  res.json({
    ...publicProviderConfig(),
    setupHints: process.env.NODE_ENV !== 'production',
    demoLogin: DEMO_LOGIN_ENABLED,
    developerKeyRequired: !DEMO_LOGIN_ENABLED && developerKeyConfigured()
  });
});

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

// Sign-in failures all get the same answer, and cost the same password-hashing
// work, whether the email is unknown, has no password (Google-only or an
// unclaimed placeholder), or the password is wrong — so the form can't be used
// to find out which addresses have accounts.
const DUMMY_PASSWORD_HASH = hashPassword(crypto.randomBytes(16).toString('hex'));
const LOGIN_FAILED = {
  error: 'Incorrect email or password. If you have just signed up, open the link we emailed you first. If you signed up with Google, use Continue with Google.',
  code: 'INVALID_CREDENTIALS'
};

app.post('/api/auth/login', limits.login, optionalAuth, (req, res) => {
  const user = db.findUserByEmail(req.body.email);
  const { ok, needsUpgrade } = verifyPassword(req.body.password, user?.passwordHash || DUMMY_PASSWORD_HASH);
  if (!user || !user.passwordHash || !ok) return res.status(401).json(LOGIN_FAILED);
  if (user.isDemo && !demoAllowed(req)) return res.status(403).json({ error: 'Demo accounts are disabled on this server.' });
  if (needsUpgrade) {
    user.passwordHash = hashPassword(req.body.password);
    db.save(['users']);
  }
  res.json(authResponse(user, `Welcome back, ${user.name}.`, req));
});

// ---------------------------------------------------------------------------
// Developer mode: unlocked by the hidden gesture plus a key, or by signing in
// with a developer email. Grants one-tap access to the demo accounts.
// ---------------------------------------------------------------------------
const unlockAttempts = new Map();

app.post('/api/auth/developer/unlock', limits.demo, optionalAuth, (req, res) => {
  const ip = req.ip || 'unknown';
  const now = Date.now();
  const recent = (unlockAttempts.get(ip) || []).filter((t) => now - t < 15 * 60 * 1000);
  if (recent.length >= 6) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });

  const keyOk = checkDeveloperKey(req.body.key);
  const ok = keyOk || DEMO_LOGIN_ENABLED || hasDeveloperAccess(req);
  if (!ok) {
    unlockAttempts.set(ip, [...recent, now]);
    return res.status(401).json({ error: developerKeyConfigured() ? 'That developer key is not valid.' : 'Developer mode is not configured on this server.' });
  }
  unlockAttempts.delete(ip);
  const via = keyOk || hasDeveloperKeyAccess(req) ? 'key' : req.user?.email && isDeveloperEmail(req.user.email) ? 'email' : 'auto';
  if (keyOk) audit(req, { actor: { id: 'developer-mode', role: 'developer' }, action: 'developer.unlocked', target: { type: 'developer_mode', id: 'unlock' }, details: { manage: devManagementAllowed(via) } });
  res.json({ ok: true, developerToken: issueDeveloperToken(req.user?.email || 'developer-key', via), demoAccounts: demoAccountCards(), manage: devManagementAllowed(via) });
});

// ---------------------------------------------------------------------------
// Hidden demo accounts (isDemo) never receive email: their addresses may be
// real-looking domains nobody at the booth owns. The caller's response is the
// same either way, so this reveals nothing about which addresses exist.
function sendEmail(message) {
  const to = String(message?.to || '').trim().toLowerCase();
  if (db.state.users.some((u) => u.isDemo && String(u.email || '').toLowerCase() === to)) return Promise.resolve({ skipped: 'demo-account' });
  return deliverEmail(message);
}

// Stage 18 — demo account management in Developer Mode. ONLY in the isolated
// local demo (TRUSTTRACE_LOCAL_ONLY=true, never production) and ONLY with a
// developer token obtained with the developer KEY. Anything else gets 404, so
// the routes don't even appear to exist. Accounts made here are synthetic
// (reserved .test / .example / .invalid addresses), hidden (isDemo) and
// listed only in Developer Mode. Every action is audited.
// ---------------------------------------------------------------------------
const devManagementAllowed = (via) => via === 'key' && localOnlyMode() && !isProduction();
const DEV_ROLES = { admin: 'Registrar', recruiter: 'Recruiter', operator: 'Platform Operator' };
const SYNTHETIC_EMAIL = /^[^\s@]+@[^\s@]+\.(test|example|invalid)$/i;
const DEV_ACTOR = { id: 'developer-mode', role: 'developer' };
const newDemoPassword = () => `Demo-${crypto.randomBytes(12).toString('base64url')}`;

function requireDevManagement(req, res, next) {
  if (!devManagementAllowed(hasDeveloperKeyAccess(req) ? 'key' : 'none')) return res.status(404).json({ error: 'Not found.' });
  next();
}
function devAccountView(u) {
  const inst = u.institutionId ? findInstitution(db.state, u.institutionId) : null;
  return {
    id: u.id,
    role: u.role,
    roleLabel: DEV_ROLES[u.role] || u.role,
    name: u.name,
    email: u.email,
    institution: inst ? { id: inst.id, code: inst.code, name: inst.name } : null,
    companyName: u.companyName || '',
    jobTitle: u.jobTitle || '',
    departmentRole: u.departmentRole || '',
    accountStatus: u.accountStatus,
    createdAt: u.createdAt || null
  };
}
const demoAccountById = (id) => db.state.users.find((u) => u.id === id && u.isDemo);

app.get('/api/auth/developer/accounts', limits.demo, requireDevManagement, (_req, res) => {
  res.json({
    accounts: db.state.users.filter((u) => u.isDemo).map(devAccountView),
    institutions: (db.state.institutions || []).filter((i) => i.status === 'active').map((i) => ({ id: i.id, code: i.code, name: i.name }))
  });
});

// A new synthetic Registrar, Recruiter or Platform Operator (local demo only).
app.post('/api/auth/developer/accounts', limits.demo, requireDevManagement, (req, res) => {
  const role = String(req.body?.role || '');
  const name = cleanName(req.body?.name).slice(0, 80);
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!DEV_ROLES[role]) return res.status(400).json({ error: 'Choose Registrar, Recruiter or Platform Operator. Students sign up normally.', code: 'ROLE_NOT_ALLOWED' });
  if (name.length < 3) return res.status(400).json({ error: 'Give the account a name.' });
  if (!SYNTHETIC_EMAIL.test(email)) return res.status(400).json({ error: 'Demo accounts use a reserved, non-deliverable address ending in .test, .example or .invalid.', code: 'SYNTHETIC_EMAIL_REQUIRED' });
  if (db.findUserByEmail(email) || (db.state.pendingRegistrations || []).some((p) => p.email === email)) return res.status(409).json({ error: 'That email address is already used.' });
  let institution = null;
  if (role === 'admin') {
    institution = findInstitution(db.state, req.body?.institutionId);
    if (!institution || institution.status !== 'active') return res.status(400).json({ error: 'Choose the registrar\'s institution.' });
  }
  if (role === 'recruiter' && !cleanName(req.body?.companyName)) return res.status(400).json({ error: 'Give the recruiter\'s company name.' });
  const user = buildNewUser({ companyName: req.body?.companyName, jobTitle: req.body?.jobTitle, departmentRole: req.body?.departmentRole || (role === 'admin' ? 'Office of the Registrar' : '') }, { role, email, name, placement: institution ? { institution } : {} });
  const password = newDemoPassword();
  Object.assign(user, { isDemo: true, accountStatus: 'verified', passwordHash: hashPassword(password), shareCode: shareCodeFor(user.id), createdAt: new Date().toISOString(), headline: role === 'operator' ? 'Platform Operator · TrustTrace' : user.headline || '' });
  if (role !== 'admin') user.institutionId = null;
  db.state.users.unshift(user);
  audit(req, { actor: DEV_ACTOR, action: 'developer.demo_account_created', institutionId: user.institutionId, target: { type: 'user', id: user.id }, details: { role, email } });
  db.save(['users']);
  // The password is shown once, to the developer, and stored only as a hash.
  res.status(201).json({ ok: true, account: devAccountView(user), password, message: `${DEV_ROLES[role]} demo account created. Copy the password now — it is not shown again.` });
});

app.patch('/api/auth/developer/accounts/:id', limits.demo, requireDevManagement, (req, res) => {
  const user = demoAccountById(req.params.id);
  if (!user) return res.status(404).json({ error: 'No such demo account.' });
  const changes = {};
  if (req.body?.name !== undefined) {
    const name = cleanName(req.body.name).slice(0, 80);
    if (name.length < 3) return res.status(400).json({ error: 'Give the account a name.' });
    changes.name = name;
  }
  for (const k of ['companyName', 'jobTitle', 'departmentRole', 'headline']) if (typeof req.body?.[k] === 'string') changes[k] = cleanName(req.body[k]).slice(0, 100);
  if (!Object.keys(changes).length) return res.status(400).json({ error: 'Nothing to change.' });
  Object.assign(user, changes);
  audit(req, { actor: DEV_ACTOR, action: 'developer.demo_account_updated', institutionId: user.institutionId || null, target: { type: 'user', id: user.id }, details: { fields: Object.keys(changes) } });
  db.save(['users']);
  res.json({ ok: true, account: devAccountView(user), message: 'Demo account updated.' });
});

// New password (generated, shown once); every existing session of the account ends.
app.post('/api/auth/developer/accounts/:id/password', limits.demo, requireDevManagement, (req, res) => {
  const user = demoAccountById(req.params.id);
  if (!user) return res.status(404).json({ error: 'No such demo account.' });
  const password = newDemoPassword();
  user.passwordHash = hashPassword(password);
  user.sessions = [];
  audit(req, { actor: DEV_ACTOR, action: 'developer.demo_password_reset', institutionId: user.institutionId || null, target: { type: 'user', id: user.id } });
  db.save(['users']);
  res.json({ ok: true, account: devAccountView(user), password, message: 'New password set (shown once); the account was signed out everywhere.' });
});


function demoAccountCards() {
  return db.state.users
    .filter((u) => u.isDemo)
    .map((u) => ({ id: u.id, role: u.role, name: u.name, email: u.email, organisation: u.companyName || u.university || '' }));
}

app.get('/api/auth/developer/demo-accounts', optionalAuth, (req, res) => {
  if (!demoAllowed(req)) return res.status(403).json({ error: 'Developer mode is locked.' });
  res.json({ demoAccounts: demoAccountCards() });
});

app.post('/api/auth/demo-login', limits.demo, optionalAuth, (req, res) => {
  if (!demoAllowed(req)) return res.status(403).json({ error: 'Demo login is disabled on this server.' });
  const user = req.body.userId
    ? db.state.users.find((u) => u.isDemo && u.id === req.body.userId)
    : db.state.users.find((u) => u.isDemo && u.role === (req.body.role === 'admin' ? 'admin' : 'recruiter'));
  if (!user) return res.status(404).json({ error: 'That demo account does not exist.' });
  res.json(authResponse(user, `Signed in as ${user.name} (demo ${user.role === 'admin' ? 'registrar' : user.role}).`, req));
});

// Which institution a student or registrar belongs to at sign-up:
//   { institution }  – chosen from the registry (or an exact name match)
//   { request }      – "My institution is not listed": a request for the Platform Operator
//   { error }
function registrationInstitution(role, body) {
  if (!['student', 'admin'].includes(role)) return {};
  const chosenId = typeof body.institutionId === 'string' ? body.institutionId.trim() : '';
  if (chosenId) {
    const inst = findInstitution(db.state, chosenId);
    if (!inst || inst.status !== 'active') return { error: 'Choose your institution from the list.' };
    return { institution: inst };
  }
  const asked = body.institutionRequest && typeof body.institutionRequest === 'object' ? body.institutionRequest : null;
  if (asked) {
    const name = cleanName(asked.name);
    if (name.length < 3) return { error: 'Enter the full name of your institution.' };
    if (!INSTITUTION_CATEGORIES.includes(asked.category)) return { error: 'Choose whether your institution is IPTA or IPTS.' };
    const existing = matchInstitution(db.state, name);
    return existing ? { institution: existing } : { request: { name, category: asked.category } };
  }
  // Older app versions send only the institution name as text.
  const text = cleanName(body.university);
  if (!text) return { error: role === 'admin' ? 'Choose your institution.' : 'Choose your university.' };
  const inst = matchInstitution(db.state, text);
  if (inst) return { institution: inst };
  const category = INSTITUTION_CATEGORIES.includes(body.institutionCategory) ? body.institutionCategory : null;
  return { request: { name: text, category } };
}

// Files (or joins) a pending institution request for a new account.
function attachInstitutionRequest(user, request) {
  if (!request) return;
  const wanted = normalizeName(request.name);
  let record = db.state.institutionRequests.find((r) => r.status === 'pending' && normalizeName(r.name) === wanted);
  if (!record) {
    record = {
      id: `ireq-${crypto.randomUUID().slice(0, 12)}`,
      name: request.name,
      category: request.category,
      status: 'pending',
      requestedByUserId: user.id,
      requesterRole: user.role,
      createdAt: new Date().toISOString(),
      note: ''
    };
    db.state.institutionRequests.unshift(record);
  }
  user.pendingInstitutionRequestId = record.id;
}

function buildNewUser(body, { role, email, name, placement = {} }) {
  const assignedId =
    role === 'student'
      ? String(body.studentId || '').trim().slice(0, 40) || generatedStudentId(placement.institution?.id || null)
      : role === 'recruiter'
      ? (body.companyRegId || '').trim() || `CORP-${crypto.randomInt(1000, 9999)}`
      : `ADMIN-${crypto.randomInt(100, 999)}`;

  const { did, walletAddress } = uniqueDidFor();
  const user = {
    id: `user-${role}-${crypto.randomUUID().slice(0, 8)}`,
    name,
    email,
    role,
    authProviders: [],
    avatarUrl: '',
    studentId: assignedId,
    institutionId: placement.institution?.id || null,
    university: placement.institution?.name || placement.request?.name || '',
    fieldOfStudy: role === 'student' ? normalizeField(body.fieldOfStudy, body.program) : '',
    program: (body.program || '').trim(),
    companyName: (body.companyName || '').trim(),
    jobTitle: (body.jobTitle || '').trim(),
    companyWebsite: (body.companyWebsite || '').trim(),
    companyRegId: (body.companyRegId || '').trim(),
    departmentRole: (body.departmentRole || '').trim(),
    bio: '',
    location: '',
    visibleInTalentSearch: true,
    // Public identifiers only: no wallet private key or recovery phrase is stored.
    did,
    walletAddress,
    createdAt: new Date().toISOString()
  };
  if (requiresVerification(role)) {
    // Staff and recruiters start locked until a registrar approves them.
    user.accountStatus = ACCOUNT_STATUS.pending;
    user.verificationRequestedAt = user.createdAt;
    const proof = buildProofRecord(body.verificationProof);
    if (proof) user.verificationProof = proof;
  } else {
    user.accountStatus = ACCOUNT_STATUS.verified;
  }
  user.headline = headlineFor(user);
  return user;
}

// Public sign-up can only create students, recruiters and registrars; the
// Platform Operator role is never available here.
function validateRoleFields(role, body, email) {
  if (!['student', 'recruiter', 'admin'].includes(role)) return 'Choose a valid account type.';
  if (role === 'recruiter' && !(body.companyName || '').trim()) return 'Company name is required for recruiter accounts.';
  return checkStaffRegistration(role, email, body.verificationProof);
}

function welcomeMessage(user) {
  if (user.role === 'admin' && user.pendingInstitutionRequestId) {
    return 'Account created. The Platform Operator will review your institution and your registrar role — you will get access once both are approved.';
  }
  if (user.accountStatus === ACCOUNT_STATUS.pending) {
    return user.role === 'admin'
      ? 'Account created. Your institution will verify your registrar role — you will get access as soon as it is approved.'
      : 'Account created. The Platform Operator will verify your recruiter account — you will get access as soon as it is approved.';
  }
  if (user.pendingInstitutionRequestId) return `Welcome to TrustTrace, ${user.name}. Your institution was sent to the Platform Operator for approval.`;
  return `Welcome to TrustTrace, ${user.name}.`;
}

// Every email sign-up is confirmed by a link sent to the address (Stage 1
// closure). Whatever the address — brand new, already an account, or a
// placeholder a registrar issued credentials to — the answer is the same
// "we sent an email", so sign-up can't reveal which addresses have accounts.
// Without email delivery, email sign-up is refused for every address alike
// (Google sign-in still works: Google verifies the address itself).
const SIGNUP_NEEDS_EMAIL = {
  error: 'Signing up with an email address needs a confirmation email, and email delivery is not set up on this server. Use Continue with Google instead.',
  code: 'EMAIL_VERIFICATION_UNAVAILABLE'
};
const SIGNUP_EMAIL_FAILED = { error: 'We could not send the email. Please try again later.', code: 'EMAIL_VERIFICATION_UNAVAILABLE' };
// Offline (outbox) servers say so: nothing is sent to a real inbox there.
const signUpEmailSent = (email) =>
  emailTransport() === 'outbox'
    ? {
        verificationRequired: true,
        delivery: 'offline',
        message: `Offline demo: no email was sent to ${email}. The confirmation link was saved on this computer — open it with "node scripts/demo.mjs emails", then enter your password.`
      }
    : { verificationRequired: true, delivery: 'email', message: `We sent an email to ${email}. Open the link in it to finish creating your account.` };
// One hour by default (SIGNUP_TOKEN_TTL_SECONDS; at least 5 minutes in production).
const SIGNUP_TOKEN_TTL_MS = () => Math.max(isProduction() ? 300 : 1, Number(process.env.SIGNUP_TOKEN_TTL_SECONDS) || 60 * 60) * 1000;
const MAX_SIGNUP_ATTEMPTS = 5;
const MAX_PENDING_REGISTRATIONS = 2000;
// Never kept with a pending sign-up: the password is stored only as a hash.
const SIGNUP_BODY_OMIT = new Set(['password', 'confirmPassword', 'currentPassword', 'idToken', 'token']);

app.post('/api/auth/register', limits.register, async (req, res) => {
  const role = req.body.role || 'student';
  const name = (req.body.name || req.body.fullName || '').trim();
  const email = (req.body.email || '').trim().toLowerCase();
  const password = req.body.password || '';

  if (!name || !email || !password) return res.status(400).json({ error: 'Name, email and password are required.' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  const roleError = validateRoleFields(role, req.body, email);
  if (roleError) return res.status(400).json({ error: roleError });

  const existing = db.findUserByEmail(email);
  // The submitted details are validated the same way for every address, so a
  // bad field can't reveal whether the address is new or already in use.
  const chosen = registrationInstitution(role, req.body);
  if (chosen.error) return res.status(400).json({ error: chosen.error });
  // An address that is already in use — by an account, or by a placeholder a
  // registrar issued credentials to — gets the same answer either way, so
  // sign-up can't be used to find out which addresses have accounts:
  //   • with email delivery: 202 "we sent an email". The placeholder's owner
  //     gets a single-use claim link; an existing account's owner gets a notice.
  //   • without it: one generic refusal.
  // Nothing is ever linked or created without proof of the mailbox.
  if (!emailDeliveryAvailable()) return res.status(503).json(SIGNUP_NEEDS_EMAIL);
  const allowed = await consumeLimit(limits.signupEmail, req, res);
  if (!allowed) return;
  if (existing && !existing.pendingClaim) {
    try {
      await sendEmail({
        to: email,
        subject: 'Your TrustTrace account',
        text: `Someone tried to create a new TrustTrace account with this email address, which already has an account. Nothing has changed.\n\nIf it was you, sign in at ${publicAppUrl()} with your password, or with Continue with Google if you signed up with Google.\n\nIf it wasn't you, you can ignore this email.`
      });
    } catch {
      return res.status(503).json(SIGNUP_EMAIL_FAILED);
    }
    return res.status(202).json(signUpEmailSent(email));
  }

  // A registrar issued credentials to this email before anyone signed up. Typing
  // the address proves nothing, so the placeholder (and its credentials) is only
  // handed over after the owner opens a single-use link sent to that address —
  // or signs in with Google, which verifies the email itself.
  if (existing?.pendingClaim) {
    const token = crypto.randomBytes(32).toString('base64url');
    // Only a hash of the token is stored; the password is chosen when the link is opened.
    existing.claimVerification = {
      tokenHash: crypto.createHash('sha256').update(token).digest('hex'),
      requestedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + CLAIM_TOKEN_TTL_MS()).toISOString(),
      attempts: 0,
      fieldOfStudy: normalizeField(req.body.fieldOfStudy, req.body.program),
      program: (req.body.program || '').trim().slice(0, 160)
    };
    db.save(['users'], { notify: false });
    // The token travels in the URL fragment (#…), which browsers never send to
    // servers or in Referer headers; the app reads it and removes it at once.
    const link = `${publicAppUrl()}/#claimEmail=${encodeURIComponent(email)}&claimToken=${encodeURIComponent(token)}`;
    try {
      await sendEmail({
        to: email,
        subject: 'Confirm your TrustTrace account',
        text: `Credentials have been issued to this email address on TrustTrace.\n\nOpen this link within ${Math.round(CLAIM_TOKEN_TTL_MS() / 60000)} minutes to confirm it is yours and choose your password:\n${link}\n\nIf you didn't ask for this, ignore this email — nothing will change.`
      });
    } catch {
      delete existing.claimVerification;
      db.save(['users'], { notify: false });
      return res.status(503).json(SIGNUP_EMAIL_FAILED);
    }
    return res.status(202).json(signUpEmailSent(email));
  }

  // A new address: nothing is created yet. The sign-up waits (password hashed,
  // token hashed) until the link sent to the address is opened together with
  // the password chosen here — so an address can't be claimed by someone who
  // doesn't control its mailbox, and a link forwarded to someone else can't
  // finish a sign-up made with a password they don't know.
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  const body = Object.fromEntries(Object.entries(req.body || {}).filter(([k]) => !SIGNUP_BODY_OMIT.has(k)));
  // A newer sign-up for the same address replaces the older one (its link stops working).
  db.state.pendingRegistrations = db.state.pendingRegistrations.filter((p) => p.email !== email && Date.parse(p.expiresAt) > now);
  if (db.state.pendingRegistrations.length >= MAX_PENDING_REGISTRATIONS) db.state.pendingRegistrations.shift();
  const pending = {
    id: `preg-${crypto.randomUUID()}`,
    email,
    role,
    name,
    passwordHash: hashPassword(password),
    body,
    tokenHash: sha256Hex(token),
    attempts: 0,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + SIGNUP_TOKEN_TTL_MS()).toISOString()
  };
  db.state.pendingRegistrations.push(pending);
  db.save(['users'], { notify: false });
  try {
    await sendEmail({
      to: email,
      subject: 'Confirm your email to finish signing up for TrustTrace',
      text: `Someone (hopefully you) started creating a TrustTrace account with this email address.\n\nOpen this link within ${Math.round(SIGNUP_TOKEN_TTL_MS() / 60000)} minutes and enter the password you chose to finish:\n${publicAppUrl()}/#verifySignup=${encodeURIComponent(token)}\n\nIf it wasn't you, ignore this email — no account is created.`
    });
  } catch {
    db.state.pendingRegistrations = db.state.pendingRegistrations.filter((p) => p.id !== pending.id);
    db.save(['users'], { notify: false });
    return res.status(503).json(SIGNUP_EMAIL_FAILED);
  }
  res.status(202).json(signUpEmailSent(email));
});

// Finishes an email sign-up from the emailed link: the token proves the
// mailbox, the password proves it is the person who signed up. Single use,
// time-limited, and discarded after five wrong passwords. Signs the new
// account in.
app.post('/api/auth/register/confirm', limits.signupConfirm, (req, res) => {
  const token = typeof req.body?.token === 'string' ? req.body.token : '';
  const invalid = { error: 'This sign-up link is invalid or has already been used. Sign up again to get a new one.', code: 'SIGNUP_LINK_INVALID' };
  if (token.length < 20) return res.status(400).json(invalid);
  const hash = sha256Hex(token);
  const pending = db.state.pendingRegistrations.find((p) => p.tokenHash === hash);
  if (!pending) return res.status(400).json(invalid);
  const drop = () => {
    db.state.pendingRegistrations = db.state.pendingRegistrations.filter((p) => p.id !== pending.id);
    db.save(['users'], { notify: false });
  };
  if (Date.parse(pending.expiresAt) <= Date.now()) {
    drop();
    return res.status(410).json({ error: 'This sign-up link has expired. Sign up again to get a new one.', code: 'SIGNUP_LINK_EXPIRED' });
  }
  if (!verifyPassword(req.body?.password, pending.passwordHash).ok) {
    pending.attempts = (pending.attempts || 0) + 1;
    if (pending.attempts >= MAX_SIGNUP_ATTEMPTS) drop();
    else db.save(['users'], { notify: false });
    return res.status(401).json({ error: 'Enter the password you chose when you signed up.', code: 'SIGNUP_PASSWORD_INCORRECT' });
  }
  // Single use from here on, whatever happens next.
  drop();
  if (db.findUserByEmail(pending.email)) {
    return res.status(409).json({ error: 'This email address already has an account. Sign in instead.', code: 'EMAIL_UNAVAILABLE' });
  }
  // The registry may have changed since sign-up; check the institution again.
  const placement = registrationInstitution(pending.role, pending.body);
  if (placement.error) return res.status(400).json({ error: `${placement.error} Please sign up again.` });
  if (pending.role === 'student' && studentIdTaken(placement.institution?.id, pending.body.studentId)) {
    return res.status(409).json({ ...studentIdConflict(placement.institution), error: `${studentIdConflict(placement.institution).error} Please sign up again with your own student ID.` });
  }
  const user = buildNewUser(pending.body, { role: pending.role, email: pending.email, name: pending.name, placement });
  user.passwordHash = pending.passwordHash;
  user.emailVerifiedAt = new Date().toISOString();
  user.shareCode = shareCodeFor(user.id);
  attachInstitutionRequest(user, placement.request);
  db.state.users.unshift(user);
  audit(req, { actor: { id: user.id, role: user.role }, action: 'auth.signup_confirmed', institutionId: user.institutionId, target: { type: 'user', id: user.id }, details: { role: user.role, institutionRequested: Boolean(placement.request) } });
  db.save(['users', 'institutions']);
  res.json(authResponse(user, welcomeMessage(user), req));
});

// Completes a placeholder claim from the emailed link. The token is random,
// stored only as a hash, expires, is single-use, and is discarded after five
// wrong attempts. The password is chosen here, by whoever holds the link.
const CLAIM_TOKEN_TTL_MS = () => Math.max(1, Number(process.env.CLAIM_TOKEN_TTL_SECONDS || 30 * 60)) * 1000;
const MAX_CLAIM_ATTEMPTS = 5;

app.post('/api/auth/claim/verify', limits.claimVerify, (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const token = String(req.body?.token || '');
  const password = String(req.body?.password || '');
  const name = String(req.body?.name || '').trim().slice(0, 120);
  const invalid = () => res.status(400).json({ error: 'This verification link is invalid or has already been used. Register again to get a new link.', code: 'CLAIM_INVALID' });

  const user = db.findUserByEmail(email);
  const pending = user?.pendingClaim ? user.claimVerification : null;
  if (!pending || !token) return invalid();
  if (Date.parse(pending.expiresAt) <= Date.now()) {
    delete user.claimVerification;
    db.save(['users'], { notify: false });
    return res.status(410).json({ error: 'This verification link has expired. Register again to get a new one.', code: 'CLAIM_EXPIRED' });
  }
  const presented = Buffer.from(crypto.createHash('sha256').update(token).digest('hex'));
  const expected = Buffer.from(String(pending.tokenHash));
  if (presented.length !== expected.length || !crypto.timingSafeEqual(presented, expected)) {
    pending.attempts = (pending.attempts || 0) + 1;
    if (pending.attempts >= MAX_CLAIM_ATTEMPTS) delete user.claimVerification;
    db.save(['users'], { notify: false });
    return invalid();
  }
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });

  // Verified: the placeholder and its credentials now belong to the email's owner.
  Object.assign(user, {
    ...(name ? { name } : {}),
    passwordHash: hashPassword(password),
    fieldOfStudy: pending.fieldOfStudy || user.fieldOfStudy,
    program: pending.program || user.program || ''
  });
  delete user.claimVerification;
  delete user.pendingClaim;
  user.emailVerifiedAt = new Date().toISOString();
  user.headline = headlineFor(user);
  if (name) for (const c of db.state.credentials) if (c.studentUserId === user.id) c.studentName = user.name;
  audit(req, { actor: { id: user.id, role: user.role }, action: 'auth.placeholder_claimed', institutionId: user.institutionId, target: { type: 'user', id: user.id } });
  db.save(['users', 'credentials']);
  res.json(authResponse(user, 'Email confirmed — credentials issued to this address are now in your wallet.', req));
});

// Runs a rate limiter inside a handler; resolves false (after sending 429) when exceeded.
function consumeLimit(limiter, req, res) {
  return new Promise((resolve) => {
    limiter(req, res, () => resolve(true));
    if (res.headersSent) resolve(false);
  });
}

// Google sign-in. Identity tokens are verified on the server
// (signature, issuer, audience, expiry) — the client's word is never trusted.
//   • Known provider account          → signed in.
//   • Email matches a registrar pre-issued account nobody has claimed yet
//     → linked (the provider proves the email) and signed in.
//   • Email matches any other account  → refused with LINK_REQUIRED: the owner
//     signs in the usual way and links Google from their profile.
//     TrustTrace doesn't verify emails at sign-up (and lets users change
//     theirs), so silent email linking would let someone pre-register — or
//     switch to — a victim's address and share the victim's account.
//   • New person                      → { needsOnboarding } until the client
//     sends signup: true with a role and the same onboarding fields as email
//     sign-up. Recruiter and staff roles still wait for registrar approval.
const providerLabel = (p) => (p === 'google' ? 'Google' : String(p || 'sign-in provider'));
const providerMatch = (identity) => (u) => (u.authProviders || []).some((p) => p.provider === identity.provider && p.subject === identity.subject);

async function handleOAuth(req, res, verify) {
  let identity;
  try {
    identity = await verify(req.body.idToken);
  } catch (err) {
    return res.status(401).json({ error: err.message || 'Sign-in failed.' });
  }
  const label = providerLabel(identity.provider);

  let user = db.state.users.find(providerMatch(identity));
  if (user) {
    if (user.isDemo && !demoAllowed(req)) return res.status(403).json({ error: 'Demo accounts are disabled on this server.' });
    if (!user.avatarUrl && identity.picture) user.avatarUrl = identity.picture;
    return res.json(authResponse(user, `Signed in with ${label}.`, req));
  }

  if (!identity.email) return res.status(400).json({ error: `Your ${label} account did not share an email address.` });
  if (!identity.emailVerified) return res.status(400).json({ error: `Your ${label} email address is not verified.` });

  const existing = db.findUserByEmail(identity.email);
  if (existing) {
    if (existing.isDemo) return res.status(403).json({ error: 'That email belongs to a demo account.' });
    if (!existing.pendingClaim) {
      // Only reached with an email the provider has verified, so this only ever
      // tells someone about their own address. It still says nothing about how
      // that account signs in, and never links the two without the owner
      // signing in first.
      return res.status(409).json({
        error: `This email address is already used for a TrustTrace account. Sign in the way you usually do, then link ${label} in Profile → Security → Sign-in methods.`,
        code: 'LINK_REQUIRED',
        // The caller's own, provider-verified address (pre-fills the sign-in form).
        email: identity.email
      });
    }
    existing.authProviders = [...(existing.authProviders || []), { provider: identity.provider, subject: identity.subject, linkedAt: new Date().toISOString() }];
    if (existing.pendingClaim) delete existing.pendingClaim;
    delete existing.claimVerification;
    existing.emailVerifiedAt = new Date().toISOString();
    if (!existing.avatarUrl && identity.picture) existing.avatarUrl = identity.picture;
    db.save(['users']);
    return res.json(authResponse(existing, `Signed in with ${label}.`, req));
  }

  // New person: collect the role and onboarding fields first.
  const profile = { email: identity.email, name: (req.body.name || identity.name || '').trim() };
  if (!req.body.signup) return res.json({ needsOnboarding: true, provider: identity.provider, profile });

  const role = req.body.role;
  const roleError = validateRoleFields(role, req.body, identity.email);
  if (roleError) return res.status(400).json({ error: roleError, needsOnboarding: true, profile });

  const placement = registrationInstitution(role, req.body);
  if (placement.error) return res.status(400).json({ error: placement.error, needsOnboarding: true, profile });

  const name = profile.name || identity.email.split('@')[0];
  if (role === 'student' && studentIdTaken(placement.institution?.id, req.body.studentId)) {
    return res.status(409).json({ ...studentIdConflict(placement.institution), needsOnboarding: true, profile });
  }
  user = buildNewUser(req.body, { role, email: identity.email.toLowerCase(), name, placement });
  user.authProviders = [{ provider: identity.provider, subject: identity.subject, linkedAt: new Date().toISOString() }];
  user.avatarUrl = identity.picture || '';
  user.emailVerifiedAt = new Date().toISOString();
  user.shareCode = shareCodeFor(user.id);
  attachInstitutionRequest(user, placement.request);
  // Google verified the address; an unconfirmed email sign-up for it is dropped.
  db.state.pendingRegistrations = db.state.pendingRegistrations.filter((p) => p.email !== user.email);
  db.state.users.unshift(user);
  audit(req, { actor: { id: user.id, role: user.role }, action: 'auth.signup_google', institutionId: user.institutionId, target: { type: 'user', id: user.id }, details: { role: user.role } });
  db.save(['users', 'institutions']);
  res.json(authResponse(user, welcomeMessage(user), req));
}

// Link Google to the signed-in account. Proves ownership of both: the Google
// sign-in proves the Google account, and the account's current password proves
// the TrustTrace account (a stolen session alone must not be able to attach the
// thief's Google account and then use it to re-authenticate). A Google account
// that is already linked is never silently replaced: unlink it first.
async function handleLink(req, res, verify) {
  if (!req.user.passwordHash || !verifyPassword(req.body.currentPassword, req.user.passwordHash).ok) {
    return res.status(401).json(
      req.user.passwordHash
        ? { error: 'Enter your current password to link Google.', code: 'REAUTH_REQUIRED' }
        : { error: 'Google is already linked to this account. Set a password first if you want to switch to another Google account.', code: 'ALREADY_LINKED' }
    );
  }
  let identity;
  try {
    identity = await verify(req.body.idToken);
  } catch (err) {
    return res.status(401).json({ error: err.message || 'Could not verify that account.' });
  }
  const owner = db.state.users.find(providerMatch(identity));
  if (owner && owner.id !== req.user.id) {
    return res.status(409).json({ error: `That ${providerLabel(identity.provider)} account is already linked to another TrustTrace account.` });
  }
  const current = (req.user.authProviders || []).find((p) => p.provider === identity.provider);
  if (current && current.subject !== identity.subject) {
    return res.status(409).json({ error: `Another ${providerLabel(identity.provider)} account is already linked. Unlink it first.`, code: 'ALREADY_LINKED' });
  }
  if (!owner) {
    req.user.authProviders = [
      ...(req.user.authProviders || []).filter((p) => p.provider !== identity.provider),
      { provider: identity.provider, subject: identity.subject, linkedAt: new Date().toISOString() }
    ];
    audit(req, { action: 'auth.provider_linked', institutionId: req.user.institutionId, target: { type: 'user', id: req.user.id }, details: { provider: identity.provider } });
    db.save(['users']);
  }
  res.json({ ok: true, user: selfUser(req.user), message: `${providerLabel(identity.provider)} is now linked. You can use it to sign in.` });
}

app.post('/api/auth/oauth/google', limits.oauth, (req, res) => handleOAuth(req, res, verifyGoogleIdToken));
app.post('/api/auth/link/google', limits.oauth, requireAuth, (req, res) => handleLink(req, res, verifyGoogleIdToken));

// Unlinking a sign-in method needs fresh proof that it is the owner — the
// current password, or a Google sign-in from the last few minutes with the
// linked account — and never removes the last way to sign in.
app.delete('/api/auth/link/:provider', requireAuth, limits.password, async (req, res) => {
  const linked = (req.user.authProviders || []).some((p) => p.provider === req.params.provider);
  if (!linked) return res.status(404).json({ error: 'That sign-in method is not linked to your account.' });
  const remaining = (req.user.authProviders || []).filter((p) => p.provider !== req.params.provider);
  if (!req.user.passwordHash && remaining.length === 0) {
    return res.status(400).json({ error: 'Set a password first, or you would have no way to sign in.', code: 'LAST_SIGN_IN_METHOD' });
  }
  if (!(await reauthenticated(req.user, req.body))) {
    return res.status(401).json({ ...REAUTH_FAILED, error: 'Confirm it is you to unlink: enter your current password, or continue with Google.' });
  }
  req.user.authProviders = remaining;
  audit(req, { action: 'auth.provider_unlinked', institutionId: req.user.institutionId, target: { type: 'user', id: req.user.id }, details: { provider: req.params.provider } });
  db.save(['users']);
  res.json({ ok: true, user: selfUser(req.user), message: `${providerLabel(req.params.provider)} unlinked.` });
});

app.get('/api/auth/me', requireAuth, (req, res) => res.json({ user: selfUser(req.user) }));

// Swaps a refresh token for a new access token (and a rotated refresh token).
app.post('/api/auth/refresh', limits.refresh, (req, res) => {
  const parsed = parseRefreshToken(req.body?.refreshToken);
  const user = parsed && db.findUserById(parsed.userId);
  const tokens = user && rotateSession(user, parsed);
  if (!tokens) return res.status(401).json({ error: 'Your session expired. Please sign in again.', code: 'SESSION_EXPIRED' });
  if (user.isDemo && !demoAllowed(req)) {
    revokeSession(user, parsed.sessionId);
    db.save(['users'], { notify: false });
    return res.status(401).json({ error: 'Demo sessions have ended.', code: 'SESSION_EXPIRED' });
  }
  db.save(['users'], { notify: false });
  res.json({ ...tokens, user: selfUser(user) });
});

app.post('/api/auth/logout', optionalAuth, (req, res) => {
  const parsed = parseRefreshToken(req.body?.refreshToken);
  const user = req.user || (parsed && db.findUserById(parsed.userId));
  const sessionId = parsed?.sessionId || req.sessionId;
  if (user && sessionId && (!parsed || parsed.userId === user.id)) {
    revokeSession(user, sessionId);
    db.save(['users'], { notify: false });
  }
  res.json({ ok: true });
});

// Pending (or declined) staff can add or replace their proof document.
app.post('/api/auth/verification-proof', requireAuth, limits.upload, (req, res) => {
  const user = req.user;
  if (!requiresVerification(user.role)) return res.status(400).json({ error: 'Only recruiter and university accounts need verification.' });
  if (isActive(user)) return res.status(400).json({ error: 'Your account is already verified.' });
  const error = validateProof(req.body.verificationProof) || (!req.body.verificationProof?.dataUrl && 'Attach your staff or corporate ID.');
  if (error) return res.status(400).json({ error });
  user.verificationProof = buildProofRecord(req.body.verificationProof);
  user.accountStatus = ACCOUNT_STATUS.pending;
  user.verificationRequestedAt = new Date().toISOString();
  user.verificationNote = '';
  db.save(['users']);
  res.json({ user: selfUser(user), message: 'Document submitted. A registrar will review it shortly.' });
});

// Which profile fields each role may edit, with max lengths. Anything else in the
// body (e.g. a student's empty `companyName` from a shared form) is ignored.
const PROFILE_FIELD_LIMITS = { name: 120, headline: 120, bio: 600, location: 120, university: 160, program: 160, companyName: 160, jobTitle: 120, companyWebsite: 200, departmentRole: 120 };
// Institutions are no longer typed freely: students choose one from the
// registry (institutionId below) and a registrar's institution is assigned
// when their account is approved, so it can't be changed from the profile.
const PROFILE_FIELDS_BY_ROLE = {
  student: ['name', 'headline', 'bio', 'location', 'program'],
  recruiter: ['name', 'headline', 'bio', 'location', 'companyName', 'jobTitle', 'companyWebsite'],
  admin: ['name', 'headline', 'bio', 'location', 'departmentRole'],
  operator: ['name', 'headline', 'bio', 'location']
};

app.put('/api/auth/profile/:userId', ...requireSelfOrInstitutionRegistrar('userId'), (req, res) => {
  const user = db.findUserById(req.params.userId);
  if (!user) return res.status(404).json({ error: 'User not found.' });
  const body = req.body && typeof req.body === 'object' ? req.body : {};

  // 1. Validate everything first, so a rejected request never half-changes the account.
  const updates = {};
  for (const key of PROFILE_FIELDS_BY_ROLE[user.role] || ['name']) {
    if (body[key] === undefined || body[key] === null) continue;
    if (typeof body[key] !== 'string') return res.status(400).json({ error: `${key} must be text.` });
    const value = body[key].trim();
    if (value.length > PROFILE_FIELD_LIMITS[key]) return res.status(400).json({ error: `${key} is too long (max ${PROFILE_FIELD_LIMITS[key]} characters).` });
    updates[key] = value;
  }
  if (updates.name !== undefined && !updates.name) return res.status(400).json({ error: 'Name cannot be empty.' });
  if (updates.companyWebsite && !/^(https?:\/\/)?[^\s/$.?#].[^\s]*$/i.test(updates.companyWebsite)) {
    return res.status(400).json({ error: 'Enter a valid company website.' });
  }
  if (user.role === 'student' && body.visibleInTalentSearch !== undefined) updates.visibleInTalentSearch = Boolean(body.visibleInTalentSearch);

  // A student moving to another registered institution (only the student themselves).
  let newInstitution;
  if (user.role === 'student' && typeof body.institutionId === 'string' && body.institutionId && body.institutionId !== user.institutionId) {
    if (req.user.id !== user.id) return res.status(403).json({ error: 'Only the student can change their institution.' });
    newInstitution = findInstitution(db.state, body.institutionId);
    if (!newInstitution || newInstitution.status !== 'active') return res.status(400).json({ error: 'Choose your institution from the list.' });
  }
  // Older app versions send the institution as text. The current institution
  // (by name or acronym) is accepted unchanged; a student may switch to another
  // registered institution by its exact name; anything else is refused.
  if (typeof body.university === 'string' && body.university.trim() && !newInstitution && ['student', 'admin'].includes(user.role)) {
    const current = institutionOf(user);
    const typed = matchInstitution(db.state, body.university, { includeInactive: true });
    const unchanged = current ? typed?.id === current.id : normalizeName(body.university) === normalizeName(user.university);
    if (!unchanged) {
      if (user.role === 'student' && req.user.id === user.id && typed && typed.status === 'active') newInstitution = typed;
      else return res.status(400).json({ error: user.role === 'admin' ? 'Your institution is assigned when your registrar account is approved.' : 'Choose your institution from the list.' });
    }
  }

  // Moving to another institution: the student ID must be free there.
  if (newInstitution && studentIdTaken(newInstitution.id, user.studentId, user.id)) {
    return res.status(409).json(studentIdConflict(newInstitution));
  }

  let avatarUrl;
  if (body.avatarUrl !== undefined) {
    avatarUrl = typeof body.avatarUrl === 'string' ? body.avatarUrl : '';
    if (avatarUrl && !/^data:image\/(png|jpe?g|webp);base64,/.test(avatarUrl) && !/^https:\/\//.test(avatarUrl)) {
      return res.status(400).json({ error: 'Profile photo must be a PNG, JPEG or WebP image.' });
    }
    if (avatarUrl.startsWith('data:') && Buffer.byteLength(avatarUrl) > MAX_AVATAR_BYTES) {
      return res.status(413).json({ error: 'Profile photo is too large (max 600 KB).' });
    }
  }

  // The sign-in email never changes here — not for the account owner, and not
  // for a registrar or anyone else. Owners change it with POST
  // /api/auth/email-change, which re-authenticates them and only switches once
  // the new address is confirmed.
  if (typeof body.email === 'string' && body.email.trim().toLowerCase() !== user.email) {
    return res.status(req.user.id === user.id ? 400 : 403).json(
      req.user.id === user.id
        ? { error: 'Change your email from Settings → Security, with a confirmation link.', code: 'EMAIL_CHANGE_NEEDS_CONFIRMATION' }
        : { error: "Only the account owner can change their email address.", code: 'OWNER_ONLY' }
    );
  }

  // 2. Apply.
  Object.assign(user, updates);
  if (newInstitution) {
    const previousInstitutionId = user.institutionId || null;
    user.institutionId = newInstitution.id;
    user.university = newInstitution.name;
    delete user.pendingInstitutionRequestId;
    // Credentials issued under the previous institution stay with it; only
    // ones that had no institution (e.g. waiting drafts) follow the student.
    attachUnaffiliatedCredentials(user);
    audit(req, { action: 'user.institution_changed', institutionId: newInstitution.id, target: { type: 'user', id: user.id }, details: { from: previousInstitutionId, to: newInstitution.id } });
  }
  if (body.fieldOfStudy !== undefined && user.role === 'student') user.fieldOfStudy = normalizeField(body.fieldOfStudy, user.program);
  if (avatarUrl !== undefined) user.avatarUrl = avatarUrl;
  if (body.headline === undefined && (body.fieldOfStudy !== undefined || newInstitution || updates.jobTitle !== undefined)) {
    user.headline = headlineFor(user);
  }
  if (updates.name) {
    for (const c of db.state.credentials) if (c.studentUserId === user.id) c.studentName = user.name;
  }

  db.save(updates.name ? ['users', 'credentials'] : ['users']);
  res.json({ user: req.user.id === user.id ? selfUser(user) : publicUser(user), message: 'Profile saved.' });
});

app.put('/api/auth/password', requireAuth, limits.password, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  if (!newPassword || String(newPassword).length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters.' });
  const hadPassword = Boolean(req.user.passwordHash);
  if (hadPassword && !verifyPassword(currentPassword, req.user.passwordHash).ok) {
    return res.status(401).json({ error: 'Current password is incorrect.' });
  }
  // A Google-only account sets its first password only after signing in with
  // Google again; otherwise a stolen session could add a password and use it to
  // change the account's email.
  if (!hadPassword && !(await freshLinkedGoogle(req.user, req.body?.idToken))) {
    return res.status(401).json({ error: 'Confirm it is you with Google to set a password.', code: 'REAUTH_REQUIRED' });
  }
  req.user.passwordHash = hashPassword(newPassword);
  // Other devices must sign in again with the new password.
  if (hadPassword) revokeOtherSessions(req.user, req.sessionId);
  audit(req, { action: hadPassword ? 'auth.password_changed' : 'auth.password_set', institutionId: req.user.institutionId, target: { type: 'user', id: req.user.id } });
  db.save(['users']);
  res.json({ ok: true, message: hadPassword ? 'Password updated. Other devices have been signed out.' : 'Password set. You can now also sign in with your email.' });
});

// ---------------------------------------------------------------------------
// Re-authentication for sensitive account changes (email, first password,
// linking). A session alone is not enough: the owner must also prove it is
// them right now — with the account's password, or by signing in again with
// the Google account already linked to it (a token issued in the last few
// minutes).
// ---------------------------------------------------------------------------
const REAUTH_MAX_AGE_S = 10 * 60;

async function freshLinkedGoogle(user, idToken) {
  if (!idToken) return false;
  try {
    const identity = await verifyGoogleIdToken(idToken);
    const linked = (user.authProviders || []).some((p) => p.provider === identity.provider && p.subject === identity.subject);
    return linked && identity.issuedAt > 0 && Date.now() / 1000 - identity.issuedAt <= REAUTH_MAX_AGE_S;
  } catch {
    return false;
  }
}

async function reauthenticated(user, body = {}) {
  if (user.passwordHash && body.currentPassword !== undefined && verifyPassword(body.currentPassword, user.passwordHash).ok) return true;
  return freshLinkedGoogle(user, body.idToken);
}

const REAUTH_FAILED = {
  error: 'Confirm it is you: enter your current password, or continue with Google if you signed up with Google.',
  code: 'REAUTH_REQUIRED'
};

// ---------------------------------------------------------------------------
// Changing the sign-in email. Only the account owner can, after
// re-authenticating. The new address gets a single-use, time-limited link; the
// old address stays the sign-in email until that link is opened. Whether the
// new address is already used elsewhere is never revealed: the answer, the
// stored pending change and the work done are the same — an address in use
// gets a notice (with no link) instead of a confirmation link, so that change
// can never complete.
// ---------------------------------------------------------------------------
// One hour by default (EMAIL_CHANGE_TOKEN_TTL_SECONDS; at least 60 seconds in production).
const EMAIL_CHANGE_TTL_MS = () => Math.max(isProduction() ? 60 : 1, Number(process.env.EMAIL_CHANGE_TOKEN_TTL_SECONDS) || 60 * 60) * 1000;
const emailChangeSent = (email, current) => ({
  ok: true,
  pendingEmail: email,
  message: `If ${email} can be used, we've sent it a confirmation link. Your sign-in email stays ${current} until the link is opened.`
});

app.post('/api/auth/email-change', requireAuth, limits.emailChange, async (req, res) => {
  const user = req.user;
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email address.' });
  if (email === user.email) return res.status(400).json({ error: 'That is already your email address.' });
  if (!emailDeliveryAvailable()) {
    return res.status(503).json({ error: 'Email changes need a confirmation email, and email delivery is not set up on this server.', code: 'EMAIL_VERIFICATION_UNAVAILABLE' });
  }
  if (!(await reauthenticated(user, req.body))) return res.status(401).json(REAUTH_FAILED);

  const inUse = Boolean(db.findUserByEmail(email));
  const token = crypto.randomBytes(32).toString('base64url');
  const ttl = EMAIL_CHANGE_TTL_MS();
  // A new request replaces any earlier one, so older links stop working.
  user.pendingEmailChange = {
    email,
    // The (re-authenticated) session that asked for the change: it is the one
    // kept signed in when the change completes.
    sessionId: req.sessionId || null,
    tokenHash: sha256Hex(token),
    requestedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + ttl).toISOString()
  };
  // No addresses in the log, and nothing that says whether the new one is in use.
  audit(req, { action: 'auth.email_change_requested', institutionId: user.institutionId, target: { type: 'user', id: user.id } });
  db.save(['users'], { notify: false });
  const minutes = Math.round(ttl / 60000);
  try {
    if (inUse) {
      await sendEmail({
        to: email,
        subject: 'TrustTrace: email address not changed',
        text: `Someone asked to use this email address for another TrustTrace account. It already belongs to an account, so nothing has changed.\n\nIf it wasn't you, you can ignore this email.`
      });
    } else {
      await sendEmail({
        to: email,
        subject: 'Confirm your new TrustTrace email address',
        text: `You asked to change your TrustTrace sign-in email to this address.\n\nOpen this link within ${minutes} minutes to confirm it:\n${publicAppUrl()}/#confirmEmail=${encodeURIComponent(token)}\n\nUntil then, your current email keeps working. If you didn't ask for this, ignore this email — nothing will change.`
      });
    }
  } catch {
    delete user.pendingEmailChange;
    db.save(['users'], { notify: false });
    return res.status(503).json({ error: 'We could not send the confirmation email, so your email address was not changed. Please try again later.', code: 'EMAIL_VERIFICATION_UNAVAILABLE' });
  }
  res.status(202).json({ ...emailChangeSent(email, user.email), user: selfUser(user) });
});

// Opened from the emailed link (possibly on another device, signed out): the
// token alone proves control of the new mailbox.
app.post('/api/auth/email-change/confirm', limits.emailChangeConfirm, (req, res) => {
  const token = typeof req.body?.token === 'string' ? req.body.token : '';
  const invalid = { error: 'This confirmation link is invalid or has already been used.', code: 'EMAIL_CHANGE_INVALID' };
  if (token.length < 20) return res.status(400).json(invalid);
  const hash = sha256Hex(token);
  const user = db.state.users.find((u) => u.pendingEmailChange?.tokenHash === hash);
  if (!user) return res.status(400).json(invalid);
  const pending = user.pendingEmailChange;
  if (Date.parse(pending.expiresAt) <= Date.now()) {
    delete user.pendingEmailChange;
    db.save(['users'], { notify: false });
    return res.status(410).json({ error: 'This confirmation link has expired. Request the change again from Settings → Security.', code: 'EMAIL_CHANGE_EXPIRED' });
  }
  // Single use: the pending change is consumed whatever happens next.
  delete user.pendingEmailChange;
  const other = db.findUserByEmail(pending.email);
  if (other && other.id !== user.id) {
    db.save(['users'], { notify: false });
    return res.status(409).json({ error: "This address can't be used any more. Your email address was not changed.", code: 'EMAIL_UNAVAILABLE' });
  }
  const previous = user.email;
  user.email = pending.email;
  user.emailVerifiedAt = new Date().toISOString();
  // Every other session (and its refresh token) ends now. Access tokens are
  // bound to their session, so those stop working at once rather than at
  // expiry. The session that requested the change — after re-authenticating —
  // stays signed in; if it has since ended, every session is closed.
  const keep = pending.sessionId && (user.sessions || []).some((x) => x.id === pending.sessionId) ? pending.sessionId : null;
  revokeOtherSessions(user, keep);
  audit(req, { actor: { id: user.id, role: user.role }, action: 'auth.email_changed', institutionId: user.institutionId, target: { type: 'user', id: user.id }, details: { otherSessionsEnded: true } });
  db.save(['users']);
  // Tell the old address (best effort): this is how an owner would notice a
  // change they didn't make.
  sendEmail({
    to: previous,
    subject: 'Your TrustTrace email address was changed',
    text: `The sign-in email of your TrustTrace account was changed from this address to ${pending.email}.\n\nIf you didn't do this, contact your institution's registrar or the TrustTrace Platform Operator.`
  }).catch(() => {});
  res.json({
    ok: true,
    message: `Your email address is now ${pending.email}. ${keep ? 'Other devices have been signed out.' : 'Sign in again with your new email address.'}`
  });
});

app.delete('/api/auth/email-change', requireAuth, (req, res) => {
  delete req.user.pendingEmailChange;
  db.save(['users'], { notify: false });
  res.json({ ok: true, user: selfUser(req.user), message: 'Email change cancelled.' });
});

app.delete('/api/auth/account/:userId', ...requireSelfOrInstitutionRegistrar('userId'), (req, res) => {
  const idx = db.state.users.findIndex((u) => u.id === req.params.userId);
  if (idx === -1) return res.status(404).json({ error: 'Account not found.' });
  const deleted = db.state.users[idx];
  const owned = db.state.credentials.filter((c) => c.studentUserId === deleted.id);
  // A registrar can't erase a student while one of their certificates is with
  // the Platform Operator (the owner can always erase their own account).
  if (req.user.id !== deleted.id && owned.some((c) => c.review?.status === 'conflict')) {
    return res.status(409).json({ ...UNDER_OPERATOR_REVIEW, error: 'One of this student’s certificates is with the Platform Operator for a final decision; the account can’t be deleted until it is resolved.' });
  }

  db.state.credentials = db.state.credentials.filter((c) => c.studentUserId !== deleted.id);
  db.state.users.splice(idx, 1);
  for (const list of Object.values(db.state.recruiterShortlists)) {
    const i = list.findIndex((e) => e.studentUserId === deleted.id);
    if (i >= 0) list.splice(i, 1);
  }
  delete db.state.recruiterShortlists[deleted.id];

  audit(req, {
    action: 'account.deleted',
    institutionId: deleted.institutionId || null,
    target: { type: 'user', id: deleted.id },
    details: { role: deleted.role, byOwner: req.user.id === deleted.id, credentialsRemoved: owned.length }
  });
  logTx({
    event: 'CredentialBurnedPDPA (Account Erasure)',
    method: 'burnAndReleaseHash(uint256[])',
    tokenId: 0,
    holderSoul: deleted.walletAddress,
    ipfsCid: 'UNPINNED_PDPA_ERASURE',
    credentialHash: `RELEASED_${owned.length}_HASHES`
  });
  db.save(['users', 'credentials']);
  res.json({ ok: true, wipedCredentialsCount: owned.length, message: `Account deleted along with ${owned.length} credential(s).` });
});

// Wallet-key sign-in has been removed: the stored keys were derivable from an
// account's email and ID, so anyone could use them to sign in as someone else.
// The route stays only to give old app versions a clear answer; it never
// creates a session.
app.post('/api/wallet/recover', limits.walletRecover, (_req, res) => {
  res.status(410).json({
    error: 'Wallet recovery sign-in has been removed for security. Sign in with your email and password, or with Google.',
    code: 'WALLET_RECOVERY_REMOVED'
  });
});

// ---------------------------------------------------------------------------
// Users, talent search, shortlists
// ---------------------------------------------------------------------------
// A request that sent a token we can't accept must hear about it, so the
// client can refresh rather than quietly continue as a signed-out visitor.
const rejectStaleToken = (req, res, next) => {
  if (!req.user && (req.headers.authorization || '').startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Your session expired. Please sign in again.', code: 'SESSION_EXPIRED' });
  }
  next();
};

// Dashboard data, shaped by who is asking:
//   anonymous / pending accounts → nothing but their own record
//   student   → their own record and credentials
//   recruiter → their shortlist, with recruiter-level profiles of those students
//   registrar → students, credentials, account requests and ledger entries of their own institution
//   operator  → their own record (institution data comes from /api/operator/overview)
app.get('/api/users', optionalAuth, rejectStaleToken, (req, res) => {
  const viewer = req.user && isActive(req.user) ? req.user : null;
  const showDemo = Boolean(viewer?.isDemo) || demoAllowed(req);
  const data = {
    revision: currentRevision(),
    students: [],
    allUsers: [],
    me: req.user ? selfUser(req.user) : null,
    accessRequests: [],
    logoRegistry: [],
    recruiterShortlists: {},
    credentials: [],
    txLogs: []
  };
  if (!viewer) return res.json(data);
  const activeStudent = (u) => u?.role === 'student' && !u.pendingClaim && isActive(u) && (showDemo || !u.isDemo);
  const shareable = (c) => c.isPublic !== false && c.state !== 'Draft';

  if (viewer.role === 'student') {
    data.credentials = db.state.credentials.filter((c) => c.studentUserId === viewer.id).map(ownerCredential);
  } else if (viewer.role === 'recruiter') {
    const shortlist = db.state.recruiterShortlists[viewer.id] || [];
    // Only students who still appear in talent search: hiding withdraws
    // what a recruiter can see through their shortlist.
    const ids = new Set(
      shortlist.map((e) => e.studentUserId).filter((id) => db.findUserById(id)?.visibleInTalentSearch !== false)
    );
    data.recruiterShortlists = { [viewer.id]: shortlist };
    data.students = db.state.users.filter((u) => ids.has(u.id) && activeStudent(u)).map(recruiterProfile);
    data.credentials = db.state.credentials.filter((c) => ids.has(c.studentUserId) && shareable(c)).map((c) => recruiterCredential(viewer, c));
  } else if (viewer.role === 'admin') {
    data.logoRegistry = activeLogoRegistry();
    data.accessRequests = accessRequestsFor(viewer);
    if (viewer.institutionId) {
      const mine = (u) => u.institutionId === viewer.institutionId;
      data.students = db.state.users.filter((u) => u.role === 'student' && !u.pendingClaim && mine(u)).map(publicUser);
      data.allUsers = db.state.users.filter((u) => mine(u) && !u.pendingClaim && (isActive(u) || u.role === 'student')).map(publicUser);
      // Their institution's credentials, plus certificates their institution
      // reviews as the event organiser (and nothing else of those students).
      const own = db.state.credentials.filter((c) => c.institutionId === viewer.institutionId);
      const organised = db.state.credentials.filter((c) => c.institutionId !== viewer.institutionId && reviewOf(db.state, c)?.organiserInstitutionId === viewer.institutionId);
      data.credentials = [...own, ...organised].map((c) => registrarCredentialView(viewer, c));
      const hashes = new Set(own.map((c) => c.credentialHash));
      data.txLogs = db.state.txLogs.filter((t) => hashes.has(t.credentialHash)).slice(0, 50);
    }
  }
  res.json(data);
});

// Talent search for approved recruiters. Filtering happens here, so the
// browser never receives the full student list, and only students who chose
// to appear in search are returned.
app.get('/api/recruiter/search', requireRole('recruiter'), limits.search, (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase().slice(0, 100);
  const family = String(req.query.field || 'ALL');
  const minScore = Math.max(0, Math.min(100, Number(req.query.minScore) || 0));
  const showDemo = Boolean(req.user.isDemo) || demoAllowed(req);
  const results = [];
  for (const stu of db.state.users) {
    if (stu.role !== 'student' || stu.pendingClaim || !isActive(stu) || stu.visibleInTalentSearch === false) continue;
    if (stu.isDemo && !showDemo) continue;
    const creds = db.state.credentials.filter((c) => c.studentUserId === stu.id && c.isPublic !== false && c.state === 'Locked');
    const avg = creds.length ? Math.round(creds.reduce((sum, c) => sum + (Number(c.masteryScore) || 88), 0) / creds.length) : 0;
    const field = resolveField(stu.fieldOfStudy || stu.program);
    if (q) {
      const text = `${stu.name} ${institutionOf(stu)?.name || stu.university || ''} ${field.label} ${stu.headline || ''}`.toLowerCase();
      if (!text.includes(q)) continue;
    }
    if (family !== 'ALL' && field.familyId !== family) continue;
    if (creds.length > 0 && avg < minScore) continue;
    results.push({ stu, creds });
    if (results.length >= 50) break;
  }
  res.json({
    ok: true,
    students: results.map((r) => recruiterProfile(r.stu)),
    credentials: results.flatMap((r) => r.creds.map((c) => recruiterCredential(req.user, c))),
    limited: results.length >= 50
  });
});

app.patch('/api/users/:userId/talent-visibility', ...requireSelfOrInstitutionRegistrar('userId'), (req, res) => {
  const user = db.findUserById(req.params.userId);
  if (!user) return res.status(404).json({ error: 'Student account not found.' });
  user.visibleInTalentSearch = Boolean(req.body.visibleInTalentSearch);
  db.save(['users']);
  res.json({
    ok: true,
    user: publicUser(user),
    message: user.visibleInTalentSearch ? 'Your profile is visible in recruiter search.' : 'Your profile is hidden from recruiter search. Shared links and QR codes still work.'
  });
});

// A recruiter's shortlist is private to that recruiter.
const recruiterOnly = [requireRole('recruiter'), (req, res, next) => {
  if (req.user.id !== req.params.recruiterId) return res.status(403).json({ error: 'That shortlist belongs to another recruiter.' });
  next();
}];

app.get('/api/recruiter/:recruiterId/shortlist', ...recruiterOnly, (req, res) => {
  res.json({ ok: true, shortlist: db.state.recruiterShortlists[req.params.recruiterId] || [] });
});

app.post('/api/recruiter/:recruiterId/shortlist', ...recruiterOnly, (req, res) => {
  const { studentUserId, status = 'Shortlisted', notes = '' } = req.body;
  if (!studentUserId) return res.status(400).json({ error: 'studentUserId is required.' });
  const target = db.findUserById(studentUserId);
  // Only students who chose to appear in talent search can be shortlisted, so
  // a guessed or leaked id gives a recruiter nothing a student didn't share.
  if (!target || target.role !== 'student' || target.pendingClaim || !isActive(target) || target.visibleInTalentSearch === false) {
    return res.status(404).json({ error: 'Student not found.' });
  }
  const list = (db.state.recruiterShortlists[req.params.recruiterId] ||= []);
  const now = new Date().toISOString();
  const existing = list.find((i) => i.studentUserId === studentUserId);
  if (existing) Object.assign(existing, { status, ...(notes ? { notes } : {}), updatedAt: now });
  else list.unshift({ studentUserId, status, notes, savedAt: now, updatedAt: now });
  db.save(['shortlists']);
  res.json({ ok: true, shortlist: list, message: `Candidate saved (${status}).` });
});

app.patch('/api/recruiter/:recruiterId/shortlist/:studentUserId', ...recruiterOnly, (req, res) => {
  const item = (db.state.recruiterShortlists[req.params.recruiterId] || []).find((i) => i.studentUserId === req.params.studentUserId);
  if (!item) return res.status(404).json({ error: 'Candidate is not on your shortlist.' });
  if (req.body.status) item.status = req.body.status;
  if (req.body.notes !== undefined) item.notes = req.body.notes;
  item.updatedAt = new Date().toISOString();
  db.save(['shortlists']);
  res.json({ ok: true, shortlist: db.state.recruiterShortlists[req.params.recruiterId], message: `Status updated to ${item.status}.` });
});

app.delete('/api/recruiter/:recruiterId/shortlist/:studentUserId', ...recruiterOnly, (req, res) => {
  const list = db.state.recruiterShortlists[req.params.recruiterId] || [];
  db.state.recruiterShortlists[req.params.recruiterId] = list.filter((i) => i.studentUserId !== req.params.studentUserId);
  db.save(['shortlists']);
  res.json({ ok: true, shortlist: db.state.recruiterShortlists[req.params.recruiterId], message: 'Candidate removed from your shortlist.' });
});

// ---------------------------------------------------------------------------
// Account verification queue (admin)
// ---------------------------------------------------------------------------
// Account requests a reviewer may see and decide:
//   recruiter requests          → only the Platform Operator (recruiters belong to
//                                 no institution, so no registrar may vouch for them)
//   registrar requests          → registrars of that same institution, or the Platform Operator
//   registrars whose institution is still a pending request → only the Platform Operator,
//                                 through the institution request (it has no registrars yet)
function canReviewAccount(reviewer, target) {
  if (!target || !requiresVerification(target.role) || target.id === reviewer.id) return false;
  if (reviewer.role === 'operator') return true;
  if (!isActiveRegistrar(reviewer)) return false;
  if (target.role === 'recruiter') return false;
  return target.role === 'admin' && sameInstitution(reviewer, target);
}

// A registrar asking about a recruiter request is told plainly that it is the
// Platform Operator's decision (403), rather than "not found".
function operatorOnlyRefusal(reviewer, target, res) {
  if (target?.role === 'recruiter' && reviewer.role !== 'operator') {
    res.status(403).json({ error: 'Only the Platform Operator can review recruiter accounts.', code: 'OPERATOR_ONLY' });
    return true;
  }
  return false;
}

function accessRequestsFor(reviewer) {
  return db.state.users
    .filter((u) => (u.accountStatus === ACCOUNT_STATUS.pending || u.accountStatus === ACCOUNT_STATUS.rejected) && canReviewAccount(reviewer, u))
    .map((u) => ({
      ...publicUser(u),
      institution: publicInstitution(institutionOf(u)),
      pendingInstitutionRequest: pendingInstitutionRequestOf(u),
      verification: verificationSummary(u)
    }))
    .sort((a, b) => String(b.verification.submittedAt).localeCompare(String(a.verification.submittedAt)));
}

const requireReviewer = requireRole('admin', 'operator');

app.get('/api/admin/access-requests', requireReviewer, (req, res) => res.json({ requests: accessRequestsFor(req.user) }));

app.get('/api/admin/access-requests/:userId/proof', requireReviewer, (req, res) => {
  const user = db.findUserById(req.params.userId);
  if (operatorOnlyRefusal(req.user, user, res)) return;
  if (!canReviewAccount(req.user, user)) return res.status(404).json({ error: 'Account request not found.' });
  if (!user.verificationProof) return res.status(404).json({ error: 'No document was uploaded for this account.' });
  res.json({ proof: user.verificationProof });
});

app.post('/api/admin/access-requests/:userId/decision', requireReviewer, (req, res) => {
  const user = db.findUserById(req.params.userId);
  if (user?.id === req.user.id) return res.status(400).json({ error: 'You cannot review your own account.' });
  if (operatorOnlyRefusal(req.user, user, res)) return;
  if (!canReviewAccount(req.user, user)) return res.status(404).json({ error: 'Account request not found.' });
  const approve = req.body.decision === 'approve';
  if (approve && user.role === 'admin' && !institutionOf(user)) {
    return res.status(409).json({ error: 'Approve this registrar\'s institution first (Institution Requests).' });
  }
  user.accountStatus = approve ? ACCOUNT_STATUS.verified : ACCOUNT_STATUS.rejected;
  user.verificationReviewedAt = new Date().toISOString();
  user.verificationReviewedBy = req.user.id;
  user.verificationNote = String(req.body.note || '').trim().slice(0, 300);
  // The document is only needed for the review.
  if (approve) delete user.verificationProof;
  audit(req, {
    action: approve ? 'account.approved' : 'account.rejected',
    institutionId: user.institutionId || null,
    target: { type: 'user', id: user.id },
    decision: approve ? 'approve' : 'reject',
    reason: user.verificationNote || null,
    details: { role: user.role }
  });
  db.save(['users']);
  res.json({ ok: true, requests: accessRequestsFor(req.user), message: approve ? `${user.name} is now verified.` : `${user.name}'s request was declined.` });
});

// ---------------------------------------------------------------------------
// Institution registry: public list for sign-up, and Platform Operator tools.
// ---------------------------------------------------------------------------
app.get('/api/institutions', (req, res) => {
  const category = String(req.query.category || '').toUpperCase();
  const list = db.state.institutions
    .filter((i) => i.status === 'active' && (!category || i.category === category))
    .map(publicInstitution)
    .sort((a, b) => a.name.localeCompare(b.name));
  res.json({ institutions: list, categories: INSTITUTION_CATEGORIES });
});

// A signed-in student or registrar without an institution can ask for one to be added.
app.post('/api/institutions/requests', requireAuth, limits.institutionRequest, (req, res) => {
  const user = req.user;
  if (!['student', 'admin'].includes(user.role)) return res.status(403).json({ error: 'Only students and university staff can request an institution.' });
  if (user.institutionId) return res.status(400).json({ error: 'Your account is already linked to an institution.' });
  const placement = registrationInstitution(user.role, { institutionRequest: req.body });
  if (placement.error) return res.status(400).json({ error: placement.error });
  if (placement.institution) {
    if (user.role === 'student') {
      if (studentIdTaken(placement.institution.id, user.studentId, user.id)) return res.status(409).json(studentIdConflict(placement.institution));
      user.institutionId = placement.institution.id;
      user.university = placement.institution.name;
      delete user.pendingInstitutionRequestId;
      attachUnaffiliatedCredentials(user);
      audit(req, { action: 'user.institution_linked', institutionId: placement.institution.id, target: { type: 'user', id: user.id }, details: { via: 'matched existing institution' } });
      db.save(['users', 'credentials']);
      return res.json({ ok: true, user: selfUser(user), message: `${placement.institution.name} is already registered; your account is now linked to it.` });
    }
    return res.status(409).json({ error: `${placement.institution.name} is already registered. Ask its registrar, or the Platform Operator, to link your account.` });
  }
  attachInstitutionRequest(user, placement.request);
  if (!user.university) user.university = placement.request.name;
  audit(req, { action: 'institution_request.submitted', target: { type: 'institution_request', id: user.pendingInstitutionRequestId }, details: { name: placement.request.name, category: placement.request.category || null } });
  db.save(['users', 'institutions']);
  res.json({ ok: true, user: selfUser(user), message: 'Your institution request was sent to the Platform Operator.' });
});

const requireOperator = requireRole('operator');

function operatorOverview() {
  const users = db.state.users;
  const counts = (instId, role) => users.filter((u) => u.institutionId === instId && u.role === role && !u.pendingClaim).length;
  const institutions = db.state.institutions
    .map((i) => ({
      ...publicInstitution(i),
      createdAt: i.createdAt,
      updatedAt: i.updatedAt || null,
      previousNames: i.nameHistory?.map((h) => h.name) || [],
      previousCodes: i.codeHistory?.map((h) => h.code) || [],
      registrars: counts(i.id, 'admin'),
      activeRegistrars: users.filter((u) => u.institutionId === i.id && isActiveRegistrar(u)).length,
      students: counts(i.id, 'student')
    }))
    .sort((a, b) => a.code.localeCompare(b.code));
  const requests = db.state.institutionRequests
    .map((r) => {
      const requesters = users.filter((u) => u.pendingInstitutionRequestId === r.id || u.id === r.requestedByUserId);
      return {
        ...r,
        institution: publicInstitution(findInstitution(db.state, r.institutionId)),
        requesters: requesters.map((u) => ({ id: u.id, name: u.name, role: u.role, email: u.email, accountStatus: u.accountStatus }))
      };
    })
    .sort((a, b) => (b.status === 'pending') - (a.status === 'pending') || String(b.createdAt).localeCompare(String(a.createdAt)));
  // Accounts the migration (or a request) left without an institution.
  const unlinked = users
    .filter((u) => ['student', 'admin'].includes(u.role) && !u.institutionId && !u.pendingClaim && !u.pendingInstitutionRequestId)
    .map((u) => ({ id: u.id, name: u.name, role: u.role, email: u.email, university: u.university || '', accountStatus: u.accountStatus }));
  return {
    institutions,
    requests,
    accessRequests: accessRequestsFor({ role: 'operator', id: null }),
    unlinked,
    reviews: { escalated: db.state.credentials.filter((c) => c.review?.status === 'conflict').length }
  };
}

app.get('/api/operator/overview', requireOperator, (_req, res) => res.json(operatorOverview()));

// Another institution already using this name (or a former name) or acronym.
function institutionClash(name, acronym, exceptId = null) {
  const n = normalizeName(name);
  const a = normalizeName(acronym);
  return db.state.institutions.find((i) => {
    if (i.id === exceptId) return false;
    const names = [i.name, ...(i.aliases || []), ...(i.nameHistory || []).map((h) => h.name)].map(normalizeName);
    return (n && (names.includes(n) || normalizeName(i.acronym) === n)) || (a && (normalizeName(i.acronym) === a || names.includes(a)));
  });
}
// Every code an institution has ever had: codes are never reused.
const allInstitutionCodes = () => new Set(db.state.institutions.flatMap((i) => [i.code, ...(i.codeHistory || []).map((h) => h.code)]));

app.post('/api/operator/institutions', requireOperator, (req, res) => {
  const category = String(req.body.category || '').toUpperCase();
  if (!INSTITUTION_CATEGORIES.includes(category)) return res.status(400).json({ error: 'Choose IPTA or IPTS.' });
  const clash = institutionClash(req.body.name, req.body.acronym);
  if (clash) return res.status(409).json({ error: `That name or acronym is already used by ${clash.name} (${clash.code}).`, code: 'DUPLICATE_INSTITUTION' });
  try {
    const inst = createInstitution(db.state, { name: req.body.name, acronym: req.body.acronym, category, createdBy: req.user.id });
    audit(req, { action: 'institution.created', institutionId: inst.id, target: { type: 'institution', id: inst.id }, reason: req.body.reason || null, details: { code: inst.code, name: inst.name, acronym: inst.acronym, category } });
    db.save(['institutions']);
    res.json({ ok: true, institution: publicInstitution(inst), ...operatorOverview(), message: `${inst.name} added as ${inst.code}.` });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
});

// Update an institution: name (former names are kept, so old records still
// match), acronym, category, code (old codes are retired, never reused) and
// active status. Institutions are never deleted.
app.patch('/api/operator/institutions/:id', requireOperator, (req, res) => {
  const inst = findInstitution(db.state, req.params.id);
  if (!inst) return res.status(404).json({ error: 'Institution not found.' });
  const body = req.body || {};
  const changes = {};
  const now = new Date().toISOString();

  if (body.status !== undefined) {
    if (!['active', 'inactive'].includes(body.status)) return res.status(400).json({ error: 'Status must be active or inactive.' });
    if (body.status !== inst.status) changes.status = { from: inst.status, to: body.status };
  }
  if (typeof body.name === 'string' && cleanName(body.name) !== inst.name) {
    const name = cleanName(body.name);
    if (name.length < 3) return res.status(400).json({ error: 'Enter the institution’s full name.' });
    const clash = institutionClash(name, '', inst.id);
    if (clash) return res.status(409).json({ error: `That name is already used by ${clash.name} (${clash.code}).`, code: 'DUPLICATE_INSTITUTION' });
    changes.name = { from: inst.name, to: name };
  }
  if (typeof body.acronym === 'string' && cleanName(body.acronym).slice(0, 20) !== (inst.acronym || '')) {
    const acronym = cleanName(body.acronym).slice(0, 20);
    const clash = acronym && institutionClash('', acronym, inst.id);
    if (clash) return res.status(409).json({ error: `That acronym is already used by ${clash.name} (${clash.code}).`, code: 'DUPLICATE_INSTITUTION' });
    changes.acronym = { from: inst.acronym || '', to: acronym };
  }
  if (body.category !== undefined) {
    const category = String(body.category).toUpperCase();
    if (!INSTITUTION_CATEGORIES.includes(category)) return res.status(400).json({ error: 'Choose IPTA or IPTS.' });
    if (category !== inst.category) changes.category = { from: inst.category, to: category };
  }
  if (typeof body.code === 'string' && body.code.trim().toUpperCase() !== inst.code) {
    const code = body.code.trim().toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9-]{2,19}$/.test(code)) return res.status(400).json({ error: 'Codes are 3–20 letters, digits or dashes.' });
    if (allInstitutionCodes().has(code)) return res.status(409).json({ error: `The code ${code} is in use or was used before; codes are never reused.`, code: 'DUPLICATE_CODE' });
    changes.code = { from: inst.code, to: code };
  }
  if (!Object.keys(changes).length) return res.json({ ok: true, ...operatorOverview(), message: 'Nothing changed.' });

  if (changes.name) {
    (inst.nameHistory ||= []).push({ name: inst.name, until: now, by: req.user.id });
    // Records that still carry the old name keep matching this institution.
    inst.aliases = [...new Set([...(inst.aliases || []), inst.name])];
    inst.name = changes.name.to;
  }
  if (changes.code) {
    (inst.codeHistory ||= []).push({ code: inst.code, until: now, by: req.user.id });
    inst.code = changes.code.to;
  }
  if (changes.acronym) inst.acronym = changes.acronym.to;
  if (changes.category) inst.category = changes.category.to;
  if (changes.status) inst.status = changes.status.to;
  inst.updatedAt = now;
  inst.updatedBy = req.user.id;
  audit(req, {
    action: changes.status && Object.keys(changes).length === 1 ? (changes.status.to === 'active' ? 'institution.activated' : 'institution.deactivated') : 'institution.updated',
    institutionId: inst.id,
    target: { type: 'institution', id: inst.id },
    reason: body.reason || null,
    details: { changes }
  });
  db.save(['institutions']);
  res.json({ ok: true, ...operatorOverview(), message: changes.status && Object.keys(changes).length === 1 ? `${inst.name} is now ${inst.status}.` : `${inst.name} updated.` });
});

app.post('/api/operator/institution-requests/:id/decision', requireOperator, (req, res) => {
  const request = db.state.institutionRequests.find((r) => r.id === req.params.id);
  if (!request) return res.status(404).json({ error: 'Institution request not found.' });
  if (request.status !== 'pending') return res.status(409).json({ error: `This request was already ${request.status}.` });
  const approve = req.body.decision === 'approve';
  const note = String(req.body.note || req.body.reason || '').trim().slice(0, 300);
  if (!approve && note.length < 3) return res.status(400).json({ error: 'Give a reason for rejecting the request (it is shown to the requester and recorded).', code: 'REASON_REQUIRED' });
  const now = new Date().toISOString();
  const waiting = db.state.users.filter((u) => u.pendingInstitutionRequestId === request.id);

  if (!approve) {
    Object.assign(request, { status: 'rejected', reviewedAt: now, reviewedBy: req.user.id, note });
    for (const u of waiting) {
      delete u.pendingInstitutionRequestId;
      if (u.role === 'admin' && u.accountStatus !== ACCOUNT_STATUS.verified) {
        u.accountStatus = ACCOUNT_STATUS.rejected;
        u.verificationNote = request.note || 'Your institution was not approved.';
        u.verificationReviewedAt = now;
        u.verificationReviewedBy = req.user.id;
      }
    }
    audit(req, { action: 'institution_request.rejected', target: { type: 'institution_request', id: request.id }, decision: 'reject', reason: note, details: { name: request.name, requesters: waiting.length } });
    db.save(['users', 'institutions']);
    return res.json({ ok: true, ...operatorOverview(), message: `Request for ${request.name} rejected.` });
  }

  // Approve: create the institution with a new code — or attach to an existing
  // registry entry when the request duplicates one.
  let inst;
  if (req.body.existingInstitutionId) {
    inst = findInstitution(db.state, req.body.existingInstitutionId);
    if (!inst) return res.status(404).json({ error: 'Institution not found.' });
  } else {
    const category = String(req.body.category || request.category || '').toUpperCase();
    if (!INSTITUTION_CATEGORIES.includes(category)) return res.status(400).json({ error: 'Choose IPTA or IPTS before approving.' });
    const clash = institutionClash(req.body.name || request.name, req.body.acronym);
    if (clash) return res.status(409).json({ error: `${clash.name} (${clash.code}) is already in the registry. Approve the request as that institution instead.`, code: 'DUPLICATE_INSTITUTION', existingInstitutionId: clash.id });
    try {
      inst = createInstitution(db.state, {
        name: req.body.name || request.name,
        acronym: req.body.acronym,
        category,
        createdBy: req.user.id,
        requestId: request.id
      });
    } catch (err) {
      return res.status(err.status || 400).json({ error: err.message });
    }
  }
  Object.assign(request, { status: 'approved', reviewedAt: now, reviewedBy: req.user.id, institutionId: inst.id, note });

  // Everyone who asked for it is linked; their credentials follow them. A
  // student whose ID is already used at that institution is left unlinked
  // (listed under Unlinked Accounts) rather than creating a duplicate.
  const approveRegistrar = req.body.approveRequester !== false;
  const skipped = [];
  for (const u of waiting) {
    delete u.pendingInstitutionRequestId;
    if (u.role === 'student' && studentIdTaken(inst.id, u.studentId, u.id)) {
      skipped.push(u.id);
      continue;
    }
    u.institutionId = inst.id;
    u.university = inst.name;
    if (u.role === 'admin' && approveRegistrar && u.accountStatus !== ACCOUNT_STATUS.verified) {
      // The institution's first registrar(s), approved by the Platform Operator.
      u.accountStatus = ACCOUNT_STATUS.verified;
      u.verificationReviewedAt = now;
      u.verificationReviewedBy = req.user.id;
      delete u.verificationProof;
    }
    attachUnaffiliatedCredentials(u);
  }
  audit(req, {
    action: 'institution_request.approved',
    institutionId: inst.id,
    target: { type: 'institution_request', id: request.id },
    decision: 'approve',
    reason: note || null,
    details: { institutionCode: inst.code, linked: waiting.length - skipped.length, skippedDuplicateStudentId: skipped.length }
  });
  db.save(['users', 'credentials', 'institutions']);
  res.json({
    ok: true,
    institution: publicInstitution(inst),
    ...operatorOverview(),
    message: `${inst.name} approved as ${inst.code}.${skipped.length ? ` ${skipped.length} student account(s) were not linked because their student ID is already used there — see Unlinked Accounts.` : ''}`
  });
});

// Links an account left without an institution (e.g. by the migration) to the registry.
app.post('/api/operator/users/:userId/institution', requireOperator, (req, res) => {
  const user = db.findUserById(req.params.userId);
  if (!user || !['student', 'admin'].includes(user.role)) return res.status(404).json({ error: 'Account not found.' });
  if (user.institutionId) return res.status(409).json({ error: 'This account is already linked to an institution.' });
  const inst = findInstitution(db.state, req.body.institutionId);
  if (!inst || inst.status !== 'active') return res.status(400).json({ error: 'Choose an active institution.' });
  if (user.role === 'student' && studentIdTaken(inst.id, user.studentId, user.id)) return res.status(409).json(studentIdConflict(inst));
  user.institutionId = inst.id;
  attachUnaffiliatedCredentials(user);
  audit(req, { action: 'user.institution_linked', institutionId: inst.id, target: { type: 'user', id: user.id }, reason: req.body.reason || null, details: { via: 'platform operator', role: user.role } });
  db.save(['users', 'credentials']);
  res.json({ ok: true, ...operatorOverview(), message: `${user.name} is now linked to ${inst.name}. Their original institution text was kept.` });
});

// ---------------------------------------------------------------------------
// Shared logo & stamp registry. Shared by every institution (an event can
// involve several), so any approved registrar may add, change or remove an
// entry; each change records who made it and when, and removal only marks an
// entry removed. Entries are reference information for registrars: no part of
// certificate verification reads them, so they cannot make a certificate pass.
// No files are uploaded here; only the validated fields below are stored, and
// any institution id, file name or other field a client sends is ignored.
// ---------------------------------------------------------------------------
function validLogoRule(body, existing = {}) {
  const name = body.name !== undefined ? cleanName(body.name).slice(0, 120) : existing.name;
  const issuerEntity = body.issuerEntity !== undefined ? cleanName(body.issuerEntity).slice(0, 120) : existing.issuerEntity || 'University Registrar Office';
  const ruleType = body.ruleType !== undefined ? cleanName(body.ruleType).slice(0, 80) : existing.ruleType || 'Official Stamp & Signature Match';
  const threshold = body.minConfidenceThreshold !== undefined ? Number(body.minConfidenceThreshold) : existing.minConfidenceThreshold ?? 80;
  if (!name || name.length < 2) return { error: 'Give the entry a name (at least 2 characters).' };
  if (!issuerEntity) return { error: 'Name the issuing body.' };
  if (ruleType.length < 3) return { error: 'Describe what the entry checks (e.g. "Official Stamp & Signature Match").' };
  if (!Number.isFinite(threshold) || threshold < 50 || threshold > 100) return { error: 'Minimum confidence must be between 50 and 100.' };
  return { value: { name, issuerEntity, ruleType, minConfidenceThreshold: Math.round(threshold) } };
}
// What the public status endpoint shows (no staff ids, no history).
const publicLogoRule = (r) => ({ id: r.id, name: r.name, issuerEntity: r.issuerEntity, ruleType: r.ruleType, minConfidenceThreshold: r.minConfidenceThreshold, active: r.active !== false && !r.removedAt, updatedAt: r.updatedAt });
const activeLogoRegistry = () => db.state.logoRegistry.filter((r) => !r.removedAt);
const requireActiveRegistrar = [requireRole('admin')];

app.post('/api/admin/logo-registry', ...requireActiveRegistrar, (req, res) => {
  const checked = validLogoRule(req.body || {});
  if (checked.error) return res.status(400).json({ error: checked.error });
  const now = new Date().toISOString();
  const rule = { id: `reg-${crypto.randomUUID().slice(0, 12)}`, ...checked.value, active: true, createdAt: now, createdBy: req.user.id, createdByInstitutionId: req.user.institutionId || null, updatedAt: now, updatedBy: req.user.id, history: [] };
  db.state.logoRegistry.push(rule);
  audit(req, { action: 'logo_registry.created', institutionId: req.user.institutionId, target: { type: 'logo_rule', id: rule.id }, details: checked.value });
  db.save(['registry']);
  res.json({ ok: true, logoRegistry: activeLogoRegistry(), message: 'Registry rule added.' });
});

app.patch('/api/admin/logo-registry/:id', ...requireActiveRegistrar, (req, res) => {
  const rule = db.state.logoRegistry.find((r) => r.id === req.params.id && !r.removedAt);
  if (!rule) return res.status(404).json({ error: 'Rule not found.' });
  const before = { name: rule.name, issuerEntity: rule.issuerEntity, ruleType: rule.ruleType, minConfidenceThreshold: rule.minConfidenceThreshold, active: rule.active !== false };
  const checked = validLogoRule(req.body || {}, rule);
  if (checked.error) return res.status(400).json({ error: checked.error });
  const after = { ...checked.value, active: req.body.active !== undefined ? Boolean(req.body.active) : before.active };
  const changed = Object.keys(after).filter((k) => after[k] !== before[k]);
  if (!changed.length) return res.json({ ok: true, logoRegistry: activeLogoRegistry() });
  const now = new Date().toISOString();
  (rule.history ||= []).push({ at: now, by: req.user.id, institutionId: req.user.institutionId || null, before });
  Object.assign(rule, after, { updatedAt: now, updatedBy: req.user.id });
  audit(req, {
    action: changed.length === 1 && changed[0] === 'active' ? (after.active ? 'logo_registry.activated' : 'logo_registry.deactivated') : 'logo_registry.updated',
    institutionId: req.user.institutionId,
    target: { type: 'logo_rule', id: rule.id },
    details: { changed, before: Object.fromEntries(changed.map((k) => [k, before[k]])), after: Object.fromEntries(changed.map((k) => [k, after[k]])) }
  });
  db.save(['registry']);
  res.json({ ok: true, logoRegistry: activeLogoRegistry() });
});

// Removal keeps the entry (marked removed) and its history.
app.delete('/api/admin/logo-registry/:id', ...requireActiveRegistrar, (req, res) => {
  const rule = db.state.logoRegistry.find((r) => r.id === req.params.id && !r.removedAt);
  if (!rule) return res.status(404).json({ error: 'Rule not found.' });
  const now = new Date().toISOString();
  Object.assign(rule, { active: false, removedAt: now, removedBy: req.user.id, updatedAt: now, updatedBy: req.user.id });
  audit(req, { action: 'logo_registry.removed', institutionId: req.user.institutionId, target: { type: 'logo_rule', id: rule.id }, reason: req.body?.reason || null, details: { name: rule.name } });
  db.save(['registry']);
  res.json({ ok: true, logoRegistry: activeLogoRegistry(), message: 'Registry rule removed (kept in the history).' });
});

// ---------------------------------------------------------------------------
// Certificate scanning. The verdict travels back to the client as a sealed
// (HMAC-signed) scan token and is handed in at issuance, so a client can't
// submit its own verdict. Being stateless, it survives server restarts,
// sleeping free-tier hosts and serverless instances — the old in-memory
// 30-minute cache made "Add to wallet" fail after a coffee break.
// ---------------------------------------------------------------------------
const SCAN_TOKEN_TTL_S = 24 * 60 * 60;

// `original` (the stored file's reference) is sealed encrypted: the client
// carries it to issuance but cannot read or change it.
function sealScan(userId, result, original = null) {
  const { metrics, ...tamper } = result.forensics.tamper || {};
  return sealPayload(
    { userId, extracted: result.extracted, forensics: { ...result.forensics, tamper }, ...(original ? { original: sealPrivatePayload(original, SCAN_TOKEN_TTL_S) } : {}) },
    SCAN_TOKEN_TTL_S
  );
}


const sha256OfBytes = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

// Keeps the uploaded file, unmodified and encrypted, so it can become the
// credential's original. Returns the reference to seal into the scan, null
// when original storage is turned off, or throws when storage fails.
async function storeOriginalUpload({ buffer, checked, subject, uploader, fileHash }) {
  const store = originalStore();
  if (!store.enabled) return null;
  const saved = await store.save(buffer, { ownerId: subject.id });
  return {
    objectId: saved.objectId,
    ownerId: subject.id,
    fileName: checked.fileName,
    mimeType: checked.type.mime,
    declaredMimeType: checked.declaredMime,
    size: buffer.length,
    sha256: String(fileHash).replace(/^0x/, ''),
    uploadedAt: new Date().toISOString(),
    uploadedBy: uploader.id
  };
}

// Earlier credentials registered with the same file or certificate number.
function registryCheckFor(subject) {
  return async ({ fileHash, certificateNumber }) => {
    const sameFile = db.state.credentials.filter((c) => c.fileHash === fileHash);
    const number = certificateNumber && certificateNumber.length >= 5 ? certificateNumber.toUpperCase() : '';
    return {
      sameFileOtherAccount: sameFile.some((c) => c.studentUserId !== subject.id),
      sameFileThisAccount: sameFile.some((c) => c.studentUserId === subject.id),
      numberOtherAccount: Boolean(number) && db.state.credentials.some((c) => c.studentUserId !== subject.id && c.aiForensics?.certificateNumber === number)
    };
  };
}

async function handleVerifyUpload(req, res) {
  try {
    const { fileBase64, fileName, mimeType, clientPixelMetrics, clientOcrText, studentUserId } = req.body;
    if (!fileBase64) return res.status(400).json({ error: 'Choose a certificate file to upload.' });
    // Registrars may scan on behalf of a student of their own institution; everyone else is checked against their own name.
    let subject = req.user;
    if (req.user.role === 'admin' && studentUserId) {
      const student = db.findUserById(studentUserId);
      if (!student || student.role !== 'student' || !sameInstitution(req.user, student)) {
        return res.status(403).json({ error: 'You can only scan certificates for students of your own institution.' });
      }
      subject = student;
    }
    // The file is checked by its contents (magic bytes), type and size before
    // anything reads it; the declared type is only accepted when it agrees.
    const base64 = String(fileBase64).includes(',') ? String(fileBase64).split(',')[1] : String(fileBase64);
    const buffer = Buffer.from(base64, 'base64');
    const checked = validateOriginalUpload({ buffer, declaredMime: mimeType, fileName });
    if (!checked.ok) return res.status(checked.status).json({ error: checked.error, code: checked.code });
    const result = await analyzeCertificateUpload({
      fileBase64: base64,
      fileName,
      mimeType: checked.type.mime,
      studentName: subject.name,
      studentId: subject.studentId,
      studentUniversity: subject.university,
      studentField: subject.fieldOfStudy || subject.program,
      clientPixelMetrics,
      clientOcrText,
      registryCheck: registryCheckFor(subject)
    });
    // Only certificates that can still be added to a wallet are kept.
    let original = null;
    if (result.forensics.passed) {
      try {
        original = await storeOriginalUpload({ buffer, checked, subject, uploader: req.user, fileHash: result.forensics.fileHash });
      } catch (err) {
        console.error(`[originals] Could not store an uploaded original (${err.code || 'error'}).`);
        return res.status(503).json({ error: 'The certificate could not be stored securely just now. Please try again in a moment.', code: 'ORIGINAL_STORAGE_UNAVAILABLE' });
      }
    }
    const scanToken = sealScan(subject.id, result, original);
    res.json({ ok: true, scanId: scanToken, scanToken, ...result, originalStored: Boolean(original) });
  } catch (err) {
    res.status(400).json({ error: err.message || 'Could not analyze this file.' });
  }
}

// Fields the student changed after the scan read them. Small fixes (case,
// punctuation) are fine; a different title, issuer, date or result is a claim
// the scan never saw, so a registrar has to confirm it.
function editedAfterScan(extracted, body) {
  const changes = [];
  const differs = (a, b) => {
    const x = String(a || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const y = String(b || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    return x && y && x !== y && similarity(x, y) < 0.85;
  };
  if (extracted.detected?.title !== false && differs(extracted.achievementTitle, body.achievementTitle)) changes.push(`title ("${extracted.achievementTitle}" → "${body.achievementTitle}")`);
  if (extracted.detected?.issuer !== false && differs(extracted.issuingOrganization, body.issuingOrganization)) changes.push(`issuer ("${extracted.issuingOrganization}" → "${body.issuingOrganization}")`);
  if (extracted.issuanceDate && body.issuanceDate) {
    const days = Math.abs(new Date(extracted.issuanceDate) - new Date(body.issuanceDate)) / 86400000;
    if (days > 3) changes.push(`date (${extracted.issuanceDate} → ${String(body.issuanceDate).slice(0, 10)})`);
  }
  const claimed = body.requiresScoring ? String(body.achievementResult || '').trim() : '';
  if (claimed && (!extracted.achievementResult || differs(extracted.achievementResult, claimed))) {
    changes.push(extracted.achievementResult ? `result ("${extracted.achievementResult}" → "${claimed}")` : `result "${claimed}" (not printed on the scan)`);
  }
  return changes;
}

app.post('/api/certificates/verify-upload', requireRole('student', 'admin'), limits.upload, handleVerifyUpload);
app.post('/api/ai/scan-certificate', requireRole('student', 'admin'), limits.upload, handleVerifyUpload);

// ---------------------------------------------------------------------------
// Issuance: students self-upload (requires a passing scan); admins issue directly.
// ---------------------------------------------------------------------------
// Who a credential is for. Students issue to themselves; registrars only to
// students of their own institution (a new email becomes a claimable
// placeholder account at the registrar's institution).
// Returns { student } or { error, status }.
function resolveIssuanceStudent(req) {
  const { studentUserId, studentLookup, studentNameOverride } = req.body;
  if (req.user.role === 'student') return { student: req.user };

  const inst = institutionOf(req.user);
  // One answer for every account that isn't a student of this institution,
  // so lookups don't reveal other institutions' students.
  const notHere = { error: `No student of ${inst.name} matches that email, DID or student ID. Students of other institutions receive credentials from their own institution.`, status: 404 };
  let student = studentUserId ? db.findUserById(studentUserId) : null;
  if (!student && studentLookup) {
    const q = String(studentLookup).trim().toLowerCase();
    if (q.includes('@')) {
      // Any account with this email (of any role) counts: never create a second one.
      const owner = db.findUserByEmail(q);
      if (owner) student = owner;
    } else if (q.startsWith('did:')) {
      student = db.state.users.find((u) => u.did?.toLowerCase() === q) || null;
    } else {
      // Student IDs are unique only within an institution: look only in this one.
      student = db.state.users.find((u) => u.role === 'student' && u.institutionId === inst.id && normalizeStudentId(u.studentId) === normalizeStudentId(q)) || null;
    }
    // Registrar issued to an email that hasn't signed up yet: create a claimable placeholder.
    if (!student && q.includes('@')) {
      const assignedId = generatedStudentId(inst.id);
      const { did, walletAddress } = uniqueDidFor();
      student = {
        id: `user-student-${crypto.randomUUID().slice(0, 8)}`,
        name: studentNameOverride?.trim() || q.split('@')[0],
        email: q,
        role: 'student',
        pendingClaim: true,
        authProviders: [],
        avatarUrl: '',
        studentId: assignedId,
        institutionId: inst.id,
        university: inst.name,
        fieldOfStudy: 'others',
        program: '',
        bio: '',
        location: '',
        visibleInTalentSearch: true,
        did,
        walletAddress,
        createdAt: new Date().toISOString()
      };
      student.headline = headlineFor(student);
      student.shareCode = shareCodeFor(student.id);
      db.state.users.unshift(student);
      audit(req, { action: 'user.placeholder_created', institutionId: inst.id, target: { type: 'user', id: student.id } });
      return { student };
    }
  }
  if (!student || student.role !== 'student' || !sameInstitution(req.user, student)) return notHere;
  return { student };
}

// A registrar's issuing organisation must be their own institution (a department suffix is fine).
function registrarIssuingOrganization(registrar, requested) {
  const inst = institutionOf(registrar);
  const text = cleanName(requested);
  if (!text) return { value: inst.name };
  const n = normalizeName(text);
  const ok = n.includes(normalizeName(inst.name)) || (inst.acronym && n.split(' ').includes(normalizeName(inst.acronym)));
  return ok ? { value: text } : { error: `You can only issue credentials for ${inst.name}.` };
}

app.post('/api/credentials/issue', requireRole('student', 'admin'), limits.issue, safeAsync(async (req, res) => {
  const { achievementTitle, issuanceDate, competencyDomain, description = '', scanId } = req.body;
  let { issuingOrganization } = req.body;
  const isAdmin = req.user.role === 'admin';
  if (isAdmin) {
    if (!institutionOf(req.user)) return res.status(403).json({ error: 'Your registrar account is not linked to an institution yet.', code: 'NO_INSTITUTION' });
    const org = registrarIssuingOrganization(req.user, issuingOrganization);
    if (org.error) return res.status(403).json({ error: org.error });
    issuingOrganization = org.value;
  }
  const achievementType = CATEGORIES.includes(req.body.achievementType) ? req.body.achievementType : 'Other';
  const requiresScoring = Boolean(req.body.requiresScoring);
  const achievementResult = requiresScoring ? String(req.body.achievementResult || '').trim().slice(0, 60) : '';
  if (requiresScoring && !achievementResult) return res.status(400).json({ error: 'Enter the result or placement, or turn off scoring.' });

  let scan = null;
  const scanToken = req.body.scanToken || scanId;
  if (scanToken) {
    const opened = openPayload(scanToken);
    if (opened.error) {
      return res.status(410).json({
        error: opened.error === 'expired' ? 'This scan is more than 24 hours old. Please upload the certificate again.' : 'This scan could not be verified. Please upload the certificate again.',
        code: 'SCAN_EXPIRED'
      });
    }
    scan = opened.payload;
  } else if (!isAdmin) {
    return res.status(400).json({ error: 'Upload and verify your certificate before adding it to your wallet.' });
  }
  if (scan && !scan.forensics.passed) {
    return res.status(422).json({ error: 'This certificate failed verification and cannot be added.', rejectionReasons: scan.forensics.rejectionReasons });
  }

  // Optional expiry (registrar issuance only): signed into the credential as validUntil.
  let validUntil = null;
  if (isAdmin && req.body.validUntil) {
    const t = Date.parse(req.body.validUntil);
    const from = issuanceDate ? Date.parse(issuanceDate) : Date.now();
    if (!Number.isFinite(t) || t <= Date.now() || t <= from) return res.status(400).json({ error: 'The expiry date must be a valid date in the future, after the issue date.', code: 'INVALID_EXPIRY' });
    validUntil = new Date(t).toISOString();
  }

  const resolved = resolveIssuanceStudent(req);
  if (resolved.error) return res.status(resolved.status).json({ error: resolved.error });
  const { student } = resolved;
  if (scan && scan.userId !== student.id) return res.status(403).json({ error: 'That scan belongs to a different student.' });
  if (!achievementTitle?.trim() || !competencyDomain) return res.status(400).json({ error: 'Certificate title and skill area are required.' });

  // The original kept at upload: it must still be in storage, decrypt for this
  // student, and hash to exactly the file the scan analysed. (Everything after
  // this await runs without yielding, so duplicate checks stay race-free.)
  let original = null;
  if (scan?.original) {
    const ref = openPrivatePayload(scan.original).payload;
    if (!ref || ref.ownerId !== student.id) return res.status(410).json({ error: 'This scan could not be verified. Please upload the certificate again.', code: 'SCAN_EXPIRED' });
    try {
      const bytes = await originalStore().load(ref.objectId, { ownerId: student.id });
      if (sha256OfBytes(bytes) !== ref.sha256 || `0x${ref.sha256}` !== scan.forensics.fileHash) throw new OriginalStorageError('INTEGRITY', 'hash mismatch');
    } catch (err) {
      console.error(`[originals] An original could not be attached at issuance (${err.code || 'error'}).`);
      return res.status(err.code === 'INTEGRITY' || err.code === 'NOT_FOUND' ? 409 : 503).json({ error: 'The uploaded certificate file could not be retrieved. Please upload it again.', code: 'ORIGINAL_UNAVAILABLE' });
    }
    const store = originalStore();
    original = {
      ...ref,
      storage: store.driver,
      storageRef: `${store.driver}:${ref.objectId}`,
      encryption: 'AES-256-GCM',
      sharedWithRecruiters: false, // the student decides; off until they turn it on
      sharingUpdatedAt: null
    };
  }

  const fileHash = scan?.forensics.fileHash || '';
  if (fileHash) {
    const owner = db.state.credentials.find((c) => c.fileHash === fileHash);
    if (owner) {
      return res.status(409).json({
        error: owner.studentUserId === student.id
          ? 'This certificate is already in your wallet.'
          : 'This certificate file is already registered to another account.'
      });
    }
  }

  const credId = `vc-${crypto.randomUUID().slice(0, 8)}`;
  const isoDate = issuanceDate ? new Date(issuanceDate).toISOString() : new Date().toISOString();
  // Self-uploads that passed every gate score 100; registrar issuance may set a score.
  const masteryScore = scan ? 100 : Math.min(100, Math.max(1, Number(req.body.masteryScore) || 90));
  const attainedLevel = scan ? 'Expert / Mastery' : req.body.attainedLevel || 'Advanced';

  // Possible edits, unverifiable scans and fields changed after the scan all go to a registrar.
  const edits = scan ? editedAfterScan(scan.extracted || {}, req.body) : [];
  const scanNeedsReview = ['review', 'inconclusive'].includes(scan?.forensics.outcome);
  const forcedReview = scanNeedsReview || edits.length > 0;
  const signerInstitutionId = isAdmin ? req.user.institutionId : student.institutionId || null;
  // Only a registered institution signs (Stage 5): without one the student's
  // certificate waits for review until they choose their institution.
  // Stage 9B: a student's upload never sets up an institution's signing key.
  // When the institution has none yet, the certificate goes to a registrar's
  // review (nothing is signed) instead of being minted.
  const awaitingSigningKey = !isAdmin && Boolean(signerInstitutionId) && institutionAwaitsSigningKey(signerInstitutionId);
  const queue = req.body.validationMode === 'queue' || forcedReview || !signerInstitutionId || awaitingSigningKey;
  const org = (issuingOrganization || student.university || 'University Registrar Office').trim();

  const credential = {
    id: credId,
    tokenId: null,
    studentUserId: student.id,
    institutionId: isAdmin ? req.user.institutionId : student.institutionId || null,
    // The holder's DID: the private link between the person and their
    // credentials (never in public views; the signed subject is a separate,
    // per-credential pseudonymous reference — subjectRef).
    studentDid: student.did,
    studentName: student.name,
    studentId: student.studentId,
    studentUniversity: student.university || org,
    holderAddress: student.walletAddress,
    achievementTitle: achievementTitle.trim(),
    issuingOrganization: org,
    issuanceDate: isoDate,
    ...(validUntil ? { validUntil } : {}),
    competencyDomain,
    achievementType,
    requiresScoring,
    achievementResult,
    attainedLevel,
    masteryScore,
    description,
    state: 'Draft',
    isLocked: false,
    isPublic: true,
    // Drafts are not signed: only the institution that approves signs.
    credentialHash: null,
    fileHash: fileHash || null,
    ipfsCid: null,
    txHash: null,
    blockNumber: null,
    verifiableCredential: null,
    aiForensics: scan
      ? {
          ...scan.forensics,
          ...(edits.length
            ? { editedAfterScan: edits, reviewReasons: [...(scan.forensics.reviewReasons || []), `Edited after scan: the student changed the ${edits.join('; ')}.`] }
            : {}),
          outcome: edits.length && scan.forensics.outcome === 'verified' ? 'review' : scan.forensics.outcome
        }
      : { issuedBy: req.user.id, passed: true, overallConfidence: 100, verdict: 'Issued directly by the registrar' },
    revocationReason: null,
    // "Organised by …" as read by the scanner (sealed scan), for review routing.
    eventOrganiser: String(scan?.extracted?.organiser || '').slice(0, 160),
    createdAt: new Date().toISOString()
  };
  // The uploaded file itself: metadata and a storage reference only (Stage 4).
  if (original) credential.original = original;
  if (awaitingSigningKey && credential.aiForensics) {
    credential.aiForensics.reviewReasons = [...(credential.aiForensics.reviewReasons || []), 'The institution has not set up its signing key yet, so a registrar reviews and signs this certificate.'];
  }

  // Issued now: signed with the institution's own key (never a shared or legacy key).
  if (!queue) {
    let prepared;
    try {
      prepared = prepareSignature(req, credential, signerInstitutionId);
    } catch (err) {
      return signingRefusal(res, err);
    }
    mintCredential(credential, prepared, req);
    credential.fileHash ||= credential.credentialHash;
  } else {
    logTx({ txHash: 'PENDING_ADMIN_APPROVAL', blockNumber: db.state.meta.nextBlockNumber, event: 'CredentialQueuedForAdmin (Draft)', method: 'submitCandidateDraft(string,bytes32)', tokenId: 0, holderSoul: student.walletAddress, ipfsCid: null, credentialHash: null, consensus: 'IBFT 2.0 PoA Queue' });
  }

  credential.shareCode = shareCodeFor(credential.id);
  // Drafts are reviewed by the student's institution and, when the certificate
  // names another registered institution as organiser, by that one too.
  if (queue) credential.review = newReview(db.state, credential);
  db.state.credentials.unshift(credential);
  audit(req, {
    action: queue ? 'credential.submitted_for_review' : isAdmin ? 'credential.issued_by_registrar' : 'credential.self_verified',
    institutionId: credential.institutionId,
    target: { type: 'credential', id: credential.id },
    details: {
      studentUserId: student.id,
      organiserInstitutionId: credential.review?.organiserInstitutionId || null,
      reviewStatus: credential.review?.status || null,
      scanOutcome: scan?.forensics.outcome || null,
      ...(awaitingSigningKey ? { awaitingSigningKey: true } : {}),
      originalStored: Boolean(original)
    }
  });
  db.save(['credentials']);
  res.json({
    ok: true,
    credential: withOriginalSummary(credential, isAdmin ? 'registrar' : 'owner'),
    message: credential.review?.status === 'awaiting_institution'
      ? 'Saved for review. Choose your institution in Settings → Profile (or request it if it isn\'t listed) so a registrar can review it.'
      : edits.length
      ? `Sent to the registrar — you changed the ${edits.map((e) => e.split(' ')[0]).join(', ')} the scan read, so a person will confirm it.`
      : scan?.forensics.outcome === 'inconclusive'
      ? 'Sent to the registrar — the scan could not verify this certificate automatically.'
      : forcedReview
      ? 'Sent to the registrar — the scan found possible problems that need a human check.'
      : awaitingSigningKey
      ? 'Sent to the registrar — your institution has not set up its signing key yet, so a registrar will review and sign it.'
      : queue
      ? 'Sent to the registrar for approval.'
      : 'Verified, signed and anchored on the blockchain.'
  });
}));

// A credential a registrar may act on as its owning institution (the
// student's institution). Other institutions' credentials are "not found".
function registrarCredential(req, res) {
  const cred = db.state.credentials.find((c) => c.id === req.params.id);
  if (!cred || !cred.institutionId || cred.institutionId !== req.user.institutionId) {
    // Stage 12: another institution's credential is answered exactly like a
    // missing one (no existence leak), but the attempt is audited internally.
    if (cred) auditDenied(req, 'other_institution');
    res.status(404).json({ error: 'Credential not found.' });
    return null;
  }
  return cred;
}


const UNDER_OPERATOR_REVIEW = {
  error: 'The institutions disagreed about this certificate; it is with the Platform Operator for a final decision.',
  code: 'ESCALATED'
};
const inConflict = (cred) => cred.review?.status === 'conflict';

// ---------------------------------------------------------------------------
// Signing (Stage 5). Each institution signs with its own P-256 key from the
// encrypted keyring; the institution that approves is the one that signs.
// The signed subject is a fresh pseudonymous reference per credential, so
// nothing personal is signed and credentials can't be linked to each other
// through it. If the key is missing or unusable, nothing is issued — there is
// no fallback key.
// ---------------------------------------------------------------------------
const issuingAvailable = () => keyring().available && !keyring().issuingDisabled;
const SIGNING_UNAVAILABLE = 'Issuing is disabled on this server: institution signing keys are not configured (keyring encryption key missing). Existing credentials can still be verified.';
// Problems an administrator must fix on the server (logged by code only — never key material).
const KEYRING_FAULTS = new Set(['KEYRING_DATABASE_MISMATCH', 'KEYRING_CORRUPT', 'KEYRING_INCONSISTENT', 'KEK_INCORRECT', 'KEYRING_UNDECRYPTABLE', 'KEY_MISMATCH', 'KEY_CONFLICT', 'KEYRING_BUSY', 'KEY_ID_REUSE', 'SIGNING_KEY_UNDECRYPTABLE']);
function signingRefusal(res, err) {
  if (err && !(err instanceof SigningKeyError)) throw err;
  if (KEYRING_FAULTS.has(err?.code)) console.error(`[keyring] Refused (${err.code}).`);
  const unavailable = !err || err.code === 'SIGNING_KEY_UNAVAILABLE';
  return res.status(unavailable ? 503 : err.status || 503).json({ error: unavailable ? SIGNING_UNAVAILABLE : err.message, code: unavailable ? 'SIGNING_DISABLED' : err.code });
}
// True when a student's certificate should wait for review because the
// institution has no signing key yet. Server-wide problems (no KEK,
// verification-only mode, a damaged keyring) are refused with their own reason.
function institutionAwaitsSigningKey(institutionId) {
  const ring = keyring();
  if (!ring.available || ring.issuingDisabled) return false;
  try {
    return !ring.activeEntry(institutionId);
  } catch {
    return false;
  }
}
const newSubjectRef = () => newHolderIdentity().did;

// Signs (without changing the record yet). Throws SigningKeyError.
function prepareSignature(req, cred, institutionId) {
  const institution = institutionId ? findInstitution(db.state, institutionId) : null;
  const subjectRef = isPseudonymousDid(cred.subjectRef) ? cred.subjectRef : newSubjectRef();
  const signed = signCredentialV2(db.state, institution, {
    credentialId: cred.id,
    subjectDid: subjectRef,
    issuanceDate: cred.issuanceDate,
    validUntil: cred.validUntil || null,
    achievement: {
      title: cred.achievementTitle,
      category: cred.achievementType || 'Other',
      issuingOrganization: cred.issuingOrganization,
      competencyDomain: cred.competencyDomain,
      attainedLevel: cred.attainedLevel,
      masteryScore: cred.masteryScore,
      result: cred.requiresScoring ? cred.achievementResult : null,
      description: cred.description
    },
    eventOrganiser: cred.eventOrganiser || null
  });
  // The key's public half was missing from the database registry (e.g. a key
  // set up with the CLI while another process ran): it was added; persist it.
  if (signed.registryChanged) db.save(['registry'], { notify: false });
  return { signed, subjectRef, institution };
}

// Signs and anchors a credential (issuance, approval of a draft, or a final approval).
// With the blockchain layer on, the signed credential is then registered on the
// local Besu network in the background (anchorOnChain) — reported as pending
// until the transaction is mined.
function mintCredential(cred, { signed, subjectRef, institution }, req = null) {
  const a = signed.verifiableCredential.credentialSubject.achievement;
  const tokenId = cred.tokenId || db.state.meta.nextTokenId++;
  const tx = logTx({ event: 'CredentialAnchoredAndLocked', method: 'mintSoulboundCredential(bytes32,bytes32)', tokenId, holderSoul: subjectRef, ipfsCid: signed.ipfsCid, credentialHash: signed.credentialHash });
  Object.assign(cred, {
    tokenId,
    state: 'Locked',
    isLocked: true,
    // The record shows exactly what was signed.
    achievementTitle: a.title,
    issuingOrganization: a.issuingOrganization,
    competencyDomain: a.competencyDomain,
    attainedLevel: a.attainedLevel,
    masteryScore: a.masteryScore,
    description: a.description || '',
    subjectRef,
    signatureVersion: 2,
    issuerDid: signed.issuerDid,
    issuerInstitutionId: institution.id,
    signingKeyId: signed.keyId,
    credentialHash: signed.credentialHash,
    ipfsCid: signed.ipfsCid,
    txHash: tx.txHash,
    blockNumber: tx.blockNumber,
    verifiableCredential: signed.verifiableCredential,
    revocationReason: null
  });
  anchorOnChain(req, cred);
  return tokenId;
}

// ---------------------------------------------------------------------------
// Blockchain status layer (Stage 7; server/services/blockchain.js). Only the
// credential hash and a pseudonymous reference (SHA-256 of the per-credential
// subject DID) go on-chain. States on the credential record (cred.chain):
//   submitting → pending (tx hash; not yet mined) → confirmed (block) | failed
// Never reported as confirmed before the receipt; never silently "succeeds".
// The blockchain is off unless configured; then nothing here runs.
// ---------------------------------------------------------------------------
const chainSave = () => db.save(['credentials'], { notify: true });

function anchorOnChain(req, cred) {
  const chain = chainService();
  if (!chain.enabled) return;
  if (!isCredentialV2(cred.verifiableCredential) || !isPseudonymousDid(cred.subjectRef)) {
    cred.chain = { status: 'not_applicable', reason: 'legacy credential (no pseudonymous reference)' };
    return;
  }
  const { chainId, address } = chain.contractInfo();
  cred.chain = { status: 'submitting', chainId, contract: address, credentialRef: credentialRefFor(cred.subjectRef), issuerInstitutionId: cred.issuerInstitutionId, requestedAt: new Date().toISOString(), onChainStatus: null, history: [] };
  runAnchor(req, cred);
}

async function runAnchor(req, cred) {
  const chain = chainService();
  try {
    const sent = await chain.submit('issue', { signer: cred.issuerInstitutionId, credentialRef: cred.chain.credentialRef, credentialHash: cred.credentialHash });
    Object.assign(cred.chain, { status: 'pending', txHash: sent.txHash, issuerAddress: sent.from, error: null, message: null });
    chainSave();
    await settleAnchor(req, cred, await chain.waitFor(sent.txHash));
  } catch (err) {
    if (!(err instanceof ChainError)) console.error('[chain] anchoring error', err?.message);
    Object.assign(cred.chain, { status: 'failed', error: err?.code || 'FAILED', message: err instanceof ChainError ? err.message : 'Blockchain registration failed.' });
    audit(req, { action: 'credential.chain_anchor_failed', institutionId: cred.institutionId || null, target: { type: 'credential', id: cred.id }, details: { code: cred.chain.error, chainId: cred.chain.chainId } });
    chainSave();
  }
}

async function settleAnchor(req, cred, done) {
  Object.assign(cred.chain, { status: done.status, blockNumber: done.blockNumber ?? null, confirmedAt: done.status === 'confirmed' ? new Date().toISOString() : null, onChainStatus: done.status === 'confirmed' ? 'active' : null });
  if (done.status === 'confirmed') cred.chain.history.push({ action: 'issue', txHash: done.txHash, blockNumber: done.blockNumber, at: cred.chain.confirmedAt });
  audit(req, {
    action: done.status === 'confirmed' ? 'credential.chain_anchored' : done.status === 'failed' ? 'credential.chain_anchor_failed' : 'credential.chain_anchor_pending',
    institutionId: cred.institutionId || null,
    target: { type: 'credential', id: cred.id },
    details: { txHash: done.txHash, blockNumber: done.blockNumber ?? null, chainId: cred.chain.chainId }
  });
  chainSave();
  // A credential revoked while its registration was still pending.
  if (done.status === 'confirmed') syncChainStatus(req, cred);
}

// Brings the on-chain status in line with the registry (revoke / reinstate).
// The issuing institution's account signs when its own registrar acts; any
// other authorised action (the student's institution, the Platform Operator,
// a deletion) is recorded by the platform admin account — the audit log says who.
function syncChainStatus(req, cred, { removed = false, reconciled = false } = {}) {
  const chain = chainService();
  if (!chain.enabled || cred.chain?.status !== 'confirmed') return;
  if (['submitting', 'pending'].includes(cred.chain.change?.status)) return; // re-checked when it settles
  const desired = removed || cred.state === 'Revoked' ? 'revoked' : ['Locked', 'Anchored'].includes(cred.state) ? 'active' : null;
  if (!desired || desired === cred.chain.onChainStatus) return;
  const action = desired === 'revoked' ? 'revoke' : 'reinstate';
  const actorInstitution = req?.user?.role === 'admin' ? req.user.institutionId : null;
  const signer = actorInstitution && actorInstitution === cred.issuerInstitutionId ? actorInstitution : 'admin';
  cred.chain.change = { action, status: 'submitting', signedBy: signer === 'admin' ? 'platform' : 'institution', requestedBy: req?.user?.id || null, requestedAt: new Date().toISOString() };
  (async () => {
    try {
      const sent = await chain.submit(action, { signer, credentialRef: cred.chain.credentialRef });
      Object.assign(cred.chain.change, { status: 'pending', txHash: sent.txHash });
      if (!removed) chainSave();
      const done = await chain.waitFor(sent.txHash);
      Object.assign(cred.chain.change, { status: done.status, blockNumber: done.blockNumber ?? null, settledAt: new Date().toISOString() });
      if (done.status === 'confirmed') {
        cred.chain.onChainStatus = desired;
        cred.chain.history.push({ action, txHash: done.txHash, blockNumber: done.blockNumber, at: cred.chain.change.settledAt });
      }
      audit(req, { action: `credential.chain_${action}_${done.status}`, institutionId: cred.institutionId || null, target: { type: 'credential', id: cred.id }, details: { txHash: done.txHash, blockNumber: done.blockNumber ?? null, signedBy: cred.chain.change.signedBy } });
    } catch (err) {
      Object.assign(cred.chain.change, { status: 'failed', error: err?.code || 'FAILED', message: err instanceof ChainError ? err.message : 'Blockchain update failed.' });
      audit(req, { action: `credential.chain_${action}_failed`, institutionId: cred.institutionId || null, target: { type: 'credential', id: cred.id }, details: { code: cred.chain.change.error } });
      // Stage 15: the registry refused because the chain is already in another
      // state than recorded here (e.g. changed by another process). Read the
      // chain, record what it really says, and try once more to reach the
      // intended state — never leave the record silently out of step.
      if (err?.code === 'REVERTED' && !reconciled && !removed) {
        try {
          const record = await chain.readCredential(cred.chain.credentialRef);
          if (record.registered && record.status !== cred.chain.onChainStatus) {
            audit(req, { action: 'credential.chain_reconciled', institutionId: cred.institutionId || null, target: { type: 'credential', id: cred.id }, details: { recorded: cred.chain.onChainStatus, onChain: record.status } });
            cred.chain.onChainStatus = record.status;
            cred.chain.reconciledAt = new Date().toISOString();
            chainSave();
            syncChainStatus(req, cred, { reconciled: true });
            return;
          }
        } catch {
          // the node is unavailable: stays failed (retry from the Operator panel)
        }
      }
    }
    if (removed) db.save(['audit'], { notify: false });
    else {
      chainSave();
      if (cred.chain.change.status === 'confirmed') syncChainStatus(req, cred);
    }
  })();
}

// What verification reports about the chain — separate from the signature and
// the registry. Reads go to the local node with a short timeout.
async function chainVerification(cred, vc, localHash) {
  const chain = chainService();
  if (!chain.enabled) return { status: chain.state === 'misconfigured' ? 'misconfigured' : 'disabled' };
  if (!isCredentialV2(vc) || !isPseudonymousDid(vc?.credentialSubject?.id)) return { status: 'not_applicable', reason: 'Legacy credentials have no pseudonymous reference to anchor.' };
  const credentialRef = credentialRefFor(vc.credentialSubject.id);
  const base = { chainId: cred.chain?.chainId ?? chain.contractInfo().chainId, contract: chain.contractInfo().address, credentialRef, anchorStatus: cred.chain?.status || 'not_anchored', txHash: cred.chain?.txHash || null, blockNumber: cred.chain?.blockNumber ?? null };
  let record;
  try {
    record = await chain.readCredential(credentialRef);
  } catch (err) {
    return { ...base, status: err?.code === 'TIMEOUT' ? 'timeout' : 'unavailable', message: err instanceof ChainError ? err.message : 'The blockchain node is unavailable.' };
  }
  if (!record.registered) return { ...base, status: ['submitting', 'pending'].includes(cred.chain?.status) ? 'pending' : 'not_registered' };
  const institutionMatches = record.institutionRef.toLowerCase() === institutionRefFor(vc.issuer.id).toLowerCase();
  let issuerEnabled = null;
  try {
    issuerEnabled = (await chain.issuerInfo(record.issuer)).enabled;
  } catch {
    // reported as unknown
  }
  return {
    ...base,
    status: 'registered',
    hashMatches: Boolean(localHash) && record.credentialHash.toLowerCase() === String(localHash).toLowerCase(),
    onChainStatus: record.status,
    institutionMatches,
    issuer: record.issuer,
    issuerEnabled,
    issuedAt: record.issuedAt,
    statusChangedAt: record.statusChangedAt
  };
}

// A rejected certificate is kept (with its reason) but revoked and private.
function rejectCredential(cred, reason) {
  cred.state = 'Revoked';
  cred.isLocked = false;
  cred.isPublic = false;
  cred.revocationReason = reason;
  logTx({ event: 'CredentialRejectedInReview', method: 'rejectCandidate(bytes32,string)', tokenId: cred.tokenId || 0, holderSoul: cred.holderAddress, ipfsCid: cred.ipfsCid, credentialHash: cred.credentialHash });
}

const institutionNameOf = (id) => findInstitution(db.state, id)?.name || 'Unknown institution';

// A registrar records their institution's review decision. Either relevant
// institution may decide first; see server/services/review.js for the rules.
async function handleReviewDecision(req, res, { decision, reason }) {
  if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ error: 'Decision must be approve or reject.' });
  const text = String(reason || '').trim();
  if (decision === 'reject' && text.length < 3) return res.status(400).json({ error: 'Give a reason for rejecting (it is shown to the student and recorded).', code: 'REASON_REQUIRED' });
  const cred = db.state.credentials.find((c) => c.id === req.params.id);
  const review = cred && reviewOf(db.state, cred);
  const allowed = canInstitutionDecide(review, req.user.institutionId);
  if (!allowed.ok) return res.status(allowed.status).json({ error: allowed.error, code: allowed.code });
  const firstDecision = review.decisions.length === 0;
  if (firstDecision && cred.state !== 'Draft') return res.status(409).json({ error: 'This credential is not waiting for review.', code: 'NOT_UNDER_REVIEW' });
  // The approving institution signs; prepared before anything is recorded.
  let prepared = null;
  if (firstDecision && decision === 'approve') {
    try {
      prepared = prepareSignature(req, cred, req.user.institutionId);
    } catch (err) {
      return signingRefusal(res, err);
    }
  }

  const stored = ensureReview(db.state, cred);
  const result = recordDecision(stored, {
    institutionId: req.user.institutionId,
    role: allowed.role,
    reviewerId: req.user.id,
    decision,
    reason: text || (decision === 'approve' ? 'Approved' : '')
  });
  let message;
  if (result.effect === 'approve') {
    mintCredential(cred, prepared, req);
    message = 'Approved, signed and anchored on the blockchain.';
  } else if (result.effect === 'reject') {
    rejectCredential(cred, `Rejected by ${institutionNameOf(req.user.institutionId)}: ${text}`);
    syncChainStatus(req, cred);
    message = 'Rejected. The student can see the reason; the certificate stays on record.';
  } else if (result.conflict) {
    // Not presented as valid while the Platform Operator decides.
    stored.publicBeforeDispute = cred.isPublic !== false;
    cred.isPublic = false;
    message = 'Your decision differs from the other institution’s, so the certificate was escalated to the Platform Operator for a final decision.';
  } else {
    message = 'Your institution’s decision was recorded; it agrees with the other institution’s.';
  }
  audit(req, {
    action: 'credential.review_decision',
    institutionId: req.user.institutionId,
    target: { type: 'credential', id: cred.id },
    decision,
    reason: text || null,
    details: { reviewRole: allowed.role, reviewStatus: stored.status, studentInstitutionId: stored.studentInstitutionId, organiserInstitutionId: stored.organiserInstitutionId }
  });
  if (result.conflict) {
    audit(req, {
      action: 'credential.review_conflict',
      institutionId: req.user.institutionId,
      target: { type: 'credential', id: cred.id },
      details: { escalatedTo: 'platform_operator', decisions: stored.decisions.map((d) => ({ institutionId: d.institutionId, role: d.role, decision: d.decision })) }
    });
  }
  db.save(['credentials']);
  res.json({ ok: true, credential: registrarCredentialView(req.user, cred), review: stored, message });
}

app.post('/api/credentials/:id/review', ...requireRegistrar, (req, res) =>
  handleReviewDecision(req, res, { decision: req.body?.decision, reason: req.body?.reason })
);

// Older clients approve drafts here; it is the same as an "approve" review decision.
app.post('/api/credentials/:id/approve-mint', ...requireRegistrar, (req, res) =>
  handleReviewDecision(req, res, { decision: 'approve', reason: req.body?.reason || 'Approved' })
);

// State changes on the institution's own issued credentials. Drafts go through
// review instead, and nothing changes while a dispute is with the Operator.
app.patch('/api/credentials/:id/state', ...requireRegistrar, (req, res) => {
  const cred = registrarCredential(req, res);
  if (!cred) return;
  const { state, revocationReason } = req.body;
  if (!['Signed', 'Anchored', 'Locked', 'Revoked'].includes(state)) return res.status(400).json({ error: 'Invalid state.' });
  if (inConflict(cred)) return res.status(409).json(UNDER_OPERATOR_REVIEW);
  if (cred.state === 'Draft') return res.status(409).json({ error: 'Drafts are approved or rejected through review.', code: 'USE_REVIEW' });
  const rejected = cred.review?.outcome?.decision === 'reject';
  if (state !== 'Revoked' && cred.state === 'Revoked' && (rejected || !cred.tokenId)) {
    return res.status(409).json({ error: 'This certificate was rejected in review and cannot be reinstated here.', code: 'REJECTED_IN_REVIEW' });
  }
  const from = cred.state;
  cred.state = state;
  if (state === 'Locked' || state === 'Anchored') {
    cred.tokenId ||= db.state.meta.nextTokenId++;
    cred.isLocked = state === 'Locked';
    cred.revocationReason = null;
  } else if (state === 'Revoked') {
    cred.revocationReason = revocationReason || 'Revoked by the registrar.';
  }
  const tx = logTx({ event: `StateTransition -> ${state}`, method: `setCredentialState(${cred.tokenId || 0}, "${state}")`, tokenId: cred.tokenId || 0, holderSoul: cred.holderAddress, ipfsCid: cred.ipfsCid, credentialHash: cred.credentialHash });
  cred.blockNumber ||= tx.blockNumber;
  cred.txHash ||= tx.txHash;
  audit(req, { action: 'credential.state_changed', institutionId: cred.institutionId, target: { type: 'credential', id: cred.id }, reason: state === 'Revoked' ? cred.revocationReason : null, details: { from, to: state } });
  syncChainStatus(req, cred);
  db.save(['credentials']);
  res.json({ ok: true, credential: withOriginalSummary(cred, 'registrar'), message: `State updated to ${state}.` });
});

// The owner, or a registrar of the credential's institution.
const mayManageCredential = (user, cred) =>
  cred.studentUserId === user.id || (isActiveRegistrar(user) && Boolean(cred.institutionId) && cred.institutionId === user.institutionId);

app.patch('/api/credentials/:id/privacy', requireAuth, (req, res) => {
  const cred = db.state.credentials.find((c) => c.id === req.params.id);
  if (!cred || !mayManageCredential(req.user, cred)) {
    if (cred) auditDenied(req, 'not_permitted_for_credential');
    return res.status(404).json({ error: 'Credential not found.' });
  }
  const isPublic = Boolean(req.body.isPublic);
  // A disputed or rejected certificate can't be shared publicly.
  if (isPublic && (inConflict(cred) || (cred.state === 'Revoked' && cred.review?.outcome?.decision === 'reject'))) {
    return res.status(409).json({ error: 'This certificate cannot be shared while it is disputed or after it was rejected.', code: 'NOT_SHAREABLE' });
  }
  cred.isPublic = isPublic;
  db.save(['credentials']);
  res.json({ ok: true, credential: withOriginalSummary(cred, cred.studentUserId === req.user.id ? 'owner' : 'registrar'), message: cred.isPublic ? 'Credential is now public.' : 'Credential is now private.' });
});

app.post('/api/credentials/:id/revoke', ...requireRegistrar, (req, res) => {
  const cred = registrarCredential(req, res);
  if (!cred) return;
  if (inConflict(cred)) return res.status(409).json(UNDER_OPERATOR_REVIEW);
  if (cred.state === 'Draft') return res.status(409).json({ error: 'Drafts are rejected through review, with a reason.', code: 'USE_REVIEW' });
  cred.state = 'Revoked';
  cred.revocationReason = req.body.reason || 'Revoked by the registrar.';
  logTx({ event: 'CredentialRevoked', method: 'revokeCredential(uint256,string)', tokenId: cred.tokenId || 0, holderSoul: cred.holderAddress, ipfsCid: cred.ipfsCid, credentialHash: cred.credentialHash });
  audit(req, { action: 'credential.revoked', institutionId: cred.institutionId, target: { type: 'credential', id: cred.id }, reason: cred.revocationReason });
  syncChainStatus(req, cred);
  db.save(['credentials']);
  res.json({ ok: true, credential: withOriginalSummary(cred, 'registrar'), message: 'Credential revoked (recorded on the blockchain).' });
});

// Students may erase their own credentials (PDPA). A registrar may delete an
// issued credential of their institution, but a draft under review must be
// rejected with a reason (so the decision is on record), and nothing is
// deleted while a dispute is with the Platform Operator.
app.delete('/api/credentials/:id', requireAuth, (req, res) => {
  const idx = db.state.credentials.findIndex((c) => c.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Credential not found.' });
  const removed = db.state.credentials[idx];
  if (!mayManageCredential(req.user, removed)) {
    auditDenied(req, 'not_permitted_for_credential');
    return res.status(404).json({ error: 'Credential not found.' });
  }
  const byOwner = removed.studentUserId === req.user.id;
  if (!byOwner && inConflict(removed)) return res.status(409).json(UNDER_OPERATOR_REVIEW);
  if (!byOwner && removed.state === 'Draft') return res.status(409).json({ error: 'Reject the draft with a reason instead, so the decision is on record.', code: 'USE_REVIEW' });
  db.state.credentials.splice(idx, 1);
  // A deleted credential must not verify as active on-chain: revoke it there.
  syncChainStatus(req, removed, { removed: true });
  logTx({ event: 'CredentialBurnedPDPA (Hash Released)', method: 'burnAndReleaseHash(uint256)', tokenId: removed.tokenId || 0, holderSoul: removed.holderAddress, ipfsCid: removed.ipfsCid, credentialHash: removed.credentialHash });
  // The original file is not deleted (no automatic deletion until a retention
  // policy is decided — docs/STAGE4.md); the audit entry keeps its reference.
  audit(req, { action: byOwner ? 'credential.erased_by_owner' : 'credential.deleted_by_registrar', institutionId: removed.institutionId || null, target: { type: 'credential', id: removed.id }, details: { state: removed.state, reviewStatus: removed.review?.status || null, originalRetained: hasOriginal(removed) ? removed.original.storageRef : null } });
  db.save(['credentials']);
  res.json({ ok: true, removedId: removed.id, message: `"${removed.achievementTitle}" deleted.` });
});

// ---------------------------------------------------------------------------
// Original certificate files (Stage 4).
//
//   GET   /api/credentials/:id/original           metadata + a 2-minute viewing grant
//   GET   /api/credentials/:id/original/content   the file (Authorization header +
//                                                 X-Original-Grant header)
//   PATCH /api/credentials/:id/original/sharing   the student turns recruiter access on/off
//
// Every request re-checks who may see the original (originalAccessFor), so
// turning sharing off takes effect immediately. Anyone who may not see it —
// including "it doesn't exist" — gets the same answer, so nothing can be
// learnt by guessing ids. No URL ever contains a token, and the file is never
// cached or served from a public folder.
// ---------------------------------------------------------------------------
const ORIGINAL_NOT_AVAILABLE = { error: 'The original certificate is not available.', code: 'ORIGINAL_NOT_AVAILABLE' };
const ORIGINAL_GRANT_TTL_S = 120;
const SERVABLE_ORIGINAL_TYPES = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/webp']);
const summaryAudience = (as) => (as === 'owner' ? 'owner' : as === 'registrar' ? 'registrar' : 'organiser');

app.get('/api/credentials/:id/original', requireAuth, limits.original, (req, res) => {
  const cred = db.state.credentials.find((c) => c.id === req.params.id);
  const as = originalAccessFor(req.user, cred);
  if (!as) return res.status(404).json(ORIGINAL_NOT_AVAILABLE);
  const expiresAt = new Date(Date.now() + ORIGINAL_GRANT_TTL_S * 1000).toISOString();
  const grant = sealPrivatePayload({ kind: 'original-view', userId: req.user.id, sessionId: req.sessionId || null, credentialId: cred.id, objectId: cred.original.objectId }, ORIGINAL_GRANT_TTL_S);
  res.set('Cache-Control', 'no-store');
  res.json({ ok: true, credentialId: cred.id, viewerRole: as, original: originalSummary(cred, summaryAudience(as)), access: { grant, expiresAt, contentPath: `/api/credentials/${encodeURIComponent(cred.id)}/original/content` } });
});

app.get('/api/credentials/:id/original/content', requireAuth, limits.original, safeAsync(async (req, res) => {
  const cred = db.state.credentials.find((c) => c.id === req.params.id);
  const as = originalAccessFor(req.user, cred);
  if (!as || !SERVABLE_ORIGINAL_TYPES.has(cred.original.mimeType)) return res.status(404).json(ORIGINAL_NOT_AVAILABLE);
  const opened = openPrivatePayload(req.get('x-original-grant'));
  if (opened.error === 'expired') return res.status(410).json({ error: 'This viewing permission has expired. Open the original again.', code: 'ORIGINAL_GRANT_EXPIRED' });
  const g = opened.payload;
  if (!g || g.kind !== 'original-view' || g.userId !== req.user.id || g.credentialId !== cred.id || g.objectId !== cred.original.objectId || (g.sessionId || null) !== (req.sessionId || null)) {
    return res.status(403).json({ error: 'Open the original from TrustTrace to view it.', code: 'ORIGINAL_GRANT_INVALID' });
  }
  let bytes;
  try {
    bytes = await originalStore().load(cred.original.objectId, { ownerId: cred.original.ownerId || cred.studentUserId });
    if (sha256OfBytes(bytes) !== cred.original.sha256) throw new OriginalStorageError('INTEGRITY', 'hash mismatch');
  } catch (err) {
    if (err.code === 'INTEGRITY') {
      console.error(`[originals] Integrity check failed for the original of credential ${cred.id}.`);
      audit(req, { action: 'original.integrity_failed', institutionId: cred.institutionId || null, target: { type: 'credential', id: cred.id } });
      db.save(['audit'], { notify: false });
      return res.status(500).json({ error: 'The stored original failed its integrity check and was not shown. The registrar has been notified in the audit log.', code: 'ORIGINAL_INTEGRITY_FAILED' });
    }
    if (err.code === 'NOT_FOUND') return res.status(404).json(ORIGINAL_NOT_AVAILABLE);
    console.error(`[originals] Original storage unavailable (${err.code || 'error'}).`);
    return res.status(503).json({ error: 'Original storage is unavailable just now. Please try again later.', code: 'ORIGINAL_STORAGE_UNAVAILABLE' });
  }
  if (as !== 'owner') {
    audit(req, { action: 'original.viewed', institutionId: cred.institutionId || null, target: { type: 'credential', id: cred.id }, details: { viewerRole: as, studentUserId: cred.studentUserId } });
    db.save(['audit'], { notify: false }); // recorded, without making every open page refetch
  }
  res.set({
    'Content-Type': cred.original.mimeType,
    'Content-Length': String(bytes.length),
    'Content-Disposition': contentDisposition(cred.original.fileName),
    'Cache-Control': 'no-store, private, max-age=0',
    Pragma: 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    // Opened directly, the file can run nothing and load nothing.
    'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
    'X-Original-SHA256': cred.original.sha256
  });
  res.end(bytes);
}));

app.patch('/api/credentials/:id/original/sharing', requireAuth, limits.original, (req, res) => {
  const cred = db.state.credentials.find((c) => c.id === req.params.id);
  // Only the student decides who outside their institution sees their original.
  if (!cred || req.user.role !== 'student' || cred.studentUserId !== req.user.id || !isActive(req.user)) return res.status(404).json(ORIGINAL_NOT_AVAILABLE);
  if (!hasOriginal(cred)) return res.status(404).json({ error: 'This certificate has no stored original file (it was added before originals were kept, or issued directly by a registrar).', code: 'ORIGINAL_NOT_STORED' });
  if (typeof req.body?.shared !== 'boolean') return res.status(400).json({ error: 'Say whether recruiters may view the original (shared: true or false).' });
  const shared = req.body.shared;
  const changed = (cred.original.sharedWithRecruiters === true) !== shared;
  if (changed) {
    cred.original.sharedWithRecruiters = shared;
    cred.original.sharingUpdatedAt = new Date().toISOString();
    audit(req, { action: shared ? 'original.sharing_enabled' : 'original.sharing_disabled', institutionId: cred.institutionId || null, target: { type: 'credential', id: cred.id } });
    db.save(['credentials']);
  }
  res.json({
    ok: true,
    credential: ownerCredential(cred),
    message: shared
      ? 'Approved recruiters who can see this certificate can now view the original file.'
      : 'Recruiters can no longer view the original file. QR verification still works.'
  });
});

// ---------------------------------------------------------------------------
// Platform Operator: escalated (conflicting) reviews and the final decision.
// ---------------------------------------------------------------------------
function operatorReviewView(cred) {
  return {
    id: cred.id,
    achievementTitle: cred.achievementTitle,
    issuingOrganization: cred.issuingOrganization,
    issuanceDate: cred.issuanceDate,
    competencyDomain: cred.competencyDomain,
    state: cred.state,
    studentName: cred.studentName,
    studentUserId: cred.studentUserId,
    studentInstitution: cred.review?.studentInstitutionId ? publicInstitution(findInstitution(db.state, cred.review.studentInstitutionId)) : null,
    organiserInstitution: cred.review?.organiserInstitutionId ? publicInstitution(findInstitution(db.state, cred.review.organiserInstitutionId)) : null,
    scanner: cred.aiForensics ? { outcome: cred.aiForensics.outcome || null, verdict: cred.aiForensics.verdict || null, reviewReasons: cred.aiForensics.reviewReasons || [] } : null,
    original: originalSummary(cred, 'operator'),
    review: cred.review
  };
}

app.get('/api/operator/reviews', requireOperator, (_req, res) => {
  const reviewed = db.state.credentials.filter((c) => c.review && ['conflict', 'resolved'].includes(c.review.status));
  res.json({
    escalated: reviewed.filter((c) => c.review.status === 'conflict').map(operatorReviewView),
    resolved: reviewed
      .filter((c) => c.review.status === 'resolved')
      .sort((a, b) => String(b.review.final?.at).localeCompare(String(a.review.final?.at)))
      .slice(0, 50)
      .map(operatorReviewView),
    awaitingInstitution: db.state.credentials.filter((c) => reviewOf(db.state, c)?.status === 'awaiting_institution').length
  });
});

app.post('/api/operator/reviews/:id/decision', requireOperator, (req, res) => {
  const decision = req.body?.decision;
  const reason = String(req.body?.reason || '').trim();
  if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ error: 'Decision must be approve or reject.' });
  if (reason.length < 3) return res.status(400).json({ error: 'Give the reason for the final decision (it is recorded and shown to the student).', code: 'REASON_REQUIRED' });
  const cred = db.state.credentials.find((c) => c.id === req.params.id);
  if (!cred?.review) return res.status(404).json({ error: 'Review not found.' });
  if (cred.review.status !== 'conflict') return res.status(409).json({ error: 'Only certificates the institutions disagreed on come to the Platform Operator.', code: 'NOT_ESCALATED' });
  // The Operator isn't an institution: an approval is signed by the
  // institution whose review approved the certificate.
  let prepared = null;
  if (decision === 'approve' && cred.state !== 'Locked') {
    const approver = [...cred.review.decisions].reverse().find((d) => d.decision === 'approve');
    try {
      prepared = prepareSignature(req, cred, approver?.institutionId || cred.institutionId);
    } catch (err) {
      return signingRefusal(res, err);
    }
  }
  const { review } = recordFinal(cred.review, { operatorId: req.user.id, decision, reason });
  if (decision === 'approve') {
    if (cred.state !== 'Locked') mintCredential(cred, prepared, req);
    cred.isPublic = review.publicBeforeDispute !== false;
  } else {
    rejectCredential(cred, `Rejected by the Platform Operator after the institutions disagreed: ${reason}`);
  }
  syncChainStatus(req, cred);
  audit(req, {
    action: 'credential.review_resolved',
    institutionId: review.studentInstitutionId,
    target: { type: 'credential', id: cred.id },
    decision,
    reason,
    details: { institutionDecisions: review.decisions.map((d) => ({ institutionId: d.institutionId, role: d.role, decision: d.decision })), organiserInstitutionId: review.organiserInstitutionId }
  });
  db.save(['credentials']);
  res.json({ ok: true, review: operatorReviewView(cred), message: decision === 'approve' ? 'Final decision: approved.' : 'Final decision: rejected.' });
});

// ---------------------------------------------------------------------------
// Audit log viewing. The Platform Operator sees everything; a registrar sees
// entries about their own institution. Nobody can change or delete entries.
// ---------------------------------------------------------------------------
const auditFilters = (q) => ({
  action: q.action ? String(q.action).slice(0, 80) : undefined,
  institutionId: q.institutionId ? String(q.institutionId) : undefined,
  actorId: q.actorId ? String(q.actorId) : undefined,
  targetId: q.targetId ? String(q.targetId) : undefined,
  since: q.since ? String(q.since) : undefined,
  until: q.until ? String(q.until) : undefined,
  limit: q.limit,
  beforeSeq: q.beforeSeq
});

// ---------------------------------------------------------------------------
// Institution signing keys (Stage 5) — Platform Operator only. Public halves
// only; private keys never leave the encrypted keyring.
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Blockchain administration (Stage 7) — Platform Operator only. Registers an
// institution's issuer account on the registry contract (nobody can register
// themselves), enables/disables it, and retries or refreshes anchoring.
// No private key or RPC detail is ever returned.
// ---------------------------------------------------------------------------
const chainRefusal = (res, err) => {
  if (!(err instanceof ChainError)) throw err;
  return res.status(err.status || 502).json({ error: err.message, code: `CHAIN_${err.code}` });
};
const institutionChainView = (inst) => ({ id: inst.id, code: inst.code, name: inst.name, issuerDid: inst.issuerDid || null, chain: inst.chain || null });

app.get('/api/operator/blockchain/status', requireOperator, safeAsync(async (_req, res) => {
  const chain = chainService();
  res.json({
    provider: chain.provider,
    state: chain.state,
    problems: chain.problems,
    health: await chain.health(),
    contract: chain.contractInfo(),
    institutions: (db.state.institutions || []).filter((i) => i.chain || i.issuerDid).map(institutionChainView)
  });
}));

app.post('/api/operator/blockchain/institutions/:id/register', requireOperator, limits.chain, safeAsync(async (req, res) => {
  const chain = chainService();
  if (!chain.enabled) return chainRefusal(res, new ChainError(chain.state === 'misconfigured' ? 'MISCONFIGURED' : 'DISABLED', 'The blockchain layer is not available on this server.', 503));
  const inst = findInstitution(db.state, req.params.id);
  const reason = String(req.body?.reason || '').trim().slice(0, 300);
  if (!inst) return res.status(404).json({ error: 'Institution not found.' });
  if (inst.status !== 'active') return res.status(409).json({ error: 'Only active institutions can be registered as issuers.', code: 'INSTITUTION_INACTIVE' });
  if (reason.length < 3) return res.status(400).json({ error: 'Give the reason (it is recorded).', code: 'REASON_REQUIRED' });
  let out;
  try {
    out = await chain.registerIssuer(inst);
  } catch (err) {
    return chainRefusal(res, err);
  }
  if (out.status !== 'confirmed') {
    audit(req, { action: 'institution.chain_register_' + out.status, institutionId: inst.id, target: { type: 'institution', id: inst.id }, reason, details: { txHash: out.txHash || null } });
    db.save(['audit'], { notify: false });
    return res.status(out.status === 'pending' ? 202 : 502).json({ ok: false, status: out.status, txHash: out.txHash || null, message: out.status === 'pending' ? 'Submitted; not confirmed yet.' : 'The registration transaction failed.' });
  }
  inst.chain = { issuerAddress: out.issuerAddress, institutionRef: out.institutionRef, enabled: out.enabled ?? true, registeredAt: inst.chain?.registeredAt || new Date().toISOString(), txHash: out.txHash || inst.chain?.txHash || null, blockNumber: out.blockNumber ?? inst.chain?.blockNumber ?? null };
  audit(req, { action: 'institution.chain_registered', institutionId: inst.id, target: { type: 'institution', id: inst.id }, reason, details: { issuerAddress: out.issuerAddress, txHash: inst.chain.txHash, blockNumber: inst.chain.blockNumber, alreadyRegistered: Boolean(out.alreadyRegistered) } });
  db.save(['registry']);
  res.json({ ok: true, institution: institutionChainView(inst), message: out.alreadyRegistered ? 'Already registered on the blockchain.' : `${inst.name} is now an authorised issuer on the blockchain (block ${out.blockNumber}).` });
}));

app.post('/api/operator/blockchain/institutions/:id/enabled', requireOperator, limits.chain, safeAsync(async (req, res) => {
  const chain = chainService();
  const inst = findInstitution(db.state, req.params.id);
  const reason = String(req.body?.reason || '').trim().slice(0, 300);
  if (!inst?.chain) return res.status(404).json({ error: 'This institution is not registered on the blockchain.' });
  if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: 'Say enabled: true or false.' });
  if (reason.length < 3) return res.status(400).json({ error: 'Give the reason (it is recorded).', code: 'REASON_REQUIRED' });
  let out;
  try {
    out = await chain.setIssuerEnabled(inst, req.body.enabled);
  } catch (err) {
    return chainRefusal(res, err);
  }
  if (out.status === 'confirmed') inst.chain.enabled = req.body.enabled;
  audit(req, { action: `institution.chain_issuer_${req.body.enabled ? 'enabled' : 'disabled'}_${out.status}`, institutionId: inst.id, target: { type: 'institution', id: inst.id }, reason, details: { txHash: out.txHash, blockNumber: out.blockNumber ?? null } });
  db.save(['registry']);
  res.status(out.status === 'confirmed' ? 200 : out.status === 'pending' ? 202 : 502).json({ ok: out.status === 'confirmed', status: out.status, institution: institutionChainView(inst) });
}));

app.post('/api/operator/blockchain/credentials/:id/anchor', requireOperator, limits.chain, safeAsync(async (req, res) => {
  const chain = chainService();
  if (!chain.enabled) return chainRefusal(res, new ChainError('DISABLED', 'The blockchain layer is not available on this server.', 503));
  const cred = db.state.credentials.find((c) => c.id === req.params.id);
  if (!cred) return res.status(404).json({ error: 'Credential not found.' });
  if (!['Locked', 'Anchored', 'Revoked'].includes(cred.state) || !isCredentialV2(cred.verifiableCredential) || !isPseudonymousDid(cred.subjectRef)) {
    return res.status(409).json({ error: 'Only issued Credential v2 records can be anchored.', code: 'NOT_ANCHORABLE' });
  }
  if (cred.chain?.status === 'confirmed') {
    // Stage 15: "re-check" compares the recorded status with the chain and
    // brings them back in line (revoke / reinstate as the registry says).
    try {
      const record = await chain.readCredential(cred.chain.credentialRef || credentialRefFor(cred.subjectRef));
      if (record.registered && record.status !== cred.chain.onChainStatus) {
        audit(req, { action: 'credential.chain_reconciled', institutionId: cred.institutionId || null, target: { type: 'credential', id: cred.id }, details: { recorded: cred.chain.onChainStatus, onChain: record.status } });
        cred.chain.onChainStatus = record.status;
        cred.chain.reconciledAt = new Date().toISOString();
        if (['failed'].includes(cred.chain.change?.status)) cred.chain.change = null;
        chainSave();
        syncChainStatus(req, cred, { reconciled: true });
        return res.status(202).json({ ok: false, chain: cred.chain, message: `The chain said "${record.status}"; the record was corrected and the chain is being brought in line with the registry.` });
      }
    } catch (err) {
      return chainRefusal(res, err);
    }
    return res.json({ ok: true, chain: cred.chain, message: 'Confirmed on the blockchain and in step with the registry.' });
  }
  try {
    // Still pending: look for the receipt (briefly).
    if (cred.chain?.status === 'pending' && cred.chain.txHash) {
      const done = await chain.waitFor(cred.chain.txHash, 5000);
      if (done.status !== 'pending') await settleAnchor(req, cred, done);
      return res.status(cred.chain.status === 'confirmed' ? 200 : 202).json({ ok: cred.chain.status === 'confirmed', chain: cred.chain });
    }
    // Never register twice: check the chain before resubmitting.
    const record = await chain.readCredential(credentialRefFor(cred.subjectRef));
    if (record.registered) {
      if (record.credentialHash.toLowerCase() !== String(cred.credentialHash).toLowerCase()) return res.status(409).json({ error: 'The on-chain record differs from this credential.', code: 'CHAIN_MISMATCH' });
      const { chainId, address } = chain.contractInfo();
      cred.chain = { ...(cred.chain || {}), status: 'confirmed', chainId, contract: address, credentialRef: credentialRefFor(cred.subjectRef), onChainStatus: record.status, reconciledAt: new Date().toISOString(), history: cred.chain?.history || [] };
      chainSave();
      syncChainStatus(req, cred);
      return res.json({ ok: true, chain: cred.chain, message: 'Found on the blockchain; record updated.' });
    }
  } catch (err) {
    return chainRefusal(res, err);
  }
  anchorOnChain(req, cred);
  chainSave();
  res.status(202).json({ ok: false, chain: cred.chain, message: 'Submitted for registration on the blockchain; not confirmed yet.' });
}));

// ---------------------------------------------------------------------------
// IPFS (Stage 6): approved PUBLIC assets only — e.g. blank certificate
// templates, institution logos, non-personal metadata. Never original
// certificates, credentials, personal data, private records or secrets:
// every upload passes classifyForIpfs (deny by default). The provider is
// server-side only (services/ipfs.js); its credentials never leave the
// server. Records hold metadata only; nothing is unpinned or deleted.
// ---------------------------------------------------------------------------
const ASSET_KEY_RE = /^[a-z0-9][a-z0-9-]{2,60}$/;
function publicIpfsRecord(r) {
  const inst = r.institutionId ? findInstitution(db.state, r.institutionId) : null;
  return {
    cid: r.cid,
    contentHash: r.contentHash,
    mimeType: r.mimeType,
    size: r.size,
    category: r.category,
    assetKey: r.assetKey,
    version: r.version,
    purpose: r.purpose || null,
    provider: r.provider,
    institution: inst ? { code: inst.code, name: inst.name } : null,
    createdAt: r.createdAt
  };
}
const operatorIpfsRecord = (r) => ({ ...publicIpfsRecord(r), id: r.id, pinStatus: r.pinStatus || 'unknown', pinCheckedAt: r.pinCheckedAt || null, lastVerification: r.lastVerification || null });
const ipfsRefusal = (res, err) => {
  if (!(err instanceof IpfsError)) throw err;
  console.error(`[ipfs] ${err.code}`);
  return res.status(err.status || 502).json({ error: err.message, code: `IPFS_${err.code}` });
};

app.get('/api/ipfs/assets', (_req, res) => {
  res.json({ assets: (db.state.ipfsAssets || []).map(publicIpfsRecord) });
});

app.get('/api/operator/ipfs/status', requireOperator, (_req, res) => {
  const s = ipfsService();
  res.json({ provider: s.provider, enabled: s.enabled, uploadsAllowed: s.uploadsAllowed, problems: s.problems, categories: Object.fromEntries(Object.entries(IPFS_CATEGORIES).map(([k, v]) => [k, { label: v.label, types: v.types, maxBytes: v.maxBytes }])) });
});

app.get('/api/operator/ipfs/assets', requireOperator, (_req, res) => {
  res.json({ assets: (db.state.ipfsAssets || []).map(operatorIpfsRecord) });
});

app.post('/api/operator/ipfs/assets', requireOperator, limits.ipfs, safeAsync(async (req, res) => {
  const service = ipfsService();
  if (!service.enabled) return res.status(503).json({ error: 'IPFS publishing is turned off on this server.', code: 'IPFS_DISABLED' });
  const { fileBase64, fileName, mimeType, category, assetKey, purpose, institutionId, attestation } = req.body || {};
  if (!ASSET_KEY_RE.test(String(assetKey || ''))) return res.status(400).json({ error: 'Give an asset key: 3–61 lower-case letters, digits or dashes (e.g. utm-certificate-template).', code: 'INVALID_ASSET_KEY' });
  const label = purpose === undefined || purpose === '' ? '' : safeLabel(purpose, 200);
  if (label === null) return res.status(422).json({ error: 'The purpose text must not contain personal data.', code: 'PERSONAL_DATA' });
  if (institutionId && !findInstitution(db.state, institutionId)) return res.status(404).json({ error: 'Institution not found.' });
  const base64 = String(fileBase64 || '').includes(',') ? String(fileBase64).split(',')[1] : String(fileBase64 || '');
  const bytes = Buffer.from(base64, 'base64');
  const checked = classifyForIpfs({ bytes, fileName, declaredMime: mimeType, category, attestation }, { state: db.state });
  if (!checked.ok) {
    audit(req, { action: 'ipfs.upload_refused', target: { type: 'ipfs_asset', id: String(assetKey).slice(0, 61) }, details: { code: checked.code, category: IPFS_CATEGORIES[category] ? category : 'unclassified' } });
    db.save(['audit'], { notify: false });
    return res.status(checked.status).json({ error: checked.error, code: checked.code });
  }
  const same = (db.state.ipfsAssets || []).filter((r) => r.assetKey === assetKey);
  if (same.some((r) => r.contentHash === checked.sha256)) return res.status(409).json({ error: 'This exact content is already published under this asset key.', code: 'ALREADY_PUBLISHED' });
  const version = Math.max(0, ...same.map((r) => r.version)) + 1;
  let out;
  try {
    out = await service.upload(bytes, { name: `trusttrace-${category}-${assetKey}-v${version}`, mimeType: checked.mimeType, keyvalues: { category, assetKey, version: String(version), contentHash: checked.sha256 } });
  } catch (err) {
    return ipfsRefusal(res, err);
  }
  const now = new Date().toISOString();
  const record = {
    id: `ipfs-${crypto.randomUUID().slice(0, 12)}`,
    cid: out.cid,
    contentHash: checked.sha256,
    mimeType: checked.mimeType,
    size: checked.size,
    category,
    assetKey,
    version,
    purpose: label || null,
    provider: service.provider,
    institutionId: institutionId || null,
    createdAt: now,
    createdBy: req.user.id,
    pinStatus: 'pinned',
    pinCheckedAt: now
  };
  db.state.ipfsAssets.push(record);
  audit(req, { action: 'ipfs.asset_published', institutionId: record.institutionId, target: { type: 'ipfs_asset', id: record.id }, details: { cid: record.cid, category, assetKey, version, provider: record.provider } });
  db.save(['ipfs']);
  res.json({ ok: true, asset: operatorIpfsRecord(record), message: `Published ${assetKey} v${version} to IPFS (${record.provider}).` });
}));

// Fetches the content back by CID, checks it against the recorded hash, and
// refreshes the pin status. Nothing is changed on IPFS.
app.post('/api/operator/ipfs/assets/:id/verify', requireOperator, limits.ipfs, safeAsync(async (req, res) => {
  const record = (db.state.ipfsAssets || []).find((r) => r.id === req.params.id);
  if (!record) return res.status(404).json({ error: 'IPFS record not found.' });
  const service = ipfsService();
  let bytes;
  let pinStatus = 'unknown';
  try {
    bytes = await service.retrieve(record.cid, { maxBytes: Math.min(IPFS_MAX_BYTES, record.size + 1024) });
    pinStatus = await service.pinStatus(record.cid).catch(() => 'unknown');
  } catch (err) {
    return ipfsRefusal(res, err);
  }
  const check = verifyContent(record, bytes);
  const now = new Date().toISOString();
  record.lastVerification = { ok: check.ok, at: now, problems: check.problems };
  record.pinStatus = pinStatus;
  record.pinCheckedAt = now;
  if (!check.ok) {
    audit(req, { action: 'ipfs.integrity_failed', target: { type: 'ipfs_asset', id: record.id }, details: { cid: record.cid, problems: check.problems } });
    console.error(`[ipfs] Integrity check failed for ${record.id}.`);
  }
  db.save(['ipfs'], { notify: false });
  res.status(check.ok ? 200 : 409).json({ ok: check.ok, asset: operatorIpfsRecord(record), problems: check.problems, ...(check.ok ? {} : { code: 'IPFS_INTEGRITY' }) });
}));

// ---------------------------------------------------------------------------
// Institution signing keys (Stage 5; Stage 9B). Every key-management action
// is rate limited, needs a reason and is recorded in the audit log. Private
// keys never leave the keyring; these answers carry public data only.
// ---------------------------------------------------------------------------
const keyPublicView = (k, inst) => ({
  keyId: k.keyId,
  institutionId: inst?.id || k.institutionId || null,
  institutionName: inst?.name || null,
  version: k.version,
  status: k.status,
  createdAt: k.createdAt || null,
  retiredAt: k.retiredAt || null,
  compromisedAt: k.compromisedAt || null
});

// The database registry's keys, with whether the keyring holds the private half
// (null when the keyring can't be read).
function registryKeyView(ringStatus, institutionId = null) {
  const inRing = new Set(ringStatus.keys.map((k) => k.keyId));
  return (db.state.institutions || [])
    .filter((inst) => !institutionId || inst.id === institutionId)
    .flatMap((inst) => (inst.signingKeys || []).map((k) => ({ ...keyPublicView(k, inst), inKeyring: ringStatus.state === 'corrupt' ? null : inRing.has(k.keyId) })));
}

app.get('/api/operator/keys', requireOperator, (_req, res) => {
  const { keys, ...summary } = keyring().status();
  const binding = keyringBinding(keyring(), db.state);
  res.json({ keyring: { ...summary, available: summary.configured }, binding: { state: binding.state, usable: binding.usable, message: binding.message }, keys, registry: registryKeyView({ ...summary, keys }) });
});

// Stage 9C: before a key is set up, the database gets its identity (saved
// first, so a keyring is never stamped with an identity the database lacks)
// and the keyring must belong to it.
// Stage 11: after a key change, the database records which keyring it uses
// (saved with the change that follows).
function recordKeyringIdQuietly(ring) {
  try {
    recordKeyringId(db.state, ring.header());
  } catch {
    // a damaged file is reported elsewhere
  }
}

// An older keyring that already holds keys and has no identity ('legacy') is
// left unbound: binding it is the explicit `npm run keyring -- bind` step.
async function keyringForThisDatabase(ring) {
  const binding = assertKeyringBinding(ring, db.state);
  if (binding.state === 'bound') return binding.databaseId;
  if (binding.state !== 'new-keyring' || !ring.available || ring.issuingDisabled) return null;
  const { databaseId, created } = ensureDatabaseId(db.state);
  if (created) await db.save(['registry'], { notify: false });
  return databaseId;
}

// One-time, explicit setup of an institution's signing key (Stage 9B): the
// only way a key is created apart from rotation. Signing never creates one.
async function initializeSigningKey(req, res, institution, { registrar = false } = {}) {
  const reason = String(req.body?.reason || '').trim().slice(0, 300);
  if (reason.length < 3) return res.status(400).json({ error: 'Give the reason for setting up the signing key (it is recorded).', code: 'REASON_REQUIRED' });
  const ring = keyring();
  if (registrar) {
    // A registrar may set up their institution's FIRST key only. After a key
    // was compromised or lost, a new one is the Platform Operator's decision.
    let ringHasKeys = false;
    try {
      ringHasKeys = ring.publicEntries().some((k) => k.institutionId === institution.id);
    } catch {
      ringHasKeys = false;
    }
    if ((institution.signingKeys || []).length || ringHasKeys) {
      return res.status(403).json({ error: 'Your institution has had a signing key before. After a key is compromised or lost, only the Platform Operator can set up a new one.', code: 'OPERATOR_ONLY' });
    }
  }
  // Stage 9C: after an older keyring backup was restored, the file can still
  // list a key as active that the registry knows is compromised or retired.
  // Refused (fail closed) until the operator re-applies that state.
  let behind = [];
  try {
    behind = keyringBehindRegistry(ring, db.state, institution.id);
  } catch {
    behind = [];
  }
  if (behind.length) {
    return res.status(409).json({
      error: `The keyring is older than the registry: it still lists ${behind.map((b) => `${b.keyId} as ${b.keyring}`).join(', ')}, but the registry has ${behind.map((b) => b.registry).join(', ')}. Mark the key compromised again (Platform Operator → keys) to bring the keyring up to date, then set up the new key.`,
      code: 'KEYRING_BEHIND_REGISTRY',
      keys: behind
    });
  }
  let entry;
  try {
    const databaseId = await keyringForThisDatabase(ring);
    entry = ring.initializeKey(institution, { databaseId });
  } catch (err) {
    return signingRefusal(res, err);
  }
  recordKeyringIdQuietly(ring);
  syncInstitutionKeys(db.state);
  audit(req, { action: 'institution_key.initialized', institutionId: institution.id, target: { type: 'signing_key', id: entry.keyId }, reason, details: { issuerDid: entry.issuerDid, version: entry.version } });
  db.save(['registry']);
  res.status(201).json({ ok: true, key: { keyId: entry.keyId, status: entry.status, version: entry.version, createdAt: entry.createdAt }, message: `${institution.name} can now sign credentials with ${entry.keyId}.` });
}

app.post('/api/operator/institutions/:id/keys/initialize', requireOperator, limits.keys, safeAsync(async (req, res) => {
  const inst = findInstitution(db.state, req.params.id);
  if (!inst) return res.status(404).json({ error: 'Institution not found.' });
  return initializeSigningKey(req, res, inst);
}));

// A registrar's view of their own institution's signing key (public data only).
app.get('/api/admin/signing-key', ...requireRegistrar, (req, res) => {
  const inst = institutionOf(req.user);
  const status = keyring().status();
  const keys = registryKeyView(status, inst.id);
  const active = keys.find((k) => k.status === 'active') || null;
  res.json({
    institution: { id: inst.id, name: inst.name },
    issuingAvailable: issuingAvailable() && status.healthy,
    keyringState: status.state,
    initialized: Boolean(active),
    activeKeyId: active?.keyId || null,
    keys
  });
});

app.post('/api/admin/signing-key/initialize', ...requireRegistrar, limits.keys, safeAsync((req, res) => initializeSigningKey(req, res, institutionOf(req.user), { registrar: true })));

app.post('/api/operator/institutions/:id/keys/rotate', requireOperator, limits.keys, safeAsync(async (req, res) => {
  const inst = findInstitution(db.state, req.params.id);
  const reason = String(req.body?.reason || '').trim().slice(0, 300);
  if (!inst) return res.status(404).json({ error: 'Institution not found.' });
  if (reason.length < 3) return res.status(400).json({ error: 'Give the reason for the rotation (it is recorded).', code: 'REASON_REQUIRED' });
  let entry;
  try {
    const databaseId = await keyringForThisDatabase(keyring());
    entry = keyring().rotate(inst, { databaseId });
  } catch (err) {
    return signingRefusal(res, err);
  }
  recordKeyringIdQuietly(keyring());
  syncInstitutionKeys(db.state);
  audit(req, { action: 'institution_key.rotated', institutionId: inst.id, target: { type: 'signing_key', id: entry.keyId }, reason });
  db.save(['registry']);
  res.json({ ok: true, key: entry && { keyId: entry.keyId, status: entry.status, createdAt: entry.createdAt }, message: `${inst.name} now signs with ${entry.keyId}; older keys stay valid for verification.` });
}));

// Marks a key compromised wherever it is recorded: the keyring and/or the
// database registry (Stage 9B: a key whose keyring file is lost can still be
// distrusted). Needs no keyring encryption key and works in verification-only
// mode. Only the exact key id is affected.
app.post('/api/operator/keys/compromised', requireOperator, limits.keys, (req, res) => {
  const keyId = String(req.body?.keyId || '').trim().slice(0, 300);
  const reason = String(req.body?.reason || '').trim().slice(0, 300);
  if (reason.length < 3) return res.status(400).json({ error: 'Give the reason (it is recorded).', code: 'REASON_REQUIRED' });
  if (!keyId) return res.status(400).json({ error: 'Give the key id.', code: 'KEY_ID_REQUIRED' });
  const ring = keyring();
  let ringEntry = null;
  let ringProblem = null;
  try {
    // Stage 9C: another database's keyring is never changed from here (its
    // key ids can repeat this database's); only this database is marked.
    const binding = keyringBinding(ring, db.state);
    if (!binding.usable && binding.state !== 'unknown') throw new SigningKeyError(binding.message, 'KEYRING_DATABASE_MISMATCH');
    ringEntry = ring.findEntry(keyId);
  } catch (err) {
    if (!(err instanceof SigningKeyError)) throw err;
    ringProblem = err;
  }
  const records = databaseKeyRecords(db.state, keyId);
  if (!ringEntry && !records.length) {
    // With a damaged keyring we can't tell whether the key exists there.
    if (ringProblem) return signingRefusal(res, ringProblem);
    return res.status(404).json({ error: 'No such key.', code: 'NO_SUCH_KEY' });
  }
  const found = [...(ringEntry ? [ringEntry] : []), ...records.map((r) => r.record)];
  if (found.every((k) => k.status === 'compromised')) {
    return res.status(409).json({ error: `${keyId} is already marked compromised.`, code: 'ALREADY_COMPROMISED' });
  }
  const conflict = new Set(found.map((k) => k.publicKeyHex)).size > 1;
  let keyringUpdated = false;
  if (ringEntry && ringEntry.status !== 'compromised') {
    try {
      keyringUpdated = ring.markCompromised(keyId).changed;
    } catch (err) {
      return signingRefusal(res, err);
    }
  }
  const now = new Date().toISOString();
  for (const { record } of records) if (record.status !== 'compromised') Object.assign(record, { status: 'compromised', compromisedAt: now });
  syncInstitutionKeys(db.state);
  const institutionId = ringEntry?.institutionId || records[0]?.institution.id || null;
  audit(req, {
    action: 'institution_key.compromised',
    institutionId,
    target: { type: 'signing_key', id: keyId },
    reason,
    details: { inKeyring: Boolean(ringEntry), inRegistry: records.length > 0, keyringUpdated, conflict, keyringProblem: ringProblem?.code || null }
  });
  db.save(['registry']);
  res.json({
    ok: true,
    keyringUpdated,
    registryUpdated: records.length > 0,
    conflict,
    ...(ringProblem ? { keyringProblem: ringProblem.code } : {}),
    message: `${keyId} is marked compromised: its signatures are no longer trusted. The institution needs a new signing key (set up by the Platform Operator) to keep issuing.`
  });
});

app.get('/api/operator/audit', requireOperator, (req, res) => {
  res.json({ entries: queryAudit(db.state.auditLog, auditFilters(req.query)), head: auditHead(db.state.auditLog), total: db.state.auditLog.length });
});

app.get('/api/operator/audit/verify', requireOperator, (_req, res) => {
  res.json(verifyAuditChain(db.state.auditLog));
});

app.get('/api/admin/audit', ...requireRegistrar, (req, res) => {
  // The institution filter is always the registrar's own; a requested one is ignored.
  const entries = queryAudit(db.state.auditLog, { ...auditFilters(req.query), institutionId: req.user.institutionId });
  res.json({ entries });
});

// No route changes or deletes audit entries, for any role.
app.all(['/api/operator/audit', '/api/operator/audit/:id', '/api/admin/audit', '/api/admin/audit/:id', '/api/audit', '/api/audit/:id'], (_req, res) =>
  res.status(405).json({ error: 'Audit entries can only be read; they are never changed or deleted.', code: 'AUDIT_APPEND_ONLY' })
);

// Demonstrates ERC-5192: transfers of a locked token always revert.
app.post('/api/credentials/:id/try-transfer', requireAuth, (req, res) => {
  const cred = db.state.credentials.find((c) => c.id === req.params.id);
  if (!cred || !mayManageCredential(req.user, cred)) {
    if (cred) auditDenied(req, 'not_permitted_for_credential');
    return res.status(404).json({ error: 'Credential not found.' });
  }
  // Stage 12: a SIMULATION for demonstration (nothing is sent to any chain).
  // v2 credentials have no holder wallet (they used to crash this route).
  const targetAddress = String(req.body.targetAddress || '0x71C7656EC7ab88b098defB751B7401B5f6d8976F').slice(0, 64);
  const tokenId = cred.tokenId || 0;
  const holder = String(cred.holderAddress || cred.subjectRef || 'unbound');
  const tx = logTx({
    blockNumber: db.state.meta.nextBlockNumber,
    event: 'REVERT: ErrSoulboundTokenLocked (ERC-5192)',
    method: `transferFrom(${holder.slice(0, 8)}…, ${targetAddress.slice(0, 8)}…, ${tokenId})`,
    tokenId,
    holderSoul: holder,
    ipfsCid: cred.ipfsCid,
    credentialHash: cred.credentialHash,
    consensus: 'IBFT 2.0 PoA — VM REVERT'
  });
  db.save(['txLogs']);
  res.status(400).json({
    simulated: true,
    reverted: true,
    standard: 'ERC-5192 Minimal Soulbound Token (EIP-5192)',
    contractAddress: db.state.meta.contractAddress,
    tokenId,
    holderSoul: holder,
    attemptedRecipient: targetAddress,
    lockedStatus: true,
    txHash: tx.txHash,
    evmError: `VM Exception while processing transaction: revert ErrSoulboundTokenLocked(${tokenId}) — soulbound credentials cannot be transferred.`
  });
});

// ---------------------------------------------------------------------------
// Public verification (QR / link / DID / raw VC)
// ---------------------------------------------------------------------------
function normalizeLookup(raw) {
  let q = String(raw || '').trim();
  if (/^https?:\/\//.test(q)) {
    try {
      const url = new URL(q);
      q = url.searchParams.get('cred') || url.searchParams.get('verify') || url.searchParams.get('student') || url.searchParams.get('did') || url.pathname.split('/').filter(Boolean).pop() || q;
    } catch {
      // keep as-is
    }
  }
  return q;
}

// Looking a candidate up by DID, student ID, wallet or credential reference
// (rather than by a link the student chose to share) needs an approved
// recruiter or registrar account, so anonymous visitors can't enumerate students.
const mayLookUpById = (u) => Boolean(u && isActive(u) && (u.role === 'recruiter' || u.role === 'admin'));
const profileFor = (viewer, candidate) => (isApprovedRecruiter(viewer) ? recruiterProfile(candidate) : publicProfile(candidate));
// Verification (QR codes, links, IDs) never says anything about the original
// file, whoever is asking: originals are only reachable through their own
// authorised endpoints.
const withoutOriginal = (view) => {
  if (view) delete view.original;
  return view;
};
const credentialFor = (viewer, cred) =>
  !cred
    ? null
    : withoutOriginal(
        cred.studentUserId === viewer?.id
          ? ownerCredential(cred)
          : isActiveRegistrar(viewer) && cred.institutionId && cred.institutionId === viewer.institutionId
          ? registrarCredentialView(viewer, cred)
          : publicCredential(cred)
      );
// Older permanent links — share codes derived from record ids, and portfolio
// QR codes that embed signed claims (#tt1=) — are no longer accepted. Only
// expiring, revocable share links are. Their holders must share a new QR code.
const LEGACY_LINK_UNSUPPORTED = {
  error: 'This older TrustTrace link is no longer supported. Ask the candidate for a new QR code.',
  code: 'LEGACY_LINK_UNSUPPORTED'
};

app.post('/api/verify', limits.verify, optionalAuth, safeAsync(async (req, res) => {
  const { credentialId, tokenId, rawVcJson, candidateLookup, simulateTamper = false, legacyPortfolio = false } = req.body;
  const viewer = req.user && isActive(req.user) ? req.user : null;
  const query = normalizeLookup(credentialId || candidateLookup);
  const qLower = query.toLowerCase();
  const now = Date.now();
  const visible = (c) => c.isPublic !== false && c.state !== 'Draft';
  // Private and draft credentials stay hidden from public lookups (any form of
  // ID), except for their owner and their institution's registrar.
  const viewerMaySee = (c) => visible(c) || viewer?.id === c.studentUserId || (isActiveRegistrar(viewer) && c.institutionId && c.institutionId === viewer.institutionId);

  let cred = null;
  let candidate = null;
  let link = null;

  // Older portfolio QR codes say so when they are sent (both clients set this flag).
  if (legacyPortfolio) return res.status(410).json(LEGACY_LINK_UNSUPPORTED);

  // 1. Shared links (expiring and revocable).
  let shared = null;
  const code = parseShareCode(credentialId || candidateLookup);
  if (code) {
    const stored = findShareLink(db.state, code);
    if (stored) {
      if (stored.revokedAt) return res.status(404).json({ error: 'This link has been withdrawn by its owner.', code: 'LINK_REVOKED' });
      if (Date.parse(stored.expiresAt) <= now) {
        return res.status(410).json({ error: 'This link has expired. Ask the candidate for a new TrustTrace QR code.', code: 'LINK_EXPIRED' });
      }
      const owner = db.findUserById(stored.ownerId);
      if (stored.kind === 'credential') {
        const c = db.state.credentials.find((x) => x.id === stored.targetId && x.studentUserId === stored.ownerId);
        shared = c ? { kind: 'credential', credential: c } : null;
      } else if (owner) {
        shared = { kind: 'portfolio', user: owner };
      }
      if (!shared) return res.status(404).json({ error: 'This link no longer points to a shared record.' });
      link = { kind: stored.kind, legacy: false, expiresAt: stored.expiresAt };
    } else if (resolveShareCode(db.state, code)) {
      // A permanent code derived from a record id (issued before expiring links).
      return res.status(410).json(LEGACY_LINK_UNSUPPORTED);
    }
    // A well-formed share link that matches nothing is simply not found (no sign-in prompt).
    if (!shared && /\/v\/|^trusttrace:v:|^[0-9a-z]{4}-?[0-9a-z]{4}$/i.test(String(credentialId || candidateLookup || '').trim())) {
      return res.status(404).json({ error: 'This TrustTrace link was not found.' });
    }
    if (shared?.kind === 'credential' && !visible(shared.credential)) {
      return res.status(404).json({ error: 'This credential is private or no longer shared.' });
    }
    if (shared?.kind === 'portfolio' && (shared.user.role !== 'student' || shared.user.pendingClaim)) {
      return res.status(404).json({ error: 'This link does not point to a student portfolio.' });
    }
  }

  if (shared?.kind === 'credential') {
    cred = shared.credential;
  } else if (shared?.kind === 'portfolio') {
    candidate = shared.user;
    const owned = db.state.credentials.filter((c) => c.studentUserId === candidate.id && visible(c));
    cred = owned.find((c) => c.state === 'Locked') || owned[0] || null;
  } else if (query || tokenId) {
    // 2. Direct lookups by reference.
    // Anyone signed in may look up their own records.
    const ownRecord =
      viewer &&
      (viewer.did?.toLowerCase() === qLower ||
        viewer.id.toLowerCase() === qLower ||
        db.state.credentials.some(
          (c) => c.studentUserId === viewer.id && (c.id.toLowerCase() === qLower || String(c.tokenId) === String(query || tokenId) || c.credentialHash?.toLowerCase() === qLower)
        ));
    if (!mayLookUpById(viewer) && !ownRecord) {
      return res.status(401).json({
        error: 'Sign in as a verified recruiter to look candidates up by ID or DID. Links and QR codes shared by students work for everyone.',
        code: 'SIGN_IN_REQUIRED'
      });
    }
    // Pseudonymous and on-chain references (holder DID, wallet address,
    // per-credential subject reference, credential hash, IPFS CID, token id)
    // resolve to a person only for the student and their own institution —
    // never for recruiters (Stage 5), so blockchain records stay pseudonymous.
    const mayResolve = (studentUserId, institutionId) =>
      viewer?.id === studentUserId || (isActiveRegistrar(viewer) && Boolean(institutionId) && institutionId === viewer.institutionId);
    if (query) {
      cred = db.state.credentials.find(
        (c) =>
          c.id.toLowerCase() === qLower ||
          `${CREDENTIAL_ID_PREFIX}${c.id}`.toLowerCase() === qLower ||
          ((String(c.tokenId) === query || c.ipfsCid?.toLowerCase() === qLower || c.credentialHash?.toLowerCase() === qLower || c.subjectRef?.toLowerCase() === qLower) &&
            mayResolve(c.studentUserId, c.institutionId))
      );
      if (!cred) {
        const students = db.state.users.filter((u) => u.role === 'student' && !u.pendingClaim);
        candidate = students.find(
          (u) => u.id.toLowerCase() === qLower || ((u.did?.toLowerCase() === qLower || u.walletAddress?.toLowerCase() === qLower) && mayResolve(u.id, u.institutionId))
        );
        if (!candidate) {
          // Student IDs are unique only within an institution: a registrar looks
          // in their own; anyone else only gets a match that is unambiguous.
          const byId = students.filter((u) => normalizeStudentId(u.studentId) === normalizeStudentId(query) && (!isActiveRegistrar(viewer) || u.institutionId === viewer.institutionId));
          candidate = byId.length === 1 ? byId[0] : null;
        }
        if (candidate) {
          const owned = db.state.credentials.filter((c) => c.studentUserId === candidate.id && visible(c));
          cred = owned.find((c) => c.state === 'Locked') || owned[0] || null;
        }
      }
    } else {
      cred = db.state.credentials.find((c) => Number(c.tokenId) === Number(tokenId) && mayResolve(c.studentUserId, c.institutionId)) || null;
    }
  }

  // Which signing scheme the credential uses (set once the credential is known).
  const signingKeyOf = (record) =>
    record?.verifiableCredential && isCredentialV2(record.verifiableCredential)
      ? { legacy: false, version: 2, keyId: record.verifiableCredential.verificationMethod, issuerDid: record.verifiableCredential.issuer?.id }
      : { legacy: true, version: 1, keyId: LEGACY_KEY_ID, label: 'Legacy shared registrar key (verification only)' };
  let signingKey = signingKeyOf(cred);

  // A credential file presented by someone (JSON upload, JSON QR) is only a
  // TrustTrace credential if the registry holds exactly that credential. Its
  // own signature and hash prove nothing on their own: the legacy signing key
  // is public, and the presented file carries its own "expected" hash.
  if (rawVcJson) {
    const match = registryMatchFor(rawVcJson);
    if (match.status !== 'registered') {
      const label = match.status === 'mismatch' ? 'Does not match the registered TrustTrace record' : 'Not registered in TrustTrace';
      return res.json({
        ok: true,
        registry: { status: match.status, label },
        signingKey,
        credential: null,
        candidate: null,
        candidateCredentials: [],
        link: null,
        presentedVc: null,
        verification: {
          overallValid: false,
          registered: false,
          reason:
            match.status === 'mismatch'
              ? 'This file claims to be a TrustTrace credential but differs from the registered record (it may have been altered, or belongs to another record). It cannot be trusted.'
              : 'No credential like this exists in the TrustTrace registry. A signature alone does not make it an issued TrustTrace credential.',
          steps: { step5_tokenState: { passed: false, statusLabel: label.toUpperCase() } }
        }
      });
    }
    cred = match.record;
    if (!candidate) candidate = db.findUserById(cred.studentUserId);
  } else if (cred && !viewerMaySee(cred)) {
    return res.status(404).json({ error: 'This credential is private or no longer shared.' });
  }
  if (cred && !candidate) candidate = db.findUserById(cred.studentUserId);

  const candidateCredentials = candidate ? db.state.credentials.filter((c) => c.studentUserId === candidate.id && visible(c)) : cred ? [cred] : [];
  signingKey = signingKeyOf(cred || candidateCredentials.find((c) => c.state === 'Locked') || candidateCredentials[0]);
  const shape = {
    candidate: candidate ? profileFor(viewer, candidate) : null,
    candidateCredentials: await Promise.all(candidateCredentials.map(async (c) => {
      const view = credentialFor(viewer, c);
      const chain = await chainSummary(c);
      return chain ? { ...view, chain } : view;
    })),
    link,
    signingKey
  };

  // The credential checked is always the registry's own copy (or a presented file identical to it).
  let vc = cred ? structuredClone(cred.verifiableCredential) : null;
  // A draft has no signature yet: an institution signs it when it approves.
  if (cred && !vc) {
    return res.json({
      ok: true,
      credential: credentialFor(viewer, cred),
      ...shape,
      registry: { status: 'registered', label: 'Awaiting review — not signed yet' },
      presentedVc: null,
      verification: {
        overallValid: false,
        registered: true,
        reason: 'This certificate has not been issued yet. It is signed by the reviewing institution when it is approved.',
        steps: { step5_tokenState: { passed: false, state: cred.state, statusLabel: `NOT ISSUED (STATE: ${String(cred.state).toUpperCase()} — NOT SIGNED YET)` } }
      }
    });
  }
  if (!vc && candidate) {
    return res.json({
      ok: true,
      credential: null,
      ...shape,
      registry: { status: 'registered', label: 'Registered in TrustTrace' },
      presentedVc: null,
      verification: { overallValid: true, reason: `${candidate.name}'s identity is registered. No public credentials yet.` }
    });
  }
  if (!vc) return res.status(404).json({ error: 'No matching credential, portfolio link, DID or student ID was found.' });
  signingKey = signingKeyOf(cred);

  if (simulateTamper) {
    if (isCredentialV2(vc)) {
      vc.credentialSubject.achievement.masteryScore = 100;
      vc.credentialSubject.achievement.title += ' [FORGED]';
    } else {
      vc.credentialSubject.masteryScore = 100;
      vc.credentialSubject.achievementTitle += ' [FORGED]';
    }
  }

  // The expected hash always comes from the registry record, never from the credential itself.
  const verification = verifyCredentialRecord(vc, cred);
  verification.registered = true;
  // The blockchain layer (Stage 7), reported separately; when it is on and the
  // record is there, an on-chain revocation or mismatch makes the result invalid.
  verification.blockchain = await chainVerification(cred, vc, verification.steps?.step3_hashComparison?.computedLocalHashZ);
  const bc = verification.blockchain;
  if (bc.status === 'registered' && (!bc.hashMatches || !bc.institutionMatches || bc.onChainStatus !== 'active')) {
    verification.overallValid = false;
    verification.steps.step5_tokenState.passed = false;
    verification.steps.step5_tokenState.statusLabel = bc.onChainStatus === 'revoked' ? 'REVOKED ON-CHAIN (BESU REGISTRY)' : 'DIFFERS FROM THE ON-CHAIN RECORD';
  }
  verification.legacySigningKey = signingKey.legacy;
  verification.trustBasis = signingKey.legacy ? 'registry' : 'signature-and-registry';
  if (!verification.overallValid && /^VALID/.test(verification.steps.step5_tokenState.statusLabel)) {
    // Signature and hash are fine, but the record isn't issued (e.g. a draft awaiting approval).
    verification.steps.step5_tokenState.statusLabel = `NOT ISSUED (STATE: ${String(cred.state).toUpperCase()})`;
  }
  if (signingKey.legacy && verification.overallValid) {
    // The legacy key is public, so the signature can't show who issued this; the registry record does.
    verification.steps.step5_tokenState.statusLabel = 'REGISTERED IN TRUSTTRACE · LEGACY SIGNING KEY (REGISTRY-CONFIRMED)';
    verification.reason =
      'This credential matches the TrustTrace registry record. It was signed with the legacy development key, which is publicly known, so the signature alone does not prove who issued it — the online registry record does.';
  }
  res.json({
    ok: true,
    credential: credentialFor(viewer, cred),
    ...shape,
    registry: { status: 'registered', label: 'Registered in TrustTrace' },
    presentedVc: vc,
    simulatedTamper: simulateTamper,
    verification
  });
}));

// Deterministic JSON (sorted keys) for comparing a presented credential with the registry copy.
function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .filter((k) => value[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

// Finds the registry record for a presented credential. "registered" only when
// the record with the same credential id exists, its stored hash equals the
// hash recomputed from the presented content, and the presented document is
// identical to the registered one (so unsigned fields can't be altered either).
// Verifies a credential against its registry record: the signature (v2:
// the institution's key; legacy: the old shared key) AND the registry —
// same hash as recorded, and currently issued (not revoked or a draft).
const isExpired = (vc) => Boolean(vc?.validUntil) && Date.parse(vc.validUntil) <= Date.now();

// The on-chain status of one credential, for verification responses; null
// when the blockchain layer is off (responses then stay exactly as before).
async function chainSummary(cred) {
  if (!chainService().enabled || !cred?.verifiableCredential) return null;
  const c = await chainVerification(cred, cred.verifiableCredential, cred.credentialHash);
  const { status, onChainStatus, hashMatches, institutionMatches, txHash, blockNumber } = c;
  return { status, ...(status === 'registered' ? { onChainStatus, hashMatches, institutionMatches } : {}), txHash: txHash || null, blockNumber: blockNumber ?? null };
}

function verifyCredentialRecord(vc, cred) {
  if (!isCredentialV2(vc)) return verifyVerifiableCredentialMath(vc, cred.credentialHash || '0x-missing-registry-hash', cred.state);
  const started = process.hrtime.bigint();
  const sig = verifyCredentialV2Signature(vc, db.state);
  const hashMatches = Boolean(sig.hash) && Boolean(cred.credentialHash) && sig.hash.toLowerCase() === String(cred.credentialHash).toLowerCase();
  const isNotRevoked = cred.state === 'Locked' || cred.state === 'Anchored';
  // validUntil is a signed field: past it, the credential is no longer valid
  // (the signature itself stays intact).
  const expired = isExpired(vc);
  const overallValid = sig.valid && hashMatches && isNotRevoked && !expired;
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  return {
    overallValid,
    expired,
    validUntil: vc?.validUntil || null,
    signatureFormat: 'v2',
    signatureValid: sig.valid,
    problems: sig.problems,
    latencyMs: Number(Math.max(elapsedMs, 0.5).toFixed(2)),
    nfr1TargetMs: 1500,
    nfr1Passed: elapsedMs < 1500,
    steps: {
      step1_ipfsPayload: { passed: !sig.problems.some((p) => p.startsWith('$')), schema: 'TrustTrace Credential v2 (W3C VC Data Model 2.0, canonical JSON)' },
      step2_didResolution: {
        passed: Boolean(sig.institution) && sig.keyStatus !== 'compromised' && sig.keyStatus !== 'unknown',
        issuerDid: sig.issuerDid,
        issuerName: sig.institution?.name || vc?.issuer?.name || '',
        keyId: sig.keyId,
        keyStatus: sig.keyStatus,
        signatureFormat: 'Credential v2 — institution key',
        legacy: false,
        curve: 'secp256r1 (NIST P-256)',
        publicKeyQx: sig.math.publicKeyQx,
        publicKeyQy: sig.math.publicKeyQy
      },
      step3_hashComparison: { passed: hashMatches, computedLocalHashZ: sig.hash, anchoredOnChainHash: cred.credentialHash || null },
      step4_ecdsaMath: { passed: sig.valid, curve: 'secp256r1', equations: sig.math.equations },
      step5_tokenState: {
        passed: overallValid,
        state: cred.state,
        erc5192Locked: true,
        statusLabel: !sig.valid ? 'SIGNATURE INVALID / TAMPERED' : !hashMatches ? 'DIFFERS FROM THE REGISTRY RECORD' : cred.state === 'Revoked' ? 'REVOKED' : expired ? `EXPIRED (${vc.validUntil.slice(0, 10)})` : isNotRevoked ? 'VALID & LOCKED (ERC-5192 SOULBOUND)' : 'NOT ISSUED'
      }
    }
  };
}

function registryMatchFor(presented) {
  if (!presented || typeof presented !== 'object' || !presented.credentialSubject || !presented.proof || !presented.id) return { status: 'not_registered' };
  const record = db.state.credentials.find((c) => c.verifiableCredential?.id && c.verifiableCredential.id === presented.id);
  if (!record) return { status: 'not_registered' };
  let recomputed = '';
  try {
    recomputed = isCredentialV2(presented)
      ? `0x${crypto.createHash('sha256').update(Buffer.from(canonicalCredentialV2(presented), 'utf8')).digest('hex')}`
      : computeCredentialHash(presented).bytes32Hash.toLowerCase();
  } catch {
    return { status: 'mismatch' };
  }
  const hashMatches = Boolean(record.credentialHash) && recomputed === String(record.credentialHash).toLowerCase();
  if (!hashMatches || stableJson(presented) !== stableJson(record.verifiableCredential)) return { status: 'mismatch' };
  return { status: 'registered', record };
}

// ---------------------------------------------------------------------------
// Expiring share links for QR codes (students share their own records)
// ---------------------------------------------------------------------------
app.post('/api/share-links', requireRole('student'), limits.shareLink, (req, res) => {
  const kind = req.body.kind === 'credential' ? 'credential' : 'portfolio';
  let targetId = req.user.id;
  if (kind === 'credential') {
    const cred = db.state.credentials.find((c) => c.id === req.body.credentialId && c.studentUserId === req.user.id);
    if (!cred) return res.status(404).json({ error: 'Credential not found.' });
    if (cred.isPublic === false || cred.state === 'Draft') return res.status(400).json({ error: 'Only public, issued credentials can be shared.' });
    targetId = cred.id;
  }
  const link = createShareLink(db.state, { ownerId: req.user.id, kind, targetId });
  db.save(['shareLinks'], { notify: false });
  res.json({ ok: true, code: link.code, path: `/v/${link.code}`, kind, expiresAt: link.expiresAt, ttlDays: SHARE_LINK_TTL_DAYS });
});

app.delete('/api/share-links/:code', requireAuth, (req, res) => {
  const link = findShareLink(db.state, parseShareCode(req.params.code));
  if (!link || link.ownerId !== req.user.id) return res.status(404).json({ error: 'Link not found.' });
  link.revokedAt = new Date().toISOString();
  db.save(['shareLinks'], { notify: false });
  res.json({ ok: true, message: 'Link withdrawn. QR codes that use it no longer work.' });
});

// ---------------------------------------------------------------------------
// Admin maintenance
// ---------------------------------------------------------------------------
app.post('/api/benchmark/run', requireRole('admin'), (req, res) => {
  // Uses a throwaway key generated for the run — never an institution or legacy key.
  res.json({ ok: true, benchmark: runLiveSystemBenchmark(Math.min(Number(req.body?.maxCredentials) || 50000, 50000)) });
});

app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found.' }));

app.use((err, _req, res, _next) => {
  // Body-parser errors: answer with a safe client error (no stack, no body echo).
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'This request is too large.', code: 'PAYLOAD_TOO_LARGE' });
  }
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'The request body is not valid JSON.', code: 'INVALID_JSON' });
  }
  if (err?.type === 'encoding.unsupported' || err?.type === 'charset.unsupported') {
    return res.status(415).json({ error: 'Unsupported request encoding.', code: 'UNSUPPORTED_ENCODING' });
  }
  if (err?.type === 'request.aborted') return res.status(400).end();
  console.error('[api]', err);
  res.status(500).json({ error: 'Something went wrong on the server.' });
});

// ---------------------------------------------------------------------------
// Production frontend
// ---------------------------------------------------------------------------
// Booth mode only: a full-screen QR code of the address guests' phones open
// (http://localhost:<port>/booth on the Mac). Refreshes itself, so it follows
// Wi-Fi changes. 404 outside booth mode.
app.get('/booth', async (_req, res) => {
  const info = lanInfo();
  if (!info.lan) return res.status(404).send('Not found');
  const url = info.preferred;
  const svg = url ? await QRCode.toString(url, { type: 'svg', errorCorrectionLevel: 'M', margin: 4, color: { dark: '#000000', light: '#ffffff' } }) : '';
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  res.set('Cache-Control', 'no-store');
  res.type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="10">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>TrustTrace — scan to open</title>
<style>html,body{margin:0;height:100%;background:#fff;color:#111;font-family:-apple-system,system-ui,sans-serif}
main{min-height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;padding:24px;box-sizing:border-box;text-align:center}
.qr{width:min(78vh,90vw);height:min(78vh,90vw)}.qr svg{width:100%;height:100%;display:block}
h1{margin:0;font-size:clamp(20px,3.2vw,34px)}p{margin:0;font-size:clamp(15px,2vw,22px);color:#444}code{font-size:clamp(16px,2.2vw,26px);color:#111}</style></head>
<body><main>${url ? `<h1>Scan with your phone camera to open TrustTrace</h1><div class="qr" role="img" aria-label="QR code for ${esc(url)}">${svg}</div>
<p>Or type <code>${esc(url)}</code> &middot; ${info.public ? 'works on any Wi-Fi or mobile data' : 'your phone must be on the same Wi-Fi as this Mac'}</p>`
    : '<h1>This Mac is not on a Wi-Fi network</h1><p>Join Wi-Fi or a hotspot; this page updates by itself.</p>'}</main></body></html>`);
});

const distDir = path.join(PROJECT_ROOT, 'dist');
if (fs.existsSync(distDir)) {
  app.use(
    express.static(distDir, {
      setHeaders(res, filePath) {
        if (filePath.includes(`${path.sep}assets${path.sep}`)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        if (filePath.endsWith('sw.js') || filePath.endsWith('index.html')) res.setHeader('Cache-Control', 'no-cache');
      }
    })
  );
  app.get('*', (_req, res) => res.sendFile(path.join(distDir, 'index.html')));
}

const PORT = process.env.PORT || 3001;
if (!process.env.VERCEL) {
  // Production connects to its database before accepting requests, and stops
  // if it can't (it never falls back to a local file).
  // So does local-only mode (Stage 9C demo): it must prove it is using the
  // separate local store before serving anything.
  if (isProduction() || localOnlyMode()) {
    try {
      await db.init();
    } catch (err) {
      console.error(`[TrustTrace] Not starting: ${err.message}`);
      process.exit(1);
    }
    if (localOnlyMode()) console.log(`[TrustTrace] Local-only mode: ${db.mode === 'json' ? 'local JSON store' : db.mode} in ${databaseConfig().dataDir}; MongoDB is disabled.`);
    const binding = keyringBinding(keyring(), db.state);
    if (!['bound', 'new-keyring'].includes(binding.state)) console.warn(`[keyring] Database binding: ${binding.state}. ${binding.message}`);
  }
  // HOST (Stage 10): which interface to listen on. Default unchanged (all
  // interfaces); the isolated demo uses 127.0.0.1 so only this computer can connect.
  const HOST = String(process.env.HOST || '').trim() || '0.0.0.0';
  const server = app.listen(PORT, HOST, () => {
    console.log(`[TrustTrace] API listening on http://${HOST}:${PORT}`);
    const booth = lanInfo();
    if (booth.lan) console.log(`[TrustTrace] Booth mode: other devices on this Wi-Fi can open ${booth.preferred || '(no Wi-Fi right now)'}${booth.name ? ` or ${booth.name}` : ''}.`);
    warmUpLayoutOcr();
  });
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') console.log(`[TrustTrace] Port ${PORT} is already in use; another instance is serving the API.`);
  });
}

export default app;
