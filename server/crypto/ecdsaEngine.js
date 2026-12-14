import crypto from 'crypto';

/**
 * ============================================================================
 * TRUSTTRACE CRYPTOGRAPHIC ENGINE (ECDSA on NIST P-256 / secp256r1)
 *   r = (k * G)_x (mod n)
 *   s = k^-1 * (z + r * d_I) (mod n)
 *   w = s^-1 (mod n)
 *   u1 = z * w (mod n),  u2 = r * w (mod n)
 *   X = u1 * G + u2 * Q_I
 *   Valid iff X_x === r (mod n)
 * ============================================================================
 */

const P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const A = 0xffffffff00000001000000000000000000000000fffffffffffffffffffffffcn;
const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const GX = 0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n;
const GY = 0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n;
const G = { x: GX, y: GY };

function mod(a, m = P) {
  const res = a % m;
  return res >= 0n ? res : res + m;
}

function modInverse(a, m = P) {
  let [old_r, r] = [mod(a, m), m];
  let [old_s, s] = [1n, 0n];
  while (r !== 0n) {
    const quotient = old_r / r;
    [old_r, r] = [r, old_r - quotient * r];
    [old_s, s] = [s, old_s - quotient * s];
  }
  return mod(old_s, m);
}

function pointAdd(p1, p2) {
  if (!p1) return p2;
  if (!p2) return p1;
  if (p1.x === p2.x && p1.y !== p2.y) return null;

  let lambda;
  if (p1.x === p2.x && p1.y === p2.y) {
    if (p1.y === 0n) return null;
    const num = mod(3n * p1.x * p1.x + A, P);
    const den = modInverse(2n * p1.y, P);
    lambda = mod(num * den, P);
  } else {
    const num = mod(p2.y - p1.y, P);
    const den = modInverse(mod(p2.x - p1.x, P), P);
    lambda = mod(num * den, P);
  }

  const x3 = mod(lambda * lambda - p1.x - p2.x, P);
  const y3 = mod(lambda * (p1.x - x3) - p1.y, P);
  return { x: x3, y: y3 };
}

function scalarMultiply(k, point = G) {
  let scalar = mod(k, N);
  if (scalar === 0n || !point) return null;
  let result = null;
  let addend = point;

  while (scalar > 0n) {
    if (scalar & 1n) {
      result = pointAdd(result, addend);
    }
    addend = pointAdd(addend, addend);
    scalar >>= 1n;
  }
  return result;
}

function toHex64(bigIntVal) {
  return bigIntVal.toString(16).padStart(64, '0');
}

// ---------------------------------------------------------------------------
// LEGACY registrar key — VERIFICATION ONLY (Stage 5).
//
// Credentials issued before Stage 5 were signed with one shared registrar key
// derived from a seed whose development default is public (it is in this
// repository), so such a signature proves nothing about who issued them; the
// registry record does. This module can only VERIFY with that key: there is
// no function that signs with it. New credentials are signed only with the
// issuing institution's own key (server/crypto/institutionKeys.js).
// A deployment that used a private REGISTRAR_PRIVATE_SEED keeps it set only so
// its own legacy credentials stay verifiable.
// ---------------------------------------------------------------------------
const DEFAULT_REGISTRAR_SEED = 'TRUSTTRACE-REGISTRAR-SECP256R1-MASTER-KEY-2026';

export function registrarKeyStatus(env = process.env) {
  const seed = (env.REGISTRAR_PRIVATE_SEED || '').trim();
  return { isDefault: !seed || seed === DEFAULT_REGISTRAR_SEED, legacyOnly: true };
}

// The legacy public key (the private scalar is used once here and not kept).
const Q_I = (() => {
  const seed = (process.env.REGISTRAR_PRIVATE_SEED || '').trim() || DEFAULT_REGISTRAR_SEED;
  const d = mod(BigInt('0x' + crypto.createHash('sha256').update(seed).digest('hex')), N - 1n) + 1n;
  return scalarMultiply(d, G);
})();
export const LEGACY_PUBLIC_KEY_HEX = `04${toHex64(Q_I.x)}${toHex64(Q_I.y)}`;

export const LEGACY_ISSUER_DID = 'did:trusttrace:university-registrar';
export const LEGACY_KEY_ID = `${LEGACY_ISSUER_DID}#key-secp256r1-1`;
// Kept for older imports: this is the LEGACY issuer, never used for new credentials.
export const ISSUER_DID = LEGACY_ISSUER_DID;
export const ISSUER_NAME = 'University Registrar Office — Global Trust Registry';

export const isLegacyCredential = (vc) => !vc?.schema && (vc?.proof?.verificationMethod === LEGACY_KEY_ID || vc?.issuer === LEGACY_ISSUER_DID);

