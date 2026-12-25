import React, { useEffect, useState } from 'react';
import {
  Menu,
  LayoutDashboard,
  Truck,
  Receipt,
  RotateCcw,
  MapPin,
  Package,
  Clock,
  Users
} from 'lucide-react';
import { Sidebar } from './components/Sidebar';
import { Dashboard } from './pages/Dashboard';
import { MapView } from './pages/MapView';
import { Inventory } from './pages/Inventory';
import { LorryLoading } from './pages/LorryLoading';
import { BillEntry } from './pages/BillEntry';
import { RepBilling } from './pages/RepBilling';
import { LorrySettlement } from './pages/LorrySettlement';
import { Customers } from './pages/Customers';
import { Reports } from './pages/Reports';
import { ProfitAndLoss } from './pages/ProfitAndLoss';
import { DistributorPerformance } from './pages/DistributorPerformance';
import { Suppliers } from './pages/Suppliers';
import { Expenses } from './pages/Expenses';
import { Settings } from './pages/Settings';
import { Cheques } from './pages/Cheques';
import { CreditNotes } from './pages/CreditNotes';
import { Manufacturing } from './pages/Manufacturing';
import { HrPayroll } from './pages/HrPayroll';
import { RepPerformanceSimple } from './pages/RepPerformanceSimple';
import { Login } from './pages/Login';
import { RepMobilePortal } from './pages/RepMobilePortal';
import { SupplierPortal } from './pages/SupplierPortal';
import { LorryDeliveryPortal } from './pages/LorryDeliveryPortal';
import { BankController } from './pages/BankController';
import { PreOrders } from './pages/PreOrders';
import { InvoiceModal } from './components/InvoiceModal';
import { ChangePasswordScreen } from './components/ChangePasswordScreen';
import { BillingNotice, BILLING_NOTICE_AFTER_LOGIN_KEY } from './components/BillingNotice';
import { AUTH_EXPIRED_EVENT } from './services/api';
import { Capacitor } from '@capacitor/core';
import { canOpenTab, isOfficeUser } from './utils/access';
import { CurrencyProvider } from './context/CurrencyContext';
import { FontSizeProvider } from './context/FontSizeContext';
import { Order, User } from './types';

// In a web browser (the hosted link), a login ends after this long without anyone using the app.
// The phone apps and the desktop app stay logged in: they run on the staff member's own device and
// must keep working offline.
const IDLE_LIMIT_MS = 30 * 60 * 1000;
const LAST_ACTIVITY_KEY = 'distributor_last_activity';
const idleTimeoutApplies = () =>
  !Capacitor.isNativePlatform() && !/electron/i.test(typeof navigator !== 'undefined' ? navigator.userAgent : '');
const markActivity = () => {
  try { localStorage.setItem(LAST_ACTIVITY_KEY, String(Date.now())); } catch { }
};
const isIdleExpired = () => {
  try {
    const last = Number(localStorage.getItem(LAST_ACTIVITY_KEY) || 0);
    return !last || Date.now() - last > IDLE_LIMIT_MS;
  } catch {
    return true;
  }
};

