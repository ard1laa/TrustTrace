import crypto from 'crypto';
import zlib from 'zlib';
import { compareNames, findNameInText, nameTokens } from './nameMatch.js';
import { extractLayout, textOnlyLayout } from './ocrLayout.js';
import { parseCertificate, looksLikePersonName, extractDateLine, extractFields, extractCertificateNumber, CATEGORIES } from './certificateParser.js';
import { assessImageQuality } from './imageQuality.js';
import { similarity } from './nameMatch.js';
import { detectScene } from './sceneDetector.js';
import { analyzeTampering, locateNameRegion } from './tamperForensics.js';
import { crossCheckEvent } from './eventCrossCheck.js';
import { metadataEvidence, contentEvidence, assessAiEvidence } from './aiEvidence.js';
import { resolveField, inferAxisFromText } from '../../shared/skillTaxonomy.js';

// Gemini Vision is optional. It receives the whole certificate image, so it
// only runs when GEMINI_API_KEY is set — and in production only when
// GEMINI_ENABLED=true is also set explicitly.
export function geminiEnabled() {
  if (!(process.env.GEMINI_API_KEY || '').trim()) return false;
  return process.env.NODE_ENV === 'production' ? process.env.GEMINI_ENABLED === 'true' : process.env.GEMINI_ENABLED !== 'false';
}

export const DETECTION_POLICY_VERSION = 'stage3-v1';
export const DETECTION_DISCLAIMER =
  'Automatic checks look for known signs of editing, copying and AI generation. They cannot prove that a certificate is genuine or that it is forged; whenever something is uncertain, a registrar decides.';

// ---------------------------------------------------------------------------
// Metadata extraction. Descriptive fields (titles, descriptions, keywords) are
// dropped so the certificate's own wording can never trip Gate 5.
// ---------------------------------------------------------------------------
const PNG_TEXT_KEYS = new Set(['software', 'parameters', 'prompt', 'workflow', 'source', 'generator', 'xml:com.adobe.xmp']);

function stripDescriptiveXmp(xml) {
  return String(xml).replace(/<dc:(title|description|subject|rights|creator)[\s\S]*?<\/dc:\1>/gi, ' ');
}

function pngMetadata(buffer) {
  const out = [];
  let hasC2pa = false;
  let offset = 8;
  while (offset + 12 <= buffer.length) {
    const len = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + len);
    if (type === 'tEXt' || type === 'iTXt' || type === 'zTXt') {
      const sep = data.indexOf(0);
      const key = data.toString('latin1', 0, sep).toLowerCase();
      if (PNG_TEXT_KEYS.has(key)) {
        let value = '';
        try {
          if (type === 'tEXt') value = data.toString('latin1', sep + 1);
          else if (type === 'zTXt') value = zlib.inflateSync(data.subarray(sep + 2)).toString('latin1');
          else value = data.toString('latin1', sep + 1);
        } catch {
          // ignore corrupt chunk
        }
        out.push(`${key}: ${stripDescriptiveXmp(value)}`);
      }
    }
    if (type === 'caBX') {
      hasC2pa = true;
      out.push(data.toString('latin1'));
    }
    if (type === 'IEND') break;
    offset += 12 + len;
  }
  return { text: out.join('\n'), hasC2pa };
}

function jpegMetadata(buffer) {
  const out = [];
  let hasC2pa = false;
  let offset = 2;
  while (offset + 4 <= buffer.length && buffer[offset] === 0xff) {
    const marker = buffer[offset + 1];
    if (marker === 0xda || marker === 0xd9) break; // start of scan / end
    const len = buffer.readUInt16BE(offset + 2);
    if (marker >= 0xe0 && marker <= 0xef) {
      const seg = buffer.subarray(offset + 4, offset + 2 + len).toString('latin1');
      if (marker === 0xeb && /jumb|c2pa/i.test(seg)) hasC2pa = true;
      out.push(stripDescriptiveXmp(seg));
    }
    offset += 2 + len;
  }
  return { text: out.join('\n'), hasC2pa };
}

function pdfMetadata(buffer) {
  const raw = buffer.toString('latin1');
  const fields = [];
  const re = /\/(Producer|Creator)\s*\(([^)]{0,200})\)/g;
  let m;
  while ((m = re.exec(raw)) && fields.length < 20) fields.push(`${m[1]}: ${m[2]}`);
  const xmp = raw.match(/<x:xmpmeta[\s\S]{0,20000}?<\/x:xmpmeta>/);
  if (xmp) fields.push(stripDescriptiveXmp(xmp[0]));
  return { text: fields.join('\n'), hasC2pa: /c2pa/i.test(raw.slice(0, 200000)) };
}

function webpMetadata(buffer) {
  const out = [];
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const type = buffer.toString('ascii', offset, offset + 4);
    const len = buffer.readUInt32LE(offset + 4);
    if (type === 'EXIF' || type === 'XMP ') out.push(stripDescriptiveXmp(buffer.subarray(offset + 8, offset + 8 + len).toString('latin1')));
    offset += 8 + len + (len % 2);
  }
  return { text: out.join('\n'), hasC2pa: false };
}

