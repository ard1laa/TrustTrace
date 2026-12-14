// Stage 7 (MOCKED — no blockchain needed): configuration rules, the backend's
// disabled / unavailable / timeout behaviour, and the pending → confirmed /
// failed transaction states, against a mock JSON-RPC node. The real
// four-validator network is exercised separately in tests/stage7-chain.test.mjs.
// Run: npm test
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { Wallet, Transaction, keccak256, Interface, AbiCoder } from 'ethers';
import { startServer, OPERATOR } from './helpers.mjs';
import { createChainService, chainConfigProblems, credentialRefFor, institutionRefFor, ChainError } from '../server/services/blockchain.js';
import { productionConfigProblems } from '../server/services/config.js';

const PASSWORD = 'password123';
const CHAIN_ID = 20261201;
const REGISTRY = '0x' + '42'.repeat(20);
const artifact = JSON.parse(fs.readFileSync(new URL('../blockchain/artifacts/TrustTraceCredentialRegistry.json', import.meta.url)));
const iface = new Interface(artifact.abi);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-s7-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// Development accounts file (test-only random keys).
function accountsFile(extraIssuers = {}) {
  const file = path.join(tmp, `accounts-${crypto.randomBytes(3).toString('hex')}.json`);
  const admin = Wallet.createRandom();
  fs.writeFileSync(file, JSON.stringify({ warning: 'TEST ONLY', admin: { address: admin.address, privateKey: admin.privateKey }, issuers: extraIssuers }), { mode: 0o600 });
  return file;
}
const envFor = (port, file, extra = {}) => ({ BLOCKCHAIN_PROVIDER: 'besu', BESU_RPC_URL: `http://127.0.0.1:${port}`, BESU_CHAIN_ID: String(CHAIN_ID), BESU_REGISTRY_ADDRESS: REGISTRY, BESU_DEV_ACCOUNTS_FILE: file, ...extra });

// A mock JSON-RPC node: enough of eth_* for the service; records raw transactions.
function mockNode({ receipts = 'confirm', hang = false } = {}) {
  const sent = [];
  const polls = new Map();
  let block = 100;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    if (hang) return; // never answers
    const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString());
    const reply = (result) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    block += 1;
    switch (method) {
      case 'eth_chainId':
        return reply(`0x${CHAIN_ID.toString(16)}`);
      case 'eth_getCode':
        return reply('0x6080');
      case 'eth_blockNumber':
        return reply(`0x${block.toString(16)}`);
      case 'eth_getTransactionCount':
        return reply('0x0');
      case 'eth_gasPrice':
        return reply('0x0');
      case 'eth_getBlockByNumber':
        return reply({ number: `0x${block.toString(16)}`, hash: `0x${'ef'.repeat(32)}`, parentHash: `0x${'00'.repeat(32)}`, timestamp: '0x6930d000', nonce: '0x0000000000000000', difficulty: '0x1', gasLimit: '0x1c9c380', gasUsed: '0x0', miner: REGISTRY, extraData: '0x', transactions: [] });
      case 'eth_call': {
        const sel = params[0].data.slice(0, 10);
        if (sel === iface.getFunction('getCredential').selector) {
          const rec = [`0x${'ab'.repeat(32)}`, institutionRefFor('did:trusttrace:institution:ipta001'), REGISTRY, 1700000000n, 1700000000n, 1n];
          return reply(iface.encodeFunctionResult('getCredential', [rec]));
        }
        return reply('0x');
      }
      case 'eth_sendRawTransaction': {
        const hash = keccak256(params[0]);
        sent.push({ raw: params[0], hash });
        return reply(hash);
      }
      case 'eth_getTransactionByHash':
        return reply(null);
      case 'eth_getTransactionReceipt': {
        const hash = params[0];
        const n = (polls.get(hash) || 0) + 1;
        polls.set(hash, n);
        if (receipts === 'never' || n < 2) return reply(null);
        return reply({ transactionHash: hash, transactionIndex: '0x0', blockHash: `0x${'cd'.repeat(32)}`, blockNumber: `0x${(block - 1).toString(16)}`, from: REGISTRY, to: REGISTRY, cumulativeGasUsed: '0x5208', gasUsed: '0x5208', effectiveGasPrice: '0x0', contractAddress: null, logs: [], logsBloom: `0x${'00'.repeat(256)}`, status: receipts === 'fail' ? '0x0' : '0x1', type: '0x0', root: undefined });
      }
      default:
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'not supported' } }));
    }
  });
  return {
    sent,
    start: () => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port))),
    stop: () => new Promise((r) => {
      server.closeAllConnections?.();
      server.close(r);
    })
  };
}

