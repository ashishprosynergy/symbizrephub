import { useMemo, useState } from 'react';
import type { Lead } from '../api';
import { ago, Card, ErrorBox, fmtDate, Icon, Loading } from '../ui';
import { download, toCsv, useLeads } from './data';

const param = (k: string) => new URLSearchParams(window.location.search).get(k) || '';

export function Leads() {
  const { data, error, busy, reload } = useLeads();
  const [text, setText] = useState('');
  const [status, setStatus] = useState(param('status'));
  const [state, setState] = useState(param('state'));
  const [open, setOpen] = useState<Lead | null>(null);

  const leads = data?.leads || [];
  const statuses = useMemo(() => [...new Set(leads.map(l => l.status).filter(Boolean))].sort(), [leads]);
  const states = useMemo(() => [...new Set(leads.map(l => l.state).filter(Boolean))].sort(), [leads]);
  const shown = useMemo(() => {
    const t = text.trim().toLowerCase();
    return leads.filter(l =>
      (!status || (status === '(none)' ? !l.status : l.status === status)) &&
      (!state || (state === '(none)' ? !l.state : l.state === state)) &&
      (!t || [l.name, l.business, l.email, l.phone, l.city, l.source].some(v => v.toLowerCase().includes(t))));
  }, [leads, text, status, state]);

  const exportCsv = () => download(`symbiz-leads-${new Date().toISOString().slice(0, 10)}.csv`, toCsv(shown.map(l => ({
    Name: l.name, Business: l.business, Email: l.email, Phone: l.phone, Street: l.street, City: l.city, State: l.state, Zip: l.zip,
    Status: l.status, Source: l.source, 'Lead since': l.since, 'Sales rep': l.salesRep, 'Follow-up': l.followUp,
  }))));

  return (
    <div className="page">
      <div className="page-head">
        <div><h1>Leads</h1><p className="muted">Every open lead in Zoho, newest first.</p></div>
        <div className="head-actions">
          <button className="btn" onClick={reload} disabled={busy}><Icon name="refresh" size={16} /> Refresh</button>
          <button className="btn" onClick={exportCsv} disabled={!shown.length}><Icon name="download" size={16} /> Export CSV</button>
        </div>
      </div>

      <div className="filters">
        <label className="search"><Icon name="search" size={16} />
          <input type="search" placeholder="Search name, business, email, phone, town" value={text} onChange={e => setText(e.target.value)} aria-label="Search leads" /></label>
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
              <thead><tr><th>Name</th><th>Business</th><th>Where</th><th>Status</th><th>Source</th><th>Added</th></tr></thead>
              <tbody>
                {shown.slice(0, 500).map(l => (
                  <tr key={l.id} onClick={() => setOpen(l)} tabIndex={0} onKeyDown={e => { if (e.key === 'Enter') setOpen(l); }}>
                    <td><strong>{l.name}</strong></td>
                    <td>{l.business}</td>
                    <td>{[l.city, l.state].filter(Boolean).join(', ') || <span className="muted">–</span>}</td>
                    <td>{l.status ? <span className="tag">{l.status}</span> : <span className="muted">–</span>}</td>
                    <td className="muted">{l.source}</td>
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
      {open && <LeadPanel lead={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

export function LeadPanel({ lead: l, onClose }: { lead: Lead; onClose: () => void }) {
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
        <dl className="facts">{rows.filter(r => r[1]).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
        <p className="tiny muted">Changes are made in Zoho for now. Logging calls from here comes next.</p>
      </aside>
    </div>
  );
}
