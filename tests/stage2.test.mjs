// Stage 2: role & institution permissions, cross-institution review with
// Platform Operator escalation, institution registry, per-institution student
// IDs, the shared logo/stamp registry and the tamper-evident audit log.
// Run: npm test   (throwaway data folders; email goes to the dev outbox)
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { startServer, startJwks, idToken, OPERATOR, JWT_SECRET } from './helpers.mjs';
import { appendAudit, verifyAuditChain, entryHash } from '../server/services/audit.js';

const PASSWORD = 'password123';
const readDb = (srv) => JSON.parse(fs.readFileSync(path.join(srv.dataDir, 'trusttrace_db.json'), 'utf8'));
const login = async (call, email, password = PASSWORD) => (await call('/auth/login', { method: 'POST', body: { email, password } })).data;

// A scan result sealed exactly as the server seals it (HMAC with the test
// server's secret), so drafts can be created without OCR.
function sealScan(userId, { title, issuer, outcome = 'review' }) {
  const payload = {
    p: {
      userId,
      extracted: { achievementTitle: title, issuingOrganization: issuer, issuanceDate: '2026-03-01', competencyDomain: 'Leadership' },
      forensics: { passed: true, outcome, reviewReasons: ['Gate 3: test certificate'], fileHash: crypto.randomBytes(32).toString('hex'), overallConfidence: 70 }
    },
    exp: Math.floor(Date.now() / 1000) + 3600
  };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', `${JWT_SECRET}:sealed`).update(body).digest('base64url');
  return `${body}.${sig}`;
}

async function institutionsOf(call) {
  const ipta = (await call('/institutions?category=IPTA')).data.institutions;
  const by = (a) => ipta.find((i) => i.acronym === a);
  return { utm: by('UTM'), um: by('UM'), uitm: by('UiTM') };
}

// A staff ID document, for registrars whose email isn't on a university domain.
const STAFF_ID = { dataUrl: `data:image/png;base64,${Buffer.from('staff-id').toString('base64')}`, fileName: 'staff-id.png', mimeType: 'image/png' };

