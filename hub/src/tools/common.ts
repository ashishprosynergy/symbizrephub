/* Things the shared tools have in common: the workspace's people, and dates */
import { useEffect, useState } from 'react';
import { api, type WsTeam } from '../api';

const teams = new Map<string, WsTeam>();
const waiting = new Map<string, Promise<WsTeam>>();

/** The people in a workspace (for "who owns this" pickers), loaded once */
export function useWsTeam(ws: string) {
  const [team, setTeam] = useState<WsTeam | null>(teams.get(ws) || null);
  useEffect(() => {
    if (teams.has(ws)) { setTeam(teams.get(ws)!); return; }
    let p = waiting.get(ws);
    if (!p) { p = api<WsTeam>(`/hub/ws/${ws}/team`).then(t => { teams.set(ws, t); return t; }); waiting.set(ws, p); }
    p.then(setTeam).catch(() => waiting.delete(ws));
  }, [ws]);
  return team;
}
export function forgetWsTeams() { teams.clear(); waiting.clear(); }

export const nameOf = (team: WsTeam | null, id: string | null | undefined) =>
  (id && team?.people.find(p => p.userId === id)?.name) || '';
export const firstName = (n: string) => n.split(/\s+/)[0] || n;

export const todayIso = () => new Date().toLocaleDateString('en-CA');
export const addDaysIso = (d: string, n: number) => { const x = new Date(d + 'T12:00:00'); x.setDate(x.getDate() + n); return x.toLocaleDateString('en-CA'); };
export const timeOf = (d: string) => new Date(d).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
export const dayLabel = (d: string) => new Date(d + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });

/** Sales' / Member Support's */
export const possessive = (n: string) => (n.endsWith('s') ? n + "'" : n + "'s");

/** The workspaces that have the shared tools */
export const TOOL_SPACES = ['member-support', 'sales', 'leadership'];
