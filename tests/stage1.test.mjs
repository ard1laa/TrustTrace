// Stage 1: Authentication and Security Hardening.
//   Apple Sign-In removed · Resend email (mocked) · recruiter approval by the
//   Platform Operator only · Helmet/CSP · route body limits · SSE limits ·
//   email-change hardening · 30-minute access tokens / no public JWT fallback ·
//   no legacy-link grace window.
// Run: npm test   (each server uses its own throwaway data folder; no real
// email is ever sent: Resend is replaced by a local mock HTTP server)
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { startServer, startServerExpectingExit, decodeJwt, OPERATOR, ROOT, TEST_KEYRING_KEY } from './helpers.mjs';
import { productionConfigProblems } from '../server/services/config.js';
import { emailConfigProblems, emailTransport, resendSettings } from '../server/services/mailer.js';
import { CSP_DIRECTIVES } from '../server/services/security.js';

const PASSWORD = 'password123';
const readDb = (srv) => JSON.parse(fs.readFileSync(path.join(srv.dataDir, 'trusttrace_db.json'), 'utf8'));
const login = async (call, email, password = PASSWORD) => (await call('/auth/login', { method: 'POST', body: { email, password } })).data;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function setUpInstitution(call) {
  const op = await login(call, OPERATOR.email, OPERATOR.password);
  const utm = (await call('/institutions?category=IPTA')).data.institutions.find((i) => i.acronym === 'UTM');
  const reg = await call('/auth/register', {
    method: 'POST',
    body: { role: 'admin', name: 'UTM Registrar', email: 'registrar@utm.edu.my', password: PASSWORD, institutionId: utm.id }
  });
  await call(`/admin/access-requests/${reg.data.user.id}/decision`, { method: 'POST', token: op.token, body: { decision: 'approve' } });
  return { op, utm, registrar: await login(call, 'registrar@utm.edu.my') };
}

const registerStudent = (call, name, email, utm) =>
  call('/auth/register', { method: 'POST', body: { role: 'student', name, email, password: PASSWORD, fieldOfStudy: 'computer-science', institutionId: utm.id } });

// A stand-in for the Resend HTTP API. `mode` decides the answer.
async function startMockResend() {
  const received = [];
  const mock = { received, mode: 'ok' };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null });
      if (mock.mode === 'ok') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ id: `mock-${received.length}` }));
      }
      res.writeHead(mock.mode === 'reject' ? 422 : 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ name: 'validation_error', message: 'mock refusal' }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  mock.url = `http://127.0.0.1:${server.address().port}`;
  mock.close = () => server.close();
  return mock;
}

// ---------------------------------------------------------------------------
describe('1. Apple Sign-In is removed; Google stays', () => {
  test('Apple settings are ignored, the provider list is Google-only, and the Apple routes are gone', async () => {
    const srv = await startServer({ APPLE_SERVICE_ID: 'com.example.web', APPLE_BUNDLE_ID: 'com.example.app', APPLE_REDIRECT_URI: 'https://x/cb' });
    try {
      const p = await srv.call('/auth/providers');
      assert.equal(p.data.google.enabled, true);
      assert.ok(!('apple' in p.data), 'no Apple entry even when APPLE_* is set');
      for (const route of ['/auth/oauth/apple', '/auth/oauth/apple/callback']) {
        assert.equal((await srv.call(route, { method: 'POST', body: { idToken: 'x' } })).status, 404, route);
      }
      // The old callback accepted form posts; URL-encoded bodies are not parsed any more.
      const form = await fetch(`${srv.base}/auth/oauth/apple/callback`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'id_token=abc' });
      assert.equal(form.status, 404);
      assert.equal(form.headers.get('location'), null, 'no redirect carrying a token');
    } finally {
      srv.stop();
    }
  });
});

