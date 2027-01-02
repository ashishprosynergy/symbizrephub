/* Shapes of /hub/pay (src/hub/pay.js) */
import { createElement, useState } from 'react';
export type Mode = 'pay' | 'track' | 'off';
export type Unit = 'each' | 'hour' | 'percent' | 'amount';
export type How = 'call' | 'member' | 'visit' | 'lead' | 'cold' | 'hours' | 'meeting' | 'office';
export interface PayItem {
  key: string; name: string; group: string; how: How; unit: Unit; enter: boolean; mode: Mode; auto: boolean; rate: number | null; cap: number | null; limit: string;
  logged: number; paid: number; over: number; amount: number;
}
export interface PayEntry {
  id: number; item: string; name: string; date: string; month: string; qty: number; ring: string; person: string; outcome: string; note: string;
  proof: string; state: 'pay' | 'unpaid' | 'track' | 'wait' | 'hold'; reason: string; officeNote: string; rate: number | null; amount: number; locked: boolean; own: boolean; miles: number | null; ask: string;
}
export interface Statement {
  status: 'open' | 'reviewed' | 'approved'; total: number | null; testRun: boolean; note: string; reviewedBy: string; reviewedAt: string | null;
  approvedBy: string; approvedAt: string | null; bill: '' | 'queued' | 'made' | 'problem'; billNumber: string; billError: string;
}
export interface PayMonth {
  userId: string; name: string; month: string; monthName: string; today: string; over: boolean; testRun: boolean; active: boolean; self?: boolean;
  items: PayItem[]; entries: PayEntry[]; total: number; waiting: number; waitingCount: number; held: number; startsOn: string | null; yearTotal: number; yearName: string; months: string[]; statement: Statement;
}
export interface OfficeItem { key: string; name: string; seats: string[]; how: How; unit: Unit; per: [string, string] | null }
export interface Office {
  month: string; monthName: string; today: string; over: boolean; can: { review: boolean; approve: boolean; owner: boolean };
  people: { userId: string; name: string; seats: string[]; active: boolean; testRun: boolean; total: number; waitingCount: number; unpaid: number; yearTotal: number; statement: Statement; timesheetHours: number; self: boolean }[];
  year: { spent: number; ceiling: number | null; near: boolean }; lowCash: boolean;
  seats: { key: string; name: string }[]; items: OfficeItem[]; candidates: { userId: string; name: string }[];
}

export const money = (n: number) => n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
export const monthLabel = (m: string) => new Date(m + '-15T12:00:00').toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
export const rateText = (i: { unit: Unit; rate: number | null }) => i.rate == null ? 'No rate set'
  : i.unit === 'percent' ? `${i.rate}% of dues` : i.unit === 'hour' ? `${money(i.rate)} an hour` : money(i.rate);
export const STATE: Record<PayEntry['state'], { text: string; tone: string }> = {
  pay: { text: 'Paid', tone: 'good' }, unpaid: { text: 'Not paid', tone: 'muted' }, track: { text: 'Tracked only', tone: 'info' }, wait: { text: 'Waiting', tone: 'warn' }, hold: { text: 'On hold', tone: 'warn' },
};
export const newRef = () => 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);

/** Run a save: shows its problem, and stops a second press while it works */
export function useSave() {
  const [working, setWorking] = useState(false);
  const [problem, setProblem] = useState('');
  const save = async (fn: () => Promise<unknown>) => {
    setWorking(true); setProblem('');
    try { await fn(); return true; } catch (e) { setProblem((e as Error).message); return false; } finally { setWorking(false); }
  };
  return { working, save, alert: problem ? createElement('div', { className: 'alert', role: 'alert' }, problem) : null };
}
