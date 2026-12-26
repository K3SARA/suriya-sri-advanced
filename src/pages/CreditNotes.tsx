import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AppLoader, LoadingBlock } from '../components/AppLoader';
import {
  FileMinus,
  Plus,
  Search,
  RefreshCw,
  CheckCircle2,
  AlertCircle,
  X,
  Trash2,
  Printer,
  Clock,
  Ban,
  Wallet,
  ReceiptText,
  Eye
} from 'lucide-react';
import { Customer, Product } from '../types';
import { CreditNote, CreditNoteApplyTo, CreditNoteService, CustomerService, ProductService } from '../services/api';
import { useCurrency } from '../context/CurrencyContext';
import { storedUserRole } from '../utils/access';
import { printHtml } from '../utils/printHtml';

type StatusTab = 'PENDING' | 'APPROVED' | 'CLOSED' | 'ALL';

interface NoteLine {
  productId: string;
  quantity: string;
  unitPrice: string;
}

const REASONS = [
  'Expired - billed before system',
  'Expired stock',
  'Damaged stock',
  'Price correction',
  'Other'
];

const STATUS_STYLE: Record<string, { label: string; cls: string }> = {
  PENDING: { label: 'Waiting approval', cls: 'bg-amber-50 text-amber-800 border-amber-200' },
  APPROVED: { label: 'Approved', cls: 'bg-emerald-50 text-emerald-800 border-emerald-200' },
  REJECTED: { label: 'Rejected', cls: 'bg-rose-50 text-rose-700 border-rose-200' },
  CANCELLED: { label: 'Cancelled', cls: 'bg-slate-100 text-slate-600 border-slate-200' }
};

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));

const fmtDate = (d?: string | null) =>
  d ? new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '';

const todayIso = () => new Date().toISOString().slice(0, 10);

