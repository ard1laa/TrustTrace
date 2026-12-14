import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Building2, Landmark, Inbox, Users, Plus, Check, X, Loader2, ShieldCheck, Link2, AlertTriangle, History, Pencil, FileText, KeyRound, Boxes, Globe } from 'lucide-react';
import { KeysPanel, BlockchainPanel, IpfsPanel } from './OperatorSystemPanels.jsx';
import OriginalViewerModal from '../components/OriginalViewerModal.jsx';
import { apiJson } from '../lib/api.js';
import AccessRequestsPanel from '../components/AccessRequestsPanel.jsx';

// Platform Operator dashboard: the institution registry, institution
// requests, the first registrar of each institution, and accounts the
// migration left without an institution. Built from the same cards, tabs,
// chips and buttons as the other portals.
const TABS = [
  { id: 'requests', label: 'Institution Requests', icon: Inbox },
  { id: 'registry', label: 'Institution Registry', icon: Landmark },
  { id: 'accounts', label: 'Registrar & Recruiter Accounts', icon: ShieldCheck },
  { id: 'unlinked', label: 'Unlinked Accounts', icon: Link2 },
  { id: 'reviews', label: 'Escalated Reviews', icon: AlertTriangle },
  { id: 'audit', label: 'Audit Log', icon: History },
  // Stage 14: system tools that were API-only before.
  { id: 'keys', label: 'Signing Keys', icon: KeyRound },
  { id: 'chain', label: 'Blockchain', icon: Boxes },
  { id: 'ipfs', label: 'Public IPFS', icon: Globe }
];

const fmt = (iso) => (iso ? new Date(iso).toLocaleString() : '');

