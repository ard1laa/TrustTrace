#!/usr/bin/env node
// Creates a Platform Operator account. This is the only way to create one:
// public sign-up can never choose this role.
//
//   npm run operator:create -- --email ops@example.com --name "Platform Operator"
//
// The password is read from OPERATOR_PASSWORD, or asked for interactively
// (not echoed). It is never accepted as a command-line argument, so it doesn't
// end up in shell history. Uses the same database as the server: MONGODB_URI if
// set, otherwise the local JSON store (or TRUSTTRACE_DATA_DIR).
import 'dotenv/config';
import crypto from 'crypto';
import readline from 'readline';
import { db } from '../server/db/adapter.js';
import { hashPassword } from '../server/services/auth.js';
import { shareCodeFor } from '../server/services/shareLinks.js';

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function askHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => {
      if (s.includes(question)) rl.output.write(s);
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
  });
}

async function main() {
  const email = String(arg('email') || '').trim().toLowerCase();
  const name = String(arg('name') || 'Platform Operator').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Usage: npm run operator:create -- --email <email> [--name "<name>"]');

  let password = process.env.OPERATOR_PASSWORD || '';
  if (!password) {
    if (!process.stdin.isTTY) throw new Error('Set OPERATOR_PASSWORD, or run this in a terminal to be asked for the password.');
    password = await askHidden('Password for the new Platform Operator (min 12 characters): ');
    const again = await askHidden('Repeat the password: ');
    if (again !== password) throw new Error('The passwords do not match.');
  }
  if (password.length < 12) throw new Error('Use at least 12 characters for a Platform Operator password.');

  await db.init();
  if (db.findUserByEmail(email)) throw new Error(`An account with ${email} already exists. Existing accounts are never promoted; use a different email.`);

  const id = `user-operator-${crypto.randomUUID().slice(0, 8)}`;
  db.state.users.unshift({
    id,
    name,
    email,
    role: 'operator',
    accountStatus: 'verified',
    passwordHash: hashPassword(password),
    authProviders: [],
    avatarUrl: '',
    headline: 'Platform Operator · TrustTrace',
    bio: '',
    location: '',
    shareCode: shareCodeFor(id),
    createdAt: new Date().toISOString()
  });
  await db.save(['users']);
  console.log(`Platform Operator created: ${email} (${db.mode === 'mongodb' ? 'MongoDB' : 'local JSON store'}).`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(`Could not create the Platform Operator: ${err.message}`);
    process.exit(1);
  });
