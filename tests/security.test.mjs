// Stage 1A security regression tests: access levels, institution scoping,
// Platform Operator workflow, wallet-login removal, production start-up
// safety, rate limits, CORS and the QR-link transition.
// Run: npm test   (each server uses its own throwaway data folder)
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { startServer, startServerExpectingExit, createOperator, OPERATOR } from './helpers.mjs';
import { signLegacyForTests as signVerifiableCredential } from './legacyFixture.mjs';

const PASSWORD = 'password123';
const SECRET_KEYS = ['privateKeyHex', 'seedPhrase', 'passwordHash', 'sessions', 'verificationProof'];

// The pre-Stage-1A wallet "private key": sha256(sha256(email:id:trusttrace)).
const derivedWalletKey = (email, id) => {
  const h = crypto.createHash('sha256').update(`${email}:${id}:trusttrace`).digest();
  return '0x' + crypto.createHash('sha256').update(h).digest('hex');
};

function findKeysDeep(value, keys, found = new Set()) {
  if (Array.isArray(value)) value.forEach((v) => findKeysDeep(v, keys, found));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (keys.includes(k) && v !== undefined && v !== null && v !== '') found.add(k);
      findKeysDeep(v, keys, found);
    }
  }
  return [...found];
}

// ---------------------------------------------------------------------------
describe('access levels, institutions and the Platform Operator', () => {
  let srv;
  let call;
  let op;
  let inst = {};
  const accounts = {};

  const login = async (email, password = PASSWORD) => (await call('/auth/login', { method: 'POST', body: { email, password } })).data;
  const registerStudent = async (name, email, institutionId, extra = {}) =>
    (await call('/auth/register', { method: 'POST', body: { role: 'student', name, email, password: PASSWORD, fieldOfStudy: 'computer-science', institutionId, ...extra } })).data;

  before(async () => {
    srv = await startServer({}, { operator: true });
    call = srv.call;
    op = await login(OPERATOR.email, OPERATOR.password);
    assert.ok(op.token, 'operator can sign in');
    const ipta = (await call('/institutions?category=IPTA')).data.institutions;
    inst.utm = ipta.find((i) => i.acronym === 'UTM');
    inst.um = ipta.find((i) => i.acronym === 'UM');

    // A first registrar for UTM and one for UM, approved by the Platform Operator.
    for (const [key, email, institution] of [
      ['regUtm', 'registrar@utm.edu.my', inst.utm],
      ['regUm', 'registrar@um.edu.my', inst.um]
    ]) {
      const r = await call('/auth/register', {
        method: 'POST',
        body: { role: 'admin', name: `Registrar ${key}`, email, password: PASSWORD, institutionId: institution.id, departmentRole: 'Registry' }
      });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      assert.equal(r.data.user.accountStatus, 'pending_verification');
      const d = await call(`/admin/access-requests/${r.data.user.id}/decision`, { method: 'POST', token: op.token, body: { decision: 'approve' } });
      assert.equal(d.status, 200, JSON.stringify(d.data));
      accounts[key] = await login(email);
    }
    accounts.alice = await registerStudent('Alice Tan', 'alice@student.utm.my', inst.utm.id, { studentId: 'A21EC0001' });
    accounts.bob = await registerStudent('Bob Lim', 'bob@student.utm.my', inst.utm.id, { studentId: 'A21EC0002' });
    accounts.chen = await registerStudent('Chen Wei', 'chen@siswa.um.edu.my', inst.um.id, { studentId: 'U2100123' });

    // A recruiter approved by the Platform Operator (the only one who may, since Stage 1).
    const rec = await call('/auth/register', {
      method: 'POST',
      body: { role: 'recruiter', name: 'Rita Recruiter', email: 'rita@acme-hiring.com', password: PASSWORD, companyName: 'Acme Hiring' }
    });
    const recDecision = await call(`/admin/access-requests/${rec.data.user.id}/decision`, { method: 'POST', token: op.token, body: { decision: 'approve' } });
    assert.equal(recDecision.status, 200, JSON.stringify(recDecision.data));
    accounts.rita = await login('rita@acme-hiring.com');
    // A recruiter still waiting for approval.
    accounts.pendingRec = (
      await call('/auth/register', { method: 'POST', body: { role: 'recruiter', name: 'Pat Pending', email: 'pat@other-hiring.com', password: PASSWORD, companyName: 'Other' } })
    ).data;

    // UTM's registrar issues Alice a credential; UM's registrar issues Chen one.
    for (const [reg, student, title] of [
      ['regUtm', 'alice', 'Hackathon Finalist'],
      ['regUm', 'chen', 'Debate Champion']
    ]) {
      const r = await call('/credentials/issue', {
        method: 'POST',
        token: accounts[reg].token,
        body: { studentUserId: accounts[student].user.id, achievementTitle: title, competencyDomain: 'Leadership', issuanceDate: '2026-01-15' }
      });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      accounts[student].credential = r.data.credential;
    }
  });
  after(() => srv?.stop());

  // 1
  test('anonymous visitors cannot retrieve the user list', async () => {
    const r = await call('/users');
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.students, []);
    assert.deepEqual(r.data.allUsers, []);
    assert.deepEqual(r.data.credentials, []);
    assert.equal(r.data.me, null);
    const text = JSON.stringify(r.data);
    for (const email of ['alice@student.utm.my', 'registrar@utm.edu.my', 'rita@acme-hiring.com']) assert.ok(!text.includes(email), `${email} leaked`);
    assert.deepEqual((await call('/status')).data.txLogs, [], 'ledger entries (wallet addresses) are not public');
  });

  test('pending accounts and students do not get other people’s records', async () => {
    const pending = (await call('/users', { token: accounts.pendingRec.token })).data;
    assert.deepEqual(pending.students, []);
    const student = (await call('/users', { token: accounts.alice.token })).data;
    assert.deepEqual(student.students, []);
    assert.ok(student.credentials.every((c) => c.studentUserId === accounts.alice.user.id));
  });

  // 2
  test('public verification of a shared link does not expose email, student ID or scanner findings', async () => {
    const link = await call('/share-links', { method: 'POST', token: accounts.alice.token, body: { kind: 'portfolio' } });
    assert.equal(link.status, 200, JSON.stringify(link.data));
    const v = await call('/verify', { method: 'POST', body: { candidateLookup: `https://trusttrace.example${link.data.path}` } });
    assert.equal(v.status, 200, JSON.stringify(v.data));
    assert.equal(v.data.candidate.name, 'Alice Tan');
    assert.equal(v.data.candidate.email, undefined);
    assert.equal(v.data.candidate.studentId, undefined);
    assert.equal(v.data.candidate.walletAddress, undefined);
    for (const c of v.data.candidateCredentials) {
      assert.equal(c.aiForensics, undefined);
      assert.equal(c.fileHash, undefined);
      assert.equal(c.studentId, undefined);
    }
    assert.ok(!JSON.stringify(v.data).includes('alice@student.utm.my'));
    const vc = v.data.candidateCredentials[0].verifiableCredential;
    assert.ok(vc.proof.proofValue, 'signed data is still returned for on-device checks');
    // Stage 5: the signed subject is pseudonymous — no name, student ID or holder DID.
    assert.match(vc.credentialSubject.id, /^did:trusttrace:subject:[a-f0-9]{32}$/);
    assert.notEqual(vc.credentialSubject.id, accounts.alice.user.did);
    assert.ok(!JSON.stringify(vc).includes('Alice') && !JSON.stringify(vc).includes('A21EC0001'));
    assert.equal(v.data.candidate.did, undefined, 'the holder DID is not given out');
  });

  test('anonymous visitors cannot look students up by DID, student ID or credential ID', async () => {
    for (const lookup of [accounts.alice.user.did, 'A21EC0001', accounts.alice.credential.id]) {
      const r = await call('/verify', { method: 'POST', body: { candidateLookup: lookup } });
      assert.equal(r.status, 401, lookup);
    }
    const asRecruiter = await call('/verify', { method: 'POST', token: accounts.rita.token, body: { candidateLookup: 'A21EC0001' } });
    assert.equal(asRecruiter.status, 200);
    assert.equal(asRecruiter.data.candidate.email, undefined, 'recruiters do not get the email either');
  });

  // 3
  test('wallet recovery cannot sign anyone in', async () => {
    for (const who of ['alice', 'regUtm']) {
      const u = accounts[who].user;
      const r = await call('/wallet/recover', { method: 'POST', body: { recoveryInput: derivedWalletKey(u.email, u.studentId) } });
      assert.equal(r.status, 410);
      assert.equal(r.data.token, undefined);
      assert.equal(r.data.refreshToken, undefined);
    }
  });

  // 4
  test('private keys, recovery phrases and password hashes are never returned', async () => {
    const responses = [
      accounts.alice,
      await login('alice@student.utm.my'),
      (await call('/auth/me', { token: accounts.alice.token })).data,
      (await call('/users', { token: accounts.alice.token })).data,
      (await call('/users', { token: accounts.regUtm.token })).data,
      (await call('/auth/refresh', { method: 'POST', body: { refreshToken: accounts.bob.refreshToken } })).data
    ];
    for (const r of responses) assert.deepEqual(findKeysDeep(r, SECRET_KEYS), []);
    const stored = JSON.parse(fs.readFileSync(path.join(srv.dataDir, 'trusttrace_db.json'), 'utf8')).users.find((u) => u.id === accounts.alice.user.id);
    assert.equal(stored.privateKeyHex, undefined, 'new accounts no longer store a wallet private key');
    assert.equal(stored.seedPhrase, undefined);
  });

  // 5
  test('recruiter search requires an approved recruiter account', async () => {
    assert.equal((await call('/recruiter/search')).status, 401);
    assert.equal((await call('/recruiter/search', { token: accounts.alice.token })).status, 403);
    assert.equal((await call('/recruiter/search', { token: accounts.regUtm.token })).status, 403);
    const pending = await call('/recruiter/search', { token: accounts.pendingRec.token });
    assert.equal(pending.status, 403);
    assert.equal(pending.data.code, 'ACCOUNT_PENDING');
    assert.equal((await call('/recruiter/search', { token: accounts.rita.token })).status, 200);
  });

  // 6 + 7
  test('search respects the visibility setting and returns only recruiter-level fields', async () => {
    await call(`/users/${accounts.bob.user.id}/talent-visibility`, { method: 'PATCH', token: accounts.bob.token, body: { visibleInTalentSearch: false } });
    const r = await call('/recruiter/search?q=', { token: accounts.rita.token });
    const ids = r.data.students.map((s) => s.id);
    assert.ok(ids.includes(accounts.alice.user.id));
    assert.ok(!ids.includes(accounts.bob.user.id), 'students who opted out are excluded');
    for (const s of r.data.students) {
      for (const k of ['email', 'studentId', 'walletAddress', 'publicKeyHex', 'authProviders']) assert.equal(s[k], undefined, k);
    }
    for (const c of r.data.credentials) assert.equal(c.aiForensics, undefined);
    assert.deepEqual(findKeysDeep(r.data, SECRET_KEYS), []);
    const byName = await call('/recruiter/search?q=alice', { token: accounts.rita.token });
    assert.deepEqual(byName.data.students.map((s) => s.id), [accounts.alice.user.id]);
    const byStudentId = await call('/recruiter/search?q=A21EC0001', { token: accounts.rita.token });
    assert.equal(byStudentId.data.students.length, 0, 'search does not match on student ID');
  });

  // 8
  test('registrars cannot act on another institution’s records', async () => {
    const um = accounts.regUm.token;
    const aliceCred = accounts.alice.credential;
    assert.equal((await call(`/credentials/${aliceCred.id}/revoke`, { method: 'POST', token: um, body: {} })).status, 404);
    assert.equal((await call(`/credentials/${aliceCred.id}/state`, { method: 'PATCH', token: um, body: { state: 'Revoked' } })).status, 404);
    assert.equal((await call(`/credentials/${aliceCred.id}/approve-mint`, { method: 'POST', token: um, body: {} })).status, 404);
    assert.equal((await call(`/credentials/${aliceCred.id}/privacy`, { method: 'PATCH', token: um, body: { isPublic: false } })).status, 404);
    assert.equal((await call(`/credentials/${aliceCred.id}`, { method: 'DELETE', token: um })).status, 404);
    const issue = await call('/credentials/issue', {
      method: 'POST',
      token: um,
      body: { studentUserId: accounts.alice.user.id, achievementTitle: 'Fake', competencyDomain: 'Leadership' }
    });
    // The same "no student of your institution" answer, which doesn't reveal where the student is.
    assert.equal(issue.status, 404);
    assert.ok(!/Teknologi|UTM/.test(issue.data.error), issue.data.error);
    const byEmail = await call('/credentials/issue', {
      method: 'POST',
      token: um,
      body: { studentLookup: 'alice@student.utm.my', achievementTitle: 'Fake', competencyDomain: 'Leadership' }
    });
    assert.equal(byEmail.status, 404);
    assert.deepEqual(byEmail.data, issue.data);
    const spoofOrg = await call('/credentials/issue', {
      method: 'POST',
      token: um,
      body: { studentUserId: accounts.chen.user.id, issuingOrganization: 'Universiti Teknologi Malaysia', achievementTitle: 'Fake', competencyDomain: 'Leadership' }
    });
    assert.equal(spoofOrg.status, 403, 'cannot issue in another institution’s name');
    assert.equal((await call(`/auth/profile/${accounts.alice.user.id}`, { method: 'PUT', token: um, body: { name: 'Hacked' } })).status, 403);
    assert.equal((await call(`/auth/account/${accounts.alice.user.id}`, { method: 'DELETE', token: um })).status, 403);
    assert.equal((await call(`/users/${accounts.alice.user.id}/talent-visibility`, { method: 'PATCH', token: um, body: { visibleInTalentSearch: false } })).status, 403);
    assert.equal(
      (await call('/certificates/verify-upload', { method: 'POST', token: um, body: { fileBase64: 'data:image/png;base64,AA==', studentUserId: accounts.alice.user.id } })).status,
      403
    );
    // Dashboard data is limited to the registrar's own institution.
    const data = (await call('/users', { token: um })).data;
    assert.ok(data.students.every((s) => s.institutionId === inst.um.id));
    assert.ok(data.credentials.every((c) => c.institutionId === inst.um.id));
    assert.ok(!data.students.some((s) => s.id === accounts.alice.user.id));
    // The record is unchanged.
    const v = await call('/verify', { method: 'POST', token: accounts.rita.token, body: { credentialId: aliceCred.id } });
    assert.equal(v.data.credential.state, 'Locked');
    assert.equal(v.data.candidate.name, 'Alice Tan');

    // A UM registrar can't review a UTM registrar's sign-up.
    const newUtmReg = await call('/auth/register', {
      method: 'POST',
      body: { role: 'admin', name: 'Second UTM', email: 'second@utm.edu.my', password: PASSWORD, institutionId: inst.utm.id }
    });
    assert.equal((await call(`/admin/access-requests/${newUtmReg.data.user.id}/decision`, { method: 'POST', token: um, body: { decision: 'approve' } })).status, 404);
    assert.ok(!(await call('/admin/access-requests', { token: um })).data.requests.some((r) => r.id === newUtmReg.data.user.id));
    // UTM's own registrar can.
    assert.equal((await call(`/admin/access-requests/${newUtmReg.data.user.id}/decision`, { method: 'POST', token: accounts.regUtm.token, body: { decision: 'approve' } })).status, 200);
  });

  test('a registrar still manages their own institution', async () => {
    const utm = accounts.regUtm.token;
    assert.equal((await call(`/auth/profile/${accounts.alice.user.id}`, { method: 'PUT', token: utm, body: { location: 'Skudai' } })).status, 200);
    const data = (await call('/users', { token: utm })).data;
    assert.ok(data.students.some((s) => s.id === accounts.alice.user.id && s.email === 'alice@student.utm.my'), 'own students include contact details');
    assert.ok(data.credentials.some((c) => c.id === accounts.alice.credential.id));
  });

  // 9
  test('only the Platform Operator can approve institution requests and assign codes', async () => {
    const asked = await registerStudent('Dina Request', 'dina@student.newcollege.edu.my', undefined, {
      institutionRequest: { name: 'Kolej Universiti Contoh', category: 'IPTS' }
    });
    assert.equal(asked.user.institutionId, null);
    assert.equal(asked.user.pendingInstitutionRequest.status, 'pending');
    const requestId = asked.user.pendingInstitutionRequest.id;
    for (const token of [accounts.regUtm.token, accounts.alice.token, accounts.rita.token]) {
      assert.equal((await call(`/operator/institution-requests/${requestId}/decision`, { method: 'POST', token, body: { decision: 'approve', code: 'IPTS999' } })).status, 403);
      assert.equal((await call('/operator/overview', { token })).status, 403);
      assert.equal((await call('/operator/institutions', { method: 'POST', token, body: { name: 'Sneaky College', category: 'IPTS' } })).status, 403);
    }
    // Institution requests are not part of a registrar's dashboard data.
    assert.equal((await call('/users', { token: accounts.regUtm.token })).data.institutionRequests, undefined);

    const approved = await call(`/operator/institution-requests/${requestId}/decision`, {
      method: 'POST',
      token: op.token,
      body: { decision: 'approve', acronym: 'KUC', code: 'IPTS999' }
    });
    assert.equal(approved.status, 200, JSON.stringify(approved.data));
    assert.match(approved.data.institution.code, /^IPTS\d{3}$/);
    assert.notEqual(approved.data.institution.code, 'IPTS999', 'a client-supplied code is ignored');
    // The new institution is in the sign-up list, and the student is linked to it.
    const ipts = (await call('/institutions?category=IPTS')).data.institutions;
    assert.ok(ipts.some((i) => i.id === approved.data.institution.id));
    const dina = (await call('/auth/me', { token: asked.token })).data.user;
    assert.equal(dina.institutionId, approved.data.institution.id);
    assert.equal(dina.pendingInstitutionRequest, null);
  });

  test('public sign-up can never create a Platform Operator', async () => {
    const r = await call('/auth/register', { method: 'POST', body: { role: 'operator', name: 'Me', email: 'me@x.com', password: PASSWORD } });
    assert.equal(r.status, 400);
  });

  test('a registrar for an unlisted institution is approved together with the institution', async () => {
    const reg = await call('/auth/register', {
      method: 'POST',
      body: { role: 'admin', name: 'New College Registrar', email: 'registry@newpoly.edu.my', password: PASSWORD, institutionRequest: { name: 'Politeknik Baharu Contoh', category: 'IPTA' } }
    });
    assert.equal(reg.status, 200);
    const reqId = reg.data.user.pendingInstitutionRequest.id;
    // It can't be approved as an account before its institution exists.
    assert.equal((await call(`/admin/access-requests/${reg.data.user.id}/decision`, { method: 'POST', token: op.token, body: { decision: 'approve' } })).status, 409);
    const overview = (await call('/operator/overview', { token: op.token })).data;
    assert.ok(overview.requests.some((r) => r.id === reqId && r.requesters.some((u) => u.id === reg.data.user.id)));
    const ok = await call(`/operator/institution-requests/${reqId}/decision`, { method: 'POST', token: op.token, body: { decision: 'approve' } });
    assert.equal(ok.status, 200);
    const me = (await call('/auth/me', { token: reg.data.token })).data.user;
    assert.equal(me.accountStatus, 'verified', 'the first registrar is approved with the institution');
    assert.equal(me.institutionId, ok.data.institution.id);
  });

  // 10
  test('institution codes are unique and never reused', async () => {
    const a = await call('/operator/institutions', { method: 'POST', token: op.token, body: { name: 'Kolej Ujian Satu', category: 'IPTS', code: 'IPTS001' } });
    assert.equal(a.status, 200);
    await call(`/operator/institutions/${a.data.institution.id}`, { method: 'PATCH', token: op.token, body: { status: 'inactive' } });
    const b = await call('/operator/institutions', { method: 'POST', token: op.token, body: { name: 'Kolej Ujian Dua', category: 'IPTS' } });
    assert.equal(b.status, 200);
    assert.notEqual(a.data.institution.code, b.data.institution.code);
    assert.ok(Number(b.data.institution.code.slice(4)) > Number(a.data.institution.code.slice(4)), 'codes only increase');
    const dup = await call('/operator/institutions', { method: 'POST', token: op.token, body: { name: 'kolej ujian satu', category: 'IPTS' } });
    assert.equal(dup.status, 409, 'duplicate names are refused');
    const all = (await call('/operator/overview', { token: op.token })).data.institutions;
    assert.equal(new Set(all.map((i) => i.code)).size, all.length);
    assert.ok(!(await call('/institutions')).data.institutions.some((i) => i.id === a.data.institution.id), 'inactive institutions are hidden from sign-up');
  });

  // 11
  test('the certificate-wiping endpoint no longer exists', async () => {
    const before = (await call('/users', { token: accounts.regUtm.token })).data.credentials.length;
    const r = await call('/demo/wipe-certificates', { method: 'POST', token: accounts.regUtm.token, body: {} });
    assert.equal(r.status, 404);
    assert.equal((await call('/users', { token: accounts.regUtm.token })).data.credentials.length, before);
  });

  // 16 (legitimate workflows)
  test('students, recruiters and registrars keep their normal workflows', async () => {
    // Sign-in, refresh and the student's own data.
    const alice = await login('alice@student.utm.my');
    const refreshed = await call('/auth/refresh', { method: 'POST', body: { refreshToken: alice.refreshToken } });
    assert.equal(refreshed.status, 200);
    const mine = (await call('/users', { token: refreshed.data.token })).data;
    assert.equal(mine.me.institutionName, 'Universiti Teknologi Malaysia');
    assert.ok(mine.credentials.some((c) => c.id === accounts.alice.credential.id && c.aiForensics), 'the owner sees full details');
    // Recruiter: shortlist and see the shortlisted student.
    const save = await call(`/recruiter/${accounts.rita.user.id}/shortlist`, { method: 'POST', token: accounts.rita.token, body: { studentUserId: accounts.alice.user.id } });
    assert.equal(save.status, 200);
    const recData = (await call('/users', { token: accounts.rita.token })).data;
    assert.ok(recData.students.some((s) => s.id === accounts.alice.user.id && s.email === undefined));
    // Another recruiter's shortlist stays private.
    assert.equal((await call(`/recruiter/${accounts.rita.user.id}/shortlist`, { token: accounts.regUtm.token })).status, 403);
    // Registrar revokes their own student's credential; it shows as revoked via a link.
    const revoke = await call(`/credentials/${accounts.alice.credential.id}/revoke`, { method: 'POST', token: accounts.regUtm.token, body: { reason: 'test' } });
    assert.equal(revoke.status, 200);
    const link = await call('/share-links', { method: 'POST', token: accounts.alice.token, body: { kind: 'portfolio' } });
    const v = await call('/verify', { method: 'POST', body: { candidateLookup: link.data.path } });
    assert.equal(v.data.candidateCredentials.find((c) => c.id === accounts.alice.credential.id).state, 'Revoked');
  });

  test('new share links expire after 30 days; permanent links are refused', async () => {
    const link = await call('/share-links', { method: 'POST', token: accounts.chen.token, body: { kind: 'credential', credentialId: accounts.chen.credential.id } });
    assert.equal(link.status, 200);
    const days = (Date.parse(link.data.expiresAt) - Date.now()) / 86400000;
    assert.ok(days > 29.9 && days <= 30, `expires in ${days} days`);
    const fresh = await call('/verify', { method: 'POST', body: { candidateLookup: link.data.path } });
    assert.equal(fresh.data.link.legacy, false);
    const legacyCode = (await call('/users', { token: accounts.chen.token })).data.me.shareCode;
    const legacy = await call('/verify', { method: 'POST', body: { candidateLookup: `/v/${legacyCode}` } });
    assert.equal(legacy.status, 410);
    assert.equal(legacy.data.code, 'LEGACY_LINK_UNSUPPORTED');
    // Students can only share their own credentials, and owners can withdraw a link.
    assert.equal((await call('/share-links', { method: 'POST', token: accounts.alice.token, body: { kind: 'credential', credentialId: accounts.chen.credential.id } })).status, 404);
    assert.equal((await call(`/share-links/${link.data.code}`, { method: 'DELETE', token: accounts.chen.token })).status, 200);
    assert.equal((await call('/verify', { method: 'POST', body: { candidateLookup: link.data.path } })).status, 404);
  });
});

