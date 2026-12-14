# Stage 9B — Keyring security, reliability and readiness

Stage 9B hardens the Stage 5 institution keyring (`server/crypto/institutionKeys.js`). It follows
the Stage 9A read-only review. **No real keyring was initialised, no real key or KEK was created,
and no real database was touched.** Every statement marked *tested* is covered by
`tests/stage9b.test.mjs` (plus the updated Stage 2/5/8 tests). Statements marked *operational*
describe steps for you to perform later; none of them have been performed.

## 1. What changed (summary)

| Fix | Behaviour now | Where |
| --- | --- | --- |
| A. Wrong KEK | Before the keyring signs or changes, **every entry** must decrypt under a known KEK and match its recorded public key. A wrong KEK → `KEK_INCORRECT`; damaged entries → `KEYRING_UNDECRYPTABLE`; inconsistent files → `KEYRING_INCONSISTENT`; unparseable → `KEYRING_CORRUPT`. Nothing is created, retired or overwritten. *Tested.* | `checkEntries`, `assertHealthy`, `structureProblems` |
| B. KEK file safety | The KEK file is refused if other users can read it (POSIX), or if it is inside the project folder, the keyring folder or the data folder (symlinks resolved). Keyring keys are never passed to the OCR helper processes. Using `KEYRING_ENCRYPTION_KEY` directly prints a development warning recommending the file. *Tested.* | `kekFileProblems`, `keyringConfigWarnings`, `server/services/ocrLayout.js` `helperEnv` |
| C. Concurrency | Every change takes `<keyring>.lock` (exclusive create), **re-reads the latest file**, applies the change and writes atomically (temp file + fsync + rename; `.prev` kept, mode 600). Every read notices a file replaced by another process. Stale locks (dead process, or older than 60 s) are broken safely; a live lock makes the change fail after 5 s with `KEYRING_BUSY` — signing and verification only read, so a lock never blocks them. *Tested with real parallel processes.* | `mutate`, `acquireLock`, `load` |
| D. Compromise | `POST /api/operator/keys/compromised` finds the key in the keyring **and/or** the database registry, so a key whose keyring entry or file is lost can still be distrusted. Already compromised → `409 ALREADY_COMPROMISED`. Conflicting records → both distrusted, the database record is never replaced. A key compromised anywhere stays compromised (a restored older keyring cannot revive it, and signing refuses it). *Tested.* | `server/index.js`, `syncInstitutionKeys`, `keyRegistry`, `signCredentialV2` |
| E. Rate limits | Key set-up, rotation and compromise share a per-account limit (20 per hour, `limits.keys`), applied **after** the role check. *Tested.* | `server/services/rateLimit.js` |
| F. Status | `GET /api/operator/keys` and `npm run keyring -- status` report one of the states in §6 — a corrupt keyring is never shown as an empty list. *Tested.* | `ring.status()` |
| G. Verification-only | `ISSUING_DISABLED=true` now blocks **all** signing and key creation (registrar issuance, auto-verified uploads, review approvals, Operator final approvals, key set-up, rotation) with `503 ISSUING_DISABLED`. Verification, drafts and marking keys compromised keep working. *Tested.* | `requireIssuing` |
| H. Intentional set-up | Signing **never creates a key**. An institution's first key is created only by an explicit, audited set-up (§3). A student's auto-verified upload for an institution without a key goes to registrar review instead (nothing signed). *Tested.* | `activeKey`, `initializeKey`, issuance route |

Also: `backup` never overwrites and refuses destinations inside the project/data folders or next to
the KEK file; new `restore` command (checks the backup opens with the KEK, keeps the replaced file);
`init-dev` writes the development KEK **outside the project** (`~/.trusttrace/dev-keyring.key`);
rotation requires an active institution and an existing key; the Stage 5 migration reissue no
longer creates keys unless `--init-keys` is given (audited) and its rollback never overwrites a
keyring (it sets the current one aside).

## 2. Key encryption key (KEK) requirements

- **32 cryptographically random bytes**, as base64 (44 characters) or hex (64). It is used directly
  as an AES-256 key — there is no password stretching, so **never use a human password**.
- **Preferred:** a file named by `KEYRING_ENCRYPTION_KEY_FILE`:
  - outside the project folder, the keyring folder and the data folder (e.g. `~/.trusttrace/`);
  - mode `600` (owner only). Group-readable files are refused unless
    `KEYRING_KEY_FILE_ALLOW_GROUP_READ=true` (for hosts that mount secrets as `0440` to a group);
    world-readable files are always refused. Windows has no mode bits, so only the location check applies.
