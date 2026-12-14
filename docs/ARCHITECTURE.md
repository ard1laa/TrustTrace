# TrustTrace — Architecture and technical reference

TrustTrace issues and verifies co-curricular micro-credentials. A student uploads a certificate;
the server reads and checks it; the student's institution (and the event organiser, if it is another
registered institution) reviews it; the institution **signs** the credential with its own key; the
credential can be **registered on a permissioned blockchain**; anyone can **verify** it from a QR
code or a shared link. This document describes what is implemented in the repository today and
what is simulated or not yet production-ready. Stage-by-stage history: `docs/STAGE2.md` …
`docs/STAGE9C.md` and `docs/STAGES_9D_TO_17.md`.

## 1. System overview

```
 Student / Registrar / Recruiter / Operator
        │                    │
   React web app        Flutter mobile app          (same API, same verification rules)
   (dist/, served by       (iOS / Android /
    the API server)         macOS)
        └─────────┬──────────┘
                  ▼
        Node.js + Express API (server/index.js)
        ├─ auth, roles, institution scoping, rate limits, audit log (hash chain)
        ├─ certificate scanner: OCR → parser → forensic gates → outcome
        ├─ review workflow (student's institution + organiser institution → Operator)
        ├─ Credential v2: canonical JSON + institution ECDSA P-256 signature
        ├─ institution keyring (AES-256-GCM encrypted private keys, file + lock)
        ├─ verification (signature, registry, revocation, expiry, chain status)
        ├─ blockchain adapter ─────────► Hyperledger Besu (IBFT 2.0, local, 4 validators)
        │                                 TrustTraceCredentialRegistry.sol
        ├─ IPFS adapter ───────────────► off | local mock | Pinata (public assets only)
        └─ storage ────────────────────► MongoDB (production) | local JSON (dev / isolated demo)
                                          original certificates: encrypted files (local/S3/off)
```

## 2. Technology stack

| Layer | Technology |
| --- | --- |
| Web | React 18, Vite 5, Tailwind CSS, Chart.js/D3 (skill graphs), jsQR, PWA (Workbox) |
| Mobile | Flutter (Dart), Hive local store, camera/QR scanning, the same canonical format and P-256 checks as the web |
| API | Node.js 22, Express 4, Helmet CSP, JSON bodies with per-route size limits |
| Crypto | Node `crypto`: ECDSA P-256 (credential signatures), AES-256-GCM (keyring, originals), SHA-256, scrypt (passwords), HS256 JWT sessions with refresh tokens |
| OCR / scanner | macOS Vision helper (`server/ocr/vision_layout`, local), optional Google Vision / Gemini (off unless configured), sharp (image forensics) |
| Blockchain | Hyperledger Besu 26.11 (IBFT 2.0 proof-of-authority), Solidity 0.8.28, ethers v6 |
| IPFS | adapter with `off`, local `mock`, `pinata` providers (CIDv1) |
| Data | MongoDB (Mongoose) in production; local JSON file for development and the isolated demo |

## 3. Roles and permissions

| Role | What it can do | Scope |
| --- | --- | --- |
| **Student** | sign up (email confirmation), choose institution, upload certificates, see scan results, keep/share credentials, QR and links, privacy, original-file sharing, delete own records | own records only |
| **Registrar** (`admin`) | approval by the Operator; review drafts (approve/reject with reason), direct issuance (optional expiry), revoke/reinstate, see own institution's students and credentials, first signing key set-up | own institution only (other institutions' records answer "not found") |
| **Recruiter** | approval by the Operator; verify QR/links/files, talent search (opt-in students), shortlist, open an original only if the student shared it | public / shared data only |
| **Platform Operator** | institution registry and requests, account approvals, escalated (disputed) reviews, signing keys (set up / rotate / compromise), blockchain issuers and anchoring, public IPFS assets, audit log | platform-wide; created only with `scripts/create-operator.mjs` |

**Developer Mode** (hidden):

- **Opening it:** seven quick taps on the version label, then the developer key
  (`DEVELOPER_ACCESS_KEY` or `DEVELOPER_ACCESS_KEY_FILE`, compared in constant time, 6 tries per
  15 minutes).
- **What it gives:** a 12-hour developer token that allows the hidden demo accounts (`isDemo`)
  to be listed and used.
- **Isolated local demo only:** with a key-obtained token it can also create, rename and reset
  synthetic Registrar, Recruiter and Operator accounts. These
  routes don't exist anywhere else.

Every refusal by a role or ownership check from a signed-in user is recorded in the audit log as
`security.access_denied` (throttled to once per user/route per 10 minutes). The full route list with
its guard is in §11.

## 4. Credential lifecycle and verification