// ---------------------------------------------------------------------------
describe('migration of existing data and the QR transition', () => {
  let srv;
  let call;
  let legacyVc;

  before(async () => {
    // A pre-Stage-1A store: free-text universities, a credential signed with the
    // existing key, and no institution registry.
    legacyVc = signVerifiableCredential({
      id: 'urn:trusttrace:vc:vc-legacy01',
      issuanceDate: '2026-03-01T00:00:00.000Z',
      credentialSubject: {
        id: 'did:trusttrace:student:msu0001',
        name: 'Legacy Student',
        studentId: 'MSU0001',
        achievementTitle: 'Old Certificate',
        issuingOrganization: 'MSU',
        competencyDomain: 'Leadership',
        attainedLevel: 'Expert / Mastery',
        masteryScore: 100
      }
    });
    srv = await startServer({}, {
      prepare: (dataDir) => {
        const old = {
          meta: { version: '4.0.0', nextTokenId: 1002, nextBlockNumber: 48300, consensus: 'x' },
          users: [
            { id: 'user-student-legacy', name: 'Legacy Student', email: 'legacy@student.msu.edu.my', role: 'student', university: 'MSU', studentId: 'MSU0001', did: 'did:trusttrace:student:msu0001', accountStatus: 'verified', privateKeyHex: '0xabc', seedPhrase: 'one two three', createdAt: '2026-01-01T00:00:00Z' },
            { id: 'user-admin-legacy', name: 'Legacy Registrar', email: 'reg@msu.edu.my', role: 'admin', university: 'Management and Science University (MSU)', accountStatus: 'verified', createdAt: '2026-01-01T00:00:00Z' },
            { id: 'user-admin-unknown', name: 'Unknown Registrar', email: 'reg@unknown.edu.my', role: 'admin', university: 'Some Unlisted College', accountStatus: 'verified', createdAt: '2026-01-01T00:00:00Z' }
          ],
          credentials: [
            { id: 'vc-legacy01', tokenId: 1001, studentUserId: 'user-student-legacy', studentName: 'Legacy Student', issuingOrganization: 'MSU', state: 'Locked', isPublic: true, credentialHash: legacyVc.credentialHash, verifiableCredential: legacyVc.verifiableCredential, createdAt: '2026-03-01T00:00:00Z' }
          ],
          txLogs: []
        };
        fs.writeFileSync(path.join(dataDir, 'trusttrace_db.json'), JSON.stringify(old, null, 2));
      }
    });
    call = srv.call;
  });
  after(() => srv?.stop());

  test('existing users and credentials are linked by exact name or acronym, with nothing lost', () => {
    const files = fs.readdirSync(srv.dataDir);
    assert.ok(files.some((f) => /^trusttrace_db\.backup-.*before-institution-registry\.json$/.test(f)), 'a backup is written before migrating');
    const db = JSON.parse(fs.readFileSync(path.join(srv.dataDir, 'trusttrace_db.json'), 'utf8'));
    const msu = db.institutions.find((i) => i.acronym === 'MSU');
    const student = db.users.find((u) => u.id === 'user-student-legacy');
    const registrar = db.users.find((u) => u.id === 'user-admin-legacy');
    const unknown = db.users.find((u) => u.id === 'user-admin-unknown');
    assert.equal(student.institutionId, msu.id);
    assert.equal(student.university, 'MSU', 'original text is kept');
    assert.equal(registrar.institutionId, msu.id);
    assert.equal(registrar.university, 'Management and Science University (MSU)');
    assert.equal(unknown.institutionId, undefined, 'no fuzzy guessing');
    assert.ok(db.meta.institutionMigration.unmatched.some((u) => u.userId === 'user-admin-unknown'));
    assert.equal(db.credentials[0].institutionId, msu.id);
    assert.equal(student.privateKeyHex, '0xabc', 'existing stored data is not deleted');
    assert.equal(db.credentials[0].verifiableCredential.proof.r, legacyVc.verifiableCredential.proof.r, 'signatures are untouched');
  });

  test('existing credentials remain verifiable; their old permanent links are refused', async () => {
    const legacyCode = (await call('/auth/login', { method: 'POST', body: { email: 'legacy@student.msu.edu.my', password: 'x' } })).status;
    assert.equal(legacyCode, 401, 'accounts without a password still cannot be signed into with wallet data');
    const db = JSON.parse(fs.readFileSync(path.join(srv.dataDir, 'trusttrace_db.json'), 'utf8'));
    const code = db.credentials[0].shareCode;
    const r = await call('/verify', { method: 'POST', body: { candidateLookup: `/v/${code}` } });
    assert.equal(r.status, 410, JSON.stringify(r.data));
    assert.equal(r.data.code, 'LEGACY_LINK_UNSUPPORTED');
    // The credential itself still verifies (signature and hash) when presented.
    const raw = await call('/verify', { method: 'POST', body: { rawVcJson: legacyVc.verifiableCredential } });
    assert.equal(raw.data.verification.overallValid, true, 'signature and hash still verify');
    // Stored wallet secrets from before the change are never sent out.
    const recover = await call('/wallet/recover', { method: 'POST', body: { recoveryInput: '0xabc' } });
    assert.equal(recover.status, 410);
  });

  test('a legacy portfolio QR (#tt1=) is refused for everyone, and no anonymous DID lookup remains', async () => {
    const r = await call('/verify', { method: 'POST', body: { candidateLookup: 'did:trusttrace:student:msu0001', legacyPortfolio: true } });
    assert.equal(r.status, 410);
    assert.equal(r.data.code, 'LEGACY_LINK_UNSUPPORTED');
    assert.equal(r.data.candidate, undefined);
    const plain = await call('/verify', { method: 'POST', body: { candidateLookup: 'did:trusttrace:student:msu0001' } });
    assert.equal(plain.status, 401, 'looking a student up by DID needs a verified recruiter or registrar');
    assert.equal(plain.data.candidate, undefined);
  });
});

