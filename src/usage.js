'use strict';
/**
 * Who uses Rep Hub and Symbiz Hub, and how (Ashish & Jeremy, 17 Dec): time
 * spent, pages opened and what each person saved. Shown to Leadership admins
 * (and the owner) on the Leadership workspace, across every app.
 *
 *  - Time: each app sends a signal once a minute while its tab is in view and
 *    the person has touched it in the last five minutes. Each signal adds one
 *    minute to that person's day (US Eastern) for that app, and to their day
 *    overall. A minute is counted once however many tabs or apps are open
 *    (Member Support shows Rep Hub inside the hub), and a tab left open
 *    overnight counts nothing.
 *  - Pages: each screen opened, in Rep Hub or the hub, with the time.
 *  - Actions: every save is already in the audit log (calls, notes,
 *    registrations, approvals, sales calls); read from there.
 *
 * Kept 180 days.
 */
const auth = require('./auth');
const { query, one } = require('./db');

const KEEP_DAYS = 180;
const APPS = { rephub: 'Rep Hub', hub: 'Symbiz Hub' };
const easternDay = d => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(d).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
};
const clean = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);

/* What an action in the audit log means, in plain words. Anything not named
   here is shown as its own code (e.g. "hub.sales.lead.update"). */
const ACTIONS = {
  'login.ok': 'Signed in', 'activity.logged': 'Logged a call', 'activity.duplicate': 'Logged a call (already saved)',
  'member.note': 'Added a note on a member', 'meeting.recorded': 'Recorded a group meeting',
  'registration.requested': 'Registered someone for an event', 'hub.sales.call': 'Logged a sales call',
  'ring.created': 'Proposed a ring', 'exit.filed': 'Filed an exit interview', 'ar.calls.backfill': 'Brought A/R calls into Zoho',
};
const actionLabel = a => ACTIONS[a] || a;
const appOfAction = a => /^hub\./.test(a) ? 'hub' : /^(login|auth|user|setup)\./.test(a) ? '' : 'rephub';

/** Add one minute to a person's day, at most once a minute */
async function addMinute(uid, day, app, now) {
  const row = await one('SELECT minutes, last_at FROM usage_time WHERE user_id = $1 AND day = $2 AND app = $3', [uid, day, app]);
  if (!row) {
    await query('INSERT INTO usage_time (user_id, day, app, minutes, first_at, last_at) VALUES ($1,$2,$3,1,$4,$4)', [uid, day, app, now.toISOString()]);
  } else if (+now - new Date(row.last_at).getTime() >= 45e3) {
    await query('UPDATE usage_time SET minutes = minutes + 1, last_at = $4 WHERE user_id = $1 AND day = $2 AND app = $3', [uid, day, app, now.toISOString()]);
  }
}

function mount(r, { wrap }) {
  /** An app's once-a-minute signal and the screens opened since the last one */
  r.post('/usage', auth.authRequired, wrap(async (req, res) => {
    const b = req.body || {};
    const uid = String(req.user.id);
    const app = APPS[b.app] ? b.app : 'rephub';
    const now = new Date();
    const views = (Array.isArray(b.views) ? b.views : []).slice(0, 60);
    for (const v of views) {
      const view = clean(v && v.view, 60);
      if (!view) continue;
      let at = new Date(v.at);
      // A time from the phone is trusted only within the last day (an outbox
      // sends late); anything else is stamped now
      if (isNaN(+at) || at > new Date(+now + 60e3) || at < new Date(+now - 864e5)) at = now;
      await query('INSERT INTO usage_views (user_id, app, view, label, at) VALUES ($1,$2,$3,$4,$5)', [uid, app, view, clean(v.label, 160) || null, at.toISOString()]);
    }
    if (b.active) {
      const day = easternDay(now);
      await addMinute(uid, day, app, now);
      await addMinute(uid, day, 'all', now);
    }
    // Now and then, forget what is older than the keeping time
    if (Math.random() < 0.01) {
      const cut = new Date(+now - KEEP_DAYS * 864e5);
      await query('DELETE FROM usage_views WHERE at < $1', [cut.toISOString()]).catch(() => {});
      await query('DELETE FROM usage_time WHERE day < $1', [easternDay(cut)]).catch(() => {});
    }
    res.status(204).end();
  }));
}

/**
 * The Leadership panel. Everyone at a glance for the chosen days; with a
 * user, that person's days, pages and actions, newest first.
 */
