/* The Sales tabs Mel asked for on 1 Dec ("Sales Hub should have the same
   features as the Rep Hub"), each made to fit Sales' work:
   Rep manager, Approvals, Calendar, Summits, Members, Rings, Visits, Coverage. */
import { useMemo, useState } from 'react';
import { MonthCalendar, type CalEntry, type CalKind } from '../calendar';
import { api, type InactiveMember, type Lead, type Meeting, type SalesCall, type SalesEvent } from '../api';
import { Card, ErrorBox, fmtDate, Icon, Loading, Picker, Select, Stat, useLoad, usePages } from '../ui';
import { go } from '../router';
import { areaFilter, download, toCsv, useLeads, useRings, useTeam, weekStart } from './data';
import { LeadPanel } from './Leads';

const todayIso = () => new Date().toLocaleDateString('en-CA');
const addDaysIso = (d: string, n: number) => { const x = new Date(d + 'T12:00:00'); x.setDate(x.getDate() + n); return x.toLocaleDateString('en-CA'); };
const where = (city: string, state: string) => [city, state].filter(Boolean).join(', ');

function Head({ title, sub, onRefresh, busy, extra }: { title: string; sub: string; onRefresh?: () => void; busy?: boolean; extra?: React.ReactNode }) {
  return (
    <div className="page-head">
      <div><h1>{title}</h1><p className="muted">{sub}</p></div>
      <div className="nowrap">{extra}{onRefresh && <button className="btn" onClick={onRefresh} disabled={busy}><Icon name="refresh" size={16} /> Refresh</button>}</div>
    </div>
  );
}

