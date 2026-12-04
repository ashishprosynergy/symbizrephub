/* L10 / EOS, one set per workspace (replacing Ninety): the weekly meeting,
   the scorecard, rocks, to-dos, issues and headlines. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, type Item, type ItemKind, type L10Data, type L10Recap, type L10Schedule, type Meeting, type WsTeam } from '../api';
import { Card, ErrorBox, fmtDate, Icon, Loading, Stat, useLoad } from '../ui';
import { addDaysIso, firstName, nameOf, possessive, todayIso, useWsTeam } from './common';

type Tab = 'meeting' | 'scorecard' | 'rock' | 'todo' | 'issue' | 'headline';
const TABS: { key: Tab; label: string }[] = [
  { key: 'meeting', label: 'L10 meeting' }, { key: 'scorecard', label: 'Scorecard' }, { key: 'rock', label: 'Rocks' },
  { key: 'todo', label: 'To-dos' }, { key: 'issue', label: 'Issues' }, { key: 'headline', label: 'Headlines' },
];
const KIND_LABEL: Record<ItemKind, string> = { rock: 'rock', todo: 'to-do', issue: 'issue', headline: 'headline' };

export function L10({ ws, wsName }: { ws: string; wsName: string }) {
  const [tab, setTab] = useState<Tab>((new URLSearchParams(window.location.search).get('tab') as Tab) || 'meeting');
  const data = useLoad(() => api<L10Data>(`/hub/ws/${ws}/l10`), [ws]);
  const team = useWsTeam(ws);
  const [problem, setProblem] = useState('');
  const act = async (fn: () => Promise<unknown>) => { setProblem(''); try { await fn(); data.reload(); } catch (e) { setProblem((e as Error).message); } };
  const d = data.data;
  const open = (k: ItemKind) => (d?.items || []).filter(i => i.kind === k && !i.done);
  // Everyone's page stays in step: every few seconds during a meeting (less often otherwise)
  // a small check says whether the meeting or any list changed, and only then is the page reloaded
  const shown = useRef('');
  shown.current = d ? sigOf(d.live, d.stamp) : '';
  const isLive = !!d?.live;
  useEffect(() => {
    const t = setInterval(async () => {
      if (document.hidden || !shown.current) return;
      try {
        const p = await api<{ live: Meeting | null; stamp: string }>(`/hub/ws/${ws}/l10/pulse`);
        if (sigOf(p.live, p.stamp) !== shown.current) data.reload();
      } catch { /* the next check tries again */ }
    }, isLive ? 4000 : 20000);
    return () => clearInterval(t);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ws, isLive]);
  return (
    <div className="page">
      <div className="page-head">
        <div><h1>L10</h1><p className="muted">{possessive(wsName)} weekly meeting, scorecard, rocks, to-dos and issues.</p></div>
        <button className="btn" onClick={data.reload} disabled={data.busy}><Icon name="refresh" size={16} /> Refresh</button>
      </div>
      <div className="seg tabs" role="tablist">
        {TABS.map(t => (
          <button key={t.key} role="tab" aria-selected={tab === t.key} className={tab === t.key ? 'on' : ''} onClick={() => setTab(t.key)}>
            {t.label}{d && ['rock', 'todo', 'issue', 'headline'].includes(t.key) ? ` (${open(t.key as ItemKind).length})` : ''}
          </button>
        ))}
      </div>
      {(data.error || problem) && <ErrorBox error={data.error || problem} />}
      {d?.live && tab !== 'meeting' && (
        <div className="l10-live-note"><span className="live-dot" /> The L10 meeting is on now.
          <button className="btn primary small" onClick={() => setTab('meeting')}>Go to the meeting</button></div>
      )}
      {!d || !team ? <Loading /> : tab === 'meeting' ? <MeetingRunner ws={ws} d={d} team={team} act={act} />
        : tab === 'scorecard' ? <Scorecard ws={ws} d={d} team={team} act={act} />
          : <Items ws={ws} kind={tab} d={d} team={team} act={act} />}
    </div>
  );
}

type Act = (fn: () => Promise<unknown>) => Promise<void>;
/** What the meeting page is showing, to compare with the server's latest */
const sigOf = (m: Meeting | null, stamp: string) =>
  JSON.stringify(m ? [m.id, m.step, m.attendees, m.ratings, m.notes, m.endedAt, m.link] : null) + '|' + stamp;