export function extractFileMetadata(buffer) {
  if (!buffer || buffer.length < 16) return { text: '', hasC2pa: false };
  try {
    if (buffer[0] === 0x89 && buffer.toString('ascii', 1, 4) === 'PNG') return pngMetadata(buffer);
    if (buffer[0] === 0xff && buffer[1] === 0xd8) return jpegMetadata(buffer);
    if (buffer.toString('ascii', 0, 5) === '%PDF-') return pdfMetadata(buffer);
    if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return webpMetadata(buffer);
  } catch {
    // fall through
  }
  return { text: '', hasC2pa: false };
}

function parseImageDimensions(buffer) {
  try {
    if (buffer[0] === 0x89 && buffer.toString('ascii', 1, 4) === 'PNG') {
      return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
    }
    if (buffer[0] === 0xff && buffer[1] === 0xd8) {
      let offset = 2;
      while (offset < buffer.length - 9) {
        if (buffer[offset] !== 0xff) {
          offset++;
          continue;
        }
        const marker = buffer[offset + 1];
        if (marker >= 0xc0 && marker <= 0xc2) {
          return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
        }
        if (marker === 0xd9 || marker === 0xda) break;
        offset += 2 + buffer.readUInt16BE(offset + 2);
      }
    }
  } catch {
    // ignore
  }
  return null;
}


// ---------------------------------------------------------------------------
// Gemini Vision (optional). Returns fields, visual judgements and line boxes,
// which act as a layout source on servers without Cloud Vision or macOS.
// ---------------------------------------------------------------------------
async function runGeminiAudit({ apiKey, base64, mimeType, axes }) {
  const prompt = `You are a forensic document examiner. Inspect this certificate and reply in JSON only:
{
  "is3dMockupOrTabletop": boolean,
  "isAiGeneratedOrFake": boolean,
  "nameLooksEdited": boolean,
  "nameEditEvidence": string,
  "recipientName": string,
  "issuingOrganization": string,
  "certificateHeading": string,
  "eventOrProgramName": string,
  "category": one of ${JSON.stringify(CATEGORIES)},
  "resultOrPlacement": string,
  "issuanceDate": "YYYY-MM-DD",
  "competencyDomain": one of ${JSON.stringify(axes)},
  "textLines": [{ "text": string, "box_2d": [ymin, xmin, ymax, xmax] }]
}
Rules:
- Judge the layout separately from the graphic design. Ribbons, diagonal bands, swooshes, gradients, borders, seals, photos, rotated decorative panels and script fonts are normal certificate design and are NOT evidence of anything.
- is3dMockupOrTabletop: true only when the whole sheet is an object in a scene — visible table/desk/wall/hands around it, a cast shadow, or perspective where the sheet's text lines are rotated or converge together with its edges. Level text on a decorative tilted panel is a flat design.
- isAiGeneratedOrFake: only for clear generation artefacts (garbled or nonsense text, melted seals or signatures).
- nameLooksEdited: compare the recipient name with the text around it. A different font for the name is normal. Flag only physical evidence of pasting: a rectangle of slightly different background behind the name, halo or blurred edges around the letters, remnants of other letters, a baseline or tilt that differs from the page, or sharpness/resolution unlike the rest of the page. Put the evidence in nameEditEvidence, else "".
- eventOrProgramName is the specific event or course, not "Certificate of Achievement". resultOrPlacement is e.g. "1st Place", "CGPA 3.85", or "".
- textLines: every printed line, top to bottom; box_2d values are 0-1000.`;
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }, { inlineData: { mimeType, data: base64 } }] }],
          generationConfig: { responseMimeType: 'application/json', temperature: 0 }
        }),
        signal: AbortSignal.timeout(25000)
      }
    );
    if (!res.ok) return null;
    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

function geminiLayout(gemini) {
  const lines = (gemini?.textLines || [])
    .filter((l) => l?.text && Array.isArray(l.box_2d) && l.box_2d.length === 4)
    .map((l) => {
      const [y0, x0, y1, x1] = l.box_2d.map((v) => Number(v) / 1000);
      return { text: String(l.text).trim(), confidence: 0.9, angle: 0, words: [], box: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } };
    })
    .sort((a, b) => a.box.y - b.box.y);
  return lines.length >= 3 ? { provider: 'Gemini Vision', hasBoxes: true, width: null, height: null, lines } : null;
}

// ---------------------------------------------------------------------------
// Check results. Every check reports, besides the status the apps display:
//   result               passed | warning | failed | inconclusive | requires_review | not_performed
//   performed            false when the check could not run (or is turned off)
//   essential            essential checks that can't run make the outcome "inconclusive"
//   requiresHumanReview  whether this check alone sends the certificate to a registrar
//   certainty            high | medium | low | null — how much the finding can be relied on
//   evidence             the indicators behind the finding
// status (for the apps): pass | warn (→ registrar) | inconclusive (→ registrar)
//                        | fail (rejected) | skipped (optional check that didn't run)
// Only reliable evidence produces "fail" (see the policy at the end of this file).
// ---------------------------------------------------------------------------
const RESULT_OF = { pass: 'passed', warn: 'requires_review', inconclusive: 'inconclusive', fail: 'failed', skipped: 'not_performed' };

