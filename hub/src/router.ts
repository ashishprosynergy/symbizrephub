import { useEffect, useState } from 'react';

/* A tiny router: the hub has a handful of pages, all under /hub/.
   Paths given to go() and linkProps() are inside the hub: '/sales/leads'. */
const BASE = '/hub';

export function currentPath() {
  const p = window.location.pathname.startsWith(BASE) ? window.location.pathname.slice(BASE.length) : '/';
  return p.replace(/\/+$/, '') || '/';
}

export const hubHref = (path: string) => BASE + (path === '/' ? '/' : path);

export function go(path: string) {
  const full = hubHref(path);
  if (full !== window.location.pathname) window.history.pushState(null, '', full);
  window.dispatchEvent(new Event('hub:navigate'));
  window.scrollTo(0, 0);
}

export function usePath() {
  const [path, setPath] = useState(currentPath());
  useEffect(() => {
    const on = () => setPath(currentPath());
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
      e.preventDefault(); go(path);
    },
  };
}

/** A workspace's address from the API: inside the hub, or another app (Rep Hub) */
export function workspaceLink(url: string) {
  return url.startsWith(BASE + '/') ? linkProps(url.slice(BASE.length)) : { href: url };
}
