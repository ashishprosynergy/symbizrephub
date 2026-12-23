'use strict';
/**
 * Leadership, for the director (Ashish & Jeremy, 17 Dec):
 *
 *   Scorecards        every department's weekly numbers side by side for 13
 *                     weeks: the numbers the hub counts by itself, then each
 *                     team's own L10 measurables against their goals
 *   Team performance  each Member Support rep and each salesperson: the work
 *                     done, against their goals, and what needs a word
 *   Weekly email      a Monday summary of both, to Leadership's admins, once
 *                     a Leadership admin switches it on
 */
const { query, one, setting, q } = require('../db');

const ORG = 'symbiz';
const WEEKS = 13;
const TEAM_TTL = 5 * 60 * 1000;
const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const detailOf = d => { try { return JSON.parse(d || '{}') || {}; } catch (_) { return {}; } };
const settle = p => p.then(v => v, e => ({ error: e.message || String(e) }));
const tools = () => require('./tools');
const hub = () => require('./index');

/* ── Scorecards ── */

/** Count rows into weeks: rows → Map(week → number) */
function byWeek(rows, at, weeks, value = () => 1) {
  const { mondayOf } = tools();
  const shown = new Set(weeks), out = new Map();
  for (const r of rows) {
    if (!r[at]) continue;
    const w = mondayOf(r[at] instanceof Date ? r[at] : new Date(String(r[at]).length === 10 ? r[at] + 'T12:00:00Z' : r[at]));
    if (shown.has(w)) out.set(w, (out.get(w) || 0) + value(r));
  }
  return out;
}
/** One row of numbers; weeks before `since` (when the hub began counting) are left empty */
function row(key, name, weeks, by, { goal = null, dir = 'min', since = null, unit = '', hint = '' } = {}) {
  const { mondayOf } = tools();
  const now = mondayOf();
  return { key, name, goal, dir, unit, hint,
    values: weeks.map(w => (w > now || (since && w < mondayOf(since)) ? null : Math.round((by.get(w) || 0) * 10) / 10)) };
}

