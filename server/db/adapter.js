import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { getIssuerDIDDocument, SUBJECT_DID_PREFIX } from '../crypto/ecdsaEngine.js';
import { hashPassword } from '../services/auth.js';
import { publishChange } from '../services/events.js';
import { shareCodeFor } from '../services/shareLinks.js';
import { freezeAuditLog } from '../services/audit.js';
import { ensureInstitutionRegistry } from '../services/institutions.js';

// TRUSTTRACE_DATA_DIR lets tests run against a throwaway store.
const DATA_DIR = process.env.TRUSTTRACE_DATA_DIR
  ? path.resolve(process.env.TRUSTTRACE_DATA_DIR)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
const JSON_DB_PATH = path.join(DATA_DIR, 'trusttrace_db.json');
const LEGACY_JSON_DB_PATH = path.join(DATA_DIR, 'trusttrace-db.json');
const MAX_TX_LOGS = 500;

// Local-only mode (Stage 9C, isolated demo): TRUSTTRACE_LOCAL_ONLY=true means
// "never use MongoDB". It needs an explicit TRUSTTRACE_DATA_DIR, refuses
// production, and refuses to start if any MONGODB_URI reached the process
// (from the shell, a .env file or anywhere else) instead of quietly ignoring
// it. The URI is never printed.
export const localOnlyMode = (env = process.env) => String(env.TRUSTTRACE_LOCAL_ONLY || '').trim().toLowerCase() === 'true';
export function localOnlyProblems(env = process.env) {
  if (!localOnlyMode(env)) return [];
  const problems = [];
  if ((env.MONGODB_URI || '').trim()) problems.push('TRUSTTRACE_LOCAL_ONLY=true but a MONGODB_URI is set (value not shown). Refusing to start: local-only mode never connects to MongoDB.');
  if (env.NODE_ENV === 'production') problems.push('TRUSTTRACE_LOCAL_ONLY=true cannot be used with NODE_ENV=production.');
  if (!(env.TRUSTTRACE_DATA_DIR || '').trim()) problems.push('TRUSTTRACE_LOCAL_ONLY=true needs an explicit TRUSTTRACE_DATA_DIR (a separate demo data folder).');
  return problems;
}

/** Where this process's database lives (no secrets): for isolation checks. */
export function databaseConfig(env = process.env) {
  return {
    dataDir: DATA_DIR,
    jsonPath: JSON_DB_PATH,
    localOnly: localOnlyMode(env),
    mongoConfigured: Boolean((env.MONGODB_URI || '').trim()),
    adapter: localOnlyMode(env) || !(env.MONGODB_URI || '').trim() ? 'json-local' : 'mongodb',
    problems: localOnlyProblems(env)
  };
}
const DEMO_ACCOUNT_IDS = new Set(['demo-recruiter-global', 'demo-admin-registrar']);
const isProduction = () => process.env.NODE_ENV === 'production';

// Wallet identifiers only (Stage 5): a pseudonymous DID and address derived
// from the demo account's internal id — no email, student ID or name, and no
// private key or recovery phrase.
function walletIdentifiers(id) {
  const h = crypto.createHash('sha256').update(`trusttrace-demo-identity:${id}`).digest('hex');
  return { did: `${SUBJECT_DID_PREFIX}${h.slice(0, 32)}`, walletAddress: `0x${h.slice(24, 64)}` };
}

// Documents keep their app-level string `id`; Mongo's _id stays internal.
// `strict: false` lets VC payloads and forensic reports round-trip untouched.
const schemaOptions = { strict: false, versionKey: false };

const UserSchema = new mongoose.Schema(
  {
    id: { type: String, unique: true, index: true, required: true },
    name: String,
    email: { type: String, unique: true, sparse: true, lowercase: true, trim: true },
    passwordHash: String,
    role: { type: String, enum: ['student', 'recruiter', 'admin', 'operator'], default: 'student', index: true },
    institutionId: { type: String, index: true },
    accountStatus: { type: String, enum: ['verified', 'pending_verification', 'rejected'], default: 'verified', index: true },
    isDemo: Boolean,
    verificationProof: mongoose.Schema.Types.Mixed,
    verificationRequestedAt: String,
    verificationReviewedAt: String,
    verificationReviewedBy: String,
    verificationNote: String,
    authProviders: [{ provider: String, subject: String, linkedAt: String, _id: false }],
    avatarUrl: String,
    fieldOfStudy: String,
    studentId: String,
    university: String,
    program: String,
    headline: String,
    bio: String,
    location: String,
    visibleInTalentSearch: { type: Boolean, default: true },
    companyName: String,
    jobTitle: String,
    companyWebsite: String,
    companyRegId: String,
    departmentRole: String,
    did: { type: String, index: true },
    walletAddress: String,
    // Older records may still hold privateKeyHex / seedPhrase / publicKeyHex
    // (kept by strict:false); scripts/migrate-stage5.mjs removes the secrets.
    publicKeyHex: String,
    createdAt: String
  },
  schemaOptions
);

