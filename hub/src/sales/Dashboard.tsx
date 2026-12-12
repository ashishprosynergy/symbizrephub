import { api, type SalesSummary } from '../api';
import { ago, BarList, Card, countBy, ErrorBox, fmtDate, Icon, Loading, Stat, useLoad } from '../ui';
import { go, linkProps } from '../router';
import { useLeads, weekStart } from './data';

export function SalesDashboard() {
  const sum = useLoad(() => api<SalesSummary>('/hub/sales/summary'));
  const leads = useLeads();
  const l = leads.data;
  const wk = weekStart();
  const newThisWeek = l ? l.leads.filter(x => x.created && new Date(x.created) >= wk).length : null;
  const s = sum.data;
  const calls = s?.calls.mine;
  const teamCalls = s?.calls.thisWeek;

  const refresh = () => { sum.reload(); leads.reload(); };
  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1>Sales</h1>
          <p className="muted">Live from Zoho CRM. Calls you log here are saved in Zoho.</p>
        </div>
        <button className="btn" onClick={refresh} disabled={sum.busy || leads.busy}><Icon name="refresh" size={16} /> Refresh</button>
      </div>

      {(sum.error || leads.error) && <ErrorBox error={sum.error || leads.error} retry={refresh} />}

      <div className="stats">
        <Stat label="Open leads" value={l ? l.total.toLocaleString() : '…'} hint={l ? `${newThisWeek} new this week` : ''} />
        <Stat label="Your calls this week" value={s ? `${calls} / ${s.calls.quota}` : '…'}
          hint={s ? (teamCalls == null ? `Quota ${s.calls.quota} a week, from Monday` : `${teamCalls} by everyone, in Zoho`) : ''}
          tone={s && calls != null && calls < s.calls.quota ? 'warn' : undefined} />
        <Stat label="Active members" value={s ? s.members.active.toLocaleString() : '…'} />
        <Stat label={`Joined in ${s?.members.quarter || 'this quarter'}`} value={s ? s.members.joinedQuarter.toLocaleString() : '…'}
          hint={s ? `${s.members.joinedYear.toLocaleString()} so far in ${s.members.year}` : ''} />
      </div>

      <div className="grid-2">
        <Card title="Newest leads" action={<a className="small" {...linkProps('/sales/leads')}>All leads</a>}>
          {!l ? <Loading /> : (
            <ul className="rows">
              {l.leads.slice(0, 8).map(x => (
                <li key={x.id}>
                  <div><strong>{x.name}</strong>{x.business && <span className="muted"> · {x.business}</span>}
                    <div className="tiny muted">{[x.city, x.state].filter(Boolean).join(', ') || 'No address'} · {x.status || 'No status'}</div></div>
                  <span className="tiny muted nowrap">{ago(x.created)}</span>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <Card title="Leads by status">
          {!l ? <Loading /> : <BarList rows={countBy(l.leads, x => x.status)} onPick={v => go(`/sales/leads?status=${encodeURIComponent(v)}`)} />}
        </Card>

        <Card title="Leads by state" action={<a className="small" {...linkProps('/sales/map')}>Map</a>}>
          {!l ? <Loading /> : <BarList rows={countBy(l.leads, x => x.state).slice(0, 10)} onPick={v => go(`/sales/leads?state=${encodeURIComponent(v)}`)} />}
        </Card>

        <Card title="Upcoming events">
          {!s ? <Loading /> : !s.events.length ? <p className="muted">No events on the portal.</p> : (
            <ul className="rows">
              {s.events.map(e => (
                <li key={e.id}>
                  <div><strong>{e.title}</strong>
                    <div className="tiny muted">{e.format === 'Virtual' ? 'Virtual' : [e.city, e.state].filter(Boolean).join(', ')} · {e.type}</div></div>
                  <div className="right"><div className="small nowrap">{fmtDate(e.date)}</div>
                    {e.registrationCount != null && <div className="tiny muted">{e.registrationCount} registered</div>}</div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      {l && (
        <Card title="Gaps in the lead data" className="gaps">
          <p className="muted small">Leads missing a phone or email cannot be reached; without a state or address they cannot be placed on the map or given to a rep. Click one to see the leads, then fix them in Zoho.</p>
          <div className="stats">
            {([['No phone', l.noPhone, 'phone'], ['No email', l.noEmail, 'email'], ['No state', l.noState, 'state'],
              ['No address', l.noAddress, 'address'], ['No sales rep', l.unassigned, 'rep']] as const).map(([label, v, gap]) => (
              <a key={gap} className="stat-link" {...linkProps(`/sales/leads?gap=${gap}`)}>
                <Stat label={label} value={v ?? '–'} tone={v ? 'warn' : undefined} /></a>
            ))}
          </div>
        </Card>
      )}
    </div>
  );
}
