// End-to-end API tests against a real server process with a throwaway data
// folder. Run: npm test   (or npm run test:api)
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { startServer, startJwks, idToken, mintAccessToken, decodeJwt, ROOT, OPERATOR } from './helpers.mjs';

let srv;
let jwks;
let call;
let dev;
let adminToken;

const register = (body) =>
  call('/auth/register', { method: 'POST', body: { password: 'password123', university: 'UTM', fieldOfStudy: 'computer-science', role: 'student', ...body } });

before(async () => {
  jwks = await startJwks();
  srv = await startServer({ OAUTH_TEST_JWKS_URL: jwks.url }, { operator: true });
  call = srv.call;
  const unlock = await call('/auth/developer/unlock', { method: 'POST', body: { key: 'test-key' } });
  dev = unlock.data.developerToken;
  // Registrars only act within their own institution. The seeded demo
  // registrar's fictional institution isn't in the registry, so the Platform
  // Operator links it to UTM (where the test students register), exactly as
  // they would resolve an unmatched account after the migration.
  const operatorToken = (await call('/auth/login', { method: 'POST', body: OPERATOR })).data.token;
  const utm = (await call('/institutions?category=IPTA')).data.institutions.find((i) => i.acronym === 'UTM');
  const linked = await call('/operator/users/demo-admin-registrar/institution', { method: 'POST', token: operatorToken, body: { institutionId: utm.id } });
  assert.equal(linked.status, 200, JSON.stringify(linked.data));
  adminToken = (await call('/auth/demo-login', { method: 'POST', body: { userId: 'demo-admin-registrar' }, dev })).data.token;
});

after(() => {
  srv?.stop();
  jwks?.close();
});

// ---------------------------------------------------------------------------
describe('sessions', () => {
  test('sign-in returns a 30-minute access token and a refresh token', async () => {
    const r = await register({ name: 'Sam Lee', email: 'sam@student.utm.my' });
    assert.equal(r.status, 200);
    const p = decodeJwt(r.data.token);
    assert.equal(p.exp - p.iat, 1800);
    assert.equal(r.data.expiresIn, 1800);
    assert.ok(p.sid);
    assert.match(r.data.refreshToken, /^rt1\./);
    assert.ok(!('sessions' in r.data.user), 'sessions must never be sent to the client');
  });

  test('refresh rotates the token; the old one survives a short grace window (two tabs)', async () => {
    const login = await call('/auth/login', { method: 'POST', body: { email: 'sam@student.utm.my', password: 'password123' } });
    const first = await call('/auth/refresh', { method: 'POST', body: { refreshToken: login.data.refreshToken } });
    assert.equal(first.status, 200);
    assert.notEqual(first.data.refreshToken, login.data.refreshToken);
    const second = await call('/auth/refresh', { method: 'POST', body: { refreshToken: login.data.refreshToken } });
    assert.equal(second.status, 200);
  });

  test('expired or forged tokens get 401 SESSION_EXPIRED (never a silent anonymous view)', async () => {
    const login = await call('/auth/login', { method: 'POST', body: { email: 'sam@student.utm.my', password: 'password123' } });
    const { id, sid } = decodeJwt(login.data.token);
    const expired = mintAccessToken({ id, role: 'student', sid, iat: 1000, exp: 2000 });
    for (const p of ['/auth/me', '/users']) {
      const r = await call(p, { token: expired });
      assert.equal(r.status, 401, p);
      assert.equal(r.data.code, 'SESSION_EXPIRED', p);
    }
    const forged = await call('/auth/refresh', { method: 'POST', body: { refreshToken: `rt1.${Buffer.from(id).toString('base64url')}.x.y` } });
    assert.equal(forged.status, 401);
    assert.equal((await call('/users')).data.me, null, 'no token is still a valid public view');
  });

  test('wrong password is a plain 401 (not SESSION_EXPIRED, so clients do not try to refresh)', async () => {
    const r = await call('/auth/login', { method: 'POST', body: { email: 'sam@student.utm.my', password: 'nope-nope' } });
    assert.equal(r.status, 401);
    assert.notEqual(r.data.code, 'SESSION_EXPIRED');
  });

  test('logout kills that session; password change signs out other devices only', async () => {
    const a = await call('/auth/login', { method: 'POST', body: { email: 'sam@student.utm.my', password: 'password123' } });
    const b = await call('/auth/login', { method: 'POST', body: { email: 'sam@student.utm.my', password: 'password123' } });
    await call('/auth/logout', { method: 'POST', token: a.data.token, body: { refreshToken: a.data.refreshToken } });
    assert.equal((await call('/auth/me', { token: a.data.token })).status, 401);
    assert.equal((await call('/auth/refresh', { method: 'POST', body: { refreshToken: a.data.refreshToken } })).status, 401);
    assert.equal((await call('/auth/me', { token: b.data.token })).status, 200);

    const c = await call('/auth/login', { method: 'POST', body: { email: 'sam@student.utm.my', password: 'password123' } });
    const pw = await call('/auth/password', { method: 'PUT', token: c.data.token, body: { currentPassword: 'password123', newPassword: 'newpass456' } });
    assert.equal(pw.status, 200);
    assert.equal((await call('/auth/me', { token: b.data.token })).status, 401);
    assert.equal((await call('/auth/me', { token: c.data.token })).status, 200);
  });
});

