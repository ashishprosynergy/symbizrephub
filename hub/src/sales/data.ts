import { useEffect, useState } from 'react';
import { api, type LeadsResponse } from '../api';

/* The open leads, loaded once and shared by the dashboard, the list and the
   map, so moving between them does not ask Zoho again. Refresh reloads. */
let cache: LeadsResponse | null = null;
let inflight: Promise<LeadsResponse> | null = null;
const listeners = new Set<() => void>();

function fetchLeads(fresh = false) {
  if (inflight && !fresh) return inflight;
  inflight = api<LeadsResponse>('/hub/sales/leads' + (fresh ? '?fresh=1' : ''), fresh ? { headers: { 'x-fresh': '1' } } : {})
    .then(d => { cache = d; listeners.forEach(l => l()); return d; })
    .finally(() => { inflight = null; });
  return inflight;
}

export function useLeads() {
  const [, tick] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(!cache);
  useEffect(() => {
    const on = () => tick(t => t + 1);
    listeners.add(on);
    if (!cache) fetchLeads().catch(e => setError(e.message)).finally(() => setBusy(false));
    return () => { listeners.delete(on); };
  }, []);
  const reload = () => { setBusy(true); setError(''); fetchLeads(true).catch(e => setError(e.message)).finally(() => setBusy(false)); };
  return { data: cache, error, busy, reload };
}

export function forgetLeads() { cache = null; }

/** Leads made since the start of this week (Monday) */
export function weekStart() {
  const d = new Date(); d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d;
}

export function toCsv(rows: Record<string, unknown>[]) {
  if (!rows.length) return '';
  const cols = Object.keys(rows[0]);
  const cell = (v: unknown) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return [cols.join(','), ...rows.map(r => cols.map(c => cell(r[c])).join(','))].join('\n');
}
export function download(name: string, text: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
