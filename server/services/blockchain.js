// Blockchain status layer (Stage 7): a replaceable adapter for the local
// Hyperledger Besu (IBFT 2.0) network and the TrustTraceCredentialRegistry
// contract (contracts/TrustTraceCredentialRegistry.sol).
//
// BLOCKCHAIN_PROVIDER = off (default) | besu
//   BESU_RPC_URL            JSON-RPC of a LOCAL node (http://127.0.0.1:8545); remote URLs are refused
//   BESU_CHAIN_ID           expected private chain id (public Ethereum chain ids are refused)
//   BESU_REGISTRY_ADDRESS   deployed registry contract
//   BESU_DEV_ACCOUNTS_FILE  development signing accounts (blockchain/data/dev-accounts.json):
//                           the platform admin account and one issuer account per
//                           institution. Development only — refused in production;
//                           completely separate from the Stage 5 institution keyring.
//   BESU_RPC_TIMEOUT_MS     per-request timeout (default 5000)
//   BESU_CONFIRM_TIMEOUT_MS how long to wait for a receipt (default 30000)
//
// The chain holds only bytes32 values (credential reference, credential hash,
// institution reference), issuer addresses, timestamps and status — no personal
// data. The Stage 5 P-256 signature stays the proof of authenticity; the chain
// says whether a credential was registered and whether it is revoked.
// Nothing here ever reports success before a transaction is mined (receipt).
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JsonRpcProvider, FetchRequest, Wallet, Contract, Interface, isAddress } from 'ethers';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ARTIFACT = path.join(ROOT, 'blockchain', 'artifacts', 'TrustTraceCredentialRegistry.json');

export class ChainError extends Error {
  constructor(code, message, status = 502) {
    super(message);
    this.code = code; // DISABLED | MISCONFIGURED | UNAVAILABLE | TIMEOUT | WRONG_CHAIN | NO_CONTRACT | ISSUER_NOT_REGISTERED | REVERTED | FAILED
    this.status = status;
  }
}

// Public Ethereum networks this stage must never touch (mainnet, testnets, major L2s).
const PUBLIC_CHAIN_IDS = new Set([1, 3, 4, 5, 42, 10, 56, 100, 137, 250, 324, 1101, 8453, 17000, 42161, 43114, 59144, 534352, 560048, 11155111, 11155420, 84532, 421614, 80002]);

const sha256Hex = (text) => crypto.createHash('sha256').update(Buffer.from(String(text), 'utf8')).digest('hex');
/** On-chain pseudonymous credential reference: SHA-256 of the per-credential subject DID. */
export const credentialRefFor = (subjectRef) => `0x${sha256Hex(subjectRef)}`;
/** On-chain institution reference: SHA-256 of the institution's public DID. */
export const institutionRefFor = (issuerDid) => `0x${sha256Hex(issuerDid)}`;

export const chainProviderName = (env = process.env) => String(env.BLOCKCHAIN_PROVIDER || 'off').trim().toLowerCase() || 'off';

function isLocalRpc(url) {
  try {
    const u = new URL(url);
    return ['http:', 'https:'].includes(u.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) && !u.username && !u.password;
  } catch {
    return false;
  }
}

/** Configuration problems (never includes secret values). */
export function chainConfigProblems(env = process.env) {
  const provider = chainProviderName(env);
  if (provider === 'off') return [];
  if (provider !== 'besu') return [`BLOCKCHAIN_PROVIDER must be off or besu (got "${provider}").`];
  const problems = [];
  if (env.NODE_ENV === 'production') problems.push('BLOCKCHAIN_PROVIDER=besu is a local development network in this stage and is not allowed in production.');
  if (!isLocalRpc(env.BESU_RPC_URL)) problems.push('BESU_RPC_URL must be a local node (http://127.0.0.1:<port>), without credentials.');
  const chainId = Number(env.BESU_CHAIN_ID);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) problems.push('BESU_CHAIN_ID must be the private chain id.');
  else if (PUBLIC_CHAIN_IDS.has(chainId)) problems.push('BESU_CHAIN_ID is a public Ethereum network id; only the private local chain is allowed.');
  if (!isAddress(String(env.BESU_REGISTRY_ADDRESS || ''))) problems.push('BESU_REGISTRY_ADDRESS must be the deployed registry contract address.');
  const file = String(env.BESU_DEV_ACCOUNTS_FILE || '');
  if (!file) problems.push('BESU_DEV_ACCOUNTS_FILE is required (development signing accounts).');
  else {
    const p = path.resolve(ROOT, file);
    if (!fs.existsSync(p)) problems.push('BESU_DEV_ACCOUNTS_FILE does not exist.');
    else if ((fs.statSync(p).mode & 0o077) !== 0) problems.push('BESU_DEV_ACCOUNTS_FILE must be readable only by its owner (chmod 600).');
  }
  if (!fs.existsSync(ARTIFACT)) problems.push('The registry contract artifact is missing (npm run chain -- compile).');
  return problems;
}

