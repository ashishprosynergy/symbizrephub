/* Reads a whole pay plan pasted as lines: "name, value, limit". Rates and plan figures can be mixed; # starts a remark. */
export interface PlanPaste {
  rates: { item: string; rate: string; cap: string | null; from: string }[];
  plan: Record<string, unknown>;
  who: { ceiling?: string; yearStart?: number };
  /** What was understood besides the rates, in words, to look over before saving */
  figures: [string, string][];
  bad: string[];
}
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const TIERS = ['Seedling', 'Sapling', 'Bookshelf', 'Oak Tree'];
const SIMPLE: Record<string, [string, number]> = {       // name: [field, the most it can be]
  'support rep bonus target': ['bonusAt', 100], 'months to upgrade after a hand-off': ['upgradeMonths', 36], 'admin team bonus for each member': ['teamRate', 1000],
  'bonuses wait while cash is below': ['cashFloor', 1e7], 'zoho development budget': ['devCap', 1e7],
};
const STEPS = ['region first target', 'region second target', 'region third target'];
const day = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !isNaN(+new Date(v + 'T12:00:00'));

/** Phones turn ' into a curly one and add odd spaces; neither should matter */
const plain = (t: string) => t.replace(/[\u2018\u2019]/g, "'").replace(/[\u00a0\u202f]/g, ' ').replace(/\r\n?/g, '\n');

/* A link can carry the list after #plan=, so nothing has to be copied on a phone. That part of an address is never
   sent to a server. It is taken out of the address at once and only fills in the form: a person still looks and saves. */
const KEPT = 'symbizhub.planpaste', keep = (f: (s: Storage) => void) => { try { f(window.sessionStorage); } catch { /* storage is off */ } };
let held = '';
export function takePlanLink() {
  const m = window.location.hash.match(/^#plan=([\w-]{1,20000})$/);
  if (!m) return false;
  window.history.replaceState(null, '', window.location.pathname + window.location.search);
  try {
    held = new TextDecoder().decode(Uint8Array.from(atob(m[1].replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)));
    keep(s => s.setItem(KEPT, held));
    return true;
  } catch { return false; }
}
export const linkedPlan = () => { let t = held; if (!t) keep(s => { t = s.getItem(KEPT) || ''; }); return t; };
export const dropPlanLink = () => { held = ''; keep(s => s.removeItem(KEPT)); };

export function readPlan(text: string, items: { key: string; name: string; per: unknown }[], from: string): PlanPaste {
  const out: PlanPaste = { rates: [], plan: {}, who: {}, figures: [], bad: [] }, steps: string[] = ['', '', ''], prices: Record<string, string> = {}, seen = new Set<string>();
  let start = from, pricesFrom = '';
  for (const line of plain(text).split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'))) {
    const [name = '', value = '', cap = '', ...more] = line.split(/[,\t]/).map(s => s.trim()), low = name.toLowerCase(), n = value !== '' && Number(value) >= 0;
    const item = items.find(i => i.key === name || plain(i.name).toLowerCase() === low), tier = TIERS.find(t => `dues ${t}`.toLowerCase() === low);
    const one = !cap && !more.length, take = (top: number) => one && n && Number(value) <= top;
    let ok = !seen.has(low) && !more.length;
    seen.add(low);
    if (!ok) { /* the same name twice, or a number written with a comma in it: nothing is guessed */ }
    else if (item) { ok = n && (!cap || (!!item.per && /^\d+$/.test(cap))); if (ok) out.rates.push({ item: item.key, rate: value, cap: cap || null, from: '' }); }
    else if (low === 'rates start on') { ok = one && day(value); if (ok) start = value; }
    else if (low === 'dues start on') { ok = one && day(value); if (ok) pricesFrom = value; }
    else if (low === 'pay year starts in') { const m = MONTHS.indexOf(value.toLowerCase()); ok = one && m >= 0; if (ok) out.who.yearStart = m + 1; }
    else if (low === 'yearly ceiling') { ok = take(1e8); if (ok) out.who.ceiling = value; }
    else if (low === 'bank account in zoho books') { ok = one && !!value; if (ok) out.plan.cashAccount = value; }
    else if (STEPS.includes(low)) { ok = take(100); if (ok) steps[STEPS.indexOf(low)] = value; }
    else if (tier) { ok = take(1e7); if (ok) prices[tier] = value; }
    else if (SIMPLE[low]) { ok = take(SIMPLE[low][1]); if (ok) out.plan[SIMPLE[low][0]] = value; }
    else ok = false;
    if (!ok) out.bad.push(line); else if (!item) out.figures.push([name, value]);
  }
  for (const r of out.rates) r.from = start;
  if (steps.some(Boolean)) { if (steps.every(Boolean)) out.plan.steps = steps; else out.bad.push('The region targets need all three'); }
  if (Object.keys(prices).length) { if (pricesFrom) { out.plan.prices = prices; out.plan.pricesFrom = pricesFrom; } else out.bad.push('The dues need a line like: Dues start on, 2030-01-01'); }
  return out;
}
