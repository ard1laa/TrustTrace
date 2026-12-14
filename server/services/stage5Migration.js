// Stage 5 migration (run on a verified COPY; see scripts/migrate-stage5.mjs
// and docs/STAGE5.md §7). Pure functions over a state object.
//
//   1. Wallet secret cleanup: removes obsolete student "wallet" private keys
//      and recovery phrases from user records (they were derived from the email
//      and student ID, never used for anything legitimate, and are not
//      institutional signing keys).
//   2. Identifier migration: DIDs that embed a student ID / company ID (or the
//      old registrar DID) are replaced by random pseudonymous DIDs; wallet
//      addresses derived from email + student ID by random ones. The old values
//      are kept on the record (legacyDids / legacyWalletAddresses) so staff can
//      still associate historical records — never shown publicly.
//   3. Legacy credentials are NOT changed: they stay verifiable under the
//      legacy rules (registry-bound, labelled legacy).
//   4. Optional (--reissue, test copies only): every issued legacy credential
//      gets a new Credential v2 record signed by its institution's key, with a
//      fresh pseudonymous subject reference. The legacy record is kept and only
//      gains supersededBy / supersededAt.
import crypto from 'crypto';
import { isPseudonymousDid, newHolderIdentity, isLegacyCredential, verifyVerifiableCredentialMath } from '../crypto/ecdsaEngine.js';
import { signCredentialV2, verifyCredentialV2Signature, syncInstitutionKeys } from '../crypto/credentialV2.js';
import { appendAudit } from './audit.js';

export const MIGRATION_ID = 'stage5-keys-dids-wallets-v1';
export const WALLET_SECRET_FIELDS = ['privateKeyHex', 'seedPhrase', 'mnemonic', 'recoveryPhrase', 'walletPrivateKey', 'privateKey', 'seedBackup'];

/** Every place a wallet secret field appears anywhere in the state (path list). */
export function findWalletSecrets(value, at = '$', out = []) {
  if (Array.isArray(value)) value.forEach((v, i) => findWalletSecrets(v, `${at}[${i}]`, out));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (WALLET_SECRET_FIELDS.includes(k)) out.push(`${at}.${k}`);
      findWalletSecrets(v, `${at}.${k}`, out);
    }
  }
  return out;
}

// What must not change: people, their links, and every existing credential's
// content, hash and signature.
export function integritySnapshot(state) {
  return {
    users: (state.users || []).map((u) => ({ id: u.id, role: u.role, email: u.email || null, institutionId: u.institutionId || null, studentId: u.studentId || null })),
    credentials: (state.credentials || []).map((c) => ({
      id: c.id,
      studentUserId: c.studentUserId,
      institutionId: c.institutionId || null,
      state: c.state,
      credentialHash: c.credentialHash || null,
      vc: JSON.stringify(c.verifiableCredential || null)
    }))
  };
}

function checkLegacy(cred) {
  const v = verifyVerifiableCredentialMath(cred.verifiableCredential, cred.credentialHash || '0x-missing', cred.state);
  return { id: cred.id, signatureValid: v.steps.step4_ecdsaMath.passed, registryHashMatches: v.steps.step3_hashComparison.passed, state: cred.state };
}

/**
 * Applies the migration to `state` in place. `ring` is required only for
 * `reissue`. Returns a report; nothing is written to disk here.
 */
