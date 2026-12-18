/* Private messages: one person writes to another. Only the two of them can read them.
   Two ways to see them: a chat box that pops up over any page (minimise, expand,
   close), and the full Messages page. Both use the same list and conversation. */
import { useEffect, useRef, useState } from 'react';
import { api, type Convo, type DirPerson, type DM } from '../api';
import { ErrorBox, Icon, Loading } from '../ui';
import { go, linkProps } from '../router';
import { timeOf } from './common';
import { PhoneAlerts } from './PhoneAlerts';

const read = () => window.dispatchEvent(new Event('hub:messages-read'));

/** Open the chat box, on one person's conversation or on the list */
export function openChat(userId = '') {
  window.dispatchEvent(new CustomEvent('hub:dm-open', { detail: { userId } }));
}

/** Where to go back to from a page outside any workspace (Messages, Directory) */
export function backPath() {
  try { return sessionStorage.getItem('hub_back') || '/'; } catch { return '/'; }
}

/* ── shared pieces ── */

/* Kept between openings, and fetched once the Hub has loaded, so the box opens
   on what was there last time instead of "Loading…" while the server wakes up */
const KEEP = 'hub_dm_cache';
let convoCache: Convo[] | null = (() => { try { return JSON.parse(sessionStorage.getItem(KEEP) || 'null'); } catch { return null; } })();
let peopleCache: DirPerson[] | null = null;
let peopleAsking: Promise<DirPerson[]> | null = null;
function fetchConvos() {
  return api<{ conversations: Convo[] }>('/hub/messages').then(r => {
    convoCache = r.conversations; try { sessionStorage.setItem(KEEP, JSON.stringify(r.conversations)); } catch { /* private mode */ }
    return r.conversations;
  });
}
function fetchPeople(): Promise<DirPerson[]> {
  if (peopleCache) return Promise.resolve(peopleCache);
  if (!peopleAsking) peopleAsking = api<{ people: DirPerson[] }>('/hub/directory')
    .then(r => (peopleCache = r.people)).finally(() => { peopleAsking = null; });
  return peopleAsking;
}
/** Warm both, quietly, a moment after the Hub opens */
export function prefetchMessages() {
  const warm = () => { fetchConvos().catch(() => {}); fetchPeople().catch(() => {}); };
  const idle = (window as unknown as { requestIdleCallback?: (f: () => void) => void }).requestIdleCallback;
  if (idle) idle(warm); else setTimeout(warm, 1500);
}
function usePeople(active: boolean, meId: string) {
  const [people, setPeople] = useState<DirPerson[] | null>(peopleCache);
  const [problem, setProblem] = useState('');
  useEffect(() => {
    if (!active || people) return;
    fetchPeople().then(setPeople).catch(e => setProblem((e as Error).message || 'Could not load people'));
  }, [active]);   // eslint-disable-line react-hooks/exhaustive-deps
  return { people: (people || []).filter(p => p.userId !== meId), ready: !!people, problem };
}

function useConvos(active: boolean) {
  const [convos, setConvos] = useState<Convo[] | null>(convoCache);
  const [problem, setProblem] = useState('');
  const load = () => fetchConvos().then(c => { setConvos(c); setProblem(''); }).catch(e => setProblem(e.message));
  useEffect(() => {
    if (!active) return;
    load();
    const t = setInterval(() => { if (document.visibilityState === 'visible') load(); }, 15000);
    return () => clearInterval(t);
  }, [active]);
  return { convos, problem, reload: load };
}

