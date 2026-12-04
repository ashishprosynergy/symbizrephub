'use strict';
/**
 * Sales workspace, read-only prototype (step 1 of the Symbiz Hub plan; scope
 * agreed with Dale and Mel on the 1 Dec 2026 Sales Hub call).
 *
 * Reads live Zoho data and writes nothing. Who may open it is decided by the
 * hub's workspace memberships (src/hub/index.js), not here.
 */
const zoho = require('../lib/zoho');
const geo = require('../lib/geocode');
const { q, query, one, setting, audit } = require('../db');
const cfg = require('../config');
const { fromZoho, queries, M, today, addDays } = require('../domain');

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

const LEAD_FIELDS = `id, Full_Name, Company, Email, Phone, Mobile, Street, City, State, Zip_Code, Lead_Status, Lead_Source,
  Created_Time, Lead_Since, Sales_Rep, Sales_Region, Lead_Follow_Up_Date, Last_Activity_Time, Is_Active`;
/** Every open lead. Zoho pages these 200 at a time; "limit 200" asks for all of them. */
const activeLeadsQuery = () => `select ${LEAD_FIELDS} from Leads where Is_Active = true order by Created_Time desc limit 200`;

const fromLead = z => ({
  id: z.id,
  name: z.Full_Name || '',
  business: z.Company || '',
  email: z.Email || '',
  phone: z.Phone || z.Mobile || '',
  street: z.Street || '', city: z.City || '', state: stateCode(z.State), zip: z.Zip_Code || '',
  address: [z.Street, z.City, stateCode(z.State), z.Zip_Code].filter(Boolean).join(', '),
  status: z.Lead_Status || '',
  source: z.Lead_Source && z.Lead_Source !== '-None-' ? z.Lead_Source : '',
  created: z.Created_Time || null,
  since: z.Lead_Since || (z.Created_Time ? String(z.Created_Time).slice(0, 10) : null),
  salesRepId: z.Sales_Rep?.id || null,
  salesRep: z.Sales_Rep?.name || '',
  region: z.Sales_Region?.name || '',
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
function weekStart(day = today()) {
  const d = new Date(day + 'T12:00:00Z');
  return addDays(day, -((d.getUTCDay() + 6) % 7));
}
/** Calendar quarter and year until Symbiz confirms its fiscal year (roadmap risk) */
function periods(day = today()) {
  const y = day.slice(0, 4), m = Number(day.slice(5, 7));
  const qm = String(Math.floor((m - 1) / 3) * 3 + 1).padStart(2, '0');
  return { yearStart: `${y}-01-01`, quarterStart: `${y}-${qm}-01`, quarter: `Q${Math.floor((m - 1) / 3) + 1} ${y}`, year: y };
}

/* ── Step 2: areas, calls logged to Zoho, the Monday email ── */

const ORG = 'symbiz';
const SALES = 'symbiz:sales';
const CALL_RESULTS = ['Interested', 'Not interested', 'No response/Busy', 'Requested more info', 'Requested call back', 'Invalid number'];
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

function mount(r, { need, wrap, kickBackground, netlifySite, recordOwner }) {
  const guard = need('viewer');
  const n = rows => Number((rows && rows[0] && (rows[0]['COUNT(id)'] ?? rows[0].count)) || 0);

  /** The numbers on the sales dashboard */
  r.get('/hub/sales/summary', ...guard, wrap(async (req, res) => {
    const day = today(), wk = weekStart(day), p = periods(day);
    const active = `select COUNT(id) from ${M.CONTACT} where Active = true and Status = 'Active'`;
    const joined = from => `select COUNT(id) from ${M.CONTACT} where (Active = true and Status = 'Active') and Paid_Membership_StartDate >= '${from}'`;
    const since = new Date(wk + 'T00:00:00-05:00').toISOString();
    const [act, yr, qtr, events, calls, quota, mine] = await Promise.all([
      zoho.coql(active).then(n), zoho.coql(joined(p.yearStart)).then(n), zoho.coql(joined(p.quarterStart)).then(n),
      zoho.coql(queries.portalEvents()).then(rows => rows.map(fromZoho.event)),
      // Every call in Zoho since Monday: those logged here and those entered in Zoho
      zoho.coql(`select id, Call_Start_Time from Calls where Call_Start_Time >= '${wk}T00:00:00-05:00' limit 200`)
        .then(rows => rows.filter(c => String(c.Call_Start_Time || '') >= wk).length).catch(() => null),
      setting('salesCallQuota', '5'),
      one('SELECT COUNT(*)::int AS c FROM sales_calls WHERE user_id = $1 AND called_at >= $2', [req.user.id, since]),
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
      return res.json(leadCache.body);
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
      unassigned: leads.filter(l => !l.salesRepId).length, pending, at: new Date().toISOString() };
    if (!pending || site) leadCache = { at: Date.now(), body };
    res.json(body);
  }));

  /** The sales team, each person's area, and the settings */
  r.get('/hub/sales/team', ...guard, wrap(async (req, res) => {
    const [people, quota, weekly] = await Promise.all([team(), setting('salesCallQuota', '5'), setting('hubSalesWeeklyEmail', 'off')]);
    const me = people.find(p => p.userId === req.user.id);
    res.json({ people, myStates: me ? me.states : [], myRole: req.workspace.role,
      settings: { quota: Number(quota) || 5, weeklyEmail: weekly === 'on', mailOn: cfg.mail.enabled },
      callResults: CALL_RESULTS });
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
    if (b.quota !== undefined) {
      const qn = Math.round(Number(b.quota));
      if (!(qn >= 0 && qn <= 200)) return res.status(400).json({ error: 'The weekly call quota is a number from 0 to 200' });
      await q.setSetting('salesCallQuota', String(qn));
    }
    if (b.weeklyEmail !== undefined) await q.setSetting('hubSalesWeeklyEmail', b.weeklyEmail ? 'on' : 'off');
    await audit(req.user.id, 'hub.sales.settings', b, req.ip);
    res.json({ ok: true });
  }));

  /** Calls logged on one lead from the hub */
  r.get('/hub/sales/leads/:id/calls', ...guard, wrap(async (req, res) => {
    const rows = await query(`SELECT c.id, c.result, c.notes, c.called_at, c.zoho_id, u.name AS by_name FROM sales_calls c
      LEFT JOIN users u ON u.id = c.user_id WHERE c.lead_id = $1 ORDER BY c.called_at DESC LIMIT 50`, [String(req.params.id)]);
    res.json(rows.map(c => ({ id: c.id, result: c.result, notes: c.notes, at: c.called_at, by: c.by_name || '', inZoho: !!c.zoho_id })));
  }));

  /**
   * Log a call on a lead. The call goes into Zoho (Calls, linked to the lead),
   * and the lead's status and follow-up date are updated when given.
   */
  r.post('/hub/sales/leads/:id/calls', ...need('member'), wrap(async (req, res) => {
    if (cfg.readOnly) return res.status(423).json({ error: 'The site is in read-only mode, so nothing can be saved to Zoho yet.', readOnly: true });
    const b = req.body || {};
    const leadId = String(req.params.id).replace(/[^0-9A-Za-z]/g, '');
    const result = String(b.result || '');
    if (!CALL_RESULTS.includes(result)) return res.status(400).json({ error: 'Choose how the call went' });
    const at = b.at ? new Date(b.at) : new Date();
    if (isNaN(+at) || at > new Date(Date.now() + 3600e3) || at < new Date(Date.now() - 60 * 86400e3)) {
      return res.status(400).json({ error: 'The call time must be in the last 60 days' });
    }
    const minutes = Math.max(0, Math.min(600, Math.round(Number(b.minutes) || 0)));
    const notes = String(b.notes || '').trim().slice(0, 4000);
    const followUp = b.followUp ? String(b.followUp).slice(0, 10) : '';
    if (followUp && !/^\d{4}-\d{2}-\d{2}$/.test(followUp)) return res.status(400).json({ error: 'The follow-up date is not a date' });
    const status = String(b.status || '').trim();

    const lead = (await zoho.coql(`select id, Full_Name, Lead_Status from Leads where id = '${leadId}' limit 1`))
      .find(x => String(x.id) === leadId);
    if (!lead) return res.status(404).json({ error: 'That lead is not in Zoho any more' });
    if (status && status !== lead.Lead_Status) {
      // Only a status already in use on Symbiz's leads: Zoho's own list differs by layout
      const used = new Set((await activeLeads()).map(l => l.status).filter(Boolean));
      if (!used.has(status)) return res.status(400).json({ error: 'Choose a status from the list' });
    }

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
    const zohoId = made && made.details && made.details.id;
    if (!zohoId) return res.status(502).json({ error: `Zoho did not save the call: ${(made && made.message) || 'no answer'}` });

    const change = {};
    if (status && status !== lead.Lead_Status) change.Lead_Status = status;
    if (followUp) change.Lead_Follow_Up_Date = followUp;
    let updated = true;
    if (Object.keys(change).length) {
      const [u] = await zoho.updateRecords('Leads', [{ id: leadId, ...change }]).catch(e => [{ message: e.message }]);
      updated = !!(u && u.details && u.details.id);
    }
    await query(`INSERT INTO sales_calls (org_id, lead_id, lead_name, user_id, zoho_id, result, notes, called_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [ORG, leadId, lead.Full_Name || '', req.user.id, zohoId, result, notes, at.toISOString()]);
    await audit(req.user.id, 'hub.sales.call', { lead: leadId, call: zohoId, result, change }, req.ip);
    leadCache = null;
    res.status(201).json({ ok: true, id: zohoId, leadUpdated: updated,
      warning: updated ? undefined : 'The call is saved, but the lead\'s status or follow-up date could not be changed in Zoho.' });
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
  const day = today(), thisMon = weekStart(day), lastMon = addDays(thisMon, -7);
  const from = new Date(lastMon + 'T00:00:00-05:00').toISOString(), to = new Date(thisMon + 'T00:00:00-05:00').toISOString();
  const [people, leads, quota, calls] = await Promise.all([
    team(), activeLeads(), setting('salesCallQuota', '5'),
    query('SELECT user_id, COUNT(*)::int AS c FROM sales_calls WHERE called_at >= $1 AND called_at < $2 GROUP BY user_id', [from, to]),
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

module.exports = { mount, activeLeads, stateCode, weekStart, periods, fromLead, runSalesWeekly, team, CALL_RESULTS };