/* ── Rep manager: each person's week ── */
export function RepManager() {
  const team = useTeam();
  const leads = useLeads();
  const calls = useLoad(() => api<{ calls: SalesCall[]; own: boolean }>('/hub/sales/calls?days=35'));
  if (!team) return <div className="page"><Loading /></div>;
  const wk = weekStart(), d30 = Date.now() - 30 * 86400e3, today = todayIso();
  const own = calls.data?.own;
  const people = team.people.filter(p => !own || p.userId === team.myId);
  const rows = people.map(p => {
    const inArea = areaFilter(team, p.userId);
    const mine = (leads.data?.leads || []).filter(inArea);
    const c = (calls.data?.calls || []).filter(x => x.userId === p.userId);
    return { p, leads: mine.length, overdue: mine.filter(l => l.followUp && l.followUp < today).length,
      week: c.filter(x => new Date(x.at) >= wk).length, month: c.filter(x => +new Date(x.at) >= d30).length, last: c[0]?.at || null };
  });
  return (
    <div className="page">
      <Head title="Rep manager" sub={own ? 'Your week: calls against the quota, your leads and follow-ups.' : "Each person's week: calls against the quota, their leads and overdue follow-ups."}
        onRefresh={() => { calls.reload(); leads.reload(); }} busy={calls.busy || leads.busy} />
      {(calls.error || leads.error) && <ErrorBox error={calls.error || leads.error} />}
      <Card>
        {!calls.data || !leads.data ? <Loading /> : (
          <div className="table-wrap">
            <table className="table hover">
              <thead><tr><th>Name</th><th>Area</th><th className="right">Calls this week</th><th className="right">Last 30 days</th>
                <th className="right">Leads</th><th className="right">Follow-ups overdue</th><th>Last call</th></tr></thead>
              <tbody>
                {rows.map(r => (
                  <tr key={r.p.userId} onClick={() => go(`/sales/visits?who=${encodeURIComponent(r.p.userId)}`)} title="See their calls">
                    <td><strong>{r.p.name}</strong>{r.p.role === 'owner' && <span className="muted"> (owner)</span>}</td>
                    <td>{r.p.states.length ? r.p.states.join(', ') : <span className="muted">Not set</span>}</td>
                    <td className="right"><span className={r.week < team.settings.quota ? 'over' : ''}>{r.week}</span> / {team.settings.quota}</td>
                    <td className="right">{r.month}</td>
                    <td className="right">{r.leads}</td>
                    <td className="right">{r.overdue ? <span className="over">{r.overdue}</span> : 0}</td>
                    <td>{r.last ? fmtDate(r.last) : <span className="muted">None yet</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="tiny muted">Calls counted are those logged in the hub. A person's leads are those in their area plus any given to them on Approvals. Under quota and overdue show in red with the number.</p>
      </Card>
    </div>
  );
}

/* ── Approvals: new leads nobody has yet ── */
export function Approvals() {
  const team = useTeam();
  const leads = useLeads();
  const [show, setShow] = useState<'waiting' | 'new'>('waiting');
  const [open, setOpen] = useState<Lead | null>(null);
  const [problem, setProblem] = useState('');
  const canGive = !!team && ['admin', 'manager'].includes(team.myRole);
  const covered = useMemo(() => new Set((team?.people || []).flatMap(p => p.states)), [team]);
  const all = leads.data?.leads || [];
  const statuses = useMemo(() => [...new Set(all.map(l => l.status).filter(Boolean))].sort(), [all]);
  const nobody = (l: Lead) => !l.assignedTo && !l.salesRepId && !(l.state && covered.has(l.state));
  const since = addDaysIso(todayIso(), -30);
  const list = all.filter(l => show === 'waiting' ? nobody(l) : (l.since || '') >= since);
  const name = (id: string | null | undefined) => team?.people.find(p => p.userId === id)?.name || '';
  const { shown, pager } = usePages(list, 25, show);
  async function give(l: Lead, userId: string) {
    setProblem('');
    try { await api(`/hub/sales/leads/${l.id}/assign`, { method: 'PUT', json: { userId } }); leads.reload(); }
    catch (e) { setProblem((e as Error).message); }
  }
  return (
    <div className="page">
      <Head title="Approvals" sub="New leads that nobody has yet: no sales rep in Zoho, not given to anyone here, and no one covers their state."
        onRefresh={leads.reload} busy={leads.busy}
        extra={<span className="seg" style={{ marginRight: 8 }}>
          <button className={show === 'waiting' ? 'on' : ''} onClick={() => setShow('waiting')}>Waiting{leads.data ? ` (${all.filter(nobody).length})` : ''}</button>
          <button className={show === 'new' ? 'on' : ''} onClick={() => setShow('new')}>New in 30 days</button></span>} />
      {(leads.error || problem) && <ErrorBox error={leads.error || problem} />}
      <Card>
        {!leads.data || !team ? <Loading /> : !list.length ? <p className="muted">{show === 'waiting' ? 'Every lead has someone.' : 'No new leads in the last 30 days.'}</p> : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Lead</th><th>Where</th><th>Source</th><th>Since</th><th>Who has it</th></tr></thead>
              <tbody>
                {shown.map(l => (
                  <tr key={l.id}>
                    <td><button className="linkish" onClick={() => setOpen(l)}><strong>{l.name}</strong></button>{l.business && <div className="tiny muted">{l.business}</div>}</td>
                    <td>{where(l.city, l.state) || <span className="muted">No address</span>}</td>
                    <td>{l.source || <span className="muted">–</span>}</td>
                    <td className="nowrap">{fmtDate(l.since)}</td>
                    <td>{canGive
                      ? <Picker value={l.assignedTo || ''} onChange={v => give(l, v)} label={`Give ${l.name} to`}
                          placeholder={l.salesRep ? `Zoho: ${l.salesRep}` : l.state && covered.has(l.state) ? `Area: ${l.state}` : 'Nobody yet'}
                          options={team.people.map(p => ({ value: p.userId, label: p.name }))} />
                      : name(l.assignedTo) || l.salesRep || (l.state && covered.has(l.state) ? `Area: ${l.state}` : <span className="muted">Nobody yet</span>)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {pager}
        <p className="tiny muted">{canGive ? 'Giving a lead to someone puts it in their area here; Zoho is not changed.' : 'Managers and admins give leads out.'}</p>
      </Card>
      {open && <LeadPanel lead={open} statuses={statuses} onClose={() => setOpen(null)} onLogged={leads.reload} />}
    </div>
  );
}

/* ── Calendar: events, your follow-ups, calls, meetings ── */
const SALES_KINDS: CalKind[] = [{ key: 'event', label: 'Events' }, { key: 'summit', label: 'Summits' }, { key: 'meeting', label: 'Meetings' },
  { key: 'follow', label: 'Follow-ups' }, { key: 'call', label: 'Calls' }];
export function Calendar() {
  const team = useTeam();
  const leads = useLeads();
  const events = useLoad(() => api<{ events: SalesEvent[] }>('/hub/sales/events'));
  const calls = useLoad(() => api<{ calls: SalesCall[] }>('/hub/sales/calls?days=120'));
  const meetings = useLoad(() => api<{ meetings: Meeting[] }>(`/hub/ws/sales/meetings?from=${addDaysIso(todayIso(), -180)}&to=${addDaysIso(todayIso(), 365)}`));
  const [open, setOpen] = useState<Lead | null>(null);
  const today = todayIso();
  const entries = useMemo(() => {
    const out: CalEntry[] = [];
    for (const e of events.data?.events || []) out.push({ date: e.date, time: e.time, kind: /summit/i.test(e.type) ? 'summit' : 'event', text: e.title,
      sub: [e.format === 'Virtual' ? 'Virtual' : where(e.city, e.state), e.registered != null ? `${e.registered} registered` : ''].filter(Boolean).join(' · ') });
    if (team) {
      const mine = areaFilter(team, 'mine');
      for (const l of (leads.data?.leads || []).filter(mine)) if (l.followUp) out.push({ date: l.followUp, kind: 'follow', text: `Follow up: ${l.name}`, sub: where(l.city, l.state), onOpen: () => setOpen(l) });
    }
    for (const m of meetings.data?.meetings || []) out.push({ date: new Date(m.startsAt).toLocaleDateString('en-CA'),
      time: new Date(m.startsAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }), kind: 'meeting', text: m.title, sub: `${m.minutes} min`, link: m.link });
    for (const c of calls.data?.calls || []) if (!team || c.userId === team.myId) out.push({ date: new Date(c.at).toLocaleDateString('en-CA'),
      time: new Date(c.at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }), kind: 'call', text: `${c.kind && c.kind !== 'Phone call' ? c.kind : 'Call'}: ${c.lead}`, sub: c.result });
    return out;
  }, [events.data, leads.data, calls.data, meetings.data, team]);
  const overdue = team ? (leads.data?.leads || []).filter(areaFilter(team, 'mine')).filter(l => l.followUp && l.followUp < today).length : 0;
  return (
    <div className="page">
      <Head title="Calendar" sub="Symbiz events and summits, Sales meetings, your lead follow-ups and the calls you logged."
        onRefresh={() => { events.reload(); calls.reload(); leads.reload(); meetings.reload(); }} busy={events.busy || calls.busy} />
      {(events.error || calls.error) && <ErrorBox error={events.error || calls.error} />}
      {overdue > 0 && <div className="note">{overdue} of your follow-ups are past their date. They are on the Leads list, sorted by follow-up.</div>}
      <MonthCalendar entries={entries} kinds={SALES_KINDS} loading={!events.data || !leads.data || !calls.data} />
      {open && <LeadPanel lead={open} statuses={[...new Set((leads.data?.leads || []).map(l => l.status).filter(Boolean))].sort()} onClose={() => setOpen(null)} onLogged={leads.reload} />}
    </div>
  );
}

/* ── Summits ── */
export function Summits() {
  const events = useLoad(() => api<{ events: SalesEvent[] }>('/hub/sales/events'));
  const today = todayIso();
  const summits = (events.data?.events || []).filter(e => /summit/i.test(e.type));
  const next = summits.filter(e => e.date >= today).reverse(), done = summits.filter(e => e.date < today);
  const table = (rows: SalesEvent[], past: boolean) => (
    <div className="table-wrap">
      <table className="table">
        <thead><tr><th>Summit</th><th>Date</th><th>Where</th><th className="right">Registered</th>{past && <th className="right">Attended</th>}<th>Status</th></tr></thead>
        <tbody>{rows.map(e => (
          <tr key={e.id}><td><strong>{e.title}</strong><div className="tiny muted">{e.type}</div></td><td className="nowrap">{fmtDate(e.date)}</td>
            <td>{e.format === 'Virtual' ? 'Virtual' : [e.venue, where(e.city, e.state)].filter(Boolean).join(', ') || <span className="muted">Not set</span>}</td>
            <td className="right">{e.registered ?? '–'}</td>{past && <td className="right">{e.attended ?? '–'}</td>}<td>{e.status || <span className="muted">–</span>}</td></tr>
        ))}</tbody>
      </table>
    </div>
  );
  return (
    <div className="page">
      <Head title="Summits" sub="Regional and Global Summits from Zoho: where they are and how many registered. Planning checklists stay with Member Support in Rep Hub."
        onRefresh={events.reload} busy={events.busy} />
      {events.error && <ErrorBox error={events.error} retry={events.reload} />}
      {!events.data ? <Loading /> : <>
        <div className="stats">
          <Stat label="Coming up" value={next.length} hint={next[0] ? `Next: ${next[0].title}, ${fmtDate(next[0].date)}` : ''} />
          <Stat label="Registered for upcoming" value={next.reduce((s, e) => s + (e.registered || 0), 0)} />
          <Stat label="Held in the last 12 months" value={done.filter(e => e.date >= addDaysIso(today, -365)).length} />
        </div>
        <Card title="Coming up">{next.length ? table(next, false) : <p className="muted">No summit is in Zoho yet.</p>}</Card>
        <Card title="Past summits">{done.length ? table(done.slice(0, 30), true) : <p className="muted">None.</p>}</Card>
      </>}
    </div>
  );
}

/* ── Members: who is in Symbiz, no phones or money ── */
export function Members() {
  const [show, setShow] = useState<'active' | 'inactive'>('active');
  if (show === 'inactive') return <InactiveMembers onActive={() => setShow('active')} />;
  return <ActiveMembers onInactive={() => setShow('inactive')} />;
}

const showToggle = (active: boolean, onPick: () => void) => (
  <div className="seg" role="group" aria-label="Which members">
    <button className={active ? 'on' : ''} aria-pressed={active} onClick={active ? undefined : onPick}>Active</button>
    <button className={!active ? 'on' : ''} aria-pressed={!active} onClick={active ? onPick : undefined}>Inactive</button>
  </div>
);

/** Mel, 10 Dec: former members, for Sales. Read when asked for, not every visit. */
function InactiveMembers({ onActive }: { onActive: () => void }) {
  const { data, error, busy, reload } = useLoad(() => api<{ members: InactiveMember[]; at: string }>('/hub/sales/members/inactive'));
  const [q, setQ] = useState('');
  const [state, setState] = useState('');
  const all = data?.members || [];
  const states = useMemo(() => [...new Set(all.map(m => m.state).filter(Boolean))].sort(), [all]);
  const t = q.trim().toLowerCase();
  const list = all.filter(m => (!state || m.state === state) && (!t || `${m.name} ${m.business} ${m.city}`.toLowerCase().includes(t)));
  return (
    <div className="page">
      <Head title="Members" sub="Members who are no longer active: who they were, where, and when they joined."
        onRefresh={reload} busy={busy}
        extra={data && <button className="btn ghost" style={{ marginRight: 8 }} onClick={() => download('symbiz-inactive-members.csv',
          toCsv(list.map(m => ({ Name: m.name, Business: m.business, City: m.city, State: m.state, Status: m.status, 'Member since': m.memberSince || m.joined || '' }))))}>
          <Icon name="download" size={16} /> CSV</button>} />
      {error && <ErrorBox error={error} retry={reload} />}
      <div className="filters">
        {showToggle(false, onActive)}
        <input type="search" placeholder="Search name, business, town" value={q} onChange={e => setQ(e.target.value)} aria-label="Search members" />
        <Select value={state} onChange={e => setState(e.target.value)} aria-label="State"><option value="">Every state</option>{states.map(s => <option key={s}>{s}</option>)}</Select>
      </div>
      <Card title={data ? `${list.length.toLocaleString()} of ${all.length.toLocaleString()} inactive members` : 'Inactive members'}>
        {!data ? <Loading label="Reading inactive members from Zoho…" /> : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Name</th><th>Business</th><th>Where</th><th>Status</th><th>Member since</th></tr></thead>
              <tbody>{list.slice(0, 500).map(m => (
                <tr key={m.id}><td><strong>{m.name}</strong></td><td>{m.business || <span className="muted">–</span>}</td>
                  <td>{where(m.city, m.state) || <span className="muted">–</span>}</td>
                  <td>{m.status || <span className="muted">–</span>}</td>
                  <td className="nowrap">{fmtDate(m.memberSince || m.joined) || <span className="muted">–</span>}</td></tr>
              ))}</tbody>
            </table>
            {list.length > 500 && <p className="tiny muted">Showing 500: search to narrow it.</p>}
          </div>
        )}
      </Card>
    </div>
  );
}

const param = (k: string) => new URLSearchParams(window.location.search).get(k) || '';

function ActiveMembers({ onInactive }: { onInactive: () => void }) {
  const rings = useRings();
  const [q, setQ] = useState(param('q'));
  const [state, setState] = useState('');
  const [noRing, setNoRing] = useState(false);
  const all = rings.data?.members || [];
  const states = useMemo(() => [...new Set(all.map(m => m.state).filter(Boolean))].sort(), [all]);
  const t = q.trim().toLowerCase();
  const list = all.filter(m => (!state || m.state === state) && (!noRing || !m.rings.length) &&
    (!t || `${m.name} ${m.business} ${m.city}`.toLowerCase().includes(t)))
    .sort((a, b) => a.name.localeCompare(b.name));
  return (
    <div className="page">
      <Head title="Members" sub="Active members: who they are, where, and their ring. Phone numbers and payments stay in Member Support."
        onRefresh={rings.reload} busy={rings.busy}
        extra={rings.data && <button className="btn ghost" style={{ marginRight: 8 }} onClick={() => download('symbiz-members.csv',
          toCsv(list.map(m => ({ Name: m.name, Business: m.business, City: m.city, State: m.state, Rings: m.rings.join('; ') }))))}>
          <Icon name="download" size={16} /> CSV</button>} />
      {rings.error && <ErrorBox error={rings.error} retry={rings.reload} />}
      <div className="filters">
        {showToggle(true, onInactive)}
        <input type="search" placeholder="Search name, business, town" value={q} onChange={e => setQ(e.target.value)} aria-label="Search members" />
        <Select value={state} onChange={e => setState(e.target.value)} aria-label="State"><option value="">Every state</option>{states.map(s => <option key={s}>{s}</option>)}</Select>
        <label className="small check"><input type="checkbox" checked={noRing} onChange={e => setNoRing(e.target.checked)} /> Not in a ring</label>
      </div>
      <Card title={rings.data ? `${list.length.toLocaleString()} of ${all.length.toLocaleString()} members` : 'Members'}>
        {!rings.data ? <Loading label="Reading members from Zoho…" /> : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Name</th><th>Business</th><th>Where</th><th>Ring</th></tr></thead>
              <tbody>{list.slice(0, 500).map(m => (
                <tr key={m.id}><td><strong>{m.name}</strong></td><td>{m.business || <span className="muted">–</span>}</td>
                  <td>{where(m.city, m.state) || <span className="muted">–</span>}</td>
                  <td>{m.rings.length ? m.rings.join(', ') : <span className="muted">Not in a ring</span>}</td></tr>
              ))}</tbody>
            </table>
            {list.length > 500 && <p className="tiny muted">Showing 500: search to narrow it.</p>}
          </div>
        )}
      </Card>
    </div>
  );
}

/* ── Rings: every ring and its room ── */
export function Rings() {
  const rings = useRings();
  const [state, setState] = useState('');
  const [room, setRoom] = useState(false);
  const [q, setQ] = useState(param('q'));
  const all = rings.data?.rings || [];
  const t = q.trim().toLowerCase();
  const states = useMemo(() => [...new Set(all.map(r => r.state).filter(Boolean))].sort(), [all]);
  const list = all.filter(r => (!room || r.room > 0) && (!state || r.state === state || r.virtual) &&
    (!t || `${r.name} ${r.rep} ${r.facilitator}`.toLowerCase().includes(t)));
  const seats = all.reduce((s, r) => s + r.room, 0);
  return (
    <div className="page">
      <Head title="Rings" sub="Every Growth Ring Rep Hub runs, how full it is, and who looks after it. Use it to offer a new member a ring with room."
        onRefresh={rings.reload} busy={rings.busy} />
      {rings.error && <ErrorBox error={rings.error} retry={rings.reload} />}
      {rings.data && <div className="stats">
        <Stat label="Rings" value={all.length} hint={`${all.filter(r => r.virtual).length} virtual`} />
        <Stat label="With room" value={all.filter(r => r.room > 0).length} />
        <Stat label="Free seats" value={seats} hint={`Full at ${rings.data.sizes.inPerson} in person, ${rings.data.sizes.virtual} virtual`} />
      </div>}
      <div className="filters">
        <input type="search" placeholder="Search ring, rep, facilitator" value={q} onChange={e => setQ(e.target.value)} aria-label="Search rings" />
        <Select value={state} onChange={e => setState(e.target.value)} aria-label="State"><option value="">Every state</option>{states.map(s => <option key={s}>{s}</option>)}</Select>
        <label className="small check"><input type="checkbox" checked={room} onChange={e => setRoom(e.target.checked)} /> Only rings with room</label>
      </div>
      <Card>
        {!rings.data ? <Loading label="Reading rings from Zoho…" /> : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Ring</th><th>Where</th><th className="right">Members</th><th className="right">Room</th><th>Rep</th><th>Facilitator</th></tr></thead>
              <tbody>{list.map(r => (
                <tr key={r.id}><td><strong>{r.name}</strong></td>
                  <td>{r.virtual ? <span className="tag info">Virtual</span> : r.state || <span className="muted">–</span>}</td>
                  <td className="right">{r.members} of {r.size}</td><td className="right"><strong>{r.room}</strong></td>
                  <td>{r.rep || <span className="muted">No rep</span>}</td><td>{r.facilitator || <span className="muted">–</span>}</td></tr>
              ))}</tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}

/* ── Visits: the calls Sales has logged ── */
export function Visits() {
  const team = useTeam();
  const calls = useLoad(() => api<{ calls: SalesCall[]; own: boolean; days: number }>('/hub/sales/calls?days=90'));
  const [who, setWho] = useState(new URLSearchParams(window.location.search).get('who') || '');
  const [result, setResult] = useState('');
  const all = calls.data?.calls || [];
  const list = all.filter(c => (!who || c.userId === who) && (!result || c.result === result));
  const results = [...new Set(all.map(c => c.result))].sort();
  return (
    <div className="page">
      <Head title="Calls & visits" sub={calls.data?.own ? 'Your calls logged in the last 90 days.' : "The team's calls logged in the last 90 days. Each is also saved in Zoho on the lead."}
        onRefresh={calls.reload} busy={calls.busy}
        extra={calls.data && <button className="btn ghost" style={{ marginRight: 8 }} onClick={() => download('symbiz-sales-calls.csv',
          toCsv(list.map(c => ({ Date: new Date(c.at).toLocaleString(), Lead: c.lead, Type: c.kind || 'Phone call', Result: c.result, By: c.by, Notes: c.notes }))))}>
          <Icon name="download" size={16} /> CSV</button>} />
      {calls.error && <ErrorBox error={calls.error} retry={calls.reload} />}
      <div className="filters">
        {team && !calls.data?.own && <Select value={who} onChange={e => setWho(e.target.value)} aria-label="Who">
          <option value="">Everyone</option>{team.people.map(p => <option key={p.userId} value={p.userId}>{p.name}</option>)}</Select>}
        <Select value={result} onChange={e => setResult(e.target.value)} aria-label="Result"><option value="">Every result</option>{results.map(r => <option key={r}>{r}</option>)}</Select>
      </div>
      <Card title={calls.data ? `${list.length} call${list.length === 1 ? '' : 's'}` : 'Calls'}>
        {!calls.data ? <Loading /> : !list.length ? <p className="muted">No calls logged{who || result ? ' that match' : ''}. Log one from a lead's card.</p> : (
          <ul className="rows">{list.slice(0, 400).map(c => (
            <li key={c.id}><div style={{ minWidth: 0 }}><strong>{c.lead || 'Lead'}</strong> <span className="muted">· {c.kind && c.kind !== 'Phone call' ? c.kind + ': ' : ''}{c.result}</span>
              {c.notes && <div className="small">{c.notes}</div>}<div className="tiny muted">{c.by}{c.inZoho ? ' · in Zoho' : ''}</div></div>
              <span className="tiny muted nowrap">{fmtDate(c.at)}</span></li>
          ))}</ul>
        )}
      </Card>
    </div>
  );
}

/* ── Coverage: each state's leads, members and room, and who covers it ── */
export function Coverage() {
  const team = useTeam();
  const leads = useLeads();
  const rings = useRings();
  const rows = useMemo(() => {
    const st = new Map<string, { state: string; leads: number; members: number; rings: number; room: number }>();
    const row = (s: string) => st.get(s) || st.set(s, { state: s, leads: 0, members: 0, rings: 0, room: 0 }).get(s)!;
    (leads.data?.leads || []).forEach(l => { if (l.state) row(l.state).leads++; });
    (rings.data?.members || []).forEach(m => { if (m.state) row(m.state).members++; });
    (rings.data?.rings || []).forEach(r => { if (r.state && !r.virtual) { row(r.state).rings++; row(r.state).room += r.room; } });
    return [...st.values()].sort((a, b) => b.leads - a.leads || b.members - a.members);
  }, [leads.data, rings.data]);
  const by = (s: string) => (team?.people || []).filter(p => p.states.includes(s)).map(p => p.name);
  const gaps = rows.filter(r => r.leads && !by(r.state).length);
  return (
    <div className="page">
      <Head title="Coverage" sub="Each state: open leads, members, rings and free seats, and who in Sales covers it."
        onRefresh={() => { leads.reload(); rings.reload(); }} busy={leads.busy || rings.busy} />
      {(leads.error || rings.error) && <ErrorBox error={leads.error || rings.error} />}
      {gaps.length > 0 && <div className="note">Nobody covers {gaps.length} state{gaps.length === 1 ? '' : 's'} with leads: {gaps.map(g => g.state).join(', ')}. Set areas on Team &amp; areas.</div>}
      <Card>
        {!leads.data || !rings.data || !team ? <Loading /> : (
          <div className="table-wrap">
            <table className="table hover">
              <thead><tr><th>State</th><th className="right">Open leads</th><th className="right">Members</th><th className="right">Rings</th><th className="right">Free seats</th><th>Covered by</th></tr></thead>
              <tbody>{rows.map(r => { const who = by(r.state); return (
                <tr key={r.state} onClick={() => go(`/sales/leads?state=${encodeURIComponent(r.state)}`)} title="See this state's leads">
                  <td><strong>{r.state}</strong></td><td className="right">{r.leads}</td><td className="right">{r.members}</td>
                  <td className="right">{r.rings}</td><td className="right">{r.room}</td>
                  <td>{who.length ? who.join(', ') : r.leads ? <span className="over">Nobody</span> : <span className="muted">Nobody</span>}</td></tr>); })}</tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
