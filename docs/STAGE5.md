# Stage 5 — Institution keys, Credential v2, private subjects, wallet cleanup, both QR codes

The original architecture is kept: ECDSA on NIST P-256 (secp256r1), W3C Verifiable
Credentials, institution-specific issuers, pseudonymous subjects, and — later — a
permissioned Hyperledger Besu consortium chain holding Soulbound tokens with only a
credential hash and a pseudonymous reference. Nothing here talks to a blockchain yet
(the ledger is still simulated); no secp256k1, Ethereum wallet signing or public chain.

Code: `server/crypto/institutionKeys.js` (keyring), `server/crypto/credentialV2.js`
(sign/verify), `shared/credentialV2.js` (canonical form + Offline QR codec, used by server
and web), `flutter_app/lib/core/credential_v2.dart` (Dart mirror),
`server/crypto/ecdsaEngine.js` (legacy verification only), `server/services/stage5Migration.js`
and `scripts/migrate-stage5.mjs`, `scripts/keyring.mjs`.
Tests: `tests/stage5.test.mjs`, `flutter_app/test/crypto_test.dart`, `session_test.dart`.

## 1. Signing keys

| | |
| --- | --- |
| Algorithm | ECDSA P-256, SHA-256; signature = r‖s (64 bytes), base64url |
| One key per institution | `did:trusttrace:institution:<institution code>#key-<version>` (code lower-cased; e.g. `did:trusttrace:institution:ipta001#key-1`) |
| Generation | `crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })` — OS randomness. Created only by an explicit set-up since Stage 9B (audited: `institution_key.initialized`; docs/STAGE9B.md §3) — never by signing. Never derived from a seed; the old public seed is never used. |
| Who signs | The institution that acts: a registrar issuing → their institution; an approval → the approving institution (also the organiser institution, Stage 2); automatic verification of a student upload → the student's institution; an Operator's final approval → the institution whose review approved it. A student without an institution can't get a credential signed (it waits in review). Drafts are not signed. |
| States | `active` (signs; one per institution) · `retired` (after rotation; verifies only) · `compromised` (not trusted) |
| No fallback | Missing keyring key, unreadable keyring, an undecryptable entry, an inactive institution → `503`, nothing issued or half-recorded. Never the legacy key. |

## 2. Encrypted keyring

- File: `KEYRING_PATH` (default `<data folder>/keyring/institution-keys.json`, mode 600,
  git-ignored). Private keys only here — never in MongoDB, the repository, API responses,
  browsers or logs.
