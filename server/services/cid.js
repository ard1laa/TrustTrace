// IPFS content identifiers (Stage 6).
//
// Accepted:
//   CIDv0  base58btc "Qm…" — a sha2-256 multihash (0x12 0x20 + 32 bytes)
//   CIDv1  multibase base32 lower-case "b…" — version 1, codec raw (0x55) or
//          dag-pb (0x70), sha2-256 multihash
// Anything else (other bases, hash functions, codecs, lengths) is rejected.
import crypto from 'crypto';

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
export const CODEC_RAW = 0x55;
export const CODEC_DAG_PB = 0x70;
const SHA2_256 = 0x12;

function base58Decode(text) {
  let n = 0n;
  for (const ch of text) {
    const v = B58.indexOf(ch);
    if (v < 0) return null;
    n = n * 58n + BigInt(v);
  }
  const bytes = [];
  while (n > 0n) {
    bytes.unshift(Number(n % 256n));
    n /= 256n;
  }
  for (const ch of text) {
    if (ch !== '1') break;
    bytes.unshift(0);
  }
  return Buffer.from(bytes);
}

function base32Decode(text) {
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of text) {
    const v = B32.indexOf(ch);
    if (v < 0) return null;
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  // Leftover bits must be zero padding.
  if (bits >= 5 || (value & ((1 << bits) - 1)) !== 0) return null;
  return Buffer.from(out);
}

function base32Encode(bytes) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function readVarint(buf, at) {
  let result = 0;
  let shift = 0;
  for (let i = at; i < buf.length && i < at + 4; i++) {
    result |= (buf[i] & 0x7f) << shift;
    if (!(buf[i] & 0x80)) return { value: result, next: i + 1 };
    shift += 7;
  }
  return null;
}

/** Parses a CID. Returns { version, codec, digestHex } or null if it isn't an accepted CID. */
export function parseCid(text) {
  const cid = String(text || '').trim();
  if (/^Qm[1-9A-HJ-NP-Za-km-z]{44}$/.test(cid)) {
    const bytes = base58Decode(cid);
    if (!bytes || bytes.length !== 34 || bytes[0] !== SHA2_256 || bytes[1] !== 32) return null;
    return { version: 0, codec: CODEC_DAG_PB, digestHex: bytes.subarray(2).toString('hex') };
  }
  if (/^b[a-z2-7]{50,120}$/.test(cid)) {
    const bytes = base32Decode(cid.slice(1));
    if (!bytes) return null;
    const version = readVarint(bytes, 0);
    if (!version || version.value !== 1) return null;
    const codec = readVarint(bytes, version.next);
    if (!codec || ![CODEC_RAW, CODEC_DAG_PB].includes(codec.value)) return null;
    const hashCode = readVarint(bytes, codec.next);
    const length = hashCode && readVarint(bytes, hashCode.next);
    if (!hashCode || hashCode.value !== SHA2_256 || !length || length.value !== 32 || bytes.length !== length.next + 32) return null;
    return { version: 1, codec: codec.value, digestHex: bytes.subarray(length.next).toString('hex') };
  }
  return null;
}

export const isValidCid = (text) => parseCid(text) !== null;

/** CIDv1 (raw codec, sha2-256) of some bytes — what a single-block raw upload gets. */
export function rawCidFor(bytes) {
  const digest = crypto.createHash('sha256').update(bytes).digest();
  return `b${base32Encode(Buffer.concat([Buffer.from([0x01, CODEC_RAW, SHA2_256, 32]), digest]))}`;
}