async function report({ days: d, user: pick } = {}) {
  const days = Math.max(1, Math.min(KEEP_DAYS, parseInt(d || '7', 10) || 7));
  const to = easternDay(new Date());
  const fromDay = easternDay(new Date(Date.now() - (days - 1) * 864e5));
  const since = new Date(Date.now() - days * 864e5 - 864e5).toISOString();   // a day's slack; trimmed by Eastern day below
  const inRange = at => { const x = easternDay(new Date(at)); return x >= fromDay && x <= to; };

  const users = await query('SELECT id, name, email, role, active, last_login_at FROM users ORDER BY name');
  const timeRows = await query('SELECT user_id, day, app, minutes, first_at, last_at FROM usage_time WHERE day >= $1 AND day <= $2', [fromDay, to]);
  const viewRows = (await query('SELECT user_id, app, view, label, at FROM usage_views WHERE at >= $1 ORDER BY at DESC', [since])).filter(v => inRange(v.at));
  const actRows = (await query('SELECT user_id, action, detail, created_at FROM audit WHERE created_at >= $1 AND user_id IS NOT NULL ORDER BY created_at DESC', [since]))
    .filter(a => inRange(a.created_at));
  const depts = await require('./hub').departmentsOf(users);
  const mins = (rows, app) => rows.filter(x => x.app === app).reduce((s, x) => s + (Number(x.minutes) || 0), 0);

  const summary = users.map(u => {
    const id = String(u.id);
    const t = timeRows.filter(x => String(x.user_id) === id);
    const v = viewRows.filter(x => String(x.user_id) === id);
    const a = actRows.filter(x => String(x.user_id) === id);
    const top = {};
    v.forEach(x => { const k = x.label || x.view; top[k] = (top[k] || 0) + 1; });
    const lastSeen = [t.map(x => x.last_at), v.map(x => x.at), a.map(x => x.created_at)].flat().filter(Boolean)
      .map(x => new Date(x).toISOString()).sort().pop() || null;
    return {
      id, name: u.name, email: u.email, role: u.role, active: u.active !== false,
      departments: (depts[u.id] || []).map(w => ({ key: w.key, name: w.name, role: w.role })),
      lastLogin: u.last_login_at || null, lastSeen,
      minutes: mins(t, 'all'), repHubMinutes: mins(t, 'rephub'), hubMinutes: mins(t, 'hub'),
      daysActive: new Set([...t.map(x => x.day), ...v.map(x => easternDay(new Date(x.at))), ...a.map(x => easternDay(new Date(x.created_at)))]).size,
      pages: v.length, actions: a.filter(x => x.action !== 'login.ok').length,
      signIns: a.filter(x => x.action === 'login.ok').length,
      topPages: Object.entries(top).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([label, n]) => ({ label, n })),
    };
  }).filter(u => u.active || u.minutes || u.pages || u.actions)
    .sort((x, y) => y.minutes - x.minutes || y.actions - x.actions || String(x.name).localeCompare(String(y.name)));

  const out = { from: fromDay, to, days, users: summary,
    departments: require('./hub').CATALOGUE.filter(w => w.status === 'live').map(w => ({ key: w.key, name: w.name })) };
  if (pick) {
    const id = String(pick);
    const t = timeRows.filter(x => String(x.user_id) === id);
    const v = viewRows.filter(x => String(x.user_id) === id);
    const a = actRows.filter(x => String(x.user_id) === id);
    const perDay = {};
    const dayOf = k => perDay[k] || (perDay[k] = { day: k, minutes: 0, repHubMinutes: 0, hubMinutes: 0, first: null, last: null, pages: 0, actions: 0 });
    t.forEach(x => {
      const p = dayOf(x.day), m = Number(x.minutes) || 0;
      if (x.app === 'all') { p.minutes = m; p.first = x.first_at; p.last = x.last_at; }
      else if (x.app === 'rephub') p.repHubMinutes = m; else if (x.app === 'hub') p.hubMinutes = m;
    });
    v.forEach(x => { dayOf(easternDay(new Date(x.at))).pages++; });
    a.forEach(x => { if (x.action !== 'login.ok') dayOf(easternDay(new Date(x.created_at))).actions++; });
    const detailOf = x => { try { return JSON.parse(x.detail || '{}') || {}; } catch (_) { return {}; } };
    const timeline = [
      ...v.map(x => ({ at: new Date(x.at).toISOString(), kind: 'page', app: x.app, what: x.label || x.view })),
      ...a.map(x => { const det = detailOf(x);
        return { at: new Date(x.created_at).toISOString(), kind: x.action === 'login.ok' ? 'signin' : 'action', app: appOfAction(x.action),
          what: actionLabel(x.action), info: [det.type, det.kind, det.method, det.outcome, det.result].filter(Boolean).join(' · ') || undefined }; }),
    ].sort((x, y) => y.at.localeCompare(x.at)).slice(0, 500);
    out.user = { id, perDay: Object.values(perDay).sort((x, y) => y.day.localeCompare(x.day)), timeline };
  }
  return out;
}

module.exports = { mount, report, easternDay, APPS };
