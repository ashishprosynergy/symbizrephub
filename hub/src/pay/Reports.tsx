import { useState } from 'react';
import { api } from '../api';
import { Card, ErrorBox, Loading, Select, Stat, fmtDate, useLoad } from '../ui';
import { MonthPick } from './MyPay';
import { money, useSave, type Office } from './types';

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

interface Plan { bonusAt: number | null; steps: (number | null)[]; prices: Record<string, number>; upgradeMonths: number; cashAccount: string; cashFloor: number | null; devSpent: number | null; devCap: number | null }
const TIERS = ['Seedling', 'Sapling', 'Bookshelf', 'Oak Tree'];
/** The plan's own figures: targets, dues for each LifeStage, cash and the development budget */
export function PlanFigures({ canEdit }: { canEdit: boolean }) {
  const { data, reload } = useLoad(() => api<{ plan: Plan }>('/hub/pay/checks'), []);
  const [f, setF] = useState<Record<string, string>>({});
  const { working, save, alert } = useSave();
  if (!data) return null;
  const p = data.plan, was: Record<string, string> = { bonusAt: String(p.bonusAt ?? ''), s0: String(p.steps[0] ?? ''), s1: String(p.steps[1] ?? ''), s2: String(p.steps[2] ?? ''), upgradeMonths: String(p.upgradeMonths), cashAccount: p.cashAccount,
    cashFloor: String(p.cashFloor ?? ''), cash: '', devSpent: String(p.devSpent ?? ''), devCap: String(p.devCap ?? ''), ...Object.fromEntries(TIERS.map(t => ['t' + t, String(p.prices[t] ?? '')])) };
  const v = (k: string) => f[k] ?? was[k];
  const field = (k: string, label: string, hint?: string, type = 'number') => <label key={k}>{label}<input type={type} min={type === 'number' ? 0 : undefined} step={type === 'number' ? '0.01' : undefined} value={v(k)} disabled={!canEdit || working} onChange={e => setF(x => ({ ...x, [k]: e.target.value }))} />{hint && <span className="tiny muted">{hint}</span>}</label>;
  const send = async (e: React.FormEvent) => { e.preventDefault();
    const json: Record<string, unknown> = { bonusAt: v('bonusAt'), steps: [v('s0'), v('s1'), v('s2')], prices: Object.fromEntries(TIERS.map(t => [t, v('t' + t)])), upgradeMonths: v('upgradeMonths'), cashAccount: v('cashAccount'), cashFloor: v('cashFloor'), devSpent: v('devSpent'), devCap: v('devCap') };
    if (f.cash) json.cash = f.cash;
    if (await save(() => api('/hub/pay/plan', { method: 'PUT', json }))) { setF({}); reload(); } };
  return <Card title="Plan figures"><form className="logcall" onSubmit={send}>{alert}{!canEdit && <p className="muted">Only a pay approver can change these.</p>}
    <h3>Year-end targets, % of members renewed</h3><div className="two">{field('bonusAt', 'Support rep bonus')}{field('s0', 'Region, first target')}{field('s1', 'Region, second target')}{field('s2', 'Region, third target')}</div>
    <h3>Dues for each LifeStage ($ a year)</h3><div className="two">{TIERS.map(t => field('t' + t, t))}{field('upgradeMonths', 'Months to upgrade after a hand-off')}</div>
    <h3>Cash</h3><div className="two">{field('cashFloor', 'Bonuses wait while cash is below ($)')}{field('cashAccount', 'Bank account in Zoho Books', 'Its balance is read every night', 'text')}{field('cash', 'Or enter the balance now ($)')}</div>
    <h3>Zoho development</h3><div className="two">{field('devSpent', 'Spent so far ($)')}{field('devCap', 'Budget ($)')}</div>
    {canEdit && <div className="row-end"><button className="btn primary" disabled={working || !Object.keys(f).length}>Save</button></div>}</form></Card>;
}
