import { api, type Conversions as Conv, type ConvRow } from '../api';
import { Card, ErrorBox, fmtDate, Icon, Loading, Stat, useLoad } from '../ui';
import { download, toCsv } from './data';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthName = (m: string, year = false) => `${MONTHS[Number(m.slice(5, 7)) - 1]}${year ? ' ' + m.slice(0, 4) : ''}`;
const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 1000) / 10}%` : '–');

/** Leads made and converted over the last 12 months (Dale, 1 Dec) */
export function Conversions() {
  const q = useLoad(() => api<Conv>('/hub/sales/conversions'));
  const reload = () => { q.reload(); };
  const d = q.data;
  const max = d ? Math.max(1, ...d.months.map(m => m.leads)) : 1;

  const csv = () => d && download('symbiz-conversions.csv', toCsv(d.months.map(m => ({
    Month: m.month, 'Leads made': m.leads, 'Leads converted': m.converted, 'Members joined': m.joined }))));

  return (
    <div className="page">
      <div className="page-head">
        <div><h1>Conversions</h1>
          <p className="muted">Leads made and converted in Zoho over the last 12 months{d ? `, from ${fmtDate(d.from)}` : ''}.</p></div>
        <div className="nowrap">
          <button className="btn ghost" onClick={csv} disabled={!d}><Icon name="download" size={16} /> CSV</button>{' '}
          <button className="btn" onClick={reload} disabled={q.busy}><Icon name="refresh" size={16} /> Refresh</button>
        </div>
      </div>
      {q.error && <ErrorBox error={q.error} retry={reload} />}
      {!d ? (!q.error && <Loading label="Reading a year of leads from Zoho…" />) : <>
        <div className="stats">
          <Stat label="Leads made" value={d.totals.leads.toLocaleString()} hint="Last 12 months" />
          <Stat label="Leads converted" value={d.totals.converted.toLocaleString()} hint={`${pct(d.totals.converted, d.totals.leads)} of leads made`} />
          <Stat label="Days to convert" value={d.totals.medianDays == null ? '–' : d.totals.medianDays} hint="Median, from lead made to converted" />
          <Stat label="Members joined" value={d.totals.joined.toLocaleString()} hint="By paid membership start date" />
        </div>
        {d.totals.converted < d.totals.joined && (
          <p className="note small">More members joined than leads were converted: many new members look to be added in Zoho without their lead being converted,
            so the conversion numbers below undercount. Converting the lead in Zoho when someone joins keeps these right.</p>
        )}

        <Card title="Leads made each month">
          <div className="cols" role="img" aria-label={`Leads made each month: ${d.months.map(m => `${monthName(m.month, true)} ${m.leads}`).join(', ')}`}>
            {d.months.map(m => (
              <div className="col" key={m.month} title={`${monthName(m.month, true)}: ${m.leads} leads made, ${m.converted} converted, ${m.joined} members joined`}>
                <div className="col-val">{m.leads}</div>
                <div className="col-bar" style={{ height: `${(m.leads / max) * 100}%` }} />
              </div>
            ))}
          </div>
          <div className="col-axis">{d.months.map(m => <span key={m.month}>{monthName(m.month)}</span>)}</div>
        </Card>

        <div className="grid-2">
          <Card title="Month by month">
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th>Month</th><th className="right">Leads made</th><th className="right">Converted</th><th className="right">Joined</th></tr></thead>
                <tbody>
                  {d.months.slice().reverse().map(m => (
                    <tr key={m.month}><td>{monthName(m.month, true)}</td><td className="right">{m.leads}</td>
                      <td className="right">{m.converted}</td><td className="right">{m.joined}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
          <div>
            <Card title="By lead source"><Breakdown rows={d.bySource} /></Card>
            <Card title="By sales rep"><Breakdown rows={d.byRep} /></Card>
          </div>
        </div>

        <Card title="Latest conversions">
          {!d.recent.length ? <p className="muted">No lead was converted in Zoho in the last 12 months.</p> : (
            <ul className="rows">
              {d.recent.map(x => (
                <li key={x.id}>
                  <div><strong>{x.name || 'Lead'}</strong>
                    <div className="tiny muted">{[x.source, x.rep].filter(Boolean).join(' · ') || 'No source or rep'}</div></div>
                  <div className="right"><div className="small nowrap">{fmtDate(x.converted)}</div>
                    {x.days != null && <div className="tiny muted">{x.days === 0 ? 'same day' : `${x.days} day${x.days === 1 ? '' : 's'} after the lead was made`}</div>}</div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </>}
    </div>
  );
}

function Breakdown({ rows }: { rows: ConvRow[] }) {
  if (!rows.length) return <p className="muted">No leads.</p>;
  return (
    <div className="table-wrap">
      <table className="table">
        <thead><tr><th>Name</th><th className="right">Leads</th><th className="right">Converted</th><th className="right">Rate</th></tr></thead>
        <tbody>
          {rows.slice(0, 12).map(r => (
            <tr key={r.name}><td>{r.name}</td><td className="right">{r.leads}</td><td className="right">{r.converted}</td>
              <td className="right">{pct(r.converted, r.leads)}</td></tr>
          ))}
        </tbody>
      </table>
      {rows.length > 12 && <p className="tiny muted">And {rows.length - 12} more.</p>}
    </div>
  );
}
