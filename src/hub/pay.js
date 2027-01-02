'use strict';
/**
 * Performance pay: what a rep logs, what it pays, and the month's statement
 * (Jeremy, 29 and 30 Dec).
 *
 *   Item       one thing that can be logged or paid (a facilitator call, a
 *              ring visit, a qualified lead). Each has its own rate and limit.
 *   Seat       a standard set of items. A person can hold several, and any
 *              item from another seat can be added or taken away for them.
 *   Per person, per item:  can they enter it, and is it paid, only tracked
 *              or off.
 *   Statement  a person's month: open → reviewed → approved → Zoho Books.
 *
 * Rules this file keeps:
 *  - No amounts are written in the code. Rates and limits are rows with a start
 *    date, and an entry is priced by the row in force on its own date. A new
 *    rate never changes what came before it.
 *  - Reviewing locks the month. A locked entry is never priced again; work
 *    logged late for a locked month goes on the next open statement.
 *  - Past a limit an entry is kept and shown, marked unpaid, with the reason.
 *  - Nobody reviews, approves or sets up their own pay.
 *  - A new person starts on a test run: statements work in full, but nothing
 *    goes to accounting or Zoho Books until that is switched off.
 *  - Every change is in the audit log with who and when.
 */
const { q, query, one, audit, setting, settings } = require('../db');
const cfg = require('../config');
const auth = require('../auth');
const access = require('../access');
const reminders = require('../reminders');

const SEATS = [
  { key: 'sales', name: 'Sales rep' },
  { key: 'support', name: 'Support rep' },
  { key: 'mdr', name: 'Member development rep' },
  { key: 'bdr', name: 'Business development rep' },
  { key: 'manager', name: 'Regional manager' },
];
const seatKeys = SEATS.map(s => s.key);
const ALL = seatKeys;

/* how: where an entry comes from, which is also its proof
     call, member, visit   Rep Hub's own call log and ring visit report
     lead                  the lead form (waits until the office approves the lead)
     cold                  a call to a business, logged on My pay
     hours                 hours, confirmed by the office
     meeting               the office ticks who was there
     office                added by the office. If a person may enter one, it is
                           a claim that waits for the office.
   auto: src/hub/payrun.js works it out every night from Zoho and Zoho Books
   bonus: waits while cash in the bank is under the set amount
   unit: each, hour, or percent (the rate is a % of the dues typed in)
   per:  what a limit counts, and over how long */
const ITEMS = [
  { key: 'rep_meeting', name: 'Rep meeting attended', seats: ['sales', 'support', 'mdr', 'bdr'], how: 'meeting' },
  { key: 'lead_meeting', name: 'Rep meeting led', seats: ['manager'], how: 'meeting' },
  { key: 'facilitator_call', name: 'Facilitator call', seats: ['support'], how: 'call', per: ['ring', 'month'], note: true },
  { key: 'member_call', name: 'Member call', seats: ['support'], how: 'member', per: ['member', 'year'], note: true },
  { key: 'handoff_call', name: 'Call to a handed-off member', seats: ['mdr'], how: 'member', per: ['rep', 'month'], note: true },
  { key: 'ring_visit', name: 'Ring visit', seats: ['support'], how: 'visit', per: ['ring', 'year'] },
  { key: 'lead', name: 'Qualified lead', seats: ['sales', 'bdr'], how: 'lead' },
  { key: 'cold_call', name: 'Cold call', seats: ['bdr'], how: 'cold', per: ['rep', 'month'], onceDays: 30 },
  { key: 'lead_assigned', name: 'Lead assigned to a rep', seats: ['bdr'], how: 'office', auto: true },
  { key: 'event_time', name: 'Event time', seats: ALL, how: 'hours', unit: 'hour' },
  { key: 'new_member', name: 'New member signed', seats: ['sales', 'bdr'], how: 'office', unit: 'percent', auto: true },
  { key: 'new_member_renewal', name: 'First renewal of a member they signed', seats: ['sales', 'bdr'], how: 'office', unit: 'percent', auto: true },
  { key: 'lead_signed', name: 'Their lead signed by someone else', seats: ['sales', 'bdr'], how: 'office', unit: 'percent', auto: true },
  { key: 'member_pay', name: 'Paid-up members in their rings', seats: ['support'], how: 'office', auto: true },
  { key: 'placement', name: 'New member placed in a ring', seats: ['support'], how: 'office', per: ['member', 'ever'], auto: true },
  { key: 'first_90', name: "New member's first 90 days", seats: ['support'], how: 'office', per: ['member', 'ever'], auto: true },
  { key: 'new_ring', name: 'New Growth Ring launched', seats: ['support'], how: 'office', auto: true },
  { key: 'renewal_first', name: 'First renewal in their rings', seats: ['support'], how: 'office', per: ['member', 'ever'], auto: true },
  { key: 'renewal', name: 'Later renewal in their rings', seats: ['support'], how: 'office', per: ['member', 'year'], auto: true },
  { key: 'renewal_bonus', name: 'Year-end renewal bonus', seats: ['support'], how: 'office', auto: true, bonus: true },
  { key: 'handoff', name: 'Hand-off that upgraded or became a rep', seats: ['support'], how: 'office', auto: true },
  { key: 'save', name: 'Member saved', seats: ['mdr'], how: 'office', auto: true },
  { key: 'upgrade', name: 'Membership upgrade', seats: ['mdr'], how: 'office', unit: 'percent', auto: true },
  { key: 'region_new', name: 'New members in their region', seats: ['manager'], how: 'office', unit: 'percent', auto: true },
  { key: 'region_renewal', name: 'Renewals in the region', seats: ['manager'], how: 'office', unit: 'percent', auto: true },
  { key: 'region_step_1', name: 'Region year-end renewals: first target', seats: ['manager'], how: 'office', auto: true, bonus: true },
  { key: 'region_step_2', name: 'Region year-end renewals: second target', seats: ['manager'], how: 'office', auto: true, bonus: true },
  { key: 'region_step_3', name: 'Region year-end renewals: third target', seats: ['manager'], how: 'office', auto: true, bonus: true },
  { key: 'active_rep', name: 'Active rep in the region', seats: ['manager'], how: 'office', auto: true },
  { key: 'region_start', name: 'Region start-up milestone', seats: ['manager'], how: 'office', auto: true },
  { key: 'new_rep', name: 'New rep recruited', seats: ALL, how: 'office', auto: true },
  // Held while cash is low, like the year-end bonuses. Added by the office only.
  { key: 'office_bonus', name: 'Admin team bonus', seats: [], how: 'office', unit: 'amount', bonus: true },
  // For putting right something already paid: any amount, up or down
  { key: 'adjustment', name: 'Adjustment', seats: [], how: 'office', unit: 'amount' },
];
const itemBy = Object.fromEntries(ITEMS.map(i => [i.key, i]));
const REPORT_DAYS = 3;        // a visit report is due within this many business days
const MODES = ['pay', 'track', 'off'];

