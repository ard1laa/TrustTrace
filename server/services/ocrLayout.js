// Layout-aware OCR. Every provider is normalised to the same shape so the
// parser and the forensic checks don't care where the text came from:
//
//   { provider, hasBoxes, width, height, lines: [{ text, confidence, box, angle, words }] }
//   box = { x, y, w, h } normalised 0…1, top-left origin; angle in degrees.
//
// Provider order: Google Cloud Vision (GOOGLE_VISION_API_KEY) → macOS Vision
// helper (server/ocr/vision_layout) → plain text lines (no boxes).
//
// OCR_PROVIDER (optional) pins the choice: auto (default) | google | apple | none.
// The macOS helper only exists on a Mac, so a Linux server needs
// GOOGLE_VISION_API_KEY; without any provider every upload is "unable to verify
// automatically" and goes to a registrar (it is never marked valid).
//
// Every layout says which provider produced it and whether the text can be
// trusted as evidence: text from the server's own OCR is; text a browser sends
// (on-device OCR) is not, because a client could send anything.
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);
// Resolved from this file, not the working directory, so the server works from any folder.
const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HELPER = path.join(SERVER_DIR, 'ocr', 'vision_layout');
const LEGACY_HELPER = path.join(SERVER_DIR, 'crypto', 'mac_vision_ocr');

const round = (n) => Math.round(n * 10000) / 10000;

function lineFrom(text, box, { confidence = 1, angle = 0, words = [] } = {}) {
  return {
    text: String(text || '').trim(),
    confidence,
    angle,
    words,
    box: box ? { x: round(box.x), y: round(box.y), w: round(box.w), h: round(box.h) } : null
  };
}

function angleOf(p1, p2, width = 1, height = 1) {
  return (Math.atan2((p2[1] - p1[1]) * height, (p2[0] - p1[0]) * width) * 180) / Math.PI;
}

// Line angle from a least-squares fit through the word centres (pixel space).
// Works even when the engine reports axis-aligned line boxes for rotated text.
function angleFromWords(boxes, width, height) {
  if (boxes.length < 2) return null;
  const pts = boxes.map(([x, y, w, h]) => [(x + w / 2) * width, (y + h / 2) * height]);
  const mx = pts.reduce((s, p) => s + p[0], 0) / pts.length;
  const my = pts.reduce((s, p) => s + p[1], 0) / pts.length;
  let sxx = 0;
  let sxy = 0;
  for (const [x, y] of pts) {
    sxx += (x - mx) ** 2;
    sxy += (x - mx) * (y - my);
  }
  return sxx > 0 ? (Math.atan2(sxy, sxx) * 180) / Math.PI : null;
}

// ---------------------------------------------------------------------------
// Google Cloud Vision (DOCUMENT_TEXT_DETECTION)
// ---------------------------------------------------------------------------
function boxFromVertices(vertices, width, height) {
  const xs = vertices.map((v) => (v.x ?? 0) / width);
  const ys = vertices.map((v) => (v.y ?? 0) / height);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

function linesFromVisionPage(page) {
  const normalized = !page.width || !page.height;
  const W = normalized ? 1 : page.width;
  const H = normalized ? 1 : page.height;
  const verts = (bb) => (normalized ? bb.normalizedVertices : bb.vertices) || [];
  const lines = [];

  for (const block of page.blocks || []) {
    for (const para of block.paragraphs || []) {
      let words = [];
      const flush = () => {
        if (!words.length) return;
        const xs = words.flatMap((w) => [w.box.x, w.box.x + w.box.w]);
        const ys = words.flatMap((w) => [w.box.y, w.box.y + w.box.h]);
        const first = words[0].quad;
        const last = words[words.length - 1].quad;
        lines.push(
          lineFrom(
            words.map((w) => w.text).join(' '),
            { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) },
            {
              confidence: words.reduce((s, w) => s + w.confidence, 0) / words.length,
              angle: first && last ? angleOf(first[0], last[1], W, H) : 0,
              words: words.map(({ text, box }) => ({ text, box }))
            }
          )
        );
        words = [];
      };

      for (const word of para.words || []) {
        const symbols = word.symbols || [];
        const text = symbols.map((s) => s.text).join('');
        const v = verts(word.boundingBox);
        if (!text || v.length < 4) continue;
        words.push({
          text,
          confidence: word.confidence ?? 1,
          box: boxFromVertices(v, W, H),
          quad: v.map((p) => [(p.x ?? 0) / W, (p.y ?? 0) / H])
        });
        const brk = symbols[symbols.length - 1]?.property?.detectedBreak?.type;
        if (brk === 'EOL_SURE_SPACE' || brk === 'LINE_BREAK') flush();
      }
      flush();
    }
  }
  return { lines, width: page.width || null, height: page.height || null };
}

