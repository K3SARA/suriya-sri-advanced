import React, { useEffect, useMemo, useState } from 'react';
import { AppLoader, LoadingBlock } from '../components/AppLoader';
import { Award, Banknote, CreditCard, FileText, Receipt, RefreshCw, Users, Wallet } from 'lucide-react';
import { ReportService } from '../services/api';
import { RepOrderLog, RepPerformanceReport } from '../types';
import { useCurrency } from '../context/CurrencyContext';
import { DateRangeFilter, DatePreset } from '../components/DateRangeFilter';

type BillFilter = 'ALL' | 'CASH' | 'CHEQUE' | 'CREDIT';

const todayRange = () => {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const end = new Date();
  end.setHours(23, 59, 59, 999);
  return { from: start.toISOString(), to: end.toISOString() };
};

const TYPE_STYLE: Record<string, string> = {
  CASH: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  CHEQUE: 'bg-violet-50 text-violet-700 border-violet-200',
  PARTIAL: 'bg-blue-50 text-blue-700 border-blue-200',
  CREDIT: 'bg-amber-50 text-amber-700 border-amber-200'
};

/** Simple rep performance view: each rep's cash, cheque and credit bills, with a summary. */
export const RepPerformanceSimple: React.FC = () => {
  const { formatMoney } = useCurrency();
  const [range, setRange] = useState<{ from: string; to: string; preset: DatePreset }>(() => ({ ...todayRange(), preset: 'today' }));
  const [report, setReport] = useState<RepPerformanceReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [repFilter, setRepFilter] = useState<string>('ALL');
  const [billFilter, setBillFilter] = useState<BillFilter>('ALL');

  const load = async (r = range) => {
    try {
      setLoading(true);
      setError(null);
      setReport(await ReportService.getRepPerformance(r.from, r.to));
    } catch (err: any) {
      setError(err.response?.data?.error || err.message || 'Could not load rep performance');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const reps = report?.repSummaries || [];
  // Only bills made by a rep (bills from the office counter have no rep)
  const repBills = useMemo(() => (report?.repOrders || []).filter(o => o.repId), [report]);

  const visibleBills = useMemo(() => repBills.filter((o: RepOrderLog) => {
    if (repFilter !== 'ALL' && o.repId !== repFilter) return false;
    if (billFilter === 'ALL') return true;
    if (billFilter === 'CREDIT') return o.billType === 'CREDIT' || o.billType === 'PARTIAL';
    return o.billType === billFilter;
  }), [repBills, repFilter, billFilter]);

  const totals = useMemo(() => {
    const list = repFilter === 'ALL' ? reps : reps.filter(r => r.repId === repFilter);
    const sum = (f: (r: any) => number) => list.reduce((a, r) => a + (f(r) || 0), 0);
    return {
      sales: sum(r => r.periodSales),
      cash: sum(r => r.periodCash),
      cheque: sum(r => r.periodCheque),
      credit: sum(r => r.periodCredit),
      outstanding: sum(r => r.outstandingNow),
      bills: sum(r => r.ordersCount),
      cashBills: sum(r => r.cashBills),
      chequeBills: sum(r => r.chequeBills),
      creditBills: sum(r => r.creditBills)
    };
  }, [reps, repFilter]);

  const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : 0);

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-5 space-y-5 pb-20 md:pb-8 animate-fadeIn">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-900 flex items-center gap-2">
            <Award className="w-6 h-6 text-indigo-600" />
            Rep Performance
          </h1>
          <p className="text-xs sm:text-sm text-slate-500 mt-1">
            Each rep's bills split into cash, cheque and credit, with totals for the selected dates.
          </p>
        </div>
        <button
          onClick={() => load()}
          disabled={loading}
          className="self-start md:self-auto inline-flex items-center gap-1.5 px-3.5 py-2 bg-white border border-slate-200 hover:bg-slate-50 text-slate-700 text-xs font-semibold rounded-xl transition disabled:opacity-50 cursor-pointer"
        >
          {loading ? <AppLoader className="w-3.5 h-3.5" /> : <RefreshCw className="w-3.5 h-3.5" />} Refresh
        </button>
      </div>

      <div className="bg-white/80 p-3.5 rounded-3xl border border-slate-200/80 shadow-2xs flex flex-col md:flex-row md:items-center justify-between gap-3">
        <DateRangeFilter
          initialPreset="today"
          onRangeChange={r => {
            setRange(r);
            load(r);
          }}
        />
        <select
          value={repFilter}
          onChange={e => setRepFilter(e.target.value)}
          className="bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs font-semibold text-slate-800 focus:outline-none"
        >
          <option value="ALL">All reps</option>
          {reps.map(r => (
            <option key={r.repId} value={r.repId}>
              {r.fullName}{r.vehicleNumber ? ` (${r.vehicleNumber})` : ''}
            </option>
          ))}
        </select>
      </div>

      {error && (
        <div className="p-3 rounded-2xl bg-rose-50 border border-rose-200 text-xs text-rose-800">{error}</div>
      )}

      {/* Summary */}
      <div className="grid grid-cols-2 lg:grid-cols-6 gap-3">
        {[
          { label: 'Total sales', value: formatMoney(totals.sales), sub: `${totals.bills} bills`, icon: Receipt, tone: 'text-slate-900' },
          { label: 'Cash', value: formatMoney(totals.cash), sub: `${totals.cashBills} cash bills · ${pct(totals.cash, totals.sales)}%`, icon: Banknote, tone: 'text-emerald-700' },
          { label: 'Cheque', value: formatMoney(totals.cheque), sub: `${totals.chequeBills} cheque bills · ${pct(totals.cheque, totals.sales)}%`, icon: FileText, tone: 'text-violet-700' },
          { label: 'Credit given', value: formatMoney(totals.credit), sub: `${totals.creditBills} credit bills · ${pct(totals.credit, totals.sales)}%`, icon: CreditCard, tone: 'text-amber-700' },
          { label: 'Still unpaid', value: formatMoney(totals.outstanding), sub: 'on these bills, as of now', icon: Wallet, tone: 'text-rose-700' },
          { label: 'Active reps', value: String(reps.filter(r => r.status === 'ACTIVE').length), sub: `${reps.filter(r => (r.ordersCount || 0) > 0).length} billed in this period`, icon: Users, tone: 'text-indigo-700' }
        ].map(card => {
          const Icon = card.icon;
          return (
            <div key={card.label} className="bg-white p-3.5 rounded-2xl border border-slate-200/80 shadow-2xs">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold uppercase tracking-wider text-slate-500">{card.label}</span>
                <Icon className={`w-4 h-4 ${card.tone}`} />
              </div>
              <div className={`text-base sm:text-lg font-extrabold font-mono mt-1 ${card.tone}`}>{card.value}</div>
              <div className="text-xs text-slate-500 mt-0.5">{card.sub}</div>
            </div>
          );
        })}
      </div>

      {/* Per rep */}
      <div className="bg-white border border-slate-200/80 rounded-3xl shadow-2xs overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-100">
          <h2 className="text-sm font-bold text-slate-900">By rep</h2>
          <p className="text-xs text-slate-500">Tap a rep to see only their bills below.</p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 text-xs font-bold uppercase tracking-wider text-slate-500">
              <tr>
                <th className="py-2.5 px-4">Rep</th>
                <th className="py-2.5 px-3 text-center">Bills</th>
                <th className="py-2.5 px-3 text-right">Sales</th>
                <th className="py-2.5 px-3 text-right">Cash</th>
                <th className="py-2.5 px-3 text-right">Cheque</th>
                <th className="py-2.5 px-3 text-right">Credit</th>
                <th className="py-2.5 px-3 text-right">Still unpaid</th>
                <th className="py-2.5 px-3 text-right">Avg bill</th>
                <th className="py-2.5 px-4 w-40">Cash / cheque / credit</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {reps.length === 0 && (
                <tr><td colSpan={9} className="py-8 text-center text-slate-500">{loading ? <LoadingBlock text="Loading..." className="py-2" /> : 'No sales reps registered.'}</td></tr>
              )}
              {reps.map(r => {
                const sales = r.periodSales || 0;
                const selected = repFilter === r.repId;
                return (
                  <tr
                    key={r.repId}
                    onClick={() => setRepFilter(selected ? 'ALL' : r.repId)}
                    className={`cursor-pointer transition ${selected ? 'bg-indigo-50/70' : 'hover:bg-slate-50'}`}
                  >
                    <td className="py-2.5 px-4">
                      <div className="font-bold text-slate-900">{r.fullName}</div>
                      <div className="text-xs text-slate-500">
                        {r.vehicleNumber || 'No lorry'}{r.routeName ? ` · ${r.routeName}` : ''}
                      </div>
                    </td>
                    <td className="py-2.5 px-3 text-center font-mono">
                      <div className="font-bold text-slate-900">{r.ordersCount}</div>
                      <div className="text-xs text-slate-500">{r.cashBills || 0}/{r.chequeBills || 0}/{r.creditBills || 0}</div>
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono font-bold text-slate-900">{formatMoney(sales)}</td>
                    <td className="py-2.5 px-3 text-right font-mono text-emerald-700">{formatMoney(r.periodCash)}</td>
                    <td className="py-2.5 px-3 text-right font-mono text-violet-700">{formatMoney(r.periodCheque || 0)}</td>
                    <td className="py-2.5 px-3 text-right font-mono text-amber-700">{formatMoney(r.periodCredit)}</td>
                    <td className="py-2.5 px-3 text-right font-mono text-rose-700">{formatMoney(r.outstandingNow || 0)}</td>
                    <td className="py-2.5 px-3 text-right font-mono text-slate-600">{formatMoney(r.averageBill || 0)}</td>
                    <td className="py-2.5 px-4">
                      {sales > 0 ? (
                        <div className="flex h-2 rounded-full overflow-hidden bg-slate-100" title={`Cash ${pct(r.periodCash, sales)}% · Cheque ${pct(r.periodCheque || 0, sales)}% · Credit ${pct(r.periodCredit, sales)}%`}>
                          <div className="bg-emerald-500" style={{ width: `${pct(r.periodCash, sales)}%` }} />
                          <div className="bg-violet-500" style={{ width: `${pct(r.periodCheque || 0, sales)}%` }} />
                          <div className="bg-amber-400" style={{ width: `${pct(r.periodCredit, sales)}%` }} />
                        </div>
                      ) : (
                        <span className="text-xs text-slate-300">No bills</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Bills */}
      <div className="bg-white border border-slate-200/80 rounded-3xl shadow-2xs overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <h2 className="text-sm font-bold text-slate-900">
            Bills{repFilter !== 'ALL' ? ` · ${reps.find(r => r.repId === repFilter)?.fullName || ''}` : ''} ({visibleBills.length})
          </h2>
          <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-xl text-xs font-bold w-fit">
            {(['ALL', 'CASH', 'CHEQUE', 'CREDIT'] as BillFilter[]).map(f => (
              <button
                key={f}
                onClick={() => setBillFilter(f)}
                className={`px-3 py-1.5 rounded-lg transition cursor-pointer ${billFilter === f ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-500 hover:text-slate-800'}`}
              >
                {f === 'ALL' ? 'All' : f === 'CREDIT' ? 'Credit' : f.charAt(0) + f.slice(1).toLowerCase()}
              </button>
            ))}
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 text-xs font-bold uppercase tracking-wider text-slate-500">
              <tr>
                <th className="py-2.5 px-4">Date</th>
                <th className="py-2.5 px-3">Bill</th>
                <th className="py-2.5 px-3">Shop</th>
                <th className="py-2.5 px-3">Rep</th>
                <th className="py-2.5 px-3">Type</th>
                <th className="py-2.5 px-3 text-right">Amount</th>
                <th className="py-2.5 px-3 text-right">Paid at bill</th>
                <th className="py-2.5 px-3 text-right">Credit</th>
                <th className="py-2.5 px-4 text-right">Still unpaid</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {visibleBills.length === 0 && (
                <tr><td colSpan={9} className="py-8 text-center text-slate-500">{loading ? <LoadingBlock text="Loading..." className="py-2" /> : 'No bills for this selection.'}</td></tr>
              )}
              {visibleBills.map(o => (
                <tr key={o.orderId} className="hover:bg-slate-50/70">
                  <td className="py-2 px-4 text-slate-500 whitespace-nowrap">
                    {new Date(o.createdAt).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true })}
                  </td>
                  <td className="py-2 px-3 font-mono font-semibold text-slate-800 whitespace-nowrap">{o.orderNumber}</td>
                  <td className="py-2 px-3 text-slate-800">{o.customerName}</td>
                  <td className="py-2 px-3 text-slate-600 whitespace-nowrap">{o.repName}</td>
                  <td className="py-2 px-3">
                    <span className={`px-2 py-0.5 rounded-full border text-xs font-bold ${TYPE_STYLE[o.billType || 'CREDIT']}`}>
                      {o.billType || '-'}
                    </span>
                    {o.billType === 'CHEQUE' && o.chequeNumber && (
                      <span className="block text-xs text-slate-500 mt-0.5 font-mono">#{o.chequeNumber}{o.bankName ? ` · ${o.bankName}` : ''}</span>
                    )}
                  </td>
                  <td className="py-2 px-3 text-right font-mono font-bold text-slate-900">{formatMoney(o.netTotal)}</td>
                  <td className="py-2 px-3 text-right font-mono text-emerald-700">{formatMoney((o.cashAtBill || 0) + (o.chequeAtBill || 0))}</td>
                  <td className="py-2 px-3 text-right font-mono text-amber-700">{formatMoney(o.creditAtBill || 0)}</td>
                  <td className="py-2 px-4 text-right font-mono text-rose-700">{formatMoney(Math.max(0, o.balanceAmount || 0))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
