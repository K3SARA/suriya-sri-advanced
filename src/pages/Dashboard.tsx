import React, { useState, useEffect, useRef } from 'react';
import {
  TrendingUp,
  TrendingDown,
  Truck,
  AlertTriangle,
  Coins,
  Receipt,
  RotateCcw,
  Printer,
  ArrowRight,
  RefreshCw,
  Wallet,
  Landmark,
  Calendar,
  Users,
  Clock
} from 'lucide-react';
import { ReportService, PreOrderService } from '../services/api';
import { printHtml } from '../utils/printHtml';
import { DashboardStats, Order } from '../types';
import { useCurrency } from '../context/CurrencyContext';
import { DateRangeFilter, DatePreset } from '../components/DateRangeFilter';

interface DashboardProps {
  onNavigateToLoading?: () => void;
  onNavigateToBillEntry?: () => void;
  onNavigateToSettlement?: () => void;
  onNavigateToInventory: () => void;
  onNavigateToExpenses?: () => void;
  onNavigateToPreOrders?: () => void;
  onViewInvoice: (order: Order) => void;
}

export const Dashboard: React.FC<DashboardProps> = ({
  onNavigateToLoading,
  onNavigateToBillEntry,
  onNavigateToSettlement,
  onNavigateToInventory,
  onNavigateToExpenses,
  onNavigateToPreOrders,
  onViewInvoice
}) => {
  const { formatMoney } = useCurrency();
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [pendingPreOrdersCount, setPendingPreOrdersCount] = useState<number>(0);
  const [loading, setLoading] = useState(true);
  const [datePreset, setDatePreset] = useState<DatePreset>('today');
  const [dateRange, setDateRange] = useState<{ from?: string; to?: string }>({});

  const activeRangeRef = useRef<{ from?: string; to?: string }>({});
  // One load at a time: a slow reply must not pile up more requests behind it
  const fetchingRef = useRef<boolean>(false);

  const fetchStats = async (from?: string, to?: string, background = false) => {
    if (background && (fetchingRef.current || document.visibilityState !== 'visible')) return;
    fetchingRef.current = true;
    try {
      const [data, pos] = await Promise.all([
        ReportService.getDashboardStats(from, to),
        PreOrderService.getAll({ status: 'PENDING' }).catch(() => [])
      ]);
      setStats(data);
      setPendingPreOrdersCount(Array.isArray(pos) ? pos.length : 0);
    } catch (err) {
      console.error('Failed to load dashboard metrics', err);
    } finally {
      fetchingRef.current = false;
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchStats(dateRange.from, dateRange.to);
    activeRangeRef.current = dateRange;

    // Keep the numbers fresh while the dashboard is on screen (skipped when the browser tab is in the background)
    const interval = setInterval(() => {
      fetchStats(activeRangeRef.current.from, activeRangeRef.current.to, true);
    }, 15000);
    return () => clearInterval(interval);
  }, [dateRange]);

  const handleDateRangeChange = (range: { from: string; to: string; preset: DatePreset }) => {
    setDatePreset(range.preset);
    const newRange = { from: range.from, to: range.to };
    setDateRange(newRange);
    activeRangeRef.current = newRange;
    fetchStats(range.from, range.to);
  };

  const getPresetLabel = () => {
    switch (datePreset) {
      case 'today':
        return "Today's";
      case 'yesterday':
        return "Yesterday's";
      case 'thisWeek':
        return 'This Week';
      case 'thisMonth':
        return 'This Month';
      case 'custom':
        return 'Selected Period';
      default:
        return 'Period';
    }
  };

  // Printed summary: the figures and every bill of the chosen period
  const printSummary = () => {
    if (!stats) return;
    const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
    const day = (d: Date) => d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Colombo' });
    const from = dateRange.from ? new Date(dateRange.from) : new Date();
    const to = dateRange.to ? new Date(dateRange.to) : from;
    const period = day(from) === day(to) ? day(from) : `${day(from)} to ${day(to)}`;
    const bills = stats.periodBills || [];
    const live = bills.filter(b => b.status !== 'CANCELLED');
    const sum = (k: 'netTotal' | 'cash' | 'cheque' | 'balance') => live.reduce((a, b) => a + (b[k] || 0), 0);
    const rows = bills.map((b, i) => {
      const at = new Date(b.createdAt);
      const cancelled = b.status === 'CANCELLED';
      return `<tr class="${cancelled ? 'x' : ''}">
        <td class="c">${i + 1}</td>
        <td class="m">${esc(b.orderNumber)}${b.paperBillNumber ? `<br/><small>Slip ${esc(b.paperBillNumber)}</small>` : ''}</td>
        <td>${day(at)}<br/><small>${at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: true, timeZone: 'Asia/Colombo' })}</small></td>
        <td>${b.lorry ? `${esc(b.lorry.vehicleNumber)}<br/><small>${esc(b.lorry.driverName)}</small>` : 'Warehouse Counter'}</td>
        <td>${esc(b.customer?.name)}<br/><small>${esc(b.customer?.city)}</small></td>
        <td class="r${cancelled ? ' s' : ''}">${formatMoney(b.netTotal)}</td>
        <td class="r">${cancelled ? '' : formatMoney(b.cash)}</td>
        <td class="r">${cancelled ? '' : formatMoney(b.cheque)}</td>
        <td class="r">${cancelled ? '' : formatMoney(b.balance)}</td>
        <td>${cancelled ? '<strong>CANCELLED</strong>' : `${esc(b.paymentMethod)} &bull; ${esc(b.paymentStatus)}`}</td>
      </tr>`;
    }).join('');
    const label = getPresetLabel();
    printHtml(`
      <html>
        <head>
          <title>${esc(label)} Sales Summary - ${esc(period)}</title>
          <style>
            body { font-family: Arial, sans-serif; padding: 20px; color: #0f172a; font-size: 11px; }
            .header { display: flex; align-items: center; border: 1px solid #cbd5e1; padding: 10px 14px; margin-bottom: 12px; }
            .header img { width: 46px; height: 46px; object-fit: contain; }
            .header-center { flex: 1; text-align: center; }
            .header-center h1 { margin: 0; font-size: 15px; }
            .header-center p { margin: 2px 0; font-size: 10px; color: #334155; }
            .title { text-align: center; font-size: 14px; font-weight: bold; letter-spacing: 1px; margin: 6px 0 2px; }
            .period { text-align: center; font-size: 11px; margin-bottom: 10px; }
            .tiles { display: grid; grid-template-columns: repeat(5, 1fr); gap: 6px; margin-bottom: 12px; }
            .tile { border: 1px solid #1e293b; border-radius: 6px; padding: 6px 8px; }
            .tile span { display: block; font-size: 9px; text-transform: uppercase; color: #334155; }
            .tile strong { display: block; font-size: 13px; font-family: monospace; margin-top: 2px; }
            table { width: 100%; border-collapse: collapse; }
            th, td { border: 1px solid #1e293b; padding: 4px 6px; text-align: left; vertical-align: top; }
            th { background: #f8fafc; font-size: 9px; text-transform: uppercase; }
            small { color: #475569; }
            .c { text-align: center; } .r { text-align: right; font-family: monospace; white-space: nowrap; } .m { font-family: monospace; white-space: nowrap; }
            .x td { color: #64748b; } .s { text-decoration: line-through; }
            .total td { font-weight: bold; background: #f1f5f9; }
            .note { margin-top: 8px; font-size: 10px; color: #334155; }
            .footer { margin-top: 18px; text-align: center; font-size: 9px; color: #64748b; }
          </style>
        </head>
        <body>
          <div class="header">
            <img src="${window.location.origin}/pepsi-logo.png" alt="" />
            <div class="header-center">
              <h1>SURIYA SRI HOLDINGS PVT LTD</h1>
              <p>431 MADAWALA ROAD, NAWAYALATHENNA KATUGASTOTA</p>
              <p>Tel: 077 022 2802 / 077 161 6370 / 075 777 8222</p>
            </div>
          </div>
          <div class="title">SALES SUMMARY</div>
          <div class="period">${esc(label)} &bull; ${esc(period)}</div>
          <div class="tiles">
            <div class="tile"><span>Sales (${stats.ordersTodayCount} ${stats.ordersTodayCount === 1 ? 'bill' : 'bills'})</span><strong>${formatMoney(stats.revenueToday)}</strong></div>
            <div class="tile"><span>Cash handover</span><strong>${formatMoney(stats.cashToday)}</strong></div>
            <div class="tile"><span>Cheques</span><strong>${formatMoney(stats.chequesToday || 0)}</strong></div>
            <div class="tile"><span>Expenses</span><strong>${formatMoney(stats.expensesToday || 0)}</strong></div>
            <div class="tile"><span>Total receivables*</span><strong>${formatMoney(stats.totalOutstanding)}</strong></div>
          </div>
          <table>
            <thead><tr>
              <th class="c">#</th><th>Bill #</th><th>Date &amp; time</th><th>Lorry / driver</th><th>Shop</th>
              <th class="r">Net total</th><th class="r">Cash</th><th class="r">Cheque</th><th class="r">Balance</th><th>Payment</th>
            </tr></thead>
            <tbody>
              ${rows || '<tr><td colspan="10" class="c">No bills in this period.</td></tr>'}
              <tr class="total"><td colspan="5" class="r">TOTAL (${live.length} ${live.length === 1 ? 'bill' : 'bills'}, cancelled not counted)</td>
                <td class="r">${formatMoney(sum('netTotal'))}</td><td class="r">${formatMoney(sum('cash'))}</td>
                <td class="r">${formatMoney(sum('cheque'))}</td><td class="r">${formatMoney(sum('balance'))}</td><td></td></tr>
            </tbody>
          </table>
          <div class="note">* Total receivables: what all shops owe now, from any day. Balance: still owed on each bill now.
            Printed ${esc(new Date().toLocaleString('en-GB', { timeZone: 'Asia/Colombo' }))}.</div>
          <div class="footer">Powered by J&amp;co Software Solutions - 0770654279</div>
        </body>
      </html>
    `);
  };

  if (loading && !stats) {
    return (
      <div className="flex h-full items-center justify-center text-slate-500 font-medium">
        <RefreshCw className="w-5 h-5 animate-spin mr-2" />
        Syncing with Offline Database...
      </div>
    );
  }

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-7xl mx-auto space-y-6 sm:space-y-7">
      {/* Header & Quick Workflow Actions */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-slate-200/80 pb-5">
        <div>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-[#1D1D1F]">
            Dashboard
          </h1>
          <p className="text-slate-500 text-xs sm:text-sm mt-1">
            Your lorries, sales and stock at a glance.
          </p>
        </div>

        <div className="grid grid-cols-3 sm:flex items-center gap-2 w-full md:w-auto">
          {onNavigateToLoading && (
          <button
            onClick={onNavigateToLoading}
            className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 bg-blue-600 hover:bg-blue-700 text-white font-semibold rounded-2xl shadow-sm transition text-xs"
          >
            <Truck className="w-4 h-4" />
            <span className="truncate"><span className="sm:hidden">Load</span><span className="hidden sm:inline">Load Lorries</span></span>
          </button>
          )}
          {onNavigateToBillEntry && (
          <button
            onClick={onNavigateToBillEntry}
            className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 bg-slate-900 hover:bg-black text-white font-semibold rounded-2xl shadow-sm transition text-xs"
          >
            <Receipt className="w-4 h-4" />
            <span className="truncate">Enter Bills</span>
          </button>
          )}
          {onNavigateToSettlement && (
          <button
            onClick={onNavigateToSettlement}
            className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 bg-white border border-slate-200 hover:bg-slate-50 text-slate-800 font-semibold rounded-2xl shadow-2xs transition text-xs"
          >
            <RotateCcw className="w-4 h-4 text-emerald-600" />
            <span className="truncate">Day-End</span>
          </button>
          )}
        </div>
      </div>

      {/* Date Range Filter Bar */}
      <div className="bg-white/80 backdrop-blur-md p-3.5 sm:p-4 rounded-3xl border border-slate-200/80 shadow-2xs flex flex-col md:flex-row md:items-center justify-between gap-3.5">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center shrink-0">
            <Calendar className="w-4 h-4" />
          </div>
          <div>
            <span className="text-sm font-bold text-slate-900">
              {getPresetLabel()} Overview
            </span>
          </div>
        </div>

        {/* Date Filter Component */}
        <DateRangeFilter
          initialPreset="today"
          onRangeChange={handleDateRangeChange}
        />
      </div>

      {/* Pending Pre-Orders Alert Banner */}
      {pendingPreOrdersCount > 0 && (
        <div className="p-3.5 bg-indigo-50/80 border border-indigo-200/90 rounded-3xl flex items-center justify-between gap-3 animate-fadeIn shadow-2xs">
          <div className="flex items-center gap-3">
            <div className="w-8 h-8 rounded-xl bg-indigo-100 text-indigo-700 flex items-center justify-center shrink-0">
              <Clock className="w-4 h-4" />
            </div>
            <div>
              <span className="text-xs font-bold text-slate-900 block">
                {pendingPreOrdersCount} Customer Pre-Order{pendingPreOrdersCount > 1 ? 's' : ''} Awaiting Fulfillment
              </span>
              <span className="text-xs text-slate-500">
                Booked out-of-stock items ready to convert to sales bills as new stock arrives.
              </span>
            </div>
          </div>
          {onNavigateToPreOrders && (
            <button
              type="button"
              onClick={onNavigateToPreOrders}
              className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 active:scale-95 text-white text-xs font-bold rounded-xl shadow-xs transition flex items-center gap-1 shrink-0 cursor-pointer"
            >
              <span>View Bookings</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      )}

      {/* 3 Lorries Live Fleet Widget */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <span className="text-xs font-bold text-slate-500 uppercase tracking-wider flex items-center gap-1.5">
            <Truck className="w-4 h-4 text-blue-600" />
            Lorries
          </span>
          <span className="text-xs font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200/60 px-2 py-0.5 rounded-md">
            Active Routes
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {stats?.fleetStatus?.map((lorry) => {
            const isSettled = lorry.status === 'SETTLED';
            const isActive = lorry.status === 'ACTIVE';

            return (
              <div
                key={lorry.id}
                className="bg-white border border-slate-200/80 p-5 rounded-3xl shadow-2xs hover:shadow-sm transition space-y-3"
              >
                <div className="flex items-start justify-between">
                  <div className="flex items-center gap-3">
                    <div className="w-12 h-12 rounded-2xl bg-blue-50 text-blue-600 flex items-center justify-center shrink-0">
                      <Truck className="w-6 h-6" />
                    </div>
                    <div>
                      <span className="font-mono text-base sm:text-lg font-black uppercase tracking-wide text-slate-900 block leading-tight">
                        {lorry.vehicleNumber}
                      </span>
                      <span className="text-base sm:text-lg font-bold text-slate-800 block mt-0.5">
                        {lorry.driverName}
                      </span>
                    </div>
                  </div>

                  <span
                    className={`px-2.5 py-1 rounded-lg text-xs font-bold uppercase shrink-0 ${isSettled
                      ? 'bg-slate-100 text-slate-600'
                      : isActive
                        ? 'bg-emerald-50 text-emerald-700 border border-emerald-200/60'
                        : 'bg-amber-50 text-amber-700 border border-amber-200/60'
                      }`}
                  >
                    {lorry.status.replace(/_/g, ' ')}
                  </span>
                </div>

                <div className="p-3 bg-slate-50 rounded-2xl grid grid-cols-2 gap-2 text-xs">
                  <div>
                    <span className="text-xs font-bold text-slate-500 uppercase tracking-wider block">
                      Stock on Lorry
                    </span>
                    <span className="font-mono font-bold text-slate-800 text-sm">
                      {lorry.floatingStockUnits} Units
                    </span>
                  </div>
                  <div>
                    <span className="text-xs font-bold text-slate-500 uppercase tracking-wider block">
                      Sales
                    </span>
                    <span className="font-mono font-bold text-blue-600 text-sm">
                      {formatMoney(lorry.todaySales)}
                    </span>
                  </div>
                  {lorry.todayExpenses !== undefined && lorry.todayExpenses > 0 && (
                    <div className="col-span-2 pt-2 border-t border-slate-200/70 flex items-center justify-between text-xs">
                      <span className="text-slate-500 font-semibold flex items-center gap-1">
                        <TrendingDown className="w-3.5 h-3.5 text-rose-500" />
                        Route Expenses
                      </span>
                      <span className="font-mono font-bold text-rose-600">
                        -{formatMoney(lorry.todayExpenses)}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Sales Reps Live Route & Target Performance */}
      {stats && stats.repLiveStatus && stats.repLiveStatus.length > 0 && (
        <div className="bg-white border border-slate-300 rounded-3xl p-5 sm:p-6 shadow-2xs space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-100 pb-3">
            <div>
              <div className="flex items-center gap-2">
                <div className="p-1.5 bg-blue-50 text-blue-600 rounded-xl">
                  <Users className="w-4 h-4" />
                </div>
                <h2 className="text-base font-bold text-slate-900">
                  Sales Reps
                </h2>
              </div>
            </div>
            <span className="text-xs font-semibold text-slate-600 bg-slate-50 border border-slate-200 px-3 py-1 rounded-xl self-start sm:self-auto flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span>
              {stats.repLiveStatus.filter(r => r.status === 'ACTIVE').length} Reps Working
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            {stats.repLiveStatus.map((rep) => {
              const isMet = rep.dailyAchievementPercentage >= 100;
              return (
                <div key={rep.id} className="p-4 rounded-2xl border border-slate-300 hover:border-slate-400 bg-white transition space-y-3.5 shadow-xs">
                  <div className="flex items-start justify-between">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-bold text-slate-900 text-sm">{rep.fullName}</span>
                        <span className={`px-2 py-0.5 rounded-full text-xs font-bold uppercase ${rep.status === 'ACTIVE' ? 'bg-emerald-50 text-emerald-700 border border-emerald-200/60' : 'bg-slate-100 text-slate-500'
                          }`}>
                          {rep.status}
                        </span>
                      </div>
                      <div className="text-xs text-slate-500 mt-0.5 flex items-center gap-1.5">
                        <span className="font-medium text-slate-600">{rep.vehicleNumber || 'No Lorry'}</span>
                        <span>•</span>
                        <span className="truncate max-w-[140px]">{rep.routeName || 'General Route'}</span>
                      </div>
                    </div>
                    <span className={`font-mono text-xs font-bold px-2 py-1 rounded-lg ${isMet ? 'bg-emerald-50 text-emerald-700 border border-emerald-200/60' : 'bg-blue-50 text-blue-700 border border-blue-200/60'
                      }`}>
                      {rep.dailyAchievementPercentage}%
                    </span>
                  </div>

                  {/* Daily Target Progress */}
                  <div className="space-y-1.5">
                    <div className="flex justify-between items-baseline text-xs">
                      <span className="text-slate-500 font-medium">
                        Today: <strong className="text-slate-900 font-mono">{formatMoney(rep.todaySales)}</strong>
                      </span>
                      <span className="text-xs text-slate-500">
                        Target: {formatMoney(rep.dailyTarget)}
                      </span>
                    </div>
                    <div className="w-full bg-slate-100 rounded-full h-2 overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all duration-500 ${isMet ? 'bg-emerald-500' : 'bg-blue-600'}`}
                        style={{ width: `${Math.min(rep.dailyAchievementPercentage, 100)}%` }}
                      />
                    </div>
                  </div>

                  {/* Metric Chips */}
                  <div className="p-2.5 bg-slate-50/80 rounded-xl grid grid-cols-2 gap-2 text-xs border border-slate-200">
                    <div>
                      <span className="text-xs font-bold text-slate-500 uppercase tracking-wider block">Today Bills</span>
                      <span className="font-mono font-bold text-slate-800">{rep.todayBillsCount} bills</span>
                    </div>
                    <div>
                      <span className="text-xs font-bold text-slate-500 uppercase tracking-wider block">Month-to-Date</span>
                      <span className="font-mono font-bold text-slate-800">{formatMoney(rep.monthToDateSales)}</span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Low Stock Urgent Banner */}
      {stats && stats.lowStockCount > 0 && (
        <div className="bg-amber-50/90 border border-amber-200 rounded-3xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-sm">
          <div className="flex items-center gap-3.5">
            <div className="p-2.5 bg-amber-100 rounded-2xl text-amber-800 shrink-0">
              <AlertTriangle className="w-5 h-5 stroke-[2.2]" />
            </div>
            <div>
              <p className="text-sm sm:text-base font-semibold text-amber-950">
                {stats.lowStockCount} Products Below Minimum Stock Threshold in Warehouse
              </p>
              <p className="text-xs text-amber-800/80 mt-0.5">
                {stats.lowStockItems.map(i => i.name).slice(0, 3).join(', ')}{stats.lowStockItems.length > 3 ? ` +${stats.lowStockItems.length - 3} more` : ''}
              </p>
            </div>
          </div>
          <button
            onClick={onNavigateToInventory}
            className="px-4 py-2 bg-amber-900 hover:bg-black text-white text-xs font-semibold rounded-xl flex items-center justify-center gap-1.5 transition self-start sm:self-auto shrink-0 shadow-2xs"
          >
            Manage Warehouse Stock <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Clean Minimal Financial Metric Cards */}
      {stats && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-4 sm:gap-5">
          <div className="bg-white border border-slate-200/80 p-5 rounded-3xl shadow-2xs hover:shadow-sm transition lg:col-span-2">
            <div className="flex items-center justify-between text-slate-500 mb-2">
              <span className="text-xs font-bold uppercase tracking-wider text-slate-500">
                {getPresetLabel()} Sales
              </span>
              <div className="flex items-center gap-2">
                {stats.ordersTodayCount > 0 && (
                  <span className="text-xs font-bold px-2 py-0.5 bg-blue-50 text-blue-700 rounded-md">
                    {stats.ordersTodayCount} {stats.ordersTodayCount === 1 ? 'bill' : 'bills'}
                  </span>
                )}
                <div className="p-2 bg-blue-50 text-blue-600 rounded-xl">
                  <Coins className="w-4.5 h-4.5" />
                </div>
              </div>
            </div>
            <div className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 font-mono mt-1">
              {formatMoney(stats.revenueToday)}
            </div>
          </div>

          <div className="bg-white border border-slate-200/80 p-5 rounded-3xl shadow-2xs hover:shadow-sm transition lg:col-span-2">
            <div className="flex items-center justify-between text-slate-500 mb-2">
              <span className="text-xs font-bold uppercase tracking-wider text-slate-500">
                {getPresetLabel()} Cash Handover
              </span>
              <div className="p-2 bg-emerald-50 text-emerald-600 rounded-xl">
                <Wallet className="w-4.5 h-4.5" />
              </div>
            </div>
            <div className="text-2xl sm:text-3xl font-bold tracking-tight text-emerald-600 font-mono mt-1">
              {formatMoney(stats.cashToday)}
            </div>
          </div>

          <div className="bg-white border border-slate-200/80 p-5 rounded-3xl shadow-2xs hover:shadow-sm transition lg:col-span-2" title="Cheques taken for these bills (with the bill or put against it later), not counting bounced cheques">
            <div className="flex items-center justify-between text-slate-500 mb-2">
              <span className="text-xs font-bold uppercase tracking-wider text-slate-500">
                {getPresetLabel()} Cheques
              </span>
              <div className="p-2 bg-indigo-50 text-indigo-600 rounded-xl">
                <Landmark className="w-4.5 h-4.5" />
              </div>
            </div>
            <div className="text-2xl sm:text-3xl font-bold tracking-tight text-indigo-600 font-mono mt-1">
              {formatMoney(stats.chequesToday || 0)}
            </div>
          </div>

          <div className="bg-white border border-slate-200/80 p-5 rounded-3xl shadow-2xs hover:shadow-sm transition lg:col-span-3">
            <div className="flex items-center justify-between text-slate-500 mb-2">
              <span className="text-xs font-bold uppercase tracking-wider text-slate-500">
                {getPresetLabel()} Expenses
              </span>
              {onNavigateToExpenses ? (
                <button
                  onClick={onNavigateToExpenses}
                  className="p-2 bg-rose-50 hover:bg-rose-100 text-rose-600 rounded-xl transition"
                  title="View Expenses Ledger"
                >
                  <TrendingDown className="w-4.5 h-4.5" />
                </button>
              ) : (
                <div className="p-2 bg-rose-50 text-rose-600 rounded-xl">
                  <TrendingDown className="w-4.5 h-4.5" />
                </div>
              )}
            </div>
            <div className="text-2xl sm:text-3xl font-bold tracking-tight text-rose-600 font-mono mt-1">
              {formatMoney(stats.expensesToday || 0)}
            </div>
          </div>

          <div className="bg-white border border-slate-200/80 p-5 rounded-3xl shadow-2xs hover:shadow-sm transition sm:col-span-2 lg:col-span-3">
            <div className="flex items-center justify-between text-slate-500 mb-2">
              <span className="text-xs font-bold uppercase tracking-wider text-slate-500">
                Total Receivables
              </span>
              <div className="p-2 bg-purple-50 text-purple-600 rounded-xl">
                <TrendingUp className="w-4.5 h-4.5" />
              </div>
            </div>
            <div className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 font-mono mt-1">
              {formatMoney(stats.totalOutstanding)}
            </div>
          </div>
        </div>
      )}

      {/* Orders Table */}
      {stats && (
        <div className="bg-white border border-slate-200/80 rounded-3xl shadow-2xs overflow-hidden">
          <div className="px-6 py-4.5 border-b border-slate-100 flex items-center justify-between">
            <h2 className="text-base font-bold text-slate-900">
              {getPresetLabel()} Sales Bills
            </h2>
            <div className="flex items-center gap-4">
              <button
                onClick={printSummary}
                className="px-3 py-1.5 bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold rounded-xl transition inline-flex items-center gap-1.5"
                title="Print the figures and every bill of this period"
              >
                <Printer className="w-3.5 h-3.5" /> Print
              </button>
              {onNavigateToBillEntry && (
              <button
                onClick={onNavigateToBillEntry}
                className="text-xs font-semibold text-blue-600 hover:text-blue-700 flex items-center gap-1"
              >
                Enter More Bills <ArrowRight className="w-3.5 h-3.5" />
              </button>
              )}
            </div>
          </div>
          {(stats.periodBills?.length || 0) > stats.recentOrders.length && (
            <p className="px-6 py-2 text-xs text-slate-500 bg-slate-50 border-b border-slate-100">
              Showing the latest {stats.recentOrders.length} of {stats.periodBills!.length} bills. Print shows them all.
            </p>
          )}

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-slate-50/80 text-slate-500 text-xs font-bold uppercase tracking-wider border-b border-slate-100">
                  <th className="px-6 py-3.5 whitespace-nowrap">Bill #</th>
                  <th className="px-5 py-3.5 whitespace-nowrap">Paper Slip #</th>
                  <th className="px-5 py-3.5 whitespace-nowrap">Billed Date &amp; Time</th>
                  <th className="px-5 py-3.5 whitespace-nowrap">Lorry / Driver</th>
                  <th className="px-5 py-3.5 whitespace-nowrap">Retail Client</th>
                  <th className="px-5 py-3.5 whitespace-nowrap text-right">Net Total</th>
                  <th className="px-5 py-3.5 whitespace-nowrap">Payment</th>
                  <th className="px-6 py-3.5 whitespace-nowrap text-right">Invoice Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-sm">
                {stats.recentOrders.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="px-7 py-16 text-center text-slate-500">
                      <p className="text-base font-semibold text-slate-700">No driver bills found for {getPresetLabel().toLowerCase()}.</p>
                      <p className="text-xs text-slate-500 mt-1">Try selecting another date range or enter new bills.</p>
                    </td>
                  </tr>
                ) : (
                  stats.recentOrders.map((order) => {
                    const billedAt = new Date(order.createdAt);
                    const dateLabel = billedAt.toLocaleDateString('en-GB', {
                      day: '2-digit',
                      month: 'short',
                      year: 'numeric',
                      timeZone: 'Asia/Colombo'
                    });
                    const timeLabel = billedAt.toLocaleTimeString('en-GB', {
                      hour: '2-digit',
                      minute: '2-digit',
                      hour12: true,
                      timeZone: 'Asia/Colombo'
                    });
                    return (
                      <tr key={order.id} className={`hover:bg-slate-50/60 transition-colors ${order.status === 'CANCELLED' ? 'opacity-60' : ''}`}>
                        <td className="px-6 py-4 font-mono font-bold text-slate-900 text-xs whitespace-nowrap">
                          {order.orderNumber}
                        </td>
                        <td className="px-5 py-4 font-mono font-semibold text-blue-600 text-xs whitespace-nowrap">
                          {order.paperBillNumber || '—'}
                        </td>
                        <td className="px-5 py-4 whitespace-nowrap">
                          <span className="text-xs font-semibold text-slate-800 block">{dateLabel}</span>
                          <span className="text-xs font-mono text-slate-500 block">{timeLabel}</span>
                        </td>
                        <td className="px-5 py-4 text-xs whitespace-nowrap">
                          {order.lorry ? (
                            <div>
                              <span className="font-bold text-slate-800 block">{order.lorry.vehicleNumber}</span>
                              <span className="text-slate-500">{order.lorry.driverName}</span>
                            </div>
                          ) : (
                            <span className="text-slate-500">Warehouse Counter</span>
                          )}
                        </td>
                        <td className="px-5 py-4">
                          <p className="font-semibold text-slate-900 text-xs whitespace-nowrap">{order.customer.name}</p>
                          <p className="text-xs text-slate-500 whitespace-nowrap">{order.customer.city}</p>
                        </td>
                        <td className={`px-5 py-4 font-bold text-slate-900 font-mono text-xs text-right whitespace-nowrap ${order.status === 'CANCELLED' ? 'line-through' : ''}`}>
                          {formatMoney(order.netTotal)}
                        </td>
                        <td className="px-5 py-4 whitespace-nowrap">
                          {order.status === 'CANCELLED' ? (
                            <span className="inline-flex items-center px-2.5 py-0.5 rounded-lg text-xs font-bold whitespace-nowrap bg-rose-100 text-rose-700" title="This bill was cancelled (or replaced by a new bill) and is not counted">
                              CANCELLED
                            </span>
                          ) : (
                          <span className={`inline-flex items-center px-2.5 py-0.5 rounded-lg text-xs font-semibold whitespace-nowrap ${order.paymentStatus === 'PAID'
                            ? 'bg-emerald-50 text-emerald-700'
                            : 'bg-amber-50 text-amber-700'
                            }`}>
                            {order.paymentMethod} • {order.paymentStatus}
                          </span>
                          )}
                        </td>
                        <td className="px-6 py-4 text-right whitespace-nowrap">
                          <button
                            onClick={() => onViewInvoice(order)}
                            className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold rounded-xl transition inline-flex items-center gap-1 whitespace-nowrap cursor-pointer"
                            title="View & Print Bill Receipt"
                          >
                            <Printer className="w-3.5 h-3.5" /> View Bill
                          </button>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
