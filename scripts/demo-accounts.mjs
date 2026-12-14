#!/usr/bin/env node
// Stage 18 — keeps only the three hidden pre-created accounts in the ISOLATED
// demo database (one Registrar, one Recruiter, one Platform Operator).
// Run through `node scripts/demo.mjs accounts-trim --yes` (which supplies the
// isolated environment); refuses to run outside local-only mode.
//
// - Backs up the demo database and demo-accounts.json first (never overwrites).
// - Removes only pre-created SYNTHETIC accounts (*.stage9c-demo.test and the
//   two built-in fresh-install demo accounts). Any other account is kept.
// - Keeps institutions, keys, keyring, credentials, share links and the audit
//   log (each removal is appended to the audit log).
// - The kept accounts are marked isDemo: listed and usable only in Developer Mode.
import fs from 'fs';
import path from 'path';
import { db, localOnlyMode, databaseConfig } from '../server/db/adapter.js';
import { appendAudit } from '../server/services/audit.js';

const ORIGINAL_KEEP = ['registrar@alpha.stage9c-demo.test', 'recruiter@hiring.stage9c-demo.test', 'operator@stage9c-demo.test'];

import { REBRAND } from './demo-brand.mjs';
const BUILT_IN_DEMO_IDS = new Set(['demo-recruiter-global', 'demo-admin-registrar']);
const synthetic = (u) => BUILT_IN_DEMO_IDS.has(u.id) || /@([a-z0-9-]+\.)*stage9c-demo\.test$/.test(String(u.email || ''));

const [command] = process.argv.slice(2);
const root = process.argv[process.argv.indexOf('--root') + 1];
if (!['trim', 'rebrand'].includes(command) || !root) {
  console.error('Usage: node scripts/demo.mjs accounts-trim --yes | accounts-rebrand --yes');
  process.exit(2);
}
if (!localOnlyMode()) {
  console.error('Refusing: this only runs in the isolated local demo (TRUSTTRACE_LOCAL_ONLY=true).');
  process.exit(2);
}

await db.init();
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backups = path.join(root, 'backups');
fs.mkdirSync(backups, { recursive: true, mode: 0o700 });
const backupOnce = (file, label) => {
  if (!fs.existsSync(file)) return null;
  const to = path.join(backups, `${path.basename(file, '.json')}.before-${label}-${stamp}.json`);
  fs.copyFileSync(file, to, fs.constants.COPYFILE_EXCL); // never overwrites a backup
  fs.chmodSync(to, 0o600);
  return to;
};
const dbFile = databaseConfig().jsonPath;
const accountsFile = path.join(root, 'demo-accounts.json');
const institutionsFile = path.join(root, 'demo-institutions.json');
const oldAccounts = fs.existsSync(accountsFile) ? JSON.parse(fs.readFileSync(accountsFile, 'utf8')).accounts || [] : [];
const writePrivateJson = (file, value) => {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
};
const accountsNote = 'SYNTHETIC hidden demo accounts — usable only through Developer Mode (tap the version label seven times, enter the developer key). Keep this file private (mode 600); never copy it into the project. Reset a password from Developer Mode if needed.';