const CredentialSchema = new mongoose.Schema(
  {
    id: { type: String, unique: true, index: true, required: true },
    tokenId: { type: Number, index: true },
    studentUserId: { type: String, index: true },
    studentDid: String,
    studentName: String,
    achievementTitle: String,
    issuingOrganization: String,
    issuanceDate: String,
    competencyDomain: String,
    achievementType: String,
    requiresScoring: Boolean,
    achievementResult: String,
    attainedLevel: String,
    masteryScore: Number,
    state: { type: String, enum: ['Draft', 'Signed', 'Anchored', 'Locked', 'Revoked'], default: 'Locked', index: true },
    isPublic: { type: Boolean, default: true },
    credentialHash: { type: String, index: true },
    fileHash: String,
    ipfsCid: String,
    txHash: String,
    blockNumber: Number,
    institutionId: { type: String, index: true },
    verifiableCredential: mongoose.Schema.Types.Mixed,
    aiForensics: mongoose.Schema.Types.Mixed,
    revocationReason: String,
    createdAt: String
  },
  schemaOptions
);

const TxLogSchema = new mongoose.Schema(
  {
    id: { type: String, unique: true, index: true, required: true },
    txHash: String,
    blockNumber: { type: Number, index: true },
    event: String,
    method: String,
    tokenId: Number,
    holderSoul: String,
    ipfsCid: String,
    credentialHash: String,
    timestamp: String
  },
  schemaOptions
);

// Email sign-ups waiting for their confirmation link (Stage 1 closure). Kept
// out of the users collection so an unconfirmed address is never an account.
// One document per sign-up: a staff sign-up may carry an ID document.
const PendingRegistrationSchema = new mongoose.Schema(
  {
    id: { type: String, unique: true, index: true, required: true },
    email: { type: String, index: true, lowercase: true, trim: true },
    tokenHash: { type: String, index: true },
    expiresAt: String,
    createdAt: String
  },
  schemaOptions
);

// IPFS publication records (Stage 6): metadata only — the CID, content hash,
// type, size, purpose and provider of an approved public asset. Never the
// content itself, and never deleted by the app (unpinning is not deletion).
const IpfsAssetSchema = new mongoose.Schema(
  {
    id: { type: String, unique: true, index: true, required: true },
    cid: { type: String, index: true },
    contentHash: String,
    category: { type: String, index: true },
    assetKey: { type: String, index: true },
    version: Number,
    createdAt: String
  },
  schemaOptions
);

// Append-only, hash-chained audit log (Stage 2). The writer below only ever
// inserts new entries; it never replaces or deletes one.
const AuditEventSchema = new mongoose.Schema(
  {
    id: { type: String, unique: true, index: true, required: true },
    seq: { type: Number, unique: true, index: true },
    at: String,
    action: { type: String, index: true },
    institutionId: { type: String, index: true },
    hash: String,
    prevHash: String
  },
  schemaOptions
);

// Singleton document for ledger counters, registries and recruiter shortlists.
const SystemStateSchema = new mongoose.Schema(
  {
    _id: { type: String, default: 'system' },
    meta: mongoose.Schema.Types.Mixed,
    didRegistry: mongoose.Schema.Types.Mixed,
    logoRegistry: mongoose.Schema.Types.Mixed,
    recruiterShortlists: mongoose.Schema.Types.Mixed,
    institutions: mongoose.Schema.Types.Mixed,
    institutionRequests: mongoose.Schema.Types.Mixed,
    shareLinks: mongoose.Schema.Types.Mixed
  },
  schemaOptions
);

