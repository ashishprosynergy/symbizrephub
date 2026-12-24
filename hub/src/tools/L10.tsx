/* L10 / EOS, one set per workspace (replacing Ninety): the weekly meeting,
   the scorecard, rocks, to-dos, issues and headlines. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, type AgendaSection, type Item, type ItemKind, type L10Data, type L10Recap, type L10Schedule, type Meeting, type Milestone, type WsTeam } from '../api';
import { Card, ErrorBox, fmtDate, Icon, Loading, Select, Stat, useLoad } from '../ui';
import { addDaysIso, firstName, nameOf, possessive, todayIso, TOOL_SPACES, useWsTeam } from './common';
import { DateField } from '../datepick';
const WS_NAME: Record<string, string> = { 'member-support': 'Member Support', sales: 'Sales', leadership: 'Leadership' };
const mmss = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.round(sec % 60)).padStart(2, '0')}`;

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
  const latest = useRef(d);
  latest.current = d;
  shown.current = d ? sigOf(d.live, d.stamp) : '';
  const isLive = !!d?.live;
  useEffect(() => {
    // Each page checks at its own slightly different moment, and after a change waits a random moment
    // before reloading, so a full room does not hit the server in the same instant
    let stop = false, t = 0, fails = 0;
    const base = isLive ? 4000 : 20000;
    const tick = async () => {
      if (stop) return;
      if (!document.hidden && shown.current) {
        try {
          const p = await api<{ live: Meeting | null; stamp: string }>(`/hub/ws/${ws}/l10/pulse`);
          fails = 0;
          const cur = latest.current;
          if (stop || !cur || sigOf(p.live, p.stamp) === shown.current) { /* nothing new */ }
          // Only the meeting moved on (who is here, the step, the ratings, the notes): put it in, no reload
          else if (p.stamp === cur.stamp && (!!p.live === !!cur.live) && (!p.live || p.live.id === cur.live?.id)) data.set({ ...cur, live: p.live });
          else window.setTimeout(() => { if (!stop) data.reload(); }, Math.random() * 1200);
        } catch { fails = Math.min(fails + 1, 4); /* back off a little, then try again */ }
      }
      if (!stop) t = window.setTimeout(tick, base * (1 + fails) + Math.random() * 1000);
    };
    t = window.setTimeout(tick, base * Math.random());
    return () => { stop = true; clearTimeout(t); };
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
  JSON.stringify(m ? [m.id, m.step, m.attendees, m.ratings, m.notes, m.endedAt, m.link, m.sharedNotes, m.presenter, m.pausedAt] : null) + '|' + stamp;