describe('expired links', () => {
  test('expired share links and permanent legacy links are refused, with no grace period', async () => {
    const srv = await startServer({}, {
      prepare: (dataDir) => {
        createOperator(dataDir); // initialises a fresh store
        const file = path.join(dataDir, 'trusttrace_db.json');
        const db = JSON.parse(fs.readFileSync(file, 'utf8'));
        // Even a store that only just started its old 90-day window gets no grace.
        db.meta.legacyShareLinksSince = new Date().toISOString();
        db.users.push({ id: 'user-student-old', name: 'Old Link', email: 'old@student.um.edu.my', role: 'student', accountStatus: 'verified', shareCode: 'abcd1234', createdAt: '2026-01-01T00:00:00Z' });
        db.shareLinks.push({ code: 'zz99yy88', ownerId: 'user-student-old', kind: 'portfolio', targetId: 'user-student-old', createdAt: new Date(Date.now() - 40 * 86400000).toISOString(), expiresAt: new Date(Date.now() - 86400000).toISOString(), revokedAt: null });
        fs.writeFileSync(file, JSON.stringify(db));
      }
    });
    try {
      const expired = await srv.call('/verify', { method: 'POST', body: { candidateLookup: '/v/zz99yy88' } });
      assert.equal(expired.status, 410);
      assert.equal(expired.data.code, 'LINK_EXPIRED');
      const legacy = await srv.call('/verify', { method: 'POST', body: { candidateLookup: '/v/abcd1234' } });
      assert.equal(legacy.status, 410);
      assert.equal(legacy.data.code, 'LEGACY_LINK_UNSUPPORTED');
    } finally {
      srv.stop();
    }
  });
});

