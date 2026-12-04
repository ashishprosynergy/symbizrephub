import { useEffect, useState } from 'react';
import { api, type LeadsResponse, type RingsResponse } from '../api';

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

/* The team and each person's area: loaded once, shared */
import type { SalesTeam } from '../api';
let teamCache: SalesTeam | null = null;
let teamFlight: Promise<SalesTeam> | null = null;
const teamListeners = new Set<() => void>();
export function loadTeam(fresh = false) {
  if (teamFlight && !fresh) return teamFlight;
  teamFlight = api<SalesTeam>('/hub/sales/team').then(t => { teamCache = t; teamListeners.forEach(l => l()); return t; })
    .finally(() => { teamFlight = null; });
  return teamFlight;
}
export function useTeam() {
  const [, tick] = useState(0);
  useEffect(() => {
    const on = () => tick(t => t + 1);
    teamListeners.add(on);
    if (!teamCache) loadTeam().catch(() => {});
    return () => { teamListeners.delete(on); };
  }, []);
  return teamCache;
}
export function forgetTeam() { teamCache = null; }

/** Who a lead belongs to: the people whose area has its state */
export function areaFilter(team: SalesTeam | null, who: string) {
  if (!team || who === 'all') return () => true;
  const id = who === 'mine' ? team.myId : who;
  const states = who === 'mine' ? team.myStates : (team.people.find(p => p.userId === who)?.states || []);
  // A lead given to someone (Approvals) is theirs, whatever its state
  return (l: { state: string; assignedTo?: string | null }) => {
    if (l.assignedTo !== undefined && l.assignedTo !== null) return l.assignedTo === id;
    if (who !== 'mine' && !states.length) return false;
    return !states.length || states.includes(l.state);
  };
}

/* Members and rings, loaded once and shared until Refresh */
let ringCache: RingsResponse | null = null;
export function useRings() {
  const [data, setData] = useState<RingsResponse | null>(ringCache);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const load = (fresh = false) => {
    setBusy(true); setError('');
    api<RingsResponse>('/hub/sales/rings' + (fresh ? '?fresh=1' : ''))
      .then(d => { ringCache = d; setData(d); }).catch(e => setError(e.message)).finally(() => setBusy(false));
  };
  useEffect(() => { if (!ringCache) load(); }, []);
  return { data, error, busy, reload: () => load(true) };
}
export function forgetRings() { ringCache = null; }
