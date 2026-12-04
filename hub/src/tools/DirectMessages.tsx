/* Private messages: one person writes to another. Only the two of them can read them.
   The list of conversations is on the left; the one that is open is on the right. */
import { useEffect, useRef, useState } from 'react';
import { api, type Convo, type DirPerson, type DM } from '../api';
import { ErrorBox, Icon, Loading, useLoad } from '../ui';
import { go, linkProps } from '../router';
import { timeOf } from './common';

const read = () => window.dispatchEvent(new Event('hub:messages-read'));

export function Messages({ meId, withId }: { meId: string; withId: string }) {
  const [convos, setConvos] = useState<Convo[] | null>(null);
  const [problem, setProblem] = useState('');
  const dir = useLoad(() => api<{ people: DirPerson[] }>('/hub/directory'));
  const loadList = () => api<{ conversations: Convo[] }>('/hub/messages').then(r => { setConvos(r.conversations); setProblem(''); }).catch(e => setProblem(e.message));
  useEffect(() => {
    loadList();
    const t = setInterval(() => { if (document.visibilityState === 'visible') loadList(); }, 15000);
    return () => clearInterval(t);
  }, []);
  const people = (dir.data?.people || []).filter(p => p.userId !== meId);
  const nameOf = (id: string) => people.find(p => p.userId === id)?.name || convos?.find(c => c.userId === id)?.name || '';

  return (
    <div className="page">
      <div className="page-head"><div><h1>Messages</h1><p className="muted">Write to one person privately. Only the two of you can read it.</p></div></div>
      {problem && <ErrorBox error={problem} />}
      <div className={`dm card${withId ? ' has-thread' : ''}`}>
        <aside className="dm-side">
          <div className="dm-new">
            <select value="" onChange={e => { if (e.target.value) go('/messages/' + e.target.value); }} aria-label="Start a new message">
              <option value="">New message to…</option>
              {people.map(p => <option key={p.userId} value={p.userId}>{p.name}{p.title ? ` (${p.title})` : ''}</option>)}
            </select>
          </div>
          <div className="dm-list">
            {!convos ? <Loading /> : !convos.length ? <p className="muted small" style={{ padding: 14 }}>No messages yet. Pick someone above, or use Message in the Directory.</p>
              : convos.map(c => (
                <a key={c.userId} {...linkProps('/messages/' + c.userId)} className={`dm-item${c.userId === withId ? ' on' : ''}${c.unread ? ' unread' : ''}`}>
                  <div className="dm-top"><strong>{c.name}</strong>{c.unread > 0 && <span className="pill">{c.unread}</span>}<span className="tiny muted">{whenOf(c.last.at)}</span></div>
                  <div className="dm-last">{c.last.mine ? 'You: ' : ''}{c.last.deleted ? <em>Message removed</em> : c.last.body}</div>
                </a>
              ))}
          </div>
        </aside>
        <section className="dm-thread">
          {withId ? <Thread key={withId} withId={withId} name={nameOf(withId)} onChange={loadList} />
            : <div className="dm-empty"><Icon name="chat" size={28} /><p>Choose a conversation, or start a new one.</p></div>}
        </section>
      </div>
    </div>
  );
}

function Thread({ withId, name, onChange }: { withId: string; name: string; onChange: () => void }) {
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
        const after = last.current;
        const r = await api<{ myId: string; other: { name: string }; messages: DM[] }>(`/hub/messages/with/${encodeURIComponent(withId)}${after ? `?after=${after}` : ''}`);
        if (stop) return;
        setMe(r.myId); setWho(r.other.name); setProblem('');
        if (r.messages.length) last.current = Math.max(last.current, r.messages[r.messages.length - 1].id);
        setMsgs(m => !after || !m ? r.messages : [...m, ...r.messages.filter(x => !m.some(y => y.id === x.id))]);
        if (r.messages.some(x => x.to === r.myId)) { read(); onChange(); }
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
  async function remove(m: DM) {
    try { await api(`/hub/messages/${m.id}`, { method: 'DELETE' }); setMsgs(x => (x || []).map(y => y.id === m.id ? { ...y, deleted: true, body: '' } : y)); onChange(); }
    catch (e) { setProblem((e as Error).message); }
  }
  const mineLast = msgs && [...msgs].reverse().find(m => m.from === me);
  let lastDay = '';
  return (
    <>
      <div className="dm-head">
        <a className="btn ghost small dm-back" {...linkProps('/messages')}>Back</a>
        <strong>{who || name || 'Message'}</strong><span className="tiny muted">Private: only the two of you see this</span>
      </div>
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
                <div className="chat-body">{m.deleted ? <em className="muted">Message removed</em> : m.body}
                  {m.from === me && !m.deleted && <button className="linkish tiny chat-del" onClick={() => remove(m)} aria-label="Remove message">remove</button>}</div>
              </div>
            </div>
          );
        })}
        {mineLast && msgs && msgs[msgs.length - 1].id === mineLast.id && <div className="dm-seen">{mineLast.read ? 'Seen' : 'Sent'}</div>}
        <div ref={end} />
      </div>
      <form className="chat-compose" onSubmit={e => { e.preventDefault(); send(); }}>
        <textarea rows={2} value={text} onChange={e => setText(e.target.value)} placeholder={`Write to ${(who || name || '').split(' ')[0] || 'them'}. Enter sends, Shift+Enter for a new line.`} aria-label="Message"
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