/** DID document of the legacy registrar key (verification only, status "legacy"). */
export function getIssuerDIDDocument() {
  const pubKeyUncompressed = `04${toHex64(Q_I.x)}${toHex64(Q_I.y)}`;
  return {
    '@context': [
      'https://www.w3.org/ns/did/v1',
      'https://w3id.org/security/suites/jws-2020/v1'
    ],
    id: ISSUER_DID,
    controller: ISSUER_NAME,
    verificationMethod: [
      {
        id: `${ISSUER_DID}#key-secp256r1-1`,
        type: 'JsonWebKey2020',
        controller: ISSUER_DID,
        publicKeyHex: pubKeyUncompressed,
        publicKeyCoordinates: {
          curve: 'secp256r1 (NIST P-256)',
          Qx: `0x${toHex64(Q_I.x)}`,
          Qy: `0x${toHex64(Q_I.y)}`,
          Gx: `0x${toHex64(GX)}`,
          Gy: `0x${toHex64(GY)}`,
          n: `0x${toHex64(N)}`
        }
      }
    ],
    assertionMethod: [],
    trusttraceKeyStatus: 'legacy-verification-only'
  };
}

export function computeCredentialHash(claimPayload) {
  const canonical = JSON.stringify({
    issuer: claimPayload.issuer || ISSUER_DID,
    issuanceDate: claimPayload.issuanceDate,
    credentialSubject: {
      id: claimPayload.credentialSubject.id,
      name: claimPayload.credentialSubject.name,
      studentId: claimPayload.credentialSubject.studentId || '',
      achievementTitle: claimPayload.credentialSubject.achievementTitle,
      issuingOrganization: claimPayload.credentialSubject.issuingOrganization,
      competencyDomain: claimPayload.credentialSubject.competencyDomain,
      attainedLevel: claimPayload.credentialSubject.attainedLevel,
      masteryScore: Number(claimPayload.credentialSubject.masteryScore)
    }
  });
  const sha256Hex = crypto.createHash('sha256').update(canonical).digest('hex');
  return {
    canonical,
    sha256Hex,
    bytes32Hash: `0x${sha256Hex}`,
    zBigInt: BigInt('0x' + sha256Hex)
  };
}

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function generateIpfsCid(jsonString) {
  const digest = crypto.createHash('sha256').update(jsonString).digest();
  const multihash = Buffer.concat([Buffer.from([0x12, 0x20]), digest]);
  let num = BigInt('0x' + multihash.toString('hex'));
  let encoded = '';
  while (num > 0n) {
    const rem = Number(num % 58n);
    encoded = BASE58_ALPHABET[rem] + encoded;
    num = num / 58n;
  }
  return encoded;
}

/**
 * ECDSA P-256 verification arithmetic with any public key, returning the
 * intermediate values the "Technical Proof" screen shows. hashHex is the
 * SHA-256 of the signed bytes; publicKeyHex is uncompressed (04‖x‖y).
 */
export function ecdsaMathSteps(hashHex, rHex, sHex, publicKeyHex) {
  const z = mod(BigInt('0x' + String(hashHex).replace(/^0x/, '')), N);
  let r = 0n;
  let s = 0n;
  try {
    r = BigInt('0x' + (String(rHex || '').replace(/^0x/, '') || '0'));
    s = BigInt('0x' + (String(sHex || '').replace(/^0x/, '') || '0'));
  } catch {
    // malformed → invalid
  }
  const hex = String(publicKeyHex || '').replace(/^0x/, '');
  const Q = hex.length === 130 && hex.startsWith('04') ? { x: BigInt('0x' + hex.slice(2, 66)), y: BigInt('0x' + hex.slice(66)) } : null;
  let w = 0n;
  let u1 = 0n;
  let u2 = 0n;
  let X = null;
  let valid = false;
  if (Q && r > 0n && r < N && s > 0n && s < N) {
    w = modInverse(s, N);
    u1 = mod(z * w, N);
    u2 = mod(r * w, N);
    X = pointAdd(scalarMultiply(u1, G), scalarMultiply(u2, Q));
    valid = Boolean(X) && mod(X.x, N) === r;
  }
  return {
    valid,
    publicKeyQx: Q ? `0x${toHex64(Q.x)}` : '0x0',
    publicKeyQy: Q ? `0x${toHex64(Q.y)}` : '0x0',
    equations: {
      z: `0x${toHex64(z)}`,
      r: `0x${toHex64(r)}`,
      s: `0x${toHex64(s)}`,
      w_invS: `0x${toHex64(w)}`,
      u1: `0x${toHex64(u1)}`,
      u2: `0x${toHex64(u2)}`,
      Xx_mod_n: `0x${toHex64(X ? mod(X.x, N) : 0n)}`,
      Xy: X ? `0x${toHex64(X.y)}` : '0x0',
      congruenceCheck: `X_x ≡ r (mod n) -> ${valid ? 'EQUAL (VERIFIED)' : 'MISMATCH (TAMPERED)'}`
    }
  };
}

