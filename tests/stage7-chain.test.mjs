// Stage 7 — REAL LOCAL CHAIN tests (not mocked). They run against the local
// four-validator Hyperledger Besu IBFT 2.0 network and are skipped unless
//   TRUSTTRACE_BESU_TESTS=1   and the network is running (npm run chain -- start).
// Each run deploys its OWN registry contract instance and uses throwaway
// issuer wallets, so runs don't interfere. Nothing here touches a public
// network, the real database or the Stage 5 keyring.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { JsonRpcProvider, Wallet, ContractFactory, Contract, Interface } from 'ethers';
import { ROOT, startServer, OPERATOR } from './helpers.mjs';
import { createChainService, credentialRefFor, institutionRefFor } from '../server/services/blockchain.js';

const RUN = process.env.TRUSTTRACE_BESU_TESTS === '1';
const SKIP = !RUN && 'set TRUSTTRACE_BESU_TESTS=1 with the local network running (npm run chain -- start)';
const DATA = path.join(ROOT, 'blockchain', 'data');
const PORTS = [8545, 8546, 8547, 8548];
const PASSWORD = 'password123';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rpc = async (port, method, params = []) => {
  const res = await fetch(`http://127.0.0.1:${port}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(5000) });
  const d = await res.json();
  if (d.error) throw new Error(d.error.message);
  return d.result;
};
const blockNo = async (port = 8545) => parseInt(await rpc(port, 'eth_blockNumber'), 16);
const hex = (text) => Buffer.from(text, 'utf8').toString('hex');
const randHash = () => `0x${crypto.randomBytes(32).toString('hex')}`;

let network;
let artifact;
let adminKey;
let provider;
let tmp;
if (RUN) {
  network = JSON.parse(fs.readFileSync(path.join(DATA, 'network.json'), 'utf8'));
  artifact = JSON.parse(fs.readFileSync(path.join(ROOT, 'blockchain', 'artifacts', 'TrustTraceCredentialRegistry.json'), 'utf8'));
  adminKey = JSON.parse(fs.readFileSync(path.join(DATA, 'dev-accounts.json'), 'utf8')).admin.privateKey;
}
const iface = artifact ? new Interface(artifact.abi) : null;
const tx0 = { gasPrice: 0, type: 0, gasLimit: 400000 };
const revertName = async (promise) => {
  try {
    await promise;
    return null;
  } catch (err) {
    const data = err?.data || err?.info?.error?.data;
    return data ? iface.parseError(data)?.name : err?.shortMessage || err?.message;
  }
};

// ---------------------------------------------------------------------------
describe('four-validator IBFT 2.0 network (real)', { skip: SKIP }, () => {
  test('genesis: IBFT 2.0 (not QBFT/Clique), private chain id, four validators in extraData', async () => {
    const genesis = JSON.parse(fs.readFileSync(path.join(DATA, 'networkFiles', 'genesis.json'), 'utf8'));
    assert.ok(genesis.config.ibft2, 'ibft2 consensus');
    assert.equal(genesis.config.qbft, undefined);
    assert.equal(genesis.config.clique, undefined);
    assert.equal(genesis.config.chainId, 20261201);
    assert.deepEqual(genesis.config.ibft2, { blockperiodseconds: 2, epochlength: 30000, requesttimeoutseconds: 4 });
    for (const port of PORTS) {
      assert.equal(parseInt(await rpc(port, 'eth_chainId'), 16), 20261201);
      const validators = await rpc(port, 'ibft_getValidatorsByBlockNumber', ['latest']);
      assert.deepEqual(validators.map((v) => v.toLowerCase()).sort(), network.validators.map((v) => v.toLowerCase()).sort());
    }
  });

  test('all four nodes are peered, produce blocks every ~2 s, rotate proposers and agree on the chain', async () => {
    for (const port of PORTS) assert.equal(parseInt(await rpc(port, 'net_peerCount'), 16), 3, `node ${port}`);
    const start = await blockNo();
    await sleep(6500);
    const end = await blockNo();
    assert.ok(end - start >= 2, `blocks produced: ${end - start}`);
    const miners = new Set();
    for (let b = end - 7; b <= end; b++) miners.add((await rpc(8545, 'eth_getBlockByNumber', [`0x${b.toString(16)}`, false])).miner.toLowerCase());
    assert.equal(miners.size, 4, 'every validator proposed a block (round-robin)');
    const hashes = await Promise.all(PORTS.map((p) => rpc(p, 'eth_getBlockByNumber', [`0x${(end - 1).toString(16)}`, false]).then((b) => b.hash)));
    assert.equal(new Set(hashes).size, 1, 'all nodes agree');
  });
});

// ---------------------------------------------------------------------------
describe('credential registry contract (real chain)', { skip: SKIP }, () => {
  let admin;
  let registry;
  let address;
  const issuerA = Wallet.createRandom();
  const issuerB = Wallet.createRandom();
  const stranger = Wallet.createRandom();
  const instA = institutionRefFor('did:trusttrace:institution:ipta901');
  const instB = institutionRefFor('did:trusttrace:institution:ipta902');
  const as = (wallet) => registry.connect(wallet.connect(provider));
  const ref1 = credentialRefFor(`did:trusttrace:subject:${crypto.randomBytes(16).toString('hex')}`);
  const hash1 = randHash();

  before(async () => {
    provider = new JsonRpcProvider('http://127.0.0.1:8545', 20261201, { staticNetwork: true });
    admin = new Wallet(adminKey, provider);
    const contract = await new ContractFactory(artifact.abi, artifact.bytecode, admin).deploy({ ...tx0, gasLimit: 3_000_000 });
    await contract.deploymentTransaction().wait(1, 60000);
    address = await contract.getAddress();
    registry = new Contract(address, artifact.abi, admin);
  });
  after(() => provider?.destroy());

  test('deployed with the deployer as admin', async () => {
    assert.notEqual(await provider.getCode(address), '0x');
    assert.equal(await registry.admin(), admin.address);
  });

  test('only the admin registers issuers — nobody can register themselves', async () => {
    assert.equal(await revertName(as(stranger).registerIssuer.staticCall(stranger.address, instA)), 'NotAdmin');
    await (await registry.registerIssuer(issuerA.address, instA, tx0)).wait();
    await (await registry.registerIssuer(issuerB.address, instB, tx0)).wait();
    const a = await registry.issuers(issuerA.address);
    assert.deepEqual([a.institutionRef, a.enabled, a.registered], [instA, true, true]);
    assert.equal(await revertName(registry.registerIssuer.staticCall(issuerA.address, instB)), 'IssuerAlreadyRegistered');
  });

  test('an authorised issuer records an issuance; unauthorised accounts cannot', async () => {
    assert.equal(await revertName(as(stranger).issueCredential.staticCall(ref1, hash1)), 'NotAuthorizedIssuer');
    assert.equal(await revertName(registry.issueCredential.staticCall(ref1, hash1)), 'NotAuthorizedIssuer', 'not even the admin');
    const receipt = await (await as(issuerA).issueCredential(ref1, hash1, tx0)).wait();
    assert.equal(receipt.status, 1);
    const r = await registry.getCredential(ref1);
    assert.deepEqual([r.credentialHash, r.institutionRef, r.issuer, Number(r.status)], [hash1, instA, issuerA.address, 1]);
    assert.ok(Number(r.issuedAt) > 0);
  });

  test('duplicates are rejected (same reference, or same hash under another reference)', async () => {
    assert.equal(await revertName(as(issuerA).issueCredential.staticCall(ref1, randHash())), 'CredentialAlreadyRegistered');
    assert.equal(await revertName(as(issuerB).issueCredential.staticCall(credentialRefFor('other'), hash1)), 'HashAlreadyRegistered');
  });

  test('lookup: correct hash matches; an incorrect hash does not', async () => {
    assert.deepEqual([...(await registry.verifyCredential(ref1, hash1))], [true, true, true]);
    assert.deepEqual([...(await registry.verifyCredential(ref1, randHash()))], [true, false, false]);
    assert.deepEqual([...(await registry.verifyCredential(credentialRefFor('never'), hash1))], [false, false, false]);
  });

  test('revocation: only the same institution (or the admin); verification reflects it', async () => {
    assert.equal(await revertName(as(issuerB).revokeCredential.staticCall(ref1)), 'NotSameInstitution');
    assert.equal(await revertName(as(stranger).revokeCredential.staticCall(ref1)), 'NotAuthorizedIssuer');
    await (await as(issuerA).revokeCredential(ref1, tx0)).wait();
    assert.equal(Number((await registry.getCredential(ref1)).status), 2);
    assert.deepEqual([...(await registry.verifyCredential(ref1, hash1))], [true, true, false], 'registered and matching, but not active');
    assert.equal(await revertName(as(issuerA).revokeCredential.staticCall(ref1)), 'AlreadyRevoked');
    await (await as(issuerA).reinstateCredential(ref1, tx0)).wait();
    assert.equal(Number((await registry.getCredential(ref1)).status), 1);
    await (await registry.revokeCredential(ref1, tx0)).wait(); // the admin (Operator workflow)
    assert.equal(Number((await registry.getCredential(ref1)).status), 2);
  });

  test('a disabled issuer can no longer issue or revoke', async () => {
    await (await registry.setIssuerEnabled(issuerB.address, false, tx0)).wait();
    assert.equal(await revertName(as(issuerB).issueCredential.staticCall(credentialRefFor('b1'), randHash())), 'NotAuthorizedIssuer');
    await (await registry.setIssuerEnabled(issuerB.address, true, tx0)).wait();
  });

  test('nothing personal can be written: calldata and events are fixed-size 32-byte values only', async () => {
    const ref = credentialRefFor(`did:trusttrace:subject:${crypto.randomBytes(16).toString('hex')}`);
    const receipt = await (await as(issuerA).issueCredential(ref, randHash(), tx0)).wait();
    const tx = await provider.getTransaction(receipt.hash);
    assert.equal((tx.data.length - 2) / 2, 4 + 64);
    for (const log of receipt.logs) {
      for (const t of log.topics) assert.equal(t.length, 66);
      assert.equal(((log.data.length - 2) / 2) % 32, 0);
    }
    // The ABI has no string or bytes (dynamic) inputs, outputs, events or errors at all.
    for (const f of artifact.abi) for (const p of [...(f.inputs || []), ...(f.outputs || [])]) assert.ok(!/^(string|bytes)$/.test(p.type), `${f.name}.${p.name}: ${p.type}`);
  });

  test('backend service states on the real chain: pending → confirmed, and a mined failure → failed', async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-s7c-'));
    const file = path.join(tmp, 'accounts.json');
    fs.writeFileSync(file, JSON.stringify({ admin: { privateKey: adminKey, address: admin.address }, issuers: { instA: { address: issuerA.address, privateKey: issuerA.privateKey } } }), { mode: 0o600 });
    const s = createChainService({ BLOCKCHAIN_PROVIDER: 'besu', BESU_RPC_URL: 'http://127.0.0.1:8545', BESU_CHAIN_ID: '20261201', BESU_REGISTRY_ADDRESS: address, BESU_DEV_ACCOUNTS_FILE: file });
    const ref = credentialRefFor(`did:trusttrace:subject:${crypto.randomBytes(16).toString('hex')}`);
    const hash = randHash();
    const sent = await s.submit('issue', { signer: 'instA', credentialRef: ref, credentialHash: hash });
    assert.equal(sent.status, 'pending', 'accepted by the node is reported as pending, never as confirmed');
    const done = await s.waitFor(sent.txHash);
    // "confirmed" only ever comes from a mined receipt.
    assert.equal((await provider.getTransactionReceipt(sent.txHash)).blockNumber, done.blockNumber);
    assert.equal(done.status, 'confirmed');
    assert.ok(done.blockNumber > 0);
    // Preflight refuses a duplicate without sending; forced through, it is mined as FAILED.
    await assert.rejects(s.submit('issue', { signer: 'instA', credentialRef: ref, credentialHash: hash }), (e) => e.code === 'REVERTED');
    const forced = await s.submit('issue', { signer: 'instA', credentialRef: ref, credentialHash: hash }, { skipPreflight: true });
    assert.equal((await s.waitFor(forced.txHash)).status, 'failed');
    s.close();
  });
});

// ---------------------------------------------------------------------------
describe('TrustTrace backend on the real chain: issue → verify → revoke', { skip: SKIP }, () => {
  let srv;
  let address;
  let deployBlock = 0;
  let accountsFile;
  const w = {};
  const readDb = () => JSON.parse(fs.readFileSync(path.join(srv.dataDir, 'trusttrace_db.json'), 'utf8'));
  const credIn = (id) => readDb().credentials.find((c) => c.id === id);
  const until = async (fn, ms = 40000) => {
    const end = Date.now() + ms;
    for (;;) {
      const v = fn();
      if (v) return v;
      if (Date.now() > end) return null;
      await sleep(500);
    }
  };

  before(async () => {
    const p = new JsonRpcProvider('http://127.0.0.1:8545', 20261201, { staticNetwork: true });
    const admin = new Wallet(adminKey, p);
    const c = await new ContractFactory(artifact.abi, artifact.bytecode, admin).deploy({ ...tx0, gasLimit: 3_000_000 });
    // Events are read from the deployment block on (Besu caps eth_getLogs ranges,
    // so "from block 0" fails once the local chain is long).
    deployBlock = (await c.deploymentTransaction().wait(1, 60000)).blockNumber;
    address = await c.getAddress();
    p.destroy();
    tmp ||= fs.mkdtempSync(path.join(os.tmpdir(), 'tt-s7c-'));
    accountsFile = path.join(tmp, 'server-accounts.json');
    fs.writeFileSync(accountsFile, JSON.stringify({ warning: 'TEST', admin: { address: admin.address, privateKey: adminKey }, issuers: {} }), { mode: 0o600 });
    srv = await startServer({ BLOCKCHAIN_PROVIDER: 'besu', BESU_RPC_URL: 'http://127.0.0.1:8545', BESU_CHAIN_ID: '20261201', BESU_REGISTRY_ADDRESS: address, BESU_DEV_ACCOUNTS_FILE: accountsFile }, { operator: true });
    const login = async (email, password = PASSWORD) => (await srv.call('/auth/login', { method: 'POST', body: { email, password } })).data;
    w.op = await login(OPERATOR.email, OPERATOR.password);
    w.utm = (await srv.call('/institutions?category=IPTA')).data.institutions.find((i) => i.acronym === 'UTM');
    const r = await srv.call('/auth/register', { method: 'POST', body: { role: 'admin', name: 'Registrar UTM', email: 'registrar@utm.edu.my', password: PASSWORD, institutionId: w.utm.id, verificationProof: { dataUrl: 'data:image/png;base64,' + Buffer.from('id').toString('base64'), fileName: 'id.png', mimeType: 'image/png' } } });
    await srv.call(`/admin/access-requests/${r.data.user.id}/decision`, { method: 'POST', token: w.op.token, body: { decision: 'approve' } });
    w.registrar = await login('registrar@utm.edu.my');
    w.alice = (await srv.call('/auth/register', { method: 'POST', body: { role: 'student', name: 'Alice Synthetic', email: 'alice.synthetic@student.utm.my', password: PASSWORD, institutionId: w.utm.id, studentId: 'SYN0001' } })).data;
    w.issue = (title) => srv.call('/credentials/issue', { method: 'POST', token: w.registrar.token, body: { studentUserId: w.alice.user.id, achievementTitle: title, competencyDomain: 'Leadership' } });
  });
  after(() => {
    srv?.stop();
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('an institution not yet registered on-chain: issued (Stage 5) but the anchoring is FAILED, not silently successful', async () => {
    const r = await w.issue('Synthetic Award One');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    w.first = r.data.credential;
    const settled = await until(() => (['failed', 'confirmed'].includes(credIn(w.first.id).chain?.status) ? credIn(w.first.id) : null));
    assert.equal(settled.chain.status, 'failed');
    assert.equal(settled.chain.error, 'ISSUER_NOT_REGISTERED');
  });

  test('only the Platform Operator registers the institution as an issuer (real transaction)', async () => {
    assert.equal((await srv.call(`/operator/blockchain/institutions/${w.utm.id}/register`, { method: 'POST', token: w.registrar.token, body: { reason: 'self' } })).status, 403);
    const reg = await srv.call(`/operator/blockchain/institutions/${w.utm.id}/register`, { method: 'POST', token: w.op.token, body: { reason: 'Approved institution joins the consortium registry' } });
    assert.equal(reg.status, 200, JSON.stringify(reg.data));
    assert.match(reg.data.institution.chain.issuerAddress, /^0x[0-9a-fA-F]{40}$/);
    assert.ok(reg.data.institution.chain.blockNumber > 0);
    assert.ok(!JSON.stringify(reg.data).includes('privateKey'));
  });

  test('the earlier credential is anchored on retry; a new credential is anchored automatically (tx + block recorded)', async () => {
    const retry = await srv.call(`/operator/blockchain/credentials/${w.first.id}/anchor`, { method: 'POST', token: w.op.token });
    assert.ok([200, 202].includes(retry.status), JSON.stringify(retry.data));
    const first = await until(() => (credIn(w.first.id).chain?.status === 'confirmed' ? credIn(w.first.id) : null));
    assert.ok(first, 'first credential confirmed');
    const r = await w.issue('Synthetic Award Two');
    assert.equal(r.data.credential.chain.status, 'submitting', 'reported as in progress, not as done');
    const second = await until(() => (credIn(r.data.credential.id).chain?.status === 'confirmed' ? credIn(r.data.credential.id) : null));
    assert.ok(second, 'second credential confirmed');
    w.second = second;
    const receipt = await rpc(8545, 'eth_getTransactionReceipt', [second.chain.txHash]);
    assert.equal(receipt.status, '0x1');
    assert.equal(parseInt(receipt.blockNumber, 16), second.chain.blockNumber);
    assert.equal(receipt.to.toLowerCase(), address.toLowerCase());
    // What went on-chain: exactly the pseudonymous reference and the credential hash.
    const tx = await rpc(8545, 'eth_getTransactionByHash', [second.chain.txHash]);
    const [ref, hash] = iface.decodeFunctionData('issueCredential', tx.input);
    assert.equal(ref, credentialRefFor(second.subjectRef));
    assert.equal(hash, second.credentialHash);
    for (const pii of ['Alice Synthetic', 'alice.synthetic@student.utm.my', 'SYN0001', w.alice.user.did, second.studentName]) assert.ok(!tx.input.includes(hex(pii)), pii);
    console.log(`    [real chain] synthetic credential ${second.id}: tx ${second.chain.txHash} in block ${second.chain.blockNumber} (contract ${address})`);
  });

  test('verification reports signature, registry and blockchain separately', async () => {
    const v = await srv.call('/verify', { method: 'POST', token: w.registrar.token, body: { credentialId: w.second.id } });
    const bc = v.data.verification.blockchain;
    assert.equal(v.data.verification.steps.step4_ecdsaMath.passed, true, 'Stage 5 signature');
    assert.equal(bc.status, 'registered');
    assert.deepEqual([bc.hashMatches, bc.institutionMatches, bc.onChainStatus, bc.issuerEnabled], [true, true, 'active', true]);
    assert.equal(v.data.verification.overallValid, true);
  });

  test('revocation is recorded on-chain and verification then reports it; reinstatement too', async () => {
    const rv = await srv.call(`/credentials/${w.second.id}/revoke`, { method: 'POST', token: w.registrar.token, body: { reason: 'Synthetic test revocation' } });
    assert.equal(rv.status, 200);
    const revoked = await until(() => (credIn(w.second.id).chain?.onChainStatus === 'revoked' ? credIn(w.second.id) : null));
    assert.ok(revoked, 'revocation confirmed on-chain');
    assert.equal(revoked.chain.change.signedBy, 'institution', 'signed by the issuing institution’s own account');
    const v = await srv.call('/verify', { method: 'POST', token: w.registrar.token, body: { credentialId: w.second.id } });
    assert.equal(v.data.verification.blockchain.onChainStatus, 'revoked');
    assert.equal(v.data.verification.overallValid, false);
    const back = await srv.call(`/credentials/${w.second.id}/state`, { method: 'PATCH', token: w.registrar.token, body: { state: 'Locked' } });
    assert.equal(back.status, 200, JSON.stringify(back.data));
    assert.ok(await until(() => credIn(w.second.id).chain?.onChainStatus === 'active'), 'reinstated on-chain');
    const audit = readDb().auditLog.map((e) => e.action);
    for (const a of ['institution.chain_registered', 'credential.chain_anchored', 'credential.chain_revoke_confirmed', 'credential.chain_reinstate_confirmed']) assert.ok(audit.includes(a), a);
  });

  test('no personal data in any event the registry emitted', async () => {
    const logs = await rpc(8545, 'eth_getLogs', [{ address, fromBlock: `0x${deployBlock.toString(16)}`, toBlock: 'latest' }]);
    assert.ok(logs.length >= 4);
    const blob = JSON.stringify(logs);
    for (const pii of ['Alice Synthetic', 'alice.synthetic', 'SYN0001', 'utm.my']) assert.ok(!blob.includes(hex(pii)), pii);
  });
});

// ---------------------------------------------------------------------------
describe('fault tolerance: one of four validators down (real)', { skip: SKIP }, () => {
  test('3 of 4 validators keep producing blocks; the stopped node rejoins and catches up', async () => {
    const pids = JSON.parse(fs.readFileSync(path.join(DATA, 'pids.json'), 'utf8'));
    process.kill(pids.node4, 'SIGTERM');
    await sleep(4000);
    const a = await blockNo();
    await sleep(8000);
    const b = await blockNo();
    assert.ok(b - a >= 2, `blocks with 3 validators: ${b - a}`);
    const restarted = spawnSync(process.execPath, ['scripts/chain.mjs', 'start'], { cwd: ROOT, encoding: 'utf8', timeout: 200000 });
    assert.equal(restarted.status, 0, restarted.stderr);
    await sleep(6000);
    const [h1, h4] = [await blockNo(8545), await blockNo(8548)];
    assert.ok(Math.abs(h1 - h4) <= 2, `node4 caught up (${h4} vs ${h1})`);
    assert.equal(parseInt(await rpc(8548, 'net_peerCount'), 16), 3);
  });
});