export function createDefaultLogoRegistry() {
  return [
    {
      id: 'reg-crest-uni',
      name: 'Official University Crest & Seal',
      issuerEntity: 'Global Institute of Technology',
      ruleType: 'Vector Emblem & Institutional Seal Match',
      minConfidenceThreshold: 80,
      active: true,
      updatedAt: '2026-10-01T08:00:00Z'
    },
    {
      id: 'reg-club-faculty',
      name: 'Authorized Faculty & Student Organization Stamps',
      issuerEntity: 'Academic Faculties & Accredited Student Societies',
      ruleType: 'Official Stamp & Advisor Counter-Signature',
      minConfidenceThreshold: 80,
      active: true,
      updatedAt: '2026-10-05T08:00:00Z'
    },
    {
      id: 'reg-sig-registrar',
      name: 'Registrar ECDSA & Document Geometry Rules',
      issuerEntity: 'Office of the Registrar',
      ruleType: 'Document Geometry & Metadata Integrity',
      minConfidenceThreshold: 80,
      active: true,
      updatedAt: '2026-10-10T08:00:00Z'
    }
  ];
}

// Fresh install: no students, no certificates, two demo accounts.
function createInitialState() {
  const demoRecruiter = {
    id: 'demo-recruiter-global',
    name: 'Alex Morgan',
    email: 'recruiter@company.com',
    passwordHash: hashPassword('recruiter123'),
    role: 'recruiter',
    isDemo: true,
    accountStatus: 'verified',
    authProviders: [],
    avatarUrl: '',
    companyName: 'Global Tech Corp',
    jobTitle: 'Talent Acquisition',
    companyWebsite: 'https://company.example',
    companyRegId: 'CORP-2026-8841',
    headline: 'Talent Acquisition at Global Tech Corp',
    bio: 'Verifies candidate credentials for Global Tech Corp.',
    location: 'Remote',
    ...walletIdentifiers('demo-recruiter-global'),
    createdAt: '2026-10-01T08:00:00Z'
  };

  const demoAdmin = {
    id: 'demo-admin-registrar',
    name: 'Dr. Sam Rivera',
    email: 'registrar@university.edu',
    passwordHash: hashPassword('admin123'),
    role: 'admin',
    isDemo: true,
    accountStatus: 'verified',
    authProviders: [],
    avatarUrl: '',
    university: 'Global Institute of Technology',
    departmentRole: 'Office of the Registrar',
    studentId: 'REG-UNI-001',
    headline: 'Credential Issuer · Office of the Registrar',
    bio: 'Issues and approves co-curricular micro-credentials.',
    location: 'Remote',
    ...walletIdentifiers('demo-admin-registrar'),
    createdAt: '2026-10-01T08:00:00Z'
  };

  return {
    meta: {
      version: '4.0.0',
      nextTokenId: 1001,
      nextBlockNumber: 48210,
      contractAddress: '0x5FbDB2315678afecb367f032d93F642f64180aa3',
      chainId: 1337,
      consensus: 'Hyperledger Besu IBFT 2.0 Proof-of-Authority (0 Gas Fee)'
    },
    didRegistry: [getIssuerDIDDocument()],
    logoRegistry: createDefaultLogoRegistry(),
    recruiterShortlists: {},
    institutions: [],
    institutionRequests: [],
    shareLinks: [],
    users: [demoRecruiter, demoAdmin],
    pendingRegistrations: [],
    ipfsAssets: [],
    auditLog: [],
    credentials: [],
    txLogs: [
      {
        id: 'tx-genesis-48209',
        txHash: '0x' + crypto.createHash('sha256').update('genesis-trusttrace-ibft').digest('hex'),
        blockNumber: 48209,
        event: 'DIDDocumentRegistered (Genesis)',
        method: 'constructor(string,string,string)',
        tokenId: 0,
        holderSoul: demoAdmin.walletAddress,
        ipfsCid: 'GENESIS_DID_REGISTRY',
        credentialHash: '0x' + '0'.repeat(63) + '1',
        gasUsed: 0,
        gasPriceGwei: 0,
        consensus: 'IBFT 2.0 PoA (0 Gas)',
        timestamp: new Date().toISOString()
      }
    ]
  };
}

