// Outgoing email for account verification.
//
//   EMAIL_TRANSPORT unset    → email delivery unavailable; flows that need
//                              proof of email ownership are refused (fail closed)
//   EMAIL_TRANSPORT=resend   → Resend (https://resend.com) via its HTTP API.
//                              Needs RESEND_API_KEY, EMAIL_FROM and, in
//                              production, an https PUBLIC_APP_URL.
//   EMAIL_TRANSPORT=gmail    → real delivery from YOUR Gmail account over SMTP
//                              (smtp.gmail.com:465, TLS) with a Google App Password:
//                              GMAIL_USER=you@gmail.com and the 16-character App
//                              Password in GMAIL_APP_PASSWORD_FILE (a mode-600 file
//                              outside the project; preferred) or GMAIL_APP_PASSWORD.
//                              EMAIL_FROM is optional ("TrustTrace <you@gmail.com>").
//                              Free; Gmail limits how many messages a day it sends.
//   EMAIL_TRANSPORT=outbox   → development/test only: each message is written
//                              as a JSON file to <data dir>/outbox/ (mode 0600).
//                              Production refuses to start with this setting.
//
// The API key / App Password is only ever sent to the provider. It is never
// logged, returned to clients or included in error messages.
import { lanInfo } from './lanAddress.js';
import crypto from 'crypto';
import nodemailer from 'nodemailer';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const DATA_DIR = process.env.TRUSTTRACE_DATA_DIR
  ? path.resolve(process.env.TRUSTTRACE_DATA_DIR)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');

const RESEND_API = 'https://api.resend.com';
const SEND_TIMEOUT_MS = 10000;

const isProd = (env) => env.NODE_ENV === 'production';

// "Name <address@domain>" or "address@domain".
export function validSender(value) {
  const v = String(value || '').trim();
  return /^[^<>@\s]+@[^<>@\s]+\.[^<>@\s]+$/.test(v) || /^[^<>]+<[^<>@\s]+@[^<>@\s]+\.[^<>@\s]+>$/.test(v);
}

export function resendSettings(env = process.env) {
  return {
    apiKey: (env.RESEND_API_KEY || '').trim(),
    from: (env.EMAIL_FROM || '').trim(),
    // Tests point this at a local mock; production always uses Resend itself.
    apiUrl: (!isProd(env) && (env.RESEND_API_URL || '').trim()) || RESEND_API
  };
}

const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

// Gmail SMTP settings. The App Password comes from a file readable only by its
// owner (preferred) or GMAIL_APP_PASSWORD. Tests (never production) may point
// host/port at a local SMTP server.
export function gmailSettings(env = process.env) {
  const user = (env.GMAIL_USER || '').trim().toLowerCase();
  let password = (env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');
  let fileProblem = null;
  const file = (env.GMAIL_APP_PASSWORD_FILE || '').trim();
  if (!password && file) {
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) fileProblem = 'GMAIL_APP_PASSWORD_FILE is not a file.';
      else if (process.platform !== 'win32' && stat.mode & 0o077) fileProblem = 'GMAIL_APP_PASSWORD_FILE can be read by other users; restrict it with: chmod 600 <file>.';
      else password = fs.readFileSync(file, 'utf8').replace(/\s+/g, '');
    } catch {
      fileProblem = 'GMAIL_APP_PASSWORD_FILE cannot be read.';
    }
  }
  const testHost = !isProd(env) && (env.GMAIL_SMTP_HOST || '').trim();
  return {
    user,
    password,
    fileProblem,
    from: (env.EMAIL_FROM || '').trim() || (user ? `TrustTrace <${user}>` : ''),
    host: testHost || 'smtp.gmail.com',
    port: testHost ? Number(env.GMAIL_SMTP_PORT) || 465 : 465,
    secure: testHost ? String(env.GMAIL_SMTP_SECURE || '').trim() !== 'false' : true
  };
}

