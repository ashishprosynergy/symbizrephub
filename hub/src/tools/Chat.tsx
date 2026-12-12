/* A workspace's team chat. New messages are fetched every few seconds. */
import { useEffect, useRef, useState } from 'react';
import { api, type ChatMsg, type DirPerson, type WsTeam } from '../api';
import { ErrorBox, Icon, Loading } from '../ui';
import { possessive, timeOf } from './common';
import { openChat } from './DirectMessages';

/** The "@name" being typed just before the cursor, if any */
function mentionAt(text: string, caret: number) {
  const m = /(^|\s)@([\p{L}'.-]*(?: [\p{L}'.-]*)?)$/u.exec(text.slice(0, caret));
  return m ? { start: caret - m[2].length - 1, query: m[2] } : null;
}

export function Chat({ ws, wsName }: { ws: string; wsName: string }) {
  const [msgs, setMsgs] = useState<ChatMsg[] | null>(null);
  const [me, setMe] = useState('');
  const [canPost, setCanPost] = useState(false);
  const [text, setText] = useState('');
  const [problem, setProblem] = useState('');
  const [sending, setSending] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const last = useRef(0);
  const box = useRef<HTMLTextAreaElement>(null);
  // Who can be named here (fresh each time, so people just added show up), and everyone else at Symbiz
  const [team, setTeam] = useState<WsTeam | null>(null);
  const [everyone, setEveryone] = useState<DirPerson[]>([]);
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
  const [hi, setHi] = useState(0);
  useEffect(() => {
    setTeam(null);
    api<WsTeam>(`/hub/ws/${ws}/team`).then(setTeam).catch(() => {});
    api<{ people: DirPerson[] }>('/hub/directory').then(r => setEveryone(r.people)).catch(() => {});
  }, [ws]);
  const q = (mention?.query || '').toLowerCase();
  const inTeam = (team?.people || []).filter(p => p.userId !== team?.myId);
  const picks = mention ? [
    ...('all'.startsWith(q) || 'everyone'.startsWith(q) ? [{ userId: '@all', name: 'all', note: `everyone in ${wsName}` }] : []),
    ...inTeam.filter(p => String(p.name).toLowerCase().split(/\s+/).some(w => w.startsWith(q)) || String(p.name).toLowerCase().startsWith(q))
      .map(p => ({ userId: p.userId, name: p.name, note: '' })),
  ].slice(0, 8) : [];
  // Named but not in this team: say so, and offer a private message instead
  const outside = mention && q.length >= 2 && !picks.length
    ? everyone.filter(p => !inTeam.some(t => t.userId === p.userId) && p.userId !== team?.myId && String(p.name).toLowerCase().split(/\s+/).some(w => w.startsWith(q))).slice(0, 3)
    : [];
  function track(value: string, caret: number) { setMention(mentionAt(value, caret)); setHi(0); }
  function choose(name: string) {
    if (!mention) return;
    const el = box.current; const caret = el ? el.selectionStart : text.length;
    const next = text.slice(0, mention.start) + '@' + name + ' ' + text.slice(caret);
    setText(next); setMention(null);
    requestAnimationFrame(() => { if (el) { const at = mention.start + name.length + 2; el.focus(); el.setSelectionRange(at, at); } });
  }

  useEffect(() => {
    let stop = false; last.current = 0; setMsgs(null);
    const pull = async () => {
      try {
        const after = last.current;
        const r = await api<{ messages: ChatMsg[]; myId: string; canPost: boolean }>(`/hub/ws/${ws}/chat${after ? `?after=${after}` : ''}`);
        if (stop) return;
        setMe(r.myId); setCanPost(r.canPost); setProblem('');
        if (r.messages.length) last.current = Math.max(last.current, r.messages[r.messages.length - 1].id);
        // The first read replaces the list; later reads add only what is new
        // Keep the latest 500 on the page, so a very busy room stays quick to scroll
        setMsgs(m => (!after || !m ? r.messages : [...m, ...r.messages.filter(x => !m.some(y => y.id === x.id))]).slice(-500));
        // A full batch means more are waiting (a whole room posting at once): fetch the rest now, not in 6 seconds
        if (after && r.messages.length >= 200 && !stop) await pull();
      } catch (e) { if (!stop) setProblem((e as Error).message); }
    };
    pull();
    const t = setInterval(() => { if (document.visibilityState === 'visible') pull(); }, 6000);
    return () => { stop = true; clearInterval(t); };
  }, [ws]);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [msgs?.length]);

  async function send() {
    const body = text.trim(); if (!body || sending) return;
    setSending(true);
    try {
      const m = await api<ChatMsg>(`/hub/ws/${ws}/chat`, { method: 'POST', json: { body } });
      setMsgs(x => [...(x || []), m]); last.current = Math.max(last.current, m.id); setText('');
    } catch (e) { setProblem((e as Error).message); }
    setSending(false);
  }
  async function remove(m: ChatMsg) {
    try { await api(`/hub/ws/${ws}/chat/${m.id}`, { method: 'DELETE' }); setMsgs(x => (x || []).map(y => y.id === m.id ? { ...y, deleted: true, body: '' } : y)); }
    catch (e) { setProblem((e as Error).message); }
  }
  let lastDay = '';
  return (
    <div className="page chat-page">
      <div className="page-head"><div><h1>Chat</h1><p className="muted">{possessive(wsName)} team chat. Type @ to pick someone to tell, or @all for everyone. To reach one person privately, use Messages.</p></div></div>
      {problem && <ErrorBox error={problem} />}
      <div className="chat card">
        <div className="chat-list" aria-live="polite">
          {!msgs ? <Loading /> : !msgs.length ? <p className="muted">No messages yet. Say hello.</p> : msgs.map((m, i) => {
            const day = new Date(m.at).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
            const head = day !== lastDay; lastDay = day;
            const same = !head && msgs[i - 1]?.userId === m.userId && +new Date(m.at) - +new Date(msgs[i - 1].at) < 300000;
            return (
              <div key={m.id}>
                {head && <div className="chat-day">{day}</div>}
                <div className={`chat-msg${m.userId === me ? ' mine' : ''}${same ? ' same' : ''}`}>
                  {!same && <div className="chat-who"><strong>{m.name}</strong> <span className="tiny muted">{timeOf(m.at)}</span></div>}
                  <div className="chat-body">{m.deleted ? <em className="muted">Message removed</em> : m.body}
                    {m.userId === me && !m.deleted && <button className="linkish tiny chat-del" onClick={() => remove(m)} aria-label="Remove message">remove</button>}</div>
                </div>
              </div>
            );
          })}
          <div ref={end} />
        </div>
        {canPost ? (
          <form className="chat-compose" onSubmit={e => { e.preventDefault(); send(); }}>
            <div className="mention-wrap">
              {mention && (picks.length > 0 || outside.length > 0 || q.length >= 2) && (
                <ul className="mention-list" role="listbox" aria-label="People you can name">
                  {picks.map((p, i) => (
                    <li key={p.userId} role="option" aria-selected={i === hi} className={i === hi ? 'on' : ''}
                      onMouseDown={e => { e.preventDefault(); choose(p.name); }} onMouseEnter={() => setHi(i)}>
                      <strong>@{p.name}</strong>{p.note && <span className="muted"> · {p.note}</span>}
                    </li>
                  ))}
                  {!picks.length && outside.map(p => (
                    <li key={p.userId} className="mention-out">
                      <span><strong>{p.name}</strong> <span className="muted">is not in {wsName}, so a mention here won't reach them.</span></span>
                      <button type="button" className="btn small" onMouseDown={e => { e.preventDefault(); openChat(p.userId); setMention(null); }}><Icon name="chat" size={13} /> Message privately</button>
                    </li>
                  ))}
                  {!picks.length && !outside.length && <li className="muted">No one in {wsName} by that name.</li>}
                </ul>
              )}
              <textarea ref={box} rows={2} value={text} placeholder="Write a message. Type @ to name someone. Enter sends, Shift+Enter for a new line." aria-label="Message"
                onChange={e => { setText(e.target.value); track(e.target.value, e.target.selectionStart); }}
                onClick={e => track(e.currentTarget.value, e.currentTarget.selectionStart)}
                onBlur={() => setTimeout(() => setMention(null), 150)}
                onKeyDown={e => {
                  if (mention && picks.length) {
                    if (e.key === 'ArrowDown') { e.preventDefault(); setHi(h => (h + 1) % picks.length); return; }
                    if (e.key === 'ArrowUp') { e.preventDefault(); setHi(h => (h - 1 + picks.length) % picks.length); return; }
                    if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); choose(picks[hi].name); return; }
                  }
                  if (e.key === 'Escape') { setMention(null); return; }
                  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
                }} />
            </div>
            <button className="btn primary" disabled={!text.trim() || sending}>Send</button>
          </form>
        ) : <p className="small muted" style={{ padding: 12 }}>Viewers can read the chat but not write in it.</p>}
      </div>
    </div>
  );
}
