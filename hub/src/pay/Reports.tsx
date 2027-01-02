import { useState } from 'react';
import { api } from '../api';
import { DateField } from '../datepick';
import { Card, ErrorBox, Loading, Picker, Select, Stat, fmtDate, useLoad } from '../ui';
import { MonthPick } from './MyPay';
import { money, useSave, type Office } from './types';
import { useUnsaved } from '../unsaved';

interface Row { id: number; who: string; item: string; date: string; about: string; reason: string; note: string }
interface MonthReport { month: string; monthName: string; total: number; people: { name: string; amount: number }[]; seats: { seat: string; amount: number }[]; items: { item: string; count: number; amount: number }[]; over: Row[]; late: Row[]; noProof: Row[] }
interface Quarter {
  year: number; quarter: number; from: string; to: string; pay: number; yearPay: number; ceiling: number | null; share: number | null; newDues: number; newDuesPaidOut: number; newDuesShare: number | null;
  renewal: { due: number; renewed: number; rate: number | null; firstDue: number; firstRenewed: number; firstRate: number | null }; devSpent: number | null; devCap: number | null; cash: { balance: number; at: string } | null; cashFloor: number | null; toCheck: number;
}
const share = (v: number | null) => v == null ? 'None yet' : `${v}%`;

export function Reports({ o }: { o: Office }) {
  const now = o.today.slice(0, 7), [month, setMonth] = useState(now), [q, setQ] = useState('');
  const m = useLoad(() => api<MonthReport>(`/hub/pay/report/month/${month}`), [month]), k = useLoad(() => api<Quarter>('/hub/pay/report/quarter' + (q ? `?q=${q}` : '')), [q]);
  const months = Array.from({ length: 13 }, (_, i) => { const d = new Date(now + '-15T12:00:00'); d.setMonth(d.getMonth() - i); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; });
  const d = m.data, t = k.data, here = t ? `${t.year}-${t.quarter}` : '';
  const quarters = t ? [...new Set([here, ...[0, 1].flatMap(y => [4, 3, 2, 1].map(n => `${new Date(o.today).getFullYear() - y}-${n}`))])].sort().reverse() : [];
  return (
    <>
      {m.error && <ErrorBox error={m.error} retry={m.reload} />}
      {!d ? !m.error && <Loading /> : <Card title={`${d.monthName}: ${money(d.total)}`} action={<MonthPick month={month} months={months} onChange={setMonth} />}>
        <div className="two"><Amounts title="By person" rows={d.people.map(p => [p.name, '', p.amount])} /><Amounts title="By seat" rows={d.seats.map(s => [o.seats.find(x => x.key === s.seat)?.name || 'Other', '', s.amount])} /></div>
        <Amounts title="By item" rows={d.items.map(i => [i.item, String(i.count), i.amount])} />
        <Listed title="Past a limit" rows={d.over} /><Listed title="Filed late" rows={d.late} /><Listed title="No proof noted" rows={d.noProof} />
      </Card>}
      {k.error && <ErrorBox error={k.error} retry={k.reload} />}
      {t && <Card title={`Quarter ${t.quarter} of the ${t.year} pay year`} action={<Select value={here} aria-label="Quarter" onChange={e => setQ(e.target.value)}>{quarters.map(x => <option key={x} value={x}>{x.split('-')[0]}, quarter {x.split('-')[1]}</option>)}</Select>}>
        <p className="small muted">{fmtDate(t.from)} to {fmtDate(t.to)}</p>
        <div className="stats">
          <Stat label="Plan pay this quarter" value={money(t.pay)} tone={t.share && t.pay > t.share ? 'warn' : undefined} hint={t.share ? `A quarter of the ceiling is ${money(t.share)}` : 'No ceiling set'} />
          <Stat label="Plan pay this year" value={money(t.yearPay)} tone={t.ceiling && t.yearPay > t.ceiling * 0.9 ? 'warn' : undefined} hint={t.ceiling ? `Of ${money(t.ceiling)}` : ''} />
          <Stat label="New members' dues" value={money(t.newDues)} hint={`${money(t.newDuesPaidOut)} paid out on them${t.newDuesShare == null ? '' : `, ${t.newDuesShare}%`}`} />
          <Stat label="Renewed" value={share(t.renewal.rate)} hint={`${t.renewal.renewed} of ${t.renewal.due} due`} />
          <Stat label="First renewals" value={share(t.renewal.firstRate)} hint={`${t.renewal.firstRenewed} of ${t.renewal.firstDue} due`} />
          <Stat label="Zoho development" value={t.devSpent == null ? 'Not entered' : money(t.devSpent)} tone={t.devCap && t.devSpent && t.devSpent > t.devCap * 0.9 ? 'warn' : undefined} hint={t.devCap ? `Of ${money(t.devCap)}` : 'No budget entered'} />
          <Stat label="Cash" value={t.cash ? money(t.cash.balance) : 'Not known'} tone={t.cashFloor && (!t.cash || t.cash.balance < t.cashFloor) ? 'warn' : undefined} hint={t.cashFloor ? `Bonuses wait below ${money(t.cashFloor)}` : 'No floor set'} />
        </div>
        {t.toCheck > 0 && <div className="note">{t.toCheck} {t.toCheck === 1 ? 'payment is' : 'payments are'} still to check, so these can change.</div>}
      </Card>}
    </>
  );
}
function Amounts({ title, rows }: { title: string; rows: [string, string, number][] }) {
  return <div><h3>{title}</h3>{!rows.length ? <p className="muted">Nothing paid.</p> : <div className="table-wrap"><table className="table"><tbody>{rows.map(([a, n, v]) => <tr key={a}><td>{a}</td>{n && <td className="num">{n}</td>}<td className="num">{money(v)}</td></tr>)}</tbody></table></div>}</div>;
}
function Listed({ title, rows }: { title: string; rows: Row[] }) {
  return <><h3>{title} ({rows.length})</h3>{rows.length > 0 && <div className="table-wrap"><table className="table"><tbody>{rows.map(r => <tr key={r.id}><td className="nowrap">{fmtDate(r.date)}</td><td>{r.who}</td><td>{r.item}<div className="small muted">{r.about}</div></td><td className="small muted pay-proof">{r.reason || r.note}</td></tr>)}</tbody></table></div>}</>;
}

