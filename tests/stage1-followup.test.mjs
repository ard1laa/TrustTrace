// Stage 1 follow-up: secure email changes (re-authentication + confirmation
// link), registrar/operator restrictions, email-enumeration protections,
// secure Google linking, no access tokens in URLs, and no stale Apple
// Sign-In dependencies.
// Run: npm test   (throwaway data folders; email goes to the development
// outbox or a local mock of Resend — never to a real provider)
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { startServer, startJwks, idToken, OPERATOR, ROOT } from './helpers.mjs';

const PASSWORD = 'password123';
const readDb = (srv) => JSON.parse(fs.readFileSync(path.join(srv.dataDir, 'trusttrace_db.json'), 'utf8'));
const dbUser = (srv, email) => readDb(srv).users.find((u) => u.email === email);
const login = async (call, email, password = PASSWORD) => call('/auth/login', { method: 'POST', body: { email, password } });

function outbox(srv, to) {
  const dir = path.join(srv.dataDir, 'outbox');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .sort()
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))
    .filter((m) => !to || m.to === to);
}
const confirmToken = (mail) => {
  const m = mail?.text.match(/#confirmEmail=([A-Za-z0-9_%-]+)/);
  return m ? decodeURIComponent(m[1]) : null;
};

async function setUp(call) {
  const op = (await login(call, OPERATOR.email, OPERATOR.password)).data;
  const utm = (await call('/institutions?category=IPTA')).data.institutions.find((i) => i.acronym === 'UTM');
  const reg = await call('/auth/register', { method: 'POST', body: { role: 'admin', name: 'UTM Registrar', email: 'registrar@utm.edu.my', password: PASSWORD, institutionId: utm.id } });
  await call(`/admin/access-requests/${reg.data.user.id}/decision`, { method: 'POST', token: op.token, body: { decision: 'approve' } });
  return { op, utm, registrar: (await login(call, 'registrar@utm.edu.my')).data };
}
const student = async (call, utm, email, name = 'Student') =>
  (await call('/auth/register', { method: 'POST', body: { role: 'student', name, email, password: PASSWORD, fieldOfStudy: 'computer-science', institutionId: utm.id } })).data;

// ---------------------------------------------------------------------------
describe('email change: password accounts', () => {
  let srv;
  let call;
  let utm;
  let sam;

  before(async () => {
    srv = await startServer({ EMAIL_TRANSPORT: 'outbox' }, { operator: true });
    call = srv.call;
    ({ utm } = await setUp(call));
    sam = await student(call, utm, 'sam@student.utm.my', 'Sam Lee');
    await student(call, utm, 'taken@student.utm.my', 'Other Person');
  });
  after(() => srv?.stop());

  const request = (body, token = sam.token) => call('/auth/email-change', { method: 'POST', token, body });

  test('re-authentication is required, and failing it says nothing about the address', async () => {
    const sentBefore = outbox(srv).length;
    const free = await request({ email: 'free@student.utm.my', currentPassword: 'wrong' });
    const taken = await request({ email: 'taken@student.utm.my', currentPassword: 'wrong' });
    const none = await request({ email: 'taken@student.utm.my' });
    assert.equal(free.status, 401);
    assert.equal(free.data.code, 'REAUTH_REQUIRED');
    assert.deepEqual(taken, free);
    assert.deepEqual(none, free);
    assert.equal((await call('/auth/email-change', { method: 'POST', body: { email: 'x@y.z', currentPassword: PASSWORD } })).status, 401, 'needs a session');
    assert.equal(outbox(srv).length, sentBefore, 'nothing is sent before re-authentication');
  });

  test('a confirmation link goes to the new address; the old address stays active until it is opened', async () => {
    const r = await request({ email: 'Sam.New@Student.utm.my', currentPassword: PASSWORD });
    assert.equal(r.status, 202, JSON.stringify(r.data));
    assert.equal(r.data.pendingEmail, 'sam.new@student.utm.my');
    assert.equal(r.data.user.email, 'sam@student.utm.my');
    assert.equal(r.data.user.pendingEmail, 'sam.new@student.utm.my');
    const [mail] = outbox(srv, 'sam.new@student.utm.my');
    const token = confirmToken(mail);
    assert.ok(token && token.length >= 40);
    assert.ok(!JSON.stringify(r.data).includes(token), 'the token is never in an API response');
    assert.ok(!srv.log().includes(token), 'the token is never logged');
    const stored = dbUser(srv, 'sam@student.utm.my').pendingEmailChange;
    assert.equal(stored.tokenHash, crypto.createHash('sha256').update(token).digest('hex'), 'only a hash is stored');
    assert.ok(!JSON.stringify((await call('/users', { token: sam.token })).data).includes(stored.tokenHash), 'not exposed via the dashboard');
    // Still the old address until confirmed.
    assert.equal((await login(call, 'sam@student.utm.my')).status, 200);
    assert.equal((await login(call, 'sam.new@student.utm.my')).status, 401);

    const ok = await call('/auth/email-change/confirm', { method: 'POST', body: { token } });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal(ok.data.token, undefined, 'confirming does not sign anyone in');
    assert.equal((await login(call, 'sam.new@student.utm.my')).status, 200);
    assert.equal((await login(call, 'sam@student.utm.my')).status, 401);
    const u = dbUser(srv, 'sam.new@student.utm.my');
    assert.ok(u.emailVerifiedAt);
    assert.equal(u.pendingEmailChange, undefined);
    assert.ok(outbox(srv, 'sam@student.utm.my').some((m) => /was changed/.test(m.subject)), 'the old address is told');

    const again = await call('/auth/email-change/confirm', { method: 'POST', body: { token } });
    assert.equal(again.status, 400, 'single use');
    assert.equal(again.data.code, 'EMAIL_CHANGE_INVALID');
  });

  test('an address already in use gets the same answer, and the change can never complete', async () => {
    const me = (await login(call, 'sam.new@student.utm.my')).data;
    const free = await request({ email: 'another.free@student.utm.my', currentPassword: PASSWORD }, me.token);
    const taken = await request({ email: 'taken@student.utm.my', currentPassword: PASSWORD }, me.token);
    assert.equal(taken.status, free.status);
    assert.deepEqual(Object.keys(taken.data).sort(), Object.keys(free.data).sort());
    assert.equal(taken.data.message.replace('taken@student.utm.my', 'X'), free.data.message.replace('another.free@student.utm.my', 'X'));
    assert.equal(taken.data.user.pendingEmail, 'taken@student.utm.my', 'a pending change is shown either way');
    const notice = outbox(srv, 'taken@student.utm.my').at(-1);
    assert.ok(notice, 'the address owner gets a notice');
    assert.equal(confirmToken(notice), null, 'with no link');
    assert.equal(dbUser(srv, 'taken@student.utm.my').name, 'Other Person', 'the other account is untouched');
    // The earlier link (to another.free) was replaced by the newer request.
    const oldLink = confirmToken(outbox(srv, 'another.free@student.utm.my').at(-1));
    assert.equal((await call('/auth/email-change/confirm', { method: 'POST', body: { token: oldLink } })).status, 400, 'a newer request cancels older links');
    assert.equal(dbUser(srv, 'sam.new@student.utm.my').email, 'sam.new@student.utm.my');
  });

  test('a pending change can be cancelled; its link then stops working', async () => {
    const me = (await login(call, 'sam.new@student.utm.my')).data;
    await request({ email: 'cancel.me@student.utm.my', currentPassword: PASSWORD }, me.token);
    const token = confirmToken(outbox(srv, 'cancel.me@student.utm.my').at(-1));
    const c = await call('/auth/email-change', { method: 'DELETE', token: me.token });
    assert.equal(c.status, 200);
    assert.equal(c.data.user.pendingEmail, null);
    assert.equal((await call('/auth/email-change/confirm', { method: 'POST', body: { token } })).status, 400);
  });

  test('bad tokens are refused', async () => {
    for (const token of ['', 'short', 'x'.repeat(43), undefined]) {
      const r = await call('/auth/email-change/confirm', { method: 'POST', body: { token } });
      assert.equal(r.status, 400);
      assert.equal(r.data.code, 'EMAIL_CHANGE_INVALID');
    }
  });
});

// ---------------------------------------------------------------------------
describe('email change: expiry, delivery failures and rate limits', () => {
  test('an expired link is refused and the email stays the same', async () => {
    const srv = await startServer({ EMAIL_TRANSPORT: 'outbox', EMAIL_CHANGE_TOKEN_TTL_SECONDS: '1' }, { operator: true });
    try {
      const { utm } = await setUp(srv.call);
      const s = await student(srv.call, utm, 'exp@student.utm.my');
      assert.equal((await srv.call('/auth/email-change', { method: 'POST', token: s.token, body: { email: 'exp.new@student.utm.my', currentPassword: PASSWORD } })).status, 202);
      const token = confirmToken(outbox(srv, 'exp.new@student.utm.my')[0]);
      await new Promise((r) => setTimeout(r, 1300));
      const r = await srv.call('/auth/email-change/confirm', { method: 'POST', body: { token } });
      assert.equal(r.status, 410);
      assert.equal(r.data.code, 'EMAIL_CHANGE_EXPIRED');
      assert.equal(dbUser(srv, 'exp@student.utm.my').pendingEmailChange, undefined);
      assert.equal((await srv.call('/auth/email-change/confirm', { method: 'POST', body: { token } })).status, 400, 'and is gone afterwards');
    } finally {
      srv.stop();
    }
  });

  test('a failed Resend delivery changes nothing (mock provider; no real email)', async () => {
    const received = [];
    let failing = false; // accounts are set up first (their sign-up emails must arrive)
    const mock = http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        received.push(JSON.parse(body));
        if (failing) res.writeHead(500).end('{}');
        else res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"id":"mock"}');
      });
    });
    await new Promise((r) => mock.listen(0, '127.0.0.1', r));
    const key = `re_test_${crypto.randomBytes(8).toString('hex')}`;
    const srv = await startServer(
      { EMAIL_TRANSPORT: 'resend', RESEND_API_KEY: key, EMAIL_FROM: 'no-reply@example.test', RESEND_API_URL: `http://127.0.0.1:${mock.address().port}`, PUBLIC_APP_URL: 'http://localhost:5173' },
      { operator: true, mailbox: (to) => received.filter((m) => m.to?.[0] === to).map((m) => m.text) }
    );
    try {
      const { utm } = await setUp(srv.call);
      const s = await student(srv.call, utm, 'fail@student.utm.my');
      failing = true;
      received.length = 0;
      const r = await srv.call('/auth/email-change', { method: 'POST', token: s.token, body: { email: 'fail.new@student.utm.my', currentPassword: PASSWORD } });
      assert.equal(r.status, 503);
      assert.equal(r.data.code, 'EMAIL_VERIFICATION_UNAVAILABLE');
      assert.equal(received.length, 1, 'the mock provider was called');
      const token = confirmToken({ text: received[0].text });
      assert.ok(!srv.log().includes(token) && !srv.log().includes(key), 'neither the token nor the key is logged');
      const u = dbUser(srv, 'fail@student.utm.my');
      assert.equal(u.pendingEmailChange, undefined, 'no pending change is left behind');
      assert.equal((await srv.call('/auth/email-change/confirm', { method: 'POST', body: { token } })).status, 400, 'the undelivered link does not work');
    } finally {
      srv.stop();
      mock.close();
    }
  });

  test('without email delivery, email changes are refused (fail closed)', async () => {
    const srv = await startServer({ EMAIL_TRANSPORT: '' }, { operator: true });
    try {
      // (No email sign-up without delivery either; the operator account exists from the start.)
      const op = (await login(srv.call, OPERATOR.email, OPERATOR.password)).data;
      const r = await srv.call('/auth/email-change', { method: 'POST', token: op.token, body: { email: 'operator.new@trusttrace.test', currentPassword: OPERATOR.password } });
      assert.equal(r.status, 503);
      assert.equal(dbUser(srv, OPERATOR.email).pendingEmailChange, undefined);
    } finally {
      srv.stop();
    }
  });

  test('email-change requests are rate limited per account', async () => {
    const srv = await startServer({ EMAIL_TRANSPORT: 'outbox', RATE_LIMIT_MULTIPLIER: '1' }, { operator: true });
    try {
      const { utm } = await setUp(srv.call);
      const s = await student(srv.call, utm, 'rate@student.utm.my');
      for (let i = 0; i < 5; i++) {
        const r = await srv.call('/auth/email-change', { method: 'POST', token: s.token, body: { email: `probe${i}@student.utm.my`, currentPassword: 'wrong' } });
        assert.equal(r.status, 401, `attempt ${i + 1}`);
      }
      const sixth = await srv.call('/auth/email-change', { method: 'POST', token: s.token, body: { email: 'probe6@student.utm.my', currentPassword: PASSWORD } });
      assert.equal(sixth.status, 429);
      assert.equal(sixth.data.code, 'RATE_LIMITED');
    } finally {
      srv.stop();
    }
  });
});

