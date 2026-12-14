/**
 * The arithmetic and formatting of the day book.
 *
 * These are the rules a shopkeeper checks by hand at closing time: what the
 * drawer should hold, what the difference against the counted notes is, and
 * how the day's headings are spelled. They live in their own module (and are
 * unit tested) because a wrong sign here is an argument at the counter.
 */

/** A cash movement of the journal: `amountMinor` is always positive. */
export type CashEntry = { direction: 'IN' | 'OUT'; amountMinor: number };

/**
 * The cash a drawer should hold at the end of a day.
 *
 * Opening float, plus everything taken in (cash sales, cash-in movements),
 * minus everything paid out (cash refunds, petty cash). The result may be
 * negative only if the record itself is inconsistent, which is worth showing
 * rather than hiding.
 */
export function expectedCashMinor(input: {
  openingCashMinor: number;
  cashInMinor: number;
  cashOutMinor: number;
}): number {
  const opening = Math.max(0, Math.trunc(input.openingCashMinor || 0));
  const cashIn = Math.max(0, Math.trunc(input.cashInMinor || 0));
  const cashOut = Math.max(0, Math.trunc(input.cashOutMinor || 0));
  return opening + cashIn - cashOut;
}

/**
 * The difference between the notes in the drawer and the books.
 *
 * Positive means the drawer holds more than the ledger says (a sale that was
 * not rung up, or change given short); negative means it holds less (a refund
 * that was not recorded, or change given long). Both are recorded as they are.
 */
export function cashVarianceMinor(countedMinor: number, expectedMinor: number): number {
  return Math.trunc(countedMinor || 0) - Math.trunc(expectedMinor || 0);
}

/** True when the counted drawer matches the ledger to the piastre. */
export function drawerBalanced(countedMinor: number, expectedMinor: number): boolean {
  return cashVarianceMinor(countedMinor, expectedMinor) === 0;
}

/** The signed cash effect of one journal line. */
export function cashEffectMinor(entry: CashEntry): number {
  return entry.direction === 'IN' ? Math.abs(Math.trunc(entry.amountMinor)) : -Math.abs(Math.trunc(entry.amountMinor));
}

/**
 * The local calendar day of a timestamp stored by the backend.
 *
 * Timestamps are written in UTC (`2026-12-11T21:30:00+00:00`), but a shop day
 * is a *local* day: a sale rung up at 00:20 in Cairo belongs to the new day,
 * not to the previous one in UTC. Parsing the offset and formatting in local
 * time is what makes the day book and the invoice list agree.
 */
export function localDayOf(isoTimestamp: string): string {
  const parsed = new Date(isoTimestamp);
  return Number.isNaN(parsed.getTime()) ? '' : dayKey(parsed);
}

/**
 * How much a customer may spend from their points on one bill.
 *
 * The same three caps as the backend: the balance, the shop's minimum
 * redemption, and the value of the bill itself. The till uses this to stop a
 * cashier before the sale is attempted; the backend rechecks it inside the
 * transaction, because a screen is not a lock.
 */
export function maxRedeemablePoints(input: {
  balance: number;
  billMinor: number;
  redeemValueMinor: number;
  minRedeemPoints: number;
}): number {
  const balance = Math.max(0, Math.trunc(input.balance || 0));
  const bill = Math.max(0, Math.trunc(input.billMinor || 0));
  const pointValue = Math.trunc(input.redeemValueMinor || 0);
  const minimum = Math.max(0, Math.trunc(input.minRedeemPoints || 0));
  if (balance <= 0 || bill <= 0 || pointValue <= 0) return 0;
  if (balance < minimum) return 0;
  return Math.min(balance, Math.floor(bill / pointValue));
}

/**
 * The redemption a bill actually gets.
 *
 * `requested` is what the cashier typed. Points beyond the cap are ignored
 * rather than silently lowering the bill by an amount nobody agreed to, and
 * a malformed figure redeems nothing.
 *
 * Two different numbers come out of this, and they are not the same:
 * `discountMinor` is how the redemption is *settled* (it is a payment, with the
 * other payments, so the invoice total stays the price of the goods and the
 * profit report stays truthful), while `dueMinor` is what the customer still
 * has to hand over in cash or by card. Both the backend and the day book read
 * the settlement; the till shows the due.
 */
