# TrustTrace — FYP demonstration guide

Everything here runs on your Mac with **synthetic data only**, in the isolated demo
(`~/TrustTrace_Demo_Data/Stage9C`). It never touches `server/data`, the project `.env` or MongoDB.
Technical background: `docs/ARCHITECTURE.md`. Isolation details: `docs/STAGE9C.md`.

## 1. Before the demonstration (5 minutes)

> **Exhibition / booth:** double-click **Start TrustTrace.command** (or `npm run booth`) instead of the steps below. It does all of them, also serves the iPad and phones on the same Wi-Fi, and keeps working when you switch networks. See [EXHIBITION.md](EXHIBITION.md).

```bash
cd ~/Downloads/TrustTrace
npm run build                          # only if the web code changed since the last build
npm run chain -- start                 # local Besu network (4 validators, 127.0.0.1 only) — optional but recommended
node scripts/demo.mjs check            # must print "isolated": true
node scripts/demo.mjs start --background
node scripts/demo.mjs status           # keyring healthy, binding bound, 2 keys
```

Open **http://localhost:3101** in Chrome. Use a second browser profile (or a private window) for a
second role at the same time.

Afterwards: `node scripts/demo.mjs stop` and `npm run chain -- stop`.

Without the blockchain (e.g. if Besu won't start): `node scripts/demo.mjs start --background --no-chain`.
Everything else works; the "Blockchain" rows say the layer is off (never "confirmed").

## 2. Demo accounts and Developer Mode (Stage 18)

The isolated demo has exactly **four pre-created, hidden accounts** (renamed in Stage 21).
They never appear on the sign-in or sign-up pages, and they can be used only through **Developer Mode**:

| Name | Role | Email | Notes |
| --- | --- | --- | --- |
| Demo Recruiter | Recruiter | `recruiter@trusttrace.com` | TrustTrace Sdn.Bhd |
| Demo Registrar IPTA | Registrar | `registraripta@trusttrace.com` | TrustTrace University IPTA (IPTA021) |
| Demo Registrar IPTS | Registrar | `registraripts@trusttrace.com` | TrustTrace University IPTS (IPTS021) |
| TrustTrace Operator | Platform Operator | `operator@trusttrace.com` | — |

TrustTrace never sends email to these four addresses. Credentials issued before the rename still
show the old institution names ("Synthetic Demo University Alpha" / "Synthetic Demo College Beta"),
because those names are part of what was signed.

**Opening Developer Mode.** On the sign-in page, tap **"TrustTrace v2.3.0"** (bottom of the page)
**seven times quickly** (under 1.5 s between taps). Enter the **developer key** and press
**Unlock**.

- **Where the key is:** `~/.trusttrace/demo-developer.key` (mode 600). Open that file yourself;
  it is never printed or shown in the app.
- **How it's created:** `node scripts/demo.mjs dev-key`. It is separate from the keyring KEK and
  from any Google, Gemini or Vision credentials.
- **Wrong keys:** they are refused, and 6 wrong tries lock it for 15 minutes.

**What Developer Mode gives you:**
- **One-tap sign-in** to each hidden account, which opens its dashboard. With Developer Mode
  unlocked, the email and password form also works for them.
- **Hidden demo accounts** management: *Rename*, and *New password* (generated, shown once,
  ends that account's sessions).
- **Create a synthetic demo account** for a Registrar (pick the institution), a Recruiter or a
  Platform Operator. It needs a reserved `.test`, `.example` or `.invalid` address. The password
  is shown once.
- **Exit** ends Developer Mode in that browser. It also ends on its own after 12 hours or when the
  demo server restarts.

**Where these controls work:** account management and demo emails exist only in the isolated
local demo, and only after the key is verified. Elsewhere those routes answer "not found".
Every action is recorded in the audit log (`developer.*`).

**Students** register normally:

1. **Create an account** → Student → details → university.
2. Open the confirmation link and enter the same password:
   - **Offline demo (default):** nothing is sent; the page says so. Run
     `node scripts/demo.mjs emails` in a terminal and open the printed link.
   - **Real email:** after the one-time Gmail set-up, start with `--email gmail`. The link arrives
     in the real inbox. See [EMAIL_SETUP.md](EMAIL_SETUP.md).

**Recruiters** can also sign up normally and wait for the Operator's approval. **Registrar and
Operator** accounts for the demo come from Developer Mode. Nobody can sign up as an Operator.
A public registrar sign-up still exists, but it gives no access until the Operator approves it.

**Passwords** of the three accounts: `~/TrustTrace_Demo_Data/Stage9C/demo-accounts.json` (mode
600), or set a new one in Developer Mode. Sessions end when the demo server restarts; sign in again.

## 3. Example certificates

`node scripts/demo.mjs samples` writes seven clearly fictional certificates to
`~/TrustTrace_Demo_Data/Stage9C/sample-certificates/` (already generated). Expected scanner results
(checked with the real scanner):

| File | Expected result |
| --- | --- |
| `1-genuine-english.png` | Verified |
| `2-genuine-malay.png` | Verified (Malay text, "14 Mac 2026") |
| `3-genuine-photo-quality.jpg` | Verified |
| `4-wrong-recipient.png` | **Review** — printed recipient is someone else |
| `5-impossible-date.png` | **Review** — "31 February" is not a real date |
| `6-blurred-unreadable.jpg` | **Inconclusive** — asks for a sharper photo |
| `7-cross-institution-beta.png` | Verified; if sent for review, **both** Alpha and Beta review it |

## 4. Recommended sequence (≈ 15 minutes)

**A. Upload → review → sign → chain → QR (the main story)**
0. Register a student: **Create an account** → Student → TrustTrace University IPTA. Then
   open the confirmation link (`node scripts/demo.mjs emails`, or your inbox in Gmail mode) and
   enter the password. Use the name **Demo Student Alpha** so the sample certificates match the
   account.
1. Student → **Upload Certificate** → `1-genuine-english.png`. *Expected:* "Verified — no
   problems in N checks", fields filled in.
2. Tick **Ask the registrar to review before minting** → **Submit for review**. *Expected:* a Draft
   "Sent to the registrar".
3. Registrar Alpha → Pending Approval Queue → **Approve, Sign & Mint**. *Expected:* it moves to
   Issued Credentials; the card shows "Signs with did:trusttrace:institution:ipta021#key-1".
4. Student Alpha → the credential → **Technical Proof**. *Expected:* ECDSA P-256 signature valid;
   Blockchain row "Registered on-chain · block N" (a few seconds after approval).
5. Student → **Share QR** → Quick scan. Recruiter → Verify → scan or paste the link → **Verify
   Candidate**. *Expected:* Verified; the student's private fields are not shown.
6. Open the link on a phone-sized window signed out (public page). *Expected:* "N of N credentials
   valid — signatures checked on this device".

**B. Suspicious upload → rejection with a reason**
Student uploads `5-impossible-date.png` (or `4-wrong-recipient.png`). *Expected:* Review, with the
reason. Registrar → **Reject** → give a reason. *Expected:* the student sees the reason; Operator →
Audit Log shows `credential.review_decision` with the reason.

**C. Recruiter search, profile, original**
Recruiter → Search → "Demo" → **Save to Shortlist**; **Verify & View Graph**. *Expected:* profile with
skills, no email/student id. **Original** is unavailable until Student → credential → original
sharing **on**; then the recruiter can open it (audited as `original.viewed`).

**D. Cross-institution dispute**
Student Alpha uploads `7-cross-institution-beta.png` with "Ask the registrar to review". Registrar
Alpha approves; Registrar Beta (other window) rejects with a reason. *Expected:* "Escalated" — the
Operator → **Escalated Reviews** decides (approve/reject with reason; final).

**E. Revocation and reinstatement**
Registrar → Issued Credentials → **Revoke** (reason). Re-open the student's QR link: *Expected:*
revoked / not valid (and on-chain status revoked after a few seconds). Registrar sets the state back
to **Locked**: valid again (on-chain reinstated).

**F. Expiry**
Registrar → Direct Admin Issuance → set **Expires on** (e.g. tomorrow) → issue. Verify it: valid, with
the expiry shown. (For an *expired* demonstration the automated test `tests/stage13-scenarios` uses a
2-second expiry — the UI only accepts future dates.)

**G. Blockchain unavailable**
`npm run chain -- stop` while the demo runs → issue a credential. *Expected:* signed and verifiable;
the chain row says the node is unavailable / registration failed — never "confirmed". Operator →
Blockchain tab shows the node state. Restart the chain and use **Register / re-check on-chain**.

**H. Compromised key**
Operator → **Signing Keys** → Alpha → **Mark compromised** (reason). *Expected:* Alpha's existing
credentials stop verifying; Registrar Alpha's issuance is refused ("signing key was marked
compromised"). Operator → **Set up new key** → `#key-2` (key-1 is never reused). *Do this last — it
invalidates the earlier credentials of the demo (they were signed by key-1).* To restore a clean demo
afterwards, restore the backup folder (§6).

**I. IPFS**
Operator → **Public IPFS** → publish a public logo (category "Public institution logo", asset key,
the three confirmations) → CID listed → **Verify integrity**. With `--no-ipfs` everything else still
works and nothing claims to be published.

**J. Unauthorised attempts**
As the recruiter, try an Operator URL/API; as Registrar Beta, try to revoke an Alpha credential.
*Expected:* refused / "not found"; Operator → Audit Log → filter **Denied attempts** shows them.

## 5. Troubleshooting

| Symptom | Fix |
| --- | --- |
| `check` says not isolated | read the listed problem; never edit `.env` to fix it |
| "A demo server is already running" | `node scripts/demo.mjs stop` |
| Blockchain row "unavailable" | `npm run chain -- start`, then Operator → Blockchain → re-check |
| Port 3101 busy | `node scripts/demo.mjs start --port 3102` |
| Signed out after restart | expected (new session secret) — sign in again |
| Upload says "Inconclusive" | use a clearer image (or the sample files) |
| Keyring not healthy | `node scripts/demo.mjs status`; restore the keyring backup (`docs/STAGE9C.md` §5) |
| Phone app can't reach the demo | the demo listens on 127.0.0.1 only; for a phone on Wi-Fi use `start --lan` (only on a trusted network) and set the server URL in the app |

## 6. Backups of the demo

- Keyring backups: `~/TrustTrace_Demo_Keyring_Backups/` (latest: `stage11-keyring-*.json`).
- Whole demo folder (no KEK): inside `~/TrustTrace_Backups/TrustTrace_pre-stage9D_*/demo-data-stage9C.tar`.
- KEK: `~/.trusttrace/dev-keyring.key` — keep a separate copy (password manager).

## 7. Questions a lecturer may ask (short answers)

- **Why a blockchain if you have signatures?** The institution signature proves *who issued what*; the
  permissioned chain gives an independent, append-only record of *registration and revocation* that
  no single database administrator can silently rewrite. Verification works without the chain;
  the chain adds tamper-evidence for status.
- **Why Hyperledger Besu / IBFT 2.0?** Permissioned (known validators = institutions/platform),
  immediate finality, zero gas, Ethereum tooling (Solidity, ethers). Public chains would expose
  data and cost money.
- **What is on-chain?** Only hashes and pseudonymous references (bytes32), issuer addresses,
  timestamps, status. No personal data (PDPA).
- **How is a fake certificate caught?** OCR + parser + eight checks (quality, layout, recipient,
  AI-generation signals, issuer/event, metadata, tamper forensics, consistency/registry). Only
  reliable evidence rejects automatically; everything uncertain goes to a human registrar.
- **How accurate is the AI?** Measured only on synthetic samples (0 % genuine false-rejection,
  96 % of forgeries stopped, mostly by routing to review). Real-world accuracy is **not** measured —
  that needs a labelled set of real certificates.
- **What if an institution's key leaks?** The Operator marks it compromised: its credentials stop
  verifying everywhere, signing stops, a new key version is created; old key ids are never reused;
  restoring an old keyring backup can't revive the key.
- **Can a student transfer a credential?** No — credentials aren't tokens; the registry stores a
  hash bound to a pseudonymous reference with no transfer function.
- **What happens offline?** The Offline QR carries the signed credential (no personal data) and is
  checked on the device; revocation needs a connection (shown as such).

## 8. Honest limitations to mention

Local development deployment only (no HTTPS hosting, managed secrets, production MongoDB, monitoring);
synthetic data only; scanner accuracy unmeasured on real certificates; the macOS Vision OCR is not
available on Linux servers; the in-app "Ledger" list in the registrar portal is a labelled
simulation (the real chain status is in each credential's proof and the Operator's Blockchain tab);
mobile app tested through automated tests and its service layer against the demo server — not on a
physical phone in this stage; operator tools are on the web (the mobile app shows a notice).