// Reverts are decoded to the contract's custom error names (no free text exists).
const REVERT_MESSAGES = {
  NotAdmin: 'Only the platform admin account may do this.',
  NotAuthorizedIssuer: 'This institution is not an enabled issuer on the blockchain.',
  IssuerAlreadyRegistered: 'This issuer account is already registered.',
  UnknownIssuer: 'Unknown issuer account.',
  InvalidValue: 'Invalid value.',
  CredentialAlreadyRegistered: 'This credential is already registered on the blockchain.',
  HashAlreadyRegistered: 'This credential hash is already registered on the blockchain.',
  UnknownCredential: 'This credential is not registered on the blockchain.',
  NotSameInstitution: 'Only the issuing institution (or the platform) can change this credential’s status.',
  AlreadyRevoked: 'Already revoked on the blockchain.',
  NotRevoked: 'Not revoked on the blockchain.'
};

export function createChainService(env = process.env) {
  const name = chainProviderName(env);
  const problems = chainConfigProblems(env);
  const enabled = name === 'besu' && problems.length === 0;
  const state = name === 'off' ? 'disabled' : enabled ? 'configured' : 'misconfigured';
  const off = () => new ChainError(name === 'off' ? 'DISABLED' : 'MISCONFIGURED', name === 'off' ? 'The blockchain layer is turned off on this server.' : 'The blockchain layer is not configured correctly.', 503);
  if (!enabled) {
    const fail = async () => {
      throw off();
    };
    return { provider: name, state, enabled: false, problems, health: async () => ({ state: name === 'off' ? 'disabled' : 'misconfigured', problems }), registerIssuer: fail, setIssuerEnabled: fail, submit: fail, waitFor: fail, readCredential: fail, issuerInfo: fail, contractInfo: () => null, issuerAddressOf: () => null, close: () => {} };
  }

  const artifact = JSON.parse(fs.readFileSync(ARTIFACT, 'utf8'));
  const iface = new Interface(artifact.abi);
  const chainId = Number(env.BESU_CHAIN_ID);
  const registry = String(env.BESU_REGISTRY_ADDRESS);
  const accountsFile = path.resolve(ROOT, String(env.BESU_DEV_ACCOUNTS_FILE));
  const rpcTimeout = Math.min(60000, Math.max(500, Number(env.BESU_RPC_TIMEOUT_MS) || 5000));
  const confirmTimeout = Math.min(300000, Math.max(1000, Number(env.BESU_CONFIRM_TIMEOUT_MS) || 30000));
  const request = new FetchRequest(String(env.BESU_RPC_URL));
  request.timeout = rpcTimeout;
  const provider = new JsonRpcProvider(request, chainId, { staticNetwork: true, batchMaxCount: 1, pollingInterval: 500 });
  const reader = new Contract(registry, artifact.abi, provider);
  let verifiedNetwork = false;

  // Map low-level errors to a few safe codes (no URLs, keys or raw bodies).
  const wrap = (err, what) => {
    if (err instanceof ChainError) return err;
    const data = err?.data || err?.info?.error?.data || err?.error?.data;
    if (typeof data === 'string' && data.startsWith('0x') && data.length >= 10) {
      try {
        const decoded = iface.parseError(data);
        if (decoded) return new ChainError('REVERTED', REVERT_MESSAGES[decoded.name] || `Rejected by the registry (${decoded.name}).`, 409);
      } catch {
        // not one of ours
      }
    }
    if (err?.code === 'CALL_EXCEPTION') return new ChainError('REVERTED', `Rejected by the registry (${what}).`, 409);
    if (err?.code === 'TIMEOUT' || /timeout/i.test(String(err?.shortMessage || err?.message))) return new ChainError('TIMEOUT', `The blockchain node did not answer in time (${what}).`, 504);
    return new ChainError('UNAVAILABLE', `The blockchain node is unavailable (${what}).`, 503);
  };

  async function assertNetwork() {
    if (verifiedNetwork) return;
    let id;
    let code;
    try {
      id = Number((await provider.getNetwork()).chainId);
      const fromNode = Number(await provider.send('eth_chainId', []));
      if (fromNode !== chainId) throw new ChainError('WRONG_CHAIN', 'The node is on a different chain than configured.', 503);
      code = await provider.getCode(registry);
    } catch (err) {
      throw wrap(err, 'network check');
    }
    if (id !== chainId) throw new ChainError('WRONG_CHAIN', 'The node is on a different chain than configured.', 503);
    if (!code || code === '0x') throw new ChainError('NO_CONTRACT', 'The registry contract is not deployed at the configured address.', 503);
    verifiedNetwork = true;
  }

  // Development signing accounts (owner-only file; private keys never leave this module).
  const loadAccounts = () => JSON.parse(fs.readFileSync(accountsFile, 'utf8'));
  const saveAccounts = (data) => {
    const tmp = `${accountsFile}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, accountsFile);
  };
  const walletFor = (signer) => {
    const accounts = loadAccounts();
    const entry = signer === 'admin' ? accounts.admin : accounts.issuers?.[signer];
    if (!entry?.privateKey) throw new ChainError('ISSUER_NOT_REGISTERED', 'This institution has no issuer account on the blockchain yet (Platform Operator: register it first).', 409);
    return new Wallet(entry.privateKey, provider);
  };

  // One transaction at a time per signing account (keeps nonces in order).
  const queues = new Map();
  const serial = (key, fn) => {
    const next = (queues.get(key) || Promise.resolve()).catch(() => {}).then(fn);
    queues.set(key, next);
    return next;
  };

  /**
   * Sends a registry transaction from `signer` ('admin' or an institution id).
   * Simulated first: a revert is reported (decoded) and nothing is sent.
   * Resolves once the node ACCEPTED the transaction — status "pending" — with its hash.
   */
  async function send(signer, method, args, { skipPreflight = false } = {}) {
    await assertNetwork();
    const wallet = walletFor(signer);
    const contract = new Contract(registry, artifact.abi, wallet);
    return serial(wallet.address, async () => {
      try {
        if (!skipPreflight) await contract[method].staticCall(...args);
        const tx = await contract[method](...args, { gasPrice: 0, type: 0, gasLimit: 400000, chainId });
        return { status: 'pending', txHash: tx.hash, from: wallet.address };
      } catch (err) {
        throw wrap(err, method);
      }
    });
  }

  /** Waits for a receipt: confirmed (status 1), failed (status 0) or still pending (timeout). */
  async function waitFor(txHash, timeoutMs = confirmTimeout) {
    // Plain polling with a deadline (no long-lived subscriptions).
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      let receipt = null;
      try {
        receipt = await provider.getTransactionReceipt(txHash);
      } catch (err) {
        throw wrap(err, 'receipt');
      }
      if (receipt) return { status: receipt.status === 1 ? 'confirmed' : 'failed', txHash, blockNumber: receipt.blockNumber, blockHash: receipt.blockHash };
      if (Date.now() >= deadline) return { status: 'pending', txHash };
      await new Promise((r) => setTimeout(r, Math.min(500, Math.max(50, deadline - Date.now()))));
    }
  }

  return {
    provider: name,
    state,
    enabled: true,
    problems: [],
    contractInfo: () => ({ chainId, address: registry }),
    async health() {
      try {
        await assertNetwork();
        const [blockNumber, peers, validators, admin, count] = await Promise.all([
          provider.getBlockNumber(),
          provider.send('net_peerCount', []).then((x) => Number(x)),
          provider.send('ibft_getValidatorsByBlockNumber', ['latest']).catch(() => null),
          reader.admin(),
          reader.credentialCount()
        ]);
        return { state: 'ok', chainId, contract: registry, blockNumber, peers, validators: validators?.length ?? null, admin, adminIsPlatform: admin.toLowerCase() === loadAccounts().admin.address.toLowerCase(), credentialCount: Number(count) };
      } catch (err) {
        const e = wrap(err, 'health');
        return { state: e.code === 'TIMEOUT' ? 'timeout' : e.code === 'UNAVAILABLE' ? 'unavailable' : e.code.toLowerCase(), message: e.message };
      }
    },
    /** Platform Operator workflow: gives an institution an issuer account and registers it (waits for the receipt). */
    async registerIssuer(institution) {
      if (!institution?.issuerDid) throw new ChainError('ISSUER_NOT_REGISTERED', 'This institution has no signing identity yet (it signs its first credential with Stage 5 keys first).', 409);
      await assertNetwork();
      const accounts = loadAccounts();
      accounts.issuers ||= {};
      if (!accounts.issuers[institution.id]) {
        const w = Wallet.createRandom();
        accounts.issuers[institution.id] = { address: w.address, privateKey: w.privateKey, label: 'development issuer account' };
        saveAccounts(accounts);
      }
      const address = accounts.issuers[institution.id].address;
      const institutionRef = institutionRefFor(institution.issuerDid);
      let current;
      try {
        current = await reader.issuers(address);
      } catch (err) {
        throw wrap(err, 'issuer lookup');
      }
      if (current.registered) return { status: 'confirmed', issuerAddress: address, institutionRef, alreadyRegistered: true, enabled: current.enabled };
      const sent = await send('admin', 'registerIssuer', [address, institutionRef]);
      const done = await waitFor(sent.txHash);
      return { ...done, issuerAddress: address, institutionRef };
    },
    async setIssuerEnabled(institution, enabledFlag) {
      const address = loadAccounts().issuers?.[institution.id]?.address;
      if (!address) throw new ChainError('ISSUER_NOT_REGISTERED', 'This institution has no issuer account on the blockchain.', 409);
      const sent = await send('admin', 'setIssuerEnabled', [address, Boolean(enabledFlag)]);
      return { ...(await waitFor(sent.txHash)), issuerAddress: address };
    },
    /** kind: issue | revoke | reinstate. signer: an institution id or 'admin'. */
    async submit(kind, { signer, credentialRef, credentialHash }, options) {
      const method = { issue: 'issueCredential', revoke: 'revokeCredential', reinstate: 'reinstateCredential' }[kind];
      if (!method) throw new ChainError('FAILED', 'Unknown blockchain operation.', 400);
      const args = kind === 'issue' ? [credentialRef, credentialHash] : [credentialRef];
      return send(signer, method, args, options);
    },
    waitFor,
    async readCredential(credentialRef) {
      await assertNetwork();
      try {
        const r = await reader.getCredential(credentialRef);
        const status = Number(r.status);
        if (status === 0) return { registered: false };
        return {
          registered: true,
          credentialHash: r.credentialHash,
          institutionRef: r.institutionRef,
          issuer: r.issuer,
          issuedAt: new Date(Number(r.issuedAt) * 1000).toISOString(),
          statusChangedAt: new Date(Number(r.statusChangedAt) * 1000).toISOString(),
          status: status === 1 ? 'active' : 'revoked'
        };
      } catch (err) {
        throw wrap(err, 'read');
      }
    },
    async issuerInfo(address) {
      await assertNetwork();
      try {
        const i = await reader.issuers(address);
        return { registered: i.registered, enabled: i.enabled, institutionRef: i.institutionRef };
      } catch (err) {
        throw wrap(err, 'issuer lookup');
      }
    },
    issuerAddressOf: (institutionId) => loadAccounts().issuers?.[institutionId]?.address || null,
    /** Releases the RPC connection (scripts and tests). */
    close: () => provider.destroy()
  };
}

let singleton = null;
export function chainService() {
  if (!singleton) singleton = createChainService(process.env);
  return singleton;
}