// ---------------------------------------------------------------------------
describe('Google-only accounts: fresh Google sign-in required', () => {
  let srv;
  let call;
  let jwks;
  let g; // a student who signed up with Google (no password)
  let utm;

  before(async () => {
    jwks = await startJwks();
    srv = await startServer({ EMAIL_TRANSPORT: 'outbox', OAUTH_TEST_JWKS_URL: jwks.url }, { operator: true });
    call = srv.call;
    ({ utm } = await setUp(call));
    g = (
      await call('/auth/oauth/google', {
        method: 'POST',
        body: { idToken: idToken({ sub: 'g-only', email: 'gonly@gmail.com', name: 'Gina Only' }), signup: true, role: 'student', institutionId: utm.id, fieldOfStudy: 'computer-science' }
      })
    ).data;
    assert.equal(g.user.hasPassword, false);
  });
  after(() => {
    srv?.stop();
    jwks?.close();
  });

  const change = (extra) => call('/auth/email-change', { method: 'POST', token: g.token, body: { email: 'gina.new@student.utm.my', ...extra } });

  test('a session alone, account details, or someone else\'s / an old Google sign-in are not enough', async () => {
    assert.equal((await change({})).status, 401);
    assert.equal((await change({ currentPassword: '' })).status, 401);
    assert.equal((await change({ currentPassword: 'anything' })).status, 401);
    assert.equal((await change({ idToken: idToken({ sub: 'g-attacker', email: 'attacker@gmail.com' }) })).status, 401, 'a Google account not linked to this one');
    assert.equal((await change({ idToken: idToken({ sub: 'g-only', email: 'gonly@gmail.com', issuedAgo: 20 * 60 }) })).status, 401, 'a Google sign-in from 20 minutes ago');
    assert.equal((await change({ idToken: idToken({ sub: 'g-only', email: 'gonly@gmail.com', aud: 'another-app' }) })).status, 401, 'a token for another app');
    assert.equal(outbox(srv, 'gina.new@student.utm.my').length, 0);
  });

  test('a fresh Google sign-in with the linked account works, and the change still needs the emailed link', async () => {
    const r = await change({ idToken: idToken({ sub: 'g-only', email: 'gonly@gmail.com' }) });
    assert.equal(r.status, 202, JSON.stringify(r.data));
    assert.equal(dbUser(srv, 'gonly@gmail.com').email, 'gonly@gmail.com', 'not changed yet');
    const token = confirmToken(outbox(srv, 'gina.new@student.utm.my').at(-1));
    assert.equal((await call('/auth/email-change/confirm', { method: 'POST', body: { token } })).status, 200);
    assert.ok(dbUser(srv, 'gina.new@student.utm.my'));
    // Google sign-in still works after the change (matched by Google account, not email).
    const again = await call('/auth/oauth/google', { method: 'POST', body: { idToken: idToken({ sub: 'g-only', email: 'gonly@gmail.com' }) } });
    assert.equal(again.status, 200);
    assert.equal(again.data.user.email, 'gina.new@student.utm.my');
  });

  test('setting a first password also needs a fresh Google sign-in', async () => {
    const put = (body) => call('/auth/password', { method: 'PUT', token: g.token, body });
    const bare = await put({ newPassword: 'brand-new-pass-1' });
    assert.equal(bare.status, 401);
    assert.equal(bare.data.code, 'REAUTH_REQUIRED');
    assert.equal((await put({ newPassword: 'brand-new-pass-1', idToken: idToken({ sub: 'g-only', email: 'gonly@gmail.com', issuedAgo: 3600 }) })).status, 401);
    assert.equal(readDb(srv).users.find((u) => u.id === g.user.id).passwordHash, undefined);
    const ok = await put({ newPassword: 'brand-new-pass-1', idToken: idToken({ sub: 'g-only', email: 'gonly@gmail.com' }) });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal((await login(call, 'gina.new@student.utm.my', 'brand-new-pass-1')).status, 200);
  });

  test('Google linking: needs the current password, and never silently replaces a linked Google account', async () => {
    const me = (await login(call, 'gina.new@student.utm.my', 'brand-new-pass-1')).data;
    const other = idToken({ sub: 'g-second', email: 'second@gmail.com' });
    const noPw = await call('/auth/link/google', { method: 'POST', token: me.token, body: { idToken: other } });
    assert.equal(noPw.status, 401);
    const replace = await call('/auth/link/google', { method: 'POST', token: me.token, body: { idToken: other, currentPassword: 'brand-new-pass-1' } });
    assert.equal(replace.status, 409);
    assert.equal(replace.data.code, 'ALREADY_LINKED');
    const subjects = readDb(srv).users.find((u) => u.id === g.user.id).authProviders.map((p) => p.subject);
    assert.deepEqual(subjects, ['g-only'], 'the linked Google account is unchanged');
  });

  test('an account with no password cannot link a different Google account at all', async () => {
    const fresh = (
      await call('/auth/oauth/google', { method: 'POST', body: { idToken: idToken({ sub: 'g-solo', email: 'solo@gmail.com', name: 'Solo' }), signup: true, role: 'student', institutionId: utm.id, fieldOfStudy: 'law' } })
    ).data;
    const r = await call('/auth/link/google', { method: 'POST', token: fresh.token, body: { idToken: idToken({ sub: 'g-thief', email: 'thief@gmail.com' }) } });
    assert.equal(r.status, 401);
    assert.equal(r.data.code, 'ALREADY_LINKED');
  });
});

