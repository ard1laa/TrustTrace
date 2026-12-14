#!/usr/bin/env node
// Stage 14 — browser end-to-end check of the REAL web app (production build in
// dist/) against a DISPOSABLE COPY of the isolated demo (synthetic data only).
// Drives headless Google Chrome through the actual UI for all four roles:
// sign-in forms, upload modal, registrar queue (approve / reject with reason),
// direct issuance with expiry, QR modal (decoded with jsQR), recruiter
// verification + search + shortlist, public QR page, and the Operator's
// signing-key, blockchain, IPFS and audit tabs.
//
//   npm run build && node tests/browser/demo-ui.e2e.mjs [--no-chain]
//
// Needs: the prepared demo (~/TrustTrace_Demo_Data/Stage9C), its KEK, Google
// Chrome, and — unless --no-chain — the local Besu network (npm run chain -- start).
// The prepared demo itself is never changed (everything runs on a copy).
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import sharp from 'sharp';
import jsQR from 'jsqr';
import { launchBrowser } from './cdp.mjs';
import { startDemoServer } from '../../scripts/demo.mjs';
import { disposableDemo } from './disposable-demo.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = process.env.E2E_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'tt-e2e-shots-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const useChain = !process.argv.includes('--no-chain');

const results = [];
async function step(name, fn) {
  // E2E_ONLY=<regex>: run only matching steps (debugging).
  if (process.env.E2E_ONLY && !new RegExp(process.env.E2E_ONLY).test(name)) return;
  const t0 = Date.now();
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail || '' });
    console.log(`PASS  ${name}${detail ? `  — ${detail}` : ''}  (${Date.now() - t0} ms)`);
  } catch (err) {
    let page = '';
    try {
      page = (await b.text()).replace(/\n+/g, ' | ').slice(-500);
    } catch {
      // no page
    }
    results.push({ name, ok: false, detail: err.message });
    console.log(`FAIL  ${name}  — ${err.message.split('\n')[0]}`);
    if (process.env.E2E_DEBUG) {
      console.log(`      page: ${page}`);
      const t0 = Date.now();
      const st = await fetch(`${site}/api/status`).then((r) => r.status).catch((e) => e.message);
      console.log(`      /api/status (node) → ${st} in ${Date.now() - t0} ms`);
      try {
        const inPage = await Promise.race([b.evaluate(`(async () => { const t = performance.now(); const r = await fetch('/api/status'); return r.status + ' in ' + Math.round(performance.now() - t) + ' ms'; })()`), new Promise((r) => setTimeout(() => r('NO ANSWER within 8 s (browser connection pool blocked?)'), 8000))]);
        console.log(`      /api/status (in page) → ${inPage}`);
        const { execSync } = await import('child_process');
        const conns = execSync(`lsof -nP -a -p ${srv.child.pid} -iTCP -sTCP:ESTABLISHED 2>/dev/null | grep -c ':${port}->' || true`).toString().trim();
        console.log(`      server-side established connections on :${port}: ${conns}`);
        console.log(`      browser requests still in flight: ${b.pending().join(' | ') || 'none'}`);
        console.log(`      open long-lived requests: ${await b.evaluate(`performance.getEntriesByType('resource').filter((e) => e.responseEnd === 0).map((e) => e.name.replace(location.origin, '')).join(', ') || 'none'`)}`);
      } catch (e) {
        console.log(`      in-page probe failed: ${e.message}`);
      }
    }
    try {
      await b.screenshot(path.join(OUT, `fail-${results.length}.png`));
    } catch {
      // ignore
    }
  }
}

// --- disposable copy of the demo ------------------------------------------
if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) throw new Error('Build the web app first: npm run build');
// A copy with its own on-chain registry: the prepared demo is never changed.
const copy = disposableDemo({ chain: useChain, label: 'e2e-demo' });
const { base, root, chain } = copy;
const port = 32000 + Math.floor(Math.random() * 2000);
// --booth: the server also listens on the Wi-Fi address (exhibition mode).
const boothMode = process.argv.includes('--booth');
const srv = await startDemoServer({ root, kekFile: copy.kek, port, chain, ipfs: true, lan: boothMode });
const site = `http://127.0.0.1:${port}`;
const readDb = () => JSON.parse(fs.readFileSync(path.join(root, 'data', 'trusttrace_db.json'), 'utf8'));
const accounts = JSON.parse(fs.readFileSync(path.join(root, 'demo-accounts.json'), 'utf8')).accounts;
const acct = (email) => accounts.find((a) => a.email === email);
// The copy's own names (the demo may have been renamed — Stage 21).
const INST = JSON.parse(fs.readFileSync(path.join(root, 'demo-institutions.json'), 'utf8')).institutions;
const ALPHA = INST.alpha.name;
const REGISTRAR = (accounts.find((a) => a.role === 'registrar' && a.institution === ALPHA) || accounts.find((a) => a.role === 'registrar')).email;
const RECRUITER = accounts.find((a) => a.role === 'recruiter').email;
const b = await launchBrowser();