/** Type a name to start a conversation. The matches stay inside the box, however many people there are. */
function NewMessage({ people, onPick, ready = true, problem = '' }: { people: DirPerson[]; onPick: (id: string) => void; ready?: boolean; problem?: string }) {
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = people.filter(p => {
    const hay = [p.name, p.title, p.email].filter(Boolean).join(' ').toLowerCase();
    return words.every(w => hay.includes(w));
  }).slice(0, 30);
  const box = useRef<HTMLInputElement>(null);
  const pick = (id: string) => { setQ(''); setOpen(false); onPick(id); };
  const close = () => { setQ(''); setOpen(false); box.current?.blur(); };
  return (
    <div className="person-pick">
      <div className="person-pick-row">
      <input ref={box} type="search" value={q} placeholder="New message: type a name…" aria-label="Start a new message: type a name" autoComplete="off"
        role="combobox" aria-expanded={open} aria-controls="dm-pick-list"
        onFocus={() => setOpen(true)} onBlur={() => setTimeout(() => setOpen(false), 150)}
        onChange={e => { setQ(e.target.value); setOpen(true); setHi(0); }}
        onKeyDown={e => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setHi(h => Math.min(h + 1, hits.length - 1)); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setHi(h => Math.max(h - 1, 0)); }
          else if (e.key === 'Enter' && hits[hi]) { e.preventDefault(); pick(hits[hi].userId); }
          else if (e.key === 'Escape') close();
        }} />
      {(open || q) && <button type="button" className="pick-x" onMouseDown={e => { e.preventDefault(); close(); }} aria-label="Close the list" title="Close"><Icon name="x" size={14} /></button>}
      </div>
      {open && (
        <ul className="person-pick-list" id="dm-pick-list" role="listbox">
          {hits.map((p, i) => (
            <li key={p.userId} role="option" aria-selected={i === hi} className={i === hi ? 'on' : ''}
              onMouseDown={e => { e.preventDefault(); pick(p.userId); }} onMouseEnter={() => setHi(i)}>
              <strong>{p.name}</strong>{p.title && <span className="muted"> · {p.title}</span>}
            </li>
          ))}
          {!hits.length && <li className="muted none">{problem ? `Could not load people: ${problem}` : ready ? 'Nobody by that name.' : 'Loading people…'}</li>}
        </ul>
      )}
    </div>
  );
}

function ConvoList({ convos, withId, onPick }: { convos: Convo[] | null; withId: string; onPick: (id: string) => void }) {
  if (!convos) return <Loading />;
  if (!convos.length) return <p className="muted small" style={{ padding: 14 }}>No messages yet. Pick someone above, or use Message in the Directory.</p>;
  return <>{convos.map(c => (
    <button key={c.userId} type="button" onClick={() => onPick(c.userId)} className={`dm-item${c.userId === withId ? ' on' : ''}${c.unread ? ' unread' : ''}`}>
      <div className="dm-top"><strong>{c.name}</strong>{c.unread > 0 && <span className="pill">{c.unread}</span>}<span className="tiny muted">{whenOf(c.last.at)}</span></div>
      <div className="dm-last">{c.last.mine ? 'You: ' : ''}{c.last.deleted ? <em>Message removed</em> : c.last.body}</div>
    </button>
  ))}</>;
}

/* ── the full page ── */

export function Messages({ meId, withId }: { meId: string; withId: string }) {
  const { convos, problem, reload } = useConvos(true);
  const { people, ready, problem: peopleProblem } = usePeople(true, meId);
  const nameOf = (id: string) => people.find(p => p.userId === id)?.name || convos?.find(c => c.userId === id)?.name || '';
  // The full page and the chat box are the same thing: close the box while the page is open
  useEffect(() => { window.dispatchEvent(new Event('hub:dm-hide')); }, []);

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <a className="back-link" {...linkProps(backPath())}><Icon name="back" size={16} /> Back</a>
          <h1>Messages</h1><p className="muted">Write to one person privately. Only the two of you can read it.</p>
        </div>
        <button className="btn ghost small" onClick={() => { openChat(withId); go(backPath()); }} title="Keep this conversation in a small box while you work">
          <Icon name="minus" size={14} /> Pop out</button>
      </div>
      {problem && <ErrorBox error={problem} />}
      <div className={`dm card${withId ? ' has-thread' : ''}`}>
        <aside className="dm-side">
          <PhoneAlerts />
          <div className="dm-new"><NewMessage people={people} ready={ready} problem={peopleProblem} onPick={id => go('/messages/' + id)} /></div>
          <div className="dm-list"><ConvoList convos={convos} withId={withId} onPick={id => go('/messages/' + id)} /></div>
        </aside>
        <section className="dm-thread">
          {withId ? <Thread key={withId} withId={withId} name={nameOf(withId)} onChange={reload} onBack={() => go('/messages')} />
            : <div className="dm-empty"><Icon name="chat" size={28} /><p>Choose a conversation, or start a new one.</p></div>}
        </section>
      </div>
    </div>
  );
}

/* ── the chat box over every page ── */

interface DockState { open: boolean; min: boolean; withId: string }
const DOCK_KEY = 'hub_dock';
const loadDock = (): DockState => { try { return { open: false, min: false, withId: '', ...JSON.parse(sessionStorage.getItem(DOCK_KEY) || '{}') }; } catch { return { open: false, min: false, withId: '' }; } };

