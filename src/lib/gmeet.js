'use strict';
/**
 * Google Meet for meetings set up in the hub (Jeremy, 16 Dec: Google Meet,
 * owned by accounting@symbiz.org). When someone schedules a meeting or an L10
 * without a link, the hub asks a short Apps Script running in that Google
 * account to put it on the account's calendar with a Meet link, and invite
 * the team. Moving or removing the meeting in the hub moves or removes it there.
 *
 * Apps Script rather than Google sign-in: no Google Cloud project, nothing to
 * pay for, and nothing that expires. Connected from Leadership → Settings →
 * Google Meet. If it is not connected, or Google says no, the meeting is still
 * saved and a link can be pasted in by hand, as before.
 */
const crypto = require('crypto');
const KEY = 'gmeet';                 // { url, email, at }

async function state() {
  const { q } = require('../db');
  try { return JSON.parse((await q.getSetting(KEY))?.value || 'null'); } catch { return null; }
}
async function scriptKey() {
  const { q, setting } = require('../db');
  let k = await setting('gmeet_script_key', '');
  if (!k) { k = crypto.randomBytes(18).toString('hex'); await q.setSetting('gmeet_script_key', k); }
  return k;
}

async function scriptSource() {
  const k = await scriptKey();
  return `// Symbiz Hub meetings: puts each meeting set up in the hub on this account's
// calendar with a Google Meet link, and invites the team.
// 1. At script.google.com: New project, paste this in place of everything there.
// 2. On the left, Services (+) → Google Calendar API → Add.
// 3. Deploy → New deployment → Web app. Execute as: Me. Who has access: Anyone.
// 4. Copy the Web app URL into Symbiz Hub (Leadership → Settings → Google Meet).
// The key below is what the hub sends; keep it private.
const KEY = '${k}';
const VERSION = 1;

function doPost(e) {
  try {
    const b = JSON.parse(e.postData.contents);
    if (b.key !== KEY) return reply({ ok: false, error: 'Wrong key' });
    if (typeof Calendar === 'undefined') return reply({ ok: false, error: 'Add the Google Calendar API service: Services (+) on the left, Google Calendar API, Add. Then deploy a new version.' });
    const me = Session.getEffectiveUser().getEmail();
    if (b.action === 'ping') return reply({ ok: true, email: me, version: VERSION });
    const guests = (b.guests || []).map(function (x) { return { email: x }; });
    if (b.action === 'create') {
      const made = Calendar.Events.insert({
        summary: b.title, description: b.notes || '',
        start: { dateTime: b.start, timeZone: b.timeZone || undefined }, end: { dateTime: b.end, timeZone: b.timeZone || undefined },
        recurrence: b.recurrence || undefined,
        attendees: guests,
        conferenceData: { createRequest: { requestId: Utilities.getUuid(), conferenceSolutionKey: { type: 'hangoutsMeet' } } },
      }, 'primary', { conferenceDataVersion: 1, sendUpdates: guests.length ? 'all' : 'none' });
      return reply({ ok: true, id: made.id, link: made.hangoutLink || meetOf(made), email: me });
    }
    if (b.action === 'update') {
      Calendar.Events.patch({ summary: b.title, description: b.notes || '', start: { dateTime: b.start }, end: { dateTime: b.end } },
        'primary', b.id, { sendUpdates: 'all' });
      return reply({ ok: true });
    }
    if (b.action === 'delete') {
      try { Calendar.Events.remove('primary', b.id, { sendUpdates: 'all' }); } catch (err) { /* already gone */ }
      return reply({ ok: true });
    }
    return reply({ ok: false, error: 'Unknown action' });
  } catch (err) {
    return reply({ ok: false, error: String(err) });
  }
}

function meetOf(ev) {
  const points = (ev.conferenceData && ev.conferenceData.entryPoints) || [];
  for (let i = 0; i < points.length; i++) if (points[i].entryPointType === 'video') return points[i].uri;
  return '';
}

function reply(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
`;
}