// Certificates the two institutions disagreed on: the Operator decides.
function ReviewsPanel({ onNotify, onChanged }) {
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState('');
  const [viewingOriginal, setViewingOriginal] = useState(null);
  const load = useCallback(async () => {
    try {
      setData(await apiJson('/api/operator/reviews'));
    } catch (err) {
      onNotify?.(err.message);
    }
  }, [onNotify]);
  useEffect(() => {
    load();
  }, [load]);
  const decide = async (c, decision) => {
    const reason = window.prompt(`Reason for the final decision to ${decision} "${c.achievementTitle}" (recorded and shown to the student):`, '');
    if (reason === null) return;
    if (reason.trim().length < 3) return onNotify?.('Give a reason of at least a few words.');
    setBusy(`${c.id}:${decision}`);
    try {
      const result = await apiJson(`/api/operator/reviews/${c.id}/decision`, { method: 'POST', body: { decision, reason: reason.trim() } });
      onNotify?.(result.message);
      await load();
      onChanged?.();
    } catch (err) {
      onNotify?.(err.message);
    } finally {
      setBusy('');
    }
  };
  const row = (c, open) => (
    <li key={c.id} className="py-3.5 space-y-1.5">
      <p className="text-sm font-bold">{c.achievementTitle}</p>
      <p className="text-xs text-[#666666] dark:text-[#8B949E]">
        {c.studentName} • student of {c.studentInstitution?.name || 'no institution'} • organiser: {c.organiserInstitution?.name || c.issuingOrganization}
      </p>
      {c.scanner?.reviewReasons?.length > 0 && <p className="text-[11px] text-amber-800 dark:text-amber-300">Scanner: {c.scanner.reviewReasons.join(' • ')}</p>}
      <ul className="text-xs space-y-0.5">
        {(c.review?.decisions || []).map((d) => (
          <li key={d.id}>
            • {d.institutionId === c.studentInstitution?.id ? c.studentInstitution?.name : c.organiserInstitution?.name} ({d.role === 'organiser' ? 'organiser' : 'student’s institution'}):{' '}
            <b>{d.decision === 'approve' ? 'approved' : 'rejected'}</b> — “{d.reason}” <span className="text-[#666666] dark:text-[#8B949E]">· {fmt(d.at)}</span>
          </li>
        ))}
      </ul>
      {c.review?.final && (
        <p className="text-xs font-semibold">
          Final decision: {c.review.final.decision === 'approve' ? 'approved' : 'rejected'} — “{c.review.final.reason}” · {fmt(c.review.final.at)}
        </p>
      )}
      {c.original?.available && !open && (
        <button type="button" onClick={() => setViewingOriginal(c)} className="linkedin-btn-neutral text-xs py-1.5 px-3">
          <FileText className="w-3.5 h-3.5 text-[#0A66C2]" /> Original
        </button>
      )}
      {open && (
        <div className="flex gap-2 pt-1">
          {c.original?.available && (
            <button type="button" onClick={() => setViewingOriginal(c)} className="linkedin-btn-neutral text-xs py-1.5 px-3">
              <FileText className="w-3.5 h-3.5 text-[#0A66C2]" /> Original
            </button>
          )}
          <button type="button" disabled={Boolean(busy)} onClick={() => decide(c, 'approve')} className="linkedin-btn-primary text-xs py-1.5 px-3.5">
            {busy === `${c.id}:approve` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />} Approve (final)
          </button>
          <button
            type="button"
            disabled={Boolean(busy)}
            onClick={() => decide(c, 'reject')}
            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full text-xs font-semibold text-red-600 bg-red-500/10 hover:bg-red-500/20"
          >
            {busy === `${c.id}:reject` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <X className="w-3.5 h-3.5" />} Reject (final)
          </button>
        </div>
      )}
    </li>
  );
  return (
    <section className="linkedin-card p-4 sm:p-5 space-y-3">
      <div className="pb-3 border-b border-[#E0DFDC] dark:border-[#30363D]">
        <h2 className="font-bold text-base text-[#191919] dark:text-white">Escalated reviews ({data?.escalated?.length || 0})</h2>
        <p className="text-xs text-[#666666] dark:text-[#8B949E] mt-0.5">
          The student’s institution and the event organiser disagreed. Your decision is final; theirs stay on record. While a case is open the certificate is hidden from public sharing.
          {data?.awaitingInstitution ? ` ${data.awaitingInstitution} draft(s) are waiting for their student to choose an institution.` : ''}
        </p>
      </div>
      {!data ? (
        <div className="py-6 flex justify-center">
          <Loader2 className="w-5 h-5 animate-spin text-[#0A66C2]" />
        </div>
      ) : data.escalated.length === 0 ? (
        <p className="text-xs text-[#666666] dark:text-[#8B949E] py-4 text-center">No disagreements to decide.</p>
      ) : (
        <ul className="divide-y divide-[#E0DFDC] dark:divide-[#30363D]">{data.escalated.map((c) => row(c, true))}</ul>
      )}
      {data?.resolved?.length > 0 && (
        <details className="pt-2">
          <summary className="text-xs font-semibold text-[#666666] dark:text-[#8B949E] cursor-pointer">Decided ({data.resolved.length})</summary>
          <ul className="divide-y divide-[#E0DFDC] dark:divide-[#30363D]">{data.resolved.map((c) => row(c, false))}</ul>
        </details>
      )}
      {viewingOriginal && (
        <OriginalViewerModal isOpen credential={viewingOriginal} onClose={() => setViewingOriginal(null)} onNotify={onNotify} />
      )}
    </section>
  );
}

const AUDIT_GROUPS = [
  ['', 'All events'],
  ['auth', 'Sign-in & account security'],
  ['account', 'Account approvals & deletion'],
  ['institution', 'Institutions'],
  ['institution_request', 'Institution requests'],
  ['user', 'Institution links'],
  ['credential', 'Credentials & reviews'],
  ['logo_registry', 'Logo & stamp registry'],
  ['institution_key', 'Signing keys'],
  ['keyring', 'Keyring'],
  ['security', 'Denied attempts'],
  ['system', 'System']
];

