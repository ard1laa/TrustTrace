# Stage 8 — Integration, final testing and deployment readiness

**Status: ready for a local FYP demonstration. Not production-ready** — several external services,
the key/database migration and production infrastructure still need real credentials, decisions and
approval (see §12–§14). Nothing was deployed, migrated or initialised in this stage.

## 1. Architecture

```
 React web app (Vite PWA) ─┐                         ┌─ MongoDB (production) / JSON file (development)
 Flutter app (iOS/macOS) ──┼─ HTTPS ─▶ Node/Express API ─┼─ Encrypted originals: local folder / S3-compatible bucket
 Phone camera → browser ───┘   (all rules enforced here)  ├─ Institution keyring (encrypted file, P-256 keys)
                                                          ├─ IPFS provider (off / mock / Pinata) — public assets only
                                                          ├─ Besu JSON-RPC (local 4-validator IBFT 2.0) — status layer
                                                          ├─ OCR (Apple Vision on Mac / Google Vision), optional Gemini
                                                          └─ Email (Resend; development outbox)
```

| Technology | Responsibility |
| --- | --- |
| Express API (`server/index.js`) | Authentication, roles, every authorisation decision, the registry, verification |
| React / Flutter | Presentation; signature checks on the device (offline QR); never hold secrets |
| JSON store / MongoDB | Accounts, credentials (metadata), reviews, audit log (hash-chained), IPFS records |
| Stage 3 scanner | Certificate checks; only reliable findings reject, everything uncertain goes to a registrar |
| Stage 4 originals store | Uploaded files, AES-256-GCM, outside the database; streamed only after authorisation |
| Stage 5 keyring + Credential v2 | Each institution's P-256 key; canonical signed credentials; pseudonymous subjects |
| Stage 6 IPFS | Approved **public, non-personal** assets only (templates, logos, metadata) |
| Stage 7 Besu + registry contract | Issuance and revocation status of credential hashes (no personal data) |

## 2. Roles and permissions (unchanged in this stage)

| Role | Can | Cannot |
| --- | --- | --- |
| Student | sign up with an institution (or request a new one), upload certificates, see results, reopen originals, share originals per certificate, publish/privatise credentials, create QR codes, delete own credentials | review, issue, see other students |
| Registrar (approved by the Operator) | see and review their institution's submissions and those their institution organises; approve/reject with reasons; issue (optionally with expiry); revoke/reinstate their institution's credentials; manage the shared logo/stamp registry; see their institution's audit entries | act outside their institution, approve recruiters, publish to IPFS, administer the blockchain |
| Recruiter (approved by the Operator) | search visible students, view public credentials, verify QR codes, view an original only while the student shares it | see private data, DIDs, wallets, unshared originals; resolve pseudonymous or on-chain references |
| Platform Operator | institution registry (incl. renames/codes), institution requests, registrar/recruiter approval, final decision on escalated reviews, full audit log + chain verification, key rotation/compromise, IPFS publishing, blockchain issuer registration and anchoring | act as an institution's registrar |

## 3. Credential lifecycle

1. Student uploads → MIME/magic-byte/size checks → Stage 3 checks (8 gates) → outcome
   *verified* / *review* / *inconclusive* / *rejected*; the original is kept encrypted unless rejected.
2. *verified* → signed immediately by the student's institution; otherwise a **Draft** (unsigned)
   goes to review: the student's institution and, if another registered institution organised the
   event, that one too. First decision takes effect; disagreement → **conflict** → hidden → Platform
   Operator decides finally.
3. Approval → Credential v2 signed by the **approving** institution's P-256 key (never a shared or
   legacy key; no keyring → nothing issued).
4. With the blockchain on: anchored asynchronously — `submitting → pending → confirmed | failed`.
5. Verification: signature (on the device and on the server) · registry status · expiry ·
   on-chain status — reported separately.
6. Revocation / reinstatement / deletion → registry first, then on-chain; all audited.

## 4. Fixes made in this stage (integration findings)