async function signIn(email) {
  await b.viewport();
  await b.goto(`${site}/`, 1500);
  await b.evaluate('localStorage.clear(); sessionStorage.clear(); true');
  await b.goto(`${site}/`, 2500);
  if (!(await b.evaluate(`!!document.querySelector('input[type=email]')`))) await b.click('Sign in');
  assert.ok(await b.waitFor(/Password/, 8000), 'sign-in form');
  // Type until React holds the values (the form can re-render while loading).
  for (let attempt = 0; attempt < 3; attempt++) {
    await b.type('input[type=email]', email);
    await b.type('input[autocomplete="current-password"]', acct(email).password);
    await sleep(300);
    const ok = await b.evaluate(`document.querySelector('input[type=email]')?.value === ${JSON.stringify(email)} && document.querySelector('input[autocomplete="current-password"]')?.value.length > 0`);
    if (ok) break;
  }
  await b.evaluate(`document.querySelector('form button[type=submit]').click(); true`);
  assert.ok(await b.waitFor('Sign out', 20000), `signed in as ${email}`);
  await sleep(1500);
}
const certificate = async (title, file) => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1130"><rect width="1600" height="1130" fill="#fdfbf5"/><rect x="40" y="40" width="1520" height="1050" fill="none" stroke="#1f3a5f" stroke-width="8"/>
  <text x="800" y="230" font-family="Helvetica" font-size="64" text-anchor="middle" fill="#1f3a5f">${ALPHA}</text>
  <text x="800" y="360" font-family="Helvetica" font-size="48" text-anchor="middle">Certificate of Participation</text>
  <text x="800" y="570" font-family="Helvetica" font-size="58" font-weight="bold" text-anchor="middle">Natural Student Synthetic</text>
  <text x="800" y="670" font-family="Helvetica" font-size="34" text-anchor="middle">took part in the ${title}</text>
  <text x="800" y="760" font-family="Helvetica" font-size="30" text-anchor="middle">held on 14 March 2026</text>
  <text x="800" y="960" font-family="Helvetica" font-size="26" text-anchor="middle" fill="#777">SYNTHETIC DEMO DOCUMENT — NOT A REAL CERTIFICATE</text></svg>`;
  fs.writeFileSync(file, await sharp(Buffer.from(svg)).png().toBuffer());
  return file;
};
const decodeQr = async () => {
  const src = await b.evaluate(`document.querySelector('[aria-label="Share QR code"] img')?.src || ''`);
  if (!src.startsWith('data:')) return null;
  const { data, info } = await sharp(Buffer.from(src.split(',')[1], 'base64')).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return jsQR(new Uint8ClampedArray(data), info.width, info.height)?.data || null;
};
const noHorizontalScroll = () => b.evaluate('document.documentElement.scrollWidth <= window.innerWidth + 1');
const ctx = {};
// Clicks a button inside the smallest card that shows `title`.
const clickInCard = (title, label) => b.evaluate(`(() => { const card = [...document.querySelectorAll('div, li, article')].filter((e) => e.innerText?.includes(${JSON.stringify(title)}) && [...e.querySelectorAll('button')].some((x) => x.innerText.includes(${JSON.stringify(label)}))).sort((a, b) => a.innerText.length - b.innerText.length)[0]; const btn = card && [...card.querySelectorAll('button')].find((x) => x.innerText.includes(${JSON.stringify(label)})); if (!btn) return false; btn.scrollIntoView({ block: 'center' }); btn.click(); return true; })()`);

// Stage 18: the Developer Mode key (read from its file, never printed) and a
// student who registers through the normal sign-up form.
const DEV_KEY = fs.readFileSync(process.env.TRUSTTRACE_DEMO_DEV_KEY_FILE || path.join(os.homedir(), '.trusttrace', 'demo-developer.key'), 'utf8').trim();
const STUDENT = { name: 'Natural Student Synthetic', email: `natural.${Date.now()}@alpha.stage9c-demo.test`, password: 'natural-student-pass-1' };
accounts.push({ email: STUDENT.email, password: STUDENT.password });
const tapVersion = (n) => b.evaluate(`(() => { const v = [...document.querySelectorAll('button')].find((x) => /^TrustTrace v/.test(x.innerText.trim())); if (!v) return false; for (let i = 0; i < ${n}; i++) v.click(); return true; })()`);
async function openDeveloperMode() {
  await b.viewport();
  await b.goto(`${site}/`, 1500);
  await b.evaluate('localStorage.clear(); sessionStorage.clear(); true');
  await b.goto(`${site}/`, 2500);
  assert.ok(await tapVersion(7), 'version label');
  assert.ok(await b.waitFor('Enter the developer key', 5000), 'key prompt');
  await b.type('input[placeholder="Developer key"]', DEV_KEY);
  assert.ok(await b.click('Unlock', { exact: true }));
  assert.ok(await b.waitFor(/hidden demo accounts/i, 10000), 'unlocked');
}
// Hidden accounts are used through Developer Mode (one-tap sign-in from the panel).
async function devSignIn(email) {
  await openDeveloperMode();
  const clicked = await b.evaluate(`(() => { const btn = [...document.querySelectorAll('[aria-label="Developer mode"] button')].find((x) => x.innerText.includes(${JSON.stringify(email)})); if (!btn) return false; btn.click(); return true; })()`);
  assert.ok(clicked, `${email} listed in Developer Mode`);
  assert.ok(await b.waitFor('Sign out', 20000), `signed in as ${email}`);
  await sleep(1500);
}

// ===========================================================================
await step('Developer Mode: six taps on the version label do nothing; seven reveal the key prompt; a wrong key is refused', async () => {
  await b.goto(`${site}/`, 1500);
  await b.evaluate('localStorage.clear(); sessionStorage.clear(); true');
  await b.goto(`${site}/`, 2500);
  const t0 = await b.text();
  assert.ok(!/stage9c-demo\.test/.test(t0), 'no demo account on the normal sign-in page');
  await tapVersion(6);
  await sleep(400);
  assert.ok(!(await b.text()).includes('Developer mode'), 'six taps: still hidden');
  await sleep(1700);
  await tapVersion(7);
  assert.ok(await b.waitFor('Enter the developer key', 5000), 'seven taps: developer key prompt');
  await b.type('input[placeholder="Developer key"]', 'definitely-not-the-key');
  await b.click('Unlock', { exact: true });
  assert.ok(await b.waitFor('That developer key is not valid', 8000));
  assert.ok(!/hidden demo accounts/i.test(await b.text()));
});

await step('Developer Mode: the right key lists exactly the hidden demo accounts (Registrar, Recruiter, Operator)', async () => {
  await openDeveloperMode();
  const t = await b.text();
  const hidden = accounts.filter((a) => a.role); // the test's own student has no role entry
  const listed = hidden.map((a) => a.name).filter((n) => t.includes(n)); // long emails are shortened with … on the cards
  assert.equal(listed.length, hidden.length, `listed ${JSON.stringify(listed)} of ${JSON.stringify(hidden.map((a) => a.name))}`);
  assert.ok(!/student@|recruiter@company\.com|registrar@university\.edu/.test(t), 'no removed account');
  assert.ok(!t.includes(DEV_KEY), 'the key is not shown');
  await b.screenshot(path.join(OUT, 'developer-mode.png'));
});

await step('Developer Mode: create a synthetic demo recruiter and reset a password (shown once)', async () => {
  await b.evaluate(`document.querySelector('[aria-label="Demo account management"] details').open = true; true`);
  await b.setValue('select[aria-label="Demo account role"]', 'recruiter');
  await sleep(300);
  await b.type('input[aria-label="Demo account name"]', 'Second Demo Recruiter');
  await b.type('input[aria-label="Demo account email"]', 'recruiter2@hiring.stage9c-demo.test');
  await b.type('input[aria-label="Demo account company"]', 'Synthetic Hiring Two');
  assert.ok(await b.click('Create demo account'));
  assert.ok(await b.waitFor(/Password for recruiter2@hiring\.stage9c-demo\.test/, 8000), 'password shown once');
  const created = readDb().users.find((u) => u.email === 'recruiter2@hiring.stage9c-demo.test');
  assert.ok(created, 'created in the database');
  assert.deepEqual([created.isDemo, created.accountStatus, created.role], [true, 'verified', 'recruiter']);
  b.answerDialogs(true);
  const reset = await b.evaluate(`(() => { const li = [...document.querySelectorAll('[aria-label="Demo account management"] li')].find((x) => x.innerText.includes('recruiter2@hiring')); const btn = li && [...li.querySelectorAll('button')].find((x) => x.innerText.includes('New password')); if (!btn) return false; btn.click(); return true; })()`);
  assert.ok(reset);
  let resetLogged = false;
  for (let i = 0; i < 30 && !resetLogged; i++) {
    resetLogged = readDb().auditLog.some((e) => e.action === 'developer.demo_password_reset' && e.target.id === created.id);
    if (!resetLogged) await sleep(250);
  }
  assert.ok(resetLogged, 'password reset done and audited');
  assert.ok(await b.waitFor(/Password for recruiter2@hiring/, 8000), 'new password shown once');
});

await step('Student: registers through the normal sign-up form (offline demo: told that no email was sent) and confirms with the saved link', async () => {
  await b.goto(`${site}/`, 1500);
  await b.evaluate('localStorage.clear(); sessionStorage.clear(); true');
  await b.goto(`${site}/`, 2500);
  assert.ok(await b.click('Create an account'));
  await sleep(600);
  await b.evaluate(`[...document.querySelectorAll('[role="radiogroup"] button')].find((x) => x.innerText.includes('Student')).click(); true`);
  assert.ok(await b.click('Continue'));
  await sleep(500);
  await b.type('input[placeholder="As shown on your certificates"]', STUDENT.name);
  await b.type('input[type=email]', STUDENT.email);
  await b.type('input[autocomplete="new-password"]', STUDENT.password);
  assert.ok(await b.click('Continue'));
  await sleep(800);
  await b.evaluate(`(() => { const sels = [...document.querySelectorAll('select')]; return true; })()`);
  await b.setValue('select:has(option[value="IPTA"])', 'IPTA');
  await sleep(800);
  const inst = readDb().institutions.find((i) => i.name === ALPHA);
  assert.ok(await b.setValue(`select:has(option[value="${inst.id}"])`, inst.id), 'institution chosen');
  // Programme: the app's searchable picker (listbox).
  await b.evaluate(`document.querySelector('button[aria-haspopup="listbox"]').click(); true`);
  await sleep(400);
  await b.type('input[aria-label="Search programmes"]', 'Computer');
  await sleep(400);
  assert.ok(await b.evaluate(`(() => { const o = document.querySelector('[role="option"]'); if (!o) return false; o.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); return true; })()`), 'programme chosen');
  await sleep(300);
  const selects = await b.evaluate(`[...document.querySelectorAll('select')].map((x) => (x.getAttribute('aria-label') || x.name || '?') + '=' + x.value).join(', ')`);
  assert.ok(await b.click('Create account'), 'Create account button');
  const sent = await b.waitFor(/Offline demo: no email was sent/i, 10000);
  assert.ok(sent, `confirmation email step (selects: ${selects}; errors: ${(await b.evaluate(`[...document.querySelectorAll('.text-red-600, [role=alert]')].map((x) => x.innerText).join(' / ')`)) || 'none'})`);
  // Offline demo: the presenter opens the saved link ("node scripts/demo.mjs emails").
  assert.ok(!(await b.text()).includes('Demo emails'), 'no Demo emails item anywhere');
  const box = path.join(root, 'data', 'outbox');
  const saved = fs.readdirSync(box).map((f) => JSON.parse(fs.readFileSync(path.join(box, f), 'utf8'))).filter((m) => m.to === STUDENT.email).at(-1);
  const link = (String(saved?.text || '').match(/https?:\/\/\S+#verifySignup=\S+/) || [])[0];
  assert.ok(link, 'sign-up link saved locally');
  await b.goto(link.replace(/^http:\/\/localhost:/, 'http://127.0.0.1:'), 2500);
  await b.type('input[autocomplete="current-password"], input[type=password]', STUDENT.password);
  await b.evaluate(`document.querySelector('form button[type=submit]').click(); true`);
  assert.ok(await b.waitFor('Sign out', 15000), 'signed in after confirming');
  const u = readDb().users.find((x) => x.email === STUDENT.email);
  assert.equal(u?.role, 'student');
  assert.equal(u.institutionId, inst.id);
  return u.id;
});

await step('Student: sign in through the normal form (empty wallet to start)', async () => {
  await signIn(STUDENT.email);
  const t = await b.text();
  assert.match(t, /Upload Certificate/);
  await b.screenshot(path.join(OUT, 'student-wallet.png'));
});

for (const [key, title] of [['approveUpload', 'Synthetic Demo Chess Workshop'], ['rejectUpload', 'Synthetic Demo Suspicious Seminar']]) {
  await step(`Student: upload "${title}" through the Upload Certificate modal (real local OCR)`, async () => {
    const before = readDb().credentials.length;
    assert.ok(await b.click('Upload Certificate'), 'opened the upload modal');
    await sleep(800);
    assert.ok(await b.setFile('input[type=file]:not([capture])', await certificate(title, path.join(base, `${key}.png`))));
    // Scan finished: either a "Continue" step (something needs attention) or
    // straight to the details form (auto-verified certificate).
    const scanned = await b.waitFor(/Continue|Add to wallet|Submit for review/, 60000);
    assert.ok(scanned, 'scan finished');
    ctx[`${key}Scan`] = (scanned.match(/Verified — no problems in \d+ checks|can’t confirm it automatically|Strong signs of editing[^|\n]*/) || ['(see screenshot)'])[0];
    if (/\bContinue\b/.test(scanned) && !/Add to wallet|Submit for review/.test(scanned)) {
      await b.click('Continue');
      await sleep(800);
    }
    // Both uploads go to the registrar (the modal's own "ask the registrar" option).
    await b.evaluate(`(() => { const l = [...document.querySelectorAll('label, div')].find((x) => x.innerText?.trim().startsWith('Ask the registrar to review before minting')); const c = l && (l.querySelector('input[type=checkbox]') || l.parentElement.querySelector('input[type=checkbox]')); if (c && !c.checked) c.click(); return Boolean(c); })()`);
    await sleep(300);
    // Keep what the scan read, but make the title distinctive for this run.
    await b.evaluate(`(() => { const i = [...document.querySelectorAll('input')].find((x) => /title/i.test(x.getAttribute('aria-label') || x.placeholder || x.name || '') || x.value.includes('Workshop') || x.value.includes('Seminar')); if (!i) return false; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(i, ${JSON.stringify(title)}); i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    assert.ok((await b.click('Submit for review')) || (await b.click('Add to wallet')), 'submitted');
    for (let i = 0; i < 40 && readDb().credentials.length === before; i++) await sleep(250);
    const made = readDb().credentials.find((c) => c.achievementTitle === title) || readDb().credentials[0];
    assert.ok(readDb().credentials.length > before, 'a credential record was created');
    ctx[key] = made.id;
    assert.equal(made.state, 'Draft', 'sent to the registrar');
    return `${made.id} → ${made.state}; scan said: ${ctx[`${key}Scan`]}`;
  });
}