1. **Upload** (`/api/certificates/verify-upload`): the file (PNG/JPEG/WebP/PDF ≤ 15 MB) is scanned;
   the result is sealed into a short-lived `scanToken` (HMAC) so the client can't alter it.
2. **Draft** (`/api/credentials/issue`): auto-verified uploads can be signed straight away; anything
   uncertain — or anything the student sends for review — becomes a **Draft** for the registrar. A
   certificate naming another registered institution as organiser is reviewed by **both**; if they
   disagree it escalates to the **Operator**, whose decision is final.
3. **Signing**: the approving institution signs the canonical Credential v2 (`shared/credentialV2.js`)
   with its **own** P-256 key (`did:trusttrace:institution:<code>#key-<n>`). No personal data is in the
   subject: each credential has a fresh pseudonymous subject DID.
4. **Blockchain** (if configured): the credential hash and a pseudonymous reference are registered
   on the local Besu chain; states `submitting → pending → confirmed | failed` — never reported as
   confirmed before the transaction is mined. Revocation/reinstatement are mirrored on-chain; drift
   between the record and the chain is detected and corrected (Stage 15).
5. **Verification** (`/api/verify`, `/api/verify/status`, web/mobile on-device checks): signature
   (with the public key registry `/api/did/registry`), registry match, revocation, expiry
   (`validUntil`), institution key status (a compromised key fails), and — separately — the chain
   record. QR codes: "Quick scan" short links (`/v/<code>`, expiring, revocable) and "Offline QR"
   (signed data, no personal data; live status when online).

## 5. Certificate scanner (AI-assisted detection)

`server/services/aiScanner.js` runs eight gates and decides with a documented policy
(`decideOutcome`, docs/STAGE3.md):

- **rejected** — only reliable evidence: the printed recipient is clearly someone else (server OCR,
  confident, no word in common, the account name nowhere on the page); the file declares AI
  generation in its metadata; the exact file is already registered to another student.
- **review** — anything a person should look at (forensic signs of editing, partial name match,
  an impossible or missing date, a different printed recipient, student edits after the scan …).
- **inconclusive** — an essential check could not run (unreadable/blurred image, no OCR).
- **verified** — every essential check ran and found nothing. *Not proof of authenticity.*

Weak signals (vision-model opinions, template similarity, filenames, decorative text, uncertain OCR)
never reject on their own. Evaluation (synthetic only): 48-sample set — genuine false-rejection
0 %, forgeries stopped 96.2 % (25/26; most go to review, not outright rejection); Stage 16 adds
Malay, PDF, WebP, fonts/layouts, low quality, wrong recipient, impossible/future/missing dates,
AI-declared metadata and duplicates (`docs/STAGE16_DETECTION.md`). **No real-certificate accuracy has
been measured.**

## 6. Blockchain and smart contract

`contracts/TrustTraceCredentialRegistry.sol` (deployed on the local Besu network):

- `admin` (platform account) registers **issuer accounts** per institution
  (`registerIssuer(address, institutionRef)`, `setIssuerEnabled`).
- An enabled issuer calls `issueCredential(credentialRef, credentialHash)`;
  `revokeCredential` / `reinstateCredential` change status; `getCredential(ref)` returns hash,
  institution, issuer, timestamps, status. Custom errors (e.g. *already revoked*) revert.
- Only `bytes32` values go on-chain: `credentialRef = SHA-256(subject DID)`,
  `institutionRef = SHA-256(issuer DID)`, the credential hash. **No names, emails or student IDs.**
- The old `TrustTraceSBT.sol` (ERC-5192 token storing student DIDs) is **not deployed**; the
  "Ledger & Solidity" and transfer screens in the registrar portal are labelled as simulations.
- Local network: 4 validators, IBFT 2.0, chain id 20261201, RPC on 127.0.0.1 only, development keys in
  `blockchain/data` (git-ignored). The adapter refuses remote RPCs and public chain ids.

## 7. IPFS

`server/services/ipfs.js` + `ipfsClassification.js`: only explicitly classified **public,
non-personal** assets (blank templates, logos, public metadata). Each upload needs an attestation
(public, no personal data, not an original certificate), passes MIME/magic-byte, size and
PII/secret checks, and is verified after upload (content hash ↔ CID). Original certificates are
never uploaded. Provider `off` by default; the isolated demo uses the local **mock** (nothing leaves
the computer). Pinata needs credentials and explicit approval (not configured).

## 8. Key management

