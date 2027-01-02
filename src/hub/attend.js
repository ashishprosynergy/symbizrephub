'use strict';
/**
 * Who was at a rep meeting, without anyone typing it in.
 *
 *   Google Meet   after each rep meeting the meetings account's script
 *                 (src/lib/gmeet.js) says who joined and for how long. A rep on
 *                 their own Google account is counted by itself.
 *   the code      whoever runs the meeting reads out six digits; each rep types
 *                 them into My pay. It rests on the rep's own hub sign-in, not
 *                 the device, so it works for someone on a borrowed account, a
 *                 phone call, a shared screen, or Zoom.
 *   a request     missed the code: the rep says how they joined, and the office
 *                 confirms it beside Google's list.
 *
 * One person is counted once for a day, whichever way they are seen: every way
 * ends in the same entry, `meeting:<day>`. When someone joined on another rep's
 * account, that rep's own credit waits until the office says they were there too.
 * Google keeps a meeting's list for 30 days.
 */
const crypto = require('crypto');
const { q, query, one, audit, setting } = require('../db');
const access = require('../access');
const gmeet = require('../lib/gmeet');
const pay = () => require('./pay');
const U = new Proxy({}, { get: (_, k) => pay().util[k] });

const ITEM = 'rep_meeting';
const CODE_MINUTES = 90, WRONG = 5;            // wrong codes one person may try in an hour
const SETTLE = 20 * 60000;                     // a call that dropped and restarted is read once, after it is really over
const BACK = 28;                               // days a request or a reading may look back
const HOW = { account: 'On someone else\'s account', phone: 'By phone', shared: 'Sharing a screen', zoom: 'On Zoom', own: 'On their own account' };
const flat = s => String(s || '').toLowerCase().replace(/[^a-z]/g, '');
const ref = date => `meeting:${date}`;
const eastern = t => new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });

