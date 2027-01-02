import { useState } from 'react';
import { api } from '../api';
import { DateField } from '../datepick';
import { Card, ErrorBox, Loading, Picker, Select, Stat, fmtDate, useLoad } from '../ui';
import { EntryTable, ItemsTable, MonthPick, StatementLine } from './MyPay';
import { Checks } from './Checks';
import { PlanFigures, Reports } from './Reports';
import { money, newRef, rateText, useSave, type Mode, type Office, type PayEntry, type PayMonth } from './types';
import { dropPlanLink, linkedPlan, readPlan } from './planpaste';
import { okToLeave, useUnsaved } from '../unsaved';

const TABS = [['statements', 'Statements'], ['checks', 'To check'], ['attendance', 'Meeting attendance'], ['people', 'Set-up'], ['rates', 'Rates'], ['reports', 'Reports'], ['log', 'Changes']] as const;
type Tab = typeof TABS[number][0];

/** The office's side: review and approve each month, set people up, rates, attendance and the change log */
export function PayPlan() {
  const [tab, setTab] = useState<Tab>(() => (linkedPlan() ? 'rates' : 'statements'));
  const [month, setMonth] = useState('');
  const { data, error, busy, reload } = useLoad(() => api<Office>('/hub/pay/office' + (month ? `?month=${month}` : '')), [month]);
  if (error) return <div className="page"><ErrorBox error={error} retry={reload} /></div>;
  if (!data) return busy ? <Loading /> : null;
  return (
    <div className="page">
      <div className="page-head"><div><h1>Pay plan</h1><p className="muted">Each rep's month is reviewed, then approved, then becomes a bill in Zoho Books.</p></div></div>
      <div className="seg tabs" role="tablist" aria-label="Pay plan">
        {TABS.map(([k, label]) => <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => { if (k !== tab && okToLeave()) setTab(k); }}>{label}</button>)}
      </div>
      {tab === 'statements' ? <Statements o={data} setMonth={setMonth} reload={reload} />
        : tab === 'checks' ? <Checks onPlan={data.people.filter(p => p.active)} toSetUp={() => setTab('people')} today={data.today} /> : tab === 'reports' ? <Reports o={data} />
        : tab === 'attendance' ? <Attendance today={data.today} items={data.items.filter(i => i.how === 'meeting')} />
          : tab === 'people' ? <SetUp o={data} reload={reload} /> : tab === 'rates' ? <Rates o={data} /> : <Log />}
    </div>
  );
}

