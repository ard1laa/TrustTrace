// Stage 3: certificate extraction and detection. These tests run the scanner
// in-process with injected OCR layouts and mocked providers — no real OCR,
// search or AI service is called and no certificate leaves the machine.
// (The labelled image set is evaluated separately: npm run eval:scanner.)
import { test, describe, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import sharp from 'sharp';
import { analyzeCertificateUpload, decideOutcome, geminiEnabled } from '../server/services/aiScanner.js';
import { metadataEvidence, contentEvidence, assessAiEvidence } from '../server/services/aiEvidence.js';
import { parseCertificate, extractFields, extractSignatories, dateRangesInLine, extractCertificateNumber } from '../server/services/certificateParser.js';
import { crossCheckEvent, resetCrossCheckState, redactPerson } from '../server/services/eventCrossCheck.js';
import { extractLayout, ocrCapabilities, textOnlyLayout } from '../server/services/ocrLayout.js';
import { analyzeTampering } from '../server/services/tamperForensics.js';
import { startServer, OPERATOR, JWT_SECRET } from './helpers.mjs';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const HOLDER = 'Nur Aisyah Binti Rahman';
let PNG;
before(async () => {
  PNG = await sharp({ create: { width: 1200, height: 850, channels: 3, background: '#fbfaf6' } }).png().toBuffer();
});

// A layout as an OCR provider would return it (boxes top to bottom).
function layoutOf(texts, { confidence = 0.95, provider = 'Test OCR', hasBoxes = true } = {}) {
  const lines = texts.map((t, i) => ({ text: t, confidence, angle: 0, words: [], box: hasBoxes ? { x: 0.2, y: 0.08 + i * 0.07, w: 0.6, h: 0.04 } : null }));
  return { provider, hasBoxes, trusted: true, width: 1200, height: 850, lines, attempted: [{ provider, result: 'ok' }], errors: [] };
}
const GENUINE = [
  'UNIVERSITI TEKNOLOGI MALAYSIA',
  'CERTIFICATE OF ACHIEVEMENT',
  'This certificate is proudly presented to',
  HOLDER,
  'for winning 1st Place in the',
  'UTM Digital Innovation Hackathon 2025',
  'held on 14 March 2025',
  'Certificate No: UTM-HACK-2025-0042',
  'Prof. Dr. Ahmad Zaki',
  'Dean, Faculty of Computing'
];
const clean = {
  assessImageQuality: async () => ({ level: 'good', issues: [], metrics: {} }),
  detectScene: async () => ({ verdict: 'flat', reason: 'Flat document layout confirmed.', geometry: null }),
  analyzeTampering: async () => ({ applicable: true, fieldsChecked: ['name', 'date', 'title'], regionAnalysis: true, signals: [], metrics: {}, verdict: 'clean' }),
  crossCheckEvent: async () => ({ status: 'not_performed', detail: 'Online cross-check is turned off on this server.', performed: false, evidence: [], deadDomains: [] }),
  gemini: null
};
async function scan(texts, { deps = {}, file = PNG, fileName = 'certificate.png', mimeType = 'image/png', studentName = HOLDER, layout, clientOcrText } = {}) {
  return analyzeCertificateUpload(
    { fileBase64: file.toString('base64'), fileName, mimeType, studentName, clientOcrText },
    { ...clean, extractLayout: async () => layout || layoutOf(texts), ...deps }
  );
}
const gateOf = (r, id) => r.forensics.gates.find((g) => g.id === id);

// PNG with an extra text chunk (as image generators and C2PA tools write them).
function pngWithChunk(png, type, key, value) {
  const data = Buffer.concat([Buffer.from(key, 'latin1'), Buffer.from([0]), ...(type === 'iTXt' ? [Buffer.from([0, 0, 0, 0])] : []), Buffer.from(value, 'latin1')]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typeBuf = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(Buffer.concat([typeBuf, data])) >>> 0);
  const iend = png.length - 12;
  return Buffer.concat([png.subarray(0, iend), len, typeBuf, data, crc, png.subarray(iend)]);
}

// Temporarily replaces global fetch, recording calls.
function mockFetch(handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  };
  return { calls, restore: () => (globalThis.fetch = original) };
}
const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
function withEnv(vars, fn) {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.entries(vars).forEach(([k, v]) => (v === undefined ? delete process.env[k] : (process.env[k] = v)));
  const restore = () => Object.entries(saved).forEach(([k, v]) => (v === undefined ? delete process.env[k] : (process.env[k] = v)));
  return Promise.resolve(fn()).finally(restore);
}