async function googleVisionLayout(buffer, mimeType, apiKey) {
  const isPdf = mimeType.includes('pdf');
  const content = buffer.toString('base64');
  const url = `https://vision.googleapis.com/v1/${isPdf ? 'files' : 'images'}:annotate?key=${encodeURIComponent(apiKey)}`;
  const request = isPdf
    ? { inputConfig: { content, mimeType: 'application/pdf' }, features: [{ type: 'DOCUMENT_TEXT_DETECTION' }], pages: [1] }
    : { image: { content }, features: [{ type: 'DOCUMENT_TEXT_DETECTION' }] };

  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requests: [request] }),
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) throw new Error(`Cloud Vision HTTP ${res.status}`);
  const data = await res.json();
  const response = isPdf ? data.responses?.[0]?.responses?.[0] : data.responses?.[0];
  const page = response?.fullTextAnnotation?.pages?.[0];
  if (!page) return null;
  const { lines, width, height } = linesFromVisionPage(page);
  return { provider: 'Google Cloud Vision', hasBoxes: true, width, height, lines };
}

// ---------------------------------------------------------------------------
// macOS Vision helper
// ---------------------------------------------------------------------------
async function withTempFile(buffer, mimeType, fn) {
  const ext = mimeType.includes('pdf') ? '.pdf' : mimeType.includes('jp') ? '.jpg' : mimeType.includes('webp') ? '.webp' : '.png';
  const file = path.join(os.tmpdir(), `tt_ocr_${crypto.randomUUID()}${ext}`);
  await fs.promises.writeFile(file, buffer);
  try {
    return await fn(file);
  } finally {
    fs.promises.rm(file, { force: true }).catch(() => {});
  }
}

// Set once the accurate recogniser is found broken on this macOS build, so
// later uploads go straight to the fast one instead of waiting ~45 s to fail.
// Remembered across restarts for 24 h (per macOS version), then the accurate
// model is tried again — the failure can be transient (model still compiling).
const LEVEL_MARKER = path.join(os.tmpdir(), 'trusttrace-vision-level.json');
const MARKER_TTL_MS = 24 * 60 * 60 * 1000;
function rememberedLevel() {
  try {
    const saved = JSON.parse(fs.readFileSync(LEVEL_MARKER, 'utf-8'));
    return saved.osRelease === os.release() && Date.now() - (saved.at || 0) < MARKER_TTL_MS ? saved.level : 'auto';
  } catch {
    return 'auto';
  }
}
let visionLevel = process.env.TT_VISION_LEVEL === 'fast' ? 'fast' : process.env.TT_VISION_LEVEL === 'accurate' ? 'auto' : rememberedLevel();

// The helpers are local binaries that need no secrets: the keyring
// encryption keys are never passed on to them (Stage 9B).
const SECRET_ENV = ['KEYRING_ENCRYPTION_KEY', 'KEYRING_PREVIOUS_KEYS'];
export function helperEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const name of SECRET_ENV) delete env[name];
  return env;
}

async function macVisionLayout(buffer, mimeType) {
  if (process.platform !== 'darwin' || !fs.existsSync(HELPER)) return null;
  return withTempFile(buffer, mimeType, async (file) => {
    // First call after boot loads the Vision model, which can take a while.
    const env = helperEnv(visionLevel === 'fast' ? { TT_VISION_LEVEL: 'fast' } : {});
    const { stdout } = await execFileAsync(HELPER, [file], { timeout: 90000, maxBuffer: 8 * 1024 * 1024, env });
    const parsed = JSON.parse(stdout);
    if (parsed.level === 'fast' && visionLevel !== 'fast') {
      visionLevel = 'fast';
      console.warn('[ocr] Apple Vision accurate model unavailable on this macOS build; using the fast recogniser.');
      try {
        fs.writeFileSync(LEVEL_MARKER, JSON.stringify({ level: 'fast', osRelease: os.release(), at: Date.now() }));
      } catch {
        // temp folder not writable: detection simply repeats next start
      }
    }
    const W = parsed.width || 1;
    const H = parsed.height || 1;
    const toLine = (l) => {
      const [x, y, w, h] = l.box || [];
      const q = l.quad || [];
      return lineFrom(l.text, { x, y, w, h }, {
        confidence: l.confidence,
        angle: angleFromWords((l.words || []).map((wd) => wd.box), W, H) ?? (q.length === 4 ? angleOf(q[0], q[1], W, H) : 0),
        words: (l.words || []).map((wd) => ({ text: wd.text, box: { x: wd.box[0], y: wd.box[1], w: wd.box[2], h: wd.box[3] } }))
      });
    };
    // The accurate reader is better at decorative/script text but can silently
    // drop whole lines; fill those gaps from the fast reader.
    const primary = (parsed.lines || []).map(toLine);
    const covered = (b) =>
      primary.some(({ box: a }) => {
        const xo = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
        const yo = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
        return xo > 0.3 * Math.min(a.w, b.w) && yo > 0.4 * Math.min(a.h, b.h);
      });
    const filled = (parsed.fastLines || []).map(toLine).filter((l) => l.box && !covered(l.box));
    const lines = [...primary, ...filled].sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
    // The fast recogniser reports a fixed 0.5 for every line: that is "not
    // measured", not a real confidence, so it is reported as unknown.
    if (lines.length && lines.every((l) => l.confidence === 0.5)) for (const l of lines) l.confidence = null;
    const provider = parsed.level === 'fast' ? 'Apple Vision (fast)' : filled.length ? 'Apple Vision (accurate + fast)' : 'Apple Vision';
    return { provider, hasBoxes: true, width: parsed.width, height: parsed.height, lines };
  });
}

