// Stage 9C — isolated demo keyring setup, integration, backup and recovery.
// Everything runs through scripts/demo.mjs against throwaway demo folders and
// throwaway KEK files in the system temp folder. Synthetic data only. The real
// database (server/data), the project .env and MongoDB are never used: the
// launcher is even started with a poisoned MONGODB_URI in its own environment
// to prove it never reaches a demo process.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ROOT } from './helpers.mjs';
import { demoEnv, startDemoServer, locationProblems } from '../scripts/demo.mjs';
import { createKeyring } from '../server/crypto/institutionKeys.js';
import { bindingFrom, bindingConsistencyProblems, ensureDatabaseId } from '../server/crypto/keyringBinding.js';
import { signCredentialV2 } from '../server/crypto/credentialV2.js';
import * as engine from '../server/crypto/ecdsaEngine.js';
import { checkCredentialSignature } from '../src/lib/verification.js';
import { pointFromHex } from '../src/lib/p256.js';

const TEST_JWT = 'stage9c-test-only-session-secret';
const POISON_URI = 'mongodb://127.0.0.1:9/stage9c-must-never-be-used';
const DEMO = path.join(ROOT, 'scripts', 'demo.mjs');
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const mode = (f) => fs.statSync(f).mode & 0o777;
const port = () => 30000 + Math.floor(Math.random() * 25000);
const cleanup = [];

// The launcher runs with a hostile parent environment: a MongoDB URI and a
// dotenv override flag. Neither may reach a demo process.
const HOSTILE = { ...process.env, MONGODB_URI: POISON_URI, DOTENV_CONFIG_OVERRIDE: 'true', KEYRING_ENCRYPTION_KEY: '' };

function newCtx(label) {
  const base = tmp(`tt-9c-${label}-`);
  const kekDir = tmp(`tt-9c-kek-${label}-`);
  cleanup.push(base, kekDir);
  return { root: path.join(base, 'demo'), kek: path.join(kekDir, 'dev.key'), kekDir, base };
}
function demo(ctx, args, { kek = ctx.kek } = {}) {
  const r = spawnSync(process.execPath, [DEMO, ...args, '--root', ctx.root, '--kek-file', kek], { cwd: ROOT, env: HOSTILE, encoding: 'utf8' });
  return { status: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout };
}
const json = (r) => JSON.parse(r.stdout.slice(r.stdout.indexOf('{')));
// A disposable copy of a demo (folder + its own KEK copy), for destructive tests.
function copyCtx(ctx, label) {
  const c = newCtx(label);
  fs.cpSync(ctx.root, c.root, { recursive: true });
  fs.copyFileSync(ctx.kek, c.kek);
  fs.chmodSync(c.kek, 0o600);
  return c;
}