// ---------------------------------------------------------------------------
describe('valid certificates keep passing; results are explained', () => {
  test('a clean, readable certificate is verified, with structured results for every check', async () => {
    const r = await scan(GENUINE);
    assert.equal(r.forensics.outcome, 'verified', r.forensics.verdict);
    assert.ok(r.forensics.overallConfidence <= 90, 'never presented as 100% certain');
    assert.match(r.forensics.disclaimer, /cannot prove/);
    for (const g of r.forensics.gates) {
      for (const k of ['result', 'performed', 'essential', 'requiresHumanReview', 'certainty', 'evidence', 'detail']) assert.ok(k in g, `${g.id} has ${k}`);
    }
    const online = gateOf(r, 'gate_issuer');
    assert.equal(online.status, 'skipped');
    assert.equal(online.performed, false);
    assert.equal(online.essential, false, 'an optional check that is off does not block verification');
    assert.deepEqual(r.forensics.checksSummary.notPerformed, ['Issuer & Event']);
    assert.equal(r.extracted.achievementTitle, 'UTM Digital Innovation Hackathon 2025');
    assert.equal(r.extracted.certificateNumber, 'UTM-HACK-2025-0042');
    assert.equal(r.forensics.extraction.recipient.value, HOLDER);
    assert.equal(r.forensics.extraction.recipient.status, 'found');
    assert.equal(r.forensics.ocr.trusted, true);
    assert.ok(r.forensics.ocr.text.includes(HOLDER), 'the read text is kept for the reviewer');
  });

  test('decideOutcome: an essential check that could not run means "inconclusive", an optional one does not', () => {
    const g = (id, status, essential = true) => ({ id, status, essential });
    assert.equal(decideOutcome([g('a', 'pass'), g('b', 'skipped', false)]).outcome, 'verified');
    assert.equal(decideOutcome([g('a', 'pass'), g('b', 'inconclusive')]).outcome, 'inconclusive');
    assert.equal(decideOutcome([g('a', 'warn'), g('b', 'inconclusive')]).outcome, 'review');
    assert.equal(decideOutcome([g('a', 'fail'), g('b', 'warn')]).outcome, 'rejected');
  });
});

// ---------------------------------------------------------------------------
describe('information extraction', () => {
  const L = (texts, confidence = 0.95) => texts.map((t) => ({ text: t, confidence, box: null }));

  test('different titles and layouts: workshop, seminar, competition and Malay wording', () => {
    const cases = [
      [['GOOGLE DEVELOPER STUDENT CLUBS', 'Certificate of Participation', 'This is to certify that', 'Muhammad Hafiz Bin Ali', 'has actively participated in the hands-on', 'Flutter Forward Workshop 2025', 'organised on 5th July 2025'], 'Flutter Forward Workshop 2025', 'Workshop', '2025-07-05'],
      [['FACULTY OF LAW, UNIVERSITI MALAYA', 'CERTIFICATE OF ATTENDANCE', 'presented to', 'Tan Mei Ling', 'for attending the', 'Annual Cyber Law Seminar 2024', 'Date: 2 May 2024'], 'Annual Cyber Law Seminar 2024', 'Seminar', '2024-05-02'],
      [['SIJIL PENGHARGAAN', 'Dengan ini diberikan kepada', 'Ahmad Faiz Bin Hassan', 'atas penyertaan dalam', 'Pertandingan Debat Piala Naib Canselor 2025', 'Tarikh: 12/04/2025'], 'Pertandingan Debat Piala Naib Canselor 2025', 'Competition', '2025-04-12']
    ];
    for (const [texts, title, type, date] of cases) {
      const lines = L(texts);
      const parsed = parseCertificate(lines, {});
      const fields = extractFields(lines, parsed);
      assert.equal(fields.title.value, title, texts[1]);
      if (type) assert.equal(parsed.category.type, type, title);
      assert.equal(fields.issueDate.value || fields.eventDate.value, date, title);
      assert.ok(fields.recipient.value, `recipient found: ${title}`);
    }
  });

  test('event date vs issue date, ranges, organiser, certificate number and signatories', () => {
    const lines = L(['UNIVERSITI MALAYA', 'Certificate of Participation', 'This is to certify that', HOLDER, 'has participated in the', 'National Data Science Bootcamp 2025', 'held on 12-14 March 2025', 'Organised by: Persatuan Sains Data UM', 'Certificate No: UM-DSB-2025-0042', 'Date of issue: 20 March 2025', 'Prof. Dr. Ahmad Zaki', 'Dean, Faculty of Computer Science', 'Faculty Advisor']);
    const f = extractFields(lines, parseCertificate(lines, {}));
    assert.equal(f.eventDate.value, '2025-03-12');
    assert.equal(f.eventDate.endDate, '2025-03-14');
    assert.equal(f.issueDate.value, '2025-03-20');
    assert.equal(f.organiser.value, 'Persatuan Sains Data UM');
    assert.equal(f.certificateNumber.value, 'UM-DSB-2025-0042');
    assert.deepEqual(f.signatories.map((s) => [s.name, s.designation]), [['Prof. Dr. Ahmad Zaki', 'Dean, Faculty of Computer Science'], ['', 'Faculty Advisor']]);
    assert.equal(f.signatories[1].nameReadable, false, 'an image-only signature is reported as unreadable, not invented');
    assert.deepEqual(dateRangesInLine('March 3–5, 2025'), [{ start: '2025-03-03', end: '2025-03-05' }]);
  });

  test('missing vs unreadable information, and nothing invented', () => {
    const lines = L(['UNIVERSITI MALAYA', 'Certificate of Achievement', 'This is to certify that', 'for winning the Hackathon 2025', 'Date:', 'Certificate No:']);
    const f = extractFields(lines, parseCertificate(lines, {}));
    assert.equal(f.recipient.status, 'unreadable', 'a name slot exists but nothing legible is in it');
    assert.equal(f.issueDate.status, 'unreadable');
    assert.equal(f.certificateNumber.status, 'unreadable');
    assert.equal(f.organiser.status, 'not_found');
    const none = extractFields([], parseCertificate([], { fileName: 'Robotics Club Award.png' }), { fileName: 'Robotics Club Award.png', ocrAvailable: false });
    assert.equal(none.recipient.status, 'unreadable');
    assert.equal(none.title.source, 'filename', 'a title guessed from the file name is labelled as such');
    assert.equal(none.title.status, 'low_confidence');
    const noDigits = extractCertificateNumber(L(['Serial No: ABC']));
    assert.equal(noDigits.value, '', 'a "number" without digits is not accepted as one');
    assert.equal(noDigits.unreadable, true, 'the label is there, so it is reported as unreadable');
  });

  test('low-confidence OCR is flagged as such', () => {
    const lines = L(['UNIVERSITI MALAYA', 'Certificate of Achievement', 'presented to', HOLDER, 'for the Robotics Workshop 2025'], 0.4);
    const f = extractFields(lines, parseCertificate(lines, {}));
    assert.equal(f.recipient.status, 'low_confidence');
    assert.equal(f.recipient.confidence, 0.4);
  });
});