async function legacyMacOcr(buffer, mimeType) {
  if (process.platform !== 'darwin' || !fs.existsSync(LEGACY_HELPER)) return null;
  return withTempFile(buffer, mimeType, async (file) => {
    const { stdout } = await execFileAsync(LEGACY_HELPER, [file], { timeout: 20000, env: helperEnv() });
    const parsed = JSON.parse(stdout.trim());
    const lines = (parsed.ocrLines || []).map((t) => lineFrom(t, null));
    return { provider: 'Apple Vision (text only)', hasBoxes: false, width: null, height: null, lines };
  });
}

// `trusted: false` for text that did not come from the server's own OCR.
export function textOnlyLayout(text, provider = 'Text', { trusted = false } = {}) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 200)
    .map((t) => lineFrom(t.slice(0, 300), null, { confidence: null }));
  return { provider, hasBoxes: false, trusted, width: null, height: null, lines, attempted: [] };
}

export function ocrProviderSetting(env = process.env) {
  const v = String(env.OCR_PROVIDER || 'auto').trim().toLowerCase();
  return ['auto', 'google', 'apple', 'none'].includes(v) ? v : 'auto';
}

// Which server-side OCR is usable here (for start-up warnings and /api/status).
export function ocrCapabilities(env = process.env) {
  const setting = ocrProviderSetting(env);
  const google = Boolean((env.GOOGLE_VISION_API_KEY || '').trim()) && ['auto', 'google'].includes(setting);
  const apple = process.platform === 'darwin' && fs.existsSync(HELPER) && ['auto', 'apple'].includes(setting);
  return { setting, google, apple, any: google || apple };
}

/**
 * Runs the configured providers in order. Returns the layout plus
 * `attempted: [{ provider, result }]` (result: ok | empty | error | unavailable |
 * not_configured | disabled) and `errors` (messages without keys or URLs).
 */
export async function extractLayout(buffer, mimeType) {
  const errors = [];
  const attempted = [];
  const setting = ocrProviderSetting();
  const key = (process.env.GOOGLE_VISION_API_KEY || '').trim();
  const providers = [
    { name: 'Google Cloud Vision', allowed: ['auto', 'google'].includes(setting), configured: Boolean(key), run: () => googleVisionLayout(buffer, mimeType, key) },
    { name: 'Apple Vision', allowed: ['auto', 'apple'].includes(setting), configured: process.platform === 'darwin' && fs.existsSync(HELPER), run: () => macVisionLayout(buffer, mimeType) },
    { name: 'Apple Vision (text only)', allowed: ['auto', 'apple'].includes(setting), configured: process.platform === 'darwin' && fs.existsSync(LEGACY_HELPER), run: () => legacyMacOcr(buffer, mimeType) }
  ];
  for (const p of providers) {
    if (!p.allowed) {
      attempted.push({ provider: p.name, result: 'disabled' });
      continue;
    }
    if (!p.configured) {
      attempted.push({ provider: p.name, result: p.name.startsWith('Google') ? 'not_configured' : 'unavailable' });
      continue;
    }
    try {
      const layout = await p.run();
      if (layout?.lines?.length) {
        attempted.push({ provider: p.name, result: 'ok' });
        return { ...layout, trusted: true, errors, attempted };
      }
      attempted.push({ provider: p.name, result: 'empty' });
    } catch (err) {
      // Messages are kept short and never include the request URL (which holds the key).
      const message = String(err?.message || 'failed').replace(/key=[^&\s]+/gi, 'key=…').slice(0, 120);
      errors.push(`${p.name}: ${message}`);
      attempted.push({ provider: p.name, result: 'error' });
    }
  }
  return { provider: 'none', hasBoxes: false, trusted: true, width: null, height: null, lines: [], errors, attempted };
}

// Loads the Vision model at boot so the first upload isn't slow.
export function warmUpLayoutOcr() {
  if (process.platform !== 'darwin' || !fs.existsSync(HELPER)) return;
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  macVisionLayout(png, 'image/png').catch(() => {});
}
