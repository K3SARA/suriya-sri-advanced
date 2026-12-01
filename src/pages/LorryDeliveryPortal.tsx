import React, { useState, useEffect, useMemo } from 'react';
import {
  Truck,
  Search,
  LogOut,
  ChevronRight,
  ArrowLeft,
  CheckCircle2,
  Receipt,
  Phone,
  MapPin,
  PackageCheck,
  Eye,
  EyeOff,
  Loader2,
  AlertCircle
} from 'lucide-react';
import { Customer, PreOrder, Order, User } from '../types';
import { CustomerService, PreOrderService, OrderService } from '../services/api';
import { useCurrency } from '../context/CurrencyContext';
import { InvoiceModal } from '../components/InvoiceModal';

interface LorryDeliveryPortalProps {
  user: User;
  onLogout: () => void;
}

export const LorryDeliveryPortal: React.FC<LorryDeliveryPortalProps> = ({ user, onLogout }) => {
  const { formatMoney } = useCurrency();

  const [customers, setCustomers] = useState<Customer[]>([]);
  const [preOrders, setPreOrders] = useState<PreOrder[]>([]);
  const [loading, setLoading] = useState<boolean>(true);

  // Page 2: Customer Search
  const [customerSearch, setCustomerSearch] = useState<string>('');
  const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(null);

  // Page 3: Pre-Ordered Bills for Selected Customer
  const [showDelivered, setShowDelivered] = useState<boolean>(false);
  const [selectedBillId, setSelectedBillId] = useState<string | null>(null);
  const [paymentMethod, setPaymentMethod] = useState<'CASH' | 'CREDIT'>('CASH');
  const [submittingId, setSubmittingId] = useState<string | null>(null);

  // Page 4: Generated Bill Modal
  const [generatedOrder, setGeneratedOrder] = useState<Order | null>(null);
  const [toast, setToast] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const showToast = (type: 'success' | 'error', text: string) => {
    setToast({ type, text });
    setTimeout(() => setToast(null), 4000);
  };

  const loadData = async () => {
    try {
      setLoading(true);
      const [custs, pos] = await Promise.all([
        CustomerService.getAll(),
        PreOrderService.getAll()
      ]);
      setCustomers(custs);
      setPreOrders(pos);
    } catch (err: any) {
      showToast('error', err.message || 'Failed to load lorry delivery data.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, []);

  // Count active (not yet delivered) pre-orders per customer (prioritizing this lorry's LOADED or PENDING pre-orders)
  const activeCountByCustomer = useMemo(() => {
    const map = new Map<string, number>();
    preOrders.forEach(po => {
      if (po.status === 'LOADED' || po.status === 'PENDING') {
        if (!user.lorryId || !po.lorryId || po.lorryId === user.lorryId) {
          map.set(po.customerId, (map.get(po.customerId) || 0) + 1);
        }
      }
    });
    return map;
  }, [preOrders, user.lorryId]);

  // Filtered & sorted customers (customers with pre-orders first)
  const filteredCustomers = useMemo(() => {
    const q = customerSearch.trim().toLowerCase();
    return customers
      .filter(c => {
        if (!q) return true;
        return (
          c.name.toLowerCase().includes(q) ||
          (c.code || '').toLowerCase().includes(q) ||
          (c.phone || '').toLowerCase().includes(q) ||
          (c.city || '').toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        const countA = activeCountByCustomer.get(a.id) || 0;
        const countB = activeCountByCustomer.get(b.id) || 0;
        if (countA !== countB) return countB - countA;
        return a.name.localeCompare(b.name);
      });
  }, [customers, customerSearch, activeCountByCustomer]);

  // Bills for the selected customer
  const customerBills = useMemo(() => {
    if (!selectedCustomer) return { pending: [], delivered: [] };
    const allForCust = preOrders.filter(po => po.customerId === selectedCustomer.id);
    const pending = allForCust.filter(po =>
      (po.status === 'LOADED' || po.status === 'PENDING') &&
      (!user.lorryId || !po.lorryId || po.lorryId === user.lorryId)
    );
    const delivered = allForCust.filter(po => po.status === 'FULFILLED');
    return { pending, delivered };
  }, [selectedCustomer, preOrders, user.lorryId]);

  const visibleBills = showDelivered
    ? [...customerBills.pending, ...customerBills.delivered]
    : customerBills.pending;

  const handleSelectCustomer = (cust: Customer) => {
    setSelectedCustomer(cust);
    setSelectedBillId(null);
    setShowDelivered(false);
    setPaymentMethod('CASH');
  };

  const handleMarkDelivered = async (po: PreOrder) => {
    try {
      setSubmittingId(po.id);
      const res = await PreOrderService.confirm(po.id, {
        items: po.items.map(it => ({ productId: it.productId, deliveredQty: it.quantity })),
        paymentMethod,
        confirmedBy: `Lorry ${user.username}`
      });

      showToast('success', `Delivered! Bill ${res.order?.orderNumber || ''} generated.`);
      setSelectedBillId(null);
      await loadData();

      if (res.order?.id) {
        try {
          const fullOrder = await OrderService.getById(res.order.id);
          setGeneratedOrder(fullOrder);
        } catch {
          setGeneratedOrder(res.order);
        }
      }
    } catch (err: any) {
      showToast('error', err.response?.data?.error || err.message || 'Failed to mark delivered.');
    } finally {
      setSubmittingId(null);
    }
  };

  const handleViewExistingBill = async (po: PreOrder) => {
    if (!po.fulfilledOrderId) return;
    try {
      const fullOrder = await OrderService.getById(po.fulfilledOrderId);
      setGeneratedOrder(fullOrder);
    } catch {
      showToast('error', 'Could not open generated bill.');
    }
  };

  return (
    <div className="min-h-screen bg-[#F4F6FA] flex flex-col">
      {/* Toast Notification */}
      {toast && (
        <div
          className={`fixed bottom-5 right-5 z-50 px-4 py-3 rounded-2xl shadow-xl border flex items-center gap-2 text-xs font-semibold ${
            toast.type === 'success'
              ? 'bg-emerald-950 text-emerald-50 border-emerald-700/50'
              : 'bg-rose-950 text-rose-50 border-rose-700/50'
          }`}
        >
          {toast.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          ) : (
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
          )}
          <span>{toast.text}</span>
        </div>
      )}

      {/* Clean Top App Bar */}
      <header className="bg-white border-b border-slate-200/80 px-4 sm:px-6 py-3 flex items-center justify-between sticky top-0 z-20">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-white p-1 border border-slate-200 flex items-center justify-center shrink-0">
            <img src="/pepsi-logo.png" alt="Suriya Sri Holdings" className="w-full h-full object-contain" />
          </div>
          <div>
            <div className="text-sm font-extrabold text-slate-900 leading-tight">Suriya Sri Holdings</div>
            <div className="flex items-center gap-1.5 text-[11px] font-semibold text-blue-700">
              <Truck className="w-3 h-3" />
              <span>Lorry: {user.username} ({user.fullName})</span>
            </div>
          </div>
        </div>

        <button
          type="button"
          onClick={onLogout}
          className="px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold flex items-center gap-1.5 transition cursor-pointer"
        >
          <LogOut className="w-3.5 h-3.5" />
          <span>Logout</span>
        </button>
      </header>

      {/* Main Content */}
      <main className="flex-1 max-w-3xl w-full mx-auto px-4 sm:px-6 py-6">
        {loading ? (
          <div className="py-20 text-center text-slate-400 text-sm flex flex-col items-center gap-2">
            <Loader2 className="w-6 h-6 animate-spin text-blue-600" />
            <span>Loading lorry deliveries...</span>
          </div>
        ) : !selectedCustomer ? (
          /* ============================================================
             PAGE 2: CHOOSE CUSTOMER BY SEARCHING
             ============================================================ */
          <div className="space-y-5">
            <div>
              <h1 className="text-xl font-bold text-slate-900">Choose Customer</h1>
              <p className="text-xs text-slate-500 mt-0.5">
                Search and tap a customer to view their pre-ordered bills.
              </p>
            </div>

            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-4 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={customerSearch}
                onChange={e => setCustomerSearch(e.target.value)}
                placeholder="Search customer name, code, phone, or city..."
                autoFocus
                className="w-full bg-white border border-slate-200 rounded-2xl pl-11 pr-10 py-3.5 text-sm font-medium text-slate-900 shadow-2xs focus:outline-none focus:ring-2 focus:ring-blue-600"
              />
              {customerSearch && (
                <button
                  type="button"
                  onClick={() => setCustomerSearch('')}
                  className="absolute right-3.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 text-xs font-bold cursor-pointer"
                >
                  ✕
                </button>
              )}
            </div>

            <div className="space-y-2.5">
              {filteredCustomers.length === 0 ? (
                <div className="bg-white rounded-2xl border border-slate-200/80 p-10 text-center text-xs text-slate-400">
                  No customers found matching &ldquo;{customerSearch}&rdquo;.
                </div>
              ) : (
                filteredCustomers.slice(0, 60).map(cust => {
                  const pendingCount = activeCountByCustomer.get(cust.id) || 0;
                  return (
                    <button
                      key={cust.id}
                      type="button"
                      onClick={() => handleSelectCustomer(cust)}
                      className="w-full bg-white hover:bg-slate-50/80 active:scale-[0.99] border border-slate-200/80 rounded-2xl p-4 flex items-center justify-between gap-3 text-left shadow-2xs transition cursor-pointer"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="font-bold text-sm text-slate-900 truncate">{cust.name}</span>
                          <span className="text-[10px] font-mono text-slate-400">{cust.code}</span>
                        </div>
                        <div className="flex items-center gap-3 text-[11px] text-slate-500 mt-1">
                          {cust.phone && cust.phone !== '-' && (
                            <span className="flex items-center gap-1">
                              <Phone className="w-3 h-3" /> {cust.phone}
                            </span>
                          )}
                          <span className="flex items-center gap-1 truncate">
                            <MapPin className="w-3 h-3 shrink-0" /> {cust.city || cust.deliveryAddress}
                          </span>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        {pendingCount > 0 && (
                          <span className="px-2.5 py-1 rounded-full bg-blue-50 text-blue-700 border border-blue-200/80 text-[11px] font-bold">
                            {pendingCount} Pre-Order{pendingCount > 1 ? 's' : ''}
                          </span>
                        )}
                        <ChevronRight className="w-4 h-4 text-slate-400" />
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        ) : (
          /* ============================================================
             PAGE 3: PRE-ORDERED BILLS FOR SELECTED CUSTOMER & DELIVER
             ============================================================ */
          <div className="space-y-5">
            <div className="flex items-center justify-between gap-3">
              <button
                type="button"
                onClick={() => setSelectedCustomer(null)}
                className="px-3.5 py-2 rounded-xl bg-white hover:bg-slate-50 border border-slate-200 text-xs font-bold text-slate-700 flex items-center gap-1.5 shadow-2xs transition cursor-pointer"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>Change Customer</span>
              </button>

              <button
                type="button"
                onClick={() => setShowDelivered(prev => !prev)}
                className={`px-3.5 py-2 rounded-xl border text-xs font-bold flex items-center gap-1.5 transition cursor-pointer ${
                  showDelivered
                    ? 'bg-slate-900 text-white border-slate-900'
                    : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                }`}
              >
                {showDelivered ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
                <span>
                  {showDelivered ? 'Hide Delivered' : `Show Delivered (${customerBills.delivered.length})`}
                </span>
              </button>
            </div>

            {/* Customer Card */}
            <div className="bg-white rounded-2xl border border-slate-200/80 p-4 shadow-2xs">
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="text-base font-bold text-slate-900">{selectedCustomer.name}</h2>
                  <p className="text-xs text-slate-500 mt-0.5">
                    {selectedCustomer.deliveryAddress || selectedCustomer.city}
                    {selectedCustomer.phone && selectedCustomer.phone !== '-' ? ` • ${selectedCustomer.phone}` : ''}
                  </p>
                </div>
                <span className="text-xs font-mono font-bold text-slate-400">{selectedCustomer.code}</span>
              </div>
            </div>

            {/* Pre-Ordered Bills List */}
            {visibleBills.length === 0 ? (
              <div className="bg-white rounded-2xl border border-slate-200/80 p-12 text-center space-y-2">
                <PackageCheck className="w-8 h-8 text-slate-300 mx-auto" />
                <p className="text-sm font-semibold text-slate-700">No pending pre-ordered bills</p>
                <p className="text-xs text-slate-400">
                  {customerBills.delivered.length > 0
                    ? 'All pre-orders for this customer are delivered. Toggle "Show Delivered" above to view them.'
                    : 'This customer has no pre-orders scheduled for delivery.'}
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {visibleBills.map(po => {
                  const isDelivered = po.status === 'FULFILLED';
                  const isSelected = selectedBillId === po.id;
                  const netValue = Math.max(
                    0,
                    po.items.reduce((s, i) => s + i.lineTotal, 0) - (po.discountAmount || 0)
                  );

                  return (
                    <div
                      key={po.id}
                      className={`bg-white rounded-2xl border transition overflow-hidden shadow-2xs ${
                        isDelivered
                          ? 'border-emerald-200/80 bg-emerald-50/20'
                          : isSelected
                            ? 'border-blue-500 ring-2 ring-blue-500/15'
                            : 'border-slate-200/80'
                      }`}
                    >
                      {/* Bill Header Row (Tap to Select) */}
                      <button
                        type="button"
                        onClick={() => setSelectedBillId(isSelected ? null : po.id)}
                        className="w-full p-4 flex items-center justify-between gap-3 text-left cursor-pointer hover:bg-slate-50/60 transition"
                      >
                        <div>
                          <div className="flex items-center gap-2">
                            <span className="font-mono font-bold text-sm text-slate-900">{po.preOrderNumber}</span>
                            <span
                              className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                                isDelivered
                                  ? 'bg-emerald-100 text-emerald-800'
                                  : 'bg-blue-50 text-blue-700'
                              }`}
                            >
                              {isDelivered ? 'Delivered' : 'Ready to Deliver'}
                            </span>
                          </div>
                          <div className="text-xs text-slate-500 mt-0.5">
                            {po.items.length} items ({po.totalItemsCount} units) &bull;{' '}
                            {new Date(po.createdAt).toLocaleDateString()}
                          </div>
                        </div>

                        <div className="text-right shrink-0">
                          <div className="text-sm font-black font-mono text-slate-900">
                            {formatMoney(netValue)}
                          </div>
                          <div className="text-[11px] font-semibold text-blue-600">
                            {isSelected ? 'Hide Items ▲' : 'Select Bill ▼'}
                          </div>
                        </div>
                      </button>

                      {/* Expanded Bill Items & Delivered Action */}
                      {isSelected && (
                        <div className="border-t border-slate-100 p-4 space-y-4 bg-slate-50/40">
                          <div className="bg-white border border-slate-200/80 rounded-xl overflow-hidden">
                            <table className="w-full text-left text-xs">
                              <thead className="bg-slate-50 text-[10px] font-bold uppercase text-slate-400 border-b border-slate-100">
                                <tr>
                                  <th className="py-2 px-3">Product</th>
                                  <th className="py-2 px-3 text-center">Qty</th>
                                  <th className="py-2 px-3 text-right">Total</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-slate-100">
                                {po.items.map(item => (
                                  <tr key={item.id}>
                                    <td className="py-2.5 px-3">
                                      <div className="font-semibold text-slate-900">{item.product?.name}</div>
                                      <div className="text-[10px] font-mono text-slate-400">{item.product?.sku}</div>
                                    </td>
                                    <td className="py-2.5 px-3 text-center font-mono font-bold text-slate-900">
                                      {item.quantity} {item.product?.unit || ''}
                                    </td>
                                    <td className="py-2.5 px-3 text-right font-mono font-bold text-slate-900">
                                      {formatMoney(item.lineTotal)}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>

                          {!isDelivered ? (
                            <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 pt-1">
                              <div className="flex items-center gap-2">
                                <span className="text-xs font-bold text-slate-600">Payment:</span>
                                <div className="flex items-center bg-white border border-slate-200 rounded-xl p-0.5 text-xs font-bold">
                                  <button
                                    type="button"
                                    onClick={() => setPaymentMethod('CASH')}
                                    className={`px-3 py-1.5 rounded-lg cursor-pointer transition ${
                                      paymentMethod === 'CASH' ? 'bg-slate-900 text-white' : 'text-slate-600'
                                    }`}
                                  >
                                    CASH
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setPaymentMethod('CREDIT')}
                                    className={`px-3 py-1.5 rounded-lg cursor-pointer transition ${
                                      paymentMethod === 'CREDIT' ? 'bg-amber-600 text-white' : 'text-slate-600'
                                    }`}
                                  >
                                    CREDIT
                                  </button>
                                </div>
                              </div>

                              <button
                                type="button"
                                disabled={submittingId === po.id}
                                onClick={() => handleMarkDelivered(po)}
                                className="py-3 px-6 bg-emerald-600 hover:bg-emerald-700 active:scale-[0.98] text-white rounded-xl text-xs font-bold flex items-center justify-center gap-2 shadow-sm transition cursor-pointer disabled:opacity-50"
                              >
                                <CheckCircle2 className="w-4 h-4" />
                                <span>
                                  {submittingId === po.id ? 'Generating Bill...' : 'Delivered — Generate Bill'}
                                </span>
                              </button>
                            </div>
                          ) : (
                            <div className="flex justify-end">
                              <button
                                type="button"
                                onClick={() => handleViewExistingBill(po)}
                                className="px-4 py-2 bg-slate-900 hover:bg-black text-white rounded-xl text-xs font-bold flex items-center gap-1.5 cursor-pointer"
                              >
                                <Receipt className="w-3.5 h-3.5" />
                                <span>View / Print Generated Bill</span>
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </main>

      {/* Step 4: Generated Bill Print / Preview Modal */}
      {generatedOrder && (
        <InvoiceModal
          order={generatedOrder}
          onClose={() => setGeneratedOrder(null)}
        />
      )}
    </div>
  );
};

