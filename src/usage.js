'use strict';
/**
 * Who uses Rep Hub, and how (Ashish & Jeremy, 17 Dec): time spent, pages
 * opened and what each person saved.
 *
 *  - Time: the app sends a signal once a minute while its tab is in view and
 *    the person has touched it in the last five minutes. Each signal adds one
 *    minute to that person's day (US Eastern), at most one a minute, so a tab
 *    left open overnight counts nothing.
 *  - Pages: each screen opened (Today, a ring, a member…), with the time.
 *  - Actions: every save is already in the audit log (calls, notes,
 *    registrations, approvals); read from there.
 *
 * Kept 180 days. Only people with the "User activity" permission (and the
 * owner) can see it.
 */
const auth = require('./auth');
const access = require('./access');
const { query, one } = require('./db');

const KEEP_DAYS = 180;
const easternDay = d => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(d).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
};
const clean = (v, n) => String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n);

/* What an action in the audit log means, in plain words. Anything not named
   here is shown as its own code (e.g. "hub.sales.call"). */
const ACTIONS = {
  'login.ok': 'Signed in', 'activity.logged': 'Logged a call', 'activity.duplicate': 'Logged a call (already saved)',
  'member.note': 'Added a note on a member', 'meeting.recorded': 'Recorded a group meeting',
  'registration.requested': 'Registered someone for an event', 'hub.sales.call': 'Logged a sales call',
  'ring.created': 'Proposed a ring', 'exit.filed': 'Filed an exit interview', 'ar.calls.backfill': 'Brought A/R calls into Zoho',
};
const actionLabel = a => ACTIONS[a] || a;