function withDefaults(state) {
  state.meta ||= createInitialState().meta;
  state.didRegistry ||= [getIssuerDIDDocument()];
  state.logoRegistry ||= createDefaultLogoRegistry();
  state.recruiterShortlists ||= {};
  state.institutions ||= [];
  state.institutionRequests ||= [];
  state.shareLinks ||= [];
  state.users ||= [];
  state.pendingRegistrations ||= [];
  state.ipfsAssets ||= [];
  state.auditLog ||= [];
  state.credentials ||= [];
  state.txLogs ||= [];
  for (const user of state.users) {
    user.authProviders ||= [];
    if (user.email) user.email = user.email.toLowerCase();
    // Accounts created before verification existed were already trusted.
    user.accountStatus ||= 'verified';
    if (DEMO_ACCOUNT_IDS.has(user.id)) user.isDemo = true;
    user.shareCode ||= shareCodeFor(user.id);
  }
  for (const cred of state.credentials) cred.shareCode ||= shareCodeFor(cred.id);
  return state;
}

// Defaults plus the (idempotent, additive) institution migration.
// Exported for the offline migration script (scripts/migrate-stage2.mjs).
export function prepareState(state) {
  const ready = withDefaults(state);
  const migrated = ensureInstitutionRegistry(ready);
  // Audit entries are read-only in memory: application code can't edit them.
  freezeAuditLog(ready);
  return { state: ready, migrated };
}

function stripMongoFields(doc) {
  const { _id, __v, ...rest } = doc;
  return rest;
}

const byCreatedDesc = (a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''));

class TrustTraceDatabase {
  constructor() {
    this.mode = 'json';
    this.state = null;
    this.initialized = false;
    this.initPromise = null;
    this.models = null;
    this.snapshots = { users: new Map(), pendingRegistrations: new Map(), ipfsAssets: new Map(), credentials: new Map(), txLogs: new Map(), auditSeq: 0, system: '' };
    this.writeChain = Promise.resolve();
    this.lastLoadedAt = 0;
  }

  init() {
    if (this.initialized) {
      // Serverless instances don't share memory, so re-read the source of truth.
      if (this.mode === 'mongodb' && process.env.VERCEL && Date.now() - this.lastLoadedAt > 1500) {
        return this.loadFromMongo().catch(() => {});
      }
      return Promise.resolve();
    }
    this.initPromise ||= this.initialize();
    return this.initPromise;
  }

  async initialize() {
    const localOnly = localOnlyProblems();
    if (localOnly.length) {
      const failure = new Error(localOnly.join(' '));
      failure.code = 'LOCAL_ONLY_VIOLATION';
      throw failure;
    }
    const uri = localOnlyMode() ? '' : process.env.MONGODB_URI?.trim();
    if (uri) {
      try {
        await mongoose.connect(uri, { serverSelectionTimeoutMS: Number(process.env.MONGODB_TIMEOUT_MS) || 8000 });
        this.models = {
          User: mongoose.models.User || mongoose.model('User', UserSchema),
          Credential: mongoose.models.Credential || mongoose.model('Credential', CredentialSchema),
          TxLog: mongoose.models.TxLog || mongoose.model('TxLog', TxLogSchema),
          PendingRegistration: mongoose.models.PendingRegistration || mongoose.model('PendingRegistration', PendingRegistrationSchema),
          IpfsAsset: mongoose.models.IpfsAsset || mongoose.model('IpfsAsset', IpfsAssetSchema),
          AuditEvent: mongoose.models.AuditEvent || mongoose.model('AuditEvent', AuditEventSchema),
          SystemState: mongoose.models.SystemState || mongoose.model('SystemState', SystemStateSchema)
        };
        this.mode = 'mongodb';
        const hasData = await this.loadFromMongo();
        if (!hasData) {
          // First boot against an empty cluster: migrate the local JSON store if present.
          const local = this.readJsonFile();
          this.state = prepareState(local || createInitialState()).state;
          await this.flushToMongo();
          console.log('[db] Seeded MongoDB from', local ? 'local JSON store' : 'clean initial state');
        } else if (this.lastLoadMigrated) {
          await this.flushToMongo();
          console.log('[db] Added the institution registry fields to MongoDB (additive migration).');
        }
        this.initialized = true;
        return;
      } catch (err) {
        // Production never falls back to a local file: on most hosts it is
        // wiped on restart, so data would silently disappear.
        if (isProduction()) {
          console.error('[db] MongoDB is unavailable; refusing to continue in production:', err.message);
          this.mode = 'unavailable';
          this.models = null;
          await mongoose.disconnect().catch(() => {});
          const failure = new Error('The database is unavailable.');
          failure.code = 'DATABASE_UNAVAILABLE';
          throw failure;
        }
        console.error('[db] MongoDB unavailable, falling back to local JSON store (development only):', err.message);
        this.mode = 'json';
        this.models = null;
      }
    } else if (isProduction()) {
      const failure = new Error('MONGODB_URI is not set; production does not use the local JSON file.');
      failure.code = 'DATABASE_UNAVAILABLE';
      throw failure;
    }

    const local = this.readJsonFile({ raw: true });
    if (!local) {
      this.state = prepareState(createInitialState()).state;
      this.writeJsonFile();
    } else {
      const { state, migrated } = prepareState(local);
      this.state = state;
      if (migrated) {
        this.backupJsonFile('before-institution-registry');
        this.writeJsonFile();
        console.log('[db] Added the institution registry fields to the local store (additive migration; a backup was written first).');
      }
    }
    this.initialized = true;
  }

