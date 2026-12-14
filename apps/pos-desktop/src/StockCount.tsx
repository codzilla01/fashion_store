import { useCallback, useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { Lang } from './lang';

/**
 * Counting the shelves.
 *
 * A count is a physical fact, so the sheet shows the expected quantity and
 * takes the counted one. Posting the count writes one movement per difference
 * inside a single transaction; the balance is never written directly, so the
 * movement ledger stays the only history of stock.
 */

type SheetRow = {
  variantId: string;
  sku: string;
  barcode: string | null;
  productNameAr: string;
  productNameEn: string;
  sizeCode: string;
  colorAr: string;
  colorEn: string;
  sellable: number;
  damaged: number;
};

type CountResult = {
  stockCountId: string;
  countNo: string;
  countedLines: number;
  linesWithVariance: number;
  unitsGained: number;
  unitsLost: number;
};

type CountHistoryRow = {
  id: string;
  countNo: string;
  status: string;
  reason: string;
  postedAt: string | null;
  countedLines: number;
  linesWithVariance: number;
  unitsGained: number;
  unitsLost: number;
};

type Props = {
  sessionToken: string;
  lang: Lang;
  notify: (text: string, kind: 'success' | 'error') => void;
};

function Icon({ name, size = 18 }: { name: string; size?: number }) {
  const paths: Record<string, string> = {
    box: 'M3 7.5 12 3l9 4.5v9L12 21l-9-4.5v-9ZM3 7.5l9 4.5 9-4.5M12 12v9',
    search: 'm20 20-4.2-4.2M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0Z',
    check: 'm5 12 4 4L19 6',
    warning: 'M12 3 1.5 21h21L12 3Zm0 6v6m0 3v.01',
    refresh: 'M20 11a8 8 0 1 1-2.3-5.7M20 4v5h-5',
  };
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d={paths[name] ?? paths.box} />
    </svg>
  );
}

