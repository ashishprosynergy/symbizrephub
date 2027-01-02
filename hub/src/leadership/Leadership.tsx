/* Leadership: every department's numbers on one page, people and access
   across workspaces, and the audit log. */
import { useState } from 'react';
import { api, type AccessData, type AuditEntry, type Overview as OverviewData, type Role } from '../api';
import { Card, ErrorBox, fmtDate, Icon, Loading, Select, Stat, useLoad } from '../ui';
import { linkProps } from '../router';

const monthName = (m: string) => new Date(m + '-15T12:00:00').toLocaleDateString(undefined, { month: 'short' });

export function LeadershipOverview() {
  const o = useLoad(() => api<OverviewData>('/hub/leadership/overview'));
  const d = o.data;
  return (
    <div className="page">
      <div className="page-head">
        <div><h1>Overview</h1><p className="muted">Every department's numbers on one page. Figures come from Zoho and the hub as of now.</p></div>
        <button className="btn" onClick={o.reload} disabled={o.busy}><Icon name="refresh" size={16} /> Refresh</button>
      </div>
      {o.error && <ErrorBox error={o.error} retry={o.reload} />}
      {!d ? <Loading label="Gathering every department's numbers…" /> : <>
        <h2 className="section-h">Sales</h2>
        {d.sales.error ? <ErrorBox error={`Sales numbers could not be read: ${d.sales.error}`} /> : (
          <div className="stats">
            <Stat label="Open leads" value={d.sales.openLeads.toLocaleString()} hint={`${d.sales.newThisMonth} new this month`} />
            <Stat label="Waiting for someone" value={d.sales.waiting} tone={d.sales.waiting ? 'warn' : undefined} hint={<a {...linkProps('/sales/approvals')}>Approvals</a>} />
            <Stat label="Calls this week" value={d.sales.callsThisWeek ?? '–'} hint={d.sales.people ? `Quota ${d.sales.quota} each, ${d.sales.people} in Sales` : ''} />
            <Stat label="Joined, last 3 months" value={d.sales.joined.reduce((s, m) => s + (m.joined || 0), 0)}
              hint={d.sales.joined.map(m => `${monthName(m.month)} ${m.joined}`).join(' · ')} />
            <Stat label="Calls this month" value={d.sales.callsThisMonth ?? '–'} hint="Every kind of contact logged in the hub" />
            <Stat label="Quota this week" value={d.sales.callsThisWeek != null && d.sales.people ? `${Math.round(100 * d.sales.callsThisWeek / (d.sales.quota * d.sales.people))}%` : '–'}
              hint={d.sales.people ? `${d.sales.callsThisWeek ?? 0} of ${d.sales.quota * d.sales.people} phone calls` : ''} />
            <Stat label="Not contacted in 30 days" value={d.sales.notContacted30 ?? '–'} tone={d.sales.notContacted30 ? 'warn' : undefined}
              hint={d.sales.notContacted30 != null ? `of ${d.sales.openLeads.toLocaleString()} open leads` : ''} />
            <Stat label="Leads converted" value={d.sales.totals ? d.sales.totals.converted : '–'}
              hint={d.sales.totals ? `of ${d.sales.totals.leads.toLocaleString()} leads made${d.sales.totals.medianDays != null ? `, ${d.sales.totals.medianDays} days typical` : ''}` : ''} />
          </div>
        )}
        <h2 className="section-h">Member Support</h2>
        {d.support.error ? <ErrorBox error={`Member Support numbers could not be read: ${d.support.error}`} /> : (
          <div className="stats">
            <Stat label="Active members" value={d.support.members.toLocaleString()} />
            <Stat label="Growth Rings" value={d.support.rings} hint={`${d.support.ringsWithRoom} with room, ${d.support.freeSeats} free seats`} />
            <Stat label="Not in a ring" value={d.support.notInRing} tone={d.support.notInRing ? 'warn' : undefined} />
            <Stat label="New members from Sales" value={d.handoffs.new} hint={`${d.handoffs.open} open hand-offs, ${d.handoffs.placed} placed in a ring`} />
            <Stat label="Retention this year" value={d.support.retention?.rate != null ? `${d.support.retention.rate}%` : '–'}
              hint={d.support.retention ? `${d.support.retention.joined} joined, ${d.support.retention.left} left · as of ${fmtDate(d.support.retention.at)}` : 'Open Retention once to work it out'} />
            <Stat label="Lost, last 26 weeks" value={d.support.retention?.attrition26 != null ? `${d.support.retention.attrition26}%` : '–'} hint="Members whose membership ended" />
            <Stat label="Ring visits, next 30 days" value={d.support.visitsNext30 ?? '–'} />
            <Stat label="Waiting for approval" value={(d.support.hoursWaiting ?? 0) + (d.support.expensesWaiting ?? 0)}
              tone={(d.support.hoursWaiting || 0) + (d.support.expensesWaiting || 0) ? 'warn' : undefined}
              hint={`${d.support.hoursWaiting ?? 0} hours, ${d.support.expensesWaiting ?? 0} expenses`} />
          </div>
        )}
        <h2 className="section-h">Across the hub</h2>
        <div className="stats">
          <Stat label="Signed in, last 7 days" value={d.hub.signedIn7 ?? '–'} hint={d.hub.accounts != null ? `of ${d.hub.accounts} accounts` : ''} />
          <Stat label="Meetings this week" value={d.hub.meetingsThisWeek ?? '–'} hint="Every department, L10s included" />
          <Stat label="Average L10 rating" value={(() => { const r = d.l10.filter(x => x.rating != null); return r.length ? (Math.round(10 * r.reduce((s, x) => s + x.rating! * x.rated, 0) / r.reduce((s, x) => s + x.rated, 0)) / 10).toString() : '–'; })()}
            hint="Last 4 weeks, out of 10" />
          <Stat label="Faults, last 7 days" value={d.hub.faults7 ?? '–'} tone={d.hub.faults7 ? 'warn' : undefined} hint={<a {...linkProps('/leadership/settings/health')}>System health</a>} />
        </div>
        <Card title="L10 across the departments">
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Department</th><th className="right">Rocks on track</th><th className="right">Rocks done</th>
                <th className="right">Open to-dos</th><th className="right">Late to-dos</th><th className="right">Open issues</th><th className="right">L10 rating (4 wks)</th><th /></tr></thead>
              <tbody>{d.l10.map(x => (
                <tr key={x.key}>
                  <td><strong>{x.name}</strong></td>
                  <td className="right">{x.rocks ? `${x.rocksOn} of ${x.rocks - x.rocksDone}` : '–'}</td>
                  <td className="right">{x.rocksDone}</td>
                  <td className="right">{x.todosOpen}</td>
                  <td className="right">{x.todosLate ? <span className="over">{x.todosLate}</span> : 0}</td>
                  <td className="right">{x.issuesOpen}</td>
                  <td className="right">{x.rating != null ? `${x.rating} (${x.rated})` : '–'}</td>
                  <td className="right"><a {...linkProps(`/${x.key}/l10`)}>Open</a></td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        </Card>
        <p className="tiny muted">Read at {new Date(d.at).toLocaleTimeString()}. Money (A/R, hours and expenses) stays in Member Support.</p>
      </>}
    </div>
  );
}

/** People & access is one page with two tabs: the Leadership team, and everyone's role in every department */
export function PeopleTabs({ on }: { on: 'team' | 'access' }) {
  return (
    <div className="seg tabs" role="tablist" aria-label="People and access">
      <a role="tab" aria-selected={on === 'access'} className={`seg-link${on === 'access' ? ' on' : ''}`} {...linkProps('/leadership/access')}>Every department</a>
      <a role="tab" aria-selected={on === 'team'} className={`seg-link${on === 'team' ? ' on' : ''}`} {...linkProps('/leadership/people')}>Leadership team</a>
    </div>
  );
}

/** Who is in which workspace, as what */
export function Access() {
  const a = useLoad(() => api<AccessData>('/hub/leadership/access'));
  const [problem, setProblem] = useState('');
  const [q, setQ] = useState('');
  async function set(ws: string, userId: string, role: string) {
    setProblem('');
    try {
      if (role) await api(`/hub/workspaces/${ws}/people/${encodeURIComponent(userId)}`, { method: 'PUT', json: { role } });
      else await api(`/hub/workspaces/${ws}/people/${encodeURIComponent(userId)}`, { method: 'DELETE' });
      a.reload();
    } catch (e) { setProblem((e as Error).message); }
  }
  const d = a.data;
  const t = q.trim().toLowerCase();
  const people = (d?.people || []).filter(p => !t || `${p.name} ${p.email}`.toLowerCase().includes(t));
  const label = (r: Role | null) => d?.roles.find(x => x.key === r)?.label || '–';
  return (
    <div className="page">
      <div className="page-head"><div><h1>People and access</h1>
        <p className="muted">Everyone, and their role in each workspace. Each workspace's admins control it; the owner has everything everywhere.</p></div></div>
      <PeopleTabs on="access" />
      {(a.error || problem) && <ErrorBox error={a.error || problem} />}
      <div className="filters"><input type="search" placeholder="Search people" value={q} onChange={e => setQ(e.target.value)} aria-label="Search people" /></div>
      <Card>
        {!d ? <Loading /> : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Name</th>{d.workspaces.map(w => <th key={w.key}>{w.name}</th>)}</tr></thead>
              <tbody>{people.map(p => (
                <tr key={p.userId}>
                  <td><strong>{p.name}</strong><div className="tiny muted">{p.email}</div></td>
                  {d.workspaces.map(w => (
                    <td key={w.key}>{p.owner ? <span className="pill">Owner</span>
                      : w.editable && d.isOwner
                        ? <Select value={p.roles[w.key] || ''} onChange={e => set(w.key, p.userId, e.target.value)} aria-label={`${p.name} in ${w.name}`}>
                            <option value="">Not in it</option>{d.roles.map(r => <option key={r.key} value={r.key}>{r.label}</option>)}</Select>
                        : <span className={p.roles[w.key] ? '' : 'muted'}>{p.roles[w.key] ? label(p.roles[w.key]) : 'Not in it'}</span>}</td>
                  ))}
                </tr>
              ))}</tbody>
            </table>
          </div>
        )}
        <p className="tiny muted">{d && !d.isOwner ? 'Only the owner changes roles from here; each workspace\'s admins can also do it on that workspace\'s People page. ' : ''}
          Member Support follows Rep Hub: change those roles in Rep Hub.</p>
      </Card>
    </div>
  );
}

const ACTION: Record<string, string> = {
  'hub.membership.set': 'Changed a role', 'hub.membership.remove': 'Took someone out of a workspace', 'hub.invite': 'Invited someone',
  'hub.invite.resent': 'Sent an invite again', 'hub.sales.assign': 'Gave a lead to someone', 'handoff.updated': 'Updated a hand-off',
  'hub.item.add': 'Added an L10 item', 'hub.item.remove': 'Removed an L10 item', 'hub.meeting.add': 'Set up a meeting', 'hub.meeting.remove': 'Removed a meeting',
  'hub.item.cascade': 'Passed an L10 message to another team', 'hub.l10.agenda': 'Changed the L10 agenda', 'hub.l10.schedule': 'Changed the L10 day, time or link',
  'hub.l10.start': 'Started an L10 meeting', 'hub.l10.end': 'Ended an L10 meeting', 'hub.sales.area': 'Changed a sales area', 'hub.sales.call': 'Logged a call',
  'hub.sales.handoff': 'Handed a member to Member Support', 'hub.sales.settings': 'Changed Sales settings',
};

/* ── Settings: the audit log and system health, for Leadership admins ── */
type SettingsTab = 'audit' | 'health' | 'email' | 'meet';
function SettingsTabs({ on }: { on: SettingsTab }) {
  return (
    <div className="seg tabs" role="tablist" aria-label="Settings">
      <a role="tab" aria-selected={on === 'audit'} className={`seg-link${on === 'audit' ? ' on' : ''}`} {...linkProps('/leadership/settings')}>Audit log</a>
      <a role="tab" aria-selected={on === 'health'} className={`seg-link${on === 'health' ? ' on' : ''}`} {...linkProps('/leadership/settings/health')}>System health</a>
      <a role="tab" aria-selected={on === 'email'} className={`seg-link${on === 'email' ? ' on' : ''}`} {...linkProps('/leadership/settings/email')}>Weekly email</a>
      <a role="tab" aria-selected={on === 'meet'} className={`seg-link${on === 'meet' ? ' on' : ''}`} {...linkProps('/leadership/settings/meet')}>Google Meet</a>
    </div>
  );
}
export function LeadershipSettings({ tab }: { tab: SettingsTab }) {
  return tab === 'health' ? <SystemHealth inSettings /> : tab === 'email' ? <WeeklyEmail /> : tab === 'meet' ? <GoogleMeet /> : <AuditLog inSettings />;
}

/** Google Meet for hub meetings (Jeremy, 16 Dec): a short script in the Symbiz meetings account makes each meeting's link */
function GoogleMeet() {
  type Info = { connected: boolean; email: string; since: string | null; script: string; manifest: string; reads: boolean };
  const info = useLoad(() => api<Info>('/hub/leadership/meet'), []);
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [copied, setCopied] = useState(false);
  const [copied2, setCopied2] = useState(false);
  async function connect(off = false) {
    setBusy(true); setProblem('');
    try {
      if (off) { if (!confirm('Stop making Google Meet links? Meetings already made keep theirs.')) return; await api('/hub/leadership/meet', { method: 'DELETE' }); }
      else await api('/hub/leadership/meet', { method: 'PUT', json: { url } });
      setUrl(''); info.reload();
    } catch (e) { setProblem((e as Error).message); } finally { setBusy(false); }
  }
  const d = info.data;
  return (
    <div className="page">
      <div className="page-head"><div><h1>Settings</h1><p className="muted">Google Meet links for meetings and L10s set up in the hub, made by the Symbiz meetings account, with the team invited.</p></div></div>
      <SettingsTabs on="meet" />
      {(info.error || problem) && <ErrorBox error={info.error || problem} />}
      {!d && info.busy && <Loading />}
      {d && d.connected && (d.reads ? <Card title="Rep meeting attendance is on"><p>The hub reads who was at the rep meeting. The meeting link is set in <a {...linkProps('/pay')}>Pay plan</a>, Meeting attendance.</p></Card> : (
        <Card title="Also read who was at the rep meeting">
          <p className="muted">Set up once, signed in to Google as <strong>{d.email || 'the meetings account'}</strong>. It is free.</p>
          <ol className="steps">
            <li>Open <a href="https://console.cloud.google.com/projectcreate" target="_blank" rel="noreferrer">a new Google Cloud project</a>, name it Symbiz Hub, and create it.</li>
            <li>In that project turn on two APIs: <a href="https://console.cloud.google.com/apis/library/meet.googleapis.com" target="_blank" rel="noreferrer">Google Meet REST API</a> and <a href="https://console.cloud.google.com/apis/library/calendar-json.googleapis.com" target="_blank" rel="noreferrer">Google Calendar API</a>.</li>
            <li>Open <a href="https://console.cloud.google.com/auth/overview" target="_blank" rel="noreferrer">Google Auth Platform</a>, press Get started, and choose <strong>Internal</strong> as the audience.</li>
            <li>Copy the <strong>project number</strong> from the project&apos;s home page. In the Apps Script project: <strong>Project Settings → Change project</strong>, and paste it.</li>
            <li>Also in Project Settings, tick <strong>Show &quot;appsscript.json&quot;</strong>. In the editor, replace that file with this one: <button className="btn small" onClick={() => { navigator.clipboard.writeText(d.manifest).then(() => setCopied2(true)); }}>{copied2 ? 'Copied' : 'Copy appsscript.json'}</button></li>
            <li>Replace the script itself with the new one: <button className="btn small" onClick={() => { navigator.clipboard.writeText(d.script).then(() => setCopied(true)); }}>{copied ? 'Copied' : 'Copy the script'}</button></li>
            <li><strong>Deploy → Manage deployments → Edit → New version → Deploy</strong>, and allow the access Google asks for. The web app URL stays the same.</li>
            <li>Paste the same web app URL here, so the hub checks the new version.</li>
          </ol>
          <form className="inline-form" onSubmit={e => { e.preventDefault(); connect(); }}>
            <input value={url} onChange={e => setUrl(e.target.value)} placeholder="https://script.google.com/macros/s/…/exec" aria-label="Web app URL again" style={{ flex: 1, minWidth: 0 }} />
            <button className="btn primary" disabled={busy || !url.trim()}>{busy ? 'Checking…' : 'Check'}</button>
          </form>
        </Card>))}
      {d && (d.connected ? (
        <Card title="Google Meet is on" action={<button className="btn ghost" disabled={busy} onClick={() => connect(true)}>Switch off</button>}>
          <p>New meetings and L10s without a link get a Google Meet from <strong>{d.email || 'the meetings account'}</strong>, on its calendar, with the team invited.{d.since ? <span className="muted"> Connected {fmtDate(d.since)}.</span> : null}</p>
          <p className="muted small">To move it to another Google account, switch off, then set the script up in that account.</p>
        </Card>
      ) : (
        <Card title="Connect the meetings account">
          <ol className="steps">
            <li>Sign in to Google as <strong>accounting@symbiz.org</strong> and open <a href="https://script.google.com/home/projects/create" target="_blank" rel="noreferrer">a new Apps Script project</a>.</li>
            <li>Replace everything in it with the script below. <button className="btn small" onClick={() => { navigator.clipboard.writeText(d.script).then(() => setCopied(true)); }}>{copied ? 'Copied' : 'Copy the script'}</button></li>
            <li>On the left, <strong>Services (+)</strong> → <strong>Google Calendar API</strong> → <strong>Add</strong>.</li>
            <li><strong>Deploy → New deployment</strong> → type <strong>Web app</strong>. Execute as: <strong>Me</strong>. Who has access: <strong>Anyone</strong>. Deploy, and allow the access Google asks for.</li>
            <li>Copy the <strong>Web app URL</strong> and paste it here.</li>
          </ol>
          <form className="inline-form" onSubmit={e => { e.preventDefault(); connect(); }}>
            <input value={url} onChange={e => setUrl(e.target.value)} placeholder="https://script.google.com/macros/s/…/exec" aria-label="Web app URL" />
            <button className="btn primary" disabled={busy || !url.trim()}>{busy ? 'Checking…' : 'Connect'}</button>
          </form>
          <details style={{ marginTop: 12 }}><summary className="small">See the script</summary><pre className="code-block" style={{ maxHeight: 320, overflow: 'auto', fontSize: 12 }}>{d.script}</pre></details>
          <p className="muted small">Until it is connected, meetings work as before: paste a link in by hand.</p>
        </Card>
      ))}
    </div>
  );
}

/** The Monday email to Leadership's admins: on or off, who gets it, and what it looks like */
function WeeklyEmail() {
  type Info = { on: boolean; recipients: { id: string; name: string; email: string }[]; last: { at: string; sent: { to: string; ok: boolean }[] } | null; mail: boolean };
  const info = useLoad(() => api<Info>('/hub/leadership/weekly-email'), []);
  const [html, setHtml] = useState('');
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [problem, setProblem] = useState('');
  async function act(what: 'on' | 'preview' | 'send') {
    setBusy(what); setMsg(''); setProblem('');
    try {
      if (what === 'on') { const r = await api<{ on: boolean }>('/hub/leadership/weekly-email', { method: 'PUT', json: { on: !info.data?.on } }); info.set({ ...info.data!, on: r.on }); }
      if (what === 'preview') setHtml((await api<{ html: string }>('/hub/leadership/weekly-email/preview')).html);
      if (what === 'send') setMsg(`Sent to ${(await api<{ to: string }>('/hub/leadership/weekly-email/send-me', { method: 'POST', body: '{}' })).to}.`);
    } catch (e) { setProblem((e as Error).message); } finally { setBusy(''); }
  }
  const d = info.data;
  return (
    <div className="page">
      <div className="page-head"><div><h1>Settings</h1><p className="muted">A Monday email to Leadership's admins: last week's scorecards, who on the team may need a word, and who used the apps.</p></div></div>
      <SettingsTabs on="email" />
      {(info.error || problem) && <ErrorBox error={info.error || problem} />}
      {!d && info.busy && <Loading />}
      {d && (
        <Card title="Weekly email" action={<button className={`btn${d.on ? '' : ' primary'}`} disabled={!!busy} onClick={() => act('on')}>{d.on ? 'Switch off' : 'Switch on'}</button>}>
          <p>{d.on ? <>On: sent every <strong>Monday morning</strong> to:</> : <>Off. Once switched on it goes every <strong>Monday morning</strong> to:</>}</p>
          <ul>{d.recipients.map(r => <li key={r.id}>{r.name} <span className="muted">· {r.email}</span></li>)}</ul>
          <p className="muted small">Everyone who is an Admin in Leadership, and the hub owner. Change who is an Admin on People &amp; access.</p>
          {!d.mail && <p className="alert">Email is not set up on this site, so nothing can be sent.</p>}
          {d.last && <p className="muted small">Last sent {fmtDate(d.last.at)} to {d.last.sent.filter(x => x.ok).map(x => x.to).join(', ') || 'nobody'}.</p>}
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <button className="btn" disabled={!!busy} onClick={() => act('preview')}>{busy === 'preview' ? 'Building…' : 'Preview this week\'s email'}</button>
            <button className="btn" disabled={!!busy || !d.mail} onClick={() => act('send')}>{busy === 'send' ? 'Sending…' : 'Send me a copy now'}</button>
          </div>
          {msg && <p className="small">{msg}</p>}
        </Card>
      )}
      {html && (
        <Card title="Preview" action={<button className="linkish" onClick={() => setHtml('')}>Close</button>}>
          <iframe title="Weekly email preview" srcDoc={html} sandbox="" style={{ width: '100%', height: 900, border: '1px solid var(--line)', borderRadius: 6, background: '#fff' }} />
        </Card>
      )}
    </div>
  );
}

export function AuditLog({ inSettings = false }: { inSettings?: boolean }) {
  const [q, setQ] = useState('');
  const [search, setSearch] = useState('');
  const [more, setMore] = useState<AuditEntry[]>([]);
  const [problem, setProblem] = useState('');
  const log = useLoad(() => { setMore([]); return api<{ entries: AuditEntry[]; more: boolean }>(`/hub/leadership/audit?q=${encodeURIComponent(search)}`); }, [search]);
  const [hasMore, setHasMore] = useState(true);
  const rows = [...(log.data?.entries || []), ...more];
  async function loadMore() {
    const last = rows[rows.length - 1]; if (!last) return;
    try {
      const r = await api<{ entries: AuditEntry[]; more: boolean }>(`/hub/leadership/audit?q=${encodeURIComponent(search)}&before=${last.id}`);
      setMore(m => [...m, ...r.entries]); setHasMore(r.more);
    } catch (e) { setProblem((e as Error).message); }
  }
  const detail = (d: unknown) => d == null ? '' : typeof d === 'string' ? d
    : Object.entries(d as Record<string, unknown>).filter(([, v]) => v != null && v !== '').map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' · ');
  return (
    <div className="page">
      <div className="page-head"><div><h1>{inSettings ? 'Settings' : 'Audit log'}</h1><p className="muted">Every change, with who made it and when, newest first.</p></div></div>
      {inSettings && <SettingsTabs on="audit" />}
      {(log.error || problem) && <ErrorBox error={log.error || problem} />}
      <form className="filters" onSubmit={e => { e.preventDefault(); setSearch(q); setHasMore(true); }}>
        <input type="search" placeholder="Search by person, action or detail" value={q} onChange={e => setQ(e.target.value)} aria-label="Search the log" />
        <button className="btn">Search</button>
      </form>
      <Card>
        {!log.data ? <Loading /> : !rows.length ? <p className="muted">Nothing found.</p> : <>
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>When</th><th>Who</th><th>What</th><th>Detail</th></tr></thead>
              <tbody>{rows.map(e => (
                <tr key={e.id}>
                  <td className="nowrap small">{fmtDate(e.at)} {new Date(e.at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })}</td>
                  <td>{e.who}</td>
                  <td>{ACTION[e.action] || e.action}<div className="tiny muted">{e.action}</div></td>
                  <td className="small muted audit-detail">{detail(e.detail)}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
          {(more.length ? hasMore : log.data.more) && <button className="btn" onClick={loadMore}>Show older</button>}
        </>}
      </Card>
    </div>
  );
}

/* ── System health: what has gone wrong, for Leadership admins ── */
interface Outbox { waiting: number; failed: number; oldest: string | null; error: string | null }
interface ErrorGroup { id: string; source: string; status: number | null; count: number; people: number; first: string; last: string; place: string; message: string; stack: string }
export function SystemHealth({ inSettings = false }: { inSettings?: boolean }) {
  const [days, setDays] = useState(7);
  const log = useLoad(() => api<{ days: number; total: number; capped?: boolean; groups: ErrorGroup[]; outbox?: Outbox }>(`/hub/leadership/errors?days=${days}`), [days]);
  const [open, setOpen] = useState('');
  const when = (d: string) => new Date(d).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const g = log.data?.groups || [];
  return (
    <div className="page">
      <div className="page-head">
        <div><h1>{inSettings ? 'Settings' : 'System health'}</h1><p className="muted">Faults on the server and crashes in people's browsers, grouped. Refusals (no access, a bad date) are not faults and are not listed.</p></div>
        <div className="head-actions">
          <Select value={days} onChange={e => setDays(Number(e.target.value))} aria-label="Period">
            <option value={1}>Last 24 hours</option><option value={7}>Last 7 days</option><option value={30}>Last 30 days</option></Select>
          <button className="btn" onClick={log.reload} disabled={log.busy}><Icon name="refresh" size={16} /> Refresh</button>
        </div>
      </div>
      {inSettings && <SettingsTabs on="health" />}
      {log.error && <ErrorBox error={log.error} retry={log.reload} />}
      {log.data && <div className="stats">
        <Stat label="Faults" value={log.data.total.toLocaleString() + (log.data.capped ? '+' : '')} tone={log.data.total ? 'warn' : undefined} />
        <Stat label="Different problems" value={g.length} />
        <Stat label="On the server" value={g.filter(x => x.source === 'server').reduce((s, x) => s + x.count, 0)} />
        <Stat label="In browsers" value={g.filter(x => x.source === 'browser').reduce((s, x) => s + x.count, 0)} />
      </div>}
      {log.data?.outbox && (() => {
        const o = log.data.outbox; const stale = o.oldest && Date.now() - new Date(o.oldest).getTime() > 30 * 60e3;
        if (!stale && !o.failed) return null;
        return <Card><p style={{ margin: 0 }}><strong>Emails not going out.</strong>{' '}
          {stale ? `${o.waiting.toLocaleString()} waiting to send, the oldest since ${when(o.oldest as string)}. ` : ''}
          {o.failed ? `${o.failed.toLocaleString()} failed in the last 30 days${o.error ? `: ${o.error}` : ''}.` : ''}</p>
          <p className="small muted" style={{ margin: '6px 0 0' }}>Rep Hub sends through the Google account set up for email. If this stays, check that account's app password.</p></Card>;
      })()}
      <Card>
        {!log.data ? <Loading /> : !g.length ? <p className="muted">Nothing has gone wrong in this period.</p> : (
          <div className="table-wrap">
            <table className="table hover">
              <thead><tr><th>Problem</th><th>Where</th><th className="right">Times</th><th className="right">People</th><th>Last seen</th></tr></thead>
              <tbody>{g.map(x => [
                <tr key={x.id} onClick={() => setOpen(open === x.id ? '' : x.id)} tabIndex={0} onKeyDown={e => { if (e.key === 'Enter') setOpen(open === x.id ? '' : x.id); }}>
                  <td style={{ maxWidth: 420, whiteSpace: 'normal' }}><span className={`tag ${x.source === 'server' ? 'state' : ''}`}>{x.source === 'server' ? 'Server' : 'Browser'}</span> {x.message}</td>
                  <td className="small" style={{ whiteSpace: 'normal', maxWidth: 260 }}>{x.place.split(' · ')[0]}</td>
                  <td className="right">{x.count}</td><td className="right">{x.people}</td><td className="nowrap small">{when(x.last)}</td>
                </tr>,
                open === x.id && <tr key={x.id + '-d'}><td colSpan={5}><div className="small muted">First seen {when(x.first)}{x.status ? ` · answer ${x.status}` : ''}</div>
                  {x.place.includes(' · ') && <div className="tiny muted">{x.place.split(' · ').slice(1).join(' · ')}</div>}
                  {x.stack && <pre className="tiny pre" style={{ maxHeight: 240, overflow: 'auto', background: 'var(--surface-2)', padding: 10 }}>{x.stack}</pre>}</td></tr>,
              ])}</tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
