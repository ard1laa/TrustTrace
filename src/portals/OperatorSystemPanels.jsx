import React, { useCallback, useEffect, useState } from 'react';
import { Loader2, KeyRound, RotateCw, ShieldAlert, Link2, Upload, CheckCircle2, RefreshCw } from 'lucide-react';
import { apiJson } from '../lib/api.js';

// Stage 14: the Platform Operator's system tools — signing keys, blockchain
// and public IPFS assets. These were API-only before; the panels reuse the
// portal's existing cards, chips, buttons and inputs (no new styles).

const fmt = (iso) => (iso ? new Date(iso).toLocaleString() : '');
const muted = 'text-xs text-[#666666] dark:text-[#8B949E]';
const chipTone = {
  good: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/30',
  warn: 'bg-amber-500/10 text-amber-800 dark:text-amber-300 border-amber-500/30',
  bad: 'bg-red-500/10 text-red-700 dark:text-red-300 border-red-500/30',
  info: 'bg-[#EBF3FB] text-[#0A66C2] dark:bg-[#0A66C2]/20 dark:text-[#58A6FF] border-[#0A66C2]/30'
};
const Chip = ({ tone = 'info', children }) => <span className={`px-2.5 py-0.5 rounded-full text-[11px] font-semibold border ${chipTone[tone]}`}>{children}</span>;
const dangerBtn = 'inline-flex items-center gap-1 px-3 py-1.5 rounded-full text-xs font-semibold text-red-600 bg-red-500/10 hover:bg-red-500/20 disabled:opacity-50';