// ---------------------------------------------------------------------------
describe('OCR failures and provider resilience', () => {
  test('no OCR at all: inconclusive, every field unreadable, never verified', async () => {
    const r = await scan([], { layout: { provider: 'none', hasBoxes: false, trusted: true, lines: [], attempted: [{ provider: 'Google Cloud Vision', result: 'not_configured' }], errors: [] } });
    assert.equal(r.forensics.outcome, 'inconclusive');
    assert.equal(gateOf(r, 'gate_recipient').status, 'inconclusive');
    assert.equal(gateOf(r, 'gate_aiTemplate').status, 'inconclusive', 'content that was not read is not reported as checked');
    assert.equal(r.forensics.extraction.title.status !== 'found', true);
    assert.equal(r.forensics.extraction.recipient.status, 'unreadable');
    assert.deepEqual(r.forensics.ocr.attempted, [{ provider: 'Google Cloud Vision', result: 'not_configured' }]);
  });

  test('a provider that throws is contained: inconclusive, not a crash and not a pass', async () => {
    const r = await analyzeCertificateUpload(
      { fileBase64: PNG.toString('base64'), fileName: 'c.png', mimeType: 'image/png', studentName: HOLDER },
      { ...clean, extractLayout: async () => { throw new Error('Cloud Vision HTTP 503'); } }
    );
    assert.equal(r.forensics.outcome, 'inconclusive');
    assert.match(r.forensics.ocr.errors.join(' '), /503/);
  });

  test('text sent by the device is never trusted to verify a certificate', async () => {
    const r = await scan([], {
      layout: { provider: 'none', hasBoxes: false, trusted: true, lines: [], attempted: [], errors: [] },
      clientOcrText: GENUINE.join('\n')
    });
    assert.equal(r.forensics.ocrTrusted, false);
    assert.notEqual(r.forensics.outcome, 'verified');
    assert.match(gateOf(r, 'gate_recipient').detail, /cannot be relied on/);
  });

  test('missing Google Vision configuration: reported, no request sent', async () => {
    const m = mockFetch(() => jsonResponse({}));
    try {
      await withEnv({ OCR_PROVIDER: 'google', GOOGLE_VISION_API_KEY: undefined }, async () => {
        const l = await extractLayout(PNG, 'image/png');
        assert.equal(l.provider, 'none');
        assert.deepEqual(l.attempted.find((a) => a.provider === 'Google Cloud Vision'), { provider: 'Google Cloud Vision', result: 'not_configured' });
        assert.ok(l.attempted.filter((a) => a.provider.startsWith('Apple')).every((a) => a.result === 'disabled'));
        assert.equal(ocrCapabilities().any, false);
      });
      assert.equal(m.calls.length, 0);
    } finally {
      m.restore();
    }
  });

  test('Google Vision (mocked): used when configured; errors never expose the key', async () => {
    const key = `test-key-${crypto.randomBytes(6).toString('hex')}`;
    const page = { width: 1000, height: 700, blocks: [{ paragraphs: [{ words: [
      { symbols: [{ text: 'C' }, { text: 'e' }, { text: 'r' }, { text: 't', property: { detectedBreak: { type: 'LINE_BREAK' } } }], boundingBox: { vertices: [{ x: 100, y: 100 }, { x: 300, y: 100 }, { x: 300, y: 140 }, { x: 100, y: 140 }] }, confidence: 0.97 }
    ] }] }] };
    let m = mockFetch(() => jsonResponse({ responses: [{ fullTextAnnotation: { pages: [page] } }] }));
    try {
      await withEnv({ OCR_PROVIDER: 'google', GOOGLE_VISION_API_KEY: key }, async () => {
        const l = await extractLayout(PNG, 'image/png');
        assert.equal(l.provider, 'Google Cloud Vision');
        assert.equal(l.lines[0].text, 'Cert');
        assert.equal(l.trusted, true);
      });
    } finally {
      m.restore();
    }
    m = mockFetch(() => jsonResponse({ error: 'quota' }, 429));
    try {
      await withEnv({ OCR_PROVIDER: 'google', GOOGLE_VISION_API_KEY: key }, async () => {
        const l = await extractLayout(PNG, 'image/png');
        assert.equal(l.provider, 'none');
        assert.match(l.errors[0], /HTTP 429/);
        assert.ok(!l.errors.join(' ').includes(key));
      });
    } finally {
      m.restore();
    }
  });

  test('device OCR text is marked untrusted', () => {
    assert.equal(textOnlyLayout('hello', 'On-device OCR').trusted, false);
  });
});

