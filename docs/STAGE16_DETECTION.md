# Stage 16 — Certificate detection quality (synthetic evaluation)

**Scope:** synthetic images and PDFs generated on this computer, scanned by the real pipeline with
the local macOS Vision OCR (no Gemini, no Google Vision, no online cross-check). These results show
the pipeline behaves as designed. **They are not an accuracy measurement**: that needs an
independent, labelled set of real certificates (`test-data/scanner/real/`, see its README).

## Results

### 1. Stage 3 synthetic set (`npm run eval:scanner`, 48 samples)

The figures are unchanged after every Stage 12–16 change.

| Metric | Result |
| --- | --- |
| Genuine certificates rejected | 0.0 % (0/19) |
| Genuine certificates auto-accepted (readable ones) | 80 % (12/15) |
| Forgeries stopped | 96.2 % (25/26), mostly sent to a registrar (only 2 rejected outright) |
| Forgeries missed | 1 |
| Degraded uploads | 3/3 inconclusive; 0 wrongly verified |

### 2. Stage 16 additions (`tests/stage16-detection.test.mjs`, 5 tests)

| Case | Outcome |
| --- | --- |
| Genuine · English PNG | verified |
| Genuine · Malay PNG ("Sijil Penyertaan", "14 Mac 2025") | verified *(after the Malay month fix)* |
| Genuine · JPEG q85 / WebP / text PDF / serif font / left-aligned layout | verified |
| Low quality (downscaled + blurred) | inconclusive |
| Wrong recipient name (no word in common) | rejected |
| Recipient differs, but the account's words appear in the institution name | **review** *(was verified — fixed)* |
| Missing name and date | review |
| Impossible date "31 February" | **review** *(was verified — fixed)* |
| Future year (2031) | review |
| Metadata declares AI generation | rejected |
| Same file uploaded by a second account | rejected |

## Fixes made in Stage 16

1. **Malay month names** (Mac, Mei, Ogos, Okt, Dis) are now read by the date parser.
2. **Undated and impossible dates.** A readable certificate with no issue date, an impossible calendar
   date, or a far-future year is sent to a registrar instead of being auto-verified. It is never
   rejected for this alone. Unreadable images stay inconclusive, so the student is asked for a
   sharper photo.
3. **Recipient mismatch.** If the printed recipient shares no word with the account name, a loose
   match elsewhere on the page (for example account words inside the institution name or a footer)
   no longer counts as "name found". The upload goes to a registrar.

## Evidence levels (unchanged policy)

| Level | Meaning |
| --- | --- |
| Confirmed evidence | Clear name mismatch read confidently, AI generation declared in metadata, or the same file on another account. The upload is **rejected**. |
| Strong suspicion | Forensic signs of editing, inconsistent details. The upload goes to **review**. |
| Inconclusive evidence | An essential check could not run. The upload is **inconclusive**. |
| No detected evidence | The upload is **verified**, which is *not* proof of authenticity. |

Weak signals never reject on their own: AI opinions, decorative text, filenames, template
similarity, uncertain OCR.

## Limitations

- **Synthetic data only.** The real-world false-positive and false-negative rates are unknown.
- **macOS only.** The Vision OCR helper doesn't run on Linux; a server deployment needs another OCR
  provider (Google Vision is supported but paid and not configured).
- **Missed forgery.** The synthetic one-save banner name forgery is still auto-verified (1 of 26).
- **Scanned PDFs.** Only text PDFs were tested; image-only PDFs were not.
