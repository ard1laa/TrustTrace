// Stage 20 — exhibition "booth mode": one command starts everything; other
// devices on the same Wi-Fi/hotspot reach the demo; QR codes and emailed links
// use the Mac's CURRENT network address (read live), so switching networks
// needs no restart. Runs on a throwaway seeded demo (synthetic data only).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ROOT } from './helpers.mjs';
import { startDemoServer, demoEnv, websiteNeedsBuild } from '../scripts/demo.mjs';
import { lanAddresses, lanInfo, lanModeEnabled } from '../server/services/lanAddress.js';
import { publicAppUrl } from '../server/services/mailer.js';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const cleanup = [];
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const PROTECTED = ['.env', ...fs.readdirSync(path.join(ROOT, 'server', 'data')).filter((f) => f.endsWith('.json')).map((f) => path.join('server', 'data', f))];
const hashes = () => Object.fromEntries(PROTECTED.map((f) => [f, sha(fs.readFileSync(path.join(ROOT, f)))]));
let before0;
before(() => (before0 = hashes()));
after(() => {
  assert.deepEqual(hashes(), before0, '.env and server/data unchanged');
  for (const d of cleanup) fs.rmSync(d, { recursive: true, force: true });
});

const IFACES = {
  lo0: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
  utun3: [{ family: 'IPv4', address: '10.8.0.2', internal: false }], // VPN: never offered
  awdl0: [{ family: 'IPv6', address: 'fe80::1', internal: false }],
  bridge100: [{ family: 'IPv4', address: '192.168.2.1', internal: false }],
  en5: [{ family: 'IPv4', address: '172.20.10.3', internal: false }], // USB hotspot
  en0: [{ family: 'IPv6', address: 'fe80::2', internal: false }, { family: 'IPv4', address: '192.168.0.29', internal: false }],
  en7: [{ family: 'IPv4', address: '8.8.8.8', internal: false }] // not private: never offered
};
const BOOTH = { TRUSTTRACE_DEMO_LAN: 'true', NODE_ENV: 'development', PORT: '3101', TRUSTTRACE_DEMO_LAN_NAME: 'my-mac' };

