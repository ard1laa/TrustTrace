# Stages 9D–18: completing TrustTrace for the FYP demonstration

This is the roadmap and the record of the final completion work. Every test result listed was
actually run; the counts are in §3. Background:

- Architecture: `docs/ARCHITECTURE.md`
- Demonstration: `docs/FYP_DEMO_GUIDE.md`
- Isolated demo: `docs/STAGE9C.md`

**Protections that held in every stage:**

- A verified backup was made first.
- Only synthetic data was used.
- `server/data` and `.env` are byte-identical to before.
- No MongoDB, paid service or public network was used; the only external connection was a
  dependency check (`npm audit`).
- Nothing was committed, pushed or deployed.
- The UI design is unchanged. Additions reuse the existing components and styles.

## 1. Roadmap

| Stage | Objective | Depends on |
| --- | --- | --- |
| 9D | Audit, baseline and verified backup | — |
| 10 | Demo platform: 127.0.0.1 binding, local IPFS mock, a demo-only registry on local Besu | 9C |
| 11 | One keyring per database: detect a second or replacement keyring | 9C |
| 12 | Security review (route inventory, IDOR, audited denials, dependencies) and fixes | 9D |
| 13 | Scenarios A–J as executable tests, including the real local chain | 10–12 |
| 14 | Browser E2E for all four roles; UI gaps in the Operator and Registrar portals | 10–13 |
| 15 | Mobile app against the live backend; chain drift reconciliation | 13–14 |
| 16 | Detection quality: wider synthetic cases and fixes | 12 |
| 17 | Documentation and FYP guide; final regression and safety checks | all |

## 2. Stage log

### 9D — Audit and baseline

- **Backup:** `~/TrustTrace_Backups/TrustTrace_pre-stage9D_20261202-010617`. It holds the project
  (1006 files, verified both ways), the git bundle (verified), the uncommitted patch, untracked
  files, and the demo data tar (no KEK).
- **Baseline:** backend 402/402, Flutter 163/163, the build and analysis all passing.
- **Gaps found by reading the code and docs:**
  - the Operator had no UI for keys, the blockchain or IPFS;
  - expiry could only be set through the API;
  - the demo listened on all interfaces;
  - two keyrings for one database went undetected;
  - simulated ledger and benchmark data were labelled as live;
  - real-certificate accuracy has never been measured.

### 10 — Demo platform

- **Implementation:**
  - The server takes a `HOST` setting (default unchanged). The demo uses `127.0.0.1`; `--lan`
    turns it off on purpose.
  - The demo uses the IPFS **mock** (`--no-ipfs` turns it off).
  - `node scripts/demo.mjs chain-setup` deploys a **demo-only registry** on the local Besu network,
    registers the synthetic institutions as issuers and anchors issued credentials. The project's
    own chain deployment is not changed.
  - `node scripts/demo.mjs samples` writes 7 synthetic example certificates.
- **Tests:** `tests/stage10-11.test.mjs` (Stage 10 part; the chain test runs on the real network).
- **Done when:** the demo is isolated, on 127.0.0.1, with the chain and IPFS working. Met.

### 11 — One keyring per database

- **Implementation:**
  - A keyring gets its own identity (`keyringId`), and the database records which keyring it uses
    (`meta.keyringId`).
  - A second or replacement keyring is refused (`other-keyring`, `KEYRING_DATABASE_MISMATCH`) by
    signing, set-up, rotation, compromise marking and restore.
  - After a genuine loss, `npm run keyring -- bind --new-keyring` adopts the new keyring. This is
    audited as `keyring.replaced`, and key ids continue rather than restart.
  - Keyrings bound in Stage 9C keep working and are upgraded by the next key change or by `bind`.
    The prepared demo was upgraded and backed up again.
- **Tests:** `tests/stage10-11.test.mjs` (Stage 11 part).
- **Done when:** a second keyring is refused everywhere and the upgrade path works. Met.

### 12 — Security review

- **Inventory:** 85 routes, probed anonymously, as a student, recruiter and registrar, and with real
  ids for IDOR checks.
- **Fixes:**
  - Refusals of signed-in users are now **audited** as `security.access_denied` (throttled). This
    includes cross-institution attempts, which are still answered "not found".
  - `POST /api/benchmark/run` failed with a 500 since Stage 9B (the probe keyring never set up its
    key).
  - The simulated transfer route crashed on Credential v2 records.
  - Simulated or modelled data was presented as live (the "Live IBFT & ESP32-S3" log, the
    "TrustTraceSBT.sol" title, "measured" TPS). These are now labelled honestly; text only.
  - Dependencies: `npm audit fix` (body-parser, cross-spawn, mongoose and others) and **sharp 0.35.6**
    (libvips CVEs in image processing). The 48-sample scanner evaluation is identical afterwards.
    11 advisories became 8, all in build or dev tooling: vite/esbuild dev server, glob/minimatch,
    solc's tmp. Those need major upgrades and were not done.
- **Tests:** `tests/stage12-security.test.mjs`.