/* ── rocks, to-dos, issues, headlines ── */
function Items({ ws, kind, d, team, act, compact }: { ws: string; kind: ItemKind; d: L10Data; team: WsTeam; act: Act; compact?: boolean }) {
  const [showDone, setShowDone] = useState(false);
  const [mineOnly, setMineOnly] = useState(false);
  const all = d.items.filter(i => i.kind === kind);
  const list = all.filter(i => (showDone || !i.done) && (!mineOnly || i.ownerId === team.myId))
    .sort((a, b) => Number(a.done) - Number(b.done) || (a.priority ?? 9) - (b.priority ?? 9) || String(a.due || '9').localeCompare(String(b.due || '9')));
  const today = todayIso();
  const mayChange = (i: Item) => d.canManage || i.ownerId === team.myId || i.createdBy === team.myId;
  const put = (i: Item, json: Record<string, unknown>) => act(() => api(`/hub/ws/${ws}/items/${i.id}`, { method: 'PUT', json }));
  const doneCount = all.filter(i => i.done).length;
  const rocks = kind === 'rock' ? all.filter(i => !i.done || i.status === 'done') : [];
  return (
    <>
      {kind === 'rock' && !compact && rocks.length > 0 && (
        <div className="stats">
          <Stat label="Rocks" value={rocks.length} />
          <Stat label="On track" value={rocks.filter(r => r.status === 'on').length} />
          <Stat label="Off track" value={rocks.filter(r => r.status === 'off').length} tone={rocks.some(r => r.status === 'off') ? 'warn' : undefined} />
          <Stat label="Done" value={rocks.filter(r => r.status === 'done').length} />
        </div>
      )}
      <Card title={compact ? undefined : `${list.length} ${KIND_LABEL[kind]}${list.length === 1 ? '' : 's'}`}
        action={compact ? undefined : <span className="nowrap">
          <label className="small check"><input type="checkbox" checked={mineOnly} onChange={e => setMineOnly(e.target.checked)} /> Only mine</label>{' '}
          {kind !== 'rock' && doneCount > 0 && <label className="small check"><input type="checkbox" checked={showDone} onChange={e => setShowDone(e.target.checked)} /> Show done ({doneCount})</label>}
        </span>}>
        {d.canEdit && <AddItem ws={ws} kind={kind} team={team} act={act} />}
        {!list.length ? <p className="muted">{kind === 'issue' ? 'No open issues.' : kind === 'todo' ? 'No open to-dos.' : kind === 'rock' ? 'No rocks yet. Set this quarter\'s rocks above.' : 'No headlines.'}</p> : (
          <ul className="items">
            {list.map(i => (
              <ItemRow key={i.id} i={i} kind={kind} team={team} today={today} may={mayChange(i)} canManage={d.canManage}
                onPut={json => put(i, json)}
                onDelete={() => act(() => api(`/hub/ws/${ws}/items/${i.id}`, { method: 'DELETE' }))}
                onSolve={todo => act(async () => {
                  await api(`/hub/ws/${ws}/items`, { method: 'POST', json: { kind: 'todo', ...todo, notes: `From the issue: ${i.title}` } });
                  await api(`/hub/ws/${ws}/items/${i.id}`, { method: 'PUT', json: { done: true } });
                })} />
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}

function ItemRow({ i, kind, team, today, may, canManage, onPut, onDelete, onSolve }: {
  i: Item; kind: ItemKind; team: WsTeam; today: string; may: boolean; canManage: boolean;
  onPut: (json: Record<string, unknown>) => void; onDelete: () => void; onSolve: (todo: { title: string; ownerId: string; due: string }) => void;
}) {
  const [edit, setEdit] = useState(false);
  const [solving, setSolving] = useState(false);
  const [todo, setTodo] = useState({ title: '', ownerId: i.ownerId || team.myId, due: addDaysIso(todayIso(), 7) });
  const [title, setTitle] = useState(i.title);
  const [notes, setNotes] = useState(i.notes);
  const late = !i.done && i.due && i.due < today;
  return (
    <li className={`item${i.done ? ' done' : ''}`}>
      {kind === 'todo' && <input type="checkbox" checked={i.done} disabled={!may} onChange={e => onPut({ done: e.target.checked })} aria-label={`Done: ${i.title}`} />}
      {kind === 'issue' && <select className="prio" value={i.priority ?? ''} disabled={!may} onChange={e => onPut({ priority: e.target.value ? Number(e.target.value) : null })} aria-label="Priority">
        <option value="">–</option><option value="1">1</option><option value="2">2</option><option value="3">3</option></select>}
      {kind === 'rock' && <select className={`rock-status ${i.status || ''}`} value={i.status || 'on'} disabled={!may} onChange={e => onPut({ status: e.target.value })} aria-label="Status">
        <option value="on">On track</option><option value="off">Off track</option><option value="done">Done</option></select>}
      <div className="item-main">
        {edit ? (
          <div className="item-edit">
            <input value={title} onChange={e => setTitle(e.target.value)} aria-label="Title" autoFocus />
            <textarea value={notes} onChange={e => setNotes(e.target.value)} rows={2} placeholder="Notes" aria-label="Notes" />
            <div><button className="btn primary small" onClick={() => { onPut({ title, notes }); setEdit(false); }}>Save</button>{' '}
              <button className="btn ghost small" onClick={() => { setEdit(false); setTitle(i.title); setNotes(i.notes); }}>Cancel</button></div>
          </div>
        ) : <>
          <span className="item-title">{i.title}</span>
          {i.notes && <div className="small muted pre">{i.notes}</div>}
        </>}
        {solving && (
          <form className="add-row solve-form" onSubmit={e => { e.preventDefault(); if (todo.title.trim()) { onSolve(todo); setSolving(false); } }}>
            <input value={todo.title} onChange={e => setTodo({ ...todo, title: e.target.value })} placeholder="The to-do that solves it" aria-label="To-do" autoFocus />
            <select value={todo.ownerId} onChange={e => setTodo({ ...todo, ownerId: e.target.value })} aria-label="Who">{team.people.map(p => <option key={p.userId} value={p.userId}>{p.name}</option>)}</select>
            <input type="date" value={todo.due} onChange={e => setTodo({ ...todo, due: e.target.value })} aria-label="Due" />
            <button className="btn primary small" disabled={!todo.title.trim()}>Add the to-do and close the issue</button>
            <button type="button" className="btn ghost small" onClick={() => setSolving(false)}>Cancel</button>
          </form>
        )}
        <div className="item-meta tiny">
          {may || canManage
            ? <select value={i.ownerId || ''} onChange={e => onPut({ ownerId: e.target.value })} aria-label="Owner">
                {team.people.map(p => <option key={p.userId} value={p.userId}>{p.name}</option>)}</select>
            : <span>{nameOf(team, i.ownerId) || 'Nobody'}</span>}
          {(kind === 'rock' || kind === 'todo') && (may
            ? <input type="date" value={i.due || ''} onChange={e => onPut({ due: e.target.value || null })} aria-label="Due" className={late ? 'over' : ''} />
            : i.due && <span className={late ? 'over' : ''}>Due {fmtDate(i.due)}</span>)}
          {late && <span className="over">Late</span>}
        </div>
      </div>
      <span className="item-actions nowrap">
        {kind === 'issue' && !i.done && may && !solving && <button className="btn ghost small" onClick={() => setSolving(true)} title="Solved: write the to-do that fixes it, then the issue closes">Solve</button>}
        {kind === 'issue' && !i.done && may && <button className="btn ghost small" onClick={() => onPut({ done: true })}>Close</button>}
        {kind === 'headline' && !i.done && may && <button className="btn ghost small" onClick={() => onPut({ kind: 'issue' })} title="Needs discussing: move it to the issues list">To issues</button>}
        {kind === 'headline' && !i.done && may && <button className="btn ghost small" onClick={() => onPut({ done: true })}>Done</button>}
        {i.done && kind !== 'todo' && kind !== 'rock' && may && <button className="btn ghost small" onClick={() => onPut({ done: false })}>Reopen</button>}
        {may && !edit && <button className="btn ghost small" onClick={() => setEdit(true)}>Edit</button>}
        {may && <button className="btn ghost small" onClick={() => { if (confirm(`Remove "${i.title}"?`)) onDelete(); }} aria-label="Remove">✕</button>}
      </span>
    </li>
  );
}

function AddItem({ ws, kind, team, act }: { ws: string; kind: ItemKind; team: WsTeam; act: Act }) {
  const [title, setTitle] = useState('');
  const [owner, setOwner] = useState(team.myId);
  const [due, setDue] = useState(kind === 'todo' ? addDaysIso(todayIso(), 7) : kind === 'rock' ? quarterEnd() : '');
  const [prio, setPrio] = useState('');
  const save = () => title.trim() && act(async () => {
    await api(`/hub/ws/${ws}/items`, { method: 'POST', json: { kind, title, ownerId: owner, due: due || null, priority: prio || null } });
    setTitle(''); setPrio('');
  });
  return (
    <form className="add-row" onSubmit={e => { e.preventDefault(); save(); }}>
      <input value={title} onChange={e => setTitle(e.target.value)} placeholder={`Add ${kind === 'issue' ? 'an' : 'a'} ${KIND_LABEL[kind]}`} aria-label={`New ${KIND_LABEL[kind]}`} />
      <select value={owner} onChange={e => setOwner(e.target.value)} aria-label="Owner">{team.people.map(p => <option key={p.userId} value={p.userId}>{p.name}</option>)}</select>
      {(kind === 'rock' || kind === 'todo') && <input type="date" value={due} onChange={e => setDue(e.target.value)} aria-label="Due" />}
      {kind === 'issue' && <select value={prio} onChange={e => setPrio(e.target.value)} aria-label="Priority"><option value="">Priority</option><option>1</option><option>2</option><option>3</option></select>}
      <button className="btn primary" disabled={!title.trim()}>Add</button>
    </form>
  );
}

function quarterEnd() {
  const d = new Date(); const q = Math.floor(d.getMonth() / 3);
  return new Date(d.getFullYear(), q * 3 + 3, 0).toLocaleDateString('en-CA');
}

/* ── the scorecard ── */
function Scorecard({ ws, d, team, act }: { ws: string; d: L10Data; team: WsTeam; act: Act }) {
  const weeks = d.weeks;   // newest first, so this week is always in view
  const val = useMemo(() => new Map(d.values.map(v => [`${v.measureId}|${v.week}`, v.value])), [d.values]);
  const [add, setAdd] = useState({ name: '', ownerId: team.myId, goal: '', dir: 'min', source: '' });
  const hit = (m: { goal: number | null; dir: string }, v: number | null | undefined) =>
    v == null || m.goal == null ? null : m.dir === 'max' ? v <= m.goal : v >= m.goal;
  const pct = (source: string | null) => source === 'todos.done' ? '%' : '';
  const average = (id: number) => {
    const xs = weeks.map(w => val.get(`${id}|${w}`)).filter((v): v is number => v != null);
    return xs.length ? Math.round((10 * xs.reduce((s, x) => s + x, 0)) / xs.length) / 10 : null;
  };
  return (
    <Card title="Scorecard" action={<span className="small muted">Weeks start on Monday. Owners enter their own numbers; the ones marked auto fill themselves in.</span>}>
      {!d.measures.length ? <p className="muted">No measurables yet.{d.canManage ? ' Add the five to fifteen numbers this team looks at every week.' : ''}</p> : (
        <div className="table-wrap">
          <table className="table scorecard">
            <thead><tr><th>Measurable</th><th>Who</th><th className="right">Goal</th><th className="right" title={`Average over the ${weeks.length} weeks shown`}>Avg</th>
              {weeks.map(w => <th key={w} className={`right${w === d.thisWeek ? ' now' : ''}`}>{new Date(w + 'T12:00:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}</th>)}
              {d.canManage && <th aria-label="Actions" />}</tr></thead>
            <tbody>{d.measures.map(m => {
              const may = !m.source && (d.canManage || m.ownerId === team.myId);
              const avg = average(m.id);
              return (
                <tr key={m.id}>
                  <td><strong>{m.name}</strong>{m.source && <> <span className="tag auto-tag" title={`Fills itself in: ${d.sources[m.source] || m.source}`}>auto</span></>}</td>
                  <td className="nowrap">{firstName(nameOf(team, m.ownerId) || '–')}</td>
                  <td className="right nowrap">{m.goal == null ? '–' : `${m.dir === 'max' ? '≤' : '≥'} ${m.goal}${pct(m.source)}`}</td>
                  <td className={`right nowrap sc-avg${hit(m, avg) === false ? ' miss' : hit(m, avg) ? ' hit' : ''}`}>{avg == null ? '–' : `${avg}${pct(m.source)}`}</td>
                  {weeks.map(w => {
                    const v = val.get(`${m.id}|${w}`); const h = hit(m, v);
                    return (
                      <td key={w} className={`right sc-cell${h === false ? ' miss' : h ? ' hit' : ''}${m.source ? ' auto' : ''}`} title={h === false ? 'Missed the goal' : h ? 'Met the goal' : ''}>
                        {may ? <ScoreInput value={v ?? null} onSave={value => act(() => api(`/hub/ws/${ws}/measures/${m.id}/values`, { method: 'PUT', json: { week: w, value } }))} />
                          : v != null ? `${v}${pct(m.source)}` : <span className="muted">–</span>}
                      </td>
                    );
                  })}
                  {d.canManage && <td><button className="btn ghost small" aria-label={`Remove ${m.name}`} onClick={() => {
                    if (confirm(`Take "${m.name}" off the scorecard? Its numbers are kept.`)) act(() => api(`/hub/ws/${ws}/measures/${m.id}`, { method: 'PUT', json: { active: false } }));
                  }}>✕</button></td>}
                </tr>
              );
            })}</tbody>
          </table>
        </div>
      )}
      {d.canManage && (
        <form className="add-row" onSubmit={e => { e.preventDefault(); if (add.name.trim()) act(async () => {
          await api(`/hub/ws/${ws}/measures`, { method: 'POST', json: { ...add, source: add.source || null } }); setAdd({ ...add, name: '', goal: '', source: '' }); }); }}>
          <input value={add.name} onChange={e => setAdd({ ...add, name: e.target.value })} placeholder="Add a measurable, e.g. Calls made" aria-label="Measurable" />
          <select value={add.ownerId} onChange={e => setAdd({ ...add, ownerId: e.target.value })} aria-label="Owner">{team.people.map(p => <option key={p.userId} value={p.userId}>{p.name}</option>)}</select>
          <select value={add.source} onChange={e => setAdd({ ...add, source: e.target.value })} aria-label="Where the number comes from">
            <option value="">Typed in each week</option>
            {Object.entries(d.sources).map(([k, label]) => <option key={k} value={k}>Auto: {label}</option>)}
          </select>
          <select value={add.dir} onChange={e => setAdd({ ...add, dir: e.target.value })} aria-label="Goal is"><option value="min">At least</option><option value="max">At most</option></select>
          <input type="number" value={add.goal} onChange={e => setAdd({ ...add, goal: e.target.value })} placeholder="Goal" aria-label="Goal" style={{ width: 90 }} />
          <button className="btn primary" disabled={!add.name.trim()}>Add</button>
        </form>
      )}
      <p className="tiny muted">Green: met the goal. Red: missed it. The red ones are worth raising as issues.</p>
    </Card>
  );
}

function ScoreInput({ value, onSave }: { value: number | null; onSave: (v: string) => void }) {
  const [v, setV] = useState(value == null ? '' : String(value));
  useEffect(() => { setV(value == null ? '' : String(value)); }, [value]);
  return <input className="sc-input" inputMode="decimal" value={v} onChange={e => setV(e.target.value)} aria-label="Number"
    onBlur={() => { if (v !== (value == null ? '' : String(value))) onSave(v); }}
    onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }} />;
}

/* ── running the L10 meeting ── */
const AGENDA: { key: string; label: string; minutes: number; hint: string }[] = [
  { key: 'segue', label: 'Segue', minutes: 5, hint: 'Each person: one good thing, personal and professional.' },
  { key: 'scorecard', label: 'Scorecard', minutes: 5, hint: 'Each number: on or off. Anything off goes to the issues list.' },
  { key: 'rocks', label: 'Rock review', minutes: 5, hint: 'Each rock: on track or off track. Off track goes to issues.' },
  { key: 'headlines', label: 'Headlines', minutes: 5, hint: 'Good and bad news about customers and people, in a sentence. Anything that needs talking about goes to issues.' },
  { key: 'todos', label: 'To-do list', minutes: 5, hint: 'Each to-do from last week: done or not done. Aim for nine in ten done.' },
  { key: 'ids', label: 'IDS', minutes: 60, hint: 'Identify, discuss, solve. Take the issues in priority order; each one is solved by a to-do.' },
  { key: 'conclude', label: 'Conclude', minutes: 5, hint: 'Recap the new to-dos, agree any messages to pass on, then everyone rates the meeting from 1 to 10.' },
];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const clockOf = (time: string) => { const [h, m] = time.split(':').map(Number); return new Date(2000, 0, 1, h, m).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }); };
function nextL10(s: L10Schedule) {
  const now = new Date(); const [h, m] = s.time.split(':').map(Number);
  for (let i = 0; i < 8; i++) { const x = new Date(now); x.setDate(now.getDate() + i); x.setHours(h, m, 0, 0); if (x.getDay() === s.day && +x + s.minutes * 60000 > +now) return x; }
  return null;
}
const ratingOf = (m: Meeting) => { const r = Object.values(m.ratings); return r.length ? (r.reduce((s, x) => s + x, 0) / r.length).toFixed(1) : '–'; };
const ratePct = (r: { done: number; total: number }) => (r.total ? Math.round((100 * r.done) / r.total) : null);

function MeetingRunner({ ws, d, team, act }: { ws: string; d: L10Data; team: WsTeam; act: Act }) {
  const live = d.live;
  const me = team.myId;
  const [now, setNow] = useState(Date.now());
  const [rating, setRating] = useState('');
  const [messages, setMessages] = useState(live?.notes || '');
  const typing = useRef(false);
  const [emailRecap, setEmailRecap] = useState(true);
  const [editSchedule, setEditSchedule] = useState(false);
  useEffect(() => { if (!live) return; const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, [live]);
  useEffect(() => { if (!typing.current) setMessages(live?.notes || ''); }, [live?.id, live?.notes]);
  const s = d.schedule;
  const rate = ratePct(d.todoRate);

  if (!live) {
    const next = nextL10(s);
    const past = d.meetings.filter(m => m.endedAt);
    return (
      <>
        <Card title="The weekly L10 meeting" action={d.canManage && !editSchedule ? <button className="btn ghost small" onClick={() => setEditSchedule(true)}><Icon name="gear" size={14} /> Day, time and link</button> : undefined}>
          {editSchedule ? <ScheduleForm s={s} onCancel={() => setEditSchedule(false)}
            onSave={json => act(async () => { await api(`/hub/ws/${ws}/l10/schedule`, { method: 'PUT', json }); setEditSchedule(false); })} /> : (
            <div className="l10-when">
              <div>
                <div className="l10-when-big">Every {DAYS[s.day]} at {clockOf(s.time)}</div>
                <div className="muted small">{s.minutes} minutes{next ? ` · next on ${next.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })}` : ''}</div>
              </div>
              <div className="nowrap">
                {s.link && <a className="btn" href={s.link} target="_blank" rel="noreferrer"><Icon name="video" size={16} /> Join the video call</a>}{' '}
                {d.canEdit ? <button className="btn primary" onClick={() => act(() => api(`/hub/ws/${ws}/l10/start`, { method: 'POST' }))}>Start the L10 meeting</button>
                  : <span className="muted small">Members of this workspace start the meeting.</span>}
              </div>
            </div>
          )}
          {!s.link && !editSchedule && <p className="small muted">{d.canManage ? 'Add the Google Meet link under "Day, time and link" so everyone joins from here.' : 'No video link yet: a manager adds it.'}</p>}
          <p className="small muted">Starting the meeting tells everyone in the workspace. Whoever starts it moves the agenda, and everyone's screen follows.</p>
        </Card>
        <div className="stats">
          <Stat label="Last week's to-dos done" value={rate == null ? '–' : `${rate}%`} hint={d.todoRate.total ? `${d.todoRate.done} of ${d.todoRate.total}` : 'none were due'} tone={rate != null && rate < 90 ? 'warn' : undefined} />
          <Stat label="Open issues" value={d.items.filter(i => i.kind === 'issue' && !i.done).length} />
          <Stat label="Rocks off track" value={d.items.filter(i => i.kind === 'rock' && i.status === 'off').length} tone={d.items.some(i => i.kind === 'rock' && i.status === 'off') ? 'warn' : undefined} />
          <Stat label="Last meeting's rating" value={past[0] ? ratingOf(past[0]) : '–'} />
        </div>
        <Card title="The agenda">
          <ol className="agenda-list">{AGENDA.map(a => <li key={a.key}><strong>{a.label}</strong> <span className="muted">{a.minutes} min · {a.hint}</span></li>)}</ol>
        </Card>
        <Card title="Past meetings">
          {!past.length ? <p className="muted">None yet. Each meeting's recap is kept here when it ends.</p> : <ul className="past-meetings">{past.map(m => <PastMeeting key={m.id} m={m} team={team} />)}</ul>}
        </Card>
      </>
    );
  }

  const step = Math.min(Math.max(live.step || 0, 0), AGENDA.length - 1);
  const a = AGENDA[step];
  const runner = live.createdBy === me || d.canManage;
  const there = live.attendees.includes(me);
  const mins = Math.max(0, Math.floor((now - +new Date(live.startedAt!)) / 60000));
  const planned = AGENDA.slice(0, step + 1).reduce((t, x) => t + x.minutes, 0);
  const go = (i: number) => act(() => api(`/hub/ws/${ws}/meetings/${live.id}`, { method: 'PUT', json: { step: i } }));
  const since = +new Date(live.startedAt!);
  const newTodos = d.items.filter(i => i.kind === 'todo' && +new Date(i.createdAt) >= since);
  const solved = d.items.filter(i => i.kind === 'issue' && i.done && i.doneAt && +new Date(i.doneAt) >= since);
  const saveMessages = () => { typing.current = false; if (messages !== (live.notes || '')) act(() => api(`/hub/ws/${ws}/meetings/${live.id}`, { method: 'PUT', json: { notes: messages } })); };
  return (
    <>
      <div className="l10-bar">
        <div className="l10-steps" role="tablist">
          {AGENDA.map((x, i) => <button key={x.key} role="tab" aria-selected={i === step} className={i === step ? 'on' : i < step ? 'past' : ''}
            disabled={!runner} onClick={() => runner && go(i)}>{x.label}<small>{x.minutes}m</small></button>)}
        </div>
        <span className={`l10-clock${mins > planned ? ' over' : ''}`} title="Minutes since the meeting started">{mins} of {live.minutes} min</span>
      </div>
      <div className="l10-people">
        <span className="live-dot" title="Live" />
        <span className="small"><strong>There:</strong> {live.attendees.length ? live.attendees.map(id => firstName(nameOf(team, id) || 'Someone')).join(', ') : 'nobody yet'}</span>
        <span className="spacer" />
        {!there && <button className="btn primary small" onClick={() => act(() => api(`/hub/ws/${ws}/meetings/${live.id}/here`, { method: 'POST', json: {} }))}>I'm here</button>}
        {live.link && <a className="btn small" href={live.link} target="_blank" rel="noreferrer"><Icon name="video" size={14} /> Join the video call</a>}
        <span className="tiny muted">{runner ? 'You move the agenda; everyone follows.' : `${firstName(nameOf(team, live.createdBy) || 'The facilitator')} moves the agenda; your screen follows.`}</span>
      </div>
      <Card title={`${step + 1}. ${a.label}`} action={runner ? <span className="nowrap">
        {step > 0 && <button className="btn ghost small" onClick={() => go(step - 1)}>Back</button>}{' '}
        {step < AGENDA.length - 1 && <button className="btn primary small" onClick={() => go(step + 1)}>Next: {AGENDA[step + 1].label}</button>}</span> : undefined}>
        <p className="muted">{a.hint}</p>
        {a.key === 'segue' && <ul className="people-list">{(live.attendees.length ? live.attendees : team.people.map(p => p.userId)).map(id => <li key={id}>{nameOf(team, id) || 'Someone'}</li>)}</ul>}
        {a.key === 'todos' && <p><strong>{rate == null ? 'No to-dos were due last week.' : `${rate}% done`}</strong>{d.todoRate.total ? <span className="muted"> ({d.todoRate.done} of {d.todoRate.total} due in the last seven days)</span> : null}</p>}
      </Card>
      {a.key === 'scorecard' && <Scorecard ws={ws} d={d} team={team} act={act} />}
      {a.key === 'rocks' && <Items ws={ws} kind="rock" d={d} team={team} act={act} compact />}
      {a.key === 'headlines' && <Items ws={ws} kind="headline" d={d} team={team} act={act} compact />}
      {a.key === 'todos' && <Items ws={ws} kind="todo" d={d} team={team} act={act} compact />}
      {a.key === 'ids' && <Items ws={ws} kind="issue" d={d} team={team} act={act} compact />}
      {a.key === 'conclude' && (
        <>
          <Card title="What this meeting decided">
            <h4 className="sub">New to-dos ({newTodos.length})</h4>
            {newTodos.length ? <ul className="plain">{newTodos.map(t => <li key={t.id}>{t.title} <span className="muted small">· {nameOf(team, t.ownerId) || 'nobody'}{t.due ? `, due ${fmtDate(t.due)}` : ''}</span></li>)}</ul> : <p className="muted small">None.</p>}
            <h4 className="sub">Issues solved ({solved.length})</h4>
            {solved.length ? <ul className="plain">{solved.map(t => <li key={t.id}>{t.title}</li>)}</ul> : <p className="muted small">None.</p>}
            <h4 className="sub">Messages to pass on</h4>
            {runner ? <textarea rows={3} value={messages} placeholder="Anything other people need to hear from this meeting" aria-label="Messages to pass on"
              onFocus={() => { typing.current = true; }} onChange={e => setMessages(e.target.value)} onBlur={saveMessages} />
              : <p className="small pre">{live.notes || <span className="muted">None yet.</span>}</p>}
          </Card>
          <Card title="Rate the meeting">
            <div className="rate-row" role="group" aria-label="Your rating">
              {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => (
                <button key={n} className={`btn small${String(live.ratings[me]) === String(n) || rating === String(n) ? ' primary' : ''}`}
                  onClick={() => { setRating(String(n)); act(() => api(`/hub/ws/${ws}/meetings/${live.id}`, { method: 'PUT', json: { rating: n } })); }}>{n}</button>
              ))}
            </div>
            <p className="small">{Object.keys(live.ratings).length
              ? <>Ratings so far: {Object.entries(live.ratings).map(([id, r]) => `${firstName(nameOf(team, id) || 'Someone')} ${r}`).join(', ')}. Average {ratingOf(live)}.</>
              : 'No ratings yet.'} <span className="muted">Anything under 8 is worth asking about.</span></p>
            {runner && (
              <div className="end-row">
                <label className="small check"><input type="checkbox" checked={emailRecap} onChange={e => setEmailRecap(e.target.checked)} /> Email the recap to everyone who was there</label>
                <button className="btn primary" onClick={() => {
                  if (confirm('End the meeting and send the recap?')) act(() => api(`/hub/ws/${ws}/meetings/${live.id}`, { method: 'PUT', json: { end: true, email: emailRecap } }));
                }}>End the meeting</button>
              </div>
            )}
          </Card>
        </>
      )}
    </>
  );
}

function ScheduleForm({ s, onSave, onCancel }: { s: L10Schedule; onSave: (s: L10Schedule) => void; onCancel: () => void }) {
  const [f, setF] = useState(s);
  return (
    <form className="form-grid" onSubmit={e => { e.preventDefault(); onSave(f); }}>
      <label>Day<select value={f.day} onChange={e => setF({ ...f, day: Number(e.target.value) })}>{DAYS.map((x, i) => <option key={x} value={i}>{x}</option>)}</select></label>
      <label>Time<input type="time" value={f.time} onChange={e => setF({ ...f, time: e.target.value })} /></label>
      <label>Minutes<input type="number" min={30} max={180} value={f.minutes} onChange={e => setF({ ...f, minutes: Number(e.target.value) })} /></label>
      <label className="wide">Video link (Google Meet)
        <span className="row-inline"><input value={f.link} onChange={e => setF({ ...f, link: e.target.value.trim() })} placeholder="https://meet.google.com/…" />
          <a className="btn ghost small" href="https://meet.google.com/new" target="_blank" rel="noreferrer">Make a Google Meet</a></span>
        <span className="tiny muted">Make one Meet, copy its link here, and the team uses the same link every week.</span>
      </label>
      <div className="wide"><button className="btn primary">Save</button> <button type="button" className="btn ghost" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

function PastMeeting({ m, team }: { m: Meeting; team: WsTeam }) {
  const [open, setOpen] = useState(false);
  const s: L10Recap | null = m.summary;
  const len = Math.round((+new Date(m.endedAt!) - +new Date(m.startedAt!)) / 60000);
  const r = s ? ratePct(s.todoRate) : null;
  return (
    <li>
      <button className="past-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span><strong>{fmtDate(m.startedAt)}</strong> <span className="muted small">· {Math.max(1, len)} min · {(s?.attendees || m.attendees).length} there</span></span>
        <span className="nowrap small">{s ? `${s.todos.length} to-do${s.todos.length === 1 ? '' : 's'} · ${s.solved.length} solved · ` : ''}rated {ratingOf(m)} <Icon name="chevron" size={14} /></span>
      </button>
      {open && (s ? (
        <div className="recap">
          <p className="small muted">There: {s.attendees.map(id => nameOf(team, id) || 'Someone').join(', ') || 'nobody marked'}{r != null ? ` · to-dos from the week before ${r}% done` : ''}</p>
          {s.todos.length > 0 && <><h4 className="sub">New to-dos</h4><ul className="plain">{s.todos.map((t, i) => <li key={i}>{t.title} <span className="muted small">· {nameOf(team, t.ownerId) || 'nobody'}{t.due ? `, due ${fmtDate(t.due)}` : ''}</span></li>)}</ul></>}
          {s.solved.length > 0 && <><h4 className="sub">Issues solved</h4><ul className="plain">{s.solved.map((t, i) => <li key={i}>{t.title}</li>)}</ul></>}
          {s.headlines.length > 0 && <><h4 className="sub">Headlines</h4><ul className="plain">{s.headlines.map((t, i) => <li key={i}>{t.title}</li>)}</ul></>}
          {s.messages && <><h4 className="sub">Messages to pass on</h4><p className="small pre">{s.messages}</p></>}
        </div>
      ) : <p className="small muted recap">This meeting ended before recaps were kept.</p>)}
    </li>
  );
}
