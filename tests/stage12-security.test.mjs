// Stage 12 — security review regression tests (throwaway server and data).
// Route inventory (every route probed without a session and with each role),
// IDOR checks with real ids, audited denials, headers, error hygiene, and the
// fixes made in this stage (benchmark 500, simulated-transfer crash).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { startServer, OPERATOR, ROOT, JWT_SECRET } from './helpers.mjs';

const PW = 'password123';
const STAFF = { dataUrl: `data:image/png;base64,${Buffer.from('synthetic-staff-id').toString('base64')}`, fileName: 'id.png', mimeType: 'image/png' };
const SRC = fs.readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');
const ROUTES = [...SRC.matchAll(/app\.(get|post|put|patch|delete)\('(\/api\/[^']*)',([^\n]*)/g)].map((m) => ({ method: m[1].toUpperCase(), path: m[2], mw: m[3] }));

// Routes that answer without a session, on purpose (reviewed in Stage 12).
const PUBLIC = new Set([
  'GET /api/status', 'GET /api/taxonomy', 'GET /api/did/registry', 'POST /api/verify/status', 'GET /api/did/issuer', 'GET /api/events',
  'GET /api/auth/providers', 'POST /api/auth/login', 'POST /api/auth/developer/unlock', 'GET /api/auth/developer/demo-accounts', 'POST /api/auth/demo-login',
  'POST /api/auth/register', 'POST /api/auth/register/confirm', 'POST /api/auth/claim/verify', 'POST /api/auth/oauth/google', 'POST /api/auth/refresh',
  'POST /api/auth/logout', 'POST /api/auth/email-change/confirm', 'POST /api/wallet/recover', 'GET /api/users', 'GET /api/institutions',
  'GET /api/ipfs/assets', 'POST /api/verify', 'GET /api/network'
]);
// Stage 18: Developer Mode management routes answer 404 (they look absent)
// unless the isolated local demo + a developer-key token.
const HIDDEN_404 = new Set(['GET /api/auth/developer/accounts', 'POST /api/auth/developer/accounts', 'PATCH /api/auth/developer/accounts/:id', 'POST /api/auth/developer/accounts/:id/password']);
// Routes that would end the probing sessions or hold a stream open.
const SKIP_WITH_SESSION = /\/auth\/(logout|password|email-change|account|link)|^\/api\/events$|\/auth\/refresh/;

let srv;
let w;
before(async () => {
  srv = await startServer({ IPFS_PROVIDER: 'mock' }, { operator: true });
  const { call } = srv;
  const login = async (email, password = PW) => (await call('/auth/login', { method: 'POST', body: { email, password } })).data;
  w = { call, op: await login(OPERATOR.email, OPERATOR.password) };
  const ipta = (await call('/institutions?category=IPTA')).data.institutions;
  w.UTM = ipta.find((i) => i.acronym === 'UTM');
  w.UM = ipta.find((i) => i.acronym === 'UM');
  for (const [k, inst] of [['regUTM', w.UTM], ['regUM', w.UM]]) {
    const email = `registrar@${inst.acronym.toLowerCase()}.edu.my`;
    const r = await call('/auth/register', { method: 'POST', body: { role: 'admin', name: `Synthetic Registrar ${inst.acronym}`, email, password: PW, institutionId: inst.id, verificationProof: STAFF } });
    await call(`/admin/access-requests/${r.data.user.id}/decision`, { method: 'POST', token: w.op.token, body: { decision: 'approve' } });
    w[k] = await login(email);
  }
  for (const [k, email] of [['recA', 'reca@hire.example'], ['recB', 'recb@hire.example']]) {
    const r = await call('/auth/register', { method: 'POST', body: { role: 'recruiter', name: `Synthetic ${k}`, email, password: PW, companyName: 'Synthetic Hiring' } });
    await call(`/admin/access-requests/${r.data.user.id}/decision`, { method: 'POST', token: w.op.token, body: { decision: 'approve' } });
    w[k] = await login(email);
  }
  w.stuA = (await call('/auth/register', { method: 'POST', body: { role: 'student', name: 'Alice Synthetic', email: 'alice@student.utm.my', password: PW, institutionId: w.UTM.id, studentId: 'SYN-A' } })).data;
  w.stuB = (await call('/auth/register', { method: 'POST', body: { role: 'student', name: 'Bob Synthetic', email: 'bob@student.um.edu.my', password: PW, institutionId: w.UM.id, studentId: 'SYN-B' } })).data;
  w.credA = (await call('/credentials/issue', { method: 'POST', token: w.regUTM.token, body: { studentUserId: w.stuA.user.id, achievementTitle: 'Synthetic Award A', competencyDomain: 'Leadership', issuanceDate: '2026-02-01' } })).data.credential;
  w.linkA = (await call('/share-links', { method: 'POST', token: w.stuA.token, body: { kind: 'credential', credentialId: w.credA.id } })).data;
});
after(() => srv?.stop());

const fill = (p, ids = {}) => p.replace(/:([a-zA-Z]+)/g, (_m, name) => ids[name] ?? 'probe-x');
async function raw(method, p, { token, body } = {}) {
  const res = await fetch(srv.base.replace(/\/api$/, '') + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: ['GET', 'DELETE'].includes(method) ? undefined : JSON.stringify(body ?? {}) });
  const text = method === 'GET' && p === '/api/events' ? (res.body?.cancel(), '') : await res.text();
  return { status: res.status, text, headers: res.headers };
}

