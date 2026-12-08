// MY SPENDING, Dec 2026: Duesy as a personal tracker. Your SHARE of every
// expense in every group (a "Just me" group included), month by month, in
// your home currency. Amounts in other currencies are converted at today's
// rate (estimates, marked ≈ — nothing in a group is ever converted);
// currencies with no rate are listed, never dropped. Without a home
// currency the totals stay per currency.
//   useSpending   — loads /api/me/spending
//   SpendingCard  — the Home card (this month, split by group)
//   SpendingView  — the full screen (month, category, group); Edit chooses
//                   which groups count (per person, saved on the server)
import React, { useEffect, useState } from 'react';
import { convertMinor } from '../../../shared/budget';
import { api, fmt } from '../api';
import { useFx, type Fx } from '../fx';
import { CAT_COLORS } from '../pie';
import { Chev, S, groupMark, homeCard, iconBtn } from '../ui';

export interface SpendingData {
  groups: { id: string; name: string; icon: string | null; isArchived: boolean; memberCount: number; included: boolean }[];
  shares: { g: string; d: string; c: string; k: string; m: number }[];
}

/** Loads your shares across groups; refetches when `version` changes (e.g. the Home group list reloaded). */
export function useSpending(version: unknown): [SpendingData | null, (d: SpendingData) => void] {
  const [data, setData] = useState<SpendingData | null>(null);
  useEffect(() => { let live = true; api('/api/me/spending').then((d: any) => { if (live) setData(d); }).catch(() => { /* card just stays hidden */ }); return () => { live = false; }; }, [version]);
  return [data, setData];
}