if (command === 'rebrand') {
  const dbBackup = backupOnce(dbFile, 'rebrand');
  for (const f of [accountsFile, institutionsFile]) backupOnce(f, 'rebrand');
  const instFile = JSON.parse(fs.readFileSync(institutionsFile, 'utf8'));
  const users = db.state.users;
  const actor = { id: 'cli:demo-accounts', role: 'operator-cli' };
  // Check everything first, then change.
  const plan = REBRAND.accounts.map((a) => ({ a, user: users.find((u) => u.email === a.email) || users.find((u) => a.from.includes(u.email)) }));
  const missing = plan.filter((x) => !x.user).map((x) => x.a.email);
  if (missing.length) {
    console.error(`Refusing: no existing demo account for ${missing.join(', ')}. Nothing was changed.`);
    process.exit(3);
  }
  for (const { a, user } of plan) {
    const clash = users.find((u) => u.email === a.email && u.id !== user.id);
    if (clash) {
      console.error(`Refusing: ${a.email} is already used by another account. Nothing was changed.`);
      process.exit(3);
    }
    if (user.role !== a.role) {
      console.error(`Refusing: ${user.email} is a ${user.role}, expected ${a.role}. Nothing was changed.`);
      process.exit(3);
    }
  }
  // 1. Institutions (display name and acronym). Credentials already signed keep
  //    the name they were signed with: changing it would break their signatures.
  const renamedInstitutions = [];
  for (const [key, change] of Object.entries(REBRAND.institutions)) {
    const ref = instFile.institutions[key];
    const inst = ref && db.state.institutions.find((i) => i.id === ref.id);
    if (!inst) continue;
    const oldName = inst.name;
    if (oldName !== change.name || inst.acronym !== change.acronym) {
      Object.assign(inst, change);
      for (const u of users.filter((x) => x.institutionId === inst.id)) {
        u.university = change.name;
        if (typeof u.headline === 'string') u.headline = u.headline.split(oldName).join(change.name);
      }
      for (const pr of db.state.pendingRegistrations || []) if (pr.institutionId === inst.id && pr.university) pr.university = change.name;
      appendAudit(db.state, { actor, action: 'institution.renamed_demo', institutionId: inst.id, target: { type: 'institution', id: inst.id }, reason: 'Demo rebrand (display name only; signed credentials keep the name they were signed with)', details: { from: oldName, to: change.name } });
      renamedInstitutions.push(`${oldName} → ${change.name}`);
    }
    Object.assign(ref, change);
  }
  // 2. The four hidden demo accounts.
  const changedAccounts = [];
  for (const { a, user } of plan) {
    const before = { email: user.email, name: user.name };
    user.name = a.name;
    if (a.companyName) {
      user.companyName = a.companyName;
      user.headline = `${user.jobTitle || 'Talent Acquisition'} at ${a.companyName}`;
    }
    if (a.role === 'admin') {
      const inst = db.state.institutions.find((i) => i.id === user.institutionId);
      if (inst) user.headline = `${user.departmentRole || 'Office of the Registrar'} — ${inst.name}`;
    }
    if (user.email !== a.email) {
      user.email = a.email;
      user.sessions = []; // signed out everywhere: the sign-in address changed
    }
    user.isDemo = true;
    if (before.email !== user.email || before.name !== user.name) {
      appendAudit(db.state, { actor, action: 'account.demo_renamed', institutionId: user.institutionId || null, target: { type: 'user', id: user.id }, reason: 'Demo rebrand', details: { role: user.role, fromEmail: before.email, toEmail: user.email } });
      changedAccounts.push(`${user.role}: ${before.email} → ${user.email}`);
    }
  }
  await db.save(['users', 'institutions', 'pendingRegistrations'], { notify: false });
  writePrivateJson(institutionsFile, instFile);
  // 3. The accounts file (passwords carried over; a new account's comes from the caller).
  writePrivateJson(accountsFile, {
    note: accountsNote,
    accounts: plan.map(({ a, user }) => {
      const old = oldAccounts.find((o) => o.email === a.email || a.from.includes(o.email));
      const password = old?.password || (a.from.includes(process.env.TT_NEW_ACCOUNT_EMAIL || '-') ? process.env.TT_NEW_ACCOUNT_PASSWORD : null) || null;
      return { role: a.role === 'admin' ? 'registrar' : a.role, name: user.name, email: user.email, password, institution: user.role === 'admin' ? user.university : null };
    })
  });
  console.log(JSON.stringify({ backup: dbBackup, renamedInstitutions, changedAccounts, accounts: plan.map(({ user }) => `${user.role}: ${user.name} <${user.email}>`) }, null, 2));
  process.exit(0);
}

