// A disposable copy of the prepared isolated demo for browser / mobile checks.
// With the chain on, the copy gets its OWN registry contract on the local Besu
// network (chain-setup on the copy), so nothing a test does on-chain can touch
// the prepared demo's registry. The prepared demo folder is only read.
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { demoChainConfig } from '../../scripts/demo.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DEMO = process.env.TRUSTTRACE_DEMO_ROOT || path.join(os.homedir(), 'TrustTrace_Demo_Data', 'Stage9C');
export const KEK = process.env.TRUSTTRACE_DEMO_KEK_FILE || path.join(os.homedir(), '.trusttrace', 'dev-keyring.key');

export function disposableDemo({ chain = true, label = 'copy' } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), `tt-${label}-`));
  const root = path.join(base, 'demo');
  fs.cpSync(DEMO, root, { recursive: true, filter: (p) => !/\/(logs|run|chain)(\/|$)/.test(p.slice(DEMO.length)) });
  let chainCfg = null;
  if (chain) {
    // Forget the prepared demo's on-chain records in the COPY, then give the
    // copy its own registry (deployed, issuers registered, credentials anchored).
    const dbFile = path.join(root, 'data', 'trusttrace_db.json');
    const db = JSON.parse(fs.readFileSync(dbFile, 'utf8'));
    for (const c of db.credentials || []) delete c.chain;
    for (const i of db.institutions || []) delete i.chain;
    fs.writeFileSync(dbFile, JSON.stringify(db, null, 2));
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'demo.mjs'), 'chain-setup', '--root', root, '--kek-file', KEK], { cwd: ROOT, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`chain-setup on the copy failed (is the local Besu network running?):\n${r.stdout}${r.stderr}`);
    chainCfg = demoChainConfig(root);
  }
  return { base, root, kek: KEK, chain: chainCfg, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}