// ---------------------------------------------------------------------------
describe('roles and approval', () => {
  test('recruiter with a personal email needs an ID and starts pending', async () => {
    const none = await register({ role: 'recruiter', name: 'Rina Tan', email: 'rina@gmail.com', companyName: 'Acme' });
    assert.equal(none.status, 400);
    const png = `data:image/png;base64,${fs.readFileSync(path.join(ROOT, 'public/icon-192.png')).toString('base64')}`;
    const ok = await register({ role: 'recruiter', name: 'Rina Tan', email: 'rina@gmail.com', companyName: 'Acme', verificationProof: { dataUrl: png, fileName: 'id.png' } });
    assert.equal(ok.data.user.accountStatus, 'pending_verification');
    const blocked = await call(`/recruiter/${ok.data.user.id}/shortlist`, { token: ok.data.token });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.data.code, 'ACCOUNT_PENDING');
  });

  test('demo accounts are locked without developer mode', async () => {
    const r = await call('/auth/demo-login', { method: 'POST', body: { role: 'admin' } });
    assert.equal(r.status, 403);
  });
});

// ---------------------------------------------------------------------------
describe('profile & settings', () => {
  const me = async (token) => (await call('/auth/me', { token })).data.user;
  const onDisk = (id) => JSON.parse(fs.readFileSync(path.join(srv.dataDir, 'trusttrace_db.json'), 'utf8')).users.find((u) => u.id === id);

  test('a student saves their profile; it is returned, persisted to disk, and copied onto credentials', async () => {
    const r = await register({ name: 'Profile Student', email: 'profile.student@student.utm.my' });
    const { token, user } = r.data;
    const save = await call(`/auth/profile/${user.id}`, {
      method: 'PUT',
      token,
      body: { name: '  Profile Student Two ', headline: 'CS @ UTM', bio: 'Hello', location: 'Johor', university: 'UTM', program: 'BSc CS', fieldOfStudy: 'computer-science', companyName: '', jobTitle: '' }
    });
    assert.equal(save.status, 200, JSON.stringify(save.data));
    assert.equal(save.data.user.name, 'Profile Student Two');
    assert.equal((await me(token)).location, 'Johor');
    assert.equal(onDisk(user.id).bio, 'Hello');
  });

  test('fields that belong to another role are ignored; bad values are refused without changing anything', async () => {
    const { token, user } = (await register({ name: 'Strict Student', email: 'strict@student.utm.my' })).data;
    await call(`/auth/profile/${user.id}`, { method: 'PUT', token, body: { companyName: 'Evil Corp', jobTitle: 'CEO', departmentRole: 'Registrar', role: 'admin', accountStatus: 'verified' } });
    const after1 = await me(token);
    assert.notEqual(after1.companyName, 'Evil Corp');
    assert.notEqual(after1.jobTitle, 'CEO');
    assert.notEqual(after1.departmentRole, 'Registrar');
    assert.equal(after1.role, 'student');

    const empty = await call(`/auth/profile/${user.id}`, { method: 'PUT', token, body: { name: '   ', headline: 'should not stick' } });
    assert.equal(empty.status, 400);
    const notText = await call(`/auth/profile/${user.id}`, { method: 'PUT', token, body: { bio: { $gt: '' } } });
    assert.equal(notText.status, 400);
    const tooLong = await call(`/auth/profile/${user.id}`, { method: 'PUT', token, body: { bio: 'x'.repeat(601) } });
    assert.equal(tooLong.status, 400);
    const after2 = await me(token);
    assert.equal(after2.name, 'Strict Student');
    assert.notEqual(after2.headline, 'should not stick');
  });

  test('a recruiter edits company details; nobody but the owner or a registrar can edit a profile', async () => {
    const rec = (await call('/auth/demo-login', { method: 'POST', body: { userId: 'demo-recruiter-global' }, dev })).data;
    const save = await call(`/auth/profile/${rec.user.id}`, { method: 'PUT', token: rec.token, body: { companyName: 'Acme Hiring', jobTitle: 'Talent Lead', university: 'should be ignored' } });
    assert.equal(save.status, 200, JSON.stringify(save.data));
    assert.equal(save.data.user.companyName, 'Acme Hiring');
    assert.equal(save.data.user.university, rec.user.university);

    const victim = (await register({ name: 'Victim Student', email: 'victim@student.utm.my' })).data.user;
    const denied = await call(`/auth/profile/${victim.id}`, { method: 'PUT', token: rec.token, body: { name: 'Hacked' } });
    assert.equal(denied.status, 403);
    const anon = await call(`/auth/profile/${victim.id}`, { method: 'PUT', body: { name: 'Hacked' } });
    assert.equal(anon.status, 401);

    const byAdmin = await call(`/auth/profile/${victim.id}`, { method: 'PUT', token: adminToken, body: { name: 'Victim Corrected' } });
    assert.equal(byAdmin.status, 200);
    assert.equal(byAdmin.data.user.seedPhrase, undefined, 'a registrar must not receive the student\'s wallet secrets');
  });

  test('a registrar edits their own institution details', async () => {
    const admin = await me(adminToken);
    const save = await call(`/auth/profile/${admin.id}`, { method: 'PUT', token: adminToken, body: { departmentRole: 'Academic Registry', university: 'UTM', companyName: 'ignored' } });
    assert.equal(save.status, 200, JSON.stringify(save.data));
    assert.equal(save.data.user.departmentRole, 'Academic Registry');
    assert.notEqual(save.data.user.companyName, 'ignored');
  });
});

