// Stage 6: IPFS publishing of approved public assets (provider adapter,
// Pinata). Only the mock provider and a LOCAL mock of Pinata's API are used —
// nothing is ever sent to the real Pinata or any public IPFS service.
// Run: npm test
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import sharp from 'sharp';
import { startServer, OPERATOR, JWT_SECRET } from './helpers.mjs';
import { parseCid, isValidCid, rawCidFor } from '../server/services/cid.js';
import { classifyForIpfs, IPFS_CATEGORIES } from '../server/services/ipfsClassification.js';
import { createIpfsService, ipfsConfigProblems, verifyContent, IpfsError } from '../server/services/ipfs.js';
import { productionConfigProblems } from '../server/services/config.js';

const PASSWORD = 'password123';
const FAKE_JWT = 'eyJhbGciOiJIUzI1NiJ9.TEST-ONLY-NOT-A-REAL-PINATA-JWT.c2lnbmF0dXJlLXRlc3Q';
const FAKE_GATEWAY_TOKEN = 'test-only-gateway-token-0123456789';
const attest = { dataClassification: 'public', containsPersonalData: false, notAnOriginalCertificate: true };
const readDb = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'trusttrace_db.json'), 'utf8'));
let shade = 0;
const template = async (w = 600, h = 420) => {
  shade += 1;
  return sharp({ create: { width: w, height: h, channels: 3, background: { r: 250, g: 245 - (shade % 30), b: 230 } } })
    .composite([{ input: Buffer.from(`<svg width="${w}" height="${h}"><rect x="20" y="20" width="${w - 40}" height="${h - 40}" fill="none" stroke="#0A66C2" stroke-width="8"/><text x="60" y="200" font-size="36">Certificate of Achievement ${shade}</text></svg>`), top: 0, left: 0 }])
    .png()
    .toBuffer();
};
// A PNG with a text chunk (metadata), like an image whose metadata names a person.
function pngWithText(png, keyword, text) {
  const data = Buffer.concat([Buffer.from(keyword, 'latin1'), Buffer.from([0]), Buffer.from(text, 'latin1')]);
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const type = Buffer.from('tEXt');
  const crc = Buffer.alloc(4); // CRC isn't checked by the classifier
  return Buffer.concat([png.subarray(0, 33), len, type, data, crc, png.subarray(33)]);
}
const json = (v) => Buffer.from(JSON.stringify(v));

// ---------------------------------------------------------------------------
describe('CIDs', () => {
  test('valid CIDv0 and CIDv1 (sha2-256) are accepted, with their digest', () => {
    const v0 = parseCid('QmVLwvmGehsrNEvhcCnnsw5RQNseohgEkFNN1848zNzdng');
    assert.equal(v0.version, 0);
    assert.equal(v0.digestHex.length, 64);
    assert.equal(parseCid('bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi').version, 1);
    assert.equal(rawCidFor(Buffer.from('hello world')), 'bafkreifzjut3te2nhyekklss27nh3k72ysco7y32koao5eei66wof36n5e', 'matches the reference CID');
    assert.equal(parseCid(rawCidFor(Buffer.from('x'))).digestHex, crypto.createHash('sha256').update('x').digest('hex'));
  });

  test('anything else is rejected', () => {
    for (const bad of [
      '', 'Qm', 'QmVLwvmGehsrNEvhcCnnsw5RQNseohgEkFNN1848zNzdn0', // 0 is not base58
      'QmVLwvmGehsrNEvhcCnnsw5RQNseohgEkFNN1848zNzdngX',
      'bafkreifzjut3te2nhyekklss27nh3k72ysco7y32koao5eei66wof36n5', // truncated
      'BAFKREIFZJUT3TE2NHYEKKLSS27NH3K72YSCO7Y32KOAO5EEI66WOF36N5E', // wrong multibase case
      'zb2rhe5P4gXftAwvA4eXQ5HJwsER2owDyS9sKaQRRVQPn93bA', // base58 CIDv1
      `b${'a'.repeat(58)}`, '../../etc/passwd', 'bafkrei/../../x', 'ipfs://bafkreifzjut3te2nhyekklss27nh3k72ysco7y32koao5eei66wof36n5e'
    ]) {
      assert.equal(isValidCid(bad), false, bad);
    }
  });
});