| # | Finding | Fix |
| --- | --- | --- |
| 1 | `validUntil` was signed but never enforced and could not be set → expired credentials undetectable | Verification (server, web, Flutter, Offline-QR live check) now reports **expired** and invalid past `validUntil`; registrars may set an optional future `validUntil` at issuance (API) |
| 2 | Offline QR live check did not include blockchain status | `/api/verify/status` now returns the backend's on-chain status per credential (`chain`), and an on-chain revocation/mismatch makes it invalid; shown as "On-chain: …" chips on web and Flutter; offline it stays "status unknown (offline)" |
| 3 | Quick-scan portfolios showed on-chain status only for one credential | Every listed credential carries its own `chain` summary |
| 4 | "Ledger & Solidity" showed the old, undeployed `TrustTraceSBT.sol` | Now shows the deployed `TrustTraceCredentialRegistry.sol` |
| 5 | Technical Proof labelled the locally computed CID as "IPFS CID" (credentials are never on IPFS) | Label is now "IPFS CID (not published)" with an explanatory tooltip |
Only status text/chips were added to the UI (existing chip and row styles); no layout change.

## 5. QR verification

| | Quick scan | Offline QR |
| --- | --- | --- |
| Online | server data + on-device signature checks + registry + **on-chain status per credential** | on-device signature checks + **live registry + on-chain status via the backend** (`/api/verify/status`, id + hash only, names nobody) |
| Offline | needs a connection | signatures only (cached public keys); "status unknown (offline)" — never "valid and not revoked" |
| Browser/apps talk to Besu? | never — only the backend does | never |

## 6. Stage 5 keyring — readiness (not initialised)

> Updated by Stage 9B (docs/STAGE9B.md): keys are now created only by an explicit set-up, the
> development KEK lives outside the project, `ISSUING_DISABLED=true` blocks all signing, and a
> `restore` command exists. Where this section differs, docs/STAGE9B.md is current.

- **Where:** `KEYRING_PATH` (default `server/data/keyring/institution-keys.json`); git-ignored
  (`server/data/`). Not present now.
- **Encryption key:** `KEYRING_ENCRYPTION_KEY` (32 random bytes, base64/hex) or
  `KEYRING_ENCRYPTION_KEY_FILE`. Not set in the local `.env` today → **issuing is disabled on a
  local server** until it is set (verification still works). Generate with `openssl rand -base64 32`
  or, for development only, `npm run keyring -- init-dev` (Stage 9B: writes `~/.trusttrace/dev-keyring.key`).
- **When keys are generated:** only by an explicit set-up (Stage 9B; audited
  `institution_key.initialized`) — never by signing and never at start-up.
- **`.env`:** git-ignored and never committed (checked: not in git history). Its file mode is
  `-rw-r--r--` (readable by other local users) — **recommended: `chmod 600 .env`**.
- **Backup/recovery:** `npm run keyring -- backup --out <file>` (encrypted file) + the encryption key
  stored separately (secret store). Restore both to recover.
- **Loss:** losing the encryption key or the file means those private keys can't sign again; already
  issued credentials **still verify** (public keys are in the database). Rotate (next version) to
  resume issuing; key ids are never reused. (Stage 9B: the Operator sets up the next version.)
- **Rotation / compromise:** Operator API `…/keys/rotate`, `…/keys/compromised`; changing the
  encryption key: `KEYRING_PREVIOUS_KEYS` + `npm run keyring -- reencrypt`.
- **Unavailable keyring:** 503 `SIGNING_DISABLED`; drafts can still be submitted; nothing is
  half-issued; production refuses to start without it unless `ISSUING_DISABLED=true`.

## 7. Real database — migration readiness (not migrated)

The live store is `server/data/trusttrace_db.json` (pre-Stage-1A format; 4 accounts, 2 credentials).
An older `server/data/trusttrace-db.json` exists but is **not used** (the loader picks the newest file).

Dry runs on a copy (from the Stage 8 recovery point) — counts only:

