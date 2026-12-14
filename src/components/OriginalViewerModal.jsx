import React, { useEffect, useRef, useState } from 'react';
import { X, ZoomIn, ZoomOut, Maximize2, Download, ExternalLink, Loader2, FileText, Users, Lock } from 'lucide-react';
import { fetchOriginal, setOriginalSharing } from '../lib/api.js';

const formatSize = (bytes) => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);
const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];

// The original uploaded certificate (Stage 4). Opened through the authorised
// API only; the file stays in memory and is released when the viewer closes.
// The student (owner) also controls here whether approved recruiters may view it.
export default function OriginalViewerModal({ isOpen, onClose, credential, onNotify }) {
  const [state, setState] = useState({ loading: true, error: '', meta: null, url: '' });
  const [zoom, setZoom] = useState(null); // null = fit to width
  const [sharing, setSharing] = useState(null);
  const [saving, setSaving] = useState(false);
  const urlRef = useRef('');
  const credentialId = credential?.id;

  useEffect(() => {
    if (!isOpen || !credentialId) return undefined;
    let cancelled = false;
    setState({ loading: true, error: '', meta: null, url: '' });
    setZoom(null);
    fetchOriginal(credentialId)
      .then(({ meta, blob }) => {
        if (cancelled) return;
        const url = URL.createObjectURL(blob);
        urlRef.current = url;
        setSharing(meta.original.sharedWithRecruiters ?? null);
        setState({ loading: false, error: '', meta, url });
      })
      .catch((err) => !cancelled && setState({ loading: false, error: err.message || 'Could not open the original.', meta: null, url: '' }));
    return () => {
      cancelled = true;
      if (urlRef.current) URL.revokeObjectURL(urlRef.current);
      urlRef.current = '';
    };
  }, [isOpen, credentialId]);

  if (!isOpen) return null;
  const { meta, url } = state;
  const original = meta?.original;
  const isPdf = original?.mimeType === 'application/pdf';
  const isOwner = meta?.viewerRole === 'owner';

  const stepZoom = (dir) => {
    const current = zoom ?? 1;
    const next = dir > 0 ? ZOOM_STEPS.find((z) => z > current + 0.001) : [...ZOOM_STEPS].reverse().find((z) => z < current - 0.001);
    if (next) setZoom(next);
  };

  const download = () => {
    const a = document.createElement('a');
    a.href = url;
    a.download = original.fileName;
    a.click();
  };

  const toggleSharing = async () => {
    setSaving(true);
    try {
      const data = await setOriginalSharing(credentialId, !sharing);
      setSharing(data.credential.original.sharedWithRecruiters);
      onNotify?.(data.message);
    } catch (err) {
      onNotify?.(err.message || 'Could not change sharing.', { tone: 'warn' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal-panel max-w-4xl" role="dialog" aria-modal="true" aria-label="Original certificate">
        <div className="px-5 py-3.5 border-b border-[#E0DFDC] dark:border-[#30363D] flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h3 className="font-bold text-sm">Original certificate</h3>
            <p className="text-xs text-[#666666] dark:text-[#8B949E] truncate">{credential?.achievementTitle}</p>
          </div>
          <button onClick={onClose} className="p-1.5 rounded-full hover:bg-black/5 dark:hover:bg-white/5 text-[#666666]" aria-label="Close">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-4 sm:p-5 space-y-3">
          {state.loading ? (
            <div className="h-64 flex items-center justify-center gap-2 text-xs text-[#666666] dark:text-[#8B949E]">
              <Loader2 className="w-4 h-4 animate-spin text-[#0A66C2]" /> Opening the original securely…
            </div>
          ) : state.error ? (
            <div className="p-3 rounded-xl bg-red-500/10 text-xs text-red-700 dark:text-red-300">{state.error}</div>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0 text-xs text-[#404040] dark:text-[#C9D1D9]">
                  <FileText className="w-4 h-4 text-[#0A66C2] shrink-0" />
                  <span className="truncate font-medium">{original.fileName}</span>
                  <span className="text-[#666666] dark:text-[#8B949E] shrink-0">· {formatSize(original.size)}</span>
                </div>
                <div className="flex items-center gap-1.5">
                  {!isPdf && (
                    <>
                      <button onClick={() => stepZoom(-1)} className="linkedin-btn-neutral py-1 px-2" aria-label="Zoom out">
                        <ZoomOut className="w-3.5 h-3.5" />
                      </button>
                      <span className="text-xs w-12 text-center tabular-nums">{zoom ? `${Math.round(zoom * 100)}%` : 'Fit'}</span>
                      <button onClick={() => stepZoom(1)} className="linkedin-btn-neutral py-1 px-2" aria-label="Zoom in">
                        <ZoomIn className="w-3.5 h-3.5" />
                      </button>
                      <button onClick={() => setZoom(null)} className="linkedin-btn-neutral py-1 px-2" aria-label="Fit to width">
                        <Maximize2 className="w-3.5 h-3.5" />
                      </button>
                    </>
                  )}
                  {isPdf && (
                    <button onClick={() => window.open(url, '_blank', 'noopener')} className="linkedin-btn-neutral text-xs py-1 px-2.5">
                      <ExternalLink className="w-3.5 h-3.5" /> New tab
                    </button>
                  )}
                  <button onClick={download} className="linkedin-btn-neutral text-xs py-1 px-2.5">
                    <Download className="w-3.5 h-3.5" /> Download
                  </button>
                </div>
              </div>

              <div className="rounded-xl border border-[#E0DFDC] dark:border-[#30363D] bg-[#F4F2EE] dark:bg-[#0D1117] overflow-auto h-[60vh]">
                {isPdf ? (
                  // The browser's PDF viewer provides page navigation and zoom.
                  <iframe title="Original certificate (PDF)" src={url} className="w-full h-full bg-white" />
                ) : (
                  <img
                    src={url}
                    alt={`Original certificate: ${credential?.achievementTitle || ''}`}
                    className="block mx-auto"
                    style={zoom ? { width: `${zoom * 100}%`, maxWidth: 'none' } : { maxWidth: '100%', height: 'auto' }}
                    draggable={false}
                  />
                )}
              </div>

              {isOwner ? (
                <div className="flex items-start justify-between gap-3 p-3 rounded-xl bg-[#F4F2EE] dark:bg-[#0D1117]">
                  <div className="flex items-start gap-2 text-xs">
                    {sharing ? <Users className="w-4 h-4 text-emerald-600 shrink-0 mt-px" /> : <Lock className="w-4 h-4 text-[#666666] shrink-0 mt-px" />}
                    <span className="text-[#404040] dark:text-[#C9D1D9]">
                      <span className="font-semibold">{sharing ? 'Shared with recruiters' : 'Not shared with recruiters'}</span>
                      <br />
                      {sharing
                        ? 'Approved recruiters who can see this certificate may view this file. Turn it off at any time.'
                        : 'Only you and the registrars reviewing it can see this file. QR verification works without sharing it.'}
                    </span>
                  </div>
                  <button
                    role="switch"
                    aria-checked={Boolean(sharing)}
                    aria-label="Share the original with recruiters"
                    disabled={saving}
                    onClick={toggleSharing}
                    className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${sharing ? 'bg-emerald-600' : 'bg-[#B0B0B0] dark:bg-[#30363D]'}`}
                  >
                    <span className={`inline-block h-5 w-5 rounded-full bg-white shadow transition-transform ${sharing ? 'translate-x-5' : 'translate-x-0.5'}`} />
                  </button>
                </div>
              ) : (
                <p className="text-[11px] text-[#666666] dark:text-[#8B949E]">
                  {meta.viewerRole === 'recruiter'
                    ? 'Shared by the student. Your access is recorded and ends if they stop sharing.'
                    : 'Shown for review. Access to originals is recorded in the audit log.'}
                </p>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
