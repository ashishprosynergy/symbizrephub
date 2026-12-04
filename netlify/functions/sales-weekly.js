'use strict';
/**
 * Scheduled: Mondays 12:30 UTC. Each person in the Symbiz Hub Sales workspace
 * gets their week: calls logged against the quota, follow-ups due, new leads
 * in their area (and, for managers and admins, the team's calls).
 * Sends nothing until a Sales admin switches it on (Sales → Settings).
 */
const { schedule } = require('@netlify/functions');
const { migrate, q } = require('../../src/db');

module.exports.handler = schedule('30 12 * * 1', async () => {
  try {
    await migrate();
    if (!(await q.claimRun('sales-weekly'))) { console.log('[sales-weekly] already ran today'); return { statusCode: 200 }; }
    const out = await require('../../src/hub/sales').runSalesWeekly({ site: process.env.URL || '' });
    console.log('[sales-weekly]', JSON.stringify(out));
    return { statusCode: 200 };
  } catch (e) {
    console.error('[sales-weekly] failed:', e.message);
    return { statusCode: 500 };
  }
});
