// Stage 1B part 1: registry-bound credential verification, verified
// placeholder claims, and expiring portfolio links.
// Run: npm test   (each server uses its own throwaway data folder)
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { startServer, startJwks, idToken, OPERATOR, TEST_KEYRING_KEY } from './helpers.mjs';
import { signLegacyForTests as signVerifiableCredential } from './legacyFixture.mjs';
import { productionConfigProblems } from '../server/services/config.js';

const PASSWORD = 'password123';

// A UTM registrar (approved by the operator) and helpers shared by the suites.
async function setUpInstitution(call) {
  const op = (await call('/auth/login', { method: 'POST', body: OPERATOR })).data;
  const utm = (await call('/institutions?category=IPTA')).data.institutions.find((i) => i.acronym === 'UTM');
  const reg = await call('/auth/register', {
    method: 'POST',
    body: { role: 'admin', name: 'UTM Registrar', email: 'registrar@utm.edu.my', password: PASSWORD, institutionId: utm.id }
  });
  await call(`/admin/access-requests/${reg.data.user.id}/decision`, { method: 'POST', token: op.token, body: { decision: 'approve' } });
  const registrar = (await call('/auth/login', { method: 'POST', body: { email: 'registrar@utm.edu.my', password: PASSWORD } })).data;
  return { utm, registrar };
}

const readDb = (srv) => JSON.parse(fs.readFileSync(path.join(srv.dataDir, 'trusttrace_db.json'), 'utf8'));

function latestEmail(srv, to) {
  const dir = path.join(srv.dataDir, 'outbox');
  if (!fs.existsSync(dir)) return null;
  const mails = fs
    .readdirSync(dir)
    .sort()
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))
    .filter((m) => m.to === to);
  const mail = mails.at(-1);
  if (!mail) return null;
  const token = decodeURIComponent(mail.text.match(/claimToken=([^\s&]+)/)[1]);
  return { mail, token, count: mails.length };
}