function Panel({ title, intro, action, children }) {
  return (
    <section className="linkedin-card p-4 sm:p-5 space-y-3">
      <div className="pb-3 border-b border-[#E0DFDC] dark:border-[#30363D] flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="font-bold text-base text-[#191919] dark:text-white">{title}</h2>
          {intro && <p className={`${muted} mt-0.5`}>{intro}</p>}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}
const Spinner = () => (
  <div className="py-6 flex justify-center">
    <Loader2 className="w-5 h-5 animate-spin text-[#0A66C2]" />
  </div>
);
const askReason = (question) => {
  const reason = window.prompt(question, '');
  if (reason === null) return null;
  return reason.trim();
};

// ---------------------------------------------------------------------------
// Signing keys
// ---------------------------------------------------------------------------
const KEYRING_TONE = { healthy: 'good', empty: 'good', 'not-initialized': 'warn', 'kek-missing': 'bad', 'kek-rejected': 'bad', 'kek-incorrect': 'bad', undecryptable: 'bad', corrupt: 'bad' };
const STATUS_TONE = { active: 'good', retired: 'info', compromised: 'bad' };

export function KeysPanel({ institutions, onNotify }) {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState('');
  const load = useCallback(async () => {
    try {
      setData(await apiJson('/api/operator/keys'));
    } catch (err) {
      onNotify?.(err.message);
    }
  }, [onNotify]);
  useEffect(() => {
    load();
  }, [load]);
  const act = async (key, url, body, question) => {
    const reason = askReason(question);
    if (reason === null) return;
    if (reason.length < 3) return onNotify?.('Give a reason of at least a few words (it is recorded in the audit log).');
    setBusy(key);
    try {
      const result = await apiJson(url, { method: 'POST', body: { ...body, reason } });
      onNotify?.(result.message || 'Done.');
      await load();
    } catch (err) {
      onNotify?.(err.message);
    } finally {
      setBusy('');
    }
  };
  const registry = data?.registry || [];
  const active = institutions.filter((i) => i.status === 'active');
  return (
    <Panel
      title="Institution signing keys"
      intro="Each institution signs credentials with its own key. Private keys stay encrypted in the server keyring; only public keys are shown here. Every action needs a reason and is recorded in the audit log."
      action={
        <button type="button" onClick={load} className="linkedin-btn-neutral text-xs py-1.5 px-3">
          <RefreshCw className="w-3.5 h-3.5" /> Refresh
        </button>
      }
    >
      {!data ? (
        <Spinner />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="font-semibold">Keyring:</span>
            <Chip tone={KEYRING_TONE[data.keyring.state] || 'warn'}>{data.keyring.state}</Chip>
            {data.binding && (
              <>
                <span className="font-semibold ml-2">Database binding:</span>
                <Chip tone={data.binding.usable ? 'good' : 'bad'}>{data.binding.state}</Chip>
              </>
            )}
            {data.keyring.issuingDisabled && <Chip tone="warn">verification-only mode</Chip>}
          </div>
          {(data.keyring.message || (!data.binding?.usable && data.binding?.message)) && (
            <p className={muted}>{!data.binding?.usable && data.binding?.message ? data.binding.message : data.keyring.message}</p>
          )}
          {(() => {
            const withKeys = active.filter((i) => registry.some((k) => k.institutionId === i.id));
            const without = active.filter((i) => !registry.some((k) => k.institutionId === i.id));
            const rows = (list) => list.map((inst) => {
              const keys = registry.filter((k) => k.institutionId === inst.id);
              const current = keys.find((k) => k.status === 'active');
              return (
                <li key={inst.id} className="py-3 space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="text-sm font-bold">
                        {inst.name} <span className={muted}>({inst.code})</span>
                      </p>
                      <p className={muted}>{current ? <span className="font-mono">{current.keyId}</span> : keys.length ? 'No active key (see history below).' : 'No signing key yet — this institution cannot issue credentials.'}</p>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {!current && (
                        <button type="button" disabled={Boolean(busy)} className="linkedin-btn-primary text-xs py-1.5 px-3.5" onClick={() => act(`init:${inst.id}`, `/api/operator/institutions/${inst.id}/keys/initialize`, {}, `Reason for setting up a signing key for ${inst.name}:`)}>
                          {busy === `init:${inst.id}` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <KeyRound className="w-3.5 h-3.5" />} {keys.length ? 'Set up new key' : 'Set up first key'}
                        </button>
                      )}
                      {current && (
                        <>
                          <button type="button" disabled={Boolean(busy)} className="linkedin-btn-neutral text-xs py-1.5 px-3" onClick={() => act(`rot:${inst.id}`, `/api/operator/institutions/${inst.id}/keys/rotate`, {}, `Reason for rotating ${inst.name}'s key (the old key keeps verifying):`)}>
                            {busy === `rot:${inst.id}` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <RotateCw className="w-3.5 h-3.5 text-[#0A66C2]" />} Rotate
                          </button>
                          <button type="button" disabled={Boolean(busy)} className={dangerBtn} onClick={() => act(`comp:${current.keyId}`, '/api/operator/keys/compromised', { keyId: current.keyId }, `Mark ${current.keyId} as COMPROMISED? Every credential it signed stops verifying. Reason:`)}>
                            {busy === `comp:${current.keyId}` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ShieldAlert className="w-3.5 h-3.5" />} Mark compromised
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                  {keys.length > 0 && (
                    <ul className="text-xs space-y-0.5">
                      {keys.map((k) => (
                        <li key={k.keyId} className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono">{k.keyId}</span>
                          <Chip tone={STATUS_TONE[k.status] || 'info'}>{k.status}</Chip>
                          {k.inKeyring === false && <Chip tone="warn">not in keyring</Chip>}
                          <span className={muted}>· created {fmt(k.createdAt)}{k.compromisedAt ? ` · compromised ${fmt(k.compromisedAt)}` : k.retiredAt ? ` · retired ${fmt(k.retiredAt)}` : ''}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              );
            });
            return (
              <>
                {withKeys.length === 0 && <p className={`${muted} py-2`}>No institution has a signing key yet.</p>}
                <ul className="divide-y divide-[#E0DFDC] dark:divide-[#30363D]">{rows(withKeys)}</ul>
                {without.length > 0 && (
                  <details className="pt-2">
                    <summary className="text-xs font-semibold text-[#666666] dark:text-[#8B949E] cursor-pointer">Institutions without a signing key ({without.length})</summary>
                    <ul className="divide-y divide-[#E0DFDC] dark:divide-[#30363D]">{rows(without)}</ul>
                  </details>
                )}
              </>
            );
          })()}
        </>
      )}
    </Panel>
  );
}

// ---------------------------------------------------------------------------
// Blockchain (local Hyperledger Besu)
// ---------------------------------------------------------------------------
export function BlockchainPanel({ institutions, onNotify }) {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState('');
  const [credentialId, setCredentialId] = useState('');
  const load = useCallback(async () => {
    try {
      setData(await apiJson('/api/operator/blockchain/status'));
    } catch (err) {
      onNotify?.(err.message);
    }
  }, [onNotify]);
  useEffect(() => {
    load();
  }, [load]);
  const register = async (inst) => {
    const reason = askReason(`Reason for registering ${inst.name} as an issuer on the blockchain:`);
    if (reason === null) return;
    if (reason.length < 3) return onNotify?.('Give a reason of at least a few words.');
    setBusy(`reg:${inst.id}`);
    try {
      const r = await apiJson(`/api/operator/blockchain/institutions/${inst.id}/register`, { method: 'POST', body: { reason } });
      onNotify?.(r.message || 'Registered.');
      await load();
    } catch (err) {
      onNotify?.(err.message);
    } finally {
      setBusy('');
    }
  };
  const anchor = async (e) => {
    e.preventDefault();
    const id = credentialId.trim();
    if (!id) return;
    setBusy('anchor');
    try {
      const r = await apiJson(`/api/operator/blockchain/credentials/${encodeURIComponent(id)}/anchor`, { method: 'POST', body: {} });
      onNotify?.(r.message || `Blockchain status: ${r.chain?.status || 'submitted'}.`);
    } catch (err) {
      onNotify?.(err.message);
    } finally {
      setBusy('');
    }
  };
  const health = data?.health || {};
  const enabled = data && data.state === 'configured';
  const listed = new Map((data?.institutions || []).map((i) => [i.id, i]));
  const candidates = institutions.filter((i) => i.status === 'active' && listed.get(i.id)?.issuerDid);
  return (
    <Panel
      title="Blockchain (local Hyperledger Besu)"
      intro="Only a credential hash and a pseudonymous reference are written on-chain — never personal data. Nothing is shown as confirmed until its transaction is mined."
      action={
        <button type="button" onClick={load} className="linkedin-btn-neutral text-xs py-1.5 px-3">
          <RefreshCw className="w-3.5 h-3.5" /> Refresh
        </button>
      }
    >
      {!data ? (
        <Spinner />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="font-semibold">Provider:</span>
            <Chip tone={enabled ? 'good' : 'warn'}>{data.provider === 'off' ? 'off' : `${data.provider} (${data.state})`}</Chip>
            {enabled && (
              <>
                <span className="font-semibold ml-2">Node:</span>
                <Chip tone={health.state === 'ok' ? 'good' : 'bad'}>{health.state === 'ok' ? `block ${health.blockNumber} · ${health.validators ?? '?'} validators` : health.state}</Chip>
              </>
            )}
          </div>
          {!enabled && <p className={muted}>The blockchain layer is turned off on this server, so nothing is registered on-chain. Signatures still prove authenticity.</p>}
          {enabled && health.state !== 'ok' && <p className={muted}>{health.message || 'The node is not reachable. New credentials are signed but their registration is reported as failed (never as confirmed).'}</p>}
          {enabled && data.contract?.address && (
            <p className={muted}>
              Registry contract <span className="font-mono">{data.contract.address}</span> on chain {data.contract.chainId}
              {health.credentialCount !== undefined ? ` · ${health.credentialCount} credential record(s)` : ''}
            </p>
          )}
          {enabled && (
            <>
              <ul className="divide-y divide-[#E0DFDC] dark:divide-[#30363D]">
                {candidates.length === 0 && <li className={`${muted} py-3`}>No institution has a signing key yet; set one up first.</li>}
                {candidates.map((inst) => {
                  const chain = listed.get(inst.id)?.chain;
                  return (
                    <li key={inst.id} className="py-3 flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <p className="text-sm font-bold">{inst.name}</p>
                        <p className={muted}>{chain ? <>Issuer <span className="font-mono">{chain.issuerAddress}</span> · {chain.enabled === false ? 'disabled' : 'enabled'}{chain.blockNumber ? ` · block ${chain.blockNumber}` : ''}</> : 'Not registered as an issuer yet.'}</p>
                      </div>
                      {chain ? (
                        <Chip tone={chain.enabled === false ? 'warn' : 'good'}>{chain.enabled === false ? 'issuer disabled' : 'registered issuer'}</Chip>
                      ) : (
                        <button type="button" disabled={Boolean(busy)} onClick={() => register(inst)} className="linkedin-btn-primary text-xs py-1.5 px-3.5">
                          {busy === `reg:${inst.id}` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Link2 className="w-3.5 h-3.5" />} Register issuer
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
              <form onSubmit={anchor} className="flex flex-wrap items-center gap-2 pt-1">
                <input value={credentialId} onChange={(e) => setCredentialId(e.target.value)} placeholder="Credential id (e.g. vc-1a2b3c4d)" className="linkedin-input w-auto flex-1 min-w-[200px] text-xs" />
                <button type="submit" disabled={busy === 'anchor' || !credentialId.trim()} className="linkedin-btn-neutral text-xs py-1.5 px-3">
                  {busy === 'anchor' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Link2 className="w-3.5 h-3.5 text-[#0A66C2]" />} Register / re-check on-chain
                </button>
              </form>
            </>
          )}
        </>
      )}
    </Panel>
  );
}

// ---------------------------------------------------------------------------
// Public IPFS assets
// ---------------------------------------------------------------------------
const readAsBase64 = (file) =>
  new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = () => reject(new Error('Could not read the file.'));
    r.readAsDataURL(file);
  });

export function IpfsPanel({ onNotify }) {
  const [status, setStatus] = useState(null);
  const [assets, setAssets] = useState(null);
  const [busy, setBusy] = useState('');
  const [form, setForm] = useState({ category: '', assetKey: '', purpose: '', file: null, isPublic: false, noPersonalData: false, notOriginal: false });
  const load = useCallback(async () => {
    try {
      const s = await apiJson('/api/operator/ipfs/status');
      setStatus(s);
      setAssets(s.enabled ? (await apiJson('/api/operator/ipfs/assets')).assets : []);
    } catch (err) {
      onNotify?.(err.message);
    }
  }, [onNotify]);
  useEffect(() => {
    load();
  }, [load]);
  const upload = async (e) => {
    e.preventDefault();
    if (!form.file || !form.category || !form.assetKey.trim()) return onNotify?.('Choose a category, give an asset key and pick a file.');
    setBusy('upload');
    try {
      const fileBase64 = await readAsBase64(form.file);
      const r = await apiJson('/api/operator/ipfs/assets', {
        method: 'POST',
        body: {
          fileBase64,
          fileName: form.file.name,
          mimeType: form.file.type,
          category: form.category,
          assetKey: form.assetKey.trim(),
          purpose: form.purpose,
          attestation: { dataClassification: form.isPublic ? 'public' : 'unknown', containsPersonalData: form.noPersonalData ? false : null, notAnOriginalCertificate: form.notOriginal }
        }
      });
      onNotify?.(r.message || `Published as ${r.asset?.cid}.`);
      setForm({ category: '', assetKey: '', purpose: '', file: null, isPublic: false, noPersonalData: false, notOriginal: false });
      await load();
    } catch (err) {
      onNotify?.(err.message);
    } finally {
      setBusy('');
    }
  };
  const verify = async (a) => {
    setBusy(`v:${a.id}`);
    try {
      const r = await apiJson(`/api/operator/ipfs/assets/${a.id}/verify`, { method: 'POST', body: {} });
      onNotify?.(r.ok ? 'The content retrieved from IPFS matches its recorded hash.' : `Integrity problem: ${(r.problems || []).join('; ')}`);
      await load();
    } catch (err) {
      onNotify?.(err.message);
    } finally {
      setBusy('');
    }
  };
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.type === 'file' ? e.target.files?.[0] || null : e.target.value }));
  const attested = form.isPublic && form.noPersonalData && form.notOriginal;
  return (
    <Panel
      title="Public IPFS assets"
      intro="Only explicitly approved public, non-personal content may be published (templates, logos, public metadata). Original certificates, personal data and secrets are refused. IPFS content is public and effectively permanent."
      action={
        <button type="button" onClick={load} className="linkedin-btn-neutral text-xs py-1.5 px-3">
          <RefreshCw className="w-3.5 h-3.5" /> Refresh
        </button>
      }
    >
      {!status ? (
        <Spinner />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="font-semibold">Provider:</span>
            <Chip tone={status.enabled ? 'good' : 'warn'}>{status.enabled ? status.provider : 'off'}</Chip>
            {status.enabled && <Chip tone={status.uploadsAllowed ? 'good' : 'warn'}>{status.uploadsAllowed ? 'uploads allowed' : 'uploads not approved'}</Chip>}
            {status.provider === 'mock' && <Chip tone="info">local mock — nothing leaves this computer</Chip>}
          </div>
          {!status.enabled && <p className={muted}>IPFS is turned off on this server. Nothing is published; every certificate workflow works without it.</p>}
          {status.enabled && (
            <>
              <ul className="divide-y divide-[#E0DFDC] dark:divide-[#30363D]">
                {assets?.length === 0 && <li className={`${muted} py-3`}>No assets published yet.</li>}
                {(assets || []).map((a) => (
                  <li key={a.id} className="py-3 flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="text-sm font-bold">{status.categories?.[a.category]?.label || a.category}</p>
                      <p className={muted}>
                        <span className="font-mono">{a.cid}</span> · {a.mimeType} · {Math.round((a.size || 0) / 1024)} KB · {fmt(a.createdAt)}
                        {a.lastVerification ? ` · last check: ${a.lastVerification.ok ? 'intact' : 'PROBLEM'}` : ''}
                      </p>
                    </div>
                    <button type="button" disabled={Boolean(busy)} onClick={() => verify(a)} className="linkedin-btn-neutral text-xs py-1.5 px-3">
                      {busy === `v:${a.id}` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5 text-[#0A66C2]" />} Verify integrity
                    </button>
                  </li>
                ))}
              </ul>
              {status.uploadsAllowed && (
                <form onSubmit={upload} className="space-y-2 pt-2 border-t border-[#E0DFDC] dark:border-[#30363D]">
                  <p className="text-xs font-semibold">Publish an approved public asset</p>
                  <div className="flex flex-wrap gap-2">
                    <select value={form.category} onChange={set('category')} className="linkedin-input w-auto text-xs" aria-label="Asset category">
                      <option value="">Category…</option>
                      {Object.entries(status.categories || {}).map(([k, v]) => (
                        <option key={k} value={k}>
                          {v.label}
                        </option>
                      ))}
                    </select>
                    <input value={form.assetKey} onChange={set('assetKey')} placeholder="Asset key, e.g. utm-logo" aria-label="Asset key" className="linkedin-input w-auto min-w-[160px] text-xs font-mono" />
                    <input value={form.purpose} onChange={set('purpose')} placeholder="Purpose (optional)" className="linkedin-input w-auto flex-1 min-w-[160px] text-xs" />
                    <input type="file" onChange={set('file')} className="text-xs" aria-label="Asset file" />
                  </div>
                  <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={form.isPublic} onChange={set('isPublic')} /> This content is public.</label>
                  <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={form.noPersonalData} onChange={set('noPersonalData')} /> It contains no personal data.</label>
                  <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={form.notOriginal} onChange={set('notOriginal')} /> It is not an original certificate.</label>
                  <button type="submit" disabled={!attested || busy === 'upload'} className="linkedin-btn-primary text-xs py-1.5 px-3.5">
                    {busy === 'upload' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />} Publish to IPFS
                  </button>
                </form>
              )}
            </>
          )}
        </>
      )}
    </Panel>
  );
}