interface Plan { bonusAt: number | null; steps: (number | null)[]; priceSets: { from: string; prices: Record<string, number> }[]; teamRate: number | null; teamShares: { userId: string; share: number }[]; upgradeMonths: number; cashAccount: string; cashFloor: number | null; devSpent: number | null; devCap: number | null }
const TIERS = ['Seedling', 'Sapling', 'Bookshelf', 'Oak Tree'];
/** The plan's own figures: targets, dues for each LifeStage, the Admin Team bonus, cash and the development budget */
export function PlanFigures({ canEdit, onPlan }: { canEdit: boolean; onPlan: { userId: string; name: string }[] }) {
  const { data, reload } = useLoad(() => api<{ plan: Plan }>('/hub/pay/checks'), []);
  const [f, setF] = useState<Record<string, string>>({});
  const [team, setTeam] = useState<{ userId: string; share: string }[] | null>(null);
  const [set, setSet] = useState<string | null>(null);          // which list of dues is open: its start date, or 'new'
  const { working, save, alert } = useSave();
  const [saved, setSaved] = useState(false);
  const dirty = Object.keys(f).length > 0 || !!team;
  useUnsaved(dirty, 'the plan figures');
  if (!data) return null;
  const p = data.plan, last = p.priceSets[p.priceSets.length - 1], open = set ?? last?.from ?? '', shown = p.priceSets.find(x => x.from === open)?.prices || (open === 'new' && last?.prices) || {};
  const was: Record<string, string> = { bonusAt: String(p.bonusAt ?? ''), s0: String(p.steps[0] ?? ''), s1: String(p.steps[1] ?? ''), s2: String(p.steps[2] ?? ''), upgradeMonths: String(p.upgradeMonths), cashAccount: p.cashAccount, teamRate: String(p.teamRate ?? ''), newFrom: '',
    cashFloor: String(p.cashFloor ?? ''), cash: '', devSpent: String(p.devSpent ?? ''), devCap: String(p.devCap ?? ''), ...Object.fromEntries(TIERS.map(t => ['t' + t, String(shown[t] ?? '')])) };
  const v = (k: string) => f[k] ?? was[k], shares = team || p.teamShares.map(x => ({ userId: x.userId, share: String(x.share) })), total = shares.reduce((t, x) => t + (Number(x.share) || 0), 0);
  const field = (k: string, label: string, hint?: string, type = 'number') => <label key={k}>{label}<input type={type} min={type === 'number' ? 0 : undefined} step={type === 'number' ? '0.01' : undefined} value={v(k)} disabled={!canEdit || working} onChange={e => setF(x => ({ ...x, [k]: e.target.value }))} />{hint && <span className="tiny muted">{hint}</span>}</label>;
  const pick = (to: string) => { setSet(to); setF(x => Object.fromEntries(Object.entries(x).filter(([k]) => !TIERS.some(t => k === 't' + t)))); };
  const setShare = (i: number, c: Partial<{ userId: string; share: string }>) => setTeam(shares.map((x, k) => (k === i ? { ...x, ...c } : x)));
  const dues = open === 'new' || TIERS.some(t => f['t' + t] !== undefined);
  const send = async (e: React.FormEvent) => { e.preventDefault();
    const json: Record<string, unknown> = { bonusAt: v('bonusAt'), steps: [v('s0'), v('s1'), v('s2')], upgradeMonths: v('upgradeMonths'), cashAccount: v('cashAccount'), cashFloor: v('cashFloor'), devSpent: v('devSpent'), devCap: v('devCap') };
    if (dues) { json.prices = Object.fromEntries(TIERS.map(t => [t, v('t' + t)])); json.pricesFrom = open === 'new' ? v('newFrom') || 'none' : open; }
    if (f.teamRate !== undefined) json.teamRate = f.teamRate;
    if (team) json.teamShares = team.filter(x => x.userId);
    if (f.cash) json.cash = f.cash;
    if (await save(() => api('/hub/pay/plan', { method: 'PUT', json }))) { setF({}); setTeam(null); setSet(null); setSaved(true); reload(); } };
  return <Card title="Plan figures"><form className="logcall" onSubmit={send}>{alert}{!canEdit && <p className="muted">Only a pay approver can change these.</p>}
    <h3>Year-end targets, % of members renewed</h3><div className="two">{field('bonusAt', 'Support rep bonus')}{field('s0', 'Region, first target')}{field('s1', 'Region, second target')}{field('s2', 'Region, third target')}</div>
    <h3>Dues for each LifeStage ($ a year)</h3><p className="small muted">An upgrade is paid at the dues in force on the day of the invoice, so add a new list when dues change and keep the old one.</p>
    <div className="two"><label>Which dues<Select value={open} disabled={!canEdit || working} aria-label="List of dues" onChange={e => pick(e.target.value)}>{!p.priceSets.some(x => !x.from) && <option value="">From the start</option>}{p.priceSets.map(x => <option key={x.from} value={x.from}>{x.from ? `From ${fmtDate(x.from)}` : 'From the start'}</option>)}<option value="new">Add new dues…</option></Select></label>
      {open === 'new' && <label>They start on<DateField value={v('newFrom')} required aria-label="They start on" onChange={d => setF(x => ({ ...x, newFrom: d }))} /></label>}</div>
    <div className="two">{TIERS.map(t => field('t' + t, t))}{field('upgradeMonths', 'Months to upgrade after a hand-off')}</div>
    <h3>Admin Team bonus</h3><p className="small muted">Worked out after the pay year ends: paid-up members on its last day, times the amount for each, times each person's share. It waits to be confirmed, and for cash like other bonuses. Whoever approves pay cannot have a share.</p>
    <div className="two">{field('teamRate', 'For each paid-up member ($)')}</div>
    {shares.map((x, i) => <div className="two" key={i}><label>Person<Picker value={x.userId} label={`Person ${i + 1}`} placeholder="Pick a person" options={onPlan.filter(o => o.userId === x.userId || !shares.some(y => y.userId === o.userId)).map(o => ({ value: o.userId, label: o.name }))} onChange={id => setShare(i, { userId: id })} /></label>
      <label>Share (%)<input type="number" min={0} max={100} step="0.01" value={x.share} disabled={!canEdit || working} onChange={e => setShare(i, { share: e.target.value })} /></label></div>)}
    {shares.length > 0 && <p className={`small ${total > 100 ? 'alert' : 'muted'}`}>{total}% shared out{total < 100 ? `, ${Math.round((100 - total) * 100) / 100}% left` : ''}</p>}
    {canEdit && <p><button type="button" className="linkish small" onClick={() => setTeam([...shares, { userId: '', share: '' }])}>Add a person</button></p>}
    <h3>Cash</h3><div className="two">{field('cashFloor', 'Bonuses wait while cash is below ($)')}{field('cashAccount', 'Bank account in Zoho Books', 'Its balance is read every night', 'text')}{field('cash', 'Or enter the balance now ($)')}</div>
    <h3>Zoho development</h3><div className="two">{field('devSpent', 'Spent so far ($)')}{field('devCap', 'Budget ($)')}</div>
    {canEdit && <div className={`save-bar${dirty ? ' on' : ''}`}><span className="small" role="status">{working ? 'Saving…' : dirty ? 'Changes not saved yet' : saved ? 'Saved' : 'No changes to save'}</span><button className="btn primary" disabled={working || !dirty}>Save</button></div>}</form></Card>;
}