async function setup() {
  const s = U.parse(await setting('payMeet', ''), {});
  return { code: s.code || '', minMinutes: s.minMinutes || 10, day: Number.isInteger(s.day) ? s.day : null, readAt: s.readAt || null, problem: s.problem || '' };
}
const save = async change => q.setSetting('payMeet', JSON.stringify({ ...await setup(), ...change }));
const meetCode = link => (/^(?:https?:\/\/)?(?:meet\.google\.com\/)?([a-z]{3}-[a-z]{4}-[a-z]{3})(?:[/?#].*)?$/i.exec(String(link || '').trim()) || [])[1]?.toLowerCase() || '';

const entry = (userId, date) => one('SELECT * FROM pay_entries WHERE user_id = $1 AND item = $2 AND proof_ref = $3', [userId, ITEM, ref(date)]);
/** Someone who says they joined on this person's account that day */
const borrower = (userId, date) => one('SELECT * FROM pay_entries WHERE item = $1 AND proof_ref = $2 AND person_id = $3 AND user_id <> $3 LIMIT 1', [ITEM, ref(date), userId]);

/** Count someone as there. An entry that was only waiting to be confirmed is confirmed by it. */
async function credit(rep, date, { note, by = null, ip, whose, needsOk, okReason, office, approve }) {
  const mode = pay().ruleFor(rep, pay().itemBy[ITEM]).mode;
  if (mode === 'off') return 'off';
  const had = await entry(rep.userId, date);
  if (had) {
    if (had.statement_id) return 'locked';
    if (office && !approve && had.ok_reason === pay().PAST) return 'ceiling';
    if (needsOk || (had.office_note && !office)) return 'had';
    if (!had.needs_ok && !had.office_note) return 'had';
    if (had.needs_ok && had.ok_reason && !office) return 'had';        // held for a reason a person has to settle
    await query('UPDATE pay_entries SET needs_ok = FALSE, ok_reason = NULL, office_note = NULL, decided_by = $2, note = $3 WHERE id = $1 AND statement_id IS NULL',
      [had.id, office ? by : null, [had.note, note].filter(Boolean).join('. ')]);
    await audit(by, 'pay.entry.confirmed', { entry: had.id, rep: rep.userId, item: ITEM, date, note }, ip);
    await pay().reprice(rep.userId);
    return 'confirmed';
  }
  const id = await pay().addEntry(rep.userId, { item: ITEM, date, proof: 'meeting', ref: ref(date), mode, note, needsOk, okReason,
    personId: whose?.id, person: whose?.name, decidedBy: office ? by : null }, by, ip);
  return id ? 'added' : 'had';
}
/** `name` was on this person's account: what Google alone said about them waits for someone to check */
async function holdOwner(ownerId, date, name) {
  const done = await query(`UPDATE pay_entries SET needs_ok = TRUE, ok_reason = $4 WHERE user_id = $1 AND item = $2 AND proof_ref = $3
    AND statement_id IS NULL AND entered_by IS NULL AND decided_by IS NULL AND needs_ok = FALSE RETURNING id`, [ownerId, ITEM, ref(date), sharedText(name)]);
  if (done.length) await pay().reprice(ownerId);
}
const sharedText = name => `${name} says they joined on this account. Was this person there too?`;

async function people() {
  const users = new Map((await q.everyUser()).map(u => [u.id, u]));
  const reps = (await query('SELECT * FROM pay_reps WHERE active = TRUE')).map(pay().repOut)
    .filter(r => users.has(r.userId) && pay().ruleFor(r, pay().itemBy[ITEM]).mode !== 'off').map(r => ({ ...r, name: users.get(r.userId).name }));
  return reps;
}
const sameName = (reps, name) => { const hit = flat(name) ? reps.filter(r => flat(r.name) === flat(name)) : []; return hit.length === 1 ? hit[0] : null; };

/** One line for each person Google saw that day: someone who left and came back is one person */
const keyOf = p => (p.google_id ? 'g:' + p.google_id : p.ref);
function grouped(rows) {
  const by = new Map();
  for (const p of rows) {
    const k = keyOf(p), g = by.get(k) || { key: k, name: p.name || '', kind: p.kind, googleId: p.google_id || '', minutes: 0, userId: null, ignored: true };
    g.minutes += Number(p.minutes) || 0; g.userId = g.userId || p.user_id || null; g.ignored = g.ignored && !!p.ignored; by.set(k, g);
  }
  return [...by.values()];
}
const seenOn = date => query('SELECT * FROM pay_meet_people WHERE met_on = $1 ORDER BY name, ref', [date]);

/** Ask the meetings account who was there, and count everyone it can be sure of. Safe to run again. */
async function readMeet({ back = 4 } = {}) {
  const s = await setup();
  if (!s.code || !await gmeet.connected()) return null;
  const reps = await people();
  if (!reps.length) return null;
  const today = U.today(), first = reps.map(r => r.startsOn).filter(Boolean).sort()[0] || today;
  const since = [U.addDays(today, -Math.min(back, BACK)), first].sort().pop();
  const have = (await query('SELECT DISTINCT conference FROM pay_meet_people WHERE met_on >= $1', [U.addDays(since, -1)])).map(x => x.conference);
  let found;
  try { found = await gmeet.attendance([s.code], `${since}T04:00:00Z`, have); } catch (e) { await save({ problem: e.message, readAt: new Date().toISOString() }); throw e; }
  const days = new Set(), out = { meetings: 0, counted: 0, toMatch: 0 };
  for (const m of found) {
    if (!m.id || !m.end || Date.now() - new Date(m.end) < SETTLE || have.includes(m.id)) continue;
    const date = eastern(m.start);
    if (date < since || (s.day != null && new Date(date + 'T12:00:00Z').getUTCDay() !== s.day)) continue;
    // All of one call's people go in together, so a run that stops halfway reads it again next time
    const ps = (m.people || []).filter(p => p.id).slice(0, 300);
    if (!ps.length) continue;
    const v = [], holes = ps.map((p, i) => { v.push(p.id, m.id, date, ['signed', 'guest', 'phone'].includes(p.kind) ? p.kind : 'guest', p.user || null, U.clean(p.name, 120), Math.max(0, Math.round(Number(p.minutes) || 0))); return `(${[1, 2, 3, 4, 5, 6, 7].map(n => '$' + (i * 7 + n)).join(',')})`; });
    await query(`INSERT INTO pay_meet_people (ref, conference, met_on, kind, google_id, name, minutes) VALUES ${holes.join(',')} ON CONFLICT DO NOTHING`, v);
    days.add(date); out.meetings++;
  }
  const open = new Set([...days, ...(await query('SELECT DISTINCT met_on FROM pay_meet_people WHERE counted = FALSE')).map(x => U.day(x.met_on))]);
  const known = new Map((await query('SELECT * FROM pay_meet_ids')).map(x => [x.google_id, x.user_id]));
  for (const date of [...open].sort()) {
    const rows = await seenOn(date), all = grouped(rows), long = all.filter(p => p.minutes >= s.minMinutes);
    const fresh = new Set(rows.filter(p => !p.counted).map(keyOf));
    // One person alone in the room is someone trying the link, not a meeting
    if (long.length >= 2) for (const p of long.filter(x => fresh.has(x.key) && !x.userId && x.kind === 'signed')) {
      const rep = known.has(p.googleId) ? reps.find(r => r.userId === known.get(p.googleId)) : sameName(reps, p.name);
      if (!rep || (rep.startsOn && date < rep.startsOn)) continue;
      const other = await borrower(rep.userId, date), name = other && ((await q.userById(other.user_id))?.name || 'Someone');
      await credit(rep, date, { note: `On Google Meet for ${p.minutes} minutes`, needsOk: !!other, okReason: other ? sharedText(name) : undefined });
      await query('UPDATE pay_meet_people SET user_id = $3 WHERE met_on = $1 AND google_id = $2', [date, p.googleId, rep.userId]);
      out.counted++;
    }
    await query('UPDATE pay_meet_people SET counted = TRUE WHERE met_on = $1', [date]);
    if (long.length < 2 || !days.has(date)) continue;
    const left = grouped(await seenOn(date)).filter(p => !p.userId && !p.ignored).length;
    out.toMatch += left;
    await tell(date, reps, left);
  }
  await save({ readAt: new Date().toISOString(), problem: '' });
  return out;
}
/** Once for each meeting: the reps nobody saw, and the office when there is someone to match */
async function tell(date, reps, left) {
  const first = await one('INSERT INTO pay_meetings (met_on, told) VALUES ($1, TRUE) ON CONFLICT (met_on) DO UPDATE SET told = TRUE WHERE pay_meetings.told = FALSE RETURNING met_on', [date]);
  if (!first) return;
  const had = new Set((await query('SELECT user_id FROM pay_entries WHERE item = $1 AND proof_ref = $2', [ITEM, ref(date)])).map(e => e.user_id));
  const missed = reps.filter(r => !had.has(r.userId) && !(r.startsOn && date < r.startsOn)).map(r => r.userId);
  const nice = new Date(date + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  if (missed.length) await pay().notify(missed, `You were not seen at the rep meeting on ${nice}. If you were there, tell the office on My pay how you joined`, '/my-pay', null);
  const c = await pay().conf();
  if (left) await pay().notify(c.reviewers.length ? c.reviewers : [await access.ownerId()].filter(Boolean), `${left} ${left === 1 ? 'person' : 'people'} at the rep meeting on ${nice} could not be matched to a rep`, '/pay', null);
}

function mount(r, { guard, run, notSelf, onPlan }) {
  const no = (...a) => U.no(...a);
  const pastDay = d => { if (!U.isDay(d) || d > U.today()) throw no(400, 'Pick the date of the meeting'); return d; };

  /* ── the rep ── */
  /** The people whose account they may have been on: names only */
  r.get('/hub/pay/mine/meeting', ...guard('mine'), run(async (req, res) => {
    res.json({ today: U.today(), from: U.addDays(U.today(), -BACK), people: (await people()).filter(p => p.userId !== req.user.id).map(p => ({ id: p.userId, name: p.name })).sort((a, b) => a.name.localeCompare(b.name)) });
  }));
  r.post('/hub/pay/mine/meeting', ...guard('mine'), run(async (req, res) => {
    const b = req.body || {}, me = req.user, rep = await pay().repOf(me.id);
    if (pay().ruleFor(rep, pay().itemBy[ITEM]).mode === 'off') throw no(403, 'Rep meetings are not part of your pay plan');
    if (!Object.prototype.hasOwnProperty.call(HOW, b.how)) throw no(400, 'Say how you joined');
    const reps = await people(), other = ['account', 'shared'].includes(b.how) ? reps.find(x => x.userId === b.whose && x.userId !== me.id) : null;
    const named = U.clean(b.whoseName, 80);
    if (b.how === 'account' && !other && !named) throw no(400, 'Whose account were you on?');
    const extra = U.clean(b.note, 300), how = [HOW[b.how], other ? other.name : named].filter(Boolean).join(': ') + (extra ? `. ${extra}` : '');
    // Sharing a screen means both were there; only a borrowed account puts its owner in doubt
    const whose = b.how === 'account' && other ? { id: other.userId, name: other.name } : null;
    const code = String(b.code || '').replace(/\D/g, '');
    let date, byCode = false, mine = false;
    if (b.code) {
      const tries = await one("SELECT COUNT(*) AS n FROM audit WHERE user_id = $1 AND action = 'pay.meeting.wrongcode' AND created_at > $2", [me.id, new Date(Date.now() - 3600e3).toISOString()]);
      if (Number(tries.n) >= WRONG) throw no(429, 'Too many wrong codes. Leave the code empty and send it to the office instead.');
      const m = code.length === 6 && await one('SELECT * FROM pay_meetings WHERE code = $1 AND code_until > $2', [code, new Date().toISOString()]);
      if (!m) { await audit(me.id, 'pay.meeting.wrongcode', { rep: me.id }, req.ip); throw no(400, 'That code is not right, or it has run out. Check it, or leave it empty to ask the office.'); }
      date = U.day(m.met_on); byCode = true; mine = m.opened_by === me.id;
    } else {
      date = pastDay(b.date);
      if (date < U.addDays(U.today(), -BACK)) throw no(400, `That is more than ${BACK} days ago. Ask the office for an adjustment.`);
    }
    if (rep.startsOn && date < rep.startsOn) throw no(400, `Your pay plan starts on ${rep.startsOn}`);
    const had = await entry(me.id, date);
    if (had && !(byCode && had.needs_ok && !mine)) throw no(409, had.needs_ok ? 'The office already has this one to confirm' : had.office_note ? 'The office has already decided this one. Use "Something wrong?" on it.' : 'You are already counted for that meeting');
    const sure = byCode && !mine;
    if (had) {
      // They typed the code themselves: that settles a request, and a doubt about who was on their account
      if (had.ok_reason && !had.ok_reason.includes('joined on this account')) throw no(409, 'The office already has this one to confirm');
      await query('UPDATE pay_entries SET needs_ok = FALSE, ok_reason = NULL, entered_by = $2, note = $3, person_id = $4, person_name = $5 WHERE id = $1 AND statement_id IS NULL', [had.id, me.id, `Checked in with the code. ${how}`, whose?.id || null, whose?.name || null]);
      await audit(me.id, 'pay.entry.confirmed', { entry: had.id, rep: me.id, item: ITEM, date, note: 'Code' }, req.ip);
      await pay().reprice(me.id);
    } else {
      await credit(rep, date, { note: `${byCode ? 'Checked in with the code' : 'Asked to be counted'}. ${how}`, by: me.id, ip: req.ip, whose, needsOk: !sure });
    }
    if (whose) await holdOwner(whose.id, date, me.name);
    if (!sure) {
      const c = await pay().conf();
      await pay().notify((c.reviewers.length ? c.reviewers : [await access.ownerId()]).filter(id => id && id !== me.id), `${me.name} says they were at the rep meeting on ${date}: ${how}`, '/pay', me.id);
    }
    res.status(201).json({ ok: true, date, counted: sure });
  }));

  /* ── the office ── */
  r.get('/hub/pay/attendance/google', ...guard('review'), run(async (req, res) => {
    const date = U.isDay(req.query.date) ? String(req.query.date) : U.today();
    const [s, on, rows, reps, m, state] = await Promise.all([setup(), gmeet.connected(), seenOn(date), people(), one('SELECT * FROM pay_meetings WHERE met_on = $1', [date]), gmeet.state()]);
    const live = m && m.code && new Date(m.code_until) > new Date();
    res.json({ date, today: U.today(), canSetUp: req.pay.approve, connected: on, reads: (state?.version || 1) >= 2, link: s.code ? `https://meet.google.com/${s.code}` : '', minMinutes: s.minMinutes, day: s.day, readAt: s.readAt, problem: s.problem,
      code: live ? { code: m.code, until: m.code_until } : null,
      reps: reps.map(p => ({ id: p.userId, name: p.name })).sort((a, b) => a.name.localeCompare(b.name)),
      people: grouped(rows).map(p => ({ key: p.key, name: p.name, kind: p.kind, minutes: p.minutes, userId: p.userId, ignored: p.ignored, short: p.minutes < s.minMinutes,
        suggest: p.userId ? null : sameName(reps, p.name)?.userId || null })).sort((a, b) => (!!a.userId - !!b.userId) || a.name.localeCompare(b.name)) });
  }));
  /** A code for a meeting going on now. Asking again shows the same one until it runs out. */
  r.post('/hub/pay/attendance/code', ...guard('review'), run(async (req, res) => {
    const date = U.today(), had = await one('SELECT * FROM pay_meetings WHERE met_on = $1', [date]);
    if (had && had.code && new Date(had.code_until) > new Date()) return res.json({ code: had.code, until: had.code_until });
    const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0'), until = new Date(Date.now() + CODE_MINUTES * 60000).toISOString();
    await query(`INSERT INTO pay_meetings (met_on, code, code_until, opened_by) VALUES ($1,$2,$3,$4)
      ON CONFLICT (met_on) DO UPDATE SET code = EXCLUDED.code, code_until = EXCLUDED.code_until, opened_by = EXCLUDED.opened_by`, [date, code, until, req.user.id]);
    await audit(req.user.id, 'pay.meeting.code', { date }, req.ip);
    res.json({ code, until });
  }));
  r.delete('/hub/pay/attendance/code', ...guard('review'), run(async (req, res) => {
    await query('UPDATE pay_meetings SET code = NULL, code_until = NULL WHERE met_on = $1', [U.today()]);
    res.json({ ok: true });
  }));
  /** Who someone on Google's list was: a rep, or nobody on the plan */
  r.put('/hub/pay/attendance/google', ...guard('review'), run(async (req, res) => {
    const b = req.body || {}, date = pastDay(b.date), rows = (await seenOn(date)).filter(p => keyOf(p) === b.key), p = grouped(rows)[0];
    if (!p) throw no(404, 'That person is not on the list');
    const to = b.userId ? String(b.userId) : null, was = p.userId;
    if (to) { notSelf(req, to); await onPlan(to); }
    if (was && was !== to) {
      notSelf(req, was);
      const e = await entry(was, date), still = grouped(await seenOn(date)).some(x => x.key !== p.key && x.userId === was);
      // Only what this list gave them is taken back: a code or a request of their own stands
      if (e && !still && e.entered_by !== was) {
        const gone = await query('DELETE FROM pay_entries WHERE id = $1 AND statement_id IS NULL RETURNING id', [e.id]);
        if (!gone.length) throw no(409, 'That month is locked for the rep it was counted for. Send the statement back first.');
        await audit(req.user.id, 'pay.entry.removed', { entry: e.id, rep: was, item: ITEM, date, note: e.note }, req.ip);
        await pay().reprice(was);
      }
    }
    if (to) {
      const did = await credit(await pay().repOf(to), date, { note: `On Google Meet as ${p.name || 'a guest'}, ${p.minutes} minutes`, by: req.user.id, ip: req.ip, office: true, approve: req.pay.approve });
      if (did === 'ceiling') throw no(403, 'Past the yearly ceiling, a pay approver has to confirm it');
      if (did === 'off') throw no(400, 'Rep meetings are switched off for this person');
    }
    for (const x of rows) await query('UPDATE pay_meet_people SET user_id = $2, ignored = $3 WHERE ref = $1', [x.ref, to, !to]);
    // Only a signed-in account is the same one next time; a phone number is partly hidden and a guest types any name
    if (p.googleId && to && b.remember) await query('INSERT INTO pay_meet_ids (google_id, user_id, set_by) VALUES ($1,$2,$3) ON CONFLICT (google_id) DO UPDATE SET user_id = EXCLUDED.user_id, set_by = EXCLUDED.set_by', [p.googleId, to, req.user.id]);
    else if (p.googleId && !to) await query('DELETE FROM pay_meet_ids WHERE google_id = $1', [p.googleId]);
    await audit(req.user.id, 'pay.meeting.matched', { date, as: p.name, rep: to, remember: !!(p.googleId && to && b.remember) }, req.ip);
    res.json({ ok: true });
  }));
  r.put('/hub/pay/attendance/setup', ...guard('approve'), run(async (req, res) => {
    const b = req.body || {}, code = meetCode(b.link), min = Number(b.minMinutes), day = b.day === '' || b.day == null ? null : Number(b.day);
    if (b.link && !code) throw no(400, 'Paste the Google Meet link, like https://meet.google.com/abc-defg-hij');
    if (!Number.isInteger(min) || min < 1 || min > 240) throw no(400, 'Enter the minutes, from 1 to 240');
    if (day != null && !(Number.isInteger(day) && day >= 0 && day <= 6)) throw no(400, 'Pick a day');
    await save({ code, minMinutes: min, day, problem: '' });
    await audit(req.user.id, 'pay.meeting.setup', { link: code, minMinutes: min, day }, req.ip);
    res.json({ ok: true });
  }));
  r.post('/hub/pay/attendance/read', ...guard('review'), run(async (req, res) => {
    let out; try { out = await readMeet({ back: BACK }); } catch (e) { throw no(502, e.message); }
    if (!out) throw no(400, 'Connect Google Meet and enter the rep meeting link first');
    res.json(out);
  }));
}

module.exports = { mount, readMeet, credit, _test: { meetCode, grouped } };
