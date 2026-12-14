// Database ↔ keyring identity (Stage 9C).
//
// One keyring belongs to one database. Institution codes (and so key ids such
// as did:trusttrace:institution:ipta001#key-1) repeat across separate
// databases, so a keyring pointed at the wrong database could sign for, or
// change keys of, the wrong records. To stop that:
//
//   - A database gets a stable, random identity (meta.databaseId, "db-" plus
//     32 hex characters; not a secret) when its first signing key is set up,
//     or by the explicit `npm run keyring -- bind` step.
//   - A new keyring is stamped with that identity at its first key set-up.
//   - Before the keyring is used to sign, set up or rotate keys, the two must
//     agree. Verification never needs the keyring, so it is unaffected.
//
// States:
//   bound        both carry the same identity                       → usable
//   new-keyring  the keyring has no keys yet (identity stamped later) → usable
//   legacy       neither carries an identity (made before Stage 9C) → usable, warned
//   mismatch     the identities differ, or only the keyring has one → refused
//   unverified   the database has an identity, the keyring (with keys) has none → refused
//   other-keyring the database already uses a DIFFERENT keyring (Stage 11)  → refused
//
// Stage 11: the keyring also carries its own identity (keyringId) and the
// database records which keyring it uses (meta.keyringId), so a second keyring
// for the same database — or a fresh one after a loss — is refused until
// adopted on purpose (npm run keyring -- bind --new-keyring).
//
// Refused states fail closed with KEYRING_DATABASE_MISMATCH. Nothing is ever
// re-bound automatically; `npm run keyring -- bind` is the explicit fix and
// checks that the keyring's keys really belong to this database first.
import crypto from 'crypto';
import { SigningKeyError, DATABASE_ID_RE, KEYRING_ID_RE, publicEntry } from './institutionKeys.js';

export const databaseIdOf = (state) => (DATABASE_ID_RE.test(String(state?.meta?.databaseId || '')) ? state.meta.databaseId : null);
/** The identity of the one keyring this database uses (Stage 11), or null. */
export const keyringIdOf = (state) => (KEYRING_ID_RE.test(String(state?.meta?.keyringId || '')) ? state.meta.keyringId : null);

/**
 * Records the keyring's identity on the database (Stage 11) when the keyring
 * belongs to this database and the database has none yet. Returns true when
 * the database changed (the caller saves it).
 */
export function recordKeyringId(state, header) {
  const databaseId = databaseIdOf(state);
  if (!databaseId || header?.databaseId !== databaseId || !KEYRING_ID_RE.test(String(header?.keyringId || '')) || keyringIdOf(state)) return false;
  state.meta.keyringId = header.keyringId;
  return true;
}

/** Gives the database its identity if it has none. Returns { databaseId, created }. */
export function ensureDatabaseId(state, id = null) {
  const existing = databaseIdOf(state);
  if (existing) return { databaseId: existing, created: false };
  state.meta ||= {};
  state.meta.databaseId = id && DATABASE_ID_RE.test(id) ? id : `db-${crypto.randomBytes(16).toString('hex')}`;
  return { databaseId: state.meta.databaseId, created: true };
}

const MESSAGES = {
  bound: 'The keyring belongs to this database.',
  'new-keyring': 'The keyring holds no keys yet; it is bound to this database when the first signing key is set up.',
  legacy: 'The keyring was made before database binding (Stage 9C) and is not bound to a database. Bind it with: npm run keyring -- bind --reason "<text>" --yes (stop the server first).',
  mismatch: 'The keyring belongs to a different database. Signing and key changes are refused; point KEYRING_PATH at this database\'s own keyring.',
  unverified: 'This database is bound to a keyring, but the configured keyring carries no database identity (an older backup, or another database\'s keyring). Signing and key changes are refused until it is checked and bound: npm run keyring -- bind --reason "<text>" --yes.',
  'other-keyring': 'This database already uses a different keyring (a second keyring for the same database, or a new one after the original was lost). Signing and key changes are refused. Point KEYRING_PATH at the database\'s keyring — or, if that keyring is really lost, adopt this one on purpose: npm run keyring -- bind --new-keyring --reason "<text>" --yes (stop the server first).'
};