- Each private key (PKCS#8) is encrypted with AES-256-GCM under the keyring encryption key
  (`KEYRING_ENCRYPTION_KEY`, or `KEYRING_ENCRYPTION_KEY_FILE` for a mounted secret), with the
  key id as authenticated data. Each signature is self-checked against the recorded public key.
- Public keys are also written to the institution record (`signingKeys`) — the public key
  registry — so verification never needs the private keyring. `GET /api/did/registry`
  publishes every institution's DID document (current and historical keys) plus the legacy key.
- Key ids are never reused: if a keyring file were lost, the next key continues after the
  highest version the database knows, and keys whose private half is gone are retired.
- **Development:** `npm run keyring -- init-dev` writes a random key to
  `~/.trusttrace/dev-keyring.key` — outside the project since Stage 9B (never printed) — and shows
  the `.env` line to add. Without it the server runs but cannot issue (a start-up warning says so).
- **Production:** refuses to start without a valid keyring key unless `ISSUING_DISABLED=true`
  (explicit verification-only mode, which since Stage 9B blocks all signing). The key file must be
  mode 600 and outside the project, keyring and data folders.
- **Stage 9B:** keys are no longer created on first signing — an institution's first key is an
  explicit, audited set-up; the KEK is checked against every entry; changes are locked and
  re-read; see **docs/STAGE9B.md** (it supersedes the backup/restore notes below where they differ).

**Backup:** back up the keyring file (`npm run keyring -- backup --out <file>`) and the keyring
encryption key **separately** (e.g. a password manager / secret store, never next to the file).
Either alone is useless. **Restore:** `npm run keyring -- restore --from <backup>` with the
server stopped (Stage 9B; see docs/STAGE9B.md §5). **Rotate an institution key:** Platform Operator API
`POST /api/operator/institutions/:id/keys/rotate {reason}` (old key → retired, still verifies).
**Compromise:** `POST /api/operator/keys/compromised {keyId, reason}` (its signatures stop
being trusted; the Operator then sets up a new version — Stage 9B). **Change the keyring encryption key:**
set the new one, put the old in `KEYRING_PREVIOUS_KEYS`, run `npm run keyring -- reencrypt`,
update backups, remove the old. `npm run keyring -- status` lists public key ids only.
No paid key-management service is configured.

## 3. Credential v2 (canonical form — the specification)

```json
{
  "@context": ["https://www.w3.org/ns/credentials/v2"],
  "schema": "trusttrace-credential-v2",
  "id": "urn:trusttrace:vc:<credential id>",
  "type": ["VerifiableCredential", "TrustTraceMicroCredential"],
  "issuer": { "id": "did:trusttrace:institution:<code>", "name": "<institution name>" },
  "verificationMethod": "did:trusttrace:institution:<code>#key-<n>",
  "validFrom": "YYYY-MM-DDTHH:mm:ss.sssZ",
  "validUntil": null,
  "credentialSubject": {
    "id": "did:trusttrace:subject:<32 hex>",
    "achievement": { "title", "category", "issuingOrganization", "competencyDomain",
                     "attainedLevel", "masteryScore": 0-100, "result": text|null, "description": text|null },
    "event": { "organiser": text|null }
  },
  "credentialStatus": { "type": "TrustTraceRegistryStatus", "statusPurpose": "revocation" },
  "proof": { "type": "DataIntegrityProof", "cryptosuite": "trusttrace-ecdsa-p256-jcs-2026",
             "verificationMethod": "<same as above>", "proofPurpose": "assertionMethod",
             "created": "…", "proofValue": "<base64url r‖s>" }
}
```

**Signed bytes** = the canonical serialization of everything except `proof`:
1. Objects, arrays, strings, safe integers and `null` only (no floats, booleans, `undefined`).
2. Object keys sorted by UTF-16 code units; no whitespace.
3. Strings must be Unicode NFC, with no control characters (U+0000–U+001F, U+007F) and no lone
   surrogates — so the only escapes are `\"` and `\\` and every JSON library writes the same
   bytes. Issuance normalises text (NFC, control characters → space, trimmed, length-capped);
   the canonicalizer refuses anything else.
4. Dates are UTC `YYYY-MM-DDTHH:mm:ss.sssZ`.
5. Every field is always present; "not applicable" is `null`. Missing or extra fields are
   rejected, never defaulted.

**Credential hash** = `0x` + SHA-256 of the UTF-8 bytes (the value a Besu contract would
anchor). **Signature** = ECDSA P-256 over SHA-256 of the same bytes. `proof.verificationMethod`
must equal the signed `verificationMethod`, which must belong to `issuer.id`.

Covered: id, issuer DID and name, signing key id, subject reference, type, schema, every
achievement field, the event organiser, issue and expiry dates, and where status must be
checked. **Not signed (deliberately):** the current status (revocation changes over time — it
is checked in the registry), and personal data (name, student ID, email), which stay off-chain.

**What a valid signature means:** the signed data is unchanged and was signed by that
institution's key. It does **not** prove the certificate behind it is genuine (that is the
Stage 3/registrar process), nor that it is still valid (that is the registry/status check).
The API reports these separately (`step4_ecdsaMath` vs `step3_hashComparison`/`step5_tokenState`;
`signatureValid` vs `registryStatus`).

Byte-for-byte compatibility between the server (Node), the website and the Flutter app is
tested with server-signed fixtures including Unicode, emoji, quotes and backslashes
(`scripts/gen-credential-v2-fixtures.mjs` → `flutter_app/test/fixtures/v2/`).

## 4. DIDs and pseudonymous subjects

- New accounts: `did:trusttrace:subject:<32 random hex>` and a random wallet address — nothing
  derived from the email or student ID. No student private key or recovery phrase exists.