export function ChatDock({ meId, path }: { meId: string; path: string }) {
  const [s, setS] = useState<DockState>(loadDock);
  const set = (next: Partial<DockState>) => setS(x => { const v = { ...x, ...next }; try { sessionStorage.setItem(DOCK_KEY, JSON.stringify(v)); } catch { /* private mode */ } return v; });
  useEffect(() => {
    const open = (e: Event) => {
      const id = (e as CustomEvent).detail?.userId || '';
      setS(x => {
        // A person: open on them. Messages pressed while the box is showing: close it. Otherwise open it.
        const v = id ? { open: true, min: false, withId: id } : x.open && !x.min ? { ...x, open: false } : { ...x, open: true, min: false };
        try { sessionStorage.setItem(DOCK_KEY, JSON.stringify(v)); } catch { /* private mode */ }
        return v;
      });
    };
    const hide = () => set({ open: false });
    window.addEventListener('hub:dm-open', open); window.addEventListener('hub:dm-hide', hide);
    return () => { window.removeEventListener('hub:dm-open', open); window.removeEventListener('hub:dm-hide', hide); };
  }, []);
  const onPage = path === '/messages' || path.startsWith('/messages/');
  const live = s.open && !onPage;
  const { convos, reload } = useConvos(live);
  const { people, ready, problem: peopleProblem } = usePeople(live, meId);
  if (!live) return null;
  const unread = (convos || []).reduce((n, c) => n + c.unread, 0);
  const who = s.withId ? (people.find(p => p.userId === s.withId)?.name || convos?.find(c => c.userId === s.withId)?.name || 'Message') : 'Messages';

  return (
    <div className={`dock${s.min ? ' min' : ''}`} role="dialog" aria-label={who}>
      <div className="dock-head" onClick={() => { if (s.min) set({ min: false }); }}>
        {s.withId && !s.min && <button className="dock-btn" onClick={e => { e.stopPropagation(); set({ withId: '' }); }} title="All conversations" aria-label="All conversations"><Icon name="back" size={16} /></button>}
        <strong className="dock-title">{who}</strong>
        {s.min && unread > 0 && <span className="pill">{unread}</span>}
        <span className="grow" />
        <button className="dock-btn" onClick={e => { e.stopPropagation(); set({ open: false }); go(s.withId ? '/messages/' + s.withId : '/messages'); }} title="Open the full page" aria-label="Open the full page"><Icon name="expand" size={15} /></button>
        <button className="dock-btn" onClick={e => { e.stopPropagation(); set({ min: !s.min }); }} title={s.min ? 'Open' : 'Minimise'} aria-label={s.min ? 'Open' : 'Minimise'}><Icon name={s.min ? 'up' : 'minus'} size={15} /></button>
        <button className="dock-btn" onClick={e => { e.stopPropagation(); set({ open: false }); }} title="Close" aria-label="Close"><Icon name="x" size={15} /></button>
      </div>
      {!s.min && (s.withId
        ? <div className="dock-body dm-thread"><Thread key={s.withId} withId={s.withId} name={who} onChange={reload} compact /></div>
        : <div className="dock-body">
            <PhoneAlerts compact />
            <div className="dm-new"><NewMessage people={people} ready={ready} problem={peopleProblem} onPick={id => set({ withId: id })} /></div>
            <div className="dm-list"><ConvoList convos={convos} withId="" onPick={id => set({ withId: id })} /></div>
          </div>)}
    </div>
  );
}

/* ── one conversation ── */

