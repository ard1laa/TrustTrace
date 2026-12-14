// Stage 1 closure: every email sign-up is confirmed by an emailed link;
// other sessions end after an email change; unlinking Google needs fresh proof.
// Run: npm test   (throwaway data folders; email goes to the development
// outbox or a local mock of Resend — never to a real provider)
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { startServer, startJwks, idToken, outboxTexts, OPERATOR } from './helpers.mjs';

const PASSWORD = 'password123';
const readDb = (srv) => JSON.parse(fs.readFileSync(path.join(srv.dataDir, 'trusttrace_db.json'), 'utf8'));
const linkToken = (text, key) => {
  const m = String(text || '').match(new RegExp(`#${key}=([A-Za-z0-9_%-]+)`));
  return m ? decodeURIComponent(m[1]) : null;
};
const lastSignupLink = (srv, email) => linkToken(outboxTexts(srv.dataDir, email).filter((t) => t.includes('#verifySignup=')).at(-1), 'verifySignup');
const login = (call, email, password = PASSWORD) => call('/auth/login', { method: 'POST', body: { email, password } });

async function utmOf(call) {
  return (await call('/institutions?category=IPTA')).data.institutions.find((i) => i.acronym === 'UTM');
}
const studentBody = (email, utm, extra = {}) => ({ role: 'student', name: 'New Student', email, password: PASSWORD, fieldOfStudy: 'law', institutionId: utm.id, ...extra });