/** The binding state from a keyring header ({ databaseId, keyCount }) and the database. */
export function bindingFrom(header, state) {
  const keyringId = header?.databaseId || null; // the database this keyring says it belongs to
  const databaseId = databaseIdOf(state);
  const usesKeyring = keyringIdOf(state); // the keyring this database says it uses (Stage 11)
  const ownId = header?.keyringId || null;
  const keyCount = Number(header?.keyCount) || 0;
  let name;
  if (keyringId && databaseId) name = keyringId !== databaseId ? 'mismatch' : usesKeyring && ownId !== usesKeyring ? 'other-keyring' : 'bound';
  else if (keyringId) name = 'mismatch';
  else if (keyCount === 0) name = usesKeyring ? 'other-keyring' : 'new-keyring';
  else name = databaseId ? 'unverified' : 'legacy';
  return { state: name, usable: !['mismatch', 'unverified', 'other-keyring'].includes(name), keyringDatabaseId: keyringId, databaseId, keyringId: ownId, databaseKeyringId: usesKeyring, message: MESSAGES[name] };
}

/** Binding state, or { state: 'unknown' } when the keyring file can't be read. */
export function keyringBinding(ring, state) {
  try {
    return bindingFrom(ring.header(), state);
  } catch (err) {
    return { state: 'unknown', usable: false, keyringDatabaseId: null, databaseId: databaseIdOf(state), message: err.message, errorCode: err.code || null };
  }
}

/** Throws KEYRING_DATABASE_MISMATCH unless the keyring may be used with this database. */
export function assertKeyringBinding(ring, state) {
  const header = ring.header(); // a damaged file throws its own error
  const binding = bindingFrom(header, state);
  if (!binding.usable) throw new SigningKeyError(`${binding.message} Nothing was signed or changed.`, 'KEYRING_DATABASE_MISMATCH');
  return binding;
}

/**
 * Why the configured keyring must NOT be bound to this database (empty = it
 * may be). Every keyring key must belong to an institution in this database
 * (same institution id and issuer DID), and no key id may be recorded here
 * with a different public key. Institution ids are random per database, so a
 * keyring from another database fails this check.
 */
export function bindingConsistencyProblems(ring, state) {
  const problems = [];
  const header = ring.header();
  const databaseId = databaseIdOf(state);
  if (header.databaseId && databaseId && header.databaseId !== databaseId) {
    return ['The keyring is already bound to a different database; it is never re-bound.'];
  }
  const institutions = new Map((state.institutions || []).map((i) => [i.id, i]));
  for (const e of ring.publicEntries().map(publicEntry)) {
    const inst = institutions.get(e.institutionId);
    if (!inst) {
      problems.push(`${e.keyId}: its institution is not in this database`);
      continue;
    }
    const known = (inst.signingKeys || []).find((k) => k.keyId === e.keyId);
    if (known && known.publicKeyHex !== e.publicKeyHex) problems.push(`${e.keyId}: recorded here with a different public key`);
    if (inst.issuerDid && inst.issuerDid !== e.issuerDid) problems.push(`${e.keyId}: issuer does not match the institution's issuer`);
  }
  return problems;
}

// Key states only move forward: active → retired → compromised.
const RANK = { active: 0, retired: 1, compromised: 2 };

/**
 * Keyring entries whose state is BEHIND the database registry — typically
 * after an older keyring backup was restored (the registry already knows a
 * key was retired or compromised). Verification and signing already follow
 * the registry; this list lets set-up refuse clearly and the restore warn.
 * Optionally limited to one institution.
 */
export function keyringBehindRegistry(ring, state, institutionId = null) {
  const out = [];
  const byId = new Map((state.institutions || []).map((i) => [i.id, i]));
  for (const e of ring.publicEntries()) {
    if (institutionId && e.institutionId !== institutionId) continue;
    const record = (byId.get(e.institutionId)?.signingKeys || []).find((k) => k.keyId === e.keyId && k.publicKeyHex === e.publicKeyHex);
    if (record && (RANK[record.status] ?? 0) > (RANK[e.status] ?? 0)) out.push({ keyId: e.keyId, keyring: e.status, registry: record.status });
  }
  return out;
}
