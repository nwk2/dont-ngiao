// PERSONAL BUDGET, Dec 2026. A private budget for YOUR SHARE of a group's
// spending: Total (optional end date -> daily allowance) or Monthly
// (resets on the 1st). The maths is shared/budget.ts, the same code the
// Worker runs for alerts. Pieces:
//   BudgetSummary — top of the Insights card (two meters, nearer limit first)
//   BudgetDetail  — inside the expanded Insights card
//   BudgetNudge   — "Set a budget for your share", dismissible per group
//   BudgetSheet   — set / edit / remove
//   budgetHint    — one line for Add expense
import React, { useState } from 'react';
import { budgetStatus, convertMinor, type Budget, type BudgetStatus, type Share } from '../../../shared/budget';
import { api, fmt, fromMinor, toMinor, CURRENCY_INFO } from '../api';
import { DateField, fmtDay, todayIso } from '../calendar';
import { useFx } from '../fx';
import { AsyncButton, Chev, CurrencyPickerSheet, FieldError, Sheet, btn, dangerBtn, primary, tabPill, tabPillActive, tabTrack, useAction, wide } from '../ui';

export type GroupBudget = Budget & { rates: Record<string, number>; rateDate: string | null };

/** Your share of every expense in the group (optionally leaving one out, for edits). */
export function myShares(group: any, excludeExpenseId?: string): Share[] {
  const me = group.myMemberId; if (!me) return [];
  const out: Share[] = [];
  for (const e of group.expenses || []) {
    if (excludeExpenseId && e.id === excludeExpenseId) continue;
    for (const sp of e.splits || []) if (sp.member_id === me) out.push({ date: e.date, currency: e.currency, minor: Number(sp.amount_minor) });
  }
  return out;
}
export function groupBudgetStatus(group: any, extra?: Share | null, excludeExpenseId?: string): BudgetStatus | null {
  const b: GroupBudget | null = group.myBudget || null; if (!b) return null;
  const shares = myShares(group, excludeExpenseId); if (extra) shares.push(extra);
  return budgetStatus(b, shares, b.rates || {}, todayIso());
}

const meterColor = (pct: number) => pct >= 100 ? 'var(--danger-text)' : pct >= 80 ? 'var(--warn-text)' : 'var(--tint-text)';
const toneColor = (pct: number) => pct >= 100 ? 'var(--danger-text)' : pct >= 80 ? 'var(--warn-text)' : 'var(--text)';
const monthLabel = (key: string) => { const [y, m] = key.split('-').map(Number); return new Date(y, m - 1, 1).toLocaleDateString('en-GB', { month: 'long' }); };
const shortDate = (iso: string) => { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }); };

function Meter({ label, spent, of, cur }: { label: string; spent: number; of: number; cur: string }) {
  const pct = of > 0 ? spent / of * 100 : 0;
  return (<div style={{flex:1,minWidth:0}}>
    <div style={{fontSize:12,color:'var(--muted)'}}>{label}</div>
    <div style={{fontSize:14,fontVariantNumeric:'tabular-nums',whiteSpace:'nowrap',overflow:'hidden',textOverflow:'ellipsis',marginTop:2}}><strong style={{color:toneColor(pct)}}>{fmt(spent, cur)}</strong> <span style={{color:'var(--muted)',fontSize:13}}>/ {fmt(of, cur)}</span></div>
    <div style={{height:6,borderRadius:3,background:'var(--field)',overflow:'hidden',marginTop:6}}><div style={{height:'100%',width:`${Math.min(100, Math.max(0, pct))}%`,background:meterColor(pct)}} /></div>
  </div>);
}