// Read-only view of the hash-chained audit log, with an integrity check.
function AuditPanel({ institutions, onNotify }) {
  const [filters, setFilters] = useState({ action: '', institutionId: '' });
  const [entries, setEntries] = useState(null);
  const [head, setHead] = useState(null);
  const [check, setCheck] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      const q = new URLSearchParams(Object.entries({ ...filters, limit: 200 }).filter(([, v]) => v)).toString();
      const data = await apiJson(`/api/operator/audit?${q}`);
      setEntries(data.entries);
      setHead({ ...data.head, total: data.total });
    } catch (err) {
      onNotify?.(err.message);
    }
  }, [filters, onNotify]);
  useEffect(() => {
    load();
  }, [load]);
  const verify = async () => {
    setBusy(true);
    try {
      setCheck(await apiJson('/api/operator/audit/verify'));
    } catch (err) {
      onNotify?.(err.message);
    } finally {
      setBusy(false);
    }
  };
  const instName = (id) => institutions.find((i) => i.id === id)?.code || '';
  return (
    <section className="linkedin-card p-4 sm:p-5 space-y-3">
      <div className="pb-3 border-b border-[#E0DFDC] dark:border-[#30363D] flex flex-col sm:flex-row sm:items-end justify-between gap-3">
        <div className="min-w-0">
          <h2 className="font-bold text-base text-[#191919] dark:text-white">Audit log {head ? `(${head.total})` : ''}</h2>
          <p className="text-xs text-[#666666] dark:text-[#8B949E] mt-0.5">
            Append-only: entries can’t be edited or deleted, and each is chained to the one before by its hash. A chain alone can’t stop someone with full database access from rewriting it; anchoring the head hash externally (e.g. on Besu) is a later stage.
          </p>
          {head?.hash && <p className="text-[11px] font-mono text-[#666666] dark:text-[#8B949E] mt-1 break-all">Head #{head.seq}: {head.hash}</p>}
        </div>
        <button type="button" onClick={verify} disabled={busy} className="linkedin-btn-neutral text-xs py-1.5 px-3 shrink-0">
          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ShieldCheck className="w-3.5 h-3.5" />} Verify chain
        </button>
      </div>
      {check && (
        <p className={`text-xs font-semibold ${check.ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-600'}`}>
          {check.ok ? `Chain intact: all ${check.count} entries verify.` : `Chain broken: ${check.problems.map((p) => `#${p.seq} ${p.problem}`).join('; ')}`}
        </p>
      )}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <select value={filters.action} onChange={(e) => setFilters({ ...filters, action: e.target.value })} className="linkedin-input text-xs py-2">
          {AUDIT_GROUPS.map(([v, label]) => (
            <option key={v} value={v}>
              {label}
            </option>
          ))}
        </select>
        <select value={filters.institutionId} onChange={(e) => setFilters({ ...filters, institutionId: e.target.value })} className="linkedin-input text-xs py-2">
          <option value="">All institutions</option>
          {institutions.map((i) => (
            <option key={i.id} value={i.id}>
              {i.code} · {i.name}
            </option>
          ))}
        </select>
      </div>
      {!entries ? (
        <div className="py-6 flex justify-center">
          <Loader2 className="w-5 h-5 animate-spin text-[#0A66C2]" />
        </div>
      ) : entries.length === 0 ? (
        <p className="text-xs text-[#666666] dark:text-[#8B949E] py-4 text-center">No matching entries.</p>
      ) : (
        <ul className="divide-y divide-[#E0DFDC] dark:divide-[#30363D]">
          {entries.map((e) => (
            <li key={e.id} className="py-2.5 text-xs space-y-0.5 break-words">
              <p>
                <span className="font-mono text-[#666666] dark:text-[#8B949E] mr-2">#{e.seq}</span>
                <b>{e.action}</b>
                {e.decision ? <span> · {e.decision}</span> : null}
                {e.institutionId ? <span className="text-[#0A66C2] dark:text-[#58A6FF]"> · {instName(e.institutionId)}</span> : null}
              </p>
              <p className="text-[#666666] dark:text-[#8B949E]">
                {fmt(e.at)} · by {e.actor?.role}
                {e.actor?.id ? ` ${e.actor.id}` : ''}
                {e.target ? ` · ${e.target.type} ${e.target.id || ''}` : ''}
                {e.reason ? ` · “${e.reason}”` : ''}
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// Inline editor for one registry entry (name, acronym, code, category).
function InstitutionEditor({ institution, busy, onSave, onCancel }) {
  const [form, setForm] = useState({ name: institution.name, acronym: institution.acronym || '', code: institution.code, category: institution.category, reason: '' });
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });
  return (
    <form
      className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-end pt-2"
      onSubmit={(e) => {
        e.preventDefault();
        onSave(form);
      }}
    >
      <div className="sm:col-span-6">
        <label className="block text-xs font-semibold mb-1">Name</label>
        <input required value={form.name} onChange={set('name')} className="linkedin-input text-xs py-2" />
      </div>
      <div className="sm:col-span-2">
        <label className="block text-xs font-semibold mb-1">Acronym</label>
        <input value={form.acronym} onChange={set('acronym')} className="linkedin-input text-xs py-2" />
      </div>
      <div className="sm:col-span-2">
        <label className="block text-xs font-semibold mb-1">Code</label>
        <input value={form.code} onChange={set('code')} className="linkedin-input text-xs py-2 font-mono" />
      </div>
      <div className="sm:col-span-2">
        <label className="block text-xs font-semibold mb-1">Category</label>
        <select value={form.category} onChange={set('category')} className="linkedin-input text-xs py-2">
          <option value="IPTA">IPTA</option>
          <option value="IPTS">IPTS</option>
        </select>
      </div>
      <div className="sm:col-span-9">
        <label className="block text-xs font-semibold mb-1">Reason (recorded in the audit log)</label>
        <input value={form.reason} onChange={set('reason')} placeholder="e.g. official name change" className="linkedin-input text-xs py-2" />
      </div>
      <div className="sm:col-span-3 flex gap-2">
        <button type="submit" disabled={Boolean(busy)} className="linkedin-btn-primary text-xs py-1.5 px-3">
          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />} Save
        </button>
        <button type="button" onClick={onCancel} className="linkedin-btn-neutral text-xs py-1.5 px-3">
          Cancel
        </button>
      </div>
      <p className="sm:col-span-12 text-[11px] text-[#666666] dark:text-[#8B949E]">Former names keep matching existing records; a replaced code is retired and never reused.</p>
    </form>
  );
}


const tabClass = (active) =>
  `flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${
    active ? 'bg-white dark:bg-[#1B1F23] text-[#0A66C2] dark:text-[#58A6FF] shadow-xs' : 'text-[#666666] dark:text-[#8B949E]'
  }`;

const Badge = ({ children }) => <span className="px-1.5 py-0.2 rounded-full bg-amber-500 text-white text-[10px] font-bold">{children}</span>;

const categoryChip = (category) => (
  <span className="chip bg-[#EBF3FB] dark:bg-[#0A66C2]/20 text-[#0A66C2] dark:text-[#58A6FF]">{category || 'Category not given'}</span>
);

function RequestRow({ request, institutions, busy, onDecide }) {
  const [category, setCategory] = useState(request.category || '');
  const [acronym, setAcronym] = useState('');
  const [existingId, setExistingId] = useState('');
  const [approveRequester, setApproveRequester] = useState(true);
  const registrars = request.requesters.filter((u) => u.role === 'admin');
  const pending = request.status === 'pending';
  return (
    <li className="py-3.5 space-y-2.5">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm font-bold">{request.name}</p>
        {categoryChip(request.category)}
        {!pending && (
          <span className={`chip ${request.status === 'approved' ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' : 'bg-red-500/10 text-red-700 dark:text-red-300'}`}>
            {request.status === 'approved' ? `Approved · ${request.institution?.code || ''}` : 'Rejected'}
          </span>
        )}
      </div>
      <p className="text-xs text-[#666666] dark:text-[#8B949E]">
        Requested {new Date(request.createdAt).toLocaleDateString()} by{' '}
        {request.requesters.length
          ? request.requesters.map((u) => `${u.name} (${u.role === 'admin' ? 'registrar' : u.role}, ${u.email})`).join('; ')
          : 'an account that no longer exists'}
        {request.note ? ` · Note: ${request.note}` : ''}
      </p>
      {pending && (
        <div className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-end">
          <div className="sm:col-span-3">
            <label className="block text-xs font-semibold mb-1">Category</label>
            <select value={category} onChange={(e) => setCategory(e.target.value)} className="linkedin-input text-xs py-2" disabled={Boolean(existingId)}>
              <option value="">Choose…</option>
              <option value="IPTA">IPTA (public)</option>
              <option value="IPTS">IPTS (private)</option>
            </select>
          </div>
          <div className="sm:col-span-3">
            <label className="block text-xs font-semibold mb-1">Acronym (optional)</label>
            <input value={acronym} onChange={(e) => setAcronym(e.target.value)} placeholder="e.g. KUC" className="linkedin-input text-xs py-2" disabled={Boolean(existingId)} />
          </div>
          <div className="sm:col-span-6">
            <label className="block text-xs font-semibold mb-1">Already registered under another name?</label>
            <select value={existingId} onChange={(e) => setExistingId(e.target.value)} className="linkedin-input text-xs py-2">
              <option value="">No — add as a new institution (new code)</option>
              {institutions
                .filter((i) => i.status === 'active')
                .map((i) => (
                  <option key={i.id} value={i.id}>
                    Link to {i.code} · {i.name}
                  </option>
                ))}
            </select>
          </div>
          {registrars.length > 0 && (
            <label className="sm:col-span-12 flex items-center gap-2 text-xs">
              <input type="checkbox" checked={approveRequester} onChange={(e) => setApproveRequester(e.target.checked)} className="w-4 h-4 accent-[#0A66C2]" />
              Also approve {registrars.map((u) => u.name).join(', ')} as this institution’s first registrar{registrars.length > 1 ? 's' : ''}
            </label>
          )}
          <div className="sm:col-span-12 flex gap-2">
            <button
              type="button"
              disabled={Boolean(busy) || (!existingId && !category)}
              onClick={() => onDecide(request, 'approve', { category, acronym, existingInstitutionId: existingId || undefined, approveRequester })}
              className="linkedin-btn-primary text-xs py-1.5 px-3.5"
            >
              {busy === `${request.id}:approve` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
              {existingId ? 'Approve & link' : 'Approve & assign code'}
            </button>
            <button
              type="button"
              disabled={Boolean(busy)}
              onClick={() => onDecide(request, 'reject')}
              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full text-xs font-semibold text-red-600 bg-red-500/10 hover:bg-red-500/20"
            >
              {busy === `${request.id}:reject` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <X className="w-3.5 h-3.5" />} Reject
            </button>
          </div>
        </div>
      )}
    </li>
  );
}

export default function OperatorPortal({ operator, refreshSignal, onReviewAccess, onNotify }) {
  const [tab, setTab] = useState('requests');
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState('');
  const [newInst, setNewInst] = useState({ name: '', acronym: '', category: 'IPTS' });
  const [linkChoice, setLinkChoice] = useState({});
  const [editing, setEditing] = useState('');

  const load = useCallback(async () => {
    try {
      setData(await apiJson('/api/operator/overview'));
    } catch (err) {
      onNotify?.(err.message);
    }
  }, [onNotify]);

  useEffect(() => {
    load();
  }, [load, refreshSignal]);

  const run = async (key, fn) => {
    setBusy(key);
    try {
      const result = await fn();
      if (result?.institutions) setData((d) => ({ ...d, ...result }));
      else await load();
      if (result?.message) onNotify?.(result.message);
    } catch (err) {
      onNotify?.(err.message);
    } finally {
      setBusy('');
    }
  };

  const decide = (request, decision, extra = {}) => {
    let note = '';
    if (decision === 'reject') {
      note = window.prompt(`Reason for rejecting "${request.name}" (shown to the requester):`, 'We could not confirm this institution.');
      if (note === null) return;
    }
    run(`${request.id}:${decision}`, () =>
      apiJson(`/api/operator/institution-requests/${request.id}/decision`, { method: 'POST', body: { decision, note, ...extra } })
    );
  };

  const institutions = data?.institutions || [];
  const requests = data?.requests || [];
  const pendingRequests = requests.filter((r) => r.status === 'pending');
  const doneRequests = requests.filter((r) => r.status !== 'pending');
  const accessRequests = data?.accessRequests || [];
  const unlinked = data?.unlinked || [];
  const counts = useMemo(
    () => ({ active: institutions.filter((i) => i.status === 'active').length, total: institutions.length }),
    [institutions]
  );

  return (
    <div className="space-y-5 pb-20 md:pb-10">
      <section className="linkedin-card p-4 sm:p-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-xl bg-[#0A66C2] text-white flex items-center justify-center shrink-0">
              <Building2 className="w-6 h-6" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-base sm:text-lg font-bold text-[#191919] dark:text-white">{operator?.name || 'Platform Operator'}</h1>
                <span className="px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-[#EBF3FB] text-[#0A66C2] dark:bg-[#0A66C2]/20 dark:text-[#58A6FF] border border-[#0A66C2]/30">
                  Platform Operator
                </span>
              </div>
              <p className="text-xs text-[#666666] dark:text-[#8B949E]">
                {counts.active} active of {counts.total} registered institutions • {pendingRequests.length} pending request{pendingRequests.length === 1 ? '' : 's'}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 bg-[#F4F2EE] dark:bg-[#0D1117] p-1 rounded-xl border border-[#E0DFDC] dark:border-[#30363D]">
            {TABS.map(({ id, label, icon: Icon }) => (
              <button key={id} onClick={() => setTab(id)} className={tabClass(tab === id)}>
                <Icon className="w-3.5 h-3.5" />
                <span>{label}</span>
                {id === 'requests' && pendingRequests.length > 0 && <Badge>{pendingRequests.length}</Badge>}
                {id === 'accounts' && accessRequests.filter((r) => r.accountStatus === 'pending_verification').length > 0 && (
                  <Badge>{accessRequests.filter((r) => r.accountStatus === 'pending_verification').length}</Badge>
                )}
                {id === 'unlinked' && unlinked.length > 0 && <Badge>{unlinked.length}</Badge>}
                {id === 'reviews' && data?.reviews?.escalated > 0 && <Badge>{data.reviews.escalated}</Badge>}
              </button>
            ))}
          </div>
        </div>
      </section>

      {!data ? (
        <section className="linkedin-card p-8 flex justify-center">
          <Loader2 className="w-5 h-5 animate-spin text-[#0A66C2]" />
        </section>
      ) : (
        <>
          {tab === 'requests' && (
            <section className="linkedin-card p-4 sm:p-5 space-y-3">
              <div className="pb-3 border-b border-[#E0DFDC] dark:border-[#30363D]">
                <h2 className="font-bold text-base text-[#191919] dark:text-white">Institution Requests ({pendingRequests.length})</h2>
                <p className="text-xs text-[#666666] dark:text-[#8B949E] mt-0.5">
                  Sent when someone chooses “My institution is not listed”. Approving adds the institution to the sign-up list with a new code, links everyone who asked for it, and can approve its first registrar.
                </p>
              </div>
              {pendingRequests.length === 0 ? (
                <p className="text-xs text-[#666666] dark:text-[#8B949E] py-4 text-center">No pending institution requests.</p>
              ) : (
                <ul className="divide-y divide-[#E0DFDC] dark:divide-[#30363D]">
                  {pendingRequests.map((r) => (
                    <RequestRow key={r.id} request={r} institutions={institutions} busy={busy} onDecide={decide} />
                  ))}
                </ul>
              )}
              {doneRequests.length > 0 && (
                <details className="pt-2">
                  <summary className="text-xs font-semibold text-[#666666] dark:text-[#8B949E] cursor-pointer">Reviewed requests ({doneRequests.length})</summary>
                  <ul className="divide-y divide-[#E0DFDC] dark:divide-[#30363D]">
                    {doneRequests.map((r) => (
                      <RequestRow key={r.id} request={r} institutions={institutions} busy={busy} onDecide={decide} />
                    ))}
                  </ul>
                </details>
              )}
            </section>
          )}

          {tab === 'registry' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
              <section className="linkedin-card p-4 sm:p-5 space-y-3 lg:col-span-8">
                <div className="pb-3 border-b border-[#E0DFDC] dark:border-[#30363D]">
                  <h2 className="font-bold text-base text-[#191919] dark:text-white">Institution Registry ({institutions.length})</h2>
                  <p className="text-xs text-[#666666] dark:text-[#8B949E] mt-0.5">
                    Codes are assigned by TrustTrace, never reused, and are not official government codes. Institutions are deactivated, never deleted.
                  </p>
                </div>
                <ul className="divide-y divide-[#E0DFDC] dark:divide-[#30363D]">
                  {institutions.map((i) => (
                    <li key={i.id} className="py-2.5">
                    <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-bold truncate">
                          <span className="font-mono text-[#0A66C2] dark:text-[#58A6FF] mr-2">{i.code}</span>
                          {i.name}
                          {i.acronym ? <span className="text-[#666666] dark:text-[#8B949E] font-semibold"> ({i.acronym})</span> : null}
                        </p>
                        <p className="text-xs text-[#666666] dark:text-[#8B949E]">
                          {i.category} • {i.activeRegistrars} active registrar{i.activeRegistrars === 1 ? '' : 's'} • {i.students} student{i.students === 1 ? '' : 's'}
                          {i.previousNames?.length ? ` • formerly ${i.previousNames.join(', ')}` : ''}
                          {i.previousCodes?.length ? ` • old codes ${i.previousCodes.join(', ')}` : ''}
                        </p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <button type="button" disabled={Boolean(busy)} onClick={() => setEditing(editing === i.id ? '' : i.id)} className="linkedin-btn-neutral text-xs py-1 px-3" title="Edit">
                          <Pencil className="w-3.5 h-3.5" />
                        </button>
                        <span className={`chip ${i.status === 'active' ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-300' : 'bg-black/5 dark:bg-white/5 text-[#666666] dark:text-[#8B949E]'}`}>
                          {i.status === 'active' ? 'Active' : 'Inactive'}
                        </span>
                        <button
                          type="button"
                          disabled={Boolean(busy)}
                          onClick={() =>
                            run(`inst:${i.id}`, () =>
                              apiJson(`/api/operator/institutions/${i.id}`, { method: 'PATCH', body: { status: i.status === 'active' ? 'inactive' : 'active' } })
                            )
                          }
                          className="linkedin-btn-neutral text-xs py-1 px-3"
                        >
                          {busy === `inst:${i.id}` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : i.status === 'active' ? 'Deactivate' : 'Activate'}
                        </button>
                      </div>
                    </div>
                    {editing === i.id && (
                      <InstitutionEditor
                        institution={i}
                        busy={busy === `edit:${i.id}`}
                        onCancel={() => setEditing('')}
                        onSave={(form) =>
                          run(`edit:${i.id}`, async () => {
                            const result = await apiJson(`/api/operator/institutions/${i.id}`, { method: 'PATCH', body: form });
                            setEditing('');
                            return result;
                          })
                        }
                      />
                    )}
                    </li>
                  ))}
                </ul>
              </section>
              <section className="linkedin-card p-4 sm:p-5 space-y-3 lg:col-span-4 self-start">
                <h2 className="font-bold text-base text-[#191919] dark:text-white">Add an institution</h2>
                <form
                  className="space-y-2.5"
                  onSubmit={(e) => {
                    e.preventDefault();
                    run('add', async () => {
                      const result = await apiJson('/api/operator/institutions', { method: 'POST', body: newInst });
                      setNewInst({ name: '', acronym: '', category: newInst.category });
                      return result;
                    });
                  }}
                >
                  <div>
                    <label className="block text-xs font-semibold mb-1">Category</label>
                    <select value={newInst.category} onChange={(e) => setNewInst({ ...newInst, category: e.target.value })} className="linkedin-input text-xs py-2">
                      <option value="IPTA">IPTA (public)</option>
                      <option value="IPTS">IPTS (private)</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold mb-1">Institution name</label>
                    <input required value={newInst.name} onChange={(e) => setNewInst({ ...newInst, name: e.target.value })} className="linkedin-input text-xs py-2" />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold mb-1">Acronym (optional)</label>
                    <input value={newInst.acronym} onChange={(e) => setNewInst({ ...newInst, acronym: e.target.value })} className="linkedin-input text-xs py-2" />
                  </div>
                  <button type="submit" disabled={Boolean(busy)} className="linkedin-btn-primary text-xs w-full">
                    {busy === 'add' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />} Add and assign code
                  </button>
                </form>
              </section>
            </div>
          )}

          {tab === 'accounts' && (
            <AccessRequestsPanel
              requests={accessRequests}
              onReview={async (userId, decision, note) => {
                await onReviewAccess(userId, decision, note);
                await load();
              }}
            />
          )}

          {tab === 'reviews' && <ReviewsPanel onNotify={onNotify} onChanged={load} />}

          {tab === 'audit' && <AuditPanel institutions={institutions} onNotify={onNotify} />}
          {tab === 'keys' && <KeysPanel institutions={institutions} onNotify={onNotify} />}
          {tab === 'chain' && <BlockchainPanel institutions={institutions} onNotify={onNotify} />}
          {tab === 'ipfs' && <IpfsPanel onNotify={onNotify} />}

          {tab === 'unlinked' && (
            <section className="linkedin-card p-4 sm:p-5 space-y-3">
              <div className="pb-3 border-b border-[#E0DFDC] dark:border-[#30363D]">
                <h2 className="font-bold text-base text-[#191919] dark:text-white flex items-center gap-2">
                  <Users className="w-4 h-4 text-[#0A66C2]" /> Accounts without an institution ({unlinked.length})
                </h2>
                <p className="text-xs text-[#666666] dark:text-[#8B949E] mt-0.5">
                  Their institution text didn’t exactly match the registry. Linking keeps the original text; registrars can only act on their institution once linked.
                </p>
              </div>
              {unlinked.length === 0 ? (
                <p className="text-xs text-[#666666] dark:text-[#8B949E] py-4 text-center">Every student and registrar is linked to an institution.</p>
              ) : (
                <ul className="divide-y divide-[#E0DFDC] dark:divide-[#30363D]">
                  {unlinked.map((u) => (
                    <li key={u.id} className="py-3 flex flex-col sm:flex-row sm:items-center gap-2">
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-bold truncate">{u.name}</p>
                        <p className="text-xs text-[#666666] dark:text-[#8B949E] truncate">
                          {u.role === 'admin' ? 'Registrar' : 'Student'} • {u.email} • typed: “{u.university || '—'}”
                        </p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0 sm:w-96">
                        <select value={linkChoice[u.id] || ''} onChange={(e) => setLinkChoice({ ...linkChoice, [u.id]: e.target.value })} className="linkedin-input text-xs py-1.5">
                          <option value="">Choose institution…</option>
                          {institutions
                            .filter((i) => i.status === 'active')
                            .map((i) => (
                              <option key={i.id} value={i.id}>
                                {i.code} · {i.name}
                              </option>
                            ))}
                        </select>
                        <button
                          type="button"
                          disabled={!linkChoice[u.id] || Boolean(busy)}
                          onClick={() =>
                            run(`link:${u.id}`, () => apiJson(`/api/operator/users/${u.id}/institution`, { method: 'POST', body: { institutionId: linkChoice[u.id] } }))
                          }
                          className="linkedin-btn-primary text-xs py-1.5 px-3"
                        >
                          {busy === `link:${u.id}` ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : 'Link'}
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}
        </>
      )}
    </div>
  );
}
