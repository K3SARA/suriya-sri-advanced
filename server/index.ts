import express from 'express';
import type { Request, Response } from 'express';
import cors from 'cors';
import * as path from 'path';
import * as fs from 'fs';
import { prisma, rawPrisma } from './prisma';
import { exportAllTables, restoreAllTables, RestoreError } from './backup';
import {
  hashSecret,
  verifySecret,
  credentialVersion,
  issueToken,
  readToken,
  setSigningSecret,
  isAuthReady,
  generateSecret,
  lockedMinutes,
  recordFailure,
  clearFailures,
  DEFAULT_PASSWORDS
} from './auth';

// The business runs on Sri Lanka time. Cloud servers run on UTC, so without this "today" (dashboard,
// daily totals, attendance) would run from 5:30 am to 5:30 am. Set TZ on the server to override.
process.env.TZ = process.env.TZ || 'Asia/Colombo';

const app = express();

// Never send stored passwords or PIN hashes to clients, whatever object they are nested in.
app.set('json replacer', (key: string, value: unknown) =>
  key === 'password' || key === 'loginPin' ? undefined : value
);
const PORT = process.env.PORT || 4812;
const HOST = process.env.HOST || '0.0.0.0';

app.use(cors({ origin: '*' }));
// A full backup can be large: the restore route accepts more than other routes
app.use('/api/backup/import', express.json({ limit: '300mb' }));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Request logging in dev
app.use((req, _res, next) => {
  console.log(`[API] ${req.method} ${req.url}`);
  next();
});

// Health check
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// ============================================================================
// REAL-TIME LIVE SYNC (SSE + VERSION CHECK FOR MOBILE .APK & WEB CLIENTS)
// ============================================================================
let liveDataVersion = 1;
let lastMutationTimestamp = new Date().toISOString();
const sseClients = new Set<Response>();

function resolveMutationScope(reqPath: string): string {
  if (reqPath.includes('/lorries')) return 'lorries';
  if (reqPath.includes('/products')) return 'products';
  if (reqPath.includes('/customers')) return 'customers';
  if (reqPath.includes('/orders')) return 'orders';
  if (reqPath.includes('/routes')) return 'routes';
  if (reqPath.includes('/settings')) return 'settings';
  if (reqPath.includes('/hr')) return 'hr';
  if (reqPath.includes('/pre-orders')) return 'pre-orders';
  if (reqPath.includes('/cheques')) return 'cheques';
  return 'general';
}

function broadcastDataChange(scope: string, method: string, pathUrl: string) {
  liveDataVersion += 1;
  lastMutationTimestamp = new Date().toISOString();
  const payload = JSON.stringify({
    version: liveDataVersion,
    scope,
    method,
    path: pathUrl,
    timestamp: lastMutationTimestamp
  });
  for (const client of sseClients) {
    try {
      client.write(`event: data-updated\ndata: ${payload}\n\n`);
    } catch {
      sseClients.delete(client);
    }
  }
}

setInterval(() => {
  for (const client of sseClients) {
    try {
      client.write(': ping\n\n');
    } catch {
      sseClients.delete(client);
    }
  }
}, 25000);

app.get('/api/events/version', (_req, res) => {
  res.json({ version: liveDataVersion, timestamp: lastMutationTimestamp });
});

app.get('/api/events/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }

  sseClients.add(res);
  res.write(
    `event: connected\ndata: ${JSON.stringify({ version: liveDataVersion, timestamp: lastMutationTimestamp })}\n\n`
  );

  req.on('close', () => {
    sseClients.delete(res);
  });
});

// Broadcast data-updated events automatically after any successful mutating API call
app.use('/api', (req, res, next) => {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    const p = req.path || '';
    const isIgnored =
      p.startsWith('/auth/') ||
      p.startsWith('/events') ||
      p.includes('/gps') ||
      p.includes('/location');
    if (!isIgnored) {
      res.on('finish', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          broadcastDataChange(resolveMutationScope(p), req.method, p);
        }
      });
    }
  }
  next();
});

// ============================================================================
// AUTHENTICATION GATE
// Every /api route below requires a valid session token, except the login
// endpoints. Health and live-sync events are registered above and stay public.
// ============================================================================
type AuthSession = { kind: 'user' | 'lorry'; id: string; role: string; mustChangePassword?: boolean };

const PUBLIC_API_ROUTES = new Set(['POST /auth/login', 'POST /auth/lorry-login', 'GET /auth/lorries']);
const ADMIN_ONLY_PREFIXES = ['/users', '/backup', '/database', '/bank', '/hr'];
const SESSION_CACHE_MS = 30 * 1000;
const sessionCache = new Map<string, { session: AuthSession; until: number }>();

async function resolveSession(token: string): Promise<AuthSession | null> {
  const cached = sessionCache.get(token);
  if (cached && cached.until > Date.now()) return cached.session;

  const payload = readToken(token);
  if (!payload) return null;

  let session: AuthSession | null = null;
  if (payload.kind === 'user') {
    const user = await prisma.user.findUnique({ where: { id: payload.sub } });
    if (user && user.status === 'ACTIVE' && credentialVersion(user.password) === payload.v) {
      session = { kind: 'user', id: user.id, role: user.role, mustChangePassword: user.mustChangePassword };
    }
  } else {
    const lorry = await prisma.lorry.findUnique({ where: { id: payload.sub } });
    if (lorry && lorry.loginPin && credentialVersion(lorry.loginPin) === payload.v) {
      session = { kind: 'lorry', id: lorry.id, role: 'LORRY' };
    }
  }

  if (session) {
    if (sessionCache.size > 5000) sessionCache.clear();
    sessionCache.set(token, { session, until: Date.now() + SESSION_CACHE_MS });
  }
  return session;
}

function isAdminOnlyRoute(method: string, routePath: string): boolean {
  if (method === 'PUT' && routePath === '/settings') return true;
  // Cancelling a goods received note changes stock and the supplier balance
  if (method === 'POST' && /^\/purchase-orders\/[^/]+\/cancel$/.test(routePath)) return true;
  // Cancelling a bill reverses stock, balances and cheques
  if (method === 'PATCH' && /^\/orders\/[^/]+\/status$/.test(routePath)) return true;
  return ADMIN_ONLY_PREFIXES.some(prefix => routePath === prefix || routePath.startsWith(prefix + '/'));
}

/**
 * Office admin: a limited office login. It may use Dashboard, Warehouse Stock, Pre-Orders,
 * Clients & Accounts, Cheques, Expenses and the staff part of HR (directory, attendance,
 * salary advances). Everything else is refused here, not only hidden in the menu.
 */
function officeMayUse(method: string, routePath: string): boolean {
  const read = method === 'GET';
  const starts = (prefix: string) => routePath === prefix || routePath.startsWith(prefix + '/');
  // HR: staff, attendance and advances only; never payroll / payslips
  if (starts('/hr')) return !starts('/hr/payroll');
  if (isAdminOnlyRoute(method, routePath)) return false;
  // Removed features
  if (starts('/manufacturing') || starts('/supplier-portal')) return false;
  if (starts('/reports')) {
    return read && ['/reports/dashboard-stats', '/reports/empty-bottles', '/reports/customer-balances', '/reports/rep-performance'].includes(routePath);
  }
  // Read-only lists the allowed screens need (supplier names on products, lorries for pre-orders)
  if (starts('/suppliers') || starts('/purchase-orders') || starts('/routes')) return read;
  if (starts('/lorries')) return read;
  if (method === 'POST' && routePath === '/orders') return false; // office bill entry
  if (starts('/rep')) return false;
  return true;
}

/**
 * Field logins (sales reps, lorry drivers, suppliers) may only call what their own app uses.
 * Everything else (prices, stock, reports, suppliers, expenses...) is refused by the server,
 * not only hidden in their app.
 */
const FIELD_ROLE_ROUTES: Record<string, string[]> = {
  REP: [
    'GET /customers', 'GET /customers/:id/credit-status', 'GET /customers/:id/pre-orders', 'GET /customers/:id/returnable-products',
    'GET /customers/:id/unpaid-bills', 'GET /lorries', 'GET /lorries/:id/route-status', 'GET /lorries/transfers',
    'GET /pre-orders', 'GET /pre-orders/stock-availability', 'GET /products', 'GET /products/scan/:id', 'GET /orders',
    'GET /rep/attendance/today', 'GET /rep/salary-slip/current', 'GET /reps/my-targets', 'GET /routes',
    'GET /routes/:id/optimized', 'GET /settings',
    'POST /customers', 'POST /customers/:id/payments', 'POST /customers/:id/verify-credit-override',
    'POST /lorries/:id/bills', 'POST /lorries/:id/location', 'POST /lorries/transfer-stock', 'POST /orders',
    'POST /pre-orders', 'POST /rep/attendance/check-in', 'POST /rep/attendance/check-out', 'POST /rep/location',
    'PUT /customers/:id'
  ],
  LORRY: [
    'GET /customers', 'GET /customers/:id/returnable-products', 'GET /customers/:id/unpaid-bills',
    'GET /lorries', 'GET /lorries/:id', 'GET /orders/:id', 'GET /pre-orders', 'GET /settings',
    'POST /customers/:id/payments', 'POST /lorries/:id/bills', 'POST /lorries/:id/unload',
    'POST /lorries/:id/location', 'POST /pre-orders/:id/confirm'
  ],
  SUPPLIER: [
    'GET /supplier-portal/dashboard', 'GET /supplier-portal/suppliers', 'POST /supplier-portal/dispatch',
    'POST /products', 'GET /analytics/distributor-performance'
  ]
};
const FIELD_ROLE_MATCHERS: Record<string, RegExp[]> = Object.fromEntries(
  Object.entries(FIELD_ROLE_ROUTES).map(([role, routes]) => [
    role,
    routes.map(r => {
      const [method, routePath] = r.split(' ');
      return new RegExp('^' + method + ' ' + routePath.replace(/:id/g, '[^/]+') + '/?$');
    })
  ])
);
function fieldRoleMayUse(role: string, method: string, routePath: string): boolean {
  if (routePath.startsWith('/auth/')) return true;
  const matchers = FIELD_ROLE_MATCHERS[role];
  if (!matchers) return false;
  const key = `${method} ${routePath}`;
  return matchers.some(m => m.test(key));
}

app.use('/api', async (req, res, next) => {
  if (req.method === 'OPTIONS' || PUBLIC_API_ROUTES.has(`${req.method} ${req.path}`)) return next();
  if (!isAuthReady()) {
    return res.status(503).json({ error: 'Server is starting up, please try again in a moment.' });
  }
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    const session = token ? await resolveSession(token) : null;
    if (!session) {
      return res.status(401).json({ error: 'Your session has expired. Please log in again.', code: 'AUTH_REQUIRED' });
    }
    // An account still on a default password may do nothing but change it.
    if (session.mustChangePassword && !(req.method === 'POST' && req.path === '/auth/change-password')) {
      return res.status(403).json({ error: 'Please change the default password first.', code: 'PASSWORD_CHANGE_REQUIRED' });
    }
    if (session.role === 'OFFICE') {
      if (!officeMayUse(req.method, req.path)) {
        return res.status(403).json({ error: 'Your office login does not have access to this.', code: 'ADMIN_ONLY' });
      }
    } else if (session.role !== 'ADMIN' && !fieldRoleMayUse(session.role, req.method, req.path)) {
      return res.status(403).json({ error: 'Your login does not have access to this.', code: 'ADMIN_ONLY' });
    } else if (isAdminOnlyRoute(req.method, req.path) && session.role !== 'ADMIN') {
      return res.status(403).json({ error: 'Only an administrator can do this.', code: 'ADMIN_ONLY' });
    }
    res.locals.auth = session;
    next();
  } catch (err) {
    console.error('[Auth] Session check failed:', err);
    res.status(500).json({ error: 'Could not verify your session.' });
  }
});

// Service payment notice (from the software provider), shown only to office and admin logins.
// Change the dates here, or on the server with environment variables:
//   BILLING_NOTICE=off           hides the notice (set this once the payment is received)
//   BILLING_DUE_DATE=2026-12-28  payment due date (YYYY-MM-DD, Sri Lanka date)
//   BILLING_GRACE_DAYS=2         extra days after the due date before service is paused
//   BILLING_CONTACT_NAME / BILLING_CONTACT_PHONE   who to contact (shown as a call button)
const BILLING_NOTICE = {
  enabled: (process.env.BILLING_NOTICE || 'on').trim().toLowerCase() !== 'off',
  dueDate: (process.env.BILLING_DUE_DATE || '2026-12-28').trim(),
  graceDays: Math.max(0, Number.parseInt(process.env.BILLING_GRACE_DAYS || '2', 10) || 0),
  // Start showing the notice this many days before the due date
  showDaysBefore: 14,
  contactName: (process.env.BILLING_CONTACT_NAME || '').trim(),
  contactPhone: (process.env.BILLING_CONTACT_PHONE || '').trim()
};

app.get('/api/system/billing-notice', (_req: Request, res: Response) => {
  const auth = res.locals.auth as AuthSession | undefined;
  const officeOrAdmin = auth?.kind === 'user' && (auth.role === 'ADMIN' || auth.role === 'OFFICE');
  if (!BILLING_NOTICE.enabled || !officeOrAdmin || !/^\d{4}-\d{2}-\d{2}$/.test(BILLING_NOTICE.dueDate)) {
    return res.json({ active: false });
  }
  // Whole calendar days, counted on the Sri Lanka date (UTC+5:30)
  const DAY = 24 * 60 * 60 * 1000;
  const today = new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const asDay = (d: string) => Date.parse(d + 'T00:00:00Z');
  const graceEndDate = new Date(asDay(BILLING_NOTICE.dueDate) + BILLING_NOTICE.graceDays * DAY).toISOString().slice(0, 10);
  const pauseDate = new Date(asDay(graceEndDate) + DAY).toISOString().slice(0, 10);
  const daysToDue = Math.round((asDay(BILLING_NOTICE.dueDate) - asDay(today)) / DAY);
  const daysLeft = Math.round((asDay(graceEndDate) - asDay(today)) / DAY);
  if (daysToDue > BILLING_NOTICE.showDaysBefore) return res.json({ active: false });
  const phase = daysToDue >= 0 ? 'DUE_SOON' : daysLeft >= 0 ? 'GRACE' : 'OVERDUE';
  res.json({
    active: true,
    phase,
    today,
    dueDate: BILLING_NOTICE.dueDate,
    graceDays: BILLING_NOTICE.graceDays,
    graceEndDate,
    pauseDate,
    daysToDue,
    daysLeft: Math.max(0, daysLeft),
    contactName: BILLING_NOTICE.contactName || null,
    contactPhone: BILLING_NOTICE.contactPhone || null
  });
});

// System Settings Helper & Defaults
// Settings live in the database (AppConfig "settings") so they survive Railway
// redeploys and work inside the packaged desktop app. A legacy settings.json is
// imported once on first start.
const LEGACY_SETTINGS_FILE = path.join(__dirname, '../settings.json');
const SETTINGS_CONFIG_KEY = 'settings';
// Passcodes that must never authorise a credit override (old shipped default).
const BLOCKED_CREDIT_PASSCODES = new Set(['', '8888']);

const defaultSettings = {
  companyName: 'Suriya Sri Holdings',
  tagline: 'Wholesale Distribution & Fleet Console',
  phone: '077 022 2802 / 077 161 6370 / 075 777 8222',
  email: 'suriyasriholdings@gmail.com',
  address: '431 Madawala Road, Nawayalathenna, Katugastota',
  registrationNumber: '',
  invoiceFooterNote: 'Goods received in fresh & satisfactory condition. Thank you for your business!',
  defaultCurrency: 'LKR',
  defaultCreditLimit: 50000,
  lowStockThreshold: 10,
  adminCreditPasscode: '',
  maxCreditDays: 30
};

let settingsCache: Record<string, any> = {};

function getSettings() {
  return { ...defaultSettings, ...settingsCache };
}

function saveSettings(settings: any) {
  settingsCache = { ...settings };
  const value = JSON.stringify(settingsCache);
  prisma.appConfig
    .upsert({ where: { key: SETTINGS_CONFIG_KEY }, update: { value }, create: { key: SETTINGS_CONFIG_KEY, value } })
    .catch(err => console.error('Error saving settings to database:', err));
}

async function loadSettingsFromDatabase() {
  const row = await prisma.appConfig.findUnique({ where: { key: SETTINGS_CONFIG_KEY } });
  if (row) {
    settingsCache = JSON.parse(row.value);
    return;
  }
  if (fs.existsSync(LEGACY_SETTINGS_FILE)) {
    try {
      settingsCache = JSON.parse(fs.readFileSync(LEGACY_SETTINGS_FILE, 'utf-8'));
      console.log('[System Init] Imported settings.json into the database.');
    } catch (err) {
      console.error('Error reading legacy settings file:', err);
    }
  }
  saveSettings(settingsCache);
}

async function initAuthSecret() {
  const fromEnv = (process.env.AUTH_SECRET || '').trim();
  if (fromEnv.length >= 32) {
    setSigningSecret(fromEnv);
    return;
  }
  let row = await prisma.appConfig.findUnique({ where: { key: 'authSecret' } });
  if (!row) {
    row = await prisma.appConfig.create({ data: { key: 'authSecret', value: generateSecret() } });
  }
  setSigningSecret(row.value);
}

// Helper: Calculate Customer Credit Risk, Average Days to Pay & Aging
function computeCustomerCreditRisk(
  customer: { id: string; creditLimit?: number | null; outstandingBalance?: number | null },
  customerOrders: any[],
  settings: any
) {
  const maxAllowedDays = typeof settings.maxCreditDays === 'number' && settings.maxCreditDays > 0 ? settings.maxCreditDays : 30;
  const now = Date.now();
  const ONE_DAY_MS = 1000 * 60 * 60 * 24;

  let current = 0;
  let days16to30 = 0;
  let days31to60 = 0;
  let over60 = 0;
  let oldestUnpaidDays = 0;
  let unpaidBillsCount = 0;

  // Track days to pay for settled bills to calculate DSO turnaround
  const paymentDaysList: number[] = [];

  for (const order of customerOrders) {
    if (order.status === 'CANCELLED') continue;

    const orderTime = new Date(order.createdAt).getTime();
    const daysOpen = Math.max(0, Math.floor((now - orderTime) / ONE_DAY_MS));

    const bal = typeof order.balanceAmount === 'number' && order.balanceAmount > 0
      ? order.balanceAmount
      : Math.max(0, (order.netTotal || 0) - (order.paidAmount || 0));

    const isPaid = order.paymentStatus === 'PAID' || bal <= 0;

    if (!isPaid) {
      unpaidBillsCount++;
      if (daysOpen > oldestUnpaidDays) {
        oldestUnpaidDays = daysOpen;
      }

      if (daysOpen <= 15) {
        current += bal;
      } else if (daysOpen <= 30) {
        days16to30 += bal;
      } else if (daysOpen <= 60) {
        days31to60 += bal;
      } else {
        over60 += bal;
      }
    } else {
      // Settled order turnaround
      if (order.allocations && order.allocations.length > 0) {
        let latestAllocTime = orderTime;
        for (const alloc of order.allocations) {
          const aTime = new Date(alloc.createdAt || (alloc.payment && alloc.payment.createdAt) || order.createdAt).getTime();
          if (aTime > latestAllocTime) latestAllocTime = aTime;
        }
        const payDays = Math.max(0, Math.round((latestAllocTime - orderTime) / ONE_DAY_MS));
        paymentDaysList.push(payDays);
      } else {
        // Paid immediately upon invoice issuance
        paymentDaysList.push(0);
      }
    }
  }

  current = Math.round(current * 100) / 100;
  days16to30 = Math.round(days16to30 * 100) / 100;
  days31to60 = Math.round(days31to60 * 100) / 100;
  over60 = Math.round(over60 * 100) / 100;
  const totalOverdue = Math.round((days31to60 + over60) * 100) / 100;

  let averageDaysToPay: number | null = null;
  if (paymentDaysList.length > 0) {
    const sum = paymentDaysList.reduce((a, b) => a + b, 0);
    averageDaysToPay = Math.round((sum / paymentDaysList.length) * 10) / 10;
  }

  const outstanding = typeof customer.outstandingBalance === 'number' ? customer.outstandingBalance : 0;
  const creditLimit = typeof customer.creditLimit === 'number' ? customer.creditLimit : 0;

  const isOverdueStop = oldestUnpaidDays > maxAllowedDays;
  const isLimitStop = creditLimit > 0 && outstanding > creditLimit;
  const isCreditBlocked = isOverdueStop || isLimitStop;

  let blockReason: string | null = null;
  if (isOverdueStop && isLimitStop) {
    blockReason = `Bills ${oldestUnpaidDays} days overdue (> ${maxAllowedDays}d limit) & credit limit exceeded`;
  } else if (isOverdueStop) {
    blockReason = `Bills overdue for ${oldestUnpaidDays} days (exceeds ${maxAllowedDays}-day credit terms)`;
  } else if (isLimitStop) {
    blockReason = `Outstanding balance (Rs. ${outstanding.toLocaleString()}) exceeds credit limit (Rs. ${creditLimit.toLocaleString()})`;
  }

  let reliability: 'EXCELLENT' | 'GOOD' | 'MODERATE' | 'HIGH_RISK' = 'EXCELLENT';
  let reliabilityLabel = 'Prompt Payer';

  if (isCreditBlocked || totalOverdue > 0 || (averageDaysToPay !== null && averageDaysToPay > 45)) {
    reliability = 'HIGH_RISK';
    reliabilityLabel = oldestUnpaidDays > 0 ? `${oldestUnpaidDays}d Overdue` : 'High Risk';
  } else if ((averageDaysToPay !== null && averageDaysToPay > 30) || oldestUnpaidDays > 15) {
    reliability = 'MODERATE';
    reliabilityLabel = 'Moderate Risk';
  } else if ((averageDaysToPay !== null && averageDaysToPay > 14) || oldestUnpaidDays > 0) {
    reliability = 'GOOD';
    reliabilityLabel = 'Good Standing';
  } else {
    reliability = 'EXCELLENT';
    reliabilityLabel = 'Prompt Payer';
  }

  return {
    averageDaysToPay,
    reliability,
    reliabilityLabel,
    aging: {
      current,
      days16to30,
      days31to60,
      over60,
      totalOverdue,
      oldestUnpaidDays,
      unpaidBillsCount
    },
    isCreditBlocked,
    blockReason,
    maxCreditDays: maxAllowedDays
  };
}

/** Credit status of one shop, with a plain message a rep can read to the shop owner. */
async function getCustomerCreditStatus(customerId: string) {
  const customer = await prisma.customer.findUnique({ where: { id: customerId } });
  if (!customer) return null;
  const orders = await prisma.order.findMany({
    where: { customerId, status: { not: 'CANCELLED' } },
    select: {
      id: true, status: true, paymentStatus: true, netTotal: true, paidAmount: true,
      balanceAmount: true, createdAt: true, allocations: { select: { createdAt: true } }
    }
  });
  const risk = computeCustomerCreditRisk(customer, orders, getSettings());
  const owes = customer.outstandingBalance || 0;
  const limit = customer.creditLimit || 0;
  const reasons: string[] = [];
  if (risk.aging.oldestUnpaidDays > risk.maxCreditDays) {
    reasons.push(`its oldest unpaid bill is ${risk.aging.oldestUnpaidDays} days old (allowed: ${risk.maxCreditDays} days)`);
  }
  if (limit > 0 && owes > limit) {
    reasons.push(`it owes Rs. ${owes.toLocaleString()}, more than its credit limit of Rs. ${limit.toLocaleString()}`);
  }
  const message = risk.isCreditBlocked
    ? `${customer.name} must pay its outstanding first: ${reasons.join(' and ') || risk.blockReason}. Take a payment, then make the pre-order.`
    : null;
  return {
    customerId,
    isCreditBlocked: risk.isCreditBlocked,
    blockReason: risk.blockReason,
    message,
    outstandingBalance: owes,
    creditLimit: limit,
    oldestUnpaidDays: risk.aging.oldestUnpaidDays,
    maxCreditDays: risk.maxCreditDays
  };
}

class PaymentRejectedError extends Error {}

// Next number in a sequence such as ORD-20261202-0007 or SUP-012: one more than the highest
// number already used with that prefix (not a count of rows), so deleting a record can never
// make a later record reuse an existing number. Inside a transaction, pass the tx model.
async function nextSequence(
  model: { findMany: (args: any) => Promise<any[]> },
  field: string,
  prefix: string,
  width: number
): Promise<string> {
  const rows = await model.findMany({ where: { [field]: { startsWith: prefix } }, select: { [field]: true } });
  let max = 0;
  for (const row of rows) {
    const num = parseInt(String(row[field]).slice(prefix.length), 10);
    if (Number.isFinite(num) && num > max) max = num;
  }
  return `${prefix}${String(max + 1).padStart(width, '0')}`;
}

// Next free receipt number for a day: RCPT-YYYYMMDD-0001, -0002, ...
// Based on the highest number already used (not a count), so deleting a receipt can never
// cause a later receipt to reuse an existing number. Call inside the transaction that creates it.
async function nextReceiptNumber(db: { customerPayment: typeof prisma.customerPayment }, dateStr: string): Promise<string> {
  const prefix = `RCPT-${dateStr}-`;
  const latest = await db.customerPayment.findFirst({
    where: { receiptNumber: { startsWith: prefix } },
    orderBy: { receiptNumber: 'desc' },
    select: { receiptNumber: true }
  });
  const last = latest ? parseInt(latest.receiptNumber.slice(prefix.length), 10) || 0 : 0;
  return `${prefix}${String(last + 1).padStart(4, '0')}`;
}

// Re-run an operation when two requests picked the same new number at the same moment
// (unique constraint P2002) or the database reported a write conflict (P2034).
/** Combine lines for the same product (quantity and free quantity added), dropping empty lines. */
// Add to a bill query so splitBillPayment can count the cheques put against the bill
const BILL_CHEQUES_SELECT = { allocations: { select: { amount: true, payment: { select: { paymentMethod: true, chequeStatus: true } } } } } as const;

/**
 * How one bill was paid, used by the dashboard and every report so the numbers always agree:
 * cash = cash taken with the bill; cheque = cheques for the bill (taken with it or put against it
 * later, bounced ones left out); credit = the rest. Bills loaded without their allocations (or
 * older cheque bills with no cheque receipt) count a cheque bill as all cheque.
 */
function splitBillPayment(o: {
  netTotal?: number | null; paymentMethod?: string | null; cashReceived?: number | null;
  allocations?: { amount: number; payment?: { paymentMethod: string; chequeStatus?: string | null } | null }[];
}) {
  const net = o.netTotal || 0;
  const chequeAllocs = (o.allocations || []).filter(a => a.payment?.paymentMethod === 'CHEQUE');
  const liveCheques = chequeAllocs.filter(a => a.payment?.chequeStatus !== 'BOUNCED').reduce((s, a) => s + a.amount, 0);
  const cheque = Math.min(net, chequeAllocs.length > 0 ? liveCheques : (o.paymentMethod === 'CHEQUE' ? net : 0));
  const cash = o.paymentMethod === 'CHEQUE' ? 0 : Math.min(net - cheque, Math.max(0, o.cashReceived || 0));
  const credit = Math.max(0, net - cash - cheque);
  const billType = credit > 0.005 ? (cash > 0 || cheque > 0 ? 'PARTIAL' : 'CREDIT') : (cheque > cash ? 'CHEQUE' : 'CASH');
  return { cash, cheque, credit, billType };
}

function mergeStockLines(list: any): any[] {
  const byProduct = new Map<string, any>();
  for (const i of Array.isArray(list) ? list : []) {
    if (!i?.productId) continue;
    const qty = Math.max(0, parseInt(i.quantity, 10) || 0);
    const free = Math.max(0, parseInt(i.freeQuantity, 10) || 0);
    if (qty + free <= 0) continue;
    const cur = byProduct.get(i.productId) || { ...i, quantity: 0, freeQuantity: 0 };
    cur.quantity += qty;
    cur.freeQuantity += free;
    byProduct.set(i.productId, cur);
  }
  return [...byProduct.values()];
}

async function retryOnNumberConflict<T>(operation: () => Promise<T>, attempts = 5): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (err: any) {
      if ((err?.code === 'P2002' || err?.code === 'P2034') && attempt < attempts) {
        await new Promise(resolve => setTimeout(resolve, 20 + Math.random() * 80));
        continue;
      }
      throw err;
    }
  }
}

// How many units of a product a customer can still return: everything bought on
// non-cancelled bills (free-issue units excluded) minus everything already returned.
async function remainingReturnableQty(
  db: { orderItem: typeof prisma.orderItem; orderReturn: typeof prisma.orderReturn },
  customerId: string,
  productId: string
): Promise<number> {
  const [bought, returned] = await Promise.all([
    db.orderItem.aggregate({
      where: { productId, order: { customerId, status: { not: 'CANCELLED' } } },
      _sum: { quantity: true }
    }),
    db.orderReturn.aggregate({
      where: { productId, order: { customerId, status: { not: 'CANCELLED' } } },
      _sum: { quantity: true }
    })
  ]);
  return Math.max(0, (bought._sum.quantity || 0) - (returned._sum.quantity || 0));
}

// Average price per unit the customer really paid for a product (after item and bill discounts),
// over their non-cancelled bills. A return is never credited above this. null = never bought it.
async function paidUnitPrice(
  db: { orderItem: typeof prisma.orderItem },
  customerId: string,
  productId: string
): Promise<number | null> {
  const lines = await db.orderItem.findMany({
    where: { productId, quantity: { gt: 0 }, order: { customerId, status: { not: 'CANCELLED' } } },
    select: {
      quantity: true,
      lineTotal: true,
      order: { select: { subtotal: true, discountAmount: true, items: { select: { lineTotal: true } } } }
    }
  });
  let units = 0;
  let paid = 0;
  for (const line of lines) {
    const goodsTotal = line.order.items.reduce((a, i) => a + (i.lineTotal || 0), 0);
    const afterBillDiscount = Math.max(0, (line.order.subtotal || 0) - (line.order.discountAmount || 0));
    const factor = goodsTotal > 0 ? Math.min(1, afterBillDiscount / goodsTotal) : 1;
    units += line.quantity;
    paid += (line.lineTotal || 0) * factor;
  }
  if (units <= 0) return null;
  return Math.round((paid / units) * 100) / 100;
}

// A return-only bill pays down what the customer owes, oldest bills first. It is recorded as a
// RETURN_CREDIT receipt (reference = the return bill number) with allocations, so cancelling the
// return bill can undo exactly what it paid. Returns the amount applied.
async function applyReturnCreditToDue(
  tx: any,
  customerId: string,
  currentOutstanding: number,
  returnAmount: number,
  dateStr: string,
  returnOrderNumber: string,
  lorryId: string | null,
  collectedBy: string,
  label?: string
): Promise<number> {
  const creditToApply = Math.min(Math.max(0, currentOutstanding), returnAmount);
  if (creditToApply <= 0) return 0;

  await tx.customer.update({
    where: { id: customerId },
    data: { outstandingBalance: { decrement: creditToApply } }
  });

  const receipt = await tx.customerPayment.create({
    data: {
      receiptNumber: await nextReceiptNumber(tx, dateStr),
      customerId,
      amount: creditToApply,
      paymentMethod: 'RETURN_CREDIT',
      chequeStatus: null,
      reference: returnOrderNumber,
      notes: `${label || `Return credit from ${returnOrderNumber}`} applied to unpaid bills`,
      collectedBy,
      lorryId
    }
  });

  let remCredit = creditToApply;
  const unpaidOrders = await tx.order.findMany({
    where: { customerId, paymentStatus: { in: ['UNPAID', 'PARTIAL'] }, status: { not: 'CANCELLED' } },
    orderBy: { createdAt: 'asc' }
  });
  for (const uOrd of unpaidOrders) {
    if (remCredit <= 0) break;
    const due = uOrd.balanceAmount > 0 ? uOrd.balanceAmount : Math.max(0, uOrd.netTotal - (uOrd.paidAmount || 0));
    if (due <= 0) continue;
    const applyAmt = Math.min(remCredit, due);
    const newBal = due - applyAmt;
    await tx.order.update({
      where: { id: uOrd.id },
      data: {
        paidAmount: (uOrd.paidAmount || 0) + applyAmt,
        balanceAmount: newBal,
        paymentStatus: newBal <= 0 ? 'PAID' : 'PARTIAL'
      }
    });
    await tx.billPaymentAllocation.create({
      data: { paymentId: receipt.id, orderId: uOrd.id, amount: applyAmt, notes: label || `Return credit from ${returnOrderNumber}` }
    });
    remCredit -= applyAmt;
  }
  return creditToApply;
}

// Undo what a payment did to the customer's balance and bills (used when it is deleted or its
// cheque bounces). Money allocated to a bill that has since been CANCELLED was turned into return
// credit at cancellation, so it is taken back from return credit instead. direction -1 undoes the
// payment, +1 re-applies it (a bounced cheque that is later cleared).
async function applyPaymentEffect(tx: any, payment: any, direction: 1 | -1) {
  const allocations = await tx.billPaymentAllocation.findMany({
    where: { paymentId: payment.id },
    include: { order: true }
  });
  let allocatedTotal = 0;
  let viaReturnCredit = 0;
  for (const alloc of allocations) {
    allocatedTotal += alloc.amount;
    const order = alloc.order;
    if (!order) continue;
    if (order.status === 'CANCELLED') {
      viaReturnCredit += alloc.amount;
      continue;
    }
    const newPaid = direction < 0
      ? Math.max(0, (order.paidAmount || 0) - alloc.amount)
      : Math.min(order.netTotal, (order.paidAmount || 0) + alloc.amount);
    const newBal = Math.max(0, order.netTotal - newPaid);
    await tx.order.update({
      where: { id: order.id },
      data: {
        paidAmount: newPaid,
        balanceAmount: newBal,
        paymentStatus: newPaid <= 0 ? 'UNPAID' : (newBal <= 0 ? 'PAID' : 'PARTIAL')
      }
    });
  }
  // Bill-time cheques never reduced the balance on their own; their bill simply had nothing due.
  // Every other payment reduced outstanding by its full amount when it was taken.
  const owedChange = payment.amount - viaReturnCredit;
  const customer = await tx.customer.findUnique({ where: { id: payment.customerId } });
  if (!customer) return;
  if (direction < 0) {
    const takeFromCredit = Math.min(customer.returnCreditBalance || 0, viaReturnCredit);
    await tx.customer.update({
      where: { id: customer.id },
      data: {
        outstandingBalance: { increment: owedChange + (viaReturnCredit - takeFromCredit) },
        returnCreditBalance: { decrement: takeFromCredit }
      }
    });
  } else {
    await tx.customer.update({
      where: { id: customer.id },
      data: {
        outstandingBalance: { decrement: owedChange },
        returnCreditBalance: { increment: viaReturnCredit }
      }
    });
  }
  return { allocatedTotal };
}

// Amount actually paid on a bill: cash handed over above the bill total is change given back,
// not payment, so it is capped at the bill total. Blank, invalid or negative amounts count as 0.
function paidOnBill(rawCash: unknown, netTotal: number): number {
  const cash = typeof rawCash === 'number' ? rawCash : parseFloat(String(rawCash ?? ''));
  if (!Number.isFinite(cash) || cash <= 0) return 0;
  return Math.min(cash, netTotal);
}

// Passcode verification helper: checks the master credit passcode set in Settings
// (the old default 8888 is refused) or any active ADMIN user's password.
async function verifyAdminCreditPasscode(passcode: string | undefined): Promise<{ authorized: boolean; authorizedBy?: string; name?: string }> {
  if (!passcode || typeof passcode !== 'string') {
    return { authorized: false };
  }
  const clean = passcode.trim();
  if (!clean) return { authorized: false };

  const settings = getSettings();
  const masterPin = String(settings.adminCreditPasscode || '').trim();

  if (!BLOCKED_CREDIT_PASSCODES.has(masterPin) && clean === masterPin) {
    return { authorized: true, authorizedBy: 'MASTER_PIN', name: 'Master PIN Override' };
  }

  const admins = await prisma.user.findMany({ where: { role: 'ADMIN', status: 'ACTIVE' } });
  const adminUser = admins.find(a => !DEFAULT_PASSWORDS.has(clean) && verifySecret(clean, a.password).ok);

  if (adminUser) {
    return { authorized: true, authorizedBy: 'ADMIN_USER', name: adminUser.fullName || adminUser.username };
  }

  return { authorized: false };
}

// Auto-generate unique Employee sequence numbers (EMP-001, EMP-002...)
async function generateNextEmployeeNumber(): Promise<string> {
  const allEmployees = await prisma.employee.findMany({ select: { employeeNumber: true } });
  let maxNum = 0;
  for (const emp of allEmployees) {
    const match = emp.employeeNumber.match(/(\d+)$/);
    if (match) {
      const num = parseInt(match[1], 10);
      if (num > maxNum) maxNum = num;
    }
  }
  return `EMP-${(maxNum + 1).toString().padStart(3, '0')}`;
}

// Auto-detect and sync sales reps and lorry drivers from fleet into staff directory
async function syncFleetAndRepsToEmployees() {
  try {
    const [reps, lorries] = await Promise.all([
      prisma.user.findMany({
        where: { role: { in: ['REP', 'rep'] } },
        include: { lorry: true }
      }),
      prisma.lorry.findMany()
    ]);

    // 1. Sync Sales Reps into Employee directory
    for (const rep of reps) {
      const trimmedRepName = rep.fullName.trim();
      const callingName = rep.username?.trim() || trimmedRepName.split(' ')[0];
      const repPhone = rep.phone?.trim() || null;
      const expectedStatus = rep.status === 'ACTIVE' ? 'ACTIVE' : 'INACTIVE';

      // 1. Try finding employee by linked userId
      let emp = await prisma.employee.findFirst({
        where: { userId: rep.id }
      });

      // 2. If not found by userId, try matching unlinked employee by fullName or callingName (case-insensitive)
      if (!emp) {
        const allEmps = await prisma.employee.findMany();
        emp = allEmps.find(e =>
          !e.userId && (
            e.fullName.trim().toLowerCase() === trimmedRepName.toLowerCase() ||
            (e.callingName && e.callingName.trim().toLowerCase() === rep.username.trim().toLowerCase())
          )
        ) || null;
      }

      if (!emp) {
        const employeeNumber = await generateNextEmployeeNumber();
        await prisma.employee.create({
          data: {
            employeeNumber,
            fullName: trimmedRepName,
            callingName,
            phone: repPhone || '077 000 0000',
            designation: 'Sales Representative',
            department: 'SALES_FLEET',
            employmentType: 'FULL_TIME',
            basicSalary: 45000,
            allowances: 5000,
            otHourlyRate: 350,
            commissionRate: 1.5,
            userId: rep.id,
            lorryId: rep.lorryId || null,
            status: expectedStatus,
            joinDate: rep.createdAt || new Date()
          }
        });
      } else {
        const updateData: any = {};
        if (emp.userId !== rep.id) updateData.userId = rep.id;
        if (emp.fullName !== trimmedRepName) updateData.fullName = trimmedRepName;
        if (callingName && emp.callingName !== callingName) updateData.callingName = callingName;
        if (repPhone && emp.phone !== repPhone) updateData.phone = repPhone;
        if (emp.lorryId !== (rep.lorryId || null)) updateData.lorryId = rep.lorryId || null;
        if (emp.status !== expectedStatus) updateData.status = expectedStatus;

        if (Object.keys(updateData).length > 0) {
          await prisma.employee.update({
            where: { id: emp.id },
            data: updateData
          });
        }
      }
    }

    // 2. Sync Lorry Drivers into Employee directory
    for (const lorry of lorries) {
      if (!lorry.driverName || lorry.driverName.trim() === '') continue;

      const trimmedDriverName = lorry.driverName.trim();
      const callingName = trimmedDriverName.split(' ')[0];
      const driverPhone = lorry.driverPhone?.trim() || null;
      const expectedStatus = lorry.status === 'ACTIVE' ? 'ACTIVE' : 'INACTIVE';

      let emp = await prisma.employee.findFirst({
        where: {
          OR: [
            { lorryId: lorry.id, designation: { contains: 'Driver' } },
            { fullName: trimmedDriverName }
          ]
        }
      });

      if (!emp) {
        const employeeNumber = await generateNextEmployeeNumber();
        await prisma.employee.create({
          data: {
            employeeNumber,
            fullName: trimmedDriverName,
            callingName,
            phone: driverPhone || '077 000 0000',
            designation: 'Lorry Driver',
            department: 'SALES_FLEET',
            employmentType: 'FULL_TIME',
            basicSalary: 40000,
            dailyRate: 1500,
            otHourlyRate: 350,
            allowances: 4000,
            commissionRate: 0.5,
            lorryId: lorry.id,
            status: expectedStatus,
            joinDate: lorry.createdAt || new Date()
          }
        });
      } else {
        const updateData: any = {};
        if (emp.lorryId !== lorry.id) updateData.lorryId = lorry.id;
        if (emp.fullName !== trimmedDriverName) updateData.fullName = trimmedDriverName;
        if (callingName && emp.callingName !== callingName) updateData.callingName = callingName;
        if (driverPhone && emp.phone !== driverPhone) {
          updateData.phone = driverPhone;
        }
        if (emp.status !== expectedStatus) updateData.status = expectedStatus;

        if (Object.keys(updateData).length > 0) {
          await prisma.employee.update({
            where: { id: emp.id },
            data: updateData
          });
        }
      }
    }
  } catch (err) {
    console.error('[Sync Fleet & Reps Error]', err);
  }
}

// ========================================================
// 0. AUTHENTICATION & USER MANAGEMENT (ADMIN & ROUTE REPS)
// ========================================================

// Login endpoint (separates Admin vs Rep by role)
app.post('/api/auth/login', async (req: Request, res: Response) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password are required' });
    }

    const cleanUsername = String(username).trim();
    const cleanPassword = String(password).trim();
    const lockKey = `user:${cleanUsername.toLowerCase()}`;

    const locked = lockedMinutes(lockKey);
    if (locked > 0) {
      return res.status(429).json({ error: `Too many wrong attempts. Try again in ${locked} minute(s).` });
    }

    let user = await prisma.user.findFirst({
      where: {
        username: { equals: cleanUsername },
        status: 'ACTIVE'
      },
      include: {
        lorry: {
          include: {
            route: true
          }
        },
        supplier: true
      }
    });

    const check = user ? verifySecret(cleanPassword, user.password) : { ok: false, legacy: false };
    if (!user || !check.ok) {
      recordFailure(lockKey);
      return res.status(401).json({ error: 'Invalid username or password' });
    }
    clearFailures(lockKey);

    // Upgrade legacy plain-text passwords to a hash; force a change if it is a known default.
    const mustChangePassword = user.mustChangePassword || DEFAULT_PASSWORDS.has(cleanPassword);
    if (check.legacy || mustChangePassword !== user.mustChangePassword) {
      user = await prisma.user.update({
        where: { id: user.id },
        data: { password: hashSecret(cleanPassword), mustChangePassword },
        include: { lorry: { include: { route: true } }, supplier: true }
      });
    }

    return res.json({
      token: issueToken({ kind: 'user', sub: user.id, v: credentialVersion(user.password) }),
      user: {
        id: user.id,
        username: user.username,
        fullName: user.fullName,
        role: user.role, // 'ADMIN' | 'REP' | 'SUPPLIER'
        mustChangePassword: user.mustChangePassword,
        phone: user.phone,
        lorryId: user.lorryId,
        supplierId: user.supplierId,
        supplier: user.supplier ? {
          id: user.supplier.id,
          code: user.supplier.code,
          name: user.supplier.name,
          phone: user.supplier.phone,
          email: user.supplier.email,
          outstandingBalance: user.supplier.outstandingBalance
        } : null,
        lorry: user.lorry ? {
          id: user.lorry.id,
          vehicleNumber: user.lorry.vehicleNumber,
          driverName: user.lorry.driverName,
          routeId: user.lorry.routeId,
          routeName: user.lorry.route?.name || 'Assigned Route',
          routeCode: user.lorry.route?.code || ''
        } : null
      }
    });
  } catch (err: any) {
    console.error('[API Auth] Login error:', err);
    return res.status(500).json({ error: 'Authentication failed' });
  }
});

// Lorry picker for the Lorry login screen (public: only what the picker needs)
app.get('/api/auth/lorries', async (_req: Request, res: Response) => {
  try {
    const lorries = await prisma.lorry.findMany({ orderBy: { vehicleNumber: 'asc' } });
    res.json(
      lorries.map(l => ({ id: l.id, vehicleNumber: l.vehicleNumber, driverName: l.driverName, hasPin: Boolean(l.loginPin) }))
    );
  } catch (err: any) {
    res.status(500).json({ error: 'Could not load lorries' });
  }
});

// Lorry driver login with the lorry's PIN (set by the admin in Fleet & Settings)
app.post('/api/auth/lorry-login', async (req: Request, res: Response) => {
  try {
    const lorryId = String(req.body?.lorryId || '');
    const pin = String(req.body?.pin || '').trim();
    if (!lorryId || !pin) {
      return res.status(400).json({ error: 'Select a lorry and enter its PIN.' });
    }
    const lockKey = `lorry:${lorryId}`;
    const locked = lockedMinutes(lockKey);
    if (locked > 0) {
      return res.status(429).json({ error: `Too many wrong PINs. Try again in ${locked} minute(s).` });
    }
    const lorry = await prisma.lorry.findUnique({ where: { id: lorryId }, include: { route: true } });
    if (!lorry || !lorry.loginPin) {
      return res.status(403).json({ error: 'This lorry has no login PIN yet. Ask the admin to set one in Fleet & Settings.' });
    }
    if (!verifySecret(pin, lorry.loginPin).ok) {
      recordFailure(lockKey);
      return res.status(401).json({ error: 'Wrong PIN for this lorry.' });
    }
    clearFailures(lockKey);
    return res.json({
      token: issueToken({ kind: 'lorry', sub: lorry.id, v: credentialVersion(lorry.loginPin) }),
      user: {
        id: `lorry-${lorry.id}`,
        username: lorry.vehicleNumber,
        fullName: lorry.driverName,
        role: 'LORRY',
        status: 'ACTIVE',
        lorryId: lorry.id,
        lorry: {
          id: lorry.id,
          vehicleNumber: lorry.vehicleNumber,
          driverName: lorry.driverName,
          routeId: lorry.routeId,
          routeName: lorry.route?.name || 'Assigned Route',
          routeCode: lorry.route?.code || ''
        }
      }
    });
  } catch (err: any) {
    console.error('[API Auth] Lorry login error:', err);
    return res.status(500).json({ error: 'Authentication failed' });
  }
});

// Change own password (also clears the forced change after first login)
app.post('/api/auth/change-password', async (req: Request, res: Response) => {
  try {
    const session = res.locals.auth as AuthSession;
    if (session.kind !== 'user') {
      return res.status(400).json({ error: 'Lorry logins use a PIN set by the admin.' });
    }
    const currentPassword = String(req.body?.currentPassword || '').trim();
    const newPassword = String(req.body?.newPassword || '').trim();
    if (newPassword.length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters.' });
    }
    if (DEFAULT_PASSWORDS.has(newPassword) || newPassword === currentPassword) {
      return res.status(400).json({ error: 'Choose a new password that is different from the old one.' });
    }
    const user = await prisma.user.findUnique({ where: { id: session.id } });
    if (!user || !verifySecret(currentPassword, user.password).ok) {
      return res.status(401).json({ error: 'Current password is incorrect.' });
    }
    const updated = await prisma.user.update({
      where: { id: user.id },
      data: { password: hashSecret(newPassword), mustChangePassword: false }
    });
    sessionCache.clear();
    return res.json({ success: true, token: issueToken({ kind: 'user', sub: updated.id, v: credentialVersion(updated.password) }) });
  } catch (err: any) {
    console.error('[API Auth] Change password error:', err);
    return res.status(500).json({ error: 'Could not change password' });
  }
});

// List users (for admin management) with performance targets & progress
app.get('/api/users', async (_req: Request, res: Response) => {
  try {
    const users = await prisma.user.findMany({
      include: {
        supplier: true,
        lorry: {
          include: {
            route: true
          }
        }
      },
      orderBy: { createdAt: 'asc' }
    });

    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    // Compute month-to-date sales progress for sales reps
    const enhancedUsers = await Promise.all(
      users.map(async (u) => {
        let actualSalesThisMonth = 0;
        if (u.role === 'REP' && u.lorryId) {
          const salesAgg = await prisma.order.aggregate({
            _sum: { netTotal: true },
            where: {
              lorryId: u.lorryId,
              createdAt: { gte: startOfMonth }
            }
          });
          actualSalesThisMonth = salesAgg._sum.netTotal || 0;
        }

        const monthlyTarget = u.monthlyTarget || 0;
        const achievementPercentage =
          monthlyTarget > 0 ? Math.round((actualSalesThisMonth / monthlyTarget) * 100) : 0;

        return {
          ...u,
          actualSalesThisMonth,
          achievementPercentage
        };
      })
    );

    return res.json(enhancedUsers);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Create new user (admin adds reps or admins with targets)
app.post('/api/users', async (req: Request, res: Response) => {
  try {
    const { username, password, fullName, role, phone, lorryId, supplierId, monthlyTarget, dailyTarget, targetNewClients } = req.body;
    if (!username || !password || !fullName) {
      return res.status(400).json({ error: 'Username, password and full name required' });
    }

    const existing = await prisma.user.findUnique({
      where: { username: String(username).trim() }
    });
    if (existing) {
      return res.status(400).json({ error: 'Username already taken' });
    }

    const validRole = role === 'ADMIN' ? 'ADMIN' : role === 'OFFICE' ? 'OFFICE' : (role === 'SUPPLIER' ? 'SUPPLIER' : 'REP');

    const user = await prisma.user.create({
      data: {
        username: String(username).trim(),
        password: hashSecret(String(password).trim()),
        fullName: String(fullName).trim(),
        role: validRole,
        phone: phone ? String(phone).trim() : null,
        lorryId: lorryId || null,
        supplierId: supplierId || null,
        status: 'ACTIVE',
        monthlyTarget: monthlyTarget ? Number(monthlyTarget) : 0,
        dailyTarget: dailyTarget ? Number(dailyTarget) : 0,
        targetNewClients: targetNewClients ? Number(targetNewClients) : 0
      },
      include: {
        supplier: true,
        lorry: {
          include: {
            route: true
          }
        }
      }
    });

    if (user.role === 'REP') {
      await syncFleetAndRepsToEmployees();
    }

    return res.status(201).json(user);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

/** True when no other active admin exists besides this user. */
async function isLastActiveAdmin(userId: string): Promise<boolean> {
  const others = await prisma.user.count({ where: { role: 'ADMIN', status: 'ACTIVE', id: { not: userId } } });
  return others === 0;
}

// Update user / reset password / update sales targets
app.put('/api/users/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { password, fullName, role, phone, lorryId, supplierId, status, monthlyTarget, dailyTarget, targetNewClients } = req.body;

    const target = await prisma.user.findUniqueOrThrow({ where: { id } });
    const newRole = role ? (role === 'ADMIN' ? 'ADMIN' : role === 'OFFICE' ? 'OFFICE' : (role === 'SUPPLIER' ? 'SUPPLIER' : 'REP')) : target.role;
    const newStatus = status || target.status;
    if (target.role === 'ADMIN' && target.status === 'ACTIVE' && (newRole !== 'ADMIN' || newStatus !== 'ACTIVE') && await isLastActiveAdmin(id)) {
      return res.status(400).json({ error: 'This is the only active admin. Make another user an admin first.' });
    }
    if (password && String(password).trim().length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    }

    const data: any = {};
    if (role || status) sessionCache.clear(); // a new role or a blocked user takes effect right away
    if (password) {
      data.password = hashSecret(String(password).trim());
      data.mustChangePassword = false;
      sessionCache.clear();
    }
    if (fullName) data.fullName = String(fullName).trim();
    if (role) data.role = role === 'ADMIN' ? 'ADMIN' : role === 'OFFICE' ? 'OFFICE' : (role === 'SUPPLIER' ? 'SUPPLIER' : 'REP');
    if (phone !== undefined) data.phone = phone ? String(phone).trim() : null;
    if (lorryId !== undefined) data.lorryId = lorryId || null;
    if (supplierId !== undefined) data.supplierId = supplierId || null;
    if (status) data.status = status;
    if (monthlyTarget !== undefined) data.monthlyTarget = Number(monthlyTarget) || 0;
    if (dailyTarget !== undefined) data.dailyTarget = Number(dailyTarget) || 0;
    if (targetNewClients !== undefined) data.targetNewClients = Number(targetNewClients) || 0;

    const updated = await prisma.user.update({
      where: { id },
      data,
      include: {
        supplier: true,
        lorry: {
          include: {
            route: true
          }
        }
      }
    });

    await syncFleetAndRepsToEmployees();

    return res.json(updated);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Delete or deactivate user
app.delete('/api/users/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const user = await prisma.user.findUnique({ where: { id } });
    if (!user) {
      return res.json({ success: true, message: 'User already removed or does not exist' });
    }
    if (user.role === 'ADMIN' && user.status === 'ACTIVE' && await isLastActiveAdmin(id)) {
      return res.status(400).json({ error: 'This is the only active admin and cannot be removed. Make another user an admin first.' });
    }
    sessionCache.clear();

    try {
      await prisma.user.delete({ where: { id } });
      await prisma.employee.updateMany({
        where: { userId: id },
        data: { status: 'INACTIVE', userId: null }
      });
    } catch {
      await prisma.user.update({
        where: { id },
        data: { status: 'INACTIVE', lorryId: null }
      });
      await prisma.employee.updateMany({
        where: { userId: id },
        data: { status: 'INACTIVE' }
      });
    }

    await syncFleetAndRepsToEmployees();

    return res.json({ success: true });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// ========================================================
// SUPPLIER EXECUTIVE PORTAL API (TIER 1 ENTERPRISE)
// ========================================================

// 1. Supplier Dashboard Overview
app.get('/api/supplier-portal/dashboard', async (req: Request, res: Response) => {
  try {
    const { supplierId } = req.query;

    let targetSupplier: any = null;
    if (supplierId && typeof supplierId === 'string') {
      targetSupplier = await prisma.supplier.findUnique({
        where: { id: supplierId }
      });
    }

    if (!targetSupplier) {
      targetSupplier = await prisma.supplier.findFirst({
        orderBy: { createdAt: 'asc' }
      });
    }

    if (!targetSupplier) {
      return res.json({
        supplier: null,
        stats: {
          totalProducts: 0,
          totalWarehouseStock: 0,
          totalFloatingStock: 0,
          lowStockCount: 0,
          todaySales: 0,
          monthSales: 0,
          allTimeSales: 0,
          outstandingBalance: 0
        },
        products: [],
        lorries: [],
        recentDispatches: [],
        topSelling: []
      });
    }

    // 1. All products for this supplier
    const products = await prisma.product.findMany({
      where: { supplierId: targetSupplier.id },
      orderBy: { name: 'asc' }
    });

    const productIds = products.map(p => p.id);

    // Stock totals
    const totalWarehouseStock = products.reduce((acc, p) => acc + (p.currentStock || 0), 0);
    const lowStockCount = products.filter(p => p.currentStock <= p.minStockAlert).length;

    // 2. Lorry floating stock for supplier's products
    let totalFloatingStock = 0;
    const lorryStocks = productIds.length > 0 ? await prisma.lorryStock.findMany({
      where: { productId: { in: productIds } },
      include: {
        lorry: {
          include: {
            route: true
          }
        },
        product: true
      }
    }) : [];

    totalFloatingStock = lorryStocks.reduce((acc, s) => acc + (s.quantity || 0) + (s.freeQuantity || 0), 0);

    // Group floating stock by lorry
    const lorryStockMap = new Map<string, { lorry: any; itemsCount: number; unitsCount: number }>();
    lorryStocks.forEach(ls => {
      if (!ls.lorry) return;
      const existing = lorryStockMap.get(ls.lorry.id) || {
        lorry: {
          id: ls.lorry.id,
          vehicleNumber: ls.lorry.vehicleNumber,
          driverName: ls.lorry.driverName,
          driverPhone: ls.lorry.driverPhone,
          route: ls.lorry.route?.name || 'Assigned Route',
          currentLatitude: ls.lorry.currentLatitude,
          currentLongitude: ls.lorry.currentLongitude,
          speed: ls.lorry.speed,
          heading: ls.lorry.heading,
          lastLocationUpdate: ls.lorry.lastLocationUpdate
        },
        itemsCount: 0,
        unitsCount: 0
      };
      existing.itemsCount += 1;
      existing.unitsCount += (ls.quantity || 0) + (ls.freeQuantity || 0);
      lorryStockMap.set(ls.lorry.id, existing);
    });

    // 3. Sales statistics for supplier products
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    let todaySales = 0;
    let monthSales = 0;
    let allTimeSales = 0;
    let topSelling: any[] = [];

    if (productIds.length > 0) {
      const allOrderItems = await prisma.orderItem.findMany({
        where: {
          productId: { in: productIds },
          order: { status: { not: 'CANCELLED' } }
        },
        include: {
          order: {
            select: {
              createdAt: true,
              deliveredAt: true
            }
          },
          product: {
            select: {
              name: true,
              sku: true
            }
          }
        }
      });

      const productSalesMap = new Map<string, { name: string; sku: string; unitsSold: number; totalRevenue: number }>();

      allOrderItems.forEach(item => {
        const itemRevenue = item.lineTotal || (item.quantity * item.unitPrice);
        allTimeSales += itemRevenue;

        const orderDate = new Date(item.order.deliveredAt || item.order.createdAt);
        if (orderDate >= startOfToday) {
          todaySales += itemRevenue;
        }
        if (orderDate >= startOfMonth) {
          monthSales += itemRevenue;
        }

        const pData = productSalesMap.get(item.productId) || {
          name: item.product.name,
          sku: item.product.sku,
          unitsSold: 0,
          totalRevenue: 0
        };
        pData.unitsSold += item.quantity;
        pData.totalRevenue += itemRevenue;
        productSalesMap.set(item.productId, pData);
      });

      topSelling = Array.from(productSalesMap.values())
        .sort((a, b) => b.totalRevenue - a.totalRevenue)
        .slice(0, 5);
    }

    // 4. All active fleet lorries (with live GPS)
    const activeLorries = await prisma.lorry.findMany({
      where: { status: 'ACTIVE' },
      include: { route: true }
    });

    const fleetLorries = activeLorries.map(l => {
      const supplierStockOnBoard = lorryStockMap.get(l.id)?.unitsCount || 0;
      return {
        id: l.id,
        vehicleNumber: l.vehicleNumber,
        driverName: l.driverName,
        driverPhone: l.driverPhone,
        routeName: l.route?.name || 'Unassigned Route',
        routeCode: l.route?.code || '',
        currentLatitude: l.currentLatitude,
        currentLongitude: l.currentLongitude,
        speed: l.speed,
        heading: l.heading,
        lastLocationUpdate: l.lastLocationUpdate,
        supplierUnitsOnBoard: supplierStockOnBoard
      };
    });

    // 5. Recent dispatches / Purchase Orders from supplier
    const recentDispatches = await prisma.purchaseOrder.findMany({
      where: { supplierId: targetSupplier.id },
      orderBy: { date: 'desc' },
      take: 6,
      include: {
        items: {
          include: { product: true }
        }
      }
    });

    return res.json({
      supplier: {
        id: targetSupplier.id,
        code: targetSupplier.code,
        name: targetSupplier.name,
        contactPerson: targetSupplier.contactPerson,
        phone: targetSupplier.phone,
        email: targetSupplier.email,
        city: targetSupplier.city,
        paymentTerms: targetSupplier.paymentTerms,
        outstandingBalance: targetSupplier.outstandingBalance || 0
      },
      stats: {
        totalProducts: products.length,
        totalWarehouseStock,
        totalFloatingStock,
        lowStockCount,
        todaySales: Math.round(todaySales),
        monthSales: Math.round(monthSales),
        allTimeSales: Math.round(allTimeSales),
        outstandingBalance: targetSupplier.outstandingBalance || 0
      },
      products: products.map(p => ({
        id: p.id,
        sku: p.sku,
        name: p.name,
        category: p.category,
        unit: p.unit,
        unitPrice: p.unitPrice,
        costPrice: p.costPrice,
        currentStock: p.currentStock,
        freeStock: p.freeStock,
        damageStock: p.damageStock,
        minStockAlert: p.minStockAlert,
        freeRatioBuy: p.freeRatioBuy,
        freeRatioGet: p.freeRatioGet
      })),
      lorries: fleetLorries,
      recentDispatches,
      topSelling
    });
  } catch (err: any) {
    console.error('[API Supplier Portal] Dashboard error:', err);
    return res.status(500).json({ error: err.message || 'Failed to load supplier dashboard' });
  }
});

// 2. Supplier Dispatches New Stock to Distributor Warehouse (PO / Dispatch)
app.post('/api/supplier-portal/dispatch', async (req: Request, res: Response) => {
  try {
    const { supplierId, items, notes, supplierInvoiceNumber } = req.body;
    if (!supplierId || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'supplierId and at least one item are required' });
    }

    const supplier = await prisma.supplier.findUnique({ where: { id: supplierId } });
    if (!supplier) {
      return res.status(404).json({ error: 'Supplier not found' });
    }

    let subtotal = 0;
    const poItemsData = items.map((item: any) => {
      const qty = Number(item.quantity) || 0;
      const freeQty = Number(item.freeQuantity) || 0;
      const cost = Number(item.costPrice) || 0;
      const lineTotal = qty * cost;
      subtotal += lineTotal;
      return {
        productId: item.productId,
        quantity: qty,
        freeQuantity: freeQty,
        costPrice: cost,
        lineTotal
      };
    });

    const orderNumber = `SUP-DISP-${slDateCompact()}-${Math.floor(1000 + Math.random() * 9000)}`;

    const newPO = await prisma.purchaseOrder.create({
      data: {
        orderNumber,
        supplierInvoiceNumber: supplierInvoiceNumber ? String(supplierInvoiceNumber).trim() : null,
        supplierId,
        status: 'RECEIVED',
        paymentStatus: 'UNPAID',
        paymentMethod: 'BANK_TRANSFER',
        date: new Date(),
        subtotal,
        totalAmount: subtotal,
        paidAmount: 0,
        notes: notes ? String(notes).trim() : 'Dispatched via Supplier Portal',
        receivedAt: new Date(),
        items: {
          create: poItemsData
        }
      },
      include: {
        items: {
          include: { product: true }
        }
      }
    });

    // Update warehouse stock & log stock movement
    for (const item of poItemsData) {
      await prisma.product.update({
        where: { id: item.productId },
        data: {
          currentStock: { increment: item.quantity },
          freeStock: { increment: item.freeQuantity },
          costPrice: item.costPrice > 0 ? item.costPrice : undefined
        }
      });

      await prisma.stockMovement.create({
        data: {
          productId: item.productId,
          type: 'INBOUND',
          quantity: item.quantity,
          isFreeIssue: false,
          referenceId: newPO.id,
          notes: `Supplier Portal Dispatch: ${orderNumber}`
        }
      });

      if (item.freeQuantity > 0) {
        await prisma.stockMovement.create({
          data: {
            productId: item.productId,
            type: 'INBOUND',
            quantity: item.freeQuantity,
            isFreeIssue: true,
            referenceId: newPO.id,
            notes: `Supplier Portal Free Issue: ${orderNumber}`
          }
        });
      }
    }

    // Update supplier outstanding balance
    await prisma.supplier.update({
      where: { id: supplierId },
      data: {
        outstandingBalance: { increment: subtotal }
      }
    });

    return res.status(201).json(newPO);
  } catch (err: any) {
    console.error('[API Supplier Portal] Dispatch creation error:', err);
    return res.status(500).json({ error: err.message || 'Failed to dispatch stock' });
  }
});

// 3. List All Suppliers
app.get('/api/supplier-portal/suppliers', async (_req: Request, res: Response) => {
  try {
    const suppliers = await prisma.supplier.findMany({
      orderBy: { name: 'asc' },
      include: {
        _count: {
          select: {
            products: true,
            purchaseOrders: true
          }
        }
      }
    });
    return res.json(suppliers);
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// Live Target & Achieved Progress for Mobile Sales Rep
/**
 * Which rep a sale counts for.
 * A bill made from a pre-order belongs to the rep who TOOK that pre-order, even when a lorry
 * (or another rep) delivered it. Any other bill belongs to the rep(s) working on the selling lorry.
 */
async function buildRepSaleMatcher() {
  const [repUsers, fulfilledPreOrders] = await Promise.all([
    prisma.user.findMany({ where: { role: 'REP' }, select: { id: true } }),
    prisma.preOrder.findMany({
      where: { status: 'FULFILLED', fulfilledOrderId: { not: null }, userId: { not: null } },
      select: { fulfilledOrderId: true, userId: true }
    })
  ]);
  const repIds = new Set(repUsers.map(r => r.id));
  const preOrderRepByOrder = new Map<string, string>();
  for (const po of fulfilledPreOrders) {
    if (po.fulfilledOrderId && po.userId && repIds.has(po.userId)) preOrderRepByOrder.set(po.fulfilledOrderId, po.userId);
  }
  return (order: { id: string; lorryId?: string | null }, rep: { id: string; lorryId?: string | null }): boolean => {
    const preOrderRep = preOrderRepByOrder.get(order.id);
    if (preOrderRep) return preOrderRep === rep.id;
    return Boolean(rep.lorryId) && order.lorryId === rep.lorryId;
  };
}

/** Start of the current day / month in Sri Lanka time (the server itself may run in UTC). */
function sriLankaDayAndMonthStart() {
  const { dateStr, startOfDay } = getSriLankaNow();
  return { startOfDay, startOfMonth: new Date(`${dateStr.slice(0, 7)}-01T00:00:00.000+05:30`) };
}

app.get('/api/reps/my-targets', async (req: Request, res: Response) => {
  try {
    const { lorryId } = req.query;
    // A rep always sees their own targets, whatever id the phone sends
    const auth = res.locals.auth as AuthSession | undefined;
    const userId = auth?.kind === 'user' && auth.role === 'REP' ? auth.id : req.query.userId;

    let targetUser: any = null;
    if (userId && typeof userId === 'string') {
      targetUser = await prisma.user.findUnique({
        where: { id: userId },
        include: { lorry: { include: { route: true } } }
      });
    }

    // Fallback if userId not provided or not found: find active REP user
    if (!targetUser) {
      targetUser = await prisma.user.findFirst({
        where: { role: 'REP', status: 'ACTIVE' },
        include: { lorry: { include: { route: true } } }
      });
    }

    // Final fallback to any user
    if (!targetUser) {
      targetUser = await prisma.user.findFirst({
        include: { lorry: { include: { route: true } } }
      });
    }

    const effectiveLorryId = (lorryId as string) || targetUser?.lorryId || null;
    const { startOfDay, startOfMonth } = sriLankaDayAndMonthStart();

    // This month's bills that count for this rep: their lorry's bills plus bills made from their pre-orders
    const [monthOrders, isRepSale] = await Promise.all([
      prisma.order.findMany({
        where: { status: { not: 'CANCELLED' }, createdAt: { gte: startOfMonth } },
        select: { id: true, lorryId: true, netTotal: true, createdAt: true }
      }),
      buildRepSaleMatcher()
    ]);
    const repRef = { id: targetUser?.id || '', lorryId: effectiveLorryId };
    const myMonthOrders = monthOrders.filter(o => isRepSale(o, repRef));
    const myTodayOrders = myMonthOrders.filter(o => o.createdAt >= startOfDay);
    const achievedToday = myTodayOrders.reduce((s, o) => s + (o.netTotal || 0), 0);
    const todayBillsCount = myTodayOrders.length;
    const achievedMonth = myMonthOrders.reduce((s, o) => s + (o.netTotal || 0), 0);
    const monthBillsCount = myMonthOrders.length;

    const dailyTarget = targetUser?.dailyTarget || 20000;
    const monthlyTarget = targetUser?.monthlyTarget || 500000;
    const targetNewClients = targetUser?.targetNewClients || 5;

    const dailyPercentage = dailyTarget > 0 ? Math.round((achievedToday / dailyTarget) * 100) : 0;
    const monthlyPercentage = monthlyTarget > 0 ? Math.round((achievedMonth / monthlyTarget) * 100) : 0;
    const dailyRemaining = Math.max(0, dailyTarget - achievedToday);
    const monthlyRemaining = Math.max(0, monthlyTarget - achievedMonth);

    return res.json({
      dailyTarget,
      monthlyTarget,
      targetNewClients,
      achievedToday,
      achievedMonth,
      todayBillsCount,
      monthBillsCount,
      dailyPercentage,
      monthlyPercentage,
      dailyRemaining,
      monthlyRemaining,
      repName: targetUser?.fullName || 'Sales Rep',
      lorryVehicle: targetUser?.lorry?.vehicleNumber || null,
      routeName: targetUser?.lorry?.route?.name || null
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// ========================================================
// 0.1B SALES REP FIELD ATTENDANCE & AUTOMATIC PAYROLL
// ========================================================

/**
 * The rep a request is about. A rep login is always themselves: the server ignores any
 * other userId their phone sends, so one rep can never mark or read another rep's attendance.
 */
function attendanceUserId(res: Response, requested?: unknown): string | undefined {
  const auth = res.locals.auth as AuthSession | undefined;
  if (auth?.kind === 'user' && auth.role === 'REP') return auth.id;
  return typeof requested === 'string' && requested ? requested : undefined;
}

// Helper to find (or link / create) the HR staff record for a Sales Rep user.
// Never falls back to the lorry's driver or to some other rep: attendance must land on the right person.
// Pass create: false inside a database transaction (lookups only, no writes).
async function getOrLinkRepEmployee(userId?: string, lorryId?: string, opts: { create?: boolean } = {}) {
  const create = opts.create !== false;

  if (userId) {
    const linked = await prisma.employee.findFirst({ where: { userId } });
    if (linked) return linked;

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) return null;

    // An HR record with exactly this name that is not yet linked to any login (never a driver)
    const sameName = await prisma.employee.findFirst({
      where: { userId: null, fullName: user.fullName, NOT: { designation: { contains: 'Driver' } } }
    });
    if (sameName) {
      if (!create) return sameName;
      return prisma.employee.update({
        where: { id: sameName.id },
        data: { userId: user.id, lorryId: sameName.lorryId || user.lorryId || lorryId || null }
      });
    }

    if (!create) return null;
    const empNum = await generateNextEmployeeNumber();
    return prisma.employee.create({
      data: {
        employeeNumber: empNum,
        fullName: user.fullName,
        phone: user.phone || '0771234567',
        designation: 'Sales Rep',
        department: 'SALES_FLEET',
        employmentType: 'FULL_TIME',
        basicSalary: 45000,
        otHourlyRate: 350,
        commissionRate: 1.5,
        allowances: 5000,
        userId: user.id,
        lorryId: user.lorryId || lorryId || null,
        status: 'ACTIVE'
      }
    });
  }

  // No login known (e.g. an admin asking about a lorry): the rep assigned to that lorry, never its driver
  if (lorryId) {
    return prisma.employee.findFirst({
      where: { lorryId, status: 'ACTIVE', NOT: { designation: { contains: 'Driver' } } },
      orderBy: { employeeNumber: 'asc' }
    });
  }
  return null;
}

const NO_REP_STAFF_RECORD = 'Your staff record was not found. Ask the office to add you in HR & Payroll > Staff.';

// Helper: Ensure a Lorry Driver has a corresponding active Employee record
async function getOrLinkDriverEmployee(lorryId?: string, opts: { create?: boolean } = {}): Promise<any> {
  const create = opts.create !== false;
  if (!lorryId) return null;
  const lorry = await prisma.lorry.findUnique({ where: { id: lorryId } });
  if (!lorry) return null;

  // 1. Search existing employee by lorryId and Driver designation
  let driverEmployee = await prisma.employee.findFirst({
    where: {
      lorryId: lorry.id,
      designation: { contains: 'Driver' },
      status: 'ACTIVE'
    }
  });

  // 2. Search existing employee by driver name
  if (!driverEmployee && lorry.driverName) {
    driverEmployee = await prisma.employee.findFirst({
      where: {
        fullName: { contains: lorry.driverName },
        designation: { contains: 'Driver' },
        status: 'ACTIVE'
      }
    });
    if (driverEmployee && create) {
      driverEmployee = await prisma.employee.update({
        where: { id: driverEmployee.id },
        data: { lorryId: lorry.id }
      });
    }
  }

  // 3. Auto-create Driver Employee if still none exists (never borrow another lorry's driver)
  if (!driverEmployee && create) {
    const empNum = await nextSequence(prisma.employee, 'employeeNumber', 'DRV-', 3);
    driverEmployee = await prisma.employee.create({
      data: {
        employeeNumber: empNum,
        fullName: lorry.driverName || 'Lorry Driver',
        phone: lorry.driverPhone || '0771234567',
        designation: 'Lorry Driver',
        department: 'SALES_FLEET',
        employmentType: 'FULL_TIME',
        basicSalary: 40000,
        otHourlyRate: 300,
        commissionRate: 0,
        allowances: 4000,
        lorryId: lorry.id,
        status: 'ACTIVE'
      }
    });
  }

  return driverEmployee;
}

/**
 * Returns current date & time in Sri Lanka (Asia/Colombo, UTC+05:30)
 * regardless of the host server's OS timezone (e.g. UTC on cloud servers).
 */
function getSriLankaNow() {
  const now = new Date();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Colombo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(now);
  const get = (t: string) => parts.find(p => p.type === t)?.value || '00';
  const hh = get('hour') === '24' ? '00' : get('hour');
  const mm = get('minute');
  const dateStr = `${get('year')}-${get('month')}-${get('day')}`;
  const timeStr = `${hh}:${mm}`;
  const startOfDay = new Date(`${dateStr}T00:00:00.000+05:30`);
  const endOfDay = new Date(`${dateStr}T23:59:59.999+05:30`);
  return { now, dateStr, timeStr, startOfDay, endOfDay };
}

/** Date as YYYYMMDD in Sri Lanka time, for bill / receipt numbers (the server itself may run in UTC). */
function slDateCompact(d: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Colombo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(d);
  const get = (t: string) => parts.find(p => p.type === t)?.value || '00';
  return `${get('year')}${get('month')}${get('day')}`;
}

// 1. GET Rep Attendance Status for Today
app.get('/api/rep/attendance/today', async (req: Request, res: Response) => {
  try {
    const { lorryId } = req.query;
    const userId = attendanceUserId(res, req.query.userId);
    const employee = await getOrLinkRepEmployee(userId, lorryId as string);
    if (!employee) return res.status(404).json({ error: NO_REP_STAFF_RECORD });

    const { startOfDay, endOfDay } = getSriLankaNow();

    const attendance = await prisma.attendance.findFirst({
      where: {
        employeeId: employee.id,
        date: { gte: startOfDay, lte: endOfDay }
      }
    });

    const isCheckedIn = Boolean(attendance && attendance.checkInTime);
    const isCheckedOut = Boolean(attendance && attendance.checkOutTime);

    // Also fetch driver's status for this lorry
    let driverEmployee = null;
    let driverAttendance = null;
    const effectiveLorryId = (lorryId as string) || employee.lorryId;
    if (effectiveLorryId) {
      try {
        driverEmployee = await getOrLinkDriverEmployee(effectiveLorryId);
        if (driverEmployee) {
          driverAttendance = await prisma.attendance.findFirst({
            where: {
              employeeId: driverEmployee.id,
              date: { gte: startOfDay, lte: endOfDay }
            }
          });
        }
      } catch (drvErr) {
        console.warn('Driver attendance fetch warning:', drvErr);
      }
    }

    res.json({
      employee,
      attendance,
      isCheckedIn,
      checkInTime: attendance?.checkInTime || null,
      isCheckedOut,
      checkOutTime: attendance?.checkOutTime || null,
      dutyHours: attendance?.dutyHours || 0,
      otHours: attendance?.otHours || 0,
      status: attendance?.status || 'ABSENT',
      driverEmployee,
      driverAttendance
    });
  } catch (err: any) {
    console.error('Error fetching today rep attendance:', err);
    res.status(500).json({ error: err.message || 'Failed to fetch attendance status' });
  }
});

// 2. POST Rep Check-In (Morning Route Departure)
app.post('/api/rep/attendance/check-in', async (req: Request, res: Response) => {
  try {
    const { lorryId, latitude, longitude, notes } = req.body;
    const userId = attendanceUserId(res, req.body.userId);
    const employee = await getOrLinkRepEmployee(userId, lorryId);
    if (!employee) return res.status(404).json({ error: NO_REP_STAFF_RECORD });

    const { startOfDay, endOfDay, timeStr: checkInTime } = getSriLankaNow();

    // Check if attendance already exists for today
    let attendance = await prisma.attendance.findFirst({
      where: {
        employeeId: employee.id,
        date: { gte: startOfDay, lte: endOfDay }
      }
    });

    if (attendance) {
      if (attendance.checkInTime) {
        return res.json({
          success: true,
          message: `Already checked in at ${attendance.checkInTime}.`,
          attendance,
          employee
        });
      }
      attendance = await prisma.attendance.update({
        where: { id: attendance.id },
        data: {
          status: 'PRESENT',
          checkInTime,
          checkInLatitude: typeof latitude === 'number' ? latitude : null,
          checkInLongitude: typeof longitude === 'number' ? longitude : null,
          notes: notes ? String(notes).trim() : attendance.notes
        }
      });
    } else {
      attendance = await prisma.attendance.create({
        data: {
          employeeId: employee.id,
          date: startOfDay,
          status: 'PRESENT',
          checkInTime,
          checkInLatitude: typeof latitude === 'number' ? latitude : null,
          checkInLongitude: typeof longitude === 'number' ? longitude : null,
          notes: notes ? String(notes).trim() : 'Mobile Rep Route Check-In'
        }
      });
    }

    // Auto-check in Driver for this lorry if exists
    let driverEmployee = null;
    let driverAttendance = null;
    const effectiveLorryId = lorryId || employee.lorryId;
    if (effectiveLorryId) {
      try {
        driverEmployee = await getOrLinkDriverEmployee(effectiveLorryId);
        if (driverEmployee) {
          const existingDrv = await prisma.attendance.findFirst({
            where: {
              employeeId: driverEmployee.id,
              date: { gte: startOfDay, lte: endOfDay }
            }
          });
          if (existingDrv) {
            driverAttendance = await prisma.attendance.update({
              where: { id: existingDrv.id },
              data: {
                status: 'PRESENT',
                checkInTime: existingDrv.checkInTime || checkInTime,
                checkInLatitude: typeof latitude === 'number' ? latitude : existingDrv.checkInLatitude,
                checkInLongitude: typeof longitude === 'number' ? longitude : existingDrv.checkInLongitude
              }
            });
          } else {
            driverAttendance = await prisma.attendance.create({
              data: {
                employeeId: driverEmployee.id,
                date: startOfDay,
                status: 'PRESENT',
                checkInTime,
                checkInLatitude: typeof latitude === 'number' ? latitude : null,
                checkInLongitude: typeof longitude === 'number' ? longitude : null,
                notes: `Route crew check-in with Rep ${employee.fullName}`
              }
            });
          }
        }
      } catch (drvErr) {
        console.warn('Driver check-in warning:', drvErr);
      }
    }

    res.json({
      success: true,
      message: `Checked in successfully at ${checkInTime}. Attendance marked as PRESENT for route crew.`,
      attendance,
      employee,
      driverEmployee,
      driverAttendance
    });
  } catch (err: any) {
    console.error('Error during rep check-in:', err);
    res.status(500).json({ error: err.message || 'Failed to check in' });
  }
});

// 3. POST Rep Check-Out (Evening Shift End / Route Settlement)
app.post('/api/rep/attendance/check-out', async (req: Request, res: Response) => {
  try {
    const { lorryId, latitude, longitude, notes } = req.body;
    const userId = attendanceUserId(res, req.body.userId);
    const employee = await getOrLinkRepEmployee(userId, lorryId);
    if (!employee) return res.status(404).json({ error: NO_REP_STAFF_RECORD });

    const { startOfDay, endOfDay, timeStr: checkOutTime } = getSriLankaNow();

    let attendance = await prisma.attendance.findFirst({
      where: {
        employeeId: employee.id,
        date: { gte: startOfDay, lte: endOfDay }
      }
    });

    const effectiveCheckIn = attendance?.checkInTime || '08:00';
    const [inH, inM] = effectiveCheckIn.split(':').map(Number);
    const [outH, outM] = checkOutTime.split(':').map(Number);
    const inTotalMins = (inH * 60) + (inM || 0);
    const outTotalMins = (outH * 60) + (outM || 0);

    const durationMins = Math.max(0, outTotalMins - inTotalMins);
    const dutyHours = Math.round((durationMins / 60) * 10) / 10;
    const otHours = Math.max(0, Math.round((dutyHours - 8.0) * 10) / 10);

    if (attendance) {
      attendance = await prisma.attendance.update({
        where: { id: attendance.id },
        data: {
          checkOutTime,
          checkOutLatitude: typeof latitude === 'number' ? latitude : null,
          checkOutLongitude: typeof longitude === 'number' ? longitude : null,
          dutyHours,
          otHours,
          notes: notes ? `${attendance.notes ? `${attendance.notes} | ` : ''}${notes}` : attendance.notes
        }
      });
    } else {
      attendance = await prisma.attendance.create({
        data: {
          employeeId: employee.id,
          date: startOfDay,
          status: 'PRESENT',
          checkInTime: effectiveCheckIn,
          checkOutTime,
          checkOutLatitude: typeof latitude === 'number' ? latitude : null,
          checkOutLongitude: typeof longitude === 'number' ? longitude : null,
          dutyHours,
          otHours,
          notes: notes ? String(notes).trim() : 'Auto-created on Check-Out'
        }
      });
    }

    // Also check out driver
    const effectiveLorryId = lorryId || employee.lorryId;
    if (effectiveLorryId) {
      try {
        const drvEmployee = await getOrLinkDriverEmployee(effectiveLorryId);
        if (drvEmployee) {
          const drvAtt = await prisma.attendance.findFirst({
            where: {
              employeeId: drvEmployee.id,
              date: { gte: startOfDay, lte: endOfDay }
            }
          });
          if (drvAtt) {
            await prisma.attendance.update({
              where: { id: drvAtt.id },
              data: {
                checkOutTime,
                checkOutLatitude: typeof latitude === 'number' ? latitude : null,
                checkOutLongitude: typeof longitude === 'number' ? longitude : null,
                dutyHours,
                otHours
              }
            });
          }
        }
      } catch (drvErr) {
        console.warn('Driver check-out warning:', drvErr);
      }
    }

    res.json({
      success: true,
      message: `Checked out successfully at ${checkOutTime}. (${dutyHours} hrs worked • ${otHours} hrs OT).`,
      attendance,
      dutyHours,
      otHours,
      employee
    });
  } catch (err: any) {
    console.error('Error during rep check-out:', err);
    res.status(500).json({ error: err.message || 'Failed to check out' });
  }
});

// 4. GET Live Salary Slip & Payroll Preview for Rep
app.get('/api/rep/salary-slip/current', async (req: Request, res: Response) => {
  try {
    const { lorryId, month: qMonth, year: qYear, role } = req.query;
    const userId = attendanceUserId(res, req.query.userId);
    let employee: any;
    if (role === 'DRIVER') {
      employee = await getOrLinkDriverEmployee(lorryId as string);
    } else {
      employee = await getOrLinkRepEmployee(userId, lorryId as string);
    }
    if (!employee) return res.status(404).json({ error: NO_REP_STAFF_RECORD });

    const now = new Date();
    const month = qMonth ? parseInt(qMonth as string, 10) : (now.getMonth() + 1);
    const year = qYear ? parseInt(qYear as string, 10) : now.getFullYear();

    const startOfMonth = new Date(year, month - 1, 1, 0, 0, 0, 0);
    const endOfMonth = new Date(year, month, 0, 23, 59, 59, 999);

    // 1. Attendance aggregation
    const attendances = await prisma.attendance.findMany({
      where: {
        employeeId: employee.id,
        date: { gte: startOfMonth, lte: endOfMonth }
      },
      orderBy: { date: 'asc' }
    });

    const presentDays = attendances.filter(a => a.status === 'PRESENT').length;
    const halfDays = attendances.filter(a => a.status === 'HALF_DAY').length;
    const workedDays = presentDays + (halfDays * 0.5);
    const absentDays = attendances.filter(a => a.status === 'ABSENT').length;
    const leaveDays = attendances.filter(a => a.status === 'LEAVE').length;
    const totalDutyHours = attendances.reduce((acc, a) => acc + (a.dutyHours || 0), 0);
    const totalOtHours = attendances.reduce((acc, a) => acc + (a.otHours || 0), 0);

    // 2. Base salary & OT
    let basicSalary = employee.basicSalary || (role === 'DRIVER' ? 40000 : 45000);
    if (employee.employmentType === 'DAILY_WAGE' && employee.dailyRate > 0) {
      basicSalary = employee.dailyRate * workedDays;
    }
    const otRate = employee.otHourlyRate || (role === 'DRIVER' ? 300 : 350);
    const otAmount = Math.round(totalOtHours * otRate);
    const allowances = employee.allowances || 0;

    // 3. Sales Commission / Trip calculation
    const effectiveLorryId = employee.lorryId || (lorryId as string) || null;
    let monthlySalesTotal = 0;
    let salesCommission = 0;
    const commissionRate = employee.commissionRate || (role === 'DRIVER' ? 0 : 1.5);

    if (effectiveLorryId && commissionRate > 0) {
      const deliveredOrders = await prisma.order.findMany({
        where: {
          lorryId: effectiveLorryId,
          status: { not: 'CANCELLED' },
          createdAt: { gte: startOfMonth, lte: endOfMonth }
        },
        select: { netTotal: true }
      });
      monthlySalesTotal = deliveredOrders.reduce((acc, o) => acc + o.netTotal, 0);
      salesCommission = Math.round((monthlySalesTotal * commissionRate) / 100);
    }

    const performanceBonus = 0;
    const grossEarnings = basicSalary + otAmount + allowances + salesCommission + performanceBonus;

    // 4. Advances deduction
    const pendingAdvances = await prisma.salaryAdvance.findMany({
      where: {
        employeeId: employee.id,
        status: 'PENDING',
        date: { lte: endOfMonth }
      }
    });
    const advancesDeducted = pendingAdvances.reduce((acc, a) => acc + a.amount, 0);

    // 5. Unpaid Absence Deduction (No-Pay)
    // Standard working days per month = 26 days
    const standardWorkingDays = 26;
    const dailyBasicRate = basicSalary > 0
      ? Math.round((basicSalary / standardWorkingDays) * 100) / 100
      : (employee.dailyRate || 0);

    const totalUnpaidAbsences = absentDays + (halfDays * 0.5);
    const absentDeduction = employee.employmentType === 'FULL_TIME'
      ? Math.round(totalUnpaidAbsences * dailyBasicRate)
      : 0;

    // 6. EPF/ETF statutory deduction
    const epfDeduction = employee.employmentType === 'FULL_TIME' ? Math.round(basicSalary * 0.08) : 0;
    const employerEpf = employee.employmentType === 'FULL_TIME' ? Math.round(basicSalary * 0.12) : 0;
    const employerEtf = employee.employmentType === 'FULL_TIME' ? Math.round(basicSalary * 0.03) : 0;

    const otherDeductions = 0;
    const totalDeductions = advancesDeducted + epfDeduction + absentDeduction + otherDeductions;
    const netPayable = Math.max(0, grossEarnings - totalDeductions);

    // Check if formal payslip already generated
    const existingPayroll = await prisma.payroll.findFirst({
      where: { employeeId: employee.id, month, year }
    });

    res.json({
      employee,
      period: { month, year },
      attendanceMetrics: {
        workedDays,
        presentDays,
        halfDays,
        absentDays,
        leaveDays,
        totalDutyHours,
        totalOtHours,
        records: attendances
      },
      earnings: {
        basicSalary,
        otAmount,
        otRate,
        allowances,
        monthlySalesTotal,
        commissionRate,
        salesCommission,
        performanceBonus,
        grossEarnings
      },
      deductions: {
        advancesDeducted,
        pendingAdvances,
        epfDeduction,
        employerEpf,
        employerEtf,
        absentDeduction,
        dailyBasicRate,
        otherDeductions,
        totalDeductions
      },
      netPayable,
      isFinalized: Boolean(existingPayroll),
      payrollRecord: existingPayroll
    });
  } catch (err: any) {
    console.error('Error generating rep salary slip:', err);
    res.status(500).json({ error: err.message || 'Failed to generate salary slip' });
  }
});

// ========================================================
// 0.2 BACKUP & DATA MIGRATION ENGINE (CLOUD -> OFFLINE DESKTOP)
// ========================================================

// 1. Export complete system snapshot as JSON
app.get('/api/backup/export', async (_req: Request, res: Response) => {
  try {
    const settings = getSettings();
    // Every table and every column (see server/backup.ts). Sent without the global JSON replacer
    // so stored password / PIN hashes survive a restore.
    const { tables, counts } = await exportAllTables(rawPrisma);

    const backupPayload = {
      version: '2.0.0',
      system: 'Suriya Sri Holdings Management System',
      exportedAt: new Date().toISOString(),
      counts,
      data: { settings, tables }
    };

    const filename = `distributor_backup_${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}.json`;
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', 'application/json');
    return res.send(JSON.stringify(backupPayload));
  } catch (err: any) {
    console.error('[Backup Export Error]', err);
    return res.status(500).json({ error: 'Failed to generate backup: ' + err.message });
  }
});

// 2. Ingest and restore JSON snapshot into local database
app.post('/api/backup/import', async (req: Request, res: Response) => {
  try {
    const backup = req.body;
    const data = backup.data || backup;
    if (!data) {
      return res.status(400).json({ error: 'Invalid backup format: missing "data" node.' });
    }

    // Version 2 backups: every table and column, restored all-or-nothing
    if (data.tables && typeof data.tables === 'object') {
      try {
        const importedCounts = await restoreAllTables(rawPrisma, data.tables);
        if (data.settings) {
          await saveSettings({ ...getSettings(), ...data.settings });
        }
        sessionCache.clear();
        return res.json({
          success: true,
          message: 'Backup restored: every table was brought back.',
          importedCounts
        });
      } catch (err: any) {
        const msg = err instanceof RestoreError ? err.message : (err?.message || String(err));
        console.error('[Backup Import Error]', err);
        return res.status(400).json({ error: `Restore stopped and nothing was changed. ${msg}` });
      }
    }

    // Older (version 1) backups below
    const {
      settings,
      users = [],
      suppliers = [],
      products = [],
      routes = [],
      lorries = [],
      lorryStocks = [],
      customers = [],
      loadings = [],
      orders = [],
      customerPayments = [],
      billPaymentAllocations = [],
      expenses = [],
      recipes = [],
      productionRuns = [],
      employees = [],
      attendances = [],
      salaryAdvances = [],
      payrolls = []
    } = data;

    // 1. Settings
    if (settings) {
      saveSettings(settings);
    }

    // 2. Routes (first, before lorries & customers)
    for (const r of routes) {
      await prisma.route.upsert({
        where: { id: r.id },
        update: { code: r.code, name: r.name, description: r.description },
        create: { id: r.id, code: r.code, name: r.name, description: r.description }
      });
    }

    // 3. Lorries
    for (const l of lorries) {
      await prisma.lorry.upsert({
        where: { id: l.id },
        update: {
          vehicleNumber: l.vehicleNumber,
          driverName: l.driverName,
          driverPhone: l.driverPhone,
          routeId: l.routeId || null,
          status: l.status || 'ACTIVE'
        },
        create: {
          id: l.id,
          vehicleNumber: l.vehicleNumber,
          driverName: l.driverName,
          driverPhone: l.driverPhone,
          routeId: l.routeId || null,
          status: l.status || 'ACTIVE'
        }
      });
    }

    // 4. Users
    for (const u of users) {
      await prisma.user.upsert({
        where: { username: u.username },
        update: {
          password: u.password,
          fullName: u.fullName,
          role: u.role || 'REP',
          phone: u.phone || null,
          lorryId: u.lorryId || null,
          status: u.status || 'ACTIVE',
          monthlyTarget: Number(u.monthlyTarget) || 0,
          dailyTarget: Number(u.dailyTarget) || 0,
          targetNewClients: Number(u.targetNewClients) || 0
        },
        create: {
          id: u.id,
          username: u.username,
          password: u.password,
          fullName: u.fullName,
          role: u.role || 'REP',
          phone: u.phone || null,
          lorryId: u.lorryId || null,
          status: u.status || 'ACTIVE',
          monthlyTarget: Number(u.monthlyTarget) || 0,
          dailyTarget: Number(u.dailyTarget) || 0,
          targetNewClients: Number(u.targetNewClients) || 0
        }
      });
    }

    // 5. Suppliers
    for (const s of suppliers) {
      await prisma.supplier.upsert({
        where: { id: s.id },
        update: {
          code: s.code,
          name: s.name,
          contactPerson: s.contactPerson || null,
          phone: s.phone,
          email: s.email || null,
          address: s.address || null,
          city: s.city || 'Colombo',
          paymentTerms: s.paymentTerms || 'NET 30',
          outstandingBalance: s.outstandingBalance || 0
        },
        create: {
          id: s.id,
          code: s.code,
          name: s.name,
          contactPerson: s.contactPerson || null,
          phone: s.phone,
          email: s.email || null,
          address: s.address || null,
          city: s.city || 'Colombo',
          paymentTerms: s.paymentTerms || 'NET 30',
          outstandingBalance: s.outstandingBalance || 0
        }
      });
    }

    // 6. Products
    for (const p of products) {
      await prisma.product.upsert({
        where: { id: p.id },
        update: {
          sku: p.sku,
          name: p.name,
          category: p.category,
          unit: p.unit,
          unitPrice: p.unitPrice,
          costPrice: p.costPrice,
          currentStock: p.currentStock,
          minStockAlert: p.minStockAlert,
          freeRatioBuy: p.freeRatioBuy || 0,
          freeRatioGet: p.freeRatioGet || 0,
          isRawMaterial: p.isRawMaterial || false,
          supplierId: p.supplierId || null
        },
        create: {
          id: p.id,
          sku: p.sku,
          name: p.name,
          category: p.category,
          unit: p.unit,
          unitPrice: p.unitPrice,
          costPrice: p.costPrice,
          currentStock: p.currentStock,
          minStockAlert: p.minStockAlert,
          freeRatioBuy: p.freeRatioBuy || 0,
          freeRatioGet: p.freeRatioGet || 0,
          isRawMaterial: p.isRawMaterial || false,
          supplierId: p.supplierId || null
        }
      });
    }

    // 7. Lorry Stocks
    for (const ls of lorryStocks) {
      await prisma.lorryStock.upsert({
        where: {
          lorryId_productId: {
            lorryId: ls.lorryId,
            productId: ls.productId
          }
        },
        update: { quantity: ls.quantity },
        create: {
          id: ls.id,
          lorryId: ls.lorryId,
          productId: ls.productId,
          quantity: ls.quantity
        }
      });
    }

    // 8. Customers
    for (const c of customers) {
      await prisma.customer.upsert({
        where: { id: c.id },
        update: {
          code: c.code,
          name: c.name,
          companyName: c.companyName || null,
          phone: c.phone,
          deliveryAddress: c.deliveryAddress,
          city: c.city || 'Local',
          routeId: c.routeId || null,
          pricingTier: c.pricingTier || 'STANDARD',
          creditLimit: c.creditLimit || 50000,
          discountPercentage: c.discountPercentage || 0,
          outstandingBalance: c.outstandingBalance || 0,
          maxCreditInvoices: c.maxCreditInvoices || 1
        },
        create: {
          id: c.id,
          code: c.code,
          name: c.name,
          companyName: c.companyName || null,
          phone: c.phone,
          deliveryAddress: c.deliveryAddress,
          city: c.city || 'Local',
          routeId: c.routeId || null,
          pricingTier: c.pricingTier || 'STANDARD',
          creditLimit: c.creditLimit || 50000,
          discountPercentage: c.discountPercentage || 0,
          outstandingBalance: c.outstandingBalance || 0,
          maxCreditInvoices: c.maxCreditInvoices || 1
        }
      });
    }

    // 9. Loadings and Loading Items
    for (const ld of loadings) {
      await prisma.lorryLoading.upsert({
        where: { id: ld.id },
        update: {
          loadingNumber: ld.loadingNumber,
          lorryId: ld.lorryId,
          routeId: ld.routeId || null,
          date: new Date(ld.date),
          status: ld.status || 'LOADED',
          notes: ld.notes || null,
          totalLoadedItems: ld.totalLoadedItems || 0,
          totalSoldItems: ld.totalSoldItems || 0,
          totalFreeItems: ld.totalFreeItems || 0,
          totalReturnedItems: ld.totalReturnedItems || 0,
          totalSalesAmount: ld.totalSalesAmount || 0,
          cashCollected: ld.cashCollected || 0,
          cashHandedOver: ld.cashHandedOver ?? null
        },
        create: {
          id: ld.id,
          loadingNumber: ld.loadingNumber,
          lorryId: ld.lorryId,
          routeId: ld.routeId || null,
          date: new Date(ld.date),
          status: ld.status || 'LOADED',
          notes: ld.notes || null,
          totalLoadedItems: ld.totalLoadedItems || 0,
          totalSoldItems: ld.totalSoldItems || 0,
          totalFreeItems: ld.totalFreeItems || 0,
          totalReturnedItems: ld.totalReturnedItems || 0,
          totalSalesAmount: ld.totalSalesAmount || 0,
          cashCollected: ld.cashCollected || 0,
          cashHandedOver: ld.cashHandedOver ?? null
        }
      });

      if (Array.isArray(ld.items)) {
        for (const item of ld.items) {
          await prisma.lorryLoadingItem.upsert({
            where: { id: item.id },
            update: {
              loadingId: ld.id,
              productId: item.productId,
              loadedQty: item.loadedQty || 0,
              soldQty: item.soldQty || 0,
              freeQty: item.freeQty || 0,
              returnedQty: item.returnedQty || 0,
              discrepancyQty: item.discrepancyQty || 0
            },
            create: {
              id: item.id,
              loadingId: ld.id,
              productId: item.productId,
              loadedQty: item.loadedQty || 0,
              soldQty: item.soldQty || 0,
              freeQty: item.freeQty || 0,
              returnedQty: item.returnedQty || 0,
              discrepancyQty: item.discrepancyQty || 0
            }
          });
        }
      }
    }

    // 10. Orders & Order Items
    for (const ord of orders) {
      await prisma.order.upsert({
        where: { id: ord.id },
        update: {
          orderNumber: ord.orderNumber,
          paperBillNumber: ord.paperBillNumber || null,
          customerId: ord.customerId,
          lorryId: ord.lorryId || null,
          routeId: ord.routeId || null,
          subtotal: ord.subtotal || 0,
          discountAmount: ord.discountAmount || 0,
          taxAmount: ord.taxAmount || 0,
          netTotal: ord.netTotal || 0,
          cashReceived: ord.cashReceived || 0,
          paidAmount: ord.paidAmount || 0,
          balanceAmount: ord.balanceAmount || 0,
          paymentMethod: ord.paymentMethod || 'CASH',
          paymentStatus: ord.paymentStatus || 'PAID',
          status: ord.status || 'COMPLETED',
          notes: ord.notes || null,
          createdAt: new Date(ord.createdAt)
        },
        create: {
          id: ord.id,
          orderNumber: ord.orderNumber,
          paperBillNumber: ord.paperBillNumber || null,
          customerId: ord.customerId,
          lorryId: ord.lorryId || null,
          routeId: ord.routeId || null,
          subtotal: ord.subtotal || 0,
          discountAmount: ord.discountAmount || 0,
          taxAmount: ord.taxAmount || 0,
          netTotal: ord.netTotal || 0,
          cashReceived: ord.cashReceived || 0,
          paidAmount: ord.paidAmount || 0,
          balanceAmount: ord.balanceAmount || 0,
          paymentMethod: ord.paymentMethod || 'CASH',
          paymentStatus: ord.paymentStatus || 'PAID',
          status: ord.status || 'COMPLETED',
          notes: ord.notes || null,
          createdAt: new Date(ord.createdAt)
        }
      });

      if (Array.isArray(ord.items)) {
        for (const it of ord.items) {
          await prisma.orderItem.upsert({
            where: { id: it.id },
            update: {
              orderId: ord.id,
              productId: it.productId,
              unitPrice: it.unitPrice || 0,
              quantity: it.quantity || 1,
              freeQuantity: it.freeQuantity || 0,
              lineTotal: it.lineTotal || 0,
              discountPercent: it.discountPercent || 0,
              discountAmount: it.discountAmount || 0,
              costPrice: it.costPrice ?? null
            },
            create: {
              id: it.id,
              orderId: ord.id,
              productId: it.productId,
              unitPrice: it.unitPrice || 0,
              quantity: it.quantity || 1,
              freeQuantity: it.freeQuantity || 0,
              lineTotal: it.lineTotal || 0,
              discountPercent: it.discountPercent || 0,
              discountAmount: it.discountAmount || 0,
              costPrice: it.costPrice ?? null
            }
          });
        }
      }

      if (Array.isArray(ord.returns)) {
        for (const ret of ord.returns) {
          await prisma.orderReturn.upsert({
            where: { id: ret.id },
            update: {
              orderId: ord.id,
              productId: ret.productId,
              quantity: ret.quantity || 0,
              unitPrice: ret.unitPrice || 0,
              total: ret.total || 0,
              returnType: ret.returnType || 'DAMAGE',
              reason: ret.reason || null
            },
            create: {
              id: ret.id,
              orderId: ord.id,
              productId: ret.productId,
              quantity: ret.quantity || 0,
              unitPrice: ret.unitPrice || 0,
              total: ret.total || 0,
              returnType: ret.returnType || 'DAMAGE',
              reason: ret.reason || null
            }
          });
        }
      }
    }

    // 11. Customer Payments
    for (const cp of customerPayments) {
      await prisma.customerPayment.upsert({
        where: { id: cp.id },
        update: {
          receiptNumber: cp.receiptNumber,
          customerId: cp.customerId,
          lorryId: cp.lorryId || null,
          amount: cp.amount,
          paymentMethod: cp.paymentMethod || 'CASH',
          chequeNumber: cp.chequeNumber || null,
          bankName: cp.bankName || null,
          reference: cp.reference || null,
          notes: cp.notes || null,
          collectedBy: cp.collectedBy || null,
          createdAt: new Date(cp.createdAt)
        },
        create: {
          id: cp.id,
          receiptNumber: cp.receiptNumber,
          customerId: cp.customerId,
          lorryId: cp.lorryId || null,
          amount: cp.amount,
          paymentMethod: cp.paymentMethod || 'CASH',
          chequeNumber: cp.chequeNumber || null,
          bankName: cp.bankName || null,
          reference: cp.reference || null,
          notes: cp.notes || null,
          collectedBy: cp.collectedBy || null,
          createdAt: new Date(cp.createdAt)
        }
      });
    }

    // 11.1 Bill Payment Allocations
    for (const bpa of billPaymentAllocations) {
      await prisma.billPaymentAllocation.upsert({
        where: { id: bpa.id },
        update: {
          paymentId: bpa.paymentId,
          orderId: bpa.orderId,
          amount: bpa.amount
        },
        create: {
          id: bpa.id,
          paymentId: bpa.paymentId,
          orderId: bpa.orderId,
          amount: bpa.amount
        }
      });
    }

    // 12. Expenses
    for (const exp of expenses) {
      await prisma.expense.upsert({
        where: { id: exp.id },
        update: {
          expenseNumber: exp.expenseNumber,
          category: exp.category,
          title: exp.title,
          amount: exp.amount,
          paymentMethod: exp.paymentMethod || 'CASH',
          referenceNumber: exp.referenceNumber || null,
          paidTo: exp.paidTo || null,
          notes: exp.notes || null,
          lorryId: exp.lorryId || null,
          date: new Date(exp.date),
          createdAt: new Date(exp.createdAt)
        },
        create: {
          id: exp.id,
          expenseNumber: exp.expenseNumber,
          category: exp.category,
          title: exp.title,
          amount: exp.amount,
          paymentMethod: exp.paymentMethod || 'CASH',
          referenceNumber: exp.referenceNumber || null,
          paidTo: exp.paidTo || null,
          notes: exp.notes || null,
          lorryId: exp.lorryId || null,
          date: new Date(exp.date),
          createdAt: new Date(exp.createdAt)
        }
      });
    }



    // 13. Recipes & Recipe Items
    for (const r of recipes) {
      await prisma.recipe.upsert({
        where: { id: r.id },
        update: {
          code: r.code,
          name: r.name,
          productId: r.productId,
          outputYield: r.outputYield || 1,
          estimatedOverheadCost: r.estimatedOverheadCost || 0,
          notes: r.notes || null
        },
        create: {
          id: r.id,
          code: r.code,
          name: r.name,
          productId: r.productId,
          outputYield: r.outputYield || 1,
          estimatedOverheadCost: r.estimatedOverheadCost || 0,
          notes: r.notes || null
        }
      });

      if (Array.isArray(r.items)) {
        for (const item of r.items) {
          await prisma.recipeItem.upsert({
            where: { id: item.id },
            update: {
              recipeId: r.id,
              componentProductId: item.componentProductId,
              quantity: item.quantity,
              notes: item.notes || null
            },
            create: {
              id: item.id,
              recipeId: r.id,
              componentProductId: item.componentProductId,
              quantity: item.quantity,
              notes: item.notes || null
            }
          });
        }
      }
    }

    // 14. Production Runs & Items
    for (const pr of productionRuns) {
      await prisma.productionRun.upsert({
        where: { id: pr.id },
        update: {
          batchNumber: pr.batchNumber,
          recipeId: pr.recipeId,
          targetQuantity: pr.targetQuantity,
          actualQuantity: pr.actualQuantity || 0,
          status: pr.status || 'COMPLETED',
          totalRawMaterialCost: pr.totalRawMaterialCost || 0,
          overheadCost: pr.overheadCost || 0,
          totalProductionCost: pr.totalProductionCost || 0,
          unitCost: pr.unitCost || 0,
          producedBy: pr.producedBy || null,
          notes: pr.notes || null,
          startDate: new Date(pr.startDate),
          completedAt: pr.completedAt ? new Date(pr.completedAt) : null
        },
        create: {
          id: pr.id,
          batchNumber: pr.batchNumber,
          recipeId: pr.recipeId,
          targetQuantity: pr.targetQuantity,
          actualQuantity: pr.actualQuantity || 0,
          status: pr.status || 'COMPLETED',
          totalRawMaterialCost: pr.totalRawMaterialCost || 0,
          overheadCost: pr.overheadCost || 0,
          totalProductionCost: pr.totalProductionCost || 0,
          unitCost: pr.unitCost || 0,
          producedBy: pr.producedBy || null,
          notes: pr.notes || null,
          startDate: new Date(pr.startDate),
          completedAt: pr.completedAt ? new Date(pr.completedAt) : null
        }
      });

      if (Array.isArray(pr.items)) {
        for (const it of pr.items) {
          await prisma.productionRunItem.upsert({
            where: { id: it.id },
            update: {
              productionRunId: pr.id,
              productId: it.productId,
              plannedQuantity: it.plannedQuantity,
              actualQuantity: it.actualQuantity,
              unitCost: it.unitCost,
              lineCost: it.lineCost
            },
            create: {
              id: it.id,
              productionRunId: pr.id,
              productId: it.productId,
              plannedQuantity: it.plannedQuantity,
              actualQuantity: it.actualQuantity,
              unitCost: it.unitCost,
              lineCost: it.lineCost
            }
          });
        }
      }
    }

    // 15. Employees
    for (const emp of employees) {
      await prisma.employee.upsert({
        where: { id: emp.id },
        update: {
          employeeNumber: emp.employeeNumber,
          fullName: emp.fullName,
          callingName: emp.callingName || null,
          nicNumber: emp.nicNumber || null,
          phone: emp.phone,
          address: emp.address || null,
          designation: emp.designation,
          department: emp.department || 'SALES_FLEET',
          employmentType: emp.employmentType || 'FULL_TIME',
          joinDate: new Date(emp.joinDate || Date.now()),
          status: emp.status || 'ACTIVE',
          basicSalary: emp.basicSalary || 0,
          dailyRate: emp.dailyRate || 0,
          otHourlyRate: emp.otHourlyRate || 0,
          allowances: emp.allowances || 0,
          commissionRate: emp.commissionRate || 0,
          bankName: emp.bankName || null,
          branchName: emp.branchName || null,
          accountNumber: emp.accountNumber || null,
          epfNumber: emp.epfNumber || null,
          userId: emp.userId || null,
          lorryId: emp.lorryId || null,
          notes: emp.notes || null
        },
        create: {
          id: emp.id,
          employeeNumber: emp.employeeNumber,
          fullName: emp.fullName,
          callingName: emp.callingName || null,
          nicNumber: emp.nicNumber || null,
          phone: emp.phone,
          address: emp.address || null,
          designation: emp.designation,
          department: emp.department || 'SALES_FLEET',
          employmentType: emp.employmentType || 'FULL_TIME',
          joinDate: new Date(emp.joinDate || Date.now()),
          status: emp.status || 'ACTIVE',
          basicSalary: emp.basicSalary || 0,
          dailyRate: emp.dailyRate || 0,
          otHourlyRate: emp.otHourlyRate || 0,
          allowances: emp.allowances || 0,
          commissionRate: emp.commissionRate || 0,
          bankName: emp.bankName || null,
          branchName: emp.branchName || null,
          accountNumber: emp.accountNumber || null,
          epfNumber: emp.epfNumber || null,
          userId: emp.userId || null,
          lorryId: emp.lorryId || null,
          notes: emp.notes || null
        }
      });
    }

    // 16. Attendances
    for (const att of attendances) {
      await prisma.attendance.upsert({
        where: { id: att.id },
        update: {
          employeeId: att.employeeId,
          date: new Date(att.date),
          status: att.status || 'PRESENT',
          checkInTime: att.checkInTime || null,
          checkOutTime: att.checkOutTime || null,
          otHours: att.otHours || 0,
          notes: att.notes || null
        },
        create: {
          id: att.id,
          employeeId: att.employeeId,
          date: new Date(att.date),
          status: att.status || 'PRESENT',
          checkInTime: att.checkInTime || null,
          checkOutTime: att.checkOutTime || null,
          otHours: att.otHours || 0,
          notes: att.notes || null
        }
      });
    }

    // 17. Salary Advances
    for (const adv of salaryAdvances) {
      await prisma.salaryAdvance.upsert({
        where: { id: adv.id },
        update: {
          advanceNumber: adv.advanceNumber,
          employeeId: adv.employeeId,
          amount: adv.amount,
          date: new Date(adv.date),
          reason: adv.reason || null,
          paymentMethod: adv.paymentMethod || 'CASH',
          status: adv.status || 'PENDING',
          payrollId: adv.payrollId || null,
          notes: adv.notes || null
        },
        create: {
          id: adv.id,
          advanceNumber: adv.advanceNumber,
          employeeId: adv.employeeId,
          amount: adv.amount,
          date: new Date(adv.date),
          reason: adv.reason || null,
          paymentMethod: adv.paymentMethod || 'CASH',
          status: adv.status || 'PENDING',
          payrollId: adv.payrollId || null,
          notes: adv.notes || null
        }
      });
    }

    // 18. Payrolls
    for (const pay of payrolls) {
      await prisma.payroll.upsert({
        where: { id: pay.id },
        update: {
          payslipNumber: pay.payslipNumber,
          employeeId: pay.employeeId,
          month: pay.month,
          year: pay.year,
          workedDays: pay.workedDays || 0,
          absentDays: pay.absentDays || 0,
          leaveDays: pay.leaveDays || 0,
          otHours: pay.otHours || 0,
          basicSalary: pay.basicSalary || 0,
          otAmount: pay.otAmount || 0,
          allowances: pay.allowances || 0,
          salesCommission: pay.salesCommission || 0,
          performanceBonus: pay.performanceBonus || 0,
          grossEarnings: pay.grossEarnings || 0,
          advancesDeducted: pay.advancesDeducted || 0,
          epfDeduction: pay.epfDeduction || 0,
          employerEpf: pay.employerEpf || 0,
          employerEtf: pay.employerEtf || 0,
          otherDeductions: pay.otherDeductions || 0,
          totalDeductions: pay.totalDeductions || 0,
          netPayable: pay.netPayable || 0,
          paymentStatus: pay.paymentStatus || 'PAID',
          paymentMethod: pay.paymentMethod || 'CASH',
          paidAt: pay.paidAt ? new Date(pay.paidAt) : null,
          expenseId: pay.expenseId || null,
          notes: pay.notes || null
        },
        create: {
          id: pay.id,
          payslipNumber: pay.payslipNumber,
          employeeId: pay.employeeId,
          month: pay.month,
          year: pay.year,
          workedDays: pay.workedDays || 0,
          absentDays: pay.absentDays || 0,
          leaveDays: pay.leaveDays || 0,
          otHours: pay.otHours || 0,
          basicSalary: pay.basicSalary || 0,
          otAmount: pay.otAmount || 0,
          allowances: pay.allowances || 0,
          salesCommission: pay.salesCommission || 0,
          performanceBonus: pay.performanceBonus || 0,
          grossEarnings: pay.grossEarnings || 0,
          advancesDeducted: pay.advancesDeducted || 0,
          epfDeduction: pay.epfDeduction || 0,
          employerEpf: pay.employerEpf || 0,
          employerEtf: pay.employerEtf || 0,
          otherDeductions: pay.otherDeductions || 0,
          totalDeductions: pay.totalDeductions || 0,
          netPayable: pay.netPayable || 0,
          paymentStatus: pay.paymentStatus || 'PAID',
          paymentMethod: pay.paymentMethod || 'CASH',
          paidAt: pay.paidAt ? new Date(pay.paidAt) : null,
          expenseId: pay.expenseId || null,
          notes: pay.notes || null
        }
      });
    }

    return res.json({
      success: true,
      message: 'Cloud backup successfully restored into database!',
      importedCounts: {
        users: users.length,
        suppliers: suppliers.length,
        products: products.length,
        routes: routes.length,
        lorries: lorries.length,
        customers: customers.length,
        loadings: loadings.length,
        orders: orders.length,
        payments: customerPayments.length,
        expenses: expenses.length,
        recipes: recipes.length,
        productionRuns: productionRuns.length,
        employees: employees.length,
        attendances: attendances.length,
        salaryAdvances: salaryAdvances.length,
        payrolls: payrolls.length
      }
    });
  } catch (err: any) {
    console.error('[Backup Import Error]', err);
    return res.status(500).json({ error: 'Failed to restore backup: ' + err.message });
  }
});

// Purge ALL data (transactions, master data, bank, pre-orders, fleet, HR) and reset to fresh state with default admin
app.post('/api/database/wipe-all', async (_req: Request, res: Response) => {
  try {
    await prisma.$transaction(async (tx) => {
      // Keep administrator accounts (and their passwords); remove every other login.
      await tx.user.deleteMany({ where: { role: { not: 'ADMIN' } } });
      await tx.user.updateMany({ data: { lorryId: null, supplierId: null } });
      await tx.billPaymentAllocation.deleteMany();
      await tx.customerPayment.deleteMany();
      await tx.customerBottleTransaction.deleteMany();
      await tx.customerVisit.deleteMany();
      await tx.preOrderItem.deleteMany();
      await tx.preOrder.deleteMany();
      await tx.orderReturn.deleteMany();
      await tx.orderItem.deleteMany();
      await tx.order.deleteMany();
      await tx.lorryStockTransferItem.deleteMany();
      await tx.lorryStockTransfer.deleteMany();
      await tx.lorryLoadingItem.deleteMany();
      await tx.lorryLoading.deleteMany();
      await tx.lorryLocationHistory.deleteMany();
      await tx.supplierPayment.deleteMany();
      await tx.purchaseOrderItem.deleteMany();
      await tx.purchaseOrder.deleteMany();
      await tx.payroll.deleteMany();
      await tx.salaryAdvance.deleteMany();
      await tx.attendance.deleteMany();
      await tx.expense.deleteMany();
      await tx.bankTransaction.deleteMany();
      await tx.bankAccount.deleteMany();
      await tx.lorryStock.deleteMany();
      await tx.stockMovement.deleteMany();
      await tx.productPriceTier.deleteMany();
      await tx.productionRunItem.deleteMany();
      await tx.productionRun.deleteMany();
      await tx.recipeItem.deleteMany();
      await tx.recipe.deleteMany();
      await tx.customer.deleteMany();
      await tx.product.deleteMany();
      await tx.supplier.deleteMany();
      await tx.employee.deleteMany();
      await tx.lorry.deleteMany();
      await tx.route.deleteMany();
    });
    sessionCache.clear();

    return res.json({
      success: true,
      message: 'All data wiped successfully. Administrator accounts were kept; all other logins were removed.'
    });
  } catch (err: any) {
    console.error('[Database Wipe Error]', err);
    return res.status(500).json({ error: 'Failed to wipe database: ' + err.message });
  }
});

// Purge products, all stock, and every record that uses a product (bills, returns, payments,
// lorry loadings, transfers, pre-orders, purchases, production). Customers, lorries, routes,
// logins, staff/HR, suppliers, bank accounts and expenses are kept; customer and supplier
// balances go back to zero because the bills and purchases behind them are gone.
app.post('/api/database/wipe-products', async (_req: Request, res: Response) => {
  try {
    const counts = await prisma.$transaction(async (tx) => {
      const products = await tx.product.count();
      const orders = await tx.order.count();
      await tx.billPaymentAllocation.deleteMany();
      await tx.customerPayment.deleteMany();
      await tx.customerBottleTransaction.deleteMany();
      await tx.customerVisit.updateMany({ data: { orderId: null } });
      await tx.preOrderItem.deleteMany();
      await tx.preOrder.deleteMany();
      await tx.orderReturn.deleteMany();
      await tx.orderItem.deleteMany();
      await tx.order.deleteMany();
      await tx.lorryStockTransferItem.deleteMany();
      await tx.lorryStockTransfer.deleteMany();
      await tx.expense.updateMany({ where: { loadingId: { not: null } }, data: { loadingId: null } });
      await tx.lorryLoadingItem.deleteMany();
      await tx.lorryLoading.deleteMany();
      await tx.supplierPayment.deleteMany();
      await tx.purchaseOrderItem.deleteMany();
      await tx.purchaseOrder.deleteMany();
      await tx.productionRunItem.deleteMany();
      await tx.productionRun.deleteMany();
      await tx.recipeItem.deleteMany();
      await tx.recipe.deleteMany();
      await tx.lorryStock.deleteMany();
      await tx.stockMovement.deleteMany();
      await tx.productPriceTier.deleteMany();
      await tx.product.deleteMany();
      await tx.customer.updateMany({ data: { outstandingBalance: 0, returnCreditBalance: 0, emptyBottleBalance: 0 } });
      await tx.supplier.updateMany({ data: { outstandingBalance: 0 } });
      return { products, orders };
    });

    return res.json({
      success: true,
      message: `Deleted ${counts.products} products, all stock, and ${counts.orders} bills with their payments, loadings, pre-orders and purchases. Customers, lorries, routes, logins, staff, suppliers, bank accounts and expenses were kept.`
    });
  } catch (err: any) {
    console.error('[Product Wipe Error]', err);
    return res.status(500).json({ error: 'Failed to wipe products: ' + err.message });
  }
});

// ========================================================
// 1. INVENTORY & WAREHOUSE MANAGEMENT
// ========================================================

// List all products
app.get('/api/products', async (req: Request, res: Response) => {
  try {
    const { lowStock, search, isRawMaterial } = req.query;
    const where: any = {};

    if (isRawMaterial !== undefined && isRawMaterial !== 'ALL') {
      where.isRawMaterial = isRawMaterial === 'true';
    }

    let products = await prisma.product.findMany({
      where,
      include: {
        supplier: true,
        lorryStocks: {
          include: { lorry: true }
        },
        priceTiers: {
          orderBy: { minQty: 'desc' }
        }
      },
      orderBy: { name: 'asc' }
    });

    if (search && typeof search === 'string' && search.trim()) {
      const q = search.trim().toLowerCase();
      products = products.filter(p =>
        (p.name || '').toLowerCase().includes(q) ||
        (p.sku || '').toLowerCase().includes(q) ||
        (p.barcode || '').toLowerCase().includes(q) ||
        (p.category || '').toLowerCase().includes(q)
      );
    }

    if (lowStock === 'true') {
      products = products.filter(p => p.currentStock <= p.minStockAlert);
    }

    res.json(products);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// --------------------------------------------------------
// 1.1 CAMERA BARCODE & QR CODE SCAN LOOKUP
// --------------------------------------------------------
app.get('/api/products/scan/:code', async (req: Request, res: Response) => {
  try {
    const rawCode = decodeURIComponent(req.params.code).trim();
    const { lorryId } = req.query;

    if (!rawCode) {
      return res.status(400).json({ error: 'Barcode or SKU code is required.' });
    }

    // Exact lookup by barcode, sku, or id
    let product: any = await (prisma.product as any).findFirst({
      where: {
        OR: [
          { sku: rawCode },
          { barcode: rawCode },
          { id: rawCode },
          { sku: { equals: rawCode.toUpperCase() } }
        ]
      },
      include: {
        supplier: true,
        lorryStocks: lorryId ? { where: { lorryId: lorryId as string } } : true,
        priceTiers: {
          orderBy: { minQty: 'desc' }
        }
      }
    });

    // Fallback: case-insensitive partial match
    if (!product) {
      product = await (prisma.product as any).findFirst({
        where: {
          OR: [
            { sku: { contains: rawCode } },
            { barcode: { contains: rawCode } }
          ]
        },
        include: {
          supplier: true,
          lorryStocks: lorryId ? { where: { lorryId: lorryId as string } } : true,
          priceTiers: {
            orderBy: { minQty: 'desc' }
          }
        }
      });
    }

    if (!product) {
      return res.status(404).json({
        found: false,
        code: rawCode,
        message: `No product found matching barcode or SKU "${rawCode}".`
      });
    }

    let lorryStock = 0;
    let lorryFreeStock = 0;
    if (lorryId && Array.isArray(product.lorryStocks) && product.lorryStocks.length > 0) {
      lorryStock = product.lorryStocks[0].quantity;
      lorryFreeStock = product.lorryStocks[0].freeQuantity || 0;
    }

    return res.json({
      found: true,
      product,
      lorryStock,
      lorryFreeStock
    });
  } catch (error: any) {
    console.error('[API Scan] Error scanning barcode:', error);
    return res.status(500).json({ error: error.message });
  }
});

// Create product
app.post('/api/products', async (req: Request, res: Response) => {
  try {
    const { sku, barcode, name, category, unit, unitPrice, costPrice, currentStock, freeStock, minStockAlert, freeRatioBuy, freeRatioGet, isRawMaterial, isReturnableBottle, bottlesPerUnit, bottleDepositFee, supplierId, priceTiers } = req.body;
    const badNumber = productNumberError(req.body, ["unitPrice","costPrice","currentStock","freeStock","bottleDepositFee","minStockAlert"]);
    if (badNumber) return res.status(400).json({ error: badNumber });

    if (!sku || !name) {
      return res.status(400).json({ error: 'SKU and Name are required.' });
    }

    const isRaw = Boolean(isRawMaterial);

    if (!isRaw && (unitPrice === undefined || unitPrice === null || unitPrice === '')) {
      return res.status(400).json({ error: 'Selling Unit Price is required for finished goods.' });
    }

    const initialCurrentStock = parseInt(currentStock || 0, 10);
    const initialFreeStock = parseInt(freeStock || 0, 10);

    const validTiers = Array.isArray(priceTiers)
      ? priceTiers
        .map((t: any) => ({ minQty: parseInt(t.minQty, 10), unitPrice: parseFloat(t.unitPrice) }))
        .filter((t: any) => t.minQty > 1 && t.unitPrice > 0)
      : [];

    const product = await (prisma.product as any).create({
      data: {
        sku: sku.trim().toUpperCase(),
        barcode: barcode?.trim() || null,
        name: name.trim(),
        category: category?.trim() || (isRaw ? 'Raw Materials' : 'General'),
        unit: unit?.trim() || (isRaw ? 'Kg' : 'Unit'),
        unitPrice: isRaw ? (unitPrice ? parseFloat(unitPrice) : 0) : parseFloat(unitPrice),
        costPrice: parseFloat(costPrice || 0),
        currentStock: initialCurrentStock,
        freeStock: initialFreeStock,
        minStockAlert: parseInt(minStockAlert || 10, 10),
        freeRatioBuy: isRaw ? 0 : (freeRatioBuy ? parseInt(freeRatioBuy, 10) : 0),
        freeRatioGet: isRaw ? 0 : (freeRatioGet ? parseInt(freeRatioGet, 10) : 0),
        isRawMaterial: isRaw,
        isReturnableBottle: Boolean(isReturnableBottle),
        bottlesPerUnit: bottlesPerUnit ? Math.max(1, parseInt(bottlesPerUnit, 10)) : 1,
        bottleDepositFee: bottleDepositFee !== undefined && bottleDepositFee !== '' ? parseFloat(bottleDepositFee) : 120.0,
        supplierId: supplierId || null,
        priceTiers: validTiers.length > 0 ? { create: validTiers } : undefined
      },
      include: {
        supplier: true,
        priceTiers: {
          orderBy: { minQty: 'desc' }
        }
      }
    });

    if (initialCurrentStock > 0) {
      await prisma.stockMovement.create({
        data: {
          productId: product.id,
          type: 'INBOUND',
          quantity: initialCurrentStock,
          isFreeIssue: false,
          notes: isRaw ? 'Initial raw material intake stock' : 'Initial warehouse intake stock'
        }
      });
    }

    if (initialFreeStock > 0) {
      await prisma.stockMovement.create({
        data: {
          productId: product.id,
          type: 'INBOUND',
          quantity: initialFreeStock,
          isFreeIssue: true,
          notes: 'Initial promotional free issue stock intake (Cost: Rs. 0.00)'
        }
      });
    }

    res.status(201).json(product);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Update product
app.put('/api/products/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { sku, barcode, name, category, unit, unitPrice, costPrice, minStockAlert, freeRatioBuy, freeRatioGet, isRawMaterial, isReturnableBottle, bottlesPerUnit, bottleDepositFee, supplierId, priceTiers } = req.body;
    const badNumber = productNumberError(req.body, ["unitPrice","costPrice","bottleDepositFee","minStockAlert"]);
    if (badNumber) return res.status(400).json({ error: badNumber });
    const isRaw = isRawMaterial !== undefined ? Boolean(isRawMaterial) : undefined;

    if (priceTiers !== undefined && Array.isArray(priceTiers)) {
      const validTiers = priceTiers
        .map((t: any) => ({ minQty: parseInt(t.minQty, 10), unitPrice: parseFloat(t.unitPrice) }))
        .filter((t: any) => t.minQty > 1 && t.unitPrice > 0);

      await prisma.productPriceTier.deleteMany({ where: { productId: id } });
      if (validTiers.length > 0) {
        await prisma.productPriceTier.createMany({
          data: validTiers.map(t => ({ productId: id, minQty: t.minQty, unitPrice: t.unitPrice }))
        });
      }
    }

    const updated = await (prisma.product as any).update({
      where: { id },
      data: {
        sku: sku?.trim().toUpperCase(),
        barcode: barcode !== undefined ? (barcode?.trim() || null) : undefined,
        name: name?.trim(),
        category: category?.trim(),
        unit: unit?.trim(),
        unitPrice: isRaw ? 0 : (unitPrice !== undefined ? parseFloat(unitPrice) : undefined),
        costPrice: costPrice !== undefined ? parseFloat(costPrice) : undefined,
        // Stock is never set from the edit form (it may hold an old value): use Stock Adjust, which keeps a record
        minStockAlert: minStockAlert !== undefined ? parseInt(minStockAlert, 10) : undefined,
        freeRatioBuy: isRaw ? 0 : (freeRatioBuy !== undefined ? parseInt(freeRatioBuy, 10) : undefined),
        freeRatioGet: isRaw ? 0 : (freeRatioGet !== undefined ? parseInt(freeRatioGet, 10) : undefined),
        isRawMaterial: isRaw,
        isReturnableBottle: isReturnableBottle !== undefined ? Boolean(isReturnableBottle) : undefined,
        bottlesPerUnit: bottlesPerUnit !== undefined ? Math.max(1, parseInt(bottlesPerUnit, 10)) : undefined,
        bottleDepositFee: bottleDepositFee !== undefined && bottleDepositFee !== '' ? parseFloat(bottleDepositFee) : undefined,
        supplierId: supplierId !== undefined ? (supplierId || null) : undefined
      },
      include: {
        supplier: true,
        priceTiers: {
          orderBy: { minQty: 'desc' }
        }
      }
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Bulk import products from CSV
app.post('/api/products/bulk-import', async (req: Request, res: Response) => {
  try {
    const { products, stockMode = 'OVERWRITE' } = req.body;
    if (!Array.isArray(products) || products.length === 0) {
      return res.status(400).json({ error: 'Products array is required and cannot be empty.' });
    }

    let createdCount = 0;
    let updatedCount = 0;
    const errors: string[] = [];

    await prisma.$transaction(async (tx) => {
      for (let i = 0; i < products.length; i++) {
        const item = products[i];
        const rowNum = i + 1;
        const sku = String(item.sku || '').trim().toUpperCase();
        const name = String(item.name || '').trim();

        if (!sku) {
          errors.push(`Row ${rowNum}: SKU is missing.`);
          continue;
        }
        if (!name) {
          errors.push(`Row ${rowNum} (${sku}): Name is missing.`);
          continue;
        }

        const barcode = item.barcode ? String(item.barcode).trim() : null;
        const category = String(item.category || 'General').trim();
        const unit = String(item.unit || 'Unit').trim();
        const costPrice = parseFloat(item.costPrice || 0) || 0;
        const unitPrice = parseFloat(item.unitPrice || 0) || 0;
        const currentStock = parseInt(item.currentStock || 0, 10) || 0;
        const freeStock = parseInt(item.freeStock || 0, 10) || 0;
        if (costPrice < 0 || unitPrice < 0 || currentStock < 0 || freeStock < 0) {
          errors.push(`Row ${rowNum} (${sku}): prices and stock cannot be negative.`);
          continue;
        }
        const minStockAlert = parseInt(item.minStockAlert || 10, 10) || 10;
        const freeRatioBuy = parseInt(item.freeRatioBuy || 0, 10) || 0;
        const freeRatioGet = parseInt(item.freeRatioGet || 0, 10) || 0;
        const isRawMaterial = Boolean(item.isRawMaterial);

        let parsedTiers: Array<{ minQty: number; unitPrice: number }> = [];
        if (Array.isArray(item.priceTiers)) {
          parsedTiers = item.priceTiers
            .map((t: any) => ({ minQty: parseInt(t.minQty, 10), unitPrice: parseFloat(t.unitPrice) }))
            .filter((t: any) => t.minQty > 1 && t.unitPrice > 0);
        } else if (typeof item.priceTiers === 'string' && item.priceTiers.trim()) {
          const tokens = item.priceTiers.split(/[|,;]+/).map((s: string) => s.trim()).filter(Boolean);
          for (const token of tokens) {
            const parts = token.split(/[:=\->]+/).map((s: string) => s.trim());
            if (parts.length >= 2) {
              const minQ = parseInt(parts[0], 10);
              const uP = parseFloat(parts[1]);
              if (minQ > 1 && uP > 0) {
                parsedTiers.push({ minQty: minQ, unitPrice: uP });
              }
            }
          }
        }

        const existing = await tx.product.findUnique({
          where: { sku }
        });

        if (existing) {
          let newCurrentStock = existing.currentStock;
          let newFreeStock = existing.freeStock;

          if (stockMode === 'INCREMENT') {
            newCurrentStock = existing.currentStock + currentStock;
            newFreeStock = existing.freeStock + freeStock;
          } else {
            // OVERWRITE: set to specified stock in CSV
            newCurrentStock = currentStock;
            newFreeStock = freeStock;
          }

          const stockDiff = newCurrentStock - existing.currentStock;
          const freeDiff = newFreeStock - existing.freeStock;

          await tx.product.update({
            where: { id: existing.id },
            data: {
              name,
              barcode: barcode !== null ? barcode : existing.barcode,
              category: category || existing.category,
              unit: unit || existing.unit,
              costPrice: costPrice > 0 ? costPrice : existing.costPrice,
              unitPrice: unitPrice > 0 ? unitPrice : existing.unitPrice,
              currentStock: newCurrentStock,
              freeStock: newFreeStock,
              minStockAlert,
              freeRatioBuy,
              freeRatioGet,
              isRawMaterial
            }
          });

          if (parsedTiers.length > 0) {
            await tx.productPriceTier.deleteMany({ where: { productId: existing.id } });
            await tx.productPriceTier.createMany({
              data: parsedTiers.map(t => ({ productId: existing.id, minQty: t.minQty, unitPrice: t.unitPrice }))
            });
          }

          if (stockDiff !== 0) {
            await tx.stockMovement.create({
              data: {
                productId: existing.id,
                type: stockDiff > 0 ? 'INBOUND' : 'ADJUSTMENT',
                quantity: stockDiff,
                isFreeIssue: false,
                notes: `Bulk CSV Import (${stockMode}): ${stockDiff > 0 ? '+' : ''}${stockDiff} units`
              }
            });
          }

          if (freeDiff !== 0) {
            await tx.stockMovement.create({
              data: {
                productId: existing.id,
                type: freeDiff > 0 ? 'INBOUND' : 'ADJUSTMENT',
                quantity: freeDiff,
                isFreeIssue: true,
                notes: `Bulk CSV Import Free Issue (${stockMode}): ${freeDiff > 0 ? '+' : ''}${freeDiff} units`
              }
            });
          }

          updatedCount++;
        } else {
          // Create new product
          const created = await tx.product.create({
            data: {
              sku,
              barcode,
              name,
              category,
              unit,
              costPrice,
              unitPrice,
              currentStock,
              freeStock,
              minStockAlert,
              freeRatioBuy,
              freeRatioGet,
              isRawMaterial
            }
          });

          if (parsedTiers.length > 0) {
            await tx.productPriceTier.createMany({
              data: parsedTiers.map(t => ({ productId: created.id, minQty: t.minQty, unitPrice: t.unitPrice }))
            });
          }

          if (currentStock > 0) {
            await tx.stockMovement.create({
              data: {
                productId: created.id,
                type: 'INBOUND',
                quantity: currentStock,
                isFreeIssue: false,
                notes: 'Initial Bulk CSV Import Stock'
              }
            });
          }

          if (freeStock > 0) {
            await tx.stockMovement.create({
              data: {
                productId: created.id,
                type: 'INBOUND',
                quantity: freeStock,
                isFreeIssue: true,
                notes: 'Initial Bulk CSV Import Free Stock'
              }
            });
          }

          createdCount++;
        }
      }
    });

    res.json({
      success: true,
      created: createdCount,
      updated: updatedCount,
      errors,
      message: `Successfully processed ${createdCount + updatedCount} products (${createdCount} added, ${updatedCount} updated).`
    });
  } catch (error: any) {
    console.error('Bulk product import error:', error);
    res.status(400).json({ error: error.message || 'Failed to process bulk product import.' });
  }
});

// Inbound Stock / Adjustment (Supplier Bulk Inward / Physical Count)
const PRODUCT_NUMBER_LABELS: Record<string, string> = {
  unitPrice: 'Selling price', costPrice: 'Cost price', currentStock: 'Opening stock', freeStock: 'Free issue stock',
  bottleDepositFee: 'Bottle deposit', minStockAlert: 'Low stock alert level'
};
/** Prices and stock counts on a product can never be negative or non-numbers. */
function productNumberError(body: any, fields: string[]): string | null {
  for (const f of fields) {
    const v = body?.[f];
    if (v === undefined || v === null || v === '') continue;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) return `${PRODUCT_NUMBER_LABELS[f] || f} must be 0 or more.`;
  }
  return null;
}

app.post('/api/products/:id/stock-adjust', async (req: Request, res: Response) => {
  const { id } = req.params;
  const { quantity, type, notes, referenceId, isFreeIssue } = req.body;
  const isFree = Boolean(isFreeIssue);

  try {
    const parsedQty = parseInt(quantity, 10);
    if (isNaN(parsedQty) || parsedQty === 0) {
      return res.status(400).json({ error: 'Valid non-zero quantity is required.' });
    }
    // Receiving stock always adds; taking stock away is an adjustment, not a negative receipt.
    if ((type || 'INBOUND') === 'INBOUND' && parsedQty < 0) {
      return res.status(400).json({ error: 'Received quantity must be above 0. Use Adjust to reduce stock.' });
    }

    const updatedProduct = await prisma.$transaction(async (tx) => {
      const product = await tx.product.update({
        where: { id },
        data: isFree
          ? { freeStock: { increment: parsedQty } }
          : { currentStock: { increment: parsedQty } }
      });

      if (isFree && product.freeStock < 0) {
        throw new Error('Adjustment would result in negative free issue inventory.');
      } else if (!isFree && product.currentStock < 0) {
        throw new Error('Adjustment would result in negative warehouse inventory.');
      }

      await tx.stockMovement.create({
        data: {
          productId: id,
          type: type || 'INBOUND',
          quantity: parsedQty,
          isFreeIssue: isFree,
          referenceId: referenceId?.trim() || null,
          notes: notes?.trim() || (isFree ? 'Free issue stock adjustment (Cost: Rs. 0.00)' : null)
        }
      });

      return product;
    });

    res.json(updatedProduct);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Delete product
app.delete('/api/products/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const existing = await prisma.product.findUnique({ where: { id } });
    if (!existing) {
      return res.json({ message: 'Product already removed or does not exist.' });
    }

    const orderItemsCount = await prisma.orderItem.count({ where: { productId: id } });
    if (orderItemsCount > 0) {
      return res.status(400).json({ error: 'Cannot delete product with existing order history.' });
    }

    await prisma.product.delete({ where: { id } });
    res.json({ message: 'Product deleted successfully.' });
  } catch (error: any) {
    if (error.code === 'P2025') {
      return res.json({ message: 'Product already removed or does not exist.' });
    }
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// 1.5. SUPPLIERS & PROCUREMENT (WAREHOUSE INBOUND STOCK)
// ========================================================

// List all suppliers
app.get('/api/suppliers', async (req: Request, res: Response) => {
  try {
    const { search } = req.query;
    const where: any = {};
    if (search && typeof search === 'string') {
      where.OR = [
        { name: { contains: search } },
        { code: { contains: search } },
        { contactPerson: { contains: search } },
        { phone: { contains: search } }
      ];
    }

    const suppliers = await prisma.supplier.findMany({
      where,
      include: {
        _count: {
          select: { products: true, purchaseOrders: true }
        }
      },
      orderBy: { name: 'asc' }
    });
    res.json(suppliers);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Get single supplier with products & past purchase orders
app.get('/api/suppliers/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const supplier = await prisma.supplier.findUniqueOrThrow({
      where: { id },
      include: {
        products: true,
        purchaseOrders: {
          include: {
            items: { include: { product: true } }
          },
          orderBy: { date: 'desc' },
          take: 25
        }
      }
    });
    res.json(supplier);
  } catch (error: any) {
    res.status(404).json({ error: 'Supplier not found.' });
  }
});

// Create supplier
app.post('/api/suppliers', async (req: Request, res: Response) => {
  try {
    const { code, name, contactPerson, phone, email, address, city, paymentTerms } = req.body;
    if (!name || !phone) {
      return res.status(400).json({ error: 'Supplier name and contact phone are required.' });
    }

    let supplierCode = code?.trim()?.toUpperCase();
    if (!supplierCode) {
      supplierCode = await nextSequence(prisma.supplier, 'code', 'SUP-', 3);
    }

    const supplier = await prisma.supplier.create({
      data: {
        code: supplierCode,
        name: name.trim(),
        contactPerson: contactPerson?.trim() || null,
        phone: phone.trim(),
        email: email?.trim() || null,
        address: address?.trim() || null,
        city: city?.trim() || 'Colombo',
        paymentTerms: paymentTerms?.trim() || 'NET 30',
        outstandingBalance: 0.0
      }
    });

    res.json(supplier);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Update supplier
app.put('/api/suppliers/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { name, contactPerson, phone, email, address, city, paymentTerms } = req.body;

    const updated = await prisma.supplier.update({
      where: { id },
      data: {
        name: name?.trim(),
        contactPerson: contactPerson?.trim() || null,
        phone: phone?.trim(),
        email: email?.trim() || null,
        address: address?.trim() || null,
        city: city?.trim(),
        paymentTerms: paymentTerms?.trim()
      }
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Record supplier payment (settles outstanding balance owed)
app.post('/api/suppliers/:id/payments', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { amount, paymentMethod, reference, notes, paidAt } = req.body;
    const payAmount = parseFloat(amount);

    if (isNaN(payAmount) || payAmount <= 0) {
      return res.status(400).json({ error: 'Valid positive payment amount required.' });
    }

    const supplier = await prisma.supplier.findUniqueOrThrow({ where: { id } });

    const result = await retryOnNumberConflict(() => prisma.$transaction(async (tx) => {
      // Never pay more than is owed: checked and deducted in one step
      const claim = await tx.supplier.updateMany({
        where: { id, outstandingBalance: { gte: payAmount - 0.005 } },
        data: { outstandingBalance: { decrement: payAmount } }
      });
      if (claim.count === 0) {
        const current = await tx.supplier.findUnique({ where: { id }, select: { outstandingBalance: true } });
        const owed = Math.max(0, current?.outstandingBalance || 0);
        throw new PaymentRejectedError(
          `${supplier.name} is only owed Rs. ${owed.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}. ` +
          `A payment of Rs. ${payAmount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} is more than that.`
        );
      }

      const paymentNumber = await nextSequence(tx.supplierPayment, 'paymentNumber', `SPAY-${slDateCompact()}-`, 4);
      const payment = await tx.supplierPayment.create({
        data: {
          paymentNumber,
          supplierId: id,
          amount: payAmount,
          paymentMethod: typeof paymentMethod === 'string' && paymentMethod.trim() ? paymentMethod.trim().toUpperCase() : 'CASH',
          reference: typeof reference === 'string' && reference.trim() ? reference.trim() : null,
          notes: typeof notes === 'string' && notes.trim() ? notes.trim() : null,
          paidAt: paidAt && !isNaN(new Date(paidAt).getTime()) ? new Date(paidAt) : new Date()
        }
      });

      // Clear the oldest unpaid goods-received notes first
      let remaining = payAmount;
      const openGrns = await tx.purchaseOrder.findMany({
        where: { supplierId: id, paymentStatus: { in: ['UNPAID', 'PARTIAL'] }, status: { not: 'CANCELLED' } },
        orderBy: { date: 'asc' }
      });
      for (const grn of openGrns) {
        if (remaining <= 0.005) break;
        const due = Math.max(0, grn.totalAmount - (grn.paidAmount || 0));
        if (due <= 0) continue;
        const apply = Math.min(due, remaining);
        const newPaid = (grn.paidAmount || 0) + apply;
        await tx.purchaseOrder.update({
          where: { id: grn.id },
          data: {
            paidAmount: newPaid,
            paymentStatus: newPaid >= grn.totalAmount - 0.005 ? 'PAID' : 'PARTIAL'
          }
        });
        remaining -= apply;
      }

      const updatedSupplier = await tx.supplier.findUniqueOrThrow({ where: { id } });
      return { payment, supplier: updatedSupplier };
    }));

    res.json({
      message: `Payment ${result.payment.paymentNumber} of ${payAmount} recorded for ${supplier.name}.`,
      supplier: result.supplier,
      payment: result.payment
    });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Payment history for a supplier
app.get('/api/suppliers/:id/payments', async (req: Request, res: Response) => {
  try {
    const payments = await prisma.supplierPayment.findMany({
      where: { supplierId: req.params.id },
      orderBy: { paidAt: 'desc' }
    });
    res.json(payments);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Delete supplier
app.delete('/api/suppliers/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const existing = await prisma.supplier.findUnique({ where: { id } });
    if (!existing) {
      return res.json({ message: 'Supplier already removed or does not exist.' });
    }

    const poCount = await prisma.purchaseOrder.count({ where: { supplierId: id } });
    if (poCount > 0) {
      return res.status(400).json({ error: 'Cannot delete supplier with linked purchase orders.' });
    }

    // Unlink any products referencing this supplier before deletion
    await prisma.product.updateMany({
      where: { supplierId: id },
      data: { supplierId: null }
    });

    await prisma.supplier.delete({ where: { id } });
    res.json({ message: 'Supplier deleted successfully.' });
  } catch (error: any) {
    if (error.code === 'P2025') {
      return res.json({ message: 'Supplier already removed or does not exist.' });
    }
    res.status(400).json({ error: error.message });
  }
});

// List Inbound Goods Receipts / Purchase Orders
app.get('/api/purchase-orders', async (req: Request, res: Response) => {
  try {
    const { supplierId, from, to } = req.query;
    const where: any = {};

    if (supplierId && typeof supplierId === 'string' && supplierId !== 'ALL') {
      where.supplierId = supplierId;
    }
    if (from || to) {
      where.date = {
        gte: from ? new Date(from as string) : undefined,
        lte: to ? new Date(to as string) : undefined
      };
    }

    const orders = await prisma.purchaseOrder.findMany({
      where,
      include: {
        supplier: true,
        items: {
          include: { product: true }
        }
      },
      orderBy: { date: 'desc' }
    });

    res.json(orders);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Create Inbound Goods Received Note (GRN) - DIRECTLY WIRED WITH WAREHOUSE STOCK
app.post('/api/purchase-orders', async (req: Request, res: Response) => {
  try {
    const {
      supplierId,
      supplierInvoiceNumber,
      date,
      paymentStatus,
      paymentMethod,
      paidAmount,
      notes,
      items
    } = req.body;

    if (!supplierId || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Supplier and at least one received item are required.' });
    }

    const result = await prisma.$transaction(async (tx) => {
      const supplier = await tx.supplier.findUniqueOrThrow({ where: { id: supplierId } });

      let subtotal = 0;
      const validItems = [];

      for (const item of items) {
        const qty = Math.max(0, parseInt(item.quantity, 10) || 0);
        const freeQty = Math.max(0, parseInt(item.freeQuantity, 10) || 0);
        const cost = parseFloat(item.costPrice);

        if (qty <= 0 && freeQty <= 0) continue;
        if (isNaN(cost) || cost < 0) continue;

        // Line total strictly charges for purchased units. Free issue units have Cost = Rs. 0.00
        const lineTotal = qty * cost;
        subtotal += lineTotal;

        validItems.push({
          productId: item.productId,
          quantity: qty,
          freeQuantity: freeQty,
          costPrice: cost,
          lineTotal
        });
      }

      if (validItems.length === 0) {
        throw new Error('Please specify valid product quantities and unit costs.');
      }

      const totalAmount = subtotal;
      // Paid now: between 0 and the GRN total. The status always follows the amount.
      const requestedPaid = parseFloat(paidAmount !== undefined && paidAmount !== '' ? paidAmount : (paymentStatus === 'PAID' ? totalAmount : 0)) || 0;
      const actualPaid = Math.min(totalAmount, Math.max(0, requestedPaid));
      const actualPaymentStatus = actualPaid >= totalAmount - 0.005 ? 'PAID' : actualPaid > 0 ? 'PARTIAL' : 'UNPAID';

      // Auto-generate PO / GRN number
      const dateStr = slDateCompact();
      const orderNumber = await nextSequence(tx.purchaseOrder, 'orderNumber', `GRN-${dateStr}-`, 4);

      // 1. Create Purchase Order / GRN
      const createdPO = await tx.purchaseOrder.create({
        data: {
          orderNumber,
          supplierInvoiceNumber: supplierInvoiceNumber?.trim() || null,
          supplierId,
          status: 'RECEIVED',
          paymentStatus: actualPaymentStatus,
          paymentMethod: paymentMethod || 'BANK_TRANSFER',
          date: date ? new Date(date) : new Date(),
          subtotal,
          taxAmount: 0.0,
          totalAmount,
          paidAmount: actualPaid,
          notes: notes?.trim() || null,
          receivedAt: new Date(),
          items: {
            create: validItems
          }
        },
        include: {
          supplier: true,
          items: { include: { product: true } }
        }
      });

      // 2. WIRE WITH WAREHOUSE STOCK FOR EACH ITEM:
      for (const item of validItems) {
        // Increment warehouse central paid stock & free issue stock, update cost price
        await tx.product.update({
          where: { id: item.productId },
          data: {
            currentStock: { increment: item.quantity },
            freeStock: { increment: item.freeQuantity },
            costPrice: item.costPrice,
            supplierId: supplier.id
          }
        });

        // Record Inbound Regular Stock Movement
        if (item.quantity > 0) {
          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              type: 'INBOUND',
              quantity: item.quantity,
              isFreeIssue: false,
              referenceId: createdPO.orderNumber,
              notes: `Inbound GRN from ${supplier.name}${supplierInvoiceNumber ? ` (Inv #${supplierInvoiceNumber})` : ''}`
            }
          });
        }

        // Record Inbound Free Issue Movement (Cost: Rs. 0.00)
        if (item.freeQuantity > 0) {
          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              type: 'INBOUND',
              quantity: item.freeQuantity,
              isFreeIssue: true,
              referenceId: createdPO.orderNumber,
              notes: `Supplier promotional free issue from ${supplier.name} (Cost: Rs. 0.00)`
            }
          });
        }
      }

      // 3. If unpaid balance, update supplier outstanding payable balance
      const unpaidBalance = totalAmount - actualPaid;
      if (unpaidBalance > 0) {
        await tx.supplier.update({
          where: { id: supplier.id },
          data: {
            outstandingBalance: { increment: unpaidBalance }
          }
        });
      }

      return createdPO;
    });

    res.json(result);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Cancel a goods received note entered by mistake (admin only): takes its stock back out of the
// warehouse and removes it from what we owe the supplier. Anything already paid on it stays as a
// credit with the supplier (their balance goes below zero). The GRN is kept, marked CANCELLED.
app.post('/api/purchase-orders/:id/cancel', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';

    const result = await prisma.$transaction(async (tx) => {
      const grn = await tx.purchaseOrder.findUniqueOrThrow({
        where: { id },
        include: { items: { include: { product: true } }, supplier: true }
      });

      const claim = await tx.purchaseOrder.updateMany({
        where: { id, status: { not: 'CANCELLED' } },
        data: { status: 'CANCELLED' }
      });
      if (claim.count === 0) {
        throw new Error(`${grn.orderNumber} is already cancelled.`);
      }

      for (const item of grn.items) {
        const product = item.product;
        if (item.quantity > 0 && product.currentStock < item.quantity) {
          throw new Error(
            `Cannot cancel ${grn.orderNumber}: only ${product.currentStock} of "${product.name}" is left in the warehouse, ` +
            `but this GRN added ${item.quantity}. Some has already been sold or loaded. Use a stock adjustment instead.`
          );
        }
        if ((item.freeQuantity || 0) > 0 && (product.freeStock || 0) < item.freeQuantity) {
          throw new Error(
            `Cannot cancel ${grn.orderNumber}: only ${product.freeStock || 0} free issue "${product.name}" is left, ` +
            `but this GRN added ${item.freeQuantity}. Use a stock adjustment instead.`
          );
        }
        await tx.product.update({
          where: { id: item.productId },
          data: {
            currentStock: item.quantity > 0 ? { decrement: item.quantity } : undefined,
            freeStock: (item.freeQuantity || 0) > 0 ? { decrement: item.freeQuantity } : undefined
          }
        });
        if (item.quantity + (item.freeQuantity || 0) > 0) {
          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              type: 'ADJUSTMENT',
              quantity: -(item.quantity + (item.freeQuantity || 0)),
              referenceId: grn.orderNumber,
              notes: `GRN ${grn.orderNumber} cancelled${reason ? `: ${reason}` : ''}`
            }
          });
        }
      }

      // We no longer owe the GRN total. What was paid on it becomes credit with the supplier.
      await tx.supplier.update({
        where: { id: grn.supplierId },
        data: { outstandingBalance: { decrement: grn.totalAmount } }
      });

      return tx.purchaseOrder.update({
        where: { id },
        data: { notes: [grn.notes, `Cancelled${reason ? `: ${reason}` : ''}`].filter(Boolean).join(' | ') },
        include: { supplier: true, items: { include: { product: true } } }
      });
    });

    res.json(result);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// 2. ROUTES & FLEET (3 LORRIES ON 3 ROUTES)
// ========================================================

// List routes
app.get('/api/routes', async (_req: Request, res: Response) => {
  try {
    const routes = await prisma.route.findMany({
      include: {
        lorries: true,
        _count: { select: { customers: true, orders: true } }
      },
      orderBy: { code: 'asc' }
    });
    res.json(routes);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Create/Update Route
app.post('/api/routes', async (req: Request, res: Response) => {
  try {
    const { code, name, description } = req.body;
    if (!code || !name) {
      return res.status(400).json({ error: 'Route code and name are required.' });
    }

    const route = await prisma.route.upsert({
      where: { code: code.trim().toUpperCase() },
      update: { name: name.trim(), description: description?.trim() },
      create: {
        code: code.trim().toUpperCase(),
        name: name.trim(),
        description: description?.trim()
      }
    });
    res.json(route);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// HAVERSINE DISTANCE HELPER (Kilometers)
// ========================================================
function calculateDistanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371; // Earth's mean radius in km
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
    Math.cos((lat2 * Math.PI) / 180) *
    Math.sin(dLon / 2) *
    Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

// --------------------------------------------------------
// 2.1 AI / HEURISTIC ROUTE OPTIMIZER & SEQUENCER (TSP)
// --------------------------------------------------------
app.get('/api/routes/:id/optimized', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { lorryId, currentLatitude, currentLongitude } = req.query;

    const route = await prisma.route.findUnique({
      where: { id },
      include: {
        customers: true,
        lorries: true
      }
    });

    if (!route) {
      return res.status(404).json({ error: 'Route not found.' });
    }

    // Default depot Katugastota Suriya Sri Holdings
    const DEPOT_COORDS = { lat: 7.3340, lng: 80.6258, name: 'Suriya Sri Holdings Katugastota Depot' };

    let startLat = DEPOT_COORDS.lat;
    let startLng = DEPOT_COORDS.lng;

    if (currentLatitude && currentLongitude) {
      const pLat = parseFloat(currentLatitude as string);
      const pLng = parseFloat(currentLongitude as string);
      if (!isNaN(pLat) && !isNaN(pLng)) {
        startLat = pLat;
        startLng = pLng;
      }
    } else if (lorryId) {
      const lorry = await prisma.lorry.findUnique({ where: { id: lorryId as string } });
      if (lorry && lorry.currentLatitude != null && lorry.currentLongitude != null) {
        startLat = lorry.currentLatitude;
        startLng = lorry.currentLongitude;
      }
    }

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const customerIds = route.customers.map(c => c.id);

    const [todayVisits, todayOrders, allCustomerOrders] = await Promise.all([
      prisma.customerVisit.findMany({
        where: {
          customerId: { in: customerIds },
          date: { gte: todayStart }
        }
      }),
      prisma.order.findMany({
        where: {
          customerId: { in: customerIds },
          createdAt: { gte: todayStart },
          status: { not: 'CANCELLED' }
        }
      }),
      prisma.order.findMany({
        where: {
          customerId: { in: customerIds },
          status: { not: 'CANCELLED' }
        },
        select: {
          id: true,
          customerId: true,
          status: true,
          paymentStatus: true,
          paymentMethod: true,
          netTotal: true,
          paidAmount: true,
          balanceAmount: true,
          createdAt: true,
          allocations: { select: { createdAt: true } }
        }
      })
    ]);

    const ordersByCust = new Map<string, any[]>();
    for (const ord of allCustomerOrders) {
      let list = ordersByCust.get(ord.customerId);
      if (!list) {
        list = [];
        ordersByCust.set(ord.customerId, list);
      }
      list.push(ord);
    }

    const currentSettings = getSettings();
    const enrichedRouteCustomers = route.customers.map(c => ({
      ...c,
      creditRisk: computeCustomerCreditRisk(c, ordersByCust.get(c.id) || [], currentSettings)
    }));

    const visitedMap = new Map<string, any>();
    todayVisits.forEach(v => visitedMap.set(v.customerId, v));

    const orderMap = new Map<string, number>();
    todayOrders.forEach(o => {
      orderMap.set(o.customerId, (orderMap.get(o.customerId) || 0) + o.netTotal);
    });

    // Separate mapped and unmapped customers
    const validCustomers = enrichedRouteCustomers.filter(c => c.latitude != null && c.longitude != null);
    const unmappedCustomers = enrichedRouteCustomers.filter(c => c.latitude == null || c.longitude == null);

    // Calculate baseline unoptimized distance (original order in database)
    let unoptimizedDistanceKm = 0;
    if (validCustomers.length > 0) {
      let prevLat = startLat;
      let prevLng = startLng;
      for (const c of validCustomers) {
        unoptimizedDistanceKm += calculateDistanceKm(prevLat, prevLng, c.latitude!, c.longitude!);
        prevLat = c.latitude!;
        prevLng = c.longitude!;
      }
    }

    // TSP Optimization: Nearest Neighbor + 2-Opt refinement
    let orderedCustomers: typeof validCustomers = [];
    if (validCustomers.length <= 2) {
      orderedCustomers = [...validCustomers];
    } else {
      // 1. Nearest Neighbor heuristic
      const remaining = [...validCustomers];
      let curLat = startLat;
      let curLng = startLng;

      while (remaining.length > 0) {
        let nearestIdx = 0;
        let nearestDist = Infinity;
        for (let i = 0; i < remaining.length; i++) {
          const d = calculateDistanceKm(curLat, curLng, remaining[i].latitude!, remaining[i].longitude!);
          if (d < nearestDist) {
            nearestDist = d;
            nearestIdx = i;
          }
        }
        const [nextStop] = remaining.splice(nearestIdx, 1);
        orderedCustomers.push(nextStop);
        curLat = nextStop.latitude!;
        curLng = nextStop.longitude!;
      }

      // 2. 2-Opt local search improvement
      let improved = true;
      let iterations = 0;
      const maxIter = 50;

      while (improved && iterations < maxIter) {
        improved = false;
        iterations++;
        for (let i = 0; i < orderedCustomers.length - 1; i++) {
          for (let k = i + 1; k < orderedCustomers.length; k++) {
            const p1 = i === 0 ? { lat: startLat, lng: startLng } : { lat: orderedCustomers[i - 1].latitude!, lng: orderedCustomers[i - 1].longitude! };
            const p2 = { lat: orderedCustomers[i].latitude!, lng: orderedCustomers[i].longitude! };
            const p3 = { lat: orderedCustomers[k].latitude!, lng: orderedCustomers[k].longitude! };
            const p4 = k + 1 < orderedCustomers.length ? { lat: orderedCustomers[k + 1].latitude!, lng: orderedCustomers[k + 1].longitude! } : null;

            const currentD = calculateDistanceKm(p1.lat, p1.lng, p2.lat, p2.lng) + (p4 ? calculateDistanceKm(p3.lat, p3.lng, p4.lat, p4.lng) : 0);
            const newD = calculateDistanceKm(p1.lat, p1.lng, p3.lat, p3.lng) + (p4 ? calculateDistanceKm(p2.lat, p2.lng, p4.lat, p4.lng) : 0);

            if (newD < currentD - 0.01) {
              // 2-opt swap
              const reversed = orderedCustomers.slice(i, k + 1).reverse();
              orderedCustomers.splice(i, reversed.length, ...reversed);
              improved = true;
              break;
            }
          }
          if (improved) break;
        }
      }
    }

    // Append unmapped customers at the end
    const allStops = [...orderedCustomers, ...unmappedCustomers];

    let runningDistKm = 0;
    let prevStopLat = startLat;
    let prevStopLng = startLng;
    let foundNext = false;

    const stops = allStops.map((cust, idx) => {
      const hasCoords = cust.latitude != null && cust.longitude != null;
      const legDist = hasCoords ? calculateDistanceKm(prevStopLat, prevStopLng, cust.latitude!, cust.longitude!) : 0;
      if (hasCoords) {
        runningDistKm += legDist;
        prevStopLat = cust.latitude!;
        prevStopLng = cust.longitude!;
      }

      const distFromCurrent = hasCoords ? calculateDistanceKm(startLat, startLng, cust.latitude!, cust.longitude!) : 999;
      const isWithinGeofence = distFromCurrent <= 0.075; // 75 meters

      const visit = visitedMap.get(cust.id) || null;
      const orderTotal = orderMap.get(cust.id) || 0;
      const isVisited = !!visit || orderTotal > 0;

      let status: 'VISITED' | 'NEXT' | 'PENDING' = 'PENDING';
      if (isVisited) {
        status = 'VISITED';
      } else if (!foundNext) {
        status = 'NEXT';
        foundNext = true;
      }

      // Est drive time: 30 km/h average + 10 mins service time
      const estDriveTimeMins = Math.round((legDist / 30) * 60);

      return {
        sequence: idx + 1,
        customer: cust,
        distanceFromPrevKm: parseFloat(legDist.toFixed(2)),
        estimatedDriveTimeMinutes: estDriveTimeMins,
        status,
        isWithinGeofence,
        distanceFromCurrentKm: parseFloat(distFromCurrent.toFixed(2)),
        todayVisit: visit,
        todayOrderTotal: orderTotal
      };
    });

    const optimizedDist = parseFloat(runningDistKm.toFixed(2));
    const unoptDist = parseFloat(unoptimizedDistanceKm.toFixed(2));
    const savedDist = Math.max(0, parseFloat((unoptDist - optimizedDist).toFixed(2)));
    const savedPct = unoptDist > 0 ? Math.round((savedDist / unoptDist) * 100) : 0;

    const nextStop = stops.find(s => s.status === 'NEXT') || null;
    const visitedCount = stops.filter(s => s.status === 'VISITED').length;

    return res.json({
      routeId: route.id,
      routeCode: route.code,
      routeName: route.name,
      totalDistanceKm: optimizedDist,
      totalEstimatedTimeMinutes: Math.round((optimizedDist / 30) * 60) + stops.length * 10,
      unoptimizedDistanceKm: unoptDist,
      savedDistanceKm: savedDist,
      savedPercentage: savedPct,
      stops,
      nextStop,
      visitedCount,
      totalCount: stops.length
    });
  } catch (error: any) {
    console.error('[API Route Optimize] Error:', error);
    return res.status(500).json({ error: error.message });
  }
});

// --------------------------------------------------------
// 2.2 GEOFENCE CHECK-IN (ANTI-FRAUD VISIT VERIFICATION)
// --------------------------------------------------------
app.post('/api/routes/geofence-checkin', async (req: Request, res: Response) => {
  try {
    const { customerId, lorryId, currentLatitude, currentLongitude, userId, notes, forceManual } = req.body;
    if (!customerId) {
      return res.status(400).json({ error: 'Customer ID is required.' });
    }

    const customer = await prisma.customer.findUnique({
      where: { id: customerId }
    });
    if (!customer) {
      return res.status(404).json({ error: 'Customer not found.' });
    }

    const now = new Date();
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    let distanceMeters: number | null = null;
    let isWithinGeofence = false;

    if (currentLatitude != null && currentLongitude != null && customer.latitude != null && customer.longitude != null) {
      const distKm = calculateDistanceKm(
        parseFloat(currentLatitude),
        parseFloat(currentLongitude),
        customer.latitude,
        customer.longitude
      );
      distanceMeters = Math.round(distKm * 1000);
      isWithinGeofence = distanceMeters <= 75;
    }

    const status = isWithinGeofence ? 'VERIFIED' : forceManual ? 'MANUAL' : 'OUT_OF_RANGE';

    if (!isWithinGeofence && !forceManual) {
      return res.status(400).json({
        success: false,
        verified: false,
        distanceMeters,
        message: `Lorry is ${distanceMeters ?? 'unknown'}m away from ${customer.name}. You must be within 75m to auto-verify, or confirm manual visit.`
      });
    }

    let visit = await prisma.customerVisit.findFirst({
      where: {
        customerId,
        lorryId: lorryId || undefined,
        date: { gte: todayStart }
      }
    });

    if (!visit) {
      visit = await prisma.customerVisit.create({
        data: {
          customerId,
          lorryId: lorryId || '',
          userId: userId || null,
          date: now,
          checkInTime: now,
          distanceMeters,
          status: status === 'OUT_OF_RANGE' ? 'MANUAL' : status,
          notes: notes || (isWithinGeofence ? `Geofence verified (${distanceMeters}m)` : `Manual visit logged (${distanceMeters}m away)`)
        }
      });
    } else {
      const durationMins = Math.max(1, Math.round((now.getTime() - new Date(visit.checkInTime).getTime()) / 60000));
      visit = await prisma.customerVisit.update({
        where: { id: visit.id },
        data: {
          checkOutTime: now,
          durationMinutes: durationMins,
          distanceMeters: distanceMeters ?? visit.distanceMeters,
          status: isWithinGeofence ? 'VERIFIED' : visit.status,
          notes: notes || visit.notes
        }
      });
    }

    return res.json({
      success: true,
      verified: isWithinGeofence,
      distanceMeters,
      visit
    });
  } catch (error: any) {
    console.error('[API Checkin] Error:', error);
    return res.status(500).json({ error: error.message });
  }
});

// --------------------------------------------------------
// 2.3 LORRY ROUTE STATUS & SKIPPED SHOPS AUDIT
// --------------------------------------------------------
app.get('/api/lorries/:id/route-status', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const lorry = await prisma.lorry.findUnique({
      where: { id },
      include: { route: true }
    });

    if (!lorry) {
      return res.status(404).json({ error: 'Lorry not found.' });
    }

    if (!lorry.routeId) {
      return res.json({
        lorryId: id,
        vehicleNumber: lorry.vehicleNumber,
        driverName: lorry.driverName,
        route: null,
        totalCustomers: 0,
        visitedCount: 0,
        unvisitedCount: 0,
        isComplete: true,
        visitedCustomers: [],
        unvisitedCustomers: []
      });
    }

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const customers = await prisma.customer.findMany({
      where: { routeId: lorry.routeId },
      orderBy: { name: 'asc' }
    });

    const visits = await prisma.customerVisit.findMany({
      where: {
        lorryId: id,
        date: { gte: todayStart }
      }
    });

    const orders = await prisma.order.findMany({
      where: {
        lorryId: id,
        createdAt: { gte: todayStart },
        status: { not: 'CANCELLED' }
      }
    });

    const visitedCustomerIds = new Set([
      ...visits.map(v => v.customerId),
      ...orders.map(o => o.customerId)
    ]);

    const visitedList: any[] = [];
    const unvisitedList: any[] = [];

    customers.forEach(cust => {
      const isVisited = visitedCustomerIds.has(cust.id);
      const custVisit = visits.find(v => v.customerId === cust.id);
      const custOrder = orders.find(o => o.customerId === cust.id);

      const item = {
        id: cust.id,
        name: cust.name,
        companyName: cust.companyName,
        phone: cust.phone,
        deliveryAddress: cust.deliveryAddress,
        city: cust.city,
        latitude: cust.latitude,
        longitude: cust.longitude,
        outstandingBalance: cust.outstandingBalance,
        isVisited,
        visitTime: custVisit?.checkInTime ? custVisit.checkInTime.toISOString() : null,
        durationMinutes: custVisit?.durationMinutes ?? null,
        visitStatus: custVisit?.status || (custOrder ? 'VERIFIED' : 'PENDING'),
        orderPlaced: !!custOrder,
        orderTotal: custOrder?.netTotal || 0
      };

      if (isVisited) {
        visitedList.push(item);
      } else {
        unvisitedList.push(item);
      }
    });

    return res.json({
      lorryId: id,
      vehicleNumber: lorry.vehicleNumber,
      driverName: lorry.driverName,
      route: lorry.route,
      totalCustomers: customers.length,
      visitedCount: visitedList.length,
      unvisitedCount: unvisitedList.length,
      isComplete: unvisitedList.length === 0,
      visitedCustomers: visitedList,
      unvisitedCustomers: unvisitedList
    });
  } catch (error: any) {
    console.error('[API Route Status] Error:', error);
    return res.status(500).json({ error: error.message });
  }
});

// List 3 Lorries with real-time floating stock & active morning loading
app.get('/api/lorries', async (_req: Request, res: Response) => {
  try {
    const lorries = await prisma.lorry.findMany({
      include: {
        route: true,
        lorryStocks: {
          include: { product: true }
        },
        loadings: {
          orderBy: { date: 'desc' },
          take: 1,
          include: {
            items: { include: { product: true } }
          }
        }
      },
      orderBy: { vehicleNumber: 'asc' }
    });
    res.json(lorries.map(l => ({ ...l, hasLoginPin: Boolean(l.loginPin) })));
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Get single lorry details
app.get('/api/lorries/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const lorry = await prisma.lorry.findUniqueOrThrow({
      where: { id },
      include: {
        route: true,
        lorryStocks: {
          include: { product: true }
        },
        loadings: {
          orderBy: { date: 'desc' },
          take: 5,
          include: {
            items: { include: { product: true } }
          }
        }
      }
    });
    res.json(lorry);
  } catch (error: any) {
    res.status(404).json({ error: 'Lorry not found' });
  }
});

// Create a new Lorry
// Lorry login PIN: 4-6 digits, stored hashed. Only an admin may set or change it.
function parseLoginPinInput(rawPin: unknown, res: Response): { pinHash?: string | null; error?: string } {
  if (rawPin === undefined || rawPin === null || String(rawPin).trim() === '') return {};
  if ((res.locals.auth as AuthSession | undefined)?.role !== 'ADMIN') {
    return { error: 'Only an administrator can set a lorry PIN.' };
  }
  const pin = String(rawPin).trim();
  if (!/^\d{4,6}$/.test(pin)) return { error: 'Lorry PIN must be 4 to 6 digits.' };
  return { pinHash: hashSecret(pin) };
}

app.post('/api/lorries', async (req: Request, res: Response) => {
  try {
    const { vehicleNumber, driverName, driverPhone, routeId, status } = req.body;
    if (!vehicleNumber || !driverName) {
      return res.status(400).json({ error: 'Vehicle number and Driver name are required.' });
    }
    const pinInput = parseLoginPinInput(req.body.loginPin, res);
    if (pinInput.error) return res.status(400).json({ error: pinInput.error });

    const lorry = await prisma.lorry.create({
      data: {
        vehicleNumber: vehicleNumber.trim().toUpperCase(),
        driverName: driverName.trim(),
        driverPhone: driverPhone?.trim() || null,
        routeId: routeId || null,
        status: status || 'ACTIVE',
        loginPin: pinInput.pinHash || null
      },
      include: { route: true }
    });

    await syncFleetAndRepsToEmployees();

    res.json(lorry);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Update Lorry details (driver name, vehicle plate number, route, phone, status)
app.put('/api/lorries/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { vehicleNumber, driverName, driverPhone, routeId, status } = req.body;

    const data: any = {};
    if (vehicleNumber !== undefined && vehicleNumber.trim() !== '') {
      data.vehicleNumber = vehicleNumber.trim().toUpperCase();
    }
    if (driverName !== undefined && driverName.trim() !== '') {
      data.driverName = driverName.trim();
    }
    if (driverPhone !== undefined) {
      data.driverPhone = driverPhone.trim();
    }
    if (routeId !== undefined) {
      data.routeId = routeId || null;
    }
    if (status !== undefined) {
      data.status = status;
    }
    const pinInput = parseLoginPinInput(req.body.loginPin, res);
    if (pinInput.error) return res.status(400).json({ error: pinInput.error });
    if (pinInput.pinHash) {
      data.loginPin = pinInput.pinHash;
      sessionCache.clear();
    }

    const updated = await prisma.lorry.update({
      where: { id },
      data,
      include: {
        route: true,
        lorryStocks: { include: { product: true } }
      }
    });

    await syncFleetAndRepsToEmployees();

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// 2.1 REAL-TIME DRIVER GPS LOCATION TRACKING & FLEET MAP
// ========================================================

// Real-time GPS location update from driver/rep handheld mobile device
const gpsNumber = (v: any): number | null => (v !== undefined && v !== null && v !== '' && !isNaN(parseFloat(v)) ? parseFloat(v) : null);

/** Keeps the latest position of a sales rep (from the signed-in session), for the admin live map. */
async function saveRepLocation(auth: AuthSession | undefined, body: any, lorryId: string | null): Promise<boolean> {
  if (!auth || auth.kind !== 'user' || auth.role !== 'REP') return false;
  const lat = gpsNumber(body?.latitude);
  const lng = gpsNumber(body?.longitude);
  if (lat === null || lng === null || Math.abs(lat) > 90 || Math.abs(lng) > 180) return false;
  const data = { lorryId, latitude: lat, longitude: lng, speed: gpsNumber(body?.speed), heading: gpsNumber(body?.heading), battery: gpsNumber(body?.battery), updatedAt: new Date() };
  await prisma.repLocation.upsert({ where: { userId: auth.id }, create: { userId: auth.id, ...data }, update: data });
  return true;
}

// A sales rep's own GPS ping (used when the rep has no lorry selected)
app.post('/api/rep/location', async (req: Request, res: Response) => {
  try {
    const auth = res.locals.auth as AuthSession | undefined;
    if (!auth || auth.kind !== 'user' || auth.role !== 'REP') {
      return res.status(200).json({ ignored: true, message: 'Only sales rep locations are recorded.' });
    }
    const saved = await saveRepLocation(auth, req.body, null);
    if (!saved) return res.status(400).json({ error: 'Valid numerical latitude and longitude are required.' });
    return res.json({ ok: true });
  } catch (error: any) {
    console.error('[API Rep Location] Error:', error);
    return res.status(500).json({ error: error.message });
  }
});

app.post('/api/lorries/:id/location', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { latitude, longitude, speed, heading, battery, userId } = req.body;

    // Guard: Verify that the user broadcasting GPS is a registered Sales Rep (role === 'REP')
    // Office Administrators or desktop users must NEVER broadcast their office location as a lorry position!
    if (userId) {
      const pingUser = await prisma.user.findUnique({
        where: { id: userId },
        select: { role: true, fullName: true }
      });
      if (pingUser && pingUser.role === 'ADMIN') {
        console.warn(`[API Location] Ignored GPS ping from Admin account "${pingUser.fullName}". Admin office locations cannot overwrite lorry coordinates.`);
        return res.status(200).json({
          ignored: true,
          message: 'Office Administrator locations cannot broadcast lorry positions.'
        });
      }
    }

    const lat = parseFloat(latitude);
    const lng = parseFloat(longitude);

    if (isNaN(lat) || isNaN(lng)) {
      return res.status(400).json({ error: 'Valid numerical latitude and longitude are required.' });
    }

    const now = new Date();

    // 1. Update Lorry's real-time live position
    const updatedLorry = await prisma.lorry.update({
      where: { id },
      data: {
        currentLatitude: lat,
        currentLongitude: lng,
        speed: speed !== undefined && speed !== null && !isNaN(parseFloat(speed)) ? parseFloat(speed) : null,
        heading: heading !== undefined && heading !== null && !isNaN(parseFloat(heading)) ? parseFloat(heading) : null,
        lastLocationUpdate: now
      },
      include: { route: true }
    });

    // 2. Keep the rep's own position too (the admin map shows reps and lorries separately)
    try {
      await saveRepLocation(res.locals.auth as AuthSession | undefined, req.body, id);
    } catch (repLocErr) {
      console.warn('[API Location] Could not save rep position:', repLocErr);
    }

    // 3. Append breadcrumb to historical location log
    await prisma.lorryLocationHistory.create({
      data: {
        lorryId: id,
        userId: userId || null,
        latitude: lat,
        longitude: lng,
        speed: speed !== undefined && speed !== null && !isNaN(parseFloat(speed)) ? parseFloat(speed) : null,
        heading: heading !== undefined && heading !== null && !isNaN(parseFloat(heading)) ? parseFloat(heading) : null,
        battery: battery !== undefined && battery !== null && !isNaN(parseFloat(battery)) ? parseFloat(battery) : null,
        recordedAt: now
      }
    });

    // 3. Automatic Geofence Store Visit Verification (50-75m radius)
    let autoVisitedShop: string | null = null;
    try {
      if (updatedLorry.routeId) {
        const routeCustomers = await prisma.customer.findMany({
          where: {
            routeId: updatedLorry.routeId,
            latitude: { not: null },
            longitude: { not: null }
          },
          select: { id: true, name: true, latitude: true, longitude: true }
        });

        const startOfToday = new Date();
        startOfToday.setHours(0, 0, 0, 0);

        for (const customer of routeCustomers) {
          if (customer.latitude != null && customer.longitude != null) {
            const distKm = calculateDistanceKm(lat, lng, customer.latitude, customer.longitude);
            const distMeters = Math.round(distKm * 1000);

            if (distMeters <= 75) {
              const existingVisit = await prisma.customerVisit.findFirst({
                where: {
                  customerId: customer.id,
                  lorryId: id,
                  date: { gte: startOfToday }
                }
              });

              if (!existingVisit) {
                await prisma.customerVisit.create({
                  data: {
                    customerId: customer.id,
                    lorryId: id,
                    userId: userId || null,
                    date: now,
                    checkInTime: now,
                    distanceMeters: distMeters,
                    status: 'VERIFIED',
                    notes: `Auto-verified within ${distMeters}m geofence`
                  }
                });
                autoVisitedShop = customer.name;
              } else {
                const durationMins = Math.max(1, Math.round((now.getTime() - new Date(existingVisit.checkInTime).getTime()) / 60000));
                await prisma.customerVisit.update({
                  where: { id: existingVisit.id },
                  data: {
                    checkOutTime: now,
                    durationMinutes: durationMins,
                    distanceMeters: Math.min(existingVisit.distanceMeters ?? distMeters, distMeters)
                  }
                });
              }
            }
          }
        }
      }
    } catch (geoErr) {
      console.warn('[Geofence Location Ping] Verification warning:', geoErr);
    }

    return res.json({
      success: true,
      lorryId: id,
      lastLocationUpdate: now,
      vehicleNumber: updatedLorry.vehicleNumber,
      driverName: updatedLorry.driverName,
      autoVisitedShop
    });
  } catch (error: any) {
    console.error('[API Location] Error recording driver location:', error);
    return res.status(500).json({ error: error.message });
  }
});

// Retrieve driver historical breadcrumb trail (polyline) for a specific date
app.get('/api/lorries/:id/trail', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { date } = req.query;

    let startDate: Date;
    let endDate: Date;

    if (date && typeof date === 'string') {
      startDate = new Date(`${date}T00:00:00.000Z`);
      endDate = new Date(`${date}T23:59:59.999Z`);
    } else {
      // Default to last 24 hours
      endDate = new Date();
      startDate = new Date(Date.now() - 24 * 60 * 60 * 1000);
    }

    const trail = await prisma.lorryLocationHistory.findMany({
      where: {
        lorryId: id,
        recordedAt: {
          gte: startDate,
          lte: endDate
        }
      },
      orderBy: { recordedAt: 'asc' },
      take: 1000 // safe guard
    });

    return res.json(trail);
  } catch (error: any) {
    console.error('[API Location] Error fetching driver trail:', error);
    return res.status(500).json({ error: error.message });
  }
});

// Comprehensive Fleet & Route Map overview endpoint
app.get('/api/map/fleet', async (req: Request, res: Response) => {
  try {
    const { routeId } = req.query;
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());

    // 1. Fetch lorries
    const lorryWhere: any = { status: 'ACTIVE' };
    if (routeId && typeof routeId === 'string' && routeId !== 'ALL') {
      lorryWhere.routeId = routeId;
    }

    const lorries = await prisma.lorry.findMany({
      where: lorryWhere,
      include: {
        route: true,
        loadings: {
          where: { status: { in: ['LOADED', 'IN_TRANSIT'] } },
          orderBy: { date: 'desc' },
          take: 1,
          include: {
            items: {
              include: { product: true }
            }
          }
        },
        orders: {
          where: {
            createdAt: { gte: startOfToday },
            status: { not: 'CANCELLED' }
          },
          select: {
            id: true,
            netTotal: true
          }
        }
      }
    });

    // 2. Fetch customers
    const customerWhere: any = {};
    if (routeId && typeof routeId === 'string' && routeId !== 'ALL') {
      customerWhere.routeId = routeId;
    }

    const customers = await prisma.customer.findMany({
      where: customerWhere,
      include: {
        route: true,
        orders: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { createdAt: true }
        },
        _count: {
          select: { orders: true }
        }
      },
      orderBy: { name: 'asc' }
    });

    // 3. Fetch routes
    const routes = await prisma.route.findMany({
      orderBy: { code: 'asc' }
    });

    // Process Lorries with online calculation and today metrics
    const mappedLorries = lorries.map(l => {
      let isOnline = false;
      let minutesSinceLastPing: number | null = null;

      if (l.lastLocationUpdate) {
        const diffMs = now.getTime() - new Date(l.lastLocationUpdate).getTime();
        minutesSinceLastPing = Math.round(diffMs / (1000 * 60));
        // Consider driver online if pinged within the last 5 minutes
        isOnline = minutesSinceLastPing <= 5;
      }

      const todaySales = l.orders.reduce((sum, o) => sum + (o.netTotal || 0), 0);
      const todayBillsCount = l.orders.length;
      const currentLoading = l.loadings.length > 0 ? l.loadings[0] : null;

      const { orders, ...lorryData } = l;
      return {
        ...lorryData,
        isOnline,
        minutesSinceLastPing,
        todaySales,
        todayBillsCount,
        currentLoading
      };
    });

    const mappedCustomers = customers.map(c => ({
      ...c,
      lastOrderDate: c.orders.length > 0 ? c.orders[0].createdAt : null,
      totalOrdersCount: c._count.orders
    }));

    // Sales reps and their latest GPS position
    let mappedReps: any[] = [];
    try {
      const reps = await prisma.user.findMany({
        where: { role: 'REP', status: 'ACTIVE' },
        select: { id: true, fullName: true, username: true, phone: true, lorryId: true, lorry: { select: { id: true, vehicleNumber: true, routeId: true, route: { select: { id: true, code: true, name: true } } } } },
        orderBy: { fullName: 'asc' }
      });
      const positions = await prisma.repLocation.findMany({ where: { userId: { in: reps.map(r => r.id) } } });
      const posByUser = new Map(positions.map(p => [p.userId, p]));
      const salesByLorry = new Map(mappedLorries.map(l => [l.id, { todaySales: l.todaySales, todayBillsCount: l.todayBillsCount }]));
      const filterRoute = routeId && typeof routeId === 'string' && routeId !== 'ALL' ? routeId : null;
      mappedReps = reps
        .filter(r => !filterRoute || r.lorry?.routeId === filterRoute)
        .map(r => {
          const p = posByUser.get(r.id);
          const minutesSinceLastPing = p ? Math.round((now.getTime() - new Date(p.updatedAt).getTime()) / 60000) : null;
          const sales = r.lorryId ? salesByLorry.get(r.lorryId) : undefined;
          return {
            id: r.id,
            fullName: r.fullName,
            username: r.username,
            phone: r.phone,
            lorryId: r.lorryId,
            lorry: r.lorry ? { id: r.lorry.id, vehicleNumber: r.lorry.vehicleNumber } : null,
            route: r.lorry?.route || null,
            currentLatitude: p ? p.latitude : null,
            currentLongitude: p ? p.longitude : null,
            speed: p ? p.speed : null,
            heading: p ? p.heading : null,
            battery: p ? p.battery : null,
            lastLocationUpdate: p ? p.updatedAt : null,
            minutesSinceLastPing,
            isOnline: minutesSinceLastPing !== null && minutesSinceLastPing <= 5,
            todaySales: sales?.todaySales || 0,
            todayBillsCount: sales?.todayBillsCount || 0
          };
        });
    } catch (repErr) {
      console.warn('[API Map] Could not load rep positions:', repErr);
    }

    const totalActiveLorries = mappedLorries.length;
    const onlineLorriesCount = mappedLorries.filter(l => l.isOnline).length;
    const totalPinnedCustomers = mappedCustomers.filter(c => c.latitude !== null && c.longitude !== null).length;
    const unpinnedCustomersCount = mappedCustomers.length - totalPinnedCustomers;
    const todayTotalSales = mappedLorries.reduce((sum, l) => sum + (l.todaySales || 0), 0);

    return res.json({
      lorries: mappedLorries,
      reps: mappedReps,
      customers: mappedCustomers,
      routes,
      stats: {
        totalActiveLorries,
        onlineLorriesCount,
        totalReps: mappedReps.length,
        onlineRepsCount: mappedReps.filter(r => r.isOnline).length,
        totalPinnedCustomers,
        unpinnedCustomersCount,
        todayTotalSales
      }
    });
  } catch (error: any) {
    console.error('[API Map] Error loading fleet data:', error);
    return res.status(500).json({ error: error.message });
  }
});

// ========================================================
// 3. MORNING LORRY LOADING (WAREHOUSE -> LORRY TRANSFER)
// ========================================================
// Every morning, items are loaded from warehouse into the lorry.
// Warehouse stock is reduced immediately.
app.post('/api/lorries/:id/load', async (req: Request, res: Response) => {
  const { id: lorryId } = req.params;
  const { notes } = req.body;
  // The same product on two lines is added together, so the stock check sees the real total
  const items = mergeStockLines(req.body.items);
  // items: [{ productId: string, quantity: number }]

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'At least one item is required for morning lorry loading.' });
  }

  try {
    const loadingSession = await prisma.$transaction(async (tx) => {
      const lorry = await tx.lorry.findUniqueOrThrow({
        where: { id: lorryId },
        include: { route: true }
      });

      // A lorry that is already out (open loading sheet) gets a top-up on that same sheet, so the
      // evening settlement sees everything it carries. Otherwise a new sheet is started.
      const openLoading = await tx.lorryLoading.findFirst({
        where: { lorryId, status: { in: ['LOADED', 'IN_TRANSIT'] } },
        orderBy: { date: 'desc' },
        include: { items: true }
      });
      const todayStr = slDateCompact();
      const loadingNumber = openLoading
        ? openLoading.loadingNumber
        : await nextSequence(tx.lorryLoading, 'loadingNumber', `LOAD-${todayStr}-`, 3);

      // Check warehouse stock availability (respecting stock reserved for PENDING pre-orders)
      const loadProductIds = items.map((i: any) => i.productId).filter(Boolean);
      const pendingReservations = await tx.preOrderItem.findMany({
        where: {
          productId: { in: loadProductIds },
          preOrder: { status: 'PENDING' }
        },
        select: { productId: true, quantity: true }
      });
      const reservedByPreOrder = new Map<string, number>();
      for (const pr of pendingReservations) {
        reservedByPreOrder.set(pr.productId, (reservedByPreOrder.get(pr.productId) || 0) + pr.quantity);
      }

      for (const item of items) {
        const qty = Math.max(0, parseInt(item.quantity, 10) || 0);
        const freeQty = Math.max(0, parseInt(item.freeQuantity, 10) || 0);
        if (qty <= 0 && freeQty <= 0) continue;

        const product = await tx.product.findUniqueOrThrow({ where: { id: item.productId } });
        const reservedQty = reservedByPreOrder.get(item.productId) || 0;
        const unreservedStock = Math.max(0, product.currentStock - reservedQty);
        if (qty > 0 && unreservedStock < qty) {
          throw new Error(
            reservedQty > 0
              ? `Insufficient unreserved warehouse stock for "${product.name}". Unreserved: ${unreservedStock} ${product.unit} (${reservedQty} reserved for pending Pre-Orders), requested: ${qty}`
              : `Insufficient warehouse regular stock for "${product.name}". Available: ${product.currentStock} ${product.unit}, requested: ${qty}`
          );
        }
        if (freeQty > 0 && product.freeStock < freeQty) {
          throw new Error(`Insufficient warehouse free issue stock for "${product.name}". Available: ${product.freeStock} ${product.unit}, requested: ${freeQty}`);
        }
      }

      // Create LorryLoading sheet (or reuse the open one for a top-up)
      const newLoading = openLoading || await tx.lorryLoading.create({
        data: {
          loadingNumber,
          lorryId,
          routeId: lorry.routeId,
          status: 'LOADED',
          notes: notes?.trim() || `Morning dispatch for route ${lorry.route?.name || 'Assigned Route'}`
        }
      });

      let totalLoadedUnits = 0;

      // Transfer stock from warehouse to lorry
      for (const item of items) {
        const qty = Math.max(0, parseInt(item.quantity, 10) || 0);
        const freeQty = Math.max(0, parseInt(item.freeQuantity, 10) || 0);
        if (qty <= 0 && freeQty <= 0) continue;

        totalLoadedUnits += (qty + freeQty);

        // 1. Deduct Warehouse Stock
        await tx.product.update({
          where: { id: item.productId },
          data: {
            currentStock: qty > 0 ? { decrement: qty } : undefined,
            freeStock: freeQty > 0 ? { decrement: freeQty } : undefined
          }
        });

        // 2. Record Warehouse Outward Movement
        if (qty > 0) {
          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              type: 'LORRY_LOAD',
              quantity: -qty,
              isFreeIssue: false,
              referenceId: loadingNumber,
              notes: `Loaded into Lorry ${lorry.vehicleNumber} (${lorry.driverName})`
            }
          });
        }

        if (freeQty > 0) {
          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              type: 'LORRY_LOAD',
              quantity: -freeQty,
              isFreeIssue: true,
              referenceId: loadingNumber,
              notes: `Free issue stock loaded into Lorry ${lorry.vehicleNumber} (${lorry.driverName})`
            }
          });
        }

        // 3. Increment Lorry Floating Stock
        await tx.lorryStock.upsert({
          where: {
            lorryId_productId: {
              lorryId,
              productId: item.productId
            }
          },
          update: {
            quantity: { increment: qty },
            freeQuantity: { increment: freeQty }
          },
          create: {
            lorryId,
            productId: item.productId,
            quantity: qty,
            freeQuantity: freeQty
          }
        });

        // 4. Record Loading Item (a top-up adds to the product's existing line)
        const existingLine = await tx.lorryLoadingItem.findFirst({
          where: { loadingId: newLoading.id, productId: item.productId }
        });
        if (existingLine) {
          await tx.lorryLoadingItem.update({
            where: { id: existingLine.id },
            data: {
              loadedQty: { increment: qty },
              loadedFreeQty: { increment: freeQty }
            }
          });
        } else {
          await tx.lorryLoadingItem.create({
            data: {
              loadingId: newLoading.id,
              productId: item.productId,
              loadedQty: qty,
              loadedFreeQty: freeQty,
              soldQty: 0,
              freeQty: 0,
              returnedQty: 0,
              returnedFreeQty: 0,
              discrepancyQty: 0
            }
          });
        }
      }

      // Update total units count
      return await tx.lorryLoading.update({
        where: { id: newLoading.id },
        data: { totalLoadedItems: { increment: totalLoadedUnits } },
        include: {
          lorry: { include: { route: true } },
          items: { include: { product: true } }
        }
      });
    });

    res.status(201).json(loadingSession);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// UNLOAD STOCK FROM LORRY BACK TO CENTRAL WAREHOUSE
// (e.g. during morning loading when returning leftover or wrong stock)
// ========================================================
app.post('/api/lorries/:id/unload', async (req: Request, res: Response) => {
  const { id: lorryId } = req.params;
  const { notes } = req.body;
  const items = mergeStockLines(req.body.items);
  // items: [{ productId: string, quantity: number, freeQuantity?: number }]

  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ error: 'At least one item is required for lorry unloading.' });
  }

  try {
    const result = await prisma.$transaction(async (tx) => {
      const lorry = await tx.lorry.findUniqueOrThrow({
        where: { id: lorryId },
        include: { route: true }
      });

      // Verify lorry stock availability for all requested items
      for (const item of items) {
        const qty = Math.max(0, parseInt(item.quantity, 10) || 0);
        const freeQty = Math.max(0, parseInt(item.freeQuantity, 10) || 0);
        if (qty <= 0 && freeQty <= 0) continue;

        const lorryStock = await tx.lorryStock.findUnique({
          where: {
            lorryId_productId: {
              lorryId,
              productId: item.productId
            }
          },
          include: { product: true }
        });

        const product = lorryStock?.product || await tx.product.findUniqueOrThrow({ where: { id: item.productId } });
        const availRegular = lorryStock?.quantity || 0;
        const availFree = lorryStock?.freeQuantity || 0;

        if (qty > 0 && availRegular < qty) {
          throw new Error(`Cannot unload ${qty} units of "${product.name}". Only ${availRegular} regular units available in Lorry ${lorry.vehicleNumber}.`);
        }
        if (freeQty > 0 && availFree < freeQty) {
          throw new Error(`Cannot unload ${freeQty} free units of "${product.name}". Only ${availFree} free units available in Lorry ${lorry.vehicleNumber}.`);
        }
      }

      // Check for active loading sheet for this lorry today
      const activeLoading = await tx.lorryLoading.findFirst({
        where: {
          lorryId,
          status: { in: ['LOADED', 'IN_TRANSIT'] }
        },
        orderBy: { date: 'desc' },
        include: { items: true }
      });

      let totalUnloadedUnits = 0;

      for (const item of items) {
        const qty = Math.max(0, parseInt(item.quantity, 10) || 0);
        const freeQty = Math.max(0, parseInt(item.freeQuantity, 10) || 0);
        if (qty <= 0 && freeQty <= 0) continue;

        totalUnloadedUnits += (qty + freeQty);

        // 1. Decrement Lorry Stock
        await tx.lorryStock.update({
          where: {
            lorryId_productId: {
              lorryId,
              productId: item.productId
            }
          },
          data: {
            quantity: qty > 0 ? { decrement: qty } : undefined,
            freeQuantity: freeQty > 0 ? { decrement: freeQty } : undefined
          }
        });

        // 2. Increment Central Warehouse Stock
        await tx.product.update({
          where: { id: item.productId },
          data: {
            currentStock: qty > 0 ? { increment: qty } : undefined,
            freeStock: freeQty > 0 ? { increment: freeQty } : undefined
          }
        });

        // 3. Record Warehouse Inward StockMovement
        const referenceId = activeLoading?.loadingNumber || `UNLOAD-${Date.now().toString().slice(-6)}`;
        if (qty > 0) {
          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              type: 'LORRY_UNLOAD',
              quantity: qty,
              isFreeIssue: false,
              referenceId,
              notes: notes?.trim() || `Unloaded from Lorry ${lorry.vehicleNumber} (${lorry.driverName}) back to Central Warehouse`
            }
          });
        }

        if (freeQty > 0) {
          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              type: 'LORRY_UNLOAD',
              quantity: freeQty,
              isFreeIssue: true,
              referenceId,
              notes: notes?.trim() || `Free issue stock unloaded from Lorry ${lorry.vehicleNumber} back to Central Warehouse`
            }
          });
        }

        // 4. If active loading exists, adjust lorryLoadingItem loaded counts
        if (activeLoading) {
          const loadingItem = activeLoading.items.find(li => li.productId === item.productId);
          if (loadingItem) {
            await tx.lorryLoadingItem.update({
              where: { id: loadingItem.id },
              data: {
                loadedQty: Math.max(0, loadingItem.loadedQty - qty),
                loadedFreeQty: Math.max(0, (loadingItem.loadedFreeQty || 0) - freeQty)
              }
            });
          }
        }
      }

      // If active loading exists, adjust totalLoadedItems
      if (activeLoading) {
        await tx.lorryLoading.update({
          where: { id: activeLoading.id },
          data: {
            totalLoadedItems: Math.max(0, activeLoading.totalLoadedItems - totalUnloadedUnits)
          }
        });
      }

      return {
        success: true,
        totalUnloadedItems: totalUnloadedUnits,
        message: `Successfully unloaded ${totalUnloadedUnits} units from Lorry ${lorry.vehicleNumber} back to Central Warehouse.`
      };
    });

    res.json(result);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Get current active loading sheet for a lorry
app.get('/api/lorries/:id/current-loading', async (req: Request, res: Response) => {
  try {
    const { id: lorryId } = req.params;
    const activeLoading = await prisma.lorryLoading.findFirst({
      where: {
        lorryId,
        status: { in: ['LOADED', 'IN_TRANSIT'] }
      },
      orderBy: { date: 'desc' },
      include: {
        lorry: { include: { route: true } },
        items: { include: { product: true } },
        expenses: true
      }
    });

    res.json(activeLoading || null);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ========================================================
// EMPTY BOTTLE EXCHANGE & FEE CALCULATION HELPERS
// ========================================================
function parseBottleExchange(bottleExchange: any) {
  if (!bottleExchange || typeof bottleExchange !== 'object') {
    return {
      hasActivity: false,
      deliveredBottles: 0,
      returnedGoodBottles: 0,
      damagedBottles: 0,
      missingCharged: 0,
      missingRetained: 0,
      ratePerBottle: 120.0,
      bottleChargeAmount: 0.0,
    };
  }

  const deliveredBottles = Math.max(0, parseInt(bottleExchange.deliveredBottles, 10) || 0);
  const returnedGoodBottles = Math.max(0, parseInt(bottleExchange.returnedGoodBottles, 10) || 0);
  const damagedBottles = Math.max(0, parseInt(bottleExchange.damagedBottles, 10) || 0);
  const missingInput = Math.max(0, parseInt(bottleExchange.missingBottles, 10) || 0);
  const chargeMissing = Boolean(bottleExchange.chargeMissing);
  const ratePerBottle =
    bottleExchange.bottleDepositRate !== undefined && parseFloat(bottleExchange.bottleDepositRate) > 0
      ? parseFloat(bottleExchange.bottleDepositRate)
      : 120.0;

  const missingCharged = chargeMissing ? missingInput : 0;
  const missingRetained = chargeMissing ? 0 : missingInput;
  const bottleChargeAmount = (damagedBottles + missingCharged) * ratePerBottle;

  const hasActivity =
    deliveredBottles > 0 ||
    returnedGoodBottles > 0 ||
    damagedBottles > 0 ||
    missingInput > 0;

  return {
    hasActivity,
    deliveredBottles,
    returnedGoodBottles,
    damagedBottles,
    missingCharged,
    missingRetained,
    ratePerBottle,
    bottleChargeAmount,
  };
}

async function applyBottleExchangeTx(
  tx: any,
  customer: any,
  parsed: ReturnType<typeof parseBottleExchange>,
  orderId: string,
  lorryId: string | null,
  userId: string | null
) {
  if (!parsed.hasActivity) return;

  let newBalance = customer.emptyBottleBalance || 0;
  if (customer.code !== 'WALK-IN') {
    // Net change = Delivered Fulls - Good Empties Returned - Damaged Empties Paid - Missing Bottles Paid
    const netDelta =
      parsed.deliveredBottles -
      parsed.returnedGoodBottles -
      parsed.damagedBottles -
      parsed.missingCharged;
    newBalance = Math.max(0, (customer.emptyBottleBalance || 0) + netDelta);

    await tx.customer.update({
      where: { id: customer.id },
      data: { emptyBottleBalance: newBalance },
    });
  }

  await tx.customerBottleTransaction.create({
    data: {
      customerId: customer.id,
      orderId,
      lorryId: lorryId || null,
      userId: userId || null,
      type: parsed.damagedBottles > 0 && parsed.deliveredBottles === 0 ? 'DAMAGE_CHARGE' : 'ORDER_DELIVERY',
      deliveredFulls: parsed.deliveredBottles,
      returnedGood: parsed.returnedGoodBottles,
      damagedBottles: parsed.damagedBottles,
      missingCharged: parsed.missingCharged,
      missingRetained: parsed.missingRetained,
      ratePerBottle: parsed.ratePerBottle,
      totalFeeCharged: parsed.bottleChargeAmount,
      balanceAfter: newBalance,
      notes:
        parsed.bottleChargeAmount > 0
          ? `Charged Rs. ${parsed.bottleChargeAmount.toFixed(2)} (${parsed.damagedBottles} damaged, ${parsed.missingCharged} missing @ Rs. ${parsed.ratePerBottle})`
          : 'Bottle exchange recorded',
    },
  });
}

// ========================================================
// 4. EVENING OFFICE BILL ENTRY (DRIVER PAPER BILLS -> SYSTEM)
// ========================================================
// Office manager receives physical bills from driver and enters them.
// Stock is deducted from the LORRY's floating stock (not warehouse).
app.post('/api/lorries/:id/bills', async (req: Request, res: Response) => {
  const { id: lorryId } = req.params;
  const {
    paperBillNumber,
    customerId,
    items: rawItems,
    returnItems,
    paymentMethod, // CASH, CREDIT, CHEQUE
    cashReceived,
    notes,
    chequeNumber,
    bankName,
    chequeDate,
    settlePreviousBills, // optional array: [{ orderId: string, amount: number, paymentMethod?: string }]
    latitude,
    longitude
  } = req.body;
  const items: any[] = Array.isArray(rawItems) ? rawItems : [];

  if (!customerId || ((!Array.isArray(items) || items.length === 0) && (!Array.isArray(returnItems) || returnItems.length === 0))) {
    return res.status(400).json({ error: 'Customer and at least one bill item or return item are required.' });
  }

  // 1. Idempotency Check by paperBillNumber (client unique bill reference / offline sync id)
  const cleanPaperBill = typeof paperBillNumber === 'string' && paperBillNumber.trim().length > 0 ? paperBillNumber.trim() : null;
  if (cleanPaperBill) {
    try {
      const existingOrder = await prisma.order.findFirst({
        where: {
          paperBillNumber: cleanPaperBill,
          lorryId,
          status: { not: 'CANCELLED' }
        },
        include: {
          customer: true,
          lorry: true,
          items: { include: { product: true } },
          returns: { include: { product: true } }
        }
      });
      if (existingOrder) {
        console.log(`[Idempotency] Bill with paperBillNumber "${cleanPaperBill}" already exists (${existingOrder.orderNumber}). Returning existing order.`);
        return res.json(existingOrder);
      }
    } catch (e) {
      console.warn('[Idempotency] Failed initial paperBillNumber check', e);
    }
  }

  // 2. Rapid Duplicate Protection: a double-tap re-sends the SAME bill within 20 seconds.
  // Only bills with identical contents are treated as duplicates; bills that carry their
  // own paper/offline bill number are already covered by check 1 and are never merged here.
  if (!cleanPaperBill) try {
    const twentySecsAgo = new Date(Date.now() - 20000);
    const recentOrders = await prisma.order.findMany({
      where: {
        customerId,
        lorryId,
        status: { not: 'CANCELLED' },
        createdAt: { gte: twentySecsAgo }
      },
      include: {
        customer: true,
        lorry: true,
        items: { include: { product: true } },
        returns: { include: { product: true } }
      },
      orderBy: { createdAt: 'desc' }
    });

    if (recentOrders.length > 0) {
      const signature = (lines: string[]) => lines.sort().join('|');
      const incomingSignature = signature([
        ...(Array.isArray(items) ? items : [])
          .map((i: any) => ({ p: i.productId, q: parseInt(i.quantity, 10) || 0, f: parseInt(i.freeQuantity, 10) || 0 }))
          .filter(i => i.q > 0 || i.f > 0)
          .map(i => `I:${i.p}:${i.q}:${i.f}`),
        ...(Array.isArray(returnItems) ? returnItems : [])
          .map((r: any) => ({ p: r.productId, q: parseInt(r.quantity, 10) || 0, t: r.returnType === 'RESALE' ? 'RESALE' : 'DAMAGE' }))
          .filter(r => r.q > 0)
          .map(r => `R:${r.p}:${r.q}:${r.t}`)
      ]);
      for (const ro of recentOrders) {
        const existingSignature = signature([
          ...ro.items.map(i => `I:${i.productId}:${i.quantity}:${i.freeQuantity || 0}`),
          ...ro.returns.map(r => `R:${r.productId}:${r.quantity}:${r.returnType}`)
        ]);
        if (existingSignature === incomingSignature) {
          console.log(`[Idempotency] Rapid duplicate bill detected within 20s for customer ${customerId} on lorry ${lorryId}. Returning existing order ${ro.orderNumber}.`);
          return res.json(ro);
        }
      }
    }
  } catch (e) {
    console.warn('[Idempotency] Failed rapid duplicate check', e);
  }

  try {
    const orderResult = await retryOnNumberConflict(() => prisma.$transaction(async (tx) => {
      // Internal transaction idempotency safeguard
      if (cleanPaperBill) {
        const existingInTx = await tx.order.findFirst({
          where: {
            paperBillNumber: cleanPaperBill,
            lorryId,
            status: { not: 'CANCELLED' }
          },
          include: {
            customer: true,
            lorry: true,
            items: { include: { product: true } },
            returns: { include: { product: true } }
          }
        });
        if (existingInTx) {
          console.log(`[Idempotency TX] Existing order found: ${existingInTx.orderNumber}`);
          return existingInTx;
        }
      }

      const lorry = await tx.lorry.findUniqueOrThrow({
        where: { id: lorryId },
        include: { route: true }
      });

      const customer = await tx.customer.findUniqueOrThrow({ where: { id: customerId } });

      // Find current active loading sheet for this lorry
      let activeLoading = await tx.lorryLoading.findFirst({
        where: {
          lorryId,
          status: { in: ['LOADED', 'IN_TRANSIT'] }
        },
        orderBy: { date: 'desc' },
        include: { items: true }
      });

      let subtotal = 0;
      let totalItemDiscounts = 0;
      const orderItemsToCreate = [];

      // Validate Lorry floating inventory
      for (const item of items) {
        const qty = Math.max(0, parseInt(item.quantity, 10) || 0);
        const freeQty = Math.max(0, parseInt(item.freeQuantity, 10) || 0);
        if (qty <= 0 && freeQty <= 0) continue;

        const totalNeeded = qty + freeQty;

        const lorryStock = await tx.lorryStock.findUnique({
          where: {
            lorryId_productId: {
              lorryId,
              productId: item.productId
            }
          },
          include: { product: true }
        });

        const product = lorryStock?.product || await tx.product.findUniqueOrThrow({ where: { id: item.productId } });
        const availableRegular = lorryStock?.quantity || 0;
        const availableFree = lorryStock?.freeQuantity || 0;
        const totalAvailable = availableRegular + availableFree;

        if (totalAvailable < totalNeeded) {
          throw new Error(
            `Insufficient stock on Lorry ${lorry.vehicleNumber} for "${product.name}". Available in lorry: ${availableRegular} regular + ${availableFree} free (${totalAvailable} total), bill requires: ${qty} sold + ${freeQty} free (${totalNeeded} total)`
          );
        }

        const itemUnitPrice = item.unitPrice !== undefined && !isNaN(parseFloat(item.unitPrice)) && parseFloat(item.unitPrice) >= 0
          ? parseFloat(item.unitPrice)
          : product.unitPrice;

        const itemDiscountPercent = item.discountPercent !== undefined && !isNaN(parseFloat(item.discountPercent)) && parseFloat(item.discountPercent) >= 0
          ? parseFloat(item.discountPercent)
          : 0;

        let itemDiscountAmount = item.discountAmount !== undefined && !isNaN(parseFloat(item.discountAmount)) && parseFloat(item.discountAmount) >= 0
          ? parseFloat(item.discountAmount)
          : 0;

        const rawItemGross = itemUnitPrice * qty;
        if (itemDiscountPercent > 0 && itemDiscountAmount === 0) {
          itemDiscountAmount = (rawItemGross * itemDiscountPercent) / 100;
        }
        if (itemDiscountPercent > 100 || itemDiscountAmount > rawItemGross + 0.005) {
          throw new Error(
            `Discount on "${product.name}" (Rs. ${itemDiscountAmount.toLocaleString()}) is more than its line total (Rs. ${rawItemGross.toLocaleString()}). Please correct the discount.`
          );
        }

        const lineTotal = Math.max(0, rawItemGross - itemDiscountAmount);
        subtotal += rawItemGross;
        totalItemDiscounts += itemDiscountAmount;

        orderItemsToCreate.push({
          productId: product.id,
          quantity: qty,
          freeQuantity: freeQty,
          unitPrice: itemUnitPrice,
          discountPercent: itemDiscountPercent,
          discountAmount: itemDiscountAmount,
          lineTotal,
          costPrice: product.costPrice ?? null
        });

        // 1. Deduct from Lorry Floating Stock:
        // Free issue units deduct from freeQuantity bucket first; remainder deducts from regular stock
        // Free units come from free stock first. Whatever regular stock cannot cover then comes from
        // free stock too (the total was checked above), so neither bucket can go below zero.
        const freeFirst = Math.min(availableFree, freeQty);
        const regularNeed = qty + (freeQty - freeFirst);
        const deductFromRegular = Math.min(availableRegular, regularNeed);
        const deductFromFree = freeFirst + (regularNeed - deductFromRegular);

        await tx.lorryStock.update({
          where: {
            lorryId_productId: {
              lorryId,
              productId: item.productId
            }
          },
          data: {
            quantity: deductFromRegular > 0 ? { decrement: deductFromRegular } : undefined,
            freeQuantity: deductFromFree > 0 ? { decrement: deductFromFree } : undefined
          }
        });

        // 2. Update active loading sheet sold & free quantities if exists
        if (activeLoading) {
          const loadingItem = activeLoading.items.find(li => li.productId === item.productId);
          if (loadingItem) {
            await tx.lorryLoadingItem.update({
              where: { id: loadingItem.id },
              data: {
                soldQty: { increment: qty },
                freeQty: { increment: freeQty }
              }
            });
          }
        }
      }

      // Process Returns & Damages
      let returnAmount = 0;
      const orderReturnsToCreate: any[] = [];
      const returnedOnThisBill = new Map<string, number>();
      if (Array.isArray(returnItems) && returnItems.length > 0) {
        for (const ret of returnItems) {
          const retQty = parseInt(ret.quantity, 10) || 0;
          if (retQty <= 0) continue;

          const retProduct = await tx.product.findUniqueOrThrow({ where: { id: ret.productId } });

          // STRICT CHECK: a customer can only return what they bought (minus earlier returns,
          // including earlier lines of this same bill)
          if (customer && customer.code !== 'WALK-IN') {
            const alreadyOnThisBill = returnedOnThisBill.get(ret.productId) || 0;
            const returnable = (await remainingReturnableQty(tx, customer.id, ret.productId)) - alreadyOnThisBill;
            if (returnable <= 0) {
              throw new Error(`Cannot return "${retProduct.name}": ${customer.name} has no bought units of this product left to return.`);
            }
            if (retQty > returnable) {
              throw new Error(`Cannot return ${retQty} "${retProduct.name}": ${customer.name} can return at most ${returnable} (bought minus already returned).`);
            }
            returnedOnThisBill.set(ret.productId, alreadyOnThisBill + retQty);
          }
          const askedUnitPrice = ret.unitPrice !== undefined && !isNaN(parseFloat(ret.unitPrice)) && parseFloat(ret.unitPrice) >= 0
            ? parseFloat(ret.unitPrice)
            : retProduct.unitPrice;
          // Never credit a return above what this customer actually paid per unit (after discounts)
          const boughtAt = customer && customer.code !== 'WALK-IN' ? await paidUnitPrice(tx, customer.id, ret.productId) : null;
          const retUnitPrice = boughtAt !== null ? Math.min(askedUnitPrice, boughtAt) : askedUnitPrice;
          const lineTotal = retQty * retUnitPrice;
          returnAmount += lineTotal;
          const returnType = ret.returnType === 'RESALE' ? 'RESALE' : 'DAMAGE';

          orderReturnsToCreate.push({
            productId: retProduct.id,
            quantity: retQty,
            unitPrice: retUnitPrice,
            total: lineTotal,
            returnType,
            reason: ret.reason?.trim() || (returnType === 'DAMAGE' ? 'Market return / Damaged / Expired' : 'Good condition return')
          });

          if (returnType === 'RESALE') {
            // Good condition items returned to inventory (warehouse stock)
            await tx.product.update({
              where: { id: retProduct.id },
              data: { currentStock: { increment: retQty } }
            });
            await tx.stockMovement.create({
              data: {
                productId: retProduct.id,
                type: 'RETURN',
                quantity: retQty,
                isFreeIssue: false,
                referenceId: paperBillNumber?.trim() || null,
                notes: `Customer return in good condition (Bill #${paperBillNumber || 'Lorry'})`
              }
            });
          } else {
            // Damaged/Expired items tracked in damageStock - never mixed into sellable stock
            await tx.product.update({
              where: { id: retProduct.id },
              data: { damageStock: { increment: retQty } }
            });
            await tx.stockMovement.create({
              data: {
                productId: retProduct.id,
                type: 'DAMAGE_RETURN',
                quantity: retQty,
                isFreeIssue: false,
                referenceId: paperBillNumber?.trim() || null,
                notes: `Customer return - Damaged/Expired (Bill #${paperBillNumber || 'Lorry'}: ${ret.reason || 'Damage'})`
              }
            });
          }
        }
      }

      // Calculations: allow custom discountAmount/discountPercentage or fall back to customer profile discount
      if (orderItemsToCreate.length === 0 && orderReturnsToCreate.length === 0) {
        throw new Error('This bill has no items: enter a quantity above 0 for at least one product or return.');
      }

      const reqDiscountAmount = req.body.discountAmount !== undefined ? parseFloat(req.body.discountAmount) : null;
      const reqDiscountPercent = req.body.discountPercentage !== undefined ? parseFloat(req.body.discountPercentage) : null;

      const subtotalAfterItemDiscounts = Math.max(0, subtotal - totalItemDiscounts);
      let billDiscountAmount = 0;
      let finalDiscountPercentage = 0;

      if (reqDiscountAmount !== null && !isNaN(reqDiscountAmount) && reqDiscountAmount >= 0) {
        billDiscountAmount = reqDiscountAmount;
        finalDiscountPercentage = subtotalAfterItemDiscounts > 0 ? (billDiscountAmount / subtotalAfterItemDiscounts) * 100 : 0;
      } else if (reqDiscountPercent !== null && !isNaN(reqDiscountPercent) && reqDiscountPercent >= 0) {
        finalDiscountPercentage = reqDiscountPercent;
        billDiscountAmount = (subtotalAfterItemDiscounts * reqDiscountPercent) / 100;
      } else {
        finalDiscountPercentage = customer.discountPercentage || 0;
        billDiscountAmount = (subtotalAfterItemDiscounts * finalDiscountPercentage) / 100;
      }

      if (billDiscountAmount > subtotalAfterItemDiscounts + 0.005) {
        throw new Error(
          `Bill discount (Rs. ${billDiscountAmount.toLocaleString()}) is more than the bill total after item discounts (Rs. ${subtotalAfterItemDiscounts.toLocaleString()}). Please correct the discount.`
        );
      }
      const totalDiscountAmount = totalItemDiscounts + billDiscountAmount;

      const reqAppliedCredit = req.body.appliedCreditAmount !== undefined ? parseFloat(req.body.appliedCreditAmount) : 0;
      const customerReturnCredit = customer.returnCreditBalance || 0;
      const bottleEx = parseBottleExchange(req.body.bottleExchange);

      const netBeforeCredit = Math.max(0, subtotal - totalDiscountAmount - returnAmount);
      // Never more than the shop holds, nor more than this bill (the rest stays for a later bill)
      const appliedCreditAmount = Math.min(Math.max(0, reqAppliedCredit || 0), customerReturnCredit, netBeforeCredit);
      const netTotal = Math.max(0, netBeforeCredit - appliedCreditAmount) + bottleEx.bottleChargeAmount;

      const isCheque = paymentMethod === 'CHEQUE';
      const paidAmount = isCheque
        ? netTotal
        : paidOnBill(cashReceived !== undefined ? cashReceived : (paymentMethod === 'CASH' ? netTotal : 0), netTotal);
      const paymentStatus = paidAmount >= netTotal ? 'PAID' : (paidAmount > 0 ? 'PARTIAL' : 'UNPAID');
      const balanceAmount = Math.max(0, netTotal - paidAmount);

      // Enforce Hard Credit Stop if this is a credit invoice (unpaid balance)
      let orderNotes = notes?.trim() || `Driver: ${lorry.driverName} (${lorry.vehicleNumber})`;
      if (balanceAmount > 0 || paymentMethod === 'CREDIT') {
        const unpaidCustomerOrders = await tx.order.findMany({
          where: {
            customerId,
            paymentStatus: { in: ['UNPAID', 'PARTIAL'] },
            status: { not: 'CANCELLED' }
          },
          select: {
            createdAt: true,
            netTotal: true,
            paidAmount: true,
            balanceAmount: true
          }
        });

        const sysSettings = getSettings();
        const maxAllowedDays = typeof sysSettings.maxCreditDays === 'number' && sysSettings.maxCreditDays > 0 ? sysSettings.maxCreditDays : 30;
        const nowMs = Date.now();
        const ONE_DAY_MS = 1000 * 60 * 60 * 24;
        let oldestDays = 0;
        for (const uOrder of unpaidCustomerOrders) {
          const dOpen = Math.max(0, Math.floor((nowMs - new Date(uOrder.createdAt).getTime()) / ONE_DAY_MS));
          if (dOpen > oldestDays) oldestDays = dOpen;
        }

        const isOverdue = oldestDays > maxAllowedDays;
        const isExceedLimit = (customer.creditLimit || 0) > 0 && ((customer.outstandingBalance || 0) + balanceAmount) > (customer.creditLimit || 0);

        if (isOverdue || isExceedLimit) {
          const { adminOverridePasscode } = req.body;
          const authCheck = await verifyAdminCreditPasscode(adminOverridePasscode);
          if (!authCheck.authorized) {
            const reason = isOverdue
              ? `Customer has unpaid bills ${oldestDays} days overdue (allowed credit terms: ${maxAllowedDays} days).`
              : `Customer outstanding balance will exceed credit limit (Rs. ${(customer.creditLimit || 0).toLocaleString()}).`;
            throw new Error(`HARD CREDIT STOP: ${reason} Admin Passcode is required to authorize credit sale. Or switch payment to CASH/CHEQUE.`);
          }
          const authTag = `[Credit Override Authorized by ${authCheck.name}]`;
          orderNotes = orderNotes ? `${orderNotes} | ${authTag}` : authTag;
        }
      }

      // Order number
      const todayStr = slDateCompact();
      const isPureReturn = (!Array.isArray(items) || items.length === 0) && returnAmount > 0;
      const isExchangeOrder = Boolean(req.body.isExchangeOrder) || ((Array.isArray(items) && items.length > 0) && (Array.isArray(returnItems) && returnItems.length > 0));
      const orderPrefix = isPureReturn ? 'RET' : (isExchangeOrder ? 'EXC' : 'ORD');
      const orderNumber = await nextSequence(tx.order, 'orderNumber', `${orderPrefix}-${todayStr}-`, 4);

      // 3. Create Order
      const newOrder = await tx.order.create({
        data: {
          orderNumber,
          paperBillNumber: paperBillNumber?.trim() || null,
          customerId,
          lorryId,
          routeId: lorry.routeId || customer.routeId || null,
          status: 'DELIVERED',
          paymentStatus,
          paymentMethod: paymentMethod || 'CASH',
          chequeNumber: isCheque ? (chequeNumber?.trim() || null) : null,
          bankName: isCheque ? (bankName?.trim() || null) : null,
          chequeDate: isCheque && chequeDate ? new Date(chequeDate) : (isCheque ? new Date() : null),
          subtotal,
          discountPercentage: finalDiscountPercentage,
          discountAmount: totalDiscountAmount,
          taxAmount: 0.0,
          returnAmount,
          appliedCreditAmount,
          isExchangeOrder,
          deliveredBottles: bottleEx.deliveredBottles,
          returnedGoodBottles: bottleEx.returnedGoodBottles,
          damagedBottles: bottleEx.damagedBottles,
          missingBottles: bottleEx.missingCharged,
          retainedBottles: bottleEx.missingRetained,
          bottleChargeAmount: bottleEx.bottleChargeAmount,
          netTotal,
          cashReceived: isCheque ? 0 : paidAmount,
          paidAmount,
          balanceAmount,
          notes: orderNotes,
          dispatchedAt: new Date(),
          deliveredAt: new Date(),
          latitude: latitude !== undefined && latitude !== null && !isNaN(parseFloat(latitude)) ? parseFloat(latitude) : (customer.latitude || null),
          longitude: longitude !== undefined && longitude !== null && !isNaN(parseFloat(longitude)) ? parseFloat(longitude) : (customer.longitude || null),
          items: {
            create: orderItemsToCreate
          },
          returns: {
            create: orderReturnsToCreate
          }
        } as any,
        include: {
          customer: true,
          lorry: { include: { route: true } },
          route: true,
          items: { include: { product: true } },
          returns: { include: { product: true } }
        }
      });

      // 3.05 Apply Empty Bottle Ledger Transaction
      await applyBottleExchangeTx(tx, customer, bottleEx, newOrder.id, lorryId, req.body.userId || null);

      // 3.1 If paid by Cheque, record a CustomerPayment so Cheque Management can track & clear it
      if (isCheque && netTotal > 0) {
        const startOfToday = new Date();
        startOfToday.setHours(0, 0, 0, 0);
        const endOfToday = new Date();
        endOfToday.setHours(23, 59, 59, 999);
        const rcptNum: string = await nextReceiptNumber(tx, todayStr);

        const chqPayment = await tx.customerPayment.create({
          data: {
            receiptNumber: rcptNum,
            customerId,
            amount: netTotal,
            paymentMethod: 'CHEQUE',
            chequeNumber: chequeNumber?.trim() || `CHQ-${newOrder.orderNumber}`,
            bankName: bankName?.trim() || null,
            chequeDate: chequeDate ? new Date(chequeDate) : new Date(),
            chequeStatus: 'PENDING',
            notes: `Rep Cheque Payment for ${newOrder.orderNumber}`,
            collectedBy: lorry.driverName || 'Rep',
            lorryId
          } as any
        });

        await tx.billPaymentAllocation.create({
          data: {
            paymentId: chqPayment.id,
            orderId: newOrder.id,
            amount: netTotal,
            notes: `Cheque #${chequeNumber?.trim() || 'N/A'} for bill ${newOrder.orderNumber}`
          }
        });
      }

      // 4. Update Customer Return Credit Balance for Next Bill & Outstanding Due
      if (appliedCreditAmount > 0) {
        await tx.customer.update({
          where: { id: customerId },
          data: { returnCreditBalance: { decrement: appliedCreditAmount } }
        });
      }

      // Return value larger than this bill's goods: it is credit for the customer.
      const billGross = Math.max(0, subtotal - totalDiscountAmount);
      let surplusReturnCredit = Math.max(0, returnAmount - billGross);

      const creditAmount = balanceAmount;
      if (creditAmount > 0) {
        await tx.customer.update({
          where: { id: customerId },
          data: { outstandingBalance: { increment: creditAmount } }
        });
      } else if (isPureReturn && returnAmount > 0) {
        // Direct Return Credit: first pays down what the customer owes (oldest bills first);
        // only the part left over becomes return credit for a later bill. Never both.
        const appliedToDue = await applyReturnCreditToDue(tx, customerId, customer.outstandingBalance || 0, returnAmount, todayStr, orderNumber, lorryId, lorry.driverName || 'Driver');
        surplusReturnCredit = Math.max(0, surplusReturnCredit - appliedToDue);
      }

      if (surplusReturnCredit > 0) {
        await tx.customer.update({
          where: { id: customerId },
          data: { returnCreditBalance: { increment: surplusReturnCredit } }
        });
      }

      // 5. Process Previous Bill Clearance (Bill-to-Bill Knock-off collected on this delivery visit)
      let totalPreviousBillCollected = 0;
      let totalPreviousBillCashCollected = 0;
      const settledReceipts: any[] = [];

      if (Array.isArray(settlePreviousBills) && settlePreviousBills.length > 0) {
        const startOfToday = new Date();
        startOfToday.setHours(0, 0, 0, 0);
        const endOfToday = new Date();
        endOfToday.setHours(23, 59, 59, 999);

        for (const prevBill of settlePreviousBills) {
          const prevPayAmount = parseFloat(prevBill.amount);
          if (isNaN(prevPayAmount) || prevPayAmount <= 0) continue;

          const targetOrder = await tx.order.findUnique({
            where: { id: prevBill.orderId }
          });
          if (!targetOrder) continue;
          if (targetOrder.customerId !== customerId || targetOrder.status === 'CANCELLED') {
            throw new Error(`Bill ${targetOrder.orderNumber} does not belong to this customer or is cancelled, so it cannot be cleared on this bill.`);
          }

          const currentPaid = targetOrder.paidAmount || 0;
          const currentBal = targetOrder.balanceAmount > 0
            ? targetOrder.balanceAmount
            : Math.max(0, targetOrder.netTotal - currentPaid);
          const applyAmt = Math.min(prevPayAmount, currentBal);
          if (applyAmt <= 0) continue;

          const rcptNum: string = await nextReceiptNumber(tx, todayStr);

          const prevMethod = prevBill.paymentMethod || 'CASH';

          // Create payment receipt for previous bill clearance
          const paymentReceipt: any = await tx.customerPayment.create({
            data: {
              receiptNumber: rcptNum,
              customerId,
              amount: applyAmt,
              paymentMethod: prevMethod,
              notes: `Cleared Previous Bill ${targetOrder.orderNumber} during Delivery ${orderNumber}`,
              collectedBy: lorry.driverName || 'Driver',
              lorryId
            }
          });

          // Create allocation link
          await tx.billPaymentAllocation.create({
            data: {
              paymentId: paymentReceipt.id,
              orderId: targetOrder.id,
              amount: applyAmt,
              notes: `Delivery knock-off on ${orderNumber}`
            }
          });

          // Update previous order paid amount and balance
          const updatedPaid = currentPaid + applyAmt;
          const updatedBal = Math.max(0, targetOrder.netTotal - updatedPaid);
          const updatedStatus = updatedBal <= 0 ? 'PAID' : 'PARTIAL';

          await tx.order.update({
            where: { id: targetOrder.id },
            data: {
              paidAmount: updatedPaid,
              balanceAmount: updatedBal,
              paymentStatus: updatedStatus
            }
          });

          // Decrement customer outstanding balance for cleared previous bill
          await tx.customer.update({
            where: { id: customerId },
            data: { outstandingBalance: { decrement: applyAmt } }
          });

          if (prevMethod === 'CASH') {
            totalPreviousBillCashCollected += applyAmt;
          }
          totalPreviousBillCollected += applyAmt;
          settledReceipts.push(paymentReceipt);
        }
      }

      // 6. Update Loading sheet cumulative stats (Current bill cash + previous bill collected cash)
      // Note: Only physical cash increments cashCollected so day-end physical cash handover reconciles accurately
      const currentBillCash = isCheque ? 0 : paidAmount;
      const totalCashFromVisit = currentBillCash + totalPreviousBillCashCollected;
      if (activeLoading) {
        await tx.lorryLoading.update({
          where: { id: activeLoading.id },
          data: {
            totalSoldItems: { increment: orderItemsToCreate.reduce((a, b) => a + b.quantity, 0) },
            totalFreeItems: { increment: orderItemsToCreate.reduce((a, b) => a + (b.freeQuantity || 0), 0) },
            totalSalesAmount: { increment: netTotal },
            cashCollected: { increment: totalCashFromVisit },
            creditGiven: { increment: creditAmount > 0 ? creditAmount : 0 }
          }
        });
      }

      // 7. Auto-verify Store Visit on bill completion
      try {
        const startOfToday = new Date();
        startOfToday.setHours(0, 0, 0, 0);
        const existingVisit = await tx.customerVisit.findFirst({
          where: {
            customerId,
            lorryId,
            date: { gte: startOfToday }
          }
        });

        if (existingVisit) {
          await tx.customerVisit.update({
            where: { id: existingVisit.id },
            data: {
              orderId: newOrder.id,
              status: 'VERIFIED',
              notes: existingVisit.notes ? `${existingVisit.notes} | Billed ${newOrder.orderNumber}` : `Billed ${newOrder.orderNumber}`
            }
          });
        } else {
          await tx.customerVisit.create({
            data: {
              customerId,
              lorryId,
              date: new Date(),
              checkInTime: new Date(),
              checkOutTime: new Date(),
              durationMinutes: 5,
              status: 'VERIFIED',
              orderId: newOrder.id,
              notes: `Order created: ${newOrder.orderNumber}`
            }
          });
        }
      } catch (visitErr) {
        console.warn('[Visit Verify] Note:', visitErr);
      }

      // 8. Auto-verify HR Attendance for Rep & Driver on route billing
      try {
        const { startOfDay: startOfToday, timeStr: chkTime } = getSriLankaNow();

        // Auto check-in Rep
        const repEmp = await getOrLinkRepEmployee(attendanceUserId(res, req.body.userId), lorryId, { create: false });
        if (repEmp) {
          const repAtt = await tx.attendance.findFirst({
            where: { employeeId: repEmp.id, date: { gte: startOfToday } }
          });
          if (!repAtt || !repAtt.checkInTime) {
            await tx.attendance.upsert({
              where: { employeeId_date: { employeeId: repEmp.id, date: startOfToday } },
              create: {
                employeeId: repEmp.id,
                date: startOfToday,
                status: 'PRESENT',
                checkInTime: chkTime,
                notes: `Auto-verified PRESENT via Route Bill #${newOrder.orderNumber}`
              },
              update: {
                status: 'PRESENT',
                checkInTime: chkTime
              }
            });
          }
        }

        // Auto check-in Driver
        const drvEmp = await getOrLinkDriverEmployee(lorryId, { create: false });
        if (drvEmp) {
          const drvAtt = await tx.attendance.findFirst({
            where: { employeeId: drvEmp.id, date: { gte: startOfToday } }
          });
          if (!drvAtt || !drvAtt.checkInTime) {
            await tx.attendance.upsert({
              where: { employeeId_date: { employeeId: drvEmp.id, date: startOfToday } },
              create: {
                employeeId: drvEmp.id,
                date: startOfToday,
                status: 'PRESENT',
                checkInTime: chkTime,
                notes: `Auto-verified PRESENT via Route Bill #${newOrder.orderNumber}`
              },
              update: {
                status: 'PRESENT',
                checkInTime: chkTime
              }
            });
          }
        }
      } catch (attErr) {
        console.warn('[HR Attendance Auto-Verification Warning]', attErr);
      }

      // Auto-fulfill linked pre-orders if specified
      if (Array.isArray(req.body.fulfilledPreOrderIds) && req.body.fulfilledPreOrderIds.length > 0) {
        try {
          await tx.preOrder.updateMany({
            where: { id: { in: req.body.fulfilledPreOrderIds } },
            data: {
              status: 'FULFILLED',
              fulfilledOrderId: newOrder.id,
              fulfilledAt: new Date()
            }
          });
        } catch (poErr) {
          console.warn('[PreOrder Fulfill in Lorry Bill] Note:', poErr);
        }
      }

      return {
        ...newOrder,
        previousBillsSettled: settledReceipts,
        totalPreviousBillCollected
      };
    }));

    res.status(201).json(orderResult);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// 5. DAY-END LORRY SETTLEMENT & UNSOLD RETURN TO WAREHOUSE
// ========================================================
// Reconcile loaded vs sold vs returned.
// Any returned unsold stock is credited back to Main Warehouse stock.
app.post('/api/lorries/:id/settle', async (req: Request, res: Response) => {
  const { id: lorryId } = req.params;
  const { loadingId, returns, cashHandover, notes } = req.body;
  // returns: [{ productId: string, returnedQty: number }]

  try {
    const settlementSummary = await prisma.$transaction(async (tx) => {
      const lorry = await tx.lorry.findUniqueOrThrow({
        where: { id: lorryId },
        include: { route: true }
      });

      const loading = await tx.lorryLoading.findUniqueOrThrow({
        where: { id: loadingId },
        include: { items: { include: { product: true } } }
      });
      if (loading.lorryId !== lorryId) {
        throw new Error('This loading sheet belongs to a different lorry.');
      }

      // Claim the loading sheet first: if it is already settled (or another settlement of it
      // is running at the same moment) nothing is changed, so stock can never be returned twice.
      const claim = await tx.lorryLoading.updateMany({
        where: { id: loadingId, status: { not: 'SETTLED' } },
        data: { status: 'SETTLED', settledAt: new Date() }
      });
      if (claim.count === 0) {
        throw new Error(`Loading ${loading.loadingNumber} is already settled. Nothing was changed.`);
      }

      let totalReturned = 0;
      let totalReturnedFree = 0;

      // Process each returned product
      for (const ret of returns || []) {
        const enteredRegular = Math.max(0, parseInt(ret.returnedQty, 10) || 0);
        const enteredFree = Math.max(0, parseInt(ret.returnedFreeQty, 10) || 0);

        // A lorry can only hand back what it is carrying: protects the warehouse from typos.
        const onLorry = await tx.lorryStock.findUnique({
          where: { lorryId_productId: { lorryId, productId: ret.productId } },
          include: { product: true }
        });
        const regularOnLorry = Math.max(0, onLorry?.quantity || 0);
        const freeOnLorry = Math.max(0, onLorry?.freeQuantity || 0);
        const enteredTotal = enteredRegular + enteredFree;
        if (enteredTotal > regularOnLorry + freeOnLorry) {
          const name = onLorry?.product?.name || 'this product';
          throw new Error(
            `Cannot return ${enteredTotal} "${name}": the lorry is only carrying ${regularOnLorry + freeOnLorry} ` +
            `(${regularOnLorry} regular + ${freeOnLorry} free). Please recount and correct it.`
          );
        }
        // Split the returned total the same way the lorry actually holds it (regular vs free issue),
        // so free-issue stock never comes back to the warehouse as sellable stock or vice versa.
        let returnQty = Math.min(enteredRegular, regularOnLorry);
        let returnFreeQty = enteredTotal - returnQty;
        if (returnFreeQty > freeOnLorry) {
          returnFreeQty = freeOnLorry;
          returnQty = enteredTotal - returnFreeQty;
        }

        totalReturned += Math.max(0, returnQty);
        totalReturnedFree += Math.max(0, returnFreeQty);

        // 1. Credit back to Main Warehouse (Regular and Free Issue separately)
        if (returnQty > 0 || returnFreeQty > 0) {
          await tx.product.update({
            where: { id: ret.productId },
            data: {
              currentStock: returnQty > 0 ? { increment: returnQty } : undefined,
              freeStock: returnFreeQty > 0 ? { increment: returnFreeQty } : undefined
            }
          });

          if (returnQty > 0) {
            await tx.stockMovement.create({
              data: {
                productId: ret.productId,
                type: 'LORRY_RETURN',
                quantity: returnQty,
                isFreeIssue: false,
                referenceId: loading.loadingNumber,
                notes: `Unsold regular stock returned from Lorry ${lorry.vehicleNumber}`
              }
            });
          }

          if (returnFreeQty > 0) {
            await tx.stockMovement.create({
              data: {
                productId: ret.productId,
                type: 'LORRY_RETURN',
                quantity: returnFreeQty,
                isFreeIssue: true,
                referenceId: loading.loadingNumber,
                notes: `Unsold free issue stock returned from Lorry ${lorry.vehicleNumber} (Cost: Rs. 0.00)`
              }
            });
          }
        }

        // 2. Update loading item line (returned + calculate discrepancy)
        const itemLine = loading.items.find(i => i.productId === ret.productId);
        if (itemLine) {
          // Units already sent back during the day (e.g. pre-order items a shop rejected) count too
          const earlierReturned = (itemLine.returnedQty || 0) + (itemLine.returnedFreeQty || 0);
          const totalDispatched = itemLine.soldQty + (itemLine.freeQty || 0);
          const totalLoaded = itemLine.loadedQty + (itemLine.loadedFreeQty || 0);
          const discrepancy = totalLoaded - (totalDispatched + earlierReturned + returnQty + returnFreeQty);
          await tx.lorryLoadingItem.update({
            where: { id: itemLine.id },
            data: {
              returnedQty: (itemLine.returnedQty || 0) + returnQty,
              returnedFreeQty: (itemLine.returnedFreeQty || 0) + returnFreeQty,
              discrepancyQty: discrepancy
            }
          });
        }

        // 3. Clear Lorry Floating Stock for settled products
        await tx.lorryStock.upsert({
          where: {
            lorryId_productId: {
              lorryId,
              productId: ret.productId
            }
          },
          update: { quantity: 0, freeQuantity: 0 },
          create: {
            lorryId,
            productId: ret.productId,
            quantity: 0,
            freeQuantity: 0
          }
        });
      }

      // Any other sheet still open for this lorry (two sheets were possible before top-ups were
      // added to the open sheet) is part of the same trip: close it with this settlement.
      await tx.lorryLoading.updateMany({
        where: { lorryId, id: { not: loadingId }, status: { in: ['LOADED', 'IN_TRANSIT'] } },
        data: { status: 'SETTLED', settledAt: new Date() }
      });

      // Mark Loading Sheet as SETTLED
      const settledLoading = await tx.lorryLoading.update({
        where: { id: loadingId },
        data: {
          status: 'SETTLED',
          settledAt: new Date(),
          totalReturnedItems: (loading.totalReturnedItems || 0) + totalReturned + totalReturnedFree,
          // cashCollected keeps the cash billed on the trip; what was handed over is stored next to it,
          // so a shortage stays visible instead of being overwritten
          cashHandedOver: cashHandover !== undefined && Number.isFinite(parseFloat(cashHandover)) ? parseFloat(cashHandover) : null,
          notes: notes?.trim() || loading.notes
        },
        include: {
          lorry: { include: { route: true } },
          items: { include: { product: true } }
        }
      });

      return settledLoading;
    });

    res.json(settlementSummary);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// 5.5 LORRY-TO-LORRY STOCK TRANSFERS & MUTUAL EXCHANGES
// ========================================================

// List recent transfers
app.get('/api/lorries/transfers', async (req: Request, res: Response) => {
  try {
    const { lorryId, limit } = req.query;
    const where: any = {};
    if (lorryId && typeof lorryId === 'string') {
      where.OR = [{ fromLorryId: lorryId }, { toLorryId: lorryId }];
    }

    const transfers = await prisma.lorryStockTransfer.findMany({
      where,
      orderBy: { transferredAt: 'desc' },
      take: limit ? parseInt(limit as string, 10) : 50,
      include: {
        items: true
      }
    });

    const lorryIds = Array.from(new Set(transfers.flatMap(t => [t.fromLorryId, t.toLorryId])));
    const productIds = Array.from(new Set(transfers.flatMap(t => t.items.map(i => i.productId))));

    const [lorries, products] = await Promise.all([
      prisma.lorry.findMany({
        where: { id: { in: lorryIds } },
        select: { id: true, vehicleNumber: true, driverName: true }
      }),
      prisma.product.findMany({
        where: { id: { in: productIds } },
        select: { id: true, name: true, sku: true, unit: true, unitPrice: true }
      })
    ]);

    const lorryMap = new Map(lorries.map(l => [l.id, l]));
    const productMap = new Map(products.map(p => [p.id, p]));

    const enriched = transfers.map(t => ({
      ...t,
      fromLorry: lorryMap.get(t.fromLorryId) || { id: t.fromLorryId, vehicleNumber: 'Unknown', driverName: 'N/A' },
      toLorry: lorryMap.get(t.toLorryId) || { id: t.toLorryId, vehicleNumber: 'Unknown', driverName: 'N/A' },
      items: t.items.map(item => ({
        ...item,
        product: productMap.get(item.productId) || { id: item.productId, name: 'Unknown', sku: '', unit: 'Unit', unitPrice: 0 }
      }))
    }));

    res.json(enriched);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Execute Lorry-to-Lorry Stock Transfer or Mutual Exchange
app.post('/api/lorries/transfer-stock', async (req: Request, res: Response) => {
  const { fromLorryId, toLorryId, items, exchangeItems, notes } = req.body;

  if (!fromLorryId || !toLorryId) {
    return res.status(400).json({ error: 'Both Source and Destination lorries are required.' });
  }

  if (fromLorryId === toLorryId) {
    return res.status(400).json({ error: 'Cannot transfer items to the same lorry.' });
  }

  // The same product on two lines is merged first, so the stock check sees the real total
  const mergeLines = (list: any): any[] => {
    const byProduct = new Map<string, { productId: string; quantity: number; freeQuantity: number }>();
    for (const i of Array.isArray(list) ? list : []) {
      if (!i?.productId) continue;
      const qty = Math.max(0, parseInt(i.quantity, 10) || 0);
      const free = Math.max(0, parseInt(i.freeQuantity, 10) || 0);
      if (qty + free <= 0) continue;
      const cur = byProduct.get(i.productId) || { productId: i.productId, quantity: 0, freeQuantity: 0 };
      cur.quantity += qty;
      cur.freeQuantity += free;
      byProduct.set(i.productId, cur);
    }
    return [...byProduct.values()];
  };
  const forwardItems = mergeLines(items);
  const reverseItems = mergeLines(exchangeItems);

  if (forwardItems.length === 0 && reverseItems.length === 0) {
    return res.status(400).json({ error: 'At least one item must be selected for transfer or exchange.' });
  }

  try {
    const result = await prisma.$transaction(async (tx) => {
      const [fromLorry, toLorry] = await Promise.all([
        tx.lorry.findUniqueOrThrow({ where: { id: fromLorryId }, include: { lorryStocks: true } }),
        tx.lorry.findUniqueOrThrow({ where: { id: toLorryId }, include: { lorryStocks: true } })
      ]);

      const fromStockMap = new Map(fromLorry.lorryStocks.map(s => [s.productId, s]));
      const toStockMap = new Map(toLorry.lorryStocks.map(s => [s.productId, s]));

      // 1. Verify forward stock (From -> To)
      for (const item of forwardItems) {
        const qty = Math.max(0, parseInt(item.quantity, 10) || 0);
        const freeQty = Math.max(0, parseInt(item.freeQuantity, 10) || 0);
        const available = fromStockMap.get(item.productId);
        const availQty = available?.quantity || 0;
        const availFreeQty = available?.freeQuantity || 0;

        const prod = await tx.product.findUnique({ where: { id: item.productId } });
        const prodName = prod?.name || 'Selected product';

        if (qty > availQty) {
          throw new Error(`Lorry ${fromLorry.vehicleNumber} only has ${availQty} units of "${prodName}" available (requested ${qty}).`);
        }
        if (freeQty > availFreeQty) {
          throw new Error(`Lorry ${fromLorry.vehicleNumber} only has ${availFreeQty} free units of "${prodName}" available (requested ${freeQty}).`);
        }
      }

      // 2. Verify reverse stock (To -> From Exchange)
      for (const item of reverseItems) {
        const qty = Math.max(0, parseInt(item.quantity, 10) || 0);
        const freeQty = Math.max(0, parseInt(item.freeQuantity, 10) || 0);
        const available = toStockMap.get(item.productId);
        const availQty = available?.quantity || 0;
        const availFreeQty = available?.freeQuantity || 0;

        const prod = await tx.product.findUnique({ where: { id: item.productId } });
        const prodName = prod?.name || 'Selected product';

        if (qty > availQty) {
          throw new Error(`Lorry ${toLorry.vehicleNumber} only has ${availQty} units of "${prodName}" available (requested ${qty}).`);
        }
        if (freeQty > availFreeQty) {
          throw new Error(`Lorry ${toLorry.vehicleNumber} only has ${availFreeQty} free units of "${prodName}" available (requested ${freeQty}).`);
        }
      }

      // Generate Transfer Number (e.g. TRF-20261120-001)
      const dateStr = slDateCompact();
      const transferNumber = await nextSequence(tx.lorryStockTransfer, 'transferNumber', `TRF-${dateStr}-`, 3);

      // Create Transfer Header Record
      const transfer = await tx.lorryStockTransfer.create({
        data: {
          transferNumber,
          fromLorryId,
          toLorryId,
          notes: notes?.trim() || null,
          transferredAt: new Date()
        }
      });

      // Find active daily loadings
      const [fromLoading, toLoading] = await Promise.all([
        tx.lorryLoading.findFirst({
          where: { lorryId: fromLorryId, status: { in: ['LOADED', 'IN_TRANSIT'] } },
          orderBy: { createdAt: 'desc' }
        }),
        tx.lorryLoading.findFirst({
          where: { lorryId: toLorryId, status: { in: ['LOADED', 'IN_TRANSIT'] } },
          orderBy: { createdAt: 'desc' }
        })
      ]);

      // 3. Apply Forward Transfers (fromLorry -> toLorry)
      for (const item of forwardItems) {
        const qty = Math.max(0, parseInt(item.quantity, 10) || 0);
        const freeQty = Math.max(0, parseInt(item.freeQuantity, 10) || 0);

        // Decrement From Lorry
        await tx.lorryStock.update({
          where: { lorryId_productId: { lorryId: fromLorryId, productId: item.productId } },
          data: {
            quantity: { decrement: qty },
            freeQuantity: { decrement: freeQty }
          }
        });

        // Increment To Lorry
        await tx.lorryStock.upsert({
          where: { lorryId_productId: { lorryId: toLorryId, productId: item.productId } },
          update: {
            quantity: { increment: qty },
            freeQuantity: { increment: freeQty }
          },
          create: {
            lorryId: toLorryId,
            productId: item.productId,
            quantity: qty,
            freeQuantity: freeQty
          }
        });

        // Record Transfer Item
        await tx.lorryStockTransferItem.create({
          data: {
            transferId: transfer.id,
            productId: item.productId,
            direction: 'FORWARD',
            quantity: qty,
            freeQuantity: freeQty
          }
        });

        // Record Stock Movements
        if (qty > 0) {
          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              type: 'LORRY_TRANSFER',
              quantity: -qty,
              isFreeIssue: false,
              referenceId: transferNumber,
              notes: `Transferred from ${fromLorry.vehicleNumber} to ${toLorry.vehicleNumber}`
            }
          });
          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              type: 'LORRY_TRANSFER',
              quantity: qty,
              isFreeIssue: false,
              referenceId: transferNumber,
              notes: `Received by ${toLorry.vehicleNumber} from ${fromLorry.vehicleNumber}`
            }
          });
        }

        // Adjust active loadings so evening settlement balances
        if (toLoading) {
          const existing = await tx.lorryLoadingItem.findFirst({
            where: { loadingId: toLoading.id, productId: item.productId }
          });
          if (existing) {
            await tx.lorryLoadingItem.update({
              where: { id: existing.id },
              data: { loadedQty: { increment: qty }, loadedFreeQty: { increment: freeQty } }
            });
          } else {
            await tx.lorryLoadingItem.create({
              data: {
                loadingId: toLoading.id,
                productId: item.productId,
                loadedQty: qty,
                loadedFreeQty: freeQty,
                soldQty: 0,
                freeQty: 0,
                returnedQty: 0,
                returnedFreeQty: 0,
                discrepancyQty: 0
              }
            });
          }
        }

        if (fromLoading) {
          const existing = await tx.lorryLoadingItem.findFirst({
            where: { loadingId: fromLoading.id, productId: item.productId }
          });
          if (existing) {
            await tx.lorryLoadingItem.update({
              where: { id: existing.id },
              data: {
                loadedQty: { decrement: Math.min(existing.loadedQty, qty) },
                loadedFreeQty: { decrement: Math.min(existing.loadedFreeQty, freeQty) }
              }
            });
          }
        }
      }

      // 4. Apply Reverse Exchange Transfers (toLorry -> fromLorry)
      for (const item of reverseItems) {
        const qty = Math.max(0, parseInt(item.quantity, 10) || 0);
        const freeQty = Math.max(0, parseInt(item.freeQuantity, 10) || 0);

        // Decrement To Lorry
        await tx.lorryStock.update({
          where: { lorryId_productId: { lorryId: toLorryId, productId: item.productId } },
          data: {
            quantity: { decrement: qty },
            freeQuantity: { decrement: freeQty }
          }
        });

        // Increment From Lorry
        await tx.lorryStock.upsert({
          where: { lorryId_productId: { lorryId: fromLorryId, productId: item.productId } },
          update: {
            quantity: { increment: qty },
            freeQuantity: { increment: freeQty }
          },
          create: {
            lorryId: fromLorryId,
            productId: item.productId,
            quantity: qty,
            freeQuantity: freeQty
          }
        });

        // Record Transfer Item
        await tx.lorryStockTransferItem.create({
          data: {
            transferId: transfer.id,
            productId: item.productId,
            direction: 'REVERSE',
            quantity: qty,
            freeQuantity: freeQty
          }
        });

        // Record Stock Movements
        if (qty > 0) {
          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              type: 'LORRY_TRANSFER',
              quantity: -qty,
              isFreeIssue: false,
              referenceId: transferNumber,
              notes: `Exchange item sent from ${toLorry.vehicleNumber} to ${fromLorry.vehicleNumber}`
            }
          });
          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              type: 'LORRY_TRANSFER',
              quantity: qty,
              isFreeIssue: false,
              referenceId: transferNumber,
              notes: `Exchange item received by ${fromLorry.vehicleNumber} from ${toLorry.vehicleNumber}`
            }
          });
        }

        // Adjust active loadings
        if (fromLoading) {
          const existing = await tx.lorryLoadingItem.findFirst({
            where: { loadingId: fromLoading.id, productId: item.productId }
          });
          if (existing) {
            await tx.lorryLoadingItem.update({
              where: { id: existing.id },
              data: { loadedQty: { increment: qty }, loadedFreeQty: { increment: freeQty } }
            });
          } else {
            await tx.lorryLoadingItem.create({
              data: {
                loadingId: fromLoading.id,
                productId: item.productId,
                loadedQty: qty,
                loadedFreeQty: freeQty,
                soldQty: 0,
                freeQty: 0,
                returnedQty: 0,
                returnedFreeQty: 0,
                discrepancyQty: 0
              }
            });
          }
        }

        if (toLoading) {
          const existing = await tx.lorryLoadingItem.findFirst({
            where: { loadingId: toLoading.id, productId: item.productId }
          });
          if (existing) {
            await tx.lorryLoadingItem.update({
              where: { id: existing.id },
              data: {
                loadedQty: { decrement: Math.min(existing.loadedQty, qty) },
                loadedFreeQty: { decrement: Math.min(existing.loadedFreeQty, freeQty) }
              }
            });
          }
        }
      }

      return {
        success: true,
        transferNumber,
        transferId: transfer.id,
        forwardCount: forwardItems.length,
        reverseCount: reverseItems.length
      };
    });

    res.json(result);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// 6. CUSTOMER & CLIENT DIRECTORY
// ========================================================

// List customers
app.get('/api/customers', async (req: Request, res: Response) => {
  try {
    const { search, routeId } = req.query;
    const where: any = {};

    if (search && typeof search === 'string') {
      where.OR = [
        { name: { contains: search } },
        { code: { contains: search } },
        { phone: { contains: search } },
        { companyName: { contains: search } }
      ];
    }

    if (routeId && typeof routeId === 'string' && routeId !== 'ALL') {
      where.routeId = routeId;
    }

    const customers = await prisma.customer.findMany({
      where,
      include: {
        route: true,
        _count: { select: { orders: true, payments: true } }
      },
      orderBy: { name: 'asc' }
    });

    if (customers.length === 0) {
      return res.json([]);
    }

    const customerIds = customers.map(c => c.id);
    const customerOrders = await prisma.order.findMany({
      where: { customerId: { in: customerIds }, status: { not: 'CANCELLED' } },
      select: {
        id: true,
        customerId: true,
        status: true,
        paymentStatus: true,
        paymentMethod: true,
        netTotal: true,
        paidAmount: true,
        balanceAmount: true,
        createdAt: true,
        allocations: {
          select: {
            createdAt: true
          }
        }
      }
    });

    const ordersByCust = new Map<string, any[]>();
    for (const ord of customerOrders) {
      let list = ordersByCust.get(ord.customerId);
      if (!list) {
        list = [];
        ordersByCust.set(ord.customerId, list);
      }
      list.push(ord);
    }

    const currentSettings = getSettings();
    const enriched = customers.map(c => ({
      ...c,
      creditRisk: computeCustomerCreditRisk(c, ordersByCust.get(c.id) || [], currentSettings)
    }));

    res.json(enriched);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Get single customer details with full credit risk and aging
app.get('/api/customers/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const customer = await prisma.customer.findUnique({
      where: { id },
      include: {
        route: true,
        _count: { select: { orders: true, payments: true } }
      }
    });

    if (!customer) {
      return res.status(404).json({ error: 'Customer not found' });
    }

    const customerOrders = await prisma.order.findMany({
      where: { customerId: id, status: { not: 'CANCELLED' } },
      select: {
        id: true,
        customerId: true,
        status: true,
        paymentStatus: true,
        paymentMethod: true,
        netTotal: true,
        paidAmount: true,
        balanceAmount: true,
        createdAt: true,
        allocations: {
          select: {
            createdAt: true
          }
        }
      }
    });

    const currentSettings = getSettings();
    const creditRisk = computeCustomerCreditRisk(customer, customerOrders, currentSettings);

    res.json({
      ...customer,
      creditRisk
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Verify Admin Passcode / PIN for Credit Stop Override
app.post('/api/customers/:id/verify-credit-override', async (req: Request, res: Response) => {
  try {
    const { passcode } = req.body;
    const result = await verifyAdminCreditPasscode(passcode);
    if (!result.authorized) {
      return res.status(403).json({
        authorized: false,
        error: 'Invalid Admin PIN or Password. Credit override rejected.'
      });
    }

    res.json({
      authorized: true,
      authorizedBy: result.authorizedBy,
      name: result.name
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Create customer
app.post('/api/customers', async (req: Request, res: Response) => {
  try {
    const { name, companyName, phone, deliveryAddress, city, routeId, latitude, longitude } = req.body;
    // Prices, discounts and credit limits are set by the office, not by reps in the field.
    const createHeader = req.headers.authorization || '';
    const createSession = createHeader.startsWith('Bearer ') ? await resolveSession(createHeader.slice(7).trim()) : null;
    const canSetTerms = createSession?.role === 'ADMIN' || createSession?.role === 'OFFICE';
    const pricingTier = canSetTerms ? req.body.pricingTier : undefined;
    const discountPercentage = canSetTerms ? req.body.discountPercentage : undefined;
    const creditLimit = canSetTerms ? req.body.creditLimit : undefined;

    if (!name || !phone || !deliveryAddress) {
      return res.status(400).json({ error: 'Name, Phone, and Delivery Address are required.' });
    }

    const code = await nextSequence(prisma.customer, 'code', 'CUST-', 3);

    const customer = await prisma.customer.create({
      data: {
        code,
        name: name.trim(),
        companyName: companyName?.trim() || null,
        phone: phone.trim(),
        deliveryAddress: deliveryAddress.trim(),
        city: city?.trim() || 'Local',
        routeId: routeId || null,
        pricingTier: pricingTier || 'STANDARD',
        discountPercentage: parseFloat(discountPercentage || 0),
        creditLimit: parseFloat(creditLimit || 50000),
        latitude: latitude !== undefined && latitude !== null && !isNaN(parseFloat(latitude)) ? parseFloat(latitude) : null,
        longitude: longitude !== undefined && longitude !== null && !isNaN(parseFloat(longitude)) ? parseFloat(longitude) : null
      },
      include: { route: true }
    });

    res.status(201).json(customer);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Bulk import customers from CSV (supports large sheets like 8,000+ rows cleanly)
app.post('/api/customers/bulk-import', async (req: Request, res: Response) => {
  try {
    const { customers: rows, duplicateMode = 'SKIP' } = req.body;
    if (!Array.isArray(rows) || rows.length === 0) {
      return res.status(400).json({ error: 'No customer rows provided for import.' });
    }

    const [existingCustomers, existingRoutes] = await Promise.all([
      prisma.customer.findMany({ select: { id: true, code: true } }),
      prisma.route.findMany({ select: { id: true, name: true } })
    ]);

    const existingCodeMap = new Map<string, string>();
    existingCustomers.forEach(c => {
      if (c.code) existingCodeMap.set(c.code.trim().toUpperCase(), c.id);
    });

    const routeMap = new Map<string, string>();
    existingRoutes.forEach(r => {
      if (r.name) routeMap.set(r.name.trim().toLowerCase(), r.id);
    });

    // Auto-create any missing routes referenced in the batch
    const newRouteNames = new Set<string>();
    for (const r of rows) {
      const rName = String(r.route || r.routeName || '').trim();
      if (rName && !routeMap.has(rName.toLowerCase())) {
        newRouteNames.add(rName);
      }
    }
    let routeSeq = existingRoutes.length + 1;
    for (const rName of newRouteNames) {
      try {
        const routeCode = `RT-${String(routeSeq++).padStart(3, '0')}-${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
        const createdRoute = await prisma.route.create({ data: { name: rName, code: routeCode } });
        routeMap.set(rName.toLowerCase(), createdRoute.id);
      } catch {
        // Ignore if concurrently created
      }
    }

    const toCreate: any[] = [];
    const toUpdate: Array<{ id: string; data: any }> = [];
    const seenInBatch = new Set<string>();
    let skipped = 0;
    let autoCodeSeq = existingCustomers.length + 1;

    for (const r of rows) {
      const name = String(r.name || '').trim();
      if (!name) {
        skipped++;
        continue;
      }
      let code = String(r.code || '').trim().toUpperCase();
      if (!code) {
        do {
          code = `CUST-${String(autoCodeSeq++).padStart(4, '0')}`;
        } while (existingCodeMap.has(code) || seenInBatch.has(code));
      }
      if (seenInBatch.has(code)) {
        skipped++;
        continue;
      }
      seenInBatch.add(code);

      const city = String(r.city || 'Local').trim() || 'Local';
      const phone = String(r.phone || '-').trim() || '-';
      const deliveryAddress = String(r.deliveryAddress || r.address || city).trim() || city;
      const companyName = r.companyName ? String(r.companyName).trim() || null : null;
      const creditLimit = parseFloat(String(r.creditLimit ?? 50000)) || 50000;
      const rName = String(r.route || r.routeName || '').trim();
      const routeId = rName ? (routeMap.get(rName.toLowerCase()) || null) : null;

      const existingId = existingCodeMap.get(code);
      if (existingId) {
        if (duplicateMode === 'UPDATE') {
          toUpdate.push({
            id: existingId,
            data: { name, companyName, phone, deliveryAddress, city, routeId, creditLimit }
          });
        } else {
          skipped++;
        }
      } else {
        toCreate.push({
          code,
          name,
          companyName,
          phone,
          deliveryAddress,
          city,
          routeId,
          creditLimit
        });
      }
    }

    // Batch insert in chunks of 500
    let createdCount = 0;
    const CHUNK_SIZE = 500;
    for (let i = 0; i < toCreate.length; i += CHUNK_SIZE) {
      const chunk = toCreate.slice(i, i + CHUNK_SIZE);
      const result = await prisma.customer.createMany({ data: chunk });
      createdCount += result.count;
    }

    // Batch updates if requested
    let updatedCount = 0;
    if (toUpdate.length > 0) {
      for (let i = 0; i < toUpdate.length; i += 100) {
        const chunk = toUpdate.slice(i, i + 100);
        await prisma.$transaction(
          chunk.map(u => prisma.customer.update({ where: { id: u.id }, data: u.data }))
        );
        updatedCount += chunk.length;
      }
    }

    res.json({
      success: true,
      createdCount,
      updatedCount,
      skippedCount: skipped,
      message: `Imported ${createdCount} new customers${updatedCount > 0 ? `, updated ${updatedCount}` : ''}${skipped > 0 ? `, skipped ${skipped}` : ''}.`
    });
  } catch (error: any) {
    console.error('Bulk customer import error:', error);
    res.status(400).json({ error: error.message || 'Failed to process bulk customer import.' });
  }
});

// Update customer
app.put('/api/customers/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { name, companyName, phone, deliveryAddress, city, routeId, pricingTier, discountPercentage, creditLimit, latitude, longitude } = req.body;

    // What a shop owes only changes through bills and payments. An admin may still correct it,
    // and that correction is noted, so balances cannot be quietly rewritten from an edit form.
    const header = req.headers.authorization || '';
    const session = header.startsWith('Bearer ') ? await resolveSession(header.slice(7).trim()) : null;
    const canSetTerms = session?.role === 'ADMIN' || session?.role === 'OFFICE';
    let outstandingBalance: number | undefined;
    if (req.body.outstandingBalance !== undefined) {
      if (session?.role !== 'ADMIN') {
        return res.status(403).json({ error: 'Only an administrator can change what a shop owes.' });
      }
      const parsed = parseFloat(req.body.outstandingBalance);
      if (!Number.isFinite(parsed)) {
        return res.status(400).json({ error: 'Enter a valid balance.' });
      }
      outstandingBalance = parsed;
      const before = await prisma.customer.findUnique({ where: { id }, select: { outstandingBalance: true, name: true } });
      console.log(`[Balance Correction] ${before?.name}: ${before?.outstandingBalance} -> ${parsed} by ${session.id}`);
    }

    const updated = await prisma.customer.update({
      where: { id },
      data: {
        name: name?.trim(),
        companyName: companyName?.trim(),
        phone: phone?.trim(),
        deliveryAddress: deliveryAddress?.trim(),
        city: city?.trim(),
        routeId: routeId !== undefined ? routeId : undefined,
        pricingTier: canSetTerms ? pricingTier : undefined,
        discountPercentage: canSetTerms && discountPercentage !== undefined ? parseFloat(discountPercentage) : undefined,
        creditLimit: canSetTerms && creditLimit !== undefined ? parseFloat(creditLimit) : undefined,
        outstandingBalance,
        latitude: latitude !== undefined ? (latitude !== null && !isNaN(parseFloat(latitude)) ? parseFloat(latitude) : null) : undefined,
        longitude: longitude !== undefined ? (longitude !== null && !isNaN(parseFloat(longitude)) ? parseFloat(longitude) : null) : undefined
      },
      include: { route: true }
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Customer order history
app.get('/api/customers/:id/orders', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const orders = await prisma.order.findMany({
      where: { customerId: id },
      include: {
        lorry: true,
        route: true,
        items: { include: { product: true } },
        returns: { include: { product: true } }
      },
      orderBy: { createdAt: 'desc' }
    });
    res.json(orders);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Get unpaid / partially paid bills for a customer (for Bill-to-Bill knock-off)
app.get('/api/customers/:id/unpaid-bills', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const unpaidOrders = await prisma.order.findMany({
      where: {
        customerId: id,
        paymentStatus: { in: ['UNPAID', 'PARTIAL'] },
        status: { not: 'CANCELLED' }
      },
      include: {
        lorry: true,
        route: true,
        items: { include: { product: true } },
        returns: { include: { product: true } },
        allocations: {
          include: { payment: true },
          orderBy: { createdAt: 'desc' }
        }
      },
      orderBy: { createdAt: 'asc' } // Oldest first (FIFO)
    });

    const now = new Date().getTime();
    const formatted = unpaidOrders.map(order => {
      // Dynamic balance calculation if balanceAmount wasn't explicitly populated
      const computedBalance = order.balanceAmount > 0
        ? order.balanceAmount
        : Math.max(0, order.netTotal - (order.paidAmount || 0));
      const daysOpen = Math.floor((now - new Date(order.createdAt).getTime()) / (1000 * 60 * 60 * 24));

      return {
        ...order,
        balanceAmount: computedBalance,
        daysOpen
      };
    });

    res.json(formatted);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Get returnable products for a customer (strictly from completed sales bills)
app.get('/api/customers/:id/returnable-products', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;

    // 1. Fetch completed sales bills for this customer (not cancelled, has items)
    const orders = await prisma.order.findMany({
      where: {
        customerId: id,
        status: { not: 'CANCELLED' },
        items: { some: {} }
      },
      include: {
        items: {
          include: {
            product: true
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });

    // 2. Fetch all returns previously recorded for this customer
    const allCustomerReturns = await prisma.orderReturn.findMany({
      where: {
        order: {
          customerId: id,
          status: { not: 'CANCELLED' }
        }
      }
    });

    // Sum returned quantities per product
    const returnedQtyMap = new Map<string, number>();
    for (const ret of allCustomerReturns) {
      const cur = returnedQtyMap.get(ret.productId) || 0;
      returnedQtyMap.set(ret.productId, cur + ret.quantity);
    }

    // Map of productId -> aggregated info
    const productMap = new Map<string, {
      productId: string;
      product: any;
      latestUnitPrice: number;
      totalPurchasedQty: number;
      totalReturnedQty: number;
      maxReturnableQty: number;
      bills: {
        orderId: string;
        orderNumber: string;
        paperBillNumber: string | null;
        date: string;
        quantity: number;
        freeQuantity: number;
        unitPrice: number;
      }[];
    }>();

    for (const order of orders) {
      for (const item of order.items) {
        if (!item.product) continue;
        const pId = item.productId;
        const existing = productMap.get(pId);
        const billEntry = {
          orderId: order.id,
          orderNumber: order.orderNumber,
          paperBillNumber: order.paperBillNumber || null,
          date: (order.deliveredAt || order.createdAt).toISOString(),
          quantity: item.quantity,
          freeQuantity: item.freeQuantity || 0,
          unitPrice: item.unitPrice
        };

        if (!existing) {
          productMap.set(pId, {
            productId: pId,
            product: item.product,
            latestUnitPrice: item.unitPrice,
            totalPurchasedQty: item.quantity,
            totalReturnedQty: 0,
            maxReturnableQty: 0,
            bills: [billEntry]
          });
        } else {
          existing.totalPurchasedQty += item.quantity;
          existing.bills.push(billEntry);
        }
      }
    }

    const result: any[] = [];
    for (const [pId, entry] of productMap.entries()) {
      const retQty = returnedQtyMap.get(pId) || 0;
      entry.totalReturnedQty = retQty;
      entry.maxReturnableQty = Math.max(0, entry.totalPurchasedQty - retQty);
      // Returns are credited at what the shop actually paid per unit (after discounts), the same
      // figure the bill endpoints cap a return at, so the screen total matches the saved bill.
      const paidAt = await paidUnitPrice(prisma, id, pId);
      if (paidAt !== null) entry.latestUnitPrice = Math.min(entry.latestUnitPrice, paidAt);
      result.push(entry);
    }

    // Sort: items with available returnable qty first, then alphabetically
    result.sort((a, b) => {
      if (a.maxReturnableQty > 0 && b.maxReturnableQty === 0) return -1;
      if (a.maxReturnableQty === 0 && b.maxReturnableQty > 0) return 1;
      return a.product.name.localeCompare(b.product.name);
    });

    res.json(result);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Record customer payment (settles credit balance owed with bill-to-bill knock-off)
app.post('/api/customers/:id/payments', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const {
      amount,
      paymentMethod,
      chequeNumber,
      bankName,
      chequeDate,
      reference,
      notes,
      collectedBy,
      lorryId,
      allocations // optional array of { orderId: string, amount: number }
    } = req.body;

    const payAmount = parseFloat(amount);
    if (isNaN(payAmount) || payAmount <= 0) {
      return res.status(400).json({ error: 'Valid positive payment amount required.' });
    }

    const customer = await prisma.customer.findUniqueOrThrow({
      where: { id },
      include: { route: true }
    });

    // A payment queued offline is sent again if the phone missed the first reply: return the one
    // already saved instead of taking the money twice.
    const offlineRef = typeof reference === 'string' && reference.startsWith('offline_pay_') ? reference.trim() : null;
    if (offlineRef) {
      const already = await prisma.customerPayment.findFirst({
        where: { customerId: id, reference: offlineRef },
        include: { customer: true, lorry: true }
      });
      if (already) {
        return res.status(200).json({ message: `Payment ${already.receiptNumber} was already recorded.`, payment: already, customer: already.customer });
      }
    }

    // Receipt number: RCPT-YYYYMMDD-XXXX (assigned inside the transaction, retried on a clash)
    const dateStr = slDateCompact();

    // Execute in transaction: check + decrement customer balance, create payment receipt,
    // create allocations, update bill balances
    const result = await retryOnNumberConflict(() => prisma.$transaction(async (tx) => {
      // A payment can never be larger than what the shop owes. Checked and deducted in one
      // step, so two payments arriving together cannot both pass the check.
      const deducted = await tx.customer.updateMany({
        where: { id, outstandingBalance: { gte: payAmount - 0.005 } },
        data: { outstandingBalance: { decrement: payAmount } }
      });
      if (deducted.count === 0) {
        const current = await tx.customer.findUnique({ where: { id }, select: { outstandingBalance: true } });
        const owed = Math.max(0, current?.outstandingBalance || 0);
        throw new PaymentRejectedError(
          owed > 0
            ? `Payment of Rs. ${payAmount.toLocaleString()} is more than ${customer.name}'s outstanding balance of Rs. ${owed.toLocaleString()}. Enter Rs. ${owed.toLocaleString()} or less.`
            : `${customer.name} has no outstanding balance, so there is nothing to pay.`
        );
      }

      const receiptNumber = await nextReceiptNumber(tx, dateStr);
      const payment = await tx.customerPayment.create({
        data: {
          receiptNumber,
          customerId: id,
          amount: payAmount,
          paymentMethod: paymentMethod || 'CASH',
          chequeNumber: chequeNumber?.trim() || null,
          bankName: bankName?.trim() || null,
          chequeDate: chequeDate ? new Date(chequeDate) : null,
          chequeStatus: paymentMethod === 'CHEQUE' ? 'PENDING' : null,
          reference: reference?.trim() || null,
          notes: notes?.trim() || null,
          collectedBy: collectedBy?.trim() || null,
          lorryId: lorryId || null
        } as any,
        include: {
          customer: true,
          lorry: true
        }
      });

      // Bill-to-Bill Knock-off Allocation
      let remainingToAllocate = payAmount;
      const allocationRecords = [];

      if (Array.isArray(allocations) && allocations.length > 0) {
        // Specific user-defined allocations
        for (const alloc of allocations) {
          const allocAmt = parseFloat(alloc.amount);
          if (allocAmt <= 0) continue;

          const targetOrder = await tx.order.findUnique({ where: { id: alloc.orderId } });
          if (!targetOrder) continue;
          if (targetOrder.customerId !== id || targetOrder.status === 'CANCELLED') {
            throw new Error(`Bill ${targetOrder.orderNumber} does not belong to this customer or is cancelled, so this payment cannot be put against it.`);
          }

          const currentPaid = targetOrder.paidAmount || 0;
          const currentBal = targetOrder.balanceAmount > 0 ? targetOrder.balanceAmount : Math.max(0, targetOrder.netTotal - currentPaid);
          const applyAmt = Math.min(allocAmt, currentBal);
          const newPaid = currentPaid + applyAmt;
          const newBal = Math.max(0, targetOrder.netTotal - newPaid);
          const newStatus = newBal <= 0 ? 'PAID' : 'PARTIAL';

          const createdAlloc = await tx.billPaymentAllocation.create({
            data: {
              paymentId: payment.id,
              orderId: targetOrder.id,
              amount: applyAmt,
              notes: `Allocated to Bill ${targetOrder.orderNumber}`
            }
          });
          allocationRecords.push(createdAlloc);

          await tx.order.update({
            where: { id: targetOrder.id },
            data: {
              paidAmount: newPaid,
              balanceAmount: newBal,
              // cashReceived stays the cash taken with the bill: a later payment is not that day's cash
              paymentStatus: newStatus
            }
          });
        }
      } else {
        // Automatic FIFO (First-In, First-Out) knock-off against oldest unpaid bills
        const unpaidBills = await tx.order.findMany({
          where: {
            customerId: id,
            paymentStatus: { in: ['UNPAID', 'PARTIAL'] },
            status: { not: 'CANCELLED' }
          },
          orderBy: { createdAt: 'asc' }
        });

        for (const bill of unpaidBills) {
          if (remainingToAllocate <= 0) break;

          const currentPaid = bill.paidAmount || 0;
          const currentBal = bill.balanceAmount > 0 ? bill.balanceAmount : Math.max(0, bill.netTotal - currentPaid);
          if (currentBal <= 0) continue;

          const applyAmt = Math.min(remainingToAllocate, currentBal);
          remainingToAllocate -= applyAmt;

          const newPaid = currentPaid + applyAmt;
          const newBal = Math.max(0, bill.netTotal - newPaid);
          const newStatus = newBal <= 0 ? 'PAID' : 'PARTIAL';

          const createdAlloc = await tx.billPaymentAllocation.create({
            data: {
              paymentId: payment.id,
              orderId: bill.id,
              amount: applyAmt,
              notes: `Auto FIFO knock-off for Bill ${bill.orderNumber}`
            }
          });
          allocationRecords.push(createdAlloc);

          await tx.order.update({
            where: { id: bill.id },
            data: {
              paidAmount: newPaid,
              balanceAmount: newBal,
              paymentStatus: newStatus
            }
          });
        }
      }

      const updatedCustomer = await tx.customer.findUniqueOrThrow({
        where: { id },
        include: { route: true }
      });

      return { payment, allocations: allocationRecords, customer: updatedCustomer };
    }));

    res.status(201).json({
      message: `Payment of ${payAmount} recorded for ${customer.name}. Receipt: ${result.payment.receiptNumber}.`,
      payment: result.payment,
      allocations: result.allocations,
      customer: result.customer
    });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// List customer payment receipts
app.get('/api/customers/:id/payments', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const payments = await prisma.customerPayment.findMany({
      where: { customerId: id },
      include: {
        lorry: true,
        allocations: {
          include: {
            order: {
              select: {
                id: true,
                orderNumber: true,
                netTotal: true,
                paperBillNumber: true
              }
            }
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });
    res.json(payments);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Void / Delete customer payment (restores credit balance and reverses allocations)
app.delete('/api/customer-payments/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const payment = await prisma.customerPayment.findUniqueOrThrow({
      where: { id },
      include: { allocations: true }
    });

    if (payment.paymentMethod === 'RETURN_CREDIT' && String(payment.reference || '').startsWith('CN-')) {
      return res.status(400).json({
        error: `Receipt ${payment.receiptNumber} comes from credit note ${payment.reference}. Cancel that credit note instead.`
      });
    }
    if (payment.paymentMethod === 'RETURN_CREDIT') {
      return res.status(400).json({
        error: `Receipt ${payment.receiptNumber} is return credit from bill ${payment.reference || ''}. Cancel that return bill instead.`
      });
    }

    // A bounced cheque has already been undone (bills reopened, balance restored): deleting it
    // only removes the record, otherwise the shop would be charged a second time.
    const alreadyUndone = payment.paymentMethod === 'CHEQUE' && (payment as any).chequeStatus === 'BOUNCED';

    const change = await prisma.$transaction(async (tx) => {
      const before = await tx.customer.findUnique({ where: { id: payment.customerId }, select: { outstandingBalance: true, returnCreditBalance: true } });
      if (!alreadyUndone) {
        await applyPaymentEffect(tx, payment, -1);
      }
      await tx.billPaymentAllocation.deleteMany({ where: { paymentId: id } });
      await tx.customerPayment.delete({ where: { id } });
      const after = await tx.customer.findUnique({ where: { id: payment.customerId }, select: { outstandingBalance: true, returnCreditBalance: true } });
      return {
        owed: (after?.outstandingBalance || 0) - (before?.outstandingBalance || 0),
        credit: (before?.returnCreditBalance || 0) - (after?.returnCreditBalance || 0)
      };
    });

    // Say what actually changed: a receipt on a cancelled bill sat in the shop's credit, not its balance
    const parts: string[] = [];
    if (change.owed > 0.005) parts.push(`the shop owes Rs. ${change.owed.toFixed(2)} more`);
    if (change.credit > 0.005) parts.push(`Rs. ${change.credit.toFixed(2)} taken off the shop's credit`);
    res.json({
      message: alreadyUndone
        ? `Bounced cheque receipt ${payment.receiptNumber} removed. The balance was already restored when it bounced.`
        : `Payment receipt ${payment.receiptNumber} voided${parts.length ? `: ${parts.join(' and ')}` : ''}.`
    });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// 6.0 CREDIT NOTES (e.g. expired bottles sold on bills made before this system)
// ========================================================
// Office or admin writes one; an office note waits for an admin to approve it. Approving gives the
// credit one of two ways: BALANCE pays down what the shop owes (oldest bills first, any left over
// becomes credit for the next bill), NEXT_BILL adds it to the shop's credit that the next bill takes
// off. Taken-back bottles go to damage / expired stock, never to sellable stock.
const CREDIT_NOTE_INCLUDE = {
  customer: {
    select: {
      id: true, code: true, name: true, phone: true, deliveryAddress: true, city: true,
      outstandingBalance: true, returnCreditBalance: true
    }
  },
  items: { include: { product: { select: { id: true, name: true, sku: true, unit: true } } } }
} as const;

const money2 = (n: number) => Math.round(n * 100) / 100;

async function signedInName(res: Response): Promise<string> {
  const auth = res.locals.auth as AuthSession | undefined;
  if (!auth) return 'Unknown';
  if (auth.kind !== 'user') return 'Lorry';
  const user = await prisma.user.findUnique({ where: { id: auth.id }, select: { fullName: true, username: true } });
  return user?.fullName || user?.username || 'User';
}

async function approveCreditNote(tx: any, noteId: string, approver: string): Promise<void> {
  const note = await tx.creditNote.findUnique({ where: { id: noteId }, include: { items: { include: { product: true } } } });
  if (!note) throw new Error('Credit note not found.');
  if (note.status !== 'PENDING') {
    throw new Error(`This credit note is already ${String(note.status).toLowerCase()}. Refresh the list.`);
  }
  const claim = await tx.creditNote.updateMany({
    where: { id: noteId, status: 'PENDING' },
    data: { status: 'APPROVED', approvedBy: approver, approvedAt: new Date() }
  });
  if (claim.count === 0) throw new Error('This credit note was just approved or changed by someone else. Refresh and try again.');

  const customer = await tx.customer.findUnique({ where: { id: note.customerId } });
  if (!customer) throw new Error('Customer not found.');

  let toBalance = 0;
  let paymentId: string | null = null;
  if (note.applyTo === 'BALANCE') {
    toBalance = await applyReturnCreditToDue(
      tx, customer.id, customer.outstandingBalance || 0, note.totalAmount, slDateCompact(),
      note.noteNumber, null, approver, `Credit note ${note.noteNumber}`
    );
    if (toBalance > 0) {
      const receipt = await tx.customerPayment.findFirst({
        where: { paymentMethod: 'RETURN_CREDIT', reference: note.noteNumber, customerId: customer.id },
        orderBy: { createdAt: 'desc' }
      });
      paymentId = receipt?.id || null;
    }
  }
  const toNextBill = money2(Math.max(0, note.totalAmount - toBalance));
  if (toNextBill > 0) {
    await tx.customer.update({ where: { id: customer.id }, data: { returnCreditBalance: { increment: toNextBill } } });
  }

  if (note.stockReturned) {
    for (const item of note.items) {
      await tx.product.update({ where: { id: item.productId }, data: { damageStock: { increment: item.quantity } } });
      await tx.stockMovement.create({
        data: {
          productId: item.productId,
          type: 'CREDIT_NOTE_RETURN',
          quantity: item.quantity,
          isFreeIssue: false,
          referenceId: note.noteNumber,
          notes: `Taken back from ${customer.name} on credit note ${note.noteNumber} (${note.reason}) - damage / expired stock`
        }
      });
    }
  }

  await tx.creditNote.update({
    where: { id: noteId },
    data: { appliedToBalance: money2(toBalance), addedToNextBill: toNextBill, paymentId }
  });
}

app.get('/api/credit-notes', async (req: Request, res: Response) => {
  try {
    const { status, customerId, search } = req.query;
    const where: any = {};
    if (typeof status === 'string' && status && status !== 'ALL') where.status = status;
    if (typeof customerId === 'string' && customerId) where.customerId = customerId;
    if (typeof search === 'string' && search.trim()) {
      const q = search.trim();
      where.OR = [
        { noteNumber: { contains: q } },
        { oldBillNumber: { contains: q } },
        { customer: { name: { contains: q } } },
        { customer: { code: { contains: q } } }
      ];
    }
    const notes = await prisma.creditNote.findMany({ where, include: CREDIT_NOTE_INCLUDE, orderBy: { createdAt: 'desc' }, take: 500 });
    res.json(notes);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/credit-notes', async (req: Request, res: Response) => {
  try {
    const auth = res.locals.auth as AuthSession | undefined;
    const isAdmin = auth?.role === 'ADMIN';
    const { customerId, applyTo, reason, oldBillNumber, oldBillDate, notes, items, stockReturned } = req.body || {};

    const mode = String(applyTo || 'BALANCE').toUpperCase();
    if (!['BALANCE', 'NEXT_BILL'].includes(mode)) {
      return res.status(400).json({ error: 'Choose how to give the credit: reduce what they owe, or take it off the next bill.' });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Add at least one item to the credit note.' });
    }
    if (items.length > 50) {
      return res.status(400).json({ error: 'A credit note can have up to 50 items.' });
    }
    const ids = items.map((it: any) => String(it?.productId || ''));
    if (ids.some((x: string) => !x)) return res.status(400).json({ error: 'Pick a product on every line.' });
    if (new Set(ids).size !== ids.length) {
      return res.status(400).json({ error: 'Each product can only appear once. Change the quantity instead of adding it twice.' });
    }
    let billDate: Date | null = null;
    if (oldBillDate) {
      billDate = new Date(oldBillDate);
      if (isNaN(billDate.getTime())) return res.status(400).json({ error: 'The old bill date is not valid.' });
      if (billDate.getTime() > Date.now() + 24 * 60 * 60 * 1000) {
        return res.status(400).json({ error: 'The old bill date cannot be in the future.' });
      }
    }
    const reasonText = (typeof reason === 'string' && reason.trim() ? reason.trim() : 'Expired - billed before system').slice(0, 120);
    const billNo = typeof oldBillNumber === 'string' && oldBillNumber.trim() ? oldBillNumber.trim().slice(0, 60) : null;
    const noteText = typeof notes === 'string' && notes.trim() ? notes.trim().slice(0, 500) : null;

    const customer = await prisma.customer.findUnique({ where: { id: String(customerId || '') } });
    if (!customer || customer.code === 'WALK-IN') {
      return res.status(400).json({ error: 'Pick the shop this credit note is for.' });
    }
    const products = await prisma.product.findMany({ where: { id: { in: ids } } });
    const prodMap = new Map(products.map(p => [p.id, p]));

    const lines: Array<{ productId: string; quantity: number; unitPrice: number; total: number }> = [];
    for (const it of items) {
      const prod = prodMap.get(String(it.productId));
      if (!prod) return res.status(400).json({ error: 'One of the products was not found. Refresh and try again.' });
      const qty = Number(it.quantity);
      if (!Number.isInteger(qty) || qty < 1 || qty > 100000) {
        return res.status(400).json({ error: `Enter a whole quantity of at least 1 for "${prod.name}".` });
      }
      const rawPrice = it.unitPrice === undefined || it.unitPrice === null || it.unitPrice === '' ? prod.unitPrice : Number(it.unitPrice);
      if (!Number.isFinite(rawPrice) || rawPrice < 0) {
        return res.status(400).json({ error: `The rate for "${prod.name}" cannot be below zero.` });
      }
      const unitPrice = money2(rawPrice);
      lines.push({ productId: prod.id, quantity: qty, unitPrice, total: money2(qty * unitPrice) });
    }
    const totalAmount = money2(lines.reduce((a, l) => a + l.total, 0));
    if (totalAmount <= 0) return res.status(400).json({ error: 'The credit note total must be more than zero.' });

    const by = await signedInName(res);
    const created = await retryOnNumberConflict(() => prisma.$transaction(async (tx) => {
      const noteNumber = await nextSequence(tx.creditNote, 'noteNumber', `CN-${slDateCompact()}-`, 4);
      const note = await tx.creditNote.create({
        data: {
          noteNumber,
          customerId: customer.id,
          status: 'PENDING',
          applyTo: mode,
          reason: reasonText,
          oldBillNumber: billNo,
          oldBillDate: billDate,
          stockReturned: stockReturned !== false,
          totalAmount,
          notes: noteText,
          createdBy: by,
          items: { create: lines }
        }
      });
      // An administrator's own note needs nobody else to approve it
      if (isAdmin) await approveCreditNote(tx, note.id, by);
      return tx.creditNote.findUnique({ where: { id: note.id }, include: CREDIT_NOTE_INCLUDE });
    }));
    console.log(`[Credit Note] ${created?.noteNumber} for ${customer.name} Rs ${totalAmount} by ${by} (${created?.status})`);
    res.json(created);
  } catch (error: any) {
    console.error('Error creating credit note:', error);
    res.status(400).json({ error: error.message || 'Failed to save the credit note' });
  }
});

app.post('/api/credit-notes/:id/approve', async (req: Request, res: Response) => {
  try {
    if ((res.locals.auth as AuthSession | undefined)?.role !== 'ADMIN') {
      return res.status(403).json({ error: 'Only an administrator can approve a credit note.', code: 'ADMIN_ONLY' });
    }
    const by = await signedInName(res);
    const note = await prisma.$transaction(async (tx) => {
      await approveCreditNote(tx, req.params.id, by);
      return tx.creditNote.findUnique({ where: { id: req.params.id }, include: CREDIT_NOTE_INCLUDE });
    });
    console.log(`[Credit Note Approved] ${note?.noteNumber} by ${by}`);
    res.json(note);
  } catch (error: any) {
    res.status(400).json({ error: error.message || 'Failed to approve the credit note' });
  }
});

app.post('/api/credit-notes/:id/reject', async (req: Request, res: Response) => {
  try {
    if ((res.locals.auth as AuthSession | undefined)?.role !== 'ADMIN') {
      return res.status(403).json({ error: 'Only an administrator can reject a credit note.', code: 'ADMIN_ONLY' });
    }
    const by = await signedInName(res);
    const why = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 200) : '';
    const done = await prisma.creditNote.updateMany({
      where: { id: req.params.id, status: 'PENDING' },
      data: { status: 'REJECTED', rejectReason: why || null, cancelledBy: by, cancelledAt: new Date() }
    });
    if (done.count === 0) return res.status(400).json({ error: 'Only a credit note waiting for approval can be rejected.' });
    const note = await prisma.creditNote.findUnique({ where: { id: req.params.id }, include: CREDIT_NOTE_INCLUDE });
    console.log(`[Credit Note Rejected] ${note?.noteNumber} by ${by}`);
    res.json(note);
  } catch (error: any) {
    res.status(400).json({ error: error.message || 'Failed to reject the credit note' });
  }
});

// Cancel: a waiting note is simply withdrawn (office or admin). An approved one is undone (admin
// only): the paid-down bills reopen, the next-bill credit is taken back and the bottles leave
// damage stock. Refused when the next-bill credit has already been used on a bill.
app.post('/api/credit-notes/:id/cancel', async (req: Request, res: Response) => {
  try {
    const auth = res.locals.auth as AuthSession | undefined;
    const by = await signedInName(res);
    const note = await prisma.$transaction(async (tx) => {
      const cn = await tx.creditNote.findUnique({ where: { id: req.params.id }, include: { items: true, customer: true } });
      if (!cn) throw new Error('Credit note not found.');
      if (cn.status !== 'PENDING' && cn.status !== 'APPROVED') throw new Error('This credit note is already rejected or cancelled.');
      if (cn.status === 'APPROVED') {
        if (auth?.role !== 'ADMIN') throw new Error('Only an administrator can cancel an approved credit note.');
        const creditNow = cn.customer.returnCreditBalance || 0;
        if (cn.addedToNextBill > creditNow + 0.005) {
          throw new Error(`Part of this credit (${cn.addedToNextBill.toFixed(2)}) has already been taken off a bill, so it cannot be cancelled. The shop's credit left is ${creditNow.toFixed(2)}.`);
        }
        if (cn.paymentId) {
          const payment = await tx.customerPayment.findUnique({ where: { id: cn.paymentId } });
          if (payment) {
            await applyPaymentEffect(tx, payment, -1);
            await tx.billPaymentAllocation.deleteMany({ where: { paymentId: payment.id } });
            await tx.customerPayment.delete({ where: { id: payment.id } });
          }
        }
        if (cn.addedToNextBill > 0) {
          await tx.customer.update({ where: { id: cn.customerId }, data: { returnCreditBalance: { decrement: cn.addedToNextBill } } });
        }
        if (cn.stockReturned) {
          for (const item of cn.items) {
            const prod = await tx.product.findUnique({ where: { id: item.productId } });
            const take = Math.min(prod?.damageStock || 0, item.quantity);
            if (take > 0) {
              await tx.product.update({ where: { id: item.productId }, data: { damageStock: { decrement: take } } });
            }
            await tx.stockMovement.create({
              data: {
                productId: item.productId,
                type: 'CREDIT_NOTE_CANCEL',
                quantity: -take,
                isFreeIssue: false,
                referenceId: cn.noteNumber,
                notes: `Credit note ${cn.noteNumber} cancelled - bottles removed from damage / expired stock`
              }
            });
          }
        }
      }
      const done = await tx.creditNote.updateMany({
        where: { id: cn.id, status: cn.status },
        data: { status: 'CANCELLED', cancelledBy: by, cancelledAt: new Date() }
      });
      if (done.count === 0) throw new Error('This credit note was just changed by someone else. Refresh and try again.');
      return tx.creditNote.findUnique({ where: { id: cn.id }, include: CREDIT_NOTE_INCLUDE });
    });
    console.log(`[Credit Note Cancelled] ${note?.noteNumber} by ${by}`);
    res.json(note);
  } catch (error: any) {
    res.status(400).json({ error: error.message || 'Failed to cancel the credit note' });
  }
});

// ========================================================
// 6.1 CHEQUE MANAGEMENT (REP & OFFICE CHEQUES)
// ========================================================

// Get all cheques with search and status filtering
app.get('/api/cheques', async (req: Request, res: Response) => {
  try {
    const { status, search } = req.query;
    const where: any = {
      paymentMethod: 'CHEQUE'
    };

    if (status && status !== 'ALL') {
      where.chequeStatus = status;
    }

    if (search && typeof search === 'string' && search.trim() !== '') {
      const q = search.trim();
      where.OR = [
        { chequeNumber: { contains: q } },
        { bankName: { contains: q } },
        { receiptNumber: { contains: q } },
        { notes: { contains: q } },
        { customer: { name: { contains: q } } },
        { customer: { code: { contains: q } } }
      ];
    }

    const cheques = await prisma.customerPayment.findMany({
      where,
      orderBy: [
        { chequeDate: 'asc' },
        { createdAt: 'desc' }
      ],
      include: {
        customer: {
          include: { route: true }
        },
        lorry: true,
        allocations: {
          include: {
            order: true
          }
        }
      }
    });

    res.json(cheques);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Get Cheque Management statistics & summary KPIs
app.get('/api/cheques/stats', async (_req: Request, res: Response) => {
  try {
    const allCheques = await prisma.customerPayment.findMany({
      where: { paymentMethod: 'CHEQUE' }
    });

    const now = new Date();
    now.setHours(23, 59, 59, 999);

    let pendingCount = 0;
    let pendingAmount = 0;
    let maturedCount = 0;
    let maturedAmount = 0;
    let depositedCount = 0;
    let depositedAmount = 0;
    let clearedCount = 0;
    let clearedAmount = 0;
    let bouncedCount = 0;
    let bouncedAmount = 0;
    let totalCount = allCheques.length;
    let totalAmount = 0;

    for (const chq of allCheques) {
      const amt = chq.amount || 0;
      totalAmount += amt;
      const status = (chq as any).chequeStatus || 'PENDING';

      if (status === 'PENDING') {
        pendingCount++;
        pendingAmount += amt;
        if (chq.chequeDate && new Date(chq.chequeDate) <= now) {
          maturedCount++;
          maturedAmount += amt;
        }
      } else if (status === 'DEPOSITED') {
        depositedCount++;
        depositedAmount += amt;
      } else if (status === 'CLEARED') {
        clearedCount++;
        clearedAmount += amt;
      } else if (status === 'BOUNCED') {
        bouncedCount++;
        bouncedAmount += amt;
      }
    }

    res.json({
      totalCount,
      totalAmount,
      pendingCount,
      pendingAmount,
      maturedCount,
      maturedAmount,
      depositedCount,
      depositedAmount,
      clearedCount,
      clearedAmount,
      bouncedCount,
      bouncedAmount
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Update Cheque status (PENDING, DEPOSITED, CLEARED, BOUNCED)
app.put('/api/cheques/:id/status', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { status, depositBank, depositDate, clearedDate, bounceReason, notes } = req.body;

    if (!['PENDING', 'DEPOSITED', 'CLEARED', 'BOUNCED'].includes(status)) {
      return res.status(400).json({ error: 'Invalid cheque status.' });
    }

    const payment = await prisma.customerPayment.findUniqueOrThrow({
      where: { id },
      include: {
        allocations: {
          include: { order: true }
        },
        customer: true
      }
    });

    const previousStatus = (payment as any).chequeStatus || 'PENDING';

    await prisma.$transaction(async (tx) => {
      const updateData: any = {
        chequeStatus: status
      };

      if (notes !== undefined) updateData.notes = notes;

      if (status === 'DEPOSITED') {
        updateData.depositDate = depositDate ? new Date(depositDate) : new Date();
        if (depositBank) updateData.depositBank = depositBank.trim();
      } else if (status === 'CLEARED') {
        updateData.clearedDate = clearedDate ? new Date(clearedDate) : new Date();
      } else if (status === 'BOUNCED') {
        updateData.bouncedDate = new Date();
        updateData.bounceReason = bounceReason?.trim() || 'Payment bounced / returned by bank';
      }

      // If transition to BOUNCED: reverse order payments and restore customer outstanding credit
      // BOUNCED: reopen the bills it paid and the customer's debt. Bills that were cancelled
      // are skipped (the shop gave those goods back, so a bounced cheque does not make them owed).
      if (status === 'BOUNCED' && previousStatus !== 'BOUNCED') {
        await applyPaymentEffect(tx, payment, -1);
      }

      // Recovering from BOUNCED back to PENDING/DEPOSITED/CLEARED: apply the payment again
      if (previousStatus === 'BOUNCED' && status !== 'BOUNCED') {
        await applyPaymentEffect(tx, payment, 1);
      }

      await tx.customerPayment.update({
        where: { id },
        data: updateData
      });
    });

    const updated = await prisma.customerPayment.findUnique({
      where: { id },
      include: {
        customer: true,
        lorry: true,
        allocations: {
          include: { order: true }
        }
      }
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Update Cheque details (edit Cheque #, bank, maturity date, notes)
app.put('/api/cheques/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { chequeNumber, bankName, chequeDate, notes, depositBank } = req.body;

    const data: any = {};
    if (chequeNumber !== undefined) data.chequeNumber = chequeNumber.trim();
    if (bankName !== undefined) data.bankName = bankName ? bankName.trim() : null;
    if (chequeDate !== undefined) data.chequeDate = chequeDate ? new Date(chequeDate) : null;
    if (notes !== undefined) data.notes = notes ? notes.trim() : null;
    if (depositBank !== undefined) data.depositBank = depositBank ? depositBank.trim() : null;

    const updated = await prisma.customerPayment.update({
      where: { id },
      data,
      include: {
        customer: true,
        lorry: true,
        allocations: {
          include: { order: true }
        }
      }
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// 7. ORDERS & BILL HISTORY
// ========================================================

// List orders with filter
app.get('/api/orders', async (req: Request, res: Response) => {
  try {
    const { status, lorryId, routeId, limit, from, to, startDate, endDate } = req.query;
    const where: any = {};
    if (status && typeof status === 'string' && status !== 'ALL') {
      where.status = status;
    }
    if (lorryId && typeof lorryId === 'string' && lorryId !== 'ALL') {
      where.lorryId = lorryId;
    }
    if (routeId && typeof routeId === 'string' && routeId !== 'ALL') {
      where.routeId = routeId;
    }
    const fromVal = (from || startDate) as string | undefined;
    const toVal = (to || endDate) as string | undefined;
    if (fromVal || toVal) {
      where.createdAt = {};
      if (fromVal) {
        where.createdAt.gte = new Date(fromVal);
      }
      if (toVal) {
        where.createdAt.lte = new Date(toVal);
      }
    }

    const orders = await prisma.order.findMany({
      where,
      include: {
        customer: true,
        lorry: true,
        route: true,
        items: { include: { product: true } },
        returns: { include: { product: true } }
      },
      orderBy: { createdAt: 'desc' },
      take: limit ? parseInt(limit as string, 10) : undefined
    });

    res.json(orders);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Get single order
app.get('/api/orders/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const order = await prisma.order.findUniqueOrThrow({
      where: { id },
      include: {
        customer: true,
        lorry: true,
        route: true,
        items: { include: { product: true } },
        returns: { include: { product: true } }
      }
    });
    res.json(order);
  } catch (error: any) {
    res.status(404).json({ error: 'Order not found' });
  }
});

// Create counter POS order (Direct warehouse sale for Walk-in or direct customers)
app.post('/api/orders', async (req: Request, res: Response) => {
  const {
    customerId,
    walkInName,
    walkInPhone,
    paperBillNumber,
    items: rawItems,
    returnItems,
    notes,
    paymentStatus,
    paymentMethod,
    cashReceived,
    chequeNumber,
    bankName,
    chequeDate,
    lorryId,
    settlePreviousBills
  } = req.body;
  const items: any[] = Array.isArray(rawItems) ? rawItems : [];

  if (lorryId) {
    // Forward to lorry bill entry logic
    return res.redirect(307, `/api/lorries/${lorryId}/bills`);
  }

  if ((!Array.isArray(items) || items.length === 0) && (!Array.isArray(returnItems) || returnItems.length === 0)) {
    return res.status(400).json({ error: 'At least one bill item or return item is required for the bill.' });
  }

  // Idempotency Check by paperBillNumber
  const cleanPaperBill = typeof paperBillNumber === 'string' && paperBillNumber.trim().length > 0 ? paperBillNumber.trim() : null;
  if (cleanPaperBill) {
    try {
      const existingOrder = await prisma.order.findFirst({
        where: {
          paperBillNumber: cleanPaperBill,
          status: { not: 'CANCELLED' }
        },
        include: {
          customer: true,
          items: { include: { product: true } },
          returns: { include: { product: true } }
        }
      });
      if (existingOrder) {
        console.log(`[Idempotency] Direct order with paperBillNumber "${cleanPaperBill}" already exists (${existingOrder.orderNumber}). Returning existing.`);
        return res.json(existingOrder);
      }
    } catch (e) {
      console.warn('[Idempotency] Failed paperBillNumber check in /api/orders', e);
    }
  }

  try {
    const newOrder = await retryOnNumberConflict(() => prisma.$transaction(async (tx) => {
      let customer;
      if (!customerId || customerId === 'walk-in' || customerId === 'WALK-IN') {
        customer = await tx.customer.findUnique({ where: { code: 'WALK-IN' } });
        if (!customer) {
          customer = await tx.customer.create({
            data: {
              code: 'WALK-IN',
              name: walkInName ? `Walk-in: ${walkInName.trim()}` : 'Walk-in Cash Customer',
              companyName: 'Counter Customer',
              phone: walkInPhone?.trim() || '—',
              deliveryAddress: 'Direct Warehouse Sales Counter',
              city: 'Warehouse Counter',
              pricingTier: 'STANDARD',
              discountPercentage: 0.0,
              creditLimit: 0,
              outstandingBalance: 0
            }
          });
        }
      } else {
        customer = await tx.customer.findUniqueOrThrow({ where: { id: customerId } });
      }

      let subtotal = 0;
      let totalItemDiscounts = 0;
      let totalBilledUnits = 0;
      let totalFreeUnits = 0;
      const orderItemsToCreate = [];

      for (const item of items) {
        const product = await tx.product.findUniqueOrThrow({ where: { id: item.productId } });
        const qty = Math.max(0, parseInt(item.quantity, 10) || 0);
        const freeQty = Math.max(0, parseInt(item.freeQuantity, 10) || 0);
        const totalNeeded = qty + freeQty;

        if (qty <= 0 && freeQty <= 0) continue;

        const availableRegular = product.currentStock;
        const availableFree = product.freeStock;
        const totalAvailable = availableRegular + availableFree;

        if (totalAvailable < totalNeeded) {
          throw new Error(
            `Insufficient warehouse stock for "${product.name}". Available: ${availableRegular} regular + ${availableFree} free (${totalAvailable} total), required: ${qty} sold + ${freeQty} free (${totalNeeded} total)`
          );
        }

        const itemUnitPrice = item.unitPrice !== undefined && !isNaN(parseFloat(item.unitPrice)) && parseFloat(item.unitPrice) >= 0
          ? parseFloat(item.unitPrice)
          : product.unitPrice;

        const itemDiscountPercent = item.discountPercent !== undefined && !isNaN(parseFloat(item.discountPercent)) && parseFloat(item.discountPercent) >= 0
          ? parseFloat(item.discountPercent)
          : 0;

        let itemDiscountAmount = item.discountAmount !== undefined && !isNaN(parseFloat(item.discountAmount)) && parseFloat(item.discountAmount) >= 0
          ? parseFloat(item.discountAmount)
          : 0;

        const rawItemGross = itemUnitPrice * qty;
        if (itemDiscountPercent > 0 && itemDiscountAmount === 0) {
          itemDiscountAmount = (rawItemGross * itemDiscountPercent) / 100;
        }
        if (itemDiscountPercent > 100 || itemDiscountAmount > rawItemGross + 0.005) {
          throw new Error(
            `Discount on "${product.name}" (Rs. ${itemDiscountAmount.toLocaleString()}) is more than its line total (Rs. ${rawItemGross.toLocaleString()}). Please correct the discount.`
          );
        }

        const lineTotal = Math.max(0, rawItemGross - itemDiscountAmount);
        subtotal += rawItemGross;
        totalItemDiscounts += itemDiscountAmount;
        totalBilledUnits += qty;
        totalFreeUnits += freeQty;

        orderItemsToCreate.push({
          productId: product.id,
          quantity: qty,
          freeQuantity: freeQty,
          unitPrice: itemUnitPrice,
          discountPercent: itemDiscountPercent,
          discountAmount: itemDiscountAmount,
          lineTotal,
          costPrice: product.costPrice ?? null
        });

        // Deduct from Warehouse Stock (Promotional free units consume freeStock first)
        // Free units come from free stock first. Whatever regular stock cannot cover then comes from
        // free stock too (the total was checked above), so neither bucket can go below zero.
        const freeFirst = Math.min(availableFree, freeQty);
        const regularNeed = qty + (freeQty - freeFirst);
        const deductFromRegular = Math.min(availableRegular, regularNeed);
        const deductFromFree = freeFirst + (regularNeed - deductFromRegular);

        await tx.product.update({
          where: { id: product.id },
          data: {
            currentStock: deductFromRegular > 0 ? { decrement: deductFromRegular } : undefined,
            freeStock: deductFromFree > 0 ? { decrement: deductFromFree } : undefined
          }
        });

        if (deductFromRegular > 0) {
          await tx.stockMovement.create({
            data: {
              productId: product.id,
              type: 'OUTBOUND',
              quantity: -deductFromRegular,
              isFreeIssue: false,
              notes: `Counter sales bill order (Regular stock)`
            }
          });
        }

        if (deductFromFree > 0) {
          await tx.stockMovement.create({
            data: {
              productId: product.id,
              type: 'OUTBOUND',
              quantity: -deductFromFree,
              isFreeIssue: true,
              notes: `Promotional free issue issued on counter sales (Cost: Rs. 0.00)`
            }
          });
        }
      }
      // (An empty bill is refused after returns are processed: a return-only bill is valid.)

      // Process Returns & Damages
      let returnAmount = 0;
      const orderReturnsToCreate: any[] = [];
      const returnedOnThisBill = new Map<string, number>();
      if (Array.isArray(returnItems) && returnItems.length > 0) {
        for (const ret of returnItems) {
          const retQty = parseInt(ret.quantity, 10) || 0;
          if (retQty <= 0) continue;

          const retProduct = await tx.product.findUniqueOrThrow({ where: { id: ret.productId } });

          // STRICT CHECK: a customer can only return what they bought (minus earlier returns,
          // including earlier lines of this same bill)
          if (customer && customer.code !== 'WALK-IN') {
            const alreadyOnThisBill = returnedOnThisBill.get(ret.productId) || 0;
            const returnable = (await remainingReturnableQty(tx, customer.id, ret.productId)) - alreadyOnThisBill;
            if (returnable <= 0) {
              throw new Error(`Cannot return "${retProduct.name}": ${customer.name} has no bought units of this product left to return.`);
            }
            if (retQty > returnable) {
              throw new Error(`Cannot return ${retQty} "${retProduct.name}": ${customer.name} can return at most ${returnable} (bought minus already returned).`);
            }
            returnedOnThisBill.set(ret.productId, alreadyOnThisBill + retQty);
          }
          const askedUnitPrice = ret.unitPrice !== undefined && !isNaN(parseFloat(ret.unitPrice)) && parseFloat(ret.unitPrice) >= 0
            ? parseFloat(ret.unitPrice)
            : retProduct.unitPrice;
          // Never credit a return above what this customer actually paid per unit (after discounts)
          const boughtAt = customer && customer.code !== 'WALK-IN' ? await paidUnitPrice(tx, customer.id, ret.productId) : null;
          const retUnitPrice = boughtAt !== null ? Math.min(askedUnitPrice, boughtAt) : askedUnitPrice;
          const retTotal = retQty * retUnitPrice;
          returnAmount += retTotal;
          const returnType = ret.returnType === 'RESALE' ? 'RESALE' : 'DAMAGE';

          orderReturnsToCreate.push({
            productId: retProduct.id,
            quantity: retQty,
            unitPrice: retUnitPrice,
            total: retTotal,
            returnType,
            reason: ret.reason?.trim() || (returnType === 'DAMAGE' ? 'Market return / Damaged / Expired' : 'Good condition return')
          });

          if (returnType === 'RESALE') {
            // Good condition items returned to inventory (warehouse stock)
            await tx.product.update({
              where: { id: retProduct.id },
              data: { currentStock: { increment: retQty } }
            });
            await tx.stockMovement.create({
              data: {
                productId: retProduct.id,
                type: 'RETURN',
                quantity: retQty,
                isFreeIssue: false,
                referenceId: paperBillNumber?.trim() || null,
                notes: `Counter customer return in good condition (Bill #${paperBillNumber || 'Counter'})`
              }
            });
          } else {
            // Damaged/Expired items tracked in damageStock - never mixed into sellable stock
            await tx.product.update({
              where: { id: retProduct.id },
              data: { damageStock: { increment: retQty } }
            });
            await tx.stockMovement.create({
              data: {
                productId: retProduct.id,
                type: 'DAMAGE_RETURN',
                quantity: retQty,
                isFreeIssue: false,
                referenceId: paperBillNumber?.trim() || null,
                notes: `Counter customer return - Damaged/Expired (Bill #${paperBillNumber || 'Counter'}: ${ret.reason || 'Damage'})`
              }
            });
          }
        }
      }

      if (orderItemsToCreate.length === 0 && orderReturnsToCreate.length === 0) {
        throw new Error('This bill has no items: enter a quantity above 0 for at least one product or return.');
      }

      const reqDiscountAmount = req.body.discountAmount !== undefined ? parseFloat(req.body.discountAmount) : null;
      const reqDiscountPercent = req.body.discountPercentage !== undefined ? parseFloat(req.body.discountPercentage) : null;

      const subtotalAfterItemDiscounts = Math.max(0, subtotal - totalItemDiscounts);
      let billDiscountAmount = 0;
      let finalDiscountPercentage = 0;

      if (reqDiscountAmount !== null && !isNaN(reqDiscountAmount) && reqDiscountAmount >= 0) {
        billDiscountAmount = reqDiscountAmount;
        finalDiscountPercentage = subtotalAfterItemDiscounts > 0 ? (billDiscountAmount / subtotalAfterItemDiscounts) * 100 : 0;
      } else if (reqDiscountPercent !== null && !isNaN(reqDiscountPercent) && reqDiscountPercent >= 0) {
        finalDiscountPercentage = reqDiscountPercent;
        billDiscountAmount = (subtotalAfterItemDiscounts * reqDiscountPercent) / 100;
      } else {
        finalDiscountPercentage = customer.discountPercentage || 0;
        billDiscountAmount = (subtotalAfterItemDiscounts * finalDiscountPercentage) / 100;
      }

      if (billDiscountAmount > subtotalAfterItemDiscounts + 0.005) {
        throw new Error(
          `Bill discount (Rs. ${billDiscountAmount.toLocaleString()}) is more than the bill total after item discounts (Rs. ${subtotalAfterItemDiscounts.toLocaleString()}). Please correct the discount.`
        );
      }
      const totalDiscountAmount = totalItemDiscounts + billDiscountAmount;

      const reqAppliedCredit = req.body.appliedCreditAmount !== undefined ? parseFloat(req.body.appliedCreditAmount) : 0;
      const customerReturnCredit = customer.returnCreditBalance || 0;
      const bottleEx = parseBottleExchange(req.body.bottleExchange);

      const netBeforeCredit = Math.max(0, subtotal - totalDiscountAmount - returnAmount);
      // Never more than the shop holds, nor more than this bill (the rest stays for a later bill)
      const appliedCreditAmount = Math.min(Math.max(0, reqAppliedCredit || 0), customerReturnCredit, netBeforeCredit);
      const netTotal = Math.max(0, netBeforeCredit - appliedCreditAmount) + bottleEx.bottleChargeAmount;

      const isCheque = paymentMethod === 'CHEQUE';
      const paidAmount = isCheque
        ? netTotal
        : paidOnBill(cashReceived !== undefined && cashReceived !== '' ? cashReceived : (paymentMethod === 'CASH' ? netTotal : 0), netTotal);
      // Always worked out from the money actually received; a status sent by the screen is ignored
      const calculatedPaymentStatus = (paidAmount >= netTotal ? 'PAID' : (paidAmount > 0 ? 'PARTIAL' : 'UNPAID'));
      const balanceAmount = Math.max(0, netTotal - paidAmount);

      // Enforce Hard Credit Stop for registered customers if credit/unpaid
      let orderNotes = notes?.trim() || (walkInName ? `Walk-in: ${walkInName}` : 'Warehouse Direct Counter Sale');
      if (customer.code !== 'WALK-IN' && (balanceAmount > 0 || paymentMethod === 'CREDIT')) {
        const unpaidCustomerOrders = await tx.order.findMany({
          where: {
            customerId: customer.id,
            paymentStatus: { in: ['UNPAID', 'PARTIAL'] },
            status: { not: 'CANCELLED' }
          },
          select: {
            createdAt: true,
            netTotal: true,
            paidAmount: true,
            balanceAmount: true
          }
        });

        const sysSettings = getSettings();
        const maxAllowedDays = typeof sysSettings.maxCreditDays === 'number' && sysSettings.maxCreditDays > 0 ? sysSettings.maxCreditDays : 30;
        const nowMs = Date.now();
        const ONE_DAY_MS = 1000 * 60 * 60 * 24;
        let oldestDays = 0;
        for (const uOrder of unpaidCustomerOrders) {
          const dOpen = Math.max(0, Math.floor((nowMs - new Date(uOrder.createdAt).getTime()) / ONE_DAY_MS));
          if (dOpen > oldestDays) oldestDays = dOpen;
        }

        const isOverdue = oldestDays > maxAllowedDays;
        const isExceedLimit = (customer.creditLimit || 0) > 0 && ((customer.outstandingBalance || 0) + balanceAmount) > (customer.creditLimit || 0);

        if (isOverdue || isExceedLimit) {
          const { adminOverridePasscode } = req.body;
          const authCheck = await verifyAdminCreditPasscode(adminOverridePasscode);
          if (!authCheck.authorized) {
            const reason = isOverdue
              ? `Customer has unpaid bills ${oldestDays} days overdue (allowed credit terms: ${maxAllowedDays} days).`
              : `Customer outstanding balance will exceed credit limit (Rs. ${(customer.creditLimit || 0).toLocaleString()}).`;
            throw new Error(`HARD CREDIT STOP: ${reason} Admin Passcode is required to authorize credit sale. Or switch payment to CASH/CHEQUE.`);
          }
          const authTag = `[Credit Override Authorized by ${authCheck.name}]`;
          orderNotes = orderNotes ? `${orderNotes} | ${authTag}` : authTag;
        }
      }

      const todayStr = slDateCompact();
      const isPureReturn = (!Array.isArray(items) || items.length === 0) && returnAmount > 0;
      const isExchangeOrder = Boolean(req.body.isExchangeOrder) || ((Array.isArray(items) && items.length > 0) && (Array.isArray(returnItems) && returnItems.length > 0));
      const orderPrefix = isPureReturn ? 'RET' : (isExchangeOrder ? 'EXC' : 'ORD');
      const orderNumber = await nextSequence(tx.order, 'orderNumber', `${orderPrefix}-${todayStr}-`, 4);

      const createdOrder = await tx.order.create({
        data: {
          orderNumber,
          paperBillNumber: paperBillNumber?.trim() || null,
          customerId: customer.id,
          lorryId: req.body.lorryId || null,
          routeId: req.body.routeId || customer.routeId || null,
          status: 'DELIVERED',
          paymentStatus: calculatedPaymentStatus,
          paymentMethod: paymentMethod || 'CASH',
          chequeNumber: isCheque ? (chequeNumber?.trim() || null) : null,
          bankName: isCheque ? (bankName?.trim() || null) : null,
          chequeDate: isCheque && chequeDate ? new Date(chequeDate) : (isCheque ? new Date() : null),
          subtotal,
          discountPercentage: finalDiscountPercentage,
          discountAmount: totalDiscountAmount,
          taxAmount: 0.0,
          returnAmount,
          appliedCreditAmount,
          isExchangeOrder,
          deliveredBottles: bottleEx.deliveredBottles,
          returnedGoodBottles: bottleEx.returnedGoodBottles,
          damagedBottles: bottleEx.damagedBottles,
          missingBottles: bottleEx.missingCharged,
          retainedBottles: bottleEx.missingRetained,
          bottleChargeAmount: bottleEx.bottleChargeAmount,
          netTotal,
          cashReceived: isCheque ? 0 : paidAmount,
          paidAmount,
          balanceAmount,
          notes: orderNotes,
          items: {
            create: orderItemsToCreate
          },
          returns: {
            create: orderReturnsToCreate
          }
        } as any,
        include: {
          customer: true,
          items: { include: { product: true } },
          returns: { include: { product: true } }
        }
      });

      // Apply Empty Bottle Ledger Transaction
      await applyBottleExchangeTx(tx, customer, bottleEx, createdOrder.id, req.body.lorryId || null, req.body.userId || null);

      // If paid by Cheque, create CustomerPayment for Cheque Management
      if (isCheque && netTotal > 0) {
        const startOfToday = new Date();
        startOfToday.setHours(0, 0, 0, 0);
        const endOfToday = new Date();
        endOfToday.setHours(23, 59, 59, 999);
        const rcptNum: string = await nextReceiptNumber(tx, todayStr);

        const chqPayment = await tx.customerPayment.create({
          data: {
            receiptNumber: rcptNum,
            customerId: customer.id,
            amount: netTotal,
            paymentMethod: 'CHEQUE',
            chequeNumber: chequeNumber?.trim() || `CHQ-${createdOrder.orderNumber}`,
            bankName: bankName?.trim() || null,
            chequeDate: chequeDate ? new Date(chequeDate) : new Date(),
            chequeStatus: 'PENDING',
            notes: `Counter Cheque Payment for ${createdOrder.orderNumber}`,
            collectedBy: 'Warehouse Counter',
            lorryId: null
          } as any
        });

        await tx.billPaymentAllocation.create({
          data: {
            paymentId: chqPayment.id,
            orderId: createdOrder.id,
            amount: netTotal,
            notes: `Counter bill payment via Cheque #${chequeNumber?.trim() || 'N/A'}`
          }
        });
      }

      // Record Stock Movement Outbound
      for (const item of orderItemsToCreate) {
        const totalOut = item.quantity + (item.freeQuantity || 0);
        await tx.stockMovement.create({
          data: {
            productId: item.productId,
            type: 'OUTBOUND',
            quantity: -totalOut,
            referenceId: createdOrder.orderNumber,
            notes: `Counter Sale ${createdOrder.orderNumber} to ${customer.name}${item.freeQuantity ? ` (${item.freeQuantity} free promo)` : ''}`
          }
        });
      }

      // Deduct applied return credit or add surplus return credit to customer's account
      if (appliedCreditAmount > 0 && customer.code !== 'WALK-IN') {
        await tx.customer.update({
          where: { id: customer.id },
          data: { returnCreditBalance: { decrement: appliedCreditAmount } }
        });
      }

      const billGross2 = Math.max(0, subtotal - totalDiscountAmount);
      const surplusReturnCredit2 = Math.max(0, returnAmount - billGross2);
      if (surplusReturnCredit2 > 0 && customer.code !== 'WALK-IN') {
        await tx.customer.update({
          where: { id: customer.id },
          data: { returnCreditBalance: { increment: surplusReturnCredit2 } }
        });
      }

      // If credit given and customer is an account holder
      if (calculatedPaymentStatus !== 'PAID' && customer.code !== 'WALK-IN') {
        const remainingCredit = balanceAmount;
        if (remainingCredit > 0) {
          await tx.customer.update({
            where: { id: customer.id },
            data: { outstandingBalance: { increment: remainingCredit } }
          });
        }
      }

      // Settle previous bills if provided for warehouse direct customer
      const settledReceipts: any[] = [];
      if (Array.isArray(settlePreviousBills) && settlePreviousBills.length > 0 && customer.code !== 'WALK-IN') {
        const startOfToday = new Date();
        startOfToday.setHours(0, 0, 0, 0);
        const endOfToday = new Date();
        endOfToday.setHours(23, 59, 59, 999);

        for (const prevBill of settlePreviousBills) {
          const prevPayAmount = parseFloat(prevBill.amount);
          if (isNaN(prevPayAmount) || prevPayAmount <= 0) continue;

          const targetOrder = await tx.order.findUnique({ where: { id: prevBill.orderId } });
          if (!targetOrder) continue;
          if (targetOrder.customerId !== customer.id || targetOrder.status === 'CANCELLED') {
            throw new Error(`Bill ${targetOrder.orderNumber} does not belong to this customer or is cancelled, so it cannot be cleared on this bill.`);
          }

          const currentPaid = targetOrder.paidAmount || 0;
          const currentBal = targetOrder.balanceAmount > 0
            ? targetOrder.balanceAmount
            : Math.max(0, targetOrder.netTotal - currentPaid);
          const applyAmt = Math.min(prevPayAmount, currentBal);
          if (applyAmt <= 0) continue;

          const rcptNum: string = await nextReceiptNumber(tx, todayStr);

          const paymentReceipt: any = await tx.customerPayment.create({
            data: {
              receiptNumber: rcptNum,
              customerId: customer.id,
              amount: applyAmt,
              paymentMethod: prevBill.paymentMethod || 'CASH',
              notes: `Cleared Previous Bill ${targetOrder.orderNumber} at Sales Counter`,
              collectedBy: 'Warehouse Counter'
            }
          });

          await tx.billPaymentAllocation.create({
            data: {
              paymentId: paymentReceipt.id,
              orderId: targetOrder.id,
              amount: applyAmt,
              notes: `Counter knock-off on ${orderNumber}`
            }
          });

          const updatedPaid = currentPaid + applyAmt;
          const updatedBal = Math.max(0, targetOrder.netTotal - updatedPaid);
          const updatedStatus = updatedBal <= 0 ? 'PAID' : 'PARTIAL';

          await tx.order.update({
            where: { id: targetOrder.id },
            data: {
              paidAmount: updatedPaid,
              balanceAmount: updatedBal,
              paymentStatus: updatedStatus
            }
          });

          await tx.customer.update({
            where: { id: customer.id },
            data: { outstandingBalance: { decrement: applyAmt } }
          });

          settledReceipts.push(paymentReceipt);
        }
      }

      // Auto-verify Store Visit if billed by lorry
      if (req.body.lorryId) {
        try {
          const startOfToday = new Date();
          startOfToday.setHours(0, 0, 0, 0);
          const existingVisit = await tx.customerVisit.findFirst({
            where: {
              customerId: customer.id,
              lorryId: req.body.lorryId,
              date: { gte: startOfToday }
            }
          });

          if (existingVisit) {
            await tx.customerVisit.update({
              where: { id: existingVisit.id },
              data: {
                orderId: createdOrder.id,
                status: 'VERIFIED',
                notes: existingVisit.notes ? `${existingVisit.notes} | Billed ${createdOrder.orderNumber}` : `Billed ${createdOrder.orderNumber}`
              }
            });
          } else {
            await tx.customerVisit.create({
              data: {
                customerId: customer.id,
                lorryId: req.body.lorryId,
                date: new Date(),
                checkInTime: new Date(),
                checkOutTime: new Date(),
                durationMinutes: 5,
                status: 'VERIFIED',
                orderId: createdOrder.id,
                notes: `Order created: ${createdOrder.orderNumber}`
              }
            });
          }
        } catch (visitErr) {
          console.warn('[Visit Verify] Note:', visitErr);
        }
      }

      // (No attendance auto check-in here: bills with a lorry are handled by /lorries/:id/bills,
      // which checks in the rep and driver. A counter sale has no rep or driver to mark present.)

      // Auto-fulfill linked pre-orders if specified
      if (Array.isArray(req.body.fulfilledPreOrderIds) && req.body.fulfilledPreOrderIds.length > 0) {
        try {
          await tx.preOrder.updateMany({
            where: { id: { in: req.body.fulfilledPreOrderIds } },
            data: {
              status: 'FULFILLED',
              fulfilledOrderId: createdOrder.id,
              fulfilledAt: new Date()
            }
          });
        } catch (poErr) {
          console.warn('[PreOrder Fulfill in POS Order] Note:', poErr);
        }
      }

      return {
        ...createdOrder,
        previousBillsSettled: settledReceipts
      };
    }));

    res.status(201).json(newOrder);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Cancel a bill inside a transaction: stock back (to the lorry while its trip is open, else the
// warehouse), money and cheques undone, bottle exchange reversed. existing = the order with items,
// returns, customer and allocations (with payment). Notes for the user are pushed to cancellationNotes.
async function cancelBillInTx(tx: any, existing: any, cancellationNotes: string[]) {
  const id = existing.id;
  // Claim the bill first, so two cancellations at the same moment cannot both run.
  const claim = await tx.order.updateMany({
    where: { id, status: { not: 'CANCELLED' } },
    data: { status: 'CANCELLED' }
  });
  if (claim.count === 0) {
    throw new Error(`Bill ${existing.orderNumber} is already cancelled.`);
  }

  const isWalkIn = existing.customer.code === 'WALK-IN';

  // The lorry trip this bill belongs to, if that trip is still open. Once the lorry has been
  // settled its stock is back in the warehouse, so cancelled goods go to the warehouse too.
  const openLoading = existing.lorryId
    ? await tx.lorryLoading.findFirst({
        where: {
          lorryId: existing.lorryId,
          status: { in: ['LOADED', 'IN_TRANSIT'] },
          date: { lte: existing.createdAt }
        },
        orderBy: { date: 'desc' },
        include: { items: true }
      })
    : null;

  // 1. Sold goods come back (regular and free issue kept apart)
  for (const item of existing.items) {
    const qty = item.quantity || 0;
    const free = item.freeQuantity || 0;
    if (qty + free <= 0) continue;

    if (openLoading) {
      await tx.lorryStock.upsert({
        where: { lorryId_productId: { lorryId: existing.lorryId!, productId: item.productId } },
        update: { quantity: { increment: qty }, freeQuantity: { increment: free } },
        create: { lorryId: existing.lorryId!, productId: item.productId, quantity: qty, freeQuantity: free }
      });
      const line = openLoading.items.find((li: any) => li.productId === item.productId);
      if (line) {
        await tx.lorryLoadingItem.update({
          where: { id: line.id },
          data: {
            soldQty: Math.max(0, line.soldQty - qty),
            freeQty: Math.max(0, (line.freeQty || 0) - free)
          }
        });
        line.soldQty = Math.max(0, line.soldQty - qty);
        line.freeQty = Math.max(0, (line.freeQty || 0) - free);
      }
    } else {
      await tx.product.update({
        where: { id: item.productId },
        data: {
          currentStock: qty > 0 ? { increment: qty } : undefined,
          freeStock: free > 0 ? { increment: free } : undefined
        }
      });
    }

    await tx.stockMovement.create({
      data: {
        productId: item.productId,
        type: 'RETURN',
        quantity: qty + free,
        referenceId: existing.orderNumber,
        notes: `Bill cancelled; ${qty} sold${free ? ` + ${free} free` : ''} back to ${openLoading ? 'the lorry' : 'the warehouse'}`
      }
    });
  }

  // 2. Goods the customer returned on this bill go back to them (out of stock again)
  for (const ret of existing.returns) {
    const isResale = ret.returnType === 'RESALE';
    await tx.product.update({
      where: { id: ret.productId },
      data: isResale
        ? { currentStock: { decrement: ret.quantity } }
        : { damageStock: { decrement: ret.quantity } }
    });
    await tx.stockMovement.create({
      data: {
        productId: ret.productId,
        type: isResale ? 'RETURN' : 'DAMAGE_RETURN',
        quantity: -ret.quantity,
        referenceId: existing.orderNumber,
        notes: `Bill cancelled; customer return of ${ret.quantity} reversed`
      }
    });
  }

  // 3. Money
  let billTimeCheque = 0;   // cheque taken with this bill
  let laterReceipts = 0;    // receipts paid against this bill afterwards (real money)
  let liveAllocated = 0;    // all allocations except bounced cheques (those already reopened the bill)
  for (const alloc of existing.allocations) {
    const p: any = alloc.payment;
    const bounced = p.paymentMethod === 'CHEQUE' && p.chequeStatus === 'BOUNCED';
    if (!bounced) liveAllocated += alloc.amount;
    const isBillCheque = isBillTimeCheque(p, existing.orderNumber);
    if (isBillCheque) {
      billTimeCheque += alloc.amount;
      if (!p.chequeStatus || p.chequeStatus === 'PENDING' || p.chequeStatus === 'DEPOSITED') {
        // Not cashed yet: the cheque is void with the bill
        await tx.billPaymentAllocation.deleteMany({ where: { paymentId: p.id } });
        await tx.customerPayment.delete({ where: { id: p.id } });
        cancellationNotes.push(`Cheque ${p.chequeNumber || ''} (receipt ${p.receiptNumber}) voided with the bill - hand it back to the shop.`);
      } else if (p.chequeStatus === 'CLEARED') {
        laterReceipts += alloc.amount;
      }
    } else if (!bounced) {
      laterReceipts += alloc.amount;
    }
  }
  const billTimeCash = Math.max(0, (existing.paidAmount || 0) - liveAllocated);

  if (!isWalkIn) {
    // a. Whatever is still unpaid on this bill is no longer owed
    const stillOwed = existing.balanceAmount > 0
      ? existing.balanceAmount
      : (existing.paymentStatus === 'UNPAID' ? existing.netTotal : 0);

    // b. Return credit this bill used is given back; return credit it created is taken back
    const billGross = Math.max(0, existing.subtotal - existing.discountAmount);
    const returnCreditReceipts = await tx.customerPayment.findMany({
      where: { paymentMethod: 'RETURN_CREDIT', reference: existing.orderNumber, customerId: existing.customerId }
    });
    const appliedToDue = returnCreditReceipts.reduce((a: number, p: any) => a + p.amount, 0);
    const createdCredit = Math.max(0, Math.max(0, (existing.returnAmount || 0) - billGross) - appliedToDue);

    // c. A return that paid down older bills: undo that (those bills are owed again)
    for (const rc of returnCreditReceipts) {
      await applyPaymentEffect(tx, rc, -1);
      await tx.billPaymentAllocation.deleteMany({ where: { paymentId: rc.id } });
      await tx.customerPayment.delete({ where: { id: rc.id } });
    }

    const cust = await tx.customer.findUniqueOrThrow({ where: { id: existing.customerId } });
    let credit = (cust.returnCreditBalance || 0) + (existing.appliedCreditAmount || 0) + laterReceipts;
    const takeBack = Math.min(credit, createdCredit);
    credit -= takeBack;
    const owedAgain = createdCredit - takeBack; // credit already spent: owed back

    await tx.customer.update({
      where: { id: existing.customerId },
      data: {
        outstandingBalance: { increment: owedAgain - stillOwed },
        returnCreditBalance: credit
      }
    });
    if (laterReceipts > 0) {
      cancellationNotes.push(`Rs. ${laterReceipts.toFixed(2)} already paid on this bill was added to the shop's return credit for its next bill.`);
    }

    // d. Empty bottles exchanged on this bill
    const bottleDelta =
      (existing.deliveredBottles || 0) -
      (existing.returnedGoodBottles || 0) -
      (existing.damagedBottles || 0) -
      (existing.missingBottles || 0);
    if (bottleDelta !== 0 || (existing.retainedBottles || 0) > 0) {
      const newBottleBal = Math.max(0, (cust.emptyBottleBalance || 0) - bottleDelta);
      await tx.customer.update({ where: { id: existing.customerId }, data: { emptyBottleBalance: newBottleBal } });
      await tx.customerBottleTransaction.create({
        data: {
          customerId: existing.customerId,
          orderId: existing.id,
          lorryId: existing.lorryId,
          type: 'ORDER_CANCEL',
          deliveredFulls: -(existing.deliveredBottles || 0),
          returnedGood: -(existing.returnedGoodBottles || 0),
          damagedBottles: -(existing.damagedBottles || 0),
          missingCharged: -(existing.missingBottles || 0),
          totalFeeCharged: -(existing.bottleChargeAmount || 0),
          balanceAfter: newBottleBal,
          notes: `Bill ${existing.orderNumber} cancelled; bottle exchange reversed`
        }
      });
    }
  }

  // 4. The lorry's day totals (only while that trip is still open)
  if (openLoading) {
    const soldUnits = existing.items.reduce((a: number, i: any) => a + (i.quantity || 0), 0);
    const freeUnits = existing.items.reduce((a: number, i: any) => a + (i.freeQuantity || 0), 0);
    const creditGivenOnBill = Math.max(0, existing.netTotal - billTimeCash - billTimeCheque);
    await tx.lorryLoading.update({
      where: { id: openLoading.id },
      data: {
        totalSoldItems: Math.max(0, openLoading.totalSoldItems - soldUnits),
        totalFreeItems: Math.max(0, (openLoading.totalFreeItems || 0) - freeUnits),
        totalSalesAmount: Math.max(0, openLoading.totalSalesAmount - existing.netTotal),
        cashCollected: Math.max(0, openLoading.cashCollected - billTimeCash),
        creditGiven: Math.max(0, openLoading.creditGiven - creditGivenOnBill)
      }
    });
    if (billTimeCash > 0) {
      cancellationNotes.push(`Rs. ${billTimeCash.toFixed(2)} cash on this bill was taken off the lorry's expected cash.`);
    }
  } else if (billTimeCash > 0) {
    cancellationNotes.push(`Rs. ${billTimeCash.toFixed(2)} cash was received on this bill. Refund it to the shop if it has not been already.`);
  }
}

// The cheque taken with the bill itself: route/counter bills note "... Payment for <bill>",
// pre-order bills note "Cheque for bill <bill> (Pre-Order ...)".
function isBillTimeCheque(p: { paymentMethod: string; notes: string | null }, orderNumber: string) {
  return p.paymentMethod === 'CHEQUE' && typeof p.notes === 'string' && (
    p.notes.endsWith(`Payment for ${orderNumber}`) ||
    p.notes.startsWith(`Cheque for bill ${orderNumber} (Pre-Order `)
  );
}

// How a bill's money splits the way a bill cancel counts it: cash taken with the bill, and what was
// paid on it afterwards (that becomes shop credit when the bill is cancelled).
function billMoneySplit(order: { orderNumber: string; paidAmount: number; allocations: { amount: number; payment: any }[] }) {
  let liveAllocated = 0;
  let laterPaid = 0;
  for (const a of order.allocations) {
    const p = a.payment;
    const bounced = p.paymentMethod === 'CHEQUE' && p.chequeStatus === 'BOUNCED';
    if (!bounced) liveAllocated += a.amount;
    if (isBillTimeCheque(p, order.orderNumber)) {
      if (p.chequeStatus === 'CLEARED') laterPaid += a.amount;
    } else if (!bounced) {
      laterPaid += a.amount;
    }
  }
  return { billTimeCash: Math.max(0, (order.paidAmount || 0) - liveAllocated), laterPaid };
}

// Update order status
app.patch('/api/orders/:id/status', async (req: Request, res: Response) => {
  const { id } = req.params;
  const { status } = req.body;

  if (!['PENDING', 'DELIVERED', 'CANCELLED'].includes(status)) {
    return res.status(400).json({ error: 'Unknown bill status.' });
  }

  try {
    const cancellationNotes: string[] = [];
    const updated = await prisma.$transaction(async (tx) => {
      const existing = await tx.order.findUniqueOrThrow({
        where: { id },
        include: {
          items: true,
          returns: true,
          customer: true,
          allocations: { include: { payment: true } }
        }
      });

      // Cancelling is final: reopening a cancelled bill would not take the stock and money
      // back out again, and cancelling it a second time would return everything twice.
      if (existing.status === 'CANCELLED') {
        throw new Error(
          status === 'CANCELLED'
            ? `Bill ${existing.orderNumber} is already cancelled.`
            : `Bill ${existing.orderNumber} is cancelled and cannot be reopened. Enter a new bill instead.`
        );
      }

      if (status === 'CANCELLED') {
        await cancelBillInTx(tx, existing, cancellationNotes);
      }

      return await tx.order.update({
        where: { id },
        data: {
          status,
          deliveredAt: status === 'DELIVERED' ? new Date() : existing.deliveredAt
        },
        include: { customer: true, lorry: true, route: true, items: { include: { product: true } } }
      });
    });

    res.json({ ...updated, cancellationNotes });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// 7.1 PRE-ORDERS / OUT-OF-STOCK ADVANCE BOOKINGS
// ========================================================

// GET stock availability for Step 1 Pre-Order (current warehouse stock minus already-reserved PENDING pre-orders)
app.get('/api/pre-orders/stock-availability', async (_req: Request, res: Response) => {
  try {
    const [products, pendingItems] = await Promise.all([
      prisma.product.findMany({ where: { isRawMaterial: false } }),
      prisma.preOrderItem.findMany({
        where: { preOrder: { status: 'PENDING' } },
        select: { productId: true, quantity: true }
      })
    ]);

    const reservedMap = new Map<string, number>();
    for (const item of pendingItems) {
      reservedMap.set(item.productId, (reservedMap.get(item.productId) || 0) + item.quantity);
    }

    const availability = products.map(p => {
      const reservedQty = reservedMap.get(p.id) || 0;
      const availableForPreOrder = Math.max(0, p.currentStock - reservedQty);
      return {
        productId: p.id,
        currentStock: p.currentStock,
        reservedQty,
        availableForPreOrder
      };
    });

    res.json(availability);
  } catch (error: any) {
    console.error('Error fetching pre-order stock availability:', error);
    res.status(500).json({ error: error.message || 'Failed to fetch stock availability' });
  }
});

// GET all pre-orders (with filters for status, customer, route, search)
app.get('/api/pre-orders', async (req: Request, res: Response) => {
  try {
    const { status, customerId, routeId, search } = req.query;

    const where: any = {};
    // A sales rep only ever sees the pre-orders they took themselves
    const auth = res.locals.auth as AuthSession | undefined;
    if (auth?.kind === 'user' && auth.role === 'REP') {
      where.userId = auth.id;
    }
    if (status && status !== 'ALL') {
      where.status = status as string;
    }
    if (customerId) {
      where.customerId = customerId as string;
    }
    if (routeId) {
      where.customer = { routeId: routeId as string };
    }
    if (search && typeof search === 'string' && search.trim()) {
      const q = search.trim();
      where.OR = [
        { preOrderNumber: { contains: q } },
        { customer: { name: { contains: q } } },
        { customer: { code: { contains: q } } },
        { items: { some: { product: { name: { contains: q } } } } },
        { items: { some: { product: { sku: { contains: q } } } } }
      ];
    }

    const preOrders = await prisma.preOrder.findMany({
      where,
      include: {
        customer: {
          include: {
            route: true
          }
        },
        lorry: true,
        items: {
          include: {
            product: {
              include: {
                lorryStocks: true
              }
            }
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });

    // Lookup users who took the pre-orders
    const userIds = Array.from(new Set(preOrders.map(po => po.userId).filter((id): id is string => Boolean(id))));
    const users = userIds.length > 0
      ? await prisma.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, fullName: true, username: true, role: true }
        })
      : [];
    const userMap = new Map(users.map(u => [u.id, u]));

    // Compute UI summary metadata for each pre-order
    const formatted = preOrders.map(po => {
      const totalItemsCount = po.items.reduce((sum, item) => sum + item.quantity, 0);
      const itemsSubtotal = po.items.reduce((sum, item) => sum + item.lineTotal, 0);
      const totalEstimatedValue = Math.max(0, itemsSubtotal - (po.discountAmount || 0));

      // Stock availability in central warehouse
      const hasAvailableStock = po.items.length > 0 && po.items.every(item => item.product.currentStock >= item.quantity);

      const takenByUser = po.userId ? (userMap.get(po.userId) || null) : null;
      const takenByName = takenByUser?.fullName || takenByUser?.username || (po.source === 'OFFICE' ? 'Office' : 'Rep');

      return {
        ...po,
        totalItemsCount,
        totalEstimatedValue,
        hasAvailableStock,
        takenByUser,
        takenByName
      };
    });

    res.json(formatted);
  } catch (error: any) {
    console.error('Error fetching pre-orders:', error);
    res.status(500).json({ error: error.message || 'Failed to fetch pre-orders' });
  }
});

// GET pending pre-orders for a specific customer
app.get('/api/customers/:id/pre-orders', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { status = 'PENDING', lorryId } = req.query;

    const where: any = { customerId: id };
    if (status && status !== 'ALL') {
      where.status = status as string;
    }

    const preOrders = await prisma.preOrder.findMany({
      where,
      include: {
        customer: true,
        lorry: true,
        items: {
          include: {
            product: {
              include: {
                lorryStocks: true
              }
            }
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });

    // Annotate stock availability for lorry or warehouse
    const annotated = preOrders.map(po => {
      let isReady = true;
      const itemsWithStock = po.items.map(item => {
        let availableQty = 0;
        if (lorryId && typeof lorryId === 'string') {
          const lStock = item.product.lorryStocks?.find(ls => ls.lorryId === lorryId);
          availableQty = lStock?.quantity || 0;
        } else {
          availableQty = item.product.currentStock;
        }

        const isItemInStock = availableQty >= item.quantity;
        if (!isItemInStock) isReady = false;

        return {
          ...item,
          availableQty,
          isItemInStock
        };
      });

      return {
        ...po,
        items: itemsWithStock,
        totalItemsCount: po.items.reduce((sum, item) => sum + item.quantity, 0),
        totalEstimatedValue: po.items.reduce((sum, item) => sum + item.lineTotal, 0),
        hasAvailableStock: isReady
      };
    });

    res.json(annotated);
  } catch (error: any) {
    console.error('Error fetching customer pre-orders:', error);
    res.status(500).json({ error: error.message || 'Failed to fetch customer pre-orders' });
  }
});

// POST create a pre-order (Step 1: Stock-checked booking from RepBilling, BillEntry, or Admin)
// Is this shop allowed new credit / pre-orders right now? (used by the rep app before a pre-order)
app.get('/api/customers/:id/credit-status', async (req: Request, res: Response) => {
  try {
    const status = await getCustomerCreditStatus(req.params.id);
    if (!status) return res.status(404).json({ error: 'Shop not found.' });
    res.json(status);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

/**
 * Pre-order lines from the items sent by the app: checks the quantity against stock that is
 * still free (warehouse stock minus other waiting pre-orders) and works out each line total.
 * A line discount in rupees wins over a percentage. Used when a pre-order is made and edited.
 */
function buildPreOrderLines(
  items: any[],
  prodMap: Map<string, { id: string; name: string; unit: string; unitPrice: number; currentStock: number }>,
  reservedMap: Map<string, number>,
  stockPlace: 'warehouse' | 'lorry' = 'warehouse'
) {
  return items.map((i: any) => {
    const p = prodMap.get(i.productId);
    if (!p) {
      throw new Error(`Product not found: ${i.productId}`);
    }
    const quantity = parseInt(i.quantity, 10) || 0;
    if (quantity <= 0) {
      throw new Error(`Quantity for "${p.name}" must be at least 1.`);
    }
    const alreadyReserved = reservedMap.get(p.id) || 0;
    const availableStock = Math.max(0, p.currentStock - alreadyReserved);
    if (quantity > availableStock) {
      throw new Error(stockPlace === 'lorry'
        ? `Not enough "${p.name}" on the lorry and in the warehouse. This order can take up to ${availableStock} ${p.unit}, requested: ${quantity}.`
        : `Insufficient stock for "${p.name}". Available for pre-order: ${availableStock} ${p.unit}, requested: ${quantity}.`);
    }
    // Track cumulative reservation within the same order
    reservedMap.set(p.id, alreadyReserved + quantity);

    const priceIn = typeof i.unitPrice === 'number' ? i.unitPrice : parseFloat(i.unitPrice);
    if (Number.isFinite(priceIn) && priceIn < 0) {
      throw new Error(`The price for "${p.name}" cannot be below zero.`);
    }
    const unitPrice = Number.isFinite(priceIn) && priceIn >= 0 ? priceIn : (p.unitPrice || 0);
    const gross = unitPrice * quantity;
    const discPct = Math.max(0, Math.min(100, parseFloat(i.discountPercent || 0) || 0));
    const rawDiscAmt = parseFloat(i.discountAmount || 0) || 0;
    const discAmt = rawDiscAmt > 0 ? Math.min(gross, rawDiscAmt) : (discPct > 0 ? (gross * discPct) / 100 : 0);
    const lineTotal = Math.max(0, gross - discAmt);

    return {
      productId: i.productId,
      quantity,
      deliveredQty: 0,
      rejectedQty: 0,
      unitPrice,
      discountPercent: rawDiscAmt > 0 ? 0 : discPct,
      discountAmount: discAmt,
      lineTotal
    };
  });
}

/** Whole-bill discount on a pre-order: rupees win over a percentage, never more than the bill. */
function preOrderBillDiscount(lines: { lineTotal: number }[], discountPercentage: any, discountAmount: any) {
  const itemsSubtotal = lines.reduce((s, it) => s + it.lineTotal, 0);
  const billDiscPct = Math.max(0, Math.min(100, parseFloat(discountPercentage || 0) || 0));
  const rawBillDiscAmt = parseFloat(discountAmount || 0) || 0;
  const billDiscAmt = rawBillDiscAmt > 0 ? Math.min(itemsSubtotal, rawBillDiscAmt) : (billDiscPct > 0 ? (itemsSubtotal * billDiscPct) / 100 : 0);
  return { billDiscPct: rawBillDiscAmt > 0 ? 0 : billDiscPct, billDiscAmt };
}

app.post('/api/pre-orders', async (req: Request, res: Response) => {
  try {
    const { customerId, lorryId, routeId, deliveryDate, source = 'REP', discountPercentage = 0, discountAmount = 0, notes, items } = req.body;
    // Who took the pre-order decides whose sale it becomes once delivered: a rep login is always itself
    const poAuth = res.locals.auth as AuthSession | undefined;
    const userId = poAuth?.kind === 'user' && poAuth.role === 'REP' ? poAuth.id : req.body.userId;

    if (!customerId) {
      return res.status(400).json({ error: 'Customer is required to take a pre-order.' });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'At least one item is required for a pre-order.' });
    }

    // A shop that is credit blocked (bills too old, or over its credit limit) must pay first
    const creditStatus = await getCustomerCreditStatus(customerId);
    if (creditStatus?.isCreditBlocked) {
      return res.status(403).json({ error: creditStatus.message, code: 'CREDIT_BLOCKED', creditStatus });
    }

    const createdPreOrder = await prisma.$transaction(async (tx) => {
      // 1. Fetch customer to resolve routeId
      const customer = await tx.customer.findUniqueOrThrow({ where: { id: customerId } });

      // 2. Generate unique sequential preOrderNumber (e.g. PRE-20261122-0001)
      const dateStr = slDateCompact();
      const preOrderNumber = await nextSequence(tx.preOrder, 'preOrderNumber', `PRE-${dateStr}-`, 4);

      // 3. Fetch products & existing PENDING pre-order reservations to enforce stock-only booking
      const productIds = items.map((i: any) => i.productId);
      const [prods, pendingItems] = await Promise.all([
        tx.product.findMany({ where: { id: { in: productIds } } }),
        tx.preOrderItem.findMany({
          where: {
            productId: { in: productIds },
            preOrder: { status: 'PENDING' }
          },
          select: { productId: true, quantity: true }
        })
      ]);
      const prodMap = new Map(prods.map(p => [p.id, p]));
      const reservedMap = new Map<string, number>();
      for (const pi of pendingItems) {
        reservedMap.set(pi.productId, (reservedMap.get(pi.productId) || 0) + pi.quantity);
      }

      const preOrderItemsData = buildPreOrderLines(items, prodMap, reservedMap);
      const { billDiscPct, billDiscAmt } = preOrderBillDiscount(preOrderItemsData, discountPercentage, discountAmount);

      const defaultTomorrow = new Date();
      defaultTomorrow.setDate(defaultTomorrow.getDate() + 1);
      defaultTomorrow.setHours(8, 0, 0, 0);

      return tx.preOrder.create({
        data: {
          preOrderNumber,
          customerId,
          lorryId: lorryId || null,
          routeId: routeId || customer.routeId || null,
          deliveryDate: deliveryDate ? new Date(deliveryDate) : defaultTomorrow,
          userId: userId || null,
          source: source || 'REP',
          status: 'PENDING',
          discountPercentage: billDiscPct,
          discountAmount: billDiscAmt,
          notes: notes ? String(notes).trim() : null,
          items: {
            create: preOrderItemsData
          }
        },
        include: {
          customer: {
            include: {
              route: true
            }
          },
          lorry: true,
          items: {
            include: {
              product: true
            }
          }
        }
      });
    });

    res.status(201).json(createdPreOrder);
  } catch (error: any) {
    console.error('Error creating pre-order:', error);
    res.status(400).json({ error: error.message || 'Failed to create pre-order' });
  }
});

// PUT Edit a pre-order that is still waiting (not yet loaded): items, quantities, prices, discounts
// A loaded pre-order edited to fewer bottles (or an item removed): the difference leaves the lorry
// and goes back to warehouse stock, the same as a rejected item at the evening check.
async function returnReducedPreOrderUnits(
  tx: any,
  po: { lorryId: string | null; loadingId: string | null; preOrderNumber: string; customer?: { name: string } | null },
  oldQty: Map<string, number>,
  lines: { productId: string; quantity: number }[]
) {
  const newQty = new Map(lines.map(l => [l.productId, l.quantity]));
  for (const [productId, was] of oldQty) {
    const back = was - (newQty.get(productId) || 0);
    if (back <= 0 || !po.lorryId) continue;
    const ls = await tx.lorryStock.findUnique({ where: { lorryId_productId: { lorryId: po.lorryId, productId } } });
    const take = Math.min(ls?.quantity || 0, back);
    if (take <= 0) continue;
    await tx.lorryStock.update({ where: { id: ls.id }, data: { quantity: { decrement: take } } });
    await tx.product.update({ where: { id: productId }, data: { currentStock: { increment: take } } });
    if (po.loadingId) {
      const li = await tx.lorryLoadingItem.findFirst({ where: { loadingId: po.loadingId, productId } });
      if (li) await tx.lorryLoadingItem.update({ where: { id: li.id }, data: { returnedQty: { increment: take } } });
    }
    await tx.stockMovement.create({
      data: {
        productId,
        type: 'PREORDER_REJECT_RETURN',
        quantity: take,
        isFreeIssue: false,
        referenceId: po.preOrderNumber,
        notes: `Returned ${take} to warehouse: ${po.preOrderNumber} for ${po.customer?.name || 'Customer'} was reduced when edited`
      }
    });
  }
}

// What a pre-order on a lorry can still take of each product: the lorry's units not held by other
// loaded pre-orders on it, plus warehouse stock not held by waiting pre-orders. Units taken from the
// warehouse are loaded onto the lorry when the edit is saved (topUpLorryFromWarehouse).
async function lorryEditAvailability(db: any, po: { id: string; lorryId: string | null }, productIds?: string[]) {
  const pf = productIds ? { productId: { in: productIds } } : {};
  const [lorryRows, otherLoaded, products, pending] = await Promise.all([
    db.lorryStock.findMany({ where: { lorryId: po.lorryId, ...pf } }),
    db.preOrderItem.findMany({
      where: { ...pf, preOrder: { status: 'LOADED', lorryId: po.lorryId, id: { not: po.id } } },
      select: { productId: true, quantity: true }
    }),
    db.product.findMany({ where: productIds ? { id: { in: productIds } } : { isRawMaterial: false } }),
    db.preOrderItem.findMany({
      where: { ...pf, preOrder: { status: 'PENDING', id: { not: po.id } } },
      select: { productId: true, quantity: true }
    })
  ]);
  const held = new Map<string, number>();
  for (const pi of otherLoaded) held.set(pi.productId, (held.get(pi.productId) || 0) + pi.quantity);
  const reserved = new Map<string, number>();
  for (const pi of pending) reserved.set(pi.productId, (reserved.get(pi.productId) || 0) + pi.quantity);
  const lorry: Record<string, number> = {};
  const warehouse: Record<string, number> = {};
  for (const r of lorryRows) lorry[r.productId] = Math.max(0, r.quantity - (held.get(r.productId) || 0));
  for (const p of products) warehouse[p.id] = Math.max(0, (p.currentStock || 0) - (reserved.get(p.id) || 0));
  return { lorry, warehouse, products };
}

// After an edit: any line needing more than its lorry can give is topped up from the warehouse,
// recorded as an extra load on that lorry's trip, so the day-end settlement still balances.
async function topUpLorryFromWarehouse(
  tx: any,
  po: { id: string; lorryId: string | null; loadingId: string | null; preOrderNumber: string },
  lines: { productId: string; quantity: number }[]
) {
  if (!po.lorryId || lines.length === 0) return;
  const avail = await lorryEditAvailability(tx, po, lines.map(l => l.productId));
  const lorry = await tx.lorry.findUnique({ where: { id: po.lorryId } });
  for (const line of lines) {
    const fromLorry = avail.lorry[line.productId] || 0;
    const shortfall = line.quantity - fromLorry;
    if (shortfall <= 0) continue;
    const prod = avail.products.find((p: any) => p.id === line.productId);
    if ((avail.warehouse[line.productId] || 0) < shortfall) {
      throw new Error(`Not enough "${prod?.name || 'item'}": ${fromLorry} on the lorry and ${avail.warehouse[line.productId] || 0} free in the warehouse, but ${line.quantity} needed.`);
    }
    await tx.product.update({ where: { id: line.productId }, data: { currentStock: { decrement: shortfall } } });
    await tx.lorryStock.upsert({
      where: { lorryId_productId: { lorryId: po.lorryId, productId: line.productId } },
      update: { quantity: { increment: shortfall } },
      create: { lorryId: po.lorryId, productId: line.productId, quantity: shortfall, freeQuantity: 0 }
    });
    let loadingNumber: string | null = null;
    if (po.loadingId) {
      const loading = await tx.lorryLoading.update({ where: { id: po.loadingId }, data: { totalLoadedItems: { increment: shortfall } } });
      loadingNumber = loading.loadingNumber;
      const li = await tx.lorryLoadingItem.findFirst({ where: { loadingId: po.loadingId, productId: line.productId } });
      if (li) {
        await tx.lorryLoadingItem.update({ where: { id: li.id }, data: { loadedQty: { increment: shortfall } } });
      } else {
        await tx.lorryLoadingItem.create({ data: { loadingId: po.loadingId, productId: line.productId, loadedQty: shortfall } });
      }
    }
    await tx.stockMovement.create({
      data: {
        productId: line.productId,
        type: 'LORRY_LOAD',
        quantity: -shortfall,
        isFreeIssue: false,
        referenceId: loadingNumber || po.preOrderNumber,
        notes: `Added to ${po.preOrderNumber} when edited: ${shortfall} taken from the warehouse onto lorry ${lorry?.vehicleNumber || ''}`
      }
    });
  }
}

// The lorry trip a confirmed pre-order was delivered on, only while that trip is still open
// (not yet settled). Its bill can then be cancelled with the goods going back onto the lorry.
async function openTripForPreOrder(db: any, po: { loadingId: string | null }) {
  if (!po.loadingId) return null;
  const loading = await db.lorryLoading.findUnique({ where: { id: po.loadingId } });
  return loading && ['LOADED', 'IN_TRANSIT'].includes(loading.status) ? loading : null;
}

// Most of each product an edited pre-order can take. Waiting: warehouse stock still free plus what
// it holds. Loaded: what is on its lorry, less what the other loaded pre-orders on that lorry hold.
app.get('/api/pre-orders/:id/edit-limits', async (req: Request, res: Response) => {
  try {
    const po = await prisma.preOrder.findUnique({
      where: { id: req.params.id },
      select: { id: true, status: true, lorryId: true, loadingId: true, fulfilledOrderId: true, items: { select: { productId: true, deliveredQty: true } } }
    });
    if (!po) return res.status(404).json({ error: 'Pre-order not found.' });
    const confirmed = po.status === 'FULFILLED';
    if (confirmed && !(await openTripForPreOrder(prisma, po))) {
      return res.json({ place: 'settled', limits: {} });
    }
    if ((po.status !== 'LOADED' && !confirmed) || !po.lorryId) return res.json({ place: 'warehouse', limits: {}, lorry: {}, warehouse: {} });
    const avail = await lorryEditAvailability(prisma, po);
    // Confirmed: its delivered bottles come back onto the lorry when the bill is cancelled
    if (confirmed) {
      for (const it of po.items) avail.lorry[it.productId] = (avail.lorry[it.productId] || 0) + (it.deliveredQty || 0);
    }
    const limits: Record<string, number> = {};
    for (const id of new Set([...Object.keys(avail.lorry), ...Object.keys(avail.warehouse)])) {
      limits[id] = (avail.lorry[id] || 0) + (avail.warehouse[id] || 0);
    }
    // Confirmed: how its bill was paid, so the edit can start from the same payment
    const order = confirmed && po.fulfilledOrderId
      ? await prisma.order.findUnique({
          where: { id: po.fulfilledOrderId },
          select: {
            orderNumber: true, paymentMethod: true, paidAmount: true, netTotal: true, chequeNumber: true, bankName: true, chequeDate: true, appliedCreditAmount: true,
            allocations: { select: { amount: true, payment: { select: { paymentMethod: true, chequeStatus: true, notes: true } } } }
          }
        })
      : null;
    let bill: any = null;
    if (order) {
      const { allocations, ...rest } = order;
      const split = billMoneySplit(order);
      // cashReceived: only the cash taken with the bill; laterPaid becomes shop credit when it is cancelled
      bill = { ...rest, cashReceived: split.billTimeCash, laterPaid: split.laterPaid };
    }
    res.json({ place: 'lorry', limits, lorry: avail.lorry, warehouse: avail.warehouse, bill });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Edit a confirmed pre-order: its bill is cancelled (the normal bill cancel: goods back onto the
// lorry, money and cheques undone), the pre-order goes back to "awaiting evening check" with the
// changes, and is confirmed again to make the new bill. Admin and office logins; only while the
// lorry trip is still open.
app.post('/api/pre-orders/:id/reopen', async (req: Request, res: Response) => {
  try {
    const reopenRole = (res.locals.auth as AuthSession | undefined)?.role;
    if (reopenRole !== 'ADMIN' && reopenRole !== 'OFFICE') {
      return res.status(403).json({ error: 'Only the office or an administrator can change a confirmed pre-order.', code: 'ADMIN_ONLY' });
    }
    const { id } = req.params;
    const { items, discountPercentage = 0, discountAmount = 0, notes } = req.body;
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Keep at least one item. To undo the whole delivery, cancel its bill instead.' });
    }
    const productIds = items.map((i: any) => i.productId);
    if (new Set(productIds).size !== productIds.length) {
      return res.status(400).json({ error: 'Each product can only appear once. Change the quantity instead of adding it twice.' });
    }
    const by = await signedInName(res);
    const cancellationNotes: string[] = [];

    const reopened = await prisma.$transaction(async (tx) => {
      const po = await tx.preOrder.findUnique({ where: { id }, include: { items: true, customer: true } });
      if (!po) throw new Error('Pre-order not found.');
      if (po.status !== 'FULFILLED') throw new Error('Only a confirmed pre-order can be reopened. Refresh and try again.');
      if (!po.fulfilledOrderId || !po.lorryId) throw new Error('This pre-order has no bill to change.');
      if (!(await openTripForPreOrder(tx, po))) {
        throw new Error('This lorry trip is already settled, so the delivery cannot be changed here. Cancel the bill from its invoice and enter a new bill instead.');
      }
      const bill = await tx.order.findUnique({
        where: { id: po.fulfilledOrderId },
        include: { items: true, returns: true, customer: true, allocations: { include: { payment: true } } }
      });
      if (!bill) throw new Error('The bill for this pre-order was not found.');
      if (bill.status === 'CANCELLED') throw new Error(`Bill ${bill.orderNumber} is already cancelled. Make a new pre-order instead.`);

      // Claim the pre-order so two people cannot reopen it at once
      const claim = await tx.preOrder.updateMany({ where: { id, status: 'FULFILLED' }, data: { status: 'LOADED' } });
      if (claim.count === 0) throw new Error('This pre-order was just changed by someone else. Refresh and try again.');

      await cancelBillInTx(tx, bill, cancellationNotes);
      await tx.order.update({
        where: { id: bill.id },
        data: { notes: [bill.notes, `Cancelled by ${by}: pre-order ${po.preOrderNumber} was changed and a new bill replaces this one`].filter(Boolean).join(' | ') }
      });

      // The delivered bottles are back on the lorry now; other loaded pre-orders keep theirs.
      // More than the lorry has can come from free warehouse stock.
      const avail = await lorryEditAvailability(tx, po, productIds);
      const prodMap = new Map(avail.products.map((p: any) => [p.id, { ...p, currentStock: (avail.lorry[p.id] || 0) + (avail.warehouse[p.id] || 0) }]));
      const lines = buildPreOrderLines(items, prodMap as any, new Map(), 'lorry');
      const { billDiscPct, billDiscAmt } = preOrderBillDiscount(lines, discountPercentage, discountAmount);

      // Fewer than were delivered: the difference goes back to the warehouse
      const delivered = new Map<string, number>();
      for (const it of po.items) delivered.set(it.productId, (delivered.get(it.productId) || 0) + (it.deliveredQty || 0));
      await returnReducedPreOrderUnits(tx, po, delivered, lines);
      await topUpLorryFromWarehouse(tx, po, lines);

      const reopenNote = `Reopened by ${by}: bill ${bill.orderNumber} cancelled to change the delivery`;
      await tx.preOrder.update({
        where: { id },
        data: {
          fulfilledOrderId: null,
          confirmedAt: null,
          fulfilledAt: null,
          confirmedBy: null,
          discountPercentage: billDiscPct,
          discountAmount: billDiscAmt,
          notes: [typeof notes === 'string' && notes.trim() ? notes.trim() : po.notes, reopenNote].filter(Boolean).join(' | ')
        }
      });
      await tx.preOrderItem.deleteMany({ where: { preOrderId: id } });
      await tx.preOrderItem.createMany({ data: lines.map(l => ({ ...l, preOrderId: id })) });

      return tx.preOrder.findUniqueOrThrow({
        where: { id },
        include: { customer: { include: { route: true } }, lorry: true, items: { include: { product: true } } }
      });
    });

    console.log(`[Pre-Order Reopened] ${reopened.preOrderNumber} by ${by}`);
    res.json({ preOrder: reopened, cancellationNotes });
  } catch (error: any) {
    console.error('Error reopening pre-order:', error);
    res.status(400).json({ error: error.message || 'Failed to change the confirmed pre-order' });
  }
});

app.put('/api/pre-orders/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { items, discountPercentage = 0, discountAmount = 0, notes, deliveryDate } = req.body;
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'A pre-order needs at least one item. To drop all items, cancel the pre-order instead.' });
    }
    const productIds = items.map((i: any) => i.productId);
    if (new Set(productIds).size !== productIds.length) {
      return res.status(400).json({ error: 'Each product can only appear once. Change the quantity instead of adding it twice.' });
    }

    const updated = await prisma.$transaction(async (tx) => {
      const current = await tx.preOrder.findUnique({ where: { id }, include: { items: { include: { product: true } }, customer: true } });
      if (!current) throw new Error('Pre-order not found.');
      if (current.status !== 'PENDING' && current.status !== 'LOADED') {
        throw new Error('Only pre-orders that are waiting or loaded (not yet confirmed) can be edited.');
      }
      const isLoaded = current.status === 'LOADED';
      if (isLoaded && !current.lorryId) throw new Error('This pre-order has no lorry. Refresh and try again.');

      const prods = await tx.product.findMany({ where: { id: { in: productIds } } });
      let prodMap: Map<string, any>;
      const reservedMap = new Map<string, number>();
      if (isLoaded) {
        // Loaded: the bottles come from the lorry (its stock already holds this order's units; other
        // loaded pre-orders on it keep theirs), and anything more from free warehouse stock.
        const avail = await lorryEditAvailability(tx, current, productIds);
        prodMap = new Map(prods.map(p => [p.id, { ...p, currentStock: (avail.lorry[p.id] || 0) + (avail.warehouse[p.id] || 0) }]));
      } else {
        // Stock still free for this pre-order: other waiting pre-orders count, this one's old lines do not
        prodMap = new Map(prods.map(p => [p.id, p]));
        const otherPending = await tx.preOrderItem.findMany({
          where: { productId: { in: productIds }, preOrder: { status: 'PENDING', id: { not: id } } },
          select: { productId: true, quantity: true }
        });
        for (const pi of otherPending) reservedMap.set(pi.productId, (reservedMap.get(pi.productId) || 0) + pi.quantity);
      }
      const lines = buildPreOrderLines(items, prodMap, reservedMap, isLoaded ? 'lorry' : 'warehouse');
      const { billDiscPct, billDiscAmt } = preOrderBillDiscount(lines, discountPercentage, discountAmount);

      // Still in the same step at the moment of saving (not loaded or confirmed by someone else meanwhile)
      const claimed = await tx.preOrder.updateMany({
        where: { id, status: current.status },
        data: {
          discountPercentage: billDiscPct,
          discountAmount: billDiscAmt,
          ...(notes !== undefined ? { notes: notes ? String(notes).trim() : null } : {}),
          ...(deliveryDate ? { deliveryDate: new Date(deliveryDate) } : {})
        }
      });
      if (claimed.count === 0) throw new Error('This pre-order was just loaded, confirmed or changed. Refresh and try again.');

      if (isLoaded) {
        const oldQty = new Map<string, number>();
        for (const it of current.items) oldQty.set(it.productId, (oldQty.get(it.productId) || 0) + it.quantity);
        await returnReducedPreOrderUnits(tx, current, oldQty, lines);
        await topUpLorryFromWarehouse(tx, current, lines);
      }

      await tx.preOrderItem.deleteMany({ where: { preOrderId: id } });
      await tx.preOrderItem.createMany({ data: lines.map(l => ({ ...l, preOrderId: id })) });

      return tx.preOrder.findUniqueOrThrow({
        where: { id },
        include: { customer: { include: { route: true } }, lorry: true, items: { include: { product: true } } }
      });
    });

    const editor = res.locals.auth as AuthSession | undefined;
    console.log(`[Pre-Order Edited] ${updated.preOrderNumber} by ${editor?.id || 'unknown'}`);
    res.json(updated);
  } catch (error: any) {
    console.error('Error editing pre-order:', error);
    res.status(400).json({ error: error.message || 'Failed to save the pre-order' });
  }
});

// POST Step 2: Load Lorry with selected PENDING pre-orders in the morning
app.post('/api/pre-orders/load-lorry', async (req: Request, res: Response) => {
  try {
    const { lorryId, preOrderIds, notes } = req.body;
    if (!lorryId) {
      return res.status(400).json({ error: 'Please select a lorry to load.' });
    }
    if (!Array.isArray(preOrderIds) || preOrderIds.length === 0) {
      return res.status(400).json({ error: 'Please select at least one pending pre-order to load.' });
    }

    const result = await prisma.$transaction(async (tx) => {
      const lorry = await tx.lorry.findUniqueOrThrow({
        where: { id: lorryId },
        include: { route: true }
      });

      const preOrders = await tx.preOrder.findMany({
        where: { id: { in: preOrderIds }, status: 'PENDING' },
        include: { items: { include: { product: true } } }
      });

      if (preOrders.length === 0) {
        throw new Error('No pending pre-orders found for the selection.');
      }
      // Claim them now, so a double click (or two people) cannot load the same pre-orders twice
      const claimed = await tx.preOrder.updateMany({
        where: { id: { in: preOrders.map(po => po.id) }, status: 'PENDING' },
        data: { status: 'LOADED' }
      });
      if (claimed.count !== preOrders.length) {
        throw new Error('Some of these pre-orders were just loaded by someone else. Refresh and try again.');
      }

      // Aggregate quantities by productId
      const aggMap = new Map<string, { productId: string; name: string; unit: string; currentStock: number; qty: number }>();
      for (const po of preOrders) {
        for (const item of po.items) {
          const cur = aggMap.get(item.productId) || {
            productId: item.productId,
            name: item.product.name,
            unit: item.product.unit,
            currentStock: item.product.currentStock,
            qty: 0
          };
          cur.qty += item.quantity;
          aggMap.set(item.productId, cur);
        }
      }

      // Check warehouse stock availability
      for (const entry of aggMap.values()) {
        if (entry.currentStock < entry.qty) {
          throw new Error(`Insufficient warehouse stock for "${entry.name}". Available: ${entry.currentStock} ${entry.unit}, required: ${entry.qty}.`);
        }
      }

      // Reuse active LOADED lorryLoading if one exists, otherwise create a new morning loading sheet
      let loading = await tx.lorryLoading.findFirst({
        where: { lorryId, status: { in: ['LOADED', 'IN_TRANSIT'] } },
        orderBy: { createdAt: 'desc' }
      });

      if (!loading) {
        const todayStr = slDateCompact();
        const loadingNumber = await nextSequence(tx.lorryLoading, 'loadingNumber', `LOAD-${todayStr}-`, 3);

        loading = await tx.lorryLoading.create({
          data: {
            loadingNumber,
            lorryId,
            routeId: lorry.routeId,
            status: 'LOADED',
            notes: notes?.trim() || `Morning Pre-Order Load (${preOrders.length} pre-orders)`
          }
        });
      }

      let addedUnits = 0;

      for (const entry of aggMap.values()) {
        addedUnits += entry.qty;

        // 1. Deduct warehouse stock
        await tx.product.update({
          where: { id: entry.productId },
          data: { currentStock: { decrement: entry.qty } }
        });

        // 2. Record StockMovement
        await tx.stockMovement.create({
          data: {
            productId: entry.productId,
            type: 'LORRY_LOAD',
            quantity: -entry.qty,
            isFreeIssue: false,
            referenceId: loading.loadingNumber,
            notes: `Pre-Order Morning Load for Lorry ${lorry.vehicleNumber}`
          }
        });

        // 3. Upsert LorryStock
        const existingLorryStock = await tx.lorryStock.findUnique({
          where: { lorryId_productId: { lorryId, productId: entry.productId } }
        });
        if (existingLorryStock) {
          await tx.lorryStock.update({
            where: { id: existingLorryStock.id },
            data: { quantity: { increment: entry.qty } }
          });
        } else {
          await tx.lorryStock.create({
            data: { lorryId, productId: entry.productId, quantity: entry.qty, freeQuantity: 0 }
          });
        }

        // 4. Upsert LorryLoadingItem
        const existingLoadingItem = await tx.lorryLoadingItem.findFirst({
          where: { loadingId: loading.id, productId: entry.productId }
        });
        if (existingLoadingItem) {
          await tx.lorryLoadingItem.update({
            where: { id: existingLoadingItem.id },
            data: { loadedQty: { increment: entry.qty } }
          });
        } else {
          await tx.lorryLoadingItem.create({
            data: {
              loadingId: loading.id,
              productId: entry.productId,
              loadedQty: entry.qty,
              loadedFreeQty: 0
            }
          });
        }
      }

      await tx.lorryLoading.update({
        where: { id: loading.id },
        data: { totalLoadedItems: { increment: addedUnits } }
      });

      // Mark pre-orders as LOADED
      for (const po of preOrders) {
        await tx.preOrder.update({
          where: { id: po.id },
          data: {
            status: 'LOADED',
            lorryId,
            loadingId: loading.id
          }
        });
        for (const item of po.items) {
          await tx.preOrderItem.update({
            where: { id: item.id },
            data: { deliveredQty: item.quantity, rejectedQty: 0 }
          });
        }
      }

      return {
        loadingNumber: loading.loadingNumber,
        loadingId: loading.id,
        loadedPreOrdersCount: preOrders.length,
        totalUnitsLoaded: addedUnits
      };
    });

    res.json(result);
  } catch (error: any) {
    console.error('Error loading pre-orders to lorry:', error);
    res.status(400).json({ error: error.message || 'Failed to load pre-orders onto lorry' });
  }
});

// POST Step 3: Evening Confirmation — confirm delivered quantities, generate Sales Order, & return any client-rejected items back to warehouse stock
app.post('/api/pre-orders/:id/confirm', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { items, confirmedBy, notes, paymentMethod = 'CASH', cashReceived, keepReturnsInLorry = false, lorryId, chequeNumber, bankName, chequeDate, applyReturnCredit } = req.body;

    const method = String(paymentMethod || 'CASH').toUpperCase();
    if (!['CASH', 'CREDIT', 'PARTIAL', 'CHEQUE'].includes(method)) {
      return res.status(400).json({ error: 'Payment must be CASH, PARTIAL, CREDIT or CHEQUE.' });
    }
    const partialCash = method === 'PARTIAL' ? parseFloat(cashReceived) : NaN;
    if (method === 'PARTIAL' && (isNaN(partialCash) || partialCash < 0)) {
      return res.status(400).json({ error: 'Enter the cash amount received for a partial payment.' });
    }
    const chqNo = typeof chequeNumber === 'string' ? chequeNumber.trim() : '';
    if (method === 'CHEQUE' && !chqNo) {
      return res.status(400).json({ error: 'Enter the cheque number.' });
    }
    const chqDate = method === 'CHEQUE' && chequeDate ? new Date(chequeDate) : null;
    if (chqDate && isNaN(chqDate.getTime())) {
      return res.status(400).json({ error: 'The cheque date is not valid.' });
    }

    const result = await prisma.$transaction(async (tx) => {
      const po = await tx.preOrder.findUnique({
        where: { id },
        include: {
          customer: true,
          items: { include: { product: true } }
        }
      });

      if (!po) {
        throw new Error('Pre-order not found.');
      }
      if (po.status === 'FULFILLED') {
        throw new Error('This pre-order has already been confirmed.');
      }
      if (po.status === 'CANCELLED') {
        throw new Error('Cannot confirm a cancelled pre-order.');
      }
      // Claim it, so two confirmations at once cannot make two bills
      const claim = await tx.preOrder.updateMany({ where: { id, status: po.status }, data: { status: 'FULFILLED' } });
      if (claim.count === 0) {
        throw new Error('This pre-order was just confirmed or changed by someone else. Refresh and try again.');
      }

      const inputMap = new Map<string, number>();
      if (Array.isArray(items)) {
        for (const it of items) {
          if (it.productId) {
            inputMap.set(it.productId, Math.max(0, parseInt(it.deliveredQty, 10) || 0));
          }
        }
      }

      let totalDelivered = 0;
      let totalRejected = 0;
      let netTotal = 0;
      const deliveredOrderItems: Array<{
        productId: string;
        quantity: number;
        freeQuantity: number;
        unitPrice: number;
        discountPercent: number;
        discountAmount: number;
        lineTotal: number;
        costPrice: number | null;
      }> = [];

      for (const poItem of po.items) {
        const rawDelivered = inputMap.has(poItem.productId)
          ? (inputMap.get(poItem.productId) as number)
          : poItem.quantity;
        const deliveredQty = Math.max(0, Math.min(poItem.quantity, rawDelivered));
        const rejectedQty = poItem.quantity - deliveredQty;
        const unitDisc = poItem.quantity > 0 ? ((poItem.discountAmount || 0) / poItem.quantity) : 0;
        const itemDiscAmt = unitDisc * deliveredQty;
        const lineTotal = Math.max(0, (deliveredQty * poItem.unitPrice) - itemDiscAmt);

        totalDelivered += deliveredQty;
        totalRejected += rejectedQty;
        netTotal += lineTotal;

        await tx.preOrderItem.update({
          where: { id: poItem.id },
          data: {
            deliveredQty,
            rejectedQty,
            lineTotal
          }
        });

        if (deliveredQty > 0) {
          deliveredOrderItems.push({
            productId: poItem.productId,
            quantity: deliveredQty,
            freeQuantity: 0,
            unitPrice: poItem.unitPrice,
            discountPercent: poItem.discountPercent || 0,
            discountAmount: itemDiscAmt,
            lineTotal,
            costPrice: poItem.product?.costPrice ?? null
          });

          // Validate and deduct delivered qty from LorryStock
          const effectiveLorryId = po.lorryId || lorryId;
          if (!effectiveLorryId) {
            throw new Error(`Cannot deliver ${poItem.product.name}: this pre-order has not been loaded onto a lorry yet.`);
          }
          const lorryStock = await tx.lorryStock.findUnique({
            where: { lorryId_productId: { lorryId: effectiveLorryId, productId: poItem.productId } }
          });
          const availInLorry = lorryStock?.quantity || 0;
          if (availInLorry < deliveredQty) {
            throw new Error(
              `Insufficient lorry stock for ${poItem.product.name} (in lorry: ${availInLorry}, trying to deliver: ${deliveredQty}).`
            );
          }
          await tx.lorryStock.update({
            where: { id: lorryStock!.id },
            data: { quantity: { decrement: deliveredQty } }
          });
          if (po.loadingId) {
            const loadingItem = await tx.lorryLoadingItem.findFirst({
              where: { loadingId: po.loadingId, productId: poItem.productId }
            });
            if (loadingItem) {
              await tx.lorryLoadingItem.update({
                where: { id: loadingItem.id },
                data: { soldQty: { increment: deliveredQty } }
              });
            }
          }
        }

        // Return any client-rejected items either back to warehouse stock OR keep temporarily on lorry
        if (rejectedQty > 0 && !keepReturnsInLorry) {
          await tx.product.update({
            where: { id: poItem.productId },
            data: { currentStock: { increment: rejectedQty } }
          });

          await tx.stockMovement.create({
            data: {
              productId: poItem.productId,
              type: 'PREORDER_REJECT_RETURN',
              quantity: rejectedQty,
              isFreeIssue: false,
              referenceId: po.preOrderNumber,
              notes: `Returned ${rejectedQty} ${poItem.product.unit} rejected by ${po.customer?.name || 'Customer'} (${po.preOrderNumber})`
            }
          });

          // Adjust lorry stock & loading item returnedQty for rejected units
          if (po.lorryId) {
            const lorryStock = await tx.lorryStock.findUnique({
              where: { lorryId_productId: { lorryId: po.lorryId, productId: poItem.productId } }
            });
            if (lorryStock && lorryStock.quantity > 0) {
              const dec = Math.min(lorryStock.quantity, rejectedQty);
              await tx.lorryStock.update({
                where: { id: lorryStock.id },
                data: { quantity: { decrement: dec } }
              });
            }
          }
          if (po.loadingId) {
            const loadingItem = await tx.lorryLoadingItem.findFirst({
              where: { loadingId: po.loadingId, productId: poItem.productId }
            });
            if (loadingItem) {
              await tx.lorryLoadingItem.update({
                where: { id: loadingItem.id },
                data: { returnedQty: { increment: rejectedQty } }
              });
            }
          }
        }
      }

      // Generate Sales Order (Bill) if at least 1 unit was delivered and not already linked
      let createdOrder: any = null;
      // A pre-order whose delivery was changed (its earlier bill cancelled from Confirmed History)
      // keeps the date of its first delivery, so the new bill sits on that day's dashboard and reports.
      const earlierBills = await tx.order.findMany({
        where: { customerId: po.customerId, status: 'CANCELLED', notes: { startsWith: `Generated from Pre-Order ${po.preOrderNumber}` } },
        orderBy: { createdAt: 'asc' },
        select: { id: true, orderNumber: true, createdAt: true, notes: true }
      });
      const ownBills = earlierBills.filter(b => {
        const head = `Generated from Pre-Order ${po.preOrderNumber}`;
        return b.notes === head || (b.notes || '').startsWith(head + ' ');
      });
      const firstBill = ownBills[0];
      const billDate = firstBill ? firstBill.createdAt : new Date();

      if (deliveredOrderItems.length > 0 && !po.fulfilledOrderId) {
        const dateStr = slDateCompact(billDate);
        // The changed bill keeps its bill number: the cancelled copy that holds it becomes "<number>-C1" (C2, ...).
        const firstNumber = firstBill ? firstBill.orderNumber.replace(/-C\d+$/, '') : '';
        const numberHolder = ownBills.find(b => b.orderNumber === firstNumber);
        let orderNumber: string;
        if (numberHolder) {
          orderNumber = numberHolder.orderNumber;
          const copies = ownBills.filter(b => b.orderNumber.startsWith(orderNumber + '-C')).length;
          const oldName = `${orderNumber}-C${copies + 1}`;
          await tx.order.update({ where: { id: numberHolder.id }, data: { orderNumber: oldName } });
          await tx.stockMovement.updateMany({ where: { referenceId: orderNumber }, data: { referenceId: oldName } });
        } else {
          orderNumber = await nextSequence(tx.order, 'orderNumber', `ORD-${dateStr}-`, 4);
        }

        const itemsSubtotal = netTotal;
        const billDiscPct = po.discountPercentage || 0;
        const billDiscAmt = billDiscPct > 0
          ? (itemsSubtotal * billDiscPct) / 100
          : Math.min(itemsSubtotal, po.discountAmount || 0);
        const afterBillDiscount = Math.max(0, itemsSubtotal - billDiscAmt);
        // The shop's credit (credit notes, earlier returns) taken off this bill when asked for
        const creditHeld = applyReturnCredit === true && po.customer?.code !== 'WALK-IN' ? (po.customer?.returnCreditBalance || 0) : 0;
        const appliedCreditAmount = Math.round(Math.min(Math.max(0, creditHeld), afterBillDiscount) * 100) / 100;
        const finalNetTotal = Math.max(0, afterBillDiscount - appliedCreditAmount);

        // CASH and CHEQUE pay the whole bill (a cheque stays PENDING in Cheque Management until it
        // clears; a bounce re-opens the bill). PARTIAL: the cash entered now, the rest on credit.
        const isCheque = method === 'CHEQUE';
        const paid = method === 'CREDIT'
          ? 0
          : method === 'PARTIAL'
            ? Math.max(0, Math.min(finalNetTotal, Math.round(partialCash * 100) / 100))
            : finalNetTotal;
        const balance = Math.max(0, finalNetTotal - paid);
        const payStatus = balance <= 0 ? 'PAID' : (paid > 0 ? 'PARTIAL' : 'UNPAID');

        createdOrder = await tx.order.create({
          data: {
            orderNumber,
            customerId: po.customerId,
            lorryId: po.lorryId || null,
            routeId: po.routeId || po.customer?.routeId || null,
            status: 'DELIVERED',
            paymentStatus: payStatus,
            paymentMethod: method,
            chequeNumber: isCheque ? chqNo : null,
            bankName: isCheque ? (typeof bankName === 'string' && bankName.trim() ? bankName.trim() : null) : null,
            chequeDate: isCheque ? (chqDate || new Date()) : null,
            subtotal: itemsSubtotal,
            discountPercentage: billDiscPct,
            discountAmount: billDiscAmt,
            appliedCreditAmount,
            netTotal: finalNetTotal,
            cashReceived: isCheque ? 0 : paid,
            paidAmount: paid,
            balanceAmount: balance,
            notes: `Generated from Pre-Order ${po.preOrderNumber}${notes ? ` | ${notes}` : ''}`,
            createdAt: billDate,
            deliveredAt: billDate,
            items: {
              create: deliveredOrderItems
            }
          }
        });

        // Cheque: a receipt that Cheque Management tracks, linked to this bill
        if (isCheque && finalNetTotal > 0) {
          const chqPayment = await tx.customerPayment.create({
            data: {
              receiptNumber: await nextReceiptNumber(tx, dateStr),
              customerId: po.customerId,
              amount: finalNetTotal,
              paymentMethod: 'CHEQUE',
              chequeNumber: chqNo,
              bankName: typeof bankName === 'string' && bankName.trim() ? bankName.trim() : null,
              chequeDate: chqDate || new Date(),
              chequeStatus: 'PENDING',
              notes: `Cheque for bill ${orderNumber} (Pre-Order ${po.preOrderNumber})`,
              collectedBy: confirmedBy || 'Evening Check',
              lorryId: po.lorryId || null
            } as any
          });
          await tx.billPaymentAllocation.create({
            data: {
              paymentId: chqPayment.id,
              orderId: createdOrder.id,
              amount: finalNetTotal,
              notes: `Cheque #${chqNo} for bill ${orderNumber}`
            }
          });
        }

        for (const item of deliveredOrderItems) {
          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              type: 'SALE',
              quantity: -item.quantity,
              isFreeIssue: false,
              referenceId: orderNumber,
              notes: `Pre-Order Sale (${po.preOrderNumber}) to ${po.customer?.name || 'Customer'}`
            }
          });
        }

        if (po.loadingId) {
          await tx.lorryLoading.update({
            where: { id: po.loadingId },
            data: {
              totalSoldItems: { increment: totalDelivered },
              totalReturnedItems: { increment: totalRejected },
              totalSalesAmount: { increment: finalNetTotal },
              cashCollected: { increment: isCheque ? 0 : paid }, // only physical cash
              creditGiven: { increment: balance }
            }
          });
        }

        if (balance > 0) {
          await tx.customer.update({
            where: { id: po.customerId },
            data: { outstandingBalance: { increment: balance } }
          });
        }
        if (appliedCreditAmount > 0) {
          await tx.customer.update({
            where: { id: po.customerId },
            data: { returnCreditBalance: { decrement: appliedCreditAmount } }
          });
        }
      }

      const confirmNote = totalRejected > 0
        ? (keepReturnsInLorry
          ? `Lorry Confirmed: ${totalDelivered} delivered, ${totalRejected} returned to lorry${notes ? ` (${notes})` : ''}`
          : `Evening Confirmed: ${totalDelivered} delivered, ${totalRejected} rejected & returned to stock${notes ? ` (${notes})` : ''}`)
        : `Confirmed: All ${totalDelivered} units delivered${notes ? ` (${notes})` : ''}`;

      const updated = await tx.preOrder.update({
        where: { id },
        data: {
          status: 'FULFILLED',
          fulfilledOrderId: createdOrder ? createdOrder.id : po.fulfilledOrderId,
          confirmedAt: billDate,
          fulfilledAt: billDate,
          confirmedBy: confirmedBy || 'Evening Check',
          notes: po.notes ? `${po.notes} | ${confirmNote}` : confirmNote
        },
        include: {
          customer: { include: { route: true } },
          lorry: true,
          items: { include: { product: true } }
        }
      });

      return {
        preOrder: updated,
        order: createdOrder,
        totalDelivered,
        totalRejected
      };
    });

    res.json(result);
  } catch (error: any) {
    console.error('Error confirming pre-order:', error);
    res.status(400).json({ error: error.message || 'Failed to confirm pre-order' });
  }
});

// POST fulfill a pre-order
app.post('/api/pre-orders/:id/fulfill', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { orderId } = req.body;

    const current = await prisma.preOrder.findUnique({ where: { id } });
    if (!current) return res.status(404).json({ error: 'Pre-order not found' });
    if (current.status === 'CANCELLED' || current.status === 'FULFILLED') {
      return res.status(400).json({ error: `Pre-order is already ${current.status.toLowerCase()}.` });
    }

    const updated = await prisma.preOrder.update({
      where: { id },
      data: {
        status: 'FULFILLED',
        fulfilledOrderId: orderId || null,
        fulfilledAt: new Date()
      },
      include: {
        customer: true,
        items: {
          include: { product: true }
        }
      }
    });

    res.json(updated);
  } catch (error: any) {
    console.error('Error fulfilling pre-order:', error);
    res.status(500).json({ error: error.message || 'Failed to fulfill pre-order' });
  }
});

// PATCH cancel a pre-order
app.patch('/api/pre-orders/:id/cancel', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;

    const existing = await prisma.preOrder.findUnique({ where: { id } });
    if (!existing) {
      return res.status(404).json({ error: 'Pre-order not found' });
    }

    if (existing.status === 'FULFILLED') {
      return res.status(400).json({ error: 'This pre-order is already billed. Cancel the bill instead.' });
    }
    if (existing.status === 'CANCELLED') {
      return res.status(400).json({ error: 'This pre-order is already cancelled.' });
    }

    const updatedNotes = reason
      ? `${existing.notes ? `${existing.notes} | ` : ''}Cancelled: ${reason}`
      : existing.notes;

    // Only if nobody confirmed it in the meantime. Goods already loaded stay on the lorry and come
    // back through the evening settlement.
    const claim = await prisma.preOrder.updateMany({
      where: { id, status: existing.status },
      data: { status: 'CANCELLED', notes: updatedNotes }
    });
    if (claim.count === 0) {
      return res.status(409).json({ error: 'This pre-order was just changed by someone else. Refresh and try again.' });
    }

    const updated = await prisma.preOrder.findUniqueOrThrow({
      where: { id },
      include: {
        customer: true,
        items: {
          include: { product: true }
        }
      }
    });

    res.json(updated);
  } catch (error: any) {
    console.error('Error cancelling pre-order:', error);
    res.status(500).json({ error: error.message || 'Failed to cancel pre-order' });
  }
});

// ========================================================
// 8. REPORTING & ANALYTICS (LORRY PERFORMANCE, ROUTES, CASH)
// ========================================================

// Dashboard statistics with date range support
app.get('/api/reports/dashboard-stats', async (req: Request, res: Response) => {
  try {
    const { from, to } = req.query;
    const startDate = from ? new Date(from as string) : new Date(new Date().setHours(0, 0, 0, 0));
    const endDate = to ? new Date(to as string) : new Date(new Date().setHours(23, 59, 59, 999));

    const [periodOrders, allProducts, customerBalances, lorries, periodExpenses, customerPaymentsPeriod, reps] = await Promise.all([
      prisma.order.findMany({
        where: {
          createdAt: {
            gte: startDate,
            lte: endDate
          }
        },
        include: {
          customer: true,
          lorry: true,
          route: true,
          items: { include: { product: true } },
          returns: { include: { product: true } },
          allocations: { select: { amount: true, payment: { select: { paymentMethod: true, chequeStatus: true } } } }
        },
        orderBy: { createdAt: 'desc' }
      }),
      prisma.product.findMany({
        include: { lorryStocks: true }
      }),
      prisma.customer.aggregate({
        _sum: { outstandingBalance: true }
      }),
      prisma.lorry.findMany({
        include: {
          route: true,
          lorryStocks: true,
          loadings: {
            where: {
              date: {
                gte: startDate,
                lte: endDate
              }
            },
            include: { items: true, expenses: true }
          }
        }
      }),
      prisma.expense.findMany({
        where: {
          date: {
            gte: startDate,
            lte: endDate
          }
        }
      }),
      prisma.customerPayment.findMany({
        where: {
          createdAt: {
            gte: startDate,
            lte: endDate
          }
        }
      }),
      prisma.user.findMany({
        where: { role: 'REP' },
        include: {
          lorry: { include: { route: true } }
        },
        orderBy: { fullName: 'asc' }
      })
    ]);

    const lowStockProducts = (allProducts as any[]).filter((p: any) => p.currentStock <= p.minStockAlert);
    const validOrders = (periodOrders as any[]).filter((o: any) => o.status !== 'CANCELLED');
    const revenueToday = validOrders.reduce((acc: number, order: any) => acc + order.netTotal, 0);
    const cashToday = validOrders.reduce((acc: number, order: any) => acc + (order.cashReceived || 0), 0);
    // Cheques for these bills: taken with the bill or put against it afterwards (bounced ones left out),
    // so sales = cash + cheques + what is still owed or paid other ways on them
    const chequeOnBill = (o: any) => splitBillPayment(o).cheque;
    const chequesToday = validOrders.reduce((acc: number, o: any) => acc + chequeOnBill(o), 0);
    const creditToday = validOrders.reduce((acc: number, order: any) => {
      if (order.paymentMethod === 'CHEQUE') return acc;
      return acc + (order.balanceAmount !== undefined ? order.balanceAmount : Math.max(0, order.netTotal - (order.cashReceived || 0)));
    }, 0);
    const expensesToday = (periodExpenses as any[]).reduce((acc: number, exp: any) => acc + exp.amount, 0);
    const netProfitToday = revenueToday - expensesToday;
    const creditCollectionsToday = (customerPaymentsPeriod || []).filter((p: any) => p.paymentMethod !== 'RETURN_CREDIT').reduce((acc: number, p: any) => acc + p.amount, 0);

    // Lorry fleet status breakdown
    const fleetStatus = (lorries as any[]).map((l: any) => {
      const activeLoading = l.loadings?.[0];
      const floatingStockUnits = (l.lorryStocks || []).reduce((a: number, b: any) => a + b.quantity, 0);
      const lorryExpenses = (periodExpenses as any[]).filter((e: any) => e.lorryId === l.id);
      const todayExpenses = lorryExpenses.reduce((acc: number, e: any) => acc + e.amount, 0);

      return {
        id: l.id,
        vehicleNumber: l.vehicleNumber,
        driverName: l.driverName,
        routeName: l.route?.name || 'Unassigned',
        status: activeLoading ? (activeLoading.status === 'SETTLED' ? 'SETTLED' : 'ACTIVE') : 'READY_TO_LOAD',
        floatingStockUnits,
        todaySales: activeLoading?.totalSalesAmount || 0,
        todayCash: activeLoading?.cashCollected || 0,
        todayExpenses
      };
    });

    // Sales Reps live performance breakdown

    const { startOfMonth } = sriLankaDayAndMonthStart();
    const [mtdOrders, isRepSale] = await Promise.all([
      prisma.order.findMany({
        where: {
          createdAt: { gte: startOfMonth },
          status: { not: 'CANCELLED' }
        },
        select: {
          id: true,
          lorryId: true,
          netTotal: true
        }
      }),
      buildRepSaleMatcher()
    ]);

    const repLiveStatus = (reps as any[]).map((r: any) => {
      const repOrdersToday = validOrders.filter((o: any) => isRepSale(o, r));
      const todaySales = repOrdersToday.reduce((acc: number, o: any) => acc + o.netTotal, 0);
      const todayCash = repOrdersToday.reduce((acc: number, o: any) => acc + Math.min(o.netTotal, o.cashReceived || 0), 0);
      const todayCheque = repOrdersToday.filter((o: any) => o.paymentMethod === 'CHEQUE').reduce((acc: number, o: any) => acc + o.netTotal, 0);
      const todayCredit = repOrdersToday.reduce((acc: number, o: any) => {
        if (o.paymentMethod === 'CHEQUE') return acc;
        return acc + (o.balanceAmount !== undefined ? o.balanceAmount : Math.max(0, o.netTotal - (o.cashReceived || 0)));
      }, 0);
      const todayBillsCount = repOrdersToday.length;

      const repMtdOrders = (mtdOrders as any[]).filter((o: any) => isRepSale(o, r));
      const monthToDateSales = repMtdOrders.reduce((acc: number, o: any) => acc + o.netTotal, 0);

      const dailyTarget = r.dailyTarget || 20000;
      const monthlyTarget = r.monthlyTarget || 500000;
      const dailyAchievementPercentage = dailyTarget > 0 ? Math.round((todaySales / dailyTarget) * 100) : 0;
      const monthlyAchievementPercentage = monthlyTarget > 0 ? Math.round((monthToDateSales / monthlyTarget) * 100) : 0;

      return {
        id: r.id,
        fullName: r.fullName,
        phone: r.phone,
        status: r.status as 'ACTIVE' | 'INACTIVE',
        vehicleNumber: r.lorry?.vehicleNumber || null,
        driverName: r.lorry?.driverName || null,
        routeName: r.lorry?.route?.name || 'Assigned Route',
        todaySales,
        todayCash,
        todayCredit,
        todayCheque,
        todayBillsCount,
        dailyTarget,
        dailyAchievementPercentage,
        monthlyTarget,
        monthToDateSales,
        monthlyAchievementPercentage
      };
    });

    res.json({
      revenueToday,
      cashToday,
      creditToday,
      chequesToday,
      expensesToday,
      netProfitToday,
      creditCollectionsToday,
      ordersTodayCount: validOrders.length,
      lowStockCount: lowStockProducts.length,
      totalOutstanding: customerBalances._sum.outstandingBalance || 0,
      fleetStatus,
      repLiveStatus,
      recentOrders: periodOrders.slice(0, 15),
      // Every bill of the period, short form, for the printed summary
      periodBills: (periodOrders as any[]).map((o: any) => ({
        id: o.id,
        orderNumber: o.orderNumber,
        paperBillNumber: o.paperBillNumber || null,
        createdAt: o.createdAt,
        status: o.status,
        paymentMethod: o.paymentMethod,
        paymentStatus: o.paymentStatus,
        netTotal: o.netTotal,
        cash: o.status === 'CANCELLED' ? 0 : splitBillPayment(o).cash,
        cheque: o.status === 'CANCELLED' ? 0 : chequeOnBill(o),
        balance: o.status === 'CANCELLED' ? 0 : Math.max(0, o.balanceAmount ?? 0),
        customer: o.customer ? { name: o.customer.name, city: o.customer.city } : null,
        lorry: o.lorry ? { vehicleNumber: o.lorry.vehicleNumber, driverName: o.lorry.driverName } : null
      })),
      lowStockItems: lowStockProducts.slice(0, 5),
      period: {
        from: startDate.toISOString(),
        to: endDate.toISOString()
      }
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Lorry Performance & Settlement Report with date filtering
app.get('/api/reports/lorry-performance', async (req: Request, res: Response) => {
  try {
    const { from, to } = req.query;
    const loadingWhere: any = {};
    const orderWhere: any = { status: { not: 'CANCELLED' } };
    if (from || to) {
      const gte = from ? new Date(from as string) : undefined;
      const lte = to ? new Date(to as string) : undefined;
      loadingWhere.date = { gte, lte };
      orderWhere.createdAt = { gte, lte };
    }

    const [loadings, lorries, orders] = await Promise.all([
      prisma.lorryLoading.findMany({
        where: loadingWhere,
        include: {
          lorry: { include: { route: true } },
          items: { include: { product: true } }
        },
        orderBy: { createdAt: 'desc' },
        take: 100
      }),
      prisma.lorry.findMany({
        include: { route: true },
        orderBy: { vehicleNumber: 'asc' }
      }),
      prisma.order.findMany({
        where: orderWhere,
        select: {
          id: true,
          lorryId: true,
          netTotal: true,
          cashReceived: true,
          paymentMethod: true,
          createdAt: true,
          ...BILL_CHEQUES_SELECT
        }
      })
    ]);
    const sumSplit = (list: typeof orders) => list.reduce((acc, o) => {
      const s = splitBillPayment(o);
      acc.cash += s.cash; acc.cheque += s.cheque; acc.credit += s.credit;
      return acc;
    }, { cash: 0, cheque: 0, credit: 0 });

    // Compute sales, cash, credit for each loading sheet
    const enrichedLoadings = loadings.map(load => {
      const loadDateStr = new Date(load.date).toISOString().slice(0, 10);
      const matchingOrders = orders.filter(o =>
        o.lorryId === load.lorryId &&
        new Date(o.createdAt).toISOString().slice(0, 10) === loadDateStr
      );

      const ordersTotal = matchingOrders.reduce((acc, o) => acc + (o.netTotal || 0), 0);
      const split = sumSplit(matchingOrders);

      const totalAllSales = Math.max(load.totalSalesAmount || 0, ordersTotal);
      const totalCashSales = split.cash;
      const totalChequeSales = split.cheque;
      const totalCreditSale = Math.max(0, totalAllSales - totalCashSales - totalChequeSales);

      return {
        ...load,
        totalAllSales,
        totalCashSales,
        totalChequeSales,
        totalCreditSale
      };
    });

    // Compute lorry-wise summaries
    const lorrySummaries = lorries.map(l => {
      const lorryLoads = enrichedLoadings.filter(ld => ld.lorryId === l.id);
      const lorryOrders = orders.filter(o => o.lorryId === l.id);

      const loadsSales = lorryLoads.reduce((sum, ld) => sum + ld.totalAllSales, 0);
      const ordersSales = lorryOrders.reduce((sum, o) => sum + (o.netTotal || 0), 0);
      const split = sumSplit(lorryOrders);

      const totalAllSales = Math.max(loadsSales, ordersSales);
      const totalCashSales = split.cash;
      const totalChequeSales = split.cheque;
      const totalCreditSale = Math.max(0, totalAllSales - totalCashSales - totalChequeSales);
      const cashRatio = totalAllSales > 0 ? (totalCashSales / totalAllSales) * 100 : 0;
      const totalSoldItems = lorryLoads.reduce((sum, ld) => sum + ld.totalSoldItems, 0);

      return {
        lorryId: l.id,
        vehicleNumber: l.vehicleNumber,
        driverName: l.driverName,
        routeName: l.route?.name || null,
        routeCode: l.route?.code || null,
        loadingsCount: lorryLoads.length,
        ordersCount: lorryOrders.length,
        totalAllSales,
        totalCashSales,
        totalChequeSales,
        totalCreditSale,
        cashRatio,
        totalSoldItems
      };
    });

    // Compute fleet-wide totals
    const totalAllSales = lorrySummaries.reduce((sum, l) => sum + l.totalAllSales, 0);
    const totalCashSales = lorrySummaries.reduce((sum, l) => sum + l.totalCashSales, 0);
    const totalChequeSales = lorrySummaries.reduce((sum, l) => sum + l.totalChequeSales, 0);
    const totalCreditSale = lorrySummaries.reduce((sum, l) => sum + l.totalCreditSale, 0);
    const totalLoadedItems = enrichedLoadings.reduce((sum, ld) => sum + ld.totalLoadedItems, 0);
    const totalSoldItems = enrichedLoadings.reduce((sum, ld) => sum + ld.totalSoldItems, 0);
    const totalFreeItems = enrichedLoadings.reduce((sum, ld) => sum + (ld.totalFreeItems || 0), 0);
    const totalReturnedItems = enrichedLoadings.reduce((sum, ld) => sum + ld.totalReturnedItems, 0);

    const summary = {
      totalAllSales,
      totalCashSales,
      totalChequeSales,
      totalCreditSale,
      totalLoadedItems,
      totalSoldItems,
      totalFreeItems,
      totalReturnedItems,
      activeLorriesCount: lorries.length,
      totalLoadingsCount: enrichedLoadings.length
    };

    res.json({
      summary,
      lorrySummaries,
      loadings: enrichedLoadings
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Vehicle-wise Returns & Damages Report (Minimal, Clean & Clear)
app.get('/api/reports/vehicle-returns', async (req: Request, res: Response) => {
  try {
    const { from, to, lorryId } = req.query;
    const dateFilter: any = {};
    if (from || to) {
      if (from) dateFilter.gte = new Date(from as string);
      if (to) dateFilter.lte = new Date(to as string);
    }

    const orderWhere: any = {
      status: { not: 'CANCELLED' }
    };
    if (from || to) {
      orderWhere.createdAt = dateFilter;
    }
    if (lorryId && typeof lorryId === 'string' && lorryId !== 'ALL') {
      if (lorryId === 'COUNTER') {
        orderWhere.lorryId = null;
      } else {
        orderWhere.lorryId = lorryId;
      }
    }

    const [lorries, returnRecords, loadings] = await Promise.all([
      prisma.lorry.findMany({
        include: { route: true },
        orderBy: { vehicleNumber: 'asc' }
      }),
      prisma.orderReturn.findMany({
        where: {
          order: orderWhere
        },
        include: {
          product: true,
          order: {
            include: {
              customer: true,
              lorry: { include: { route: true } },
              route: true
            }
          }
        },
        orderBy: { createdAt: 'desc' }
      }),
      prisma.lorryLoading.findMany({
        where: (from || to) ? { date: dateFilter } : undefined,
        select: {
          id: true,
          lorryId: true,
          totalReturnedItems: true
        }
      })
    ]);

    // Map return records into flat details
    const returnDetails = returnRecords.map(r => ({
      id: r.id,
      orderId: r.orderId,
      orderNumber: r.order.orderNumber,
      paperBillNumber: r.order.paperBillNumber,
      date: r.createdAt.toISOString(),
      customerId: r.order.customerId,
      customerName: r.order.customer?.name || 'Customer',
      lorryId: r.order.lorryId,
      vehicleNumber: r.order.lorry?.vehicleNumber || (r.order.lorryId ? 'Unknown Lorry' : 'Warehouse Counter'),
      driverName: r.order.lorry?.driverName || (r.order.lorryId ? 'Driver' : 'Counter Sale'),
      routeName: r.order.route?.name || r.order.lorry?.route?.name || (r.order.lorryId ? 'Route' : 'Direct Counter'),
      productId: r.productId,
      productName: r.product?.name || 'Product',
      sku: r.product?.sku || '',
      unit: r.product?.unit || 'Unit',
      quantity: r.quantity,
      unitPrice: r.unitPrice,
      total: r.total,
      returnType: (r.returnType === 'RESALE' ? 'RESALE' : 'DAMAGE') as 'DAMAGE' | 'RESALE',
      reason: r.reason
    }));

    // Build vehicle-wise summaries
    const vehicleSummaries: any[] = lorries.map(l => {
      const vItems = returnDetails.filter(item => item.lorryId === l.id);
      const vOrders = new Set(vItems.map(i => i.orderId));

      const damageItems = vItems.filter(i => i.returnType === 'DAMAGE');
      const resaleItems = vItems.filter(i => i.returnType === 'RESALE');

      const damageCount = damageItems.reduce((acc, i) => acc + i.quantity, 0);
      const damageValue = damageItems.reduce((acc, i) => acc + i.total, 0);
      const resaleCount = resaleItems.reduce((acc, i) => acc + i.quantity, 0);
      const resaleValue = resaleItems.reduce((acc, i) => acc + i.total, 0);

      const eveningUnsoldReturnsCount = loadings
        .filter(ld => ld.lorryId === l.id)
        .reduce((acc, ld) => acc + (ld.totalReturnedItems || 0), 0);

      return {
        lorryId: l.id,
        vehicleNumber: l.vehicleNumber,
        driverName: l.driverName,
        routeName: l.route?.name || null,
        routeCode: l.route?.code || null,
        damageCount,
        damageValue,
        resaleCount,
        resaleValue,
        totalReturnsCount: damageCount + resaleCount,
        totalReturnsValue: damageValue + resaleValue,
        eveningUnsoldReturnsCount,
        billsWithReturnsCount: vOrders.size,
        items: vItems
      };
    });

    // Also include Counter returns if any or if specifically requested
    const counterItems = returnDetails.filter(item => !item.lorryId);
    if (counterItems.length > 0 || lorryId === 'COUNTER') {
      const counterOrders = new Set(counterItems.map(i => i.orderId));
      const damageItems = counterItems.filter(i => i.returnType === 'DAMAGE');
      const resaleItems = counterItems.filter(i => i.returnType === 'RESALE');

      const damageCount = damageItems.reduce((acc, i) => acc + i.quantity, 0);
      const damageValue = damageItems.reduce((acc, i) => acc + i.total, 0);
      const resaleCount = resaleItems.reduce((acc, i) => acc + i.quantity, 0);
      const resaleValue = resaleItems.reduce((acc, i) => acc + i.total, 0);

      vehicleSummaries.push({
        lorryId: null,
        vehicleNumber: 'Warehouse Counter',
        driverName: 'Direct Walk-in / Office',
        routeName: 'Central Warehouse',
        routeCode: 'WH-01',
        damageCount,
        damageValue,
        resaleCount,
        resaleValue,
        totalReturnsCount: damageCount + resaleCount,
        totalReturnsValue: damageValue + resaleValue,
        eveningUnsoldReturnsCount: 0,
        billsWithReturnsCount: counterOrders.size,
        items: counterItems
      });
    }

    // Filter if specific vehicle requested
    const filteredVehicles = (lorryId && lorryId !== 'ALL')
      ? vehicleSummaries.filter(v => (lorryId === 'COUNTER' ? v.lorryId === null : v.lorryId === lorryId))
      : vehicleSummaries;

    // Overall fleet totals
    const totalReturnValue = returnDetails.reduce((sum, i) => sum + i.total, 0);
    const totalDamageValue = returnDetails.filter(i => i.returnType === 'DAMAGE').reduce((sum, i) => sum + i.total, 0);
    const totalDamageUnits = returnDetails.filter(i => i.returnType === 'DAMAGE').reduce((sum, i) => sum + i.quantity, 0);
    const totalResaleValue = returnDetails.filter(i => i.returnType === 'RESALE').reduce((sum, i) => sum + i.total, 0);
    const totalResaleUnits = returnDetails.filter(i => i.returnType === 'RESALE').reduce((sum, i) => sum + i.quantity, 0);
    const totalEveningUnsoldUnits = loadings.reduce((sum, ld) => sum + (ld.totalReturnedItems || 0), 0);
    const totalVehiclesWithReturns = vehicleSummaries.filter(v => v.totalReturnsCount > 0).length;
    const totalBillsWithReturns = new Set(returnDetails.map(i => i.orderId)).size;

    res.json({
      summary: {
        totalReturnValue,
        totalDamageValue,
        totalDamageUnits,
        totalResaleValue,
        totalResaleUnits,
        totalEveningUnsoldUnits,
        totalVehiclesWithReturns,
        totalBillsWithReturns
      },
      vehicles: filteredVehicles,
      recentReturnItems: returnDetails
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Sales Rep Performance, Targets & Route Distribution Report with date filtering
app.get('/api/reports/rep-performance', async (req: Request, res: Response) => {
  try {
    const { from, to } = req.query;
    const orderWhere: any = { status: { not: 'CANCELLED' } };
    if (from || to) {
      orderWhere.createdAt = {
        gte: from ? new Date(from as string) : undefined,
        lte: to ? new Date(to as string) : undefined
      };
    }

    const { startOfMonth } = sriLankaDayAndMonthStart();
    const isRepSale = await buildRepSaleMatcher();

    const [reps, ordersInPeriod, mtdOrders, customersInPeriod] = await Promise.all([
      prisma.user.findMany({
        where: { role: 'REP' },
        include: {
          lorry: { include: { route: true } }
        },
        orderBy: { fullName: 'asc' }
      }),
      prisma.order.findMany({
        where: orderWhere,
        include: {
          customer: true,
          lorry: { include: { route: true } },
          ...BILL_CHEQUES_SELECT
        },
        orderBy: { createdAt: 'desc' }
      }),
      prisma.order.findMany({
        where: {
          createdAt: { gte: startOfMonth },
          status: { not: 'CANCELLED' }
        },
        select: {
          id: true,
          lorryId: true,
          netTotal: true
        }
      }),
      prisma.customer.findMany({
        where: from || to ? {
          createdAt: {
            gte: from ? new Date(from as string) : undefined,
            lte: to ? new Date(to as string) : undefined
          }
        } : {},
        select: {
          id: true,
          routeId: true
        }
      })
    ]);

    // How each bill was paid when it was made: cash now, a cheque, or credit (the rest).
    // Cheques are not credit: they are counted on their own.
    const billSplit = splitBillPayment;

    // Build Rep Summaries
    const repSummaries = reps.map(r => {
      const repOrders = ordersInPeriod.filter(o => isRepSale(o, r));
      const periodSales = repOrders.reduce((sum, o) => sum + (o.netTotal || 0), 0);
      const periodCash = repOrders.reduce((sum, o) => sum + billSplit(o).cash, 0);
      const periodCheque = repOrders.reduce((sum, o) => sum + billSplit(o).cheque, 0);
      const periodCredit = repOrders.reduce((sum, o) => sum + billSplit(o).credit, 0);
      const outstandingNow = repOrders.reduce((sum, o) => sum + Math.max(0, o.balanceAmount || 0), 0);
      const cashBills = repOrders.filter(o => billSplit(o).billType === 'CASH').length;
      const chequeBills = repOrders.filter(o => billSplit(o).billType === 'CHEQUE').length;
      const creditBills = repOrders.filter(o => ['CREDIT', 'PARTIAL'].includes(billSplit(o).billType)).length;
      const customersBilled = new Set(repOrders.map(o => o.customerId)).size;
      const cashRatio = periodSales > 0 ? (periodCash / periodSales) * 100 : 0;
      const ordersCount = repOrders.length;

      const dailyTarget = r.dailyTarget || 20000;
      const monthlyTarget = r.monthlyTarget || 500000;
      const targetNewClients = r.targetNewClients || 5;

      const dailyAchievementPercentage = dailyTarget > 0 ? Math.round((periodSales / dailyTarget) * 100) : 0;

      const repMtdOrders = mtdOrders.filter(o => isRepSale(o, r));
      const monthToDateSales = repMtdOrders.reduce((sum, o) => sum + (o.netTotal || 0), 0);
      const monthlyAchievementPercentage = monthlyTarget > 0 ? Math.round((monthToDateSales / monthlyTarget) * 100) : 0;

      const newClientsCount = customersInPeriod.filter(c => c.routeId && c.routeId === r.lorry?.routeId).length;

      const statusBadge: 'MET_TARGET' | 'ON_TRACK' | 'IN_PROGRESS' =
        dailyAchievementPercentage >= 100
          ? 'MET_TARGET'
          : dailyAchievementPercentage >= 70
            ? 'ON_TRACK'
            : 'IN_PROGRESS';

      return {
        repId: r.id,
        fullName: r.fullName,
        username: r.username,
        phone: r.phone,
        status: r.status as 'ACTIVE' | 'INACTIVE',
        lorryId: r.lorryId,
        vehicleNumber: r.lorry?.vehicleNumber || null,
        driverName: r.lorry?.driverName || null,
        routeName: r.lorry?.route?.name || null,
        routeCode: r.lorry?.route?.code || null,
        dailyTarget,
        monthlyTarget,
        targetNewClients,
        periodSales,
        periodCash,
        periodCheque,
        periodCredit,
        outstandingNow,
        cashBills,
        chequeBills,
        creditBills,
        customersBilled,
        averageBill: ordersCount > 0 ? periodSales / ordersCount : 0,
        cashRatio,
        ordersCount,
        dailyAchievementPercentage,
        monthToDateSales,
        monthlyAchievementPercentage,
        newClientsCount,
        statusBadge
      };
    });

    // Build Rep Orders Detailed Log
    const repOrders = ordersInPeriod.map(o => {
      const rep = o.lorryId ? reps.find(r => r.lorryId === o.lorryId) : undefined;
      const split = billSplit(o);
      return {
        billType: split.billType,
        cashAtBill: split.cash,
        chequeAtBill: split.cheque,
        creditAtBill: split.credit,
        orderId: o.id,
        orderNumber: o.orderNumber,
        paperBillNumber: o.paperBillNumber,
        customerId: o.customerId,
        customerName: o.customer?.name || 'Walk-in',
        customerCode: o.customer?.code || '',
        repId: rep?.id || null,
        repName: rep?.fullName || o.lorry?.driverName || 'Driver Rep',
        lorryId: o.lorryId,
        vehicleNumber: o.lorry?.vehicleNumber || null,
        routeName: o.lorry?.route?.name || (o as any).route?.name || null,
        netTotal: o.netTotal,
        cashReceived: o.cashReceived,
        paidAmount: o.paidAmount,
        balanceAmount: o.balanceAmount,
        paymentMethod: o.paymentMethod,
        paymentStatus: o.paymentStatus,
        chequeNumber: (o as any).chequeNumber || null,
        bankName: (o as any).bankName || null,
        createdAt: o.createdAt.toISOString()
      };
    });

    // Compute Summary totals across all reps
    const totalRepSales = repSummaries.reduce((sum, r) => sum + r.periodSales, 0);
    const totalRepCash = repSummaries.reduce((sum, r) => sum + r.periodCash, 0);
    const totalRepCredit = repSummaries.reduce((sum, r) => sum + r.periodCredit, 0);
    const totalRepCheque = repSummaries.reduce((sum, r) => sum + r.periodCheque, 0);
    const totalRepOutstanding = repSummaries.reduce((sum, r) => sum + r.outstandingNow, 0);
    const totalRepBills = repSummaries.reduce((sum, r) => sum + r.ordersCount, 0);
    const totalDailyTarget = repSummaries.reduce((sum, r) => sum + r.dailyTarget, 0);
    const totalMonthlyTarget = repSummaries.reduce((sum, r) => sum + r.monthlyTarget, 0);
    const avgDailyAchievement =
      totalDailyTarget > 0 ? Math.round((totalRepSales / totalDailyTarget) * 100) : 0;
    const totalMtdSales = repSummaries.reduce((sum, r) => sum + r.monthToDateSales, 0);
    const avgMonthlyAchievement =
      totalMonthlyTarget > 0 ? Math.round((totalMtdSales / totalMonthlyTarget) * 100) : 0;

    const summary = {
      totalRepSales,
      totalRepCash,
      totalRepCredit,
      totalRepCheque,
      totalRepOutstanding,
      totalRepBills,
      totalDailyTarget,
      totalMonthlyTarget,
      avgDailyAchievement,
      avgMonthlyAchievement,
      activeRepsCount: repSummaries.filter(r => r.status === 'ACTIVE').length
    };

    res.json({
      summary,
      repSummaries,
      repOrders
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Sales summary by route with date filtering
app.get('/api/reports/route-sales', async (req: Request, res: Response) => {
  try {
    const { from, to } = req.query;
    const orderWhere: any = { status: { not: 'CANCELLED' } };
    if (from || to) {
      orderWhere.createdAt = {
        gte: from ? new Date(from as string) : undefined,
        lte: to ? new Date(to as string) : undefined
      };
    }

    const [routes, allOrders] = await Promise.all([
      prisma.route.findMany({
        include: {
          lorries: true,
          customers: true,
          orders: {
            where: orderWhere,
            include: { items: true }
          }
        },
        orderBy: { code: 'asc' }
      }),
      prisma.order.findMany({
        where: orderWhere,
        select: {
          id: true,
          routeId: true,
          lorryId: true,
          customerId: true,
          netTotal: true,
          cashReceived: true,
          paymentMethod: true,
          paymentStatus: true,
          ...BILL_CHEQUES_SELECT
        }
      })
    ]);

    const routeSummaries = routes.map(r => {
      const lorryIds = new Set(r.lorries.map(l => l.id));
      const customerIds = new Set(r.customers.map(c => c.id));

      // Match orders for this route: directly by routeId, or by assigned lorry or assigned customer
      const routeOrders = allOrders.filter(o =>
        o.routeId === r.id ||
        (o.lorryId && lorryIds.has(o.lorryId)) ||
        (o.customerId && customerIds.has(o.customerId))
      );

      const totalSales = routeOrders.reduce((acc, o) => acc + (o.netTotal || 0), 0);
      // Same split as the other reports: a cheque bill is not credit
      const splits = routeOrders.map(o => splitBillPayment(o));
      const totalCash = splits.reduce((acc, s) => acc + s.cash, 0);
      const totalCheque = splits.reduce((acc, s) => acc + s.cheque, 0);
      const totalCredit = splits.reduce((acc, s) => acc + s.credit, 0);
      const totalBills = routeOrders.length;
      const cashBillsCount = splits.filter(s => s.billType === 'CASH').length;
      const creditBillsCount = splits.filter(s => s.billType === 'CREDIT' || s.billType === 'PARTIAL').length;

      return {
        id: r.id,
        code: r.code,
        name: r.name,
        description: r.description,
        lorry: r.lorries[0] || null,
        customerCount: r.customers.length,
        totalBills,
        cashBillsCount,
        creditBillsCount,
        totalSales,
        totalCash,
        totalCheque,
        totalCredit
      };
    });

    res.json(routeSummaries);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// End-of-day sales summary
app.get('/api/reports/sales-summary', async (req: Request, res: Response) => {
  try {
    const { from, to, lorryId, routeId } = req.query;
    const startDate = from ? new Date(from as string) : new Date(new Date().setHours(0, 0, 0, 0));
    const endDate = to ? new Date(to as string) : new Date(new Date().setHours(23, 59, 59, 999));

    const where: any = {
      createdAt: {
        gte: startDate,
        lte: endDate
      }
    };

    if (lorryId && typeof lorryId === 'string' && lorryId !== 'ALL') {
      where.lorryId = lorryId;
    }
    if (routeId && typeof routeId === 'string' && routeId !== 'ALL') {
      where.routeId = routeId;
    }

    const orders = await prisma.order.findMany({
      where,
      include: {
        customer: true,
        lorry: true,
        route: true,
        items: { include: { product: true } },
        returns: { include: { product: true } },
        ...BILL_CHEQUES_SELECT
      },
      orderBy: { createdAt: 'desc' }
    });

    const validOrders = orders.filter(o => o.status !== 'CANCELLED');
    const totalGross = validOrders.reduce((acc, o) => acc + o.subtotal, 0);
    const totalDiscounts = validOrders.reduce((acc, o) => acc + o.discountAmount, 0);
    const totalNet = validOrders.reduce((acc, o) => acc + o.netTotal, 0);
    const splitAll = validOrders.map(o => splitBillPayment(o));
    const totalCash = splitAll.reduce((acc, s) => acc + s.cash, 0);
    const totalCheque = splitAll.reduce((acc, s) => acc + s.cheque, 0);

    res.json({
      from: startDate.toISOString(),
      to: endDate.toISOString(),
      ordersCount: validOrders.length,
      totalGross,
      totalDiscounts,
      totalNet,
      totalCash,
      totalCheque,
      totalCredit: Math.max(0, totalNet - totalCash - totalCheque),
      orders
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Stock movement history with date filtering
app.get('/api/reports/stock-movements', async (req: Request, res: Response) => {
  try {
    const { type, limit, from, to } = req.query;
    const where: any = {};
    if (type && typeof type === 'string' && type !== 'ALL') {
      where.type = type;
    }
    if (from || to) {
      where.createdAt = {
        gte: from ? new Date(from as string) : undefined,
        lte: to ? new Date(to as string) : undefined
      };
    }

    const movements = await prisma.stockMovement.findMany({
      where,
      include: { product: true },
      orderBy: { createdAt: 'desc' },
      take: limit ? parseInt(limit as string, 10) : 100
    });

    res.json(movements);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Customer outstanding balances
app.get('/api/reports/customer-balances', async (_req: Request, res: Response) => {
  try {
    const customers = await prisma.customer.findMany({
      where: { outstandingBalance: { gt: 0 } },
      include: { route: true },
      orderBy: { outstandingBalance: 'desc' }
    });

    const totalOutstanding = customers.reduce((acc, c) => acc + c.outstandingBalance, 0);

    res.json({
      totalOutstanding,
      count: customers.length,
      customers
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Profit and Loss Statement with full financial breakdown & date filtering
app.get('/api/reports/profit-and-loss', async (req: Request, res: Response) => {
  try {
    const { from, to } = req.query;
    const startDate = from ? new Date(from as string) : new Date(new Date().setHours(0, 0, 0, 0));
    const endDate = to ? new Date(to as string) : new Date(new Date().setHours(23, 59, 59, 999));

    const [orders, lorries, periodExpenses, periodCreditNotes] = await Promise.all([
      prisma.order.findMany({
        where: {
          status: { not: 'CANCELLED' },
          createdAt: {
            gte: startDate,
            lte: endDate
          }
        },
        include: {
          items: {
            include: { product: true }
          },
          customer: true,
          lorry: {
            include: { route: true }
          },
          route: true
        },
        orderBy: { createdAt: 'desc' }
      }),
      prisma.lorry.findMany({
        include: { route: true }
      }),
      prisma.expense.findMany({
        where: {
          date: {
            gte: startDate,
            lte: endDate
          }
        },
        include: { lorry: true }
      }),
      prisma.creditNote.findMany({
        where: { status: 'APPROVED', approvedAt: { gte: startDate, lte: endDate } },
        select: { appliedToBalance: true, approvedAt: true }
      })
    ]);

    let grossRevenue = 0;
    let discounts = 0;
    let netRevenue = 0;
    let cogs = 0;
    let freeIssueCost = 0;
    let totalUnitsSold = 0;
    let totalFreeUnits = 0;
    let cashCollected = 0;

    // Track product-level breakdown
    const productStatsMap = new Map<string, {
      productId: string;
      name: string;
      sku: string;
      category: string;
      unit: string;
      unitPrice: number;
      costPrice: number;
      unitsSold: number;
      unitsFree: number;
      revenue: number;
      cogs: number;
      freeCost: number;
      totalCost: number;
      grossProfit: number;
      margin: number;
    }>();

    // Track channel breakdown
    const channelMap = new Map<string, {
      id: string;
      channelName: string;
      subtext: string;
      billsCount: number;
      netRevenue: number;
      cogs: number;
      freeIssueCost: number;
      totalCost: number;
      grossProfit: number;
      margin: number;
    }>();

    // Initialize lorries in channel map
    for (const lorry of lorries) {
      channelMap.set(lorry.id, {
        id: lorry.id,
        channelName: lorry.vehicleNumber,
        subtext: `${lorry.driverName} • ${lorry.route?.name || 'Assigned Route'}`,
        billsCount: 0,
        netRevenue: 0,
        cogs: 0,
        freeIssueCost: 0,
        totalCost: 0,
        grossProfit: 0,
        margin: 0
      });
    }

    // Warehouse direct counter channel
    const COUNTER_CHANNEL_ID = 'warehouse-counter';
    channelMap.set(COUNTER_CHANNEL_ID, {
      id: COUNTER_CHANNEL_ID,
      channelName: 'Warehouse Sales Counter',
      subtext: 'Direct Counter & Walk-in Cash Sales',
      billsCount: 0,
      netRevenue: 0,
      cogs: 0,
      freeIssueCost: 0,
      totalCost: 0,
      grossProfit: 0,
      margin: 0
    });

    // Daily breakdown map
    const dailyMap = new Map<string, {
      date: string;
      revenue: number;
      cost: number;
      profit: number;
      margin: number;
    }>();

    // Track bill-wise net profit
    const billBreakdown: Array<{
      orderId: string;
      orderNumber: string;
      paperBillNumber: string | null;
      date: string;
      customerName: string;
      channelName: string;
      paymentMethod: string;
      unitsSold: number;
      netRevenue: number;
      cogs: number;
      netProfit: number;
      margin: number;
    }> = [];

    for (const order of orders) {
      grossRevenue += order.subtotal;
      discounts += order.discountAmount;
      netRevenue += order.netTotal;
      cashCollected += order.cashReceived;

      const channelKey = order.lorryId || COUNTER_CHANNEL_ID;
      const channel = channelMap.get(channelKey);
      if (channel) {
        channel.billsCount += 1;
        channel.netRevenue += order.netTotal;
      }

      const dateKey = order.createdAt.toISOString().slice(0, 10);
      let dayStat = dailyMap.get(dateKey);
      if (!dayStat) {
        dayStat = { date: dateKey, revenue: 0, cost: 0, profit: 0, margin: 0 };
        dailyMap.set(dateKey, dayStat);
      }
      dayStat.revenue += order.netTotal;

      let billCogs = 0;
      let billUnits = 0;

      for (const item of order.items) {
        const prod = item.product;
        const soldQty = item.quantity;
        const freeQty = item.freeQuantity || 0;
        const itemCogs = soldQty * (item.costPrice ?? prod.costPrice); // cost when sold; older bills fall back to today's cost
        // Cost is NOT counted on free issues (free promotional units are acquired at Rs. 0.00 cost)
        const itemFreeCost = 0;
        const itemLineTotal = item.lineTotal;

        billCogs += itemCogs;
        billUnits += soldQty;
        cogs += itemCogs;
        freeIssueCost += itemFreeCost;
        totalUnitsSold += soldQty;
        totalFreeUnits += freeQty;

        if (channel) {
          channel.cogs += itemCogs;
          channel.freeIssueCost += itemFreeCost;
          channel.totalCost += (itemCogs + itemFreeCost);
        }

        dayStat.cost += (itemCogs + itemFreeCost);

        // Product map
        let prodStat = productStatsMap.get(prod.id);
        if (!prodStat) {
          prodStat = {
            productId: prod.id,
            name: prod.name,
            sku: prod.sku,
            category: prod.category,
            unit: prod.unit,
            unitPrice: prod.unitPrice,
            costPrice: prod.costPrice,
            unitsSold: 0,
            unitsFree: 0,
            revenue: 0,
            cogs: 0,
            freeCost: 0,
            totalCost: 0,
            grossProfit: 0,
            margin: 0
          };
          productStatsMap.set(prod.id, prodStat);
        }

        prodStat.unitsSold += soldQty;
        prodStat.unitsFree += freeQty;
        prodStat.revenue += itemLineTotal;
        prodStat.cogs += itemCogs;
        prodStat.freeCost += itemFreeCost;
        prodStat.totalCost += (itemCogs + itemFreeCost);
      }

      const billProfit = order.netTotal - billCogs;
      const billMargin = order.netTotal > 0 ? (billProfit / order.netTotal) * 100 : 0;
      billBreakdown.push({
        orderId: order.id,
        orderNumber: order.orderNumber,
        paperBillNumber: order.paperBillNumber || null,
        date: order.createdAt.toISOString(),
        customerName: order.customer?.name || 'Walk-in Customer',
        channelName: order.lorry ? `${order.lorry.vehicleNumber}` : 'Warehouse Counter',
        paymentMethod: order.paymentMethod || 'CASH',
        unitsSold: billUnits,
        netRevenue: order.netTotal,
        cogs: billCogs,
        netProfit: billProfit,
        margin: billMargin
      });
    }

    const totalCostOfSales = cogs + freeIssueCost;
    const grossProfit = netRevenue - totalCostOfSales;
    const grossProfitMargin = netRevenue > 0 ? (grossProfit / netRevenue) * 100 : 0;
    const markupPercentage = totalCostOfSales > 0 ? (grossProfit / totalCostOfSales) * 100 : 0;
    const chequesCollected = (orders as any[]).filter((o: any) => o.paymentMethod === 'CHEQUE').reduce((acc: number, o: any) => acc + o.netTotal, 0);
    const creditReceivables = (orders as any[]).reduce((acc: number, o: any) => {
      if (o.paymentMethod === 'CHEQUE') return acc;
      return acc + (o.balanceAmount !== undefined ? o.balanceAmount : Math.max(0, o.netTotal - (o.cashReceived || 0)));
    }, 0);

    // Process Operating Expenditures (OPEX)
    // Credit notes that paid down a shop's balance (e.g. expired stock sold before this system).
    // The part taken off a later bill already shows as a smaller bill, so it is not counted again.
    const creditNoteWriteOff = periodCreditNotes.reduce((acc, cn) => acc + (cn.appliedToBalance || 0), 0);
    const totalExpenses = periodExpenses.reduce((acc, exp) => acc + exp.amount, 0) + creditNoteWriteOff;
    const netOperatingProfit = grossProfit - totalExpenses;
    const netProfitMargin = netRevenue > 0 ? (netOperatingProfit / netRevenue) * 100 : 0;

    let fleetExpenses = 0;
    let overheadExpenses = 0;
    const expenseCategoryMap = new Map<string, { category: string; amount: number; count: number }>();

    for (const exp of periodExpenses) {
      let catStat = expenseCategoryMap.get(exp.category);
      if (!catStat) {
        catStat = { category: exp.category, amount: 0, count: 0 };
        expenseCategoryMap.set(exp.category, catStat);
      }
      catStat.amount += exp.amount;
      catStat.count += 1;

      if (exp.lorryId) {
        fleetExpenses += exp.amount;
        const channel = channelMap.get(exp.lorryId);
        if (channel) {
          (channel as any).expenses = ((channel as any).expenses || 0) + exp.amount;
        }
      } else {
        overheadExpenses += exp.amount;
      }

      // Add expense to daily breakdown
      const dateKey = exp.date.toISOString().slice(0, 10);
      let dayStat = dailyMap.get(dateKey);
      if (!dayStat) {
        dayStat = { date: dateKey, revenue: 0, cost: 0, profit: 0, margin: 0 };
        dailyMap.set(dateKey, dayStat);
      }
      (dayStat as any).expenses = ((dayStat as any).expenses || 0) + exp.amount;
    }

    if (creditNoteWriteOff > 0) {
      overheadExpenses += creditNoteWriteOff;
      expenseCategoryMap.set('Credit notes (expired stock)', { category: 'Credit notes (expired stock)', amount: creditNoteWriteOff, count: periodCreditNotes.filter(cn => (cn.appliedToBalance || 0) > 0).length });
      for (const cn of periodCreditNotes) {
        if (!cn.approvedAt || !(cn.appliedToBalance > 0)) continue;
        const dateKey = cn.approvedAt.toISOString().slice(0, 10);
        let dayStat = dailyMap.get(dateKey);
        if (!dayStat) {
          dayStat = { date: dateKey, revenue: 0, cost: 0, profit: 0, margin: 0 };
          dailyMap.set(dateKey, dayStat);
        }
        (dayStat as any).expenses = ((dayStat as any).expenses || 0) + cn.appliedToBalance;
      }
    }

    // Compute margins and net channel profit for channels
    const channelBreakdown = Array.from(channelMap.values()).map(c => {
      c.grossProfit = c.netRevenue - c.totalCost;
      c.margin = c.netRevenue > 0 ? (c.grossProfit / c.netRevenue) * 100 : 0;
      const channelExp = (c as any).expenses || 0;
      (c as any).expenses = channelExp;
      (c as any).netProfit = c.grossProfit - channelExp;
      return c;
    });

    // Compute margins for products & sort by profit descending
    const productBreakdown = Array.from(productStatsMap.values()).map(p => {
      p.grossProfit = p.revenue - p.totalCost;
      p.margin = p.revenue > 0 ? (p.grossProfit / p.revenue) * 100 : 0;
      return p;
    }).sort((a, b) => b.grossProfit - a.grossProfit);

    // Daily breakdown sorted by date
    const dailyBreakdown = Array.from(dailyMap.values()).map(d => {
      d.profit = d.revenue - d.cost;
      d.margin = d.revenue > 0 ? (d.profit / d.revenue) * 100 : 0;
      return d;
    }).sort((a, b) => a.date.localeCompare(b.date));

    res.json({
      period: {
        from: startDate.toISOString(),
        to: endDate.toISOString()
      },
      summary: {
        grossRevenue,
        discounts,
        netRevenue,
        cogs,
        freeIssueCost,
        totalCostOfSales,
        grossProfit,
        grossProfitMargin,
        markupPercentage,
        totalUnitsSold,
        totalFreeUnits,
        totalOrdersCount: orders.length,
        cashCollected,
        chequesCollected,
        creditReceivables,
        totalExpenses,
        netOperatingProfit,
        netProfitMargin,
        fleetExpenses,
        overheadExpenses
      },
      expensesByCategory: Array.from(expenseCategoryMap.values()),
      channelBreakdown,
      productBreakdown,
      dailyBreakdown,
      billBreakdown
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ========================================================
// 8.1 DISTRIBUTOR ENTERPRISE PERFORMANCE ANALYTICS
// ========================================================
app.get('/api/analytics/distributor-performance', async (req: Request, res: Response) => {
  try {
    const { from, to, timeframe, routeId } = req.query;

    const now = new Date();
    let startDate: Date;
    let endDate: Date;

    if (from && to) {
      startDate = new Date(from as string);
      endDate = new Date(to as string);
    } else if (timeframe === 'today') {
      startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
      endDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
    } else if (timeframe === 'week') {
      const d = new Date(now);
      d.setDate(d.getDate() - 7);
      startDate = new Date(d.setHours(0, 0, 0, 0));
      endDate = new Date(now.setHours(23, 59, 59, 999));
    } else if (timeframe === 'last_month') {
      startDate = new Date(now.getFullYear(), now.getMonth() - 1, 1, 0, 0, 0, 0);
      endDate = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
    } else if (timeframe === 'year') {
      startDate = new Date(now.getFullYear(), 0, 1, 0, 0, 0, 0);
      endDate = new Date(now.getFullYear(), 11, 31, 23, 59, 59, 999);
    } else {
      // default: 'month' (Current month)
      startDate = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
      endDate = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
    }

    const orderWhere: any = {
      status: { not: 'CANCELLED' },
      createdAt: { gte: startDate, lte: endDate }
    };
    if (routeId && typeof routeId === 'string' && routeId !== 'ALL') {
      orderWhere.routeId = routeId;
    }

    const [
      orders,
      routes,
      lorries,
      reps,
      customers,
      visits
    ] = await Promise.all([
      prisma.order.findMany({
        where: orderWhere,
        include: {
          items: {
            include: { product: true }
          },
          returns: {
            include: { product: true }
          },
          customer: true,
          lorry: true,
          route: true,
          ...BILL_CHEQUES_SELECT
        },
        orderBy: { createdAt: 'asc' }
      }),
      prisma.route.findMany({
        include: {
          lorries: true,
          customers: true
        }
      }),
      prisma.lorry.findMany({
        include: { route: true }
      }),
      prisma.user.findMany({
        where: { role: 'REP' },
        include: { lorry: { include: { route: true } } }
      }),
      prisma.customer.findMany({
        include: { route: true }
      }),
      prisma.customerVisit.findMany({
        where: {
          date: { gte: startDate, lte: endDate }
        }
      })
    ]);

    // 1. Executive Summary Calculations
    let grossRevenue = 0;
    let totalRevenue = 0;
    let discounts = 0;
    let returnsValue = 0;
    let cashSales = 0;
    let creditSales = 0;
    let chequeSales = 0;

    const activeCustomerSet = new Set<string>();
    const dailyMap = new Map<string, { date: string; label: string; sales: number; ordersCount: number; cash: number; cheque: number; credit: number }>();
    const productSalesMap = new Map<string, { id: string; sku: string; name: string; category: string; unitsSold: number; revenue: number }>();
    const categorySalesMap = new Map<string, { category: string; revenue: number; units: number }>();

    for (const order of orders) {
      grossRevenue += order.subtotal || 0;
      totalRevenue += order.netTotal || 0;
      discounts += order.discountAmount || 0;
      returnsValue += order.returnAmount || 0;

      if (order.customerId) {
        activeCustomerSet.add(order.customerId);
      }

      const split = splitBillPayment(order);
      cashSales += split.cash;
      chequeSales += split.cheque;
      creditSales += split.credit;

      // Daily trend
      const dateKey = order.createdAt.toISOString().slice(0, 10);
      let dayItem = dailyMap.get(dateKey);
      if (!dayItem) {
        const dObj = new Date(order.createdAt);
        dayItem = {
          date: dateKey,
          label: dObj.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }),
          sales: 0,
          ordersCount: 0,
          cash: 0,
          cheque: 0,
          credit: 0
        };
        dailyMap.set(dateKey, dayItem);
      }
      dayItem.sales += order.netTotal;
      dayItem.ordersCount += 1;
      dayItem.cash += split.cash;
      dayItem.cheque += split.cheque;
      dayItem.credit += split.credit;

      // Product sales
      for (const it of order.items) {
        const p = it.product;
        if (!p) continue;
        let pData = productSalesMap.get(p.id);
        if (!pData) {
          pData = {
            id: p.id,
            sku: p.sku,
            name: p.name,
            category: p.category || 'General',
            unitsSold: 0,
            revenue: 0
          };
          productSalesMap.set(p.id, pData);
        }
        pData.unitsSold += it.quantity;
        pData.revenue += it.lineTotal || (it.quantity * it.unitPrice);

        // Category
        const cat = p.category || 'General';
        let catData = categorySalesMap.get(cat);
        if (!catData) {
          catData = { category: cat, revenue: 0, units: 0 };
          categorySalesMap.set(cat, catData);
        }
        catData.revenue += it.lineTotal || (it.quantity * it.unitPrice);
        catData.units += it.quantity;
      }
    }

    const totalOrders = orders.length;
    const averageOrderValue = totalOrders > 0 ? Math.round(totalRevenue / totalOrders) : 0;
    const returnRate = grossRevenue > 0 ? +((returnsValue / grossRevenue) * 100).toFixed(2) : 0;
    const cashCollectionRate = totalRevenue > 0 ? +((cashSales / totalRevenue) * 100).toFixed(1) : 0;

    const totalOutstandingCredit = customers.reduce((sum, c) => sum + (c.outstandingBalance || 0), 0);
    const totalCreditLimit = customers.reduce((sum, c) => sum + (c.creditLimit || 0), 0);
    const totalCustomers = customers.length;
    const activeCustomers = activeCustomerSet.size;
    const coverageRate = totalCustomers > 0 ? +((activeCustomers / totalCustomers) * 100).toFixed(1) : 0;

    // Monthly Target calculation
    const baseTarget = reps.reduce((sum, r) => sum + (r.monthlyTarget || 0), 0);
    const monthlyTarget = baseTarget > 0 ? baseTarget : 1000000;
    const achievementPercentage = monthlyTarget > 0 ? +((totalRevenue / monthlyTarget) * 100).toFixed(1) : 0;

    const totalVisits = visits.length;
    const verifiedVisits = visits.filter(v => v.status === 'VERIFIED').length;
    const strikeRate = totalVisits > 0 ? +((totalOrders / totalVisits) * 100).toFixed(1) : 0;

    // 2. Route Matrix
    const routesData = routes.map(r => {
      const routeOrders = orders.filter(o => o.routeId === r.id);
      const routeSales = routeOrders.reduce((sum, o) => sum + o.netTotal, 0);
      const routeReturns = routeOrders.reduce((sum, o) => sum + o.returnAmount, 0);
      const activeOutlets = new Set(routeOrders.map(o => o.customerId)).size;
      const totalOutlets = r.customers.length;
      const coveragePct = totalOutlets > 0 ? +((activeOutlets / totalOutlets) * 100).toFixed(1) : 0;
      const outstandingCredit = r.customers.reduce((sum, c) => sum + (c.outstandingBalance || 0), 0);

      const routeTarget = (monthlyTarget / (routes.length || 1));
      const achievementPct = routeTarget > 0 ? +((routeSales / routeTarget) * 100).toFixed(1) : 0;
      const rReturnRate = routeSales > 0 ? +((routeReturns / routeSales) * 100).toFixed(2) : 0;

      const primaryLorry = r.lorries[0];
      const assignedRep = reps.find(rep => rep.lorryId === primaryLorry?.id);

      let status: 'TOP_PERFORMER' | 'ON_TRACK' | 'NEEDS_ATTENTION' = 'ON_TRACK';
      if (achievementPct >= 85) status = 'TOP_PERFORMER';
      else if (achievementPct < 50) status = 'NEEDS_ATTENTION';

      return {
        id: r.id,
        code: r.code,
        name: r.name,
        sales: Math.round(routeSales),
        ordersCount: routeOrders.length,
        target: Math.round(routeTarget),
        achievementPct,
        activeOutlets,
        totalOutlets,
        coveragePct,
        outstandingCredit: Math.round(outstandingCredit),
        returnsValue: Math.round(routeReturns),
        returnRate: rReturnRate,
        lorryNumber: primaryLorry?.vehicleNumber || 'Unassigned',
        repName: assignedRep?.fullName || primaryLorry?.driverName || 'No Rep Assigned',
        status
      };
    }).sort((a, b) => b.sales - a.sales);

    // 3. Sales Reps Leaderboard
    const isRepSale = await buildRepSaleMatcher();
    const repsData = reps.map((rep) => {
      const repOrders = orders.filter(o => isRepSale(o, rep));
      const achievedSales = repOrders.reduce((sum, o) => sum + o.netTotal, 0);
      const cashCollected = repOrders.filter(o => o.paymentMethod === 'CASH').reduce((sum, o) => sum + o.netTotal, 0);
      const creditIssued = repOrders.filter(o => o.paymentMethod === 'CREDIT').reduce((sum, o) => sum + o.netTotal, 0);
      const target = rep.monthlyTarget > 0 ? rep.monthlyTarget : (monthlyTarget / (reps.length || 1));
      const achievementPct = target > 0 ? +((achievedSales / target) * 100).toFixed(1) : 0;
      const averageBillValue = repOrders.length > 0 ? Math.round(achievedSales / repOrders.length) : 0;

      const repVisits = visits.filter(v => v.lorryId === rep.lorryId);
      const repStrike = repVisits.length > 0 ? +((repOrders.length / repVisits.length) * 100).toFixed(1) : 0;

      return {
        id: rep.id,
        fullName: rep.fullName,
        phone: rep.phone,
        lorryNumber: rep.lorry?.vehicleNumber || 'No Lorry',
        routeName: rep.lorry?.route?.name || 'Unassigned',
        monthlyTarget: Math.round(target),
        achievedSales: Math.round(achievedSales),
        achievementPct,
        ordersCount: repOrders.length,
        averageBillValue,
        cashCollected: Math.round(cashCollected),
        creditIssued: Math.round(creditIssued),
        strikeRate: repStrike,
        rank: 0
      };
    }).sort((a, b) => b.achievedSales - a.achievedSales);

    // Assign ranking
    repsData.forEach((r, idx) => { r.rank = idx + 1; });

    // 4. Credit Aging Breakdown
    const debtorCustomers = customers.filter(c => (c.outstandingBalance || 0) > 0);
    let currentBucket = { count: 0, amount: 0, label: '0-15 Days (Current)' };
    let bucket16to30 = { count: 0, amount: 0, label: '16-30 Days' };
    let bucket31to60 = { count: 0, amount: 0, label: '31-60 Days' };
    let bucketOver60 = { count: 0, amount: 0, label: '60+ Days (Overdue Alert)' };

    const nowTime = now.getTime();
    for (const c of debtorCustomers) {
      const updatedTime = new Date(c.updatedAt).getTime();
      const ageDays = Math.floor((nowTime - updatedTime) / (1000 * 60 * 60 * 24));
      const amt = c.outstandingBalance;

      if (ageDays <= 15) {
        currentBucket.count++;
        currentBucket.amount += amt;
      } else if (ageDays <= 30) {
        bucket16to30.count++;
        bucket16to30.amount += amt;
      } else if (ageDays <= 60) {
        bucket31to60.count++;
        bucket31to60.amount += amt;
      } else {
        bucketOver60.count++;
        bucketOver60.amount += amt;
      }
    }

    // Top 8 debtors
    const topDebtors = debtorCustomers
      .sort((a, b) => b.outstandingBalance - a.outstandingBalance)
      .slice(0, 8)
      .map(c => ({
        id: c.id,
        code: c.code,
        name: c.name,
        phone: c.phone,
        routeName: c.route?.name || 'Local Route',
        balance: Math.round(c.outstandingBalance),
        creditLimit: Math.round(c.creditLimit || 50000),
        ratio: +((c.outstandingBalance / (c.creditLimit || 50000)) * 100).toFixed(0)
      }));

    // 5. Products & Brand Movement
    const topProducts = Array.from(productSalesMap.values())
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 6)
      .map(p => ({
        ...p,
        revenue: Math.round(p.revenue),
        percentage: totalRevenue > 0 ? +((p.revenue / totalRevenue) * 100).toFixed(1) : 0
      }));

    const categoryBreakdown = Array.from(categorySalesMap.values())
      .sort((a, b) => b.revenue - a.revenue)
      .map(c => ({
        ...c,
        revenue: Math.round(c.revenue),
        percentage: totalRevenue > 0 ? +((c.revenue / totalRevenue) * 100).toFixed(1) : 0
      }));

    const timeSeries = Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date));

    return res.json({
      timeframe: (timeframe as string) || 'month',
      dateRange: {
        from: startDate.toISOString(),
        to: endDate.toISOString()
      },
      summary: {
        totalRevenue: Math.round(totalRevenue),
        grossRevenue: Math.round(grossRevenue),
        discounts: Math.round(discounts),
        returnsValue: Math.round(returnsValue),
        returnRate,
        totalOrders,
        averageOrderValue,
        cashSales: Math.round(cashSales),
        creditSales: Math.round(creditSales),
        chequeSales: Math.round(chequeSales),
        cashCollectionRate,
        totalOutstandingCredit: Math.round(totalOutstandingCredit),
        totalCreditLimit: Math.round(totalCreditLimit),
        totalCustomers,
        activeCustomers,
        coverageRate,
        monthlyTarget: Math.round(monthlyTarget),
        achievementPercentage,
        activeRoutesCount: routes.length,
        activeLorriesCount: lorries.filter(l => l.status === 'ACTIVE').length,
        activeRepsCount: reps.length,
        totalVisits,
        verifiedVisits,
        strikeRate
      },
      timeSeries,
      routes: routesData,
      reps: repsData,
      creditAging: {
        totalOutstanding: Math.round(totalOutstandingCredit),
        current: { count: currentBucket.count, amount: Math.round(currentBucket.amount), label: currentBucket.label },
        days16to30: { count: bucket16to30.count, amount: Math.round(bucket16to30.amount), label: bucket16to30.label },
        days31to60: { count: bucket31to60.count, amount: Math.round(bucket31to60.amount), label: bucket31to60.label },
        over60: { count: bucketOver60.count, amount: Math.round(bucketOver60.amount), label: bucketOver60.label },
        topDebtors
      },
      products: {
        topProducts,
        categoryBreakdown
      }
    });
  } catch (error: any) {
    console.error('[API Analytics] Distributor performance error:', error);
    return res.status(500).json({ error: error.message || 'Failed to load distributor performance analytics' });
  }
});

// ========================================================
// 9. EXPENSES & OPERATIONAL EXPENDITURES (OPEX)
// ========================================================

// List expenses with date, category, lorry, payment method & search filters
app.get('/api/expenses', async (req: Request, res: Response) => {
  try {
    const { from, to, category, lorryId, paymentMethod, search } = req.query;
    const where: any = {};

    if (from || to) {
      where.date = {
        gte: from ? new Date(from as string) : undefined,
        lte: to ? new Date(to as string) : undefined
      };
    }

    if (category && typeof category === 'string' && category !== 'ALL') {
      where.category = category;
    }

    if (lorryId && typeof lorryId === 'string' && lorryId !== 'ALL') {
      where.lorryId = lorryId === 'OVERHEAD' ? null : lorryId;
    }

    if (paymentMethod && typeof paymentMethod === 'string' && paymentMethod !== 'ALL') {
      where.paymentMethod = paymentMethod;
    }

    if (search && typeof search === 'string') {
      where.OR = [
        { title: { contains: search } },
        { expenseNumber: { contains: search } },
        { referenceNumber: { contains: search } },
        { paidTo: { contains: search } },
        { notes: { contains: search } }
      ];
    }

    const expenses = await prisma.expense.findMany({
      where,
      include: {
        lorry: {
          include: { route: true }
        },
        loading: true
      },
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }]
    });

    res.json(expenses);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Expense Summary KPIs & Category Breakdown
app.get('/api/expenses/summary', async (req: Request, res: Response) => {
  try {
    const { from, to } = req.query;
    const startDate = from ? new Date(from as string) : new Date(new Date().setHours(0, 0, 0, 0));
    const endDate = to ? new Date(to as string) : new Date(new Date().setHours(23, 59, 59, 999));

    const [expenses, lorries] = await Promise.all([
      prisma.expense.findMany({
        where: {
          date: {
            gte: startDate,
            lte: endDate
          }
        },
        include: { lorry: true }
      }),
      prisma.lorry.findMany()
    ]);

    const totalAmount = expenses.reduce((acc, exp) => acc + exp.amount, 0);
    const totalCount = expenses.length;

    let fleetExpenses = 0;
    let overheadExpenses = 0;

    const categoryMap = new Map<string, { category: string; amount: number; count: number }>();
    const lorryMap = new Map<string, { lorryId: string; vehicleNumber: string; driverName: string; amount: number; count: number }>();
    const paymentMap = new Map<string, number>();

    for (const l of lorries) {
      lorryMap.set(l.id, {
        lorryId: l.id,
        vehicleNumber: l.vehicleNumber,
        driverName: l.driverName,
        amount: 0,
        count: 0
      });
    }

    for (const exp of expenses) {
      // By category
      let cat = categoryMap.get(exp.category);
      if (!cat) {
        cat = { category: exp.category, amount: 0, count: 0 };
        categoryMap.set(exp.category, cat);
      }
      cat.amount += exp.amount;
      cat.count += 1;

      // By lorry / fleet
      if (exp.lorryId) {
        fleetExpenses += exp.amount;
        let lStat = lorryMap.get(exp.lorryId);
        if (lStat) {
          lStat.amount += exp.amount;
          lStat.count += 1;
        }
      } else {
        overheadExpenses += exp.amount;
      }

      // By payment method
      const currentPm = paymentMap.get(exp.paymentMethod) || 0;
      paymentMap.set(exp.paymentMethod, currentPm + exp.amount);
    }

    res.json({
      totalAmount,
      totalCount,
      fleetExpenses,
      overheadExpenses,
      byCategory: Array.from(categoryMap.values()).sort((a, b) => b.amount - a.amount),
      byLorry: Array.from(lorryMap.values()),
      byPaymentMethod: Array.from(paymentMap.entries()).map(([paymentMethod, amount]) => ({
        paymentMethod,
        amount
      }))
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Get single expense
app.get('/api/expenses/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const expense = await prisma.expense.findUnique({
      where: { id },
      include: {
        lorry: { include: { route: true } },
        loading: true
      }
    });

    if (!expense) {
      return res.status(404).json({ error: 'Expense record not found.' });
    }

    res.json(expense);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Record a new Expense
app.post('/api/expenses', async (req: Request, res: Response) => {
  try {
    const {
      category,
      title,
      amount,
      date,
      paymentMethod,
      referenceNumber,
      paidTo,
      notes,
      lorryId,
      loadingId
    } = req.body;

    if (!category || !title || amount === undefined || isNaN(parseFloat(amount)) || parseFloat(amount) <= 0) {
      return res.status(400).json({ error: 'Valid category, title, and positive amount are required.' });
    }

    const expenseDate = date ? new Date(date) : new Date();
    const todayStr = slDateCompact(expenseDate);
    // Auto-link active loading if lorryId is specified without loadingId
    let finalLoadingId = loadingId || null;
    if (lorryId && !finalLoadingId) {
      const activeLoading = await prisma.lorryLoading.findFirst({
        where: {
          lorryId,
          status: { in: ['LOADED', 'IN_TRANSIT'] }
        },
        orderBy: { date: 'desc' }
      });
      if (activeLoading) {
        finalLoadingId = activeLoading.id;
      }
    }

    // Two expenses saved at the same moment would get the same number: take the next one and retry
    const created = await retryOnNumberConflict(async () => prisma.expense.create({
      data: {
        expenseNumber: await nextSequence(prisma.expense, 'expenseNumber', `EXP-${todayStr}-`, 4),
        category: category.trim().toUpperCase(),
        title: title.trim(),
        amount: parseFloat(amount),
        date: expenseDate,
        paymentMethod: paymentMethod || 'CASH',
        referenceNumber: referenceNumber?.trim() || null,
        paidTo: paidTo?.trim() || null,
        notes: notes?.trim() || null,
        lorryId: lorryId || null,
        loadingId: finalLoadingId
      },
      include: {
        lorry: { include: { route: true } },
        loading: true
      }
    }));

    res.status(201).json(created);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Update an Expense
/** Salary and advance expenses are made by HR; changing them by hand would split the books from payroll. */
function payrollLinkedExpense(e: { referenceNumber: string | null }): string | null {
  const ref = e.referenceNumber || '';
  if (ref.startsWith('ADV-')) return `salary advance ${ref}`;
  if (ref.startsWith('PAY-')) return `payslip ${ref}`;
  return null;
}

app.put('/api/expenses/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const {
      category,
      title,
      amount,
      date,
      paymentMethod,
      referenceNumber,
      paidTo,
      notes,
      lorryId,
      loadingId
    } = req.body;

    const current = await prisma.expense.findUniqueOrThrow({ where: { id } });
    const linked = payrollLinkedExpense(current);
    if (linked && ((amount !== undefined && parseFloat(amount) !== current.amount) || (referenceNumber !== undefined && (referenceNumber?.trim() || null) !== current.referenceNumber))) {
      return res.status(400).json({ error: `This expense belongs to ${linked}. Change it from HR instead, so the salary and this expense stay the same.` });
    }

    const data: any = {};
    if (category !== undefined) data.category = category.trim().toUpperCase();
    if (title !== undefined) data.title = title.trim();
    if (amount !== undefined) {
      const numAmount = parseFloat(amount);
      if (isNaN(numAmount) || numAmount <= 0) {
        return res.status(400).json({ error: 'Amount must be a positive number.' });
      }
      data.amount = numAmount;
    }
    if (date !== undefined) data.date = new Date(date);
    if (paymentMethod !== undefined) data.paymentMethod = paymentMethod;
    if (referenceNumber !== undefined) data.referenceNumber = referenceNumber?.trim() || null;
    if (paidTo !== undefined) data.paidTo = paidTo?.trim() || null;
    if (notes !== undefined) data.notes = notes?.trim() || null;
    if (lorryId !== undefined) data.lorryId = lorryId || null;
    if (loadingId !== undefined) data.loadingId = loadingId || null;

    const updated = await prisma.expense.update({
      where: { id },
      data,
      include: {
        lorry: { include: { route: true } },
        loading: true
      }
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// Delete an Expense
app.delete('/api/expenses/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const existing = await prisma.expense.findUnique({ where: { id } });
    if (!existing) {
      return res.json({ success: true, message: 'Expense already removed or does not exist.' });
    }
    const linked = payrollLinkedExpense(existing);
    if (linked) {
      return res.status(400).json({ error: `This expense belongs to ${linked}. Delete or void it from HR instead.` });
    }
    await prisma.expense.delete({
      where: { id }
    });
    res.json({ success: true, message: 'Expense record deleted.' });
  } catch (error: any) {
    if (error.code === 'P2025') {
      return res.json({ success: true, message: 'Expense already removed or does not exist.' });
    }
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// 8. MANUFACTURING, BOM RECIPES & PRODUCTION RUNS
// ========================================================

// 1. List recipes with product and components
app.get('/api/manufacturing/recipes', async (req: Request, res: Response) => {
  try {
    const { search } = req.query;
    const where: any = {};
    if (search && typeof search === 'string') {
      where.OR = [
        { name: { contains: search } },
        { code: { contains: search } },
        { product: { name: { contains: search } } }
      ];
    }

    const recipes = await prisma.recipe.findMany({
      where,
      include: {
        product: true,
        items: {
          include: { componentProduct: true }
        },
        _count: { select: { productionRuns: true } }
      },
      orderBy: { createdAt: 'desc' }
    });
    res.json(recipes);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// 2. Get single recipe by ID
app.get('/api/manufacturing/recipes/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const recipe = await prisma.recipe.findUniqueOrThrow({
      where: { id },
      include: {
        product: true,
        items: {
          include: { componentProduct: true }
        },
        productionRuns: {
          take: 10,
          orderBy: { createdAt: 'desc' }
        }
      }
    });
    res.json(recipe);
  } catch (error: any) {
    res.status(404).json({ error: error.message });
  }
});

// 3. Create a new BOM Recipe
app.post('/api/manufacturing/recipes', async (req: Request, res: Response) => {
  try {
    const { name, productId, outputYield, estimatedOverheadCost, notes, items } = req.body;

    if (!name || !productId || !items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Recipe name, target finished product, and at least 1 raw material / component are required.' });
    }

    const code = await nextSequence(prisma.recipe, 'code', 'BOM-', 3);

    const recipe = await prisma.recipe.create({
      data: {
        code,
        name: name.trim(),
        productId,
        outputYield: parseInt(outputYield || 1, 10),
        estimatedOverheadCost: parseFloat(estimatedOverheadCost || 0),
        notes: notes?.trim() || null,
        items: {
          create: items.map((it: any) => ({
            componentProductId: it.componentProductId,
            quantity: parseFloat(it.quantity || 1),
            notes: it.notes?.trim() || null
          }))
        }
      },
      include: {
        product: true,
        items: {
          include: { componentProduct: true }
        }
      }
    });

    res.status(201).json(recipe);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// 4. Update a BOM Recipe
app.put('/api/manufacturing/recipes/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { name, productId, outputYield, estimatedOverheadCost, notes, items } = req.body;

    const data: any = {};
    if (name !== undefined) data.name = name.trim();
    if (productId !== undefined) data.productId = productId;
    if (outputYield !== undefined) data.outputYield = parseInt(outputYield, 10);
    if (estimatedOverheadCost !== undefined) data.estimatedOverheadCost = parseFloat(estimatedOverheadCost);
    if (notes !== undefined) data.notes = notes?.trim() || null;

    if (items && Array.isArray(items)) {
      // Replace items
      await prisma.recipeItem.deleteMany({ where: { recipeId: id } });
      data.items = {
        create: items.map((it: any) => ({
          componentProductId: it.componentProductId,
          quantity: parseFloat(it.quantity || 1),
          notes: it.notes?.trim() || null
        }))
      };
    }

    const updated = await prisma.recipe.update({
      where: { id },
      data,
      include: {
        product: true,
        items: {
          include: { componentProduct: true }
        }
      }
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// 5. Delete a Recipe
app.delete('/api/manufacturing/recipes/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const existing = await prisma.recipe.findUnique({ where: { id } });
    if (!existing) {
      return res.json({ success: true, message: 'Recipe already removed or does not exist.' });
    }
    await prisma.recipe.delete({ where: { id } });
    res.json({ success: true, message: 'Recipe removed successfully.' });
  } catch (error: any) {
    if (error.code === 'P2025') {
      return res.json({ success: true, message: 'Recipe already removed or does not exist.' });
    }
    res.status(400).json({ error: error.message });
  }
});

// 6. List Production Runs
app.get('/api/manufacturing/production-runs', async (req: Request, res: Response) => {
  try {
    const { recipeId, status, from, to } = req.query;
    const where: any = {};
    if (recipeId && typeof recipeId === 'string' && recipeId !== 'ALL') where.recipeId = recipeId;
    if (status && typeof status === 'string' && status !== 'ALL') where.status = status;
    if (from || to) {
      where.createdAt = {};
      if (from) where.createdAt.gte = new Date(from as string);
      if (to) where.createdAt.lte = new Date(to as string);
    }

    const runs = await prisma.productionRun.findMany({
      where,
      include: {
        recipe: {
          include: { product: true }
        },
        items: {
          include: { product: true }
        }
      },
      orderBy: { createdAt: 'desc' }
    });
    res.json(runs);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// 7. Get single Production Run
app.get('/api/manufacturing/production-runs/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const run = await prisma.productionRun.findUniqueOrThrow({
      where: { id },
      include: {
        recipe: {
          include: { product: true }
        },
        items: {
          include: { product: true }
        }
      }
    });
    res.json(run);
  } catch (error: any) {
    res.status(404).json({ error: error.message });
  }
});

// 8. Create & Execute a Production Run
/** Refuse a production run that would use more raw material than the warehouse holds. */
async function assertRawMaterialStock(tx: any, items: { productId: string; actualQuantity: number }[]) {
  const need = new Map<string, number>();
  for (const it of items) need.set(it.productId, (need.get(it.productId) || 0) + Math.round(it.actualQuantity));
  const short: string[] = [];
  for (const [productId, qty] of need) {
    if (qty <= 0) continue;
    const p = await tx.product.findUnique({ where: { id: productId }, select: { name: true, currentStock: true } });
    if (!p || p.currentStock < qty) short.push(`${p?.name || productId} (need ${qty}, have ${p?.currentStock ?? 0})`);
  }
  if (short.length > 0) throw new Error(`Not enough raw material in the warehouse: ${short.join(', ')}.`);
}

app.post('/api/manufacturing/production-runs', async (req: Request, res: Response) => {
  try {
    const {
      recipeId,
      targetQuantity,
      actualQuantity,
      overheadCost,
      producedBy,
      notes,
      completeImmediately = true
    } = req.body;

    const plannedQty = parseInt(targetQuantity, 10);
    if (isNaN(plannedQty) || plannedQty <= 0) {
      return res.status(400).json({ error: 'Valid positive target quantity required.' });
    }

    const recipe = await prisma.recipe.findUniqueOrThrow({
      where: { id: recipeId },
      include: {
        product: true,
        items: {
          include: { componentProduct: true }
        }
      }
    });

    const outputQty = actualQuantity !== undefined ? parseInt(actualQuantity, 10) : plannedQty;
    const outputYield = recipe.outputYield || 1;
    const batchMultiplier = outputQty / outputYield;

    // Generate batch number BATCH-YYYYMMDD-XXXX
    const today = new Date();
    const dateStr = slDateCompact(today);
    const batchNumber = await nextSequence(prisma.productionRun, 'batchNumber', `BATCH-${dateStr}-`, 4);

    // Calculate component quantities and costs
    let totalRawMaterialCost = 0;
    const itemsData = recipe.items.map((item) => {
      const requiredQty = item.quantity * batchMultiplier;
      const unitCost = item.componentProduct.costPrice || 0;
      const lineCost = requiredQty * unitCost;
      totalRawMaterialCost += lineCost;

      return {
        productId: item.componentProductId,
        plannedQuantity: requiredQty,
        actualQuantity: requiredQty,
        unitCost,
        lineCost
      };
    });

    const additionalOverhead = parseFloat(overheadCost !== undefined ? overheadCost : (recipe.estimatedOverheadCost * batchMultiplier)) || 0;
    const totalProductionCost = totalRawMaterialCost + additionalOverhead;
    const unitCost = outputQty > 0 ? (totalProductionCost / outputQty) : 0;

    if (isNaN(outputQty) || outputQty < 0) {
      return res.status(400).json({ error: 'Actual quantity must be zero or more.' });
    }

    const runStatus = completeImmediately ? 'COMPLETED' : 'IN_PROGRESS';

    // Execute in transaction
    const productionRun = await prisma.$transaction(async (tx) => {
      // Create ProductionRun record
      const run = await tx.productionRun.create({
        data: {
          batchNumber,
          recipeId,
          targetQuantity: plannedQty,
          actualQuantity: completeImmediately ? outputQty : 0,
          status: runStatus,
          totalRawMaterialCost,
          overheadCost: additionalOverhead,
          totalProductionCost,
          unitCost,
          producedBy: producedBy?.trim() || null,
          notes: notes?.trim() || null,
          startDate: today,
          completedAt: completeImmediately ? today : null,
          items: {
            create: itemsData
          }
        },
        include: {
          recipe: { include: { product: true } },
          items: { include: { product: true } }
        }
      });

      if (completeImmediately) {
        await assertRawMaterialStock(tx, itemsData);
        // 1. Deduct raw materials from warehouse stock
        for (const item of itemsData) {
          await tx.product.update({
            where: { id: item.productId },
            data: {
              currentStock: { decrement: Math.round(item.actualQuantity) }
            }
          });

          await tx.stockMovement.create({
            data: {
              productId: item.productId,
              type: 'MANUFACTURING_CONSUMPTION',
              quantity: -Math.round(item.actualQuantity),
              referenceId: batchNumber,
              notes: `Consumed in production batch ${batchNumber} for ${recipe.product.name}`
            }
          });
        }

        // 2. Add finished product to warehouse stock and update costPrice
        await tx.product.update({
          where: { id: recipe.productId },
          data: {
            currentStock: { increment: outputQty },
            costPrice: unitCost > 0 ? parseFloat(unitCost.toFixed(2)) : undefined
          }
        });

        await tx.stockMovement.create({
          data: {
            productId: recipe.productId,
            type: 'MANUFACTURING_OUTPUT',
            quantity: outputQty,
            referenceId: batchNumber,
            notes: `Manufactured ${outputQty} units in production batch ${batchNumber}`
          }
        });
      }

      return run;
    });

    res.status(201).json(productionRun);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// 9. Complete an In-Progress Production Run
app.post('/api/manufacturing/production-runs/:id/complete', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { actualQuantity, notes } = req.body;

    const run = await prisma.productionRun.findUniqueOrThrow({
      where: { id },
      include: {
        recipe: { include: { product: true } },
        items: { include: { product: true } }
      }
    });

    if (run.status !== 'IN_PROGRESS') {
      return res.status(400).json({ error: `Production run is ${run.status.toLowerCase()}; only a run in progress can be completed.` });
    }

    const outputQty = actualQuantity !== undefined && actualQuantity !== '' ? parseInt(actualQuantity, 10) : run.targetQuantity;
    if (isNaN(outputQty) || outputQty < 0) {
      return res.status(400).json({ error: 'Actual quantity must be zero or more.' });
    }
    const completedAt = new Date();
    // Cost per unit follows what was actually made, not the plan
    const finalUnitCost = outputQty > 0 ? run.totalProductionCost / outputQty : 0;

    const updatedRun = await prisma.$transaction(async (tx) => {
      // Claim the run first so a double click cannot add the stock twice
      const claim = await tx.productionRun.updateMany({ where: { id, status: 'IN_PROGRESS' }, data: { status: 'COMPLETED' } });
      if (claim.count === 0) throw new Error('Production run was already completed or cancelled.');
      await assertRawMaterialStock(tx, run.items);

      // 1. Deduct raw materials
      for (const item of run.items) {
        await tx.product.update({
          where: { id: item.productId },
          data: {
            currentStock: { decrement: Math.round(item.actualQuantity) }
          }
        });

        await tx.stockMovement.create({
          data: {
            productId: item.productId,
            type: 'MANUFACTURING_CONSUMPTION',
            quantity: -Math.round(item.actualQuantity),
            referenceId: run.batchNumber,
            notes: `Consumed in batch ${run.batchNumber}`
          }
        });
      }

      // 2. Add finished product
      await tx.product.update({
        where: { id: run.recipe.productId },
        data: {
          currentStock: { increment: outputQty },
          costPrice: finalUnitCost > 0 ? parseFloat(finalUnitCost.toFixed(2)) : undefined
        }
      });

      await tx.stockMovement.create({
        data: {
          productId: run.recipe.productId,
          type: 'MANUFACTURING_OUTPUT',
          quantity: outputQty,
          referenceId: run.batchNumber,
          notes: `Manufactured ${outputQty} units in batch ${run.batchNumber}`
        }
      });

      return tx.productionRun.update({
        where: { id },
        data: {
          status: 'COMPLETED',
          actualQuantity: outputQty,
          unitCost: finalUnitCost,
          completedAt,
          notes: notes !== undefined ? notes : run.notes
        },
        include: {
          recipe: { include: { product: true } },
          items: { include: { product: true } }
        }
      });
    });

    res.json(updatedRun);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// 10. Cancel a Production Run
app.post('/api/manufacturing/production-runs/:id/cancel', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const run = await prisma.productionRun.findUniqueOrThrow({ where: { id } });
    if (run.status === 'COMPLETED') {
      return res.status(400).json({ error: 'Cannot cancel an already completed production run.' });
    }

    const claim = await prisma.productionRun.updateMany({ where: { id, status: 'IN_PROGRESS' }, data: { status: 'CANCELLED' } });
    if (claim.count === 0) {
      return res.status(400).json({ error: 'Production run was already completed or cancelled.' });
    }
    const updated = await prisma.productionRun.findUniqueOrThrow({ where: { id } });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// 11. Manufacturing Summary Stats
app.get('/api/manufacturing/summary', async (_req: Request, res: Response) => {
  try {
    const [totalRuns, activeRecipes, completedRunsAgg] = await Promise.all([
      prisma.productionRun.count(),
      prisma.recipe.count(),
      prisma.productionRun.aggregate({
        where: { status: 'COMPLETED' },
        _sum: {
          actualQuantity: true,
          totalProductionCost: true
        }
      })
    ]);

    res.json({
      totalBatchesCount: totalRuns,
      totalUnitsManufactured: completedRunsAgg._sum.actualQuantity || 0,
      totalProductionCost: completedRunsAgg._sum.totalProductionCost || 0,
      activeRecipesCount: activeRecipes
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ========================================================
// 8. GENERAL & BUSINESS SETTINGS
// ========================================================
// ========================================================
// 12. HR & PAYROLL MANAGEMENT (EMPLOYEES, ATTENDANCE, ADVANCES, PAYROLL)
// ========================================================

// 12.1 EMPLOYEES DIRECTORY
app.get('/api/hr/employees', async (req: Request, res: Response) => {
  try {
    // Automatically detect and sync sales reps and lorry drivers from fleet into staff directory
    await syncFleetAndRepsToEmployees();

    const { department, status, search } = req.query;
    const where: any = {};

    if (department && department !== 'ALL') {
      where.department = department;
    }

    if (status && status !== 'ALL') {
      where.status = status;
    }

    if (search && typeof search === 'string' && search.trim() !== '') {
      const q = search.trim();
      where.OR = [
        { fullName: { contains: q } },
        { callingName: { contains: q } },
        { employeeNumber: { contains: q } },
        { nicNumber: { contains: q } },
        { phone: { contains: q } },
        { designation: { contains: q } }
      ];
    }

    const employees = await prisma.employee.findMany({
      where,
      orderBy: { employeeNumber: 'asc' },
      include: {
        salaryAdvances: {
          where: { status: 'PENDING' }
        }
      }
    });

    res.json(employees);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Explicit endpoint to trigger Fleet & Rep sync
app.post('/api/hr/employees/sync', async (_req: Request, res: Response) => {
  try {
    await syncFleetAndRepsToEmployees();
    const count = await prisma.employee.count();
    res.json({ success: true, message: 'Staff directory successfully synced with fleet & reps', totalEmployees: count });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/hr/employees/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const employee = await prisma.employee.findUniqueOrThrow({
      where: { id },
      include: {
        attendances: {
          take: 31,
          orderBy: { date: 'desc' }
        },
        salaryAdvances: {
          orderBy: { date: 'desc' }
        },
        payrolls: {
          take: 12,
          orderBy: { createdAt: 'desc' }
        }
      }
    });
    res.json(employee);
  } catch (error: any) {
    res.status(404).json({ error: error.message });
  }
});

app.post('/api/hr/employees', async (req: Request, res: Response) => {
  try {
    const {
      fullName,
      callingName,
      nicNumber,
      phone,
      address,
      designation,
      department,
      employmentType,
      joinDate,
      basicSalary,
      dailyRate,
      otHourlyRate,
      allowances,
      commissionRate,
      bankName,
      branchName,
      accountNumber,
      epfNumber,
      userId,
      lorryId,
      notes
    } = req.body;

    if (!fullName || !fullName.trim()) {
      return res.status(400).json({ error: 'Full name is required.' });
    }
    if (!phone || !phone.trim()) {
      return res.status(400).json({ error: 'Phone number is required.' });
    }
    if (!designation || !designation.trim()) {
      return res.status(400).json({ error: 'Designation / job role is required.' });
    }

    // Auto-generate employee number EMP-001, EMP-002...
    const employeeNumber = await generateNextEmployeeNumber();

    const newEmployee = await prisma.employee.create({
      data: {
        employeeNumber,
        fullName: fullName.trim(),
        callingName: callingName?.trim() || null,
        nicNumber: nicNumber?.trim() || null,
        phone: phone.trim(),
        address: address?.trim() || null,
        designation: designation.trim(),
        department: department || 'SALES_FLEET',
        employmentType: employmentType || 'FULL_TIME',
        joinDate: joinDate ? new Date(joinDate) : new Date(),
        status: 'ACTIVE',
        basicSalary: parseFloat(basicSalary) || 0.0,
        dailyRate: parseFloat(dailyRate) || 0.0,
        otHourlyRate: parseFloat(otHourlyRate) || 0.0,
        allowances: parseFloat(allowances) || 0.0,
        commissionRate: parseFloat(commissionRate) || 0.0,
        bankName: bankName?.trim() || null,
        branchName: branchName?.trim() || null,
        accountNumber: accountNumber?.trim() || null,
        epfNumber: epfNumber?.trim() || null,
        userId: userId || null,
        lorryId: lorryId || null,
        notes: notes?.trim() || null
      }
    });

    res.status(201).json(newEmployee);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.put('/api/hr/employees/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const {
      fullName,
      callingName,
      nicNumber,
      phone,
      address,
      designation,
      department,
      employmentType,
      joinDate,
      status,
      basicSalary,
      dailyRate,
      otHourlyRate,
      allowances,
      commissionRate,
      bankName,
      branchName,
      accountNumber,
      epfNumber,
      userId,
      lorryId,
      notes
    } = req.body;

    const updated = await prisma.employee.update({
      where: { id },
      data: {
        fullName: fullName !== undefined ? fullName.trim() : undefined,
        callingName: callingName !== undefined ? callingName.trim() : undefined,
        nicNumber: nicNumber !== undefined ? nicNumber.trim() : undefined,
        phone: phone !== undefined ? phone.trim() : undefined,
        address: address !== undefined ? address.trim() : undefined,
        designation: designation !== undefined ? designation.trim() : undefined,
        department: department !== undefined ? department : undefined,
        employmentType: employmentType !== undefined ? employmentType : undefined,
        joinDate: joinDate ? new Date(joinDate) : undefined,
        status: status !== undefined ? status : undefined,
        basicSalary: basicSalary !== undefined ? parseFloat(basicSalary) : undefined,
        dailyRate: dailyRate !== undefined ? parseFloat(dailyRate) : undefined,
        otHourlyRate: otHourlyRate !== undefined ? parseFloat(otHourlyRate) : undefined,
        allowances: allowances !== undefined ? parseFloat(allowances) : undefined,
        commissionRate: commissionRate !== undefined ? parseFloat(commissionRate) : undefined,
        bankName: bankName !== undefined ? bankName.trim() : undefined,
        branchName: branchName !== undefined ? branchName.trim() : undefined,
        accountNumber: accountNumber !== undefined ? accountNumber.trim() : undefined,
        epfNumber: epfNumber !== undefined ? epfNumber.trim() : undefined,
        userId: userId !== undefined ? userId : undefined,
        lorryId: lorryId !== undefined ? lorryId : undefined,
        notes: notes !== undefined ? notes.trim() : undefined
      }
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.delete('/api/hr/employees/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const payrollCount = await prisma.payroll.count({ where: { employeeId: id } });

    if (payrollCount > 0) {
      // Soft-delete to preserve payroll audit history
      const updated = await prisma.employee.update({
        where: { id },
        data: { status: 'TERMINATED' }
      });
      return res.json({ message: `Employee record archived and set to TERMINATED due to existing payroll history.`, employee: updated });
    }

    await prisma.employee.delete({ where: { id } });
    res.json({ message: 'Employee deleted successfully.' });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// 12.2 DAILY ATTENDANCE
function getSriLankaDayBounds(dateInput?: string) {
  let dateStr = '';
  if (dateInput && /^\d{4}-\d{2}-\d{2}/.test(dateInput.trim())) {
    dateStr = dateInput.trim().slice(0, 10);
  } else {
    dateStr = getSriLankaNow().dateStr;
  }
  const startOfDay = new Date(`${dateStr}T00:00:00.000+05:30`);
  const endOfDay = new Date(`${dateStr}T23:59:59.999+05:30`);
  return { dateStr, startOfDay, endOfDay };
}

function computeDutyHours(checkInTime?: string | null, checkOutTime?: string | null): number {
  if (!checkInTime || !checkOutTime) return 0;
  const [inH, inM] = checkInTime.split(':').map(Number);
  const [outH, outM] = checkOutTime.split(':').map(Number);
  if (isNaN(inH) || isNaN(outH)) return 0;
  const inMins = inH * 60 + (inM || 0);
  const outMins = outH * 60 + (outM || 0);
  const diff = outMins >= inMins ? outMins - inMins : outMins + 24 * 60 - inMins;
  return Math.round((diff / 60) * 100) / 100;
}

app.get('/api/hr/attendance', async (req: Request, res: Response) => {
  try {
    const { date } = req.query;
    const { dateStr, startOfDay, endOfDay } = getSriLankaDayBounds(date as string | undefined);

    const [activeEmployees, attendances] = await Promise.all([
      prisma.employee.findMany({
        where: { status: 'ACTIVE' },
        orderBy: { employeeNumber: 'asc' }
      }),
      prisma.attendance.findMany({
        where: {
          date: {
            gte: startOfDay,
            lte: endOfDay
          }
        },
        include: { employee: true }
      })
    ]);

    // Merge so every active employee has an entry for the day (marked or pending)
    const attendanceMap = new Map<string, any>(attendances.map((a: any) => [a.employeeId, a]));
    const merged = activeEmployees.map((emp: any) => {
      const record = attendanceMap.get(emp.id);
      return {
        employeeId: emp.id,
        employee: emp,
        attendanceId: record?.id || null,
        date: dateStr,
        status: record?.status || 'PRESENT',
        checkInTime: record?.checkInTime || '',
        checkOutTime: record?.checkOutTime || '',
        dutyHours: record?.dutyHours || computeDutyHours(record?.checkInTime, record?.checkOutTime),
        otHours: record?.otHours || 0.0,
        notes: record?.notes || ''
      };
    });

    res.json({
      date: dateStr,
      attendances: merged,
      summary: {
        total: activeEmployees.length,
        present: attendances.filter((a: any) => a.status === 'PRESENT').length,
        halfDay: attendances.filter((a: any) => a.status === 'HALF_DAY').length,
        absent: attendances.filter((a: any) => a.status === 'ABSENT').length,
        leave: attendances.filter((a: any) => a.status === 'LEAVE').length,
        unmarked: activeEmployees.length - attendances.length
      }
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// Staff-wise monthly attendance history (times & status per day)
app.get('/api/hr/attendance/staff/:employeeId', async (req: Request, res: Response) => {
  try {
    const { employeeId } = req.params;
    const lkNow = getSriLankaNow();
    const [defY, defM] = lkNow.dateStr.split('-').map(Number);
    const month = parseInt(req.query.month as string, 10) || defM;
    const year = parseInt(req.query.year as string, 10) || defY;

    const mStr = String(month).padStart(2, '0');
    const lastDay = new Date(year, month, 0).getDate();
    const startOfMonth = new Date(`${year}-${mStr}-01T00:00:00.000+05:30`);
    const endOfMonth = new Date(`${year}-${mStr}-${String(lastDay).padStart(2, '0')}T23:59:59.999+05:30`);

    const [employee, records] = await Promise.all([
      prisma.employee.findUnique({ where: { id: employeeId } }),
      prisma.attendance.findMany({
        where: {
          employeeId,
          date: { gte: startOfMonth, lte: endOfMonth }
        },
        orderBy: { date: 'desc' }
      })
    ]);

    if (!employee) {
      return res.status(404).json({ error: 'Employee not found.' });
    }

    let effectiveLorryId = employee.lorryId || null;
    if (!effectiveLorryId && employee.userId) {
      const linkedUser = await prisma.user.findUnique({
        where: { id: employee.userId },
        select: { lorryId: true }
      });
      if (linkedUser?.lorryId) effectiveLorryId = linkedUser.lorryId;
    }

    let salesCount = 0;
    let totalSales = 0;
    if (effectiveLorryId) {
      const monthOrders = await prisma.order.findMany({
        where: {
          lorryId: effectiveLorryId,
          status: { not: 'CANCELLED' },
          createdAt: { gte: startOfMonth, lte: endOfMonth }
        },
        select: { netTotal: true }
      });
      salesCount = monthOrders.length;
      totalSales = monthOrders.reduce((s: number, o: any) => s + (Number(o.netTotal) || 0), 0);
    }

    const formatted = records.map((r: any) => {
      const dStr = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Colombo',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).format(new Date(r.date));
      return {
        id: r.id,
        date: dStr,
        status: r.status,
        checkInTime: r.checkInTime || '',
        checkOutTime: r.checkOutTime || '',
        dutyHours: r.dutyHours || computeDutyHours(r.checkInTime, r.checkOutTime),
        otHours: r.otHours || 0,
        notes: r.notes || ''
      };
    });

    res.json({
      employee,
      month,
      year,
      records: formatted,
      summary: {
        presentDays: formatted.filter((r: any) => r.status === 'PRESENT').length,
        halfDays: formatted.filter((r: any) => r.status === 'HALF_DAY').length,
        absentDays: formatted.filter((r: any) => r.status === 'ABSENT').length,
        leaveDays: formatted.filter((r: any) => r.status === 'LEAVE').length,
        totalDutyHours: Math.round(formatted.reduce((s: number, r: any) => s + (r.dutyHours || 0), 0) * 10) / 10,
        totalOtHours: Math.round(formatted.reduce((s: number, r: any) => s + (r.otHours || 0), 0) * 10) / 10,
        salesCount,
        totalSales
      }
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/hr/attendance', async (req: Request, res: Response) => {
  try {
    const { employeeId, date, status, checkInTime, checkOutTime, otHours, notes } = req.body;

    if (!employeeId) {
      return res.status(400).json({ error: 'Employee ID is required.' });
    }

    const { startOfDay: attendanceDate } = getSriLankaDayBounds(date);
    const dutyHours = computeDutyHours(checkInTime, checkOutTime);

    const record = await prisma.attendance.upsert({
      where: {
        employeeId_date: {
          employeeId,
          date: attendanceDate
        }
      },
      update: {
        status: status || 'PRESENT',
        checkInTime: checkInTime || null,
        checkOutTime: checkOutTime || null,
        dutyHours,
        otHours: parseFloat(otHours) || 0.0,
        notes: notes !== undefined ? notes : undefined
      },
      create: {
        employeeId,
        date: attendanceDate,
        status: status || 'PRESENT',
        checkInTime: checkInTime || null,
        checkOutTime: checkOutTime || null,
        dutyHours,
        otHours: parseFloat(otHours) || 0.0,
        notes: notes || null
      },
      include: { employee: true }
    });

    res.json(record);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/hr/attendance/bulk', async (req: Request, res: Response) => {
  try {
    const { date, records, markAllPresent } = req.body;
    const { startOfDay: attendanceDate } = getSriLankaDayBounds(date);

    let rowsToProcess = records;

    if (markAllPresent) {
      const activeEmployees = await prisma.employee.findMany({
        where: { status: 'ACTIVE' }
      });
      rowsToProcess = activeEmployees.map((emp: any) => ({
        employeeId: emp.id,
        status: 'PRESENT',
        otHours: 0,
        notes: 'Bulk marked present'
      }));
    }

    if (!Array.isArray(rowsToProcess) || rowsToProcess.length === 0) {
      return res.status(400).json({ error: 'No attendance records provided.' });
    }

    const saved: any[] = [];
    for (const r of rowsToProcess) {
      if (!r.employeeId) continue;
      const dutyHours = computeDutyHours(r.checkInTime, r.checkOutTime);
      const rec = await prisma.attendance.upsert({
        where: {
          employeeId_date: {
            employeeId: r.employeeId,
            date: attendanceDate
          }
        },
        update: {
          status: r.status || 'PRESENT',
          checkInTime: r.checkInTime || null,
          checkOutTime: r.checkOutTime || null,
          dutyHours,
          otHours: parseFloat(r.otHours) || 0.0,
          notes: r.notes || null
        },
        create: {
          employeeId: r.employeeId,
          date: attendanceDate,
          status: r.status || 'PRESENT',
          checkInTime: r.checkInTime || null,
          checkOutTime: r.checkOutTime || null,
          dutyHours,
          otHours: parseFloat(r.otHours) || 0.0,
          notes: r.notes || null
        }
      });
      saved.push(rec);
    }

    res.json({ message: `Successfully recorded attendance for ${saved.length} employees.`, count: saved.length });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// 12.3 SALARY ADVANCES (WIRED TO OPEX & PAYROLL)
app.get('/api/hr/advances', async (req: Request, res: Response) => {
  try {
    const { employeeId, status } = req.query;
    const where: any = {};

    if (employeeId && employeeId !== 'ALL') {
      where.employeeId = employeeId;
    }

    if (status && status !== 'ALL') {
      where.status = status;
    }

    const advances = await prisma.salaryAdvance.findMany({
      where,
      include: { employee: true, payroll: true },
      orderBy: { date: 'desc' }
    });

    res.json(advances);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/hr/advances', async (req: Request, res: Response) => {
  try {
    const { employeeId, amount, date, reason, paymentMethod, notes, syncToExpense = true } = req.body;

    const advAmount = parseFloat(amount);
    if (!employeeId || isNaN(advAmount) || advAmount <= 0) {
      return res.status(400).json({ error: 'Valid employee and positive advance amount required.' });
    }

    const employee = await prisma.employee.findUniqueOrThrow({ where: { id: employeeId } });

    const todayStr = slDateCompact();
    const advanceNumber = await nextSequence(prisma.salaryAdvance, 'advanceNumber', `ADV-${todayStr}-`, 4);
    const advanceDate = date ? new Date(date) : new Date();

    const result = await prisma.$transaction(async (tx) => {
      // 1. Create Salary Advance Record
      const newAdvance = await tx.salaryAdvance.create({
        data: {
          advanceNumber,
          employeeId,
          amount: advAmount,
          date: advanceDate,
          reason: reason?.trim() || 'Mid-month cash advance',
          paymentMethod: paymentMethod || 'CASH',
          status: 'PENDING',
          notes: notes?.trim() || null
        },
        include: { employee: true }
      });

      // 2. WIRED TO WHOLE APP: Auto-create Expense entry under SALARIES so cash outflow is tracked immediately
      if (syncToExpense) {
        const expenseNumber = await nextSequence(tx.expense, 'expenseNumber', `EXP-${todayStr}-`, 4);

        await tx.expense.create({
          data: {
            expenseNumber,
            category: 'SALARIES',
            title: `Salary Advance: ${employee.fullName} (${advanceNumber})`,
            amount: advAmount,
            date: advanceDate,
            paymentMethod: paymentMethod || 'CASH',
            referenceNumber: advanceNumber,
            paidTo: employee.fullName,
            notes: `Salary advance issued to ${employee.designation} ${employee.fullName}. Reason: ${reason || 'N/A'}`,
            lorryId: employee.lorryId || null
          }
        });
      }

      return newAdvance;
    });

    res.status(201).json(result);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.delete('/api/hr/advances/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const advance = await prisma.salaryAdvance.findUniqueOrThrow({ where: { id } });

    if (advance.status === 'DEDUCTED') {
      return res.status(400).json({ error: 'Cannot delete advance that has already been deducted in a settled payroll.' });
    }

    // Delete advance and any auto-created expense linked via referenceNumber
    await prisma.$transaction(async (tx) => {
      await tx.expense.deleteMany({
        where: { referenceNumber: advance.advanceNumber }
      });
      await tx.salaryAdvance.delete({ where: { id } });
    });

    res.json({ message: `Salary advance ${advance.advanceNumber} voided successfully.` });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// 12.4 PAYROLL PROCESSING & AUTOMATIC COMMISSION / EXPENSE WIRING
app.get('/api/hr/payroll', async (req: Request, res: Response) => {
  try {
    const { month, year, employeeId } = req.query;
    const where: any = {};

    if (month) where.month = parseInt(month as string, 10);
    if (year) where.year = parseInt(year as string, 10);
    if (employeeId && employeeId !== 'ALL') where.employeeId = employeeId;

    const payrolls = await prisma.payroll.findMany({
      where,
      include: {
        employee: true,
        salaryAdvances: true
      },
      orderBy: { createdAt: 'desc' }
    });

    res.json(payrolls);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// PREVIEW SALARY CALCULATION FOR AN EMPLOYEE BEFORE FINALIZING
app.get('/api/hr/payroll/preview/:employeeId', async (req: Request, res: Response) => {
  try {
    const { employeeId } = req.params;
    const month = req.query.month ? parseInt(req.query.month as string, 10) : new Date().getMonth() + 1;
    const year = req.query.year ? parseInt(req.query.year as string, 10) : new Date().getFullYear();

    const employee = await prisma.employee.findUniqueOrThrow({ where: { id: employeeId } });

    // Date bounds for the month
    const startOfMonth = new Date(year, month - 1, 1);
    const endOfMonth = new Date(year, month, 0, 23, 59, 59, 999);

    // 1. Attendance aggregation
    const attendances = await prisma.attendance.findMany({
      where: {
        employeeId,
        date: { gte: startOfMonth, lte: endOfMonth }
      }
    });

    const workedDays = attendances.filter((a: any) => a.status === 'PRESENT').length + (attendances.filter((a: any) => a.status === 'HALF_DAY').length * 0.5);
    const absentDays = attendances.filter((a: any) => a.status === 'ABSENT').length;
    const leaveDays = attendances.filter((a: any) => a.status === 'LEAVE').length;
    const totalOtHours = attendances.reduce((acc: number, a: any) => acc + (a.otHours || 0), 0);

    // 2. Earnings calculation
    let basicSalary = employee.basicSalary;
    if (employee.employmentType === 'DAILY_WAGE' && employee.dailyRate > 0) {
      basicSalary = employee.dailyRate * workedDays;
    }

    const otAmount = totalOtHours * (employee.otHourlyRate || 0);
    const allowances = employee.allowances || 0;

    // 3. Sales Rep Commission Cross-Wiring
    let salesCommission = 0;
    let monthlySalesTotal = 0;
    if (employee.commissionRate > 0 && (employee.lorryId || employee.userId)) {
      const orderWhere: any = {
        status: { not: 'CANCELLED' },
        createdAt: { gte: startOfMonth, lte: endOfMonth }
      };
      if (employee.lorryId) {
        orderWhere.lorryId = employee.lorryId;
      }

      const deliveredOrders = await prisma.order.findMany({
        where: orderWhere,
        select: { netTotal: true }
      });

      monthlySalesTotal = deliveredOrders.reduce((acc: number, o: any) => acc + o.netTotal, 0);
      salesCommission = Math.round((monthlySalesTotal * employee.commissionRate) / 100);
    }

    const grossEarnings = basicSalary + otAmount + allowances + salesCommission;

    // 4. Pending Salary Advances to deduct
    const pendingAdvances = await prisma.salaryAdvance.findMany({
      where: {
        employeeId,
        status: 'PENDING',
        date: { lte: endOfMonth }
      }
    });
    const advancesDeducted = pendingAdvances.reduce((acc: number, adv: any) => acc + adv.amount, 0);

    // 5. Unpaid Absence Deduction (No-Pay)
    const standardWorkingDays = 26;
    const dailyBasicRate = basicSalary > 0
      ? Math.round((basicSalary / standardWorkingDays) * 100) / 100
      : (employee.dailyRate || 0);

    const totalUnpaidAbsences = absentDays;
    const absentDeduction = employee.employmentType === 'FULL_TIME'
      ? Math.round(totalUnpaidAbsences * dailyBasicRate)
      : 0;

    // 6. Statutory EPF / ETF (Sri Lankan standard)
    // Employee EPF: 8% of Basic
    // Employer EPF: 12% of Basic
    // Employer ETF: 3% of Basic
    const epfDeduction = employee.employmentType === 'FULL_TIME' ? Math.round(basicSalary * 0.08) : 0;
    const employerEpf = employee.employmentType === 'FULL_TIME' ? Math.round(basicSalary * 0.12) : 0;
    const employerEtf = employee.employmentType === 'FULL_TIME' ? Math.round(basicSalary * 0.03) : 0;

    const totalDeductions = advancesDeducted + epfDeduction + absentDeduction;
    const netPayable = Math.max(0, grossEarnings - totalDeductions);

    res.json({
      employee,
      period: { month, year },
      workedDays,
      absentDays,
      leaveDays,
      otHours: totalOtHours,
      basicSalary,
      otAmount,
      allowances,
      monthlySalesTotal,
      commissionRate: employee.commissionRate,
      salesCommission,
      grossEarnings,
      advancesDeducted,
      pendingAdvances,
      absentDeduction,
      dailyBasicRate,
      epfDeduction,
      employerEpf,
      employerEtf,
      otherDeductions: 0,
      totalDeductions,
      netPayable
    });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/hr/payroll/generate', async (req: Request, res: Response) => {
  try {
    const {
      employeeId,
      month,
      year,
      workedDays,
      absentDays,
      leaveDays,
      otHours,
      basicSalary,
      otAmount,
      allowances,
      salesCommission,
      performanceBonus,
      otherDeductions,
      paymentMethod = 'CASH',
      paymentStatus = 'PAID',
      notes,
      syncToExpense = true
    } = req.body;

    if (!employeeId || !month || !year) {
      return res.status(400).json({ error: 'Employee, month, and year are required.' });
    }

    const employee = await prisma.employee.findUniqueOrThrow({ where: { id: employeeId } });

    // Check if payroll already exists for this employee for this month/year
    const existing = await prisma.payroll.findFirst({
      where: { employeeId, month: parseInt(month, 10), year: parseInt(year, 10) }
    });
    if (existing) {
      return res.status(400).json({ error: `Payslip already generated for ${employee.fullName} for ${month}/${year} (${existing.payslipNumber}).` });
    }

    const parsedMonth = parseInt(month, 10);
    const parsedYear = parseInt(year, 10);
    const endOfMonth = new Date(parsedYear, parsedMonth, 0, 23, 59, 59, 999);

    const bSalary = parseFloat(basicSalary) || employee.basicSalary;
    const ot = parseFloat(otAmount) || 0;
    const allow = parseFloat(allowances) || 0;
    const comm = parseFloat(salesCommission) || 0;
    const bonus = parseFloat(performanceBonus) || 0;
    const otherDed = parseFloat(otherDeductions) || 0;

    const grossEarnings = bSalary + ot + allow + comm + bonus;

    // Find and deduct unsettled advances
    const pendingAdvances = await prisma.salaryAdvance.findMany({
      where: {
        employeeId,
        status: 'PENDING',
        date: { lte: endOfMonth }
      }
    });
    const advancesDeducted = pendingAdvances.reduce((acc: number, a: any) => acc + a.amount, 0);

    const epfDeduction = employee.employmentType === 'FULL_TIME' ? Math.round(bSalary * 0.08) : 0;
    const employerEpf = employee.employmentType === 'FULL_TIME' ? Math.round(bSalary * 0.12) : 0;
    const employerEtf = employee.employmentType === 'FULL_TIME' ? Math.round(bSalary * 0.03) : 0;

    // Unpaid Absence Deduction (No-Pay)
    const standardWorkingDays = 26;
    const dailyBasicRate = bSalary > 0
      ? Math.round((bSalary / standardWorkingDays) * 100) / 100
      : (employee.dailyRate || 0);

    const totalUnpaidAbsences = parseFloat(absentDays) || 0;
    const absentDed = req.body.absentDeduction !== undefined
      ? parseFloat(req.body.absentDeduction) || 0
      : (employee.employmentType === 'FULL_TIME' ? Math.round(totalUnpaidAbsences * dailyBasicRate) : 0);

    const totalOtherDeductions = otherDed + absentDed;
    const totalDeductions = advancesDeducted + epfDeduction + totalOtherDeductions;
    const netPayable = Math.max(0, grossEarnings - totalDeductions);

    const dateStr = slDateCompact();
    const payslipNumber = await nextSequence(prisma.payroll, 'payslipNumber', `PAY-${parsedYear}${parsedMonth.toString().padStart(2, '0')}-`, 4);

    const absentNote = absentDed > 0 ? `Unpaid Absence: -Rs. ${absentDed.toLocaleString()} (${totalUnpaidAbsences} days)` : '';
    const combinedNotes = [notes?.trim(), absentNote].filter(Boolean).join(' | ') || null;

    const result = await prisma.$transaction(async (tx) => {
      // 1. Create Payroll record
      const payroll = await tx.payroll.create({
        data: {
          payslipNumber,
          employeeId,
          month: parsedMonth,
          year: parsedYear,
          workedDays: parseInt(workedDays, 10) || 0,
          absentDays: parseInt(absentDays, 10) || 0,
          leaveDays: parseInt(leaveDays, 10) || 0,
          otHours: parseFloat(otHours) || 0.0,
          basicSalary: bSalary,
          otAmount: ot,
          allowances: allow,
          salesCommission: comm,
          performanceBonus: bonus,
          grossEarnings,
          advancesDeducted,
          epfDeduction,
          employerEpf,
          employerEtf,
          otherDeductions: totalOtherDeductions,
          totalDeductions,
          netPayable,
          paymentStatus,
          paymentMethod,
          paidAt: paymentStatus === 'PAID' ? new Date() : null,
          notes: combinedNotes
        },
        include: { employee: true }
      });

      // 2. Mark pending advances as DEDUCTED and link to this payroll
      if (pendingAdvances.length > 0) {
        await tx.salaryAdvance.updateMany({
          where: { id: { in: pendingAdvances.map((a: any) => a.id) } },
          data: {
            status: 'DEDUCTED',
            payrollId: payroll.id
          }
        });
      }

      // 3. WIRED TO WHOLE APP: Auto-create business Expense if PAID
      if (paymentStatus === 'PAID' && syncToExpense && netPayable > 0) {
        const expenseNumber = await nextSequence(tx.expense, 'expenseNumber', `EXP-${dateStr}-`, 4);

        const createdExpense = await tx.expense.create({
          data: {
            expenseNumber,
            category: 'SALARIES',
            title: `Salary: ${employee.fullName} (${parsedMonth}/${parsedYear})`,
            amount: netPayable,
            date: new Date(),
            paymentMethod,
            referenceNumber: payslipNumber,
            paidTo: employee.fullName,
            notes: `Monthly payroll ${payslipNumber} for ${employee.designation} ${employee.fullName}. Basic: ${bSalary}, Net: ${netPayable}`,
            lorryId: employee.lorryId || null
          }
        });

        await tx.payroll.update({
          where: { id: payroll.id },
          data: { expenseId: createdExpense.id }
        });
      }

      return payroll;
    });

    res.status(201).json(result);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.get('/api/hr/payroll/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const payroll = await prisma.payroll.findUniqueOrThrow({
      where: { id },
      include: {
        employee: true,
        salaryAdvances: true
      }
    });
    res.json(payroll);
  } catch (error: any) {
    res.status(404).json({ error: error.message });
  }
});

app.put('/api/hr/payroll/:id/status', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { status, paymentMethod } = req.body;
    if (!['PAID', 'PENDING'].includes(status)) {
      return res.status(400).json({ error: 'Status must be PAID or PENDING.' });
    }

    const existing = await prisma.payroll.findUniqueOrThrow({
      where: { id },
      include: { employee: true }
    });

    const updated = await prisma.$transaction(async (tx) => {
      const payroll = await tx.payroll.update({
        where: { id },
        data: {
          paymentStatus: status,
          paymentMethod: paymentMethod || existing.paymentMethod,
          paidAt: status === 'PAID' ? (existing.paidAt || new Date()) : null,
          // Back to unpaid: the salary expense goes too, so the books don't show money that wasn't paid
          ...(status !== 'PAID' && existing.expenseId ? { expenseId: null } : {})
        },
        include: { employee: true }
      });
      if (status !== 'PAID' && existing.expenseId) {
        await tx.expense.deleteMany({ where: { id: existing.expenseId } });
      }

      // If transitioning to PAID and no expense exists yet, create OPEX record
      if (status === 'PAID' && !existing.expenseId && existing.netPayable > 0) {
        const dateStr = slDateCompact();
        const expenseNumber = await nextSequence(tx.expense, 'expenseNumber', `EXP-${dateStr}-`, 4);

        const createdExpense = await tx.expense.create({
          data: {
            expenseNumber,
            category: 'SALARIES',
            title: `Salary: ${existing.employee.fullName} (${existing.month}/${existing.year})`,
            amount: existing.netPayable,
            date: new Date(),
            paymentMethod: paymentMethod || existing.paymentMethod || 'CASH',
            referenceNumber: existing.payslipNumber,
            paidTo: existing.employee.fullName,
            notes: `Payslip ${existing.payslipNumber} settled.`,
            lorryId: existing.employee.lorryId || null
          }
        });

        await tx.payroll.update({
          where: { id },
          data: { expenseId: createdExpense.id }
        });
      }

      return payroll;
    });

    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.delete('/api/hr/payroll/:id', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const payroll = await prisma.payroll.findUniqueOrThrow({ where: { id } });

    await prisma.$transaction(async (tx) => {
      // Revert attached salary advances back to PENDING so they can be re-deducted
      await tx.salaryAdvance.updateMany({
        where: { payrollId: id },
        data: {
          status: 'PENDING',
          payrollId: null
        }
      });

      // Remove auto-created expense if exists
      if (payroll.expenseId) {
        await tx.expense.deleteMany({ where: { id: payroll.expenseId } });
      }
      await tx.expense.deleteMany({ where: { referenceNumber: payroll.payslipNumber } });

      await tx.payroll.delete({ where: { id } });
    });

    res.json({ message: `Payslip ${payroll.payslipNumber} deleted. Attached salary advances unlinked back to PENDING.` });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// 12.5 HR DASHBOARD SUMMARY
app.get('/api/hr/summary', async (_req: Request, res: Response) => {
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    const currentMonth = new Date().getMonth() + 1;
    const currentYear = new Date().getFullYear();

    const [employees, todayAttendances, pendingAdvances, monthPayrolls] = await Promise.all([
      prisma.employee.findMany(),
      prisma.attendance.findMany({
        where: { date: { gte: today, lt: tomorrow } }
      }),
      prisma.salaryAdvance.findMany({
        where: { status: 'PENDING' }
      }),
      prisma.payroll.findMany({
        where: { month: currentMonth, year: currentYear }
      })
    ]);

    const activeEmployees = employees.filter((e: any) => e.status === 'ACTIVE');
    const todayPresentCount = todayAttendances.filter((a: any) => a.status === 'PRESENT').length;
    const todayAbsentCount = todayAttendances.filter((a: any) => a.status === 'ABSENT').length;
    const pendingAdvancesTotal = pendingAdvances.reduce((acc: number, a: any) => acc + a.amount, 0);
    const currentMonthPayrollTotal = monthPayrolls.reduce((acc: number, p: any) => acc + p.netPayable, 0);

    const departmentCounts: Record<string, number> = {};
    for (const e of activeEmployees) {
      departmentCounts[e.department] = (departmentCounts[e.department] || 0) + 1;
    }

    res.json({
      totalEmployees: employees.length,
      activeEmployees: activeEmployees.length,
      todayPresentCount,
      todayAbsentCount,
      pendingAdvancesTotal,
      currentMonthPayrollTotal,
      departmentCounts
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/settings', (_req: Request, res: Response) => {
  const settings: Record<string, any> = getSettings();
  const isAdmin = (res.locals.auth as AuthSession | undefined)?.role === 'ADMIN';
  if (!isAdmin) delete settings.adminCreditPasscode;
  res.json(settings);
});

app.put('/api/settings', (req: Request, res: Response) => {
  try {
    const current = getSettings();
    const updated = { ...current, ...req.body };
    if (updated.adminCreditPasscode !== undefined) {
      const passcode = String(updated.adminCreditPasscode || '').trim();
      if (passcode && (passcode.length < 4 || BLOCKED_CREDIT_PASSCODES.has(passcode))) {
        return res.status(400).json({ error: 'Credit override passcode must be at least 4 characters and not 8888.' });
      }
      updated.adminCreditPasscode = passcode;
    }
    saveSettings(updated);
    res.json(updated);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// ========================================================
// BANK MANAGEMENT API
// ========================================================

// --- Bank Accounts ---
app.get('/api/bank/accounts', async (_req: Request, res: Response) => {
  try {
    const accounts = await prisma.bankAccount.findMany({
      where: { isActive: true },
      orderBy: { createdAt: 'asc' },
      include: { _count: { select: { transactions: true } } }
    });
    res.json(accounts);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/bank/accounts', async (req: Request, res: Response) => {
  try {
    const { name, bankName, accountNumber, accountType, balance, color, notes } = req.body;
    if (!name || !bankName || !accountNumber) {
      return res.status(400).json({ error: 'Name, bank name, and account number are required.' });
    }
    const account = await prisma.bankAccount.create({
      data: { name, bankName, accountNumber, accountType: accountType || 'CURRENT', balance: Number(balance) || 0, color: color || '#0C3B9B', notes }
    });
    res.json(account);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.put('/api/bank/accounts/:id', async (req: Request, res: Response) => {
  try {
    const { name, bankName, accountNumber, accountType, color, notes, isActive } = req.body;
    const account = await prisma.bankAccount.update({
      where: { id: req.params.id },
      data: { name, bankName, accountNumber, accountType, color, notes, ...(isActive !== undefined ? { isActive } : {}) }
    });
    res.json(account);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.delete('/api/bank/accounts/:id', async (req: Request, res: Response) => {
  try {
    await prisma.bankAccount.update({ where: { id: req.params.id }, data: { isActive: false } });
    res.json({ success: true });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// --- Bank Transactions ---
app.get('/api/bank/transactions', async (req: Request, res: Response) => {
  try {
    const { accountId, from, to, type, category } = req.query as Record<string, string>;
    const where: any = {};
    if (accountId) where.accountId = accountId;
    if (type) where.type = type;
    if (category) where.category = category;
    if (from || to) {
      where.transactedAt = {};
      if (from) where.transactedAt.gte = new Date(from);
      if (to) where.transactedAt.lte = new Date(to + 'T23:59:59.999Z');
    }
    const transactions = await prisma.bankTransaction.findMany({
      where,
      orderBy: { transactedAt: 'desc' },
      take: 500,
      include: { account: { select: { name: true, bankName: true, color: true } } }
    });
    res.json(transactions);
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

const BANK_TXN_TYPES = ['DEPOSIT', 'WITHDRAWAL', 'TRANSFER_IN', 'TRANSFER_OUT'];

app.post('/api/bank/transactions', async (req: Request, res: Response) => {
  try {
    const { accountId, type, amount, category, description, reference, transactedAt, transferToAccountId, relatedOrderId, relatedSupplierId, relatedEmployeeId } = req.body;
    if (!accountId || !type || !amount || !description) {
      return res.status(400).json({ error: 'Account, type, amount, and description are required.' });
    }
    if (!BANK_TXN_TYPES.includes(type)) {
      return res.status(400).json({ error: `Type must be one of ${BANK_TXN_TYPES.join(', ')}.` });
    }
    const amt = Math.round(Math.abs(Number(amount)) * 100) / 100;
    if (isNaN(amt) || amt <= 0) return res.status(400).json({ error: 'Amount must be a positive number.' });

    const account = await prisma.bankAccount.findUnique({ where: { id: accountId } });
    if (!account) return res.status(404).json({ error: 'Bank account not found.' });

    let toAccount: any = null;
    if (type === 'TRANSFER_OUT' && transferToAccountId) {
      if (transferToAccountId === accountId) return res.status(400).json({ error: 'Cannot transfer to the same account.' });
      toAccount = await prisma.bankAccount.findUnique({ where: { id: transferToAccountId } });
      if (!toAccount) return res.status(404).json({ error: 'Destination bank account not found.' });
    }

    const isCredit = ['DEPOSIT', 'TRANSFER_IN'].includes(type);
    const when = transactedAt ? new Date(transactedAt) : new Date();

    // Both sides of a transfer go in together, and balances move by increment so two entries
    // at the same moment cannot overwrite each other.
    const txn = await prisma.$transaction(async (tx) => {
      const acc = await tx.bankAccount.update({ where: { id: accountId }, data: { balance: { increment: isCredit ? amt : -amt } } });
      const created = await tx.bankTransaction.create({
        data: {
          accountId, type, amount: amt, balanceAfter: acc.balance,
          category: category || 'OTHER', description,
          reference: reference || null,
          transactedAt: when,
          transferToAccountId: toAccount ? toAccount.id : (transferToAccountId || null),
          relatedOrderId: relatedOrderId || null,
          relatedSupplierId: relatedSupplierId || null,
          relatedEmployeeId: relatedEmployeeId || null,
        }
      });
      if (toAccount) {
        const dest = await tx.bankAccount.update({ where: { id: toAccount.id }, data: { balance: { increment: amt } } });
        await tx.bankTransaction.create({
          data: {
            accountId: toAccount.id, type: 'TRANSFER_IN', amount: amt, balanceAfter: dest.balance,
            category: 'TRANSFER', description: `Transfer from ${account.name}`,
            reference: reference || null,
            transactedAt: when,
            transferToAccountId: accountId,
            // Links the two halves so deleting one removes the other
            relatedOrderId: `TRANSFER:${created.id}`,
          }
        });
      }
      return created;
    });

    res.json(txn);
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.delete('/api/bank/transactions/:id', async (req: Request, res: Response) => {
  try {
    const txn = await prisma.bankTransaction.findUnique({ where: { id: req.params.id } });
    if (!txn) return res.status(404).json({ error: 'Transaction not found.' });

    // A transfer is two entries: deleting either side removes both, or the money would vanish or double
    const linked: any[] = [];
    if (txn.type === 'TRANSFER_OUT') {
      const mirror = await prisma.bankTransaction.findFirst({ where: { relatedOrderId: `TRANSFER:${txn.id}` } });
      if (mirror) linked.push(mirror);
    } else if (txn.type === 'TRANSFER_IN' && txn.relatedOrderId?.startsWith('TRANSFER:')) {
      const origin = await prisma.bankTransaction.findUnique({ where: { id: txn.relatedOrderId.slice('TRANSFER:'.length) } });
      if (origin) linked.push(origin);
    }

    await prisma.$transaction(async (tx) => {
      for (const t of [txn, ...linked]) {
        const credit = ['DEPOSIT', 'TRANSFER_IN'].includes(t.type);
        await tx.bankTransaction.delete({ where: { id: t.id } });
        await tx.bankAccount.update({ where: { id: t.accountId }, data: { balance: { increment: credit ? -t.amount : t.amount } } });
      }
    });
    res.json({ success: true, removed: 1 + linked.length });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

// --- Bank Summary ---
app.get('/api/bank/summary', async (_req: Request, res: Response) => {
  try {
    const accounts = await prisma.bankAccount.findMany({ where: { isActive: true } });
    const totalBalance = accounts.reduce((s, a) => s + a.balance, 0);

    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const monthTxns = await prisma.bankTransaction.findMany({
      where: { transactedAt: { gte: startOfMonth } }
    });
    const monthIn = monthTxns.filter(t => ['DEPOSIT', 'TRANSFER_IN'].includes(t.type)).reduce((s, t) => s + t.amount, 0);
    const monthOut = monthTxns.filter(t => ['WITHDRAWAL', 'TRANSFER_OUT'].includes(t.type)).reduce((s, t) => s + t.amount, 0);

    const recentTxns = await prisma.bankTransaction.findMany({
      orderBy: { transactedAt: 'desc' },
      take: 10,
      include: { account: { select: { name: true, color: true } } }
    });

    res.json({ totalBalance, accountCount: accounts.length, monthIn, monthOut, recentTransactions: recentTxns });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

async function seedIfEmpty() {
  try {
    // A brand-new database gets one administrator. The default password must be
    // changed at first login (the server refuses to keep using it).
    const adminUser = await prisma.user.findFirst({ where: { role: 'ADMIN' } });
    if (!adminUser) {
      await prisma.user.create({
        data: {
          username: 'admin',
          password: hashSecret('admin123'),
          fullName: 'Administrator',
          role: 'ADMIN',
          mustChangePassword: true
        }
      });
      console.log('[System Init] Administrator created: admin / admin123 (must be changed at first login).');
    }
  } catch (err) {
    console.error('[System Init] User init check skipped:', err);
  }
}

// ========================================================
// EMPTY BOTTLE LEDGER & REPORTING ENDPOINTS
// ========================================================
app.get('/api/customers/:id/bottle-ledger', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const customer = await prisma.customer.findUnique({
      where: { id },
      select: { id: true, name: true, emptyBottleBalance: true },
    });
    if (!customer) {
      return res.status(404).json({ error: 'Customer not found' });
    }
    const transactions = await (prisma as any).customerBottleTransaction.findMany({
      where: { customerId: id },
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: {
        order: { select: { orderNumber: true, paperBillNumber: true } },
      },
    });
    res.json({
      emptyBottleBalance: customer.emptyBottleBalance || 0,
      transactions,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/customers/:id/bottle-adjust', async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { adjustmentType, quantity, ratePerBottle = 120.0, notes, userId } = req.body;
    const qty = parseInt(quantity, 10);
    if (isNaN(qty) || qty <= 0) {
      return res.status(400).json({ error: 'Valid positive quantity is required.' });
    }

    const result = await prisma.$transaction(async (tx: any) => {
      const customer = await tx.customer.findUniqueOrThrow({ where: { id } });
      const currentBal = customer.emptyBottleBalance || 0;
      const rate = parseFloat(ratePerBottle) > 0 ? parseFloat(ratePerBottle) : 120.0;

      let newBal = currentBal;
      let returnedGood = 0;
      let damagedBottles = 0;
      let missingCharged = 0;
      let totalFeeCharged = 0;
      let type = 'MANUAL_ADJUSTMENT';

      if (adjustmentType === 'RETURN_GOOD') {
        returnedGood = qty;
        newBal = Math.max(0, currentBal - qty);
        type = 'RETURN_COLLECTION';
      } else if (adjustmentType === 'CHARGE_DAMAGE') {
        damagedBottles = qty;
        totalFeeCharged = qty * rate;
        newBal = Math.max(0, currentBal - qty);
        type = 'DAMAGE_CHARGE';
      } else if (adjustmentType === 'CHARGE_MISSING') {
        missingCharged = qty;
        totalFeeCharged = qty * rate;
        newBal = Math.max(0, currentBal - qty);
        type = 'DAMAGE_CHARGE';
      } else {
        // WRITE_OFF
        newBal = Math.max(0, currentBal - qty);
      }

      // A damage / missing-bottle charge is money the shop now owes
      await tx.customer.update({
        where: { id },
        data: {
          emptyBottleBalance: newBal,
          ...(totalFeeCharged > 0 ? { outstandingBalance: { increment: totalFeeCharged } } : {})
        },
      });

      const transaction = await tx.customerBottleTransaction.create({
        data: {
          customerId: id,
          userId: userId || null,
          type,
          deliveredFulls: 0,
          returnedGood,
          damagedBottles,
          missingCharged,
          missingRetained: 0,
          ratePerBottle: rate,
          totalFeeCharged,
          balanceAfter: newBal,
          notes: notes?.trim() || `Manual ${adjustmentType} (${qty} bottles)`,
        },
      });

      return { emptyBottleBalance: newBal, transaction };
    });

    res.json({ success: true, ...result });
  } catch (error: any) {
    res.status(400).json({ error: error.message });
  }
});

app.get('/api/reports/empty-bottles', async (req: Request, res: Response) => {
  try {
    const customersWithBalance = await prisma.customer.findMany({
      where: { emptyBottleBalance: { gt: 0 } },
      select: {
        id: true,
        code: true,
        name: true,
        phone: true,
        city: true,
        emptyBottleBalance: true,
        route: { select: { name: true } },
      },
      orderBy: { emptyBottleBalance: 'desc' },
    });

    const totalOutstandingInMarket = customersWithBalance.reduce(
      (sum, c) => sum + (c.emptyBottleBalance || 0),
      0
    );

    const recentTransactions = await (prisma as any).customerBottleTransaction.findMany({
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: {
        customer: { select: { name: true, code: true } },
        order: { select: { orderNumber: true } },
      },
    });

    const aggregate = await (prisma as any).customerBottleTransaction.aggregate({
      _sum: {
        damagedBottles: true,
        missingCharged: true,
        totalFeeCharged: true,
      },
    });

    res.json({
      totalOutstandingInMarket,
      customersWithBalance,
      totalDamagedCharged: aggregate._sum?.damagedBottles || 0,
      totalMissingCharged: aggregate._sum?.missingCharged || 0,
      totalBottleRevenue: aggregate._sum?.totalFeeCharged || 0,
      recentTransactions,
    });
  } catch (error: any) {
    res.status(500).json({ error: error.message });
  }
});

// ========================================================
// SERVE PRODUCTION FRONTEND (RAILWAY / WEB HOSTING)
// Must stay after every API route: the '*' fallback would otherwise shadow them.
// ========================================================
const distPath = path.join(__dirname, '../dist');
if (fs.existsSync(distPath)) {
  console.log(`[Express] Serving static web bundle from ${distPath}`);
  app.use(express.static(distPath));

  app.get('*', (req: Request, res: Response, next) => {
    if (req.path.startsWith('/api')) return next();
    res.sendFile(path.join(distPath, 'index.html'));
  });
}

app.listen(Number(PORT), HOST, async () => {
  console.log(`[Express Backend] Distributor Server active on http://${HOST}:${PORT}`);
  try {
    await initAuthSecret();
    await loadSettingsFromDatabase();
  } catch (err) {
    console.error('[System Init] Failed to initialise auth/settings. Is the database schema up to date (prisma db push)?', err);
  }
  await seedIfEmpty();
  await syncFleetAndRepsToEmployees();
  await fixLaterPaymentsCountedAsBillCash();
});

// Payments received after a bill used to overwrite its "cash received", so a cheque or a later
// collection showed as cash on the bill's day (dashboard cash handover, reports, rep summaries).
// Put each such bill back to the cash taken with it. Safe to run every start: it only lowers
// figures that later payments raised, and does nothing once they are right.
async function fixLaterPaymentsCountedAsBillCash() {
  try {
    const bills = await prisma.order.findMany({
      where: { status: { not: 'CANCELLED' }, paymentMethod: { not: 'CHEQUE' }, allocations: { some: {} } },
      select: {
        id: true, orderNumber: true, paidAmount: true, cashReceived: true,
        allocations: { select: { amount: true, payment: { select: { paymentMethod: true, chequeStatus: true, notes: true } } } }
      }
    });
    let fixed = 0;
    for (const b of bills) {
      const { billTimeCash } = billMoneySplit(b);
      if ((b.cashReceived || 0) > billTimeCash + 0.005) {
        await prisma.order.update({ where: { id: b.id }, data: { cashReceived: Math.round(billTimeCash * 100) / 100 } });
        fixed++;
      }
    }
    if (fixed > 0) console.log(`[Data fix] ${fixed} bill(s): later payments no longer counted as cash on the bill's day`);
  } catch (err) {
    console.error('[Data fix] Could not check bill cash figures:', err);
  }
}
