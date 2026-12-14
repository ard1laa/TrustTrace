// Stage 5: per-institution P-256 signing keys (encrypted keyring), canonical
// Credential v2, pseudonymous subjects, legacy verification, wallet secret
// cleanup and both QR types. Test-only keys; throwaway data folders only.
// Run: npm test
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { startServer, OPERATOR, JWT_SECRET, ROOT, TEST_KEYRING_KEY } from './helpers.mjs';
import { signLegacyForTests } from './legacyFixture.mjs';
import * as engine from '../server/crypto/ecdsaEngine.js';
import { createKeyring, keyringConfigProblems, SigningKeyError } from '../server/crypto/institutionKeys.js';
import { signCredentialV2, verifyCredentialV2Signature, syncInstitutionKeys } from '../server/crypto/credentialV2.js';
import { canonicalize, canonicalCredentialV2, validateCredentialV2, expandCredentialV2, compactCredentialV2, CanonicalError } from '../shared/credentialV2.js';
import { buildOfflineQr, decodeOfflineQr } from '../src/lib/portfolioQr.js';
import { verifyDigest, pointFromHex, sha256Hex as browserSha256 } from '../src/lib/p256.js';
import { hashPassword } from '../server/services/auth.js';
import { findWalletSecrets } from '../server/services/stage5Migration.js';

const PASSWORD = 'password123';
const SUBJECT_RE = /^did:trusttrace:subject:[a-f0-9]{32}$/;
const readDb = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'trusttrace_db.json'), 'utf8'));
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const tmpDir = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const newKek = () => crypto.randomBytes(32).toString('base64');
const SECRET_MARKERS = ['privateKeyHex', 'seedPhrase', 'encryptedPrivateKey', 'BEGIN PRIVATE KEY', '"d":"'];

function ringIn(dir, kek = newKek(), extra = {}) {
  return createKeyring({ KEYRING_ENCRYPTION_KEY: kek, KEYRING_PATH: path.join(dir, 'keys.json'), ...extra });
}
const inst = (code, id = `inst-${code.toLowerCase()}`) => ({ id, code, name: `University ${code}`, status: 'active' });
const subject = () => engine.newHolderIdentity().did;
const fields = (over = {}) => ({
  credentialId: `vc-${crypto.randomBytes(4).toString('hex')}`,
  subjectDid: subject(),
  issuanceDate: '2026-03-14',
  achievement: { title: 'Hackathon Finalist', category: 'Hackathon', issuingOrganization: 'Universiti Teknologi Malaysia', competencyDomain: 'Programming', attainedLevel: 'Advanced', masteryScore: 92, result: '2nd Place', description: null },
  eventOrganiser: 'Google Developer Group KL',
  ...over
});

