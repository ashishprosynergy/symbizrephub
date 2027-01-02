import { useEffect, useState } from 'react';
import { api } from '../api';
import { DateField } from '../datepick';
import { Card, ErrorBox, Loading, Picker, Select, fmtDate, useLoad } from '../ui';
import { money, useSave } from './types';

interface Opt { id: string; name: string }
interface Credit { id: number; contactId: string | null; member: string; signedOn: string; signerId: string | null; leadRepId: string | null; regionId: string | null; manager: string; linked: boolean; checkedBy: string }
interface Newcomer { id: string; name: string; ring: string; joined: string; day60: string; day90: string; call48: string | null; call30: string | null; call60: string | null; meeting1: string | null; meeting2: string | null; placed: string | null; done90: boolean }
interface ChecksData {
  run: { at: string; steps: { name: string; ok: boolean; text: string }[] } | null;
  dues: { ref: string; kind: string; invoice: string; customer: string; contactId: string | null; date: string; amount: number; why: string }[];
  credits: Credit[]; missing: { contactId: string; name: string; startOn: string; ring: string; regionId: string | null }[]; members: Opt[]; newcomers: Newcomer[];
  rings: { id: string; name: string; launchedOn: string; day90: string; checkedOn: string | null; paying: number | null; need: number }[];
  regions: Opt[]; managers: { id: number; regionId: string; region: string; userId: string; name: string; from: string; to: string | null; isNew?: boolean }[];
  events: { id: number; date: string; name: string; people: string[] }[];
  waitingTrips: { id: number; who: string; date: string; amount: number; miles: number; what: string; self: boolean }[];
  handoffs: { id: number; member: string; rep: string; reason: string; atRisk: boolean; mdrId: string | null; mdr: string; on: string }[];
  candidates: { id: number; name: string; stage: string; recruiterId: string | null; recruiter: string; handoffId: number | null; accountId: string | null; account: string; startedOn: string | null; okBy: string }[];
  people: { userId: string; name: string }[];
}
type Put = (path: string, json?: unknown, method?: string) => Promise<boolean>;