// ---------------------------------------------------------------------------
describe('Google sign-in', () => {
  test('providers endpoint reports configuration (and setup hints outside production)', async () => {
    const r = await call('/auth/providers');
    assert.equal(r.data.google.enabled, true);
    assert.equal(r.data.apple, undefined, 'Apple sign-in was removed');
    assert.equal(r.data.setupHints, true);
  });

  test('a new Google user is asked to onboard first — no account, no role guessed', async () => {
    const t = idToken({ sub: 'g-100', email: 'newbie@gmail.com', name: 'New Bie' });
    const r = await call('/auth/oauth/google', { method: 'POST', body: { idToken: t } });
    assert.equal(r.status, 200);
    assert.equal(r.data.needsOnboarding, true);
    assert.equal(r.data.token, undefined);
    assert.equal(r.data.profile.email, 'newbie@gmail.com');
  });

  test('sign-up with Google as a student creates a verified student; next time it just signs in', async () => {
    const t = idToken({ sub: 'g-100', email: 'newbie@gmail.com', name: 'New Bie' });
    const r = await call('/auth/oauth/google', { method: 'POST', body: { idToken: t, signup: true, role: 'student', university: 'UTM', fieldOfStudy: 'computer-science' } });
    assert.equal(r.status, 200);
    assert.equal(r.data.user.role, 'student');
    assert.equal(r.data.user.accountStatus, 'verified');
    assert.deepEqual(r.data.user.linkedProviders, ['google']);
    assert.ok(r.data.refreshToken);
    const again = await call('/auth/oauth/google', { method: 'POST', body: { idToken: idToken({ sub: 'g-100', email: 'newbie@gmail.com' }) } });
    assert.equal(again.data.user.id, r.data.user.id);
  });

  test('choosing registrar/admin via Google still requires approval', async () => {
    const t = idToken({ sub: 'g-200', email: 'staff@gmail.com', name: 'Staff Person' });
    const noProof = await call('/auth/oauth/google', { method: 'POST', body: { idToken: t, signup: true, role: 'admin', university: 'UTM' } });
    assert.equal(noProof.status, 400, 'personal email + no ID is refused, as with email sign-up');
    const uni = await call('/auth/oauth/google', {
      method: 'POST',
      body: { idToken: idToken({ sub: 'g-201', email: 'lee@utm.edu.my', name: 'Dr Lee' }), signup: true, role: 'admin', university: 'UTM' }
    });
    assert.equal(uni.data.user.accountStatus, 'pending_verification');
    assert.equal((await call('/admin/access-requests', { token: uni.data.token })).status, 403);
  });

  test('Google cannot take over an existing email/password account (LINK_REQUIRED)', async () => {
    await register({ name: 'Victim Person', email: 'victim@gmail.com' });
    const r = await call('/auth/oauth/google', { method: 'POST', body: { idToken: idToken({ sub: 'g-evil', email: 'victim@gmail.com' }) } });
    assert.equal(r.status, 409);
    assert.equal(r.data.code, 'LINK_REQUIRED');
  });

  test('the owner can link Google from inside the account, then sign in with it', async () => {
    const login = await call('/auth/login', { method: 'POST', body: { email: 'victim@gmail.com', password: 'password123' } });
    const noPassword = await call('/auth/link/google', { method: 'POST', token: login.data.token, body: { idToken: idToken({ sub: 'g-victim', email: 'victim@gmail.com' }) } });
    assert.equal(noPassword.status, 401, 'linking needs the current password too');
    assert.equal(noPassword.data.code, 'REAUTH_REQUIRED');
    const link = await call('/auth/link/google', { method: 'POST', token: login.data.token, body: { idToken: idToken({ sub: 'g-victim', email: 'victim@gmail.com' }), currentPassword: 'password123' } });
    assert.equal(link.status, 200);
    assert.deepEqual(link.data.user.linkedProviders, ['google']);
    const signin = await call('/auth/oauth/google', { method: 'POST', body: { idToken: idToken({ sub: 'g-victim', email: 'victim@gmail.com' }) } });
    assert.equal(signin.data.user.id, login.data.user.id);
    const steal = await call('/auth/link/google', {
      method: 'POST',
      token: (await call('/auth/login', { method: 'POST', body: { email: 'sam@student.utm.my', password: 'newpass456' } })).data.token,
      body: { idToken: idToken({ sub: 'g-victim', email: 'victim@gmail.com' }), currentPassword: 'newpass456' }
    });
    assert.equal(steal.status, 409, 'a Google account can only be linked to one TrustTrace account');
  });

  test('tokens with the wrong audience, expired, or unverified email are refused', async () => {
    const wrongAud = await call('/auth/oauth/google', { method: 'POST', body: { idToken: idToken({ sub: 'g-x', email: 'x@gmail.com', aud: 'someone-elses-app' }) } });
    assert.equal(wrongAud.status, 401);
    const expired = await call('/auth/oauth/google', { method: 'POST', body: { idToken: idToken({ sub: 'g-x', email: 'x@gmail.com', expIn: -600 }) } });
    assert.equal(expired.status, 401);
    const unverified = await call('/auth/oauth/google', { method: 'POST', body: { idToken: idToken({ sub: 'g-x', email: 'x@gmail.com', emailVerified: false }) } });
    assert.equal(unverified.status, 400);
    const tampered = idToken({ sub: 'g-x', email: 'x@gmail.com' }).replace(/\.[^.]+$/, '.AAAA');
    assert.equal((await call('/auth/oauth/google', { method: 'POST', body: { idToken: tampered } })).status, 401);
  });

  test('Apple sign-in is gone: its routes 404 and Apple-issued tokens are refused', async () => {
    const t = idToken({ iss: 'https://appleid.apple.com', sub: 'a-1', email: 'abc123@privaterelay.appleid.com' });
    const body = { idToken: t, signup: true, role: 'student', name: 'Apple User', university: 'UM', fieldOfStudy: 'law' };
    assert.equal((await call('/auth/oauth/apple', { method: 'POST', body })).status, 404);
    assert.equal((await call('/auth/oauth/apple/callback', { method: 'POST', body: { id_token: t } })).status, 404);
    const login = await call('/auth/login', { method: 'POST', body: { email: 'victim@gmail.com', password: 'password123' } });
    assert.equal((await call('/auth/link/apple', { method: 'POST', token: login.data.token, body: { idToken: t } })).status, 404);
    // Even on the Google route, a token from another issuer is refused.
    const viaGoogle = await call('/auth/oauth/google', { method: 'POST', body });
    assert.equal(viaGoogle.status, 401);
    assert.match(viaGoogle.data.error, /issuer/i);
  });
});

