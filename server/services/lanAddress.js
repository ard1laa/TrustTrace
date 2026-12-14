// Booth (LAN) mode for the isolated demo: other devices on the same Wi-Fi or
// hotspot reach this computer by its current network address.
//
// The address is read from the operating system on every call, never cached
// and never taken from a request's Host header, so it follows the Mac when it
// switches between home Wi-Fi, campus Wi-Fi and a phone hotspot without a
// restart. Active only when the demo launcher sets TRUSTTRACE_DEMO_LAN=true,
// and never in production.
import fs from 'node:fs';
import os from 'node:os';

const PRIVATE_V4 = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;
// Wi-Fi/Ethernet/USB-tethering ports first, then Internet Sharing bridges.
// VPN tunnels (utun), AirDrop (awdl/llw) and loopback are never offered.
const rank = (name) => (name === 'en0' ? 0 : /^en\d+$/.test(name) ? 1 : /^bridge\d+$/.test(name) ? 2 : 9);

export function lanModeEnabled(env = process.env) {
  return env.TRUSTTRACE_DEMO_LAN === 'true' && String(env.NODE_ENV || '').toLowerCase() !== 'production';
}

/** Current private IPv4 addresses, best first. */
export function lanAddresses(interfaces = os.networkInterfaces()) {
  const found = [];
  for (const [name, list] of Object.entries(interfaces || {})) {
    if (rank(name) === 9) continue;
    for (const a of list || []) {
      const v4 = a.family === 'IPv4' || a.family === 4;
      if (v4 && !a.internal && PRIVATE_V4.test(a.address)) found.push({ name, address: a.address });
    }
  }
  return found.sort((x, y) => rank(x.name) - rank(y.name)).map((f) => f.address);
}

function cleanHostName(raw) {
  const name = String(raw || '').trim().replace(/\.local$/i, '');
  return /^[A-Za-z0-9-]{1,63}$/.test(name) ? `${name}.local` : null;
}

// Public mode (booth --public): the temporary Cloudflare Quick Tunnel address,
// written by the demo launcher while the tunnel runs and removed when it stops.
const TUNNEL_URL_RE = /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/;
export function publicTunnelUrl(env = process.env) {
  const file = String(env.TRUSTTRACE_DEMO_PUBLIC_URL_FILE || '').trim();
  if (!file) return null;
  try {
    const url = fs.readFileSync(file, 'utf8').trim();
    return TUNNEL_URL_RE.test(url) ? url : null;
  } catch {
    return null;
  }
}

/**
 * { lan: false } outside booth mode; otherwise the addresses other devices
 * can use right now: `preferred` (the public link when one runs, else the
 * Wi-Fi IP link), `public` (booth --public only), `name` (the Bonjour name,
 * e.g. http://my-mac.local:3101 — the same on every network, Apple devices)
 * and `urls` (the Wi-Fi IP links).
 */
export function lanInfo(env = process.env, interfaces) {
  if (!lanModeEnabled(env)) return { lan: false };
  const port = Number(env.PORT) || 3001;
  const urls = lanAddresses(interfaces).map((ip) => `http://${ip}:${port}`);
  const host = cleanHostName(env.TRUSTTRACE_DEMO_LAN_NAME);
  const publicUrl = publicTunnelUrl(env);
  return {
    lan: true,
    port,
    // Public address first: it opens on any phone, on any internet.
    preferred: publicUrl || urls[0] || null,
    public: publicUrl,
    name: host ? `http://${host}:${port}` : null,
    urls,
    connected: urls.length > 0
  };
}
