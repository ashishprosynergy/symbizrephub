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
const gmeet = require('../lib/gmeet');

const ORG = 'symbiz';
const KINDS = ['rock', 'todo', 'issue', 'headline'];
const ROCK_STATUS = ['on', 'off', 'done', 'dropped'];   // dropped: no longer pursued this quarter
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
  // @all in a room of a thousand: a few big inserts, not a thousand small ones
  for (let n = 0; n < to.length; n += 250) {
    const part = to.slice(n, n + 250);
    await query(`INSERT INTO hub_notifications (org_id, user_id, ws, text, link) VALUES ${part.map((_, k) => '($1,$' + (5 + k) + ',$2,$3,$4)').join(',')}`,
      [ORG, ws || null, String(text).slice(0, 300), link || null, ...part]);
  }
  return to.length;
}

const itemOut = i => ({
  id: i.id, kind: i.kind, title: i.title, notes: i.notes || '', ownerId: i.owner_id || null, due: dayOf(i.due),
  status: i.status || null, priority: i.priority == null ? null : Number(i.priority), done: !!i.done_at,
  rank: i.rank == null ? null : Number(i.rank), term: i.kind === 'issue' ? (i.term === 'long' ? 'long' : 'short') : null,
  milestones: i.kind === 'rock' ? safeList(i.milestones) : [], voters: i.kind === 'issue' ? safeList(i.votes) : [],
  recur: i.kind === 'todo' && RECUR.includes(i.recur) ? i.recur : null,
  doneAt: i.done_at || null, createdBy: i.created_by || null, createdAt: i.created_at, updatedAt: i.updated_at,
});
const measureOut = m => ({ id: m.id, name: m.name, ownerId: m.owner_id || null, goal: num(m.goal), dir: m.dir, sort: m.sort, source: m.source || null,
  rollup: m.rollup === 'avg' || m.rollup === 'sum' ? m.rollup : (m.source === 'todos.done' ? 'avg' : 'sum') });
const meetingOut = m => ({
  id: m.id, ws: m.ws, kind: m.kind, title: m.title, startsAt: m.starts_at, minutes: Number(m.minutes), link: m.link || '',
  notes: m.notes || '', startedAt: m.started_at || null, endedAt: m.ended_at || null,
  ratings: m.ratings ? JSON.parse(m.ratings) : {}, createdBy: m.created_by || null,
  step: Number(m.step) || 0, attendees: safeList(m.attendees), summary: m.summary ? safeJson(m.summary) : null, times: timesOf(m),
  agenda: agendaOfMeeting(m), sharedNotes: m.shared_notes || '', presenter: m.presenter || m.created_by || null, pausedAt: m.paused_at || null,
});
const num = v => (v == null || v === '' ? null : Number(v));
/** Seconds spent on each agenda step: { s: { "0": 280, ... }, at: when the current step began } */
function timesOf(m) {
  const t = m.times ? safeJson(m.times) : null;
  return t && typeof t === 'object' ? { s: t.s || {}, at: t.at || null, p: Number(t.p) || 0 } : { s: {}, at: m.started_at || null, p: 0 };
}
function addStepTime(m, now = new Date()) {
  const t = timesOf(m);
  const from = t.at ? new Date(t.at) : (m.started_at ? new Date(m.started_at) : now);
  const k = String(Number(m.step) || 0);
  t.s[k] = (Number(t.s[k]) || 0) + Math.max(0, Math.round((+now - +from) / 1000));
  t.at = now.toISOString();
  return t;
}
const safeList = s => { try { const v = s ? JSON.parse(s) : []; return Array.isArray(v) ? v : []; } catch { return []; } };
const RECUR = ['weekly', 'monthly'];
const VOTES_EACH = 3;

/*
 * A whole room presses the same thing at once in a meeting: "I'm here", a vote, a rating.
 * Each of those is its own row in hub_marks (one per person), so a thousand clicks are a thousand
 * inserts that never overwrite each other. The old JSON columns are read too, for meetings and
 * issues from before, and are moved into hub_marks the first time they change.
 * The shared notes are one text, changed with compare-and-set (see swap) and merged.
 */
const COLS = { 'hub_meetings.shared_notes': 1 };
const MARK_COL = { here: ['hub_meetings', 'attendees'], vote: ['hub_items', 'votes'], rate: ['hub_meetings', 'ratings'] };
function oldMarks(kind, raw) {
  if (raw == null || raw === '') return [];
  if (kind === 'rate') { try { return Object.entries(JSON.parse(raw) || {}).map(([u, v]) => [u, Number(v)]); } catch { return []; } }
  return safeList(raw).map(u => [String(u), null]);
}
/** Move a row's old JSON list into hub_marks, once */
async function adopt(kind, row, ws) {
  const [table, col] = MARK_COL[kind];
  const old = oldMarks(kind, row && row[col]);
  if (!old.length) return;
  const params = [kind, row.id, ws];
  const rows = old.map(([u, v], n) => { params.push(u, v); return '($1,$2,$' + (4 + 2 * n) + ',$3,$' + (5 + 2 * n) + ')'; });
  await query(`INSERT INTO hub_marks (kind, ref_id, user_id, ws, value) VALUES ${rows.join(',')} ON CONFLICT (kind, ref_id, user_id) DO NOTHING`, params);
  await query(`UPDATE ${table} SET ${col} = NULL WHERE id = $1`, [row.id]);
}
const mark = (kind, refId, userId, ws, value = null) => query(`INSERT INTO hub_marks (kind, ref_id, user_id, ws, value) VALUES ($1,$2,$3,$4,$5)
  ON CONFLICT (kind, ref_id, user_id) DO UPDATE SET value = EXCLUDED.value`, [kind, refId, userId, ws, value]);
const unmark = (kind, refId, userId) => query('DELETE FROM hub_marks WHERE kind = $1 AND ref_id = $2 AND user_id = $3', [kind, refId, userId]);
/** Meetings and issues with their people filled in from hub_marks (plus any old JSON not yet moved) */
async function withMarks(rows, what) {
  rows = rows.filter(Boolean);
  const ids = rows.map(r => r.id);
  if (!ids.length) return rows;
  const kinds = what === 'meeting' ? ['here', 'rate'] : ['vote'];
  const marks = await query(`SELECT kind, ref_id, user_id, value FROM hub_marks WHERE kind IN (${placeholders(kinds.length, 1)})
    AND ref_id IN (${placeholders(ids.length, kinds.length + 1)}) ORDER BY at, user_id`, [...kinds, ...ids]);
  const by = new Map();
  for (const k of marks) { const key = k.kind + ':' + k.ref_id; if (!by.has(key)) by.set(key, []); by.get(key).push(k); }
  const list = (kind, r, col) => [...new Set([...safeList(r[col]), ...(by.get(kind + ':' + r.id) || []).map(k => k.user_id)])];
  return rows.map(r => {
    if (what !== 'meeting') return r.kind === 'issue' ? { ...r, votes: JSON.stringify(list('vote', r, 'votes')) } : r;
    const ratings = Object.fromEntries([...oldMarks('rate', r.ratings), ...(by.get('rate:' + r.id) || []).map(k => [k.user_id, Number(k.value)])]);
    return { ...r, attendees: JSON.stringify(list('here', r, 'attendees')), ratings: JSON.stringify(ratings) };
  });
}
const meetingsOut = async rows => (await withMarks(rows, 'meeting')).map(meetingOut);
const meetingOut1 = async row => (await meetingsOut([row]))[0];
const itemsOut = async rows => (await withMarks(rows, 'item')).map(itemOut);
const itemOut1 = async row => (await itemsOut([row]))[0];
const pause = ms => new Promise(r => setTimeout(r, ms));
async function swap(table, col, id, change, extra = '') {
  if (!COLS[`${table}.${col}`]) throw new Error('not a swap column');
  for (let n = 0; n < 40; n++) {
    const cur = await one(`SELECT ${col} AS v FROM ${table} WHERE id = $1`, [id]);
    if (!cur) return { missing: true };
    const was = cur.v == null ? null : String(cur.v);
    const out = change(was);
    if (out && out.error) return out;
    const next = out.value;
    if (next === was) return { row: await one(`SELECT * FROM ${table} WHERE id = $1`, [id]) };
    const [row] = await query(`UPDATE ${table} SET ${col} = $2${extra} WHERE id = $1 AND COALESCE(${col}, '') = $3 RETURNING *`, [id, next, was == null ? '' : was]);
    if (row) return { row };
    await pause(2 + Math.floor(Math.random() * 8 * (n + 1)));
  }
  const e = new Error('Lots of people changed this at once. Try again.'); e.status = 409; throw e;
}
/** Two people typing in the shared notes at once: keep both. Lines one took out go; lines either added stay, near where they were written. */
function mergeNotes(base, mine, theirs) {
  base = base || ''; mine = mine || ''; theirs = theirs || '';
  if (theirs === base || theirs === mine) return mine;
  if (mine === base) return theirs;
  const B = base.split('\n'), M = mine.split('\n');
  const count = a => a.reduce((m, l) => m.set(l, (m.get(l) || 0) + 1), new Map());
  const bc = count(B), mc = count(M);
  const out = theirs.split('\n');
  for (const [l, n] of bc) {   // lines I deleted
    let gone = n - (mc.get(l) || 0);
    for (let i = out.length - 1; gone > 0 && i >= 0; i--) if (out[i] === l) { out.splice(i, 1); gone--; }
  }
  const left = new Map(bc);
  M.forEach((l, i) => {   // lines I added, put after the line they followed
    if ((left.get(l) || 0) > 0) { left.set(l, left.get(l) - 1); return; }
    const before = i > 0 ? M[i - 1] : null;
    const at = before == null ? -1 : out.lastIndexOf(before);
    if (before != null && at < 0) out.push(l); else out.splice(at + 1, 0, l);
  });
  return out.join('\n');
}

