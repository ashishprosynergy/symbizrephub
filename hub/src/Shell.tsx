import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api, type Me, type Note, type Workspace } from './api';
import { Icon, Logo } from './ui';
import { go, linkProps, workspaceLink } from './router';
import { ChatDock, openChat } from './tools/DirectMessages';

export interface NavItem { path: string; label: string; icon: string; group?: string; badge?: number }

/** The frame every workspace sits in: switcher and account at the top, the
    workspace's own pages down the side (across the top on a phone). */
export function Shell({ me, current, nav, path, onSignOut, children }:
  { me: Me; current: Workspace | null; nav: NavItem[]; path: string; onSignOut: () => void; children: ReactNode }) {
  return (
    <div className={`shell${nav.length ? '' : ' no-nav'}`}>
      <header className="topbar">
        <a className="brand" {...linkProps('/')} aria-label="Symbiz Hub home"><Logo /></a>
        <Switcher me={me} current={current} />
        <span className="grow" />
        <a className="top-link" {...linkProps('/directory')} title="Directory: everyone at Symbiz"><Icon name="people" /><span>Directory</span></a>
        <MessagesLink path={path} />
        <Bell />
        <Account me={me} onSignOut={onSignOut} />
      </header>
      {nav.length > 0 && (
        <nav className="sidenav" aria-label={`${current?.name || ''} pages`}>
          {nav.map((n, i) => [
            n.group && n.group !== nav[i - 1]?.group ? <div key={'g-' + n.group} className="nav-group">{n.group}</div> : null,
            <a key={n.path} {...linkProps(n.path)} className={path === n.path ? 'active' : ''} aria-current={path === n.path ? 'page' : undefined}>
              <Icon name={n.icon} /> <span>{n.label}</span>{n.badge ? <span className="pill">{n.badge}</span> : null}
            </a>,
          ])}
        </nav>
      )}
      <main className="content">{children}</main>
      <ChatDock meId={me.user.id} path={path} />
    </div>
  );
}

/** Private messages, with how many are waiting. Checked every 30 seconds and on every page change. */
function MessagesLink({ path }: { path: string }) {
  const [unread, setUnread] = useState(0);
  useEffect(() => {
    const load = () => { if (document.visibilityState === 'visible') api<{ unread: number }>('/hub/messages/unread').then(r => setUnread(r.unread)).catch(() => {}); };
    load();
    const t = setInterval(load, 30000);
    window.addEventListener('hub:messages-read', load);
    return () => { clearInterval(t); window.removeEventListener('hub:messages-read', load); };
  }, [path]);
  return (
    <a className={`top-link msg-link${path.startsWith('/messages') ? ' on' : ''}`} href={linkProps('/messages').href} title="Messages: write to one person privately"
      onClick={e => { if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return; e.preventDefault(); if (!path.startsWith('/messages')) openChat(); }}
      aria-label={unread ? `Messages, ${unread} unread` : 'Messages'}>
      <Icon name="chat" /><span>Messages</span>{unread > 0 && <span className="bell-count msg-count">{unread > 9 ? '9+' : unread}</span>}
    </a>
  );
}

function useOutside(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const on = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) close(); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    document.addEventListener('mousedown', on); document.addEventListener('keydown', key);
    return () => { document.removeEventListener('mousedown', on); document.removeEventListener('keydown', key); };
  }, [open, close]);
  return ref;
}

function Switcher({ me, current }: { me: Me; current: Workspace | null }) {
  const [open, setOpen] = useState(false);
  const ref = useOutside(open, () => setOpen(false));
  const mine = me.workspaces.filter(w => w.role && w.url);
  return (
    <div className="switcher" ref={ref}>
      <button className="switch-btn" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(o => !o)}>
        <span className="switch-org">{me.org.name}</span>
        <span className="switch-ws">{current ? current.name : 'All workspaces'}</span>
        <Icon name="chevron" size={16} />
      </button>
      {open && (
        <div className="menu" role="menu">
          <a role="menuitem" {...linkProps('/')} onClickCapture={() => setOpen(false)} className={!current ? 'on' : ''}>
            <Icon name="grid" /> All workspaces
          </a>
          <div className="menu-sep">Your workspaces</div>
          {mine.map(w => (
            <a role="menuitem" key={w.key} {...workspaceLink(w.url!)} onClickCapture={() => setOpen(false)} className={current?.key === w.key ? 'on' : ''}>
              <span className={`dot ws-${w.key}`} /> {w.name}
              {w.status === 'preview' && <span className="pill">Preview</span>}
              {!w.url!.startsWith('/hub') && <Icon name="external" size={14} />}
            </a>
          ))}
          {!mine.length && <div className="menu-empty">You are not in any workspace yet.</div>}
        </div>
      )}
    </div>
  );
}

/** The bell: things given to you, mentions, meetings. Checked every minute. */
function Bell() {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<{ unread: number; notifications: Note[] } | null>(null);
  const ref = useOutside(open, () => setOpen(false));
  const load = () => api<{ unread: number; notifications: Note[] }>('/hub/notifications').then(setData).catch(() => {});
  useEffect(() => {
    load();
    const t = setInterval(() => { if (document.visibilityState === 'visible') load(); }, 60000);
    return () => clearInterval(t);
  }, []);
  const read = async (ids?: number[]) => { await api('/hub/notifications/read', { method: 'POST', json: { ids } }).catch(() => {}); load(); };
  const unread = data?.unread || 0;
  return (
    <div className="bell" ref={ref}>
      <button className="bell-btn" aria-haspopup="menu" aria-expanded={open} onClick={() => { setOpen(o => !o); if (!open) load(); }}
        aria-label={unread ? `${unread} new notifications` : 'Notifications'} title="Notifications">
        <Icon name="bell" />{unread > 0 && <span className="bell-count">{unread > 9 ? '9+' : unread}</span>}
      </button>
      {open && (
        <div className="menu right bell-menu" role="menu">
          <div className="menu-sep bell-head">Notifications{unread > 0 && <button className="linkish tiny" onClick={() => read()}>Mark all read</button>}</div>
          {!data ? <div className="menu-empty">Loading…</div> : !data.notifications.length ? <div className="menu-empty">Nothing new.</div>
            : data.notifications.map(n => (
              <button key={n.id} role="menuitem" className={`bell-item${n.read ? '' : ' unread'}`} onClick={() => { setOpen(false); read([n.id]); if (n.link) go(n.link); }}>
                <span>{n.text}</span><span className="tiny muted">{new Date(n.at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</span>
              </button>
            ))}
        </div>
      )}
    </div>
  );
}

function Account({ me, onSignOut }: { me: Me; onSignOut: () => void }) {
  const [open, setOpen] = useState(false);
  const ref = useOutside(open, () => setOpen(false));
  const initials = me.user.name.split(/\s+/).map(s => s[0]).slice(0, 2).join('').toUpperCase();
  return (
    <div className="account" ref={ref}>
      <button className="avatar" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(o => !o)} title={me.user.name}>{initials}</button>
      {open && (
        <div className="menu right" role="menu">
          <div className="menu-who"><strong>{me.user.name}</strong><span>{me.user.email}</span>{me.owner && <span className="pill">Owner</span>}</div>
          <button role="menuitem" onClick={onSignOut}><Icon name="out" /> Sign out</button>
        </div>
      )}
    </div>
  );
}
