'use strict';
/**
 * Sales workspace (scope agreed with Dale and Mel on the 1 Dec 2026 Sales Hub
 * call, and their requests since).
 *
 * Reads live Zoho data; writes calls, notes and lead updates that people log. Who may open it is decided by the
 * hub's workspace memberships (src/hub/index.js), not here.
 */
const zoho = require('../lib/zoho');
const geo = require('../lib/geocode');
const { q, query, one, setting, audit } = require('../db');
const cfg = require('../config');
const { fromZoho, queries, M, addDays } = require('../domain');

/* Zoho's State is free text on older leads ("Pennsylvania", "PA", "pa"):
   one two-letter code each, so the filter has one "PA", not three. */
const STATE_CODES = {
  alabama:'AL', alaska:'AK', arizona:'AZ', arkansas:'AR', california:'CA', colorado:'CO', connecticut:'CT', delaware:'DE',
  'district of columbia':'DC', florida:'FL', georgia:'GA', hawaii:'HI', idaho:'ID', illinois:'IL', indiana:'IN', iowa:'IA',
  kansas:'KS', kentucky:'KY', louisiana:'LA', maine:'ME', maryland:'MD', massachusetts:'MA', michigan:'MI', minnesota:'MN',
  mississippi:'MS', missouri:'MO', montana:'MT', nebraska:'NE', nevada:'NV', 'new hampshire':'NH', 'new jersey':'NJ',
  'new mexico':'NM', 'new york':'NY', 'north carolina':'NC', 'north dakota':'ND', ohio:'OH', oklahoma:'OK', oregon:'OR',
  pennsylvania:'PA', 'rhode island':'RI', 'south carolina':'SC', 'south dakota':'SD', tennessee:'TN', texas:'TX', utah:'UT',
  vermont:'VT', virginia:'VA', washington:'WA', 'west virginia':'WV', wisconsin:'WI', wyoming:'WY',
  ontario:'ON', quebec:'QC', 'nova scotia':'NS', 'new brunswick':'NB', manitoba:'MB', 'british columbia':'BC',
  'prince edward island':'PE', saskatchewan:'SK', alberta:'AB', newfoundland:'NL',
};
function stateCode(s) {
  const t = String(s || '').trim().replace(/\.$/, '');
  if (!t || t === '-None-') return '';
  if (/^[A-Za-z]{2}$/.test(t)) return t.toUpperCase();
  return STATE_CODES[t.toLowerCase()] || t;
}

const LEAD_FIELDS = `id, Full_Name, Company, Email, Secondary_Email, Phone, Mobile, Secondary_Phone, Street, City, State, Zip_Code, Lead_Status, Lead_Source,
  Created_Time, Lead_Since, Sales_Rep, Sales_Region, Lead_Follow_Up_Date, Last_Activity_Time, Is_Active`;
/** Every open lead. Zoho pages these 200 at a time; "limit 200" asks for all of them. */
const activeLeadsQuery = () => `select ${LEAD_FIELDS} from Leads where Is_Active = true order by Created_Time desc limit 200`;

const fromLead = z => ({
  id: z.id,
  name: z.Full_Name || '',
  business: z.Company || '',
  // Dale, 8 Dec: a lead with only a second phone or email is not a gap
  email: z.Email || z.Secondary_Email || '',
  phone: z.Phone || z.Mobile || z.Secondary_Phone || '',
  street: z.Street || '', city: z.City || '', state: stateCode(z.State), zip: z.Zip_Code || '',
  address: [z.Street, z.City, stateCode(z.State), z.Zip_Code].filter(Boolean).join(', '),
  status: z.Lead_Status || '',
  source: z.Lead_Source && z.Lead_Source !== '-None-' ? z.Lead_Source : '',
  created: z.Created_Time || null,
  since: z.Lead_Since || (z.Created_Time ? String(z.Created_Time).slice(0, 10) : null),
  salesRepId: z.Sales_Rep?.id || null,
  salesRep: z.Sales_Rep?.name || '',
  region: z.Sales_Region?.name || '', regionId: z.Sales_Region?.id || null,
  followUp: z.Lead_Follow_Up_Date || null,
  lastActivity: z.Last_Activity_Time || null,
});

async function activeLeads() {
  const rows = await zoho.coql(activeLeadsQuery());
  // The fake Zoho in tests ignores "where": filter here too
  return rows.filter(z => z.Is_Active !== false).map(fromLead)
    .sort((a, b) => String(b.created || '').localeCompare(String(a.created || '')));
}

/** Monday of this week (the quota runs Monday to Sunday) */
/** Today's date where Symbiz works (US Eastern), not in UTC: after 7 pm on Sunday UTC is already Monday */
const easternDay = (d = new Date()) => new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
/** The instant a day starts in US Eastern, with daylight saving time (-04:00 in summer, -05:00 in winter) */
function easternStart(day) {
  const h = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', hourCycle: 'h23' })
    .format(new Date(day + 'T12:00:00Z')));
  return new Date(`${day}T00:00:00-0${12 - h}:00`);
}
function weekStart(day = easternDay()) {
  const d = new Date(day + 'T12:00:00Z');
  return addDays(day, -((d.getUTCDay() + 6) % 7));
}
/** Calendar quarter and year until Symbiz confirms its fiscal year (roadmap risk) */
function periods(day = easternDay()) {
  const y = day.slice(0, 4), m = Number(day.slice(5, 7));
  const qm = String(Math.floor((m - 1) / 3) * 3 + 1).padStart(2, '0');
  return { yearStart: `${y}-01-01`, quarterStart: `${y}-${qm}-01`, quarter: `Q${Math.floor((m - 1) / 3) + 1} ${y}`, year: y };
}

/* ── Step 2: areas, calls logged to Zoho, the Monday email ── */

const ORG = 'symbiz';
const SALES = 'symbiz:sales';
const CALL_RESULTS = ['Interested', 'Not interested', 'No response/Busy', 'Requested more info', 'Requested call back', 'Invalid number'];
/* Dale, 9 Dec: contact other than phone calls. A phone call is a Zoho Call;
   the rest are Zoho Notes on the lead. Only phone calls count for the quota. */
const CONTACT_KINDS = ['Phone call', 'In person', 'Email', 'Text message', 'Other'];
const OTHER_RESULTS = ['Interested', 'Not interested', 'Requested more info', 'Requested call back', 'Sent information', 'No reply yet'];
const resultsFor = kind => (kind === 'Phone call' ? CALL_RESULTS : OTHER_RESULTS);
const INTERNAL_NOTES_MAX = 2000;   // Zoho's limit on the lead's Internal Notes
const usDate = d => { const [y, m, dd] = new Date(d).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }).split('-'); return `${m}/${dd}/${y}`; };
/**
 * Dale, 9 Dec: contact logged here shows in the Leads list, which shows
 * Internal Notes. The newest line goes on top; what is there is never cut.
 * Returns null when even a short line does not fit.
 */