function heading(b: Budget, st: BudgetStatus) {
  const base = b.kind === 'monthly' ? `My budget · ${monthLabel(st.periodKey)}` : 'My budget';
  return `${base}${st.converted ? ` · in ${b.currency} ≈` : ''}`;
}
function rightLabel(b: Budget, st: BudgetStatus) {
  const today = todayIso();
  if (b.kind === 'monthly') return st.daysLeft === 1 ? 'Last day' : `${st.daysLeft} days left`;
  if (!st.periodEnd) return `Since ${shortDate(st.periodStart)}`;
  if (st.daysLeft === 0) return `Ended ${shortDate(st.periodEnd)}`;
  if (today < st.periodStart) return `Starts ${shortDate(st.periodStart)}`;
  return `Day ${st.dayIndex} of ${st.dayCount}`;
}
/** The one-line summary under the meters. */
function summaryLine(b: Budget, st: BudgetStatus): { text: string; color: string } {
  const cur = b.currency;
  if (st.leftMinor < 0) return { text: `${fmt(-st.leftMinor, cur)} over${b.kind === 'monthly' ? ' · resets on the 1st' : ''}`, color: 'var(--danger-text)' };
  if (b.kind === 'total' && st.periodEnd && st.daysLeft === 0) return { text: `${fmt(st.leftMinor, cur)} under`, color: 'var(--tint-text)' };
  if (st.todayAllowanceMinor !== null) {
    const todayLeft = st.todayAllowanceMinor - st.todaySpentMinor;
    const t = todayLeft >= 0 ? `${fmt(todayLeft, cur)} left today` : `${fmt(-todayLeft, cur)} over today`;
    return { text: `${t} · ${fmt(st.leftMinor, cur)} left${b.kind === 'monthly' ? ' this month' : ' in total'}`, color: todayLeft < 0 || st.pct >= 80 ? 'var(--warn-text)' : 'var(--tint-text)' };
  }
  return { text: `${fmt(st.leftMinor, cur)} left`, color: st.pct >= 80 ? 'var(--warn-text)' : 'var(--tint-text)' };
}
function uncountedLine(st: BudgetStatus) {
  const parts = Object.entries(st.uncounted).map(([c, m]) => fmt(m, c));
  return parts.length ? `+ ${parts.join(' + ')} not counted (no exchange rate)` : null;
}

/** Top of the Insights card. Whichever limit is closer goes first. */
export function BudgetSummary({ group, st, onOpen }: { group: any; st: BudgetStatus; onOpen: () => void }) {
  const b: GroupBudget = group.myBudget;
  const cur = b.currency;
  const total = { label: b.kind === 'monthly' ? 'Month' : 'Total', spent: st.spentMinor, of: b.amountMinor };
  const today = st.todayAllowanceMinor !== null ? { label: 'Today', spent: st.todaySpentMinor, of: st.todayAllowanceMinor } : null;
  const meters = today && (today.of > 0 ? today.spent / today.of : 1) > (total.spent / total.of) ? [today, total] : today ? [total, today] : [total];
  const line = summaryLine(b, st);
  const unc = uncountedLine(st);
  return (<button type="button" onClick={onOpen} aria-label="Open my budget" style={{display:'block',width:'100%',textAlign:'left',background:'transparent',border:'none',padding:0,color:'var(--text)',cursor:'pointer',font:'inherit'}}>
    <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:10,gap:8}}>
      <span style={{fontSize:13,fontWeight:700}}>{heading(b, st)}</span>
      <span style={{fontSize:12,color:'var(--muted)',whiteSpace:'nowrap'}}>{rightLabel(b, st)}</span>
    </div>
    <div style={{display:'flex',gap:16}}>{meters.map(m => <Meter key={m.label} label={m.label} spent={m.spent} of={m.of} cur={cur} />)}</div>
    <div style={{fontSize:13,fontWeight:600,color:line.color,marginTop:8}}>{line.text}</div>
    {b.kind === 'total' && !st.periodEnd && st.spentMinor > 0 && st.dayIndex === null && <div style={{fontSize:13,color:'var(--muted)',marginTop:2}}>{fmt(Math.round(st.spentMinor / Math.max(1, daysSince(st.periodStart))), cur)} a day over {daysSince(st.periodStart)} {daysSince(st.periodStart) === 1 ? 'day' : 'days'}</div>}
    {unc && <div style={{fontSize:12,color:'var(--muted)',marginTop:4}}>{unc}</div>}
  </button>);
}
function daysSince(iso: string) { const [y, m, d] = iso.split('-').map(Number); const t = todayIso().split('-').map(Number); return Math.max(1, Math.round((Date.UTC(t[0], t[1]-1, t[2]) - Date.UTC(y, m-1, d)) / 86400000) + 1); }