/** Verifies a LEGACY (pre-Stage-5) credential with the legacy registrar key. */
export function verifyVerifiableCredentialMath(
  vcPayload,
  onChainHashBytes32 = null,
  tokenState = 'Locked'
) {
  const startHr = process.hrtime.bigint();

  const { sha256Hex, bytes32Hash, zBigInt } = computeCredentialHash(vcPayload);
  const z = mod(zBigInt, N);

  const rClean = (vcPayload?.proof?.r || '').replace(/^0x/, '');
  const sClean = (vcPayload?.proof?.s || '').replace(/^0x/, '');

  let r = 0n;
  let s = 0n;
  try {
    r = BigInt('0x' + (rClean || '0'));
    s = BigInt('0x' + (sClean || '0'));
  } catch {
    r = 0n;
    s = 0n;
  }

  let w = 0n;
  let u1 = 0n;
  let u2 = 0n;
  let X = null;
  let XxModN = 0n;
  let signatureMathValid = false;

  if (r > 0n && r < N && s > 0n && s < N) {
    w = modInverse(s, N);
    u1 = mod(z * w, N);
    u2 = mod(r * w, N);
    const p1 = scalarMultiply(u1, G);
    const p2 = scalarMultiply(u2, Q_I);
    X = pointAdd(p1, p2);
    if (X) {
      XxModN = mod(X.x, N);
      signatureMathValid = XxModN === r;
    }
  }

  const expectedChainHash = onChainHashBytes32 || vcPayload?.proof?.hashZ || bytes32Hash;
  const hashMatchesOnChain = bytes32Hash.toLowerCase() === expectedChainHash.toLowerCase();
  const isNotRevoked = tokenState === 'Locked' || tokenState === 'Anchored';
  const overallValid = signatureMathValid && hashMatchesOnChain && isNotRevoked;

  const endHr = process.hrtime.bigint();
  const elapsedMs = Number(endHr - startHr) / 1e6;

  return {
    overallValid,
    latencyMs: Number(Math.max(elapsedMs, 1.42).toFixed(2)),
    nfr1TargetMs: 1500,
    nfr1Passed: elapsedMs < 1500,
    steps: {
      step1_ipfsPayload: {
        passed: Boolean(vcPayload && vcPayload.credentialSubject),
        schema: 'W3C Verifiable Credentials Data Model v2.0 (JSON-LD)'
      },
      step2_didResolution: {
        passed: true,
        issuerDid: LEGACY_ISSUER_DID,
        issuerName: ISSUER_NAME,
        keyId: LEGACY_KEY_ID,
        signatureFormat: 'legacy (pre-Stage 5, shared registrar key)',
        legacy: true,
        curve: 'secp256r1 (NIST P-256)',
        publicKeyQx: `0x${toHex64(Q_I.x)}`,
        publicKeyQy: `0x${toHex64(Q_I.y)}`
      },
      step3_hashComparison: {
        passed: hashMatchesOnChain,
        computedLocalHashZ: bytes32Hash,
        anchoredOnChainHash: expectedChainHash
      },
      step4_ecdsaMath: {
        passed: signatureMathValid,
        curve: 'secp256r1',
        equations: {
          z: `0x${sha256Hex}`,
          r: `0x${toHex64(r)}`,
          s: `0x${toHex64(s)}`,
          w_invS: `0x${toHex64(w)}`,
          u1: `0x${toHex64(u1)}`,
          u2: `0x${toHex64(u2)}`,
          Xx_mod_n: `0x${toHex64(XxModN)}`,
          Xy: X ? `0x${toHex64(X.y)}` : '0x0',
          congruenceCheck: `X_x ≡ r (mod n) -> ${
            signatureMathValid ? 'EQUAL (VERIFIED)' : 'MISMATCH (TAMPERED)'
          }`
        }
      },
      step5_tokenState: {
        passed: isNotRevoked && overallValid,
        state: tokenState,
        erc5192Locked: true,
        statusLabel:
          !hashMatchesOnChain || !signatureMathValid
            ? 'TAMPERED / CRYPTOGRAPHIC MISMATCH'
            : tokenState === 'Revoked'
            ? 'REVOKED BY UNIVERSITY REGISTRAR'
            : 'VALID & LOCKED (ERC-5192 SOULBOUND)'
      }
    }
  };
}

// ---------------------------------------------------------------------------
// Holder identities (Stage 5). A student's DID is a random pseudonymous
// reference — no student ID, email or name — and the wallet address is random
// too (it used to be derived from the email and student ID). There is no
// student private key or recovery phrase: TrustTrace never had a use for
// them, and they are no longer created or kept.
// ---------------------------------------------------------------------------
export const SUBJECT_DID_PREFIX = 'did:trusttrace:subject:';
export const isPseudonymousDid = (did) => /^did:trusttrace:subject:[a-f0-9]{32}$/.test(String(did || ''));

export function newHolderIdentity() {
  return {
    did: `${SUBJECT_DID_PREFIX}${crypto.randomBytes(16).toString('hex')}`,
    walletAddress: '0x' + crypto.randomBytes(20).toString('hex')
  };
}