/** What Rep Hub worked out from Zoho and Zoho Books, and the few things a person has to settle */
export function Checks({ onPlan, toSetUp, today }: { toSetUp: () => void; onPlan: { userId: string; name: string }[]; today: string }) {
  const { data: d, error, reload } = useLoad(() => api<ChecksData>('/hub/pay/checks'), []);
  const { working, save, alert } = useSave();
  const [said, setSaid] = useState('');
  // While Zoho is being read: look every 10 seconds, for up to 10 minutes, until there is a newer reading
  const [reading, setReading] = useState<{ was: string; since: number } | null>(null);
  const at = d?.run?.at || '';
  useEffect(() => {
    if (!reading) return;
    if (at && at !== reading.was) { setReading(null); setSaid('Done. This page is up to date.'); return; }
    const t = window.setInterval(() => {
      if (Date.now() - reading.since > 600000) { setReading(null); setSaid('The reading did not finish. Try again in a few minutes.'); } else reload();
    }, 10000);
    return () => window.clearInterval(t);
  }, [reading, at]);
  if (error && !d) return <ErrorBox error={error} retry={reload} />;
  if (!d) return <Loading />;
  const put: Put = async (path, json, method = 'PUT') => {
    setSaid('');
    const ok = await save(async () => { const r = await api<{ warning?: string } | null>('/hub/pay' + path, { method, json: json ?? {} }); if (r?.warning) setSaid(r.warning); });
    if (ok) reload();
    return ok;
  };
  const people = d.people.map(p => ({ value: p.userId, label: p.name })), members = d.members.map(m => ({ value: m.id, label: m.name }));
  const failed = (d.run?.steps || []).filter(s => !s.ok);
  const runNow = async () => { setSaid(''); let started = false;
    if (await save(async () => { started = !!(await api<{ started: boolean }>('/hub/pay/run', { method: 'POST', json: {} })).started; })) { if (started) setReading({ was: at, since: Date.now() }); else setSaid('Done.'); reload(); } };
  return (
    <>
      {alert}{said && <div className="note" role="status">{said}</div>}
      <Card title="From Zoho and Zoho Books" action={<button className="btn small" disabled={working || !!reading || !onPlan.length} onClick={runNow}>{working || reading ? 'Reading…' : 'Read them now'}</button>}>
        {!onPlan.length && <div className="note">Nobody is on the pay plan yet, so nothing is read from Zoho. <button type="button" className="linkish" onClick={toSetUp}>Add a person in Set-up</button> first.</div>}
        {reading && <p role="status">Reading Zoho and Zoho Books. It takes a few minutes, and this page updates by itself.</p>}
        <p className="muted">{d.run ? `Last read ${new Date(d.run.at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}.` : 'Not read yet.'} It happens every night.</p>
        {failed.map(s => <div className="alert" key={s.name}>{s.name}: {s.text}</div>)}
      </Card>

      <Card title={`Payments to check (${d.dues.length})`}>
        <p className="small muted">Money received that could not be matched to a membership for certain. Nobody is paid on it until you say what it is.</p>
        {d.dues.length > 0 && <div className="table-wrap"><table className="table"><thead><tr><th>Payment</th><th className="right">Amount</th><th>Why</th><th>Member</th><th /></tr></thead>
          <tbody>{d.dues.map(x => <Due key={x.ref} x={x} members={members} put={put} off={working} />)}</tbody></table></div>}
      </Card>

      {d.waitingTrips.length > 0 && <Card title="Trips marked approved in advance">
        {d.waitingTrips.map(t => <div className="setting" key={t.id}><span><strong>{t.who}</strong>, {fmtDate(t.date)}<br /><span className="small muted">{t.miles} miles, {money(t.amount)}. {t.what}</span></span>
          {t.self ? <span className="small muted">Someone else has to decide yours</span> : <span className="pay-acts"><button className="btn small" disabled={working} onClick={() => put(`/trips/${t.id}`, { ok: true }, 'POST')}>It was approved</button>
            <button className="btn small ghost" disabled={working} onClick={() => { const note = window.prompt(`Why not? ${t.who} will see it.`); if (note?.trim()) put(`/trips/${t.id}`, { ok: false, note }, 'POST'); }}>It was not</button></span>}</div>)}
      </Card>}

      <Card title="Who signed each new member">
        <p className="small muted">The people here share the first year's dues. Leave a name empty if nobody on the plan is owed it.</p>
        {d.missing.length > 0 && <><h3>Nobody credited yet ({d.missing.length})</h3><CreditTable rows={d.missing.map(m => ({ id: 0, contactId: m.contactId, member: m.name, signedOn: m.startOn, signerId: null, leadRepId: null, regionId: m.regionId, manager: '', linked: true, checkedBy: '' }))} d={d} people={people} put={put} off={working} /></>}
        {d.credits.length > 0 && <><h3>Credited</h3><CreditTable rows={d.credits} d={d} people={people} put={put} off={working} /></>}
        {!d.missing.length && !d.credits.length && <p className="muted">No new members yet.</p>}
      </Card>

      <Card title="New members' first 90 days">
        <p className="small muted">Dates come from the call log and ring attendance. The 48-hour call is one logged by the second day after they joined. Fill in a date that was missed there.</p>
        {!d.newcomers.length ? <p className="muted">None yet.</p> : <div className="table-wrap"><table className="table"><thead><tr><th>Member</th><th>48-hour call</th><th>30-day call</th><th>60-day call</th><th>First meeting</th><th>Second meeting</th></tr></thead>
          <tbody>{d.newcomers.map(n => <tr key={n.id}><td><strong>{n.name}</strong><div className="small muted">{n.ring || 'No ring yet'}. Joined {fmtDate(n.joined)}, day 90 is {fmtDate(n.day90)}</div>
            {n.done90 ? <span className="tag status good">90 days done</span> : n.placed ? <span className="tag status info">Placed</span> : null}</td>
            {(['call48', 'call30', 'call60', 'meeting1', 'meeting2'] as const).map(k => <td key={k}><DayCell value={n[k]} label={`${n.name}: ${k}`} off={working} onSave={v => put(`/newcomers/${n.id}`, { [k]: v })} /></td>)}</tr>)}</tbody></table></div>}
      </Card>

      {d.rings.length > 0 && <Card title="New rings"><div className="table-wrap"><table className="table"><thead><tr><th>Ring</th><th>Started</th><th>Checked on day 90</th></tr></thead>
        <tbody>{d.rings.map(x => <tr key={x.id}><td>{x.name}</td><td><DayCell value={x.launchedOn} label={`${x.name} started`} off={working} onSave={v => v ? put(`/rings/${x.id}`, { launchedOn: v }) : Promise.resolve(false)} /></td>
          <td>{x.checkedOn ? <><span className={`tag status ${(x.paying || 0) >= x.need ? 'good' : 'muted'}`}>{x.paying} paying</span> <span className="small muted">{x.need} needed</span></> : <span className="muted">{fmtDate(x.day90)}</span>}</td></tr>)}</tbody></table></div></Card>}

      <Regions d={d} people={people} put={put} off={working} today={today} />
      <Events d={d} onPlan={onPlan} put={put} off={working} today={today} />

      <Card title="Hand-offs to Member Development">
        {!d.handoffs.length ? <p className="muted">None yet.</p> : <div className="table-wrap"><table className="table"><thead><tr><th>Member</th><th>Handed over by</th><th>Called by</th><th>At risk of leaving</th></tr></thead>
          <tbody>{d.handoffs.map(h => <tr key={h.id}><td><strong>{h.member}</strong><div className="small muted">{fmtDate(h.on)}. {h.reason}</div></td><td>{h.rep}</td>
            <td><Picker value={h.mdrId || ''} label={`Who called ${h.member}`} placeholder="Nobody yet" options={people} onChange={v => put(`/handoffs/${h.id}`, { mdrId: v || null })} /></td>
            <td><input type="checkbox" style={{ width: 18, height: 18 }} checked={h.atRisk} disabled={working} aria-label={`${h.member} is at risk of leaving`} onChange={e => put(`/handoffs/${h.id}`, { atRisk: e.target.checked })} /></td></tr>)}</tbody></table></div>}
      </Card>

      <Card title="Reps being recruited">
        <p className="small muted">From Rep candidates. A recruit counts after 90 active days, if their pay was approved in advance.</p>
        {!d.candidates.length ? <p className="muted">None yet.</p> : d.candidates.map(c => <div className="logcall" key={c.id}><h3>{c.name} <span className="small muted">{c.stage}</span></h3><div className="two">
          <label>Recruited by<Picker value={c.recruiterId || ''} label="Recruited by" placeholder="Nobody" options={people} onChange={v => put(`/candidates/${c.id}`, { recruiterId: v || null })} /></label>
          <label>Their Rep Hub account<Picker value={c.accountId || ''} label="Their account" placeholder="Not yet" options={people} onChange={v => put(`/candidates/${c.id}`, { accountId: v || null })} /></label>
          <div>Started as a rep<br /><DayCell value={c.startedOn} label="Started as a rep" off={working} onSave={v => put(`/candidates/${c.id}`, { startedOn: v || null })} /></div>
          <label>Came from a hand-off<Picker value={c.handoffId ? String(c.handoffId) : ''} label="Came from a hand-off" placeholder="No" options={d.handoffs.map(h => ({ value: String(h.id), label: `${h.member}, from ${h.rep}` }))} onChange={v => put(`/candidates/${c.id}`, { handoffId: v || null })} /></label></div>
          <label className="check"><input type="checkbox" checked={!!c.okBy} disabled={working} onChange={e => put(`/candidates/${c.id}`, { bonusOk: e.target.checked })} /> Recruiting pay approved in advance{c.okBy && ` by ${c.okBy}`}</label></div>)}
      </Card>
    </>
  );
}

