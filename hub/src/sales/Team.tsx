import { useState } from 'react';
import { api } from '../api';
import { Card, Loading } from '../ui';
import { forgetLeads, forgetRings, loadTeam, useLeads, useTeam } from './data';

/** The sales team: who covers which states, and the workspace settings */
export function Team({ part = 'areas' }: { part?: 'areas' | 'settings' }) {
  const team = useTeam();
  const { data } = useLeads();
  const [edit, setEdit] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState('');
  const [note, setNote] = useState('');
  const [quota, setQuota] = useState<string | null>(null);
  const [sizes, setSizes] = useState<{ ringSize?: string; virtualRingSize?: string }>({});

  if (!team) return <div className="page"><Loading /></div>;
  const canArea = ['admin', 'manager'].includes(team.myRole);
  const isAdmin = team.myRole === 'admin';
  const leadsIn = (states: string[]) => data ? data.leads.filter(l => states.includes(l.state)).length : null;
  const covered = new Set(team.people.flatMap(p => p.states));
  const uncovered = data ? [...new Set(data.leads.map(l => l.state).filter(s => s && !covered.has(s)))].sort() : [];

  async function saveArea(userId: string) {
    setProblem(''); setNote('');
    try {
      await api(`/hub/sales/areas/${encodeURIComponent(userId)}`, { method: 'PUT', json: { states: edit[userId] } });
      setEdit(e => { const n = { ...e }; delete n[userId]; return n; });
      await loadTeam(true);
    } catch (e) { setProblem((e as Error).message); }
  }
  async function saveSettings(change: { quota?: number; weeklyEmail?: boolean; ringSize?: number; virtualRingSize?: number }) {
    setProblem(''); setNote('');
    try { await api('/hub/sales/settings', { method: 'PUT', json: change }); await loadTeam(true); forgetLeads(); setNote('Saved.'); setQuota(null); setSizes({}); forgetRings(); }
    catch (e) { setProblem((e as Error).message); }
  }

  return (
    <div className="page">
      <div className="page-head">
        {part === 'areas' ? <div><h1>Team &amp; areas</h1>
          <p className="muted">Each person's area is the states they cover. "My area" on the lead list and map shows those states' leads, plus any given to them on Approvals.</p></div>
          : <div><h1>Settings</h1><p className="muted">How Sales works: the call quota, ring sizes and the weekly email. Admins change these.</p></div>}
      </div>
      {problem && <div className="alert" role="alert">{problem}</div>}
      {note && <div className="note" role="status">{note}</div>}

      {part === 'areas' && <Card title="Areas">
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Name</th><th>States</th><th className="right">Open leads</th>{canArea && <th aria-label="Actions" />}</tr></thead>
            <tbody>
              {team.people.map(p => (
                <tr key={p.userId}>
                  <td>{p.name}{p.role === 'owner' && <span className="muted"> (owner)</span>}</td>
                  <td>{edit[p.userId] !== undefined
                    ? <input value={edit[p.userId]} onChange={e => setEdit({ ...edit, [p.userId]: e.target.value.toUpperCase() })}
                        placeholder="PA, OH, IN" aria-label={`States for ${p.name}`} autoFocus />
                    : p.states.length ? p.states.map(s => <span key={s} className="tag state">{s}</span>) : <span className="muted">Not set</span>}</td>
                  <td className="right">{p.states.length ? (leadsIn(p.states) ?? '…') : '–'}</td>
                  {canArea && <td className="right nowrap">{edit[p.userId] !== undefined
                    ? <><button className="btn ghost small" onClick={() => setEdit(e => { const n = { ...e }; delete n[p.userId]; return n; })}>Cancel</button>
                        <button className="btn primary small" onClick={() => saveArea(p.userId)}>Save</button></>
                    : <button className="btn ghost small" onClick={() => setEdit({ ...edit, [p.userId]: p.states.join(', ') })}>Change</button>}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {uncovered.length > 0 && <p className="small muted">States with leads but nobody covering them: {uncovered.join(', ')}.</p>}
        {!canArea && <p className="tiny muted">Managers and admins set the areas.</p>}
      </Card>}

      {part === 'settings' && <Card title="Settings">
        <div className="setting">
          <div><strong>Weekly call quota</strong><div className="small muted">Calls each person aims to log, Monday to Sunday.</div></div>
          {isAdmin
            ? <div className="inline-form"><input type="number" min={0} max={200} value={quota ?? String(team.settings.quota)} onChange={e => setQuota(e.target.value)} aria-label="Weekly call quota" />
                <button className="btn small" disabled={quota === null} onClick={() => saveSettings({ quota: Number(quota) })}>Save</button></div>
            : <strong>{team.settings.quota}</strong>}
        </div>
        <div className="setting">
          <div><strong>When a ring is full</strong><div className="small muted">Members a ring holds, for "Rings with room" on the map.
            A size typed on the ring in Zoho (Target Group Size) wins.</div></div>
          {isAdmin
            ? <div className="inline-form">
                <label className="small">In person <input type="number" min={2} max={30} value={sizes.ringSize ?? String(team.settings.ringSize)}
                  onChange={e => setSizes({ ...sizes, ringSize: e.target.value })} aria-label="In-person ring size" /></label>
                <label className="small">Virtual <input type="number" min={2} max={30} value={sizes.virtualRingSize ?? String(team.settings.virtualRingSize)}
                  onChange={e => setSizes({ ...sizes, virtualRingSize: e.target.value })} aria-label="Virtual ring size" /></label>
                <button className="btn small" disabled={sizes.ringSize === undefined && sizes.virtualRingSize === undefined}
                  onClick={() => saveSettings({ ringSize: Number(sizes.ringSize ?? team.settings.ringSize), virtualRingSize: Number(sizes.virtualRingSize ?? team.settings.virtualRingSize) })}>Save</button></div>
            : <strong>{team.settings.ringSize} in person, {team.settings.virtualRingSize} virtual</strong>}
        </div>
        <div className="setting">
          <div><strong>Monday email</strong><div className="small muted">Each person gets their week on Monday morning: calls logged, follow-ups due, new leads in their area.
            Managers and admins also see the team's calls.{!team.settings.mailOn && ' Email is not switched on for this site yet.'}</div></div>
          {isAdmin
            ? <label className="switch"><input type="checkbox" checked={team.settings.weeklyEmail} onChange={e => saveSettings({ weeklyEmail: e.target.checked })} />
                <span>{team.settings.weeklyEmail ? 'On' : 'Off'}</span></label>
            : <strong>{team.settings.weeklyEmail ? 'On' : 'Off'}</strong>}
        </div>
        {!isAdmin && <p className="tiny muted">Sales admins change these.</p>}
      </Card>}
    </div>
  );
}