export const AppContent: React.FC = () => {
  const [currentUser, setCurrentUser] = useState<User | null>(() => {
    try {
      const saved = localStorage.getItem('distributor_auth_user');
      // Opening the link after a long break: ask for the password again
      if (saved && idleTimeoutApplies() && isIdleExpired()) {
        localStorage.removeItem('distributor_auth_user');
        return null;
      }
      return saved ? JSON.parse(saved) : null;
    } catch {
      return null;
    }
  });

  const [currentTab, setCurrentTab] = useState<string>('dashboard');
  const [isMobileDrawerOpen, setIsMobileDrawerOpen] = useState<boolean>(false);
  const [isDesktopSidebarOpen, setIsDesktopSidebarOpen] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('distributor_desktop_sidebar_open');
      return saved === null ? false : saved === 'true';
    } catch {
      return false;
    }
  });
  const [activeInvoiceOrder, setActiveInvoiceOrder] = useState<Order | null>(null);
  const [showChangePassword, setShowChangePassword] = useState<boolean>(false);
  // Real connection state for the header badge
  const [isNetworkOnline, setIsNetworkOnline] = useState<boolean>(() => (typeof navigator === 'undefined' ? true : navigator.onLine));
  useEffect(() => {
    const up = () => setIsNetworkOnline(true);
    const down = () => setIsNetworkOnline(false);
    window.addEventListener('online', up);
    window.addEventListener('offline', down);
    return () => {
      window.removeEventListener('online', up);
      window.removeEventListener('offline', down);
    };
  }, []);

  const toggleDesktopSidebar = () => {
    setIsDesktopSidebarOpen(prev => {
      const next = !prev;
      try {
        localStorage.setItem('distributor_desktop_sidebar_open', String(next));
      } catch { }
      return next;
    });
  };

  const handleLogout = () => {
    localStorage.removeItem('distributor_auth_user');
    try {
      sessionStorage.removeItem('rep_hide_next_stop_card');
      sessionStorage.removeItem('rep_hide_route_strip_card');
    } catch { }
    setCurrentUser(null);
  };

  // The server rejected the saved session (expired, password/PIN changed, or a
  // profile saved before login tokens existed): return to the login screen.
  // Bills and payments queued offline stay in local storage and sync after login.
  useEffect(() => {
    const onExpired = () => handleLogout();
    window.addEventListener(AUTH_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(AUTH_EXPIRED_EVENT, onExpired);
  }, []);

  // Logging out in one browser tab logs out the other tabs too
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === 'distributor_auth_user' && !e.newValue) setCurrentUser(null);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  // Web only: log out after IDLE_LIMIT_MS without a click, key press, touch or scroll. Automatic
  // screen refreshes do not count as use. Activity in any tab keeps all tabs logged in.
  useEffect(() => {
    if (!currentUser || !idleTimeoutApplies()) return;
    markActivity();
    let lastWrite = Date.now();
    const onActivity = () => {
      if (Date.now() - lastWrite > 15_000) {
        lastWrite = Date.now();
        markActivity();
      }
    };
    const check = () => {
      if (isIdleExpired()) handleLogout();
    };
    const events = ['mousedown', 'keydown', 'touchstart', 'scroll', 'wheel'];
    events.forEach(ev => window.addEventListener(ev, onActivity, { passive: true, capture: true }));
    const onVisible = () => { if (document.visibilityState === 'visible') check(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', check);
    const timer = window.setInterval(check, 30_000);
    return () => {
      events.forEach(ev => window.removeEventListener(ev, onActivity, { capture: true } as any));
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', check);
      window.clearInterval(timer);
    };
  }, [currentUser?.id]);

  // 1. Unauthenticated: Render dedicated Login Page
  if (!currentUser) {
    return (
      <Login
        onLoginSuccess={(user) => {
          try {
            sessionStorage.removeItem('rep_hide_next_stop_card');
            sessionStorage.removeItem('rep_hide_route_strip_card');
            // Office and admin: open the payment reminder (if there is one) right after login
            sessionStorage.setItem(BILLING_NOTICE_AFTER_LOGIN_KEY, '1');
          } catch { }
          setCurrentUser(user);
        }}
      />
    );
  }

  // 1b. Account still on a default password: must change it before anything else
  if (currentUser.mustChangePassword) {
    return (
      <ChangePasswordScreen
        user={currentUser}
        onChanged={updated => setCurrentUser(updated)}
        onLogout={handleLogout}
      />
    );
  }

  // 2. Enterprise Supplier Portal (Tier 1 Principal Brand)
  if (currentUser.role === 'SUPPLIER') {
    return <SupplierPortal user={currentUser} onLogout={handleLogout} />;
  }

  // 3. Route Sales Rep: Render dedicated Mobile Rep Portal (Separate from desktop)
  if (currentUser.role === 'REP') {
    return <RepMobilePortal user={currentUser} onLogout={handleLogout} />;
  }

  // 4. Lorry Driver Delivery Portal: Simple 3-step pre-order delivery & bill generation
  if (currentUser.role === 'LORRY') {
    return <LorryDeliveryPortal user={currentUser} onLogout={handleLogout} />;
  }

  // Office admin (limited login): only its own screens, everywhere
  const isOffice = isOfficeUser(currentUser);
  const allowed = (id: string) => canOpenTab(currentUser, id);
  const openTab = (id: string) => setCurrentTab(allowed(id) ? id : 'dashboard');
  const activeTab = allowed(currentTab) ? currentTab : 'dashboard';

  const bottomNavItems = isOffice
    ? [
        { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
        { id: 'inventory', label: 'Stock', icon: Package },
        { id: 'pre-orders', label: 'Pre-Orders', icon: Clock },
        { id: 'customers', label: 'Clients', icon: Users },
        { id: 'menu', label: 'Menu', icon: Menu }
      ]
    : [
        { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
        { id: 'fleet-map', label: 'Map', icon: MapPin },
        { id: 'lorry-loading', label: 'Load', icon: Truck },
        { id: 'bill-entry', label: 'Bills', icon: Receipt },
        { id: 'menu', label: 'Menu', icon: Menu }
      ];

  const handleBottomNavClick = (id: string) => {
    if (id === 'menu') {
      setIsMobileDrawerOpen(true);
    } else {
      openTab(id);
    }
  };

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-[#F1F3F6] text-[#1D1D1F]">
      {/* Sidebar Navigation (Desktop collapsible, Mobile drawer) */}
      <Sidebar
        currentTab={activeTab}
        onTabChange={openTab}
        isOpen={isMobileDrawerOpen}
        onClose={() => setIsMobileDrawerOpen(false)}
        isDesktopOpen={isDesktopSidebarOpen}
        onToggleDesktop={toggleDesktopSidebar}
        currentUser={currentUser}
        onLogout={handleLogout}
        onChangePassword={() => setShowChangePassword(true)}
      />

      {showChangePassword && (
        <ChangePasswordScreen
          voluntary
          user={currentUser}
          onChanged={updated => {
            setCurrentUser(updated);
            setShowChangePassword(false);
          }}
          onCancel={() => setShowChangePassword(false)}
          onLogout={handleLogout}
        />
      )}

      {/* Main Work Area */}
      <main className="flex-1 h-screen overflow-hidden flex flex-col min-w-0">
        {/* Desktop Minimal Top Bar with Hamburger Toggle (md and up) */}
        <header className="print:hidden hidden md:flex items-center justify-between px-4 py-2 bg-white/95 backdrop-blur-md border-b border-slate-200/80 shrink-0 z-20">
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={toggleDesktopSidebar}
              className="p-1.5 text-slate-600 hover:text-slate-900 rounded-xl hover:bg-slate-100 transition cursor-pointer"
              title={isDesktopSidebarOpen ? 'Close Sidebar' : 'Open Sidebar'}
              aria-label={isDesktopSidebarOpen ? 'Close Sidebar' : 'Open Sidebar'}
            >
              <Menu className="w-5 h-5" />
            </button>
            {!isDesktopSidebarOpen && (
              <div className="flex items-center gap-2">
                <div className="w-6 h-6 rounded-lg bg-white p-0.5 border border-[#C59B27]/40 flex items-center justify-center shrink-0">
                  <img src="/pepsi-logo.png" alt="Suriya Sri Holdings" className="w-full h-full object-contain" />
                </div>
                <span className="font-bold text-slate-900 text-sm tracking-tight">
                  Suriya Sri Holdings
                </span>
              </div>
            )}
          </div>

          <div className="flex items-center gap-2">
            <span className={`inline-flex items-center gap-1.5 text-xs font-semibold px-2.5 py-1 rounded-lg border ${isNetworkOnline ? 'text-emerald-700 bg-emerald-50 border-emerald-200/60' : 'text-amber-800 bg-amber-50 border-amber-200'}`}>
              <span className={`w-1.5 h-1.5 rounded-full ${isNetworkOnline ? 'bg-emerald-500' : 'bg-amber-500'}`} />
              {isNetworkOnline ? 'Online' : 'No internet'}
            </span>
          </div>
        </header>

        {/* Mobile Top App Bar (visible on md:hidden) */}
        <header className="print:hidden md:hidden bg-white/95 backdrop-blur-md border-b border-slate-200/80 px-4 py-3 flex items-center justify-between shrink-0 z-20">
          <div className="flex items-center gap-2.5">
            <button
              onClick={() => setIsMobileDrawerOpen(true)}
              className="p-2 -ml-1 text-slate-700 hover:text-slate-900 rounded-xl hover:bg-slate-100 transition"
              aria-label="Open Navigation Menu"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2">
              <div className="w-8 h-8 rounded-xl bg-white p-0.5 border border-[#C59B27]/40 flex items-center justify-center shrink-0 shadow-2xs">
                <img src="/pepsi-logo.png" alt="Suriya Sri Holdings" className="w-full h-full object-contain" />
              </div>
              <span className="font-bold text-slate-900 text-base tracking-tight">
                Suriya Sri Holdings
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <span className={`inline-flex items-center gap-1.5 text-xs font-semibold px-2 py-1 rounded-lg ${isNetworkOnline ? 'text-emerald-700 bg-emerald-50' : 'text-amber-800 bg-amber-50'}`}>
              <span className={`w-1.5 h-1.5 rounded-full ${isNetworkOnline ? 'bg-emerald-500' : 'bg-amber-500'}`} />
              {isNetworkOnline ? 'Online' : 'Offline'}
            </span>
          </div>
        </header>

        {/* Service payment reminder (office and admin only; the server decides if it shows) */}
        <BillingNotice userId={currentUser.id} />

        {/* Dynamic Page Views with bottom padding for mobile bar */}
        <div className={`flex-1 ${activeTab === 'fleet-map' ? 'h-full overflow-hidden flex flex-col' : 'overflow-y-auto'} pb-16 md:pb-0`}>
          {activeTab === 'dashboard' && (
            <Dashboard
              onNavigateToLoading={allowed('lorry-loading') ? () => openTab('lorry-loading') : undefined}
              onNavigateToBillEntry={allowed('bill-entry') ? () => openTab('bill-entry') : undefined}
              onNavigateToSettlement={allowed('lorry-settlement') ? () => openTab('lorry-settlement') : undefined}
              onNavigateToInventory={() => openTab('inventory')}
              onNavigateToExpenses={() => openTab('expenses')}
              onNavigateToPreOrders={() => openTab('pre-orders')}
              onViewInvoice={(order) => setActiveInvoiceOrder(order)}
            />
          )}

          {allowed('fleet-map') && (
          <div className={activeTab === 'fleet-map' ? 'h-full w-full flex-1 flex flex-col min-h-0' : 'hidden'}>
            <MapView
              isVisible={activeTab === 'fleet-map'}
              onNavigateToBillEntry={() => {
                setCurrentTab('bill-entry');
              }}
              onNavigateToLorry={() => {
                setCurrentTab('lorry-loading');
              }}
            />
          </div>
          )}

          {activeTab === 'inventory' && (
            <Inventory 
              onNavigateToSuppliers={allowed('suppliers') ? () => openTab('suppliers') : undefined} 
              currentUser={currentUser} 
            />
          )}

          {activeTab === 'suppliers' && <Suppliers />}

          {activeTab === 'manufacturing' && <Manufacturing />}

          {activeTab === 'lorry-loading' && <LorryLoading />}

          {activeTab === 'bill-entry' && (
            <BillEntry onViewInvoice={(order) => setActiveInvoiceOrder(order)} />
          )}

          {activeTab === 'pre-orders' && <PreOrders />}

          {activeTab === 'rep-billing' && (
            <RepBilling
              user={currentUser}
              onViewInvoice={(order) => setActiveInvoiceOrder(order)}
              onExitToMenu={() => openTab('dashboard')}
            />
          )}

          {activeTab === 'lorry-settlement' && <LorrySettlement />}

          {activeTab === 'customers' && (
            <Customers onViewInvoice={(order) => setActiveInvoiceOrder(order)} />
          )}

          {activeTab === 'hr-payroll' && <HrPayroll />}

          {activeTab === 'cheques' && (
            <Cheques onViewInvoice={(order) => setActiveInvoiceOrder(order)} />
          )}

          {activeTab === 'credit-notes' && <CreditNotes />}

          {activeTab === 'reports' && <Reports />}

          {activeTab === 'expenses' && <Expenses />}

          {activeTab === 'pnl' && <ProfitAndLoss />}

          {activeTab === 'distributor-performance' && <DistributorPerformance />}

          {activeTab === 'rep-performance' && <RepPerformanceSimple />}

          {activeTab === 'settings' && <Settings />}

          {activeTab === 'bank-controller' && <BankController />}
        </div>

        {/* Mobile Bottom Navigation Bar (md:hidden) */}
        <nav className="md:hidden fixed bottom-0 left-0 right-0 bg-white/95 backdrop-blur-md border-t border-slate-200/80 px-2 py-1.5 flex items-center justify-around z-30 shadow-lg">
          {bottomNavItems.map((item) => {
            const Icon = item.icon;
            const isActive = activeTab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => handleBottomNavClick(item.id)}
                className={`flex flex-col items-center justify-center py-1 px-2.5 rounded-xl transition-all duration-150 min-w-[56px] ${
                  isActive
                    ? 'text-[#0C3B9B] font-bold'
                    : 'text-slate-500 hover:text-slate-900 font-medium'
                }`}
              >
                <Icon className={`w-5 h-5 ${isActive ? 'stroke-[2.5]' : 'stroke-[1.8]'}`} />
                <span className="text-xs font-semibold mt-0.5 tracking-tight">{item.label}</span>
              </button>
            );
          })}
        </nav>
      </main>

      {/* Delivery Note & Invoice Preview Modal */}
      <InvoiceModal
        order={activeInvoiceOrder}
        onClose={() => setActiveInvoiceOrder(null)}
      />
    </div>
  );
};

export const App: React.FC = () => {
  return (
    <FontSizeProvider>
      <CurrencyProvider>
        <AppContent />
      </CurrencyProvider>
    </FontSizeProvider>
  );
};

export default App;