/** A date that saves when it is changed */
function DayCell({ value, label, onSave, off }: { value: string | null; label: string; onSave: (v: string) => Promise<boolean>; off: boolean }) {
  const [edit, setEdit] = useState(false);
  if (!edit) return <button type="button" className="linkish small nowrap" disabled={off} aria-label={`${label}: ${value ? fmtDate(value) : 'no date'}`} onClick={() => setEdit(true)}>{value ? fmtDate(value) : 'Add'}</button>;
  return <DateField value={value || ''} aria-label={label} onChange={async v => { setEdit(false); if (v !== (value || '')) await onSave(v); }} />;
}

function Due({ x, members, put, off }: { x: ChecksData['dues'][number]; members: { value: string; label: string }[]; put: Put; off: boolean }) {
  const [who, setWho] = useState(x.contactId || '');
  return <tr><td><strong>{x.customer || 'No name'}</strong><div className="small muted">{fmtDate(x.date)}{x.invoice && `, ${x.invoice}`}</div></td><td className="num">{money(x.amount)}</td><td className="small muted pay-proof">{x.why}</td>
    <td><Picker value={who} label="Member" placeholder="Pick the member" options={members} onChange={setWho} /></td>
    <td className="num"><span className="pay-acts"><button className="linkish small" disabled={off || !who} onClick={() => put('/dues', { ref: x.ref, dues: true, contactId: who })}>It is their dues</button>
      <button className="linkish small" disabled={off} onClick={() => put('/dues', { ref: x.ref, dues: false })}>Not dues</button></span></td></tr>;
}