describe('Stage 12 — route inventory', () => {
  test('every route that is not explicitly public refuses an anonymous caller with 401; nothing answers 5xx', async () => {
    assert.ok(ROUTES.length >= 80, `found ${ROUTES.length} routes`);
    const problems = [];
    for (const r of ROUTES) {
      const key = `${r.method} ${r.path}`;
      const res = await raw(r.method, fill(r.path));
      if (res.status >= 500) problems.push(`${key} → ${res.status}`);
      if (HIDDEN_404.has(key)) {
        if (res.status !== 404) problems.push(`${key} → ${res.status} (expected 404)`);
      } else if (!PUBLIC.has(key) && res.status !== 401) problems.push(`${key} → ${res.status} (expected 401)`);
    }
    assert.deepEqual(problems, []);
  });

  test('anonymous GET /api/users reveals nothing', async () => {
    const r = JSON.parse((await raw('GET', '/api/users')).text);
    assert.deepEqual([r.students.length, r.allUsers.length, r.credentials.length, r.me], [0, 0, 0, null]);
  });

  test('with each role: operator routes are 403 for everyone else, registrar routes are 403 for students and recruiters, and nothing answers 5xx — with REAL ids', async () => {
    const ids = { id: w.credA.id, userId: w.stuA.user.id, recruiterId: w.recA.user.id, studentUserId: w.stuA.user.id, code: w.linkA.code, provider: 'google' };
    const problems = [];
    for (const r of ROUTES) {
      if (SKIP_WITH_SESSION.test(r.path)) continue;
      for (const [role, token] of [['student', w.stuB.token], ['recruiter', w.recB.token], ['registrar', w.regUM.token]]) {
        const res = await raw(r.method, fill(r.path, ids), { token });
        const key = `${r.method} ${r.path} as ${role}`;
        if (res.status >= 500 && res.status !== 503) problems.push(`${key} → ${res.status}`);
        if (/requireOperator/.test(r.mw) && res.status !== 403) problems.push(`${key} → ${res.status} (operator only)`);
        if (/requireRegistrar/.test(r.mw) && role !== 'registrar' && res.status !== 403) problems.push(`${key} → ${res.status} (registrar only)`);
      }
    }
    assert.deepEqual(problems, []);
    // The other institution's registrar, the other student and the other recruiter changed nothing of A's.
    const v = await w.call('/verify', { method: 'POST', token: w.recA.token, body: { credentialId: w.credA.id } });
    assert.equal(v.data.verification.overallValid, true, 'credential A is still issued and valid after the probe');
  });
});

describe('Stage 12 — object-level access (IDOR) with real ids', () => {
  test('a user cannot change or read another user\'s objects', async () => {
    const { call } = w;
    const checks = [
      ['PUT', `/auth/profile/${w.stuA.user.id}`, w.stuB.token, { headline: 'hijacked' }],
      ['DELETE', `/auth/account/${w.stuA.user.id}`, w.stuB.token],
      ['PATCH', `/users/${w.stuA.user.id}/talent-visibility`, w.stuB.token, { visible: false }],
      ['GET', `/recruiter/${w.recA.user.id}/shortlist`, w.recB.token],
      ['POST', `/recruiter/${w.recA.user.id}/shortlist`, w.recB.token, { studentUserId: w.stuB.user.id }],
      ['PATCH', `/credentials/${w.credA.id}/privacy`, w.stuB.token, { isPublic: false }],
      ['PATCH', `/credentials/${w.credA.id}/state`, w.regUM.token, { state: 'Revoked' }],
      ['POST', `/credentials/${w.credA.id}/revoke`, w.regUM.token, { reason: 'cross-institution attempt' }],
      ['DELETE', `/credentials/${w.credA.id}`, w.regUM.token],
      ['GET', `/credentials/${w.credA.id}/original`, w.stuB.token],
      ['PATCH', `/credentials/${w.credA.id}/original/sharing`, w.stuB.token, { recruiters: true }],
      ['DELETE', `/share-links/${w.linkA.code}`, w.stuB.token],
      ['POST', `/credentials/${w.credA.id}/try-transfer`, w.stuB.token, {}]
    ];
    const problems = [];
    for (const [method, p, token, body] of checks) {
      const r = await call(p, { method, token, body });
      if (![401, 403, 404].includes(r.status)) problems.push(`${method} ${p} → ${r.status}`);
    }
    assert.deepEqual(problems, []);
    const v = await call('/verify', { method: 'POST', body: { candidateLookup: w.linkA.path } });
    assert.equal(v.data.verification.overallValid, true, 'A\'s credential and share link are untouched');
  });

  test('profile and session answers never contain password hashes, session records or wallet secrets', async () => {
    const me = await w.call('/auth/me', { token: w.stuA.token });
    const users = await w.call('/users', { token: w.regUTM.token });
    for (const body of [JSON.stringify(me.data), JSON.stringify(users.data)]) {
      assert.ok(!/passwordHash|privateKeyHex|seedPhrase|"sessions"|refreshToken/.test(body));
    }
  });
});