- `KEYRING_ENCRYPTION_KEY` (the value in the environment) still works — for PaaS secret
  environment variables — but development prints a warning. Child processes started by the server
  (the OCR helpers) never receive `KEYRING_ENCRYPTION_KEY` or `KEYRING_PREVIOUS_KEYS`.
- Development key (*operational, not performed*): `npm run keyring -- init-dev` creates
  `~/.trusttrace/dev-keyring.key` (folder 700, file 600, never overwritten, never printed) and prints
  the `.env` line to add. In production, supply the key from a secret store.
- Error messages and status reports never contain the key or file contents.

## 3. Key set-up (initialisation) and authorisation

A signing key is created **only** by one of these explicit actions (each records
`institution_key.initialized` in the audit log with the actor, institution and reason):

| Who | How | Limits |
| --- | --- | --- |
| Platform Operator | `POST /api/operator/institutions/:id/keys/initialize {reason}` | any active institution; also after a compromise or a lost keyring |
| Registrar (approved, linked) | `POST /api/admin/signing-key/initialize {reason}` | **own institution only, first key only** — after a compromise or loss, only the Operator may set up a new key (`403 OPERATOR_ONLY`) |
| Operator at the server console | `npm run keyring -- init-institution --institution <code> --reason "…" --yes` | writes the same database the server uses (stop the server first); `--all-active` is refused in production |
| Migration operator | `scripts/migrate-stage5.mjs … --reissue --init-keys` | copies only (existing Stage 5 rule) |

Students, recruiters and anonymous callers cannot set up keys (401/403). A second set-up for an
institution that has an active key is refused (`409 KEY_ALREADY_ACTIVE`; use rotation). A
registrar can see their institution's key status at `GET /api/admin/signing-key` (public data only).

Without a key: registrar issuance, review approvals and Operator final approvals return
`409 SIGNING_KEY_NOT_INITIALIZED` ("…must set it up first") and record nothing; a student's
auto-verified upload is saved as a **Draft for registrar review** with the reason "the institution
has not set up its signing key yet".

## 4. Keyring location and "one keyring per database"

- Default: `<data folder>/keyring/institution-keys.json` (`server/data/…`, git-ignored). On a host,
  set `KEYRING_PATH` to **persistent** storage (a free PaaS filesystem is wiped on redeploy).
  A `KEYRING_PATH` inside the project but outside `server/data` triggers a warning (Git would not ignore it).
- **One keyring per database.** Never run two servers with different keyring files against the
  same database (e.g. a laptop and a host sharing one MongoDB): each would retire the other's keys,
  and both could create different keys with the same key id (Stage 9B refuses to sign with such a
  conflicting key and verification distrusts it, but credentials signed by it stop verifying).
- The keyring file and its `.prev`/`.lock` siblings are mode 600; a folder created for it is mode 700.
- **Stage 9C update:** the "wrong database" half of this rule is now enforced. A database gets a
  stable identity (`meta.databaseId`) at its first key set-up, a new keyring is stamped with it,
  and a keyring that belongs to another database is refused for signing, set-up, rotation,
  compromise marking and restore (`KEYRING_DATABASE_MISMATCH`). Two *separate* keyrings bound to
  the *same* database are still not detected. See [STAGE9C.md](STAGE9C.md) §6.

## 5. Backup, restore and recovery (*operational — not performed*)

**Back up two things, separately:**

1. The keyring (encrypted): `npm run keyring -- backup --out ~/TrustTrace_Keyring_Backups/keyring-<date>.json`
   — refuses the project/data folders, never overwrites, refuses the KEK file's folder, writes mode 600
   and verifies the copy.
2. The KEK file: a password manager or secret store — **never** next to the keyring backup.

Either alone is useless; both together let anyone sign as every institution.

**Safe restore (server stopped):**

1. Stop the server (`Ctrl+C` / stop the service). Restoring with it running is detected (the
   server re-reads a replaced file), but stopping avoids a half-finished request.
2. Make sure the same KEK is configured (`KEYRING_ENCRYPTION_KEY_FILE`).
3. `npm run keyring -- restore --from <backup>` — it first checks that every entry opens with the
   configured KEK. If a keyring already exists it refuses; add `--replace` to keep the current file
   as `institution-keys.json.replaced-<time>` and restore.
4. `npm run keyring -- status` → `healthy`. Start the server; `GET /api/operator/keys` → `healthy`.

**Wrong KEK** (*tested*): status `kek-incorrect`; signing, set-up, rotation and re-encryption are
refused with `KEK_INCORRECT`; the file is untouched. Fix the configuration (or add the old key to
`KEYRING_PREVIOUS_KEYS`).