// ---------------------------------------------------------------------------
describe('email sign-up waits for the emailed confirmation link', () => {
  let srv;
  let call;
  let utm;
  let jwks;

  before(async () => {
    jwks = await startJwks();
    srv = await startServer({ OAUTH_TEST_JWKS_URL: jwks.url }, { operator: true });
    call = srv.call;
    utm = await utmOf(call);
  });
  after(() => {
    srv?.stop();
    jwks?.close();
  });

  const signUp = (email, extra) => call('/auth/register', { method: 'POST', raw: true, body: studentBody(email, utm, extra) });
  const confirm = (token, password = PASSWORD) => call('/auth/register/confirm', { method: 'POST', body: { token, password } });

  test('a new address gets "we sent an email"; no account exists until the link is used', async () => {
    const r = await signUp('new1@student.utm.my');
    assert.equal(r.status, 202, JSON.stringify(r.data));
    assert.equal(r.data.verificationRequired, true);
    assert.equal(r.data.token, undefined);
    assert.equal(r.data.user, undefined);
    const db = readDb(srv);
    assert.ok(!db.users.some((u) => u.email === 'new1@student.utm.my'), 'no account yet');
    const pending = db.pendingRegistrations.find((p) => p.email === 'new1@student.utm.my');
    assert.ok(pending, 'a pending sign-up is stored');
    const token = lastSignupLink(srv, 'new1@student.utm.my');
    assert.ok(token && token.length >= 40, 'the link is emailed');
    assert.equal(pending.tokenHash, crypto.createHash('sha256').update(token).digest('hex'), 'only a hash of the token is stored');
    assert.ok(!JSON.stringify(pending).includes(token));
    assert.ok(pending.passwordHash.startsWith('scrypt$') && !JSON.stringify(pending).includes(PASSWORD), 'the password is stored only as a hash');
    assert.equal(pending.body.password, undefined);
    assert.ok(!JSON.stringify(r.data).includes(token) && !srv.log().includes(token), 'the token is never in a response or the log');
    // Unconfirmed: cannot sign in or use anything.
    const l = await login(call, 'new1@student.utm.my');
    assert.equal(l.status, 401);
    assert.equal(l.data.code, 'INVALID_CREDENTIALS');
  });

  test('the link plus the sign-up password creates and signs in the account — once', async () => {
    const token = lastSignupLink(srv, 'new1@student.utm.my');
    const wrong = await confirm(token, 'not-the-password');
    assert.equal(wrong.status, 401);
    assert.equal(wrong.data.code, 'SIGNUP_PASSWORD_INCORRECT');
    assert.equal(wrong.data.token, undefined);
    const ok = await confirm(token);
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.ok(ok.data.token && ok.data.refreshToken, 'signed in');
    assert.equal(ok.data.user.email, 'new1@student.utm.my');
    assert.equal(ok.data.user.accountStatus, 'verified');
    const u = readDb(srv).users.find((x) => x.email === 'new1@student.utm.my');
    assert.ok(u.emailVerifiedAt);
    assert.ok(!readDb(srv).pendingRegistrations.some((p) => p.email === 'new1@student.utm.my'), 'the pending sign-up is gone');
    assert.equal((await call('/auth/me', { token: ok.data.token })).status, 200);
    assert.equal((await login(call, 'new1@student.utm.my')).status, 200);
    const reuse = await confirm(token);
    assert.equal(reuse.status, 400, 'single use');
    assert.equal(reuse.data.code, 'SIGNUP_LINK_INVALID');
    assert.equal(readDb(srv).users.filter((x) => x.email === 'new1@student.utm.my').length, 1);
  });

  test('five wrong passwords discard the link', async () => {
    await signUp('guess@student.utm.my');
    const token = lastSignupLink(srv, 'guess@student.utm.my');
    for (let i = 0; i < 5; i++) assert.equal((await confirm(token, `wrong-${i}`)).status, 401);
    assert.equal((await confirm(token)).status, 400, 'even the right password no longer works');
    assert.ok(!readDb(srv).users.some((u) => u.email === 'guess@student.utm.my'));
  });

  test('signing up twice with one address: only the newest link works, and only one account results', async () => {
    await signUp('twice@student.utm.my', { password: 'first-pass-111' });
    const first = lastSignupLink(srv, 'twice@student.utm.my');
    await signUp('twice@student.utm.my', { password: 'second-pass-222' });
    const second = lastSignupLink(srv, 'twice@student.utm.my');
    assert.notEqual(first, second);
    assert.equal((await confirm(first, 'first-pass-111')).status, 400, 'the older link was replaced');
    assert.equal((await confirm(second, 'second-pass-222')).status, 200);
    assert.equal(readDb(srv).users.filter((u) => u.email === 'twice@student.utm.my').length, 1);
    // Signing up again for the now-active address: same answer, no new link, no duplicate.
    const again = await signUp('twice@student.utm.my', { password: 'third-pass-333' });
    assert.equal(again.status, 202);
    assert.equal(lastSignupLink(srv, 'twice@student.utm.my'), second, 'no new sign-up link for an address in use');
    assert.equal((await login(call, 'twice@student.utm.my', 'third-pass-333')).status, 401, 'the existing password is unchanged');
    assert.equal(readDb(srv).users.filter((u) => u.email === 'twice@student.utm.my').length, 1);
  });

  test('the same answer for a new address, an existing account and an unclaimed placeholder', async () => {
    const registrar = await setUpRegistrar(call, utm);
    await call('/credentials/issue', { method: 'POST', token: registrar.token, body: { studentLookup: 'ph@student.utm.my', studentNameOverride: 'P', achievementTitle: 'A', competencyDomain: 'Leadership' } });
    const fresh = await signUp('fresh@student.utm.my');
    const existing = await signUp('new1@student.utm.my');
    const placeholder = await signUp('ph@student.utm.my');
    for (const [r, email] of [[existing, 'new1@student.utm.my'], [placeholder, 'ph@student.utm.my']]) {
      assert.equal(r.status, fresh.status);
      assert.deepEqual(Object.keys(r.data).sort(), Object.keys(fresh.data).sort());
      assert.equal(r.data.message.replace(email, 'X'), fresh.data.message.replace('fresh@student.utm.my', 'X'));
    }
    // The placeholder keeps its own secure claim workflow (claim link, not a sign-up link).
    const phMail = outboxTexts(srv.dataDir, 'ph@student.utm.my').at(-1);
    assert.ok(linkToken(phMail, 'claimEmail') && !phMail.includes('#verifySignup='));
    assert.equal(readDb(srv).users.find((u) => u.email === 'ph@student.utm.my').pendingClaim, true);
  });

  test('staff sign-ups are confirmed the same way and still wait for approval afterwards', async () => {
    const r = await call('/auth/register', {
      method: 'POST',
      raw: true,
      body: { role: 'recruiter', name: 'Rita Recruiter', email: 'rita@acme-hiring.com', password: PASSWORD, companyName: 'Acme Hiring' }
    });
    assert.equal(r.status, 202);
    const ok = await confirm(lastSignupLink(srv, 'rita@acme-hiring.com'));
    assert.equal(ok.status, 200);
    assert.equal(ok.data.user.role, 'recruiter');
    assert.equal(ok.data.user.accountStatus, 'pending_verification');
    assert.equal((await call('/recruiter/search', { token: ok.data.token })).status, 403, 'no recruiter features before approval');
  });

  test('Google sign-up stays immediate, and replaces an unconfirmed email sign-up for the same address', async () => {
    await signUp('gmailer@gmail.com');
    const link = lastSignupLink(srv, 'gmailer@gmail.com');
    const g = await call('/auth/oauth/google', {
      method: 'POST',
      body: { idToken: idToken({ sub: 'g-gm', email: 'gmailer@gmail.com', name: 'G Mailer' }), signup: true, role: 'student', institutionId: utm.id, fieldOfStudy: 'law' }
    });
    assert.equal(g.status, 200, JSON.stringify(g.data));
    assert.ok(g.data.token, 'Google verified the address itself');
    assert.ok(!readDb(srv).pendingRegistrations.some((p) => p.email === 'gmailer@gmail.com'));
    assert.equal((await confirm(link)).status, 400, 'the email sign-up link no longer works');
    assert.equal(readDb(srv).users.filter((u) => u.email === 'gmailer@gmail.com').length, 1, 'no duplicate account');
    assert.equal(readDb(srv).users.find((u) => u.email === 'gmailer@gmail.com').passwordHash, undefined, 'the unconfirmed password was never applied');
  });

  test('bad or missing tokens are refused', async () => {
    for (const token of [undefined, '', 'short', 'x'.repeat(43)]) {
      const r = await confirm(token);
      assert.equal(r.status, 400);
      assert.equal(r.data.code, 'SIGNUP_LINK_INVALID');
    }
  });
});

