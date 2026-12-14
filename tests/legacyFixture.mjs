// TEST-ONLY: recreates credentials signed with the LEGACY shared registrar key
// (pre-Stage 5), so tests can check that such records stay verifiable under
// the legacy rules. The legacy seed is the public development default that is
// in this repository; the server itself has no way to sign with it any more.
import crypto from 'crypto';
import { computeCredentialHash, generateIpfsCid, LEGACY_PUBLIC_KEY_HEX, LEGACY_ISSUER_DID, LEGACY_KEY_ID, ISSUER_NAME } from '../server/crypto/ecdsaEngine.js';

const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const PUBLIC_DEV_SEED = 'TRUSTTRACE-REGISTRAR-SECP256R1-MASTER-KEY-2026';

function legacyPrivateKey() {
  const d = (BigInt('0x' + crypto.createHash('sha256').update(PUBLIC_DEV_SEED).digest('hex')) % (N - 1n)) + 1n;
  const b64 = (hex) => Buffer.from(hex, 'hex').toString('base64url');
  return crypto.createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', d: b64(d.toString(16).padStart(64, '0')), x: b64(LEGACY_PUBLIC_KEY_HEX.slice(2, 66)), y: b64(LEGACY_PUBLIC_KEY_HEX.slice(66)) },
    format: 'jwk'
  });
}

export function signLegacyForTests(claimPayload) {
  const { canonical, sha256Hex, bytes32Hash } = computeCredentialHash(claimPayload);
  const sig = crypto.sign('sha256', Buffer.from(canonical), { key: legacyPrivateKey(), dsaEncoding: 'ieee-p1363' });
  const rHex = sig.subarray(0, 32).toString('hex');
  const sHex = sig.subarray(32).toString('hex');
  const header = Buffer.from(JSON.stringify({ alg: 'ES256', crv: 'secp256r1', kid: LEGACY_KEY_ID })).toString('base64url');
  const proof = {
    type: 'EcdsaSecp256r1Signature2020',
    created: new Date().toISOString(),
    verificationMethod: LEGACY_KEY_ID,
    proofPurpose: 'assertionMethod',
    curve: 'secp256r1',
    hashZ: `0x${sha256Hex}`,
    r: `0x${rHex}`,
    s: `0x${sHex}`,
    jwsSignature: `${header}..${sig.toString('base64url')}`
  };
  const verifiableCredential = {
    '@context': ['https://www.w3.org/ns/credentials/v2', 'https://w3id.org/security/suites/jws-2020/v1'],
    id: claimPayload.id || `urn:uuid:${crypto.randomUUID()}`,
    type: ['VerifiableCredential', 'MicroCredentialBadge', 'SoulboundAchievement'],
    issuer: LEGACY_ISSUER_DID,
    issuerName: ISSUER_NAME,
    issuanceDate: claimPayload.issuanceDate,
    credentialSubject: claimPayload.credentialSubject,
    proof
  };
  return { verifiableCredential, credentialHash: bytes32Hash, sha256Hex, ipfsCid: generateIpfsCid(JSON.stringify(verifiableCredential)), canonical };
}
