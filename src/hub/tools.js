'use strict';
/**
 * Symbiz Hub: the shared tools every workspace opens from its own menu,
 * each showing that workspace's own team and data.
 *
 *   L10 / EOS   rocks, to-dos, issues, headlines, the scorecard and the
 *               L10 meeting itself (replacing Ninety), one set per workspace
 *   Meetings    planned meetings with a video link (Google Meet)
 *   Chat        a workspace's team chat
 *   Calendar    meetings plus Symbiz events (read by the page from both)
 *   Directory   everyone at Symbiz and the departments they are in
 *   Bell        notifications: something given to you, a mention, a meeting
 *
 * Who may do what, in every workspace:
 *   viewer   reads everything, changes nothing
 *   member   adds things, and changes what they own or added
 *   manager  changes and removes anything, runs the scorecard
 *   admin    as manager (the owner is admin everywhere)
 *
 * Leadership (directors) also gets every department's numbers, people and
 * access across workspaces, and the audit log.
 */
const { query, one, audit } = require('../db');

const ORG = 'symbiz';
const KINDS = ['rock', 'todo', 'issue', 'headline'];
const ROCK_STATUS = ['on', 'off', 'done'];
const TOOL_SPACES = ['member-support', 'sales', 'leadership'];

const clean = (v, max = 200) => String(v == null ? '' : v).trim().replace(/\s+/g, ' ').slice(0, max);
const isoDay = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null);
const dayOf = v => (v instanceof Date ? v.toISOString().slice(0, 10) : v ? String(v).slice(0, 10) : null);

/** Monday of the week a date is in, on the Eastern clock, as YYYY-MM-DD */
function mondayOf(d = new Date()) {
  const local = new Date(new Date(d).toLocaleString('en-US', { timeZone: 'America/New_York' }));
  local.setDate(local.getDate() - ((local.getDay() + 6) % 7));
  return `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, '0')}-${String(local.getDate()).padStart(2, '0')}`;
}
function weeksBack(n, from = new Date()) {
  const out = []; const d = new Date(mondayOf(from) + 'T12:00:00Z');
  for (let i = 0; i < n; i++) { out.push(d.toISOString().slice(0, 10)); d.setUTCDate(d.getUTCDate() - 7); }
  return out;
}

/** Tell people something. The person who did it is never told about it. */
async function notify(userIds, { ws, text, link, by }) {
  const to = [...new Set((userIds || []).filter(Boolean))].filter(id => id !== by);
  for (const id of to) {
    await query('INSERT INTO hub_notifications (org_id, user_id, ws, text, link) VALUES ($1,$2,$3,$4,$5)',
      [ORG, id, ws || null, String(text).slice(0, 300), link || null]);
  }
  return to.length;
}

const itemOut = i => ({
  id: i.id, kind: i.kind, title: i.title, notes: i.notes || '', ownerId: i.owner_id || null, due: dayOf(i.due),
  status: i.status || null, priority: i.priority == null ? null : Number(i.priority), done: !!i.done_at,
  doneAt: i.done_at || null, createdBy: i.created_by || null, createdAt: i.created_at, updatedAt: i.updated_at,
});
const meetingOut = m => ({
  id: m.id, ws: m.ws, kind: m.kind, title: m.title, startsAt: m.starts_at, minutes: Number(m.minutes), link: m.link || '',
  notes: m.notes || '', startedAt: m.started_at || null, endedAt: m.ended_at || null,
  ratings: m.ratings ? JSON.parse(m.ratings) : {}, createdBy: m.created_by || null,
});
const num = v => (v == null || v === '' ? null : Number(v));

