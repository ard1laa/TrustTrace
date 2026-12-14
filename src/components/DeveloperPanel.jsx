import React, { useEffect, useState } from 'react';
import { Briefcase, Building2, Code2, KeyRound, Loader2, LogOut, X, ShieldCheck, UserPlus, Pencil, RotateCw, Copy } from 'lucide-react';
import { apiJson, getDeveloperToken, setDeveloperToken } from '../lib/api.js';

const ROLE_ICON = { recruiter: Briefcase, admin: Building2, operator: ShieldCheck };
const ROLE_LABEL = { admin: 'Registrar', recruiter: 'Recruiter', operator: 'Platform Operator' };
const small = 'text-[11px] font-semibold text-[#0A66C2] dark:text-[#58A6FF] hover:underline inline-flex items-center gap-1 disabled:opacity-50';

// Stage 18: demo account management (isolated local demo + developer key only).
// The server answers 404 everywhere else, so nothing here shows up then.
function DemoAccountManager({ onChanged }) {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [secret, setSecret] = useState(null); // { email, password } shown once
  const [form, setForm] = useState({ role: 'admin', name: '', email: '', institutionId: '', companyName: '' });
  const load = async () => {
    try {
      setData(await apiJson('/api/auth/developer/accounts'));
    } catch {
      setData(false);
    }
  };
  useEffect(() => {
    load();
  }, []);
  if (!data) return null;
  const run = async (key, fn) => {
    setBusy(key);
    setError('');
    try {
      await fn();
      await load();
      onChanged?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  };
  const resetPassword = (a) =>
    run(`pw:${a.id}`, async () => {
      if (!window.confirm(`Give ${a.email} a new password? Its current sessions end.`)) return;
      const r = await apiJson(`/api/auth/developer/accounts/${a.id}/password`, { method: 'POST', body: {} });
      setSecret({ email: a.email, password: r.password });
    });
  const rename = (a) =>
    run(`name:${a.id}`, async () => {
      const name = window.prompt('Display name:', a.name);
      if (name === null || name.trim() === a.name) return;
      await apiJson(`/api/auth/developer/accounts/${a.id}`, { method: 'PATCH', body: { name } });
    });
  const create = (e) => {
    e.preventDefault();
    run('create', async () => {
      const r = await apiJson('/api/auth/developer/accounts', { method: 'POST', body: form });
      setSecret({ email: r.account.email, password: r.password });
      setForm((f) => ({ ...f, name: '', email: '', companyName: '' }));
    });
  };
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value }));
  return (
    <div className="space-y-2 pt-2 border-t border-dashed border-[#E0DFDC] dark:border-[#30363D]" aria-label="Demo account management">
      <span className="section-label">Hidden demo accounts</span>
      <ul className="space-y-1.5">
        {data.accounts.map((a) => (
          <li key={a.id} className="text-xs flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0">
              <b>{a.name}</b> · {ROLE_LABEL[a.role] || a.role}
              <span className="block text-[10px] text-[#666666] dark:text-[#8B949E] truncate">
                {a.email}
                {a.institution ? ` · ${a.institution.name}` : a.companyName ? ` · ${a.companyName}` : ''}
              </span>
            </span>
            <span className="flex items-center gap-3">
              <button type="button" className={small} disabled={Boolean(busy)} onClick={() => rename(a)}>
                <Pencil className="w-3 h-3" /> Rename
              </button>
              <button type="button" className={small} disabled={Boolean(busy)} onClick={() => resetPassword(a)}>
                {busy === `pw:${a.id}` ? <Loader2 className="w-3 h-3 animate-spin" /> : <RotateCw className="w-3 h-3" />} New password
              </button>
            </span>
          </li>
        ))}
      </ul>
      {secret && (
        <div className="p-2.5 rounded-xl bg-[#EBF3FB] dark:bg-[#0A66C2]/20 text-xs space-y-1" role="status">
          <p>
            Password for <b>{secret.email}</b> (shown once — store it in a password manager):
          </p>
          <p className="flex items-center gap-2">
            <code className="font-mono select-all break-all">{secret.password}</code>
            <button type="button" className={small} onClick={() => navigator.clipboard?.writeText(secret.password)}>
              <Copy className="w-3 h-3" /> Copy
            </button>
            <button type="button" className={small} onClick={() => setSecret(null)}>
              Hide
            </button>
          </p>
        </div>
      )}
      <details>
        <summary className="text-[11px] font-semibold text-[#666666] dark:text-[#8B949E] cursor-pointer flex items-center gap-1">
          <UserPlus className="w-3 h-3 inline" /> Create a synthetic demo account
        </summary>
        <form onSubmit={create} className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-2">
          <select value={form.role} onChange={set('role')} className="linkedin-input text-xs" aria-label="Demo account role">
            <option value="admin">Registrar</option>
            <option value="recruiter">Recruiter</option>
            <option value="operator">Platform Operator</option>
          </select>
          <input value={form.name} onChange={set('name')} placeholder="Display name" className="linkedin-input text-xs" aria-label="Demo account name" />
          <input value={form.email} onChange={set('email')} placeholder="name@something.test" className="linkedin-input text-xs" aria-label="Demo account email" />
          {form.role === 'admin' && (
            <select value={form.institutionId} onChange={set('institutionId')} className="linkedin-input text-xs" aria-label="Demo account institution">
              <option value="">Institution…</option>
              {data.institutions.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.name} ({i.code})
                </option>
              ))}
            </select>
          )}
          {form.role === 'recruiter' && <input value={form.companyName} onChange={set('companyName')} placeholder="Company name" className="linkedin-input text-xs" aria-label="Demo account company" />}
          <button type="submit" disabled={Boolean(busy)} className="linkedin-btn-primary text-xs py-1.5 sm:col-span-2">
            {busy === 'create' ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Create demo account'}
          </button>
        </form>
      </details>
      {error && <p className="text-[11px] text-red-600 dark:text-red-400">{error}</p>}
    </div>
  );
}

