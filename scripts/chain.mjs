#!/usr/bin/env node
// Local Hyperledger Besu network for TrustTrace (Stage 7) — DEVELOPMENT ONLY.
//
//   npm run chain -- compile          compile contracts/TrustTraceCredentialRegistry.sol → blockchain/artifacts/
//   npm run chain -- setup            generate a 4-validator IBFT 2.0 network (genesis, node keys, dev accounts)
//   npm run chain -- start            start the four validators (127.0.0.1 only) and wait for blocks
//   npm run chain -- status           block height, peers, validators, chain id of every node
//   npm run chain -- deploy           deploy the credential registry; prints the backend settings
//   npm run chain -- stop             stop the validators (data is kept)
//   npm run chain -- reset --yes      stop and DELETE the disposable local chain data (blockchain/data)
//
// Everything generated (node keys, dev account keys, chain data, logs) lives in
// blockchain/data/ — git-ignored, mode 600 for keys, never committed. These are
// clearly labelled development-only keys, unrelated to the Stage 5 institution
// keyring (which this script never touches). Networking is local-only: P2P and
// JSON-RPC bind to 127.0.0.1, discovery is off, peers are the 4 static nodes.
import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'blockchain', 'data');
const TEMPLATE = path.join(ROOT, 'blockchain', 'network', 'ibftConfigFile.json');
const ARTIFACTS = path.join(ROOT, 'blockchain', 'artifacts');
const TOOLS = process.env.TRUSTTRACE_TOOLS || path.join(os.homedir(), 'TrustTrace_Tools');
const BESU = process.env.BESU_HOME ? path.join(process.env.BESU_HOME, 'bin', 'besu') : path.join(TOOLS, 'besu-26.11.3', 'bin', 'besu');
const JAVA_HOME = process.env.BESU_JAVA_HOME || path.join(TOOLS, 'jdk-25.0.5.1+2', 'Contents', 'Home');
// Modest per-node memory (four nodes on one laptop).
const BESU_OPTS = process.env.BESU_NODE_OPTS || '-Xmx448m -Xms96m -XX:+UseSerialGC -XX:MaxMetaspaceSize=192m';
const NODES = [0, 1, 2, 3].map((i) => ({ name: `node${i + 1}`, p2p: 30303 + i, rpc: 8545 + i }));
const [command, ...args] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = (o) => console.log(JSON.stringify(o, null, 2));
const writePrivate = (file, text) => {
  fs.writeFileSync(file, text, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
};

async function rpc(port, method, params = [], timeoutMs = 3000) {
  const res = await fetch(`http://127.0.0.1:${port}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(timeoutMs)
  });
  const data = await res.json();
  if (data.error) throw new Error(data.error.message);
  return data.result;
}

function besu(argv, opts = {}) {
  return spawnSync(BESU, argv, { env: { ...process.env, JAVA_HOME, BESU_OPTS }, encoding: 'utf8', ...opts });
}

// ------------------------------------------------------------------ compile
function compile() {
  const solcPath = path.join(ROOT, 'node_modules', 'solc', 'index.js');
  return import(solcPath).then(({ default: solc }) => {
    const file = 'TrustTraceCredentialRegistry.sol';
    const source = fs.readFileSync(path.join(ROOT, 'contracts', file), 'utf8');
    const input = {
      language: 'Solidity',
      sources: { [file]: { content: source } },
      // berlin: matches the genesis (berlinBlock 0, no EIP-1559 fees).
      settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: 'berlin', outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object', 'evm.deployedBytecode.object'] } } }
    };
    const result = JSON.parse(solc.compile(JSON.stringify(input)));
    const errors = (result.errors || []).filter((e) => e.severity === 'error');
    if (errors.length) throw new Error(errors.map((e) => e.formattedMessage).join('\n'));
    const c = result.contracts[file].TrustTraceCredentialRegistry;
    const artifact = {
      contractName: 'TrustTraceCredentialRegistry',
      compiler: { version: solc.version(), settings: input.settings },
      sourceSha256: crypto.createHash('sha256').update(source).digest('hex'),
      abi: c.abi,
      bytecode: `0x${c.evm.bytecode.object}`,
      deployedBytecode: `0x${c.evm.deployedBytecode.object}`
    };
    fs.mkdirSync(ARTIFACTS, { recursive: true });
    fs.writeFileSync(path.join(ARTIFACTS, 'TrustTraceCredentialRegistry.json'), JSON.stringify(artifact, null, 2));
    return { compiler: artifact.compiler.version, abiEntries: artifact.abi.length, bytecodeBytes: (artifact.bytecode.length - 2) / 2 };
  });
}

// -------------------------------------------------------------------- setup
async function setup() {
  if (fs.existsSync(path.join(DATA, 'networkFiles'))) throw new Error('A local network already exists in blockchain/data. Use "reset --yes" first to start over.');
  fs.mkdirSync(DATA, { recursive: true, mode: 0o700 });
  const r = besu(['operator', 'generate-blockchain-config', `--config-file=${TEMPLATE}`, `--to=${path.join(DATA, 'networkFiles')}`, '--private-key-file-name=key']);
  if (r.status !== 0) throw new Error(`besu operator generate-blockchain-config failed:\n${(r.stderr || r.stdout).slice(-2000)}`);
  const keysDir = path.join(DATA, 'networkFiles', 'keys');
  const addresses = fs.readdirSync(keysDir).sort();
  if (addresses.length !== 4) throw new Error(`Expected 4 validator keys, got ${addresses.length}.`);
  const enodes = [];
  NODES.forEach((n, i) => {
    const dir = path.join(DATA, n.name);
    fs.mkdirSync(path.join(dir, 'data'), { recursive: true, mode: 0o700 });
    writePrivate(path.join(dir, 'key'), fs.readFileSync(path.join(keysDir, addresses[i], 'key'), 'utf8'));
    const pub = fs.readFileSync(path.join(keysDir, addresses[i], 'key.pub'), 'utf8').trim().replace(/^0x/, '');
    fs.writeFileSync(path.join(dir, 'key.pub'), `0x${pub}`);
    enodes.push(`enode://${pub}@127.0.0.1:${n.p2p}`);
    n.validator = addresses[i];
  });
  for (const a of addresses) fs.chmodSync(path.join(keysDir, a, 'key'), 0o600);
  fs.writeFileSync(path.join(DATA, 'static-nodes.json'), JSON.stringify(enodes, null, 2));
  // Development-only application accounts (ethers wallets). NOT the Stage 5 keyring.
  const { Wallet } = await import('ethers');
  const admin = Wallet.createRandom();
  writePrivate(
    path.join(DATA, 'dev-accounts.json'),
    JSON.stringify({ warning: 'DEVELOPMENT ONLY — local Besu test accounts. Never use on any real network. Not the Stage 5 institution keyring.', admin: { address: admin.address, privateKey: admin.privateKey }, issuers: {} }, null, 2)
  );
  const genesis = JSON.parse(fs.readFileSync(path.join(DATA, 'networkFiles', 'genesis.json'), 'utf8'));
  const network = { chainId: genesis.config.chainId, consensus: 'IBFT 2.0', ibft2: genesis.config.ibft2, validators: addresses.map((a) => `0x${a.replace(/^0x/, '')}`), nodes: NODES.map(({ name, p2p, rpc }) => ({ name, p2p, rpc })), createdAt: new Date().toISOString() };
  fs.writeFileSync(path.join(DATA, 'network.json'), JSON.stringify(network, null, 2));
  return { ...network, adminAddress: admin.address, files: 'blockchain/data (git-ignored; keys mode 600)' };
}