// ---------------------------------------------------------------------------
describe('2. Resend email delivery (mocked)', () => {
  let srv;
  let call;
  let mock;
  let registrar;
  const API_KEY = `re_test_${crypto.randomBytes(12).toString('hex')}`;
  const issueTo = async (email) => {
    const r = await call('/credentials/issue', {
      method: 'POST',
      token: registrar.token,
      body: { studentLookup: email, studentNameOverride: 'Pending Student', achievementTitle: 'Club President', competencyDomain: 'Leadership' }
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
  };
  const placeholder = (email) => readDb(srv).users.find((u) => u.email === email);
  const claimRegister = (email) =>
    call('/auth/register', { method: 'POST', body: { role: 'student', name: 'Someone', email, password: 'any-pass-123', fieldOfStudy: 'computer-science', university: 'UTM' } });

  before(async () => {
    mock = await startMockResend();
    srv = await startServer(
      {
        EMAIL_TRANSPORT: 'resend',
        RESEND_API_KEY: API_KEY,
        EMAIL_FROM: 'TrustTrace <no-reply@example.test>',
        RESEND_API_URL: mock.url,
        PUBLIC_APP_URL: 'http://localhost:5173'
      },
      // Sign-up confirmation links arrive at the mock provider.
      { operator: true, mailbox: (to) => mock.received.filter((m) => m.body?.to?.[0] === to).map((m) => m.body.text) }
    );
    call = srv.call;
    ({ registrar } = await setUpInstitution(call));
  });
  after(() => {
    srv?.stop();
    mock?.close();
  });

  test('a claim email goes to Resend with the key only in the Authorization header; the emailed link works', async () => {
    await issueTo('resend.ok@student.utm.my');
    const before = mock.received.length;
    const r = await claimRegister('resend.ok@student.utm.my');
    assert.equal(r.status, 202, JSON.stringify(r.data));
    assert.equal(mock.received.length, before + 1);
    const sent = mock.received.at(-1);
    assert.equal(sent.method, 'POST');
    assert.equal(sent.url, '/emails');
    assert.equal(sent.headers.authorization, `Bearer ${API_KEY}`);
    assert.equal(sent.body.from, 'TrustTrace <no-reply@example.test>');
    assert.deepEqual(sent.body.to, ['resend.ok@student.utm.my']);
    assert.match(sent.body.subject, /Confirm your TrustTrace account/);
    assert.ok(!JSON.stringify(sent.body).includes(API_KEY), 'the key is not in the message');
    const link = sent.body.text.match(/(http:\/\/localhost:5173\/#claimEmail=\S+)/)[1];
    const token = decodeURIComponent(link.match(/claimToken=([^\s&]+)/)[1]);
    assert.ok(!fs.existsSync(path.join(srv.dataDir, 'outbox')), 'the development outbox is not used');
    const claimed = await call('/auth/claim/verify', { method: 'POST', body: { email: 'resend.ok@student.utm.my', token, password: 'owner-pass-123', name: 'Real Owner' } });
    assert.equal(claimed.status, 200, JSON.stringify(claimed.data));
    assert.equal(placeholder('resend.ok@student.utm.my').pendingClaim, undefined);
  });

  test('a failed send fails closed (503) and leaks neither the key nor the address', async () => {
    for (const mode of ['fail', 'reject']) {
      mock.mode = mode;
      const email = `resend.${mode}@student.utm.my`;
      await issueTo(email);
      const r = await claimRegister(email);
      assert.equal(r.status, 503, mode);
      assert.equal(r.data.code, 'EMAIL_VERIFICATION_UNAVAILABLE');
      assert.equal(r.data.token, undefined);
      assert.equal(placeholder(email).pendingClaim, true, 'the placeholder stays unclaimed');
      assert.equal(placeholder(email).claimVerification, undefined, 'no pending claim token is left behind');
      assert.ok(!JSON.stringify(r.data).includes(API_KEY));
      assert.ok(!JSON.stringify(r.data).includes('mock refusal'), 'provider responses are not passed through');
    }
    mock.mode = 'ok';
    const log = srv.log();
    assert.ok(!log.includes(API_KEY), 'the API key is never logged');
    assert.ok(!log.includes('resend.fail@student.utm.my') && !log.includes('resend.reject@student.utm.my'), 'recipients are not logged');
    assert.match(log, /\[mail\] The email provider refused the message \(HTTP 500\)/);
  });

  test('no API response exposes the Resend settings', async () => {
    for (const p of ['/status', '/auth/providers', '/institutions']) {
      const body = JSON.stringify((await call(p)).data);
      assert.ok(!body.includes(API_KEY), p);
      assert.ok(!/RESEND|no-reply@example\.test/i.test(body), p);
    }
  });

  test('unreachable provider: also fails closed (sign-up creates nothing)', async () => {
    const down = await startServer(
      { EMAIL_TRANSPORT: 'resend', RESEND_API_KEY: API_KEY, EMAIL_FROM: 'no-reply@example.test', RESEND_API_URL: 'http://127.0.0.1:9' },
      { operator: true }
    );
    try {
      const r = await down.call('/auth/register', { method: 'POST', body: { role: 'student', name: 'S', email: 'down@student.utm.my', password: 'any-pass-123', fieldOfStudy: 'computer-science', university: 'UTM' } });
      assert.equal(r.status, 503);
      assert.equal(r.data.token, undefined);
      const db = readDb(down);
      assert.ok(!db.users.some((u) => u.email === 'down@student.utm.my'), 'no account');
      assert.deepEqual(db.pendingRegistrations, [], 'no pending sign-up left behind');
      assert.ok(!down.log().includes(API_KEY));
    } finally {
      down.stop();
    }
  });

  test('configuration rules: production needs a complete Resend setup and never uses the outbox', () => {
    const prod = { NODE_ENV: 'production' };
    const good = { ...prod, EMAIL_TRANSPORT: 'resend', RESEND_API_KEY: 're_x', EMAIL_FROM: 'TrustTrace <no-reply@example.test>', PUBLIC_APP_URL: 'https://app.example.test' };
    assert.deepEqual(emailConfigProblems(good), []);
    assert.equal(emailTransport(good), 'resend');
    assert.match(emailConfigProblems({ ...good, RESEND_API_KEY: '' }).join(' '), /RESEND_API_KEY/);
    assert.match(emailConfigProblems({ ...good, EMAIL_FROM: 'not-an-address' }).join(' '), /EMAIL_FROM/);
    assert.match(emailConfigProblems({ ...good, PUBLIC_APP_URL: '' }).join(' '), /PUBLIC_APP_URL/);
    assert.match(emailConfigProblems({ ...good, PUBLIC_APP_URL: 'http://app.example.test' }).join(' '), /PUBLIC_APP_URL/);
    assert.equal(emailTransport({ ...good, RESEND_API_KEY: '' }), null, 'incomplete → no delivery (fail closed)');
    assert.match(emailConfigProblems({ ...prod, EMAIL_TRANSPORT: 'outbox' }).join(' '), /not allowed in production/);
    assert.equal(emailTransport({ ...prod, EMAIL_TRANSPORT: 'outbox' }), null, 'the outbox is never used in production');
    assert.match(emailConfigProblems({ EMAIL_TRANSPORT: 'smtp' }).join(' '), /not supported/);
    assert.equal(resendSettings({ ...good, RESEND_API_URL: 'http://attacker.example' }).apiUrl, 'https://api.resend.com', 'production always talks to Resend itself');
    const base = { JWT_SECRET: 'a'.repeat(48), KEYRING_ENCRYPTION_KEY: TEST_KEYRING_KEY, MONGODB_URI: 'mongodb://x', NODE_ENV: 'production' };
    assert.deepEqual(productionConfigProblems({ ...base, ...good }), []);
    assert.deepEqual(productionConfigProblems(base), [], 'email may be left unset (claims are then refused)');
    assert.ok(productionConfigProblems({ ...base, EMAIL_TRANSPORT: 'resend' }).length >= 2);
  });

  test('production refuses to start with an incomplete Resend setup, without printing the key', async () => {
    const r = await startServerExpectingExit({
      NODE_ENV: 'production',
      JWT_SECRET: 'a'.repeat(48),
      REGISTRAR_PRIVATE_SEED: 'b'.repeat(48),
      MONGODB_URI: 'mongodb://127.0.0.1:1/x',
      EMAIL_TRANSPORT: 'resend',
      RESEND_API_KEY: API_KEY,
      EMAIL_FROM: '',
      PUBLIC_APP_URL: ''
    });
    assert.notEqual(r.code, 0);
    assert.match(r.log, /EMAIL_FROM/);
    assert.match(r.log, /PUBLIC_APP_URL/);
    assert.ok(!r.log.includes(API_KEY));
  });
});

// ---------------------------------------------------------------------------
describe('3. only the Platform Operator approves or rejects recruiters', () => {
  let srv;
  let call;
  let op;
  let registrar;
  let pending;

  before(async () => {
    srv = await startServer({}, { operator: true });
    call = srv.call;
    ({ op, registrar } = await setUpInstitution(call));
    const r = await call('/auth/register', {
      method: 'POST',
      body: { role: 'recruiter', name: 'Rita Recruiter', email: 'rita@acme-hiring.com', password: PASSWORD, companyName: 'Acme Hiring' }
    });
    assert.equal(r.data.user.accountStatus, 'pending_verification');
    assert.match(r.data.message, /Platform Operator/);
    pending = r.data.user;
    await call('/auth/verification-proof', {
      method: 'POST',
      token: r.data.token,
      body: { verificationProof: { dataUrl: `data:image/png;base64,${Buffer.from('fake-png').toString('base64')}`, fileName: 'id.png', mimeType: 'image/png' } }
    });
  });
  after(() => srv?.stop());

  test('a registrar gets 403 OPERATOR_ONLY for approve, reject and the proof document', async () => {
    for (const decision of ['approve', 'reject']) {
      const r = await call(`/admin/access-requests/${pending.id}/decision`, { method: 'POST', token: registrar.token, body: { decision } });
      assert.equal(r.status, 403, decision);
      assert.equal(r.data.code, 'OPERATOR_ONLY');
    }
    const proof = await call(`/admin/access-requests/${pending.id}/proof`, { token: registrar.token });
    assert.equal(proof.status, 403);
    assert.equal(proof.data.proof, undefined);
    const list = (await call('/admin/access-requests', { token: registrar.token })).data.requests;
    assert.ok(!list.some((u) => u.id === pending.id), 'recruiter requests are not listed for registrars');
    const dashboard = (await call('/users', { token: registrar.token })).data;
    assert.ok(!(dashboard.accessRequests || []).some((u) => u.id === pending.id));
    assert.equal(readDb(srv).users.find((u) => u.id === pending.id).accountStatus, 'pending_verification', 'nothing changed');
  });

  test('other roles are refused too', async () => {
    const student = (await registerStudent(call, 'Sam Student', 'sam@student.utm.my', (await call('/institutions?category=IPTA')).data.institutions.find((i) => i.acronym === 'UTM'))).data;
    assert.equal((await call(`/admin/access-requests/${pending.id}/decision`, { method: 'POST', token: student.token, body: { decision: 'approve' } })).status, 403);
    assert.equal((await call(`/admin/access-requests/${pending.id}/decision`, { method: 'POST', body: { decision: 'approve' } })).status, 401);
    const self = await login(call, 'rita@acme-hiring.com');
    assert.equal((await call(`/admin/access-requests/${pending.id}/decision`, { method: 'POST', token: self.token, body: { decision: 'approve' } })).status, 403);
  });

  test('the Platform Operator sees the request, reads the proof, and decides', async () => {
    const list = (await call('/admin/access-requests', { token: op.token })).data.requests;
    assert.ok(list.some((u) => u.id === pending.id));
    assert.equal((await call(`/admin/access-requests/${pending.id}/proof`, { token: op.token })).status, 200);
    const reject = await call(`/admin/access-requests/${pending.id}/decision`, { method: 'POST', token: op.token, body: { decision: 'reject', note: 'unclear' } });
    assert.equal(reject.status, 200);
    assert.equal(readDb(srv).users.find((u) => u.id === pending.id).accountStatus, 'rejected');
    const approve = await call(`/admin/access-requests/${pending.id}/decision`, { method: 'POST', token: op.token, body: { decision: 'approve' } });
    assert.equal(approve.status, 200);
    const rita = await login(call, 'rita@acme-hiring.com');
    assert.equal(rita.user.accountStatus, 'verified');
    assert.equal((await call('/recruiter/search', { token: rita.token })).status, 200, 'the approved recruiter can now search');
  });

  test('registrars still review registrars of their own institution', async () => {
    const utm = (await call('/institutions?category=IPTA')).data.institutions.find((i) => i.acronym === 'UTM');
    const second = await call('/auth/register', { method: 'POST', body: { role: 'admin', name: 'Second Registrar', email: 'second@utm.edu.my', password: PASSWORD, institutionId: utm.id } });
    const d = await call(`/admin/access-requests/${second.data.user.id}/decision`, { method: 'POST', token: registrar.token, body: { decision: 'approve' } });
    assert.equal(d.status, 200, JSON.stringify(d.data));
  });
});

// ---------------------------------------------------------------------------
describe('4. Helmet security headers and the Content Security Policy', () => {
  let srv;
  let csp;
  const directive = (name) => (csp.split(';').map((d) => d.trim()).find((d) => d.startsWith(`${name} `)) || '').split(/\s+/).slice(1);

  before(async () => {
    srv = await startServer();
    const res = await fetch(`${srv.base}/status`);
    csp = res.headers.get('content-security-policy') || '';
  });
  after(() => srv?.stop());

  test('headers are set on API responses and pages', async () => {
    for (const url of [`${srv.base}/status`, srv.base.replace(/\/api$/, '/')]) {
      const res = await fetch(url);
      const h = res.headers;
      assert.ok(h.get('content-security-policy'), url);
      assert.equal(h.get('x-content-type-options'), 'nosniff');
      assert.equal(h.get('x-frame-options'), 'DENY');
      assert.equal(h.get('referrer-policy'), 'strict-origin-when-cross-origin');
      assert.equal(h.get('cross-origin-opener-policy'), 'same-origin-allow-popups', 'Google Sign-In popups keep working');
      assert.equal(h.get('x-powered-by'), null);
      assert.match(h.get('permissions-policy') || '', /camera=\(self\)/);
      assert.equal(h.get('strict-transport-security'), null, 'no HSTS on plain-HTTP development servers');
    }
  });

  test('the policy is strict: no wildcards, no inline or eval scripts, no framing', () => {
    assert.deepEqual(directive('default-src'), ["'self'"]);
    assert.deepEqual(directive('object-src'), ["'none'"]);
    assert.deepEqual(directive('frame-ancestors'), ["'none'"]);
    assert.deepEqual(directive('base-uri'), ["'self'"]);
    assert.deepEqual(directive('script-src-attr'), ["'none'"]);
    const scripts = directive('script-src');
    for (const bad of ["'unsafe-inline'", "'unsafe-eval'", '*', 'https:', 'http:', 'data:', 'blob:']) assert.ok(!scripts.includes(bad), `script-src must not allow ${bad}`);
    for (const d of csp.split(';')) assert.ok(!/(^|\s)\*(\s|$)/.test(d), `no bare wildcard in "${d.trim()}"`);
  });

  test('Google Sign-In and the resources the frontend actually loads are allowed', () => {
    assert.ok(directive('script-src').includes('https://accounts.google.com/gsi/client'));
    assert.ok(directive('frame-src').includes('https://accounts.google.com/gsi/'));
    assert.ok(directive('connect-src').includes('https://accounts.google.com/gsi/'));
    assert.ok(directive('style-src').includes('https://accounts.google.com/gsi/style'));
    // Every external URL in index.html and the React source must be covered.
    const sources = [fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')];
    const walk = (dir) => {
      for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, f.name);
        if (f.isDirectory()) walk(p);
        else if (/\.(jsx?|tsx?|css)$/.test(f.name)) sources.push(fs.readFileSync(p, 'utf8'));
      }
    };
    walk(path.join(ROOT, 'src'));
    const all = sources.join('\n');
    assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(sources[0]), 'index.html has no inline script');
    const allowed = Object.values(CSP_DIRECTIVES).flat().filter((s) => s.startsWith('https://'));
    const urls = [...all.matchAll(/https:\/\/[a-z0-9.-]+\.[a-z]{2,}(\/[^\s'"`)<>]*)?/gi)].map((m) => m[0]);
    const ignore = [/^https:\/\/www\.w3\.org\//, /^https:\/\/fonts\.gstatic\.com\/?$/]; // a JSON-LD context id; a preconnect hint
    for (const url of new Set(urls)) {
      if (ignore.some((r) => r.test(url))) continue;
      assert.ok(allowed.some((a) => url.startsWith(a.replace('*.', ''))), `CSP must allow ${url}`);
    }
    assert.ok(directive('font-src').includes('https://fonts.gstatic.com'));
    // The service worker fetches its runtime-cached origins itself (connect-src).
    const vite = fs.readFileSync(path.join(ROOT, 'vite.config.js'), 'utf8');
    const swOrigins = [...vite.matchAll(/url\.origin === '(https:\/\/[^']+)'/g)].map((m) => m[1]);
    assert.ok(swOrigins.length >= 2, 'found the runtime-caching rules');
    for (const origin of swOrigins) assert.ok(directive('connect-src').includes(origin), `connect-src must allow ${origin} for the service worker`);
    assert.ok(directive('img-src').includes('data:') && directive('img-src').includes('blob:'), 'QR codes and certificate previews');
  });
});

// ---------------------------------------------------------------------------
describe('5. request body limits', () => {
  let srv;
  let student;
  const post = (p, body, { token, type = 'application/json' } = {}) =>
    fetch(`${srv.base}${p}`, { method: 'POST', headers: { 'Content-Type': type, ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body });
  const json = async (res) => res.json().catch(() => ({}));
  const big = (bytes) => JSON.stringify({ email: 'a@b.c', password: 'x', pad: 'x'.repeat(bytes) });

  before(async () => {
    srv = await startServer({}, { operator: true });
    const { utm } = await setUpInstitution(srv.call);
    student = (await registerStudent(srv.call, 'Body Test', 'body@student.utm.my', utm)).data;
  });
  after(() => srv?.stop());

  test('ordinary routes refuse bodies over 100 KB with a safe 413', async () => {
    const res = await post('/auth/login', big(150 * 1024));
    assert.equal(res.status, 413);
    const data = await json(res);
    assert.equal(data.code, 'PAYLOAD_TOO_LARGE');
    assert.ok(!/node_modules|at \w+ \(|stack/i.test(JSON.stringify(data)), 'no stack or internals');
    assert.equal((await post('/auth/login', big(50 * 1024))).status, 401, 'a normal-sized body is processed');
    assert.equal((await post('/share-links', big(150 * 1024), { token: student.token })).status, 413);
  });

  test('each larger route has its own ceiling', async () => {
    assert.equal((await post('/verify', big(200 * 1024))).status !== 413, true, 'a presented credential up to 256 KB');
    assert.equal((await post('/verify', big(300 * 1024))).status, 413);
    assert.notEqual((await post('/auth/register', big(3 * 1024 * 1024))).status, 413, 'ID documents (4 MB) at sign-up');
    assert.equal((await post('/auth/register', big(7 * 1024 * 1024))).status, 413);
    assert.equal((await post('/credentials/issue', big(1.5 * 1024 * 1024), { token: student.token })).status, 413);
  });

  test('only certificate uploads accept large bodies (up to 22 MB)', async () => {
    const ok = await post('/certificates/verify-upload', JSON.stringify({ fileBase64: '', pad: 'x'.repeat(12 * 1024 * 1024) }), { token: student.token });
    assert.notEqual(ok.status, 413, 'a 12 MB upload body reaches the route');
    assert.equal((await post('/certificates/verify-upload', big(23 * 1024 * 1024), { token: student.token })).status, 413);
    assert.equal((await post('/auth/profile/x', big(1.5 * 1024 * 1024))).status, 413);
  });

  test('malformed JSON is a 400; form-encoded bodies are not parsed', async () => {
    const bad = await post('/auth/login', '{"email": ');
    assert.equal(bad.status, 400);
    assert.equal((await json(bad)).code, 'INVALID_JSON');
    const form = await post('/auth/login', 'email=a%40b.c&password=x', { type: 'application/x-www-form-urlencoded' });
    assert.equal(form.status, 401);
    assert.ok(!/\[api\] PayloadTooLargeError|\[api\] SyntaxError/.test(srv.log()), 'client errors are not logged as server failures');
  });
});

// ---------------------------------------------------------------------------
describe('6. live updates (SSE): connection caps, cleanup and reconnect limits', () => {
  // X-Forwarded-For is trusted from loopback in tests, so it stands in for
  // different client addresses.
  const open = (base, ip) =>
    new Promise((resolve, reject) => {
      const req = http.get(`${base}/events`, { agent: false, headers: { 'X-Forwarded-For': ip } }, (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('error', () => {});
        const conn = { status: res.statusCode, code: () => (body ? JSON.parse(body).code : undefined), close: () => req.destroy() };
        if (res.statusCode === 200) resolve(conn);
        else res.on('end', () => resolve(conn));
      });
      req.on('error', (err) => (err.code === 'ECONNRESET' ? null : reject(err)));
    });

  test('per-address and total caps; closed connections free their slot', async () => {
    const srv = await startServer({ SSE_MAX_PER_IP: '2', SSE_MAX_CONNECTIONS: '3' });
    const conns = [];
    try {
      conns.push(await open(srv.base, '10.0.0.1'), await open(srv.base, '10.0.0.1'));
      assert.deepEqual(conns.map((c) => c.status), [200, 200]);
      const third = await open(srv.base, '10.0.0.1');
      assert.equal(third.status, 429);
      assert.equal(third.code(), 'SSE_LIMIT');
      conns.push(await open(srv.base, '10.0.0.2'));
      assert.equal(conns[2].status, 200);
      const overCapacity = await open(srv.base, '10.0.0.3');
      assert.equal(overCapacity.status, 503);
      assert.equal(overCapacity.code(), 'SSE_CAPACITY');
      // Closing connections releases both the address and the total slot.
      conns[0].close();
      conns[2].close();
      await sleep(200);
      const again = await open(srv.base, '10.0.0.1');
      assert.equal(again.status, 200, 'per-address slot released');
      const other = await open(srv.base, '10.0.0.3');
      assert.equal(other.status, 200, 'total slot released');
      conns.push(again, other);
    } finally {
      conns.forEach((c) => c.close());
      srv.stop();
    }
  });

  test('reconnect storms from one address are rate limited', async () => {
    const srv = await startServer({ RATE_LIMIT_MULTIPLIER: '1' });
    try {
      for (let i = 0; i < 30; i++) {
        const c = await open(srv.base, '10.0.0.9');
        assert.equal(c.status, 200, `attempt ${i + 1}`);
        c.close();
        await sleep(30); // let the server release the slot (per-address cap is 20)
      }
      await sleep(100);
      const blocked = await open(srv.base, '10.0.0.9');
      assert.equal(blocked.status, 429);
      assert.equal(blocked.code(), 'RATE_LIMITED');
      const elsewhere = await open(srv.base, '10.0.0.10');
      assert.equal(elsewhere.status, 200, 'other addresses are unaffected');
      elsewhere.close();
    } finally {
      srv.stop();
    }
  });
});

// ---------------------------------------------------------------------------
describe('7. changing the account email', () => {
  // Superseded by the confirmation-link flow (tests/stage1-followup.test.mjs).
  test('the profile route no longer changes the sign-in email, even with the right password', async () => {
    const srv = await startServer({}, { operator: true });
    try {
      const { utm } = await setUpInstitution(srv.call);
      const sam = (await registerStudent(srv.call, 'Sam Lee', 'sam@student.utm.my', utm)).data;
      const r = await srv.call(`/auth/profile/${sam.user.id}`, { method: 'PUT', token: sam.token, body: { email: 'sam.new@student.utm.my', currentPassword: PASSWORD } });
      assert.equal(r.status, 400);
      assert.equal(r.data.code, 'EMAIL_CHANGE_NEEDS_CONFIRMATION');
      assert.equal(readDb(srv).users.find((u) => u.id === sam.user.id).email, 'sam@student.utm.my');
    } finally {
      srv.stop();
    }
  });
});

// ---------------------------------------------------------------------------
describe('8. access tokens: 30 minutes, and no public fallback secret', () => {
  const PUBLIC_DEV_SECRET = 'trusttrace-dev-secret-change-me';
  const forge = (payload, secret) => {
    const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const b = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${h}.${b}.${crypto.createHmac('sha256', secret).update(`${h}.${b}`).digest('base64url')}`;
  };

  test('without JWT_SECRET, a development server signs with a random secret: tokens forged with the old public value fail', async () => {
    const srv = await startServer({ JWT_SECRET: '' }, { operator: true });
    try {
      const { utm } = await setUpInstitution(srv.call);
      const s = (await registerStudent(srv.call, 'Token Test', 'token@student.utm.my', utm)).data;
      assert.equal(decodeJwt(s.token).exp - decodeJwt(s.token).iat, 1800);
      assert.equal((await srv.call('/auth/me', { token: s.token })).status, 200, 'its own tokens work');
      const now = Math.floor(Date.now() / 1000);
      const forged = forge({ id: s.user.id, role: 'student', iat: now, exp: now + 600 }, PUBLIC_DEV_SECRET);
      const r = await srv.call('/auth/me', { token: forged });
      assert.equal(r.status, 401);
      assert.equal(r.data.code, 'SESSION_EXPIRED');
      const opForged = forge({ id: readDb(srv).users.find((u) => u.role === 'operator').id, role: 'operator', iat: now, exp: now + 600 }, PUBLIC_DEV_SECRET);
      assert.equal((await srv.call('/operator/overview', { token: opForged })).status, 401);
      assert.match(srv.log(), /random per-process secret/);
      // The refresh token still renews the session.
      const renewed = await srv.call('/auth/refresh', { method: 'POST', body: { refreshToken: s.refreshToken } });
      assert.equal(renewed.status, 200);
      assert.equal((await srv.call('/auth/me', { token: renewed.data.token })).status, 200);
    } finally {
      srv.stop();
    }
  });

  test('ACCESS_TOKEN_TTL_MINUTES can shorten the lifetime but is capped at 2 hours', async () => {
    for (const [minutes, expected] of [['10', 600], ['5000', 7200], ['nonsense', 1800]]) {
      const srv = await startServer({ ACCESS_TOKEN_TTL_MINUTES: minutes }, { operator: true });
      try {
        const op = await login(srv.call, OPERATOR.email, OPERATOR.password);
        const p = decodeJwt(op.token);
        assert.equal(p.exp - p.iat, expected, `ACCESS_TOKEN_TTL_MINUTES=${minutes}`);
      } finally {
        srv.stop();
      }
    }
  });

  test('production still refuses a missing or publicly known JWT_SECRET', () => {
    const base = { NODE_ENV: 'production', KEYRING_ENCRYPTION_KEY: TEST_KEYRING_KEY, MONGODB_URI: 'mongodb://x' };
    assert.match(productionConfigProblems({ ...base }).join(' '), /JWT_SECRET is not set/);
    assert.match(productionConfigProblems({ ...base, JWT_SECRET: PUBLIC_DEV_SECRET }).join(' '), /publicly known/);
    assert.deepEqual(productionConfigProblems({ ...base, JWT_SECRET: 'z'.repeat(48) }), []);
  });
});

// ---------------------------------------------------------------------------
describe('9. the legacy-link grace window is gone', () => {
  test('old permanent codes are refused even in a store whose window had just started; the operator overview has no deadline', async () => {
    const srv = await startServer({}, { operator: true });
    try {
      const { op, utm } = await setUpInstitution(srv.call);
      const s = (await registerStudent(srv.call, 'Legacy Holder', 'legacy@student.utm.my', utm)).data;
      const me = (await srv.call('/users', { token: s.token })).data.me;
      const r = await srv.call('/verify', { method: 'POST', body: { candidateLookup: `/v/${me.shareCode}` } });
      assert.equal(r.status, 410);
      assert.equal(r.data.code, 'LEGACY_LINK_UNSUPPORTED');
      assert.equal(r.data.candidate, undefined);
      const fresh = await srv.call('/share-links', { method: 'POST', token: s.token, body: { kind: 'portfolio' } });
      assert.equal((await srv.call('/verify', { method: 'POST', body: { candidateLookup: fresh.data.path } })).status, 200, 'current expiring links work');
      const overview = (await srv.call('/operator/overview', { token: op.token })).data;
      assert.equal(overview.legacyLinksUntil, undefined);
      assert.equal(readDb(srv).meta.legacyShareLinksSince, undefined, 'a new store no longer records a window');
    } finally {
      srv.stop();
    }
  });
});