/** The L10 agenda. A team can change the minutes, switch sections off, reorder
    them and add its own; Conclude always ends the meeting. */
const AGENDA_DEFAULT = [
  { key: 'segue', label: 'Segue', minutes: 5 }, { key: 'scorecard', label: 'Scorecard', minutes: 5 },
  { key: 'rocks', label: 'Rock review', minutes: 5 }, { key: 'headlines', label: 'Headlines', minutes: 5 },
  { key: 'todos', label: 'To-do list', minutes: 5 }, { key: 'ids', label: 'IDS', minutes: 60 }, { key: 'conclude', label: 'Conclude', minutes: 5 },
];
const BUILT_IN = AGENDA_DEFAULT.map(a => a.key);
function cleanAgenda(list) {
  if (!Array.isArray(list)) return null;
  const out = [], seen = new Set();
  for (const x of list.slice(0, 14)) {
    if (!x || typeof x !== 'object') continue;
    const custom = !BUILT_IN.includes(x.key);
    const key = !custom ? x.key : /^x[0-9a-z]{2,14}$/.test(String(x.key)) ? String(x.key) : 'x' + Math.random().toString(36).slice(2, 8);
    if (seen.has(key)) continue;
    const label = clean(x.label, 40) || (AGENDA_DEFAULT.find(a => a.key === key) || {}).label;
    if (!label) continue;
    seen.add(key);
    out.push({ key, label, minutes: Math.max(1, Math.min(120, Math.round(Number(x.minutes) || 5))),
      on: key === 'conclude' ? true : x.on !== false, ...(custom ? { hint: clean(x.hint, 200) } : {}) });
  }
  if (!out.some(a => a.key === 'conclude')) out.push({ ...AGENDA_DEFAULT[6], on: true });
  // Conclude is always last: that is where the meeting ends
  return [...out.filter(a => a.key !== 'conclude'), out.find(a => a.key === 'conclude')];
}
async function agendaOf(key) {
  const raw = await require('../db').setting(`l10agenda:${key}`, '');
  try { return (raw && cleanAgenda(JSON.parse(raw))) || AGENDA_DEFAULT.map(a => ({ ...a, on: true })); } catch { return AGENDA_DEFAULT.map(a => ({ ...a, on: true })); }
}
/** The sections a meeting runs through, fixed when it starts */
function agendaOfMeeting(m) {
  const a = m.agenda ? safeList(m.agenda) : [];
  return a.length ? a : AGENDA_DEFAULT.map(x => ({ ...x }));
}
/** The next date a repeating to-do is due */
function nextDue(from, recur) {
  const d = new Date((from || addDays(0)) + 'T12:00:00Z');
  if (recur === 'monthly') d.setUTCMonth(d.getUTCMonth() + 1); else d.setUTCDate(d.getUTCDate() + 7);
  const out = d.toISOString().slice(0, 10);
  return out < addDays(0) ? nextDue(out, recur) : out;
}
function cleanMilestones(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 20).map((x, n) => ({ id: clean(x && x.id, 20) || String(Date.now() + n), title: clean(x && x.title, 200), due: isoDay(x && x.due), done: !!(x && x.done) }))
    .filter(x => x.title);
}

/** Measurables that fill themselves in from what the hub already knows */
const SOURCES = {
  'calls': 'Calls logged by its owner',
  'calls.team': 'Calls logged by everyone',
  'handoffs': 'New members handed to Member Support',
  'todos.done': 'To-dos due that week and done (%)',
  'issues.solved': 'Issues solved',
};

/** The weekly L10 time a workspace keeps: day 0 to 6 (Sunday first), "HH:MM" Eastern, minutes, video link */
const L10_DEFAULT = { day: 2, time: '09:00', minutes: 90, link: '' };
async function scheduleOf(key) {
  const raw = await require('../db').setting(`l10:${key}`, '');
  try { return { ...L10_DEFAULT, ...(raw ? JSON.parse(raw) : {}) }; } catch { return { ...L10_DEFAULT }; }
}

/** To-dos due over the last seven days, and how many of them are done: the L10's "90 percent" number */
async function todoRate(key) {
  const rows = await query(`SELECT due, done_at FROM hub_items WHERE org_id = $1 AND ws = $2 AND kind = 'todo' AND due IS NOT NULL`, [ORG, key]);
  const from = addDays(-7), to = addDays(0);
  const due = rows.filter(r => { const d = dayOf(r.due); return d >= from && d <= to; });
  return { done: due.filter(r => r.done_at).length, total: due.length };
}

/** Each automatic measurable's number for each week shown */
async function autoValues(key, measures, weeks) {
  const auto = measures.filter(m => m.source && SOURCES[m.source]);
  if (!auto.length) return [];
  const oldest = weeks[weeks.length - 1];
  const need = new Set(auto.map(m => m.source));
  const [calls, handoffs, items] = await Promise.all([
    need.has('calls') || need.has('calls.team')
      ? query(`SELECT user_id, called_at FROM sales_calls WHERE org_id = $1 AND called_at >= $2 AND kind = 'Phone call'`, [ORG, oldest + 'T00:00:00Z']) : [],
    need.has('handoffs') ? query('SELECT created_at FROM sales_handoffs WHERE org_id = $1 AND created_at >= $2', [ORG, oldest + 'T00:00:00Z']) : [],
    need.has('todos.done') || need.has('issues.solved')
      ? query(`SELECT kind, due, done_at FROM hub_items WHERE org_id = $1 AND ws = $2 AND kind IN ('todo','issue')`, [ORG, key]) : [],
  ]);
  const shown = new Set(weeks);
  const count = (rows, at, keep = () => true) => {
    const by = new Map();
    for (const r of rows) { if (!r[at] || !keep(r)) continue; const w = mondayOf(r[at]); if (shown.has(w)) by.set(w, (by.get(w) || 0) + 1); }
    return by;
  };
  // Weeks before the hub had anything to count show nothing, not a row of zeros
  const firstWeek = rows => rows.reduce((w, r) => { const at = r.called_at || r.created_at; const x = at ? mondayOf(at) : null; return x && (!w || x < w) ? x : w; }, null);
  const since = { 'calls': firstWeek(calls), 'calls.team': firstWeek(calls), 'handoffs': firstWeek(handoffs), 'issues.solved': firstWeek(items.map(i => ({ created_at: i.done_at }))) };
  const out = [];
  for (const m of auto) {
    const start = [since[m.source], mondayOf(m.created_at || new Date())].filter(Boolean).sort()[0];
    let by = new Map();
    if (m.source === 'calls') by = count(calls, 'called_at', r => !m.owner_id || r.user_id === m.owner_id);
    if (m.source === 'calls.team') by = count(calls, 'called_at');
    if (m.source === 'handoffs') by = count(handoffs, 'created_at');
    if (m.source === 'issues.solved') by = count(items, 'done_at', r => r.kind === 'issue');
    if (m.source === 'todos.done') {
      const tally = new Map();
      for (const r of items) {
        if (r.kind !== 'todo' || !r.due) continue;
        const w = mondayOf(new Date(dayOf(r.due) + 'T12:00:00Z'));
        if (!shown.has(w)) continue;
        const t = tally.get(w) || { done: 0, all: 0 }; t.all++; if (r.done_at) t.done++; tally.set(w, t);
      }
      for (const [w, t] of tally) by.set(w, Math.round((100 * t.done) / t.all));
    }
    for (const w of weeks) {
      // A week that has not started has no number yet; a past week with nothing in it is a zero
      if (w > mondayOf() || w < start) continue;
      const v = by.has(w) ? by.get(w) : (m.source === 'todos.done' ? null : 0);
      if (v != null) out.push({ measureId: m.id, week: w, value: v, auto: true });
    }
  }
  return out;
}

