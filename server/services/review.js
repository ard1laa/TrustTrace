// Cross-institution certificate review (Stage 2).
//
// A certificate a student sends for review can involve two institutions:
//   • the student's institution   (credential.institutionId)
//   • the organiser institution   — the registered institution named as the
//     certificate's issuing organisation, when it is a different one
// The organiser is found by an exact name/acronym match against the registry
// (no fuzzy guessing). No match simply means only the student's institution
// reviews it: an organiser that isn't in the registry is NOT a sign of fraud.
//
// Rules:
//   • Only registrars of those institutions may review; each institution
//     records at most one decision (approve / reject, with a reason).
//   • The first decision takes effect at once (approve → minted; reject →
//     revoked and hidden).
//   • If the other institution later agrees, the case is "confirmed". If it
//     disagrees, the case becomes a "conflict": it is escalated to the Platform
//     Operator and the credential is hidden from public sharing meanwhile.
//   • The Platform Operator's decision on a conflict is final ("resolved").
//   • Institutional decisions are never changed or removed; the final outcome
//     records who made it and why.
//
// review.status: pending | awaiting_institution | approved | rejected | confirmed | conflict | resolved
import crypto from 'crypto';
import { matchInstitution } from './institutions.js';

export const REVIEW_ROLES = { student: 'student_institution', organiser: 'organiser' };
const FINAL = new Set(['confirmed', 'resolved']);

// The organiser: an explicit "Organised by …" line read by the scanner (from
// the sealed scan, not the student's form) first, then the issuing
// organisation. Exact registry matches only.
export function organiserInstitutionFor(state, cred) {
  for (const text of [cred.eventOrganiser, cred.issuingOrganization]) {
    const inst = text ? matchInstitution(state, text) : null;
    if (inst) return inst.id !== cred.institutionId ? { inst, text } : null;
  }
  return null;
}

// A new review record for a credential sent for review.
export function newReview(state, cred) {
  const organiser = organiserInstitutionFor(state, cred);
  return {
    status: cred.institutionId || organiser ? 'pending' : 'awaiting_institution',
    studentInstitutionId: cred.institutionId || null,
    organiserInstitutionId: organiser?.inst.id || null,
    organiserMatchedFrom: organiser ? String(organiser.text).slice(0, 160) : null,
    decisions: [],
    final: null,
    openedAt: cred.createdAt || new Date().toISOString()
  };
}

// The review of a credential, without changing anything stored. Drafts from
// before Stage 2 (no review yet) get one computed on the fly.
export function reviewOf(state, cred) {
  if (!cred) return null;
  if (cred.review) {
    // The student may have been linked to an institution since.
    if (!cred.review.studentInstitutionId && cred.institutionId) {
      return { ...cred.review, studentInstitutionId: cred.institutionId, status: cred.review.status === 'awaiting_institution' ? 'pending' : cred.review.status };
    }
    return cred.review;
  }
  return cred.state === 'Draft' ? newReview(state, cred) : null;
}

// Stores the (possibly computed) review on the credential before changing it.
export function ensureReview(state, cred) {
  const current = reviewOf(state, cred);
  if (current && current !== cred.review) cred.review = JSON.parse(JSON.stringify(current));
  return cred.review || null;
}

export function relevantInstitutions(review) {
  if (!review) return [];
  const out = [];
  if (review.studentInstitutionId) out.push({ institutionId: review.studentInstitutionId, role: REVIEW_ROLES.student });
  if (review.organiserInstitutionId && review.organiserInstitutionId !== review.studentInstitutionId) {
    out.push({ institutionId: review.organiserInstitutionId, role: REVIEW_ROLES.organiser });
  }
  return out;
}

export function reviewRoleOf(review, institutionId) {
  return relevantInstitutions(review).find((r) => r.institutionId === institutionId)?.role || null;
}

// Institutions that may still record a decision.
export function awaitingInstitutions(review) {
  if (!review || FINAL.has(review.status) || review.status === 'conflict') return [];
  const decided = new Set(review.decisions.map((d) => d.institutionId));
  return relevantInstitutions(review).filter((r) => !decided.has(r.institutionId)).map((r) => r.institutionId);
}

/**
 * Whether a registrar's institution may record a decision now.
 * Returns { ok } or { status, code, error }.
 */
export function canInstitutionDecide(review, institutionId) {
  if (!review) return { status: 404, code: 'NOT_UNDER_REVIEW', error: 'This credential is not under review.' };
  const role = reviewRoleOf(review, institutionId);
  if (!role) return { status: 404, code: 'NOT_FOUND', error: 'Credential not found.' };
  if (review.status === 'conflict') return { status: 409, code: 'ESCALATED', error: 'The institutions disagreed; the Platform Operator is making the final decision.' };
  if (FINAL.has(review.status)) return { status: 409, code: 'REVIEW_CLOSED', error: 'This review is closed.' };
  if (review.decisions.some((d) => d.institutionId === institutionId)) {
    return { status: 409, code: 'ALREADY_DECIDED', error: 'Your institution has already recorded its decision on this certificate.' };
  }
  return { ok: true, role };
}

/**
 * Records an institution's decision. Returns
 *   { effect: 'approve' | 'reject' | null, conflict: boolean, review }
 * `effect` is what the credential should become now (the caller mints or
 * revokes); null means no change (a later decision that agrees).
 */
export function recordDecision(review, { institutionId, role, reviewerId, decision, reason }) {
  const entry = {
    id: `rdec-${crypto.randomUUID().slice(0, 12)}`,
    institutionId,
    role,
    reviewerId,
    decision,
    reason: String(reason || '').trim().slice(0, 500),
    at: new Date().toISOString()
  };
  const first = review.decisions[0];
  review.decisions.push(entry);
  if (!first) {
    review.status = decision === 'approve' ? 'approved' : 'rejected';
    // With only one relevant institution, its decision closes the review.
    if (relevantInstitutions(review).length < 2) review.status = 'confirmed';
    review.outcome = { decision, by: 'institution', institutionId, decisionId: entry.id, at: entry.at };
    return { effect: decision, conflict: false, review };
  }
  if (first.decision === decision) {
    review.status = 'confirmed';
    return { effect: null, conflict: false, review };
  }
  review.status = 'conflict';
  review.escalatedAt = entry.at;
  return { effect: null, conflict: true, review };
}

// The Platform Operator's final decision on a conflict.
export function recordFinal(review, { operatorId, decision, reason }) {
  if (review?.status !== 'conflict') {
    return { error: { status: 409, code: 'NOT_ESCALATED', error: 'Only certificates the institutions disagreed on come to the Platform Operator.' } };
  }
  review.final = {
    decision,
    by: 'operator',
    operatorId,
    reason: String(reason || '').trim().slice(0, 500),
    at: new Date().toISOString()
  };
  review.status = 'resolved';
  review.outcome = { decision, by: 'operator', at: review.final.at };
  return { review };
}

// What the student and other non-reviewers see: decisions and reasons, but not
// which staff member made them.
export function reviewSummary(review, institutionName) {
  if (!review) return null;
  return {
    status: review.status,
    studentInstitution: review.studentInstitutionId ? institutionName(review.studentInstitutionId) : null,
    organiserInstitution: review.organiserInstitutionId ? institutionName(review.organiserInstitutionId) : null,
    decisions: review.decisions.map((d) => ({ institution: institutionName(d.institutionId), role: d.role, decision: d.decision, reason: d.reason, at: d.at })),
    final: review.final ? { decision: review.final.decision, by: 'Platform Operator', reason: review.final.reason, at: review.final.at } : null,
    escalatedAt: review.escalatedAt || null
  };
}
