import { useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import type { Lead } from '../api';
import { ErrorBox, Icon, Loading } from '../ui';
import { areaFilter, useLeads, useTeam } from './data';
import { AreaSelect, defaultArea, LeadPanel } from './Leads';

/** Every open lead with a placed address, one pin each. */
export function LeadMap() {
  const { data, error, busy, reload } = useLeads();
  const [status, setStatus] = useState('');
  const [state, setState] = useState('');
  const [open, setOpen] = useState<Lead | null>(null);
  const team = useTeam();
  const [area, setArea] = useState<string | null>(null);
  const who = area ?? defaultArea(team);
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const layer = useRef<L.LayerGroup | null>(null);

  const leads = data?.leads || [];
  const statuses = useMemo(() => [...new Set(leads.map(l => l.status).filter(Boolean))].sort(), [leads]);
  const states = useMemo(() => [...new Set(leads.map(l => l.state).filter(Boolean))].sort(), [leads]);
  const shown = useMemo(() => { const inArea = areaFilter(team, who); return leads.filter(l => l.lat != null && l.lng != null && inArea(l) &&
    (!status || l.status === status) && (!state || l.state === state)); }, [leads, status, state, team, who]);

  useEffect(() => {
    if (!el.current || map.current) return;
    map.current = L.map(el.current, { zoomControl: true, attributionControl: true }).setView([40.5, -82], 5);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 18, attribution: '&copy; OpenStreetMap contributors' }).addTo(map.current);
    layer.current = L.layerGroup().addTo(map.current);
    return () => { map.current?.remove(); map.current = null; };
  }, []);

  useEffect(() => {
    const m = map.current, g = layer.current;
    if (!m || !g) return;
    g.clearLayers();
    const pts: L.LatLngExpression[] = [];
    for (const l of shown) {
      const ll: L.LatLngExpression = [l.lat!, l.lng!];
      pts.push(ll);
      L.circleMarker(ll, { radius: 7, weight: 2, color: '#FFFFFF', fillColor: '#2E5132', fillOpacity: 0.9 })
        .bindTooltip(`<strong>${esc(l.name)}</strong><br>${esc([l.city, l.state].filter(Boolean).join(', '))} · ${esc(l.status || 'No status')}`)
        .on('click', () => setOpen(l))
        .addTo(g);
    }
    if (pts.length) m.fitBounds(L.latLngBounds(pts), { padding: [30, 30], maxZoom: 10 });
  }, [shown]);

  const unplaced = data ? data.total - data.located : 0;
  return (
    <div className="page page-map">
      <div className="page-head">
        <div><h1>Lead map</h1>
          <p className="muted">{data ? `${shown.length.toLocaleString()} leads on the map.` : ''}
            {data && unplaced > 0 && ` ${unplaced} not placed${data.noAddress ? ` (${data.noAddress} have no address)` : ''}.`}
            {data?.pending ? ' New addresses are being placed; refresh in a few minutes.' : ''}</p></div>
        <button className="btn" onClick={reload} disabled={busy}><Icon name="refresh" size={16} /> Refresh</button>
      </div>
      <div className="filters">
        <AreaSelect team={team} value={who} onChange={setArea} />
        <select value={status} onChange={e => setStatus(e.target.value)} aria-label="Status">
          <option value="">Every status</option>{statuses.map(s => <option key={s}>{s}</option>)}
        </select>
        <select value={state} onChange={e => setState(e.target.value)} aria-label="State">
          <option value="">Every state</option>{states.map(s => <option key={s}>{s}</option>)}
        </select>
      </div>
      {error && <ErrorBox error={error} retry={reload} />}
      <div className="map-wrap">
        <div ref={el} className="map" />
        {!data && <div className="map-over"><Loading label="Reading leads from Zoho…" /></div>}
      </div>
      {open && <LeadPanel lead={open} statuses={statuses} onClose={() => setOpen(null)} onLogged={reload} />}
    </div>
  );
}

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
