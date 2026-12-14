// The two TrustTrace QR codes (same formats in flutter_app/lib/core/portfolio_qr.dart).
//
// "Quick scan" (simple): a short link, <origin>/v/<code>. Any phone camera
// opens it in the browser; the page fetches the signed credentials the student
// chose to share and checks every signature and the live registry status.
// Sparse (version 3–4) codes scan instantly from across a booth.
//
// "Offline QR" (complicated): the signed Credential v2 data itself, in the URL
// fragment: <origin>/verify#tt2=<base64url(JSON)>. The browser checks the
// institution's signature on the device — no server needed — and, when it is
// online, additionally asks the live registry whether each credential is
// still valid. The fragment is never sent to a server. It contains no name,
// student ID, email or file — only what the credential signs (with its
// pseudonymous subject reference).
import { compactCredentialV2, isCredentialV2, OFFLINE_QR_RE, OFFLINE_QR_MAX_URL } from '../../shared/credentialV2.js';

// Booth mode: a QR made on the Mac's own browser (http://localhost) would send
// a guest's phone to ITS localhost. When the demo server reports its current
// Wi-Fi address, QR codes use that instead (refreshed as the network changes).
let boothOrigin = null;
const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i;
export function qrOrigin() {
  if (typeof window === 'undefined') return '';
  return boothOrigin && LOOPBACK.test(window.location.hostname) ? boothOrigin : window.location.origin;
}

/** Asks the server for its Wi-Fi address (booth mode only); safe to call often. */
export async function refreshQrOrigin() {
  try {
    const res = await fetch('/api/network', { cache: 'no-store' });
    const info = res.ok ? await res.json() : null;
    boothOrigin = info?.lan && info.preferred ? info.preferred : null;
  } catch {
    // keep the last known address
  }
  return qrOrigin();
}

export function shareLink(code, origin = qrOrigin()) {
  return code ? `${origin}/v/${code}` : '';
}

export function extractShareCode(text) {
  const m = String(text || '').match(/(?:\/v\/|^trusttrace:v:)([0-9a-z]{8})(?:[/?#]|$)/i);
  return m ? m[1].toLowerCase() : null;
}

function b64urlEncode(bytes) {
  let bin = '';
  bytes.forEach((b) => (bin += String.fromCharCode(b)));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str) {
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

const offlineUrl = (payload, origin) => `${origin}/verify#tt2=${b64urlEncode(new TextEncoder().encode(JSON.stringify(payload)))}`;

// Credentials that can go into an Offline QR: issued, shared, Credential v2.
export const offlineEligible = (credentials) =>
  credentials.filter((c) => c.isPublic !== false && c.state === 'Locked' && !c.supersededBy && isCredentialV2(c.verifiableCredential));

/**
 * Builds the Offline QR link for one or more credentials (most recent first),
 * keeping as many as fit a phone-scannable code. Returns { url, count, total }.
 */
export function buildOfflineQr(credentials, origin = qrOrigin()) {
  const eligible = offlineEligible(credentials).sort((a, b) => String(b.issuanceDate).localeCompare(String(a.issuanceDate)));
  const chosen = [];
  let url = '';
  for (const cred of eligible) {
    const next = offlineUrl({ v: 2, x: new Date().toISOString(), c: [...chosen, compactCredentialV2(cred.verifiableCredential)] }, origin);
    if (chosen.length && next.length > OFFLINE_QR_MAX_URL) break;
    chosen.push(compactCredentialV2(cred.verifiableCredential));
    url = next;
  }
  return { url, count: chosen.length, total: eligible.length };
}

/** The Offline QR payload in a scanned text or URL, or null. */
export function decodeOfflineQr(text) {
  const match = String(text || '').match(OFFLINE_QR_RE);
  if (!match) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(match[1])));
    return payload?.v === 2 && Array.isArray(payload.c) && payload.c.length > 0 && payload.c.length <= 10 ? payload : null;
  } catch {
    return null;
  }
}

/** True for the retired first-generation offline QR (#tt1=), which is not accepted. */
export const isRetiredOfflineQr = (text) => /[#&?]tt1=/.test(String(text || ''));
