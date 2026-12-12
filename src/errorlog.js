'use strict';
/**
 * Error monitoring, kept in our own database: every server fault (500s and
 * Zoho failures) and every crash in someone's browser is written down with
 * where it happened and who saw it, and Leadership admins read them on
 * Leadership → System health. Nothing goes to an outside service.
 *
 * Writing never throws and never slows the answer: a fault while logging a
 * fault is dropped. Old entries are cleared after 30 days.
 */
const crypto = require('crypto');

const clip = (v, n) => String(v == null ? '' : v).slice(0, n);
/* The same fault in the same place is one line on the report, however many
   times it happens: numbers and ids are taken out before comparing. */
const fingerprint = (source, place, message) => crypto.createHash('sha1')
  .update([source, String(place || '').replace(/\/[0-9A-Za-z_-]{6,}/g, '/:id'), String(message || '').replace(/\d+/g, '#')].join('|'))
  .digest('hex').slice(0, 16);

let recent = [];                       // per instance: stops one fault in a loop flooding the table
function record({ source, status, place, message, stack, userId }) {
  try {
    const fp = fingerprint(source, place, message);
    const now = Date.now();
    recent = recent.filter(r => now - r.at < 60000);
    if (recent.filter(r => r.fp === fp).length >= 5) return Promise.resolve();
    recent.push({ fp, at: now });
    const { query } = require('./db');
    const write = query(`INSERT INTO error_log (source, status, place, message, stack, user_id, fingerprint) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [clip(source, 20), status || null, clip(place, 300), clip(message, 2000) || 'Unknown error', clip(stack, 4000) || null, userId || null, fp]);
    if (Math.random() < 0.02) query("DELETE FROM error_log WHERE at < now() - interval '30 days'").catch(() => {});
    return write.catch(() => {});
  } catch (_) { return Promise.resolve(); }
}

/** Faults grouped: how often, when first and last, how many people, and the latest details */
async function summary(days = 7) {
  const { query } = require('./db');
  const d = Math.max(1, Math.min(30, Number(days) || 7));
  const rows = await query(`SELECT fingerprint, source, status, place, message, stack, user_id, at FROM error_log
    WHERE at > $1 ORDER BY at DESC LIMIT 5000`, [new Date(Date.now() - d * 86400e3).toISOString()]);
  const groups = new Map();
  for (const r of rows) {
    let g = groups.get(r.fingerprint);
    if (!g) groups.set(r.fingerprint, g = { id: r.fingerprint, source: r.source, status: r.status, count: 0, people: new Set(),
      first: r.at, last: r.at, place: r.place || '', message: r.message, stack: r.stack || '' });
    g.count++; g.first = r.at; if (r.user_id) g.people.add(r.user_id);
  }
  const list = [...groups.values()].slice(0, 100).map(g => ({ ...g, people: g.people.size }));
  return { days: d, total: rows.length, capped: rows.length === 5000, groups: list };
}

module.exports = { record, summary, fingerprint };
