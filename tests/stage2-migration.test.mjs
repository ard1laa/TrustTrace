// Stage 2 migration (scripts/migrate-stage2.mjs) on a pre-Stage-1A data copy:
// preserves every account, credential and link; idempotent; never touches
// the live data folder; the server then runs normally on the result.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ROOT, startServer, OPERATOR } from './helpers.mjs';
import { signLegacyForTests as signVerifiableCredential } from './legacyFixture.mjs';
import { verifyAuditChain } from '../server/services/audit.js';

const run = (...args) => spawnSync(process.execPath, ['scripts/migrate-stage2.mjs', ...args], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, MONGODB_URI: '' } });
const parse = (r) => JSON.parse(r.stdout);

function fixture() {
  const vc = signVerifiableCredential({
    id: 'urn:trusttrace:vc:vc-old01',
    issuanceDate: '2026-03-01T00:00:00.000Z',
    credentialSubject: { id: 'did:trusttrace:student:msu0001', name: 'Old Student', studentId: 'MSU0001', achievementTitle: 'Old Award', issuingOrganization: 'MSU', competencyDomain: 'Leadership', attainedLevel: 'Expert / Mastery', masteryScore: 100 }
  });
  return {
    vc,
    db: {
      meta: { version: '4.0.0', nextTokenId: 1003, nextBlockNumber: 48300 },
      users: [
        { id: 'user-s1', name: 'Old Student', email: 's1@student.msu.edu.my', role: 'student', university: 'MSU', studentId: 'MSU0001', did: 'did:trusttrace:student:msu0001', accountStatus: 'verified', createdAt: '2026-01-01T00:00:00Z' },
        { id: 'user-s2', name: 'Unmatched Student', email: 's2@x.example', role: 'student', university: 'Some Unlisted College', studentId: 'X1', accountStatus: 'verified', createdAt: '2026-01-02T00:00:00Z' },
        { id: 'user-r1', name: 'Old Registrar', email: 'reg@msu.edu.my', role: 'admin', university: 'Management and Science University', accountStatus: 'verified', createdAt: '2026-01-01T00:00:00Z' },
        { id: 'user-c1', name: 'Recruiter', email: 'hr@acme.example', role: 'recruiter', companyName: 'Acme', createdAt: '2026-01-01T00:00:00Z' }
      ],
      credentials: [
        { id: 'vc-old01', tokenId: 1001, studentUserId: 'user-s1', studentName: 'Old Student', issuingOrganization: 'MSU', state: 'Locked', isPublic: true, credentialHash: vc.credentialHash, verifiableCredential: vc.verifiableCredential, createdAt: '2026-03-01T00:00:00Z' },
        { id: 'vc-old02', tokenId: null, studentUserId: 'user-s1', studentName: 'Old Student', issuingOrganization: 'Universiti Malaya', achievementTitle: 'Pending one', state: 'Draft', isPublic: true, credentialHash: 'h2', createdAt: '2026-03-02T00:00:00Z' }
      ],
      logoRegistry: [{ id: 'reg-old', name: 'Old Seal', issuerEntity: 'MSU', ruleType: 'Stamp', minConfidenceThreshold: 80, active: true }],
      txLogs: []
    }
  };
}