// ---------------------------------------------------------------------------
describe('recipient name: only reliable mismatches reject', () => {
  const other = (conf, provider) => layoutOf(GENUINE.map((t) => (t === HOLDER ? 'Priya Devi Ramasamy' : t)), { confidence: conf, provider });
  test('a confidently read, clearly different name is rejected as "issued to someone else"', async () => {
    const r = await scan([], { layout: other(0.95) });
    assert.equal(r.forensics.outcome, 'rejected');
    assert.equal(gateOf(r, 'gate_recipient').statusLabel, 'Name mismatch');
    assert.ok(!/fraud|forg/i.test(gateOf(r, 'gate_recipient').detail));
  });
  test('the same mismatch read with low confidence goes to a registrar instead', async () => {
    const r = await scan([], { layout: other(0.5) });
    assert.equal(r.forensics.outcome, 'review');
    assert.match(gateOf(r, 'gate_recipient').detail, /low confidence/);
  });
  test('a name only a vision model reported never rejects', async () => {
    const texts = GENUINE.filter((t) => t !== HOLDER && !/presented to/.test(t));
    const r = await scan(texts, { deps: { gemini: { recipientName: 'Priya Devi Ramasamy' } } });
    assert.notEqual(r.forensics.outcome, 'rejected');
  });
});

// ---------------------------------------------------------------------------
describe('editing and manipulation signals go to a person, never auto-reject', () => {
  for (const [verdict, severity, label] of [['tampered', 'strong', /Strong signs of editing/], ['suspicious', 'moderate', /Possible edit/]]) {
    test(`tamper verdict "${verdict}" → review, explained as signs (not proof)`, async () => {
      const r = await scan(GENUINE, {
        deps: { analyzeTampering: async () => ({ applicable: true, fieldsChecked: ['name'], regionAnalysis: true, verdict, metrics: {}, signals: [{ id: 'ela', severity, field: 'name', detail: 'Error level analysis shows the recipient name was saved differently.' }] }) }
      });
      assert.equal(r.forensics.outcome, 'review');
      const g = gateOf(r, 'gate_tamper');
      assert.equal(g.status, 'warn');
      assert.match(g.statusLabel, label);
      assert.match(g.detail, /not proof/);
      assert.notEqual(g.certainty, 'high');
      assert.ok(r.forensics.reviewReasons.some((x) => /Tamper Forensics/.test(x)), 'the registrar sees why');
    });
  }

  test('conflicting dates on the certificate are flagged for review', async () => {
    const r = await scan(['UNIVERSITI MALAYA', 'Certificate of Participation', 'presented to', HOLDER, 'for the Robotics Bootcamp 2025', 'held on 10 August 2025', 'Date of issue: 1 March 2025']);
    assert.equal(r.forensics.outcome, 'review');
    assert.match(gateOf(r, 'gate_consistency').detail, /issued .* before the event/);
  });

  test('PDF digital signatures: coverage is checked, the signature is never called "valid"', async () => {
    const body = '%PDF-1.7\n1 0 obj << /Type /Sig /ByteRange [0 100 150 PLACEHOLDER] /Contents <00> >> endobj\n';
    const make = (extra) => {
      let s = body + 'x'.repeat(200) + '\n%%EOF\n';
      const total = Buffer.byteLength(s.replace('PLACEHOLDER', '0000'));
      s = s.replace('PLACEHOLDER', String(total - 150).padStart(4, '0'));
      return Buffer.from(s + extra);
    };
    const whole = await analyzeTampering({ buffer: make(''), mimeType: 'application/pdf' });
    assert.equal(whole.metrics.signature.present, true);
    assert.equal(whole.metrics.signature.coversWholeFile, true);
    assert.equal(whole.metrics.signature.cryptographicallyVerified, false);
    const appended = await analyzeTampering({ buffer: make('1 0 obj << /Annots [] >> endobj\n%%EOF\n'), mimeType: 'application/pdf' });
    assert.equal(appended.metrics.signature.coversWholeFile, false);
    assert.ok(appended.signals.some((s) => s.id === 'pdfAfterSigning' && s.severity === 'moderate'));
  });
});

