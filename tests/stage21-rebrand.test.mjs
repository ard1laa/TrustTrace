// Stage 21 — the demo's final names: TrustTrace University IPTA/IPTS and four
// hidden demo accounts (recruiter, two registrars, operator) at @trusttrace.com.
// Runs the real command on a throwaway seeded demo (synthetic data only).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ROOT } from './helpers.mjs';
import { startDemoServer } from '../scripts/demo.mjs';
import { REBRAND } from '../scripts/demo-brand.mjs';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const cleanup = [];
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const PROTECTED = ['.env', ...fs.readdirSync(path.join(ROOT, 'server', 'data')).filter((f) => f.endsWith('.json')).map((f) => path.join('server', 'data', f))];
const hashes = () => Object.fromEntries(PROTECTED.map((f) => [f, sha(fs.readFileSync(path.join(ROOT, f)))]));
let before0;
before(() => (before0 = hashes()));
after(() => {
  assert.deepEqual(hashes(), before0, '.env and server/data unchanged');
  for (const d of cleanup) fs.rmSync(d, { recursive: true, force: true });
});

describe('Stage 21 — demo rebrand', () => {
  const base = tmp('tt-s21-demo-');
  const secrets = tmp('tt-s21-secrets-');
  cleanup.push(base, secrets);
  const ctx = { root: path.join(base, 'demo'), kek: path.join(secrets, 'dev.key'), devKey: path.join(secrets, 'developer.key') };
  const env = { ...process.env, TRUSTTRACE_DEMO_DEV_KEY_FILE: ctx.devKey, TRUSTTRACE_DEMO_GMAIL_DIR: path.join(secrets, 'gmail') };
  const demo = (args) => {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'demo.mjs'), ...args, '--root', ctx.root, '--kek-file', ctx.kek], { cwd: ROOT, env, encoding: 'utf8', timeout: 120_000 });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const readDb = () => JSON.parse(fs.readFileSync(path.join(ctx.root, 'data', 'trusttrace_db.json'), 'utf8'));
  const call = async (b, p, { method = 'GET', body, dev } = {}) => {
    const res = await fetch(b + p, { method, headers: { 'Content-Type': 'application/json', ...(dev ? { 'x-developer-token': dev } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  let signedBefore;
  before(() => {
    for (const args of [['init-kek'], ['dev-key'], ['seed'], ['init-keys'], ['accounts-trim', '--yes']]) {
      const r = demo(args);
      assert.equal(r.status, 0, `${args[0]}: ${r.out}`);
    }
    signedBefore = readDb().credentials.map((c) => JSON.stringify(c.verifiableCredential));
  });

  test('accounts-rebrand: four hidden accounts and two renamed institutions; nothing else changes', () => {
    assert.equal(demo(['accounts-rebrand']).status, 2, 'needs --yes');
    const r = demo(['accounts-rebrand', '--yes']);
    assert.equal(r.status, 0, r.out);
    const db = readDb();
    const hidden = db.users.filter((u) => u.isDemo);
    assert.deepEqual(hidden.map((u) => u.email).sort(), REBRAND.accounts.map((a) => a.email).sort());
    const by = (e) => db.users.find((u) => u.email === e);
    assert.equal(by('recruiter@trusttrace.com').companyName, 'TrustTrace Sdn.Bhd');
    assert.equal(by('recruiter@trusttrace.com').name, 'Demo Recruiter');
    assert.equal(by('operator@trusttrace.com').name, 'TrustTrace Operator');
    assert.equal(by('registraripta@trusttrace.com').university, 'TrustTrace University IPTA');
    assert.equal(by('registraripts@trusttrace.com').university, 'TrustTrace University IPTS');
    assert.equal(by('registraripts@trusttrace.com').role, 'admin');
    const names = db.institutions.map((i) => i.name);
    assert.ok(names.includes('TrustTrace University IPTA') && names.includes('TrustTrace University IPTS'));
    assert.ok(!names.some((n) => /Synthetic Demo (University Alpha|College Beta)/.test(n)));
    // Signed credentials are untouched (their signatures stay valid).
    assert.deepEqual(db.credentials.map((c) => JSON.stringify(c.verifiableCredential)), signedBefore);
    // Accounts file: four entries, every one with a password, mode 600; nothing printed.
    const accFile = path.join(ctx.root, 'demo-accounts.json');
    const acc = JSON.parse(fs.readFileSync(accFile, 'utf8')).accounts;
    assert.equal(acc.length, 4);
    assert.ok(acc.every((a) => typeof a.password === 'string' && a.password.length >= 8));
    assert.equal(fs.statSync(accFile).mode & 0o777, 0o600);
    for (const a of acc) assert.ok(!r.out.includes(a.password), 'passwords never printed');
    // Audited; backups made.
    assert.ok(db.auditLog.some((e) => e.action === 'account.demo_renamed'));
    assert.ok(db.auditLog.some((e) => e.action === 'institution.renamed_demo'));
    assert.ok(fs.readdirSync(path.join(ctx.root, 'backups')).some((f) => f.includes('before-rebrand')));
    // Sample certificates name the new institutions.
    assert.match(fs.readFileSync(path.join(ctx.root, 'sample-certificates', 'README.txt'), 'utf8'), /TrustTrace University IPTS/);
  });

  test('running it again changes nothing and still succeeds', () => {
    const before1 = readDb().users.map((u) => `${u.id}:${u.email}:${u.name}`);
    const r = demo(['accounts-rebrand', '--yes']);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(readDb().users.map((u) => `${u.id}:${u.email}:${u.name}`), before1);
    assert.match(r.out, /"changedAccounts": \[\]/);
  });

  test('the four accounts sign in with one tap in Developer Mode, and the audit chain is intact; no email ever goes to them', async () => {
    const srv = await startDemoServer({ root: ctx.root, kekFile: ctx.kek, port: 30000 + Math.floor(Math.random() * 20000), devKeyFile: ctx.devKey });
    try {
      const key = fs.readFileSync(ctx.devKey, 'utf8').trim();
      const dev = (await call(srv.base, '/auth/developer/unlock', { method: 'POST', body: { key } })).data.developerToken;
      const cards = (await call(srv.base, '/auth/developer/demo-accounts', { dev })).data.demoAccounts;
      assert.equal(cards.length, 4);
      for (const c of cards) assert.equal((await call(srv.base, '/auth/demo-login', { method: 'POST', dev, body: { userId: c.id } })).status, 200, c.name);
      // Password sign-in with the saved passwords works too.
      for (const a of JSON.parse(fs.readFileSync(path.join(ctx.root, 'demo-accounts.json'), 'utf8')).accounts) {
        assert.equal((await call(srv.base, '/auth/login', { method: 'POST', dev, body: { email: a.email, password: a.password } })).status, 200, a.email);
      }
      // A sign-up attempt with a demo address answers like any other, but nothing is sent.
      const outbox = path.join(ctx.root, 'data', 'outbox');
      const count = () => (fs.existsSync(outbox) ? fs.readdirSync(outbox).length : 0);
      const n = count();
      const inst = (await call(srv.base, '/institutions?category=IPTA')).data.institutions.find((i) => i.name === 'TrustTrace University IPTA');
      assert.ok(inst, 'the renamed institution is listed for sign-up');
      const r = await call(srv.base, '/auth/register', { method: 'POST', body: { role: 'student', name: 'Someone', email: 'recruiter@trusttrace.com', password: 'whatever-pass-1', institutionId: inst.id } });
      assert.equal(r.status, 202);
      assert.equal(count(), n, 'no email to a hidden demo account');
    } finally {
      srv.child.kill();
    }
    const v = demo(['keyring', 'binding']);
    assert.equal(v.status, 0, v.out);
  });

  test('accounts-trim afterwards keeps all four renamed accounts', () => {
    const r = demo(['accounts-trim', '--yes']);
    assert.equal(r.status, 0, r.out);
    assert.equal(readDb().users.filter((u) => u.isDemo).length, 4);
  });
});
