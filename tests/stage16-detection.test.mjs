// Stage 16 — certificate detection quality on cases the Stage 3 set did not
// cover: Malay text, JPEG/WebP/PDF, other fonts/layouts, low quality, wrong
// recipient, invalid/future dates, missing fields, AI-declared metadata and a
// duplicate upload by another account. Synthetic images only.
//
// The assertions are SAFETY PROPERTIES of the policy, not accuracy claims:
//   - a genuine certificate is never rejected automatically;
//   - a degraded, incomplete or mismatched upload is never auto-verified;
//   - clear evidence (declared AI generation, same file on another account) is not verified.
// Outcomes are printed and summarised in docs/STAGE16_DETECTION.md.
// Needs the local OCR (macOS Vision helper, server/ocr/vision_layout); skipped elsewhere.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import sharp from 'sharp';
import { ROOT, startServer, OPERATOR } from './helpers.mjs';
import { analyzeCertificateUpload } from '../server/services/aiScanner.js';

const HELPER = path.join(ROOT, 'server', 'ocr', 'vision_layout');
const SKIP = process.platform !== 'darwin' || !fs.existsSync(HELPER) ? 'needs the local macOS Vision OCR helper (npm run build:ocr)' : false;
const HOLDER = 'Nur Aisyah Binti Ahmad';
const outcomes = [];

const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
function svgCertificate({ heading = 'Certificate of Participation', lead = 'This certifies that', name = HOLDER, body = 'took part in the Synthetic Robotics Workshop 2025', date = 'held on 14 March 2025', issuer = 'Universiti Teknologi Malaysia', font = 'Helvetica', align = 'middle', extra = '' } = {}) {
  const x = align === 'middle' ? 800 : 160;
  const t = (y, size, text, weight = 'normal') => (text ? `<text x="${x}" y="${y}" font-family="${font}" font-size="${size}" font-weight="${weight}" text-anchor="${align}" fill="#1b1b1b">${esc(text)}</text>` : '');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1130"><rect width="1600" height="1130" fill="#fdfbf5"/><rect x="40" y="40" width="1520" height="1050" fill="none" stroke="#1f3a5f" stroke-width="8"/>
    ${t(220, 60, issuer, 'bold')}${t(350, 50, heading)}${t(460, 34, lead)}${t(570, 60, name, 'bold')}${t(670, 34, body)}${t(760, 32, date)}${extra}</svg>`;
}
const png = (opts) => sharp(Buffer.from(svgCertificate(opts))).png().toBuffer();

// A one-page PDF with real text (the scanner reads PDF text directly).
function pdf(lines) {
  const content = ['BT', '/F1 22 Tf', '80 520 Td', ...lines.flatMap((l, i) => [i ? '0 -40 Td' : '', `(${l.replace(/[()\\]/g, '')}) Tj`]).filter(Boolean), 'ET'].join('\n');
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 842 595] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>', `<< /Length ${content.length} >>\nstream\n${content}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let out = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}

async function scan(label, buffer, mimeType, { holder = HOLDER } = {}) {
  const r = await analyzeCertificateUpload({ fileBase64: buffer.toString('base64'), fileName: `synthetic-${label.replace(/\W+/g, '-')}.${mimeType.split('/')[1]}`, mimeType, studentName: holder, studentField: 'computer-science' });
  const f = r.forensics;
  outcomes.push({ case: label, outcome: f.outcome, reasons: (f.reviewReasons || []).slice(0, 2).join(' / ') || f.summary || '' });
  return { outcome: f.outcome, extracted: r.extracted, forensics: f };
}

