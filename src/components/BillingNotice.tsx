import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CalendarClock, Clock, Phone, ShieldCheck, X } from 'lucide-react';
import { BillingNotice as BillingNoticeData, BillingNoticeService } from '../services/api';

/** Set by the login screen so the notice opens right after every login. */
export const BILLING_NOTICE_AFTER_LOGIN_KEY = 'billing_notice_after_login';

const seenTodayKey = (userId: string, today: string) => `billing_notice_seen_${userId}_${today}`;

const longDate = (iso?: string) =>
  iso
    ? new Date(iso + 'T00:00:00').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' })
    : '';
const shortDate = (iso?: string) =>
  iso ? new Date(iso + 'T00:00:00').toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : '';
const daysText = (n: number) => (n === 0 ? 'Last day today' : `${n} day${n === 1 ? '' : 's'} left`);

const LOOK = {
  DUE_SOON: {
    bar: 'bg-amber-50 border-amber-200 text-amber-900',
    dot: 'bg-amber-500',
    iconBox: 'bg-amber-100 text-amber-700',
    count: 'text-amber-700',
    button: 'bg-amber-600 hover:bg-amber-700'
  },
  GRACE: {
    bar: 'bg-orange-50 border-orange-200 text-orange-900',
    dot: 'bg-orange-500',
    iconBox: 'bg-orange-100 text-orange-700',
    count: 'text-orange-700',
    button: 'bg-orange-600 hover:bg-orange-700'
  },
  OVERDUE: {
    bar: 'bg-rose-50 border-rose-200 text-rose-900',
    dot: 'bg-rose-500',
    iconBox: 'bg-rose-100 text-rose-700',
    count: 'text-rose-700',
    button: 'bg-rose-600 hover:bg-rose-700'
  }
} as const;

/**
 * Service payment reminder for office and admin logins: a slim banner that stays at the top,
 * and a window that opens after login (and once a day) with the dates and what happens next.
 * The server decides whether it shows and works out the days, so it can be switched off
 * there as soon as the payment is received.
 */
