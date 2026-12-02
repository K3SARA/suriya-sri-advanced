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
  AlertCircle,
  RotateCcw,
  ArrowDownToLine,
  X,
  Wallet,
  Package,
  Menu
} from 'lucide-react';
import { Customer, PreOrder, Order, User, LorryStock, ReturnableProduct, CustomerPayment } from '../types';
import { CustomerService, PreOrderService, OrderService, LorryService } from '../services/api';
import { useCurrency } from '../context/CurrencyContext';
import { InvoiceModal } from '../components/InvoiceModal';
import { CustomerPaymentModal } from '../components/CustomerPaymentModal';
import { CustomerReceiptModal } from '../components/CustomerReceiptModal';
import { FontSizeInlineStepper } from '../components/FontSizeControl';

interface LorryDeliveryPortalProps {
  user: User;
  onLogout: () => void;
}

export const LorryDeliveryPortal: React.FC<LorryDeliveryPortalProps> = ({ user, onLogout }) => {
  const { formatMoney } = useCurrency();

  const [customers, setCustomers] = useState<Customer[]>([]);
  const [preOrders, setPreOrders] = useState<PreOrder[]>([]);
  const [lorryStocks, setLorryStocks] = useState<LorryStock[]>([]);
  const [loading, setLoading] = useState<boolean>(true);

  // Page 2: Customer Search
  const [customerSearch, setCustomerSearch] = useState<string>('');
  const [selectedCustomer, setSelectedCustomer] = useState<Customer | null>(null);

  // Page 3: Pre-Ordered Bills for Selected Customer
  const [showDelivered, setShowDelivered] = useState<boolean>(false);
  const [selectedBillId, setSelectedBillId] = useState<string | null>(null);
  const [paymentMethod, setPaymentMethod] = useState<'CASH' | 'PARTIAL' | 'CREDIT'>('CASH');
  const [partialCashAmount, setPartialCashAmount] = useState<string>('');
  const [returnModeBillId, setReturnModeBillId] = useState<string | null>(null);
  const [acceptedQtyMap, setAcceptedQtyMap] = useState<Record<string, number>>({});
  const [submittingId, setSubmittingId] = useState<string | null>(null);

  // Header Hamburger Menu
  const [showMenu, setShowMenu] = useState<boolean>(false);

  // View Current Lorry Stock Modal
  const [showLorryStockModal, setShowLorryStockModal] = useState<boolean>(false);
  const [lorryStockSearch, setLorryStockSearch] = useState<string>('');

  // Unload Lorry to Stock Modal
  const [showUnloadModal, setShowUnloadModal] = useState<boolean>(false);
  const [unloadQtyMap, setUnloadQtyMap] = useState<Record<string, number>>({});
  const [unloadingStock, setUnloadingStock] = useState<boolean>(false);

  // Collect Billed-Item Return Modal
  const [showCollectReturnModal, setShowCollectReturnModal] = useState<boolean>(false);
  const [returnables, setReturnables] = useState<ReturnableProduct[]>([]);
  const [loadingReturnables, setLoadingReturnables] = useState<boolean>(false);
  const [returnSearch, setReturnSearch] = useState<string>('');
  const [returnQtyMap, setReturnQtyMap] = useState<Record<string, number>>({});
  const [returnCondMap, setReturnCondMap] = useState<Record<string, 'RESALE' | 'DAMAGE'>>({});
  const [submittingReturn, setSubmittingReturn] = useState<boolean>(false);

  // Collect Outstanding Payment Modal
  const [showPaymentModal, setShowPaymentModal] = useState<boolean>(false);
  const [receiptPayment, setReceiptPayment] = useState<CustomerPayment | null>(null);

  // Page 4: Generated Bill Modal
  const [generatedOrder, setGeneratedOrder] = useState<Order | null>(null);
  const [toast, setToast] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const showToast = (type: 'success' | 'error', text: string) => {
    setToast({ type, text });
    setTimeout(() => setToast(null), 4500);
  };

  const loadData = async () => {
    try {
      setLoading(true);
      const [custs, pos, lorryData] = await Promise.all([
        CustomerService.getAll(),
        PreOrderService.getAll(),
        user.lorryId ? LorryService.getById(user.lorryId).catch(() => null) : Promise.resolve(null)
      ]);
      setCustomers(custs);
      setSelectedCustomer(prev => (prev ? custs.find(c => c.id === prev.id) || prev : null));
      setPreOrders(pos);
      const activeStocks = (lorryData?.lorryStocks || []).filter((s: LorryStock) => s.quantity > 0);
      setLorryStocks(activeStocks);
    } catch (err: any) {
      showToast('error', err.message || 'Failed to load lorry delivery data.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, []);

  const totalUnitsOnLorry = useMemo(
    () => lorryStocks.reduce((s, st) => s + (st.quantity || 0), 0),
    [lorryStocks]
  );

  const lorryStockMap = useMemo(() => {
    const map = new Map<string, number>();
    lorryStocks.forEach(st => {
      map.set(st.productId, (map.get(st.productId) || 0) + (st.quantity || 0));
    });
    return map;
  }, [lorryStocks]);

  // Count active (not yet delivered) pre-orders per customer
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
        const dueA = (a.outstandingBalance || 0) > 0 ? 1 : 0;
        const dueB = (b.outstandingBalance || 0) > 0 ? 1 : 0;
        if (dueA !== dueB) return dueB - dueA;
        if (dueA && dueB && (a.outstandingBalance || 0) !== (b.outstandingBalance || 0)) {
          return (b.outstandingBalance || 0) - (a.outstandingBalance || 0);
        }
        const countA = activeCountByCustomer.get(a.id) || 0;
        const countB = activeCountByCustomer.get(b.id) || 0;
        if (countA !== countB) return countB - countA;
        return a.name.localeCompare(b.name);
      });
  }, [customers, customerSearch, activeCountByCustomer]);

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
    setReturnModeBillId(null);
    setAcceptedQtyMap({});
    setShowDelivered(false);
    setPaymentMethod('CASH');
    setPartialCashAmount('');
  };

  const handleToggleReturnMode = (po: PreOrder) => {
    if (returnModeBillId === po.id) {
      setReturnModeBillId(null);
      setAcceptedQtyMap({});
    } else {
      const init: Record<string, number> = {};
      po.items.forEach(it => {
        init[it.productId] = it.quantity;
      });
      setAcceptedQtyMap(init);
      setReturnModeBillId(po.id);
    }
  };

  const handleMarkDelivered = async (po: PreOrder) => {
    try {
      setSubmittingId(po.id);
      const isReturnMode = returnModeBillId === po.id;
      const itemsPayload = po.items.map(it => ({
        productId: it.productId,
        deliveredQty: isReturnMode ? (acceptedQtyMap[it.productId] ?? it.quantity) : it.quantity
      }));

      const res = await PreOrderService.confirm(po.id, {
        items: itemsPayload,
        paymentMethod,
        cashReceived: paymentMethod === 'PARTIAL' ? (parseFloat(partialCashAmount) || 0) : undefined,
        keepReturnsInLorry: true,
        confirmedBy: `Lorry ${user.username}`,
        lorryId: user.lorryId || undefined
      });

      if (res.totalRejected > 0 && res.totalDelivered === 0) {
        showToast('success', `All ${res.totalRejected} items kept in lorry. Use "Unload to Stock" when back at warehouse.`);
      } else if (res.totalRejected > 0) {
        showToast('success', `Bill ${res.order?.orderNumber || ''} generated! ${res.totalRejected} returned items kept on lorry.`);
      } else {
        showToast('success', `Delivered! Bill ${res.order?.orderNumber || ''} generated.`);
      }

      setSelectedBillId(null);
      setReturnModeBillId(null);
      setAcceptedQtyMap({});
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

  const handleOpenUnloadModal = () => {
    const init: Record<string, number> = {};
    lorryStocks.forEach(s => {
      if (s.quantity > 0) init[s.productId] = s.quantity;
    });
    setUnloadQtyMap(init);
    setShowUnloadModal(true);
  };

  const handleConfirmUnload = async () => {
    if (!user.lorryId) return;
    const items = Object.entries(unloadQtyMap)
      .filter(([, q]) => q > 0)
      .map(([productId, quantity]) => ({ productId, quantity }));

    if (items.length === 0) {
      showToast('error', 'Select at least 1 unit to unload to warehouse.');
      return;
    }

    try {
      setUnloadingStock(true);
      const res = await LorryService.unloadMorningStock(user.lorryId, {
        items,
        notes: `Unloaded from Lorry Portal (${user.username})`
      });
      showToast('success', res.message || 'Unloaded items back to warehouse stock.');
      setShowUnloadModal(false);
      await loadData();
    } catch (err: any) {
      showToast('error', err.response?.data?.error || err.message || 'Failed to unload lorry stock.');
    } finally {
      setUnloadingStock(false);
    }
  };

  const handleOpenCollectReturn = async () => {
    if (!selectedCustomer) return;
    setReturnSearch('');
    setReturnQtyMap({});
    setReturnCondMap({});
    setShowCollectReturnModal(true);
    try {
      setLoadingReturnables(true);
      const data = await CustomerService.getReturnableProducts(selectedCustomer.id);
      setReturnables(Array.isArray(data) ? data.filter(r => r.maxReturnableQty > 0) : []);
    } catch {
      setReturnables([]);
      showToast('error', 'Failed to load billed items for this customer.');
    } finally {
      setLoadingReturnables(false);
    }
  };

  const handleSubmitReturn = async () => {
    if (!selectedCustomer || !user.lorryId) return;
    const itemsToReturn = Object.entries(returnQtyMap)
      .filter(([, q]) => q > 0)
      .map(([productId, quantity]) => {
        const meta = returnables.find(r => r.productId === productId);
        return {
          productId,
          quantity,
          unitPrice: meta?.latestUnitPrice || meta?.product?.unitPrice || 0,
          returnType: returnCondMap[productId] || 'RESALE',
          reason: `Collected by Lorry ${user.username}`
        };
      });

    if (itemsToReturn.length === 0) {
      showToast('error', 'Select at least 1 item to return.');
      return;
    }

    try {
      setSubmittingReturn(true);
      const createdOrder = await LorryService.enterDriverBill(user.lorryId, {
        customerId: selectedCustomer.id,
        items: [],
        returnItems: itemsToReturn,
        paymentMethod: 'CASH',
        cashReceived: 0,
        isExchangeOrder: false,
        notes: `Lorry Return Collection (${user.username})`
      });
      showToast('success', 'Return recorded and credited to customer account.');
      setShowCollectReturnModal(false);
      await loadData();
      if (createdOrder) {
        setGeneratedOrder(createdOrder);
      }
    } catch (err: any) {
      showToast('error', err.response?.data?.error || err.message || 'Failed to record return.');
    } finally {
      setSubmittingReturn(false);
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
      <header className="bg-white border-b border-slate-200/80 px-4 sm:px-6 py-3 flex items-center justify-between gap-2 sticky top-0 z-20">
        <div className="flex items-center gap-3 min-w-0">
          <div className="w-9 h-9 rounded-xl bg-white p-1 border border-slate-200 flex items-center justify-center shrink-0">
            <img src="/pepsi-logo.png" alt="Suriya Sri Holdings" className="w-full h-full object-contain" />
          </div>
          <div className="min-w-0">
            <div className="text-sm font-extrabold text-slate-900 leading-tight truncate">Suriya Sri Holdings</div>
            <div className="flex items-center gap-1.5 text-[11px] font-semibold text-blue-700 truncate">
              <Truck className="w-3 h-3 shrink-0" />
              <span className="truncate">{user.username} ({user.fullName})</span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {user.lorryId && (
            <button
              type="button"
              onClick={() => {
                setLorryStockSearch('');
                setShowLorryStockModal(true);
              }}
              className="px-3 py-1.5 rounded-xl bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200/80 text-xs font-bold flex items-center gap-1.5 transition cursor-pointer"
              title="View current stock loaded in this lorry"
            >
              <Package className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Lorry Stock</span>
              <span className="px-1.5 py-0.5 rounded-md bg-blue-200/70 text-blue-950 font-mono text-[10px]">
                {totalUnitsOnLorry}
              </span>
            </button>
          )}
          {user.lorryId && (
            <button
              type="button"
              onClick={handleOpenUnloadModal}
              className="px-3 py-1.5 rounded-xl bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200/80 text-xs font-bold flex items-center gap-1.5 transition cursor-pointer"
              title="Unload returned or remaining items back to warehouse stock"
            >
              <ArrowDownToLine className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Unload to Stock</span>
              {totalUnitsOnLorry > 0 && (
                <span className="px-1.5 py-0.5 rounded-md bg-amber-200/70 text-amber-950 font-mono text-[10px]">
                  {totalUnitsOnLorry}
                </span>
              )}
            </button>
          )}
          <div className="relative">
            <button
              type="button"
              onClick={() => setShowMenu(prev => !prev)}
              className="p-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 flex items-center justify-center transition cursor-pointer"
              title="Menu"
              aria-label="Menu"
            >
              {showMenu ? <X className="w-4 h-4" /> : <Menu className="w-4 h-4" />}
            </button>

            {showMenu && (
              <>
                <div
                  className="fixed inset-0 z-30"
                  onClick={() => setShowMenu(false)}
                />
                <div className="absolute right-0 mt-2 w-72 bg-white rounded-2xl border border-slate-200 shadow-xl p-3 space-y-3 z-40">
                  <div className="px-1 pb-2 border-b border-slate-100">
                    <div className="text-xs font-bold text-slate-900 truncate">{user.fullName}</div>
                    <div className="text-[11px] font-mono text-slate-500 truncate">{user.username}</div>
                  </div>

                  <FontSizeInlineStepper />

                  <button
                    type="button"
                    onClick={() => {
                      setShowMenu(false);
                      onLogout();
                    }}
                    className="w-full py-2.5 px-3 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200/80 text-xs font-bold flex items-center justify-center gap-2 transition cursor-pointer"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    <span>Exit</span>
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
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

                      <div className="flex items-center gap-2 shrink-0 flex-wrap justify-end">
                        {(cust.outstandingBalance || 0) > 0 && (
                          <span className="px-2.5 py-1 rounded-full bg-amber-50 text-amber-800 border border-amber-200/80 text-[11px] font-mono font-bold">
                            Due: {formatMoney(cust.outstandingBalance || 0)}
                          </span>
                        )}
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

              <div className="flex items-center gap-2">
                {user.lorryId && (
                  <button
                    type="button"
                    onClick={handleOpenCollectReturn}
                    className="px-3.5 py-2 rounded-xl bg-amber-50 hover:bg-amber-100 border border-amber-200/80 text-xs font-bold text-amber-800 flex items-center gap-1.5 shadow-2xs transition cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Collect Return</span>
                  </button>
                )}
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
            </div>

            {/* Customer Card with Outstanding Balance & Collect Payment */}
            <div className="bg-white rounded-2xl border border-slate-200/80 p-4 shadow-2xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="text-base font-bold text-slate-900">{selectedCustomer.name}</h2>
                  <span className="text-xs font-mono font-bold text-slate-400">{selectedCustomer.code}</span>
                </div>
                <p className="text-xs text-slate-500 mt-0.5">
                  {selectedCustomer.deliveryAddress || selectedCustomer.city}
                  {selectedCustomer.phone && selectedCustomer.phone !== '-' ? ` • ${selectedCustomer.phone}` : ''}
                </p>
              </div>

              <div className="flex items-center gap-2.5 shrink-0">
                <div className={`px-3 py-1.5 rounded-xl border text-xs ${
                  (selectedCustomer.outstandingBalance || 0) > 0
                    ? 'bg-amber-50 border-amber-200/80 text-amber-900'
                    : 'bg-emerald-50 border-emerald-200/80 text-emerald-800'
                }`}>
                  <span className="text-[10px] font-bold uppercase block opacity-75">Outstanding</span>
                  <span className="font-mono font-black text-sm">
                    {formatMoney(selectedCustomer.outstandingBalance || 0)}
                  </span>
                </div>

                {(selectedCustomer.outstandingBalance || 0) > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowPaymentModal(true)}
                    className="px-3.5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold flex items-center gap-1.5 shadow-2xs transition cursor-pointer"
                  >
                    <Wallet className="w-3.5 h-3.5" />
                    <span>Collect</span>
                  </button>
                )}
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
                  const isReturnMode = returnModeBillId === po.id;

                  const liveBillTotal = isReturnMode
                    ? po.items.reduce((s, it) => {
                        const acc = acceptedQtyMap[it.productId] ?? it.quantity;
                        const unitNet = it.quantity > 0 ? it.lineTotal / it.quantity : it.unitPrice;
                        return s + acc * unitNet;
                      }, 0)
                    : Math.max(0, po.items.reduce((s, i) => s + i.lineTotal, 0) - (po.discountAmount || 0));

                  const totalReturning = isReturnMode
                    ? po.items.reduce((s, it) => s + (it.quantity - (acceptedQtyMap[it.productId] ?? it.quantity)), 0)
                    : 0;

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
                            {formatMoney(liveBillTotal)}
                          </div>
                          <div className="text-[11px] font-semibold text-blue-600">
                            {isSelected ? 'Hide Items ▲' : 'Select Bill ▼'}
                          </div>
                        </div>
                      </button>

                      {/* Expanded Bill Items & Delivered Action */}
                      {isSelected && (
                        <div className="border-t border-slate-100 p-4 space-y-4 bg-white">
                          <div className="bg-slate-100 border border-slate-300/80 rounded-xl overflow-hidden shadow-2xs">
                            <table className="w-full text-left text-xs">
                              <thead className="bg-slate-200/80 text-[10px] font-bold uppercase text-slate-600 border-b border-slate-300/70">
                                <tr>
                                  <th className="py-2 px-3">Product</th>
                                  <th className="py-2 px-3 text-center">
                                    {isReturnMode ? 'Accepted Qty' : 'Qty'}
                                  </th>
                                  <th className="py-2 px-3 text-right">Total</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-slate-200/80 bg-slate-100/80">
                                {po.items.map(item => {
                                  const accepted = isReturnMode ? (acceptedQtyMap[item.productId] ?? item.quantity) : item.quantity;
                                  const returnedToLorry = item.quantity - accepted;
                                  const unitNet = item.quantity > 0 ? item.lineTotal / item.quantity : item.unitPrice;
                                  const inLorry = lorryStockMap.get(item.productId) || 0;
                                  const isShortOnLorry = accepted > 0 && inLorry < accepted;

                                  return (
                                    <tr key={item.id} className={isShortOnLorry ? 'bg-rose-50/70' : undefined}>
                                      <td className="py-2.5 px-3">
                                        <div className="font-semibold text-slate-900">{item.product?.name}</div>
                                        <div className="text-[10px] font-mono text-slate-500">
                                          {item.product?.sku}
                                          <span className={`ml-2 font-bold ${isShortOnLorry ? 'text-rose-600' : 'text-emerald-700'}`}>
                                            • Lorry: {inLorry}
                                          </span>
                                          {isReturnMode && returnedToLorry > 0 && (
                                            <span className="ml-2 text-amber-700 font-bold">
                                              • To Lorry: +{returnedToLorry}
                                            </span>
                                          )}
                                        </div>
                                      </td>
                                      <td className="py-2.5 px-3 text-center">
                                        {isReturnMode ? (
                                          <div className="inline-flex items-center gap-1">
                                            <button
                                              type="button"
                                              onClick={() =>
                                                setAcceptedQtyMap(prev => ({
                                                  ...prev,
                                                  [item.productId]: Math.max(0, accepted - 1)
                                                }))
                                              }
                                              className="w-7 h-7 rounded-lg bg-slate-100 hover:bg-slate-200 font-bold text-sm text-slate-800 cursor-pointer"
                                            >
                                              −
                                            </button>
                                            <span className="w-9 text-center font-mono font-bold text-slate-900">
                                              {accepted}
                                            </span>
                                            <button
                                              type="button"
                                              onClick={() =>
                                                setAcceptedQtyMap(prev => ({
                                                  ...prev,
                                                  [item.productId]: Math.min(item.quantity, accepted + 1)
                                                }))
                                              }
                                              className="w-7 h-7 rounded-lg bg-slate-100 hover:bg-slate-200 font-bold text-sm text-slate-800 cursor-pointer"
                                            >
                                              +
                                            </button>
                                          </div>
                                        ) : (
                                          <span className="font-mono font-bold text-slate-900">
                                            {item.quantity} {item.product?.unit || ''}
                                          </span>
                                        )}
                                      </td>
                                      <td className="py-2.5 px-3 text-right font-mono font-bold text-slate-900">
                                        {formatMoney(accepted * unitNet)}
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>

                          {isReturnMode && totalReturning > 0 && (
                            <div className="p-3 rounded-xl bg-amber-50 border border-amber-200/80 text-xs text-amber-900 flex items-center gap-2">
                              <RotateCcw className="w-4 h-4 text-amber-600 shrink-0" />
                              <span>
                                <strong>{totalReturning} returned units</strong> will stay on the lorry until you unload to warehouse stock.
                              </span>
                            </div>
                          )}

                          {!isDelivered ? (
                            <div className="space-y-3 pt-1">
                              <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
                                <div className="flex items-center gap-2 flex-wrap">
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
                                      onClick={() => setPaymentMethod('PARTIAL')}
                                      className={`px-3 py-1.5 rounded-lg cursor-pointer transition ${
                                        paymentMethod === 'PARTIAL' ? 'bg-blue-600 text-white' : 'text-slate-600'
                                      }`}
                                    >
                                      PARTIAL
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

                                  <button
                                    type="button"
                                    onClick={() => handleToggleReturnMode(po)}
                                    className={`px-3 py-1.5 rounded-xl border text-xs font-bold flex items-center gap-1.5 transition cursor-pointer ${
                                      isReturnMode
                                        ? 'bg-amber-100 text-amber-900 border-amber-300'
                                        : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                                    }`}
                                  >
                                    <RotateCcw className="w-3.5 h-3.5" />
                                    <span>{isReturnMode ? 'Cancel Returns' : 'Any Returns?'}</span>
                                  </button>
                                </div>

                                {(() => {
                                  const notLoaded = po.status !== 'LOADED';
                                  const shortageList = po.items.filter(it => {
                                    const acc = isReturnMode ? (acceptedQtyMap[it.productId] ?? it.quantity) : it.quantity;
                                    return acc > 0 && (lorryStockMap.get(it.productId) || 0) < acc;
                                  });
                                  const blockReason = notLoaded
                                    ? 'Pre-order has not been loaded onto the lorry yet.'
                                    : shortageList.length > 0
                                    ? `Insufficient lorry stock for: ${shortageList.map(s => `${s.product?.name} (in lorry: ${lorryStockMap.get(s.productId) || 0})`).join(', ')}`
                                    : undefined;

                                  return (
                                    <div className="flex flex-col items-stretch sm:items-end gap-1.5">
                                      {blockReason && (
                                        <div className="px-3 py-1.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-[11px] font-semibold">
                                          {blockReason}
                                        </div>
                                      )}
                                      <button
                                        type="button"
                                        disabled={submittingId === po.id || !!blockReason}
                                        title={blockReason}
                                        onClick={() => handleMarkDelivered(po)}
                                        className="py-3 px-6 bg-emerald-600 hover:bg-emerald-700 active:scale-[0.98] text-white rounded-xl text-xs font-bold flex items-center justify-center gap-2 shadow-sm transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                                      >
                                        <CheckCircle2 className="w-4 h-4" />
                                        <span>
                                          {submittingId === po.id ? 'Processing...' : 'Delivered — Generate Bill'}
                                        </span>
                                      </button>
                                    </div>
                                  );
                                })()}
                              </div>

                              {paymentMethod === 'PARTIAL' && (
                                <div className="p-3 rounded-xl bg-blue-50/70 border border-blue-200/80 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                                  <div className="flex items-center gap-2 flex-1">
                                    <span className="text-xs font-bold text-slate-700 shrink-0">Cash Paid (Rs.):</span>
                                    <input
                                      type="number"
                                      min="0"
                                      max={liveBillTotal}
                                      step="any"
                                      placeholder="0.00"
                                      value={partialCashAmount}
                                      onChange={e => setPartialCashAmount(e.target.value)}
                                      className="w-32 bg-white border border-blue-200 rounded-lg px-3 py-1.5 text-xs font-mono font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500"
                                    />
                                  </div>
                                  <div className="text-xs font-semibold text-slate-600">
                                    Credit Balance:{' '}
                                    <strong className="font-mono text-amber-700">
                                      {formatMoney(Math.max(0, liveBillTotal - (parseFloat(partialCashAmount) || 0)))}
                                    </strong>
                                  </div>
                                </div>
                              )}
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

      {/* UNLOAD LORRY TO WAREHOUSE STOCK MODAL */}
      {showUnloadModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl border border-slate-200 shadow-2xl w-full max-w-md overflow-hidden flex flex-col max-h-[85vh]">
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                  <ArrowDownToLine className="w-4 h-4 text-amber-600" />
                  <span>Unload Lorry to Warehouse Stock</span>
                </h3>
                <p className="text-[11px] text-slate-400">
                  Return remaining or shop-rejected items back to warehouse stock.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowUnloadModal(false)}
                className="p-1 text-slate-400 hover:text-slate-700 rounded-xl cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 space-y-2.5 overflow-y-auto flex-1 bg-slate-50/50">
              {lorryStocks.length === 0 ? (
                <div className="py-10 text-center text-xs text-slate-400">
                  No stock currently on this lorry to unload.
                </div>
              ) : (
                lorryStocks.map(st => {
                  const qty = unloadQtyMap[st.productId] ?? 0;
                  return (
                    <div
                      key={st.id}
                      className="bg-white border border-slate-200/80 rounded-2xl p-3 flex items-center justify-between gap-3"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-bold text-slate-900 truncate">
                          {st.product?.name || 'Product'}
                        </div>
                        <div className="text-[10px] font-mono text-slate-500">
                          On Lorry: <strong className="text-amber-700">{st.quantity} {st.product?.unit || ''}</strong>
                        </div>
                      </div>

                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() =>
                            setUnloadQtyMap(prev => ({ ...prev, [st.productId]: Math.max(0, qty - 1) }))
                          }
                          className="w-7 h-7 rounded-lg bg-slate-100 hover:bg-slate-200 font-bold text-sm text-slate-800 cursor-pointer"
                        >
                          −
                        </button>
                        <input
                          type="number"
                          min={0}
                          max={st.quantity}
                          value={qty}
                          onChange={e => {
                            const val = Math.max(0, Math.min(st.quantity, parseInt(e.target.value, 10) || 0));
                            setUnloadQtyMap(prev => ({ ...prev, [st.productId]: val }));
                          }}
                          className="w-12 h-7 bg-slate-50 border border-slate-200 rounded-lg text-xs font-bold text-center text-slate-900 focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            setUnloadQtyMap(prev => ({ ...prev, [st.productId]: Math.min(st.quantity, qty + 1) }))
                          }
                          className="w-7 h-7 rounded-lg bg-amber-100 hover:bg-amber-200 font-bold text-sm text-amber-900 cursor-pointer"
                        >
                          +
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            <div className="p-4 border-t border-slate-100 bg-white flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setShowUnloadModal(false)}
                className="px-4 py-2 text-xs font-semibold text-slate-600 hover:text-slate-800 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={unloadingStock || lorryStocks.length === 0}
                title={lorryStocks.length === 0 ? 'No items currently on this lorry to unload' : (unloadingStock ? 'Unloading items to warehouse...' : undefined)}
                onClick={handleConfirmUnload}
                className="px-5 py-2.5 bg-slate-900 hover:bg-black text-white text-xs font-bold rounded-xl shadow-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <ArrowDownToLine className="w-3.5 h-3.5" />
                <span>{unloadingStock ? 'Unloading...' : 'Confirm Unload to Stock'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* COLLECT BILLED-ITEM RETURN MODAL */}
      {showCollectReturnModal && selectedCustomer && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl border border-slate-200 shadow-2xl w-full max-w-md overflow-hidden flex flex-col max-h-[85vh]">
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                  <RotateCcw className="w-4 h-4 text-amber-600" />
                  <span>Collect Return &bull; {selectedCustomer.name}</span>
                </h3>
                <p className="text-[11px] text-slate-400">
                  Pick from items previously billed to this customer.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowCollectReturnModal(false)}
                className="p-1 text-slate-400 hover:text-slate-700 rounded-xl cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-3 border-b border-slate-100">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={returnSearch}
                  onChange={e => setReturnSearch(e.target.value)}
                  placeholder="Search billed item..."
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-8 pr-3 py-2 text-xs font-medium text-slate-900 focus:outline-none focus:ring-2 focus:ring-amber-500"
                />
              </div>
            </div>

            <div className="p-4 space-y-2.5 overflow-y-auto flex-1 bg-slate-50/50">
              {loadingReturnables ? (
                <div className="py-10 text-center text-xs text-slate-400">Loading billed items...</div>
              ) : returnables.length === 0 ? (
                <div className="py-10 text-center text-xs text-slate-400">
                  No returnable billed items found for this customer.
                </div>
              ) : (
                returnables
                  .filter(r => {
                    const q = returnSearch.trim().toLowerCase();
                    if (!q) return true;
                    return (
                      (r.product?.name || '').toLowerCase().includes(q) ||
                      (r.product?.sku || '').toLowerCase().includes(q)
                    );
                  })
                  .map(r => {
                    const qty = returnQtyMap[r.productId] || 0;
                    const cond = returnCondMap[r.productId] || 'RESALE';
                    return (
                      <div
                        key={r.productId}
                        className={`p-3 rounded-2xl border transition space-y-2 ${
                          qty > 0 ? 'bg-amber-50/60 border-amber-300' : 'bg-white border-slate-200/80'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <div className="text-xs font-bold text-slate-900 truncate">{r.product?.name}</div>
                            <div className="text-[10px] font-mono text-slate-500">
                              Max: {r.maxReturnableQty} &bull; {formatMoney(r.latestUnitPrice || 0)}
                            </div>
                          </div>

                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              onClick={() =>
                                setReturnQtyMap(prev => ({ ...prev, [r.productId]: Math.max(0, qty - 1) }))
                              }
                              className="w-7 h-7 rounded-lg bg-slate-100 hover:bg-slate-200 font-bold text-sm text-slate-800 cursor-pointer"
                            >
                              −
                            </button>
                            <span className="w-8 text-center font-mono font-bold text-xs text-slate-900">
                              {qty}
                            </span>
                            <button
                              type="button"
                              onClick={() =>
                                setReturnQtyMap(prev => ({
                                  ...prev,
                                  [r.productId]: Math.min(r.maxReturnableQty, qty + 1)
                                }))
                              }
                              className="w-7 h-7 rounded-lg bg-amber-100 hover:bg-amber-200 font-bold text-sm text-amber-900 cursor-pointer"
                            >
                              +
                            </button>
                          </div>
                        </div>

                        {qty > 0 && (
                          <div className="flex items-center justify-between pt-1 border-t border-amber-200/60">
                            <div className="flex items-center bg-white border border-slate-200 rounded-lg p-0.5 text-[10px] font-bold">
                              <button
                                type="button"
                                onClick={() => setReturnCondMap(prev => ({ ...prev, [r.productId]: 'RESALE' }))}
                                className={`px-2.5 py-1 rounded-md cursor-pointer ${
                                  cond === 'RESALE' ? 'bg-emerald-600 text-white' : 'text-slate-600'
                                }`}
                              >
                                Good
                              </button>
                              <button
                                type="button"
                                onClick={() => setReturnCondMap(prev => ({ ...prev, [r.productId]: 'DAMAGE' }))}
                                className={`px-2.5 py-1 rounded-md cursor-pointer ${
                                  cond === 'DAMAGE' ? 'bg-rose-600 text-white' : 'text-slate-600'
                                }`}
                              >
                                Damaged
                              </button>
                            </div>
                            <span className="text-xs font-mono font-bold text-amber-900">
                              Credit: {formatMoney(qty * (r.latestUnitPrice || 0))}
                            </span>
                          </div>
                        )}
                      </div>
                    );
                  })
              )}
            </div>

            {(() => {
              const selected = Object.entries(returnQtyMap).filter(([, q]) => q > 0);
              const totalCredit = selected.reduce((s, [pid, q]) => {
                const meta = returnables.find(r => r.productId === pid);
                return s + q * (meta?.latestUnitPrice || 0);
              }, 0);
              return (
                <div className="p-4 border-t border-slate-100 bg-white flex items-center justify-between gap-2">
                  <div className="text-xs text-slate-600">
                    Credit: <strong className="font-mono text-slate-900">{formatMoney(totalCredit)}</strong>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setShowCollectReturnModal(false)}
                      className="px-3 py-2 text-xs font-semibold text-slate-600 hover:text-slate-800 cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={submittingReturn || selected.length === 0}
                      title={selected.length === 0 ? 'Select at least 1 billed item to return' : (submittingReturn ? 'Saving return...' : undefined)}
                      onClick={handleSubmitReturn}
                      className="px-4 py-2.5 bg-slate-900 hover:bg-black text-white text-xs font-bold rounded-xl shadow-xs cursor-pointer disabled:opacity-50"
                    >
                      {submittingReturn ? 'Saving...' : 'Record Return'}
                    </button>
                  </div>
                </div>
              );
            })()}
          </div>
        </div>
      )}

      {/* Step 4: Generated Bill Print / Preview Modal */}
      {generatedOrder && (
        <InvoiceModal
          order={generatedOrder}
          onClose={() => setGeneratedOrder(null)}
        />
      )}

      {/* Collect Outstanding Payment Modal */}
      <CustomerPaymentModal
        isOpen={showPaymentModal}
        customer={selectedCustomer}
        onClose={() => setShowPaymentModal(false)}
        onPaymentRecorded={async (payment) => {
          setShowPaymentModal(false);
          showToast('success', `Collected ${formatMoney(payment.amount)} (${payment.receiptNumber}).`);
          setReceiptPayment(payment);
          await loadData();
        }}
      />

      {/* Current Lorry Stock Popup */}
      {showLorryStockModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl border border-slate-200 shadow-2xl w-full max-w-md overflow-hidden flex flex-col max-h-[82vh]">
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-8 h-8 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center shrink-0">
                  <Package className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-sm font-bold text-slate-900 truncate">Current Lorry Stock</h3>
                  <p className="text-[11px] text-slate-400 truncate">
                    {user.username} &bull; {lorryStocks.length} {lorryStocks.length === 1 ? 'item' : 'items'} ({totalUnitsOnLorry} units)
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowLorryStockModal(false)}
                className="p-1.5 rounded-xl text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {lorryStocks.length > 0 && (
              <div className="px-4 pt-3 pb-2 border-b border-slate-100">
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={lorryStockSearch}
                    onChange={e => setLorryStockSearch(e.target.value)}
                    placeholder="Search item or SKU..."
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-8 pr-7 py-2 text-xs text-slate-900 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/25"
                  />
                  {lorryStockSearch && (
                    <button
                      type="button"
                      onClick={() => setLorryStockSearch('')}
                      className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 text-xs font-bold cursor-pointer"
                    >
                      ✕
                    </button>
                  )}
                </div>
              </div>
            )}

            <div className="p-4 overflow-y-auto flex-1 space-y-2 bg-slate-50/50">
              {(() => {
                const q = lorryStockSearch.trim().toLowerCase();
                const filtered = lorryStocks.filter(s => {
                  if (!q) return true;
                  return (
                    (s.product?.name || '').toLowerCase().includes(q) ||
                    (s.product?.sku || '').toLowerCase().includes(q)
                  );
                });

                if (lorryStocks.length === 0) {
                  return (
                    <div className="py-10 text-center text-xs text-slate-400">
                      No stock currently loaded in this lorry.
                    </div>
                  );
                }

                if (filtered.length === 0) {
                  return (
                    <div className="py-10 text-center text-xs text-slate-400">
                      No items match "{lorryStockSearch}".
                    </div>
                  );
                }

                return filtered.map(s => (
                  <div
                    key={s.id}
                    className="bg-white border border-slate-200/80 rounded-2xl px-3.5 py-2.5 flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-bold text-slate-900 truncate">
                        {s.product?.name || 'Product'}
                      </div>
                      <div className="text-[10px] font-mono text-slate-400 mt-0.5">
                        {s.product?.sku || '—'}
                      </div>
                    </div>
                    <span className="px-2.5 py-1 rounded-xl bg-blue-50 text-blue-800 border border-blue-200/70 font-mono text-xs font-bold shrink-0">
                      {s.quantity} {s.product?.unit || 'Bottle'}
                    </span>
                  </div>
                ));
              })()}
            </div>

            <div className="px-5 py-3 border-t border-slate-100 bg-white flex justify-end">
              <button
                type="button"
                onClick={() => setShowLorryStockModal(false)}
                className="px-4 py-2 rounded-xl bg-slate-900 hover:bg-black text-white text-xs font-bold transition cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Payment Collection Receipt Modal */}
      <CustomerReceiptModal
        isOpen={!!receiptPayment}
        payment={receiptPayment}
        customer={selectedCustomer}
        onClose={() => setReceiptPayment(null)}
      />
    </div>
  );
};
