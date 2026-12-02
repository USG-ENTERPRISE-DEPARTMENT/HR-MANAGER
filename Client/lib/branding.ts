import { useEffect, useSyncExternalStore } from 'react';
import api from './api';

// Portal label shown as "<name> Portal" in the header and on the login screen.
// Set in Settings → App Settings → App Setup (stored as app_setup.portal_name).
const FALLBACK = 'HR';

let portalName = '';
let loaded = false;
const listeners = new Set<() => void>();

function emit() { listeners.forEach(l => l()); }

/** Fetch the portal name from the public branding endpoint (once per page load). */
export async function loadBranding(force = false): Promise<void> {
  if (loaded && !force) return;
  loaded = true;
  try {
    const r = await api.get('/settings/branding');
    portalName = String(r.data?.data?.portal_name ?? '').trim();
    emit();
  } catch { loaded = false; /* offline — keep fallback, retry next mount */ }
}

/** Update the cached value after App Setup is saved, so the header changes without a reload. */
export function setPortalName(name: string): void {
  portalName = name.trim();
  loaded = true;
  emit();
}

export function usePortalName(): string {
  useEffect(() => { loadBranding(); }, []);
  const name = useSyncExternalStore(
    (cb) => { listeners.add(cb); return () => { listeners.delete(cb); }; },
    () => portalName,
  );
  return name || FALLBACK;
}