// ---------------------------------------------------------------------------
describe('AI-generated certificates: evidence levels', () => {
  test('a filename alone never establishes AI generation: weak → review', async () => {
    const r = await scan(GENUINE, { fileName: 'ChatGPT Image Mar 3, 2025, 10_15_22 AM.png' });
    assert.equal(r.forensics.outcome, 'review');
    assert.equal(gateOf(r, 'gate_metadata').status, 'warn');
    assert.equal(r.forensics.aiAssessment.level, 'inconclusive');
    assert.equal(r.forensics.isAiRejected, false);
  });

  test('template similarity alone never establishes fraud: one phrase → review, not rejection', async () => {
    const r = await scan([...GENUINE.slice(0, 8), 'Prof. Kenji Tanaka', 'Programme Director']);
    assert.equal(r.forensics.outcome, 'review');
    assert.equal(r.forensics.aiAssessment.level, 'inconclusive');
    assert.match(gateOf(r, 'gate_aiTemplate').detail, /Real certificates can contain it too/);
  });

  test('several template phrases → strong suspicion, still a human decision', async () => {
    const r = await scan(['GLOBAL INSTITUTE OF ARTIFICIAL INTELLIGENCE', 'Certificate of Excellence', 'presented to', HOLDER, 'Credential ID GIAI-MLNN-2025', 'Dr. Evelyn Reed']);
    assert.equal(r.forensics.aiAssessment.level, 'strong_suspicion');
    assert.equal(r.forensics.outcome, 'review');
  });

  test('an uncertain vision-model prediction is never "confirmed"', async () => {
    const r = await scan(GENUINE, { deps: { gemini: { isAiGeneratedOrFake: true } } });
    assert.equal(r.forensics.aiAssessment.level, 'inconclusive');
    assert.equal(r.forensics.outcome, 'review');
  });

  test('AI-assisted design (composite) is not treated as a fake', async () => {
    const xmp = '<x:xmpmeta><rdf:Description Iptc4xmpExt:DigitalSourceType="http://cv.iptc.org/newscodes/digitalsourcetype/compositeWithTrainedAlgorithmicMedia"/></x:xmpmeta>';
    const r = await scan(GENUINE, { file: pngWithChunk(PNG, 'iTXt', 'XML:com.adobe.xmp', xmp) });
    assert.notEqual(r.forensics.outcome, 'rejected');
    assert.equal(r.forensics.aiAssessment.level, 'inconclusive');
  });

  test('confirmed evidence — the file declares it was AI-generated — is rejected automatically', async () => {
    const xmp = '<x:xmpmeta><rdf:Description Iptc4xmpExt:DigitalSourceType="http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia"/></x:xmpmeta>';
    for (const file of [pngWithChunk(PNG, 'iTXt', 'XML:com.adobe.xmp', xmp), pngWithChunk(PNG, 'tEXt', 'parameters', 'a certificate, ornate border\nSteps: 30, Sampler: DPM++ 2M, CFG scale: 7')]) {
      const r = await scan(GENUINE, { file });
      assert.equal(r.forensics.outcome, 'rejected', r.forensics.verdict);
      assert.equal(r.forensics.aiAssessment.level, 'confirmed');
      assert.equal(r.forensics.isAiRejected, true);
      assert.equal(gateOf(r, 'gate_metadata').certainty, 'high');
    }
  });

  test('evidence combination rules (unit)', () => {
    assert.equal(assessAiEvidence([]).level, 'none');
    assert.equal(assessAiEvidence([], { contentReadable: false }).level, 'inconclusive');
    assert.equal(assessAiEvidence(metadataEvidence('', 'chatgpt image 1.png')).level, 'inconclusive');
    assert.equal(assessAiEvidence([...metadataEvidence('', 'chatgpt image 1.png'), ...contentEvidence('Kenji Tanaka')]).level, 'strong_suspicion', 'two independent weak sources');
    assert.equal(assessAiEvidence(metadataEvidence('Software: Midjourney v6')).level, 'confirmed');
    assert.equal(assessAiEvidence(metadataEvidence('Creator Tool: OpenAI')).level, 'strong_suspicion', 'a vendor name alone is not proof');
    assert.equal(contentEvidence('a ChatGPT Workshop for students').length, 0, 'certificate wording about AI is not evidence');
  });
});