async function setUpRegistrar(call, utm) {
  const op = (await login(call, OPERATOR.email, OPERATOR.password)).data;
  const reg = await call('/auth/register', { method: 'POST', body: { role: 'admin', name: 'UTM Registrar', email: 'registrar@utm.edu.my', password: PASSWORD, institutionId: utm.id } });
  await call(`/admin/access-requests/${reg.data.user.id}/decision`, { method: 'POST', token: op.token, body: { decision: 'approve' } });
  return (await login(call, 'registrar@utm.edu.my')).data;
}

// ---------------------------------------------------------------------------
describe('email sign-up: expiry, delivery failure, no delivery', () => {
  test('an expired link is refused and removed', async () => {
    const srv = await startServer({ SIGNUP_TOKEN_TTL_SECONDS: '1' });
    try {
      const utm = await utmOf(srv.call);
      await srv.call('/auth/register', { method: 'POST', raw: true, body: studentBody('late@student.utm.my', utm) });
      const token = lastSignupLink(srv, 'late@student.utm.my');
      await new Promise((r) => setTimeout(r, 1300));
      const r = await srv.call('/auth/register/confirm', { method: 'POST', body: { token, password: PASSWORD } });
      assert.equal(r.status, 410);
      assert.equal(r.data.code, 'SIGNUP_LINK_EXPIRED');
      assert.deepEqual(readDb(srv).pendingRegistrations, []);
      assert.ok(!readDb(srv).users.some((u) => u.email === 'late@student.utm.my'));
    } finally {
      srv.stop();
    }
  });

  test('a failed Resend delivery creates nothing (mock provider)', async () => {
    const mock = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => res.writeHead(500).end('{}'));
    });
    await new Promise((r) => mock.listen(0, '127.0.0.1', r));
    const key = `re_test_${crypto.randomBytes(8).toString('hex')}`;
    const srv = await startServer({ EMAIL_TRANSPORT: 'resend', RESEND_API_KEY: key, EMAIL_FROM: 'no-reply@example.test', RESEND_API_URL: `http://127.0.0.1:${mock.address().port}` });
    try {
      const utm = await utmOf(srv.call);
      const r = await srv.call('/auth/register', { method: 'POST', raw: true, body: studentBody('fail@student.utm.my', utm) });
      assert.equal(r.status, 503);
      assert.equal(r.data.code, 'EMAIL_VERIFICATION_UNAVAILABLE');
      assert.deepEqual(readDb(srv).pendingRegistrations, [], 'no pending sign-up is left behind');
      assert.ok(!readDb(srv).users.some((u) => u.email === 'fail@student.utm.my'));
      assert.ok(!srv.log().includes(key));
    } finally {
      srv.stop();
      mock.close();
    }
  });

  test('without email delivery, email sign-up is refused for every address alike (fail closed)', async () => {
    const srv = await startServer({ EMAIL_TRANSPORT: '' }, { operator: true });
    try {
      const utm = await utmOf(srv.call);
      const a = await srv.call('/auth/register', { method: 'POST', raw: true, body: studentBody('brand.new@student.utm.my', utm) });
      const b = await srv.call('/auth/register', { method: 'POST', raw: true, body: studentBody(OPERATOR.email, utm) });
      assert.equal(a.status, 503);
      assert.deepEqual(a, b);
      assert.deepEqual(readDb(srv).pendingRegistrations, []);
    } finally {
      srv.stop();
    }
  });
});