describe('Stage 2 migration script', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trusttrace-migration-'));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { db, vc } = fixture();
  fs.writeFileSync(path.join(dir, 'trusttrace_db.json'), JSON.stringify(db, null, 2));
  const original = fs.readFileSync(path.join(dir, 'trusttrace_db.json'), 'utf8');

  test('refuses the live data folder', () => {
    const r = run('--data-dir', path.join(ROOT, 'server', 'data'));
    assert.equal(r.status, 3);
    assert.match(r.stderr, /Refusing to run on the live data folder/);
  });

  test('a dry run reports and writes nothing', () => {
    const r = run('--data-dir', dir);
    assert.equal(r.status, 0, r.stderr);
    const s = parse(r);
    assert.equal(s.mode, 'dry-run');
    assert.equal(s.ok, true);
    assert.deepEqual(s.stage1aOtherChanges, []);
    assert.equal(s.stage2.reviewsAdded, 1);
    assert.equal(s.report.studentsWithoutInstitution, 1, 'an unmatched student is reported, not guessed');
    assert.equal(fs.readFileSync(path.join(dir, 'trusttrace_db.json'), 'utf8'), original);
    assert.deepEqual(fs.readdirSync(dir), ['trusttrace_db.json']);
  });

  test('apply: backup first, nothing lost or changed, exact links only, a valid audit chain; running again changes nothing', () => {
    const r = run('--data-dir', dir, '--apply');
    assert.equal(r.status, 0, r.stderr || r.stdout);
    const s = parse(r);
    assert.equal(s.ok, true);
    assert.equal(s.rereadOk, true);
    const backup = path.join(dir, s.backup);
    assert.equal(fs.readFileSync(backup, 'utf8'), original, 'the backup is the untouched original (rollback = copy it back)');
    const migrated = JSON.parse(fs.readFileSync(path.join(dir, 'trusttrace_db.json'), 'utf8'));
    assert.deepEqual(migrated.users.map((u) => u.id).sort(), db.users.map((u) => u.id).sort());
    assert.deepEqual(migrated.credentials.map((c) => c.id).sort(), db.credentials.map((c) => c.id).sort());
    const msu = migrated.institutions.find((i) => i.acronym === 'MSU');
    assert.equal(migrated.users.find((u) => u.id === 'user-s1').institutionId, msu.id, 'exact acronym match');
    assert.equal(migrated.users.find((u) => u.id === 'user-r1').institutionId, msu.id, 'exact name match');
    assert.equal(migrated.users.find((u) => u.id === 'user-s2').institutionId, undefined, 'no guessing');
    assert.equal(migrated.users.find((u) => u.id === 'user-s2').university, 'Some Unlisted College', 'original text kept');
    const locked = migrated.credentials.find((c) => c.id === 'vc-old01');
    assert.equal(locked.credentialHash, vc.credentialHash);
    assert.deepEqual(locked.verifiableCredential, vc.verifiableCredential, 'signatures untouched');
    assert.equal(locked.review, undefined, 'issued credentials are not given a review');
    const draft = migrated.credentials.find((c) => c.id === 'vc-old02');
    assert.equal(draft.review.status, 'pending');
    assert.equal(draft.review.organiserInstitutionId, migrated.institutions.find((i) => i.acronym === 'UM').id);
    assert.deepEqual(migrated.logoRegistry[0].history, []);
    assert.equal(verifyAuditChain(migrated.auditLog).ok, true);
    assert.equal(migrated.auditLog[0].action, 'system.migration_applied');
    const again = run('--data-dir', dir, '--apply');
    assert.equal(again.status, 0);
    assert.equal(parse(again).written, false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'trusttrace_db.json'), 'utf8')).auditLog.length, 1, 'idempotent');
  });

  test('the server runs on the migrated copy: data intact, review and audit working', async () => {
    const srv = await startServer({}, {
      operator: true,
      prepare: (dataDir) => {
        // Bring the migrated store in, keeping the operator account created for this server.
        const created = JSON.parse(fs.readFileSync(path.join(dataDir, 'trusttrace_db.json'), 'utf8'));
        const migrated = JSON.parse(fs.readFileSync(path.join(dir, 'trusttrace_db.json'), 'utf8'));
        migrated.users.push(...created.users.filter((u) => u.role === 'operator'));
        fs.writeFileSync(path.join(dataDir, 'trusttrace_db.json'), JSON.stringify(migrated));
      }
    });
    try {
      const op = (await srv.call('/auth/login', { method: 'POST', body: OPERATOR })).data;
      const v = await srv.call('/operator/audit/verify', { token: op.token });
      assert.equal(v.data.ok, true);
      const raw = await srv.call('/verify', { method: 'POST', body: { rawVcJson: vc.verifiableCredential } });
      assert.equal(raw.data.verification.overallValid, true, 'existing credentials still verify');
      const overview = (await srv.call('/operator/overview', { token: op.token })).data;
      assert.ok(overview.unlinked.some((u) => u.id === 'user-s2'), 'the unmatched student is listed for the Operator to resolve');
    } finally {
      srv.stop();
    }
  });
});