// ---------------------------------------------------------------------------
describe('event and programme cross-check (mocked sources)', () => {
  afterEach(() => resetCrossCheckState());
  const search = (results) => ({ web: { results } });
  const deps = (routes, seen = []) => ({
    getJson: async (url) => {
      seen.push(url);
      for (const [match, reply] of routes) if (url.includes(match)) return typeof reply === 'function' ? reply() : reply;
      return {};
    },
    resolveDomain: async (d) => d !== 'dead-domain-example.com'
  });
  const run = (args, d) => withEnv({ EVENT_CROSSCHECK: 'on', BRAVE_SEARCH_API_KEY: 'test-brave-key' }, () => crossCheckEvent(args, d));

  test('a match is "confirmed"', async () => {
    const r = await run({ eventName: 'UTM Digital Innovation Hackathon', issuer: 'Universiti Teknologi Malaysia', certificateYear: 2025 },
      deps([['brave', search([{ title: 'UTM Digital Innovation Hackathon 2025 | Universiti Teknologi Malaysia', url: 'https://utm.example/hack', description: 'March 2025' }])], ['wikipedia', { query: { search: [] } }]]));
    assert.equal(r.status, 'confirmed');
    assert.match(r.detail, /together with Universiti Teknologi Malaysia/);
  });

  test('found only for other years → "conflicting", which asks a person (never rejects)', async () => {
    const r = await run({ eventName: 'UTM Digital Innovation Hackathon', issuer: 'Universiti Teknologi Malaysia', certificateYear: 2025 },
      deps([['brave', search([{ title: 'UTM Digital Innovation Hackathon 2021', url: 'https://utm.example/2021', description: 'Held in 2021' }])], ['wikipedia', { query: { search: [] } }]]));
    assert.equal(r.status, 'conflicting');
    assert.deepEqual(r.yearsFoundOnline, [2021]);
    const scanned = await scan(GENUINE, { deps: { crossCheckEvent: async () => r } });
    assert.equal(scanned.forensics.outcome, 'review');
    assert.equal(gateOf(scanned, 'gate_issuer').status, 'warn');
  });

  test('not found online → "no_evidence", explained, and the certificate still verifies', async () => {
    const r = await run({ eventName: 'Kelab Robotik Skudai Mini Challenge', issuer: 'Kelab Robotik Skudai', certificateYear: 2025 },
      deps([['brave', search([])], ['wikipedia', { query: { search: [] } }]]));
    assert.equal(r.status, 'no_evidence');
    assert.match(r.detail, /not evidence that it didn't happen/);
    const scanned = await scan(GENUINE, { deps: { crossCheckEvent: async () => r } });
    assert.equal(scanned.forensics.outcome, 'verified');
    assert.equal(gateOf(scanned, 'gate_issuer').result, 'warning');
  });

  test('provider failures and rate limits: "unavailable", skipped safely, then paused', async () => {
    const failing = () => {
      const e = new Error('HTTP 429');
      e.status = 429;
      throw e;
    };
    const seen = [];
    const r = await run({ eventName: 'Some Event', issuer: 'Some Org' }, deps([['brave', failing], ['wikipedia', failing]], seen));
    assert.equal(r.status, 'unavailable');
    const again = await run({ eventName: 'Another Event', issuer: 'Another Org' }, deps([], seen));
    assert.equal(again.status, 'unavailable');
    assert.equal(seen.length, 2, 'paused after a 429: no further requests');
    const scanned = await scan(GENUINE, { deps: { crossCheckEvent: async () => r } });
    assert.equal(gateOf(scanned, 'gate_issuer').status, 'skipped');
    assert.equal(scanned.forensics.outcome, 'verified');
  });

  test('outbound requests are capped per minute', async () => {
    const seen = [];
    await withEnv({ EVENT_CROSSCHECK_MAX_PER_MIN: '2' }, async () => {
      for (let i = 0; i < 3; i++) await run({ eventName: `Event ${i}`, issuer: 'Org' }, deps([['brave', search([])], ['wikipedia', { query: { search: [] } }]], seen));
    });
    assert.equal(seen.length, 4, 'two look-ups (search + Wikipedia each); the third was not sent');
  });

  test('turned off by default; and the student’s name is never sent', async () => {
    assert.equal((await withEnv({ EVENT_CROSSCHECK: undefined }, () => crossCheckEvent({ eventName: 'X Event', issuer: 'Y' }))).status, 'not_performed');
    const seen = [];
    await run({ eventName: 'Nur Aisyah Hackathon Champion', issuer: 'Universiti Malaya', studentName: HOLDER, text: 'Nur Aisyah Binti Rahman www.dead-domain-example.com' },
      deps([['brave', search([])], ['wikipedia', { query: { search: [] } }]], seen));
    assert.ok(seen.length > 0);
    assert.ok(seen.every((u) => !/aisyah|rahman/i.test(decodeURIComponent(u))), seen.join(' | '));
    assert.equal(redactPerson('Hackathon of Nur Aisyah', HOLDER), 'Hackathon of');
  });

  test('a dead website printed on the certificate is a reason to look, not to reject', async () => {
    const r = await run({ eventName: 'Hackathon', issuer: 'Org', text: 'visit www.dead-domain-example.com' }, deps([['brave', search([])], ['wikipedia', { query: { search: [] } }]]));
    assert.deepEqual(r.deadDomains, ['dead-domain-example.com']);
    const scanned = await scan(GENUINE, { deps: { crossCheckEvent: async () => r } });
    assert.equal(scanned.forensics.outcome, 'review');
  });
});

// ---------------------------------------------------------------------------
describe('optional Gemini', () => {
  test('disabled in production unless explicitly enabled; dev uses it when a key is set', async () => {
    await withEnv({ NODE_ENV: 'production', GEMINI_API_KEY: 'k', GEMINI_ENABLED: undefined }, () => assert.equal(geminiEnabled(), false));
    await withEnv({ NODE_ENV: 'production', GEMINI_API_KEY: 'k', GEMINI_ENABLED: 'true' }, () => assert.equal(geminiEnabled(), true));
    await withEnv({ NODE_ENV: 'test', GEMINI_API_KEY: '', GEMINI_ENABLED: undefined }, () => assert.equal(geminiEnabled(), false));
  });

  test('production with a key but not enabled: the certificate is not sent anywhere', async () => {
    const m = mockFetch(() => jsonResponse({}));
    try {
      await withEnv({ NODE_ENV: 'production', GEMINI_API_KEY: 'k', GEMINI_ENABLED: undefined }, async () => {
        const { gemini, ...withoutGemini } = clean;
        await analyzeCertificateUpload({ fileBase64: PNG.toString('base64'), fileName: 'c.png', mimeType: 'image/png', studentName: HOLDER }, { ...withoutGemini, extractLayout: async () => layoutOf(GENUINE) });
      });
      assert.equal(m.calls.filter((c) => c.url.includes('generativelanguage')).length, 0);
    } finally {
      m.restore();
    }
  });

  test('enabled (mocked): used as extra evidence; an outage is handled', async () => {
    const reply = { candidates: [{ content: { parts: [{ text: JSON.stringify({ isAiGeneratedOrFake: false, nameLooksEdited: false, recipientName: HOLDER }) }] } }] };
    let m = mockFetch((url) => (url.includes('generativelanguage') ? jsonResponse(reply) : jsonResponse({})));
    try {
      await withEnv({ NODE_ENV: 'test', GEMINI_API_KEY: 'k', GEMINI_ENABLED: undefined }, async () => {
        const { gemini, ...withoutGemini } = clean;
        const r = await analyzeCertificateUpload({ fileBase64: PNG.toString('base64'), fileName: 'c.png', mimeType: 'image/png', studentName: HOLDER }, { ...withoutGemini, extractLayout: async () => layoutOf(GENUINE) });
        assert.match(r.engineUsed, /Gemini/);
        assert.equal(r.forensics.outcome, 'verified');
      });
      assert.equal(m.calls.filter((c) => c.url.includes('generativelanguage')).length, 1);
    } finally {
      m.restore();
    }
    m = mockFetch(() => {
      throw new Error('network down');
    });
    try {
      await withEnv({ NODE_ENV: 'test', GEMINI_API_KEY: 'k' }, async () => {
        const { gemini, ...withoutGemini } = clean;
        const r = await analyzeCertificateUpload({ fileBase64: PNG.toString('base64'), fileName: 'c.png', mimeType: 'image/png', studentName: HOLDER }, { ...withoutGemini, extractLayout: async () => layoutOf(GENUINE) });
        assert.equal(r.forensics.outcome, 'verified', 'the optional model failing does not change the result');
      });
    } finally {
      m.restore();
    }
  });
});

// ---------------------------------------------------------------------------
describe('human review routing and cross-institution review (server)', () => {
  let srv;
  let call;
  let op;
  before(async () => {
    srv = await startServer({}, { operator: true });
    call = srv.call;
    op = (await call('/auth/login', { method: 'POST', body: OPERATOR })).data;
  });
  after(() => srv?.stop());

  const seal = (userId, extracted, forensics) => {
    const body = Buffer.from(JSON.stringify({ p: { userId, extracted, forensics }, exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
    return `${body}.${crypto.createHmac('sha256', `${JWT_SECRET}:sealed`).update(body).digest('base64url')}`;
  };
  const registrar = async (inst, email) => {
    const r = await call('/auth/register', { method: 'POST', body: { role: 'admin', name: `Reg ${inst.acronym}`, email, password: 'password123', institutionId: inst.id } });
    await call(`/admin/access-requests/${r.data.user.id}/decision`, { method: 'POST', token: op.token, body: { decision: 'approve' } });
    return (await call('/auth/login', { method: 'POST', body: { email, password: 'password123' } })).data;
  };

  test('a flagged certificate goes to the student’s registrar and the scanner-read organiser, with its explanations', async () => {
    const ipta = (await call('/institutions?category=IPTA')).data.institutions;
    const utm = ipta.find((i) => i.acronym === 'UTM');
    const um = ipta.find((i) => i.acronym === 'UM');
    const regUtm = await registrar(utm, 'registrar@utm.edu.my');
    const regUm = await registrar(um, 'registrar@um.edu.my');
    const s = (await call('/auth/register', { method: 'POST', body: { role: 'student', name: HOLDER, email: 'aisyah@student.utm.my', password: 'password123', fieldOfStudy: 'law', institutionId: utm.id } })).data;
    const reason = 'Tamper Forensics: Error level analysis shows the recipient name was saved differently. These are possible signs of editing, not proof — a registrar will compare with the issuer’s records.';
    const extracted = { achievementTitle: 'Data Bootcamp', issuingOrganization: 'Kelab Data Pelajar', organiser: 'Universiti Malaya', issuanceDate: '2025-03-01' };
    const forensics = { passed: true, outcome: 'review', reviewReasons: [reason], fileHash: crypto.randomBytes(16).toString('hex'), aiAssessment: { level: 'none' } };
    const r = await call('/credentials/issue', { method: 'POST', token: s.token, body: { achievementTitle: 'Data Bootcamp', issuingOrganization: 'Kelab Data Pelajar', issuanceDate: '2025-03-01', competencyDomain: 'Leadership', scanToken: seal(s.user.id, extracted, forensics) } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.credential.state, 'Draft', 'not minted automatically');
    assert.equal(r.data.credential.review.organiserInstitutionId, um.id, 'organiser taken from the sealed "Organised by" line');
    for (const reg of [regUtm, regUm]) {
      const seen = (await call('/users', { token: reg.token })).data.credentials.find((c) => c.id === r.data.credential.id);
      assert.ok(seen, 'both relevant registrars see it');
      assert.deepEqual(seen.aiForensics.reviewReasons, [reason], 'with the explanation');
    }
    // Conflicting decisions still go to the Platform Operator, with reasons on record.
    await call(`/credentials/${r.data.credential.id}/review`, { method: 'POST', token: regUtm.token, body: { decision: 'approve', reason: 'Matches our records' } });
    await call(`/credentials/${r.data.credential.id}/review`, { method: 'POST', token: regUm.token, body: { decision: 'reject', reason: 'Not on our participant list' } });
    const escalated = (await call('/operator/reviews', { token: op.token })).data.escalated;
    assert.ok(escalated.some((c) => c.id === r.data.credential.id));
    const audit = (await call(`/operator/audit?targetId=${r.data.credential.id}`, { token: op.token })).data.entries.map((e) => e.reason).filter(Boolean);
    assert.ok(audit.includes('Matches our records') && audit.includes('Not on our participant list'));
  });

  test('a rejected scan cannot be added; an inconclusive one waits for a registrar', async () => {
    const utm = (await call('/institutions?category=IPTA')).data.institutions.find((i) => i.acronym === 'UTM');
    const s = (await call('/auth/register', { method: 'POST', body: { role: 'student', name: 'Second Student', email: 'second@student.utm.my', password: 'password123', fieldOfStudy: 'law', institutionId: utm.id } })).data;
    const body = (forensics) => ({ achievementTitle: 'Award', issuanceDate: '2025-03-01', competencyDomain: 'Leadership', scanToken: seal(s.user.id, { achievementTitle: 'Award' }, { fileHash: crypto.randomBytes(16).toString('hex'), ...forensics }) });
    const rejected = await call('/credentials/issue', { method: 'POST', token: s.token, body: body({ passed: false, outcome: 'rejected', rejectionReasons: ['File Metadata: The file declares AI generation.'] }) });
    assert.equal(rejected.status, 422);
    const inconclusive = await call('/credentials/issue', { method: 'POST', token: s.token, body: body({ passed: true, outcome: 'inconclusive', reviewReasons: ['Recipient Identity: unreadable'] }) });
    assert.equal(inconclusive.data.credential.state, 'Draft');
  });
});