function CreditTable({ rows, d, people, put, off }: { rows: Credit[]; d: ChecksData; people: { value: string; label: string }[]; put: Put; off: boolean }) {
  return <div className="table-wrap"><table className="table"><thead><tr><th>Member</th><th>Signed by</th><th>Lead came from</th><th>Region</th><th /></tr></thead>
    <tbody>{rows.map(c => <CreditRow key={`${c.id}|${c.contactId}|${c.signerId}|${c.leadRepId}|${c.regionId}`} c={c} d={d} people={people} put={put} off={off} />)}</tbody></table></div>;
}
function CreditRow({ c, d, people, put, off }: { c: Credit; d: ChecksData; people: { value: string; label: string }[]; put: Put; off: boolean }) {
  const [f, setF] = useState({ signerId: c.signerId || '', leadRepId: c.leadRepId || '', regionId: c.regionId || '' });
  const same = f.signerId === (c.signerId || '') && f.leadRepId === (c.leadRepId || '') && f.regionId === (c.regionId || '');
  return <tr><td><strong>{c.member}</strong><div className="small muted">Joined {fmtDate(c.signedOn)}{c.linked ? '' : '. Not found in Zoho yet'}{c.checkedBy && `. Checked by ${c.checkedBy}`}</div></td>
    <td><Picker value={f.signerId} label="Signed by" placeholder="Nobody" options={people} onChange={v => setF(x => ({ ...x, signerId: v }))} /></td>
    <td><Picker value={f.leadRepId} label="Lead came from" placeholder="Nobody else" options={people} onChange={v => setF(x => ({ ...x, leadRepId: v }))} /></td>
    <td><Picker value={f.regionId} label="Region" placeholder="None" options={d.regions.map(r => ({ value: r.id, label: r.name }))} onChange={v => setF(x => ({ ...x, regionId: v }))} />{c.manager && <div className="small muted">{c.manager}</div>}</td>
    <td className="num"><button className="btn small" disabled={off || (same && c.id > 0)} onClick={() => put(`/credits/${c.id}`, { ...f, contactId: c.contactId, signedOn: c.signedOn })}>Save</button></td></tr>;
}