/** Inside the expanded Insights card: the fuller view plus Edit. */
export function BudgetDetail({ group, st, onEdit }: { group: any; st: BudgetStatus; onEdit: () => void }) {
  const b: GroupBudget = group.myBudget;
  const cur = b.currency;
  const before = st.spentMinor - st.todaySpentMinor;
  return (<div style={{marginBottom:14}}>
    <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:10}}>
      <span style={{fontSize:13,fontWeight:700}}>{heading(b, st)}</span>
      <button type="button" onClick={onEdit} style={{background:'transparent',border:'none',color:'var(--tint-text)',fontWeight:700,fontSize:14,cursor:'pointer',minHeight:36,padding:'0 4px'}}>Edit</button>
    </div>
    <Meter label={b.kind === 'monthly' ? 'Month' : 'Total'} spent={st.spentMinor} of={b.amountMinor} cur={cur} />
    <div style={{fontSize:13,color:summaryLine(b, st).color,fontWeight:600,margin:'6px 0 12px'}}>{st.leftMinor >= 0 ? `${Math.floor(st.pct)}% used · ${fmt(st.leftMinor, cur)} left` : `${fmt(-st.leftMinor, cur)} over${b.kind === 'monthly' ? ' · resets on the 1st' : ''}`}</div>
    {st.todayAllowanceMinor !== null && <>
      <Meter label="Today" spent={st.todaySpentMinor} of={st.todayAllowanceMinor} cur={cur} />
      <div style={{fontSize:13,color:'var(--muted)',marginTop:6}}>{fmt(b.amountMinor - before, cur)} ÷ {st.daysLeft} {st.daysLeft === 1 ? 'day' : 'days'} left, today included{st.avgPerDayMinor !== null ? ` · ${fmt(st.avgPerDayMinor, cur)} a day on average` : ''}</div>
    </>}
    {b.kind === 'total' && !st.periodEnd && <div style={{fontSize:13,color:'var(--muted)'}}>Add an end date to get a daily amount.</div>}
    {uncountedLine(st) && <div style={{fontSize:12,color:'var(--muted)',marginTop:6}}>{uncountedLine(st)}</div>}
    {st.converted && <div style={{fontSize:12,color:'var(--muted)',marginTop:4}}>Other currencies at {b.rateDate ? `the ${shortDate(b.rateDate)}` : "today's"} rate.</div>}
  </div>);
}

const nudgeKey = (gid: string) => `duesy-budget-nudge-${gid}`;
export function budgetNudgeDismissed(gid: string) { try { return localStorage.getItem(nudgeKey(gid)) === '1'; } catch { return false; } }
/** "Set a budget for your share", dismissible per group (this device). */
export function BudgetNudge({ groupId, onSet, onDismiss }: { groupId: string; onSet: () => void; onDismiss: () => void }) {
  return (<div style={{display:'flex',alignItems:'center',gap:8}}>
    <button type="button" onClick={onSet} style={{flex:1,display:'flex',alignItems:'center',gap:8,background:'transparent',border:'none',color:'var(--tint-text)',fontWeight:700,fontSize:14,cursor:'pointer',minHeight:36,padding:0,textAlign:'left'}}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></svg>
      Set a budget for your share
    </button>
    <button type="button" aria-label="Hide budget suggestion" onClick={()=>{ try { localStorage.setItem(nudgeKey(groupId), '1'); } catch { /* ignore */ } onDismiss(); }} style={{width:36,height:36,background:'transparent',border:'none',color:'var(--muted)',display:'flex',alignItems:'center',justifyContent:'center',cursor:'pointer',padding:0}}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg>
    </button>
  </div>);
}