async function scorecards() {
  const { weeksBack, scorecardOf, mondayOf } = tools();
  const weeks = weeksBack(WEEKS);
  const oldest = weeks[weeks.length - 1] + 'T00:00:00Z';
  const sales = require('./sales');
  const [calls, handoffs, acts, hours, todos, l10s, usage, team, quota, firstUse] = await Promise.all([
    query('SELECT user_id, kind, called_at FROM sales_calls WHERE org_id = $1 AND called_at >= $2', [ORG, oldest]),
    query('SELECT created_at FROM sales_handoffs WHERE org_id = $1 AND created_at >= $2', [ORG, oldest]),
    query(`SELECT action, detail, created_at FROM audit WHERE created_at >= $1 AND action IN ('activity.logged', 'meeting.recorded')`, [oldest]),
    query('SELECT entry_date, hours FROM time_entries WHERE entry_date >= $1', [weeks[weeks.length - 1]]),
    query(`SELECT ws, due, done_at FROM hub_items WHERE org_id = $1 AND kind = 'todo' AND due IS NOT NULL`, [ORG]),
    query(`SELECT ws, summary, ended_at FROM hub_meetings WHERE org_id = $1 AND kind = 'l10' AND removed_at IS NULL AND ended_at >= $2`, [ORG, oldest]),
    query(`SELECT user_id, day FROM usage_time WHERE app = 'all' AND day >= $1`, [weeks[weeks.length - 1]]),
    settle(sales.team()),
    setting('salesCallQuota', '5'),
    one('SELECT MIN(day) AS d FROM usage_time'),
  ]);
  const callers = Array.isArray(team) ? team.filter(p => p.role !== 'owner' && p.role !== 'viewer').length : 0;
  const perWeek = (Number(quota) || 5) * callers;
  const phone = calls.filter(c => (c.kind || 'Phone call') === 'Phone call');
  const actType = a => String(detailOf(a.detail).type || '');
  const todoRate = ws => {
    const t = new Map();
    for (const r of todos.filter(x => x.ws === ws)) {
      const due = r.due instanceof Date ? r.due.toISOString().slice(0, 10) : String(r.due).slice(0, 10);
      const w = mondayOf(new Date(due + 'T12:00:00Z'));
      const x = t.get(w) || { d: 0, n: 0 }; x.n++; if (r.done_at) x.d++; t.set(w, x);
    }
    return new Map([...t].map(([w, x]) => [w, Math.round((100 * x.d) / x.n)]));
  };
  const rating = ws => {
    const t = new Map();
    for (const m of l10s.filter(x => x.ws === ws)) {
      const r = detailOf(m.summary).rating;
      if (typeof r !== 'number') continue;
      const w = mondayOf(m.ended_at); const x = t.get(w) || []; x.push(r); t.set(w, x);
    }
    return new Map([...t].map(([w, x]) => [w, x.reduce((s, v) => s + v, 0) / x.length]));
  };
  // Weeks with nothing to rate or tick show as empty, not as a zero
  const sparse = (r, by) => ({ ...r, values: r.values.map((v, i) => (by.has(weeks[i]) ? v : null)) });
  const people = new Map();
  usage.forEach(u => { const w = mondayOf(new Date(u.day + 'T12:00:00Z')); if (!people.has(w)) people.set(w, new Set()); people.get(w).add(u.user_id); });

  const built = {
    sales: [
      row('sales.calls', 'Phone calls', weeks, byWeek(phone, 'called_at', weeks), { goal: perWeek || null, hint: perWeek ? `${quota} a week for each of ${callers} people` : '' }),
      row('sales.contacts', 'All contacts (calls, visits, emails, texts)', weeks, byWeek(calls, 'called_at', weeks)),
      row('sales.handoffs', 'New members handed to Member Support', weeks, byWeek(handoffs, 'created_at', weeks)),
    ],
    'member-support': [
      row('ms.calls', 'Calls logged in Rep Hub', weeks, byWeek(acts.filter(a => a.action === 'activity.logged' && /call/i.test(actType(a))), 'created_at', weeks)),
      row('ms.visits', 'Visits logged in Rep Hub', weeks, byWeek(acts.filter(a => a.action === 'activity.logged' && /visit/i.test(actType(a))), 'created_at', weeks)),
      row('ms.meetings', 'Ring meetings recorded', weeks, byWeek(acts.filter(a => a.action === 'meeting.recorded'), 'created_at', weeks)),
      row('ms.hours', 'Hours submitted', weeks, byWeek(hours, 'entry_date', weeks, r => Number(r.hours) || 0)),
    ],
    leadership: [
      row('hub.people', 'People using Rep Hub or the hub', weeks, new Map([...people].map(([w, s]) => [w, s.size])), { since: firstUse && firstUse.d }),
    ],
  };
  const depts = hub().CATALOGUE.filter(w => w.status === 'live');
  const out = [];
  for (const d of depts) {
    const own = await scorecardOf(d.key, weeks).catch(() => ({ measures: [], values: [] }));
    const rate = todoRate(d.key), rated = rating(d.key);
    const rows = [
      ...(built[d.key] || []),
      sparse(row(`${d.key}.todos`, 'L10 to-dos done (%)', weeks, rate, { goal: 90, unit: '%' }), rate),
      sparse(row(`${d.key}.rating`, 'L10 meeting rating', weeks, rated, { goal: 8 }), rated),
    ];
    const measures = own.measures.map(m => ({
      key: `m${m.id}`, name: m.name, goal: m.goal, dir: m.dir, unit: m.source === 'todos.done' ? '%' : '', ownerId: m.ownerId,
      values: weeks.map(w => { const v = own.values.find(x => x.measureId === m.id && x.week === w); return v ? v.value : null; }),
    }));
    out.push({ key: d.key, name: d.name, built: rows, measures });
  }
  return { weeks, thisWeek: mondayOf(), departments: out };
}

/* ── Team performance ── */

/** The rep picture is ~10 Zoho reads: shared with Rep Hub's Rep manager, kept 5 minutes */
async function repSnapshot(fresh) {
  if (!fresh) {
    const row = await one(`SELECT body, at FROM zoho_cache WHERE key = 'keep:team'`).catch(() => null);
    if (row && Date.now() - new Date(row.at).getTime() < TEAM_TTL) { try { return JSON.parse(row.body); } catch (_) { /* rebuild */ } }
  }
  const snap = await require('../manager').teamSnapshot();
  query(`INSERT INTO zoho_cache (key, body, at) VALUES ('keep:team', $1, now()) ON CONFLICT (key) DO UPDATE SET body = EXCLUDED.body, at = now()`,
    [JSON.stringify(snap)]).catch(() => {});
  return snap;
}

