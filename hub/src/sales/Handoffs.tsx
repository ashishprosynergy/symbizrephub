import { useEffect, useMemo, useState } from 'react';
import { api, type Handoff, type HandoffsResponse, type Lead } from '../api';
import { Card, ErrorBox, fmtDate, Icon, Loading, Select, Stat } from '../ui';
import { useRings, useTeam } from './data';

/* Hand-offs: a lead who has joined, passed to Member Support with a note.
   Loaded once and shared by the lead card and the Hand-offs page. */
let cache: HandoffsResponse | null = null;
const listeners = new Set<() => void>();
function fetchHandoffs() {
  return api<HandoffsResponse>('/hub/sales/handoffs').then(d => { cache = d; listeners.forEach(l => l()); return d; });
}
export function useHandoffs() {
  const [, tick] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(!cache);
  useEffect(() => {
    const on = () => tick(t => t + 1);
    listeners.add(on);
    if (!cache) fetchHandoffs().catch(e => setError(e.message)).finally(() => setBusy(false));
    return () => { listeners.delete(on); };
  }, []);
  const reload = () => { setBusy(true); setError(''); fetchHandoffs().catch(e => setError(e.message)).finally(() => setBusy(false)); };
  return { data: cache, error, busy, reload };
}
export function forgetHandoffs() { cache = null; }

const TONE: Record<string, string> = { New: 'warn', Called: 'info', 'Visiting a ring': 'info', 'In a ring': 'good', 'Not joining': 'muted' };
export function HandoffStatus({ h }: { h: Handoff }) {
  return <span className={`tag status ${TONE[h.status] || ''}`}>{h.status}</span>;
}

/** On the lead card: hand over, or how the hand-off is going */
export function LeadHandoff({ lead, canHand }: { lead: Lead; canHand: boolean }) {
  const { data } = useHandoffs();
  const [open, setOpen] = useState(false);
  const mine = (data?.handoffs || []).filter(h => h.leadId === lead.id);
  const current = mine.find(h => !h.done);
  return (
    <>
      {mine.map(h => (
        <div key={h.id} className="handoff-box">
          <div className="hb-head"><strong>With Member Support</strong><HandoffStatus h={h} /></div>
          <div className="small">{h.note}</div>
          <div className="tiny muted">Handed over by {h.by}, {fmtDate(h.at)}{h.ringName ? ` · suggested ${h.ringName}` : ''}</div>
          {h.reply && <div className="hb-reply small"><strong>{h.repliedBy || 'Member Support'}:</strong> {h.reply}</div>}
        </div>
      ))}
      {canHand && !current && !open && (
        <button className="btn wide" onClick={() => setOpen(true)}><Icon name="handoff" size={16} /> Joined? Hand to Member Support</button>
      )}
      {open && <HandoffForm lead={lead} onCancel={() => setOpen(false)} onDone={() => { setOpen(false); fetchHandoffs().catch(() => {}); }} />}
    </>
  );
}

