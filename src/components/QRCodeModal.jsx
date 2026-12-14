import React, { useEffect, useMemo, useState } from 'react';
import QRCode from 'qrcode';
import { X, Download, Copy, Check, ExternalLink, FileJson, Zap, Loader2, WifiOff } from 'lucide-react';
import { shareLink, buildOfflineQr, qrOrigin, refreshQrOrigin } from '../lib/portfolioQr.js';
import { apiJson } from '../lib/api.js';
import { resolveField } from '../../shared/skillTaxonomy.js';

// Two QR codes (src/lib/portfolioQr.js):
//   Quick scan  — a short link issued by the server (expires after 30 days).
//                 Sparse, scans from a distance; the page fetches and verifies
//                 the signed credentials and their live status.
//   Offline QR  — the signed Credential v2 data itself (no name, student ID or
//                 email), checked on the scanning device even without a
//                 connection; live status is added when it is online.
export default function QRCodeModal({ isOpen, onClose, credential, student, credentials = [] }) {
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [copied, setCopied] = useState(false);
  const [link, setLink] = useState(null);
  const [linkError, setLinkError] = useState('');
  const [offlineMode, setOfflineMode] = useState(false);
  const isPortfolio = !credential;

  const studentId = student?.id;
  const credentialId = credential?.id;
  // Booth mode: the Mac's current Wi-Fi address, so guests' phones can open the QR.
  const [origin, setOrigin] = useState(qrOrigin);
  useEffect(() => {
    if (!isOpen) return undefined;
    let cancelled = false;
    refreshQrOrigin().then((o) => !cancelled && setOrigin(o));
    return () => {
      cancelled = true;
    };
  }, [isOpen]);
  useEffect(() => {
    if (!isOpen || !studentId) return undefined;
    let cancelled = false;
    setLink(null);
    setLinkError('');
    setQrDataUrl('');
    apiJson('/api/share-links', { method: 'POST', body: credentialId ? { kind: 'credential', credentialId } : { kind: 'portfolio' } })
      .then((data) => !cancelled && setLink(data))
      .catch((err) => !cancelled && setLinkError(err.message || 'Could not create a share link.'));
    return () => {
      cancelled = true;
    };
  }, [isOpen, studentId, credentialId]);

  useEffect(() => {
    if (!isOpen) setOfflineMode(false);
  }, [isOpen]);

  const offline = useMemo(() => {
    if (!isOpen || !student) return { url: '', count: 0, total: 0 };
    const source = isPortfolio ? credentials.filter((c) => c.studentUserId === student.id) : [credential];
    try {
      return buildOfflineQr(source, origin);
    } catch {
      return { url: '', count: 0, total: 0 };
    }
  }, [isOpen, student, credential, credentials, isPortfolio, origin]);

  const quickUrl = useMemo(() => (link?.code ? shareLink(link.code, origin) : ''), [link, origin]);
  const url = offlineMode ? offline.url : quickUrl;

  useEffect(() => {
    setQrDataUrl('');
    if (!url) return;
    // Short links get medium error correction (sparse, tolerant of glare); the
    // denser Offline QR uses low correction so it stays scannable.
    QRCode.toDataURL(url, { width: 360, margin: 2, errorCorrectionLevel: offlineMode ? 'L' : 'M', color: { dark: '#0B1F33', light: '#FFFFFF' } })
      .then(setQrDataUrl)
      .catch(() => setQrDataUrl(''));
  }, [url, offlineMode]);

  if (!isOpen) return null;

  const expiresOn = link?.expiresAt ? new Date(link.expiresAt).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '';

  const downloadPng = () => {
    const a = document.createElement('a');
    a.href = qrDataUrl;
    a.download = `trusttrace-${isPortfolio ? 'portfolio' : `credential-${credential.tokenId || credential.id}`}.png`;
    a.click();
  };

  const downloadJson = () => {
    const body = credential?.verifiableCredential || {
      '@context': ['https://www.w3.org/ns/credentials/v2'],
      type: ['VerifiablePresentation'],
      holder: student?.did,
      verifiableCredential: credentials.filter((c) => c.studentUserId === student?.id && c.isPublic !== false).map((c) => c.verifiableCredential)
    };
    const href = URL.createObjectURL(new Blob([JSON.stringify(body, null, 2)], { type: 'application/ld+json' }));
    const a = document.createElement('a');
    a.href = href;
    a.download = `trusttrace-${isPortfolio ? 'presentation' : credential.id}.jsonld`;
    a.click();
    URL.revokeObjectURL(href);
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal-panel max-w-md" role="dialog" aria-modal="true" aria-label="Share QR code">
        <div className="px-5 py-3.5 border-b border-[#E0DFDC] dark:border-[#30363D] flex items-center justify-between">
          <h3 className="font-bold text-sm">{isPortfolio ? 'Share your portfolio' : 'Share this credential'}</h3>
          <button onClick={onClose} className="p-1.5 rounded-full hover:bg-black/5 dark:hover:bg-white/5 text-[#666666]" aria-label="Close">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 text-center space-y-4">
          <div>
            <p className="font-bold text-sm">{isPortfolio ? student?.name : credential?.achievementTitle}</p>
            <p className="text-xs text-[#666666] dark:text-[#8B949E] mt-0.5">
              {isPortfolio ? `${resolveField(student?.fieldOfStudy).label}${student?.university ? ` · ${student.university}` : ''}` : credential?.issuingOrganization}
            </p>
          </div>

          <div role="tablist" aria-label="QR type" className="segmented mx-auto">
            <button role="tab" aria-selected={!offlineMode} onClick={() => setOfflineMode(false)} className={!offlineMode ? 'is-active' : ''}>
              <Zap className="w-3.5 h-3.5" /> Quick scan
            </button>
            <button role="tab" aria-selected={offlineMode} onClick={() => setOfflineMode(true)} className={offlineMode ? 'is-active' : ''}>
              <WifiOff className="w-3.5 h-3.5" /> Offline QR
            </button>
          </div>

          <div className="inline-block p-3 bg-white rounded-2xl shadow-soft border border-[#E0DFDC]">
            {qrDataUrl ? <img src={qrDataUrl} alt="Verification QR code" className="w-60 h-60 sm:w-64 sm:h-64" /> : <div className="w-60 h-60 skeleton" />}
          </div>

          <div className="flex items-start gap-2 text-left p-3 rounded-xl bg-[#F4F2EE] dark:bg-[#0D1117] text-xs">
            {offlineMode ? (
              <WifiOff className="w-4 h-4 text-[#0A66C2] shrink-0 mt-px" />
            ) : linkError || link ? (
              <Zap className="w-4 h-4 text-[#0A66C2] shrink-0 mt-px" />
            ) : (
              <Loader2 className="w-4 h-4 text-[#0A66C2] shrink-0 mt-px animate-spin" />
            )}
            <span className="text-[#404040] dark:text-[#C9D1D9]">
              {offlineMode
                ? offline.count > 0
                  ? `Contains ${offline.count} signed credential${offline.count === 1 ? '' : 's'}${offline.total > offline.count ? ` (your ${offline.count} most recent of ${offline.total})` : ''}, checked on the scanning device even without internet. No name, student ID or email is included. Revocation is checked only when the scanner is online.`
                  : isPortfolio
                  ? 'No issued credentials in the current format yet — use Quick scan.'
                  : credential?.state !== 'Locked' || credential?.isPublic === false
                  ? 'Only issued, public credentials can go into an Offline QR — use Quick scan.'
                  : 'This credential was issued before the current signing format, so it can only be shared with Quick scan.'
                : linkError
                ? `${linkError} Connect to the internet and open this again.`
                : !link
                ? 'Creating a secure share link…'
                : `A short link that scans instantly, even from a distance. The recruiter’s device downloads your signed credentials and checks every signature and revocation status. This link expires on ${expiresOn}.`}
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <input readOnly value={url} className="linkedin-input text-xs font-mono py-1.5" onFocus={(e) => e.target.select()} />
            <button
              onClick={() => {
                navigator.clipboard?.writeText(url);
                setCopied(true);
                setTimeout(() => setCopied(false), 1800);
              }}
              className="linkedin-btn-neutral py-1.5 px-3 shrink-0"
              aria-label="Copy link"
            >
              {copied ? <Check className="w-4 h-4 text-emerald-600" /> : <Copy className="w-4 h-4" />}
            </button>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <button onClick={downloadPng} disabled={!qrDataUrl} className="linkedin-btn-neutral text-xs py-2">
              <Download className="w-3.5 h-3.5" /> QR image
            </button>
            <button onClick={downloadJson} className="linkedin-btn-neutral text-xs py-2">
              <FileJson className="w-3.5 h-3.5" /> W3C JSON-LD
            </button>
          </div>

          <a href={url || undefined} target="_blank" rel="noreferrer" aria-disabled={!url} className="linkedin-btn-primary w-full py-2.5 text-xs">
            Preview what recruiters see <ExternalLink className="w-3.5 h-3.5" />
          </a>
        </div>
      </div>
    </div>
  );
}
