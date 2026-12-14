// Stage 19 — real email delivery through Gmail SMTP (App Password), the
// offline demo (nothing sent), and Developer Mode without "Demo emails".
// A local FAKE SMTP server stands in for Gmail: no real account, password or
// inbox is ever used, and nothing leaves this computer.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { ROOT, startServer } from './helpers.mjs';
import { startDemoServer, demoGmailConfig } from '../scripts/demo.mjs';
import { emailConfigProblems } from '../server/services/mailer.js';

const APP_PASSWORD = 'abcdefghijklmnop'; // 16 letters, fake
const GMAIL_USER = 'trusttrace.sender@gmail.com'; // fake sender for the fake server
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const cleanup = [];
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const PROTECTED = ['.env', ...fs.readdirSync(path.join(ROOT, 'server', 'data')).filter((f) => f.endsWith('.json')).map((f) => path.join('server', 'data', f))];
const hashes = () => Object.fromEntries(PROTECTED.map((f) => [f, sha(fs.readFileSync(path.join(ROOT, f)))]));
let before0;
before(() => (before0 = hashes()));
after(() => {
  assert.deepEqual(hashes(), before0, '.env and server/data unchanged');
  for (const d of cleanup) fs.rmSync(d, { recursive: true, force: true });
});

// --- a minimal fake SMTP server (plain TCP, AUTH PLAIN/LOGIN) ---------------
function fakeSmtp({ rejectAuth = false } = {}) {
  const messages = [];
  const auths = [];
  const server = net.createServer((sock) => {
    let buf = '';
    let inData = false;
    let login = null;
    let mail = { rcpt: [], data: '' };
    const send = (l) => sock.write(`${l}\r\n`);
    const authResult = (user, pass) => {
      auths.push({ user, pass });
      send(rejectAuth ? '535 5.7.8 Username and Password not accepted' : '235 2.7.0 Accepted');
    };
    send('220 fake-gmail ESMTP ready');
    sock.on('error', () => {});
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            messages.push(mail);
            mail = { rcpt: [], data: '' };
            send('250 2.0.0 OK queued');
          } else mail.data += `${line.replace(/^\./, '')}\n`;
          continue;
        }
        if (login) {
          if (login.step === 'user') {
            login = { step: 'pass', user: Buffer.from(line, 'base64').toString() };
            send('334 UGFzc3dvcmQ6');
          } else {
            authResult(login.user, Buffer.from(line, 'base64').toString());
            login = null;
          }
          continue;
        }
        const up = line.toUpperCase();
        if (up.startsWith('EHLO') || up.startsWith('HELO')) sock.write('250-fake-gmail\r\n250-AUTH LOGIN PLAIN\r\n250 8BITMIME\r\n');
        else if (up.startsWith('AUTH PLAIN')) {
          const parts = Buffer.from(line.split(' ')[2] || '', 'base64').toString().split('\0');
          authResult(parts[1], parts[2]);
        } else if (up.startsWith('AUTH LOGIN')) {
          login = { step: 'user' };
          send('334 VXNlcm5hbWU6');
        } else if (up.startsWith('MAIL FROM')) {
          mail.from = line;
          send('250 2.1.0 OK');
        } else if (up.startsWith('RCPT TO')) {
          mail.rcpt.push(line);
          send('250 2.1.5 OK');
        } else if (up === 'DATA') {
          inData = true;
          send('354 Go ahead');
        } else if (up === 'QUIT') {
          send('221 Bye');
          sock.end();
        } else send('250 OK');
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, messages, auths, close: () => server.close() })));
}
// The text of a captured message (handles quoted-printable and base64 bodies).
function bodyOf(raw) {
  const [head, ...rest] = raw.split('\n\n');
  let body = rest.join('\n\n');
  if (/content-transfer-encoding:\s*base64/i.test(head)) body = Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
  if (/content-transfer-encoding:\s*quoted-printable/i.test(head)) body = body.replace(/=\n/g, '').replace(/=([0-9A-F]{2})/g, (_m, h) => String.fromCharCode(parseInt(h, 16)));
  return { head, body };
}
const linkToken = (text) => decodeURIComponent((text.match(/#verifySignup=([A-Za-z0-9_%-]+)/) || [])[1] || '');
const gmailEnv = (smtp, extra = {}) => ({ EMAIL_TRANSPORT: 'gmail', GMAIL_USER, GMAIL_APP_PASSWORD: '', GMAIL_APP_PASSWORD_FILE: extra.file, GMAIL_SMTP_HOST: '127.0.0.1', GMAIL_SMTP_PORT: String(smtp.port), GMAIL_SMTP_SECURE: 'false', ...extra });
function passwordFile(mode = 0o600, value = APP_PASSWORD) {
  const dir = tmp('tt-s19-gmail-');
  cleanup.push(dir);
  const f = path.join(dir, 'gmail-app-password');
  fs.writeFileSync(f, `${value.replace(/(....)/g, '$1 ').trim()}\n`, { mode });
  fs.chmodSync(f, mode);
  return f;
}

// ===========================================================================
describe('Stage 19 — Gmail configuration checks', () => {
  test('missing address, a normal password, an unsafe file, production without https → refused with a clear reason (no secret in messages)', () => {
    const good = passwordFile();
    assert.deepEqual(emailConfigProblems({ EMAIL_TRANSPORT: 'gmail', GMAIL_USER, GMAIL_APP_PASSWORD_FILE: good }), []);
    assert.match(emailConfigProblems({ EMAIL_TRANSPORT: 'gmail', GMAIL_APP_PASSWORD_FILE: good }).join(' '), /GMAIL_USER/);
    assert.match(emailConfigProblems({ EMAIL_TRANSPORT: 'gmail', GMAIL_USER, GMAIL_APP_PASSWORD: 'my-normal-password1' }).join(' '), /16-letter Google App Password/);
    const unsafe = passwordFile(0o644);
    const p = emailConfigProblems({ EMAIL_TRANSPORT: 'gmail', GMAIL_USER, GMAIL_APP_PASSWORD_FILE: unsafe }).join(' ');
    assert.match(p, /can be read by other users/);
    assert.ok(!p.includes(APP_PASSWORD));
    assert.match(emailConfigProblems({ NODE_ENV: 'production', EMAIL_TRANSPORT: 'gmail', GMAIL_USER, GMAIL_APP_PASSWORD_FILE: good }).join(' '), /PUBLIC_APP_URL/);
  });
});

describe('Stage 19 — registration with real (Gmail SMTP) delivery', () => {
  let smtp;
  let srv;
  before(async () => {
    smtp = await fakeSmtp();
    srv = await startServer(gmailEnv(smtp, { file: passwordFile() }), { signingKeys: false });
  });
  after(() => {
    srv?.stop();
    smtp?.close();
  });
  const inst = async () => (await srv.call('/institutions?category=IPTA')).data.institutions.find((i) => i.acronym === 'UTM');

  test('sign-up sends the confirmation email through Gmail (App Password), and the link finishes registration', async () => {
    const email = 'new.student@gmail.com';
    const r = await srv.call('/auth/register', { raw: true, method: 'POST', body: { role: 'student', name: 'Gmail Student Synthetic', email, password: 'gmail-student-1', institutionId: (await inst()).id } });
    assert.equal(r.status, 202);
    assert.equal(r.data.delivery, 'email');
    assert.match(r.data.message, /We sent an email/);
    const m = smtp.messages.find((x) => x.rcpt.some((l) => l.includes(email)));
    assert.ok(m, 'delivered to the SMTP server');
    assert.deepEqual(smtp.auths.at(-1), { user: GMAIL_USER, pass: APP_PASSWORD }, 'authenticated with the Gmail address and App Password');
    const { head, body } = bodyOf(m.data);
    assert.match(head, new RegExp(`From: TrustTrace <${GMAIL_USER.replace('.', '\\.')}>`));
    assert.match(head, /Subject: Confirm your email/);
    const token = linkToken(body);
    assert.ok(token.length >= 20, 'confirmation link in the email');
    assert.equal((await srv.call('/auth/register/confirm', { method: 'POST', body: { token, password: 'wrong-password-1' } })).status, 401, 'wrong password refused');
    const done = await srv.call('/auth/register/confirm', { method: 'POST', body: { token, password: 'gmail-student-1' } });
    assert.equal(done.status, 200);
    assert.equal(done.data.user.email, email);
    assert.equal((await srv.call('/auth/register/confirm', { method: 'POST', body: { token, password: 'gmail-student-1' } })).status, 400, 'single use');
    assert.ok(!srv.log().includes(APP_PASSWORD), 'the App Password is never logged');
  });
});

describe('Stage 19 — failed delivery and expiry', () => {
  test('Gmail refuses the login: sign-up fails cleanly (503), nothing pending, no secret in the log', async () => {
    const smtp = await fakeSmtp({ rejectAuth: true });
    const srv = await startServer(gmailEnv(smtp, { file: passwordFile() }), { signingKeys: false });
    try {
      const r = await srv.call('/auth/register', { raw: true, method: 'POST', body: { role: 'student', name: 'Refused Student', email: 'refused@gmail.com', password: 'refused-pass-1', institutionId: (await srv.call('/institutions?category=IPTA')).data.institutions[0].id } });
      assert.equal(r.status, 503);
      assert.equal(r.data.code, 'EMAIL_VERIFICATION_UNAVAILABLE');
      const db = JSON.parse(fs.readFileSync(path.join(srv.dataDir, 'trusttrace_db.json'), 'utf8'));
      assert.equal((db.pendingRegistrations || []).filter((p) => p.email === 'refused@gmail.com').length, 0);
      await new Promise((res) => setTimeout(res, 300));
      assert.match(srv.log(), /Gmail delivery failed \(EAUTH\)/);
      assert.ok(!srv.log().includes(APP_PASSWORD));
    } finally {
      srv.stop();
      smtp.close();
    }
  });

  test('the mail server is unreachable: sign-up fails cleanly (503)', async () => {
    const closed = await new Promise((r) => {
      const s = net.createServer();
      s.listen(0, '127.0.0.1', () => {
        const port = s.address().port;
        s.close(() => r(port));
      });
    });
    const srv = await startServer(gmailEnv({ port: closed }, { file: passwordFile() }), { signingKeys: false });
    try {
      const r = await srv.call('/auth/register', { raw: true, method: 'POST', body: { role: 'student', name: 'Unreachable Student', email: 'unreachable@gmail.com', password: 'unreach-pass-1', institutionId: (await srv.call('/institutions?category=IPTA')).data.institutions[0].id } });
      assert.equal(r.status, 503);
    } finally {
      srv.stop();
    }
  });

  test('an expired confirmation link is refused (410) and must be requested again', async () => {
    const smtp = await fakeSmtp();
    const srv = await startServer(gmailEnv(smtp, { file: passwordFile(), SIGNUP_TOKEN_TTL_SECONDS: '1' }), { signingKeys: false });
    try {
      const email = 'slow.student@gmail.com';
      assert.equal((await srv.call('/auth/register', { raw: true, method: 'POST', body: { role: 'student', name: 'Slow Student', email, password: 'slow-student-1', institutionId: (await srv.call('/institutions?category=IPTA')).data.institutions[0].id } })).status, 202);
      const token = linkToken(bodyOf(smtp.messages.at(-1).data).body);
      await new Promise((res) => setTimeout(res, 1400));
      const r = await srv.call('/auth/register/confirm', { method: 'POST', body: { token, password: 'slow-student-1' } });
      assert.equal(r.status, 410);
      assert.equal(r.data.code, 'SIGNUP_LINK_EXPIRED');
    } finally {
      srv.stop();
      smtp.close();
    }
  });
});

// ===========================================================================
describe('Stage 19 — the isolated demo: offline by default, Gmail optional; Developer Mode without "Demo emails"', () => {
  const base = tmp('tt-s19-demo-');
  const secrets = tmp('tt-s19-secrets-');
  cleanup.push(base, secrets);
  const ctx = { root: path.join(base, 'demo'), kek: path.join(secrets, 'dev.key'), devKey: path.join(secrets, 'developer.key'), gmailDir: path.join(secrets, 'gmail') };
  const env = { ...process.env, TRUSTTRACE_DEMO_DEV_KEY_FILE: ctx.devKey, TRUSTTRACE_DEMO_GMAIL_DIR: ctx.gmailDir };
  const demo = (args, extra = {}) => {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'demo.mjs'), ...args, '--root', ctx.root, '--kek-file', ctx.kek], { cwd: ROOT, env: { ...env, ...extra }, encoding: 'utf8' });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const call = async (b, p, { method = 'GET', body, token, dev } = {}) => {
    const res = await fetch(b + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(dev ? { 'x-developer-token': dev } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  // Non-blocking variant: the fake SMTP server lives in this process.
  const demoAsync = (args, extra = {}) =>
    new Promise((resolve) => {
      const c = spawn(process.execPath, [path.join(ROOT, 'scripts', 'demo.mjs'), ...args, '--root', ctx.root, '--kek-file', ctx.kek], { cwd: ROOT, env: { ...env, ...extra } });
      let out = '';
      c.stdout.on('data', (d) => (out += d));
      c.stderr.on('data', (d) => (out += d));
      c.on('exit', (status) => resolve({ status, out }));
    });
  let smtp;
  before(async () => {
    smtp = await fakeSmtp();
    for (const args of [['init-kek'], ['dev-key'], ['seed'], ['init-keys'], ['accounts-trim', '--yes']]) {
      const r = demo(args);
      assert.equal(r.status, 0, `${args[0]}: ${r.out}`);
    }
  });
  after(() => smtp?.close());

  test('offline (default): sign-up says plainly that nothing was sent; "demo.mjs emails" shows the link; registration completes', async () => {
    assert.match(demo(['check']).out, /"email": "offline \(saved locally, not sent\)"/);
    const srv = await startDemoServer({ root: ctx.root, kekFile: ctx.kek, port: 30000 + Math.floor(Math.random() * 20000), devKeyFile: ctx.devKey });
    try {
      const inst = (await call(srv.base, '/institutions?category=IPTA')).data.institutions.find((i) => i.name === 'Synthetic Demo University Alpha');
      const r = await call(srv.base, '/auth/register', { method: 'POST', body: { role: 'student', name: 'Offline Student', email: 'offline.student@alpha.stage9c-demo.test', password: 'offline-pass-1', institutionId: inst.id } });
      assert.equal(r.status, 202);
      assert.equal(r.data.delivery, 'offline');
      assert.match(r.data.message, /Offline demo: no email was sent/);
      assert.match(r.data.message, /node scripts\/demo\.mjs emails/);
      const shown = demo(['emails']);
      assert.equal(shown.status, 0);
      const token = linkToken(shown.out);
      assert.ok(token, 'the link is shown in the terminal');
      assert.equal((await call(srv.base, '/auth/register/confirm', { method: 'POST', body: { token, password: 'offline-pass-1' } })).status, 200);
      assert.equal(smtp.messages.length, 0, 'nothing was sent anywhere');
      // "Demo emails" is gone from Developer Mode — the route no longer exists.
      const key = fs.readFileSync(ctx.devKey, 'utf8').trim();
      const dev = (await call(srv.base, '/auth/developer/unlock', { method: 'POST', body: { key } })).data.developerToken;
      assert.ok(dev);
      assert.equal((await call(srv.base, '/auth/developer/outbox', { dev })).status, 404);
      // One-tap demo sign-in still works for the three hidden accounts (and only with Developer Mode).
      const cards = (await call(srv.base, '/auth/developer/demo-accounts', { dev })).data.demoAccounts;
      assert.deepEqual(cards.map((c) => c.role).sort(), ['admin', 'operator', 'recruiter']);
      for (const c of cards) assert.equal((await call(srv.base, '/auth/demo-login', { method: 'POST', dev, body: { userId: c.id } })).status, 200, c.role);
      assert.equal((await call(srv.base, '/auth/demo-login', { method: 'POST', body: { userId: cards[0].id } })).status, 403, 'not without Developer Mode');
    } finally {
      srv.child.kill();
    }
  });

  test('gmail-setup stores the address and App Password outside the project (mode 600, never printed); bad passwords are refused', () => {
    const bad = demo(['gmail-setup'], { TRUSTTRACE_GMAIL_USER: GMAIL_USER, TRUSTTRACE_GMAIL_APP_PASSWORD: 'normal-password' });
    assert.equal(bad.status, 2);
    assert.equal(fs.existsSync(path.join(ctx.gmailDir, 'gmail-app-password')), false, 'nothing saved');
    const ok = demo(['gmail-setup'], { TRUSTTRACE_GMAIL_USER: GMAIL_USER, TRUSTTRACE_GMAIL_APP_PASSWORD: 'abcd efgh ijkl mnop' });
    assert.equal(ok.status, 0, ok.out);
    assert.ok(!ok.out.includes(APP_PASSWORD) && !ok.out.includes('abcd efgh'));
    for (const f of ['gmail-app-password', 'gmail.json']) assert.equal(fs.statSync(path.join(ctx.gmailDir, f)).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(path.join(ctx.gmailDir, 'gmail-app-password'), 'utf8').trim(), APP_PASSWORD);
    assert.match(demo(['gmail-setup'], { TRUSTTRACE_GMAIL_USER: GMAIL_USER, TRUSTTRACE_GMAIL_APP_PASSWORD: APP_PASSWORD }).out, /already set up/, 'never overwritten without --replace');
    assert.match(demo(['check', '--email', 'gmail']).out, /REAL delivery through Gmail/);
  });

  test('gmail-test sends one message; the demo started with --email gmail delivers sign-up emails for real', async () => {
    const smtpEnv = { TRUSTTRACE_DEMO_SMTP_HOST: '127.0.0.1', TRUSTTRACE_DEMO_SMTP_PORT: String(smtp.port) };
    const t = await demoAsync(['gmail-test', '--to', 'someone@gmail.com'], smtpEnv);
    assert.equal(t.status, 0, t.out);
    assert.ok(smtp.messages.some((m) => m.rcpt.some((l) => l.includes('someone@gmail.com'))));
    Object.assign(process.env, smtpEnv, { TRUSTTRACE_DEMO_GMAIL_DIR: ctx.gmailDir });
    const gmail = demoGmailConfig(ctx.gmailDir);
    delete process.env.TRUSTTRACE_DEMO_SMTP_HOST;
    delete process.env.TRUSTTRACE_DEMO_SMTP_PORT;
    const srv = await startDemoServer({ root: ctx.root, kekFile: ctx.kek, port: 30000 + Math.floor(Math.random() * 20000), devKeyFile: ctx.devKey, gmail });
    try {
      assert.match(srv.log(), /Real delivery: sign-up and account emails are sent through Gmail SMTP/);
      const inst = (await call(srv.base, '/institutions?category=IPTA')).data.institutions.find((i) => i.name === 'Synthetic Demo University Alpha');
      const email = 'real.inbox.student@gmail.com';
      const r = await call(srv.base, '/auth/register', { method: 'POST', body: { role: 'student', name: 'Real Inbox Student', email, password: 'real-inbox-1', institutionId: inst.id } });
      assert.equal(r.status, 202);
      assert.equal(r.data.delivery, 'email');
      const m = smtp.messages.find((x) => x.rcpt.some((l) => l.includes(email)));
      assert.ok(m, 'sent through Gmail SMTP');
      const token = linkToken(bodyOf(m.data).body);
      assert.equal((await call(srv.base, '/auth/register/confirm', { method: 'POST', body: { token, password: 'real-inbox-1' } })).status, 200);
      assert.ok(!srv.log().includes(APP_PASSWORD));
    } finally {
      srv.child.kill();
    }
  });

  test('the Developer panel no longer has a "Demo emails" section', () => {
    const panel = fs.readFileSync(path.join(ROOT, 'src', 'components', 'DeveloperPanel.jsx'), 'utf8');
    assert.ok(!/Demo emails|developer\/outbox/.test(panel));
    assert.match(panel, /Hidden demo accounts/);
    assert.match(panel, /Create a synthetic demo account/);
  });
});