// ---------------------------------------------------------------------------
describe('nobody else can change a student\'s email', () => {
  let srv;
  let call;
  let op;
  let registrar;
  let alice;
  let bob;

  before(async () => {
    srv = await startServer({ EMAIL_TRANSPORT: 'outbox' }, { operator: true });
    call = srv.call;
    let utm;
    ({ op, utm, registrar } = await setUp(call));
    alice = await student(call, utm, 'alice@student.utm.my', 'Alice');
    bob = await student(call, utm, 'bob@student.utm.my', 'Bob');
  });
  after(() => srv?.stop());

  test('a registrar of the student\'s own institution is refused (403), even with other fields', async () => {
    const r = await call(`/auth/profile/${alice.user.id}`, { method: 'PUT', token: registrar.token, body: { email: 'registrar-controlled@evil.test', headline: 'x' } });
    assert.equal(r.status, 403);
    assert.equal(r.data.code, 'OWNER_ONLY');
    assert.equal(dbUser(srv, 'alice@student.utm.my').headline !== 'x', true, 'the request is rejected as a whole');
    // A registrar may still edit other student fields they could before.
    assert.equal((await call(`/auth/profile/${alice.user.id}`, { method: 'PUT', token: registrar.token, body: { headline: 'Updated by registrar' } })).status, 200);
  });

  test('the email-change endpoint only ever acts on the caller\'s own account', async () => {
    const r = await call('/auth/email-change', { method: 'POST', token: registrar.token, body: { email: 'takeover@evil.test', currentPassword: PASSWORD, userId: alice.user.id } });
    assert.equal(r.status, 202);
    assert.equal(dbUser(srv, 'alice@student.utm.my').pendingEmailChange, undefined, 'the student is untouched');
    assert.equal(dbUser(srv, 'registrar@utm.edu.my').pendingEmailChange.email, 'takeover@evil.test', 'only the registrar\'s own account has a pending change');
  });

  test('the Platform Operator and other students are refused too', async () => {
    for (const [who, token] of [['operator', op.token], ['another student', bob.token]]) {
      const r = await call(`/auth/profile/${alice.user.id}`, { method: 'PUT', token, body: { email: 'x@evil.test' } });
      assert.equal(r.status, 403, who);
    }
    assert.equal((await call(`/auth/profile/${alice.user.id}`, { method: 'PUT', body: { email: 'x@evil.test' } })).status, 401);
    assert.equal(dbUser(srv, 'alice@student.utm.my').email, 'alice@student.utm.my');
  });

  test('the owner cannot bypass confirmation through the profile route', async () => {
    const r = await call(`/auth/profile/${alice.user.id}`, { method: 'PUT', token: alice.token, body: { email: 'alice.new@student.utm.my', currentPassword: PASSWORD } });
    assert.equal(r.status, 400);
    assert.equal(r.data.code, 'EMAIL_CHANGE_NEEDS_CONFIRMATION');
    assert.equal(dbUser(srv, 'alice@student.utm.my').email, 'alice@student.utm.my');
  });
});

