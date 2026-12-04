/* A workspace's team chat. New messages are fetched every few seconds. */
import { useEffect, useRef, useState } from 'react';
import { api, type ChatMsg } from '../api';
import { ErrorBox, Loading } from '../ui';
import { possessive, timeOf } from './common';

export function Chat({ ws, wsName }: { ws: string; wsName: string }) {
  const [msgs, setMsgs] = useState<ChatMsg[] | null>(null);
  const [me, setMe] = useState('');
  const [canPost, setCanPost] = useState(false);
  const [text, setText] = useState('');
  const [problem, setProblem] = useState('');
  const [sending, setSending] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const last = useRef(0);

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
        setMsgs(m => !after || !m ? r.messages : [...m, ...r.messages.filter(x => !m.some(y => y.id === x.id))]);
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
      <div className="page-head"><div><h1>Chat</h1><p className="muted">{possessive(wsName)} team chat. Write @ and a first name to tell someone, or @all for everyone.</p></div></div>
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
            <textarea rows={2} value={text} onChange={e => setText(e.target.value)} placeholder="Write a message. Enter sends, Shift+Enter for a new line." aria-label="Message"
              onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }} />
            <button className="btn primary" disabled={!text.trim() || sending}>Send</button>
          </form>
        ) : <p className="small muted" style={{ padding: 12 }}>Viewers can read the chat but not write in it.</p>}
      </div>
    </div>
  );
}