function internalNotesWith(existing, { at, kind, by, result, notes }) {
  const old = String(existing || '').trim();
  const head = `${usDate(at)} ${kind} (${by}): ${result}`;
  const room = INTERNAL_NOTES_MAX - (old ? old.length + 1 : 0);
  if (room < head.length) return null;
  let line = notes ? `${head} – ${String(notes).replace(/\s+/g, ' ').trim()}` : head;
  if (line.length > room) line = line.slice(0, room - 1).trimEnd() + '…';
  return old ? `${line}\n${old}` : line;
}
const parseStates = s => [...new Set(String(s || '').split(',').map(stateCode).filter(Boolean))];

/** Everyone in the Sales workspace (the owner too), with their area */
async function team() {
  const [users, rows, areas, ownerId] = await Promise.all([
    q.allUsers(),
    query('SELECT user_id, role FROM memberships WHERE workspace_id = $1', [SALES]),
    query('SELECT user_id, states FROM sales_areas WHERE org_id = $1', [ORG]),
    require('../access').ownerId(),
  ]);
  const role = new Map(rows.filter(r => r.role !== 'none').map(r => [r.user_id, r.role]));
  const area = new Map(areas.map(a => [a.user_id, parseStates(a.states)]));
  const isOwner = u => (ownerId ? u.id === ownerId : u.role === 'admin');
  return users.filter(u => u.active !== false && (role.has(u.id) || isOwner(u)))
    .map(u => ({ userId: u.id, name: u.name, email: u.email, role: isOwner(u) ? 'owner' : role.get(u.id), states: area.get(u.id) || [] }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

/** Zoho's date-time format, from anything Date understands */
const zohoTime = d => new Date(d).toISOString().replace(/\.\d{3}Z$/, '+00:00');

/* ── Step 3: members and rings with room on the Sales map, conversions ── */

/* Target_Group_Size is empty on every ring in Zoho, so a ring is full at the
   size a Sales admin sets: 8 in person, 6 virtual (1 Dec meeting notes). A
   size typed on the ring in Zoho wins. */
const isVirtual = r => /virtual/i.test(`${r.name || ''} ${r.meetingFormat || ''}`);
const isTestRing = r => /\btest\b/i.test(r.name || '');
async function ringSizes() {
  const [inPerson, virtual] = await Promise.all([setting('salesRingSize', '8'), setting('salesVirtualRingSize', '6')]);
  return { inPerson: Number(inPerson) || 8, virtual: Number(virtual) || 6 };
}

/**
 * Active members (name, business, city and state, rings: nothing else, money
 * stays in Member Support) and every ring with its room. A ring's pin sits in
 * the middle of its members' pins; a virtual ring has no place.
 */
async function membersAndRings() {
  const [contacts, links, ringRows, cached, sizes] = await Promise.all([
    zoho.coql(queries.allActiveMembers()), zoho.coql(queries.allGroupMembers()), zoho.coql(queries.ringsForRep(null)),
    q.allGeocodes(), ringSizes(),
  ]);
  const members = contacts.map(fromZoho.member).filter(m => /^active$/i.test(m.status)).map(m => ({ ...m, state: m.region }));
  const rings = ringRows.map(fromZoho.ring).filter(r => r.active && !isTestRing(r));
  const ringById = new Map(rings.map(r => [r.id, r]));
  const pos = new Map(cached.filter(x => x.lat != null).map(x => [x.address_key, x]));
  const inRings = new Map(), ofRing = new Map();
  for (const l of links) {
    const c = l.Members?.id, g = l.Growth_Ring_Groups?.id;
    if (!c || !ringById.has(g)) continue;
    (inRings.get(c) || inRings.set(c, []).get(c)).push(g);
    (ofRing.get(g) || ofRing.set(g, new Set()).get(g)).add(c);
  }
  const outMembers = members.map(m => {
    const p = pos.get(geo.keyOf(m));
    return { id: m.id, name: m.name, business: m.business, city: m.city || '', state: stateCode(m.state),
      rings: (inRings.get(m.id) || []).map(id => ringById.get(id).name), lat: p ? p.lat : null, lng: p ? p.lng : null };
  });
  const byId = new Map(outMembers.map(m => [m.id, m]));
  const outRings = rings.map(r => {
    const virtual = isVirtual(r);
    const ids = [...(ofRing.get(r.id) || [])].filter(id => byId.has(id));
    const placed = ids.map(id => byId.get(id)).filter(m => m.lat != null);
    const size = r.capacity || (virtual ? sizes.virtual : sizes.inPerson);
    // Active members linked in Zoho; Zoho's own count when no links are read
    const count = ids.length || Number(r.memberCount) || 0;
    const states = countStates(ids.map(id => byId.get(id).state));
    return { id: r.id, name: r.name, virtual, members: count, size, room: Math.max(0, size - count),
      sizeFromZoho: !!r.capacity, rep: r.repName || '', facilitator: r.facName || '', state: states[0] || '',
      lat: !virtual && placed.length ? mid(placed.map(m => m.lat)) : null,
      lng: !virtual && placed.length ? mid(placed.map(m => m.lng)) : null };
  }).sort((a, b) => b.room - a.room || String(a.name).localeCompare(String(b.name), undefined, { numeric: true }));
  const pending = geo.missing(members, new Map(cached.map(x => [x.address_key, x]))).length;
  return { members: outMembers, rings: outRings, sizes, pending, addresses: members, located: outMembers.filter(m => m.lat != null).length, total: outMembers.length };
}
/** The middle value: one member who moved away does not drag the ring's pin with them */
const mid = xs => { const v = xs.slice().sort((a, b) => a - b), h = v.length >> 1;
  return Math.round((v.length % 2 ? v[h] : (v[h - 1] + v[h]) / 2) * 1e5) / 1e5; };
/** The states in a list, most common first */
function countStates(list) {
  const n = new Map();
  list.filter(Boolean).forEach(s => n.set(s, (n.get(s) || 0) + 1));
  return [...n].sort((a, b) => b[1] - a[1]).map(x => x[0]);
}

/** The month (YYYY-MM) a Zoho time falls in, on Symbiz's clock (Eastern) */
const monthOf = t => {
  if (!t) return '';
  const d = new Date(t);
  if (isNaN(+d)) return String(t).slice(0, 7);
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit' }).formatToParts(d);
  return `${p.find(x => x.type === 'year').value}-${p.find(x => x.type === 'month').value}`;
};
function lastMonths(n, day = easternDay()) {
  const out = [];
  let y = Number(day.slice(0, 4)), m = Number(day.slice(5, 7));
  for (let i = 0; i < n; i++) { out.unshift(`${y}-${String(m).padStart(2, '0')}`); if (--m === 0) { m = 12; y--; } }
  return out;
}

/**
 * Leads made and leads converted, month by month for a year, by source and by
 * rep, with the members who joined (paid start date) beside them. Zoho cannot
 * filter on the conversion time, so every converted lead is read and counted
 * by the month it converted.
 */
async function conversions(day = easternDay()) {
  const months = lastMonths(12, day), from = months[0] + '-01';
  const since = easternStart(from).toISOString().replace(/\.\d{3}Z$/, '+00:00');
  const F = 'id, Full_Name, Created_Time, Converted__s, Converted_Date_Time, Lead_Source, Sales_Rep';
  const [made, converted, joined] = await Promise.all([
    zoho.coql(`select ${F} from Leads where Created_Time >= '${since}' limit 200`),
    zoho.coql(`select ${F} from Leads where Converted__s = true limit 200`),
    zoho.coql(`select id, Paid_Membership_StartDate from ${M.CONTACT} where Paid_Membership_StartDate >= '${from}' limit 200`).catch(() => []),
  ]);
  const inRange = mo => mo >= months[0] && mo <= months[months.length - 1];
  // The fake Zoho in tests ignores "where": check each row here too
  const madeRows = made.filter(z => inRange(monthOf(z.Created_Time)));
  const convRows = converted.filter(z => z.Converted__s === true && inRange(monthOf(z.Converted_Date_Time || z.Created_Time)));
  const joinRows = joined.filter(z => z.Paid_Membership_StartDate && inRange(String(z.Paid_Membership_StartDate).slice(0, 7)));
  const src = z => (z.Lead_Source && z.Lead_Source !== '-None-' ? z.Lead_Source : 'No source');
  const rep = z => z.Sales_Rep?.name || 'No sales rep';

  const byMonth = months.map(mo => ({ month: mo,
    leads: madeRows.filter(z => monthOf(z.Created_Time) === mo).length,
    converted: convRows.filter(z => monthOf(z.Converted_Date_Time || z.Created_Time) === mo).length,
    joined: joinRows.filter(z => String(z.Paid_Membership_StartDate).slice(0, 7) === mo).length }));
  const group = key => {
    const g = new Map();
    const row = k => g.get(k) || g.set(k, { name: k, leads: 0, converted: 0 }).get(k);
    madeRows.forEach(z => { row(key(z)).leads++; });
    convRows.forEach(z => { row(key(z)).converted++; });
    return [...g.values()].sort((a, b) => b.converted - a.converted || b.leads - a.leads || a.name.localeCompare(b.name));
  };
  const days = convRows.filter(z => z.Converted_Date_Time && z.Created_Time)
    .map(z => Math.max(0, Math.round((new Date(z.Converted_Date_Time) - new Date(z.Created_Time)) / 86400e3))).sort((a, b) => a - b);
  const median = days.length ? (days.length % 2 ? days[(days.length - 1) / 2] : Math.round((days[days.length / 2 - 1] + days[days.length / 2]) / 2)) : null;
  const recent = convRows.slice().sort((a, b) => String(b.Converted_Date_Time || '').localeCompare(String(a.Converted_Date_Time || ''))).slice(0, 10)
    .map(z => ({ id: z.id, name: z.Full_Name || '', source: src(z) === 'No source' ? '' : src(z), rep: z.Sales_Rep?.name || '',
      converted: z.Converted_Date_Time || null,
      days: z.Converted_Date_Time && z.Created_Time ? Math.max(0, Math.round((new Date(z.Converted_Date_Time) - new Date(z.Created_Time)) / 86400e3)) : null }));
  return { from, to: day, months: byMonth, bySource: group(src), byRep: group(rep),
    totals: { leads: madeRows.length, converted: convRows.length, joined: joinRows.length, medianDays: median },
    recent, at: new Date().toISOString() };
}

function mount(r, { need, wrap, kickBackground, netlifySite, recordOwner, siteUrl }) {
  mountHandoffs(r, { need, wrap, siteUrl });
  mountTabs(r, { need, wrap });
  const guard = need('viewer');
  const n = rows => Number((rows && rows[0] && (rows[0]['COUNT(id)'] ?? rows[0].count)) || 0);

  /** The numbers on the sales dashboard */
  r.get('/hub/sales/summary', ...guard, wrap(async (req, res) => {
    const day = easternDay(), wk = weekStart(day), p = periods(day);
    const active = `select COUNT(id) from ${M.CONTACT} where Active = true and Status = 'Active'`;
    const joined = from => `select COUNT(id) from ${M.CONTACT} where (Active = true and Status = 'Active') and Paid_Membership_StartDate >= '${from}'`;
    const since = easternStart(wk).toISOString();
    const [act, yr, qtr, events, calls, quota, mine] = await Promise.all([
      zoho.coql(active).then(n), zoho.coql(joined(p.yearStart)).then(n), zoho.coql(joined(p.quarterStart)).then(n),
      zoho.coql(queries.portalEvents()).then(rows => rows.map(fromZoho.event)),
      // Every call in Zoho since Monday: those logged here and those entered in Zoho
      zoho.coql(`select id, Call_Start_Time from Calls where Call_Start_Time >= '${zohoTime(since)}' limit 200`)
        // Zoho answers in its own time zone (+05:30): compare instants, not text
        .then(rows => rows.filter(c => c.Call_Start_Time && Date.parse(c.Call_Start_Time) >= Date.parse(since)).length).catch(() => null),
      setting('salesCallQuota', '5'),
      one(`SELECT COUNT(*)::int AS c FROM sales_calls WHERE user_id = $1 AND called_at >= $2 AND kind = 'Phone call'`, [req.user.id, since]),
    ]);
    const upcoming = events.filter(e => e.date && e.date >= day && !/cancel/i.test(e.status || ''))
      .sort((a, b) => (a.date + (a.time || '')).localeCompare(b.date + (b.time || ''))).slice(0, 8);
    res.json({
      members: { active: act, joinedYear: yr, joinedQuarter: qtr, year: p.year, quarter: p.quarter, yearStart: p.yearStart, quarterStart: p.quarterStart },
      calls: { thisWeek: calls, mine: mine ? mine.c : 0, quota: Number(quota) || 5, weekStart: wk },
      events: upcoming.map(e => ({ id: e.id, title: e.title, type: e.type, date: e.date, time: e.time, city: e.city, state: e.state,
        format: e.format, registrationCount: e.registrationCount, joinLink: e.joinLink })),
      at: new Date().toISOString(),
    });
  }));

  /** Every open lead, newest first, with a map position where the address is placed */
  let leadCache = null;
  r.get('/hub/sales/leads', ...guard, wrap(async (req, res) => {
    if (leadCache && req.query.fresh !== '1' && Date.now() - leadCache.at < (leadCache.body.pending ? 60000 : 300000)) {
      return res.json(await withAssignments(leadCache.body));
    }
    const [leads, cached] = await Promise.all([activeLeads(), q.allGeocodes()]);
    const pos = new Map(cached.filter(x => x.lat != null).map(x => [x.address_key, x]));
    const out = leads.map(l => { const p = pos.get(geo.keyOf(l)); return { ...l, lat: p ? p.lat : null, lng: p ? p.lng : null }; });
    const pending = geo.missing(leads, new Map(cached.map(x => [x.address_key, x]))).length;
    const site = netlifySite(req);
    if (pending) {
      if (site) await kickBackground(site, 'geocode-background');
      else await geo.geocodeMissing(leads, { budgetMs: 4000 }).catch(e => console.error('[geocode leads]', e.message));
    }
    const body = { leads: out, total: out.length, located: out.filter(l => l.lat != null).length,
      noAddress: leads.filter(l => !geo.hasAddress(l)).length, noState: leads.filter(l => !l.state).length,
      noPhone: leads.filter(l => !l.phone).length, noEmail: leads.filter(l => !l.email).length,
      unassigned: leads.filter(l => !l.salesRepId).length, pending, at: new Date().toISOString() };
    if (!pending || site) leadCache = { at: Date.now(), body };
    res.json(await withAssignments(body));
  }));

  /** Members and rings for the map: kept 5 minutes, 1 while addresses are being placed */
  let ringCache = null;
  r.get('/hub/sales/rings', ...guard, wrap(async (req, res) => {
    if (ringCache && req.query.fresh !== '1' && Date.now() - ringCache.at < (ringCache.body.pending ? 60000 : 300000)) {
      return res.json(ringCache.body);
    }
    let body = { ...(await membersAndRings()), at: new Date().toISOString() };
    const site = netlifySite(req);
    if (body.pending && site) await kickBackground(site, 'geocode-background');
    else if (body.pending) {
      // No background worker (a local run): place some now and read again
      await geo.geocodeMissing(body.addresses, { budgetMs: 4000 }).catch(e => console.error('[geocode members]', e.message));
      body = { ...(await membersAndRings()), at: new Date().toISOString() };
    }
    delete body.addresses;
    ringCache = { at: Date.now(), body };
    res.json(body);
  }));

  /** Leads made and converted, the last 12 months: kept 15 minutes */
  let convCache = null;
  r.get('/hub/sales/conversions', ...guard, wrap(async (req, res) => {
    if (convCache && req.query.fresh !== '1' && Date.now() - convCache.at < 900000) return res.json(convCache.body);
    const body = await conversions();
    convCache = { at: Date.now(), body };
    res.json(body);
  }));

  /** The sales team, each person's area, and the settings */
  r.get('/hub/sales/team', ...guard, wrap(async (req, res) => {
    const [people, quota, weekly, sizes] = await Promise.all([team(), setting('salesCallQuota', '5'), setting('hubSalesWeeklyEmail', 'off'), ringSizes()]);
    const me = people.find(p => p.userId === req.user.id);
    res.json({ people, myId: req.user.id, myStates: me ? me.states : [], myRole: req.workspace.role,
      settings: { quota: Number(quota) || 5, weeklyEmail: weekly === 'on', mailOn: cfg.mail.enabled, ringSize: sizes.inPerson, virtualRingSize: sizes.virtual },
      callResults: CALL_RESULTS, contactKinds: CONTACT_KINDS, resultsByKind: Object.fromEntries(CONTACT_KINDS.map(k => [k, resultsFor(k)])) });
  }));

  /** Set someone's area (managers and admins) */
  r.put('/hub/sales/areas/:userId', ...need('manager'), wrap(async (req, res) => {
    const people = await team();
    const who = people.find(p => p.userId === req.params.userId);
    if (!who) return res.status(404).json({ error: 'That person is not in Sales' });
    const raw = Array.isArray(req.body?.states) ? req.body.states : String(req.body?.states || '').split(/[\s,;]+/);
    const states = parseStates(raw.join(','));
    if (states.some(s => !/^[A-Z]{2}$/.test(s))) return res.status(400).json({ error: 'Use two-letter state codes, like PA, OH, IN' });
    await query(`INSERT INTO sales_areas (user_id, org_id, states, updated_by, updated_at) VALUES ($1,$2,$3,$4, now())
      ON CONFLICT (user_id) DO UPDATE SET states = EXCLUDED.states, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [who.userId, ORG, states.join(','), req.user.id]);
    await audit(req.user.id, 'hub.sales.area', { user: who.userId, states }, req.ip);
    res.json({ ok: true, states });
  }));

  /** Workspace settings (admins) */
  r.put('/hub/sales/settings', ...need('admin'), wrap(async (req, res) => {
    const b = req.body || {};
    // Check everything first, so a bad value saves nothing
    const save = [];
    if (b.quota !== undefined) {
      const qn = Math.round(Number(b.quota));
      if (!(qn >= 0 && qn <= 200)) return res.status(400).json({ error: 'The weekly call quota is a number from 0 to 200' });
      save.push(['salesCallQuota', qn]);
    }
    for (const [k, key, label] of [['ringSize', 'salesRingSize', 'An in-person ring'], ['virtualRingSize', 'salesVirtualRingSize', 'A virtual ring']]) {
      if (b[k] === undefined) continue;
      const n = Math.round(Number(b[k]));
      if (!(n >= 2 && n <= 30)) return res.status(400).json({ error: `${label} is full at a number from 2 to 30` });
      save.push([key, n]);
      ringCache = null;
    }
    for (const [key, v] of save) await q.setSetting(key, String(v));
    if (b.weeklyEmail !== undefined) await q.setSetting('hubSalesWeeklyEmail', b.weeklyEmail ? 'on' : 'off');
    await audit(req.user.id, 'hub.sales.settings', b, req.ip);
    res.json({ ok: true });
  }));

  /** Calls logged on one lead from the hub */
  r.get('/hub/sales/leads/:id/calls', ...guard, wrap(async (req, res) => {
    const rows = await query(`SELECT c.id, c.kind, c.result, c.notes, c.called_at, c.zoho_id, u.name AS by_name FROM sales_calls c
      LEFT JOIN users u ON u.id = c.user_id WHERE c.lead_id = $1 ORDER BY c.called_at DESC LIMIT 50`, [String(req.params.id)]);
    res.json(rows.map(c => ({ id: c.id, kind: c.kind || 'Phone call', result: c.result, notes: c.notes, at: c.called_at, by: c.by_name || '', inZoho: !!c.zoho_id })));
  }));

  /**
   * Dale, 9 Dec: every earlier contact with a lead, without going to Zoho.
   * Calls, notes and meetings on the lead in Zoho (however they were entered),
   * the lead's own Internal Notes and Lead Notes, and what was logged here.
   */
  r.get('/hub/sales/leads/:id/history', ...guard, wrap(async (req, res) => {
    const leadId = String(req.params.id).replace(/[^0-9A-Za-z]/g, '');
    const settle = p => p.then(v => v, () => null);
    const [leadRows, calls, notes, meetings, hub] = await Promise.all([
      settle(zoho.coql(`select id, Full_Name, Internal_Notes, Lead_Notes from Leads where id = '${leadId}' limit 1`)),
      settle(zoho.coql(`select id, Subject, Call_Start_Time, Call_Result, Call_Type, Call_Duration, Description, Owner, What_Id from Calls where What_Id = '${leadId}' limit 200`)),
      settle(zoho.coql(`select id, Note_Title, Note_Content, Parent_Id, Created_Time, Created_By from Notes where Parent_Id = '${leadId}' limit 200`)),
      settle(zoho.coql(`select id, Event_Title, Start_DateTime, Venue, Description, Owner, What_Id from Events where What_Id = '${leadId}' limit 200`)),
      query(`SELECT c.kind, c.result, c.notes, c.called_at, c.zoho_id, u.name AS by_name FROM sales_calls c
        LEFT JOIN users u ON u.id = c.user_id WHERE c.lead_id = $1`, [leadId]),
    ]);
    const lead = (leadRows || []).find(x => String(x.id) === leadId);
    if (!lead) return res.status(404).json({ error: 'That lead is not in Zoho any more' });
    const logged = new Map(hub.filter(h => h.zoho_id).map(h => [String(h.zoho_id), h]));
    const byOf = (z, fallback) => { const h = logged.get(String(z.id)); return h ? h.by_name || fallback : fallback; };
    const strip = t => String(t || '').replace(/\n*Logged in Symbiz Hub by [^\n]*$/, '').trim();
    const entries = [];
    // The fake Zoho in tests ignores "where": check the link here too
    for (const c of (calls || []).filter(c => String(c.What_Id?.id ?? leadId) === leadId)) {
      const h = logged.get(String(c.id));
      entries.push({ id: 'call:' + c.id, kind: h ? h.kind || 'Phone call' : 'Phone call', at: c.Call_Start_Time || null,
        result: c.Call_Result || '', notes: strip(c.Description), by: byOf(c, c.Owner?.name || ''), title: c.Subject || '', fromHub: !!h });
    }
    for (const n of (notes || []).filter(n => String(n.Parent_Id?.id ?? '') === leadId)) {
      const h = logged.get(String(n.id));
      entries.push({ id: 'note:' + n.id, kind: h ? h.kind : 'Note', at: (h && h.called_at) || n.Created_Time || null, result: h ? h.result : '',
        notes: h ? h.notes || '' : String(n.Note_Content || '').trim(), title: n.Note_Title || '',
        by: byOf(n, n.Created_By?.name || ''), fromHub: !!h });
    }
    for (const e of (meetings || []).filter(e => String(e.What_Id?.id ?? '') === leadId)) {
      entries.push({ id: 'meeting:' + e.id, kind: 'Meeting', at: e.Start_DateTime || null, result: '', title: e.Event_Title || '',
        notes: [e.Venue, e.Description].filter(Boolean).join(' – '), by: e.Owner?.name || '', fromHub: false });
    }
    // Logged here but not found in Zoho (yet): still shown
    const seen = new Set(entries.map(e => e.id.split(':')[1]));
    for (const h of hub.filter(h => !h.zoho_id || !seen.has(String(h.zoho_id)))) {
      entries.push({ id: 'hub:' + (h.zoho_id || h.called_at), kind: h.kind || 'Phone call', at: h.called_at, result: h.result || '',
        notes: h.notes || '', title: '', by: h.by_name || '', fromHub: true });
    }
    entries.sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0));
    res.json({ entries, internalNotes: lead.Internal_Notes || '', leadNotes: lead.Lead_Notes || '',
      partial: [calls, notes, meetings].some(x => x === null) });
  }));

  /**
   * Log a call on a lead. The call goes into Zoho (Calls, linked to the lead),
   * and the lead's status and follow-up date are updated when given.
   */
  r.post('/hub/sales/leads/:id/calls', ...need('member'), wrap(async (req, res) => {
    if (cfg.readOnly) return res.status(423).json({ error: 'The site is in read-only mode, so nothing can be saved to Zoho yet.', readOnly: true });
    const b = req.body || {};
    const leadId = String(req.params.id).replace(/[^0-9A-Za-z]/g, '');
    const kind = b.kind ? String(b.kind) : 'Phone call';
    if (!CONTACT_KINDS.includes(kind)) return res.status(400).json({ error: 'Choose how you were in touch' });
    const phone = kind === 'Phone call';
    const result = String(b.result || '');
    if (!resultsFor(kind).includes(result)) return res.status(400).json({ error: phone ? 'Choose how the call went' : 'Choose how it went' });
    const at = b.at ? new Date(b.at) : new Date();
    if (isNaN(+at) || at > new Date(Date.now() + 3600e3) || at < new Date(Date.now() - 60 * 86400e3)) {
      return res.status(400).json({ error: `The ${phone ? 'call' : 'contact'} time must be in the last 60 days` });
    }
    const minutes = Math.max(0, Math.min(600, Math.round(Number(b.minutes) || 0)));
    const notes = String(b.notes || '').trim().slice(0, 4000);
    const followUp = b.followUp ? String(b.followUp).slice(0, 10) : '';
    if (followUp && !/^\d{4}-\d{2}-\d{2}$/.test(followUp)) return res.status(400).json({ error: 'The follow-up date is not a date' });
    const status = String(b.status || '').trim();

    const lead = (await zoho.coql(`select id, Full_Name, Lead_Status, Internal_Notes from Leads where id = '${leadId}' limit 1`))
      .find(x => String(x.id) === leadId);
    if (!lead) return res.status(404).json({ error: 'That lead is not in Zoho any more' });
    if (status && status !== lead.Lead_Status) {
      // Only a status already in use on Symbiz's leads: Zoho's own list differs by layout
      const used = new Set((await activeLeads()).map(l => l.status).filter(Boolean));
      if (!used.has(status)) return res.status(400).json({ error: 'Choose a status from the list' });
    }

    let zohoId;
    if (phone) {
      const owner = recordOwner ? await recordOwner().catch(() => ({})) : {};
      const [made] = await zoho.insertRecords('Calls', [{
        ...owner,
        Subject: `Call with ${lead.Full_Name || 'lead'}`,
        Call_Type: 'Outbound',
        Call_Start_Time: zohoTime(at),
        Call_Duration: `${minutes}:00`,
        Call_Duration_in_seconds: minutes * 60,
        Call_Result: result,
        What_Id: { id: leadId },
        ['$se_module']: 'Leads',
        Description: [notes, `Logged in Symbiz Hub by ${req.user.name}.`].filter(Boolean).join('\n\n'),
      }]);
      zohoId = made && made.details && made.details.id;
      if (!zohoId) return res.status(502).json({ error: `Zoho did not save the call: ${(made && made.message) || 'no answer'}` });
    } else {
      // In person, email, text: a note on the lead, dated when it happened
      const out = await zoho.request(`/Leads/${leadId}/Notes`, { method: 'POST', body: { data: [{
        Note_Title: `${kind} · ${result} · ${req.user.name}`,
        Note_Content: [`${kind} on ${usDate(at)}: ${result}`, notes, `Logged in Symbiz Hub by ${req.user.name}.`].filter(Boolean).join('\n\n'),
      }] } });
      const made = out && out.data && out.data[0];
      zohoId = made && made.details && made.details.id;
      if (!zohoId) return res.status(502).json({ error: `Zoho did not save the note: ${(made && made.message) || 'no answer'}` });
    }

    const change = {};
    if (status && status !== lead.Lead_Status) change.Lead_Status = status;
    if (followUp) change.Lead_Follow_Up_Date = followUp;
    const saved = rec => zoho.updateRecords('Leads', [{ id: leadId, ...rec }])
      .then(([u]) => !!(u && u.details && u.details.id), () => false);
    const updated = Object.keys(change).length ? await saved(change) : true;
    // Its own write, so a problem here never loses the status or follow-up date
    const withLine = internalNotesWith(lead.Internal_Notes, { at, kind, by: req.user.name, result, notes });
    const lined = withLine ? await saved({ Internal_Notes: withLine }) : false;
    await query(`INSERT INTO sales_calls (org_id, lead_id, lead_name, user_id, zoho_id, result, notes, called_at, kind)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [ORG, leadId, lead.Full_Name || '', req.user.id, zohoId, result, notes, at.toISOString(), kind]);
    await audit(req.user.id, 'hub.sales.call', { lead: leadId, call: zohoId, kind, result, change, internalNotes: lined }, req.ip);
    leadCache = null;
    const what = phone ? 'The call' : 'The contact';
    const warning = !updated ? `${what} is saved, but the lead's status or follow-up date could not be changed in Zoho.`
      : !withLine ? `${what} is saved, but the lead's Internal Notes are full (2,000 characters), so it is not in the Leads list. Make room in Zoho.`
      : !lined ? `${what} is saved, but it could not be added to the lead's Internal Notes in Zoho.` : undefined;
    res.status(201).json({ ok: true, id: zohoId, leadUpdated: updated, internalNotes: lined, warning });
  }));
}

/* ── Hand-offs: a new member passed from Sales to Member Support ──
   Kept in the hub's database: nothing in Zoho is changed. Sales sees how it
   went; Member Support (Rep Hub's Onboarding) takes it from there. */

const HANDOFF_STATUSES = ['New', 'Called', 'Visiting a ring', 'In a ring', 'Not joining'];
const HANDOFF_DONE = ['In a ring', 'Not joining'];
const qesc = v => String(v == null ? '' : v).replace(/'/g, '');
const handoffOut = h => ({
  id: h.id, leadId: h.lead_id, name: h.lead_name || '', business: h.business || '', phone: h.phone || '', email: h.email || '',
  city: h.city || '', state: h.state || '', contactId: h.contact_id || null, ringId: h.ring_id || null, ringName: h.ring_name || '',
  note: h.note || '', by: h.by_name || '', status: h.status, reply: h.reply || '', repliedBy: h.replied_by || '',
  done: HANDOFF_DONE.includes(h.status), history: (() => { try { return JSON.parse(h.history || '[]').slice(-10); } catch (_) { return []; } })(),
  at: h.created_at, updatedAt: h.updated_at,
});

function handoffEmail(h, link) {
  const e = escHtml;
  return `<!doctype html><html><body style="margin:0;background:#F2F5EC;font-family:-apple-system,Segoe UI,Arial,sans-serif;color:#1E2A20">
  <div style="max-width:560px;margin:0 auto;padding:24px 18px;">
    <h1 style="font-size:19px;margin:0 0 8px">A new member from Sales: ${e(h.lead_name)}</h1>
    <p style="font-size:14.5px;margin:0 0 12px;color:#3A4537">${e(h.by_name)} handed them to Member Support${h.ring_name ? ` and suggests <strong>${e(h.ring_name)}</strong>` : ''}.</p>
    <p style="font-size:14.5px;margin:0 0 12px;padding:10px 12px;background:#fff;border-radius:8px">${e(h.note).replace(/\n/g, '<br>')}</p>
    <p style="font-size:14px;margin:0 0 4px">${[h.business, [h.city, h.state].filter(Boolean).join(', '), h.phone].filter(Boolean).map(e).join(' · ')}</p>
    <p style="font-size:13px;color:#687163;margin:18px 0 0">${link ? `<a href="${e(link)}">Open Onboarding in Rep Hub</a>` : 'Open Onboarding in Rep Hub'} to say how it goes; Sales sees your reply.</p>
  </div></body></html>`;
}

/* ── Mel's list (1 Dec): the Sales tabs that match Rep Hub's ── */

/** Who each lead is given to (Approvals), added when the leads are sent */
async function withAssignments(body) {
  const rows = await query('SELECT lead_id, user_id FROM sales_assignments WHERE org_id = $1', [ORG]);
  const to = new Map(rows.map(x => [x.lead_id, x.user_id]));
  return { ...body, leads: body.leads.map(l => ({ ...l, assignedTo: to.get(String(l.id)) || null })) };
}

/** Every event and summit in Zoho, newest first, for Calendar and Summits */
let eventCache = null;
async function allEvents(fresh) {
  if (!fresh && eventCache && Date.now() - eventCache.at < 600000) return eventCache.rows;
  const rows = await zoho.coql(`select id, Name, Event_Type, Event_Date_and_Time, Event_Venue, Event_City, Event_State,
      Event_Format, Event_Status, Regional_Rep, Registration_Count, Total_Registered_People, Attendance_Count, Meeting_Join_Link, Show_on_Portal
    from ${M.EVENT} where id is not null order by Event_Date_and_Time desc limit 200`);
  const out = rows.filter(z => !/\btest\b/i.test(z.Name || '')).map(fromZoho.event).filter(e => e.date)
    .map(e => ({ id: e.id, title: e.title, type: e.type, date: e.date, time: e.time, venue: e.venue, city: String(e.city).replace(/,\s*$/, ''),
      state: stateCode(e.state), format: e.format, status: e.status, rep: e.repName || '', registered: e.registrationCount ?? null,
      attended: e.attendanceCount ?? null, joinLink: e.joinLink, onPortal: e.showOnPortal }))
    .sort((a, b) => (b.date + (b.time || '')).localeCompare(a.date + (a.time || '')));
  eventCache = { at: Date.now(), rows: out };
  return out;
}

function mountTabs(r, { need, wrap }) {
  /** Events and summits (Calendar, Summits) */
  r.get('/hub/sales/events', ...need('viewer'), wrap(async (req, res) => {
    res.json({ events: await allEvents(req.query.fresh === '1'), at: new Date().toISOString() });
  }));

  /** Calls logged from the hub (Visits, Rep manager). A member sees their own; the rest see the team's. */
  r.get('/hub/sales/calls', ...need('viewer'), wrap(async (req, res) => {
    const days = Math.max(7, Math.min(400, Number(req.query.days) || 90));
    const since = new Date(Date.now() - days * 86400e3).toISOString();
    const own = req.workspace.role === 'member';
    const rows = await query(`SELECT c.id, c.kind, c.lead_id, c.lead_name, c.user_id, c.result, c.notes, c.called_at, c.zoho_id, u.name AS by_name
      FROM sales_calls c LEFT JOIN users u ON u.id = c.user_id WHERE c.org_id = $1 AND c.called_at >= $2${own ? ' AND c.user_id = $3' : ''}
      ORDER BY c.called_at DESC LIMIT 2000`, own ? [ORG, since, req.user.id] : [ORG, since]);
    res.json({ days, own, calls: rows.map(c => ({ id: c.id, leadId: c.lead_id, lead: c.lead_name || '', userId: c.user_id, by: c.by_name || '',
      kind: c.kind || 'Phone call', result: c.result, notes: c.notes || '', at: c.called_at, inZoho: !!c.zoho_id })) });
  }));

  /** Mel, 10 Dec: members who are no longer active, for Sales to see. Same
      details as the Members tab (no phone numbers or payments). */
  r.get('/hub/sales/members/inactive', ...need('viewer'), wrap(async (req, res) => {
    const rows = await zoho.coql(queries.inactiveMembers());
    res.json({ members: rows.filter(c => c.Active === false).map(fromZoho.member).map(m => ({
      id: m.id, name: m.name, business: m.business, city: m.city, state: stateCode(m.region), status: m.status,
      memberSince: m.memberSince, joined: m.joined })).sort((a, b) => a.name.localeCompare(b.name)), at: new Date().toISOString() });
  }));

  /** Give a lead to someone in Sales, or take it back (managers and admins) */
  r.put('/hub/sales/leads/:id/assign', ...need('manager'), wrap(async (req, res) => {
    const leadId = String(req.params.id).replace(/[^0-9A-Za-z]/g, '');
    const userId = req.body && req.body.userId ? String(req.body.userId) : '';
    if (!userId) {
      await query('DELETE FROM sales_assignments WHERE lead_id = $1 AND org_id = $2', [leadId, ORG]);
      await audit(req.user.id, 'hub.sales.assign', { lead: leadId, to: null }, req.ip);
      return res.json({ ok: true, assignedTo: null });
    }
    const who = (await team()).find(p => p.userId === userId);
    if (!who) return res.status(400).json({ error: 'That person is not in Sales' });
    const l = (await activeLeads()).find(x => String(x.id) === leadId), note = String((req.body && req.body.note) || '').trim().slice(0, 500);
    if (!l) return res.status(404).json({ error: 'That lead is not open in Zoho' });
    const had = await one('SELECT user_id FROM sales_assignments WHERE lead_id = $1', [leadId]);
    await query(`INSERT INTO sales_assignments (lead_id, org_id, user_id, by_user, at) VALUES ($1,$2,$3,$4, now())
      ON CONFLICT (lead_id) DO UPDATE SET user_id = EXCLUDED.user_id, by_user = EXCLUDED.by_user, at = now()`, [leadId, ORG, userId, req.user.id]);
    await audit(req.user.id, 'hub.sales.assign', { lead: leadId, to: userId }, req.ip);
    if (!had) await require('./pay').quietly('lead given out', require('./payrun').leadAssigned)(req.user, l, userId, note, req.ip);
    await require('./tools').notify([userId], { ws: 'sales', by: req.user.id, link: '/sales/leads',
      text: `${req.user.name} gave you a lead: ${l ? l.name : 'a new lead'}${l && l.state ? ' (' + l.state + ')' : ''}${note ? ': ' + note : ''}` });
    res.json({ ok: true, assignedTo: userId });
  }));
}

function mountHandoffs(r, { need, wrap, siteUrl }) {
  /** Every hand-off, newest first (anyone in Sales) */
  r.get('/hub/sales/handoffs', ...need('viewer'), wrap(async (req, res) => {
    const rows = await query('SELECT * FROM sales_handoffs WHERE org_id = $1 ORDER BY created_at DESC LIMIT 500', [ORG]);
    res.json({ handoffs: rows.map(handoffOut), statuses: HANDOFF_STATUSES });
  }));

  /** Hand a lead who has joined to Member Support */
  r.post('/hub/sales/leads/:id/handoff', ...need('member'), wrap(async (req, res) => {
    const b = req.body || {};
    const leadId = String(req.params.id).replace(/[^0-9A-Za-z]/g, '');
    const note = String(b.note || '').trim().slice(0, 2000);
    if (note.length < 5) return res.status(400).json({ error: 'Write Member Support a short note: who they are and what they need' });
    const open = await one(`SELECT id FROM sales_handoffs WHERE lead_id = $1 AND status NOT IN ('In a ring', 'Not joining')`, [leadId]);
    if (open) return res.status(409).json({ error: 'This lead is already with Member Support', id: open.id });
    const lead = (await zoho.coql(`select ${LEAD_FIELDS} from Leads where id = '${leadId}' limit 1`)).find(x => String(x.id) === leadId);
    if (!lead) return res.status(404).json({ error: 'That lead is not in Zoho any more' });
    const l = fromLead(lead);
    // Who signed them, when it is not the person handing over
    const signer = b.signerId ? (await team()).find(p => p.userId === String(b.signerId)) : null;
    if (b.signerId && !signer) return res.status(400).json({ error: 'That person is not in Sales' });
    let ring = null;
    if (b.ringId) {
      ring = (await zoho.coql(queries.ringsForRep(null))).map(fromZoho.ring).find(x => x.id === String(b.ringId) && x.active && !isTestRing(x));
      if (!ring) return res.status(400).json({ error: 'Choose a ring from the list' });
    }
    // The member's Zoho contact, when it already exists (same email)
    let contactId = null;
    if (l.email) {
      const em = qesc(l.email).toLowerCase();
      const hit = (await zoho.coql(`select id, Email from ${M.CONTACT} where Email = '${em}' limit 5`).catch(() => []))
        .find(c => String(c.Email || '').toLowerCase() === em);
      contactId = hit ? hit.id : null;
    }
    const history = [{ at: new Date().toISOString(), by: req.user.name, status: 'New', note: 'Handed over by Sales' }];
    const [row] = await query(`INSERT INTO sales_handoffs (org_id, lead_id, lead_name, business, phone, email, city, state, contact_id,
        ring_id, ring_name, ring_rep_id, note, by_user, by_name, history)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
    [ORG, leadId, l.name, l.business, l.phone, l.email, l.city, l.state, contactId,
      ring ? ring.id : null, ring ? ring.name : null, ring ? ring.repZohoId : null, note, req.user.id, req.user.name, JSON.stringify(history)]);
    await audit(req.user.id, 'hub.sales.handoff', { lead: leadId, handoff: row.id, ring: ring && ring.id }, req.ip);
    await require('./pay').quietly('new member credit', require('./payrun').creditFromHandoff)(req.user, row, { lead: l, ring, signerId: signer && signer.userId }, req.ip);
    // The lead is joined to the member's contact in Zoho once the office approves it
    const convert = await require('./pay').quietly('lead to member', require('./convert').ask)(row);
    // The suggested ring's rep hears about it, when they have a Rep Hub login
    let told = null;
    if (ring && ring.repZohoId) {
      const rep = await one('SELECT id, email, name FROM users WHERE zoho_owner_id = $1 AND active IS NOT FALSE LIMIT 1', [ring.repZohoId]).catch(() => null);
      if (rep && rep.email) {
        const site = siteUrl ? siteUrl(req) : '';
        await require('../reminders').queueEmail(rep.email, `New member from Sales: ${l.name}`, handoffEmail(row, site ? `${site}/?view=onboarding` : ''),
          { userId: rep.id, kind: 'sales-handoff' }).catch(() => null);
        told = rep.name;
      }
    }
    res.status(201).json({ ...handoffOut(row), told, convert: !!convert });
  }));
}

/** Member Support's side, in Rep Hub: the office sees every hand-off, a rep those for their rings */
function mountSupportHandoffs(r, { auth, wrap }) {
  const mine = req => req.user.role !== 'rep' ? { sql: '', args: [] }
    : { sql: ' AND ring_rep_id = $2', args: [String(req.user.zoho_owner_id || '-')] };
  r.get('/handoffs/sales', auth.authRequired, wrap(async (req, res) => {
    const m = mine(req);
    const rows = await query(`SELECT * FROM sales_handoffs WHERE org_id = $1${m.sql} ORDER BY created_at DESC LIMIT 300`, [ORG, ...m.args]);
    res.json({ handoffs: rows.map(handoffOut), statuses: HANDOFF_STATUSES });
  }));
  r.put('/handoffs/sales/:id', auth.authRequired, wrap(async (req, res) => {
    const id = Number(req.params.id) || 0;
    const h = req.user.role === 'rep'
      ? await one('SELECT * FROM sales_handoffs WHERE id = $1 AND org_id = $2 AND ring_rep_id = $3', [id, ORG, String(req.user.zoho_owner_id || '-')])
      : await one('SELECT * FROM sales_handoffs WHERE id = $1 AND org_id = $2', [id, ORG]);
    if (!h) return res.status(404).json({ error: 'That hand-off is not yours to change' });
    const b = req.body || {};
    const status = b.status === undefined ? h.status : String(b.status);
    if (!HANDOFF_STATUSES.includes(status)) return res.status(400).json({ error: 'Choose a status from the list' });
    const reply = b.reply === undefined ? (h.reply || '') : String(b.reply).trim().slice(0, 2000);
    const history = (() => { try { return JSON.parse(h.history || '[]'); } catch (_) { return []; } })();
    history.push({ at: new Date().toISOString(), by: req.user.name, status, note: reply !== (h.reply || '') ? reply : '' });
    const [row] = await query(`UPDATE sales_handoffs SET status = $2, reply = $3, replied_by = $4, history = $5, updated_at = now()
      WHERE id = $1 RETURNING *`, [h.id, status, reply || null, req.user.name, JSON.stringify(history.slice(-50))]);
    await audit(req.user.id, 'handoff.updated', { handoff: h.id, from: h.status, to: status }, req.ip);
    await require('./tools').notify([h.by_user], { ws: 'sales', by: req.user.id, link: '/sales/handoffs',
      text: `Member Support: ${h.lead_name || 'your hand-off'} is now ${status}${reply ? ' (' + String(reply).slice(0, 100) + ')' : ''}` });
    res.json(handoffOut(row));
  }));
}

/* ── The Monday email (switched on by a Sales admin) ── */

const escHtml = v => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function weeklyHtml({ person, quota, calls, newLeads, followUps, teamRows, link }) {
  const e = escHtml;
  const list = rows => rows.length
    ? `<ul style="padding-left:18px;margin:6px 0 14px">${rows.slice(0, 15).map(x => `<li style="margin:3px 0">${x}</li>`).join('')}</ul>`
    : '<p style="color:#687163;margin:6px 0 14px">None.</p>';
  return `<!doctype html><html><body style="margin:0;background:#F2F5EC;font-family:-apple-system,Segoe UI,Arial,sans-serif;color:#1E2A20">
  <div style="max-width:560px;margin:0 auto;padding:24px 18px;">
    <h1 style="font-size:19px;margin:0 0 6px">Your sales week, ${e(String(person.name).split(' ')[0])}</h1>
    <p style="font-size:14.5px;margin:0 0 16px;color:#3A4537">Last week you logged <strong>${calls}</strong> call${calls === 1 ? '' : 's'}
      against a quota of ${quota}.${person.states.length ? ` Your area: ${e(person.states.join(', '))}.` : ''}</p>
    <h2 style="font-size:15px;margin:0">Follow-ups due this week</h2>
    ${list(followUps.map(l => `${e(l.name)}${l.city ? ` · ${e(l.city)}` : ''} · ${e(l.followUp)}`))}
    <h2 style="font-size:15px;margin:0">New leads last week${person.states.length ? ' in your area' : ''}</h2>
    ${list(newLeads.map(l => `${e(l.name)}${l.city ? ` · ${e(l.city)}, ${e(l.state)}` : ''}${l.source ? ` · ${e(l.source)}` : ''}`))}
    ${teamRows ? `<h2 style="font-size:15px;margin:0">The team's calls last week</h2>${list(teamRows.map(e))}` : ''}
    <p style="font-size:13px;color:#687163;margin:18px 0 0">${link ? `<a href="${e(link)}">Open the Sales workspace</a>` : 'Open the Sales workspace'} to see your leads and log calls.</p>
  </div></body></html>`;
}

/** Each Sales member's week, by email. Off until a Sales admin switches it on. */
async function runSalesWeekly({ dryRun = false, site = '' } = {}) {
  if ((await setting('hubSalesWeeklyEmail', 'off')) !== 'on') return { skipped: 'switched off' };
  const day = easternDay(), thisMon = weekStart(day), lastMon = addDays(thisMon, -7);
  const from = easternStart(lastMon).toISOString(), to = easternStart(thisMon).toISOString();
  const [people, leads, quota, calls] = await Promise.all([
    team(), activeLeads(), setting('salesCallQuota', '5'),
    query(`SELECT user_id, COUNT(*)::int AS c FROM sales_calls WHERE called_at >= $1 AND called_at < $2 AND kind = 'Phone call' GROUP BY user_id`, [from, to]),
  ]);
  const count = new Map(calls.map(c => [c.user_id, c.c]));
  const sent = [];
  for (const p of people.filter(x => x.role !== 'owner' && x.role !== 'viewer')) {
    const mine = l => !p.states.length || p.states.includes(l.state);
    const newLeads = leads.filter(l => mine(l) && l.since && l.since >= lastMon && l.since < thisMon);
    const followUps = leads.filter(l => mine(l) && l.followUp && l.followUp >= thisMon && l.followUp <= addDays(thisMon, 6))
      .sort((a, b) => a.followUp.localeCompare(b.followUp));
    const teamRows = ['admin', 'manager'].includes(p.role)
      ? people.filter(x => x.role !== 'owner').map(x => `${x.name}: ${count.get(x.userId) || 0}`) : null;
    const html = weeklyHtml({ person: p, quota: Number(quota) || 5, calls: count.get(p.userId) || 0, newLeads, followUps, teamRows,
      link: site ? `${site}/hub/sales` : '' });
    if (!dryRun) await require('../reminders').queueEmail(p.email, 'Your sales week', html, { userId: p.userId, kind: 'sales-weekly' });
    sent.push({ to: p.userId, calls: count.get(p.userId) || 0, newLeads: newLeads.length, followUps: followUps.length });
  }
  return { sent };
}

module.exports = { CONTACT_KINDS, internalNotesWith, mount, allEvents, activeLeads, stateCode, weekStart, periods, fromLead, runSalesWeekly, team, CALL_RESULTS, HANDOFF_STATUSES, mountSupportHandoffs, membersAndRings, conversions, monthOf, lastMonths };

