'use strict';
/**
 * Telling someone they have a private message, three ways:
 *
 *   bell    at once, in the hub's bell (one line per conversation, not one
 *           per message, so a burst of messages does not flood it)
 *   phone   at once, a notification on every device the person switched it
 *           on for (Web Push: Android/desktop browsers, and iPhone when the
 *           hub was added to the Home Screen)
 *   email   if a message is still unread 10 minutes later: one short email
 *           naming who wrote, never the message itself. Sent by the
 *           15-minute job, at most once per message.
 *
 * The push keys (VAPID) are made the first time they are needed and kept in
 * settings, so nothing has to be set up on the server for this to work.
 */
const { query, q } = require('../db');

const ORG = 'symbiz';
const NUDGE_AFTER_MIN = 10;

let wp = null, keysPromise = null;
function webpush() { if (!wp) wp = require('web-push'); return wp; }

/** The site's push keys, made once and kept */
async function vapidKeys() {
  if (!keysPromise) keysPromise = (async () => {
    const row = await q.getSetting('hubVapid');
    let keys = null;
    try { keys = row && JSON.parse(row.value); } catch { keys = null; }
    if (!keys || !keys.publicKey || !keys.privateKey) {
      keys = webpush().generateVAPIDKeys();
      // Two first calls at once: whichever is saved first wins, the other is read back
      await query('INSERT INTO settings (key,value) VALUES ($1,$2) ON CONFLICT (key) DO NOTHING', ['hubVapid', JSON.stringify(keys)]);
      keys = JSON.parse((await q.getSetting('hubVapid')).value);
    }
    return keys;
  })().catch(e => { keysPromise = null; throw e; });
  return keysPromise;
}

async function publicKey() { return (await vapidKeys()).publicKey; }

async function subscribe(userId, sub) {
  const endpoint = String(sub && sub.endpoint || '');
  const p256dh = String(sub && sub.keys && sub.keys.p256dh || ''), auth = String(sub && sub.keys && sub.keys.auth || '');
  if (!/^https:\/\//.test(endpoint) || !p256dh || !auth) throw Object.assign(new Error('That is not a push subscription'), { status: 400 });
  // One device, one row: signing in as someone else on it moves it to them
  await query('DELETE FROM hub_push WHERE endpoint = $1', [endpoint]);
  await query('INSERT INTO hub_push (org_id, user_id, endpoint, p256dh, auth) VALUES ($1,$2,$3,$4,$5)', [ORG, userId, endpoint, p256dh, auth]);
}
async function unsubscribe(userId, endpoint) {
  await query('DELETE FROM hub_push WHERE user_id = $1 AND endpoint = $2', [userId, String(endpoint || '')]);
}
async function devices(userId) {
  const [row] = await query('SELECT COUNT(*)::int AS c FROM hub_push WHERE user_id = $1', [userId]);
  return row ? Number(row.c) : 0;
}

/** A notification to every device this person switched on. Devices that are gone are forgotten. */
async function pushTo(userId, payload) {
  const subs = await query('SELECT * FROM hub_push WHERE user_id = $1', [userId]);
  if (!subs.length) return 0;
  const keys = await vapidKeys();
  const site = process.env.URL || 'https://symbizrep.netlify.app';
  const opts = { vapidDetails: { subject: site, publicKey: keys.publicKey, privateKey: keys.privateKey }, TTL: 24 * 3600, timeout: 5000 };
  let sent = 0;
  await Promise.all(subs.map(async s => {
    try {
      await webpush().sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload), opts);
      sent++;
    } catch (e) {
      if (e && (e.statusCode === 404 || e.statusCode === 410)) await query('DELETE FROM hub_push WHERE id = $1', [s.id]).catch(() => {});
      else console.error('[push]', e && (e.statusCode || e.message));
    }
  }));
  return sent;
}