const thisMonth = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
const shiftMonth = (m: string, by: number) => { const [y, mo] = m.split('-').map(Number); const d = new Date(y, mo - 1 + by, 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
const monthName = (m: string, withYear = false) => { const [y, mo] = m.split('-').map(Number); return new Date(y, mo - 1, 1).toLocaleDateString('en-GB', withYear ? { month: 'long', year: 'numeric' } : { month: 'long' }); };
const GROUP_COLORS = Object.values(CAT_COLORS);

export interface MonthSummary {
  /** Home-currency totals (minor). Null when no home currency is set. */
  total: number | null;
  byGroup: Record<string, number>;
  byCat: Record<string, number>;
  /** No home currency: totals per currency instead. */
  perCurrency: Record<string, number>;
  uncounted: Record<string, number>;
  converted: boolean;
  count: number;
  /** Groups left out of My spending that had spending this month (home minor, or null without a rate/home). */
  excluded: Record<string, number | null>;
  /** Groups with spending this month: all of them, and the included ones. */
  groupsWithSpend: number;
  includedWithSpend: number;
}
export function summarise(data: SpendingData, month: string, fx: Fx): MonthSummary {
  const home = fx.home;
  const out: MonthSummary = { total: home ? 0 : null, byGroup: {}, byCat: {}, perCurrency: {}, uncounted: {}, converted: false, count: 0, excluded: {}, groupsWithSpend: 0, includedWithSpend: 0 };
  const included = new Set(data.groups.filter(g => g.included !== false).map(g => g.id));
  const seen = new Set<string>(), seenIncluded = new Set<string>();
  for (const s of data.shares) {
    if (s.d.slice(0, 7) !== month) continue;
    seen.add(s.g);
    if (!included.has(s.g)) {
      // Left out of My spending: remember its amount for the "Not included" list only.
      const v = home ? convertMinor(s.m, s.c, home, fx.rates || {}) : null;
      out.excluded[s.g] = v === null || out.excluded[s.g] === null ? null : (out.excluded[s.g] || 0) + v;
      continue;
    }
    seenIncluded.add(s.g);
    out.count++;
    out.perCurrency[s.c] = (out.perCurrency[s.c] || 0) + s.m;
    if (!home) continue;
    const v = convertMinor(s.m, s.c, home, fx.rates || {});
    if (v === null) { out.uncounted[s.c] = (out.uncounted[s.c] || 0) + s.m; continue; }
    if (s.c !== home) out.converted = true;
    out.total = (out.total as number) + v;
    out.byGroup[s.g] = (out.byGroup[s.g] || 0) + v;
    out.byCat[s.k] = (out.byCat[s.k] || 0) + v;
  }
  out.groupsWithSpend = seen.size; out.includedWithSpend = seenIncluded.size;
  return out;
}
/** "across 3 groups" / "across 3 of 4 groups" */
const acrossText = (sum: MonthSummary) => `Your share across ${sum.includedWithSpend}${sum.groupsWithSpend > sum.includedWithSpend ? ` of ${sum.groupsWithSpend}` : ''} ${sum.groupsWithSpend === 1 ? 'group' : 'groups'}`;
const uncountedText = (u: Record<string, number>) => { const p = Object.entries(u).map(([c, m]) => fmt(m, c)); return p.length ? `+ ${p.join(' + ')} not counted (no exchange rate)` : null; };
const perCurrencyText = (pc: Record<string, number>) => Object.entries(pc).sort((a, b) => b[1] - a[1]).map(([c, m]) => fmt(m, c)).join(' + ');

/** Home card: this month's share across groups, split by group. Hidden until you've spent something this month. */
export function SpendingCard({ data, onOpen }: { data: SpendingData | null; onOpen: () => void }) {
  const fx = useFx();
  if (!data) return null;
  const month = thisMonth();
  const sum = summarise(data, month, fx);
  if (sum.count === 0) return null; // nothing this month, or every group with spend left out
  const home = fx.home;
  const groupsById = new Map(data.groups.map((g, i) => [g.id, { ...g, color: GROUP_COLORS[i % GROUP_COLORS.length] }]));
  const parts = Object.entries(sum.byGroup).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  const totalForBar = parts.reduce((a, [, v]) => a + v, 0);
  return (<button type="button" onClick={onOpen} style={{...homeCard,display:'block',width:'100%',textAlign:'left',color:'var(--text)',cursor:'pointer',font:'inherit',marginBottom:20}}>
    <div style={{display:'flex',justifyContent:'space-between',alignItems:'baseline',gap:8}}>
      <span style={{fontSize:13,fontWeight:700}}>My spending · {monthName(month)}</span>
      <span style={{fontSize:13,color:'var(--muted)',display:'flex',alignItems:'center',gap:2}}>See all<Chev /></span>
    </div>
    <div style={{fontFamily:'var(--display)',fontSize:28,fontWeight:800,margin:'6px 0 2px',fontVariantNumeric:'tabular-nums'}}>{sum.total !== null && home ? `${sum.converted ? '≈ ' : ''}${fmt(sum.total, home)}` : perCurrencyText(sum.perCurrency)}</div>
    <div style={{fontSize:13,color:'var(--muted)'}}>{acrossText(sum)}</div>
    {totalForBar > 0 && parts.length > 1 && <>
      <div style={{display:'flex',height:8,borderRadius:4,overflow:'hidden',marginTop:12,gap:2}} aria-hidden="true">{parts.map(([g, v]) => <span key={g} style={{flex:v,background:groupsById.get(g)?.color}} />)}</div>
      <div style={{display:'flex',gap:'4px 12px',flexWrap:'wrap',marginTop:8,fontSize:12,color:'var(--muted)'}}>{parts.map(([g, v]) => <span key={g} style={{display:'flex',alignItems:'center',gap:5}}><span style={{width:8,height:8,borderRadius:4,background:groupsById.get(g)?.color}} />{groupsById.get(g)?.name} {Math.round(v / totalForBar * 100)}%</span>)}</div>
    </>}
    {uncountedText(sum.uncounted) && <div style={{fontSize:12,color:'var(--muted)',marginTop:6}}>{uncountedText(sum.uncounted)}</div>}
  </button>);
}

/** The full My spending screen. */
export function SpendingView({ data, setData, onBack, onOpenGroup }: { data: SpendingData | null; setData: (d: SpendingData) => void; onBack: () => void; onOpenGroup: (id: string) => void }) {
  const fx = useFx();
  const [month, setMonth] = useState(thisMonth());
  const [editing, setEditing] = useState(false);
  const [toggleError, setToggleError] = useState('');
  // Include / exclude a group: optimistic, reverted if the server says no.
  const setIncluded = async (gid: string, include: boolean) => {
    if (!data) return;
    const before = data;
    setToggleError('');
    setData({ ...data, groups: data.groups.map(g => g.id === gid ? { ...g, included: include } : g) });
    try { setData(await api(`/api/me/spending/groups/${gid}`, 'PUT', { include })); }
    catch (e: any) { setData(before); setToggleError(e?.message || "Couldn't save that change"); }
  };
  const home = fx.home;
  const earliest = data?.shares.reduce((a: string | null, s) => (!a || s.d < a ? s.d : a), null)?.slice(0, 7) || month;
  const sum = data ? summarise(data, month, fx) : null;
  const prev = data ? summarise(data, shiftMonth(month, -1), fx) : null;
  const money = (v: number) => (home ? fmt(v, home) : '');
  const cats = sum ? Object.entries(sum.byCat).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]) : [];
  const maxCat = cats.length ? cats[0][1] : 1;
  const groupRows = sum && data ? Object.entries(home ? sum.byGroup : {}).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).map(([gid, v]) => ({ g: data.groups.find(x => x.id === gid), v })) : [];
  const excludedRows = sum && data ? Object.entries(sum.excluded).map(([gid, v]) => ({ g: data.groups.find(x => x.id === gid), v })) : [];
  const allExcluded = !!data && data.groups.length > 0 && data.groups.every(g => g.included === false);
  const editLink = (label: string, onClick: () => void) => <button type="button" onClick={onClick} style={{background:'transparent',border:'none',color:'var(--tint-text)',fontWeight:700,fontSize:15,cursor:'pointer',minHeight:36,padding:'0 4px'}}>{label}</button>;
  const mark = (name: string) => <span aria-hidden="true" style={{width:40,height:40,borderRadius:12,background:'var(--field)',display:'flex',alignItems:'center',justifyContent:'center',fontWeight:800,fontSize:groupMark(name).isEmoji ? 20 : 16,flexShrink:0}}>{groupMark(name).mark}</span>;
  const navBtn = (label: string, disabled: boolean, onClick: () => void, path: string) => (
    <button type="button" aria-label={label} disabled={disabled} onClick={onClick} style={{...iconBtn,opacity:disabled ? 0.35 : 1,cursor:disabled ? 'default' : 'pointer'}}><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={path} /></svg></button>);
  return (<div style={S}>
    <div style={{display:'flex',alignItems:'center',gap:4,marginLeft:-10,marginBottom:8}}>
      <button type="button" aria-label="Back to Home" onClick={onBack} style={iconBtn}><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6" /></svg></button>
      <h1 style={{margin:0,fontSize:24}}>My spending</h1>
    </div>
    <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',marginBottom:12}}>
      {navBtn('Previous month', month <= earliest, ()=>setMonth(m => shiftMonth(m, -1)), 'M15 18l-6-6 6-6')}
      <strong aria-live="polite">{monthName(month, true)}</strong>
      {navBtn('Next month', month >= thisMonth(), ()=>setMonth(m => shiftMonth(m, 1)), 'M9 18l6-6-6-6')}
    </div>
    {!data ? <div style={{...homeCard,color:'var(--muted)'}}>Loading…</div>
    : editing ? (<>
      {/* EDIT: which groups count. Every group you're in, spending or not. */}
      <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',margin:'4px 2px 8px'}}>
        <span style={{fontSize:13,fontWeight:700,color:'var(--muted)'}}>Groups in My spending</span>{editLink('Done', ()=>setEditing(false))}
      </div>
      {data.groups.slice().sort((x, y) => Number(x.isArchived) - Number(y.isArchived) || x.name.localeCompare(y.name)).map(g => (
        <div key={g.id} style={{...homeCard,display:'flex',alignItems:'center',gap:12,opacity:g.included === false ? 0.75 : 1}}>
          {mark(g.name)}
          <span style={{flex:1,minWidth:0,lineHeight:1.4}}><strong>{g.name}</strong><br /><span style={{fontSize:13,color:'var(--muted)'}}>{g.memberCount === 1 ? 'Personal' : `${g.memberCount} members`}{g.isArchived ? ' · archived' : ''}</span></span>
          <button type="button" role="switch" aria-checked={g.included !== false} aria-label={`Include ${g.name}`} onClick={()=>setIncluded(g.id, g.included === false)} style={{width:50,height:30,borderRadius:15,border:'none',background:g.included !== false ? 'var(--accent)' : 'var(--field)',position:'relative',cursor:'pointer',flexShrink:0,padding:0}}>
            <span style={{position:'absolute',top:3,left:g.included !== false ? 23 : 3,width:24,height:24,borderRadius:'50%',background:g.included !== false ? 'var(--accent-text)' : 'var(--muted)',transition:'left .15s'}} />
          </button>
        </div>))}
      {toggleError && <p role="alert" style={{color:'var(--danger-text)',fontSize:13,margin:'8px 2px 0'}}>{toggleError}</p>}
      <p style={{fontSize:12,color:'var(--muted)',margin:'10px 2px 0',lineHeight:1.45}}>Only changes your own view. Budgets and balances aren't affected. New groups are included.</p>
    </>)
    : allExcluded ? (
      <div style={{...homeCard,textAlign:'center',padding:'20px 16px'}}>
        <div style={{fontWeight:700,marginBottom:4}}>No groups included</div>
        <div style={{fontSize:13,color:'var(--muted)',marginBottom:12}}>Turn some back on to see your spending.</div>
        <button type="button" onClick={()=>setEditing(true)} style={{...homeCard,display:'inline-block',margin:0,padding:'10px 18px',cursor:'pointer',color:'var(--text)',fontWeight:700}}>Choose groups</button>
      </div>)
    : sum && sum.count === 0 && excludedRows.length === 0 ? (
      <div style={{...homeCard,color:'var(--muted)'}}>No spending in {monthName(month)}.</div>
    ) : sum && (<>
      <div style={{...homeCard,padding:16}}>
        <div style={{fontFamily:'var(--display)',fontSize:30,fontWeight:800,fontVariantNumeric:'tabular-nums'}}>{sum.count === 0 ? (home ? fmt(0, home) : '—') : home && sum.total !== null ? `${sum.converted ? '≈ ' : ''}${money(sum.total)}` : perCurrencyText(sum.perCurrency)}</div>
        <div style={{fontSize:13,color:'var(--muted)',marginTop:2}}>{sum.groupsWithSpend > 0 ? acrossText(sum) : 'Your share of every expense, all groups'}{home && prev && prev.count > 0 && prev.total !== null ? ` · ${money(prev.total)} in ${monthName(shiftMonth(month, -1))}` : ''}</div>
        {home && cats.length > 0 && <div style={{borderTop:'var(--border-w) solid var(--border)',marginTop:12,paddingTop:4}}>
          {cats.map(([k, v]) => (<div key={k} style={{padding:'8px 0'}}>
            <div style={{display:'flex',justifyContent:'space-between',gap:8,fontSize:14}}><span>{k}</span><strong style={{fontVariantNumeric:'tabular-nums'}}>{money(v)}</strong></div>
            <div style={{height:6,borderRadius:3,background:'var(--field)',overflow:'hidden',marginTop:6}}><div style={{height:'100%',width:`${Math.max(2, v / maxCat * 100)}%`,background:CAT_COLORS[k] || 'var(--muted)'}} /></div>
          </div>))}
        </div>}
        {(sum.converted || uncountedText(sum.uncounted)) && <div style={{fontSize:12,color:'var(--muted)',marginTop:8}}>{[sum.converted ? "Other currencies at today's rate" : null, uncountedText(sum.uncounted)].filter(Boolean).join(' · ')}</div>}
        {!home && <div style={{fontSize:12,color:'var(--muted)',marginTop:8}}>Set a home currency in Settings to see one total, by category.</div>}
      </div>
      <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',margin:'20px 2px 8px'}}>
        <h3 style={{margin:0,fontSize:13,color:'var(--muted)'}}>By group</h3>{editLink('Edit', ()=>setEditing(true))}
      </div>
      {groupRows.map(({ g, v }) => g && (<button key={g.id} type="button" onClick={()=>onOpenGroup(g.id)} style={{...homeCard,display:'flex',alignItems:'center',gap:12,width:'100%',textAlign:'left',color:'var(--text)',cursor:'pointer',font:'inherit'}}>
        {mark(g.name)}
        <span style={{flex:1,minWidth:0,lineHeight:1.4}}><strong>{g.name}</strong><br /><span style={{fontSize:13,color:'var(--muted)'}}>{g.memberCount === 1 ? 'Personal' : `${g.memberCount} members`}{g.isArchived ? ' · archived' : ''}</span></span>
        <strong style={{fontVariantNumeric:'tabular-nums'}}>{money(v)}</strong><Chev />
      </button>))}
      {groupRows.length === 0 && <div style={{...homeCard,color:'var(--muted)',fontSize:14}}>No included group has spending in {monthName(month)}.</div>}
      {excludedRows.length > 0 && <>
        <h3 style={{margin:'16px 2px 8px',fontSize:13,color:'var(--muted)'}}>Not included</h3>
        {excludedRows.map(({ g, v }) => g && (<div key={g.id} style={{...homeCard,display:'flex',alignItems:'center',gap:12,opacity:0.75}}>
          {mark(g.name)}
          <span style={{flex:1,minWidth:0,lineHeight:1.4}}><strong>{g.name}</strong><br /><span style={{fontSize:13,color:'var(--muted)'}}>{v !== null && home ? `${money(v)} · ` : ''}not counted</span></span>
          <button type="button" onClick={()=>setIncluded(g.id, true)} style={{background:'transparent',border:'none',color:'var(--tint-text)',fontWeight:700,fontSize:14,cursor:'pointer',minHeight:44,padding:'0 4px'}}>Include</button>
        </div>))}
        {toggleError && <p role="alert" style={{color:'var(--danger-text)',fontSize:13,margin:'8px 2px 0'}}>{toggleError}</p>}
      </>}
    </>)}
  </div>);
}

/** This month's share in one group, for the Home card of a Just me group. */
export function monthSpentInGroup(data: SpendingData | null, groupId: string): Record<string, number> {
  const out: Record<string, number> = {}; if (!data) return out;
  const m = thisMonth();
  for (const s of data.shares) if (s.g === groupId && s.d.slice(0, 7) === m) out[s.c] = (out[s.c] || 0) + s.m;
  return out;
}
