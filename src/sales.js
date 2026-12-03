'use strict';
/**
 * Sales Hub, Phase 0 prototype (agreed with Dale and Mel on the 1 Dec 2026
 * Sales Hub call). It lives inside Rep Hub: same login, its own sidebar.
 *
 * Reads live Zoho data and writes nothing.
 *
 * Who opens it:
 *  - the office, with Members access (one admin view across departments)
 *  - the people ticked for "Sales Hub" in Access & security. They are rep
 *    accounts, so every rep restriction still applies to them everywhere else.
 */
const zoho = require('./lib/zoho');
const geo = require('./lib/geocode');
const { q, setting } = require('./db');
const { fromZoho, queries, M, today, addDays } = require('./domain');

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

/** Who may open the Sales Hub */
function salesAccess(user) {
  if (!user) return false;
  if (user.owner || user.sales) return true;
  return user.role !== 'rep' && !!(user.perms && user.perms.members);
}
function needSales(req, res, next) {
  if (salesAccess(req.user)) return next();
  res.status(403).json({ error: 'The Sales Hub is open to the sales team and the office. Ask the owner.' });
}

function mount(r, { auth, wrap, kickBackground, netlifySite }) {
  const n = rows => Number((rows && rows[0] && (rows[0]['COUNT(id)'] ?? rows[0].count)) || 0);

  /** The numbers on the sales dashboard */
  r.get('/sales/summary', auth.authRequired, needSales, wrap(async (req, res) => {
    const day = today(), wk = weekStart(day), p = periods(day);
    const active = `select COUNT(id) from ${M.CONTACT} where Active = true and Status = 'Active'`;
    const joined = from => `select COUNT(id) from ${M.CONTACT} where (Active = true and Status = 'Active') and Paid_Membership_StartDate >= '${from}'`;
    const [act, yr, qtr, events, calls, quota] = await Promise.all([
      zoho.coql(active).then(n), zoho.coql(joined(p.yearStart)).then(n), zoho.coql(joined(p.quarterStart)).then(n),
      zoho.coql(queries.portalEvents()).then(rows => rows.map(fromZoho.event)),
      // Calls logged in Zoho against a lead since Monday. Logging them from the
      // hub comes in Phase 1; until then this counts what is entered in Zoho.
      zoho.coql(`select id, Call_Start_Time, Owner, What_Id, Who_Id from Calls where Call_Start_Time >= '${wk}T00:00:00-05:00' limit 200`)
        .then(rows => rows.filter(c => String(c.Call_Start_Time || '') >= wk).length).catch(() => null),
      setting('salesCallQuota', '5'),
    ]);
    const upcoming = events.filter(e => e.date && e.date >= day && !/cancel/i.test(e.status || ''))
      .sort((a, b) => (a.date + (a.time || '')).localeCompare(b.date + (b.time || ''))).slice(0, 8);
    res.json({
      members: { active: act, joinedYear: yr, joinedQuarter: qtr, year: p.year, quarter: p.quarter, yearStart: p.yearStart, quarterStart: p.quarterStart },
      calls: { thisWeek: calls, quota: Number(quota) || 5, weekStart: wk },
      events: upcoming.map(e => ({ id: e.id, title: e.title, type: e.type, date: e.date, time: e.time, city: e.city, state: e.state,
        format: e.format, registrationCount: e.registrationCount, joinLink: e.joinLink })),
      at: new Date().toISOString(),
    });
  }));

  /** Every open lead, newest first, with a map position where the address is placed */
  let leadCache = null;
  r.get('/sales/leads', auth.authRequired, needSales, wrap(async (req, res) => {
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
}

module.exports = { mount, activeLeads, stateCode, salesAccess, weekStart, periods, fromLead };