/** Right after a message is sent: the bell, then the phone */
async function onNewMessage(msg, fromName) {
  const link = '/messages/' + msg.from_id;
  // The bell keeps one unread line per conversation, brought up to date
  // Add the new line, then clear older unread ones: two messages landing together still leave one line
  const [row] = await query('INSERT INTO hub_notifications (org_id, user_id, ws, text, link) VALUES ($1,$2,NULL,$3,$4) RETURNING id',
    [ORG, msg.to_id, `${fromName} sent you a message`, link]);
  await query('DELETE FROM hub_notifications WHERE user_id = $1 AND link = $2 AND read_at IS NULL AND id < $3', [msg.to_id, link, row.id]);
  const preview = String(msg.body).replace(/\s+/g, ' ').slice(0, 120);
  await pushTo(msg.to_id, { title: fromName, body: preview, url: '/hub' + link, tag: 'dm-' + msg.from_id });
}

/** Read now: the bell line for that conversation goes too */
async function onRead(meId, otherId) {
  await query('UPDATE hub_notifications SET read_at = now() WHERE user_id = $1 AND link = $2 AND read_at IS NULL', [meId, '/messages/' + otherId]);
}

/**
 * The 15-minute job: messages still unread 10 minutes after they were sent
 * get their reader one email, naming who wrote (not what). Each message is
 * only ever counted in one email.
 */
async function runDmNudge({ site = process.env.URL || '', dryRun = false } = {}) {
  const rows = await query(`SELECT id, from_id, to_id FROM hub_dm WHERE org_id = $1 AND read_at IS NULL AND deleted = FALSE AND notified_at IS NULL
      AND created_at < now() - interval '${NUDGE_AFTER_MIN} minutes' AND created_at > now() - interval '3 days' ORDER BY id LIMIT 2000`, [ORG]);
  if (!rows.length) return { emails: 0 };
  const users = await q.allUsers();
  const byId = new Map(users.map(u => [u.id, u]));
  const byTo = new Map();
  for (const r of rows) { if (!byTo.has(r.to_id)) byTo.set(r.to_id, []); byTo.get(r.to_id).push(r); }
  let emails = 0;
  for (const [to, list] of byTo) {
    const u = byId.get(to);
    const ids = list.map(r => r.id);
    // Marked first: a second run at the same moment finds nothing left to send
    const marks = ids.map((_, i) => '$' + (i + 1)).join(',');
    const claimed = await query(`UPDATE hub_dm SET notified_at = now() WHERE id IN (${marks}) AND notified_at IS NULL RETURNING id`, ids);
    if (!claimed.length || !u || !u.email || u.active === false) continue;
    const from = [...new Set(list.map(r => (byId.get(r.from_id) || {}).name || 'Someone'))];
    const who = from.length === 1 ? from[0] : from.length === 2 ? `${from[0]} and ${from[1]}` : `${from[0]}, ${from[1]} and ${from.length - 2} more`;
    const n = claimed.length;
    const link = (site || '') + '/hub/messages' + (from.length === 1 ? '/' + list[0].from_id : '');
    const subject = `${who} sent you ${n === 1 ? 'a message' : n + ' messages'} in Symbiz Hub`;
    if (!dryRun) await require('../reminders').queueEmail(u.email, subject, nudgeHtml({ name: u.name, who, n, link }), { userId: to, kind: 'hub-dm' });
    emails++;
  }
  return { emails };
}

const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function nudgeHtml({ name, who, n, link }) {
  return `<div style="font-family:Arial,Helvetica,sans-serif;max-width:520px;margin:0 auto;color:#1E2A20;line-height:1.5">
  <p style="font-size:15px">Hi ${esc(String(name || '').split(' ')[0] || 'there')},</p>
  <p style="font-size:15px"><strong>${esc(who)}</strong> sent you ${n === 1 ? 'a private message' : n + ' private messages'} in Symbiz Hub that you have not read yet.</p>
  <p style="margin:22px 0"><a href="${esc(link)}" style="display:inline-block;padding:11px 20px;border:2px solid #2E5132;border-radius:8px;color:#2E5132;font-weight:bold;text-decoration:none">Read ${n === 1 ? 'it' : 'them'} in Symbiz Hub</a></p>
  <p style="font-size:13px;color:#5A6455">Messages are private: only you and the sender can read them, so this email does not include them.
  For a notification on your phone instead, open Messages in the hub and choose "Turn on phone notifications".</p></div>`;
}

module.exports = { publicKey, subscribe, unsubscribe, devices, pushTo, onNewMessage, onRead, runDmNudge, NUDGE_AFTER_MIN };