/** One line for Add expense: your share and what it does to the nearer limit.
 *  Null when there's no budget, you're not in the split, or the amount isn't valid. */
export function budgetHint(group: any, share: Share | null, editingId?: string): { text: string; tone: 'ok' | 'warn' | 'over' } | null {
  const b: GroupBudget | null = group.myBudget || null;
  if (!b || !share || share.minor <= 0) return null;
  const inBudget = convertMinor(share.minor, share.currency, b.currency, b.rates || {});
  if (inBudget === null) return { text: `Your share ${fmt(share.minor, share.currency)} · no exchange rate, not counted`, tone: 'ok' };
  const shareText = share.currency === b.currency ? fmt(share.minor, share.currency) : `≈ ${fmt(inBudget, b.currency)}`;
  const before = groupBudgetStatus(group, null, editingId);
  const after = groupBudgetStatus(group, share, editingId);
  if (!before || !after) return null;
  // Out of this month's period (monthly) — say nothing rather than guess.
  if (b.kind === 'monthly' && share.date.slice(0, 7) !== after.periodKey) return null;
  if (share.date === todayIso() && before.todayAllowanceMinor !== null) {
    const left = before.todayAllowanceMinor - after.todaySpentMinor;
    if (left >= 0) return { text: `Your share ${shareText} · leaves ${fmt(left, b.currency)} for today`, tone: 'ok' };
    return { text: `Your share ${shareText} · ${fmt(-left, b.currency)} over today`, tone: after.leftMinor < 0 ? 'over' : 'warn' };
  }
  if (after.leftMinor < 0) return { text: `Your share ${shareText} · ${fmt(-after.leftMinor, b.currency)} over budget`, tone: 'over' };
  return { text: `Your share ${shareText} · ${fmt(after.leftMinor, b.currency)} left`, tone: after.pct >= (b.alertPct ?? 80) ? 'warn' : 'ok' };
}

const PRESETS = [50, 75, 80, 90];

