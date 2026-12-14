# Stage 9C — Isolated demo keyring, integration testing, backup and recovery

Stage 9C prepares a **local FYP demonstration** with working institution signing keys, using a
separate demo folder and synthetic data only. The project's `server/data` database, the project
`.env` and the MongoDB cluster it names are **never used**. This is a development/demo setup —
**not** a production deployment.

Tested statements are covered by `tests/stage9c.test.mjs` (24 tests) unless marked otherwise.

---

> **Updates after Stage 9C (Stages 10–17):** the demo now listens on **127.0.0.1** only (`--lan` to
> allow other devices on purpose), uses the local **IPFS mock** (`--no-ipfs` to turn it off), can use
> the local Besu chain with its **own demo registry** (`node scripts/demo.mjs chain-setup`, then
> `start`; `--no-chain` to turn it off), writes example certificates (`node scripts/demo.mjs samples`),
> and the keyring/database binding also detects a **second keyring** (Stage 11; `bind --new-keyring`
> after a genuine loss). The Operator manages keys, the chain and IPFS in the web portal. See
> `docs/FYP_DEMO_GUIDE.md` and `docs/STAGES_9D_TO_17.md`.

## 0. Quick start (beginner friendly)

Everything goes through one command, `node scripts/demo.mjs …`, run from the project folder. It
builds its own isolated settings for every process it starts; you never edit `.env`.

```bash
# 1. Is the demo isolated? (prints safe facts only: paths, adapter type — never secrets)
node scripts/demo.mjs check

# 2. Start the demo (Ctrl+C stops it), then open http://localhost:3101
node scripts/demo.mjs start
#    …or in the background:
node scripts/demo.mjs start --background
node scripts/demo.mjs stop

# 3. Health of the demo keyring and the database binding
node scripts/demo.mjs status
```

