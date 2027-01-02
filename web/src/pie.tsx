import React from 'react';
import { fmt, CATEGORIES, isZeroDecimal } from './api';
import { Estimate } from './components/Fx';
import { todayIso } from './calendar';
// Category charts (no chart library dependency). Pie = overall breakdown
// by category. DailyBar = spend per day, stacked by category.
// Colour is fixed per category (index in CATEGORIES), NOT by sorted rank,
// so a category keeps the same colour in pie and bar, and across
// Group/Mine views and currencies, even as amounts change. Muted,
// dark-theme-friendly palette (same family as the settle colour dots,
// different mapping — categories and members are different domains).
export const CAT_COLORS: Record<string, string> = {
  // Theme variables (defined in index.html): gruvbox dark, pastels
  // light (approved 2026-11-04 dark; light pastels 2026-11-06, proposed
  // values). Fixed per category, same in pie and bar.
  'Food & Drink': 'var(--cat-food)',
  'Groceries': 'var(--cat-groceries)',
  'Transport': 'var(--cat-transport)',
  'Accommodation': 'var(--cat-accommodation)',
  'Activities': 'var(--cat-activities)',
  'Shopping': 'var(--cat-shopping)',
  'Household': 'var(--cat-household)',
  'Other': 'var(--cat-other)',
};
export function catColor(cat: string) { return CAT_COLORS[cat] || 'var(--muted)'; }
// Short label for the top of a bar: "¥980", "¥39.4k", "S$1.2k", "₩1.5M".
// Rough on purpose; the exact figure is in the tap tooltip.
export function compact(minor: number, cur: string) {
  const major = isZeroDecimal(cur) ? minor : minor / 100;
  const sym = fmt(0, cur).replace(/[\d.,]+$/, '');
  const short = (v: number, unit: string) => `${sym}${(v >= 100 ? Math.round(v) : Math.round(v * 10) / 10).toLocaleString()}${unit}`;
  if (major >= 1e6) return short(major / 1e6, 'M');
  if (major >= 1e3) return short(major / 1e3, 'k');
  return `${sym}${Math.round(major).toLocaleString()}`;
}
const longDay = (day: string) => {
  const d = new Date(`${day}T00:00:00`);
  return isNaN(d.getTime()) ? day : d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
};
function Legend({ entries, total, currency, extra }: { entries: [string, number][]; total: number; currency: string; extra?: (cat: string) => React.ReactNode }) {
  return (<div style={{width:'100%',maxWidth:360}}>
    {entries.map(([cat, v]) => (<div key={cat} style={{display:'flex',justifyContent:'space-between',alignItems:'center',gap:8,padding:'6px 0'}}>
      <span style={{display:'flex',alignItems:'center',gap:8,minWidth:0}}><span style={{width:10,height:10,borderRadius:'50%',background:catColor(cat),flexShrink:0}} />{cat}</span>
      {extra ? <span style={{display:'flex',alignItems:'baseline',gap:10,whiteSpace:'nowrap',fontVariantNumeric:'tabular-nums'}}><span>{fmt(v, currency)}</span>{extra(cat)}</span>
        : <span style={{whiteSpace:'nowrap',fontVariantNumeric:'tabular-nums'}}>{fmt(v, currency)} ({((v/total)*100).toFixed(1)}%)</span>}
    </div>))}
  </div>);
}
/** centreLabel replaces "total" under the amount; legendExtra swaps the
 *  legend's percentage for a per-category note (the tracker's "vs usual"). */
