import { useCallback, useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { Lang } from './lang';
import { dayKey, entryLabel, localDayOf, methodLabel, shiftDay } from './ledger';

/**
 * The day book: what the shop took in, what it paid out, and whether the
 * drawer matches the books.
 *
 * Everything on this page comes from the database. When the app runs in a
 * browser preview there is no backend, so the page says so instead of showing
 * invented figures — a fake total on a till screen is worse than no total.
 */

export type LedgerEntryRow = {
  id: string;
  day: string;
  entryType: string;
  reference: string | null;
  documentTotalMinor: number;
  taxMinor: number;
  cashEffectMinor: number;
  details: string;
  occurredAt: string;
};

export type MethodTotal = { method: string; amountMinor: number };

export type ClosingRow = {
  id: string;
  day: string;
  closedAt: string;
  closedBy: string;
  invoiceCount: number;
  grossMinor: number;
  taxMinor: number;
  returnsMinor: number;
  netMinor: number;
  expectedCashMinor: number;
  countedCashMinor: number;
  varianceMinor: number;
  notes: string | null;
};

export type DayLedger = {
  day: string;
  invoiceCount: number;
  grossMinor: number;
  taxMinor: number;
  returnsMinor: number;
  netSalesMinor: number;
  byMethod: MethodTotal[];
  cashInMinor: number;
  cashOutMinor: number;
  openingCashMinor: number;
  expectedCashMinor: number;
  entries: LedgerEntryRow[];
  closing: ClosingRow | null;
};

type InvoiceRow = {
  id: string;
  invoiceNo: string;
  createdAt: string;
  status: string;
  totalMinor: number;
  taxMinor: number;
  itemCount: number;
  customerName: string | null;
  cashierName: string;
  methods: string;
};

type Props = {
  sessionToken: string;
  lang: Lang;
  notify: (text: string, kind: 'success' | 'error') => void;
};

function money(minor: number, lang: Lang): string {
  return new Intl.NumberFormat(lang === 'ar' ? 'ar-EG' : 'en-EG', {
    style: 'currency',
    currency: 'EGP',
    maximumFractionDigits: 0,
  }).format(minor / 100);
}

function Icon({ name, size = 18 }: { name: string; size?: number }) {
  const paths: Record<string, string> = {
    wallet: 'M4 6.5A2.5 2.5 0 0 1 6.5 4H20v16H6.5A2.5 2.5 0 0 1 4 17.5v-11Zm0 1H20M16 13h.01',
    cart: 'M3 5h2l2.3 10.2a1 1 0 0 0 1 .8h8.4a1 1 0 0 0 1-.8L20 8H6M9 20a1 1 0 1 0 0-2 1 1 0 0 0 0 2Zm10 0a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z',
    return: 'M9 14 4 9l5-5M4 9h9a7 7 0 0 1 0 14h-2',
    check: 'm5 12 4 4L19 6',
    warning: 'M12 3 1.5 21h21L12 3Zm0 6v6m0 3v.01',
    clock: 'M12 7v5l3 2m6-2a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z',
    arrow: 'm14 6-6 6 6 6',
    box: 'M3 7.5 12 3l9 4.5v9L12 21l-9-4.5v-9ZM3 7.5l9 4.5 9-4.5M12 12v9',
    tag: 'M20 13 11 22l-9-9V2h11l9 9ZM7 7h.01',
    refresh: 'M20 11a8 8 0 1 1-2.3-5.7M20 4v5h-5',
  };
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d={paths[name] ?? paths.tag} />
    </svg>
  );
}