### 13 — Scenarios A–J

- **File:** `tests/stage13-scenarios.test.mjs`. A–F and H–J run locally; G runs with the node down;
  A and E also run on the real Besu chain; it includes a drift-repair test.
- **Fix:** after a compromise, signing now says `KEY_COMPROMISED`, not "no key yet".

### 14 — Web application in a real browser

- **New Operator tabs:** **Signing Keys**, **Blockchain** and **Public IPFS**, built from the existing
  cards, chips and buttons.
- **Audit filters:** signing keys, keyring, denied attempts.
- **Registrar additions:** an optional **Expires on** field and a signing-key status line with a
  one-time **Set up our signing key**.
- **Fixes:**
  - A stall: pages now close their event stream when hidden. Old pages could exhaust the browser's
    six connections, so new requests waited 5 s or more and sign-ins after role switches hung.
  - The IPFS form lacked the required asset key.
  - The Keys list is reordered so institutions with keys come first.
- **Tests:** `tests/browser/demo-ui.e2e.mjs` (headless Chrome, real UI, all four roles, on a disposable
  copy with its own registry).

### 15 — Mobile app and chain consistency

- **Live test:** `flutter_app/test/live_backend_test.dart`, run by `node tests/browser/flutter-live.mjs`.
  It uses the app's own `ApiService` and `VerificationService` over real HTTP for all four roles: QR
  verification, revocation and reinstatement, institution isolation and errors. No device or
  simulator was involved.
- **Fix:** a revoke or reinstate that the registry contract refused (the chain was already
  different) is now **reconciled**. The server reads the chain, records the truth and moves the chain
  to the registry's state. The Operator's "re-check" does the same. Before this, the record stayed
  wrong indefinitely.
- **Test isolation fix:** test copies now deploy their own registry. Earlier copies shared the demo's
  registry and left one demo credential revoked on-chain; it was repaired with the new re-check.

### 16 — Detection quality

See `docs/STAGE16_DETECTION.md`.

- **Fixes:** Malay months; impossible, missing or future dates go to review; a different printed
  recipient goes to review.
- **Tests:** `tests/stage16-detection.test.mjs`.

### 17 — Documentation and final checks

- **Documents:** `ARCHITECTURE.md` (with a generated API reference), `FYP_DEMO_GUIDE.md`,
  `STAGE16_DETECTION.md` and this file; `STAGE9C.md` updated.
- **Final regression and safety checks:** see the Stage 17 report.

### 18 — Developer Mode and the three hidden demo accounts

- **Kept unchanged:** the existing seven-tap gesture (web and app), the key check, the 12-hour
  developer token (`x-developer-token`) and one-tap sign-in.
- **New key option:** `DEVELOPER_ACCESS_KEY_FILE` (a mode-600 file; a file others can read is
  ignored). `node scripts/demo.mjs dev-key` creates `~/.trusttrace/demo-developer.key` and never
  prints it.
- **Developer tokens** record how they were obtained: `via: key | auto | email`.
- **Management routes** `/api/auth/developer/accounts` (list, create Registrar/Recruiter/Operator
  with reserved `.test` addresses, rename, new password) and `/api/auth/developer/outbox` (the outbox route was removed again in Stage 19):
  - available only in local-only mode, outside production, with a key-obtained token;
  - otherwise they answer 404;
  - every action is audited.
- **Developer panel** gains these controls in the existing style.
- **`accounts-trim --yes`** backed up the demo database, then removed five pre-created accounts:
  two students, the Beta registrar, and the two built-in fresh-install accounts that had publicly
  known passwords.
  - Kept: the Registrar, Recruiter and Operator, now hidden (`isDemo`).
  - Credentials, keys, the keyring and institutions were kept.
  - The 4 earlier credentials still verify, valid and active on-chain, even though their students'
    accounts are gone. The app's own account deletion would have removed them (PDPA), but they
    were deliberately preserved as you asked.
- **Fixed along the way:** `chain-setup` now unlocks Developer Mode before signing in as the
  hidden Operator. Demo email links point at the demo itself.
- **Tests:**
  - `tests/stage18-developer.test.mjs`: 9 tests;
  - `flutter_app/test/developer_mode_test.dart`: the seven-tap gesture;
  - the browser E2E: 23 checks, including the gesture, the key, the hidden accounts, management
    and natural student sign-up;
  - the Flutter live test: 7 tests.

### 19 — Real email (Gmail) and a simpler Developer Mode

- **Real delivery:** `EMAIL_TRANSPORT=gmail` sends sign-up and account emails through your Gmail
  account (smtp.gmail.com:465, TLS) with a Google App Password. The App Password is read from a
  mode-600 file outside the project; a file other users can read is refused. Library: `nodemailer`
  10.6.3, with no known advisories.
- **The demo stays offline by default:** `start --email gmail` turns real delivery on.
  - `gmail-setup` asks for the address and App Password with hidden input and saves them to
    `~/.trusttrace/`.
  - `gmail-test --to` sends one test email.
  - `emails` shows the links saved in offline mode.
  - Offline sign-ups now say *"Offline demo: no email was sent"* (`delivery: offline`), and the
    server log states the email mode at start-up.