const responses = [];
async function call(base, p, { method = 'GET', body, token } = {}) {
  const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  responses.push(text);
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, data };
}
const running = new Set();
async function serve(ctx, { verificationOnly = false, kek = ctx.kek } = {}) {
  const s = await startDemoServer({ root: ctx.root, kekFile: kek, port: port(), verificationOnly }, { extraEnv: { JWT_SECRET: TEST_JWT } });
  running.add(s.child);
  s.child.once('exit', () => running.delete(s.child));
  return { ...s, stop: () => new Promise((r) => (s.child.exitCode !== null ? r() : (s.child.once('exit', r), s.child.kill()))) };
}
function accountsOf(ctx) {
  return Object.fromEntries(readJson(path.join(ctx.root, 'demo-accounts.json')).accounts.map((a) => [a.email, a]));
}
async function signIn(base, ctx) {
  const acc = accountsOf(ctx);
  const login = async (email) => (await call(base, '/auth/login', { method: 'POST', body: { email, password: acc[email].password } })).data;
  return {
    op: await login('operator@stage9c-demo.test'),
    regA: await login('registrar@alpha.stage9c-demo.test'),
    regB: await login('registrar@beta.stage9c-demo.test'),
    stuA: await login('student@alpha.stage9c-demo.test'),
    stuB: await login('student@beta.stage9c-demo.test'),
    rec: await login('recruiter@hiring.stage9c-demo.test')
  };
}
const institutionsOf = (ctx) => readJson(path.join(ctx.root, 'demo-institutions.json')).institutions;
function sealScan(userId, { title, issuer }) {
  const payload = { p: { userId, extracted: { achievementTitle: title, issuingOrganization: issuer, issuanceDate: '2026-03-01', competencyDomain: 'Leadership' }, forensics: { passed: true, outcome: 'verified', reviewReasons: [], fileHash: crypto.randomBytes(32).toString('hex'), overallConfidence: 97 } }, exp: Math.floor(Date.now() / 1000) + 3600 };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${crypto.createHmac('sha256', `${TEST_JWT}:sealed`).update(body).digest('base64url')}`;
}
const issue = (base, reg, student, title) => call(base, '/credentials/issue', { method: 'POST', token: reg.token, body: { studentUserId: student.user.id, achievementTitle: title, competencyDomain: 'Leadership', issuanceDate: '2026-02-01' } });
const verify = (base, credentialId, token) => call(base, '/verify', { method: 'POST', token, body: { credentialId } });

// --- The real data must never change. --------------------------------------
const PROTECTED_FILES = ['.env', ...fs.readdirSync(path.join(ROOT, 'server', 'data')).filter((f) => f.endsWith('.json')).map((f) => path.join('server', 'data', f))];
const protectedHashes = () => Object.fromEntries(PROTECTED_FILES.map((f) => [f, sha(fs.readFileSync(path.join(ROOT, f)))]));
let protectedBefore;
before(() => {
  protectedBefore = protectedHashes();
});
after(() => {
  for (const child of running) child.kill();
  assert.deepEqual(protectedHashes(), protectedBefore, 'the project .env and server/data must be byte-identical');
  assert.equal(fs.existsSync(path.join(ROOT, 'server', 'data', 'keyring')), false, 'no keyring in the real data folder');
  for (const d of cleanup) fs.rmSync(d, { recursive: true, force: true });
});

// ===========================================================================
describe('Stage 9C-A — isolation gate', () => {
  test('a fresh demo folder is isolated: local JSON only, MongoDB disabled, no dotenv file read', () => {
    const ctx = newCtx('iso');
    const r = demo(ctx, ['check']);
    assert.equal(r.status, 0, r.out);
    const { isolated, facts } = json(r);
    assert.equal(isolated, true);
    assert.equal(facts.databaseAdapter, 'json-local');
    assert.equal(facts.mongoDbDisabled, true);
    assert.equal(facts.mongoUriPresentInProcess, false, 'the poisoned parent MONGODB_URI never reached the demo process');
    assert.equal(facts.variablesLoadedFromDotenvFiles, 0);
    assert.equal(facts.dataDirectory, path.join(ctx.root, 'data'));
    assert.equal(facts.keyringPath, path.join(ctx.root, 'data', 'keyring', 'institution-keys.json'));
    assert.equal(facts.kekAndKeyringSeparate, true);
    assert.ok(!r.out.includes(POISON_URI));
    assert.equal(fs.existsSync(ctx.root), false, 'check creates nothing');
  });

  test('a demo folder inside the project, its data folder or the historical backups is refused; nothing is created', () => {
    for (const root of [path.join(ROOT, 'server', 'data', 'stage9c-refused'), path.join(ROOT, 'stage9c-refused'), path.join(os.homedir(), 'TrustTrace_Backups', 'stage9c-refused'), path.join(os.homedir(), 'Downloads', 'TrustTrace Latest BackUp', 'x')]) {
      const ctx = { root, kek: path.join(tmp('tt-9c-kek-'), 'k') };
      cleanup.push(path.dirname(ctx.kek));
      for (const cmd of ['check', 'seed', 'init-kek']) assert.notEqual(demo(ctx, [cmd]).status, 0, `${cmd} must refuse ${root}`);
      assert.equal(fs.existsSync(root), false, `${root} must not be created`);
    }
    assert.ok(locationProblems(os.tmpdir(), path.join(ROOT, 'k.key')).some((p) => /KEK file must not be inside the TrustTrace project/.test(p)));
  });

  test('a KEK file inside the demo folder is refused', () => {
    const ctx = newCtx('isokek');
    const r = demo(ctx, ['check'], { kek: path.join(ctx.root, 'dev.key') });
    assert.equal(r.status, 2);
    assert.match(r.out, /KEK file must not be inside the demo folder/);
  });

  test('a MONGODB_URI written into the demo.env file still never reaches the process', () => {
    const ctx = newCtx('isoenv');
    fs.mkdirSync(ctx.root, { recursive: true });
    fs.writeFileSync(path.join(ctx.root, 'demo.env'), `MONGODB_URI=${POISON_URI}\nKEYRING_ENCRYPTION_KEY=${'ab'.repeat(32)}\n`);
    const { facts, isolated } = json(demo(ctx, ['check']));
    assert.equal(facts.mongoUriPresentInProcess, false);
    assert.equal(facts.variablesLoadedFromDotenvFiles, 0, 'pre-set (blank) variables are never overridden by dotenv');
    assert.equal(isolated, true);
  });

  test('local-only mode refuses to start the server (or the CLI) if any MONGODB_URI is set — without connecting or printing it', async () => {
    const ctx = newCtx('guard');
    const env = { ...demoEnv({ root: ctx.root, kekFile: ctx.kek, port: port() }), MONGODB_URI: POISON_URI };
    const child = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    child.stdout.on('data', (d) => (log += d));
    child.stderr.on('data', (d) => (log += d));
    const code = await new Promise((r) => child.on('exit', r));
    assert.equal(code, 1);
    assert.match(log, /TRUSTTRACE_LOCAL_ONLY=true but a MONGODB_URI is set \(value not shown\)/);
    assert.ok(!log.includes(POISON_URI) && !log.includes('127.0.0.1:9'), 'the URI is never printed');
    assert.ok(!/MongoDB unavailable|falling back/i.test(log), 'no connection was attempted');
    assert.equal(fs.existsSync(path.join(ctx.root, 'data', 'trusttrace_db.json')), false, 'nothing was written');
    const cli = spawnSync(process.execPath, ['scripts/keyring.mjs', 'binding'], { cwd: ROOT, env, encoding: 'utf8' });
    assert.notEqual(cli.status, 0);
    assert.ok(!`${cli.stdout}${cli.stderr}`.includes(POISON_URI));
  });

  test('local-only mode without an explicit data folder, or in production, is refused', async () => {
    const ctx = newCtx('guard2');
    const base = demoEnv({ root: ctx.root, kekFile: ctx.kek, port: port() });
    for (const env of [{ ...base, TRUSTTRACE_DATA_DIR: '' }, { ...base, NODE_ENV: 'production' }]) {
      const r = spawnSync(process.execPath, ['scripts/keyring.mjs', 'binding'], { cwd: ROOT, env, encoding: 'utf8' });
      assert.notEqual(r.status, 0);
      assert.match(`${r.stdout}${r.stderr}`, /TRUSTTRACE_LOCAL_ONLY=true (needs an explicit TRUSTTRACE_DATA_DIR|cannot be used with NODE_ENV=production)|production/);
    }
  });
});

// ===========================================================================
describe('Stage 9C-B…E — KEK, synthetic demo, key set-up, roles and the credential lifecycle', () => {
  const ctx = newCtx('main');
  let srv;
  let w;
  let inst;
  let kekText;
  const ring = () => readJson(path.join(ctx.root, 'data', 'keyring', 'institution-keys.json'));
  const dbFile = () => readJson(path.join(ctx.root, 'data', 'trusttrace_db.json'));
  const st = {};
  after(async () => srv && (await srv.stop()));

  test('init-kek: 32 random bytes in a mode-600 file (folder 700) outside the project; the key is never printed', () => {
    const r = demo(ctx, ['init-kek']);
    assert.equal(r.status, 0, r.out);
    kekText = fs.readFileSync(ctx.kek, 'utf8').trim();
    assert.equal(Buffer.from(kekText, 'base64').length, 32);
    assert.equal(mode(ctx.kek), 0o600);
    assert.equal(mode(path.dirname(ctx.kek)), 0o700);
    assert.ok(!r.out.includes(kekText));
    const again = demo(ctx, ['init-kek']);
    assert.match(again.out, /already exists/);
    assert.equal(fs.readFileSync(ctx.kek, 'utf8').trim(), kekText, 'never overwritten');
  });

  test('seed: synthetic institutions and accounts through the real API; passwords only in a mode-600 file', () => {
    const r = demo(ctx, ['seed']);
    assert.equal(r.status, 0, r.out);
    const acc = accountsOf(ctx);
    assert.equal(mode(path.join(ctx.root, 'demo-accounts.json')), 0o600);
    assert.equal(Object.keys(acc).length, 6);
    const passwords = Object.values(acc).map((a) => a.password);
    assert.equal(new Set(passwords).size, 6, 'each account has its own generated password');
    for (const p of passwords) assert.ok(!r.out.includes(p), 'passwords are not printed');
    const raw = fs.readFileSync(path.join(ctx.root, 'data', 'trusttrace_db.json'), 'utf8');
    for (const p of passwords) assert.ok(!raw.includes(p), 'the database stores only password hashes');
    inst = institutionsOf(ctx);
    assert.deepEqual([inst.alpha.name, inst.beta.name], ['Synthetic Demo University Alpha', 'Synthetic Demo College Beta']);
    const users = dbFile().users;
    assert.equal(users.find((u) => u.email === 'operator@stage9c-demo.test').role, 'operator');
    for (const e of ['registrar@alpha.stage9c-demo.test', 'recruiter@hiring.stage9c-demo.test']) assert.equal(users.find((u) => u.email === e).accountStatus, 'verified');
    assert.equal(fs.existsSync(path.join(ctx.root, 'data', 'keyring', 'institution-keys.json')), false, 'seeding creates no key');
    assert.equal(demo(ctx, ['seed']).status, 3, 'a second seed is refused');
  });

  test('before any key: signing fails safely, a student upload creates no key, unauthorised roles cannot set one up', async () => {
    if (srv) await srv.stop();
    srv = await serve(ctx);
    w = await signIn(srv.base, ctx);
    const refused = await issue(srv.base, w.regA, w.stuA, 'Synthetic Award Before Keys');
    assert.equal(refused.status, 409);
    assert.equal(refused.data.code, 'SIGNING_KEY_NOT_INITIALIZED');
    const upload = await call(srv.base, '/credentials/issue', { method: 'POST', token: w.stuA.token, body: { achievementTitle: 'Synthetic Hackathon', issuingOrganization: inst.alpha.name, issuanceDate: '2026-03-01', competencyDomain: 'Leadership', scanToken: sealScan(w.stuA.user.id, { title: 'Synthetic Hackathon', issuer: inst.alpha.name }) } });
    assert.equal(upload.status, 200, JSON.stringify(upload.data));
    assert.equal(upload.data.credential.state, 'Draft');
    assert.match(upload.data.message, /has not set up its signing key/);
    st.draftId = upload.data.credential.id;
    for (const [token, p] of [
      [w.stuA.token, '/admin/signing-key/initialize'],
      [w.rec.token, '/admin/signing-key/initialize'],
      [w.stuA.token, `/operator/institutions/${inst.alpha.id}/keys/initialize`],
      [w.rec.token, `/operator/institutions/${inst.alpha.id}/keys/initialize`],
      [w.regA.token, `/operator/institutions/${inst.alpha.id}/keys/initialize`],
      [null, `/operator/institutions/${inst.alpha.id}/keys/initialize`]
    ]) {
      const r = await call(srv.base, p, { method: 'POST', token, body: { reason: 'Stage 9C unauthorised attempt' } });
      assert.ok([401, 403].includes(r.status), `${p} must refuse (got ${r.status})`);
    }
    assert.equal(fs.existsSync(path.join(ctx.root, 'data', 'keyring', 'institution-keys.json')), false, 'still no key');
    await srv.stop();
    srv = null;
  });

  test('key set-up: Alpha with the CLI, Beta through the Operator route; unique key ids, audited, bound to this database', async () => {
    const cli = demo(ctx, ['init-keys', '--institution', inst.alpha.code]);
    assert.equal(cli.status, 0, cli.out);
    if (srv) await srv.stop();
    srv = await serve(ctx);
    w = await signIn(srv.base, ctx);
    const beta = await call(srv.base, `/operator/institutions/${inst.beta.id}/keys/initialize`, { method: 'POST', token: w.op.token, body: { reason: 'Stage 9C synthetic demo setup' } });
    assert.equal(beta.status, 201, JSON.stringify(beta.data));
    assert.equal((await call(srv.base, `/operator/institutions/${inst.beta.id}/keys/initialize`, { method: 'POST', token: w.op.token, body: { reason: 'again' } })).data.code, 'KEY_ALREADY_ACTIVE');
    assert.equal((await call(srv.base, '/admin/signing-key/initialize', { method: 'POST', token: w.regA.token, body: { reason: 'again' } })).status, 403);
    const keys = ring().keys;
    assert.deepEqual(keys.map((k) => k.keyId).sort(), [`did:trusttrace:institution:${inst.alpha.code.toLowerCase()}#key-1`, `did:trusttrace:institution:${inst.beta.code.toLowerCase()}#key-1`].sort());
    st.keyA = keys.find((k) => k.institutionId === inst.alpha.id).keyId;
    st.keyB = keys.find((k) => k.institutionId === inst.beta.id).keyId;
    const audit = dbFile().auditLog.filter((e) => e.action === 'institution_key.initialized');
    assert.equal(audit.length, 2);
    assert.deepEqual(audit.map((e) => e.actor.role).sort(), ['operator', 'operator-cli']);
    assert.ok(audit.every((e) => /Stage 9C/.test(e.reason)));
    const ringFile = ring();
    assert.match(ringFile.databaseId, /^db-[0-9a-f]{32}$/);
    assert.equal(ringFile.databaseId, dbFile().meta.databaseId, 'the keyring carries this database\'s identity');
    const view = await call(srv.base, '/operator/keys', { token: w.op.token });
    assert.equal(view.data.binding.state, 'bound');
    assert.equal(view.data.keyring.state, 'healthy');
  });

  test('private keys stay encrypted in the keyring; the database and API hold public keys only; the KEK appears nowhere', async () => {
    for (const k of ring().keys) {
      assert.equal(k.encryptedPrivateKey.alg, 'AES-256-GCM');
      assert.ok(!('privateKey' in k) && !('d' in (k.publicKeyJwk || {})));
    }
    const raw = fs.readFileSync(path.join(ctx.root, 'data', 'trusttrace_db.json'), 'utf8');
    assert.ok(!/encryptedPrivateKey|PRIVATE KEY|"d"\s*:/.test(raw));
    const reg = await call(srv.base, '/did/registry');
    assert.ok(!/encryptedPrivateKey|PRIVATE KEY|"d"\s*:/.test(JSON.stringify(reg.data)));
    const kekHex = Buffer.from(kekText, 'base64').toString('hex');
    for (const hay of [raw, fs.readFileSync(path.join(ctx.root, 'data', 'keyring', 'institution-keys.json'), 'utf8'), srv.log(), responses.join('\n')]) {
      assert.ok(!hay.includes(kekText) && !hay.includes(kekHex));
    }
  });

  test('signing and verification: correct institution key, tamper detection, web client check, institution scoping', async () => {
    const a = await issue(srv.base, w.regA, w.stuA, 'Synthetic Leadership Award');
    assert.equal(a.status, 200, JSON.stringify(a.data));
    st.credA = a.data.credential;
    assert.equal(st.credA.verifiableCredential.proof.verificationMethod, st.keyA);
    const v = await verify(srv.base, st.credA.id, w.rec.token);
    assert.equal(v.data.verification.overallValid, true);
    assert.equal(v.data.signingKey.keyId, st.keyA);
    // The browser's own check, with the public registry a browser downloads.
    const reg = (await call(srv.base, '/did/registry')).data;
    const keys = new Map();
    for (const doc of reg.institutions) for (const vm of doc.verificationMethod) keys.set(vm.id, { point: pointFromHex(vm.publicKeyHex), status: vm.trusttraceKeyStatus, issuerDid: doc.id, institutionName: doc.name });
    const client = await checkCredentialSignature(st.credA.verifiableCredential, { keys, legacy: null });
    assert.equal(client.valid, true);
    // Change a signed field: the signature no longer matches.
    const forged = structuredClone(st.credA.verifiableCredential);
    forged.credentialSubject.achievement.title = 'Synthetic Leadership Award (Edited)';
    assert.equal((await checkCredentialSignature(forged, { keys, legacy: null })).valid, false);
    assert.equal((await call(srv.base, '/verify', { method: 'POST', body: { rawVcJson: forged } })).data.verification.overallValid, false);
    assert.equal((await call(srv.base, '/verify', { method: 'POST', token: w.stuA.token, body: { credentialId: st.credA.id, simulateTamper: true } })).data.verification.steps.step4_ecdsaMath.passed, false);
    // Institution scoping: Beta's registrar can't issue to Alpha's student or review Alpha's draft.
    assert.ok([403, 404].includes((await issue(srv.base, w.regB, w.stuA, 'Cross-institution attempt')).status));
    assert.ok([403, 404].includes((await call(srv.base, `/credentials/${st.draftId}/review`, { method: 'POST', token: w.regB.token, body: { decision: 'approve', reason: 'cross-institution attempt' } })).status));
    const b = await issue(srv.base, w.regB, w.stuB, 'Synthetic Debate Finalist');
    assert.equal(b.data.credential.verifiableCredential.proof.verificationMethod, st.keyB, 'Beta signs with its own key');
  });

  test('student upload → registrar review → signed with the institution key; recruiter and QR verification', async () => {
    const reviewed = await call(srv.base, `/credentials/${st.draftId}/review`, { method: 'POST', token: w.regA.token, body: { decision: 'approve', reason: 'Stage 9C synthetic review' } });
    assert.equal(reviewed.status, 200, JSON.stringify(reviewed.data));
    const v = await verify(srv.base, st.draftId, w.rec.token);
    assert.equal(v.data.verification.overallValid, true);
    assert.equal(v.data.signingKey.keyId, st.keyA);
    const link = await call(srv.base, '/share-links', { method: 'POST', token: w.stuA.token, body: { kind: 'credential', credentialId: st.credA.id } });
    assert.equal(link.status, 200);
    const qr = await call(srv.base, '/verify', { method: 'POST', body: { candidateLookup: `http://localhost${link.data.path}` } });
    assert.equal(qr.data.verification.overallValid, true, 'QR (short link) verification');
    assert.equal((await call(srv.base, '/operator/keys', { token: w.rec.token })).status, 403, 'recruiters cannot manage keys');
    const actions = new Set(dbFile().auditLog.map((e) => e.action));
    for (const a of ['institution_key.initialized', 'credential.issued_by_registrar', 'credential.submitted_for_review']) assert.ok(actions.has(a), a);
    assert.equal((await call(srv.base, '/operator/audit/verify', { token: w.op.token })).data.ok, true, 'audit hash chain intact');
    await srv.stop();
    srv = null;
  });

  test('verification-only mode: no signing and no key set-up, verification still works', async () => {
    if (srv) await srv.stop();
    srv = await serve(ctx, { verificationOnly: true });
    w = await signIn(srv.base, ctx);
    const r = await issue(srv.base, w.regA, w.stuA, 'Refused In Verification-Only Mode');
    assert.equal(r.data.code, 'ISSUING_DISABLED');
    assert.equal((await call(srv.base, `/operator/institutions/${inst.alpha.id}/keys/rotate`, { method: 'POST', token: w.op.token, body: { reason: 'Stage 9C test' } })).data.code, 'ISSUING_DISABLED');
    assert.equal((await verify(srv.base, st.credA.id, w.rec.token)).data.verification.overallValid, true);
    await srv.stop();
    srv = null;
  });

  test('a wrong KEK fails closed (status and signing); verification still works; nothing is changed', async () => {
    const other = path.join(tmp('tt-9c-kek-wrong-'), 'wrong.key');
    cleanup.push(path.dirname(other));
    fs.writeFileSync(other, crypto.randomBytes(32).toString('base64'), { mode: 0o600 });
    const ringBefore = sha(fs.readFileSync(path.join(ctx.root, 'data', 'keyring', 'institution-keys.json')));
    const s = demo(ctx, ['keyring', 'status'], { kek: other });
    assert.equal(s.status, 3);
    assert.equal(json(s).state, 'kek-incorrect');
    if (srv) await srv.stop();
    srv = await serve(ctx, { kek: other });
    w = await signIn(srv.base, ctx);
    assert.equal((await issue(srv.base, w.regA, w.stuA, 'Refused With Wrong KEK')).data.code, 'KEK_INCORRECT');
    assert.equal((await verify(srv.base, st.credA.id, w.rec.token)).data.verification.overallValid, true);
    await srv.stop();
    srv = null;
    assert.equal(sha(fs.readFileSync(path.join(ctx.root, 'data', 'keyring', 'institution-keys.json'))), ringBefore);
  });

  test('a corrupted keyring (disposable copy) is reported as corrupt; signing is refused; verification still works', async () => {
    const c = copyCtx(ctx, 'corrupt');
    fs.writeFileSync(path.join(c.root, 'data', 'keyring', 'institution-keys.json'), '{"format":"trusttrace-keyring/v1","keys":[{"keyId":');
    const s = demo(c, ['keyring', 'status']);
    assert.equal(s.status, 3);
    assert.equal(json(s).state, 'corrupt');
    const cs = await serve(c);
    const cw = await signIn(cs.base, c);
    assert.equal((await issue(cs.base, cw.regA, cw.stuA, 'Refused With Corrupt Keyring')).data.code, 'KEYRING_CORRUPT');
    assert.equal((await verify(cs.base, st.credA.id, cw.rec.token)).data.verification.overallValid, true);
    await cs.stop();
  });

  test('retired and compromised keys (disposable copy): retired keys still verify, compromised keys do not', async () => {
    const c = copyCtx(ctx, 'rotate');
    const cs = await serve(c);
    const cw = await signIn(cs.base, c);
    const rot = await call(cs.base, `/operator/institutions/${inst.alpha.id}/keys/rotate`, { method: 'POST', token: cw.op.token, body: { reason: 'Stage 9C disposable rotation test' } });
    assert.equal(rot.status, 200, JSON.stringify(rot.data));
    assert.match(rot.data.key.keyId, /#key-2$/);
    assert.equal((await verify(cs.base, st.credA.id, cw.rec.token)).data.verification.overallValid, true, 'signed with the retired key-1: still valid');
    const fresh = await issue(cs.base, cw.regA, cw.stuA, 'Synthetic After Rotation');
    assert.equal(fresh.data.credential.verifiableCredential.proof.verificationMethod, rot.data.key.keyId);
    const comp = await call(cs.base, '/operator/keys/compromised', { method: 'POST', token: cw.op.token, body: { keyId: st.keyA, reason: 'Stage 9C disposable compromise test' } });
    assert.equal(comp.status, 200, JSON.stringify(comp.data));
    assert.equal((await verify(cs.base, st.credA.id, cw.rec.token)).data.verification.overallValid, false, 'key-1 compromised: its credentials fail');
    assert.equal((await verify(cs.base, fresh.data.credential.id, cw.rec.token)).data.verification.overallValid, true, 'key-2 unaffected');
    await cs.stop();
  });

  // =========================================================================
  test('backup: mode 600, outside the project and the KEK folder, verified checksum, no KEK inside', () => {
    const bdir = tmp('tt-9c-backups-');
    cleanup.push(bdir);
    st.bdir = bdir;
    st.backup = path.join(bdir, 'keyring-backup-1.json');
    const r = demo(ctx, ['keyring', 'backup', '--out', st.backup]);
    assert.equal(r.status, 0, r.out);
    assert.equal(mode(st.backup), 0o600);
    const live = path.join(ctx.root, 'data', 'keyring', 'institution-keys.json');
    assert.equal(sha(fs.readFileSync(st.backup)), sha(fs.readFileSync(live)));
    const text = fs.readFileSync(st.backup, 'utf8');
    assert.ok(!text.includes(kekText) && !text.includes(Buffer.from(kekText, 'base64').toString('hex')), 'the backup never contains the KEK');
    assert.notEqual(path.dirname(st.backup), path.dirname(ctx.kek));
    for (const bad of [path.join(ctx.root, 'data', 'b.json'), path.join(ROOT, 'b.json'), path.join(path.dirname(ctx.kek), 'b.json'), st.backup]) {
      assert.notEqual(demo(ctx, ['keyring', 'backup', '--out', bad]).status, 0, `backup to ${bad} must be refused`);
    }
    assert.equal(fs.existsSync(path.join(ROOT, 'b.json')), false);
    assert.equal(sha(fs.readFileSync(st.backup)), sha(fs.readFileSync(live)), 'an existing backup is never overwritten');
  });

  test('restore: refused while the demo server runs and without --replace; with --replace the current file is kept aside', async () => {
    const live = path.join(ctx.root, 'data', 'keyring', 'institution-keys.json');
    const started = demo(ctx, ['start', '--background', '--port', String(port())]);
    assert.equal(started.status, 0, started.out);
    try {
      assert.equal(demo(ctx, ['keyring', 'restore', '--from', st.backup, '--replace']).status, 3, 'refused while the server runs');
    } finally {
      assert.equal(demo(ctx, ['stop']).status, 0);
    }
    const before = fs.readFileSync(live);
    assert.equal(demo(ctx, ['keyring', 'restore', '--from', st.backup]).status, 5, 'KEYRING_EXISTS without --replace');
    const r = demo(ctx, ['keyring', 'restore', '--from', st.backup, '--replace']);
    assert.equal(r.status, 0, r.out);
    const out = json(r);
    assert.equal(out.binding, 'bound');
    const aside = path.isAbsolute(out.previousFileKeptAs) ? out.previousFileKeptAs : path.join(ROOT, out.previousFileKeptAs);
    assert.deepEqual(fs.readFileSync(aside), before, 'the replaced keyring is kept, byte for byte');
    assert.equal(json(demo(ctx, ['keyring', 'status'])).state, 'healthy');
    assert.equal(demo(ctx, ['keyring', 'binding']).status, 0);
    if (srv) await srv.stop();
    srv = await serve(ctx);
    w = await signIn(srv.base, ctx);
    assert.equal((await verify(srv.base, st.credA.id, w.rec.token)).data.verification.overallValid, true, 'still verifies after the restore');
    const again = await issue(srv.base, w.regA, w.stuA, 'Synthetic After Restore');
    assert.equal(again.data.credential.verifiableCredential.proof.verificationMethod, st.keyA);
    await srv.stop();
    srv = null;
  });

  test('restoring an older keyring never reverses a compromise, and key ids are never reused (disposable copy)', async () => {
    const c = copyCtx(ctx, 'revive');
    const old = path.join(st.bdir, 'revive-before-compromise.json');
    assert.equal(demo(c, ['keyring', 'backup', '--out', old]).status, 0);
    let cs = await serve(c);
    let cw = await signIn(cs.base, c);
    assert.equal((await call(cs.base, '/operator/keys/compromised', { method: 'POST', token: cw.op.token, body: { keyId: st.keyA, reason: 'Stage 9C disposable compromise' } })).status, 200);
    await cs.stop();
    const r = demo(c, ['keyring', 'restore', '--from', old, '--replace']);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(json(r).behindRegistry, [{ keyId: st.keyA, keyring: 'active', registry: 'compromised' }], 'the restore warns that the file is older than the registry');
    assert.equal(readJson(path.join(c.root, 'data', 'keyring', 'institution-keys.json')).keys.find((k) => k.keyId === st.keyA).status, 'active', 'the old file says active…');
    cs = await serve(c);
    cw = await signIn(cs.base, c);
    assert.equal((await verify(cs.base, st.credA.id, cw.rec.token)).data.verification.overallValid, false, '…but the credential still fails');
    assert.equal((await issue(cs.base, cw.regA, cw.stuA, 'Refused After Revive Attempt')).data.code, 'KEY_COMPROMISED');
    const reg = (await call(cs.base, '/did/registry')).data;
    const vm = reg.institutions.flatMap((d) => d.verificationMethod).find((m) => m.id === st.keyA);
    assert.equal(vm.trusttraceKeyStatus, 'compromised');
    // The restored file still lists key-1 as active: setting up a new key is
    // refused until the compromise is re-applied to the keyring.
    const blocked = await call(cs.base, `/operator/institutions/${inst.alpha.id}/keys/initialize`, { method: 'POST', token: cw.op.token, body: { reason: 'Stage 9C replacement key' } });
    assert.equal(blocked.data.code, 'KEYRING_BEHIND_REGISTRY');
    const reapply = await call(cs.base, '/operator/keys/compromised', { method: 'POST', token: cw.op.token, body: { keyId: st.keyA, reason: 'Re-apply after restoring an older keyring' } });
    assert.equal(reapply.status, 200, JSON.stringify(reapply.data));
    assert.equal(reapply.data.keyringUpdated, true);
    const fresh = await call(cs.base, `/operator/institutions/${inst.alpha.id}/keys/initialize`, { method: 'POST', token: cw.op.token, body: { reason: 'Stage 9C replacement key' } });
    assert.equal(fresh.status, 201, JSON.stringify(fresh.data));
    assert.match(fresh.data.key.keyId, /#key-2$/, 'a new version, never key-1 again');
    assert.equal((await issue(cs.base, cw.regA, cw.stuA, 'Synthetic With Replacement Key')).data.credential.verifiableCredential.proof.verificationMethod, fresh.data.key.keyId);
    await cs.stop();
  });

  // =========================================================================
  test('Stage 9C-G: another database\'s keyring is refused (signing, set-up, compromise, restore, bind)', async () => {
    const other = newCtx('otherdb');
    fs.copyFileSync(ctx.kek, other.kek);
    fs.chmodSync(other.kek, 0o600);
    assert.equal(demo(other, ['seed']).status, 0);
    // A restore of database A's backup into database B is refused.
    const r = demo(other, ['keyring', 'restore', '--from', st.backup]);
    assert.equal(r.status, 3);
    assert.match(r.out, /belongs to a different database/);
    assert.equal(fs.existsSync(path.join(other.root, 'data', 'keyring', 'institution-keys.json')), false, 'nothing restored');
    // Put A's keyring in B's place by hand (a misconfiguration): refused everywhere.
    fs.mkdirSync(path.join(other.root, 'data', 'keyring'), { recursive: true, mode: 0o700 });
    const placed = path.join(other.root, 'data', 'keyring', 'institution-keys.json');
    fs.copyFileSync(path.join(ctx.root, 'data', 'keyring', 'institution-keys.json'), placed);
    const placedHash = sha(fs.readFileSync(placed));
    const b = demo(other, ['keyring', 'binding']);
    assert.equal(b.status, 3);
    assert.equal(json(b).state, 'mismatch');
    const bind = demo(other, ['keyring', 'bind', '--reason', 'Stage 9C test', '--yes']);
    assert.equal(bind.status, 3);
    assert.match(bind.out, /does not belong to this database/);
    const os2 = await serve(other);
    const ow = await signIn(os2.base, other);
    const oi = institutionsOf(other);
    assert.equal((await issue(os2.base, ow.regA, ow.stuA, 'Refused With Another Database Keyring')).data.code, 'KEYRING_DATABASE_MISMATCH');
    assert.equal((await call(os2.base, `/operator/institutions/${oi.alpha.id}/keys/initialize`, { method: 'POST', token: ow.op.token, body: { reason: 'Stage 9C test' } })).data.code, 'KEYRING_DATABASE_MISMATCH');
    // Same institution code in both databases → same key id; A's keyring is never touched from B.
    assert.equal(oi.alpha.code, inst.alpha.code);
    const comp = await call(os2.base, '/operator/keys/compromised', { method: 'POST', token: ow.op.token, body: { keyId: st.keyA, reason: 'Stage 9C test' } });
    assert.equal(comp.data.code, 'KEYRING_DATABASE_MISMATCH');
    const keysView = await call(os2.base, '/operator/keys', { token: ow.op.token });
    assert.equal(keysView.data.binding.state, 'mismatch');
    await os2.stop();
    assert.equal(sha(fs.readFileSync(placed)), placedHash, 'the other database\'s keyring was not changed');
  });
});