export function Pie({ data, currency, centreLabel, legendExtra, emptyText }: { data: Record<string, number>; currency: string; centreLabel?: string; legendExtra?: (cat: string) => React.ReactNode; emptyText?: string }) {
  const entries = Object.entries(data).filter(([,v])=>v>0).sort((a,b)=>b[1]-a[1]);
  const total = entries.reduce((a,[,v])=>a+v,0);
  if (total === 0) return <p style={{color:'var(--muted)'}}>{emptyText || `No spend in ${currency} yet.`}</p>;
  const totalStr = fmt(total, currency);
  const centreSize = totalStr.length > 9 ? 12 : 16;
  let acc = 0;
  const slices = entries.map(([cat, v]) => {
    const a0 = acc/total*Math.PI*2; acc += v; const a1 = acc/total*Math.PI*2;
    const large = (a1-a0) > Math.PI ? 1 : 0;
    const x0 = 100+80*Math.sin(a0), y0 = 100-80*Math.cos(a0), x1 = 100+80*Math.sin(a1), y1 = 100-80*Math.cos(a1);
    const xi0 = 100+48*Math.sin(a0), yi0 = 100-48*Math.cos(a0), xi1 = 100+48*Math.sin(a1), yi1 = 100-48*Math.cos(a1);
    return { cat, v, color: catColor(cat), d: `M${x0},${y0} A80,80 0 ${large} 1 ${x1},${y1} L${xi1},${yi1} A48,48 0 ${large} 0 ${xi0},${yi0} Z` };
  });
  const isFullCircle = slices.length === 1;
  return (<div style={{display:'flex',flexDirection:'column',alignItems:'center'}}>
    <svg viewBox="0 0 200 200" width="200" height="200" role="img" aria-label="Spend by category pie chart">
      {isFullCircle ? (<><circle cx={100} cy={100} r={80} fill={slices[0].color} stroke="var(--card)" strokeWidth={2} /><circle cx={100} cy={100} r={48} fill="var(--card)" /></>) : slices.map(s=><path key={s.cat} d={s.d} fill={s.color} stroke="var(--card)" strokeWidth={2} />)}
      <text x={100} y={98} textAnchor="middle" fontSize={centreSize} fontWeight={700} fill="var(--text)" style={{fontVariantNumeric:'tabular-nums'}}>{totalStr}</text>
      <text x={100} y={116} textAnchor="middle" fontSize={11} fill="var(--muted)">{centreLabel || 'total'}</text>
    </svg>
    <Legend entries={entries} total={total} currency={currency} extra={legendExtra} />
  </div>);
}
/** month: when given ('YYYY-MM'), the chart always shows that month and
 *  hides its own ‹ › nav; the tracker's card-level selector drives it. */