function mount(r, { wrap }) {
  /** The app's once-a-minute signal and the screens opened since the last one */
  r.post('/usage', auth.authRequired, wrap(async (req, res) => {
    const b = req.body || {};
    const uid = String(req.user.id);
    const now = new Date();
    const views = (Array.isArray(b.views) ? b.views : []).slice(0, 60);
    for (const v of views) {
      const view = clean(v && v.view, 40);
      if (!view) continue;
      let at = new Date(v.at);
      // A time from the phone is trusted only within the last day (an outbox
      // sends late); anything else is stamped now
      if (isNaN(+at) || at > new Date(+now + 60e3) || at < new Date(+now - 864e5)) at = now;
      await query('INSERT INTO usage_views (user_id, view, label, at) VALUES ($1,$2,$3,$4)', [uid, view, clean(v.label, 160) || null, at.toISOString()]);
    }
    if (b.active) {
      const day = easternDay(now);
      const row = await one('SELECT minutes, last_at FROM usage_days WHERE user_id = $1 AND day = $2', [uid, day]);
      if (!row) {
        await query('INSERT INTO usage_days (user_id, day, minutes, first_at, last_at) VALUES ($1,$2,1,$3,$3)', [uid, day, now.toISOString()]);
      } else if (+now - new Date(row.last_at).getTime() >= 45e3) {
        // Two tabs open still make one minute a minute
        await query('UPDATE usage_days SET minutes = minutes + 1, last_at = $3 WHERE user_id = $1 AND day = $2', [uid, day, now.toISOString()]);
      }
    }
    // Now and then, forget what is older than the keeping time
    if (Math.random() < 0.01) {
      const cut = new Date(+now - KEEP_DAYS * 864e5);
      await query('DELETE FROM usage_views WHERE at < $1', [cut.toISOString()]).catch(() => {});
      await query('DELETE FROM usage_days WHERE day < $1', [easternDay(cut)]).catch(() => {});
    }
    res.status(204).end();
  }));

  /**
   * The panel. Everyone at a glance for the chosen days; with ?user=, that
   * person's days, pages and actions, newest first.
   */
  r.get('/admin/usage', auth.authRequired, auth.requireOffice, access.requirePerm('usage'), wrap(async (req, res) => {
    const days = Math.max(1, Math.min(KEEP_DAYS, parseInt(req.query.days || '7', 10) || 7));
    const to = easternDay(new Date());
    const fromDay = easternDay(new Date(Date.now() - (days - 1) * 864e5));
    const since = new Date(Date.now() - days * 864e5 - 864e5).toISOString();   // a day's slack; trimmed by Eastern day below
    const inRange = at => { const d = easternDay(new Date(at)); return d >= fromDay && d <= to; };

    const users = await query('SELECT id, name, email, role, active, last_login_at FROM users ORDER BY name');
    const dayRows = await query('SELECT user_id, day, minutes, first_at, last_at FROM usage_days WHERE day >= $1 AND day <= $2', [fromDay, to]);
    const viewRows = (await query('SELECT user_id, view, label, at FROM usage_views WHERE at >= $1 ORDER BY at DESC', [since])).filter(v => inRange(v.at));
    const actRows = (await query('SELECT user_id, action, detail, created_at FROM audit WHERE created_at >= $1 AND user_id IS NOT NULL ORDER BY created_at DESC', [since]))
      .filter(a => inRange(a.created_at));

    const pick = String(req.query.user || '');
    const summary = users.map(u => {
      const id = String(u.id);
      const d = dayRows.filter(x => String(x.user_id) === id);
      const v = viewRows.filter(x => String(x.user_id) === id);
      const a = actRows.filter(x => String(x.user_id) === id);
      const top = {};
      v.forEach(x => { const k = x.view; top[k] = (top[k] || 0) + 1; });
      const lastSeen = [d.map(x => x.last_at), v.map(x => x.at), a.map(x => x.created_at)].flat().filter(Boolean)
        .map(x => new Date(x).toISOString()).sort().pop() || null;
      return {
        id, name: u.name, email: u.email, role: u.role, active: u.active !== false,
        lastLogin: u.last_login_at || null, lastSeen,
        minutes: d.reduce((s, x) => s + (Number(x.minutes) || 0), 0),
        daysActive: new Set([...d.map(x => x.day), ...v.map(x => easternDay(new Date(x.at))), ...a.map(x => easternDay(new Date(x.created_at)))]).size,
        pages: v.length, actions: a.filter(x => x.action !== 'login.ok').length,
        signIns: a.filter(x => x.action === 'login.ok').length,
        topPages: Object.entries(top).sort((x, y) => y[1] - x[1]).slice(0, 3).map(([view, n]) => ({ view, n })),
      };
    }).filter(u => u.active || u.minutes || u.pages || u.actions)
      .sort((x, y) => y.minutes - x.minutes || y.actions - x.actions || String(x.name).localeCompare(String(y.name)));

    const out = { from: fromDay, to, days, users: summary };
    if (pick) {
      const d = dayRows.filter(x => String(x.user_id) === pick).sort((x, y) => String(y.day).localeCompare(String(x.day)));
      const v = viewRows.filter(x => String(x.user_id) === pick);
      const a = actRows.filter(x => String(x.user_id) === pick);
      const perDay = {};
      d.forEach(x => { perDay[x.day] = { day: x.day, minutes: Number(x.minutes) || 0, first: x.first_at, last: x.last_at, pages: 0, actions: 0 }; });
      const dayOf = at => { const k = easternDay(new Date(at)); return perDay[k] || (perDay[k] = { day: k, minutes: 0, first: null, last: null, pages: 0, actions: 0 }); };
      v.forEach(x => { dayOf(x.at).pages++; });
      a.forEach(x => { if (x.action !== 'login.ok') dayOf(x.created_at).actions++; });
      const detailOf = x => { try { return JSON.parse(x.detail || '{}'); } catch (_) { return {}; } };
      const timeline = [
        ...v.map(x => ({ at: new Date(x.at).toISOString(), kind: 'page', what: x.label || x.view, view: x.view })),
        ...a.map(x => { const det = detailOf(x);
          return { at: new Date(x.created_at).toISOString(), kind: x.action === 'login.ok' ? 'signin' : 'action', what: actionLabel(x.action), action: x.action,
            info: [det.type, det.kind, det.method, det.outcome].filter(Boolean).join(' · ') || undefined }; }),
      ].sort((x, y) => y.at.localeCompare(x.at)).slice(0, 500);
      out.user = { id: pick, perDay: Object.values(perDay).sort((x, y) => y.day.localeCompare(x.day)), timeline };
    }
    res.json(out);
  }));
}

module.exports = { mount, easternDay };
