// Stage 9B — keyring security, reliability and readiness.
// Synthetic data only; every keyring, KEK and database lives in a throwaway
// temporary folder. No real keyring is initialised and no real database used.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { startServer, OPERATOR, JWT_SECRET, ROOT, TEST_KEYRING_KEY } from './helpers.mjs';
import * as engine from '../server/crypto/ecdsaEngine.js';
import { createKeyring, keyringConfigProblems, keyringConfigWarnings, kekFileProblems, structureProblems } from '../server/crypto/institutionKeys.js';
import { signCredentialV2, verifyCredentialV2Signature, syncInstitutionKeys } from '../server/crypto/credentialV2.js';
import { canonicalCredentialV2 } from '../shared/credentialV2.js';
import { checkCredentialSignature } from '../src/lib/verification.js';
import { pointFromHex, sha256Hex } from '../src/lib/p256.js';
import { helperEnv } from '../server/services/ocrLayout.js';

const PASSWORD = 'password123';
const STAFF_ID = { dataUrl: `data:image/png;base64,${Buffer.from('synthetic-staff-id').toString('base64')}`, fileName: 'staff-id.png', mimeType: 'image/png' };
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const newKek = () => crypto.randomBytes(32).toString('base64');
const inst = (code, over = {}) => ({ id: `inst-${code.toLowerCase()}`, code, name: `University ${code}`, status: 'active', ...over });
const ringAt = (file, kek, extra = {}) => createKeyring({ KEYRING_ENCRYPTION_KEY: kek, KEYRING_PATH: file, ...extra });
const fields = () => ({
  credentialId: `vc-${crypto.randomBytes(4).toString('hex')}`,
  subjectDid: engine.newHolderIdentity().did,
  issuanceDate: '2026-03-14',
  achievement: { title: 'Synthetic Workshop', category: 'Workshop', issuingOrganization: 'Synthetic University', competencyDomain: 'Programming', attainedLevel: 'Advanced', masteryScore: 90, result: null, description: null },
  eventOrganiser: null
});
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const writeJsonAtomic = (f, data) => {
  const t = `${f}.test-${crypto.randomBytes(3).toString('hex')}`;
  fs.writeFileSync(t, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(t, f);
};
const isCode = (code) => (e) => e?.code === code;

function sealScan(userId, { title, issuer, outcome = 'review' }) {
  const payload = {
    p: { userId, extracted: { achievementTitle: title, issuingOrganization: issuer, issuanceDate: '2026-03-01', competencyDomain: 'Leadership' }, forensics: { passed: true, outcome, reviewReasons: outcome === 'verified' ? [] : ['Gate 3: test'], fileHash: crypto.randomBytes(32).toString('hex'), overallConfidence: outcome === 'verified' ? 97 : 70 } },
    exp: Math.floor(Date.now() / 1000) + 3600
  };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${crypto.createHmac('sha256', `${JWT_SECRET}:sealed`).update(body).digest('base64url')}`;
}

// A small world on a test server: Operator, registrars, students, a recruiter.
async function world(srv, { registrars = ['UTM', 'UM'], recruiter = false, students = true } = {}) {
  const call = srv.call;
  const w = { call };
  w.login = async (email, password = PASSWORD) => (await call('/auth/login', { method: 'POST', body: { email, password } })).data;
  w.op = await w.login(OPERATOR.email, OPERATOR.password);
  const ipta = (await call('/institutions?category=IPTA')).data.institutions;
  for (const a of ['UTM', 'UM', 'UiTM']) w[a] = ipta.find((i) => i.acronym === a);
  for (const a of registrars) {
    const email = `registrar@${a.toLowerCase()}.edu.my`;
    const r = await call('/auth/register', { method: 'POST', body: { role: 'admin', name: `Synthetic Registrar ${a}`, email, password: PASSWORD, institutionId: w[a].id, verificationProof: STAFF_ID } });
    await call(`/admin/access-requests/${r.data.user.id}/decision`, { method: 'POST', token: w.op.token, body: { decision: 'approve' } });
    w[`reg${a}`] = await w.login(email);
  }
  if (students) w.alice = (await call('/auth/register', { method: 'POST', body: { role: 'student', name: 'Alice Synthetic', email: 'alice.synthetic@student.utm.my', password: PASSWORD, institutionId: w.UTM.id, studentId: 'SYN-A01' } })).data;
  if (students) w.bob = (await call('/auth/register', { method: 'POST', body: { role: 'student', name: 'Bob Synthetic', email: 'bob.synthetic@student.um.edu.my', password: PASSWORD, institutionId: w.UM.id, studentId: 'SYN-B01' } })).data;
  if (recruiter) {
    const rec = await call('/auth/register', { method: 'POST', body: { role: 'recruiter', name: 'Rita Synthetic', email: 'rita@synthetic-hiring.example', password: PASSWORD, companyName: 'Synthetic Hiring' } });
    await call(`/admin/access-requests/${rec.data.user.id}/decision`, { method: 'POST', token: w.op.token, body: { decision: 'approve' } });
    w.rita = await w.login('rita@synthetic-hiring.example');
  }
  w.issue = (registrar, student, title = 'Synthetic Award') =>
    call('/credentials/issue', { method: 'POST', token: registrar.token, body: { studentUserId: student.user.id, achievementTitle: title, competencyDomain: 'Leadership', issuanceDate: '2026-02-01' } });
  w.upload = (student, { title, issuer, outcome }) =>
    call('/credentials/issue', { method: 'POST', token: student.token, body: { achievementTitle: title, issuingOrganization: issuer, issuanceDate: '2026-03-01', competencyDomain: 'Leadership', scanToken: sealScan(student.user.id, { title, issuer, outcome }) } });
  w.review = (registrar, id, decision, reason = 'Synthetic review') => call(`/credentials/${id}/review`, { method: 'POST', token: registrar.token, body: { decision, reason } });
  w.live = async (vc) => (await call('/verify/status', { method: 'POST', body: { credentials: [{ id: vc.id.replace(/^urn:trusttrace:credential:/, ''), hash: `0x${sha256Hex(canonicalCredentialV2(vc))}` }] } })).data.results[0];
  w.db = () => readJson(path.join(srv.dataDir, 'trusttrace_db.json'));
  // The web client's own check, with the public key registry a browser would download.
  w.clientCheck = async (vc) => {
    const data = await (await fetch(`${srv.base}/did/registry`)).json();
    const keys = new Map();
    for (const doc of data.institutions || []) for (const vm of doc.verificationMethod || []) {
      const point = pointFromHex(vm.publicKeyHex);
      if (point) keys.set(vm.id, { point, status: vm.trusttraceKeyStatus, issuerDid: doc.id, institutionName: doc.name });
    }
    return checkCredentialSignature(vc, { keys, legacy: null });
  };
  return w;
}

// ===========================================================================
describe('Fix A — the keyring encryption key is checked against every entry', () => {
  const dir = tmp('tt-9b-a-');
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('correct KEK: not-initialized → healthy; signing works', () => {
    const file = path.join(dir, 'ok', 'keys.json');
    const kek = newKek();
    const ring = ringAt(file, kek);
    assert.equal(ring.status().state, 'not-initialized');
    const A = inst('IPTA901');
    ring.initializeKey(A);
    ring.initializeKey(inst('IPTA902'));
    const s = ringAt(file, kek).status();
    assert.deepEqual([s.state, s.healthy, s.keyCount], ['healthy', true, 2]);
    const state = { institutions: [{ ...A }] };
    assert.equal(verifyCredentialV2Signature(signCredentialV2(state, A, fields(), ring).verifiableCredential, state, ring).valid, true);
  });

  test('an empty keyring file is reported as empty, and any KEK may set up the first key', () => {
    const file = path.join(dir, 'empty.json');
    fs.writeFileSync(file, JSON.stringify({ format: 'trusttrace-keyring/v1', keys: [] }), { mode: 0o600 });
    const ring = ringAt(file, newKek());
    assert.deepEqual([ring.status().state, ring.status().healthy], ['empty', true]);
    assert.equal(ring.initializeKey(inst('IPTA903')).version, 1);
  });

  test('wrong KEK: fails closed — nothing is signed, created, retired or overwritten', () => {
    const file = path.join(dir, 'wrong.json');
    const kek = newKek();
    const A = inst('IPTA904');
    ringAt(file, kek).initializeKey(A);
    const before = fs.readFileSync(file);
    const listing = fs.readdirSync(dir).sort();
    const wrong = ringAt(file, newKek());
    const s = wrong.status();
    assert.deepEqual([s.state, s.errorCode, s.healthy], ['kek-incorrect', 'KEK_INCORRECT', false]);
    assert.deepEqual(s.failedKeyIds, ['did:trusttrace:institution:ipta904#key-1']);
    assert.throws(() => wrong.activeKey(A), isCode('KEK_INCORRECT'));
    assert.throws(() => wrong.initializeKey(inst('IPTA905')), isCode('KEK_INCORRECT'), 'never a new key under a wrong KEK');
    assert.throws(() => wrong.rotate(A), isCode('KEK_INCORRECT'));
    assert.throws(() => wrong.reencryptAll(), isCode('KEK_INCORRECT'));
    assert.throws(() => signCredentialV2({ institutions: [{ ...A }] }, A, fields(), wrong), isCode('KEK_INCORRECT'));
    assert.ok(fs.readFileSync(file).equals(before), 'the keyring is unchanged');
    assert.deepEqual(fs.readdirSync(dir).sort(), listing, 'no new files');
  });

  test('existing valid entries, then signing with the wrong KEK: refused with KEK_INCORRECT', () => {
    const file = path.join(dir, 'then-wrong.json');
    const kek = newKek();
    const A = inst('IPTA906');
    const ring = ringAt(file, kek);
    ring.initializeKey(A);
    const state = { institutions: [{ ...A }] };
    assert.ok(signCredentialV2(state, A, fields(), ring).verifiableCredential);
    assert.throws(() => ringAt(file, newKek()).sign(ring.activeEntry(A.id).keyId, Buffer.from('x')), isCode('KEK_INCORRECT'));
    assert.throws(() => signCredentialV2(state, A, fields(), ringAt(file, newKek())), isCode('KEK_INCORRECT'));
  });

  test('corrupted ciphertext, a damaged tag or a swapped public key: undecryptable, nothing changes', () => {
    const kek = newKek();
    for (const damage of ['ct', 'tag', 'publicKey']) {
      const file = path.join(dir, `damaged-${damage}.json`);
      const ring = ringAt(file, kek);
      ring.initializeKey(inst('IPTA907'));
      const other = ring.initializeKey(inst('IPTA908'));
      const data = readJson(file);
      const e = data.keys[0];
      if (damage === 'publicKey') Object.assign(e, { publicKeyHex: other.publicKeyHex, publicKeyJwk: other.publicKeyJwk });
      else {
        const buf = Buffer.from(e.encryptedPrivateKey[damage], 'base64');
        buf[0] ^= 0xff;
        e.encryptedPrivateKey[damage] = buf.toString('base64');
      }
      writeJsonAtomic(file, data);
      const before = fs.readFileSync(file);
      const s = ringAt(file, kek).status();
      assert.deepEqual([s.state, s.errorCode], ['undecryptable', 'KEYRING_UNDECRYPTABLE'], damage);
      assert.deepEqual(s.failedKeyIds, [e.keyId]);
      assert.throws(() => ringAt(file, kek).initializeKey(inst('IPTA909')), isCode('KEYRING_UNDECRYPTABLE'), damage);
      assert.ok(fs.readFileSync(file).equals(before));
    }
  });

  test('mixed entries: an unknown KEK is reported per entry; the previous KEK opens them; re-encryption unifies', () => {
    const k1 = newKek();
    const k2 = newKek();
    const f1 = path.join(dir, 'mix-1.json');
    const f2 = path.join(dir, 'mix-2.json');
    ringAt(f1, k1).initializeKey(inst('IPTA910'));
    ringAt(f2, k2).initializeKey(inst('IPTA911'));
    const mixed = path.join(dir, 'mixed.json');
    writeJsonAtomic(mixed, { format: 'trusttrace-keyring/v1', keys: [...readJson(f1).keys, ...readJson(f2).keys] });
    const s = ringAt(mixed, k1).status();
    assert.equal(s.state, 'kek-incorrect');
    assert.deepEqual(s.failedKeyIds, ['did:trusttrace:institution:ipta911#key-1'], 'only the foreign entry');
    assert.throws(() => ringAt(mixed, k1).initializeKey(inst('IPTA912')), isCode('KEK_INCORRECT'));
    const both = ringAt(mixed, k1, { KEYRING_PREVIOUS_KEYS: k2 });
    assert.equal(both.status().state, 'healthy');
    assert.equal(both.reencryptAll(), 2);
    assert.equal(ringAt(mixed, k1).status().state, 'healthy', 'now under one KEK');
  });

  test('inconsistent or unparseable files are reported as corrupt and never used or overwritten', () => {
    const kek = newKek();
    const base = path.join(dir, 'base.json');
    ringAt(base, kek).initializeKey(inst('IPTA913'));
    const good = readJson(base);
    const cases = {
      'two active keys for one institution': { ...good, keys: [good.keys[0], { ...good.keys[0], version: 2, keyId: good.keys[0].keyId.replace('#key-1', '#key-2') }] },
      'duplicate key id': { ...good, keys: [good.keys[0], { ...good.keys[0], status: 'retired' }] },
      'unknown status': { ...good, keys: [{ ...good.keys[0], status: 'maybe' }] },
      'key id disagrees with version': { ...good, keys: [{ ...good.keys[0], version: 7 }] }
    };
    for (const [name, data] of Object.entries(cases)) {
      const file = path.join(dir, `bad-${crypto.randomBytes(3).toString('hex')}.json`);
      writeJsonAtomic(file, data);
      const before = fs.readFileSync(file);
      const s = ringAt(file, kek).status();
      assert.deepEqual([s.state, s.errorCode], ['corrupt', 'KEYRING_INCONSISTENT'], name);
      assert.ok(structureProblems(data).length, name);
      assert.throws(() => ringAt(file, kek).initializeKey(inst('IPTA914')), isCode('KEYRING_INCONSISTENT'), name);
      assert.ok(fs.readFileSync(file).equals(before), name);
    }
    const garbage = path.join(dir, 'garbage.json');
    fs.writeFileSync(garbage, '{not json', { mode: 0o600 });
    assert.deepEqual([ringAt(garbage, kek).status().state, ringAt(garbage, kek).status().errorCode], ['corrupt', 'KEYRING_CORRUPT']);
    assert.deepEqual(ringAt(garbage, kek).publicEntries(), [], 'verification falls back to the database registry');
    assert.equal(fs.readFileSync(garbage, 'utf8'), '{not json');
  });
});

// ===========================================================================
describe('Fix B — keyring encryption key file safety', { skip: process.platform === 'win32' && 'POSIX permissions only' }, () => {
  const dir = tmp('tt-9b-b-');
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const kekText = newKek();
  const writeKek = (file, mode) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, kekText);
    fs.chmodSync(file, mode);
    return file;
  };
  const envFor = (file, extra = {}) => ({ KEYRING_ENCRYPTION_KEY_FILE: file, TRUSTTRACE_DATA_DIR: path.join(dir, 'data'), KEYRING_PATH: path.join(dir, 'data', 'keyring', 'keys.json'), ...extra });

  test('a key file other users can read is refused (issuing stays off); mode 600 is accepted', () => {
    const file = writeKek(path.join(dir, 'secrets', 'kek.key'), 0o644);
    const problems = keyringConfigProblems(envFor(file));
    assert.ok(problems.some((p) => /read by other users \(permissions 644\)/.test(p)), problems.join(' | '));
    assert.equal(createKeyring(envFor(file)).available, false);
    for (const p of problems) assert.ok(!p.includes(kekText), 'the key never appears in a message');
    fs.chmodSync(file, 0o600);
    assert.deepEqual(keyringConfigProblems(envFor(file)), []);
    assert.equal(createKeyring(envFor(file)).available, true);
    fs.chmodSync(file, 0o640);
    assert.ok(keyringConfigProblems(envFor(file)).length, 'group-readable is refused by default');
    assert.deepEqual(keyringConfigProblems(envFor(file, { KEYRING_KEY_FILE_ALLOW_GROUP_READ: 'true' })), [], 'explicit platform exception for group-read');
    fs.chmodSync(file, 0o604);
    assert.ok(keyringConfigProblems(envFor(file, { KEYRING_KEY_FILE_ALLOW_GROUP_READ: 'true' })).length, 'world-readable is never accepted');
    fs.chmodSync(file, 0o600);
  });

  test('a key file inside the keyring folder, the data folder or the project (even via a symlink) is refused', () => {
    const inKeyring = writeKek(path.join(dir, 'data', 'keyring', 'kek.key'), 0o600);
    assert.ok(kekFileProblems(inKeyring, envFor(inKeyring)).some((p) => /keyring folder/.test(p)));
    const inData = writeKek(path.join(dir, 'data', 'kek.key'), 0o600);
    assert.ok(kekFileProblems(inData, envFor(inData)).some((p) => /data folder/.test(p)));
    const link = path.join(dir, 'link-into-project.key');
    fs.symlinkSync(path.join(ROOT, 'package.json'), link);
    assert.ok(kekFileProblems(link, envFor(link)).some((p) => /project folder/.test(p)));
    const outside = writeKek(path.join(dir, 'private', 'kek.key'), 0o600);
    assert.deepEqual(kekFileProblems(outside, envFor(outside)), []);
  });

  test('development prefers the key file; child processes (OCR helpers) never receive keyring keys', () => {
    assert.ok(keyringConfigWarnings({ KEYRING_ENCRYPTION_KEY: kekText }).some((w) => /prefer KEYRING_ENCRYPTION_KEY_FILE/.test(w)));
    assert.deepEqual(keyringConfigWarnings({ KEYRING_ENCRYPTION_KEY: kekText, NODE_ENV: 'production', KEYRING_PATH: path.join(dir, 'k.json') }), []);
    assert.ok(keyringConfigWarnings({ KEYRING_PATH: path.join(ROOT, 'not-ignored', 'keys.json') }).some((w) => /Git does not ignore/.test(w)));
    const saved = { a: process.env.KEYRING_ENCRYPTION_KEY, b: process.env.KEYRING_PREVIOUS_KEYS };
    process.env.KEYRING_ENCRYPTION_KEY = 'synthetic-test-value';
    process.env.KEYRING_PREVIOUS_KEYS = 'synthetic-test-value';
    try {
      const env = helperEnv({ TT_VISION_LEVEL: 'fast' });
      assert.equal(env.KEYRING_ENCRYPTION_KEY, undefined);
      assert.equal(env.KEYRING_PREVIOUS_KEYS, undefined);
      assert.equal(env.TT_VISION_LEVEL, 'fast');
    } finally {
      for (const [k, v] of [['KEYRING_ENCRYPTION_KEY', saved.a], ['KEYRING_PREVIOUS_KEYS', saved.b]]) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

// ===========================================================================
describe('Fix C — concurrent changes never overwrite each other', () => {
  const dir = tmp('tt-9b-c-');
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const moduleUrl = pathToFileURL(path.join(ROOT, 'server', 'crypto', 'institutionKeys.js')).href;
  const child = (env, script) =>
    new Promise((resolve) => {
      const p = spawn(process.execPath, ['--input-type=module', '-e', `import { createKeyring } from ${JSON.stringify(moduleUrl)};\n${script}`], { env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      p.on('exit', (code) => resolve({ code, out: out.trim() }));
    });

  test('a stale in-memory copy is noticed: two keyring objects on one file keep each other\'s changes', () => {
    const file = path.join(dir, 'two.json');
    const kek = newKek();
    const a = ringAt(file, kek);
    const b = ringAt(file, kek);
    assert.equal(a.status().state, 'not-initialized'); // a has read the (absent) file
    const X = inst('IPTA920');
    const Y = inst('IPTA921');
    const kx = b.initializeKey(X);
    a.initializeKey(Y);
    assert.deepEqual(readJson(file).keys.map((k) => k.keyId).sort(), [kx.keyId, 'did:trusttrace:institution:ipta921#key-1'].sort(), 'nothing lost');
    assert.equal(a.activeEntry(X.id).keyId, kx.keyId, 'a sees b\'s key without a reload');
    a.markCompromised(kx.keyId);
    assert.throws(() => b.sign(kx.keyId, Buffer.from('x')), isCode('KEY_NOT_ACTIVE'), 'b sees the compromise at once');
  });

  test('separate processes setting up and rotating keys at the same time lose nothing', async () => {
    const file = path.join(dir, 'procs.json');
    const kek = newKek();
    const runs = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        child({ KR_FILE: file, KR_KEK: kek, KR_CODE: `IPTA93${i}` }, `
          const ring = createKeyring({ KEYRING_ENCRYPTION_KEY: process.env.KR_KEK, KEYRING_PATH: process.env.KR_FILE, KEYRING_LOCK_TIMEOUT_MS: '20000' });
          const inst = { id: 'inst-' + process.env.KR_CODE.toLowerCase(), code: process.env.KR_CODE, name: process.env.KR_CODE, status: 'active' };
          ring.initializeKey(inst); ring.rotate(inst); ring.rotate(inst);
          console.log('done');`)
      )
    );
    for (const r of runs) assert.deepEqual([r.code, r.out], [0, 'done']);
    const data = readJson(file);
    assert.deepEqual(structureProblems(data), []);
    assert.equal(data.keys.length, 18);
    for (let i = 0; i < 6; i++) {
      const mine = data.keys.filter((k) => k.institutionId === `inst-ipta93${i}`);
      assert.deepEqual(mine.map((k) => k.version).sort(), [1, 2, 3]);
      assert.equal(mine.filter((k) => k.status === 'active').length, 1);
    }
    assert.equal(ringAt(file, kek).status().state, 'healthy');
    assert.ok(!fs.existsSync(`${file}.lock`), 'the lock is released');
  });

  test('several processes setting up the same institution: exactly one key-1, the others are told it exists', async () => {
    const file = path.join(dir, 'same.json');
    const kek = newKek();
    const runs = await Promise.all(
      Array.from({ length: 5 }, () =>
        child({ KR_FILE: file, KR_KEK: kek }, `
          const ring = createKeyring({ KEYRING_ENCRYPTION_KEY: process.env.KR_KEK, KEYRING_PATH: process.env.KR_FILE, KEYRING_LOCK_TIMEOUT_MS: '20000' });
          try { ring.initializeKey({ id: 'inst-ipta940', code: 'IPTA940', name: 'X', status: 'active' }); console.log('created'); }
          catch (e) { console.log(e.code); }`)
      )
    );
    const outs = runs.map((r) => r.out).sort();
    assert.equal(outs.filter((o) => o === 'created').length, 1, outs.join(','));
    assert.equal(outs.filter((o) => o === 'KEY_ALREADY_ACTIVE').length, 4, outs.join(','));
    assert.deepEqual(readJson(file).keys.map((k) => k.keyId), ['did:trusttrace:institution:ipta940#key-1']);
  });

  test('a lock left by a crashed process is recovered; a live lock times out safely and never blocks signing', () => {
    const file = path.join(dir, 'locks.json');
    const kek = newKek();
    const ring = ringAt(file, kek, { KEYRING_LOCK_TIMEOUT_MS: '200', KEYRING_LOCK_STALE_MS: '5000' });
    const A = inst('IPTA950');
    ring.initializeKey(A);
    const lock = `${file}.lock`;
    // A process that has exited.
    const gone = spawnSync(process.execPath, ['-e', '']).pid;
    fs.writeFileSync(lock, JSON.stringify({ pid: gone, host: os.hostname(), token: 'crashed', at: new Date().toISOString() }));
    assert.equal(ring.initializeKey(inst('IPTA951')).version, 1, 'the dead process\'s lock is broken');
    assert.ok(!fs.existsSync(lock));
    // A live lock (another machine, fresh): bounded wait, then KEYRING_BUSY; nothing changed.
    fs.writeFileSync(lock, JSON.stringify({ pid: 1, host: 'another-host.example', token: 'live', at: new Date().toISOString() }));
    const before = fs.readFileSync(file);
    const t0 = Date.now();
    assert.throws(() => ring.initializeKey(inst('IPTA952')), isCode('KEYRING_BUSY'));
    assert.ok(Date.now() - t0 < 3000, 'bounded wait');
    assert.ok(fs.readFileSync(file).equals(before));
    // Signing and verification only read the keyring: a held lock never blocks them.
    const state = { institutions: [{ ...A }] };
    assert.equal(verifyCredentialV2Signature(signCredentialV2(state, A, fields(), ring).verifiableCredential, state, ring).valid, true);
    // Once old enough, that lock is treated as stale.
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(lock, old, old);
    assert.equal(ring.initializeKey(inst('IPTA952')).version, 1);
    assert.ok(!fs.existsSync(lock));
  });

  test('restrictive permissions: keyring and .prev are 600 (even replacing a looser .prev), new folders 700; no temp files left', () => {
    const file = path.join(dir, 'perm', 'sub', 'keys.json');
    const ring = ringAt(file, newKek());
    ring.initializeKey(inst('IPTA960'));
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    fs.writeFileSync(`${file}.prev`, 'old', { mode: 0o644 });
    fs.chmodSync(`${file}.prev`, 0o644);
    ring.initializeKey(inst('IPTA961'));
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(`${file}.prev`).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((f) => f.endsWith('.tmp')), []);
  });

  test('key ids are never reused, even after a lost keyring and a compromise', () => {
    const d = tmp('tt-9b-ids-');
    const kek = newKek();
    const A = inst('IPTA970');
    const state = { institutions: [{ ...A }] };
    const r1 = ringAt(path.join(d, 'keys.json'), kek);
    r1.initializeKey(state.institutions[0]);
    r1.rotate(state.institutions[0]);
    r1.markCompromised('did:trusttrace:institution:ipta970#key-2');
    syncInstitutionKeys(state, r1);
    fs.rmSync(path.join(d, 'keys.json'));
    fs.rmSync(path.join(d, 'keys.json.prev'), { force: true });
    const r2 = ringAt(path.join(d, 'keys.json'), kek);
    assert.equal(r2.initializeKey(state.institutions[0]).keyId, 'did:trusttrace:institution:ipta970#key-3');
    fs.rmSync(d, { recursive: true, force: true });
  });
});

// ===========================================================================
describe('Fix D — compromise (also of database-only keys) and the registry', () => {
  test('unit: a key compromised in the database stays compromised — signing refuses it, verification rejects it, a restored keyring cannot revive it', () => {
    const d = tmp('tt-9b-d-');
    const kek = newKek();
    const A = inst('IPTA980');
    const state = { institutions: [{ ...A }] };
    const ring = ringAt(path.join(d, 'keys.json'), kek);
    ring.initializeKey(state.institutions[0]);
    const vc = signCredentialV2(state, state.institutions[0], fields(), ring).verifiableCredential;
    const rec = state.institutions[0].signingKeys[0];
    Object.assign(rec, { status: 'compromised', compromisedAt: new Date().toISOString() }); // compromised in the database only
    assert.equal(verifyCredentialV2Signature(vc, state, ring).valid, false, 'the later state wins');
    assert.throws(() => signCredentialV2(state, state.institutions[0], fields(), ring), isCode('KEY_COMPROMISED'));
    syncInstitutionKeys(state, ring);
    assert.equal(state.institutions[0].signingKeys[0].status, 'compromised', 'sync never moves a key back to active');
    // A different public key under the same key id in the database: conflict, never overwritten.
    const other = tmp('tt-9b-d2-');
    const alien = ringAt(path.join(other, 'keys.json'), kek).initializeKey(inst('IPTA980'));
    const s2 = { institutions: [{ ...A, signingKeys: [{ ...alien }] }] };
    assert.throws(() => signCredentialV2(s2, s2.institutions[0], fields(), ring), isCode('KEY_CONFLICT'));
    syncInstitutionKeys(s2, ring);
    assert.equal(s2.institutions[0].signingKeys[0].publicKeyHex, alien.publicKeyHex, 'a conflicting record is left for the Operator');
    assert.equal(verifyCredentialV2Signature(vc, s2, ring).valid, false, 'a conflicting key is not trusted');
    fs.rmSync(d, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  });

  describe('Operator API', () => {
    let srv;
    let w;
    let ringDir;
    let ringFile;
    const comp = (keyId, reason = 'Synthetic incident') => w.call('/operator/keys/compromised', { method: 'POST', token: w.op.token, body: { keyId, reason } });
    const keyOf = (instId, version = 1) => w.db().institutions.find((i) => i.id === instId).signingKeys.find((k) => k.version === version);

    before(async () => {
      ringDir = tmp('tt-9b-dsrv-');
      ringFile = path.join(ringDir, 'keys.json');
      srv = await startServer({ KEYRING_PATH: ringFile }, { operator: true });
      w = await world(srv, { registrars: ['UTM', 'UM', 'UiTM'] });
      w.credUtm = (await w.issue(w.regUTM, w.alice)).data.credential;
      w.credUm = (await w.issue(w.regUM, w.bob)).data.credential;
      assert.ok(w.credUtm.verifiableCredential && w.credUm.verifiableCredential);
    });
    after(() => {
      srv?.stop();
      fs.rmSync(ringDir, { recursive: true, force: true });
    });

    test('key in both the keyring and the database: compromised in both; server, live check and web client reject it', async () => {
      const keyId = w.credUtm.verifiableCredential.verificationMethod;
      assert.equal((await w.live(w.credUtm.verifiableCredential)).valid, true);
      assert.equal((await w.clientCheck(w.credUtm.verifiableCredential)).valid, true);
      const r = await comp(keyId, 'Registrar laptop stolen');
      assert.equal(r.status, 200, JSON.stringify(r.data));
      assert.deepEqual([r.data.keyringUpdated, r.data.registryUpdated, r.data.conflict], [true, true, false]);
      assert.equal(readJson(ringFile).keys.find((k) => k.keyId === keyId).status, 'compromised');
      assert.equal(keyOf(w.UTM.id).status, 'compromised');
      assert.equal((await w.live(w.credUtm.verifiableCredential)).valid, false);
      const client = await w.clientCheck(w.credUtm.verifiableCredential);
      assert.deepEqual([client.valid, client.problem], [false, 'untrusted-key']);
      const server = await w.call('/verify', { method: 'POST', token: w.alice.token, body: { credentialId: w.credUtm.id } });
      assert.equal(server.data.verification.overallValid, false);
      const entry = w.db().auditLog.filter((e) => e.action === 'institution_key.compromised').at(-1);
      assert.equal(entry.reason, 'Registrar laptop stolen');
      assert.equal(entry.actor.role, 'operator');
      assert.deepEqual([entry.details.inKeyring, entry.details.inRegistry], [true, true]);
      // Unrelated keys are untouched.
      assert.equal(keyOf(w.UM.id).status, 'active');
      assert.equal((await w.live(w.credUm.verifiableCredential)).valid, true);
    });

    test('already compromised: 409, nothing recorded twice', async () => {
      const count = w.db().auditLog.filter((e) => e.action === 'institution_key.compromised').length;
      const r = await comp(w.credUtm.verifiableCredential.verificationMethod);
      assert.deepEqual([r.status, r.data.code], [409, 'ALREADY_COMPROMISED']);
      assert.equal(w.db().auditLog.filter((e) => e.action === 'institution_key.compromised').length, count);
    });

    test('after a compromise, signing stops until the Operator sets up a new key (a registrar cannot)', async () => {
      const refused = await w.issue(w.regUTM, w.alice);
      assert.deepEqual([refused.status, refused.data.code], [409, 'KEY_COMPROMISED'], 'Stage 13: the refusal now says the key was compromised');
      const byRegistrar = await w.call('/admin/signing-key/initialize', { method: 'POST', token: w.regUTM.token, body: { reason: 'Replace the key' } });
      assert.deepEqual([byRegistrar.status, byRegistrar.data.code], [403, 'OPERATOR_ONLY']);
      const byOp = await w.call(`/operator/institutions/${w.UTM.id}/keys/initialize`, { method: 'POST', token: w.op.token, body: { reason: 'New key after the incident' } });
      assert.equal(byOp.status, 201, JSON.stringify(byOp.data));
      assert.match(byOp.data.key.keyId, /#key-2$/);
      const fresh = (await w.issue(w.regUTM, w.alice, 'After the incident')).data.credential;
      assert.match(fresh.verifiableCredential.verificationMethod, /#key-2$/);
      assert.equal((await w.live(fresh.verifiableCredential)).valid, true);
      assert.equal((await w.live(w.credUtm.verifiableCredential)).valid, false, 'the old signatures stay untrusted');
      w.credUtm2 = fresh;
    });

    test('key only in the database (its keyring entry is lost): still marked compromised; verification rejects it', async () => {
      const keyId = w.credUm.verifiableCredential.verificationMethod;
      const data = readJson(ringFile);
      writeJsonAtomic(ringFile, { ...data, keys: data.keys.filter((k) => k.keyId !== keyId) });
      const r = await comp(keyId, 'Keyring entry lost; treat as exposed');
      assert.equal(r.status, 200, JSON.stringify(r.data));
      assert.deepEqual([r.data.keyringUpdated, r.data.registryUpdated], [false, true]);
      assert.equal(keyOf(w.UM.id).status, 'compromised');
      assert.ok(!readJson(ringFile).keys.some((k) => k.keyId === keyId), 'nothing invented in the keyring');
      assert.equal((await w.live(w.credUm.verifiableCredential)).valid, false);
      assert.equal((await w.clientCheck(w.credUm.verifiableCredential)).valid, false);
      const entry = w.db().auditLog.filter((e) => e.action === 'institution_key.compromised').at(-1);
      assert.deepEqual([entry.details.inKeyring, entry.details.inRegistry, entry.institutionId], [false, true, w.UM.id]);
    });

    test('conflicting records (same key id, different public keys): both distrusted, the database record is not replaced', async () => {
      const keyId = keyOf(w.UiTM.id).keyId;
      const dbHex = keyOf(w.UiTM.id).publicKeyHex;
      const altDir = tmp('tt-9b-alt-');
      const alien = createKeyring({ KEYRING_ENCRYPTION_KEY: TEST_KEYRING_KEY, KEYRING_PATH: path.join(altDir, 'keys.json') });
      alien.initializeKey({ id: w.UiTM.id, code: w.UiTM.code, name: w.UiTM.name, status: 'active' });
      const alienEntry = readJson(path.join(altDir, 'keys.json')).keys[0];
      assert.equal(alienEntry.keyId, keyId);
      const data = readJson(ringFile);
      writeJsonAtomic(ringFile, { ...data, keys: data.keys.map((k) => (k.keyId === keyId ? alienEntry : k)) });
      const r = await comp(keyId, 'Conflicting key records');
      assert.equal(r.status, 200, JSON.stringify(r.data));
      assert.equal(r.data.conflict, true);
      assert.equal(keyOf(w.UiTM.id).publicKeyHex, dbHex, 'the database record keeps its own public key');
      assert.equal(keyOf(w.UiTM.id).status, 'compromised');
      assert.equal(readJson(ringFile).keys.find((k) => k.keyId === keyId).status, 'compromised');
      fs.rmSync(altDir, { recursive: true, force: true });
    });

    test('unknown key 404; missing key id or reason 400; nobody but the Operator may act', async () => {
      assert.deepEqual([(await comp('did:trusttrace:institution:nope#key-1')).status], [404]);
      assert.equal((await w.call('/operator/keys/compromised', { method: 'POST', token: w.op.token, body: { reason: 'x y z' } })).status, 400);
      assert.equal((await w.call('/operator/keys/compromised', { method: 'POST', token: w.op.token, body: { keyId: 'k' } })).status, 400);
      for (const who of [w.regUTM, w.alice]) assert.equal((await w.call('/operator/keys/compromised', { method: 'POST', token: who.token, body: { keyId: w.credUtm2.verifiableCredential.verificationMethod, reason: 'not mine' } })).status, 403);
      assert.equal(keyOf(w.UTM.id, 2).status, 'active');
    });

    test('Fix F (API): a corrupt keyring is reported as corrupt — never as an empty list; issuing refused, verification continues', async () => {
      const healthy = (await w.call('/operator/keys', { token: w.op.token })).data;
      assert.equal(healthy.keyring.state, 'healthy');
      assert.ok(healthy.keys.length > 0 && !JSON.stringify(healthy).includes('encryptedPrivateKey'));
      const saved = fs.readFileSync(ringFile);
      fs.writeFileSync(ringFile, '{"format":"trusttrace-keyring/v1","keys":[{"broken":true}]', { mode: 0o600 });
      const bad = (await w.call('/operator/keys', { token: w.op.token })).data;
      assert.deepEqual([bad.keyring.state, bad.keyring.errorCode, bad.keyring.healthy], ['corrupt', 'KEYRING_CORRUPT', false]);
      assert.ok(bad.registry.length > 0 && bad.registry.every((k) => k.inKeyring === null), 'the database registry is still listed');
      const refused = await w.issue(w.regUTM, w.alice);
      assert.deepEqual([refused.status, refused.data.code], [503, 'KEYRING_CORRUPT']);
      assert.equal((await w.live(w.credUtm2.verifiableCredential)).valid, true, 'verification uses the database registry');
      assert.equal((await w.call('/admin/signing-key', { token: w.regUTM.token })).data.keyringState, 'corrupt');
      for (const who of [w.regUTM, w.alice]) assert.equal((await w.call('/operator/keys', { token: who.token })).status, 403);
      fs.writeFileSync(ringFile, saved, { mode: 0o600 });
      assert.equal((await w.call('/operator/keys', { token: w.op.token })).data.keyring.state, 'healthy');
    });

    test('the keyring file itself is missing: keys known only to the database can still be compromised; no file is recreated', async () => {
      const keyId = w.credUtm2.verifiableCredential.verificationMethod;
      fs.renameSync(ringFile, `${ringFile}.set-aside-by-test`);
      fs.rmSync(`${ringFile}.prev`, { force: true });
      const r = await comp(keyId, 'Keyring file missing');
      assert.equal(r.status, 200, JSON.stringify(r.data));
      assert.deepEqual([r.data.keyringUpdated, r.data.registryUpdated], [false, true]);
      assert.ok(!fs.existsSync(ringFile));
      assert.equal((await w.live(w.credUtm2.verifiableCredential)).valid, false);
    });
  });
});

// ===========================================================================
describe('Fix E — rate limits on key management', () => {
  let srv;
  let w;
  before(async () => {
    srv = await startServer({ RATE_LIMIT_MULTIPLIER: '1' }, { operator: true, signingKeys: false });
    w = await world(srv, { registrars: ['UTM'] });
  });
  after(() => srv?.stop());

  test('others are refused by role (never reaching the limit or the action); the Operator is limited per account, also with a forged address', async () => {
    const routes = [`/operator/institutions/${w.UTM.id}/keys/rotate`, '/operator/keys/compromised', `/operator/institutions/${w.UTM.id}/keys/initialize`];
    for (let i = 0; i < 25; i++) {
      assert.equal((await w.call(routes[i % 3], { method: 'POST', token: w.alice.token, body: { reason: 'try' } })).status, 403);
      assert.equal((await w.call(routes[i % 3], { method: 'POST', body: { reason: 'try' } })).status, 401);
    }
    for (let i = 0; i < 20; i++) {
      const r = await w.call(routes[i % 3], { method: 'POST', token: w.op.token, body: {} });
      assert.equal(r.status, 400, `request ${i + 1} is handled (no reason given)`);
    }
    for (const route of routes) {
      const r = await w.call(route, { method: 'POST', token: w.op.token, body: { reason: 'one more', keyId: 'x' }, headers: { 'X-Forwarded-For': '203.0.113.9' } });
      assert.deepEqual([r.status, r.data.code], [429, 'RATE_LIMITED'], route);
    }
    assert.equal((await w.call(routes[0], { method: 'POST', token: w.alice.token, body: { reason: 'try' } })).status, 403, 'a non-Operator is still refused by role');
    assert.equal((await w.call('/operator/keys', { token: w.op.token })).status, 200, 'reading the status is not limited');
    assert.ok(!fs.existsSync(path.join(srv.dataDir, 'keyring', 'institution-keys.json')), 'no key was created by any of it');
  });

  test('the registrar set-up route is limited too', async () => {
    for (let i = 0; i < 20; i++) assert.equal((await w.call('/admin/signing-key/initialize', { method: 'POST', token: w.regUTM.token, body: {} })).status, 400);
    assert.equal((await w.call('/admin/signing-key/initialize', { method: 'POST', token: w.regUTM.token, body: { reason: 'Set up' } })).status, 429);
  });
});

// ===========================================================================
describe('Fix F — keyring status reports every condition', () => {
  test('unit: kek-missing, kek-rejected, not-initialized, empty, healthy, kek-incorrect, undecryptable, corrupt', () => {
    const d = tmp('tt-9b-f-');
    const file = path.join(d, 'keys.json');
    const kek = newKek();
    assert.equal(createKeyring({ KEYRING_PATH: file }).status().state, 'kek-missing');
    assert.equal(createKeyring({ KEYRING_PATH: file, KEYRING_ENCRYPTION_KEY: 'not-32-bytes' }).status().state, 'kek-rejected');
    assert.equal(ringAt(file, kek).status().state, 'not-initialized');
    fs.writeFileSync(file, JSON.stringify({ format: 'trusttrace-keyring/v1', keys: [] }), { mode: 0o600 });
    assert.equal(ringAt(file, kek).status().state, 'empty');
    ringAt(file, kek).initializeKey(inst('IPTA990'));
    assert.equal(ringAt(file, kek).status().state, 'healthy');
    const noKek = createKeyring({ KEYRING_PATH: file });
    assert.deepEqual([noKek.status().state, noKek.status().keyCount], ['kek-missing', 1], 'public keys are still listed');
    assert.equal(ringAt(file, newKek()).status().state, 'kek-incorrect');
    const data = readJson(file);
    data.keys[0].encryptedPrivateKey.tag = Buffer.alloc(16).toString('base64');
    writeJsonAtomic(file, data);
    assert.equal(ringAt(file, kek).status().state, 'undecryptable');
    fs.writeFileSync(file, 'garbage');
    assert.equal(ringAt(file, kek).status().state, 'corrupt');
    const text = JSON.stringify(ringAt(file, kek).status());
    assert.ok(!text.includes(kek), 'no secret in the report');
    fs.rmSync(d, { recursive: true, force: true });
  });

  test('API: KEK missing and KEK incorrect are reported as such', async () => {
    const d = tmp('tt-9b-fapi-');
    const file = path.join(d, 'keys.json');
    ringAt(file, TEST_KEYRING_KEY).initializeKey(inst('IPTA991'));
    const missing = await startServer({ KEYRING_ENCRYPTION_KEY: '', KEYRING_PATH: file }, { operator: true, signingKeys: false });
    const incorrect = await startServer({ KEYRING_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'), KEYRING_PATH: file }, { operator: true, signingKeys: false });
    try {
      for (const [srv, state, code] of [[missing, 'kek-missing', 'SIGNING_KEY_UNAVAILABLE'], [incorrect, 'kek-incorrect', 'KEK_INCORRECT']]) {
        const op = (await srv.call('/auth/login', { method: 'POST', body: OPERATOR })).data;
        const r = (await srv.call('/operator/keys', { token: op.token })).data;
        assert.deepEqual([r.keyring.state, r.keyring.errorCode, r.keyring.healthy, r.keys.length], [state, code, false, 1]);
        assert.match(srv.log(), state === 'kek-incorrect' ? /keyring is kek-incorrect \(KEK_INCORRECT\)/ : /not set/);
      }
    } finally {
      missing.stop();
      incorrect.stop();
      fs.rmSync(d, { recursive: true, force: true });
    }
  });
});

// ===========================================================================
describe('Safeguard G — ISSUING_DISABLED=true really is verification-only', () => {
  let srv;
  let w;
  let ringDir;
  let ringFile;
  before(async () => {
    ringDir = tmp('tt-9b-g-');
    ringFile = path.join(ringDir, 'keys.json');
    // Before: a normal server where UTM and UM set up keys and UTM issued one credential.
    const a = await startServer({ KEYRING_PATH: ringFile }, { operator: true, signingKeys: false });
    const wa = await world(a, { registrars: ['UTM', 'UM', 'UiTM'] });
    for (const i of [wa.UTM, wa.UM]) assert.equal((await wa.call(`/operator/institutions/${i.id}/keys/initialize`, { method: 'POST', token: wa.op.token, body: { reason: 'Set-up' } })).status, 201);
    const issued = await wa.issue(wa.regUTM, wa.alice, 'Issued before verification-only mode');
    assert.equal(issued.status, 200);
    const dbCopy = path.join(ringDir, 'db.json');
    fs.copyFileSync(path.join(a.dataDir, 'trusttrace_db.json'), dbCopy);
    a.stop();
    // After: the same data in verification-only mode.
    srv = await startServer({ KEYRING_PATH: ringFile, ISSUING_DISABLED: 'true' }, { signingKeys: false, prepare: (d) => fs.copyFileSync(dbCopy, path.join(d, 'trusttrace_db.json')) });
    w = await world(srv, { registrars: [], students: false });
    for (const a2 of ['UTM', 'UM', 'UiTM']) w[`reg${a2}`] = await w.login(`registrar@${a2.toLowerCase()}.edu.my`);
    w.alice = await w.login('alice.synthetic@student.utm.my');
    w.vc = issued.data.credential.verifiableCredential;
    w.ringBefore = fs.readFileSync(ringFile);
  });
  after(() => {
    srv?.stop();
    fs.rmSync(ringDir, { recursive: true, force: true });
  });
  const disabled = (r) => assert.deepEqual([r.status, r.data.code], [503, 'ISSUING_DISABLED'], JSON.stringify(r.data));

  test('status says so; verification, the public key registry and the live check keep working', async () => {
    assert.match(srv.log(), /Verification-only mode/);
    assert.equal((await w.call('/status')).data.status.issuingEnabled, false);
    const keys = (await w.call('/operator/keys', { token: w.op.token })).data.keyring;
    assert.deepEqual([keys.issuingDisabled, keys.state], [true, 'healthy']);
    assert.equal((await w.live(w.vc)).valid, true);
    assert.ok((await w.call('/did/registry')).data.institutions.some((d) => d.verificationMethod.some((m) => m.id === w.vc.verificationMethod)));
    assert.equal((await w.clientCheck(w.vc)).valid, true);
  });

  test('every signing path is blocked: registrar issuance, an auto-verified upload, a review approval, the Operator\'s final approval', async () => {
    const count = () => w.db().credentials.length;
    const n0 = count();
    disabled(await w.issue(w.regUTM, w.alice, 'Blocked'));
    disabled(await w.upload(w.alice, { title: 'Auto verified', issuer: 'Universiti Teknologi Malaysia', outcome: 'verified' }));
    assert.equal(count(), n0, 'nothing recorded');
    // A draft (no signing) still works.
    const draft = await w.upload(w.alice, { title: 'Draft still works', issuer: 'Universiti Teknologi Malaysia', outcome: 'review' });
    assert.deepEqual([draft.status, draft.data.credential.state], [200, 'Draft']);
    disabled(await w.review(w.regUTM, draft.data.credential.id, 'approve'));
    assert.equal(w.db().credentials.find((c) => c.id === draft.data.credential.id).review.decisions.length, 0, 'the refused approval is not recorded');
    // The Operator's final approval (institutions disagreed; nothing signed yet).
    const d2 = (await w.upload(w.alice, { title: 'Inter-university event', issuer: 'Universiti Malaya', outcome: 'review' })).data.credential;
    assert.equal((await w.review(w.regUTM, d2.id, 'reject', 'Not convinced')).status, 200);
    assert.equal((await w.review(w.regUM, d2.id, 'approve', 'On our list')).status, 200);
    assert.equal(w.db().credentials.find((c) => c.id === d2.id).review.status, 'conflict');
    disabled(await w.call(`/operator/reviews/${d2.id}/decision`, { method: 'POST', token: w.op.token, body: { decision: 'approve', reason: 'Final approval attempt' } }));
    const after2 = w.db().credentials.find((c) => c.id === d2.id);
    assert.deepEqual([after2.review.status, after2.verifiableCredential], ['conflict', null]);
  });

  test('no key is created or rotated; the keyring file is untouched', async () => {
    disabled(await w.call(`/operator/institutions/${w.UiTM.id}/keys/initialize`, { method: 'POST', token: w.op.token, body: { reason: 'Set-up' } }));
    disabled(await w.call('/admin/signing-key/initialize', { method: 'POST', token: w.regUiTM.token, body: { reason: 'Set-up' } }));
    disabled(await w.call(`/operator/institutions/${w.UTM.id}/keys/rotate`, { method: 'POST', token: w.op.token, body: { reason: 'Rotate' } }));
    assert.ok(fs.readFileSync(ringFile).equals(w.ringBefore));
    const unit = createKeyring({ KEYRING_ENCRYPTION_KEY: TEST_KEYRING_KEY, KEYRING_PATH: ringFile, ISSUING_DISABLED: 'true' });
    assert.throws(() => unit.initializeKey(inst('IPTA999')), isCode('ISSUING_DISABLED'));
    assert.throws(() => unit.sign(w.vc.verificationMethod, Buffer.from('x')), isCode('ISSUING_DISABLED'));
    assert.ok(fs.readFileSync(ringFile).equals(w.ringBefore));
  });

  test('marking a key compromised (a safety action) still works in verification-only mode', async () => {
    const um = w.db().institutions.find((i) => i.id === w.UM.id).signingKeys[0].keyId;
    const r = await w.call('/operator/keys/compromised', { method: 'POST', token: w.op.token, body: { keyId: um, reason: 'Precaution' } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
  });
});

// ===========================================================================
describe('Safeguard H — an institution\'s first key is an intentional, authorised set-up', () => {
  let srv;
  let w;
  before(async () => {
    srv = await startServer({}, { operator: true, signingKeys: false });
    w = await world(srv, { registrars: ['UTM', 'UM'], recruiter: true });
  });
  after(() => srv?.stop());
  const ringFile = () => path.join(srv.dataDir, 'keyring', 'institution-keys.json');
  const keyAudit = () => w.db().auditLog.filter((e) => e.action.startsWith('institution_key.'));

  test('with no keys: nothing exists yet and the status says so', async () => {
    assert.equal((await w.call('/operator/keys', { token: w.op.token })).data.keyring.state, 'not-initialized');
    assert.equal((await w.call('/admin/signing-key', { token: w.regUTM.token })).data.initialized, false);
  });

  test('a student\'s auto-verified upload never creates a key: it goes to review instead (nothing signed)', async () => {
    const r = await w.upload(w.alice, { title: 'Auto verified', issuer: 'Universiti Teknologi Malaysia', outcome: 'verified' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual([r.data.credential.state, r.data.credential.verifiableCredential], ['Draft', null]);
    assert.match(r.data.message, /signing key/);
    assert.ok(r.data.credential.aiForensics.reviewReasons.some((x) => /signing key/.test(x)));
    w.draft = r.data.credential;
    assert.ok(!fs.existsSync(ringFile()), 'no keyring was created');
    assert.equal(keyAudit().length, 0);
  });

  test('registrar issuance and review approval are refused with a clear next step until set-up; nothing is recorded', async () => {
    const n = w.db().credentials.length;
    const issued = await w.issue(w.regUTM, w.alice);
    assert.deepEqual([issued.status, issued.data.code], [409, 'SIGNING_KEY_NOT_INITIALIZED']);
    assert.match(issued.data.error, /set it up first/);
    assert.equal(w.db().credentials.length, n);
    const approve = await w.review(w.regUTM, w.draft.id, 'approve');
    assert.deepEqual([approve.status, approve.data.code], [409, 'SIGNING_KEY_NOT_INITIALIZED']);
    assert.equal(w.db().credentials.find((c) => c.id === w.draft.id).review.decisions.length, 0);
  });

  test('only the Operator or the institution\'s own registrar can set up a key — not students, recruiters or anonymous callers', async () => {
    for (const route of ['/admin/signing-key/initialize', `/operator/institutions/${w.UTM.id}/keys/initialize`]) {
      assert.equal((await w.call(route, { method: 'POST', body: { reason: 'x y z' } })).status, 401, route);
      for (const who of [w.alice, w.rita]) assert.equal((await w.call(route, { method: 'POST', token: who.token, body: { reason: 'x y z' } })).status, 403, route);
    }
    assert.equal((await w.call(`/operator/institutions/${w.UM.id}/keys/initialize`, { method: 'POST', token: w.regUTM.token, body: { reason: 'x y z' } })).status, 403, 'a registrar cannot use the Operator route');
    assert.equal((await w.call('/admin/signing-key', { token: w.alice.token })).status, 403);
    assert.equal((await w.call('/admin/signing-key/initialize', { method: 'POST', token: w.regUTM.token, body: {} })).status, 400, 'a reason is required');
    assert.ok(!fs.existsSync(ringFile()));
  });

  test('a registrar sets up their OWN institution\'s first key (audited); a second attempt is refused; signing then works', async () => {
    const r = await w.call('/admin/signing-key/initialize', { method: 'POST', token: w.regUTM.token, body: { reason: 'UTM joins TrustTrace', institutionId: w.UM.id } });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.match(r.data.key.keyId, new RegExp(`${w.UTM.code.toLowerCase()}#key-1$`), 'always the registrar\'s own institution');
    assert.equal(readJson(ringFile()).keys.filter((k) => k.institutionId === w.UM.id).length, 0, 'UM untouched');
    const entry = keyAudit().at(-1);
    assert.deepEqual([entry.action, entry.actor.id, entry.actor.role, entry.institutionId, entry.reason], ['institution_key.initialized', w.regUTM.user.id, 'admin', w.UTM.id, 'UTM joins TrustTrace']);
    assert.equal((await w.call('/admin/signing-key/initialize', { method: 'POST', token: w.regUTM.token, body: { reason: 'again' } })).status, 403);
    const status = (await w.call('/admin/signing-key', { token: w.regUTM.token })).data;
    assert.deepEqual([status.initialized, status.activeKeyId], [true, r.data.key.keyId]);
    assert.equal((await w.review(w.regUTM, w.draft.id, 'approve')).status, 200);
    assert.equal(w.db().credentials.find((c) => c.id === w.draft.id).state, 'Locked');
    const auto = await w.upload(w.alice, { title: 'Auto verified now', issuer: 'Universiti Teknologi Malaysia', outcome: 'verified' });
    assert.equal(auto.data.credential.state, 'Locked', 'with a key, auto-verified uploads are minted as before');
  });

  test('the Operator\'s final approval also needs the signer\'s key; the Operator sets it up (audited, one-time)', async () => {
    const d2 = (await w.upload(w.alice, { title: 'Inter-university event', issuer: 'Universiti Malaya', outcome: 'review' })).data.credential;
    assert.equal((await w.review(w.regUTM, d2.id, 'reject', 'Not convinced')).status, 200);
    assert.equal((await w.review(w.regUM, d2.id, 'approve', 'On our list')).status, 200);
    const final = (body) => w.call(`/operator/reviews/${d2.id}/decision`, { method: 'POST', token: w.op.token, body });
    const refused = await final({ decision: 'approve', reason: 'UM confirmed' });
    assert.deepEqual([refused.status, refused.data.code], [409, 'SIGNING_KEY_NOT_INITIALIZED']);
    assert.equal(w.db().credentials.find((c) => c.id === d2.id).review.status, 'conflict', 'nothing recorded');
    const init = await w.call(`/operator/institutions/${w.UM.id}/keys/initialize`, { method: 'POST', token: w.op.token, body: { reason: 'UM set-up' } });
    assert.equal(init.status, 201);
    assert.deepEqual([keyAudit().at(-1).actor.role, keyAudit().at(-1).institutionId], ['operator', w.UM.id]);
    const again = await w.call(`/operator/institutions/${w.UM.id}/keys/initialize`, { method: 'POST', token: w.op.token, body: { reason: 'again' } });
    assert.deepEqual([again.status, again.data.code], [409, 'KEY_ALREADY_ACTIVE']);
    assert.equal((await final({ decision: 'approve', reason: 'UM confirmed' })).status, 200);
    assert.equal(w.db().credentials.find((c) => c.id === d2.id).verifiableCredential.issuer.id, `did:trusttrace:institution:${w.UM.code.toLowerCase()}`);
  });

  test('rotation needs an existing key and an active institution; unknown institutions are 404', async () => {
    const r = await w.call(`/operator/institutions/${w.UiTM.id}/keys/rotate`, { method: 'POST', token: w.op.token, body: { reason: 'Rotate' } });
    assert.deepEqual([r.status, r.data.code], [409, 'NO_ACTIVE_KEY']);
    assert.equal((await w.call('/operator/institutions/inst-nope/keys/initialize', { method: 'POST', token: w.op.token, body: { reason: 'x y z' } })).status, 404);
    const d = tmp('tt-9b-h-');
    const ring = ringAt(path.join(d, 'keys.json'), newKek());
    const S = inst('IPTA998');
    ring.initializeKey(S);
    assert.throws(() => ring.rotate({ ...S, status: 'suspended' }), isCode('INSTITUTION_INACTIVE'));
    assert.throws(() => ring.initializeKey(inst('IPTA997', { status: 'suspended' })), isCode('INSTITUTION_INACTIVE'));
    fs.rmSync(d, { recursive: true, force: true });
  });
});

