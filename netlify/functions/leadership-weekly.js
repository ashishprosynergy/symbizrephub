'use strict';
/**
 * Scheduled: Mondays 12:15 UTC. Leadership's admins get last week across every
 * department: the scorecards, who on the team needs a word, who used the apps.
 * Sends nothing until a Leadership admin switches it on (Leadership → Settings).
 */
const { schedule } = require('@netlify/functions');
const { migrate, q } = require('../../src/db');

module.exports.handler = schedule('15 12 * * 1', async () => {
  try {
    await migrate();
    if (!(await q.claimRun('leadership-weekly'))) { console.log('[leadership-weekly] already ran today'); return { statusCode: 200 }; }
    const out = await require('../../src/hub/leadership').runLeadershipWeekly({ site: process.env.URL || '' });
    console.log('[leadership-weekly]', JSON.stringify(out));
    return { statusCode: 200 };
  } catch (e) {
    console.error('[leadership-weekly] failed:', e.message);
    return { statusCode: 500 };
  }
});