export const CreditNotes: React.FC = () => {
  const { formatMoney } = useCurrency();
  const isAdmin = storedUserRole() === 'ADMIN';

  const [notes, setNotes] = useState<CreditNote[]>([]);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<StatusTab>('PENDING');
  const [search, setSearch] = useState('');
  const [toast, setToast] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const [customers, setCustomers] = useState<Customer[]>([]);
  const [products, setProducts] = useState<Product[]>([]);

  // New credit note
  const [showNew, setShowNew] = useState(false);
  const [shopFilter, setShopFilter] = useState('');
  const [customerId, setCustomerId] = useState('');
  const [oldBillNumber, setOldBillNumber] = useState('');
  const [oldBillDate, setOldBillDate] = useState('');
  const [reason, setReason] = useState(REASONS[0]);
  const [otherReason, setOtherReason] = useState('');
  const [lines, setLines] = useState<NoteLine[]>([{ productId: '', quantity: '1', unitPrice: '' }]);
  const [applyTo, setApplyTo] = useState<CreditNoteApplyTo>('BALANCE');
  const [stockReturned, setStockReturned] = useState(true);
  const [noteText, setNoteText] = useState('');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Viewing one
  const [viewing, setViewing] = useState<CreditNote | null>(null);
  const [acting, setActing] = useState(false);

  const showToast = (type: 'success' | 'error', text: string) => {
    setToast({ type, text });
    window.setTimeout(() => setToast(null), 4000);
  };

  const loadNotes = useCallback(async () => {
    try {
      setLoading(true);
      setNotes(await CreditNoteService.list());
    } catch (err: any) {
      showToast('error', err.response?.data?.error || 'Could not load credit notes.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadNotes();
  }, [loadNotes]);

  const loadPickers = async () => {
    try {
      const [c, p] = await Promise.all([CustomerService.getAll(), ProductService.getAll()]);
      setCustomers(c.filter(x => x.code !== 'WALK-IN').sort((a, b) => a.name.localeCompare(b.name)));
      setProducts(p.filter(x => !x.isRawMaterial).sort((a, b) => a.name.localeCompare(b.name)));
    } catch (err: any) {
      setFormError(err.response?.data?.error || 'Could not load shops and products.');
    }
  };

  const openNew = () => {
    setShopFilter('');
    setCustomerId('');
    setOldBillNumber('');
    setOldBillDate('');
    setReason(REASONS[0]);
    setOtherReason('');
    setLines([{ productId: '', quantity: '1', unitPrice: '' }]);
    setApplyTo('BALANCE');
    setStockReturned(true);
    setNoteText('');
    setFormError(null);
    setShowNew(true);
    loadPickers();
  };

  const filteredNotes = useMemo(() => {
    const q = search.trim().toLowerCase();
    return notes.filter(n => {
      if (tab === 'PENDING' && n.status !== 'PENDING') return false;
      if (tab === 'APPROVED' && n.status !== 'APPROVED') return false;
      if (tab === 'CLOSED' && n.status !== 'REJECTED' && n.status !== 'CANCELLED') return false;
      if (!q) return true;
      return [n.noteNumber, n.oldBillNumber, n.customer?.name, n.customer?.code].some(v => (v || '').toLowerCase().includes(q));
    });
  }, [notes, tab, search]);

  const stats = useMemo(() => {
    const pending = notes.filter(n => n.status === 'PENDING');
    const approved = notes.filter(n => n.status === 'APPROVED');
    return {
      pendingCount: pending.length,
      pendingAmount: pending.reduce((a, n) => a + n.totalAmount, 0),
      approvedAmount: approved.reduce((a, n) => a + n.totalAmount, 0),
      toBalance: approved.reduce((a, n) => a + (n.appliedToBalance || 0), 0),
      toNextBill: approved.reduce((a, n) => a + (n.addedToNextBill || 0), 0)
    };
  }, [notes]);

  const selectedCustomer = customers.find(c => c.id === customerId) || null;
  const shopOptions = useMemo(() => {
    const q = shopFilter.trim().toLowerCase();
    const list = q ? customers.filter(c => c.name.toLowerCase().includes(q) || c.code.toLowerCase().includes(q) || (c.phone || '').includes(q)) : customers;
    return list.slice(0, 200);
  }, [customers, shopFilter]);

  const lineTotal = (l: NoteLine) => {
    const q = parseInt(l.quantity, 10);
    const p = parseFloat(l.unitPrice);
    return Number.isFinite(q) && q > 0 && Number.isFinite(p) && p >= 0 ? Math.round(q * p * 100) / 100 : 0;
  };
  const noteTotal = lines.reduce((a, l) => a + lineTotal(l), 0);

  const updateLine = (idx: number, patch: Partial<NoteLine>) => {
    setLines(prev => prev.map((l, i) => {
      if (i !== idx) return l;
      const next = { ...l, ...patch };
      // Picking a product fills in its price; the user can change it to the old bill's rate
      if (patch.productId !== undefined && patch.productId !== l.productId) {
        const prod = products.find(p => p.id === patch.productId);
        next.unitPrice = prod ? String(prod.unitPrice) : '';
      }
      return next;
    }));
  };

  const handleSave = async () => {
    setFormError(null);
    if (!customerId) return setFormError('Pick the shop.');
    const used = lines.filter(l => l.productId);
    if (used.length === 0) return setFormError('Add at least one item.');
    const ids = used.map(l => l.productId);
    if (new Set(ids).size !== ids.length) return setFormError('Each product can only be added once. Change the quantity instead.');
    for (const l of used) {
      const name = products.find(p => p.id === l.productId)?.name || 'an item';
      const q = parseInt(l.quantity, 10);
      if (!Number.isInteger(q) || q < 1 || String(q) !== l.quantity.trim()) return setFormError(`Enter a whole quantity for ${name}.`);
      const p = parseFloat(l.unitPrice);
      if (!Number.isFinite(p) || p < 0) return setFormError(`Enter the rate for ${name}.`);
    }
    if (noteTotal <= 0) return setFormError('The total must be more than zero.');
    const reasonText = reason === 'Other' ? otherReason.trim() : reason;
    if (!reasonText) return setFormError('Write the reason.');

    setSaving(true);
    try {
      const created = await CreditNoteService.create({
        customerId,
        applyTo,
        reason: reasonText,
        oldBillNumber: oldBillNumber.trim() || undefined,
        oldBillDate: oldBillDate || undefined,
        stockReturned,
        notes: noteText.trim() || undefined,
        items: used.map(l => ({ productId: l.productId, quantity: parseInt(l.quantity, 10), unitPrice: parseFloat(l.unitPrice) }))
      });
      setShowNew(false);
      showToast('success', created.status === 'APPROVED'
        ? `${created.noteNumber} approved. ${describeApplied(created)}`
        : `${created.noteNumber} sent to the admin for approval.`);
      setTab(created.status === 'APPROVED' ? 'APPROVED' : 'PENDING');
      await loadNotes();
      setViewing(created);
    } catch (err: any) {
      setFormError(err.response?.data?.error || err.message || 'Could not save the credit note.');
    } finally {
      setSaving(false);
    }
  };

  const describeApplied = (n: CreditNote) => {
    const parts: string[] = [];
    if (n.appliedToBalance > 0) parts.push(`${formatMoney(n.appliedToBalance)} taken off what they owe`);
    if (n.addedToNextBill > 0) parts.push(`${formatMoney(n.addedToNextBill)} will come off their next bill`);
    return parts.join(', ') + (parts.length ? '.' : '');
  };

  const runAction = async (kind: 'approve' | 'reject' | 'cancel', n: CreditNote) => {
    let rejectWhy: string | undefined;
    if (kind === 'approve' && !window.confirm(`Approve ${n.noteNumber} for ${formatMoney(n.totalAmount)}?\n\n${n.applyTo === 'BALANCE' ? 'It will reduce what the shop owes.' : 'It will come off the shop\'s next bill.'}`)) return;
    if (kind === 'reject') {
      const r = window.prompt(`Reject ${n.noteNumber}? Write why (optional):`, '');
      if (r === null) return;
      rejectWhy = r;
    }
    if (kind === 'cancel' && !window.confirm(n.status === 'APPROVED'
      ? `Cancel approved credit note ${n.noteNumber}?\n\nThe shop's balance and credit go back to how they were before it, and the bottles leave damage stock.`
      : `Withdraw credit note ${n.noteNumber}?`)) return;
    setActing(true);
    try {
      const updated = kind === 'approve'
        ? await CreditNoteService.approve(n.id)
        : kind === 'reject'
          ? await CreditNoteService.reject(n.id, rejectWhy)
          : await CreditNoteService.cancel(n.id);
      showToast('success', kind === 'approve'
        ? `${updated.noteNumber} approved. ${describeApplied(updated)}`
        : kind === 'reject' ? `${updated.noteNumber} rejected.` : `${updated.noteNumber} cancelled.`);
      setViewing(updated);
      await loadNotes();
    } catch (err: any) {
      showToast('error', err.response?.data?.error || err.message || 'Something went wrong.');
    } finally {
      setActing(false);
    }
  };

  const printNote = (n: CreditNote) => {
    const rows = n.items.map((it, i) => `
      <tr>
        <td class="c">${i + 1}</td>
        <td><strong>${esc(it.product?.name)}</strong></td>
        <td class="c">${it.quantity} ${esc(it.product?.unit)}</td>
        <td class="r">${formatMoney(it.unitPrice)}</td>
        <td class="r"><strong>${formatMoney(it.total)}</strong></td>
      </tr>`).join('');
    const howGiven = n.status === 'APPROVED'
      ? `${n.appliedToBalance > 0 ? `<div>Reduced from amount owed: <strong>${formatMoney(n.appliedToBalance)}</strong></div>` : ''}
         ${n.addedToNextBill > 0 ? `<div>To be deducted from next bill: <strong>${formatMoney(n.addedToNextBill)}</strong></div>` : ''}`
      : `<div>${n.applyTo === 'BALANCE' ? 'To reduce the amount owed' : 'To be deducted from the next bill'} (${esc(STATUS_STYLE[n.status]?.label || n.status)})</div>`;
    printHtml(`
      <html>
        <head>
          <title>Credit Note ${esc(n.noteNumber)}</title>
          <style>
            body { font-family: Arial, sans-serif; padding: 24px; color: #0f172a; font-size: 12px; }
            .header { display: flex; align-items: center; border: 1px solid #cbd5e1; padding: 12px 16px; margin-bottom: 14px; }
            .header img { width: 50px; height: 50px; object-fit: contain; }
            .header-center { flex: 1; text-align: center; }
            .header-center h1 { margin: 0; font-size: 16px; }
            .header-center p { margin: 2px 0; font-size: 11px; color: #334155; }
            .title { text-align: center; font-size: 15px; font-weight: bold; letter-spacing: 1px; margin: 8px 0 12px; }
            .meta { display: grid; grid-template-columns: 1fr 1fr; gap: 6px 24px; border: 1px solid #1e293b; border-radius: 6px; padding: 10px 14px; margin-bottom: 12px; }
            table { width: 100%; border-collapse: collapse; }
            th, td { border: 1px solid #1e293b; padding: 5px 8px; text-align: left; }
            th { background: #f8fafc; font-size: 11px; text-transform: uppercase; }
            .c { text-align: center; } .r { text-align: right; font-family: monospace; }
            .total td { font-weight: bold; background: #f1f5f9; font-size: 13px; }
            .given { margin-top: 12px; border: 1px dashed #475569; padding: 8px 12px; line-height: 1.7; }
            .sigs { display: flex; justify-content: space-between; margin-top: 48px; padding: 0 20px; }
            .sig { width: 170px; text-align: center; border-top: 1px dotted #475569; padding-top: 5px; font-size: 11px; }
            .footer { margin-top: 24px; text-align: center; font-size: 10px; color: #64748b; }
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
          <div class="title">CREDIT NOTE</div>
          <div class="meta">
            <div><strong>Credit note #:</strong> ${esc(n.noteNumber)}</div>
            <div><strong>Date:</strong> ${fmtDate(n.approvedAt || n.createdAt)}</div>
            <div><strong>Shop:</strong> ${esc(n.customer?.name)} (${esc(n.customer?.code)})</div>
            <div><strong>Phone:</strong> ${esc(n.customer?.phone)}</div>
            <div><strong>Reason:</strong> ${esc(n.reason)}</div>
            <div><strong>Old bill:</strong> ${esc(n.oldBillNumber || '-')}${n.oldBillDate ? ` of ${fmtDate(n.oldBillDate)}` : ''}</div>
            ${n.notes ? `<div style="grid-column: span 2;"><strong>Note:</strong> ${esc(n.notes)}</div>` : ''}
          </div>
          <table>
            <thead><tr><th class="c" style="width:32px">#</th><th>Item</th><th class="c">Qty</th><th class="r">Rate</th><th class="r">Amount</th></tr></thead>
            <tbody>
              ${rows}
              <tr class="total"><td colspan="4" class="r">TOTAL CREDIT</td><td class="r">${formatMoney(n.totalAmount)}</td></tr>
            </tbody>
          </table>
          <div class="given">${howGiven}
            ${n.stockReturned ? '<div>Goods taken back by the company.</div>' : ''}
          </div>
          <div class="sigs">
            <div class="sig">Prepared by${n.createdBy ? `<br/>${esc(n.createdBy)}` : ''}</div>
            <div class="sig">Approved by${n.approvedBy ? `<br/>${esc(n.approvedBy)}` : ''}</div>
            <div class="sig">Shop owner signature</div>
          </div>
          <div class="footer">Powered by J&amp;co Software Solutions - 0770654279</div>
        </body>
      </html>
    `);
  };

  const tabs: { id: StatusTab; label: string; count?: number }[] = [
    { id: 'PENDING', label: 'Waiting approval', count: stats.pendingCount },
    { id: 'APPROVED', label: 'Approved' },
    { id: 'CLOSED', label: 'Rejected / cancelled' },
    { id: 'ALL', label: 'All' }
  ];

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-5 space-y-6 pb-20 md:pb-8 animate-fadeIn">
      {toast && (
        <div className={`fixed bottom-5 right-5 z-[70] max-w-md px-4 py-3 rounded-2xl shadow-xl border flex items-center gap-2.5 text-xs font-semibold animate-slideUp ${toast.type === 'success' ? 'bg-emerald-950 text-emerald-50 border-emerald-700/50' : 'bg-rose-950 text-rose-50 border-rose-700/50'}`}>
          {toast.type === 'success' ? <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" /> : <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />}
          <span>{toast.text}</span>
        </div>
      )}

      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 flex items-center gap-2">
            <FileMinus className="w-6 h-6 text-blue-600" /> Credit Notes
          </h1>
          <p className="text-sm text-slate-500 mt-0.5">
            Give a shop money back, for example for expired bottles sold on old paper bills.
            {isAdmin ? ' Notes you save are approved at once.' : ' The admin approves each one.'}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={loadNotes} className="p-2.5 rounded-xl border border-slate-200 bg-white text-slate-600 hover:bg-slate-50" title="Refresh">
            {loading ? <AppLoader className="w-4 h-4" /> : <RefreshCw className="w-4 h-4" />}
          </button>
          <button onClick={openNew} className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-slate-900 text-white text-sm font-semibold hover:bg-slate-800 shadow-sm">
            <Plus className="w-4 h-4" /> New credit note
          </button>
        </div>
      </div>

      {/* Summary */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-white rounded-2xl border border-slate-200 p-4">
          <div className="text-xs font-semibold text-amber-700 flex items-center gap-1.5"><Clock className="w-3.5 h-3.5" /> Waiting approval</div>
          <div className="text-xl font-bold text-slate-900 mt-1">{stats.pendingCount}</div>
          <div className="text-xs text-slate-500">{formatMoney(stats.pendingAmount)}</div>
        </div>
        <div className="bg-white rounded-2xl border border-slate-200 p-4">
          <div className="text-xs font-semibold text-emerald-700 flex items-center gap-1.5"><CheckCircle2 className="w-3.5 h-3.5" /> Approved credit</div>
          <div className="text-xl font-bold text-slate-900 mt-1">{formatMoney(stats.approvedAmount)}</div>
        </div>
        <div className="bg-white rounded-2xl border border-slate-200 p-4">
          <div className="text-xs font-semibold text-blue-700 flex items-center gap-1.5"><Wallet className="w-3.5 h-3.5" /> Taken off balances</div>
          <div className="text-xl font-bold text-slate-900 mt-1">{formatMoney(stats.toBalance)}</div>
        </div>
        <div className="bg-white rounded-2xl border border-slate-200 p-4">
          <div className="text-xs font-semibold text-violet-700 flex items-center gap-1.5"><ReceiptText className="w-3.5 h-3.5" /> Given on next bills</div>
          <div className="text-xl font-bold text-slate-900 mt-1">{formatMoney(stats.toNextBill)}</div>
        </div>
      </div>

      {/* Filters */}
      <div className="bg-white rounded-2xl border border-slate-200 p-3 flex flex-col md:flex-row md:items-center gap-3">
        <div className="flex flex-wrap gap-1 bg-slate-100 p-1 rounded-xl">
          {tabs.map(t => (
            <button key={t.id} onClick={() => setTab(t.id)}
              className={`px-3 py-1.5 rounded-lg text-xs font-semibold ${tab === t.id ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700'}`}>
              {t.label}{t.count ? ` (${t.count})` : ''}
            </button>
          ))}
        </div>
        <div className="relative flex-1 md:max-w-sm">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search note #, shop or old bill #"
            className="w-full pl-9 pr-3 py-2 rounded-xl border border-slate-200 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/30" />
        </div>
      </div>

      {/* List */}
      <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
        {loading && notes.length === 0 ? (
          <LoadingBlock text="Loading…" className="p-10" />
        ) : filteredNotes.length === 0 ? (
          <div className="p-10 text-center">
            <FileMinus className="w-10 h-10 text-slate-300 mx-auto" />
            <p className="text-sm font-semibold text-slate-700 mt-2">No credit notes here</p>
            <p className="text-xs text-slate-500 mt-1">Press “New credit note” to give a shop money back.</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-xs uppercase text-slate-500">
                <tr>
                  <th className="text-left px-4 py-3">Credit note</th>
                  <th className="text-left px-4 py-3">Shop</th>
                  <th className="text-left px-4 py-3">Reason / old bill</th>
                  <th className="text-right px-4 py-3">Amount</th>
                  <th className="text-left px-4 py-3">How given</th>
                  <th className="text-left px-4 py-3">Status</th>
                  <th className="text-right px-4 py-3">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredNotes.map(n => (
                  <tr key={n.id} className="hover:bg-slate-50/60">
                    <td className="px-4 py-3">
                      <div className="font-semibold text-slate-900">{n.noteNumber}</div>
                      <div className="text-xs text-slate-500">{fmtDate(n.createdAt)}{n.createdBy ? ` · ${n.createdBy}` : ''}</div>
                    </td>
                    <td className="px-4 py-3">
                      <div className="font-medium text-slate-800">{n.customer?.name}</div>
                      <div className="text-xs text-slate-500">{n.customer?.code}</div>
                    </td>
                    <td className="px-4 py-3">
                      <div className="text-slate-700">{n.reason}</div>
                      <div className="text-xs text-slate-500">{n.oldBillNumber ? `Bill ${n.oldBillNumber}` : 'No bill number'}{n.oldBillDate ? ` · ${fmtDate(n.oldBillDate)}` : ''}</div>
                    </td>
                    <td className="px-4 py-3 text-right font-bold text-slate-900 whitespace-nowrap">{formatMoney(n.totalAmount)}</td>
                    <td className="px-4 py-3 text-xs text-slate-600">
                      {n.status === 'APPROVED' ? (
                        <>
                          {n.appliedToBalance > 0 && <div>Off balance: {formatMoney(n.appliedToBalance)}</div>}
                          {n.addedToNextBill > 0 && <div>Next bill: {formatMoney(n.addedToNextBill)}</div>}
                        </>
                      ) : (
                        <div>{n.applyTo === 'BALANCE' ? 'Reduce what they owe' : 'Off their next bill'}</div>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <span className={`inline-block whitespace-nowrap px-2 py-0.5 rounded-full border text-xs font-semibold ${STATUS_STYLE[n.status]?.cls || ''}`}>
                        {STATUS_STYLE[n.status]?.label || n.status}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center justify-end gap-1.5">
                        {isAdmin && n.status === 'PENDING' && (
                          <button disabled={acting} onClick={() => runAction('approve', n)}
                            className="px-2.5 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-semibold hover:bg-emerald-700 disabled:opacity-50">
                            Approve
                          </button>
                        )}
                        <button onClick={() => setViewing(n)} className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-blue-50 text-blue-700 text-xs font-semibold hover:bg-blue-100">
                          <Eye className="w-3.5 h-3.5" /> View
                        </button>
                        <button onClick={() => printNote(n)} className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-100 text-slate-700 text-xs font-semibold hover:bg-slate-200">
                          <Printer className="w-3.5 h-3.5" /> Print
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

      {/* View one */}
      {viewing && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-4" onClick={() => !acting && setViewing(null)}>
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-2xl max-h-[90vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
            <div className="flex items-start justify-between px-5 py-4 border-b border-slate-100">
              <div>
                <h2 className="text-lg font-bold text-slate-900 flex items-center gap-2">
                  <FileMinus className="w-5 h-5 text-blue-600" /> {viewing.noteNumber}
                  <span className={`px-2 py-0.5 rounded-full border text-xs font-semibold ${STATUS_STYLE[viewing.status]?.cls || ''}`}>
                    {STATUS_STYLE[viewing.status]?.label || viewing.status}
                  </span>
                </h2>
                <p className="text-sm text-slate-500">{viewing.customer?.name} · {viewing.reason}</p>
              </div>
              <button onClick={() => setViewing(null)} className="p-1.5 rounded-lg hover:bg-slate-100"><X className="w-5 h-5 text-slate-500" /></button>
            </div>
            <div className="p-5 space-y-4">
              <div className="grid grid-cols-2 gap-3 text-sm">
                <div><span className="text-slate-500">Old bill:</span> <strong>{viewing.oldBillNumber || '—'}</strong>{viewing.oldBillDate ? ` (${fmtDate(viewing.oldBillDate)})` : ''}</div>
                <div><span className="text-slate-500">Made by:</span> <strong>{viewing.createdBy || '—'}</strong> on {fmtDate(viewing.createdAt)}</div>
                <div><span className="text-slate-500">Bottles taken back:</span> <strong>{viewing.stockReturned ? 'Yes (damage / expired stock)' : 'No'}</strong></div>
                {viewing.approvedBy && <div><span className="text-slate-500">Approved by:</span> <strong>{viewing.approvedBy}</strong> on {fmtDate(viewing.approvedAt)}</div>}
                {viewing.cancelledBy && <div><span className="text-slate-500">{viewing.status === 'REJECTED' ? 'Rejected' : 'Cancelled'} by:</span> <strong>{viewing.cancelledBy}</strong> on {fmtDate(viewing.cancelledAt)}</div>}
                {viewing.rejectReason && <div className="col-span-2"><span className="text-slate-500">Why rejected:</span> {viewing.rejectReason}</div>}
                {viewing.notes && <div className="col-span-2"><span className="text-slate-500">Note:</span> {viewing.notes}</div>}
              </div>
              <table className="w-full text-sm border border-slate-200 rounded-xl overflow-hidden">
                <thead className="bg-slate-50 text-xs uppercase text-slate-500">
                  <tr><th className="text-left px-3 py-2">Item</th><th className="text-center px-3 py-2">Qty</th><th className="text-right px-3 py-2">Rate</th><th className="text-right px-3 py-2">Amount</th></tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {viewing.items.map(it => (
                    <tr key={it.id}>
                      <td className="px-3 py-2 font-medium">{it.product?.name}</td>
                      <td className="px-3 py-2 text-center">{it.quantity} {it.product?.unit}</td>
                      <td className="px-3 py-2 text-right">{formatMoney(it.unitPrice)}</td>
                      <td className="px-3 py-2 text-right font-semibold">{formatMoney(it.total)}</td>
                    </tr>
                  ))}
                  <tr className="bg-slate-50 font-bold">
                    <td colSpan={3} className="px-3 py-2 text-right">Total credit</td>
                    <td className="px-3 py-2 text-right">{formatMoney(viewing.totalAmount)}</td>
                  </tr>
                </tbody>
              </table>
              <div className="rounded-xl bg-blue-50 border border-blue-100 p-3 text-sm text-blue-900">
                {viewing.status === 'APPROVED' ? (
                  <>
                    {viewing.appliedToBalance > 0 && <div>✓ {formatMoney(viewing.appliedToBalance)} was taken off what the shop owes.</div>}
                    {viewing.addedToNextBill > 0 && <div>✓ {formatMoney(viewing.addedToNextBill)} will come off the shop's next bill.</div>}
                  </>
                ) : viewing.status === 'PENDING' ? (
                  <div>When approved, this will {viewing.applyTo === 'BALANCE' ? 'reduce what the shop owes (any amount over what they owe goes to their next bill)' : 'come off the shop\'s next bill'}.</div>
                ) : (
                  <div>This credit note was not given.</div>
                )}
              </div>
            </div>
            <div className="px-5 py-4 border-t border-slate-100 flex flex-wrap items-center justify-end gap-2">
              {(viewing.status === 'PENDING' || (isAdmin && viewing.status === 'APPROVED')) && (
                <button disabled={acting} onClick={() => runAction('cancel', viewing)}
                  className="mr-auto flex items-center gap-1.5 px-3 py-2 rounded-xl text-rose-700 text-sm font-semibold hover:bg-rose-50 disabled:opacity-50">
                  <Ban className="w-4 h-4" /> {viewing.status === 'APPROVED' ? 'Cancel credit note' : 'Withdraw'}
                </button>
              )}
              <button onClick={() => printNote(viewing)} className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-slate-100 text-slate-700 text-sm font-semibold hover:bg-slate-200">
                <Printer className="w-4 h-4" /> Print
              </button>
              {isAdmin && viewing.status === 'PENDING' && (
                <>
                  <button disabled={acting} onClick={() => runAction('reject', viewing)} className="px-4 py-2 rounded-xl border border-rose-200 text-rose-700 text-sm font-semibold hover:bg-rose-50 disabled:opacity-50">Reject</button>
                  <button disabled={acting} onClick={() => runAction('approve', viewing)} className="px-4 py-2 rounded-xl bg-emerald-600 text-white text-sm font-semibold hover:bg-emerald-700 disabled:opacity-50">Approve</button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* New credit note */}
      {showNew && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-4xl max-h-[92vh] flex flex-col">
            <div className="flex items-start justify-between px-5 py-4 border-b border-slate-100">
              <div>
                <h2 className="text-lg font-bold text-slate-900 flex items-center gap-2"><FileMinus className="w-5 h-5 text-blue-600" /> New credit note</h2>
                <p className="text-sm text-slate-500">Write down what the shop is giving back and how much money they get.</p>
              </div>
              <button onClick={() => !saving && setShowNew(false)} className="p-1.5 rounded-lg hover:bg-slate-100"><X className="w-5 h-5 text-slate-500" /></button>
            </div>

            <div className="p-5 space-y-5 overflow-y-auto">
              {/* 1. Shop */}
              <section>
                <h3 className="text-sm font-bold text-slate-800 mb-2">1. Shop</h3>
                <div className="grid md:grid-cols-2 gap-3">
                  <input value={shopFilter} onChange={e => setShopFilter(e.target.value)} placeholder="Type to find the shop (name, code or phone)"
                    className="px-3 py-2.5 rounded-xl border border-slate-200 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500/30" />
                  <select value={customerId} onChange={e => setCustomerId(e.target.value)}
                    className="px-3 py-2.5 rounded-xl border border-slate-200 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/30">
                    <option value="">{customers.length ? `Pick the shop (${shopOptions.length} found)` : 'Loading shops…'}</option>
                    {shopOptions.map(c => <option key={c.id} value={c.id}>{c.name} ({c.code})</option>)}
                    {selectedCustomer && !shopOptions.some(c => c.id === selectedCustomer.id) && (
                      <option value={selectedCustomer.id}>{selectedCustomer.name} ({selectedCustomer.code})</option>
                    )}
                  </select>
                </div>
                {selectedCustomer && (
                  <div className="mt-2 text-xs text-slate-600 flex flex-wrap gap-x-4">
                    <span>Owes now: <strong className="text-slate-900">{formatMoney(selectedCustomer.outstandingBalance || 0)}</strong></span>
                    <span>Credit waiting for next bill: <strong className="text-slate-900">{formatMoney(selectedCustomer.returnCreditBalance || 0)}</strong></span>
                  </div>
                )}
              </section>

              {/* 2. Old bill & reason */}
              <section>
                <h3 className="text-sm font-bold text-slate-800 mb-2">2. Old bill and reason</h3>
                <div className="grid md:grid-cols-3 gap-3">
                  <label className="text-xs font-semibold text-slate-600">Old paper bill number
                    <input value={oldBillNumber} onChange={e => setOldBillNumber(e.target.value)} placeholder="e.g. 4521"
                      className="mt-1 w-full px-3 py-2.5 rounded-xl border border-slate-200 text-sm font-normal" />
                  </label>
                  <label className="text-xs font-semibold text-slate-600">Old bill date
                    <input type="date" max={todayIso()} value={oldBillDate} onChange={e => setOldBillDate(e.target.value)}
                      className="mt-1 w-full px-3 py-2.5 rounded-xl border border-slate-200 text-sm font-normal" />
                  </label>
                  <label className="text-xs font-semibold text-slate-600">Reason
                    <select value={reason} onChange={e => setReason(e.target.value)}
                      className="mt-1 w-full px-3 py-2.5 rounded-xl border border-slate-200 text-sm font-normal bg-white">
                      {REASONS.map(r => <option key={r} value={r}>{r}</option>)}
                    </select>
                  </label>
                  {reason === 'Other' && (
                    <input value={otherReason} onChange={e => setOtherReason(e.target.value)} placeholder="Write the reason"
                      className="md:col-span-3 px-3 py-2.5 rounded-xl border border-slate-200 text-sm" />
                  )}
                </div>
              </section>

              {/* 3. Items */}
              <section>
                <h3 className="text-sm font-bold text-slate-800 mb-2">3. Items given back</h3>
                <div className="border border-slate-200 rounded-xl overflow-hidden">
                  <table className="w-full text-sm">
                    <thead className="bg-slate-50 text-xs uppercase text-slate-500">
                      <tr>
                        <th className="text-left px-3 py-2">Item</th>
                        <th className="text-center px-3 py-2 w-24">Qty</th>
                        <th className="text-center px-3 py-2 w-32">Rate (Rs)</th>
                        <th className="text-right px-3 py-2 w-32">Amount</th>
                        <th className="w-10"></th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {lines.map((l, idx) => (
                        <tr key={idx}>
                          <td className="px-3 py-2">
                            <select value={l.productId} onChange={e => updateLine(idx, { productId: e.target.value })}
                              className="w-full px-2 py-2 rounded-lg border border-slate-200 text-sm bg-white">
                              <option value="">Pick an item…</option>
                              {products.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
                            </select>
                          </td>
                          <td className="px-3 py-2">
                            <input type="number" min={1} step={1} value={l.quantity} onChange={e => updateLine(idx, { quantity: e.target.value })}
                              className="w-full px-2 py-2 rounded-lg border border-slate-200 text-sm text-center" />
                          </td>
                          <td className="px-3 py-2">
                            <input type="number" min={0} step="0.01" value={l.unitPrice} onChange={e => updateLine(idx, { unitPrice: e.target.value })}
                              className="w-full px-2 py-2 rounded-lg border border-slate-200 text-sm text-center" />
                          </td>
                          <td className="px-3 py-2 text-right font-semibold whitespace-nowrap">{formatMoney(lineTotal(l))}</td>
                          <td className="px-2 py-2 text-center">
                            {lines.length > 1 && (
                              <button onClick={() => setLines(prev => prev.filter((_, i) => i !== idx))} className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50" title="Remove">
                                <Trash2 className="w-4 h-4" />
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <div className="px-3 py-2 bg-slate-50 border-t border-slate-100">
                    <button onClick={() => setLines(prev => [...prev, { productId: '', quantity: '1', unitPrice: '' }])}
                      className="flex items-center gap-1.5 text-sm font-semibold text-blue-700 hover:text-blue-800">
                      <Plus className="w-4 h-4" /> Add another item
                    </button>
                  </div>
                </div>
                <p className="text-xs text-slate-500 mt-1.5">The rate starts at today's price. Change it to the price on the old bill if it was different.</p>
                <label className="mt-2 flex items-center gap-2 text-sm text-slate-700">
                  <input type="checkbox" checked={stockReturned} onChange={e => setStockReturned(e.target.checked)} className="w-4 h-4 rounded" />
                  We took these bottles back (they go to damage / expired stock, not to sellable stock)
                </label>
              </section>

              {/* 4. How to give it */}
              <section>
                <h3 className="text-sm font-bold text-slate-800 mb-2">4. How should the shop get this money?</h3>
                <div className="grid md:grid-cols-2 gap-3">
                  <button type="button" onClick={() => setApplyTo('BALANCE')}
                    className={`text-left p-4 rounded-2xl border-2 transition ${applyTo === 'BALANCE' ? 'border-blue-600 bg-blue-50' : 'border-slate-200 hover:border-slate-300'}`}>
                    <div className="flex items-center gap-2 font-bold text-slate-900"><Wallet className="w-4 h-4 text-blue-600" /> Reduce what they owe</div>
                    <p className="text-xs text-slate-600 mt-1">Pays off their oldest unpaid bills now. If it is more than they owe, the rest comes off their next bill.</p>
                    {selectedCustomer && <p className="text-xs text-slate-800 mt-1.5 font-semibold">They owe {formatMoney(selectedCustomer.outstandingBalance || 0)} now.</p>}
                  </button>
                  <button type="button" onClick={() => setApplyTo('NEXT_BILL')}
                    className={`text-left p-4 rounded-2xl border-2 transition ${applyTo === 'NEXT_BILL' ? 'border-violet-600 bg-violet-50' : 'border-slate-200 hover:border-slate-300'}`}>
                    <div className="flex items-center gap-2 font-bold text-slate-900"><ReceiptText className="w-4 h-4 text-violet-600" /> Take it off their next bill</div>
                    <p className="text-xs text-slate-600 mt-1">Their next bill (rep app, office bill or pre-order delivery) will be smaller by this amount. It shows on the bill as a credit line.</p>
                  </button>
                </div>
              </section>

              <label className="block text-xs font-semibold text-slate-600">Note (optional)
                <input value={noteText} onChange={e => setNoteText(e.target.value)} placeholder="e.g. Checked by rep Kamal on 24 Dec"
                  className="mt-1 w-full px-3 py-2.5 rounded-xl border border-slate-200 text-sm font-normal" />
              </label>

              {formError && (
                <div className="flex items-center gap-2 p-3 rounded-xl bg-rose-50 border border-rose-200 text-sm text-rose-800">
                  <AlertCircle className="w-4 h-4 shrink-0" /> {formError}
                </div>
              )}
            </div>

            <div className="px-5 py-4 border-t border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="text-sm text-slate-600">Total credit <span className="text-xl font-bold text-slate-900 ml-1">{formatMoney(noteTotal)}</span></div>
              <div className="flex items-center gap-2">
                <button disabled={saving} onClick={() => setShowNew(false)} className="px-4 py-2.5 rounded-xl text-sm font-semibold text-slate-600 hover:bg-slate-100">Cancel</button>
                <button disabled={saving} onClick={handleSave}
                  className="px-5 py-2.5 rounded-xl bg-blue-600 text-white text-sm font-semibold hover:bg-blue-700 disabled:opacity-50">
                  {saving ? 'Saving…' : isAdmin ? 'Save and approve' : 'Send for approval'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default CreditNotes;
