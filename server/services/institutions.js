// Controlled registry of Malaysian higher-education institutions.
//
// Every approved institution has an internal id, a platform-assigned code
// (IPTA001, IPTS001, …), a name, a category (IPTA = public, IPTS = private) and
// an active flag. Codes come from a per-category counter that only ever goes
// up, and institutions are never deleted (only deactivated), so a code is never
// reused. The codes are TrustTrace's own identifiers, not official government
// codes.
//
// Users and credentials keep their original free-text `university` /
// `issuingOrganization` values; the registry adds an `institutionId` beside
// them. Existing text is matched to the registry by exact name or acronym only
// (no fuzzy guessing); anything that does not match is left unlinked and
// listed for the Platform Operator to resolve.
import crypto from 'crypto';

export const CATEGORIES = ['IPTA', 'IPTS'];

// Initial approved list. The Platform Operator can deactivate any of these and
// approve more through institution requests.
export const SEED_INSTITUTIONS = [
  // Public universities (IPTA)
  ['IPTA', 'Universiti Malaya', 'UM'],
  ['IPTA', 'Universiti Sains Malaysia', 'USM'],
  ['IPTA', 'Universiti Kebangsaan Malaysia', 'UKM'],
  ['IPTA', 'Universiti Putra Malaysia', 'UPM'],
  ['IPTA', 'Universiti Teknologi Malaysia', 'UTM'],
  ['IPTA', 'Universiti Islam Antarabangsa Malaysia', 'UIAM'],
  ['IPTA', 'Universiti Utara Malaysia', 'UUM'],
  ['IPTA', 'Universiti Malaysia Sarawak', 'UNIMAS'],
  ['IPTA', 'Universiti Malaysia Sabah', 'UMS'],
  ['IPTA', 'Universiti Pendidikan Sultan Idris', 'UPSI'],
  ['IPTA', 'Universiti Teknologi MARA', 'UiTM'],
  ['IPTA', 'Universiti Sains Islam Malaysia', 'USIM'],
  ['IPTA', 'Universiti Malaysia Terengganu', 'UMT'],
  ['IPTA', 'Universiti Tun Hussein Onn Malaysia', 'UTHM'],
  ['IPTA', 'Universiti Teknikal Malaysia Melaka', 'UTeM'],
  ['IPTA', 'Universiti Malaysia Pahang Al-Sultan Abdullah', 'UMPSA'],
  ['IPTA', 'Universiti Malaysia Perlis', 'UniMAP'],
  ['IPTA', 'Universiti Sultan Zainal Abidin', 'UniSZA'],
  ['IPTA', 'Universiti Malaysia Kelantan', 'UMK'],
  ['IPTA', 'Universiti Pertahanan Nasional Malaysia', 'UPNM'],
  // Private universities (IPTS)
  ['IPTS', 'Management and Science University', 'MSU'],
  ["IPTS", "Taylor's University", ''],
  ['IPTS', 'Sunway University', ''],
  ['IPTS', 'UCSI University', 'UCSI'],
  ['IPTS', 'Asia Pacific University of Technology & Innovation', 'APU'],
  ['IPTS', 'Multimedia University', 'MMU'],
  ['IPTS', 'Universiti Tenaga Nasional', 'UNITEN'],
  ['IPTS', 'Universiti Teknologi PETRONAS', 'UTP'],
  ['IPTS', 'Universiti Tunku Abdul Rahman', 'UTAR'],
  ['IPTS', 'Universiti Kuala Lumpur', 'UniKL'],
  ['IPTS', 'Monash University Malaysia', ''],
  ['IPTS', 'University of Nottingham Malaysia', ''],
  ['IPTS', 'INTI International University', 'INTI'],
  ['IPTS', 'SEGi University', 'SEGi'],
  ['IPTS', 'HELP University', 'HELP'],
  ['IPTS', 'Heriot-Watt University Malaysia', ''],
  ['IPTS', 'Xiamen University Malaysia', 'XMUM'],
  ['IPTS', 'Curtin University Malaysia', ''],
  ['IPTS', 'Swinburne University of Technology Sarawak', ''],
  ['IPTS', 'Limkokwing University of Creative Technology', '']
];

const NAME_MAX = 160;

