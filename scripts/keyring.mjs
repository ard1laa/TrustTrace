#!/usr/bin/env node
// Institution keyring tool (Stage 5; Stage 9B). Never prints private keys or
// the keyring encryption key (KEK).
//
//   npm run keyring -- status
//       Keyring location, configuration and health (checks the KEK against every
//       entry), public key ids only. Changes nothing. Exit code 0 = usable.
//   npm run keyring -- init-dev [--out <file>]
//       DEVELOPMENT ONLY: creates a random 32-byte KEK file OUTSIDE the project
//       (default ~/.trusttrace/dev-keyring.key, folder 700, file 600) and prints
//       the .env line to add. Never overwrites an existing file.
//   npm run keyring -- init-institution --institution <code|id> --reason "<text>" --yes
//   npm run keyring -- init-institution --all-active --reason "<text>" --yes   (not in production)
//       Explicit one-time set-up of institution signing keys, recorded in the
//       audit log. Uses the same database as the server (MONGODB_URI if set,
//       otherwise the local JSON store / TRUSTTRACE_DATA_DIR). Stop the server first.
//   npm run keyring -- binding
//       Stage 9C, read-only: whether the keyring belongs to this database
//       (database identity check). Exit code 0 = usable, 3 = refused.
//   npm run keyring -- bind --reason "<text>" --yes
//       Stage 9C: binds an older (unbound) keyring to this database after
//       checking every key belongs to an institution in it. Never re-binds a
//       keyring that belongs to another database. Stop the server first.
//   npm run keyring -- bind --new-keyring --reason "<text>" --yes
//       Stage 11: adopts the configured keyring as THIS database's keyring when
//       the database already uses another one (only after that one is truly
//       lost). Audited as keyring.replaced. Keys of the old keyring stay in the
//       registry for verification; their private halves are gone.
//   npm run keyring -- reencrypt
//       Re-encrypts every private key under the current KEK (old KEK in
//       KEYRING_PREVIOUS_KEYS). Every entry must decrypt first.
//   npm run keyring -- backup --out <file>
//       Copies the (encrypted) keyring to a NEW file outside the project
//       (mode 600; never overwrites). Back up the KEK separately.
//   npm run keyring -- restore --from <file> [--replace]
//       Puts a backup in place after checking it decrypts with the configured
//       KEK. Refuses when a keyring exists unless --replace (the current file is
//       then kept as <file>.replaced-<time>). Stop the server first.
//
// Rotating an institution's key or marking one compromised: Platform Operator
// API (POST /api/operator/institutions/:id/keys/rotate, /api/operator/keys/compromised).
import 'dotenv/config';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createKeyring, keyringConfigProblems, keyringPath, forbiddenSecretFolders, isInside, PROJECT_ROOT, SigningKeyError } from '../server/crypto/institutionKeys.js';
import { bindingFrom, assertKeyringBinding, ensureDatabaseId, bindingConsistencyProblems, databaseIdOf, keyringIdOf, keyringBehindRegistry, recordKeyringId } from '../server/crypto/keyringBinding.js';

// The same database the server uses (local-only mode refuses MongoDB).
async function openDatabase() {
  const { db } = await import('../server/db/adapter.js');
  await db.init();
  return db;
}

const [command, ...rest] = process.argv.slice(2);
const value = (name) => {
  const i = rest.indexOf(name);
  return i >= 0 ? rest[i + 1] : null;
};
const has = (name) => rest.includes(name);
const shown = (p) => (isInside(p, PROJECT_ROOT) ? path.relative(PROJECT_ROOT, p) || '.' : p);
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const fail = (message, code = 2) => {
  console.error(message);
  process.exit(code);
};
const isProduction = process.env.NODE_ENV === 'production';