/* ── small helpers ── */
const clean = (v, n = 200) => String(v == null ? '' : v).trim().replace(/\s+/g, ' ').slice(0, n);
const long = (v, n = 2000) => String(v == null ? '' : v).trim().slice(0, n);
const day = d => (d instanceof Date ? d.toISOString().slice(0, 10) : d ? String(d).slice(0, 10) : null);
const isDay = d => /^\d{4}-\d{2}-\d{2}$/.test(d || '') && !isNaN(new Date(d + 'T12:00:00Z')) && new Date(d + 'T12:00:00Z').toISOString().slice(0, 10) === d;
const isMonth = m => /^\d{4}-(0[1-9]|1[0-2])$/.test(m || '');
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
const cents = n => Math.round((Number(n) + Number.EPSILON * Math.sign(n || 1)) * 100) / 100;
const sum = (rows, f) => cents(rows.reduce((t, x) => t + f(x), 0));
const addDays = (d, n) => new Date(new Date(d + 'T12:00:00Z').getTime() + n * 864e5).toISOString().slice(0, 10);
const nextMonth = m => { const [y, n] = m.split('-').map(Number); return n === 12 ? `${y + 1}-01` : `${y}-${String(n + 1).padStart(2, '0')}`; };
const monthName = m => new Date(m + '-15T12:00:00Z').toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const money = n => `${n < 0 ? '-' : ''}$${Math.abs(Number(n)).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const parse = (s, d) => { try { return JSON.parse(s) || d; } catch { return d; } };
const esc = v => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const no = (status, error) => Object.assign(new Error(error), { payStatus: status });
/** The pay year a date is in, by the month it starts (January unless set otherwise) */
const yearOf = (d, start) => (Number(d.slice(5, 7)) >= start ? Number(d.slice(0, 4)) : Number(d.slice(0, 4)) - 1);
function businessDays(from, to) {
  let n = 0;
  for (let d = addDays(from, 1); d <= to && n < 60; d = addDays(d, 1)) { const w = new Date(d + 'T12:00:00Z').getUTCDay(); if (w && w !== 6) n++; }
  return n;
}

/* ── who may do what ── */
const SETTINGS = { payReviewers: '[]', payApprovers: '[]', payCeiling: '', payYearStart: '1', payCashFloor: '', payCash: 'null' };
async function conf() {
  const s = await settings(SETTINGS);
  return { reviewers: parse(s.payReviewers, []), approvers: parse(s.payApprovers, []),
    ceiling: Number(s.payCeiling) || 0, yearStart: Math.min(12, Math.max(1, parseInt(s.payYearStart, 10) || 1)),
    cashFloor: Number(s.payCashFloor) || 0, cash: parse(s.payCash, null) };
}
async function isOwner(u) {
  if (!u || u.role === 'rep') return false;
  const owner = await access.ownerId();
  return owner ? u.id === owner : u.role === 'admin';
}
/** Bonuses wait while the bank balance is under the floor, or not known */
const lowCash = c => c.cashFloor > 0 && !(c.cash && Number(c.cash.balance) >= c.cashFloor);
/** For the menu and every guard: has a pay page, may review, may approve and set up */
async function accessOf(u) {
  const [c, rep, owner] = await Promise.all([conf(), one('SELECT active FROM pay_reps WHERE user_id = $1', [u.id]), isOwner(u)]);
  const approve = owner || c.approvers.includes(u.id);
  return { mine: !!(rep && rep.active), review: approve || c.reviewers.includes(u.id), approve, owner };
}

/* ── a person's set-up ── */
const repOut = r => r && { userId: r.user_id, seats: parse(r.seats, []), items: parse(r.items, {}), active: !!r.active,
  testRun: !!r.test_run, payee: r.books_payee || '', startsOn: day(r.starts_on) || '', mileageRate: r.mileage_rate == null ? null : Number(r.mileage_rate) };
const standard = (item, seats) => ({
  enter: !['office', 'meeting'].includes(item.how),
  mode: item.seats.some(s => seats.includes(s)) ? 'pay' : 'off',
});
/** What applies to this person for one item: the seat's standard, then their own changes */
const ruleFor = (rep, item) => ({ ...standard(item, rep.seats), ...(rep.items[item.key] || {}) });
const repOf = async userId => repOut(await one('SELECT * FROM pay_reps WHERE user_id = $1', [userId]));

/* ── rates ── */
const rateOut = r => ({ id: r.id, item: r.item, userId: r.user_id || null, rate: r.rate == null ? null : Number(r.rate),
  cap: r.cap == null ? null : Number(r.cap), from: day(r.starts_on), by: r.set_by, at: r.created_at });
/** rows: oldest to newest by start date, then by when they were set */
const loadRates = async () => (await query('SELECT * FROM pay_rates ORDER BY starts_on, id')).map(rateOut);
function rateAt(rates, item, userId, date) {
  const at = uid => rates.filter(r => r.item === item && r.userId === uid && r.from <= date).pop();
  const all = at(null), own = at(userId);
  // A person's own row replaces only what it says; a blank follows everyone's
  return { rate: own?.rate ?? all?.rate ?? null, cap: own?.cap ?? all?.cap ?? null };
}

/* ── entries ── */
const entryOut = e => ({
  id: e.id, item: e.item, name: itemBy[e.item]?.name || e.item, date: day(e.entry_date), month: e.pay_month, qty: Number(e.qty),
  ringId: e.ring_id || null, ring: e.ring_name || '', personId: e.person_id || null, person: e.person_name || '', outcome: e.outcome || '',
  note: e.note || '', proof: e.proof || '', state: e.state, reason: e.reason || '', officeNote: e.office_note || '',
  rate: e.rate == null ? null : Number(e.rate), amount: Number(e.amount), locked: !!e.statement_id,
  ask: e.ask || '', own: !e.statement_id && e.entered_by === e.user_id && !e.decided_by && ['cold', 'hours', 'claim'].includes(e.proof), miles: e.miles == null ? null : Number(e.miles),
});

/**
 * Work out every unlocked entry of one person again: which month it is on,
 * whether it is paid, and how much. Safe to run at any time and by two
 * requests at once; locked entries are only counted towards limits.
 */
async function reprice(userId) {
  const [rows, rates, st, c] = await Promise.all([
    query('SELECT * FROM pay_entries WHERE user_id = $1 ORDER BY entry_date, id', [userId]), loadRates(),
    query("SELECT month FROM pay_statements WHERE user_id = $1 AND status <> 'open'", [userId]), conf(),
  ]);
  const shut = new Set(st.map(s => s.month)), low = lowCash(c);
  const used = new Map(), last = new Map();
  const bucket = (e, item) => {
    const [who, span] = item.per, d = day(e.entry_date);
    const subject = who === 'ring' ? e.ring_id || e.ring_name : who === 'member' ? e.person_id || e.person_name : 'all';
    return [item.key, String(subject || '').toLowerCase(), span === 'month' ? d.slice(0, 7) : span === 'year' ? yearOf(d, c.yearStart) : ''].join('|');
  };
  const who = e => `${e.item}|${String(e.person_name || '').toLowerCase().replace(/[^a-z0-9]/g, '')}`;
  const count = (e, item) => {
    if (item.per) { const k = bucket(e, item); used.set(k, (used.get(k) || 0) + 1); }
    if (item.onceDays) last.set(who(e), [...(last.get(who(e)) || []), day(e.entry_date)]);
  };
  // What is already locked comes first: it has used its place whatever its date
  for (const e of rows) if (e.statement_id && e.state === 'pay' && itemBy[e.item]) count(e, itemBy[e.item]);

  for (const e of rows) {
    const item = itemBy[e.item];
    if (e.statement_id || !item) continue;
    const d = day(e.entry_date);
    let month = d.slice(0, 7);
    while (shut.has(month)) month = nextMonth(month);
    // Money handed back takes back the share at the rate it was paid at
    const on = day(e.rate_on) || d;
    let { rate, cap } = rateAt(rates, e.item, userId, on);
    // A recruit who came from a support rep's hand-off: that rep's part comes out of it
    if (e.split_item && rate != null) rate = cents(Math.max(0, rate - (rateAt(rates, e.split_item, null, on).rate || 0)));
    const unit = item.unit || 'each', qty = Number(e.qty);
    const worth = unit === 'amount' ? cents(qty) : rate == null ? 0 : cents(unit === 'percent' ? (qty * rate) / 100 : qty * rate);
    let state = 'pay', reason = null;
    const unpaid = why => { state = 'unpaid'; reason = why; };
    if (e.office_note) unpaid(e.office_note);
    else if (e.mode === 'track') state = 'track';
    else if (e.rule_reason) unpaid(e.rule_reason);
    else if (item.note && !String(e.note || '').trim()) unpaid('No note was written');
    else if (rate == null && unit !== 'amount') unpaid('No rate is set for this date');
    else if (item.onceDays && (last.get(who(e)) || []).some(x => Math.abs(new Date(d) - new Date(x)) < item.onceDays * 864e5)) {
      unpaid(`This business was already called within ${item.onceDays} days`);
    } else if (item.per && cap != null && (used.get(bucket(e, item)) || 0) >= cap) {
      unpaid(`Past the limit of ${capText(item, cap)}`);
    } else if (e.needs_ok) { state = 'wait'; reason = e.ok_reason || 'Waiting for the office to confirm'; }
    else if (item.bonus && low) { state = 'hold'; reason = 'Waits until the bank balance is back above the set amount'; }
    if (state === 'pay') count(e, item);
    const amount = ['pay', 'wait', 'hold'].includes(state) ? worth : 0;
    if (e.state !== state || (e.reason || null) !== reason || Number(e.amount) !== amount || e.pay_month !== month
      || (e.rate == null ? null : Number(e.rate)) !== rate) {
      await query(`UPDATE pay_entries SET state = $2, reason = $3, amount = $4, pay_month = $5, rate = $6 WHERE id = $1 AND statement_id IS NULL`,
        [e.id, state, reason, amount, month, rate]);
    }
  }
}
function capText(item, cap) {
  const [who, span] = item.per;
  return `${cap}${who === 'rep' ? '' : ` for each ${who}`}${span === 'ever' ? '' : ` a ${span}`}`;
}

/** Everything the plan has paid or will pay in the pay year a date is in */
async function spentIn(year, yearStart) {
  return sum((await query("SELECT pay_month, SUM(amount) AS t FROM pay_entries WHERE state IN ('pay','hold') GROUP BY pay_month"))
    .filter(e => yearOf(e.pay_month + '-01', yearStart) === year), e => Number(e.t));
}
/** Past the yearly ceiling, new work needs someone's yes before it is paid */
async function pastCeiling() {
  const c = await conf();
  return c.ceiling > 0 && (await spentIn(yearOf(today(), c.yearStart), c.yearStart)) >= c.ceiling;
}
const PAST = 'The plan has reached its yearly ceiling, so this needs approval first';

/** Add one entry, then price the person's open work. The same proof twice is one entry. */
async function addEntry(userId, e, by, ip, { price = true, past } = {}) {
  // Money coming back is never held up by the ceiling
  const over = !(e.qty < 0) && e.mode !== 'track' && (past ?? await pastCeiling());
  const row = await one(`INSERT INTO pay_entries (user_id, item, entry_date, pay_month, qty, ring_id, ring_name, person_id, person_name,
      outcome, note, proof, proof_ref, mode, needs_ok, rule_reason, entered_by, decided_by, ok_reason, rate_on, split_item, miles)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22) ON CONFLICT DO NOTHING RETURNING id`,
  [userId, e.item, e.date, e.date.slice(0, 7), e.qty ?? 1, e.ringId || null, e.ring || null, e.personId || null, e.person || null,
    e.outcome || null, e.note || null, e.proof, e.ref || null, e.mode || 'pay', !!e.needsOk || over, e.ruleReason || null, by, over ? null : e.decidedBy || null,
    over ? PAST : e.okReason || null, e.rateOn || null, e.splitItem || null, e.miles ?? null]);
  if (!row) return null;
  await audit(by, 'pay.entry.added', { entry: row.id, rep: userId, item: e.item, date: e.date, qty: e.qty ?? 1, proof: e.ref || e.proof }, ip);
  if (price) await reprice(userId);
  return row.id;
}

/**
 * Make the entries worked out from Zoho and Books match what they now say.
 * `want` is everything that should exist for the references starting with
 * `scope`. New ones are added, open ones corrected, and open ones that no
 * longer hold are taken away. Locked ones are never touched.
 */
async function settle(scope, want) {
  const have = (await query("SELECT * FROM pay_entries WHERE proof = 'auto' AND proof_ref LIKE $1", [scope + '%']));
  const key = (u, i, r) => `${u}|${i}|${r}`, by = new Map(have.map(e => [key(e.user_id, e.item, e.proof_ref), e]));
  const reps = new Map((await query('SELECT * FROM pay_reps')).map(x => [x.user_id, repOut(x)]));
  const touched = new Set(), keep = new Set(), past = await pastCeiling(), out = { added: 0, changed: 0, removed: 0 };
  for (const w of want) {
    const k = key(w.userId, w.item, w.ref), was = by.get(k), rep = reps.get(w.userId), item = itemBy[w.item];
    if (!rep || !item || keep.has(k)) continue;
    if (was) {
      keep.add(k);
      if (was.statement_id) continue;
      const now = { qty: cents(w.qty ?? 1), entry_date: w.date, person_name: w.person || null, note: w.note || null, ring_name: w.ring || null };
      const old = { qty: Number(was.qty), entry_date: day(was.entry_date), person_name: was.person_name, note: was.note, ring_name: was.ring_name };
      if (JSON.stringify(now) === JSON.stringify(old)) continue;
      await query('UPDATE pay_entries SET qty = $2, entry_date = $3, person_name = $4, note = $5, ring_name = $6 WHERE id = $1 AND statement_id IS NULL',
        [was.id, now.qty, now.entry_date, now.person_name, now.note, now.ring_name]);
      if (now.qty !== old.qty) await audit(null, 'pay.entry.corrected', { entry: was.id, rep: w.userId, item: w.item, date: w.date, before: { qty: old.qty }, after: { qty: now.qty } });
      touched.add(w.userId); out.changed++;
      continue;
    }
    // The Admin Team bonus belongs to no seat: having a share of it is what counts
    const rule = item.seats.length ? ruleFor(rep, item) : { mode: 'pay' };
    if (!rep.active || rule.mode === 'off' || w.date > today() || (rep.startsOn && (w.rateOn || w.date) < rep.startsOn)) continue;
    keep.add(k);
    const id = await addEntry(w.userId, { ...w, proof: 'auto', mode: rule.mode }, null, null, { price: false, past });
    if (id) { touched.add(w.userId); out.added++; }
  }
  for (const [k, e] of by) {
    if (keep.has(k) || e.statement_id) continue;
    await query('DELETE FROM pay_entries WHERE id = $1 AND statement_id IS NULL', [e.id]);
    await audit(null, 'pay.entry.removed', { entry: e.id, rep: e.user_id, item: e.item, date: day(e.entry_date), qty: Number(e.qty), note: 'No longer so in Zoho or Zoho Books' });
    touched.add(e.user_id); out.removed++;
  }
  for (const u of touched) await reprice(u);
  return out;
}

/* ── what Rep Hub's own screens tell us ──
   Each is called after the real work is saved. A problem here is recorded for
   Leadership → System health and never undoes the call, visit or lead. */
const quietly = (place, fn) => async (...a) => {
  try { return await fn(...a); } catch (e) {
    console.error(`[pay] ${place}:`, e.message);
    await require('../errorlog').record({ source: 'server', place: `pay: ${place}`, message: e.message, stack: e.stack }).catch(() => {});
    return null;
  }
};
/** The person on the plan a Zoho rep record belongs to */
const repByContact = async contactId => (contactId ? repOut(await one(
  `SELECT p.* FROM pay_reps p JOIN users u ON u.id = p.user_id WHERE u.zoho_owner_id = $1 AND p.active = TRUE LIMIT 1`, [String(contactId)])) : null);

/** A call or visit saved to Zoho: { id, type, date, notes, outcome, ringId, ringName, memberId, memberName, repZohoId } */
const fromActivity = quietly('call or visit', async (user, a, ip) => {
  const how = { 'Facilitator Call': 'call', 'Member Call': 'member', 'Ring Visit': 'visit' }[a.type];
  if (!how || !a.id || !isDay(a.date)) return null;
  const rep = await repByContact(a.repZohoId);
  if (!rep || a.date < (rep.startsOn || '')) return null;
  const item = ITEMS.find(i => { const r = ruleFor(rep, i); return i.how === how && r.mode !== 'off' && r.enter; });
  if (!item) return null;
  let person = a.memberName || '';
  if (!person && a.memberId) {
    const c = await require('../lib/zoho').getRecord('Contacts', a.memberId).catch(() => null);
    person = c ? c.Full_Name || [c.First_Name, c.Last_Name].filter(Boolean).join(' ') : '';
  }
  const late = how === 'visit' && businessDays(a.date, today()) > REPORT_DAYS;
  const reached = !a.outcome || a.outcome === 'Connected';
  return addEntry(rep.userId, { item: item.key, date: a.date, ringId: a.ringId, ring: a.ringName, personId: a.memberId, person: clean(person),
    outcome: a.outcome, note: long(a.notes), proof: how === 'visit' ? 'visit' : 'call', ref: `zoho:${a.id}`, mode: ruleFor(rep, item).mode,
    // Logged by someone else in this rep's name (the office making a call): a person decides
    needsOk: user.id !== rep.userId,
    ruleReason: late ? `The visit report was filed more than ${REPORT_DAYS} business days after the visit`
      : !reached ? `Not a completed call (${clean(a.outcome, 40)})` : a.date > today() ? 'The date is in the future' : null }, user.id, ip);
});
/** Notes added to a call that was first saved without any */
const noteAdded = quietly('call note', async (activityId, notes) => {
  const rows = await query(`UPDATE pay_entries SET note = $2 WHERE proof_ref = $1 AND statement_id IS NULL AND (note IS NULL OR note = '') RETURNING user_id`,
    [`zoho:${activityId}`, long(notes)]);
  for (const r of rows) await reprice(r.user_id);
});
/** A lead sent in by a rep. It counts once the office has approved the lead. */
const fromLead = quietly('lead', async (user, id, b, ip) => {
  const rep = await repOf(user.id);
  if (!rep || !rep.active || !id) return null;
  const rule = ruleFor(rep, itemBy.lead);
  if (rule.mode === 'off' || !rule.enter) return null;
  return addEntry(user.id, { item: 'lead', date: today(), person: clean([b.firstName, b.lastName || b.name].filter(Boolean).join(' ')
      + (b.company ? ` of ${b.company}` : '')), note: long(b.notes || b.note), outcome: b.permission ? 'Agreed to be contacted' : 'Permission not noted',
    proof: 'lead', ref: `lead:${id}`, mode: rule.mode, needsOk: true, okReason: b.regionName || b.regionNone ? null : 'No region was given. Waiting for the office to confirm' }, user.id, ip);
});
const leadDecided = quietly('lead decision', async (id, { ok, reason, by }) => {
  const e = await one('SELECT * FROM pay_entries WHERE proof_ref = $1 AND statement_id IS NULL', [`lead:${id}`]);
  if (!e) return;
  if (!ok) await query('UPDATE pay_entries SET needs_ok = FALSE, office_note = $2, decided_by = $3 WHERE id = $1', [e.id, clean(`Lead not accepted: ${reason || ''}`, 300), by]);
  // Permission is part of what makes a lead qualified; and nobody confirms their own
  else if (e.outcome === 'Agreed to be contacted' && !/^No region/.test(e.ok_reason || '') && e.user_id !== by) await query('UPDATE pay_entries SET needs_ok = FALSE, decided_by = $2 WHERE id = $1', [e.id, by]);
  await reprice(e.user_id);
});

/* ── a person's month ── */
async function monthOf(userId, month) {
  await reprice(userId);
  const [rep, rates, c, rows, st, names] = await Promise.all([
    repOf(userId), loadRates(), conf(),
    query('SELECT * FROM pay_entries WHERE user_id = $1 ORDER BY entry_date DESC, id DESC', [userId]),
    query('SELECT * FROM pay_statements WHERE user_id = $1 ORDER BY month DESC', [userId]), nameMap(),
  ]);
  const cur = today(), year = yearOf(month + '-01', c.yearStart);
  const all = rows.map(entryOut), mine = all.filter(e => e.month === month);
  // The rules as they stand now, or at the end of a past month
  const end = month < cur.slice(0, 7) ? addDays(nextMonth(month) + '-01', -1) : cur;
  // Someone with two seats sees what each one pays; what several seats share is listed once
  const held = rep?.seats || [];
  const under = i => {
    if (held.length < 2) return '';
    const own = held.filter(k => i.seats.includes(k));
    return own.length === 1 ? SEATS.find(x => x.key === own[0]).name : own.length ? 'Shared by your seats' : 'Also yours';
  };
  const items = ITEMS.filter(i => !['adjustment', 'office_bonus'].includes(i.key)).map(i => {
    const rule = ruleFor(rep || { seats: [], items: {} }, i), r = rateAt(rates, i.key, userId, end);
    const got = mine.filter(e => e.item === i.key);
    return { key: i.key, name: i.name, group: under(i), how: i.how, auto: !!i.auto, unit: i.unit || 'each', enter: rule.enter, mode: rule.mode, rate: r.rate, cap: r.cap,
      per: i.per || null, limit: i.per && r.cap != null ? capText(i, r.cap) : '',
      logged: got.length, paid: got.filter(e => e.state === 'pay').length, over: got.filter(e => /^Past the limit/.test(e.reason)).length,
      amount: sum(got.filter(e => e.state === 'pay'), e => e.amount) };
  }).filter(i => i.mode !== 'off' || i.logged);
  const s = st.find(x => x.month === month);
  const paid = rowsIn => sum(rowsIn.filter(e => e.state === 'pay'), e => e.amount);
  return {
    userId, name: names[userId] || '', month, monthName: monthName(month), today: cur, over: month < cur.slice(0, 7),
    testRun: s && s.status !== 'open' ? !!s.test_run : !!rep?.testRun, active: !!rep?.active, items, entries: mine,
    total: paid(mine), waiting: sum(mine.filter(e => e.state === 'wait'), e => e.amount), waitingCount: mine.filter(e => e.state === 'wait').length, held: sum(mine.filter(e => e.state === 'hold'), e => e.amount),
    onPlan: true, startsOn: rep?.startsOn || '', mileageRate: rep?.mileageRate ?? null,
    yearTotal: paid(all.filter(e => yearOf(e.month + '-01', c.yearStart) === year && e.month <= month)),
    yearName: c.yearStart === 1 ? String(year) : `${year}–${String(year + 1).slice(2)}`,
    months: [...new Set([cur.slice(0, 7), ...all.map(e => e.month), ...st.map(x => x.month)])].sort().reverse(),
    statement: statementOut(s, names),
  };
}
const statementOut = (s, names) => ({
  status: s?.status || 'open', total: s ? Number(s.total) : null, testRun: !!s?.test_run, note: s?.note || '',
  reviewedBy: names[s?.reviewed_by] || '', reviewedAt: s?.reviewed_at || null, approvedBy: names[s?.approved_by] || '', approvedAt: s?.approved_at || null,
  bill: s?.books_bill_id ? 'made' : s?.books_error ? 'problem' : s?.books_queued ? 'queued' : '', billNumber: s?.books_queued ? `RH-P${s.id}` : '', billError: s?.books_error || '',
});
const nameMap = async () => Object.fromEntries((await q.everyUser()).map(u => [u.id, u.name]));
const notify = (ids, text, link, by) => require('./tools').notify(ids, { text, link, by }).catch(e => console.error('[pay] notify:', e.message));

/* ── statements ── */
async function review(user, userId, month, expected, ip) {
  if (month >= today().slice(0, 7)) throw no(400, `${monthName(month)} is not over yet`);
  const rep = await repOf(userId);
  if (!rep) throw no(404, 'That person is not on performance pay');
  await reprice(userId);
  const open = await query("SELECT state, amount FROM pay_entries WHERE user_id = $1 AND pay_month = $2 AND statement_id IS NULL", [userId, month]);
  const waiting = open.filter(e => e.state === 'wait').length;
  if (waiting) throw no(409, `${waiting} ${waiting === 1 ? 'entry is' : 'entries are'} still waiting to be confirmed. Confirm or mark them unpaid first.`);
  const total = sum(open.filter(e => e.state === 'pay'), e => Number(e.amount));
  if (expected != null && cents(expected) !== total) throw no(409, `The total is now ${money(total)}. Check it again, then mark it reviewed.`);
  await query('INSERT INTO pay_statements (user_id, month) VALUES ($1,$2) ON CONFLICT DO NOTHING', [userId, month]);
  const s = await one(`UPDATE pay_statements SET status = 'reviewed', test_run = $3, note = NULL, reviewed_by = $4, reviewed_at = now()
    WHERE user_id = $1 AND month = $2 AND status = 'open' RETURNING id`, [userId, month, rep.testRun, user.id]);
  if (!s) throw no(409, 'That statement has already been reviewed');
  await query("UPDATE pay_entries SET statement_id = $3 WHERE user_id = $1 AND pay_month = $2 AND statement_id IS NULL AND state NOT IN ('wait','hold')", [userId, month, s.id]);
  // The total is taken from what was locked, so the two can never differ
  const locked = await query('SELECT * FROM pay_entries WHERE statement_id = $1 ORDER BY entry_date, id', [s.id]);
  const by = new Map();
  for (const e of locked) if (e.state === 'pay') {
    const l = by.get(e.item) || { item: e.item, name: itemBy[e.item]?.name || e.item, count: 0, amount: 0 };
    l.count++; l.amount = cents(l.amount + Number(e.amount)); by.set(e.item, l);
  }
  const lines = [...by.values()], sumUp = sum(lines, l => l.amount);
  await query('UPDATE pay_statements SET total = $2, lines = $3 WHERE id = $1', [s.id, sumUp, JSON.stringify(lines)]);
  await audit(user.id, 'pay.statement.reviewed', { rep: userId, month, total: sumUp }, ip);
  const c = await conf(), names = await nameMap();
  const to = c.approvers.length ? c.approvers : [await access.ownerId()];
  await notify(to.filter(id => id !== userId), `${names[userId]}'s pay for ${monthName(month)} (${money(sumUp)}) is ready to approve`, '/pay', user.id);
}