// ---------------------------------------------------------------------------
describe('production start-up safety', () => {
  const PROD = {
    NODE_ENV: 'production',
    JWT_SECRET: 'a'.repeat(48),
    REGISTRAR_PRIVATE_SEED: 'b'.repeat(48),
    MONGODB_URI: 'mongodb://127.0.0.1:9/trusttrace-test',
    MONGODB_TIMEOUT_MS: '800'
  };

  // 12
  test('refuses to start without a JWT secret, or with a known development secret', async () => {
    const missing = await startServerExpectingExit({ ...PROD, JWT_SECRET: '' });
    assert.notEqual(missing.code, 0);
    assert.match(missing.log, /JWT_SECRET is not set/);
    const known = await startServerExpectingExit({ ...PROD, JWT_SECRET: 'trusttrace-dev-secret-change-me' });
    assert.notEqual(known.code, 0);
    assert.match(known.log, /publicly known development value/);
  });

  test('refuses to start without the institution keyring key unless verification-only mode is chosen', async () => {
    const r = await startServerExpectingExit({ ...PROD, KEYRING_ENCRYPTION_KEY: '' });
    assert.notEqual(r.code, 0);
    assert.match(r.log, /KEYRING_ENCRYPTION_KEY/);
    // The old shared seed is no longer needed: that key can only verify.
    const noSeed = await startServerExpectingExit({ ...PROD, REGISTRAR_PRIVATE_SEED: '' });
    assert.doesNotMatch(noSeed.log, /REGISTRAR_PRIVATE_SEED/);
  });

  // 13
  test('an unreachable database stops start-up instead of falling back to the local JSON file', async () => {
    const r = await startServerExpectingExit(PROD);
    assert.notEqual(r.code, 0);
    assert.match(r.log, /MongoDB is unavailable; refusing to continue in production/);
    assert.ok(!r.files.includes('trusttrace_db.json'), 'no local JSON store was created');
    const noUri = await startServerExpectingExit({ ...PROD, MONGODB_URI: '' });
    assert.notEqual(noUri.code, 0);
    assert.match(noUri.log, /MONGODB_URI is not set/);
  });
});

