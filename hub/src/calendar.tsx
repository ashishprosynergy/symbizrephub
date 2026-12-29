/* The month calendar every hub workspace uses: a month grid like Rep Hub's, or an agenda list,
   with filter chips by kind and a panel for the chosen day. */
import { useMemo, useState, type ReactNode } from 'react';
import { Card, Loading } from './ui';

export type CalEntry = {
  date: string; time?: string; kind: string; text: string; sub?: string; link?: string; onOpen?: () => void; cancelled?: boolean;
};
export type CalKind = { key: string; label: string };

/* Symbiz events by what they are (Zoho's Event Type, or the title when the type is vague),
   so info meetings and expos have their own filter and colour (Jeremy, Dec) */
export const EVENT_KINDS: CalKind[] = [{ key: 'info', label: 'Info meetings' }, { key: 'expo', label: 'Expos' },
  { key: 'summit', label: 'Summits' }, { key: 'event', label: 'Other events' }];
export function eventKind(type: string, title: string) {
  const t = `${type || ''} ${title || ''}`;
  if (/info(rmation(al)?)?\s*(mtg|meeting|session|night)/i.test(t)) return 'info';
  if (/\bexpo\b|trade\s*show|\bfair\b|booth/i.test(t)) return 'expo';
  if (/summit/i.test(t)) return 'summit';
  return 'event';
}
/** One Zoho event as a calendar entry; a cancelled one stays on the day, struck through */
export function eventEntry(e: { date: string; time: string; type: string; title: string; status: string; format: string; city: string; state: string; registered: number | null }): CalEntry {
  const cancelled = /cancel/i.test(e.status || '') || /\bcancel+ed\b/i.test(e.title || '');
  return { date: e.date, time: e.time, kind: eventKind(e.type, e.title), text: e.title, cancelled,
    sub: [cancelled ? 'Cancelled' : '', e.format === 'Virtual' ? 'Virtual' : [e.city, e.state].filter(Boolean).join(', '),
      !cancelled && e.registered != null ? `${e.registered} registered` : ''].filter(Boolean).join(' · ') };
}

const iso = (d: Date) => d.toLocaleDateString('en-CA');
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const byTime = (a: CalEntry, b: CalEntry) => toMinutes(a.time) - toMinutes(b.time);
function toMinutes(t?: string) {
  if (!t) return -1;
  const m = /(\d{1,2}):(\d{2})\s*([AP]M)?/i.exec(t); if (!m) return 0;
  let h = Number(m[1]); const ap = (m[3] || '').toUpperCase();
  if (ap === 'PM' && h < 12) h += 12;
  if (ap === 'AM' && h === 12) h = 0;
  return h * 60 + Number(m[2]);
}

