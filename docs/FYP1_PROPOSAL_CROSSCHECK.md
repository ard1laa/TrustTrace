# TrustTrace — FYP 1 Proposal vs. the finished system

This checks the finished system (13 December 2026) against the FYP 1 proposal, *"TrustTrace: Design and
Development of Blockchain-Based Micro-Credential Verification with Social-Link Visualization"*:

- §1.3 Objectives, §1.4 Scope;
- §3.3.4 Requirements (Tables 3.2 and 3.3);
- §3.4 Design (block diagrams and UML), §3.5 Schedule.

Each row was checked against the code and the automated tests, not from memory.

**Status key:** ✅ Achieved · 🟡 Partly achieved, or achieved differently from the proposal · ❌ Not done

**Test evidence (13 Dec 2026):**

| Test suite | Result |
| --- | --- |
| Server tests (`npm test`, with the local blockchain) | 493 / 493 passed |
| Flutter app tests | 168 passed; 7 live-server tests skipped here and run separately (7 / 7 passed) |
| Browser end-to-end test, blockchain on and off | 23 / 23 passed each |

---

## 1. Project objectives (§1.3)

| # | Objective (summary) | Status | What was built | Evidence |
| --- | --- | --- | --- | --- |
| O1 | Secure, **permissioned blockchain ledger with smart contracts** for permanent, immutable, tamper-evident storage of credential metadata | ✅ Achieved, with one design change | A 4-validator **Hyperledger Besu IBFT 2.0** network runs locally (chain ID 20261201, zero gas). The Solidity contract `TrustTraceCredentialRegistry.sol` anchors each credential's SHA-256 hash and its status. An anchored record can't be altered or deleted, and a forged or edited credential no longer matches its hash. *Change:* revocation is recorded as a status change (Active → Revoked, reversible by reinstatement) rather than deleting a token. Only hashes go on-chain, never personal data. | `scripts/chain.mjs`, `contracts/TrustTraceCredentialRegistry.sol`, `tests/stage7-chain.test.mjs`, Stage 13 scenario tests (real chain + drift reconciliation), Operator → Blockchain tab |
| O2 | Open, web-accessible **public verification portal**: recruiters verify instantly by **scanning a dynamic QR code**, without contacting the registrar | ✅ Achieved | Students generate a **Quick-scan QR** (a short link that expires after 30 days) or an **Offline QR** (the signed credential itself). Anyone who scans it gets a public page that checks the ECDSA signature on their own device and asks the live registry whether the credential is revoked. No sign-in or registrar contact is needed. Booth mode serves it on the same Wi-Fi, and a public **https** link works on any internet. | `src/lib/portfolioQr.js`, public `/v/<code>` and `/verify` pages, E2E "Public QR page (signed out, phone)", Flutter QR verifier |
| O3 | Interactive **visualisation**: multi-axis **radar charts** and **force-directed node-link graphs** of competency clusters | ✅ Achieved | A **D3.js force-directed graph** (`D3CompetencyGraph.jsx`) links credentials and skills. A **Chart.js radar chart** (`CompetencyRadarChart.jsx`) shows the competency axes. Both appear in the Student portal, the Recruiter portal and the verification result. The mobile app has its own radar chart (`skill_radar.dart`). | `src/components/D3CompetencyGraph.jsx`, `src/components/CompetencyRadarChart.jsx`, `flutter_app/lib/widgets/skill_radar.dart` |

## 2. In-scope features (§1.4.3)

| # | In-scope item | Status | Notes |
| --- | --- | --- | --- |
| I | Cryptographic signing and verification of **W3C Verifiable Credentials** using PKI | ✅ | Credential v2 follows the W3C VC 2.0 data model (`@context` v2, `DataIntegrityProof`). Each institution has its own **ECDSA P-256** key with a DID (`did:trusttrace:institution:<code>#key-N`), held in an encrypted keyring. Keys can be rotated and revoked, and compromised keys are handled. |
| II | Smart-contract **minting and burning of non-transferable Soulbound Tokens** on a local permissioned network | 🟡 | An **ERC-5192** contract was written (`contracts/TrustTraceSBT.sol`), but the deployed contract is `TrustTraceCredentialRegistry`. It anchors and revokes credential hashes and has **no transfer function at all**, so credentials are non-transferable. It does not mint ERC-721/5192 tokens. The SBT version stored names and DID strings on-chain, which conflicted with the privacy rules adopted in Stage 7. The "try to transfer" demo is a **simulation** of the soulbound refusal. |
| III | Automated generation of secure, **dynamic QR codes** linked to verifiable on-chain metadata | ✅ | Quick-scan (expiring, server-issued) and Offline QR. Scanning checks the signature and the on-chain status. |
| IV | Interactive **force-directed graph** of skill relationships | ✅ | D3.js, in the web portals. |
| V | **Role-based access control** and **JWT authentication** | ✅ | Roles: Student, Registrar (per institution), Recruiter, Platform Operator. Short-lived JWT access tokens and refresh tokens. Cross-institution access is refused and audited. A route-inventory test checks that every private route refuses anonymous callers. |

