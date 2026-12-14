// Minimal Chrome DevTools Protocol driver for the browser end-to-end checks
// (Stage 14). Headless Google Chrome, a throwaway profile, no extensions.
// Used only by tests/browser/*.e2e.mjs — never by the app.
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function launchBrowser({ port = 9300 + Math.floor(Math.random() * 400) } = {}) {
  if (!fs.existsSync(CHROME)) throw new Error(`Google Chrome not found at ${CHROME} (set CHROME_PATH).`);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tt-chrome-'));
  const proc = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', 'about:blank'], { stdio: 'ignore' });
  let targets = [];
  for (let i = 0; i < 75; i++) {
    try {
      targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
      if (targets.some((t) => t.type === 'page')) break;
    } catch {
      // starting
    }
    await sleep(200);
  }
  const ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let seq = 0;
  const pending = new Map();
  const errors = [];
  const dialogs = [];
  const inflight = new Map();
  let dialogAnswer = null;
  ws.addEventListener('message', async (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
      return;
    }
    if (msg.method === 'Network.requestWillBeSent') inflight.set(msg.params.requestId, { url: msg.params.request.url, method: msg.params.request.method, at: Date.now() });
    if (msg.method === 'Network.loadingFinished' || msg.method === 'Network.loadingFailed') inflight.delete(msg.params.requestId);
    if (msg.method === 'Runtime.exceptionThrown') errors.push(msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text);
    if (msg.method === 'Page.javascriptDialogOpening') {
      dialogs.push(msg.params.message);
      // window.prompt / confirm: answer with the queued text (or accept).
      send('Page.handleJavaScriptDialog', { accept: dialogAnswer !== false, promptText: typeof dialogAnswer === 'string' ? dialogAnswer : '' });
    }
  });
  function send(method, params = {}) {
    return new Promise((resolve) => {
      const n = ++seq;
      pending.set(n, resolve);
      ws.send(JSON.stringify({ id: n, method, params }));
    });
  }
  await send('Page.enable');
  await send('Runtime.enable');
  await send('DOM.enable');
  await send('Network.enable');
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.result?.exceptionDetails) throw new Error(`evaluate failed: ${r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text}`);
    return r.result?.result?.value;
  };
  const b = {
    send,
    evaluate,
    errors,
    dialogs,
    /** Requests started but not finished (for diagnosing stalls). */
    pending: () => [...inflight.values()].map((r) => `${r.method} ${r.url.replace(/^https?:\/\/[^/]+/, '')} (${Math.round((Date.now() - r.at) / 1000)}s)`),
    /** Answer for the next window.prompt/confirm (string = prompt text, true = accept, false = dismiss). */
    answerDialogs: (v) => (dialogAnswer = v),
    async goto(url, wait = 2500) {
      await send('Page.navigate', { url });
      await sleep(wait);
    },
    text: () => evaluate('document.body.innerText'),
    async waitFor(needle, ms = 15000) {
      const end = Date.now() + ms;
      for (;;) {
        const t = await evaluate('document.body.innerText');
        if (typeof needle === 'string' ? t.includes(needle) : needle.test(t)) return t;
        if (Date.now() > end) return null;
        await sleep(250);
      }
    },
    /** Clicks the first visible button (or role=button / link) whose text contains `label`. */
    click: (label, { exact = false, nth = 0 } = {}) =>
      evaluate(`(() => {
        const els = [...document.querySelectorAll('button, a, [role="button"], [role="tab"]')].filter((e) => e.offsetParent !== null && !e.disabled);
        const hits = els.filter((e) => ${exact ? `e.textContent.trim() === ${JSON.stringify(label)}` : `e.textContent.trim().includes(${JSON.stringify(label)})`} || e.getAttribute('aria-label') === ${JSON.stringify(label)});
        const el = hits[${nth}];
        if (!el) return false;
        el.scrollIntoView({ block: 'center' });
        el.click();
        return true;
      })()`),
    /** Types into the input matched by a CSS selector (focus + real key events). */
    async type(selector, value) {
      const ok = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.focus(); if (el.select) el.select(); return true; })()`);
      if (!ok) return false;
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
      await send('Input.insertText', { text: String(value) });
      return true;
    },
    /** Sets a React-controlled <select>/<input> value directly (dates, selects). */
    setValue: (selector, value) =>
      evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`),
    /** Puts a file into an <input type="file">. */
    async setFile(selector, file) {
      const doc = await send('DOM.getDocument', { depth: -1 });
      const node = await send('DOM.querySelector', { nodeId: doc.result.root.nodeId, selector });
      if (!node.result?.nodeId) return false;
      await send('DOM.setFileInputFiles', { nodeId: node.result.nodeId, files: [file] });
      return true;
    },
    async screenshot(file, { width = 1280, height = 900, mobile = false } = {}) {
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
      await sleep(400);
      fs.writeFileSync(file, Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).result.data, 'base64'));
    },
    viewport: (width = 1280, height = 900, mobile = false) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 3 : 1, mobile }),
    async close() {
      try {
        ws.close();
      } catch {
        // closed
      }
      proc.kill();
      await sleep(400);
      fs.rmSync(profile, { recursive: true, force: true });
    }
  };
  await b.viewport();
  return b;
}
