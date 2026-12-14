const TOKEN_KEY = 'trusttrace_token';
const REFRESH_KEY = 'trusttrace_refresh_token';
const USER_KEY = 'trusttrace_active_user';
const DEV_KEY = 'trusttrace_developer_token';

function safeGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSet(key, value) {
  try {
    if (value === null || value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // storage unavailable (private mode); session continues in memory
  }
}

let memoryToken = safeGet(TOKEN_KEY);
let refreshToken = safeGet(REFRESH_KEY);

export function getToken() {
  return memoryToken;
}

// Obsolete student "wallet" secrets (removed in Stage 5). The server never
// sends them; an account cached by an older version of the app may still
// hold them in this browser, so they are dropped whenever the user is read or saved.
const WALLET_SECRET_FIELDS = ['privateKeyHex', 'seedPhrase', 'mnemonic', 'recoveryPhrase', 'walletPrivateKey', 'privateKey', 'seedBackup'];
function withoutWalletSecrets(user) {
  if (!user || typeof user !== 'object') return user;
  const clean = { ...user };
  for (const k of WALLET_SECRET_FIELDS) delete clean[k];
  return clean;
}

// Signing out (token = null) also drops the refresh token.
export function setSession(token, user) {
  memoryToken = token || null;
  safeSet(TOKEN_KEY, memoryToken);
  safeSet(USER_KEY, user ? JSON.stringify(withoutWalletSecrets(user)) : null);
  if (!memoryToken) {
    refreshToken = null;
    safeSet(REFRESH_KEY, null);
  }
}

function adoptTokens(token, nextRefresh) {
  memoryToken = token;
  safeSet(TOKEN_KEY, token);
  if (nextRefresh) {
    refreshToken = nextRefresh;
    safeSet(REFRESH_KEY, nextRefresh);
  }
}

export function getSavedUser() {
  try {
    const raw = JSON.parse(safeGet(USER_KEY) || 'null');
    if (raw && WALLET_SECRET_FIELDS.some((k) => k in raw)) safeSet(USER_KEY, JSON.stringify(withoutWalletSecrets(raw)));
    return memoryToken ? withoutWalletSecrets(raw) : null;
  } catch {
    return null;
  }
}

export function clearSession() {
  setSession(null, null);
}

// Sign out here and end the session on the server (its tokens stop working).
export function endSession() {
  const pending = refreshToken;
  const auth = memoryToken;
  clearSession();
  if (!pending && !auth) return;
  fetch('/api/auth/logout', {
    method: 'POST',
    keepalive: true,
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
    body: JSON.stringify({ refreshToken: pending })
  }).catch(() => {});
}

// Developer mode survives sign-out so a presenter can switch demo accounts.
let developerToken = safeGet(DEV_KEY);

export function getDeveloperToken() {
  return developerToken;
}

export function setDeveloperToken(token) {
  developerToken = token || null;
  safeSet(DEV_KEY, developerToken);
  window.dispatchEvent(new CustomEvent('trusttrace:developer-mode', { detail: Boolean(developerToken) }));
}

export function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Could not read that file.'));
    reader.readAsDataURL(file);
  });
}

// ---------------------------------------------------------------------------
// Session refresh. Access tokens last ~2 hours. Before one expires, and after
// any 401 marked SESSION_EXPIRED, the refresh token is exchanged for a new pair
// and the request retried once. If that fails the session is cleared and the
// app shows the sign-in screen with a "Session expired" notice.
// ---------------------------------------------------------------------------
const REFRESH_MARGIN_S = 90;

function tokenExpiry(token) {
  try {
    const body = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(body)).exp || 0;
  } catch {
    return 0;
  }
}

const expiresSoon = (token) => tokenExpiry(token) - REFRESH_MARGIN_S < Date.now() / 1000;

function expireSession(message) {
  if (!memoryToken && !refreshToken) return;
  clearSession();
  window.dispatchEvent(new CustomEvent('trusttrace:session-expired', { detail: { message } }));
}

let refreshing = null;