- Each v2 credential gets its **own** random subject reference (`subjectRef`), different from
  the holder's DID and from their other credentials, so credentials can't be linked to each
  other — or to a person — through on-chain references.
- The mapping (subject reference / holder DID / credential hash / token id → student) lives
  only in the off-chain record. It is resolved only for the student and registrars of the
  student's institution. Recruiter search and dashboards no longer return DIDs or wallet
  addresses; `/api/verify` won't resolve a DID, wallet, subject reference, credential hash,
  IPFS CID or token id for a recruiter or anonymous visitor; `/api/verify/status` answers only
  for an exact id + hash pair and names nobody.
- A Quick-scan link shows the holder's name because the student chose to share it — never
  their student ID, email, DID or wallet.
- Legacy DIDs (`did:trusttrace:student:<student id>`) are left untouched by the server; the
  migration replaces them and keeps the old value in `legacyDids` (staff-visible only).

## 5. Legacy credentials

Credentials signed before Stage 5 (shared key `did:trusttrace:university-registrar#key-secp256r1-1`):
- stay verifiable with the legacy public key — but only **registry-bound**: the presented
  credential must equal the registry record (hash and content); a re-signed or altered copy is
  `not_registered`/`mismatch`, because the legacy private seed is public;
- are labelled everywhere ("Legacy signature · registry-confirmed", `signingKey.legacy`,
  `LEGACY SIGNING KEY` status label);
- are never rewritten. There is no code path that signs with the legacy key (it has no signing
  function; its DID document lists no assertion method).
- In the apps, legacy credentials can only be shared with Quick scan (the Offline QR is v2-only).

## 6. Both QR codes

| | Quick scan (simple) | Offline QR (complicated) |
| --- | --- | --- |
| Content | `<origin>/v/<code>` — random code, expires after 30 days, revocable | `<origin>/verify#tt2=<base64url JSON>` — the signed v2 credential(s), compacted |
| Phone camera | Opens the browser verification page; no app needed | Same; the data is in the `#fragment`, never sent to any server |
| Checks | Server returns the shared credentials; signatures checked on the device with the institution keys; live status | Signatures checked on the device with the institution public keys (cached from an earlier visit when offline); when online, live status from `/api/verify/status` |
| Offline | Needs a connection | Shows "Signatures checked offline — live status unknown" / "status unknown (offline)" |
| Personal data | Name (chosen by the student); never ID, email, DID | None — the holder must be confirmed in person (student card or Quick-scan link) |
| Originals | Never | Never |

The Offline QR holds the student's most recent issued, public v2 credentials that fit a
phone-scannable code (≤1600 characters; typically 2). The retired first-generation format
(`#tt1=`, which embedded name, student ID and university) is refused with a clear message.
Both work in React and Flutter (same formats; Flutter "Quick scan"/"Offline QR" segments).
An open verification page re-checks when another Offline QR link replaces the fragment.

## 7. Migration (copies only — the real database is NOT migrated in this stage)

`scripts/migrate-stage5.mjs` never runs automatically; the server performs no migration on
start (tested: a legacy store is left exactly as it was). It refuses `server/data`.

1. Copy the data folder; verify the copy (checksums). Stage 2 must be applied to it first
   (`node scripts/migrate-stage2.mjs --data-dir <copy> --apply`).
2. Dry run: `node scripts/migrate-stage5.mjs --data-dir <copy>` (add `--reissue` to preview;
   signs against a temporary keyring copy — nothing written, no key stored).
3. Apply: `… --apply` (wallet cleanup + pseudonymous DIDs) or `… --apply --reissue` (also a v2
   copy of each issued legacy credential, signed by its institution; the legacy record is kept
   and only gains `supersededBy`). The original file is copied first to
   `<file>.backup-<time>-before-stage5.json` (and the keyring state to `…keyring`/
   `…keyring-absent`); every check runs in memory and nothing is written unless all pass:
   no credential content/hash/signature changed, no person or institution link changed, every
   reissue verifies and keeps its student and institution, zero wallet secrets remain.
4. Rollback: `… --rollback <backup file>` — restores the file byte-for-byte and restores (or
   sets aside, never deletes) the keyring.
MongoDB: export → migrate the JSON copy → verify → import (same as docs/STAGE2.md).