**Out of scope (§1.4.3), respected:** no automatic grading, no national-ID or government sign-on, no
payments or crypto gateway, no job-portal sync, and no replacement of the registrar's degree database.
*Note:* the AI certificate scanner (an extra feature) gives the registrar **signals** only. It does not grade.

## 3. Functional requirements (Table 3.2)

| ID | Requirement | Actor | Status | How it is met |
| --- | --- | --- | --- | --- |
| FR1 | Registrars sign and issue **W3C-compliant Verifiable Credentials** | University Administrator | ✅ | Direct issuance in the Registrar portal, or approval from the review queue. The credential is signed with the institution's P-256 key and can carry an optional expiry date. |
| FR2 | Mint **non-transferable Soulbound Tokens** to anchor credential hashes on-chain | Consortium Ledger | 🟡 | Credential hashes **are anchored on-chain** (Besu registry) and can't be transferred. They are not ERC-5192 tokens (see In-scope II). |
| FR3 | Students have a **digital wallet** to store, aggregate and present achievements | Student Earner | ✅ | Web wallet, plus a **Flutter mobile app** (iPhone/iPad, installed and tested on real devices). Students upload certificates, see their status, choose what to share (selective disclosure) and use it offline from the cache. |
| FR4 | **Dynamic QR codes** pointing to on-chain verification | Student Earner | ✅ | See O2. |
| FR5 | Interactive **force-directed graphs** of competency clusters (D3.js) | Third-Party Recruiter | ✅ | Recruiter portal and verification result. |

## 4. Non-functional requirements (Table 3.3)

| ID | Attribute | Target | Status | Result |
| --- | --- | --- | --- | --- |
| NFR1 | Performance latency | Signature verification and rendering **< 1.5 s** | ✅ | ECDSA verification measured in **milliseconds**: the E2E public QR page checked 2 credentials in about 15 ms, and the result was on screen about 1.5 s after opening the page, including page load. The benchmark measures one verification on the host. |
| NFR2 | Data integrity | **ECDSA on secp256r1** | ✅ | All signatures are ECDSA P-256 (secp256r1), in the web app, the server (`ecdsaEngine.js`) and Flutter (`p256.dart`). Covered by the crypto tests on both server and app. |
| NFR3 | Usability | Responsive across mobile and desktop browsers | ✅ | Responsive web app and installable PWA. Flutter app on iPhone and iPad (portrait and landscape). Layout tests. Light/dark themes. |
| NFR4 | Scalability | **≥ 100 writes/second** on the permissioned ledger | ✅ **Measured: 100 writes/s** | `npm run measure:throughput` deploys a separate test copy of the registry on the local 4-validator IBFT network and anchors credentials from many issuer accounts. **2,000 writes: 100.0 writes/s** (10 full blocks, 20 s of chain time). **4,000 writes: 100.0 writes/s sustained** (20 blocks, 40 s). Peak block: 205 writes = 102.5 writes/s. Each write uses about 146,000 gas, and blocks were completely full, so the limit is the **block gas limit** (30 M gas per 2-s block ⇒ ceiling ≈ 102.5 writes/s), not the laptop. More headroom would need a higher block gas limit or a shorter block period (a network configuration change). Measured 13 Dec 2026 on one laptop running all 4 validators. |
| NFR5 | Data compliance | W3C Verifiable Credentials | 🟡 | Uses the W3C VC 2.0 **data model** and a `DataIntegrityProof`. The cryptosuite is **custom** (`trusttrace-ecdsa-p256-jcs-2026`), so third-party W3C verifiers can read the credential but can't check its signature without TrustTrace's verifier. |

## 5. Use cases (UML use-case diagram, §3.4.2)

| UC | Use case | Status | Notes |
| --- | --- | --- | --- |
| UC1 | Configure credential schema | 🟡 | The credential schema (Credential v2) and the skill taxonomy are **fixed in code**, and there is no schema editor in the Registrar portal. Registrars do manage achievement types, levels and expiry per credential, and institution logos via the logo registry. |
| UC2 | Issue Verifiable Credential | ✅ | FR1. |
| UC3 | Anchor hash as Soulbound Token | 🟡 | The hash is anchored on-chain; it isn't an ERC-5192 token (FR2). |
| UC4 | Manage digital wallet and portfolios | ✅ | FR3. Portfolio share links, per-credential visibility, QR codes. |
| UC5 | View interactive competency graph | ✅ | O3. |
| UC6 | Verify cryptographic signature | ✅ | O2 / NFR2. |

## 6. Architecture and design items (§3.4, §3.5)