function gate(id, number, title, status, detail, labels = {}, extra = {}) {
  const { essential = true, certainty = null, evidence = [], note = false, ...rest } = extra;
  return {
    id,
    gateNumber: number,
    title,
    status,
    result: note && status === 'pass' ? 'warning' : RESULT_OF[status],
    performed: status !== 'skipped' && rest.performed !== false,
    essential,
    requiresHumanReview: status === 'warn' || (status === 'inconclusive' && essential),
    certainty,
    evidence,
    passed: status !== 'fail',
    criticalFail: status === 'fail',
    score: status === 'pass' ? 100 : status === 'warn' ? 60 : status === 'inconclusive' ? 50 : status === 'skipped' ? null : 0,
    statusLabel:
      status === 'pass'
        ? labels.pass || 'Passed'
        : status === 'warn'
        ? labels.warn || 'Needs review'
        : status === 'inconclusive'
        ? labels.inconclusive || 'Could not check'
        : status === 'skipped'
        ? labels.skipped || 'Not checked'
        : labels.fail || 'Rejected',
    detail,
    ...rest
  };
}

const normalise = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function locateTitleLine(lines, title) {
  const target = normalise(title);
  if (target.length < 4) return null;
  let best = null;
  for (const l of lines) {
    const text = normalise(l.text);
    if (!text) continue;
    const score = text.includes(target) || target.includes(text) ? Math.min(text.length, target.length) / Math.max(text.length, target.length) + 0.3 : similarity(text, target);
    if (score >= 0.8 && (!best || score > best.score)) best = { line: l, score };
  }
  return best?.line || null;
}

// ---------------------------------------------------------------------------
// Outcome policy (documented threshold — see docs/STAGE3.md):
//   rejected      a check FAILED. Only these reliable findings can fail a check:
//                   • the recipient name is clearly someone else's (explicit
//                     "awarded to …" line read by the server's own OCR, no word in
//                     common, account name nowhere on the page, read confidently)
//                   • the file itself declares AI generation (strong metadata)
//                   • this exact file is already registered to another student
//   review        something needs a person (any warning)
//   inconclusive  an essential check could not run (unreadable, no OCR, name unread)
//   verified      every essential check ran and found nothing — still not proof
// Image forensics, template similarity, file names, vision-model opinions and
// missing online records never reject on their own.
// ---------------------------------------------------------------------------
export function decideOutcome(gates) {
  const failed = gates.filter((g) => g.status === 'fail');
  const warned = gates.filter((g) => g.status === 'warn');
  const unknown = gates.filter((g) => g.status === 'inconclusive' && g.essential);
  const outcome = failed.length ? 'rejected' : warned.length ? 'review' : unknown.length ? 'inconclusive' : 'verified';
  return { outcome, failed, warned, unknown };
}

/**
 * analyzeCertificateUpload(input, deps)
 *   deps (tests): { extractLayout, crossCheckEvent, assessImageQuality, detectScene, analyzeTampering, gemini }
 *   — injected so automated tests never call real OCR, search or AI providers.
 */
