#!/usr/bin/env node
// Writes cross-language test fixtures for Credential v2 (Stage 5) to
// flutter_app/test/fixtures/v2/: credentials signed by the server code with a
// THROWAWAY institution key (its private half is deleted with the temporary
// folder — only public keys and signatures are written), the public key
// registry, a web-built Offline QR link, and canonicalization vectors.
// The Flutter tests check that Dart verifies all of it byte-for-byte.
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createKeyring } from '../server/crypto/institutionKeys.js';
import { signCredentialV2, institutionDidDocuments } from '../server/crypto/credentialV2.js';
import { canonicalize } from '../shared/credentialV2.js';
import { buildOfflineQr } from '../src/lib/portfolioQr.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'flutter_app', 'test', 'fixtures', 'v2');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-v2-fixtures-'));
try {
  const ring = createKeyring({ KEYRING_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'), KEYRING_PATH: path.join(tmp, 'keys.json') });
  const institution = { id: 'inst-fixture', code: 'IPTA901', name: 'Universiti Contoh Malaysia', status: 'active' };
  const state = { institutions: [{ ...institution }] };
  const subject = (n) => `did:trusttrace:subject:${crypto.createHash('sha256').update(`fixture-${n}`).digest('hex').slice(0, 32)}`;
  const specs = [
    { id: 'vc-fixture01', date: '2026-03-14', a: { title: 'UTM Digital Innovation Hackathon 2025', category: 'Hackathon', issuingOrganization: 'Universiti Teknologi Malaysia', competencyDomain: 'Programming', attainedLevel: 'Expert / Mastery', masteryScore: 100, result: '1st Place', description: null }, organiser: 'Google Developer Group KL' },
    { id: 'vc-fixture02', date: '2026-01-02', a: { title: 'Sijil Penghargaan — Program Kepimpinan Pelajar', category: 'Workshop', issuingOrganization: 'Universiti Contoh Malaysia', competencyDomain: 'Collaboration', attainedLevel: 'Advanced', masteryScore: 90, result: null, description: 'Café «résumé» 学习 🎓 "quoted" \\ backslash' }, organiser: null }
  ];
  const credentials = specs.map((s) => {
    const signed = signCredentialV2(state, institution, { credentialId: s.id, subjectDid: subject(s.id), issuanceDate: s.date, achievement: s.a, eventOrganiser: s.organiser }, ring);
    return { id: s.id, state: 'Locked', isPublic: true, issuanceDate: signed.verifiableCredential.validFrom, credentialHash: signed.credentialHash, verifiableCredential: signed.verifiableCredential };
  });
  const registry = { institutions: institutionDidDocuments(state), legacy: null };
  const offline = buildOfflineQr(credentials, 'https://trusttrace.example');
  const vectors = [
    { b: 1, a: [3, 'x', null], c: { z: 'é', y: '学', x: '🎓' } },
    { 'Z': 1, 'a': 2, 'É': 3, '_': 4 },
    { quote: 'say "hi"', slash: 'a\\b', empty: '', nested: [{ k: 0 }, []] }
  ].map((input) => ({ input, canonical: canonicalize(input), sha256: crypto.createHash('sha256').update(Buffer.from(canonicalize(input), 'utf8')).digest('hex') }));

  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'credentials.json'), JSON.stringify(credentials, null, 2));
  fs.writeFileSync(path.join(OUT, 'registry.json'), JSON.stringify(registry, null, 2));
  fs.writeFileSync(path.join(OUT, 'offline_qr_url.txt'), offline.url);
  fs.writeFileSync(path.join(OUT, 'canonical_vectors.json'), JSON.stringify(vectors, null, 2));
  console.log(`Wrote ${credentials.length} credentials, the key registry, an Offline QR (${offline.count} credentials, ${offline.url.length} chars) and ${vectors.length} canonical vectors to ${path.relative(ROOT, OUT)}.`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true }); // the throwaway private key goes with it
}