export function normalizeName(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function cleanName(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
}

// Accepted spellings: "Name", "ACRONYM", "Name (ACRONYM)", "Name ACRONYM".
function spellingsOf(inst) {
  const name = normalizeName(inst.name);
  const acronym = normalizeName(inst.acronym);
  const out = new Set([name]);
  if (acronym) {
    out.add(acronym);
    out.add(`${name} ${acronym}`);
  }
  for (const alias of inst.aliases || []) out.add(normalizeName(alias));
  return out;
}

export function findInstitution(state, id) {
  return (state.institutions || []).find((i) => i.id === id) || null;
}

// Exact match of free text against active (or any, for migration) institutions.
export function matchInstitution(state, text, { includeInactive = false } = {}) {
  const wanted = normalizeName(text);
  if (!wanted) return null;
  const hits = (state.institutions || []).filter((i) => (includeInactive || i.status === 'active') && spellingsOf(i).has(wanted));
  return hits.length === 1 ? hits[0] : null;
}

// Next unused code for a category. The counter never decreases and every
// existing code (active or not) is skipped, so codes are never reused.
export function allocateInstitutionCode(state, category) {
  if (!CATEGORIES.includes(category)) throw new Error('Choose IPTA or IPTS.');
  state.meta.institutionCodeCounters ||= { IPTA: 0, IPTS: 0 };
  const used = new Set((state.institutions || []).map((i) => i.code));
  let n = Number(state.meta.institutionCodeCounters[category]) || 0;
  let code;
  do {
    n += 1;
    code = `${category}${String(n).padStart(3, '0')}`;
  } while (used.has(code));
  state.meta.institutionCodeCounters[category] = n;
  return code;
}

export function createInstitution(state, { name, acronym = '', category, createdBy = 'system', requestId = null }) {
  const clean = cleanName(name);
  if (!clean) throw new Error('Institution name is required.');
  const duplicate = (state.institutions || []).find((i) => normalizeName(i.name) === normalizeName(clean));
  if (duplicate) {
    const err = new Error(`${duplicate.name} is already in the registry (${duplicate.code}).`);
    err.status = 409;
    throw err;
  }
  const institution = {
    id: `inst-${crypto.randomUUID().slice(0, 12)}`,
    code: allocateInstitutionCode(state, category),
    name: clean,
    acronym: cleanName(acronym).slice(0, 20),
    category,
    status: 'active',
    createdAt: new Date().toISOString(),
    createdBy,
    ...(requestId ? { requestId } : {})
  };
  state.institutions.push(institution);
  return institution;
}

export function publicInstitution(inst) {
  if (!inst) return null;
  return { id: inst.id, code: inst.code, name: inst.name, acronym: inst.acronym || '', category: inst.category, status: inst.status };
}

export function displayName(inst) {
  return inst ? inst.name : '';
}

// ---------------------------------------------------------------------------
// Migration (idempotent; only adds fields — never removes or rewrites text)
// ---------------------------------------------------------------------------
export function ensureInstitutionRegistry(state) {
  let changed = false;
  const now = new Date().toISOString();
  state.meta ||= {};
  if (!Array.isArray(state.institutions)) {
    state.institutions = [];
    changed = true;
  }
  if (!Array.isArray(state.institutionRequests)) {
    state.institutionRequests = [];
    changed = true;
  }
  if (!Array.isArray(state.shareLinks)) {
    state.shareLinks = [];
    changed = true;
  }
  if (!state.meta.institutionCodeCounters) {
    state.meta.institutionCodeCounters = { IPTA: 0, IPTS: 0 };
    changed = true;
  }

  if (!state.meta.institutionsSeededAt) {
    for (const [category, name, acronym] of SEED_INSTITUTIONS) {
      if (!state.institutions.some((i) => normalizeName(i.name) === normalizeName(name))) {
        createInstitution(state, { name, acronym, category, createdBy: 'seed' });
      }
    }
    state.meta.institutionsSeededAt = now;
    changed = true;
  }

  // Link existing users by exact name/acronym match. Text is kept as-is.
  const unmatched = [];
  let linked = 0;
  for (const user of state.users || []) {
    if (user.institutionId || !['student', 'admin'].includes(user.role)) continue;
    const text = user.university;
    if (!String(text || '').trim()) continue;
    const inst = matchInstitution(state, text, { includeInactive: true });
    if (inst) {
      user.institutionId = inst.id;
      linked += 1;
      changed = true;
    } else {
      unmatched.push({ userId: user.id, role: user.role, university: String(text).slice(0, NAME_MAX) });
    }
  }
  // Credentials follow the student they belong to.
  for (const cred of state.credentials || []) {
    if (cred.institutionId) continue;
    const owner = (state.users || []).find((u) => u.id === cred.studentUserId);
    if (owner?.institutionId) {
      cred.institutionId = owner.institutionId;
      changed = true;
    }
  }
  if (linked || !state.meta.institutionMigration) {
    state.meta.institutionMigration = {
      ...(state.meta.institutionMigration || {}),
      lastRunAt: now,
      linkedUsers: (state.meta.institutionMigration?.linkedUsers || 0) + linked,
      unmatched
    };
    changed = true;
  } else if (JSON.stringify(state.meta.institutionMigration.unmatched || []) !== JSON.stringify(unmatched)) {
    state.meta.institutionMigration.unmatched = unmatched;
    changed = true;
  }
  return changed;
}