describe('Stage 20 — network addresses', () => {
  test('Wi-Fi first, then other ports; VPN, loopback, IPv6 and public addresses are never offered', () => {
    assert.deepEqual(lanAddresses(IFACES), ['192.168.0.29', '172.20.10.3', '192.168.2.1']);
    assert.deepEqual(lanAddresses({}), []);
  });

  test('booth info: IP link preferred, Bonjour name alongside; off without the flag and always off in production', () => {
    const info = lanInfo(BOOTH, IFACES);
    assert.equal(info.lan, true);
    assert.equal(info.preferred, 'http://192.168.0.29:3101');
    assert.equal(info.name, 'http://my-mac.local:3101');
    assert.equal(info.connected, true);
    assert.deepEqual(lanInfo({ ...BOOTH, TRUSTTRACE_DEMO_LAN: '' }, IFACES), { lan: false });
    assert.deepEqual(lanInfo({ ...BOOTH, NODE_ENV: 'production' }, IFACES), { lan: false });
    assert.equal(lanModeEnabled({ ...BOOTH, NODE_ENV: 'Production' }), false);
    const offline = lanInfo(BOOTH, { lo0: IFACES.lo0 });
    assert.equal(offline.connected, false);
    assert.equal(offline.preferred, null);
    assert.equal(lanInfo({ ...BOOTH, TRUSTTRACE_DEMO_LAN_NAME: 'bad name; rm' }, IFACES).name, null, 'odd host names are dropped');
  });

  test('public link (booth --public): preferred everywhere while the tunnel runs; only trycloudflare https addresses are accepted', () => {
    const dir = tmp('tt-s20-pub-');
    cleanup.push(dir);
    const file = path.join(dir, 'public-url');
    const env = { ...BOOTH, TRUSTTRACE_DEMO_PUBLIC_URL_FILE: file };
    assert.equal(lanInfo(env, IFACES).public, null, 'no tunnel running');
    assert.equal(lanInfo(env, IFACES).preferred, 'http://192.168.0.29:3101');
    fs.writeFileSync(file, 'https://able-baker-charlie.trycloudflare.com\n');
    const info = lanInfo(env, IFACES);
    assert.equal(info.public, 'https://able-baker-charlie.trycloudflare.com');
    assert.equal(info.preferred, info.public, 'QR codes and emails use the public link');
    assert.deepEqual(info.urls, ['http://192.168.0.29:3101', 'http://172.20.10.3:3101', 'http://192.168.2.1:3101'], 'Wi-Fi links still listed');
    assert.equal(publicAppUrl(env), 'https://able-baker-charlie.trycloudflare.com');
    for (const bad of ['http://able.trycloudflare.com', 'https://evil.example.com', 'https://a.trycloudflare.com.evil.com', 'https://a.trycloudflare.com/path']) {
      fs.writeFileSync(file, bad);
      assert.equal(lanInfo(env, IFACES).public, null, bad);
    }
    assert.equal(lanInfo({ ...env, NODE_ENV: 'production' }, IFACES).lan, false, 'never in production');
  });

  test('emailed links: the live address in booth mode; PUBLIC_APP_URL otherwise (never the request Host header)', () => {
    const live = lanInfo(BOOTH).preferred; // this machine, right now
    assert.equal(publicAppUrl({ ...BOOTH, PUBLIC_APP_URL: 'http://localhost:3101' }), live || 'http://localhost:3101');
    assert.equal(publicAppUrl({ PUBLIC_APP_URL: 'http://localhost:3101' }), 'http://localhost:3101');
    assert.equal(publicAppUrl({ ...BOOTH, NODE_ENV: 'production', PUBLIC_APP_URL: 'https://trusttrace.example' }), 'https://trusttrace.example');
  });

  test('demo environment: only --lan opens the server to the network and turns booth mode on', () => {
    const base = { root: '/tmp/x', kekFile: '/tmp/k' };
    const plain = demoEnv(base);
    assert.equal(plain.HOST, '127.0.0.1');
    assert.equal(plain.TRUSTTRACE_DEMO_LAN, '');
    const lan = demoEnv({ ...base, lan: true });
    assert.equal(lan.HOST, '0.0.0.0');
    assert.equal(lan.TRUSTTRACE_DEMO_LAN, 'true');
    assert.match(lan.TRUSTTRACE_DEMO_LAN_NAME, /^[A-Za-z0-9-]*$/);
    assert.equal(lan.PUBLIC_APP_URL, 'http://localhost:3101', 'unchanged; the live address is chosen per email');
    assert.equal(lan.TRUSTTRACE_LOCAL_ONLY, 'true');
  });

  test('the launcher rebuilds the website only when its sources are newer than the build', () => {
    const dir = tmp('tt-s20-build-');
    cleanup.push(dir);
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src', 'a.jsx'), 'x');
    assert.equal(websiteNeedsBuild(dir), true, 'no build yet');
    fs.mkdirSync(path.join(dir, 'dist'));
    fs.writeFileSync(path.join(dir, 'dist', 'index.html'), 'x');
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(path.join(dir, 'src', 'a.jsx'), past, past);
    fs.utimesSync(path.join(dir, 'src'), past, past);
    assert.equal(websiteNeedsBuild(dir), false, 'build is newer');
    fs.writeFileSync(path.join(dir, 'src', 'b.jsx'), 'y');
    assert.equal(websiteNeedsBuild(dir), true, 'a source changed');
  });
});