export function applyStage5Migration(state, { ring = null, reissue = false, initKeys = false } = {}) {
  const before = integritySnapshot(state);
  const report = { migrationId: MIGRATION_ID, walletSecretsRemoved: 0, usersWithSecrets: 0, didsReplaced: 0, walletAddressesReplaced: 0, legacyCredentials: [], reissued: [], skipped: [], keysInitialized: [], problems: [] };

  // 1. Wallet secrets.
  for (const u of state.users || []) {
    const present = WALLET_SECRET_FIELDS.filter((f) => f in u);
    if (present.length) report.usersWithSecrets += 1;
    for (const f of present) {
      delete u[f];
      report.walletSecretsRemoved += 1;
    }
  }

  // 2. Identifiers. (Only students' and staff's own DIDs; the issuing key
  // DIDs live in the keyring and on institutions.)
  const used = new Set((state.users || []).map((u) => u.did).filter(Boolean));
  for (const u of state.users || []) {
    if (u.did && !isPseudonymousDid(u.did)) {
      let id = newHolderIdentity();
      while (used.has(id.did)) id = newHolderIdentity();
      u.legacyDids = [...new Set([...(u.legacyDids || []), u.did])];
      u.did = id.did;
      used.add(id.did);
      report.didsReplaced += 1;
      if (u.walletAddress) {
        u.legacyWalletAddresses = [...new Set([...(u.legacyWalletAddresses || []), u.walletAddress])];
        report.walletAddressesReplaced += 1;
      }
      u.walletAddress = id.walletAddress;
    }
  }

  // 3. Legacy credentials: checked, not changed.
  const legacy = (state.credentials || []).filter((c) => c.verifiableCredential && isLegacyCredential(c.verifiableCredential));
  report.legacyCredentials = legacy.map(checkLegacy);

  // 4. Optional reissue as Credential v2.
  if (reissue) {
    if (!ring?.available) {
      report.problems.push('Reissue needs the institution keyring (KEYRING_ENCRYPTION_KEY).');
    } else {
      for (const old of legacy) {
        if (old.supersededBy) continue;
        if (!['Locked', 'Anchored'].includes(old.state)) {
          report.skipped.push({ id: old.id, reason: `state ${old.state}` });
          continue;
        }
        const student = (state.users || []).find((u) => u.id === old.studentUserId);
        const institutionId = old.institutionId || student?.institutionId || null;
        const institution = (state.institutions || []).find((i) => i.id === institutionId);
        if (!institution) {
          report.skipped.push({ id: old.id, reason: 'no registered institution to sign it' });
          continue;
        }
        // Stage 9B: signing never creates a key. With --init-keys the operator
        // running this command sets up a missing key on purpose (audited).
        if (!ring.activeEntry(institution.id)) {
          if (!initKeys) {
            report.skipped.push({ id: old.id, reason: 'the institution has no signing key yet (set it up first, or pass --init-keys)' });
            continue;
          }
          const entry = ring.initializeKey(institution);
          syncInstitutionKeys(state, ring);
          appendAudit(state, { actor: { id: 'cli:migrate-stage5', role: 'operator-cli' }, action: 'institution_key.initialized', institutionId: institution.id, target: { type: 'signing_key', id: entry.keyId }, reason: 'Stage 5 migration reissue (--init-keys)', details: { issuerDid: entry.issuerDid, version: entry.version } });
          report.keysInitialized.push(entry.keyId);
        }
        const id = `vc-${crypto.randomUUID().slice(0, 8)}`;
        const subjectRef = newHolderIdentity().did;
        const signed = signCredentialV2(state, institution, {
          credentialId: id,
          subjectDid: subjectRef,
          issuanceDate: old.issuanceDate,
          achievement: {
            title: old.achievementTitle,
            category: old.achievementType || 'Other',
            issuingOrganization: old.issuingOrganization,
            competencyDomain: old.competencyDomain,
            attainedLevel: old.attainedLevel || 'Advanced',
            masteryScore: old.masteryScore,
            result: old.requiresScoring ? old.achievementResult : null,
            description: old.description
          },
          eventOrganiser: old.eventOrganiser || null
        }, ring);
        const now = new Date().toISOString();
        const fresh = {
          ...structuredClone(old),
          id,
          institutionId,
          studentDid: student?.did || old.studentDid,
          holderAddress: student?.walletAddress || old.holderAddress,
          subjectRef,
          signatureVersion: 2,
          issuerDid: signed.issuerDid,
          issuerInstitutionId: institution.id,
          signingKeyId: signed.keyId,
          credentialHash: signed.credentialHash,
          ipfsCid: signed.ipfsCid,
          verifiableCredential: signed.verifiableCredential,
          reissuedFrom: old.id,
          reissuedAt: now,
          createdAt: now
        };
        delete fresh.shareCode;
        delete fresh.supersededBy;
        delete fresh.original; // the original file stays attached to the legacy record
        state.credentials.push(fresh);
        old.supersededBy = id;
        old.supersededAt = now;
        report.reissued.push({ from: old.id, to: id, keyId: signed.keyId, institutionId: institution.id, studentUserId: old.studentUserId });
      }
    }
  }

  // Checks before anything may be written.
  const after = integritySnapshot(state);
  const afterById = new Map(after.credentials.map((c) => [c.id, c]));
  for (const b of before.credentials) {
    const a = afterById.get(b.id);
    if (!a) report.problems.push(`credential ${b.id} missing`);
    else if (JSON.stringify(a) !== JSON.stringify(b)) report.problems.push(`credential ${b.id} changed`);
  }
  if (JSON.stringify(before.users) !== JSON.stringify(after.users)) report.problems.push('user identities or institution links changed');
  for (const r of report.reissued) {
    const fresh = state.credentials.find((c) => c.id === r.to);
    const check = verifyCredentialV2Signature(fresh.verifiableCredential, state, ring);
    if (!check.valid || check.hash !== fresh.credentialHash) report.problems.push(`reissued ${r.to} does not verify`);
    const old = state.credentials.find((c) => c.id === r.from);
    if (fresh.studentUserId !== old.studentUserId) report.problems.push(`reissued ${r.to} lost its student`);
  }
  const leftovers = findWalletSecrets(state.users);
  if (leftovers.length) report.problems.push(`wallet secrets remain: ${leftovers.length}`);
  report.remainingWalletSecrets = leftovers.length;
  state.meta ||= {};
  state.meta.stage5Migration = { id: MIGRATION_ID, appliedAt: new Date().toISOString(), reissued: report.reissued.length };
  report.ok = report.problems.length === 0;
  return report;
}
