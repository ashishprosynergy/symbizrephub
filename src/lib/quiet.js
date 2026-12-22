'use strict';
/**
 * Overnight the every-15-minutes jobs run once an hour instead.
 *
 * Each run wakes the database, and the free database plan has a monthly
 * allowance of awake hours. From 03:00 to 10:59 UTC (11 pm to 7 am Eastern,
 * 10 pm to 6 am Central) nobody is using the app, so only the run on the hour
 * goes ahead. Daytime is unchanged: every 15 minutes.
 */
const QUIET_FROM = 3, QUIET_TO = 10;   // UTC hours, both included

function skipRun(now = new Date()) {
  const h = now.getUTCHours(), m = now.getUTCMinutes();
  return h >= QUIET_FROM && h <= QUIET_TO && m >= 5;   // a late start of the :00 run still counts
}

module.exports = { skipRun, QUIET_FROM, QUIET_TO };