export default function DayBook({ sessionToken, lang, notify }: Props) {
  const ar = lang === 'ar';
  const desktop = !!(window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  const [day, setDay] = useState(() => dayKey());
  const [ledger, setLedger] = useState<DayLedger | null>(null);
  const [invoices, setInvoices] = useState<InvoiceRow[]>([]);
  const [reprinting, setReprinting] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [countedInput, setCountedInput] = useState('');
  const [notes, setNotes] = useState('');
  const [cashForm, setCashForm] = useState({ direction: 'OUT', amount: '', reason: '', opening: false });
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (target: string) => {
    if (!sessionToken) {
      setError(ar ? 'سجّل الدخول لعرض دفتر اليوم.' : 'Sign in to see the day book.');
      return;
    }
    setLoading(true);
    setError('');
    try {
      const [summary, invoiceRows] = await Promise.all([
        invoke<DayLedger>('get_day_ledger', { sessionToken, day: target }),
        invoke<InvoiceRow[]>('list_invoices', { sessionToken, limit: 25 }).catch(() => []),
      ]);
      setLedger(summary);
      // The list comes back newest first in UTC; the day being shown is local,
      // so the filter uses the local calendar day of each invoice.
      setInvoices(invoiceRows.filter((row) => localDayOf(row.createdAt) === target));
      setCountedInput(summary.closing ? String(summary.closing.countedCashMinor / 100) : '');
    } catch (failure) {
      setLedger(null);
      setError(String(failure));
    } finally {
      setLoading(false);
    }
  }, [ar, sessionToken]);

  useEffect(() => {
    void load(day);
  }, [day, load]);

  // Reprinting needs a printer, so it is only offered inside the desktop app.
  // In a browser preview the row says why instead of failing silently.
  async function reprint(invoice: InvoiceRow) {
    if (!desktop) {
      notify(ar ? 'الطباعة متاحة في تطبيق سطح المكتب فقط.' : 'Printing is available in the desktop app only.', 'error');
      return;
    }
    setReprinting(invoice.id);
    try {
      // `direct` sends straight to the default printer; if the driver cannot
      // take the raw stream the system dialog is opened instead.
      const outcome = await invoke<{ printed: boolean; printer: string | null }>('print_invoice', {
        sessionToken,
        invoiceId: invoice.id,
        mode: 'direct',
        paper: '58',
      });
      notify(
        outcome.printed
          ? (ar ? `تم إرسال ${invoice.invoiceNo} إلى ${outcome.printer ?? 'الطابعة'}.` : `${invoice.invoiceNo} sent to ${outcome.printer ?? 'the printer'}.`)
          : (ar ? 'تعذرت الطباعة.' : 'The receipt did not print.'),
        outcome.printed ? 'success' : 'error',
      );
    } catch {
      try {
        await invoke('print_invoice', { sessionToken, invoiceId: invoice.id, mode: 'dialog', paper: '58' });
        notify(ar ? 'تم فتح نافذة الطباعة.' : 'Print dialog opened.', 'success');
      } catch {
        notify(ar ? 'تعذرت الطباعة. راجع الطابعة.' : 'Printing failed. Check the printer.', 'error');
      }
    } finally {
      setReprinting('');
    }
  }

  async function recordCash() {
    const amount = Math.round(Number(cashForm.amount.replace(',', '.')) * 100);
    if (!Number.isFinite(amount) || amount <= 0) {
      notify(ar ? 'أدخل مبلغًا صحيحًا.' : 'Enter a valid amount.', 'error');
      return;
    }
    if (!cashForm.reason.trim()) {
      notify(ar ? 'سبب حركة الصندوق إلزامي.' : 'A reason for the cash movement is required.', 'error');
      return;
    }
    setBusy(true);
    try {
      const summary = await invoke<DayLedger>('record_cash_movement', {
        sessionToken,
        request: {
          direction: cashForm.direction,
          amountMinor: amount,
          reason: cashForm.reason.trim(),
          idempotencyKey: crypto.randomUUID(),
          day,
          openingFloat: cashForm.opening,
        },
      });
      setLedger(summary);
      setCashForm({ direction: 'OUT', amount: '', reason: '', opening: false });
      notify(ar ? 'تم تسجيل حركة الصندوق.' : 'Cash movement recorded.', 'success');
    } catch (failure) {
      notify(String(failure), 'error');
    } finally {
      setBusy(false);
    }
  }

  async function closeTheDay() {
    const counted = Math.round(Number(countedInput.replace(',', '.')) * 100);
    if (!Number.isFinite(counted) || counted < 0) {
      notify(ar ? 'أدخل النقد المعدود في الدرج.' : 'Enter the cash counted in the drawer.', 'error');
      return;
    }
    setBusy(true);
    try {
      const closing = await invoke<ClosingRow>('close_day', {
        sessionToken,
        request: { day, countedCashMinor: counted, notes: notes.trim() || null },
      });
      setLedger((current) => (current ? { ...current, closing } : current));
      await load(day);
      notify(
        closing.varianceMinor === 0
          ? (ar ? 'تم إغلاق اليوم — الصندوق مطابق.' : 'Day closed — the drawer matches.')
          : (ar ? 'تم إغلاق اليوم مع تسجيل فرق في الصندوق.' : 'Day closed with a recorded drawer difference.'),
        closing.varianceMinor === 0 ? 'success' : 'error',
      );
    } catch (failure) {
      notify(String(failure), 'error');
    } finally {
      setBusy(false);
    }
  }

  const closed = Boolean(ledger?.closing);
  const variance = ledger?.closing?.varianceMinor ?? 0;

  return (
    <div className="manager-page daybook-page" dir={ar ? 'rtl' : 'ltr'}>
      <div className="manager-heading">
        <div>
          <h1>{ar ? 'دفتر اليوم' : 'Day book'}</h1>
          <p>{ar ? 'كل ما دخل الصندوق وخرج منه، وفرق الإغلاق.' : 'Everything that entered or left the drawer, and the closing difference.'}</p>
        </div>
        <div className="daybook-controls">
          <button type="button" className="manager-refresh" onClick={() => setDay(shiftDay(day, -1))} aria-label={ar ? 'اليوم السابق' : 'Previous day'}><Icon name="arrow" size={16} /></button>
          <input type="date" value={day} max={dayKey()} onChange={(event) => setDay(event.target.value || dayKey())} aria-label={ar ? 'اليوم' : 'Day'} />
          <button type="button" className="manager-refresh" onClick={() => setDay(shiftDay(day, 1))} aria-label={ar ? 'اليوم التالي' : 'Next day'}><Icon name="arrow" size={16} /></button>
          <button type="button" className="manager-refresh" onClick={() => void load(day)} disabled={loading}>
            <Icon name="refresh" size={16} /> {ar ? 'تحديث' : 'Refresh'}
          </button>
        </div>
      </div>

      {error && <div className="auth-warning" role="alert">{error}</div>}

      {ledger && (
        <>
          {closed ? (
            <div className={`daybook-banner ${variance === 0 ? 'balanced' : 'variance'}`} role="status">
              <Icon name={variance === 0 ? 'check' : 'warning'} size={17} />
              <span>
                {ar
                  ? `أُغلق هذا اليوم في ${new Date(ledger.closing!.closedAt).toLocaleString('ar-EG')} بواسطة ${ledger.closing!.closedBy}.`
                  : `This day was closed on ${new Date(ledger.closing!.closedAt).toLocaleString('en-GB')} by ${ledger.closing!.closedBy}.`}
                {' '}
                {variance === 0
                  ? (ar ? 'الفرق صفر.' : 'The variance is zero.')
                  : (ar ? `الفرق: ${money(variance, lang)}.` : `Variance: ${money(variance, lang)}.`)}
              </span>
            </div>
          ) : (
            <div className="daybook-banner open" role="status">
              <Icon name="clock" size={17} />
              <span>{ar ? 'اليوم مفتوح — لم يُسجَّل إغلاق بعد.' : 'The day is open — no closing has been recorded yet.'}</span>
            </div>
          )}

          <div className="manager-stats">
            <div className="manager-stat">
              <div className="manager-stat-icon rose"><Icon name="wallet" size={19} /></div>
              <div className="manager-stat-copy">
                <span>{ar ? 'إجمالي البيع' : 'Gross sales'}</span>
                <strong>{money(ledger.grossMinor, lang)}</strong>
                <em>{ledger.invoiceCount} {ar ? 'فاتورة' : 'invoices'}</em>
              </div>
            </div>
            <div className="manager-stat">
              <div className="manager-stat-icon blue"><Icon name="return" size={19} /></div>
              <div className="manager-stat-copy">
                <span>{ar ? 'المرتجعات' : 'Returns'}</span>
                <strong>{money(ledger.returnsMinor, lang)}</strong>
                <em>{ar ? 'قيمة ما رُد للعملاء' : 'Refunded to customers'}</em>
              </div>
            </div>
            <div className="manager-stat">
              <div className="manager-stat-icon green"><Icon name="cart" size={19} /></div>
              <div className="manager-stat-copy">
                <span>{ar ? 'صافي المبيعات' : 'Net sales'}</span>
                <strong>{money(ledger.netSalesMinor, lang)}</strong>
                <em>{ar ? `منها ضريبة ${money(ledger.taxMinor, lang)}` : `including ${money(ledger.taxMinor, lang)} tax`}</em>
              </div>
            </div>
            <div className="manager-stat">
              <div className="manager-stat-icon amber"><Icon name="wallet" size={19} /></div>
              <div className="manager-stat-copy">
                <span>{ar ? 'النقد المتوقع في الدرج' : 'Expected cash in the drawer'}</span>
                <strong>{money(ledger.expectedCashMinor, lang)}</strong>
                <em>{ar ? `افتتاحي ${money(ledger.openingCashMinor, lang)}` : `opening ${money(ledger.openingCashMinor, lang)}`}</em>
              </div>
            </div>
          </div>

          <div className="daybook-grid">
            <section className="manager-card">
              <div className="card-heading">
                <h2>{ar ? 'الصندوق' : 'The drawer'}</h2>
                <p>{ar ? 'من الرصيد الافتتاحي إلى النقد المعدود.' : 'From the opening float to the counted cash.'}</p>
              </div>
              <dl className="daybook-ledger-lines">
                <div><dt>{ar ? 'رصيد افتتاحي' : 'Opening float'}</dt><dd>{money(ledger.openingCashMinor, lang)}</dd></div>
                <div><dt>{ar ? 'نقد داخل' : 'Cash in'}</dt><dd className="positive">{money(ledger.cashInMinor, lang)}</dd></div>
                <div><dt>{ar ? 'نقد خارج' : 'Cash out'}</dt><dd className="negative">− {money(ledger.cashOutMinor, lang)}</dd></div>
                <div className="total"><dt>{ar ? 'المتوقع' : 'Expected'}</dt><dd>{money(ledger.expectedCashMinor, lang)}</dd></div>
              </dl>

              {!closed && (
                <>
                  <form
                    className="daybook-cash-form"
                    onSubmit={(event) => { event.preventDefault(); void recordCash(); }}
                  >
                    <div className="module-fields-two">
                      <label>
                        {ar ? 'الاتجاه' : 'Direction'}
                        <select value={cashForm.direction} onChange={(event) => setCashForm((form) => ({ ...form, direction: event.target.value }))}>
                          <option value="OUT">{ar ? 'خارج (مصروف)' : 'Out (expense)'}</option>
                          <option value="IN">{ar ? 'داخل (تغذية)' : 'In (float added)'}</option>
                        </select>
                      </label>
                      <label>
                        {ar ? 'المبلغ (ج.م)' : 'Amount (EGP)'}
                        <input type="number" min="0.01" step="0.01" value={cashForm.amount} onChange={(event) => setCashForm((form) => ({ ...form, amount: event.target.value }))} required />
                      </label>
                    </div>
                    <label>
                      {ar ? 'السبب (إلزامي)' : 'Reason (required)'}
                      <input value={cashForm.reason} onChange={(event) => setCashForm((form) => ({ ...form, reason: event.target.value }))} placeholder={ar ? 'مثال: أكياس تغليف، سلفة، إيداع بنكي' : 'e.g. carrier bags, staff advance, bank drop'} required />
                    </label>
                    <label className="daybook-float-toggle">
                      <input
                        type="checkbox"
                        checked={cashForm.opening}
                        onChange={(event) => setCashForm((form) => ({ ...form, opening: event.target.checked }))}
                      />
                      <span>{ar ? 'هذه هي تغذية بداية اليوم' : "This is the day's opening float"}</span>
                    </label>
                    <button className="auth-submit" type="submit" disabled={busy}>
                      {ar ? 'تسجيل الحركة' : 'Record movement'}
                    </button>
                  </form>

                  <form
                    className="daybook-close-form"
                    onSubmit={(event) => { event.preventDefault(); void closeTheDay(); }}
                  >
                    <label>
                      {ar ? 'النقد المعدود في الدرج (ج.م)' : 'Cash counted in the drawer (EGP)'}
                      <input type="number" min="0" step="0.01" value={countedInput} onChange={(event) => setCountedInput(event.target.value)} required />
                    </label>
                    <label>
                      {ar ? 'ملاحظات الإغلاق (اختياري)' : 'Closing notes (optional)'}
                      <textarea rows={2} value={notes} onChange={(event) => setNotes(event.target.value)} />
                    </label>
                    <button className="auth-submit danger-submit" type="submit" disabled={busy}>
                      {ar ? 'إغلاق اليوم وتجميد الأرقام' : 'Close the day and freeze the figures'}
                    </button>
                    <small className="auth-helper">
                      {ar
                        ? 'الإغلاق لا يُعدَّل بعد حفظه. يُحسب الفرق بين النقد المعدود والمتوقع ويُسجَّل كما هو.'
                        : 'A closing cannot be edited afterwards. The difference between the counted and expected cash is computed and stored as it is.'}
                    </small>
                  </form>
                </>
              )}

              {ledger.closing && (
                <dl className="daybook-ledger-lines">
                  <div><dt>{ar ? 'النقد المعدود' : 'Counted cash'}</dt><dd>{money(ledger.closing.countedCashMinor, lang)}</dd></div>
                  <div><dt>{ar ? 'الفرق' : 'Variance'}</dt><dd className={ledger.closing.varianceMinor === 0 ? 'positive' : 'negative'}>{money(ledger.closing.varianceMinor, lang)}</dd></div>
                  {ledger.closing.notes && <div><dt>{ar ? 'ملاحظات' : 'Notes'}</dt><dd>{ledger.closing.notes}</dd></div>}
                </dl>
              )}
            </section>

            <section className="manager-card">
              <div className="card-heading">
                <h2>{ar ? 'حسب وسيلة الدفع' : 'By payment method'}</h2>
                <p>{ar ? 'ما حُصِّل فعليًا اليوم.' : 'What was actually collected today.'}</p>
              </div>
              {ledger.byMethod.length === 0
                ? <div className="manager-empty">{ar ? 'لا مدفوعات مسجلة في هذا اليوم.' : 'No payments recorded for this day.'}</div>
                : (
                  <dl className="daybook-ledger-lines">
                    {ledger.byMethod.map((row) => (
                      <div key={row.method}><dt>{methodLabel(row.method, lang)}</dt><dd>{money(row.amountMinor, lang)}</dd></div>
                    ))}
                  </dl>
                )}
            </section>
          </div>

          <section className="manager-card">
            <div className="card-heading">
              <h2>{ar ? 'حركة اليوم' : "The day's journal"}</h2>
              <p>{ar ? 'كل بند مُوقَّع في سلسلة تجزئة لا تُعدَّل.' : 'Every line is chained and cannot be edited.'}</p>
            </div>
            {ledger.entries.length === 0
              ? <div className="manager-empty">{ar ? 'لا حركة مسجلة في هذا اليوم.' : 'No journal entries for this day.'}</div>
              : (
                <div className="orders-table-wrap">
                  <table className="orders-table">
                    <thead>
                      <tr>
                        <th>{ar ? 'الوقت' : 'Time'}</th>
                        <th>{ar ? 'النوع' : 'Type'}</th>
                        <th>{ar ? 'المستند' : 'Document'}</th>
                        <th>{ar ? 'قيمة المستند' : 'Document value'}</th>
                        <th>{ar ? 'أثر الصندوق' : 'Cash effect'}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {[...ledger.entries].reverse().map((entry) => (
                        <tr key={entry.id}>
                          <td className="mono-cell">{new Date(entry.occurredAt).toLocaleTimeString(ar ? 'ar-EG' : 'en-GB', { hour: '2-digit', minute: '2-digit' })}</td>
                          <td>{entryLabel(entry.entryType, lang)}</td>
                          <td className="mono-cell">{entry.reference?.slice(0, 8) ?? '—'}</td>
                          <td>{entry.documentTotalMinor ? money(entry.documentTotalMinor, lang) : '—'}</td>
                          <td className={entry.cashEffectMinor === 0 ? '' : entry.cashEffectMinor > 0 ? 'positive' : 'negative'}>
                            {entry.cashEffectMinor === 0 ? '—' : money(entry.cashEffectMinor, lang)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
          </section>
        </>
      )}

      {invoices.length > 0 && (
        <section className="manager-card">
          <div className="card-heading">
            <h2>{ar ? 'فواتير اليوم' : "The day's invoices"}</h2>
            <p>{ar ? 'لإعادة الطباعة والتحقق من رقم الفاتورة.' : 'For reprinting and checking an invoice number.'}</p>
          </div>
          <div className="orders-table-wrap">
            <table className="orders-table">
              <thead>
                <tr>
                  <th>{ar ? 'الفاتورة' : 'Invoice'}</th>
                  <th>{ar ? 'الوقت' : 'Time'}</th>
                  <th>{ar ? 'العميل' : 'Customer'}</th>
                  <th>{ar ? 'الكاشير' : 'Cashier'}</th>
                  <th>{ar ? 'الدفع' : 'Paid by'}</th>
                  <th>{ar ? 'الإجمالي' : 'Total'}</th>
                  <th>{ar ? 'الحالة' : 'Status'}</th>
                  <th aria-label={ar ? 'طباعة' : 'Print'} />
                </tr>
              </thead>
              <tbody>
                {invoices.map((invoice) => (
                  <tr key={invoice.id}>
                    <td className="mono-cell">{invoice.invoiceNo}</td>
                    <td>{new Date(invoice.createdAt).toLocaleTimeString(ar ? 'ar-EG' : 'en-GB', { hour: '2-digit', minute: '2-digit' })}</td>
                    <td>{invoice.customerName ?? (ar ? 'بدون عميل' : 'Walk-in')}</td>
                    <td>{invoice.cashierName || '—'}</td>
                    <td>{invoice.methods ? invoice.methods.split(',').map((method) => methodLabel(method, lang)).join(' + ') : '—'}</td>
                    <td><strong>{money(invoice.totalMinor, lang)}</strong></td>
                    <td>{invoice.status === 'COMPLETED' ? (ar ? 'مكتملة' : 'Completed') : invoice.status === 'PARTIALLY_RETURNED' ? (ar ? 'مرتجع جزئي' : 'Partially returned') : invoice.status === 'RETURNED' ? (ar ? 'مرتجعة' : 'Returned') : (ar ? 'ملغاة' : 'Voided')}</td>
                    <td>
                      <button
                        type="button"
                        className="reprint-button"
                        onClick={() => void reprint(invoice)}
                        disabled={reprinting === invoice.id}
                        title={ar ? 'إعادة طباعة الإيصال' : 'Reprint the receipt'}
                      >
                        {reprinting === invoice.id ? '…' : (ar ? 'طباعة' : 'Print')}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {!ledger && !error && <div className="manager-empty">{ar ? 'جارٍ التحميل…' : 'Loading…'}</div>}
    </div>
  );
}