| Item in the proposal | Status | What exists instead or in addition |
| --- | --- | --- |
| React.js web client (Administrative Portal, Student Wallet, Verifier) | ✅ | React + Vite, served by the Express server. Also a PWA. |
| Node.js Express backend, JWT Auth Guard | ✅ | `server/index.js`, `server/services/auth.js`. |
| **MongoDB** database | 🟡 | The MongoDB adapter is supported in code for production. The demo deliberately runs on an **isolated local JSON store**, so the real database is never touched. |
| **IPFS** for certificate metadata and templates | 🟡 | IPFS is integrated (a local mock, with Pinata supported), but only **public assets** such as institution logos are published. **Private certificate data is deliberately kept off IPFS**, because IPFS content is public and permanent. |
| DID registry | 🟡 | Issuer DID documents and a versioned key registry are served by the server and cached by the apps for offline checks. On-chain, each institution is registered as an issuer by the hash of its DID. Full DID documents are not stored on-chain. |
| ethers.js connection manager, SHA-256 hashing engine, ECDSA signer | ✅ | `server/services/` (chain, hashing, signing). |
| JSON Schema validator | ✅ | Credential v2 structure validation (`shared/credentialV2.js`). |
| Real-time push (Socket.io in the collaboration diagram) | ✅, different technology | **Server-Sent Events** (`/api/events`) with a 30-second polling fallback, in both web and mobile. |
| Credential state machine Draft → Signed → Anchored → Locked → Revoked | ✅ | Draft (review queue) → issued and signed → anchored on-chain → Locked. Revocation (and reinstatement) is recorded on-chain and audited. |
| **Hardware:** Raspberry Pi 5 local gateway | ❌ | Everything runs on the presenter's Mac. Booth mode serves the same Wi-Fi, and a public link serves any internet. |
| **Hardware:** ESP32-S3 + ST7789 TFT debug display (Figure 3.2) | ❌ | Not built. Chain status is shown in the Operator → Blockchain tab and by `npm run chain -- status`. |
| Phase 7: performance testing incl. **comparison with a traditional SQL database** | 🟡 | Verification latency **and ledger write throughput (100 writes/s)** are measured. The SQL comparison series on the benchmark page are still **modelled**. |
| Milestones 2–6 (contract deployment, DB/API integration, beta build, performance testing, final prototype) | ✅ | Latency and throughput both measured. |

## 7. Delivered beyond the proposal

- **AI certificate scanner and forensics.** OCR (English and Malay), layout and tamper checks, and date and recipient checks. It routes doubtful uploads to the registrar. Tested on 48 samples: 0% of genuine certificates wrongly rejected, 96.2% of forgeries stopped.
- **Registrar review queue.** Approve or reject with reasons, disputes, cross-institution co-review, expiry dates.
- **Recruiter talent search and shortlists.**
- **Per-institution signing keys.** Encrypted keyring with key rotation, compromise handling, keyring↔database binding, and backup and restore.
- **Tamper-evident, hash-chained audit log**, with an integrity check in the Operator portal.
- **Email verification for sign-up** (real Gmail or offline mode) and **Google sign-in**.
- **Hidden Developer Mode** (7 taps plus a key) with one-tap demo accounts.
- **Flutter mobile app** for iPhone/iPad: wallet, camera scanning, QR verifier and offline checks.
- **Exhibition booth mode.** One-click start, Wi-Fi switching, a full-screen QR, and a public https link for any internet.
- **Isolated demo environment.** Synthetic data, its own keyring and chain registry; never the real database or `.env`.

## 8. Gaps and recommended wording for the final report

1. **NFR4 (100 writes/s): measured and met (100.0 writes/s, 2,000 and 4,000 writes).** Mention that it sits at
   the ceiling set by the block gas limit (≈ 102.5 writes/s with 30 M gas and 2-s blocks), and that the
   benchmark page's comparison charts are still modelled.
2. **Soulbound tokens (FR2 / In-scope II):** describe the deployed design accurately. Hashes are anchored in a
   permissioned registry with no transfer function, which makes credentials non-transferable ("soulbound" in
   effect). ERC-5192 token minting was replaced for privacy. *(13 Dec 2026: the app's labels now match.
   The header badge reads "IBFT Registry", and messages say "signed and anchored on the blockchain".)*
3. **Hardware (Raspberry Pi 5, ESP32-S3 display):** not built. State that the prototype runs on a laptop.
4. **IPFS:** explain that private certificate data was kept off public IPFS on purpose, for privacy.
5. **Custom cryptosuite (NFR5):** say it follows the W3C VC data model with a TrustTrace-specific proof
   suite.
6. **MongoDB:** supported, but the demonstration used the isolated local store.

**Overall:** all **three objectives are achieved**. 4 of 5 functional requirements are fully met (FR2 partly),
and 4 of 5 non-functional requirements are fully met (NFR1–NFR4; NFR5 partly).
