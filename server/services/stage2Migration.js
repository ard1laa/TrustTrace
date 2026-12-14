// Stage 2 data migration (offline, opt-in — the server does NOT run it on
// start-up). Everything it adds is also handled lazily at runtime, so the app
// works on migrated and unmigrated data alike; the migration just makes the
// stored data explicit and records it in the audit log.
//
// Additive and idempotent:
//   • drafts without a review record get one (student institution + exact
//     organiser match against the registry; nothing guessed)
//   • logo/stamp registry entries get an empty change history
//   • the audit log is started with one entry describing the migration
// It never changes users, institution links, credential states, hashes or
// signatures, and never assigns anyone to an institution. Problems it can't
// safely fix (duplicate student IDs in one institution, accounts or
// credentials without an institution) are only reported.
import { newReview } from './review.js';
import { appendAudit, verifyAuditChain } from './audit.js';

const MIGRATION_ID = 'stage2-permissions-review-audit-v1';
const norm = (v) => String(v || '').replace(/\s+/g, '').toUpperCase();

// Facts that must not change: who exists, who belongs where, what each credential says.
export function integritySnapshot(state) {
  return {
    users: (state.users || []).map((u) => ({ id: u.id, role: u.role, email: u.email || null, institutionId: u.institutionId || null, studentId: u.studentId || null, accountStatus: u.accountStatus || null })),
    credentials: (state.credentials || []).map((c) => ({
      id: c.id,
      studentUserId: c.studentUserId,
      institutionId: c.institutionId || null,
      state: c.state,
      credentialHash: c.credentialHash || null,
      signature: c.verifiableCredential?.proof ? `${c.verifiableCredential.proof.r}:${c.verifiableCredential.proof.s}` : null
    })),
    institutions: (state.institutions || []).map((i) => ({ id: i.id, code: i.code, name: i.name, status: i.status }))
  };
}

export function compareSnapshots(before, after) {
  const problems = [];
  for (const key of ['users', 'credentials', 'institutions']) {
    if (before[key].length !== after[key].length) problems.push(`${key}: count changed ${before[key].length} → ${after[key].length}`);
    const afterById = new Map(after[key].map((x) => [x.id, x]));
    for (const b of before[key]) {
      const a = afterById.get(b.id);
      if (!a) problems.push(`${key}: ${b.id} is missing`);
      else if (JSON.stringify(a) !== JSON.stringify(b)) problems.push(`${key}: ${b.id} changed`);
    }
  }
  return problems;
}

export function stage2Report(state) {
  const students = (state.users || []).filter((u) => u.role === 'student');
  const seen = new Map();
  const duplicates = [];
  for (const u of students) {
    if (!u.institutionId || !u.studentId) continue;
    const key = `${u.institutionId}|${norm(u.studentId)}`;
    if (seen.has(key)) duplicates.push({ institutionId: u.institutionId, userIds: [seen.get(key), u.id] });
    else seen.set(key, u.id);
  }
  return {
    users: (state.users || []).length,
    credentials: (state.credentials || []).length,
    institutions: (state.institutions || []).length,
    draftsWithoutReview: (state.credentials || []).filter((c) => c.state === 'Draft' && !c.review).length,
    logoEntriesWithoutHistory: (state.logoRegistry || []).filter((r) => !Array.isArray(r.history)).length,
    auditEntries: (state.auditLog || []).length,
    // Reported only — resolved by people, not guessed by the migration.
    duplicateStudentIdsInOneInstitution: duplicates,
    studentsWithoutInstitution: students.filter((u) => !u.institutionId && !u.pendingClaim).map((u) => u.id),
    credentialsWithoutInstitution: (state.credentials || []).filter((c) => !c.institutionId).map((c) => c.id),
    alreadyMigrated: state.meta?.stage2Migration?.id === MIGRATION_ID
  };
}

export function applyStage2Migration(state) {
  const before = stage2Report(state);
  const snapshot = integritySnapshot(state);
  state.meta ||= {};
  state.auditLog ||= [];
  let reviewsAdded = 0;
  let historiesAdded = 0;
  for (const c of state.credentials || []) {
    if (c.state === 'Draft' && !c.review) {
      c.review = newReview(state, c);
      reviewsAdded += 1;
    }
  }
  for (const r of state.logoRegistry || []) {
    if (!Array.isArray(r.history)) {
      r.history = [];
      historiesAdded += 1;
    }
  }
  const changed = reviewsAdded + historiesAdded > 0 || !before.alreadyMigrated;
  if (!before.alreadyMigrated) {
    appendAudit(state, {
      actor: { id: null, role: 'system' },
      action: 'system.migration_applied',
      target: { type: 'migration', id: MIGRATION_ID },
      details: {
        reviewsAdded,
        historiesAdded,
        users: before.users,
        credentials: before.credentials,
        institutions: before.institutions,
        duplicateStudentIdGroups: before.duplicateStudentIdsInOneInstitution.length,
        studentsWithoutInstitution: before.studentsWithoutInstitution.length
      }
    });
    state.meta.stage2Migration = { id: MIGRATION_ID, appliedAt: new Date().toISOString() };
  }
  const integrity = compareSnapshots(snapshot, integritySnapshot(state));
  const chain = verifyAuditChain(state.auditLog);
  return { changed, reviewsAdded, historiesAdded, before, after: stage2Report(state), integrityProblems: integrity, auditChain: { ok: chain.ok, count: chain.count, head: chain.head } };
}