// ---------------------------------------------------------------------------
describe('institution keys (encrypted keyring)', () => {
  const dir = tmpDir('tt-s5-ring-');
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('every institution gets its own random P-256 key, with the institution-specific key id', () => {
    const ring = ringIn(dir);
    const a = ring.initializeKey(inst('IPTA001'));
    const b = ring.initializeKey(inst('IPTS002'));
    assert.equal(a.keyId, 'did:trusttrace:institution:ipta001#key-1');
    assert.equal(b.keyId, 'did:trusttrace:institution:ipts002#key-1');
    assert.notEqual(a.publicKeyHex, b.publicKeyHex);
    assert.equal(a.publicKeyJwk.crv, 'P-256');
    assert.match(a.publicKeyHex, /^04[0-9a-f]{128}$/);
    assert.equal(ring.activeKey(inst('IPTA001')).keyId, a.keyId, 'reused, not regenerated');
    assert.throws(() => ring.initializeKey(inst('IPTA001')), (e) => e.code === 'KEY_ALREADY_ACTIVE', 'set-up is one-time');
    // Neither key is the old shared registrar key.
    assert.notEqual(a.publicKeyHex, engine.LEGACY_PUBLIC_KEY_HEX);
  });

  test('private keys are encrypted at rest; public listings carry no private material', () => {
    const file = path.join(dir, 'keys.json');
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.ok(!text.includes('BEGIN') && !text.includes('"d"'));
    const entry = JSON.parse(text).keys[0];
    assert.equal(entry.encryptedPrivateKey.alg, 'AES-256-GCM');
    for (const e of ringIn(dir).publicEntries()) assert.equal(e.encryptedPrivateKey, undefined);
  });

  test('missing, wrong or malformed keyring keys fail safely — never a fallback', () => {
    const none = createKeyring({ KEYRING_PATH: path.join(dir, 'keys.json'), KEYRING_ENCRYPTION_KEY: '', KEYRING_ENCRYPTION_KEY_FILE: '' });
    assert.equal(none.available, false);
    assert.throws(() => none.activeKey(inst('IPTA001')), (e) => e instanceof SigningKeyError && e.code === 'SIGNING_KEY_UNAVAILABLE');
    assert.throws(() => signCredentialV2({ institutions: [] }, inst('IPTA001'), fields(), none), (e) => e.code === 'SIGNING_KEY_UNAVAILABLE');
    const wrong = ringIn(dir, newKek());
    assert.throws(() => wrong.sign('did:trusttrace:institution:ipta001#key-1', Buffer.from('x')), (e) => e.code === 'KEK_INCORRECT');
    assert.ok(keyringConfigProblems({ KEYRING_ENCRYPTION_KEY: 'too-short' }).some((p) => /32 random bytes/.test(p)));
    assert.ok(keyringConfigProblems({}).some((p) => /KEYRING_ENCRYPTION_KEY/.test(p)));
    const corrupt = tmpDir('tt-s5-corrupt-');
    fs.writeFileSync(path.join(corrupt, 'keys.json'), '{not json');
    assert.throws(() => ringIn(corrupt).activeKey(inst('IPTA001')), (e) => e.code === 'KEYRING_CORRUPT');
    fs.rmSync(corrupt, { recursive: true, force: true });
    // An inactive or unregistered institution cannot sign.
    assert.throws(() => ringIn(dir).activeKey({ ...inst('IPTA009'), status: 'suspended' }), (e) => e.code === 'INSTITUTION_INACTIVE');
    assert.throws(() => signCredentialV2({ institutions: [] }, null, fields(), ringIn(dir)), (e) => e.code === 'NO_ISSUING_INSTITUTION');
  });

  test('rotation: key-2 signs new credentials, key-1 still verifies older ones; compromised keys are not trusted', () => {
    const d = tmpDir('tt-s5-rot-');
    const ring = ringIn(d);
    const i = inst('IPTA010');
    const state = { institutions: [{ ...i }] };
    ring.initializeKey(i);
    const before = signCredentialV2(state, i, fields(), ring);
    const k2 = ring.rotate(i);
    syncInstitutionKeys(state, ring);
    assert.equal(k2.keyId, 'did:trusttrace:institution:ipta010#key-2');
    const after2 = signCredentialV2(state, i, fields(), ring);
    assert.equal(after2.keyId, k2.keyId);
    assert.equal(verifyCredentialV2Signature(before.verifiableCredential, state, ring).valid, true, 'retired key still verifies');
    assert.equal(verifyCredentialV2Signature(before.verifiableCredential, state, ring).keyStatus, 'retired');
    assert.throws(() => ring.sign(before.keyId, Buffer.from('x')), (e) => e.code === 'KEY_NOT_ACTIVE', 'a retired key can no longer sign');
    ring.markCompromised(before.keyId);
    syncInstitutionKeys(state, ring);
    assert.equal(verifyCredentialV2Signature(before.verifiableCredential, state, ring).valid, false);
    fs.rmSync(d, { recursive: true, force: true });
  });

  test('a lost keyring never reuses a key id: the next key is a new version, and old credentials still verify', () => {
    const d = tmpDir('tt-s5-lost-');
    const i = inst('IPTA040');
    const state = { institutions: [{ ...i }] };
    const ring1 = ringIn(d);
    ring1.initializeKey(state.institutions[0]);
    const first = signCredentialV2(state, state.institutions[0], fields(), ring1);
    fs.rmSync(path.join(d, 'keys.json')); // the keyring file is lost; the database still has the public key
    fs.rmSync(path.join(d, 'keys.json.prev'), { force: true });
    const ring2 = ringIn(d);
    assert.throws(() => signCredentialV2(state, state.institutions[0], fields(), ring2), (e) => e.code === 'SIGNING_KEY_NOT_INITIALIZED', 'signing never recreates a lost key');
    ring2.initializeKey(state.institutions[0]); // the deliberate recovery step
    const second = signCredentialV2(state, state.institutions[0], fields(), ring2);
    assert.equal(first.keyId, 'did:trusttrace:institution:ipta040#key-1');
    assert.equal(second.keyId, 'did:trusttrace:institution:ipta040#key-2', 'no second, different key-1');
    assert.equal(state.institutions[0].signingKeys.find((k) => k.version === 1).status, 'retired');
    assert.equal(verifyCredentialV2Signature(first.verifiableCredential, state, ring2).valid, true);
    assert.equal(verifyCredentialV2Signature(second.verifiableCredential, state, ring2).valid, true);
    fs.rmSync(d, { recursive: true, force: true });
  });

  test('changing the keyring encryption key: older entries open with KEYRING_PREVIOUS_KEYS, then re-encrypt', () => {
    const d = tmpDir('tt-s5-kek-');
    const oldKek = newKek();
    const newOne = newKek();
    ringIn(d, oldKek).initializeKey(inst('IPTA020'));
    const rotated = ringIn(d, newOne, { KEYRING_PREVIOUS_KEYS: oldKek });
    assert.equal(rotated.reencryptAll(), 1);
    assert.ok(ringIn(d, newOne).sign('did:trusttrace:institution:ipta020#key-1', Buffer.from('ok')).length === 64);
    fs.rmSync(d, { recursive: true, force: true });
  });

  test('the legacy shared key cannot issue: no signing function exists, and it is not a v2 key', () => {
    assert.equal(engine.signVerifiableCredential, undefined);
    assert.equal(engine.generateStudentWalletIdentity, undefined);
    assert.deepEqual(engine.getIssuerDIDDocument().assertionMethod, []);
    assert.equal(engine.getIssuerDIDDocument().trusttraceKeyStatus, 'legacy-verification-only');
    const d = tmpDir('tt-s5-leg-');
    const ring = ringIn(d);
    const i = inst('IPTA030');
    const state = { institutions: [{ ...i }] };
    ring.initializeKey(i);
    const vc = structuredClone(signCredentialV2(state, i, fields(), ring).verifiableCredential);
    vc.verificationMethod = engine.LEGACY_KEY_ID;
    vc.proof.verificationMethod = engine.LEGACY_KEY_ID;
    assert.equal(verifyCredentialV2Signature(vc, state, ring).valid, false);
    fs.rmSync(d, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
describe('Credential v2 canonical form and signatures', () => {
  const dir = tmpDir('tt-s5-v2-');
  const ring = ringIn(dir);
  const A = inst('IPTA101');
  const B = inst('IPTA102');
  const state = { institutions: [{ ...A }, { ...B }] };
  ring.initializeKey(A);
  ring.initializeKey(B);
  const signed = signCredentialV2(state, A, fields({ achievement: { ...fields().achievement, title: 'Café — 学习 🎓 "Award"', description: 'Line one\nline two' } }), ring);
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('deterministic: key order never matters; the documented rules hold', () => {
    assert.equal(canonicalize({ b: 1, a: [2, null, 'x'] }), '{"a":[2,null,"x"],"b":1}');
    assert.equal(canonicalize({ a: 1, b: 2 }), canonicalize({ b: 2, a: 1 }));
    const reverseKeys = (v) => (Array.isArray(v) ? v.map(reverseKeys) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).reverse().map((k) => [k, reverseKeys(v[k])])) : v);
    const reordered = reverseKeys(signed.verifiableCredential);
    assert.notEqual(JSON.stringify(reordered), JSON.stringify(signed.verifiableCredential));
    assert.equal(canonicalCredentialV2(reordered), signed.canonical);
    assert.equal(`0x${crypto.createHash('sha256').update(signed.canonical, 'utf8').digest('hex')}`, signed.credentialHash);
    assert.equal(`0x${browserSha256(signed.canonical)}`, signed.credentialHash, 'the browser hash (UTF-8) is identical');
    assert.ok(!/\s(?=[{}:,\[\]])/.test(signed.canonical.replace(/"(?:[^"\\]|\\.)*"/g, '""')), 'no whitespace outside strings');
  });

  test('Unicode and dates: text is NFC-normalised at issuance; non-canonical input is refused', () => {
    const a = signed.verifiableCredential.credentialSubject.achievement;
    assert.equal(a.title, 'Café — 学习 🎓 "Award"'.normalize('NFC'));
    assert.equal(a.title, a.title.normalize('NFC'));
    assert.equal(a.description, 'Line one line two', 'control characters removed');
    assert.equal(signed.verifiableCredential.validFrom, '2026-03-14T00:00:00.000Z');
    assert.equal(signed.verifiableCredential.validUntil, null, 'optional fields are explicit nulls');
    assert.throws(() => canonicalize({ t: 'Café' }), CanonicalError);
    assert.throws(() => canonicalize({ t: 'a\u0007b' }), CanonicalError);
    assert.throws(() => canonicalize({ n: 1.5 }), CanonicalError);
    assert.throws(() => canonicalize({ x: undefined }), CanonicalError);
    assert.throws(() => canonicalize({ s: '\ud800' }), CanonicalError);
    const badDate = structuredClone(signed.verifiableCredential);
    badDate.validFrom = '2026-03-14';
    assert.ok(validateCredentialV2(badDate).some((p) => /validFrom/.test(p)));
  });

  test('a valid signature verifies with the issuing institution\'s key', () => {
    const r = verifyCredentialV2Signature(signed.verifiableCredential, state, ring);
    assert.equal(r.valid, true);
    assert.equal(r.hash, signed.credentialHash);
    assert.equal(r.keyId, 'did:trusttrace:institution:ipta101#key-1');
    assert.equal(r.institution.id, A.id);
    assert.equal(r.math.valid, true);
  });

  test('changing, removing or adding any signed field invalidates it', () => {
    const mutations = {
      id: (v) => (v.id = 'urn:trusttrace:vc:vc-other001'),
      issuerName: (v) => (v.issuer.name = 'Another University'),
      subject: (v) => (v.credentialSubject.id = subject()),
      title: (v) => (v.credentialSubject.achievement.title += '!'),
      category: (v) => (v.credentialSubject.achievement.category = 'Other'),
      organisation: (v) => (v.credentialSubject.achievement.issuingOrganization = 'X'),
      domain: (v) => (v.credentialSubject.achievement.competencyDomain = 'Leadership'),
      level: (v) => (v.credentialSubject.achievement.attainedLevel = 'Expert / Mastery'),
      score: (v) => (v.credentialSubject.achievement.masteryScore = 100),
      result: (v) => (v.credentialSubject.achievement.result = '1st Place'),
      description: (v) => (v.credentialSubject.achievement.description = null),
      organiser: (v) => (v.credentialSubject.event.organiser = null),
      validFrom: (v) => (v.validFrom = '2025-03-14T00:00:00.000Z'),
      validUntil: (v) => (v.validUntil = '2030-01-01T00:00:00.000Z'),
      type: (v) => v.type.push('Extra'),
      status: (v) => (v.credentialStatus.statusPurpose = 'none'),
      missingField: (v) => delete v.credentialSubject.achievement.result,
      extraField: (v) => (v.credentialSubject.name = 'Alice'),
      extraTopLevel: (v) => (v.expires = null),
      proofKey: (v) => (v.proof.verificationMethod = 'did:trusttrace:institution:ipta101#key-9')
    };
    for (const [name, mutate] of Object.entries(mutations)) {
      const vc = structuredClone(signed.verifiableCredential);
      mutate(vc);
      assert.equal(verifyCredentialV2Signature(vc, state, ring).valid, false, name);
    }
  });

  test('another institution\'s key cannot stand in: wrong key or wrong issuer is rejected', () => {
    const fromB = signCredentialV2(state, B, fields(), ring).verifiableCredential;
    // A's credential relabelled as B's key.
    const relabelled = structuredClone(signed.verifiableCredential);
    relabelled.issuer.id = 'did:trusttrace:institution:ipta102';
    relabelled.verificationMethod = fromB.verificationMethod;
    relabelled.proof.verificationMethod = fromB.verificationMethod;
    assert.equal(verifyCredentialV2Signature(relabelled, state, ring).valid, false);
    // B's signature put on A's credential.
    const swapped = structuredClone(signed.verifiableCredential);
    swapped.proof.proofValue = fromB.proof.proofValue;
    assert.equal(verifyCredentialV2Signature(swapped, state, ring).valid, false);
    // Claiming A as issuer while naming B's key.
    const crossed = structuredClone(fromB);
    crossed.issuer.id = 'did:trusttrace:institution:ipta101';
    assert.equal(verifyCredentialV2Signature(crossed, state, ring).valid, false);
  });

  test('the signed subject is pseudonymous and carries no personal data', () => {
    const vc = signed.verifiableCredential;
    assert.match(vc.credentialSubject.id, SUBJECT_RE);
    assert.deepEqual(Object.keys(vc.credentialSubject).sort(), ['achievement', 'event', 'id']);
    assert.throws(() => signCredentialV2(state, A, fields({ subjectDid: 'did:trusttrace:student:a21ec0001' }), ring), (e) => e.code === 'SUBJECT_NOT_PSEUDONYMOUS');
    // New holder identities: random, unrelated to anything personal.
    const ids = new Set(Array.from({ length: 50 }, () => engine.newHolderIdentity().did));
    assert.equal(ids.size, 50);
    for (const d of ids) assert.match(d, SUBJECT_RE);
  });
});

// ---------------------------------------------------------------------------
function sealScan(userId, { title, issuer, outcome = 'review' }) {
  const payload = {
    p: { userId, extracted: { achievementTitle: title, issuingOrganization: issuer, issuanceDate: '2026-03-01', competencyDomain: 'Leadership' }, forensics: { passed: true, outcome, reviewReasons: ['Gate 3: test'], fileHash: crypto.randomBytes(32).toString('hex'), overallConfidence: 70 } },
    exp: Math.floor(Date.now() / 1000) + 3600
  };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${crypto.createHmac('sha256', `${JWT_SECRET}:sealed`).update(body).digest('base64url')}`;
}
const STAFF_ID = { dataUrl: `data:image/png;base64,${Buffer.from('staff-id').toString('base64')}`, fileName: 'staff-id.png', mimeType: 'image/png' };

describe('issuing and verifying on the server', () => {
  let srv;
  let call;
  const w = {};
  const login = async (email, password = PASSWORD) => (await call('/auth/login', { method: 'POST', body: { email, password } })).data;
  const issue = (registrar, student, title) =>
    call('/credentials/issue', { method: 'POST', token: registrar.token, body: { studentUserId: student.user.id, achievementTitle: title, competencyDomain: 'Leadership', issuanceDate: '2026-02-01' } });

  before(async () => {
    srv = await startServer({}, { operator: true });
    call = srv.call;
    w.op = await login(OPERATOR.email, OPERATOR.password);
    const ipta = (await call('/institutions?category=IPTA')).data.institutions;
    w.utm = ipta.find((i) => i.acronym === 'UTM');
    w.um = ipta.find((i) => i.acronym === 'UM');
    for (const [key, i, email] of [['regUtm', w.utm, 'registrar@utm.edu.my'], ['regUm', w.um, 'registrar@um.edu.my']]) {
      const r = await call('/auth/register', { method: 'POST', body: { role: 'admin', name: `Registrar ${i.acronym}`, email, password: PASSWORD, institutionId: i.id, verificationProof: STAFF_ID } });
      await call(`/admin/access-requests/${r.data.user.id}/decision`, { method: 'POST', token: w.op.token, body: { decision: 'approve' } });
      w[key] = await login(email);
    }
    const student = async (name, email, i, studentId) =>
      (await call('/auth/register', { method: 'POST', body: { role: 'student', name, email, password: PASSWORD, fieldOfStudy: 'computer-science', institutionId: i.id, studentId } })).data;
    w.alice = await student('Alice Tan', 'alice@student.utm.my', w.utm, 'A21EC0001');
    w.chen = await student('Chen Wei', 'chen@siswa.um.edu.my', w.um, 'U2100123');
    const rec = await call('/auth/register', { method: 'POST', body: { role: 'recruiter', name: 'Rita Recruiter', email: 'rita@acme-hiring.com', password: PASSWORD, companyName: 'Acme Hiring' } });
    await call(`/admin/access-requests/${rec.data.user.id}/decision`, { method: 'POST', token: w.op.token, body: { decision: 'approve' } });
    w.rita = await login('rita@acme-hiring.com');
  });
  after(() => srv?.stop());

  test('new accounts get random pseudonymous DIDs and wallet addresses — no student ID, email or name', () => {
    for (const s of [w.alice, w.chen]) {
      assert.match(s.user.did, SUBJECT_RE);
      assert.ok(!s.user.did.includes(s.user.studentId.toLowerCase()));
      assert.match(s.user.walletAddress, /^0x[0-9a-f]{40}$/);
      assert.equal(s.user.publicKeyHex, undefined);
      for (const k of ['privateKeyHex', 'seedPhrase']) assert.equal(s.user[k], undefined);
    }
  });

  test('a registrar issues a v2 credential signed with their institution\'s own key; nothing personal is signed', async () => {
    const r = await issue(w.regUtm, w.alice, 'Hackathon Finalist');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const c = r.data.credential;
    w.aliceCred = c;
    const vc = c.verifiableCredential;
    assert.equal(c.state, 'Locked');
    assert.equal(vc.schema, 'trusttrace-credential-v2');
    assert.equal(vc.issuer.id, `did:trusttrace:institution:${w.utm.code.toLowerCase()}`);
    assert.equal(vc.verificationMethod, `${vc.issuer.id}#key-1`);
    assert.match(vc.credentialSubject.id, SUBJECT_RE);
    assert.notEqual(vc.credentialSubject.id, w.alice.user.did, 'a per-credential reference, not the holder DID');
    const text = JSON.stringify(vc);
    for (const pii of ['Alice', 'A21EC0001', 'alice@student.utm.my', w.alice.user.did, w.alice.user.walletAddress]) assert.ok(!text.includes(pii), pii);
    assert.equal(c.credentialHash, `0x${crypto.createHash('sha256').update(canonicalCredentialV2(vc), 'utf8').digest('hex')}`);
    // Each credential has its own subject reference.
    const second = (await issue(w.regUtm, w.alice, 'Debate Champion')).data.credential;
    assert.notEqual(second.verifiableCredential.credentialSubject.id, vc.credentialSubject.id);
  });

  test('keys are separate per institution, stored encrypted outside the database, and audited when set up (never by signing)', async () => {
    const chenCred = (await issue(w.regUm, w.chen, 'Robotics Award')).data.credential;
    assert.equal(chenCred.verifiableCredential.issuer.id, `did:trusttrace:institution:${w.um.code.toLowerCase()}`);
    const db = readDb(srv.dataDir);
    const dbText = JSON.stringify(db);
    for (const m of SECRET_MARKERS) assert.ok(!dbText.includes(m), `${m} in the database`);
    const utm = db.institutions.find((i) => i.id === w.utm.id);
    const um = db.institutions.find((i) => i.id === w.um.id);
    assert.equal(utm.signingKeys.length, 1);
    assert.notEqual(utm.signingKeys[0].publicKeyHex, um.signingKeys[0].publicKeyHex);
    const ringFile = path.join(srv.dataDir, 'keyring', 'institution-keys.json');
    assert.ok(fs.existsSync(ringFile));
    assert.equal(fs.statSync(ringFile).mode & 0o777, 0o600);
    // Every active institution's key was set up before start (the CLI, as an operator would);
    // issuing created none.
    const ringKeys = JSON.parse(fs.readFileSync(ringFile, 'utf8')).keys;
    const active = db.institutions.filter((i) => (i.status || 'active') === 'active').length;
    assert.equal(ringKeys.length, active);
    const setUp = db.auditLog.filter((e) => e.action === 'institution_key.initialized');
    assert.equal(setUp.length, active);
    assert.ok(setUp.every((e) => e.actor.role === 'operator-cli' && e.reason));
    assert.equal(db.auditLog.filter((e) => e.action === 'institution_key.created').length, 0);
  });

  test('drafts are unsigned; the approving institution signs (here the organiser)', async () => {
    const draft = await call('/credentials/issue', {
      method: 'POST',
      token: w.alice.token,
      body: { achievementTitle: 'Inter-university Hackathon', issuingOrganization: 'Universiti Malaya', competencyDomain: 'Leadership', issuanceDate: '2026-03-01', scanToken: sealScan(w.alice.user.id, { title: 'Inter-university Hackathon', issuer: 'Universiti Malaya' }) }
    });
    assert.equal(draft.status, 200, JSON.stringify(draft.data));
    assert.equal(draft.data.credential.state, 'Draft');
    assert.equal(draft.data.credential.verifiableCredential, null);
    assert.equal(draft.data.credential.credentialHash, null);
    const decision = await call(`/credentials/${draft.data.credential.id}/review`, { method: 'POST', token: w.regUm.token, body: { decision: 'approve', reason: 'On our list' } });
    assert.equal(decision.status, 200, JSON.stringify(decision.data));
    const stored = readDb(srv.dataDir).credentials.find((c) => c.id === draft.data.credential.id);
    assert.equal(stored.state, 'Locked');
    assert.equal(stored.verifiableCredential.issuer.id, `did:trusttrace:institution:${w.um.code.toLowerCase()}`);
    assert.equal(stored.issuerInstitutionId, w.um.id);
  });

  test('registry-bound verification: valid; a modified copy fails; labels say v2 (not legacy)', async () => {
    const link = await call('/share-links', { method: 'POST', token: w.alice.token, body: { kind: 'credential', credentialId: w.aliceCred.id } });
    const r = await call('/verify', { method: 'POST', body: { candidateLookup: link.data.path } });
    assert.equal(r.status, 200);
    assert.equal(r.data.verification.overallValid, true);
    assert.equal(r.data.signingKey.legacy, false);
    assert.equal(r.data.verification.steps.step2_didResolution.keyId, w.aliceCred.verifiableCredential.verificationMethod);
    assert.equal(r.data.verification.steps.step4_ecdsaMath.passed, true);
    const altered = structuredClone(w.aliceCred.verifiableCredential);
    altered.credentialSubject.achievement.masteryScore = 100;
    const presented = await call('/verify', { method: 'POST', body: { rawVcJson: altered } });
    assert.equal(presented.data.registry.status, 'mismatch');
    assert.equal(presented.data.verification.overallValid, false);
    const tampered = await call('/verify', { method: 'POST', token: w.alice.token, body: { credentialId: w.aliceCred.id, simulateTamper: true } });
    assert.equal(tampered.data.verification.overallValid, false);
    assert.equal(tampered.data.verification.steps.step4_ecdsaMath.passed, false);
  });

  test('the pseudonymous reference ↔ person mapping is not revealed to recruiters or the public', async () => {
    const search = await call('/recruiter/search?q=Alice', { token: w.rita.token });
    const text = JSON.stringify(search.data);
    assert.ok(!text.includes(w.alice.user.did) && !text.includes(w.alice.user.walletAddress), 'no holder DID or wallet in search');
    assert.equal(search.data.students[0].did, undefined);
    assert.equal(search.data.credentials[0].studentDid, undefined);
    const vc = w.aliceCred.verifiableCredential;
    for (const lookup of [w.alice.user.did, w.alice.user.walletAddress, w.aliceCred.credentialHash, w.aliceCred.ipfsCid, vc.credentialSubject.id, String(w.aliceCred.tokenId)]) {
      const r = await call('/verify', { method: 'POST', token: w.rita.token, body: { candidateLookup: lookup } });
      assert.equal(r.status, 404, `recruiter resolved ${lookup}`);
      const anon = await call('/verify', { method: 'POST', body: { candidateLookup: lookup } });
      assert.ok([401, 404].includes(anon.status), `anonymous resolved ${lookup}`);
    }
    // The student's own institution may resolve it (authorised staff).
    const asRegistrar = await call('/verify', { method: 'POST', token: w.regUtm.token, body: { candidateLookup: w.aliceCred.credentialHash } });
    assert.equal(asRegistrar.status, 200);
    assert.equal(asRegistrar.data.candidate.id, w.alice.user.id);
    const otherRegistrar = await call('/verify', { method: 'POST', token: w.regUm.token, body: { candidateLookup: w.alice.user.did } });
    assert.equal(otherRegistrar.status, 404);
  });

  test('the live status check answers only for an exact id + hash, and names nobody', async () => {
    const id = `urn:trusttrace:vc:${w.aliceCred.id}`;
    const ok = await call('/verify/status', { method: 'POST', body: { credentials: [{ id, hash: w.aliceCred.credentialHash }] } });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.data.results[0], { id, status: 'registered', state: 'Locked', valid: true, revoked: false, expired: false, keyStatus: 'active' });
    const text = JSON.stringify(ok.data);
    for (const pii of ['Alice', w.alice.user.id, w.alice.user.did]) assert.ok(!text.includes(pii));
    const guessed = await call('/verify/status', { method: 'POST', body: { credentials: [{ id, hash: `0x${'0'.repeat(64)}` }, { id: 'urn:trusttrace:vc:vc-nothere', hash: w.aliceCred.credentialHash }] } });
    assert.deepEqual(guessed.data.results.map((r) => r.status), ['not_registered', 'not_registered']);
  });

  test('public key registry: every institution\'s public keys plus the legacy key, never private material', async () => {
    const r = await call('/did/registry');
    assert.equal(r.status, 200);
    const text = JSON.stringify(r.data);
    for (const m of SECRET_MARKERS) assert.ok(!text.includes(m), m);
    const utm = r.data.institutions.find((d) => d.id === `did:trusttrace:institution:${w.utm.code.toLowerCase()}`);
    assert.equal(utm.verificationMethod[0].trusttraceKeyStatus, 'active');
    assert.equal(r.data.legacy.trusttraceKeyStatus, 'legacy-verification-only');
  });

  test('Offline QR: built by the website, verified with only the public keys (no server), then live status', async () => {
    const mine = (await call('/users', { token: w.alice.token })).data.credentials;
    const qr = buildOfflineQr(mine, 'https://trusttrace.example');
    assert.ok(qr.count >= 1);
    assert.match(qr.url, /^https:\/\/trusttrace\.example\/verify#tt2=[A-Za-z0-9_-]+$/);
    assert.ok(qr.url.length <= 1600);
    const payloadText = Buffer.from(qr.url.split('#tt2=')[1], 'base64url').toString('utf8');
    for (const pii of ['Alice', 'A21EC0001', 'alice@', w.alice.user.did, 'original', 'studentId']) assert.ok(!payloadText.includes(pii), pii);
    // Verify exactly as a browser would, using only the cached public keys.
    const registry = (await call('/did/registry')).data;
    const keys = new Map(registry.institutions.flatMap((d) => d.verificationMethod.map((m) => [m.id, pointFromHex(m.publicKeyHex)])));
    for (const compact of decodeOfflineQr(qr.url).c) {
      const vc = expandCredentialV2(compact);
      assert.deepEqual(validateCredentialV2(vc), []);
      const hash = browserSha256(canonicalCredentialV2(vc));
      const sig = Buffer.from(vc.proof.proofValue, 'base64url').toString('hex');
      assert.equal(verifyDigest(hash, sig.slice(0, 64), sig.slice(64), keys.get(vc.verificationMethod)), true);
      assert.deepEqual(compactCredentialV2(vc), compact);
      // Changing the embedded data breaks the signature.
      const forged = expandCredentialV2({ ...compact, t: `${compact.t} (forged)` });
      assert.equal(verifyDigest(browserSha256(canonicalCredentialV2(forged)), sig.slice(0, 64), sig.slice(64), keys.get(vc.verificationMethod)), false);
    }
    // Live status (when online): revocation is visible.
    const first = decodeOfflineQr(qr.url).c[0];
    const vc0 = expandCredentialV2(first);
    const hash0 = `0x${browserSha256(canonicalCredentialV2(vc0))}`;
    await call(`/credentials/${first.i}/revoke`, { method: 'POST', token: w.regUtm.token, body: { reason: 'Issued in error' } });
    const status = await call('/verify/status', { method: 'POST', body: { credentials: [{ id: vc0.id, hash: hash0 }] } });
    assert.equal(status.data.results[0].status, 'registered');
    assert.equal(status.data.results[0].revoked, true);
    assert.equal(status.data.results[0].valid, false);
  });

  test('Quick scan link: opens the verification page data without personal identifiers or originals', async () => {
    const fresh = (await issue(w.regUtm, w.alice, 'Quick Scan Award')).data.credential;
    const link = await call('/share-links', { method: 'POST', token: w.alice.token, body: { kind: 'credential', credentialId: fresh.id } });
    assert.match(link.data.path, /^\/v\/[0-9a-z]{8}$/);
    const r = await call('/verify', { method: 'POST', body: { candidateLookup: `https://trusttrace.example${link.data.path}` } });
    assert.equal(r.status, 200);
    const text = JSON.stringify(r.data);
    for (const pii of ['A21EC0001', 'alice@student.utm.my', w.alice.user.did, w.alice.user.walletAddress, '"original"']) assert.ok(!text.includes(pii), pii);
    assert.equal(r.data.verification.overallValid, true);
  });

  test('the retired #tt1 Offline QR is refused', async () => {
    const r = await call('/verify', { method: 'POST', body: { candidateLookup: 'https://x/verify?did=x#tt1=abc', legacyPortfolio: true } });
    assert.equal(r.status, 410);
  });

  test('Platform Operator rotates keys and marks compromised keys; others cannot', async () => {
    assert.equal((await call(`/operator/institutions/${w.utm.id}/keys/rotate`, { method: 'POST', token: w.regUtm.token, body: { reason: 'nope' } })).status, 403);
    const rot = await call(`/operator/institutions/${w.utm.id}/keys/rotate`, { method: 'POST', token: w.op.token, body: { reason: 'Annual rotation' } });
    assert.equal(rot.status, 200, JSON.stringify(rot.data));
    assert.match(rot.data.key.keyId, /#key-2$/);
    const fresh = (await issue(w.regUtm, w.alice, 'After Rotation')).data.credential;
    assert.match(fresh.verifiableCredential.verificationMethod, /#key-2$/);
    const old = await call('/verify', { method: 'POST', token: w.alice.token, body: { credentialId: w.aliceCred.id } });
    assert.equal(old.data.verification.steps.step4_ecdsaMath.passed, true, 'key-1 credentials still verify');
    const keys = await call('/operator/keys', { token: w.op.token });
    assert.ok(!JSON.stringify(keys.data).includes('encryptedPrivateKey'));
    const comp = await call('/operator/keys/compromised', { method: 'POST', token: w.op.token, body: { keyId: rot.data.key.keyId, reason: 'Laptop lost' } });
    assert.equal(comp.status, 200);
    const after = await call('/verify', { method: 'POST', token: w.alice.token, body: { credentialId: fresh.id } });
    assert.equal(after.data.verification.overallValid, false, 'signatures by a compromised key are not trusted');
    assert.ok(readDb(srv.dataDir).auditLog.some((e) => e.action === 'institution_key.compromised'));
  });

  test('no API response exposes private keys, wallet secrets or keyring material', async () => {
    const responses = [
      await call('/users', { token: w.alice.token }),
      await call('/users', { token: w.regUtm.token }),
      await call('/users', { token: w.rita.token }),
      await call('/auth/me', { token: w.alice.token }),
      await call('/status'),
      await call('/did/registry'),
      await call('/did/issuer'),
      await call('/operator/keys', { token: w.op.token }),
      await call('/recruiter/search?q=', { token: w.rita.token })
    ];
    for (const r of responses) {
      const text = JSON.stringify(r.data);
      for (const m of SECRET_MARKERS) assert.ok(!text.includes(m), `${m} leaked`);
    }
  });
});

describe('issuing fails safely without the keyring', () => {
  test('no keyring key: nothing is signed or locked (503); drafts still work; verification still works', async () => {
    const srv = await startServer({ KEYRING_ENCRYPTION_KEY: '' }, { operator: true });
    try {
      const op = (await srv.call('/auth/login', { method: 'POST', body: { email: OPERATOR.email, password: OPERATOR.password } })).data;
      const utm = (await srv.call('/institutions?category=IPTA')).data.institutions.find((i) => i.acronym === 'UTM');
      const reg = await srv.call('/auth/register', { method: 'POST', body: { role: 'admin', name: 'Reg', email: 'registrar@utm.edu.my', password: PASSWORD, institutionId: utm.id, verificationProof: STAFF_ID } });
      await srv.call(`/admin/access-requests/${reg.data.user.id}/decision`, { method: 'POST', token: op.token, body: { decision: 'approve' } });
      const registrar = (await srv.call('/auth/login', { method: 'POST', body: { email: 'registrar@utm.edu.my', password: PASSWORD } })).data;
      const alice = (await srv.call('/auth/register', { method: 'POST', body: { role: 'student', name: 'Alice Tan', email: 'alice@student.utm.my', password: PASSWORD, institutionId: utm.id } })).data;
      const r = await srv.call('/credentials/issue', { method: 'POST', token: registrar.token, body: { studentUserId: alice.user.id, achievementTitle: 'X', competencyDomain: 'Leadership' } });
      assert.equal(r.status, 503);
      assert.equal(r.data.code, 'SIGNING_DISABLED');
      assert.equal(readDb(srv.dataDir).credentials.length, 0, 'nothing half-issued');
      assert.ok(!fs.existsSync(path.join(srv.dataDir, 'keyring')), 'no keyring created, and no fallback key used');
      const draft = await srv.call('/credentials/issue', { method: 'POST', token: alice.token, body: { achievementTitle: 'D', issuingOrganization: 'UTM', competencyDomain: 'Leadership', scanToken: sealScan(alice.user.id, { title: 'D', issuer: 'UTM' }) } });
      assert.equal(draft.status, 200);
      const approve = await srv.call(`/credentials/${draft.data.credential.id}/review`, { method: 'POST', token: registrar.token, body: { decision: 'approve' } });
      assert.equal(approve.status, 503);
      assert.equal(readDb(srv.dataDir).credentials[0].state, 'Draft', 'the decision was not recorded half-way');
      assert.equal((await srv.call('/status')).data.status.issuingEnabled, false);
    } finally {
      srv.stop();
    }
  });
});

// ---------------------------------------------------------------------------
// Legacy credentials and wallet secrets in an existing store.
function legacyStore() {
  const signed = signLegacyForTests({
    id: 'urn:trusttrace:vc:vc-legacy01',
    issuanceDate: '2026-03-01T00:00:00.000Z',
    credentialSubject: { id: 'did:trusttrace:student:msu0001', name: 'Old Student', studentId: 'MSU0001', achievementTitle: 'Old Award', issuingOrganization: 'MSU', competencyDomain: 'Leadership', attainedLevel: 'Expert / Mastery', masteryScore: 100 }
  });
  return {
    signed,
    db: {
      meta: { version: '4.0.0', nextTokenId: 1003, nextBlockNumber: 48300 },
      users: [
        // Obsolete wallet secrets: made-up test values, as older records held them.
        { id: 'user-s1', name: 'Old Student', email: 's1@student.msu.edu.my', role: 'student', university: 'MSU', studentId: 'MSU0001', did: 'did:trusttrace:student:msu0001', walletAddress: '0x' + '1'.repeat(40), publicKeyHex: '0x04' + 'a'.repeat(64), privateKeyHex: '0xTEST-NOT-A-REAL-KEY', seedPhrase: 'test only not a real phrase', passwordHash: hashPassword(PASSWORD), accountStatus: 'verified', createdAt: '2026-01-01T00:00:00Z' },
        { id: 'user-r1', name: 'Old Registrar', email: 'reg@msu.edu.my', role: 'admin', university: 'Management and Science University', did: 'did:trusttrace:university-registrar', privateKeyHex: '0xTEST-2', seedPhrase: 'test only two', passwordHash: hashPassword(PASSWORD), accountStatus: 'verified', createdAt: '2026-01-01T00:00:00Z' }
      ],
      credentials: [
        { id: 'vc-legacy01', tokenId: 1001, studentUserId: 'user-s1', studentName: 'Old Student', studentDid: 'did:trusttrace:student:msu0001', achievementTitle: 'Old Award', issuingOrganization: 'MSU', competencyDomain: 'Leadership', attainedLevel: 'Expert / Mastery', masteryScore: 100, issuanceDate: '2026-03-01T00:00:00.000Z', state: 'Locked', isPublic: true, credentialHash: signed.credentialHash, verifiableCredential: signed.verifiableCredential, createdAt: '2026-03-01T00:00:00Z' }
      ],
      logoRegistry: [],
      txLogs: []
    }
  };
}

describe('legacy credentials and wallet secrets on an existing store', () => {
  let srv;
  const { db, signed } = legacyStore();
  before(async () => {
    srv = await startServer({}, { prepare: (dir) => fs.writeFileSync(path.join(dir, 'trusttrace_db.json'), JSON.stringify(db, null, 2)) });
  });
  after(() => srv?.stop());

  test('legacy credentials stay verifiable under their own rules, labelled legacy and registry-bound', async () => {
    const student = (await srv.call('/auth/login', { method: 'POST', body: { email: 's1@student.msu.edu.my', password: PASSWORD } })).data;
    const r = await srv.call('/verify', { method: 'POST', token: student.token, body: { credentialId: 'vc-legacy01' } });
    assert.equal(r.status, 200);
    assert.equal(r.data.signingKey.legacy, true);
    assert.equal(r.data.verification.overallValid, true);
    assert.equal(r.data.verification.trustBasis, 'registry');
    assert.match(r.data.verification.steps.step5_tokenState.statusLabel, /LEGACY SIGNING KEY/);
    assert.equal(r.data.verification.steps.step2_didResolution.legacy, true);
    // A modified legacy credential, even if re-signed with the public legacy key, is not accepted.
    const presented = await srv.call('/verify', { method: 'POST', body: { rawVcJson: { ...signed.verifiableCredential, credentialSubject: { ...signed.verifiableCredential.credentialSubject, masteryScore: 99 } } } });
    assert.equal(presented.data.registry.status, 'mismatch');
    const resigned = signLegacyForTests({ id: 'urn:trusttrace:vc:vc-fake0001', issuanceDate: '2026-03-01T00:00:00.000Z', credentialSubject: signed.verifiableCredential.credentialSubject }).verifiableCredential;
    assert.equal((await srv.call('/verify', { method: 'POST', body: { rawVcJson: resigned } })).data.registry.status, 'not_registered');
  });

  test('wallet secrets are never sent, while wallet display still works', async () => {
    const student = (await srv.call('/auth/login', { method: 'POST', body: { email: 's1@student.msu.edu.my', password: PASSWORD } })).data;
    const me = await srv.call('/auth/me', { token: student.token });
    assert.equal(me.data.user.walletAddress, '0x' + '1'.repeat(40));
    assert.equal(me.data.user.did, 'did:trusttrace:student:msu0001', 'legacy DIDs are kept, not silently replaced');
    for (const r of [student, me.data, (await srv.call('/users', { token: student.token })).data]) {
      const text = JSON.stringify(r);
      assert.ok(!text.includes('privateKeyHex') && !text.includes('seedPhrase') && !text.includes('TEST-NOT-A-REAL-KEY'));
    }
  });

  test('starting the server migrates nothing: records and legacy credentials are left as they were', () => {
    const stored = readDb(srv.dataDir);
    const user = stored.users.find((u) => u.id === 'user-s1');
    assert.equal(user.did, 'did:trusttrace:student:msu0001');
    assert.ok('privateKeyHex' in user, 'cleanup only happens through the migration script');
    const cred = stored.credentials.find((c) => c.id === 'vc-legacy01');
    assert.deepEqual(cred.verifiableCredential, signed.verifiableCredential);
    assert.equal(cred.credentialHash, signed.credentialHash);
    assert.equal(stored.meta.stage5Migration, undefined);
  });
});

// ---------------------------------------------------------------------------
describe('Stage 5 migration script (on disposable copies)', () => {
  const dir = tmpDir('tt-s5-migrate-');
  const keyringDir = tmpDir('tt-s5-migrate-ring-');
  const env = { ...process.env, MONGODB_URI: '', KEYRING_ENCRYPTION_KEY: TEST_KEYRING_KEY, KEYRING_PATH: path.join(keyringDir, 'keys.json'), KEYRING_ENCRYPTION_KEY_FILE: '' };
  const run = (script, ...args) => spawnSync(process.execPath, [`scripts/${script}`, ...args], { cwd: ROOT, encoding: 'utf8', env });
  const parse = (r) => JSON.parse(r.stdout);
  const file = path.join(dir, 'trusttrace_db.json');
  let original;
  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(keyringDir, { recursive: true, force: true });
  });

  before(() => {
    fs.writeFileSync(file, JSON.stringify(legacyStore().db, null, 2));
    const stage2 = run('migrate-stage2.mjs', '--data-dir', dir, '--apply');
    assert.equal(stage2.status, 0, stage2.stderr || stage2.stdout);
    for (const f of fs.readdirSync(dir)) if (f !== 'trusttrace_db.json') fs.rmSync(path.join(dir, f));
    original = fs.readFileSync(file);
  });

  test('refuses the live data folder', () => {
    const r = run('migrate-stage5.mjs', '--data-dir', path.join(ROOT, 'server', 'data'));
    assert.equal(r.status, 3);
  });

  test('a dry run (even with --reissue) writes nothing and stores no keys', () => {
    // Without --init-keys, signing never sets up the missing institution key: the credential is skipped.
    const noKeys = parse(run('migrate-stage5.mjs', '--data-dir', dir, '--reissue'));
    assert.equal(noKeys.reissued.length, 0);
    assert.match(noKeys.skipped[0].reason, /no signing key yet/);
    const r = run('migrate-stage5.mjs', '--data-dir', dir, '--reissue', '--init-keys');
    assert.equal(r.status, 0, r.stderr || r.stdout);
    const s = parse(r);
    assert.equal(s.mode, 'dry-run');
    assert.equal(s.keysInitialized.length, 1);
    assert.equal(s.ok, true);
    assert.equal(s.walletSecretFieldsFound, 4);
    assert.equal(s.reissued.length, 1);
    assert.ok(fs.readFileSync(file).equals(original));
    assert.deepEqual(fs.readdirSync(dir), ['trusttrace_db.json']);
    assert.ok(!fs.existsSync(path.join(keyringDir, 'keys.json')));
    for (const m of SECRET_MARKERS.concat('TEST-NOT-A-REAL-KEY')) assert.ok(!r.stdout.includes(m), `${m} printed`);
  });

  test('apply + reissue: backup first; secrets gone; pseudonymous DIDs; legacy records unchanged; v2 copies verify; links preserved', () => {
    const r = run('migrate-stage5.mjs', '--data-dir', dir, '--apply', '--reissue', '--init-keys');
    assert.equal(r.status, 0, r.stderr || r.stdout);
    const s = parse(r);
    assert.equal(s.written, true);
    const setUp = readDb(dir).auditLog.filter((e) => e.action === 'institution_key.initialized');
    assert.equal(setUp.length, 1, 'the deliberate key set-up is audited');
    assert.equal(setUp[0].actor.id, 'cli:migrate-stage5');
    const backup = path.join(dir, s.backup);
    assert.ok(fs.readFileSync(backup).equals(original), 'the backup is byte-identical to the original');
    assert.ok(fs.existsSync(`${backup}.keyring-absent`));
    const after = readDb(dir);
    assert.deepEqual(findWalletSecrets(after), [], 'zero wallet secrets anywhere in active storage');
    const student = after.users.find((u) => u.id === 'user-s1');
    assert.match(student.did, SUBJECT_RE);
    assert.deepEqual(student.legacyDids, ['did:trusttrace:student:msu0001'], 'the old identifier is kept for staff');
    assert.deepEqual(student.legacyWalletAddresses, ['0x' + '1'.repeat(40)]);
    const before = JSON.parse(original.toString());
    const legacy = after.credentials.find((c) => c.id === 'vc-legacy01');
    const legacyBefore = before.credentials.find((c) => c.id === 'vc-legacy01');
    assert.deepEqual(legacy.verifiableCredential, legacyBefore.verifiableCredential);
    assert.equal(legacy.credentialHash, legacyBefore.credentialHash);
    assert.equal(legacy.studentUserId, 'user-s1');
    const fresh = after.credentials.find((c) => c.reissuedFrom === 'vc-legacy01');
    assert.equal(legacy.supersededBy, fresh.id);
    assert.equal(fresh.studentUserId, 'user-s1', 'student association kept');
    assert.equal(fresh.institutionId, legacyBefore.institutionId || before.users.find((u) => u.id === 'user-s1').institutionId, 'institution association kept');
    assert.match(fresh.verifiableCredential.credentialSubject.id, SUBJECT_RE);
    assert.ok(!JSON.stringify(fresh.verifiableCredential).includes('Old Student') && !JSON.stringify(fresh.verifiableCredential).includes('MSU0001'));
    const ring = createKeyring({ KEYRING_ENCRYPTION_KEY: TEST_KEYRING_KEY, KEYRING_PATH: path.join(keyringDir, 'keys.json') });
    assert.equal(verifyCredentialV2Signature(fresh.verifiableCredential, after, ring).valid, true);
    assert.equal(engine.verifyVerifiableCredentialMath(legacy.verifiableCredential, legacy.credentialHash, legacy.state).overallValid, true, 'legacy still verifies under the old rules');
    assert.ok(!fs.readFileSync(file, 'utf8').includes('encryptedPrivateKey'), 'no private keys in the database');
  });

  test('the migrated copy works: login, wallet display, credentials and verification', async () => {
    const srv2 = await startServer({ KEYRING_PATH: path.join(keyringDir, 'keys.json') }, { prepare: (d) => fs.copyFileSync(file, path.join(d, 'trusttrace_db.json')) });
    try {
      const student = (await srv2.call('/auth/login', { method: 'POST', body: { email: 's1@student.msu.edu.my', password: PASSWORD } })).data;
      assert.ok(student.token);
      assert.match(student.user.did, SUBJECT_RE);
      const mine = (await srv2.call('/users', { token: student.token })).data.credentials;
      assert.equal(mine.length, 2);
      const fresh = mine.find((c) => c.reissuedFrom);
      const v = await srv2.call('/verify', { method: 'POST', token: student.token, body: { credentialId: fresh.id } });
      assert.equal(v.data.verification.overallValid, true);
      const old = await srv2.call('/verify', { method: 'POST', token: student.token, body: { credentialId: 'vc-legacy01' } });
      assert.equal(old.data.signingKey.legacy, true);
      const link = await srv2.call('/share-links', { method: 'POST', token: student.token, body: { kind: 'credential', credentialId: fresh.id } });
      assert.equal((await srv2.call('/verify', { method: 'POST', body: { candidateLookup: link.data.path } })).data.verification.overallValid, true);
    } finally {
      srv2.stop();
    }
  });

  test('rollback restores the copy byte-for-byte and sets the created keyring aside', () => {
    const backup = fs.readdirSync(dir).find((f) => f.endsWith('before-stage5.json'));
    const r = run('migrate-stage5.mjs', '--data-dir', dir, '--rollback', path.join(dir, backup));
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.equal(parse(r).identicalToBackup, true);
    assert.ok(fs.readFileSync(file).equals(original));
    assert.ok(!fs.existsSync(path.join(keyringDir, 'keys.json')));
    assert.ok(fs.readdirSync(keyringDir).some((f) => f.startsWith('keys.json.created-by-stage5-')), 'set aside, never deleted');
  });
});