/** Set, edit or remove your budget for this group. */
export function BudgetSheet({ group, onClose, reload }: { group: any; onClose: () => void; reload: (d?: any) => void }) {
  const existing: GroupBudget | null = group.myBudget || null;
  const fx = useFx();
  const firstExpense = (group.expenses || []).reduce((a: string | null, e: any) => (!a || e.date < a ? e.date : a), null as string | null);
  const groupIsOld = !!firstExpense && (Date.now() - new Date(firstExpense).getTime()) > 31 * 86400000;
  const [kind, setKind] = useState<'total' | 'monthly'>(existing ? existing.kind : groupIsOld ? 'monthly' : 'total');
  const [currency, setCurrency] = useState<string>(existing ? existing.currency : (fx.home || group.defaultCurrency));
  const [amount, setAmount] = useState(existing ? fromMinor(existing.amountMinor, existing.currency) : '');
  const [endDate, setEndDate] = useState<string>(existing?.endDate || '');
  const [showEnd, setShowEnd] = useState(false);
  const [notify, setNotify] = useState(existing ? existing.alertPct !== null : true);
  const initialPct = existing?.alertPct ?? 80;
  const [pct, setPct] = useState<number>(initialPct);
  const [custom, setCustom] = useState(!PRESETS.includes(initialPct));
  const [customText, setCustomText] = useState(PRESETS.includes(initialPct) ? '' : String(initialPct));
  const [showCurrency, setShowCurrency] = useState(false);
  const [convertOffer, setConvertOffer] = useState<{ from: string; to: string; amount: string; converted: string } | null>(null);
  const save = useAction(); const remove = useAction();
  const minor = toMinor(amount, currency);
  const effPct = custom ? Number(customText) : pct;
  const pctValid = !notify || (Number.isInteger(effPct) && effPct >= 10 && effPct <= 99);
  const today = todayIso();
  const daysLeft = endDate ? Math.round((Date.UTC(+endDate.slice(0,4), +endDate.slice(5,7)-1, +endDate.slice(8,10)) - Date.UTC(+today.slice(0,4), +today.slice(5,7)-1, +today.slice(8,10))) / 86400000) + 1 : null;
  const sym = CURRENCY_INFO[currency]?.sym || currency;
  // The draft budget run through the same maths as the card, so the
  // sheet's "for today" matches what you'll see after saving. Rates are
  // only known for the saved currency; another one counts same-currency
  // spend only until saved (the server returns its rates then).
  const draftSt = minor ? budgetStatus({ kind, amountMinor: minor, currency, endDate: kind === 'total' && endDate ? endDate : null, alertPct: null }, myShares(group), existing && existing.currency === currency ? existing.rates || {} : {}, today) : null;

  // Convert the amount to another currency, with whichever rates we have:
  // the budget's own (base = its currency) or the home-currency estimates.
  function convertAmount(fromCur: string, toCur: string, v: number | null): string | null {
    if (v === null) return null;
    const r1 = existing && existing.currency === fromCur ? existing.rates?.[toCur] : undefined;
    let major: number | null = null;
    const fromMajor = fromMinor(v, fromCur);
    if (r1 && r1 > 0) major = Number(fromMajor) * r1;
    else if (fx.home && fx.rates) {
      const toHome = fromCur === fx.home ? Number(fromMajor) : (fx.rates[fromCur] ? Number(fromMajor) / fx.rates[fromCur] : null);
      if (toHome !== null) major = toCur === fx.home ? toHome : (fx.rates[toCur] ? toHome * fx.rates[toCur] : null);
    }
    if (major === null) return null;
    const m = toMinor(String(major), toCur); if (m === null) return null;
    // Round to a friendly figure: whole units, or tens for big numbers.
    const whole = Math.round(Number(fromMinor(m, toCur)));
    const nice = whole >= 1000 ? Math.round(whole / 10) * 10 : whole;
    return String(nice);
  }
  const pickCurrency = (c: string) => {
    setShowCurrency(false);
    if (c === currency) return;
    const conv = convertAmount(currency, c, minor);
    if (conv && minor) setConvertOffer({ from: currency, to: c, amount, converted: conv });
    else setConvertOffer(null);
    setCurrency(c);
  };

  const pill = (label: string, active: boolean, onClick: () => void) => (
    <button key={label} type="button" role="radio" aria-checked={active} onClick={onClick} style={{flex:1,minHeight:36,borderRadius:'var(--radius-pill)',border:`var(--border-w) solid ${active ? 'var(--tint-text)' : 'var(--border)'}`,background:active ? 'var(--tint-bg)' : 'transparent',color:active ? 'var(--tint-text)' : 'var(--text)',fontWeight:active ? 700 : 500,fontSize:14,cursor:'pointer',padding:0}}>{label}</button>);

  return (<Sheet title={existing ? 'My budget' : 'Set a budget'} onClose={onClose} draggable={false} closeOnBackdrop={false} maxHeight="92vh">
    <p style={{fontSize:13,color:'var(--muted)',margin:'6px 0 14px',display:'flex',alignItems:'center',gap:6}}>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" /></svg>
      Only you see this. It covers your share.
    </p>
    <div role="radiogroup" aria-label="Budget type" style={{...tabTrack,marginBottom:6}}>
      <button type="button" role="radio" aria-checked={kind==='total'} style={kind==='total'?tabPillActive:tabPill} onClick={()=>setKind('total')}>Total</button>
      <button type="button" role="radio" aria-checked={kind==='monthly'} style={kind==='monthly'?tabPillActive:tabPill} onClick={()=>setKind('monthly')}>Monthly</button>
    </div>
    <p style={{fontSize:12,color:'var(--muted)',margin:'0 2px 12px'}}>{kind === 'total' ? 'One amount for everything in this group.' : 'Resets on the 1st of every month.'}</p>
    <div style={{display:'flex',alignItems:'baseline',justifyContent:'center',gap:6,padding:'6px 0 2px'}}>
      <span style={{fontSize:32,fontWeight:700}}>{sym}</span>
      <input aria-label="Budget amount" inputMode="decimal" placeholder="0" value={amount} onChange={e=>{ setAmount(e.target.value); setConvertOffer(null); }} onFocus={e=>e.target.select()} style={{width:`${Math.max(amount.length || 1, 2)}ch`,background:'transparent',border:'none',outline:'none',color:'var(--text)',fontSize:32,fontWeight:700,padding:0,textAlign:'left'}} />
    </div>
    <div style={{textAlign:'center',marginBottom:12}}>
      <button type="button" onClick={()=>setShowCurrency(true)} style={{background:'transparent',border:'none',color:'var(--muted)',fontSize:14,cursor:'pointer',minHeight:36,display:'inline-flex',alignItems:'center',gap:4}}>{currency} · {CURRENCY_INFO[currency]?.name || currency}<Chev /></button>
    </div>
    {convertOffer && <div role="alertdialog" aria-label="Convert the budget amount" style={{background:'var(--tint-bg)',borderRadius:'var(--radius-card)',padding:'12px 14px',marginBottom:12}}>
      <div style={{fontSize:14,lineHeight:1.45}}>Your budget was <strong>{fmt(toMinor(convertOffer.amount, convertOffer.from) || 0, convertOffer.from)}</strong>. Convert it to <strong>≈ {fmt(toMinor(convertOffer.converted, convertOffer.to) || 0, convertOffer.to)}</strong> at today's rate?</div>
      <div style={{display:'flex',gap:8,marginTop:10}}>
        <button type="button" style={{...btn,flex:1}} onClick={()=>setConvertOffer(null)}>Keep {fmt(toMinor(convertOffer.amount, convertOffer.to) || 0, convertOffer.to)}</button>
        <button type="button" style={{...primary,flex:1}} onClick={()=>{ setAmount(convertOffer.converted); setConvertOffer(null); }}>Convert</button>
      </div>
    </div>}
    {kind === 'total' && <div style={{background:'var(--card)',border:'var(--border-w) solid var(--border)',borderRadius:'var(--radius-card)',marginBottom:12}}>
      <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',padding:'6px 6px 6px 14px',minHeight:44}}>
        <span style={{color:'var(--muted)'}}>Ends on <span style={{fontSize:12}}>(optional)</span></span>
        <span style={{display:'flex',alignItems:'center',gap:2}}>
          <button type="button" onClick={()=>setShowEnd(v=>!v)} style={{background:'transparent',border:'none',color:'var(--text)',fontSize:15,cursor:'pointer',minHeight:36}}>{endDate ? fmtDay(endDate) : 'Add date'}</button>
          {endDate && <button type="button" aria-label="Clear end date" onClick={()=>{ setEndDate(''); setShowEnd(false); }} style={{width:32,height:32,background:'transparent',border:'none',color:'var(--muted)',display:'flex',alignItems:'center',justifyContent:'center',cursor:'pointer',padding:0}}><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg></button>}
        </span>
      </div>
      {showEnd && <div style={{padding:'0 14px 12px'}}><DateField id="budget-end" value={endDate || today} onChange={(v)=>{ setEndDate(v); setShowEnd(false); }} autoOpen /></div>}
      <div style={{borderTop:'var(--border-w) solid var(--border)',padding:'10px 14px',fontSize:13,lineHeight:1.45,color:'var(--muted)'}}>
        {endDate && daysLeft !== null && daysLeft > 0 && minor && draftSt ? <>{daysLeft} {daysLeft === 1 ? 'day' : 'days'} left, today included · {draftSt.spentMinor > 0
            ? (draftSt.todayAllowanceMinor !== null ? <><strong style={{color:'var(--text)'}}>{fmt(draftSt.todayAllowanceMinor, currency)}</strong> for today, from what's left</> : <>already over this amount</>)
            : <>about <strong style={{color:'var(--text)'}}>{fmt(Math.floor(minor / daysLeft), currency)} a day</strong></>}.</>
          : endDate && daysLeft !== null && daysLeft <= 0 ? 'That date has passed: the budget will show the final result.'
          : 'Leave it empty to track the total only.'}
      </div>
    </div>}
    <div style={{background:'var(--card)',border:'var(--border-w) solid var(--border)',borderRadius:'var(--radius-card)'}}>
      <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',padding:'8px 14px',minHeight:44}}>
        <span>Notify me</span>
        <button type="button" role="switch" aria-checked={notify} aria-label="Notify me" onClick={()=>setNotify(v=>!v)} style={{width:50,height:30,borderRadius:15,border:'none',background:notify ? 'var(--accent)' : 'var(--field)',position:'relative',cursor:'pointer',flexShrink:0,padding:0}}>
          <span style={{position:'absolute',top:3,left:notify ? 23 : 3,width:24,height:24,borderRadius:'50%',background:notify ? 'var(--accent-text)' : 'var(--muted)',transition:'left .15s'}} />
        </button>
      </div>
      {notify && <div style={{borderTop:'var(--border-w) solid var(--border)',padding:'10px 14px 12px'}}>
        <div style={{fontSize:13,color:'var(--muted)',marginBottom:8}}>Warn me at</div>
        <div role="radiogroup" aria-label="Warning threshold" style={{display:'flex',gap:6}}>
          {PRESETS.map(p => pill(`${p}%`, !custom && pct === p, ()=>{ setCustom(false); setPct(p); }))}
          {pill('Custom', custom, ()=>setCustom(true))}
        </div>
        {custom && <div style={{display:'flex',alignItems:'center',gap:8,marginTop:8}}><input aria-label="Custom threshold" inputMode="numeric" value={customText} onChange={e=>setCustomText(e.target.value.replace(/[^0-9]/g,'').slice(0,2))} placeholder="85" style={{width:64,minHeight:40,boxSizing:'border-box',borderRadius:'var(--radius-control)',border:'var(--border-w) solid var(--border)',background:'var(--field)',color:'var(--text)',fontSize:16,padding:'0 10px'}} /><span style={{color:'var(--muted)'}}>%</span></div>}
        <div style={{fontSize:13,marginTop:8}}>{pctValid && minor ? <><strong>{effPct}%</strong> <span style={{color:'var(--muted)'}}>· when {fmt(Math.round(minor * (100 - effPct) / 100), currency)} is left</span></> : <span style={{color:'var(--muted)'}}>Pick 10–99%.</span>}</div>
        <div style={{fontSize:13,color:'var(--muted)',marginTop:2}}>Plus once if you go over. Never more than one alert a day.</div>
      </div>}
    </div>
    <FieldError msg={save.error || remove.error} top={12} />
    <AsyncButton style={{...primary,...wide,marginTop:14,...(!minor || !pctValid ? { background:'var(--accent-disabled)', borderColor:'var(--accent-disabled)', color:'var(--accent-text-disabled)' } : {})}} disabled={!minor || !pctValid}
      onClick={save.run(async()=>{ const d = await api(`/api/groups/${group.id}/budget`, 'PUT', { kind, amountMinor: minor, currency, endDate: kind === 'total' && endDate ? endDate : null, alertPct: notify ? effPct : null, today }); reload(d); })}>
      {existing ? 'Save budget' : 'Set budget'}
    </AsyncButton>
    {existing && <AsyncButton style={{...dangerBtn,...wide,marginTop:8,background:'transparent',borderColor:'transparent'}} onClick={remove.run(async()=>{ const d = await api(`/api/groups/${group.id}/budget`, 'DELETE'); reload(d); })}>Remove budget</AsyncButton>}
    {showCurrency && <CurrencyPickerSheet current={currency} onClose={()=>setShowCurrency(false)} onPick={pickCurrency} />}
  </Sheet>);
}