function Regions({ d, people, put, off, today }: { d: ChecksData; people: { value: string; label: string }[]; put: Put; off: boolean; today: string }) {
  const [f, setF] = useState({ regionId: '', userId: '', from: today, isNew: false });
  return <Card title="Regional managers">
    {d.managers.length > 0 && <div className="table-wrap"><table className="table"><thead><tr><th>Region</th><th>Manager</th><th>From</th><th>To</th></tr></thead>
      <tbody>{d.managers.map(m => <tr key={m.id}><td>{m.region}</td><td>{m.name}{m.isNew && <> <span className="tag status info">New region</span></>}</td><td>{fmtDate(m.from)}</td><td>{m.to ? fmtDate(m.to) : ''}</td></tr>)}</tbody></table></div>}
    <form className="logcall" onSubmit={async e => { e.preventDefault(); if (await put('/regions', { ...f, region: d.regions.find(r => r.id === f.regionId)?.name }, 'POST')) setF({ regionId: '', userId: '', from: today, isNew: false }); }}>
      <h3>Set a manager</h3><div className="two">
        <label>Region<Select value={f.regionId} required aria-label="Region" onChange={e => setF(x => ({ ...x, regionId: e.target.value }))}><option value="">Pick one</option>{d.regions.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}</Select></label>
        <label>Manager<Picker value={f.userId} label="Manager" placeholder="Nobody from this date" options={people} onChange={v => setF(x => ({ ...x, userId: v }))} /></label>
        <label>From<DateField value={f.from} required aria-label="From" onChange={v => setF(x => ({ ...x, from: v }))} /></label></div>
      <label className="check"><input type="checkbox" checked={f.isNew} onChange={e => setF(x => ({ ...x, isNew: e.target.checked }))} /> A new region they are starting up</label>
      <div className="row-end"><button className="btn" disabled={off || !f.regionId}>Save</button></div></form>
  </Card>;
}

function Events({ d, onPlan, put, off, today }: { d: ChecksData; onPlan: { userId: string; name: string }[]; put: Put; off: boolean; today: string }) {
  const [f, setF] = useState<{ name: string; date: string; userIds: string[] }>({ name: '', date: today, userIds: [] });
  return <Card title="Shows and events people are asked to work">
    {d.events.map(e => <div className="setting" key={e.id}><span><strong>{e.name}</strong>, {fmtDate(e.date)}<br /><span className="small muted">{e.people.join(', ')}</span></span>
      <button className="linkish small" disabled={off} onClick={() => { if (window.confirm(`Take ${e.name} off the list?`)) put(`/events/${e.id}`, undefined, 'DELETE'); }}>Remove</button></div>)}
    <form className="logcall" onSubmit={async e => { e.preventDefault(); if (await put('/events', f, 'POST')) setF({ name: '', date: today, userIds: [] }); }}>
      <h3>Ask people to work one</h3><div className="two"><label>Event<input value={f.name} required maxLength={160} onChange={e => setF(x => ({ ...x, name: e.target.value }))} /></label>
        <label>Date<DateField value={f.date} required aria-label="Event date" onChange={v => setF(x => ({ ...x, date: v }))} /></label></div>
      <div className="pay-log">{onPlan.map(p => { const on = f.userIds.includes(p.userId); return <button type="button" key={p.userId} className={`chip${on ? ' on' : ''}`} aria-pressed={on}
        onClick={() => setF(x => ({ ...x, userIds: on ? x.userIds.filter(i => i !== p.userId) : [...x.userIds, p.userId] }))}>{p.name}</button>; })}</div>
      <div className="row-end"><button className="btn" disabled={off || !f.userIds.length}>Ask them</button></div></form>
  </Card>;
}
