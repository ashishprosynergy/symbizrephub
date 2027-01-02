'use strict';
/**
 * Scheduled: every 15 minutes in the day, hourly overnight (src/lib/quiet.js). Safety net for the offline queue.
 *
 * The API flushes inline on push, so this only picks up items that failed
 * then — Zoho was down, a token hiccup, a network blip. Without it, a rep's
 * logged call could sit unsynced indefinitely.
 *
 * Each step runs on its own (Keturah, 18 Dec): a Zoho step that threw used to
 * end the whole run before the outbox, so exit-interview emails sat queued
 * from 19 Nov until Zoho was reconnected. Email goes first and nothing that
 * fails in one step stops the next.
 */
const { schedule } = require('@netlify/functions');
const { migrate } = require('../../src/db');

async function step(name, fn) {
  try {
    const out = await fn();
    if (out && Object.values(out).some(v => v && v !== 0)) console.log('[sync-flush]', name, JSON.stringify(out));
    return out;
  } catch (e) {
    console.error('[sync-flush]', name, 'failed:', e.message);
    try {
      await require('../../src/errorlog').record({ source: 'server', status: 500, place: 'sync-flush: ' + name, message: e.message, stack: e.stack });
    } catch (_) { /* the log must not stop the run */ }
    return { error: e.message };
  }
}

async function run() {
  await migrate();
  const reminders = require('../../src/reminders');
  // Emails first: they need nothing from Zoho
  await step('outbox', () => reminders.flushOutbox({ budgetMs: 5000 }));
  // Symbiz Hub: private messages still unread after 10 minutes get one email
  await step('message emails', () => require('../../src/hub/dmnotify').runDmNudge({ site: process.env.URL || '' }));
  await step('queue', () => require('../../src/sync').flushQueue({ limit: 300 }));
  // The live copy of Zoho: records changed since, and keeping Zoho's notifications switched on
  const mirror = require('../../src/mirror');
  await step('live copy', () => mirror.processQueue({ budgetMs: 7000 }));
  if (process.env.URL) await step('live updates', () => mirror.ensureWatch(process.env.URL).then(() => null));
  // Exit interview forms not yet in Zoho, Drive or the office's inbox
  await step('exit forms', () => require('../../src/exits').processExits({ budgetMs: 8000 }));
  // Zoho Books bills the accounting send did not get to in time
  const books = require('../../src/lib/books');
  if (await books.configured().catch(() => false)) await step('books', () => books.makeBills({ budgetMs: 12000 }));
  // On the 1st: last month's pay statements are ready to review
  await step('pay month', () => require('../../src/hub/pay').monthStart());
  // Who was at the rep meeting, once Google Meet's list is complete
  await step('rep meeting', () => require('../../src/hub/attend').readMeet());
  // Anything a step above queued gets its chance now, not in 15 minutes
  await step('outbox again', () => reminders.flushOutbox({ budgetMs: 4000 }));
}

module.exports.handler = schedule('*/15 * * * *', async () => {
  // Overnight, once an hour (src/lib/quiet.js): before anything touches the database
  if (require('../../src/lib/quiet').skipRun()) return { statusCode: 200 };
  try {
    await run();
    return { statusCode: 200 };
  } catch (e) {
    console.error('[sync-flush] failed:', e.message);
    return { statusCode: 500 };
  }
});
module.exports.run = run;