// ---------------------------------------------------------------------------
// Scanner tests need text positions (macOS Vision helper or Cloud Vision).
const ocrAvailable = (process.platform === 'darwin' && fs.existsSync(path.join(ROOT, 'server/ocr/vision_layout'))) || Boolean(process.env.GOOGLE_VISION_API_KEY);

describe('certificates and QR links', { skip: !ocrAvailable && 'no layout OCR on this machine' }, () => {
  let samples;
  let student;
  let other;
  const upload = (token, file, extra = {}) =>
    call('/certificates/verify-upload', {
      method: 'POST',
      token,
      body: {
        fileBase64: `data:image/jpeg;base64,${fs.readFileSync(path.join(samples, file)).toString('base64')}`,
        fileName: file,
        mimeType: file.endsWith('.png') ? 'image/png' : 'image/jpeg',
        ...extra
      }
    });

  before(async () => {
    const { generateDataset } = await import('../scripts/scanner-eval/generate.mjs');
    samples = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-samples-'));
    await generateDataset(samples);
    student = (await register({ name: 'Nur Aisyah Binti Rahman', email: 'aisyah@student.utm.my' })).data;
    other = (await register({ name: 'Priya Devi Ramasamy', email: 'priya@student.utm.my' })).data;
  });
  after(() => fs.rmSync(samples, { recursive: true, force: true }));

  let credential;
  test('genuine certificate → verified → minted, with fields auto-filled', async () => {
    const scan = await upload(student.token, 'hackathon_genuine.jpg');
    assert.equal(scan.status, 200);
    assert.equal(scan.data.forensics.outcome, 'verified', scan.data.forensics.verdict);
    assert.equal(scan.data.extracted.achievementTitle, 'UTM Digital Innovation Hackathon 2025');
    assert.equal(scan.data.extracted.issuanceDate, '2025-03-14');
    assert.equal(scan.data.extracted.achievementResult, '1st Place');
    assert.ok(scan.data.scanToken);
    const issued = await call('/credentials/issue', { method: 'POST', token: student.token, body: { ...scan.data.extracted, scanToken: scan.data.scanToken } });
    assert.equal(issued.status, 200, issued.data.error);
    assert.equal(issued.data.credential.state, 'Locked');
    credential = issued.data.credential;
  });

  test('the same file cannot be added twice or by another student', async () => {
    const again = await upload(student.token, 'hackathon_genuine.jpg');
    const dup = await call('/credentials/issue', { method: 'POST', token: student.token, body: { ...again.data.extracted, scanToken: again.data.scanToken } });
    assert.equal(dup.status, 409);
    const theirs = await upload(other.token, 'hackathon_genuine.jpg');
    assert.equal(theirs.data.forensics.outcome, 'rejected');
  });

  test('changing the auto-detected title after the scan sends it to the registrar', async () => {
    // The PNG export of the student's own certificate (a different file from the minted JPEG).
    const own = await upload(student.token, 'hackathon_genuine.png');
    assert.equal(own.data.forensics.outcome, 'verified', own.data.forensics.verdict);
    const body = { ...own.data.extracted, achievementTitle: 'National Robotics Championship 2025', scanToken: own.data.scanToken };
    const r = await call('/credentials/issue', { method: 'POST', token: student.token, body });
    assert.equal(r.status, 200, r.data.error);
    assert.equal(r.data.credential.state, 'Draft');
    assert.match(r.data.message, /registrar/);
    assert.ok(r.data.credential.aiForensics.editedAfterScan.length);
  });

  test('a pasted name is caught and sent to the registrar (image analysis is evidence, not proof)', async () => {
    // In the synthetic set the forger pastes their own name (Lim Wei Jie) onto someone else's certificate.
    // Stage 3: signs of editing found by image analysis never reject on their own.
    const forger = (await register({ name: 'Lim Wei Jie', email: 'weijie@student.utm.my' })).data;
    const scan = await upload(forger.token, 'ribbons_forged_name_resaved.jpg');
    assert.equal(scan.data.forensics.outcome, 'review', scan.data.forensics.verdict);
    const tamper = scan.data.forensics.gates.find((g) => g.id === 'gate_tamper');
    assert.equal(tamper.status, 'warn');
    assert.equal(tamper.requiresHumanReview, true);
    assert.match(tamper.detail, /not proof/);
    assert.ok(!/fraud|forged/i.test(tamper.statusLabel), tamper.statusLabel);
    const r = await call('/credentials/issue', { method: 'POST', token: forger.token, body: { ...scan.data.extracted, scanToken: scan.data.scanToken } });
    assert.equal(r.status, 200);
    assert.equal(r.data.credential.state, 'Draft', 'not minted: a registrar decides');
  });

  test('an unreadable upload is "unable to verify" and goes to the registrar, not minted', async () => {
    const scan = await upload(student.token, 'hackathon_blurry.jpg');
    assert.equal(scan.data.forensics.outcome, 'inconclusive');
    const r = await call('/credentials/issue', {
      method: 'POST',
      token: student.token,
      body: { achievementTitle: 'UTM Digital Innovation Hackathon 2025', competencyDomain: scan.data.extracted.competencyDomain, issuanceDate: '2025-03-14', scanToken: scan.data.scanToken }
    });
    assert.equal(r.data.credential.state, 'Draft');
  });

  test('scan tokens are tamper-proof and survive server-side restarts (no memory cache)', async () => {
    const scan = await upload(student.token, 'swoosh_genuine.jpg');
    const [body, sig] = scan.data.scanToken.split('.');
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    payload.p.forensics.outcome = 'verified';
    payload.p.forensics.passed = true;
    const forged = `${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${sig}`;
    const r = await call('/credentials/issue', { method: 'POST', token: student.token, body: { ...scan.data.extracted, scanToken: forged } });
    assert.equal(r.status, 410);
    assert.equal(r.data.code, 'SCAN_EXPIRED');
  });

  test('missing file gives a clear 400', async () => {
    const r = await call('/certificates/verify-upload', { method: 'POST', token: student.token, body: {} });
    assert.equal(r.status, 400);
  });

  test('short QR links resolve (any case, dashes ok); private and unknown links do not', async () => {
    // Expiring share links, as the QR screen creates them.
    const portfolio = await call('/share-links', { method: 'POST', token: student.token, body: { kind: 'portfolio' } });
    assert.match(portfolio.data.code, /^[0-9a-z]{8}$/);
    const ok = await call('/verify', { method: 'POST', body: { candidateLookup: `https://trusttrace.example/v/${portfolio.data.code}` } });
    assert.equal(ok.data.candidate.id, student.user.id);
    assert.ok(ok.data.candidateCredentials[0].verifiableCredential.proof.proofValue, 'signed data is returned for local signature checks');
    const credLink = await call('/share-links', { method: 'POST', token: student.token, body: { kind: 'credential', credentialId: credential.id } });
    credential.linkCode = credLink.data.code;
    const code = credLink.data.code.toUpperCase();
    const dashed = await call('/verify', { method: 'POST', body: { candidateLookup: `${code.slice(0, 4)}-${code.slice(4)}` } });
    assert.equal(dashed.data.credential.id, credential.id);
    assert.equal((await call('/verify', { method: 'POST', body: { candidateLookup: 'https://x/v/zzzzzzzz' } })).status, 404);
    // The old permanent code derived from the record id no longer works.
    const old = await call('/verify', { method: 'POST', body: { candidateLookup: `https://x/v/${credential.shareCode}` } });
    assert.equal(old.status, 410);
    assert.equal(old.data.code, 'LEGACY_LINK_UNSUPPORTED');

    await call(`/credentials/${credential.id}/privacy`, { method: 'PATCH', token: student.token, body: { isPublic: false } });
    assert.equal((await call('/verify', { method: 'POST', body: { candidateLookup: `https://x/v/${credential.linkCode}` } })).status, 404);
    assert.equal((await call('/verify', { method: 'POST', body: { credentialId: credential.id } })).status, 401, 'anonymous visitors cannot look credentials up by ID');
    const recruiterToken = (await call('/auth/demo-login', { method: 'POST', body: { userId: 'demo-recruiter-global' }, dev })).data.token;
    assert.equal((await call('/verify', { method: 'POST', token: recruiterToken, body: { credentialId: credential.id } })).status, 404, 'private credentials are hidden from ID lookups too');
    assert.equal((await call('/verify', { method: 'POST', token: student.token, body: { credentialId: credential.id } })).status, 200, 'the owner can still look it up');
    await call(`/credentials/${credential.id}/privacy`, { method: 'PATCH', token: student.token, body: { isPublic: true } });
  });

  test('revoked credentials are still shown — marked revoked — via their link', async () => {
    await call(`/credentials/${credential.id}/revoke`, { method: 'POST', token: adminToken, body: { reason: 'test' } });
    const r = await call('/verify', { method: 'POST', body: { candidateLookup: credential.linkCode } });
    assert.equal(r.status, 200);
    assert.equal(r.data.credential.state, 'Revoked');
  });
});