// ---------------------------------------------------------------------------
describe('email enumeration', () => {
  let srv;
  let call;
  let jwks;
  let registrar;
  let utm;

  before(async () => {
    jwks = await startJwks();
    srv = await startServer({ EMAIL_TRANSPORT: 'outbox', OAUTH_TEST_JWKS_URL: jwks.url }, { operator: true });
    call = srv.call;
    ({ registrar, utm } = await setUp(call));
    await student(call, utm, 'real@student.utm.my', 'Real Person');
    await call('/auth/oauth/google', { method: 'POST', body: { idToken: idToken({ sub: 'g-enum', email: 'googler@gmail.com' }), signup: true, role: 'student', institutionId: utm.id, fieldOfStudy: 'law' } });
    await call('/credentials/issue', { method: 'POST', token: registrar.token, body: { studentLookup: 'placeholder@student.utm.my', studentNameOverride: 'P', achievementTitle: 'Award', competencyDomain: 'Leadership' } });
  });
  after(() => {
    srv?.stop();
    jwks?.close();
  });

  test('sign-in: unknown email, wrong password, Google-only and unclaimed placeholder all get the same answer', async () => {
    const answers = await Promise.all(
      ['nobody@student.utm.my', 'real@student.utm.my', 'googler@gmail.com', 'placeholder@student.utm.my'].map((email) => login(call, email, 'wrong-password'))
    );
    for (const a of answers) assert.deepEqual(a, answers[0]);
    assert.equal(answers[0].status, 401);
    assert.equal(answers[0].data.code, 'INVALID_CREDENTIALS');
    assert.ok(!/no account|not found|google sign-in/i.test(answers[0].data.error.replace('Continue with Google', '')), answers[0].data.error);
  });

  test('sign-in: an unknown email costs about the same time as a wrong password', async () => {
    const time = async (email) => {
      const t = process.hrtime.bigint();
      await login(call, email, 'wrong-password');
      return Number(process.hrtime.bigint() - t) / 1e6;
    };
    const median = (xs) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)];
    const unknown = [];
    const known = [];
    for (let i = 0; i < 7; i++) {
      unknown.push(await time(`nobody${i}@student.utm.my`));
      known.push(await time('real@student.utm.my'));
    }
    assert.ok(median(unknown) > median(known) * 0.5, `unknown ${median(unknown).toFixed(1)} ms vs known ${median(known).toFixed(1)} ms`);
  });

  test('sign-up: an existing account and an unclaimed placeholder get the same "we sent an email" answer', async () => {
    const body = (email) => ({ role: 'student', name: 'Someone', email, password: 'some-pass-123', fieldOfStudy: 'law', institutionId: utm.id });
    const existing = await call('/auth/register', { method: 'POST', body: body('real@student.utm.my') });
    const placeholder = await call('/auth/register', { method: 'POST', body: body('placeholder@student.utm.my') });
    assert.equal(existing.status, 202);
    assert.equal(placeholder.status, 202);
    assert.equal(existing.data.message.replace('real@student.utm.my', 'X'), placeholder.data.message.replace('placeholder@student.utm.my', 'X'));
    assert.deepEqual(Object.keys(existing.data).sort(), Object.keys(placeholder.data).sort());
    assert.equal(existing.data.token, undefined);
    // No duplicate account, and the existing account is unchanged.
    assert.equal(readDb(srv).users.filter((u) => u.email === 'real@student.utm.my').length, 1);
    assert.equal((await login(call, 'real@student.utm.my')).status, 200, 'the original password still works');
    assert.equal((await login(call, 'real@student.utm.my', 'some-pass-123')).status, 401);
    const notice = outbox(srv, 'real@student.utm.my').at(-1);
    assert.ok(notice && !/claimToken|confirmEmail/.test(notice.text), 'the owner gets a notice without any link token');
    // A brand-new address still signs up normally.
    const fresh = await call('/auth/register', { method: 'POST', body: body('brand.new@student.utm.my') });
    assert.equal(fresh.status, 200);
    assert.ok(fresh.data.token);
  });

  test('sign-up: invalid details are refused identically for new and used addresses', async () => {
    const bad = (email) => call('/auth/register', { method: 'POST', body: { role: 'student', name: 'X', email, password: 'some-pass-123', institutionId: 'no-such-institution' } });
    const a = await bad('real@student.utm.my');
    const b = await bad('never.used@student.utm.my');
    assert.equal(a.status, 400);
    assert.deepEqual(a, b);
  });

  test('sign-up without email delivery: one refusal for every address — new, in use, or placeholder', async () => {
    const plain = await startServer({ EMAIL_TRANSPORT: '' }, {
      operator: true,
      prepare: (dataDir) => {
        const file = path.join(dataDir, 'trusttrace_db.json');
        const db = JSON.parse(fs.readFileSync(file, 'utf8'));
        db.users.push({ id: 'user-ph2', name: 'P', email: 'ph2@student.utm.my', role: 'student', pendingClaim: true, accountStatus: 'verified', createdAt: new Date().toISOString() });
        fs.writeFileSync(file, JSON.stringify(db));
      }
    });
    try {
      const u = (await plain.call('/institutions?category=IPTA')).data.institutions.find((i) => i.acronym === 'UTM');
      const body = (email) => ({ role: 'student', name: 'S', email, password: 'some-pass-123', fieldOfStudy: 'law', institutionId: u.id });
      const answers = [];
      for (const email of ['brand.new@student.utm.my', OPERATOR.email, 'ph2@student.utm.my']) answers.push(await plain.call('/auth/register', { method: 'POST', body: body(email) }));
      assert.equal(answers[0].status, 503);
      assert.equal(answers[0].data.code, 'EMAIL_VERIFICATION_UNAVAILABLE');
      for (const a of answers) assert.deepEqual(a, answers[0]);
      const db = readDb(plain);
      assert.ok(!db.users.some((x) => x.email === 'brand.new@student.utm.my'), 'nothing is created');
      assert.equal(db.users.find((x) => x.id === 'user-ph2').pendingClaim, true, 'the placeholder is untouched');
    } finally {
      plain.stop();
    }
  });

  test('Google sign-in: unverified emails get the same answer whether or not an account exists', async () => {
    const a = await call('/auth/oauth/google', { method: 'POST', body: { idToken: idToken({ sub: 'g-u1', email: 'real@student.utm.my', emailVerified: false }) } });
    const b = await call('/auth/oauth/google', { method: 'POST', body: { idToken: idToken({ sub: 'g-u2', email: 'nobody@student.utm.my', emailVerified: false }) } });
    assert.equal(a.status, 400);
    assert.equal(a.data.error, b.data.error);
  });

  test('Google sign-in: LINK_REQUIRED (only for a Google-verified owner) reveals no sign-in method and links nothing', async () => {
    const r = await call('/auth/oauth/google', { method: 'POST', body: { idToken: idToken({ sub: 'g-real', email: 'real@student.utm.my' }) } });
    assert.equal(r.status, 409);
    assert.equal(r.data.code, 'LINK_REQUIRED');
    assert.equal(r.data.token, undefined);
    assert.equal(r.data.email, 'real@student.utm.my', 'only ever the caller\'s own Google-verified address');
    assert.ok(!/password/i.test(r.data.error), r.data.error);
    assert.deepEqual(dbUser(srv, 'real@student.utm.my').authProviders || [], [], 'not linked');
  });
});