// ---------------------------------------------------------------------------
describe('rate limits and CORS', () => {
  let srv;
  before(async () => {
    srv = await startServer({ RATE_LIMIT_MULTIPLIER: '1', CORS_ALLOWED_ORIGINS: 'https://app.trusttrace.test' });
  });
  after(() => srv?.stop());

  // 14
  test('repeated sign-in attempts are limited (per client IP behind the proxy)', async () => {
    const attempt = (ip, email) =>
      srv.call('/auth/login', { method: 'POST', headers: { 'X-Forwarded-For': ip }, body: { email, password: 'wrong-password' } });
    let last;
    for (let i = 0; i < 21; i++) last = await attempt('203.0.113.7', `nobody${i}@example.com`);
    assert.equal(last.status, 429);
    assert.equal(last.data.code, 'RATE_LIMITED');
    const other = await attempt('198.51.100.9', 'someone@example.com');
    assert.equal(other.status, 401, 'a different client is not affected');
  });

  test('repeated attempts on one account are limited even from many addresses', async () => {
    let last;
    for (let i = 0; i < 21; i++) {
      last = await srv.call('/auth/login', { method: 'POST', headers: { 'X-Forwarded-For': `192.0.2.${i + 1}` }, body: { email: 'target@example.com', password: 'guess' } });
    }
    assert.equal(last.status, 429);
  });

  test('wallet recovery and registration are limited', async () => {
    let last;
    for (let i = 0; i < 11; i++) last = await srv.call('/wallet/recover', { method: 'POST', headers: { 'X-Forwarded-For': '203.0.113.50' }, body: { recoveryInput: 'x' } });
    assert.equal(last.status, 429);
    for (let i = 0; i < 11; i++) {
      last = await srv.call('/auth/register', { method: 'POST', headers: { 'X-Forwarded-For': '203.0.113.60' }, body: { role: 'student', name: 'x', email: `r${i}@example.com`, password: 'short' } });
    }
    assert.equal(last.status, 429);
  });

  // 15
  test('CORS rejects origins that are not on the allowlist', async () => {
    const evil = await fetch(`${srv.base}/status`, { headers: { Origin: 'https://evil.example' } });
    assert.equal(evil.status, 403);
    assert.equal(evil.headers.get('access-control-allow-origin'), null);
    const preflight = await fetch(`${srv.base}/auth/login`, { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' } });
    assert.equal(preflight.status, 403);
    const good = await fetch(`${srv.base}/status`, { headers: { Origin: 'https://app.trusttrace.test' } });
    assert.equal(good.status, 200);
    assert.equal(good.headers.get('access-control-allow-origin'), 'https://app.trusttrace.test');
    const same = await fetch(`${srv.base}/status`, { headers: { Origin: new URL(srv.base).origin } });
    assert.equal(same.status, 200, 'same-origin requests are allowed');
  });
});