  // Copies the current JSON store aside before a migration rewrites it. Never overwrites a backup.
  backupJsonFile(label) {
    try {
      if (!fs.existsSync(JSON_DB_PATH)) return null;
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const target = path.join(DATA_DIR, `trusttrace_db.backup-${stamp}-${label}.json`);
      if (fs.existsSync(target)) return null;
      fs.copyFileSync(JSON_DB_PATH, target, fs.constants.COPYFILE_EXCL);
      return target;
    } catch (err) {
      console.error('[db] Could not back up the JSON store:', err.message);
      throw err;
    }
  }

  async loadFromMongo() {
    const { User, Credential, TxLog, SystemState, PendingRegistration, AuditEvent, IpfsAsset } = this.models;
    const [system, users, credentials, txLogs, pendingRegistrations, auditLog, ipfsAssets] = await Promise.all([
      SystemState.findById('system').lean(),
      User.find({}).lean(),
      Credential.find({}).lean(),
      TxLog.find({}).sort({ blockNumber: -1 }).limit(MAX_TX_LOGS).lean(),
      PendingRegistration.find({}).lean(),
      AuditEvent.find({}).sort({ seq: 1 }).lean(),
      IpfsAsset.find({}).lean()
    ]);
    if (!system && users.length === 0) return false;

    const { state, migrated } = prepareState({
      meta: system?.meta,
      didRegistry: system?.didRegistry,
      logoRegistry: system?.logoRegistry,
      recruiterShortlists: system?.recruiterShortlists,
      institutions: system?.institutions,
      institutionRequests: system?.institutionRequests,
      shareLinks: system?.shareLinks,
      users: users.map(stripMongoFields).sort(byCreatedDesc),
      pendingRegistrations: pendingRegistrations.map(stripMongoFields),
      ipfsAssets: ipfsAssets.map(stripMongoFields),
      auditLog: auditLog.map(stripMongoFields),
      credentials: credentials.map(stripMongoFields).sort(byCreatedDesc),
      txLogs: txLogs.map(stripMongoFields)
    });
    this.state = state;
    this.captureSnapshots();
    // Snapshots were taken after the migration, so mark everything it touched as dirty.
    if (migrated) {
      this.snapshots.users = new Map();
      this.snapshots.pendingRegistrations = new Map();
      this.snapshots.ipfsAssets = new Map();
      // (Audit entries were loaded from MongoDB, so they are already stored.)
      this.snapshots.credentials = new Map();
      this.snapshots.system = '';
    }
    this.lastLoadMigrated = migrated;
    this.lastLoadedAt = Date.now();
    return true;
  }

  captureSnapshots() {
    for (const key of ['users', 'pendingRegistrations', 'ipfsAssets', 'credentials', 'txLogs']) {
      this.snapshots[key] = new Map(this.state[key].map((d) => [d.id, JSON.stringify(d)]));
    }
    this.snapshots.auditSeq = this.state.auditLog.length ? this.state.auditLog[this.state.auditLog.length - 1].seq : 0;
    this.snapshots.system = JSON.stringify(this.systemDoc());
  }

  systemDoc() {
    const { meta, didRegistry, logoRegistry, recruiterShortlists, institutions, institutionRequests, shareLinks } = this.state;
    return { meta, didRegistry, logoRegistry, recruiterShortlists, institutions, institutionRequests, shareLinks };
  }