async function teamPerformance({ fresh = false } = {}) {
  const sales = require('./sales');
  const manager = require('../manager');
  const day = new Date(Date.now() - 6 * 864e5).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  const { mondayOf } = tools();
  const thisMon = mondayOf(), lastMon = new Date(Date.parse(thisMon + 'T12:00:00Z') - 7 * 864e5).toISOString().slice(0, 10);
  const [snap, people, leads, assigned, calls, quota, users, time] = await Promise.all([
    settle(repSnapshot(fresh)), settle(sales.team()), settle(sales.activeLeads()),
    query('SELECT lead_id, user_id FROM sales_assignments WHERE org_id = $1', [ORG]),
    query(`SELECT user_id, lead_id, kind, called_at FROM sales_calls WHERE org_id = $1 AND called_at > now() - interval '45 days'`, [ORG]),
    setting('salesCallQuota', '5'),
    q.allUsers(),
    query(`SELECT user_id, minutes FROM usage_time WHERE app = 'all' AND day >= $1`, [day]),
  ]);
  const minutes = new Map();
  time.forEach(t => minutes.set(String(t.user_id), (minutes.get(String(t.user_id)) || 0) + (Number(t.minutes) || 0)));
  const byEmail = new Map(users.map(u => [String(u.email || '').toLowerCase(), u]));
  const ago = (d, n) => d && Date.now() - new Date(d).getTime() <= n * 864e5;

  const reps = snap && !snap.error ? snap.reps.map(r => {
    const u = byEmail.get(String(r.email || '').toLowerCase());
    return {
      id: r.id, name: r.name, hasAccount: r.hasAccount, lastLogin: r.lastLogin, minutes7: u ? minutes.get(String(u.id)) || 0 : 0,
      rings: r.rings, calls7: r.calls7, calls30: r.calls30, callsQuarter: r.callsQuarter, visitsQuarter: r.visitsQuarter,
      goal: r.goal, lastCall: r.lastCall, overdue: r.overdue, facLate: r.facLate.length,
      quietRings: r.quietRings.length, needVisit: r.needVisit.length, upcoming: r.upcomingMeetings.length, nextCheckin: r.nextCheckin,
    };
  }) : [];
  const repWarnings = snap && !snap.error ? manager.warningsFrom(snap) : [];

  const L = Array.isArray(leads) ? leads : [];
  const touched = new Set(calls.filter(c => ago(c.called_at, 30)).map(c => String(c.lead_id)));
  const q5 = Number(quota) || 5;
  const sellers = Array.isArray(people) ? people.filter(p => p.role !== 'owner' && p.role !== 'viewer').map(p => {
    const u = users.find(x => x.id === p.userId);
    const given = new Set(assigned.filter(a => a.user_id === p.userId).map(a => String(a.lead_id)));
    const mine = L.filter(l => given.has(String(l.id)) || (p.states.length && p.states.includes(l.state)));
    const myCalls = calls.filter(c => c.user_id === p.userId);
    const phone = myCalls.filter(c => (c.kind || 'Phone call') === 'Phone call');
    const inWeek = (c, from, to) => { const w = mondayOf(c.called_at); return w >= from && (!to || w < to); };
    return {
      userId: p.userId, name: p.name, role: p.role, states: p.states,
      callsThisWeek: phone.filter(c => inWeek(c, thisMon)).length, callsLastWeek: phone.filter(c => inWeek(c, lastMon, thisMon)).length,
      calls30: phone.filter(c => ago(c.called_at, 30)).length, otherContacts30: myCalls.filter(c => ago(c.called_at, 30) && c.kind && c.kind !== 'Phone call').length,
      leads: mine.length, untouched30: mine.filter(l => !touched.has(String(l.id))).length,
      lastCall: myCalls.map(c => new Date(c.called_at).toISOString()).sort().pop() || null,
      lastLogin: u && u.last_login_at ? new Date(u.last_login_at).toISOString() : null, minutes7: minutes.get(String(p.userId)) || 0,
    };
  }) : [];
  const salesWarnings = sellers.filter(s => s.callsLastWeek < q5)
    .map(s => ({ kind: 'quota', rep: s.name, text: `made ${s.callsLastWeek} of ${q5} calls last week` }));

  return {
    at: new Date().toISOString(), quarter: manager.quarterOf(), quota: q5,
    reps, repError: snap && snap.error ? snap.error : null, repAt: snap && snap.at,
    sellers, salesError: people && people.error ? people.error : leads && leads.error ? leads.error : null,
    warnings: [...repWarnings.map(w => ({ dept: 'Member Support', ...w })), ...salesWarnings.map(w => ({ dept: 'Sales', ...w }))],
  };
}