// ---------------------------------------------------------------------------
describe('other sessions end when the email changes', () => {
  test('the requesting session continues; every other session and refresh token stops at once', async () => {
    const srv = await startServer({}, { operator: true });
    try {
      const call = srv.call;
      const utm = await utmOf(call);
      await call('/auth/register', { method: 'POST', body: studentBody('multi@student.utm.my', utm) });
      const [a, b, c] = [(await login(call, 'multi@student.utm.my')).data, (await login(call, 'multi@student.utm.my')).data, (await login(call, 'multi@student.utm.my')).data];
      for (const s of [a, b, c]) assert.equal((await call('/auth/me', { token: s.token })).status, 200);

      const req = await call('/auth/email-change', { method: 'POST', token: a.token, body: { email: 'multi.new@student.utm.my', currentPassword: PASSWORD } });
      assert.equal(req.status, 202);
      // Nothing changes until the link is opened.
      assert.equal((await call('/auth/me', { token: b.token })).status, 200);
      const token = linkToken(outboxTexts(srv.dataDir, 'multi.new@student.utm.my').at(-1), 'confirmEmail');
      const done = await call('/auth/email-change/confirm', { method: 'POST', body: { token } });
      assert.equal(done.status, 200);
      assert.match(done.data.message, /Other devices have been signed out/);

      assert.equal((await call('/auth/me', { token: a.token })).status, 200, 'the requesting session continues');
      assert.equal((await call('/auth/me', { token: a.token })).data.user.email, 'multi.new@student.utm.my');
      for (const s of [b, c]) {
        const me = await call('/auth/me', { token: s.token });
        assert.equal(me.status, 401, 'other access tokens stop working immediately');
        assert.equal(me.data.code, 'SESSION_EXPIRED');
        assert.equal((await call('/auth/refresh', { method: 'POST', body: { refreshToken: s.refreshToken } })).status, 401, 'and their refresh tokens too');
      }
      const renewed = await call('/auth/refresh', { method: 'POST', body: { refreshToken: a.refreshToken } });
      assert.equal(renewed.status, 200, 'the requesting session can still renew');
      assert.equal(readDb(srv).users.find((u) => u.email === 'multi.new@student.utm.my').sessions.length, 1);
      assert.equal((await login(call, 'multi.new@student.utm.my')).status, 200, 'sign-in with the new address works');
    } finally {
      srv.stop();
    }
  });

  test('if the requesting session has ended, every session is closed', async () => {
    const srv = await startServer({}, { operator: true });
    try {
      const call = srv.call;
      const utm = await utmOf(call);
      await call('/auth/register', { method: 'POST', body: studentBody('solo@student.utm.my', utm) });
      const a = (await login(call, 'solo@student.utm.my')).data;
      const b = (await login(call, 'solo@student.utm.my')).data;
      await call('/auth/email-change', { method: 'POST', token: a.token, body: { email: 'solo.new@student.utm.my', currentPassword: PASSWORD } });
      await call('/auth/logout', { method: 'POST', token: a.token, body: { refreshToken: a.refreshToken } });
      const token = linkToken(outboxTexts(srv.dataDir, 'solo.new@student.utm.my').at(-1), 'confirmEmail');
      const done = await call('/auth/email-change/confirm', { method: 'POST', body: { token } });
      assert.equal(done.status, 200);
      assert.match(done.data.message, /Sign in again/);
      assert.equal((await call('/auth/me', { token: b.token })).status, 401);
      assert.deepEqual(readDb(srv).users.find((u) => u.email === 'solo.new@student.utm.my').sessions, []);
    } finally {
      srv.stop();
    }
  });
});