Sign in with the synthetic accounts listed in `~/TrustTrace_Demo_Data/Stage9C/demo-accounts.json`
(a private, mode-600 file — open it locally; don't copy it anywhere). Sessions end when the demo
server restarts (it uses a fresh random session secret each start).

| Role | Account | What to show |
| --- | --- | --- |
| Platform Operator | `operator@stage9c-demo.test` | institutions, key status (`Operator → keys` via API), audit log |
| Registrar — Synthetic Demo University Alpha | `registrar@alpha.stage9c-demo.test` | issue a credential, review a student upload |
| Registrar — Synthetic Demo College Beta | `registrar@beta.stage9c-demo.test` | a second institution with its own key (isolation) |
| Student — Alpha | `student@alpha.stage9c-demo.test` | wallet, upload a certificate, share a QR code |
| Student — Beta | `student@beta.stage9c-demo.test` | Beta's credentials |
| Recruiter | `recruiter@hiring.stage9c-demo.test` | verify a credential / scan a QR code |

Forgot a password? The file above holds them (`cat` or open it locally). TrustTrace has no
password-reset flow, so if the file is lost, set up a fresh demo in a new folder:
`node scripts/demo.mjs seed --root ~/TrustTrace_Demo_Data/<new name>` (then `init-keys` with the
same `--root`). Never reset passwords by editing the database file.

The two built-in demo accounts of a fresh TrustTrace database (`recruiter@company.com`,
`registrar@university.edu`, with publicly known passwords) also exist in the demo database —
that is the application's normal fresh-install behaviour. One-click demo login is **off** in the
isolated demo (`ENABLE_DEMO_LOGIN=false`); use the synthetic accounts above.

## 1. Demo directory structure

```
~/TrustTrace_Demo_Data/Stage9C/            (mode 700)  the isolated demo — outside the project
├── demo.env                               non-secret settings; dotenv reads THIS, never the project .env
├── demo-accounts.json                     (600) synthetic accounts and their generated passwords
├── demo-institutions.json                 (600) the two synthetic institutions (ids, codes)
├── data/                                  TRUSTTRACE_DATA_DIR — the demo database
│   ├── trusttrace_db.json                 local JSON store (synthetic data only)
│   ├── keyring/institution-keys.json      (600) ENCRYPTED private keys (KEYRING_PATH)
│   ├── outbox/                            emails written locally, never sent
│   └── originals/                         uploaded synthetic certificate files
├── logs/server.log                        (600) background server log
└── run/server.pid                         background server process id

~/.trusttrace/dev-keyring.key              (600; folder 700) the development KEK — kept APART from the keyring
~/TrustTrace_Demo_Keyring_Backups/         (700) encrypted keyring backups — no KEK inside
```

## 2. How isolation works

`scripts/demo.mjs` gives every process it starts (server, keyring CLI, operator CLI) a complete,
minimal environment:

- Only `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, locale and `TERM`/`TZ` are inherited
  from your shell — a `MONGODB_URI` (or any key) exported in your shell never reaches the demo. *Tested
  (the tests run the launcher with a poisoned `MONGODB_URI`).*
- `TRUSTTRACE_LOCAL_ONLY=true` — **new guard in the database adapter**: the server and CLIs refuse
  to start if *any* `MONGODB_URI` reaches them (from the shell, a `.env` file or anywhere else),
  without connecting and without printing it; it also refuses `NODE_ENV=production` and requires an
  explicit `TRUSTTRACE_DATA_DIR`. In this mode the server opens its database before listening and
  logs `Local-only mode: local JSON store in <folder>; MongoDB is disabled.` *Tested.*
- `MONGODB_URI` is set to empty, so the adapter uses the local JSON store.
- `DOTENV_CONFIG_PATH` points to the demo's own `demo.env`, so dotenv **never reads the project
  `.env`**; because every variable is pre-set, dotenv cannot override any of them.
  `DOTENV_CONFIG_OVERRIDE` is deliberately **not** set — dotenv treats *any* non-empty value, even
  `false`, as "override" (found and fixed during Stage 9C). *Tested.*
- `TRUSTTRACE_DATA_DIR` and `KEYRING_PATH` point into the demo folder; the KEK file is outside the
  project and outside the demo folder.
- All external services are blank or off: Gemini/Google Vision, web search cross-check, email
  (written to the local outbox), Google/Apple sign-in, IPFS/Pinata, Besu. One-click demo login and
  the developer bypass are off.
- Refused locations: the demo folder may not be inside (or contain) the project, `server/data`,
  `~/TrustTrace_Backups` or `~/Downloads/TrustTrace Latest BackUp`; the KEK file may not be inside
  those or the demo folder. *Tested — nothing is created when refused.*

`node scripts/demo.mjs check` proves this with a probe started **exactly like the server** (same
environment, and deliberately in the project folder where the real `.env` lives): it reports how
many variables dotenv loaded from files (must be 0), the resolved data folder, adapter type,
whether a `MONGODB_URI` is present (must be false), the keyring path and the KEK file path.

## 3. Development KEK

- Created with the supported command `node scripts/demo.mjs init-kek` (which runs
  `npm run keyring -- init-dev`): 32 cryptographically random bytes (base64), file mode 600, folder
  mode 700, never overwritten, never printed.
- Stored at `~/.trusttrace/dev-keyring.key` (path only — never copy its contents into the project,
  the demo folder, a backup folder, a report or chat).
- The demo passes it as `KEYRING_ENCRYPTION_KEY_FILE`; the project `.env` is not changed.
- **Keep a separate copy** (e.g. in a password manager). Without it the demo keyring can't be used.

## 4. Synthetic institutions and key set-up

`node scripts/demo.mjs seed` creates, through the real API (so every normal rule applies):

- two clearly fictional institutions: **Synthetic Demo University Alpha** (`SDU-ALPHA`, IPTA) and
  **Synthetic Demo College Beta** (`SDC-BETA`, IPTS);
- a Platform Operator (with the real `create-operator` script), and — through normal sign-up with
  the emailed confirmation link read from the local outbox — two registrars (approved by the
  Operator, with a placeholder "staff ID" image), two students and a recruiter (approved);
- a unique random password for each, written only to `demo-accounts.json` (mode 600).

It refuses to run on a folder that already has data. The registry's normal seed list of
institution names also exists in the database (fresh-install behaviour); **no keys were set up for
them** — they show how an institution without a key fails safely.

Initialising a synthetic institution's first signing key (Stage 9B explicit set-up, audited as
`institution_key.initialized` with the reason "Stage 9C synthetic demo setup"):

```bash
node scripts/demo.mjs stop                          # the CLI writes the database: stop the server first
node scripts/demo.mjs init-keys --institution <code>   # e.g. IPTA021; without --institution: both synthetic ones
```

…or as the Platform Operator through the API: `POST /api/operator/institutions/:id/keys/initialize
{ "reason": "…" }`. In the prepared demo, Alpha's key was set up with the CLI and Beta's with the
Operator route.

## 5. Back up and restore the encrypted keyring

```bash
node scripts/demo.mjs stop
mkdir -m 700 -p ~/TrustTrace_Demo_Keyring_Backups
node scripts/demo.mjs keyring backup --out ~/TrustTrace_Demo_Keyring_Backups/keyring-$(date +%Y%m%d-%H%M%S).json
```

The backup is mode 600, never overwrites, is refused inside the project, the demo data folder or
the KEK's folder, and its checksum is verified after writing. It contains **encrypted** keys only —
never the KEK. Keep the KEK and the keyring backups in different places.

Restore (stop the server first; `demo.mjs` refuses while its background server runs):

```bash
node scripts/demo.mjs keyring restore --from <backup file>            # refused if a keyring exists (exit 5)
node scripts/demo.mjs keyring restore --from <backup file> --replace  # current file kept as …replaced-<time>
node scripts/demo.mjs status                                          # healthy + bound
```

The restore checks first that the backup opens with the configured KEK and belongs to **this**
database (§6). It lists in `behindRegistry` any key the registry already knows was retired or
compromised after the backup was made: those stay distrusted (verification and signing follow the
registry), and setting up a new key for that institution is refused with
`KEYRING_BEHIND_REGISTRY` until the Operator marks the key compromised again (which updates the
keyring). *Tested.* Never copy keyring files by hand.

## 6. Database ↔ keyring identity (new)

Institution codes — and therefore key ids like `did:trusttrace:institution:ipta021#key-1` —
repeat across separate databases, so a keyring pointed at the wrong database could sign for, or
change, the wrong records. Stage 9C enforces the "wrong database" half of "one keyring per
database" (`server/crypto/keyringBinding.js`):

- A database gets a stable random identity (`meta.databaseId`, `db-` + 32 hex; not a secret) at its
  first key set-up (saved **before** the keyring is written). A new keyring is stamped with it.
- Before signing, key set-up, rotation or writing a compromise mark into the keyring, the two must
  agree. Otherwise → `503 KEYRING_DATABASE_MISMATCH` (nothing signed or changed). Verification
  never needs the keyring and is unaffected.
- `GET /api/operator/keys` shows `binding`; `npm run keyring -- binding` (read-only) prints it.
- **Compatibility:** a keyring made before Stage 9C (keys, no identity) with a database that has no
  identity keeps working (`legacy`, with a start-up warning). Nothing is bound automatically:
  `npm run keyring -- bind --reason "…" --yes` binds it after checking that every key belongs to an
  institution in this database (same institution id and issuer, no conflicting public key). A
  keyring bound to another database is never re-bound. No migration of existing data is needed.
- Not detected: two **separate** keyrings both bound to the **same** database (e.g. a second
  server that starts with a new empty keyring against the same MongoDB). Keep one keyring per
  database.

| State | Meaning | Usable |
| --- | --- | --- |
| `bound` | both carry the same identity | yes |
| `new-keyring` | the keyring holds no keys yet | yes (stamped at the first key) |
| `legacy` | neither has an identity (pre-9C) | yes, with a warning |
| `mismatch` | identities differ, or only the keyring has one | **refused** |
| `unverified` | the database has one, the keyring (with keys) has none | **refused** until `bind` |

## 7. Verifying credentials and verification-only mode

- Recruiter: sign in → verify a credential id, or scan/paste a student's QR short link (`/v/<code>`).
- API: `POST /api/verify { "credentialId": "…" }` or `{ "candidateLookup": "<share link>" }`.
- Verification-only mode (no signing, no key changes; verification still works):
  `node scripts/demo.mjs start --verification-only` (`ISSUING_DISABLED=true`). *Tested.*

## 8. Never copy into the project or commit

The KEK file or its contents; `demo-accounts.json`; the demo database, keyring, `.prev`/`.replaced-*`
files or keyring backups; the outbox; any `.env` holding real values. The demo lives entirely
outside the project, so `git status` shows none of it.

## 9. What was tested and what was not

Tested automatically (`tests/stage9c.test.mjs`, throwaway folders): isolation gate and refusals;
local-only guard; KEK creation and permissions; seeding through the API; refusal before any key;
student upload creating no key; unauthorised set-up (student, recruiter, registrar on the Operator
route, anonymous); CLI and Operator key set-up with audit entries and unique key ids; private keys
encrypted, public keys only in the database and API, the KEK in no file/log/response; signing with
the right institution key; tamper detection (server and the web client's own check); institution
scoping; upload → review → signed; recruiter and QR verification; audit chain; verification-only
mode; wrong KEK; corrupted keyring; retired and compromised keys; backup rules; restore rules;
restore of an older keyring not reviving a compromised key; no key id reuse; another database's
keyring refused everywhere; binding rules (unit level).

Rehearsed on the persistent demo (2026-12-02): isolation gate; seed; Alpha key via CLI, Beta key via
the Operator route; 22/22 lifecycle checks (unauthorised set-up refused ×4, Beta refused before its
key, both institutions sign with their own key, recruiter verification, tamper detection,
cross-institution issue/review refused, student upload of a synthetic certificate scanned by the
local OCR → Draft → registrar approval → signed, QR short link, audit chain); secrets scan (no KEK
or private-key material in the database, keyring, log or demo files); backup (mode 600, checksum
verified, no KEK, four unsafe destinations refused); restore (refused while the server ran and
without `--replace`; with `--replace` the previous file kept byte-identical; healthy and bound);
restart and 6/6 re-verification checks (all three credentials and the QR link still verify;
signing continues with the same key). The demo server was stopped afterwards.

**Not tested:** MongoDB (deliberately never used); the Flutter app against the demo server; the
web UI in a browser against the demo server (the API it calls is tested; no UI was changed);
`bind` on a real pre-9C keyring (tested on synthetic files); Windows.

## 10. Limitations

- Development/demo only. The KEK is a local file; production needs a secret store or KMS.
- (Stage 10) The demo server listens on 127.0.0.1 only; `--lan` exposes it to your network on purpose.
- Sessions end on restart (random per-start session secret).
- One-keyring-per-database is enforced only for the "wrong database" case (§6).
- Compromise has no time cut-off; there is no bulk re-issue tool (unchanged from Stage 9B).
- Original certificate files in the demo use the development encryption key stored beside them
  (existing development behaviour).