/** What happened in an L10, kept with it when it ends */
async function recapOf(m, key) {
  [m] = await withMarks([m], 'meeting');
  const started = new Date(m.started_at);
  const items = await query(`SELECT kind, title, owner_id, due, done_at, created_at FROM hub_items WHERE org_id = $1 AND ws = $2
    AND (created_at >= $3 OR done_at >= $3)`, [ORG, key, started.toISOString()]);
  const ratings = m.ratings ? JSON.parse(m.ratings) : {};
  const r = Object.values(ratings);
  return {
    minutes: Math.max(1, Math.round((Date.now() - +started - 1000 * timesOf(m).p) / 60000)),
    attendees: safeList(m.attendees),
    rating: r.length ? Math.round((10 * r.reduce((s, x) => s + x, 0)) / r.length) / 10 : null,
    ratings,
    todos: items.filter(i => i.kind === 'todo' && new Date(i.created_at) >= started).map(i => ({ title: i.title, ownerId: i.owner_id, due: dayOf(i.due) })),
    solved: items.filter(i => i.kind === 'issue' && i.done_at && new Date(i.done_at) >= started).map(i => ({ title: i.title })),
    headlines: items.filter(i => i.kind === 'headline' && new Date(i.created_at) >= started).map(i => ({ title: i.title, ownerId: i.owner_id })),
    messages: m.notes || '',
    notes: m.shared_notes || '',
    agenda: agendaOfMeeting(m).map(a => ({ key: a.key, label: a.label, minutes: a.minutes })),
    seconds: timesOf(m).s,
    todoRate: await todoRate(key),
  };
}