// Hidden presenter tools. Opened by tapping the version label 7 times; needs
// the server's developer key unless the server already allows demo logins.
export default function DeveloperPanel({ open, onClose, keyRequired, onPick, busyId }) {
  const [unlocked, setUnlocked] = useState(Boolean(getDeveloperToken()));
  const [accounts, setAccounts] = useState([]);
  const [key, setKey] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open || !unlocked) return;
    apiJson('/api/auth/developer/demo-accounts')
      .then((d) => setAccounts(d.demoAccounts || []))
      .catch(() => {
        // Token expired: ask for the key again.
        setDeveloperToken(null);
        setUnlocked(false);
      });
  }, [open, unlocked]);

  const unlock = async (e) => {
    e?.preventDefault();
    setLoading(true);
    setError('');
    try {
      const data = await apiJson('/api/auth/developer/unlock', { method: 'POST', body: { key } });
      setDeveloperToken(data.developerToken);
      setAccounts(data.demoAccounts || []);
      setUnlocked(true);
      setKey('');
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  // Servers that allow demo logins don't need a key.
  useEffect(() => {
    if (open && !unlocked && keyRequired === false) unlock();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, unlocked, keyRequired]);

  if (!open) return null;

  return (
    <div className="linkedin-card p-4 space-y-3 animate-scale-in border-dashed" aria-label="Developer mode">
      <div className="flex items-center justify-between">
        <span className="section-label flex items-center gap-1.5">
          <Code2 className="w-3.5 h-3.5 text-[#0A66C2]" /> Developer mode
        </span>
        <div className="flex items-center gap-1">
          {unlocked && (
            <button
              type="button"
              onClick={() => {
                setDeveloperToken(null);
                setUnlocked(false);
                setAccounts([]);
                onClose();
              }}
              className="text-[11px] font-semibold text-[#666666] dark:text-[#8B949E] hover:text-red-600 flex items-center gap-1 px-2 py-1 rounded-full"
            >
              <LogOut className="w-3 h-3" /> Exit
            </button>
          )}
          <button type="button" onClick={onClose} className="p-1 rounded-full text-[#666666] hover:bg-black/5 dark:hover:bg-white/5" aria-label="Hide developer mode">
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {!unlocked ? (
        <form onSubmit={unlock} className="space-y-2">
          <p className="text-xs text-[#666666] dark:text-[#8B949E]">Enter the developer key to use the presentation accounts.</p>
          <div className="flex gap-2">
            <div className="relative flex-1">
              <KeyRound className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[#666666]" />
              <input
                type="password"
                autoComplete="off"
                value={key}
                onChange={(e) => setKey(e.target.value)}
                placeholder="Developer key"
                className="linkedin-input pl-9"
                autoFocus
              />
            </div>
            <button type="submit" disabled={loading || !key} className="linkedin-btn-primary text-xs px-4">
              {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Unlock'}
            </button>
          </div>
          {error && <p className="text-[11px] text-red-600 dark:text-red-400">{error}</p>}
        </form>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {accounts.map((a) => {
            const Icon = ROLE_ICON[a.role] || Briefcase;
            return (
              <button
                key={a.id}
                type="button"
                disabled={Boolean(busyId)}
                onClick={() => onPick(a)}
                className="p-2.5 rounded-xl border border-[#E0DFDC] dark:border-[#30363D] hover:border-[#0A66C2] dark:hover:border-[#58A6FF] text-left transition-all flex items-center gap-2.5 min-w-0"
              >
                <span className="w-8 h-8 rounded-lg bg-[#EBF3FB] dark:bg-[#0A66C2]/20 text-[#0A66C2] dark:text-[#58A6FF] flex items-center justify-center shrink-0">
                  {busyId === a.id ? <Loader2 className="w-4 h-4 animate-spin" /> : <Icon className="w-4 h-4" />}
                </span>
                <span className="min-w-0">
                  <span className="block text-xs font-bold truncate">{a.name}</span>
                  <span className="block text-[10px] text-[#666666] dark:text-[#8B949E] truncate">{a.email}</span>
                </span>
              </button>
            );
          })}
          {!accounts.length && <p className="text-xs text-[#666666] dark:text-[#8B949E]">No demo accounts on this server.</p>}
        </div>
      )}
      {unlocked && (
        <DemoAccountManager
          onChanged={() =>
            apiJson('/api/auth/developer/demo-accounts')
              .then((d) => setAccounts(d.demoAccounts || []))
              .catch(() => {})
          }
        />
      )}
    </div>
  );
}
