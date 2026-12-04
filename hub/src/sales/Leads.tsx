import { useEffect, useMemo, useState } from 'react';
import { api, type Lead, type LoggedCall, type SalesTeam } from '../api';
import { ago, Card, ErrorBox, fmtDate, Icon, Loading } from '../ui';
import { areaFilter, download, toCsv, useLeads, useTeam } from './data';
import { LeadHandoff } from './Handoffs';

const param = (k: string) => new URLSearchParams(window.location.search).get(k) || '';

/** "Whose leads": my area, everyone, or one person's area */
export function AreaSelect({ team, value, onChange }: { team: SalesTeam | null; value: string; onChange: (v: string) => void }) {
  if (!team) return null;
  return (
    <select value={value} onChange={e => onChange(e.target.value)} aria-label="Whose leads">
      <option value="mine">{team.myStates.length ? `My area (${team.myStates.join(', ')})` : 'My area (not set: all leads)'}</option>
      <option value="all">Everyone's leads</option>
      {team.people.filter(p => p.states.length).map(p => <option key={p.userId} value={p.userId}>{p.name}'s area ({p.states.join(', ')})</option>)}
    </select>
  );
}
export const defaultArea = (team: SalesTeam | null) => (team && team.myStates.length ? 'mine' : 'all');

export function Leads() {
  const { data, error, busy, reload } = useLeads();
  const team = useTeam();
  const [text, setText] = useState('');
  const [status, setStatus] = useState(param('status'));
  const [state, setState] = useState(param('state'));
  const [area, setArea] = useState<string | null>(null);
  const [open, setOpen] = useState<Lead | null>(null);
  const who = area ?? (param('status') || param('state') ? 'all' : defaultArea(team));

  const leads = data?.leads || [];
  const statuses = useMemo(() => [...new Set(leads.map(l => l.status).filter(Boolean))].sort(), [leads]);
  const states = useMemo(() => [...new Set(leads.map(l => l.state).filter(Boolean))].sort(), [leads]);
  const shown = useMemo(() => {
    const t = text.trim().toLowerCase();
    const inArea = areaFilter(team, who);
    return leads.filter(l => inArea(l) &&
      (!status || (status === '(none)' ? !l.status : l.status === status)) &&
      (!state || (state === '(none)' ? !l.state : l.state === state)) &&
      (!t || [l.name, l.business, l.email, l.phone, l.city, l.source].some(v => v.toLowerCase().includes(t))));
  }, [leads, text, status, state, team, who]);

  const exportCsv = () => download(`symbiz-leads-${new Date().toISOString().slice(0, 10)}.csv`, toCsv(shown.map(l => ({
    Name: l.name, Business: l.business, Email: l.email, Phone: l.phone, Street: l.street, City: l.city, State: l.state, Zip: l.zip,
    Status: l.status, Source: l.source, 'Lead since': l.since, 'Sales rep': l.salesRep, 'Follow-up': l.followUp,
  }))));

  return (
    <div className="page">
      <div className="page-head">
        <div><h1>Leads</h1><p className="muted">Every open lead in Zoho, newest first. Open one to log a call.</p></div>
        <div className="head-actions">
          <button className="btn" onClick={reload} disabled={busy}><Icon name="refresh" size={16} /> Refresh</button>
          <button className="btn" onClick={exportCsv} disabled={!shown.length}><Icon name="download" size={16} /> Export CSV</button>
        </div>
      </div>

      <div className="filters">
        <label className="search"><Icon name="search" size={16} />
          <input type="search" placeholder="Search name, business, email, phone, town" value={text} onChange={e => setText(e.target.value)} aria-label="Search leads" /></label>
        <AreaSelect team={team} value={who} onChange={setArea} />
        <select value={status} onChange={e => setStatus(e.target.value)} aria-label="Status">
          <option value="">Every status</option>{statuses.map(s => <option key={s}>{s}</option>)}<option value="(none)">No status</option>
        </select>
        <select value={state} onChange={e => setState(e.target.value)} aria-label="State">
          <option value="">Every state</option>{states.map(s => <option key={s}>{s}</option>)}<option value="(none)">No state</option>
        </select>
        {(text || status || state) && <button className="linkish" onClick={() => { setText(''); setStatus(''); setState(''); }}>Clear</button>}
      </div>

      {error && <ErrorBox error={error} retry={reload} />}
      {!data ? <Loading label="Reading leads from Zoho…" /> : (
        <Card title={`${shown.length.toLocaleString()} of ${leads.length.toLocaleString()} leads`}>
          <div className="table-wrap">
            <table className="table hover">
              <thead><tr><th>Name</th><th>Business</th><th>Where</th><th>Status</th><th>Follow-up</th><th>Added</th></tr></thead>
              <tbody>
                {shown.slice(0, 500).map(l => (
                  <tr key={l.id} onClick={() => setOpen(l)} tabIndex={0} onKeyDown={e => { if (e.key === 'Enter') setOpen(l); }}>
                    <td><strong>{l.name}</strong></td>
                    <td>{l.business}</td>
                    <td>{[l.city, l.state].filter(Boolean).join(', ') || <span className="muted">–</span>}</td>
                    <td>{l.status ? <span className="tag">{l.status}</span> : <span className="muted">–</span>}</td>
                    <td className="nowrap">{l.followUp ? fmtDate(l.followUp) : <span className="muted">–</span>}</td>
                    <td className="nowrap muted">{ago(l.created)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {shown.length > 500 && <p className="tiny muted">Showing the first 500. Search or filter to narrow it down, or export them all.</p>}
          {!shown.length && <p className="muted">No leads match.</p>}
        </Card>
      )}
      {open && <LeadPanel lead={open} statuses={statuses} onClose={() => setOpen(null)} onLogged={reload} />}
    </div>
  );
}

const localNow = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };

export function LeadPanel({ lead: l, statuses, onClose, onLogged }:
  { lead: Lead; statuses: string[]; onClose: () => void; onLogged: () => void }) {
  const team = useTeam();
  const canLog = !!team && team.myRole !== 'viewer';
  const [calls, setCalls] = useState<LoggedCall[] | null>(null);
  const [logging, setLogging] = useState(false);
  const loadCalls = () => api<LoggedCall[]>(`/hub/sales/leads/${l.id}/calls`).then(setCalls).catch(() => setCalls([]));
  useEffect(() => { loadCalls(); }, [l.id]);   // eslint-disable-line react-hooks/exhaustive-deps

  const rows: [string, React.ReactNode][] = [
    ['Business', l.business], ['Status', l.status], ['Source', l.source],
    ['Phone', l.phone && <a href={`tel:${l.phone}`}>{l.phone}</a>], ['Email', l.email && <a href={`mailto:${l.email}`}>{l.email}</a>],
    ['Address', l.address], ['Lead since', fmtDate(l.since)], ['Sales rep', l.salesRep || 'Not assigned'],
    ['Follow-up', fmtDate(l.followUp)], ['Last activity', fmtDate(l.lastActivity)],
  ];
  return (
    <div className="drawer-back" onClick={onClose}>
      <aside className="drawer" role="dialog" aria-label={l.name} onClick={e => e.stopPropagation()}>
        <header><h2>{l.name}</h2><button className="btn ghost small" onClick={onClose} aria-label="Close">Close</button></header>
        {canLog && !logging && <button className="btn primary wide" onClick={() => setLogging(true)}>Log a call</button>}
        {logging && team && <LogCall lead={l} team={team} statuses={statuses} onCancel={() => setLogging(false)}
          onDone={() => { setLogging(false); loadCalls(); onLogged(); }} />}
        <LeadHandoff lead={l} canHand={canLog} />
        <dl className="facts">{rows.filter(r => r[1]).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
        <h3 className="drawer-h">Calls logged here</h3>
        {!calls ? <Loading /> : !calls.length ? <p className="muted small">No calls logged from the hub yet.</p> : (
          <ul className="rows">
            {calls.map(c => (
              <li key={c.id}><div><strong>{c.result}</strong>{c.notes && <div className="small">{c.notes}</div>}
                <div className="tiny muted">{c.by} · {fmtDate(c.at)}</div></div></li>
            ))}
          </ul>
        )}
      </aside>
    </div>
  );
}

function LogCall({ lead, team, statuses, onCancel, onDone }:
  { lead: Lead; team: SalesTeam; statuses: string[]; onCancel: () => void; onDone: () => void }) {
  const [result, setResult] = useState('');
  const [notes, setNotes] = useState('');
  const [at, setAt] = useState(localNow());
  const [minutes, setMinutes] = useState('');
  const [status, setStatus] = useState(lead.status);
  const [followUp, setFollowUp] = useState(lead.followUp || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function save(e: React.FormEvent) {
    e.preventDefault(); setBusy(true); setError('');
    try {
      const out = await api<{ warning?: string }>(`/hub/sales/leads/${lead.id}/calls`, { method: 'POST', json: {
        result, notes, at: new Date(at).toISOString(), minutes: Number(minutes) || 0,
        status: status !== lead.status ? status : '', followUp: followUp !== (lead.followUp || '') ? followUp : '' } });
      if (out.warning) window.alert(out.warning);
      onDone();
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  }
  return (
    <form className="logcall" onSubmit={save}>
      <label>How did it go?<select value={result} onChange={e => setResult(e.target.value)} required>
        <option value="">Choose…</option>{team.callResults.map(r => <option key={r}>{r}</option>)}</select></label>
      <label>Notes<textarea rows={3} value={notes} onChange={e => setNotes(e.target.value)} placeholder="What was said, what happens next" /></label>
      <div className="two">
        <label>When<input type="datetime-local" value={at} onChange={e => setAt(e.target.value)} required /></label>
        <label>Minutes<input type="number" min={0} max={600} value={minutes} onChange={e => setMinutes(e.target.value)} placeholder="0" /></label>
      </div>
      <div className="two">
        <label>Lead status<select value={status} onChange={e => setStatus(e.target.value)}>
          {!lead.status && <option value="">No status</option>}
          {statuses.map(s => <option key={s}>{s}</option>)}</select></label>
        <label>Follow-up date<input type="date" value={followUp} onChange={e => setFollowUp(e.target.value)} /></label>
      </div>
      {error && <div className="alert" role="alert">{error}</div>}
      <div className="row-end">
        <button type="button" className="btn ghost" onClick={onCancel}>Cancel</button>
        <button className="btn primary" disabled={busy}>{busy ? 'Saving to Zoho…' : 'Save call'}</button>
      </div>
      <p className="tiny muted">Saved in Zoho as a call on this lead, with your name in the notes.</p>
    </form>
  );
}
