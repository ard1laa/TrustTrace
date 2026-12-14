#!/usr/bin/env node
// Stage 5 migration for a JSON data store — run on a verified COPY.
// Never runs automatically; the server never calls it.
//
//   node scripts/migrate-stage5.mjs --data-dir <folder>                 dry run (default; writes nothing)
//   node scripts/migrate-stage5.mjs --data-dir <folder> --apply         migrate (wallet cleanup + DIDs)
//   node scripts/migrate-stage5.mjs --data-dir <folder> --apply --reissue
//                                    also reissue issued legacy credentials as Credential v2
//                                    (needs the keyring encryption key; test copies only for now).
//                                    Signing never creates keys: credentials of institutions without
//                                    a signing key are skipped unless --init-keys is also given, which
//                                    sets those keys up on purpose (recorded in the audit log).
//   node scripts/migrate-stage5.mjs --data-dir <folder> --rollback <backup file>
//
// The store must already have the Stage 2 migration (scripts/migrate-stage2.mjs).
// --apply first copies the data file to <file>.backup-<time>-before-stage5.json
// (and the keyring file, when reissuing), runs every check in memory, and
// writes only if all pass. The output never contains secrets or key material.
// It refuses the project's live data folder (server/data).
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const out = (obj) => console.log(JSON.stringify(obj, null, 2));
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

const dataDir = value('--data-dir');
if (!dataDir) {
  console.error('Usage: node scripts/migrate-stage5.mjs --data-dir <folder> [--apply [--reissue [--init-keys]] | --rollback <backup>]');
  process.exit(2);
}
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.resolve(dataDir);
if (target === path.join(ROOT, 'server', 'data')) {
  console.error('Refusing to run on the live data folder (server/data). Copy it, verify the copy, and run on the copy. (Stage 5 does not migrate the real database.)');
  process.exit(3);
}
process.env.TRUSTTRACE_DATA_DIR = target;

const candidates = ['trusttrace_db.json', 'trusttrace-db.json'].map((f) => path.join(target, f)).filter((f) => fs.existsSync(f));
if (!candidates.length) {
  console.error(`No trusttrace_db.json or trusttrace-db.json in ${target}`);
  process.exit(4);
}
const file = candidates.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];

// ---------------------------------------------------------------- rollback
if (flag('--rollback')) {
  const backup = path.resolve(value('--rollback') || '');
  if (!fs.existsSync(backup) || !path.basename(backup).includes('before-stage5')) {
    console.error('Give the backup file written by --apply (…before-stage5.json).');
    process.exit(6);
  }
  fs.copyFileSync(backup, file);
  const keyringBackup = `${backup}.keyring`;
  const { keyringPath } = await import('../server/crypto/institutionKeys.js');
  let keyringRestored = false;
  if (fs.existsSync(keyringBackup)) {
    // The current keyring is set aside (never overwritten or deleted): it may
    // hold keys created after the migration.
    if (fs.existsSync(keyringPath())) fs.renameSync(keyringPath(), `${keyringPath()}.replaced-by-rollback-${Date.now()}`);
    fs.writeFileSync(keyringPath(), fs.readFileSync(keyringBackup), { mode: 0o600, flag: 'wx' });
    keyringRestored = true;
  } else if (fs.existsSync(`${backup}.keyring-absent`) && fs.existsSync(keyringPath())) {
    // There was no keyring before the migration: set the one it created aside (never deleted).
    fs.renameSync(keyringPath(), `${keyringPath()}.created-by-stage5-${Date.now()}`);
    keyringRestored = true;
  }
  out({ rolledBack: true, file: path.basename(file), identicalToBackup: sha(file) === sha(backup), keyringRestored });
  process.exit(sha(file) === sha(backup) ? 0 : 7);
}

// ---------------------------------------------------------------- migrate
const { prepareState } = await import('../server/db/adapter.js');
const { applyStage5Migration, findWalletSecrets } = await import('../server/services/stage5Migration.js');
const { createKeyring, keyringPath } = await import('../server/crypto/institutionKeys.js');

const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
const { state } = prepareState(raw);
if (!state.meta?.stage2Migration) {
  console.error('This store has not had the Stage 2 migration yet. Run scripts/migrate-stage2.mjs on the copy first.');
  process.exit(8);
}
if (state.meta?.stage5Migration) {
  out({ file: path.basename(file), note: 'Already migrated (Stage 5); nothing to do.', remainingWalletSecrets: findWalletSecrets(state.users).length });
  process.exit(0);
}

const reissue = flag('--reissue');
// The keyring as it was before this run (restored on failure or rollback).
const kp = keyringPath();
const keyringBefore = fs.existsSync(kp) ? fs.readFileSync(kp) : null;
let ring = null;
let scratch = null;
if (reissue) {
  if (flag('--apply')) ring = createKeyring(process.env);
  else {
    // Dry run: sign against a temporary copy, so no key is stored anywhere.
    scratch = fs.mkdtempSync(path.join((await import('os')).tmpdir(), 'tt-stage5-dryrun-'));
    if (keyringBefore) fs.writeFileSync(path.join(scratch, 'keys.json'), keyringBefore, { mode: 0o600 });
    ring = createKeyring({ ...process.env, KEYRING_PATH: path.join(scratch, 'keys.json') });
  }
}
const restoreKeyring = () => {
  if (!reissue || !flag('--apply')) return;
  // The keyring this run produced is set aside (never deleted), then the earlier one is put back.
  if (fs.existsSync(kp)) fs.renameSync(kp, `${kp}.unused-${Date.now()}`);
  if (keyringBefore) fs.writeFileSync(kp, keyringBefore, { mode: 0o600, flag: 'wx' });
};
const secretsBefore = findWalletSecrets(state.users).length;
const report = applyStage5Migration(state, { ring, reissue, initKeys: flag('--init-keys') });
const summary = {
  file: path.basename(file),
  mode: flag('--apply') ? 'apply' : 'dry-run',
  walletSecretFieldsFound: secretsBefore,
  ...report
};

if (!flag('--apply')) {
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  summary.written = false;
  summary.note = 'Dry run: nothing was written (and no keys were stored).';
  out(summary);
  process.exit(report.ok ? 0 : 5);
}
if (!report.ok) {
  restoreKeyring();
  summary.written = false;
  out(summary);
  console.error('Checks failed; nothing was written.');
  process.exit(5);
}
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backup = `${file}.backup-${stamp}-before-stage5.json`;
// Byte-identical copy of the original file.
fs.copyFileSync(file, backup);
if (reissue) {
  // The keyring as it was before this run is what a rollback restores.
  if (keyringBefore) fs.writeFileSync(`${backup}.keyring`, keyringBefore, { mode: 0o600 });
  else fs.writeFileSync(`${backup}.keyring-absent`, 'There was no keyring before this migration.\n');
}
const tmp = `${file}.tmp`;
fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
fs.renameSync(tmp, file);
summary.written = true;
summary.backup = path.basename(backup);
summary.keyring = reissue ? path.relative(target, keyringPath()) : null;
out(summary);