export function DailyBar({ expenses, myMemberId, view, currency, onShowDay, refLine, month }: { expenses: any[]; myMemberId: string | null; view: 'group' | 'mine'; currency: string; onShowDay?: (day: string) => void; refLine?: { minor: number; label: string } | null; month?: string }) {
  // Fit-to-width: measure the actual container width (ResizeObserver, so
  // it follows phone rotation / window resize), then scale the x-axis to
  // fit it — no horizontal scrolling inside the bar chart. The chart's
  // point is the trend (total height per day, stacked by category), and
  // that trend is only visible at a glance when every day is on screen at
  // once; scrolling hid the shape of the trend behind a viewport.
  // Fallback 320px before the first measurement (first paint, SSR-free).
  const wrapRef = React.useRef<HTMLDivElement | null>(null);
  const [wrapW, setWrapW] = React.useState(320);
  React.useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    setWrapW(el.clientWidth || 320);
    const ro = new ResizeObserver(() => setWrapW(el.clientWidth || 320));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // Tap a bar -> tooltip with that day's exact total and, when the chart
  // currency isn't the user's home currency, a "≈ S$" estimate (Estimate
  // renders nothing otherwise). Phones have no hover, so the old SVG
  // <title> tooltip never showed there. Tap the same bar or anywhere
  // outside to close; switching Group/Mine or currency closes it too.
  const [sel, setSel] = React.useState<string | null>(null);
  const tipRef = React.useRef<HTMLDivElement | null>(null);
  const [tipPos, setTipPos] = React.useState<{ left: number; top: number } | null>(null);
  React.useEffect(() => { setSel(null); }, [view, currency, month]);
  React.useEffect(() => {
    if (!sel) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (t && (t.closest('[data-daybar]') || tipRef.current?.contains(t))) return;
      setSel(null);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [sel]);
  // Frontend aggregation from the already-loaded expenses (no API change):
  // Group = total expense amount per day per category; Mine = requester's
  // split share per day per category. Per currency only, never converted.
  // The x-axis range (trip vs month) is worked out just below.
  const byDay = new Map<string, Record<string, number>>();
  const countByDay = new Map<string, number>();
  for (const e of expenses || []) {
    if (e.currency !== currency) continue;
    let amount = 0;
    if (view === 'group') amount = e.amount_minor || 0;
    else if (myMemberId) amount = (e.splits || []).find((s:any)=>s.member_id===myMemberId)?.amount_minor || 0;
    if (!amount || amount <= 0) continue;
    const day = String(e.date || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    const cat = e.category === 'Uncategorized' ? 'Other' : (e.category || 'Other');
    if (!byDay.has(day)) byDay.set(day, {});
    const row = byDay.get(day)!;
    row[cat] = (row[cat] || 0) + amount;
    countByDay.set(day, (countByDay.get(day) || 0) + 1);
  }
  // DAILY CHART, Jan 2027: the x-axis is now real calendar days, empty
  // ones included, so spacing matches time (it used to list only days
  // with spend, so 22 and 24 Nov sat side by side as if consecutive).
  //   Span <= 45 days (a trip): the whole range, first to last spend day.
  //   Longer (a flat, a Just me tracker): one month at a time with ‹ ›,
  //   so day-to-day trends stay readable; it opens on this month if it has
  //   spend, else the latest month that does.
  const spendDays = Array.from(byDay.keys()).sort();
  const firstDay = spendDays[0] || null, lastDay = spendDays[spendDays.length - 1] || null;
  const spanDays = firstDay && lastDay ? daysBetweenIso(firstDay, lastDay) + 1 : 0;
  const monthly = !!month || spanDays > MONTHLY_AFTER_DAYS;
  const today = todayIso();
  // The nav stops at this month: a future-dated expense shouldn't add a
  // month that's all S$0.00 a day (unless every expense is in the future).
  const lastMonth = lastDay ? (firstDay!.slice(0, 7) <= today.slice(0, 7) && lastDay.slice(0, 7) > today.slice(0, 7) ? today.slice(0, 7) : lastDay.slice(0, 7)) : '';
  const months = monthly && firstDay && lastDay ? monthsBetween(firstDay.slice(0, 7), lastMonth) : [];
  const [pickedMonth, setPickedMonth] = React.useState<string | null>(null);
  const curMonth = month ? month : monthly ? (pickedMonth && months.includes(pickedMonth) ? pickedMonth : months.includes(today.slice(0, 7)) ? today.slice(0, 7) : months[months.length - 1]) : null;
  const days: string[] = !firstDay ? [] : monthly && curMonth ? monthDays(curMonth) : rangeDays(firstDay, lastDay as string);
  const rowOf = (d: string) => byDay.get(d) || {};
  const dayTotals = days.map(d => Object.values(rowOf(d)).reduce((a,b)=>a+b,0));
  const grandTotal = dayTotals.reduce((a,b)=>a+b,0);
  const anySpend = spendDays.length > 0;
  // Month view: average per day so far (the whole month for past ones),
  // the dashed line when there's no budget line, the tooltip's "× average",
  // and the summary row. Today only counts once it has spend, so the
  // average doesn't dip (and today isn't a "no-spend day") first thing.
  const counted = (d: string, i: number) => d < today || (d === today && dayTotals[i] > 0);
  const elapsed = monthly ? days.filter(counted).length : 0;
  const monthAvg = monthly && elapsed > 0 ? Math.round(grandTotal / elapsed) : 0;
  const noSpendDays = monthly ? days.filter((d, i) => d < today && dayTotals[i] === 0).length : 0;
  const prevMonth = curMonth ? shiftMonthKey(curMonth, -1) : null;
  const prevDays = prevMonth ? monthDays(prevMonth) : [];
  const prevTotal = prevDays.reduce((a, d) => a + Object.values(rowOf(d)).reduce((x, y) => x + y, 0), 0);
  const prevAvg = prevMonth && prevTotal > 0 ? Math.round(prevTotal / Math.max(1, prevDays.filter(d => d <= today).length)) : 0;
  const line = refLine || (monthly && monthAvg > 0 ? { minor: monthAvg, label: `${fmt(monthAvg, currency)} a day avg` } : null);
  // No early return here: the tooltip's layout effect below is a hook, so
  // the empty state is returned after it (rules of hooks).
  // BUDGET LINE, Dec 2026: the scale includes the dashed average-per-day
  // line so it never draws above the plot.
  const maxTotal = Math.max(1, ...dayTotals, line ? line.minor : 0);
  const catTotals: Record<string, number> = {};
  for (const d of days) for (const [cat, v] of Object.entries(rowOf(d))) catTotals[cat] = (catTotals[cat] || 0) + v;
  const legendEntries = Object.entries(catTotals).sort((a,b)=>b[1]-a[1]);
  // Geometry: y-axis labels left, x-axis day labels bottom, bars stacked
  // bottom-up in fixed CATEGORIES order (not sorted rank, so a category's
  // segment position is stable across days). X-axis is scaled to fit:
  // slot = plot width / number of days, bar = ~61% of the slot (the old
  // 22/36 ratio), capped at 28px so a few-days chart does not become huge
  // slabs, floored at 2px so a many-days chart still draws a visible
  // trend silhouette. Day labels: see labelStep / dayLabel below.
  // Trade-off, stated plainly: with many days, small category segments
  // inside a thin bar become sub-pixel and unreadable individually — the
  // total height (the trend) and the dominant categories stay readable,
  // which is the point of this chart; per-day exact amounts are already
  // in the expense list below, and tapping a bar shows its day + exact
  // total (and home-currency estimate) in a tooltip.
  // top leaves room for the day-total label above the tallest bar.
  const left = 56, right = 8, top = 24, plotH = 180;
  const svgW = Math.max(200, wrapW);
  const slot = (svgW - left - right) / days.length;
  const barW = Math.max(2, Math.min(28, slot * 0.61));
  const svgH = top + plotH + 36;
  const ticks = [0, maxTotal / 3, (2 * maxTotal) / 3, maxTotal];
  // Labels: day numbers only, with the month on a second row at the start
  // and where it changes. Trips thin them to what fits (~18px per label;
  // the old "MM-DD" labels were ~30px in a ~25px slot and overlapped),
  // always keeping the first, the last and the 1st of a month. Month view
  // labels 1, 5, 10, 15, 20, 25, 30.
  const labelStep = Math.max(1, Math.ceil(18 / Math.max(slot, 1)));
  const dayLabel = (i: number): string | null => {
    const d = Number(days[i].slice(8, 10));
    if (monthly) return [1, 5, 10, 15, 20, 25, 30].includes(d) ? String(d) : null;
    const n = days.length;
    if (i === 0 || i === n - 1 || d === 1 || i % labelStep === 0) {
      // Forced labels: the 1st of a month, then the first and last day.
      // Anything else that would crowd one of them is dropped, and so is a
      // first/last day that crowds a 1st (a range starting on the 31st or
      // ending on the 2nd).
      const isFirst = (j: number) => j >= 0 && j < n && Number(days[j].slice(8, 10)) === 1;
      const crowds = (test: (j: number) => boolean) => { for (let k = 1; k < labelStep; k++) if (test(i + k) || test(i - k)) return true; return false; };
      if (d !== 1) {
        if (crowds(isFirst)) return null;
        if (i !== 0 && i !== n - 1 && crowds(j => j === 0 || j === n - 1)) return null;
      }
      return String(d);
    }
    return null;
  };
  // Month names are wider than day numbers: the opening month's name is
  // dropped when a 1st follows within ~28px (it would sit on "Jan").
  const monthGap = Math.max(1, Math.ceil(28 / Math.max(slot, 1)));
  const monthLabel = (i: number) => (days[i].slice(8, 10) === '01' || (i === 0 && !days.slice(1, monthGap).some(d => d.slice(8, 10) === '01'))) ? new Date(Number(days[i].slice(0, 4)), Number(days[i].slice(5, 7)) - 1, 1).toLocaleDateString('en-GB', { month: 'short' }) : null;
  const isWeekend = (iso: string) => { const w = new Date(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10))).getDay(); return w === 0 || w === 6; };
  // Day totals sit on top of each bar while there's room (~40px per day);
  // on long trips they're hidden and the tap tooltip carries the total.
  const showTotals = slot >= 40;
  const selIdx = sel ? days.indexOf(sel) : -1;
  // Tooltip placement, measured after render: centred above the bar,
  // clamped inside the chart; if there's no room above (tallest bar), it
  // goes at the top of the plot beside the bar instead. Runs after every
  // render (no deps) because the tooltip's size can change on its own,
  // e.g. the "≈ S$" estimate appearing once rates load, or the day's
  // total changing; setTipPos only fires when the position actually moves.
  React.useLayoutEffect(() => {
    const tip = tipRef.current;
    if (selIdx < 0 || !tip) { if (tipPos) setTipPos(null); return; }
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    const cx = left + selIdx * slot + slot / 2;
    const barTop = top + plotH - (dayTotals[selIdx] / maxTotal) * plotH;
    let l = Math.max(0, Math.min(svgW - tw, cx - tw / 2));
    let t = barTop - (showTotals ? 18 : 6) - th;
    if (t < 0) {
      t = 4;
      l = cx - barW / 2 - 8 - tw >= 0 ? cx - barW / 2 - 8 - tw : Math.min(svgW - tw, cx + barW / 2 + 8);
    }
    if (!tipPos || Math.abs(tipPos.left - l) > 0.5 || Math.abs(tipPos.top - t) > 0.5) setTipPos({ left: l, top: t });
  });
  if (!anySpend) return <p style={{color:'var(--muted)'}}>No spend in {currency} yet.</p>;
  const navBtn = (label: string, disabled: boolean, onClick: () => void, d: string) => (
    <button type="button" aria-label={label} disabled={disabled} onClick={onClick} style={{width:40,height:40,borderRadius:'50%',border:'none',background:'var(--field)',color:'var(--text)',display:'flex',alignItems:'center',justifyContent:'center',cursor:disabled ? 'default' : 'pointer',opacity:disabled ? 0.35 : 1,padding:0}}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg></button>);
  return (<div style={{display:'flex',flexDirection:'column',alignItems:'center'}}>
    {monthly && curMonth && !month && <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',width:'100%',margin:'0 0 10px'}}>
      {navBtn('Previous month', months.indexOf(curMonth) <= 0, () => { setSel(null); setPickedMonth(months[months.indexOf(curMonth) - 1]); }, 'M15 18l-6-6 6-6')}
      <strong aria-live="polite">{new Date(Number(curMonth.slice(0, 4)), Number(curMonth.slice(5, 7)) - 1, 1).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' })}</strong>
      {navBtn('Next month', months.indexOf(curMonth) >= months.length - 1, () => { setSel(null); setPickedMonth(months[months.indexOf(curMonth) + 1]); }, 'M9 18l6-6-6-6')}
    </div>}
    <div ref={wrapRef} style={{width:'100%',position:'relative'}}>
      <svg width={svgW} height={svgH} role="img" aria-label="Daily spend by category bar chart" style={{display:'block',margin:'0 auto'}}>
        {ticks.map((t, i) => { const y = top + plotH * (1 - (maxTotal ? t / maxTotal : 0)); return (<g key={i}>
          <line x1={left} x2={svgW - right} y1={y} y2={y} stroke="var(--hairline)" strokeWidth={1} />
          <text x={left - 6} y={y + 4} textAnchor="end" fontSize={10} fill="var(--muted)" style={{fontVariantNumeric:'tabular-nums'}}>{fmt(Math.round(t), currency)}</text>
        </g>); })}
        {days.map((day, i) => isWeekend(day) ? <rect key={`w${day}`} x={left + i * slot} y={top} width={slot} height={plotH} fill="var(--text)" opacity={0.04} aria-hidden="true" /> : null)}
        {days.map((day, i) => {
          const x = left + i * slot + (slot - barW) / 2;
          const labels = (<>
            {dayLabel(i) && <text x={x + barW / 2} y={top + plotH + 16} textAnchor="middle" fontSize={10} fill="var(--muted)" style={{fontVariantNumeric:'tabular-nums'}}>{dayLabel(i)}</text>}
            {monthLabel(i) && <text x={x + barW / 2} y={top + plotH + 30} textAnchor="middle" fontSize={10} fontWeight={700} fill="var(--text)">{monthLabel(i)}</text>}
          </>);
          // Empty day: a slot on the axis (so spacing is real time), a
          // hairline stub, nothing to tap.
          if (dayTotals[i] === 0) return (<g key={day}>{day <= today && <rect x={x} y={top + plotH - 1.5} width={barW} height={1.5} fill="var(--hairline)" />}{labels}</g>);
          let cum = 0;
          const dayCats = Object.keys(rowOf(day));
          const segOrder = [...CATEGORIES, ...dayCats.filter(c => !CATEGORIES.includes(c))];
          const segs = segOrder.filter(c => (rowOf(day)[c] || 0) > 0).map(cat => {
            const v = rowOf(day)[cat];
            const h = maxTotal ? (v / maxTotal) * plotH : 0;
            const y = top + plotH - cum - h;
            cum += h;
            return { cat, v, x, y, h };
          });
          const dim = sel !== null && sel !== day;
          return (<g key={day} data-daybar="" role="button" tabIndex={0} aria-label={`${longDay(day)}: ${fmt(dayTotals[i], currency)}`} aria-pressed={sel === day}
            onClick={() => setSel(sel === day ? null : day)}
            onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSel(sel === day ? null : day); } }}
            style={{cursor:'pointer'}}>
            <g style={{opacity: dim ? 0.3 : 1, transition: 'opacity 0.15s'}}>
              {segs.map(s => (<rect key={s.cat} x={s.x} y={s.y} width={barW} height={Math.max(s.h, 0)} fill={catColor(s.cat)} />))}
              {showTotals && <text x={x + barW / 2} y={top + plotH - cum - 6} textAnchor="middle" fontSize={10} fill={sel === day ? 'var(--text)' : 'var(--muted)'} style={{fontVariantNumeric:'tabular-nums'}}>{compact(dayTotals[i], currency)}</text>}
            </g>
            {labels}
            {/* Full-slot hit area so thin bars are still easy to tap. */}
            <rect x={left + i * slot} y={top} width={slot} height={plotH + 36} fill="transparent" />
          </g>);
        })}
      {line && (()=>{ const y = top + plotH - (line.minor / maxTotal) * plotH; return (<g aria-hidden="true"><line x1={left} x2={svgW - right} y1={y} y2={y} stroke="var(--muted)" strokeWidth={1.5} strokeDasharray="5 4" opacity={0.8} /><text x={svgW - right} y={y - 5} textAnchor="end" fontSize={10} fill="var(--muted)" stroke="var(--card)" strokeWidth={4} paintOrder="stroke" strokeLinejoin="round">{line.label}</text></g>); })()}
      </svg>
      {/* Hardcoded soft shadow on purpose: most themes set --shadow to
      none, and the tooltip needs to lift off the chart card it overlaps. */}
      {selIdx >= 0 && (<div ref={tipRef} role="status" style={{position:'absolute',left:tipPos?.left ?? 0,top:tipPos?.top ?? 0,visibility:tipPos ? 'visible' : 'hidden',background:'var(--card)',border:'var(--border-w) solid var(--border)',borderRadius:'var(--radius-control)',padding:'8px 12px',fontSize:13,lineHeight:1.4,whiteSpace:'nowrap',boxShadow:'0 4px 14px rgba(0,0,0,0.25)',zIndex:1}}>
        <div style={{display:'flex',justifyContent:'space-between',gap:12,color:'var(--muted)'}}><span>{longDay(days[selIdx])}</span><span>{countByDay.get(days[selIdx]) || 0} {(countByDay.get(days[selIdx]) || 0) === 1 ? 'expense' : 'expenses'}</span></div>
        <div style={{display:'flex',alignItems:'baseline',gap:6}}>
          <strong style={{fontSize:15,fontVariantNumeric:'tabular-nums'}}>{fmt(dayTotals[selIdx], currency)}</strong>
          <Estimate minor={dayTotals[selIdx]} cur={currency} />
        </div>
        {/* Compare against whatever the dashed line shows: the budget's
            allowance when there is one, else the month's average. */}
        {refLine && refLine.minor > 0 ? <div style={{fontSize:12,color:'var(--muted)'}}>{(dayTotals[selIdx] / refLine.minor).toFixed(1)}× your daily budget</div>
          : monthly && monthAvg > 0 && <div style={{fontSize:12,color:'var(--muted)'}}>{(dayTotals[selIdx] / monthAvg).toFixed(1)}× {view === 'mine' ? 'your' : 'the'} daily average</div>}
        {/* DAY FILTER, Nov 2026: jump to that day's expenses. */}
        {onShowDay && <button type="button" onClick={()=>{ const d = days[selIdx]; setSel(null); onShowDay(d); }} style={{marginTop:8,width:'100%',minHeight:36,borderRadius:'var(--radius-pill)',border:'none',background:'var(--text)',color:'var(--bg)',fontWeight:700,fontSize:13,cursor:'pointer',display:'flex',alignItems:'center',justifyContent:'center',gap:4,whiteSpace:'nowrap',padding:'0 12px'}}>Show expenses <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><polyline points="9 18 15 12 9 6" /></svg></button>}
      </div>)}
    </div>
    {monthly && <div style={{width:'100%',boxSizing:'border-box'}}>
      {grandTotal === 0 ? <p style={{color:'var(--muted)',fontSize:13,textAlign:'center',margin:'4px 0 8px'}}>Nothing spent this month.</p> : <>
        <div style={{display:'grid',gridTemplateColumns:'repeat(3, minmax(0, 1fr))',gap:8,borderTop:'var(--border-w) solid var(--hairline)',paddingTop:12,marginTop:4}}>
          <div><div style={{fontSize:12,color:'var(--muted)'}}>Total</div><strong style={{fontSize:15,fontVariantNumeric:'tabular-nums'}}>{fmt(grandTotal, currency)}</strong></div>
          <div><div style={{fontSize:12,color:'var(--muted)'}}>Per day</div><strong style={{fontSize:15,fontVariantNumeric:'tabular-nums'}}>{fmt(monthAvg, currency)}</strong></div>
          <div><div style={{fontSize:12,color:'var(--muted)'}}>No-spend days</div><strong style={{fontSize:15}}>{noSpendDays}</strong></div>
        </div>
        <div style={{fontSize:12,color:'var(--muted)',marginTop:8}}>Weekends shaded{prevAvg > 0 && prevMonth ? ` · ${new Date(Number(prevMonth.slice(0, 4)), Number(prevMonth.slice(5, 7)) - 1, 1).toLocaleDateString('en-GB', { month: 'long' })}: ${fmt(prevAvg, currency)} a day` : ''}</div>
      </>}
    </div>}
    <Legend entries={legendEntries} total={grandTotal} currency={currency} />
  </div>);
}

// ---- Daily chart date helpers (Jan 2027) ----
// A group whose spend spans more than this many days shows one month at a time.
const MONTHLY_AFTER_DAYS = 45;
const isoToUtc = (iso: string) => Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10)));
const utcToIso = (t: number) => new Date(t).toISOString().slice(0, 10);
function daysBetweenIso(a: string, b: string) { return Math.round((isoToUtc(b) - isoToUtc(a)) / 86400000); }
function rangeDays(a: string, b: string) { const out: string[] = []; for (let t = isoToUtc(a); t <= isoToUtc(b); t += 86400000) out.push(utcToIso(t)); return out; }
export function monthDays(m: string) { const y = Number(m.slice(0, 4)), mo = Number(m.slice(5, 7)); const last = new Date(Date.UTC(y, mo, 0)).getUTCDate(); return Array.from({ length: last }, (_, i) => `${m}-${String(i + 1).padStart(2, '0')}`); }
export function shiftMonthKey(m: string, by: number) { const d = new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)) - 1 + by, 1)); return d.toISOString().slice(0, 7); }
export function monthsBetween(a: string, b: string) { const out: string[] = []; for (let m = a; m <= b; m = shiftMonthKey(m, 1)) out.push(m); return out; }
