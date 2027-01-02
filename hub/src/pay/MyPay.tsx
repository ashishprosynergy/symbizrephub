import { Fragment, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { DateField } from '../datepick';
import { linkProps } from '../router';
import { Card, ErrorBox, Icon, Loading, Select, Stat, fmtDate, useLoad } from '../ui';
import { STATE, money, monthLabel, newRef, rateText, type PayEntry, type PayItem, type PayMonth } from './types';

interface RingRow { id: string; name: string }
interface MemberRow { id: string; name: string; ringIds?: string[] }

type Tab = 'logged' | 'log' | 'pays';
const TABS: [Tab, string][] = [['logged', 'Logged'], ['log', 'Log work'], ['pays', 'What pays']];

/** A rep's own pay: what they can log and what it pays, what they logged this
    month with its proof, limits reached, and the statement (Jeremy, 29 Dec). */
export function MyPay() {
  const [month, setMonth] = useState('');
  const { data, error, busy, reload } = useLoad(() => api<PayMonth & { onPlan?: boolean }>('/hub/pay/mine' + (month ? `?month=${month}` : '')), [month]);
  const [logging, setLogging] = useState<string | null>(null);
  const [editing, setEditing] = useState<PayEntry | null>(null);
  const [done, setDone] = useState('');
  const [problem, setProblem] = useState('');
  const [tab, setTab] = useState<Tab>('logged');
  if (error) return <div className="page"><ErrorBox error={error} retry={reload} /></div>;
  if (!data) return busy ? <Loading /> : null;
  if (data.onPlan === false) return <div className="page empty"><h1>My pay</h1><p className="muted">You are not on performance pay yet. Once the office sets you up, this page shows what each item pays, what you have logged, and your statement for each month.</p></div>;
  const current = data.month === data.today.slice(0, 7);
  const canLog = data.items.filter(i => i.enter && i.mode !== 'off');
  const meets = data.active && data.items.some(i => i.key === 'rep_meeting' && i.mode !== 'off');
  const remove = async (e: PayEntry) => {
    if (!window.confirm(`Remove this ${e.name.toLowerCase()} on ${fmtDate(e.date)}?`)) return;
    setProblem('');
    try { await api(`/hub/pay/mine/entries/${e.id}`, { method: 'DELETE' }); reload(); } catch (x) { setProblem((x as Error).message); }
  };
  const ask = async (e: PayEntry) => {
    const note = window.prompt(`What is wrong with this ${e.name.toLowerCase()}? The office sees it and puts it right.`, e.ask);
    if (!note?.trim()) return;
    setProblem('');
    try { await api(`/hub/pay/mine/entries/${e.id}/ask`, { method: 'POST', json: { note } }); setDone('Sent to the office.'); reload(); } catch (x) { setProblem((x as Error).message); }
  };
  const saved = (text: string) => { setLogging(null); setDone(text); setTab('logged'); if (current) reload(); else setMonth(''); };
  const editItem = editing && data.items.find(i => i.key === editing.item);
  return (
    <div className="page">
      <div className="page-head">
        <div><h1>My pay</h1><p className="muted">What you have logged, what it pays, and your statement for each month.</p></div>
        <MonthPick month={data.month} months={data.months} onChange={setMonth} />
      </div>
      {data.testRun && <div className="note">This is a test run. Everything works as it will, but these amounts are not paid yet.</div>}
      {done && <div className="note" role="status">{done}</div>}
      {problem && <div className="alert" role="alert">{problem}</div>}
      <div className="stats">
        <Stat label={data.monthName} value={money(data.total)} hint={<StatementLine m={data} />} />
        <Stat label="Waiting to be confirmed" value={money(data.waiting)} hint={data.waitingCount ? `${data.waitingCount} ${data.waitingCount === 1 ? 'entry' : 'entries'}, not in the total yet` : data.held ? `${money(data.held)} on hold` : 'Nothing waiting'} />
        <Stat label={`${data.yearName} so far`} value={money(data.yearTotal)} hint={`Through ${data.monthName}`} />
      </div>
      {data.statement.note && data.statement.status === 'open' && <div className="note">Sent back by the office: {data.statement.note}</div>}

      <div className="seg tabs" role="tablist" aria-label="My pay">
        {TABS.map(([k, t]) => <button key={k} role="tab" aria-selected={tab === k} className={tab === k ? 'on' : ''} onClick={() => { setTab(k); setLogging(null); setEditing(null); setDone(''); }}>{t}{k === 'logged' && data.entries.length > 0 && <span className="muted"> {data.entries.length}</span>}</button>)}
      </div>

      {tab === 'logged' && <>
        {editing && editItem && <Card title="Edit an entry" action={<button className="btn small ghost" onClick={() => setEditing(null)}>Close</button>}>
          <LogForm key={editing.id} item={editItem} entry={editing} today={data.today} onSaved={text => { setEditing(null); setDone(text); reload(); }} /></Card>}
        <Card title={`Logged in ${data.monthName}`}>
          <Groups key={data.month} entries={data.entries} action={e => e.locked ? null : e.own ? <><button className="linkish small" onClick={() => { setDone(''); setEditing(e); window.scrollTo({ top: 0, behavior: 'smooth' }); }}>Edit</button><button className="linkish small" onClick={() => remove(e)}>Remove</button></>
            : <button className="linkish small" onClick={() => ask(e)}>Something wrong?</button>} />
        </Card></>}

      {tab === 'log' && (!data.active || (!canLog.length && !meets) ? <Card title="Log work"><p className="muted">There is nothing for you to log. Your pay items are added for you.</p></Card>
        : <Card title={logging ? 'Log work' : 'What did you do?'} action={logging !== null ? <button className="btn small ghost" onClick={() => setLogging(null)}>Back</button> : undefined}>
          {logging === null ? <><div className="pay-log">
            {meets && <button className="btn" onClick={() => { setDone(''); setLogging('rep_meeting'); }}>I was at a rep meeting</button>}
            {canLog.map(i => <button key={i.key} className="btn" onClick={() => { setDone(''); setLogging(i.key); }}>{i.name}</button>)}</div>
            <p className="tiny muted">Calls and ring visits you log in Rep Hub count here automatically. Log each one once, in either place. Mileage goes in <a {...linkProps('/member-support/timesheet')}>Hours &amp; expenses</a>.</p></>
          : logging === 'rep_meeting' ? <><p className="small muted">On Google Meet with your own account you are counted automatically, soon after the meeting. Use this if you joined by phone, on someone else&apos;s account, on a shared screen or on Zoom.</p><MeetingForm today={data.today} onSaved={saved} /></>
          : <LogForm key={logging} item={canLog.find(i => i.key === logging)!} today={data.today} onSaved={saved} />}
        </Card>)}

      {/* Items with no rate yet and nothing logged would only be noise to the rep; the office sees them all */}
      {tab === 'pays' && <WhatPays items={data.items.filter(i => i.rate != null || i.logged > 0 || i.mode === 'track')} />}
    </div>
  );
}

/** One line for each kind of work, opened to see each entry. Anything that needs a look says so on the line. */
function Groups({ entries, action }: { entries: PayEntry[]; action: (e: PayEntry) => React.ReactNode }) {
  const [proof, setProof] = useState(0);
  if (!entries.length) return <p className="muted">Nothing logged yet.</p>;
  const by = new Map<string, PayEntry[]>();
  for (const e of entries) by.set(e.item, [...(by.get(e.item) || []), e]);
  const paid = (es: PayEntry[]) => es.filter(e => e.state === 'pay').reduce((t, e) => t + e.amount, 0);
  const rows = [...by.values()].sort((a, b) => paid(b) - paid(a) || a[0].name.localeCompare(b[0].name));
  return <div className="pay-groups">{rows.map(es => {
    const n = (s: PayEntry['state']) => es.filter(e => e.state === s).length;
    return <details key={es[0].item}>
      <summary><Icon name="chevron" size={14} /><span className="pay-name">{es[0].name} <span className="muted">{es.length}</span></span>
        {n('wait') > 0 && <span className="tag status warn">{n('wait')} waiting</span>}{n('hold') > 0 && <span className="tag status warn">{n('hold')} on hold</span>}{n('unpaid') > 0 && <span className="tag status muted">{n('unpaid')} not paid</span>}
        <strong className="pay-amt">{n('pay') || n('track') + n('wait') + n('hold') < es.length ? money(paid(es)) : ''}</strong></summary>
      {es.map(e => <div className="pay-entry" key={e.id}>
        <div className="pay-line"><span><strong>{fmtDate(e.date)}</strong>{e.qty !== 1 && <span className="muted"> × {e.qty.toLocaleString()}</span>}{(e.person || e.ring) && <> {[e.person, e.ring].filter(Boolean).join(', ')}</>}</span>
          <span className="pay-amt">{e.state !== 'pay' && <span className={`tag status ${STATE[e.state].tone}`}>{STATE[e.state].text}</span>} {e.state === 'track' ? '' : money(e.amount)}</span></div>
        {e.reason && <div className="small muted">{e.reason}</div>}
        {e.note && <div className="small muted">{e.note.length > 160 ? e.note.slice(0, 160) + '…' : e.note}</div>}
        {e.ask && <div className="small"><strong>You asked:</strong> {e.ask}</div>}
        <div className="pay-acts"><button type="button" className="linkish small" aria-expanded={proof === e.id} aria-label={`Proof for ${e.name}, ${fmtDate(e.date)}`} onClick={() => setProof(proof === e.id ? 0 : e.id)}>Proof</button>{action(e)}</div>
        {proof === e.id && <Proof id={e.id} />}
      </div>)}
    </details>; })}</div>;
}

/** What each item pays, under the seat it belongs to */
function WhatPays({ items }: { items: PayItem[] }) {
  const groups = [...new Set(items.map(i => i.group))];
  if (!items.length) return <Card title="What pays"><p className="muted">No rates are set yet.</p></Card>;
  return <>{groups.map(g => <Card key={g} title={g || 'What pays'}>
    {items.filter(i => i.group === g).map(i => <div className="pay-rate" key={i.key}><span><strong>{i.name}</strong>
      <span className="small muted">{[i.auto ? 'Added for you' : '', i.limit && i.mode !== 'track' ? `Up to ${i.limit}` : ''].filter(Boolean).join('. ')}</span></span>
      <span className="pay-amt">{i.mode === 'track' ? 'Tracked only' : i.mode === 'off' ? 'Off now' : rateText(i)}{i.over > 0 && <span className="small muted">{i.over} past the limit</span>}</span></div>)}
  </Card>)}</>;
}

export function MonthPick({ month, months, onChange }: { month: string; months: string[]; onChange: (m: string) => void }) {
  return <Select value={month} aria-label="Month" onChange={e => onChange(e.target.value)}>
    {[...new Set([month, ...months])].sort().reverse().map(m => <option key={m} value={m}>{monthLabel(m)}</option>)}
  </Select>;
}

export function StatementLine({ m }: { m: PayMonth }) {
  const s = m.statement;
  if (s.status === 'approved') return <>Approved by {s.approvedBy}{m.testRun ? ' (test run)' : s.bill === 'made' ? ', sent for payment' : ''}</>;
  if (s.status === 'reviewed') return <>Reviewed by {s.reviewedBy}, waiting for approval</>;
  return <>{m.over ? 'Waiting for the office to review' : 'Month in progress'}</>;
}

/** What each item pays, how many were logged, and limits reached */
export function ItemsTable({ m }: { m: PayMonth }) {
  return (
    <Card title="What counts">
      {!m.items.length ? <p className="muted">No pay items are set up yet.</p> : (
        <div className="table-wrap"><table className="table">
          <thead><tr><th>Item</th><th>Pays</th><th>Limit</th><th className="right">Logged</th><th className="right">Paid</th><th className="right">Amount</th></tr></thead>
          <tbody>{m.items.map(i => (
            <tr key={i.key}>
              <td>{i.name}</td>
              <td>{i.mode === 'track' ? <span className="tag status info">Tracked only</span> : i.mode === 'off' ? <span className="tag status muted">Off now</span> : rateText(i)}</td>
              <td>{i.limit || <span className="muted">None</span>}{i.over > 0 && <> <span className="tag status warn">{i.over} past it</span></>}</td>
              <td className="num">{i.logged}</td><td className="num">{i.mode === 'track' ? '' : i.paid}</td><td className="num">{i.mode === 'track' ? '' : money(i.amount)}</td>
            </tr>))}</tbody>
        </table></div>)}
    </Card>
  );
}

const PROOF: Record<string, string> = { call: 'Call log', visit: 'Visit report', lead: 'Lead form', meeting: 'Attendance', office: 'Added by the office', cold: 'Call log', hours: 'Hours', claim: 'Sent to the office', auto: 'From Zoho and Zoho Books', assign: 'Lead given out', handoff: 'Hand-off call' };
export function EntryTable({ entries, action }: { entries: PayEntry[]; action?: (e: PayEntry) => React.ReactNode }) {
  const [open, setOpen] = useState(0);
  if (!entries.length) return <p className="muted">Nothing logged yet.</p>;
  return (
    <div className="table-wrap"><table className="table pay-entries">
      <thead><tr><th>Date</th><th>Item</th><th>Proof</th><th>Status</th><th className="right">Amount</th>{action && <th><span className="sr-only">Actions</span></th>}</tr></thead>
      <tbody>{entries.map(e => (<Fragment key={e.id}>
        <tr>
          <td className="nowrap">{fmtDate(e.date)}</td>
          <td><strong>{e.name}</strong>{e.qty !== 1 && <span className="muted"> × {e.qty.toLocaleString()}</span>}<div className="small muted">{[e.person, e.ring].filter(Boolean).join(', ')}</div></td>
          <td className="pay-proof"><button type="button" className="linkish" aria-expanded={open === e.id} aria-label={`Proof for ${e.name}, ${fmtDate(e.date)}`} onClick={() => setOpen(open === e.id ? 0 : e.id)}>{PROOF[e.proof] || e.proof}</button>{e.note && <div className="small muted">{e.note.length > 160 ? e.note.slice(0, 160) + '…' : e.note}</div>}</td>
          <td className="pay-proof"><span className={`tag status ${STATE[e.state].tone}`}>{STATE[e.state].text}</span>{e.reason && <div className="small muted">{e.reason}</div>}{e.ask && <div className="small"><strong>Asked:</strong> {e.ask}</div>}</td>
          <td className="num">{e.state === 'track' ? '' : money(e.amount)}</td>
          {action && <td className="num">{action(e)}</td>}
        </tr>
        {open === e.id && <tr><td colSpan={action ? 6 : 5}><Proof id={e.id} /></td></tr>}</Fragment>))}</tbody>
    </table></div>
  );
}

/** What an entry was paid on: the call note, visit report, payment or attendance itself */
function Proof({ id }: { id: number }) {
  const { data, error, reload } = useLoad(() => api<{ title: string; rows: { label: string; value: string }[]; links: { label: string; url: string }[] }>(`/hub/pay/entries/${id}/proof`), [id]);
  if (error) return <ErrorBox error={error} retry={reload} />;
  if (!data) return <Loading />;
  return <div className="proof"><strong>{data.title}</strong>
    {data.rows.length ? <dl>{data.rows.map((r, i) => <div key={i}><dt>{r.label}</dt><dd>{/^\d{4}-\d{2}-\d{2}$/.test(r.value) ? fmtDate(r.value) : r.value}</dd></div>)}</dl> : <p className="muted">Nothing more is recorded for this one.</p>}
    {data.links.length > 0 && <p className="pay-acts">{data.links.map(l => <a key={l.url} href={l.url} target="_blank" rel="noopener noreferrer">{l.label}</a>)}</p>}</div>;
}

const JOINED: [string, string][] = [['account', 'On someone else’s account'], ['phone', 'By phone'], ['shared', 'Sharing a screen'], ['zoom', 'On Zoom'], ['own', 'On my own account']];
/** In, whatever they joined with: the code read out in the meeting, or a request the office confirms */
function MeetingForm({ today, onSaved }: { today: string; onSaved: (text: string) => void }) {
  const [people, setPeople] = useState<{ id: string; name: string }[]>([]);
  const [f, setF] = useState<Record<string, string>>({ date: today, code: '', how: '', whose: '' });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const set = (k: string) => (e: { target: { value: string } }) => setF(x => ({ ...x, [k]: e.target.value }));
  useEffect(() => { api<{ people: { id: string; name: string }[] }>('/hub/pay/mine/meeting').then(r => setPeople(r.people)).catch(e => setProblem(e.message)); }, []);
  const withWho = f.how === 'account' || f.how === 'shared';
  return (
    <form className="logcall" onSubmit={async e => { e.preventDefault(); setBusy(true); setProblem('');
      try { const r = await api<{ counted: boolean }>('/hub/pay/mine/meeting', { method: 'POST', json: { ...f, whose: f.whose === 'other' ? '' : f.whose } }); onSaved(r.counted ? 'You are checked in to the rep meeting.' : 'Sent to the office to confirm.'); } catch (x) { setProblem((x as Error).message); setBusy(false); } }}>
      {problem && <div className="alert" role="alert">{problem}</div>}
      <div className="two">
        <label>Code read out in the meeting<input value={f.code} onChange={set('code')} inputMode="numeric" autoComplete="one-time-code" maxLength={7} placeholder="6 digits" /></label>
        {!f.code && <label>No code? Meeting date<DateField value={f.date} onChange={v => setF(x => ({ ...x, date: v }))} required aria-label="Meeting date" /></label>}
        <label>How did you join?<Select value={f.how} onChange={set('how')} required aria-label="How did you join"><option value="">Pick one</option>{JOINED.map(([k, t]) => <option key={k} value={k}>{t}</option>)}</Select></label>
        {withWho && <label>{f.how === 'account' ? 'Whose account?' : 'Who with?'}<Select value={f.whose} onChange={set('whose')} required={f.how === 'account'} aria-label={f.how === 'account' ? 'Whose account' : 'Who with'}><option value="">Pick a person</option>{people.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}<option value="other">Someone else</option></Select></label>}
        {withWho && f.whose === 'other' && <label>Their name<input value={f.whoseName || ''} onChange={set('whoseName')} required maxLength={80} /></label>}
      </div>
      <label>Anything the office should know?<input value={f.note || ''} onChange={set('note')} maxLength={300} /></label>
      <div className="row-end"><button className="btn primary" disabled={busy}>{busy ? 'Sending…' : f.code ? 'Check in' : 'Send to the office'}</button></div>
    </form>
  );
}

const OUTCOMES = ['Connected', 'No answer', 'Left voicemail', 'Rescheduled'];
const COLD = ['No answer', 'Not interested', 'Call back', 'Lead'];

/** One form for every item. Calls, visits and leads are saved through Rep Hub's
    own call log, visit report and lead form, so each is entered once. */
function LogForm({ item, today, entry, onSaved }: { item: PayItem; today: string; entry?: PayEntry; onSaved: (text: string) => void }) {
  const needRing = ['call', 'member', 'visit'].includes(item.how);
  const [rings, setRings] = useState<RingRow[] | null>(null);
  const [members, setMembers] = useState<MemberRow[] | null>(null);
  const [f, setF] = useState<Record<string, string>>(entry
    ? { date: entry.date, qty: String(entry.qty), person: entry.person, outcome: entry.outcome, note: entry.note, miles: entry.miles ? String(entry.miles) : '' }
    : { date: today, outcome: item.how === 'cold' ? '' : 'Connected' });
  const [asked, setAsked] = useState<{ id: number; date: string; name: string }[]>([]);
  const [agreed, setAgreed] = useState(false);
  const [regions, setRegions] = useState<{ id: string; name: string }[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const ref = useRef(newRef());          // one save is one entry, however often it is sent
  const set = (k: string) => (e: { target: { value: string } }) => setF(x => ({ ...x, [k]: e.target.value }));
  useEffect(() => {
    if (needRing) api<RingRow[]>('/rings').then(r => { setRings(r); if (r.length === 1) setF(x => ({ ...x, ringId: r[0].id })); }).catch(e => setProblem(e.message));
    if (item.how === 'lead') api<{ id: string; name: string }[]>('/pending/regions').then(setRegions).catch(e => setProblem(e.message));
    if (item.how === 'member') api<MemberRow[]>('/members').then(setMembers).catch(e => setProblem(e.message));
    if (item.how === 'hours' && !entry) api<{ id: number; date: string; name: string }[]>('/hub/pay/mine/events').then(setAsked).catch(() => {});
  }, [item.how, needRing, entry]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true); setProblem('');
    try {
      if (item.how === 'call' || item.how === 'member') {
        await api('/activities', { method: 'POST', json: { type: item.how === 'call' ? 'Facilitator Call' : 'Member Call', ringId: f.ringId, date: f.date, outcome: f.outcome, notes: f.note,
          memberId: item.how === 'member' ? f.memberId : undefined, memberName: members?.find(m => m.id === f.memberId)?.name, clientRef: ref.current } });
      } else if (item.how === 'visit') {
        await api('/visits/report', { method: 'POST', json: { ringId: f.ringId, date: f.date, attendance: f.attendance, went: f.note, concerns: f.concerns, followUp: f.followUp, miles: f.miles || undefined } });
      } else if (item.how === 'lead') {
        const send = (confirmDuplicate: boolean) => api('/pending/lead', { method: 'POST', json: { confirmDuplicate, firstName: f.firstName, lastName: f.lastName, company: f.company, phone: f.phone, email: f.email, city: f.city, state: f.state, regionId: f.regionId, source: 'Other', notes: f.note, permission: agreed } });
        try { await send(false); } catch (x) {
          const text = (x as Error).message;
          if (!/is already a (lead|member) in Zoho/.test(text) || !window.confirm(`${text}\n\nSend it anyway? The office will see that it may be a duplicate.`)) throw x;
          await send(true);
        }
      } else {
        await api('/hub/pay/mine/entries' + (entry ? `/${entry.id}` : ''), { method: entry ? 'PUT' : 'POST', json: { item: item.key, date: f.date, qty: f.qty, person: f.person, outcome: f.outcome, note: f.note, miles: f.miles, ...(entry ? {} : { clientRef: ref.current }) } });
      }
      onSaved(`${item.name} saved.${['lead', 'hours', 'office'].includes(item.how) ? ' The office will confirm it.' : ''}`);
    } catch (x) { setProblem((x as Error).message); setBusy(false); }
  }
  const inRing = (members || []).filter(m => !f.ringId || !m.ringIds || m.ringIds.includes(f.ringId));
  return (
    <form className="logcall" onSubmit={save}>
      <h3>{item.name} <span className="muted small">{item.mode === 'track' ? 'tracked only, not paid' : rateText(item)}{item.limit && item.mode !== 'track' ? `, up to ${item.limit}` : ''}</span></h3>
      {problem && <div className="alert" role="alert">{problem}</div>}
      {asked.length > 0 && <label>Event you were asked to work<Select value="" aria-label="Event you were asked to work" onChange={e => { const x = asked.find(a => String(a.id) === e.target.value); if (x) setF(v => ({ ...v, date: x.date, note: x.name })); }}>
        <option value="">Another event</option>{asked.map(a => <option key={a.id} value={a.id}>{a.name}, {fmtDate(a.date)}</option>)}</Select></label>}
      <div className="two">
        {item.how !== 'lead' && <label>Date<DateField value={f.date} onChange={v => setF(x => ({ ...x, date: v }))} required aria-label="Date" /></label>}
        {needRing && <label>Growth Ring<Select value={f.ringId || ''} onChange={e => setF(x => ({ ...x, ringId: e.target.value, memberId: '' }))} required aria-label="Growth Ring">
          <option value="">{rings ? 'Pick a ring' : 'Loading your rings…'}</option>{(rings || []).map(r => <option key={r.id} value={r.id}>{r.name}</option>)}</Select></label>}
        {item.how === 'member' && <label>Member<Select value={f.memberId || ''} onChange={set('memberId')} required aria-label="Member">
          <option value="">{members ? 'Pick a member' : 'Loading members…'}</option>{inRing.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}</Select></label>}
        {(item.how === 'call' || item.how === 'member') && <label>How did it go?<Select value={f.outcome} onChange={set('outcome')} aria-label="Outcome">{OUTCOMES.map(o => <option key={o}>{o}</option>)}</Select></label>}
        {item.how === 'cold' && <><label>Business<input value={f.person || ''} onChange={set('person')} required maxLength={200} /></label>
          <label>How did it go?<Select value={f.outcome} onChange={set('outcome')} required aria-label="Outcome"><option value="">Pick one</option>{COLD.map(o => <option key={o}>{o}</option>)}</Select></label></>}
        {item.how === 'visit' && <label>Who was there?<input value={f.attendance || ''} onChange={set('attendance')} /></label>}
        {item.how === 'hours' && <label>Hours<input type="number" min="0.25" max="24" step="0.25" value={f.qty || ''} onChange={set('qty')} required /></label>}
        {(item.how === 'hours' || item.how === 'visit') && <label>Miles you drove, there and back<input type="number" min="0" max="5000" step="0.1" value={f.miles || ''} onChange={set('miles')} /></label>}
        {item.how === 'office' && <><label>Who is it for?<input value={f.person || ''} onChange={set('person')} maxLength={200} /></label>
          <label>{item.unit === 'percent' ? 'Dues it is worked out on ($)' : 'How many'}<input type="number" min="0" step={item.unit === 'percent' ? '0.01' : '1'} value={f.qty ?? (item.unit === 'percent' ? '' : '1')} onChange={set('qty')} required /></label></>}
        {item.how === 'lead' && <>
          <label>First name<input value={f.firstName || ''} onChange={set('firstName')} /></label><label>Last name<input value={f.lastName || ''} onChange={set('lastName')} required /></label>
          <label>Business<input value={f.company || ''} onChange={set('company')} required /></label><label>Phone<input type="tel" value={f.phone || ''} onChange={set('phone')} /></label>
          <label>Email<input type="email" value={f.email || ''} onChange={set('email')} /></label><label>Town<input value={f.city || ''} onChange={set('city')} /></label>
          <label>State<input value={f.state || ''} onChange={set('state')} maxLength={20} /></label>
          <label>Region<Select value={f.regionId || ''} onChange={set('regionId')} required aria-label="Region"><option value="">{regions ? 'Pick a region' : 'Loading regions…'}</option>{(regions || []).map(r => <option key={r.id} value={r.id}>{r.name}</option>)}<option value="none">None of these</option></Select></label></>}
      </div>
      <label>{item.how === 'hours' ? 'Which event, and what did you do?' : item.how === 'visit' ? 'How did it go?' : item.how === 'office' ? 'What is it for?' : 'Notes'}
        <textarea rows={3} value={f.note || ''} onChange={set('note')} required={!['cold', 'lead'].includes(item.how)} /></label>
      {item.how === 'visit' && <div className="two"><label>Any concerns?<input value={f.concerns || ''} onChange={set('concerns')} /></label><label>Follow-up<input value={f.followUp || ''} onChange={set('followUp')} /></label></div>}
      {item.how === 'lead' && <label className="check"><input type="checkbox" checked={agreed} onChange={e => setAgreed(e.target.checked)} /> They agreed that Symbiz may contact them</label>}
      <div className="row-end"><button className="btn primary" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button></div>
    </form>
  );
}