export const BillingNotice: React.FC<{ userId: string }> = ({ userId }) => {
  const [notice, setNotice] = useState<BillingNoticeData | null>(null);
  const [open, setOpen] = useState<boolean>(false);

  const load = useCallback(async () => {
    try {
      const data = await BillingNoticeService.get();
      if (!data?.active) {
        setNotice(null);
        setOpen(false);
        return;
      }
      setNotice(data);
      let afterLogin = false;
      try {
        afterLogin = sessionStorage.getItem(BILLING_NOTICE_AFTER_LOGIN_KEY) === '1';
        sessionStorage.removeItem(BILLING_NOTICE_AFTER_LOGIN_KEY);
      } catch { }
      let seenToday = false;
      try {
        seenToday = !!data.today && localStorage.getItem(seenTodayKey(userId, data.today)) === '1';
      } catch { }
      if (afterLogin || !seenToday) setOpen(true);
    } catch {
      // Offline or an older server: show nothing
    }
  }, [userId]);

  useEffect(() => {
    load();
    // Days change at midnight: check again every hour
    const timer = window.setInterval(load, 60 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, [load]);

  if (!notice?.active || !notice.phase) return null;

  const look = LOOK[notice.phase];
  const daysLeft = notice.daysLeft ?? 0;
  const close = () => {
    setOpen(false);
    try {
      if (notice.today) localStorage.setItem(seenTodayKey(userId, notice.today), '1');
    } catch { }
  };

  const bannerText =
    notice.phase === 'DUE_SOON'
      ? `Service payment due on ${shortDate(notice.dueDate)}. ${daysText(daysLeft)} to settle, including a ${notice.graceDays}-day grace period.`
      : notice.phase === 'GRACE'
        ? `Service payment is past due. Grace period ends ${shortDate(notice.graceEndDate)}: ${daysText(daysLeft).toLowerCase()}.`
        : `Service payment is overdue. Access may be paused at any time.`;

  const title =
    notice.phase === 'DUE_SOON'
      ? `Payment due on ${shortDate(notice.dueDate)}`
      : notice.phase === 'GRACE'
        ? 'Payment is past due'
        : 'Payment overdue';

  const intro =
    notice.phase === 'DUE_SOON'
      ? `Your software service payment is due on ${longDate(notice.dueDate)}. We have added ${notice.graceDays} extra days, so you have until ${longDate(notice.graceEndDate)} to settle it.`
      : notice.phase === 'GRACE'
        ? `Your software service payment was due on ${longDate(notice.dueDate)}. You are now in the ${notice.graceDays}-day grace period, which ends on ${longDate(notice.graceEndDate)}.`
        : `Your software service payment was due on ${longDate(notice.dueDate)} and the grace period ended on ${longDate(notice.graceEndDate)}. Please settle it as soon as possible to avoid a pause in service.`;

  return (
    <>
      {/* Slim banner at the top of the portal */}
      <div className={`print:hidden shrink-0 border-b px-4 py-2 flex items-center justify-between gap-3 text-sm ${look.bar}`} role="status">
        <div className="flex items-center gap-2 min-w-0">
          <span className={`w-2 h-2 rounded-full shrink-0 ${look.dot} ${notice.phase !== 'DUE_SOON' ? 'animate-pulse' : ''}`} />
          <span className="font-semibold truncate">{bannerText}</span>
        </div>
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="shrink-0 px-3 py-1 rounded-lg bg-white/80 hover:bg-white border border-current/20 text-xs font-bold cursor-pointer"
        >
          Details
        </button>
      </div>

      {/* Reminder window */}
      {open && (
        <div className="fixed inset-0 z-[200] bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="billing-notice-title">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-md overflow-hidden animate-in zoom-in-95 duration-200">
            <div className="p-5 pb-4 flex items-start gap-3">
              <div className={`w-11 h-11 rounded-xl flex items-center justify-center shrink-0 ${look.iconBox}`}>
                {notice.phase === 'OVERDUE' ? <AlertTriangle className="w-6 h-6" /> : <CalendarClock className="w-6 h-6" />}
              </div>
              <div className="min-w-0 flex-1">
                <h2 id="billing-notice-title" className="text-lg font-bold text-slate-900 leading-tight">{title}</h2>
                <p className="text-sm text-slate-600 mt-1">{intro}</p>
              </div>
              <button
                type="button"
                onClick={close}
                className="w-8 h-8 rounded-full hover:bg-slate-100 text-slate-500 flex items-center justify-center shrink-0 cursor-pointer"
                aria-label="Close"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {notice.phase !== 'OVERDUE' && (
              <div className="mx-5 mb-4 rounded-xl bg-slate-50 border border-slate-200 p-4 text-center">
                <div className={`text-4xl font-black leading-none ${look.count}`}>{daysLeft}</div>
                <div className="text-sm font-semibold text-slate-700 mt-1">
                  {daysLeft === 0 ? 'Today is the last day to settle the payment' : `day${daysLeft === 1 ? '' : 's'} left to settle the payment`}
                </div>
              </div>
            )}

            {/* Timeline */}
            <div className="mx-5 mb-4 space-y-2 text-sm">
              <div className="flex items-center justify-between gap-3">
                <span className="flex items-center gap-2 text-slate-600"><Clock className="w-4 h-4" /> Payment due</span>
                <span className="font-bold text-slate-900">{longDate(notice.dueDate)}</span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span className="flex items-center gap-2 text-slate-600"><ShieldCheck className="w-4 h-4" /> Grace period ({notice.graceDays} days)</span>
                <span className="font-bold text-slate-900">until {longDate(notice.graceEndDate)}</span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span className="flex items-center gap-2 text-slate-600"><AlertTriangle className="w-4 h-4" /> Service paused from</span>
                <span className="font-bold text-rose-700">{longDate(notice.pauseDate)}</span>
              </div>
            </div>

            <div className="mx-5 mb-4 rounded-xl bg-emerald-50 border border-emerald-200 p-3 text-sm text-emerald-900">
              <p className="font-bold">Your data is safe</p>
              <p className="mt-0.5">
                If the service is paused, nothing is deleted. All bills, stock and customer records stay as they are,
                and full access returns as soon as the payment is received.
              </p>
            </div>

            <p className="mx-5 mb-4 text-xs text-slate-500">
              Already paid? Thank you. Please ignore this message; it will disappear once the payment is recorded.
            </p>

            <div className="px-5 pb-5 flex flex-col-reverse sm:flex-row gap-2">
              <button
                type="button"
                onClick={close}
                className="flex-1 py-3 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-sm font-bold cursor-pointer"
              >
                Remind me later
              </button>
              {notice.contactPhone ? (
                <a
                  href={`tel:${notice.contactPhone.replace(/\s+/g, '')}`}
                  className={`flex-1 py-3 rounded-xl text-white text-sm font-bold flex items-center justify-center gap-2 ${look.button}`}
                >
                  <Phone className="w-4 h-4" />
                  Call {notice.contactName || 'us'} ({notice.contactPhone})
                </a>
              ) : (
                <button
                  type="button"
                  onClick={close}
                  className={`flex-1 py-3 rounded-xl text-white text-sm font-bold cursor-pointer ${look.button}`}
                >
                  OK, I understand
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
};