async function approve(user, userId, month, ip) {
  const s = await one('SELECT * FROM pay_statements WHERE user_id = $1 AND month = $2', [userId, month]);
  if (!s || s.status !== 'reviewed') throw no(409, s?.status === 'approved' ? 'That statement is already approved' : 'It has to be reviewed first');
  const rep = await repOf(userId), total = Number(s.total);
  const test = !!s.test_run;
  if (!test && total > 0 && !rep?.payee) throw no(400, 'Enter who the Zoho Books bill is made to (Set-up → Zoho Books vendor) first');
  const booksOn = (await setting('booksAuto', 'on')) !== 'off' && await require('../lib/books').configured().catch(() => false);
  const queue = !test && total > 0 && booksOn;
  const done = await one(`UPDATE pay_statements SET status = 'approved', approved_by = $2, approved_at = now(), books_queued = $3
    WHERE id = $1 AND status = 'reviewed' RETURNING *`, [s.id, user.id, queue]);
  if (!done) throw no(409, 'That statement has just changed. Look at it again.');
  await audit(user.id, 'pay.statement.approved', { rep: userId, month, total, testRun: test }, ip);
  const names = await nameMap();
  await notify([userId], `Your pay statement for ${monthName(month)} is approved: ${money(total)}${test ? ' (test run, not paid)' : ''}`, '/my-pay', user.id);
  let emailed = null;
  if (!test && total > 0) {
    emailed = await emailAccounting(done, names, queue).catch(e => ({ ok: false, error: e.message }));
  }
  return { testRun: test, queued: queue, emailed: emailed ? !!emailed.ok : null };
}
async function emailAccounting(s, names, queued) {
  const lines = parse(s.lines, []), who = names[s.user_id];
  const cell = 'padding:6px 10px;border-bottom:1px solid #DDE3D5;text-align:left;';
  return reminders.queueEmail(await setting('accountingEmail', 'accounting@symbiz.org'), `Performance pay: ${who}, ${monthName(s.month)}, ${money(s.total)}`,
    `<p>${esc(who)}'s performance pay for ${esc(monthName(s.month))} is approved: <strong>${money(s.total)}</strong>.</p>
     <table style="border-collapse:collapse;font-size:14px;"><tr><th style="${cell}">Item</th><th style="${cell}">Number</th><th style="${cell}">Amount</th></tr>
     ${lines.map(l => `<tr><td style="${cell}">${esc(l.name)}</td><td style="${cell}">${l.count}</td><td style="${cell}">${money(l.amount)}</td></tr>`).join('')}</table>
     <p>Reviewed by ${esc(names[s.reviewed_by])}, approved by ${esc(names[s.approved_by])}.</p>
     <p>${queued ? `Rep Hub is making the Zoho Books bill, number RH-P${s.id}. Please do not enter it by hand.` : 'Rep Hub is not making a Zoho Books bill for this one, so it needs to be entered.'}</p>
     <p><a href="${esc(cfg.appUrl)}/hub/pay">Open it in Symbiz Hub</a></p>`, { kind: 'pay-statement' });
}