function Thread({ withId, name, onChange, onBack, compact }: { withId: string; name: string; onChange: () => void; onBack?: () => void; compact?: boolean }) {
  const [msgs, setMsgs] = useState<DM[] | null>(null);
  const [me, setMe] = useState('');
  const [who, setWho] = useState(name);
  const [text, setText] = useState('');
  const [problem, setProblem] = useState('');
  const [sending, setSending] = useState(false);
  const last = useRef(0);
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let stop = false;
    const pull = async () => {
      try {
        const after = 0;   // the whole conversation each time: edits and removals show on both sides
        const r = await api<{ myId: string; other: { name: string }; messages: DM[] }>(`/hub/messages/with/${encodeURIComponent(withId)}${after ? `?after=${after}` : ''}`);
        if (stop) return;
        setMe(r.myId); setWho(r.other.name); setProblem('');
        if (r.messages.length) last.current = Math.max(last.current, r.messages[r.messages.length - 1].id);
        setMsgs(m => { const fresh = r.messages.some(x => !m || !m.some(y => y.id === x.id)); if (fresh && r.messages.some(x => x.to === r.myId && !x.read)) { read(); onChange(); } return r.messages; });
      } catch (e) { if (!stop) setProblem((e as Error).message); }
    };
    pull();
    const t = setInterval(() => { if (document.visibilityState === 'visible') pull(); }, 5000);
    return () => { stop = true; clearInterval(t); };
  }, [withId]);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [msgs?.length]);

  async function send() {
    const body = text.trim(); if (!body || sending) return;
    setSending(true);
    try {
      const m = await api<DM>(`/hub/messages/with/${encodeURIComponent(withId)}`, { method: 'POST', json: { body } });
      setMsgs(x => [...(x || []), m]); last.current = Math.max(last.current, m.id); setText(''); onChange();
    } catch (e) { setProblem((e as Error).message); }
    setSending(false);
  }
  const [editing, setEditing] = useState<number | null>(null);
  const [draft, setDraft] = useState('');
  async function saveEdit(m: DM) {
    const body = draft.trim(); if (!body) return;
    try { const n = await api<DM>(`/hub/messages/${m.id}`, { method: 'PUT', json: { body } }); setMsgs(x => (x || []).map(y => y.id === m.id ? n : y)); setEditing(null); onChange(); }
    catch (e) { setProblem((e as Error).message); }
  }
  async function remove(m: DM) {
    if (!confirm('Delete this message? It is removed for both of you.')) return;
    try { await api(`/hub/messages/${m.id}`, { method: 'DELETE' }); setMsgs(x => (x || []).map(y => y.id === m.id ? { ...y, deleted: true, body: '' } : y)); onChange(); }
    catch (e) { setProblem((e as Error).message); }
  }
  const mineLast = msgs && [...msgs].reverse().find(m => m.from === me);
  const first = (who || name || '').split(' ')[0] || 'them';
  let lastDay = '';
  return (
    <>
      {!compact && <div className="dm-head">
        {onBack && <button className="btn ghost small dm-back" onClick={onBack}><Icon name="back" size={14} /> All</button>}
        <strong>{who || name || 'Message'}</strong><span className="tiny muted">Private: only the two of you see this</span>
      </div>}
      {problem && <ErrorBox error={problem} />}
      <div className="chat-list" aria-live="polite">
        {!msgs ? <Loading /> : !msgs.length ? <p className="muted">No messages yet. Say hello.</p> : msgs.map((m, i) => {
          const day = new Date(m.at).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
          const head = day !== lastDay; lastDay = day;
          const same = !head && msgs[i - 1]?.from === m.from && +new Date(m.at) - +new Date(msgs[i - 1].at) < 300000;
          return (
            <div key={m.id}>
              {head && <div className="chat-day">{day}</div>}
              <div className={`chat-msg${m.from === me ? ' mine' : ''}${same ? ' same' : ''}`}>
                {!same && <div className="chat-who"><strong>{m.from === me ? 'You' : who}</strong> <span className="tiny muted">{timeOf(m.at)}</span></div>}
                {editing === m.id ? (
                  <div className="dm-edit">
                    <textarea rows={2} value={draft} onChange={e => setDraft(e.target.value)} aria-label="Change your message" autoFocus
                      onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); saveEdit(m); } if (e.key === 'Escape') setEditing(null); }} />
                    <div className="dm-edit-btns"><button type="button" className="btn ghost small" onClick={() => setEditing(null)}>Cancel</button>
                      <button type="button" className="btn primary small" disabled={!draft.trim()} onClick={() => saveEdit(m)}>Save</button></div>
                  </div>
                ) : (
                  <div className="chat-body">{m.deleted ? <em className="muted">Message deleted</em> : m.body}
                    {m.edited && <span className="tiny muted"> (edited)</span>}
                    {m.from === me && !m.deleted && <span className="dm-acts">
                      <button type="button" className="dm-act" onClick={() => { setEditing(m.id); setDraft(m.body); }} title="Edit" aria-label="Edit this message"><Icon name="edit" size={13} /> Edit</button>
                      <button type="button" className="dm-act" onClick={() => remove(m)} title="Delete" aria-label="Delete this message"><Icon name="trash" size={13} /> Delete</button>
                    </span>}</div>
                )}
              </div>
            </div>
          );
        })}
        {mineLast && msgs && msgs[msgs.length - 1].id === mineLast.id && <div className="dm-seen">{mineLast.read ? 'Seen' : 'Sent'}</div>}
        <div ref={end} />
      </div>
      <form className="chat-compose" onSubmit={e => { e.preventDefault(); send(); }}>
        <textarea rows={compact ? 1 : 2} value={text} onChange={e => setText(e.target.value)} placeholder={compact ? `Write to ${first}…` : `Write to ${first}. Enter sends, Shift+Enter for a new line.`} aria-label="Message"
          onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }} />
        <button className="btn primary" disabled={!text.trim() || sending}>Send</button>
      </form>
    </>
  );
}

function whenOf(at: string) {
  const d = new Date(at), now = new Date();
  return d.toDateString() === now.toDateString() ? timeOf(at) : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}