describe('Stage 20 — a real booth-mode demo server (throwaway copy)', () => {
  const base = tmp('tt-s20-demo-');
  const secrets = tmp('tt-s20-secrets-');
  cleanup.push(base, secrets);
  const ctx = { root: path.join(base, 'demo'), kek: path.join(secrets, 'dev.key'), devKey: path.join(secrets, 'developer.key') };
  const env = { ...process.env, TRUSTTRACE_DEMO_DEV_KEY_FILE: ctx.devKey, TRUSTTRACE_DEMO_GMAIL_DIR: path.join(secrets, 'gmail') };
  const demo = (args) => {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'demo.mjs'), ...args, '--root', ctx.root, '--kek-file', ctx.kek], { cwd: ROOT, env, encoding: 'utf8' });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const call = async (b, p, { method = 'GET', body } = {}) => {
    const res = await fetch(b + p, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  before(() => {
    for (const args of [['init-kek'], ['dev-key'], ['seed'], ['init-keys']]) {
      const r = demo(args);
      assert.equal(r.status, 0, `${args[0]}: ${r.out}`);
    }
  });

  test('normal start: localhost only, /api/network says lan:false, no /booth page, Google off', async () => {
    const srv = await startDemoServer({ root: ctx.root, kekFile: ctx.kek, port: 30000 + Math.floor(Math.random() * 20000), devKeyFile: ctx.devKey });
    try {
      assert.deepEqual((await call(srv.base, '/network')).data, { lan: false });
      assert.equal((await fetch(srv.base.replace(/\/api$/, '/booth'))).status, 404);
      assert.equal((await call(srv.base, '/auth/providers')).data.google?.enabled, false);
    } finally {
      srv.child.kill();
    }
  });

  test('booth start: reachable on the Wi-Fi address; /api/network reports it; the sign-up link uses it', async (t) => {
    const port = 30000 + Math.floor(Math.random() * 20000);
    const srv = await startDemoServer({ root: ctx.root, kekFile: ctx.kek, port, lan: true, devKeyFile: ctx.devKey });
    try {
      const info = (await call(srv.base, '/network')).data;
      assert.equal(info.lan, true);
      assert.equal(info.port, port);
      const live = lanAddresses();
      assert.deepEqual(info.urls, live.map((ip) => `http://${ip}:${port}`));
      if (!live.length) return t.skip('this computer has no Wi-Fi/LAN address right now');
      // The full-screen QR page for guests encodes the Wi-Fi address.
      const page = await (await fetch(srv.base.replace(/\/api$/, '/booth'))).text();
      assert.match(page, /<svg/);
      assert.ok(page.includes(info.preferred), 'shows the address under the QR');
      // Another device would use this address: prove the server answers on it.
      const viaLan = await call(`${info.preferred}/api`, '/network');
      assert.equal(viaLan.status, 200);
      const inst = (await call(srv.base, '/institutions?category=IPTA')).data.institutions.find((i) => i.name === 'Synthetic Demo University Alpha');
      const r = await call(srv.base, '/auth/register', { method: 'POST', body: { role: 'student', name: 'Booth Student', email: 'booth.student@alpha.stage9c-demo.test', password: 'booth-pass-1', institutionId: inst.id } });
      assert.equal(r.status, 202);
      const shown = demo(['emails', '--last', '1']).out;
      assert.ok(shown.includes(`open: ${info.preferred}/#verifySignup=`), 'the emailed link opens on a phone on the same Wi-Fi');
    } finally {
      srv.child.kill();
    }
  });

  test('booth --no-watch: starts in the background, prints the addresses, booth-stop stops it', async () => {
    const port = String(30000 + Math.floor(Math.random() * 20000));
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'demo.mjs'), 'booth', '--no-watch', '--no-open', '--no-build', '--no-chain', '--port', port, '--root', ctx.root, '--kek-file', ctx.kek], { cwd: ROOT, env, encoding: 'utf8', timeout: 60_000 });
    try {
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, new RegExp(`On this Mac .*http://localhost:${port}`));
      assert.match(r.stdout, /Email: offline/);
      assert.ok(!r.stdout.includes(fs.readFileSync(ctx.devKey, 'utf8').trim()), 'the developer key is never printed');
      assert.equal((await call(`http://127.0.0.1:${port}/api`, '/network')).data.lan, true);
    } finally {
      const s = demo(['booth-stop', '--keep-chain']);
      assert.equal(s.status, 0, s.out);
      assert.match(s.out, /Stopped the demo server/);
    }
    await assert.rejects(fetch(`http://127.0.0.1:${port}/api/network`), 'stopped');
  });

  test('google-setup saves only the two public client IDs (never touches .env); the demo then offers Google sign-in', async () => {
    const WEB = '123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com';
    const IOS = '123456789012-zyxwvutsrqponmlkjihgfedcba543210.apps.googleusercontent.com';
    const bad = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'demo.mjs'), 'google-setup'], { cwd: ROOT, env: { ...env, TRUSTTRACE_GOOGLE_WEB_CLIENT_ID: 'not-an-id' }, encoding: 'utf8' });
    assert.equal(bad.status, 2);
    const ok = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'demo.mjs'), 'google-setup'], { cwd: ROOT, env: { ...env, TRUSTTRACE_GOOGLE_WEB_CLIENT_ID: WEB, TRUSTTRACE_GOOGLE_IOS_CLIENT_ID: IOS }, encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    const saved = JSON.parse(fs.readFileSync(path.join(secrets, 'gmail', 'google.json'), 'utf8'));
    assert.deepEqual([saved.webClientId, saved.iosClientId], [WEB, IOS]);
    const again = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'demo.mjs'), 'google-setup'], { cwd: ROOT, env: { ...env, TRUSTTRACE_GOOGLE_WEB_CLIENT_ID: IOS }, encoding: 'utf8' });
    assert.match(again.stdout, /already set up/, 'not overwritten without --replace');
    const google = { webClientId: WEB, iosClientId: IOS };
    assert.equal(demoEnv({ root: ctx.root, kekFile: ctx.kek, google }).GOOGLE_CLIENT_ID, WEB);
    assert.equal(demoEnv({ root: ctx.root, kekFile: ctx.kek }).GOOGLE_CLIENT_ID, '');
    assert.equal(demo(['check']).status, 0, 'still isolated');
    const srv = await startDemoServer({ root: ctx.root, kekFile: ctx.kek, port: 30000 + Math.floor(Math.random() * 20000), devKeyFile: ctx.devKey, google });
    try {
      const g = (await call(srv.base, '/auth/providers')).data.google;
      assert.equal(g.enabled, true);
    } finally {
      srv.child.kill();
    }
  });
});