/** Back to open, with a reason. Not once it has gone to accounting. */
async function sendBack(user, userId, month, note, ip) {
  if (!note) throw no(400, 'Say what needs changing');
  const s = await one(`UPDATE pay_statements SET status = 'open', note = $3, total = 0, lines = NULL, approved_by = NULL, approved_at = NULL
    WHERE user_id = $1 AND month = $2 AND (status = 'reviewed' OR (status = 'approved' AND test_run = TRUE)) RETURNING id, reviewed_by`, [userId, month, note]);
  if (!s) throw no(409, 'Only a reviewed statement can be sent back. Put an approved one right with an adjustment.');
  await query('UPDATE pay_entries SET statement_id = NULL WHERE statement_id = $1', [s.id]);
  await reprice(userId);
  await audit(user.id, 'pay.statement.returned', { rep: userId, month, note }, ip);
  const names = await nameMap();
  await notify([s.reviewed_by], `${names[userId]}'s pay for ${monthName(month)} was sent back: ${note}`, '/pay', user.id);
}

/** Once a month: last month's statements are ready for the reviewers (the 15-minute job) */
async function monthStart() {
  const now = today().slice(0, 7);
  if ((await setting('payMonthSaid', '')) === now) return null;
  await q.setSetting('payMonthSaid', now);
  const c = await conf(), last = addDays(now + '-01', -1).slice(0, 7);
  const n = (await query('SELECT user_id FROM pay_reps WHERE active = TRUE')).length;
  if (!n) return null;
  await notify(c.reviewers.length ? c.reviewers : [await access.ownerId()], `Pay statements for ${monthName(last)} are ready to review`, '/pay', null);
  return { month: last, people: n };
}

