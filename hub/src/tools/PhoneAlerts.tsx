/* Phone notifications for private messages (Web Push). Each person switches
   them on once per device. iPhones only allow them for a site added to the
   Home Screen and opened from there, so that is explained instead of a
   button that could not work. */
import { useEffect, useState } from 'react';
import { api } from '../api';
import { Icon } from '../ui';

type State = 'checking' | 'unsupported' | 'iphone-home' | 'denied' | 'off' | 'on';

const supported = () => typeof window !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const isIphone = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = () => matchMedia('(display-mode: standalone)').matches || (navigator as unknown as { standalone?: boolean }).standalone === true;

/** The shared worker (also Rep Hub's offline worker): shows the notifications */
export function registerWorker() {
  if (!('serviceWorker' in navigator) || location.protocol !== 'https:') return Promise.resolve(null);
  return navigator.serviceWorker.register('/sw.js').catch(() => null);
}

function keyBytes(b64: string) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}

async function currentSub() {
  const reg = await navigator.serviceWorker.getRegistration('/');
  return reg ? reg.pushManager.getSubscription() : null;
}

export function PhoneAlerts({ compact }: { compact?: boolean }) {
  const [state, setState] = useState<State>('checking');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const [hidden, setHidden] = useState(() => { try { return localStorage.getItem('hub_push_hide') === '1'; } catch { return false; } });

  useEffect(() => {
    (async () => {
      if (isIphone() && !standalone()) return setState('iphone-home');
      if (!supported()) return setState('unsupported');
      if (Notification.permission === 'denied') return setState('denied');
      setState((await currentSub().catch(() => null)) && Notification.permission === 'granted' ? 'on' : 'off');
    })();
  }, []);

  async function turnOn() {
    setBusy(true); setNote('');
    try {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') { setState(permission === 'denied' ? 'denied' : 'off'); return; }
      await registerWorker();
      const reg = await navigator.serviceWorker.ready;
      const { publicKey } = await api<{ publicKey: string }>('/hub/push');
      const sub = await reg.pushManager.getSubscription() || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
      await api('/hub/push', { method: 'POST', json: { subscription: sub.toJSON() } });
      await api('/hub/push/test', { method: 'POST' });
      setState('on'); setNote('Done. A test notification is on its way to this device.');
    } catch (e) { setNote('Could not switch them on: ' + (e as Error).message); }
    finally { setBusy(false); }
  }
  async function turnOff() {
    setBusy(true); setNote('');
    try {
      const sub = await currentSub();
      if (sub) { await api('/hub/push', { method: 'DELETE', json: { endpoint: sub.endpoint } }); await sub.unsubscribe(); }
      setState('off');
    } catch (e) { setNote((e as Error).message); }
    finally { setBusy(false); }
  }
  const hide = () => { setHidden(true); try { localStorage.setItem('hub_push_hide', '1'); } catch { /* private mode */ } };

  if (state === 'checking' || state === 'unsupported') return null;
  // In the small chat box: only a nudge while they are off, and it can be put away
  if (compact && (state === 'on' || hidden)) return note ? <div className="push-bar small">{note}</div> : null;

  const text = state === 'on' ? 'Phone notifications are on for this device.'
    : state === 'iphone-home' ? 'On iPhone: tap Share, then "Add to Home Screen", and open Symbiz Hub from there to switch on notifications.'
    : state === 'denied' ? 'Notifications are blocked for this site. Allow them in your browser\'s site settings, then come back here.'
    : 'Get a notification on this device when someone messages you.';
  return (
    <div className={`push-bar${compact ? ' small' : ''}`} role="status">
      <Icon name="bell" size={15} />
      <span className="grow">{note || text}</span>
      {state === 'off' && <button type="button" className="btn primary small" disabled={busy} onClick={turnOn}>{busy ? 'Switching on…' : 'Turn on'}</button>}
      {state === 'on' && !compact && <button type="button" className="btn ghost small" disabled={busy} onClick={turnOff}>Turn off</button>}
      {compact && state !== 'on' && <button type="button" className="dock-x" onClick={hide} aria-label="Not now" title="Not now"><Icon name="x" size={13} /></button>}
    </div>
  );
}