// Writes a new file with mode 600, refusing to overwrite anything.
function writeNewSecretFile(dest, bytes) {
  const fd = fs.openSync(dest, 'wx', 0o600);
  try {
    fs.writeSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// A destination for a secret file must be outside the project and the data/keyring folders.
function secretDestinationProblem(dest) {
  for (const { dir, label } of forbiddenSecretFolders(process.env)) {
    if (isInside(dest, dir)) return `Refusing to write it inside ${label}. Choose a private folder outside the project (for example ~/TrustTrace_Keyring_Backups/).`;
  }
  return null;
}

async function main() {
  switch (command) {
    case 'status': {
      const s = createKeyring(process.env).status();
      console.log(JSON.stringify({
        keyring: shown(keyringPath()),
        state: s.state,
        healthy: s.healthy,
        configured: s.configured,
        kekSource: s.kekSource,
        issuingDisabled: s.issuingDisabled,
        fileExists: s.fileExists,
        keyCount: s.keyCount,
        boundToDatabase: s.databaseId,
        errorCode: s.errorCode,
        message: s.message,
        problems: s.problems,
        failedKeyIds: s.failedKeyIds,
        keys: s.keys.map((k) => ({ keyId: k.keyId, institutionId: k.institutionId, status: k.status, createdAt: k.createdAt, retiredAt: k.retiredAt, compromisedAt: k.compromisedAt }))
      }, null, 2));
      process.exit(s.healthy ? 0 : s.state === 'kek-missing' || s.state === 'kek-rejected' ? 2 : 3);
      break;
    }

    case 'init-dev': {
      if (isProduction) fail('init-dev is for development only. In production, supply the keyring encryption key from a secret store (KEYRING_ENCRYPTION_KEY_FILE pointing to a mounted secret).');
      const file = path.resolve(value('--out') || path.join(os.homedir(), '.trusttrace', 'dev-keyring.key'));
      const problem = secretDestinationProblem(file);
      if (problem) fail(problem);
      if (fs.existsSync(file)) {
        console.log(`A key file already exists: ${file} (not overwritten).`);
      } else {
        const dir = path.dirname(file);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeNewSecretFile(file, crypto.randomBytes(32).toString('base64'));
        console.log(`Created ${file} (32 random bytes, mode 600; the key is not printed).`);
      }
      console.log('Add this line to your .env (development only), then restart the server:');
      console.log(`  KEYRING_ENCRYPTION_KEY_FILE=${file}`);
      console.log('Back this file up separately from the keyring (e.g. in a password manager). Without it the keyring cannot be used.');
      break;
    }

    case 'init-institution': {
      const reason = String(value('--reason') || '').trim();
      const wanted = String(value('--institution') || '').split(',').map((s) => s.trim()).filter(Boolean);
      const all = has('--all-active');
      if (reason.length < 3) fail('Give the reason with --reason "<text>" (it is recorded in the audit log).');
      if (!all && !wanted.length) fail('Name the institution with --institution <code or id> (or --all-active in development).');
      if (all && isProduction) fail('--all-active is refused in production: set up each institution on purpose.');
      if (!has('--yes')) fail('This creates signing keys and writes the database. Stop the server first, then re-run with --yes.');
      const ring = createKeyring(process.env);
      const pre = ring.status();
      if (!pre.healthy) fail(`The keyring is not usable (${pre.state}${pre.errorCode ? `, ${pre.errorCode}` : ''}). Nothing was changed.`, 3);
      const db = await openDatabase();
      const { syncInstitutionKeys } = await import('../server/crypto/credentialV2.js');
      const { appendAudit } = await import('../server/services/audit.js');
      // Stage 9C: the keyring must belong to this database. A new keyring is
      // stamped with the database's identity (saved to the database first).
      const binding = assertKeyringBinding(ring, db.state);
      let databaseId = binding.state === 'bound' ? binding.databaseId : null;
      if (binding.state === 'new-keyring' && !ring.issuingDisabled) {
        const ensured = ensureDatabaseId(db.state);
        databaseId = ensured.databaseId;
        if (ensured.created) await db.save(['registry'], { notify: false });
      }
      const institutions = db.state.institutions || [];
      const targets = all
        ? institutions.filter((i) => (i.status || 'active') === 'active')
        : wanted.map((w) => institutions.find((i) => i.id === w || String(i.code || '').toLowerCase() === w.toLowerCase()) || { missing: w });
      const result = { database: db.mode === 'mongodb' ? 'MongoDB (MONGODB_URI)' : 'local JSON store', binding: databaseId ? 'bound' : binding.state, initialized: [], skipped: [] };
      for (const inst of targets) {
        if (inst.missing) {
          result.skipped.push({ institution: inst.missing, reason: 'not found' });
          continue;
        }
        if (keyringBehindRegistry(ring, db.state, inst.id).length) {
          result.skipped.push({ institution: inst.code || inst.id, reason: 'KEYRING_BEHIND_REGISTRY' });
          continue;
        }
        try {
          const entry = ring.initializeKey(inst, { databaseId });
          appendAudit(db.state, { actor: { id: 'cli:keyring', role: 'operator-cli' }, action: 'institution_key.initialized', institutionId: inst.id, target: { type: 'signing_key', id: entry.keyId }, reason, details: { issuerDid: entry.issuerDid, version: entry.version, via: 'cli' } });
          result.initialized.push(entry.keyId);
        } catch (err) {
          if (!(err instanceof SigningKeyError) || !['KEY_ALREADY_ACTIVE', 'INSTITUTION_INACTIVE', 'NO_ISSUING_INSTITUTION'].includes(err.code)) throw err;
          result.skipped.push({ institution: inst.code || inst.id, reason: err.code });
        }
      }
      recordKeyringId(db.state, ring.header());
      syncInstitutionKeys(db.state, ring);
      await db.save(['registry'], { notify: false });
      console.log(JSON.stringify(result, null, 2));
      break;
    }

    case 'binding': {
      const ring = createKeyring(process.env);
      const db = await openDatabase();
      let header;
      try {
        header = ring.header();
      } catch (err) {
        fail(`The keyring can't be read (${err.code || 'error'}): ${err.message}`, 3);
      }
      const b = bindingFrom(header, db.state);
      console.log(JSON.stringify({ keyring: shown(keyringPath()), state: b.state, usable: b.usable, keyringDatabaseId: b.keyringDatabaseId, databaseId: b.databaseId, keyringId: b.keyringId, databaseKeyringId: b.databaseKeyringId, keyCount: header.keyCount, message: b.message }, null, 2));
      process.exit(b.usable ? 0 : 3);
      break;
    }

    case 'bind': {
      const reason = String(value('--reason') || '').trim();
      if (reason.length < 3) fail('Give the reason with --reason "<text>" (it is recorded in the audit log).');
      if (!has('--yes')) fail('This writes the keyring and the database. Stop the server first, then re-run with --yes.');
      const ring = createKeyring(process.env);
      const pre = ring.status();
      if (!pre.healthy) fail(`The keyring is not usable (${pre.state}${pre.errorCode ? `, ${pre.errorCode}` : ''}). Nothing was changed.`, 3);
      const db = await openDatabase();
      const header = ring.header();
      const before = bindingFrom(header, db.state);
      const adoptNew = has('--new-keyring');
      if (before.state === 'bound' && header.keyringId && keyringIdOf(db.state) === header.keyringId) {
        console.log(JSON.stringify({ state: 'bound', changed: false, databaseId: before.databaseId, keyringId: header.keyringId }, null, 2));
        break;
      }
      if (before.state === 'other-keyring' && !adoptNew) fail(`${before.message} Nothing was changed.`, 3);
      if (adoptNew && before.state !== 'other-keyring') fail('--new-keyring is only for a database that already uses a different keyring. Nothing was changed.', 3);
      const problems = bindingConsistencyProblems(ring, db.state);
      if (problems.length) fail(`Refusing to bind: this keyring does not belong to this database (${problems.slice(0, 3).join('; ')}). Nothing was changed.`, 3);
      // The database keeps (or adopts) one identity; it is written first.
      const { databaseId, created } = ensureDatabaseId(db.state, header.databaseId);
      if (created) await db.save(['registry'], { notify: false });
      const previousKeyringId = keyringIdOf(db.state);
      const { changed } = ring.bindDatabase(databaseId);
      const after = ring.header();
      // Stage 11: the database records which keyring it uses.
      if (adoptNew) db.state.meta.keyringId = after.keyringId;
      else recordKeyringId(db.state, after);
      const { appendAudit } = await import('../server/services/audit.js');
      appendAudit(db.state, { actor: { id: 'cli:keyring', role: 'operator-cli' }, action: adoptNew ? 'keyring.replaced' : 'keyring.bound', institutionId: null, target: { type: 'keyring', id: after.keyringId }, reason, details: { previousState: before.state, previousKeyringId, keyCount: header.keyCount, keyringUpdated: changed, databaseIdCreated: created } });
      await db.save(['registry'], { notify: false });
      console.log(JSON.stringify({ state: 'bound', changed: true, previousState: before.state, databaseId, keyringId: after.keyringId }, null, 2));
      break;
    }

    case 'reencrypt': {
      const ring = createKeyring(process.env);
      if (!ring.available) fail(keyringConfigProblems().join('\n'));
      console.log(`Re-encrypted ${ring.reencryptAll()} key(s) under the current keyring key. Update your keyring backup, then remove the old key from KEYRING_PREVIOUS_KEYS.`);
      break;
    }

    case 'backup': {
      const out = value('--out');
      if (!out) fail('Usage: npm run keyring -- backup --out <new file outside the project>');
      const dest = path.resolve(out);
      const problem = secretDestinationProblem(dest);
      if (problem) fail(problem);
      if (fs.existsSync(dest)) fail(`${dest} already exists. Nothing was overwritten; choose a new file name.`);
      const kekFile = String(process.env.KEYRING_ENCRYPTION_KEY_FILE || '').trim();
      if (kekFile && path.dirname(path.resolve(kekFile)) === path.dirname(dest)) fail('Refusing to put the keyring backup next to the keyring encryption key file. Keep them in different places.');
      const bytes = createKeyring(process.env).snapshotBytes();
      writeNewSecretFile(dest, bytes);
      if (sha256(fs.readFileSync(dest)) !== sha256(bytes)) fail('The backup could not be verified after writing.', 4);
      console.log(`Copied the encrypted keyring to ${dest} (mode 600, sha256 ${sha256(bytes).slice(0, 16)}…, verified). It is useless without the keyring encryption key — back that up separately, never next to this file.`);
      break;
    }

    case 'restore': {
      const from = value('--from');
      if (!from) fail('Usage: npm run keyring -- restore --from <backup file> [--replace]   (stop the server first)');
      const source = path.resolve(from);
      if (!fs.existsSync(source)) fail(`${source} does not exist.`);
      // The backup must open with the configured KEK before anything is replaced.
      const check = createKeyring({ ...process.env, KEYRING_PATH: source }).status();
      if (!['healthy', 'empty'].includes(check.state)) fail(`The backup is not usable with this configuration (${check.state}${check.errorCode ? `, ${check.errorCode}` : ''}). Nothing was changed.`, 3);
      // Stage 9C: never restore another database's keyring over this one.
      const db = await openDatabase();
      const backupBinding = bindingFrom({ databaseId: check.databaseId, keyringId: check.keyringId, keyCount: check.keyCount }, db.state);
      if (backupBinding.state === 'mismatch') fail(`The backup belongs to a different database (database identity does not match). Nothing was changed.`, 3);
      // Keys the registry already knows were retired/compromised after this backup was made.
      const behindRegistry = keyringBehindRegistry(createKeyring({ ...process.env, KEYRING_PATH: source }), db.state);
      const { setAside } = createKeyring(process.env).restoreBytes(fs.readFileSync(source), { replace: has('--replace') });
      console.log(JSON.stringify({
        restored: shown(keyringPath()),
        keys: check.keyCount,
        binding: backupBinding.state,
        databaseId: databaseIdOf(db.state),
        previousFileKeptAs: setAside ? shown(setAside) : null,
        behindRegistry,
        ...(backupBinding.usable ? {} : { warning: backupBinding.message }),
        ...(behindRegistry.length ? { registryNote: 'This backup is older than the registry for the keys listed in behindRegistry. Verification and signing follow the registry (those keys stay distrusted); mark them compromised again to update the keyring before setting up new keys.' } : {}),
        next: 'Start the server and check GET /api/operator/keys (or npm run keyring -- status).'
      }, null, 2));
      break;
    }

    default:
      console.log('Commands: status | init-dev [--out <file>] | init-institution (--institution <code> | --all-active) --reason "<text>" --yes | binding | bind --reason "<text>" --yes | reencrypt | backup --out <file> | restore --from <file> [--replace]  (see the top of scripts/keyring.mjs)');
  }
}

main().then(
  () => process.exit(0),
  (err) => {
    // Error messages never contain key material.
    console.error(err instanceof SigningKeyError ? `${err.message} (${err.code})` : `Failed: ${err.message}`);
    process.exit(err instanceof SigningKeyError && err.code === 'KEYRING_EXISTS' ? 5 : 1);
  }
);