// ===========================================================================
describe('Stage 9C-G — binding rules (unit level, temporary files)', () => {
  const dir = tmp('tt-9c-bind-');
  cleanup.push(dir);
  const kek = crypto.randomBytes(32).toString('base64');
  const ringAt = (file) => createKeyring({ KEYRING_ENCRYPTION_KEY: kek, KEYRING_PATH: file });
  const institution = (id, code) => ({ id, code, name: `Synthetic ${code}`, status: 'active' });
  const fields = () => ({
    credentialId: `vc-${crypto.randomBytes(4).toString('hex')}`,
    subjectDid: engine.newHolderIdentity().did,
    issuanceDate: '2026-03-14',
    achievement: { title: 'Synthetic Workshop', category: 'Workshop', issuingOrganization: 'Synthetic', competencyDomain: 'Programming', attainedLevel: 'Advanced', masteryScore: 90, result: null, description: null },
    eventOrganiser: null
  });

  test('state table', () => {
    const A = 'db-' + 'a'.repeat(32);
    const B = 'db-' + 'b'.repeat(32);
    const st = (id) => ({ meta: id ? { databaseId: id } : {} });
    assert.equal(bindingFrom({ databaseId: A, keyCount: 2 }, st(A)).state, 'bound');
    assert.equal(bindingFrom({ databaseId: A, keyCount: 2 }, st(B)).state, 'mismatch');
    assert.equal(bindingFrom({ databaseId: A, keyCount: 2 }, st(null)).state, 'mismatch');
    assert.equal(bindingFrom({ databaseId: null, keyCount: 0 }, st(A)).state, 'new-keyring');
    assert.equal(bindingFrom({ databaseId: null, keyCount: 0 }, st(null)).state, 'new-keyring');
    assert.equal(bindingFrom({ databaseId: null, keyCount: 3 }, st(null)).state, 'legacy');
    assert.equal(bindingFrom({ databaseId: null, keyCount: 3 }, st(A)).state, 'unverified');
    for (const s of ['mismatch', 'unverified']) assert.equal(bindingFrom(s === 'mismatch' ? { databaseId: A, keyCount: 1 } : { databaseId: null, keyCount: 1 }, st(s === 'mismatch' ? B : A)).usable, false);
  });

  test('a pre-Stage-9C (legacy) keyring keeps working; binding it is explicit and checked; it is never re-bound', () => {
    const file = path.join(dir, 'legacy.json');
    const ring = ringAt(file);
    const I = institution('inst-syn-1', 'IPTA901');
    ring.initializeKey(I); // no database identity: a legacy keyring
    const state = { meta: {}, institutions: [{ ...I }] };
    assert.equal(bindingFrom(ring.header(), state).state, 'legacy');
    assert.ok(signCredentialV2(state, state.institutions[0], fields(), ring).verifiableCredential, 'legacy still signs (compatibility)');
    // The database gets an identity but the keyring has none: refused until bound.
    const { databaseId } = ensureDatabaseId(state);
    assert.throws(() => signCredentialV2(state, state.institutions[0], fields(), ring), (e) => e.code === 'KEYRING_DATABASE_MISMATCH');
    assert.deepEqual(bindingConsistencyProblems(ring, state), []);
    assert.equal(ring.bindDatabase(databaseId).changed, true);
    assert.equal(ring.bindDatabase(databaseId).changed, false);
    assert.ok(signCredentialV2(state, state.institutions[0], fields(), ring).verifiableCredential);
    assert.throws(() => ring.bindDatabase('db-' + 'c'.repeat(32)), (e) => e.code === 'KEYRING_DATABASE_MISMATCH', 'never re-bound');
    // A different database (different institution ids) fails the consistency check.
    assert.ok(bindingConsistencyProblems(ringAt(file), { meta: {}, institutions: [institution('inst-other', 'IPTA901')] }).length > 0);
  });

  test('a new keyring is stamped at its first key; rotation into another database\'s keyring is refused inside the lock', () => {
    const file = path.join(dir, 'new.json');
    const ring = ringAt(file);
    const A = 'db-' + '1'.repeat(32);
    const I = institution('inst-syn-2', 'IPTA902');
    ring.initializeKey(I, { databaseId: A });
    assert.equal(ring.header().databaseId, A);
    ring.initializeKey(institution('inst-syn-3', 'IPTA903'), { databaseId: A });
    assert.equal(ring.header().keyCount, 2);
    assert.throws(() => ring.rotate(I, { databaseId: 'db-' + '2'.repeat(32) }), (e) => e.code === 'KEYRING_DATABASE_MISMATCH');
    assert.throws(() => ring.initializeKey(institution('inst-syn-4', 'IPTA904'), { databaseId: 'db-' + '2'.repeat(32) }), (e) => e.code === 'KEYRING_DATABASE_MISMATCH');
    assert.equal(ring.header().keyCount, 2, 'nothing was added');
    const legacyLike = readJson(file);
    legacyLike.databaseId = 'not-an-id';
    fs.writeFileSync(path.join(dir, 'bad.json'), JSON.stringify(legacyLike));
    assert.equal(ringAt(path.join(dir, 'bad.json')).status().state, 'corrupt', 'a malformed identity is a damaged file');
  });
});