/* ── statements ── */
function monthsBack(today: string) {
  const d = new Date(today.slice(0, 7) + '-15T12:00:00');
  return Array.from({ length: 13 }, (_, i) => { const x = new Date(d.getFullYear(), d.getMonth() - i, 15); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}`; });
}
function Statements({ o, setMonth, reload }: { o: Office; setMonth: (m: string) => void; reload: () => void }) {
  const [open, setOpen] = useState('');
  if (open) return <OnePerson o={o} userId={open} back={() => { setOpen(''); reload(); }} />;
  const total = o.people.reduce((t, p) => t + p.total, 0);
  return (
    <>
      <div className="stats">
        <Stat label={o.monthName} value={money(total)} hint={`${o.people.length} ${o.people.length === 1 ? 'person' : 'people'} on the plan`} />
        <Stat label="This pay year" value={money(o.year.spent)} tone={o.year.near ? 'warn' : undefined}
          hint={o.year.ceiling ? `${o.year.near ? 'Close to or past' : 'Of'} the ${money(o.year.ceiling)} ceiling` : 'No ceiling set'} />
      </div>
      {o.lowCash && <div className="note">Cash is below the plan's floor, or not known, so bonuses are on hold.</div>}
      <Card title="Statements" action={<MonthPick month={o.month} months={monthsBack(o.today)} onChange={setMonth} />}>
        {!o.people.length ? <p className="muted">Nobody is on performance pay yet. Add the first person under Set-up.</p> : (
          <div className="table-wrap"><table className="table hover">
            <thead><tr><th>Person</th><th>Status</th><th>To look at</th><th className="right">Month</th><th className="right">Year so far</th></tr></thead>
            <tbody>{o.people.map(p => (
              <tr key={p.userId} onClick={() => setOpen(p.userId)}>
                <td><button className="linkish" onClick={() => setOpen(p.userId)}>{p.name}</button>{p.testRun && <> <span className="tag status info">Test run</span></>}</td>
                <td><StatusTag s={p.statement.status} over={o.over} />{p.statement.bill === 'problem' && <> <span className="tag status warn">Bill problem</span></>}</td>
                <td className="small">{[p.waitingCount ? `${p.waitingCount} waiting` : '', p.unpaid ? `${p.unpaid} not paid` : '', p.timesheetHours ? `${p.timesheetHours} h on the timesheet too` : ''].filter(Boolean).join(', ') || <span className="muted">Nothing</span>}</td>
                <td className="num">{money(p.total)}</td><td className="num">{money(p.yearTotal)}</td>
              </tr>))}</tbody>
          </table></div>)}
      </Card>
    </>
  );
}
const StatusTag = ({ s, over }: { s: string; over: boolean }) => s === 'approved' ? <span className="tag status good">Approved</span>
  : s === 'reviewed' ? <span className="tag status warn">Waiting for approval</span> : over ? <span className="tag status warn">To review</span> : <span className="tag status muted">In progress</span>;

function OnePerson({ o, userId, back }: { o: Office; userId: string; back: () => void }) {
  const { data: m, error, reload } = useLoad(() => api<PayMonth>(`/hub/pay/reps/${encodeURIComponent(userId)}/months/${o.month}`), [userId, o.month]);
  const { working, save, alert } = useSave();
  const [adding, setAdding] = useState(false);
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!m) return <Loading />;
  const s = m.statement, hours = o.people.find(p => p.userId === userId)?.timesheetHours || 0;
  const step = async (name: string, json?: unknown) => { if (await save(() => api(`/hub/pay/statements/${encodeURIComponent(userId)}/${m.month}/${name}`, { method: 'POST', json: json || {} }))) reload(); };
  const ask = (text: string) => { const v = window.prompt(text); return v && v.trim() ? v.trim() : null; };
  const decide = async (e: PayEntry, action: string, note?: string) => { if (await save(() => api(`/hub/pay/entries/${e.id}`, { method: 'POST', json: { action, note } }))) reload(); };
  const editable = s.status === 'open' && !m.self;
  return (
    <>
      <p><button className="linkish" onClick={back}>All statements</button></p>
      {alert}
      <Card title={`${m.name}, ${m.monthName}`} action={<StatusTag s={s.status} over={m.over} />}>
        <p className="pay-total">{money(m.total)}</p>
        <p className="muted"><StatementLine m={m} />. {money(m.yearTotal)} in {m.yearName} so far.</p>
        {m.testRun && <div className="note">Test run: approving this sends nothing to accounting or Zoho Books.</div>}
        {hours > 0 && <div className="note">{m.name} also has {hours} hours on the timesheet this month. Check that no work is on both.</div>}
        {s.note && <div className="note">Sent back: {s.note}</div>}
        {s.bill === 'problem' && <div className="alert">The Zoho Books bill was not made: {s.billError}</div>}
        {s.bill === 'made' && <p className="small muted">Bill {s.billNumber} is in Zoho Books.</p>}
        {s.bill === 'queued' && <p className="small muted">Bill {s.billNumber} is on its way to Zoho Books.</p>}
        {m.self ? <p className="muted">This is your own statement, so someone else has to review and approve it.</p> : (
          <div className="row-end">
            {s.status === 'open' && <button className="btn primary" disabled={working || !m.over || m.waitingCount > 0} onClick={() => step('review', { total: m.total })}
              title={!m.over ? 'The month is not over yet' : m.waitingCount ? 'Confirm what is waiting first' : ''}>Mark reviewed</button>}
            {(s.status === 'reviewed' || (s.status === 'approved' && m.testRun)) && <button className="btn" disabled={working} onClick={() => { const n = ask('What needs changing?'); if (n) step('return', { note: n }); }}>Send back</button>}
            {s.status === 'reviewed' && o.can.approve && <button className="btn primary" disabled={working} onClick={() => { if (window.confirm(`Approve ${money(m.total)} for ${m.name}?${m.testRun ? ' This is a test run, so nothing is paid.' : ' This sends it to accounting.'}`)) step('approve'); }}>Approve {money(m.total)}</button>}
            {s.bill === 'problem' && o.can.approve && <button className="btn primary" disabled={working} onClick={() => step('retry')}>Try the bill again</button>}
          </div>)}
        {s.status === 'open' && !m.over && !m.self && <p className="tiny muted">It can be reviewed once the month is over.</p>}
      </Card>
      <ItemsTable m={m} />
      <Card title="Entries" action={editable ? <button className="btn small" onClick={() => setAdding(a => !a)}>{adding ? 'Close' : 'Add an entry'}</button> : undefined}>
        {adding && <AddEntry o={o} m={m} onDone={() => { setAdding(false); reload(); }} />}
        <EntryTable entries={m.entries} action={editable ? e => e.locked ? null : (
          <span className="pay-acts">
            {(e.state === 'wait' || e.officeNote || (e.state === 'unpaid' && !/^(Past the limit|No rate)/.test(e.reason))) && <button className="linkish small" disabled={working} onClick={() => decide(e, 'confirm')}>{e.state === 'wait' ? 'Confirm' : 'Pay it'}</button>}
            {!e.officeNote && (e.state === 'wait' || e.state === 'pay') && <button className="linkish small" disabled={working} onClick={() => { const n = ask(`Why is this not paid? ${m.name} will see it.`); if (n) decide(e, 'unpaid', n); }}>Mark unpaid</button>}
            {e.proof === 'office' && <button className="linkish small" disabled={working} onClick={() => { if (window.confirm('Remove this entry?')) decide(e, 'remove'); }}>Remove</button>}
          </span>) : undefined} />
      </Card>
    </>
  );
}

/** Corrections, and anything Rep Hub could not see for itself */
function AddEntry({ o, m, onDone }: { o: Office; m: PayMonth; onDone: () => void }) {
  const first = m.month === m.today.slice(0, 7) ? m.today : m.month + '-01';
  const [f, setF] = useState({ item: '', date: first, qty: '', person: '', note: '' });
  const [ref] = useState(newRef);
  const { working, save, alert } = useSave();
  const on = new Set(m.items.filter(i => i.mode !== 'off').map(i => i.key));
  const choices = o.items.filter(i => i.how !== 'meeting' && (on.has(i.key) || i.key === 'adjustment' || i.key === 'office_bonus'));
  const unit = o.items.find(i => i.key === f.item)?.unit;
  const set = (k: string) => (e: { target: { value: string } }) => setF(x => ({ ...x, [k]: e.target.value }));
  return (
    <form className="logcall" onSubmit={async e => { e.preventDefault(); if (await save(() => api(`/hub/pay/reps/${encodeURIComponent(m.userId)}/entries`, { method: 'POST', json: { ...f, clientRef: ref } }))) onDone(); }}>
      {alert}
      <div className="two">
        <label>Item<Select value={f.item} onChange={set('item')} required aria-label="Item"><option value="">Pick one</option>{choices.map(i => <option key={i.key} value={i.key}>{i.name}</option>)}</Select></label>
        <label>Date<DateField value={f.date} onChange={v => setF(x => ({ ...x, date: v }))} required aria-label="Date" /></label>
        <label>Who or what it is for<input value={f.person} onChange={set('person')} maxLength={200} /></label>
        <label>{unit === 'percent' ? 'Dues it is worked out on ($)' : unit === 'hour' ? 'Hours' : unit === 'amount' ? 'Amount ($, minus to take off)' : 'How many'}
          <input type="number" step={unit === 'each' || !unit ? '1' : '0.01'} value={f.qty} placeholder={unit === 'each' || !unit ? '1' : ''} required={!!unit && unit !== 'each'} onChange={set('qty')} /></label>
      </div>
      <label>What shows it was done<input value={f.note} onChange={set('note')} required placeholder="For example, the invoice number" /></label>
      <div className="row-end"><button className="btn primary" disabled={working}>Add it</button></div>
    </form>
  );
}

/* ── attendance ── */
interface Found { ticked: string[]; others: string[]; skipped: string[] }
function Attendance({ today, items }: { today: string; items: { key: string; name: string }[] }) {
  const [date, setDate] = useState(today);
  const [item, setItem] = useState('rep_meeting');
  const [sheet, setSheet] = useState('');
  const [found, setFound] = useState<Found | null>(null);
  const { data, error, reload } = useLoad(() => api<{ people: { userId: string; name: string; here: boolean; waiting: boolean; note: string; locked: boolean }[] }>(`/hub/pay/attendance?date=${date}&item=${item}`), [date, item]);
  const { working, save, alert } = useSave();
  return (
    <>
    <Card title="Which meeting">
      <div className="logcall two">
        <label>Meeting date<DateField value={date} onChange={v => v && setDate(v)} required aria-label="Meeting date" /></label>
        <label>Counts as<Select value={item} onChange={e => setItem(e.target.value)} aria-label="Counts as">{items.map(i => <option key={i.key} value={i.key}>{i.name}</option>)}</Select></label>
      </div>
    </Card>
    {item === 'rep_meeting' && <GoogleList date={date} onChanged={reload} />}
    <Card title="Who was at the meeting">
      {alert}{error && <ErrorBox error={error} retry={reload} />}
      {data && !data.people.length && <p className="muted">Nobody on the plan has this item.</p>}
      {data?.people.map(p => (
        <div className="setting" key={p.userId}><span>{p.name}{p.locked && <span className="small muted"> (cannot be changed by you here)</span>}{p.waiting && <> <span className="tag status warn">Waiting</span></>}{p.note && <><br /><span className="small muted">{p.note}</span></>}</span>
          <label className="switch"><input type="checkbox" checked={p.here} disabled={working || p.locked} aria-label={`${p.name} was there`}
            onChange={async e => { const here = e.target.checked; await save(() => api('/hub/pay/attendance', { method: 'PUT', json: { date, item, userId: p.userId, here } })); reload(); }} /> Was there</label></div>))}
      <form className="logcall" onSubmit={async e => { e.preventDefault(); if (await save(async () => setFound(await api<Found>('/hub/pay/attendance/import', { method: 'POST', json: { date, item, text: sheet } })))) { setSheet(''); reload(); } }}>
        <h3>Or use the attendance sheet</h3>
        <p className="small muted">Google Meet emails one after the meeting. Choose the file, or paste the names.</p>
        <input type="file" accept=".csv,.txt" aria-label="Attendance file" onChange={async e => { const f = e.target.files?.[0]; if (f) setSheet(await f.text()); }} />
        <textarea rows={4} value={sheet} aria-label="Names" onChange={e => setSheet(e.target.value)} />
        <div className="row-end"><button className="btn" disabled={working || !sheet.trim()}>Tick everyone on it</button></div>
      </form>
      {found && <div className="note" role="status">{found.ticked.length ? `Ticked: ${found.ticked.join(', ')}. ` : 'Nobody on the plan was on it. '}{found.skipped.length > 0 && `Not ticked: ${found.skipped.join(', ')}. `}{found.others.length > 0 && `Not on the plan, or not recognized: ${found.others.join(', ')}.`}</div>}
    </Card>
    </>
  );
}

interface Seen { key: string; name: string; kind: 'signed' | 'guest' | 'phone'; minutes: number; userId: string | null; ignored: boolean; short: boolean; suggest: string | null }
interface Google { date: string; today: string; canSetUp: boolean; connected: boolean; reads: boolean; link: string; minMinutes: number; day: number | null; readAt: string | null; problem: string;
  code: { code: string; until: string } | null; reps: { id: string; name: string }[]; people: Seen[] }
const KIND = { signed: 'Google account', guest: 'Guest, typed their own name', phone: 'Phone call' };
const WEEK = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
/** The check-in code, and who Google Meet says was there, with anyone it could not place */
function GoogleList({ date, onChanged }: { date: string; onChanged: () => void }) {
  const { data: d, error, reload } = useLoad(() => api<Google>(`/hub/pay/attendance/google?date=${date}`), [date]);
  const { working, save, alert } = useSave();
  const [told, setTold] = useState('');
  const again = () => { reload(); onChanged(); };
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!d) return <Loading />;
  const open = d.people.filter(p => !p.userId && !p.ignored), rest = d.people.filter(p => p.userId || p.ignored);
  return (
    <>
      <Card title="Check-in code">
        {alert}
        {d.code ? <><p className="pay-code" aria-label="Code">{d.code.code.slice(0, 3)} {d.code.code.slice(3)}</p>
          <p className="muted">Read it out in today&apos;s meeting. Reps type it on My pay. It works until {new Date(d.code.until).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}.</p>
          <button className="btn" disabled={working} onClick={async () => { await save(() => api('/hub/pay/attendance/code', { method: 'DELETE' })); reload(); }}>Stop the code</button></>
          : <><p className="muted">For anyone on a phone, a shared screen, someone else&apos;s account or Zoom. Show it during the meeting only, and read it out near the end.</p>
            <button className="btn primary" disabled={working} onClick={async () => { await save(() => api('/hub/pay/attendance/code', { method: 'POST', json: {} })); reload(); }}>Show a code for today&apos;s meeting</button></>}
      </Card>
      <Card title="From Google Meet" action={d.connected && d.link ? <button className="btn small" disabled={working} onClick={async () => { setTold('');
        await save(async () => { const r = await api<{ meetings: number; counted: number; toMatch: number }>('/hub/pay/attendance/read', { method: 'POST', json: {} }); setTold(r.meetings ? `Read ${r.meetings} ${r.meetings === 1 ? 'call' : 'calls'}: ${r.counted} counted, ${r.toMatch} to match.` : 'Nothing new since the last time.'); }); again(); }}>{working ? 'Reading…' : 'Read now'}</button> : undefined}>
        {told && <div className="note" role="status">{told}</div>}
        {d.problem && <div className="alert" role="alert">{d.problem}</div>}
        {(!d.connected || !d.reads) && <p className="muted">Not reading attendance yet. An admin sets it up once in Leadership, Settings, Google Meet.</p>}
        {d.connected && d.reads && !d.link && <p className="muted">Enter the rep meeting&apos;s Google Meet link below to start.</p>}
        {d.link && !d.people.length && <p className="muted">Nobody on Google&apos;s list for this date. It is read about 20 minutes after the meeting ends, and Google keeps it for 30 days.</p>}
        {open.length > 0 && <h3>Who were they?</h3>}
        {open.map(p => <Match key={p.key} p={p} reps={d.reps} date={date} done={again} />)}
        {rest.length > 0 && <h3>Matched</h3>}
        {rest.map(p => <Match key={p.key} p={p} reps={d.reps} date={date} done={again} />)}
        {d.canSetUp && <MeetSetup key={d.link + d.minMinutes + d.day} d={d} done={reload} />}
      </Card>
    </>
  );
}
function Match({ p, reps, date, done }: { p: Seen; reps: Google['reps']; date: string; done: () => void }) {
  const settled = !!p.userId || p.ignored;
  const [edit, setEdit] = useState(false);
  const [who, setWho] = useState(p.userId || p.suggest || '');
  const [remember, setRemember] = useState(false);
  const { working, save, alert } = useSave();
  const put = async (userId: string) => { if (await save(() => api('/hub/pay/attendance/google', { method: 'PUT', json: { date, key: p.key, userId, remember } }))) { setEdit(false); done(); } };
  return (
    <div className="setting meet-row">
      <span><strong>{p.name || 'No name'}</strong><br /><span className="small muted">{KIND[p.kind]}, {p.minutes} minutes{p.short ? ', too short to count by itself' : ''}</span>{alert}</span>
      {settled && !edit ? <span>{p.ignored ? <span className="muted">Not a rep</span> : reps.find(r => r.id === p.userId)?.name || 'A rep'} <button className="linkish small" aria-label={`Change who ${p.name || 'this'} was`} onClick={() => setEdit(true)}>Change</button></span>
        : <span className="meet-pick"><Select value={who} onChange={e => setWho(e.target.value)} aria-label={`Who ${p.name || 'this'} was`}><option value="">Pick a rep</option>{reps.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}</Select>
          {p.kind === 'signed' && <label className="check small"><input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)} /> Always this person</label>}
          <span className="pay-acts"><button className="btn small primary" disabled={working || !who} onClick={() => put(who)}>Count</button><button className="btn small" disabled={working} onClick={() => put('')}>Not a rep</button></span></span>}
    </div>
  );
}
function MeetSetup({ d, done }: { d: Google; done: () => void }) {
  const [f, setF] = useState({ link: d.link, minMinutes: String(d.minMinutes), day: d.day == null ? '' : String(d.day) });
  const { working, save, alert } = useSave();
  return (
    <form className="logcall" onSubmit={async e => { e.preventDefault(); if (await save(() => api('/hub/pay/attendance/setup', { method: 'PUT', json: f }))) done(); }}>
      <h3>Which meeting to read</h3>{alert}
      <label>Google Meet link of the rep meeting<input value={f.link} onChange={e => setF({ ...f, link: e.target.value })} placeholder="https://meet.google.com/abc-defg-hij" /></label>
      <div className="two"><label>Count someone after (minutes)<input type="number" min="1" max="240" value={f.minMinutes} onChange={e => setF({ ...f, minMinutes: e.target.value })} required /></label>
        <label>Meeting day<Select value={f.day} onChange={e => setF({ ...f, day: e.target.value })} aria-label="Meeting day"><option value="">Any day</option>{WEEK.map((w, i) => <option key={w} value={i}>{w}</option>)}</Select></label></div>
      <p className="small muted">The meeting has to be on the connected account&apos;s calendar. Use a link that is only for rep meetings.</p>
      <div className="row-end"><button className="btn" disabled={working}>Save</button></div>
    </form>
  );
}

/* ── set-up ── */
interface SetupItem { key: string; name: string; seats: string[]; how: string; enter: boolean; mode: Mode; auto: boolean }
interface Setup { userId: string; name: string; seats: string[]; active: boolean; testRun: boolean; payee: string; canEdit: boolean; startsOn: string | null; mileageRate: number | null; canMiles: boolean; items: SetupItem[] }
function SetUp({ o, reload }: { o: Office; reload: () => void }) {
  const [who, setWho] = useState(o.people[0]?.userId || '');
  const [add, setAdd] = useState('');
  const { working, save, alert } = useSave();
  return (
    <>
      <Card title="People on the plan">
        {alert}
        {o.people.length > 0 ? <div className="seg tabs">{o.people.map(p => <button key={p.userId} className={who === p.userId ? 'on' : ''} onClick={() => { if (p.userId !== who && okToLeave(o.people.find(x => x.userId === who)?.name)) setWho(p.userId); }}>{p.name}</button>)}</div> : <p className="muted">Nobody yet.</p>}
        {o.can.approve && <div className="add-row">
          <Picker value={add} onChange={setAdd} label="Add a person" placeholder="Add a person…" options={o.candidates.map(c => ({ value: c.userId, label: c.name }))} />
          <button className="btn" disabled={!add || working} onClick={async () => { if (okToLeave(o.people.find(x => x.userId === who)?.name) && await save(() => api(`/hub/pay/reps/${encodeURIComponent(add)}`, { method: 'PUT', json: { seats: [] } }))) { setWho(add); setAdd(''); reload(); } }}>Add</button>
        </div>}
      </Card>
      {who && <PersonSetup key={who} userId={who} seats={o.seats} onSaved={reload} />}
      <PlanFigures canEdit={o.can.approve} onPlan={o.people.filter(x => x.active)} />
      <Deciders />
    </>
  );
}

/** The bottom of a set-up card: always shows a Save button, and whether anything is waiting to be saved */
function SaveBar({ dirty, working, saved, problem, onSave, onUndo }: { dirty: boolean; working: boolean; saved: boolean; problem: React.ReactNode; onSave: () => void; onUndo: () => void }) {
  return (
    <div className={`save-bar${dirty ? ' on' : ''}`}>
      {problem}
      <span className="small" role="status">{working ? 'Saving…' : dirty ? 'Changes not saved yet' : saved ? 'Saved' : 'No changes to save'}</span>
      <span className="row-end">{dirty && <button type="button" className="btn" disabled={working} onClick={onUndo}>Undo</button>}
        <button type="button" className="btn primary" disabled={!dirty || working} onClick={onSave}>Save</button></span>
    </div>
  );
}

type Draft = Partial<Pick<Setup, 'seats' | 'startsOn' | 'payee' | 'testRun' | 'active'>> & { miles?: string };
function PersonSetup({ userId, seats, onSaved }: { userId: string; seats: Office['seats']; onSaved: () => void }) {
  const { data, error, reload, set } = useLoad(() => api<Setup>(`/hub/pay/reps/${encodeURIComponent(userId)}/setup`), [userId]);
  const [d, setD] = useState<Draft>({});
  const [touched, setTouched] = useState<Record<string, { mode?: Mode; enter?: boolean }>>({});
  const [saved, setSaved] = useState(false);
  const { working, save, alert } = useSave();
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const was = data && { seats: data.seats, startsOn: data.startsOn, payee: data.payee, testRun: data.testRun, active: data.active, miles: String(data.mileageRate ?? '') };
  const dirty = Object.keys(d).length > 0 || Object.keys(touched).length > 0;
  useUnsaved(dirty, data?.name || 'this person');
  if (error && !data) return <ErrorBox error={error} retry={reload} />;
  if (!data || !was) return <Loading />;
  const off = !data.canEdit || working, now = { ...was, ...d };
  // Put back to what it was: no longer a change
  const edit = (c: Draft) => { setSaved(false); setD(x => Object.fromEntries(Object.entries({ ...x, ...c }).filter(([k, v]) => !same(v, was[k as keyof Draft]))) as Draft); };
  // A change of seat brings that seat's standard items; what was set by hand stays
  const usual = (i: SetupItem, held: string[]): Mode => (i.seats.some(k => held.includes(k)) ? 'pay' : 'off');
  const before = (i: SetupItem) => ({ mode: i.mode === usual(i, data.seats) ? usual(i, now.seats) : i.mode, enter: i.enter });
  const items = data.items.map(i => ({ ...i, ...before(i), ...touched[i.key] }));
  const setItem = (i: SetupItem, c: { mode?: Mode; enter?: boolean }) => { setSaved(false); setTouched(x => {
    const next = { ...x[i.key], ...c }, std = before(data.items.find(y => y.key === i.key)!), { [i.key]: _, ...rest } = x;
    if (next.mode === std.mode) delete next.mode;
    if (next.enter === std.enter) delete next.enter;
    return Object.keys(next).length ? { ...rest, [i.key]: next } : rest; }); };
  const undo = () => { setD({}); setTouched({}); };
  const saveAll = async () => {
    const { miles, ...rest } = d, url = `/hub/pay/reps/${encodeURIComponent(userId)}`;
    if (rest.testRun === false && !window.confirm(`End the test run? From now on, ${data.name}'s approved statements become bills in Zoho Books.`)) return;
    const ok = await save(async () => {
      if (Object.keys(rest).length || Object.keys(touched).length) { await api(url, { method: 'PUT', json: { ...rest, change: touched } }); setD(miles === undefined ? {} : { miles }); setTouched({}); }
      if (miles !== undefined) await api(url + '/mileage', { method: 'PUT', json: { rate: miles } });
      set(await api<Setup>(url + '/setup')); setD({});
    });
    if (ok) setSaved(true); else reload();
    onSaved();
  };
  return (
    <Card title={data.name}>
      {!data.canEdit && <p className="muted">Only a pay approver can change this, and nobody can change their own.</p>}
      <div className="setting"><span><strong>Seats</strong><br /><span className="small muted">Each brings its standard items. Someone can hold more than one.</span></span>
        <span className="pay-seats">{seats.map(s => <button key={s.key} className={`chip${now.seats.includes(s.key) ? ' on' : ''}`} aria-pressed={now.seats.includes(s.key)} disabled={off}
          onClick={() => edit({ seats: seats.map(x => x.key).filter(k => (k === s.key) !== now.seats.includes(k)) })}>{s.name}</button>)}</span></div>
      <div className="setting"><span><strong>Starts on</strong><br /><span className="small muted">Nothing before this date is paid by the plan.</span></span>
        {off ? <span>{now.startsOn ? fmtDate(now.startsOn) : 'Not set'}</span> : <DateField value={now.startsOn || ''} aria-label="Starts on" onChange={v => v && edit({ startsOn: v })} />}</div>
      <div className="setting"><span><strong>Mileage rate</strong><br /><span className="small muted">Dollars a mile, for this person only. Empty means the usual rate.</span></span>
        <span className="add-row"><input type="number" min="0" step="0.001" value={now.miles} disabled={!data.canMiles || working} aria-label="Mileage rate" onChange={e => edit({ miles: e.target.value })} /></span></div>
      <div className="setting"><span><strong>Zoho Books vendor</strong><br /><span className="small muted">Who the bill is made to, spelled as it is in Zoho Books.</span></span>
        <span className="add-row"><input value={now.payee} disabled={off} aria-label="Zoho Books vendor" onChange={e => edit({ payee: e.target.value })} /></span></div>
      <div className="setting"><span><strong>Test run</strong><br /><span className="small muted">Statements work in full, but nothing goes to accounting or Zoho Books.</span></span>
        <label className="switch"><input type="checkbox" checked={now.testRun} disabled={off} onChange={e => edit({ testRun: e.target.checked })} /> On</label></div>
      <div className="setting"><span><strong>On the plan</strong><br /><span className="small muted">Off stops new entries, and My pay says they are not on the plan. What is there is kept.</span></span>
        <label className="switch"><input type="checkbox" checked={now.active} disabled={off} onChange={e => edit({ active: e.target.checked })} /> On</label></div>
      <p className="small muted">Changes to an item apply to what is logged from now on.</p>
      <div className="table-wrap"><table className="table">
        <thead><tr><th>Item</th><th>Standard for</th><th>Pay</th><th>Can enter it</th></tr></thead>
        <tbody>{items.map(i => (
          <tr key={i.key}><td>{i.name}</td>
            <td className="small muted">{i.seats.length === seats.length ? 'Every seat' : i.seats.map(k => seats.find(s => s.key === k)?.name).join(', ')}</td>
            <td><Select value={i.mode} disabled={off} aria-label={`${i.name}: pay`} onChange={e => setItem(i, { mode: e.target.value as Mode })}>
              <option value="pay">Paid</option><option value="track">Only tracked</option><option value="off">Off</option></Select></td>
            <td>{i.how === 'meeting' ? <span className="small muted">Office ticks it</span>
              : <label className="switch"><input type="checkbox" checked={i.enter} disabled={off || i.mode === 'off'} aria-label={`Can enter ${i.name}`} onChange={e => setItem(i, { enter: e.target.checked })} />
                <span className="small muted">{i.auto ? 'Added by itself' : i.how === 'office' ? 'You confirm each one' : ''}</span></label>}</td>
          </tr>))}</tbody>
      </table></div>
      {(data.canEdit || data.canMiles) && <SaveBar dirty={dirty} working={working} saved={saved} problem={alert} onSave={saveAll} onUndo={undo} />}
    </Card>
  );
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
interface Who { reviewers: string[]; approvers: string[]; ceiling: number; yearStart: number; canEdit: boolean; people: { userId: string; name: string }[] }
function Deciders() {
  const { data, set } = useLoad(() => api<Who>('/hub/pay/settings'), []);
  const [d, setD] = useState<{ reviewers?: string[]; approvers?: string[]; ceiling?: string; yearStart?: number }>({});
  const [saved, setSaved] = useState(false);
  const { working, save, alert } = useSave();
  const dirty = Object.keys(d).length > 0;
  useUnsaved(dirty, 'who decides');
  if (!data) return null;
  const off = !data.canEdit || working, name = (id: string) => data.people.find(p => p.userId === id)?.name || id;
  const was = { reviewers: data.reviewers, approvers: data.approvers, ceiling: String(data.ceiling || ''), yearStart: data.yearStart }, now = { ...was, ...d };
  const edit = (c: typeof d) => { setSaved(false); setD(x => Object.fromEntries(Object.entries({ ...x, ...c }).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(was[k as keyof typeof was])))); };
  const saveAll = async () => { if (await save(async () => { await api('/hub/pay/settings', { method: 'PUT', json: d }); set(await api<Who>('/hub/pay/settings')); setD({}); })) setSaved(true); };
  const list = (key: 'reviewers' | 'approvers', title: string, hint: string) => (
    <div className="setting"><span><strong>{title}</strong><br /><span className="small muted">{hint}</span></span>
      <span className="pay-seats">{now[key].map(id => <button key={id} className="chip on" disabled={off} aria-label={`Take ${name(id)} off`} onClick={() => edit({ [key]: now[key].filter(x => x !== id) })}>{name(id)} ×</button>)}
        {data.canEdit && <Picker value="" label={`Add: ${title}`} placeholder="Add…" onChange={v => v && edit({ [key]: [...now[key], v] })} options={data.people.filter(p => !now[key].includes(p.userId)).map(p => ({ value: p.userId, label: p.name }))} />}</span></div>);
  return (
    <Card title="Who decides">
      {!data.canEdit && <p className="muted">Only the owner can change these.</p>}
      {list('reviewers', 'Reviews statements', 'Confirms entries, ticks attendance, marks the month reviewed.')}
      {list('approvers', 'Approves statements', 'Approves pay, and sets people up and their rates. The owner always can.')}
      <div className="setting"><span><strong>Yearly ceiling for all plan pay</strong><br /><span className="small muted">A warning goes out from 90% of it. Past it, an approver has to confirm each new entry.</span></span>
        <span className="add-row"><input type="number" min="0" value={now.ceiling} disabled={off} aria-label="Yearly ceiling" onChange={e => edit({ ceiling: e.target.value })} /></span></div>
      <div className="setting"><span><strong>Pay year starts in</strong><br /><span className="small muted">Used for yearly limits and the year's total.</span></span>
        <Select value={String(now.yearStart)} disabled={off} aria-label="Pay year starts in" onChange={e => edit({ yearStart: Number(e.target.value) })}>{MONTHS.map((m, i) => <option key={m} value={String(i + 1)}>{m}</option>)}</Select></div>
      {data.canEdit && <SaveBar dirty={dirty} working={working} saved={saved} problem={alert} onSave={saveAll} onUndo={() => setD({})} />}
    </Card>
  );
}

