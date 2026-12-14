import { describe, expect, it } from 'vitest';
import {
  cashEffectMinor,
  cashVarianceMinor,
  dayKey,
  drawerBalanced,
  entryLabel,
  expectedCashMinor,
  localDayOf,
  maxRedeemablePoints,
  methodLabel,
  redemptionFor,
  shiftDay,
} from './ledger';

describe('expectedCashMinor', () => {
  it('adds the opening float and the cash taken in, and subtracts what was paid out', () => {
    // 500 float, 12,300 in cash sales, 2,000 refunded and 150 of petty cash.
    expect(expectedCashMinor({ openingCashMinor: 50000, cashInMinor: 1_230_000, cashOutMinor: 215_000 })).toBe(1_065_000);
  });

  it('never lets a negative or malformed figure in through the front door', () => {
    expect(expectedCashMinor({ openingCashMinor: -500, cashInMinor: 1000, cashOutMinor: -20 })).toBe(1000);
    expect(expectedCashMinor({ openingCashMinor: Number.NaN, cashInMinor: 0, cashOutMinor: 0 })).toBe(0);
  });
});

describe('cashVarianceMinor', () => {
  it('reports a drawer that holds more than the books', () => {
    expect(cashVarianceMinor(105_000, 100_000)).toBe(5000);
    expect(drawerBalanced(105_000, 100_000)).toBe(false);
  });

  it('reports a drawer that is short', () => {
    expect(cashVarianceMinor(95_000, 100_000)).toBe(-5000);
  });

  it('balances to the piastre, not to the pound', () => {
    expect(drawerBalanced(100_001, 100_001)).toBe(true);
    expect(drawerBalanced(100_001, 100_000)).toBe(false);
  });
});

describe('cashEffectMinor', () => {
  it('is positive for money coming in and negative for money going out', () => {
    expect(cashEffectMinor({ direction: 'IN', amountMinor: 2500 })).toBe(2500);
    expect(cashEffectMinor({ direction: 'OUT', amountMinor: 2500 })).toBe(-2500);
    // A stray negative amount is still priced by its magnitude and direction.
    expect(cashEffectMinor({ direction: 'IN', amountMinor: -2500 })).toBe(2500);
  });
});

describe('dayKey and shiftDay', () => {
  it('formats a local day as YYYY-MM-DD', () => {
    expect(dayKey(new Date(2026, 11, 11, 23, 30))).toBe('2026-12-11');
    expect(dayKey(new Date(2026, 0, 5, 0, 1))).toBe('2026-01-05');
  });

  it('steps across month and year boundaries', () => {
    expect(shiftDay('2026-12-31', 1)).toBe('2027-01-01');
    expect(shiftDay('2026-03-01', -1)).toBe('2026-02-28');
    expect(shiftDay('2028-03-01', -1)).toBe('2028-02-29');
    expect(shiftDay('2026-12-11', 0)).toBe('2026-12-11');
  });

  it('leaves a malformed day alone instead of inventing one', () => {
    expect(shiftDay('not-a-day', 1)).toBe('not-a-day');
  });
});

describe('labels', () => {
  it('names the ledger entries in both languages', () => {
    expect(entryLabel('SALE', 'ar')).toBe('بيع');
    expect(entryLabel('DAY_CLOSE', 'en')).toBe('Day closed');
    expect(entryLabel('SOMETHING_NEW', 'en')).toBe('SOMETHING_NEW');
  });

  it('names the payment methods in both languages', () => {
    expect(methodLabel('STORE_CREDIT', 'ar')).toBe('رصيد المتجر');
    // Points are a settlement line of the day book, not a payment method of
    // the invoice, but the shop still reads them as money paid.
    expect(methodLabel('LOYALTY_POINTS', 'en')).toBe('Loyalty points');
    expect(methodLabel('CARD', 'en')).toBe('Card');
  });
});

describe('localDayOf', () => {
  it('reads a timestamp in local time instead of slicing the UTC date', () => {
    // 22:30 UTC is the next calendar day anywhere east of UTC; in a UTC shop
    // it stays the same day. Either way the answer must match the parsed date,
    // which is what separates this from `timestamp.slice(0, 10)`.
    const late = '2026-12-11T22:30:00+00:00';
    const parsed = new Date(late);
    expect(localDayOf(late)).toBe(dayKey(parsed));
    if (parsed.getTimezoneOffset() < 0) {
      expect(localDayOf(late)).toBe('2026-12-12');
    } else {
      expect(localDayOf(late)).toBe('2026-12-11');
    }
  });

  it('keeps an early-morning sale on the day it happened locally', () => {
    const early = '2026-12-11T00:20:00+01:00';
    expect(localDayOf(early)).toBe(dayKey(new Date(early)));
  });

  it('returns an empty day for a timestamp it cannot read', () => {
    expect(localDayOf('not-a-timestamp')).toBe('');
    expect(localDayOf('')).toBe('');
  });
});

describe('loyalty redemption', () => {
  const settings = { redeemValueMinor: 100, minRedeemPoints: 50 };

  it('caps the redemption at the balance, the bill and the shop minimum', () => {
    // The balance is the cap when everything else is large.
    expect(maxRedeemablePoints({ ...settings, balance: 800, billMinor: 100_000 })).toBe(800);
    // The bill is the cap: 40.00 cannot absorb 80 points worth 1.00 each.
    expect(maxRedeemablePoints({ ...settings, balance: 800, billMinor: 4_000 })).toBe(40);
    // Below the shop's minimum nothing may be spent.
    expect(maxRedeemablePoints({ ...settings, balance: 40, billMinor: 100_000 })).toBe(0);
    // A switched-off rate or an empty bill redeems nothing, never NaN.
    expect(maxRedeemablePoints({ ...settings, redeemValueMinor: 0, balance: 800, billMinor: 4_000 })).toBe(0);
    expect(maxRedeemablePoints({ ...settings, balance: 800, billMinor: 0 })).toBe(0);
  });

  it('takes the requested points off the bill and leaves the rest due', () => {
    // 895.00 due, 200 points at 1.00: 695.00 is what the customer pays.
    const applied = redemptionFor({ ...settings, requested: 200, balance: 800, billMinor: 89_500 });
    expect(applied).toEqual({ points: 200, discountMinor: 20_000, dueMinor: 69_500 });
  });

  it('ignores a request above the cap instead of lowering the bill further', () => {
    const applied = redemptionFor({ ...settings, requested: 10_000, balance: 800, billMinor: 89_500 });
    expect(applied.points).toBe(800);
    expect(applied.dueMinor).toBe(9_500);
  });

  it('treats a malformed or negative request as no redemption', () => {
    expect(redemptionFor({ ...settings, requested: -5, balance: 800, billMinor: 89_500 })).toEqual({
      points: 0,
      discountMinor: 0,
      dueMinor: 89_500,
    });
    expect(redemptionFor({ ...settings, requested: Number.NaN, balance: 800, billMinor: 89_500 }).points).toBe(0);
  });

  it('never lets the bill go below zero', () => {
    // A 3.00 bill with a 100-point rate and 500 points: only 3 may be spent.
    const applied = redemptionFor({ requested: 500, balance: 500, billMinor: 300, redeemValueMinor: 100, minRedeemPoints: 0 });
    expect(applied.points).toBe(3);
    expect(applied.dueMinor).toBe(0);
  });
});
