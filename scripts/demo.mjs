#!/usr/bin/env node
// Isolated local demo (Stage 9C). Runs TrustTrace against a SEPARATE demo
// data folder with synthetic data only — never the project's server/data,
// never MongoDB, never the project's .env, never paid or external services.
//
//   node scripts/demo.mjs booth                 EXHIBITION: build if needed, start the chain, start the server for
//                                               this Mac + devices on the same Wi-Fi, open the browser, watch the network
//                                               (--public: also a temporary public https link for ANY internet, via a free
//                                               Cloudflare Quick Tunnel; --no-chain --no-open --no-watch --no-build --email offline|gmail)
//   node scripts/demo.mjs qr                    open the full-screen QR page for guests (booth mode)
//   node scripts/demo.mjs google-setup          OPTIONAL Google sign-in: copies the two PUBLIC client IDs from .env (read only) or asks
//   node scripts/demo.mjs booth-stop            stop the server and the local blockchain (--keep-chain)
//   node scripts/demo.mjs app [--device <name|id>]  build the iPhone/iPad app for this Mac's network name and install it
//   node scripts/demo.mjs check                 isolation gate (safe facts only; exit 0 = isolated)
//   node scripts/demo.mjs init-kek              development KEK file outside the project (not printed)
//   node scripts/demo.mjs seed                  synthetic institutions + accounts (passwords → a mode-600 file)
//   node scripts/demo.mjs init-keys [--institution <code>[,<code>]]
//                                               explicit first signing key for the synthetic institutions
//   node scripts/demo.mjs gmail-setup          OPTIONAL real email: your Gmail address + Google App Password (hidden input, saved outside the project)
//   node scripts/demo.mjs gmail-test --to <address>   send one test email with those settings
//   node scripts/demo.mjs start --email gmail  send sign-up emails to real inboxes (default: offline, nothing is sent)
//   node scripts/demo.mjs emails               OFFLINE mode: show the latest sign-up links saved on this computer
//   node scripts/demo.mjs dev-key              Developer Mode key file for the demo (~/.trusttrace/demo-developer.key; never printed)
//   node scripts/demo.mjs accounts-trim --yes  keep only the three hidden demo accounts (backs up the demo database first)
//   node scripts/demo.mjs samples              synthetic example certificates for the demo (PNG/JPEG/PDF)
//   node scripts/demo.mjs chain-setup            (Stage 10, optional) deploys a DEMO-ONLY registry on the
//                                               running local Besu network, registers the synthetic
//                                               institutions as issuers and anchors issued credentials
//   node scripts/demo.mjs start [--port 3101] [--verification-only] [--background] [--no-chain] [--no-ipfs] [--lan]
//   node scripts/demo.mjs stop                  stops a --background demo server
//   node scripts/demo.mjs status                demo server, keyring and binding status
//   node scripts/demo.mjs keyring <args…>       the keyring CLI (status, backup, restore, binding…) on the demo
//
// Options for every command: --root <folder> (default ~/TrustTrace_Demo_Data/Stage9C,
// or TRUSTTRACE_DEMO_ROOT) and --kek-file <file> (default ~/.trusttrace/dev-keyring.key,
// or TRUSTTRACE_DEMO_KEK_FILE). See docs/STAGE9C.md.
//
// How isolation works: every child process gets a minimal environment built
// here (only PATH/HOME/locale are inherited from your shell), with
// TRUSTTRACE_LOCAL_ONLY=true (the database adapter then refuses MongoDB and
// refuses to start if any MONGODB_URI reaches it), MONGODB_URI blank, every
// external service blank or off, and DOTENV_CONFIG_PATH pointing to the demo's
// own demo.env — so the project's .env is never read.
import { spawn, spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME = os.homedir();
const DEFAULT_ROOT = path.join(HOME, 'TrustTrace_Demo_Data', 'Stage9C');
const DEFAULT_KEK = path.join(HOME, '.trusttrace', 'dev-keyring.key');
// Stage 18: the Developer Mode key for the demo — a separate file from the KEK.
const DEFAULT_DEV_KEY = path.join(HOME, '.trusttrace', 'demo-developer.key');
// Optional real email (Gmail SMTP + Google App Password), kept outside the project.
const DEFAULT_GMAIL_DIR = process.env.TRUSTTRACE_DEMO_GMAIL_DIR || path.join(HOME, '.trusttrace');
const gmailFiles = (dir = DEFAULT_GMAIL_DIR) => ({ config: path.join(dir, 'gmail.json'), password: path.join(dir, 'gmail-app-password') });
/** The saved Gmail settings ({ user }) or null — never the password. */
// Google sign-in for the demo: the two PUBLIC client IDs (not secrets; they
// are sent to every browser), kept in ~/.trusttrace/google.json.
const googleFile = (dir = DEFAULT_GMAIL_DIR) => path.join(dir, 'google.json');
const GOOGLE_ID_RE = /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/;
export function demoGoogleConfig(dir = DEFAULT_GMAIL_DIR) {
  try {
    const c = JSON.parse(fs.readFileSync(googleFile(dir), 'utf8'));
    return GOOGLE_ID_RE.test(c.webClientId || '') ? { webClientId: c.webClientId, iosClientId: GOOGLE_ID_RE.test(c.iosClientId || '') ? c.iosClientId : '' } : null;
  } catch {
    return null;
  }
}

export function demoGmailConfig(dir = DEFAULT_GMAIL_DIR) {
  const f = gmailFiles(dir);
  try {
    const c = JSON.parse(fs.readFileSync(f.config, 'utf8'));
    // TRUSTTRACE_DEMO_SMTP_HOST/PORT: automated tests only (a local fake SMTP server).
    const testHost = process.env.TRUSTTRACE_DEMO_SMTP_HOST || null;
    return c.user && fs.existsSync(f.password) ? { user: c.user, passwordFile: f.password, ...(testHost ? { testHost, testPort: Number(process.env.TRUSTTRACE_DEMO_SMTP_PORT) || 25 } : {}) } : null;
  } catch {
    return null;
  }
}
const DEFAULT_PORT = 3101;
const SETUP_REASON = 'Stage 9C synthetic demo setup';

// Synthetic, clearly fictional data. No real people, students or institutions.
export const DEMO_INSTITUTIONS = [
  { key: 'alpha', name: 'Synthetic Demo University Alpha', acronym: 'SDU-ALPHA', category: 'IPTA' },
  { key: 'beta', name: 'Synthetic Demo College Beta', acronym: 'SDC-BETA', category: 'IPTS' }
];
const DEMO_ACCOUNTS = [
  { key: 'operator', role: 'operator', name: 'Demo Platform Operator', email: 'operator@stage9c-demo.test' },
  { key: 'registrarAlpha', role: 'admin', institution: 'alpha', name: 'Demo Registrar Alpha', email: 'registrar@alpha.stage9c-demo.test' },
  { key: 'registrarBeta', role: 'admin', institution: 'beta', name: 'Demo Registrar Beta', email: 'registrar@beta.stage9c-demo.test' },
  { key: 'studentAlpha', role: 'student', institution: 'alpha', name: 'Demo Student Alpha', email: 'student@alpha.stage9c-demo.test', studentId: 'DEMO-A-0001' },
  { key: 'studentBeta', role: 'student', institution: 'beta', name: 'Demo Student Beta', email: 'student@beta.stage9c-demo.test', studentId: 'DEMO-B-0001' },
  { key: 'recruiter', role: 'recruiter', name: 'Demo Recruiter', email: 'recruiter@hiring.stage9c-demo.test', companyName: 'Synthetic Hiring Demo Ltd' }
];
// A placeholder "staff ID" image for registrar sign-up (not a real document).
const SYNTHETIC_STAFF_ID = { dataUrl: `data:image/png;base64,${Buffer.from('stage9c-synthetic-staff-id').toString('base64')}`, fileName: 'synthetic-staff-id.png', mimeType: 'image/png' };

// ---------------------------------------------------------------------------
// Options and paths
// ---------------------------------------------------------------------------
const argv = process.argv.slice(2);
const takeOption = (name) => {
  const i = argv.indexOf(name);
  if (i < 0) return null;
  const v = argv[i + 1];
  argv.splice(i, 2);
  return v;
};
const takeFlag = (name) => {
  const i = argv.indexOf(name);
  if (i < 0) return false;
  argv.splice(i, 1);
  return true;
};
const expandHome = (p) => (p && p.startsWith('~/') ? path.join(HOME, p.slice(2)) : p);

export function demoPaths(root) {
  return {
    root,
    chainDir: path.join(root, 'chain'),
    chainConfig: path.join(root, 'chain', 'demo-chain.json'),
    chainAccounts: path.join(root, 'chain', 'accounts.json'),
    envFile: path.join(root, 'demo.env'),
    dataDir: path.join(root, 'data'),
    keyringFile: path.join(root, 'data', 'keyring', 'institution-keys.json'),
    dbFile: path.join(root, 'data', 'trusttrace_db.json'),
    accountsFile: path.join(root, 'demo-accounts.json'),
    institutionsFile: path.join(root, 'demo-institutions.json'),
    pidFile: path.join(root, 'run', 'server.pid'),
    logFile: path.join(root, 'logs', 'server.log'),
    tunnelPidFile: path.join(root, 'run', 'tunnel.pid'),
    publicUrlFile: path.join(root, 'run', 'public-url'),
    tunnelLog: path.join(root, 'logs', 'tunnel.log')
  };
}

function realish(p) {
  let current = path.resolve(p);
  const rest = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...rest);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(p);
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
}
const inside = (child, parent) => {
  const rel = path.relative(realish(parent), realish(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

// Locations the demo must never write to (or keep the KEK in).
const PROTECTED = [
  { dir: ROOT, label: 'the TrustTrace project folder (and its server/data database)' },
  { dir: path.join(HOME, 'TrustTrace_Backups'), label: 'the historical project backups' },
  { dir: path.join(HOME, 'Downloads', 'TrustTrace Latest BackUp'), label: 'the "TrustTrace Latest BackUp" folder' }
];

/** Why this root / KEK location is not isolated (empty = fine). */
export function locationProblems(root, kekFile) {
  const problems = [];
  if (!path.isAbsolute(root)) problems.push('The demo root must be an absolute path.');
  for (const { dir, label } of PROTECTED) {
    if (inside(root, dir) || inside(dir, root)) problems.push(`The demo root must not be inside (or contain) ${label}.`);
    if (inside(kekFile, dir)) problems.push(`The KEK file must not be inside ${label}.`);
  }
  if (inside(kekFile, root)) problems.push('The KEK file must not be inside the demo folder (keep it apart from the keyring and its backups).');
  return problems;
}

// Only these are inherited from your shell; everything else is set here.
const INHERITED = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TZ'];

/** The complete environment for every demo process. No secrets are set here. */
/** The demo's chain settings (demo-chain.json, not secret), or null when chain-setup was not run. */
export function demoChainConfig(root) {
  try {
    return JSON.parse(fs.readFileSync(demoPaths(root).chainConfig, 'utf8'));
  } catch {
    return null;
  }
}

// The Bonjour name other Apple devices use for this Mac (e.g. "my-mac" → my-mac.local).
let cachedHostName;
export function localHostName() {
  if (cachedHostName !== undefined) return cachedHostName;
  const r = process.platform === 'darwin' ? spawnSync('scutil', ['--get', 'LocalHostName'], { encoding: 'utf8' }) : null;
  const name = String(r?.status === 0 ? r.stdout : os.hostname()).trim().replace(/\.local$/i, '');
  cachedHostName = /^[A-Za-z0-9-]{1,63}$/.test(name) ? name : '';
  return cachedHostName;
}

export function demoEnv({ root, kekFile, port = DEFAULT_PORT, verificationOnly = false, lan = false, chain = null, ipfs = true, devKeyFile = process.env.TRUSTTRACE_DEMO_DEV_KEY_FILE || DEFAULT_DEV_KEY, gmail = null, google = null }) {
  const p = demoPaths(root);
  const base = {};
  for (const k of INHERITED) if (process.env[k] !== undefined) base[k] = process.env[k];
  return {
    ...base,
    NODE_ENV: 'development',
    PORT: String(port),
    // Only this computer can connect, unless --lan is given on purpose (device tests).
    HOST: lan ? '0.0.0.0' : '127.0.0.1',
    // Booth mode: QR codes and emailed links use the Mac's CURRENT Wi-Fi
    // address (read live, so switching networks needs no restart).
    TRUSTTRACE_DEMO_LAN: lan ? 'true' : '',
    TRUSTTRACE_DEMO_LAN_NAME: lan ? localHostName() : '',
    // booth --public: the server reads the tunnel's address from this file (live).
    TRUSTTRACE_DEMO_PUBLIC_URL_FILE: lan ? p.publicUrlFile : '',
    // Database: local JSON store in the demo folder only.
    TRUSTTRACE_LOCAL_ONLY: 'true',
    TRUSTTRACE_DATA_DIR: p.dataDir,
    MONGODB_URI: '',
    // dotenv reads the demo's own (non-secret) file, never the project .env.
    // DOTENV_CONFIG_OVERRIDE is deliberately NOT set: dotenv treats any
    // non-empty value (even "false") as "override", which would let a file
    // replace the blank values set here.
    DOTENV_CONFIG_PATH: p.envFile,
    DOTENV_CONFIG_QUIET: 'true',
    DOTENV_KEY: '',
    // Keyring: encrypted file in the demo folder; the KEK file kept elsewhere.
    KEYRING_PATH: p.keyringFile,
    KEYRING_ENCRYPTION_KEY: '',
    KEYRING_ENCRYPTION_KEY_FILE: kekFile,
    KEYRING_PREVIOUS_KEYS: '',
    KEYRING_KEY_FILE_ALLOW_GROUP_READ: '',
    ISSUING_DISABLED: verificationOnly ? 'true' : '',
    REGISTRAR_PRIVATE_SEED: '',
    // Sign-in: a random per-process session secret (sign-ins end on restart);
    // no one-click demo accounts; no developer bypass; Google sign-in only after google-setup.
    JWT_SECRET: '',
    ENABLE_DEMO_LOGIN: 'false',
    // Developer Mode (seven taps on the version label + this key): the key is
    // read by the server from its own mode-600 file; it is never in the env.
    DEVELOPER_ACCESS_KEY: '',
    DEVELOPER_ACCESS_KEY_FILE: devKeyFile && fs.existsSync(devKeyFile) ? devKeyFile : '',
    DEVELOPER_EMAILS: '',
    // Google sign-in: off unless google-setup saved the public client IDs.
    GOOGLE_CLIENT_ID: google ? google.webClientId : '',
    GOOGLE_IOS_CLIENT_ID: google ? google.iosClientId : '',
    GOOGLE_ANDROID_CLIENT_ID: '',
    APPLE_SERVICE_ID: '',
    APPLE_BUNDLE_ID: '',
    APPLE_REDIRECT_URI: '',
    INSTITUTION_EMAIL_DOMAINS: '',
    // Email: OFFLINE by default (written to the demo folder's outbox, never
    // sent). With --email gmail: real delivery from your Gmail account; the App
    // Password stays in its own mode-600 file and is read by the server only.
    EMAIL_TRANSPORT: gmail ? 'gmail' : 'outbox',
    GMAIL_USER: gmail ? gmail.user : '',
    GMAIL_APP_PASSWORD: '',
    GMAIL_APP_PASSWORD_FILE: gmail ? gmail.passwordFile : '',
    GMAIL_SMTP_HOST: gmail?.testHost || '',
    GMAIL_SMTP_PORT: gmail?.testPort ? String(gmail.testPort) : '',
    GMAIL_SMTP_SECURE: gmail?.testHost ? 'false' : '',
    RESEND_API_KEY: '',
    RESEND_API_URL: '',
    EMAIL_FROM: '',
    // Links in the demo's (local, never sent) emails point back at the demo itself.
    PUBLIC_APP_URL: `http://localhost:${port}`,
    // No paid/external services: AI vision, web search, IPFS/Pinata, Besu.
    GEMINI_API_KEY: '',
    GEMINI_ENABLED: 'false',
    GOOGLE_VISION_API_KEY: '',
    BRAVE_SEARCH_API_KEY: '',
    GOOGLE_SEARCH_API_KEY: '',
    GOOGLE_SEARCH_CX: '',
    EVENT_CROSSCHECK: 'off',
    // IPFS: the local MOCK store inside the demo folder (never Pinata); --no-ipfs turns it off.
    IPFS_PROVIDER: ipfs ? 'mock' : '',
    IPFS_ALLOW_PUBLIC_UPLOADS: '',
    IPFS_MOCK_DIR: ipfs ? path.join(p.dataDir, 'ipfs-mock') : '',
    PINATA_JWT: '',
    PINATA_GATEWAY_URL: '',
    PINATA_GATEWAY_TOKEN: '',
    PINATA_API_URL: '',
    // Blockchain: the LOCAL Besu network with the demo's own registry contract
    // (after chain-setup); otherwise off. --no-chain turns it off.
    BLOCKCHAIN_PROVIDER: chain ? 'besu' : '',
    BESU_RPC_URL: chain ? chain.rpcUrl : '',
    BESU_CHAIN_ID: chain ? String(chain.chainId) : '',
    BESU_REGISTRY_ADDRESS: chain ? chain.registry : '',
    BESU_DEV_ACCOUNTS_FILE: chain ? p.chainAccounts : '',
    BESU_RPC_TIMEOUT_MS: '',
    BESU_CONFIRM_TIMEOUT_MS: '',
    // Original certificate files: local, inside the demo data folder.
    ORIGINALS_STORAGE: 'local',
    ORIGINALS_DIR: path.join(p.dataDir, 'originals'),
    ORIGINALS_ENCRYPTION_KEY: '',
    ORIGINALS_PREVIOUS_KEYS: '',
    ORIGINALS_S3_ENDPOINT: '',
    ORIGINALS_S3_BUCKET: '',
    ORIGINALS_S3_ACCESS_KEY_ID: '',
    ORIGINALS_S3_SECRET_ACCESS_KEY: '',
    CORS_ALLOWED_ORIGINS: '',
    TRUST_PROXY: '',
    VERCEL: ''
  };
}

const DEMO_ENV_FILE = `# TrustTrace isolated demo (Stage 9C). NON-SECRET settings only.
# scripts/demo.mjs sets every variable explicitly; this file exists so the
# server's dotenv reads THIS file instead of the project's .env.
# Never put keys, passwords or connection strings here.
TRUSTTRACE_LOCAL_ONLY=true
MONGODB_URI=
`;

// ---------------------------------------------------------------------------
// Isolation gate: what a real server process would resolve, proven by a
// child process started exactly like the server (same environment, same
// working directory — the project folder, where the real .env lives).
// ---------------------------------------------------------------------------
const PROBE = `
const before = { ...process.env };
await import('dotenv/config');
const loaded = Object.keys(process.env).filter((k) => process.env[k] !== before[k]);
const root = process.env.PROBE_PROJECT_ROOT;
const { databaseConfig } = await import(root + '/server/db/adapter.js');
const keys = await import(root + '/server/crypto/institutionKeys.js');
const d = databaseConfig();
const kekFile = (process.env.KEYRING_ENCRYPTION_KEY_FILE || '').trim();
console.log(JSON.stringify({
  variablesLoadedFromDotenvFiles: loaded,
  dotenvOverride: process.env.DOTENV_CONFIG_OVERRIDE !== undefined,
  dotenvFile: process.env.DOTENV_CONFIG_PATH || null,
  dataDir: d.dataDir,
  adapter: d.adapter,
  localOnly: d.localOnly,
  mongoUriPresent: d.mongoConfigured,
  databaseProblems: d.problems,
  keyringPath: keys.keyringPath(),
  kekFile,
  kekSetDirectly: Boolean((process.env.KEYRING_ENCRYPTION_KEY || '').trim()),
  kekFileExists: Boolean(kekFile) && (await import('fs')).existsSync(kekFile),
  keyringProblems: keys.keyringConfigProblems(),
  issuingDisabled: keys.issuingDisabledIn(),
  host: process.env.HOST || '0.0.0.0',
  blockchain: (process.env.BLOCKCHAIN_PROVIDER || 'off') + (process.env.BESU_RPC_URL ? ' ' + process.env.BESU_RPC_URL : ''),
  ipfs: process.env.IPFS_PROVIDER || 'off',
  email: process.env.EMAIL_TRANSPORT || 'none'
}));
`;

export function isolationReport(opts) {
  const { root, kekFile } = opts;
  const p = demoPaths(root);
  const env = { ...demoEnv(opts), PROBE_PROJECT_ROOT: ROOT };
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', PROBE], { cwd: ROOT, env, encoding: 'utf8' });
  let probe = null;
  try {
    probe = JSON.parse(String(r.stdout).trim().split('\n').at(-1));
  } catch {
    // reported below
  }
  const problems = [...locationProblems(root, kekFile)];
  if (!probe) problems.push(`The isolation probe failed to run (exit ${r.status}).`);
  else {
    if (path.resolve(probe.dotenvFile || path.join(ROOT, '.env')) === path.join(ROOT, '.env')) problems.push('dotenv would read the project .env.');
    if (probe.dotenvOverride) problems.push('DOTENV_CONFIG_OVERRIDE is set: a .env file could replace the isolated settings.');
    if (probe.variablesLoadedFromDotenvFiles.length) problems.push(`dotenv loaded variables from a file: ${probe.variablesLoadedFromDotenvFiles.join(', ')}.`);
    if (probe.mongoUriPresent) problems.push('A MONGODB_URI reached the demo process.');
    if (probe.adapter !== 'json-local' || !probe.localOnly) problems.push('The database adapter is not local-only JSON.');
    if (probe.databaseProblems.length) problems.push(...probe.databaseProblems);
    if (path.resolve(probe.dataDir) !== path.resolve(p.dataDir)) problems.push('The resolved data folder is not the demo data folder.');
    if (path.resolve(probe.keyringPath) !== path.resolve(p.keyringFile)) problems.push('The resolved keyring path is not inside the demo data folder.');
    if (probe.kekSetDirectly) problems.push('A KEK is set directly in the environment.');
    if (!opts.lan && probe.host !== '127.0.0.1') problems.push('The demo server would listen beyond this computer.');
    if (!['off', 'mock'].includes(probe.ipfs)) problems.push('The demo may only use the local IPFS mock.');
    if (probe.blockchain !== 'off' && !/^besu http:\/\/127\.0\.0\.1:\d+$/.test(probe.blockchain)) problems.push('The demo may only use a local Besu node.');
    if (inside(probe.dataDir, path.join(ROOT, 'server', 'data')) || inside(probe.dataDir, ROOT)) problems.push('The data folder is inside the project.');
  }
  const kekProblems = (probe?.keyringProblems || []).filter((m) => !(probe && !probe.kekFileExists && /cannot be read/.test(m)));
  return {
    isolated: problems.length === 0,
    facts: probe && {
      dataDirectory: probe.dataDir,
      databaseAdapter: probe.adapter,
      mongoDbDisabled: probe.localOnly && !probe.mongoUriPresent,
      mongoUriPresentInProcess: probe.mongoUriPresent,
      variablesLoadedFromDotenvFiles: probe.variablesLoadedFromDotenvFiles.length,
      dotenvFile: probe.dotenvFile,
      projectEnvFileRead: path.resolve(probe.dotenvFile || path.join(ROOT, '.env')) === path.join(ROOT, '.env'),
      keyringPath: probe.keyringPath,
      kekFile: probe.kekFile,
      kekFileExists: probe.kekFileExists,
      kekFileProblems: kekProblems,
      issuingDisabled: probe.issuingDisabled,
      listensOn: probe.host,
      blockchain: probe.blockchain,
      ipfs: probe.ipfs,
      email: probe.email === 'gmail' ? 'REAL delivery through Gmail' : probe.email === 'outbox' ? 'offline (saved locally, not sent)' : probe.email,
      demoRootOutsideProtectedLocations: locationProblems(root, kekFile).length === 0,
      dataDirectoryOutsideProject: !inside(probe.dataDir, ROOT),
      keyringOutsideProject: !inside(probe.keyringPath, ROOT),
      kekOutsideProjectAndDemoFolder: !inside(probe.kekFile, ROOT) && !inside(probe.kekFile, root),
      kekAndKeyringSeparate: path.dirname(probe.kekFile) !== path.dirname(probe.keyringPath)
    },
    problems
  };
}

function requireIsolation(opts, { needKek = false } = {}) {
  const report = isolationReport(opts);
  if (!report.isolated) fail(`Isolation check failed — nothing was started or changed:\n  - ${report.problems.join('\n  - ')}`, 2);
  if (needKek && (!report.facts.kekFileExists || report.facts.kekFileProblems.length)) {
    fail(`The demo KEK file is missing or unsafe (${report.facts.kekFileProblems.join(' ') || 'not created yet'}). Run: node scripts/demo.mjs init-kek`, 2);
  }
  return report;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function fail(message, code = 1) {
  console.error(message);
  process.exit(code);
}
const ensureDir = (dir) => fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
async function askLine(question) {
  const { createInterface } = await import('readline');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => rl.question(question, (a) => (rl.close(), resolve(a))));
}
// Prompt without echoing what is typed.
async function askHidden(question) {
  if (!process.stdin.isTTY) fail('Run this in a terminal (the password is typed, not passed as an argument).', 2);
  const { createInterface } = await import('readline');
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  rl._writeToOutput = (str) => {
    if (str.includes(question)) rl.output.write(str);
  };
  return new Promise((resolve) => rl.question(question, (a) => (rl.close(), process.stdout.write('\n'), resolve(a))));
}
function writeNewPrivateFile(file, text) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    fs.writeSync(fd, text);
  } finally {
    fs.closeSync(fd);
  }
}
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const newPassword = () => `Demo-${crypto.randomBytes(12).toString('base64url')}`;
const runNode = (args, env, { inherit = false } = {}) =>
  spawnSync(process.execPath, args, { cwd: ROOT, env, encoding: 'utf8', stdio: inherit ? 'inherit' : 'pipe' });

function serverPid(p) {
  try {
    const pid = Number(fs.readFileSync(p.pidFile, 'utf8').trim());
    if (!Number.isInteger(pid) || pid <= 0) return null;
    process.kill(pid, 0);
    const cmd = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).stdout || '';
    return cmd.includes('server/index.js') ? pid : null;
  } catch {
    return null;
  }
}