/* ── rates ── */
interface RateRow { id: number; item: string; userId: string | null; who: string; rate: number | null; cap: number | null; from: string; by: string; at: string }
function Rates({ o }: { o: Office }) {
  const { data, error, reload } = useLoad(() => api<{ canEdit: boolean; rates: RateRow[]; people: { userId: string; name: string }[] }>('/hub/pay/rates'), []);
  const [f, setF] = useState({ item: '', userId: '', rate: '', cap: '', from: o.today.slice(0, 7) + '-01' });
  const [paste, setText] = useState<string | null>(() => linkedPlan() || null);
  const setPaste = (t: string | null) => { dropPlanLink(); setText(t); };
  const { working, save, alert } = useSave();
  const [done, setDone] = useState('');
  const typed = paste !== null ? !!paste.trim() : !!(f.item || f.rate);
  useUnsaved(typed, 'the rates');
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!data) return <Loading />;
  const items = o.items.filter(i => i.key !== 'adjustment' && i.key !== 'office_bonus'), picked = items.find(i => i.key === f.item);
  const send = async (rates: unknown[]) => { setDone(''); if (await save(() => api('/hub/pay/rates', { method: 'POST', json: { rates } }))) { setF(x => ({ ...x, item: '', rate: '', cap: '' })); setPaste(null); setDone(`Saved ${rates.length === 1 ? 'the rate' : `${rates.length} rates`}`); reload(); } };
  const read = paste === null ? null : readPlan(paste, items, f.from);
  const sendPaste = async () => {
    if (!read || read.bad.length) return;
    setDone('');
    // Rates that are already set just so are left alone, so saving the same list twice adds nothing
    const rates = read.rates.filter(r => { const was = data.rates.find(x => x.item === r.item && !x.userId && x.from <= r.from); return !was || was.rate !== Number(r.rate) || (was.cap ?? null) !== (r.cap == null ? null : Number(r.cap)); });
    let skipped = '';
    if (await save(async () => {
      if (rates.length) await api('/hub/pay/rates', { method: 'POST', json: { rates } });
      if (Object.keys(read.plan).length) await api('/hub/pay/plan', { method: 'PUT', json: read.plan });
      if (Object.keys(read.who).length) {
        if ((await api<Who>('/hub/pay/settings')).canEdit) await api('/hub/pay/settings', { method: 'PUT', json: read.who });
        else skipped = ' The yearly ceiling and the pay year were left as they are: only the owner can change them.';
      }
    })) { setPaste(null); setDone(`Saved ${read.rates.length} rates and ${read.figures.length} plan figures.${skipped}`); }
    reload();
  };
  const current = (key: string) => data.rates.find(r => r.item === key && !r.userId && r.from <= o.today);
  const per = (key: string) => { const p = items.find(i => i.key === key)?.per; return p ? `${p[0] === 'rep' ? '' : `for each ${p[0]}`}${p[1] === 'ever' ? '' : ` a ${p[1]}`}`.trim() : ''; };
  const show = (r: RateRow) => { const i = items.find(x => x.key === r.item); return r.rate == null ? 'Same as everyone' : rateText({ unit: i?.unit || 'each', rate: r.rate }); };
  return (
    <>
      {data.canEdit && <Card title="Set a rate" action={<button className="btn small ghost" onClick={() => setPaste(paste === null ? '' : null)}>{paste === null ? 'Paste the plan' : 'One at a time'}</button>}>
        {alert}
        <div className="logcall">
          <div className="two">
            <label>Starts on<DateField value={f.from} onChange={v => v && setF(x => ({ ...x, from: v }))} required aria-label="Starts on" /></label>
            {paste === null && <label>Item<Select value={f.item} onChange={e => setF(x => ({ ...x, item: e.target.value, cap: '' }))} aria-label="Item"><option value="">Pick one</option>{items.map(i => <option key={i.key} value={i.key}>{i.name}</option>)}</Select></label>}
            {paste === null && <><label>{picked?.unit === 'percent' ? 'Rate (% of dues)' : picked?.unit === 'hour' ? 'Rate ($ an hour)' : 'Rate ($)'}<input type="number" min="0" step="0.01" value={f.rate} onChange={e => setF(x => ({ ...x, rate: e.target.value }))} /></label>
              <label>Who<Select value={f.userId} onChange={e => setF(x => ({ ...x, userId: e.target.value }))} aria-label="Who"><option value="">Everyone</option>{data.people.map(p => <option key={p.userId} value={p.userId}>Only {p.name}</option>)}</Select></label></>}
            {paste === null && picked?.per && <label>Most that are paid, {per(picked.key)}<input type="number" min="0" step="1" value={f.cap} placeholder="No limit" onChange={e => setF(x => ({ ...x, cap: e.target.value }))} /></label>}
          </div>
          {paste !== null && <label>The whole plan, one line each: item, rate, limit<textarea rows={8} value={paste} onChange={e => setPaste(e.target.value)} placeholder="Ring visit, 10, 2" /></label>}
          {paste !== null && <label className="small">Or choose a text file with the list<input type="file" accept=".txt,.csv,text/plain,text/csv" onChange={async e => { const file = e.target.files?.[0]; e.target.value = ''; if (file && file.size < 100000) setPaste(await file.text()); }} /></label>}
          {read && !!paste?.trim() && (read.bad.length ? <div className="alert" role="alert">Nothing is saved until these are put right:{read.bad.slice(0, 5).map((b, i) => <div key={i}>{b}</div>)}</div>
            : <div className="note">{read.rates.length} rates, starting {fmtDate(read.rates[0]?.from || f.from)}{read.figures.length > 0 && <>, and:<br />{read.figures.map(([k, v]) => <div key={k}>{k}: <strong>{v}</strong></div>)}</>}</div>)}
          <div className="row-end"><span className="small muted" role="status">{working ? 'Saving…' : paste !== null ? !paste.trim() && 'Paste your list above, then save' : !f.item ? done || 'Pick an item first, then save' : ''}</span>
            <button className="btn primary" disabled={working || (paste === null ? !f.item : !paste.trim() || !!read?.bad.length)} onClick={() => paste === null ? send([{ ...f, userId: f.userId || null }]) : sendPaste()}>Save</button></div>
          <p className="tiny muted">A new rate applies from its start date. Reviewed and approved months never change.</p>
        </div>
      </Card>}
      <Card title="Rates now"><div className="table-wrap"><table className="table">
        <thead><tr><th>Item</th><th>Rate</th><th>Limit</th><th>Since</th></tr></thead>
        <tbody>{items.map(i => { const r = current(i.key); return (
          <tr key={i.key}><td>{i.name}</td><td>{r ? show(r) : <span className="tag status warn">Not set</span>}</td><td>{i.per ? r?.cap != null ? `${r.cap} ${per(i.key)}` : 'No limit' : <span className="muted">None</span>}</td><td>{r ? fmtDate(r.from) : ''}</td></tr>); })}</tbody>
      </table></div></Card>
      <Card title="Every rate that has been set">{!data.rates.length ? <p className="muted">None yet.</p> : <div className="table-wrap"><table className="table">
        <thead><tr><th>Item</th><th>For</th><th>Rate</th><th>Limit</th><th>Starts</th><th>Set by</th></tr></thead>
        <tbody>{data.rates.map(r => <tr key={r.id}><td>{items.find(i => i.key === r.item)?.name || r.item}</td><td>{r.who || 'Everyone'}</td><td>{show(r)}</td><td>{r.cap ?? ''}</td><td>{fmtDate(r.from)}</td><td className="small muted">{r.by}, {fmtDate(r.at)}</td></tr>)}</tbody>
      </table></div>}</Card>
    </>
  );
}

