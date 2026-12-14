// Append-only, tamper-evident audit log (Stage 2).
//
// Every entry is chained to the one before it:
//   hash = SHA-256( canonical JSON of the entry without `hash` )
// and each entry stores the previous entry's hash in `prevHash` (the first
// entry uses 64 zeros). Changing, removing, reordering or inserting any entry
// breaks the chain from that point on, which verifyAuditChain() reports.
//
// What this protects against: edits through the application (there is no API
// that changes or deletes entries; entries are frozen in memory and the
// MongoDB writer only ever inserts new ones), and casual or partial edits of
// the stored data, which verification detects.
//
// What it does NOT protect against on its own: someone with full write access
// to the database can rewrite the whole chain consistently. Detecting that
// needs the chain head (seq + hash, from auditHead()) to be copied somewhere
// they can't change — e.g. periodically anchored on a blockchain such as the
// planned Hyperledger Besu network, or stored by an independent party. That
// anchoring is a later stage; auditHead() is the value it would anchor.
//
// Entries never contain passwords, tokens, keys, email addresses, documents
// or other unnecessary personal data: callers pass ids and short facts, and
// sanitizeDetails() drops anything that looks sensitive.
import crypto from 'crypto';

export const GENESIS_HASH = '0'.repeat(64);
const REASON_MAX = 500;
const STRING_MAX = 200;
// Keys never stored in details, whatever a caller passes.
const SENSITIVE_KEY = /pass|token|secret|private|seed|session|cookie|authorization|email|proof|dataurl|base64|signature|apikey|api_key|phone/i;

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

export function entryHash(entry) {
  const { hash, ...rest } = entry;
  return crypto.createHash('sha256').update(canonical(rest)).digest('hex');
}

export function sanitizeDetails(value, depth = 0) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value.slice(0, STRING_MAX);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= 3) return null;
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => sanitizeDetails(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 30)) {
      if (SENSITIVE_KEY.test(k)) continue;
      const clean = sanitizeDetails(v, depth + 1);
      if (clean !== null) out[k] = clean;
    }
    return out;
  }
  return null;
}

function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj)) deepFreeze(v);
  }
  return obj;
}

// Makes loaded entries read-only in memory (application code cannot edit them).
export function freezeAuditLog(state) {
  for (const entry of state.auditLog || []) deepFreeze(entry);
}

/**
 * appendAudit(state, { actor, action, institutionId, target, decision, reason, details })
 *   actor:  { id, role } of whoever acted (null id for the system / anonymous)
 *   target: { type, id } of the affected record
 * Returns the frozen entry. This is the only way entries are created.
 */
export function appendAudit(state, { actor, action, institutionId = null, target = null, decision = null, reason = null, details = null }) {
  if (!action || typeof action !== 'string') throw new Error('Audit entries need an action.');
  state.auditLog ||= [];
  const prev = state.auditLog[state.auditLog.length - 1];
  const entry = {
    id: `aud-${crypto.randomUUID()}`,
    seq: (prev?.seq || 0) + 1,
    at: new Date().toISOString(),
    actor: { id: actor?.id || null, role: actor?.role || 'system' },
    action,
    institutionId: institutionId || null,
    target: target ? { type: String(target.type), id: target.id ? String(target.id) : null } : null,
    decision: decision || null,
    reason: reason ? String(reason).trim().slice(0, REASON_MAX) : null,
    details: sanitizeDetails(details) || {},
    prevHash: prev?.hash || GENESIS_HASH
  };
  entry.hash = entryHash(entry);
  state.auditLog.push(deepFreeze(entry));
  return entry;
}

// Checks every link of the chain. Returns { ok, count, head, problems[] }.
export function verifyAuditChain(entries = []) {
  const problems = [];
  let prevHash = GENESIS_HASH;
  entries.forEach((e, i) => {
    if (e.seq !== i + 1) problems.push({ seq: e.seq, id: e.id, problem: `expected sequence number ${i + 1}` });
    if (e.prevHash !== prevHash) problems.push({ seq: e.seq, id: e.id, problem: 'does not link to the previous entry (an entry was removed, inserted or reordered)' });
    if (entryHash(e) !== e.hash) problems.push({ seq: e.seq, id: e.id, problem: 'contents do not match the stored hash (the entry was changed)' });
    prevHash = e.hash;
  });
  return { ok: problems.length === 0, count: entries.length, head: auditHead(entries), problems: problems.slice(0, 50) };
}

// The value an external anchor (e.g. a future Besu transaction) would record.
export function auditHead(entries = []) {
  const last = entries[entries.length - 1];
  return last ? { seq: last.seq, hash: last.hash, at: last.at } : { seq: 0, hash: GENESIS_HASH, at: null };
}

// Filtered, newest-first view (authorization is the caller's job).
export function queryAudit(entries = [], { action, institutionId, actorId, targetId, since, until, limit = 100, beforeSeq } = {}) {
  const max = Math.min(500, Math.max(1, Number(limit) || 100));
  const out = [];
  for (let i = entries.length - 1; i >= 0 && out.length < max; i--) {
    const e = entries[i];
    if (beforeSeq && e.seq >= Number(beforeSeq)) continue;
    if (action && !(e.action === action || e.action.startsWith(`${action}.`))) continue;
    if (institutionId && e.institutionId !== institutionId) continue;
    if (actorId && e.actor?.id !== actorId) continue;
    if (targetId && e.target?.id !== targetId) continue;
    if (since && e.at < since) continue;
    if (until && e.at > until) continue;
    out.push(e);
  }
  return out;
}