// -------------------------------------------------------------------- start
const pidsFile = path.join(DATA, 'pids.json');
const readPids = () => (fs.existsSync(pidsFile) ? JSON.parse(fs.readFileSync(pidsFile, 'utf8')) : {});
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function start() {
  if (!fs.existsSync(path.join(DATA, 'static-nodes.json'))) throw new Error('No local network yet: run "setup" first.');
  const pids = readPids();
  for (const n of NODES) {
    if (pids[n.name] && alive(pids[n.name])) continue;
    const dir = path.join(DATA, n.name);
    const log = fs.openSync(path.join(dir, 'besu.log'), 'a');
    const argv = [
      `--data-path=${path.join(dir, 'data')}`,
      `--node-private-key-file=${path.join(dir, 'key')}`,
      `--genesis-file=${path.join(DATA, 'networkFiles', 'genesis.json')}`,
      '--p2p-host=127.0.0.1',
      '--p2p-interface=127.0.0.1',
      `--p2p-port=${n.p2p}`,
      '--discovery-enabled=false',
      `--static-nodes-file=${path.join(DATA, 'static-nodes.json')}`,
      '--nat-method=NONE',
      '--max-peers=8',
      '--rpc-http-enabled',
      '--rpc-http-host=127.0.0.1',
      `--rpc-http-port=${n.rpc}`,
      '--rpc-http-api=ETH,NET,IBFT,WEB3,TXPOOL',
      '--host-allowlist=localhost,127.0.0.1',
      '--profile=ENTERPRISE',
      '--min-gas-price=0',
      '--revert-reason-enabled',
      '--logging=INFO'
    ];
    const child = spawn(BESU, argv, { env: { ...process.env, JAVA_HOME, BESU_OPTS }, detached: true, stdio: ['ignore', log, log] });
    child.unref();
    pids[n.name] = child.pid;
    fs.writeFileSync(pidsFile, JSON.stringify(pids, null, 2));
  }
  // Wait for RPC, peers and block production.
  const deadline = Date.now() + 180000;
  for (;;) {
    try {
      const s = await status();
      if (s.nodes.every((n) => n.peers >= 3) && s.nodes[0].block >= 2) return s;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) throw new Error('The network did not start producing blocks within 3 minutes. See blockchain/data/node*/besu.log.');
    await sleep(2000);
  }
}

