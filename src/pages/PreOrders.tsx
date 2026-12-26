import { printHtml } from '../utils/printHtml';
import { LoadingBlock } from '../components/AppLoader';
import { bundleText, bundleTotals } from '../utils/bundles';
import { storedUserRole } from '../utils/access';
import React, { useState, useEffect, useMemo } from 'react';
import {
  Clock,
  CheckCircle2,
  Search,
  Plus,
  Boxes,
  Truck,
  Calendar,
  X,
  PackageCheck,
  User,
  ShoppingBag,
  ArrowRight,
  RotateCcw,
  ClipboardCheck,
  AlertCircle,
  Printer,
  Pencil,
  Trash2
} from 'lucide-react';
import { PreOrder, Customer, Product, Route, Lorry } from '../types';
import { PreOrderService, CustomerService, ProductService, RouteService, LorryService } from '../services/api';
import { useCurrency } from '../context/CurrencyContext';

type WorkflowStep = 'PRE_ORDER' | 'DELIVER' | 'CONFIRM';

interface StockAvailItem {
  productId: string;
  currentStock: number;
  reservedQty: number;
  availableForPreOrder: number;
}

const getTomorrowInputDate = () => {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return d.toISOString().slice(0, 10);
};

export const PreOrders: React.FC = () => {
  const { formatMoney } = useCurrency();

  const [activeStep, setActiveStep] = useState<WorkflowStep>('PRE_ORDER');
  const [preOrders, setPreOrders] = useState<PreOrder[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [routes, setRoutes] = useState<Route[]>([]);
  const [lorries, setLorries] = useState<Lorry[]>([]);
  const [stockAvail, setStockAvail] = useState<StockAvailItem[]>([]);
  const [loading, setLoading] = useState<boolean>(true);

  // Step 1 Filters
  const [viewMode, setViewMode] = useState<'ORDERS' | 'ITEMS'>('ORDERS');
  const [routeFilter, setRouteFilter] = useState<string>('ALL');
  const [dateTimeFrom, setDateTimeFrom] = useState<string>('');
  const [dateTimeTo, setDateTimeTo] = useState<string>('');
  const [searchQuery, setSearchQuery] = useState<string>('');

  // Step 2: Deliver (Morning Lorry Load) State
  const [selectedLorryId, setSelectedLorryId] = useState<string>('');
  const [selectedPreOrderIds, setSelectedPreOrderIds] = useState<string[]>([]);
  const [loadNotes, setLoadNotes] = useState<string>('');
  const [loadingLorry, setLoadingLorry] = useState<boolean>(false);

  // Step 3: Confirm (Evening Check) State
  const [confirmTab, setConfirmTab] = useState<'AWAITING' | 'CONFIRMED'>('AWAITING');
  const [confirmTarget, setConfirmTarget] = useState<PreOrder | null>(null);
  const [confirmQuantities, setConfirmQuantities] = useState<Record<string, number>>({});
  const [confirmPaymentMethod, setConfirmPaymentMethod] = useState<'CASH' | 'PARTIAL' | 'CREDIT' | 'CHEQUE'>('CASH');
  const [confirmCashAmount, setConfirmCashAmount] = useState<string>('');
  const [confirmChequeNumber, setConfirmChequeNumber] = useState<string>('');
  const [confirmChequeBank, setConfirmChequeBank] = useState<string>('');
  const [confirmChequeDate, setConfirmChequeDate] = useState<string>('');
  const [confirmNotes, setConfirmNotes] = useState<string>('');
  const [confirmUseCredit, setConfirmUseCredit] = useState<boolean>(true);
  const [submittingConfirm, setSubmittingConfirm] = useState<boolean>(false);

  // Modals & Notifications
  const [showCreateModal, setShowCreateModal] = useState<boolean>(false);
  const [selectedPreOrder, setSelectedPreOrder] = useState<PreOrder | null>(null);
  const [toastMessage, setToastMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Edit a waiting pre-order: one row per item, values kept as typed until saved
  type EditLine = { productId: string; name: string; unit: string; quantity: string; unitPrice: string; discPct: string; discAmt: string };
  const [editTarget, setEditTarget] = useState<PreOrder | null>(null);
  const [editLines, setEditLines] = useState<EditLine[]>([]);
  const [editBillDisc, setEditBillDisc] = useState<string>('');
  const [editNotes, setEditNotes] = useState<string>('');
  const [editDeliveryDate, setEditDeliveryDate] = useState<string>('');
  const [editAddProductId, setEditAddProductId] = useState<string>('');
  const [savingEdit, setSavingEdit] = useState<boolean>(false);
  // Changing a confirmed delivery (its bill is cancelled and made again): admin and office logins
  const canEditConfirmed = ['ADMIN', 'OFFICE'].includes(storedUserRole() || '');
  // Loaded pre-orders: how much of each product the lorry can give this order (null while loading)
  const [editLorryLimits, setEditLorryLimits] = useState<Record<string, number> | null>(null);
  // Changing a delivered pre-order makes a new bill: how it is paid (starts from the old bill)
  type EditPayMethod = 'CASH' | 'PARTIAL' | 'CHEQUE' | 'CREDIT';
  const [editPay, setEditPay] = useState<{ method: EditPayMethod; cash: string; chequeNo: string; bank: string; chequeDate: string; useCredit: boolean }>(
    { method: 'CASH', cash: '', chequeNo: '', bank: '', chequeDate: '', useCredit: true });
  const [editOldBill, setEditOldBill] = useState<{ orderNumber: string; paymentMethod: string; appliedCreditAmount?: number; laterPaid?: number } | null>(null);
  // Where those units are: on the lorry, or free in the warehouse (loaded onto the lorry when saved)
  const [editStockSplit, setEditStockSplit] = useState<{ lorry: Record<string, number>; warehouse: Record<string, number> }>({ lorry: {}, warehouse: {} });

  // Step 1 Create Form State
  const [formCustomerId, setFormCustomerId] = useState<string>('');
  const [formDeliveryDate, setFormDeliveryDate] = useState<string>(getTomorrowInputDate());
  const [formNotes, setFormNotes] = useState<string>('');
  const [formQtyMap, setFormQtyMap] = useState<Record<string, number | ''>>({});
  const [formProductSearch, setFormProductSearch] = useState<string>('');
  const [formSelectedOnly, setFormSelectedOnly] = useState<boolean>(false);
  const [submittingForm, setSubmittingForm] = useState<boolean>(false);

  const loadData = async () => {
    try {
      setLoading(true);
      const [pos, custs, prods, rts, lrs, avail] = await Promise.all([
        PreOrderService.getAll(),
        CustomerService.getAll(),
        ProductService.getAll(),
        RouteService.getAll(),
        LorryService.getAll(),
        PreOrderService.getStockAvailability()
      ]);
      setPreOrders(pos);
      setCustomers(custs);
      setProducts(prods.filter(p => !p.isRawMaterial));
      setRoutes(rts);
      setLorries(lrs);
      setStockAvail(avail);
      if (!selectedLorryId && lrs.length > 0) {
        setSelectedLorryId(lrs[0].id);
      }
    } catch (err: any) {
      showToast('error', err.message || 'Failed to load pre-orders');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, []);

  const showToast = (type: 'success' | 'error', text: string) => {
    setToastMessage({ type, text });
    setTimeout(() => setToastMessage(null), 4500);
  };

  // Stock availability lookup map
  const availMap = useMemo(() => {
    const m = new Map<string, StockAvailItem>();
    stockAvail.forEach(a => m.set(a.productId, a));
    return m;
  }, [stockAvail]);

  // Only products with > 0 available stock can be pre-ordered
  const inStockProducts = useMemo(() => {
    return products.filter(p => {
      const av = availMap.get(p.id);
      return (av ? av.availableForPreOrder : p.currentStock) > 0;
    });
  }, [products, availMap]);

  // Status buckets
  const pendingOrders = useMemo(() => preOrders.filter(p => p.status === 'PENDING'), [preOrders]);
  const loadedOrders = useMemo(() => preOrders.filter(p => p.status === 'LOADED'), [preOrders]);
  const fulfilledOrders = useMemo(() => preOrders.filter(p => p.status === 'FULFILLED'), [preOrders]);

  // Auto-select pending orders matching the chosen lorry's route when switching lorry or entering Step 2
  useEffect(() => {
    const lorry = lorries.find(l => l.id === selectedLorryId);
    if (!lorry) return;
    const matching = pendingOrders
      .filter(po => !lorry.routeId || po.routeId === lorry.routeId || po.customer?.routeId === lorry.routeId)
      .map(po => po.id);
    setSelectedPreOrderIds(matching);
  }, [selectedLorryId, pendingOrders.length]);

  // Filtered Step 1 list
  const filteredPending = useMemo(() => {
    const fromTs = dateTimeFrom ? new Date(dateTimeFrom).getTime() : null;
    const toTs = dateTimeTo ? new Date(dateTimeTo).getTime() : null;

    return pendingOrders.filter(po => {
      if (routeFilter !== 'ALL' && (po.routeId || po.customer?.routeId) !== routeFilter) return false;
      if (fromTs || toTs) {
        const createdTs = new Date(po.createdAt).getTime();
        if (fromTs && createdTs < fromTs) return false;
        if (toTs && createdTs > toTs) return false;
      }
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase().trim();
        const matchNum = po.preOrderNumber.toLowerCase().includes(q);
        const matchCust = (po.customer?.name || '').toLowerCase().includes(q) || (po.customer?.code || '').toLowerCase().includes(q);
        const matchItem = po.items.some(i => i.product?.name.toLowerCase().includes(q));
        if (!matchNum && !matchCust && !matchItem) return false;
      }
      return true;
    });
  }, [pendingOrders, routeFilter, dateTimeFrom, dateTimeTo, searchQuery]);

  // Item-wise summary for Step 1
  const itemWiseSummary = useMemo(() => {
    const map = new Map<string, { productId: string; name: string; sku: string; unit: string; totalQty: number; totalValue: number; orderCount: number; avail: number }>();
    filteredPending.forEach(po => {
      const seen = new Set<string>();
      po.items.forEach(item => {
        const prod = products.find(p => p.id === item.productId) || item.product;
        const av = availMap.get(item.productId)?.availableForPreOrder ?? (prod?.currentStock || 0);
        const cur = map.get(item.productId);
        if (cur) {
          cur.totalQty += item.quantity;
          cur.totalValue += item.lineTotal;
          if (!seen.has(item.productId)) {
            cur.orderCount += 1;
            seen.add(item.productId);
          }
        } else {
          seen.add(item.productId);
          map.set(item.productId, {
            productId: item.productId,
            name: prod?.name || 'Item',
            sku: prod?.sku || '',
            unit: prod?.unit || 'Units',
            totalQty: item.quantity,
            totalValue: item.lineTotal,
            orderCount: 1,
            avail: av
          });
        }
      });
    });
    return Array.from(map.values()).sort((a, b) => b.totalQty - a.totalQty);
  }, [filteredPending, products, availMap]);

  // Step 2: Aggregated picking list for selected pre-orders
  const morningPickingList = useMemo(() => {
    const selectedSet = new Set(selectedPreOrderIds);
    const map = new Map<string, { productId: string; name: string; sku: string; unit: string; qty: number; warehouseStock: number }>();
    pendingOrders
      .filter(po => selectedSet.has(po.id))
      .forEach(po => {
        po.items.forEach(item => {
          const prod = products.find(p => p.id === item.productId) || item.product;
          const cur = map.get(item.productId);
          if (cur) {
            cur.qty += item.quantity;
          } else {
            map.set(item.productId, {
              productId: item.productId,
              name: prod?.name || 'Item',
              sku: prod?.sku || '',
              unit: prod?.unit || 'Units',
              qty: item.quantity,
              warehouseStock: prod?.currentStock || 0
            });
          }
        });
      });
    return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
  }, [selectedPreOrderIds, pendingOrders, products]);

  const hasShortageInLoad = morningPickingList.some(item => item.warehouseStock < item.qty);

  // Full bundles and loose bottles in each list (only bottle sizes that come in bundles)
  const bundlesText = (t: { bundles: number; singles: number }) =>
    `${t.bundles} bundle${t.bundles === 1 ? '' : 's'}${t.singles > 0 ? ` + ${t.singles} single${t.singles === 1 ? '' : 's'}` : ''}`;
  const itemWiseBundleTotals = useMemo(
    () => bundleTotals(itemWiseSummary.map(r => ({ qty: r.totalQty, name: r.name }))),
    [itemWiseSummary]
  );
  const pickingBundleTotals = useMemo(
    () => bundleTotals(morningPickingList.map(r => ({ qty: r.qty, name: r.name }))),
    [morningPickingList]
  );

  // Handlers
  const handleCreatePreOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formCustomerId) return showToast('error', 'Please select a customer.');
    const validRows = Object.entries(formQtyMap)
      .filter(([, qty]) => Number(qty) > 0)
      .map(([productId, qty]) => {
        const prod = products.find(p => p.id === productId);
        return { productId, quantity: Number(qty), unitPrice: prod?.unitPrice || 0 };
      });
    if (validRows.length === 0) return showToast('error', 'Please enter a quantity for at least one in-stock product.');

    try {
      setSubmittingForm(true);
      await PreOrderService.create({
        customerId: formCustomerId,
        deliveryDate: formDeliveryDate || undefined,
        source: 'OFFICE',
        notes: formNotes.trim() || undefined,
        items: validRows
      });
      showToast('success', 'Pre-order booked against available stock.');
      setShowCreateModal(false);
      setFormCustomerId('');
      setFormNotes('');
      setFormDeliveryDate(getTomorrowInputDate());
      setFormQtyMap({});
      setFormProductSearch('');
      setFormSelectedOnly(false);
      loadData();
    } catch (err: any) {
      showToast('error', err.response?.data?.error || err.message || 'Failed to create pre-order');
    } finally {
      setSubmittingForm(false);
    }
  };

  const openEditPreOrder = async (po: PreOrder) => {
    const confirmed = po.status === 'FULFILLED';
    if (confirmed) {
      // Only while the lorry trip is open: its bill is cancelled and the goods go back on the lorry
      try {
        const r = await PreOrderService.editLimits(po.id);
        if (r.place === 'settled') {
          showToast('error', 'This lorry trip is already settled, so the delivery cannot be changed here. Cancel the bill from its invoice and enter a new bill instead.');
          return;
        }
        setEditLorryLimits(r.limits);
        setEditStockSplit({ lorry: r.lorry || {}, warehouse: r.warehouse || {} });
        const b = r.bill;
        setEditOldBill(b ? { orderNumber: b.orderNumber, paymentMethod: b.paymentMethod, appliedCreditAmount: b.appliedCreditAmount || 0, laterPaid: b.laterPaid || 0 } : null);
        const m = (b && ['CASH', 'PARTIAL', 'CHEQUE', 'CREDIT'].includes(b.paymentMethod) ? b.paymentMethod : 'CASH') as EditPayMethod;
        setEditPay({
          method: m,
          cash: m === 'PARTIAL' && b ? String(b.cashReceived || '') : '',
          chequeNo: b?.chequeNumber || '',
          bank: b?.bankName || '',
          chequeDate: b?.chequeDate ? new Date(b.chequeDate).toLocaleDateString('en-CA') : new Date().toLocaleDateString('en-CA'),
          useCredit: true
        });
      } catch (err: any) {
        showToast('error', err.response?.data?.error || 'Could not read the lorry stock.');
        return;
      }
    } else {
      setEditLorryLimits(null);
    }
    setEditTarget(po);
    if (po.status === 'LOADED') {
      PreOrderService.editLimits(po.id)
        .then(r => {
          setEditLorryLimits(r.limits);
          setEditStockSplit({ lorry: r.lorry || {}, warehouse: r.warehouse || {} });
        })
        .catch(err => showToast('error', err.response?.data?.error || 'Could not read the lorry stock.'));
    }
    // A confirmed pre-order starts from what was delivered (rejected items already went back)
    setEditLines(po.items.filter(it => !confirmed || (it.deliveredQty || 0) > 0).map(it => {
      const prod = products.find(p => p.id === it.productId) || it.product;
      return {
        productId: it.productId,
        name: prod?.name || 'Item',
        unit: prod?.unit || 'Units',
        quantity: String(confirmed ? it.deliveredQty : it.quantity),
        unitPrice: String(it.unitPrice ?? 0),
        // A rupee discount is kept as rupees; otherwise the percentage
        discPct: (it.discountPercent || 0) > 0 ? String(it.discountPercent) : '',
        discAmt: (it.discountPercent || 0) > 0 ? '' : (it.discountAmount || 0) > 0 ? String(it.discountAmount) : ''
      };
    }));
    setEditBillDisc((po.discountAmount || 0) > 0 ? String(Math.round((po.discountAmount || 0) * 100) / 100) : '');
    setEditNotes(po.notes || '');
    setEditDeliveryDate(po.deliveryDate ? new Date(po.deliveryDate).toISOString().slice(0, 10) : '');
    setEditAddProductId('');
  };

  // Most this pre-order can take of a product: stock still free, plus what this pre-order already holds
  const editMaxQty = (productId: string) => {
    // Loaded: the lorry's stock (it already includes what this order holds)
    if (editTarget?.status === 'LOADED' || editTarget?.status === 'FULFILLED') return editLorryLimits?.[productId] ?? 0;
    const held = editTarget?.items.filter(i => i.productId === productId).reduce((s, i) => s + i.quantity, 0) || 0;
    const prod = products.find(p => p.id === productId);
    const free = availMap.get(productId)?.availableForPreOrder ?? (prod?.currentStock || 0);
    return Math.max(0, free) + held;
  };

  const editLineMoney = (l: EditLine) => {
    const qty = Math.max(0, parseInt(l.quantity, 10) || 0);
    const price = Math.max(0, parseFloat(l.unitPrice) || 0);
    const gross = qty * price;
    const amt = parseFloat(l.discAmt) || 0;
    const pct = Math.max(0, Math.min(100, parseFloat(l.discPct) || 0));
    const disc = amt > 0 ? Math.min(gross, amt) : (gross * pct) / 100;
    return { gross, disc, total: Math.max(0, gross - disc) };
  };

  const editSubtotal = editLines.reduce((s, l) => s + editLineMoney(l).total, 0);
  const editBillDiscValue = Math.min(editSubtotal, Math.max(0, parseFloat(editBillDisc) || 0));
  const editGrandTotal = Math.max(0, editSubtotal - editBillDiscValue);
  // Shop credit for the new bill: what it holds now plus what the old bill used (given back when it is cancelled)
  const editCreditHeld = editTarget?.status === 'FULFILLED'
    ? (editTarget.customer?.returnCreditBalance || 0) + (editOldBill?.appliedCreditAmount || 0) + (editOldBill?.laterPaid || 0)
    : 0;
  const editCreditApplied = editPay.useCredit ? Math.min(editCreditHeld, editGrandTotal) : 0;
  const editPayable = Math.max(0, editGrandTotal - editCreditApplied);

  const updateEditLine = (productId: string, patch: Partial<EditLine>) =>
    setEditLines(prev => prev.map(l => (l.productId === productId ? { ...l, ...patch } : l)));

  const handleSaveEdit = async () => {
    if (!editTarget) return;
    if (editLines.length === 0) return showToast('error', 'Keep at least one item. To drop the whole order, cancel the pre-order instead.');
    for (const l of editLines) {
      const qty = parseInt(l.quantity, 10) || 0;
      if (qty <= 0) return showToast('error', `Enter a quantity of at least 1 for ${l.name}, or remove it.`);
      const max = editMaxQty(l.productId);
      if (qty > max) return showToast('error', editTarget.status !== 'PENDING'
        ? `Only ${max} ${l.unit} of ${l.name} are available (lorry and warehouse together).`
        : `Only ${max} ${l.unit} of ${l.name} can be pre-ordered.`);
      if ((parseFloat(l.unitPrice) || 0) < 0) return showToast('error', `The price for ${l.name} cannot be below zero.`);
    }
    const editedItems = editLines.map(l => {
      const amt = parseFloat(l.discAmt) || 0;
      return {
        productId: l.productId,
        quantity: parseInt(l.quantity, 10) || 0,
        unitPrice: Math.max(0, parseFloat(l.unitPrice) || 0),
        discountAmount: amt > 0 ? amt : 0,
        discountPercent: amt > 0 ? 0 : Math.max(0, Math.min(100, parseFloat(l.discPct) || 0))
      };
    });
    if (editTarget.status === 'FULFILLED') {
      const pay = editPay;
      const cashNow = parseFloat(pay.cash);
      if (pay.method === 'PARTIAL') {
        if (!Number.isFinite(cashNow) || cashNow <= 0) return showToast('error', 'Enter the cash received now.');
        if (cashNow >= editPayable) return showToast('error', 'That covers the whole bill. Choose Cash instead of partial payment.');
      }
      if (pay.method === 'CHEQUE' && !pay.chequeNo.trim()) return showToast('error', 'Enter the cheque number.');
      const payLabel = { CASH: 'Cash', PARTIAL: `Partial (${formatMoney(cashNow || 0)} cash)`, CHEQUE: `Cheque ${pay.chequeNo.trim()}`, CREDIT: 'Credit (unpaid)' }[pay.method];
      if (!window.confirm(`Change bill ${editOldBill?.orderNumber || ''} of ${editTarget.preOrderNumber}?\n\nThe bill is made again with these items for ${formatMoney(editPayable)}, paid by ${payLabel}. It keeps its bill number and date; the old copy is kept as cancelled.`)) return;
      let reopened: PreOrder | null = null;
      let notesOut: string[] = [];
      try {
        setSavingEdit(true);
        const res = await PreOrderService.reopen(editTarget.id, { items: editedItems, discountAmount: editBillDiscValue, notes: editNotes.trim() });
        reopened = res.preOrder;
        notesOut = res.cancellationNotes || [];
        const made = await PreOrderService.confirm(reopened.id, {
          items: reopened.items.map(i => ({ productId: i.productId, deliveredQty: i.quantity })),
          paymentMethod: pay.method,
          ...(pay.method === 'PARTIAL' ? { cashReceived: cashNow } : {}),
          ...(pay.method === 'CHEQUE' ? { chequeNumber: pay.chequeNo.trim(), bankName: pay.bank.trim() || undefined, chequeDate: pay.chequeDate || undefined } : {}),
          applyReturnCredit: pay.useCredit && editCreditHeld > 0,
          notes: 'Bill changed from Confirmed History'
        });
        setEditTarget(null);
        // Money already paid on the old bill went to shop credit; when this bill took that credit, say so instead
        const creditUsed = made.order?.appliedCreditAmount || 0;
        const shown = creditUsed > 0 ? notesOut.filter(n => !/added to the shop's return credit/.test(n)) : notesOut;
        if (creditUsed > 0) shown.push(`${formatMoney(creditUsed)} shop credit taken off the bill.`);
        const extra = shown.length ? ` ${shown.join(' ')}` : '';
        const oldNo = editOldBill?.orderNumber || '';
        const newNo = made.order?.orderNumber || '';
        const amount = formatMoney(made.order?.netTotal ?? editPayable);
        showToast('success', (newNo && newNo === oldNo
          ? `Bill ${newNo} changed (${amount}).`
          : `Bill ${oldNo} replaced by ${newNo || 'a new bill'} (${amount}).`) + extra);
        await loadData();
      } catch (err: any) {
        const msg = err.response?.data?.error || err.message || 'Could not change the confirmed pre-order';
        if (reopened) {
          // Changes saved and old bill cancelled, but the new bill was not made: finish it by hand
          setEditTarget(null);
          showToast('error', `Old bill cancelled, but the new bill was not made: ${msg} Press Confirm Delivery to finish.`);
          setConfirmTab('AWAITING');
          await loadData();
          openConfirmModal(reopened);
        } else {
          showToast('error', msg);
        }
      } finally {
        setSavingEdit(false);
      }
      return;
    }
    try {
      setSavingEdit(true);
      await PreOrderService.update(editTarget.id, {
        items: editLines.map(l => {
          const amt = parseFloat(l.discAmt) || 0;
          return {
            productId: l.productId,
            quantity: parseInt(l.quantity, 10) || 0,
            unitPrice: Math.max(0, parseFloat(l.unitPrice) || 0),
            discountAmount: amt > 0 ? amt : 0,
            discountPercent: amt > 0 ? 0 : Math.max(0, Math.min(100, parseFloat(l.discPct) || 0))
          };
        }),
        discountAmount: editBillDiscValue,
        notes: editNotes.trim(),
        deliveryDate: editDeliveryDate || undefined
      });
      showToast('success', `${editTarget.preOrderNumber} updated.`);
      setEditTarget(null);
      loadData();
    } catch (err: any) {
      showToast('error', err.response?.data?.error || err.message || 'Could not save the changes');
    } finally {
      setSavingEdit(false);
    }
  };

  const handleCancelPreOrder = async (id: string) => {
    if (!window.confirm('Cancel this pre-order and release reserved stock?')) return;
    try {
      await PreOrderService.cancel(id, 'Cancelled from Pre-Order console');
      showToast('success', 'Pre-order cancelled and stock released.');
      loadData();
    } catch (err: any) {
      showToast('error', err.response?.data?.error || err.message || 'Error cancelling pre-order');
    }
  };

  const handleTogglePreOrderSelection = (id: string) => {
    setSelectedPreOrderIds(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));
  };

  const handlePrintMorningPickingList = () => {
    if (morningPickingList.length === 0) return;
    const lorry = lorries.find(l => l.id === selectedLorryId);
    const totalUnits = morningPickingList.reduce((sum, i) => sum + i.qty, 0);

    printHtml(`
      <html>
        <head>
          <title>Morning Lorry Load Summary - ${lorry?.vehicleNumber || 'Lorry'}</title>
          <style>
            body { font-family: Arial, sans-serif; padding: 24px; color: #0f172a; font-size: 12px; }
            .header { display: flex; align-items: center; justify-content: space-between; border: 1px solid #cbd5e1; padding: 14px 18px; margin-bottom: 16px; }
            .header-left { display: flex; flex-direction: column; align-items: center; }
            .header-left img { width: 52px; height: 52px; object-fit: contain; }
            .header-center { flex: 1; text-align: center; }
            .header-center h1 { margin: 0; font-size: 16px; letter-spacing: 0.5px; }
            .header-center p { margin: 2px 0; font-size: 11px; color: #334155; }
            .title { text-align: center; font-size: 14px; font-weight: bold; text-transform: uppercase; margin: 10px 0 14px; letter-spacing: 0.6px; }
            .meta { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 24px; border: 1px solid #1e293b; border-radius: 8px; padding: 10px 14px; margin-bottom: 16px; }
            .meta div { font-size: 11px; }
            table { width: 100%; border-collapse: collapse; margin-top: 8px; }
            th, td { border: 1px solid #1e293b; padding: 7px 10px; text-align: left; }
            th { background: #f8fafc; font-size: 11px; text-transform: uppercase; }
            .num { text-align: right; font-family: monospace; font-weight: bold; }
            .center { text-align: center; font-family: monospace; }
            .total-row td { background: #f1f5f9; font-weight: bold; }
            .sigs { display: flex; justify-content: space-between; margin-top: 48px; padding: 0 24px; }
            .sig-box { text-align: center; width: 180px; border-top: 1px dotted #475569; padding-top: 6px; font-size: 11px; }
          </style>
        </head>
        <body>
          <div class="header">
            <div class="header-left">
              <img src="${window.location.origin}/pepsi-logo.png" alt="Pepsi" />
              <span style="font-size:10px;font-weight:bold;">pepsi</span>
            </div>
            <div class="header-center">
              <h1>SURIYA SRI HOLDINGS PVT LTD</h1>
              <p>431 MADAWALA ROAD, NAWAYALATHENNA KATUGASTOTA</p>
              <p>Tel: 077 022 2802 / 077 161 6370 / 075 777 8222 | Email: suriyasriholdings@gmail.com</p>
            </div>
          </div>
          <div class="title">Morning Lorry Load — Item-Wise Summary</div>
          <div class="meta">
            <div><strong>Lorry:</strong> ${lorry?.vehicleNumber || 'N/A'} (${lorry?.driverName || 'Driver'})</div>
            <div><strong>Date &amp; Time:</strong> ${new Date().toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true })}</div>
            <div><strong>Route:</strong> ${lorry?.route?.name || 'All Routes'}</div>
            <div><strong>Selected Pre-Orders:</strong> ${selectedPreOrderIds.length} Orders</div>
            ${loadNotes ? `<div style="grid-column: span 2;"><strong>Dispatch Note:</strong> ${loadNotes}</div>` : ''}
          </div>
          <table>
            <thead>
              <tr>
                <th class="center" style="width:36px;">#</th>
                <th>SKU</th>
                <th>Product Name</th>
                <th class="num">Load Qty</th>
                <th class="center">Bundles</th>
                <th class="num">Warehouse Stock</th>
              </tr>
            </thead>
            <tbody>
              ${morningPickingList.map((item, idx) => `
                <tr>
                  <td class="center">${idx + 1}</td>
                  <td style="font-family:monospace;">${item.sku || '—'}</td>
                  <td><strong>${item.name}</strong></td>
                  <td class="num">${item.qty} ${item.unit}</td>
                  <td class="center"><strong>${bundleText(item.qty, item.name)}</strong></td>
                  <td class="num">${item.warehouseStock} ${item.unit}</td>
                </tr>
              `).join('')}
              <tr class="total-row">
                <td colspan="3" style="text-align:right;">TOTAL ITEMS: ${morningPickingList.length} SKUs</td>
                <td class="num">${totalUnits} Units</td>
                <td class="center">${bundlesText(pickingBundleTotals)}</td>
                <td></td>
              </tr>
            </tbody>
          </table>
          <div class="sigs">
            <div class="sig-box">Storekeeper Signature</div>
            <div class="sig-box">Driver / Rep Signature</div>
          </div>
        </body>
      </html>
    `);
  };

  const handlePrintItemSummary = () => {
    if (itemWiseSummary.length === 0) return;

    const selectedRouteName =
      routeFilter === 'ALL'
        ? 'All Routes'
        : routes.find(r => r.id === routeFilter)?.name || 'Filtered Route';
    const totalQtySum = itemWiseSummary.reduce((s, r) => s + r.totalQty, 0);
    const totalValueSum = itemWiseSummary.reduce((s, r) => s + r.totalValue, 0);

    const rowsHtml = itemWiseSummary
      .map(
        (row, idx) => `
      <tr>
        <td style="text-align:center;">${idx + 1}</td>
        <td>
          <strong>${row.name}</strong>
          <div style="font-size:10px;color:#666;font-family:monospace;">${row.sku || ''}</div>
        </td>
        <td style="text-align:center;">${row.orderCount}</td>
        <td style="text-align:center;font-family:monospace;font-weight:700;">${row.totalQty} ${row.unit}</td>
        <td style="text-align:center;font-weight:700;">${bundleText(row.totalQty, row.name)}</td>
        <td style="text-align:center;font-family:monospace;color:#047857;">${row.avail} ${row.unit}</td>
        <td style="text-align:right;font-family:monospace;font-weight:700;">${formatMoney(row.totalValue)}</td>
      </tr>`
      )
      .join('');

    printHtml(`
      <!DOCTYPE html>
      <html>
        <head>
          <title>Pre-Order By Item Summary</title>
          <style>
            @page { size: A4 portrait; margin: 12mm; }
            body { font-family: Arial, Helvetica, sans-serif; color: #111; font-size: 12px; margin: 0; }
            .header { display: flex; justify-content: space-between; align-items: flex-end; border-bottom: 2px solid #111; padding-bottom: 8px; margin-bottom: 12px; }
            .title { font-size: 18px; font-weight: 800; letter-spacing: 0.4px; }
            .sub { font-size: 11px; color: #555; margin-top: 2px; }
            .meta { text-align: right; font-size: 11px; color: #444; }
            table { width: 100%; border-collapse: collapse; margin-top: 8px; }
            th, td { border: 1px solid #d1d5db; padding: 7px 8px; }
            th { background: #f3f4f6; font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.4px; color: #374151; }
            tfoot td { background: #f9fafb; font-weight: 800; border-top: 2px solid #111; }
          </style>
        </head>
        <body>
          <div class="header">
            <div>
              <div class="title">SURIYA SRI HOLDINGS Pvt Ltd</div>
              <div class="sub">Pending Pre-Orders — By Item Summary</div>
            </div>
            <div class="meta">
              <div><strong>Route:</strong> ${selectedRouteName}</div>
              ${dateTimeFrom || dateTimeTo
                ? `<div><strong>Period:</strong> ${dateTimeFrom ? new Date(dateTimeFrom).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true }) : 'Start'} – ${dateTimeTo ? new Date(dateTimeTo).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true }) : 'Now'}</div>`
                : ''}
              ${searchQuery.trim() ? `<div><strong>Search:</strong> ${searchQuery.trim().replace(/</g, '&lt;')}</div>` : ''}
              <div><strong>Printed:</strong> ${new Date().toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true })}</div>
            </div>
          </div>
          <table>
            <thead>
              <tr>
                <th style="width:36px;text-align:center;">#</th>
                <th style="text-align:left;">Product</th>
                <th style="text-align:center;">Orders</th>
                <th style="text-align:center;">Pre-Ordered Qty</th>
                <th style="text-align:center;">Bundles</th>
                <th style="text-align:center;">Remaining Free Stock</th>
                <th style="text-align:right;">Est. Value</th>
              </tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
            <tfoot>
              <tr>
                <td colspan="3" style="text-align:right;">TOTAL (${itemWiseSummary.length} items)</td>
                <td style="text-align:center;font-family:monospace;">${totalQtySum} units</td>
                <td style="text-align:center;">${bundlesText(itemWiseBundleTotals)}</td>
                <td></td>
                <td style="text-align:right;font-family:monospace;">${formatMoney(totalValueSum)}</td>
              </tr>
            </tfoot>
          </table>
        </body>
      </html>
    `);
  };

  const handlePrintPreOrderA4 = (po: PreOrder) => {

    const itemsSubtotal = po.items.reduce((s, it) => s + Number(it.lineTotal || 0), 0);
    const billDisc = Number(po.discountAmount || 0);
    const netTotal = Math.max(0, itemsSubtotal - billDisc);

    printHtml(`
      <html>
        <head>
          <title>Pre-Order Bill - ${po.preOrderNumber}</title>
          <style>
            @page { size: A4; margin: 12mm; }
            body { font-family: Arial, sans-serif; color: #0f172a; font-size: 12px; margin: 0; padding: 12px; }
            .header-box { border: 1px solid #cbd5e1; padding: 14px 18px; display: flex; align-items: center; justify-content: space-between; margin-bottom: 14px; }
            .logo-col { display: flex; flex-direction: column; align-items: center; padding-left: 6px; }
            .logo-col img { width: 58px; height: 58px; object-fit: contain; }
            .logo-col span { font-size: 11px; font-weight: 600; margin-top: 2px; }
            .company-col { flex: 1; text-align: center; }
            .company-col h1 { margin: 0; font-size: 17px; font-weight: 900; letter-spacing: 0.5px; }
            .company-col p { margin: 2px 0; font-size: 11px; font-weight: bold; color: #0f172a; }
            .info-box { border: 1px solid #1e293b; border-radius: 10px; padding: 12px 14px; display: flex; gap: 14px; margin-bottom: 14px; }
            .stamp-box { width: 38px; border: 1px solid #334155; flex-shrink: 0; }
            .info-grid { flex: 1; display: grid; grid-template-columns: 1fr 1fr; gap: 6px 28px; font-size: 11.5px; }
            .field { display: flex; align-items: baseline; gap: 6px; }
            .field-val { flex: 1; border-bottom: 1px dotted #64748b; padding-bottom: 2px; font-weight: 600; }
            .field-val.solid { border-bottom: 1px solid #475569; font-weight: 800; }
            table { width: 100%; border-collapse: collapse; border: 1px solid #1e293b; margin-bottom: 14px; }
            th, td { border-right: 1px solid #1e293b; border-bottom: 1px solid #cbd5e1; padding: 3px 8px; font-size: 11.5px; line-height: 1.25; }
            th { padding: 5px 8px; }
            tr { page-break-inside: avoid; }
            th { border-bottom: 1px solid #1e293b; font-size: 11px; font-weight: 800; text-transform: uppercase; background: #fff; }
            td:last-child, th:last-child { border-right: none; }
            .qty { text-align: center; font-weight: bold; color: #881337; }
            .num { text-align: right; font-family: monospace; }
            .center { text-align: center; font-family: monospace; }
            .summary-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; margin-bottom: 14px; }
            .card { border: 1px solid #cbd5e1; border-radius: 10px; padding: 12px 14px; font-size: 11.5px; }
            .card-title { font-size: 10.5px; font-weight: bold; color: #64748b; text-transform: uppercase; border-bottom: 1px solid #f1f5f9; padding-bottom: 5px; margin-bottom: 8px; }
            .row { display: flex; justify-content: space-between; margin-bottom: 6px; font-weight: 600; }
            .total-row { display: flex; justify-content: space-between; border-top: 1px solid #e2e8f0; padding-top: 8px; margin-top: 6px; font-weight: 900; font-size: 14px; }
            .terms { padding-left: 18px; font-size: 11px; margin: 10px 0 24px; }
            .sigs { display: flex; justify-content: space-between; padding: 24px 24px 0; text-align: center; font-size: 11px; }
            .sig { width: 170px; border-top: 1px dotted #475569; padding-top: 5px; }
            .footer { text-align: center; font-size: 10px; color: #64748b; margin-top: 20px; }
          </style>
        </head>
        <body>
          <div class="header-box">
            <div class="logo-col">
              <img src="${window.location.origin}/pepsi-logo.png" alt="Pepsi" />
              <span>pepsi</span>
            </div>
            <div class="company-col">
              <h1>SURIYA SRI HOLDINGS PVT LTD</h1>
              <p>431 MADAWALA ROAD, NAWAYALATHENNA KATUGASTOTA</p>
              <p>Tel: 077 022 2802 / 077 161 6370 / 075 777 8222</p>
              <p>Email: suriyasriholdings@gmail.com</p>
            </div>
          </div>

          <div class="info-box">
            <div class="stamp-box"></div>
            <div class="info-grid">
              <div class="field"><span>Name :</span><span class="field-val">${po.customer?.name || ''}</span></div>
              <div class="field"><span>Order Date :</span><span class="field-val">${new Date(po.createdAt).toLocaleDateString('en-GB')}</span></div>
              <div class="field"><span>Address :</span><span class="field-val">${po.customer?.deliveryAddress || po.customer?.city || ''}</span></div>
              <div class="field"><span>Tel :</span><span class="field-val">${po.customer?.phone || ''}</span></div>
              <div class="field"><span>Route :</span><span class="field-val">${po.customer?.route?.name || 'General'}</span></div>
              <div class="field"><span>Pre-Order No :</span><span class="field-val solid">${po.preOrderNumber}</span></div>
              <div class="field"><span>Delivery :</span><span class="field-val">${po.deliveryDate ? new Date(po.deliveryDate).toLocaleDateString('en-GB') : 'Tomorrow'}</span></div>
              <div class="field"><span>Status :</span><span class="field-val">${po.status}</span></div>
            </div>
          </div>

          <table>
            <thead>
              <tr>
                <th style="text-align:left;">ITEM</th>
                <th class="center">QTY</th>
                <th class="center">BILLING PRICE</th>
                <th class="center">ITEM DISCOUNT</th>
                <th class="num">TOTAL</th>
              </tr>
            </thead>
            <tbody>
              ${po.items.map(item => `
                <tr>
                  <td><strong>${item.product?.name || 'Item'}</strong></td>
                  <td class="qty">${item.quantity} ${item.product?.unit || 'Units'}</td>
                  <td class="center">${Number(item.unitPrice || 0).toFixed(2)}</td>
                  <td class="center">${Number(item.discountAmount || 0).toFixed(2)}</td>
                  <td class="num"><strong>${Number(item.lineTotal || 0).toFixed(2)}</strong></td>
                </tr>
              `).join('')}
            </tbody>
          </table>

          <div class="summary-grid">
            <div class="card">
              <div class="card-title">PRE-ORDER NOTES</div>
              <div>${po.notes || 'Standard scheduled pre-order delivery.'}</div>
            </div>
            <div class="card">
              <div class="card-title">PRE-ORDER SUMMARY</div>
              <div class="row"><span>Line Subtotal</span><span style="font-family:monospace;">${formatMoney(itemsSubtotal)}</span></div>
              ${billDisc > 0 ? `<div class="row" style="color:#047857;"><span>Bill Discount</span><span style="font-family:monospace;">-${formatMoney(billDisc)}</span></div>` : ''}
              <div class="total-row"><span>EST. TOTAL VALUE</span><span style="font-family:monospace;">${formatMoney(netTotal)}</span></div>
            </div>
          </div>

          <ul class="terms">
            <li>Pre-Order Booking Slip — Subject to final delivery confirmation</li>
            <li>Credit Payment for all goods shall be made No later than 14 days</li>
          </ul>

          <div class="sigs">
            <div class="sig">Customer Signature<br/>Rubber Stamp</div>
            <div class="sig">P.S.R / Rep Signature</div>
          </div>

          <div class="footer">Powered by J&amp;co Software Solutions - 0770654279</div>
        </body>
      </html>
    `);
  };

  const handleLoadLorry = async () => {
    if (!selectedLorryId) return showToast('error', 'Please select a lorry.');
    if (selectedPreOrderIds.length === 0) return showToast('error', 'Select at least one pre-order to load.');
    if (hasShortageInLoad) return showToast('error', 'Insufficient warehouse stock for one or more items.');

    try {
      setLoadingLorry(true);
      const res = await PreOrderService.loadLorry({
        lorryId: selectedLorryId,
        preOrderIds: selectedPreOrderIds,
        notes: loadNotes.trim() || undefined
      });
      showToast('success', `Loaded ${res.totalUnitsLoaded} units (${res.loadedPreOrdersCount} pre-orders) onto lorry (${res.loadingNumber}).`);
      setLoadNotes('');
      await loadData();
      setActiveStep('CONFIRM');
    } catch (err: any) {
      showToast('error', err.response?.data?.error || err.message || 'Failed to load lorry');
    } finally {
      setLoadingLorry(false);
    }
  };

  const openConfirmModal = (po: PreOrder) => {
    const init: Record<string, number> = {};
    po.items.forEach(item => {
      init[item.productId] = item.quantity;
    });
    setConfirmQuantities(init);
    setConfirmPaymentMethod('CASH');
    setConfirmCashAmount('');
    setConfirmChequeNumber('');
    setConfirmChequeBank('');
    setConfirmChequeDate(new Date().toLocaleDateString('en-CA'));
    setConfirmNotes('');
    setConfirmUseCredit(true);
    setConfirmTarget(po);
  };

  const handleConfirmSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!confirmTarget) return;
    const partialCash = parseFloat(confirmCashAmount);
    if (confirmPaymentMethod === 'PARTIAL') {
      if (isNaN(partialCash) || partialCash <= 0) {
        showToast('error', 'Enter the cash amount received now.');
        return;
      }
      if (partialCash >= confirmPayable) {
        showToast('error', 'That covers the whole bill. Choose CASH instead of partial payment.');
        return;
      }
    }
    if (confirmPaymentMethod === 'CHEQUE' && !confirmChequeNumber.trim()) {
      showToast('error', 'Enter the cheque number.');
      return;
    }
    try {
      setSubmittingConfirm(true);
      const payloadItems = confirmTarget.items.map(item => ({
        productId: item.productId,
        deliveredQty: confirmQuantities[item.productId] ?? item.quantity
      }));
      const res = await PreOrderService.confirm(confirmTarget.id, {
        items: payloadItems,
        paymentMethod: confirmPaymentMethod,
        ...(confirmPaymentMethod === 'PARTIAL' ? { cashReceived: partialCash } : {}),
        ...(confirmPaymentMethod === 'CHEQUE'
          ? {
              chequeNumber: confirmChequeNumber.trim(),
              bankName: confirmChequeBank.trim() || undefined,
              chequeDate: confirmChequeDate || undefined
            }
          : {}),
        notes: confirmNotes.trim() || undefined,
        applyReturnCredit: confirmCreditApplied > 0
      });
      const billInfo = res.order?.orderNumber ? ` (Sale ${res.order.orderNumber} created)` : '';
      if (res.totalRejected > 0) {
        showToast('success', `Confirmed ${res.totalDelivered} delivered${billInfo}. ${res.totalRejected} rejected returned to stock.`);
      } else {
        showToast('success', `Confirmed all ${res.totalDelivered} items delivered${billInfo}.`);
      }
      setConfirmTarget(null);
      loadData();
    } catch (err: any) {
      showToast('error', err.response?.data?.error || err.message || 'Failed to confirm pre-order');
    } finally {
      setSubmittingConfirm(false);
    }
  };

  // Bill amount for the accepted quantities (same sum the server uses: line discounts, then bill discount)
  const confirmBillTotal = useMemo(() => {
    if (!confirmTarget) return 0;
    let sum = 0;
    confirmTarget.items.forEach(it => {
      const accepted = confirmQuantities[it.productId] ?? it.quantity;
      const unitDisc = it.quantity > 0 ? (it.discountAmount || 0) / it.quantity : 0;
      sum += Math.max(0, accepted * it.unitPrice - unitDisc * accepted);
    });
    const pct = confirmTarget.discountPercentage || 0;
    const billDisc = pct > 0 ? (sum * pct) / 100 : Math.min(sum, confirmTarget.discountAmount || 0);
    return Math.max(0, sum - billDisc);
  }, [confirmTarget, confirmQuantities]);

  // Credit the shop holds (credit notes, earlier returns), taken off this bill unless unticked
  const confirmCreditHeld = confirmTarget?.customer?.returnCreditBalance || 0;
  const confirmCreditApplied = confirmUseCredit ? Math.min(confirmCreditHeld, confirmBillTotal) : 0;
  const confirmPayable = Math.max(0, confirmBillTotal - confirmCreditApplied);

  const confirmTotalSummary = useMemo(() => {
    if (!confirmTarget) return { ordered: 0, accepted: 0, rejected: 0 };
    let ordered = 0;
    let accepted = 0;
    confirmTarget.items.forEach(it => {
      ordered += it.quantity;
      accepted += confirmQuantities[it.productId] ?? it.quantity;
    });
    return { ordered, accepted, rejected: ordered - accepted };
  }, [confirmTarget, confirmQuantities]);

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-5 space-y-6 pb-20 md:pb-8 animate-fadeIn">
      {/* Toast Notification */}
      {toastMessage && (
        <div
          className={`fixed bottom-5 right-5 z-[70] max-w-md px-4 py-3 rounded-2xl shadow-xl border flex items-center gap-2.5 text-xs font-semibold animate-slideUp ${
            toastMessage.type === 'success'
              ? 'bg-emerald-950 text-emerald-50 border-emerald-700/50'
              : 'bg-rose-950 text-rose-50 border-rose-700/50'
          }`}
        >
          {toastMessage.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          ) : (
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
          )}
          <span>{toastMessage.text}</span>
        </div>
      )}

      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">
            Pre-Order Cycle
          </h1>
          <p className="text-sm text-slate-500 mt-0.5">
            3-step stock-checked booking, morning lorry loading, and evening delivery confirmation.
          </p>
        </div>

        <button
          type="button"
          onClick={async () => {
            setShowCreateModal(true);
            try {
              const avail = await PreOrderService.getStockAvailability();
              setStockAvail(avail);
            } catch {
              // keep existing
            }
          }}
          className="px-4 py-2.5 bg-slate-900 hover:bg-black active:scale-95 text-white rounded-xl text-xs font-semibold flex items-center gap-2 shadow-sm transition-all cursor-pointer self-start sm:self-auto"
        >
          <Plus className="w-4 h-4" />
          <span>New Pre-Order</span>
        </button>
      </div>

      {/* Ultra-Clean 3-Step Workflow Stepper */}
      <div className="bg-white p-1.5 rounded-2xl border border-slate-200/80 shadow-xs grid grid-cols-1 sm:grid-cols-3 gap-1.5">
        <button
          type="button"
          onClick={() => setActiveStep('PRE_ORDER')}
          className={`flex items-center justify-between px-4 py-3 rounded-xl text-left transition-all cursor-pointer ${
            activeStep === 'PRE_ORDER'
              ? 'bg-slate-900 text-white shadow-sm'
              : 'hover:bg-slate-50 text-slate-700'
          }`}
        >
          <div className="flex items-center gap-3">
            <span className={`w-6 h-6 rounded-lg flex items-center justify-center text-xs font-bold ${
              activeStep === 'PRE_ORDER' ? 'bg-white/15 text-white' : 'bg-slate-100 text-slate-600'
            }`}>
              1
            </span>
            <div>
              <div className="text-xs font-bold tracking-tight">Pre-Order</div>
              <div className={`text-xs ${activeStep === 'PRE_ORDER' ? 'text-slate-300' : 'text-slate-500'}`}>
                Book from in-stock items
              </div>
            </div>
          </div>
          <span className={`px-2 py-0.5 rounded-lg text-xs font-mono font-bold ${
            activeStep === 'PRE_ORDER' ? 'bg-white/15 text-white' : 'bg-amber-50 text-amber-700'
          }`}>
            {pendingOrders.length}
          </span>
        </button>

        <button
          type="button"
          onClick={() => setActiveStep('DELIVER')}
          className={`flex items-center justify-between px-4 py-3 rounded-xl text-left transition-all cursor-pointer ${
            activeStep === 'DELIVER'
              ? 'bg-slate-900 text-white shadow-sm'
              : 'hover:bg-slate-50 text-slate-700'
          }`}
        >
          <div className="flex items-center gap-3">
            <span className={`w-6 h-6 rounded-lg flex items-center justify-center text-xs font-bold ${
              activeStep === 'DELIVER' ? 'bg-white/15 text-white' : 'bg-slate-100 text-slate-600'
            }`}>
              2
            </span>
            <div>
              <div className="text-xs font-bold tracking-tight">Deliver (Morning Load)</div>
              <div className={`text-xs ${activeStep === 'DELIVER' ? 'text-slate-300' : 'text-slate-500'}`}>
                Load lorry &amp; dispatch
              </div>
            </div>
          </div>
          <span className={`px-2 py-0.5 rounded-lg text-xs font-mono font-bold ${
            activeStep === 'DELIVER' ? 'bg-white/15 text-white' : 'bg-blue-50 text-blue-700'
          }`}>
            {pendingOrders.length}
          </span>
        </button>

        <button
          type="button"
          onClick={() => setActiveStep('CONFIRM')}
          className={`flex items-center justify-between px-4 py-3 rounded-xl text-left transition-all cursor-pointer ${
            activeStep === 'CONFIRM'
              ? 'bg-slate-900 text-white shadow-sm'
              : 'hover:bg-slate-50 text-slate-700'
          }`}
        >
          <div className="flex items-center gap-3">
            <span className={`w-6 h-6 rounded-lg flex items-center justify-center text-xs font-bold ${
              activeStep === 'CONFIRM' ? 'bg-white/15 text-white' : 'bg-slate-100 text-slate-600'
            }`}>
              3
            </span>
            <div>
              <div className="text-xs font-bold tracking-tight">Confirm (Evening Check)</div>
              <div className={`text-xs ${activeStep === 'CONFIRM' ? 'text-slate-300' : 'text-slate-500'}`}>
                Verify bills &amp; return rejects
              </div>
            </div>
          </div>
          <span className={`px-2 py-0.5 rounded-lg text-xs font-mono font-bold ${
            activeStep === 'CONFIRM' ? 'bg-white/15 text-white' : 'bg-emerald-50 text-emerald-700'
          }`}>
            {loadedOrders.length}
          </span>
        </button>
      </div>

      {/* ============================================================
          STEP 1: PRE-ORDER (STOCK-CHECKED BOOKINGS)
         ============================================================ */}
      {activeStep === 'PRE_ORDER' && (
        <div className="space-y-5">
          {/* Clean Filter Bar */}
          <div className="bg-white p-3.5 rounded-2xl border border-slate-200/80 shadow-xs flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 flex-wrap">
              <div className="flex items-center bg-slate-100 p-1 rounded-xl">
                <button
                  type="button"
                  onClick={() => setViewMode('ORDERS')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
                    viewMode === 'ORDERS' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-500 hover:text-slate-800'
                  }`}
                >
                  Orders ({filteredPending.length})
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('ITEMS')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
                    viewMode === 'ITEMS' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-500 hover:text-slate-800'
                  }`}
                >
                  By Item ({itemWiseSummary.length})
                </button>
              </div>

              <select
                value={routeFilter}
                onChange={e => setRouteFilter(e.target.value)}
                className="bg-slate-50 border border-slate-200 rounded-xl px-3 py-1.5 text-xs font-medium text-slate-700 focus:outline-none focus:ring-2 focus:ring-slate-900/10"
              >
                <option value="ALL">All Routes</option>
                {routes.map(r => (
                  <option key={r.id} value={r.id}>{r.name}</option>
                ))}
              </select>

              {/* Date & Time Range Filter */}
              <div className="flex items-center gap-1.5 bg-slate-50 border border-slate-200 rounded-xl px-2.5 py-1">
                <Calendar className="w-3.5 h-3.5 text-slate-500 shrink-0" />
                <input
                  type="datetime-local"
                  value={dateTimeFrom}
                  onChange={e => setDateTimeFrom(e.target.value)}
                  title="From Date & Time"
                  className="bg-transparent text-xs font-medium text-slate-700 focus:outline-none"
                />
                <span className="text-slate-300 text-xs">–</span>
                <input
                  type="datetime-local"
                  value={dateTimeTo}
                  onChange={e => setDateTimeTo(e.target.value)}
                  title="To Date & Time"
                  className="bg-transparent text-xs font-medium text-slate-700 focus:outline-none"
                />
                {(dateTimeFrom || dateTimeTo) && (
                  <button
                    type="button"
                    onClick={() => {
                      setDateTimeFrom('');
                      setDateTimeTo('');
                    }}
                    className="ml-1 text-xs font-bold text-slate-500 hover:text-rose-600 cursor-pointer"
                    title="Clear date & time filter"
                  >
                    ✕
                  </button>
                )}
              </div>
            </div>

            <div className="flex items-center gap-2 w-full sm:w-auto">
              <div className="relative flex-1 sm:w-64">
                <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={e => setSearchQuery(e.target.value)}
                  placeholder="Search order #, customer, item..."
                  className="w-full pl-8 pr-3 py-1.5 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-slate-900/10"
                />
              </div>
              {viewMode === 'ITEMS' && itemWiseSummary.length > 0 && (
                <button
                  type="button"
                  onClick={handlePrintItemSummary}
                  className="px-3.5 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-800 border border-slate-200 rounded-xl text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer shrink-0"
                  title="Print By Item summary table"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>Print</span>
                </button>
              )}
              {pendingOrders.length > 0 && (
                <button
                  type="button"
                  onClick={() => setActiveStep('DELIVER')}
                  className="px-3.5 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer shrink-0"
                >
                  <span>Next: Load Lorry</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>

          {/* Step 1 Table */}
          <div className="bg-white rounded-2xl border border-slate-200/80 shadow-xs overflow-hidden">
            {loading ? (
              <LoadingBlock text="Loading pre-orders..." className="p-12" />
            ) : viewMode === 'ITEMS' ? (
              itemWiseSummary.length === 0 ? (
                <div className="p-12 text-center text-xs text-slate-500">No pending pre-ordered items.</div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-100 bg-slate-50/60 text-xs font-semibold uppercase tracking-wider text-slate-500">
                        <th className="py-3 px-4">Product</th>
                        <th className="py-3 px-4 text-center">Orders</th>
                        <th className="py-3 px-4 text-center">Pre-Ordered Qty</th>
                        <th className="py-3 px-4 text-center">Bundles</th>
                        <th className="py-3 px-4 text-center">Remaining Free Stock</th>
                        <th className="py-3 px-4 text-right">Est. Value</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 text-xs">
                      {itemWiseSummary.map(row => (
                        <tr key={row.productId} className="hover:bg-slate-50/70">
                          <td className="py-3 px-4">
                            <div className="font-semibold text-slate-900">{row.name}</div>
                            <div className="text-xs font-mono text-slate-500">{row.sku}</div>
                          </td>
                          <td className="py-3 px-4 text-center font-mono text-slate-600">{row.orderCount}</td>
                          <td className="py-3 px-4 text-center">
                            <span className="font-mono font-bold text-slate-900 bg-slate-100 px-2.5 py-1 rounded-lg">
                              {row.totalQty} {row.unit}
                            </span>
                          </td>
                          <td className="py-3 px-4 text-center font-semibold text-indigo-700 whitespace-nowrap">
                            {bundleText(row.totalQty, row.name)}
                          </td>
                          <td className="py-3 px-4 text-center font-mono text-emerald-700 font-semibold">
                            {row.avail} {row.unit}
                          </td>
                          <td className="py-3 px-4 text-right font-mono font-semibold text-slate-900">
                            {formatMoney(row.totalValue)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                    {(itemWiseBundleTotals.bundles > 0 || itemWiseBundleTotals.singles > 0) && (
                      <tfoot>
                        <tr className="border-t border-slate-200 bg-slate-50/60 text-xs font-bold text-slate-700">
                          <td className="py-3 px-4" colSpan={3}>Total to load</td>
                          <td className="py-3 px-4 text-center text-indigo-700 whitespace-nowrap">{bundlesText(itemWiseBundleTotals)}</td>
                          <td colSpan={2} />
                        </tr>
                      </tfoot>
                    )}
                  </table>
                </div>
              )
            ) : filteredPending.length === 0 ? (
              <div className="p-12 text-center space-y-2">
                <ShoppingBag className="w-8 h-8 text-slate-300 mx-auto" />
                <p className="text-sm font-semibold text-slate-700">No pending pre-orders</p>
                <p className="text-xs text-slate-500">Click "New Pre-Order" to book in-stock items for tomorrow&apos;s delivery.</p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-100 bg-slate-50/60 text-xs font-semibold uppercase tracking-wider text-slate-500">
                      <th className="py-3 px-4">Pre-Order #</th>
                      <th className="py-3 px-4">Customer</th>
                      <th className="py-3 px-4">Taken By</th>
                      <th className="py-3 px-4">Items</th>
                      <th className="py-3 px-4 text-right">Est. Total</th>
                      <th className="py-3 px-4 text-center">Delivery Date</th>
                      <th className="py-3 px-4 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-xs">
                    {filteredPending.map(po => (
                      <tr key={po.id} className="hover:bg-slate-50/70">
                        <td className="py-3.5 px-4 font-mono font-bold text-slate-900">
                          {po.preOrderNumber}
                          <div className="text-xs font-sans font-normal text-slate-500 mt-0.5">
                            {new Date(po.createdAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}
                          </div>
                        </td>
                        <td className="py-3.5 px-4">
                          <div className="font-semibold text-slate-900 flex items-center gap-1.5">
                            <User className="w-3.5 h-3.5 text-slate-500" />
                            <span>{po.customer?.name}</span>
                          </div>
                          <div className="text-xs text-slate-500">
                            {po.customer?.route?.name || po.customer?.city || 'General'}
                          </div>
                        </td>
                        <td className="py-3.5 px-4">
                          <div className="font-semibold text-slate-800">
                            {po.takenByName || (po.source === 'OFFICE' ? 'Office' : 'Rep')}
                          </div>
                          <span className={`inline-block mt-0.5 px-1.5 py-0.5 rounded text-xs font-bold uppercase tracking-wide ${
                            po.source === 'OFFICE'
                              ? 'bg-slate-100 text-slate-600'
                              : 'bg-indigo-50 text-indigo-700'
                          }`}>
                            {po.source === 'OFFICE' ? 'Office' : 'Rep'}
                          </span>
                        </td>
                        <td className="py-3.5 px-4">
                          <button
                            type="button"
                            onClick={() => setSelectedPreOrder(po)}
                            className="text-left hover:text-blue-600 transition cursor-pointer"
                          >
                            <span className="font-semibold text-slate-800">
                              {po.items.length} {po.items.length === 1 ? 'item' : 'items'}
                            </span>
                            <span className="text-slate-500 ml-1.5 font-mono">
                              ({po.totalItemsCount} units)
                            </span>
                          </button>
                        </td>
                        <td className="py-3.5 px-4 text-right font-mono font-semibold text-slate-900">
                          {formatMoney(po.totalEstimatedValue || 0)}
                        </td>
                        <td className="py-3.5 px-4 text-center text-slate-600 font-mono text-xs">
                          {po.deliveryDate ? new Date(po.deliveryDate).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : 'Tomorrow'}
                        </td>
                        <td className="py-3.5 px-4 text-right">
                          <div className="inline-flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => openEditPreOrder(po)}
                              className="px-2.5 py-1 bg-blue-50 hover:bg-blue-100 text-blue-700 rounded-lg text-xs font-semibold inline-flex items-center gap-1 transition cursor-pointer"
                              title="Edit items, quantities, prices and discounts"
                            >
                              <Pencil className="w-3 h-3" />
                              <span>Edit</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => handlePrintPreOrderA4(po)}
                              className="px-2.5 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-semibold inline-flex items-center gap-1 transition cursor-pointer"
                              title="Print pre-order bill"
                            >
                              <Printer className="w-3 h-3" />
                              <span>Print</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => handleCancelPreOrder(po.id)}
                              className="px-2.5 py-1 text-slate-500 hover:text-rose-600 hover:bg-rose-50 rounded-lg text-xs font-semibold transition cursor-pointer"
                              title="Cancel pre-order"
                            >
                              Cancel
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ============================================================
          STEP 2: DELIVER (MORNING LORRY LOAD)
         ============================================================ */}
      {activeStep === 'DELIVER' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          {/* Left: Select Lorry & Pending Pre-Orders */}
          <div className="lg:col-span-7 bg-white rounded-2xl border border-slate-200/80 shadow-xs p-5 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-100">
              <div>
                <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                  <Truck className="w-4 h-4 text-blue-600" />
                  <span>1. Select Lorry &amp; Pre-Orders</span>
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Choose the morning lorry and tick the pre-orders to load.
                </p>
              </div>
              <select
                value={selectedLorryId}
                onChange={e => setSelectedLorryId(e.target.value)}
                className="bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
              >
                {lorries.map(l => (
                  <option key={l.id} value={l.id}>
                    {l.vehicleNumber} — {l.driverName} ({l.route?.name || 'All Routes'})
                  </option>
                ))}
              </select>
            </div>

            {pendingOrders.length === 0 ? (
              <div className="py-10 text-center text-xs text-slate-500">
                No pending pre-orders waiting to be loaded.
              </div>
            ) : (
              <div className="space-y-2 max-h-[420px] overflow-y-auto pr-1">
                {pendingOrders.map(po => {
                  const checked = selectedPreOrderIds.includes(po.id);
                  return (
                    <label
                      key={po.id}
                      className={`flex items-center justify-between p-3 rounded-xl border transition-all cursor-pointer ${
                        checked
                          ? 'bg-blue-50/50 border-blue-200'
                          : 'bg-white border-slate-200/70 hover:bg-slate-50'
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => handleTogglePreOrderSelection(po.id)}
                          className="w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                        />
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="font-mono font-bold text-xs text-slate-900">{po.preOrderNumber}</span>
                            <span className="text-xs font-semibold text-slate-600 truncate">
                              {po.customer?.name}
                            </span>
                          </div>
                          <div className="text-xs text-slate-500">
                            {po.customer?.route?.name || 'General'} &bull; {po.items.length} items ({po.totalItemsCount} units)
                          </div>
                        </div>
                      </div>
                      <span className="font-mono font-bold text-xs text-slate-800 shrink-0 ml-2">
                        {formatMoney(po.totalEstimatedValue || 0)}
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
          </div>

          {/* Right: Morning Picking Summary & Load Button */}
          <div className="lg:col-span-5 bg-white rounded-2xl border border-slate-200/80 shadow-xs p-5 flex flex-col justify-between space-y-4">
            <div className="space-y-4">
              <div className="pb-3 border-b border-slate-100 flex items-start justify-between gap-2">
                <div>
                  <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                    <Boxes className="w-4 h-4 text-slate-700" />
                    <span>2. Morning Picking List</span>
                  </h2>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Exact quantities to load from warehouse into the lorry.
                  </p>
                </div>
                {morningPickingList.length > 0 && (
                  <button
                    type="button"
                    onClick={handlePrintMorningPickingList}
                    className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-800 rounded-xl text-xs font-semibold flex items-center gap-1.5 transition cursor-pointer shrink-0"
                    title="Print Morning Lorry Load Item-Wise Summary"
                  >
                    <Printer className="w-3.5 h-3.5" />
                    <span>Print</span>
                  </button>
                )}
              </div>

              {morningPickingList.length === 0 ? (
                <div className="py-10 text-center text-xs text-slate-500">
                  Tick pre-orders on the left to build the morning picking list.
                </div>
              ) : (
                <div className="border border-slate-200/80 rounded-xl overflow-hidden">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-slate-50 text-xs font-bold uppercase tracking-wider text-slate-500 border-b border-slate-100">
                      <tr>
                        <th className="py-2.5 px-3">Product</th>
                        <th className="py-2.5 px-3 text-center">Load Qty</th>
                        <th className="py-2.5 px-3 text-center">Bundles</th>
                        <th className="py-2.5 px-3 text-right">Stock</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {morningPickingList.map(item => {
                        const ok = item.warehouseStock >= item.qty;
                        return (
                          <tr key={item.productId}>
                            <td className="py-2.5 px-3 font-medium text-slate-800">{item.name}</td>
                            <td className="py-2.5 px-3 text-center font-mono font-bold text-slate-900">
                              {item.qty} {item.unit}
                            </td>
                            <td className="py-2.5 px-3 text-center font-semibold text-indigo-700">
                              {bundleText(item.qty, item.name)}
                            </td>
                            <td className={`py-2.5 px-3 text-right font-mono font-semibold ${ok ? 'text-emerald-600' : 'text-rose-600'}`}>
                              {item.warehouseStock}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                    {(pickingBundleTotals.bundles > 0 || pickingBundleTotals.singles > 0) && (
                      <tfoot>
                        <tr className="border-t border-slate-200 bg-slate-50 font-bold text-slate-700">
                          <td className="py-2.5 px-3" colSpan={2}>Total to load</td>
                          <td className="py-2.5 px-3 text-center text-indigo-700">{bundlesText(pickingBundleTotals)}</td>
                          <td />
                        </tr>
                      </tfoot>
                    )}
                  </table>
                </div>
              )}

              <div>
                <label className="text-xs font-semibold text-slate-600 block mb-1">
                  Dispatch Note (Optional)
                </label>
                <input
                  type="text"
                  value={loadNotes}
                  onChange={e => setLoadNotes(e.target.value)}
                  placeholder="e.g. Morning Katugastota pre-order dispatch"
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
              </div>
            </div>

            {hasShortageInLoad && (
              <div className="p-2.5 rounded-xl bg-rose-50 border border-rose-200/80 text-xs font-semibold text-rose-800 flex items-center gap-2">
                <AlertCircle className="w-3.5 h-3.5 text-rose-600 shrink-0" />
                <span>
                  Insufficient warehouse stock for:{' '}
                  {morningPickingList
                    .filter(i => i.warehouseStock < i.qty)
                    .map(i => `${i.name} (need ${i.qty}, stock ${i.warehouseStock})`)
                    .join(', ')}
                </span>
              </div>
            )}

            <button
              type="button"
              disabled={loadingLorry || selectedPreOrderIds.length === 0 || hasShortageInLoad}
              title={
                loadingLorry
                  ? 'Loading lorry...'
                  : selectedPreOrderIds.length === 0
                    ? 'Tick at least one pre-order on the left to load'
                    : hasShortageInLoad
                      ? `Insufficient warehouse stock for ${morningPickingList.filter(i => i.warehouseStock < i.qty).map(i => i.name).join(', ')}`
                      : undefined
              }
              onClick={handleLoadLorry}
              className="w-full py-3 bg-slate-900 hover:bg-black disabled:opacity-40 text-white rounded-xl text-xs font-bold flex items-center justify-center gap-2 transition cursor-pointer shadow-sm"
            >
              <PackageCheck className="w-4 h-4" />
              <span>
                {loadingLorry
                  ? 'Loading Lorry...'
                  : `Load Lorry (${selectedPreOrderIds.length} Pre-Orders)`}
              </span>
            </button>
          </div>
        </div>
      )}

      {/* ============================================================
          STEP 3: CONFIRM (EVENING CHECK & REJECTS RETURN TO STOCK)
         ============================================================ */}
      {activeStep === 'CONFIRM' && (
        <div className="space-y-4">
          <div className="flex items-center justify-between bg-white p-3.5 rounded-2xl border border-slate-200/80 shadow-xs">
            <div className="flex items-center bg-slate-100 p-1 rounded-xl">
              <button
                type="button"
                onClick={() => setConfirmTab('AWAITING')}
                className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                  confirmTab === 'AWAITING' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-500 hover:text-slate-800'
                }`}
              >
                Awaiting Evening Check ({loadedOrders.length})
              </button>
              <button
                type="button"
                onClick={() => setConfirmTab('CONFIRMED')}
                className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                  confirmTab === 'CONFIRMED' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-500 hover:text-slate-800'
                }`}
              >
                Confirmed History ({fulfilledOrders.length})
              </button>
            </div>
            <p className="text-xs text-slate-500 hidden sm:block">
              Any rejected items marked here are automatically returned to warehouse stock.
            </p>
          </div>

          <div className="bg-white rounded-2xl border border-slate-200/80 shadow-xs overflow-hidden">
            {confirmTab === 'AWAITING' ? (
              loadedOrders.length === 0 ? (
                <div className="p-12 text-center space-y-2">
                  <ClipboardCheck className="w-8 h-8 text-slate-300 mx-auto" />
                  <p className="text-sm font-semibold text-slate-700">No deliveries awaiting evening confirmation</p>
                  <p className="text-xs text-slate-500">Load pre-orders in Step 2 first; they will appear here for evening verification.</p>
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-100 bg-slate-50/60 text-xs font-semibold uppercase tracking-wider text-slate-500">
                        <th className="py-3 px-4">Pre-Order #</th>
                        <th className="py-3 px-4">Customer</th>
                        <th className="py-3 px-4">Lorry</th>
                        <th className="py-3 px-4 text-center">Loaded Qty</th>
                        <th className="py-3 px-4 text-right">Est. Value</th>
                        <th className="py-3 px-4 text-right">Evening Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 text-xs">
                      {loadedOrders.map(po => (
                        <tr key={po.id} className="hover:bg-slate-50/70">
                          <td className="py-3.5 px-4 font-mono font-bold text-slate-900">{po.preOrderNumber}</td>
                          <td className="py-3.5 px-4">
                            <div className="font-semibold text-slate-900">{po.customer?.name}</div>
                            <div className="text-xs text-slate-500">{po.customer?.route?.name || 'General'}</div>
                          </td>
                          <td className="py-3.5 px-4 font-mono text-slate-700">
                            {po.lorry?.vehicleNumber || 'Assigned Lorry'}
                          </td>
                          <td className="py-3.5 px-4 text-center font-mono font-bold text-slate-900">
                            {po.totalItemsCount} units
                          </td>
                          <td className="py-3.5 px-4 text-right font-mono font-semibold text-slate-900">
                            {formatMoney(po.totalEstimatedValue || 0)}
                          </td>
                          <td className="py-3.5 px-4 text-right">
                            <div className="inline-flex items-center justify-end gap-1.5">
                              <button
                                type="button"
                                onClick={() => openEditPreOrder(po)}
                                className="px-2.5 py-1.5 bg-blue-50 hover:bg-blue-100 text-blue-700 rounded-xl text-xs font-semibold inline-flex items-center gap-1 transition cursor-pointer"
                                title="Edit items, quantities, prices and discounts"
                              >
                                <Pencil className="w-3.5 h-3.5" />
                                <span>Edit</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => handlePrintPreOrderA4(po)}
                                className="px-2.5 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-xs font-semibold inline-flex items-center gap-1 transition cursor-pointer"
                                title="Print pre-order bill"
                              >
                                <Printer className="w-3.5 h-3.5" />
                                <span>Print</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => openConfirmModal(po)}
                                className="px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 transition cursor-pointer shadow-2xs"
                              >
                                <ClipboardCheck className="w-3.5 h-3.5" />
                                <span>Confirm Delivery</span>
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )
            ) : fulfilledOrders.length === 0 ? (
              <div className="p-12 text-center text-xs text-slate-500">No confirmed pre-orders yet.</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-100 bg-slate-50/60 text-xs font-semibold uppercase tracking-wider text-slate-500">
                      <th className="py-3 px-4">Pre-Order #</th>
                      <th className="py-3 px-4">Customer</th>
                      <th className="py-3 px-4 text-center">Ordered</th>
                      <th className="py-3 px-4 text-center">Delivered</th>
                      <th className="py-3 px-4 text-center">Returned to Stock</th>
                      <th className="py-3 px-4 text-right">Final Value</th>
                      <th className="py-3 px-4 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-xs">
                    {fulfilledOrders.map(po => {
                      const ordered = po.items.reduce((s, i) => s + i.quantity, 0);
                      const delivered = po.items.reduce((s, i) => s + (i.deliveredQty ?? i.quantity), 0);
                      const rejected = po.items.reduce((s, i) => s + (i.rejectedQty ?? 0), 0);
                      return (
                        <tr key={po.id} className="hover:bg-slate-50/70">
                          <td className="py-3.5 px-4 font-mono font-bold text-slate-900">
                            {po.preOrderNumber}
                            <div className="text-xs font-sans font-normal text-slate-500">
                              {po.confirmedAt ? new Date(po.confirmedAt).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true }) : new Date(po.updatedAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}
                            </div>
                          </td>
                          <td className="py-3.5 px-4 font-semibold text-slate-800">{po.customer?.name}</td>
                          <td className="py-3.5 px-4 text-center font-mono text-slate-600">{ordered}</td>
                          <td className="py-3.5 px-4 text-center font-mono font-bold text-emerald-700">{delivered}</td>
                          <td className="py-3.5 px-4 text-center font-mono">
                            {rejected > 0 ? (
                              <span className="px-2 py-0.5 rounded-lg bg-amber-50 text-amber-700 font-bold border border-amber-200/70">
                                +{rejected} returned
                              </span>
                            ) : (
                              <span className="text-slate-500">0</span>
                            )}
                          </td>
                          <td className="py-3.5 px-4 text-right font-mono font-bold text-slate-900">
                            {formatMoney(po.totalEstimatedValue || 0)}
                          </td>
                          <td className="py-3.5 px-4 text-right">
                            <div className="inline-flex items-center justify-end gap-1.5">
                              {canEditConfirmed && (
                                <button
                                  type="button"
                                  onClick={() => openEditPreOrder(po)}
                                  className="px-2.5 py-1 bg-blue-50 hover:bg-blue-100 text-blue-700 rounded-lg text-xs font-semibold inline-flex items-center gap-1 transition cursor-pointer"
                                  title="Change this delivery: its bill is cancelled and made again"
                                >
                                  <Pencil className="w-3 h-3" />
                                  <span>Edit</span>
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => handlePrintPreOrderA4(po)}
                                className="px-2.5 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-semibold inline-flex items-center gap-1 transition cursor-pointer"
                                title="Print pre-order bill"
                              >
                                <Printer className="w-3 h-3" />
                                <span>Print</span>
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ============================================================
          MODAL: EDIT A WAITING PRE-ORDER
         ============================================================ */}
      {editTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl border border-slate-200 shadow-2xl w-full max-w-4xl overflow-hidden flex flex-col max-h-[92vh]">
            <div className="p-5 border-b border-slate-100 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
                  <Pencil className="w-4 h-4 text-blue-600" />
                  <span>Edit pre-order {editTarget.preOrderNumber}</span>
                </h3>
                <p className="text-xs text-slate-500 mt-0.5 truncate">
                  {editTarget.customer?.name} &bull; Change quantities, prices and discounts, or add and remove items.
                </p>
                {editTarget.status === 'FULFILLED' && (
                  <p className="text-xs text-rose-800 bg-rose-50 border border-rose-200 rounded-lg px-2 py-1 mt-1.5">
                    Already delivered and billed. Saving changes its bill to these items and the payment you choose below. The bill keeps its number and date; the old copy is kept as cancelled (its payment undone). Fewer bottles than delivered go back to warehouse stock; extra bottles come from the lorry first, then from the warehouse.
                  </p>
                )}
                {editTarget.status === 'LOADED' && (
                  <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2 py-1 mt-1.5">
                    Already on lorry {editTarget.lorry?.vehicleNumber || ''}. Extra bottles come from the lorry first, then from warehouse stock (loaded onto the lorry when you save). If you lower a quantity or remove an item, those bottles go back to warehouse stock.
                  </p>
                )}
              </div>
              <button type="button" onClick={() => setEditTarget(null)} className="text-slate-500 hover:text-slate-700 p-1 rounded-xl cursor-pointer" aria-label="Close">
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="overflow-auto flex-1">
              <table className="w-full min-w-[640px] text-left text-xs">
                <thead className="bg-slate-50 text-xs font-bold uppercase tracking-wider text-slate-500 border-b border-slate-100 sticky top-0">
                  <tr>
                    <th className="py-2.5 px-4">Item</th>
                    <th className="py-2.5 px-2 text-center w-24">Qty</th>
                    <th className="py-2.5 px-2 text-right w-28">Price (Rs)</th>
                    <th className="py-2.5 px-2 text-right w-20">Disc %</th>
                    <th className="py-2.5 px-2 text-right w-24">Disc (Rs)</th>
                    <th className="py-2.5 px-4 text-right w-28">Total</th>
                    <th className="py-2.5 px-2 w-10" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {editLines.map(l => {
                    const money = editLineMoney(l);
                    const max = editMaxQty(l.productId);
                    const qty = parseInt(l.quantity, 10) || 0;
                    const tooMany = qty > max;
                    const inputCls = 'w-full bg-white border border-slate-200 rounded-lg px-2 py-1.5 text-xs font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500/30';
                    return (
                      <tr key={l.productId}>
                        <td className="py-2 px-4">
                          <div className="font-semibold text-slate-900">{l.name}</div>
                          <div className={`text-xs ${tooMany ? 'text-rose-600 font-bold' : 'text-slate-500'}`}>
                            {editTarget.status === 'LOADED' && editLorryLimits === null
                              ? 'Checking lorry…'
                              : editTarget.status !== 'PENDING'
                                ? `Max ${max} (${editStockSplit.lorry[l.productId] || 0} lorry + ${editStockSplit.warehouse[l.productId] || 0} warehouse)`
                                : `Max ${max} ${l.unit}`}
                          </div>
                          {editTarget.status !== 'PENDING' && qty > (editStockSplit.lorry[l.productId] || 0) && qty <= max && (
                            <div className="text-xs text-blue-700 font-semibold">{qty - (editStockSplit.lorry[l.productId] || 0)} from warehouse</div>
                          )}
                          {editTarget.status !== 'PENDING' && (() => {
                            const was = editTarget.items.filter(i => i.productId === l.productId)
                              .reduce((s, i) => s + (editTarget.status === 'FULFILLED' ? (i.deliveredQty || 0) : i.quantity), 0);
                            return was > qty && qty > 0 ? <div className="text-xs text-amber-700 font-semibold">{was - qty} back to warehouse</div> : null;
                          })()}
                        </td>
                        <td className="py-2 px-2">
                          <input type="number" min={1} max={max} value={l.quantity}
                            onChange={e => updateEditLine(l.productId, { quantity: e.target.value })}
                            className={`${inputCls} text-center ${tooMany || qty <= 0 ? 'border-rose-400 bg-rose-50' : ''}`} aria-label={`Quantity of ${l.name}`} />
                        </td>
                        <td className="py-2 px-2">
                          <input type="number" min={0} step="0.01" value={l.unitPrice}
                            onChange={e => updateEditLine(l.productId, { unitPrice: e.target.value })}
                            className={`${inputCls} text-right`} aria-label={`Price of ${l.name}`} />
                        </td>
                        <td className="py-2 px-2">
                          <input type="number" min={0} max={100} step="0.01" value={l.discPct} placeholder="0"
                            onChange={e => updateEditLine(l.productId, { discPct: e.target.value, discAmt: '' })}
                            className={`${inputCls} text-right`} aria-label={`Discount percent on ${l.name}`} />
                        </td>
                        <td className="py-2 px-2">
                          <input type="number" min={0} step="0.01" value={l.discAmt} placeholder={money.disc > 0 && !l.discAmt ? money.disc.toFixed(2) : '0'}
                            onChange={e => updateEditLine(l.productId, { discAmt: e.target.value, discPct: '' })}
                            className={`${inputCls} text-right`} aria-label={`Discount in rupees on ${l.name}`} />
                        </td>
                        <td className="py-2 px-4 text-right font-mono font-bold text-slate-900">{formatMoney(money.total)}</td>
                        <td className="py-2 px-2 text-center">
                          <button type="button" onClick={() => setEditLines(prev => prev.filter(x => x.productId !== l.productId))}
                            className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg cursor-pointer" title={`Remove ${l.name}`} aria-label={`Remove ${l.name}`}>
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                  {editLines.length === 0 && (
                    <tr><td colSpan={7} className="py-8 text-center text-xs text-slate-500">No items. Add an item below, or cancel the pre-order instead.</td></tr>
                  )}
                </tbody>
              </table>

              {/* Add an item */}
              {(() => {
                const fromLorry = editTarget.status !== 'PENDING';
                const notInBill = products.filter(p => !p.isRawMaterial && !editLines.some(l => l.productId === p.id));
                const canAdd = notInBill.filter(p => editMaxQty(p.id) > 0);
                const cannotAdd = notInBill.filter(p => editMaxQty(p.id) <= 0);
                return (
                  <div className="px-4 py-3 border-t border-slate-100 bg-slate-50/60 space-y-1.5">
                    <div className="flex items-center gap-2">
                      <Plus className="w-4 h-4 text-slate-500 shrink-0" />
                      <select value={editAddProductId}
                        onChange={e => {
                          // Picking an item adds it straight away
                          const p = products.find(x => x.id === e.target.value);
                          if (!p || editMaxQty(p.id) <= 0) return;
                          setEditLines(prev => [...prev, { productId: p.id, name: p.name, unit: p.unit || 'Units', quantity: '1', unitPrice: String(p.unitPrice || 0), discPct: '', discAmt: '' }]);
                          setEditAddProductId('');
                        }}
                        className="flex-1 bg-white border border-slate-200 rounded-xl px-3 py-2 text-xs font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500/30">
                        <option value="">{canAdd.length > 0 ? `Add another item (${canAdd.length} available)...` : 'Add another item...'}</option>
                        {canAdd.map(p => (
                          <option key={p.id} value={p.id}>{p.name} ({fromLorry
                            ? `${editStockSplit.lorry[p.id] || 0} on lorry, ${editStockSplit.warehouse[p.id] || 0} in warehouse`
                            : `${editMaxQty(p.id)} ${p.unit} free`})</option>
                        ))}
                        {cannotAdd.length > 0 && (
                          <optgroup label="Out of stock">
                            {cannotAdd.map(p => (
                              <option key={p.id} value={p.id} disabled>{p.name} (no stock)</option>
                            ))}
                          </optgroup>
                        )}
                      </select>
                    </div>
                    {canAdd.length === 0 && (
                      <p className="text-xs text-amber-800">
                        {fromLorry
                          ? `No other item has stock on lorry ${editTarget.lorry?.vehicleNumber || ''} or in the warehouse right now.`
                          : 'No other item has free stock in the warehouse right now.'}
                      </p>
                    )}
                  </div>
                );
              })()}

              {/* Payment for the new bill (delivered pre-orders) */}
              {editTarget.status === 'FULFILLED' && (
                <div className="px-4 py-3 border-t border-slate-100 bg-emerald-50/40 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="text-xs font-bold text-slate-700">
                      Payment for the changed bill
                      {editOldBill && <span className="font-normal text-slate-500"> (old bill {editOldBill.orderNumber}: {editOldBill.paymentMethod.toLowerCase()})</span>}
                    </label>
                    <select value={editPay.method} onChange={e => setEditPay(p => ({ ...p, method: e.target.value as EditPayMethod }))}
                      className="bg-white border border-slate-200 rounded-xl px-3 py-2 text-xs font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500/30">
                      <option value="CASH">Cash (paid in full)</option>
                      <option value="PARTIAL">Partial (part cash, rest on credit)</option>
                      <option value="CHEQUE">Cheque</option>
                      <option value="CREDIT">Credit (unpaid)</option>
                    </select>
                  </div>
                  {editPay.method === 'PARTIAL' && (
                    <div className="flex flex-wrap items-center gap-3 text-xs">
                      <label className="inline-flex items-center gap-2 font-semibold text-slate-700">Cash received now
                        <input type="number" min={0} step="0.01" value={editPay.cash} onChange={e => setEditPay(p => ({ ...p, cash: e.target.value }))}
                          className="w-28 bg-white border border-slate-200 rounded-lg px-2 py-1.5 text-right font-mono font-bold" />
                      </label>
                      <span className="text-slate-600">On credit: <strong className="font-mono">{formatMoney(Math.max(0, editPayable - (parseFloat(editPay.cash) || 0)))}</strong></span>
                    </div>
                  )}
                  {editPay.method === 'CHEQUE' && (
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs">
                      <input value={editPay.chequeNo} onChange={e => setEditPay(p => ({ ...p, chequeNo: e.target.value }))} placeholder="Cheque number *"
                        className="bg-white border border-slate-200 rounded-lg px-2 py-1.5 font-mono font-bold" />
                      <input value={editPay.bank} onChange={e => setEditPay(p => ({ ...p, bank: e.target.value }))} placeholder="Bank (optional)"
                        className="bg-white border border-slate-200 rounded-lg px-2 py-1.5" />
                      <input type="date" value={editPay.chequeDate} onChange={e => setEditPay(p => ({ ...p, chequeDate: e.target.value }))}
                        className="bg-white border border-slate-200 rounded-lg px-2 py-1.5" />
                    </div>
                  )}
                  {editCreditHeld > 0 && (
                    <label className="flex items-center gap-2 text-xs font-semibold text-violet-900">
                      <input type="checkbox" checked={editPay.useCredit} onChange={e => setEditPay(p => ({ ...p, useCredit: e.target.checked }))} className="w-4 h-4 rounded" />
                      Take the shop's credit ({formatMoney(editCreditHeld)}) off this bill
                      {editCreditApplied > 0 && <span className="font-mono">-{formatMoney(editCreditApplied)}</span>}
                    </label>
                  )}
                  {(editOldBill?.laterPaid || 0) > 0 && (
                    <p className="text-xs text-violet-800">
                      Includes {formatMoney(editOldBill!.laterPaid!)} the shop already paid on bill {editOldBill!.orderNumber} after delivery.
                    </p>
                  )}
                </div>
              )}

              {/* Delivery date and note */}
              <div className="px-4 py-3 border-t border-slate-100 grid grid-cols-1 sm:grid-cols-3 gap-2">
                {editTarget.status !== 'FULFILLED' && (
                <div>
                  <label className="text-xs font-bold text-slate-600 block mb-1">Delivery date</label>
                  <input type="date" value={editDeliveryDate} onChange={e => setEditDeliveryDate(e.target.value)}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs font-semibold text-slate-900 focus:outline-none" />
                </div>
                )}
                <div className={editTarget.status === 'FULFILLED' ? 'sm:col-span-3' : 'sm:col-span-2'}>
                  <label className="text-xs font-bold text-slate-600 block mb-1">Note</label>
                  <input type="text" value={editNotes} onChange={e => setEditNotes(e.target.value)} placeholder="Optional"
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-800 focus:outline-none" />
                </div>
              </div>
            </div>

            {/* Totals and save */}
            <div className="p-4 border-t border-slate-200 bg-white flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-slate-600">
                <span>Items total <strong className="font-mono text-slate-900">{formatMoney(editSubtotal)}</strong></span>
                <label className="inline-flex items-center gap-2">
                  <span>Bill discount (Rs)</span>
                  <input type="number" min={0} step="0.01" value={editBillDisc} placeholder="0" onChange={e => setEditBillDisc(e.target.value)}
                    className="w-24 bg-white border border-slate-200 rounded-lg px-2 py-1.5 text-xs font-semibold text-right text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500/30" />
                </label>
                <span className="text-sm">Total <strong className="font-mono text-slate-900">{formatMoney(editGrandTotal)}</strong></span>
                {editTarget.status === 'FULFILLED' && editCreditApplied > 0 && (
                  <span className="text-sm">Shop pays <strong className="font-mono text-slate-900">{formatMoney(editPayable)}</strong></span>
                )}
              </div>
              <div className="flex items-center gap-2 justify-end">
                <button type="button" onClick={() => setEditTarget(null)} className="px-4 py-2 text-xs font-semibold text-slate-600 hover:text-slate-800 cursor-pointer">
                  Cancel
                </button>
                <button type="button" onClick={handleSaveEdit} disabled={savingEdit || editLines.length === 0}
                  className="px-5 py-2.5 bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold rounded-xl shadow-xs transition cursor-pointer disabled:opacity-50">
                  {savingEdit ? 'Saving...' : editTarget.status === 'FULFILLED' ? 'Save and change bill' : 'Save changes'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ============================================================
          MODAL: CREATE STOCK-CHECKED PRE-ORDER (STEP 1)
         ============================================================ */}
      {showCreateModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl border border-slate-200 shadow-2xl w-full max-w-lg overflow-hidden">
            <div className="p-5 border-b border-slate-100 flex items-center justify-between">
              <div>
                <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
                  <Clock className="w-4 h-4 text-slate-800" />
                  <span>New Pre-Order (In-Stock Only)</span>
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Only products with available warehouse stock can be booked.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowCreateModal(false)}
                className="text-slate-500 hover:text-slate-600 p-1 rounded-xl cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleCreatePreOrder} className="flex flex-col max-h-[80vh]">
              <div className="p-5 pb-3 space-y-3 border-b border-slate-100">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="text-xs font-bold text-slate-600 block mb-1">
                      Customer <span className="text-rose-500">*</span>
                    </label>
                    <select
                      value={formCustomerId}
                      onChange={e => setFormCustomerId(e.target.value)}
                      required
                      className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-slate-900/15"
                    >
                      <option value="">-- Choose Customer --</option>
                      {customers.map(c => (
                        <option key={c.id} value={c.id}>
                          {c.name} ({c.code || c.city})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="text-xs font-bold text-slate-600 block mb-1">
                      Delivery Date
                    </label>
                    <div className="relative">
                      <Calendar className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
                      <input
                        type="date"
                        value={formDeliveryDate}
                        onChange={e => setFormDeliveryDate(e.target.value)}
                        className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-8 pr-3 py-2 text-xs font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-slate-900/15"
                      />
                    </div>
                  </div>
                </div>

                <div>
                  <input
                    type="text"
                    value={formNotes}
                    onChange={e => setFormNotes(e.target.value)}
                    placeholder="Notes (optional, e.g. Morning delivery before 10 AM)"
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-800 focus:outline-none"
                  />
                </div>

                <div className="flex items-center gap-2">
                  <div className="relative flex-1">
                    <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      value={formProductSearch}
                      onChange={e => setFormProductSearch(e.target.value)}
                      placeholder="Search product name or SKU..."
                      className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-8 pr-7 py-2 text-xs font-medium text-slate-900 focus:outline-none focus:ring-2 focus:ring-slate-900/15"
                    />
                    {formProductSearch && (
                      <button
                        type="button"
                        onClick={() => setFormProductSearch('')}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-700 text-xs font-bold cursor-pointer"
                      >
                        ✕
                      </button>
                    )}
                  </div>
                  {(() => {
                    const selectedCount = Object.values(formQtyMap).filter(q => Number(q) > 0).length;
                    return (
                      <button
                        type="button"
                        onClick={() => setFormSelectedOnly(prev => !prev)}
                        className={`px-3 py-2 rounded-xl text-xs font-bold border transition cursor-pointer shrink-0 ${
                          formSelectedOnly
                            ? 'bg-slate-900 text-white border-slate-900'
                            : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                        }`}
                      >
                        Picked ({selectedCount})
                      </button>
                    );
                  })()}
                </div>
              </div>

              {/* Scrollable Search & Tap In-Stock Product List */}
              <div className="p-4 space-y-2 overflow-y-auto flex-1 bg-slate-50/50">
                {(() => {
                  const q = formProductSearch.trim().toLowerCase();
                  const list = inStockProducts.filter(p => {
                    if (formSelectedOnly && !(Number(formQtyMap[p.id]) > 0)) return false;
                    if (!q) return true;
                    return p.name.toLowerCase().includes(q) || (p.sku || '').toLowerCase().includes(q);
                  });

                  if (list.length === 0) {
                    return (
                      <div className="py-10 text-center text-xs text-slate-500">
                        {formSelectedOnly ? 'No items picked yet.' : 'No matching in-stock products found.'}
                      </div>
                    );
                  }

                  return list.slice(0, 80).map(p => {
                    const av = availMap.get(p.id)?.availableForPreOrder ?? p.currentStock;
                    const rawQty = formQtyMap[p.id];
                    const numQty = Number(rawQty) || 0;
                    const isSelected = numQty > 0;

                    return (
                      <div
                        key={p.id}
                        className={`flex items-center justify-between gap-2 p-2.5 rounded-xl border transition ${
                          isSelected ? 'bg-blue-50/60 border-blue-300' : 'bg-white border-slate-200/80'
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="font-semibold text-xs text-slate-900 truncate">{p.name}</div>
                          <div className="text-xs font-mono text-slate-500">
                            {p.sku} &bull; <span className="text-emerald-700 font-semibold">Avail: {av} {p.unit}</span>
                          </div>
                        </div>

                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            onClick={() => {
                              const next = Math.max(0, numQty - 1);
                              setFormQtyMap(prev => {
                                const copy = { ...prev };
                                if (next <= 0) delete copy[p.id];
                                else copy[p.id] = next;
                                return copy;
                              });
                            }}
                            className="w-7 h-7 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold text-sm flex items-center justify-center cursor-pointer"
                          >
                            −
                          </button>
                          <input
                            type="number"
                            min={0}
                            max={av}
                            placeholder="0"
                            value={rawQty === undefined ? '' : rawQty}
                            onChange={e => {
                              const raw = e.target.value;
                              if (raw === '') {
                                setFormQtyMap(prev => ({ ...prev, [p.id]: '' }));
                                return;
                              }
                              const parsed = parseInt(raw, 10);
                              if (isNaN(parsed)) return;
                              const clamped = Math.max(0, Math.min(av, parsed));
                              setFormQtyMap(prev => ({ ...prev, [p.id]: clamped }));
                            }}
                            onBlur={() => {
                              if (formQtyMap[p.id] === '' || formQtyMap[p.id] === 0) {
                                setFormQtyMap(prev => {
                                  const copy = { ...prev };
                                  delete copy[p.id];
                                  return copy;
                                });
                              }
                            }}
                            className="w-14 h-7 bg-white border border-slate-200 rounded-lg text-xs font-bold text-center text-slate-900 focus:outline-none focus:ring-2 focus:ring-slate-900/15"
                          />
                          <button
                            type="button"
                            onClick={() => {
                              const next = Math.min(av, numQty + 1);
                              setFormQtyMap(prev => ({ ...prev, [p.id]: next }));
                            }}
                            className="w-7 h-7 rounded-lg bg-slate-900/10 hover:bg-slate-900/20 text-slate-900 font-bold text-sm flex items-center justify-center cursor-pointer"
                          >
                            +
                          </button>
                        </div>
                      </div>
                    );
                  });
                })()}
              </div>

              {(() => {
                const picked = Object.entries(formQtyMap).filter(([, q]) => Number(q) > 0);
                const totalUnits = picked.reduce((s, [, q]) => s + Number(q), 0);
                return (
                  <div className="p-4 border-t border-slate-100 bg-white flex items-center justify-between gap-3">
                    <div className="text-xs text-slate-600">
                      <strong className="text-slate-900">{picked.length}</strong> items &bull;{' '}
                      <strong className="text-slate-900 font-mono">{totalUnits}</strong> units
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setShowCreateModal(false)}
                        className="px-4 py-2 text-xs font-semibold text-slate-600 hover:text-slate-800 cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        disabled={submittingForm || picked.length === 0}
                        title={picked.length === 0 ? 'Enter quantity for at least 1 in-stock product' : (submittingForm ? 'Booking pre-order...' : undefined)}
                        className="px-5 py-2.5 bg-slate-900 hover:bg-black text-white text-xs font-bold rounded-xl shadow-xs transition-all cursor-pointer disabled:opacity-50"
                      >
                        {submittingForm ? 'Booking...' : 'Confirm Pre-Order'}
                      </button>
                    </div>
                  </div>
                );
              })()}
            </form>
          </div>
        </div>
      )}

      {/* ============================================================
          MODAL: EVENING DELIVERY CONFIRMATION & REJECT RETURN (STEP 3)
         ============================================================ */}
      {confirmTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl border border-slate-200 shadow-2xl w-full max-w-lg overflow-hidden">
            <div className="p-5 border-b border-slate-100 flex items-center justify-between bg-slate-50/70">
              <div>
                <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                  <ClipboardCheck className="w-4 h-4 text-emerald-600" />
                  <span>Evening Delivery Check &bull; {confirmTarget.preOrderNumber}</span>
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  {confirmTarget.customer?.name} &bull; Adjust accepted qty if customer rejected any items.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setConfirmTarget(null)}
                className="text-slate-500 hover:text-slate-700 p-1 rounded-xl cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleConfirmSubmit} className="p-5 space-y-4 max-h-[75vh] overflow-y-auto">
              <div className="border border-slate-200 rounded-2xl overflow-hidden">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 text-xs font-bold uppercase tracking-wider text-slate-500 border-b border-slate-100">
                    <tr>
                      <th className="py-2.5 px-3">Product</th>
                      <th className="py-2.5 px-3 text-center">Ordered</th>
                      <th className="py-2.5 px-3 text-center">Accepted</th>
                      <th className="py-2.5 px-3 text-right">Return to Stock</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {confirmTarget.items.map(item => {
                      const accepted = confirmQuantities[item.productId] ?? item.quantity;
                      const rejected = item.quantity - accepted;
                      return (
                        <tr key={item.id}>
                          <td className="py-2.5 px-3 font-medium text-slate-800">{item.product?.name}</td>
                          <td className="py-2.5 px-3 text-center font-mono text-slate-500">{item.quantity}</td>
                          <td className="py-2.5 px-3 text-center">
                            <input
                              type="number"
                              min={0}
                              max={item.quantity}
                              value={accepted}
                              onChange={e => {
                                const val = Math.max(0, Math.min(item.quantity, parseInt(e.target.value, 10) || 0));
                                setConfirmQuantities(prev => ({ ...prev, [item.productId]: val }));
                              }}
                              className="w-16 bg-slate-50 border border-slate-200 rounded-lg px-2 py-1 text-center font-mono font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                            />
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono">
                            {rejected > 0 ? (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-amber-50 text-amber-700 font-bold">
                                <RotateCcw className="w-3 h-3" />+{rejected}
                              </span>
                            ) : (
                              <span className="text-slate-300">0</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {confirmTotalSummary.rejected > 0 && (
                <div className="p-3 rounded-xl bg-amber-50 border border-amber-200/80 text-xs text-amber-900 flex items-center gap-2">
                  <RotateCcw className="w-4 h-4 text-amber-600 shrink-0" />
                  <span>
                    <strong>{confirmTotalSummary.rejected} rejected units</strong> will be automatically returned to warehouse stock.
                  </span>
                </div>
              )}

              <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 flex items-center justify-between text-xs">
                <span className="font-bold text-slate-600">Bill amount (accepted items)</span>
                <span className="font-mono font-extrabold text-slate-900 text-sm">{formatMoney(confirmBillTotal)}</span>
              </div>

              {confirmCreditHeld > 0 && (
                <div className="p-3 rounded-xl bg-violet-50 border border-violet-200 text-xs space-y-1.5">
                  <label className="flex items-center gap-2 font-bold text-violet-900">
                    <input type="checkbox" checked={confirmUseCredit} onChange={e => setConfirmUseCredit(e.target.checked)} className="w-4 h-4 rounded" />
                    Shop has {formatMoney(confirmCreditHeld)} credit (credit note / returns). Take it off this bill
                  </label>
                  {confirmCreditApplied > 0 && (
                    <div className="flex items-center justify-between text-violet-900">
                      <span>Credit taken off: <strong className="font-mono">-{formatMoney(confirmCreditApplied)}</strong></span>
                      <span>Shop pays: <strong className="font-mono text-sm">{formatMoney(confirmPayable)}</strong></span>
                    </div>
                  )}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="text-xs font-bold text-slate-600 block mb-1">Payment Mode</label>
                  <select
                    value={confirmPaymentMethod}
                    onChange={e => setConfirmPaymentMethod(e.target.value as 'CASH' | 'PARTIAL' | 'CREDIT' | 'CHEQUE')}
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs font-semibold text-slate-800 focus:outline-none"
                  >
                    <option value="CASH">CASH (Paid in full)</option>
                    <option value="PARTIAL">PARTIAL (Part cash, rest on credit)</option>
                    <option value="CHEQUE">CHEQUE (Paid by cheque)</option>
                    <option value="CREDIT">CREDIT (Unpaid Balance)</option>
                  </select>
                </div>
                <div>
                  <label className="text-xs font-bold text-slate-600 block mb-1">Remarks (Optional)</label>
                  <input
                    type="text"
                    value={confirmNotes}
                    onChange={e => setConfirmNotes(e.target.value)}
                    placeholder="e.g. Customer reduced qty"
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs text-slate-800 focus:outline-none"
                  />
                </div>
              </div>

              {confirmPaymentMethod === 'PARTIAL' && (
                <div className="p-3 rounded-xl bg-blue-50/60 border border-blue-200/80 grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
                  <div>
                    <label className="text-xs font-bold text-blue-900 block mb-1">Cash received now *</label>
                    <input
                      type="number"
                      min={0}
                      step="0.01"
                      value={confirmCashAmount}
                      onChange={e => setConfirmCashAmount(e.target.value)}
                      placeholder="0.00"
                      className="w-full bg-white border border-blue-200 rounded-xl px-3 py-2 text-sm font-mono font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                  </div>
                  <div className="text-xs text-blue-900">
                    Balance on credit:{' '}
                    <strong className="font-mono">
                      {formatMoney(Math.max(0, confirmPayable - (parseFloat(confirmCashAmount) || 0)))}
                    </strong>
                    <span className="block text-xs text-blue-700/80">Added to the shop's outstanding balance.</span>
                  </div>
                </div>
              )}

              {confirmPaymentMethod === 'CHEQUE' && (
                <div className="p-3 rounded-xl bg-violet-50/60 border border-violet-200/80 space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div>
                      <label className="text-xs font-bold text-violet-900 block mb-1">Cheque number *</label>
                      <input
                        type="text"
                        value={confirmChequeNumber}
                        onChange={e => setConfirmChequeNumber(e.target.value)}
                        placeholder="e.g. 004512"
                        className="w-full bg-white border border-violet-200 rounded-xl px-3 py-2 text-xs font-mono font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-violet-500"
                      />
                    </div>
                    <div>
                      <label className="text-xs font-bold text-violet-900 block mb-1">Bank</label>
                      <input
                        type="text"
                        value={confirmChequeBank}
                        onChange={e => setConfirmChequeBank(e.target.value)}
                        placeholder="e.g. Commercial Bank"
                        className="w-full bg-white border border-violet-200 rounded-xl px-3 py-2 text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-violet-500"
                      />
                    </div>
                    <div>
                      <label className="text-xs font-bold text-violet-900 block mb-1">Cheque date</label>
                      <input
                        type="date"
                        value={confirmChequeDate}
                        onChange={e => setConfirmChequeDate(e.target.value)}
                        className="w-full bg-white border border-violet-200 rounded-xl px-3 py-2 text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-violet-500"
                      />
                    </div>
                  </div>
                  <p className="text-xs text-violet-800">
                    Cheque for {formatMoney(confirmPayable)}. It appears in Cheque Management as pending; if it bounces, the bill becomes unpaid again.
                  </p>
                </div>
              )}

              <div className="pt-2 flex items-center justify-end gap-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setConfirmTarget(null)}
                  className="px-4 py-2 text-xs font-semibold text-slate-600 hover:text-slate-800 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submittingConfirm}
                  className="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold rounded-xl shadow-xs transition-all cursor-pointer disabled:opacity-50"
                >
                  {submittingConfirm ? 'Confirming...' : 'Confirm & Update Stock'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ============================================================
          MODAL: PRE-ORDER DETAIL VIEW
         ============================================================ */}
      {selectedPreOrder && (
        <div className="fixed inset-0 z-50 bg-black/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white w-full max-w-md rounded-3xl shadow-2xl border border-slate-200 overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between bg-slate-50/70">
              <div>
                <h3 className="text-sm font-bold text-slate-900 font-mono">{selectedPreOrder.preOrderNumber}</h3>
                <p className="text-xs text-slate-500">{selectedPreOrder.customer?.name}</p>
              </div>
              <button
                type="button"
                onClick={() => setSelectedPreOrder(null)}
                className="p-1.5 rounded-xl text-slate-500 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="p-5 space-y-3">
              <div className="border border-slate-200 rounded-2xl overflow-hidden">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 text-xs font-bold text-slate-500 uppercase border-b border-slate-100">
                    <tr>
                      <th className="py-2 px-3">Product</th>
                      <th className="py-2 px-3 text-center">Qty</th>
                      <th className="py-2 px-3 text-right">Total</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {selectedPreOrder.items.map(item => (
                      <tr key={item.id}>
                        <td className="py-2 px-3 font-medium text-slate-800">{item.product?.name}</td>
                        <td className="py-2 px-3 text-center font-mono font-bold text-slate-900">{item.quantity}</td>
                        <td className="py-2 px-3 text-right font-mono font-bold text-slate-900">{formatMoney(item.lineTotal)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {selectedPreOrder.notes && (
                <div className="p-3 bg-slate-50 rounded-xl text-xs text-slate-600">
                  <strong className="text-slate-800">Notes:</strong> {selectedPreOrder.notes}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