/* ── the change log ── */
interface LogRow { id: number; at: string; by: string; action: string; rep: string; item: string; detail: Record<string, unknown> }
const DID: Record<string, string> = {
  'pay.entry.added': 'Entry added', 'pay.entry.removed': 'Entry removed', 'pay.entry.confirmed': 'Entry confirmed', 'pay.entry.unpaid': 'Entry marked unpaid',
  'pay.statement.reviewed': 'Statement reviewed', 'pay.statement.approved': 'Statement approved', 'pay.statement.returned': 'Statement sent back',
  'pay.entry.changed': 'Entry edited by the rep', 'pay.entry.corrected': 'Entry corrected from Zoho or Books', 'pay.entry.asked': 'Rep asked for a change', 'pay.credit.set': 'Who signed a member', 'pay.dues.matched': 'Payment checked',
  'pay.newcomer.set': 'New member dates', 'pay.ring.set': 'Ring start date', 'pay.region.set': 'Regional manager', 'pay.event.asked': 'Asked to work an event', 'pay.trip.confirmed': 'Trip confirmed', 'pay.trip.declined': 'Trip declined',
  'pay.handoff.set': 'Hand-off changed', 'pay.recruit.set': 'Recruit changed', 'pay.plan.set': 'Plan figures changed', 'pay.mileage.set': 'Mileage rate set', 'pay.run': 'Zoho and Books read by hand',
  'pay.bill.retried': 'Bill tried again', 'pay.rep.set': 'Set-up changed', 'pay.rate.set': 'Rate set', 'pay.settings.set': 'Who decides changed',
};
/** What changed, in a few words: only the parts that differ */
function changed(d: Record<string, unknown>) {
  const b = d.before as Record<string, unknown> | null | undefined, a = d.after as Record<string, unknown> | undefined;
  const say = (v: unknown) => v == null || v === '' ? 'none' : typeof v === 'object' ? JSON.stringify(v).replace(/["{}[\]]/g, '') || 'none' : String(v);
  if (a) return [...Object.keys(a).filter(k => JSON.stringify(b?.[k] ?? null) !== JSON.stringify(a[k] ?? null)).map(k => `${k}: ${say(b?.[k])} → ${say(a[k])}`), d.from ? `from ${d.from}` : ''].filter(Boolean).join('; ');
  return [d.month, d.date, typeof d.total === 'number' ? money(d.total) : '', d.testRun ? 'test run' : '', d.note].filter(Boolean).join(', ');
}
function Log() {
  const { data, error, reload } = useLoad(() => api<LogRow[]>('/hub/pay/log'), []);
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!data) return <Loading />;
  return <Card title="Every change, newest first">{!data.length ? <p className="muted">Nothing yet.</p> : <div className="table-wrap"><table className="table">
    <thead><tr><th>When</th><th>Who</th><th>What</th><th>For</th><th>Details</th></tr></thead>
    <tbody>{data.map(r => <tr key={r.id}><td className="nowrap small">{new Date(r.at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</td><td>{r.by || 'Rep Hub'}</td>
      <td>{DID[r.action] || r.action}{r.item && `: ${r.item}`}</td><td>{r.rep}</td><td className="small muted pay-proof">{changed(r.detail)}</td></tr>)}</tbody>
  </table></div>}</Card>;
}