// Problems with the email settings (used by the production start-up check).
export function emailConfigProblems(env = process.env) {
  const transport = (env.EMAIL_TRANSPORT || '').trim().toLowerCase();
  if (!transport) return [];
  if (transport === 'outbox') {
    return isProd(env) ? ['EMAIL_TRANSPORT=outbox is for development only and is not allowed in production.'] : [];
  }
  if (transport === 'gmail') {
    const g = gmailSettings(env);
    const problems = [];
    if (!EMAIL_RE.test(g.user)) problems.push('EMAIL_TRANSPORT=gmail needs GMAIL_USER (your Gmail address).');
    if (g.fileProblem) problems.push(g.fileProblem);
    else if (!/^[A-Za-z]{16}$/.test(g.password)) problems.push('EMAIL_TRANSPORT=gmail needs the 16-letter Google App Password (GMAIL_APP_PASSWORD_FILE). Your normal Gmail password does not work.');
    if (!validSender(g.from)) problems.push('EMAIL_FROM is not a valid sender, e.g. "TrustTrace <you@gmail.com>".');
    const url = (env.PUBLIC_APP_URL || '').trim();
    if (isProd(env) && !/^https:\/\/[^/\s]+/i.test(url)) problems.push('EMAIL_TRANSPORT=gmail needs PUBLIC_APP_URL set to the site\'s https address in production.');
    return problems;
  }
  if (transport !== 'resend') return [`EMAIL_TRANSPORT=${transport} is not supported (use "gmail" or "resend").`];
  const problems = [];
  const { apiKey, from } = resendSettings(env);
  if (!apiKey) problems.push('EMAIL_TRANSPORT=resend needs RESEND_API_KEY.');
  if (!validSender(from)) problems.push('EMAIL_TRANSPORT=resend needs EMAIL_FROM, e.g. "TrustTrace <no-reply@your-domain>".');
  const url = (env.PUBLIC_APP_URL || '').trim();
  if (isProd(env) && !/^https:\/\/[^/\s]+/i.test(url)) problems.push('EMAIL_TRANSPORT=resend needs PUBLIC_APP_URL set to the site\'s https address in production.');
  return problems;
}

export function emailTransport(env = process.env) {
  const transport = (env.EMAIL_TRANSPORT || '').trim().toLowerCase();
  if (transport === 'resend') return emailConfigProblems(env).length ? null : 'resend';
  if (transport === 'gmail') return emailConfigProblems(env).length ? null : 'gmail';
  if (transport === 'outbox' && !isProd(env)) return 'outbox';
  return null;
}

export const emailDeliveryAvailable = () => Boolean(emailTransport());

// Base URL used in emailed links. Never taken from the request's Host header
// (which a caller controls), so links can't be pointed at another site.
// Booth mode (demo only): the Mac's current network address, read from the
// operating system, so a guest can open the link on a phone on the same Wi-Fi.
export function publicAppUrl(env = process.env) {
  const booth = lanInfo(env);
  if (booth.lan && booth.preferred) return booth.preferred;
  const configured = (env.PUBLIC_APP_URL || '').trim().replace(/\/$/, '');
  return configured || 'http://localhost:5173';
}

class EmailDeliveryError extends Error {
  constructor(message) {
    super(message);
    this.code = 'EMAIL_VERIFICATION_UNAVAILABLE';
  }
}

async function sendWithResend({ to, subject, text }) {
  const { apiKey, from, apiUrl } = resendSettings();
  let response;
  try {
    response = await fetch(`${apiUrl}/emails`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'User-Agent': 'TrustTrace' },
      body: JSON.stringify({ from, to: [to], subject, text }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS)
    });
  } catch {
    console.error('[mail] Could not reach the email provider.');
    throw new EmailDeliveryError('Email delivery failed.');
  }
  if (!response.ok) {
    // Status only: the response body could echo addresses or settings.
    console.error(`[mail] The email provider refused the message (HTTP ${response.status}).`);
    throw new EmailDeliveryError('Email delivery failed.');
  }
  return { delivered: true };
}

// One SMTP connection pool per settings; created on first use.
let gmailTransport = null;
let gmailKey = '';
async function sendWithGmail({ to, subject, text }) {
  const g = gmailSettings();
  const key = `${g.user}|${g.host}|${g.port}|${g.secure}|${crypto.createHash('sha256').update(g.password).digest('hex')}`;
  if (!gmailTransport || gmailKey !== key) {
    gmailTransport = nodemailer.createTransport({
      host: g.host,
      port: g.port,
      secure: g.secure,
      auth: { user: g.user, pass: g.password },
      connectionTimeout: SEND_TIMEOUT_MS,
      greetingTimeout: SEND_TIMEOUT_MS,
      socketTimeout: SEND_TIMEOUT_MS * 2,
      logger: false,
      debug: false,
      // TLS only when connecting to Gmail; a local test server may be plain.
      ...(g.secure ? {} : { ignoreTLS: true })
    });
    gmailKey = key;
  }
  try {
    await gmailTransport.sendMail({ from: g.from, to, subject, text });
  } catch (err) {
    // Only a safe code is logged — never the App Password or the server's reply body.
    console.error(`[email] Gmail delivery failed (${err?.code || err?.responseCode || 'error'}).`);
    throw new EmailDeliveryError('Email delivery failed.');
  }
  return { delivered: true };
}

export async function sendEmail({ to, subject, text }) {
  const transport = emailTransport();
  if (transport === 'resend') return sendWithResend({ to, subject, text });
  if (transport === 'gmail') return sendWithGmail({ to, subject, text });
  if (transport === 'outbox') {
    const dir = path.join(DATA_DIR, 'outbox');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.json`);
    fs.writeFileSync(file, JSON.stringify({ to, subject, text, sentAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
    return { delivered: true };
  }
  throw new EmailDeliveryError('Email delivery is not configured on this server.');
}