export default function StockCount({ sessionToken, lang, notify }: Props) {
  const ar = lang === 'ar';
  const [rows, setRows] = useState<SheetRow[]>([]);
  const [counted, setCounted] = useState<Record<string, string>>({});
  const [query, setQuery] = useState('');
  const [reason, setReason] = useState('');
  const [history, setHistory] = useState<CountHistoryRow[]>([]);
  const [result, setResult] = useState<CountResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const refreshSheet = useCallback(async (search: string) => {
    if (!sessionToken) {
      setError(ar ? 'سجّل الدخول لبدء الجرد.' : 'Sign in to start a stock count.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const [sheet, counts] = await Promise.all([
        invoke<SheetRow[]>('get_stock_count_sheet', { sessionToken, query: search }),
        invoke<CountHistoryRow[]>('get_stock_counts', { sessionToken }),
      ]);
      setRows(sheet);
      setHistory(counts);
    } catch (failure) {
      setError(String(failure));
    } finally {
      setBusy(false);
    }
  }, [ar, sessionToken]);

  useEffect(() => {
    void refreshSheet('');
  }, [refreshSheet]);

  /** The lines that were actually counted, with the difference each one implies. */
  const countedLines = useMemo(() => rows.flatMap((row) => {
    const raw = counted[row.variantId];
    if (raw === undefined || raw.trim() === '') return [];
    const quantity = Math.trunc(Number(raw));
    if (!Number.isFinite(quantity) || quantity < 0) return [];
    return [{ row, quantity, difference: quantity - row.sellable }];
  }), [counted, rows]);

  const varianceLines = countedLines.filter((line) => line.difference !== 0);
  const unitsGained = varianceLines.reduce((sum, line) => sum + Math.max(0, line.difference), 0);
  const unitsLost = varianceLines.reduce((sum, line) => sum + Math.max(0, -line.difference), 0);

  async function postCount() {
    if (!countedLines.length) {
      notify(ar ? 'أدخل كمية معدودة لسطر واحد على الأقل.' : 'Enter a counted quantity for at least one line.', 'error');
      return;
    }
    if (!reason.trim()) {
      notify(ar ? 'سبب الجرد إلزامي.' : 'A reason for the count is required.', 'error');
      return;
    }
    setBusy(true);
    try {
      const posted = await invoke<CountResult>('post_stock_count', {
        sessionToken,
        request: {
          reason: reason.trim(),
          clientRequestKey: crypto.randomUUID(),
          lines: countedLines.map((line) => ({
            variantId: line.row.variantId,
            bucket: 'SELLABLE',
            countedQuantity: line.quantity,
            note: null,
          })),
        },
      });
      setResult(posted);
      setCounted({});
      setReason('');
      await refreshSheet(query);
      notify(ar ? `تم ترحيل الجرد ${posted.countNo}.` : `Stock count ${posted.countNo} posted.`, 'success');
    } catch (failure) {
      notify(String(failure), 'error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="manager-page daybook-page" dir={ar ? 'rtl' : 'ltr'}>
      <div className="manager-heading">
        <div>
          <h1>{ar ? 'جرد المخزون' : 'Stock count'}</h1>
          <p>{ar ? 'عدّ الرفوف مرة واحدة، وتُرحَّل الفروق كحركات مخزون بأسمائك.' : 'Count the shelves once; the differences are posted as stock movements under your name.'}</p>
        </div>
        <button type="button" className="manager-refresh" onClick={() => void refreshSheet(query)} disabled={busy}>
          <Icon name="refresh" size={16} /> {ar ? 'تحديث' : 'Refresh'}
        </button>
      </div>

      {error && <div className="auth-warning" role="alert">{error}</div>}

      <section className="manager-card">
        <div className="orders-toolbar">
          <div className="manager-search">
            <Icon name="search" size={17} />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Enter') void refreshSheet(query); }}
              placeholder={ar ? 'ابحث بـ SKU أو الباركود أو الاسم…' : 'Search by SKU, barcode, or name…'}
              aria-label={ar ? 'بحث' : 'Search'}
            />
          </div>
          <div className="orders-count">
            {ar ? `${countedLines.length} سطر معدود · ${varianceLines.length} بفرق` : `${countedLines.length} counted · ${varianceLines.length} with a difference`}
          </div>
        </div>

        <div className="orders-table-wrap">
          <table className="orders-table stock-count-table">
            <thead>
              <tr>
                <th>{ar ? 'الصنف' : 'Item'}</th>
                <th>{ar ? 'SKU' : 'SKU'}</th>
                <th>{ar ? 'المقاس' : 'Size'}</th>
                <th>{ar ? 'اللون' : 'Colour'}</th>
                <th>{ar ? 'المتوقع' : 'Expected'}</th>
                <th>{ar ? 'المعدود' : 'Counted'}</th>
                <th>{ar ? 'الفرق' : 'Difference'}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const raw = counted[row.variantId];
                const quantity = raw === undefined || raw.trim() === '' ? null : Math.trunc(Number(raw));
                const difference = quantity === null || !Number.isFinite(quantity) ? null : quantity - row.sellable;
                return (
                  <tr key={row.variantId} className={difference ? 'variance-row' : undefined}>
                    <td>{ar ? row.productNameAr : row.productNameEn}</td>
                    <td className="mono-cell">{row.sku}</td>
                    <td>{row.sizeCode}</td>
                    <td>{ar ? row.colorAr : row.colorEn}</td>
                    <td>{row.sellable}</td>
                    <td>
                      <input
                        className="count-input"
                        type="number"
                        min="0"
                        step="1"
                        value={raw ?? ''}
                        placeholder={String(row.sellable)}
                        onChange={(event) => setCounted((current) => ({ ...current, [row.variantId]: event.target.value }))}
                        aria-label={ar ? `الكمية المعدودة ${row.sku}` : `Counted quantity ${row.sku}`}
                      />
                    </td>
                    <td className={difference ? difference > 0 ? 'positive' : 'negative' : ''}>
                      {difference === null ? '—' : difference > 0 ? `+${difference}` : String(difference)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {rows.length === 0 && !busy && <div className="manager-empty">{ar ? 'لا أصناف مطابقة للبحث.' : 'No items match that search.'}</div>}
      </section>

      <div className="daybook-grid">
        <section className="manager-card module-form">
          <div className="card-heading">
            <h2>{ar ? 'ترحيل الجرد' : 'Post the count'}</h2>
            <p>{ar ? 'لا يُكتب شيء قبل الترحيل، ولا يمكن تعديل الجرد بعد ترحيله.' : 'Nothing is written before posting, and a posted count cannot be edited.'}</p>
          </div>
          <label>
            {ar ? 'سبب الجرد (إلزامي)' : 'Reason for the count (required)'}
            <textarea rows={2} value={reason} onChange={(event) => setReason(event.target.value)} placeholder={ar ? 'جرد شهري، جرد بعد نقل الرفوف…' : 'Monthly count, count after moving shelves…'} />
          </label>
          <dl className="daybook-ledger-lines">
            <div><dt>{ar ? 'أسطر معدودة' : 'Counted lines'}</dt><dd>{countedLines.length}</dd></div>
            <div><dt>{ar ? 'وحدات زيادة' : 'Units gained'}</dt><dd className="positive">{unitsGained || '—'}</dd></div>
            <div><dt>{ar ? 'وحدات نقص' : 'Units lost'}</dt><dd className="negative">{unitsLost ? `− ${unitsLost}` : '—'}</dd></div>
          </dl>
          <button className="auth-submit" type="button" disabled={busy || !countedLines.length} onClick={() => void postCount()}>
            <Icon name="check" size={16} /> {ar ? 'ترحيل الفروق كحركات مخزون' : 'Post differences as stock movements'}
          </button>
          {result && (
            <div className="auth-helper">
              {ar
                ? `${result.countNo}: ${result.countedLines} سطرًا، ${result.linesWithVariance} بفرق، +${result.unitsGained} / −${result.unitsLost}`
                : `${result.countNo}: ${result.countedLines} lines, ${result.linesWithVariance} with a variance, +${result.unitsGained} / −${result.unitsLost}`}
            </div>
          )}
        </section>

        <section className="manager-card">
          <div className="card-heading">
            <h2>{ar ? 'آخر عمليات الجرد' : 'Recent counts'}</h2>
            <p>{ar ? 'سجل لا يُحذف منه شيء.' : 'A record nothing can be removed from.'}</p>
          </div>
          {history.length === 0
            ? <div className="manager-empty">{ar ? 'لم يُرحَّل جرد بعد.' : 'No count has been posted yet.'}</div>
            : (
              <div className="orders-table-wrap">
                <table className="orders-table">
                  <thead>
                    <tr>
                      <th>{ar ? 'الرقم' : 'Number'}</th>
                      <th>{ar ? 'التاريخ' : 'Date'}</th>
                      <th>{ar ? 'الأسطر' : 'Lines'}</th>
                      <th>{ar ? 'بفرق' : 'Variance'}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {history.map((row) => (
                      <tr key={row.id}>
                        <td className="mono-cell">{row.countNo}</td>
                        <td>{row.postedAt ? new Date(row.postedAt).toLocaleDateString(ar ? 'ar-EG' : 'en-GB') : '—'}</td>
                        <td>{row.countedLines}</td>
                        <td>{row.linesWithVariance}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
        </section>
      </div>
    </div>
  );
}
