import { Estimate } from './Fx';
import { budgetHint } from './Budget';
import { equalSplit, percentSplit } from '../../../shared/money';
import React, { useState } from 'react';
import { api, evaluateAmount, fmt, fromMinor, isAmountExpression, toMinor } from '../api';
import { DateField, fmtDate, todayIso } from '../calendar';
import { AsyncButton, CURRENCY_INFO, CategoryPickerSheet, Chev, CurrencyPickerSheet, EXP_CAT_COLORS, PayerPickerSheet, Sheet, avatar, balCard, balHairline, catIcon, initials, input, memberDotColor, personDisplay, primary, tabPill, tabPillActive, tabTrack, wide, FieldError } from '../ui';

// New expenses start on the category most recently entered in this group
// (by created_at, not expense date), falling back to Other.
export function lastCategory(group: any): string {
  let best: any = null;
  for (const e of group.expenses || []) if (!best || String(e.created_at) > String(best.created_at)) best = e;
  return best?.category || 'Other';
}
export function ExpenseModal({ group, expense, onClose, reload }: any) {
  // Add expense as a BOTTOM SHEET (revamp, dark only). REDESIGN 2026-11-06:
  // one grouped card with hairline rows (Description, Category, Currency,
  // Paid by, Split, Date) — a single field language, replacing the three
  // the old form mixed (bordered input, wrapping pills, big cards) and
  // the inline 19-currency pill grid with its redundant 'SGD ▾' text-
  // chevron pill. Currency/Category/Paid by open picker sheets (searchable
  // for currency); Split/Date expand their editors inline below their
  // row. Amount header, submit logic, split math and validation unchanged.
  // - amount header: fixed currency symbol prefix (not editable, symbol
  //   changes with currency) + numeric input only, select-all on focus.
  //   The input is sized to its content (ch) so the symbol + digits
  //   centre as one group (2026-11-06).
  const [modalError, setModalError] = useState('');
  // JUST ME, Dec 2026: in a group with only you in it there's nobody to
  // pay or split with, so the Paid by and Split rows are hidden (the
  // defaults — you paid, split equally among the one member — still hold).
  const solo = group.members.length === 1;
  // EDIT, Nov 2026: when `expense` is passed, every field pre-fills from
  // it. The original split mode is not stored on the expense row, so an
  // edit always starts as 'exact' with the stored per-person amounts —
  // the faithful reproduction of the split; switching to Equal/Percent
  // re-derives it. Any member may edit any expense (same rule as delete).
  const [description, setDescription] = useState(expense ? expense.description : ''); const [amount, setAmount] = useState(expense ? fromMinor(expense.amount_minor, expense.currency) : ''); const [currency, setCurrency] = useState(expense ? expense.currency : group.defaultCurrency);
  const [date, setDate] = useState(expense ? expense.date : todayIso()); const [payer, setPayer] = useState(expense ? expense.paid_by_member_id : (group.myMemberId || group.members[0]?.id || '')); const [category, setCategory] = useState(expense ? expense.category : lastCategory(group));
  const [splitType, setSplitType] = useState<'equal'|'exact'|'percent'>(expense ? 'exact' : 'equal');
  const [selected, setSelected] = useState<string[]>(expense ? expense.splits.map((s:any)=>s.member_id) : group.members.map((m:any)=>m.id));
  const [percents, setPercents] = useState<Record<string,string>>({}); const [exact, setExact] = useState<Record<string,string>>(expense ? Object.fromEntries(expense.splits.map((s:any)=>[s.member_id, fromMinor(s.amount_minor, expense.currency)])) : {});
  const [showCurrencyPicker, setShowCurrencyPicker] = useState(false); const [showCategoryPicker, setShowCategoryPicker] = useState(false); const [showPayerPicker, setShowPayerPicker] = useState(false); const [showSplit, setShowSplit] = useState(false); const [showDate, setShowDate] = useState(false);
  const toggle = (id:string)=> setSelected(s=> s.includes(id) ? s.filter(x=>x!==id) : [...s, id]);
  // AMOUNT MATHS, Nov 2026: the field accepts sums ("12.50+8+3.20").
  // effAmount is what everything else reads: the result while the sum is
  // valid, '' while it's incomplete, or the plain number as typed. On blur
  // a valid sum is replaced by its result.
  const effOf = (v: string) => { if (!isAmountExpression(v)) return v; const r = evaluateAmount(v); return r !== null && r > 0 ? String(r) : ''; };
  const effAmount = effOf(amount);
  const amountIsSum = isAmountExpression(amount);
  const [amountFocus, setAmountFocus] = useState(false);
  const addOp = (op: string) => setAmount(prev => { const t = prev.trim(); if (!t) return prev; return (/[+\-×÷*/xX−]$/.test(t) ? t.slice(0, -1) : t) + op; });
  const splitLabel = splitType==='equal' ? 'Equally' : splitType==='exact' ? 'Exact amounts' : 'Percentages';
  // LIVE SPLIT TOTAL, Nov 2026 polish: Exact and Percent show a running
  // total under the rows, and Save stays disabled (with the reason on the
  // button) until the split balances. Mirrors the worker's checks, which
  // stay as the backstop: participants >= 1, exact sums to the total,
  // percentages sum to 100 (+-0.001).
  const totalMinor = toMinor(effAmount, currency);
  const exactMinors = selected.map(id => toMinor(exact[id] || '', currency));
  const exactAllValid = exactMinors.every(v => v !== null);
  const exactSum = exactMinors.reduce((a: number, v) => a + (v || 0), 0);
  const pctSum = selected.reduce((a, id) => a + (Number(percents[id]) || 0), 0);
  const pctRound = Math.round(pctSum * 1000) / 1000;
  const split: { ok: boolean; reason: string; status: React.ReactNode | null } = (() => {
    if (selected.length === 0) return { ok: false, reason: 'Pick at least one person', status: null };
    if (splitType === 'exact') {
      if (totalMinor === null) return { ok: false, reason: 'Enter the total first', status: null };
      const left = totalMinor - exactSum;
      const ok = exactAllValid && left === 0;
      const reason = !exactAllValid ? 'Fill in every amount' : left > 0 ? `Assign ${fmt(left, currency)} more to save` : left < 0 ? `${fmt(-left, currency)} too much — lower an amount` : '';
      const pct = totalMinor > 0 ? Math.min(100, Math.max(0, exactSum / totalMinor * 100)) : 0;
      return { ok, reason, status: <SplitMeter pct={pct} ok={ok} over={left < 0} left={`${fmt(exactSum, currency)} of ${fmt(totalMinor, currency)}`} right={ok ? 'Adds up' : left > 0 ? `${fmt(left, currency)} left` : `${fmt(-left, currency)} over`} /> };
    }
    if (splitType === 'percent') {
      const left = Math.round((100 - pctSum) * 1000) / 1000;
      const ok = Math.abs(100 - pctSum) <= 0.001;
      const reason = ok ? '' : left > 0 ? `Add ${left}% more to save` : `${-left}% too much — lower one`;
      return { ok, reason, status: <SplitMeter pct={Math.min(100, Math.max(0, pctSum))} ok={ok} over={left < 0} left={`${pctRound}% of 100%`} right={ok ? 'Adds up' : left > 0 ? `${left}% left` : `${-left}% over`} /> };
    }
    return { ok: true, reason: '', status: null };
  })();
  // EDIT: Save stays disabled until something actually changed — an
  // unedited expense must not look clickable. The baseline is the stored
  // expense: the edit form always starts in 'exact' mode with the stored
  // per-person amounts (the original split mode isn't stored), so a switch
  // away from 'exact' is itself a change. Amounts compare by minor value,
  // so "6100" and "6100.00" count as the same. (Add mode is always dirty:
  // a new expense has nothing to compare against.)
  const dirty = expense ? (
    description !== expense.description
    || toMinor(effAmount, currency) !== expense.amount_minor
    || currency !== expense.currency || date !== expense.date
    || payer !== expense.paid_by_member_id || category !== expense.category
    || splitType !== 'exact'
    || selected.length !== expense.splits.length
    || !selected.every(id => expense.splits.some((s: any) => s.member_id === id))
    || (splitType === 'exact' && selected.some(id => {
      const orig = expense.splits.find((s: any) => s.member_id === id);
      return !orig || toMinor(exact[id] || '', currency) !== orig.amount_minor;
    }))
  ) : true;
  // RESCALE, Nov 2026: in 'exact' mode the per-person amounts are frozen
  // at the values they had when the split was set, so changing the total
  // used to break the sum (116.50 + 116.50 != 1.00) and the server
  // rejected the save with 'Exact amounts must cover all participants
  // and sum to the total'. Now, when the total changes, the exact
  // amounts re-scale proportionally to the new total — the ratio is
  // preserved, an equal split stays equal, and the rounding remainder
  // goes to the payer (same rule as equalSplit). The base is the SUM of
  // the current exact amounts, not the previous total, so it still works
  // when the user clears the field first (select-all + delete leaves the
  // amount temporarily empty/invalid — the exact amounts still encode
  // the old total via their sum). Skips when the new total is invalid,
  // when any selected participant lacks a valid exact amount, or when
  // the old sum is zero. Only applies in 'exact' mode — 'equal' and
  // 'percent' already re-derive from the total at save time.
  const rescaleExact = (newAmountStr: string) => {
    if (splitType !== 'exact') return;
    const newTotal = toMinor(newAmountStr, currency);
    if (newTotal === null) return;
    const ids = selected;
    const oldMinors = ids.map(id => toMinor(exact[id] || '', currency));
    if (oldMinors.some(v => v === null)) return;
    const oldSum = (oldMinors as number[]).reduce((a, b) => a + b, 0);
    if (oldSum <= 0) return;
    const scaled = (oldMinors as number[]).map(v => Math.round(v * newTotal / oldSum));
    const diff = newTotal - scaled.reduce((a, b) => a + b, 0);
    const adjustIdx = ids.indexOf(payer) >= 0 ? ids.indexOf(payer) : 0;
    scaled[adjustIdx] += diff;
    const next: Record<string, string> = { ...exact };
    ids.forEach((id, i) => { next[id] = fromMinor(scaled[i], currency); });
    setExact(next);
  };
  const sym = (cur:string) => CURRENCY_INFO[cur]?.sym || cur;
  const payerPerson = personDisplay(group, payer, group.members.find((m:any)=>m.id===payer)?.name);
  const rowBtn: React.CSSProperties = {display:'flex',alignItems:'center',gap:12,width:'100%',background:'transparent',border:'none',borderTop:balHairline,padding:'13px 14px',color:'var(--text)',cursor:'pointer',textAlign:'left'};
  return (<>
    <Sheet title={expense ? 'Edit expense' : 'Add expense'} onClose={onClose} maxHeight="88vh">
        <div style={{display:'flex',alignItems:'center',justifyContent:'center',gap:6,padding:'12px 0 4px'}}><span style={{fontSize:36,fontWeight:700,lineHeight:1}}>{sym(currency)}</span><input style={{width:`${Math.max((amount || '0.00').length, 1)}ch`,maxWidth:'80%',background:'transparent',border:'none',color:'var(--text)',fontSize:amount.length>9?28:36,fontWeight:700,lineHeight:1,padding:0,textAlign:'center',outline:'none'}} inputMode="decimal" placeholder="0.00" value={amount} onChange={e=>{ setAmount(e.target.value); rescaleExact(effOf(e.target.value)); }} onFocus={e=>{ e.target.select(); setAmountFocus(true); }} onBlur={()=>{ setAmountFocus(false); if (amountIsSum) { const m = toMinor(effAmount, currency); if (m !== null) setAmount(fromMinor(m, currency)); } }} aria-label="Amount" /></div>
        {amountIsSum && <div aria-live="polite" style={{textAlign:'center',fontSize:15,fontWeight:600,color:effAmount ? 'var(--tint-text)' : 'var(--muted)',marginBottom:4,fontVariantNumeric:'tabular-nums'}}>{effAmount ? `= ${fmt(toMinor(effAmount, currency) || 0, currency)}` : '= …'}</div>}
        {amountFocus && <div style={{display:'flex',justifyContent:'center',gap:8,margin:'4px 0 8px'}}>
          {/* Line icons, not the + − × ÷ characters: those sit at different
          heights in each theme font, so they never looked centred. */}
          {([['+','Plus',<><line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" /></>],
             ['−','Minus',<line x1="5" y1="12" x2="19" y2="12" />],
             ['×','Times',<><line x1="6.5" y1="6.5" x2="17.5" y2="17.5" /><line x1="17.5" y1="6.5" x2="6.5" y2="17.5" /></>],
             ['÷','Divided by',<><line x1="5" y1="12" x2="19" y2="12" /><circle cx="12" cy="6.5" r="1.3" fill="currentColor" stroke="none" /><circle cx="12" cy="17.5" r="1.3" fill="currentColor" stroke="none" /></>]] as const).map(([op,label,icon])=>(<button key={op} type="button" aria-label={label} onPointerDown={e=>e.preventDefault()} onMouseDown={e=>e.preventDefault()} onClick={()=>addOp(op)} style={{width:52,height:40,borderRadius:'var(--radius-pill)',border:'var(--border-w) solid var(--border)',background:'var(--field)',color:'var(--text)',cursor:'pointer',display:'flex',alignItems:'center',justifyContent:'center',padding:0}}><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">{icon}</svg></button>))}
        </div>}
        {(() => { const m = toMinor(effAmount, currency); return m ? <div style={{display:'flex',justifyContent:'center',marginBottom:4}}><Estimate minor={m} cur={currency} suffix="at today’s rate" style={{fontSize:14}} /></div> : null; })()}
        <div style={{...balCard,marginBottom:12}}>
          <label style={{display:'block',padding:'10px 14px 12px'}}><span style={{display:'block',fontSize:13,color:'var(--muted)',marginBottom:6}}>Description</span><input style={{...input,margin:0}} placeholder="What was it for?" value={description} onChange={e=>setDescription(e.target.value)} aria-label="Description" /></label>
          <button type="button" onClick={()=>setShowCategoryPicker(true)} style={rowBtn}><span style={{fontSize:15,color:'var(--muted)',flexShrink:0}}>Category</span><span style={{flex:1}} /><span style={{display:'flex',alignItems:'center',gap:8}}><span style={{width:28,height:28,borderRadius:8,background:EXP_CAT_COLORS[category] || 'var(--muted)',display:'flex',alignItems:'center',justifyContent:'center',flexShrink:0}}>{catIcon(category)}</span><span style={{fontSize:15}}>{category}</span></span><Chev /></button>
          <button type="button" onClick={()=>setShowCurrencyPicker(true)} style={rowBtn}><span style={{fontSize:15,color:'var(--muted)',flexShrink:0}}>Currency</span><span style={{flex:1}} /><span style={{display:'flex',alignItems:'center',gap:6}}><span style={{fontSize:15}}>{currency}</span><span style={{fontSize:15,color:'var(--muted)'}}>· {CURRENCY_INFO[currency]?.name || ''}</span></span><Chev /></button>
          {!solo && <button type="button" onClick={()=>setShowPayerPicker(true)} style={rowBtn}><span style={{fontSize:15,color:'var(--muted)',flexShrink:0}}>Paid by</span><span style={{flex:1}} /><span style={{display:'flex',alignItems:'center',gap:8}}><span style={{...avatar,width:28,height:28,fontSize:12,background:memberDotColor(group,payer)}}>{initials(payerPerson.name)}</span><span style={{fontSize:15}}>{payerPerson.label}</span></span><Chev /></button>}
          {!solo && <button type="button" onClick={()=>setShowSplit(v=>!v)} style={rowBtn}><span style={{fontSize:15,color:'var(--muted)',flexShrink:0}}>Split</span><span style={{flex:1}} /><span style={{fontSize:15,color:split.ok?'var(--text)':'var(--warn-text)'}}>{splitLabel} · {selected.length} {selected.length===1?'person':'people'}</span><Chev open={showSplit} /></button>}
          {showSplit && <div style={{borderTop:balHairline,padding:14}}>
            <div role="radiogroup" aria-label="Split type" style={{...tabTrack,marginBottom:8}}>
              {([['equal','Equal'],['exact','Exact'],['percent','%']] as const).map(([k,l])=>(<button key={k} type="button" role="radio" aria-checked={splitType===k} onClick={()=>setSplitType(k)} style={splitType===k?tabPillActive:tabPill}>{l}</button>))}
            </div>
            {group.members.map((m:any,mi:number)=>{
              const isSel = selected.includes(m.id);
              return (<button key={m.id} type="button" onClick={()=>toggle(m.id)} style={{display:'flex',alignItems:'center',gap:12,width:'100%',background:'transparent',border:'none',borderTop:mi===0?'none':balHairline,padding:'12px 0',color:'var(--text)',cursor:'pointer',textAlign:'left'}}>
                <span style={{...avatar,width:36,height:36,fontSize:14,background:memberDotColor(group,m.id)}}>{initials(m.name)}</span>
                <span style={{flex:1,minWidth:0,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{m.name}</span>
                {isSel && splitType==='percent' && <input style={{...input,width:80,margin:0,padding:'6px 8px',fontSize:16}} placeholder="%" value={percents[m.id]||''} onChange={e=>setPercents({...percents,[m.id]:e.target.value})} onClick={e=>e.stopPropagation()} aria-label={`Percent for ${m.name}`} />}
                {isSel && splitType==='exact' && <input style={{...input,width:100,margin:0,padding:'6px 8px',fontSize:16}} placeholder={currency} value={exact[m.id]||''} onChange={e=>setExact({...exact,[m.id]:e.target.value})} onClick={e=>e.stopPropagation()} aria-label={`Exact amount for ${m.name}`} />}
                <span aria-hidden="true" style={{width:24,height:24,borderRadius:'50%',flexShrink:0,display:'flex',alignItems:'center',justifyContent:'center',background:isSel?'var(--accent)':'transparent',border:isSel?'none':'1px solid var(--check-border)'}}>{isSel && <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--accent-text)" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6 9 17l-5-5" /></svg>}</span>
              </button>);
            })}
            {split.status}
          </div>}
          <button type="button" onClick={()=>setShowDate(v=>!v)} style={rowBtn}><span style={{fontSize:15,color:'var(--muted)',flexShrink:0}}>Date</span><span style={{flex:1}} /><span style={{fontSize:15}}>{date===todayIso() ? `Today · ${fmtDate(date)}` : fmtDate(date)}</span><Chev open={showDate} /></button>
          {showDate && <div style={{borderTop:balHairline,padding:14}}><DateField id="exp-date" value={date} onChange={setDate} autoOpen /></div>}
        </div>
        {expense && group.payments && group.payments.length > 0 && <p style={{fontSize:13,color:'var(--muted)',lineHeight:1.45,marginTop:12,marginBottom:0}}>People have already settled in this group — editing this expense will change balances.</p>}
        {(() => {
          // PERSONAL BUDGET, Dec 2026: one line on what this expense does to
          // your budget. Only when you're in a valid split.
          const me = group.myMemberId;
          if (!group.myBudget || !me || !split.ok || totalMinor === null || !selected.includes(me)) return null;
          const idx = selected.indexOf(me);
          const mine = splitType === 'equal' ? equalSplit(totalMinor, selected.length, selected.indexOf(payer))[idx]
            : splitType === 'exact' ? (toMinor(exact[me] || '', currency) || 0)
            : percentSplit(totalMinor, selected.map(id => Number(percents[id]) || 0))[idx];
          const h = budgetHint(group, { date, currency, minor: mine }, expense?.id);
          if (!h) return null;
          const tone = h.tone === 'over' ? { bg: 'var(--danger-bg)', fg: 'var(--danger-text)' } : h.tone === 'warn' ? { bg: 'var(--warn-bg)', fg: 'var(--warn-text)' } : { bg: 'var(--field)', fg: 'var(--muted)' };
          return (<div role="status" style={{marginTop:12,borderRadius:'var(--radius-card)',background:tone.bg,padding:'10px 14px',display:'flex',gap:10,alignItems:'center',fontSize:14}}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke={tone.fg} strokeWidth="2" strokeLinecap="round" aria-hidden="true" style={{flexShrink:0}}><circle cx="12" cy="12" r="10" /><polyline points="12 6 12 12 16 14" /></svg>
            <span style={{color: h.tone === 'ok' ? 'var(--text)' : tone.fg}}>{h.text}</span>
          </div>);
        })()}
        <FieldError msg={modalError} top={12} />
        <AsyncButton disabled={(!!expense && !dirty) || !split.ok} style={{...primary,...wide, marginTop:8, ...((expense && !dirty) || !split.ok ? {background:'var(--accent-disabled)', borderColor:'var(--accent-disabled)', color:'var(--accent-text-disabled)', cursor:'not-allowed'} : {})}} onClick={async()=>{
          setModalError('');
          const amountMinor = toMinor(effAmount, currency); if (amountMinor===null) { setModalError('Enter a valid positive amount'); return; }
          const body: any = { description, amountMinor, currency, date, paidByMemberId: payer, category, splitType, participants: selected };
          if (splitType==='percent') body.percents = selected.map(id=>Number(percents[id]||0));
          if (splitType==='exact') { const arr = selected.map(id=>toMinor(exact[id]||'', currency)); if (arr.some(v=>v===null)) { setModalError('Enter valid exact amounts'); return; } body.exactAmounts = arr; }
          try { const d = expense ? await api(`/api/groups/${group.id}/expenses/${expense.id}`,'PATCH',body) : await api(`/api/groups/${group.id}/expenses`,'POST',body); reload(d); } catch(e:any){ setModalError(e.message); }
        }}>{split.ok ? 'Save' : split.reason}</AsyncButton>
    </Sheet>
    {showCurrencyPicker && <CurrencyPickerSheet current={currency} onClose={()=>setShowCurrencyPicker(false)} onPick={(c:string)=>{setCurrency(c); setShowCurrencyPicker(false);}} />}
    {showCategoryPicker && <CategoryPickerSheet current={category} onClose={()=>setShowCategoryPicker(false)} onPick={(c:string)=>{setCategory(c); setShowCategoryPicker(false);}} />}
    {showPayerPicker && <PayerPickerSheet group={group} current={payer} onClose={()=>setShowPayerPicker(false)} onPick={(id:string)=>{setPayer(id); setShowPayerPicker(false);}} />}
  </>);
}

// Running total bar under the split rows (Exact / Percent).
function SplitMeter({ pct, ok, over, left, right }: { pct: number; ok: boolean; over: boolean; left: string; right: string }) {
  const color = ok ? 'var(--tint-text)' : over ? 'var(--danger-text)' : 'var(--warn-text)';
  return (<div style={{marginTop:8}} aria-live="polite">
    <div style={{height:6,borderRadius:'var(--radius-pill)',background:'var(--field)',overflow:'hidden'}}><div style={{height:'100%',width:`${pct}%`,background:color}} /></div>
    <div style={{display:'flex',justifyContent:'space-between',gap:8,fontSize:13,marginTop:6}}><span style={{color:'var(--muted)',fontVariantNumeric:'tabular-nums'}}>{left}</span><span style={{color,fontWeight:700,fontVariantNumeric:'tabular-nums'}}>{right}</span></div>
  </div>);
}