/* ── rocks, to-dos, issues, headlines ── */
function Items({ ws, kind, d, team, act, compact }: { ws: string; kind: ItemKind; d: L10Data; team: WsTeam; act: Act; compact?: boolean }) {
  const [showDone, setShowDone] = useState(false);
  const [mineOnly, setMineOnly] = useState(false);
  const [term, setTerm] = useState<'short' | 'long'>('short');
  const all = d.items.filter(i => i.kind === kind && (kind !== 'issue' || (i.term || 'short') === term));
  const list = all.filter(i => (showDone || !i.done) && (!mineOnly || i.ownerId === team.myId))
    .sort((a, b) => Number(a.done) - Number(b.done) || (a.rank ?? 9) - (b.rank ?? 9) || b.voters.length - a.voters.length || (a.priority ?? 9) - (b.priority ?? 9)
      || String(a.due || '9').localeCompare(String(b.due || '9')));
  const ranked = all.filter(i => i.rank != null && !i.done);
  const nextRank = [1, 2, 3].find(n => !ranked.some(i => i.rank === n)) || 3;
  const longCount = d.items.filter(i => i.kind === 'issue' && !i.done && i.term === 'long').length;
  const shortCount = d.items.filter(i => i.kind === 'issue' && !i.done && i.term !== 'long').length;
  const today = todayIso();
  const mayChange = (i: Item) => d.canManage || i.ownerId === team.myId || i.createdBy === team.myId;
  const put = (i: Item, json: Record<string, unknown>) => act(() => api(`/hub/ws/${ws}/items/${i.id}`, { method: 'PUT', json }));
  const doneCount = all.filter(i => i.done).length;
  const rocks = kind === 'rock' ? all.filter(i => !i.done || i.status === 'done') : [];
  const votesUsed = d.items.filter(i => i.kind === 'issue' && !i.done && i.voters.includes(team.myId)).length;
  const anyVotes = d.items.some(i => i.kind === 'issue' && !i.done && i.voters.length);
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
      {kind === 'issue' && !compact && (
        <div className="seg term-seg" role="tablist" aria-label="Which issues list">
          <button role="tab" aria-selected={term === 'short'} className={term === 'short' ? 'on' : ''} onClick={() => setTerm('short')}>Short-term ({shortCount})</button>
          <button role="tab" aria-selected={term === 'long'} className={term === 'long' ? 'on' : ''} onClick={() => setTerm('long')}>Long-term ({longCount})</button>
        </div>
      )}
      {kind === 'issue' && <p className="tiny muted ids-help">{term === 'short'
        ? 'This week\'s issues. Pick the top three to take first with the numbered buttons, then solve each one with a to-do.'
        : 'Bigger issues kept for the quarterly planning meeting. Move one to the short-term list to take it this week.'}</p>}
      {kind === 'issue' && term === 'short' && d.canEdit && (
        <div className="vote-bar small"><span><strong>Vote</strong> for the issues to take first: you have {Math.max(0, d.votesEach - votesUsed)} of {d.votesEach} votes left. The most-voted rise to the top.</span>
          {d.canManage && anyVotes && <button className="btn ghost small" onClick={() => { if (confirm("Clear everyone's votes for a fresh round?")) act(() => api(`/hub/ws/${ws}/l10/votes/clear`, { method: 'POST' })); }}>Clear votes</button>}</div>
      )}
      <Card title={compact ? undefined : `${list.length} ${kind === 'issue' ? (term === 'long' ? 'long-term ' : 'short-term ') : ''}${KIND_LABEL[kind]}${list.length === 1 ? '' : 's'}`}
        action={compact ? undefined : <span className="card-acts">
          <label className="small check"><input type="checkbox" checked={mineOnly} onChange={e => setMineOnly(e.target.checked)} /> Only mine</label>{' '}
          {kind !== 'rock' && doneCount > 0 && <label className="small check"><input type="checkbox" checked={showDone} onChange={e => setShowDone(e.target.checked)} /> Show done ({doneCount})</label>}
        </span>}>
        {d.canEdit && <AddItem ws={ws} kind={kind} team={team} act={act} term={term} />}
        {!list.length ? <p className="muted">{kind === 'issue' ? 'No open issues.' : kind === 'todo' ? 'No open to-dos.' : kind === 'rock' ? 'No rocks yet. Set this quarter\'s rocks above.' : 'No headlines.'}</p> : (
          <ul className="items">
            {list.map(i => (
              <ItemRow key={i.id} i={i} kind={kind} team={team} today={today} may={mayChange(i)} canManage={d.canManage} canEdit={d.canEdit} votesLeft={d.votesEach - votesUsed} nextRank={nextRank} ws={ws} act={act}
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

function ItemRow({ i, kind, team, today, may, canManage, canEdit, votesLeft, nextRank, ws, act, onPut, onDelete, onSolve }: {
  i: Item; kind: ItemKind; team: WsTeam; today: string; may: boolean; canManage: boolean; canEdit: boolean; votesLeft: number; nextRank: number; ws: string; act: Act;
  onPut: (json: Record<string, unknown>) => void; onDelete: () => void; onSolve: (todo: { title: string; ownerId: string; due: string }) => void;
}) {
  const [edit, setEdit] = useState(false);
  const [solving, setSolving] = useState(false);
  const [cascading, setCascading] = useState(false);
  const [to, setTo] = useState<string[]>([]);
  const [todo, setTodo] = useState({ title: '', ownerId: i.ownerId || team.myId, due: addDaysIso(todayIso(), 7) });
  const [title, setTitle] = useState(i.title);
  const [notes, setNotes] = useState(i.notes);
  const late = !i.done && i.due && i.due < today;
  const [showSteps, setShowSteps] = useState(false);
  const voted = i.voters.includes(team.myId);
  const msDone = i.milestones.filter(m => m.done).length;
  return (
    <li className={`item${i.done ? ' done' : ''}`}>
      {kind === 'todo' && <input type="checkbox" checked={i.done} disabled={!may} onChange={e => onPut({ done: e.target.checked })} aria-label={`Done: ${i.title}`} />}
      {kind === 'issue' && !i.done && i.term !== 'long' && (
        <button className={`vote-btn${voted ? ' on' : ''}`} disabled={!canEdit || (!voted && votesLeft <= 0)}
          onClick={() => act(() => api(`/hub/ws/${ws}/items/${i.id}/vote`, { method: 'POST', json: { on: !voted } }))}
          title={voted ? 'Your vote. Click to take it back.' : votesLeft > 0 ? 'Vote to take this one first' : 'You have used your votes'} aria-pressed={voted}
          aria-label={`${i.voters.length} vote${i.voters.length === 1 ? '' : 's'}${voted ? ', including yours' : ''}`}>
          <span aria-hidden>▲</span>{i.voters.length}</button>
      )}
      {kind === 'issue' && !i.done && i.term !== 'long' && (
        <button className={`rank-btn${i.rank ? ' on' : ''}`} disabled={!may} onClick={() => onPut({ rank: i.rank ? null : nextRank })}
          title={i.rank ? `Number ${i.rank} of the top three. Click to take it off.` : 'Put it in the top three'} aria-label={i.rank ? `Top three: ${i.rank}` : 'Add to the top three'}>
          {i.rank || '+'}</button>
      )}
      {kind === 'issue' && <Select className="prio" value={i.priority ?? ''} disabled={!may} onChange={e => onPut({ priority: e.target.value ? Number(e.target.value) : null })} title="Priority: P1 is the most pressing" aria-label="Priority">
        <option value="">P–</option><option value="1">P1</option><option value="2">P2</option><option value="3">P3</option></Select>}
      {kind === 'rock' && <Select className={`rock-status ${i.status || ''}`} value={i.status || 'on'} disabled={!may} onChange={e => onPut({ status: e.target.value })} aria-label="Status">
        <option value="on">On track</option><option value="off">Off track</option><option value="done">Done</option><option value="dropped">Dropped</option></Select>}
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
          {i.recur && <> <span className="tag" title={`Comes back ${i.recur === 'weekly' ? 'a week' : 'a month'} after it is done`}>↻ {i.recur}</span></>}
          {kind === 'rock' && <> <button className="linkish tiny ms-chip" onClick={() => setShowSteps(!showSteps)} aria-expanded={showSteps}>
            {i.milestones.length ? `${msDone} of ${i.milestones.length} milestones` : may ? 'Add milestones' : 'No milestones'}</button></>}
          {i.notes && <div className="small muted pre">{i.notes}</div>}
        </>}
        {kind === 'rock' && showSteps && <Milestones list={i.milestones} may={may} onSave={milestones => onPut({ milestones })} />}
        {solving && (
          <form className="add-row solve-form" onSubmit={e => { e.preventDefault(); if (todo.title.trim()) { onSolve(todo); setSolving(false); } }}>
            <input value={todo.title} onChange={e => setTodo({ ...todo, title: e.target.value })} placeholder="The to-do that solves it" aria-label="To-do" autoFocus />
            <Select value={todo.ownerId} onChange={e => setTodo({ ...todo, ownerId: e.target.value })} aria-label="Who">{team.people.map(p => <option key={p.userId} value={p.userId}>{p.name}</option>)}</Select>
            <DateField value={todo.due} onChange={v => setTodo({ ...todo, due: v })} aria-label="Due" placeholder="Due date" />
            <button className="btn primary small" disabled={!todo.title.trim()}>Add the to-do and close the issue</button>
            <button type="button" className="btn ghost small" onClick={() => setSolving(false)}>Cancel</button>
          </form>
        )}
        {cascading && (
          <form className="add-row solve-form" onSubmit={e => { e.preventDefault(); if (to.length) act(async () => {
            await api(`/hub/ws/${ws}/items/${i.id}/cascade`, { method: 'POST', json: { to } }); setCascading(false); setTo([]); }); }}>
            <span className="small">Tell:</span>
            {TOOL_SPACES.filter(w => w !== ws).map(w => (
              <label key={w} className="small check"><input type="checkbox" checked={to.includes(w)}
                onChange={e => setTo(e.target.checked ? [...to, w] : to.filter(x => x !== w))} /> {WS_NAME[w] || w}</label>
            ))}
            <button className="btn primary small" disabled={!to.length}>Pass it on</button>
            <button type="button" className="btn ghost small" onClick={() => setCascading(false)}>Cancel</button>
            <span className="tiny muted">It lands in their headlines for their next L10.</span>
          </form>
        )}
        <div className="item-meta tiny">
          {may || canManage
            ? <Select value={i.ownerId || ''} onChange={e => onPut({ ownerId: e.target.value })} aria-label="Owner">
                {team.people.map(p => <option key={p.userId} value={p.userId}>{p.name}</option>)}</Select>
            : <span>{nameOf(team, i.ownerId) || 'Nobody'}</span>}
          {(kind === 'rock' || kind === 'todo') && (may
            ? <DateField value={i.due || ''} onChange={v => onPut({ due: v || null })} aria-label="Due" className={late ? 'over' : ''} placeholder="No due date" />
            : i.due && <span className={late ? 'over' : ''}>Due {fmtDate(i.due)}</span>)}
          {late && <span className="over">Late</span>}
          {kind === 'todo' && may && !i.done && <Select value={i.recur || ''} onChange={e => onPut({ recur: e.target.value || null })} aria-label="Repeats">
            <option value="">Once</option><option value="weekly">Every week</option><option value="monthly">Every month</option></Select>}
        </div>
      </div>
      <span className="item-actions nowrap">
        {kind === 'issue' && !i.done && may && !solving && <button className="btn ghost small" onClick={() => setSolving(true)} title="Solved: write the to-do that fixes it, then the issue closes">Solve</button>}
        {kind === 'issue' && !i.done && may && <button className="btn ghost small" onClick={() => onPut({ done: true })}>Close</button>}
        {kind === 'headline' && !i.done && may && <button className="btn ghost small" onClick={() => onPut({ kind: 'issue' })} title="Needs discussing: move it to the issues list">To issues</button>}
        {kind === 'headline' && !i.done && canManage && !cascading && <button className="btn ghost small" onClick={() => setCascading(true)} title="Pass this on to other departments">Cascade</button>}
        {kind === 'todo' && !i.done && may && <button className="btn ghost small" onClick={() => onPut({ kind: 'issue' })} title="Not going to get done: discuss it as an issue">To issues</button>}
        {kind === 'issue' && !i.done && may && <button className="btn ghost small" onClick={() => onPut({ term: i.term === 'long' ? 'short' : 'long' })}
          title={i.term === 'long' ? 'Take it this week' : 'Keep it for the quarterly meeting'}>{i.term === 'long' ? 'To this week' : 'Long-term'}</button>}
        {kind === 'headline' && !i.done && may && <button className="btn ghost small" onClick={() => onPut({ done: true })}>Done</button>}
        {i.done && kind !== 'todo' && kind !== 'rock' && may && <button className="btn ghost small" onClick={() => onPut({ done: false })}>Reopen</button>}
        {may && !edit && <button className="btn ghost small" onClick={() => setEdit(true)}>Edit</button>}
        {may && <button className="btn ghost small" onClick={() => { if (confirm(`Remove "${i.title}"?`)) onDelete(); }} aria-label="Remove">✕</button>}
      </span>
    </li>
  );
}

function AddItem({ ws, kind, team, act, term }: { ws: string; kind: ItemKind; team: WsTeam; act: Act; term?: 'short' | 'long' }) {
  const [title, setTitle] = useState('');
  const [owner, setOwner] = useState(team.myId);
  const [due, setDue] = useState(kind === 'todo' ? addDaysIso(todayIso(), 7) : kind === 'rock' ? quarterEnd() : '');
  const [prio, setPrio] = useState('');
  const [recur, setRecur] = useState('');
  const save = () => title.trim() && act(async () => {
    await api(`/hub/ws/${ws}/items`, { method: 'POST', json: { kind, title, ownerId: owner, due: due || null, priority: prio || null, term: kind === 'issue' ? term : undefined, recur: kind === 'todo' && recur ? recur : undefined } });
    setTitle(''); setPrio('');
  });
  return (
    <form className="add-row" onSubmit={e => { e.preventDefault(); save(); }}>
      <input value={title} onChange={e => setTitle(e.target.value)} placeholder={`Add ${kind === 'issue' ? 'an' : 'a'} ${KIND_LABEL[kind]}`} aria-label={`New ${KIND_LABEL[kind]}`} />
      <Select value={owner} onChange={e => setOwner(e.target.value)} aria-label="Owner">{team.people.map(p => <option key={p.userId} value={p.userId}>{p.name}</option>)}</Select>
      {(kind === 'rock' || kind === 'todo') && <DateField value={due} onChange={setDue} aria-label="Due" placeholder="Due date" />}
      {kind === 'todo' && <Select value={recur} onChange={e => setRecur(e.target.value)} aria-label="Repeats"><option value="">Once</option><option value="weekly">Every week</option><option value="monthly">Every month</option></Select>}
      {kind === 'issue' && <Select value={prio} onChange={e => setPrio(e.target.value)} aria-label="Priority"><option value="">Priority</option><option>1</option><option>2</option><option>3</option></Select>}
      <button className="btn primary" disabled={!title.trim()}>Add</button>
    </form>
  );
}

/** A rock's milestones: the steps that get it done this quarter */
function Milestones({ list, may, onSave }: { list: Milestone[]; may: boolean; onSave: (l: Milestone[]) => void }) {
  const [title, setTitle] = useState('');
  const [due, setDue] = useState('');
  const today = todayIso();
  const sorted = [...list].sort((a, b) => String(a.due || '9').localeCompare(String(b.due || '9')));
  return (
    <div className="milestones">
      {sorted.length > 0 && <ul>{sorted.map(m => (
        <li key={m.id} className={m.done ? 'done' : ''}>
          <label className="check"><input type="checkbox" checked={m.done} disabled={!may}
            onChange={e => onSave(list.map(x => x.id === m.id ? { ...x, done: e.target.checked } : x))} /> {m.title}</label>
          {m.due && <span className={`tiny${!m.done && m.due < today ? ' over' : ' muted'}`}>{fmtDate(m.due)}</span>}
          {may && <button className="btn ghost small" aria-label={`Remove ${m.title}`} onClick={() => onSave(list.filter(x => x.id !== m.id))}>✕</button>}
        </li>))}</ul>}
      {may && (
        <form className="add-row" onSubmit={e => { e.preventDefault(); if (title.trim()) { onSave([...list, { id: String(Date.now()), title: title.trim(), due: due || null, done: false }]); setTitle(''); setDue(''); } }}>
          <input value={title} onChange={e => setTitle(e.target.value)} placeholder="A milestone, e.g. Draft ready" aria-label="Milestone" />
          <DateField value={due} onChange={setDue} aria-label="Milestone due" placeholder="Due date" />
          <button className="btn small" disabled={!title.trim()}>Add</button>
        </form>
      )}
    </div>
  );
}

function quarterEnd() {
  const d = new Date(); const q = Math.floor(d.getMonth() / 3);
  return new Date(d.getFullYear(), q * 3 + 3, 0).toLocaleDateString('en-CA');
}

/* ── the scorecard ── */
type Period = 'week' | 'month' | 'quarter' | 'trends';
const PERIODS: { key: Period; label: string }[] = [{ key: 'week', label: 'Weekly' }, { key: 'month', label: 'Monthly' }, { key: 'quarter', label: 'Quarterly' }, { key: 'trends', label: 'Trends' }];
const shortDay = (w: string) => new Date(w + 'T12:00:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
interface Bucket { key: string; label: string; weeks: string[]; now: boolean }
/** Columns: the last 13 weeks, or the weeks grouped into months or quarters (a week counts in the month its Monday is in) */
function bucketsOf(weeks: string[], thisWeek: string, period: Period): Bucket[] {
  if (period === 'week' || period === 'trends') return weeks.slice(0, 13).map(w => ({ key: w, label: shortDay(w), weeks: [w], now: w === thisWeek }));
  const by = new Map<string, Bucket>();
  for (const w of weeks) {
    const dt = new Date(w + 'T12:00:00');
    const q = Math.floor(dt.getMonth() / 3) + 1;
    const key = period === 'month' ? `${dt.getFullYear()}-${dt.getMonth()}` : `${dt.getFullYear()}-Q${q}`;
    const label = period === 'month' ? dt.toLocaleDateString(undefined, { month: 'short', year: '2-digit' }) : `Q${q} ${String(dt.getFullYear()).slice(2)}`;
    const x = by.get(key) || { key, label, weeks: [], now: false };
    x.weeks.push(w); if (w === thisWeek) x.now = true;
    by.set(key, x);
  }
  return [...by.values()].slice(0, period === 'month' ? 12 : 4);
}

function Scorecard({ ws, d, team, act }: { ws: string; d: L10Data; team: WsTeam; act: Act }) {
  const [period, setPeriod] = useState<Period>('week');
  const cols = useMemo(() => bucketsOf(d.weeks, d.thisWeek, period), [d.weeks, d.thisWeek, period]);
  const val = useMemo(() => new Map(d.values.map(v => [`${v.measureId}|${v.week}`, v.value])), [d.values]);
  const [add, setAdd] = useState({ name: '', ownerId: team.myId, goal: '', dir: 'min', source: '' });
  const hit = (dir: string, goal: number | null, v: number | null | undefined) =>
    v == null || goal == null ? null : dir === 'max' ? v <= goal : v >= goal;
  const pct = (source: string | null) => source === 'todos.done' ? '%' : '';
  const round = (x: number) => Math.round(x * 10) / 10;
  /** A measurable over a column: its week, or the month's or quarter's total or average, with the goal scaled to match */
  const cell = (m: L10Data['measures'][number], c: Bucket) => {
    const xs = c.weeks.map(w => val.get(`${m.id}|${w}`)).filter((v): v is number => v != null);
    if (!xs.length) return { v: null as number | null, goal: m.goal, n: 0 };
    if (c.weeks.length === 1) return { v: xs[0], goal: m.goal, n: 1 };
    const sum = xs.reduce((t, x) => t + x, 0);
    return m.rollup === 'avg' ? { v: round(sum / xs.length), goal: m.goal, n: xs.length } : { v: round(sum), goal: m.goal == null ? null : m.goal * xs.length, n: xs.length };
  };
  const weekly = period === 'week';
  const shown13 = d.weeks.slice(0, 13);
  const average = (id: number) => {
    const xs = shown13.map(w => val.get(`${id}|${w}`)).filter((v): v is number => v != null);
    return xs.length ? round(xs.reduce((t, x) => t + x, 0) / xs.length) : null;
  };
  return (
    <Card title="Scorecard" action={<div className="seg small-seg" role="tablist" aria-label="Scorecard view">
      {PERIODS.map(p => <button key={p.key} role="tab" aria-selected={period === p.key} className={period === p.key ? 'on' : ''} onClick={() => setPeriod(p.key)}>{p.label}</button>)}
    </div>}>
      <p className="small muted sc-help">{weekly ? 'Weeks start on Monday. Owners enter their own numbers; the ones marked auto fill themselves in.'
        : period === 'trends' ? 'Every measurable over the last year, against its goal. Point at a week to see its number.'
          : `Each ${period} adds up the weeks in it: a total (the goal grows with the weeks entered) or an average, set per measurable.`}</p>
      {!d.measures.length ? <p className="muted">No measurables yet.{d.canManage ? ' Add the five to fifteen numbers this team looks at every week.' : ''}</p>
        : period === 'trends' ? <Trends d={d} team={team} val={val} /> : (
        <div className="table-wrap">
          <table className="table scorecard">
            <thead><tr><th>Measurable</th><th>Who</th><th className="right">{weekly ? 'Goal' : 'Goal a week'}</th>
              {weekly ? <th className="right" title="Average over the 13 weeks shown">Avg</th> : <th>Adds up as</th>}
              {cols.map(c => <th key={c.key} className={`right${c.now ? ' now' : ''}`}>{c.label}</th>)}
              {d.canManage && weekly && <th aria-label="Actions" />}</tr></thead>
            <tbody>{d.measures.map(m => {
              const may = weekly && !m.source && (d.canManage || m.ownerId === team.myId);
              const avg = average(m.id);
              const lastWeek = d.weeks.find(w => val.get(`${m.id}|${w}`) != null);
              const lastVal = lastWeek ? val.get(`${m.id}|${lastWeek}`) : null;
              const missed = lastWeek != null && hit(m.dir, m.goal, lastVal) === false;
              const raise = () => {
                const recent = d.weeks.filter(w => val.get(`${m.id}|${w}`) != null).slice(0, 3)
                  .map(w => `Week of ${shortDay(w)}: ${val.get(`${m.id}|${w}`)}${pct(m.source)}`);
                act(() => api(`/hub/ws/${ws}/items`, { method: 'POST', json: { kind: 'issue', ownerId: m.ownerId || team.myId,
                  title: `${m.name} off track: ${lastVal}${pct(m.source)} against ${m.dir === 'max' ? 'at most' : 'at least'} ${m.goal}${pct(m.source)}`,
                  notes: `From the scorecard.\nGoal: ${m.dir === 'max' ? 'at most' : 'at least'} ${m.goal}${pct(m.source)}\n${recent.join('\n')}` } }));
              };
              return (
                <tr key={m.id}>
                  <td><strong>{m.name}</strong>{m.source && <> <span className="tag auto-tag" title={`Fills itself in: ${d.sources[m.source] || m.source}`}>auto</span></>}
                    {weekly && missed && d.canEdit && <div><button className="linkish tiny" onClick={raise} title="Add it to the issues list with the goal and the last three weeks">Raise as an issue</button></div>}</td>
                  <td className="nowrap">{firstName(nameOf(team, m.ownerId) || '–')}</td>
                  <td className="right nowrap">{m.goal == null ? '–' : `${m.dir === 'max' ? '≤' : '≥'} ${m.goal}${pct(m.source)}`}</td>
                  {weekly ? <td className={`right nowrap sc-avg${hit(m.dir, m.goal, avg) === false ? ' miss' : hit(m.dir, m.goal, avg) ? ' hit' : ''}`}>{avg == null ? '–' : `${avg}${pct(m.source)}`}</td>
                    : <td className="nowrap">{d.canManage
                      ? <Select className="rollup" value={m.rollup} aria-label={`How ${m.name} adds up`} onChange={e => act(() => api(`/hub/ws/${ws}/measures/${m.id}`, { method: 'PUT', json: { rollup: e.target.value } }))}>
                          <option value="sum">Total</option><option value="avg">Average</option></Select>
                      : <span className="small">{m.rollup === 'avg' ? 'Average' : 'Total'}</span>}</td>}
                  {cols.map(c => {
                    const x = cell(m, c); const h = hit(m.dir, x.goal, x.v);
                    const tip = weekly ? (h === false ? 'Missed the goal' : h ? 'Met the goal' : '')
                      : x.n ? `${x.n} week${x.n === 1 ? '' : 's'} entered${x.goal != null ? `, goal ${m.dir === 'max' ? 'at most' : 'at least'} ${round(x.goal)}` : ''}${h === false ? ': missed' : h ? ': met' : ''}` : 'Nothing entered';
                    return (
                      <td key={c.key} className={`right sc-cell${h === false ? ' miss' : h ? ' hit' : ''}${m.source ? ' auto' : ''}`} title={tip}>
                        {may ? <ScoreInput value={x.v} onSave={value => act(() => api(`/hub/ws/${ws}/measures/${m.id}/values`, { method: 'PUT', json: { week: c.key, value } }))} />
                          : x.v != null ? `${x.v}${pct(m.source)}` : <span className="muted">–</span>}
                      </td>
                    );
                  })}
                  {d.canManage && weekly && <td><button className="btn ghost small" aria-label={`Remove ${m.name}`} onClick={() => {
                    if (confirm(`Take "${m.name}" off the scorecard? Its numbers are kept.`)) act(() => api(`/hub/ws/${ws}/measures/${m.id}`, { method: 'PUT', json: { active: false } }));
                  }}>✕</button></td>}
                </tr>
              );
            })}</tbody>
          </table>
        </div>
      )}
      {d.canManage && weekly && (
        <form className="add-row" onSubmit={e => { e.preventDefault(); if (add.name.trim()) act(async () => {
          await api(`/hub/ws/${ws}/measures`, { method: 'POST', json: { ...add, source: add.source || null } }); setAdd({ ...add, name: '', goal: '', source: '' }); }); }}>
          <input value={add.name} onChange={e => setAdd({ ...add, name: e.target.value })} placeholder="Add a measurable, e.g. Calls made" aria-label="Measurable" />
          <Select value={add.ownerId} onChange={e => setAdd({ ...add, ownerId: e.target.value })} aria-label="Owner">{team.people.map(p => <option key={p.userId} value={p.userId}>{p.name}</option>)}</Select>
          <Select value={add.source} onChange={e => setAdd({ ...add, source: e.target.value })} aria-label="Where the number comes from">
            <option value="">Typed in each week</option>
            {Object.entries(d.sources).map(([k, label]) => <option key={k} value={k}>Auto: {label}</option>)}
          </Select>
          <Select value={add.dir} onChange={e => setAdd({ ...add, dir: e.target.value })} aria-label="Goal is"><option value="min">At least</option><option value="max">At most</option></Select>
          <input type="number" value={add.goal} onChange={e => setAdd({ ...add, goal: e.target.value })} placeholder="Goal" aria-label="Goal" style={{ width: 90 }} />
          <button className="btn primary" disabled={!add.name.trim()}>Add</button>
        </form>
      )}
      {period !== 'trends' && <p className="tiny muted">Green: met the goal. Red: missed it. The red ones are worth raising as issues.</p>}
    </Card>
  );
}

/* Trends: one small chart per measurable (one line each, so the title names it
   and no legend is needed), the goal as a dashed line, a week's number on hover.
   The table views above hold the same numbers for anyone who wants them as text. */
function Trends({ d, team, val }: { d: L10Data; team: WsTeam; val: Map<string, number | null> }) {
  const weeks = [...d.weeks].reverse();   // oldest on the left
  return (
    <div className="trends">
      {d.measures.map(m => <TrendChart key={m.id} name={m.name} owner={firstName(nameOf(team, m.ownerId) || '')} goal={m.goal} dir={m.dir}
        unit={m.source === 'todos.done' ? '%' : ''} points={weeks.map(w => ({ week: w, v: val.get(`${m.id}|${w}`) ?? null }))} />)}
    </div>
  );
}

function TrendChart({ name, owner, goal, dir, unit, points: all }: { name: string; owner: string; goal: number | null; dir: string; unit: string; points: { week: string; v: number | null }[] }) {
  const [at, setAt] = useState<number | null>(null);
  // From the first week with a number (at least eight weeks shown), not a mostly empty year
  const first = all.findIndex(p => p.v != null);
  const points = first < 0 ? all : all.slice(Math.max(0, Math.min(first, all.length - 8)));
  const W = 520, H = 150, L = 34, R = 10, T = 10, B = 22;
  const xs = points.map(p => p.v).filter((v): v is number => v != null);
  const firstIdx = points.findIndex(p => p.v != null);
  if (!xs.length) return <div className="trend"><div className="trend-head"><strong>{name}</strong><span className="tiny muted">{owner}</span></div><p className="small muted">No numbers yet.</p></div>;
  const lo = Math.min(0, ...xs, goal ?? Infinity), hi = Math.max(...xs, goal ?? -Infinity, 1);
  const top = hi + (hi - lo) * 0.08;
  const x = (i: number) => L + (i * (W - L - R)) / Math.max(1, points.length - 1);
  const y = (v: number) => T + (H - T - B) * (1 - (v - lo) / (top - lo || 1));
  // Lines break where a week has no number
  const segs: number[][] = []; let cur: number[] = [];
  points.forEach((p, i) => { if (p.v == null) { if (cur.length) segs.push(cur); cur = []; } else cur.push(i); });
  if (cur.length) segs.push(cur);
  const pathOf = (ix: number[]) => ix.map((i, n) => `${n ? 'L' : 'M'}${x(i).toFixed(1)},${y(points[i].v!).toFixed(1)}`).join('');
  const ticks = [lo, (lo + top) / 2, top].map(v => Math.round(v));
  const months = points.map((p, i) => ({ i, d: new Date(p.week + 'T12:00:00') })).filter(({ i, d }) => i === 0 || d.getMonth() !== new Date(points[i - 1].week + 'T12:00:00').getMonth())
    .filter((_, n, arr) => n % Math.ceil(arr.length / 6) === 0);
  const last = [...points].reverse().find(p => p.v != null)!;
  const met = (v: number | null) => v == null || goal == null ? null : dir === 'max' ? v <= goal : v >= goal;
  const p = at != null ? points[at] : null;
  return (
    <div className="trend">
      <div className="trend-head"><strong>{name}</strong><span className="tiny muted">{owner}</span>
        <span className="grow" /><span className="small">Latest <b>{last.v}{unit}</b>{goal != null && <span className="muted"> · goal {dir === 'max' ? '≤' : '≥'} {goal}{unit}</span>}</span></div>
      <div className="trend-plot" onMouseLeave={() => setAt(null)}>
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${name}, weekly, last ${points.length} weeks. Latest ${last.v}${unit}.`}>
          {ticks.map((t, n) => <g key={n}><line x1={L} x2={W - R} y1={y(t)} y2={y(t)} className="tr-grid" /><text x={L - 6} y={y(t) + 3.5} className="tr-tick" textAnchor="end">{t}</text></g>)}
          {months.map(({ i, d }) => <text key={i} x={x(i)} y={H - 6} className="tr-tick" textAnchor={i === 0 ? 'start' : 'middle'}>{d.toLocaleDateString(undefined, { month: 'short' })}</text>)}
          {goal != null && <line x1={L} x2={W - R} y1={y(goal)} y2={y(goal)} className="tr-goal" />}
          {segs.map((ix, n) => ix.length > 1 ? <path key={n} d={pathOf(ix)} className="tr-line" /> : <circle key={n} cx={x(ix[0])} cy={y(points[ix[0]].v!)} r={3} className="tr-dot" />)}
          {p && <line x1={x(at!)} x2={x(at!)} y1={T} y2={H - B} className="tr-cross" />}
          {p && p.v != null && <circle cx={x(at!)} cy={y(p.v)} r={4.5} className="tr-dot" />}
          {points.map((_, i) => i >= firstIdx && <rect key={i} x={x(i) - (W - L - R) / points.length / 2} y={T} width={(W - L - R) / points.length} height={H - T - B}
            fill="transparent" onMouseEnter={() => setAt(i)} />)}
        </svg>
        {p && <div className="tr-tip" style={{ left: `${Math.min(84, Math.max(16, (100 * x(at!)) / W))}%` }}>
          <div className="tiny muted">Week of {shortDay(p.week)}</div>
          <div><b>{p.v == null ? 'Nothing entered' : `${p.v}${unit}`}</b>{met(p.v) === false ? <span className="tiny"> · missed</span> : met(p.v) ? <span className="tiny"> · met</span> : null}</div>
        </div>}
      </div>
    </div>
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
const HINTS: Record<string, string> = {
  segue: 'Each person: one good thing, personal and professional.',
  scorecard: 'Each number: on or off. Anything off goes to the issues list.',
  rocks: 'Each rock: on track or off track. Off track goes to issues.',
  headlines: 'Good and bad news about customers and people, in a sentence. Anything that needs talking about goes to issues.',
  todos: 'Each to-do from last week: done or not done. Aim for nine in ten done.',
  ids: 'Identify, discuss, solve. Vote, take the top three first; each one is solved by a to-do.',
  conclude: 'Recap the new to-dos, agree any messages to pass on, then everyone rates the meeting from 1 to 10.',
};
const AGENDA: AgendaSection[] = [
  { key: 'segue', label: 'Segue', minutes: 5 }, { key: 'scorecard', label: 'Scorecard', minutes: 5 }, { key: 'rocks', label: 'Rock review', minutes: 5 },
  { key: 'headlines', label: 'Headlines', minutes: 5 }, { key: 'todos', label: 'To-do list', minutes: 5 }, { key: 'ids', label: 'IDS', minutes: 60 },
  { key: 'conclude', label: 'Conclude', minutes: 5 },
];
const hintOf = (a: AgendaSection) => HINTS[a.key] || a.hint || 'A section of your own. Notes go in the meeting notes below.';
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
  const [editAgenda, setEditAgenda] = useState(false);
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
          {editSchedule ? <ScheduleForm s={s} meet={!!d.meet} onCancel={() => setEditSchedule(false)}
            onSave={json => act(async () => { const r = await api<{ warning?: string }>(`/hub/ws/${ws}/l10/schedule`, { method: 'PUT', json }); setEditSchedule(false); if (r.warning) setTimeout(() => alert(r.warning), 0); })} /> : (
            <div className="l10-when">
              <div>
                <div className="l10-when-big">Every {DAYS[s.day]} at {clockOf(s.time)}</div>
                <div className="muted small">{s.minutes} minutes{next ? ` · next on ${next.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })}` : ''}</div>
              </div>
              <div className="l10-when-btns">
                {s.link && <a className="btn" href={s.link} target="_blank" rel="noreferrer"><Icon name="video" size={16} /> Join the video call</a>}
                {d.canEdit ? <button className="btn primary" onClick={() => act(() => api(`/hub/ws/${ws}/l10/start`, { method: 'POST' }))}>Start the L10 meeting</button>
                  : <span className="muted small">Members of this workspace start the meeting.</span>}
              </div>
            </div>
          )}
          {!s.link && !editSchedule && <p className="small muted">{d.canManage ? (d.meet ? 'Save the day and time under "Day, time and link" and the hub makes the weekly Google Meet.' : 'Add the Google Meet link under "Day, time and link" so everyone joins from here.') : 'No video link yet: a manager adds it.'}</p>}
          <p className="small muted">Starting the meeting tells everyone in the workspace. Whoever starts it presents: they move the agenda and everyone's screen follows. They can hand over to someone else, or pause and pick it up later.</p>
        </Card>
        <div className="stats">
          <Stat label="Last week's to-dos done" value={rate == null ? '–' : `${rate}%`} hint={d.todoRate.total ? `${d.todoRate.done} of ${d.todoRate.total}` : 'none were due'} tone={rate != null && rate < 90 ? 'warn' : undefined} />
          <Stat label="Open issues" value={d.items.filter(i => i.kind === 'issue' && !i.done).length} />
          <Stat label="Rocks off track" value={d.items.filter(i => i.kind === 'rock' && i.status === 'off').length} tone={d.items.some(i => i.kind === 'rock' && i.status === 'off') ? 'warn' : undefined} />
          <Stat label="Last meeting's rating" value={past[0] ? ratingOf(past[0]) : '–'} />
        </div>
        <Card title={`The agenda · ${d.agenda.filter(a => a.on !== false).reduce((t, a) => t + a.minutes, 0)} minutes`}
          action={d.canManage && !editAgenda ? <button className="btn ghost small" onClick={() => setEditAgenda(true)}><Icon name="gear" size={14} /> Change the agenda</button> : undefined}>
          {editAgenda ? <AgendaEditor sections={d.agenda} onCancel={() => setEditAgenda(false)}
            onSave={sections => act(async () => { await api(`/hub/ws/${ws}/l10/agenda`, { method: 'PUT', json: { sections } }); setEditAgenda(false); })} />
            : <ol className="agenda-list">{d.agenda.filter(a => a.on !== false).map(a => <li key={a.key}><strong>{a.label}</strong> <span className="muted">{a.minutes} min · {hintOf(a)}</span></li>)}</ol>}
        </Card>
        <Card title="Past meetings">
          {!past.length ? <p className="muted">None yet. Each meeting's recap is kept here when it ends.</p> : <ul className="past-meetings">{past.map(m => <PastMeeting key={m.id} m={m} team={team} />)}</ul>}
        </Card>
      </>
    );
  }

  const AG = live.agenda && live.agenda.length ? live.agenda : AGENDA;
  const step = Math.min(Math.max(live.step || 0, 0), AG.length - 1);
  const a = AG[step];
  const presenter = live.presenter || live.createdBy;
  const runner = presenter === me || live.createdBy === me || d.canManage;
  const paused = !!live.pausedAt;
  const there = live.attendees.includes(me);
  const pausedSec = (live.times?.p || 0) + (live.pausedAt ? Math.max(0, (now - +new Date(live.pausedAt)) / 1000) : 0);
  const mins = Math.max(0, Math.floor((now - +new Date(live.startedAt!)) / 60000 - pausedSec / 60));
  const planned = AG.slice(0, step + 1).reduce((t, x) => t + x.minutes, 0);
  const runPut = (json: Record<string, unknown>) => act(() => api(`/hub/ws/${ws}/meetings/${live.id}`, { method: 'PUT', json }));
  const go = (i: number) => act(() => api(`/hub/ws/${ws}/meetings/${live.id}`, { method: 'PUT', json: { step: i } }));
  const since = +new Date(live.startedAt!);
  const newTodos = d.items.filter(i => i.kind === 'todo' && +new Date(i.createdAt) >= since);
  const solved = d.items.filter(i => i.kind === 'issue' && i.done && i.doneAt && +new Date(i.doneAt) >= since);
  const saveMessages = () => { typing.current = false; if (messages !== (live.notes || '')) act(() => api(`/hub/ws/${ws}/meetings/${live.id}`, { method: 'PUT', json: { notes: messages } })); };
  return (
    <>
      <div className="l10-bar">
        <div className="l10-steps" role="tablist">
          {AG.map((x, i) => {
            const spent = (Number(live.times?.s?.[String(i)]) || 0) + (i === step && !paused && live.times?.at ? Math.max(0, (now - +new Date(live.times.at)) / 1000) : 0);
            return <button key={x.key} role="tab" aria-selected={i === step} className={`${i === step ? 'on' : i < step ? 'past' : ''}${spent > x.minutes * 60 ? ' over' : ''}`}
              disabled={!runner || paused} onClick={() => runner && !paused && go(i)} title={spent ? `${mmss(spent)} spent of ${x.minutes} minutes` : `${x.minutes} minutes`}>
              {x.label}<small>{spent >= 1 ? `${mmss(spent)} / ${x.minutes}m` : `${x.minutes}m`}</small></button>;
          })}
        </div>
        <span className={`l10-clock${mins > planned ? ' over' : ''}`} title="Minutes the meeting has run, pauses left out">{paused ? 'Paused · ' : ''}{mins} of {live.minutes} min</span>
      </div>
      <div className="l10-people">
        <span className="live-dot" title="Live" />
        <span className="small"><strong>There:</strong> {live.attendees.length ? live.attendees.map(id => firstName(nameOf(team, id) || 'Someone')).join(', ') : 'nobody yet'}</span>
        <span className="spacer" />
        {!there && <button className="btn primary small" onClick={() => act(() => api(`/hub/ws/${ws}/meetings/${live.id}/here`, { method: 'POST', json: {} }))}>I'm here</button>}
        {live.link && <a className="btn small" href={live.link} target="_blank" rel="noreferrer"><Icon name="video" size={14} /> Join the video call</a>}
      </div>
      <div className="l10-presenter small">
        <span><Icon name="target" size={14} /> {presenter === me ? <strong>You are presenting.</strong> : <><strong>{nameOf(team, presenter) || 'Someone'}</strong> is presenting.</>}
          <span className="muted"> {presenter === me ? 'You move the agenda; everyone follows.' : 'Your screen follows.'}</span></span>
        <span className="spacer" />
        {runner && <label className="small">Hand over to <Select value="" aria-label="Hand the meeting over to" onChange={e => { if (e.target.value) runPut({ presenter: e.target.value }); }}>
          <option value="">choose…</option>
          {team.people.filter(p => p.userId !== presenter).sort((x, y) => Number(live.attendees.includes(y.userId)) - Number(live.attendees.includes(x.userId)))
            .map(p => <option key={p.userId} value={p.userId}>{p.name}{live.attendees.includes(p.userId) ? '' : ' (not marked here)'}</option>)}</Select></label>}
        {runner && (paused
          ? <button className="btn primary small" onClick={() => runPut({ resume: true })}>Resume the meeting</button>
          : <button className="btn ghost small" onClick={() => runPut({ pause: true })} title="Stop the clock; pick it up later today or another day">Pause</button>)}
        {runner && a.key !== 'conclude' && <button className="btn ghost small" title="Finish now, without going through the rest of the agenda"
          onClick={() => { if (confirm('End the meeting now? The recap is kept with what was done so far. To rate it first, go to Conclude instead.')) act(() => api(`/hub/ws/${ws}/meetings/${live.id}`, { method: 'PUT', json: { end: true, email: false } })); }}>End meeting</button>}
      </div>
      {paused && <div className="l10-paused"><strong>Paused</strong> since {new Date(live.pausedAt!).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}.
        It picks up at {a.label} when {runner ? 'you resume it' : `${firstName(nameOf(team, presenter) || 'the presenter')} resumes it`}. Lists can still be changed meanwhile.</div>}
      <Card title={`${step + 1}. ${a.label}`} action={runner && !paused ? <span className="card-acts">
        {step > 0 && <button className="btn ghost small" onClick={() => go(step - 1)}>Back</button>}{' '}
        {step < AG.length - 1 && <button className="btn primary small" onClick={() => go(step + 1)}>Next: {AG[step + 1].label}</button>}</span> : undefined}>
        <p className="muted">{hintOf(a)}</p>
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
      <SharedNotes key={live.id} ws={ws} live={live} canEdit={d.canEdit} />
    </>
  );
}

/** Notes everyone in the meeting writes in, kept with the recap. Saved as you type;
    someone else's words arrive while you are not typing. */
function SharedNotes({ ws, live, canEdit }: { ws: string; live: Meeting; canEdit: boolean }) {
  const [text, setText] = useState(live.sharedNotes);
  const [state, setState] = useState<'' | 'saving' | 'saved' | 'failed'>('');
  const focused = useRef(false);
  const timer = useRef<number>();
  const sent = useRef(live.sharedNotes);
  useEffect(() => { if (!focused.current) { setText(live.sharedNotes); sent.current = live.sharedNotes; } }, [live.sharedNotes]);
  const save = async (v: string) => {
    if (v === sent.current) return;
    setState('saving');
    try {
      // base: what this box started from, so the server keeps words someone else saved meanwhile
      const m = await api<Meeting>(`/hub/ws/${ws}/meetings/${live.id}/notes`, { method: 'PUT', json: { text: v, base: sent.current } });
      const merged = m.sharedNotes || '';
      sent.current = merged;
      if (merged !== v) setText(t => (t === v ? merged : t));
      setState('saved');
    }
    catch { setState('failed'); }
  };
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <Card title="Meeting notes" action={<span className="tiny muted">{state === 'saving' ? 'Saving…' : state === 'saved' ? 'Saved' : state === 'failed' ? 'Not saved. Keep typing to try again.' : 'Everyone in the meeting can write here'}</span>}>
      {canEdit ? <textarea className="shared-notes" rows={5} value={text} placeholder="Decisions, numbers, who said they would do what…" aria-label="Meeting notes"
        onFocus={() => { focused.current = true; }}
        onBlur={() => { focused.current = false; window.clearTimeout(timer.current); save(text); }}
        onChange={e => { const v = e.target.value; setText(v); window.clearTimeout(timer.current); timer.current = window.setTimeout(() => save(v), 1200); }} />
        : <p className="small pre">{live.sharedNotes || <span className="muted">No notes yet.</span>}</p>}
    </Card>
  );
}

/** A team's agenda: switch sections on and off, set their minutes, move them, add your own. Conclude stays last. */
function AgendaEditor({ sections, onSave, onCancel }: { sections: AgendaSection[]; onSave: (s: AgendaSection[]) => void; onCancel: () => void }) {
  const [list, setList] = useState<AgendaSection[]>(sections.map(x => ({ ...x, on: x.on !== false })));
  const [label, setLabel] = useState('');
  const body = list.filter(x => x.key !== 'conclude'), end = list.find(x => x.key === 'conclude') || { key: 'conclude', label: 'Conclude', minutes: 5, on: true };
  const set = (k: string, patch: Partial<AgendaSection>) => setList(list.map(x => x.key === k ? { ...x, ...patch } : x));
  const move = (k: string, by: number) => {
    const i = body.findIndex(x => x.key === k), j = i + by;
    if (j < 0 || j >= body.length) return;
    const next = [...body]; [next[i], next[j]] = [next[j], next[i]];
    setList([...next, end]);
  };
  const total = list.filter(x => x.on).reduce((t, x) => t + (Number(x.minutes) || 0), 0);
  return (
    <div className="agenda-edit">
      <table className="table">
        <thead><tr><th>On</th><th>Section</th><th className="right">Minutes</th><th aria-label="Move" /></tr></thead>
        <tbody>
          {[...body, end].map((x, i) => (
            <tr key={x.key} className={x.on ? '' : 'off'}>
              <td><input type="checkbox" checked={!!x.on} disabled={x.key === 'conclude'} onChange={e => set(x.key, { on: e.target.checked })} aria-label={`Include ${x.label}`} /></td>
              <td><input value={x.label} maxLength={40} onChange={e => set(x.key, { label: e.target.value })} aria-label="Section name" />
                {!HINTS[x.key] && <span className="tiny muted"> your own</span>}</td>
              <td className="right"><input type="number" min={1} max={120} value={x.minutes} style={{ width: 70 }} onChange={e => set(x.key, { minutes: Number(e.target.value) })} aria-label={`Minutes for ${x.label}`} /></td>
              <td className="nowrap">{x.key !== 'conclude' && <>
                <button type="button" className="btn ghost small" disabled={i === 0} onClick={() => move(x.key, -1)} aria-label={`Move ${x.label} up`}>↑</button>
                <button type="button" className="btn ghost small" disabled={i === body.length - 1} onClick={() => move(x.key, 1)} aria-label={`Move ${x.label} down`}>↓</button>
                {!HINTS[x.key] && <button type="button" className="btn ghost small" onClick={() => setList(list.filter(y => y.key !== x.key))} aria-label={`Remove ${x.label}`}>✕</button>}</>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <form className="add-row" onSubmit={e => { e.preventDefault(); if (label.trim()) { setList([...body, { key: 'x' + Date.now().toString(36), label: label.trim(), minutes: 10, on: true }, end]); setLabel(''); } }}>
        <input value={label} onChange={e => setLabel(e.target.value)} placeholder="Add a section of your own, e.g. Customer stories" aria-label="New section" maxLength={40} />
        <button className="btn small" disabled={!label.trim()}>Add section</button>
      </form>
      <div className="end-row"><span className="small">{total} minutes in all</span>
        <span><button className="btn primary" onClick={() => onSave(list)}>Save the agenda</button> <button className="btn ghost" onClick={onCancel}>Cancel</button></span></div>
      <p className="tiny muted">A meeting already running keeps the agenda it started with.</p>
    </div>
  );
}

function ScheduleForm({ s, meet, onSave, onCancel }: { s: L10Schedule; meet: boolean; onSave: (s: L10Schedule) => void; onCancel: () => void }) {
  const [f, setF] = useState(s);
  if (meet) return (
    <form className="form-grid" onSubmit={e => { e.preventDefault(); onSave(f); }}>
      <label>Day<Select value={f.day} onChange={e => setF({ ...f, day: Number(e.target.value) })}>{DAYS.map((x, i) => <option key={x} value={i}>{x}</option>)}</Select></label>
      <label>Time (Eastern)<input type="time" value={f.time} onChange={e => setF({ ...f, time: e.target.value })} /></label>
      <label>Minutes<input type="number" min={30} max={180} value={f.minutes} onChange={e => setF({ ...f, minutes: Number(e.target.value) })} /></label>
      <label className="wide">Video link <span className="muted">(leave as it is for Google Meet)</span>
        <input value={f.link} onChange={e => setF({ ...f, link: e.target.value.trim() })} placeholder="A weekly Google Meet is made for you" />
        <span className="tiny muted">The hub makes one Google Meet that repeats every week, on the Symbiz meetings calendar with the team invited. Changing the day or time moves it. Paste another link to use that instead.</span>
      </label>
      <div className="wide"><button className="btn primary">Save</button> <button type="button" className="btn ghost" onClick={onCancel}>Cancel</button></div>
    </form>
  );
  return (
    <form className="form-grid" onSubmit={e => { e.preventDefault(); onSave(f); }}>
      <label>Day<Select value={f.day} onChange={e => setF({ ...f, day: Number(e.target.value) })}>{DAYS.map((x, i) => <option key={x} value={i}>{x}</option>)}</Select></label>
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
  const len = s ? s.minutes : Math.round((+new Date(m.endedAt!) - +new Date(m.startedAt!)) / 60000);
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
          {s.notes && <><h4 className="sub">Meeting notes</h4><p className="small pre">{s.notes}</p></>}
          {s.seconds && Object.keys(s.seconds).length > 0 && <><h4 className="sub">Time per section</h4>
            <div className="time-row">{(s.agenda && s.agenda.length ? s.agenda : AGENDA).map((a, n) => { const sec = Number(s.seconds?.[String(n)]) || 0; return (
              <span key={a.key} className={`time-chip${sec > a.minutes * 60 ? ' over' : ''}`}>{a.label} <b>{mmss(sec)}</b><small> / {a.minutes}m</small></span>); })}</div></>}
        </div>
      ) : <p className="small muted recap">This meeting ended before recaps were kept.</p>)}
    </li>
  );
}