describe('Stage 12 — audited denials, tokens, headers, errors', () => {
  test('a signed-in user refused by a role check is audited (security.access_denied), once per route within 10 minutes', async () => {
    const before = (await w.call('/operator/audit?action=security.access_denied', { token: w.op.token })).data.entries.length;
    for (let i = 0; i < 3; i++) await w.call('/operator/keys', { token: w.stuA.token });
    const entries = (await w.call('/operator/audit?action=security.access_denied', { token: w.op.token })).data.entries;
    const mine = entries.filter((e) => e.actor.id === w.stuA.user.id && e.target.id === 'GET /api/operator/keys');
    assert.equal(mine.length, 1, 'throttled to one entry');
    assert.ok(entries.length > before - 1);
    assert.equal((await w.call('/operator/audit/verify', { token: w.op.token })).data.ok, true, 'hash chain intact');
  });

  test('forged, unsigned and wrong-secret tokens are refused', async () => {
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const payload = { id: w.stuA.user.id, role: 'operator', exp: Math.floor(Date.now() / 1000) + 600 };
    const none = `${b64({ alg: 'none', typ: 'JWT' })}.${b64(payload)}.`;
    const wrong = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}.${crypto.createHmac('sha256', 'not-the-secret').update(`${b64({ alg: 'HS256', typ: 'JWT' })}.${b64(payload)}`).digest('base64url')}`;
    const elevated = (() => {
      const [h, p, s] = w.stuA.token.split('.');
      const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
      return `${h}.${b64({ ...claims, role: 'operator' })}.${s}`;
    })();
    for (const t of [none, wrong, elevated, 'garbage']) assert.equal((await w.call('/operator/keys', { token: t })).status, 401);
    assert.ok(JWT_SECRET);
  });

  test('security headers are set and the framework is not advertised', async () => {
    const r = await raw('GET', '/api/status');
    assert.match(r.headers.get('content-security-policy') || '', /default-src/);
    assert.match(r.headers.get('content-security-policy') || '', /frame-ancestors 'none'|frame-ancestors 'self'/);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(r.headers.get('referrer-policy'));
    assert.equal(r.headers.get('x-powered-by'), null);
  });

  test('malformed and oversized bodies get a clean 4xx without a stack trace', async () => {
    const bad = await fetch(`${srv.base}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"email": ' });
    const text = await bad.text();
    assert.equal(bad.status, 400);
    assert.ok(!/at .*\.js:\d+|node_modules|SyntaxError: /.test(text));
    const big = await fetch(`${srv.base}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'x'.repeat(200000) }) });
    assert.equal(big.status, 413);
  });
});

describe('Stage 12 — fixes made in this stage', () => {
  test('the registrar benchmark works again (Stage 9B regression) and labels modelled figures as modelled', async () => {
    const r = await w.call('/benchmark/run', { method: 'POST', token: w.regUTM.token, body: { maxCredentials: 1000 } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.benchmark.nfrCompliance.nfr4_writeThroughput.modelled, true);
    assert.match(r.data.benchmark.nfrCompliance.nfr4_writeThroughput.measured, /modelled estimate, not measured/);
    assert.deepEqual(r.data.benchmark.measured, ['hostProbeLatencyMs', 'singleEcdsaVerifyMs']);
  });

  test('the simulated transfer demo no longer crashes on Credential v2 records and says it is simulated', async () => {
    const r = await w.call(`/credentials/${w.credA.id}/try-transfer`, { method: 'POST', token: w.stuA.token, body: {} });
    assert.equal(r.status, 400);
    assert.equal(r.data.simulated, true);
    assert.equal(r.data.reverted, true);
  });

  test('UI labels no longer present the simulated ledger as live hardware or the old contract as deployed', () => {
    const admin = fs.readFileSync(path.join(ROOT, 'src', 'portals', 'AdminPortal.jsx'), 'utf8');
    assert.ok(!/Live IBFT &amp; ESP32-S3 Serial Log/.test(admin));
    assert.match(admin, /Simulated Ledger Log/);
    assert.match(admin, /TrustTraceCredentialRegistry\.sol/);
    assert.match(admin, /modelled estimates, not measurements/);
    const modal = fs.readFileSync(path.join(ROOT, 'src', 'components', 'TransferRevertModal.jsx'), 'utf8');
    assert.match(modal, /\(simulated\)/);
    assert.ok(!/TrustTraceSBT\.sol/.test(modal));
  });
});