| Migration | What it would change | Result on the copy |
| --- | --- | --- |
| Stage 1A loader + **Stage 2** (`scripts/migrate-stage2.mjs`) | seeds the institution registry (40), links accounts/credentials to institutions by exact name, adds registry history, review records for drafts, the audit log | OK — 5 exact links, 3 histories, 0 unexplained changes, 0 integrity problems |
| **Stage 5** (`scripts/migrate-stage5.mjs`, after Stage 2) | removes obsolete wallet secrets; replaces DIDs/wallet addresses that embed IDs with random pseudonyms (old values kept in `legacyDids`/`legacyWalletAddresses`); optional v2 reissue of legacy credentials | OK — 8 secret fields on 4 accounts; 4 DIDs + 4 addresses; both legacy credentials valid and registry-matched; 2 would be reissued |

- **Legacy credentials** stay verifiable under the legacy rules (registry-bound, labelled legacy);
  the migration never changes them (reissue adds a new v2 record and `supersededBy`).
- **Wallet fields:** `privateKeyHex`/`seedPhrase` removed from active records (they were never
  needed); public `walletAddress`/`did` replaced, old values kept for staff.
- **Rollback:** each `--apply` writes a byte-identical backup first; `--rollback <backup>` restores it
  (tested on copies). Keep the recovery point too.
- **Irreversible aspects:** none in the data after rollback; but once a migrated database is used
  (new logins, issuance, on-chain anchoring, IPFS publishing), those later changes are not covered
  by the rollback, and anything written to IPFS or the chain cannot be withdrawn.
- **Risk to note:** starting the server directly on the real file would apply the Stage 1A loader
  normalisation in memory and persist it at the first write. Use the explicit scripts instead.

**Execution plan (for later approval):** (1) stop everything; verified backup of `server/data` and
`.env`; (2) copy to a work folder; (3) `migrate-stage2 --data-dir <copy>` dry run → review →
`--apply`; (4) set `KEYRING_ENCRYPTION_KEY` (secret store); `migrate-stage5 --data-dir <copy>` dry
run → review → `--apply` (with `--reissue` only if wanted); (5) start a server on the copy with a
temporary data folder and test logins, wallets, verification, QR; (6) only then replace the live
file (or import into MongoDB); keep the backups; (7) rollback = restore the backup file.

## 8. Environment

| Area | Variables |
| --- | --- |
| Core | `JWT_SECRET`, `MONGODB_URI`, `NODE_ENV`, `PORT`, `CORS_ALLOWED_ORIGINS`, `TRUST_PROXY`, `PUBLIC_APP_URL` |
| Email | `EMAIL_TRANSPORT`, `RESEND_API_KEY`, `EMAIL_FROM` |
| Google sign-in | `GOOGLE_CLIENT_ID`, `GOOGLE_IOS_CLIENT_ID` |
| OCR / AI | `OCR_PROVIDER`, `GOOGLE_VISION_API_KEY`, `GEMINI_API_KEY`, `GEMINI_ENABLED`, `EVENT_CROSSCHECK*` |
| Originals | `ORIGINALS_STORAGE`, `ORIGINALS_ENCRYPTION_KEY`, `ORIGINALS_DIR`, `ORIGINALS_S3_*` |
| Signing | `KEYRING_ENCRYPTION_KEY[_FILE]`, `KEYRING_PATH`, `KEYRING_PREVIOUS_KEYS`, `ISSUING_DISABLED`, (`REGISTRAR_PRIVATE_SEED` legacy verification only) |
| IPFS | `IPFS_PROVIDER`, `IPFS_ALLOW_PUBLIC_UPLOADS`, `PINATA_JWT`, `PINATA_GATEWAY_URL`, `PINATA_GATEWAY_TOKEN` |
| Blockchain | `BLOCKCHAIN_PROVIDER`, `BESU_RPC_URL`, `BESU_CHAIN_ID`, `BESU_REGISTRY_ADDRESS`, `BESU_DEV_ACCOUNTS_FILE` |
All are documented with placeholders in `.env.example`.

## 9. External services still to configure (none configured or paid for)

MongoDB Atlas (or other MongoDB) · Resend (email domain) · Google OAuth origins and client IDs ·
Google Cloud Vision (OCR on Linux) · an S3-compatible bucket for originals · Pinata (account, JWT,
dedicated gateway) — and approval for public uploads · hosting with HTTPS and a persistent disk ·
for a real consortium: separate validator operators, permissioning and key management (HSM/KMS).