- **Institution keys** (`server/crypto/institutionKeys.js`): P-256 private keys encrypted with
  AES-256-GCM under a 32-byte KEK (`KEYRING_ENCRYPTION_KEY_FILE`, mode 600, outside the project).
  Every entry is checked against the KEK before use (wrong KEK → `KEK_INCORRECT`, damaged →
  `KEYRING_UNDECRYPTABLE`/`KEYRING_CORRUPT`); changes use a lock file, re-read and atomic writes;
  key ids are never reused; states only move forward (active → retired → compromised); signing never
  creates a key (explicit, audited set-up only); `ISSUING_DISABLED=true` = verification-only.
- **Database ↔ keyring identity** (`keyringBinding.js`, Stages 9C/11): the database records which
  keyring it uses and the keyring records which database it belongs to; another database's keyring,
  or a second/replacement keyring, is refused until adopted on purpose
  (`npm run keyring -- bind [--new-keyring]`).
- Backups: `npm run keyring -- backup/restore` (encrypted, mode 600, never overwrites, refuses unsafe
  places, keeps the replaced file; an older backup can't revive a compromised key).
- Sessions: HS256 JWT (30-minute access tokens) + rotating refresh tokens; passwords with scrypt.
- Original certificates: AES-256-GCM envelope per file (owner + object id in AAD).

## 9. Security controls (summary)

Helmet CSP and security headers; no `x-powered-by`; per-route body limits (413); JSON-only bodies;
CORS allow-list (production); per-route rate limits (login, sign-up, uploads, verification, keys,
chain, IPFS); role guards + object-level checks (cross-institution answers are "not found", and are
audited); generic sign-in/sign-up answers (no account enumeration); email confirmation for sign-up
and email changes; re-authentication for sensitive changes; append-only hash-chained audit log
(`/api/operator/audit/verify`); production refuses to start with missing secrets or without MongoDB;
local-only mode refuses any MongoDB URI. Stage 12 added a route inventory test (every route probed
anonymously and as each role), IDOR tests with real ids, token forgery tests and audited denials.

## 10. Data model (main collections)

`users` (role, institutionId, accountStatus, sessions, pseudonymous DID), `credentials` (state
Draft/Locked/Revoked, verifiableCredential, review, chain, original, validUntil), `institutions`
(code, status, signingKeys [public], chain issuer, history), `institutionRequests`,
`pendingRegistrations`, `shareLinks`, `auditLog` (seq + hash chain), `ipfsAssets`, `meta`
(databaseId, keyringId, counters). Legacy (pre-Stage-5) credentials stay verifiable under the
legacy rules; `scripts/migrate-stage2.mjs` / `migrate-stage5.mjs` migrate a database **copy**
(dry-run, apply with backup, rollback) — not run on the real database.

## 11. API reference (generated from `server/index.js`)

Guards are the route's middleware; object-level checks (ownership, institution) happen inside the
handlers. "Public" routes reveal nothing private (anonymous `GET /api/users` returns empty lists).

| Method | Path | Who may call it | Rate limit |
| --- | --- | --- | --- |
| GET | `/api/status` | Public | — |
| GET | `/api/taxonomy` | Public | — |
| GET | `/api/network` | Public | Booth mode only (isolated demo started with `booth`/`--lan`): the Mac's current Wi-Fi addresses; `{ lan: false }` otherwise |
| GET | `/api/did/registry` | Public | — |
| POST | `/api/verify/status` | Public | verify |
| GET | `/api/did/issuer` | Public | — |
| GET | `/api/events` | Public | sse |
| GET | `/api/auth/providers` | Public | — |
| POST | `/api/auth/login` | Public (more for signed-in) | login |
| POST | `/api/auth/developer/unlock` | Public (more for signed-in) | demo |
| GET | `/api/auth/developer/demo-accounts` | Public (more for signed-in) | — |
| POST | `/api/auth/demo-login` | Public (more for signed-in) | demo |
| POST | `/api/auth/register` | Public | register |
| POST | `/api/auth/register/confirm` | Public | signupConfirm |
| POST | `/api/auth/claim/verify` | Public | claimVerify |
| POST | `/api/auth/oauth/google` | Public | oauth |
| POST | `/api/auth/link/google` | Any signed-in user (object checks inside) | oauth |
| DELETE | `/api/auth/link/:provider` | Any signed-in user (object checks inside) | password |
| GET | `/api/auth/me` | Any signed-in user (object checks inside) | — |
| POST | `/api/auth/refresh` | Public | refresh |
| POST | `/api/auth/logout` | Public (more for signed-in) | — |
| POST | `/api/auth/verification-proof` | Any signed-in user (object checks inside) | upload |
| PUT | `/api/auth/profile/:userId` | Owner or own-institution registrar | — |
| PUT | `/api/auth/password` | Any signed-in user (object checks inside) | password |
| POST | `/api/auth/email-change` | Any signed-in user (object checks inside) | emailChange |
| POST | `/api/auth/email-change/confirm` | Public | emailChangeConfirm |
| DELETE | `/api/auth/email-change` | Any signed-in user (object checks inside) | — |
| DELETE | `/api/auth/account/:userId` | Owner or own-institution registrar | — |
| POST | `/api/wallet/recover` | Public | walletRecover |
| GET | `/api/users` | Public (more for signed-in) | — |
| GET | `/api/recruiter/search` | Role: recruiter | search |
| PATCH | `/api/users/:userId/talent-visibility` | Owner or own-institution registrar | — |
| GET | `/api/recruiter/:recruiterId/shortlist` | Public | — |
| POST | `/api/recruiter/:recruiterId/shortlist` | Public | — |
| PATCH | `/api/recruiter/:recruiterId/shortlist/:studentUserId` | Public | — |
| DELETE | `/api/recruiter/:recruiterId/shortlist/:studentUserId` | Public | — |
| GET | `/api/admin/access-requests` | Registrar or Operator | — |
| GET | `/api/admin/access-requests/:userId/proof` | Registrar or Operator | — |
| POST | `/api/admin/access-requests/:userId/decision` | Registrar or Operator | — |
| GET | `/api/institutions` | Public | — |
| POST | `/api/institutions/requests` | Any signed-in user (object checks inside) | institutionRequest |
| GET | `/api/operator/overview` | Operator | — |
| POST | `/api/operator/institutions` | Operator | — |
| PATCH | `/api/operator/institutions/:id` | Operator | — |
| POST | `/api/operator/institution-requests/:id/decision` | Operator | — |
| POST | `/api/operator/users/:userId/institution` | Operator | — |
| POST | `/api/admin/logo-registry` | Public | — |
| PATCH | `/api/admin/logo-registry/:id` | Public | — |
| DELETE | `/api/admin/logo-registry/:id` | Public | — |
| POST | `/api/certificates/verify-upload` | Role: student, registrar | upload |
| POST | `/api/ai/scan-certificate` | Role: student, registrar | upload |
| POST | `/api/credentials/issue` | Role: student, registrar | issue |
| POST | `/api/credentials/:id/review` | Registrar (linked institution) | — |
| POST | `/api/credentials/:id/approve-mint` | Registrar (linked institution) | — |
| PATCH | `/api/credentials/:id/state` | Registrar (linked institution) | — |
| PATCH | `/api/credentials/:id/privacy` | Any signed-in user (object checks inside) | — |
| POST | `/api/credentials/:id/revoke` | Registrar (linked institution) | — |
| DELETE | `/api/credentials/:id` | Any signed-in user (object checks inside) | — |
| GET | `/api/credentials/:id/original` | Any signed-in user (object checks inside) | original |
| GET | `/api/credentials/:id/original/content` | Any signed-in user (object checks inside) | original |
| PATCH | `/api/credentials/:id/original/sharing` | Any signed-in user (object checks inside) | original |
| GET | `/api/operator/reviews` | Operator | — |
| POST | `/api/operator/reviews/:id/decision` | Operator | — |
| GET | `/api/operator/blockchain/status` | Operator | — |
| POST | `/api/operator/blockchain/institutions/:id/register` | Operator | chain |
| POST | `/api/operator/blockchain/institutions/:id/enabled` | Operator | chain |
| POST | `/api/operator/blockchain/credentials/:id/anchor` | Operator | chain |
| GET | `/api/ipfs/assets` | Public | — |
| GET | `/api/operator/ipfs/status` | Operator | — |
| GET | `/api/operator/ipfs/assets` | Operator | — |
| POST | `/api/operator/ipfs/assets` | Operator | ipfs |
| POST | `/api/operator/ipfs/assets/:id/verify` | Operator | ipfs |
| GET | `/api/operator/keys` | Operator | — |
| POST | `/api/operator/institutions/:id/keys/initialize` | Operator | keys |
| GET | `/api/admin/signing-key` | Registrar (linked institution) | — |
| POST | `/api/admin/signing-key/initialize` | Registrar (linked institution) | keys |
| POST | `/api/operator/institutions/:id/keys/rotate` | Operator | keys |
| POST | `/api/operator/keys/compromised` | Operator | keys |
| GET | `/api/operator/audit` | Operator | — |
| GET | `/api/operator/audit/verify` | Operator | — |
| GET | `/api/admin/audit` | Registrar (linked institution) | — |
| POST | `/api/credentials/:id/try-transfer` | Any signed-in user (object checks inside) | — |
| POST | `/api/verify` | Public (more for signed-in) | verify |
| POST | `/api/share-links` | Role: student | shareLink |
| DELETE | `/api/share-links/:code` | Any signed-in user (object checks inside) | — |
| POST | `/api/benchmark/run` | Role: registrar | — |
