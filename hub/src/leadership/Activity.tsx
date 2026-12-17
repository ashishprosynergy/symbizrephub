import { useState } from 'react';
import { api } from '../api';
import { Card, ErrorBox, Loading, Select, Stat, ago, fmtDate, useLoad } from '../ui';

/* User activity (Ashish & Jeremy, 17 Dec): how much each person uses Rep Hub
   and the hub, which pages they open and what they save. Leadership admins and
   the owner only. */
interface Person {
  id: string; name: string; email: string; role: string; active: boolean;
  departments: { key: string; name: string; role: string }[];
  lastLogin: string | null; lastSeen: string | null;
  minutes: number; repHubMinutes: number; hubMinutes: number;
  daysActive: number; pages: number; actions: number; signIns: number;
  topPages: { label: string; n: number }[];
}
interface Day { day: string; minutes: number; repHubMinutes: number; hubMinutes: number; first: string | null; last: string | null; pages: number; actions: number }
interface Item { at: string; kind: 'page' | 'action' | 'signin'; app: string; what: string; info?: string }
interface Report { from: string; to: string; days: number; users: Person[]; departments: { key: string; name: string }[]; user?: { id: string; perDay: Day[]; timeline: Item[] } }

const RANGES = [{ d: 1, label: 'Today' }, { d: 7, label: '7 days' }, { d: 30, label: '30 days' }, { d: 90, label: '90 days' }];
const APP = { rephub: 'Rep Hub', hub: 'Symbiz Hub' } as Record<string, string>;
const hm = (m: number) => !m ? '0m' : m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
const time = (d: string | null) => d ? new Date(d).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : '';
const when = (d: string) => `${fmtDate(d)} ${time(d)}`;
const ROLE: Record<string, string> = { admin: 'Admin', manager: 'Manager', member: 'Member', viewer: 'Viewer' };
const used = (u: Person) => !!(u.minutes || u.pages || u.actions);