// ===========================================================================
describe('keyring CLI: status, backup, restore and development key set-up are safe', () => {
  const dir = tmp('tt-9b-cli-');
  const ringFile = path.join(dir, 'data', 'keyring', 'keys.json');
  const kek = newKek();
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = (args, env = {}) =>
    spawnSync(process.execPath, ['scripts/keyring.mjs', ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, NODE_ENV: 'test', MONGODB_URI: '', TRUSTTRACE_DATA_DIR: path.join(dir, 'data'), KEYRING_PATH: ringFile, KEYRING_ENCRYPTION_KEY: kek, KEYRING_ENCRYPTION_KEY_FILE: '', KEYRING_PREVIOUS_KEYS: '', ISSUING_DISABLED: '', ...env }
    });
  const out = (r) => `${r.stdout}${r.stderr}`;

  test('status: accurate state and exit code; never prints the key', () => {
    const none = cli(['status']);
    assert.equal(none.status, 0);
    assert.equal(JSON.parse(none.stdout).state, 'not-initialized');
    assert.equal(JSON.parse(cli(['status'], { KEYRING_ENCRYPTION_KEY: '' }).stdout).state, 'kek-missing');
    assert.equal(cli(['status'], { KEYRING_ENCRYPTION_KEY: '' }).status, 2);
    ringAt(ringFile, kek).initializeKey(inst('IPTA801'));
    const ok = cli(['status']);
    assert.deepEqual([ok.status, JSON.parse(ok.stdout).state], [0, 'healthy']);
    const wrong = cli(['status'], { KEYRING_ENCRYPTION_KEY: newKek() });
    assert.deepEqual([wrong.status, JSON.parse(wrong.stdout).state], [3, 'kek-incorrect']);
    for (const r of [none, ok, wrong]) assert.ok(!out(r).includes(kek) && !out(r).includes('encryptedPrivateKey'));
  });

  test('backup: never inside the project or data folder, never overwrites, never next to the key file; mode 600, verified', () => {
    const inProject = path.join(ROOT, 'stage9b-test-must-not-exist.json');
    assert.equal(cli(['backup', '--out', inProject]).status, 2);
    assert.ok(!fs.existsSync(inProject));
    assert.equal(cli(['backup', '--out', path.join(dir, 'data', 'bk.json')]).status, 2);
    const dest = path.join(dir, 'backups', 'keyring-1.json');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const r = cli(['backup', '--out', dest]);
    assert.equal(r.status, 0, out(r));
    assert.ok(fs.readFileSync(dest).equals(fs.readFileSync(ringFile)));
    assert.equal(fs.statSync(dest).mode & 0o777, 0o600);
    const again = cli(['backup', '--out', dest]);
    assert.equal(again.status, 2);
    assert.match(out(again), /already exists/);
    const kekFile = path.join(dir, 'backups', 'kek.key');
    fs.writeFileSync(kekFile, kek, { mode: 0o600 });
    assert.match(out(cli(['backup', '--out', path.join(dir, 'backups', 'keyring-2.json')], { KEYRING_ENCRYPTION_KEY: '', KEYRING_ENCRYPTION_KEY_FILE: kekFile })), /next to the keyring encryption key/);
    fs.rmSync(kekFile);
  });

  test('restore: refuses to replace an existing keyring unless asked (then keeps it); refuses a backup the KEK cannot open', () => {
    const backup = path.join(dir, 'backups', 'keyring-1.json');
    ringAt(ringFile, kek).initializeKey(inst('IPTA802')); // the live keyring has moved on since the backup
    const live = fs.readFileSync(ringFile);
    const refused = cli(['restore', '--from', backup]);
    assert.equal(refused.status, 5, out(refused));
    assert.ok(fs.readFileSync(ringFile).equals(live), 'unchanged');
    assert.equal(cli(['restore', '--from', backup], { KEYRING_ENCRYPTION_KEY: newKek() }).status, 3, 'a backup the KEK cannot open is refused');
    const garbage = path.join(dir, 'backups', 'garbage.json');
    fs.writeFileSync(garbage, 'nope');
    assert.equal(cli(['restore', '--from', garbage, '--replace']).status, 3);
    const ok = cli(['restore', '--from', backup, '--replace']);
    assert.equal(ok.status, 0, out(ok));
    const kept = path.join(path.dirname(ringFile), path.basename(JSON.parse(ok.stdout).previousFileKeptAs));
    assert.ok(fs.readFileSync(kept).equals(live), 'the replaced keyring is kept, not deleted');
    assert.ok(fs.readFileSync(ringFile).equals(fs.readFileSync(backup)));
    assert.equal(fs.statSync(ringFile).mode & 0o777, 0o600);
  });

  test('init-dev writes a mode-600 key file OUTSIDE the project only, never overwrites, never prints it; refused in production', () => {
    const inProject = path.join(ROOT, 'server', 'data', 'stage9b-test-must-not-exist.key');
    assert.equal(cli(['init-dev', '--out', inProject]).status, 2);
    assert.ok(!fs.existsSync(inProject));
    const file = path.join(dir, 'private', 'dev.key');
    const r = cli(['init-dev', '--out', file]);
    assert.equal(r.status, 0, out(r));
    const key = fs.readFileSync(file, 'utf8');
    assert.equal(Buffer.from(key, 'base64').length, 32);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    assert.ok(!out(r).includes(key));
    assert.match(out(r), new RegExp(`KEYRING_ENCRYPTION_KEY_FILE=${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.equal(cli(['init-dev', '--out', file]).status, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), key, 'not overwritten');
    assert.equal(cli(['init-dev', '--out', path.join(dir, 'private', 'prod.key')], { NODE_ENV: 'production' }).status, 2);
    // The new file is accepted as a KEK file.
    assert.deepEqual(keyringConfigProblems({ KEYRING_ENCRYPTION_KEY_FILE: file, KEYRING_PATH: ringFile, TRUSTTRACE_DATA_DIR: path.join(dir, 'data') }), []);
  });

  test('init-institution needs --yes and a healthy keyring', () => {
    assert.equal(cli(['init-institution', '--all-active', '--reason', 'Set-up']).status, 2);
    assert.equal(cli(['init-institution', '--all-active', '--reason', 'Set-up', '--yes'], { KEYRING_ENCRYPTION_KEY: newKek() }).status, 3);
    assert.equal(cli(['init-institution', '--all-active', '--reason', 'Set-up', '--yes'], { NODE_ENV: 'production' }).status, 2);
  });
});
