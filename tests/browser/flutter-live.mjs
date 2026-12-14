#!/usr/bin/env node
// Stage 15 — runs flutter_app/test/live_backend_test.dart against a DISPOSABLE
// COPY of the isolated demo (the prepared demo is never changed).
//   node tests/browser/flutter-live.mjs [--no-chain]
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { startDemoServer } from '../../scripts/demo.mjs';
import { disposableDemo } from './disposable-demo.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// A copy with its own on-chain registry: the prepared demo is never changed.
const copy = disposableDemo({ chain: !process.argv.includes('--no-chain'), label: 'flutter-live' });
const { base, root } = copy;
const port = 34000 + Math.floor(Math.random() * 1000);
const srv = await startDemoServer({ root, kekFile: copy.kek, port, chain: copy.chain, ipfs: true });
const code = await new Promise((resolve) => {
  const child = spawn('flutter', ['test', 'test/live_backend_test.dart', `--dart-define=TRUSTTRACE_LIVE_API=http://127.0.0.1:${port}/api`, `--dart-define=TRUSTTRACE_LIVE_ACCOUNTS=${path.join(root, 'demo-accounts.json')}`, `--dart-define=TRUSTTRACE_LIVE_INSTITUTIONS=${path.join(root, 'demo-institutions.json')}`, `--dart-define=TRUSTTRACE_LIVE_OUTBOX=${path.join(root, 'data', 'outbox')}`, `--dart-define=TRUSTTRACE_LIVE_DEVKEY=${process.env.TRUSTTRACE_DEMO_DEV_KEY_FILE || path.join(os.homedir(), '.trusttrace', 'demo-developer.key')}`], { cwd: path.join(ROOT, 'flutter_app'), stdio: 'inherit' });
  child.on('exit', resolve);
});
srv.child.kill();
await new Promise((r) => setTimeout(r, 300));
fs.rmSync(base, { recursive: true, force: true });
process.exit(code ?? 1);
