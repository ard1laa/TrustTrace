# TrustTrace

Blockchain-anchored co-curricular micro-credentials with skill visualizations.
React web app + Node/Express API + Flutter mobile app, all sharing one API.

- **Credentials:** W3C Verifiable Credentials signed with ECDSA P-256, anchored as ERC-5192 Soulbound Tokens (simulated IBFT ledger, `contracts/TrustTraceSBT.sol`).
- **Certificate scanner:** eight checks before minting, with four honest outcomes (verified / needs review / unable to verify / rejected) and a reason for every flag.
- **Skill maps:** radar chart and force-directed graph whose axes follow the student's field of study (`shared/skillTaxonomy.js`).
- **QR verification:** short-link QR codes (`/v/<code>`) that scan from a distance; signatures are checked on the recruiter's device. An Offline QR option works with no connection.

**New here? Follow [README_LOCAL_SETUP.md](README_LOCAL_SETUP.md)** for a step-by-step setup and daily routine (or just run `./start.sh`).
Google sign-in setup: [docs/SOCIAL_SIGN_IN.md](docs/SOCIAL_SIGN_IN.md).

## Run locally

```bash
npm install
cp .env.example .env          # optional
npm run dev                   # web on :5173, API on :3001
```

Without `MONGODB_URI`, data is stored in `server/data/trusttrace_db.json` (git-ignored).
`npm run db:reset` wipes it back to the two demo accounts.

### Recruiter & university staff accounts

New recruiter and staff accounts start as **pending verification**. They must sign up with a
company / university email, or upload a staff or corporate ID (personal addresses like Gmail need the
ID; disposable inboxes are refused). A verified registrar approves or declines them under
**Account requests** in the registrar portal; the pending screen updates live when they do.

### Developer mode (demo accounts)

The demo accounts are hidden from the sign-in screen and locked in production.

1. Set `DEVELOPER_ACCESS_KEY` (and optionally `DEVELOPER_EMAILS`) in `.env`.
2. On the sign-in screen (web or app), tap the **TrustTrace v…** version label at the bottom 7 times.
3. Enter the key. The two demo accounts appear; tap one to sign in.

Signing in with an address listed in `DEVELOPER_EMAILS` unlocks the same panel without a key. During
`npm run dev` (not production) no key is needed.

| Role | Email | Password |
| --- | --- | --- |
| Recruiter | recruiter@company.com | recruiter123 |
| Registrar | registrar@university.edu | admin123 |

### Exhibition / offline laptop

```bash
npm run build && npm start    # serves the built app and API on :3001
```

The web app is an installable PWA (`vite-plugin-pwa` + Workbox): use the browser's *Install* /
*Add to Home Screen*. Open it once while online. Workbox then precaches the app shell, and IndexedDB
keeps the last dashboard data and the registrar's public key. The portal opens instantly on patchy
Wi-Fi, and Offline QR codes verify with no connection. After a deploy, users get a "New version ·
Refresh" prompt instead of a reload mid-task.

### Sessions

Sign-in returns a 30-minute access token and a 30-day rotating refresh token (`ACCESS_TOKEN_TTL_MINUTES`,
`REFRESH_TOKEN_TTL_DAYS`). Web (`src/lib/api.js`) and mobile (`ApiService`) refresh shortly before
expiry and after any `401 SESSION_EXPIRED`, then retry the request once. If the session can't be
renewed, the app returns to sign-in with "Session expired. Please log in again." Signing out ends the
session on the server. Changing your password signs out your other devices.

Email sign-up is confirmed by a link sent to the address (opened together with the chosen password);
no account exists until then, and every address gets the same "we sent an email" answer. Email sign-up
therefore needs email delivery — for local development set `EMAIL_TRANSPORT=outbox` and open the link
from `server/data/outbox/`. Google sign-up is immediate (Google verifies the address).

