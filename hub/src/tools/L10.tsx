/* L10 / EOS, one set per workspace (replacing Ninety): the weekly meeting,
   the scorecard, rocks, to-dos, issues and headlines. */
import { useEffect, useMemo, useState } from 'react';
import { api, type Item, type ItemKind, type L10Data, type Meeting, type WsTeam } from '../api';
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
      {!d || !team ? <Loading /> : tab === 'meeting' ? <MeetingRunner ws={ws} d={d} team={team} act={act} />
        : tab === 'scorecard' ? <Scorecard ws={ws} d={d} team={team} act={act} />
          : <Items ws={ws} kind={tab} d={d} team={team} act={act} />}
    </div>
  );
}

type Act = (fn: () => Promise<unknown>) => Promise<void>;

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
                onSolve={() => act(async () => {
                  await api(`/hub/ws/${ws}/items`, { method: 'POST', json: { kind: 'todo', title: i.title, ownerId: i.ownerId, notes: `From the issue: ${i.title}` } });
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
  onPut: (json: Record<string, unknown>) => void; onDelete: () => void; onSolve: () => void;
}) {
  const [edit, setEdit] = useState(false);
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
        {kind === 'issue' && !i.done && may && <button className="btn ghost small" onClick={onSolve} title="Solved: make a to-do from it and close the issue">Solve → to-do</button>}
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
  const [add, setAdd] = useState({ name: '', ownerId: team.myId, goal: '', dir: 'min' });
  const hit = (m: { goal: number | null; dir: string }, v: number | null | undefined) =>
    v == null || m.goal == null ? null : m.dir === 'max' ? v <= m.goal : v >= m.goal;
  return (
    <Card title="Scorecard" action={<span className="small muted">Weeks start on Monday. Owners enter their own numbers.</span>}>
      {!d.measures.length ? <p className="muted">No measurables yet.{d.canManage ? ' Add the five to fifteen numbers this team looks at every week.' : ''}</p> : (
        <div className="table-wrap">
          <table className="table scorecard">
            <thead><tr><th>Measurable</th><th>Who</th><th className="right">Goal</th>
              {weeks.map(w => <th key={w} className={`right${w === d.thisWeek ? ' now' : ''}`}>{new Date(w + 'T12:00:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}</th>)}
              {d.canManage && <th aria-label="Actions" />}</tr></thead>
            <tbody>{d.measures.map(m => {
              const may = d.canManage || m.ownerId === team.myId;
              return (
                <tr key={m.id}>
                  <td><strong>{m.name}</strong></td>
                  <td className="nowrap">{firstName(nameOf(team, m.ownerId) || '–')}</td>
                  <td className="right nowrap">{m.goal == null ? '–' : `${m.dir === 'max' ? '≤' : '≥'} ${m.goal}`}</td>
                  {weeks.map(w => {
                    const v = val.get(`${m.id}|${w}`); const h = hit(m, v);
                    return (
                      <td key={w} className={`right sc-cell${h === false ? ' miss' : h ? ' hit' : ''}`} title={h === false ? 'Missed the goal' : h ? 'Met the goal' : ''}>
                        {may ? <ScoreInput value={v ?? null} onSave={value => act(() => api(`/hub/ws/${ws}/measures/${m.id}/values`, { method: 'PUT', json: { week: w, value } }))} />
                          : v ?? <span className="muted">–</span>}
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
          await api(`/hub/ws/${ws}/measures`, { method: 'POST', json: add }); setAdd({ ...add, name: '', goal: '' }); }); }}>
          <input value={add.name} onChange={e => setAdd({ ...add, name: e.target.value })} placeholder="Add a measurable, e.g. Calls made" aria-label="Measurable" />
          <select value={add.ownerId} onChange={e => setAdd({ ...add, ownerId: e.target.value })} aria-label="Owner">{team.people.map(p => <option key={p.userId} value={p.userId}>{p.name}</option>)}</select>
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
  { key: 'headlines', label: 'Headlines', minutes: 5, hint: 'Good and bad news about customers and people, in a sentence.' },
  { key: 'todos', label: 'To-do list', minutes: 5, hint: 'Each to-do from last week: done or not done.' },
  { key: 'ids', label: 'IDS', minutes: 60, hint: 'Identify, discuss, solve: take the issues in priority order.' },
  { key: 'conclude', label: 'Conclude', minutes: 5, hint: 'Recap the new to-dos, any messages to pass on, then everyone rates the meeting from 1 to 10.' },
];

function MeetingRunner({ ws, d, team, act }: { ws: string; d: L10Data; team: WsTeam; act: Act }) {
  const live = d.live;
  const [step, setStep] = useState(0);
  const [now, setNow] = useState(Date.now());
  const [rating, setRating] = useState('');
  useEffect(() => { if (!live) return; const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, [live]);
  const past = d.meetings.filter(m => m.endedAt);
  const avg = (m: Meeting) => { const r = Object.values(m.ratings); return r.length ? (r.reduce((s, x) => s + x, 0) / r.length).toFixed(1) : '–'; };
  const start = () => act(async () => {
    const m = await api<Meeting>(`/hub/ws/${ws}/meetings`, { method: 'POST', json: { kind: 'l10', title: 'L10 meeting', startsAt: new Date().toISOString(), minutes: 90, invite: false } });
    await api(`/hub/ws/${ws}/meetings/${m.id}`, { method: 'PUT', json: { start: true } });
    setStep(0);
  });
  if (!live) {
    return (
      <>
        <Card title="The weekly L10 meeting">
          <p>Ninety minutes, same day and time each week. The hub walks the team through the agenda, with the scorecard, rocks, to-dos and issues on screen.</p>
          <ol className="agenda-list">{AGENDA.map(a => <li key={a.key}><strong>{a.label}</strong> <span className="muted">{a.minutes} min · {a.hint}</span></li>)}</ol>
          {d.canEdit ? <button className="btn primary" onClick={start}>Start the L10 meeting</button> : <p className="muted small">Members of this workspace start the meeting.</p>}
        </Card>
        <Card title="Past meetings">
          {!past.length ? <p className="muted">None yet.</p> : (
            <table className="table"><thead><tr><th>Date</th><th className="right">Length</th><th className="right">Rating</th></tr></thead>
              <tbody>{past.map(m => <tr key={m.id}><td>{fmtDate(m.startedAt)}</td>
                <td className="right">{Math.round((+new Date(m.endedAt!) - +new Date(m.startedAt!)) / 60000)} min</td>
                <td className="right">{avg(m)} <span className="tiny muted">({Object.keys(m.ratings).length})</span></td></tr>)}</tbody></table>
          )}
        </Card>
      </>
    );
  }
  const a = AGENDA[step];
  const mins = Math.floor((now - +new Date(live.startedAt!)) / 60000);
  const planned = AGENDA.slice(0, step + 1).reduce((s, x) => s + x.minutes, 0);
  return (
    <>
      <div className="l10-bar">
        <div className="l10-steps" role="tablist">
          {AGENDA.map((x, i) => <button key={x.key} role="tab" aria-selected={i === step} className={i === step ? 'on' : i < step ? 'past' : ''} onClick={() => setStep(i)}>{x.label}<small>{x.minutes}m</small></button>)}
        </div>
        <span className={`l10-clock${mins > planned ? ' over' : ''}`} title="Minutes since the meeting started">{mins} of 90 min</span>
      </div>
      <Card title={a.label} action={<span className="nowrap">
        {step > 0 && <button className="btn ghost small" onClick={() => setStep(step - 1)}>Back</button>}{' '}
        {step < AGENDA.length - 1 && <button className="btn primary small" onClick={() => setStep(step + 1)}>Next: {AGENDA[step + 1].label}</button>}</span>}>
        <p className="muted">{a.hint}</p>
        {a.key === 'segue' && <ul className="people-list">{team.people.map(p => <li key={p.userId}>{p.name}</li>)}</ul>}
      </Card>
      {a.key === 'scorecard' && <Scorecard ws={ws} d={d} team={team} act={act} />}
      {a.key === 'rocks' && <Items ws={ws} kind="rock" d={d} team={team} act={act} compact />}
      {a.key === 'headlines' && <Items ws={ws} kind="headline" d={d} team={team} act={act} compact />}
      {a.key === 'todos' && <Items ws={ws} kind="todo" d={d} team={team} act={act} compact />}
      {a.key === 'ids' && <Items ws={ws} kind="issue" d={d} team={team} act={act} compact />}
      {a.key === 'conclude' && (
        <Card title="Rate the meeting">
          <form className="add-row" onSubmit={e => { e.preventDefault(); act(() => api(`/hub/ws/${ws}/meetings/${live.id}`, { method: 'PUT', json: { rating: Number(rating) } })); }}>
            <label className="small">Your rating, 1 to 10 <input type="number" min={1} max={10} value={rating} onChange={e => setRating(e.target.value)} style={{ width: 70 }} /></label>
            <button className="btn" disabled={!rating}>Save my rating</button>
          </form>
          <p className="small">{Object.keys(live.ratings).length
            ? <>Ratings so far: {Object.entries(live.ratings).map(([id, r]) => `${firstName(nameOf(team, id) || 'Someone')} ${r}`).join(', ')}. Average {avg(live)}.</>
            : 'No ratings yet.'}</p>
          <p className="small muted">New to-dos this week: {d.items.filter(i => i.kind === 'todo' && !i.done && +new Date(i.createdAt) >= +new Date(live.startedAt!)).length}.
            Anything under 8 is worth asking about.</p>
          {d.canEdit && <button className="btn primary" onClick={() => act(() => api(`/hub/ws/${ws}/meetings/${live.id}`, { method: 'PUT', json: { end: true } }))}>End the meeting</button>}
        </Card>
      )}
    </>
  );
}
