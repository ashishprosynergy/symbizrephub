import { useEffect } from 'react';
import { session, type Me } from './api';

/* User activity (Ashish & Jeremy, 17 Dec): each page opened in the hub is
   noted, and once a minute, while this tab is in view and has been used in the
   last five minutes, the server is told the person is active. Leadership
   admins see it on Leadership → User activity, with Rep Hub's beside it. */
type View = { view: string; label: string; at: string };
let queue: View[] = [];
let touched = Date.now();
let started = false;

/* Names for the pages, by the last part of the address */
const PAGE: Record<string, string> = {
  '': 'Overview', reps: 'Rep manager', approvals: 'Approvals', calendar: 'Calendar', summits: 'Summits', leads: 'Leads',
  members: 'Members', map: 'Map', rings: 'Rings', visits: 'Calls & visits', 'no-ring': 'Not in a Growth Ring', handoffs: 'Onboarding',
  conversions: 'Reports', coverage: 'Coverage', retention: 'Retention', hours: 'Hours & expenses', team: 'Team & areas',
  people: 'People', settings: 'Settings', l10: 'L10', meetings: 'Meetings', chat: 'Chat', access: 'People & access',
  activity: 'User activity', health: 'System health', audit: 'Audit log',
};
function labelOf(path: string, me: Me | null) {
  if (path === '/') return 'Home';
  if (path === '/directory') return 'Directory';
  if (path.startsWith('/messages')) return 'Messages';
  const [, key, ...rest] = path.split('/');
  const ws = me?.workspaces.find(w => w.key === key);
  const last = rest[rest.length - 1] || '';
  return `${ws ? ws.name : key} · ${PAGE[last] || last.replace(/-/g, ' ')}`;
}

function flush(active: boolean, leaving = false) {
  const token = session.token;
  if (!token) return;
  const views = queue; queue = [];
  if (!views.length && !active) return;
  fetch('/api/usage', {
    method: 'POST', keepalive: leaving,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ app: 'hub', views, active }),
  }).then(r => { if (!r.ok && r.status !== 401) queue = views.concat(queue).slice(-50); })
    .catch(() => { queue = views.concat(queue).slice(-50); });
}

function start() {
  if (started) return;
  started = true;
  const touch = () => { touched = Date.now(); };
  ['pointerdown', 'keydown', 'wheel', 'touchstart', 'scroll'].forEach(ev => window.addEventListener(ev, touch, { passive: true, capture: true }));
  window.setInterval(() => flush(document.visibilityState === 'visible' && Date.now() - touched < 5 * 60e3), 60e3);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(false, true); });
}

/** Note each page opened, and keep the once-a-minute signal going while signed in */
export function useUsage(path: string, me: Me | null, signedIn: boolean) {
  useEffect(() => { if (signedIn) start(); }, [signedIn]);
  useEffect(() => {
    if (!signedIn || !me) return;
    queue.push({ view: path.slice(0, 60), label: labelOf(path, me).slice(0, 160), at: new Date().toISOString() });
    if (queue.length > 50) queue = queue.slice(-50);
  }, [path, signedIn, me?.user.id]); // eslint-disable-line react-hooks/exhaustive-deps
}