Sensitive account changes need re-authentication — the current password, or a fresh sign-in with the
linked Google account: changing the sign-in email, setting a first password on a Google-only account,
and linking or unlinking Google (the last sign-in method can't be removed). Confirming an email change
signs out every other session. A new email only becomes active after the link sent to it is opened (single use,
1 hour); until then the old address keeps working. Only the account owner can change their email.
Access tokens are accepted in the `Authorization` header only, never in URLs.

### Permissions, cross-institution review and audit log (Stage 2)

Registrars act only on their own institution's records, plus certificates their institution
reviews as an event's organiser. Either institution may approve or reject (with a reason); if
they disagree, the Platform Operator makes the final decision and both institutional decisions
stay on record. Important actions go into an append-only, hash-chained audit log. Details,
the permission table, limitations and the data-migration plan: [docs/STAGE2.md](docs/STAGE2.md).

### Certificate detection (Stage 3)

Only reliable findings reject automatically (a clearly different recipient name, a file that
declares it was AI-generated, a file already registered to another student). Image-forensics
signals, template similarity, file names, model opinions and missing online records send the
certificate to a registrar instead, with an explanation. Every check reports whether it ran,
how certain it is and the evidence behind it. Details and the measured results:
[docs/STAGE3.md](docs/STAGE3.md).

### Original certificate files (Stage 4)

The uploaded file is kept unmodified and encrypted outside the database (local folder in
development, any private S3-compatible bucket in production, or off). The student can reopen
it and decide per certificate whether approved recruiters may view it (off by default);
reviewing registrars can always view it. Every request is authorised by the server, nothing
has a public URL, and QR verification never exposes originals. Details, storage settings and
the retention decisions still open: [docs/STAGE4.md](docs/STAGE4.md).

### Signing keys, Credential v2 and both QR codes (Stage 5)

Every institution signs with its own ECDSA P-256 key (`did:trusttrace:institution:<code>#key-N`),
kept encrypted outside the database; the old shared key can only verify older credentials. New
credentials use a canonical "Credential v2" format whose subject is a random pseudonymous reference
— no name, student ID or email is signed, so future blockchain records stay pseudonymous. Students
share either a **Quick scan** QR (short link, checked live) or an **Offline QR** (the signed
credentials themselves, checked on the scanning device even without internet). Details, migration
and rollback: [docs/STAGE5.md](docs/STAGE5.md).

### IPFS publishing (Stage 6)

Approved **public, non-personal** assets (blank certificate templates, institution logos, approved
metadata) can be published to IPFS through a replaceable provider (Pinata first; a local mock for
development and tests). Every upload is classified first — unclassified content, original
certificates, credentials, personal data and secrets are refused — and retrieved content is
verified against its recorded hash. Off by default; real uploads need explicit approval
(`IPFS_ALLOW_PUBLIC_UPLOADS`). Details: [docs/STAGE6.md](docs/STAGE6.md).

### Local blockchain (Stage 7)

A local four-validator Hyperledger Besu network (IBFT 2.0) and a minimal registry contract record
each issued credential's hash and pseudonymous reference, and whether it is revoked — no personal
data on-chain. The Stage 5 signature stays the proof of authenticity; verification reports
signature, registry and blockchain status separately. Off by default; local development only.
`npm run chain -- setup | start | deploy | status | stop`. Details: [docs/STAGE7.md](docs/STAGE7.md).

### Integration and readiness (Stage 8)

End-to-end tests across all stages and roles, the real-chain credential lifecycle, browser checks,
the keyring and database-migration readiness, and what is still needed before deployment:
[docs/STAGE8.md](docs/STAGE8.md). TrustTrace is demonstration-ready, not production-ready.

### QR codes

QR codes carry only a short link, `https://<host>/v/<code>` (e.g. `/v/4mrb9md7`). That gives a
sparse 29×29 code that scans from a distance. The scanner resolves the code through `/api/verify`,
downloads the signed credentials, and checks each ECDSA signature locally against the issuer DID.
Codes are derived from record IDs (`server/services/shareLinks.js`), so they survive restarts and
need no migration. The share sheet also offers an **Offline QR**, which embeds the signed claims for
recruiters with no connection. Older QR codes still scan.

## Database

MongoDB (via Mongoose) is the primary store when `MONGODB_URI` is set: users, credentials, the
admin approval queue, ledger logs, and registries. The first time the app connects to an empty
cluster, it migrates the local JSON data. Writes are diffed and only changed documents are written.

Each institution signs credentials with its own key from the encrypted keyring
(`KEYRING_ENCRYPTION_KEY`; keep the keyring file on a persistent, backed-up disk). The old shared
registrar key only verifies credentials issued before Stage 5 — see [docs/STAGE5.md](docs/STAGE5.md).

## Google sign-in

Full setup: [docs/SOCIAL_SIGN_IN.md](docs/SOCIAL_SIGN_IN.md). In short:
- Set `GOOGLE_CLIENT_ID` (+ `GOOGLE_IOS_CLIENT_ID`). Until you do, development servers show the button greyed out with a setup note, and production hides it. (Sign in with Apple was removed in Stage 1.)
- The server verifies every identity token (signature, issuer, audience, expiry).
- New users choose their account type in the normal sign-up steps. Recruiter accounts need Platform Operator approval; registrar accounts need approval from their institution (or the Platform Operator).
- An email that already has an account is never linked silently: sign in, then link from Profile → Security.

## Mobile app

```bash
cd flutter_app
flutter run --dart-define=API_BASE_URL=http://<computer-ip>:3001/api
```

The server address can also be changed in the app (Profile → Server connection). The wallet,
portfolio QR and recruiter verification all work offline from the Hive cache. Changes made on the
web appear on mobile immediately via `GET /api/events` (server-sent events).

## Tests

```bash
npm test               # API end-to-end: sessions, roles, Google (signed test tokens), scanner, QR privacy
npm run eval:scanner   # scanner accuracy on labelled samples (add your own in test-data/scanner/real/)
npm run test:flutter   # crypto parity, taxonomy, session refresh, sign-in buttons, layouts
```

The API tests start their own server with a throwaway data folder, so `server/data/` is never touched.

## Shared data

`shared/skillTaxonomy.js` (fields of study and radar axes) and `shared/emailDomains.js` are the source
of truth. After editing either, run `npm run gen:taxonomy` to regenerate the Dart copies.

## Scanner notes

| # | Check | Can lead to |
| --- | --- | --- |
| 1 | Image quality & readability: resolution, blur, contrast, readable text | Unable to verify |
| 2 | Document layout: photographed at an angle or in a 3D scene (`sceneDetector.js`) | Review |
| 3 | Recipient name vs. the account | Rejected (clearly different), Review (partly matches), Unable to verify (unreadable) |
| 4 | AI-template content (known fake issuers and signatories); a vision model's opinion only triggers review | Rejected / Review |
| 5 | Issuer & event: online cross-check, websites that don't exist | Rejected (known fictional) / Review |
| 6 | File metadata: AI image-generator signatures | Rejected |
| 7 | Tamper forensics on the **name, date and title**: multi-quality error level analysis, sensor-noise mismatch, pasted background patches; name alignment, tilt and in-sentence font size; PDFs: editor tools, incremental edits, overlaid text boxes | Rejected (strong) / Review (moderate) / Unable to verify (name region not analysable) |
| 8 | Consistency & registry: future dates, date vs. title year, same file or certificate number already registered to another student | Rejected (same file) / Review |

Outcomes:
- **Verified** means every check ran and found nothing. It is not proof of authenticity.
- **Review** and **Unable to verify** go to the registrar queue with the reasons listed.
- Changing the auto-filled title, issuer, date or result before submitting also sends it to the registrar, with the edit recorded.
- Scan results travel as an HMAC-signed scan token (24 h), so issuing works after a long pause or a server restart.

Notes:
- Text positions come from Google Cloud Vision (`GOOGLE_VISION_API_KEY`), the macOS Vision helper (`server/ocr/vision_layout`, rebuild with `npm run build:ocr`), or Gemini. Without any of them, region forensics can't run and uploads come back as "Unable to verify automatically".
- On some macOS releases Apple's *accurate* text model is unreliable: it can fail (`e5rtError`) or silently drop whole lines. The helper runs both the accurate and the *fast* recogniser and merges them: accurate lines first (better on script names), with the fast reader filling any lines that were dropped. If accurate fails outright, fast mode is used and remembered for 24 hours.
- Known blind spot: a name pasted on a patch exactly matching its background, in a different font, saved only once, leaves no pixel evidence. The optional Gemini check is the only signal for that case.
