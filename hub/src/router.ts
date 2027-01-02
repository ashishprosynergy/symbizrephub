import { okToLeave } from './unsaved';
import { useEffect, useState } from 'react';

/* A tiny router: the hub has a handful of pages, all under /hub/.
   Paths given to go() and linkProps() are inside the hub: '/sales/leads'. */
const BASE = '/hub';

export function currentPath() {
  const p = window.location.pathname.startsWith(BASE) ? window.location.pathname.slice(BASE.length) : '/';
  return p.replace(/\/+$/, '') || '/';
}

export const hubHref = (path: string) => BASE + (path === '/' ? '/' : path);

/** Move to a page. replace: the address catches up with what is already on
    screen (no new history entry, no scroll). */
export function go(path: string, opts: { replace?: boolean } = {}) {
  const full = hubHref(path);
  if (full !== window.location.pathname + window.location.search) window.history[opts.replace ? 'replaceState' : 'pushState'](null, '', full);
  window.dispatchEvent(new Event('hub:navigate'));
  if (!opts.replace) window.scrollTo(0, 0);
}

/* The query is part of where you are: a search result on the page you are
   already on (?open=, ?q=) must still open it, so a change of query alone re-renders */
const where = () => currentPath() + '\u0000' + window.location.search;
export function usePath() {
  const [at, setAt] = useState(where());
  const path = at.split('\u0000')[0];
  useEffect(() => {
    const on = () => setAt(where());
    window.addEventListener('popstate', on);
    window.addEventListener('hub:navigate', on);
    return () => { window.removeEventListener('popstate', on); window.removeEventListener('hub:navigate', on); };
  }, []);
  return path;
}

/** Props for an <a> that moves inside the hub without reloading the page */
export function linkProps(path: string) {
  return {
    href: hubHref(path),
    onClick: (e: React.MouseEvent) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
      e.preventDefault(); if (okToLeave()) go(path);
    },
  };
}

/** A workspace's address from the API: inside the hub, or another app (Rep Hub) */
export function workspaceLink(url: string) {
  return url.startsWith(BASE + '/') ? linkProps(url.slice(BASE.length)) : { href: url };
}
