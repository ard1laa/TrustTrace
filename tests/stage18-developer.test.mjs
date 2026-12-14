// Stage 18 — hidden Developer Mode and the three hidden demo accounts.
// Throwaway demo folders, KEKs and developer keys only (never ~/.trusttrace).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ROOT, startServer } from './helpers.mjs';
import { startDemoServer } from '../scripts/demo.mjs';

const DEMO = path.join(ROOT, 'scripts', 'demo.mjs');
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const cleanup = [];
const running = new Set();

const PROTECTED = ['.env', ...fs.readdirSync(path.join(ROOT, 'server', 'data')).filter((f) => f.endsWith('.json')).map((f) => path.join('server', 'data', f))];
const hashes = () => Object.fromEntries(PROTECTED.map((f) => [f, sha(fs.readFileSync(path.join(ROOT, f)))]));
const realDevKey = path.join(os.homedir(), '.trusttrace', 'demo-developer.key');
const realDevKeyBefore = fs.existsSync(realDevKey) ? sha(fs.readFileSync(realDevKey)) : null;
let before0;
before(() => (before0 = hashes()));
after(() => {
  for (const c of running) c.kill();
  assert.deepEqual(hashes(), before0, 'the project .env and server/data are unchanged');
  assert.equal(fs.existsSync(realDevKey) ? sha(fs.readFileSync(realDevKey)) : null, realDevKeyBefore, 'the real demo developer key file is untouched');
  for (const d of cleanup) fs.rmSync(d, { recursive: true, force: true });
});

