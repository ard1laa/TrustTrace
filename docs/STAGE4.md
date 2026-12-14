# Stage 4 — Original certificate storage and sharing

Students can reopen the file they uploaded, and decide — per certificate — whether
approved recruiters may see it. Registrars reviewing a certificate can always see it.
Sharing is **off by default**, and QR verification never needs it and never shows it.

Code: `server/services/originalStorage.js` (encryption and storage drivers),
`server/services/originalFiles.js` (type, size and name checks), the routes and access
rules in `server/index.js` (search for "Original certificate files"),
`src/components/OriginalViewerModal.jsx`, `flutter_app/lib/widgets/original_viewer.dart`.
Tests: `tests/stage4.test.mjs` (33), `flutter_app/test/original_viewer_test.dart` (5).

## 1. Who can open an original

Checked on **every** request (`originalAccessFor`), so a change takes effect at once.

| Who | When |
| --- | --- |
| The student (owner) | Always — any state, including rejected, revoked or disputed |
| Registrar of the student's institution | Always for their students' certificates; does **not** depend on the sharing setting |
| Registrar of the organising institution | While their institution is the certificate's Stage 2 organiser reviewer (same scope as their dashboard); never the student's ID, wallet or file hash |
| Platform Operator | Certificates escalated to them (conflict) or decided by them |
| Approved recruiter | Only if the student shares the original **and** the certificate is issued (Locked), public, not disputed, and the student's account is active |
| Anyone else (other students, other institutions, pending accounts, signed-out visitors) | Never |

Everyone refused gets the same `404 ORIGINAL_NOT_AVAILABLE` whether the certificate
exists, isn't shared or was never uploaded, so guessing ids reveals nothing. Knowing a
credential id, DID, QR code or link grants nothing on its own.

