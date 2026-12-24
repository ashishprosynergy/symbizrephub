import { useEffect, useMemo, useState } from 'react';
import { api, type Lead, type LeadHistory, type SalesTeam } from '../api';
import { ago, Card, ErrorBox, fmtDate, Icon, Loading, Select } from '../ui';
import { areaFilter, download, toCsv, useLeads, useTeam } from './data';
import { LeadHandoff } from './Handoffs';
import { DateField } from '../datepick';

const param = (k: string) => new URLSearchParams(window.location.search).get(k) || '';

/** "Whose leads": my area, everyone, or one person's area */
export function AreaSelect({ team, value, onChange }: { team: SalesTeam | null; value: string; onChange: (v: string) => void }) {
  if (!team) return null;
  return (
    <Select value={value} onChange={e => onChange(e.target.value)} aria-label="Whose leads">
      <option value="mine">{team.myStates.length ? `My area (${team.myStates.join(', ')})` : 'My area (not set: all leads)'}</option>
      <option value="all">Everyone's leads</option>
      {team.people.filter(p => p.states.length).map(p => <option key={p.userId} value={p.userId}>{p.name}'s area ({p.states.join(', ')})</option>)}
    </Select>
  );
}
/** Dale, 8 Dec: leads missing what a rep needs to reach them */
const GAPS: Record<string, [string, (l: Lead) => boolean]> = {
  phone: ['No phone', l => !l.phone], email: ['No email', l => !l.email], state: ['No state', l => !l.state],
  address: ['No address', l => !(l.street.trim() && (l.city.trim() || l.zip.trim()))], rep: ['No sales rep', l => !l.salesRepId],
};

export const defaultArea = (team: SalesTeam | null) => (team && team.myStates.length ? 'mine' : 'all');

export function Leads() {
  const { data, error, busy, reload } = useLeads();
  const team = useTeam();
  const [text, setText] = useState('');
  const [status, setStatus] = useState(param('status'));
  const [state, setState] = useState(param('state'));
  const [gap, setGap] = useState(GAPS[param('gap')] ? param('gap') : '');
  const [area, setArea] = useState<string | null>(null);
  const [open, setOpen] = useState<Lead | null>(null);
  const who = area ?? (param('status') || param('state') || param('gap') || param('open') ? 'all' : defaultArea(team));

  const leads = data?.leads || [];
  // From search: ?open=<lead id> opens that lead once the list is in
  const [wanted, setWanted] = useState(param('open'));
  useEffect(() => {
    if (!wanted || !data) return;
    const l = data.leads.find(x => x.id === wanted);
    if (l) setOpen(l);
    setWanted('');
  }, [wanted, data]);
  const statuses = useMemo(() => [...new Set(leads.map(l => l.status).filter(Boolean))].sort(), [leads]);
  const states = useMemo(() => [...new Set(leads.map(l => l.state).filter(Boolean))].sort(), [leads]);
  const shown = useMemo(() => {
    const t = text.trim().toLowerCase();
    const inArea = areaFilter(team, who);
    return leads.filter(l => inArea(l) &&
      (!status || (status === '(none)' ? !l.status : l.status === status)) &&
      (!state || (state === '(none)' ? !l.state : l.state === state)) && (!gap || GAPS[gap][1](l)) &&
      (!t || [l.name, l.business, l.email, l.phone, l.city, l.source].some(v => v.toLowerCase().includes(t))));
  }, [leads, text, status, state, gap, team, who]);

  const exportCsv = () => download(`symbiz-leads-${new Date().toISOString().slice(0, 10)}.csv`, toCsv(shown.map(l => ({
    Name: l.name, Business: l.business, Email: l.email, Phone: l.phone, Street: l.street, City: l.city, State: l.state, Zip: l.zip,
    Status: l.status, Source: l.source, 'Lead since': l.since, 'Sales rep': l.salesRep, 'Follow-up': l.followUp,
  }))));

  return (
    <div className="page">
      <div className="page-head">
        <div><h1>Leads</h1><p className="muted">Every open lead in Zoho, newest first. Open one to see past contact or log a call, visit or email.</p></div>
        <div className="head-actions">
          <button className="btn" onClick={reload} disabled={busy}><Icon name="refresh" size={16} /> Refresh</button>
          <button className="btn" onClick={exportCsv} disabled={!shown.length}><Icon name="download" size={16} /> Export CSV</button>
        </div>
      </div>

      <div className="filters">
        <label className="search"><Icon name="search" size={16} />
          <input type="search" placeholder="Search name, business, email, phone, town" value={text} onChange={e => setText(e.target.value)} aria-label="Search leads" /></label>
        <AreaSelect team={team} value={who} onChange={setArea} />
        <Select value={status} onChange={e => setStatus(e.target.value)} aria-label="Status">
          <option value="">Every status</option>{statuses.map(s => <option key={s}>{s}</option>)}<option value="(none)">No status</option>
        </Select>
        <Select value={state} onChange={e => setState(e.target.value)} aria-label="State">
          <option value="">Every state</option>{states.map(s => <option key={s}>{s}</option>)}<option value="(none)">No state</option>
        </Select>
        <Select value={gap} onChange={e => setGap(e.target.value)} aria-label="Missing">
          <option value="">Missing data: show all</option>{Object.entries(GAPS).map(([k, [label]]) => <option key={k} value={k}>{label}</option>)}
        </Select>
        {(text || status || state || gap) && <button className="linkish" onClick={() => { setText(''); setStatus(''); setState(''); setGap(''); }}>Clear</button>}
      </div>

      {error && <ErrorBox error={error} retry={reload} />}
      {!data ? <Loading label="Reading leads from Zoho…" /> : (
        <Card title={`${shown.length.toLocaleString()} of ${leads.length.toLocaleString()} leads`}>
          <div className="table-wrap">
            <table className="table hover">
              <thead><tr><th>Name</th><th>Business</th><th>Phone</th><th>Where</th><th>Status</th><th>Follow-up</th><th>Added</th></tr></thead>
              <tbody>
                {shown.slice(0, 500).map(l => (
                  <tr key={l.id} onClick={() => setOpen(l)} tabIndex={0} onKeyDown={e => { if (e.key === 'Enter') setOpen(l); }}>
                    <td><strong>{l.name}</strong></td>
                    <td>{l.business}</td>
                    <td className="nowrap">{l.phone || <span className="muted">–</span>}</td>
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
  const [hist, setHist] = useState<LeadHistory | null>(null);
  const [histErr, setHistErr] = useState('');
  const [logging, setLogging] = useState(false);
  const loadCalls = () => { setHistErr(''); api<LeadHistory>(`/hub/sales/leads/${l.id}/history`).then(setHist)
    .catch(e => { setHistErr((e as Error).message); setHist({ entries: [], internalNotes: '', leadNotes: '', partial: true }); }); };
  useEffect(() => { setHist(null); loadCalls(); }, [l.id]);   // eslint-disable-line react-hooks/exhaustive-deps
  // Esc closes it, as every other pop-up does
  useEffect(() => { const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); }; document.addEventListener('keydown', k); return () => document.removeEventListener('keydown', k); }, [onClose]);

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
        {canLog && !logging && <button className="btn primary wide" onClick={() => setLogging(true)}>Log contact</button>}
        {logging && team && <LogCall lead={l} team={team} statuses={statuses} onCancel={() => setLogging(false)}
          onDone={() => { setLogging(false); loadCalls(); onLogged(); }} />}
        <LeadHandoff lead={l} canHand={canLog} />
        <dl className="facts">{rows.filter(r => r[1]).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
        <h3 className="drawer-h">Past contact</h3>
        {!hist ? <Loading label="Reading past contact from Zoho…" /> : <>
          {histErr && <div className="alert" role="alert">{histErr}</div>}
          {hist.partial && !histErr && <p className="tiny muted">Some of Zoho's history could not be read just now; what was found is shown.</p>}
          {!hist.entries.length ? <p className="muted small">No calls, visits, emails or notes on this lead yet.</p> : (
            <ul className="rows">
              {hist.entries.map(c => (
                <li key={c.id}><div style={{ minWidth: 0 }}><strong>{c.kind}</strong>{c.result && <span className="muted"> · {c.result}</span>}
                  {!c.result && c.title && <span className="muted"> · {c.title}</span>}
                  {c.notes && <div className="small" style={{ whiteSpace: 'pre-wrap' }}>{c.notes}</div>}
                  <div className="tiny muted">{[c.by, c.at && fmtDate(c.at)].filter(Boolean).join(' · ')}</div></div></li>
              ))}
            </ul>
          )}
          {hist.internalNotes && <><h3 className="drawer-h">Internal notes (Zoho)</h3><p className="small" style={{ whiteSpace: 'pre-wrap' }}>{hist.internalNotes}</p></>}
          {hist.leadNotes && <><h3 className="drawer-h">Lead notes (Zoho)</h3><p className="small" style={{ whiteSpace: 'pre-wrap' }}>{hist.leadNotes}</p></>}
        </>}
      </aside>
    </div>
  );
}

function LogCall({ lead, team, statuses, onCancel, onDone }:
  { lead: Lead; team: SalesTeam; statuses: string[]; onCancel: () => void; onDone: () => void }) {
  const kinds = team.contactKinds?.length ? team.contactKinds : ['Phone call'];
  const [kind, setKind] = useState(kinds[0]);
  const results = team.resultsByKind?.[kind] || team.callResults;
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
        kind, result, notes, at: new Date(at).toISOString(), minutes: kind === 'Phone call' ? Number(minutes) || 0 : 0,
        status: status !== lead.status ? status : '', followUp: followUp !== (lead.followUp || '') ? followUp : '' } });
      if (out.warning) window.alert(out.warning);
      onDone();
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  }
  return (
    <form className="logcall" onSubmit={save}>
      <label>How were you in touch?<Select value={kind} onChange={e => { setKind(e.target.value); if (!(team.resultsByKind?.[e.target.value] || []).includes(result)) setResult(''); }}>
        {kinds.map(k => <option key={k}>{k}</option>)}</Select></label>
      <label>How did it go?<Select value={result} onChange={e => setResult(e.target.value)} required>
        <option value="">Choose…</option>{results.map(r => <option key={r}>{r}</option>)}</Select></label>
      <label>Notes<textarea rows={3} value={notes} onChange={e => setNotes(e.target.value)} placeholder="What was said, what happens next" /></label>
      <div className="two">
        <label>When<DateField time value={at} onChange={setAt} required aria-label="When" /></label>
        {kind === 'Phone call' && <label>Minutes<input type="number" min={0} max={600} value={minutes} onChange={e => setMinutes(e.target.value)} placeholder="0" /></label>}
      </div>
      <div className="two">
        <label>Lead status<Select value={status} onChange={e => setStatus(e.target.value)}>
          {!lead.status && <option value="">No status</option>}
          {statuses.map(s => <option key={s}>{s}</option>)}</Select></label>
        <label>Follow-up date<DateField value={followUp} onChange={setFollowUp} aria-label="Follow-up date" placeholder="No follow-up" /></label>
      </div>
      {error && <div className="alert" role="alert">{error}</div>}
      <div className="row-end">
        <button type="button" className="btn ghost" onClick={onCancel}>Cancel</button>
        <button className="btn primary" disabled={busy}>{busy ? 'Saving to Zoho…' : kind === 'Phone call' ? 'Save call' : 'Save'}</button>
      </div>
      <p className="tiny muted">{kind === 'Phone call' ? 'Saved in Zoho as a call on this lead' : 'Saved in Zoho as a note on this lead'}, with your name, and added to the top of the lead's Internal Notes so it shows in the Leads list.</p>
    </form>
  );
}
