'use strict';
/**
 * Search in the top bar, scoped to the workspace you are in (the plan's
 * "search, scoped to the workspace").
 *
 *   every workspace  people, its L10 items, its meetings
 *   Sales            leads, members and rings as well
 *   Leadership       L10 items of every department
 *
 * Member Support keeps Rep Hub's own search for members and rings, which
 * already knows which rings each rep may see.
 */
const { query } = require('../db');

const LIMIT = 8;
const norm = s => String(s || '').toLowerCase();
/** Every word typed must appear somewhere in the text */
const matcher = q => {
  const words = norm(q).split(/\s+/).filter(Boolean);
  return (...fields) => { const t = norm(fields.join(' ')); return words.every(w => t.includes(w)); };
};
const likeOf = q => '%' + String(q).replace(/[\\%_]/g, c => '\\' + c) + '%';

/* Members and rings change slowly and cost three Zoho reads: kept a minute */
let ringMemo = null;
async function membersAndRings() {
  if (ringMemo && Date.now() - ringMemo.at < 60000) return ringMemo.body;
  const body = await require('./sales').membersAndRings();
  ringMemo = { at: Date.now(), body };
  return body;
}

async function salesHits(q, hit) {
  const sales = require('./sales');
  const settle = p => p.then(v => v, () => null);
  const [leads, mr] = await Promise.all([settle(sales.activeLeads()), settle(membersAndRings())]);
  const out = [];
  if (leads) {
    out.push({ group: 'Leads', items: leads.filter(l => hit(l.name, l.business, l.email, l.phone, l.city, l.state)).slice(0, LIMIT)
      .map(l => ({ id: 'lead:' + l.id, title: l.name, sub: [l.business, [l.city, l.state].filter(Boolean).join(', '), l.status].filter(Boolean).join(' · '),
        link: `/sales/leads?open=${encodeURIComponent(l.id)}` })) });
  }
  if (mr) {
    out.push({ group: 'Members', items: (mr.members || []).filter(m => hit(m.name, m.business, m.city, m.state)).slice(0, LIMIT)
      .map(m => ({ id: 'member:' + m.id, title: m.name, sub: [m.business, [m.city, m.state].filter(Boolean).join(', ')].filter(Boolean).join(' · '),
        link: `/sales/members?q=${encodeURIComponent(m.name)}` })) });
    out.push({ group: 'Rings', items: (mr.rings || []).filter(r => hit(r.name, r.state, r.rep, r.facilitator)).slice(0, LIMIT)
      .map(r => ({ id: 'ring:' + r.id, title: r.name, sub: [r.virtual ? 'Virtual' : r.state, `${r.members} of ${r.size}`, r.rep].filter(Boolean).join(' · '),
        link: `/sales/rings?q=${encodeURIComponent(r.name)}` })) });
  }
  return { groups: out, partial: !leads || !mr };
}

function mount(r, { wrap, requireWorkspaceParam, CATALOGUE }) {
  const names = Object.fromEntries(CATALOGUE.map(w => [w.key, w.name]));
  const KIND = { rock: 'Rock', todo: 'To-do', issue: 'Issue', headline: 'Headline' };

  r.get('/hub/ws/:key/search', ...requireWorkspaceParam('viewer'), wrap(async (req, res) => {
    const q = String(req.query.q || '').trim().slice(0, 80);
    if (q.length < 2) return res.json({ q, groups: [] });
    const key = req.workspace.key, hit = matcher(q), like = likeOf(q);
    const allSpaces = key === 'leadership';

    const [users, items, meetings, sales] = await Promise.all([
      require('../db').q.allUsers(),
      query(`SELECT id, ws, kind, title, done_at FROM hub_items WHERE ${allSpaces ? '' : 'ws = $2 AND '}(title ILIKE $1 OR notes ILIKE $1)
        ORDER BY done_at IS NOT NULL, updated_at DESC LIMIT ${LIMIT}`, allSpaces ? [like] : [like, key]),
      query(`SELECT id, title, starts_at FROM hub_meetings WHERE ws = $2 AND removed_at IS NULL AND title ILIKE $1 AND starts_at > now() - interval '30 days'
        ORDER BY starts_at LIMIT ${LIMIT}`, [like, key]),
      key === 'sales' ? salesHits(q, hit) : { groups: [], partial: false },
    ]);

    const groups = [
      ...sales.groups,
      { group: 'People', items: users.filter(u => u.active !== false && hit(u.name, u.email)).slice(0, LIMIT)
        .map(u => ({ id: 'person:' + u.id, title: u.name, sub: u.email, link: `/messages/${encodeURIComponent(u.id)}` })) },
      { group: 'L10', items: items.map(i => ({ id: 'item:' + i.id, title: i.title,
        sub: [KIND[i.kind] || i.kind, allSpaces ? names[i.ws] : '', i.done_at ? 'Done' : ''].filter(Boolean).join(' · '),
        link: `/${allSpaces ? i.ws : key}/l10` })) },
      { group: 'Meetings', items: meetings.map(m => ({ id: 'meeting:' + m.id, title: m.title,
        sub: new Date(m.starts_at).toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' }),
        link: `/${key}/meetings` })) },
    ].filter(g => g.items.length);
    res.json({ q, groups, partial: sales.partial });
  }));
}

module.exports = { mount, matcher };