/* ── Team workload ──
   One row per person using Rep Hub, like a task board (Ashish, 23 Dec):
   open follow-up calls, how many are late and the oldest one waiting (reps),
   calls and visits logged, changes saved and when they were last active. */
async function workload({ fresh = false } = {}) {
  const week = new Date(Date.now() - 7 * 864e5).toISOString();
  const [snap, users, acts, seen, views, time] = await Promise.all([
    settle(repSnapshot(fresh)),
    query('SELECT id, name, email, role, active, zoho_owner_id, last_login_at FROM users WHERE active IS NOT FALSE ORDER BY name'),
    query(`SELECT user_id, COUNT(*)::int AS n FROM audit WHERE created_at >= $1 AND user_id IS NOT NULL
      AND action NOT LIKE 'login.%' AND action NOT LIKE 'device.%' AND action NOT LIKE 'usage.%' GROUP BY user_id`, [week]),
    query(`SELECT user_id, MAX(created_at) AS at FROM audit WHERE user_id IS NOT NULL AND created_at > now() - interval '90 days' GROUP BY user_id`),
    query('SELECT user_id, MAX(at) AS at FROM usage_views GROUP BY user_id'),
    query('SELECT user_id, MAX(last_at) AS at FROM usage_time GROUP BY user_id'),
  ]);
  const byUser = (rows, f) => new Map(rows.map(r => [String(r.user_id), f(r)]));
  const changes = byUser(acts, r => r.n);
  const lastOf = [seen, views, time].map(rows => byUser(rows, r => r.at));
  const reps = snap && !snap.error ? snap.reps : [];
  const repOf = new Map(reps.map(r => [String(r.id), r]));
  const depts = await hub().departmentsOf(users);
  const iso = d => (d ? new Date(d).toISOString() : null);

  const people = users.map(u => {
    const id = String(u.id);
    const rep = u.zoho_owner_id ? repOf.get(String(u.zoho_owner_id)) : null;
    const lastActive = [...lastOf.map(m => m.get(id)), u.last_login_at].filter(Boolean).map(iso).sort().pop() || null;
    return {
      id, name: u.name, role: u.role,
      departments: (depts[u.id] || []).map(w => w.name),
      hasCalls: !!rep,
      open: rep ? rep.open ?? null : null,
      late: rep ? rep.overdue : null,
      done7: rep ? rep.calls7 : null,
      changes7: changes.get(id) || 0,
      lastActive,
      oldestOpen: rep ? rep.oldestOpen || null : null,
    };
  });
  // Reps who have rings in Zoho but no Rep Hub account still have calls waiting
  const withAccount = new Set(users.map(u => String(u.zoho_owner_id || '')));
  reps.filter(r => !withAccount.has(String(r.id))).forEach(r => people.push({
    id: 'zoho:' + r.id, name: r.name, role: 'rep', departments: ['Member Support'], hasCalls: true, noAccount: true,
    open: r.open ?? null, late: r.overdue, done7: r.calls7, changes7: 0, lastActive: null, oldestOpen: r.oldestOpen || null,
  }));
  people.sort((a, b) => (b.late || 0) - (a.late || 0) || (b.open || 0) - (a.open || 0) || String(a.name).localeCompare(String(b.name)));
  return { at: new Date().toISOString(), repAt: snap && snap.at, repError: snap && snap.error ? snap.error : null, people,
    departments: hub().CATALOGUE.filter(w => w.status === 'live').map(w => w.name) };
}

/* ── The Monday email ── */

async function recipients() {
  const { ownerId } = require('../access');
  const [rows, users, owner] = await Promise.all([
    query(`SELECT user_id FROM memberships WHERE workspace_id = $1 AND role = 'admin'`, [`${ORG}:leadership`]),
    q.allUsers(), ownerId(),
  ]);
  const ids = new Set(rows.map(r => r.user_id));
  if (owner) ids.add(owner);
  return users.filter(u => ids.has(u.id) && u.active !== false && u.email).map(u => ({ id: u.id, name: u.name, email: u.email }));
}

