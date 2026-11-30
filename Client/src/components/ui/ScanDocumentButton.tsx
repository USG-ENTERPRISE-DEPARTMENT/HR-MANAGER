/**
 * ScanDocumentButton — opens the DMS document scanner page in a modal (iframe).
 * Place it next to any document upload control.
 *
 * The scanner records who scanned and at which branch from its query string. Both come from the
 * logged-in user — `scannedby` = their staff code, `branch` = their branch code — resolved by the server
 * (GET /user/scanner-context) each time the scanner opens.
 *
 * The scanner's base address can be overridden with VITE_DOC_SCANNER_URL; any scannedby/branch already
 * in it are replaced.
 */

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import { ScanLine, X, ExternalLink, RotateCw, Loader2, AlertTriangle } from 'lucide-react';
import api from '../../../lib/api';

export const DOC_SCANNER_URL: string =
  (import.meta as any).env?.VITE_DOC_SCANNER_URL ||
  'http://10.32.11.82:8087/docscanner/dms/scan';

/** The scanner URL with this user's staff code and branch code. */
function scannerUrlFor(scannedBy: string, branch: string): string {
  const url = new URL(DOC_SCANNER_URL, window.location.href);
  url.searchParams.set('scannedby', scannedBy);
  url.searchParams.set('branch', branch);
  return url.toString();
}

type ScannerCtx = { scannedBy: string; branch: string; linkedEmployee: boolean };

/** The DMS API (same endpoints the document-management app uses). */
export const DMS_BASE: string =
  (import.meta as any).env?.VITE_DMS_URL || 'http://10.32.10.116/dms';

/** Where a DMS document is viewed. */
export const dmsViewUrl = (documentId: string) => `${DMS_BASE}/filesearch-${encodeURIComponent(documentId)}`;

/** IDs of the documents this staff member has in the DMS, newest first. */
export async function fetchRecentDmsIds(scannedBy: string): Promise<string[]> {
  const res = await fetch(`${DMS_BASE}/get_recent_documents-${encodeURIComponent(scannedBy)}`);
  const body = await res.json();
  const rows: any[] = Array.isArray(body?.data) ? body.data : [];
  return rows.map(r => String(r?.id ?? '')).filter(Boolean);
}

