// Stage 8 — the complete credential lifecycle on the REAL local Besu network
// (not mocked). Skipped unless TRUSTTRACE_BESU_TESTS=1 and the network runs
// (npm run chain -- start). Deploys its own registry instance; synthetic
// people and certificates; throwaway server and data folder.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { JsonRpcProvider, Wallet, ContractFactory } from 'ethers';
import { ROOT, startServer, OPERATOR } from './helpers.mjs';
import { buildOfflineQr, decodeOfflineQr } from '../src/lib/portfolioQr.js';
import { expandCredentialV2, canonicalCredentialV2 } from '../shared/credentialV2.js';
import { sha256Hex } from '../src/lib/p256.js';

const RUN = process.env.TRUSTTRACE_BESU_TESTS === '1';
const SKIP = !RUN && 'set TRUSTTRACE_BESU_TESTS=1 with the local network running (npm run chain -- start)';
const PASSWORD = 'password123';
const STAFF_ID = { dataUrl: `data:image/png;base64,${Buffer.from('synthetic-staff-id').toString('base64')}`, fileName: 'staff-id.png', mimeType: 'image/png' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('credential lifecycle on the real local chain (Stage 8)', { skip: SKIP }, () => {
  let srv;
  let tmp;
  let address;
  const w = {};
  const readDb = () => JSON.parse(fs.readFileSync(path.join(srv.dataDir, 'trusttrace_db.json'), 'utf8'));
  const credIn = (id) => readDb().credentials.find((c) => c.id === id);
  const until = async (fn, ms = 45000) => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > end) return null;
      await sleep(500);
    }
  };
  const login = async (email, password = PASSWORD) => (await srv.call('/auth/login', { method: 'POST', body: { email, password } })).data;
  const liveStatus = (vc) => srv.call('/verify/status', { method: 'POST', body: { credentials: [{ id: vc.id, hash: `0x${sha256Hex(canonicalCredentialV2(vc))}` }] } });

  before(async () => {
    const artifact = JSON.parse(fs.readFileSync(path.join(ROOT, 'blockchain', 'artifacts', 'TrustTraceCredentialRegistry.json'), 'utf8'));
    const adminKey = JSON.parse(fs.readFileSync(path.join(ROOT, 'blockchain', 'data', 'dev-accounts.json'), 'utf8')).admin.privateKey;
    const provider = new JsonRpcProvider('http://127.0.0.1:8545', 20261201, { staticNetwork: true });
    const admin = new Wallet(adminKey, provider);
    const c = await new ContractFactory(artifact.abi, artifact.bytecode, admin).deploy({ gasPrice: 0, type: 0, gasLimit: 3_000_000 });
    await c.deploymentTransaction().wait(1, 60000);
    address = await c.getAddress();
    provider.destroy();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-s8c-'));
    const accounts = path.join(tmp, 'accounts.json');
    fs.writeFileSync(accounts, JSON.stringify({ warning: 'TEST', admin: { address: admin.address, privateKey: adminKey }, issuers: {} }), { mode: 0o600 });
    srv = await startServer({ OCR_PROVIDER: 'none', IPFS_PROVIDER: 'mock', BLOCKCHAIN_PROVIDER: 'besu', BESU_RPC_URL: 'http://127.0.0.1:8545', BESU_CHAIN_ID: '20261201', BESU_REGISTRY_ADDRESS: address, BESU_DEV_ACCOUNTS_FILE: accounts }, { operator: true });
    w.op = await login(OPERATOR.email, OPERATOR.password);
    w.utm = (await srv.call('/institutions?category=IPTA')).data.institutions.find((i) => i.acronym === 'UTM');
    w.uitm = (await srv.call('/institutions?category=IPTA')).data.institutions.find((i) => i.acronym === 'UiTM');
    for (const [key, inst] of [['reg', w.utm], ['other', w.uitm]]) {
      const email = `registrar@${inst.acronym.toLowerCase()}.edu.my`;
      const r = await srv.call('/auth/register', { method: 'POST', body: { role: 'admin', name: `Synthetic Registrar ${inst.acronym}`, email, password: PASSWORD, institutionId: inst.id, verificationProof: STAFF_ID } });
      await srv.call(`/admin/access-requests/${r.data.user.id}/decision`, { method: 'POST', token: w.op.token, body: { decision: 'approve' } });
      w[key] = await login(email);
    }
    w.student = (await srv.call('/auth/register', { method: 'POST', body: { role: 'student', name: 'Amir Synthetic', email: 'amir.synthetic@student.utm.my', password: PASSWORD, institutionId: w.utm.id, studentId: 'SYN-0042' } })).data;
  });
  after(() => {
    srv?.stop();
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('upload → detection → human review → Stage 5 signature; anchoring waits for the Operator to register the institution', async () => {
    const png = await sharp({ create: { width: 1000, height: 700, channels: 3, background: '#fbf6ea' } }).composite([{ input: Buffer.from('<svg width="1000" height="700"><text x="120" y="320" font-size="44">Certificate of Achievement — Synthetic</text></svg>'), top: 0, left: 0 }]).png().toBuffer();
    const scan = await srv.call('/certificates/verify-upload', { method: 'POST', token: w.student.token, body: { fileBase64: png.toString('base64'), fileName: 'synthetic.png', mimeType: 'image/png' } });
    assert.equal(scan.data.forensics.outcome, 'inconclusive');
    const draft = await srv.call('/credentials/issue', { method: 'POST', token: w.student.token, body: { achievementTitle: 'Synthetic Robotics Workshop', issuingOrganization: 'Universiti Teknologi Malaysia', competencyDomain: 'Leadership', issuanceDate: '2026-03-01', scanToken: scan.data.scanToken } });
    w.id = draft.data.credential.id;
    assert.equal(draft.data.credential.chain, undefined, 'drafts are not anchored');
    assert.equal((await srv.call(`/credentials/${w.id}/review`, { method: 'POST', token: w.reg.token, body: { decision: 'approve', reason: 'Attendance confirmed' } })).status, 200);
    const failed = await until(() => (credIn(w.id).chain?.status === 'failed' ? credIn(w.id) : null));
    assert.equal(failed.chain.error, 'ISSUER_NOT_REGISTERED', 'reported as failed, not as success');
    assert.equal((await srv.call(`/operator/blockchain/institutions/${w.utm.id}/register`, { method: 'POST', token: w.op.token, body: { reason: 'Synthetic institution joins the registry' } })).status, 200);
    assert.ok([200, 202].includes((await srv.call(`/operator/blockchain/credentials/${w.id}/anchor`, { method: 'POST', token: w.op.token })).status));
    const confirmed = await until(() => (credIn(w.id).chain?.status === 'confirmed' ? credIn(w.id) : null));
    assert.ok(confirmed && confirmed.chain.txHash && confirmed.chain.blockNumber > 0);
    console.log(`    [real chain] lifecycle credential ${w.id}: tx ${confirmed.chain.txHash}, block ${confirmed.chain.blockNumber}`);
  });

  test('Offline QR live check now includes the on-chain status (via the backend); Quick scan shows it per credential', async () => {
    const cred = credIn(w.id);
    w.vc = expandCredentialV2(decodeOfflineQr(buildOfflineQr([{ ...cred, isPublic: true }], 'https://x.example').url).c[0]);
    const live = await liveStatus(w.vc);
    const r = live.data.results[0];
    assert.deepEqual([r.status, r.valid, r.revoked], ['registered', true, false]);
    assert.deepEqual([r.chain.status, r.chain.onChainStatus, r.chain.hashMatches, r.chain.institutionMatches], ['registered', 'active', true, true]);
    assert.equal(r.chain.blockNumber, cred.chain.blockNumber);
    const link = await srv.call('/share-links', { method: 'POST', token: w.student.token, body: { kind: 'portfolio' } });
    const quick = await srv.call('/verify', { method: 'POST', body: { candidateLookup: link.data.path } });
    const listed = quick.data.candidateCredentials.find((c) => c.id === w.id);
    assert.equal(listed.chain.onChainStatus, 'active');
    assert.ok(!JSON.stringify(live.data).includes('Amir') && !JSON.stringify(live.data).includes('SYN-0042'), 'the live check names nobody');
  });

  test('revocation → registry and chain both report it; an unauthorised registrar cannot revoke; reinstatement restores it', async () => {
    assert.equal((await srv.call(`/credentials/${w.id}/revoke`, { method: 'POST', token: w.other.token, body: { reason: 'x' } })).status, 404);
    assert.equal((await srv.call(`/credentials/${w.id}/revoke`, { method: 'POST', token: w.reg.token, body: { reason: 'Synthetic revocation' } })).status, 200);
    assert.ok(await until(() => credIn(w.id).chain?.onChainStatus === 'revoked'));
    const r = (await liveStatus(w.vc)).data.results[0];
    assert.deepEqual([r.revoked, r.valid, r.chain.onChainStatus], [true, false, 'revoked']);
    assert.equal((await srv.call(`/credentials/${w.id}/state`, { method: 'PATCH', token: w.reg.token, body: { state: 'Locked' } })).status, 200);
    assert.ok(await until(() => credIn(w.id).chain?.onChainStatus === 'active'));
    const back = (await liveStatus(w.vc)).data.results[0];
    assert.deepEqual([back.valid, back.chain.onChainStatus], [true, 'active']);
    const actions = new Set(readDb().auditLog.map((e) => e.action));
    for (const a of ['credential.review_decision', 'credential.chain_anchor_failed', 'institution.chain_registered', 'credential.chain_anchored', 'credential.revoked', 'credential.chain_revoke_confirmed', 'credential.chain_reinstate_confirmed']) assert.ok(actions.has(a), a);
    assert.equal((await srv.call('/operator/audit/verify', { token: w.op.token })).data.ok, true);
  });
});