async function callScript(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(body),
    redirect: 'follow', signal: AbortSignal.timeout(20000) });
  const text = await res.text();
  let out = null; try { out = JSON.parse(text); } catch { out = null; }
  if (!out) {
    if (res.status === 403 || /Access denied/i.test(text)) {
      throw new Error('Google said "Access denied". In the script: Deploy → Manage deployments → Edit → Who has access: Anyone → Version: New version → Deploy.');
    }
    throw new Error(/accounts\.google\.com|ServiceLogin|Sign in/i.test(text)
      ? 'Google asked for a sign-in. In the deployment, set "Who has access" to "Anyone", then copy the new web app URL.'
      : `The script did not answer as expected (${res.status}). Check it was deployed as a Web app.`);
  }
  if (!out.ok) throw new Error(out.error === 'Wrong key' ? 'The script has a different key. Copy the script from the hub again and deploy a new version.' : `Google Meet: ${out.error}`);
  return out;
}

async function connect(url) {
  const u = String(url || '').trim();
  if (!/^https:\/\/script\.google\.com\/(a\/[^/]+\/)?macros\/s\/[\w-]+\/exec$/.test(u)) {
    throw new Error('Paste the Web app URL from the deployment: it starts https://script.google.com/macros/s/ and ends /exec');
  }
  const out = await callScript(u, { key: await scriptKey(), action: 'ping' });
  const { q } = require('../db');
  await q.setSetting(KEY, JSON.stringify({ url: u, email: out.email || '', at: new Date().toISOString() }));
  return { email: out.email || '' };
}
async function disconnect() { const { q } = require('../db'); await q.setSetting(KEY, 'null'); }
async function connected() { const s = await state(); return !!(s && s.url); }

const span = (startsAt, minutes) => {
  const s = new Date(startsAt);
  return { start: s.toISOString(), end: new Date(+s + (Number(minutes) || 60) * 60000).toISOString() };
};

/* A weekly meeting (the L10): the next such day and time on Eastern clocks, repeating every week.
   Google is given the wall-clock time and the time zone, so it stays put when the clocks change. */
const TZ = 'America/New_York';
const DAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
function weeklySpan({ day, time }, minutes, now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(now).map(p => [p.type, p.value]));
  const today = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday);
  let ahead = (day - today + 7) % 7;
  if (ahead === 0 && `${parts.hour}:${parts.minute}` >= time) ahead = 7;
  const d = new Date(Date.UTC(+parts.year, +parts.month - 1, +parts.day + ahead));
  const date = d.toISOString().slice(0, 10);
  const [h, m] = time.split(':').map(Number), total = h * 60 + m + (Number(minutes) || 60);
  const endDate = new Date(Date.UTC(+parts.year, +parts.month - 1, +parts.day + ahead + Math.floor(total / 1440))).toISOString().slice(0, 10);
  const hhmm = n => `${String(Math.floor(n / 60) % 24).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;
  return { start: `${date}T${time}:00`, end: `${endDate}T${hhmm(total % 1440)}:00`, timeZone: TZ, recurrence: [`RRULE:FREQ=WEEKLY;BYDAY=${DAYS[day]}`] };
}

/** A calendar event with a Meet link. Returns { id, link } or null when not connected. */
async function create({ title, startsAt, weekly, minutes, notes, guests }) {
  const s = await state();
  if (!s || !s.url) return null;
  const out = await callScript(s.url, { key: await scriptKey(), action: 'create', title, notes: notes || '',
    ...(weekly ? weeklySpan(weekly, minutes) : span(startsAt, minutes)), guests: [...new Set((guests || []).filter(Boolean).map(g => String(g).toLowerCase()))] });
  return out.link ? { id: out.id, link: out.link } : null;
}
async function update(id, { title, startsAt, minutes, notes }) {
  const s = await state();
  if (!s || !s.url || !id) return;
  await callScript(s.url, { key: await scriptKey(), action: 'update', id, title, notes: notes || '', ...span(startsAt, minutes) });
}
async function remove(id) {
  const s = await state();
  if (!s || !s.url || !id) return;
  await callScript(s.url, { key: await scriptKey(), action: 'delete', id });
}

module.exports = { state, scriptSource, connect, disconnect, connected, create, update, remove, weeklySpan };
