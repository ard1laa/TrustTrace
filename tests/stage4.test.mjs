// Stage 4: secure storage of original certificate files and student-controlled
// recruiter sharing. Every server runs on a throwaway data folder with OCR
// turned off (uploads are "inconclusive" and go to a registrar), and storage is
// the local encrypted driver, the in-memory driver or a mock S3 server.
// Run: npm test
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import sharp from 'sharp';
import { startServer, OPERATOR, JWT_SECRET } from './helpers.mjs';
import { detectFileType, safeFileName, validateOriginalUpload, contentDisposition, ORIGINAL_MAX_BYTES } from '../server/services/originalFiles.js';
import { createOriginalStore, encryptObject, decryptObject, signS3Request, originalStorageConfigProblems, parseKey, OriginalStorageError } from '../server/services/originalStorage.js';
import { productionConfigProblems } from '../server/services/config.js';

const PASSWORD = 'password123';
const readDb = (srv) => JSON.parse(fs.readFileSync(path.join(srv.dataDir, 'trusttrace_db.json'), 'utf8'));
const STAFF_ID = { dataUrl: `data:image/png;base64,${Buffer.from('staff-id').toString('base64')}`, fileName: 'staff-id.png', mimeType: 'image/png' };

// A distinct certificate-like image per call (each file can only be added once).
let shade = 0;
async function certificatePng() {
  shade += 1;
  return sharp({ create: { width: 900, height: 640, channels: 3, background: { r: 240, g: 236 - (shade % 40), b: 220 + (shade % 30) } } })
    .composite([{ input: Buffer.from(`<svg width="900" height="640"><text x="80" y="300" font-size="48">Certificate ${shade}</text></svg>`), top: 0, left: 0 }])
    .png()
    .toBuffer();
}
// A minimal valid PDF.
function certificatePdf(label = 'Certificate') {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 842 595] /Contents 4 0 R >>'];
  const stream = `BT /F1 24 Tf 100 300 Td (${label} ${crypto.randomUUID()}) Tj ET`;
  objs.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  let pdf = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((o, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

// The same encrypted+authenticated format as sealPrivatePayload, for forging expired grants.
function privatePayload(payload, expOffsetS) {
  const key = crypto.createHash('sha256').update(`${JWT_SECRET}:private-payload`).digest();
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(JSON.stringify({ p: payload, exp: Math.floor(Date.now() / 1000) + expOffsetS })), c.final()]);
  return `p1.${iv.toString('base64url')}.${ct.toString('base64url')}.${c.getAuthTag().toString('base64url')}`;
}