// ---------------------------------------------------------------------------
describe('access tokens are never accepted from URLs', () => {
  test('?access_token= is ignored; the Authorization header keeps working', async () => {
    const srv = await startServer({}, { operator: true });
    try {
      const op = (await login(srv.call, OPERATOR.email, OPERATOR.password)).data;
      const viaUrl = await fetch(`${srv.base}/auth/me?access_token=${encodeURIComponent(op.token)}`);
      assert.equal(viaUrl.status, 401);
      const dash = await (await fetch(`${srv.base}/users?access_token=${encodeURIComponent(op.token)}`)).json();
      assert.equal(dash.me ?? null, null, 'treated as signed out');
      assert.equal((await fetch(`${srv.base}/operator/overview?access_token=${encodeURIComponent(op.token)}`)).status, 401);
      const viaHeader = await srv.call('/auth/me', { token: op.token });
      assert.equal(viaHeader.status, 200);
      assert.equal(viaHeader.data.user.role, 'operator');
      assert.ok(!srv.log().includes(op.token), 'tokens are not logged');
    } finally {
      srv.stop();
    }
  });

  test('no client or server code puts or reads access tokens in URLs', () => {
    const files = [];
    const walk = (dir, re) => {
      for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, f.name);
        if (f.isDirectory()) walk(p, re);
        else if (re.test(f.name)) files.push(p);
      }
    };
    walk(path.join(ROOT, 'src'), /\.(jsx?|tsx?)$/);
    walk(path.join(ROOT, 'server'), /\.(m?js)$/);
    walk(path.join(ROOT, 'flutter_app', 'lib'), /\.dart$/);
    for (const f of files) {
      const text = fs.readFileSync(f, 'utf8');
      assert.ok(!/access_token|req\.query\.token|[?&]token=\$\{/.test(text), `${path.relative(ROOT, f)} handles a token in a URL`);
    }
  });
});

