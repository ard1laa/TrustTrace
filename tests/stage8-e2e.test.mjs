// Stage 8: END-TO-END INTEGRATION across Stages 1–7 (automated, throwaway
// server and data folder; synthetic people, certificates and keys).
//   • real code paths: sign-up, scanner (OCR off → human review), encrypted
//     originals, Stage 2 review incl. Operator escalation, Stage 5 signing,
//     both QR checks, revocation/reinstatement, expiry, audit chain
//   • IPFS: the MOCK provider (no external service)
//   • blockchain: OFF here (the real-chain lifecycle is tests/stage8-chain.test.mjs)
// Run: npm test
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import sharp from 'sharp';
import { startServer, OPERATOR, JWT_SECRET } from './helpers.mjs';
import { buildOfflineQr, decodeOfflineQr } from '../src/lib/portfolioQr.js';
import { expandCredentialV2, canonicalCredentialV2 } from '../shared/credentialV2.js';
import { verifyDigest, pointFromHex, sha256Hex } from '../src/lib/p256.js';

const PASSWORD = 'password123';
const STAFF_ID = { dataUrl: `data:image/png;base64,${Buffer.from('synthetic-staff-id').toString('base64')}`, fileName: 'staff-id.png', mimeType: 'image/png' };
const SECRET_MARKERS = ['passwordHash', 'privateKeyHex', 'seedPhrase', 'encryptedPrivateKey', 'storageRef', '"sessions"', 'BEGIN PRIVATE KEY'];
let shade = 0;
const certificate = async (label) => {
  shade += 1;
  return sharp({ create: { width: 1000, height: 700, channels: 3, background: { r: 250, g: 246 - (shade % 40), b: 232 } } })
    .composite([{ input: Buffer.from(`<svg width="1000" height="700"><text x="120" y="300" font-size="44">Certificate of Participation</text><text x="120" y="380" font-size="32">${label} ${shade}</text></svg>`), top: 0, left: 0 }])
    .png()
    .toBuffer();
};
const until = async (fn, ms = 10000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return null;
    await new Promise((r) => setTimeout(r, 200));
  }
};