// ---------------------------------------------------------------------------
describe('configuration (mocked)', () => {
  test('off by default; local-only RPC; private chain id; never in production', () => {
    assert.deepEqual(chainConfigProblems({}), []);
    const file = accountsFile();
    assert.deepEqual(chainConfigProblems(envFor(8545, file)), []);
    for (const [env, re] of [
      [envFor(8545, file, { BESU_RPC_URL: 'https://mainnet.infura.io/v3/x' }), /local node/],
      [envFor(8545, file, { BESU_RPC_URL: 'http://192.168.1.10:8545' }), /local node/],
      [envFor(8545, file, { BESU_RPC_URL: 'http://user:pw@127.0.0.1:8545' }), /local node/],
      [envFor(8545, file, { BESU_CHAIN_ID: '1' }), /public Ethereum/],
      [envFor(8545, file, { BESU_CHAIN_ID: '11155111' }), /public Ethereum/],
      [envFor(8545, file, { BESU_REGISTRY_ADDRESS: 'nope' }), /REGISTRY_ADDRESS/],
      [envFor(8545, path.join(tmp, 'missing.json')), /does not exist/],
      [envFor(8545, file, { NODE_ENV: 'production' }), /not allowed in production/],
      [{ BLOCKCHAIN_PROVIDER: 'ethereum' }, /off or besu/]
    ]) {
      assert.ok(chainConfigProblems(env).some((p) => re.test(p)), String(re));
    }
    const loose = accountsFile();
    fs.chmodSync(loose, 0o644);
    assert.ok(chainConfigProblems(envFor(8545, loose)).some((p) => /chmod 600/.test(p)));
    assert.ok(productionConfigProblems({ JWT_SECRET: 'x'.repeat(40), KEYRING_ENCRYPTION_KEY: '7e57'.repeat(16), MONGODB_URI: 'mongodb://x', BLOCKCHAIN_PROVIDER: 'besu' }).some((p) => /production/.test(p)));
    assert.ok(!JSON.stringify(chainConfigProblems(envFor(8545, file))).includes('privateKey'));
  });

  test('disabled service refuses every operation (no silent success)', async () => {
    const s = createChainService({});
    assert.equal(s.state, 'disabled');
    assert.equal((await s.health()).state, 'disabled');
    for (const op of [() => s.submit('issue', {}), () => s.readCredential('0x00'), () => s.registerIssuer({}), () => s.waitFor('0x00')]) {
      await assert.rejects(op(), (e) => e instanceof ChainError && e.code === 'DISABLED');
    }
  });
});

