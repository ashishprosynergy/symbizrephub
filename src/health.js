'use strict';
/**
 * Growth Ring health reports, from two places in Zoho CRM:
 *
 *  - Growth_Ring_Group_Scores: what the Symbiz portal sends when a facilitator
 *    submits the report. Most of its numbers are POINTS, not counts.
 *  - Growth_Ring_Meetings_N: the meeting record the office types the report's
 *    totals into (members present, goals set, goals made).
 *
 * The portal does not always send its score (Dec 2026: 45 reports from Oct-Dec
 * never reached CRM), so a ring counts as reported when either one exists, and
 * a meeting with numbers but no score is "score pending".
 *
 * Point rules, checked against live records where both sides exist:
 *   Goals_Achieved      = 20 per goal made − 10 per goal missed
 *   Members_Not_Attended = 20 per member absent
 * Member_Attended and Goals_Set are plain counts.
 */

const DAY = 86400000;
const addDays = (d, n) => new Date(Date.parse(d + 'T12:00:00Z') + n * DAY).toISOString().slice(0, 10);
const num = v => (v === null || v === undefined || v === '' || isNaN(Number(v))) ? null : Number(v);
const whole = v => (v !== null && Number.isInteger(v)) ? v : null;

/** The calendar day in US Eastern time, which is when the groups meet. */
function easternDate(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return String(iso || '').slice(0, 10);
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York',
    year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

/** Counts worked back from the portal's points, or null when they don't fit. */
function countsFromScore(s) {
  const set = num(s.Goals_Set), pts = num(s.Goals_Achieved), absentPts = num(s.Members_Not_Attended);
  let made = null;
  if (set !== null && pts !== null) {
    const m = (pts + 10 * set) / 30;
    if (Number.isInteger(m) && m >= 0 && m <= set) made = m;
  }
  return {
    attended: whole(num(s.Member_Attended)),
    absent: absentPts === null ? null : whole(absentPts / 20),
    goalsSet: whole(set),
    goalsMade: made,
  };
}

/** The portal sometimes stores the ring's total as the member average. */
function averageLooksWrong(s) {
  const avg = num(s.Member_Average), total = num(s.Total_Points), att = num(s.Member_Attended);
  return avg !== null && total !== null && total !== 0 && att !== null && att > 1 && avg === total;
}

/**
 * One score per ring per date. Keeps the one the portal sent (it has a
 * Health_Report_Id), else the newest; counts the others as hidden.
 */
function dedupeScores(rows) {
  const groups = new Map();
  rows.forEach(s => {
    const ring = s.Growth_Ring_Group && s.Growth_Ring_Group.id;
    const date = String(s.Date || s.Created_Time || '').slice(0, 10);
    if (!ring || !date) return;
    const k = ring + '|' + date;
    (groups.get(k) || groups.set(k, []).get(k)).push(s);
  });
  return [...groups.values()].map(list => {
    list.sort((a, b) => (b.Health_Report_Id ? 1 : 0) - (a.Health_Report_Id ? 1 : 0)
      || String(b.Created_Time || '').localeCompare(String(a.Created_Time || '')));
    return { ...list[0], _hidden: list.length - 1 };
  });
}

/** A meeting record the office has typed report numbers into. */
function meetingHasNumbers(m) {
  return num(m.Total_Goals_Set) !== null || num(m.Total_Goals_Achieved) !== null || num(m.Members_Attended) !== null;
}

/**
 * Pair each score with the meeting it reports on: same ring, held up to 14 days
 * before the report or the day after it, the closest one, each meeting once.
 * Returns rows, newest first:
 *   { date, meetingDate, meetingId, scoreId, pending, hiddenDuplicates,
 *     attended, absent, goalsSet, goalsMade, rating, countsFrom,
 *     points: { goals, vision, visionNot, stories, symbuzz, dev, newMembers, average, total }, averageHidden }
 */
function combine(scoreRows, meetingRows) {
  const scores = dedupeScores(scoreRows);
  const meetings = meetingRows
    .filter(m => m.Growth_Ring_Group && m.Growth_Ring_Group.id && m.Meeting_Datetime && !/^cancel/i.test(m.Meeting_Status || ''))
    .map(m => ({ ...m, _ring: String(m.Growth_Ring_Group.id), _date: easternDate(m.Meeting_Datetime) }));
  const used = new Set();
  const out = [];

  scores.sort((a, b) => String(a.Date).localeCompare(String(b.Date))).forEach(s => {
    const ring = String(s.Growth_Ring_Group.id);
    const date = String(s.Date || s.Created_Time).slice(0, 10);
    const lo = addDays(date, -14), hi = addDays(date, 1);
    const cands = meetings.filter(m => m._ring === ring && !used.has(m.id) && m._date >= lo && m._date <= hi && meetingHasNumbers(m));
    cands.sort((a, b) => Math.abs(Date.parse(a._date) - Date.parse(date)) - Math.abs(Date.parse(b._date) - Date.parse(date)));
    const m = cands[0] || null;
    if (m) used.add(m.id);
    const c = countsFromScore(s);
    const fromMeeting = m && {
      attended: whole(num(m.Members_Attended)),
      goalsSet: whole(num(m.Total_Goals_Set)),
      goalsMade: whole(num(m.Total_Goals_Achieved)),
    };
    const badAvg = averageLooksWrong(s);
    out.push({
      ringId: ring,
      ringName: (s.Growth_Ring_Group && s.Growth_Ring_Group.name) || (m && m.Growth_Ring_Group.name) || '',
      date, meetingDate: m ? m._date : null, meetingId: m ? m.id : null, scoreId: s.id,
      pending: false, hiddenDuplicates: s._hidden || 0,
      attended: fromMeeting && fromMeeting.attended !== null ? fromMeeting.attended : c.attended,
      absent: c.absent,
      goalsSet: fromMeeting && fromMeeting.goalsSet !== null ? fromMeeting.goalsSet : c.goalsSet,
      goalsMade: fromMeeting && fromMeeting.goalsMade !== null ? fromMeeting.goalsMade : c.goalsMade,
      rating: m ? num(m.Average_Meeting_Rating) : null,
      countsFrom: fromMeeting ? 'meeting' : 'score',
      points: {
        goals: num(s.Goals_Achieved), vision: num(s.Vision_Statements_Memorized), visionNot: num(s.Members_w_o_Vision_Memorized),
        stories: num(s.Symbiz_Core_Value_Stories), symbuzz: num(s.Symbuzz_Extra_Posts_Entered),
        dev: num(s.Dev_Resources_Assignments_Completed), newMembers: num(s.New_Members_Added),
        average: badAvg ? null : num(s.Member_Average), total: num(s.Total_Points),
      },
      averageHidden: badAvg,
    });
  });

  meetings.filter(m => !used.has(m.id) && meetingHasNumbers(m)).forEach(m => out.push({
    ringId: m._ring, ringName: m.Growth_Ring_Group.name || '',
    date: m._date, meetingDate: m._date, meetingId: m.id, scoreId: null,
    pending: true, hiddenDuplicates: 0,
    attended: whole(num(m.Members_Attended)), absent: null,
    goalsSet: whole(num(m.Total_Goals_Set)), goalsMade: whole(num(m.Total_Goals_Achieved)),
    rating: num(m.Average_Meeting_Rating), countsFrom: 'meeting',
    points: null, averageHidden: false,
  }));

  return out.sort((a, b) => b.date.localeCompare(a.date));
}

const SCORE_FIELDS = `Growth_Ring_Group, Date, Created_Time, Health_Report_Id, Member_Attended, Members_Not_Attended,
  Goals_Set, Goals_Achieved, Vision_Statements_Memorized, Members_w_o_Vision_Memorized, Symbiz_Core_Value_Stories,
  Symbuzz_Extra_Posts_Entered, Dev_Resources_Assignments_Completed, New_Members_Added, Member_Average, Total_Points`;
const MEETING_FIELDS = `Growth_Ring_Group, Meeting_Datetime, Meeting_Status, Members_Attended, Total_Goals_Set,
  Total_Goals_Achieved, Average_Meeting_Rating`;

/**
 * Read both modules for some rings (or every ring when ringIds is null) since
 * a date, and combine them. Meetings are read two weeks further back so a
 * report on the first day still finds its meeting.
 */
async function load(zoho, meetingModule, ringIds, since) {
  const ids = ringIds && ringIds.map(i => `'${String(i).replace(/[^0-9]/g, '')}'`);
  const batches = ids ? Array.from({ length: Math.ceil(ids.length / 50) }, (_, i) => ids.slice(i * 50, i * 50 + 50)) : [null];
  if (ids && !ids.length) return [];
  const ringFilter = b => b ? `Growth_Ring_Group in (${b.join(',')}) and ` : '';
  const [scores, meetings] = await Promise.all([
    Promise.all(batches.map(b => zoho.coql(
      `select ${SCORE_FIELDS} from Growth_Ring_Group_Scores where (${ringFilter(b)}Date >= '${since}') limit 200`))),
    Promise.all(batches.map(b => zoho.coql(
      `select ${MEETING_FIELDS} from ${meetingModule}
       where (${ringFilter(b)}Meeting_Datetime >= '${addDays(since, -14)}T00:00:00+00:00') limit 200`))),
  ]);
  // The extra two weeks of meetings are only there to be matched
  return combine(scores.flat(), meetings.flat()).filter(r => r.date >= since);
}

/**
 * Fill a blank average rating from the members' own ratings (Keturah, 16 Dec).
 * Since July 2026 the average box on the meeting is left empty, though each
 * member's rating is typed into the Attendance_N lines. Changes rows in place;
 * a row so filled gets ratingFrom: 'members'.
 */
async function fillRatingsFromMembers(zoho, rows) {
  const need = rows.filter(r => r.rating === null && r.meetingId);
  if (!need.length) return rows;
  const ids = [...new Set(need.map(r => String(r.meetingId).replace(/[^0-9A-Za-z]/g, '')))];
  const batches = Array.from({ length: Math.ceil(ids.length / 50) }, (_, i) => ids.slice(i * 50, i * 50 + 50));
  const lines = (await Promise.all(batches.map(b => zoho.coql(
    `select Parent_Id, Meeting_Rating, Attended from Attendance_N where Parent_Id in (${b.map(i => `'${i}'`).join(',')}) limit 2000`)
    .catch(() => [])))).flat();
  const want = new Set(ids), by = new Map();
  lines.forEach(l => {
    const p = l.Parent_Id && String(l.Parent_Id.id), v = num(l.Meeting_Rating);
    if (!p || !want.has(p) || v === null || l.Attended === 'No') return;
    (by.get(p) || by.set(p, []).get(p)).push(v);
  });
  need.forEach(r => {
    const v = by.get(String(r.meetingId));
    if (v && v.length) { r.rating = Math.round(v.reduce((a, b) => a + b, 0) / v.length * 10) / 10; r.ratingFrom = 'members'; }
  });
  return rows;
}

/**
 * A ring meeting's full address (Keturah, 16 Dec: city and state alone aren't
 * enough). The meeting's own "Other" place when it has one, else the host's
 * address; nothing for a virtual meeting.
 */
function meetingAddress(z) {
  if (/virtual/i.test(z.Meeting_Location || '')) return '';
  const host = [z.Host_Street_Address, z.Host_City, [z.Host_State_Province, z.Host_Zip_Postal_Code].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  if (z.Meeting_Location === 'Other' || (z.Meeting_Location !== 'Host Address' && (z.Other_City || z.Other_Street))) {
    // The meeting's own address only. The host's town is used only when the
    // place has no town, state or zip at all, so a place with a street and a
    // zip never picks up the host's town in another state.
    const street = z.Other_Street && /\d/.test(z.Other_Street) ? z.Other_Street : '';
    const own = [z.Other_City, [z.Other_State, z.Other_Zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
    if (own) return [street, own].filter(Boolean).join(', ');
    const hostTown = [z.Host_City, [z.Host_State_Province, z.Host_Zip_Postal_Code].filter(Boolean).join(' ')].filter(Boolean).join(', ');
    if (street) return street;
    return z.Other_Street && !/to be determined|tbd/i.test(z.Other_Street) ? hostTown : '';
  }
  return host;
}

/**
 * Everything one meeting's health report holds, for the rep to read in full
 * (Keturah, 16 Dec): the meeting's own totals and answers, and each member's
 * line from the Attendance_N subform. The office's internal notes stay out.
 * Where the office left the average rating blank, it is worked out from the
 * members' own ratings.
 */
function fullReport(m) {
  const name = x => (x && x.name) || null;
  const text = v => (v === null || v === undefined || v === '') ? null : String(v);
  const members = (Array.isArray(m.Attendance_N) ? m.Attendance_N : []).map(a => ({
    name: name(a.Member), memberId: (a.Member && a.Member.id) || null,
    attended: a.Attended === 'Yes' ? true : a.Attended === 'No' ? false : null,
    facilitator: !!a.Facilitator,
    goalsSet: num(a.Goal_Set), goalsMade: num(a.Goal_Achieved), rating: num(a.Meeting_Rating),
  })).sort((a, b) => (b.attended === true) - (a.attended === true) || String(a.name).localeCompare(String(b.name)));
  const rated = members.filter(x => x.attended !== false).map(x => x.rating).filter(x => x !== null);
  const typed = num(m.Average_Meeting_Rating);
  const sum = k => members.some(x => x[k] !== null) ? members.reduce((t, x) => t + (x[k] || 0), 0) : null;
  return {
    meetingId: m.id,
    ringId: (m.Growth_Ring_Group && String(m.Growth_Ring_Group.id)) || null,
    ringName: name(m.Growth_Ring_Group),
    date: m.Meeting_Datetime ? easternDate(m.Meeting_Datetime) : null,
    status: text(m.Meeting_Status),
    facilitator: name(m.Group_Facilitator1) || name(m.Group_Facilitator),
    host: name(m.Host) || text(m.Other_Host),
    location: /virtual/i.test(m.Meeting_Location || '') ? 'Online'
      : meetingAddress(m) || [text(m.Other_City) || text(m.Host_City), text(m.Other_State) || text(m.Host_State_Province)].filter(Boolean).join(', ') || null,
    // A named place (a workshop, a restaurant) rather than a street address
    venue: m.Meeting_Location === 'Other' && m.Other_Street && !/\d/.test(m.Other_Street) && !/to be determined|tbd/i.test(m.Other_Street) ? m.Other_Street : null,
    resource: name(m.Development_Resource),
    groupSize: num(m.Total_Group_Members),
    attended: num(m.Members_Attended),
    goalsSet: num(m.Total_Goals_Set), goalsMade: num(m.Total_Goals_Achieved),
    rating: typed !== null ? typed : rated.length ? Math.round(rated.reduce((a, b) => a + b, 0) / rated.length * 10) / 10 : null,
    ratingFrom: typed !== null ? 'meeting' : rated.length ? 'members' : null,
    visionMemorized: num(m.Members_With_Symbiz_Vision_Memorized),
    bookImpact: num(m.Book_Impact_Completed_App_Made),
    coreValueStories: text(m.Symbiz_Core_Value_Stories),
    membersAdded: text(m.Members_Added_To_Group),
    newGroups: text(m.New_Groups_Started),
    notes: text(m.Health_Report_Notes),
    meetingNotes: text(m.Growth_Ring_Meeting_Notes),
    news: text(m.Growth_Ring_News),
    prayerRequests: text(m.Prayer_Requests_Post) || text(m.Symbuzz_Prayer_Requests),
    networking: text(m.Networking_Requests_Post) || text(m.Symbuzz_Networking),
    symbuzzReport: text(m.Symbuzz_Meeting_Report),
    members,
    memberTotals: { goalsSet: sum('goalsSet'), goalsMade: sum('goalsMade'),
      present: members.filter(x => x.attended === true).length, absent: members.filter(x => x.attended === false).length },
  };
}

module.exports = { meetingAddress, load, combine, fullReport, fillRatingsFromMembers, countsFromScore, averageLooksWrong, dedupeScores, meetingHasNumbers, easternDate };