/* ── routes ── */
function mount(r, { wrap, netlifySite }) {
  const guard = need => [auth.authRequired, wrapGuard(async req => {
    req.pay = await accessOf(req.user);
    if (!req.pay[need]) throw no(403, need === 'mine' ? 'You are not on performance pay' : need === 'owner' ? 'Only the owner can do that' : need === 'approve' ? 'Only a pay approver can do that' : 'You do not have access to the pay plan');
  })];
  function wrapGuard(fn) { return (req, res, next) => fn(req).then(() => next(), e => (e.payStatus ? res.status(e.payStatus).json({ error: e.message }) : next(e))); }
  const run = fn => wrap(async (req, res) => {
    try { await fn(req, res); } catch (e) { if (!e.payStatus) throw e; res.status(e.payStatus).json({ error: e.message }); }
  });
  const notSelf = (req, userId) => { if (userId === req.user.id) throw no(403, 'Nobody can change, review or approve their own pay. Someone else has to do this one.'); };
  const monthParam = m => { if (!isMonth(m)) throw no(400, 'Pick a month'); return m; };
  const onPlan = async id => { const rep = await repOf(id); if (!rep) throw no(404, 'That person is not on performance pay'); return rep; };

  /* ── the person's own page ── */
  r.get('/hub/pay/mine', auth.authRequired, run(async (req, res) => {
    // Every rep has the tab; one who is not on the plan yet is told so
    if (!(await repOf(req.user.id))?.active) return res.json({ onPlan: false, today: today() });
    res.json(await monthOf(req.user.id, req.query.month ? monthParam(String(req.query.month)) : today().slice(0, 7)));
  }));
  /** Cold calls, hours and claims. Calls, visits and leads are logged where they always were. */
  r.post('/hub/pay/mine/entries', ...guard('mine'), run(async (req, res) => {
    const b = req.body || {}, item = itemBy[b.item], rep = await repOf(req.user.id);
    const rule = item && ruleFor(rep, item);
    if (!rule || rule.mode === 'off' || !rule.enter || !['cold', 'hours', 'office'].includes(item.how)) throw no(403, 'That is not something you can enter here');
    const e = entryFrom(item, b);
    if (item.how === 'cold' && !e.outcome) throw no(400, 'How did the call go?');
    if (item.how !== 'cold' && !e.note) throw no(400, item.how === 'hours' ? 'Which event was it?' : 'Say what this is for, so the office can check it');
    if (e.date < (rep.startsOn || '')) throw no(400, `Your pay plan starts on ${rep.startsOn}`);
    if (item.how === 'hours') e.miles = milesFrom(b);
    const id = await addEntry(req.user.id, { ...e, item: item.key, mode: rule.mode, needsOk: item.how !== 'cold',
      proof: item.how === 'office' ? 'claim' : item.how,
      ref: /^[A-Za-z0-9_-]{8,64}$/.test(String(b.clientRef || '')) ? `ref:${b.clientRef}` : null }, req.user.id, req.ip);
    res.status(201).json({ ok: true, id });
  }));
  /** Put right something they entered, until the office has decided it or the month is locked */
  r.put('/hub/pay/mine/entries/:id', ...guard('mine'), run(async (req, res) => {
    const was = await one('SELECT * FROM pay_entries WHERE id = $1 AND user_id = $2', [parseInt(req.params.id, 10) || 0, req.user.id]);
    if (!was || !['cold', 'hours', 'claim'].includes(was.proof) || was.entered_by !== req.user.id) throw no(404, 'That entry cannot be changed here');
    if (was.statement_id) throw no(409, 'That month is locked');
    if (was.decided_by) throw no(409, 'The office has already looked at this one. Ask them to change it.');
    const item = itemBy[was.item], b = req.body || {}, e = entryFrom(item, b);
    if (item.how === 'cold' && !e.outcome) throw no(400, 'How did the call go?');
    if (item.how !== 'cold' && !e.note) throw no(400, item.how === 'hours' ? 'Which event was it?' : 'Say what this is for, so the office can check it');
    const rep = await repOf(req.user.id), miles = item.how === 'hours' ? milesFrom(b) : null;
    if (e.date < (rep.startsOn || '')) throw no(400, `Your pay plan starts on ${rep.startsOn}`);
    const done = await query(`UPDATE pay_entries SET entry_date = $2, qty = $3, person_name = $4, outcome = $5, note = $6, miles = $7
      WHERE id = $1 AND statement_id IS NULL AND decided_by IS NULL RETURNING id`, [was.id, e.date, e.qty, e.person || null, e.outcome || null, e.note || null, miles]);
    if (!done.length) throw no(409, 'The office has just looked at this one. Ask them to change it.');
    await audit(req.user.id, 'pay.entry.changed', { entry: was.id, rep: req.user.id, item: was.item,
      before: { date: day(was.entry_date), qty: Number(was.qty), who: was.person_name || '', outcome: was.outcome || '', note: was.note || '', miles: was.miles == null ? null : Number(was.miles) },
      after: { date: e.date, qty: e.qty, who: e.person, outcome: e.outcome, note: e.note, miles } }, req.ip);
    await reprice(req.user.id);
    res.json({ ok: true });
  }));
  /** Something they cannot change themselves (a call, a renewal, a limit): ask the office, on the entry itself */
  r.post('/hub/pay/mine/entries/:id/ask', ...guard('mine'), run(async (req, res) => {
    const text = clean(req.body?.note, 300);
    if (!text) throw no(400, 'Say what should change');
    const e = await one('UPDATE pay_entries SET ask = $3 WHERE id = $1 AND user_id = $2 AND statement_id IS NULL RETURNING *', [parseInt(req.params.id, 10) || 0, req.user.id, text]);
    if (!e) throw no(409, 'That month is locked. Ask the office for an adjustment.');
    await audit(req.user.id, 'pay.entry.asked', { entry: e.id, rep: req.user.id, item: e.item, date: day(e.entry_date), note: text }, req.ip);
    const c = await conf();
    await notify(c.reviewers.filter(u => u !== req.user.id), `${req.user.name} asked about their pay: ${itemBy[e.item]?.name || 'an entry'} on ${day(e.entry_date)}`, '/pay', req.user.id);
    res.json({ ok: true });
  }));
  const milesFrom = b => { const n = Number(b.miles) || 0; if (n < 0 || n > 5000) throw no(400, 'Please check the miles'); return n || null; };
  r.delete('/hub/pay/mine/entries/:id', ...guard('mine'), run(async (req, res) => {
    const e = await one('SELECT * FROM pay_entries WHERE id = $1 AND user_id = $2', [parseInt(req.params.id, 10) || 0, req.user.id]);
    if (!e || !entryOut(e).own) throw no(404, 'That entry cannot be removed here');
    if (e.decided_by) throw no(409, 'The office has already looked at this one. Ask them to change it.');
    await removeEntry(e, req);
    res.json({ ok: true });
  }));
  async function removeEntry(e, req) {
    const gone = await query('DELETE FROM pay_entries WHERE id = $1 AND statement_id IS NULL RETURNING id', [e.id]);
    if (!gone.length) throw no(409, 'That month is locked');
    await audit(req.user.id, 'pay.entry.removed', { entry: e.id, rep: e.user_id, item: e.item, date: day(e.entry_date), qty: Number(e.qty), note: e.note, was: e.state }, req.ip);
    await reprice(e.user_id);
  }
  function entryFrom(item, b) {
    if (!isDay(b.date)) throw no(400, 'Pick a date');
    if (b.date > today()) throw no(400, 'The date is in the future');
    const unit = item.unit || 'each', qty = b.qty == null || b.qty === '' ? (unit === 'each' ? 1 : NaN) : Number(b.qty);
    if (!Number.isFinite(qty) || qty === 0 || (qty < 0 && unit !== 'amount') || Math.abs(qty) > 1e6 || (unit === 'hour' && qty > 24)) {
      throw no(400, unit === 'hour' ? 'Enter the hours (up to 24)' : unit === 'percent' ? 'Enter the dues it is worked out on' : 'Enter a number');
    }
    if (unit === 'each' && !Number.isInteger(qty)) throw no(400, 'Enter a whole number');
    const person = clean(b.person), ring = clean(b.ring);
    if (item.how === 'cold' && !person) throw no(400, 'Which business did you call?');
    if (item.per && item.per[0] === 'member' && !person) throw no(400, 'Which member is it for?');
    return { date: b.date, qty: item.how === 'cold' ? 1 : qty, person, ring, personId: clean(b.personId, 40), ringId: clean(b.ringId, 40), outcome: clean(b.outcome, 60), note: long(b.note) };
  }

  /* ── the office ── */
  r.get('/hub/pay/office', ...guard('review'), run(async (req, res) => {
    const month = monthParam(String(req.query.month || today().slice(0, 7)));
    const [reps, c, users] = await Promise.all([query('SELECT * FROM pay_reps'), conf(), q.allUsers()]);
    const people = [];
    for (const x of reps.map(repOut)) {
      const m = await monthOf(x.userId, month);
      if (!x.active && !m.entries.length) continue;
      // Hours on the timesheet in the same month: could the same work be paid twice?
      const t = await one(`SELECT COALESCE(SUM(hours), 0) AS h FROM time_entries WHERE user_id = $1 AND entry_date >= $2 AND entry_date < $3 AND status <> 'Declined'`,
        [x.userId, month + '-01', nextMonth(month) + '-01']);
      people.push({ userId: x.userId, name: m.name, seats: x.seats, active: x.active, testRun: m.testRun, total: m.total, waitingCount: m.waitingCount,
        unpaid: m.entries.filter(e => e.state === 'unpaid').length, yearTotal: m.yearTotal, statement: m.statement, timesheetHours: Number(t?.h) || 0, self: x.userId === req.user.id });
    }
    people.sort((a, b) => a.name.localeCompare(b.name));
    const year = yearOf(month + '-01', c.yearStart);
    const spent = await spentIn(year, c.yearStart);
    const on = new Set(reps.map(x => x.user_id));
    res.json({ month, monthName: monthName(month), today: today(), over: month < today().slice(0, 7), can: req.pay, people,
      year: { spent, ceiling: c.ceiling || null, near: c.ceiling > 0 && spent >= c.ceiling * 0.9 }, lowCash: lowCash(c),
      seats: SEATS, items: ITEMS.map(i => ({ key: i.key, name: i.name, seats: i.seats, how: i.how, auto: !!i.auto, unit: i.unit || 'each', per: i.per || null })),
      candidates: req.pay.approve ? users.filter(u => u.active !== false && !on.has(u.id) && u.id !== req.user.id).map(u => ({ userId: u.id, name: u.name })).sort((a, b) => a.name.localeCompare(b.name)) : [] });
  }));
  r.get('/hub/pay/reps/:id/months/:month', ...guard('review'), run(async (req, res) => {
    await onPlan(req.params.id);
    res.json({ ...await monthOf(req.params.id, monthParam(req.params.month)), self: req.params.id === req.user.id });
  }));

  /** Something only the office can add: a renewal, a signing, a correction */
  r.post('/hub/pay/reps/:id/entries', ...guard('review'), run(async (req, res) => {
    const userId = req.params.id, b = req.body || {}, item = itemBy[b.item];
    notSelf(req, userId);
    const rep = await onPlan(userId);
    if (!item) throw no(400, 'Pick what it is for');
    const mode = !item.seats.length ? 'pay' : ruleFor(rep, item).mode;
    if (mode === 'off') throw no(400, `${item.name} is switched off for this person`);
    const e = entryFrom(item, b);
    if (!e.note) throw no(400, 'Write what shows this was done');
    const id = await addEntry(userId, { ...e, item: item.key, mode, proof: 'office', decidedBy: req.user.id,
      ref: /^[A-Za-z0-9_-]{8,64}$/.test(String(b.clientRef || '')) ? `ref:${b.clientRef}` : null }, req.user.id, req.ip);
    res.status(201).json({ ok: true, id });
  }));
  /** Confirm an entry, or mark it unpaid with a note the person sees */
  r.post('/hub/pay/entries/:id', ...guard('review'), run(async (req, res) => {
    const e = await one('SELECT * FROM pay_entries WHERE id = $1', [parseInt(req.params.id, 10) || 0]);
    if (!e) throw no(404, 'No such entry');
    notSelf(req, e.user_id);
    if (e.statement_id) throw no(409, 'That month is locked. Send the statement back to change it.');
    const b = req.body || {};
    if (b.action === 'remove') {
      if (e.proof !== 'office') throw no(400, 'Mark it unpaid instead, so the person can see why');
      await removeEntry(e, req);
      return res.json({ ok: true });
    }
    const note = clean(b.note, 300);
    if (b.action === 'unpaid' && !note) throw no(400, 'Give a reason: the person sees it');
    if (!['confirm', 'unpaid'].includes(b.action)) throw no(400, 'Confirm it or mark it unpaid');
    const ok = b.action === 'confirm';
    if (ok && e.ok_reason === PAST && !req.pay.approve) throw no(403, 'Past the yearly ceiling, a pay approver has to confirm it');
    const done = await query(`UPDATE pay_entries SET needs_ok = FALSE, ok_reason = NULL, ask = NULL, office_note = $2, rule_reason = CASE WHEN $3::boolean THEN NULL ELSE rule_reason END, decided_by = $4
      WHERE id = $1 AND statement_id IS NULL RETURNING id`, [e.id, ok ? null : note, ok, req.user.id]);
    if (!done.length) throw no(409, 'That month has just been locked');
    await audit(req.user.id, ok ? 'pay.entry.confirmed' : 'pay.entry.unpaid', { entry: e.id, rep: e.user_id, item: e.item, date: day(e.entry_date), was: e.reason || e.state, note: note || undefined }, req.ip);
    // Miles on an event entry become a mileage claim once the office agrees to the event, and only once
    if (ok && Number(e.miles) > 0) {
      const first = await one('UPDATE pay_entries SET miles_claimed = TRUE WHERE id = $1 AND miles_claimed = FALSE RETURNING id', [e.id]);
      if (first) await require('./payrun').milesExpense(e.user_id, { date: day(e.entry_date), miles: e.miles, type: 'event', what: e.note || 'Event' });
    }
    await reprice(e.user_id);
    if (!ok) await notify([e.user_id], `${itemBy[e.item]?.name || 'An entry'} on ${day(e.entry_date)} was marked unpaid: ${note}`, '/my-pay', req.user.id);
    res.json({ ok: true });
  }));

  r.post('/hub/pay/statements/:id/:month/:step', ...guard('review'), run(async (req, res) => {
    const { id, step } = req.params, month = monthParam(req.params.month);
    notSelf(req, id);
    if (['approve', 'retry'].includes(step) && !req.pay.approve) throw no(403, 'Only a pay approver can do that');
    if (step === 'review') await review(req.user, id, month, req.body?.total, req.ip);
    else if (step === 'return') await sendBack(req.user, id, month, clean(req.body?.note, 300), req.ip);
    else if (step === 'approve' || step === 'retry') {
      let out = {};
      if (step === 'approve') out = await approve(req.user, id, month, req.ip);
      else {
        const s = await one(`UPDATE pay_statements SET books_error = NULL, books_queued = TRUE WHERE user_id = $1 AND month = $2
          AND status = 'approved' AND test_run = FALSE AND total > 0 AND books_bill_id IS NULL RETURNING id`, [id, month]);
        if (!s) throw no(409, 'There is no bill to make');
        await audit(req.user.id, 'pay.bill.retried', { rep: id, month }, req.ip);
        out = { queued: true };
      }
      // On Netlify the 15-minute job makes the bill; anywhere else it is made here
      if (out.queued && !netlifySite(req)) await require('../lib/books').makeBills({ budgetMs: 5000 }).catch(e => console.error('[pay] bill:', e.message));
      return res.json({ ok: true, ...out });
    } else throw no(404, 'No such step');
    res.json({ ok: true });
  }));

  /** Who was at a rep meeting. The office ticks names; the rep cannot tick themself. */
  const meetingItem = k => { const i = itemBy[k]; if (!i || i.how !== 'meeting') throw no(400, 'Pick which meeting item'); return i; };
  r.get('/hub/pay/attendance', ...guard('review'), run(async (req, res) => {
    const item = meetingItem(String(req.query.item || 'rep_meeting')), date = String(req.query.date || today());
    if (!isDay(date)) throw no(400, 'Pick a date');
    const [reps, rows, names] = await Promise.all([query('SELECT * FROM pay_reps WHERE active = TRUE'),
      query('SELECT user_id, statement_id, state, needs_ok, office_note, note, ok_reason FROM pay_entries WHERE proof_ref = $1 AND item = $2', [`meeting:${date}`, item.key]), nameMap()]);
    const had = new Map(rows.map(x => [x.user_id, x]));
    res.json({ date, item: item.key, people: reps.map(repOut).filter(x => ruleFor(x, item).mode !== 'off' || had.has(x.userId))
      .map(x => ({ userId: x.userId, name: names[x.userId] || '', here: had.has(x.userId) && !had.get(x.userId).needs_ok && !had.get(x.userId).office_note,
        waiting: !!had.get(x.userId)?.needs_ok, note: [had.get(x.userId)?.note, had.get(x.userId)?.ok_reason, had.get(x.userId)?.office_note].filter(Boolean).join('. '), locked: !!had.get(x.userId)?.statement_id || x.userId === req.user.id }))
      .sort((a, b) => a.name.localeCompare(b.name)) });
  }));
  r.put('/hub/pay/attendance', ...guard('review'), run(async (req, res) => {
    const b = req.body || {}, item = meetingItem(b.item || 'rep_meeting');
    if (!isDay(b.date) || b.date > today()) throw no(400, 'Pick the date of the meeting');
    const rep = await onPlan(String(b.userId || ''));
    notSelf(req, rep.userId);
    const mode = ruleFor(rep, item).mode;
    if (b.here) {
      if (mode === 'off') throw no(400, `${item.name} is switched off for this person`);
      const had = await one('SELECT ok_reason FROM pay_entries WHERE user_id = $1 AND item = $2 AND proof_ref = $3', [rep.userId, item.key, `meeting:${b.date}`]);
      if (had?.ok_reason === PAST && !req.pay.approve) throw no(403, 'Past the yearly ceiling, a pay approver has to confirm it');
      if (item.key === 'rep_meeting') await require('./attend').credit(rep, b.date, { note: had ? '' : 'Ticked by the office', by: req.user.id, ip: req.ip, office: true, approve: req.pay.approve });
      else await addEntry(rep.userId, { item: item.key, date: b.date, proof: 'meeting', ref: `meeting:${b.date}`, mode, decidedBy: req.user.id }, req.user.id, req.ip);
    } else {
      const e = await one('SELECT * FROM pay_entries WHERE user_id = $1 AND item = $2 AND proof_ref = $3', [rep.userId, item.key, `meeting:${b.date}`]);
      if (e) await removeEntry(e, req);
    }
    res.json({ ok: true });
  }));

  /* ── set-up: people, rates, who reviews and approves, the change log ── */
  r.get('/hub/pay/reps/:id/setup', ...guard('review'), run(async (req, res) => {
    const rep = await onPlan(req.params.id), names = await nameMap();
    res.json({ userId: rep.userId, name: names[rep.userId] || '', seats: rep.seats, active: rep.active, testRun: rep.testRun, payee: rep.payee,
      canEdit: req.pay.approve && rep.userId !== req.user.id,
      startsOn: rep.startsOn, mileageRate: rep.mileageRate, canMiles: rep.userId !== req.user.id,
      items: ITEMS.filter(i => i.seats.length).map(i => ({ key: i.key, name: i.name, seats: i.seats, how: i.how, auto: !!i.auto, ...ruleFor(rep, i) })) });
  }));
  r.put('/hub/pay/reps/:id', ...guard('approve'), run(async (req, res) => {
    const userId = req.params.id, b = req.body || {};
    notSelf(req, userId);
    const user = await q.userById(userId);
    if (!user || user.active === false) throw no(404, 'No active account for that person');
    const was = await repOf(userId);
    const seats = Array.isArray(b.seats) ? seatKeys.filter(k => b.seats.includes(k)) : was?.seats || [];
    const obj = v => (v && typeof v === 'object' ? v : null);
    // items: all of them. change: only the ones that were touched, on top of what was set before
    const given = { ...(obj(b.items) || was?.items || {}) };
    for (const [k, c] of Object.entries(obj(b.change) || {})) if (obj(c)) given[k] = { ...given[k], ...c };
    // Only what differs from the seats' standard is kept, so a change of seat still brings its items
    const items = {};
    for (const i of ITEMS) {
      const g = given[i.key], std = standard(i, seats);
      if (!g || !i.seats.length) continue;
      if (g.mode != null && !MODES.includes(g.mode)) throw no(400, 'Choose paid, only tracked or off');
      const diff = {};
      if (g.mode != null && g.mode !== std.mode) diff.mode = g.mode;
      if (typeof g.enter === 'boolean' && g.enter !== std.enter && i.how !== 'meeting') diff.enter = g.enter;
      if (Object.keys(diff).length) items[i.key] = diff;
    }
    const now = { seats, items, active: typeof b.active === 'boolean' ? b.active : was?.active ?? true,
      testRun: typeof b.testRun === 'boolean' ? b.testRun : was?.testRun ?? true, payee: b.payee != null ? clean(b.payee, 120) : was?.payee || '',
      startsOn: b.startsOn !== undefined ? String(b.startsOn || '') : was?.startsOn ?? today().slice(0, 7) + '-01' };
    if (!isDay(now.startsOn)) throw no(400, 'Pick the date their pay starts');
    if (!now.testRun && !now.payee) throw no(400, 'Before the test run ends, enter the Zoho Books vendor the bill is made to');
    await query(`INSERT INTO pay_reps (user_id, seats, items, active, test_run, books_payee, updated_by, starts_on) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT (user_id) DO UPDATE SET seats = EXCLUDED.seats, items = EXCLUDED.items, active = EXCLUDED.active, test_run = EXCLUDED.test_run,
        books_payee = EXCLUDED.books_payee, starts_on = EXCLUDED.starts_on, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [userId, JSON.stringify(seats), JSON.stringify(items), now.active, now.testRun, now.payee || null, req.user.id, now.startsOn]);
    const before = was ? { seats: was.seats, items: was.items, active: was.active, testRun: was.testRun, payee: was.payee, startsOn: was.startsOn } : null;
    if (JSON.stringify(before) !== JSON.stringify(now)) await audit(req.user.id, 'pay.rep.set', { rep: userId, before, after: now }, req.ip);
    res.json({ ok: true });
  }));

  /** A standing mileage rate for one person (a rep who hires a driver). Blank follows everyone's. */
  r.put('/hub/pay/reps/:id/mileage', ...guard('review'), run(async (req, res) => {
    notSelf(req, req.params.id);
    const rep = await onPlan(req.params.id), v = req.body?.rate, rate = v == null || v === '' ? null : Number(v);
    if (rate != null && !(rate > 0 && rate < 10)) throw no(400, 'The mileage rate is dollars a mile, like 0.70');
    await query('UPDATE pay_reps SET mileage_rate = $2, updated_at = now(), updated_by = $3 WHERE user_id = $1', [rep.userId, rate, req.user.id]);
    await audit(req.user.id, 'pay.mileage.set', { rep: rep.userId, before: { rate: rep.mileageRate }, after: { rate } }, req.ip);
    res.json({ ok: true });
  }));

  r.get('/hub/pay/rates', ...guard('review'), run(async (req, res) => {
    const names = await nameMap();
    res.json({ canEdit: req.pay.approve, rates: (await loadRates()).reverse().map(x => ({ ...x, by: names[x.by] || '', who: x.userId ? names[x.userId] || '' : '' })),
      people: (await query('SELECT user_id FROM pay_reps')).map(x => ({ userId: x.user_id, name: names[x.user_id] || '' })) });
  }));
  /** One or many: { rates: [{ item, rate, cap, from, userId }] }. Rows are added, never changed, so the history stays. */
  r.post('/hub/pay/rates', ...guard('approve'), run(async (req, res) => {
    const list = Array.isArray(req.body?.rates) ? req.body.rates.slice(0, 100) : [];
    if (!list.length) throw no(400, 'Enter a rate');
    const num = (v, what) => { if (v == null || v === '') return null; const n = Number(v); if (!Number.isFinite(n) || n < 0 || n > 1e6) throw no(400, `${what} is not a number`); return n; };
    const rows = [];
    for (const x of list) {
      const item = itemBy[x.item];
      if (!item || !item.seats.length) throw no(400, `There is no pay item "${clean(x.item, 40)}"`);
      if (!isDay(x.from)) throw no(400, `${item.name}: pick the date it starts`);
      const rate = num(x.rate, `${item.name}: the rate`), cap = num(x.cap, `${item.name}: the limit`);
      if (cap != null && !Number.isInteger(cap)) throw no(400, `${item.name}: the limit has to be a whole number`);
      if (cap != null && !item.per) throw no(400, `${item.name} has no limit to set`);
      if (rate == null && !x.userId) throw no(400, `${item.name}: enter a rate`);
      if (x.userId) { notSelf(req, x.userId); await onPlan(x.userId); }
      rows.push([item.key, x.userId || null, rate, cap, x.from, req.user.id]);
    }
    for (const row of rows) {
      const before = rateAt(await loadRates(), row[0], row[1], row[4]);
      await query('INSERT INTO pay_rates (item, user_id, rate, cap, starts_on, set_by) VALUES ($1,$2,$3,$4,$5,$6)', row);
      await audit(req.user.id, 'pay.rate.set', { item: row[0], rep: row[1] || undefined, before, after: { rate: row[2], cap: row[3] }, from: row[4] }, req.ip);
    }
    for (const x of await query('SELECT user_id FROM pay_reps')) await reprice(x.user_id);
    res.status(201).json({ ok: true, added: rows.length });
  }));

  r.get('/hub/pay/settings', ...guard('review'), run(async (req, res) => {
    const c = await conf();
    res.json({ ...c, canEdit: req.pay.owner, people: (await q.allUsers()).filter(u => u.active !== false).map(u => ({ userId: u.id, name: u.name })).sort((a, b) => a.name.localeCompare(b.name)) });
  }));
  r.put('/hub/pay/settings', ...guard('owner'), run(async (req, res) => {
    const b = req.body || {}, was = await conf(), ids = new Set((await q.allUsers()).filter(u => u.active !== false).map(u => u.id));
    const list = (v, old) => (Array.isArray(v) ? [...new Set(v.map(String))].filter(id => ids.has(id)) : old);
    const now = { reviewers: list(b.reviewers, was.reviewers), approvers: list(b.approvers, was.approvers),
      ceiling: b.ceiling === undefined ? was.ceiling : Math.max(0, Number(b.ceiling) || 0), yearStart: b.yearStart === undefined ? was.yearStart : Number(b.yearStart) };
    if (!Number.isInteger(now.yearStart) || now.yearStart < 1 || now.yearStart > 12) throw no(400, 'Pick the month the pay year starts');
    await q.setSetting('payReviewers', JSON.stringify(now.reviewers));
    await q.setSetting('payApprovers', JSON.stringify(now.approvers));
    await q.setSetting('payCeiling', String(now.ceiling || ''));
    await q.setSetting('payYearStart', String(now.yearStart));
    await audit(req.user.id, 'pay.settings.set', { before: was, after: now }, req.ip);
    res.json({ ok: true });
  }));

  r.get('/hub/pay/log', ...guard('review'), run(async (req, res) => {
    const names = await nameMap();
    res.json((await query("SELECT id, user_id, action, detail, created_at FROM audit WHERE action LIKE 'pay.%' ORDER BY id DESC LIMIT 200")).map(a => {
      const d = parse(a.detail, {});
      return { id: a.id, at: a.created_at, by: names[a.user_id] || '', action: a.action, rep: names[d.rep] || '', item: itemBy[d.item]?.name || '', detail: d };
    }));
  }));

  require('./payproof').mount(r, { auth, wrap });
  require('./attend').mount(r, { guard, run, notSelf, onPlan });
  require('./payrun').mount(r, { guard, run, notSelf, onPlan, monthParam, netlifySite });
}

module.exports = { PAST, conf, lowCash, repOf, repOut, ruleFor, itemBy, settle, addEntry, reprice, spentIn, yearOf, nameMap, notify, rateAt, loadRates, monthOf, entryOut, quietly,
  util: { clean, long, day, isDay, isMonth, today, cents, sum, addDays, nextMonth, monthName, money, parse, esc, no, businessDays },
  mount, accessOf, fromActivity, noteAdded, fromLead, leadDecided, monthStart, ITEMS, SEATS, _businessDays: businessDays, _rateAt: rateAt };
