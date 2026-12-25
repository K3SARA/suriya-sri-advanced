import React, { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import {
  X,
  Printer,
  Bluetooth,
  FileText,
  Check,
  Loader2,
  Smartphone,
  Settings,
  Ban
} from 'lucide-react';
import { Order, SystemSettings } from '../types';
import { useCurrency } from '../context/CurrencyContext';
import { OrderService, SettingsService } from '../services/api';
import {
  printToBluetoothThermalPrinter,
  executeSystemPrint,
  build80mmEscPosReceipt,
  getLastUsedPrinter
} from '../utils/bluetoothPrinter';
import { BluetoothPrinterModal } from './BluetoothPrinterModal';
import { Capacitor } from '@capacitor/core';

interface InvoiceModalProps {
  order: Order | null;
  onClose: () => void;
  defaultFormat?: '80mm' | 'a4';
}

export const InvoiceModal: React.FC<InvoiceModalProps> = ({
  order,
  onClose,
  defaultFormat = '80mm'
}) => {
  const { formatMoney } = useCurrency();
  const [companySettings, setCompanySettings] = useState<SystemSettings | null>(null);
  const [format, setFormat] = useState<'80mm' | 'a4'>(defaultFormat);
  const [btStatus, setBtStatus] = useState<string | null>(null);
  const [btLoading, setBtLoading] = useState<boolean>(false);
  const [btSuccess, setBtSuccess] = useState<boolean>(false);
  const [showBtPicker, setShowBtPicker] = useState<boolean>(false);
  const [receiptBytes, setReceiptBytes] = useState<Uint8Array | null>(null);
  const [loadedOrder, setLoadedOrder] = useState<Order | null>(order);
  const [loadingDetails, setLoadingDetails] = useState<boolean>(false);
  const [cancelling, setCancelling] = useState<boolean>(false);
  const [cancelMessage, setCancelMessage] = useState<{ ok: boolean; lines: string[] } | null>(null);
  const isAdmin = (() => {
    try {
      return JSON.parse(localStorage.getItem('distributor_auth_user') || '{}')?.role === 'ADMIN';
    } catch {
      return false;
    }
  })();

  useEffect(() => {
    setLoadedOrder(order);
    if (order) {
      SettingsService.get()
        .then((s) => setCompanySettings(s))
        .catch(() => {});

      if (order.id && (!order.items || order.items.length === 0)) {
        setLoadingDetails(true);
        OrderService.getById(order.id)
          .then((fullOrder) => {
            if (fullOrder) setLoadedOrder(fullOrder);
          })
          .catch((err) => {
            console.error('Failed to fetch full order details:', err);
          })
          .finally(() => setLoadingDetails(false));
      }
    }
  }, [order]);

  // While the invoice is open, printing shows only the invoice (see index.css @media print).
  useEffect(() => {
    if (!order) return;
    document.body.classList.add('invoice-modal-open');
    return () => document.body.classList.remove('invoice-modal-open');
  }, [order]);

  useEffect(() => {
    setCancelMessage(null);
  }, [order?.id]);

  const activeOrder = loadedOrder || order;

  if (!activeOrder) return null;

  const isCancelled = activeOrder.status === 'CANCELLED';
  // Offline bills that have not reached the server yet have a local id and cannot be cancelled
  const canCancel = isAdmin && !isCancelled && !!activeOrder.id && !String(activeOrder.id).startsWith('offline_');

  const handleCancelBill = async () => {
    const ok = window.confirm(
      `Cancel bill ${activeOrder.orderNumber}?\n\n` +
      'This puts the goods back in stock, removes what the shop owes for it, gives back any return credit it used, ' +
      'reverses its empty bottles and voids an uncashed cheque taken with it.\n\nThis cannot be undone.'
    );
    if (!ok) return;
    try {
      setCancelling(true);
      const res: any = await OrderService.updateStatus(activeOrder.id, 'CANCELLED');
      setLoadedOrder({ ...activeOrder, status: 'CANCELLED' } as Order);
      setCancelMessage({ ok: true, lines: [`Bill ${activeOrder.orderNumber} cancelled.`, ...(res?.cancellationNotes || [])] });
    } catch (err: any) {
      setCancelMessage({ ok: false, lines: [err?.response?.data?.error || 'Could not cancel the bill. Check the server connection.'] });
    } finally {
      setCancelling(false);
    }
  };

  const items = activeOrder.items || [];
  const returns = activeOrder.returns || [];
  const customer = activeOrder.customer;
  const lorry = activeOrder.lorry;

  const handleSystemPrint = () => {
    executeSystemPrint({
      allowThermal: true,
      prepare: paper => setFormat(paper === 'THERMAL_80' ? '80mm' : 'a4')
    });
  };

  const handleBluetoothPrint = async () => {
    if (!activeOrder) return;
    const bytes = build80mmEscPosReceipt(activeOrder, companySettings);
    setReceiptBytes(bytes);

    if (Capacitor.isNativePlatform()) {
      const last = getLastUsedPrinter();
      if (!last) {
        setShowBtPicker(true);
        return;
      }
    }

    setBtLoading(true);
    setBtStatus('Connecting Bluetooth printer...');
    setBtSuccess(false);

    try {
      const result = await printToBluetoothThermalPrinter(
        activeOrder,
        companySettings,
        (status) => setBtStatus(status)
      );

      if (result.success) {
        setBtSuccess(true);
        setTimeout(() => {
          setBtStatus(null);
          setBtLoading(false);
          setBtSuccess(false);
        }, 3000);
      } else if (result.needsPicker) {
        setBtLoading(false);
        setBtStatus(null);
        setShowBtPicker(true);
      } else {
        setBtLoading(false);
        setBtStatus(result.message);
        setTimeout(() => setBtStatus(null), 4000);
      }
    } catch (err: any) {
      setBtLoading(false);
      setBtStatus(err?.message || 'Bluetooth printing failed');
      setTimeout(() => setBtStatus(null), 4000);
    }
  };

  return createPortal(
    <div
      className="invoice-print-root fixed inset-0 z-[100] bg-black/50 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4"
      style={{ zIndex: 100 }}
    >
      <div className={`invoice-print-card bg-white rounded-2xl sm:rounded-3xl shadow-2xl w-full overflow-hidden flex flex-col max-h-[95vh] transition-all duration-200 ${
        format === '80mm' ? 'max-w-md' : 'max-w-2xl'
      }`}>
        {/* Modal Controls Toolbar */}
        <div className="px-3 sm:px-5 py-3 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2 bg-slate-50/80 print:hidden shrink-0">
          <div className="flex items-center gap-1.5 sm:gap-2">
            {/* Format Switcher */}
            <div className="flex items-center bg-slate-200/80 p-0.5 rounded-xl text-xs font-semibold">
              <button
                type="button"
                onClick={() => setFormat('80mm')}
                className={`px-2.5 py-1 rounded-lg flex items-center gap-1 transition ${
                  format === '80mm'
                    ? 'bg-white text-blue-700 shadow-2xs font-bold'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
                title="80mm Thermal Receipt (Mobile / Bluetooth)"
              >
                <Smartphone className="w-3.5 h-3.5 text-blue-600" />
                <span>80mm Thermal</span>
              </button>

              <button
                type="button"
                onClick={() => setFormat('a4')}
                className={`px-2.5 py-1 rounded-lg flex items-center gap-1 transition ${
                  format === 'a4'
                    ? 'bg-white text-blue-700 shadow-2xs font-bold'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
                title="Full A4 / Slip"
              >
                <FileText className="w-3.5 h-3.5 text-slate-500" />
                <span>A4 Slip</span>
              </button>
            </div>

            {activeOrder.paperBillNumber && (
              <span className="text-xs font-mono font-bold px-2 py-0.5 rounded-full bg-slate-100 border border-slate-200 text-slate-700 hidden sm:inline">
                Slip: {activeOrder.paperBillNumber}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            {/* Direct Bluetooth Print button */}
            <button
              type="button"
              onClick={handleBluetoothPrint}
              disabled={btLoading}
              className="px-2.5 sm:px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-xs font-bold flex items-center gap-1.5 shadow-2xs transition disabled:opacity-60 cursor-pointer"
              title="Connect & Print directly to any Bluetooth thermal printer (ESC/POS)"
            >
              {btLoading ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : btSuccess ? (
                <Check className="w-3.5 h-3.5 text-emerald-300" />
              ) : (
                <Bluetooth className="w-3.5 h-3.5" />
              )}
              <span className="hidden sm:inline">
                {btLoading ? 'Printing...' : btSuccess ? 'Printed!' : 'Bluetooth Print'}
              </span>
            </button>

            {/* Select / Change Bluetooth Printer Modal trigger */}
            {Capacitor.isNativePlatform() && (
              <button
                type="button"
                onClick={() => {
                  if (activeOrder) {
                    setReceiptBytes(build80mmEscPosReceipt(activeOrder, companySettings));
                  }
                  setShowBtPicker(true);
                }}
                className="p-1.5 text-slate-500 hover:text-indigo-600 rounded-xl hover:bg-indigo-50 border border-slate-200 transition cursor-pointer"
                title="Select or Switch Paired Bluetooth Thermal Printer"
              >
                <Settings className="w-3.5 h-3.5 text-indigo-600" />
              </button>
            )}

            {/* Standard System Print Button */}
            <button
              type="button"
              onClick={handleSystemPrint}
              className="px-3 sm:px-3.5 py-1.5 bg-[#0071E3] hover:bg-blue-600 text-white rounded-xl text-xs font-bold flex items-center gap-1.5 shadow-2xs transition cursor-pointer"
              title="Print via System Print Spooler (Supports all Bluetooth / USB printers)"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>Print</span>
            </button>

            {canCancel && (
              <button
                type="button"
                onClick={handleCancelBill}
                disabled={cancelling}
                className="px-2.5 sm:px-3 py-1.5 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 rounded-xl text-xs font-bold flex items-center gap-1.5 transition cursor-pointer disabled:opacity-50"
                title="Cancel this bill (admin only)"
              >
                <Ban className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">{cancelling ? 'Cancelling...' : 'Cancel Bill'}</span>
              </button>
            )}

            <button
              type="button"
              onClick={onClose}
              className="p-1.5 text-slate-500 hover:text-slate-600 rounded-xl hover:bg-slate-100 transition cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Cancelled bill / cancellation result */}
        {(isCancelled || cancelMessage) && (
          <div className={`px-4 py-2 text-xs font-medium border-b print:hidden ${
            cancelMessage && !cancelMessage.ok
              ? 'bg-amber-50 text-amber-800 border-amber-200'
              : 'bg-rose-50 text-rose-800 border-rose-200'
          }`}>
            {cancelMessage ? (
              cancelMessage.lines.map((line, i) => <p key={i} className={i === 0 ? 'font-bold' : ''}>{line}</p>)
            ) : (
              <p className="font-bold">This bill is cancelled.</p>
            )}
          </div>
        )}

        {/* Live Bluetooth Status Banner (if active) */}
        {btStatus && (
          <div className={`px-4 py-2 text-xs font-medium flex items-center gap-2 border-b print:hidden transition-all ${
            btSuccess
              ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
              : btStatus.includes('failed') || btStatus.includes('not supported') || btStatus.includes('cancelled')
              ? 'bg-amber-50 text-amber-800 border-amber-200'
              : 'bg-blue-50 text-blue-800 border-blue-200 animate-pulse'
          }`}>
            {btSuccess ? (
              <Check className="w-4 h-4 text-emerald-600 shrink-0" />
            ) : (
              <Bluetooth className="w-4 h-4 text-indigo-600 shrink-0" />
            )}
            <span className="truncate">{btStatus}</span>
          </div>
        )}

        {/* Printable Delivery Note & Invoice Body */}
        {format === 'a4' && <style>{'@media print { @page { size: A4 portrait; margin: 8mm; } }'}</style>}
        <div id="printable-invoice" className="overflow-y-auto bg-slate-100/50 p-2 sm:p-4">
          {isCancelled && (
            <div className="mb-2 mx-auto max-w-[320px] text-center border-2 border-rose-600 text-rose-700 font-black tracking-[0.3em] text-sm py-1 rounded-lg print:text-black print:border-black">
              CANCELLED
            </div>
          )}
          {format === '80mm' ? (
            /* ========================================================
               80MM THERMAL RECEIPT LAYOUT (OPTIMIZED FOR BLUETOOTH PRINTERS)
               ======================================================== */
            <div className="receipt-80mm max-w-[320px] w-full mx-auto bg-white p-3.5 sm:p-4 shadow-sm border border-slate-200 rounded-xl print:border-none print:rounded-none print:shadow-none text-black font-mono text-xs leading-tight select-text">
              {/* Receipt Logo & Header */}
              <div className="text-center space-y-1 pb-2">
                {/* Suriya Sri Holdings Logo */}
                <div className="flex justify-center mb-1.5">
                  <img
                    src="/pepsi-logo.png"
                    alt="Suriya Sri Holdings"
                    className="w-16 h-16 sm:w-20 sm:h-20 object-contain mx-auto rounded-xl border border-slate-200/60 shadow-2xs print:border-none"
                  />
                </div>

                <h2 className="text-sm sm:text-base font-black tracking-wider uppercase text-black leading-tight">
                  {companySettings?.companyName || 'Suriya Sri Holdings'}
                </h2>
                
                <p className="text-xs sm:text-xs text-black font-medium leading-tight">
                  {companySettings?.address || '431 Madawala Road, Nawayalathenna, Katugastota'}
                </p>
                <p className="text-xs sm:text-xs text-black font-bold">
                  Tel: {companySettings?.phone || '077 022 2802 / 077 161 6370 / 075 777 8222'}
                </p>
                <p className="text-xs sm:text-xs text-black font-medium">
                  Email: {companySettings?.email || 'suriyasriholdings@gmail.com'}
                </p>
                {companySettings?.registrationNumber && (
                  <p className="text-xs text-black">Reg No: {companySettings.registrationNumber}</p>
                )}
              </div>

              {/* Header Double Divider */}
              <div className="border-t-2 border-black my-1.5" />
              <div className="text-center font-bold text-xs py-0.5 tracking-wider">
                {activeOrder.isExchangeOrder || (items.length > 0 && returns.length > 0)
                  ? '*** GOODS RETURN & EXCHANGE SLIP ***'
                  : (activeOrder.orderNumber?.startsWith('RET-') || (items.length === 0 && returns.length > 0)
                    ? '*** GOODS RETURN CREDIT VOUCHER ***'
                    : '*** SALES BILL / DELIVERY SLIP ***')}
              </div>
              <div className="border-t border-black border-dashed my-1.5" />

              {/* Bill Details */}
              <div className="space-y-0.5 text-xs">
                <div className="flex justify-between">
                  <span>Date: {new Date(activeOrder.createdAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}</span>
                  <span>Time: {new Date(activeOrder.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                </div>
                <div className="flex justify-between font-bold">
                  <span>Bill #: {activeOrder.paperBillNumber || activeOrder.orderNumber}</span>
                  <span>Ref: {activeOrder.orderNumber}</span>
                </div>
                {lorry && (
                  <div>
                    <span className="font-semibold">Lorry:</span> {lorry.vehicleNumber} ({lorry.driverName})
                  </div>
                )}
                {(activeOrder.route?.name || lorry?.route?.name) && (
                  <div>
                    <span className="font-semibold">Route:</span> {activeOrder.route?.name || lorry?.route?.name}
                  </div>
                )}
              </div>

              {/* Customer Box */}
              <div className="border-t border-black border-dashed my-1.5" />
              <div className="text-xs space-y-0.5">
                <div className="font-bold">
                  Customer: {customer?.name || 'Walk-in Customer'} {customer?.code ? `[${customer.code}]` : ''}
                </div>
                {customer?.companyName && (
                  <div>Shop: {customer.companyName}</div>
                )}
                {(customer?.deliveryAddress || customer?.city) && (
                  <div>Addr: {customer?.deliveryAddress || customer?.city}</div>
                )}
                {customer?.phone && (
                  <div>Tel: {customer.phone}</div>
                )}
              </div>

              {/* Items Table (2-line 80mm format: Item name line 1, Qty x Price & Total line 2) */}
              {items.length > 0 && (
                <>
                  <div className="border-t-2 border-black my-1.5" />
                  <div className="flex justify-between font-bold text-xs pb-1">
                    <span>ITEM DESCRIPTION</span>
                    <span>TOTAL</span>
                  </div>
                  <div className="border-t border-black border-dashed mb-1.5" />

                  <div className="space-y-1.5 text-xs">
                    {items.map((item) => (
                      <div key={item.id} className="leading-tight">
                        <div className="font-bold break-words">{item.product?.name || 'Item'}</div>
                        <div className="flex justify-between pl-1">
                          <span>
                            {item.quantity} {item.product?.unit || 'pcs'} x {formatMoney(item.unitPrice)}
                          </span>
                          <span className="font-bold">{formatMoney(item.lineTotal)}</span>
                        </div>
                        {item.discountAmount !== undefined && item.discountAmount > 0 && (
                          <div className="pl-1 text-xs text-black">
                            &gt;&gt; ITEM DISC{item.discountPercent ? ` (${item.discountPercent}%)` : ''}: -{formatMoney(item.discountAmount)}
                          </div>
                        )}
                        {item.freeQuantity > 0 && (
                          <div className="pl-1 font-bold text-xs text-black">
                            &gt;&gt; FREE PROMO: +{item.freeQuantity} {item.product?.unit || 'pcs'} (Rs. 0)
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </>
              )}

              {loadingDetails && (
                <div className="flex items-center justify-center gap-1.5 py-3 text-slate-500 font-sans">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-[#0C3B9B]" />
                  <span>Loading items...</span>
                </div>
              )}
              {items.length === 0 && returns.length === 0 && !loadingDetails && (
                <div className="text-center py-2 text-slate-500 font-sans italic text-xs">
                  No items recorded for this bill.
                </div>
              )}

              {/* Returned & Damaged Items (80mm) */}
              {returns && returns.length > 0 && (
                <>
                  <div className="border-t border-black border-dashed my-1.5" />
                  <div className="flex justify-between font-bold text-xs pb-1">
                    <span>RETURNED / DAMAGED ITEMS</span>
                    <span>DEDUCT</span>
                  </div>
                  <div className="border-t border-black border-dashed mb-1.5" />
                  <div className="space-y-1 text-xs">
                    {returns.map((ret) => (
                      <div key={ret.id} className="leading-tight">
                        <div className="font-bold break-words">
                          [{ret.returnType === 'DAMAGE' ? 'DMG' : 'RET'}] {ret.product?.name || 'Product'}
                        </div>
                        <div className="flex justify-between pl-1">
                          <span>
                            {ret.quantity} {ret.product?.unit || 'pcs'} x {formatMoney(ret.unitPrice)}
                            {ret.reason ? ` (${ret.reason})` : ''}
                          </span>
                          <span className="font-bold text-black">-{formatMoney(ret.total)}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}

              {/* Totals Section */}
              <div className="border-t border-black border-dashed my-1.5" />
              <div className="space-y-1 text-xs">
                <div className="flex justify-between">
                  <span>Subtotal:</span>
                  <span>{formatMoney(activeOrder.subtotal || 0)}</span>
                </div>

                {items.some((i) => (i.freeQuantity || 0) > 0) && (
                  <div className="flex justify-between font-semibold">
                    <span>Promotional Units:</span>
                    <span>
                      {items.reduce((acc, i) => acc + (i.freeQuantity || 0), 0)} Free pcs
                    </span>
                  </div>
                )}

                {(activeOrder.discountAmount || 0) > 0 && (
                  <div className="flex justify-between">
                    <span>Discount:</span>
                    <span>-{formatMoney(activeOrder.discountAmount)}</span>
                  </div>
                )}

                {activeOrder.returnAmount !== undefined && activeOrder.returnAmount > 0 && (
                  <div className="flex justify-between font-bold">
                    <span>Returns / Damages:</span>
                    <span>-{formatMoney(activeOrder.returnAmount)}</span>
                  </div>
                )}

                {activeOrder.appliedCreditAmount !== undefined && activeOrder.appliedCreditAmount > 0 && (
                  <div className="flex justify-between font-bold text-amber-800">
                    <span>Less: Shop Credit (credit note / returns):</span>
                    <span>-{formatMoney(activeOrder.appliedCreditAmount)}</span>
                  </div>
                )}

                {activeOrder.bottleChargeAmount !== undefined && activeOrder.bottleChargeAmount > 0 && (
                  <div className="flex justify-between font-bold text-amber-900">
                    <span>Bottle Damage Fee:</span>
                    <span>+{formatMoney(activeOrder.bottleChargeAmount)}</span>
                  </div>
                )}

                <div className="border-t-2 border-black my-1" />
                <div className="flex justify-between text-xs font-black py-0.5">
                  <span>NET TOTAL:</span>
                  <span>{formatMoney(activeOrder.netTotal || 0)}</span>
                </div>
                <div className="border-t-2 border-black my-1" />

                <div className="flex justify-between">
                  <span>Payment Method:</span>
                  <span className="font-bold">{activeOrder.paymentMethod || 'CASH'}</span>
                </div>
                {(activeOrder.paymentMethod === 'CHEQUE' || activeOrder.chequeNumber) && (
                  <>
                    {activeOrder.chequeNumber && (
                      <div className="flex justify-between">
                        <span>Cheque No:</span>
                        <span className="font-bold">{activeOrder.chequeNumber}</span>
                      </div>
                    )}
                    {activeOrder.bankName && (
                      <div className="flex justify-between">
                        <span>Bank:</span>
                        <span className="font-bold">{activeOrder.bankName}</span>
                      </div>
                    )}
                    {activeOrder.chequeDate && (
                      <div className="flex justify-between">
                        <span>Cheque Date:</span>
                        <span className="font-bold">{new Date(activeOrder.chequeDate).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}</span>
                      </div>
                    )}
                  </>
                )}
                <div className="flex justify-between">
                  <span>Amount Paid:</span>
                  <span className="font-bold">{formatMoney(activeOrder.cashReceived || 0)}</span>
                </div>

                {(activeOrder.netTotal || 0) - (activeOrder.cashReceived || 0) > 0 && (
                  <div className="flex justify-between font-bold">
                    <span>Credit Balance Due:</span>
                    <span>{formatMoney((activeOrder.netTotal || 0) - (activeOrder.cashReceived || 0))}</span>
                  </div>
                )}

                {(activeOrder.cashReceived || 0) > (activeOrder.netTotal || 0) && (
                  <div className="flex justify-between font-bold">
                    <span>Change Returned:</span>
                    <span>{formatMoney((activeOrder.cashReceived || 0) - (activeOrder.netTotal || 0))}</span>
                  </div>
                )}
              </div>

              {activeOrder.notes && (
                <>
                  <div className="border-t border-black border-dashed my-1.5" />
                  <div className="text-xs">
                    <span className="font-bold">Notes:</span> {activeOrder.notes}
                  </div>
                </>
              )}

              {/* Policy & Terms */}
              <div className="border-t border-black border-dashed my-2" />
              <div className="text-center text-xs space-y-0.5">
                {companySettings?.invoiceFooterNote ? (
                  <p>{companySettings.invoiceFooterNote}</p>
                ) : (
                  <>
                    <p>Goods received in satisfactory condition.</p>
                    <p className="font-bold">Thank you for your business!</p>
                  </>
                )}
              </div>

              {/* Tear-off Signatures */}
              <div className="mt-4 pt-2 border-t border-black border-dashed text-xs space-y-3">
                <div className="flex justify-between items-end gap-2">
                  <div>
                    <p className="font-bold mb-3">Delivered By:</p>
                    <div className="border-b border-black w-24"></div>
                    <p className="mt-0.5 text-xs">{lorry?.driverName || 'Driver Sign'}</p>
                  </div>
                  <div className="text-right">
                    <p className="font-bold mb-3">Received By:</p>
                    <div className="border-b border-black w-24 ml-auto"></div>
                    <p className="mt-0.5 text-xs">Shop Stamp / Sign</p>
                  </div>
                </div>
              </div>

              {/* Powered By Footer */}
              <div className="mt-3 pt-2 border-t border-black border-dashed text-center space-y-0.5 select-none text-black">
                <p className="text-xs font-semibold tracking-wide">
                  Powered By J&amp;co. Software Solution
                </p>
                <p className="text-xs font-mono font-medium">
                  +94 77 065 4279
                </p>
              </div>

              {/* Bottom Thermal Paper Margin */}
              <div className="pt-3 text-center text-xs text-slate-500 print:text-black">
                - - - - - - - - - - - - - - - - - -
              </div>
            </div>
          ) : (
            /* ========================================================
               A4 / FULL SLIP LAYOUT (OFFICE / DESKTOP DISPATCH)
               ======================================================== */
            <div className="bg-white p-5 sm:p-7 rounded-2xl shadow-sm border border-slate-200 space-y-4 text-slate-900 print:border-none print:shadow-none print:rounded-none print:p-0">
              {/* Top Header Card */}
              <div className="border border-slate-300 rounded-sm p-4 flex items-center justify-between gap-4">
                <div className="flex flex-col items-center shrink-0 pl-2">
                  <img
                    src="/pepsi-logo.png"
                    alt="Pepsi"
                    className="w-16 h-16 object-contain"
                  />
                  <span className="text-xs font-medium text-slate-800 tracking-wide mt-0.5">pepsi</span>
                </div>

                <div className="flex-1 text-center space-y-0.5">
                  <h2 className="text-base sm:text-lg font-black tracking-wide uppercase text-black">
                    SURIYA SRI HOLDINGS PVT LTD
                  </h2>
                  <p className="text-xs font-bold text-slate-900 uppercase">
                    {companySettings?.address || '431 MADAWALA ROAD, NAWAYALATHENNA KATUGASTOTA'}
                  </p>
                  <p className="text-xs font-bold text-slate-900">
                    Tel: {companySettings?.phone || '077 022 2802 / 077 161 6370 / 075 777 8222'}
                  </p>
                  <p className="text-xs font-bold text-slate-900">
                    Email: {companySettings?.email || 'suriyasriholdings@gmail.com'}
                  </p>
                </div>
              </div>

              {/* Customer & Invoice Info Box */}
              <div className="border border-slate-800 rounded-xl p-3 flex items-stretch gap-3 text-xs">
                <div className="w-10 border border-slate-700 shrink-0 hidden sm:block" />

                <div className="flex-1 grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-1.5">
                  {/* Left Column */}
                  <div className="space-y-1">
                    <div className="flex items-baseline gap-2">
                      <span className="text-slate-700 shrink-0">Name :</span>
                      <span className="flex-1 border-b border-dotted border-slate-500 font-medium text-slate-900 pb-0.5">
                        {customer?.name || 'Walk-in Customer'}
                      </span>
                    </div>
                    <div className="flex items-baseline gap-2">
                      <span className="text-slate-700 shrink-0">Address :</span>
                      <span className="flex-1 border-b border-dotted border-slate-500 font-medium text-slate-900 pb-0.5">
                        {customer?.deliveryAddress || customer?.city || ''}
                      </span>
                    </div>
                    <div className="flex items-baseline gap-2">
                      <span className="text-slate-700 shrink-0">Rep :</span>
                      <span className="flex-1 border-b border-dotted border-slate-500 font-medium text-slate-900 pb-0.5">
                        {lorry?.driverName || 'Office'}
                      </span>
                    </div>
                    <div className="flex items-baseline gap-2">
                      <span className="text-slate-700 shrink-0">Lorry :</span>
                      <span className="flex-1 border-b border-dotted border-slate-500 font-medium text-slate-900 pb-0.5">
                        {lorry?.vehicleNumber || 'Warehouse'}
                      </span>
                    </div>
                  </div>

                  {/* Right Column */}
                  <div className="space-y-1">
                    <div className="flex items-baseline gap-2">
                      <span className="text-slate-700 shrink-0">Date :</span>
                      <span className="flex-1 border-b border-dotted border-slate-500 font-medium text-slate-900 pb-0.5">
                        {new Date(activeOrder.createdAt).toLocaleDateString('en-GB')}
                      </span>
                    </div>
                    <div className="flex items-baseline gap-2">
                      <span className="text-slate-700 shrink-0">Tel :</span>
                      <span className="flex-1 border-b border-dotted border-slate-500 font-medium text-slate-900 pb-0.5">
                        {customer?.phone || ''}
                      </span>
                    </div>
                    <div className="flex items-baseline gap-2">
                      <span className="text-slate-700 shrink-0">Invoice No :</span>
                      <span className="flex-1 border-b border-slate-600 font-extrabold text-slate-900 pb-0.5">
                        {activeOrder.paperBillNumber || activeOrder.orderNumber}
                      </span>
                    </div>
                  </div>
                </div>
              </div>

              {/* Items Table */}
              <div className="border border-slate-800 overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-800 bg-white text-slate-900 text-xs font-extrabold uppercase tracking-wide">
                      <th className="py-2 px-3 border-r border-slate-800">ITEM CODE</th>
                      <th className="py-2 px-3 text-center border-r border-slate-800">QTY</th>
                      <th className="py-2 px-3 text-center border-r border-slate-800">BILLING PRICE</th>
                      <th className="py-2 px-3 text-center border-r border-slate-800">ITEM DISCOUNT</th>
                      <th className="py-2 px-3 text-right">TOTAL</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-300">
                    {loadingDetails && (
                      <tr>
                        <td colSpan={5} className="p-4 text-center text-slate-500">
                          <Loader2 className="w-4 h-4 animate-spin inline-block mr-1.5 text-[#0C3B9B]" />
                          Loading bill line items...
                        </td>
                      </tr>
                    )}
                    {items.length === 0 && !loadingDetails && (
                      <tr>
                        <td colSpan={5} className="p-4 text-center text-slate-500 italic">
                          No item line records found for this bill.
                        </td>
                      </tr>
                    )}
                    {items.map((item) => (
                      <tr key={item.id}>
                        <td className="py-2 px-3 border-r border-slate-800 font-medium text-slate-900">
                          {item.product?.sku || item.product?.name || 'ITEM'}
                        </td>
                        <td className="py-2 px-3 text-center border-r border-slate-800 font-bold text-rose-900">
                          {item.quantity} {item.product?.unit || 'Singles'}
                          {item.freeQuantity > 0 && (
                            <span className="block text-xs font-semibold text-emerald-700">
                              +{item.freeQuantity} Free
                            </span>
                          )}
                        </td>
                        <td className="py-2 px-3 text-center border-r border-slate-800 font-mono text-slate-900">
                          {Number(item.unitPrice || 0).toFixed(2)}
                        </td>
                        <td className="py-2 px-3 text-center border-r border-slate-800 font-mono text-slate-900">
                          {Number(item.discountAmount || 0).toFixed(2)}
                        </td>
                        <td className="py-2 px-3 text-right font-mono font-semibold text-slate-900">
                          {Number(item.lineTotal || 0).toFixed(2)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Empty Summary & Receipt Summary Side-by-Side */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-1">
                {/* Left Card: Empty Summary */}
                <div className="border border-slate-300 rounded-xl p-4 space-y-2.5 text-xs">
                  <div className="text-xs font-bold uppercase tracking-wider text-slate-500 border-b border-slate-100 pb-1.5">
                    EMPTY SUMMARY
                  </div>
                  <div className="flex justify-between items-center font-semibold text-slate-800">
                    <span>Empty Issue</span>
                    <span className="font-mono">{activeOrder.deliveredBottles ? activeOrder.deliveredBottles : '-'}</span>
                  </div>
                  <div className="flex justify-between items-center font-semibold text-slate-800">
                    <span>Empty Received</span>
                    <span className="font-mono">{activeOrder.returnedGoodBottles ? activeOrder.returnedGoodBottles : '-'}</span>
                  </div>
                </div>

                {/* Right Card: Receipt Summary */}
                <div className="border border-slate-300 rounded-xl p-4 space-y-2.5 text-xs">
                  <div className="text-xs font-bold uppercase tracking-wider text-slate-500 border-b border-slate-100 pb-1.5">
                    RECEIPT SUMMARY
                  </div>
                  <div className="flex justify-between items-center font-semibold text-slate-800">
                    <span>Line Subtotal</span>
                    <span className="font-mono font-bold">{formatMoney(activeOrder.subtotal || 0)}</span>
                  </div>
                  {(activeOrder.discountAmount || 0) > 0 && (
                    <div className="flex justify-between items-center text-emerald-700 font-semibold">
                      <span>Discount</span>
                      <span className="font-mono">-{formatMoney(activeOrder.discountAmount)}</span>
                    </div>
                  )}
                  {(activeOrder.returnAmount || 0) > 0 && (
                    <div className="flex justify-between items-center text-rose-700 font-semibold">
                      <span>Returns</span>
                      <span className="font-mono">-{formatMoney(activeOrder.returnAmount)}</span>
                    </div>
                  )}
                  <div className="flex justify-between items-center border-t border-slate-200 pt-2">
                    <span className="text-xs font-bold uppercase tracking-wide text-slate-900">TOTAL VALUE</span>
                    <span className="text-base sm:text-lg font-black text-slate-900 font-mono">
                      {formatMoney(activeOrder.netTotal || 0)}
                    </span>
                  </div>
                  {(() => {
                    const paidAmt = activeOrder.cashReceived ?? (activeOrder as any).paidAmount ?? 0;
                    const balAmt = (activeOrder as any).balanceAmount !== undefined
                      ? Number((activeOrder as any).balanceAmount)
                      : Math.max(0, (activeOrder.netTotal || 0) - paidAmt);
                    return (
                      <>
                        {(paidAmt > 0 || activeOrder.paymentMethod === 'PARTIAL') && (
                          <div className="flex justify-between items-center text-emerald-700 font-semibold">
                            <span>Cash Paid</span>
                            <span className="font-mono font-bold">{formatMoney(paidAmt)}</span>
                          </div>
                        )}
                        {balAmt > 0 && (
                          <div className="flex justify-between items-center text-rose-700 font-bold">
                            <span>Balance Due</span>
                            <span className="font-mono font-bold">{formatMoney(balAmt)}</span>
                          </div>
                        )}
                      </>
                    );
                  })()}
                  <div className="border border-slate-200 rounded-lg px-3 py-2 bg-slate-50/50 flex items-center justify-between">
                    <div>
                      <span className="text-xs font-bold uppercase tracking-wider text-slate-500 block">
                        PAYMENT
                      </span>
                      <span className="text-xs font-extrabold uppercase text-slate-900">
                        {activeOrder.paymentMethod || 'CASH'}
                      </span>
                    </div>
                    {activeOrder.paymentStatus && (
                      <span className="text-xs font-bold uppercase px-2 py-0.5 rounded-md bg-white border border-slate-200 text-slate-700">
                        {activeOrder.paymentStatus}
                      </span>
                    )}
                  </div>
                </div>
              </div>

              {/* Terms Bullet Points */}
              <ul className="list-disc pl-5 text-xs text-slate-800 space-y-1 pt-1">
                <li>Return or exchange only with this receipt</li>
                <li>Credit Payment for all goods shall be made No later than 14 days</li>
              </ul>

              {/* Signatures */}
              <div className="pt-8 grid grid-cols-2 gap-8 text-xs text-slate-800 text-center">
                <div>
                  <div className="border-b border-dotted border-slate-600 w-44 mx-auto mb-1.5" />
                  <p className="font-medium">Customer Signature</p>
                  <p className="font-medium">Rubber Stamp</p>
                </div>
                <div>
                  <div className="border-b border-dotted border-slate-600 w-44 mx-auto mb-1.5" />
                  <p className="font-medium">P.S.R Signature</p>
                </div>
              </div>

              {/* Company Footer */}
              <div className="pt-4 text-center text-xs text-slate-800 space-y-0.5">
                <p className="font-semibold">SURIYA SRI HOLDINGS Pvt Ltd</p>
                <p>{companySettings?.address || '431 MADAWALA ROAD, NAWAYALATHENNA KATUGASTOTA'}</p>
                <p>{companySettings?.phone || '077 022 2802 / 077 161 6370 / 075 777 8222'}</p>
                <p>{companySettings?.email || 'suriyasriholdings@gmail.com'}</p>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Bluetooth Printer Device Picker Modal */}
      <BluetoothPrinterModal
        isOpen={showBtPicker}
        onClose={() => setShowBtPicker(false)}
        rawBytes={receiptBytes || undefined}
        onSelectAndPrint={async (address) => {
          if (!activeOrder) return;
          const res = await printToBluetoothThermalPrinter(
            activeOrder,
            companySettings,
            undefined,
            address
          );
          if (!res.success) {
            throw new Error(res.message);
          }
          setBtSuccess(true);
          setTimeout(() => setBtSuccess(false), 3000);
        }}
      />
    </div>,
    document.body
  );
};