**Run on a copy of the current database (from the Stage 5 recovery point):** Stage 2 applied
(4 users, 2 credentials, all linked to institutions). Dry run: 8 wallet secret fields on 4
users; both known test credentials (`vc-a29e3b9f`, `vc-4db275bf`) — legacy signatures valid,
registry hashes match; nothing written, no key stored. Apply + reissue: 8 secret fields removed
(0 remain), 4 DIDs pseudonymous (old ones kept), both legacy credentials byte-unchanged and still
valid, two v2 reissues signed by `did:trusttrace:institution:ipts001#key-1` — valid, matching
hashes, tampering rejected, same student and institution, no personal data; no private keys in
the database; a server on the migrated copy reported all four registered and valid. Rollback:
byte-identical to the pre-Stage-5 copy; the Stage 2 backup equals the original. The copy and
its test key were deleted afterwards.

## 8. Wallet secret cleanup

Student "wallets" used to carry `privateKeyHex` and `seedPhrase` (derived from email + student
ID; never needed). Not institutional keys — those are untouched.
- New accounts never get them; every API response strips them (tested on all main endpoints).
- The website and the Flutter app remove them from a cached account on the device.
- The Flutter profile no longer has a "Recovery" row.
- Active stored records are cleaned only by the migration (§7); verified on copies: 0 fields
  left anywhere in active storage, login/wallet display/credentials/verification still work
  (tested on a migrated synthetic store). Historical backups are not touched.

## 9. Environment

| Variable | Purpose |
| --- | --- |
| `KEYRING_ENCRYPTION_KEY` / `KEYRING_ENCRYPTION_KEY_FILE` | keyring encryption key (32 bytes, base64/hex) — required to issue |
| `KEYRING_PREVIOUS_KEYS` | old keyring keys during a change |
| `KEYRING_PATH` | keyring file (persistent, backed-up disk) |
| `ISSUING_DISABLED=true` | verification-only mode: blocks all signing and key creation (Stage 9B) |
| `KEYRING_KEY_FILE_ALLOW_GROUP_READ=true` | accept a group-readable KEK file (mounted secrets only; Stage 9B) |
| `REGISTRAR_PRIVATE_SEED` | legacy only: needed just to verify credentials of a deployment that used its own seed |

`render.yaml` is unchanged (no deployment in this stage): deploying Stage 5 needs
`KEYRING_ENCRYPTION_KEY` and a persistent location for the keyring, or `ISSUING_DISABLED=true`.

## 10. Tests

`npm test` (server, throwaway data, test-only keys): keys (separation, P-256, encrypted at
rest, missing/wrong/corrupt keys fail safely, rotation, compromise, lost keyring, keyring-key
change, legacy can't issue), canonicalization (order, NFC, control characters, floats, dates,
missing/extra fields), signatures (every field, wrong institution key), privacy (DIDs, subject
references, no mapping for recruiters/public, status endpoint, no keys or secrets in any
response), drafts unsigned / approver signs, legacy labelling and registry binding, no
automatic migration, both QR types, migration dry-run/apply/reissue/rollback.
`flutter test`: Dart canonicalization and signature checks against server-signed fixtures,
web-built Offline QR verified in Dart and vice versa, share sheet with both QR types.
Browser (headless Chrome, phone emulation): both QR images decoded from the screen with jsQR
(as a camera would), opened signed-out; Offline QR verified online, offline (status endpoint
blocked) and forged; retired `#tt1` refused; no CSP violations.

## 11. Limitations / open points

- Revocation of an Offline QR credential can only be seen when the scanner is online.
- An Offline QR doesn't identify the holder (by design); a verifier must match the person.
- A browser that has never loaded TrustTrace can't open the verification page offline (the
  PWA must have been visited once to cache the app and keys).
- Legacy credentials remain signed with the public legacy key (registry-confirmed only) until
  reissued; legacy VCs still contain the name and student ID they were signed with.
- The keyring is a file; a hardware/managed KMS would be stronger (no paid service in scope).
- The ledger, Soulbound tokens and IPFS remain simulated; Besu integration is a later stage.
- The real database has not been migrated; wallet secrets remain in it until an approved run.