function mount(r, deps) {
  const { wrap, requireWorkspaceParam, requireWorkspace, peopleIn, isOrgOwner, byKey, CATALOGUE, wsId, ROLES, ROLE_LABEL, storedRole, seed } = deps;
  const rankOf = role => { const i = ROLES.indexOf(role); return i < 0 ? 99 : i; };
  const atLeast = (req, role) => rankOf(req.workspace.role) <= rankOf(role);
  /** A shared tool's guard: one of the workspaces that has the tools, then the role */
  const tool = min => [(req, res, next) => (TOOL_SPACES.includes(req.params.key) ? next()
    : res.status(404).json({ error: 'That workspace has no shared tools' })), ...requireWorkspaceParam(min)];
  const linkFor = (key, page) => `/${key}/${page}`;
  const canChange = (req, i) => atLeast(req, 'manager') || i.owner_id === req.user.id || i.created_by === req.user.id;
  async function inWs(key, userId) { return !userId || (await peopleIn(key)).some(p => p.userId === userId); }

  /* ── people ── */
  r.get('/hub/ws/:key/team', ...tool('viewer'), wrap(async (req, res) => {
    const people = await peopleIn(req.params.key);
    res.json({ people: people.map(p => ({ userId: p.userId, name: p.name, role: p.role, owner: p.owner })), myId: req.user.id, myRole: req.workspace.role });
  }));

  /* ── L10: everything for the page in one go ── */
  r.get('/hub/ws/:key/l10', ...tool('viewer'), wrap(async (req, res) => {
    const key = req.params.key;
    const weeks = weeksBack(Math.max(4, Math.min(26, Number(req.query.weeks) || 13)));
    const [items, measures, meetings] = await Promise.all([
      query(`SELECT * FROM hub_items WHERE org_id = $1 AND ws = $2 AND (done_at IS NULL OR done_at > now() - interval '30 days' OR kind = 'rock')
        ORDER BY kind, COALESCE(priority, 99), created_at`, [ORG, key]),
      query('SELECT * FROM hub_measures WHERE org_id = $1 AND ws = $2 AND active = TRUE ORDER BY sort, id', [ORG, key]),
      query(`SELECT * FROM hub_meetings WHERE org_id = $1 AND ws = $2 AND kind = 'l10' AND started_at IS NOT NULL
        ORDER BY started_at DESC LIMIT 12`, [ORG, key]),
    ]);
    const ids = measures.map(m => m.id);
    const values = ids.length ? await query(`SELECT measure_id, week, value FROM hub_measure_values WHERE week >= $1 AND measure_id IN (${placeholders(ids.length, 2)})`, [weeks[weeks.length - 1], ...ids]) : [];
    res.json({
      weeks, thisWeek: weeks[0],
      items: items.map(itemOut),
      measures: measures.map(m => ({ id: m.id, name: m.name, ownerId: m.owner_id || null, goal: num(m.goal), dir: m.dir, sort: m.sort })),
      values: values.map(v => ({ measureId: v.measure_id, week: dayOf(v.week), value: num(v.value) })),
      meetings: meetings.map(meetingOut),
      live: meetings.map(meetingOut).find(m => !m.endedAt) || null,
      canManage: atLeast(req, 'manager'), canEdit: atLeast(req, 'member'),
    });
  }));

  r.post('/hub/ws/:key/items', ...tool('member'), wrap(async (req, res) => {
    const key = req.params.key, b = req.body || {};
    const kind = String(b.kind || '');
    if (!KINDS.includes(kind)) return res.status(400).json({ error: 'Choose rock, to-do, issue or headline' });
    const title = clean(b.title, 300);
    if (!title) return res.status(400).json({ error: 'Write what it is' });
    const ownerId = b.ownerId ? String(b.ownerId) : req.user.id;
    if (!(await inWs(key, ownerId))) return res.status(400).json({ error: 'That person is not in this workspace' });
    const due = isoDay(b.due) || (kind === 'todo' ? addDays(7) : null);
    const [row] = await query(`INSERT INTO hub_items (org_id, ws, kind, title, notes, owner_id, due, status, priority, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
    [ORG, key, kind, title, clean(b.notes, 4000) || null, ownerId, due, kind === 'rock' ? 'on' : null,
      kind === 'issue' && [1, 2, 3].includes(Number(b.priority)) ? Number(b.priority) : null, req.user.id]);
    await notify([ownerId], { ws: key, by: req.user.id, link: linkFor(key, 'l10'),
      text: `${req.user.name} gave you a ${kind === 'todo' ? 'to-do' : kind} in ${byKey[key].name}: ${title}` });
    await audit(req.user.id, 'hub.item.add', { ws: key, id: row.id, kind }, req.ip);
    res.status(201).json(itemOut(row));
  }));

  r.put('/hub/ws/:key/items/:id', ...tool('member'), wrap(async (req, res) => {
    const key = req.params.key, b = req.body || {};
    const i = await one('SELECT * FROM hub_items WHERE id = $1 AND org_id = $2 AND ws = $3', [Number(req.params.id) || 0, ORG, key]);
    if (!i) return res.status(404).json({ error: 'Not found' });
    if (!canChange(req, i)) return res.status(403).json({ error: 'Only its owner or a manager can change it' });
    const next = { title: i.title, notes: i.notes, owner_id: i.owner_id, due: dayOf(i.due), status: i.status, priority: i.priority, done_at: i.done_at, kind: i.kind };
    if (b.title !== undefined) { next.title = clean(b.title, 300); if (!next.title) return res.status(400).json({ error: 'Write what it is' }); }
    if (b.notes !== undefined) next.notes = clean(b.notes, 4000) || null;
    if (b.ownerId !== undefined) {
      if (!(await inWs(key, String(b.ownerId)))) return res.status(400).json({ error: 'That person is not in this workspace' });
      next.owner_id = String(b.ownerId);
    }
    if (b.due !== undefined) next.due = isoDay(b.due);
    if (b.status !== undefined) {
      if (i.kind !== 'rock' || !ROCK_STATUS.includes(b.status)) return res.status(400).json({ error: 'A rock is on track, off track or done' });
      next.status = b.status; next.done_at = b.status === 'done' ? (i.done_at || new Date()) : null;
    }
    if (b.priority !== undefined) next.priority = [1, 2, 3].includes(Number(b.priority)) ? Number(b.priority) : null;
    if (b.done !== undefined) next.done_at = b.done ? (i.done_at || new Date()) : null;
    if (b.kind !== undefined) {   // an issue solved by making a to-do, or a headline dropped down to an issue
      if (!KINDS.includes(b.kind) || b.kind === 'rock' || i.kind === 'rock') return res.status(400).json({ error: 'That cannot be moved there' });
      next.kind = b.kind;
    }
    const [row] = await query(`UPDATE hub_items SET title=$2, notes=$3, owner_id=$4, due=$5, status=$6, priority=$7, done_at=$8, kind=$9, updated_at=now()
      WHERE id = $1 RETURNING *`, [i.id, next.title, next.notes, next.owner_id, next.due, next.status, next.priority, next.done_at, next.kind]);
    if (next.owner_id !== i.owner_id) {
      await notify([next.owner_id], { ws: key, by: req.user.id, link: linkFor(key, 'l10'),
        text: `${req.user.name} gave you a ${row.kind === 'todo' ? 'to-do' : row.kind} in ${byKey[key].name}: ${row.title}` });
    }
    res.json(itemOut(row));
  }));

  r.delete('/hub/ws/:key/items/:id', ...tool('member'), wrap(async (req, res) => {
    const i = await one('SELECT * FROM hub_items WHERE id = $1 AND org_id = $2 AND ws = $3', [Number(req.params.id) || 0, ORG, req.params.key]);
    if (!i) return res.status(404).json({ error: 'Not found' });
    if (!atLeast(req, 'manager') && i.created_by !== req.user.id) return res.status(403).json({ error: 'Only whoever added it or a manager can remove it' });
    await query('DELETE FROM hub_items WHERE id = $1', [i.id]);
    await audit(req.user.id, 'hub.item.remove', { ws: req.params.key, id: i.id, kind: i.kind, title: i.title }, req.ip);
    res.json({ ok: true });
  }));

  /* ── the scorecard ── */
  r.post('/hub/ws/:key/measures', ...tool('manager'), wrap(async (req, res) => {
    const key = req.params.key, b = req.body || {};
    const name = clean(b.name, 120);
    if (!name) return res.status(400).json({ error: 'Name the measurable' });
    if (!(await inWs(key, b.ownerId))) return res.status(400).json({ error: 'That person is not in this workspace' });
    const max = await one('SELECT COALESCE(MAX(sort), 0) AS s FROM hub_measures WHERE ws = $1', [key]);
    const [row] = await query(`INSERT INTO hub_measures (org_id, ws, name, owner_id, goal, dir, sort) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [ORG, key, name, b.ownerId || null, b.goal === '' || b.goal == null ? null : Number(b.goal), b.dir === 'max' ? 'max' : 'min', Number(max.s) + 1]);
    res.status(201).json({ id: row.id, name: row.name, ownerId: row.owner_id, goal: num(row.goal), dir: row.dir, sort: row.sort });
  }));

  r.put('/hub/ws/:key/measures/:id', ...tool('manager'), wrap(async (req, res) => {
    const key = req.params.key, b = req.body || {};
    const m = await one('SELECT * FROM hub_measures WHERE id = $1 AND org_id = $2 AND ws = $3', [Number(req.params.id) || 0, ORG, key]);
    if (!m) return res.status(404).json({ error: 'Not found' });
    if (b.ownerId !== undefined && !(await inWs(key, b.ownerId))) return res.status(400).json({ error: 'That person is not in this workspace' });
    const name = b.name !== undefined ? clean(b.name, 120) : m.name;
    if (!name) return res.status(400).json({ error: 'Name the measurable' });
    await query('UPDATE hub_measures SET name=$2, owner_id=$3, goal=$4, dir=$5, active=$6, sort=$7 WHERE id=$1', [m.id, name,
      b.ownerId !== undefined ? (b.ownerId || null) : m.owner_id,
      b.goal !== undefined ? (b.goal === '' || b.goal == null ? null : Number(b.goal)) : m.goal,
      b.dir !== undefined ? (b.dir === 'max' ? 'max' : 'min') : m.dir,
      b.active !== undefined ? !!b.active : m.active,
      b.sort !== undefined ? Number(b.sort) || 0 : m.sort]);
    res.json({ ok: true });
  }));

  /** A week's number: the measurable's owner or a manager */
  r.put('/hub/ws/:key/measures/:id/values', ...tool('member'), wrap(async (req, res) => {
    const key = req.params.key, b = req.body || {};
    const m = await one('SELECT * FROM hub_measures WHERE id = $1 AND org_id = $2 AND ws = $3', [Number(req.params.id) || 0, ORG, key]);
    if (!m) return res.status(404).json({ error: 'Not found' });
    if (!atLeast(req, 'manager') && m.owner_id !== req.user.id) return res.status(403).json({ error: 'Only its owner or a manager enters this number' });
    const week = isoDay(b.week);
    if (!week || week !== mondayOf(new Date(week + 'T12:00:00Z'))) return res.status(400).json({ error: 'Choose a week' });
    if (b.value === '' || b.value == null) {
      await query('DELETE FROM hub_measure_values WHERE measure_id = $1 AND week = $2', [m.id, week]);
      return res.json({ ok: true, value: null });
    }
    const value = Number(b.value);
    if (!Number.isFinite(value)) return res.status(400).json({ error: 'Enter a number' });
    await query(`INSERT INTO hub_measure_values (measure_id, week, value, by_user) VALUES ($1,$2,$3,$4)
      ON CONFLICT (measure_id, week) DO UPDATE SET value = EXCLUDED.value, by_user = EXCLUDED.by_user`, [m.id, week, value, req.user.id]);
    res.json({ ok: true, value });
  }));

  /* ── meetings (and the L10 meeting) ── */
  r.get('/hub/ws/:key/meetings', ...tool('viewer'), wrap(async (req, res) => {
    const from = isoDay(req.query.from) || addDays(-30), to = isoDay(req.query.to) || addDays(120);
    const rows = await query(`SELECT * FROM hub_meetings WHERE org_id = $1 AND ws = $2 AND starts_at >= $3 AND starts_at < $4
      ORDER BY starts_at`, [ORG, req.params.key, from + 'T00:00:00Z', nextDay(to) + 'T05:00:00Z']);
    res.json({ meetings: rows.map(meetingOut), canEdit: atLeast(req, 'member') });
  }));

  r.post('/hub/ws/:key/meetings', ...tool('member'), wrap(async (req, res) => {
    const key = req.params.key, b = req.body || {};
    const title = clean(b.title, 160);
    if (!title) return res.status(400).json({ error: 'Give the meeting a name' });
    const startsAt = new Date(b.startsAt);
    if (Number.isNaN(+startsAt)) return res.status(400).json({ error: 'Choose a day and time' });
    const link = clean(b.link, 500);
    if (link && !/^https:\/\/\S+$/.test(link)) return res.status(400).json({ error: 'The meeting link should start with https://' });
    const minutes = Math.max(5, Math.min(480, Number(b.minutes) || (b.kind === 'l10' ? 90 : 60)));
    const [row] = await query(`INSERT INTO hub_meetings (org_id, ws, kind, title, starts_at, minutes, link, notes, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [ORG, key, b.kind === 'l10' ? 'l10' : 'meeting', title, startsAt.toISOString(), minutes, link || null, clean(b.notes, 4000) || null, req.user.id]);
    const people = await peopleIn(key);
    if (b.invite !== false && people.length <= 40) {
      const when = startsAt.toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
      await notify(people.map(p => p.userId), { ws: key, by: req.user.id, link: linkFor(key, 'meetings'), text: `${req.user.name} set up "${title}", ${when}` });
    }
    await audit(req.user.id, 'hub.meeting.add', { ws: key, id: row.id }, req.ip);
    res.status(201).json(meetingOut(row));
  }));

  r.put('/hub/ws/:key/meetings/:id', ...tool('member'), wrap(async (req, res) => {
    const key = req.params.key, b = req.body || {};
    const m = await one('SELECT * FROM hub_meetings WHERE id = $1 AND org_id = $2 AND ws = $3', [Number(req.params.id) || 0, ORG, key]);
    if (!m) return res.status(404).json({ error: 'Not found' });
    const onlyRating = m.kind === 'l10' && Object.keys(b).length > 0 && Object.keys(b).every(k => k === 'rating');
    if (!atLeast(req, 'manager') && m.created_by !== req.user.id && !onlyRating) {
      return res.status(403).json({ error: 'Only whoever set it up or a manager can change it' });
    }
    const set = { title: m.title, starts_at: m.starts_at, minutes: m.minutes, link: m.link, notes: m.notes, started_at: m.started_at, ended_at: m.ended_at,
      ratings: m.ratings ? JSON.parse(m.ratings) : {} };
    if (b.title !== undefined) { set.title = clean(b.title, 160); if (!set.title) return res.status(400).json({ error: 'Give the meeting a name' }); }
    if (b.startsAt !== undefined) { const d = new Date(b.startsAt); if (Number.isNaN(+d)) return res.status(400).json({ error: 'Choose a day and time' }); set.starts_at = d.toISOString(); }
    if (b.minutes !== undefined) set.minutes = Math.max(5, Math.min(480, Number(b.minutes) || 60));
    if (b.link !== undefined) {
      const link = clean(b.link, 500);
      if (link && !/^https:\/\/\S+$/.test(link)) return res.status(400).json({ error: 'The meeting link should start with https://' });
      set.link = link || null;
    }
    if (b.notes !== undefined) set.notes = clean(b.notes, 8000) || null;
    if (b.start) set.started_at = m.started_at || new Date().toISOString();
    if (b.end) { if (!set.started_at) return res.status(400).json({ error: 'Start the meeting first' }); set.ended_at = new Date().toISOString(); }
    if (b.rating !== undefined) {
      const n = Number(b.rating);
      if (!(n >= 1 && n <= 10)) return res.status(400).json({ error: 'Rate it from 1 to 10' });
      set.ratings[req.user.id] = Math.round(n);
    }
    const [row] = await query(`UPDATE hub_meetings SET title=$2, starts_at=$3, minutes=$4, link=$5, notes=$6, started_at=$7, ended_at=$8, ratings=$9
      WHERE id = $1 RETURNING *`, [m.id, set.title, set.starts_at, set.minutes, set.link, set.notes, set.started_at, set.ended_at, JSON.stringify(set.ratings)]);
    res.json(meetingOut(row));
  }));

  r.delete('/hub/ws/:key/meetings/:id', ...tool('member'), wrap(async (req, res) => {
    const m = await one('SELECT * FROM hub_meetings WHERE id = $1 AND org_id = $2 AND ws = $3', [Number(req.params.id) || 0, ORG, req.params.key]);
    if (!m) return res.status(404).json({ error: 'Not found' });
    if (!atLeast(req, 'manager') && m.created_by !== req.user.id) return res.status(403).json({ error: 'Only whoever set it up or a manager can remove it' });
    await query('DELETE FROM hub_meetings WHERE id = $1', [m.id]);
    await audit(req.user.id, 'hub.meeting.remove', { ws: req.params.key, id: m.id, title: m.title }, req.ip);
    res.json({ ok: true });
  }));

  /** Symbiz events, for any workspace's calendar */
  r.get('/hub/ws/:key/events', ...tool('viewer'), wrap(async (req, res) => {
    res.json({ events: await require('./sales').allEvents(req.query.fresh === '1') });
  }));

  /* ── team chat ── */
  r.get('/hub/ws/:key/chat', ...tool('viewer'), wrap(async (req, res) => {
    const after = Number(req.query.after) || 0;
    const rows = after
      ? await query(`SELECT c.*, u.name FROM hub_chat c LEFT JOIN users u ON u.id = c.user_id WHERE c.org_id = $1 AND c.ws = $2 AND c.id > $3 ORDER BY c.id LIMIT 200`,
        [ORG, req.params.key, after])
      : (await query(`SELECT c.*, u.name FROM hub_chat c LEFT JOIN users u ON u.id = c.user_id WHERE c.org_id = $1 AND c.ws = $2 ORDER BY c.id DESC LIMIT 150`,
        [ORG, req.params.key])).reverse();
    res.json({ messages: rows.map(c => ({ id: c.id, userId: c.user_id, name: c.name || 'Someone', body: c.deleted ? '' : c.body, deleted: c.deleted, at: c.created_at })),
      myId: req.user.id, canPost: atLeast(req, 'member') });
  }));

  r.post('/hub/ws/:key/chat', ...tool('member'), wrap(async (req, res) => {
    const key = req.params.key;
    const body = String(req.body?.body || '').trim().slice(0, 4000);
    if (!body) return res.status(400).json({ error: 'Write a message' });
    const [row] = await query('INSERT INTO hub_chat (org_id, ws, user_id, body) VALUES ($1,$2,$3,$4) RETURNING *', [ORG, key, req.user.id, body]);
    // @First or @First Last tells that person
    const people = await peopleIn(key);
    const said = body.toLowerCase();
    const named = people.filter(p => {
      const full = String(p.name).toLowerCase(), first = full.split(/\s+/)[0];
      return said.includes('@' + full) || new RegExp(`@${first.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(said);
    });
    if (said.includes('@all') || said.includes('@everyone')) named.push(...people);
    await notify(named.map(p => p.userId), { ws: key, by: req.user.id, link: linkFor(key, 'chat'),
      text: `${req.user.name} in ${byKey[key].name} chat: ${body.slice(0, 140)}` });
    res.status(201).json({ id: row.id, userId: row.user_id, name: req.user.name, body: row.body, deleted: false, at: row.created_at });
  }));

  r.delete('/hub/ws/:key/chat/:id', ...tool('member'), wrap(async (req, res) => {
    const c = await one('SELECT * FROM hub_chat WHERE id = $1 AND org_id = $2 AND ws = $3', [Number(req.params.id) || 0, ORG, req.params.key]);
    if (!c) return res.status(404).json({ error: 'Not found' });
    if (c.user_id !== req.user.id && !atLeast(req, 'manager')) return res.status(403).json({ error: 'You can only remove your own messages' });
    await query('UPDATE hub_chat SET deleted = TRUE WHERE id = $1', [c.id]);
    res.json({ ok: true });
  }));

  /* ── the bell ── */
  const auth = require('../auth');
  r.get('/hub/notifications', auth.authRequired, wrap(async (req, res) => {
    const rows = await query(`SELECT * FROM hub_notifications WHERE user_id = $1 AND (read_at IS NULL OR created_at > now() - interval '14 days')
      ORDER BY created_at DESC LIMIT 50`, [req.user.id]);
    res.json({ unread: rows.filter(n => !n.read_at).length,
      notifications: rows.map(n => ({ id: n.id, ws: n.ws, text: n.text, link: n.link, read: !!n.read_at, at: n.created_at })) });
  }));
  r.post('/hub/notifications/read', auth.authRequired, wrap(async (req, res) => {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Boolean) : null;
    if (ids && ids.length) await query(`UPDATE hub_notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL AND id IN (${placeholders(Math.min(ids.length, 200), 2)})`, [req.user.id, ...ids.slice(0, 200)]);
    else await query('UPDATE hub_notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL', [req.user.id]);
    res.json({ ok: true });
  }));

  /* ── the directory: everyone at Symbiz, and their departments ── */
  r.get('/hub/directory', auth.authRequired, wrap(async (req, res) => {
    await seed();
    const [users, rows, ownerId] = await Promise.all([
      require('../db').q.allUsers(),
      query('SELECT m.user_id, m.role, w.key FROM memberships m JOIN workspaces w ON w.id = m.workspace_id'),
      require('../access').ownerId(),
    ]);
    const byUser = new Map();
    for (const m of rows) { if (!byUser.has(m.user_id)) byUser.set(m.user_id, new Map()); byUser.get(m.user_id).set(m.key, m); }
    const open = CATALOGUE.filter(w => w.status !== 'planned');
    const people = users.filter(u => u.active !== false).map(u => {
      const owner = ownerId ? u.id === ownerId : u.role === 'admin';
      const spaces = owner ? open.map(w => ({ key: w.key, name: w.name, role: 'Owner' }))
        : open.map(w => { const role = storedRole(w.key, u.role, byUser.get(u.id)?.get(w.key)); return role ? { key: w.key, name: w.name, role: ROLE_LABEL[role] } : null; }).filter(Boolean);
      return { userId: u.id, name: u.name, email: u.email, phone: u.phone || '', region: u.region || '', title: owner ? 'Owner' : ({ admin: 'Office admin', staff: 'Office', rep: 'Regional rep' })[u.role] || '', workspaces: spaces };
    }).filter(p => p.workspaces.length).sort((a, b) => String(a.name).localeCompare(String(b.name)));
    res.json({ people });
  }));

  /* ── Leadership ── */
  const lead = min => requireWorkspace('leadership', min);

  /** Every department's numbers on one page */
  r.get('/hub/leadership/overview', ...lead('viewer'), wrap(async (req, res) => {
    const sales = require('./sales');
    const settle = p => p.then(v => v, e => ({ error: e.message }));
    const wk = mondayOf();
    const [leads, ringsData, conv, calls, handoffs, l10] = await Promise.all([
      settle(sales.activeLeads()), settle(sales.membersAndRings()), settle(sales.conversions()),
      settle(query(`SELECT COUNT(*)::int AS c FROM sales_calls WHERE org_id = $1 AND called_at >= $2::date`, [ORG, wk])),
      settle(query(`SELECT status, COUNT(*)::int AS c FROM sales_handoffs WHERE org_id = $1 GROUP BY status`, [ORG])),
      settle(query('SELECT ws, kind, status, done_at, due FROM hub_items WHERE org_id = $1', [ORG])),
    ]);
    const team = await settle(sales.team());
    const quota = Number(await require('../db').setting('salesCallQuota', '5')) || 5;
    const assigned = await settle(query('SELECT lead_id FROM sales_assignments WHERE org_id = $1', [ORG]));
    const covered = new Set(Array.isArray(team) ? team.flatMap(p => p.states) : []);
    const given = new Set(Array.isArray(assigned) ? assigned.map(a => String(a.lead_id)) : []);
    const L = Array.isArray(leads) ? leads : [];
    const R = ringsData && !ringsData.error ? ringsData : null;
    const ho = Array.isArray(handoffs) ? handoffs : [];
    const tools = {};
    for (const k of TOOL_SPACES) tools[k] = { rocks: 0, rocksOn: 0, rocksDone: 0, todosOpen: 0, todosLate: 0, issuesOpen: 0 };
    const today = addDays(0);
    for (const x of Array.isArray(l10) ? l10 : []) {
      const t = tools[x.ws]; if (!t) continue;
      const done = !!x.done_at, late = !done && x.due && dayOf(x.due) < today;
      if (x.kind === 'rock') { t.rocks++; if (x.status === 'on') t.rocksOn++; if (x.status === 'done') t.rocksDone++; }
      if (x.kind === 'todo' && !done) { t.todosOpen++; if (late) t.todosLate++; }
      if (x.kind === 'issue' && !done) t.issuesOpen++;
    }
    const months = conv && conv.months ? conv.months : [];
    res.json({
      at: new Date().toISOString(),
      sales: Array.isArray(leads) ? {
        openLeads: L.length,
        waiting: L.filter(l => !given.has(String(l.id)) && !l.salesRepId && !(l.state && covered.has(l.state))).length,
        newThisMonth: L.filter(l => String(l.since || l.created || '').slice(0, 7) === new Date().toISOString().slice(0, 7)).length,
        callsThisWeek: Array.isArray(calls) ? calls[0].c : null, quota, people: Array.isArray(team) ? team.length : null,
        joined: months.slice(-3), totals: conv && conv.totals ? conv.totals : null,
      } : { error: leads.error },
      support: R ? {
        members: R.members.length, rings: R.rings.length, ringsWithRoom: R.rings.filter(x => x.room > 0).length,
        freeSeats: R.rings.reduce((s, x) => s + x.room, 0), notInRing: R.members.filter(m => !m.rings.length).length,
      } : { error: ringsData && ringsData.error },
      handoffs: { open: ho.filter(h => !['In a ring', 'Not joining'].includes(h.status)).reduce((s, h) => s + h.c, 0),
        new: ho.filter(h => h.status === 'New').reduce((s, h) => s + h.c, 0),
        placed: ho.filter(h => h.status === 'In a ring').reduce((s, h) => s + h.c, 0) },
      l10: TOOL_SPACES.map(k => ({ key: k, name: byKey[k].name, ...tools[k] })),
    });
  }));

  /** Who is in which workspace, as what: the owner changes it from here */
  r.get('/hub/leadership/access', ...lead('admin'), wrap(async (req, res) => {
    const open = CATALOGUE.filter(w => w.status !== 'planned');
    const lists = await Promise.all(open.map(w => peopleIn(w.key)));
    const users = await require('../db').q.allUsers();
    const people = users.filter(u => u.active !== false).map(u => ({
      userId: u.id, name: u.name, email: u.email,
      roles: Object.fromEntries(open.map((w, i) => [w.key, (lists[i].find(p => p.userId === u.id) || {}).role || null])),
      owner: lists[0].some(p => p.userId === u.id && p.owner),
    })).sort((a, b) => String(a.name).localeCompare(String(b.name)));
    res.json({ workspaces: open.map(w => ({ key: w.key, name: w.name, editable: w.key !== 'member-support' })), people,
      roles: ROLES.map(k => ({ key: k, label: ROLE_LABEL[k] })), isOwner: await isOrgOwner(req.user) });
  }));

  /** The audit log: who changed what, and when */
  r.get('/hub/leadership/audit', ...lead('admin'), wrap(async (req, res) => {
    const before = Number(req.query.before) || 0;
    const q = clean(req.query.q, 80).toLowerCase();
    const params = [];
    let where = '1=1';
    if (before) { params.push(before); where += ` AND a.id < $${params.length}`; }
    if (q) { params.push(`%${q}%`); where += ` AND (LOWER(a.action) LIKE $${params.length} OR LOWER(COALESCE(u.name,'')) LIKE $${params.length} OR LOWER(COALESCE(a.detail,'')) LIKE $${params.length})`; }
    const rows = await query(`SELECT a.id, a.user_id, a.action, a.detail, a.created_at, u.name FROM audit a LEFT JOIN users u ON u.id = a.user_id
      WHERE ${where} ORDER BY a.id DESC LIMIT 100`, params);
    res.json({ entries: rows.map(a => ({ id: a.id, userId: a.user_id, who: a.name || (a.user_id ? a.user_id : 'System'), action: a.action,
      detail: safeJson(a.detail), at: a.created_at })), more: rows.length === 100 });
  }));
}

function safeJson(s) { try { return s ? JSON.parse(s) : null; } catch { return s; } }
const placeholders = (n, from) => Array.from({ length: n }, (_, i) => "$" + (i + from)).join(",");
function nextDay(d) { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); }
function addDays(n) { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); }

module.exports = { mount, notify, mondayOf, weeksBack, TOOL_SPACES };