- **Removed:** "Demo emails" in Developer Mode, with its button, list and the
  `/api/auth/developer/outbox` route.
- **Unchanged:** one-tap sign-in, the hidden accounts, the key check and lock-out, and the
  sign-up token, expiry and password checks.
- **Tests:** `tests/stage19-email.test.mjs`, 9 tests against a local fake SMTP server. No real
  Gmail account was used.

## 3. Test inventory

| Suite | Command | What it covers |
| --- | --- | --- |
| Backend (all) | `npm test` (add `TRUSTTRACE_BESU_TESTS=1` with the chain running) | 22 files: API, security, every stage, scenarios A–J, detection |
| Real chain | `TRUSTTRACE_BESU_TESTS=1 node --test tests/stage7-chain.test.mjs tests/stage8-chain.test.mjs tests/stage13-scenarios.test.mjs tests/stage10-11.test.mjs` | the real local Besu network |
| Browser E2E | `npm run build && node tests/browser/demo-ui.e2e.mjs` | headless Chrome, all roles, 19 checks |
| Mobile service layer | `node tests/browser/flutter-live.mjs` | the Flutter app's services against the live demo copy |
| Flutter | `cd flutter_app && flutter test && flutter analyze` | widget, crypto and session tests |
| Scanner evaluation | `npm run eval:scanner` | 48 synthetic samples |

## 4. Needs your approval (not done)

- **Real database migration:** migrating `server/data` or importing it into MongoDB (Stage 2 and 5
  scripts, tested on copies only).
- **Production keys:** setting up production signing keys or a production KEK, which needs a secret
  store or KMS.
- **Paid or external services:** a Pinata account, Google Vision, Gemini, Resend email, Google
  sign-in (client IDs).
- **Deployment:** public hosting, HTTPS, a domain, persistent storage for the keyring and originals,
  MongoDB Atlas.
- **Hardware:** a physical phone test (needs `--lan` on a trusted network) and an iOS device build.
- **Operator housekeeping:** `chmod 600 .env` (recommended since Stage 8). Not done, because you
  asked for `.env` to stay unchanged.

## Stage 20 — Exhibition booth mode (2026-12-13)

- `npm run booth` / **Start TrustTrace.command** runs `node scripts/demo.mjs booth`. It:
  - builds the website only if sources changed;
  - starts Besu if needed, and falls back to no chain;
  - uses Gmail when it is set up and online, otherwise offline;
  - restarts the demo server with `--lan`;
  - opens Chrome and prints the addresses and a terminal QR;
  - watches for network changes.
- `booth-stop` / **Stop TrustTrace.command** stops the server and Besu.
- `app` (`npm run booth:app`) builds the iOS release for `http://<LocalHostName>.local:3101/api`, installs it with devicectl (retrying), and restores the Xcode stamps.
- `server/services/lanAddress.js`: the live private IPv4 address. It prefers en0, then en*, then bridge*. It never offers utun/VPN, loopback or public addresses. It is active only with `TRUSTTRACE_DEMO_LAN=true`, never in production.
- `GET /api/network` (public) → `{ lan:false }` or `{ lan, port, preferred, name, urls, connected }`.
- Emailed links in booth mode use the live IP (`publicAppUrl`). The address comes from the OS, never from the Host header.
- Web QR codes (`qrOrigin`/`refreshQrOrigin`) use the server's live IP when the page is on localhost.
- Flutter:
  - `ApiService.shareOrigin` feeds the QR codes;
  - the addresses the server reports are remembered (`booth_servers`);
  - after a network error the app tries them (at most every 15 s) and switches to one that answers.
- Tests:
  - `tests/stage20-booth.test.mjs`: 8 tests, including a real booth server reached on the Wi-Fi IP and the sign-up link using it;
  - `flutter_app/test/booth_network_test.dart`: 4 tests;
  - E2E `--booth`: the QR decodes to the Wi-Fi address.
- Guide: [EXHIBITION.md](EXHIBITION.md).

## Stage 21 — Final demo names (2026-12-13)

- `node scripts/demo.mjs accounts-rebrand --yes` (with `scripts/demo-brand.mjs`, `scripts/demo-accounts.mjs rebrand`). It is idempotent and backs up first.
- Institutions are renamed TrustTrace University IPTA / IPTS. Signed credentials are untouched: they keep the old issuer names, which are part of the signed bytes.
- There are four hidden accounts (recruiter@, registraripta@, registraripts@, operator@trusttrace.com). The IPTS registrar was created through the Developer Mode route.
- Sample certificates are regenerated with the new names; the earlier set was moved aside.
- The server never emails a hidden demo account (`sendEmail` wrapper).
- `accounts-trim` keeps renamed and Developer-Mode accounts.
- Tests:
  - `tests/stage21-rebrand.test.mjs` (4 tests);
  - the browser E2E and Flutter live tests read names from the demo copy.
