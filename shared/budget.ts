// Personal budget maths, shared by the Worker (alerts) and the web app
// (Insights card, Add expense hint). Pure functions, no I/O.
//
// A budget covers YOUR SHARE of a group's expenses (split amounts, not
// what you paid; payments never count). Two kinds:
//   total   — one amount for everything in the group. Optional end date:
//             with one, a daily allowance is derived (what's left ÷ days
//             left, today included); without one, only the total.
//   monthly — resets on the 1st; the daily allowance is derived within
//             the month the same way.
// Shares in other currencies are converted to the budget currency with
// `rates` (units of X per 1 budget currency, same shape as /api/fx).
// A currency with no rate is reported in `uncounted`, never dropped.

import { isZeroDecimal } from './money';

export type BudgetKind = 'total' | 'monthly';
export interface Budget {
  kind: BudgetKind;
  amountMinor: number;
  currency: string;
  endDate: string | null;   // total only; YYYY-MM-DD, inclusive
  alertPct: number | null;  // null = notifications off
}
/** Your share of one expense. */
export interface Share { date: string; currency: string; minor: number }
export type Rates = Record<string, number>;

export interface BudgetStatus {
  /** Monthly: 'YYYY-MM'. Total: 'total'. Used to reset alerts per period. */
  periodKey: string;
  periodStart: string;            // first day counted (monthly: the 1st; total: first share, or today)
  periodEnd: string | null;       // last day (monthly: month end; total: endDate or null)
  spentMinor: number;             // counted spend in the budget currency
  pct: number;                    // spent / amount * 100, unrounded
  leftMinor: number;              // amount - spent (negative when over)
  uncounted: Record<string, number>; // currency -> minor, no rate available
  converted: boolean;             // some spend was converted (show ≈)
  dayIndex: number | null;        // today's position in the period, 1-based
  dayCount: number | null;        // days in the period (needs an end)
  daysLeft: number | null;        // days left including today; 0 once ended
  todaySpentMinor: number;
  todayAllowanceMinor: number | null; // null when there's no end, it ended, or you're already over
  avgPerDayMinor: number | null;  // amount ÷ dayCount (the dashed "average" line)
  perDay: Record<string, number>; // date -> counted spend, inside the period
}

const DAY = 86400000;
const toUtc = (iso: string) => { const [y, m, d] = iso.split('-').map(Number); return Date.UTC(y, m - 1, d); };
export const daysBetween = (a: string, b: string) => Math.round((toUtc(b) - toUtc(a)) / DAY);
const monthEnd = (iso: string) => { const [y, m] = iso.split('-').map(Number); const d = new Date(Date.UTC(y, m, 0)); return d.toISOString().slice(0, 10); };

/** minor units of `cur` -> minor units of `budgetCur`, or null if there's no rate. */
export function convertMinor(minor: number, cur: string, budgetCur: string, rates: Rates): number | null {
  if (cur === budgetCur) return minor;
  const r = rates[cur];
  if (!(r > 0)) return null;
  const major = isZeroDecimal(cur) ? minor : minor / 100;
  const inBudget = major / r;
  return Math.round(isZeroDecimal(budgetCur) ? inBudget : inBudget * 100);
}

export function budgetStatus(b: Budget, shares: Share[], rates: Rates, today: string): BudgetStatus {
  const monthly = b.kind === 'monthly';
  const periodKey = monthly ? today.slice(0, 7) : 'total';
  const inPeriod = (d: string) => !monthly || d.slice(0, 7) === periodKey;
  let spent = 0, todaySpent = 0, converted = false;
  const uncounted: Record<string, number> = {};
  const perDay: Record<string, number> = {};
  let first: string | null = null;
  for (const s of shares) {
    if (!inPeriod(s.date) || !s.minor) continue;
    const v = convertMinor(s.minor, s.currency, b.currency, rates);
    if (v === null) { uncounted[s.currency] = (uncounted[s.currency] || 0) + s.minor; continue; }
    if (s.currency !== b.currency) converted = true;
    spent += v;
    perDay[s.date] = (perDay[s.date] || 0) + v;
    if (s.date === today) todaySpent += v;
    if (!first || s.date < first) first = s.date;
  }
  const periodStart = monthly ? `${periodKey}-01` : (first && first < today ? first : today);
  const periodEnd = monthly ? monthEnd(today) : b.endDate;
  let dayIndex: number | null = null, dayCount: number | null = null, daysLeft: number | null = null;
  let todayAllowance: number | null = null, avg: number | null = null;
  if (periodEnd) {
    dayCount = Math.max(1, daysBetween(periodStart, periodEnd) + 1);
    dayIndex = daysBetween(periodStart, today) + 1;
    daysLeft = Math.max(0, daysBetween(today, periodEnd) + 1);
    avg = Math.floor(b.amountMinor / dayCount);
    if (daysLeft > 0) {
      const before = spent - todaySpent;   // today's own spend doesn't shrink today's allowance
      const remaining = b.amountMinor - before;
      todayAllowance = remaining > 0 ? Math.floor(remaining / daysLeft) : null;
    }
  }
  return {
    periodKey, periodStart, periodEnd,
    spentMinor: spent, pct: b.amountMinor > 0 ? spent / b.amountMinor * 100 : 0, leftMinor: b.amountMinor - spent,
    uncounted, converted,
    dayIndex, dayCount, daysLeft,
    todaySpentMinor: todaySpent, todayAllowanceMinor: todayAllowance, avgPerDayMinor: avg,
    perDay,
  };
}

// ---- Alerts ---------------------------------------------------------
// One warning at alertPct and one "over" at 100%, each once per period;
// dropping back under re-arms it, but never more than one push a day.
export interface AlertState { period: string; warn: boolean; over: boolean; lastAt: number | null }
export type AlertLevel = 'warn' | 'over' | null;

export function alertLevel(pct: number, alertPct: number | null): AlertLevel {
  if (alertPct === null) return null;
  if (pct >= 100) return 'over';
  if (pct >= alertPct) return 'warn';
  return null;
}

/** Decide whether to push, and the new state. `silent` marks crossings as
 *  sent without pushing (setting the budget, or your own edit). */
export function nextAlert(prev: AlertState | null, period: string, pct: number, alertPct: number | null, now: number, silent = false): { send: AlertLevel; state: AlertState } {
  const s: AlertState = prev && prev.period === period ? { ...prev } : { period, warn: false, over: false, lastAt: prev?.lastAt ?? null };
  const level = alertLevel(pct, alertPct);
  if (alertPct === null || pct < alertPct) s.warn = false;
  if (pct < 100) s.over = false;
  let send: AlertLevel = null;
  if (level === 'over' && !s.over) { s.over = true; s.warn = true; send = 'over'; }
  else if (level === 'warn' && !s.warn) { s.warn = true; send = 'warn'; }
  if (send && (silent || (s.lastAt !== null && now - s.lastAt < DAY))) return { send: null, state: s };
  if (send) s.lastAt = now;
  return { send, state: s };
}