describe('node states (mocked JSON-RPC)', () => {
  test('pending → confirmed, and the calldata carries only the selector and two 32-byte values', async () => {
    const node = mockNode({ receipts: 'confirm' });
    const port = await node.start();
    const issuer = Wallet.createRandom();
    const s = createChainService(envFor(port, accountsFile({ 'inst-1': { address: issuer.address, privateKey: issuer.privateKey } }), { BESU_CONFIRM_TIMEOUT_MS: '5000' }));
    const ref = credentialRefFor('did:trusttrace:subject:' + 'a'.repeat(32));
    const hash = `0x${crypto.randomBytes(32).toString('hex')}`;
    const sent = await s.submit('issue', { signer: 'inst-1', credentialRef: ref, credentialHash: hash });
    assert.equal(sent.status, 'pending', 'accepted by the node ≠ confirmed');
    assert.equal(sent.from, issuer.address);
    const done = await s.waitFor(sent.txHash);
    assert.equal(done.status, 'confirmed');
    assert.ok(done.blockNumber > 0);
    const tx = Transaction.from(node.sent[0].raw);
    assert.equal(tx.chainId, BigInt(CHAIN_ID));
    assert.equal(tx.gasPrice, 0n);
    assert.equal((tx.data.length - 2) / 2, 4 + 32 + 32, 'selector + credentialRef + credentialHash only');
    assert.deepEqual([...iface.decodeFunctionData('issueCredential', tx.data)], [ref, hash]);
    s.close();
    await node.stop();
  });

  test('a mined but failed transaction is reported as failed', async () => {
    const node = mockNode({ receipts: 'fail' });
    const port = await node.start();
    const issuer = Wallet.createRandom();
    const s = createChainService(envFor(port, accountsFile({ 'inst-1': { address: issuer.address, privateKey: issuer.privateKey } }), { BESU_CONFIRM_TIMEOUT_MS: '5000' }));
    const sent = await s.submit('revoke', { signer: 'inst-1', credentialRef: credentialRefFor('x') });
    assert.equal((await s.waitFor(sent.txHash)).status, 'failed');
    s.close();
    await node.stop();
  });

  test('no receipt within the confirmation window stays pending (never assumed confirmed)', async () => {
    const node = mockNode({ receipts: 'never' });
    const port = await node.start();
    const issuer = Wallet.createRandom();
    const s = createChainService(envFor(port, accountsFile({ 'inst-1': { address: issuer.address, privateKey: issuer.privateKey } })));
    const sent = await s.submit('issue', { signer: 'inst-1', credentialRef: credentialRefFor('y'), credentialHash: `0x${'11'.repeat(32)}` });
    assert.deepEqual(await s.waitFor(sent.txHash, 1500), { status: 'pending', txHash: sent.txHash });
    s.close();
    await node.stop();
  });

  test('an institution without an issuer account cannot submit', async () => {
    const node = mockNode();
    const port = await node.start();
    const s = createChainService(envFor(port, accountsFile()));
    await assert.rejects(s.submit('issue', { signer: 'inst-unknown', credentialRef: credentialRefFor('z'), credentialHash: `0x${'22'.repeat(32)}` }), (e) => e.code === 'ISSUER_NOT_REGISTERED');
    assert.equal(node.sent.length, 0);
    s.close();
    await node.stop();
  });

  test('node unavailable and node timeout are reported as such, without internal details', async () => {
    const down = createChainService(envFor(9, accountsFile(), { BESU_RPC_TIMEOUT_MS: '800' }));
    const h = await down.health();
    assert.equal(h.state, 'unavailable');
    await assert.rejects(down.readCredential(credentialRefFor('a')), (e) => e.code === 'UNAVAILABLE' && !e.message.includes('127.0.0.1'));
    const node = mockNode({ hang: true });
    const port = await node.start();
    const slow = createChainService(envFor(port, accountsFile(), { BESU_RPC_TIMEOUT_MS: '700' }));
    const started = Date.now();
    await assert.rejects(slow.readCredential(credentialRefFor('a')), (e) => e.code === 'TIMEOUT');
    assert.ok(Date.now() - started < 5000);
    down.close();
    slow.close();
    await node.stop();
  });

  test('wrong chain or missing contract is refused before anything is sent', async () => {
    const node = mockNode();
    const port = await node.start();
    const wrong = createChainService(envFor(port, accountsFile(), { BESU_CHAIN_ID: '424242' }));
    await assert.rejects(wrong.readCredential(credentialRefFor('a')), (e) => e.code === 'WRONG_CHAIN');
    assert.equal(node.sent.length, 0);
    wrong.close();
    await node.stop();
  });
});