/** Last week's numbers for one row: [last full week, the week before] */
const lastTwo = r => [r.values[1], r.values[2]];
const fmtN = v => (v == null ? '–' : Number.isInteger(v) ? String(v) : v.toFixed(1));

async function weeklyHtml(name, site) {
  const [sc, team, act] = await Promise.all([
    scorecards(), settle(teamPerformance()), settle(require('../usage').report({ days: 7 })),
  ]);
  const cell = 'padding:6px 8px;border-bottom:1px solid #e3e6da;font-size:13px';
  const head = 'padding:6px 8px;border-bottom:1px solid #c9cfbd;font-size:11.5px;color:#5A6455;text-align:left;text-transform:uppercase;letter-spacing:.04em';
  const arrow = (a, b) => (a == null || b == null || a === b ? '' : a > b ? ' ▲' : ' ▼');
  const met = (r, v) => (v == null || r.goal == null ? '' : (r.dir === 'max' ? v <= r.goal : v >= r.goal) ? 'color:#2E5132' : 'color:#A2452C');
  const deptTable = d => {
    const rows = [...d.built, ...d.measures].filter(r => r.values[1] != null || r.values[2] != null);
    if (!rows.length) return '';
    return `<h3 style="font-size:14px;margin:18px 0 6px">${esc(d.name)}</h3>
      <table style="width:100%;border-collapse:collapse;background:#fff">
        <tr><th style="${head}">Number</th><th style="${head}">Last week</th><th style="${head}">Week before</th><th style="${head}">Goal</th></tr>
        ${rows.map(r => { const [a, b] = lastTwo(r); return `<tr><td style="${cell}">${esc(r.name)}</td>
          <td style="${cell};font-weight:600;${met(r, a)}">${fmtN(a)}${r.unit}${arrow(a, b)}</td><td style="${cell}">${fmtN(b)}${r.unit}</td>
          <td style="${cell};color:#5A6455">${r.goal == null ? '' : `${r.dir === 'max' ? '≤' : '≥'} ${fmtN(r.goal)}${r.unit}`}</td></tr>`; }).join('')}
      </table>`;
  };
  const t = team && !team.error ? team : { warnings: [], reps: [], sellers: [] };
  const a = act && !act.error ? act : { users: [] };
  const used = a.users.filter(u => u.minutes || u.pages || u.actions);
  const hm = m => (m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`);
  const quiet = a.users.filter(u => u.active && !(u.minutes || u.pages || u.actions) && u.departments && u.departments.some(d => d.key !== 'leadership'));
  const link = (path, text) => site ? `<a href="${esc(site + path)}" style="color:#2E5132">${text}</a>` : text;
  return `<!doctype html><html><body style="margin:0;background:#F2F5EC;font-family:-apple-system,Segoe UI,Arial,sans-serif;color:#1E2A20">
  <div style="max-width:640px;margin:0 auto;padding:24px 18px">
    <h1 style="font-size:20px;margin:0 0 4px">Symbiz this week</h1>
    <p style="color:#5A6455;margin:0 0 18px;font-size:14px">${esc(String(name || '').split(' ')[0] || 'Hello')}, here is last week across every department.
      ${t.warnings.length ? `${t.warnings.length} thing${t.warnings.length === 1 ? '' : 's'} on the team may need a word.` : 'Nothing on the team needs your attention.'}</p>
    ${t.warnings.length ? `<h2 style="font-size:15px;margin:18px 0 8px">Needs a word</h2>
      <ul style="padding-left:18px;margin:0;font-size:14px;line-height:1.6">${t.warnings.slice(0, 20).map(w => `<li><strong>${esc(w.rep)}</strong> (${esc(w.dept)}) ${esc(w.text)}</li>`).join('')}</ul>
      ${t.warnings.length > 20 ? `<p style="font-size:13px;color:#5A6455">and ${t.warnings.length - 20} more on ${link('/hub/leadership/team', 'Team performance')}.</p>` : ''}` : ''}
    <h2 style="font-size:15px;margin:22px 0 0">The numbers</h2>
    ${sc.departments.map(deptTable).join('')}
    <h2 style="font-size:15px;margin:22px 0 8px">Who used the apps</h2>
    <p style="font-size:14px;margin:0 0 6px">${used.length} of ${a.users.filter(u => u.active).length} people, ${hm(used.reduce((s, u) => s + u.minutes, 0))} in all.
      ${quiet.length ? `Not seen last week: ${quiet.slice(0, 12).map(u => esc(u.name)).join(', ')}${quiet.length > 12 ? ` and ${quiet.length - 12} more` : ''}.` : ''}</p>
    ${used.length ? `<table style="width:100%;border-collapse:collapse;background:#fff">
      <tr><th style="${head}">Person</th><th style="${head}">Time</th><th style="${head}">Saved</th></tr>
      ${used.slice(0, 10).map(u => `<tr><td style="${cell}">${esc(u.name)}</td><td style="${cell}">${hm(u.minutes)}</td><td style="${cell}">${u.actions}</td></tr>`).join('')}
    </table>` : ''}
    ${site ? `<p style="margin:24px 0 0"><a href="${esc(site)}/hub/leadership/scorecards" style="background:#2E5132;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;font-weight:600">Open Leadership</a></p>` : ''}
    <p style="color:#8A9284;font-size:12px;margin-top:22px">Sent every Monday to Leadership's admins by Symbiz Hub. Switch it off in Leadership → Settings → Weekly email.</p>
  </div></body></html>`;
}

async function runLeadershipWeekly({ dryRun = false, site = '', onlyUser = null } = {}) {
  if (!onlyUser && (await setting('leadershipWeeklyEmail', 'off')) !== 'on') return { skipped: 'switched off' };
  const list = onlyUser ? [onlyUser] : await recipients();
  const { queueEmail } = require('../reminders');
  const sent = [], seen = new Set();
  for (const p of list) {
    const addr = String(p.email || '').trim().toLowerCase();
    if (!addr || seen.has(addr)) continue;
    seen.add(addr);
    const html = await weeklyHtml(p.name, site);
    const r = dryRun ? { ok: true, dryRun: true } : await queueEmail(p.email, 'Symbiz this week', html, { userId: p.id, kind: 'leadership-weekly' });
    sent.push({ to: p.email, ok: !!r.ok, error: r.error });
  }
  if (!onlyUser && !dryRun) await q.setSetting('leadership_weekly_last', JSON.stringify({ at: new Date().toISOString(), sent })).catch(() => {});
  return { sent };
}

function mount(r, { wrap, lead, siteUrl }) {
  r.get('/hub/leadership/scorecards', ...lead('viewer'), wrap(async (req, res) => { res.json(await scorecards()); }));

  r.get('/hub/leadership/team', ...lead('viewer'), wrap(async (req, res) => {
    res.json(await teamPerformance({ fresh: req.query.fresh === '1' }));
  }));

  r.get('/hub/leadership/workload', ...lead('viewer'), wrap(async (req, res) => {
    res.json(await workload({ fresh: req.query.fresh === '1' }));
  }));

  r.get('/hub/leadership/weekly-email', ...lead('admin'), wrap(async (req, res) => {
    let last = null; try { last = JSON.parse(await setting('leadership_weekly_last', 'null')); } catch (_) { last = null; }
    res.json({ on: (await setting('leadershipWeeklyEmail', 'off')) === 'on', recipients: await recipients(), last,
      mail: require('../config').mail.enabled });
  }));
  r.put('/hub/leadership/weekly-email', ...lead('admin'), wrap(async (req, res) => {
    const on = !!(req.body && req.body.on);
    await q.setSetting('leadershipWeeklyEmail', on ? 'on' : 'off');
    await require('../db').audit(req.user.id, 'hub.leadership.weeklyEmail', { on }, req.ip);
    res.json({ on });
  }));
  /** This week's email as it would look, shown on the page; nothing is sent */
  r.get('/hub/leadership/weekly-email/preview', ...lead('admin'), wrap(async (req, res) => {
    res.json({ html: await weeklyHtml(req.user.name, siteUrl(req)) });
  }));
  /** This week's email, to the person asking only */
  r.post('/hub/leadership/weekly-email/send-me', ...lead('admin'), wrap(async (req, res) => {
    const out = await runLeadershipWeekly({ site: siteUrl(req), onlyUser: { id: req.user.id, name: req.user.name, email: req.user.email } });
    const first = out.sent && out.sent[0];
    if (!first || !first.ok) return res.status(400).json({ error: (first && first.error) || 'Could not send it' });
    require('../reminders').flushOutbox({ budgetMs: 6000, limit: 5 }).catch(() => {});
    res.json({ ok: true, to: first.to });
  }));
}

module.exports = { mount, scorecards, teamPerformance, workload, runLeadershipWeekly, weeklyHtml, recipients };