// ---------------------------------------------------------------------------
describe('unlinking Google needs fresh proof and never removes the last sign-in method', () => {
  let srv;
  let call;
  let jwks;
  let utm;

  before(async () => {
    jwks = await startJwks();
    srv = await startServer({ OAUTH_TEST_JWKS_URL: jwks.url }, { operator: true });
    call = srv.call;
    utm = await utmOf(call);
  });
  after(() => {
    srv?.stop();
    jwks?.close();
  });

  // A password account with Google linked.
  async function linkedAccount(email, sub) {
    await call('/auth/register', { method: 'POST', body: studentBody(email, utm) });
    const s = (await login(call, email)).data;
    const l = await call('/auth/link/google', { method: 'POST', token: s.token, body: { idToken: idToken({ sub, email }), currentPassword: PASSWORD } });
    assert.equal(l.status, 200, JSON.stringify(l.data));
    return s;
  }
  const unlink = (token, body) => call('/auth/link/google', { method: 'DELETE', token, body });
  const linkedSubjects = (email) => (readDb(srv).users.find((u) => u.email === email).authProviders || []).map((p) => p.subject);

  test('an active session alone, a wrong password, an old or someone else\'s Google sign-in are refused', async () => {
    const s = await linkedAccount('both@student.utm.my', 'g-both');
    for (const [why, body] of [
      ['session only', undefined],
      ['empty body', {}],
      ['wrong password', { currentPassword: 'wrong' }],
      ['Google sign-in from 20 minutes ago', { idToken: idToken({ sub: 'g-both', email: 'both@student.utm.my', issuedAgo: 20 * 60 }) }],
      ['another Google account', { idToken: idToken({ sub: 'g-other', email: 'other@gmail.com' }) }],
      ['token for another app', { idToken: idToken({ sub: 'g-both', email: 'both@student.utm.my', aud: 'another-app' }) }]
    ]) {
      const r = await unlink(s.token, body);
      assert.equal(r.status, 401, why);
      assert.equal(r.data.code, 'REAUTH_REQUIRED', why);
    }
    assert.equal((await unlink(undefined, { currentPassword: PASSWORD })).status, 401, 'needs a session');
    assert.deepEqual(linkedSubjects('both@student.utm.my'), ['g-both'], 'still linked');
  });

  test('the current password unlinks Google; Google then no longer signs in to the account', async () => {
    const s = (await login(call, 'both@student.utm.my')).data;
    const r = await unlink(s.token, { currentPassword: PASSWORD });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(r.data.user.linkedProviders, []);
    assert.deepEqual(linkedSubjects('both@student.utm.my'), []);
    const g = await call('/auth/oauth/google', { method: 'POST', body: { idToken: idToken({ sub: 'g-both', email: 'both@student.utm.my' }) } });
    assert.equal(g.status, 409, 'no longer linked: Google sign-in no longer opens this account');
    assert.equal(g.data.token, undefined);
    assert.equal((await login(call, 'both@student.utm.my')).status, 200, 'the password still works');
    assert.equal((await unlink(s.token, { currentPassword: PASSWORD })).status, 404, 'nothing left to unlink');
  });

  test('a fresh sign-in with the linked Google account also works', async () => {
    const s = await linkedAccount('fresh.g@student.utm.my', 'g-fresh');
    const r = await unlink(s.token, { idToken: idToken({ sub: 'g-fresh', email: 'fresh.g@student.utm.my' }) });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(linkedSubjects('fresh.g@student.utm.my'), []);
  });

  test('a Google-only account cannot unlink its only sign-in method, even with fresh proof', async () => {
    const g = (
      await call('/auth/oauth/google', {
        method: 'POST',
        body: { idToken: idToken({ sub: 'g-only', email: 'gonly@gmail.com', name: 'G Only' }), signup: true, role: 'student', institutionId: utm.id, fieldOfStudy: 'law' }
      })
    ).data;
    const r = await unlink(g.token, { idToken: idToken({ sub: 'g-only', email: 'gonly@gmail.com' }) });
    assert.equal(r.status, 400);
    assert.equal(r.data.code, 'LAST_SIGN_IN_METHOD');
    assert.deepEqual(linkedSubjects('gonly@gmail.com'), ['g-only']);
    const again = await call('/auth/oauth/google', { method: 'POST', body: { idToken: idToken({ sub: 'g-only', email: 'gonly@gmail.com' }) } });
    assert.equal(again.status, 200, 'Google sign-in still works');
  });
});
