import React from 'react';
import {
  LayoutDashboard,
  Boxes,
  Truck,
  Receipt,
  RotateCcw,
  Users,
  BarChart3,
  ShieldCheck,
  Database,
  Settings as SettingsIcon,
  TrendingUp,
  TrendingDown,
  Building2,
  Factory,
  CreditCard,
  Briefcase,
  Award,
  LogOut,
  KeyRound,
  MapPin,
  Landmark,
  Clock,
  FileMinus,
  X
} from 'lucide-react';
import { User } from '../types';
import { canOpenTab } from '../utils/access';

interface SidebarProps {
  currentTab: string;
  onTabChange: (tab: string) => void;
  isOpen?: boolean;
  onClose?: () => void;
  isDesktopOpen?: boolean;
  onToggleDesktop?: () => void;
  currentUser?: User | null;
  onLogout?: () => void;
  onChangePassword?: () => void;
}

interface SidebarSection {
  title: string;
  items: {
    id: string;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    badge?: string;
    badgeTone?: 'step' | 'inward' | 'pnl' | 'expense';
  }[];
}

export const Sidebar: React.FC<SidebarProps> = ({
  currentTab,
  onTabChange,
  isOpen = false,
  onClose,
  isDesktopOpen = false,
  onToggleDesktop,
  currentUser,
  onLogout,
  onChangePassword
}) => {
  const sections: SidebarSection[] = [
    {
      title: 'Overview',
      items: [
        { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
        { id: 'fleet-map', label: 'Live Map', icon: MapPin }
      ]
    },
    {
      title: 'Daily Work',
      items: [
        { id: 'inventory', label: 'Warehouse Stock', icon: Boxes, badge: '1', badgeTone: 'step' },
        { id: 'lorry-loading', label: 'Load Lorries', icon: Truck, badge: '2', badgeTone: 'step' },
        { id: 'bill-entry', label: 'Enter Bills', icon: Receipt, badge: '3', badgeTone: 'step' },
        { id: 'lorry-settlement', label: 'Day-End Settlement', icon: RotateCcw, badge: '4', badgeTone: 'step' },
        { id: 'pre-orders', label: 'Pre-Orders', icon: Clock },
        { id: 'suppliers', label: 'Suppliers', icon: Building2 },
        { id: 'manufacturing', label: 'Production', icon: Factory }
      ]
    },
    {
      title: 'Money & Staff',
      items: [
        { id: 'customers', label: 'Customers', icon: Users },
        { id: 'cheques', label: 'Cheques', icon: CreditCard },
        { id: 'credit-notes', label: 'Credit Notes', icon: FileMinus },
        { id: 'expenses', label: 'Expenses', icon: TrendingDown },
        { id: 'bank-controller', label: 'Bank Accounts', icon: Landmark },
        { id: 'hr-payroll', label: 'Staff & Salaries', icon: Briefcase },
        { id: 'rep-performance', label: 'Rep Performance', icon: Award },
        { id: 'pnl', label: 'Profit & Loss', icon: TrendingUp },
        { id: 'distributor-performance', label: 'Sales Performance', icon: Award },
        { id: 'reports', label: 'Reports', icon: BarChart3 },
        { id: 'settings', label: 'Settings', icon: SettingsIcon }
      ]
    }
  ];

  // Office admin: drop every screen it may not open, and any section left empty
  const visibleSections = sections
    .map(section => ({ ...section, items: section.items.filter(item => canOpenTab(currentUser, item.id)) }))
    .filter(section => section.items.length > 0);

  const handleItemClick = (id: string) => {
    onTabChange(id);
    if (onClose) {
      onClose();
    }
  };

  const getBadgeClass = (isActive: boolean, tone?: 'step' | 'inward' | 'pnl' | 'expense') => {
    if (isActive) {
      return 'bg-white/20 text-white border border-white/30 backdrop-blur-xs';
    }
    switch (tone) {
      case 'inward':
        return 'bg-emerald-50 text-emerald-700 border border-emerald-200/70';
      case 'pnl':
        return 'bg-indigo-50 text-indigo-700 border border-indigo-200/70';
      case 'expense':
        return 'bg-rose-50 text-rose-700 border border-rose-200/70';
      case 'step':
      default:
        return 'bg-slate-100 text-slate-600 border border-slate-200/70';
    }
  };

  const sidebarContent = (
    <div className="flex flex-col justify-between h-full select-none bg-white">
      {/* Top Header & Navigation */}
      <div className="flex-1 overflow-y-auto">
        {/* App Title & Header */}
        <div className="p-5 pb-4 border-b border-slate-100 flex items-center justify-between">
          <div className="flex items-center gap-3.5">
            <div className="w-11 h-11 rounded-2xl bg-white p-1 border-2 border-[#C59B27]/40 shadow-sm shadow-[#0C3B9B]/15 flex items-center justify-center shrink-0">
              <img
                src="/pepsi-logo.png"
                alt="Suriya Sri Holdings"
                className="w-full h-full object-contain"
              />
            </div>
            <div>
              <h1 className="font-extrabold text-slate-900 text-[15px] tracking-tight leading-snug">
                Suriya Sri Holdings
              </h1>
              <span className="text-xs font-semibold text-amber-700/90 block -mt-0.5">
                Distributor Console
              </span>
            </div>
          </div>

          {/* Close button for mobile drawer & desktop collapse */}
          <div className="flex items-center gap-1">
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                className="p-2 text-slate-500 hover:text-slate-600 rounded-xl hover:bg-slate-100 md:hidden transition-colors cursor-pointer"
                aria-label="Close Navigation"
              >
                <X className="w-5 h-5" />
              </button>
            )}
            {onToggleDesktop && (
              <button
                type="button"
                onClick={onToggleDesktop}
                className="hidden md:inline-flex p-2 text-slate-500 hover:text-slate-700 rounded-xl hover:bg-slate-100 transition-colors cursor-pointer"
                title="Close Sidebar"
                aria-label="Close Sidebar"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>
        </div>


        {/* Sectioned Navigation list */}
        <nav className="px-3 py-2 space-y-4">
          {visibleSections.map((section, sIdx) => (
            <div key={section.title} className={sIdx > 0 ? 'pt-1' : ''}>
              <div className="px-3 pb-1.5 text-xs font-bold text-slate-500 uppercase tracking-wider">
                {section.title}
              </div>
              <div className="space-y-1">
                {section.items.map((item) => {
                  const Icon = item.icon;
                  const isActive = currentTab === item.id;
                  return (
                    <button
                      key={item.id}
                      onClick={() => handleItemClick(item.id)}
                      className={`w-full flex items-center justify-between px-3.5 py-2.5 rounded-xl text-[13.5px] transition-all duration-150 text-left group ${isActive
                          ? 'bg-gradient-to-r from-[#0C3B9B] to-[#0A3386] text-white shadow-sm shadow-[#0C3B9B]/25 font-semibold border-l-[3.5px] border-[#C59B27]'
                          : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100/80 font-medium'
                        }`}
                    >
                      <div className="flex items-center gap-3 min-w-0 pr-2">
                        <Icon
                          className={`w-[18px] h-[18px] shrink-0 transition-colors ${isActive ? 'text-white' : 'text-slate-500 group-hover:text-slate-700'
                            }`}
                        />
                        <span className="truncate">{item.label}</span>
                      </div>
                      {item.badge && (
                        <span
                          title={`Step ${item.badge} of the daily work`}
                          className={`text-xs font-bold w-5 h-5 flex items-center justify-center rounded-full shrink-0 whitespace-nowrap transition-colors ${getBadgeClass(
                            isActive,
                            item.badgeTone
                          )}`}
                        >
                          {item.badge}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </nav>
      </div>

      {/* Footer System Status */}
      <div className="p-4 border-t border-slate-100 space-y-2.5 bg-white shrink-0">

        {/* Admin User Profile & Logout */}
        {onLogout && (
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 min-w-0">
              <div className="w-7 h-7 rounded-lg bg-slate-900 text-white flex items-center justify-center font-bold text-xs shrink-0 shadow-xs">
                A
              </div>
              <div className="min-w-0">
                <p className="text-xs font-bold text-slate-800 truncate">
                  {currentUser?.fullName || 'Administrator'}
                </p>
                <p className="text-xs text-slate-500 font-medium truncate">
                  {currentUser?.role === 'OFFICE' ? 'Office Admin' : 'Administrator'}
                </p>
              </div>
            </div>
            <div className="flex items-center gap-0.5 shrink-0">
              {onChangePassword && (
                <button
                  onClick={onChangePassword}
                  className="p-1.5 rounded-lg text-slate-500 hover:text-[#0C3B9B] hover:bg-blue-50 transition cursor-pointer"
                  title="Change my password"
                  aria-label="Change my password"
                >
                  <KeyRound className="w-4 h-4" />
                </button>
              )}
              <button
                onClick={onLogout}
                className="p-1.5 rounded-lg text-slate-500 hover:text-red-600 hover:bg-red-50 transition"
                title="Sign Out to Login Screen"
              >
                <LogOut className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop Collapsible Sidebar (md and up) */}
      <aside
        className={`hidden md:flex bg-white flex-col h-screen shrink-0 transition-all duration-200 ease-in-out overflow-hidden ${
          isDesktopOpen
            ? 'w-[295px] border-r border-slate-200/80 shadow-2xs'
            : 'w-0 border-r-0'
        }`}
        aria-hidden={!isDesktopOpen}
      >
        <div className="w-[295px] h-full flex flex-col">
          {sidebarContent}
        </div>
      </aside>

      {/* Mobile Drawer (under md) */}
      {isOpen && (
        <div className="fixed inset-0 z-50 md:hidden flex">
          {/* Dimmed Backdrop */}
          <div
            onClick={onClose}
            className="fixed inset-0 bg-black/50 backdrop-blur-xs transition-opacity"
            aria-hidden="true"
          />

          {/* Drawer Slide-in Panel */}
          <div className="relative w-[305px] max-w-[85vw] bg-white h-full shadow-2xl z-10 flex flex-col animate-slideIn">
            {sidebarContent}
          </div>
        </div>
      )}
    </>
  );
};