// ---------------------------------------------------------------------------
async function world(env) {
  const srv = await startServer(env, { operator: true });
  const login = async (email, password = PASSWORD) => (await srv.call('/auth/login', { method: 'POST', body: { email, password } })).data;
  const op = await login(OPERATOR.email, OPERATOR.password);
  const utm = (await srv.call('/institutions?category=IPTA')).data.institutions.find((i) => i.acronym === 'UTM');
  const r = await srv.call('/auth/register', { method: 'POST', body: { role: 'admin', name: 'Registrar UTM', email: 'registrar@utm.edu.my', password: PASSWORD, institutionId: utm.id, verificationProof: { dataUrl: 'data:image/png;base64,' + Buffer.from('id').toString('base64'), fileName: 'id.png', mimeType: 'image/png' } } });
  await srv.call(`/admin/access-requests/${r.data.user.id}/decision`, { method: 'POST', token: op.token, body: { decision: 'approve' } });
  const registrar = await login('registrar@utm.edu.my');
  const alice = (await srv.call('/auth/register', { method: 'POST', body: { role: 'student', name: 'Alice Tan', email: 'alice@student.utm.my', password: PASSWORD, institutionId: utm.id, studentId: 'A21EC0001' } })).data;
  const issue = () => srv.call('/credentials/issue', { method: 'POST', token: registrar.token, body: { studentUserId: alice.user.id, achievementTitle: 'Hackathon Finalist', competencyDomain: 'Leadership' } });
  return { srv, op, utm, registrar, alice, issue };
}
const readCred = (srv, id) => JSON.parse(fs.readFileSync(path.join(srv.dataDir, 'trusttrace_db.json'), 'utf8')).credentials.find((c) => c.id === id);
const until = async (fn, ms = 15000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return null;
    await new Promise((r) => setTimeout(r, 250));
  }
};

describe('backend with the blockchain layer off (the default)', () => {
  let w;
  before(async () => (w = await world({})));
  after(() => w?.srv.stop());

  test('issuance and verification work exactly as before; the chain is reported as disabled', async () => {
    const r = await w.issue();
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.credential.chain, undefined);
    const v = await w.srv.call('/verify', { method: 'POST', token: w.registrar.token, body: { credentialId: r.data.credential.id } });
    assert.equal(v.data.verification.overallValid, true);
    assert.deepEqual(v.data.verification.blockchain, { status: 'disabled' });
  });

  test('blockchain administration is unavailable and Operator-only', async () => {
    assert.equal((await w.srv.call(`/operator/blockchain/institutions/${w.utm.id}/register`, { method: 'POST', token: w.op.token, body: { reason: 'Join' } })).status, 503);
    assert.equal((await w.srv.call(`/operator/blockchain/institutions/${w.utm.id}/register`, { method: 'POST', token: w.registrar.token, body: { reason: 'Join' } })).status, 403);
    assert.equal((await w.srv.call('/operator/blockchain/status', { token: w.alice.token })).status, 403);
    const st = await w.srv.call('/operator/blockchain/status', { token: w.op.token });
    assert.deepEqual([st.data.state, st.data.health.state], ['disabled', 'disabled']);
  });
});

describe('backend with the blockchain node unavailable', () => {
  let w;
  before(async () => (w = await world(envFor(9, accountsFile(), { BESU_RPC_TIMEOUT_MS: '800' }))));
  after(() => w?.srv.stop());

  test('the credential is still issued and verifiable; anchoring is FAILED (not silently successful); verification says unavailable', async () => {
    const r = await w.issue();
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.credential.chain.status, 'submitting');
    const settled = await until(() => (readCred(w.srv, r.data.credential.id).chain?.status === 'failed' ? readCred(w.srv, r.data.credential.id) : null));
    assert.ok(settled, 'anchoring settled');
    assert.equal(settled.chain.error, 'UNAVAILABLE');
    assert.equal(settled.chain.txHash, undefined);
    const v = await w.srv.call('/verify', { method: 'POST', token: w.registrar.token, body: { credentialId: r.data.credential.id } });
    assert.equal(v.data.verification.blockchain.status, 'unavailable');
    assert.equal(v.data.verification.overallValid, true, 'signature and registry still decide when the chain is down');
    const st = await w.srv.call('/operator/blockchain/status', { token: w.op.token });
    assert.equal(st.data.health.state, 'unavailable');
    assert.ok(JSON.parse(fs.readFileSync(path.join(w.srv.dataDir, 'trusttrace_db.json'), 'utf8')).auditLog.some((e) => e.action === 'credential.chain_anchor_failed'));
  });
});
