import React from 'react';
import { fmt } from './api';
import { todayIso } from './calendar';
import { CAT_COLORS, DailyBar, Pie, catColor, compact, monthDays, monthsBetween, shiftMonthKey } from './pie';
// TRACKER INSIGHTS, Jan 2027: the Insights card for a Just me group.
// One ‹ Month › selector drives every slide (category donut, day by day,
// month by month), so the charts always describe the same month.
//
// "Usual" = the median of the (up to) 3 full months before the selected
// one, per category and in total. Median, so one odd month (a flight, a
// laptop) barely moves it. Past months show ▲/▼ against it; the current
// month shows the usual amount with no arrow, since a part-month against
// full months would read as a big drop every morning. Arrows stay neutral
// grey: a comparison, not a verdict.

const MONTH_NAME = (m: string, style: 'long' | 'short' = 'long') => new Date(Number(m.slice(0, 4)), Number(m.slice(5, 7)) - 1, 1).toLocaleDateString('en-GB', { month: style });
const median = (xs: number[]) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); const h = s.length >> 1; return s.length % 2 ? s[h] : Math.round((s[h - 1] + s[h]) / 2); };

export function TrackerInsights({ expenses, myMemberId, currency, refLine, onShowDay, onShowMonth }: {
  expenses: any[]; myMemberId: string | null; currency: string;
  refLine?: { minor: number; label: string } | null;
  onShowDay: (day: string) => void; onShowMonth: (month: string) => void;
}) {
  const today = todayIso(), thisMonth = today.slice(0, 7);
  // Your share per month per category, in the chart currency.
  const byMonth = new Map<string, Record<string, number>>();
  let firstDate = '';
  for (const e of expenses || []) {
    if (e.currency !== currency || !myMemberId || !/^\d{4}-\d{2}-\d{2}$/.test(e.date || '')) continue;
    const amount = (e.splits || []).find((s: any) => s.member_id === myMemberId)?.amount_minor || 0;
    if (amount <= 0) continue;
    if (!firstDate || e.date < firstDate) firstDate = e.date;
    const m = e.date.slice(0, 7), cat = e.category === 'Uncategorized' ? 'Other' : (e.category || 'Other');
    const row = byMonth.get(m) || {}; row[cat] = (row[cat] || 0) + amount; byMonth.set(m, row);
  }
  const spendMonths = Array.from(byMonth.keys()).sort();
  const first = spendMonths[0], last = spendMonths[spendMonths.length - 1];
  // Nav runs from the first month with spend to this month (a future-dated
  // expense doesn't add months), unless everything is in the future.
  const months = first ? monthsBetween(first, first <= thisMonth ? thisMonth : last) : [];
  const [picked, setPicked] = React.useState<string | null>(null);
  const month = picked && months.includes(picked) ? picked : months.includes(thisMonth) ? thisMonth : months[months.length - 1];
  const [slide, setSlide] = React.useState(0);
  // The track is as tall as the slide on screen (not the tallest one), so
  // the short month-by-month slide doesn't leave a gap above the dots.
  const slideRefs = React.useRef<(HTMLDivElement | null)[]>([]);
  const [slideH, setSlideH] = React.useState<number | null>(null);
  React.useLayoutEffect(() => {
    const el = slideRefs.current[slide];
    if (!el) return;
    setSlideH(el.offsetHeight);
    const ro = new ResizeObserver(() => setSlideH(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  });
  const swipe = React.useRef<{ x: number; y: number } | null>(null);
  if (!month) return <p style={{ color: 'var(--muted)' }}>No spend in {currency} yet.</p>;
  const mi = months.indexOf(month);
  const rowOf = (m: string) => byMonth.get(m) || {};
  const totalOf = (m: string) => Object.values(rowOf(m)).reduce((a, b) => a + b, 0);
  const current = month === thisMonth;
  // Baseline: up to 3 full months right before `m`. The month tracking
  // started in only counts if it started on the 1st: a tracker begun on
  // 10 Oct would otherwise make November look far above "usual".
  const firstFull = firstDate.endsWith('-01') ? first : shiftMonthKey(first, 1);
  const baseOf = (m: string) => [1, 2, 3].map(k => shiftMonthKey(m, -k)).filter(b => b >= firstFull && b < thisMonth).reverse();
  const base = baseOf(month);
  const usualCat = (cat: string) => median(base.map(b => rowOf(b)[cat] || 0));
  const usualTotal = (m: string) => { const b = baseOf(m); return b.length ? median(b.map(totalOf)) : null; };
  const baseLabel = !base.length ? '' : base.length === 1 ? MONTH_NAME(base[0], 'short') : `${MONTH_NAME(base[0], 'short')}–${MONTH_NAME(base[base.length - 1], 'short')}`;
  const usualNote = !base.length ? null : `Usual = ${base.length === 3 ? 'middle of ' : base.length === 2 ? 'average of ' : ''}${baseLabel}`;
  const legendExtra = base.length ? (cat: string) => {
    const u = usualCat(cat), v = rowOf(month)[cat] || 0;
    const style: React.CSSProperties = { color: 'var(--muted)', fontSize: 13, minWidth: 92, textAlign: 'right' };
    if (current) return <span style={style}>usual {fmt(u, currency)}</span>;
    const d = v - u;
    return <span style={style}>{d === 0 ? '—' : `${d > 0 ? '▲' : '▼'} ${fmt(Math.abs(d), currency)}`}</span>;
  } : undefined;

  const navBtn = (label: string, disabled: boolean, to: number, d: string) => (
    <button type="button" aria-label={label} disabled={disabled} onClick={() => setPicked(months[to])} style={{ width: 40, height: 40, borderRadius: '50%', border: 'none', background: 'var(--field)', color: 'var(--text)', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.35 : 1, padding: 0 }}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg></button>);
  const slides = ['Show spend by category', 'Show day by day', 'Show month by month'];
  const onTouchEnd = (e: React.TouchEvent) => {
    const s = swipe.current, t = e.changedTouches[0]; swipe.current = null;
    if (!s || !t) return;
    const dx = t.clientX - s.x, dy = t.clientY - s.y;
    if (Math.abs(dx) < 40 || Math.abs(dx) < Math.abs(dy)) return;
    setSlide(i => Math.max(0, Math.min(2, i + (dx < 0 ? 1 : -1))));
  };
  const hasSpend = totalOf(month) > 0;
  return (<div style={{ width: '100%' }}>
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', margin: '4px 0 12px' }}>
      {navBtn('Previous month', mi <= 0, mi - 1, 'M15 18l-6-6 6-6')}
      <strong style={{ fontSize: 15 }}>{MONTH_NAME(month)} {month.slice(0, 4)}</strong>
      {navBtn('Next month', mi >= months.length - 1, mi + 1, 'M9 18l6-6-6-6')}
    </div>
    <div style={{ overflow: 'hidden', width: '100%', touchAction: 'pan-y', height: slideH ?? undefined, transition: 'height 0.3s ease' }} onTouchStart={e => { const t = e.touches[0]; if (t) swipe.current = { x: t.clientX, y: t.clientY }; }} onTouchEnd={onTouchEnd}>
      <div style={{ display: 'flex', width: '300%', transition: 'transform 0.3s ease', transform: `translateX(-${slide * 100 / 3}%)`, alignItems: 'flex-start' }}>
        <div ref={el => { slideRefs.current[0] = el; }} style={{ width: '33.3333%', flexShrink: 0, boxSizing: 'border-box' }}>
          <Pie data={rowOf(month)} currency={currency} centreLabel={current ? 'so far' : MONTH_NAME(month)} legendExtra={legendExtra} emptyText="Nothing spent this month." />
          {hasSpend && usualNote && <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 6 }}>{usualNote}{current ? ' · arrows once the month ends' : ''}</div>}
        </div>
        <div ref={el => { slideRefs.current[1] = el; }} style={{ width: '33.3333%', flexShrink: 0, boxSizing: 'border-box' }}>
          <DailyBar expenses={expenses} myMemberId={myMemberId} view="mine" currency={currency} onShowDay={onShowDay} refLine={refLine} month={month} />
        </div>
        <div ref={el => { slideRefs.current[2] = el; }} style={{ width: '33.3333%', flexShrink: 0, boxSizing: 'border-box' }}>
          <MonthBars months={months} month={month} rowOf={rowOf} totalOf={totalOf} usualTotal={usualTotal} currency={currency} thisMonth={thisMonth} onPick={m => setPicked(m)} />
        </div>
      </div>
    </div>
    <div style={{ display: 'flex', justifyContent: 'center', marginTop: 2 }}>
      {slides.map((label, i) => <button key={label} type="button" aria-label={label} aria-pressed={slide === i} onClick={() => setSlide(i)} style={{ width: 44, height: 28, border: 'none', padding: 0, background: 'transparent', cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center' }}><span style={{ width: 8, height: 8, borderRadius: '50%', background: slide === i ? 'var(--accent)' : 'var(--border)' }} /></button>)}
    </div>
    {hasSpend && <button type="button" onClick={() => onShowMonth(month)} style={{ display: 'flex', alignItems: 'center', gap: 4, margin: '4px auto 0', minHeight: 36, background: 'transparent', border: 'none', color: 'var(--tint-text)', fontWeight: 700, fontSize: 14, cursor: 'pointer', padding: '0 8px' }}>Show {MONTH_NAME(month)}’s expenses <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><polyline points="9 18 15 12 9 6" /></svg></button>}
  </div>);
}

/** Last 6 months stacked by category; the selected month outlined, the
 *  current one marked "so far", a dashed line at the selected month's
 *  usual total. Tapping a month selects it for the whole card. */
function MonthBars({ months, month, rowOf, totalOf, usualTotal, currency, thisMonth, onPick }: {
  months: string[]; month: string; rowOf: (m: string) => Record<string, number>; totalOf: (m: string) => number;
  usualTotal: (m: string) => number | null; currency: string; thisMonth: string; onPick: (m: string) => void;
}) {
  const wrapRef = React.useRef<HTMLDivElement | null>(null);
  const [w, setW] = React.useState(320);
  React.useEffect(() => { const el = wrapRef.current; if (!el) return; setW(el.clientWidth || 320); const ro = new ResizeObserver(() => setW(el.clientWidth || 320)); ro.observe(el); return () => ro.disconnect(); }, []);
  // Window of 6 ending at the latest month, shifted back if the selected
  // month is older than that.
  const si = months.indexOf(month);
  const end = si > months.length - 7 ? months.length - 1 : si + 3;
  const shown = months.slice(Math.max(0, end - 5), end + 1);
  const usual = usualTotal(month);
  const cats = Object.keys(CAT_COLORS).concat(Array.from(new Set(shown.flatMap(m => Object.keys(rowOf(m))))).filter(c => !(c in CAT_COLORS)));
  const max = Math.max(1, usual || 0, ...shown.map(totalOf)) * 1.15;
  const top = 18, plotH = 160, left = 4, right = 4, svgH = top + plotH + 24;
  const slot = (w - left - right) / Math.max(shown.length, 1), barW = Math.min(36, slot * 0.6);
  const y = (v: number) => top + plotH - plotH * v / max;
  const total = totalOf(month), current = month === thisMonth;
  const diff = usual != null && !current ? total - usual : null;
  return (<div ref={wrapRef} style={{ width: '100%' }}>
    <svg width={w} height={svgH} role="img" aria-label="Spend by month bar chart" style={{ display: 'block' }}>
      <line x1={left} x2={w - right} y1={top + plotH} y2={top + plotH} stroke="var(--hairline)" />
      {shown.map((m, i) => {
        const x = left + i * slot + (slot - barW) / 2, sel = m === month, t = totalOf(m);
        let acc = 0;
        return (<g key={m} onClick={() => onPick(m)} style={{ cursor: 'pointer' }} aria-label={`${MONTH_NAME(m)} ${m.slice(0, 4)}: ${fmt(t, currency)}`}>
          <rect x={left + i * slot} y={0} width={slot} height={svgH} fill="transparent" />
          {cats.map(c => { const v = rowOf(m)[c] || 0; if (!v) return null; const y1 = y(acc + v), y0 = y(acc); acc += v; return <rect key={c} x={x} y={y1} width={barW} height={Math.max(0, y0 - y1)} fill={catColor(c)} opacity={sel ? 1 : 0.45} />; })}
          {m === thisMonth && <rect x={x} y={top} width={barW} height={plotH} fill="none" stroke="var(--border)" strokeDasharray="4 3" rx={4} />}
          <text x={x + barW / 2} y={y(t) - 5} textAnchor="middle" fontSize={10} fill={sel ? 'var(--text)' : 'var(--muted)'} fontWeight={sel ? 700 : 400}>{t ? compact(t, currency) : ''}</text>
          <text x={x + barW / 2} y={top + plotH + 16} textAnchor="middle" fontSize={11} fill={sel ? 'var(--text)' : 'var(--muted)'} fontWeight={sel ? 700 : 400}>{MONTH_NAME(m, 'short')}</text>
          {sel && <rect x={x - 5} y={2} width={barW + 10} height={svgH - 4} fill="none" stroke="var(--text)" strokeWidth={1.5} rx={8} />}
        </g>);
      })}
      {usual ? <line x1={left} x2={w - right} y1={y(usual)} y2={y(usual)} stroke="var(--muted)" strokeWidth={1.5} strokeDasharray="5 4" pointerEvents="none" /> : null}
    </svg>
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3,minmax(0,1fr))', gap: 8, marginTop: 8, borderTop: 'var(--border-w) solid var(--hairline)', paddingTop: 12 }}>
      <div><div style={{ fontSize: 12, color: 'var(--muted)' }}>{MONTH_NAME(month)}{current ? ' so far' : ''}</div><strong style={{ fontSize: 15, fontVariantNumeric: 'tabular-nums' }}>{fmt(total, currency)}</strong></div>
      <div><div style={{ fontSize: 12, color: 'var(--muted)' }}>Usual</div><strong style={{ fontSize: 15, fontVariantNumeric: 'tabular-nums' }}>{usual != null ? fmt(usual, currency) : '—'}</strong></div>
      <div><div style={{ fontSize: 12, color: 'var(--muted)' }}>vs usual</div><strong style={{ fontSize: 15, fontVariantNumeric: 'tabular-nums' }}>{diff == null ? '—' : diff === 0 ? 'Same' : `${diff > 0 ? '▲' : '▼'} ${fmt(Math.abs(diff), currency)}`}</strong></div>
    </div>
    <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 8 }}>{usual ? 'Dashed line: usual month · ' : ''}{MONTH_NAME(thisMonth)} so far · tap a month to look at it</div>
  </div>);
}