export function redemptionFor(input: {
  requested: number;
  balance: number;
  billMinor: number;
  redeemValueMinor: number;
  minRedeemPoints: number;
}): { points: number; discountMinor: number; dueMinor: number } {
  const bill = Math.max(0, Math.trunc(input.billMinor || 0));
  const requested = Math.trunc(Number(input.requested) || 0);
  if (!Number.isFinite(requested) || requested <= 0) {
    return { points: 0, discountMinor: 0, dueMinor: bill };
  }
  const cap = maxRedeemablePoints(input);
  const points = Math.min(requested, cap);
  const discountMinor = points * Math.trunc(input.redeemValueMinor || 0);
  return { points, discountMinor, dueMinor: Math.max(0, bill - discountMinor) };
}

/**
 * The points a bill may spend, given what is still unsettled.
 *
 * The redemption is a payment, so it may only cover what the cash and cards do
 * not: the goods' value caps it, and so does the open amount. A cashier who has
 * already entered 895 in cash cannot also pay with points, which is exactly the
 * mistake this prevents before the sale is attempted.
 */
export function redeemableOnOpenAmount(input: {
  balance: number;
  openMinor: number;
  redeemValueMinor: number;
  minRedeemPoints: number;
}): number {
  return maxRedeemablePoints({
    balance: input.balance,
    billMinor: input.openMinor,
    redeemValueMinor: input.redeemValueMinor,
    minRedeemPoints: input.minRedeemPoints,
  });
}

/** Local calendar day (`YYYY-MM-DD`) of a date. */
export function dayKey(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** Move a `YYYY-MM-DD` day by whole days, without timezone surprises. */
export function shiftDay(day: string, days: number): string {
  const [year, month, date] = day.split('-').map(Number);
  if (!year || !month || !date) return day;
  // Noon avoids the hour a daylight-saving shift would skip.
  const shifted = new Date(year, month - 1, date + days, 12, 0, 0);
  return dayKey(shifted);
}

/** Readable label for a ledger entry type, in both shop languages. */
export function entryLabel(entryType: string, lang: 'ar' | 'en'): string {
  const labels: Record<string, { ar: string; en: string }> = {
    SALE: { ar: 'بيع', en: 'Sale' },
    RETURN: { ar: 'مرتجع', en: 'Return' },
    EXCHANGE: { ar: 'استبدال', en: 'Exchange' },
    CASH_IN: { ar: 'داخل للصندوق', en: 'Cash in' },
    CASH_OUT: { ar: 'خارج من الصندوق', en: 'Cash out' },
    STOCK_COUNT: { ar: 'جرد', en: 'Stock count' },
    BACKUP_CREATED: { ar: 'نسخة احتياطية', en: 'Backup created' },
    BACKUP_RESTORED: { ar: 'استعادة نسخة', en: 'Backup restored' },
    IMPORT_COMMITTED: { ar: 'استيراد بيانات', en: 'Import committed' },
    GOODS_RECEIPT: { ar: 'استلام بضاعة', en: 'Goods receipt' },
    DAY_CLOSE: { ar: 'إغلاق اليوم', en: 'Day closed' },
  };
  return labels[entryType]?.[lang] ?? entryType;
}

/** Readable label for a payment method. */
export function methodLabel(method: string, lang: 'ar' | 'en'): string {
  const labels: Record<string, { ar: string; en: string }> = {
    CASH: { ar: 'نقدي', en: 'Cash' },
    CARD: { ar: 'بطاقة', en: 'Card' },
    LOYALTY_POINTS: { ar: 'نقاط الولاء', en: 'Loyalty points' },
    WALLET: { ar: 'محفظة', en: 'Wallet' },
    STORE_CREDIT: { ar: 'رصيد المتجر', en: 'Store credit' },
  };
  return labels[method]?.[lang] ?? method;
}
