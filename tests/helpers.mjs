// Test harness: starts the real API on a random port with a throwaway data
// folder (your server/data is never touched), plus a local JWKS server so
// Google identity tokens can be signed and verified end to end.
import { spawn, spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const JWT_SECRET = 'test-secret';
// Test-only keyring encryption key (32 bytes, hex). Never used outside tests.
export const TEST_KEYRING_KEY = '7e57'.repeat(16);
export const GOOGLE_CLIENT_ID = 'test-web-client.apps.googleusercontent.com';

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const KID = 'test-key-1';

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

export async function startJwks() {
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: KID, alg: 'RS256', use: 'sig' };
  const server = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}/jwks`, close: () => server.close() };
}

// An identity token signed like Google's. `iss` overrides the issuer (e.g. to
// check that tokens from other providers are refused).
// `issuedAgo` (seconds) backdates the token, e.g. to test re-authentication freshness.
export function idToken({ sub, email, name = '', aud, iss = 'https://accounts.google.com', expIn = 3600, issuedAgo = 0, emailVerified = true, kid = KID }) {
  const now = Math.floor(Date.now() / 1000) - issuedAgo;
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(
    JSON.stringify({
      iss,
      aud: aud || GOOGLE_CLIENT_ID,
      sub,
      email,
      email_verified: emailVerified,
      name,
      iat: now,
      exp: now + expIn
    })
  ).toString('base64url');
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${header}.${body}`), privateKey).toString('base64url');
  return `${header}.${body}.${sig}`;
}