Only the student can change sharing (`PATCH …/original/sharing`): not registrars,
recruiters or the operator. Every change is in the audit log (`original.sharing_enabled`
/ `original.sharing_disabled`); every view by someone other than the student is too
(`original.viewed`, with the viewer's role).

## 2. How a file is opened

```
GET   /api/credentials/:id/original            → metadata + a viewing grant (2 minutes)
GET   /api/credentials/:id/original/content    → the file
        headers: Authorization: Bearer <session>   X-Original-Grant: <grant>
PATCH /api/credentials/:id/original/sharing    { "shared": true | false }  (student only)
```

- The grant is encrypted and authenticated (AES-256-GCM), and bound to the user, the
  session, the credential and the stored object. It is refused for anyone else, any
  other session or file, after 2 minutes, or when put in the URL.
- The access rules are checked again when the file is fetched: a grant issued before
  the student turned sharing off no longer works.
- No token is ever placed in a URL; the file has no public address. The apps fetch it
  with headers and show it from memory (web: a `blob:` URL revoked on close; Flutter:
  bytes in memory). Nothing is cached: `Cache-Control: no-store, private`, no ETag, and
  the service worker never caches `/api`.
- The response is served with `X-Content-Type-Options: nosniff`, a sandboxing CSP and
  an `inline` Content-Disposition with the stored safe name.
- **Public verification never includes originals:** `/api/verify` (QR codes, links,
  DIDs, IDs) removes every trace of the original for every viewer, including signed-in
  recruiters and the owner. Recruiters see the "Original" button only in their
  authorised views (talent search and shortlist).

## 3. Storage

- **Outside the database.** The credential keeps only metadata and an opaque reference:
  `original = { objectId, ownerId, fileName, mimeType, declaredMimeType, size, sha256,
  uploadedAt, uploadedBy, storage, storageRef, encryption, sharedWithRecruiters,
  sharingUpdatedAt }`. API responses get a per-audience summary — never `objectId`,
  `storageRef` or key information (tested).
- **Encrypted before it is written anywhere.** Each file gets a fresh 256-bit data key
  (AES-256-GCM), wrapped with the master key `ORIGINALS_ENCRYPTION_KEY`. The object id
  and the owner are bound into the authenticated data, so a stored object cannot be
  swapped for another or re-attached to someone else. Key rotation:
  `ORIGINALS_PREVIOUS_KEYS` lets older files open after the key changes.
- **Drivers** (`ORIGINALS_STORAGE`):
  - `local` — private folder (`ORIGINALS_DIR`, default `<data folder>/originals`), files
    `0600`, never overwritten, never served by the web server. Default in development,
    using a generated key file next to the files (with a start-up warning). Development
    only.
  - `s3` — any S3-compatible **private** bucket (AWS S3, Cloudflare R2, Backblaze B2,
    MinIO, …) via AWS Signature V4 (checked against AWS's published example). No SDK, no
    presigned or public URLs: the server fetches and streams. The provider only ever
    receives ciphertext. Credentials stay on the server; errors never include the
    endpoint, bucket or keys.
  - `off` — default in production until configured: uploads are still checked, but
    files are not kept (the apps show no "Original" button).
  - `memory` — tests only; refused in production.
- Production refuses to start with an incomplete store (missing key, `s3` variables,
  non-HTTPS endpoint, `memory`); an unset store is allowed (`off`).
- No paid provider or real credentials are configured; the tests use the local driver,
  the in-memory driver and a mock S3 server.

## 4. Upload checks

Before a file is analysed or stored (`POST /api/certificates/verify-upload`):

- **Type from magic bytes**: only PDF (`%PDF-`), PNG, JPEG and WebP. SVG, HTML, GIF,
  HEIC, executables, archives and anything else → `415 UNSUPPORTED_FILE_TYPE`.
- **The declared type must agree**: a PDF called an image, or the reverse →
  `415 FILE_TYPE_MISMATCH`. An image labelled as another image type (phone pickers call
  everything `image/jpeg`) is stored as what it really is; the declared type is kept.
- **Size**: at most 15 MB (`413 FILE_TOO_LARGE`), inside the existing 22 MB body limit.
- **Safe names**: directories, control and reserved characters are removed; at most
  100 characters; the extension of the real type.
- **Object ids** are 128-bit random values; storage paths are built only from them
  (validated as 32 hex characters), so path traversal is impossible.
- Only uploads that can still be added to a wallet are kept (rejected scans are not).
- At issuance the stored file must still decrypt for that student and hash to exactly
  the file the scan analysed; otherwise issuance stops (`ORIGINAL_UNAVAILABLE`). The
  storage reference travels inside the scan token **encrypted**, so the client cannot
  read or change it, and a scan can't be used by another student.
- Logs never contain file contents, grants or tokens (tested).

## 5. Integrity and lifecycle

- The original is preserved byte-for-byte. Its SHA-256 equals the credential's
  `fileHash`. Each time it is opened it is decrypted (authenticated) and re-hashed; any
  change (edited, truncated or swapped file, wrong key) → `500 ORIGINAL_INTEGRITY_FAILED`,
  nothing is shown, and `original.integrity_failed` is written to the audit log.
- Originals are **never deleted automatically**: not on rejection, revocation, dispute,
  turning sharing off, or deleting the credential record. Deleting a credential keeps
  the encrypted file and records its storage reference in the audit entry
  (`details.originalRetained`). There is no delete operation in the storage layer.

### Decisions still needed (not implemented on purpose)

1. **Retention period** for originals of rejected, revoked and deleted credentials, and
   for uploads that were scanned but never added to a wallet (these are stored when the
   scan passes and stay unreferenced until a clean-up policy exists).
2. **PDPA erasure requests**: whether a student's "delete" should also erase the
   original, and how that interacts with keeping evidence for disputes.
3. **Who may delete** (operator only? with a second approval?), and logging of deletions.
4. Whether registrars of the organising institution keep access after their review
   is complete (currently yes, matching their dashboard).

## 6. Clients

- **Web**: student cards show "Original" and an "Original private / Original shared"
  toggle (same style as Public/Private); the viewer has zoom/fit for images and the
  browser's PDF viewer (page navigation, zoom) for PDFs, plus download and the
  owner's sharing switch. Registrars see "Original" in the review queue, cross-institution
  reviews and issued credentials; the operator in escalated/decided reviews; recruiters
  on a candidate's credentials reached through search or the shortlist. CSP change:
  `frame-src` allows `blob:` (for the PDF viewer only; the PDF is fetched by the app).
- **Flutter**: same endpoints and rules. Wallet tiles show "Original" and the sharing
  toggle; the registrar screen shows "Original" in reviews and issued credentials; the
  verifier shows "Original" for a verified candidate whose shared originals appear in the
  recruiter's search or shortlist data. Images: pinch-zoom and pan. PDFs: rendered
  page by page by iOS PDFKit in memory (swipe between pages, pinch-zoom).

### Limitations

- The Flutter app on **macOS** has no PDF renderer: it says so and points to the web
  app (images work everywhere).
- In the apps, a recruiter who reached a candidate **only** by scanning a QR code sees
  no "Original" button until the candidate appears in their search or shortlist (QR
  verification deliberately carries nothing about originals). The access rules are the
  same either way.
- Certificates added before Stage 4, and credentials issued directly by a registrar
  (no upload), have no original.
- Opening an original after the student stops sharing shows "not available" even if
  the recruiter's screen still showed the button (the screen updates on the next refresh).
- The local driver needs a persistent disk; on Render's free tier use `s3` (e.g.
  Cloudflare R2 or Backblaze B2 free allowances) or leave storage `off`.

## 7. Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `ORIGINALS_STORAGE` | `local` (dev) / `off` (production) | `local`, `s3`, `off`, `memory` (tests) |
| `ORIGINALS_ENCRYPTION_KEY` | dev key file | 32 random bytes (base64/hex); required in production and for s3 |
| `ORIGINALS_PREVIOUS_KEYS` | – | old keys after a rotation |
| `ORIGINALS_DIR` | `<data folder>/originals` | local driver folder |
| `ORIGINALS_S3_ENDPOINT`, `_REGION`, `_BUCKET`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY` | – | S3-compatible private bucket |
| `ORIGINALS_S3_PREFIX`, `ORIGINALS_S3_FORCE_PATH_STYLE` | `originals/`, `true` | object key prefix, URL style |
