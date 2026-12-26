import React, { useState, useEffect, useMemo } from 'react';
import { LoadingBlock } from '../components/AppLoader';
import { 
  Plus, 
  Search, 
  Phone, 
  MapPin, 
  Edit3, 
  ShoppingBag, 
  Building2,
  Compass,
  X,
  Wallet,
  Receipt,
  Printer,
  Trash2,
  CheckCircle2,
  FileSpreadsheet
} from 'lucide-react';
import { CustomerService, RouteService, BottleService } from '../services/api';
import { Customer, Order, Route, CustomerPayment, CustomerBottleTransaction } from '../types';
import { CustomerModal } from '../components/CustomerModal';
import { CustomerPaymentModal } from '../components/CustomerPaymentModal';
import { CustomerReceiptModal } from '../components/CustomerReceiptModal';
import { CsvCustomerImportModal } from '../components/CsvCustomerImportModal';
import { CreditRiskBadge, CustomerAgingCard } from '../components/CreditRiskBadge';
import { useCurrency } from '../context/CurrencyContext';

export const Customers: React.FC<{ onViewInvoice?: (order: Order) => void }> = ({ onViewInvoice: _onViewInvoice }) => {
  const { formatMoney } = useCurrency();
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [routes, setRoutes] = useState<Route[]>([]);
  const [selectedRouteId, setSelectedRouteId] = useState<string>('ALL');
  const [, setLoading] = useState(true);
  const [search, setSearch] = useState('');

  // Modals & History drawer
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isCsvModalOpen, setIsCsvModalOpen] = useState(false);
  const [editingCustomer, setEditingCustomer] = useState<Customer | null>(null);

  // Credit Payment Modal
  const [isPaymentModalOpen, setIsPaymentModalOpen] = useState(false);
  const [paymentCustomer, setPaymentCustomer] = useState<Customer | null>(null);

  // Printable Receipt Modal
  const [activeReceiptPayment, setActiveReceiptPayment] = useState<CustomerPayment | null>(null);
  const [isReceiptModalOpen, setIsReceiptModalOpen] = useState(false);

  // History Drawer
  const [historyCustomer, setHistoryCustomer] = useState<Customer | null>(null);
  const [historyTab, setHistoryTab] = useState<'ORDERS' | 'PAYMENTS' | 'BOTTLES'>('ORDERS');
  const [customerOrders, setCustomerOrders] = useState<Order[]>([]);
  const [customerPayments, setCustomerPayments] = useState<CustomerPayment[]>([]);
  const [bottleLedger, setBottleLedger] = useState<CustomerBottleTransaction[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [successNotification, setSuccessNotification] = useState<string | null>(null);

  const loadData = async () => {
    try {
      const [custList, routeList] = await Promise.all([
        CustomerService.getAll(undefined, selectedRouteId !== 'ALL' ? selectedRouteId : undefined),
        RouteService.getAll()
      ]);
      setCustomers(custList);
      setRoutes(routeList);
    } catch (err) {
      console.error('Failed to load customers', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, [selectedRouteId]);

  const openAddModal = () => {
    setEditingCustomer(null);
    setIsModalOpen(true);
  };

  const openEditModal = (cust: Customer) => {
    setEditingCustomer(cust);
    setIsModalOpen(true);
  };

  const openPaymentModal = (cust: Customer) => {
    setPaymentCustomer(cust);
    setIsPaymentModalOpen(true);
  };

  const handlePaymentRecorded = async (payment: CustomerPayment) => {
    setSuccessNotification(`Payment of ${formatMoney(payment.amount)} recorded! Receipt: ${payment.receiptNumber}`);
    setActiveReceiptPayment(payment);
    setIsReceiptModalOpen(true);
    await loadData();

    if (historyCustomer && historyCustomer.id === payment.customerId) {
      try {
        const payments = await CustomerService.getPayments(historyCustomer.id);
        setCustomerPayments(payments);
      } catch (err) {}
    }
  };

  const openHistory = async (cust: Customer, defaultTab: 'ORDERS' | 'PAYMENTS' | 'BOTTLES' = 'ORDERS') => {
    setHistoryCustomer(cust);
    setHistoryTab(defaultTab);
    setLoadingHistory(true);
    try {
      const [orders, payments, bottles] = await Promise.all([
        CustomerService.getOrderHistory(cust.id),
        CustomerService.getPayments(cust.id),
        BottleService.getCustomerLedger(cust.id).catch(() => ({ emptyBottleBalance: cust.emptyBottleBalance || 0, transactions: [] }))
      ]);
      setCustomerOrders(orders);
      setCustomerPayments(payments);
      setBottleLedger(bottles.transactions || []);
    } catch (err) {
      console.error('Failed to load customer history', err);
    } finally {
      setLoadingHistory(false);
    }
  };

  const handleVoidPayment = async (paymentId: string) => {
    if (!window.confirm('Void this payment receipt? The money on it is undone (the shop owes it again, or it comes off the shop\'s credit if its bill was cancelled).')) {
      return;
    }

    try {
      const out = await CustomerService.deletePayment(paymentId);
      setSuccessNotification(out?.message || 'Payment receipt voided.');
      if (historyCustomer) {
        const payments = await CustomerService.getPayments(historyCustomer.id);
        setCustomerPayments(payments);
      }
      await loadData();
    } catch (err: any) {
      alert(err.response?.data?.error || err.message || 'Failed to void payment.');
    }
  };

  const totalOutstandingAll = customers.reduce((sum, c) => sum + (c.outstandingBalance || 0), 0);
  const customersWithDebt = customers.filter(c => (c.outstandingBalance || 0) > 0);

  const filteredCustomers = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return customers;

    const getRank = (c: Customer): number => {
      const name = (c.name || '').toLowerCase();
      const code = (c.code || '').toLowerCase();
      const phone = (c.phone || '').toLowerCase();
      const company = (c.companyName || '').toLowerCase();
      const address = (c.deliveryAddress || '').toLowerCase();
      const city = (c.city || '').toLowerCase();
      const routeName = (c.route?.name || '').toLowerCase();
      const routeCode = (c.route?.code || '').toLowerCase();

      if (name === q || code === q || phone === q) return 0;
      if (name.startsWith(q) || code.startsWith(q) || phone.startsWith(q)) return 1;
      if (
        name.split(/\s+/).some(w => w.startsWith(q)) ||
        company.startsWith(q)
      ) {
        return 2;
      }
      if (
        name.includes(q) ||
        code.includes(q) ||
        phone.includes(q) ||
        company.includes(q) ||
        address.includes(q) ||
        city.includes(q) ||
        routeName.includes(q) ||
        routeCode.includes(q)
      ) {
        return 3;
      }
      return 99;
    };

    return customers
      .map(c => ({ c, rank: getRank(c) }))
      .filter(item => item.rank < 99)
      .sort((a, b) => a.rank - b.rank || a.c.name.localeCompare(b.c.name))
      .map(item => item.c);
  }, [customers, search]);

  return (
    <div className="p-4 sm:p-6 lg:p-8 max-w-7xl mx-auto space-y-4 sm:space-y-6 overflow-y-auto h-full pb-24 md:pb-8">
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 sm:gap-4 border-b border-slate-200/80 pb-4 sm:pb-6">
        <div>
          <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-blue-600 mb-1">
            <Building2 className="w-4 h-4" />
            <span>Shops & Balances</span>
          </div>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-[#1D1D1F]">
            Customers
          </h1>
          <p className="text-slate-500 text-xs sm:text-sm mt-0.5 sm:mt-1">
            Manage store credit, collect customer balances, and issue official settlement receipts.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="bg-white px-3.5 py-2 rounded-2xl border border-slate-200/80 shadow-2xs flex items-center gap-2">
            <span className="text-xs font-semibold text-slate-500 whitespace-nowrap">Total Owed by Shops:</span>
            <span className="text-sm font-bold font-mono text-amber-600">
              {formatMoney(totalOutstandingAll)}
            </span>
            <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-amber-50 text-amber-700 border border-amber-200/60 whitespace-nowrap">
              {customersWithDebt.length} {customersWithDebt.length === 1 ? 'shop' : 'shops'}
            </span>
          </div>

          <button
            onClick={() => setIsCsvModalOpen(true)}
            className="inline-flex items-center justify-center gap-2 px-3.5 py-2.5 bg-white hover:bg-slate-50 border border-slate-200 text-slate-800 font-semibold rounded-2xl shadow-2xs transition text-xs shrink-0 cursor-pointer"
          >
            <FileSpreadsheet className="w-4 h-4 text-blue-600" />
            Bulk Import CSV
          </button>

          <button
            onClick={openAddModal}
            className="inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-[#0071E3] hover:bg-blue-600 active:scale-[0.98] text-white font-semibold rounded-2xl shadow-sm transition text-xs shrink-0"
          >
            <Plus className="w-4 h-4 stroke-[2.5]" />
            Add Shop
          </button>
        </div>
      </div>

      {/* Success Notification Banner */}
      {successNotification && (
        <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-2xl flex items-center justify-between text-emerald-800 text-xs sm:text-sm font-medium animate-fadeIn">
          <div className="flex items-center gap-2.5">
            <CheckCircle2 className="w-4.5 h-4.5 text-emerald-600 shrink-0" />
            <span>{successNotification}</span>
          </div>
          <button
            onClick={() => setSuccessNotification(null)}
            className="text-emerald-700 hover:text-emerald-900 p-1"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Search & Route Filter Bar */}
      <div className="bg-white p-3.5 sm:p-4 rounded-2xl sm:rounded-3xl border border-slate-200/80 shadow-2xs flex flex-col sm:flex-row items-stretch sm:items-center gap-3 sm:gap-4">
        <div className="relative w-full sm:w-80 md:w-96 shrink-0">
          <Search className="w-4 h-4 absolute left-3.5 top-3 text-slate-500" />
          <input
            type="text"
            placeholder="Search by client name, code, phone, shop..."
            value={search}
            onChange={e => setSearch(e.target.value)}
            className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-10 pr-8 py-2.5 text-xs focus:outline-none focus:ring-2 focus:ring-[#0071E3] font-medium"
          />
          {search && (
            <button
              type="button"
              onClick={() => setSearch('')}
              className="absolute right-2.5 top-2.5 p-0.5 text-slate-500 hover:text-slate-700 rounded-md cursor-pointer"
              title="Clear search"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 w-full min-w-0 flex-1 overflow-x-auto pb-1 sm:pb-0">
          <button
            onClick={() => setSelectedRouteId('ALL')}
            className={`px-3 py-1.5 rounded-xl text-xs font-bold transition whitespace-nowrap ${
              selectedRouteId === 'ALL'
                ? 'bg-blue-600 text-white shadow-sm'
                : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
            }`}
          >
            All Routes ({customers.length})
          </button>
          {routes.map(r => (
            <button
              key={r.id}
              onClick={() => setSelectedRouteId(r.id)}
              className={`px-3 py-1.5 rounded-xl text-xs font-bold transition whitespace-nowrap ${
                selectedRouteId === r.id
                  ? 'bg-blue-600 text-white shadow-sm'
                  : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
              }`}
            >
              {r.code}
            </button>
          ))}
        </div>
      </div>

      {/* Customer Cards Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 sm:gap-6">
        {filteredCustomers.map((c) => {
          const hasDebt = (c.outstandingBalance || 0) > 0;
          return (
            <div
              key={c.id}
              className={`bg-white border rounded-3xl p-6 shadow-2xs hover:shadow-sm transition flex flex-col justify-between ${
                hasDebt ? 'border-amber-200/90' : 'border-slate-200/80'
              }`}
            >
              <div>
                <div className="flex items-start justify-between mb-3 gap-2 flex-wrap">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-mono font-bold text-slate-500 px-2.5 py-0.5 bg-slate-100 rounded-lg">
                      {c.code}
                    </span>
                    <CreditRiskBadge creditRisk={c.creditRisk} compact />
                  </div>
                  {(c.pricingTier !== 'STANDARD' || (c.discountPercentage || 0) > 0) && (
                  <span
                    className={`text-xs font-bold px-2.5 py-0.5 rounded-full ${
                      c.pricingTier === 'VIP'
                        ? 'bg-purple-50 text-purple-700 border border-purple-200'
                        : c.pricingTier === 'WHOLESALE'
                        ? 'bg-blue-50 text-blue-700 border border-blue-200'
                        : 'bg-slate-100 text-slate-700'
                    }`}
                  >
                    {c.pricingTier === 'VIP' ? 'VIP' : c.pricingTier === 'WHOLESALE' ? 'Wholesale' : 'Standard'} ({c.discountPercentage}% off)
                  </span>
                  )}
                </div>

                <h3 className="text-lg font-bold text-slate-900 leading-snug">{c.name}</h3>
                {c.companyName && (
                  <p className="text-xs text-slate-500 font-medium flex items-center gap-1.5 mt-1">
                    <Building2 className="w-3.5 h-3.5 text-slate-500" /> {c.companyName}
                  </p>
                )}

                {c.route && (
                  <div className="mt-2 inline-flex items-center gap-1 text-xs font-bold px-2.5 py-0.5 bg-blue-50 text-blue-700 rounded-lg">
                    <Compass className="w-3 h-3" />
                    <span>{c.route.name}</span>
                  </div>
                )}

                <div className="mt-4 space-y-2 text-xs text-slate-600">
                  <p className="flex items-center gap-2">
                    <Phone className="w-3.5 h-3.5 text-slate-500" />
                    <span className="font-mono">{c.phone}</span>
                  </p>
                  <p className="flex items-start gap-2">
                    <MapPin className={`w-3.5 h-3.5 mt-0.5 shrink-0 ${c.latitude != null ? 'text-blue-600' : 'text-slate-500'}`} />
                    <span className="line-clamp-2">
                      {c.deliveryAddress}, {c.city}
                      {c.latitude != null && (
                        <span className="ml-1.5 inline-flex items-center text-xs font-bold text-blue-600 bg-blue-50 px-1.5 py-0.2 rounded-md border border-blue-200/50">
                          On map
                        </span>
                      )}
                    </span>
                  </p>
                </div>
              </div>

              {/* Card Footer with Balance Due & Quick Actions */}
              <div className="border-t border-slate-100 mt-6 pt-4 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="text-xs uppercase font-bold text-slate-500 block tracking-wider whitespace-nowrap">
                    Owes
                  </span>
                  <span
                    className={`text-base font-bold font-mono ${
                      hasDebt ? 'text-amber-600' : 'text-slate-900'
                    }`}
                  >
                    {formatMoney(c.outstandingBalance || 0)}
                  </span>
                  {(c.emptyBottleBalance || 0) > 0 && (
                    <span className="mt-1 inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-cyan-50 border border-cyan-200/80 text-cyan-800 text-xs font-bold">
                      🍾 {c.emptyBottleBalance} Bottles Owed
                    </span>
                  )}
                  {(c.returnCreditBalance || 0) > 0 && (
                    <span className="mt-1 block w-fit px-2 py-0.5 rounded-lg bg-violet-50 border border-violet-200/80 text-violet-800 text-xs font-bold" title="Comes off their next bill">
                      Credit {formatMoney(c.returnCreditBalance || 0)}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    onClick={() => openPaymentModal(c)}
                    className={`px-3 py-1.5 rounded-xl text-xs font-bold flex items-center gap-1.5 transition active:scale-[0.98] ${
                      hasDebt
                        ? 'bg-emerald-600 hover:bg-emerald-700 text-white shadow-2xs'
                        : 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100 border border-emerald-200/80'
                    }`}
                    title="Record Credit Payment / Settlement"
                  >
                    <Wallet className="w-3.5 h-3.5" />
                    <span className="whitespace-nowrap">Receive Payment</span>
                  </button>

                  <button
                    onClick={() => openHistory(c, 'ORDERS')}
                    className="px-2.5 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-xs font-semibold flex items-center gap-1 transition"
                    title="View History (Bills & Receipts)"
                  >
                    <Receipt className="w-3.5 h-3.5" />
                    <span>History</span>
                  </button>

                  <button
                    onClick={() => openEditModal(c)}
                    className="p-1.5 text-slate-500 hover:text-slate-700 rounded-xl hover:bg-slate-100 transition"
                    title="Edit Client"
                  >
                    <Edit3 className="w-4 h-4" />
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* History Drawer Modal (Bills & Payment Receipts) */}
      {historyCustomer && (
        <div className="fixed inset-0 z-50 bg-black/40 backdrop-blur-xs flex items-center justify-end animate-fadeIn">
          <div className="bg-white h-full w-full max-w-xl p-5 sm:p-7 overflow-y-auto space-y-4 shadow-2xl flex flex-col justify-between">
            <div>
              {/* Drawer Top Header */}
              <div className="flex items-start justify-between border-b border-slate-100 pb-4">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-mono font-bold text-slate-500 px-2 py-0.5 bg-slate-100 rounded-md">
                      {historyCustomer.code}
                    </span>
                    <h2 className="text-xl font-bold text-slate-900">{historyCustomer.name}</h2>
                  </div>
                  <p className="text-xs text-slate-500 mt-1">
                    {historyCustomer.deliveryAddress}, {historyCustomer.city}
                  </p>
                  <div className="mt-2.5 flex items-center gap-2">
                    <span className="text-xs text-slate-500 font-medium">Outstanding Debt:</span>
                    <span
                      className={`text-sm font-mono font-bold px-2.5 py-0.5 rounded-lg ${
                        (historyCustomer.outstandingBalance || 0) > 0
                          ? 'bg-amber-50 text-amber-700 border border-amber-200/60'
                          : 'bg-emerald-50 text-emerald-700'
                      }`}
                    >
                      {formatMoney(historyCustomer.outstandingBalance || 0)}
                    </span>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    onClick={() => openPaymentModal(historyCustomer)}
                    className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold flex items-center gap-1.5 shadow-xs transition"
                  >
                    <Wallet className="w-3.5 h-3.5" />
                    <span>Pay</span>
                  </button>
                  <button
                    onClick={() => setHistoryCustomer(null)}
                    className="p-2 text-slate-500 hover:text-slate-600 rounded-xl hover:bg-slate-100 transition"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>
              </div>

              {/* Credit Risk & Aging Breakdown Card */}
              {historyCustomer.creditRisk && (
                <div className="mt-4">
                  <CustomerAgingCard creditRisk={historyCustomer.creditRisk} currency={formatMoney(0).split(/\s|\u00A0/)[0]} />
                </div>
              )}

              {/* Tab Selector */}
              <div className="mt-4 flex items-center gap-2 border-b border-slate-100 pb-3">
                <button
                  type="button"
                  onClick={() => setHistoryTab('ORDERS')}
                  className={`px-4 py-2 rounded-xl text-xs font-bold flex items-center gap-2 transition ${
                    historyTab === 'ORDERS'
                      ? 'bg-blue-600 text-white shadow-xs'
                      : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                  }`}
                >
                  <ShoppingBag className="w-3.5 h-3.5" />
                  <span>Sales Bills ({customerOrders.length})</span>
                </button>

                <button
                  type="button"
                  onClick={() => setHistoryTab('PAYMENTS')}
                  className={`px-4 py-2 rounded-xl text-xs font-bold flex items-center gap-2 transition ${
                    historyTab === 'PAYMENTS'
                      ? 'bg-emerald-600 text-white shadow-xs'
                      : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                  }`}
                >
                  <Receipt className="w-3.5 h-3.5" />
                  <span>Receipts ({customerPayments.length})</span>
                </button>

                <button
                  type="button"
                  onClick={() => setHistoryTab('BOTTLES')}
                  className={`px-4 py-2 rounded-xl text-xs font-bold flex items-center gap-2 transition ${
                    historyTab === 'BOTTLES'
                      ? 'bg-cyan-600 text-white shadow-xs'
                      : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                  }`}
                >
                  <span>🍾</span>
                  <span>Bottles ({historyCustomer.emptyBottleBalance || 0})</span>
                </button>
              </div>

              {/* Tab Content */}
              <div className="py-4">
                {loadingHistory ? (
                  <LoadingBlock text="Loading history records..." className="py-12" />
                ) : historyTab === 'BOTTLES' ? (
                  <div className="space-y-3">
                    <div className="p-3.5 rounded-2xl bg-cyan-50/70 border border-cyan-200 flex items-center justify-between">
                      <div>
                        <span className="text-xs font-bold uppercase tracking-wider text-cyan-800 block">
                          Current Empty Bottle Balance
                        </span>
                        <span className="text-lg font-extrabold font-mono text-cyan-950">
                          {historyCustomer.emptyBottleBalance || 0} Bottles Owed
                        </span>
                      </div>
                      {(historyCustomer.emptyBottleBalance || 0) > 0 && (
                        <button
                          type="button"
                          onClick={async () => {
                            const qtyStr = window.prompt('Enter number of good empty bottles returned by customer:', String(historyCustomer.emptyBottleBalance || 1));
                            const qty = parseInt(qtyStr || '0', 10);
                            if (qty > 0) {
                              await BottleService.adjustCustomerBottles(historyCustomer.id, {
                                adjustmentType: 'RETURN_GOOD',
                                quantity: qty,
                                notes: 'Manual bottle return settlement in Customers drawer'
                              });
                              const updatedLedger = await BottleService.getCustomerLedger(historyCustomer.id);
                              setBottleLedger(updatedLedger.transactions || []);
                              setHistoryCustomer({ ...historyCustomer, emptyBottleBalance: updatedLedger.emptyBottleBalance });
                              await loadData();
                            }
                          }}
                          className="px-3 py-1.5 rounded-xl bg-cyan-600 hover:bg-cyan-700 text-white text-xs font-bold transition shadow-2xs"
                        >
                          + Record Return
                        </button>
                      )}
                    </div>

                    {bottleLedger.length === 0 ? (
                      <div className="py-10 text-center text-xs text-slate-500">
                        No empty bottle transactions recorded yet.
                      </div>
                    ) : (
                      <div className="space-y-2">
                        {bottleLedger.map(bt => (
                          <div key={bt.id} className="p-3 rounded-2xl border border-slate-200/80 bg-slate-50/60 flex items-center justify-between text-xs">
                            <div>
                              <div className="flex items-center gap-2 font-bold text-slate-800">
                                <span>{bt.order?.orderNumber || bt.type}</span>
                                {bt.totalFeeCharged > 0 && (
                                  <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-xs font-mono">
                                    Fee: {formatMoney(bt.totalFeeCharged)}
                                  </span>
                                )}
                              </div>
                              <p className="text-xs text-slate-500 mt-0.5">
                                {new Date(bt.createdAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })} • Fulls: {bt.deliveredFulls} | Good: {bt.returnedGood} | Damaged: {bt.damagedBottles} | Missing: {bt.missingCharged + bt.missingRetained}
                              </p>
                            </div>
                            <div className="text-right">
                              <span className="text-xs text-slate-500 block">Balance</span>
                              <span className="font-mono font-bold text-cyan-800">{bt.balanceAfter} btls</span>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ) : historyTab === 'ORDERS' ? (
                  /* Orders Tab */
                  customerOrders.length === 0 ? (
                    <div className="py-12 text-center text-xs text-slate-500">
                      No sales orders logged for this client yet.
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      {customerOrders.map((order) => (
                        <div
                          key={order.id}
                          className="p-3.5 rounded-2xl border border-slate-200/80 bg-slate-50/60 hover:bg-slate-100/70 transition flex items-center justify-between"
                        >
                          <div>
                            <div className="flex items-center gap-2">
                              <p className="font-mono font-bold text-xs text-slate-900">{order.orderNumber}</p>
                              {order.paperBillNumber && (
                                <span className="text-xs text-blue-700 bg-blue-50 border border-blue-200/60 px-1.5 py-0.5 rounded font-mono font-semibold">
                                  Slip: {order.paperBillNumber}
                                </span>
                              )}
                            </div>
                            <p className="text-xs text-slate-500 mt-0.5">
                              {new Date(order.createdAt).toLocaleDateString('en-GB', {
                                month: 'short',
                                day: 'numeric',
                                year: 'numeric'
                              })}
                              {order.lorry ? ` • Lorry ${order.lorry.vehicleNumber}` : ' • Warehouse Direct'}
                            </p>
                          </div>

                          <div className="text-right">
                            <p className={`font-bold text-xs text-slate-900 font-mono ${order.status === 'CANCELLED' ? 'line-through opacity-60' : ''}`}>
                              {formatMoney(order.netTotal)}
                            </p>
                            <div className="flex items-center justify-end gap-1.5 mt-0.5">
                              {order.status === 'CANCELLED' && (
                                <span className="text-xs font-bold px-2 py-0.5 rounded-full inline-block bg-rose-100 text-rose-700">CANCELLED</span>
                              )}
                              {order.status !== 'CANCELLED' && order.paymentStatus !== 'PAID' && (order.balanceAmount !== undefined ? order.balanceAmount : (order.netTotal - (order.paidAmount || 0))) > 0 && (
                                <span className="text-xs font-mono font-bold text-rose-600 bg-rose-50 px-1.5 py-0.5 rounded">
                                  Due: {formatMoney(order.balanceAmount !== undefined ? order.balanceAmount : Math.max(0, order.netTotal - (order.paidAmount || 0)))}
                                </span>
                              )}
                              {order.status !== 'CANCELLED' && <span
                                className={`text-xs font-bold px-2 py-0.5 rounded-full inline-block ${
                                  order.paymentStatus === 'PAID'
                                    ? 'bg-emerald-50 text-emerald-700'
                                    : order.paymentStatus === 'PARTIAL'
                                    ? 'bg-amber-50 text-amber-700'
                                    : 'bg-rose-50 text-rose-700'
                                }`}
                              >
                                {order.paymentStatus}
                              </span>}
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )
                ) : (
                  /* Payments Tab */
                  customerPayments.length === 0 ? (
                    <div className="py-12 text-center space-y-2">
                      <p className="text-xs text-slate-500">No payment receipts recorded for this client yet.</p>
                      <button
                        onClick={() => openPaymentModal(historyCustomer)}
                        className="px-3.5 py-2 bg-emerald-50 text-emerald-700 font-bold text-xs rounded-xl hover:bg-emerald-100 transition inline-flex items-center gap-1.5"
                      >
                        <Wallet className="w-3.5 h-3.5" />
                        <span>Record First Payment</span>
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-2.5">
                      {customerPayments.map((p) => (
                        <div
                          key={p.id}
                          className="p-3.5 rounded-2xl border border-slate-200/80 bg-emerald-50/30 hover:bg-emerald-50/60 transition flex items-center justify-between"
                        >
                          <div>
                            <div className="flex items-center gap-2">
                              <span className="font-mono font-bold text-xs text-emerald-800">
                                {p.receiptNumber}
                              </span>
                              <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-white border border-slate-200 text-slate-700 font-mono">
                                {p.paymentMethod}
                              </span>
                            </div>

                            <p className="text-xs text-slate-500 mt-1">
                              {new Date(p.createdAt).toLocaleDateString('en-GB', {
                                month: 'short',
                                day: 'numeric',
                                year: 'numeric'
                              })}
                              {p.collectedBy ? ` • By ${p.collectedBy}` : ''}
                            </p>

                            {p.chequeNumber && (
                              <p className="text-xs font-mono text-blue-700 mt-0.5">
                                Cheque: {p.chequeNumber} {p.bankName ? `(${p.bankName})` : ''}
                              </p>
                            )}
                            {p.reference && (
                              <p className="text-xs font-mono text-purple-700 mt-0.5">
                                Ref: {p.reference}
                              </p>
                            )}
                          </div>

                          <div className="text-right flex items-center gap-2">
                            <div>
                              <p className="font-extrabold text-sm text-emerald-600 font-mono">
                                + {formatMoney(p.amount)}
                              </p>
                              <span className="text-xs text-slate-500 font-medium">Settled</span>
                            </div>

                            <div className="flex items-center gap-1 pl-2">
                              <button
                                onClick={() => {
                                  setActiveReceiptPayment(p);
                                  setIsReceiptModalOpen(true);
                                }}
                                className="p-1.5 text-slate-500 hover:text-blue-600 rounded-lg hover:bg-white transition"
                                title="Print Receipt Voucher"
                              >
                                <Printer className="w-3.5 h-3.5" />
                              </button>
                              <button
                                onClick={() => handleVoidPayment(p.id)}
                                className="p-1.5 text-slate-500 hover:text-rose-600 rounded-lg hover:bg-white transition"
                                title="Void / Cancel Payment"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>
                        </div>
                      ))}
                    </div>
                  )
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Customer Add/Edit Modal */}
      <CustomerModal
        isOpen={isModalOpen}
        customer={editingCustomer}
        onClose={() => setIsModalOpen(false)}
        onSaved={loadData}
      />

      {/* Customer Credit Payment Modal */}
      <CustomerPaymentModal
        isOpen={isPaymentModalOpen}
        customer={paymentCustomer}
        onClose={() => setIsPaymentModalOpen(false)}
        onPaymentRecorded={handlePaymentRecorded}
      />

      {/* Customer Printable Receipt Voucher Modal */}
      <CustomerReceiptModal
        isOpen={isReceiptModalOpen}
        payment={activeReceiptPayment}
        customer={paymentCustomer || historyCustomer}
        onClose={() => setIsReceiptModalOpen(false)}
      />

      {/* Bulk Customer CSV Import Modal */}
      <CsvCustomerImportModal
        isOpen={isCsvModalOpen}
        onClose={() => setIsCsvModalOpen(false)}
        onImportSuccess={loadData}
      />
    </div>
  );
};
