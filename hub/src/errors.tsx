/* Error monitoring in the browser: a crash anywhere in the hub is written to
   Leadership → System health, and a broken page shows a way back instead of a
   blank screen. */
import { Component, type ReactNode } from 'react';
import { session } from './api';

let sent = 0;
const seen = new Set<string>();
export function reportError(message: string, stack?: string) {
  const key = message + '|' + location.pathname;
  if (!session.token || sent >= 10 || seen.has(key)) return;   // a loop on one page sends a few, not thousands
  seen.add(key); sent++;
  fetch('/api/hub/errors', {
    method: 'POST', keepalive: true,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${session.token}` },
    body: JSON.stringify({ message: String(message).slice(0, 2000), stack: stack ? String(stack).slice(0, 4000) : undefined,
      place: location.pathname + location.search + ' · ' + navigator.userAgent.slice(0, 120) }),
  }).catch(() => { /* offline: nothing to do */ });
}

export function watchErrors() {
  window.addEventListener('error', e => {
    // A script from another site (a browser extension) gives no detail: not ours
    if (!e.message || e.message === 'Script error.') return;
    reportError(e.message, e.error?.stack);
  });
  window.addEventListener('unhandledrejection', e => {
    const r = e.reason as { message?: string; stack?: string; status?: number } | undefined;
    if (r && typeof r.status === 'number' && r.status < 500) return;   // a refusal the page already showed
    reportError(r?.message || String(r), r?.stack);
  });
}

/** Around each page: a fault in one page leaves the menu and the rest of the hub working */
export class PageGuard extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: Error, info: { componentStack?: string | null }) {
    reportError(error.message, (error.stack || '') + (info.componentStack || ''));
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="page empty">
        <h1>This page ran into a problem</h1>
        <p>It has been reported, so it can be put right. The rest of the hub still works.</p>
        <p><button className="btn primary" onClick={() => location.reload()}>Load it again</button></p>
      </div>
    );
  }
}
