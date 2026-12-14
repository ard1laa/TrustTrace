# Stage 6 — IPFS publishing of approved public assets

TrustTrace can now publish **explicitly approved, non-personal** assets — blank certificate
templates, institution templates and logos, approved non-personal metadata — to IPFS through a
replaceable provider adapter, with Pinata as the first real provider. Content is checked before
every upload, retrieved content is verified against its recorded hash, and pin status can be
checked. IPFS is **off by default**; no real upload has been made.

Code: `server/services/ipfs.js` (providers and service), `server/services/ipfsClassification.js`
(what may be published), `server/services/cid.js` (CID validation), the routes in
`server/index.js` (search "IPFS (Stage 6)"), the `ipfsAssets` collection in `server/db/adapter.js`.
Tests: `tests/stage6.test.mjs` (mock provider and a local mock of Pinata's API only).

## 1. What is never published

IPFS content is public and effectively permanent: anyone may keep a copy, so unpinning does **not**
delete it. Therefore nothing below is ever uploaded:

- original certificates (PDFs, images) — any file whose SHA-256 matches a certificate file the
  platform holds (scan hash, stored original) is refused;
- credentials and credential exports, review records, decisions, audit logs, account records;
- personal data — names, emails, student IDs, DIDs and wallet addresses of any TrustTrace user,
  any email address, Malaysian IC numbers, phone numbers, student pseudonyms
  (`did:trusttrace:subject:…`);
- secrets — private keys, JWTs/tokens, API keys, environment files, database URLs, any configured
  server secret value, wallet secrets; and files named like secrets (`.env`, `*.pem`, `*.key`,
  `keyring…`, `wallet…`, …);
- anything unclassified.

Student credentials keep their locally computed (simulated) `ipfsCid`; they are **not** uploaded.

## 2. Classification (deny by default) — before every upload

1. **Category:** one of `certificate-template`, `institution-template`, `institution-logo`,
   `public-metadata`, `project-asset`. Anything else → `UNCLASSIFIED`.
2. **Attestation:** `{ dataClassification: 'public', containsPersonalData: false,
   notAnOriginalCertificate: true }` exactly; otherwise `UNCLASSIFIED`.
3. **Type and size** from the content itself (magic bytes / valid JSON), per category:
   templates PNG/JPEG/WebP/PDF ≤ 5 MB; logos PNG/JPEG/WebP ≤ 1 MB; metadata JSON ≤ 256 KB.
   SVG, HTML, GIF, executables, plain text and mismatched declared types are refused.
4. **Not a certificate:** hash compared with every certificate hash on record → `ORIGINAL_CERTIFICATE`.
5. **No secrets / personal data:** pattern and known-value scan of the content (JSON fully; PDFs
   and images through their readable bytes, which include metadata); JSON keys that only occur in
   personal, credential, review, audit or account records are refused (`NOT_PUBLIC`).
Refusals never echo the matched value, and each refusal is recorded in the audit log
(`ipfs.upload_refused`, code and category only). The purpose text is checked as well.

## 3. Providers (`IPFS_PROVIDER`)

| Provider | Use | Upload | Retrieve | Pin status |
| --- | --- | --- | --- | --- |
| `off` (default) | everywhere unless set | refused (`503 IPFS_DISABLED`) | refused | — |
| `mock` | development, tests (refused in production) | stored in `<data folder>/ipfs-mock/<cid>`; CIDv1 raw sha2-256 | from that folder | pinned if present |
| `pinata` | real IPFS | `POST https://api.pinata.cloud/pinning/pinFileToIPFS` (multipart `file`, `pinataMetadata`, `pinataOptions {cidVersion:1}`; `Authorization: Bearer PINATA_JWT`) | `GET <PINATA_GATEWAY_URL>/ipfs/<cid>` (`x-pinata-gateway-token` if set) | `GET /data/pinList?cid=…&status=pinned` |

Adding another provider means implementing `upload`, `retrieve` and `pinStatus` in
`services/ipfs.js`. There is deliberately **no unpin or delete** operation; nothing is ever
unpinned or deleted automatically.

Safeguards: every request has a timeout (`IPFS_TIMEOUT_MS`, default 30 s); retrieval stops at the
recorded size; returned CIDs are validated (CIDv0 `Qm…` or CIDv1 base32 with sha2-256, codec raw
or dag-pb); for raw CIDs the CID must match the content's hash; errors carry only a code and a
plain message (never URLs, credentials or response bodies).

**Verification:** content fetched by CID is trusted only if its SHA-256 and size equal the
recorded values (and, for raw CIDs, the CID itself). A mismatch is reported (`409 IPFS_INTEGRITY`)
and audited (`ipfs.integrity_failed`).

## 4. Pinata credentials

- `PINATA_JWT` (and optionally `PINATA_GATEWAY_TOKEN`) are read only by the server, sent only to
  Pinata's API (the JWT) or gateway (the gateway key) — never to React, Flutter, browsers or any
  API response; not stored in the database, logs or audit entries (tested with a fake value).
- Production always uses Pinata's own API host; `PINATA_API_URL` can redirect it only outside
  production (the tests' local mock).
- `PINATA_GATEWAY_URL` may not contain credentials or query parameters.
- **Approval latch:** even with Pinata configured, uploads are refused until
  `IPFS_ALLOW_PUBLIC_UPLOADS=true` is set — the explicit decision to publish publicly and
  permanently. Retrieval and pin checks work without it.
- Production refuses to start with an incomplete IPFS configuration; unset (`off`) is fine.
No Pinata account was created and no real request was sent to Pinata or any IPFS service.

## 5. API (Platform Operator only, except the public list)

| | |
| --- | --- |
| `GET /api/operator/ipfs/status` | provider, enabled, uploads approved, configuration problems, categories |
| `POST /api/operator/ipfs/assets` | `{ fileBase64, fileName, mimeType, category, assetKey, purpose?, institutionId?, attestation }` → classify → upload → record. Same content under the same key → `409`; new content → next version. Body ≤ 8 MB; 60 per hour. |
| `GET /api/operator/ipfs/assets` | all records with pin and verification status |
| `POST /api/operator/ipfs/assets/:id/verify` | fetch by CID, verify against the recorded hash, refresh pin status |
| `GET /api/ipfs/assets` (public) | published assets: CID, hash, type, size, category, key, version, purpose, provider, institution, date — no internal ids or who uploaded |

No UI was added (the existing design is unchanged); the Operator uses these endpoints.

## 6. Database

New collection `ipfsAssets` (MongoDB) / array (JSON store), metadata only:
`id, cid, contentHash (SHA-256 hex), mimeType, size, category, assetKey, version, purpose,
provider, institutionId, createdAt, createdBy (internal), pinStatus, pinCheckedAt,
lastVerification`. The app never deletes these records (the MongoDB writer skips deletes for
this collection).

**Migration: none needed.** The collection starts empty; no existing record is read, changed or
moved; nothing runs at start-up beyond treating a missing list as empty (as for every other
collection). The JSON store gains `"ipfsAssets": []` the next time it is saved normally. Rollback:
the Stage 6 recovery point; an empty `ipfsAssets` list is ignored by earlier code.

## 7. Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `IPFS_PROVIDER` | off | off / mock / pinata |
| `IPFS_ALLOW_PUBLIC_UPLOADS` | – | `true` = approved to publish publicly (Pinata) |
| `PINATA_JWT` | – | Pinata API key (JWT), server-side secret |
| `PINATA_GATEWAY_URL` | – | dedicated gateway, `https://<name>.mypinata.cloud` |
| `PINATA_GATEWAY_TOKEN` | – | optional gateway access key |
| `IPFS_TIMEOUT_MS` | 30000 | per-request timeout |

## 8. Limitations

- Personal-data scanning of PDFs and images is limited to readable bytes (compressed PDF streams
  and text drawn into image pixels can't be read). That is why binaries also need the explicit
  category + attestation, the hash check against certificates, and Operator-only access.
- A template that contains the name of someone who isn't a TrustTrace user can't be recognised
  as personal by the known-value check (generic patterns still apply).
- Pinata CIDs for larger files are dag-pb (chunked); for those the content is verified by its
  recorded SHA-256 rather than by recomputing the CID.
- Unpinning would not remove public copies; this stage has no unpin or delete feature at all.
- Pinata's API details were taken from its public documentation (pin-file-to-ipfs, list-files,
  gateway access controls) and exercised only against a local mock; the first real use needs the
  account, keys and `IPFS_ALLOW_PUBLIC_UPLOADS=true` after your approval.
- Hyperledger Besu, smart contracts and on-chain records are later stages.