function HandoffForm({ lead, onCancel, onDone }: { lead: Lead; onCancel: () => void; onDone: () => void }) {
  const rings = useRings();
  const team = useTeam();
  const [signerId, setSignerId] = useState('');
  const [note, setNote] = useState('');
  const [ringId, setRingId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [told, setTold] = useState<string | null>(null);
  // Rings with room, those in the lead's state first, then virtual ones
  const options = useMemo(() => {
    const all = (rings.data?.rings || []).filter(r => r.room > 0);
    const near = all.filter(r => !r.virtual && lead.state && r.state === lead.state);
    const virtual = all.filter(r => r.virtual);
    const rest = all.filter(r => !near.includes(r) && !virtual.includes(r));
    return { near, virtual, rest };
  }, [rings.data, lead.state]);
  async function save(e: React.FormEvent) {
    e.preventDefault(); setBusy(true); setError('');
    try {
      const out = await api<Handoff & { told: string | null; convert: boolean }>(`/hub/sales/leads/${lead.id}/handoff`, { method: 'POST', json: { note, ringId: ringId || undefined, signerId: signerId || undefined } });
      setTold(`${out.told ? ` ${out.told} has been emailed.` : ' They see it on Onboarding in Rep Hub.'}${out.convert ? ' The office has been asked to convert the lead in Zoho.' : ''}`);
      setTimeout(onDone, 1600);
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  }
  if (told !== null) return <div className="note" role="status">Handed to Member Support.{told}</div>;
  const opt = (r: { id: string; name: string; room: number; state: string }) =>
    <option key={r.id} value={r.id}>{r.name} ({r.room} free{r.state ? `, ${r.state}` : ''})</option>;
  return (
    <form className="logcall" onSubmit={save}>
      <p className="small" style={{ marginTop: 0 }}>For someone who has joined: Member Support takes them from here and places them in a ring.
        Once they are in Zoho as a member, the office is asked to convert this lead into that member, so it stays clear who found and signed them.</p>
      <label>Note for Member Support<textarea rows={4} value={note} onChange={e => setNote(e.target.value)} required minLength={5}
        placeholder="Who they are, what their business needs, the best time to call" /></label>
      <label>Suggested ring<Select value={ringId} onChange={e => setRingId(e.target.value)}>
        <option value="">Let Member Support choose</option>
        {options.near.length > 0 && <optgroup label={`In ${lead.state}`}>{options.near.map(opt)}</optgroup>}
        {options.virtual.length > 0 && <optgroup label="Virtual">{options.virtual.map(opt)}</optgroup>}
        {options.rest.length > 0 && <optgroup label="Elsewhere">{options.rest.map(opt)}</optgroup>}
      </Select></label>
      <label>Who signed them<Select value={signerId} onChange={e => setSignerId(e.target.value)}>
        <option value="">I did</option>{(team?.people || []).map(p => <option key={p.userId} value={p.userId}>{p.name}</option>)}</Select></label>
      {!rings.data && !rings.error && <p className="tiny muted">Loading rings with room…</p>}
      {error && <div className="alert" role="alert">{error}</div>}
      <div className="row-end">
        <button type="button" className="btn ghost" onClick={onCancel}>Cancel</button>
        <button className="btn primary" disabled={busy}>{busy ? 'Handing over…' : 'Hand over'}</button>
      </div>
    </form>
  );
}

/** Every hand-off and how Member Support is getting on */
export function Handoffs() {
  const { data, error, busy, reload } = useHandoffs();
  const team = useTeam();
  const [show, setShow] = useState<'open' | 'all'>('open');
  const list = (data?.handoffs || []).filter(h => show === 'all' || !h.done);
  const count = (s: string) => (data?.handoffs || []).filter(h => h.status === s).length;
  return (
    <div className="page">
      <div className="page-head">
        <div><h1>Hand-offs</h1>
          <p className="muted">New members Sales has handed to Member Support. Hand one over from the lead's card; Member Support replies from Onboarding in Rep Hub.</p></div>
        <button className="btn" onClick={reload} disabled={busy}><Icon name="refresh" size={16} /> Refresh</button>
      </div>
      {error && <ErrorBox error={error} retry={reload} />}
      {!data ? !error && <Loading /> : <>
        <div className="stats">
          <Stat label="Waiting for a call" value={count('New')} tone={count('New') ? 'warn' : undefined} />
          <Stat label="Being placed" value={count('Called') + count('Visiting a ring')} />
          <Stat label="In a ring" value={count('In a ring')} />
          <Stat label="Not joining" value={count('Not joining')} />
        </div>
        <Card title={show === 'open' ? 'Still with Member Support' : 'Every hand-off'}
          action={<label className="small check"><input type="checkbox" checked={show === 'all'} onChange={e => setShow(e.target.checked ? 'all' : 'open')} /> Show finished ones</label>}>
          {!list.length ? <p className="muted">{data.handoffs.length ? 'Every hand-off is finished.' : 'Nobody has been handed over yet.'}
            {team && team.myRole !== 'viewer' && !data.handoffs.length && ' Open a lead and choose "Joined? Hand to Member Support".'}</p> : (
            <ul className="rows">
              {list.map(h => (
                <li key={h.id}>
                  <div style={{ minWidth: 0 }}>
                    <strong>{h.name}</strong>{h.business && <span className="muted"> · {h.business}</span>}
                    <div className="small">{h.note}</div>
                    {h.reply && <div className="hb-reply small"><strong>{h.repliedBy || 'Member Support'}:</strong> {h.reply}</div>}
                    <div className="tiny muted">{[[h.city, h.state].filter(Boolean).join(', '), h.ringName && `suggested ${h.ringName}`, `by ${h.by}`].filter(Boolean).join(' · ')}</div>
                  </div>
                  <div className="right"><HandoffStatus h={h} /><div className="tiny muted nowrap">{fmtDate(h.updatedAt)}</div></div>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </>}
    </div>
  );
}
