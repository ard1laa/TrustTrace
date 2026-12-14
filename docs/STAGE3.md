# Stage 3 — Certificate extraction and detection

The workflow is unchanged: students upload; certificates that pass every reliable
automatic check are verified and minted; anything suspicious or uncertain goes to a
registrar (through the Stage 2 review, including the event organiser's institution and
Platform Operator escalation); only a few reliable findings reject outright.

Code: `server/services/aiScanner.js` (checks and verdict), `aiEvidence.js` (AI evidence
levels), `certificateParser.js` (field extraction), `eventCrossCheck.js`,
`ocrLayout.js`, `tamperForensics.js`. Tests: `tests/stage3.test.mjs` (mocked providers)
and `npm run eval:scanner` (labelled image set, local OCR).

## 1. When a certificate is rejected automatically (the documented threshold)

Only these findings can fail a check — everything else is a reason for a person to look:

| Finding | Why it is reliable |
| --- | --- |
| The recipient name is clearly someone else's | Read by the server's own OCR from an explicit "awarded/presented to …" line, confidently (or confidence not reported), sharing no word with the account name, and the account name appears nowhere on the page |
| The file declares it was AI-generated | C2PA/IPTC `digitalSourceType: trainedAlgorithmicMedia`, embedded generation parameters (prompt + steps + sampler), or a dedicated image generator (Midjourney, DALL·E, Stable Diffusion, …) named in the metadata |
| This exact file is already registered to another student | Identical SHA-256 |

Never a reason to reject on their own: image-forensics signals (error level, noise,
background patch, alignment, font metrics), PDF structure, template similarity, a file
name, a vision model's opinion, a missing online record, a photographed certificate.

## 2. Check results

Every check reports `status` (what the apps display: pass / warn / inconclusive / fail /
skipped) plus:

| Field | Meaning |
| --- | --- |
| `result` | passed · warning (passed with a note) · failed · inconclusive · requires_review · not_performed |
| `performed` | false when the check could not run or is turned off |
| `essential` | an essential check that can't run makes the outcome "inconclusive" |
| `requiresHumanReview` | this check alone sends the certificate to a registrar |
| `certainty` | high / medium / low / null — how far the finding can be relied on |
| `evidence` | the indicators behind it, each with its strength |

Outcome: any failed check → rejected; any warning → review; any essential check that
couldn't run → inconclusive; otherwise verified. The confidence shown for a verified
certificate is at most 90%, and every result carries the disclaimer that automatic checks
cannot prove a certificate genuine or forged.

The eight checks: 1 image quality (essential), 2 document layout (optional), 3 recipient
identity (essential), 4 AI-generated content (essential), 5 issuer & event online
(optional), 6 file metadata (essential), 7 tamper forensics (essential), 8 consistency &
registry (essential).

## 3. Extraction

`forensics.extraction` gives each field with how it was obtained:
`{ value, status: found | low_confidence | not_found | unreadable, confidence, source: ocr | vision-model | filename }`.
"unreadable" means the certificate has the slot (e.g. "certify that", "Date:",
"Certificate No:") but nothing legible in it; "not_found" means it isn't printed.
Fields: title, recipient, issuer, organiser ("Organised by …"/"Anjuran …"), event name,
issue date, event date (including ranges such as "12–14 March 2025"), certificate number,
signatories (name + designation; a signature that is only an image is reported as
unreadable, never guessed). English and common Malay wording are recognised. A title
taken from the file name is labelled `source: filename`. The issuer is never filled in
from the student's own university. The OCR text and per-line confidence are kept
(capped) for the reviewer; the uploaded file is never modified.

## 4. AI-generated certificates

`forensics.aiAssessment.level`:
- **confirmed** — a strong indicator (the file declares AI generation; see §1). May be
  rejected automatically.
- **strong_suspicion** — a moderate indicator (an AI vendor named in metadata; two or more
  known AI-template phrases) or weak indicators from two independent sources. Review.
- **inconclusive** — one weak indicator (an AI tool's export file name; one template phrase,
  which real people can share — e.g. a signatory called Kenji Tanaka; a vision model's
  prediction; AI-assisted editing), or the text couldn't be read. Review.
- **none**.

## 5. Event and programme cross-check

Optional (`EVENT_CROSSCHECK=on`; off by default). Sends only the event and organiser names
— the student's name is removed from anything sent. Results: `confirmed`, `partial`
(organiser exists, event not listed), `conflicting` (found only for other years than the
certificate — review), `no_evidence` (explained as *not* evidence the event didn't happen;
does not affect the outcome), `not_performed`, `unavailable` (outage or provider limit;
skipped safely). A website printed on the certificate that doesn't exist sends it to
review. Outbound look-ups are capped per minute and pause for 5 minutes after an HTTP 429.

## 6. OCR and AI providers

- OCR order: Google Cloud Vision (`GOOGLE_VISION_API_KEY`) → macOS Vision helper (Mac only)
  → none. `OCR_PROVIDER=auto|google|apple|none` pins the choice.
- **Linux deployments need `GOOGLE_VISION_API_KEY`.** Without any OCR every upload is
  "unable to verify automatically" (registrar review) — never marked valid; the server
  warns at start-up.
- Text read in the browser is used only to pre-fill fields; it is never trusted as evidence
  (a client can send anything), so it can't produce a verified result.
- Provider errors are recorded per provider without keys or URLs; a failing provider leads
  to "inconclusive", not a crash or a pass.
- Gemini is optional: used only with `GEMINI_API_KEY`, and in production only with
  `GEMINI_ENABLED=true` (it receives the whole certificate image). Its output is a hint and
  weak evidence only.
- Automated tests mock every provider; no certificate is sent anywhere during tests.

## 7. Measured on the labelled synthetic set (`npm run eval:scanner`, this Mac)

| | Before Stage 3 | After Stage 3 |
| --- | --- | --- |
| Samples | 45 | 48 (3 new false-positive / AI-metadata cases) |
| Genuine falsely rejected | 0% | 0% (0/19) |
| Genuine auto-verified | 80% (12/15) | 80% (12/15) |
| Forgeries stopped (rejected or review) | 96.0% (24/25) | 96.2% (25/26) |
| Forgeries rejected outright | 72% | 7.7% — image-forensics findings now go to a registrar |
| Field accuracy (title, date, result, type, issuer) | 100% | 100% |

Synthetic samples show the pipeline behaves as designed; they are **not** an accuracy
figure. Real certificates (`test-data/scanner/real/`, ≥30 genuine and ≥30 edited) are
needed before quoting accuracy. Known misses on this Mac: the decorative "workshop" names
are unreadable by the fast Apple Vision model (→ inconclusive, registrar); a name pasted
losslessly in a different font and saved once (`banner_forged_name_onesave`) leaves no
measurable trace and is verified.

## 8. Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `GOOGLE_VISION_API_KEY` | – | OCR on non-Mac servers (required there for automatic verification) |
| `OCR_PROVIDER` | auto | auto / google / apple / none |
| `GEMINI_API_KEY`, `GEMINI_ENABLED` | – / off in production | optional vision model |
| `EVENT_CROSSCHECK` | off | `on` enables the online cross-check |
| `BRAVE_SEARCH_API_KEY` or `GOOGLE_SEARCH_API_KEY` + `GOOGLE_SEARCH_CX` | – | web search for the cross-check (Wikipedia + DNS work without) |
| `EVENT_CROSSCHECK_MAX_PER_MIN` | 20 | outbound look-ups per minute |
