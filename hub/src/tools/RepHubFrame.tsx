/* Member Support is today's Rep Hub, in a frame, with the hub's own menu in
   charge. Rep Hub runs at /?embed=1: it hides its menu and tab bar, tells the
   hub which screens this person has (with their counts), and opens the one
   picked in the hub's menu. The frame stays loaded while you visit L10,
   Meetings or Chat, so coming back is instant. Same sign-in either side. */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { currentPath, go } from '../router';

export interface RepNavItem { id: string; label: string; badge: number }
export interface RepNav { signedIn: boolean; groups: { group: string; items: RepNavItem[] }[]; view: string | null; live?: boolean }

const KEY = 'hub_rephub_nav';
const WS = '/member-support';
// Hub pages inside Member Support. A Rep Hub screen with one of these names
// gets another address, so the two never clash.
export const MS_TOOLS = ['l10', 'meetings', 'chat', 'calendar', 'people'];
const ALIAS: Record<string, string> = { calendar: 'ring-calendar', people: 'rep-people' };
const UNALIAS = Object.fromEntries(Object.entries(ALIAS).map(([k, v]) => [v, k]));

let nav: RepNav | null = (() => { try { const v = JSON.parse(sessionStorage.getItem(KEY) || 'null'); return v ? { ...v, live: false } : null; } catch { return null; } })();
const subs = new Set<() => void>();
const set = (v: RepNav) => {
  nav = v;
  try { sessionStorage.setItem(KEY, JSON.stringify({ ...v, live: undefined })); } catch { /* private mode */ }
  subs.forEach(f => f());
};
let frameWin: Window | null = null;

export const homeOf = (n: RepNav | null) => n?.groups[0]?.items[0]?.id || null;
/** The hub address of a Rep Hub screen: its first screen is Member Support itself */
export function repPath(id: string, home: string | null) {
  return id === home ? WS : `${WS}/${ALIAS[id] || id}`;
}
/** The Rep Hub screen an address inside Member Support means, or null for a hub page */
export function repViewOf(rest: string, home: string | null): string | null {
  if (!rest) return home;
  if (MS_TOOLS.includes(rest) || rest.includes('/')) return null;
  return UNALIAS[rest] || rest;
}
const inNav = (n: RepNav, id: string) => n.groups.some(g => g.items.some(i => i.id === id));

window.addEventListener('message', e => {
  if (e.origin !== window.location.origin || !frameWin || e.source !== frameWin) return;
  const d = e.data as RepNav & { type?: string };
  if (!d || d.type !== 'rephub:nav') return;
  const next: RepNav = { signedIn: !!d.signedIn, groups: Array.isArray(d.groups) ? d.groups : [], view: d.view || null, live: true };
  set(next);
  // Rep Hub moved itself (a tile on Overview, a link in a list): the address follows
  const path = currentPath();
  if (!next.view || !inNav(next, next.view) || !path.startsWith(WS)) return;
  const rest = path.slice(WS.length + 1);
  const home = homeOf(next);
  if (repViewOf(rest, home) === null) return;          // on L10 or Chat: leave it
  const want = repPath(next.view, home);
  if (want !== path) go(want, { replace: true });
});

export function useRepNav() {
  return useSyncExternalStore(f => { subs.add(f); return () => { subs.delete(f); }; }, () => nav);
}

export function RepHubFrame({ view, hidden }: { view: string | null; hidden: boolean }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const n = useRepNav();
  // Fixed for the life of the frame: later screens are picked by message, never by reloading it
  const [src] = useState(() => '/?embed=1' + (view ? `&view=${encodeURIComponent(view)}` : ''));
  useEffect(() => {
    frameWin = ref.current?.contentWindow || null;
    if (nav) set({ ...nav, live: false });
    return () => { frameWin = null; };
  }, []);
  useEffect(() => {
    if (!view || !n?.live || !n.signedIn || n.view === view) return;
    ref.current?.contentWindow?.postMessage({ type: 'rephub:go', view }, window.location.origin);
    // Only when the address changes or the frame first speaks, so a member opened
    // inside Rep Hub is not closed by the menu catching up
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, n?.live, n?.signedIn]);
  return (
    <div className="frame-page" hidden={hidden}>
      <iframe ref={ref} className="rephub-frame" src={src} title="Member Support (Rep Hub)" />
    </div>
  );
}

/** One Rep Hub screen shown on its own inside another workspace (Sales uses
    Not in a Growth Ring, Retention and Hours & expenses). It is not the
    Member Support frame: it never drives the hub's menu or address. */
export function RepScreen({ view, title }: { view: string; title: string }) {
  return (
    <div className="frame-page">
      <iframe key={view} className="rephub-frame" src={`/?embed=1&view=${encodeURIComponent(view)}`} title={title} />
    </div>
  );
}
