import { describe, expect, it } from 'vitest';
import { budgetStatus, convertMinor, nextAlert, type Budget, type Share } from '../../shared/budget';

const sgd = (minor: number, date: string): Share => ({ date, currency: 'SGD', minor });
const total = (amount: number, endDate: string | null = null): Budget => ({ kind: 'total', amountMinor: amount, currency: 'SGD', endDate, alertPct: 80 });
const monthly = (amount: number): Budget => ({ kind: 'monthly', amountMinor: amount, currency: 'SGD', endDate: null, alertPct: 80 });

describe('convertMinor', () => {
  it('passes the budget currency through', () => {
    expect(convertMinor(1234, 'SGD', 'SGD', {})).toBe(1234);
  });
  it('converts with units-per-budget-currency rates', () => {
    // 1 SGD = 3.3 MYR, so RM 33.00 = S$10.00
    expect(convertMinor(3300, 'MYR', 'SGD', { MYR: 3.3 })).toBe(1000);
    // 1 SGD = 115 JPY, so ¥1,150 = S$10.00
    expect(convertMinor(1150, 'JPY', 'SGD', { JPY: 115 })).toBe(1000);
    // into a whole-unit budget currency
    expect(convertMinor(1000, 'SGD', 'JPY', { SGD: 1 / 115 })).toBe(1150);
  });
  it('returns null without a rate', () => {
    expect(convertMinor(500, 'TWD', 'SGD', { MYR: 3.3 })).toBeNull();
  });
});

describe('budgetStatus: total with an end date', () => {
  // KL trip: S$800, 2–9 Dec. S$548 spent before today (7 Dec), S$72 today.
  const shares = [sgd(7000, '2026-12-02'), sgd(12800, '2026-12-03'), sgd(9500, '2026-12-04'), sgd(14200, '2026-12-05'), sgd(11300, '2026-12-06'), sgd(7200, '2026-12-07')];
  const s = budgetStatus(total(80000, '2026-12-09'), shares, {}, '2026-12-07');
  it('totals your share', () => {
    expect(s.spentMinor).toBe(62000);
    expect(s.leftMinor).toBe(18000);
    expect(s.pct).toBeCloseTo(77.5);
  });
  it('derives today from what was left this morning ÷ days left', () => {
    expect(s.daysLeft).toBe(3);
    expect(s.todaySpentMinor).toBe(7200);
    expect(s.todayAllowanceMinor).toBe(8400); // (800 − 548) ÷ 3
  });
  it('counts days from the first expense', () => {
    expect(s.periodStart).toBe('2026-12-02');
    expect(s.dayIndex).toBe(6);
    expect(s.dayCount).toBe(8);
    expect(s.avgPerDayMinor).toBe(10000);
  });
  it('has no daily allowance after the end date', () => {
    const after = budgetStatus(total(80000, '2026-12-09'), shares, {}, '2026-12-10');
    expect(after.daysLeft).toBe(0);
    expect(after.todayAllowanceMinor).toBeNull();
  });
  it('has no daily allowance once the total is gone', () => {
    const over = budgetStatus(total(50000, '2026-12-09'), shares, {}, '2026-12-07');
    expect(over.todayAllowanceMinor).toBeNull();
    expect(over.leftMinor).toBe(-12000);
  });
});

describe('budgetStatus: total without an end date', () => {
  it('tracks the total only', () => {
    const s = budgetStatus(total(80000), [sgd(5000, '2026-12-01')], {}, '2026-12-07');
    expect(s.spentMinor).toBe(5000);
    expect(s.daysLeft).toBeNull();
    expect(s.todayAllowanceMinor).toBeNull();
    expect(s.dayIndex).toBeNull();
  });
  it('counts early deposits (before the end date range) too', () => {
    const s = budgetStatus(total(80000, '2026-12-17'), [sgd(12000, '2026-11-20')], {}, '2026-12-07');
    expect(s.spentMinor).toBe(12000);
    expect(s.periodStart).toBe('2026-11-20');
  });
});

describe('budgetStatus: monthly', () => {
  const shares = [sgd(30000, '2026-11-28'), sgd(15200, '2026-12-01'), sgd(33400, '2026-12-03'), sgd(0, '2026-12-05')];
  const s = budgetStatus(monthly(60000), shares, {}, '2026-12-07');
  it('counts only this month', () => {
    expect(s.periodKey).toBe('2026-12');
    expect(s.spentMinor).toBe(48600);
  });
  it('derives today within the month', () => {
    expect(s.daysLeft).toBe(25);
    expect(s.todayAllowanceMinor).toBe(Math.floor((60000 - 48600) / 25));
    expect(s.periodEnd).toBe('2026-12-31');
  });
  it('handles February', () => {
    expect(budgetStatus(monthly(60000), [], {}, '2027-02-10').periodEnd).toBe('2027-02-28');
  });
});

describe('budgetStatus: currencies', () => {
  it('converts other currencies and lists the ones with no rate', () => {
    const s = budgetStatus(total(120000), [{ date: '2026-12-05', currency: 'JPY', minor: 11500 }, { date: '2026-12-05', currency: 'TWD', minor: 340000 }], { JPY: 115 }, '2026-12-07');
    expect(s.spentMinor).toBe(10000);
    expect(s.converted).toBe(true);
    expect(s.uncounted).toEqual({ TWD: 340000 });
  });
});

describe('nextAlert', () => {
  const day = 86400000;
  it('warns once at the threshold, then once when over', () => {
    let r = nextAlert(null, 'total', 50, 80, 0);
    expect(r.send).toBeNull();
    r = nextAlert(r.state, 'total', 82, 80, 1000);
    expect(r.send).toBe('warn');
    r = nextAlert(r.state, 'total', 85, 80, 2000);
    expect(r.send).toBeNull();
    r = nextAlert(r.state, 'total', 101, 80, 2 * day);
    expect(r.send).toBe('over');
  });
  it('sends at most one push a day', () => {
    let r = nextAlert(null, 'total', 82, 80, 0);
    expect(r.send).toBe('warn');
    r = nextAlert(r.state, 'total', 105, 80, 1000);
    expect(r.send).toBeNull();
  });
  it('re-arms after dropping back under', () => {
    let r = nextAlert(null, 'total', 82, 80, 0);
    r = nextAlert(r.state, 'total', 70, 80, day);
    expect(r.state.warn).toBe(false);
    r = nextAlert(r.state, 'total', 81, 80, 3 * day);
    expect(r.send).toBe('warn');
  });
  it('resets each month', () => {
    let r = nextAlert(null, '2026-11', 90, 80, 0);
    expect(r.send).toBe('warn');
    r = nextAlert(r.state, '2026-12', 85, 80, 40 * day);
    expect(r.send).toBe('warn');
  });
  it('is silent when asked, but still marks the crossing as sent', () => {
    let r = nextAlert(null, 'total', 90, 80, 0, true);
    expect(r.send).toBeNull();
    expect(r.state.warn).toBe(true);
    r = nextAlert(r.state, 'total', 95, 80, 2 * day);
    expect(r.send).toBeNull();
  });
  it('does nothing when notifications are off', () => {
    expect(nextAlert(null, 'total', 150, null, 0).send).toBeNull();
  });
});