// ---------------------------------------------------------------------------
describe('no stale Apple Sign-In dependencies', () => {
  test('the Flutter project, lock files and plugin registrations no longer include sign_in_with_apple', () => {
    const app = path.join(ROOT, 'flutter_app');
    const candidates = [
      'pubspec.yaml',
      'pubspec.lock',
      'ios/Podfile.lock',
      'macos/Podfile.lock',
      'ios/Runner.xcodeproj/project.pbxproj',
      'ios/Runner/Info.plist',
      'ios/Runner/GeneratedPluginRegistrant.m',
      'macos/Flutter/GeneratedPluginRegistrant.swift',
      '.flutter-plugins-dependencies'
    ];
    let checked = 0;
    for (const rel of candidates) {
      const file = path.join(app, rel);
      if (!fs.existsSync(file)) continue;
      checked += 1;
      assert.ok(!/sign_in_with_apple|SignInWithApple/i.test(fs.readFileSync(file, 'utf8')), `${rel} still references Sign in with Apple`);
    }
    assert.ok(checked >= 4, `checked ${checked} files`);
    for (const rel of ['ios/Runner/Runner.entitlements', 'macos/Runner/DebugProfile.entitlements', 'macos/Runner/Release.entitlements']) {
      const file = path.join(app, rel);
      if (fs.existsSync(file)) assert.ok(!/com\.apple\.developer\.applesignin/.test(fs.readFileSync(file, 'utf8')), `${rel} still has the Sign in with Apple entitlement`);
    }
  });
});
