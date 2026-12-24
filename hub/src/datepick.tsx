import { useEffect, useRef, useState } from 'react';
import { Icon } from './ui';

/** A date (or date and time) field in the hub's own look: a month calendar in forest and gold
    instead of the computer's plain box. Same values as the plain inputs it replaces:
    'YYYY-MM-DD' for a date, 'YYYY-MM-DDTHH:MM' with time. An empty string means no date. */

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
const pad = (n: number) => String(n).padStart(2, '0');
const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

function parse(v: string): { day: Date; time: string } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?/.exec(v || '');
  if (!m || +m[1] < 1900) return null;
  return { day: new Date(+m[1], +m[2] - 1, +m[3]), time: m[4] ? `${m[4]}:${m[5]}` : '' };
}
function timeLabel(t: string) {
  const [h, m] = t.split(':').map(Number);
  return `${((h + 11) % 12) + 1}:${pad(m)} ${h < 12 ? 'AM' : 'PM'}`;
}
/** Every quarter hour of the day, as HH:MM */
const TIMES = Array.from({ length: 96 }, (_, i) => `${pad(Math.floor(i / 4))}:${pad((i % 4) * 15)}`);

export function DateField({ value, onChange, time = false, required, clearable = !required, className = '', placeholder, ...rest }: {
  value: string | null | undefined; onChange: (v: string) => void; time?: boolean; required?: boolean; clearable?: boolean;
  className?: string; placeholder?: string; 'aria-label'?: string;
}) {
  const cur = parse(value || '');
  const [at, setAt] = useState<{ top: number; left: number; up: boolean } | null>(null);
  const [view, setView] = useState(() => { const d = cur?.day || new Date(); return new Date(d.getFullYear(), d.getMonth(), 1); });
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const times = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!at) return;
    const inside = (t: EventTarget | null) => !!t && (pop.current?.contains(t as Node) || btn.current?.contains(t as Node));
    const down = (e: MouseEvent) => { if (!inside(e.target)) setAt(null); };
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') { setAt(null); btn.current?.focus(); } };
    const away = (e: Event) => { if (!inside(e.target)) setAt(null); };
    document.addEventListener('mousedown', down); document.addEventListener('keydown', key);
    window.addEventListener('scroll', away, true); window.addEventListener('resize', away); window.addEventListener('blur', away);
    (pop.current?.querySelector<HTMLButtonElement>('.dp-day.on') || pop.current?.querySelector<HTMLButtonElement>('.dp-day.today'))?.focus();
    const t = times.current?.querySelector<HTMLElement>('.on') || times.current?.querySelector<HTMLElement>('[data-t="09:00"]');
    if (t && times.current) times.current.scrollTop = t.offsetTop - times.current.clientHeight / 2 + t.clientHeight / 2;
    return () => { document.removeEventListener('mousedown', down); document.removeEventListener('keydown', key); window.removeEventListener('scroll', away, true); window.removeEventListener('resize', away); window.removeEventListener('blur', away); };
  }, [at]);

  function open() {
    const d = cur?.day || new Date();
    setView(new Date(d.getFullYear(), d.getMonth(), 1));
    const r = btn.current!.getBoundingClientRect();
    const w = time ? 430 : 300, h = 360;
    const up = r.bottom + h > window.innerHeight && r.top > h;
    setAt({ top: up ? r.top - 6 : r.bottom + 6, left: Math.max(8, Math.min(r.left, window.innerWidth - w - 8)), up });
  }
  function set(day: Date | null, t?: string) {
    if (!day) { onChange(''); return; }
    if (!time) { onChange(ymd(day)); setAt(null); btn.current?.focus(); return; }
    onChange(`${ymd(day)}T${t || cur?.time || '09:00'}`);
  }
  function move(days: number) {
    const base = cur?.day || new Date();
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + days);
    set(d); setView(new Date(d.getFullYear(), d.getMonth(), 1));
    requestAnimationFrame(() => pop.current?.querySelector<HTMLButtonElement>('.dp-day.on')?.focus());
  }

  const today = ymd(new Date());
  const first = new Date(view.getFullYear(), view.getMonth(), 1 - view.getDay());
  const cells = Array.from({ length: 42 }, (_, i) => new Date(first.getFullYear(), first.getMonth(), first.getDate() + i));
  const shown = cur ? cur.day.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' }) + (time && cur.time ? ` · ${timeLabel(cur.time)}` : '') : '';

  return (
    <span className="select-wrap date-wrap">
      <button ref={btn} type="button" className={`picker date-picker ${className}`.trim()} aria-label={rest['aria-label']} aria-haspopup="dialog" aria-expanded={!!at}
        onClick={() => (at ? setAt(null) : open())}
        onKeyDown={e => { if (e.key === 'ArrowDown') { e.preventDefault(); open(); } else if ((e.key === 'Delete' || e.key === 'Backspace') && clearable) { e.preventDefault(); set(null); } }}>
        <Icon name="calendar" size={16} /><span className={shown ? '' : 'muted'}>{shown || placeholder || (time ? 'Pick a date and time' : 'Pick a date')}</span>
      </button>
      {required && <input className="select-required" tabIndex={-1} aria-hidden required value={value || ''} onChange={() => {}} onInvalid={() => btn.current?.focus()} />}
      {at && (
        <div ref={pop} className={`date-pop${time ? ' with-time' : ''}`} role="dialog" aria-label={rest['aria-label'] || 'Choose a date'}
          style={{ position: 'fixed', top: at.top, left: at.left, transform: at.up ? 'translateY(-100%)' : undefined }}
          onKeyDown={e => {
            if (!(e.target as HTMLElement).classList.contains('dp-day')) return;
            const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key];
            if (step) { e.preventDefault(); move(step); }
          }}>
          <div className="dp-cal">
            <div className="dp-head">
              <button type="button" className="dp-nav" aria-label="Previous month" onClick={() => setView(new Date(view.getFullYear(), view.getMonth() - 1, 1))}><Icon name="chevron" size={16} /></button>
              <strong>{MONTHS[view.getMonth()]} <span>{view.getFullYear()}</span></strong>
              <button type="button" className="dp-nav next" aria-label="Next month" onClick={() => setView(new Date(view.getFullYear(), view.getMonth() + 1, 1))}><Icon name="chevron" size={16} /></button>
            </div>
            <div className="dp-grid" role="grid">
              {DAYS.map(d => <span key={d} className="dp-dow">{d}</span>)}
              {cells.map(d => {
                const k = ymd(d);
                const cls = ['dp-day', d.getMonth() !== view.getMonth() ? 'out' : '', k === today ? 'today' : '', cur && k === ymd(cur.day) ? 'on' : ''].filter(Boolean).join(' ');
                return <button key={k} type="button" className={cls} tabIndex={cls.includes('on') || (!cur && k === today) ? 0 : -1}
                  aria-label={d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })}
                  aria-pressed={cls.includes('on')} onClick={() => set(d)}>{d.getDate()}</button>;
              })}
            </div>
            <div className="dp-foot">
              <button type="button" className="linkish" onClick={() => { const d = new Date(); setView(new Date(d.getFullYear(), d.getMonth(), 1)); set(d); }}>Today</button>
              {clearable && cur && <button type="button" className="linkish" onClick={() => { set(null); setAt(null); }}>Clear</button>}
              {time && <button type="button" className="btn primary small" onClick={() => { setAt(null); btn.current?.focus(); }}>Done</button>}
            </div>
          </div>
          {time && (
            <div className="dp-times-col"><div className="dp-times" ref={times} aria-label="Time">
              {(cur?.time && !TIMES.includes(cur.time) ? [...TIMES, cur.time].sort() : TIMES).map(t => <button key={t} type="button" data-t={t} className={cur?.time === t ? 'on' : ''}
                onClick={() => set(cur?.day || new Date(), t)}>{timeLabel(t)}</button>)}
            </div></div>
          )}
        </div>
      )}
    </span>
  );
}