export function UserActivity() {
  const [days, setDays] = useState(7);
  const [pick, setPick] = useState<string | null>(null);
  const [dept, setDept] = useState('');
  const [onlyUsed, setOnlyUsed] = useState(false);
  const { data, error, busy, reload } = useLoad(
    () => api<Report>(`/hub/leadership/activity?days=${days}${pick ? `&user=${encodeURIComponent(pick)}` : ''}`), [days, pick]);

  const everyone = data?.users || [];
  const inDept = dept ? everyone.filter(u => u.departments.some(d => d.key === dept)) : everyone;
  const users = onlyUsed ? inDept.filter(used) : inDept;
  const person = pick ? everyone.find(u => u.id === pick) : null;
  const total = inDept.reduce((s, u) => s + u.minutes, 0);
  const activeNow = inDept.filter(used).length;
  const deptName = data?.departments.find(d => d.key === dept)?.name;
  const byDept = (data?.departments || []).map(d => {
    const p = everyone.filter(u => u.departments.some(x => x.key === d.key));
    return { ...d, people: p.length, active: p.filter(used).length, minutes: p.reduce((s, u) => s + u.minutes, 0), saved: p.reduce((s, u) => s + u.actions, 0) };
  });

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>User activity</h1>
          <p className="muted">Time spent, pages opened and what was saved, in Rep Hub and Symbiz Hub. Time counts only while a tab is open, in view and in use.</p>
        </div>
        <div className="seg" role="group" aria-label="Period">
          {RANGES.map(r => <button key={r.d} className={days === r.d ? 'on' : ''} onClick={() => setDays(r.d)}>{r.label}</button>)}
        </div>
      </header>

      {error && <ErrorBox error={error} retry={reload} />}
      {!data && busy && <Loading />}

      {data && !person && (
        <>
          <div className="stats">
            <Stat label="People active" value={activeNow} hint={`of ${inDept.filter(u => u.active).length} ${deptName ? `in ${deptName}` : 'with access'}`} />
            <Stat label="Time in the apps" value={hm(total)} hint={data.days === 1 ? 'today' : `${fmtDate(data.from)} – ${fmtDate(data.to)}`} />
            <Stat label="Things saved" value={inDept.reduce((s, u) => s + u.actions, 0).toLocaleString()} hint="calls, notes, registrations…" />
            <Stat label="Pages opened" value={inDept.reduce((s, u) => s + u.pages, 0).toLocaleString()} />
          </div>
          {!dept && (
            <Card title="By department">
              <div className="table-wrap">
                <table className="table hover">
                  <thead><tr><th>Department</th><th>People</th><th>Active</th><th>Time</th><th>Saved</th></tr></thead>
                  <tbody>
                    {byDept.map(d => (
                      <tr key={d.key} onClick={() => setDept(d.key)} tabIndex={0} onKeyDown={e => { if (e.key === 'Enter') setDept(d.key); }}>
                        <td><strong>{d.name}</strong></td><td>{d.people}</td><td>{d.active}</td><td>{hm(d.minutes)}</td><td>{d.saved}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="muted small">Someone in more than one department is counted in each.</p>
            </Card>
          )}
          <Card title={deptName || 'Everyone'} action={
            <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
              <label className="small" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <input type="checkbox" checked={onlyUsed} onChange={e => setOnlyUsed(e.target.checked)} /> Only people who used it
              </label>
              <Select value={dept} onChange={e => setDept(e.target.value)} aria-label="Department">
                <option value="">All departments</option>
                {data.departments.map(d => <option key={d.key} value={d.key}>{d.name}</option>)}
              </Select>
            </div>}>
            <div className="table-wrap">
              <table className="table hover">
                <thead><tr>
                  <th>Person</th><th>Department</th><th>Time</th><th>Rep Hub</th><th>Symbiz Hub</th><th>Days used</th>
                  <th>Pages</th><th>Saved</th><th>Sign-ins</th><th>Last seen</th><th>Most used</th>
                </tr></thead>
                <tbody>
                  {users.map(u => (
                    <tr key={u.id} onClick={() => setPick(u.id)} tabIndex={0} onKeyDown={e => { if (e.key === 'Enter') setPick(u.id); }}>
                      <td><strong>{u.name || u.email}</strong>{!u.active && <div className="muted small">no longer active</div>}</td>
                      <td className="small">{u.departments.length ? u.departments.map(d => <div key={d.key}>{d.name} <span className="muted">· {ROLE[d.role] || d.role}</span></div>) : <span className="muted">none</span>}</td>
                      <td>{hm(u.minutes)}</td>
                      <td>{hm(u.repHubMinutes)}</td>
                      <td>{hm(u.hubMinutes)}</td>
                      <td>{u.daysActive}</td>
                      <td>{u.pages}</td>
                      <td>{u.actions}</td>
                      <td>{u.signIns}</td>
                      <td>{u.lastSeen ? ago(u.lastSeen) : <span className="muted">—</span>}</td>
                      <td className="muted small">{u.topPages.map(p => p.label).join(', ')}</td>
                    </tr>
                  ))}
                  {!users.length && <tr><td colSpan={11} className="muted">{onlyUsed ? 'No one used the apps in this period.' : 'No one yet.'}</td></tr>}
                </tbody>
              </table>
            </div>
          </Card>
        </>
      )}

      {data && pick && (
        <>
          <p><button className="linkish" onClick={() => setPick(null)}>← Everyone</button></p>
          {person && (
            <div className="stats">
              <Stat label={person.name || person.email} value={hm(person.minutes)} hint={`Rep Hub ${hm(person.repHubMinutes)} · Symbiz Hub ${hm(person.hubMinutes)}`} />
              <Stat label="Days used" value={person.daysActive} hint={person.lastSeen ? `last seen ${ago(person.lastSeen)}` : undefined} />
              <Stat label="Things saved" value={person.actions} hint={`${person.signIns} sign-ins`} />
              <Stat label="Pages opened" value={person.pages} />
            </div>
          )}
          {!data.user && busy && <Loading />}
          {data.user && (
            <>
              <Card title="By day">
                <div className="table-wrap">
                  <table className="table">
                    <thead><tr><th>Day</th><th>Time</th><th>Rep Hub</th><th>Symbiz Hub</th><th>First – last</th><th>Pages</th><th>Saved</th></tr></thead>
                    <tbody>
                      {data.user.perDay.map(d => (
                        <tr key={d.day}>
                          <td>{fmtDate(d.day)}</td><td>{hm(d.minutes)}</td><td>{hm(d.repHubMinutes)}</td><td>{hm(d.hubMinutes)}</td>
                          <td className="muted">{d.first ? `${time(d.first)} – ${time(d.last)}` : '—'}</td>
                          <td>{d.pages}</td><td>{d.actions}</td>
                        </tr>
                      ))}
                      {!data.user.perDay.length && <tr><td colSpan={7} className="muted">Nothing in this period.</td></tr>}
                    </tbody>
                  </table>
                </div>
              </Card>
              <Card title="What they did" action={<span className="muted small">newest first{data.user.timeline.length >= 500 ? ' · latest 500' : ''}</span>}>
                <div className="table-wrap">
                  <table className="table">
                    <thead><tr><th>When</th><th>App</th><th></th><th>What</th></tr></thead>
                    <tbody>
                      {data.user.timeline.map((t, i) => (
                        <tr key={i}>
                          <td className="muted" style={{ whiteSpace: 'nowrap' }}>{when(t.at)}</td>
                          <td>{APP[t.app] || ''}</td>
                          <td><span className={`pill${t.kind === 'page' ? ' quiet' : ''}`}>{t.kind === 'page' ? 'Opened' : t.kind === 'signin' ? 'Signed in' : 'Saved'}</span></td>
                          <td>{t.kind === 'signin' ? '' : t.what}{t.info && <span className="muted"> · {t.info}</span>}</td>
                        </tr>
                      ))}
                      {!data.user.timeline.length && <tr><td colSpan={4} className="muted">Nothing in this period.</td></tr>}
                    </tbody>
                  </table>
                </div>
              </Card>
            </>
          )}
        </>
      )}
    </div>
  );
}