// ---------------------------------------------------------------------------
describe('credential verification is bound to the registry', () => {
  let srv;
  let call;
  let alice;
  let bob;
  let registered; // Alice's credential as stored in the registry

  before(async () => {
    srv = await startServer({}, { operator: true });
    call = srv.call;
    const { utm, registrar } = await setUpInstitution(call);
    const reg = (name, email) =>
      call('/auth/register', { method: 'POST', body: { role: 'student', name, email, password: PASSWORD, fieldOfStudy: 'computer-science', institutionId: utm.id } });
    alice = (await reg('Alice Tan', 'alice@student.utm.my')).data;
    bob = (await reg('Bob Lim', 'bob@student.utm.my')).data;
    const issued = await call('/credentials/issue', {
      method: 'POST',
      token: registrar.token,
      body: { studentUserId: alice.user.id, achievementTitle: 'Hackathon Finalist', competencyDomain: 'Leadership', issuanceDate: '2026-03-14' }
    });
    assert.equal(issued.status, 200, JSON.stringify(issued.data));
    registered = issued.data.credential;
  });
  after(() => srv?.stop());

  const present = (vc, token) => call('/verify', { method: 'POST', token, body: { rawVcJson: vc } });
  const assertRejected = (r, status) => {
    assert.equal(r.status, 200);
    assert.equal(r.data.registry.status, status);
    assert.equal(r.data.verification.overallValid, false);
    assert.doesNotMatch(JSON.stringify(r.data.verification), /VALID & LOCKED/);
    assert.equal(r.data.candidate, null, 'no student is shown for an unregistered or altered file');
    assert.equal(r.data.credential, null);
  };
  const forge = (overrides = {}) =>
    signVerifiableCredential({
      id: 'urn:trusttrace:vc:vc-forged01',
      issuanceDate: '2026-01-01T00:00:00.000Z',
      credentialSubject: {
        id: 'did:trusttrace:student:nobody',
        name: 'Made Up Person',
        studentId: 'X0',
        achievementTitle: 'PhD in Anything',
        issuingOrganization: 'Universiti Teknologi Malaysia',
        competencyDomain: 'Leadership',
        attainedLevel: 'Expert / Mastery',
        masteryScore: 100,
        ...overrides.subject
      },
      ...overrides.top
    }).verifiableCredential;

  test('1. a fabricated credential signed with the old public default key is "Not registered in TrustTrace"', async () => {
    const r = await present(forge());
    assertRejected(r, 'not_registered');
    assert.equal(r.data.registry.label, 'Not registered in TrustTrace');
  });

  test('2. a fabricated credential with a self-consistent hash (or a borrowed registry hash) is rejected', async () => {
    const selfConsistent = forge();
    assert.ok(selfConsistent.proof.hashZ, 'the file carries its own matching hash');
    assertRejected(await present(selfConsistent), 'not_registered');
    // Borrowing a real record's id and hash while changing the content.
    const borrowed = forge({ top: { id: registered.verifiableCredential.id } });
    borrowed.proof.hashZ = registered.credentialHash;
    assertRejected(await present(borrowed), 'mismatch');
  });

  test('3. a valid signature with no registry record is not accepted', async () => {
    const copySubject = structuredClone(registered.verifiableCredential.credentialSubject);
    const resigned = signVerifiableCredential({ id: 'urn:trusttrace:vc:vc-noexist1', issuanceDate: registered.issuanceDate, credentialSubject: copySubject }).verifiableCredential;
    assertRejected(await present(resigned), 'not_registered');
  });

  test('4. an existing registered credential still verifies, and shows its real owner', async () => {
    const r = await present(registered.verifiableCredential);
    assert.equal(r.data.registry.status, 'registered');
    assert.equal(r.data.verification.overallValid, true);
    assert.equal(r.data.candidate.id, alice.user.id);
    const byLink = await call('/share-links', { method: 'POST', token: alice.token, body: { kind: 'credential', credentialId: registered.id } });
    const viaLink = await call('/verify', { method: 'POST', body: { candidateLookup: byLink.data.path } });
    assert.equal(viaLink.data.verification.overallValid, true);
    assert.equal(viaLink.data.registry.status, 'registered');
  });

  test('5. a newly issued credential is a v2 credential signed by its institution (legacy labelling: tests/stage5)', async () => {
    const r = await present(registered.verifiableCredential);
    assert.equal(r.data.signingKey.legacy, false);
    assert.equal(r.data.signingKey.version, 2);
    assert.match(r.data.signingKey.keyId, /^did:trusttrace:institution:[a-z0-9]+#key-1$/);
    assert.equal(r.data.verification.legacySigningKey, false);
    assert.equal(r.data.verification.trustBasis, 'signature-and-registry');
    assert.match(r.data.verification.steps.step5_tokenState.statusLabel, /^VALID & LOCKED/);
    assert.equal(r.data.verification.steps.step2_didResolution.keyId, r.data.signingKey.keyId);
    const proof = await call('/verify', { method: 'POST', token: alice.token, body: { credentialId: registered.id } });
    assert.equal(proof.data.verification.overallValid, true);
  });

  test('6. a modified copy of a registered credential is rejected (signed or unsigned fields)', async () => {
    const titleChanged = structuredClone(registered.verifiableCredential);
    titleChanged.credentialSubject.achievementTitle = 'Hackathon Winner';
    assertRejected(await present(titleChanged), 'mismatch');
    const descriptionChanged = structuredClone(registered.verifiableCredential);
    descriptionChanged.credentialSubject.description = 'Top of the cohort';
    assertRejected(await present(descriptionChanged), 'mismatch');
    const resignedAltered = signVerifiableCredential({
      id: registered.verifiableCredential.id,
      issuanceDate: registered.issuanceDate,
      credentialSubject: { ...registered.verifiableCredential.credentialSubject, masteryScore: 100, achievementTitle: 'Grand Champion' }
    }).verifiableCredential;
    assertRejected(await present(resignedAltered), 'mismatch');
  });

  test("7. another student's credential is never shown as the presenter's", async () => {
    const swapped = signVerifiableCredential({
      id: registered.verifiableCredential.id,
      issuanceDate: registered.issuanceDate,
      credentialSubject: { ...registered.verifiableCredential.credentialSubject, id: bob.user.did, name: 'Bob Lim' }
    }).verifiableCredential;
    assertRejected(await present(swapped, bob.token), 'mismatch');
    // An exact copy presented by Bob still names Alice as the owner.
    const exact = await present(registered.verifiableCredential, bob.token);
    assert.equal(exact.data.candidate.id, alice.user.id);
    assert.notEqual(exact.data.candidate.id, bob.user.id);
  });
});

// ---------------------------------------------------------------------------
describe('placeholder accounts are claimed only with proof of email ownership', () => {
  let srv;
  let call;
  let jwks;
  let registrar;
  const issueTo = async (email, title = 'Club President') => {
    const r = await call('/credentials/issue', {
      method: 'POST',
      token: registrar.token,
      body: { studentLookup: email, studentNameOverride: 'Pending Student', achievementTitle: title, competencyDomain: 'Leadership' }
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return r.data.credential;
  };
  const placeholder = (email) => readDb(srv).users.find((u) => u.email === email);
  const register = (email, password = 'attacker-pass-1') =>
    call('/auth/register', { method: 'POST', body: { role: 'student', name: 'Someone', email, password, fieldOfStudy: 'computer-science', university: 'UTM' } });

  before(async () => {
    jwks = await startJwks();
    srv = await startServer({ EMAIL_TRANSPORT: 'outbox', OAUTH_TEST_JWKS_URL: jwks.url }, { operator: true });
    call = srv.call;
    ({ registrar } = await setUpInstitution(call));
  });
  after(() => {
    srv?.stop();
    jwks?.close();
  });

  test('1. registering with a placeholder email does not claim it; a verification email is sent instead', async () => {
    const cred = await issueTo('claim1@student.utm.my');
    const r = await register('claim1@student.utm.my');
    assert.equal(r.status, 202);
    assert.equal(r.data.verificationRequired, true);
    assert.equal(r.data.token, undefined);
    assert.equal(r.data.user, undefined);
    const p = placeholder('claim1@student.utm.my');
    assert.equal(p.pendingClaim, true);
    assert.equal(p.passwordHash, undefined, 'the typed password is not applied');
    assert.equal(readDb(srv).credentials.find((c) => c.id === cred.id).studentUserId, p.id, 'credentials stay with the placeholder');
    assert.equal((await call('/auth/login', { method: 'POST', body: { email: 'claim1@student.utm.my', password: 'attacker-pass-1' } })).status, 401);
    const { token } = latestEmail(srv, 'claim1@student.utm.my');
    assert.ok(token.length >= 40);
    assert.ok(!JSON.stringify(r.data).includes(token), 'the token is never in an API response');
    assert.notEqual(p.claimVerification.tokenHash, token, 'only a hash of the token is stored');
    assert.ok(!srv.log().includes(token), 'the token is never logged');
  });

  test('2. an incorrect token is refused and nothing changes', async () => {
    await issueTo('claim2@student.utm.my');
    await register('claim2@student.utm.my');
    const r = await call('/auth/claim/verify', { method: 'POST', body: { email: 'claim2@student.utm.my', token: 'x'.repeat(43), password: 'new-password-1', name: 'Real Owner' } });
    assert.equal(r.status, 400);
    assert.equal(r.data.code, 'CLAIM_INVALID');
    assert.equal(r.data.token, undefined);
    assert.equal(placeholder('claim2@student.utm.my').pendingClaim, true);
  });

  test('4 + 5. the right token claims the account once; reusing it fails', async () => {
    const cred = await issueTo('claim5@student.utm.my');
    await register('claim5@student.utm.my');
    const { token } = latestEmail(srv, 'claim5@student.utm.my');
    const ok = await call('/auth/claim/verify', { method: 'POST', body: { email: 'claim5@student.utm.my', token, password: 'owner-pass-123', name: 'Real Owner' } });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.ok(ok.data.token);
    const p = placeholder('claim5@student.utm.my');
    assert.equal(ok.data.user.id, p.id);
    assert.equal(p.pendingClaim, undefined);
    assert.equal(p.claimVerification, undefined);
    assert.ok(p.emailVerifiedAt);
    const mine = (await call('/users', { token: ok.data.token })).data;
    assert.ok(mine.credentials.some((c) => c.id === cred.id), 'the credentials are now in their wallet');
    assert.equal((await call('/auth/login', { method: 'POST', body: { email: 'claim5@student.utm.my', password: 'owner-pass-123' } })).status, 200);
    const again = await call('/auth/claim/verify', { method: 'POST', body: { email: 'claim5@student.utm.my', token, password: 'another-pass-1', name: 'X' } });
    assert.equal(again.status, 400);
    assert.equal((await call('/auth/login', { method: 'POST', body: { email: 'claim5@student.utm.my', password: 'owner-pass-123' } })).status, 200, 'the reused link changed nothing');
  });

  test('five wrong attempts discard the link, so the right token stops working', async () => {
    await issueTo('claim6@student.utm.my');
    await register('claim6@student.utm.my');
    const { token } = latestEmail(srv, 'claim6@student.utm.my');
    for (let i = 0; i < 5; i++) await call('/auth/claim/verify', { method: 'POST', body: { email: 'claim6@student.utm.my', token: `wrong-${i}`, password: 'p'.repeat(10) } });
    const late = await call('/auth/claim/verify', { method: 'POST', body: { email: 'claim6@student.utm.my', token, password: 'owner-pass-123' } });
    assert.equal(late.status, 400);
    assert.equal(placeholder('claim6@student.utm.my').pendingClaim, true);
  });

  test('6. Google sign-in with a verified email claims the placeholder; an unverified one does not', async () => {
    const cred = await issueTo('g.claim@student.utm.my');
    const unverified = await call('/auth/oauth/google', { method: 'POST', body: { idToken: idToken({ sub: 'g-unverified', email: 'g.claim@student.utm.my', emailVerified: false }) } });
    assert.equal(unverified.status, 400);
    assert.equal(placeholder('g.claim@student.utm.my').pendingClaim, true);
    const r = await call('/auth/oauth/google', { method: 'POST', body: { idToken: idToken({ sub: 'g-owner', email: 'g.claim@student.utm.my' }) } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.user.id, placeholder('g.claim@student.utm.my').id);
    assert.equal(placeholder('g.claim@student.utm.my').pendingClaim, undefined);
    assert.ok((await call('/users', { token: r.data.token })).data.credentials.some((c) => c.id === cred.id));
  });

  test('7. Apple sign-in (removed in Stage 1) can no longer claim a placeholder', async () => {
    await issueTo('a.claim@student.utm.my');
    const r = await call('/auth/oauth/apple', { method: 'POST', body: { idToken: idToken({ iss: 'https://appleid.apple.com', sub: 'a-owner', email: 'a.claim@student.utm.my' }) } });
    assert.equal(r.status, 404);
    assert.equal(placeholder('a.claim@student.utm.my').pendingClaim, true, 'the placeholder stays unclaimed');
  });

  test('8. normal registration with a new email still signs in immediately', async () => {
    const r = await register('brand.new@student.utm.my', 'my-password-1');
    assert.equal(r.status, 200);
    assert.ok(r.data.token);
    assert.equal(r.data.verificationRequired, undefined);
  });
});

describe('placeholder claim: expiry, rate limits and missing email delivery', () => {
  test('3. an expired verification token is refused and the placeholder is kept', async () => {
    const srv = await startServer({ EMAIL_TRANSPORT: 'outbox', CLAIM_TOKEN_TTL_SECONDS: '1' }, { operator: true });
    try {
      const { registrar } = await setUpInstitution(srv.call);
      await srv.call('/credentials/issue', { method: 'POST', token: registrar.token, body: { studentLookup: 'late@student.utm.my', achievementTitle: 'Award', competencyDomain: 'Leadership' } });
      await srv.call('/auth/register', { method: 'POST', body: { role: 'student', name: 'Late', email: 'late@student.utm.my', password: 'password123', university: 'UTM' } });
      const { token } = latestEmail(srv, 'late@student.utm.my');
      await new Promise((r) => setTimeout(r, 1300));
      const r = await srv.call('/auth/claim/verify', { method: 'POST', body: { email: 'late@student.utm.my', token, password: 'owner-pass-123', name: 'Late' } });
      assert.equal(r.status, 410);
      assert.equal(r.data.code, 'CLAIM_EXPIRED');
      assert.equal(readDb(srv).users.find((u) => u.email === 'late@student.utm.my').pendingClaim, true);
    } finally {
      srv.stop();
    }
  });

  test('9. claim requests and verification attempts are rate-limited', async () => {
    const srv = await startServer({ EMAIL_TRANSPORT: 'outbox', RATE_LIMIT_MULTIPLIER: '1' }, { operator: true });
    try {
      const { registrar } = await setUpInstitution(srv.call);
      await srv.call('/credentials/issue', { method: 'POST', token: registrar.token, body: { studentLookup: 'busy@student.utm.my', achievementTitle: 'Award', competencyDomain: 'Leadership' } });
      let last;
      for (let i = 0; i < 4; i++) {
        last = await srv.call('/auth/register', {
          method: 'POST',
          headers: { 'X-Forwarded-For': `198.51.100.${i + 1}` },
          body: { role: 'student', name: 'Busy', email: 'busy@student.utm.my', password: 'password123', university: 'UTM' }
        });
      }
      assert.equal(last.status, 429, 'at most 3 verification emails per address per hour');
      assert.equal(latestEmail(srv, 'busy@student.utm.my').count, 3);
      for (let i = 0; i < 11; i++) {
        last = await srv.call('/auth/claim/verify', { method: 'POST', headers: { 'X-Forwarded-For': '203.0.113.9' }, body: { email: 'busy@student.utm.my', token: `guess-${i}`, password: 'p'.repeat(10) } });
      }
      assert.equal(last.status, 429);
    } finally {
      srv.stop();
    }
  });

  test('without an email transport, password sign-up cannot claim a placeholder (no silent bypass)', async () => {
    const srv = await startServer({ EMAIL_TRANSPORT: '' }, {
      operator: true,
      // A placeholder a registrar issued credentials to (email sign-up itself needs email delivery now).
      prepare: (dataDir) => {
        const file = path.join(dataDir, 'trusttrace_db.json');
        const db = JSON.parse(fs.readFileSync(file, 'utf8'));
        db.users.push({ id: 'user-nomail', name: 'Pending Student', email: 'nomail@student.utm.my', role: 'student', pendingClaim: true, accountStatus: 'verified', createdAt: new Date().toISOString() });
        fs.writeFileSync(file, JSON.stringify(db));
      }
    });
    try {
      const r = await srv.call('/auth/register', { method: 'POST', body: { role: 'student', name: 'X', email: 'nomail@student.utm.my', password: 'password123', university: 'UTM' } });
      // The same refusal every address gets without email delivery (no enumeration).
      assert.equal(r.status, 503);
      assert.equal(r.data.code, 'EMAIL_VERIFICATION_UNAVAILABLE');
      assert.equal(r.data.token, undefined);
      const p = readDb(srv).users.find((u) => u.email === 'nomail@student.utm.my');
      assert.equal(p.pendingClaim, true);
      assert.equal(p.passwordHash, undefined);
      assert.ok(!fs.existsSync(path.join(srv.dataDir, 'outbox')), 'nothing was "sent"');
    } finally {
      srv.stop();
    }
  });


  test('production refuses the development email outbox', () => {
    const base = { JWT_SECRET: 'a'.repeat(48), KEYRING_ENCRYPTION_KEY: TEST_KEYRING_KEY, MONGODB_URI: 'mongodb://x' };
    assert.deepEqual(productionConfigProblems(base), []);
    assert.match(productionConfigProblems({ ...base, EMAIL_TRANSPORT: 'outbox' }).join(' '), /EMAIL_TRANSPORT=outbox is for development only and is not allowed in production/);
  });
});

// ---------------------------------------------------------------------------
describe('portfolio share links', () => {
  test("the copy-link endpoint issues an expiring link for the student's own portfolio only", async () => {
    const srv = await startServer({}, { operator: true });
    try {
      const { utm } = await setUpInstitution(srv.call);
      const s = (
        await srv.call('/auth/register', { method: 'POST', body: { role: 'student', name: 'Share Me', email: 'share@student.utm.my', password: PASSWORD, institutionId: utm.id, studentId: 'A99SHARE1', fieldOfStudy: 'computer-science' } })
      ).data;
      const link = await srv.call('/share-links', { method: 'POST', token: s.token, body: { kind: 'portfolio', targetId: 'someone-else' } });
      assert.equal(link.status, 200);
      assert.match(link.data.path, /^\/v\/[0-9a-z]{8}$/);
      assert.notEqual(link.data.code, s.user.shareCode, 'not the permanent legacy code');
      assert.ok(!/A99SHARE1|did:/i.test(link.data.path), 'no student ID or DID in the URL');
      const days = (Date.parse(link.data.expiresAt) - Date.now()) / 86400000;
      assert.ok(days > 29.9 && days <= 30);
      const v = await srv.call('/verify', { method: 'POST', body: { candidateLookup: link.data.path } });
      assert.equal(v.data.candidate.id, s.user.id, 'the link points at the requesting student, whatever the body says');
      assert.equal(v.data.link.legacy, false);
      assert.equal((await srv.call('/share-links', { method: 'POST', body: { kind: 'portfolio' } })).status, 401);
    } finally {
      srv.stop();
    }
  });
});