export async function analyzeCertificateUpload(
  {
    fileBase64,
    fileName = 'certificate.png',
    mimeType = 'image/png',
    studentName = '',
    studentId = '',
    studentUniversity = '',
    studentField = '',
    clientPixelMetrics = null,
    clientOcrText = '',
    registryCheck = null
  },
  deps = {}
) {
  const base64 = String(fileBase64 || '').includes(',') ? String(fileBase64).split(',')[1] : String(fileBase64 || '');
  const buffer = Buffer.from(base64, 'base64');
  if (buffer.length < 32) throw new Error('The uploaded file is empty or unreadable.');

  const fileHash = '0x' + crypto.createHash('sha256').update(buffer).digest('hex');
  const field = resolveField(studentField);
  const axes = field.axes.map((a) => a.name);
  const isPdf = mimeType.includes('pdf');

  const runLayout = deps.extractLayout || extractLayout;
  const runCrossCheck = deps.crossCheckEvent || crossCheckEvent;
  const runQuality = deps.assessImageQuality || assessImageQuality;
  const runScene = deps.detectScene || detectScene;
  const runTamper = deps.analyzeTampering || analyzeTampering;

  const apiKey = geminiEnabled() ? (process.env.GEMINI_API_KEY || '').trim() : '';
  const [ocr, gemini] = await Promise.all([
    runLayout(buffer, mimeType).catch((err) => ({ provider: 'none', hasBoxes: false, trusted: true, lines: [], errors: [String(err?.message || 'OCR failed').slice(0, 120)], attempted: [] })),
    deps.gemini !== undefined ? Promise.resolve(deps.gemini) : apiKey ? runGeminiAudit({ apiKey, base64, mimeType, axes }) : Promise.resolve(null)
  ]);

  // Text sources, in order of trust: the server's OCR; a vision model's line
  // boxes (server-side); text the browser read (never trusted as evidence).
  let layout = { trusted: true, ...ocr };
  if (!layout.hasBoxes) {
    const fromGemini = geminiLayout(gemini);
    if (fromGemini) layout = { ...fromGemini, trusted: true, attempted: ocr.attempted, errors: ocr.errors };
  }
  if (!layout.lines.length && clientOcrText?.trim()) layout = { ...textOnlyLayout(clientOcrText, 'On-device OCR (unverified)'), attempted: ocr.attempted, errors: ocr.errors };
  const lines = layout.lines;
  const ocrText = lines.map((l) => l.text).join('\n');
  const hasOcr = ocrText.replace(/\s/g, '').length >= 20;
  const ocrTrusted = hasOcr && layout.trusted !== false;

  const hints = {
    title: gemini?.eventOrProgramName || '',
    issuer: gemini?.issuingOrganization || '',
    issuanceDate: /^\d{4}-\d{2}-\d{2}$/.test(gemini?.issuanceDate || '') ? gemini.issuanceDate : ''
  };
  const parsed = parseCertificate(lines, { fileName, hints });
  const fields = extractFields(lines, parsed, { hints, fileName, ocrAvailable: hasOcr });

  const metadata = extractFileMetadata(buffer);
  const dims = parseImageDimensions(buffer);
  const geometry = clientPixelMetrics?.version === 2 ? clientPixelMetrics : null;
  const gates = [];

  // 1 — image quality & readability. A poor image makes every other check
  // unreliable, so the result is inconclusive, never a rejection.
  const quality = await runQuality(buffer, mimeType, layout).catch(() => ({ level: 'fair', issues: ['Image quality could not be measured.'], metrics: {} }));
  const qualityStatus = quality.level === 'good' || quality.level === 'fair' ? 'pass' : 'inconclusive';
  gates.push(
    gate('gate_quality', 1, 'Image Quality & Readability', qualityStatus,
      quality.issues.length ? quality.issues.join(' ') : isPdf ? 'Text extracted from the PDF.' : 'Sharp, readable image.',
      { pass: quality.level === 'fair' ? 'Acceptable' : 'Passed', inconclusive: quality.level === 'unreadable' ? 'Unreadable' : 'Poor quality' },
      { alwaysShowDetail: quality.level !== 'good', certainty: 'high', note: quality.level === 'fair' })
  );

  // 2 — flat document vs. a certificate shown in a 3D scene. A photographed
  // certificate is not evidence of forgery, so this check never rejects.
  const scene = isPdf
    ? { verdict: 'flat', reason: 'Flat document layout confirmed (PDF).', geometry: null, shape: null, text: null }
    : await runScene({ buffer, layout, visionSaysScene: gemini ? Boolean(gemini.is3dMockupOrTabletop) : null, clientGeometry: geometry }).catch(() => ({ verdict: 'flat', reason: 'Layout could not be measured.', geometry: null }));
  const sceneStatus = scene.verdict === 'flat' ? 'pass' : 'warn';
  gates.push(
    gate('gate_layout', 2, 'Document Layout', sceneStatus,
      sceneStatus === 'warn' ? `${scene.reason} A registrar will confirm it is an original. For instant verification, upload the original PDF or use the in-app camera.` : scene.reason,
      { warn: scene.verdict === 'scene' ? 'Photo / 3D scene' : 'Check layout' },
      { essential: false, certainty: 'medium' })
  );

  // 3 — recipient identity.
  const ocrRecipient = parsed.recipient?.name && looksLikePersonName(parsed.recipient.name) ? parsed.recipient.name.trim() : '';
  const modelRecipient = gemini?.recipientName && looksLikePersonName(gemini.recipientName) ? gemini.recipientName.trim() : '';
  const triggerName = ocrRecipient || modelRecipient;
  const recipientLine = parsed.recipient ? lines[parsed.recipient.lineIndex] : null;
  const recipientConfidence = typeof recipientLine?.confidence === 'number' ? recipientLine.confidence : null;
  let identityStatus = 'pass';
  let identityVerified = false;
  let identityDetail;
  let identityCertainty = 'high';
  if (!studentName.trim()) {
    identityStatus = 'inconclusive';
    identityDetail = 'No account name to compare against.';
  } else if (!hasOcr) {
    identityStatus = 'inconclusive';
    identityDetail = 'No machine-readable text, so the recipient name could not be checked.';
  } else if (!ocrTrusted) {
    identityStatus = 'inconclusive';
    identityDetail = 'The server could not read the certificate itself; text read on the device cannot be relied on to confirm the name.';
  } else {
    const inText = findNameInText(ocrText, studentName);
    const vsTrigger = triggerName ? compareNames(triggerName, studentName) : null;
    // Stage 16: an explicitly printed recipient that shares no word with the
    // account name is not overridden by a loose match elsewhere on the page
    // (e.g. account words inside the institution name or a footer).
    const explicitMismatch = Boolean(ocrRecipient) && Boolean(vsTrigger) && !vsTrigger.matched && (vsTrigger.matchedTokens || 0) === 0;
    if (vsTrigger?.matched || (inText.found && !explicitMismatch)) {
      identityVerified = true;
      identityDetail = `Recipient matches the account holder (${studentName}).`;
    } else if (explicitMismatch && inText.found) {
      identityStatus = 'warn';
      identityCertainty = 'medium';
      identityDetail = `The printed recipient reads "${triggerName}", not "${studentName}"; words of your name appear only elsewhere on the page ("${inText.line.slice(0, 80)}"). A registrar will compare them.`;
    } else if (triggerName && nameTokens(triggerName).length >= 2) {
      const closeness = similarity(nameTokens(triggerName).join(''), nameTokens(studentName).join(''));
      // Reliable enough to reject only when the server's OCR read an explicit
      // "awarded to …" name confidently and it shares nothing with the account.
      const reliable = Boolean(ocrRecipient) && (recipientConfidence === null || recipientConfidence >= 0.8);
      if ((vsTrigger?.matchedTokens || 0) === 0 && closeness < 0.5 && reliable) {
        identityStatus = 'fail';
        identityDetail = `This certificate is issued to "${triggerName}", which does not match your account name "${studentName}".`;
      } else {
        identityStatus = 'warn';
        identityCertainty = 'low';
        identityDetail = `The printed name reads as "${triggerName}", which ${(vsTrigger?.matchedTokens || 0) === 0 ? 'does not match' : 'only partly matches'} "${studentName}"${reliable ? '' : ' (read with low confidence or by a model)'}. A registrar will compare them.`;
      }
    } else {
      identityStatus = 'inconclusive';
      identityDetail = 'The recipient name could not be read clearly (decorative font or low resolution).';
    }
  }
  gates.push(
    gate('gate_recipient', 3, 'Recipient Identity', identityStatus, identityDetail,
      { fail: 'Name mismatch', warn: 'Partial match', inconclusive: 'Name unreadable' },
      { alwaysShowDetail: true, certainty: identityStatus === 'inconclusive' ? null : identityCertainty, evidence: triggerName ? [{ source: ocrRecipient ? 'ocr' : 'vision-model', detail: `Printed name: "${triggerName}"`, confidence: recipientConfidence }] : [] })
  );

  // 4 — AI generation: what the content shows (template text, vision model).
  // 6 — file metadata: what the file says about itself (and its name).
  const contentEv = hasOcr ? contentEvidence(ocrText, { visionModelFlag: Boolean(gemini?.isAiGeneratedOrFake) }) : contentEvidence('', { visionModelFlag: Boolean(gemini?.isAiGeneratedOrFake) });
  const metaEv = metadataEvidence(metadata.text, fileName);
  const ai = assessAiEvidence([...metaEv, ...contentEv], { contentReadable: hasOcr });
  const contentStrongest = contentEv.some((e) => e.strength === 'moderate') ? 'moderate' : contentEv.length ? 'weak' : null;
  gates.push(
    gate('gate_aiTemplate', 4, 'AI-Generated Content',
      !hasOcr && !contentEv.length ? 'inconclusive' : contentEv.length ? 'warn' : 'pass',
      !hasOcr && !contentEv.length
        ? 'The text could not be read, so it was not checked for AI-template content.'
        : contentEv.length
        ? `${contentEv.map((e) => e.detail).join(' ')} Overall: ${ai.label.toLowerCase()}. This is not proof; a registrar will look.`
        : 'No AI-template content or generation artefacts found.',
      { warn: contentStrongest === 'moderate' ? 'Strong AI suspicion' : 'Possible AI content', inconclusive: 'Not checked' },
      { certainty: contentStrongest === 'moderate' ? 'medium' : contentEv.length ? 'low' : hasOcr ? 'medium' : null, evidence: contentEv, aiLevel: ai.level })
  );

  // 5 — issuer & event, cross-checked online when that is turned on. Optional:
  // not finding an event online is never evidence against the certificate.
  const issuer = (parsed.issuer || '').trim();
  const certificateYear = Number((fields.eventDate.value || fields.issueDate.value || '').slice(0, 4)) || null;
  const eventCheck = hasOcr
    ? await runCrossCheck({ eventName: parsed.eventName || parsed.title, issuer: fields.organiser.value || parsed.issuer, text: ocrText, studentName, certificateYear }).catch(() => ({ status: 'unavailable', detail: 'The online check failed; it was skipped.', performed: false, evidence: [], deadDomains: [] }))
    : { status: 'not_performed', detail: 'No readable event or issuer text.', performed: false, evidence: [], deadDomains: [] };
  const issuerText = issuer ? `Issuer: ${issuer}.` : 'No issuer name was printed or readable.';
  const eventStatus =
    eventCheck.status === 'conflicting' || eventCheck.deadDomains?.length ? 'warn' : ['not_performed', 'unavailable', 'skipped'].includes(eventCheck.status) ? 'skipped' : 'pass';
  gates.push(
    gate('gate_issuer', 5, 'Issuer & Event', eventStatus, `${issuerText} ${eventCheck.detail || ''}`.trim(),
      {
        pass: eventCheck.status === 'confirmed' ? 'Found online' : eventCheck.status === 'partial' ? 'Organiser found' : 'No public record (normal for small events)',
        warn: eventCheck.deadDomains?.length ? 'Unverified website' : 'Conflicting online record',
        skipped: 'Not checked online'
      },
      { essential: false, alwaysShowDetail: true, note: eventCheck.status === 'no_evidence', certainty: eventCheck.status === 'confirmed' ? 'medium' : eventCheck.status === 'conflicting' ? 'low' : null, evidence: eventCheck.evidence || [], eventCheckStatus: eventCheck.status })
  );

  // 6 — file metadata.
  const metaStrong = metaEv.filter((e) => e.strength === 'strong');
  gates.push(
    gate('gate_metadata', 6, 'File Metadata',
      metaStrong.length ? 'fail' : metaEv.length ? 'warn' : 'pass',
      metaEv.length
        ? metaEv.map((e) => e.detail).join(' ')
        : metadata.hasC2pa ? 'Content Credentials present with no AI-generation claim.' : 'No AI generator signatures in file metadata.',
      { fail: 'AI-generated (declared in file)', warn: metaEv.some((e) => e.strength === 'moderate') ? 'AI tool in metadata' : 'Check file origin' },
      { certainty: metaStrong.length ? 'high' : metaEv.length ? 'low' : 'medium', evidence: metaEv })
  );

  // 7 — tamper forensics on the fields a forger changes: name, date, title.
  const nameLine = locateNameRegion(layout, [identityVerified ? studentName : '', triggerName, studentName]);
  const dateHit = extractDateLine(lines);
  const titleLine = locateTitleLine(lines, parsed.eventName || parsed.title);
  const targets = [
    { field: 'name', line: nameLine },
    { field: 'date', line: dateHit.line && dateHit.line !== nameLine ? dateHit.line : null },
    { field: 'title', line: titleLine && titleLine !== nameLine && titleLine !== dateHit.line ? titleLine : null }
  ];
  const tamper = await runTamper({ buffer, mimeType, layout, targets, metadataText: metadata.text }).catch((err) => ({ applicable: false, fieldsChecked: [], reason: `Forensic analysis failed: ${err.message}`, signals: [], metrics: {}, verdict: 'clean' }));
  if (gemini?.nameLooksEdited && tamper.verdict === 'clean') {
    const evidence = String(gemini.nameEditEvidence || '').trim().slice(0, 160);
    tamper.signals.push({ id: 'visual', field: 'name', severity: 'moderate', label: 'Visual check flagged the name', detail: evidence ? `A vision model reports a possibly pasted name: ${evidence}.` : 'A vision model reports visible signs of a pasted name.' });
    tamper.verdict = 'suspicious';
  }
  const flagged = tamper.signals.filter((s) => s.severity !== 'weak');
  const nameChecked = isPdf ? tamper.applicable : (tamper.fieldsChecked || []).includes('name') && tamper.regionAnalysis;
  // Image and file-structure measurements suggest editing; they don't prove it.
  const tamperStatus = tamper.verdict === 'tampered' || tamper.verdict === 'suspicious' ? 'warn' : nameChecked ? 'pass' : 'inconclusive';
  const checkedFields = (tamper.fieldsChecked || []).filter(Boolean);
  const editedFields = [...new Set(flagged.map((s) => s.field).filter(Boolean))];
  const signature = tamper.metrics?.signature;
  const signatureNote = signature?.present
    ? ` The PDF carries ${signature.count} digital signature(s)${signature.coversWholeFile ? ' covering the whole file' : ''}; TrustTrace does not validate the signer’s certificate, so this is not treated as proof either way.`
    : '';
  gates.push(
    gate('gate_tamper', 7, 'Tamper Forensics', tamperStatus,
      (flagged.length
        ? `${flagged.map((s) => s.detail).join(' ')} ${tamper.verdict === 'tampered' ? 'These are strong signs of editing' : 'These are possible signs of editing'}, not proof — a registrar will compare with the issuer’s records.`
        : tamperStatus === 'pass'
        ? isPdf
          ? 'No signs of the PDF being edited after issue.'
          : `No signs of editing on the ${checkedFields.join(', ')} (error level, noise, background and alignment).`
        : `The name region could not be analysed. ${tamper.reason || (tamper.metrics?.note ?? '')}`.trim()) + signatureNote,
      {
        warn: tamper.verdict === 'tampered' ? (editedFields.length ? `Strong signs of editing: ${editedFields.join(' & ')}` : 'Strong signs of editing') : editedFields.length ? `Possible edit: ${editedFields.join(' & ')}` : 'Possible edit',
        inconclusive: 'Not analysed'
      },
      { alwaysShowDetail: true, fieldsChecked: tamper.fieldsChecked || [], certainty: tamper.verdict === 'tampered' ? 'medium' : flagged.length ? 'low' : nameChecked ? 'medium' : null, evidence: flagged.map((s) => ({ source: s.id, strength: s.severity, field: s.field, detail: s.detail })) })
  );

  // 8 — internal consistency and the registry of existing credentials.
  const consistency = [];
  const now = new Date();
  const certNumber = extractCertificateNumber(lines);
  const certificateNumber = certNumber?.value || '';
  const issueDate = fields.issueDate.value || parsed.issuanceDate;
  if (issueDate) {
    const dated = new Date(issueDate);
    if (dated.getTime() - now.getTime() > 7 * 86400000) consistency.push({ status: 'warn', text: `The certificate is dated ${issueDate}, which is in the future.` });
    const titleYears = [...`${parsed.title} ${parsed.eventName || ''}`.matchAll(/\b(19[89]\d|20\d\d)\b/g)].map((m) => Number(m[1]));
    const conflict = titleYears.find((y) => Math.abs(y - dated.getFullYear()) >= 2);
    if (conflict) consistency.push({ status: 'warn', text: `The date (${dated.getFullYear()}) doesn't match the year in the title (${conflict}).` });
  }
  // Stage 16: a certificate with no readable issue date, or with a date that
  // is not a real calendar day (e.g. 31 February), goes to a registrar —
  // never auto-verified (and never rejected for this alone).
  // Only when the image was readable: an unreadable upload stays
  // "inconclusive" (the student is asked for a sharper photo instead).
  if (!issueDate && hasOcr && qualityStatus === 'pass') {
    const MONTH_DAYS = { jan: 31, feb: 29, mar: 31, mac: 31, apr: 30, may: 31, mei: 31, jun: 30, jul: 31, aug: 31, ogo: 31, sep: 30, oct: 31, okt: 31, nov: 30, dec: 31, dis: 31 };
    const text = lines.map((l) => (typeof l === 'string' ? l : l?.text || '')).join(' ');
    const impossible = [...text.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?([A-Za-z]{3,9})\.?,?\s+((?:19|20)\d\d)\b/g)].find((m) => {
      const max = MONTH_DAYS[m[2].slice(0, 3).toLowerCase()];
      const day = Number(m[1]);
      const leap = Number(m[3]) % 4 === 0 && (Number(m[3]) % 100 !== 0 || Number(m[3]) % 400 === 0);
      return max && (day < 1 || day > max || (m[2].slice(0, 3).toLowerCase() === 'feb' && day === 29 && !leap));
    });
    const future = !impossible && [...text.matchAll(/\b(?:19|20)\d\d\b/g)].map((m) => Number(m[0])).find((y) => y > now.getFullYear() + 1);
    consistency.push(impossible
      ? { status: 'warn', text: `The date "${impossible[0]}" is not a real calendar date.` }
      : future
        ? { status: 'warn', text: `The certificate mentions the year ${future}, which is in the future.` }
        : { status: 'warn', text: 'No issue date could be read from the certificate; a registrar should confirm it.' });
  }
  if (fields.eventDate.value && fields.issueDate.value) {
    const gapDays = (Date.parse(fields.eventDate.value) - Date.parse(fields.issueDate.value)) / 86400000;
    if (gapDays > 31) consistency.push({ status: 'warn', text: `The certificate was issued (${fields.issueDate.value}) before the event took place (${fields.eventDate.value}).` });
  }
  if (registryCheck) {
    const found = await registryCheck({ fileHash, certificateNumber });
    if (found?.sameFileOtherAccount) consistency.push({ status: 'fail', text: 'This exact file is already registered to another student.' });
    else if (found?.sameFileThisAccount) consistency.push({ status: 'warn', text: 'You have already uploaded this exact file.' });
    if (found?.numberOtherAccount) consistency.push({ status: 'warn', text: `Certificate number ${certificateNumber} is already registered to another student — possibly a copied certificate with the name changed.` });
  }
  const consistencyStatus = consistency.some((c) => c.status === 'fail') ? 'fail' : consistency.length ? 'warn' : 'pass';
  gates.push(
    gate('gate_consistency', 8, 'Consistency & Registry', consistencyStatus,
      consistency.length ? consistency.map((c) => c.text).join(' ') : `Date and details are consistent${certificateNumber ? `; certificate number ${certificateNumber} is not registered elsewhere` : ''}.`,
      { fail: 'Duplicate', warn: 'Inconsistent' },
      { certainty: consistencyStatus === 'fail' ? 'high' : consistency.length ? 'medium' : 'medium', evidence: consistency.map((c) => ({ source: 'consistency', detail: c.text })) })
  );

  // Verdict.
  const { outcome, failed, warned, unknown } = decideOutcome(gates);
  const performed = gates.filter((g) => g.performed);
  const confidence =
    outcome === 'rejected'
      ? Math.max(5, 30 - (failed.length - 1) * 10)
      : outcome === 'review'
      ? Math.max(35, 65 - (warned.length - 1) * 10)
      : outcome === 'inconclusive'
      ? 45
      : (tamper.fieldsChecked || []).length >= 2 || isPdf ? 90 : 85; // never 100: checks passing is not proof

  const title = (parsed.title || '').trim();
  const domain = axes.includes(gemini?.competencyDomain) ? gemini.competencyDomain : inferAxisFromText(field.id, `${title} ${parsed.category.type} ${ocrText} ${fileName}`) || axes[0];
  const category = CATEGORIES.includes(gemini?.category) && parsed.category.type === 'Other' ? gemini.category : parsed.category.type;
  const scoring = parsed.scoring.requiresScoring || !gemini?.resultOrPlacement
    ? parsed.scoring
    : { requiresScoring: true, kind: 'placement', result: String(gemini.resultOrPlacement).slice(0, 40), evidence: 'vision model' };

  const describe = (g) => `${g.title}: ${g.detail}`;
  const forensics = {
    fileHash,
    fileSizeKB: Number((buffer.length / 1024).toFixed(1)),
    mimeType,
    dimensions: dims ? `${dims.width}×${dims.height}px` : geometry ? `${geometry.sourceWidth || geometry.width}×${geometry.sourceHeight || geometry.height}px` : 'Document',
    geometry: scene.geometry || geometry,
    scene: { verdict: scene.verdict, shape: scene.shape, text: scene.text },
    quality: { level: quality.level, metrics: quality.metrics },
    ocrAvailable: hasOcr,
    ocrProvider: layout.provider,
    ocrTrusted,
    layoutAvailable: Boolean(layout.hasBoxes),
    // What was read, kept for the reviewer (capped), and which providers were tried.
    ocr: {
      provider: layout.provider,
      trusted: ocrTrusted,
      attempted: layout.attempted || [],
      errors: (layout.errors || []).slice(0, 4),
      lineCount: lines.length,
      text: ocrText.slice(0, 4000),
      lines: lines.slice(0, 80).map((l) => ({ text: l.text.slice(0, 200), confidence: typeof l.confidence === 'number' ? Math.round(l.confidence * 100) / 100 : null }))
    },
    extraction: fields,
    identityVerified,
    certificateNumber,
    aiAssessment: { level: ai.level, label: ai.label, autoRejectAllowed: ai.autoRejectAllowed, evidence: ai.evidence },
    outcome,
    overallConfidence: confidence,
    confidenceLabel: outcome === 'verified' ? 'High — every essential check passed (not a guarantee)' : outcome === 'rejected' ? 'High (reliable problem found)' : 'Low — needs a person',
    passed: outcome !== 'rejected',
    isAiRejected: outcome === 'rejected' && failed.some((g) => g.id === 'gate_metadata'),
    hasCriticalFail: outcome === 'rejected',
    identityMismatch: identityStatus === 'fail',
    requiresAdminQueue: outcome === 'review' || outcome === 'inconclusive',
    extractedRecipientName: identityVerified || !triggerName ? studentName : triggerName,
    extractedIssuer: issuer,
    eventCheck,
    tamper: { verdict: tamper.verdict, applicable: tamper.applicable, fieldsChecked: tamper.fieldsChecked || [], signals: tamper.signals, metrics: tamper.metrics, reason: tamper.reason || '' },
    gates,
    checksSummary: {
      performed: performed.length,
      passed: gates.filter((g) => g.status === 'pass').length,
      needsReview: warned.length,
      failed: failed.length,
      inconclusive: gates.filter((g) => g.status === 'inconclusive').length,
      notPerformed: gates.filter((g) => !g.performed).map((g) => g.title)
    },
    rejectionReasons: failed.map(describe),
    reviewReasons: [...warned, ...unknown].map(describe),
    inconclusiveReasons: unknown.map(describe),
    verdict:
      outcome === 'rejected'
        ? `Rejected — ${failed.map((g) => g.statusLabel.toLowerCase()).join(', ')}`
        : outcome === 'review'
        ? `Needs registrar review — ${warned.map((g) => g.statusLabel.toLowerCase()).join(', ')}`
        : outcome === 'inconclusive'
        ? `Unable to verify automatically — ${unknown.map((g) => g.statusLabel.toLowerCase()).join(', ')}`
        : `Verified — no problems found in ${performed.length} checks`,
    policyVersion: DETECTION_POLICY_VERSION,
    disclaimer: DETECTION_DISCLAIMER,
    analyzedAt: new Date().toISOString()
  };

  return {
    engineUsed: `TrustTrace 8-check (${layout.provider === 'none' ? 'metadata only' : layout.provider}${gemini ? ' + Gemini' : ''})`,
    extracted: {
      studentName,
      studentId,
      achievementTitle: title || '',
      certificateHeading: parsed.heading,
      eventName: parsed.eventName,
      // Only what was printed: never filled in from the student's own university.
      issuingOrganization: issuer,
      organiser: fields.organiser.value || '',
      issuanceDate: parsed.issuanceDate || '',
      eventDate: fields.eventDate.value || '',
      competencyDomain: domain,
      achievementType: category,
      typeConfidence: parsed.category.confidence,
      typeSignals: parsed.category.signals,
      requiresScoring: scoring.requiresScoring,
      achievementResult: scoring.result,
      resultKind: scoring.kind,
      certificateNumber,
      signatories: fields.signatories,
      detected: { title: Boolean(title) && fields.title.source !== 'filename', issuer: Boolean(parsed.issuer), date: Boolean(parsed.issuanceDate), result: Boolean(scoring.result) },
      fieldStatus: Object.fromEntries(Object.entries(fields).filter(([, v]) => v && typeof v === 'object' && 'status' in v).map(([k, v]) => [k, v.status])),
      attainedLevel: 'Expert / Mastery',
      masteryScore: outcome === 'rejected' ? 0 : 100
    },
    forensics
  };
}
