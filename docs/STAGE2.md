# Stage 2 — Permissions, institution registry, cross-institution review and audit log

Everything below is enforced by the server (`server/index.js`, `server/services/review.js`,
`server/services/audit.js`) and covered by `tests/stage2.test.mjs` and
`tests/stage2-migration.test.mjs`.

## 1. Who can do what

| Action | Student | Recruiter (approved) | Registrar (approved, linked) | Platform Operator |
| --- | --- | --- | --- | --- |
| Own account, credentials, share links | ✔ own only | own account | own account | own account |
| See a student's credentials | own | only shared links, or shortlisted students who are **visible in talent search** | own institution's students; certificates their institution reviews **as organiser** (without the student's ID, wallet, file hash or other records) | escalated reviews only |
| Review a draft (approve / reject with reason) | – | – | if their institution is the **student's institution** or the **organiser** | – |
| Final decision when institutions disagree | – | – | – | ✔ (reason required) |
| Revoke / change state / delete issued credentials | erase own (PDPA) | – | own institution only; not drafts under review; nothing while disputed | – |
| Approve recruiters | – | – | – | ✔ only |
| Approve registrars | – | – | same institution | ✔ |
| Institution registry and requests | request "not listed" | – | request "not listed" | ✔ (create, rename, codes, category, activate/deactivate; reasons recorded) |
| Shared logo & stamp registry | – | – | ✔ any approved registrar | – |
| Audit log | – | – | entries about their own institution | everything + chain verification |

Other access rules fixed in this stage:
- Student IDs are looked up only inside the registrar's own institution; a recruiter's
  lookup by an ID that two institutions share matches nothing (use the shared link).
- Issuing to another institution's student, or to an email belonging to any other account,
  gets one generic "no student of your institution" answer (no institution is named, and
  no second account is ever created for an email in use).
- A registrar cannot delete a student account while one of its certificates is disputed.
- Role, account status and institution can't be changed through profile or registration
  parameters; unknown institution ids are refused.

## 2. Cross-institution review

Example: a student of MSU submits a certificate for an event organised by UiTM.

1. When the certificate is **sent for review** (a draft), TrustTrace records two possible
   reviewers: the student's institution, and — if the certificate's issuing organisation
   exactly matches a *different* registered institution (name, acronym or former name) —
   that institution as **organiser**. No fuzzy matching. If the organiser is not in the
   registry, only the student's institution reviews it; that is **not** treated as fraud.
2. **Either** institution may decide first. Its decision (approve / reject, reason, reviewer,
   time) takes effect immediately: approve → signed and minted; reject → kept on record,
   revoked and private, with the reason shown to the student.
3. The other institution may then give its own decision once:
   - agrees → the case is **confirmed**;
   - disagrees → **conflict**: escalated to the Platform Operator, and the certificate is
     hidden from public sharing until decided.
4. The Platform Operator's decision (with a required reason) is **final**. Both institutional
   decisions stay on record unchanged; the final outcome records who decided and why.

Students without an institution: their drafts wait (`awaiting_institution`) with a clear
message to choose or request their institution. No registrar is assigned by guesswork.
When the student is linked (by choosing an institution, an approved request, or the
Operator), waiting drafts follow them to that institution's registrars. If the organiser is
a registered institution, it can review the draft meanwhile.

Self-uploaded certificates that pass every automatic check are still minted directly
(unchanged in this stage); the review applies to certificates sent for human review.

## 3. Institution registry

- Codes (`IPTA001`, `IPTS001`, …) are TrustTrace's own, unique, and **never reused**: a
  replaced code is retired (`codeHistory`) and can't be assigned again.
- Renaming keeps the former name (`nameHistory` + alias), so existing records and old text
  still match. Former names stay reserved against duplicates.
- Names and acronyms are checked against every institution's current and former names.
- Institutions are deactivated, never deleted; links from users and credentials remain.
- Rejecting an institution request requires a reason. Approving a request that duplicates an
  existing institution is refused with the existing entry to link to instead.
- Student IDs are unique **within** an institution (case and spaces ignored) and may repeat
  across institutions. Checked at sign-up confirmation, Google sign-up, institution changes,
  institution-request approval, Operator linking and placeholder creation.

### Entries to verify against official sources (not changed)

The 40 seeded institutions (20 IPTA, 20 IPTS) were entered from general knowledge in Stage
1A, not from an official list. They are left unchanged; please check them against the
Ministry of Higher Education (KPT) registers. Points worth checking first:
- IPTS classification of foreign branch campuses (Monash, Nottingham, Heriot-Watt, Curtin,
  Swinburne Sarawak, Xiamen) and of company-owned universities (UNITEN, UTP, UniKL, MMU).
- Current official names: Universiti Malaysia Pahang Al-Sultan Abdullah (renamed from UMP),
  Universiti Islam Antarabangsa Malaysia (also known as IIUM, which is not an alias yet).
- Acronyms that are blank in the seed list (Taylor's, Sunway, Monash, Nottingham,
  Heriot-Watt, Curtin, Swinburne, Limkokwing).
Corrections should be made by the Platform Operator in the registry (they are recorded in
the audit log), only where an official source supports them.

## 4. Shared logo & stamp registry

Any approved registrar may add, change or remove an entry (an event can involve several
institutions). Every change records who, when and from which institution, keeps the
previous values in `history`, and is written to the audit log. Removal marks the entry
removed; nothing is erased. Fields are validated (name, issuing body, type: 2–120 / 3–80
characters; minimum confidence 50–100). Client-supplied institution ids, file names or other
fields are ignored. The public status endpoint shows entries without staff ids or history.
No files are uploaded to this registry, and **no part of certificate verification reads it**
(checked by a test), so an entry cannot make a certificate pass.

## 5. Audit log

Append-only and hash-chained (`server/services/audit.js`):
- each entry: id, sequence number, time, actor (id + role), institution, action, target
  (type + id), decision, reason, sanitised details, `prevHash`, `hash`;
- `hash = SHA-256(canonical JSON of the entry without hash)`, so it covers the content, the
  sequence number and the link to the previous entry;
- entries are frozen in memory, no API changes or deletes them (any write method on the
  audit routes returns 405, for every role), and the MongoDB writer only inserts;
- details never contain passwords, tokens, keys, email addresses or documents (keys that look
  sensitive are dropped automatically); entries reference people by id.

Recorded: sign-up confirmation, Google sign-up, placeholder claims, password and email
changes, provider link/unlink, account approval/rejection and deletion, institution
creation/updates/(de)activation, institution requests and decisions, institution links and
changes, credential submission/issuance, review decisions, conflicts and final decisions,
state changes, revocation and deletion, and logo/stamp registry changes.

Viewing: the Platform Operator (Operator portal → Audit Log, with filters and "Verify chain");
registrars see entries about their own institution (`GET /api/admin/audit`).

**Limitations.** A hash chain shows that entries were changed, removed, inserted or
reordered — but someone with full write access to the database could rewrite the *whole*
chain consistently, or drop the newest entries. Detecting that needs the chain head
(`seq` + `hash`, shown in the Operator portal and returned by the verify endpoint) to be
copied somewhere they can't change. The planned Hyperledger Besu stage can anchor the head
periodically; nothing in this stage claims that anchoring exists. In the local JSON mode the
whole file is rewritten on every save, so file-level protection relies on the chain check.

## 6. Data migration

The server does **not** migrate Stage 2 data on start-up: everything Stage 2 adds is also
computed at runtime, so the app works on migrated and unmigrated data alike. The explicit,
reviewable migration is `scripts/migrate-stage2.mjs`:

```
cp -p server/data/trusttrace_db.json server/data/trusttrace-db.json /path/to/copy/
node scripts/migrate-stage2.mjs --data-dir /path/to/copy            # dry run (default)
node scripts/migrate-stage2.mjs --data-dir /path/to/copy --apply    # migrate the copy
```

It refuses to run on `server/data` (unless `--allow-live-data`). On the data folder it:
1. applies in memory the Stage 1A registry step the server itself would run on load (adds the
   registry; links users/credentials by **exact** name/acronym only; reports the rest);
2. adds review records to drafts, empty histories to logo entries, and one
   `system.migration_applied` audit entry;
3. checks that no user, credential, institution link, state, hash or signature changed
   (only empty `institutionId`s filled by exact matches, plus the loader's long-standing
   normalisations: missing account status → verified, lower-case emails), that counts match
   and that the audit chain verifies;
4. with `--apply` only: copies the original to `<file>.backup-<time>-before-stage2.json`,
   writes the result, re-reads and re-checks it. Running it again changes nothing.

Duplicate student IDs within an institution, and accounts or credentials without an
institution, are only **reported** — never fixed by guesswork.

Result on a verified copy of the current data (2026-11-30): 4 users and 2 credentials
preserved, 5 exact institution links, 0 unexpected changes, 0 duplicates, 0 unlinked, 3 logo
histories added, audit chain valid, re-read OK; a second run wrote nothing. The live files were
not touched (checksums unchanged).

**Rollback:** stop the server and copy the backup file back over the data file.
**MongoDB:** export the collections to a JSON store, migrate that copy with the script,
review the report, then import (or simply start the server, which works on unmigrated data);
keep the export as the rollback point.
