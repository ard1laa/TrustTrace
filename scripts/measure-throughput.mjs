#!/usr/bin/env node
// NFR4 — MEASURED write throughput of the local Hyperledger Besu IBFT 2.0
// network (the proposal's target: at least 100 credential writes per second).
//
//   npm run chain -- start                       (the local network must be running)
//   node scripts/measure-throughput.mjs [--count 2000] [--senders 100]
//
// What it does:
//   • deploys a SEPARATE, throwaway copy of TrustTraceCredentialRegistry (it never
//     touches blockchain/data/deployment.json or the demo's registry, so no real or
//     demo credential is affected);
//   • registers --senders random, in-memory issuer accounts (keys are never saved
//     or printed);
//   • every issuer anchors credentials (issueCredential with random hashes) as fast
//     as the network accepts them;
//   • reads the blocks that contain them and reports the throughput from block
//     timestamps: confirmed writes ÷ elapsed chain time.
// The result is saved to blockchain/data/throughput-<time>.json (git-ignored).
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JsonRpcProvider, Wallet, ContractFactory, Interface } from 'ethers';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'blockchain', 'data');
const arg = (name, def) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? Number(process.argv[i + 1]) : def;
};
const COUNT = arg('--count', 2000);
const SENDERS = Math.min(arg('--senders', 100), COUNT);
const IN_FLIGHT = arg('--in-flight', 4); // per sender: stays within Besu's per-account pool limits
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand32 = () => `0x${crypto.randomBytes(32).toString('hex')}`;

const network = JSON.parse(fs.readFileSync(path.join(DATA, 'network.json'), 'utf8'));
const accounts = JSON.parse(fs.readFileSync(path.join(DATA, 'dev-accounts.json'), 'utf8'));
const rpc = `http://127.0.0.1:${network.nodes[0].rpc}`;
const provider = new JsonRpcProvider(rpc, network.chainId, { staticNetwork: true, batchMaxCount: 1 });
const artifact = JSON.parse(fs.readFileSync(path.join(ROOT, 'blockchain', 'artifacts', 'TrustTraceCredentialRegistry.json'), 'utf8'));
const iface = new Interface(artifact.abi);
const TX = { gasPrice: 0, type: 0, chainId: network.chainId };

async function waitFor(hashes, timeoutMs = 120000) {
  const pending = new Set(hashes);
  const t = Date.now();
  while (pending.size && Date.now() - t < timeoutMs) {
    await Promise.all([...pending].slice(0, 200).map(async (h) => {
      const r = await provider.getTransactionReceipt(h);
      if (r) {
        if (r.status !== 1) throw new Error(`transaction failed: ${h}`);
        pending.delete(h);
      }
    }));
    if (pending.size) await sleep(500);
  }
  if (pending.size) throw new Error(`${pending.size} transactions were not confirmed in time`);
}