describe('Stage 8 — all four roles, end to end (automated integration)', () => {
  let srv;
  let call;
  const w = {};
  const responses = []; // every response body, scanned for secrets at the end
  const api = async (p, opts) => {
    const r = await call(p, opts);
    responses.push(JSON.stringify(r.data));
    return r;
  };
  const login = async (email, password = PASSWORD) => (await api('/auth/login', { method: 'POST', body: { email, password } })).data;
  const readDb = () => JSON.parse(fs.readFileSync(path.join(srv.dataDir, 'trusttrace_db.json'), 'utf8'));
  const credIn = (id) => readDb().credentials.find((c) => c.id === id);
  const upload = (who, bytes, fileName = 'certificate.png') =>
    api('/certificates/verify-upload', { method: 'POST', token: who.token, body: { fileBase64: `data:image/png;base64,${bytes.toString('base64')}`, fileName, mimeType: 'image/png' } });
  const issueFromScan = (who, scan, title, issuer) =>
    api('/credentials/issue', { method: 'POST', token: who.token, body: { achievementTitle: title, issuingOrganization: issuer, competencyDomain: 'Leadership', issuanceDate: '2026-03-01', scanToken: scan.scanToken } });
  const review = (who, id, decision, reason) => api(`/credentials/${id}/review`, { method: 'POST', token: who.token, body: { decision, reason } });
  const original = async (who, id) => {
    const m = await api(`/credentials/${id}/original`, { token: who.token });
    if (m.status !== 200) return { status: m.status };
    const res = await fetch(`${srv.base}/credentials/${id}/original/content`, { headers: { Authorization: `Bearer ${who.token}`, 'X-Original-Grant': m.data.access.grant } });
    return { status: res.status, bytes: Buffer.from(await res.arrayBuffer()), role: m.data.viewerRole };
  };

  before(async () => {
    srv = await startServer({ OCR_PROVIDER: 'none', IPFS_PROVIDER: 'mock' }, { operator: true });
    call = srv.call;
    w.op = await login(OPERATOR.email, OPERATOR.password);
    const ipta = (await api('/institutions?category=IPTA')).data.institutions;
    for (const a of ['UTM', 'UM', 'UiTM']) w[a] = ipta.find((i) => i.acronym === a);
    for (const [key, inst] of [['regUtm', w.UTM], ['regUm', w.UM], ['regUitm', w.UiTM]]) {
      const email = `registrar@${inst.acronym.toLowerCase()}.edu.my`;
      const r = await api('/auth/register', { method: 'POST', body: { role: 'admin', name: `Synthetic Registrar ${inst.acronym}`, email, password: PASSWORD, institutionId: inst.id, verificationProof: STAFF_ID } });
      assert.equal(r.data.user.accountStatus, 'pending_verification', 'registrars start pending');
      assert.equal((await api(`/admin/access-requests/${r.data.user.id}/decision`, { method: 'POST', token: w.op.token, body: { decision: 'approve' } })).status, 200);
      w[key] = await login(email);
    }
  });
  after(() => srv?.stop());

  // ------------------------------------------------------------- student
  test('student: signs up (email confirmed) choosing their institution; an unlisted institution goes to the Operator', async () => {
    const r = await api('/auth/register', { method: 'POST', body: { role: 'student', name: 'Siti Synthetic', email: 'siti.synthetic@student.utm.my', password: PASSWORD, fieldOfStudy: 'computer-science', institutionId: w.UTM.id } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    w.siti = r.data;
    assert.equal(w.siti.user.institutionId, w.UTM.id);
    assert.match(w.siti.user.did, /^did:trusttrace:subject:[a-f0-9]{32}$/);
    assert.equal((await api('/auth/register', { method: 'POST', body: { role: 'student', name: 'No Choice', email: 'nochoice@student.example', password: PASSWORD } })).status, 400, 'an institution must be chosen');
    // "My institution is not listed": a request only the Platform Operator can approve.
    const asked = await api('/auth/register', { method: 'POST', body: { role: 'student', name: 'Nadia Synthetic', email: 'nadia.synthetic@student.example', password: PASSWORD, institutionRequest: { name: 'Kolej Sintetik Ujian', category: 'IPTS' } } });
    assert.equal(asked.status, 200, JSON.stringify(asked.data));
    assert.equal(asked.data.user.institutionId, null);
    const requestId = asked.data.user.pendingInstitutionRequest.id;
    assert.equal((await api(`/operator/institution-requests/${requestId}/decision`, { method: 'POST', token: w.regUtm.token, body: { decision: 'approve' } })).status, 403);
    const ok = await api(`/operator/institution-requests/${requestId}/decision`, { method: 'POST', token: w.op.token, body: { decision: 'approve', acronym: 'KSU' } });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    const nadia = await login('nadia.synthetic@student.example');
    assert.equal(nadia.user.institutionId, ok.data.institution.id, 'linked after approval');
    // Another registrar cannot move a student to their institution.
    assert.equal((await api(`/auth/profile/${w.siti.user.id}`, { method: 'PUT', token: w.regUm.token, body: { institutionId: w.UM.id } })).status, 403);
  });

  test('student: uploads a synthetic certificate → detection runs → human review (no OCR = inconclusive), original kept encrypted', async () => {
    w.cert1 = await certificate('Synthetic Leadership Camp');
    const scan = await upload(w.siti, w.cert1);
    assert.equal(scan.status, 200, JSON.stringify(scan.data));
    assert.equal(scan.data.forensics.outcome, 'inconclusive');
    assert.equal(scan.data.forensics.passed, true);
    assert.ok(scan.data.forensics.checks?.length >= 6 || scan.data.forensics.gates?.length >= 6 || scan.data.forensics.checksSummary, 'structured check results');
    assert.equal(scan.data.originalStored, true);
    const issued = await issueFromScan(w.siti, scan.data, 'Synthetic Leadership Camp', 'Universiti Teknologi Malaysia');
    assert.equal(issued.status, 200, JSON.stringify(issued.data));
    w.c1 = issued.data.credential;
    assert.equal(w.c1.state, 'Draft');
    assert.equal(w.c1.verifiableCredential, null, 'not signed before an institution approves');
    assert.equal(w.c1.original.available, true);
    const view = await original(w.siti, w.c1.id);
    assert.ok(view.bytes.equals(w.cert1), 'the student reopens the exact file');
    const blob = fs.readdirSync(path.join(srv.dataDir, 'originals'), { recursive: true }).find((f) => f.endsWith('.ttenc'));
    assert.ok(blob && !fs.readFileSync(path.join(srv.dataDir, 'originals', blob)).includes(w.cert1.subarray(0, 64)), 'stored encrypted');
  });

  // ----------------------------------------------------------- registrar
  test('registrar: sees only their institution’s submissions, opens the original, approves → credential signed (Stage 5) by their institution', async () => {
    const utmView = (await api('/users', { token: w.regUtm.token })).data;
    const seen = utmView.credentials.find((c) => c.id === w.c1.id);
    assert.ok(seen && seen.original.available);
    assert.ok(!(await api('/users', { token: w.regUm.token })).data.credentials.some((c) => c.id === w.c1.id), 'UM sees nothing of a UTM-only submission');
    assert.equal((await original(w.regUm, w.c1.id)).status, 404);
    const o = await original(w.regUtm, w.c1.id);
    assert.equal(o.role, 'registrar');
    assert.ok(o.bytes.equals(w.cert1));
    assert.equal((await review(w.regUtm, w.c1.id, 'reject', '')).status, 400, 'a rejection needs a reason');
    const ok = await review(w.regUtm, w.c1.id, 'approve', 'Confirmed against the camp attendance list');
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    const c = credIn(w.c1.id);
    assert.equal(c.state, 'Locked');
    assert.equal(c.verifiableCredential.schema, 'trusttrace-credential-v2');
    assert.match(c.verifiableCredential.verificationMethod, new RegExp(`^did:trusttrace:institution:${w.UTM.code.toLowerCase()}#key-1$`));
    assert.match(c.subjectRef, /^did:trusttrace:subject:/);
    assert.ok(!JSON.stringify(c.verifiableCredential).includes('Siti'), 'no personal data signed');
  });

  test('student: sees the issued credential, both QR codes verify, sharing control works', async () => {
    const mine = (await api('/users', { token: w.siti.token })).data.credentials;
    w.c1 = mine.find((c) => c.id === w.c1.id);
    assert.equal(w.c1.state, 'Locked');
    // Quick scan (online): anonymous verifier.
    const link = await api('/share-links', { method: 'POST', token: w.siti.token, body: { kind: 'credential', credentialId: w.c1.id } });
    const quick = await api('/verify', { method: 'POST', body: { candidateLookup: `https://trusttrace.example${link.data.path}` } });
    assert.equal(quick.data.verification.overallValid, true);
    assert.equal(quick.data.candidate.name, 'Siti Synthetic');
    assert.equal(quick.data.candidate.studentId, undefined);
    assert.ok(!JSON.stringify(quick.data).includes('"original"'), 'QR verification never exposes originals');
    // Offline QR: verify on "the device" with only public keys, then the live status.
    const qr = buildOfflineQr([w.c1], 'https://trusttrace.example');
    assert.equal(qr.count, 1);
    const keys = new Map((await api('/did/registry')).data.institutions.flatMap((d) => d.verificationMethod.map((m) => [m.id, pointFromHex(m.publicKeyHex)])));
    const vc = expandCredentialV2(decodeOfflineQr(qr.url).c[0]);
    const hash = sha256Hex(canonicalCredentialV2(vc));
    const sig = Buffer.from(vc.proof.proofValue, 'base64url').toString('hex');
    assert.equal(verifyDigest(hash, sig.slice(0, 64), sig.slice(64), keys.get(vc.verificationMethod)), true, 'offline signature check');
    const live = await api('/verify/status', { method: 'POST', body: { credentials: [{ id: vc.id, hash: `0x${hash}` }] } });
    assert.deepEqual([live.data.results[0].status, live.data.results[0].valid, live.data.results[0].expired], ['registered', true, false]);
    assert.equal(live.data.results[0].chain, undefined, 'blockchain off → no chain field');
    w.c1vc = vc;
    w.c1hash = `0x${hash}`;
  });

  // ----------------------------------------------------------- recruiter
  test('recruiter: approved only by the Operator; sees the original only while the student shares it', async () => {
    const r = await api('/auth/register', { method: 'POST', body: { role: 'recruiter', name: 'Rafi Recruiter', email: 'rafi@synthetic-hiring.example', password: PASSWORD, companyName: 'Synthetic Hiring' } });
    assert.equal((await api(`/admin/access-requests/${r.data.user.id}/decision`, { method: 'POST', token: w.regUtm.token, body: { decision: 'approve' } })).status, 403, 'a registrar cannot approve recruiters');
    w.pending = r.data;
    assert.equal((await api('/recruiter/search?q=Siti', { token: w.pending.token })).status, 403, 'pending recruiters cannot search');
    assert.equal((await api(`/admin/access-requests/${r.data.user.id}/decision`, { method: 'POST', token: w.op.token, body: { decision: 'approve' } })).status, 200);
    w.rafi = await login('rafi@synthetic-hiring.example');
    const search = await api('/recruiter/search?q=Siti', { token: w.rafi.token });
    assert.ok(search.data.students.some((s) => s.id === w.siti.user.id));
    assert.equal(search.data.students[0].did, undefined);
    assert.equal((await original(w.rafi, w.c1.id)).status, 404, 'not shared by default');
    assert.equal((await api(`/credentials/${w.c1.id}/original/sharing`, { method: 'PATCH', token: w.siti.token, body: { shared: true } })).status, 200);
    const o = await original(w.rafi, w.c1.id);
    assert.equal(o.status, 200);
    assert.ok(o.bytes.equals(w.cert1));
    assert.equal((await api(`/credentials/${w.c1.id}/original/sharing`, { method: 'PATCH', token: w.siti.token, body: { shared: false } })).status, 200);
    assert.equal((await original(w.rafi, w.c1.id)).status, 404, 'sharing off takes effect immediately');
    // A forged, expired viewing grant is refused (grants last 2 minutes).
    const m = await api(`/credentials/${w.c1.id}/original`, { token: w.siti.token });
    const key = crypto.createHash('sha256').update(`${JWT_SECRET}:private-payload`).digest();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const sid = JSON.parse(Buffer.from(w.siti.token.split('.')[1], 'base64url')).sid;
    const ct = Buffer.concat([cipher.update(JSON.stringify({ p: { kind: 'original-view', userId: w.siti.user.id, sessionId: sid, credentialId: w.c1.id, objectId: credIn(w.c1.id).original.objectId }, exp: Math.floor(Date.now() / 1000) - 1 })), cipher.final()]);
    const expired = `p1.${iv.toString('base64url')}.${ct.toString('base64url')}.${cipher.getAuthTag().toString('base64url')}`;
    assert.ok(m.data.access.grant);
    assert.equal((await fetch(`${srv.base}/credentials/${w.c1.id}/original/content`, { headers: { Authorization: `Bearer ${w.siti.token}`, 'X-Original-Grant': expired } })).status, 410);
    // Private credential → hidden from recruiters' lookups too.
    await api(`/credentials/${w.c1.id}/privacy`, { method: 'PATCH', token: w.siti.token, body: { isPublic: false } });
    assert.equal((await api('/verify', { method: 'POST', token: w.rafi.token, body: { credentialId: w.c1.id } })).status, 404);
    await api(`/credentials/${w.c1.id}/privacy`, { method: 'PATCH', token: w.siti.token, body: { isPublic: true } });
  });

  // ------------------------------------------- cross-institution + operator
  test('cross-institution review: disagreement escalates to the Operator, whose decision is final', async () => {
    const scan = await upload(w.siti, await certificate('Synthetic Inter-University Hackathon'));
    const issued = await issueFromScan(w.siti, scan.data, 'Synthetic Inter-University Hackathon', 'Universiti Malaya');
    w.c2 = issued.data.credential;
    assert.equal(credIn(w.c2.id).review.organiserInstitutionId, w.UM.id);
    const umSees = (await api('/users', { token: w.regUm.token })).data.credentials.find((c) => c.id === w.c2.id);
    assert.equal(umSees.reviewRole, 'organiser');
    assert.equal(umSees.studentId, undefined, 'the organiser does not get the student ID');
    assert.equal((await review(w.regUitm, w.c2.id, 'approve', 'x')).status, 404, 'an unrelated institution cannot review');
    assert.equal((await review(w.regUtm, w.c2.id, 'approve', 'Student enrolled; certificate looks right')).status, 200);
    assert.equal(credIn(w.c2.id).state, 'Locked');
    assert.equal((await review(w.regUm, w.c2.id, 'reject', 'Not on our participant list')).status, 200);
    assert.equal(credIn(w.c2.id).review.status, 'conflict');
    assert.equal(credIn(w.c2.id).isPublic, false);
    const queue = await api('/operator/reviews', { token: w.op.token });
    assert.ok(queue.data.escalated.some((c) => c.id === w.c2.id));
    assert.equal((await api(`/operator/reviews/${w.c2.id}/decision`, { method: 'POST', token: w.op.token, body: { decision: 'approve', reason: 'Organiser list was incomplete; confirmed by email' } })).status, 200);
    const final = credIn(w.c2.id);
    assert.deepEqual([final.review.status, final.state], ['resolved', 'Locked']);
    assert.equal((await api(`/credentials/${w.c2.id}/revoke`, { method: 'POST', token: w.regUm.token, body: { reason: 'x' } })).status, 404, 'the organiser cannot revoke');
  });

  test('revocation and reinstatement change what every verifier sees', async () => {
    assert.equal((await api(`/credentials/${w.c1.id}/revoke`, { method: 'POST', token: w.regUtm.token, body: { reason: 'Synthetic test revocation' } })).status, 200);
    const rv = await api('/verify/status', { method: 'POST', body: { credentials: [{ id: w.c1vc.id, hash: w.c1hash }] } });
    assert.deepEqual([rv.data.results[0].revoked, rv.data.results[0].valid], [true, false]);
    const reg = await api('/verify', { method: 'POST', token: w.regUtm.token, body: { credentialId: w.c1.id } });
    assert.equal(reg.data.verification.overallValid, false);
    assert.equal((await api(`/credentials/${w.c1.id}/state`, { method: 'PATCH', token: w.regUtm.token, body: { state: 'Locked' } })).status, 200);
    const back = await api('/verify/status', { method: 'POST', body: { credentials: [{ id: w.c1vc.id, hash: w.c1hash }] } });
    assert.equal(back.data.results[0].valid, true);
  });

  test('expiry: a registrar may set validUntil; past it the credential is reported expired everywhere', async () => {
    const past = await api('/credentials/issue', { method: 'POST', token: w.regUtm.token, body: { studentUserId: w.siti.user.id, achievementTitle: 'Synthetic First Aid', competencyDomain: 'Leadership', validUntil: '2020-01-01' } });
    assert.equal(past.status, 400);
    assert.equal(past.data.code, 'INVALID_EXPIRY');
    const soon = new Date(Date.now() + 2500).toISOString();
    const r = await api('/credentials/issue', { method: 'POST', token: w.regUtm.token, body: { studentUserId: w.siti.user.id, achievementTitle: 'Synthetic First Aid', competencyDomain: 'Leadership', validUntil: soon } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const vc = r.data.credential.verifiableCredential;
    assert.equal(vc.validUntil, soon, 'validUntil is a signed field');
    const before = await api('/verify', { method: 'POST', token: w.regUtm.token, body: { credentialId: r.data.credential.id } });
    assert.equal(before.data.verification.overallValid, true);
    await new Promise((res) => setTimeout(res, 3000));
    const afterV = await api('/verify', { method: 'POST', token: w.regUtm.token, body: { credentialId: r.data.credential.id } });
    assert.equal(afterV.data.verification.overallValid, false);
    assert.equal(afterV.data.verification.expired, true);
    assert.match(afterV.data.verification.steps.step5_tokenState.statusLabel, /^EXPIRED/);
    assert.equal(afterV.data.verification.steps.step4_ecdsaMath.passed, true, 'the signature itself is still intact');
    const hash = `0x${sha256Hex(canonicalCredentialV2(vc))}`;
    const st = await api('/verify/status', { method: 'POST', body: { credentials: [{ id: vc.id, hash }] } });
    assert.deepEqual([st.data.results[0].expired, st.data.results[0].valid], [true, false]);
  });

  test('tampering is detected: a modified credential and an invalid signature', async () => {
    const vc = credIn(w.c1.id).verifiableCredential;
    const modified = structuredClone(vc);
    modified.credentialSubject.achievement.title += ' (edited)';
    const presented = await api('/verify', { method: 'POST', body: { rawVcJson: modified } });
    assert.equal(presented.data.registry.status, 'mismatch');
    assert.equal(presented.data.verification.overallValid, false);
    const tampered = await api('/verify', { method: 'POST', token: w.siti.token, body: { credentialId: w.c1.id, simulateTamper: true } });
    assert.equal(tampered.data.verification.steps.step4_ecdsaMath.passed, false);
  });

  test('registrar: shared logo/stamp registry with history; students and recruiters cannot change it', async () => {
    const add = await api('/admin/logo-registry', { method: 'POST', token: w.regUtm.token, body: { name: 'Synthetic UTM Seal', issuerEntity: 'UTM', ruleType: 'Stamp Match', minConfidenceThreshold: 85 } });
    assert.equal(add.status, 200, JSON.stringify(add.data));
    const rule = add.data.logoRegistry.find((x) => x.name === 'Synthetic UTM Seal');
    for (const who of [w.siti, w.rafi]) assert.equal((await api('/admin/logo-registry', { method: 'POST', token: who.token, body: { name: 'X', issuerEntity: 'X', ruleType: 'Logo Match' } })).status, 403);
    assert.equal((await api(`/admin/logo-registry/${rule.id}`, { method: 'DELETE', token: w.regUtm.token, body: { reason: 'Synthetic test' } })).status, 200);
    assert.ok(readDb().logoRegistry.find((x) => x.id === rule.id).history?.length >= 1 || readDb().logoRegistry.find((x) => x.id === rule.id).active === false);
  });

  test('operator: registry edits (incl. a code change) keep issuer identities stable; IPFS and blockchain administration', async () => {
    const didBefore = credIn(w.c1.id).verifiableCredential.issuer.id;
    const edit = await api(`/operator/institutions/${w.UTM.id}`, { method: 'PATCH', token: w.op.token, body: { code: 'UTM-SYN-001', reason: 'Synthetic code change test' } });
    assert.equal(edit.status, 200, JSON.stringify(edit.data));
    const v = await api('/verify', { method: 'POST', token: w.regUtm.token, body: { credentialId: w.c1.id } });
    assert.equal(v.data.verification.overallValid, true, 'still valid after the code change');
    const fresh = await api('/credentials/issue', { method: 'POST', token: w.regUtm.token, body: { studentUserId: w.siti.user.id, achievementTitle: 'Synthetic After Code Change', competencyDomain: 'Leadership' } });
    assert.equal(fresh.data.credential.verifiableCredential.issuer.id, didBefore, 'the issuer DID is stable');
    // IPFS: approved public asset only; a credential export is refused.
    const png = await sharp({ create: { width: 400, height: 280, channels: 3, background: '#fffaf0' } }).png().toBuffer();
    const pub = await api('/operator/ipfs/assets', { method: 'POST', token: w.op.token, body: { fileBase64: png.toString('base64'), fileName: 'blank-template.png', mimeType: 'image/png', category: 'certificate-template', assetKey: 'synthetic-blank-template', attestation: { dataClassification: 'public', containsPersonalData: false, notAnOriginalCertificate: true } } });
    assert.equal(pub.status, 200, JSON.stringify(pub.data));
    const vcJson = Buffer.from(JSON.stringify(credIn(w.c1.id).verifiableCredential));
    const refused = await api('/operator/ipfs/assets', { method: 'POST', token: w.op.token, body: { fileBase64: vcJson.toString('base64'), fileName: 'vc.json', mimeType: 'application/json', category: 'public-metadata', assetKey: 'vc-export', attestation: { dataClassification: 'public', containsPersonalData: false, notAnOriginalCertificate: true } } });
    assert.equal(refused.status, 422);
    assert.equal((await api('/operator/ipfs/assets', { method: 'POST', token: w.regUtm.token, body: {} })).status, 403);
    const chain = await api('/operator/blockchain/status', { token: w.op.token });
    assert.equal(chain.data.state, 'disabled');
    assert.equal((await api('/operator/blockchain/status', { token: w.regUtm.token })).status, 403);
  });

  test('audit log: the actions above are recorded, the hash chain verifies, registrars see only their institution', async () => {
    const verify = await api('/operator/audit/verify', { token: w.op.token });
    assert.equal(verify.data.ok, true, JSON.stringify(verify.data));
    const actions = new Set(readDb().auditLog.map((e) => e.action));
    for (const a of ['account.approved', 'credential.submitted_for_review', 'credential.review_decision', 'credential.review_conflict', 'credential.review_resolved', 'institution_key.initialized', 'original.viewed', 'original.sharing_enabled', 'original.sharing_disabled', 'credential.revoked', 'credential.state_changed', 'logo_registry.created', 'logo_registry.removed', 'ipfs.asset_published', 'ipfs.upload_refused']) {
      assert.ok(actions.has(a), a);
    }
    const um = await api('/admin/audit', { token: w.regUm.token });
    assert.ok(um.data.entries.every((e) => !e.institutionId || e.institutionId === w.UM.id), 'registrars only see their institution’s entries');
    assert.equal((await api('/operator/audit', { token: w.regUtm.token })).status, 403);
  });

  test('security headers, CORS and no secrets in any response or log', async () => {
    const res = await fetch(`${srv.base}/status`);
    assert.match(res.headers.get('content-security-policy') || '', /default-src 'self'/);
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(res.headers.get('referrer-policy'));
    assert.equal(res.headers.get('x-powered-by'), null);
    for (const body of responses) for (const m of SECRET_MARKERS) assert.ok(!body.includes(m), `${m} in a response`);
    const log = srv.log();
    for (const t of [w.siti.token, w.op.token]) assert.ok(!log.includes(t.slice(-24)), 'no tokens in logs');
    assert.ok(!log.includes(w.cert1.toString('base64').slice(0, 64)), 'no file contents in logs');
  });
});

// ---------------------------------------------------------------------------
describe('Stage 8 — degraded services (automated integration)', () => {
  test('no keyring, IPFS misconfigured, blockchain unreachable, strict rate limits: the app stays up and says so', async () => {
    const accounts = path.join(fs.mkdtempSync(path.join((await import('os')).tmpdir(), 'tt-s8-')), 'accounts.json');
    const { Wallet } = await import('ethers');
    const admin = Wallet.createRandom();
    fs.writeFileSync(accounts, JSON.stringify({ admin: { address: admin.address, privateKey: admin.privateKey }, issuers: {} }), { mode: 0o600 });
    const srv = await startServer(
      { KEYRING_ENCRYPTION_KEY: '', IPFS_PROVIDER: 'pinata', RATE_LIMIT_MULTIPLIER: '1', BLOCKCHAIN_PROVIDER: 'besu', BESU_RPC_URL: 'http://127.0.0.1:9', BESU_CHAIN_ID: '20261201', BESU_REGISTRY_ADDRESS: '0x' + '42'.repeat(20), BESU_DEV_ACCOUNTS_FILE: accounts, BESU_RPC_TIMEOUT_MS: '800' },
      { operator: true }
    );
    try {
      const op = (await srv.call('/auth/login', { method: 'POST', body: { email: OPERATOR.email, password: OPERATOR.password } })).data;
      const utm = (await srv.call('/institutions?category=IPTA')).data.institutions.find((i) => i.acronym === 'UTM');
      const reg = await srv.call('/auth/register', { method: 'POST', body: { role: 'admin', name: 'Synthetic Registrar', email: 'registrar@utm.edu.my', password: PASSWORD, institutionId: utm.id, verificationProof: STAFF_ID } });
      await srv.call(`/admin/access-requests/${reg.data.user.id}/decision`, { method: 'POST', token: op.token, body: { decision: 'approve' } });
      const registrar = (await srv.call('/auth/login', { method: 'POST', body: { email: 'registrar@utm.edu.my', password: PASSWORD } })).data;
      const student = (await srv.call('/auth/register', { method: 'POST', body: { role: 'student', name: 'Synthetic Student', email: 'syn@student.utm.my', password: PASSWORD, institutionId: utm.id } })).data;
      // Missing signing key: nothing is issued (no fallback key).
      const issue = await srv.call('/credentials/issue', { method: 'POST', token: registrar.token, body: { studentUserId: student.user.id, achievementTitle: 'X', competencyDomain: 'Leadership' } });
      assert.equal(issue.status, 503);
      assert.equal(issue.data.code, 'SIGNING_DISABLED');
      // IPFS misconfigured (Pinata without credentials): reported, nothing published.
      const ipfs = await srv.call('/operator/ipfs/status', { token: op.token });
      assert.equal(ipfs.data.enabled, false);
      assert.ok(ipfs.data.problems.some((p) => /PINATA_JWT/.test(p)));
      assert.equal((await srv.call('/operator/ipfs/assets', { method: 'POST', token: op.token, body: { assetKey: 'abc-def' } })).status, 503);
      // Blockchain unreachable: reported as unavailable (never as success).
      const chain = await srv.call('/operator/blockchain/status', { token: op.token });
      assert.equal(chain.data.health.state, 'unavailable');
      assert.equal((await srv.call(`/operator/blockchain/institutions/${utm.id}/register`, { method: 'POST', token: op.token, body: { reason: 'Synthetic' } })).status, 409, 'no Stage 5 identity yet → nothing sent');
      // Rate limit on sign-in (multiplier 1 here).
      let limited = 0;
      for (let i = 0; i < 25; i++) if ((await srv.call('/auth/login', { method: 'POST', body: { email: 'nobody@example.org', password: 'wrong' } })).status === 429) limited += 1;
      assert.ok(limited > 0, 'sign-in attempts are rate limited');
    } finally {
      srv.stop();
    }
  });
});