async function status() {
  const nodes = [];
  for (const n of NODES) {
    const block = parseInt(await rpc(n.rpc, 'eth_blockNumber'), 16);
    nodes.push({
      name: n.name,
      rpc: `http://127.0.0.1:${n.rpc}`,
      chainId: parseInt(await rpc(n.rpc, 'eth_chainId'), 16),
      block,
      peers: parseInt(await rpc(n.rpc, 'net_peerCount'), 16),
      validators: (await rpc(n.rpc, 'ibft_getValidatorsByBlockNumber', ['latest'])).length,
      pid: readPids()[n.name] || null
    });
  }
  return { consensus: 'IBFT 2.0', nodes };
}

async function stop() {
  const pids = readPids();
  for (const pid of Object.values(pids)) if (alive(pid)) process.kill(pid, 'SIGTERM');
  for (let i = 0; i < 40 && Object.values(pids).some(alive); i++) await sleep(500);
  for (const pid of Object.values(pids)) if (alive(pid)) process.kill(pid, 'SIGKILL');
  if (fs.existsSync(pidsFile)) fs.rmSync(pidsFile);
  return { stopped: Object.keys(pids) };
}

// ------------------------------------------------------------------- deploy
async function deploy() {
  const artifactFile = path.join(ARTIFACTS, 'TrustTraceCredentialRegistry.json');
  if (!fs.existsSync(artifactFile)) await compile();
  const artifact = JSON.parse(fs.readFileSync(artifactFile, 'utf8'));
  const accounts = JSON.parse(fs.readFileSync(path.join(DATA, 'dev-accounts.json'), 'utf8'));
  const { JsonRpcProvider, Wallet, ContractFactory } = await import('ethers');
  const network = JSON.parse(fs.readFileSync(path.join(DATA, 'network.json'), 'utf8'));
  const provider = new JsonRpcProvider(`http://127.0.0.1:${NODES[0].rpc}`, network.chainId, { staticNetwork: true });
  const admin = new Wallet(accounts.admin.privateKey, provider);
  const factory = new ContractFactory(artifact.abi, artifact.bytecode, admin);
  const contract = await factory.deploy({ gasPrice: 0, type: 0, gasLimit: 3_000_000 });
  const receipt = await contract.deploymentTransaction().wait(1, 60000);
  const deployment = {
    chainId: network.chainId,
    contract: 'TrustTraceCredentialRegistry',
    address: await contract.getAddress(),
    admin: admin.address,
    transactionHash: receipt.hash,
    blockNumber: receipt.blockNumber,
    sourceSha256: artifact.sourceSha256,
    deployedAt: new Date().toISOString()
  };
  fs.writeFileSync(path.join(DATA, 'deployment.json'), JSON.stringify(deployment, null, 2));
  provider.destroy();
  return {
    ...deployment,
    backendSettings: {
      BLOCKCHAIN_PROVIDER: 'besu',
      BESU_RPC_URL: `http://127.0.0.1:${NODES[0].rpc}`,
      BESU_CHAIN_ID: String(network.chainId),
      BESU_REGISTRY_ADDRESS: deployment.address,
      BESU_DEV_ACCOUNTS_FILE: 'blockchain/data/dev-accounts.json'
    }
  };
}

// -------------------------------------------------------------------- reset
async function reset() {
  if (!args.includes('--yes')) throw new Error('This deletes the local development chain (blockchain/data). Re-run with --yes to confirm.');
  await stop().catch(() => {});
  const target = path.resolve(DATA);
  if (target !== path.join(ROOT, 'blockchain', 'data')) throw new Error('Refusing: unexpected data path.');
  if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
  return { reset: true, removed: 'blockchain/data' };
}

const commands = { compile, setup, start, status, stop, deploy, reset };
if (!commands[command]) {
  console.log('Commands: compile | setup | start | status | deploy | stop | reset --yes   (see the top of scripts/chain.mjs)');
  process.exit(command ? 2 : 0);
}
commands[command]()
  .then((r) => out(r))
  .catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