async function main() {
  await provider.getBlockNumber().catch(() => {
    throw new Error(`The local Besu network is not running (${rpc}). Start it with: npm run chain -- start`);
  });
  const admin = new Wallet(accounts.admin.privateKey, provider);
  console.log(`NFR4 throughput test: ${COUNT} credential writes from ${SENDERS} issuer accounts on the local IBFT network (block period ${JSON.parse(fs.readFileSync(path.join(ROOT, 'blockchain', 'network', 'ibftConfigFile.json'), 'utf8')).genesis.config.ibft2.blockperiodseconds} s, 4 validators).`);

  // 1. A throwaway registry, only for this test.
  const contract = await new ContractFactory(artifact.abi, artifact.bytecode, admin).deploy({ ...TX, gasLimit: 3_000_000 });
  await contract.deploymentTransaction().wait(1, 60000);
  const address = await contract.getAddress();
  console.log(`• Deployed a separate test registry at ${address} (the demo's registry is not used).`);

  // 2. Issuer accounts (in memory only), registered by the admin.
  const issuers = Array.from({ length: SENDERS }, () => Wallet.createRandom().connect(provider));
  let adminNonce = await provider.getTransactionCount(admin.address, 'pending');
  for (let i = 0; i < issuers.length; i += IN_FLIGHT) {
    const batch = issuers.slice(i, i + IN_FLIGHT);
    const hashes = [];
    for (const w of batch) {
      const signed = await admin.signTransaction({ ...TX, to: address, nonce: adminNonce++, gasLimit: 200_000, data: iface.encodeFunctionData('registerIssuer', [w.address, rand32()]) });
      hashes.push((await provider.broadcastTransaction(signed)).hash);
    }
    await waitFor(hashes);
  }
  console.log(`• Registered ${SENDERS} issuer accounts.`);

  // 3. Pre-sign every write (signing is not part of the network's throughput).
  const perSender = Math.ceil(COUNT / SENDERS);
  const queues = [];
  let total = 0;
  for (const w of issuers) {
    const q = [];
    for (let n = 0; n < perSender && total < COUNT; n++, total++) {
      q.push(await w.signTransaction({ ...TX, to: address, nonce: n, gasLimit: 200_000, data: iface.encodeFunctionData('issueCredential', [rand32(), rand32()]) }));
    }
    queues.push(q);
  }
  console.log(`• Signed ${total} writes; sending…`);

  // 4. Send: each issuer keeps up to IN_FLIGHT unconfirmed writes in the pool.
  //    One watcher reads each new block (instead of every sender polling), and
  //    at most MAX_RPC requests are open at once.
  const startBlock = await provider.getBlockNumber();
  const sentAt = Date.now();
  const hashes = [];
  const confirmedSet = new Set();
  let watching = true;
  let seen = startBlock;
  const watcher = (async () => {
    while (watching) {
      const head = await provider.getBlockNumber().catch(() => seen);
      for (; seen < head; ) {
        const blk = await provider.getBlock(seen + 1).catch(() => null);
        if (!blk) break;
        for (const h of blk.transactions) confirmedSet.add(h.toLowerCase());
        seen += 1;
      }
      await sleep(250);
    }
  })();
  const MAX_RPC = 24;
  let open = 0;
  const slot = async () => {
    while (open >= MAX_RPC) await sleep(5);
    open++;
  };
  const until = async (h) => {
    while (!confirmedSet.has(h.toLowerCase())) await sleep(100);
  };
  await Promise.all(queues.map(async (q) => {
    const mine = [];
    for (let n = 0; n < q.length; n++) {
      if (mine.length >= IN_FLIGHT) await until(mine[mine.length - IN_FLIGHT]);
      for (;;) {
        await slot();
        try {
          const h = (await provider.broadcastTransaction(q[n])).hash;
          mine.push(h);
          hashes.push(h);
          break;
        } catch (e) {
          if (/already known|known transaction/i.test(e.message)) break;
          await sleep(300); // pool busy for this account: try again after a moment
        } finally {
          open--;
        }
      }
    }
    for (const h of mine) await until(h);
  }));
  const wallMs = Date.now() - sentAt;
  watching = false;
  await watcher;

  // 5. Throughput from the chain itself: the blocks that contain these writes.
  const ours = new Set(hashes.map((h) => h.toLowerCase()));
  const endBlock = await provider.getBlockNumber();
  const blocks = [];
  for (let b = startBlock; b <= endBlock; b++) {
    const blk = await provider.getBlock(b);
    const count = blk.transactions.filter((h) => ours.has(h.toLowerCase())).length;
    blocks.push({ number: b, timestamp: blk.timestamp, count, gasUsed: Number(blk.gasUsed), gasLimit: Number(blk.gasLimit) });
  }
  const used = blocks.filter((b) => b.count > 0);
  const first = used[0];
  const last = used[used.length - 1];
  const prev = blocks.find((b) => b.number === first.number - 1) || { timestamp: first.timestamp - 2 };
  const confirmed = used.reduce((a, b) => a + b.count, 0);
  const chainSeconds = Math.max(1, last.timestamp - prev.timestamp);
  const peak = Math.max(...used.map((b) => b.count));
  const sample = await provider.getTransactionReceipt(hashes[0]);
  const result = {
    measuredAt: new Date().toISOString(),
    network: { consensus: 'IBFT 2.0', validators: network.validators.length, chainId: network.chainId, blockPeriodSeconds: 2, blockGasLimit: first.gasLimit, host: 'single laptop (all 4 validators on one machine)' },
    writes: { requested: COUNT, confirmed, senders: SENDERS },
    blocksUsed: used.length,
    chainSeconds,
    throughputTps: Number((confirmed / chainSeconds).toFixed(1)),
    peakBlockTps: Number((peak / 2).toFixed(1)),
    peakWritesPerBlock: peak,
    gasPerWrite: Number(sample.gasUsed),
    maxWritesPerBlockByGas: Math.floor(first.gasLimit / Number(sample.gasUsed)),
    wallClockSeconds: Number((wallMs / 1000).toFixed(1)),
    nfr4Target: '>= 100 writes per second',
    nfr4Met: confirmed / chainSeconds >= 100
  };
  const out = path.join(DATA, `throughput-${result.measuredAt.replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result, null, 2));
  console.log(`Saved: ${out}`);
  provider.destroy();
}

main().catch((e) => {
  console.error(`Failed: ${e.message}`);
  provider.destroy();
  process.exit(1);
});
