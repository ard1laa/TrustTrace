// Stage 10 (demo platform: host binding, IPFS mock, local chain) and
// Stage 11 (one keyring per database: a second keyring is refused).
// Throwaway demo folders and KEKs only; the real data is never touched.
// The chain test needs the local Besu network: TRUSTTRACE_BESU_TESTS=1.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ROOT } from './helpers.mjs';
import { demoEnv, startDemoServer } from '../scripts/demo.mjs';
import { bindingFrom } from '../server/crypto/keyringBinding.js';

const DEMO = path.join(ROOT, 'scripts', 'demo.mjs');
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const port = () => 30000 + Math.floor(Math.random() * 25000);
const cleanup = [];
const running = new Set();

function newCtx(label) {
  const base = tmp(`tt-s11-${label}-`);
  const kekDir = tmp(`tt-s11-kek-${label}-`);
  cleanup.push(base, kekDir);
  return { root: path.join(base, 'demo'), kek: path.join(kekDir, 'dev.key') };
}
const demo = (ctx, args) => {
  const r = spawnSync(process.execPath, [DEMO, ...args, '--root', ctx.root, '--kek-file', ctx.kek], { cwd: ROOT, env: { ...process.env, MONGODB_URI: 'mongodb://127.0.0.1:9/never' }, encoding: 'utf8' });
  return { status: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout };
};
const json = (r) => JSON.parse(r.stdout.slice(r.stdout.indexOf('{')));
const ringFile = (ctx) => path.join(ctx.root, 'data', 'keyring', 'institution-keys.json');
const dbOf = (ctx) => readJson(path.join(ctx.root, 'data', 'trusttrace_db.json'));
async function call(base, p, { method = 'GET', body, token } = {}) {
  const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
async function serve(ctx, extra = {}) {
  const s = await startDemoServer({ root: ctx.root, kekFile: ctx.kek, port: port(), ...extra });
  running.add(s.child);
  s.child.once('exit', () => running.delete(s.child));
  return { ...s, stop: () => new Promise((r) => (s.child.exitCode !== null ? r() : (s.child.once('exit', r), s.child.kill()))) };
}
async function signIn(base, ctx) {
  const acc = Object.fromEntries(readJson(path.join(ctx.root, 'demo-accounts.json')).accounts.map((a) => [a.email, a]));
  const login = async (email) => (await call(base, '/auth/login', { method: 'POST', body: { email, password: acc[email].password } })).data;
  return { op: await login('operator@stage9c-demo.test'), regA: await login('registrar@alpha.stage9c-demo.test'), stuA: await login('student@alpha.stage9c-demo.test'), rec: await login('recruiter@hiring.stage9c-demo.test') };
}
const inst = (ctx) => readJson(path.join(ctx.root, 'demo-institutions.json')).institutions;
const issue = (base, w, title) => call(base, '/credentials/issue', { method: 'POST', token: w.regA.token, body: { studentUserId: w.stuA.user.id, achievementTitle: title, competencyDomain: 'Leadership', issuanceDate: '2026-02-01' } });

const PROTECTED = ['.env', ...fs.readdirSync(path.join(ROOT, 'server', 'data')).filter((f) => f.endsWith('.json')).map((f) => path.join('server', 'data', f))];
const hashes = () => Object.fromEntries(PROTECTED.map((f) => [f, sha(fs.readFileSync(path.join(ROOT, f)))]));
let before0;
before(() => (before0 = hashes()));
after(() => {
  for (const c of running) c.kill();
  assert.deepEqual(hashes(), before0, 'the project .env and server/data are byte-identical');
  for (const d of cleanup) fs.rmSync(d, { recursive: true, force: true });
});

// ===========================================================================
describe('Stage 10 — demo platform', () => {
  test('the demo listens on 127.0.0.1 only (unless --lan), uses the local IPFS mock, and the chain is off until chain-setup', async () => {
    const ctx = newCtx('host');
    assert.equal(demo(ctx, ['init-kek']).status, 0);
    const c = json(demo(ctx, ['check']));
    assert.equal(c.isolated, true);
    assert.equal(c.facts.listensOn, '127.0.0.1');
    assert.equal(c.facts.ipfs, 'mock');
    assert.equal(c.facts.blockchain, 'off');
    assert.equal(json(demo(ctx, ['check', '--lan'])).facts.listensOn, '0.0.0.0');
    assert.equal(json(demo(ctx, ['check', '--no-ipfs'])).facts.ipfs, 'off');
    assert.equal(demo(ctx, ['seed']).status, 0);
    const s = await serve(ctx);
    assert.match(s.log(), /API listening on http:\/\/127\.0\.0\.1:/);
    const w = await signIn(s.base, ctx);
    const ipfs = await call(s.base, '/operator/ipfs/status', { token: w.op.token });
    assert.equal(ipfs.status, 200);
    assert.match(JSON.stringify(ipfs.data), /mock/);
    const chain = await call(s.base, '/operator/blockchain/status', { token: w.op.token });
    assert.equal(chain.data.state, 'disabled');
    await s.stop();
  });

  test('a default server (no HOST) still listens on every interface — unchanged behaviour', () => {
    const src = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
    assert.match(src, /String\(process\.env\.HOST \|\| ''\)\.trim\(\) \|\| '0\.0\.0\.0'/);
  });

  test('chain-setup: a demo-only registry on the LOCAL Besu chain; issuers registered; credentials anchored and verified on-chain', { skip: process.env.TRUSTTRACE_BESU_TESTS ? false : 'set TRUSTTRACE_BESU_TESTS=1 with the local chain running' }, async () => {
    const ctx = newCtx('chain');
    assert.equal(demo(ctx, ['init-kek']).status, 0);
    assert.equal(demo(ctx, ['seed']).status, 0);
    assert.equal(demo(ctx, ['init-keys']).status, 0);
    const projectDeployment = fs.existsSync(path.join(ROOT, 'blockchain', 'data', 'dev-accounts.json')) ? sha(fs.readFileSync(path.join(ROOT, 'blockchain', 'data', 'dev-accounts.json'))) : null;
    const r = demo(ctx, ['chain-setup']);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(json(r).registered.length, 2);
    const cfg = readJson(path.join(ctx.root, 'chain', 'demo-chain.json'));
    assert.equal(cfg.rpcUrl, 'http://127.0.0.1:8545');
    assert.equal((fs.statSync(path.join(ctx.root, 'chain', 'accounts.json')).mode & 0o777), 0o600);
    assert.ok(!r.out.includes(readJson(path.join(ctx.root, 'chain', 'accounts.json')).admin.privateKey), 'no key printed');
    if (projectDeployment) assert.equal(sha(fs.readFileSync(path.join(ROOT, 'blockchain', 'data', 'dev-accounts.json'))), projectDeployment, 'the project chain accounts file is unchanged');
    const s = await serve(ctx, { chain: cfg });
    const w = await signIn(s.base, ctx);
    const issued = await issue(s.base, w, 'Synthetic On-Chain Award');
    assert.equal(issued.status, 200);
    let v;
    for (let i = 0; i < 30; i++) {
      v = await call(s.base, '/verify', { method: 'POST', token: w.rec.token, body: { credentialId: issued.data.credential.id } });
      if (v.data.verification?.blockchain?.status === 'confirmed' || v.data.blockchain?.status === 'confirmed') break;
      await new Promise((res) => setTimeout(res, 1000));
    }
    assert.match(JSON.stringify(v.data), /"status":"confirmed"/);
    assert.equal(v.data.verification.overallValid, true);
    await s.stop();
  });
});

// ===========================================================================
describe('Stage 11 — one keyring per database', () => {
  test('state table: the database records the keyring it uses; a different or replacement keyring is refused', () => {
    const D = 'db-' + 'a'.repeat(32);
    const K1 = 'kr-' + '1'.repeat(32);
    const K2 = 'kr-' + '2'.repeat(32);
    const st = (kr) => ({ meta: { databaseId: D, ...(kr ? { keyringId: kr } : {}) } });
    assert.equal(bindingFrom({ databaseId: D, keyringId: K1, keyCount: 2 }, st(K1)).state, 'bound');
    assert.equal(bindingFrom({ databaseId: D, keyringId: K2, keyCount: 2 }, st(K1)).state, 'other-keyring');
    assert.equal(bindingFrom({ databaseId: D, keyringId: null, keyCount: 2 }, st(K1)).state, 'other-keyring', 'a pre-Stage-11 copy after the database adopted a keyring');
    assert.equal(bindingFrom({ databaseId: null, keyringId: null, keyCount: 0 }, st(K1)).state, 'other-keyring', 'a lost keyring replaced by an empty one');
    assert.equal(bindingFrom({ databaseId: D, keyringId: null, keyCount: 2 }, st(null)).state, 'bound', 'Stage 9C bindings keep working');
    assert.equal(bindingFrom({ databaseId: null, keyringId: null, keyCount: 0 }, st(null)).state, 'new-keyring');
    assert.equal(bindingFrom({ databaseId: D, keyringId: K2, keyCount: 1 }, st(K1)).usable, false);
  });

  const ctx = newCtx('second');
  let w;
  let s;
  after(async () => s && (await s.stop()));

  test('first key set-up records the keyring identity on both sides', () => {
    assert.equal(demo(ctx, ['init-kek']).status, 0);
    assert.equal(demo(ctx, ['seed']).status, 0);
    assert.equal(demo(ctx, ['init-keys', '--institution', inst(ctx).alpha.code]).status, 0);
    const ring = readJson(ringFile(ctx));
    assert.match(ring.keyringId, /^kr-[0-9a-f]{32}$/);
    assert.equal(dbOf(ctx).meta.keyringId, ring.keyringId);
    assert.equal(json(demo(ctx, ['keyring', 'binding'])).state, 'bound');
  });

  test('a second keyring for the same database is refused everywhere (CLI, Operator set-up, signing); the first is unchanged', async () => {
    const original = ringFile(ctx);
    const aside = path.join(path.dirname(ctx.kek), 'first-keyring.json');
    fs.copyFileSync(original, aside);
    // A second, empty keyring in its place (e.g. a second server, or the original "lost").
    fs.renameSync(original, `${original}.moved-by-test`);
    const b = demo(ctx, ['keyring', 'binding']);
    assert.equal(b.status, 3);
    assert.equal(json(b).state, 'other-keyring');
    const cli = demo(ctx, ['init-keys', '--institution', inst(ctx).beta.code]);
    assert.notEqual(cli.status, 0);
    assert.match(cli.out, /KEYRING_DATABASE_MISMATCH|different keyring/);
    s = await serve(ctx);
    w = await signIn(s.base, ctx);
    const opInit = await call(s.base, `/operator/institutions/${inst(ctx).beta.id}/keys/initialize`, { method: 'POST', token: w.op.token, body: { reason: 'Stage 11 test' } });
    assert.equal(opInit.data.code, 'KEYRING_DATABASE_MISMATCH');
    assert.equal((await issue(s.base, w, 'Refused With Second Keyring')).data.code, 'KEYRING_DATABASE_MISMATCH');
    assert.equal((await call(s.base, '/operator/keys', { token: w.op.token })).data.binding.state, 'other-keyring');
    await s.stop();
    s = null;
    assert.equal(fs.existsSync(original), false, 'no keyring file was created by the refused attempts');
    assert.equal(sha(fs.readFileSync(aside)), sha(fs.readFileSync(`${original}.moved-by-test`)));
  });

  test('bind refuses without --new-keyring; with it (keyring truly lost) the new keyring is adopted, audited, and key ids continue', async () => {
    const plain = demo(ctx, ['keyring', 'bind', '--reason', 'Stage 11 test', '--yes']);
    assert.equal(plain.status, 3);
    const adopt = demo(ctx, ['keyring', 'bind', '--new-keyring', '--reason', 'Original keyring lost (Stage 11 test)', '--yes']);
    assert.equal(adopt.status, 0, adopt.out);
    const ring = readJson(ringFile(ctx));
    assert.equal(dbOf(ctx).meta.keyringId, ring.keyringId);
    assert.ok(dbOf(ctx).auditLog.some((e) => e.action === 'keyring.replaced' && e.details.previousKeyringId));
    s = await serve(ctx);
    w = await signIn(s.base, ctx);
    // Alpha's old key-1 is gone with the lost keyring; the operator sets up key-2.
    const again = await call(s.base, `/operator/institutions/${inst(ctx).alpha.id}/keys/initialize`, { method: 'POST', token: w.op.token, body: { reason: 'Replacement after keyring loss' } });
    assert.equal(again.status, 201, JSON.stringify(again.data));
    assert.match(again.data.key.keyId, /#key-2$/, 'never key-1 again');
    assert.equal((await issue(s.base, w, 'Synthetic After Adoption')).status, 200);
    await s.stop();
    s = null;
  });

  test('a Stage 9C binding (no keyring identity yet) keeps working and is upgraded by the next key change or by bind', () => {
    const c = newCtx('upgrade');
    assert.equal(demo(c, ['init-kek']).status, 0);
    assert.equal(demo(c, ['seed']).status, 0);
    assert.equal(demo(c, ['init-keys', '--institution', inst(c).alpha.code]).status, 0);
    // Make it look like Stage 9C left it: no keyringId on either side.
    const ring = readJson(ringFile(c));
    delete ring.keyringId;
    fs.writeFileSync(ringFile(c), JSON.stringify(ring, null, 2), { mode: 0o600 });
    const dbFile = path.join(c.root, 'data', 'trusttrace_db.json');
    const db = readJson(dbFile);
    delete db.meta.keyringId;
    fs.writeFileSync(dbFile, JSON.stringify(db, null, 2));
    assert.equal(json(demo(c, ['keyring', 'binding'])).state, 'bound');
    const up = demo(c, ['keyring', 'bind', '--reason', 'Upgrade to Stage 11 identity', '--yes']);
    assert.equal(up.status, 0, up.out);
    assert.match(readJson(ringFile(c)).keyringId, /^kr-/);
    assert.equal(readJson(dbFile).meta.keyringId, readJson(ringFile(c)).keyringId);
    assert.equal(json(demo(c, ['keyring', 'bind', '--reason', 'again', '--yes'])).changed, false);
  });
});
