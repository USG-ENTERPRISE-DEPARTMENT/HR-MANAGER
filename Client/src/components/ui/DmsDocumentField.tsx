/**
 * DmsDocumentField — attaches a document stored in the DMS and holds its Document ID.
 *
 * Two buttons, the same endpoints the document-management app uses:
 *  - Upload Document: pick a PDF → preview → Confirm Upload → POST {DMS}/scan/insert_doc_api.php
 *    (multipart: file, branch, scanned_by, doc_type_value, descrip, businessdate). The returned `token` is the ID.
 *  - Scan Document: opens the DMS scanner. On "Done scanning" the newest document this user scanned while it
 *    was open is taken from {DMS}/get_recent_documents-<staff ID>.
 * The document is viewed at {DMS}/filesearch-<ID>.
 *
 * scanned_by / branch are the logged-in user's staff ID and branch code (GET /user/scanner-context), the same
 * identity the scanner uses.
 */

import { useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import { Upload, ScanLine, ExternalLink, X, FileText, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import api from '../../../lib/api';
import { DMS_BASE, dmsViewUrl, ScanDocumentModal } from './ScanDocumentButton';

const btnClass =
  'shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 text-[12px] font-medium rounded-lg border border-[var(--border)] bg-[var(--bg)] hover:bg-[var(--surface-hover)] text-[var(--text-secondary)] transition-colors disabled:opacity-50 disabled:cursor-not-allowed';

async function uploadToDms(file: File, description: string, onProgress: (pct: number) => void): Promise<string> {
  const ctx = (await api.get('/user/scanner-context')).data?.data;
  if (!ctx?.scannedBy || !ctx?.branch) throw new Error('Your staff ID or branch could not be determined.');

  const fd = new FormData();
  fd.append('file', file);
  fd.append('branch', String(ctx.branch));
  fd.append('scanned_by', String(ctx.scannedBy));
  fd.append('doc_type_value', '1');
  fd.append('descrip', description.trim() || 'Generated Document');
  fd.append('businessdate', new Date().toISOString().split('T')[0]);

  // Plain XHR (not the app's api client): the DMS is a different server and must not receive our auth token.
  const body: any = await new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${DMS_BASE}/scan/insert_doc_api.php`);
    xhr.upload.onprogress = e => { if (e.lengthComputable) onProgress(Math.round((e.loaded * 100) / e.total)); };
    xhr.onload = () => {
      try { resolve(JSON.parse(xhr.responseText)); }
      catch { reject(new Error(`The DMS returned an unexpected response (HTTP ${xhr.status}).`)); }
    };
    xhr.onerror = () => reject(new Error('Could not reach the DMS.'));
    xhr.send(fd);
  });

  if (Number(body?.error) !== 0) throw new Error(body?.message || 'Upload failed on the DMS.');
  const token = String(body?.token ?? '').trim();
  if (!token) throw new Error('The DMS did not return a document ID.');
  return token;
}

function Modal({ title, subtitle, onClose, children, footer }: {
  title: string; subtitle?: string; onClose: () => void; children: React.ReactNode; footer?: React.ReactNode;
}) {
  return createPortal(
    <div className="fixed inset-0 z-[400] flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-slate-900/60 backdrop-blur-sm" onClick={onClose} />
      <motion.div
        initial={{ opacity: 0, scale: 0.95 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.95 }}
        className="relative z-10 bg-[var(--surface)] rounded-2xl shadow-2xl flex flex-col w-full max-w-5xl max-h-[90vh] overflow-hidden border border-[var(--border)]"
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--border)] shrink-0 bg-[var(--bg)]">
          <div className="min-w-0">
            <p className="text-[13px] font-semibold text-[var(--text-primary)] truncate">{title}</p>
            {subtitle && <p className="text-[11px] text-[var(--text-muted)]">{subtitle}</p>}
          </div>
          <button type="button" onClick={onClose} className="action-btn" title="Close"><X size={16} /></button>
        </div>
        <div className="flex-1 min-h-0">{children}</div>
        {footer && <div className="px-4 py-3 border-t border-[var(--border)] shrink-0 flex justify-end gap-2">{footer}</div>}
      </motion.div>
    </div>,
    document.body,
  );
}

export function DmsDocumentField({ value, onChange, description = '', disabled = false }: {
  /** The DMS Document ID ('' when none). */
  value: string;
  onChange: (documentId: string) => void;
  /** Sent to the DMS as the document's description. */
  description?: string;
  disabled?: boolean;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [fileUrl, setFileUrl] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState(0);
  const [scanning, setScanning] = useState(false);
  const [viewing, setViewing] = useState(false);

  const pick = (f: File | undefined) => {
    if (!f) return;
    if (f.type !== 'application/pdf') { toast.error('Only PDF files can be uploaded.'); return; }
    if (fileUrl) URL.revokeObjectURL(fileUrl);
    setFile(f);
    setFileUrl(URL.createObjectURL(f));
    setProgress(0);
  };

  const closePreview = () => {
    if (uploading) return;
    if (fileUrl) URL.revokeObjectURL(fileUrl);
    setFile(null);
    setFileUrl(null);
  };

  const confirmUpload = async () => {
    if (!file) return;
    setUploading(true);
    setProgress(0);
    try {
      const id = await uploadToDms(file, description, setProgress);
      onChange(id);
      toast.success(`Uploaded. Document ID: ${id}`);
      setUploading(false);
      closePreview();
    } catch (e: any) {
      toast.error(e?.response?.data?.message || e?.message || 'Upload failed. Please try again.');
      setUploading(false);
    }
  };

  return (
    <div className="w-full min-w-0 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <label className={`${btnClass} cursor-pointer ${disabled || uploading ? 'opacity-50 pointer-events-none' : ''}`}>
          <input type="file" className="hidden" accept="application/pdf,.pdf" disabled={disabled || uploading}
            onChange={e => { pick(e.target.files?.[0]); e.target.value = ''; }} />
          <Upload size={13} /> {value ? 'Replace (Upload)' : 'Upload Document'}
        </label>
        <button type="button" className={btnClass} disabled={disabled || uploading} onClick={() => setScanning(true)}>
          <ScanLine size={13} /> {value ? 'Replace (Scan)' : 'Scan Document'}
        </button>
      </div>

      <div className="flex items-center gap-2 min-w-0">
        <input readOnly value={value} placeholder="Document ID: generated after upload or scan"
          className="flex-1 min-w-0 h-8 px-2.5 text-[12px] font-mono rounded-lg border border-[var(--border)] bg-[var(--surface-hover)] text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-muted)]" />
        {value && <>
          <button type="button" className="shrink-0 action-btn text-[var(--accent)]" title="View document" onClick={() => setViewing(true)}>
            <FileText size={13} />
          </button>
          <button type="button" className="shrink-0 text-[var(--text-muted)] hover:text-[var(--danger)] transition-colors"
            title="Remove document" disabled={disabled} onClick={() => onChange('')}>
            <X size={13} />
          </button>
        </>}
      </div>

      <AnimatePresence>
        {file && fileUrl && (
          <Modal key="preview" title="Preview & Upload" subtitle={file.name} onClose={closePreview}
            footer={<>
              <button type="button" className="secondary-btn" onClick={closePreview} disabled={uploading}>Close</button>
              <button type="button" className="primary-btn" onClick={confirmUpload} disabled={uploading}>
                {uploading ? <><Loader2 size={13} className="animate-spin" /> Uploading… {progress}%</> : 'Confirm Upload'}
              </button>
            </>}>
            <iframe src={fileUrl} title="PDF preview" className="w-full h-[65vh] border-0 bg-white" />
            {uploading && (
              <div className="h-1 bg-[var(--border)]">
                <div className="h-full bg-[var(--accent)] transition-all" style={{ width: `${progress}%` }} />
              </div>
            )}
          </Modal>
        )}

        {viewing && value && (
          <Modal key="view" title="Document" subtitle={`Document ID ${value}`} onClose={() => setViewing(false)}
            footer={<a href={dmsViewUrl(value)} target="_blank" rel="noreferrer" className="secondary-btn"><ExternalLink size={13} /> Open in new tab</a>}>
            <iframe src={dmsViewUrl(value)} title="Document" className="w-full h-[70vh] border-0 bg-white" />
          </Modal>
        )}

        {scanning && (
          <ScanDocumentModal key="scan" onClose={() => setScanning(false)}
            onDocumentId={id => { onChange(id); toast.success(`Scan saved. Document ID: ${id}`); }} />
        )}
      </AnimatePresence>
    </div>
  );
}

/** Read-only view of a stored Document ID (detail panels). */
export function DmsDocumentLink({ documentId }: { documentId: string }) {
  const [viewing, setViewing] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setViewing(true)}
        className="w-full inline-flex items-center gap-2 px-3 py-2 text-[12px] font-medium rounded-lg border border-[var(--border)] bg-[var(--bg)] hover:bg-[var(--surface-hover)] text-[var(--text-secondary)] transition-colors">
        <FileText size={13} className="text-[var(--accent)]" />
        <span className="flex-1 text-left">Document ID <code className="font-mono text-[var(--text-primary)]">{documentId}</code></span>
        <ExternalLink size={12} className="shrink-0 opacity-60" />
      </button>
      <AnimatePresence>
        {viewing && (
          <Modal title="Document" subtitle={`Document ID ${documentId}`} onClose={() => setViewing(false)}
            footer={<a href={dmsViewUrl(documentId)} target="_blank" rel="noreferrer" className="secondary-btn"><ExternalLink size={13} /> Open in new tab</a>}>
            <iframe src={dmsViewUrl(documentId)} title="Document" className="w-full h-[70vh] border-0 bg-white" />
          </Modal>
        )}
      </AnimatePresence>
    </>
  );
}