function recapEmail(wsName, s, nameOf, link) {
  const e = v => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const list = (title, rows) => rows.length ? `<h3 style="margin:18px 0 6px;font-size:15px;">${title}</h3><ul style="margin:0;padding-left:20px;">${rows.join('')}</ul>` : '';
  const pct = s.todoRate.total ? Math.round((100 * s.todoRate.done) / s.todoRate.total) : null;
  return `<!doctype html><html><body style="font-family:Arial,sans-serif;color:#1f2a22;"><div style="max-width:600px;margin:0 auto;padding:20px;">
    <h2 style="margin:0 0 4px;color:#2E5132;">${e(wsName)} L10 recap</h2>
    <p style="margin:0;color:#5b665e;">${s.minutes} minutes · ${s.attendees.length} there${s.rating != null ? ` · rated ${s.rating} of 10` : ''}${pct != null ? ` · last week's to-dos ${pct}% done` : ''}</p>
    ${list('New to-dos', s.todos.map(t => `<li>${e(t.title)} <span style="color:#5b665e;">(${e(nameOf(t.ownerId) || 'nobody')}${t.due ? `, due ${e(t.due)}` : ''})</span></li>`))}
    ${list('Issues solved', s.solved.map(t => `<li>${e(t.title)}</li>`))}
    ${s.messages ? `<h3 style="margin:18px 0 6px;font-size:15px;">Messages to pass on</h3><p style="white-space:pre-wrap;margin:0;">${e(s.messages)}</p>` : ''}
    ${s.notes ? `<h3 style="margin:18px 0 6px;font-size:15px;">Meeting notes</h3><p style="white-space:pre-wrap;margin:0;">${e(s.notes)}</p>` : ''}
    ${link ? `<p style="margin-top:20px;"><a href="${e(link)}" style="color:#2E5132;font-weight:600;">Open the L10</a></p>` : ''}
  </div></body></html>`;
}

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
    const weeks = weeksBack(Math.max(4, Math.min(53, Number(req.query.weeks) || 53)));
    const [items, measures, meetings] = await Promise.all([
      query(`SELECT * FROM hub_items WHERE org_id = $1 AND ws = $2 AND (done_at IS NULL OR done_at > now() - interval '30 days' OR kind = 'rock')
        ORDER BY kind, COALESCE(rank, 99), COALESCE(priority, 99), created_at`, [ORG, key]),
      query('SELECT * FROM hub_measures WHERE org_id = $1 AND ws = $2 AND active = TRUE ORDER BY sort, id', [ORG, key]),
      query(`SELECT * FROM hub_meetings WHERE org_id = $1 AND ws = $2 AND kind = 'l10' AND started_at IS NOT NULL AND removed_at IS NULL
        ORDER BY started_at DESC LIMIT 12`, [ORG, key]),
    ]);
    const ids = measures.map(m => m.id);
    const manual = measures.filter(m => !m.source).map(m => m.id);
    const [values, auto, schedule, rate, pulse] = await Promise.all([
      manual.length ? query(`SELECT measure_id, week, value FROM hub_measure_values WHERE week >= $1 AND measure_id IN (${placeholders(manual.length, 2)})`, [weeks[weeks.length - 1], ...manual]) : [],
      autoValues(key, measures, weeks), scheduleOf(key), todoRate(key), pulseOf(key),
    ]);
    const agenda = await agendaOf(key);
    const live = meetings.find(m => !m.ended_at);
    res.json({
      weeks, thisWeek: weeks[0],
      items: await itemsOut(items),
      measures: measures.map(measureOut),
      values: [...values.map(v => ({ measureId: v.measure_id, week: dayOf(v.week), value: num(v.value) })), ...auto],
      meetings: await meetingsOut(meetings),
      live: live ? await meetingOut1(live) : null,
      schedule, meet: await gmeet.connected(), agenda, votesEach: VOTES_EACH, todoRate: rate, sources: SOURCES, stamp: pulse.stamp,
      canManage: atLeast(req, 'manager'), canEdit: atLeast(req, 'member'),
    });
  }));

  /** A cheap check the meeting page makes every few seconds, so everyone stays on the same step and sees the same lists */
  r.get('/hub/ws/:key/l10/pulse', ...tool('viewer'), wrap(async (req, res) => { res.json(await pulseOf(req.params.key)); }));
  async function pulseOf(key) {
    const [live, it, vals, votes] = await Promise.all([
      one(`SELECT * FROM hub_meetings WHERE org_id = $1 AND ws = $2 AND kind = 'l10' AND started_at IS NOT NULL AND ended_at IS NULL AND removed_at IS NULL
        ORDER BY started_at DESC LIMIT 1`, [ORG, key]),
      one('SELECT COUNT(*)::int AS c, MAX(updated_at) AS t FROM hub_items WHERE org_id = $1 AND ws = $2', [ORG, key]),
      one(`SELECT COUNT(*)::int AS c, COALESCE(SUM(v.value), 0) AS s FROM hub_measure_values v JOIN hub_measures m ON m.id = v.measure_id
        WHERE m.org_id = $1 AND m.ws = $2`, [ORG, key]),
      one(`SELECT COUNT(*)::int AS c, MAX(at) AS t FROM hub_marks WHERE ws = $1 AND kind = 'vote'`, [key]),
    ]);
    const vt = votes && votes.t ? new Date(votes.t).toISOString() : '';
    const t = it && it.t ? new Date(it.t).toISOString() : '';
    return { live: live ? await meetingOut1(live) : null, stamp: `${it ? it.c : 0}|${t}|${vals ? vals.c : 0}|${vals ? Number(vals.s) : 0}|${votes ? votes.c : 0}|${vt}` };
  }

  /** The weekly time and video link: a manager sets it */
  r.put('/hub/ws/:key/l10/schedule', ...tool('manager'), wrap(async (req, res) => {
    const b = req.body || {};
    const day = Number(b.day);
    if (!(Number.isInteger(day) && day >= 0 && day <= 6)) return res.status(400).json({ error: 'Choose a day' });
    const time = String(b.time || '');
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return res.status(400).json({ error: 'Choose a time' });
    const link = clean(b.link, 500);
    if (link && !/^https:\/\/\S+$/.test(link)) return res.status(400).json({ error: 'The video link should start with https://' });
    const schedule = { day, time, minutes: Math.max(30, Math.min(180, Number(b.minutes) || 90)), link };
    // The weekly L10 gets one standing Google Meet, on the Symbiz meetings calendar, the team invited.
    // A new day or time moves it; a link pasted in by hand replaces it.
    const before = await scheduleOf(req.params.key);
    const ours = before.gcalId && before.link && (!link || link === before.link);
    const same = ours && before.day === day && before.time === time && before.minutes === schedule.minutes;
    let warning;
    if (same) { schedule.link = before.link; schedule.gcalId = before.gcalId; }
    else {
      if (before.gcalId) await gmeet.remove(before.gcalId).catch(e => console.error('[l10] Google Meet remove:', e.message));
      if ((!link || ours) && b.makeMeet !== false) {
        try {
          const people = await peopleIn(req.params.key);
          const made = await gmeet.create({ title: `${byKey[req.params.key] ? byKey[req.params.key].name + ' ' : ''}L10`, weekly: { day, time },
            minutes: schedule.minutes, guests: people.length <= 40 ? people.map(p => p.email) : [] });
          if (made) { schedule.link = made.link; schedule.gcalId = made.id; }
        } catch (e) {
          console.error('[l10] Google Meet:', e.message);
          warning = `Saved, but Google Meet did not make a link (${e.message}). Paste one in, or try again later.`;
        }
      }
    }
    await require('../db').q.setSetting(`l10:${req.params.key}`, JSON.stringify(schedule));
    await audit(req.user.id, 'hub.l10.schedule', { ws: req.params.key, ...schedule }, req.ip);
    res.json({ ...schedule, warning });
  }));

  /** The team's agenda: which sections, in what order, for how long */
  r.put('/hub/ws/:key/l10/agenda', ...tool('manager'), wrap(async (req, res) => {
    const list = cleanAgenda(req.body && req.body.sections);
    if (!list || list.filter(a => a.on).length < 2) return res.status(400).json({ error: 'Keep at least one section before Conclude' });
    await require('../db').q.setSetting(`l10agenda:${req.params.key}`, JSON.stringify(list));
    await audit(req.user.id, 'hub.l10.agenda', { ws: req.params.key, sections: list.filter(a => a.on).map(a => a.label) }, req.ip);
    res.json({ agenda: list });
  }));

  /** Clear everyone's issue votes, for a fresh round */
  r.post('/hub/ws/:key/l10/votes/clear', ...tool('manager'), wrap(async (req, res) => {
    await query(`UPDATE hub_items SET votes = NULL WHERE org_id = $1 AND ws = $2 AND kind = 'issue'`, [ORG, req.params.key]);
    await query(`DELETE FROM hub_marks WHERE ws = $1 AND kind = 'vote'`, [req.params.key]);
    res.json({ ok: true });
  }));

  /** Start this week's L10. If someone already started it, you join that one instead of starting a second. */
  r.post('/hub/ws/:key/l10/start', ...tool('member'), wrap(async (req, res) => {
    const key = req.params.key;
    const runningNow = () => one(`SELECT * FROM hub_meetings WHERE org_id = $1 AND ws = $2 AND kind = 'l10' AND started_at IS NOT NULL AND ended_at IS NULL AND removed_at IS NULL
      ORDER BY id LIMIT 1`, [ORG, key]);
    const join = async m => {
      await adopt('here', m, key);
      await mark('here', m.id, req.user.id, key);
      return meetingOut1(await one('SELECT * FROM hub_meetings WHERE id = $1', [m.id]) || m);
    };
    const running = await runningNow();
    if (running) return res.json(await join(running));
    const s = await scheduleOf(key);
    const agenda = (await agendaOf(key)).filter(a => a.on).map(({ on, ...a }) => a);
    const now = new Date().toISOString();
    const [row] = await query(`INSERT INTO hub_meetings (org_id, ws, kind, title, starts_at, minutes, link, started_at, step, attendees, created_by, times, agenda, presenter)
      VALUES ($1,$2,'l10','L10 meeting',$3,$4,$5,$3,0,$6,$7,$8,$9,$7) RETURNING *`, [ORG, key, now, agenda.reduce((t, a) => t + a.minutes, 0), s.link || null,
      null, req.user.id, JSON.stringify({ s: {}, at: now, p: 0 }), JSON.stringify(agenda)]);
    // Two people pressed Start at the same moment: the first one made stays, the other joins it
    const first = await runningNow();
    if (first && first.id !== row.id) {
      await query('DELETE FROM hub_meetings WHERE id = $1', [row.id]);
      return res.json(await join(first));
    }
    await mark('here', row.id, req.user.id, key);
    const people = await peopleIn(key);
    if (people.length <= 40) {
      await notify(people.map(p => p.userId), { ws: key, by: req.user.id, link: linkFor(key, 'l10'),
        text: `${req.user.name} started the ${byKey[key].name} L10. Join now.` });
    }
    await audit(req.user.id, 'hub.l10.start', { ws: key, id: row.id }, req.ip);
    res.status(201).json(await meetingOut1(row));
  }));

  /** "I'm here": anyone in the workspace marks themselves present */
  r.post('/hub/ws/:key/meetings/:id/here', ...tool('viewer'), wrap(async (req, res) => {
    const m = await one('SELECT * FROM hub_meetings WHERE id = $1 AND org_id = $2 AND ws = $3 AND removed_at IS NULL', [Number(req.params.id) || 0, ORG, req.params.key]);
    if (!m) return res.status(404).json({ error: 'Not found' });
    if (m.ended_at) return res.status(400).json({ error: 'That meeting has ended' });
    await adopt('here', m, req.params.key);
    if (req.body && req.body.away) await unmark('here', m.id, req.user.id);
    else await mark('here', m.id, req.user.id, req.params.key);
    res.json(await meetingOut1({ ...m, attendees: null }));
  }));

  /** Shared meeting notes: anyone in the meeting writes in them */
  r.put('/hub/ws/:key/meetings/:id/notes', ...tool('member'), wrap(async (req, res) => {
    const m = await one('SELECT * FROM hub_meetings WHERE id = $1 AND org_id = $2 AND ws = $3 AND removed_at IS NULL', [Number(req.params.id) || 0, ORG, req.params.key]);
    if (!m) return res.status(404).json({ error: 'Not found' });
    if (m.ended_at) return res.status(400).json({ error: 'That meeting has ended' });
    const text = String((req.body && req.body.text) || '').replace(/\r/g, '').slice(0, 20000);
    // base: the notes this person started from. Someone else saved since? Both sets of words are kept.
    const base = req.body && typeof req.body.base === 'string' ? req.body.base.replace(/\r/g, '') : null;
    const { row } = await swap('hub_meetings', 'shared_notes', m.id, was => {
      const merged = base == null ? text : mergeNotes(base, text, was || '').slice(0, 20000);
      return { value: merged.trim() ? merged : null };
    });
    res.json(await meetingOut1(row || m));
  }));

  /** A vote for an issue to take first. Each person has three, across the open issues. */
  r.post('/hub/ws/:key/items/:id/vote', ...tool('member'), wrap(async (req, res) => {
    const key = req.params.key;
    const i = await one('SELECT * FROM hub_items WHERE id = $1 AND org_id = $2 AND ws = $3', [Number(req.params.id) || 0, ORG, key]);
    if (!i || i.kind !== 'issue') return res.status(404).json({ error: 'Not found' });
    if (i.done_at) return res.status(400).json({ error: 'That issue is closed' });
    const on = !(req.body && req.body.on === false);
    const me = req.user.id;
    // Votes from before hub_marks are moved over first, so the count below sees them
    for (const old of await query(`SELECT id, votes FROM hub_items WHERE org_id = $1 AND ws = $2 AND kind = 'issue' AND votes IS NOT NULL`, [ORG, key])) await adopt('vote', old, key);
    const used = async () => (await one(`SELECT COUNT(*)::int AS c FROM hub_marks k JOIN hub_items i ON i.id = k.ref_id
      WHERE k.kind = 'vote' AND k.user_id = $1 AND i.org_id = $2 AND i.ws = $3 AND i.kind = 'issue' AND i.done_at IS NULL`, [me, ORG, key])).c;
    const full = { error: `You have used your ${VOTES_EACH} votes. Take one back first.` };
    if (on) {
      const mine = await one("SELECT 1 AS y FROM hub_marks WHERE kind = 'vote' AND ref_id = $1 AND user_id = $2", [i.id, me]);
      if (!mine) {
        if ((await used()) >= VOTES_EACH) return res.status(400).json(full);
        await mark('vote', i.id, me, key);
        // Quick clicks on several issues at once can all pass the check above: the one over the limit is taken back
        if ((await used()) > VOTES_EACH) { await unmark('vote', i.id, me); return res.status(400).json(full); }
      }
    } else await unmark('vote', i.id, me);
    res.json(await itemOut1({ ...i, votes: null }));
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
    b.notes = b.notes == null ? '' : String(b.notes).trim().slice(0, 4000);
    const [row] = await query(`INSERT INTO hub_items (org_id, ws, kind, title, notes, owner_id, due, status, priority, created_by, term, recur, milestones)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
    [ORG, key, kind, title, b.notes || null, ownerId, due, kind === 'rock' ? 'on' : null,
      kind === 'issue' && [1, 2, 3].includes(Number(b.priority)) ? Number(b.priority) : null, req.user.id,
      kind === 'issue' && b.term === 'long' ? 'long' : null,
      kind === 'todo' && RECUR.includes(b.recur) ? b.recur : null,
      kind === 'rock' && Array.isArray(b.milestones) && b.milestones.length ? JSON.stringify(cleanMilestones(b.milestones)) : null]);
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
    const next = { title: i.title, notes: i.notes, owner_id: i.owner_id, due: dayOf(i.due), status: i.status, priority: i.priority, done_at: i.done_at, kind: i.kind,
      rank: i.rank == null ? null : Number(i.rank), term: i.term || null, recur: i.recur || null, milestones: i.milestones || null };
    if (b.recur !== undefined) {
      if (i.kind !== 'todo') return res.status(400).json({ error: 'Only a to-do repeats' });
      next.recur = RECUR.includes(b.recur) ? b.recur : null;
    }
    if (b.milestones !== undefined) {
      if (i.kind !== 'rock') return res.status(400).json({ error: 'Only a rock has milestones' });
      const ms = cleanMilestones(b.milestones);
      next.milestones = ms.length ? JSON.stringify(ms) : null;
    }
    if (b.title !== undefined) { next.title = clean(b.title, 300); if (!next.title) return res.status(400).json({ error: 'Write what it is' }); }
    if (b.notes !== undefined) next.notes = String(b.notes == null ? '' : b.notes).trim().slice(0, 4000) || null;
    if (b.ownerId !== undefined) {
      if (!(await inWs(key, String(b.ownerId)))) return res.status(400).json({ error: 'That person is not in this workspace' });
      next.owner_id = String(b.ownerId);
    }
    if (b.due !== undefined) next.due = isoDay(b.due);
    if (b.status !== undefined) {
      if (i.kind !== 'rock' || !ROCK_STATUS.includes(b.status)) return res.status(400).json({ error: 'A rock is on track, off track, done or dropped' });
      next.status = b.status; next.done_at = ['done', 'dropped'].includes(b.status) ? (i.done_at || new Date()) : null;
    }
    if (b.priority !== undefined) next.priority = [1, 2, 3].includes(Number(b.priority)) ? Number(b.priority) : null;
    if (b.done !== undefined) next.done_at = b.done ? (i.done_at || new Date()) : null;
    if (b.term !== undefined) next.term = b.term === 'long' ? 'long' : null;
    if (b.rank !== undefined) {
      const n = b.rank == null || b.rank === '' ? null : Number(b.rank);
      if (n != null && ![1, 2, 3].includes(n)) return res.status(400).json({ error: 'The top three are 1, 2 and 3' });
      next.rank = n;
    }
    if (next.done_at || next.term === 'long') next.rank = null;   // only open, this-week issues are in the top three
    if (b.kind !== undefined) {   // an issue solved by making a to-do, or a headline dropped down to an issue
      if (!KINDS.includes(b.kind) || b.kind === 'rock' || i.kind === 'rock') return res.status(400).json({ error: 'That cannot be moved there' });
      next.kind = b.kind;
      if (b.kind !== 'issue') { next.rank = null; next.term = null; }
    }
    // Each place in the top three holds one issue: whoever had it moves off
    if (next.rank != null && next.rank !== i.rank) await query('UPDATE hub_items SET rank = NULL WHERE org_id = $1 AND ws = $2 AND rank = $3 AND id <> $4', [ORG, key, next.rank, i.id]);
    if (next.kind !== 'todo') next.recur = null;
    // A repeating to-do, done: the next one is made, due a week or a month on, and carries the repeat
    let spawned = null;
    // Ticked twice at once (two tabs, two people): only the first tick makes the next one
    if (i.kind === 'todo' && next.kind === 'todo' && next.recur && next.done_at && !i.done_at) {
      if ((await query('UPDATE hub_items SET done_at = $2 WHERE id = $1 AND done_at IS NULL RETURNING id', [i.id, next.done_at])).length) {
        [spawned] = await query(`INSERT INTO hub_items (org_id, ws, kind, title, notes, owner_id, due, created_by, recur) VALUES ($1,$2,'todo',$3,$4,$5,$6,$7,$8) RETURNING *`,
          [ORG, key, next.title, next.notes, next.owner_id, nextDue(next.due, next.recur), req.user.id, next.recur]);
      }
      next.recur = null;   // the repeat moves on to the new one either way
    }
    const [row] = await query(`UPDATE hub_items SET title=$2, notes=$3, owner_id=$4, due=$5, status=$6, priority=$7, done_at=$8, kind=$9, rank=$10, term=$11,
      recur=$12, milestones=$13, updated_at=now() WHERE id = $1 RETURNING *`, [i.id, next.title, next.notes, next.owner_id, next.due, next.status,
      next.priority, next.done_at, next.kind, next.rank, next.term, next.recur, next.milestones]);
    // A closed issue, or one moved to a to-do, gives its votes back
    if (i.kind === 'issue' && (next.done_at || next.kind !== 'issue')) {
      await query('UPDATE hub_items SET votes = NULL WHERE id = $1', [i.id]);
      await query("DELETE FROM hub_marks WHERE kind = 'vote' AND ref_id = $1", [i.id]);
    }
    if (next.owner_id !== i.owner_id) {
      await notify([next.owner_id], { ws: key, by: req.user.id, link: linkFor(key, 'l10'),
        text: `${req.user.name} gave you a ${row.kind === 'todo' ? 'to-do' : row.kind} in ${byKey[key].name}: ${row.title}` });
    }
    res.json({ ...(await itemOut1({ ...row, votes: null })), next: spawned ? itemOut(spawned) : undefined });
  }));

  /** Cascading message: a headline sent on to other departments, which read it in their next L10 */
  r.post('/hub/ws/:key/items/:id/cascade', ...tool('manager'), wrap(async (req, res) => {
    const key = req.params.key;
    const i = await one('SELECT * FROM hub_items WHERE id = $1 AND org_id = $2 AND ws = $3', [Number(req.params.id) || 0, ORG, key]);
    if (!i) return res.status(404).json({ error: 'Not found' });
    if (i.kind !== 'headline') return res.status(400).json({ error: 'Only a headline is passed on to other teams' });
    const to = [...new Set(Array.isArray(req.body && req.body.to) ? req.body.to.map(String) : [])].filter(w => TOOL_SPACES.includes(w) && w !== key);
    if (!to.length) return res.status(400).json({ error: 'Choose the teams to tell' });
    for (const w of to) {
      await query(`INSERT INTO hub_items (org_id, ws, kind, title, notes, owner_id, created_by) VALUES ($1,$2,'headline',$3,$4,NULL,$5)`,
        [ORG, w, i.title, `From ${byKey[key].name}, passed on by ${req.user.name}${i.notes ? '\n' + i.notes : ''}`, req.user.id]);
      const people = await peopleIn(w);
      if (people.length <= 40) await notify(people.map(p => p.userId), { ws: w, by: req.user.id, link: linkFor(w, 'l10'),
        text: `${byKey[key].name} passed on a message to ${byKey[w].name}: ${i.title}` });
    }
    await audit(req.user.id, 'hub.item.cascade', { ws: key, id: i.id, to }, req.ip);
    res.json({ ok: true, to });
  }));

  r.delete('/hub/ws/:key/items/:id', ...tool('member'), wrap(async (req, res) => {
    const i = await one('SELECT * FROM hub_items WHERE id = $1 AND org_id = $2 AND ws = $3', [Number(req.params.id) || 0, ORG, req.params.key]);
    if (!i) return res.status(404).json({ error: 'Not found' });
    if (!atLeast(req, 'manager') && i.created_by !== req.user.id) return res.status(403).json({ error: 'Only whoever added it or a manager can remove it' });
    await query('DELETE FROM hub_items WHERE id = $1', [i.id]);
    await query("DELETE FROM hub_marks WHERE kind = 'vote' AND ref_id = $1", [i.id]);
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
    if (b.source && !SOURCES[b.source]) return res.status(400).json({ error: 'Choose where the number comes from' });
    const [row] = await query(`INSERT INTO hub_measures (org_id, ws, name, owner_id, goal, dir, sort, source, rollup) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [ORG, key, name, b.ownerId || null, b.goal === '' || b.goal == null ? null : Number(b.goal), b.dir === 'max' ? 'max' : 'min', Number(max.s) + 1, b.source || null,
        ['sum', 'avg'].includes(b.rollup) ? b.rollup : null]);
    res.status(201).json(measureOut(row));
  }));

  r.put('/hub/ws/:key/measures/:id', ...tool('manager'), wrap(async (req, res) => {
    const key = req.params.key, b = req.body || {};
    const m = await one('SELECT * FROM hub_measures WHERE id = $1 AND org_id = $2 AND ws = $3', [Number(req.params.id) || 0, ORG, key]);
    if (!m) return res.status(404).json({ error: 'Not found' });
    if (b.ownerId !== undefined && !(await inWs(key, b.ownerId))) return res.status(400).json({ error: 'That person is not in this workspace' });
    const name = b.name !== undefined ? clean(b.name, 120) : m.name;
    if (!name) return res.status(400).json({ error: 'Name the measurable' });
    if (b.source && !SOURCES[b.source]) return res.status(400).json({ error: 'Choose where the number comes from' });
    if (b.rollup !== undefined && !['sum', 'avg'].includes(b.rollup)) return res.status(400).json({ error: 'A month adds up as a total or an average' });
    if (b.rollup !== undefined) await query('UPDATE hub_measures SET rollup = $2 WHERE id = $1', [m.id, b.rollup]);
    await query('UPDATE hub_measures SET name=$2, owner_id=$3, goal=$4, dir=$5, active=$6, sort=$7, source=$8 WHERE id=$1', [m.id, name,
      b.ownerId !== undefined ? (b.ownerId || null) : m.owner_id,
      b.goal !== undefined ? (b.goal === '' || b.goal == null ? null : Number(b.goal)) : m.goal,
      b.dir !== undefined ? (b.dir === 'max' ? 'max' : 'min') : m.dir,
      b.active !== undefined ? !!b.active : m.active,
      b.sort !== undefined ? Number(b.sort) || 0 : m.sort,
      b.source !== undefined ? (b.source || null) : m.source]);
    res.json({ ok: true });
  }));

  /** A week's number: the measurable's owner or a manager */
  r.put('/hub/ws/:key/measures/:id/values', ...tool('member'), wrap(async (req, res) => {
    const key = req.params.key, b = req.body || {};
    const m = await one('SELECT * FROM hub_measures WHERE id = $1 AND org_id = $2 AND ws = $3', [Number(req.params.id) || 0, ORG, key]);
    if (!m) return res.status(404).json({ error: 'Not found' });
    if (m.source) return res.status(400).json({ error: 'This number fills itself in from the hub' });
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
    const rows = await query(`SELECT * FROM hub_meetings WHERE org_id = $1 AND ws = $2 AND starts_at >= $3 AND starts_at < $4 AND removed_at IS NULL
      ORDER BY starts_at`, [ORG, req.params.key, from + 'T00:00:00Z', nextDay(to) + 'T05:00:00Z']);
    res.json({ meetings: await meetingsOut(rows), canEdit: atLeast(req, 'member'), meet: await gmeet.connected() });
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
    let [row] = await query(`INSERT INTO hub_meetings (org_id, ws, kind, title, starts_at, minutes, link, notes, created_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
    [ORG, key, b.kind === 'l10' ? 'l10' : 'meeting', title, startsAt.toISOString(), minutes, link || null, clean(b.notes, 4000) || null, req.user.id]);
    const people = await peopleIn(key);
    // No link given: Google Meet makes one, on the Symbiz meetings calendar, with the team invited
    let warning;
    if (!link && b.makeMeet !== false) {
      try {
        const guests = b.invite !== false && people.length <= 40 ? people.map(p => p.email) : [];
        const made = await gmeet.create({ title, startsAt, minutes, notes: clean(b.notes, 4000), guests });
        if (made) [row] = await query('UPDATE hub_meetings SET link = $2, gcal_id = $3 WHERE id = $1 RETURNING *', [row.id, made.link, made.id]);
      } catch (e) {
        console.error('[meetings] Google Meet:', e.message);
        warning = `The meeting is saved, but Google Meet did not make a link (${e.message}). Paste one in, or try again later.`;
      }
    }
    if (b.invite !== false && people.length <= 40) {
      const when = startsAt.toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
      await notify(people.map(p => p.userId), { ws: key, by: req.user.id, link: linkFor(key, 'meetings'), text: `${req.user.name} set up "${title}", ${when}` });
    }
    await audit(req.user.id, 'hub.meeting.add', { ws: key, id: row.id }, req.ip);
    res.status(201).json({ ...meetingOut(row), warning });
  }));

  r.put('/hub/ws/:key/meetings/:id', ...tool('member'), wrap(async (req, res) => {
    const key = req.params.key, b = req.body || {};
    const m = await one('SELECT * FROM hub_meetings WHERE id = $1 AND org_id = $2 AND ws = $3 AND removed_at IS NULL', [Number(req.params.id) || 0, ORG, key]);
    if (!m) return res.status(404).json({ error: 'Not found' });
    const onlyRating = m.kind === 'l10' && Object.keys(b).length > 0 && Object.keys(b).every(k => k === 'rating');
    // The presenter runs the meeting: moves the agenda, pauses it, hands over to someone else
    const presenting = m.kind === 'l10' && (m.presenter || m.created_by) === req.user.id
      && Object.keys(b).length > 0 && Object.keys(b).every(k => ['step', 'pause', 'resume', 'presenter', 'notes', 'rating'].includes(k));
    if (m.ended_at && (b.step !== undefined || b.end || b.rating !== undefined || b.pause || b.resume || b.presenter !== undefined)) return res.status(400).json({ error: 'That meeting has ended' });
    if (!atLeast(req, 'manager') && m.created_by !== req.user.id && !onlyRating && !presenting) {
      return res.status(403).json({ error: 'Only whoever is running it or a manager can change it' });
    }
    let presenter = m.presenter || m.created_by || null;
    if (b.presenter !== undefined) {
      if (!b.presenter || !(await inWs(key, String(b.presenter)))) return res.status(400).json({ error: 'That person is not in this workspace' });
      presenter = String(b.presenter);
    }
    let pausedAt = m.paused_at || null;
    if (b.step !== undefined && pausedAt) return res.status(400).json({ error: 'The meeting is paused. Resume it first.' });
    const set = { title: m.title, starts_at: m.starts_at, minutes: m.minutes, link: m.link, notes: m.notes, started_at: m.started_at, ended_at: m.ended_at,
 };
    if (b.title !== undefined) { set.title = clean(b.title, 160); if (!set.title) return res.status(400).json({ error: 'Give the meeting a name' }); }
    if (b.startsAt !== undefined) { const d = new Date(b.startsAt); if (Number.isNaN(+d)) return res.status(400).json({ error: 'Choose a day and time' }); set.starts_at = d.toISOString(); }
    if (b.minutes !== undefined) set.minutes = Math.max(5, Math.min(480, Number(b.minutes) || 60));
    if (b.link !== undefined) {
      const link = clean(b.link, 500);
      if (link && !/^https:\/\/\S+$/.test(link)) return res.status(400).json({ error: 'The meeting link should start with https://' });
      set.link = link || null;
    }
    if (b.notes !== undefined) set.notes = String(b.notes == null ? '' : b.notes).trim().slice(0, 8000) || null;
    let step = Number(m.step) || 0;
    let times = m.times || null;
    if (b.step !== undefined) {
      const n = Number(b.step);
      if (!(Number.isInteger(n) && n >= 0 && n < agendaOfMeeting(m).length)) return res.status(400).json({ error: 'No such step' });
      if (n !== step && m.started_at && !m.ended_at) times = JSON.stringify(addStepTime(m));
      step = n;
    }
    // Paused: the clock stops (time on the step is kept) until someone resumes, today or another day
    if (b.pause && m.started_at && !m.ended_at && !pausedAt) { times = JSON.stringify(addStepTime({ ...m, times })); pausedAt = new Date().toISOString(); }
    const resuming = (b.resume || b.end) && pausedAt;
    if (resuming) {
      const t = timesOf({ ...m, times });
      t.p += Math.max(0, Math.round((Date.now() - +new Date(pausedAt)) / 1000));
      t.at = new Date().toISOString();
      times = JSON.stringify(t); pausedAt = null;
    }
    if (b.end && m.started_at && !m.ended_at && !resuming) times = JSON.stringify(addStepTime({ ...m, times }));
    if (b.start) set.started_at = m.started_at || new Date().toISOString();
    if (b.end) { if (!set.started_at) return res.status(400).json({ error: 'Start the meeting first' }); set.ended_at = new Date().toISOString(); }
    if (b.rating !== undefined) {
      const n = Number(b.rating);
      if (!(n >= 1 && n <= 10)) return res.status(400).json({ error: 'Rate it from 1 to 10' });
      // Everyone rates at the end at once: each rating is its own row
      await adopt('rate', m, key);
      await mark('rate', m.id, req.user.id, key, Math.round(n));
    }
    const ending = b.end && !m.ended_at && m.kind === 'l10';
    let [row] = onlyRating ? [await one('SELECT * FROM hub_meetings WHERE id = $1', [m.id])]
      : await query(`UPDATE hub_meetings SET title=$2, starts_at=$3, minutes=$4, link=$5, notes=$6, started_at=$7, ended_at=$8, step=$9, times=$10,
      presenter=$11, paused_at=$12 WHERE id = $1 RETURNING *`, [m.id, set.title, set.starts_at, set.minutes, set.link, set.notes, set.started_at, set.ended_at,
        step, times, presenter, pausedAt]);
    // Moved or renamed: the Google Calendar event follows, if the hub made one
    if (!onlyRating && m.gcal_id && (set.title !== m.title || +new Date(set.starts_at) !== +new Date(m.starts_at) || set.minutes !== Number(m.minutes))) {
      await gmeet.update(m.gcal_id, { title: set.title, startsAt: set.starts_at, minutes: set.minutes, notes: set.notes })
        .catch(e => console.error('[meetings] Google Meet update:', e.message));
    }
    if (b.presenter !== undefined && presenter !== (m.presenter || m.created_by) && presenter !== req.user.id) {
      await notify([presenter], { ws: key, by: req.user.id, link: linkFor(key, 'l10'), text: `${req.user.name} handed the ${byKey[key].name} L10 over to you. You move the agenda now.` });
    }
    let emailed = 0;
    if (ending) {
      // Keep what happened with the meeting, tell the team, and email it to whoever was there when asked
      const summary = await recapOf(row, key);
      [row] = await query('UPDATE hub_meetings SET summary = $2 WHERE id = $1 RETURNING *', [m.id, JSON.stringify(summary)]);
      const people = await peopleIn(key);
      const nameOf = id => (people.find(p => p.userId === id) || {}).name || '';
      const bits = [`${summary.todos.length} new to-do${summary.todos.length === 1 ? '' : 's'}`, `${summary.solved.length} issue${summary.solved.length === 1 ? '' : 's'} solved`];
      if (summary.rating != null) bits.push(`rated ${summary.rating}`);
      if (people.length <= 40) {
        await notify(people.map(p => p.userId), { ws: key, by: req.user.id, link: linkFor(key, 'l10'),
          text: `${byKey[key].name} L10 recap: ${bits.join(', ')}` });
      }
      if (b.email && summary.attendees.length) {
        const users = await query(`SELECT id, email FROM users WHERE id IN (${placeholders(summary.attendees.length, 1)})`, summary.attendees);
        const site = require('../config').appUrl || '';
        const html = recapEmail(byKey[key].name, summary, nameOf, site ? `${site}/hub/${key}/l10` : '');
        for (const u of users) {
          if (!u.email) continue;
          const r2 = await require('../reminders').queueEmail(u.email, `${byKey[key].name} L10 recap`, html, { userId: u.id, kind: 'l10-recap' }).catch(() => null);
          if (r2 && r2.ok) emailed++;
        }
      }
      await audit(req.user.id, 'hub.l10.end', { ws: key, id: m.id, rating: summary.rating, emailed }, req.ip);
    }
    res.json({ ...(await meetingOut1(row)), emailed });
  }));

  r.delete('/hub/ws/:key/meetings/:id', ...tool('member'), wrap(async (req, res) => {
    const m = await one('SELECT * FROM hub_meetings WHERE id = $1 AND org_id = $2 AND ws = $3 AND removed_at IS NULL', [Number(req.params.id) || 0, ORG, req.params.key]);
    if (!m) return res.status(404).json({ error: 'Not found' });
    if (!atLeast(req, 'manager') && m.created_by !== req.user.id) return res.status(403).json({ error: 'Only whoever set it up or a manager can remove it' });
    // Hidden, not deleted: the notes, attendance and ratings stay in the database
    await query('UPDATE hub_meetings SET removed_at = now(), removed_by = $2 WHERE id = $1', [m.id, req.user.id]);
    // Off the calendar too, so nobody is left waiting in an empty Meet
    if (m.gcal_id) await gmeet.remove(m.gcal_id).catch(e => console.error('[meetings] Google Meet remove:', e.message));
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
    const said = body.toLowerCase();
    // Only look up who is in the room when someone is named: most messages name nobody
    const people = said.includes('@') ? await peopleIn(key) : [];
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

  /* ── private messages: one person to another. Only the two of them can read them;
        nobody else, the owner included, is shown them. ── */
  const dmOut = m => ({ id: m.id, from: m.from_id, to: m.to_id, body: m.deleted ? '' : m.body, deleted: !!m.deleted, read: !!m.read_at, at: m.created_at,
    edited: !m.deleted && !!m.edited_at });
  const dmNotify = require('./dmnotify');
  const otherPerson = async (req, res) => {
    const id = String(req.params.userId || '');
    if (id === req.user.id) { res.status(400).json({ error: 'That is you' }); return null; }
    const u = await require('../db').q.userById(id);
    if (!u || u.active === false) { res.status(404).json({ error: 'No such person' }); return null; }
    return u;
  };

  r.get('/hub/messages/unread', auth.authRequired, wrap(async (req, res) => {
    const [row] = await query('SELECT COUNT(*)::int AS c FROM hub_dm WHERE org_id = $1 AND to_id = $2 AND read_at IS NULL AND deleted = FALSE', [ORG, req.user.id]);
    res.set('Cache-Control', 'no-store');
    res.json({ unread: row ? Number(row.c) : 0 });
  }));

  /** My conversations, newest first, with what is still unread in each */
  r.get('/hub/messages', auth.authRequired, wrap(async (req, res) => {
    const me = req.user.id;
    const rows = await query('SELECT * FROM hub_dm WHERE org_id = $1 AND (from_id = $2 OR to_id = $2) ORDER BY id DESC LIMIT 3000', [ORG, me]);
    // Only the names of the people I talk with, not the whole company, on every refresh
    const others = [...new Set(rows.map(m => (m.from_id === me ? m.to_id : m.from_id)))];
    const users = others.length ? await query(`SELECT id, name FROM users WHERE id IN (${placeholders(others.length, 1)})`, others) : [];
    const nameOf = new Map(users.map(u => [u.id, u.name]));
    const convos = new Map();
    for (const m of rows) {
      const other = m.from_id === me ? m.to_id : m.from_id;
      if (!convos.has(other)) convos.set(other, { userId: other, name: nameOf.get(other) || 'Someone', unread: 0,
        last: { body: m.deleted ? '' : String(m.body).slice(0, 160), deleted: !!m.deleted, at: m.created_at, mine: m.from_id === me } });
      if (m.to_id === me && !m.read_at && !m.deleted) convos.get(other).unread++;
    }
    res.set('Cache-Control', 'no-store');
    res.json({ myId: me, conversations: [...convos.values()] });
  }));

  /** The messages between me and one other person. Opening them marks theirs to me as read. */
  r.get('/hub/messages/with/:userId', auth.authRequired, wrap(async (req, res) => {
    const other = await otherPerson(req, res); if (!other) return;
    const me = req.user.id, after = Number(req.query.after) || 0;
    const pair = 'org_id = $1 AND ((from_id = $2 AND to_id = $3) OR (from_id = $3 AND to_id = $2))';
    const rows = after
      ? await query(`SELECT * FROM hub_dm WHERE ${pair} AND id > $4 ORDER BY id LIMIT 200`, [ORG, me, other.id, after])
      : (await query(`SELECT * FROM hub_dm WHERE ${pair} ORDER BY id DESC LIMIT 200`, [ORG, me, other.id])).reverse();
    await query('UPDATE hub_dm SET read_at = now() WHERE org_id = $1 AND to_id = $2 AND from_id = $3 AND read_at IS NULL', [ORG, me, other.id]);
    await dmNotify.onRead(me, other.id).catch(() => {});
    res.set('Cache-Control', 'no-store');
    res.json({ myId: me, other: { userId: other.id, name: other.name }, messages: rows.map(dmOut) });
  }));

  r.post('/hub/messages/with/:userId', auth.authRequired, wrap(async (req, res) => {
    const other = await otherPerson(req, res); if (!other) return;
    const body = String(req.body?.body || '').trim().slice(0, 4000);
    if (!body) return res.status(400).json({ error: 'Write a message' });
    const [row] = await query('INSERT INTO hub_dm (org_id, from_id, to_id, body) VALUES ($1,$2,$3,$4) RETURNING *', [ORG, req.user.id, other.id, body]);
    // The bell and their phone. A failure there never loses the message itself.
    const me = await require('../db').q.userById(req.user.id).catch(() => null);
    await dmNotify.onNewMessage(row, (me && me.name) || 'Someone').catch(e => console.error('[dm notify]', e.message));
    res.status(201).json(dmOut(row));
  }));

  /** Change the words of a message I sent */
  r.put('/hub/messages/:id', auth.authRequired, wrap(async (req, res) => {
    const m = await one('SELECT * FROM hub_dm WHERE id = $1 AND org_id = $2', [Number(req.params.id) || 0, ORG]);
    if (!m || (m.from_id !== req.user.id && m.to_id !== req.user.id)) return res.status(404).json({ error: 'Not found' });
    if (m.from_id !== req.user.id) return res.status(403).json({ error: 'You can only change your own messages' });
    if (m.deleted) return res.status(400).json({ error: 'That message was removed' });
    const body = String(req.body?.body || '').trim().slice(0, 4000);
    if (!body) return res.status(400).json({ error: 'Write a message, or remove it instead' });
    // The words it said before are kept, so an edit never loses anything
    if (body !== m.body) await query('INSERT INTO hub_dm_edits (dm_id, body, edited_by) VALUES ($1, $2, $3)', [m.id, m.body, req.user.id]);
    const [row] = await query('UPDATE hub_dm SET body = $2, edited_at = now() WHERE id = $1 RETURNING *', [m.id, body]);
    res.json(dmOut(row));
  }));

  /* ── phone notifications for private messages (Web Push) ── */
  r.get('/hub/push', auth.authRequired, wrap(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ publicKey: await dmNotify.publicKey(), devices: await dmNotify.devices(req.user.id) });
  }));
  r.post('/hub/push', auth.authRequired, wrap(async (req, res) => {
    await dmNotify.subscribe(req.user.id, req.body && req.body.subscription);
    res.json({ ok: true, devices: await dmNotify.devices(req.user.id) });
  }));
  r.delete('/hub/push', auth.authRequired, wrap(async (req, res) => {
    await dmNotify.unsubscribe(req.user.id, req.body && req.body.endpoint);
    res.json({ ok: true, devices: await dmNotify.devices(req.user.id) });
  }));
  r.post('/hub/push/test', auth.authRequired, wrap(async (req, res) => {
    const sent = await dmNotify.pushTo(req.user.id, { title: 'Symbiz Hub', body: 'Phone notifications are on. Private messages will show up here.', url: '/hub/messages', tag: 'dm-test' });
    res.json({ sent });
  }));

  r.delete('/hub/messages/:id', auth.authRequired, wrap(async (req, res) => {
    const m = await one('SELECT * FROM hub_dm WHERE id = $1 AND org_id = $2', [Number(req.params.id) || 0, ORG]);
    if (!m || (m.from_id !== req.user.id && m.to_id !== req.user.id)) return res.status(404).json({ error: 'Not found' });
    if (m.from_id !== req.user.id) return res.status(403).json({ error: 'You can only remove your own messages' });
    await query('UPDATE hub_dm SET deleted = TRUE WHERE id = $1', [m.id]);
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

  /** Google Meet for hub meetings: the script for the meetings account, and whether it is connected */
  r.get('/hub/leadership/meet', ...lead('admin'), wrap(async (req, res) => {
    const s = await gmeet.state();
    res.json({ connected: !!(s && s.url), email: (s && s.email) || '', since: (s && s.at) || null, script: await gmeet.scriptSource(), manifest: gmeet.MANIFEST, reads: ((s && s.version) || 1) >= 2 });
  }));
  r.put('/hub/leadership/meet', ...lead('admin'), wrap(async (req, res) => {
    try {
      const out = await gmeet.connect(req.body && req.body.url);
      await audit(req.user.id, 'hub.meet.connect', { email: out.email }, req.ip);
      res.json({ ok: true, email: out.email });
    } catch (e) { res.status(400).json({ error: e.message }); }
  }));
  r.delete('/hub/leadership/meet', ...lead('admin'), wrap(async (req, res) => {
    await gmeet.disconnect();
    await audit(req.user.id, 'hub.meet.disconnect', {}, req.ip);
    res.json({ ok: true });
  }));

  /** Every department's numbers on one page */
  r.get('/hub/leadership/overview', ...lead('viewer'), wrap(async (req, res) => {
    const sales = require('./sales');
    const settle = p => p.then(v => v, e => ({ error: e.message }));
    const wk = mondayOf();
    const [leads, ringsData, conv, calls, handoffs, l10] = await Promise.all([
      settle(sales.activeLeads()), settle(sales.membersAndRings()), settle(sales.conversions()),
      settle(query(`SELECT COUNT(*)::int AS c FROM sales_calls WHERE org_id = $1 AND called_at >= $2 AND kind = 'Phone call'`, [ORG, wk + 'T05:00:00Z'])),
      settle(query(`SELECT status, COUNT(*)::int AS c FROM sales_handoffs WHERE org_id = $1 GROUP BY status`, [ORG])),
      settle(query('SELECT ws, kind, status, done_at, due FROM hub_items WHERE org_id = $1', [ORG])),
    ]);
    const month0 = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }).slice(0, 8) + '01';
    const n = r => (Array.isArray(r) && r[0] ? r[0].c : null);
    const [team, callsMonth, touched, kept, timeWaiting, expWaiting, visits, logins, meetingsWeek, l10Rated, faults] = await Promise.all([
      settle(sales.team()),
      settle(query('SELECT COUNT(*)::int AS c FROM sales_calls WHERE org_id = $1 AND called_at >= $2', [ORG, month0 + 'T05:00:00Z'])),
      settle(query(`SELECT DISTINCT lead_id FROM sales_calls WHERE org_id = $1 AND called_at > now() - interval '30 days'`, [ORG])),
      settle(one(`SELECT body, at FROM zoho_cache WHERE key = 'keep:retention'`)),
      settle(query(`SELECT COUNT(*)::int AS c FROM time_entries WHERE status = 'Submitted'`)),
      settle(query(`SELECT COUNT(*)::int AS c FROM expenses WHERE status = 'Submitted'`)),
      settle(query(`SELECT COUNT(*)::int AS c FROM visit_plans WHERE visit_date >= CURRENT_DATE AND visit_date < CURRENT_DATE + 30`)),
      settle(one(`SELECT COUNT(*) FILTER (WHERE last_login_at > now() - interval '7 days')::int AS week, COUNT(*)::int AS total FROM users WHERE active IS NOT FALSE`)),
      settle(query(`SELECT COUNT(*)::int AS c FROM hub_meetings WHERE org_id = $1 AND removed_at IS NULL AND starts_at >= $2 AND starts_at < $3`, [ORG, wk + 'T05:00:00Z', new Date(Date.parse(wk + 'T12:00:00Z') + 7 * 86400e3).toISOString().slice(0, 10) + 'T05:00:00Z'])),
      settle(query(`SELECT ws, summary FROM hub_meetings WHERE org_id = $1 AND kind = 'l10' AND removed_at IS NULL AND ended_at > now() - interval '28 days'`, [ORG])),
      settle(require('../errorlog').summary(7)),
    ]);
    const quota = Number(await require('../db').setting('salesCallQuota', '5')) || 5;
    let ret = null;
    try { if (kept && kept.body) { const b = JSON.parse(kept.body); ret = { rate: b.retention, joined: b.joined, left: b.left, attrition26: b.rolling26 ? b.rolling26.rate : null, at: kept.at }; } } catch (_) { ret = null; }
    const touchedSet = new Set(Array.isArray(touched) ? touched.map(x => String(x.lead_id)) : []);
    const rated = {};
    for (const m of Array.isArray(l10Rated) ? l10Rated : []) {
      let r = null; try { r = JSON.parse(m.summary || 'null')?.rating; } catch (_) { r = null; }
      if (typeof r === 'number') (rated[m.ws] = rated[m.ws] || []).push(r);
    }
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
        callsThisMonth: n(callsMonth),
        notContacted30: Array.isArray(touched) ? L.filter(l => !touchedSet.has(String(l.id))).length : null,
        joined: months.slice(-3), totals: conv && conv.totals ? conv.totals : null,
      } : { error: leads.error },
      support: R ? {
        members: R.members.length, rings: R.rings.length, ringsWithRoom: R.rings.filter(x => x.room > 0).length,
        freeSeats: R.rings.reduce((s, x) => s + x.room, 0), notInRing: R.members.filter(m => !m.rings.length).length,
        visitsNext30: n(visits), hoursWaiting: n(timeWaiting), expensesWaiting: n(expWaiting), retention: ret,
      } : { error: ringsData && ringsData.error },
      hub: { signedIn7: logins && !logins.error ? logins.week : null, accounts: logins && !logins.error ? logins.total : null,
        meetingsThisWeek: n(meetingsWeek), faults7: faults && !faults.error ? faults.total : null },
      handoffs: { open: ho.filter(h => !['In a ring', 'Not joining'].includes(h.status)).reduce((s, h) => s + h.c, 0),
        new: ho.filter(h => h.status === 'New').reduce((s, h) => s + h.c, 0),
        placed: ho.filter(h => h.status === 'In a ring').reduce((s, h) => s + h.c, 0) },
      l10: TOOL_SPACES.map(k => ({ key: k, name: byKey[k].name, ...tools[k],
        rating: rated[k] ? Math.round(10 * rated[k].reduce((s, x) => s + x, 0) / rated[k].length) / 10 : null, rated: rated[k] ? rated[k].length : 0 })),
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

  /** User activity across Rep Hub and the hub: time, pages, actions (Ashish & Jeremy, 17 Dec) */
  r.get('/hub/leadership/activity', ...lead('admin'), wrap(async (req, res) => {
    res.json(await require('../usage').report({ days: req.query.days, user: clean(req.query.user, 60) || null }));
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

/** A workspace's scorecard (its L10 measurables and their weekly numbers), for Leadership */
async function scorecardOf(key, weeks) {
  const measures = await query('SELECT * FROM hub_measures WHERE org_id = $1 AND ws = $2 AND active = TRUE ORDER BY sort, id', [ORG, key]);
  const manual = measures.filter(m => !m.source).map(m => m.id);
  const [values, auto] = await Promise.all([
    manual.length ? query(`SELECT measure_id, week, value FROM hub_measure_values WHERE week >= $1 AND measure_id IN (${placeholders(manual.length, 2)})`, [weeks[weeks.length - 1], ...manual]) : [],
    autoValues(key, measures, weeks),
  ]);
  return { measures: measures.map(measureOut),
    values: [...values.map(v => ({ measureId: v.measure_id, week: dayOf(v.week), value: num(v.value) })), ...auto] };
}

module.exports = { mount, notify, mondayOf, weeksBack, TOOL_SPACES, scorecardOf };