/** Starts the demo server detached (keeps running after this script exits). Returns its pid. */
async function startInBackground(opts, p) {
  ensureDir(path.dirname(p.pidFile));
  ensureDir(path.dirname(p.logFile));
  const out = fs.openSync(p.logFile, 'a', 0o600);
  const child = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env: demoEnv(opts), detached: true, stdio: ['ignore', out, out] });
  child.unref();
  fs.writeFileSync(p.pidFile, String(child.pid), { mode: 0o600 });
  for (let i = 0; i < 200; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${opts.port}/api/status`)).ok) return child.pid;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  fail(`The demo server did not start; see ${p.logFile}.`);
}

async function stopServer(p) {
  const pid = serverPid(p);
  if (!pid) {
    console.log('No background demo server is running.');
    try {
      fs.unlinkSync(p.pidFile);
    } catch {
      // none
    }
    return;
  }
  process.kill(pid, 'SIGTERM');
  for (let i = 0; i < 50 && serverPid(p); i++) await new Promise((r) => setTimeout(r, 100));
  try {
    fs.unlinkSync(p.pidFile);
  } catch {
    // already gone
  }
  console.log(`Stopped the demo server (pid ${pid}).`);
}

// --- Public mode: a free Cloudflare Quick Tunnel (no account, no domain) ----
// Gives the demo a temporary https://….trycloudflare.com address that opens on
// any phone, on any internet, for as long as the tunnel runs. Anyone with the
// link can open it (synthetic data; accounts and Developer Mode still apply).
function cloudflaredBin() {
  for (const c of ['/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared']) if (fs.existsSync(c)) return c;
  const r = spawnSync('which', ['cloudflared'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}
function tunnelPid(p) {
  try {
    const pid = Number(fs.readFileSync(p.tunnelPidFile, 'utf8').trim());
    process.kill(pid, 0);
    const cmd = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).stdout || '';
    return cmd.includes('cloudflared') ? pid : null;
  } catch {
    return null;
  }
}
export function stopTunnel(p, { quiet = false } = {}) {
  const pid = tunnelPid(p);
  if (pid) process.kill(pid, 'SIGTERM');
  for (const f of [p.tunnelPidFile, p.publicUrlFile]) fs.rmSync(f, { force: true });
  if (pid && !quiet) console.log('Stopped the public link (Cloudflare tunnel). The demo is no longer reachable from the internet.');
}
async function startTunnel(p, port) {
  const bin = cloudflaredBin();
  if (!bin) {
    console.log('⚠ Public link: cloudflared is not installed (brew install cloudflared). Same-Wi-Fi access still works.');
    return null;
  }
  stopTunnel(p, { quiet: true });
  ensureDir(path.dirname(p.tunnelPidFile));
  ensureDir(path.dirname(p.tunnelLog));
  fs.writeFileSync(p.tunnelLog, '', { mode: 0o600 });
  const out = fs.openSync(p.tunnelLog, 'a');
  const child = spawn(bin, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], { detached: true, stdio: ['ignore', out, out] });
  child.unref();
  fs.writeFileSync(p.tunnelPidFile, String(child.pid), { mode: 0o600 });
  let url = null;
  for (let i = 0; i < 60 && !url; i++) {
    await new Promise((r) => setTimeout(r, 500));
    url = (fs.readFileSync(p.tunnelLog, 'utf8').match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/) || [])[0] || null;
    if (!tunnelPid(p)) break;
  }
  if (!url) {
    stopTunnel(p, { quiet: true });
    console.log(`⚠ Public link: Cloudflare did not give an address (no internet, or the network blocks it). See ${p.tunnelLog}. Same-Wi-Fi access still works.`);
    return null;
  }
  // Wait until the new address answers. Asking too early makes macOS cache
  // "no such address" for a while, so give Cloudflare a head start.
  await new Promise((r) => setTimeout(r, 8000));
  let ok = false;
  for (let i = 0; i < 45 && !ok; i++) {
    try {
      ok = (await fetch(`${url}/api/network`, { signal: AbortSignal.timeout(4000) })).ok;
    } catch {
      // not yet
    }
    if (!ok) await new Promise((r) => setTimeout(r, 1000));
  }
  fs.writeFileSync(p.publicUrlFile, `${url}\n`, { mode: 0o600 });
  console.log(ok ? `✓ Public link: ${url} (any phone, any internet)` : `⚠ Public link: ${url} — not answering yet; it usually starts working within a minute.`);
  return url;
}

// --- Booth mode (exhibition): one command starts everything ---------------
const BUILD_INPUTS = ['src', 'shared', 'public', 'index.html', 'vite.config.js', 'package.json'];
function newestMtime(target) {
  if (!fs.existsSync(target)) return 0;
  const st = fs.statSync(target);
  if (!st.isDirectory()) return st.mtimeMs;
  let newest = st.mtimeMs;
  for (const e of fs.readdirSync(target)) newest = Math.max(newest, newestMtime(path.join(target, e)));
  return newest;
}
export function websiteNeedsBuild(root = ROOT) {
  const built = path.join(root, 'dist', 'index.html');
  if (!fs.existsSync(built)) return true;
  const builtAt = fs.statSync(built).mtimeMs;
  return BUILD_INPUTS.some((f) => newestMtime(path.join(root, f)) > builtAt);
}

async function rpcAlive(url) {
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }), signal: AbortSignal.timeout(2500) });
    return res.ok && Boolean((await res.json()).result);
  } catch {
    return false;
  }
}

async function internetReachable() {
  const dns = await import('dns');
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), 3000);
    dns.promises.lookup('smtp.gmail.com').then(() => (clearTimeout(t), resolve(true)), () => (clearTimeout(t), resolve(false)));
  });
}

let boothPaths = null;
async function addressesNow(port) {
  const { lanInfo } = await import('../server/services/lanAddress.js');
  return lanInfo({ TRUSTTRACE_DEMO_LAN: 'true', NODE_ENV: 'development', PORT: String(port), TRUSTTRACE_DEMO_LAN_NAME: localHostName(), TRUSTTRACE_DEMO_PUBLIC_URL_FILE: boothPaths?.publicUrlFile || '' });
}

async function printAddresses(port, info, devKeyFile) {
  const line = '─'.repeat(66);
  console.log(`\n${line}\n  TrustTrace is running.\n${line}`);
  console.log(`  On this Mac (always works, even with no Wi-Fi):  http://localhost:${port}`);
  if (info.public) console.log(`  ANY phone, ANY internet (public link):           ${info.public}`);
  if (info.connected) {
    console.log(`  iPad / iPhone / guests' phones on the SAME Wi-Fi: ${info.urls[0]}`);
    if (info.name) console.log(`  Apple devices, any network (no retyping):        ${info.name}`);
  } else {
    console.log('  No Wi-Fi/hotspot right now: only this Mac can open TrustTrace. Join a network and the');
    console.log('  address appears here automatically (no restart needed).');
  }
  console.log(`  Developer Mode key: open ${devKeyFile} (never show it on screen).`);
  console.log(`${line}`);
  if (info.preferred) {
    try {
      const QR = (await import('qrcode')).default;
      console.log(`  Scan with a phone camera to open TrustTrace on that phone${info.public ? ' (any internet)' : ' (same Wi-Fi)'}:`);
      // Full-size modules (two characters wide) and low error correction: the
      // fewest, largest squares, which phone cameras pick up from the screen.
      console.log((await QR.toString(info.preferred, { type: 'terminal', small: false, errorCorrectionLevel: 'L' })).replace(/^/gm, '  '));
      console.log(`  Bigger QR for guests (full screen, follows Wi-Fi changes): http://localhost:${port}/booth  (or: npm run booth:qr)`);
    } catch {
      // QR is a convenience only
    }
  }
}