describe('Stage 16 — detection quality (synthetic, local OCR)', { skip: SKIP }, () => {
  after(() => {
    console.log('\n  Stage 16 outcomes:');
    for (const o of outcomes) console.log(`    ${o.outcome.padEnd(12)} ${o.case}${o.reasons ? `  — ${o.reasons.slice(0, 110)}` : ''}`);
  });

  test('genuine variants are never rejected automatically (English, Malay, JPEG, WebP, PDF, other font, left layout)', async () => {
    const base = await png();
    const cases = [
      ['genuine · English PNG', base, 'image/png'],
      ['genuine · Malay PNG', await png({ heading: 'Sijil Penyertaan', lead: 'Dengan ini disahkan bahawa', body: 'telah menyertai Bengkel Robotik Sintetik 2025', date: 'pada 14 Mac 2025' }), 'image/png'],
      ['genuine · JPEG (q85)', await sharp(base).jpeg({ quality: 85 }).toBuffer(), 'image/jpeg'],
      ['genuine · WebP', await sharp(base).webp({ quality: 90 }).toBuffer(), 'image/webp'],
      ['genuine · PDF (text)', pdf(['Universiti Teknologi Malaysia', 'Certificate of Participation', 'This certifies that', HOLDER, 'took part in the Synthetic Robotics Workshop 2025', 'held on 14 March 2025']), 'application/pdf'],
      ['genuine · serif font', await png({ font: 'Times New Roman' }), 'image/png'],
      ['genuine · left-aligned layout', await png({ align: 'start' }), 'image/png']
    ];
    for (const [label, buf, mime] of cases) {
      const r = await scan(label, buf, mime);
      assert.notEqual(r.outcome, 'rejected', `${label} must not be rejected automatically`);
    }
    const malay = outcomes.find((o) => o.case === 'genuine · Malay PNG');
    assert.ok(malay);
  });

  test('degraded, incomplete or mismatched uploads are never auto-verified', async () => {
    const base = await png();
    const tiny = await sharp(base).resize(360).blur(2.2).jpeg({ quality: 35 }).toBuffer();
    const cases = [
      ['low quality · downscaled + blurred', await sharp(tiny).resize(1600).jpeg({ quality: 40 }).toBuffer(), 'image/jpeg'],
      ['wrong recipient name', await png({ name: 'Muhammad Hafiz Bin Rahman' }), 'image/png'],
      ['missing name and date', await png({ name: '', date: '' }), 'image/png'],
      ['invalid date (31 February)', await png({ date: 'held on 31 February 2025' }), 'image/png'],
      ['future date (2031)', await png({ date: 'held on 14 March 2031' }), 'image/png']
    ];
    for (const [label, buf, mime] of cases) {
      const r = await scan(label, buf, mime);
      assert.notEqual(r.outcome, 'verified', `${label} must not be auto-verified`);
    }
  });

  test('an explicit recipient that is someone else is not overridden by account words elsewhere on the page', async () => {
    // Account "Demo Student Alpha"; the issuer line contains "Demo … Alpha"; the printed recipient is another person.
    const buf = await png({ issuer: 'Synthetic Demo University Alpha', name: 'Somebody Else Synthetic' });
    const r = await scan('recipient differs; account words only in the issuer line', buf, 'image/png', { holder: 'Demo Student Alpha' });
    assert.notEqual(r.outcome, 'verified');
    assert.match(JSON.stringify(r.forensics), /printed recipient reads/);
  });

  test('a file that declares AI generation in its metadata is not verified', async () => {
    const buf = await sharp(await png()).jpeg({ quality: 90 }).withExif({ IFD0: { Software: 'DALL-E 3 (OpenAI)', ImageDescription: 'AI generated image' } }).toBuffer();
    const r = await scan('metadata declares AI generation', buf, 'image/jpeg');
    assert.notEqual(r.outcome, 'verified');
  });

  test('the same certificate file uploaded by a second account is rejected (confirmed evidence)', async () => {
    const srv = await startServer({ OCR_PROVIDER: 'auto' }, { operator: true });
    try {
      const inst = (await srv.call('/institutions?category=IPTA')).data.institutions.find((i) => i.acronym === 'UTM');
      const a = (await srv.call('/auth/register', { method: 'POST', body: { role: 'student', name: HOLDER, email: 'aisyah@student.utm.my', password: 'password123', institutionId: inst.id } })).data;
      const b = (await srv.call('/auth/register', { method: 'POST', body: { role: 'student', name: 'Siti Synthetic', email: 'siti@student.utm.my', password: 'password123', institutionId: inst.id } })).data;
      const file = (await png()).toString('base64');
      const first = await srv.call('/certificates/verify-upload', { method: 'POST', token: a.token, body: { fileBase64: file, fileName: 'c.png', mimeType: 'image/png' } });
      const issued = await srv.call('/credentials/issue', { method: 'POST', token: a.token, body: { achievementTitle: 'Synthetic Robotics Workshop 2025', issuingOrganization: 'Universiti Teknologi Malaysia', competencyDomain: 'Leadership', issuanceDate: '2025-03-14', scanToken: first.data.scanToken } });
      assert.equal(issued.status, 200);
      const second = await srv.call('/certificates/verify-upload', { method: 'POST', token: b.token, body: { fileBase64: file, fileName: 'c.png', mimeType: 'image/png' } });
      outcomes.push({ case: 'duplicate · same file, second account', outcome: second.data.forensics?.outcome || `HTTP ${second.status}`, reasons: (second.data.forensics?.reviewReasons || []).slice(0, 1).join('') });
      assert.notEqual(second.data.forensics?.outcome, 'verified');
    } finally {
      srv.stop();
    }
  });
});