// HS256 access token minted with the test secret (for expiry tests).
export function mintAccessToken(payload) {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const b = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${h}.${b}.${crypto.createHmac('sha256', JWT_SECRET).update(`${h}.${b}`).digest('base64url')}`;
}

export const decodeJwt = (t) => JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString());

// Environment shared by every test server. RATE_LIMIT_MULTIPLIER keeps the
// suite (many sign-ins from one address) under the limits; the rate-limit
// tests start their own server with the real limits.
function testEnv(dataDir, extraEnv) {
  return {
      ...process.env,
      RATE_LIMIT_MULTIPLIER: '1000',
      NODE_ENV: 'test',
      TRUSTTRACE_DATA_DIR: dataDir,
      MONGODB_URI: '',
      JWT_SECRET,
      DEVELOPER_ACCESS_KEY: 'test-key',
      DEVELOPER_EMAILS: 'dev@example.com',
      ENABLE_DEMO_LOGIN: 'false',
      EVENT_CROSSCHECK: 'off',
      GOOGLE_CLIENT_ID,
      GOOGLE_IOS_CLIENT_ID: '',
      // Set (even empty) so the server's dotenv never fills them from the real
      // .env: tests must never send real email or depend on local settings.
      // Email goes to the development outbox in the throwaway data folder;
      // tests about missing email delivery pass EMAIL_TRANSPORT: ''.
      EMAIL_TRANSPORT: 'outbox',
      RESEND_API_KEY: '',
      RESEND_API_URL: '',
      EMAIL_FROM: '',
      PUBLIC_APP_URL: '',
      ACCESS_TOKEN_TTL_MINUTES: '',
      SSE_MAX_CONNECTIONS: '',
      SSE_MAX_PER_IP: '',
      TRUST_PROXY: '',
      CORS_ALLOWED_ORIGINS: '',
      GEMINI_API_KEY: '',
      GOOGLE_VISION_API_KEY: '',
      // Institution signing keys: a test-only keyring key; the keyring itself
      // is created inside the throwaway data folder. Never a real key.
      KEYRING_ENCRYPTION_KEY: TEST_KEYRING_KEY,
      KEYRING_ENCRYPTION_KEY_FILE: '',
      KEYRING_PATH: '',
      KEYRING_PREVIOUS_KEYS: '',
      REGISTRAR_PRIVATE_SEED: '',
      ISSUING_DISABLED: '',
      // IPFS (Stage 6): off unless a test turns on the mock provider; never real Pinata.
      IPFS_PROVIDER: '',
      IPFS_ALLOW_PUBLIC_UPLOADS: '',
      IPFS_MOCK_DIR: '',
      IPFS_TIMEOUT_MS: '',
      PINATA_JWT: '',
      PINATA_GATEWAY_URL: '',
      PINATA_GATEWAY_TOKEN: '',
      PINATA_API_URL: '',
      // Blockchain (Stage 7): off unless a test points at the local network.
      BLOCKCHAIN_PROVIDER: '',
      BESU_RPC_URL: '',
      BESU_CHAIN_ID: '',
      BESU_REGISTRY_ADDRESS: '',
      BESU_DEV_ACCOUNTS_FILE: '',
      BESU_RPC_TIMEOUT_MS: '',
      BESU_CONFIRM_TIMEOUT_MS: '',
      ...extraEnv
  };
}

export const OPERATOR = { email: 'operator@trusttrace.test', password: 'operator-password-123' };

// Creates a Platform Operator with the real script before the server starts.
export function createOperator(dataDir, { email = OPERATOR.email, password = OPERATOR.password, env = {} } = {}) {
  const r = spawnSync(process.execPath, ['scripts/create-operator.mjs', '--email', email, '--name', 'Test Operator'], {
    cwd: ROOT,
    env: { ...testEnv(dataDir, env), OPERATOR_PASSWORD: password },
    encoding: 'utf8'
  });
  return { status: r.status, output: `${r.stdout}${r.stderr}` };
}

// Sets up institution signing keys with the real CLI (an explicit operator
// action — signing never creates keys since Stage 9B), before the server starts.
// `institutions` is 'all' (every active institution) or a list of codes/ids.
export function initSigningKeys(dataDir, env = {}, institutions = 'all') {
  const args = ['scripts/keyring.mjs', 'init-institution', '--reason', 'Test set-up', '--yes'];
  if (institutions === 'all') args.push('--all-active');
  else args.push('--institution', institutions.join(','));
  const r = spawnSync(process.execPath, args, { cwd: ROOT, env: { ...testEnv(dataDir, env), ISSUING_DISABLED: '' }, encoding: 'utf8' });
  return { status: r.status, output: `${r.stdout}${r.stderr}` };
}

// Starts the server expecting it to refuse (production safety checks).
export function startServerExpectingExit(extraEnv = {}, timeoutMs = 20000) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trusttrace-test-'));
  const port = 20000 + Math.floor(Math.random() * 20000);
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['server/index.js'], {
      cwd: ROOT,
      // No email transport unless the test sets one (production refuses the outbox).
      env: { ...testEnv(dataDir, {}), EMAIL_TRANSPORT: '', PORT: String(port), ...extraEnv, TRUSTTRACE_DATA_DIR: dataDir },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let log = '';
    child.stdout.on('data', (d) => (log += d));
    child.stderr.on('data', (d) => (log += d));
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on('exit', (code) => {
      clearTimeout(timer);
      const files = fs.existsSync(dataDir) ? fs.readdirSync(dataDir) : [];
      fs.rmSync(dataDir, { recursive: true, force: true });
      resolve({ code, log, files });
    });
  });
}

// prepare(dataDir) can write a data file first (e.g. a store from an older version).
// Sign-up confirmation links sent to `to`, newest last, from the outbox.
export function outboxTexts(dataDir, to) {
  const dir = path.join(dataDir, 'outbox');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .sort()
    .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))
    .filter((m) => m.to === to)
    .map((m) => m.text);
}

const signupLinkToken = (text) => {
  const m = String(text || '').match(/#verifySignup=([A-Za-z0-9_%-]+)/);
  return m ? decodeURIComponent(m[1]) : null;
};

// `call('/auth/register', …)` behaves like a person who signs up and then
// opens the emailed confirmation link (entering the same password): when the
// server answers 202 and a *new* sign-up link was sent, the link is confirmed
// and the confirmation's answer (signed in) is returned. Pass { raw: true } to
// get the sign-up answer itself. `mailbox(to)` returns the texts sent to an
// address (default: the development outbox).
//
// signingKeys: 'all' (default) sets up every active institution's signing key
// before start (skipped when the test runs without a keyring key); false
// starts with none (key set-up tests); or a list of institution codes/ids.
export async function startServer(extraEnv = {}, { operator = false, prepare, mailbox, signingKeys = 'all' } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trusttrace-test-'));
  const port = 20000 + Math.floor(Math.random() * 20000);
  if (operator) {
    const made = createOperator(dataDir, { env: extraEnv });
    if (made.status !== 0) throw new Error(`Could not create the test operator:\n${made.output}`);
  }
  if (prepare) await prepare(dataDir);
  const env = testEnv(dataDir, extraEnv);
  if (signingKeys && (String(env.KEYRING_ENCRYPTION_KEY || '').trim() || String(env.KEYRING_ENCRYPTION_KEY_FILE || '').trim())) {
    const made = initSigningKeys(dataDir, extraEnv, signingKeys);
    if (made.status !== 0) throw new Error(`Could not set up the test signing keys:\n${made.output}`);
  }
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: { ...testEnv(dataDir, extraEnv), PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const base = `http://127.0.0.1:${port}/api`;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${base}/status`)).ok) break;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 150));
    if (i === 99) throw new Error(`Server did not start:\n${log}`);
  }

  const inbox = mailbox || ((to) => outboxTexts(dataDir, to));

  async function call(p, options = {}) {
    const { raw = false, ...rest } = options;
    const signupLinks = () => inbox(rest.body?.email).map(signupLinkToken).filter(Boolean);
    const before = p === '/auth/register' && !raw && rest.body?.email ? (await signupLinks()).length : 0;
    const res = await rawCall(p, rest);
    if (p === '/auth/register' && !raw && res.status === 202 && rest.body?.password) {
      const links = await signupLinks();
      if (links.length > before) {
        return rawCall('/auth/register/confirm', { method: 'POST', body: { token: links.at(-1), password: rest.body.password }, headers: rest.headers });
      }
    }
    return res;
  }

  async function rawCall(p, { method = 'GET', body, token, dev, headers = {} } = {}) {
    const res = await fetch(base + p, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(dev ? { 'x-developer-token': dev } : {}),
        ...headers
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  }

  return {
    base,
    call,
    dataDir,
    log: () => log,
    stop: () => {
      child.kill();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  };
}