const base = tmp('tt-s18-');
const kekDir = tmp('tt-s18-kek-');
cleanup.push(base, kekDir);
const ctx = { root: path.join(base, 'demo'), kek: path.join(kekDir, 'dev.key'), devKey: path.join(kekDir, 'developer.key') };
const env = { ...process.env, TRUSTTRACE_DEMO_DEV_KEY_FILE: ctx.devKey, MONGODB_URI: 'mongodb://127.0.0.1:9/never' };
const demo = (args) => {
  const r = spawnSync(process.execPath, [DEMO, ...args, '--root', ctx.root, '--kek-file', ctx.kek], { cwd: ROOT, env, encoding: 'utf8' });
  return { status: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout };
};
async function call(base, p, { method = 'GET', body, token, dev } = {}) {
  const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(dev ? { 'x-developer-token': dev } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let data = {};
  try {
    data = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, data, text };
}

describe('Stage 18 — demo accounts trimmed to three hidden accounts', () => {
  test('set-up: KEK, developer key (mode 600, never printed), seeded demo with keys', () => {
    assert.equal(demo(['init-kek']).status, 0);
    const k = demo(['dev-key']);
    assert.equal(k.status, 0, k.out);
    const key = fs.readFileSync(ctx.devKey, 'utf8').trim();
    assert.ok(key.length >= 20);
    assert.equal(fs.statSync(ctx.devKey).mode & 0o777, 0o600);
    assert.ok(!k.out.includes(key), 'the key is never printed');
    assert.equal(demo(['dev-key']).out.includes('already exists'), true, 'never overwritten');
    assert.equal(demo(['seed']).status, 0);
    assert.equal(demo(['init-keys']).status, 0);
  });

  test('accounts-trim keeps the Registrar, Recruiter and Operator; backs up first; keeps credentials, keys and institutions', () => {
    const dbFile = path.join(ctx.root, 'data', 'trusttrace_db.json');
    const before = readJson(dbFile);
    assert.equal(demo(['accounts-trim']).status, 2, 'needs --yes');
    const r = demo(['accounts-trim', '--yes']);
    assert.equal(r.status, 0, r.out);
    const after = readJson(dbFile);
    assert.deepEqual(after.users.map((u) => u.email).sort(), ['operator@stage9c-demo.test', 'recruiter@hiring.stage9c-demo.test', 'registrar@alpha.stage9c-demo.test']);
    assert.ok(after.users.every((u) => u.isDemo === true), 'all three are hidden demo accounts');
    assert.equal(after.credentials.length, before.credentials.length, 'credentials kept');
    assert.deepEqual(after.institutions.map((i) => i.signingKeys?.length || 0), before.institutions.map((i) => i.signingKeys?.length || 0), 'keys kept');
    assert.equal(after.meta.keyringId, before.meta.keyringId);
    assert.ok(after.auditLog.filter((e) => e.action === 'account.removed_demo').length >= 3);
    const backups = fs.readdirSync(path.join(ctx.root, 'backups'));
    assert.ok(backups.some((f) => f.startsWith('trusttrace_db.before-accounts-trim-')));
    assert.equal(readJson(path.join(ctx.root, 'backups', backups.find((f) => f.startsWith('trusttrace_db.')))).users.length, before.users.length, 'the backup is the old database');
    const accounts = readJson(path.join(ctx.root, 'demo-accounts.json')).accounts;
    assert.equal(accounts.length, 3);
    assert.equal(fs.statSync(path.join(ctx.root, 'demo-accounts.json')).mode & 0o777, 0o600);
  });
});

describe('Stage 18 — Developer Mode on the isolated demo', () => {
  let srv;
  let key;
  let dev;
  const pw = (email) => readJson(path.join(ctx.root, 'demo-accounts.json')).accounts.find((a) => a.email === email).password;
  before(async () => {
    key = fs.readFileSync(ctx.devKey, 'utf8').trim();
    srv = await startDemoServer({ root: ctx.root, kekFile: ctx.kek, port: 30000 + Math.floor(Math.random() * 20000), devKeyFile: ctx.devKey }, {});
    running.add(srv.child);
  });
  after(() => srv?.child.kill());

  test('hidden: no account list without Developer Mode; hidden accounts cannot sign in from the normal form', async () => {
    assert.equal((await call(srv.base, '/auth/developer/demo-accounts')).status, 403);
    const providers = await call(srv.base, '/auth/providers');
    assert.ok(!/stage9c-demo\.test/.test(providers.text));
    assert.equal(providers.data.developerKeyRequired, true);
    const r = await call(srv.base, '/auth/login', { method: 'POST', body: { email: 'registrar@alpha.stage9c-demo.test', password: pw('registrar@alpha.stage9c-demo.test') } });
    assert.equal(r.status, 403);
    assert.equal((await call(srv.base, '/auth/developer/accounts')).status, 404, 'management routes look absent');
  });

  test('a wrong developer key is refused; the right key unlocks (developer token, management on); the key is never returned', async () => {
    const bad = await call(srv.base, '/auth/developer/unlock', { method: 'POST', body: { key: 'not-the-key' } });
    assert.equal(bad.status, 401);
    const ok = await call(srv.base, '/auth/developer/unlock', { method: 'POST', body: { key } });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.manage, true);
    assert.equal(ok.data.demoAccounts.length, 3);
    assert.ok(!ok.text.includes(key));
    dev = ok.data.developerToken;
    assert.ok(dev);
  });

  test('with Developer Mode: all three accounts sign in (password and one-tap) and reach their dashboards', async () => {
    const reg = await call(srv.base, '/auth/login', { method: 'POST', dev, body: { email: 'registrar@alpha.stage9c-demo.test', password: pw('registrar@alpha.stage9c-demo.test') } });
    assert.equal(reg.status, 200);
    assert.equal((await call(srv.base, '/admin/signing-key', { token: reg.data.token })).data.initialized, true, 'registrar dashboard: institution key');
    const cards = (await call(srv.base, '/auth/developer/demo-accounts', { dev })).data.demoAccounts;
    for (const c of cards) {
      const one = await call(srv.base, '/auth/demo-login', { method: 'POST', dev, body: { userId: c.id } });
      assert.equal(one.status, 200, c.email);
      const probe = { admin: '/admin/access-requests', recruiter: '/recruiter/search', operator: '/operator/overview' }[c.role];
      assert.equal((await call(srv.base, probe, { token: one.data.token })).status, 200, `${c.role} dashboard data`);
    }
  });

  test('management: create Registrar/Recruiter/Operator (synthetic addresses only), rename, reset password (shown once, sessions end)', async () => {
    assert.equal((await call(srv.base, '/auth/developer/accounts', { dev })).data.accounts.length, 3);
    const institutions = (await call(srv.base, '/auth/developer/accounts', { dev })).data.institutions;
    const beta = institutions.find((i) => i.name === 'Synthetic Demo College Beta');
    for (const [body, code] of [
      [{ role: 'student', name: 'Self Promoted', email: 'x@demo.test' }, 'ROLE_NOT_ALLOWED'],
      [{ role: 'operator', name: 'Real Looking', email: 'someone@gmail.com' }, 'SYNTHETIC_EMAIL_REQUIRED']
    ]) assert.equal((await call(srv.base, '/auth/developer/accounts', { method: 'POST', dev, body })).data.code, code);
    assert.equal((await call(srv.base, '/auth/developer/accounts', { method: 'POST', dev, body: { role: 'admin', name: 'No Institution', email: 'r@demo.test' } })).status, 400);
    const made = await call(srv.base, '/auth/developer/accounts', { method: 'POST', dev, body: { role: 'admin', name: 'Replacement Registrar Beta', email: 'registrar2@beta.stage9c-demo.test', institutionId: beta.id } });
    assert.equal(made.status, 201, made.text);
    assert.ok(made.data.password.length >= 16);
    const login = await call(srv.base, '/auth/login', { method: 'POST', dev, body: { email: 'registrar2@beta.stage9c-demo.test', password: made.data.password } });
    assert.equal(login.status, 200);
    assert.equal((await call(srv.base, '/admin/signing-key', { token: login.data.token })).data.institution.id, beta.id, 'scoped to its institution');
    const op = await call(srv.base, '/auth/developer/accounts', { method: 'POST', dev, body: { role: 'operator', name: 'Second Demo Operator', email: 'operator2@stage9c-demo.test' } });
    assert.equal(op.status, 201);
    const ren = await call(srv.base, `/auth/developer/accounts/${made.data.account.id}`, { method: 'PATCH', dev, body: { name: 'Renamed Registrar Beta' } });
    assert.equal(ren.data.account.name, 'Renamed Registrar Beta');
    const reset = await call(srv.base, `/auth/developer/accounts/${made.data.account.id}/password`, { method: 'POST', dev, body: {} });
    assert.equal(reset.status, 200);
    assert.equal((await call(srv.base, '/admin/signing-key', { token: login.data.token })).status, 401, 'old session ended');
    assert.equal((await call(srv.base, '/auth/login', { method: 'POST', dev, body: { email: 'registrar2@beta.stage9c-demo.test', password: made.data.password } })).status, 401, 'old password refused');
    assert.equal((await call(srv.base, '/auth/login', { method: 'POST', dev, body: { email: 'registrar2@beta.stage9c-demo.test', password: reset.data.password } })).status, 200);
    const audit = readJson(path.join(ctx.root, 'data', 'trusttrace_db.json')).auditLog.map((e) => e.action);
    for (const a of ['developer.unlocked', 'developer.demo_account_created', 'developer.demo_account_updated', 'developer.demo_password_reset']) assert.ok(audit.includes(a), a);
    // Only hidden demo accounts can be managed.
    assert.equal((await call(srv.base, '/auth/developer/accounts/not-a-demo-account/password', { method: 'POST', dev, body: {} })).status, 404);
  });

  test('normal Student registration still works (offline: link from the local outbox, "demo.mjs emails"); nobody can sign up as Operator', async () => {
    const body = { role: 'student', name: 'Natural Student', email: 'natural.student@alpha.stage9c-demo.test', password: 'natural-pass-123', institutionId: (await call(srv.base, '/auth/developer/accounts', { dev })).data.institutions.find((i) => i.name === 'Synthetic Demo University Alpha').id, studentId: 'NAT-0001' };
    const signed = await call(srv.base, '/auth/register', { method: 'POST', body });
    assert.equal(signed.status, 202);
    assert.equal(signed.data.delivery, 'offline', 'the offline demo says nothing was sent');
    const box = path.join(ctx.root, 'data', 'outbox');
    const saved = fs.readdirSync(box).map((f) => readJson(path.join(box, f))).filter((m) => m.to === body.email).at(-1);
    const link = (String(saved?.text || '').match(/https?:\/\/\S+#verifySignup=\S+/) || [])[0];
    assert.ok(link, 'the confirmation link was saved locally');
    assert.ok(link.startsWith(`http://localhost:${new URL(srv.base).port}/`), 'the link points at the demo itself');
    const token = decodeURIComponent(link.split('#verifySignup=')[1]);
    const done = await call(srv.base, '/auth/register/confirm', { method: 'POST', body: { token, password: body.password } });
    assert.equal(done.status, 200);
    assert.equal(done.data.user.role, 'student');
    assert.equal((await call(srv.base, '/auth/developer/outbox', { dev })).status, 404, 'the Demo emails route was removed (Stage 19)');
    const opSignUp = await call(srv.base, '/auth/register', { method: 'POST', body: { ...body, role: 'operator', email: 'wannabe@demo.test' } });
    assert.equal(opSignUp.status, 400, 'no self-service operator');
  });

  test('the developer key never appears in the database, the server log or any response; lock-out after repeated wrong keys', async () => {
    const dbText = fs.readFileSync(path.join(ctx.root, 'data', 'trusttrace_db.json'), 'utf8');
    assert.ok(!dbText.includes(key) && !srv.log().includes(key));
    let last;
    for (let i = 0; i < 7; i++) last = await call(srv.base, '/auth/developer/unlock', { method: 'POST', body: { key: `wrong-${i}` } });
    assert.equal(last.status, 429, 'too many attempts');
  });
});

describe('Stage 18 — management is limited to the isolated local demo', () => {
  test('a normal (non-local-only) server: even a valid developer key token cannot manage or read emails', async () => {
    const srv = await startServer({}, { signingKeys: false });
    try {
      const ok = await srv.call('/auth/developer/unlock', { method: 'POST', body: { key: 'test-key' } });
      assert.equal(ok.status, 200);
      assert.equal(ok.data.manage, false);
      const dev = ok.data.developerToken;
      for (const [m, p] of [['GET', '/auth/developer/accounts'], ['POST', '/auth/developer/accounts']]) {
        assert.equal((await srv.call(p, { method: m, dev, body: m === 'POST' ? { role: 'operator', name: 'X Y Z', email: 'x@y.test' } : undefined })).status, 404);
      }
    } finally {
      srv.stop();
    }
  });
});