// ---------------------------------------------------------------------------
describe('content classification (before every upload)', () => {
  const state = {
    users: [
      { id: 'u1', role: 'student', name: 'Alice Tan', email: 'alice@student.utm.my', studentId: 'A21EC0001', did: 'did:trusttrace:subject:' + 'a'.repeat(32), walletAddress: '0x' + '1'.repeat(40) },
      { id: 'u2', role: 'student', name: 'Chen Wei', email: 'chen@siswa.um.edu.my', studentId: 'U2100123' }
    ],
    credentials: []
  };
  const classify = (bytes, extra = {}, ctx = {}) => classifyForIpfs({ bytes, fileName: 'template.png', category: 'certificate-template', attestation: attest, ...extra }, { state, env: {}, ...ctx });

  test('an approved public template passes, with its real type and hash', async () => {
    const png = await template();
    const r = classify(png);
    assert.equal(r.ok, true, r.error);
    assert.equal(r.mimeType, 'image/png');
    assert.equal(r.sha256, crypto.createHash('sha256').update(png).digest('hex'));
    assert.equal(classify(json({ schema: 'trusttrace-template/v1', layout: 'landscape', fields: ['title', 'date'] }), { category: 'public-metadata', fileName: 'layout.json' }).ok, true);
  });

  test('unclassified content is refused by default', async () => {
    const png = await template();
    for (const extra of [{ category: undefined }, { category: 'student-certificate' }, { category: '' }, { attestation: undefined }, { attestation: {} }, { attestation: { ...attest, containsPersonalData: true } }, { attestation: { ...attest, containsPersonalData: 'no' } }, { attestation: { ...attest, dataClassification: 'internal' } }, { attestation: { ...attest, notAnOriginalCertificate: false } }]) {
      const r = classify(png, extra);
      assert.equal(r.ok, false);
      assert.equal(r.code, 'UNCLASSIFIED', JSON.stringify(extra));
    }
  });

  test('unsupported types and oversized files are refused', async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const html = Buffer.from('<!doctype html><title>x</title><script>alert(1)</script>');
    const gif = await sharp({ create: { width: 10, height: 10, channels: 3, background: '#fff' } }).gif().toBuffer();
    for (const bytes of [svg, html, gif, Buffer.from('MZ' + 'x'.repeat(100)), Buffer.from('plain text notes')]) {
      assert.equal(classify(bytes).code, 'UNSUPPORTED_FILE_TYPE');
    }
    const pdf = Buffer.from('%PDF-1.4\n1 0 obj << >> endobj\n%%EOF\n');
    assert.equal(classify(pdf, { category: 'institution-logo' }).code, 'UNSUPPORTED_FILE_TYPE', 'logos are images only');
    assert.equal(classify(await template(), { declaredMime: 'application/pdf' }).code, 'FILE_TYPE_MISMATCH');
    const big = await sharp({ create: { width: 2400, height: 2400, channels: 3, background: '#fff' } }).png({ compressionLevel: 0 }).toBuffer();
    assert.ok(big.length > IPFS_CATEGORIES['institution-logo'].maxBytes);
    assert.equal(classify(big, { category: 'institution-logo' }).code, 'FILE_TOO_LARGE');
    assert.equal(classify(Buffer.alloc(0)).code, 'EMPTY_FILE');
  });

  test('an original certificate (any stored certificate hash) is never published', async () => {
    const cert = await template();
    const hash = crypto.createHash('sha256').update(cert).digest('hex');
    for (const cred of [{ fileHash: `0x${hash}` }, { original: { sha256: hash } }, { aiForensics: { fileHash: hash } }]) {
      const r = classify(cert, {}, { state: { ...state, credentials: [cred] } });
      assert.equal(r.code, 'ORIGINAL_CERTIFICATE');
    }
  });

  test('personal data is refused — known users, emails, IC and phone numbers, student identifiers — without echoing it', async () => {
    const cases = [
      [json({ title: 'Award for Alice Tan' }), 'PERSONAL_DATA'],
      [json({ note: 'contact chen@siswa.um.edu.my' }), 'PERSONAL_DATA'],
      [json({ note: 'contact someone@example.org' }), 'PERSONAL_DATA'],
      [json({ ref: 'A21EC0001' }), 'PERSONAL_DATA'],
      [json({ ic: 'x', v: '010203-14-5678' }), 'PERSONAL_DATA'],
      [json({ v: 'IC 010203-14-5678' }), 'PERSONAL_DATA'],
      [json({ v: 'call 012-345 6789' }), 'PERSONAL_DATA'],
      [json({ subject: 'did:trusttrace:subject:' + 'b'.repeat(32) }), 'PERSONAL_DATA'],
      [json({ studentId: 'redacted' }), 'NOT_PUBLIC'],
      [json({ items: [{ studentName: 'x' }] }), 'NOT_PUBLIC'],
      [json({ credentialSubject: { achievement: {} } }), 'NOT_PUBLIC'],
      [json({ review: { decisions: [] } }), 'NOT_PUBLIC'],
      [json({ auditLog: [] }), 'NOT_PUBLIC']
    ];
    for (const [bytes, code] of cases) {
      const r = classify(bytes, { category: 'public-metadata', fileName: 'meta.json' });
      assert.equal(r.code, code, bytes.toString());
      assert.ok(!r.error.includes('Alice') && !r.error.includes('@') && !r.error.includes('A21EC0001'), 'the matched value is not echoed');
    }
    // Inside an image's metadata too.
    const tagged = pngWithText(await template(), 'Author', 'alice@student.utm.my');
    assert.equal(classify(tagged).code, 'PERSONAL_DATA');
    assert.equal(classify(pngWithText(await template(), 'Comment', 'Issued to Chen Wei')).code, 'PERSONAL_DATA');
  });

  test('secrets are refused: keys, tokens, environment files, configured secret values, secret-looking names', async () => {
    const pem = '-----BEGIN PRIVATE KEY-----\nMIGH\n-----END PRIVATE KEY-----';
    for (const bytes of [json({ k: pem }), json({ t: FAKE_JWT }), json({ w: 'privateKeyHex' }), json({ m: 'mongodb+srv://u:p@cluster0.example/db' })]) {
      assert.equal(classify(bytes, { category: 'public-metadata', fileName: 'm.json' }).code, 'SECRET_DETECTED');
    }
    assert.equal(classify(json({ v: 'abcdef0123456789-secret-value' }), { category: 'public-metadata', fileName: 'm.json' }, { env: { PINATA_GATEWAY_TOKEN: 'abcdef0123456789-secret-value' } }).code, 'SECRET_DETECTED');
    assert.equal(classify(pngWithText(await template(), 'Comment', 'JWT_SECRET=0123456789abcdef\nPORT=3001')).code, 'SECRET_DETECTED');
    for (const name of ['.env', 'prod.env', 'server.pem', 'private.key', 'keyring.json', 'wallet-backup.png', 'id_rsa']) {
      assert.equal(classify(await template(), { fileName: name }).code, 'NOT_PUBLIC', name);
    }
  });
});