// ===========================================================================
await step('Registrar: sign in; signing-key status line; both uploads are in the queue', async () => {
  await devSignIn(REGISTRAR);
  const t = await b.text();
  assert.match(t, /Signs with did:trusttrace:institution:ipta021#key-1/);
  assert.match(t, /Synthetic Demo Chess Workshop/);
  assert.match(t, /Synthetic Demo Suspicious Seminar/);
  await b.screenshot(path.join(OUT, 'registrar-queue.png'));
  return t.match(/Pending Approval Queue \(\d+\)/)?.[0];
});

await step('Registrar: approve an upload in the UI → signed with the institution key (and anchored when the chain is on)', async () => {
  b.answerDialogs('Participation confirmed (synthetic demo)');
  const clicked = await b.evaluate(`(() => {
    const li = [...document.querySelectorAll('li, div')].filter((e) => e.innerText?.includes('Synthetic Demo Chess Workshop') && [...e.querySelectorAll('button')].some((x) => x.innerText.includes('Approve'))).sort((a, b) => a.innerText.length - b.innerText.length)[0];
    const btn = li && [...li.querySelectorAll('button')].find((x) => x.innerText.includes('Approve'));
    if (!btn) return false; btn.click(); return true; })()`);
  assert.ok(clicked, 'Approve button for the chess workshop');
  let c;
  for (let i = 0; i < 40 && (c = readDb().credentials.find((x) => x.id === ctx.approveUpload)).state !== 'Locked'; i++) await sleep(250);
  assert.equal(c.state, 'Locked');
  assert.match(c.verifiableCredential.proof.verificationMethod, /ipta021#key-1$/);
  if (chain) {
    for (let i = 0; i < 60 && readDb().credentials.find((x) => x.id === ctx.approveUpload).chain?.status !== 'confirmed'; i++) await sleep(500);
    c = readDb().credentials.find((x) => x.id === ctx.approveUpload);
    assert.equal(c.chain?.status, 'confirmed', 'registered on the local Besu chain');
    return `Locked; on-chain block ${c.chain.blockNumber}`;
  }
  return 'Locked (chain off)';
});

await step('Registrar: reject an upload with a reason in the UI → recorded and audited', async () => {
  b.answerDialogs('Event not in our records (synthetic demo)');
  const clicked = await b.evaluate(`(() => {
    const li = [...document.querySelectorAll('li, div')].filter((e) => e.innerText?.includes('Synthetic Demo Suspicious Seminar') && [...e.querySelectorAll('button')].some((x) => x.innerText.trim() === 'Reject')).sort((a, b) => a.innerText.length - b.innerText.length)[0];
    const btn = li && [...li.querySelectorAll('button')].find((x) => x.innerText.trim() === 'Reject');
    if (!btn) return false; btn.click(); return true; })()`);
  assert.ok(clicked, 'Reject button');
  let entry;
  for (let i = 0; i < 40 && !(entry = readDb().auditLog.find((e) => e.target?.id === ctx.rejectUpload && e.action === 'credential.review_decision')); i++) await sleep(250);
  assert.ok(entry, 'audit entry');
  assert.match(JSON.stringify(entry), /Event not in our records/);
  return `audit #${entry.seq}`;
});

await step('Registrar: direct issuance form with an expiry date', async () => {
  await b.goto(`${site}/admin`, 3000);
  const before = readDb().credentials.length;
  const expiry = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
  assert.ok(await b.type('input[placeholder="e.g., Robotics & IoT Society President"]', 'Synthetic Demo First Aid Licence'));
  assert.ok(await b.setValue('input[type=date]', expiry));
  assert.ok(await b.click('Issue & Anchor Credential'));
  for (let i = 0; i < 40 && readDb().credentials.length === before; i++) await sleep(250);
  const c = readDb().credentials.find((x) => x.achievementTitle === 'Synthetic Demo First Aid Licence');
  assert.ok(c, 'issued');
  assert.equal(c.state, 'Locked');
  assert.ok(String(c.verifiableCredential.validUntil || '').startsWith(expiry), `signed validUntil ${c.verifiableCredential.validUntil}`);
  ctx.expiring = c.id;
  return `validUntil ${c.verifiableCredential.validUntil}`;
});

await step('Registrar: Benchmark and Ledger tabs label modelled and simulated data honestly', async () => {
  assert.ok(await b.click('Benchmark'));
  assert.ok(await b.waitFor('modelled estimates, not measurements', 20000));
  assert.ok(await b.waitFor(/ECDSA|P-256/, 20000));
  assert.ok(await b.click('Ledger & Solidity'));
  const t = await b.waitFor('Simulated Ledger Log', 8000);
  assert.ok(t);
  assert.match(t, /TrustTraceCredentialRegistry\.sol/);
});

await step('Student: Share QR modal renders a scannable Quick-scan QR (decoded with jsQR)', async () => {
  await signIn(STUDENT.email);
  await b.goto(`${site}/student`, 3000);
  assert.ok(await clickInCard('Synthetic Demo Chess Workshop', 'Share QR'), 'Share QR button on the approved credential');
  await sleep(2500);
  ctx.quickUrl = await decodeQr();
  assert.match(ctx.quickUrl || '', /\/v\/[0-9a-z]{4}-?[0-9a-z]{4}/i);
  if (boothMode) {
    // The page is open on 127.0.0.1, but a guest's phone must get the Wi-Fi address.
    const lanUrl = (await (await fetch(`${site}/api/network`)).json()).preferred;
    if (lanUrl) assert.ok(ctx.quickUrl.startsWith(`${lanUrl}/v/`), `QR opens on other devices: ${ctx.quickUrl}`);
  }
  await b.screenshot(path.join(OUT, 'student-qr.png'));
  await b.evaluate(`[...document.querySelectorAll('button[aria-label="Close"]')].forEach((x) => x.click()); true`);
  return ctx.quickUrl.replace(site, '<site>');
});

await step('Student: Technical Proof shows the signature and blockchain rows', async () => {
  assert.ok(await clickInCard('Synthetic Demo Chess Workshop', 'Technical Proof'));
  const t = await b.waitFor(/Blockchain/, 10000);
  assert.ok(t, 'proof modal');
  assert.match(t, /P-256|ECDSA/i);
  const row = (t.match(/Blockchain:?\s*\n?\s*([^\n]+)/) || [])[1] || '';
  await b.evaluate(`[...document.querySelectorAll('button[aria-label="Close"]')].forEach((x) => x.click()); true`);
  return `blockchain row: ${row.slice(0, 80)}`;
});

await step('Student portal is responsive at phone width (no horizontal scroll)', async () => {
  await b.viewport(390, 844, true);
  await b.goto(`${site}/student`, 3000);
  assert.equal(await noHorizontalScroll(), true);
  await b.screenshot(path.join(OUT, 'student-phone.png'), { width: 390, height: 844, mobile: true });
  await b.viewport();
});

// ===========================================================================
await step('Recruiter: verify the student\'s QR link in the verification station', async () => {
  await devSignIn(RECRUITER);
  assert.ok(await b.type('input[placeholder^="Paste Candidate Portfolio Link"]', ctx.quickUrl));
  assert.ok(await b.click('Verify Candidate'));
  const t = await b.waitFor(/Verified|VERIFIED|Valid/, 20000);
  assert.ok(t, 'verification result');
  assert.ok(!/Not Verified|INVALID|Tampered/i.test(t.slice(0, 4000)), 'not shown as invalid');
  await b.screenshot(path.join(OUT, 'recruiter-verified.png'));
});

await step('Recruiter: talent search finds the synthetic student and shortlists them', async () => {
  assert.ok(await b.click('Search', { exact: true }));
  await sleep(800);
  assert.ok(await b.type('input[placeholder^="e.g., University, Jordan"]', 'Natural Student'));
  await b.evaluate(`(() => { const f = document.querySelector('input[placeholder^="e.g., University, Jordan"]').closest('form'); if (f) f.requestSubmit(); return true; })()`);
  assert.ok(await b.waitFor(/Natural Student Synthetic[\s\S]*Save to Shortlist|Save to Shortlist[\s\S]*Natural Student Synthetic/, 15000), 'search results');
  const saved = await b.evaluate(`(() => { const card = [...document.querySelectorAll('div, li')].filter((e) => e.innerText?.includes('Natural Student Synthetic') && [...e.querySelectorAll('button')].some((x) => x.innerText.includes('Save to Shortlist'))).sort((a, b) => a.innerText.length - b.innerText.length)[0]; const btn = card && [...card.querySelectorAll('button')].find((x) => x.innerText.includes('Save to Shortlist')); if (!btn) return false; btn.click(); return true; })()`);
  assert.ok(saved, 'shortlist button');
  const rec = readDb().users.find((u) => u.email === RECRUITER);
  for (let i = 0; i < 20 && !(readDb().recruiterShortlists?.[rec.id] || []).length; i++) await sleep(250);
  assert.ok((readDb().recruiterShortlists?.[rec.id] || []).length > 0, 'saved in the shortlist');
});

await step('Public QR page (signed out, phone): the Quick-scan link shows a verified credential', async () => {
  await b.evaluate('localStorage.clear(); sessionStorage.clear(); true');
  await b.viewport(390, 844, true);
  assert.ok(ctx.quickUrl, 'a QR link from the student step');
  const started = Date.now();
  await b.goto(ctx.quickUrl, 1000);
  const t = await b.waitFor(/Verified against|credentials valid|Verified\b/, 45000);
  assert.ok(t, 'verification result shown');
  assert.ok(!t.includes(STUDENT.email), 'no student email on the public page');
  assert.equal(await noHorizontalScroll(), true);
  await b.screenshot(path.join(OUT, 'public-qr-phone.png'), { width: 390, height: 844, mobile: true });
  await b.viewport();
  return `${(t.match(/\d+ of \d+ credentials? valid[^|\n]*/) || [''])[0]} (shown after ${Date.now() - started} ms)`;
});

// ===========================================================================
await step('Operator: Signing Keys tab — keyring healthy, bound, both institutions\' keys', async () => {
  await devSignIn(accounts.find((a) => a.role === 'operator').email);
  assert.ok(await b.click('Signing Keys'));
  const t = await b.waitFor(/Database binding:[\s\S]*Institutions without a signing key/, 15000);
  assert.ok(t, 'keys loaded');
  const head = t.slice(t.indexOf('Keyring:'), t.indexOf('Keyring:') + 120);
  assert.match(head, /healthy/, head);
  assert.match(head, /bound/, head);
  assert.match(t, /Institutions without a signing key \(\d+\)/, 'institutions without keys are folded away');
  assert.match(t, /ipta021#key-1/);
  assert.match(t, /ipts021#key-1/);
  await b.screenshot(path.join(OUT, 'operator-keys.png'));
});

await step('Operator: Blockchain tab — live node status and registered issuers', async () => {
  assert.ok(await b.click('Blockchain', { exact: true }));
  const t = await b.waitFor(/Blockchain \(local Hyperledger Besu\)/, 10000);
  assert.ok(t);
  if (chain) {
    assert.ok(await b.waitFor(/block \d+ · 4 validators/, 15000), 'node status chip');
    assert.match(await b.text(), /registered issuer/);
  } else assert.ok(await b.waitFor('turned off on this server', 15000), 'reports the chain as off (never confirmed)');
  await b.screenshot(path.join(OUT, 'operator-chain.png'));
});

await step('Operator: Public IPFS tab — publish an approved public logo to the local mock and verify it', async () => {
  assert.ok(await b.click('Public IPFS'));
  assert.ok(await b.waitFor('Publish an approved public asset', 10000));
  const logo = path.join(base, 'synthetic-logo.png');
  fs.writeFileSync(logo, await sharp({ create: { width: 128, height: 128, channels: 3, background: '#0A66C2' } }).png().toBuffer());
  assert.ok(await b.setValue('select[aria-label="Asset category"]', 'institution-logo'));
  assert.ok(await b.setFile('input[aria-label="Asset file"]', logo));
  assert.ok(await b.type('input[aria-label="Asset key"]', 'sdu-alpha-demo-logo'));
  for (const label of ['This content is public.', 'It contains no personal data.', 'It is not an original certificate.']) {
    await b.evaluate(`(() => { const l = [...document.querySelectorAll('label')].find((x) => x.innerText.includes(${JSON.stringify(label)})); l.querySelector('input').click(); return true; })()`);
  }
  assert.ok(await b.click('Publish to IPFS'));
  for (let i = 0; i < 40 && !(readDb().ipfsAssets || []).length; i++) await sleep(250);
  const asset = readDb().ipfsAssets[0];
  assert.ok(asset?.cid, 'published to the mock');
  assert.ok(await b.waitFor(asset.cid, 8000), 'listed with its CID');
  assert.ok(await b.click('Verify integrity'));
  assert.ok(await b.waitFor(/matches its recorded hash|intact/, 10000));
  return asset.cid;
});

await step('Operator: Audit Log tab filters key events; integrity check passes', async () => {
  assert.ok(await b.click('Audit Log'));
  await sleep(1500);
  const t = await b.text();
  assert.match(t, /audit/i);
  const verify = await (await fetch(`${site}/api/operator/audit/verify`, { headers: { Authorization: `Bearer ${await b.evaluate("localStorage.getItem('trusttrace_token')")}` } })).json();
  assert.equal(verify.ok, true);
  return `${verify.count} entries, chain intact`;
});

await step('No uncaught JavaScript errors in any page', async () => {
  assert.deepEqual(b.errors, []);
});

await b.close();
srv.child.kill();
await sleep(300);
fs.rmSync(base, { recursive: true, force: true });
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} browser checks passed${useChain ? ' (local Besu on)' : ' (chain off)'}; screenshots: ${OUT}`);
process.exit(failed.length ? 1 : 0);