async function registrarFor(call, op, inst, email) {
  const r = await call('/auth/register', { method: 'POST', body: { role: 'admin', name: `Registrar ${inst.acronym}`, email, password: PASSWORD, institutionId: inst.id, verificationProof: STAFF_ID } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const d = await call(`/admin/access-requests/${r.data.user.id}/decision`, { method: 'POST', token: op.token, body: { decision: 'approve' } });
  assert.equal(d.status, 200, JSON.stringify(d.data));
  return login(call, email);
}

const studentBody = (name, email, inst, extra = {}) => ({ role: 'student', name, email, password: PASSWORD, fieldOfStudy: 'computer-science', institutionId: inst.id, ...extra });

// ---------------------------------------------------------------------------
describe('cross-institution certificate review', () => {
  let srv;
  let call;
  let op;
  let inst;
  const acc = {};

  // A student-submitted draft naming `issuer` as the organising institution.
  async function draft(student, title, issuer) {
    const r = await call('/credentials/issue', {
      method: 'POST',
      token: student.token,
      body: { achievementTitle: title, issuingOrganization: issuer, issuanceDate: '2026-03-01', competencyDomain: 'Leadership', scanToken: sealScan(student.user.id, { title, issuer }) }
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.credential.state, 'Draft');
    return r.data.credential;
  }
  const review = (token, id, decision, reason) => call(`/credentials/${id}/review`, { method: 'POST', token, body: { decision, reason } });
  const credIn = (srv, id) => readDb(srv).credentials.find((c) => c.id === id);
  const dashboard = async (token) => (await call('/users', { token })).data;

  before(async () => {
    srv = await startServer({}, { operator: true });
    call = srv.call;
    op = await login(call, OPERATOR.email, OPERATOR.password);
    inst = await institutionsOf(call);
    acc.regUtm = await registrarFor(call, op, inst.utm, 'registrar@utm.edu.my');
    acc.regUm = await registrarFor(call, op, inst.um, 'registrar@um.edu.my');
    acc.regUitm = await registrarFor(call, op, inst.uitm, 'registrar@uitm.edu.my');
    acc.alice = (await call('/auth/register', { method: 'POST', body: studentBody('Alice Tan', 'alice@student.utm.my', inst.utm, { studentId: 'A100' }) })).data;
    acc.chen = (await call('/auth/register', { method: 'POST', body: studentBody('Chen Wei', 'chen@siswa.um.edu.my', inst.um, { studentId: 'U200' }) })).data;
    assert.ok(acc.alice.token && acc.chen.token);
  });
  after(() => srv?.stop());

  test('the organiser institution can see and review only that certificate, without the student’s private fields', async () => {
    const c = await draft(acc.alice, 'Hackathon Finalist', 'Universiti Malaya');
    acc.case1 = c;
    assert.equal(c.review.organiserInstitutionId, inst.um.id);
    assert.equal(c.review.studentInstitutionId, inst.utm.id);
    const um = await dashboard(acc.regUm.token);
    const seen = um.credentials.find((x) => x.id === c.id);
    assert.ok(seen, 'the organiser sees the draft');
    assert.equal(seen.reviewRole, 'organiser');
    assert.equal(seen.awaitingYourDecision, true);
    for (const k of ['studentId', 'holderAddress', 'fileHash', 'shareCode']) assert.equal(seen[k], undefined, `${k} is hidden from the organiser`);
    assert.ok(!um.students.some((s) => s.id === acc.alice.user.id), 'but not the student’s record');
    assert.ok(!um.credentials.some((x) => x.studentUserId === acc.alice.user.id && x.id !== c.id), 'nor their other credentials');
    // An unrelated institution sees nothing and cannot act.
    const uitm = await dashboard(acc.regUitm.token);
    assert.ok(!uitm.credentials.some((x) => x.id === c.id));
    assert.equal((await review(acc.regUitm.token, c.id, 'approve')).status, 404);
    // The organiser only reviews: it cannot revoke, change, delete or re-share the student's record.
    for (const [method, p, body] of [
      ['POST', `/credentials/${c.id}/revoke`, {}],
      ['PATCH', `/credentials/${c.id}/state`, { state: 'Locked' }],
      ['PATCH', `/credentials/${c.id}/privacy`, { isPublic: true }],
      ['DELETE', `/credentials/${c.id}`, undefined]
    ]) {
      assert.equal((await call(p, { method, token: acc.regUm.token, body })).status, 404, `${method} ${p}`);
    }
  });

  test('a draft cannot be approved by state change, or rejected by deletion, outside the review', async () => {
    const c = acc.case1;
    const viaState = await call(`/credentials/${c.id}/state`, { method: 'PATCH', token: acc.regUtm.token, body: { state: 'Locked' } });
    assert.equal(viaState.status, 409);
    assert.equal(viaState.data.code, 'USE_REVIEW');
    const viaDelete = await call(`/credentials/${c.id}`, { method: 'DELETE', token: acc.regUtm.token });
    assert.equal(viaDelete.status, 409);
    assert.equal((await review(acc.regUtm.token, c.id, 'reject', '')).status, 400, 'rejection needs a reason');
    assert.equal(credIn(srv, c.id).state, 'Draft');
  });

  test('conflicting decisions escalate to the Platform Operator, whose decision is final; institutional decisions are kept', async () => {
    const c = acc.case1;
    const first = await review(acc.regUtm.token, c.id, 'approve', 'Participation confirmed');
    assert.equal(first.status, 200, JSON.stringify(first.data));
    assert.equal(credIn(srv, c.id).state, 'Locked', 'the first decision takes effect');
    assert.equal((await review(acc.regUtm.token, c.id, 'reject', 'changed my mind')).status, 409, 'one decision per institution');
    const second = await review(acc.regUm.token, c.id, 'reject', 'Not on our participant list');
    assert.equal(second.status, 200);
    let stored = credIn(srv, c.id);
    assert.equal(stored.review.status, 'conflict');
    assert.equal(stored.isPublic, false, 'hidden from public sharing while disputed');
    assert.equal(stored.review.decisions.length, 2);
    // While disputed, nobody but the Operator changes it.
    assert.equal((await review(acc.regUm.token, c.id, 'approve')).status, 409);
    assert.equal((await call(`/credentials/${c.id}/revoke`, { method: 'POST', token: acc.regUtm.token, body: {} })).status, 409);
    assert.equal((await call(`/credentials/${c.id}`, { method: 'DELETE', token: acc.regUtm.token })).status, 409);
    assert.equal((await call(`/credentials/${c.id}/privacy`, { method: 'PATCH', token: acc.alice.token, body: { isPublic: true } })).status, 409);
    assert.equal((await call(`/auth/account/${acc.alice.user.id}`, { method: 'DELETE', token: acc.regUtm.token })).status, 409);
    // Registrars cannot use the Operator's route; the Operator needs a reason.
    assert.equal((await call(`/operator/reviews/${c.id}/decision`, { method: 'POST', token: acc.regUtm.token, body: { decision: 'approve', reason: 'x'.repeat(5) } })).status, 403);
    const listed = (await call('/operator/reviews', { token: op.token })).data;
    assert.ok(listed.escalated.some((x) => x.id === c.id));
    assert.equal((await call(`/operator/reviews/${c.id}/decision`, { method: 'POST', token: op.token, body: { decision: 'reject' } })).status, 400);
    const final = await call(`/operator/reviews/${c.id}/decision`, { method: 'POST', token: op.token, body: { decision: 'reject', reason: 'The organiser has no record of participation' } });
    assert.equal(final.status, 200, JSON.stringify(final.data));
    stored = credIn(srv, c.id);
    assert.equal(stored.state, 'Revoked');
    assert.equal(stored.review.status, 'resolved');
    assert.equal(stored.review.final.decision, 'reject');
    assert.equal(stored.review.final.by, 'operator');
    assert.deepEqual(
      stored.review.decisions.map((d) => [d.institutionId, d.decision, d.reason]),
      [[inst.utm.id, 'approve', 'Participation confirmed'], [inst.um.id, 'reject', 'Not on our participant list']],
      'both institutional decisions are preserved'
    );
    assert.equal((await call(`/operator/reviews/${c.id}/decision`, { method: 'POST', token: op.token, body: { decision: 'approve', reason: 'second try' } })).status, 409, 'final means final');
    assert.equal((await call(`/credentials/${c.id}/state`, { method: 'PATCH', token: acc.regUtm.token, body: { state: 'Locked' } })).status, 409, 'cannot be reinstated around the decision');
    // The student sees who decided what and why — institutions, not staff ids.
    const mine = (await dashboard(acc.alice.token)).credentials.find((x) => x.id === c.id);
    assert.equal(mine.review.status, 'resolved');
    assert.deepEqual(mine.review.decisions.map((d) => d.institution), [inst.utm.name, inst.um.name]);
    assert.ok(!JSON.stringify(mine.review).includes(acc.regUtm.user.id), 'no reviewer ids for the student');
    assert.equal(mine.review.final.reason, 'The organiser has no record of participation');
    // And the whole case is in the audit log.
    const actions = (await call(`/operator/audit?targetId=${c.id}`, { token: op.token })).data.entries.map((e) => e.action).reverse();
    assert.deepEqual(actions, ['credential.submitted_for_review', 'credential.review_decision', 'credential.review_decision', 'credential.review_conflict', 'credential.review_resolved']);
  });

  test('either institution may decide first; agreement closes the case', async () => {
    const c = await draft(acc.alice, 'Debate Semi-finalist', 'UM');
    const first = await review(acc.regUm.token, c.id, 'approve', 'Organiser confirms');
    assert.equal(first.status, 200);
    assert.equal(credIn(srv, c.id).state, 'Locked');
    const utm = await dashboard(acc.regUtm.token);
    assert.equal(utm.credentials.find((x) => x.id === c.id).awaitingYourDecision, true, 'the other institution can still give its view');
    const agree = await review(acc.regUtm.token, c.id, 'approve', 'Agreed');
    assert.equal(agree.status, 200);
    const stored = credIn(srv, c.id);
    assert.equal(stored.review.status, 'confirmed');
    assert.equal(stored.isPublic, true);
  });

  test('reject first, approve second, Operator approves: the certificate is minted and shareable again', async () => {
    const c = await draft(acc.alice, 'Coding Bootcamp', 'Universiti Malaya');
    assert.equal((await review(acc.regUm.token, c.id, 'reject', 'Could not confirm')).status, 200);
    assert.equal(credIn(srv, c.id).state, 'Revoked');
    assert.equal((await review(acc.regUtm.token, c.id, 'approve', 'We have the attendance sheet')).status, 200);
    assert.equal(credIn(srv, c.id).review.status, 'conflict');
    const r = await call(`/operator/reviews/${c.id}/decision`, { method: 'POST', token: op.token, body: { decision: 'approve', reason: 'Attendance sheet verified' } });
    assert.equal(r.status, 200);
    const stored = credIn(srv, c.id);
    assert.equal(stored.state, 'Locked');
    assert.ok(stored.tokenId);
    assert.equal(stored.review.final.decision, 'approve');
  });

  test('an organiser that is not in the registry is not treated as fraud: the student’s institution reviews alone', async () => {
    const c = await draft(acc.alice, 'Community Run', 'Kelab Larian Komuniti Skudai');
    assert.equal(c.review.organiserInstitutionId, null);
    assert.equal(c.review.status, 'pending');
    assert.ok(!JSON.stringify(c.review).match(/fraud|fake|suspicious/i));
    const r = await review(acc.regUtm.token, c.id, 'approve', 'Approved');
    assert.equal(r.status, 200);
    assert.equal(credIn(srv, c.id).review.status, 'confirmed', 'one relevant institution: its decision closes the review');
  });

  test('a rejected draft is kept, with its reason, instead of being deleted', async () => {
    const c = await draft(acc.chen, 'Robotics Day', 'Universiti Malaya');
    const r = await review(acc.regUm.token, c.id, 'reject', 'The certificate number is not ours');
    assert.equal(r.status, 200);
    const stored = credIn(srv, c.id);
    assert.equal(stored.state, 'Revoked');
    assert.equal(stored.isPublic, false);
    assert.match(stored.revocationReason, /The certificate number is not ours/);
    assert.equal((await call(`/credentials/${c.id}/privacy`, { method: 'PATCH', token: acc.chen.token, body: { isPublic: true } })).status, 409);
  });

  test('the older approve-mint route is the same as an approve decision', async () => {
    const c = await draft(acc.chen, 'Volunteer Award', 'UM');
    assert.equal((await call(`/credentials/${c.id}/approve-mint`, { method: 'POST', token: acc.regUtm.token })).status, 404, 'not for an unrelated institution');
    const r = await call(`/credentials/${c.id}/approve-mint`, { method: 'POST', token: acc.regUm.token });
    assert.equal(r.status, 200);
    assert.equal(credIn(srv, c.id).review.decisions[0].decision, 'approve');
  });
});

// ---------------------------------------------------------------------------
describe('roles: allowed and denied actions', () => {
  let srv;
  let call;
  let op;
  let inst;
  const acc = {};

  before(async () => {
    srv = await startServer({}, { operator: true });
    call = srv.call;
    op = await login(call, OPERATOR.email, OPERATOR.password);
    inst = await institutionsOf(call);
    acc.reg = await registrarFor(call, op, inst.utm, 'registrar@utm.edu.my');
    acc.student = (await call('/auth/register', { method: 'POST', body: studentBody('Sam Lee', 'sam@student.utm.my', inst.utm) })).data;
    acc.hidden = (await call('/auth/register', { method: 'POST', body: studentBody('Hana Hidden', 'hana@student.utm.my', inst.utm) })).data;
    await call(`/users/${acc.hidden.user.id}/talent-visibility`, { method: 'PATCH', token: acc.hidden.token, body: { visibleInTalentSearch: false } });
    const rec = await call('/auth/register', { method: 'POST', body: { role: 'recruiter', name: 'Rita', email: 'rita@acme-hiring.com', password: PASSWORD, companyName: 'Acme' } });
    await call(`/admin/access-requests/${rec.data.user.id}/decision`, { method: 'POST', token: op.token, body: { decision: 'approve' } });
    acc.recruiter = await login(call, 'rita@acme-hiring.com');
  });
  after(() => srv?.stop());

  const operatorRoutes = [
    ['GET', '/operator/overview'],
    ['GET', '/operator/reviews'],
    ['GET', '/operator/audit'],
    ['GET', '/operator/audit/verify'],
    ['POST', '/operator/institutions', { name: 'X College', category: 'IPTS' }]
  ];

  test('students, recruiters and registrars cannot use Platform Operator routes', async () => {
    for (const who of ['student', 'recruiter', 'reg']) {
      for (const [method, p, body] of operatorRoutes) {
        assert.equal((await call(p, { method, token: acc[who].token, body })).status, 403, `${who} ${method} ${p}`);
      }
      assert.equal((await call(`/operator/institutions/${inst.utm.id}`, { method: 'PATCH', token: acc[who].token, body: { status: 'inactive' } })).status, 403);
    }
    for (const [method, p, body] of operatorRoutes) assert.equal((await call(p, { method, body })).status, 401, `anonymous ${p}`);
  });

  test('students and recruiters cannot review, see audit entries or manage the logo registry', async () => {
    for (const who of ['student', 'recruiter']) {
      assert.equal((await call('/credentials/x/review', { method: 'POST', token: acc[who].token, body: { decision: 'approve' } })).status, 403);
      assert.equal((await call('/admin/audit', { token: acc[who].token })).status, 403);
      assert.equal((await call('/admin/logo-registry', { method: 'POST', token: acc[who].token, body: { name: 'Seal', issuerEntity: 'X', ruleType: 'Logo Match' } })).status, 403);
    }
  });

  test('the Platform Operator manages the registry but is not a registrar reviewer', async () => {
    assert.equal((await call('/credentials/x/review', { method: 'POST', token: op.token, body: { decision: 'approve' } })).status, 403);
    assert.equal((await call('/admin/logo-registry', { method: 'POST', token: op.token, body: { name: 'Seal', issuerEntity: 'X', ruleType: 'Logo Match' } })).status, 403);
    const o = await call('/users', { token: op.token });
    assert.deepEqual(o.data.credentials, [], 'no blanket view of student credentials');
  });

  test('recruiters only reach students who chose to be discoverable', async () => {
    const ok = await call(`/recruiter/${acc.recruiter.user.id}/shortlist`, { method: 'POST', token: acc.recruiter.token, body: { studentUserId: acc.student.user.id } });
    assert.equal(ok.status, 200);
    const hidden = await call(`/recruiter/${acc.recruiter.user.id}/shortlist`, { method: 'POST', token: acc.recruiter.token, body: { studentUserId: acc.hidden.user.id } });
    assert.equal(hidden.status, 404, 'a guessed id of a hidden student gives nothing');
    // A shortlisted student who later hides disappears from the recruiter's view.
    await call(`/users/${acc.student.user.id}/talent-visibility`, { method: 'PATCH', token: acc.student.token, body: { visibleInTalentSearch: false } });
    const dash = (await call('/users', { token: acc.recruiter.token })).data;
    assert.ok(!dash.students.some((s) => s.id === acc.student.user.id));
    assert.ok(!dash.credentials.some((c) => c.studentUserId === acc.student.user.id));
    // Another recruiter's shortlist is off limits.
    assert.equal((await call(`/recruiter/someone-else/shortlist`, { token: acc.recruiter.token })).status, 403);
  });

  test('role and institution cannot be changed through profile or registration parameters', async () => {
    const r = await call(`/auth/profile/${acc.student.user.id}`, { method: 'PUT', token: acc.student.token, body: { role: 'admin', institutionId: 'inst-forged', accountStatus: 'verified', name: 'Sam L' } });
    assert.equal(r.status, 400, 'an unknown institution id is refused');
    const db = readDb(srv).users.find((u) => u.id === acc.student.user.id);
    assert.equal(db.role, 'student');
    assert.equal(db.institutionId, inst.utm.id);
    const op2 = await call('/auth/register', { method: 'POST', body: { role: 'operator', name: 'Me', email: 'me@x.com', password: PASSWORD } });
    assert.equal(op2.status, 400);
  });
});

// ---------------------------------------------------------------------------
describe('students without an institution', () => {
  test('their drafts wait (clearly) until they are linked, then go to that institution’s registrars', async () => {
    const srv = await startServer({}, { operator: true });
    try {
      const call = srv.call;
      const op = await login(call, OPERATOR.email, OPERATOR.password);
      const inst = await institutionsOf(call);
      const regUtm = await registrarFor(call, op, inst.utm, 'registrar@utm.edu.my');
      const regUm = await registrarFor(call, op, inst.um, 'registrar@um.edu.my');
      // "My institution is not listed".
      const s = (
        await call('/auth/register', {
          method: 'POST',
          body: { role: 'student', name: 'Nora New', email: 'nora@kolej.example', password: PASSWORD, fieldOfStudy: 'law', institutionRequest: { name: 'Kolej Contoh Antarabangsa', category: 'IPTS' } }
        })
      ).data;
      assert.ok(s.token);
      assert.equal(s.user.institutionId, null);
      const title = 'Moot Court';
      const issued = await call('/credentials/issue', {
        method: 'POST',
        token: s.token,
        body: { achievementTitle: title, issuingOrganization: 'Kelab Debat Kolej', issuanceDate: '2026-03-01', competencyDomain: 'Leadership', scanToken: sealScan(s.user.id, { title, issuer: 'Kelab Debat Kolej' }) }
      });
      assert.equal(issued.status, 200, JSON.stringify(issued.data));
      assert.equal(issued.data.credential.review.status, 'awaiting_institution');
      assert.match(issued.data.message, /Choose your institution/);
      for (const reg of [regUtm, regUm]) assert.ok(!(await call('/users', { token: reg.token })).data.credentials.some((c) => c.id === issued.data.credential.id), 'no registrar gets it by guesswork');
      // The Operator approves the institution; the student and the draft follow.
      const reqId = readDb(srv).institutionRequests[0].id;
      const approved = await call(`/operator/institution-requests/${reqId}/decision`, { method: 'POST', token: op.token, body: { decision: 'approve', category: 'IPTS', acronym: 'KCA' } });
      assert.equal(approved.status, 200, JSON.stringify(approved.data));
      const kca = approved.data.institution;
      const kcaReg = await registrarFor(call, op, kca, 'registrar@kca.example');
      const view = (await call('/users', { token: kcaReg.token })).data.credentials.find((c) => c.id === issued.data.credential.id);
      assert.ok(view, 'the new institution’s registrar can now review it');
      assert.equal(view.awaitingYourDecision, true);
      // Stage 9B: the new institution has no signing key yet — approval is refused (nothing recorded)
      // until its registrar sets one up on purpose.
      const early = await call(`/credentials/${view.id}/review`, { method: 'POST', token: kcaReg.token, body: { decision: 'approve', reason: 'ok' } });
      assert.equal(early.status, 409);
      assert.equal(early.data.code, 'SIGNING_KEY_NOT_INITIALIZED');
      assert.equal((await call('/admin/signing-key/initialize', { method: 'POST', token: kcaReg.token, body: { reason: 'New institution joins TrustTrace' } })).status, 201);
      assert.equal((await call(`/credentials/${view.id}/review`, { method: 'POST', token: kcaReg.token, body: { decision: 'approve', reason: 'ok' } })).status, 200);
    } finally {
      srv.stop();
    }
  });

  test('an organiser in the registry can review a draft from a student with no institution', async () => {
    const srv = await startServer({}, { operator: true });
    try {
      const call = srv.call;
      const op = await login(call, OPERATOR.email, OPERATOR.password);
      const inst = await institutionsOf(call);
      const regUm = await registrarFor(call, op, inst.um, 'registrar@um.edu.my');
      const s = (await call('/auth/register', { method: 'POST', body: { role: 'student', name: 'Ola', email: 'ola@x.example', password: PASSWORD, fieldOfStudy: 'law', institutionRequest: { name: 'Kolej Lain', category: 'IPTS' } } })).data;
      const c = await call('/credentials/issue', {
        method: 'POST',
        token: s.token,
        body: { achievementTitle: 'Hackathon', issuingOrganization: 'UM', issuanceDate: '2026-03-01', competencyDomain: 'Leadership', scanToken: sealScan(s.user.id, { title: 'Hackathon', issuer: 'UM' }) }
      });
      assert.equal(c.data.credential.review.status, 'pending');
      const r = await call(`/credentials/${c.data.credential.id}/review`, { method: 'POST', token: regUm.token, body: { decision: 'approve', reason: 'ok' } });
      assert.equal(r.status, 200);
    } finally {
      srv.stop();
    }
  });
});

// ---------------------------------------------------------------------------
describe('institution registry (Platform Operator)', () => {
  let srv;
  let call;
  let op;

  before(async () => {
    srv = await startServer({}, { operator: true });
    call = srv.call;
    op = await login(call, OPERATOR.email, OPERATOR.password);
  });
  after(() => srv?.stop());

  const patchInst = (id, body) => call(`/operator/institutions/${id}`, { method: 'PATCH', token: op.token, body });

  test('creation refuses duplicate names and acronyms (including former names)', async () => {
    const add = await call('/operator/institutions', { method: 'POST', token: op.token, body: { name: 'Kolej Ujian Satu', acronym: 'KUS', category: 'IPTS', reason: 'test' } });
    assert.equal(add.status, 200, JSON.stringify(add.data));
    assert.match(add.data.institution.code, /^IPTS\d{3}$/);
    assert.equal((await call('/operator/institutions', { method: 'POST', token: op.token, body: { name: 'kolej  ujian satu', category: 'IPTS' } })).status, 409);
    assert.equal((await call('/operator/institutions', { method: 'POST', token: op.token, body: { name: 'Another College', acronym: 'kus', category: 'IPTS' } })).status, 409);
    assert.equal((await call('/operator/institutions', { method: 'POST', token: op.token, body: { name: 'UTM', category: 'IPTA' } })).status, 409, 'an acronym used as a name');
  });

  test('renaming keeps the former name matching; codes are never reused; deactivation preserves links', async () => {
    const ipts = (await call('/institutions?category=IPTS')).data.institutions;
    const kus = ipts.find((i) => i.acronym === 'KUS');
    const r = await patchInst(kus.id, { name: 'Kolej Ujian Satu Antarabangsa', code: 'KUS-01', reason: 'official rename' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const updated = r.data.institutions.find((i) => i.id === kus.id);
    assert.equal(updated.code, 'KUS-01');
    assert.deepEqual(updated.previousNames, ['Kolej Ujian Satu']);
    assert.deepEqual(updated.previousCodes, [kus.code]);
    // The retired code can't be given to anyone else.
    const other = ipts.find((i) => i.acronym === 'MSU');
    assert.equal((await patchInst(other.id, { code: kus.code })).status, 409);
    assert.equal((await patchInst(other.id, { name: 'Kolej Ujian Satu' })).status, 409, 'a former name stays reserved');
    // Old text still links to the renamed institution at sign-up.
    const s = await call('/auth/register', { method: 'POST', body: { role: 'student', name: 'Old Text', email: 'old@kus.example', password: PASSWORD, fieldOfStudy: 'law', university: 'Kolej Ujian Satu' } });
    assert.equal(s.data.user.institutionId, kus.id);
    // Deactivating hides it from sign-up but keeps the student linked.
    assert.equal((await patchInst(kus.id, { status: 'inactive' })).status, 200);
    assert.ok(!(await call('/institutions?category=IPTS')).data.institutions.some((i) => i.id === kus.id));
    assert.equal(readDb(srv).users.find((u) => u.id === s.data.user.id).institutionId, kus.id);
    assert.equal((await patchInst(kus.id, { code: 'bad code!' })).status, 400);
    const actions = (await call(`/operator/audit?targetId=${kus.id}`, { token: op.token })).data.entries.map((e) => e.action);
    assert.deepEqual(actions.sort(), ['institution.created', 'institution.deactivated', 'institution.updated'].sort());
  });

  test('institution requests: rejection needs a reason; approving a duplicate points to the existing entry', async () => {
    const s = (await call('/auth/register', { method: 'POST', body: { role: 'student', name: 'Req', email: 'req@x.example', password: PASSWORD, fieldOfStudy: 'law', institutionRequest: { name: 'Kolej Permohonan', category: 'IPTS' } } })).data;
    const s2 = (await call('/auth/register', { method: 'POST', body: { role: 'student', name: 'Dup', email: 'dup@x.example', password: PASSWORD, fieldOfStudy: 'law', institutionRequest: { name: 'Sunway Uni Typo', category: 'IPTS' } } })).data;
    assert.ok(s.token && s2.token);
    const reqs = readDb(srv).institutionRequests;
    const req1 = reqs.find((r) => r.name === 'Kolej Permohonan');
    const req2 = reqs.find((r) => r.name === 'Sunway Uni Typo');
    const noReason = await call(`/operator/institution-requests/${req1.id}/decision`, { method: 'POST', token: op.token, body: { decision: 'reject' } });
    assert.equal(noReason.status, 400);
    assert.equal(noReason.data.code, 'REASON_REQUIRED');
    assert.equal((await call(`/operator/institution-requests/${req1.id}/decision`, { method: 'POST', token: op.token, body: { decision: 'reject', note: 'Not a higher-education institution' } })).status, 200);
    const dup = await call(`/operator/institution-requests/${req2.id}/decision`, { method: 'POST', token: op.token, body: { decision: 'approve', name: 'Sunway University', category: 'IPTS' } });
    assert.equal(dup.status, 409);
    assert.ok(dup.data.existingInstitutionId);
    const link = await call(`/operator/institution-requests/${req2.id}/decision`, { method: 'POST', token: op.token, body: { decision: 'approve', existingInstitutionId: dup.data.existingInstitutionId } });
    assert.equal(link.status, 200);
    assert.equal(readDb(srv).users.find((u) => u.id === s2.user.id).institutionId, dup.data.existingInstitutionId);
    const audit = (await call('/operator/audit?action=institution_request', { token: op.token })).data.entries;
    assert.ok(audit.some((e) => e.action === 'institution_request.rejected' && e.reason === 'Not a higher-education institution'));
    assert.ok(audit.some((e) => e.action === 'institution_request.approved'));
  });
});

// ---------------------------------------------------------------------------
describe('student IDs are unique within an institution', () => {
  let srv;
  let call;
  let op;
  let inst;
  let jwks;

  before(async () => {
    jwks = await startJwks();
    srv = await startServer({ OAUTH_TEST_JWKS_URL: jwks.url }, { operator: true });
    call = srv.call;
    op = await login(call, OPERATOR.email, OPERATOR.password);
    inst = await institutionsOf(call);
  });
  after(() => {
    srv?.stop();
    jwks?.close();
  });

  test('a duplicate at the same institution is refused (ignoring case and spaces); other institutions may reuse it', async () => {
    const a = await call('/auth/register', { method: 'POST', body: studentBody('First', 'first@student.utm.my', inst.utm, { studentId: 'A21EC0001' }) });
    assert.equal(a.status, 200);
    const dup = await call('/auth/register', { method: 'POST', body: studentBody('Second', 'second@student.utm.my', inst.utm, { studentId: 'a21ec 0001' }) });
    assert.equal(dup.status, 409);
    assert.equal(dup.data.code, 'STUDENT_ID_TAKEN');
    assert.ok(!readDb(srv).users.some((u) => u.email === 'second@student.utm.my'), 'no account created');
    const elsewhere = await call('/auth/register', { method: 'POST', body: studentBody('Other Uni', 'other@siswa.um.edu.my', inst.um, { studentId: 'A21EC0001' }) });
    assert.equal(elsewhere.status, 200, 'the same ID at another institution is fine');
    const g = await call('/auth/oauth/google', {
      method: 'POST',
      body: { idToken: idToken({ sub: 'g-dup', email: 'gdup@gmail.com' }), signup: true, role: 'student', institutionId: inst.utm.id, fieldOfStudy: 'law', studentId: 'A21EC0001' }
    });
    assert.equal(g.status, 409, 'Google sign-up checks too');
  });

  test('moving to an institution where the ID exists is refused; linking by the Operator checks too', async () => {
    const mover = (await call('/auth/register', { method: 'POST', body: studentBody('Mover', 'mover@siswa.um.edu.my', inst.um, { studentId: 'M0001' }) })).data;
    await call('/auth/register', { method: 'POST', body: studentBody('Holder', 'holder@student.utm.my', inst.utm, { studentId: 'M0001' }) });
    const move = await call(`/auth/profile/${mover.user.id}`, { method: 'PUT', token: mover.token, body: { institutionId: inst.utm.id } });
    assert.equal(move.status, 409);
    assert.equal(readDb(srv).users.find((u) => u.id === mover.user.id).institutionId, inst.um.id);
    // An unlinked student whose ID is taken at the target institution.
    const loose = (await call('/auth/register', { method: 'POST', body: { role: 'student', name: 'Loose', email: 'loose@x.example', password: PASSWORD, fieldOfStudy: 'law', studentId: 'M0001', institutionRequest: { name: 'Kolej Sementara', category: 'IPTS' } } })).data;
    const reqId = readDb(srv).institutionRequests.find((r) => r.name === 'Kolej Sementara').id;
    await call(`/operator/institution-requests/${reqId}/decision`, { method: 'POST', token: op.token, body: { decision: 'reject', note: 'duplicate of UTM' } });
    const link = await call(`/operator/users/${loose.user.id}/institution`, { method: 'POST', token: op.token, body: { institutionId: inst.utm.id } });
    assert.equal(link.status, 409);
    assert.equal(link.data.code, 'STUDENT_ID_TAKEN');
  });

  test('ID lookups never cross institutions by accident', async () => {
    const regUtm = await registrarFor(call, op, inst.utm, 'registrar@utm.edu.my');
    // Issuing by student ID finds this institution's student, not the UM one with the same ID.
    const issued = await call('/credentials/issue', { method: 'POST', token: regUtm.token, body: { studentLookup: 'A21EC0001', achievementTitle: 'Dean’s List', competencyDomain: 'Leadership' } });
    assert.equal(issued.status, 200, JSON.stringify(issued.data));
    assert.equal(issued.data.credential.studentUserId, readDb(srv).users.find((u) => u.email === 'first@student.utm.my').id);
    // A recruiter's lookup by an ID two institutions share is ambiguous: no match.
    const rec = await call('/auth/register', { method: 'POST', body: { role: 'recruiter', name: 'R', email: 'r@acme-hiring.com', password: PASSWORD, companyName: 'Acme' } });
    await call(`/admin/access-requests/${rec.data.user.id}/decision`, { method: 'POST', token: op.token, body: { decision: 'approve' } });
    const recruiter = await login(call, 'r@acme-hiring.com');
    assert.equal((await call('/verify', { method: 'POST', token: recruiter.token, body: { candidateLookup: 'A21EC0001' } })).status, 404);
    // Placeholders get platform IDs that are free at the institution, and an email already in use never becomes a second account.
    const ph = await call('/credentials/issue', { method: 'POST', token: regUtm.token, body: { studentLookup: 'new.person@student.utm.my', studentNameOverride: 'New', achievementTitle: 'A', competencyDomain: 'Leadership' } });
    assert.equal(ph.status, 200);
    const recEmail = await call('/credentials/issue', { method: 'POST', token: regUtm.token, body: { studentLookup: 'r@acme-hiring.com', achievementTitle: 'A', competencyDomain: 'Leadership' } });
    assert.equal(recEmail.status, 404);
    assert.equal(readDb(srv).users.filter((u) => u.email === 'r@acme-hiring.com').length, 1);
  });
});

// ---------------------------------------------------------------------------
describe('shared logo & stamp registry', () => {
  let srv;
  let call;
  let op;
  let inst;
  const acc = {};

  before(async () => {
    srv = await startServer({}, { operator: true });
    call = srv.call;
    op = await login(call, OPERATOR.email, OPERATOR.password);
    inst = await institutionsOf(call);
    acc.utm = await registrarFor(call, op, inst.utm, 'registrar@utm.edu.my');
    acc.um = await registrarFor(call, op, inst.um, 'registrar@um.edu.my');
  });
  after(() => srv?.stop());

  test('any registrar can add, change and remove entries; each change is attributed and kept', async () => {
    const add = await call('/admin/logo-registry', {
      method: 'POST',
      token: acc.utm.token,
      body: { name: 'UTM Student Affairs Stamp', issuerEntity: 'HEP UTM', ruleType: 'Stamp Match', minConfidenceThreshold: 85, institutionId: inst.um.id, createdBy: 'someone-else', fileName: '../../evil.png' }
    });
    assert.equal(add.status, 200, JSON.stringify(add.data));
    let rule = readDb(srv).logoRegistry.find((r) => r.name === 'UTM Student Affairs Stamp');
    assert.equal(rule.createdBy, acc.utm.user.id, 'the actor comes from the session');
    assert.equal(rule.createdByInstitutionId, inst.utm.id, 'a client-supplied institution id is ignored');
    assert.equal(rule.fileName, undefined);
    // Another institution's registrar can update it (shared registry).
    const upd = await call(`/admin/logo-registry/${rule.id}`, { method: 'PATCH', token: acc.um.token, body: { minConfidenceThreshold: 90, active: false } });
    assert.equal(upd.status, 200);
    rule = readDb(srv).logoRegistry.find((r) => r.id === rule.id);
    assert.equal(rule.updatedBy, acc.um.user.id);
    assert.equal(rule.history.length, 1);
    assert.equal(rule.history[0].before.minConfidenceThreshold, 85);
    const del = await call(`/admin/logo-registry/${rule.id}`, { method: 'DELETE', token: acc.um.token });
    assert.equal(del.status, 200);
    rule = readDb(srv).logoRegistry.find((r) => r.id === rule.id);
    assert.ok(rule.removedAt, 'removal keeps the entry');
    assert.equal(rule.removedBy, acc.um.user.id);
    assert.ok(!del.data.logoRegistry.some((r) => r.id === rule.id));
    assert.equal((await call(`/admin/logo-registry/${rule.id}`, { method: 'PATCH', token: acc.utm.token, body: { active: true } })).status, 404);
    const actions = (await call(`/operator/audit?targetId=${rule.id}`, { token: op.token })).data.entries.map((e) => e.action).reverse();
    assert.deepEqual(actions, ['logo_registry.created', 'logo_registry.updated', 'logo_registry.removed']);
  });

  test('input is validated; the public status shows no staff ids or history', async () => {
    for (const body of [{ name: '' }, { name: 'A seal', minConfidenceThreshold: 20 }, { name: 'A seal', minConfidenceThreshold: 'abc' }, { name: 'A seal', ruleType: 'x' }]) {
      assert.equal((await call('/admin/logo-registry', { method: 'POST', token: acc.utm.token, body: { issuerEntity: 'X', ruleType: 'Logo Match', ...body } })).status, 400, JSON.stringify(body));
    }
    const status = (await call('/status')).data.logoRegistry;
    assert.ok(status.length > 0);
    for (const r of status) {
      for (const k of ['createdBy', 'updatedBy', 'history', 'removedBy', 'createdByInstitutionId']) assert.equal(r[k], undefined, k);
    }
  });

  test('registry entries play no part in certificate verification', () => {
    const scanner = fs.readFileSync(new URL('../server/services/aiScanner.js', import.meta.url), 'utf8');
    assert.ok(!/logoRegistry/.test(scanner), 'the scanner never reads the logo registry');
  });
});

// ---------------------------------------------------------------------------
describe('tamper-evident audit log', () => {
  test('entries chain by hash; any change, removal, insertion or reordering is detected', () => {
    const state = { auditLog: [] };
    for (let i = 0; i < 5; i++) appendAudit(state, { actor: { id: `u${i}`, role: 'admin' }, action: 'test.event', target: { type: 't', id: `${i}` }, reason: `r${i}` });
    assert.equal(verifyAuditChain(state.auditLog).ok, true);
    const copy = () => JSON.parse(JSON.stringify(state.auditLog));
    const edited = copy();
    edited[2].reason = 'rewritten';
    assert.deepEqual(verifyAuditChain(edited).problems.map((p) => p.seq), [3]);
    const removed = copy();
    removed.splice(1, 1);
    assert.equal(verifyAuditChain(removed).ok, false);
    const swapped = copy();
    [swapped[1], swapped[2]] = [swapped[2], swapped[1]];
    assert.equal(verifyAuditChain(swapped).ok, false);
    // Re-hashing one edited entry still breaks the link to the next one.
    const rehashed = copy();
    rehashed[2].reason = 'rewritten';
    rehashed[2].hash = entryHash(rehashed[2]);
    assert.deepEqual(verifyAuditChain(rehashed).problems.map((p) => p.seq), [4]);
    // Each hash covers the link to the previous entry as well as the content.
    const e = state.auditLog[3];
    assert.notEqual(entryHash({ ...e, prevHash: '1'.repeat(64) }), e.hash);
    assert.notEqual(entryHash({ ...e, seq: 99 }), e.hash);
    // Entries are frozen in memory.
    assert.throws(() => {
      state.auditLog[0].reason = 'x';
    }, TypeError);
  });

  test('sensitive values never enter the log', () => {
    const state = { auditLog: [] };
    const e = appendAudit(state, { action: 'test', details: { email: 'a@b.c', password: 'hunter2', token: 'abc', nested: { refreshToken: 'x', ok: 1 }, proofDataUrl: 'data:', note: 'fine' } });
    assert.deepEqual(e.details, { nested: { ok: 1 }, note: 'fine' });
  });

  test('stored-data tampering is reported by the Operator’s verification', async () => {
    const srv = await startServer({}, {
      operator: true,
      prepare: (dataDir) => {
        const file = path.join(dataDir, 'trusttrace_db.json');
        const db = JSON.parse(fs.readFileSync(file, 'utf8'));
        const state = { auditLog: [] };
        for (let i = 0; i < 3; i++) appendAudit(state, { action: 'test.seed', reason: `entry ${i}` });
        db.auditLog = JSON.parse(JSON.stringify(state.auditLog));
        db.auditLog[1].reason = 'quietly edited';
        fs.writeFileSync(file, JSON.stringify(db));
      }
    });
    try {
      const op = await login(srv.call, OPERATOR.email, OPERATOR.password);
      const v = await srv.call('/operator/audit/verify', { token: op.token });
      assert.equal(v.status, 200);
      assert.equal(v.data.ok, false);
      assert.equal(v.data.problems[0].seq, 2);
    } finally {
      srv.stop();
    }
  });

  test('a live server keeps an intact, append-only log; registrars see only their institution; nobody can edit or delete', async () => {
    const srv = await startServer({}, { operator: true });
    try {
      const call = srv.call;
      const op = await login(call, OPERATOR.email, OPERATOR.password);
      const inst = await institutionsOf(call);
      const regUtm = await registrarFor(call, op, inst.utm, 'registrar@utm.edu.my');
      const regUm = await registrarFor(call, op, inst.um, 'registrar@um.edu.my');
      const s = (await call('/auth/register', { method: 'POST', body: studentBody('Ann', 'ann@student.utm.my', inst.utm) })).data;
      await call('/auth/password', { method: 'PUT', token: s.token, body: { currentPassword: PASSWORD, newPassword: 'another-pass-1' } });
      await call('/operator/institutions', { method: 'POST', token: op.token, body: { name: 'Kolej Audit', category: 'IPTS' } });
      const v = (await call('/operator/audit/verify', { token: op.token })).data;
      assert.equal(v.ok, true);
      assert.ok(v.count >= 6);
      const all = (await call('/operator/audit?limit=500', { token: op.token })).data.entries;
      const actions = new Set(all.map((e) => e.action));
      for (const a of ['account.approved', 'auth.signup_confirmed', 'auth.password_changed', 'institution.created']) assert.ok(actions.has(a), a);
      const text = JSON.stringify(all);
      assert.ok(!text.includes('@'), 'no email addresses');
      assert.ok(!/another-pass-1|password123|"token"|refreshToken/.test(text), 'no passwords or tokens');
      // A registrar sees only entries about their own institution, whatever they ask for.
      const mine = (await call(`/admin/audit?institutionId=${inst.um.id}`, { token: regUtm.token })).data.entries;
      assert.ok(mine.length > 0);
      assert.ok(mine.every((e) => e.institutionId === inst.utm.id));
      assert.ok(!(await call('/admin/audit', { token: regUm.token })).data.entries.some((e) => e.institutionId === inst.utm.id));
      // No way to change or delete entries, for anyone.
      const id = all[0].id;
      for (const [method, p] of [['DELETE', `/operator/audit/${id}`], ['PUT', `/operator/audit/${id}`], ['PATCH', `/operator/audit/${id}`], ['POST', '/operator/audit'], ['DELETE', '/operator/audit'], ['DELETE', `/admin/audit/${id}`]]) {
        assert.equal((await call(p, { method, token: op.token, body: {} })).status, 405, `${method} ${p}`);
      }
      assert.equal((await call('/operator/audit', { token: s.token })).status, 403);
      assert.equal((await call('/operator/audit/verify', { token: op.token })).data.ok, true);
    } finally {
      srv.stop();
    }
  });
});
