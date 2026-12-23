import { useState } from 'react';
import { api } from '../api';
import { Card, ErrorBox, Loading, Select, ago, fmtDate, useLoad } from '../ui';
import { linkProps } from '../router';

/* For the director (Ashish & Jeremy, 17 Dec): every department's weekly
   numbers side by side, and how each rep and salesperson is doing. */

interface Row { key: string; name: string; goal: number | null; dir: 'min' | 'max'; unit: string; hint?: string; values: (number | null)[] }
interface Dept { key: string; name: string; built: Row[]; measures: Row[] }
interface Scorecards { weeks: string[]; thisWeek: string; departments: Dept[] }

const short = (w: string) => new Date(w + 'T12:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
const fmtN = (v: number | null) => v == null ? '' : Number.isInteger(v) ? String(v) : v.toFixed(1);
const hit = (r: Row, v: number | null) => v == null || r.goal == null ? '' : (r.dir === 'max' ? v <= r.goal : v >= r.goal) ? ' hit' : ' miss';

function ScoreTable({ title, rows, weeks, thisWeek, note }: { title: string; rows: Row[]; weeks: string[]; thisWeek: string; note?: string }) {
  if (!rows.length) return null;
  return (
    <>
      <h3 className="small" style={{ margin: '14px 0 6px', textTransform: 'uppercase', letterSpacing: '.04em', color: 'var(--ink-muted)' }}>{title}</h3>
      <div className="table-wrap">
        <table className="table">
          <thead><tr>
            <th>Number</th><th className="right">Goal</th>
            {weeks.map(w => <th key={w} className="right nowrap" title={`Week of ${fmtDate(w)}`}>{w === thisWeek ? 'This wk' : short(w)}</th>)}
          </tr></thead>
          <tbody>
            {rows.map(r => (
              <tr key={r.key}>
                <td title={r.hint || undefined}>{r.name}{r.hint && <div className="muted tiny">{r.hint}</div>}</td>
                <td className="right nowrap muted">{r.goal == null ? '–' : `${r.dir === 'max' ? '≤' : '≥'} ${fmtN(r.goal)}${r.unit}`}</td>
                {r.values.map((v, i) => (
                  <td key={weeks[i]} className={`right sc-cell${weeks[i] === thisWeek ? '' : hit(r, v)}`}
                    title={v == null ? 'Nothing yet' : `${r.name}, week of ${fmtDate(weeks[i])}: ${fmtN(v)}${r.unit}${weeks[i] === thisWeek ? ' so far' : ''}`}>
                    {v == null ? <span className="muted">·</span> : `${fmtN(v)}${r.unit}`}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {note && <p className="muted tiny">{note}</p>}
    </>
  );
}

export function Scorecards() {
  const { data, error, busy, reload } = useLoad(() => api<Scorecards>('/hub/leadership/scorecards'), []);
  const [only, setOnly] = useState('');
  const depts = (data?.departments || []).filter(d => !only || d.key === only);
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Scorecards</h1>
          <p className="muted">Every department's weekly numbers for the last 13 weeks. Green met the goal, red missed it; this week is still running.</p>
        </div>
        {data && (
          <Select value={only} onChange={e => setOnly(e.target.value)} aria-label="Department">
            <option value="">All departments</option>
            {data.departments.map(d => <option key={d.key} value={d.key}>{d.name}</option>)}
          </Select>
        )}
      </header>
      {error && <ErrorBox error={error} retry={reload} />}
      {!data && busy && <Loading />}
      {data && depts.map(d => (
        <Card key={d.key} title={d.name}>
          <ScoreTable title="Counted by the hub" rows={d.built} weeks={data.weeks} thisWeek={data.thisWeek}
            note={d.key === 'member-support' ? 'Calls and visits logged in Rep Hub. Ones typed straight into Zoho are not counted here.'
              : d.key === 'leadership' ? 'Counted from 17 Dec 2026, when activity tracking began.' : undefined} />
          {d.measures.length
            ? <ScoreTable title="The team's own L10 scorecard" rows={d.measures} weeks={data.weeks} thisWeek={data.thisWeek} />
            : <p className="muted small">{d.name} has no L10 scorecard measurables yet. Add them in {d.name} → L10 → Scorecard.</p>}
        </Card>
      ))}
    </div>
  );
}

interface Rep {
  id: string; name: string; hasAccount: boolean; lastLogin: string | null; minutes7: number; rings: number;
  calls7: number; calls30: number; callsQuarter: number; visitsQuarter: number;
  goal: { calls: number | null; visits: number | null; newMembers: number | null } | null;
  lastCall: string | null; overdue: number; facLate: number; quietRings: number; needVisit: number; upcoming: number; nextCheckin: string | null;
}
interface Seller {
  userId: string; name: string; role: string; states: string[];
  callsThisWeek: number; callsLastWeek: number; calls30: number; otherContacts30: number;
  leads: number; untouched30: number; lastCall: string | null; lastLogin: string | null; minutes7: number;
}
interface Team {
  at: string; quarter: string; quota: number; reps: Rep[]; repError: string | null; repAt?: string;
  sellers: Seller[]; salesError: string | null; warnings: { dept: string; rep: string; text: string; kind: string }[];
}
const hm = (m: number) => !m ? '0m' : m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
const ofGoal = (v: number, g: number | null | undefined) => g ? <span className={v >= g ? '' : 'muted'}>{v} <span className="muted">/ {g}</span></span> : <>{v}</>;
const bad = (n: number) => n ? <span style={{ color: 'var(--rust)', fontWeight: 600 }}>{n}</span> : <span className="muted">0</span>;

/* Needs a word: one row per person, their problems side by side, the worst first
   (Ashish, 19 Dec: the old list named the same rep up to four times). */
type Warning = { dept: string; rep: string; text: string; kind: string };
const ISSUES: Record<string, { label: string; weight: number; tone: 'bad' | 'warn' }> = {
  quiet: { label: 'Not active', weight: 100, tone: 'bad' },
  facLate: { label: 'Facilitator calls late', weight: 10, tone: 'warn' },
  noMeeting: { label: 'Rings not meeting', weight: 6, tone: 'warn' },
  checkin: { label: 'Check-in due', weight: 5, tone: 'warn' },
  quota: { label: 'Under call quota', weight: 8, tone: 'warn' },
};
const firstNum = (t: string) => Number((/\d+/.exec(t) || ['0'])[0]);
function chipText(w: Warning) {
  const n = firstNum(w.text);
  switch (w.kind) {
    case 'quiet': return /never/.test(w.text) ? 'Never signed in' : `Inactive ${n} days`;
    case 'facLate': return `${n} facilitator call${n === 1 ? '' : 's'} 30+ days late`;
    case 'noMeeting': return `${n} ring${n === 1 ? '' : 's'} not met in 60 days`;
    case 'checkin': return 'Check-in due';
    case 'quota': { const m = /(\d+) of (\d+)/.exec(w.text); return m ? `${m[1]} of ${m[2]} calls last week` : w.text; }
    default: return w.text;
  }
}
function NeedsAWord({ warnings }: { warnings: Warning[] }) {
  const [only, setOnly] = useState('');
  const [all, setAll] = useState(false);
  // Test accounts in Zoho are not people to have a word with
  const real = warnings.filter(w => !/\btest\b/i.test(w.rep));
  const people = new Map<string, { rep: string; dept: string; items: Warning[]; score: number }>();
  for (const w of real) {
    const k = w.dept + '|' + w.rep;
    if (!people.has(k)) people.set(k, { rep: w.rep, dept: w.dept, items: [], score: 0 });
    const p = people.get(k)!;
    p.items.push(w); p.score += (ISSUES[w.kind]?.weight || 1) * (w.kind === 'quiet' ? 1 : Math.max(1, firstNum(w.text)));
  }
  const list = [...people.values()].filter(p => !only || p.items.some(w => w.kind === only)).sort((a, b) => b.score - a.score || a.rep.localeCompare(b.rep));
  const counts = Object.keys(ISSUES).map(k => ({ k, n: [...people.values()].filter(p => p.items.some(w => w.kind === k)).length })).filter(x => x.n);
  if (!people.size) return <Card title="Needs a word"><p className="muted">Nobody on the team needs a word right now.</p></Card>;
  const shown = all ? list : list.slice(0, 6);
  return (
    <Card title={`Needs a word · ${people.size} ${people.size === 1 ? 'person' : 'people'}`}>
      <div className="cal-filters" role="group" aria-label="Show" style={{ marginBottom: 10 }}>
        <button className={`chip${!only ? ' on' : ''}`} onClick={() => setOnly('')}>Everyone</button>
        {counts.map(({ k, n }) => <button key={k} className={`chip${only === k ? ' on' : ''}`} onClick={() => setOnly(only === k ? '' : k)}>{ISSUES[k].label} · {n}</button>)}
      </div>
      <div className="table-wrap">
        <table className="table needs-word">
          <thead><tr><th>Person</th><th>What to talk about</th></tr></thead>
          <tbody>{shown.map(p => (
            <tr key={p.dept + p.rep}>
              <td className="nowrap"><strong>{p.rep}</strong><div className="muted tiny">{p.dept}</div></td>
              <td><span className="issue-chips">{p.items.slice().sort((a, b) => (ISSUES[b.kind]?.weight || 0) - (ISSUES[a.kind]?.weight || 0)).map((w, i) => (
                <span key={i} className={`issue ${ISSUES[w.kind]?.tone || 'warn'}`} title={`${p.rep} ${w.text}`}>{chipText(w)}</span>))}</span></td>
            </tr>
          ))}</tbody>
        </table>
      </div>
      {list.length > 6 && <button className="linkish small" style={{ marginTop: 8 }} onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${list.length}`}</button>}
    </Card>
  );
}

export function TeamPerformance() {
  const [fresh, setFresh] = useState(0);
  const { data, error, busy, reload } = useLoad(() => api<Team>(`/hub/leadership/team${fresh ? '?fresh=1' : ''}`), [fresh]);
  const [dept, setDept] = useState('');
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Team performance</h1>
          <p className="muted">How each rep and salesperson is doing, against their goals, and who may need a word.
            {data?.repAt && <> Rep numbers from Zoho, {ago(data.repAt) === 'today' ? `as of ${new Date(data.repAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}` : ago(data.repAt)}.</>}</p>
        </div>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
          <Select value={dept} onChange={e => setDept(e.target.value)} aria-label="Department">
            <option value="">Both departments</option>
            <option value="ms">Member Support</option>
            <option value="sales">Sales</option>
          </Select>
          <button className="btn" disabled={busy} onClick={() => setFresh(f => f + 1)}>Refresh from Zoho</button>
        </div>
      </header>
      {error && <ErrorBox error={error} retry={reload} />}
      {!data && busy && <Loading label="Reading the team from Zoho…" />}
      {data && (
        <>
          <NeedsAWord warnings={data.warnings.filter(w => !dept || (dept === 'ms' ? w.dept === 'Member Support' : w.dept === 'Sales'))} />
          {dept !== 'sales' && (
            <Card title={`Member Support reps · ${data.quarter}`} action={<a className="small" {...linkProps('/member-support/manager')}>Open Rep manager</a>}>
              {data.repError ? <ErrorBox error={`Could not read the reps from Zoho: ${data.repError}`} retry={() => setFresh(f => f + 1)} /> : (
                <div className="table-wrap">
                  <table className="table">
                    <thead><tr>
                      <th>Rep</th><th className="right">Rings</th><th className="right">Calls 7d</th><th className="right">Calls 30d</th>
                      <th className="right">Calls this qtr</th><th className="right">Visits this qtr</th><th className="right" title="Members and facilitators past their next call date">Overdue</th>
                      <th className="right" title="Facilitator calls more than 30 days overdue">Fac. late</th><th className="right" title="Rings with no meeting in 60 days">Quiet rings</th>
                      <th className="right" title="Rings not visited in 6 months">Need visit</th><th>Last call</th><th>Time 7d</th><th>Last sign-in</th>
                    </tr></thead>
                    <tbody>
                      {data.reps.map(r => (
                        <tr key={r.id}>
                          <td><strong>{r.name}</strong>{!r.hasAccount && <div className="muted tiny">no Rep Hub account</div>}</td>
                          <td className="right">{r.rings}</td><td className="right">{r.calls7}</td><td className="right">{r.calls30}</td>
                          <td className="right">{ofGoal(r.callsQuarter, r.goal?.calls)}</td><td className="right">{ofGoal(r.visitsQuarter, r.goal?.visits)}</td>
                          <td className="right">{bad(r.overdue)}</td><td className="right">{bad(r.facLate)}</td><td className="right">{bad(r.quietRings)}</td><td className="right">{bad(r.needVisit)}</td>
                          <td className="nowrap">{r.lastCall ? ago(r.lastCall) : <span className="muted">never</span>}</td>
                          <td>{hm(r.minutes7)}</td>
                          <td className="nowrap">{r.lastLogin ? ago(r.lastLogin) : <span className="muted">{r.hasAccount ? 'never' : '—'}</span>}</td>
                        </tr>
                      ))}
                      {!data.reps.length && <tr><td colSpan={13} className="muted">No reps with rings.</td></tr>}
                    </tbody>
                  </table>
                </div>
              )}
              <p className="muted tiny">Quarter goals are set per rep in Rep manager. Calls and visits include ones typed into Zoho.</p>
            </Card>
          )}
          {dept !== 'ms' && (
            <Card title="Sales" action={<span className="muted small">quota {data.quota} calls a week</span>}>
              {data.salesError ? <ErrorBox error={data.salesError} /> : (
                <div className="table-wrap">
                  <table className="table">
                    <thead><tr>
                      <th>Person</th><th>Area</th><th className="right">Calls this wk</th><th className="right">Last wk</th><th className="right">Calls 30d</th>
                      <th className="right" title="In person, email, text and other contacts">Other 30d</th><th className="right">Leads</th>
                      <th className="right" title="Their leads nobody has contacted in 30 days">Untouched 30d</th><th>Last contact</th><th>Time 7d</th><th>Last sign-in</th>
                    </tr></thead>
                    <tbody>
                      {data.sellers.map(s => (
                        <tr key={s.userId}>
                          <td><strong>{s.name}</strong><div className="muted tiny">{s.role}</div></td>
                          <td className="small">{s.states.join(', ') || <span className="muted">—</span>}</td>
                          <td className="right">{ofGoal(s.callsThisWeek, data.quota)}</td>
                          <td className="right"><span style={s.callsLastWeek < data.quota ? { color: 'var(--rust)', fontWeight: 600 } : undefined}>{s.callsLastWeek}</span></td>
                          <td className="right">{s.calls30}</td><td className="right">{s.otherContacts30}</td><td className="right">{s.leads}</td>
                          <td className="right">{bad(s.untouched30)}</td>
                          <td className="nowrap">{s.lastCall ? ago(s.lastCall) : <span className="muted">never</span>}</td>
                          <td>{hm(s.minutes7)}</td>
                          <td className="nowrap">{s.lastLogin ? ago(s.lastLogin) : <span className="muted">never</span>}</td>
                        </tr>
                      ))}
                      {!data.sellers.length && <tr><td colSpan={11} className="muted">Nobody in Sales yet.</td></tr>}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          )}
        </>
      )}
    </div>
  );
}

/* Team workload (Ashish, 23 Dec): one row per person, like a task board.
   Open = follow-up calls waiting in Rep Hub, Late = past their due date. */
interface WorkRow {
  id: string; name: string; role: string; departments: string[]; hasCalls: boolean; noAccount?: boolean;
  open: number | null; late: number | null; done7: number | null; changes7: number; lastActive: string | null;
  oldestOpen: { due: string; type: string; who: string; ring: string } | null;
}
interface Workload { at: string; repAt: string | null; repError: string | null; people: WorkRow[]; departments: string[] }

const when = (d: string | null) => d ? new Date(d).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
const dayOf = (d: string) => new Date(d + 'T12:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

export function TeamWorkload() {
  const [fresh, setFresh] = useState(0);
  const { data, error, busy, reload } = useLoad(() => api<Workload>(`/hub/leadership/workload${fresh ? '?fresh=1' : ''}`), [fresh]);
  const [dept, setDept] = useState('');
  const [who, setWho] = useState<'all' | 'calls'>('all');
  const rows = (data?.people || []).filter(p => (!dept || p.departments.includes(dept)) && (who === 'all' || p.hasCalls));
  const today = new Date().toISOString().slice(0, 10);
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h1>Team workload</h1>
          <p className="muted">Everyone using Rep Hub: the follow-up calls waiting for them, what they got done this week and when they were last in.
            {data?.repAt && <> Calls from Zoho, {ago(data.repAt) === 'today' ? `as of ${new Date(data.repAt).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}` : ago(data.repAt)}.</>}</p>
        </div>
        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <Select value={dept} onChange={e => setDept(e.target.value)} aria-label="Department">
            <option value="">All departments</option>
            {(data?.departments || []).map(d => <option key={d} value={d}>{d}</option>)}
          </Select>
          <Select value={who} onChange={e => setWho(e.target.value as 'all' | 'calls')} aria-label="Who">
            <option value="all">Everyone</option>
            <option value="calls">Reps with calls</option>
          </Select>
          <button className="btn" disabled={busy} onClick={() => setFresh(f => f + 1)}>Refresh from Zoho</button>
        </div>
      </header>
      {error && <ErrorBox error={error} retry={reload} />}
      {data?.repError && <ErrorBox error={`Could not read the reps' calls from Zoho: ${data.repError}`} retry={() => setFresh(f => f + 1)} />}
      {!data && busy && <Loading label="Reading the team…" />}
      {data && (
        <Card>
          <div className="table-wrap">
            <table className="table">
              <thead><tr>
                <th>Person</th>
                <th className="right" title="Follow-up calls scheduled in Rep Hub for their members and facilitators">Open</th>
                <th className="right" title="Open follow-up calls past their due date">Late</th>
                <th className="right" title="Calls and visits logged in the last 7 days, including ones typed into Zoho">Done (7d)</th>
                <th className="right" title="Records saved in Rep Hub or the hub in the last 7 days (sign-ins not counted)">Changes (7d)</th>
                <th>Last active</th>
                <th title="The follow-up call that has waited longest">Oldest open item</th>
              </tr></thead>
              <tbody>
                {rows.map(p => (
                  <tr key={p.id}>
                    <td><strong>{p.name}</strong><div className="muted tiny">{p.noAccount ? 'no Rep Hub account' : p.departments.join(', ') || p.role}</div></td>
                    <td className="right">{p.open == null ? <span className="muted">—</span> : p.open}</td>
                    <td className="right">{p.late == null ? <span className="muted">—</span> : bad(p.late)}</td>
                    <td className="right">{p.done7 == null ? <span className="muted">—</span> : p.done7}</td>
                    <td className="right">{p.changes7 || <span className="muted">0</span>}</td>
                    <td className="nowrap">{p.lastActive ? <span title={ago(p.lastActive)}>{when(p.lastActive)}</span> : <span className="muted">—</span>}</td>
                    <td>{p.oldestOpen ? <>
                      <span className="nowrap" style={p.oldestOpen.due < today ? { color: 'var(--rust)', fontWeight: 600 } : undefined}>{dayOf(p.oldestOpen.due)}</span>
                      <div className="muted tiny">{[p.oldestOpen.type, p.oldestOpen.who, p.oldestOpen.ring].filter(Boolean).join(' · ')}</div></> : <span className="muted">—</span>}</td>
                  </tr>
                ))}
                {!rows.length && <tr><td colSpan={7} className="muted">Nobody here.</td></tr>}
              </tbody>
            </table>
          </div>
          <p className="muted tiny">Open and Late count each member's or facilitator's latest call that has a next call date, the same list as the rep's Today screen. — means the person has no rings of their own.</p>
        </Card>
      )}
    </div>
  );
}