// Shared world: one server, three institutions, students, recruiters.
async function setupWorld(env = {}) {
  const srv = await startServer({ OCR_PROVIDER: 'none', ...env }, { operator: true });
  const { call } = srv;
  const login = async (email, password = PASSWORD) => (await call('/auth/login', { method: 'POST', body: { email, password } })).data;
  const w = { srv, call, login };
  w.op = await login(OPERATOR.email, OPERATOR.password);
  const ipta = (await call('/institutions?category=IPTA')).data.institutions;
  w.inst = { utm: ipta.find((i) => i.acronym === 'UTM'), um: ipta.find((i) => i.acronym === 'UM'), uitm: ipta.find((i) => i.acronym === 'UiTM') };
  for (const [key, inst, email] of [['regUtm', w.inst.utm, 'registrar@utm.edu.my'], ['regUm', w.inst.um, 'registrar@um.edu.my'], ['regUitm', w.inst.uitm, 'registrar@uitm.edu.my']]) {
    const r = await call('/auth/register', { method: 'POST', body: { role: 'admin', name: `Registrar ${inst.acronym}`, email, password: PASSWORD, institutionId: inst.id, verificationProof: STAFF_ID } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal((await call(`/admin/access-requests/${r.data.user.id}/decision`, { method: 'POST', token: w.op.token, body: { decision: 'approve' } })).status, 200);
    w[key] = await login(email);
  }
  const student = async (name, email, inst) => {
    const r = await call('/auth/register', { method: 'POST', body: { role: 'student', name, email, password: PASSWORD, fieldOfStudy: 'computer-science', institutionId: inst.id } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return r.data;
  };
  w.alice = await student('Alice Tan', 'alice@student.utm.my', w.inst.utm);
  w.bob = await student('Bob Lim', 'bob@student.utm.my', w.inst.utm);
  const rec = await call('/auth/register', { method: 'POST', body: { role: 'recruiter', name: 'Rita Recruiter', email: 'rita@acme-hiring.com', password: PASSWORD, companyName: 'Acme Hiring' } });
  assert.equal((await call(`/admin/access-requests/${rec.data.user.id}/decision`, { method: 'POST', token: w.op.token, body: { decision: 'approve' } })).status, 200);
  w.rita = await login('rita@acme-hiring.com');
  w.pendingRec = (await call('/auth/register', { method: 'POST', body: { role: 'recruiter', name: 'Pat Pending', email: 'pat@other-hiring.com', password: PASSWORD, companyName: 'Other' } })).data;

  w.upload = (token, file, { mimeType = 'image/png', fileName = 'certificate.png', studentUserId } = {}) =>
    call('/certificates/verify-upload', { method: 'POST', token, body: { fileBase64: `data:${mimeType};base64,${file.toString('base64')}`, fileName, mimeType, studentUserId } });
  // Upload + issue → a Draft credential holding the original.
  w.addCertificate = async (who, { file, issuer = 'Google Developer Group KL', title = 'Workshop Certificate', mimeType, fileName } = {}) => {
    const bytes = file || (await certificatePng());
    const up = await w.upload(who.token, bytes, { mimeType, fileName });
    assert.equal(up.status, 200, JSON.stringify(up.data));
    assert.equal(up.data.originalStored, true);
    const issued = await call('/credentials/issue', { method: 'POST', token: who.token, body: { achievementTitle: title, issuingOrganization: issuer, competencyDomain: 'Leadership', issuanceDate: '2026-03-01', scanToken: up.data.scanToken } });
    assert.equal(issued.status, 200, JSON.stringify(issued.data));
    return { credential: issued.data.credential, bytes, scanToken: up.data.scanToken };
  };
  w.review = (token, id, decision, reason = 'Checked against our records') => call(`/credentials/${id}/review`, { method: 'POST', token, body: { decision, reason } });
  // Approve as the student's institution so the credential is issued (Locked).
  w.lockedCertificate = async (who, opts) => {
    const made = await w.addCertificate(who, opts);
    const r = await w.review(w.regUtm.token, made.credential.id, 'approve');
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return made;
  };
  w.meta = (token, id) => call(`/credentials/${id}/original`, { token });
  w.content = async (token, id, grant, headers = {}, suffix = '') => {
    const res = await fetch(`${srv.base}/credentials/${id}/original/content${suffix}`, {
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(grant ? { 'X-Original-Grant': grant } : {}), ...headers }
    });
    const body = Buffer.from(await res.arrayBuffer());
    let json = null;
    try {
      json = JSON.parse(body.toString('utf8'));
    } catch {
      // binary
    }
    return { status: res.status, headers: res.headers, body, json };
  };
  // Metadata, then the file, as both apps do.
  w.open = async (token, id) => {
    const m = await w.meta(token, id);
    if (m.status !== 200) return { status: m.status, json: m.data };
    const c = await w.content(token, id, m.data.access.grant);
    return { ...c, meta: m.data };
  };
  w.share = (token, id, shared) => call(`/credentials/${id}/original/sharing`, { method: 'PATCH', token, body: { shared } });
  w.stored = (id) => readDb(srv).credentials.find((c) => c.id === id);
  w.objectPath = (objectId) => path.join(srv.dataDir, 'originals', objectId.slice(0, 2), `${objectId}.ttenc`);
  w.auditActions = () => readDb(srv).auditLog.map((e) => e.action);
  return w;
}

// ---------------------------------------------------------------------------
describe('storing originals', () => {
  let w;
  before(async () => (w = await setupWorld()));
  after(() => w?.srv.stop());

  test('the upload is kept unmodified, encrypted, outside the database, with full metadata', async () => {
    const { credential, bytes } = await w.addCertificate(w.alice, { fileName: '../../etc/passwd/My "Cert"<b>.png' });
    const stored = w.stored(credential.id);
    const o = stored.original;
    assert.match(o.objectId, /^[a-f0-9]{32}$/, 'a random 128-bit object id');
    assert.equal(o.ownerId, w.alice.user.id);
    assert.equal(o.fileName, 'My _Cert_b_.png', 'directory parts and unsafe characters removed');
    assert.equal(o.mimeType, 'image/png');
    assert.equal(o.size, bytes.length);
    assert.equal(o.sha256, crypto.createHash('sha256').update(bytes).digest('hex'));
    assert.equal(`0x${o.sha256}`, stored.fileHash, 'the same hash the scan analysed');
    assert.equal(o.storageRef, `local:${o.objectId}`);
    assert.ok(Date.parse(o.uploadedAt));
    assert.equal(o.sharedWithRecruiters, false, 'not shared by default');
    // The database holds no file contents.
    const dbText = fs.readFileSync(path.join(w.srv.dataDir, 'trusttrace_db.json'), 'utf8');
    assert.ok(!dbText.includes(bytes.toString('base64').slice(0, 200)));
    // The stored object is ciphertext in the private folder.
    const blob = fs.readFileSync(w.objectPath(o.objectId));
    assert.equal(blob.subarray(0, 4).toString(), 'TTOF');
    assert.ok(!blob.includes(bytes.subarray(0, 64)), 'no plaintext in storage');
    assert.equal(fs.statSync(w.objectPath(o.objectId)).mode & 0o777, 0o600);
  });

  test('the owner opens their original: identical bytes, private no-store headers', async () => {
    const { credential, bytes } = await w.addCertificate(w.alice);
    const r = await w.open(w.alice.token, credential.id);
    assert.equal(r.status, 200);
    assert.equal(r.meta.viewerRole, 'owner');
    assert.equal(r.meta.original.sharedWithRecruiters, false);
    assert.ok(r.body.equals(bytes), 'byte-for-byte the uploaded file');
    assert.equal(r.headers.get('content-type'), 'image/png');
    assert.match(r.headers.get('cache-control'), /no-store/);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.match(r.headers.get('content-security-policy'), /sandbox/);
    assert.match(r.headers.get('content-disposition'), /^inline; filename="certificate\.png"/);
    assert.equal(r.headers.get('etag'), null, 'not cacheable by validators either');
  });

  test('PDF originals are kept and served as PDF', async () => {
    const pdf = certificatePdf();
    const { credential } = await w.addCertificate(w.alice, { file: pdf, mimeType: 'application/pdf', fileName: 'award.pdf' });
    const r = await w.open(w.alice.token, credential.id);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'application/pdf');
    assert.ok(r.body.equals(pdf));
  });

  test('uploads are checked by magic bytes, type and size; refused files are not stored', async () => {
    const before = fs.existsSync(path.join(w.srv.dataDir, 'originals')) ? fs.readdirSync(path.join(w.srv.dataDir, 'originals'), { recursive: true }).length : 0;
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><rect width="100" height="100"/></svg>');
    const html = Buffer.from('<!doctype html><html><body><script>alert(1)</script>certificate</body></html>');
    const exe = Buffer.concat([Buffer.from('MZ'), crypto.randomBytes(200)]);
    for (const [file, mimeType, code] of [
      [svg, 'image/svg+xml', 'UNSUPPORTED_FILE_TYPE'],
      [html, 'image/png', 'UNSUPPORTED_FILE_TYPE'], // declared PNG, isn't one
      [exe, 'application/pdf', 'UNSUPPORTED_FILE_TYPE'],
      [await certificatePng(), 'application/pdf', 'FILE_TYPE_MISMATCH'], // a PNG called a PDF
      [certificatePdf(), 'image/png', 'FILE_TYPE_MISMATCH'], // a PDF called an image
      [await certificatePng(), 'text/html', 'UNSUPPORTED_FILE_TYPE']
    ]) {
      const r = await w.upload(w.alice.token, file, { mimeType });
      assert.equal(r.status, 415, `${mimeType}: ${JSON.stringify(r.data)}`);
      assert.equal(r.data.code, code);
    }
    const big = Buffer.concat([await certificatePng(), Buffer.alloc(ORIGINAL_MAX_BYTES)]);
    const tooBig = await w.upload(w.alice.token, big);
    assert.equal(tooBig.status, 413);
    const after = fs.existsSync(path.join(w.srv.dataDir, 'originals')) ? fs.readdirSync(path.join(w.srv.dataDir, 'originals'), { recursive: true }).length : 0;
    assert.equal(after, before, 'nothing refused was written to storage');
  });

  test('an image mislabelled as another image type is stored as what it really is', async () => {
    const png = await certificatePng();
    const { credential } = await w.addCertificate(w.alice, { file: png, mimeType: 'image/jpeg', fileName: 'photo.jpeg' });
    const o = w.stored(credential.id).original;
    assert.equal(o.mimeType, 'image/png');
    assert.equal(o.declaredMimeType, 'image/jpeg');
    assert.equal(o.fileName, 'photo.png');
  });

  test('the scan token carries the storage reference encrypted, and it cannot be used for another student', async () => {
    const png = await certificatePng();
    const up = await w.upload(w.alice.token, png);
    const payload = Buffer.from(up.data.scanToken.split('.')[0], 'base64url').toString('utf8');
    assert.ok(!/objectId|ownerId|[a-f0-9]{32}"/.test(payload.replace(/"fileHash":"0x[a-f0-9]{64}"/g, '')), 'no readable storage reference');
    const theft = await w.call('/credentials/issue', { method: 'POST', token: w.bob.token, body: { achievementTitle: 'Stolen', issuingOrganization: 'X', competencyDomain: 'Leadership', scanToken: up.data.scanToken } });
    assert.equal(theft.status, 403);
  });

  test('no API response reveals the storage reference', async () => {
    const { credential } = await w.addCertificate(w.alice);
    const o = w.stored(credential.id).original;
    const responses = [
      await w.call('/users', { token: w.alice.token }),
      await w.call('/users', { token: w.regUtm.token }),
      await w.meta(w.alice.token, credential.id),
      await w.share(w.alice.token, credential.id, true),
      await w.call('/recruiter/search?q=Alice', { token: w.rita.token }),
      await w.call('/verify', { method: 'POST', token: w.alice.token, body: { credentialId: credential.id } }),
      await w.call('/status')
    ];
    for (const r of responses) {
      const text = JSON.stringify(r.data);
      assert.ok(!text.includes(o.objectId), `objectId leaked: ${text.slice(0, 200)}`);
      assert.ok(!text.includes('storageRef') && !text.includes('"storage":'), 'storage internals leaked');
    }
    await w.share(w.alice.token, credential.id, false);
  });
});

// ---------------------------------------------------------------------------
describe('who may open an original', () => {
  let w;
  before(async () => (w = await setupWorld()));
  after(() => w?.srv.stop());

  test('sharing is off by default: an approved recruiter is refused, exactly like a missing id', async () => {
    const { credential } = await w.lockedCertificate(w.alice);
    const denied = await w.meta(w.rita.token, credential.id);
    const missing = await w.meta(w.rita.token, 'vc-00000000');
    assert.equal(denied.status, 404);
    assert.deepEqual(denied.data, missing.data, 'no difference between "not shared" and "does not exist"');
    // The content endpoint refuses too, even with a grant made for someone else.
    const ownerGrant = (await w.meta(w.alice.token, credential.id)).data.access.grant;
    assert.equal((await w.content(w.rita.token, credential.id, ownerGrant)).status, 404);
    // Recruiter views say nothing about an unshared original.
    const search = await w.call('/recruiter/search?q=Alice', { token: w.rita.token });
    const seen = search.data.credentials.find((c) => c.id === credential.id);
    assert.ok(seen);
    assert.equal(seen.original, undefined);
  });

  test('the student turns sharing on: the approved recruiter can view, and the view is audited', async () => {
    const { credential, bytes } = await w.lockedCertificate(w.alice);
    const on = await w.share(w.alice.token, credential.id, true);
    assert.equal(on.status, 200, JSON.stringify(on.data));
    assert.equal(on.data.credential.original.sharedWithRecruiters, true);
    const search = await w.call('/recruiter/search?q=Alice', { token: w.rita.token });
    const seen = search.data.credentials.find((c) => c.id === credential.id);
    assert.equal(seen.original.available, true);
    assert.equal(seen.original.sharedWithRecruiters, undefined, 'recruiters get name/type only');
    const r = await w.open(w.rita.token, credential.id);
    assert.equal(r.status, 200);
    assert.equal(r.meta.viewerRole, 'recruiter');
    assert.equal(r.meta.original.sha256, undefined);
    assert.ok(r.body.equals(bytes));
    const entries = readDb(w.srv).auditLog;
    assert.ok(entries.some((e) => e.action === 'original.sharing_enabled' && e.target?.id === credential.id));
    assert.ok(entries.some((e) => e.action === 'original.viewed' && e.target?.id === credential.id && e.details?.viewerRole === 'recruiter'));
    w.sharedCred = credential;
  });

  test('turning sharing off takes effect immediately, even for a grant already issued', async () => {
    const id = w.sharedCred.id;
    const grant = (await w.meta(w.rita.token, id)).data.access.grant;
    const off = await w.share(w.alice.token, id, false);
    assert.equal(off.status, 200);
    assert.equal(off.data.credential.original.sharedWithRecruiters, false);
    assert.equal((await w.content(w.rita.token, id, grant)).status, 404);
    assert.equal((await w.meta(w.rita.token, id)).status, 404);
    // QR/link verification is unaffected by the sharing setting.
    const link = await w.call('/share-links', { method: 'POST', token: w.alice.token, body: { kind: 'credential', credentialId: id } });
    assert.equal(link.status, 200, JSON.stringify(link.data));
    const verified = await w.call('/verify', { method: 'POST', body: { credentialId: link.data.path } });
    assert.equal(verified.status, 200, JSON.stringify(verified.data));
    assert.ok(verified.data.verification.overallValid);
    // The file itself is still there for the student.
    assert.equal((await w.open(w.alice.token, id)).status, 200);
  });

  test('recruiters are refused when the account is pending, signed out, or the certificate is not issued, private or revoked', async () => {
    // Pending recruiter, even with sharing on.
    const { credential: locked } = await w.lockedCertificate(w.alice);
    await w.share(w.alice.token, locked.id, true);
    assert.equal((await w.meta(w.pendingRec.token, locked.id)).status, 404);
    // Signed out.
    assert.equal((await w.call(`/credentials/${locked.id}/original`)).status, 401);
    assert.equal((await w.content(null, locked.id, null)).status, 401);
    // A draft (not yet issued), shared by the student.
    const { credential: draft } = await w.addCertificate(w.alice);
    assert.equal((await w.share(w.alice.token, draft.id, true)).status, 200);
    assert.equal((await w.meta(w.rita.token, draft.id)).status, 404);
    // Made private by the student.
    assert.equal((await w.call(`/credentials/${locked.id}/privacy`, { method: 'PATCH', token: w.alice.token, body: { isPublic: false } })).status, 200);
    assert.equal((await w.meta(w.rita.token, locked.id)).status, 404);
    await w.call(`/credentials/${locked.id}/privacy`, { method: 'PATCH', token: w.alice.token, body: { isPublic: true } });
    assert.equal((await w.meta(w.rita.token, locked.id)).status, 200);
    // Revoked by the registrar.
    assert.equal((await w.call(`/credentials/${locked.id}/revoke`, { method: 'POST', token: w.regUtm.token, body: { reason: 'Issued in error' } })).status, 200);
    assert.equal((await w.meta(w.rita.token, locked.id)).status, 404);
    // …but the original is preserved: the student and the registrar can still open it.
    assert.equal((await w.open(w.alice.token, locked.id)).status, 200);
    assert.equal((await w.open(w.regUtm.token, locked.id)).status, 200);
  });

  test('another student cannot open, share or probe someone else’s original (IDOR)', async () => {
    const { credential } = await w.lockedCertificate(w.alice);
    await w.share(w.alice.token, credential.id, true);
    const probe = await w.meta(w.bob.token, credential.id);
    assert.equal(probe.status, 404);
    assert.deepEqual(probe.data, (await w.meta(w.bob.token, 'vc-ffffffff')).data);
    const aliceGrant = (await w.meta(w.alice.token, credential.id)).data.access.grant;
    assert.equal((await w.content(w.bob.token, credential.id, aliceGrant)).status, 404);
    assert.equal((await w.share(w.bob.token, credential.id, false)).status, 404);
    assert.equal(w.stored(credential.id).original.sharedWithRecruiters, true, 'unchanged');
  });

  test('only the student controls sharing — not registrars, recruiters or the operator', async () => {
    const { credential } = await w.addCertificate(w.alice);
    for (const who of [w.regUtm, w.rita, w.op]) assert.equal((await w.share(who.token, credential.id, true)).status, 404);
    assert.equal(w.stored(credential.id).original.sharedWithRecruiters, false);
    assert.equal((await w.share(w.alice.token, credential.id, 'yes')).status, 400, 'a boolean is required');
  });

  test('registrars: the student’s institution can view whatever the sharing setting; other institutions cannot', async () => {
    const { credential, bytes } = await w.addCertificate(w.alice);
    const own = await w.open(w.regUtm.token, credential.id);
    assert.equal(own.status, 200);
    assert.equal(own.meta.viewerRole, 'registrar');
    assert.ok(own.body.equals(bytes));
    assert.equal((await w.meta(w.regUitm.token, credential.id)).status, 404);
    assert.equal((await w.meta(w.regUm.token, credential.id)).status, 404, 'UM is not involved in this certificate');
    const dash = await w.call('/users', { token: w.regUtm.token });
    assert.equal(dash.data.credentials.find((c) => c.id === credential.id).original.available, true);
  });

  test('cross-institution review: the organiser institution and, after a conflict, the operator can view; the decision does not delete the original', async () => {
    const { credential, bytes } = await w.addCertificate(w.alice, { issuer: 'Universiti Malaya', title: 'Hackathon Finalist' });
    assert.equal(w.stored(credential.id).review.organiserInstitutionId, w.inst.um.id);
    const organiser = await w.open(w.regUm.token, credential.id);
    assert.equal(organiser.status, 200);
    assert.equal(organiser.meta.viewerRole, 'organiser');
    assert.equal(organiser.meta.original.sha256, undefined, 'the organiser does not get the file hash');
    assert.ok(organiser.body.equals(bytes));
    const umDash = await w.call('/users', { token: w.regUm.token });
    assert.equal(umDash.data.credentials.find((c) => c.id === credential.id).original.available, true);
    // Before escalation the operator has no access.
    assert.equal((await w.meta(w.op.token, credential.id)).status, 404);
    // UTM approves, UM rejects → conflict → Platform Operator.
    assert.equal((await w.review(w.regUtm.token, credential.id, 'approve')).status, 200);
    assert.equal((await w.review(w.regUm.token, credential.id, 'reject', 'Not on our participant list')).status, 200);
    assert.equal(w.stored(credential.id).review.status, 'conflict');
    const reviews = await w.call('/operator/reviews', { token: w.op.token });
    assert.equal(reviews.data.escalated.find((c) => c.id === credential.id).original.available, true);
    const opView = await w.open(w.op.token, credential.id);
    assert.equal(opView.status, 200);
    assert.equal(opView.meta.viewerRole, 'operator');
    // Disputed: no recruiter access, even if shared.
    await w.share(w.alice.token, credential.id, true);
    assert.equal((await w.meta(w.rita.token, credential.id)).status, 404);
    // Final rejection: the original is kept for everyone entitled to it.
    assert.equal((await w.call(`/operator/reviews/${credential.id}/decision`, { method: 'POST', token: w.op.token, body: { decision: 'reject', reason: 'Organiser has no record' } })).status, 200);
    assert.equal(w.stored(credential.id).state, 'Revoked');
    for (const who of [w.alice, w.regUtm, w.regUm, w.op]) assert.equal((await w.open(who.token, credential.id)).status, 200);
    assert.ok(fs.existsSync(w.objectPath(w.stored(credential.id).original.objectId)));
  });

  test('a registrar-rejected draft keeps its original', async () => {
    const { credential } = await w.addCertificate(w.alice);
    assert.equal((await w.review(w.regUtm.token, credential.id, 'reject', 'Could not confirm')).status, 200);
    assert.equal((await w.open(w.alice.token, credential.id)).status, 200);
    assert.equal((await w.open(w.regUtm.token, credential.id)).status, 200);
  });

  test('deleting the credential record keeps the encrypted file and records where it is', async () => {
    const { credential } = await w.addCertificate(w.alice);
    const o = w.stored(credential.id).original;
    assert.equal((await w.call(`/credentials/${credential.id}`, { method: 'DELETE', token: w.alice.token })).status, 200);
    assert.ok(fs.existsSync(w.objectPath(o.objectId)), 'the file is not deleted');
    const entry = readDb(w.srv).auditLog.find((e) => e.action === 'credential.erased_by_owner' && e.target?.id === credential.id);
    assert.equal(entry.details.originalRetained, o.storageRef);
  });
});

// ---------------------------------------------------------------------------
describe('viewing grants, tampering and leaks', () => {
  let w;
  before(async () => (w = await setupWorld()));
  after(() => w?.srv.stop());

  test('the file needs a valid grant for this user, session, credential and file', async () => {
    const { credential } = await w.addCertificate(w.alice);
    const { credential: other } = await w.addCertificate(w.alice);
    const grant = (await w.meta(w.alice.token, credential.id)).data.access.grant;
    assert.equal((await w.content(w.alice.token, credential.id, null)).status, 403, 'no grant');
    assert.equal((await w.content(w.alice.token, credential.id, 'p1.x.y.z')).status, 403, 'garbage');
    assert.equal((await w.content(w.alice.token, other.id, grant)).status, 403, 'grant for another credential');
    // Grants are encrypted: a tampered one is refused.
    const parts = grant.split('.');
    parts[2] = parts[2].slice(0, -2) + (parts[2].endsWith('A') ? 'B' : 'A') + parts[2].slice(-1);
    assert.equal((await w.content(w.alice.token, credential.id, parts.join('.'))).status, 403);
    // Another session of the same account cannot reuse it.
    const second = await w.login('alice@student.utm.my');
    assert.equal((await w.content(second.token, credential.id, grant)).status, 403);
    // A grant in the URL is ignored; access tokens in the URL are not accepted.
    assert.equal((await w.content(w.alice.token, credential.id, null, {}, `?grant=${encodeURIComponent(grant)}`)).status, 403);
    assert.equal((await w.content(null, credential.id, grant, {}, `?token=${w.alice.token}`)).status, 401);
    // Expired.
    const expired = privatePayload({ kind: 'original-view', userId: w.alice.user.id, sessionId: JSON.parse(Buffer.from(w.alice.token.split('.')[1], 'base64url')).sid, credentialId: credential.id, objectId: w.stored(credential.id).original.objectId }, -5);
    const late = await w.content(w.alice.token, credential.id, expired);
    assert.equal(late.status, 410);
    assert.equal(late.json.code, 'ORIGINAL_GRANT_EXPIRED');
    // And the valid one works.
    assert.equal((await w.content(w.alice.token, credential.id, grant)).status, 200);
  });

  test('a changed stored file is detected and never shown', async () => {
    const { credential } = await w.addCertificate(w.alice);
    const file = w.objectPath(w.stored(credential.id).original.objectId);
    const blob = fs.readFileSync(file);
    blob[blob.length - 10] ^= 0xff;
    fs.chmodSync(file, 0o600);
    fs.writeFileSync(file, blob);
    const r = await w.open(w.alice.token, credential.id);
    assert.equal(r.status, 500);
    assert.equal(r.json.code, 'ORIGINAL_INTEGRITY_FAILED');
    assert.ok(w.auditActions().includes('original.integrity_failed'));
  });

  test('a stored file swapped for another credential’s file is detected', async () => {
    const { credential: a } = await w.addCertificate(w.alice);
    const { credential: b } = await w.addCertificate(w.bob);
    const fa = w.objectPath(w.stored(a.id).original.objectId);
    const fb = w.objectPath(w.stored(b.id).original.objectId);
    fs.copyFileSync(fb, fa);
    const r = await w.open(w.alice.token, a.id);
    assert.equal(r.status, 500);
    assert.equal(r.json.code, 'ORIGINAL_INTEGRITY_FAILED');
  });

  test('public verification never exposes an original or its metadata', async () => {
    const { credential } = await w.lockedCertificate(w.alice);
    await w.share(w.alice.token, credential.id, true);
    const link = await w.call('/share-links', { method: 'POST', token: w.alice.token, body: { kind: 'credential', credentialId: credential.id } });
    const portfolio = await w.call('/share-links', { method: 'POST', token: w.alice.token, body: { kind: 'portfolio' } });
    const code = link.data.path;
    for (const [token, body] of [
      [null, { credentialId: code }],
      [w.rita.token, { credentialId: code }],
      [w.rita.token, { credentialId: credential.id }],
      [null, { credentialId: portfolio.data.path }],
      [w.alice.token, { credentialId: credential.id }],
      [w.regUtm.token, { credentialId: credential.id }]
    ]) {
      const r = await w.call('/verify', { method: 'POST', token, body });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      const text = JSON.stringify(r.data);
      assert.ok(!text.includes('"original"'), `verification mentions the original: ${JSON.stringify(body)}`);
      // (The owner and their registrar already see the certificate's file hash.)
      if (token !== w.alice.token && token !== w.regUtm.token) assert.ok(!text.includes(w.stored(credential.id).original.sha256));
    }
  });

  test('originals are not reachable as static files', async () => {
    const { credential } = await w.addCertificate(w.alice);
    const { objectId } = w.stored(credential.id).original;
    const origin = w.srv.base.replace(/\/api$/, '');
    for (const p of [`/originals/${objectId.slice(0, 2)}/${objectId}.ttenc`, `/server/data/originals/${objectId.slice(0, 2)}/${objectId}.ttenc`, `/data/originals/${objectId}.ttenc`, `/api/originals/${objectId}`, `/api/credentials/${credential.id}/original/../../../originals/${objectId}`]) {
      const res = await fetch(origin + p);
      const body = Buffer.from(await res.arrayBuffer());
      assert.ok(!body.subarray(0, 4).equals(Buffer.from('TTOF')), p);
      assert.notEqual(res.headers.get('content-type'), 'image/png', p);
    }
  });

  test('server logs contain no file contents, grants or tokens', async () => {
    const { credential, bytes } = await w.addCertificate(w.alice);
    const grant = (await w.meta(w.alice.token, credential.id)).data.access.grant;
    await w.content(w.alice.token, credential.id, grant);
    const log = w.srv.log();
    assert.ok(!log.includes(bytes.toString('base64').slice(0, 64)));
    assert.ok(!log.includes(grant.slice(0, 40)));
    assert.ok(!log.includes(w.alice.token.slice(-30)));
  });
});

// ---------------------------------------------------------------------------
describe('storage drivers and configuration', () => {
  test('with storage off, uploads still work but nothing is kept', async () => {
    const srv = await startServer({ OCR_PROVIDER: 'none', ORIGINALS_STORAGE: 'off' });
    try {
      const inst = (await srv.call('/institutions?category=IPTA')).data.institutions.find((i) => i.acronym === 'UTM');
      const st = (await srv.call('/auth/register', { method: 'POST', body: { role: 'student', name: 'Alice Tan', email: 'alice@student.utm.my', password: PASSWORD, institutionId: inst.id } })).data;
      const png = await certificatePng();
      const up = await srv.call('/certificates/verify-upload', { method: 'POST', token: st.token, body: { fileBase64: png.toString('base64'), fileName: 'c.png', mimeType: 'image/png' } });
      assert.equal(up.status, 200);
      assert.equal(up.data.originalStored, false);
      const issued = await srv.call('/credentials/issue', { method: 'POST', token: st.token, body: { achievementTitle: 'T', issuingOrganization: 'X', competencyDomain: 'Leadership', scanToken: up.data.scanToken } });
      assert.equal(issued.status, 200);
      assert.deepEqual(issued.data.credential.original, { available: false });
      assert.equal((await srv.call(`/credentials/${issued.data.credential.id}/original/sharing`, { method: 'PATCH', token: st.token, body: { shared: true } })).data.code, 'ORIGINAL_NOT_STORED');
      assert.equal((await srv.call(`/credentials/${issued.data.credential.id}/original`, { token: st.token })).status, 404);
      assert.ok(!fs.existsSync(path.join(srv.dataDir, 'originals')));
    } finally {
      srv.stop();
    }
  });

  test('the in-memory (mock) driver works through the same API', async () => {
    const w = await setupWorld({ ORIGINALS_STORAGE: 'memory' });
    try {
      const { credential, bytes } = await w.addCertificate(w.alice);
      const r = await w.open(w.alice.token, credential.id);
      assert.equal(r.status, 200);
      assert.ok(r.body.equals(bytes));
      assert.equal(w.stored(credential.id).original.storage, 'memory');
      assert.ok(!fs.existsSync(path.join(w.srv.dataDir, 'originals')), 'nothing on disk');
    } finally {
      w.srv.stop();
    }
  });

  test('S3-compatible storage (mock server): signed requests, private keys, only ciphertext uploaded', async () => {
    const objects = new Map();
    const seen = [];
    const S3 = { ORIGINALS_S3_ACCESS_KEY_ID: 'TESTACCESSKEY', ORIGINALS_S3_SECRET_ACCESS_KEY: 'test-secret-key-not-real', ORIGINALS_S3_REGION: 'ap-southeast-1', ORIGINALS_S3_BUCKET: 'tt-originals' };
    const mock = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const host = req.headers.host;
        // Re-sign the request as S3 would and compare.
        const signedNames = /SignedHeaders=([^,]+)/.exec(req.headers.authorization || '')?.[1]?.split(';') || [];
        const extra = Object.fromEntries(signedNames.filter((n) => !['host', 'x-amz-content-sha256', 'x-amz-date'].includes(n)).map((n) => [n, req.headers[n]]));
        const d = req.headers['x-amz-date'] || '';
        const date = new Date(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T${d.slice(9, 11)}:${d.slice(11, 13)}:${d.slice(13, 15)}Z`);
        const expected = signS3Request({ method: req.method, url: `http://${host}${req.url}`, headers: extra, payloadHash: req.headers['x-amz-content-sha256'], accessKeyId: S3.ORIGINALS_S3_ACCESS_KEY_ID, secretAccessKey: S3.ORIGINALS_S3_SECRET_ACCESS_KEY, region: S3.ORIGINALS_S3_REGION, date });
        const bodyHash = crypto.createHash('sha256').update(body).digest('hex');
        const valid = expected.authorization === req.headers.authorization && bodyHash === req.headers['x-amz-content-sha256'];
        seen.push({ method: req.method, url: req.url, valid });
        if (!valid) return res.writeHead(403).end('SignatureDoesNotMatch');
        if (req.method === 'PUT') {
          objects.set(req.url, body);
          return res.writeHead(200).end();
        }
        if (req.method === 'GET' && objects.has(req.url)) return res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(objects.get(req.url));
        res.writeHead(404).end('NoSuchKey');
      });
    });
    await new Promise((r) => mock.listen(0, '127.0.0.1', r));
    const endpoint = `http://127.0.0.1:${mock.address().port}`;
    const w = await setupWorld({ ORIGINALS_STORAGE: 's3', ORIGINALS_S3_ENDPOINT: endpoint, ORIGINALS_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'), ...S3 });
    try {
      const { credential, bytes } = await w.addCertificate(w.alice);
      const o = w.stored(credential.id).original;
      assert.equal(o.storage, 's3');
      assert.ok(objects.has(`/tt-originals/originals/${o.objectId}.ttenc`), [...objects.keys()].join(','));
      const stored = objects.get(`/tt-originals/originals/${o.objectId}.ttenc`);
      assert.ok(!stored.includes(bytes.subarray(0, 64)), 'the provider only receives ciphertext');
      const r = await w.open(w.alice.token, credential.id);
      assert.equal(r.status, 200);
      assert.ok(r.body.equals(bytes));
      assert.ok(seen.length >= 3 && seen.every((s) => s.valid), 'every request correctly signed (SigV4)');
      // The provider being down is reported safely.
      mock.close();
      mock.closeAllConnections?.();
      const down = await w.open(w.alice.token, credential.id);
      assert.equal(down.status, 503);
      assert.equal(down.json.code, 'ORIGINAL_STORAGE_UNAVAILABLE');
      assert.ok(!JSON.stringify(down.json).includes(endpoint) && !w.srv.log().includes(S3.ORIGINALS_S3_SECRET_ACCESS_KEY));
    } finally {
      w.srv.stop();
      mock.close();
    }
  });

  test('S3 signing matches the AWS Signature V4 reference example', () => {
    const h = signS3Request({
      method: 'GET',
      url: 'https://examplebucket.s3.amazonaws.com/test.txt',
      headers: { range: 'bytes=0-9' },
      payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      region: 'us-east-1',
      date: new Date('2013-05-24T00:00:00Z')
    });
    assert.match(h.authorization, /Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/);
  });

  test('production refuses incomplete or unencrypted original storage, and allows it off', () => {
    const base = { NODE_ENV: 'production' };
    assert.deepEqual(originalStorageConfigProblems(base), [], 'off when not configured');
    assert.ok(originalStorageConfigProblems({ ...base, ORIGINALS_STORAGE: 'local' }).some((p) => /ORIGINALS_ENCRYPTION_KEY/.test(p)));
    assert.ok(originalStorageConfigProblems({ ...base, ORIGINALS_STORAGE: 'memory', ORIGINALS_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex') }).some((p) => /tests only/.test(p)));
    const s3 = originalStorageConfigProblems({ ...base, ORIGINALS_STORAGE: 's3', ORIGINALS_ENCRYPTION_KEY: 'short' });
    for (const re of [/32 random bytes/, /ORIGINALS_S3_ENDPOINT/, /ORIGINALS_S3_BUCKET/, /ACCESS_KEY_ID/, /SECRET_ACCESS_KEY/]) assert.ok(s3.some((p) => re.test(p)), String(re));
    assert.ok(originalStorageConfigProblems({ ...base, ORIGINALS_STORAGE: 's3', ORIGINALS_S3_ENDPOINT: 'http://minio.local:9000', ORIGINALS_S3_BUCKET: 'b-1', ORIGINALS_S3_ACCESS_KEY_ID: 'a', ORIGINALS_S3_SECRET_ACCESS_KEY: 'b', ORIGINALS_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64') }).some((p) => /https/.test(p)));
    assert.ok(originalStorageConfigProblems({ ORIGINALS_STORAGE: 'dropbox' }).length === 1);
    // Wired into the production start-up check.
    assert.ok(productionConfigProblems({ JWT_SECRET: 'x'.repeat(40), REGISTRAR_PRIVATE_SEED: 'secret-seed-value-for-test', MONGODB_URI: 'mongodb://x', ORIGINALS_STORAGE: 'local' }).some((p) => /ORIGINALS_ENCRYPTION_KEY/.test(p)));
  });
});

// ---------------------------------------------------------------------------
describe('file checks and encryption (units)', () => {
  test('types come from magic bytes', async () => {
    assert.equal(detectFileType(await certificatePng()).mime, 'image/png');
    assert.equal(detectFileType(certificatePdf()).mime, 'application/pdf');
    assert.equal(detectFileType(await sharp({ create: { width: 20, height: 20, channels: 3, background: '#fff' } }).jpeg().toBuffer()).mime, 'image/jpeg');
    assert.equal(detectFileType(await sharp({ create: { width: 20, height: 20, channels: 3, background: '#fff' } }).webp().toBuffer()).mime, 'image/webp');
    assert.equal(detectFileType(await sharp({ create: { width: 20, height: 20, channels: 3, background: '#fff' } }).gif().toBuffer()), null, 'GIF is not accepted');
    assert.equal(detectFileType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
    assert.equal(detectFileType(Buffer.from('%PDF')), null, 'too short');
  });

  test('file names are made safe', () => {
    assert.equal(safeFileName('../../../etc/passwd', 'pdf'), 'passwd.pdf');
    assert.equal(safeFileName('..\\..\\windows\\system32\\evil.exe', 'png'), 'evil.png');
    assert.equal(safeFileName('cert\u0000ificate\r\n.png', 'png'), 'certificate.png');
    assert.equal(safeFileName('.hidden', 'png'), 'hidden.png');
    assert.equal(safeFileName('', 'pdf'), 'certificate.pdf');
    assert.equal(safeFileName('Sijil Penghargaan — Ahmad.pdf', 'pdf'), 'Sijil Penghargaan _ Ahmad.pdf');
    assert.equal(safeFileName('a'.repeat(300) + '.png', 'png').length, 104);
    assert.equal(contentDisposition('Sijil “é”.pdf'), `inline; filename="Sijil ___.pdf"; filename*=UTF-8''${encodeURIComponent('Sijil “é”.pdf')}`);
  });

  test('validation result', async () => {
    const ok = validateOriginalUpload({ buffer: await certificatePng(), declaredMime: 'image/png; charset=binary', fileName: 'x.png' });
    assert.equal(ok.ok, true);
    assert.equal(validateOriginalUpload({ buffer: Buffer.alloc(10), declaredMime: 'image/png' }).code, 'EMPTY_FILE');
    assert.equal(validateOriginalUpload({ buffer: certificatePdf(), declaredMime: 'application/octet-stream', fileName: 'a' }).type.mime, 'application/pdf');
  });

  test('envelope encryption: round trip, bound to object and owner, key rotation', () => {
    const key = crypto.randomBytes(32);
    const keys = new Map([['k-test', key]]);
    const plain = crypto.randomBytes(5000);
    const blob = encryptObject({ keyId: 'k-test', key }, 'a'.repeat(32), 'user-1', plain);
    assert.ok(decryptObject(keys, 'a'.repeat(32), 'user-1', blob).equals(plain));
    assert.throws(() => decryptObject(keys, 'b'.repeat(32), 'user-1', blob), (e) => e instanceof OriginalStorageError && e.code === 'INTEGRITY', 'another object id');
    assert.throws(() => decryptObject(keys, 'a'.repeat(32), 'user-2', blob), (e) => e.code === 'INTEGRITY', 'another owner');
    assert.throws(() => decryptObject(new Map([['k-test', crypto.randomBytes(32)]]), 'a'.repeat(32), 'user-1', blob), (e) => e.code === 'INTEGRITY', 'wrong key');
    assert.throws(() => decryptObject(keys, 'a'.repeat(32), 'user-1', blob.subarray(0, 40)), (e) => e.code === 'INTEGRITY', 'truncated');
    assert.equal(parseKey('zz'), null);
    assert.equal(parseKey(key.toString('hex')).length, 32);
  });

  test('a rotated key still opens older files', async () => {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'tt-orig-'));
    try {
      const oldKey = crypto.randomBytes(32).toString('base64');
      const newKey = crypto.randomBytes(32).toString('base64');
      const before = createOriginalStore({ ORIGINALS_STORAGE: 'local', ORIGINALS_DIR: dir, ORIGINALS_ENCRYPTION_KEY: oldKey });
      const saved = await before.save(Buffer.from('%PDF-1.4 hello world, an original certificate'), { ownerId: 'u1' });
      const rotated = createOriginalStore({ ORIGINALS_STORAGE: 'local', ORIGINALS_DIR: dir, ORIGINALS_ENCRYPTION_KEY: newKey, ORIGINALS_PREVIOUS_KEYS: oldKey });
      assert.equal((await rotated.load(saved.objectId, { ownerId: 'u1' })).toString(), '%PDF-1.4 hello world, an original certificate');
      const withoutOld = createOriginalStore({ ORIGINALS_STORAGE: 'local', ORIGINALS_DIR: dir, ORIGINALS_ENCRYPTION_KEY: newKey });
      await assert.rejects(withoutOld.load(saved.objectId, { ownerId: 'u1' }), (e) => e.code === 'INTEGRITY');
      // Path traversal through the object id is impossible.
      await assert.rejects(rotated.load('../../etc/passwd', { ownerId: 'u1' }), (e) => e.code === 'NOT_FOUND');
      await assert.rejects(rotated.load('0'.repeat(32), { ownerId: 'u1' }), (e) => e.code === 'NOT_FOUND');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
