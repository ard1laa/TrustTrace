// Stage 13 — the FYP demonstration scenarios A–J as executable tests.
// Throwaway servers and synthetic data only. Scenarios that need the real
// local Besu chain (A-on-chain, E-on-chain) run with TRUSTTRACE_BESU_TESTS=1
// and a running network (npm run chain -- start); everything else always runs.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { startServer, OPERATOR, ROOT } from './helpers.mjs';
import { canonicalCredentialV2 } from '../shared/credentialV2.js';
import { sha256Hex } from '../src/lib/p256.js';

const PW = 'password123';
const STAFF = { dataUrl: `data:image/png;base64,${Buffer.from('synthetic-staff-id').toString('base64')}`, fileName: 'id.png', mimeType: 'image/png' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CHAIN = process.env.TRUSTTRACE_BESU_TESTS === '1';
let shade = 0;
const certificatePng = (label) => {
  shade += 1;
  return sharp({ create: { width: 900, height: 640, channels: 3, background: { r: 240, g: 236 - (shade % 40), b: 222 } } })
    .composite([{ input: Buffer.from(`<svg width="900" height="640"><text x="60" y="300" font-size="40">${label} ${shade}</text></svg>`), top: 0, left: 0 }])
    .png()
    .toBuffer();
};

// A small world: UTM and UM registrars, two students, an approved recruiter.
async function world(srv) {
  const { call } = srv;
  const login = async (email, password = PW) => (await call('/auth/login', { method: 'POST', body: { email, password } })).data;
  const w = { call, srv, op: await login(OPERATOR.email, OPERATOR.password) };
  const ipta = (await call('/institutions?category=IPTA')).data.institutions;
  w.UTM = ipta.find((i) => i.acronym === 'UTM');
  w.UM = ipta.find((i) => i.acronym === 'UM');
  for (const [k, inst] of [['regUTM', w.UTM], ['regUM', w.UM]]) {
    const email = `registrar@${inst.acronym.toLowerCase()}.edu.my`;
    const r = await call('/auth/register', { method: 'POST', body: { role: 'admin', name: `Synthetic Registrar ${inst.acronym}`, email, password: PW, institutionId: inst.id, verificationProof: STAFF } });
    await call(`/admin/access-requests/${r.data.user.id}/decision`, { method: 'POST', token: w.op.token, body: { decision: 'approve' } });
    w[k] = await login(email);
  }
  const rr = await call('/auth/register', { method: 'POST', body: { role: 'recruiter', name: 'Rita Synthetic', email: 'rita@synthetic-hiring.example', password: PW, companyName: 'Synthetic Hiring' } });
  await call(`/admin/access-requests/${rr.data.user.id}/decision`, { method: 'POST', token: w.op.token, body: { decision: 'approve' } });
  w.rec = await login('rita@synthetic-hiring.example');
  w.alice = (await call('/auth/register', { method: 'POST', body: { role: 'student', name: 'Alice Synthetic', email: 'alice@student.utm.my', password: PW, institutionId: w.UTM.id, studentId: 'SYN-A01', fieldOfStudy: 'computer-science' } })).data;
  w.bob = (await call('/auth/register', { method: 'POST', body: { role: 'student', name: 'Bob Synthetic', email: 'bob@siswa.um.edu.my', password: PW, institutionId: w.UM.id, studentId: 'SYN-B01' } })).data;
  w.db = () => JSON.parse(fs.readFileSync(path.join(srv.dataDir, 'trusttrace_db.json'), 'utf8'));
  w.cred = (id) => w.db().credentials.find((c) => c.id === id);
  w.audit = () => w.db().auditLog;
  w.upload = async (student, { title, issuer }) => {
    const png = await certificatePng(title);
    const up = await call('/certificates/verify-upload', { method: 'POST', token: student.token, body: { fileBase64: png.toString('base64'), fileName: 'certificate.png', mimeType: 'image/png' } });
    assert.equal(up.status, 200, JSON.stringify(up.data));
    const issued = await call('/credentials/issue', { method: 'POST', token: student.token, body: { achievementTitle: title, issuingOrganization: issuer, competencyDomain: 'Leadership', issuanceDate: '2026-03-01', scanToken: up.data.scanToken } });
    assert.equal(issued.status, 200, JSON.stringify(issued.data));
    return { credential: issued.data.credential, scan: up.data, png };
  };
  w.review = (token, id, decision, reason) => call(`/credentials/${id}/review`, { method: 'POST', token, body: { decision, reason } });
  w.issue = (body) => call('/credentials/issue', { method: 'POST', token: w.regUTM.token, body: { studentUserId: w.alice.user.id, competencyDomain: 'Leadership', issuanceDate: '2026-02-01', ...body } });
  w.verify = (credentialId, token = w.rec.token) => call('/verify', { method: 'POST', token, body: { credentialId } });
  w.qr = (sharePath) => call('/verify', { method: 'POST', body: { candidateLookup: `https://trusttrace.example${sharePath}` } });
  w.live = (vc) => call('/verify/status', { method: 'POST', body: { credentials: [{ id: vc.id.replace(/^urn:trusttrace:credential:/, ''), hash: `0x${sha256Hex(canonicalCredentialV2(vc))}` }] } });
  w.share = async (id) => (await call('/share-links', { method: 'POST', token: w.alice.token, body: { kind: 'credential', credentialId: id } })).data;
  return w;
}

// ===========================================================================
describe('Scenarios A–F, H–J (local services; blockchain off, IPFS off)', () => {
  let srv;
  let w;
  before(async () => {
    srv = await startServer({ OCR_PROVIDER: 'none' }, { operator: true });
    w = await world(srv);
  });
  after(() => srv?.stop());

  test('A. upload → registrar review → approve → institution signs → student holds it → recruiter verifies via QR', async () => {
    const { credential } = await w.upload(w.alice, { title: 'Synthetic Robotics Workshop', issuer: 'Universiti Teknologi Malaysia' });
    assert.equal(credential.state, 'Draft', 'the student\'s upload waits for the registrar');
    const pending = await w.call('/users', { token: w.regUTM.token });
    assert.ok(pending.data.credentials.some((c) => c.id === credential.id && c.awaitingYourDecision), 'it is in the registrar\'s queue');
    const ok = await w.review(w.regUTM.token, credential.id, 'approve', 'Participation confirmed');
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    const stored = w.cred(credential.id);
    assert.equal(stored.state, 'Locked');
    assert.match(stored.verifiableCredential.proof.verificationMethod, new RegExp(`${w.UTM.code.toLowerCase()}#key-1$`), 'signed with UTM\'s own key');
    const mine = await w.call('/users', { token: w.alice.token });
    assert.ok(mine.data.credentials.some((c) => c.id === credential.id && c.state === 'Locked'), 'the student sees the verified credential');
    const link = await w.share(credential.id);
    const qr = await w.qr(link.path);
    assert.equal(qr.data.verification.overallValid, true);
    assert.equal(qr.data.signingKey.keyId, stored.verifiableCredential.proof.verificationMethod);
    w.aId = credential.id;
    w.aLink = link;
  });

  test('B. an uncertain upload goes to review; the registrar rejects it with a reason; the rejection is audited and nothing is valid', async () => {
    const { credential, scan } = await w.upload(w.alice, { title: 'Synthetic Suspicious Award', issuer: 'Universiti Teknologi Malaysia' });
    assert.notEqual(scan.forensics?.outcome, 'verified', 'not auto-verified');
    assert.equal(credential.state, 'Draft');
    assert.equal((await w.review(w.regUTM.token, credential.id, 'reject')).status, 400, 'a rejection needs a reason');
    const r = await w.review(w.regUTM.token, credential.id, 'reject', 'Certificate number not in our records');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const entry = w.audit().find((e) => e.action === 'credential.review_decision' && e.target?.id === credential.id);
    assert.ok(entry);
    assert.equal(entry.reason || entry.details?.reason, 'Certificate number not in our records');
    assert.notEqual(w.cred(credential.id).state, 'Locked');
    assert.notEqual((await w.verify(credential.id, w.regUTM.token)).data.verification?.overallValid, true);
  });

  test('C. recruiter searches, sees only permitted profile fields, shortlists, verifies, and opens an original only once it is shared', async () => {
    const search = await w.call('/recruiter/search?q=Alice', { token: w.rec.token });
    assert.equal(search.status, 200);
    const alice = search.data.students.find((s) => s.id === w.alice.user.id);
    assert.ok(alice);
    for (const hidden of ['email', 'passwordHash', 'studentId', 'sessions']) assert.equal(alice[hidden], undefined, `recruiters don't see ${hidden}`);
    const sl = await w.call(`/recruiter/${w.rec.user.id}/shortlist`, { method: 'POST', token: w.rec.token, body: { studentUserId: w.alice.user.id } });
    assert.ok([200, 201].includes(sl.status), JSON.stringify(sl.data));
    assert.equal((await w.verify(w.aId)).data.verification.overallValid, true);
    // A's original was stored at upload; not shared yet → recruiter can't open it.
    assert.equal((await w.call(`/credentials/${w.aId}/original`, { token: w.rec.token })).status, 404);
    const on = await w.call(`/credentials/${w.aId}/original/sharing`, { method: 'PATCH', token: w.alice.token, body: { shared: true } });
    assert.equal(on.status, 200, JSON.stringify(on.data));
    const meta = await w.call(`/credentials/${w.aId}/original`, { token: w.rec.token });
    assert.equal(meta.status, 200);
    const file = await fetch(`${srv.base}/credentials/${w.aId}/original/content`, { headers: { Authorization: `Bearer ${w.rec.token}`, 'X-Original-Grant': meta.data.access.grant } });
    assert.equal(file.status, 200);
    assert.ok(w.audit().some((e) => e.action === 'original.viewed' && e.target?.id === w.aId && e.details?.viewerRole === 'recruiter'));
    await w.call(`/credentials/${w.aId}/original/sharing`, { method: 'PATCH', token: w.alice.token, body: { shared: false } });
    assert.equal((await w.call(`/credentials/${w.aId}/original`, { token: w.rec.token })).status, 404, 'withdrawn immediately');
  });

  test('D. two institutions disagree about a cross-institution certificate; the Operator makes the final decision', async () => {
    const { credential } = await w.upload(w.alice, { title: 'Synthetic Hackathon Finalist', issuer: 'Universiti Malaya' });
    const stored = w.cred(credential.id);
    assert.equal(stored.review.organiserInstitutionId, w.UM.id, 'the organiser institution reviews too');
    assert.equal((await w.review(w.regUTM.token, credential.id, 'approve', 'Student confirmed')).status, 200);
    assert.equal((await w.review(w.regUM.token, credential.id, 'reject', 'Not on our participant list')).status, 200);
    assert.equal(w.cred(credential.id).review.status, 'conflict');
    assert.equal((await w.call(`/operator/reviews/${credential.id}/decision`, { method: 'POST', token: w.regUTM.token, body: { decision: 'approve', reason: 'not my call' } })).status, 403);
    const final = await w.call(`/operator/reviews/${credential.id}/decision`, { method: 'POST', token: w.op.token, body: { decision: 'reject', reason: 'The organiser has no record of participation' } });
    assert.equal(final.status, 200, JSON.stringify(final.data));
    assert.equal(w.cred(credential.id).review.status, 'resolved');
    const actions = w.audit().filter((e) => e.target?.id === credential.id).map((e) => e.action);
    assert.ok(actions.includes('credential.review_conflict') && actions.includes('credential.review_resolved'));
  });

  test('E. revocation is reflected by every verification path (incl. QR); reinstatement restores it', async () => {
    const issued = await w.issue({ achievementTitle: 'Synthetic Revocable Award' });
    const id = issued.data.credential.id;
    const vc = issued.data.credential.verifiableCredential;
    const link = await w.share(id);
    assert.equal((await w.qr(link.path)).data.verification.overallValid, true);
    assert.equal((await w.call(`/credentials/${id}/revoke`, { method: 'POST', token: w.regUTM.token, body: { reason: 'Issued in error (synthetic)' } })).status, 200);
    const v = await w.verify(id);
    assert.equal(v.data.verification.overallValid, false);
    assert.match(JSON.stringify(v.data.verification), /REVOKED|revoked/);
    assert.equal((await w.qr(link.path)).status === 200 ? (await w.qr(link.path)).data.verification?.overallValid : false, false, 'QR shows it is no longer valid');
    const live = (await w.live(vc)).data.results[0];
    assert.equal(live.revoked, true);
    const back = await w.call(`/credentials/${id}/state`, { method: 'PATCH', token: w.regUTM.token, body: { state: 'Locked' } });
    assert.equal(back.status, 200, JSON.stringify(back.data));
    assert.equal((await w.verify(id)).data.verification.overallValid, true, 'reinstated');
    assert.equal((await w.live(vc)).data.results[0].revoked, false);
    const actions = w.audit().filter((e) => e.target?.id === id).map((e) => e.action);
    assert.ok(actions.some((a) => /revoke/.test(a)) && actions.some((a) => /state/.test(a)), actions.join(','));
  });

  test('F. an expired credential is rejected by the registrar view, the recruiter view, the QR link, the offline-QR live check and a presented file', async () => {
    const soon = new Date(Date.now() + 2000).toISOString();
    const issued = await w.issue({ achievementTitle: 'Synthetic Expiring Licence', validUntil: soon });
    assert.equal(issued.status, 200, JSON.stringify(issued.data));
    const id = issued.data.credential.id;
    const vc = issued.data.credential.verifiableCredential;
    const link = await w.share(id);
    assert.equal((await w.verify(id)).data.verification.overallValid, true, 'valid before it expires');
    await sleep(2600);
    for (const r of [await w.verify(id, w.regUTM.token), await w.verify(id), await w.qr(link.path), await w.call('/verify', { method: 'POST', body: { rawVcJson: vc } })]) {
      assert.equal(r.data.verification.overallValid, false);
      assert.equal(r.data.verification.expired, true);
    }
    const live = (await w.live(vc)).data.results[0];
    assert.equal(live.valid, false);
    assert.equal(live.expired, true);
  });

  test('H. a compromised signing key blocks issuance; its credentials stop verifying; only the Operator can set up a replacement', async () => {
    const keyId = w.cred(w.aId).verifiableCredential.proof.verificationMethod;
    const comp = await w.call('/operator/keys/compromised', { method: 'POST', token: w.op.token, body: { keyId, reason: 'Synthetic compromise drill' } });
    assert.equal(comp.status, 200, JSON.stringify(comp.data));
    const refused = await w.issue({ achievementTitle: 'Refused After Compromise' });
    assert.equal(refused.data.code, 'KEY_COMPROMISED');
    assert.equal((await w.verify(w.aId)).data.verification.overallValid, false, 'signed with the compromised key → no longer trusted');
    assert.equal((await w.call('/admin/signing-key/initialize', { method: 'POST', token: w.regUTM.token, body: { reason: 'replace it myself' } })).status, 403, 'registrar cannot replace a compromised key');
    const fresh = await w.call(`/operator/institutions/${w.UTM.id}/keys/initialize`, { method: 'POST', token: w.op.token, body: { reason: 'Replacement after compromise drill' } });
    assert.equal(fresh.status, 201, JSON.stringify(fresh.data));
    assert.match(fresh.data.key.keyId, /#key-2$/, 'a new version — key-1 is never reused');
    const after = await w.issue({ achievementTitle: 'Synthetic After Replacement' });
    assert.equal(after.status, 200);
    assert.equal(after.data.credential.verifiableCredential.proof.verificationMethod, fresh.data.key.keyId);
    assert.equal((await w.verify(w.aId)).data.verification.overallValid, false, 'the compromise is permanent');
  });

  test('I. with IPFS disabled every certificate workflow still works and nothing claims to be published', async () => {
    const st = await w.call('/operator/ipfs/status', { token: w.op.token });
    assert.match(JSON.stringify(st.data), /"(provider|state)":"(off|disabled)"/);
    assert.deepEqual((await w.call('/ipfs/assets')).data.assets || [], []);
    const issued = await w.issue({ achievementTitle: 'Synthetic Without IPFS' });
    assert.equal(issued.status, 200);
    assert.equal((await w.verify(issued.data.credential.id)).data.verification.overallValid, true);
    assert.equal((await w.call('/operator/ipfs/assets', { method: 'POST', token: w.op.token, body: { category: 'institution-logo' } })).status >= 400, true, 'nothing can be published while IPFS is off');
  });

  test('J. unauthorised operations are refused and the attempts are audited', async () => {
    const attempts = [
      [w.alice.token, 'POST', `/operator/institutions/${w.UTM.id}/keys/initialize`, { reason: 'student attempt' }],
      [w.rec.token, 'POST', `/credentials/${w.aId}/revoke`, { reason: 'recruiter attempt' }],
      [w.regUM.token, 'PATCH', `/credentials/${w.aId}/state`, { state: 'Revoked' }],
      [w.bob.token, 'PATCH', `/credentials/${w.aId}/privacy`, { isPublic: false }],
      [w.regUTM.token, 'POST', '/operator/keys/compromised', { keyId: 'x', reason: 'registrar attempt' }]
    ];
    for (const [token, method, p, body] of attempts) {
      const r = await w.call(p, { method, token, body });
      assert.ok([403, 404].includes(r.status), `${method} ${p} → ${r.status}`);
    }
    const denied = w.audit().filter((e) => e.action === 'security.access_denied');
    const by = (u) => denied.some((e) => e.actor.id === u.user.id);
    assert.ok(by(w.alice) && by(w.rec) && by(w.regUM) && by(w.bob) && by(w.regUTM), 'every refused attempt left an audit entry');
    assert.ok(denied.some((e) => e.details.reason === 'other_institution'), 'the cross-institution attempt is recorded although it was answered as "not found"');
    assert.equal((await w.call('/operator/audit/verify', { token: w.op.token })).data.ok, true);
  });
});

// ===========================================================================
describe('Scenario G — blockchain unavailable', () => {
  let srv;
  let w;
  let tmp;
  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-s13g-'));
    const accounts = path.join(tmp, 'accounts.json');
    fs.writeFileSync(accounts, JSON.stringify({ admin: { address: '0x0000000000000000000000000000000000000001', privateKey: `0x${'11'.repeat(32)}` }, issuers: {} }), { mode: 0o600 });
    // A local port where nothing listens: the node is "down".
    srv = await startServer({ OCR_PROVIDER: 'none', BLOCKCHAIN_PROVIDER: 'besu', BESU_RPC_URL: 'http://127.0.0.1:9', BESU_CHAIN_ID: '20261201', BESU_REGISTRY_ADDRESS: '0x7Aa42746E3ea261aA6C66846D529BF4093B11804', BESU_DEV_ACCOUNTS_FILE: accounts, BESU_RPC_TIMEOUT_MS: '800', BESU_CONFIRM_TIMEOUT_MS: '1500' }, { operator: true });
    w = await world(srv);
  });
  after(() => {
    srv?.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('G. issuance and signature verification keep working; nothing claims on-chain confirmation', async () => {
    const st = await w.call('/operator/blockchain/status', { token: w.op.token });
    assert.notEqual(st.data.health.state, 'ok');
    const issued = await w.issue({ achievementTitle: 'Synthetic While Chain Down' });
    assert.equal(issued.status, 200, JSON.stringify(issued.data));
    const id = issued.data.credential.id;
    let rec;
    for (let i = 0; i < 20 && !['failed', 'confirmed'].includes((rec = w.cred(id)).chain?.status); i++) await sleep(300);
    assert.equal(rec.chain.status, 'failed', 'reported as failed, never as confirmed');
    const v = await w.verify(id);
    assert.equal(v.data.verification.signatureValid ?? v.data.verification.steps.step4_ecdsaMath.passed, true, 'the institution signature still verifies');
    assert.ok(['unavailable', 'timeout'].includes(v.data.verification.blockchain.status), JSON.stringify(v.data.verification.blockchain));
    assert.ok(!/"onChainStatus":"active"/.test(JSON.stringify(v.data.verification.blockchain)));
    assert.ok(w.audit().some((e) => e.action === 'credential.chain_anchor_failed' && e.target?.id === id));
  });
});

// ===========================================================================
describe('Scenarios A and E on the REAL local Besu chain', { skip: CHAIN ? false : 'set TRUSTTRACE_BESU_TESTS=1 with the local network running' }, () => {
  let srv;
  let w;
  let tmp;
  before(async () => {
    const { JsonRpcProvider, Wallet, ContractFactory } = await import('ethers');
    const artifact = JSON.parse(fs.readFileSync(path.join(ROOT, 'blockchain', 'artifacts', 'TrustTraceCredentialRegistry.json'), 'utf8'));
    const adminKey = JSON.parse(fs.readFileSync(path.join(ROOT, 'blockchain', 'data', 'dev-accounts.json'), 'utf8')).admin.privateKey;
    const provider = new JsonRpcProvider('http://127.0.0.1:8545', 20261201, { staticNetwork: true });
    const admin = new Wallet(adminKey, provider);
    const c = await new ContractFactory(artifact.abi, artifact.bytecode, admin).deploy({ gasPrice: 0, type: 0, gasLimit: 3_000_000 });
    await c.deploymentTransaction().wait(1, 60000);
    const address = await c.getAddress();
    registryAddress = address;
    adminKeyForTest = adminKey;
    provider.destroy();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-s13c-'));
    const accounts = path.join(tmp, 'accounts.json');
    fs.writeFileSync(accounts, JSON.stringify({ admin: { address: admin.address, privateKey: adminKey }, issuers: {} }), { mode: 0o600 });
    srv = await startServer({ OCR_PROVIDER: 'none', IPFS_PROVIDER: 'mock', BLOCKCHAIN_PROVIDER: 'besu', BESU_RPC_URL: 'http://127.0.0.1:8545', BESU_CHAIN_ID: '20261201', BESU_REGISTRY_ADDRESS: address, BESU_DEV_ACCOUNTS_FILE: accounts }, { operator: true });
    w = await world(srv);
    assert.equal((await w.call(`/operator/blockchain/institutions/${w.UTM.id}/register`, { method: 'POST', token: w.op.token, body: { reason: 'Synthetic issuer registration' } })).status, 200);
  });
  after(() => {
    srv?.stop();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  let registryAddress;
  let adminKeyForTest;
  const until = async (fn, ms = 45000) => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > end) return null;
      await sleep(500);
    }
  };

  test('A on-chain: upload → approve → signed → registered on Besu → QR verification shows the on-chain record', async () => {
    const { credential } = await w.upload(w.alice, { title: 'Synthetic On-Chain Workshop', issuer: 'Universiti Teknologi Malaysia' });
    assert.equal((await w.review(w.regUTM.token, credential.id, 'approve', 'Participation confirmed')).status, 200);
    const confirmed = await until(() => (w.cred(credential.id).chain?.status === 'confirmed' ? w.cred(credential.id) : null));
    assert.ok(confirmed, 'confirmed on the local chain');
    assert.ok(confirmed.chain.txHash && confirmed.chain.blockNumber > 0);
    const link = await w.share(credential.id);
    const qr = await w.qr(link.path);
    assert.equal(qr.data.verification.overallValid, true);
    assert.equal(qr.data.verification.blockchain.status, 'registered');
    assert.equal(qr.data.verification.blockchain.onChainStatus, 'active');
    w.chainId = credential.id;
    w.chainLink = link;
  });

  test('E on-chain: revocation reaches the chain and the QR result; reinstatement reaches it too', async () => {
    assert.equal((await w.call(`/credentials/${w.chainId}/revoke`, { method: 'POST', token: w.regUTM.token, body: { reason: 'Synthetic on-chain revocation' } })).status, 200);
    assert.ok(await until(() => w.cred(w.chainId).chain?.onChainStatus === 'revoked'), 'revoked on-chain');
    const qr = await w.qr(w.chainLink.path);
    assert.equal(qr.data.verification?.overallValid ?? false, false);
    assert.equal((await w.call(`/credentials/${w.chainId}/state`, { method: 'PATCH', token: w.regUTM.token, body: { state: 'Locked' } })).status, 200);
    assert.ok(await until(() => w.cred(w.chainId).chain?.onChainStatus === 'active'), 'active again on-chain');
    const v = await w.verify(w.chainId);
    assert.equal(v.data.verification.overallValid, true);
    assert.equal(v.data.verification.blockchain.onChainStatus, 'active');
  });

  test('drift: a status changed on-chain behind the server\'s back is detected by the Operator re-check and brought back in line', async () => {
    const { JsonRpcProvider, Wallet, Contract } = await import('ethers');
    const artifact = JSON.parse(fs.readFileSync(path.join(ROOT, 'blockchain', 'artifacts', 'TrustTraceCredentialRegistry.json'), 'utf8'));
    const ref = w.cred(w.chainId).chain.credentialRef;
    assert.equal(w.cred(w.chainId).chain.onChainStatus, 'active');
    const provider = new JsonRpcProvider('http://127.0.0.1:8545', 20261201, { staticNetwork: true });
    const registry = new Contract(registryAddress, artifact.abi, new Wallet(adminKeyForTest, provider));
    await (await registry.revokeCredential(ref, { gasPrice: 0, type: 0, gasLimit: 300000 })).wait(1, 60000);
    provider.destroy();
    // The registry (database) still says Locked/active; the chain says revoked.
    const v = await w.verify(w.chainId);
    assert.equal(v.data.verification.blockchain.onChainStatus, 'revoked', 'verification reads the chain itself');
    const recheck = await w.call(`/operator/blockchain/credentials/${w.chainId}/anchor`, { method: 'POST', token: w.op.token, body: {} });
    assert.equal(recheck.status, 202, JSON.stringify(recheck.data));
    assert.ok(w.audit().some((e) => e.action === 'credential.chain_reconciled' && e.target?.id === w.chainId));
    assert.ok(await until(() => w.cred(w.chainId).chain?.onChainStatus === 'active' && w.cred(w.chainId).chain?.change?.action === 'reinstate'), 'reinstated on-chain to match the registry');
    assert.equal((await w.verify(w.chainId)).data.verification.blockchain.onChainStatus, 'active');
  });
});
