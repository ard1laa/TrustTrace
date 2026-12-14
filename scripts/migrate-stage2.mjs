#!/usr/bin/env node
// Stage 2 migration for a JSON data store — run on a verified COPY first.
//
//   node scripts/migrate-stage2.mjs --data-dir <folder>            dry run (default)
//   node scripts/migrate-stage2.mjs --data-dir <folder> --apply    migrate
//
// <folder> holds trusttrace_db.json (or the older trusttrace-db.json). The
// script applies, in memory, the Stage 1A institution-registry migration the
// server would run on load, then the Stage 2 migration; checks that no user,
// credential, institution link, state, hash or signature changed; checks the
// audit chain; and only with --apply writes the result — after copying the
// original to <file>.backup-<time>-before-stage2.json.
//
// Rollback: stop the server, copy the backup file back over the data file.
//
// It refuses to touch the project's live data folder (server/data) unless
// --allow-live-data is given, which should only follow a reviewed plan.
// MongoDB deployments: see docs/STAGE2.md (export → migrate copy → import).
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const dataDir = value('--data-dir');
if (!dataDir) {
  console.error('Usage: node scripts/migrate-stage2.mjs --data-dir <folder> [--apply]');
  process.exit(2);
}
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.resolve(dataDir);
if (target === path.join(ROOT, 'server', 'data') && !flag('--allow-live-data')) {
  console.error('Refusing to run on the live data folder (server/data). Copy it, verify the copy, and run on the copy.');
  process.exit(3);
}

// The adapter reads its data folder from the environment at import time; point
// it at the target so nothing else is ever opened.
process.env.TRUSTTRACE_DATA_DIR = target;
const { prepareState } = await import('../server/db/adapter.js');
const { applyStage2Migration, stage2Report, integritySnapshot, compareSnapshots } = await import('../server/services/stage2Migration.js');

const candidates = ['trusttrace_db.json', 'trusttrace-db.json'].map((f) => path.join(target, f)).filter((f) => fs.existsSync(f));
if (!candidates.length) {
  console.error(`No trusttrace_db.json or trusttrace-db.json in ${target}`);
  process.exit(4);
}
const file = candidates.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
const original = JSON.parse(JSON.stringify(raw));

const { state, migrated: stage1aApplied } = prepareState(raw);
// The Stage 1A step may only add the registry and fill in institutionId where
// the free-text university matched exactly; anything else is unexpected.
const before = integritySnapshot(original);
const loaded = integritySnapshot(state);
const unexpected = [];
let exactLinks = 0;
// What the server's loader has always normalised on every start (see
// withDefaults in server/db/adapter.js): accounts from before verification
// existed count as verified, and emails are stored lower-case.
let loadNormalisations = 0;
const normalised = (b, a) => {
  const x = { ...b };
  if (!x.accountStatus && a.accountStatus === 'verified') {
    x.accountStatus = 'verified';
    loadNormalisations += 1;
  }
  if (x.email && a.email && x.email !== a.email && x.email.toLowerCase() === a.email) {
    x.email = a.email;
    loadNormalisations += 1;
  }
  return x;
};
for (const key of ['users', 'credentials']) {
  if (before[key].length !== loaded[key].length) unexpected.push(`${key}: count changed`);
  const byId = new Map(loaded[key].map((x) => [x.id, x]));
  for (const b of before[key]) {
    const a = byId.get(b.id);
    if (!a) {
      unexpected.push(`${key}: ${b.id} missing`);
      continue;
    }
    if (!b.institutionId && a.institutionId) exactLinks += 1;
    else if (b.institutionId !== a.institutionId) unexpected.push(`${key}: ${b.id} institution changed`);
    const expected = key === 'users' ? normalised(b, a) : b;
    if (JSON.stringify({ ...a, institutionId: null }) !== JSON.stringify({ ...expected, institutionId: null })) unexpected.push(`${key}: ${b.id} changed`);
  }
}

const result = applyStage2Migration(state);
const summary = {
  file: path.basename(file),
  mode: flag('--apply') ? 'apply' : 'dry-run',
  stage1aRegistryMigrationApplied: stage1aApplied,
  stage1aExactInstitutionLinks: exactLinks,
  stage1aOtherChanges: unexpected,
  loadNormalisations,
  stage2: {
    reviewsAdded: result.reviewsAdded,
    historiesAdded: result.historiesAdded,
    integrityProblems: result.integrityProblems,
    auditChain: result.auditChain
  },
  report: {
    users: result.after.users,
    credentials: result.after.credentials,
    institutions: result.after.institutions,
    duplicateStudentIdGroups: result.after.duplicateStudentIdsInOneInstitution.length,
    studentsWithoutInstitution: result.after.studentsWithoutInstitution.length,
    credentialsWithoutInstitution: result.after.credentialsWithoutInstitution.length,
    auditEntries: result.after.auditEntries
  }
};
const ok =
  summary.stage1aOtherChanges.length === 0 &&
  result.integrityProblems.length === 0 &&
  result.auditChain.ok &&
  result.after.users === original.users.length &&
  result.after.credentials === original.credentials.length;
summary.ok = ok;

if (flag('--apply')) {
  if (!ok) {
    console.log(JSON.stringify(summary, null, 2));
    console.error('Checks failed; nothing was written.');
    process.exit(5);
  }
  if (!result.changed && !stage1aApplied) {
    summary.written = false;
    summary.note = 'Already migrated; nothing to write.';
    console.log(JSON.stringify(summary, null, 2));
    process.exit(0);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = `${file}.backup-${stamp}-before-stage2.json`;
  fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, file);
  // Re-read what was written and check it again.
  const reread = JSON.parse(fs.readFileSync(file, 'utf8'));
  const again = stage2Report(reread);
  summary.backup = path.basename(backup);
  summary.rereadOk = again.users === original.users.length && again.credentials === original.credentials.length && again.alreadyMigrated;
}
console.log(JSON.stringify(summary, null, 2));
process.exit(ok ? 0 : 1);