  // Writes only documents that changed since the last flush.
  async flushToMongo() {
    const { User, Credential, TxLog, SystemState, PendingRegistration, AuditEvent, IpfsAsset } = this.models;
    const collections = [
      ['users', User],
      ['pendingRegistrations', PendingRegistration],
      ['ipfsAssets', IpfsAsset],
      ['credentials', Credential],
      ['txLogs', TxLog]
    ];
    for (const [key, Model] of collections) {
      const previous = this.snapshots[key];
      const current = new Map(this.state[key].map((d) => [d.id, JSON.stringify(d)]));
      const ops = [];
      for (const [id, json] of current) {
        if (previous.get(id) !== json) {
          ops.push({ replaceOne: { filter: { id }, replacement: JSON.parse(json), upsert: true } });
        }
      }
      for (const id of previous.keys()) {
        // IPFS records are never deleted from the database.
        if (!current.has(id) && key !== 'ipfsAssets') ops.push({ deleteOne: { filter: { id } } });
      }
      if (ops.length) await Model.bulkWrite(ops, { ordered: false });
      this.snapshots[key] = current;
    }

    // Audit log: insert-only. Entries after the last written sequence number are
    // added; nothing already written is ever replaced or deleted.
    const fresh = this.state.auditLog.filter((e) => e.seq > (this.snapshots.auditSeq || 0));
    if (fresh.length) {
      await AuditEvent.insertMany(fresh.map((e) => JSON.parse(JSON.stringify(e))), { ordered: true });
      this.snapshots.auditSeq = fresh[fresh.length - 1].seq;
    }

    const system = JSON.stringify(this.systemDoc());
    if (system !== this.snapshots.system) {
      await SystemState.updateOne({ _id: 'system' }, { $set: JSON.parse(system) }, { upsert: true });
      this.snapshots.system = system;
    }
  }

  readJsonFile({ raw = false } = {}) {
    const candidates = [JSON_DB_PATH, LEGACY_JSON_DB_PATH].filter((p) => fs.existsSync(p));
    if (!candidates.length) return null;
    const newest = candidates.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
    try {
      const parsed = JSON.parse(fs.readFileSync(newest, 'utf-8'));
      return raw ? parsed : withDefaults(parsed);
    } catch (err) {
      console.error('[db] Could not parse', newest, err.message);
      return null;
    }
  }

  writeJsonFile() {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = `${JSON_DB_PATH}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf-8');
      fs.renameSync(tmp, JSON_DB_PATH);
    } catch (err) {
      console.error('[db] Failed to write JSON store:', err.message);
    }
  }

  // Persists the in-memory state and notifies connected clients.
  // Writes are serialized so concurrent requests can't interleave bulk ops.
  // notify: false persists without telling clients to refetch (token refreshes).
  save(topics = ['data'], { notify = true } = {}) {
    if (this.state.txLogs.length > MAX_TX_LOGS) this.state.txLogs.length = MAX_TX_LOGS;

    if (this.mode === 'mongodb') {
      this.writeChain = this.writeChain
        .then(() => this.flushToMongo())
        .catch((err) => console.error('[db] MongoDB write failed:', err.message));
    } else {
      this.writeJsonFile();
    }
    if (notify) publishChange(topics);
    return this.writeChain;
  }

  // Kept for existing call sites.
  saveToDisk() {
    return this.save();
  }

  async resetToInitialState() {
    this.state = prepareState(createInitialState()).state;
    await this.save();
  }

  findUserById(id) {
    return this.state?.users.find((u) => u.id === id) || null;
  }

  findUserByEmail(email) {
    const clean = String(email || '').trim().toLowerCase();
    return clean ? this.state.users.find((u) => u.email === clean) || null : null;
  }

  getStatus() {
    return {
      adapterMode: this.mode === 'mongodb' ? 'mongodb-atlas' : 'json-local',
      cloudConfigured: Boolean(process.env.MONGODB_URI),
      geminiVisionConfigured: Boolean(process.env.GEMINI_API_KEY) && (process.env.NODE_ENV === 'production' ? process.env.GEMINI_ENABLED === 'true' : process.env.GEMINI_ENABLED !== 'false'),
      totalUsers: this.state?.users?.length || 0,
      totalStudents: (this.state?.users || []).filter((u) => u.role === 'student').length,
      totalCredentials: this.state?.credentials?.length || 0,
      totalAnchoredSBTs: (this.state?.credentials || []).filter((c) => c.state === 'Locked').length,
      contractAddress: this.state?.meta?.contractAddress,
      consensus: this.state?.meta?.consensus
    };
  }
}

export const db = new TrustTraceDatabase();
