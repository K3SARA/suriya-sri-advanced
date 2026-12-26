// What a bill has had paid on it so far and what is still owed, for invoices and printouts.
// cashReceived is only the cash taken with the bill; paidAmount also counts the bill's cheque,
// payments received afterwards and shop credit put against it.
type BillMoney = { netTotal?: number | null; cashReceived?: number | null; paidAmount?: number | null; balanceAmount?: number | null };

export function billPaid(o: BillMoney): number {
  return typeof o.paidAmount === 'number' ? o.paidAmount : (o.cashReceived || 0);
}

export function billBalance(o: BillMoney): number {
  return typeof o.balanceAmount === 'number' ? Math.max(0, o.balanceAmount) : Math.max(0, (o.netTotal || 0) - billPaid(o));
}