export function MonthCalendar({ entries, kinds, loading, actions, empty = 'Nothing on this month.' }: {
  entries: CalEntry[]; kinds: CalKind[]; loading?: boolean; actions?: ReactNode; empty?: string;
}) {
  const today = iso(new Date());
  const [month, setMonth] = useState(() => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1); });
  const [view, setView] = useState<'month' | 'agenda'>(() => (window.innerWidth < 700 ? 'agenda' : 'month'));
  const [only, setOnly] = useState<string>('');
  const [picked, setPicked] = useState<string>(today);
  const shown = useMemo(() => entries.filter(e => !only || e.kind === only), [entries, only]);
  const byDay = useMemo(() => {
    const m = new Map<string, CalEntry[]>();
    for (const e of shown) { if (!m.has(e.date)) m.set(e.date, []); m.get(e.date)!.push(e); }
    for (const list of m.values()) list.sort(byTime);
    return m;
  }, [shown]);
  const label = Object.fromEntries(kinds.map(k => [k.key, k.label]));
  const cells = useMemo(() => {
    const first = new Date(month); first.setDate(1 - first.getDay());
    const out: Date[] = [];
    for (let i = 0; i < 42; i++) { const d = new Date(first); d.setDate(first.getDate() + i); out.push(d); }
    // Drop a last week that is entirely next month
    return out.slice(35).every(d => d.getMonth() !== month.getMonth()) ? out.slice(0, 35) : out;
  }, [month]);
  const move = (n: number) => setMonth(new Date(month.getFullYear(), month.getMonth() + n, 1));
  const goToday = () => { const d = new Date(); setMonth(new Date(d.getFullYear(), d.getMonth(), 1)); setPicked(today); };
  const monthKey = iso(month).slice(0, 7);
  const agendaDays = [...byDay.keys()].filter(d => d.slice(0, 7) === monthKey).sort();
  const dayList = byDay.get(picked) || [];

  return (
    <>
      <div className="cal-filters" role="group" aria-label="Show">
        <button className={`chip${!only ? ' on' : ''}`} onClick={() => setOnly('')}>Everything</button>
        {kinds.map(k => <button key={k.key} className={`chip${only === k.key ? ' on' : ''}`} onClick={() => setOnly(only === k.key ? '' : k.key)}>
          <span className={`dot k-${k.key}`} />{k.label}</button>)}
      </div>
      <div className="cal-toolbar">
        <span className="seg"><button className={view === 'month' ? 'on' : ''} onClick={() => setView('month')}>Month</button>
          <button className={view === 'agenda' ? 'on' : ''} onClick={() => setView('agenda')}>Agenda</button></span>
        <button className="btn small icon-btn" onClick={() => move(-1)} aria-label="Previous month">‹</button>
        <h2 className="cal-title">{month.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}</h2>
        <button className="btn small icon-btn" onClick={() => move(1)} aria-label="Next month">›</button>
        <button className="btn small" onClick={goToday}>Today</button>
        <span className="grow" />
        {actions}
      </div>
      {loading ? <Card><Loading /></Card> : view === 'month' ? (
        <>
          <div className="cal-grid" role="grid" aria-label={month.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}>
            {WEEKDAYS.map(w => <div key={w} className="cal-wd" role="columnheader">{w}</div>)}
            {cells.map(d => {
              const k = iso(d), list = byDay.get(k) || [];
              const out = d.getMonth() !== month.getMonth();
              return (
                <button key={k} role="gridcell" className={`cal-cell${out ? ' out' : ''}${k === today ? ' today' : ''}${k === picked ? ' picked' : ''}`}
                  onClick={() => setPicked(k)} aria-label={`${d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })}, ${list.length} things`}>
                  <span className="cal-n">{d.getDate()}</span>
                  {list.slice(0, 3).map((e, i) => (
                    <span key={i} className={`cal-ev k-${e.kind}${e.cancelled ? ' cancelled' : ''}`} title={`${e.cancelled ? 'Cancelled: ' : ''}${e.time ? e.time + ' ' : ''}${e.text}`}>
                      {e.time && <b>{e.time.replace(/:00(?= ?[AP]M)/i, '')}</b>} {e.text}</span>
                  ))}
                  {list.length > 3 && <span className="cal-more">+{list.length - 3} more</span>}
                </button>
              );
            })}
          </div>
          <Card title={new Date(picked + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })} className="cal-daycard">
            {dayList.length ? <DayList list={dayList} label={label} today={today} /> : <p className="muted small">Nothing on this day.</p>}
          </Card>
        </>
      ) : (
        <Card>
          {!agendaDays.length ? <p className="muted">{empty}</p> : agendaDays.map(d => (
            <div className="cal-day" key={d}>
              <div className={`cal-date${d === today ? ' today' : ''}`}>{new Date(d + 'T12:00:00').toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}
                <small>{d === today ? 'Today' : new Date(d + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'long' })}</small></div>
              <DayList list={byDay.get(d)!} label={label} today={today} />
            </div>
          ))}
        </Card>
      )}
    </>
  );
}

function DayList({ list, label, today }: { list: CalEntry[]; label: Record<string, string>; today: string }) {
  return (
    <div className="cal-items">{list.map((e, n) => (
      <div className={`cal-item${e.cancelled ? ' cancelled' : ''}`} key={n}>
        <span className={`cal-kind k-${e.kind}`}>{label[e.kind] || e.kind}</span>
        <div>{e.onOpen ? <button className="linkish" onClick={e.onOpen}>{e.text}</button> : <strong>{e.text}</strong>}
          {e.time && <span className="muted"> · {e.time}</span>}{e.sub && <div className="tiny muted">{e.sub}</div>}</div>
        {e.link && !e.cancelled && e.date >= today && <a className="btn small" href={e.link} target="_blank" rel="noreferrer" style={{ marginLeft: 'auto' }}>Join</a>}
      </div>
    ))}</div>
  );
}