// true: new tokens in place. false: the session is over. null: server unreachable.
export function refreshSession() {
  refreshing ||= (async () => {
    // Another tab may already have rotated the tokens.
    const stored = safeGet(TOKEN_KEY);
    if (stored && stored !== memoryToken && !expiresSoon(stored)) {
      memoryToken = stored;
      refreshToken = safeGet(REFRESH_KEY);
      return true;
    }
    refreshToken = safeGet(REFRESH_KEY) || refreshToken;
    if (!refreshToken) return false;
    try {
      const res = await fetch('/api/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(developerToken ? { 'x-developer-token': developerToken } : {}) },
        body: JSON.stringify({ refreshToken }),
        signal: AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined
      });
      if (res.status === 401 || res.status === 403) return false;
      if (!res.ok) return null;
      const data = await res.json();
      adoptTokens(data.token, data.refreshToken);
      if (data.user) safeSet(USER_KEY, JSON.stringify(data.user));
      return true;
    } catch {
      return null;
    }
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

// Keep tabs in step: a refresh or sign-out in one tab applies to all of them.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === TOKEN_KEY) {
      const hadSession = Boolean(memoryToken);
      memoryToken = e.newValue;
      if (hadSession && !e.newValue) {
        refreshToken = null;
        window.dispatchEvent(new CustomEvent('trusttrace:session-expired', { detail: { message: 'You signed out in another tab.' } }));
      }
    } else if (e.key === REFRESH_KEY) {
      refreshToken = e.newValue;
    }
  });
}

// Requests never hang silently: a sleeping free-tier server can take ~50 s to
// wake, and a dropped connection otherwise leaves a spinner forever.
const DEFAULT_TIMEOUT_MS = 30000;

export class NetworkError extends Error {
  constructor(message, kind) {
    super(message);
    this.kind = kind; // 'timeout' | 'offline'
    this.offline = true;
  }
}

async function send(path, { timeoutMs = DEFAULT_TIMEOUT_MS, ...options }) {
  const headers = new Headers(options.headers || {});
  if (memoryToken) headers.set('Authorization', `Bearer ${memoryToken}`);
  else headers.delete('Authorization');
  if (developerToken) headers.set('x-developer-token', developerToken);
  if (options.body && typeof options.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  options.signal?.addEventListener?.('abort', () => controller.abort());
  try {
    return await fetch(path, { ...options, headers, signal: controller.signal });
  } catch (err) {
    if (options.signal?.aborted) throw err;
    if (controller.signal.aborted) {
      throw new NetworkError('The server took too long to respond. If it was idle it may be starting up — please try again in a moment.', 'timeout');
    }
    throw new NetworkError(
      typeof navigator !== 'undefined' && navigator.onLine === false
        ? "You're offline. Reconnect and try again."
        : "Can't reach the TrustTrace server. Check that it is running and try again.",
      'offline'
    );
  } finally {
    clearTimeout(timer);
  }
}

async function isSessionExpiry(res) {
  if (res.status !== 401) return false;
  try {
    return (await res.clone().json()).code === 'SESSION_EXPIRED';
  } catch {
    return false;
  }
}

// fetch() wrapper: attaches the session, refreshes it when needed, retries once.
// The retry only follows a 401, which the server sends before doing any work,
// so a retried upload or issue can never be processed twice.
// options.timeoutMs overrides the 30 s default (long-running scans).
export async function apiFetch(path, options = {}) {
  if (memoryToken && refreshToken && expiresSoon(memoryToken) && path !== '/api/auth/refresh') {
    const ok = await refreshSession();
    if (ok === false) expireSession();
  }
  let res = await send(path, options);
  if (memoryToken && (await isSessionExpiry(res))) {
    const ok = await refreshSession();
    if (ok) res = await send(path, options);
    if (ok === false || (ok && (await isSessionExpiry(res)))) expireSession();
  }
  return res;
}

// JSON helper: returns parsed body or throws with the server's message.
export async function apiJson(path, { method = 'GET', body, ...rest } = {}) {
  // Network failures surface as NetworkError with a plain-English message.
  const res = await apiFetch(path, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    ...rest
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    // empty body
  }
  // Every sign-in route (login, register, Google, demo)
  // returns a token pair; keep the refresh token without each screen handling it.
  if (res.ok && data.token && data.refreshToken) adoptTokens(data.token, data.refreshToken);
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

// ---------------------------------------------------------------------------
// Original certificate files (Stage 4). The server checks who may see the
// file and returns a 2-minute viewing grant; the file is then fetched with the
// session and the grant in headers (never in a URL) and shown from memory.
// Returns { meta, blob }.
// ---------------------------------------------------------------------------
export async function fetchOriginal(credentialId) {
  const meta = await apiJson(`/api/credentials/${encodeURIComponent(credentialId)}/original`);
  const res = await apiFetch(meta.access.contentPath, { headers: { 'X-Original-Grant': meta.access.grant }, timeoutMs: 60000, cache: 'no-store' });
  if (!res.ok) {
    let data = {};
    try {
      data = await res.json();
    } catch {
      // not JSON
    }
    const err = new Error(data.error || `Could not open the original (${res.status}).`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  const bytes = await res.blob();
  return { meta, blob: new Blob([bytes], { type: meta.original.mimeType }) };
}

export function setOriginalSharing(credentialId, shared) {
  return apiJson(`/api/credentials/${encodeURIComponent(credentialId)}/original/sharing`, { method: 'PATCH', body: { shared } });
}