## 10. Security considerations (tested)

Sessions (30-min access tokens, rotating refresh tokens, revocation), role and institution
scoping, Operator-only approvals, encrypted originals with short-lived grants, upload validation,
P-256 signatures with per-institution keys, no personal data in signed subjects, QR payloads,
IPFS or the chain, IPFS deny-by-default classification, blockchain authorisation (backend +
contract), rate limits, CSP/Helmet headers, CORS rules, hash-chained audit log, no secrets in API
responses or logs. Residual risks: development keys in local files (chain), JSON-file store in
development, local `.env` permissions, simulated in-app ledger alongside the real chain.

## 11. Local FYP demonstration

```bash
npm install && npm run build
npm run keyring -- init-dev        # development KEK in ~/.trusttrace/ → add the printed line to .env
# Stage 9B: then set up each demo institution's key once (Operator API or, server stopped:
#   npm run keyring -- init-institution --institution <code> --reason "Demo set-up" --yes)
npm run chain -- start             # (network already set up; `setup` + `deploy` on a fresh machine)
#   put the deploy values (BLOCKCHAIN_PROVIDER=besu, BESU_*) into .env for the blockchain demo
npm run dev                        # NOTE: point TRUSTTRACE_DATA_DIR at a demo folder, not server/data
```
Use a **separate demo data folder** (`TRUSTTRACE_DATA_DIR=/path/to/demo-data`) so the real
database is never loaded. Demo script: Operator approves a registrar and a recruiter → registers
the institution on-chain → student uploads a certificate → registrar approves → Technical Proof
shows the signature and "Registered on-chain · block N" → Share QR (Quick scan / Offline QR) →
scan with a phone → revoke → rescan shows "Revoked / On-chain: revoked". `npm run chain -- stop`
afterwards.

## 12. Tests — what was really exercised

| Kind | Suite | Result |
| --- | --- | --- |
| Automated (unit + API integration, throwaway servers) | `npm test` (Stages 1–8, incl. `stage8-e2e`) | 333/333 |
| Mocked | Stage 6 Pinata (local mock API), Stage 7 JSON-RPC states, OCR/vision/web providers | included above |
| **Real local Besu** (4 validators) | `TRUSTTRACE_BESU_TESTS=1` `stage7-chain` + `stage8-chain` | 21/21 |
| Browser (headless Chrome, real built app, real chain) | registrar approval in the UI, Technical Proof, both QR codes decoded from the screen (jsQR), phone browser online / offline / after revocation, recruiter search + shared original, Operator screens | all passed; no CSP violations or page errors |
| Flutter | `flutter analyze`, `flutter test` (widget + Dart crypto against server fixtures) | clean, 163/163 |
| Not performed | physical phones/iOS devices, real Pinata, real MongoDB Atlas, real Resend/Google, load testing, external penetration test | — |

## 13. Known limitations

- On-chain anchoring requires the Operator to register each institution's issuer account (after
  the institution's first Stage 5 signature); until then anchoring is reported as failed.
- The in-app "Ledger" list is still the built-in simulated ledger; the real chain status is shown in
  the Technical Proof "Blockchain" row and the verification chips. The proof row labelled
  "On-Chain Hash" shows the registry's recorded hash.
- The Offline QR cannot show revocation without a connection (by design).
- Expiry can be set via the API only (no UI field was added).
- Mobile apps: Flutter macOS cannot preview PDFs; recruiters in the app see originals only via
  search/shortlist.
- Synthetic scanner evaluation only; real-certificate accuracy not yet measured.

## 14. Deployment prerequisites and outstanding risks

Before any deployment: real secrets in a secret store (`JWT_SECRET`, keyring key, originals key);
MongoDB; HTTPS hosting with persistent storage (or S3) for originals and the keyring; email and
Google configuration; OCR on Linux; the approved database migration (§7); keyring initialisation;
a decision on IPFS (or keep it off) and on the blockchain (a real consortium, or keep it off — the
current network is local only and refused in production); retention policies (Stage 4); a security
review; monitoring and backups. Until then TrustTrace is a working, tested prototype.