// --- trim (Stage 18) ---
// Keep the original three, their renamed addresses (Stage 21 rebrand) and any
// other hidden account made in Developer Mode — never the two built-in
// fresh-install demo accounts.
const KEEP = [...new Set([
  ...ORIGINAL_KEEP,
  ...REBRAND.accounts.map((a) => a.email),
  ...db.state.users.filter((u) => u.isDemo && !BUILT_IN_DEMO_IDS.has(u.id)).map((u) => u.email)
])];
const dbBackup = path.join(backups, `trusttrace_db.before-accounts-trim-${stamp}.json`);
fs.copyFileSync(dbFile, dbBackup, fs.constants.COPYFILE_EXCL);
fs.chmodSync(dbBackup, 0o600);
if (fs.existsSync(accountsFile)) {
  const accBackup = path.join(backups, `demo-accounts.before-accounts-trim-${stamp}.json`);
  fs.copyFileSync(accountsFile, accBackup, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(accBackup, 0o600);
}

const users = db.state.users;
const present = KEEP.filter((e) => users.some((u) => u.email === e));
if (!['recruiter', 'admin', 'operator'].every((role) => users.some((u) => u.role === role && present.includes(u.email)))) {
  console.error('Refusing: the hidden Registrar, Recruiter and Operator accounts to keep are not all present. Nothing was changed.');
  process.exit(3);
}
const removed = users.filter((u) => !KEEP.includes(u.email) && synthetic(u));
const keptOther = users.filter((u) => !KEEP.includes(u.email) && !synthetic(u));
const removedIds = new Set(removed.map((u) => u.id));

db.state.users = users.filter((u) => !removedIds.has(u.id));
for (const u of db.state.users) if (KEEP.includes(u.email)) u.isDemo = true;
for (const id of removedIds) delete db.state.recruiterShortlists[id];
for (const [rid, list] of Object.entries(db.state.recruiterShortlists)) db.state.recruiterShortlists[rid] = (list || []).filter((e) => !removedIds.has(e.studentUserId));
db.state.pendingRegistrations = (db.state.pendingRegistrations || []).filter((p) => !removed.some((u) => u.email === p.email));
for (const u of removed) {
  appendAudit(db.state, {
    actor: { id: 'cli:demo-accounts', role: 'operator-cli' },
    action: 'account.removed_demo',
    institutionId: u.institutionId || null,
    target: { type: 'user', id: u.id },
    reason: 'Stage 18: only three hidden demo accounts are kept in the isolated demo',
    details: { role: u.role, credentialsKept: db.state.credentials.filter((c) => c.studentUserId === u.id).length }
  });
}
await db.save(['users'], { notify: false });

// The accounts file now lists the three kept accounts (mode 600).
const kept = db.state.users.filter((u) => KEEP.includes(u.email));
const next = {
  note: 'SYNTHETIC hidden demo accounts (Stage 18) — usable only through Developer Mode (tap the version label seven times, enter the developer key). Keep this file private (mode 600); never copy it into the project. Reset a password from Developer Mode if needed.',
  accounts: kept.map((u) => {
    const old = oldAccounts.find((a) => a.email === u.email);
    return { role: u.role === 'admin' ? 'registrar' : u.role, name: u.name, email: u.email, password: old?.password || null, institution: u.university || null };
  })
};
const tmp = `${accountsFile}.tmp-${process.pid}`;
fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
fs.renameSync(tmp, accountsFile);
fs.chmodSync(accountsFile, 0o600);

console.log(JSON.stringify({
  backup: dbBackup,
  kept: kept.map((u) => `${u.role}: ${u.email}`),
  removed: removed.map((u) => `${u.role}: ${u.email}`),
  keptOtherAccounts: keptOther.map((u) => `${u.role}: ${u.email}`),
  credentialsKept: db.state.credentials.length
}, null, 2));
process.exit(0);