**Corrupt keyring** (*tested*): status `corrupt` (`KEYRING_CORRUPT` / `KEYRING_INCONSISTENT`) or
`undecryptable` (`KEYRING_UNDECRYPTABLE`); nothing is written; existing credentials still verify
from the database registry. Restore from `institution-keys.json.prev` or a backup.

**Lost KEK** (no copy anywhere): the private keys in the keyring can never be used again.
Credentials already issued **still verify** (public keys are in the database). Recovery:
1. Stop the server; move the old keyring file aside (keep it, never delete);
2. configure a **new** KEK;
3. set up each institution again (Operator route or `init-institution`): the new key continues the
   version numbers recorded in the database (`#key-N+1`) and the orphaned old key is marked retired.
   If the KEK might have been exposed rather than lost, also mark the old keys compromised.

**Lost keyring file** (KEK still known): same as above from step 3 (*tested: versions continue, no
key id is reused, old credentials still verify*).

**Changing the KEK:** set the new KEK, put the old one in `KEYRING_PREVIOUS_KEYS`, run
`npm run keyring -- reencrypt` (refuses if any entry can't be opened), back up the keyring again,
then remove the old key.

## 6. Status and readiness checks (nothing is created)

`npm run keyring -- status` (exit 0 usable, 2 KEK problem, 3 keyring problem) and
`GET /api/operator/keys` (Operator) report `state`:

| state | meaning |
| --- | --- |
| `kek-missing` | no KEK configured (issuing disabled) |
| `kek-rejected` | a KEK is configured but unusable (unreadable, wrong length, unsafe file) |
| `not-initialized` | no keyring file yet — no institution has a key |
| `empty` | keyring file exists with no keys |
| `healthy` | every entry decrypts and matches its public key |
| `kek-incorrect` | some entries use a KEK this server doesn't have (`failedKeyIds` lists them) |
| `undecryptable` | some entries are damaged |
| `corrupt` | the file can't be parsed or is inconsistent |

The Operator response also lists the database registry (`registry`, with `inKeyring`) and
`issuingDisabled`. The server logs the state at start-up when it is not usable.

## 7. Rotation, compromise and verification

- **Rotation** (`POST /api/operator/institutions/:id/keys/rotate {reason}`): needs an active
  institution with an active key; the old key becomes `retired` and **keeps verifying** the
  credentials it signed (*tested*).
- **Compromise** (`POST /api/operator/keys/compromised {keyId, reason}`): works without the KEK, in
  verification-only mode and for database-only keys. Every credential signed by that key then
  fails verification — on the server (`/api/verify`, `/api/verify/status`, Quick scan) and in the
  web client (*tested*) and Flutter app (same rule on `trusttraceKeyStatus`, unchanged code) —
  there is no time cut-off. The institution needs a new key (Operator set-up) and affected
  credentials need re-issuing (no bulk tool yet).
- Key states only move forward (active → retired → compromised); a restored older keyring cannot
  move a key back.

## 8. Verification-only mode

`ISSUING_DISABLED=true`: nothing is signed and no key is created or rotated (`503 ISSUING_DISABLED`);
`GET /api/status` reports `issuingEnabled: false`. Verification, the public key registry, drafts,
reviews that don't sign (rejections), and marking keys compromised keep working. Production may
start without a usable KEK only in this mode.

## 9. Tests

`tests/stage9b.test.mjs` (45 tests): correct/incorrect KEK, corrupted ciphertext/tag/public key,
empty, mixed and inconsistent keyrings; KEK file permissions, locations and symlinks; child-process
environment; stale caches, 6 parallel processes rotating, 5 processes racing to set up one key,
crashed and live locks, `.prev` permissions, key-id continuity; compromise in both stores,
database-only, missing file, conflicts, repeats, unknown keys, verification on server and web
client; rate limits and role checks; every status state; verification-only mode on every signing
path; key set-up authorisation for every role and path; CLI status/backup/restore/init-dev safety.
A mutation check (lock and stale-copy detection removed) made the concurrency tests fail as expected.

## 10. Limitations

- The keyring is still a file protected by one KEK; a hardware or managed KMS would be stronger.
- Locks protect processes sharing one filesystem; two servers on different machines with separate
  keyring files sharing one database are not coordinated (documented rule: one keyring per database;
  since Stage 9C a keyring from a *different* database is refused, but a second keyring for the
  *same* database is not detected).
- Compromise has no time cut-off and there is no bulk re-issue tool.
- No UI was added for key set-up (UI preserved); it is an API/CLI action. The registrar sees the
  "set it up first" message from the server when signing is refused.
- `KEYRING_PREVIOUS_KEYS` can only be given as an environment value (no file form).
- Windows has no permission check for the KEK file (location check only).