export function ScanDocumentModal({ onClose, onDocumentId }: {
  onClose: () => void;
  /** Called with the DMS ID of the document scanned while the modal was open. */
  onDocumentId?: (id: string) => void;
}) {
  const [key, setKey] = useState(0);
  const [ctx, setCtx] = useState<ScannerCtx | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [finishing, setFinishing] = useState(false);
  // The user's DMS documents before scanning; anything new on close is the scan.
  const before = useRef<Set<string> | null>(null);
  const reported = useRef(false);
  const callback = useRef(onDocumentId);
  callback.current = onDocumentId;
  const wantsId = !!onDocumentId;

  const report = (id: string) => {
    if (reported.current || !id) return;
    reported.current = true;
    callback.current?.(id);
  };

  // Snapshot once per scanner load (not on parent re-renders, which could hide a finished scan).
  useEffect(() => {
    if (!ctx || !wantsId) return;
    fetchRecentDmsIds(ctx.scannedBy).then(ids => { before.current = new Set(ids); }).catch(() => { before.current = null; });
  }, [ctx, wantsId]);

  // If the DMS page ever posts the token to us, take it straight away.
  useEffect(() => {
    if (!wantsId) return;
    const scannerOrigin = new URL(DOC_SCANNER_URL, window.location.href).origin;
    const onMsg = (e: MessageEvent) => {
      if (e.origin !== scannerOrigin) return;
      const token = e.data?.token ?? e.data?.documentId;
      if (token) report(String(token));
    };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantsId]);

  // On close, look for the document scanned while the scanner was open (newest new one).
  const close = async () => {
    if (!wantsId || reported.current || !ctx || !before.current) { onClose(); return; }
    setFinishing(true);
    try {
      const ids = await fetchRecentDmsIds(ctx.scannedBy);
      const fresh = ids.find(id => !before.current!.has(id));
      if (fresh) report(fresh);
    } catch { /* nothing found — the field stays empty */ }
    onClose();
  };

  // Never open the scanner under a placeholder identity: until the user's details are known the iframe
  // is not loaded at all, and a failed lookup shows an error instead of a scanner attributed to no one.
  useEffect(() => {
    let live = true;
    setError(null);
    api.get('/user/scanner-context')
      .then(r => {
        const d = r.data?.data;
        if (!live) return;
        if (!d?.scannedBy || !d?.branch) { setError('Your staff ID or branch could not be determined.'); return; }
        setCtx({ scannedBy: String(d.scannedBy), branch: String(d.branch), linkedEmployee: !!d.linkedEmployee });
      })
      .catch(e => { if (live) setError(e?.response?.data?.message || 'Could not load your scanner details.'); });
    return () => { live = false; };
  }, [attempt]);

  const src = ctx ? scannerUrlFor(ctx.scannedBy, ctx.branch) : null;

  return createPortal(
    <div className="fixed inset-0 z-[400] flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-slate-900/60 backdrop-blur-sm" onClick={close} />
      <motion.div
        initial={{ opacity: 0, scale: 0.95 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.95 }}
        className="relative z-10 bg-[var(--surface)] rounded-2xl shadow-2xl flex flex-col w-full max-w-5xl h-[90vh] overflow-hidden border border-[var(--border)]"
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--border)] shrink-0 bg-[var(--bg)]">
          <p className="text-[13px] font-semibold text-[var(--text-primary)] flex items-center gap-2">
            <ScanLine size={15} className="text-[var(--accent)]" /> Scan Document
            {ctx && (
              <span className="text-[11px] font-normal text-[var(--text-muted)]">
                · {ctx.scannedBy} · Branch {ctx.branch}
              </span>
            )}
          </p>
          <div className="flex items-center gap-1">
            <button type="button" onClick={() => (ctx ? setKey(k => k + 1) : setAttempt(a => a + 1))}
              className="action-btn" title="Reload scanner">
              <RotateCw size={14} />
            </button>
            {src && (
              <a href={src} target="_blank" rel="noreferrer" className="action-btn" title="Open in new tab">
                <ExternalLink size={14} />
              </a>
            )}
            {onDocumentId && ctx && (
              <button type="button" onClick={close} disabled={finishing} className="primary-btn !py-1 !px-3 !text-[12px]">
                {finishing ? <><Loader2 size={13} className="animate-spin" /> Getting ID…</> : 'Done scanning'}
              </button>
            )}
            <button type="button" onClick={close} disabled={finishing} className="action-btn" title="Close"><X size={16} /></button>
          </div>
        </div>
        {src ? (
          <iframe key={key} src={src} title="Document Scanner"
            className="flex-1 w-full border-0 bg-white" />
        ) : (
          <div className="flex-1 flex flex-col items-center justify-center gap-3 text-[13px] text-[var(--text-muted)]">
            {error ? (
              <>
                <AlertTriangle size={20} className="text-[var(--warning,#f59e0b)]" />
                <p className="text-[var(--text-primary)]">{error}</p>
                <button type="button" className="secondary-btn" onClick={() => setAttempt(a => a + 1)}>Try again</button>
              </>
            ) : (
              <><Loader2 size={20} className="animate-spin" /> Loading scanner…</>
            )}
          </div>
        )}
      </motion.div>
    </div>,
    document.body,
  );
}

export function ScanDocumentButton({ className, label = 'Scan', onDocumentId }: {
  className?: string; label?: string; onDocumentId?: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}
        className={className ?? 'shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 text-[12px] font-medium rounded-lg border border-[var(--border)] bg-[var(--bg)] hover:bg-[var(--surface-hover)] text-[var(--text-secondary)] transition-colors'}
        title="Scan a document">
        <ScanLine size={13} /> {label}
      </button>
      <AnimatePresence>
        {open && <ScanDocumentModal onClose={() => setOpen(false)} onDocumentId={onDocumentId} />}
      </AnimatePresence>
    </>
  );
}