// ---------------------------------------------------------------------------
// A local stand-in for Pinata's API and dedicated gateway.
function mockPinata({ jwt = FAKE_JWT, gatewayToken = FAKE_GATEWAY_TOKEN } = {}) {
  const store = new Map();
  const seen = [];
  const mode = { tamper: false, delayMs: 0, status: 0, badCid: false, oversize: false };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization || null, gatewayToken: req.headers['x-pinata-gateway-token'] || null });
    if (mode.delayMs) await new Promise((r) => setTimeout(r, mode.delayMs));
    if (mode.status) return res.writeHead(mode.status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { reason: 'MOCK', details: `echo ${req.headers.authorization}` } }));
    const u = new URL(req.url, 'http://x');
    if (u.pathname.startsWith('/ipfs/')) {
      if (req.headers['x-pinata-gateway-token'] !== gatewayToken) return res.writeHead(403).end();
      const bytes = store.get(u.pathname.slice(6));
      if (!bytes) return res.writeHead(404).end();
      if (mode.oversize) return res.writeHead(200).end(Buffer.alloc(bytes.length + 5000));
      const out = mode.tamper ? Buffer.concat([bytes.subarray(0, bytes.length - 1), Buffer.from([bytes[bytes.length - 1] ^ 1])]) : bytes;
      return res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(out);
    }
    if (req.headers.authorization !== `Bearer ${jwt}`) return res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"unauthorized"}');
    if (req.method === 'POST' && u.pathname === '/pinning/pinFileToIPFS') {
      const form = await new Request('http://x', { method: 'POST', headers: { 'content-type': req.headers['content-type'] }, body }).formData();
      const file = Buffer.from(await form.get('file').arrayBuffer());
      const cid = mode.badCid ? rawCidFor(Buffer.from('something else')) : rawCidFor(file);
      store.set(cid, file);
      seen.at(-1).metadata = JSON.parse(form.get('pinataMetadata'));
      seen.at(-1).options = JSON.parse(form.get('pinataOptions'));
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ IpfsHash: cid, PinSize: file.length, Timestamp: new Date().toISOString(), isDuplicate: false }));
    }
    if (req.method === 'GET' && u.pathname === '/data/pinList') {
      const cid = u.searchParams.get('cid');
      const rows = store.has(cid) && u.searchParams.get('status') === 'pinned' ? [{ id: 'row-1', ipfs_pin_hash: cid, size: store.get(cid).length, date_pinned: new Date().toISOString(), date_unpinned: null, metadata: { name: 'x', keyvalues: {} } }] : [];
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ rows }));
    }
    res.writeHead(404).end();
  });
  return {
    store,
    seen,
    mode,
    start: () => new Promise((r) => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${server.address().port}`))),
    stop: () => new Promise((r) => {
      server.closeAllConnections?.();
      server.close(r);
    })
  };
}

describe('IPFS providers', () => {
  test('off by default: nothing is uploaded or fetched', async () => {
    const s = createIpfsService({});
    assert.equal(s.provider, 'off');
    assert.equal(s.enabled, false);
    await assert.rejects(s.upload(Buffer.from('x'), {}), (e) => e.code === 'DISABLED');
    await assert.rejects(s.retrieve(rawCidFor(Buffer.from('x'))), (e) => e.code === 'DISABLED');
  });

  test('Pinata needs its credentials; without them it is disabled and never called', async () => {
    let called = 0;
    const fetchImpl = async () => (called++, new Response('{}'));
    const s = createIpfsService({ IPFS_PROVIDER: 'pinata', IPFS_ALLOW_PUBLIC_UPLOADS: 'true' }, { fetchImpl });
    assert.equal(s.enabled, false);
    assert.ok(s.problems.some((p) => /PINATA_JWT/.test(p)) && s.problems.some((p) => /PINATA_GATEWAY_URL/.test(p)));
    await assert.rejects(s.upload(Buffer.from('x'), {}), (e) => e.code === 'NOT_CONFIGURED');
    assert.equal(called, 0);
    assert.ok(!JSON.stringify(ipfsConfigProblems({ IPFS_PROVIDER: 'pinata', PINATA_JWT: FAKE_JWT })).includes(FAKE_JWT), 'problems never include the credential');
    assert.ok(ipfsConfigProblems({ IPFS_PROVIDER: 'pinata', PINATA_JWT: 'x', PINATA_GATEWAY_URL: 'https://user:pw@gw.example' }).length > 0);
    assert.ok(ipfsConfigProblems({ IPFS_PROVIDER: 'mock', NODE_ENV: 'production' }).length > 0);
    assert.ok(productionConfigProblems({ JWT_SECRET: 'x'.repeat(40), KEYRING_ENCRYPTION_KEY: '7e57'.repeat(16), MONGODB_URI: 'mongodb://x', IPFS_PROVIDER: 'pinata' }).some((p) => /PINATA_JWT/.test(p)));
  });

  test('configured Pinata still refuses uploads until public uploads are explicitly approved', async () => {
    let called = 0;
    const s = createIpfsService({ IPFS_PROVIDER: 'pinata', PINATA_JWT: FAKE_JWT, PINATA_GATEWAY_URL: 'https://gw.example' }, { fetchImpl: async () => (called++, new Response('{}')) });
    assert.equal(s.enabled, true);
    assert.equal(s.uploadsAllowed, false);
    await assert.rejects(s.upload(Buffer.from('x'), {}), (e) => e.code === 'UPLOADS_NOT_APPROVED');
    assert.equal(called, 0, 'no request was made');
  });

  test('production always uses Pinata’s own API host (no override)', async () => {
    const urls = [];
    const fetchImpl = async (url) => (urls.push(String(url)), new Response(JSON.stringify({ IpfsHash: rawCidFor(Buffer.from('abc')), PinSize: 3 }), { status: 200 }));
    const s = createIpfsService({ NODE_ENV: 'production', IPFS_PROVIDER: 'pinata', PINATA_JWT: FAKE_JWT, PINATA_GATEWAY_URL: 'https://gw.example', PINATA_API_URL: 'http://attacker.example', IPFS_ALLOW_PUBLIC_UPLOADS: 'true' }, { fetchImpl });
    await s.upload(Buffer.from('abc'), { name: 'n', keyvalues: {} });
    assert.equal(urls[0], 'https://api.pinata.cloud/pinning/pinFileToIPFS');
  });

  describe('Pinata adapter against a local mock of its API', () => {
    const pinata = mockPinata();
    let s;
    let base;
    before(async () => {
      base = await pinata.start();
      s = createIpfsService({ IPFS_PROVIDER: 'pinata', PINATA_JWT: FAKE_JWT, PINATA_GATEWAY_URL: base, PINATA_GATEWAY_TOKEN: FAKE_GATEWAY_TOKEN, PINATA_API_URL: base, IPFS_ALLOW_PUBLIC_UPLOADS: 'true', IPFS_TIMEOUT_MS: '1000' });
    });
    after(() => pinata.stop());

    test('upload, pin status and retrieval with verification', async () => {
      const png = await template();
      const out = await s.upload(png, { name: 'trusttrace-certificate-template-t-v1', mimeType: 'image/png', keyvalues: { category: 'certificate-template' } });
      assert.equal(out.cid, rawCidFor(png));
      const up = pinata.seen.find((x) => x.url === '/pinning/pinFileToIPFS');
      assert.equal(up.auth, `Bearer ${FAKE_JWT}`, 'the credential is sent only to the API, server-side');
      assert.deepEqual(up.options, { cidVersion: 1 });
      assert.equal(up.metadata.name, 'trusttrace-certificate-template-t-v1');
      assert.equal(await s.pinStatus(out.cid), 'pinned');
      assert.match(pinata.seen.at(-1).url, /^\/data\/pinList\?cid=.+&status=pinned/);
      const back = await s.retrieve(out.cid);
      assert.equal(pinata.seen.at(-1).gatewayToken, FAKE_GATEWAY_TOKEN);
      assert.equal(pinata.seen.at(-1).auth, null, 'the API credential is not sent to the gateway');
      assert.equal(verifyContent({ cid: out.cid, contentHash: crypto.createHash('sha256').update(png).digest('hex'), size: png.length }, back).ok, true);
      assert.equal(await s.pinStatus(rawCidFor(Buffer.from('never uploaded'))), 'not_pinned');
    });

    test('tampered, corrupted or oversized content is detected', async () => {
      const png = await template();
      const { cid } = await s.upload(png, { name: 'n', keyvalues: {} });
      const record = { cid, contentHash: crypto.createHash('sha256').update(png).digest('hex'), size: png.length };
      pinata.mode.tamper = true;
      const tampered = await s.retrieve(cid);
      pinata.mode.tamper = false;
      const check = verifyContent(record, tampered);
      assert.equal(check.ok, false);
      assert.ok(check.problems.some((p) => /hash/.test(p)));
      assert.equal(verifyContent({ ...record, contentHash: '0'.repeat(64) }, png).ok, false);
      pinata.mode.oversize = true;
      await assert.rejects(s.retrieve(cid, { maxBytes: png.length + 100 }), (e) => e.code === 'TOO_LARGE');
      pinata.mode.oversize = false;
      pinata.mode.badCid = true;
      await assert.rejects(s.upload(await template(), { name: 'n', keyvalues: {} }), (e) => e.code === 'INTEGRITY', 'a CID that doesn’t match the content is refused');
      pinata.mode.badCid = false;
    });

    test('timeouts, outages and refusals fail cleanly without exposing credentials', async () => {
      const errors = [];
      pinata.mode.delayMs = 1500;
      await assert.rejects(s.upload(Buffer.from('{"a":1}'), { name: 'n', keyvalues: {} }), (e) => (errors.push(e), e.code === 'TIMEOUT'));
      pinata.mode.delayMs = 0;
      pinata.mode.status = 500;
      await assert.rejects(s.pinStatus(rawCidFor(Buffer.from('x'))), (e) => (errors.push(e), e.code === 'UNAVAILABLE'));
      pinata.mode.status = 401;
      await assert.rejects(s.upload(Buffer.from('{"a":1}'), { name: 'n', keyvalues: {} }), (e) => (errors.push(e), e.code === 'REJECTED'));
      pinata.mode.status = 0;
      const dead = createIpfsService({ IPFS_PROVIDER: 'pinata', PINATA_JWT: FAKE_JWT, PINATA_GATEWAY_URL: 'http://127.0.0.1:9', PINATA_API_URL: 'http://127.0.0.1:9', IPFS_ALLOW_PUBLIC_UPLOADS: 'true' });
      await assert.rejects(dead.retrieve(rawCidFor(Buffer.from('x'))), (e) => (errors.push(e), e.code === 'UNAVAILABLE'));
      await assert.rejects(s.retrieve('not-a-cid'), (e) => (errors.push(e), e.code === 'INVALID_CID'));
      for (const e of errors) {
        assert.ok(e instanceof IpfsError);
        const text = `${e.message} ${JSON.stringify(e)} ${e.stack}`;
        assert.ok(!text.includes(FAKE_JWT) && !text.includes(FAKE_GATEWAY_TOKEN) && !text.includes('127.0.0.1'), e.message);
      }
    });
  });
});

// ---------------------------------------------------------------------------
function sealScan(userId, fileHashHex) {
  const payload = { p: { userId, extracted: { achievementTitle: 'Hackathon', issuingOrganization: 'UTM', issuanceDate: '2026-03-01', competencyDomain: 'Leadership' }, forensics: { passed: true, outcome: 'review', reviewReasons: ['Gate 3: test'], fileHash: fileHashHex, overallConfidence: 70 } }, exp: Math.floor(Date.now() / 1000) + 3600 };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${crypto.createHmac('sha256', `${JWT_SECRET}:sealed`).update(body).digest('base64url')}`;
}

async function world(env) {
  const srv = await startServer(env, { operator: true });
  const login = async (email, password = PASSWORD) => (await srv.call('/auth/login', { method: 'POST', body: { email, password } })).data;
  const op = await login(OPERATOR.email, OPERATOR.password);
  const utm = (await srv.call('/institutions?category=IPTA')).data.institutions.find((i) => i.acronym === 'UTM');
  const alice = (await srv.call('/auth/register', { method: 'POST', body: { role: 'student', name: 'Alice Tan', email: 'alice@student.utm.my', password: PASSWORD, institutionId: utm.id, studentId: 'A21EC0001' } })).data;
  const reg = await srv.call('/auth/register', { method: 'POST', body: { role: 'admin', name: 'Registrar UTM', email: 'registrar@utm.edu.my', password: PASSWORD, institutionId: utm.id, verificationProof: { dataUrl: 'data:image/png;base64,' + Buffer.from('id').toString('base64'), fileName: 'id.png', mimeType: 'image/png' } } });
  await srv.call(`/admin/access-requests/${reg.data.user.id}/decision`, { method: 'POST', token: op.token, body: { decision: 'approve' } });
  const registrar = await login('registrar@utm.edu.my');
  const publish = (bytes, extra = {}, token = op.token) =>
    srv.call('/operator/ipfs/assets', { method: 'POST', token, body: { fileBase64: bytes.toString('base64'), fileName: 'template.png', mimeType: 'image/png', category: 'certificate-template', assetKey: 'utm-certificate-template', purpose: 'Blank UTM certificate layout', institutionId: utm.id, attestation: attest, ...extra } });
  return { srv, op, utm, alice, registrar, publish };
}

describe('publishing through the API (mock provider)', () => {
  let w;
  before(async () => (w = await world({ IPFS_PROVIDER: 'mock' })));
  after(() => w?.srv.stop());

  test('the Platform Operator publishes an approved template: metadata only in the database', async () => {
    const png = await template();
    const r = await w.publish(png);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const a = r.data.asset;
    assert.equal(a.cid, rawCidFor(png));
    assert.equal(a.contentHash, crypto.createHash('sha256').update(png).digest('hex'));
    assert.deepEqual([a.mimeType, a.size, a.category, a.version, a.provider], ['image/png', png.length, 'certificate-template', 1, 'mock']);
    const stored = readDb(w.srv.dataDir).ipfsAssets;
    assert.equal(stored.length, 1);
    assert.deepEqual(Object.keys(stored[0]).sort(), ['assetKey', 'category', 'cid', 'contentHash', 'createdAt', 'createdBy', 'id', 'institutionId', 'mimeType', 'pinCheckedAt', 'pinStatus', 'provider', 'purpose', 'size', 'version']);
    assert.ok(!fs.readFileSync(path.join(w.srv.dataDir, 'trusttrace_db.json'), 'utf8').includes(png.toString('base64').slice(0, 80)), 'no content in the database');
    assert.ok(fs.readFileSync(path.join(w.srv.dataDir, 'ipfs-mock', a.cid)).equals(png));
    assert.ok(readDb(w.srv.dataDir).auditLog.some((e) => e.action === 'ipfs.asset_published'));
    w.first = a;
  });

  test('public listing shows only public metadata', async () => {
    const r = await w.srv.call('/ipfs/assets');
    assert.equal(r.status, 200);
    const a = r.data.assets[0];
    assert.equal(a.cid, w.first.cid);
    assert.equal(a.createdBy, undefined);
    assert.equal(a.id, undefined);
    assert.deepEqual(a.institution, { code: w.utm.code, name: w.utm.name });
  });

  test('retrieval verifies the content hash; a tampered copy is detected and audited', async () => {
    const id = (await w.srv.call('/operator/ipfs/assets', { token: w.op.token })).data.assets[0].id;
    const ok = await w.srv.call(`/operator/ipfs/assets/${id}/verify`, { method: 'POST', token: w.op.token });
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal(ok.data.asset.lastVerification.ok, true);
    assert.equal(ok.data.asset.pinStatus, 'pinned');
    const file = path.join(w.srv.dataDir, 'ipfs-mock', w.first.cid);
    const bytes = fs.readFileSync(file);
    bytes[bytes.length - 5] ^= 0xff;
    fs.writeFileSync(file, bytes);
    const bad = await w.srv.call(`/operator/ipfs/assets/${id}/verify`, { method: 'POST', token: w.op.token });
    assert.equal(bad.status, 409);
    assert.equal(bad.data.code, 'IPFS_INTEGRITY');
    assert.ok(readDb(w.srv.dataDir).auditLog.some((e) => e.action === 'ipfs.integrity_failed'));
    fs.unlinkSync(file);
    const missing = await w.srv.call(`/operator/ipfs/assets/${id}/verify`, { method: 'POST', token: w.op.token });
    assert.equal(missing.status, 404);
  });

  test('versions: same content is not duplicated; new content becomes version 2', async () => {
    const png = await template();
    assert.equal((await w.publish(png, { assetKey: 'utm-logo-sheet' })).data.asset.version, 1);
    assert.equal((await w.publish(png, { assetKey: 'utm-logo-sheet' })).status, 409);
    assert.equal((await w.publish(await template(), { assetKey: 'utm-logo-sheet' })).data.asset.version, 2);
  });

  test('only the Platform Operator can publish or inspect', async () => {
    const png = await template();
    assert.equal((await w.publish(png, {}, w.registrar.token)).status, 403);
    assert.equal((await w.publish(png, {}, w.alice.token)).status, 403);
    assert.equal((await w.publish(png, {}, null)).status, 401);
    assert.equal((await w.srv.call('/operator/ipfs/assets', { token: w.registrar.token })).status, 403);
    assert.equal((await w.srv.call('/operator/ipfs/status', { token: w.alice.token })).status, 403);
  });

  test('original certificates, credentials, personal data and unclassified content are refused (and nothing is stored)', async () => {
    const before = fs.readdirSync(path.join(w.srv.dataDir, 'ipfs-mock')).length;
    // A student's certificate file (its hash is recorded with their credential).
    const cert = await template();
    const draft = await w.srv.call('/credentials/issue', { method: 'POST', token: w.alice.token, body: { achievementTitle: 'Hackathon', issuingOrganization: 'UTM', competencyDomain: 'Leadership', scanToken: sealScan(w.alice.user.id, crypto.createHash('sha256').update(cert).digest('hex')) } });
    assert.equal(draft.status, 200, JSON.stringify(draft.data));
    assert.equal((await w.publish(cert, { assetKey: 'not-a-template' })).data.code, 'ORIGINAL_CERTIFICATE');
    // A credential record.
    const vcJson = json({ credentialSubject: { id: 'did:trusttrace:subject:' + 'c'.repeat(32) } });
    assert.equal((await w.publish(vcJson, { category: 'public-metadata', fileName: 'vc.json', mimeType: 'application/json', assetKey: 'vc-export' })).status, 422);
    // Personal data.
    const pii = await w.publish(json({ title: 'Award', recipient: 'Alice Tan' }), { category: 'public-metadata', fileName: 'm.json', mimeType: 'application/json', assetKey: 'meta-one' });
    assert.equal(pii.data.code, 'PERSONAL_DATA');
    assert.ok(!JSON.stringify(pii.data).includes('Alice'));
    // Unclassified.
    assert.equal((await w.publish(await template(), { category: undefined, assetKey: 'unclassified-one' })).data.code, 'UNCLASSIFIED');
    assert.equal((await w.publish(await template(), { attestation: undefined, assetKey: 'unattested-one' })).data.code, 'UNCLASSIFIED');
    assert.equal((await w.publish(await template(), { purpose: 'for alice@student.utm.my' , assetKey: 'purpose-pii' })).data.code, 'PERSONAL_DATA');
    assert.equal(fs.readdirSync(path.join(w.srv.dataDir, 'ipfs-mock')).length, before, 'nothing refused reached the provider');
    const refused = readDb(w.srv.dataDir).auditLog.filter((e) => e.action === 'ipfs.upload_refused');
    assert.ok(refused.length >= 5, 'every classification refusal is audited');
    assert.ok(!JSON.stringify(refused).includes('Alice'), 'refusals are audited without the content');
  });

  test('size and type limits apply at the API too', async () => {
    const tooBig = await w.srv.call('/operator/ipfs/assets', { method: 'POST', token: w.op.token, body: { fileBase64: 'A'.repeat(9 * 1024 * 1024) } });
    assert.equal(tooBig.status, 413);
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    assert.equal((await w.publish(svg, { assetKey: 'svg-one', mimeType: 'image/svg+xml' })).status, 415);
    assert.equal((await w.publish(await template(), { assetKey: 'Bad Key!' })).data.code, 'INVALID_ASSET_KEY');
  });

  test('Stage 5 credential signing still works alongside (no keyring change from IPFS)', async () => {
    const issued = await w.srv.call('/credentials/issue', { method: 'POST', token: w.registrar.token, body: { studentUserId: w.alice.user.id, achievementTitle: 'Leadership Award', competencyDomain: 'Leadership' } });
    assert.equal(issued.status, 200, JSON.stringify(issued.data));
    assert.equal(issued.data.credential.verifiableCredential.schema, 'trusttrace-credential-v2');
    assert.ok(!readDb(w.srv.dataDir).ipfsAssets.some((a) => a.category === 'credential'), 'credentials are never published');
  });
});

describe('IPFS turned off (the default)', () => {
  test('no upload happens and nothing is stored', async () => {
    const w = await world({});
    try {
      const r = await w.publish(await template());
      assert.equal(r.status, 503);
      assert.equal(r.data.code, 'IPFS_DISABLED');
      assert.equal(readDb(w.srv.dataDir).ipfsAssets.length, 0);
      assert.ok(!fs.existsSync(path.join(w.srv.dataDir, 'ipfs-mock')));
      const status = await w.srv.call('/operator/ipfs/status', { token: w.op.token });
      assert.deepEqual([status.data.provider, status.data.enabled, status.data.uploadsAllowed], ['off', false, false]);
    } finally {
      w.srv.stop();
    }
  });
});

describe('Pinata through the API (local mock of Pinata) — credentials never exposed', () => {
  const pinata = mockPinata();
  let w;
  before(async () => {
    const base = await pinata.start();
    w = await world({ IPFS_PROVIDER: 'pinata', PINATA_JWT: FAKE_JWT, PINATA_GATEWAY_URL: base, PINATA_GATEWAY_TOKEN: FAKE_GATEWAY_TOKEN, PINATA_API_URL: base, IPFS_ALLOW_PUBLIC_UPLOADS: 'true' });
  });
  after(async () => {
    w?.srv.stop();
    await pinata.stop();
  });

  test('publish and verify work, and no response, log, database or audit entry contains the credentials', async () => {
    const r = await w.publish(await template());
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.asset.provider, 'pinata');
    const id = (await w.srv.call('/operator/ipfs/assets', { token: w.op.token })).data.assets[0].id;
    const v = await w.srv.call(`/operator/ipfs/assets/${id}/verify`, { method: 'POST', token: w.op.token });
    assert.equal(v.status, 200, JSON.stringify(v.data));
    pinata.mode.status = 401;
    const refused = await w.publish(await template(), { assetKey: 'second-one' });
    pinata.mode.status = 0;
    assert.equal(refused.data.code, 'IPFS_REJECTED');
    const texts = [
      JSON.stringify(r.data), JSON.stringify(v.data), JSON.stringify(refused.data),
      JSON.stringify((await w.srv.call('/operator/ipfs/status', { token: w.op.token })).data),
      JSON.stringify((await w.srv.call('/ipfs/assets')).data),
      JSON.stringify((await w.srv.call('/status')).data),
      fs.readFileSync(path.join(w.srv.dataDir, 'trusttrace_db.json'), 'utf8'),
      w.srv.log()
    ];
    for (const t of texts) {
      assert.ok(!t.includes(FAKE_JWT) && !t.includes('TEST-ONLY-NOT-A-REAL') && !t.includes(FAKE_GATEWAY_TOKEN), 'credential leaked');
    }
  });
});