const devKeyPath = () => process.env.TRUSTTRACE_DEMO_DEV_KEY_FILE || DEFAULT_DEV_KEY;

async function booth(baseOpts, p, { emailMode, noChain, open, watch, build, publicLink }) {
  boothPaths = p;
  const opts = { ...baseOpts, lan: true };
  console.log('TrustTrace booth mode — starting everything. This takes about a minute the first time.\n');
  requireIsolation(opts);
  if (!fs.existsSync(p.dbFile)) fail('The demo has no data yet. Run: node scripts/demo.mjs seed', 3);

  // 1. Website
  if (build && websiteNeedsBuild()) {
    console.log('• Building the website (code changed since the last build)…');
    const r = spawnSync(process.execPath, [path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--logLevel', 'warn'], { cwd: ROOT, stdio: 'inherit' });
    if (r.status !== 0) fail('The website build failed (see above).');
  }
  console.log('✓ Website ready');

  // 2. Local blockchain (optional: the demo works without it)
  const chain = demoChainConfig(opts.root);
  if (noChain || !chain) {
    opts.chain = null;
    console.log(`• Blockchain: off${noChain ? ' (--no-chain)' : ' (chain-setup was never run)'}`);
  } else if (await rpcAlive(chain.rpcUrl)) {
    console.log('✓ Local blockchain already running');
  } else {
    console.log('• Starting the local blockchain (up to a minute)…');
    spawnSync(process.execPath, ['scripts/chain.mjs', 'start'], { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'] });
    if (await rpcAlive(chain.rpcUrl)) console.log('✓ Local blockchain running');
    else {
      opts.chain = null;
      console.log('⚠ The local blockchain did not start, so TrustTrace runs without it (credentials are still signed and verifiable).');
    }
  }

  // 3. Email: real Gmail when set up and online, otherwise offline
  const gmail = demoGmailConfig();
  let mode = emailMode || (gmail ? 'gmail' : 'offline');
  if (mode === 'gmail' && !gmail) fail('Gmail is not set up yet. Run: node scripts/demo.mjs gmail-setup  (see docs/EMAIL_SETUP.md)', 2);
  if (mode === 'gmail' && !(await internetReachable())) {
    mode = 'offline';
    console.log('⚠ No internet right now, so sign-up emails are OFFLINE (shown with: node scripts/demo.mjs emails). Run booth again once online for real Gmail.');
  }
  opts.gmail = mode === 'gmail' ? gmail : null;
  console.log(mode === 'gmail' ? '✓ Email: REAL (Gmail) — sign-up links go to real inboxes' : '✓ Email: offline — nothing is sent; see links with: node scripts/demo.mjs emails');

  // Google sign-in: needs internet (Google checks the sign-in), so off when offline.
  if (opts.google && mode === 'offline' && !(await internetReachable())) {
    opts.google = null;
    console.log('⚠ Google sign-in: off (no internet right now). Run booth again once online.');
  } else console.log(opts.google ? `✓ Google sign-in: on (website on this Mac at http://localhost:${opts.port}${opts.google.iosClientId ? ', and the iPhone/iPad app' : ''})` : '• Google sign-in: not set up (optional: node scripts/demo.mjs google-setup)');

  // 4. Server (restart so the settings above apply)
  if (serverPid(p)) await stopServer(p);
  const pid = await startInBackground(opts, p);
  console.log(`✓ TrustTrace server running (pid ${pid}; log: ${p.logFile})`);
  // 5. Public link (only with --public); otherwise make sure no old one is left open.
  if (publicLink) await startTunnel(p, opts.port);
  else stopTunnel(p);

  let info = await addressesNow(opts.port);
  await printAddresses(opts.port, info, devKeyPath());
  if (open && process.platform === 'darwin') spawnSync('open', [`http://localhost:${opts.port}`]);
  console.log('\n  To stop everything: double-click "Stop TrustTrace.command" (or: npm run booth:stop)');
  if (!watch) return;

  // 5. Keep watching: show the new address whenever the Wi-Fi changes.
  console.log('  This window keeps watching your network; you can minimise it. Closing it does NOT stop TrustTrace.\n');
  let wasUp = true;
  let lastTunnelTry = Date.now();
  for (;;) {
    await new Promise((r) => setTimeout(r, 4000));
    // The public link stopped (internet dropped, Cloudflare hiccup): start a new one.
    if (publicLink && !tunnelPid(p) && Date.now() - lastTunnelTry > 30_000) {
      lastTunnelTry = Date.now();
      fs.rmSync(p.publicUrlFile, { force: true });
      console.log(`\n[${new Date().toLocaleTimeString()}] The public link stopped; starting a new one (the QR page updates by itself)…`);
      await startTunnel(p, opts.port);
    }
    const now = await addressesNow(opts.port);
    if (now.preferred !== info.preferred || now.urls[0] !== info.urls[0]) {
      const at = new Date().toLocaleTimeString();
      if (now.connected) {
        console.log(`\n[${at}] Network changed. Nothing to restart.`);
        await printAddresses(opts.port, now, devKeyPath());
      } else console.log(`\n[${at}] Wi-Fi disconnected. This Mac still works at http://localhost:${opts.port}; other devices will reconnect when you join a network.`);
      info = now;
    }
    const up = Boolean(serverPid(p));
    if (!up && wasUp) console.log(`\n[${new Date().toLocaleTimeString()}] The TrustTrace server is no longer running. Start it again with: npm run booth`);
    if (!up) return;
    wasUp = up;
  }
}

/** Starts the demo server as a child process; resolves once /api/status answers. */
// extraEnv is for the automated tests only (a fixed session secret so they
// can seal synthetic scan results); the demo itself never passes it.
export async function startDemoServer(opts, { stdio = 'pipe', extraEnv = {} } = {}) {
  const env = { ...demoEnv(opts), ...extraEnv };
  const child = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env, stdio: stdio === 'inherit' ? 'inherit' : ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout?.on('data', (d) => (log += d));
  child.stderr?.on('data', (d) => (log += d));
  let exited = null;
  child.on('exit', (code) => (exited = code));
  const base = `http://127.0.0.1:${env.PORT}/api`;
  for (let i = 0; i < 150; i++) {
    if (exited !== null) throw new Error(`The demo server stopped during start-up (exit ${exited}).\n${log}`);
    try {
      if ((await fetch(`${base}/status`)).ok) return { child, base, log: () => log };
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  child.kill();
  throw new Error(`The demo server did not start.\n${log}`);
}

async function api(base, p, { method = 'GET', body, token, dev } = {}) {
  const res = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(dev ? { 'x-developer-token': dev } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

// Sign-up as a person would: register, then open the emailed link (from the
// demo outbox) with the same password.
async function signUp(base, dataDir, body) {
  const r = await api(base, '/auth/register', { method: 'POST', body });
  if (r.status !== 202) throw new Error(`Sign-up for ${body.email} answered ${r.status}: ${r.data.error || ''}`);
  const dir = path.join(dataDir, 'outbox');
  const texts = fs.readdirSync(dir).sort().map((f) => readJson(path.join(dir, f))).filter((m) => m.to === body.email).map((m) => m.text);
  const m = String(texts.at(-1) || '').match(/#verifySignup=([A-Za-z0-9_%-]+)/);
  if (!m) throw new Error(`No sign-up link was written for ${body.email}.`);
  const c = await api(base, '/auth/register/confirm', { method: 'POST', body: { token: decodeURIComponent(m[1]), password: body.password } });
  if (c.status !== 200) throw new Error(`Confirming ${body.email} answered ${c.status}: ${c.data.error || ''}`);
  return c.data;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------
async function seed(opts) {
  const p = demoPaths(opts.root);
  const where = locationProblems(opts.root, opts.kekFile);
  if (where.length) fail(`Isolation check failed — nothing was created:\n  - ${where.join('\n  - ')}`, 2);
  if (fs.existsSync(p.accountsFile) || fs.existsSync(p.dbFile)) fail(`The demo folder ${opts.root} already has data. Nothing was changed (use a new --root for a fresh demo).`, 3);
  ensureDir(opts.root);
  ensureDir(p.dataDir);
  if (!fs.existsSync(p.envFile)) writeNewPrivateFile(p.envFile, DEMO_ENV_FILE);
  requireIsolation(opts);
  const env = demoEnv(opts);
  const passwords = Object.fromEntries(DEMO_ACCOUNTS.map((a) => [a.key, newPassword()]));
  const operator = DEMO_ACCOUNTS.find((a) => a.key === 'operator');
  const made = runNode(['scripts/create-operator.mjs', '--email', operator.email, '--name', operator.name], { ...env, OPERATOR_PASSWORD: passwords.operator });
  if (made.status !== 0) fail(`Could not create the demo Platform Operator:\n${made.stderr}`);

  // Seeding uses the real API on a private port, then stops the server.
  const server = await startDemoServer({ ...opts, port: 30000 + Math.floor(Math.random() * 20000) });
  try {
    const op = (await api(server.base, '/auth/login', { method: 'POST', body: { email: operator.email, password: passwords.operator } })).data;
    if (!op.token) throw new Error('The demo Platform Operator could not sign in.');
    const institutions = {};
    for (const i of DEMO_INSTITUTIONS) {
      const r = await api(server.base, '/operator/institutions', { method: 'POST', token: op.token, body: { name: i.name, acronym: i.acronym, category: i.category, reason: SETUP_REASON } });
      if (r.status !== 200) throw new Error(`Could not add ${i.name}: ${r.data.error}`);
      institutions[i.key] = { id: r.data.institution.id, code: r.data.institution.code, name: i.name, acronym: i.acronym, category: i.category };
    }
    const accounts = [];
    for (const a of DEMO_ACCOUNTS.filter((x) => x.role !== 'operator')) {
      const body = { role: a.role, name: a.name, email: a.email, password: passwords[a.key] };
      if (a.institution) body.institutionId = institutions[a.institution].id;
      if (a.role === 'admin') body.verificationProof = SYNTHETIC_STAFF_ID;
      if (a.studentId) body.studentId = a.studentId;
      if (a.companyName) body.companyName = a.companyName;
      const signed = await signUp(server.base, p.dataDir, body);
      // Registrar and recruiter accounts wait for the Platform Operator's approval, as for anyone.
      if (['admin', 'recruiter'].includes(a.role)) {
        const d = await api(server.base, `/admin/access-requests/${signed.user.id}/decision`, { method: 'POST', token: op.token, body: { decision: 'approve' } });
        if (d.status !== 200) throw new Error(`Could not approve ${a.email}: ${d.data.error}`);
      }
      accounts.push(a);
    }
    writeNewPrivateFile(p.institutionsFile, `${JSON.stringify({ note: 'Synthetic demo institutions (Stage 9C). Not secret.', institutions }, null, 2)}\n`);
    writeNewPrivateFile(
      p.accountsFile,
      `${JSON.stringify(
        {
          note: 'SYNTHETIC Stage 9C demo accounts for the isolated local demo only. Keep this file private (mode 600); never copy it into the project.',
          accounts: DEMO_ACCOUNTS.map((a) => ({ role: a.role === 'admin' ? 'registrar' : a.role, name: a.name, email: a.email, password: passwords[a.key], institution: a.institution ? institutions[a.institution].name : null }))
        },
        null,
        2
      )}\n`
    );
    console.log(JSON.stringify({ seeded: true, institutions: Object.values(institutions).map(({ code, name }) => ({ code, name })), accounts: DEMO_ACCOUNTS.map((a) => ({ role: a.role === 'admin' ? 'registrar' : a.role, email: a.email })), passwordsWrittenTo: p.accountsFile }, null, 2));
  } finally {
    server.child.kill();
  }
}

// ---------------------------------------------------------------------------
// Optional local blockchain for the demo (Stage 10). Uses the project's local
// Besu network (npm run chain -- start) but deploys a SEPARATE registry
// contract instance for the demo, with its own accounts file in the demo
// folder — the project's chain deployment and blockchain/data are unchanged.
// ---------------------------------------------------------------------------
const DEV_CHAIN_ID = 20261201;
const LOCAL_RPC = 'http://127.0.0.1:8545';

async function chainSetup(opts) {
  requireIsolation(opts, { needKek: true });
  const p = demoPaths(opts.root);
  if (serverPid(p)) fail('Stop the demo server first (node scripts/demo.mjs stop).', 3);
  if (fs.existsSync(p.chainConfig)) {
    console.log(`The demo already has a registry (${demoChainConfig(opts.root).registry}). Nothing was changed.`);
    return;
  }
  const devAccounts = path.join(ROOT, 'blockchain', 'data', 'dev-accounts.json');
  const artifactFile = path.join(ROOT, 'blockchain', 'artifacts', 'TrustTraceCredentialRegistry.json');
  if (!fs.existsSync(devAccounts) || !fs.existsSync(artifactFile)) fail('The local Besu network is not set up. Run: npm run chain -- setup && npm run chain -- start', 3);
  const { JsonRpcProvider, Wallet, ContractFactory } = await import('ethers');
  const provider = new JsonRpcProvider(LOCAL_RPC, DEV_CHAIN_ID, { staticNetwork: true });
  try {
    const id = Number(await provider.send('eth_chainId', []));
    if (id !== DEV_CHAIN_ID) fail(`The node at ${LOCAL_RPC} is not the TrustTrace development chain. Nothing was deployed.`, 3);
  } catch {
    provider.destroy();
    fail('The local Besu network is not running. Start it with: npm run chain -- start', 3);
  }
  const admin = readJson(devAccounts).admin;
  const artifact = readJson(artifactFile);
  const wallet = new Wallet(admin.privateKey, provider);
  const contract = await new ContractFactory(artifact.abi, artifact.bytecode, wallet).deploy({ gasPrice: 0, type: 0, gasLimit: 3000000 });
  const receipt = await contract.deploymentTransaction().wait(1, 60000);
  const registry = await contract.getAddress();
  provider.destroy();
  ensureDir(p.chainDir);
  // Development keys only (the local chain's admin, plus issuer accounts the
  // server adds when the Operator registers an institution). Mode 600.
  writeNewPrivateFile(p.chainAccounts, `${JSON.stringify({ note: 'DEVELOPMENT-ONLY accounts for the isolated demo on the local Besu chain.', admin: { address: admin.address, privateKey: admin.privateKey }, issuers: {} }, null, 2)}\n`);
  writeNewPrivateFile(p.chainConfig, `${JSON.stringify({ note: 'Demo-only registry on the local Besu development chain (not secret).', rpcUrl: LOCAL_RPC, chainId: DEV_CHAIN_ID, registry, deployedAt: new Date().toISOString(), deployBlock: receipt.blockNumber }, null, 2)}\n`);
  console.log(`Deployed the demo registry ${registry} (block ${receipt.blockNumber}).`);

  // Register the synthetic institutions and anchor already-issued credentials,
  // through the Operator API like a person would.
  const chain = demoChainConfig(opts.root);
  const server = await startDemoServer({ ...opts, chain, port: 30000 + Math.floor(Math.random() * 20000) });
  try {
    const accounts = readJson(p.accountsFile).accounts;
    const operator = accounts.find((a) => a.role === 'operator');
    // Stage 18: the demo Operator is a hidden account — Developer Mode first.
    const devKeyFile = opts.devKeyFile || process.env.TRUSTTRACE_DEMO_DEV_KEY_FILE || DEFAULT_DEV_KEY;
    let dev = null;
    if (fs.existsSync(devKeyFile)) {
      dev = (await api(server.base, '/auth/developer/unlock', { method: 'POST', body: { key: fs.readFileSync(devKeyFile, 'utf8').trim() } })).data.developerToken || null;
    }
    const op = (await api(server.base, '/auth/login', { method: 'POST', dev, body: { email: operator.email, password: operator.password } })).data;
    if (!op.token) throw new Error('The demo Platform Operator could not sign in (create the developer key with: node scripts/demo.mjs dev-key, or reset the operator password in Developer Mode).');
    const result = { registered: [], anchored: [], skipped: [] };
    for (const inst of Object.values(readJson(p.institutionsFile).institutions)) {
      const r = await api(server.base, `/operator/blockchain/institutions/${inst.id}/register`, { method: 'POST', token: op.token, body: { reason: SETUP_REASON } });
      if (r.status === 200) result.registered.push(inst.code);
      else result.skipped.push({ institution: inst.code, status: r.status, error: r.data.error || r.data.message });
    }
    // Credential ids from the demo database file (read-only; there is no list API for the Operator).
    for (const c of readJson(p.dbFile).credentials || []) {
      if (!['Locked', 'Anchored'].includes(c.state) || c.signatureVersion !== 2) continue;
      let r = await api(server.base, `/operator/blockchain/credentials/${c.id}/anchor`, { method: 'POST', token: op.token, body: {} });
      for (let i = 0; i < 20 && r.status === 202; i++) {
        await new Promise((res) => setTimeout(res, 1500));
        r = await api(server.base, `/operator/blockchain/credentials/${c.id}/anchor`, { method: 'POST', token: op.token, body: {} });
      }
      if (r.data.chain?.status === 'confirmed') result.anchored.push(c.id);
      else result.skipped.push({ credential: c.id, status: r.data.chain?.status || r.status, error: r.data.error || null });
    }
    console.log(JSON.stringify(result, null, 2));
  } finally {
    server.child.kill();
  }
}

// ---------------------------------------------------------------------------
// Synthetic example certificates for the demonstration (all clearly fictional,
// stamped "SYNTHETIC DEMO DOCUMENT"). Written to <root>/sample-certificates.
// ---------------------------------------------------------------------------
async function writeSamples(opts) {
  const { default: sharp } = await import('sharp');
  const dir = path.join(opts.root, 'sample-certificates');
  // The certificates name the demo's institutions as they are called now.
  let names = {};
  try {
    names = JSON.parse(fs.readFileSync(demoPaths(opts.root).institutionsFile, 'utf8')).institutions;
  } catch {
    // fresh folder: defaults below
  }
  const alphaName = names.alpha?.name || 'Synthetic Demo University Alpha';
  const betaName = names.beta?.name || 'Synthetic Demo College Beta';
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) {
    // Never overwrite earlier samples: move them aside first.
    fs.renameSync(dir, `${dir}.before-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  }
  ensureDir(dir);
  const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const svg = ({ issuer = alphaName, heading = 'Certificate of Participation', lead = 'This certifies that', name = 'Demo Student Alpha', body = 'took part in the Synthetic Demo Robotics Workshop', date = 'held on 14 March 2026' }) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1130"><rect width="1600" height="1130" fill="#fdfbf5"/><rect x="40" y="40" width="1520" height="1050" fill="none" stroke="#1f3a5f" stroke-width="8"/>
    <text x="800" y="220" font-family="Helvetica" font-size="60" font-weight="bold" text-anchor="middle" fill="#1f3a5f">${esc(issuer)}</text>
    <text x="800" y="350" font-family="Helvetica" font-size="50" text-anchor="middle">${esc(heading)}</text>
    <text x="800" y="460" font-family="Helvetica" font-size="34" text-anchor="middle">${esc(lead)}</text>
    <text x="800" y="570" font-family="Helvetica" font-size="60" font-weight="bold" text-anchor="middle">${esc(name)}</text>
    <text x="800" y="670" font-family="Helvetica" font-size="34" text-anchor="middle">${esc(body)}</text>
    <text x="800" y="760" font-family="Helvetica" font-size="32" text-anchor="middle">${esc(date)}</text>
    <text x="800" y="960" font-family="Helvetica" font-size="26" text-anchor="middle" fill="#777">SYNTHETIC DEMO DOCUMENT — NOT A REAL CERTIFICATE</text></svg>`;
  const png = (o) => sharp(Buffer.from(svg(o))).png().toBuffer();
  const files = {
    '1-genuine-english.png': await png({}),
    '2-genuine-malay.png': await png({ heading: 'Sijil Penyertaan', lead: 'Dengan ini disahkan bahawa', body: 'telah menyertai Bengkel Robotik Demo Sintetik', date: 'pada 14 Mac 2026' }),
    '3-genuine-photo-quality.jpg': await sharp(await png({ body: 'took part in the Synthetic Demo Coding Bootcamp' })).jpeg({ quality: 80 }).toBuffer(),
    '4-wrong-recipient.png': await png({ name: 'Somebody Else Synthetic' }),
    '5-impossible-date.png': await png({ body: 'took part in the Synthetic Demo Debate Night', date: 'held on 31 February 2026' }),
    '6-blurred-unreadable.jpg': await sharp(await sharp(await png({})).resize(360).blur(2.5).jpeg({ quality: 30 }).toBuffer()).resize(1600).jpeg({ quality: 40 }).toBuffer(),
    '7-cross-institution-beta.png': await png({ issuer: betaName, body: `took part in the Synthetic Demo Hackathon (organised by ${betaName})` })
  };
  for (const [name, buf] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), buf);
  fs.writeFileSync(path.join(dir, 'README.txt'), [
    'Synthetic example certificates for the TrustTrace FYP demo (Stage 17). All fictional.',
    'Upload them as Demo Student Alpha (Upload Certificate). Expected scanner outcomes:',
    '  1-genuine-english.png        Verified (tick "Ask the registrar to review" to send it to the queue instead)',
    '  2-genuine-malay.png          Verified (Malay text and the date "14 Mac 2026" are read)',
    '  3-genuine-photo-quality.jpg  Verified (JPEG)',
    '  4-wrong-recipient.png        Review: the printed recipient is someone else (account words only appear in the institution name)',
    '  5-impossible-date.png        Review: "31 February" is not a real calendar date',
    '  6-blurred-unreadable.jpg     Inconclusive: asks for a sharper photo; never auto-verified',
    `  7-cross-institution-beta.png Verified by the scanner; tick "Ask the registrar to review" and BOTH ${alphaName} (student institution) and ${betaName} (organiser) review it`,
    'Scanner results are signals for a registrar, not proof. See docs/FYP_DEMO_GUIDE.md.'
  ].join('\n') + '\n');
  console.log(`Wrote ${Object.keys(files).length} synthetic certificates to ${dir}`);
}

async function main() {
  const root = path.resolve(expandHome(takeOption('--root') || process.env.TRUSTTRACE_DEMO_ROOT || DEFAULT_ROOT));
  const kekFile = path.resolve(expandHome(takeOption('--kek-file') || process.env.TRUSTTRACE_DEMO_KEK_FILE || DEFAULT_KEK));
  const port = Number(takeOption('--port')) || DEFAULT_PORT;
  const verificationOnly = takeFlag('--verification-only');
  const background = takeFlag('--background');
  const lan = takeFlag('--lan');
  const noChain = takeFlag('--no-chain');
  const noIpfs = takeFlag('--no-ipfs');
  const emailOption = takeOption('--email');
  const emailMode = emailOption || 'offline';
  if (!['offline', 'gmail'].includes(emailMode)) fail('--email must be "offline" (default) or "gmail".', 2);
  const gmail = emailMode === 'gmail' ? demoGmailConfig() : null;
  if (emailMode === 'gmail' && !gmail) fail('Gmail is not set up yet. Run: node scripts/demo.mjs gmail-setup  (see docs/EMAIL_SETUP.md)', 2);
  const google = takeFlag('--no-google') ? null : demoGoogleConfig();
  const opts = { root, kekFile, port, verificationOnly, lan, ipfs: !noIpfs, chain: noChain ? null : demoChainConfig(root), gmail, google };
  const p = demoPaths(root);
  const [command, ...rest] = argv;

  switch (command) {
    case 'check': {
      const report = isolationReport(opts);
      console.log(JSON.stringify(report, null, 2));
      process.exit(report.isolated ? 0 : 2);
      break;
    }
    case 'init-kek': {
      requireIsolation(opts);
      const r = runNode(['scripts/keyring.mjs', 'init-dev', '--out', kekFile], demoEnv(opts));
      if (r.status !== 0) fail(r.stderr || r.stdout);
      // init-dev prints only the path, never the key. Its .env advice is not
      // needed here: this script passes the path to every demo process.
      console.log(String(r.stdout).split('\n').find((l) => /^(Created|A key file already exists)/.test(l)) || 'KEK file ready.');
      console.log(`The demo uses it through KEYRING_ENCRYPTION_KEY_FILE=${kekFile} (no change to the project .env). Keep a separate copy of it (e.g. a password manager); without it the demo keyring can't be used.`);
      break;
    }
    case 'seed':
      await seed(opts);
      break;
    case 'chain-setup':
      await chainSetup(opts);
      break;
    case 'gmail-setup': {
      // Hidden input; nothing is printed or passed on the command line.
      const f = gmailFiles();
      if (inside(f.password, ROOT) || inside(f.password, opts.root)) fail('Keep the Gmail settings outside the project and the demo folder.', 2);
      const replace = takeFlag('--replace');
      if (fs.existsSync(f.password) && !replace) {
        console.log(`Gmail is already set up (${f.config}). Use --replace to change it. Nothing was changed.`);
        break;
      }
      const user = (process.env.TRUSTTRACE_GMAIL_USER || (await askLine('Your Gmail address: '))).trim().toLowerCase();
      if (!/^[^\s@]+@(gmail|googlemail)\.com$/i.test(user) && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(user)) fail('That does not look like an email address. Nothing was saved.', 2);
      const password = (process.env.TRUSTTRACE_GMAIL_APP_PASSWORD || (await askHidden('Google App Password (16 letters, spaces are fine — not your normal password): '))).replace(/\s+/g, '');
      if (!/^[A-Za-z]{16}$/.test(password)) fail('A Google App Password is 16 letters. Create one at https://myaccount.google.com/apppasswords (needs 2-Step Verification). Nothing was saved.', 2);
      ensureDir(path.dirname(f.password));
      for (const file of [f.password, f.config]) if (replace && fs.existsSync(file)) fs.rmSync(file);
      writeNewPrivateFile(f.password, `${password}\n`);
      writeNewPrivateFile(f.config, `${JSON.stringify({ note: 'Gmail SMTP settings for the TrustTrace demo (the App Password is in gmail-app-password).', user }, null, 2)}\n`);
      console.log(`Saved (mode 600): ${f.config} and ${f.password}. The password was not printed.`);
      console.log('Next: node scripts/demo.mjs gmail-test --to <your address>, then start the demo with --email gmail.');
      break;
    }
    case 'google-setup': {
      // Copies the two public Google client IDs from the project .env (read
      // only; nothing else is read) or asks for them. Never changes .env.
      const file = googleFile();
      if (fs.existsSync(file) && !takeFlag('--replace')) {
        console.log(`Google sign-in is already set up for the demo (${file}). Use --replace to change it. Nothing was changed.`);
        break;
      }
      let web = (process.env.TRUSTTRACE_GOOGLE_WEB_CLIENT_ID || '').trim();
      let ios = (process.env.TRUSTTRACE_GOOGLE_IOS_CLIENT_ID || '').trim();
      let source = 'what you typed';
      if (!web && !takeFlag('--ask')) {
        try {
          const lines = fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split('\n');
          const val = (k) => (lines.find((l) => l.startsWith(`${k}=`)) || '').slice(k.length + 1).trim().replace(/^["']|["']$/g, '').split(',')[0].trim();
          web = val('GOOGLE_CLIENT_ID');
          ios = val('GOOGLE_IOS_CLIENT_ID');
          if (web) source = 'the project .env (read only, not changed)';
        } catch {
          // no .env: ask below
        }
      } else if (web) source = 'the environment';
      if (!web) web = (await askLine('Google WEB client ID (….apps.googleusercontent.com): ')).trim();
      if (!ios && source === 'what you typed') ios = (await askLine('Google iOS client ID (optional, Return to skip): ')).trim();
      if (!GOOGLE_ID_RE.test(web)) fail('That is not a Google Web client ID (it ends in .apps.googleusercontent.com). See docs/SOCIAL_SIGN_IN.md. Nothing was saved.', 2);
      if (ios && !GOOGLE_ID_RE.test(ios)) fail('That is not a Google iOS client ID. Nothing was saved.', 2);
      ensureDir(path.dirname(file));
      if (fs.existsSync(file)) fs.rmSync(file);
      writeNewPrivateFile(file, `${JSON.stringify({ note: 'Public Google OAuth client IDs for the TrustTrace demo (not secrets).', webClientId: web, iosClientId: ios || '' }, null, 2)}\n`);
      console.log(`Saved the Google client IDs from ${source} to ${file}.`);
      console.log(`Web sign-in: ${'yes'}; iPhone/iPad app sign-in: ${ios ? 'yes' : 'no (no iOS client ID)'}.`);
      console.log(`Next: in Google Cloud Console add http://localhost:${port} to the Web client's "Authorised JavaScript origins" (docs/EXHIBITION.md), then restart: npm run booth`);
      break;
    }
    case 'qr':
      // Full-screen QR for guests (booth mode): served by the running server.
      if (!serverPid(p)) fail('TrustTrace is not running. Start it first: npm run booth', 3);
      spawnSync('open', [`http://localhost:${port}/booth`]);
      console.log(`Opened http://localhost:${port}/booth (a big QR code; it follows Wi-Fi changes).`);
      break;
    case 'gmail-test': {
      const to = takeOption('--to');
      if (!to) fail('Usage: node scripts/demo.mjs gmail-test --to <address>', 2);
      const g = demoGmailConfig();
      if (!g) fail('Gmail is not set up yet. Run: node scripts/demo.mjs gmail-setup', 2);
      const code = `const m = await import(${JSON.stringify(path.join(ROOT, 'server', 'services', 'mailer.js'))});
        const problems = m.emailConfigProblems();
        if (problems.length) { console.error(problems.join(' ')); process.exit(3); }
        try { await m.sendEmail({ to: process.env.TEST_TO, subject: 'TrustTrace test email', text: 'This is a test from your TrustTrace demo. Real email delivery through Gmail works.' }); console.log('Sent. Check the inbox (and the Spam folder) of ' + process.env.TEST_TO + '.'); }
        catch (e) { console.error('Sending failed: ' + e.message + ' Check the Gmail address and App Password (node scripts/demo.mjs gmail-setup --replace).'); process.exit(4); }`;
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: ROOT, env: { ...demoEnv({ ...opts, gmail: g }), TEST_TO: to }, stdio: 'inherit' });
      process.exit(r.status ?? 1);
      break;
    }
    case 'emails': {
      // Offline mode only: the "emails" the demo saved instead of sending.
      const dir = path.join(p.dataDir, 'outbox');
      const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort().slice(-Math.max(1, Number(takeOption('--last')) || 5)).reverse() : [];
      if (!files.length) console.log('No saved emails. (In --email gmail mode emails go to real inboxes instead.)');
      for (const f of files) {
        const m = readJson(path.join(dir, f));
        const links = [...String(m.text || '').matchAll(/https?:\/\/\S+/g)].map((x) => x[0].replace(/[).,]+$/, ''));
        console.log(`${m.sentAt}  to ${m.to}\n  ${m.subject}${links.map((l) => `\n  open: ${l}`).join('')}\n`);
      }
      break;
    }
    case 'dev-key': {
      requireIsolation(opts);
      const file = path.resolve(expandHome(takeOption('--out') || process.env.TRUSTTRACE_DEMO_DEV_KEY_FILE || DEFAULT_DEV_KEY));
      if (inside(file, ROOT) || inside(file, opts.root)) fail('Keep the developer key outside the project and the demo folder.', 2);
      if (fs.existsSync(file)) {
        console.log(`A developer key file already exists: ${file} (not overwritten, not printed).`);
      } else {
        ensureDir(path.dirname(file));
        writeNewPrivateFile(file, `${crypto.randomBytes(18).toString('base64url')}\n`);
        console.log(`Created ${file} (mode 600; the key is not printed).`);
      }
      console.log('Open that file yourself to read the key, then tap "TrustTrace v…" seven times on the sign-in page and enter it. Restart the demo server after creating it.');
      break;
    }
    case 'accounts-trim': {
      requireIsolation(opts);
      if (serverPid(p)) fail('Stop the demo server first (node scripts/demo.mjs stop).', 3);
      if (!takeFlag('--yes')) fail('This removes demo accounts from the demo database (after a backup). Re-run with --yes.', 2);
      const r = runNode(['scripts/demo-accounts.mjs', 'trim', '--root', opts.root], demoEnv(opts), { inherit: true });
      process.exit(r.status ?? 1);
      break;
    }
    case 'accounts-rebrand': {
      // Stage 21: the demo's final names and sign-in addresses (scripts/demo-accounts.mjs REBRAND).
      requireIsolation(opts);
      if (serverPid(p)) fail('Stop the demo server first (node scripts/demo.mjs stop).', 3);
      if (!takeFlag('--yes')) fail('This renames the demo institutions and hidden accounts (after a backup). Re-run with --yes.', 2);
      const { REBRAND } = await import('./demo-brand.mjs');
      const dbNow = readJson(p.dbFile);
      const ipts = REBRAND.accounts.find((a) => a.institution === 'beta');
      const extra = {};
      if (!dbNow.users.some((u) => u.email === ipts.email || ipts.from.includes(u.email))) {
        // Create the IPTS registrar through the app's own Developer Mode route
        // (same fields and audit entry as the panel), on a private temporary server.
        const betaId = readJson(p.institutionsFile).institutions.beta.id;
        const srv = await startDemoServer({ ...opts, lan: false, port: 39000 + Math.floor(Math.random() * 900) });
        try {
          const key = fs.readFileSync(devKeyPath(), 'utf8').trim();
          const dev = (await api(srv.base, '/auth/developer/unlock', { method: 'POST', body: { key } })).data.developerToken;
          if (!dev) throw new Error('Developer Mode did not unlock (check the developer key file).');
          const r = await api(srv.base, '/auth/developer/accounts', { method: 'POST', dev, body: { role: 'admin', name: ipts.name, email: ipts.from[0], institutionId: betaId } });
          if (r.status !== 201) throw new Error(r.data.error || `create failed (${r.status})`);
          Object.assign(extra, { TT_NEW_ACCOUNT_EMAIL: ipts.from[0], TT_NEW_ACCOUNT_PASSWORD: r.data.password });
          console.log(`Created the ${ipts.name} account (password saved to the private accounts file, not printed).`);
        } finally {
          srv.child.kill();
          await new Promise((r) => setTimeout(r, 300));
        }
      }
      const r = runNode(['scripts/demo-accounts.mjs', 'rebrand', '--root', opts.root], { ...demoEnv(opts), ...extra }, { inherit: true });
      if (r.status !== 0) process.exit(r.status ?? 1);
      await writeSamples(opts);
      break;
    }
    case 'samples':
      if (locationProblems(opts.root, opts.kekFile).length) fail('Isolation check failed.', 2);
      await writeSamples(opts);
      break;
    case 'init-keys': {
      requireIsolation(opts, { needKek: true });
      if (serverPid(p)) fail('Stop the demo server first (node scripts/demo.mjs stop).', 3);
      const wanted = takeOption('--institution');
      const codes = wanted ? wanted.split(',') : Object.values(readJson(p.institutionsFile).institutions).map((i) => i.code);
      const r = runNode(['scripts/keyring.mjs', 'init-institution', '--institution', codes.join(','), '--reason', SETUP_REASON, '--yes'], demoEnv({ ...opts, verificationOnly: false }), { inherit: true });
      process.exit(r.status ?? 1);
      break;
    }
    case 'start': {
      requireIsolation(opts);
      if (serverPid(p)) fail(`A demo server is already running (pid ${serverPid(p)}).`, 3);
      if (!fs.existsSync(p.dbFile)) fail('The demo has no data yet. Run: node scripts/demo.mjs seed', 3);
      if (background) {
        const pid = await startInBackground(opts, p);
        console.log(`Demo server running in the background (pid ${pid}) on http://localhost:${port} — email: ${opts.gmail ? 'REAL (Gmail)' : 'offline'} — log: ${p.logFile}. Stop it with: node scripts/demo.mjs stop`);
        process.exit(0);
      }
      console.log(`Starting the isolated demo on http://localhost:${port} (Ctrl+C stops it). Blockchain: ${opts.chain ? `local Besu, demo registry ${opts.chain.registry}` : 'off'}; IPFS: ${opts.ipfs ? 'local mock' : 'off'}; email: ${opts.gmail ? 'REAL (Gmail)' : 'offline (nothing is sent; node scripts/demo.mjs emails)'}.`);
      const child = spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env: demoEnv(opts), stdio: 'inherit' });
      process.on('SIGINT', () => child.kill('SIGINT'));
      process.on('SIGTERM', () => child.kill('SIGTERM'));
      await new Promise((resolve) => child.on('exit', (code) => resolve((process.exitCode = code ?? 0))));
      return;
    }
    case 'booth':
      await booth(opts, p, { emailMode: emailOption, noChain, open: !takeFlag('--no-open'), watch: !takeFlag('--no-watch'), build: !takeFlag('--no-build'), publicLink: takeFlag('--public') });
      return;
    case 'app': {
      // iPhone/iPad app for the booth: points at this Mac's Bonjour name
      // (http://<name>.local:<port>/api), which stays the same on every
      // network, so the app never needs retyping when the Wi-Fi changes.
      const host = localHostName();
      if (!host) fail('Could not read this Mac\'s network name (System Settings → General → Sharing → Local hostname).');
      const apiUrl = takeOption('--api') || `http://${host}.local:${port}/api`;
      const app = path.join(ROOT, 'flutter_app');
      // flutter build rewrites Xcode version stamps in these tracked files; they are put back afterwards.
      const stamped = [path.join(app, 'ios', 'Runner.xcodeproj', 'project.pbxproj'), path.join(app, 'ios', 'Runner.xcodeproj', 'xcshareddata', 'xcschemes', 'Runner.xcscheme')]
        .filter((f) => fs.existsSync(f)).map((f) => [f, fs.readFileSync(f, 'utf8')]);
      console.log(`Building the iOS app (release) for ${apiUrl} — about 3–6 minutes…`);
      const b = spawnSync('flutter', ['build', 'ios', '--release', `--dart-define=API_BASE_URL=${apiUrl}`], { cwd: app, stdio: 'inherit' });
      for (const [f, text] of stamped) if (fs.readFileSync(f, 'utf8') !== text) fs.writeFileSync(f, text);
      if (b.status !== 0) fail('The iOS build failed (see above). Is Xcode signed in to your Apple ID?');
      const wanted = takeOption('--device');
      const listFile = path.join(os.tmpdir(), `tt-devices-${process.pid}.json`);
      spawnSync('xcrun', ['devicectl', 'list', 'devices', '--json-output', listFile], { encoding: 'utf8' });
      let devices = [];
      try {
        devices = JSON.parse(fs.readFileSync(listFile, 'utf8')).result.devices
          .filter((d) => d.hardwareProperties?.reality === 'physical' && ['iOS', 'iPadOS'].includes(d.hardwareProperties?.platform) && d.connectionProperties?.pairingState === 'paired')
          .map((d) => ({ id: d.hardwareProperties.udid || d.identifier, name: d.deviceProperties?.name || d.identifier, ok: d.connectionProperties?.tunnelState !== 'unavailable' }));
      } catch {
        // none
      }
      fs.rmSync(listFile, { force: true });
      if (wanted) devices = devices.filter((d) => d.id === wanted || d.name === wanted);
      if (!devices.length) fail('No paired iPhone/iPad found. Connect it with a cable (unlock it, tap Trust), then run this again.', 3);
      let installed = 0;
      for (const d of devices) {
        // A wireless device often needs one attempt to wake its connection.
        const install = () => spawnSync('xcrun', ['devicectl', 'device', 'install', 'app', '--device', d.id, path.join(app, 'build', 'ios', 'iphoneos', 'Runner.app')], { encoding: 'utf8' });
        let r = install();
        for (let attempt = 0; r.status !== 0 && attempt < 2; attempt++) r = install();
        if (r.status === 0) {
          installed++;
          console.log(`✓ Installed on ${d.name}`);
        } else console.log(`✗ ${d.name}: not installed (${d.ok ? 'see Xcode' : 'not reachable: unlock it and connect the cable'}).`);
      }
      if (!installed) process.exit(4);
      console.log(`\nThe app connects to ${apiUrl} (it also remembers the Wi-Fi addresses the server reports).`);
      console.log('Free Apple developer accounts: the app stops opening 7 days after this install. Run this command again the day before the exhibition.');
      break;
    }
    case 'booth-stop': {
      stopTunnel(p);
      await stopServer(p);
      if (!takeFlag('--keep-chain') && fs.existsSync(path.join(ROOT, 'blockchain', 'data', 'pids.json'))) {
        const r = spawnSync(process.execPath, ['scripts/chain.mjs', 'stop'], { cwd: ROOT, encoding: 'utf8' });
        console.log(r.status === 0 ? 'Stopped the local blockchain.' : `Could not stop the local blockchain: ${String(r.stderr || r.stdout).trim()}`);
      }
      console.log('TrustTrace is stopped. Start again with: npm run booth (or double-click "Start TrustTrace.command").');
      break;
    }
    case 'stop': {
      stopTunnel(p);
      await stopServer(p);
      break;
    }
    case 'status': {
      const report = isolationReport(opts);
      const ks = runNode(['scripts/keyring.mjs', 'status'], demoEnv(opts));
      const kb = fs.existsSync(p.dbFile) ? runNode(['scripts/keyring.mjs', 'binding'], demoEnv(opts)) : null;
      const parse = (r) => {
        try {
          return JSON.parse(r.stdout);
        } catch {
          return r ? String(r.stderr || r.stdout).trim() : null;
        }
      };
      const k = parse(ks);
      console.log(JSON.stringify({ isolated: report.isolated, problems: report.problems, serverPid: serverPid(p), keyring: k && { state: k.state, healthy: k.healthy, keyCount: k.keyCount, issuingDisabled: k.issuingDisabled, keys: k.keys?.map((x) => `${x.keyId} (${x.status})`) }, binding: kb ? parse(kb)?.state ?? parse(kb) : null }, null, 2));
      break;
    }
    case 'keyring': {
      requireIsolation(opts);
      if (['restore', 'bind', 'init-institution', 'reencrypt'].includes(rest[0]) && serverPid(p)) fail('Stop the demo server first (node scripts/demo.mjs stop).', 3);
      const r = runNode(['scripts/keyring.mjs', ...rest], demoEnv(opts), { inherit: true });
      process.exit(r.status ?? 1);
      break;
    }
    default:
      console.log('Exhibition: booth (start everything) | booth-stop (stop everything) | app (install the iPhone/iPad app)');
      console.log('Commands: check | init-kek | seed | init-keys [--institution <code>] | chain-setup | start [--port N] [--verification-only] [--background] [--no-chain] [--no-ipfs] [--lan] | stop | status | keyring <args>   (options: --root <folder> --kek-file <file>; see docs/STAGE9C.md)');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    () => process.exit(process.exitCode ?? 0),
    (err) => fail(`Failed: ${err.message}`)
  );
}
