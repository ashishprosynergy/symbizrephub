import { useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { api, type Lead, type Ring, type RingsResponse } from '../api';
import { Card, ErrorBox, Icon, Loading } from '../ui';
import { areaFilter, useLeads, useTeam } from './data';
import { AreaSelect, defaultArea, LeadPanel } from './Leads';

/* Pin colours: one hue per layer, checked for colour-blind separation. The
   layer toggles double as the legend, and ring pins carry their free seats as
   a number, so colour is never the only clue. */
const COLOR = { lead: '#3F7F45', member: '#C28A1E', ring: '#1F72A8' };

/* Members and rings, loaded once and shared until Refresh */
let ringCache: RingsResponse | null = null;
function useRings() {
  const [data, setData] = useState<RingsResponse | null>(ringCache);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const load = (fresh = false) => {
    setBusy(true); setError('');
    api<RingsResponse>('/hub/sales/rings' + (fresh ? '?fresh=1' : ''))
      .then(d => { ringCache = d; setData(d); }).catch(e => setError(e.message)).finally(() => setBusy(false));
  };
  useEffect(() => { if (!ringCache) load(); }, []);
  return { data, error, busy, reload: () => load(true) };
}
export function forgetRings() { ringCache = null; }

/** Leads, members and rings with room on one map */
export function LeadMap() {
  const leadsQ = useLeads();
  const ringsQ = useRings();
  const [show, setShow] = useState({ leads: true, members: false, rings: true });
  const [allRings, setAllRings] = useState(false);
  const [status, setStatus] = useState('');
  const [state, setState] = useState('');
  const [open, setOpen] = useState<Lead | null>(null);
  const team = useTeam();
  const [area, setArea] = useState<string | null>(null);
  const who = area ?? defaultArea(team);
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const layer = useRef<L.LayerGroup | null>(null);

  const leads = leadsQ.data?.leads || [];
  const members = ringsQ.data?.members || [];
  const rings = ringsQ.data?.rings || [];
  const statuses = useMemo(() => [...new Set(leads.map(l => l.status).filter(Boolean))].sort(), [leads]);
  const states = useMemo(() => [...new Set([...leads, ...members].map(l => l.state).filter(Boolean))].sort(), [leads, members]);
  const inArea = useMemo(() => areaFilter(team, who), [team, who]);
  const where = (x: { state: string }) => inArea(x) && (!state || x.state === state);

  const shownLeads = useMemo(() => show.leads ? leads.filter(l => l.lat != null && where(l) && (!status || l.status === status)) : [],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [leads, show.leads, status, state, inArea]);
  const shownMembers = useMemo(() => show.members ? members.filter(m => m.lat != null && where(m)) : [],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [members, show.members, state, inArea]);
  const listRings = useMemo(() => rings.filter(r => (allRings || r.room > 0) && (r.virtual || where(r))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rings, allRings, state, inArea]);
  const shownRings = show.rings ? listRings.filter(r => r.lat != null) : [];

  useEffect(() => {
    if (!el.current || map.current) return;
    map.current = L.map(el.current, { zoomControl: true, attributionControl: true }).setView([40.5, -82], 5);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 18, attribution: '&copy; OpenStreetMap contributors' }).addTo(map.current);
    layer.current = L.layerGroup().addTo(map.current);
    return () => { map.current?.remove(); map.current = null; };
  }, []);

  const ringKey = shownRings.map(r => r.id).join(',');
  useEffect(() => {
    const m = map.current, g = layer.current;
    if (!m || !g) return;
    g.clearLayers();
    const pts: L.LatLngExpression[] = [];
    for (const x of shownMembers) {
      const ll: L.LatLngExpression = [x.lat!, x.lng!]; pts.push(ll);
      L.circleMarker(ll, { radius: 6, weight: 2, color: '#FFFFFF', fillColor: COLOR.member, fillOpacity: 0.9 })
        .bindTooltip(`<strong>${esc(x.name)}</strong>${x.business ? `<br>${esc(x.business)}` : ''}<br>${esc([x.city, x.state].filter(Boolean).join(', '))}` +
          `<br>${x.rings.length ? esc(x.rings.join(', ')) : 'Not in a ring'}`)
        .addTo(g);
    }
    for (const l of shownLeads) {
      const ll: L.LatLngExpression = [l.lat!, l.lng!]; pts.push(ll);
      L.circleMarker(ll, { radius: 7, weight: 2, color: '#FFFFFF', fillColor: COLOR.lead, fillOpacity: 0.9 })
        .bindTooltip(`<strong>${esc(l.name)}</strong><br>${esc([l.city, l.state].filter(Boolean).join(', '))} · ${esc(l.status || 'No status')}`)
        .on('click', () => setOpen(l))
        .addTo(g);
    }
    for (const r of shownRings) {
      const ll: L.LatLngExpression = [r.lat!, r.lng!]; pts.push(ll);
      L.marker(ll, { icon: L.divIcon({ className: '', html: `<span class="ring-pin${r.room ? '' : ' full'}">${r.room}</span>`, iconSize: [28, 28], iconAnchor: [14, 14] }),
        zIndexOffset: 1000, keyboard: true, title: r.name })
        .bindTooltip(ringTip(r))
        .addTo(g);
    }
    if (pts.length) m.fitBounds(L.latLngBounds(pts), { padding: [30, 30], maxZoom: 10, animate: false });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shownLeads, shownMembers, ringKey]);

  const flyTo = (r: Ring) => { if (r.lat != null && map.current) { setShow(s => ({ ...s, rings: true })); map.current.setView([r.lat, r.lng!], 11); } };
  const reload = () => { leadsQ.reload(); ringsQ.reload(); };
  const busy = leadsQ.busy || ringsQ.busy;
  const ld = leadsQ.data, rd = ringsQ.data;
  const pending = (ld?.pending || 0) + (rd?.pending || 0);
  const withRoom = rings.filter(r => r.room > 0).length;

  return (
    <div className="page page-map">
      <div className="page-head">
        <div><h1>Sales map</h1>
          <p className="muted">Open leads, active members and the rings that have room.
            {ld && ld.total - ld.located > 0 && ` ${ld.total - ld.located} leads not placed${ld.noAddress ? ` (${ld.noAddress} have no address)` : ''}.`}
            {pending ? ' New addresses are being placed; refresh in a few minutes.' : ''}</p></div>
        <button className="btn" onClick={reload} disabled={busy}><Icon name="refresh" size={16} /> Refresh</button>
      </div>
      <div className="filters">
        <Toggle color={COLOR.lead} on={show.leads} onChange={v => setShow({ ...show, leads: v })}
          label={`Leads${ld ? ` (${show.leads ? shownLeads.length : ld.located})` : ''}`} />
        <Toggle color={COLOR.member} on={show.members} onChange={v => setShow({ ...show, members: v })}
          label={`Members${rd ? ` (${show.members ? shownMembers.length : rd.located})` : ''}`} />
        <Toggle color={COLOR.ring} on={show.rings} onChange={v => setShow({ ...show, rings: v })} ring
          label={`Rings with room${rd ? ` (${withRoom})` : ''}`} />
      </div>
      <div className="filters">
        <AreaSelect team={team} value={who} onChange={setArea} />
        <select value={state} onChange={e => setState(e.target.value)} aria-label="State">
          <option value="">Every state</option>{states.map(s => <option key={s}>{s}</option>)}
        </select>
        {show.leads && <select value={status} onChange={e => setStatus(e.target.value)} aria-label="Lead status">
          <option value="">Every lead status</option>{statuses.map(s => <option key={s}>{s}</option>)}
        </select>}
      </div>
      {(leadsQ.error || ringsQ.error) && <ErrorBox error={leadsQ.error || ringsQ.error} retry={reload} />}
      <div className="map-wrap">
        <div ref={el} className="map" />
        {(!ld || (!rd && (show.members || show.rings))) && !(leadsQ.error || ringsQ.error) &&
          <div className="map-over"><Loading label="Reading Zoho…" /></div>}
      </div>

      <Card title={allRings ? 'Every ring' : 'Rings with room'} className="rings-card"
        action={<label className="small check"><input type="checkbox" checked={allRings} onChange={e => setAllRings(e.target.checked)} /> Show full rings too</label>}>
        {!rd ? <Loading /> : !listRings.length ? <p className="muted">No ring {state ? `in ${state} ` : ''}has room.</p> : (
          <div className="table-wrap">
            <table className="table hover">
              <thead><tr><th>Ring</th><th>Where</th><th className="right">Members</th><th className="right">Room</th><th>Rep</th></tr></thead>
              <tbody>
                {listRings.map(r => (
                  <tr key={r.id} onClick={() => flyTo(r)} title={r.lat != null ? 'Show on the map' : r.virtual ? 'Virtual: meets online' : 'Its members are not placed on the map yet'}>
                    <td><strong>{r.name}</strong></td>
                    <td>{r.virtual ? <span className="tag info">Virtual</span> : r.state || <span className="muted">–</span>}</td>
                    <td className="right">{r.members} of {r.size}</td>
                    <td className="right"><strong>{r.room}</strong></td>
                    <td>{r.rep || <span className="muted">No rep</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {rd && <p className="tiny muted">A ring is full at {rd.sizes.inPerson} members in person and {rd.sizes.virtual} virtual, unless a size is set on the ring in Zoho.
          Sales admins change these on Team &amp; areas. A ring's pin sits in the middle of its members.</p>}
      </Card>
      {open && <LeadPanel lead={open} statuses={statuses} onClose={() => setOpen(null)} onLogged={leadsQ.reload} />}
    </div>
  );
}

function Toggle({ color, on, onChange, label, ring }: { color: string; on: boolean; onChange: (v: boolean) => void; label: string; ring?: boolean }) {
  return (
    <label className={`layer${on ? ' on' : ''}`}>
      <input type="checkbox" checked={on} onChange={e => onChange(e.target.checked)} />
      <span className={`swatch${ring ? ' ring' : ''}`} style={{ background: color }} aria-hidden="true" />
      {label}
    </label>
  );
}

const ringTip = (r: Ring) => `<strong>${esc(r.name)}</strong><br>${r.members} of ${r.size} members · ` +
  `${r.room ? `room for ${r.room}` : 'full'}${r.rep ? `<br>Rep: ${esc(r.rep)}` : ''}${r.facilitator ? `<br>Facilitator: ${esc(r.facilitator)}` : ''}`;
const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
