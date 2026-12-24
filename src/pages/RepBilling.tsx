import { printHtml } from '../utils/printHtml';
import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  Users,
  Search,
  AlertCircle,
  ShoppingBag,
  Layers,
  ArrowRight,
  ArrowLeft,
  Plus,
  Trash2,
  Printer,
  Truck,
  ClipboardList,
  Store,
  CreditCard,
  LogOut,
  Check,
  RotateCcw,
  Target,
  Calendar,
  Award,
  X,
  Flame,
  Receipt,
  Coins,
  ChevronDown,
  ChevronUp,
  RefreshCw,
  MapPin,
  LocateFixed,
  Navigation,
  Compass,
  Sparkles,
  Clock,
  Milestone,
  PhoneCall,
  CheckCircle2,
  AlertTriangle,
  ExternalLink,
  ShieldCheck,
  ShieldAlert,
  Camera,
  Barcode,
  MoreHorizontal,
  ChevronRight,
  Radio,
  Wallet,
  Ban,
  Boxes,
  Package,
  ArrowLeftRight,
  Lock,
  Wifi,
  WifiOff,
  BarChart3,
  Gift,
  Tag,
  UserCheck,
  UserX,
  FileText,
  Zap,
  Type
} from 'lucide-react';
import {
  Customer,
  Product,
  Lorry,
  Order,
  User,
  CustomerPayment,
  RepTargetProgress,
  RouteOptimizationResult,
  OptimizedStop,
  RouteStatusResult,
  PreOrder,
  RepAttendanceStatus,
  RepSalarySlipPreview
} from '../types';
import { CustomerService, LorryService, ProductService, OrderService, AuthService, MapService, RouteService, PreOrderService, RepAttendanceService } from '../services/api';
import { useCurrency } from '../context/CurrencyContext';
import { CustomerModal } from '../components/CustomerModal';
import { RepBillsSummaryModal } from '../components/RepBillsSummaryModal';
import { BarcodeScannerModal } from '../components/BarcodeScannerModal';
import { CreditRiskBadge, CustomerAgingCard } from '../components/CreditRiskBadge';
import { AdminPasscodeModal } from '../components/AdminPasscodeModal';
import { CustomerReceiptModal } from '../components/CustomerReceiptModal';
import { RepDirectCollectionModal } from '../components/RepDirectCollectionModal';
import { RepDirectReturnsModal } from '../components/RepDirectReturnsModal';
import { LorryStockExchangeModal } from '../components/LorryStockExchangeModal';
import { FontSizeModal } from '../components/FontSizeControl';
import { useFontSize } from '../context/FontSizeContext';
import { OfflineSyncService, QueuedOfflineBill } from '../services/offlineSync';
import { LiveSyncService } from '../services/liveSync';
import { executeSystemPrint } from '../utils/bluetoothPrinter';
import { resolveTierUnitPrice } from '../utils/pricing';
import { EmptyBottleBar, EmptyBottleState } from '../components/EmptyBottleBar';

interface CartItem {
  productId: string;
  sku: string;
  name: string;
  category: string;
  unit: string;
  unitPrice: number;
  originalUnitPrice: number;
  isManualPrice?: boolean;
  isTierPrice?: boolean;
  activeTierMinQty?: number;
  availableStock: number;
  quantity: number;
  freeQuantity: number;
  manualFree?: boolean;
  discountType?: '%' | 'Rs';
  discountPercent?: number;
  discountAmount?: number;
}

interface RepBillingProps {
  onViewInvoice?: (order: Order) => void;
  onExitToMenu?: () => void;
  initialLorryId?: string;
  user?: User;
  onLogout?: () => void;
}

export const RepBilling: React.FC<RepBillingProps> = ({
  onViewInvoice,
  onExitToMenu: _onExitToMenu,
  initialLorryId,
  user,
  onLogout
}) => {
  const { formatMoney } = useCurrency();
  const { preset: fontPreset } = useFontSize();

  // Current Step: 1 = Customer, 2 = Cart, 3 = Brand, 4 = Products, 5 = Checkout
  const [currentStep, setCurrentStep] = useState<number>(1);

  // Global Data
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [lorries, setLorries] = useState<Lorry[]>([]);
  const [selectedLorryId, setSelectedLorryId] = useState<string>(initialLorryId || '');
  const [loading, setLoading] = useState<boolean>(true);

  // Step 1: Customer
  const [customerSearch, setCustomerSearch] = useState<string>('');
  const [selectedCustomerId, setSelectedCustomerId] = useState<string>('');

  // Guard: Rep cannot enter cart or billing steps without first selecting a customer
  useEffect(() => {
    if (currentStep > 1 && !selectedCustomerId) {
      setCurrentStep(1);
    }
  }, [currentStep, selectedCustomerId]);
  const [billingMethod, setBillingMethod] = useState<'NORMAL' | 'BILL_TO_BILL'>('NORMAL');
  // Pre-orders are the main job at a shop; bill options open only when the rep taps "New bill"
  const [showBillOptions, setShowBillOptions] = useState<boolean>(false);
  useEffect(() => { setShowBillOptions(false); }, [selectedCustomerId]);
  // The shop's waiting pre-orders stay folded away until the rep asks to see them
  const [showShopPreOrders, setShowShopPreOrders] = useState<boolean>(false);
  useEffect(() => { setShowShopPreOrders(false); }, [selectedCustomerId]);
  const [customerUnpaidBills, setCustomerUnpaidBills] = useState<Order[]>([]);
  const [settlePrevAmount, setSettlePrevAmount] = useState<string>('');
  const [collectPrevBill, setCollectPrevBill] = useState<boolean>(false);

  // Step 2 & Cart
  const [cart, setCart] = useState<CartItem[]>([]);

  // Step 3: Brand
  const [selectedBrand, setSelectedBrand] = useState<string>('');

  // Step 4: Product Search
  const [itemSearch, setItemSearch] = useState<string>('');

  // Step 5: Checkout
  const [paymentMethod, setPaymentMethod] = useState<'CASH' | 'CREDIT' | 'PARTIAL' | 'CHEQUE'>('CASH');
  const [partialCashAmount, setPartialCashAmount] = useState<string>('');
  const [chequeNumber, setChequeNumber] = useState<string>('');
  const [bankName, setBankName] = useState<string>('');
  const [chequeDate, setChequeDate] = useState<string>(() => new Date().toISOString().split('T')[0]);
  // Bill Discount State
  const [billDiscountType, setBillDiscountType] = useState<'%' | 'Rs'>('%');
  const [billDiscountValue, setBillDiscountValue] = useState<number>(0);
  const [billDiscountManual, setBillDiscountManual] = useState<boolean>(false);
  const [openItemDiscounts, setOpenItemDiscounts] = useState<Record<string, boolean>>({});
  const [useReturnCredit, setUseReturnCredit] = useState<boolean>(true);
  const [bottleState, setBottleState] = useState<EmptyBottleState>({
    returnedGood: 0,
    damaged: 0,
    missing: 0,
    chargeMissing: false
  });
  const [notes] = useState<string>('');
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [checkoutSuccessOrder, setCheckoutSuccessOrder] = useState<Order | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Credit Stop Override State
  const [showAdminPasscodeModal, setShowAdminPasscodeModal] = useState<boolean>(false);
  const [adminOverridePasscode, setAdminOverridePasscode] = useState<string | null>(null);
  const [authorizedByName, setAuthorizedByName] = useState<string | null>(null);

  // Rep Attendance & Salary Slip State
  const [attendanceStatus, setAttendanceStatus] = useState<RepAttendanceStatus | null>(null);
  const [checkingInOut, setCheckingInOut] = useState<boolean>(false);
  const [showSalarySlipModal, setShowSalarySlipModal] = useState<boolean>(false);
  const [salarySlip, setSalarySlip] = useState<RepSalarySlipPreview | null>(null);
  const [salarySlipRole, setSalarySlipRole] = useState<'REP' | 'DRIVER'>('REP');
  const [loadingSalarySlip, setLoadingSalarySlip] = useState<boolean>(false);

  // Shift Hub (•••) Modal State (Apple iOS Style)
  const [showShiftHubModal, setShowShiftHubModal] = useState<boolean>(false);

  // "My pre-orders": every pre-order this rep took, and where each one is now
  type MyPreOrderTab = 'PENDING' | 'LOADED' | 'FULFILLED' | 'CANCELLED' | 'ALL';
  const [showMyPreOrders, setShowMyPreOrders] = useState<boolean>(false);
  const [myPreOrders, setMyPreOrders] = useState<PreOrder[]>([]);
  const [loadingMyPreOrders, setLoadingMyPreOrders] = useState<boolean>(false);
  const [myPreOrdersError, setMyPreOrdersError] = useState<string | null>(null);
  const [myPreOrdersTab, setMyPreOrdersTab] = useState<MyPreOrderTab>('PENDING');
  const [myPreOrdersSearch, setMyPreOrdersSearch] = useState<string>('');
  const [openMyPreOrderId, setOpenMyPreOrderId] = useState<string | null>(null);
  const loadMyPreOrders = async () => {
    setLoadingMyPreOrders(true);
    setMyPreOrdersError(null);
    try {
      const list = await PreOrderService.getAll({ status: 'ALL' });
      // Office users see everyone's list on the server; in the rep app keep only this user's own
      setMyPreOrders(user?.role === 'REP' ? list : list.filter(po => po.userId === user?.id));
    } catch (err: any) {
      setMyPreOrdersError(err?.response?.data?.error || 'Could not load your pre-orders. Check the internet and try again.');
    } finally {
      setLoadingMyPreOrders(false);
    }
  };
  const [showFontSizeModal, setShowFontSizeModal] = useState<boolean>(false);

  // Add Customer Modal State
  const [showAddCustomerModal, setShowAddCustomerModal] = useState<boolean>(false);

  // Direct Collection & Direct Returns Modal States (Ultra-clean Mobile Options)
  const [showDirectCollectionModal, setShowDirectCollectionModal] = useState<boolean>(false);
  const [showDirectReturnsModal, setShowDirectReturnsModal] = useState<boolean>(false);
  const [activeReceiptPayment, setActiveReceiptPayment] = useState<CustomerPayment | null>(null);

  // Pre-Orders & Advance Bookings State
  const [customerPreOrders, setCustomerPreOrders] = useState<PreOrder[]>([]);
  const [fulfilledPreOrderIds, setFulfilledPreOrderIds] = useState<string[]>([]);
  const [showPreOrderModal, setShowPreOrderModal] = useState<boolean>(false);
  // Shown instead of the pre-order window when the shop must pay its outstanding first
  const [preOrderBlock, setPreOrderBlock] = useState<{ customerName: string; message: string; owes: number } | null>(null);
  const [checkingPreOrderCredit, setCheckingPreOrderCredit] = useState<boolean>(false);
  const [preOrderQtyMap, setPreOrderQtyMap] = useState<Record<string, number | ''>>({});
  const [preOrderSearch, setPreOrderSearch] = useState<string>('');
  const [preOrderSizeFilter, setPreOrderSizeFilter] = useState<string>('ALL');
  const [preOrderSelectedOnly, setPreOrderSelectedOnly] = useState<boolean>(false);
  const [preOrderDeliveryDate, setPreOrderDeliveryDate] = useState<string>(() => {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    return d.toISOString().slice(0, 10);
  });
  const [preOrderStockAvail, setPreOrderStockAvail] = useState<Record<string, number>>({});
  const [preOrderStockLoading, setPreOrderStockLoading] = useState<boolean>(false);
  const [preOrderStockError, setPreOrderStockError] = useState<string | null>(null);
  const [preOrderSubmitError, setPreOrderSubmitError] = useState<string | null>(null);
  const [preOrderItemDiscounts, setPreOrderItemDiscounts] = useState<Record<string, { mode: 'PCT' | 'AMT'; value: string }>>({});
  const [preOrderBillDiscount, setPreOrderBillDiscount] = useState<{ mode: 'PCT' | 'AMT'; value: string }>({ mode: 'PCT', value: '' });
  const [showPreOrderDiscountModal, setShowPreOrderDiscountModal] = useState<boolean>(false);
  const [preOrderNotes, setPreOrderNotes] = useState<string>('');
  const [submittingPreOrder, setSubmittingPreOrder] = useState<boolean>(false);

  // Finished Bills State & Filters
  type BillsDatePreset = 'today' | 'yesterday' | 'thisWeek' | 'thisMonth' | 'all' | 'custom';
  const [finishedBills, setFinishedBills] = useState<Order[]>([]);
  const [loadingFinishedBills, setLoadingFinishedBills] = useState<boolean>(false);
  const [showFinishedBillsModal, setShowFinishedBillsModal] = useState<boolean>(false);
  const [billsViewMode, setBillsViewMode] = useState<'BILLS' | 'ITEMS'>('BILLS');
  const [billsSearch, setBillsSearch] = useState<string>('');
  const [itemSearchQuery, setItemSearchQuery] = useState<string>('');
  const [itemSortFilter, setItemSortFilter] = useState<'QTY_DESC' | 'REVENUE_DESC' | 'NAME'>('QTY_DESC');
  const [billsFilter, setBillsFilter] = useState<'ALL' | 'CASH' | 'CREDIT' | 'CHEQUE'>('ALL');
  const [expandedBillId, setExpandedBillId] = useState<string | null>(null);
  const [showSummaryBillModal, setShowSummaryBillModal] = useState<boolean>(false);

  // Date Range Filter State for Finished Bills
  const [billsDatePreset, setBillsDatePreset] = useState<BillsDatePreset>('today');
  const [billsDateRange, setBillsDateRange] = useState<{ from: string; to: string }>(() => {
    const now = new Date();
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    const end = new Date(now);
    end.setHours(23, 59, 59, 999);
    return { from: start.toISOString(), to: end.toISOString() };
  });
  const [customBillsStart, setCustomBillsStart] = useState<string>(() => new Date().toISOString().slice(0, 10));
  const [customBillsEnd, setCustomBillsEnd] = useState<string>(() => new Date().toISOString().slice(0, 10));

  // Smart Route Optimization & Geofenced Visit State
  const [routeOptimization, setRouteOptimization] = useState<RouteOptimizationResult | null>(null);
  const [loadingRoute, setLoadingRoute] = useState<boolean>(false);
  const [routeViewMode, setRouteViewMode] = useState<'SMART_SEQUENCE' | 'ALL_CUSTOMERS'>('SMART_SEQUENCE');
  const [routeStatus, setRouteStatus] = useState<RouteStatusResult | null>(null);
  const [showSkippedModal, setShowSkippedModal] = useState<boolean>(false);
  const [autoCheckinToast, setAutoCheckinToast] = useState<string | null>(null);

  // Available Lorry Stock Page State (Dedicated full-screen ultra-clean view)
  const [showStockPage, setShowStockPage] = useState<boolean>(false);
  const [showExchangeModal, setShowExchangeModal] = useState<boolean>(false);
  const [stockSearch, setStockSearch] = useState<string>('');
  const [stockCategoryFilter, setStockCategoryFilter] = useState<string>('ALL');
  const [stockSortFilter, setStockSortFilter] = useState<'STOCK_DESC' | 'STOCK_ASC' | 'NAME' | 'PRICE'>('STOCK_DESC');
  const [stockPageToast, setStockPageToast] = useState<string | null>(null);
  const [isRefreshingStock, setIsRefreshingStock] = useState<boolean>(false);
  const [isRefreshingApp, setIsRefreshingApp] = useState<boolean>(false);

  // Offline Billing & Auto-Sync Engine
  const [isOnline, setIsOnline] = useState<boolean>(() => OfflineSyncService.isOnline());
  const [pendingBillsCount, setPendingBillsCount] = useState<number>(() => OfflineSyncService.getPendingCount());
  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  const [syncStatusToast, setSyncStatusToast] = useState<string | null>(null);

  // Synchronous ref guards to prevent accidental double-clicks or parallel sync executions
  const isSubmittingCheckoutRef = useRef<boolean>(false);
  const isSyncingPendingRef = useRef<boolean>(false);

  const handleSyncPending = async () => {
    if (isSyncingPendingRef.current || isSyncing) return;
    const totalPending = OfflineSyncService.getPendingCount();
    if (totalPending === 0) return;

    isSyncingPendingRef.current = true;
    setIsSyncing(true);
    setSyncStatusToast(`🔄 Syncing ${totalPending} offline item(s)...`);

    try {
      const res = await OfflineSyncService.syncAllPendingBills();
      const remaining = OfflineSyncService.getPendingCount();
      setPendingBillsCount(remaining);

      if (res.syncedCount > 0) {
        setSyncStatusToast(`✓ Synced ${res.syncedCount} item(s) with central server!`);
        setTimeout(() => setSyncStatusToast(null), 3500);
        loadTargets(selectedLorryId || undefined);
        loadFinishedBills(selectedLorryId || undefined);
        refreshRepDataRef.current(true);
      } else if (res.errors.length > 0) {
        setSyncStatusToast(`⚠️ Sync failed for ${res.errors.length} item(s). Check connection.`);
        setTimeout(() => setSyncStatusToast(null), 4000);
      } else {
        setSyncStatusToast(null);
      }
    } catch (err) {
      console.warn('[Sync Error]', err);
      setSyncStatusToast('⚠️ Sync error. Will auto-retry.');
      setTimeout(() => setSyncStatusToast(null), 3500);
    } finally {
      setIsSyncing(false);
      isSyncingPendingRef.current = false;
    }
  };

  useEffect(() => {
    // Cross-platform network listener (Web, Desktop, and Android Native Capacitor)
    const cleanupNetwork = OfflineSyncService.initNetworkListener(connected => {
      setIsOnline(connected);
      if (connected) {
        handleSyncPending();
      }
    });

    // Background safety interval: Auto-sync every 30 seconds if bills/collections are pending
    const timer = setInterval(() => {
      if (OfflineSyncService.isOnline() && OfflineSyncService.getPendingCount() > 0 && !isSyncing) {
        handleSyncPending();
      }
    }, 30000);

    return () => {
      cleanupNetwork();
      clearInterval(timer);
    };
  }, []);

  // Next Stop Hero Card Minimized State (toggled via ••• button next to Next Stop badge)
  const [isNextStopMinimized, setIsNextStopMinimized] = useState<boolean>(() => {
    try {
      return localStorage.getItem('rep_next_stop_minimized') === 'true';
    } catch {
      return false;
    }
  });

  // Route Guidance Tiles Dismissed State (removed completely visually until user signs out and signs in again)
  const [isNextStopDismissed, setIsNextStopDismissed] = useState<boolean>(() => {
    try {
      return sessionStorage.getItem('rep_hide_next_stop_card') === 'true';
    } catch {
      return false;
    }
  });

  const [isRouteStripDismissed, setIsRouteStripDismissed] = useState<boolean>(() => {
    try {
      return sessionStorage.getItem('rep_hide_route_strip_card') === 'true';
    } catch {
      return false;
    }
  });

  const handleDismissNextStop = (e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    setIsNextStopDismissed(true);
    try {
      sessionStorage.setItem('rep_hide_next_stop_card', 'true');
    } catch { }
  };

  const handleDismissRouteStrip = (e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    setIsRouteStripDismissed(true);
    try {
      sessionStorage.setItem('rep_hide_route_strip_card', 'true');
    } catch { }
  };

  const handleRestoreRouteTiles = () => {
    setIsNextStopDismissed(false);
    setIsRouteStripDismissed(false);
    try {
      sessionStorage.removeItem('rep_hide_next_stop_card');
      sessionStorage.removeItem('rep_hide_route_strip_card');
    } catch { }
  };

  const handleLogoutRep = () => {
    try {
      sessionStorage.removeItem('rep_hide_next_stop_card');
      sessionStorage.removeItem('rep_hide_route_strip_card');
    } catch { }
    if (onLogout) onLogout();
  };

  const toggleNextStopMinimized = () => {
    setIsNextStopMinimized(prev => {
      const next = !prev;
      try {
        localStorage.setItem('rep_next_stop_minimized', String(next));
      } catch { }
      return next;
    });
  };

  // Live GPS Beacon State (Broadcast driver location to office fleet map)
  // STRICT: Only mobile sales reps on route (role === 'REP') are allowed to broadcast vehicle GPS!
  const isRepRole = user?.role === 'REP';
  type GpsGateStatus = 'CHECKING' | 'GRANTED' | 'DENIED' | 'UNSUPPORTED';
  const [gpsStatus, setGpsStatus] = useState<GpsGateStatus>(isRepRole ? 'CHECKING' : 'GRANTED');
  const [gpsError, setGpsError] = useState<string | null>(null);
  const [isVerifyingGps, setIsVerifyingGps] = useState<boolean>(false);
  const [isGpsActive, setIsGpsActive] = useState<boolean>(isRepRole);
  const [currentGpsCoords, setCurrentGpsCoords] = useState<{ lat: number; lng: number } | null>(null);
  const [lastGpsSyncTime, setLastGpsSyncTime] = useState<Date | null>(null);

  // Mandatory GPS Access Verifier for Sales Reps
  const verifyAndEnableGps = (showToastOnSuccess = false) => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      setGpsStatus('UNSUPPORTED');
      setGpsError('Geolocation is not supported by your mobile browser. Please use Chrome or Safari.');
      return;
    }

    setIsVerifyingGps(true);
    setGpsError(null);

    navigator.geolocation.getCurrentPosition(
      pos => {
        const lat = pos.coords.latitude;
        const lng = pos.coords.longitude;
        if (Math.abs(lat) > 0.001 || Math.abs(lng) > 0.001) {
          setCurrentGpsCoords({ lat, lng });
          setGpsStatus('GRANTED');
          setIsGpsActive(true);
          setLastGpsSyncTime(new Date());

          const lorryToUpdate = selectedLorryId || initialLorryId || user?.lorryId;
          if (lorryToUpdate) {
            const payload = {
              latitude: lat,
              longitude: lng,
              speed: pos.coords.speed != null && pos.coords.speed >= 0 ? Math.round(pos.coords.speed * 3.6) : null,
              heading: pos.coords.heading != null && !isNaN(pos.coords.heading) && pos.coords.heading >= 0 ? Math.round(pos.coords.heading) : null,
              userId: user?.id
            };
            MapService.updateDriverLocation(lorryToUpdate, payload)
              .then((res: any) => {
                const visitedShop = res?.autoVisitedShop || res?.data?.autoVisitedShop;
                if (visitedShop) {
                  setAutoCheckinToast(`📍 Arrived at "${visitedShop}" — Geofence Verified!`);
                  setTimeout(() => setAutoCheckinToast(null), 7000);
                  loadOptimizedRoute(undefined, { lat, lng });
                }
              })
              .catch(err => console.warn('[Driver GPS Initial Beacon] Update failed:', err));
          } else if (user?.role === 'REP') {
            // No lorry: still let the office see where the rep is
            MapService.updateRepLocation({ latitude: lat, longitude: lng })
              .catch(err => console.warn('[Rep GPS Initial Beacon] Update failed:', err));
          }

          if (showToastOnSuccess) {
            setAutoCheckinToast('🟢 GPS live signal verified & coordinates refreshed!');
            setTimeout(() => setAutoCheckinToast(null), 4000);
          }
        } else {
          setGpsStatus('DENIED');
          setGpsError('Invalid GPS coordinates received. Please ensure your device has a clear GPS view.');
        }
        setIsVerifyingGps(false);
      },
      err => {
        console.warn('[Mandatory GPS Check] Error:', err);
        setIsVerifyingGps(false);
        setGpsStatus('DENIED');
        if (err.code === 1) {
          setGpsError('Location permission denied. Please enable location in your browser and phone settings.');
        } else if (err.code === 2) {
          setGpsError('GPS signal unavailable. Please ensure GPS / Location is switched ON in your phone settings.');
        } else if (err.code === 3) {
          setGpsError('GPS request timed out. Please check your phone settings and try again.');
        } else {
          setGpsError(err.message || 'Unable to access GPS location.');
        }
      },
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 0 }
    );
  };

  // Auto-verify GPS on mount for mobile Reps
  useEffect(() => {
    if (isRepRole) {
      verifyAndEnableGps();
    }
  }, [isRepRole]);

  // Load AI TSP Optimized Route for current lorry
  const loadOptimizedRoute = async (targetLorry?: Lorry, coords?: { lat: number; lng: number } | null) => {
    const l = targetLorry || selectedLorry;
    if (!l?.routeId) return;
    try {
      setLoadingRoute(true);
      const activeCoords = coords !== undefined ? coords : currentGpsCoords;
      const opt = await RouteService.getOptimizedRoute(l.routeId, {
        lorryId: l.id,
        currentLatitude: activeCoords?.lat,
        currentLongitude: activeCoords?.lng
      });
      setRouteOptimization(opt);

      // Audit status (visited vs skipped stores)
      const statusRes = await LorryService.getRouteStatus(l.id);
      setRouteStatus(statusRes);
    } catch (err) {
      console.warn('[Smart Route] Failed to load route optimization:', err);
    } finally {
      setLoadingRoute(false);
    }
  };

  // Launch universal turn-by-turn navigation (Google Maps web/app intent)
  const handleNavigateToCustomer = (customer: Customer, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    if (customer.latitude != null && customer.longitude != null) {
      const url = `https://www.google.com/maps/dir/?api=1&destination=${customer.latitude},${customer.longitude}&travelmode=driving`;
      window.open(url, '_blank');
    } else {
      alert(`No location saved for ${customer.name} yet. When you are at the shop, tap "Save location".`);
    }
  };

  // Save the rep's current GPS spot as the shop's location (one tap, then one confirm)
  const [savingLocationId, setSavingLocationId] = useState<string | null>(null);
  const handleSaveCustomerLocation = (customer: Customer) => {
    if (savingLocationId) return;
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      alert('This phone cannot share its location. Turn on Location and try again.');
      return;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      alert('No internet. Connect to the internet, then tap "Save location" again.');
      return;
    }
    setSavingLocationId(customer.id);
    navigator.geolocation.getCurrentPosition(
      async pos => {
        const lat = pos.coords.latitude;
        const lng = pos.coords.longitude;
        const accuracy = Math.round(pos.coords.accuracy || 0);
        if (Math.abs(lat) < 0.001 && Math.abs(lng) < 0.001) {
          setSavingLocationId(null);
          alert('Could not get a good GPS reading. Step outside or near a window and try again.');
          return;
        }
        const hadLocation = customer.latitude != null && customer.longitude != null;
        const accuracyNote = accuracy > 0
          ? (accuracy > 100
            ? `\n\nGPS is weak right now (about ${accuracy} m off). For a better pin, wait a moment or step outside, then try again.`
            : `\n\nGPS accuracy: about ${accuracy} m.`)
          : '';
        const question = hadLocation
          ? `Change the location of "${customer.name}" to where you are standing now?${accuracyNote}`
          : `Save where you are standing now as the location of "${customer.name}"?${accuracyNote}`;
        if (!window.confirm(question)) {
          setSavingLocationId(null);
          return;
        }
        try {
          const updated = await CustomerService.update(customer.id, { latitude: lat, longitude: lng });
          setCustomers(prev => prev.map(c => c.id === customer.id
            ? { ...c, latitude: updated?.latitude ?? lat, longitude: updated?.longitude ?? lng }
            : c));
          setAutoCheckinToast(`📍 Location saved for "${customer.name}"`);
          setTimeout(() => setAutoCheckinToast(null), 4000);
          loadOptimizedRoute(undefined, { lat, lng });
        } catch (err: any) {
          alert(err?.response?.data?.error || 'Could not save the location. Check the internet and try again.');
        } finally {
          setSavingLocationId(null);
        }
      },
      err => {
        setSavingLocationId(null);
        if (err.code === 1) {
          alert('Location permission is off. Allow location for this app in your phone settings, then try again.');
        } else {
          alert('Could not get your location. Make sure Location is ON and try again.');
        }
      },
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 }
    );
  };

  // Camera Barcode Scanner Modal State
  const [showBarcodeScanner, setShowBarcodeScanner] = useState<boolean>(false);

  // Handle scanned barcode or SKU code
  const handleBarcodeScanned = async (code: string): Promise<boolean> => {
    const cleanCode = code.trim().toLowerCase();

    // 1. Try instant local match in lorry-loaded products only
    let matchedProduct = lorryProducts.find(
      p =>
        (p.sku && p.sku.toLowerCase() === cleanCode) ||
        (p.barcode && p.barcode.toLowerCase() === cleanCode) ||
        p.id.toLowerCase() === cleanCode
    );

    // 2. If not found locally, query server scan lookup
    if (!matchedProduct) {
      try {
        const scanRes = await ProductService.scanBarcode(code.trim(), selectedLorryId || undefined);
        if (scanRes && scanRes.found && scanRes.product) {
          matchedProduct = scanRes.product;
          setProducts(prev => (prev.some(p => p.id === scanRes.product.id) ? prev : [...prev, scanRes.product]));
        }
      } catch (err) {
        console.warn('[Scan Barcode] Server lookup error:', err);
      }
    }

    if (!matchedProduct) {
      return false;
    }

    // Add 1 unit of product to cart
    addToCart(matchedProduct, 1);
    return true;
  };

  // Background GPS Ping Effect (STRICTLY for mobile Sales Reps on route)
  useEffect(() => {
    // 1. Strict Guard: Admins/backoffice staff must NEVER broadcast office location as a lorry!
    if (!user || user.role !== 'REP') {
      return;
    }
    // 2. Must be actively enabled (with no lorry the rep's own position is still sent)
    if (!isGpsActive) {
      return;
    }
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      return;
    }

    let isMounted = true;
    let watchId: number | null = null;

    // 1. Instant Real-Time GPS Cutoff Watcher
    // If driver swipes down notification bar and turns off Location/GPS, this fires within ~1 second!
    if (navigator.geolocation.watchPosition) {
      watchId = navigator.geolocation.watchPosition(
        pos => {
          if (!isMounted) return;
          if (pos.coords.latitude && pos.coords.longitude) {
            // Keep coordinates live
            setCurrentGpsCoords({ lat: pos.coords.latitude, lng: pos.coords.longitude });
          }
        },
        err => {
          console.warn('[Real-Time GPS Watcher] Cutoff detected:', err.message);
          if (isMounted && isRepRole && (err.code === 1 || err.code === 2)) {
            setGpsStatus('DENIED');
            setGpsError(
              err.code === 1
                ? 'Location permission was turned off. Turn GPS back on to continue invoicing.'
                : 'Device GPS was turned off. Please re-enable Location in phone settings to continue.'
            );
          }
        },
        { enableHighAccuracy: true, timeout: 10000, maximumAge: 3000 }
      );
    }

    // 2. Browser Permission Status Change Listener
    if (navigator.permissions && navigator.permissions.query) {
      navigator.permissions.query({ name: 'geolocation' }).then(status => {
        status.onchange = () => {
          if (!isMounted) return;
          if (status.state === 'denied') {
            setGpsStatus('DENIED');
            setGpsError('Location permission was revoked in browser settings. Turn GPS back on to continue.');
          }
        };
      }).catch(() => { });
    }

    const pingLocation = () => {
      if (!isGpsActive || !isMounted) return;

      navigator.geolocation.getCurrentPosition(
        pos => {
          if (!isMounted) return;
          const lat = pos.coords.latitude;
          const lng = pos.coords.longitude;

          // Reject invalid coordinates
          if (Math.abs(lat) < 0.001 && Math.abs(lng) < 0.001) return;

          const payload = {
            latitude: lat,
            longitude: lng,
            speed: pos.coords.speed != null && pos.coords.speed >= 0 ? Math.round(pos.coords.speed * 3.6) : null,
            heading: pos.coords.heading != null && !isNaN(pos.coords.heading) && pos.coords.heading >= 0 ? Math.round(pos.coords.heading) : null,
            userId: user.id
          };

          setCurrentGpsCoords({ lat, lng });
          if (!selectedLorryId) {
            MapService.updateRepLocation(payload)
              .then(() => { if (isMounted) setLastGpsSyncTime(new Date()); })
              .catch(err => console.warn('[Rep GPS Beacon] Update failed:', err));
            return;
          }
          MapService.updateDriverLocation(selectedLorryId, payload)
            .then((res: any) => {
              if (isMounted) {
                setLastGpsSyncTime(new Date());
                const visitedShop = res?.autoVisitedShop || res?.data?.autoVisitedShop;
                if (visitedShop) {
                  setAutoCheckinToast(`📍 Arrived at "${visitedShop}" — Geofence Verified!`);
                  setTimeout(() => setAutoCheckinToast(null), 7000);
                  loadOptimizedRoute(undefined, { lat, lng });
                }
              }
            })
            .catch(err => console.warn('[Driver GPS Beacon] Update failed:', err));
        },
        err => {
          console.warn('[Driver GPS Beacon] Geolocation error:', err.message);
          // If rep revoked permission or turned off location midway through shift, re-lock the screen!
          if (isMounted && isRepRole && (err.code === 1 || err.code === 2)) {
            setGpsStatus('DENIED');
            setGpsError(
              err.code === 1
                ? 'Location permission was turned off. Turn GPS back on to continue invoicing.'
                : 'GPS signal lost or turned off. Please re-enable location.'
            );
          }
        },
        { enableHighAccuracy: true, timeout: 12000, maximumAge: 5000 }
      );
    };

    pingLocation();
    const interval = setInterval(pingLocation, 15000); // sync every 15s for live route tracking
    return () => {
      isMounted = false;
      clearInterval(interval);
      if (watchId !== null && navigator.geolocation.clearWatch) {
        navigator.geolocation.clearWatch(watchId);
      }
    };
  }, [selectedLorryId, isGpsActive, user]);

  const getBillsRangeForPreset = (
    preset: BillsDatePreset,
    customS?: string,
    customE?: string
  ): { from: string; to: string } => {
    const now = new Date();
    if (preset === 'all') {
      return { from: '', to: '' };
    }
    if (preset === 'yesterday') {
      const yStart = new Date(now);
      yStart.setDate(yStart.getDate() - 1);
      yStart.setHours(0, 0, 0, 0);
      const yEnd = new Date(now);
      yEnd.setDate(yEnd.getDate() - 1);
      yEnd.setHours(23, 59, 59, 999);
      return { from: yStart.toISOString(), to: yEnd.toISOString() };
    }
    if (preset === 'thisWeek') {
      const d = new Date(now);
      const day = d.getDay();
      const diff = d.getDate() - day + (day === 0 ? -6 : 1);
      const weekStart = new Date(d.setDate(diff));
      weekStart.setHours(0, 0, 0, 0);
      const weekEnd = new Date(now);
      weekEnd.setHours(23, 59, 59, 999);
      return { from: weekStart.toISOString(), to: weekEnd.toISOString() };
    }
    if (preset === 'thisMonth') {
      const monthStart = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
      const monthEnd = new Date(now);
      monthEnd.setHours(23, 59, 59, 999);
      return { from: monthStart.toISOString(), to: monthEnd.toISOString() };
    }
    if (preset === 'custom') {
      const s = customS || customBillsStart;
      const e = customE || customBillsEnd;
      const cStart = new Date(s);
      cStart.setHours(0, 0, 0, 0);
      const cEnd = new Date(e);
      cEnd.setHours(23, 59, 59, 999);
      return { from: cStart.toISOString(), to: cEnd.toISOString() };
    }
    // Default 'today'
    const tStart = new Date(now);
    tStart.setHours(0, 0, 0, 0);
    const tEnd = new Date(now);
    tEnd.setHours(23, 59, 59, 999);
    return { from: tStart.toISOString(), to: tEnd.toISOString() };
  };

  const billsDateRangeLabel = useMemo(() => {
    if (billsDatePreset === 'today') return 'Today';
    if (billsDatePreset === 'yesterday') return 'Yesterday';
    if (billsDatePreset === 'thisWeek') return 'This Week';
    if (billsDatePreset === 'thisMonth') return 'This Month';
    if (billsDatePreset === 'all') return 'All Time';
    return `${customBillsStart} to ${customBillsEnd}`;
  }, [billsDatePreset, customBillsStart, customBillsEnd]);

  const loadFinishedBills = async (
    lorryIdToUse?: string,
    rangeToUse?: { from: string; to: string }
  ) => {
    try {
      setLoadingFinishedBills(true);
      const targetLorry = lorryIdToUse || selectedLorryId || initialLorryId;
      const activeRange = rangeToUse !== undefined ? rangeToUse : billsDateRange;
      const orders = await OrderService.getAll(
        undefined,
        targetLorry || undefined,
        undefined,
        activeRange.from || activeRange.to ? undefined : 300,
        activeRange.from || undefined,
        activeRange.to || undefined
      );
      setFinishedBills(orders);
    } catch (err) {
      console.error('Failed to load finished bills', err);
    } finally {
      setLoadingFinishedBills(false);
    }
  };

  const handleDatePresetChange = (newPreset: BillsDatePreset) => {
    setBillsDatePreset(newPreset);
    if (newPreset !== 'custom') {
      const range = getBillsRangeForPreset(newPreset);
      setBillsDateRange(range);
      loadFinishedBills(undefined, range);
    }
  };

  const handleApplyCustomDates = () => {
    if (!customBillsStart || !customBillsEnd) return;
    const range = getBillsRangeForPreset('custom', customBillsStart, customBillsEnd);
    setBillsDateRange(range);
    loadFinishedBills(undefined, range);
  };

  // Targets Modal State
  const [showTargetModal, setShowTargetModal] = useState<boolean>(false);
  const [targetProgress, setTargetProgress] = useState<RepTargetProgress | null>(null);
  const [loadingTargets, setLoadingTargets] = useState<boolean>(false);

  const loadTargets = async (lorryIdToUse?: string) => {
    try {
      setLoadingTargets(true);
      const userFromStorage = (() => {
        try {
          const s = localStorage.getItem('distributor_auth_user');
          return s ? JSON.parse(s) : null;
        } catch {
          return null;
        }
      })();
      const activeUser = user || userFromStorage;
      const data = await AuthService.getMyTargets({
        userId: activeUser?.id,
        lorryId: lorryIdToUse || selectedLorryId || initialLorryId || activeUser?.lorryId
      });
      setTargetProgress(data);
    } catch (err) {
      console.error('Failed to load rep targets', err);
    } finally {
      setLoadingTargets(false);
    }
  };

  const loadAttendanceStatus = async (lorryId?: string) => {
    try {
      const lid = lorryId || selectedLorryId;
      const status = await RepAttendanceService.getTodayStatus({
        userId: user?.id,
        lorryId: lid || undefined
      });
      setAttendanceStatus(status);
    } catch (err) {
      console.warn('Failed to load rep attendance status', err);
    }
  };

  const handleCheckIn = async () => {
    try {
      setCheckingInOut(true);
      let latitude: number | undefined;
      let longitude: number | undefined;
      if (typeof navigator !== 'undefined' && navigator.geolocation) {
        try {
          const pos: any = await new Promise((resolve, reject) => {
            navigator.geolocation.getCurrentPosition(resolve, reject, {
              timeout: 6000,
              enableHighAccuracy: true
            });
          });
          latitude = pos?.coords?.latitude;
          longitude = pos?.coords?.longitude;
        } catch {
          // Non-blocking geolocation
        }
      }

      const res = await RepAttendanceService.checkIn({
        userId: user?.id,
        lorryId: selectedLorryId || undefined,
        latitude,
        longitude
      });
      setSyncStatusToast(res.message || 'Morning check-in recorded successfully!');
      setTimeout(() => setSyncStatusToast(null), 3500);
      await loadAttendanceStatus();
    } catch (err: any) {
      alert(err?.response?.data?.error || err.message || 'Failed to check in');
    } finally {
      setCheckingInOut(false);
    }
  };

  const handleCheckOut = async () => {
    if (!window.confirm('Are you sure you want to Check Out and conclude today’s field shift? Your duty hours will be recorded for payroll.')) {
      return;
    }
    try {
      setCheckingInOut(true);
      let latitude: number | undefined;
      let longitude: number | undefined;
      if (typeof navigator !== 'undefined' && navigator.geolocation) {
        try {
          const pos: any = await new Promise((resolve, reject) => {
            navigator.geolocation.getCurrentPosition(resolve, reject, {
              timeout: 6000,
              enableHighAccuracy: true
            });
          });
          latitude = pos?.coords?.latitude;
          longitude = pos?.coords?.longitude;
        } catch {
          // Non-blocking geolocation
        }
      }

      const res = await RepAttendanceService.checkOut({
        userId: user?.id,
        lorryId: selectedLorryId || undefined,
        latitude,
        longitude
      });
      setSyncStatusToast(`Shift completed: ${res.dutyHours} hrs worked (${res.otHours} hrs OT)`);
      setTimeout(() => setSyncStatusToast(null), 4000);
      await loadAttendanceStatus();
    } catch (err: any) {
      alert(err?.response?.data?.error || err.message || 'Failed to check out');
    } finally {
      setCheckingInOut(false);
    }
  };

  const handleOpenSalarySlip = async (role: 'REP' | 'DRIVER' = 'REP') => {
    setSalarySlipRole(role);
    setShowSalarySlipModal(true);
    setLoadingSalarySlip(true);
    try {
      const data = await RepAttendanceService.getCurrentSalarySlip({
        userId: user?.id,
        lorryId: selectedLorryId || undefined,
        role: role === 'DRIVER' ? 'DRIVER' : undefined
      });
      setSalarySlip(data);
    } catch (err) {
      console.error('Failed to load salary slip preview', err);
    } finally {
      setLoadingSalarySlip(false);
    }
  };

  useEffect(() => {
    loadData();
    loadTargets();
    loadFinishedBills();
    loadAttendanceStatus();
  }, []);

  useEffect(() => {
    if (selectedLorryId) {
      loadAttendanceStatus(selectedLorryId);
    }
  }, [selectedLorryId]);

  const loadData = async () => {
    try {
      setLoading(true);
      const [custList, prodList, lorryList] = await Promise.all([
        CustomerService.getAll(),
        ProductService.getAll(),
        LorryService.getAll()
      ]);

      const activeProducts = prodList.filter(p => !p.isRawMaterial);
      setCustomers(custList);
      setProducts(activeProducts);
      setLorries(lorryList);

      const resolvedLorryId =
        initialLorryId && lorryList.some(l => l.id === initialLorryId)
          ? initialLorryId
          : selectedLorryId && lorryList.some(l => l.id === selectedLorryId)
            ? selectedLorryId
            : lorryList[0]?.id || '';

      const resolvedLorryObj = lorryList.find(l => l.id === resolvedLorryId);
      const freshStockMap = new Map<string, { stock: number; freeStock: number }>();
      if (resolvedLorryObj && Array.isArray(resolvedLorryObj.lorryStocks)) {
        resolvedLorryObj.lorryStocks.forEach(s => {
          freshStockMap.set(String(s.productId), {
            stock: Number(s.quantity) || 0,
            freeStock: Number(s.freeQuantity) || 0
          });
        });
      }

      // Save to offline cache
      OfflineSyncService.cacheRepData({
        customers: custList,
        products: activeProducts,
        lorries: lorryList,
        lorryStockMap: freshStockMap
      });

      if (resolvedLorryId) {
        setSelectedLorryId(resolvedLorryId);
        loadTargets(resolvedLorryId);
        if (resolvedLorryObj) loadOptimizedRoute(resolvedLorryObj);
      } else {
        loadTargets();
      }
    } catch (err) {
      console.error('Failed to load rep billing data from server, falling back to offline cache:', err);
      const cached = OfflineSyncService.getCachedRepData();
      if (cached && (cached.customers?.length > 0 || cached.lorries?.length > 0 || cached.products?.length > 0)) {
        setCustomers(cached.customers || []);
        setProducts(cached.products || []);
        setLorries(cached.lorries || []);

        if (cached.lorries && cached.lorries.length > 0) {
          const validLorryId =
            initialLorryId && cached.lorries.some(l => l.id === initialLorryId)
              ? initialLorryId
              : selectedLorryId && cached.lorries.some(l => l.id === selectedLorryId)
                ? selectedLorryId
                : cached.lorries[0].id;
          setSelectedLorryId(validLorryId);
        }

        setAutoCheckinToast('📶 Working offline — Using saved lorry stock & customer data');
        setTimeout(() => setAutoCheckinToast(null), 4000);
      }
    } finally {
      setLoading(false);
    }
  };

  const refreshRepData = async (silent: boolean = false) => {
    if (!silent && isRefreshingApp) return;
    if (!silent) setIsRefreshingApp(true);
    try {
      const [custList, prodList, lorryList] = await Promise.all([
        CustomerService.getAll(),
        ProductService.getAll(),
        LorryService.getAll()
      ]);

      const activeProducts = prodList.filter(p => !p.isRawMaterial);
      setCustomers(custList);
      setProducts(activeProducts);
      setLorries(lorryList);

      const activeLorryId =
        selectedLorryId && lorryList.some(l => l.id === selectedLorryId)
          ? selectedLorryId
          : lorryList[0]?.id || '';
      if (activeLorryId && activeLorryId !== selectedLorryId) {
        setSelectedLorryId(activeLorryId);
      }

      const activeLorryObj = lorryList.find(l => l.id === activeLorryId);
      const freshStockMap = new Map<string, { stock: number; freeStock: number }>();
      if (activeLorryObj && Array.isArray(activeLorryObj.lorryStocks)) {
        activeLorryObj.lorryStocks.forEach(s => {
          freshStockMap.set(String(s.productId), {
            stock: Number(s.quantity) || 0,
            freeStock: Number(s.freeQuantity) || 0
          });
        });
      }

      OfflineSyncService.cacheRepData({
        customers: custList,
        products: activeProducts,
        lorries: lorryList,
        lorryStockMap: freshStockMap
      });

      await Promise.all([
        loadTargets(activeLorryId || undefined),
        loadFinishedBills(activeLorryId || undefined),
        loadAttendanceStatus(activeLorryId || undefined),
        activeLorryObj ? loadOptimizedRoute(activeLorryObj) : Promise.resolve()
      ]);

      if (!silent && OfflineSyncService.isOnline() && OfflineSyncService.getPendingBills().length > 0) {
        await handleSyncPending();
      }

      setSyncStatusToast(
        silent ? '↻ Latest data loaded' : '✓ App data, lorry stock & route refreshed'
      );
      setTimeout(() => setSyncStatusToast(null), silent ? 2500 : 3000);
    } catch (err) {
      if (!silent) {
        console.error('App refresh failed:', err);
        setSyncStatusToast('📶 Offline — Showing saved local data');
        setTimeout(() => setSyncStatusToast(null), 3500);
      }
    } finally {
      if (!silent) setIsRefreshingApp(false);
    }
  };

  const handleRefreshApp = () => refreshRepData(false);

  const refreshRepDataRef = useRef(refreshRepData);
  refreshRepDataRef.current = refreshRepData;

  // Real-time auto-refresh when Admin updates products, lorry stock, customers, routes, or settings
  useEffect(() => {
    const unsubscribe = LiveSyncService.subscribe(() => {
      refreshRepDataRef.current(true);
    });
    return unsubscribe;
  }, []);

  useEffect(() => {
    if (selectedLorryId && lorries.length > 0) {
      const l = lorries.find(x => x.id === selectedLorryId);
      if (l) {
        loadOptimizedRoute(l);
      }
    }
  }, [selectedLorryId, lorries]);

  const selectedLorry = lorries.find(l => l.id === selectedLorryId);
  const lorryStockMap = useMemo(() => {
    const map = new Map<string, { stock: number; freeStock: number }>();
    if (selectedLorry && Array.isArray(selectedLorry.lorryStocks)) {
      selectedLorry.lorryStocks.forEach(s => {
        const key = String(s.productId);
        map.set(key, { stock: Number(s.quantity) || 0, freeStock: Number(s.freeQuantity) || 0 });
      });
    }
    return map;
  }, [selectedLorry]);

  // Only show products that are physically loaded on this lorry (stock > 0 or freeStock > 0)
  const lorryProducts = useMemo(() => {
    if (lorryStockMap.size === 0) return [];
    return products.filter(p => {
      const info = lorryStockMap.get(String(p.id));
      return info !== undefined && (info.stock > 0 || info.freeStock > 0);
    });
  }, [products, lorryStockMap]);

  // Available Lorry Stock Stats for Dedicated Stock Page
  const stockPageStats = useMemo(() => {
    let totalPaidQty = 0;
    let totalFreeQty = 0;
    let totalValuation = 0;

    lorryProducts.forEach(p => {
      const s = lorryStockMap.get(p.id);
      const paid = s?.stock || 0;
      const free = s?.freeStock || 0;
      totalPaidQty += paid;
      totalFreeQty += free;
      totalValuation += paid * p.unitPrice;
    });

    return {
      itemCount: lorryProducts.length,
      totalPaidQty,
      totalFreeQty,
      totalValuation
    };
  }, [lorryProducts, lorryStockMap]);

  // Available Stock Categories for filtering
  const stockCategories = useMemo(() => {
    const map = new Map<string, number>();
    lorryProducts.forEach(p => {
      const cat = p.category?.trim() || 'General';
      map.set(cat, (map.get(cat) || 0) + 1);
    });
    return Array.from(map.entries()).map(([name, count]) => ({ name, count }));
  }, [lorryProducts]);

  // Filtered & Sorted Stock for the Dedicated Stock Page
  const filteredStockProducts = useMemo(() => {
    return lorryProducts
      .filter(p => {
        if (stockCategoryFilter !== 'ALL' && p.category.toLowerCase() !== stockCategoryFilter.toLowerCase()) {
          return false;
        }
        if (stockSearch.trim()) {
          const q = stockSearch.toLowerCase();
          const matchName = p.name.toLowerCase().includes(q);
          const matchSku = p.sku.toLowerCase().includes(q);
          const matchBarcode = p.barcode ? p.barcode.toLowerCase().includes(q) : false;
          const matchCategory = p.category.toLowerCase().includes(q);
          return matchName || matchSku || matchBarcode || matchCategory;
        }
        return true;
      })
      .sort((a, b) => {
        const aStock = lorryStockMap.get(a.id)?.stock || 0;
        const bStock = lorryStockMap.get(b.id)?.stock || 0;
        if (stockSortFilter === 'STOCK_DESC') return bStock - aStock;
        if (stockSortFilter === 'STOCK_ASC') return aStock - bStock;
        if (stockSortFilter === 'PRICE') return b.unitPrice - a.unitPrice;
        return a.name.localeCompare(b.name);
      });
  }, [lorryProducts, lorryStockMap, stockCategoryFilter, stockSearch, stockSortFilter]);

  // Refresh Lorry Stock Live
  const handleRefreshStock = async () => {
    setIsRefreshingStock(true);
    try {
      await loadData();
      setStockPageToast('🟢 Floating stock refreshed from server!');
      setTimeout(() => setStockPageToast(null), 3000);
    } catch {
      setStockPageToast('⚠️ Failed to refresh stock.');
      setTimeout(() => setStockPageToast(null), 3000);
    } finally {
      setIsRefreshingStock(false);
    }
  };

  // Print Stock Sheet for Lorry
  const handlePrintStock = () => {
    const html = `
      <!DOCTYPE html>
      <html>
        <head>
          <title>Lorry Stock - ${selectedLorry?.vehicleNumber || 'Lorry'}</title>
          <style>
            body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; padding: 16px; font-size: 12px; color: #0f172a; }
            h2 { margin: 0 0 4px 0; font-size: 16px; }
            p { margin: 2px 0 8px 0; color: #475569; }
            table { width: 100%; border-collapse: collapse; margin-top: 12px; }
            th, td { border-bottom: 1px solid #cbd5e1; padding: 6px 4px; text-align: left; }
            th { background: #f1f5f9; font-size: 11px; text-transform: uppercase; }
            .num { text-align: right; font-family: monospace; }
            .total { font-weight: bold; background: #e2e8f0; }
          </style>
        </head>
        <body>
          <h2>Suriya Sri Holdings - Lorry Stock Available to Bill</h2>
          <p>Vehicle: <strong>${selectedLorry?.vehicleNumber || 'Lorry'}</strong> | Driver: <strong>${selectedLorry?.driverName || 'Driver'}</strong></p>
          <p>Date: ${new Date().toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true })}</p>
          <table>
            <thead>
              <tr>
                <th>#</th>
                <th>Product</th>
                <th>Category</th>
                <th class="num">Unit Price</th>
                <th class="num">Available</th>
                <th class="num">Free Stock</th>
                <th class="num">Valuation</th>
              </tr>
            </thead>
            <tbody>
              ${filteredStockProducts.map((p, idx) => {
      const s = lorryStockMap.get(p.id);
      const paid = s?.stock || 0;
      const free = s?.freeStock || 0;
      return `
                  <tr>
                    <td>${idx + 1}</td>
                    <td><strong>${p.name}</strong><br/><span style="color:#64748b;font-size:10px">${p.sku}</span></td>
                    <td>${p.category}</td>
                    <td class="num">${formatMoney(p.unitPrice)}</td>
                    <td class="num" style="font-weight:bold;color:#047857">${paid} ${p.unit}</td>
                    <td class="num">${free > 0 ? `${free} Free` : '-'}</td>
                    <td class="num">${formatMoney(paid * p.unitPrice)}</td>
                  </tr>
                `;
    }).join('')}
              <tr class="total">
                <td colspan="4">TOTALS (${stockPageStats.itemCount} SKUs)</td>
                <td class="num">${stockPageStats.totalPaidQty} Units</td>
                <td class="num">${stockPageStats.totalFreeQty} Free</td>
                <td class="num">${formatMoney(stockPageStats.totalValuation)}</td>
              </tr>
            </tbody>
          </table>
          <script>
            window.onload = function() { window.print(); }
          </script>
        </body>
      </html>
    `;
    printHtml(html);
  };

  const selectedCustomer = useMemo(() => {
    return customers.find(c => c.id === selectedCustomerId) || null;
  }, [customers, selectedCustomerId]);

  // When customer changes, fetch unpaid bills and pending pre-orders
  useEffect(() => {
    if (selectedCustomerId) {
      CustomerService.getUnpaidBills(selectedCustomerId)
        .then(bills => {
          setCustomerUnpaidBills(bills);
          if (bills.length > 0 && bills[0]) {
            setBillingMethod('BILL_TO_BILL');
            const first = bills[0];
            const due = (first.balanceAmount ?? 0) > 0 ? (first.balanceAmount ?? 0) : Math.max(0, first.netTotal - (first.paidAmount || 0));
            setSettlePrevAmount(due.toString());
            setCollectPrevBill(true);
          } else {
            setBillingMethod('NORMAL');
            setSettlePrevAmount('');
            setCollectPrevBill(false);
          }
        })
        .catch(() => {
          setCustomerUnpaidBills([]);
          setBillingMethod('NORMAL');
          setSettlePrevAmount('');
          setCollectPrevBill(false);
        });

      // Fetch pending & loaded pre-orders for this customer
      PreOrderService.getByCustomer(selectedCustomerId, 'ALL')
        .then(pos => setCustomerPreOrders(Array.isArray(pos) ? pos.filter(p => p.status === 'PENDING' || p.status === 'LOADED') : []))
        .catch(() => setCustomerPreOrders([]));
    } else {
      setCustomerUnpaidBills([]);
      setCustomerPreOrders([]);
      setFulfilledPreOrderIds([]);
    }
  }, [selectedCustomerId]);

  const handleAddPreOrderToCart = (preOrderId: string, item: any) => {
    const prod = products.find(p => p.id === item.productId) || item.product;
    if (!prod) return;
    const stockInfo = lorryStockMap.get(item.productId);
    const availableLorryStock = stockInfo?.stock || 0;
    if (availableLorryStock <= 0) {
      alert(`Cannot add ${prod.name} to bill: 0 floating stock currently available on this lorry.`);
      return;
    }
    const qtyToAdd = Math.min(item.quantity, availableLorryStock);

    // Add to cart using established helper
    addToCart(prod, qtyToAdd);

    if (!fulfilledPreOrderIds.includes(preOrderId)) {
      setFulfilledPreOrderIds(prev => [...prev, preOrderId]);
    }
    setAutoCheckinToast(`✓ Added ${prod.name} (×${qtyToAdd}) from Pre-Order to bill`);
    setTimeout(() => setAutoCheckinToast(null), 3500);
  };

  const refreshPreOrderStock = async () => {
    try {
      const avail = await PreOrderService.getStockAvailability();
      const map: Record<string, number> = {};
      avail.forEach(a => {
        map[a.productId] = a.availableForPreOrder;
      });
      setPreOrderStockAvail(map);
    } catch {
      // Ignore silent refresh failures
    }
  };

  useEffect(() => {
    if (!showPreOrderModal) return;
    const unsubscribe = LiveSyncService.subscribe(() => {
      refreshPreOrderStock();
    });
    return unsubscribe;
  }, [showPreOrderModal]);

  const handleOpenPreOrderModal = async () => {
    const shop = selectedCustomer;
    if (shop?.creditRisk?.isCreditBlocked) {
      // The app's copy may be out of date (e.g. the shop just paid): ask the server before refusing
      setCheckingPreOrderCredit(true);
      try {
        const status = await CustomerService.getCreditStatus(shop.id);
        if (status.isCreditBlocked) {
          setPreOrderBlock({ customerName: shop.name, message: status.message || '', owes: status.outstandingBalance });
          return;
        }
        setCustomers(prev => prev.map(c => c.id === shop.id
          ? { ...c, outstandingBalance: status.outstandingBalance, creditRisk: c.creditRisk ? { ...c.creditRisk, isCreditBlocked: false, blockReason: null } : c.creditRisk }
          : c));
      } catch {
        setPreOrderBlock({
          customerName: shop.name,
          message: `${shop.name} must pay its outstanding first${shop.creditRisk.blockReason ? `: ${shop.creditRisk.blockReason}` : ''}. Take a payment, then make the pre-order.`,
          owes: shop.outstandingBalance || 0
        });
        return;
      } finally {
        setCheckingPreOrderCredit(false);
      }
    }
    setPreOrderSearch('');
    setPreOrderSizeFilter('ALL');
    setPreOrderSelectedOnly(false);
    setPreOrderQtyMap({});
    setPreOrderStockError(null);
    setPreOrderSubmitError(null);
    setPreOrderStockLoading(true);
    setShowPreOrderModal(true);
    try {
      // Load the product list fresh too: if the app fell back to saved (offline) data earlier,
      // its products may be out of date and would not match the warehouse stock list.
      const [avail, freshProducts] = await Promise.all([
        PreOrderService.getStockAvailability(),
        ProductService.getAll()
      ]);
      setProducts(freshProducts.filter(p => !p.isRawMaterial));
      const map: Record<string, number> = {};
      avail.forEach(a => {
        map[a.productId] = a.availableForPreOrder;
      });
      setPreOrderStockAvail(map);
    } catch {
      setPreOrderStockAvail({});
      setPreOrderStockError('Unable to verify live warehouse stock. Please connect to the server before taking pre-orders.');
    } finally {
      setPreOrderStockLoading(false);
    }
  };

  const handleCreatePreOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCustomerId) {
      setErrorMessage('Please select a customer first to take a pre-order.');
      return;
    }
    const validItems = Object.entries(preOrderQtyMap)
      .filter(([, qty]) => Number(qty) > 0)
      .map(([productId, qty]) => {
        const q = Number(qty);
        const prod = products.find(pr => pr.id === productId);
        const unitPrice = prod?.unitPrice || 0;
        const gross = q * unitPrice;
        const disc = preOrderItemDiscounts[productId];
        const discVal = parseFloat(disc?.value || '0') || 0;
        const discountPercent = disc?.mode === 'PCT' ? Math.max(0, Math.min(100, discVal)) : 0;
        const discountAmount = disc?.mode === 'AMT'
          ? Math.max(0, Math.min(gross, discVal))
          : (discountPercent > 0 ? (gross * discountPercent) / 100 : 0);
        return { productId, quantity: q, unitPrice, discountPercent, discountAmount };
      });
    if (validItems.length === 0) {
      setPreOrderSubmitError('Please enter a quantity for at least one in-stock product.');
      return;
    }

    const itemsNetSubtotal = validItems.reduce((sum, it) => sum + Math.max(0, (it.quantity * it.unitPrice) - it.discountAmount), 0);
    const billDiscVal = parseFloat(preOrderBillDiscount.value || '0') || 0;
    const discountPercentage = preOrderBillDiscount.mode === 'PCT' ? Math.max(0, Math.min(100, billDiscVal)) : 0;
    const discountAmount = preOrderBillDiscount.mode === 'AMT'
      ? Math.max(0, Math.min(itemsNetSubtotal, billDiscVal))
      : (discountPercentage > 0 ? (itemsNetSubtotal * discountPercentage) / 100 : 0);

    try {
      setSubmittingPreOrder(true);
      setPreOrderSubmitError(null);
      await PreOrderService.create({
        customerId: selectedCustomerId,
        lorryId: selectedLorryId || undefined,
        deliveryDate: preOrderDeliveryDate || undefined,
        userId: user?.id,
        source: 'REP',
        discountPercentage,
        discountAmount,
        notes: preOrderNotes.trim() || undefined,
        items: validItems
      });
      setShowPreOrderModal(false);
      setShowPreOrderDiscountModal(false);
      setPreOrderQtyMap({});
      setPreOrderItemDiscounts({});
      setPreOrderBillDiscount({ mode: 'PCT', value: '' });
      setPreOrderSearch('');
      setPreOrderNotes('');
      setPreOrderSubmitError(null);
      setAutoCheckinToast('✓ Pre-order booked! Scheduled for morning lorry load.');
      setTimeout(() => setAutoCheckinToast(null), 4000);

      const pos = await PreOrderService.getByCustomer(selectedCustomerId, 'ALL');
      setCustomerPreOrders(Array.isArray(pos) ? pos.filter(p => p.status === 'PENDING' || p.status === 'LOADED') : []);
    } catch (err: any) {
      if (err.response?.data?.code === 'CREDIT_BLOCKED') {
        setShowPreOrderModal(false);
        setPreOrderBlock({
          customerName: selectedCustomer?.name || 'This shop',
          message: err.response.data.error,
          owes: err.response.data.creditStatus?.outstandingBalance ?? (selectedCustomer?.outstandingBalance || 0)
        });
        return;
      }
      setPreOrderSubmitError(err.response?.data?.error || err.message || 'Error recording pre-order');
      refreshPreOrderStock();
    } finally {
      setSubmittingPreOrder(false);
    }
  };

  // Filtered customers
  const filteredCustomers = useMemo(() => {
    if (!customerSearch.trim()) return customers;
    const query = customerSearch.toLowerCase();
    return customers.filter(c =>
      c.name.toLowerCase().includes(query) ||
      (c.phone && c.phone.toLowerCase().includes(query)) ||
      (c.code && c.code.toLowerCase().includes(query)) ||
      (c.deliveryAddress && c.deliveryAddress.toLowerCase().includes(query))
    );
  }, [customers, customerSearch]);

  // Optimized stops with search filtering
  const routeStopsList = useMemo(() => {
    if (!routeOptimization || !routeOptimization.stops || routeOptimization.stops.length === 0) {
      return null;
    }
    if (!customerSearch.trim()) {
      return routeOptimization.stops;
    }
    const q = customerSearch.toLowerCase();
    return routeOptimization.stops.filter(
      s =>
        s.customer.name.toLowerCase().includes(q) ||
        (s.customer.phone && s.customer.phone.toLowerCase().includes(q)) ||
        (s.customer.code && s.customer.code.toLowerCase().includes(q)) ||
        (s.customer.deliveryAddress && s.customer.deliveryAddress.toLowerCase().includes(q))
    );
  }, [routeOptimization, customerSearch]);

  // Distinct Brands (only from lorry-loaded items)
  const availableBrands = useMemo(() => {
    const brands = new Set<string>();
    lorryProducts.forEach(p => {
      if (p.category && p.category.trim()) {
        brands.add(p.category.trim());
      }
    });
    return Array.from(brands).sort();
  }, [lorryProducts]);

  // Only one brand on the lorry: skip the brand screen and go straight to the items
  useEffect(() => {
    if (currentStep === 3 && availableBrands.length === 1) {
      setSelectedBrand(availableBrands[0]);
      setItemSearch('');
      setCurrentStep(4);
    }
  }, [currentStep, availableBrands]);

  // Brand products (only lorry-loaded)
  const brandProducts = useMemo(() => {
    if (!selectedBrand) return [];
    return lorryProducts.filter(p => {
      const matchBrand = p.category.toLowerCase() === selectedBrand.toLowerCase();
      if (!matchBrand) return false;
      if (!itemSearch.trim()) return true;
      const q = itemSearch.toLowerCase();
      return p.name.toLowerCase().includes(q) || p.sku.toLowerCase().includes(q);
    });
  }, [lorryProducts, selectedBrand, itemSearch]);

  // Cart Management
  const addToCart = (product: Product, qty: number = 1) => {
    if (!selectedCustomerId) {
      alert('Please select a customer first before adding items to cart.');
      return;
    }
    const pIdStr = String(product.id);
    const stockInfo = lorryStockMap.get(product.id) || lorryStockMap.get(pIdStr);
    const regularStock = stockInfo ? Number(stockInfo.stock) || 0 : (selectedLorry ? 0 : Number(product.currentStock) || 0);
    const freeStock = stockInfo ? Number(stockInfo.freeStock) || 0 : (selectedLorry ? 0 : Number(product.freeStock) || 0);
    const totalPhysicalStock = regularStock + freeStock;

    if (totalPhysicalStock <= 0) {
      return; // Cannot add item if 0 stock available on lorry!
    }
    const buyRatio = product.freeRatioBuy || 0;
    const getRatio = product.freeRatioGet || 0;
    const calcFree = (q: number) => (buyRatio > 0 && getRatio > 0 && q > 0 ? Math.floor(q / buyRatio) * getRatio : 0);

    setCart(prev => {
      const existing = prev.find(i => String(i.productId) === pIdStr);
      if (existing) {
        const currentBilled = existing.quantity || 0;
        const currentFree = existing.freeQuantity || 0;
        const maxBilledAllowed = Math.max(0, totalPhysicalStock - (existing.manualFree ? currentFree : 0));

        if (qty > 0 && currentBilled >= maxBilledAllowed) {
          return prev; // Block adding more than available lorry stock
        }
        const safeQty = Math.min(maxBilledAllowed, Math.max(0, currentBilled + qty));
        if (safeQty <= 0 && currentFree <= 0) {
          return prev.filter(i => String(i.productId) !== pIdStr);
        }
        let freeQty = existing.manualFree ? currentFree : calcFree(safeQty);
        if (safeQty + freeQty > totalPhysicalStock) {
          freeQty = Math.max(0, totalPhysicalStock - safeQty);
        }
        const resolved = resolveTierUnitPrice(product, safeQty, {
          manualPrice: existing.unitPrice,
          isManual: existing.isManualPrice
        });
        return prev.map(i => String(i.productId) === pIdStr ? {
          ...i,
          quantity: safeQty,
          unitPrice: resolved.unitPrice,
          isTierPrice: resolved.isTierPrice,
          activeTierMinQty: resolved.activeTier?.minQty,
          freeQuantity: freeQty
        } : i);
      }
      const initialQty = Math.min(totalPhysicalStock, Math.max(1, qty));
      let initialFree = calcFree(initialQty);
      if (initialQty + initialFree > totalPhysicalStock) {
        initialFree = Math.max(0, totalPhysicalStock - initialQty);
      }
      const resolved = resolveTierUnitPrice(product, initialQty);
      return [
        ...prev,
        {
          productId: product.id,
          sku: product.sku,
          name: product.name,
          category: product.category,
          unit: product.unit,
          unitPrice: resolved.unitPrice,
          originalUnitPrice: product.unitPrice,
          isTierPrice: resolved.isTierPrice,
          activeTierMinQty: resolved.activeTier?.minQty,
          isManualPrice: false,
          availableStock: regularStock,
          quantity: initialQty,
          freeQuantity: initialFree,
          manualFree: false,
          discountPercent: 0
        }
      ];
    });
  };

  const addFreeToCart = (product: Product, freeQty: number = 1) => {
    if (!selectedCustomerId) {
      alert('Please select a customer first before adding items to cart.');
      return;
    }
    const pIdStr = String(product.id);
    const stockInfo = lorryStockMap.get(product.id) || lorryStockMap.get(pIdStr);
    const regularStock = stockInfo ? Number(stockInfo.stock) || 0 : (selectedLorry ? 0 : Number(product.currentStock) || 0);
    const freeStock = stockInfo ? Number(stockInfo.freeStock) || 0 : (selectedLorry ? 0 : Number(product.freeStock) || 0);
    const totalPhysicalStock = regularStock + freeStock;

    if (totalPhysicalStock <= 0) {
      return; // Cannot add free items if 0 stock available on lorry!
    }

    setCart(prev => {
      const existing = prev.find(i => String(i.productId) === pIdStr);
      if (existing) {
        const currentBilled = existing.quantity || 0;
        const currentFree = existing.freeQuantity || 0;
        const maxFreeAllowed = Math.max(0, totalPhysicalStock - currentBilled);

        if (freeQty > 0 && currentFree >= maxFreeAllowed) {
          return prev; // Block adding free units beyond available lorry stock
        }
        const nextFree = Math.min(maxFreeAllowed, Math.max(0, currentFree + freeQty));
        if (nextFree <= 0 && currentBilled <= 0) {
          return prev.filter(i => String(i.productId) !== pIdStr);
        }
        return prev.map(i => String(i.productId) === pIdStr ? {
          ...i,
          freeQuantity: nextFree,
          manualFree: true
        } : i);
      }
      const safeFree = Math.min(totalPhysicalStock, Math.max(1, freeQty));
      return [
        ...prev,
        {
          productId: product.id,
          sku: product.sku,
          name: product.name,
          category: product.category,
          unit: product.unit,
          unitPrice: product.unitPrice,
          originalUnitPrice: product.unitPrice,
          availableStock: regularStock,
          quantity: 0,
          freeQuantity: safeFree,
          manualFree: true,
          discountPercent: 0
        }
      ];
    });
  };

  const updateCartQty = (productId: string, delta: number) => {
    const pIdStr = String(productId);
    const product = products.find(p => String(p.id) === pIdStr);
    const stockInfo = lorryStockMap.get(productId) || lorryStockMap.get(pIdStr);
    const regularStock = stockInfo ? Number(stockInfo.stock) || 0 : (selectedLorry ? 0 : Number(product?.currentStock ?? 0));
    const freeStock = stockInfo ? Number(stockInfo.freeStock) || 0 : (selectedLorry ? 0 : Number(product?.freeStock ?? 0));
    const totalPhysicalStock = regularStock + freeStock;

    const buyRatio = product?.freeRatioBuy || 0;
    const getRatio = product?.freeRatioGet || 0;
    const calcFree = (q: number) => (buyRatio > 0 && getRatio > 0 && q > 0 ? Math.floor(q / buyRatio) * getRatio : 0);

    setCart(prev =>
      prev
        .map(i => {
          if (String(i.productId) === pIdStr) {
            const currentFree = i.freeQuantity || 0;
            const maxBilledAllowed = Math.max(0, totalPhysicalStock - (i.manualFree ? currentFree : 0));

            if (delta > 0 && i.quantity >= maxBilledAllowed) {
              return i; // Hard blocker: Cannot exceed available lorry stock
            }
            const next = i.quantity + delta;
            const safeQty = Math.min(maxBilledAllowed, Math.max(0, next));
            let freeQty = i.manualFree ? currentFree : calcFree(safeQty);
            if (safeQty + freeQty > totalPhysicalStock) {
              freeQty = Math.max(0, totalPhysicalStock - safeQty);
            }
            if (safeQty <= 0 && freeQty <= 0) {
              return null;
            }
            const resolved = product
              ? resolveTierUnitPrice(product, safeQty, {
                  manualPrice: i.unitPrice,
                  isManual: i.isManualPrice
                })
              : { unitPrice: i.unitPrice, isTierPrice: false, activeTier: null };

            return {
              ...i,
              quantity: safeQty,
              unitPrice: resolved.unitPrice,
              isTierPrice: resolved.isTierPrice,
              activeTierMinQty: resolved.activeTier?.minQty,
              freeQuantity: freeQty
            };
          }
          return i;
        })
        .filter(Boolean) as CartItem[]
    );
  };

  const setCartItemQty = (productId: string, qty: number) => {
    const pIdStr = String(productId);
    const product = products.find(p => String(p.id) === pIdStr);
    const stockInfo = lorryStockMap.get(productId) || lorryStockMap.get(pIdStr);
    const regularStock = stockInfo ? Number(stockInfo.stock) || 0 : (selectedLorry ? 0 : Number(product?.currentStock ?? 0));
    const freeStock = stockInfo ? Number(stockInfo.freeStock) || 0 : (selectedLorry ? 0 : Number(product?.freeStock ?? 0));
    const totalPhysicalStock = regularStock + freeStock;

    const buyRatio = product?.freeRatioBuy || 0;
    const getRatio = product?.freeRatioGet || 0;
    const calcFree = (q: number) => (buyRatio > 0 && getRatio > 0 && q > 0 ? Math.floor(q / buyRatio) * getRatio : 0);

    setCart(prev =>
      prev
        .map(i => {
          if (String(i.productId) === pIdStr) {
            const currentFree = i.freeQuantity || 0;
            const maxBilledAllowed = Math.max(0, totalPhysicalStock - (i.manualFree ? currentFree : 0));
            const safeQty = Math.min(maxBilledAllowed, Math.max(0, qty));
            let freeQty = i.manualFree ? currentFree : calcFree(safeQty);
            if (safeQty + freeQty > totalPhysicalStock) {
              freeQty = Math.max(0, totalPhysicalStock - safeQty);
            }
            if (safeQty <= 0 && freeQty <= 0) {
              return null;
            }
            const resolved = product
              ? resolveTierUnitPrice(product, safeQty, {
                  manualPrice: i.unitPrice,
                  isManual: i.isManualPrice
                })
              : { unitPrice: i.unitPrice, isTierPrice: false, activeTier: null };

            return {
              ...i,
              quantity: safeQty,
              unitPrice: resolved.unitPrice,
              isTierPrice: resolved.isTierPrice,
              activeTierMinQty: resolved.activeTier?.minQty,
              freeQuantity: freeQty
            };
          }
          return i;
        })
        .filter(Boolean) as CartItem[]
    );
  };

  const setCartItemUnitPrice = (productId: string, newPrice: number) => {
    setCart(prev =>
      prev.map(i => {
        if (i.productId === productId) {
          const safePrice = Math.max(0, newPrice);
          return {
            ...i,
            unitPrice: safePrice,
            isManualPrice: true,
            isTierPrice: false,
            activeTierMinQty: undefined
          };
        }
        return i;
      })
    );
  };

  const updateCartFreeQty = (productId: string, delta: number) => {
    const pIdStr = String(productId);
    const product = products.find(p => String(p.id) === pIdStr);
    const stockInfo = lorryStockMap.get(productId) || lorryStockMap.get(pIdStr);
    const regularStock = stockInfo ? Number(stockInfo.stock) || 0 : (selectedLorry ? 0 : Number(product?.currentStock ?? 0));
    const freeStock = stockInfo ? Number(stockInfo.freeStock) || 0 : (selectedLorry ? 0 : Number(product?.freeStock ?? 0));
    const totalPhysicalStock = regularStock + freeStock;

    if (totalPhysicalStock <= 0) return;

    setCart(prev =>
      prev
        .map(i => {
          if (String(i.productId) === pIdStr) {
            const currentBilled = i.quantity || 0;
            const currentFree = i.freeQuantity || 0;
            const maxFreeAllowed = Math.max(0, totalPhysicalStock - currentBilled);

            if (delta > 0 && currentFree >= maxFreeAllowed) {
              return i; // Block exceeding total lorry stock
            }
            const nextFree = Math.min(maxFreeAllowed, Math.max(0, currentFree + delta));
            if (nextFree <= 0 && currentBilled <= 0) {
              return null;
            }
            return {
              ...i,
              freeQuantity: nextFree,
              manualFree: true
            };
          }
          return i;
        })
        .filter(Boolean) as CartItem[]
    );
  };

  const setCartItemFreeQty = (productId: string, freeQty: number) => {
    const pIdStr = String(productId);
    const product = products.find(p => String(p.id) === pIdStr);
    const stockInfo = lorryStockMap.get(productId) || lorryStockMap.get(pIdStr);
    const regularStock = stockInfo ? Number(stockInfo.stock) || 0 : (selectedLorry ? 0 : Number(product?.currentStock ?? 0));
    const freeStock = stockInfo ? Number(stockInfo.freeStock) || 0 : (selectedLorry ? 0 : Number(product?.freeStock ?? 0));
    const totalPhysicalStock = regularStock + freeStock;

    if (totalPhysicalStock <= 0) return;

    setCart(prev =>
      prev
        .map(i => {
          if (String(i.productId) === pIdStr) {
            const maxFree = Math.max(0, totalPhysicalStock - (i.quantity || 0));
            const safeFree = Math.min(maxFree, Math.max(0, freeQty));
            if (safeFree <= 0 && i.quantity <= 0) {
              return null;
            }
            return {
              ...i,
              freeQuantity: safeFree,
              manualFree: true
            };
          }
          return i;
        })
        .filter(Boolean) as CartItem[]
    );
  };

  const resetCartItemFreeQty = (productId: string) => {
    const product = products.find(p => p.id === productId);
    const buyRatio = product?.freeRatioBuy || 0;
    const getRatio = product?.freeRatioGet || 0;
    const calcFree = (q: number) => (buyRatio > 0 && getRatio > 0 && q > 0 ? Math.floor(q / buyRatio) * getRatio : 0);

    setCart(prev =>
      prev.map(i => {
        if (i.productId === productId) {
          return {
            ...i,
            freeQuantity: calcFree(i.quantity),
            manualFree: false
          };
        }
        return i;
      })
    );
  };

  const removeCartItem = (productId: string) => {
    setCart(prev => prev.filter(i => i.productId !== productId));
  };

  // Auto-sync customer default discount to bill discount when customer changes (unless manually adjusted)
  useEffect(() => {
    if (selectedCustomer && !billDiscountManual) {
      setBillDiscountType('%');
      setBillDiscountValue(selectedCustomer.discountPercentage || 0);
    }
  }, [selectedCustomerId, selectedCustomer, billDiscountManual]);

  const toggleItemDiscountOpen = (productId: string) => {
    setOpenItemDiscounts(prev => ({ ...prev, [productId]: !prev[productId] }));
  };

  const setCartItemDiscountType = (productId: string, type: '%' | 'Rs') => {
    setCart(prev => prev.map(item => {
      if (item.productId === productId) {
        return { ...item, discountType: type };
      }
      return item;
    }));
  };

  const setCartItemDiscountVal = (productId: string, val: number) => {
    setCart(prev => prev.map(item => {
      if (item.productId === productId) {
        if (item.discountType === 'Rs') {
          return { ...item, discountAmount: val, discountPercent: 0 };
        } else {
          return { ...item, discountPercent: val, discountAmount: 0 };
        }
      }
      return item;
    }));
  };

  const clearCartItemDiscount = (productId: string) => {
    setCart(prev => prev.map(item => {
      if (item.productId === productId) {
        return { ...item, discountPercent: 0, discountAmount: 0 };
      }
      return item;
    }));
  };

  const calculateCartItemDiscount = (item: CartItem) => {
    const itemGross = item.unitPrice * (item.quantity || 0);
    if (itemGross <= 0) return 0;
    if (item.discountType === 'Rs') {
      return Math.min(itemGross, item.discountAmount || 0);
    }
    const pct = Math.min(100, Math.max(0, item.discountPercent || 0));
    return (itemGross * pct) / 100;
  };

  const cartSubtotal = useMemo(() => {
    return cart.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);
  }, [cart]);

  const totalItemDiscounts = useMemo(() => {
    return cart.reduce((sum, item) => sum + calculateCartItemDiscount(item), 0);
  }, [cart]);

  const subtotalAfterItemDiscounts = Math.max(0, cartSubtotal - totalItemDiscounts);

  const billDiscountAmount = useMemo(() => {
    if (billDiscountType === 'Rs') {
      return Math.min(subtotalAfterItemDiscounts, billDiscountValue || 0);
    }
    const pct = Math.min(100, Math.max(0, billDiscountValue || 0));
    return (subtotalAfterItemDiscounts * pct) / 100;
  }, [subtotalAfterItemDiscounts, billDiscountType, billDiscountValue]);

  const billDiscountPercentage = useMemo(() => {
    if (billDiscountType === '%') return billDiscountValue || 0;
    return subtotalAfterItemDiscounts > 0 ? (billDiscountAmount / subtotalAfterItemDiscounts) * 100 : 0;
  }, [subtotalAfterItemDiscounts, billDiscountType, billDiscountValue, billDiscountAmount]);

  const totalDiscountAmount = totalItemDiscounts + billDiscountAmount;

  const totalItemsCount = useMemo(() => {
    return cart.reduce((sum, item) => sum + item.quantity, 0);
  }, [cart]);

  const totalFreeItemsCount = useMemo(() => {
    return cart.reduce((sum, item) => sum + (item.freeQuantity || 0), 0);
  }, [cart]);

  const availableReturnCredit = selectedCustomer?.returnCreditBalance || 0;
  const appliedReturnCredit = useMemo(() => {
    if (!useReturnCredit || availableReturnCredit <= 0) return 0;
    const grossAfterDiscounts = Math.max(0, cartSubtotal - totalDiscountAmount);
    return Math.min(availableReturnCredit, grossAfterDiscounts);
  }, [useReturnCredit, availableReturnCredit, cartSubtotal, totalDiscountAmount]);

  const { deliveredBottles, bottleDepositRate } = useMemo(() => {
    let total = 0;
    let rate = 120;
    for (const item of cart) {
      const prod = products.find(p => p.id === item.productId);
      if (prod?.isReturnableBottle) {
        const perUnit = prod.bottlesPerUnit && prod.bottlesPerUnit > 0 ? prod.bottlesPerUnit : 1;
        total += (item.quantity + (item.freeQuantity || 0)) * perUnit;
        if (prod.bottleDepositFee && prod.bottleDepositFee > 0) {
          rate = prod.bottleDepositFee;
        }
      }
    }
    return { deliveredBottles: total, bottleDepositRate: rate };
  }, [cart, products]);

  const bottleChargeAmount = useMemo(() => {
    return (bottleState.damaged + (bottleState.chargeMissing ? bottleState.missing : 0)) * bottleDepositRate;
  }, [bottleState, bottleDepositRate]);

  const finalTotal = useMemo(() => {
    return Math.max(0, cartSubtotal - totalDiscountAmount - appliedReturnCredit) + bottleChargeAmount;
  }, [cartSubtotal, totalDiscountAmount, appliedReturnCredit, bottleChargeAmount]);

  // Date-filtered bills (filtered by selected date range)
  const dateFilteredBills = useMemo(() => {
    return finishedBills.filter(bill => {
      if (billsDatePreset !== 'all' && billsDateRange.from && billsDateRange.to) {
        const billTime = new Date(bill.createdAt).getTime();
        const start = new Date(billsDateRange.from).getTime();
        const end = new Date(billsDateRange.to).getTime();
        if (billTime < start || billTime > end) {
          return false;
        }
      }
      return true;
    });
  }, [finishedBills, billsDatePreset, billsDateRange]);

  // Finished Bills Filter & Summary
  const filteredFinishedBills = useMemo(() => {
    return dateFilteredBills.filter(bill => {
      if (billsFilter !== 'ALL') {
        if (billsFilter === 'CREDIT') {
          if (bill.paymentMethod !== 'CREDIT' && bill.paymentMethod !== 'PARTIAL') return false;
        } else if (bill.paymentMethod !== billsFilter) {
          return false;
        }
      }
      if (billsSearch.trim()) {
        const q = billsSearch.toLowerCase();
        const matchesSlip = (bill.paperBillNumber || '').toLowerCase().includes(q);
        const matchesOrder = bill.orderNumber.toLowerCase().includes(q);
        const matchesCust = (bill.customer?.name || '').toLowerCase().includes(q);
        const matchesShop = (bill.customer?.companyName || '').toLowerCase().includes(q);
        const matchesCode = (bill.customer?.code || '').toLowerCase().includes(q);
        const matchesPhone = (bill.customer?.phone || '').toLowerCase().includes(q);
        return matchesSlip || matchesOrder || matchesCust || matchesShop || matchesCode || matchesPhone;
      }
      return true;
    });
  }, [dateFilteredBills, billsFilter, billsSearch]);

  const finishedBillsSummary = useMemo(() => {
    const totalBills = filteredFinishedBills.length;
    const totalValue = filteredFinishedBills.reduce((acc: number, b: Order) => acc + (b.netTotal || 0), 0);
    const totalCash = filteredFinishedBills.reduce((acc: number, b: Order) => acc + (b.cashReceived || 0), 0);
    const cashBills = filteredFinishedBills.filter((b: Order) => b.paymentMethod === 'CASH');
    const creditBills = filteredFinishedBills.filter((b: Order) => b.paymentMethod === 'CREDIT' || b.paymentMethod === 'PARTIAL');
    const chequeBills = filteredFinishedBills.filter((b: Order) => b.paymentMethod === 'CHEQUE');
    const totalCheque = chequeBills.reduce((acc: number, b: Order) => acc + (b.netTotal || 0), 0);
    const totalCredit = filteredFinishedBills.reduce((acc: number, b: Order) => {
      if (b.paymentMethod === 'CHEQUE') return acc;
      return acc + (b.balanceAmount !== undefined ? b.balanceAmount : Math.max(0, (b.netTotal || 0) - (b.cashReceived || 0)));
    }, 0);
    return {
      totalBills,
      totalValue,
      totalCash,
      totalCredit,
      totalCheque,
      cashCount: cashBills.length,
      creditCount: creditBills.length,
      chequeCount: chequeBills.length
    };
  }, [filteredFinishedBills]);

  // Item-Wise Sales Aggregation for Agent View (Filtered seamlessly by billsDateRange & billsFilter)
  const itemWiseSalesData = useMemo(() => {
    const map = new Map<
      string,
      {
        productId: string;
        sku: string;
        name: string;
        category: string;
        unit: string;
        unitPrice: number;
        soldQuantity: number;
        freeQuantity: number;
        totalQuantity: number;
        totalRevenue: number;
        billsCount: number;
      }
    >();

    dateFilteredBills.forEach((bill: Order) => {
      if (billsFilter !== 'ALL' && bill.paymentMethod !== billsFilter) {
        return;
      }

      bill.items?.forEach((item) => {
        const prod = products.find((p) => p.id === item.productId) || item.product;
        const prodId = item.productId || prod?.id || item.product?.id || 'unknown';
        const name = prod?.name || item.product?.name || 'Unknown Item';
        const sku = prod?.sku || item.product?.sku || 'SKU';
        const category = prod?.category || item.product?.category || 'General';
        const unit = prod?.unit || item.product?.unit || 'units';
        const unitPrice = item.unitPrice || prod?.unitPrice || 0;
        const lineTotal = item.lineTotal !== undefined ? item.lineTotal : (item.quantity * unitPrice);

        const existing = map.get(prodId);
        if (existing) {
          existing.soldQuantity += item.quantity;
          existing.freeQuantity += item.freeQuantity || 0;
          existing.totalQuantity += item.quantity + (item.freeQuantity || 0);
          existing.totalRevenue += lineTotal;
          existing.billsCount += 1;
        } else {
          map.set(prodId, {
            productId: prodId,
            sku,
            name,
            category,
            unit,
            unitPrice,
            soldQuantity: item.quantity,
            freeQuantity: item.freeQuantity || 0,
            totalQuantity: item.quantity + (item.freeQuantity || 0),
            totalRevenue: lineTotal,
            billsCount: 1
          });
        }
      });
    });

    const allAggregated = Array.from(map.values());
    const totalSoldUnits = allAggregated.reduce((sum, i) => sum + i.soldQuantity, 0);
    const totalFreeUnits = allAggregated.reduce((sum, i) => sum + i.freeQuantity, 0);
    const totalRevenue = allAggregated.reduce((sum, i) => sum + i.totalRevenue, 0);

    // Apply item-specific search
    const filtered = itemSearchQuery.trim()
      ? allAggregated.filter((it) => {
        const q = itemSearchQuery.toLowerCase();
        return (
          it.name.toLowerCase().includes(q) ||
          it.sku.toLowerCase().includes(q) ||
          it.category.toLowerCase().includes(q)
        );
      })
      : allAggregated;

    // Apply sort
    filtered.sort((a, b) => {
      if (itemSortFilter === 'QTY_DESC') return b.soldQuantity - a.soldQuantity;
      if (itemSortFilter === 'REVENUE_DESC') return b.totalRevenue - a.totalRevenue;
      return a.name.localeCompare(b.name);
    });

    return {
      items: filtered,
      totalSKUs: allAggregated.length,
      filteredSKUs: filtered.length,
      totalSoldUnits,
      totalFreeUnits,
      totalRevenue
    };
  }, [dateFilteredBills, billsFilter, itemSearchQuery, itemSortFilter, products]);

  // Checkout submission
  const handleFinalCheckout = async () => {
    if (isSubmittingCheckoutRef.current || submitting) {
      console.warn('[RepBilling] Checkout submission in progress, ignoring duplicate tap.');
      return;
    }

    if (!selectedCustomerId) {
      setErrorMessage('Please select a customer first.');
      setCurrentStep(1);
      return;
    }
    if (cart.length === 0) {
      setErrorMessage('Please add at least one product to the cart.');
      setCurrentStep(3);
      return;
    }

    if (paymentMethod === 'CREDIT' && !window.confirm(`Save this as a CREDIT bill?\n\n${selectedCustomer?.name || 'The shop'} will owe ${formatMoney(finalTotal)} and pay later.\n\nTap Cancel if the shop paid in cash.`)) {
      return;
    }

    if (paymentMethod === 'CHEQUE') {
      if (!chequeNumber.trim()) {
        setErrorMessage('Please enter the Cheque Number.');
        return;
      }
      if (!bankName.trim()) {
        setErrorMessage('Please enter or select the Bank Name.');
        return;
      }
    }

    const parsedPartialCash = paymentMethod === 'PARTIAL'
      ? Math.min(finalTotal, Math.max(0, parseFloat(partialCashAmount) || 0))
      : 0;
    const partialCreditDue = Math.max(0, finalTotal - parsedPartialCash);

    if ((paymentMethod === 'CREDIT' || (paymentMethod === 'PARTIAL' && partialCreditDue > 0)) && selectedCustomer?.creditRisk?.isCreditBlocked && !adminOverridePasscode) {
      setShowAdminPasscodeModal(true);
      return;
    }

    isSubmittingCheckoutRef.current = true;
    try {
      setSubmitting(true);
      setErrorMessage(null);

      const itemsPayload = cart.map(item => {
        const itemGross = item.unitPrice * (item.quantity || 0);
        let itemDiscAmount = 0;
        let itemDiscPercent = 0;
        if (item.discountType === 'Rs') {
          itemDiscAmount = Math.min(itemGross, item.discountAmount || 0);
          itemDiscPercent = itemGross > 0 ? (itemDiscAmount / itemGross) * 100 : 0;
        } else {
          itemDiscPercent = Math.min(100, Math.max(0, item.discountPercent || 0));
          itemDiscAmount = (itemGross * itemDiscPercent) / 100;
        }
        return {
          productId: item.productId,
          quantity: item.quantity,
          freeQuantity: item.freeQuantity || 0,
          unitPrice: item.unitPrice,
          discountPercent: itemDiscPercent,
          discountAmount: itemDiscAmount
        };
      });

      const previousBillsPayload =
        billingMethod === 'BILL_TO_BILL' && collectPrevBill && customerUnpaidBills.length > 0 && customerUnpaidBills[0]
          ? [
            {
              orderId: customerUnpaidBills[0].id,
              amount: parseFloat(settlePrevAmount) || 0,
              paymentMethod: (paymentMethod === 'CREDIT' || paymentMethod === 'PARTIAL') ? 'CASH' : paymentMethod
            }
          ]
          : [];

      // Generate a globally unique client reference ID for idempotency deduplication
      const clientBillRef = `BILL-${Date.now().toString().slice(-6)}-${Math.floor(100 + Math.random() * 900)}`;

      const cashReceivedAmount = paymentMethod === 'CASH'
        ? finalTotal
        : (paymentMethod === 'PARTIAL' ? parsedPartialCash : 0);

      const balanceDueAmount = paymentMethod === 'CREDIT'
        ? finalTotal
        : (paymentMethod === 'PARTIAL' ? partialCreditDue : 0);

      const effectivePaymentStatus: 'PAID' | 'PARTIAL' | 'UNPAID' = paymentMethod === 'CREDIT'
        ? 'UNPAID'
        : (paymentMethod === 'PARTIAL'
          ? (parsedPartialCash >= finalTotal ? 'PAID' : (parsedPartialCash > 0 ? 'PARTIAL' : 'UNPAID'))
          : 'PAID');

      const orderPayload: any = {
        paperBillNumber: clientBillRef,
        customerId: selectedCustomerId,
        paymentMethod,
        cashReceived: cashReceivedAmount,
        items: itemsPayload,
        discountAmount: billDiscountAmount,
        discountPercentage: billDiscountPercentage,
        appliedCreditAmount: appliedReturnCredit > 0 ? appliedReturnCredit : undefined,
        notes: notes.trim() || undefined,
        settlePreviousBills: previousBillsPayload,
        latitude: currentGpsCoords?.lat,
        longitude: currentGpsCoords?.lng,
        adminOverridePasscode: adminOverridePasscode || undefined,
        fulfilledPreOrderIds: fulfilledPreOrderIds.length > 0 ? fulfilledPreOrderIds : undefined,
        bottleExchange:
          deliveredBottles > 0 || bottleState.returnedGood > 0 || bottleState.damaged > 0 || bottleState.missing > 0
            ? {
                deliveredBottles,
                returnedGoodBottles: bottleState.returnedGood,
                damagedBottles: bottleState.damaged,
                missingBottles: bottleState.missing,
                chargeMissing: bottleState.chargeMissing,
                bottleDepositRate
              }
            : undefined
      };

      if (paymentMethod === 'CHEQUE') {
        orderPayload.chequeNumber = chequeNumber.trim();
        orderPayload.bankName = bankName.trim();
        orderPayload.chequeDate = chequeDate || undefined;
      }

      let createdOrder: Order;
      const isCurrentlyOffline = !navigator.onLine;

      const createOfflineOrder = (): Order => {
        const queuedBill: QueuedOfflineBill = {
          localId: `offline_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
          orderNumber: clientBillRef,
          lorryId: selectedLorryId || undefined,
          payload: { ...orderPayload, paperBillNumber: clientBillRef },
          createdAt: new Date().toISOString(),
          customerName: selectedCustomer?.name || 'Customer',
          totalAmount: finalTotal,
          itemsCount: totalItemsCount,
          paymentMethod
        };
        OfflineSyncService.saveOfflineBill(queuedBill);
        setPendingBillsCount(OfflineSyncService.getPendingBills().length);

        return {
          id: queuedBill.localId,
          orderNumber: queuedBill.orderNumber,
          customerId: selectedCustomerId,
          customer: selectedCustomer!,
          lorryId: selectedLorryId || null,
          lorry: selectedLorry || null,
          status: 'DELIVERED',
          paymentStatus: effectivePaymentStatus,
          paymentMethod,
          chequeNumber: chequeNumber.trim() || null,
          bankName: bankName.trim() || null,
          chequeDate: chequeDate || null,
          subtotal: cartSubtotal,
          discountAmount: totalDiscountAmount,
          appliedCreditAmount: appliedReturnCredit > 0 ? appliedReturnCredit : undefined,
          taxAmount: 0,
          netTotal: finalTotal,
          cashReceived: cashReceivedAmount,
          paidAmount: paymentMethod === 'CHEQUE' ? finalTotal : cashReceivedAmount,
          balanceAmount: balanceDueAmount,
          notes: notes.trim() || null,
          latitude: currentGpsCoords?.lat || null,
          longitude: currentGpsCoords?.lng || null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          items: cart.map(item => ({
            id: `item_${Date.now()}_${item.productId}`,
            orderId: queuedBill.localId,
            productId: item.productId,
            product: products.find(p => p.id === item.productId)!,
            quantity: item.quantity,
            freeQuantity: item.freeQuantity || 0,
            unitPrice: item.unitPrice,
            lineTotal: item.unitPrice * item.quantity
          }))
        };
      };

      if (!isCurrentlyOffline) {
        try {
          if (selectedLorryId) {
            createdOrder = await LorryService.enterDriverBill(selectedLorryId, orderPayload);
          } else {
            createdOrder = await OrderService.create(orderPayload);
          }
        } catch (apiErr: any) {
          const isNetErr = !apiErr.response || apiErr.code === 'ERR_NETWORK' || apiErr.message?.toLowerCase().includes('network') || apiErr.message?.toLowerCase().includes('failed to fetch');
          if (isNetErr) {
            createdOrder = createOfflineOrder();
          } else {
            throw apiErr;
          }
        }
      } else {
        createdOrder = createOfflineOrder();
      }

      setCheckoutSuccessOrder(createdOrder);

      // Deduct from local lorry stock in memory immediately (live UI update for next bill & stock views)
      if (selectedLorryId) {
        setLorries(prev => prev.map(l => {
          if (l.id === selectedLorryId && Array.isArray(l.lorryStocks)) {
            return {
              ...l,
              lorryStocks: l.lorryStocks.map(ls => {
                const cartItem = cart.find(ci => ci.productId === ls.productId);
                if (cartItem) {
                  return {
                    ...ls,
                    quantity: Math.max(0, ls.quantity - cartItem.quantity),
                    freeQuantity: Math.max(0, (ls.freeQuantity || 0) - (cartItem.freeQuantity || 0))
                  };
                }
                return ls;
              })
            };
          }
          return l;
        }));
      }

      // Decrement customer's locally cached return credit if applied
      if (appliedReturnCredit > 0 && selectedCustomerId) {
        setCustomers(prev => prev.map(c => {
          if (c.id === selectedCustomerId) {
            return {
              ...c,
              returnCreditBalance: Math.max(0, (c.returnCreditBalance || 0) - appliedReturnCredit)
            };
          }
          return c;
        }));
      }
      if (navigator.onLine) {
        await Promise.all([
          loadTargets(selectedLorryId || undefined),
          loadFinishedBills(selectedLorryId || undefined),
          loadOptimizedRoute(),
          LorryService.getAll().then(updatedLorries => {
            if (Array.isArray(updatedLorries) && updatedLorries.length > 0) {
              setLorries(updatedLorries);
              OfflineSyncService.cacheRepData({
                customers,
                products,
                lorries: updatedLorries,
                lorryStockMap
              });
            }
          }).catch(err => console.warn('Lorry stock live reload warning:', err))
        ]);
      } else {
        setFinishedBills(prev => [createdOrder, ...prev]);
      }
    } catch (err: any) {
      setErrorMessage(err.response?.data?.error || err.message || 'Failed to complete bill.');
    } finally {
      setSubmitting(false);
      isSubmittingCheckoutRef.current = false;
    }
  };

  const handleStartNewBill = () => {
    setCart([]);
    setPaymentMethod('CASH');
    setBottleState({ returnedGood: 0, damaged: 0, missing: 0, chargeMissing: false });
    setSelectedCustomerId('');
    setAdminOverridePasscode(null);
    setAuthorizedByName(null);
    setShowAdminPasscodeModal(false);
    setBillingMethod('NORMAL');
    setCustomerUnpaidBills([]);
    setSettlePrevAmount('');
    setCollectPrevBill(false);
    setPartialCashAmount('');
    setChequeNumber('');
    setBankName('');
    setChequeDate(new Date().toISOString().split('T')[0]);
    setCheckoutSuccessOrder(null);
    setCurrentStep(1);
    setCustomerSearch('');
    setItemSearch('');
    loadTargets(selectedLorryId || undefined);
    loadFinishedBills(selectedLorryId || undefined);
    loadOptimizedRoute();
    if (navigator.onLine) {
      LorryService.getAll().then(updatedLorries => {
        if (Array.isArray(updatedLorries) && updatedLorries.length > 0) {
          setLorries(updatedLorries);
        }
      }).catch(err => console.warn('Lorry stock reload on new bill warning:', err));
    }
  };

  const handleCancelCheckout = () => {
    if (window.confirm('Are you sure you want to cancel this bill? The current cart items will be cleared.')) {
      handleStartNewBill();
    }
  };

  // Steps in the order the rep sees them (the brand step is skipped when the lorry carries one brand)
  const stepNames: Record<number, string> = { 1: 'Choose Shop', 2: 'Cart', 3: 'Choose Brand', 4: 'Add Items', 5: 'Payment' };
  const stepShortNames: Record<number, string> = { 1: 'Shop', 2: 'Cart', 3: 'Brand', 4: 'Items', 5: 'Pay' };
  const stepOrder = availableBrands.length > 1 ? [1, 3, 4, 2, 5] : [1, 4, 2, 5];
  const stepPosition = Math.max(1, stepOrder.indexOf(currentStep) + 1);

  if (loading) {
    return (
      <div className="flex-1 min-h-[80vh] flex items-center justify-center text-slate-500 text-xs">
        <div className="w-5 h-5 border-2 border-blue-600 border-t-transparent rounded-full animate-spin mr-2" />
        Loading...
      </div>
    );
  }

  // MANDATORY GPS GATE: Sales Reps cannot pass or enter until mobile GPS is active and authorized!
  // Ultra-Minimal Apple iOS Style Pure Black Lock Screen
  if (isRepRole && gpsStatus !== 'GRANTED') {
    return (
      <div className="rep-app min-h-screen w-full flex flex-col justify-between bg-black text-white select-none px-6 py-8 sm:p-10 font-sans">
        {/* Top Minimal Bar */}
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div className="w-7 h-7 rounded-full bg-zinc-900 border border-zinc-800 flex items-center justify-center text-zinc-400">
              <Truck className="w-3.5 h-3.5" />
            </div>
            <span className="text-xs font-medium text-zinc-400">
              {selectedLorry?.vehicleNumber || user?.lorry?.vehicleNumber || 'Route Lorry'}
            </span>
          </div>
          {onLogout && (
            <button
              type="button"
              onClick={handleLogoutRep}
              className="text-xs text-zinc-500 hover:text-zinc-300 transition cursor-pointer flex items-center gap-1.5 py-1 px-2.5 rounded-full hover:bg-zinc-900"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>Log out</span>
            </button>
          )}
        </div>

        {/* Center Minimalist Apple Card */}
        <div className="my-auto max-w-sm mx-auto w-full text-center flex flex-col items-center">
          {/* Apple-style Location Glyph */}
          <div className="relative mb-6">
            <div className="w-20 h-20 rounded-full bg-zinc-900/90 border border-zinc-800 flex items-center justify-center shadow-2xl">
              <Navigation className="w-8 h-8 text-white -rotate-45 fill-white/20" />
            </div>
            {isVerifyingGps && (
              <div className="absolute inset-0 rounded-full border-2 border-white/20 border-t-white animate-spin" />
            )}
          </div>

          <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-zinc-900 border border-zinc-800 text-zinc-400 text-xs font-medium tracking-wide mb-3">
            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
            <span>GPS Required</span>
          </div>

          <h2 className="text-2xl font-bold text-white tracking-tight mb-2">
            Enable Location
          </h2>

          <p className="text-xs sm:text-sm text-zinc-400 leading-relaxed max-w-xs mb-8">
            Live GPS is required during your shift to track deliveries, verify store visits, and update the fleet map.
          </p>

          {/* Error Message (Apple Alert Style) */}
          {gpsError && (
            <div className="w-full text-left p-4 rounded-2xl bg-zinc-900/80 border border-zinc-800 text-zinc-300 mb-6 text-xs backdrop-blur-md">
              <div className="flex items-center gap-2 mb-2 text-rose-400 font-medium">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{gpsError}</span>
              </div>
              <ol className="text-xs text-zinc-400 space-y-1 list-decimal list-inside pl-1">
                <li>Turn ON Location in phone settings</li>
                <li>Tap 🔒 in browser bar & allow location</li>
                <li>Tap below to re-verify</li>
              </ol>
            </div>
          )}

          {/* Apple Solid White Action Button */}
          <button
            type="button"
            onClick={() => verifyAndEnableGps()}
            disabled={isVerifyingGps}
            className="w-full py-3.5 px-6 rounded-full bg-white hover:bg-zinc-200 active:scale-98 text-black font-semibold text-sm transition flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 shadow-lg shadow-white/5"
          >
            {isVerifyingGps ? (
              <>
                <div className="w-4 h-4 border-2 border-black border-t-transparent rounded-full animate-spin" />
                <span>Connecting to GPS...</span>
              </>
            ) : (
              <span>Turn On GPS</span>
            )}
          </button>
        </div>

        {/* Minimal Bottom Brand */}
        <div className="text-center text-xs text-zinc-600">
          <span>Active shift telemetry &bull; Private & secure</span>
        </div>
      </div>
    );
  }

  return (
    <div className={`rep-app min-h-[100dvh] w-full flex flex-col bg-slate-200 text-slate-900 select-none`}>
      {/* 1. SINGLE UNIFIED SLIM HEADER (APPLE iOS MINIMAL STYLE) */}
      <header className="sticky top-0 z-30 bg-white/95 backdrop-blur-md border-b border-slate-200/80 px-3.5 sm:px-5 py-2.5 flex items-center justify-between shadow-2xs">
        {/* Left: Rep Identity & Route + Tap-to-toggle GPS Beacon Pill */}
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8.5 h-8.5 rounded-xl bg-gradient-to-br from-blue-600 to-indigo-700 text-white flex items-center justify-center font-bold text-xs shadow-xs shrink-0">
            <Truck className="w-4.5 h-4.5 stroke-[2.2]" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 min-w-0">
              <h1 className="text-xs sm:text-sm font-bold text-slate-900 truncate">
                {user?.fullName || 'Route Rep'}
              </h1>
              {user?.role === 'REP' && (
                <button
                  type="button"
                  onClick={() => verifyAndEnableGps(true)}
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-xs font-bold border transition cursor-pointer shrink-0 bg-emerald-50 text-emerald-700 border-emerald-300 hover:bg-emerald-100"
                  title="GPS broadcasting live to office map (Tap to refresh coordinates)"
                >
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                  <span>GPS</span>
                </button>
              )}
            </div>
            <p className="text-xs text-slate-500 font-medium truncate mt-0.5">
              <span className="font-semibold text-slate-700">{selectedLorry?.vehicleNumber || 'Route Lorry'}</span>
              {selectedLorry?.route && (
                <span className="text-slate-500"> • {selectedLorry.route.name || selectedLorry.route.code}</span>
              )}
            </p>
          </div>
        </div>

        {/* Right: Ultra-Clean Minimal Actions (Sync/Offline + Cart + Menu) */}
        <div className="flex items-center gap-1.5 shrink-0">
          {/* Offline Sync Pill (only when offline items are waiting) */}
          {pendingBillsCount > 0 && (
            <button
              type="button"
              onClick={handleSyncPending}
              disabled={isSyncing}
              className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl text-xs font-bold bg-amber-500 hover:bg-amber-600 active:scale-95 text-white transition shadow-2xs cursor-pointer"
              title={`${pendingBillsCount} offline item(s) waiting to sync`}
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isSyncing ? 'animate-spin' : ''}`} />
              <span className="font-mono">{pendingBillsCount}</span>
            </button>
          )}

          {!isOnline && (
            <div
              className="flex items-center gap-1 px-2 py-1.5 rounded-xl bg-slate-900 text-amber-400 text-xs font-bold"
              title="Working offline — bills & collections saved locally"
            >
              <WifiOff className="w-3.5 h-3.5" />
            </div>
          )}

          {/* Quick Cart Action Button (only once a shop is chosen) */}
          {selectedCustomerId && (
          <button
            type="button"
            disabled={!selectedCustomerId}
            onClick={() => setCurrentStep(2)}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold transition shadow-2xs border ${!selectedCustomerId
              ? 'bg-slate-100 text-slate-500 border-slate-200/60 opacity-60 cursor-not-allowed select-none'
              : cart.length > 0
                ? 'bg-blue-600 text-white border-blue-600 shadow-blue-500/20 active:scale-95 cursor-pointer'
                : 'bg-slate-100 text-slate-700 border-slate-200 hover:bg-slate-200 active:scale-95 cursor-pointer'
              }`}
            title={!selectedCustomerId ? 'Locked: Select a customer first' : 'View Cart'}
          >
            {!selectedCustomerId ? (
              <Lock className="w-3.5 h-3.5 text-slate-500 shrink-0" />
            ) : (
              <ShoppingBag className="w-3.5 h-3.5 shrink-0" />
            )}
            <span>Cart</span>
            {selectedCustomerId && totalItemsCount > 0 && (
              <span className={`px-1.5 py-0.2 rounded-full text-xs font-mono font-bold ${cart.length > 0 ? 'bg-white text-blue-700' : 'bg-slate-300 text-slate-800'
                }`}>
                {totalItemsCount}
              </span>
            )}
          </button>
          )}

          {/* Shift Hub (•••) Menu Button */}
          <button
            type="button"
            onClick={() => setShowShiftHubModal(true)}
            className="px-2.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 active:scale-95 text-slate-700 hover:text-slate-900 transition shadow-2xs cursor-pointer border border-slate-200/60 relative flex items-center gap-1.5 text-xs font-bold"
            title="Menu & Tools"
            aria-label="Menu"
          >
            <MoreHorizontal className="w-4 h-4 text-slate-700" />
            <span>Menu</span>
            {(finishedBills.length > 0 || (targetProgress && targetProgress.dailyPercentage > 0)) && (
              <span className="w-2 h-2 rounded-full bg-blue-600 absolute top-1.5 right-1.5 ring-2 ring-white" />
            )}
          </button>
        </div>
      </header>

      {/* Floating Sync Toast */}
      {syncStatusToast && (
        <div className="fixed top-14 left-1/2 -translate-x-1/2 z-50 bg-slate-900 text-white px-4 py-2 rounded-2xl shadow-xl text-xs font-bold border border-slate-700 flex items-center gap-2 animate-in fade-in slide-in-from-top-2">
          <RefreshCw className="w-3.5 h-3.5 text-amber-400 animate-spin" />
          <span>{syncStatusToast}</span>
        </div>
      )}

      {/* 2. NAMED STEPS: where the rep is in making a bill */}
      <div className="bg-white border-b border-slate-200/60 px-3 py-2">
        <ol className="max-w-2xl mx-auto flex items-center gap-1" aria-label={`Step ${stepPosition} of ${stepOrder.length}: ${stepNames[currentStep]}`}>
          {stepOrder.map((s, i) => {
            const done = i + 1 < stepPosition;
            const current = s === currentStep;
            return (
              <li key={s} className="flex-1 flex items-center gap-1 min-w-0">
                <span className={`w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold shrink-0 ${current ? 'bg-blue-600 text-white ring-4 ring-blue-100' : done ? 'bg-emerald-500 text-white' : 'bg-slate-200 text-slate-500'}`}>
                  {done ? <Check className="w-3.5 h-3.5 stroke-[3]" /> : i + 1}
                </span>
                <span className={`text-xs font-bold truncate ${current ? 'text-blue-700' : done ? 'text-emerald-700' : 'text-slate-500'}`}>
                  {stepShortNames[s]}
                </span>
              </li>
            );
          })}
        </ol>
      </div>

      {/* Which shop is being billed: always visible after choosing it */}
      {currentStep > 1 && currentStep < 5 && selectedCustomer && (
        <div className="bg-blue-50 border-b border-blue-100 px-4 py-2">
          <div className="max-w-2xl mx-auto flex items-center justify-between gap-2">
            <div className="min-w-0 flex items-baseline gap-2">
              <span className="text-xs font-semibold text-blue-700 shrink-0">Billing</span>
              <span className="text-base font-bold text-slate-900 truncate">{selectedCustomer.name}</span>
            </div>
            <button
              type="button"
              onClick={() => setCurrentStep(1)}
              className="shrink-0 px-3 py-1.5 rounded-lg bg-white border border-blue-200 text-xs font-bold text-blue-700 active:scale-95"
            >
              Change shop
            </button>
          </div>
        </div>
      )}

      {/* 2b. REP SHIFT ATTENDANCE BAR (only on the shop list, to keep billing screens clear) */}
      {attendanceStatus && currentStep === 1 && (
        <div className="bg-slate-50 border-b border-slate-200/70 px-3.5 sm:px-4 py-1.5 transition">
          <div className="max-w-2xl mx-auto flex items-center justify-between gap-2">
            {!attendanceStatus.isCheckedIn ? (
              <>
                <button
                  type="button"
                  onClick={handleCheckIn}
                  disabled={checkingInOut}
                  className="w-full py-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 active:scale-95 text-white text-base font-bold shadow-2xs transition flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                >
                  {checkingInOut ? <RefreshCw className="w-4 h-4 animate-spin" /> : <UserCheck className="w-5 h-5" />}
                  <span>Start Day</span>
                </button>
              </>
            ) : !attendanceStatus.isCheckedOut ? (
              <>
                <div className="flex items-center gap-2 min-w-0">
                  <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse shrink-0" />
                  <div className="flex items-center gap-1.5 text-xs text-slate-700 truncate">
                    <span className="font-bold text-slate-900">Day started</span>
                    <span className="text-slate-500">&bull;</span>
                    <span>In at <strong className="text-slate-900 font-semibold">{attendanceStatus.checkInTime}</strong></span>
                    {attendanceStatus.dutyHours > 0 && (
                      <>
                        <span className="text-slate-500">&bull;</span>
                        <span className="font-mono text-blue-600 font-bold">{attendanceStatus.dutyHours.toFixed(1)}h</span>
                      </>
                    )}
                    <span className="text-slate-500 hidden sm:inline">&bull;</span>
                    <span className="text-slate-500 hidden sm:inline text-xs">
                      Crew: Rep &amp; {attendanceStatus.driverEmployee?.fullName || selectedLorry?.driverName || 'Driver'}
                    </span>
                  </div>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={handleCheckOut}
                    disabled={checkingInOut}
                    className="px-2.5 py-1 rounded-xl bg-rose-50 hover:bg-rose-100 active:scale-95 text-rose-700 border border-rose-200 text-xs font-bold transition flex items-center gap-1 cursor-pointer disabled:opacity-50"
                    title="Conclude route shift & calculate overtime hours"
                  >
                    {checkingInOut ? <RefreshCw className="w-3 h-3 animate-spin text-rose-600" /> : <LogOut className="w-3 h-3 text-rose-600" />}
                    <span>End Day</span>
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="flex items-center gap-2 min-w-0">
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                  <div className="text-xs text-slate-600 truncate">
                    <span className="font-bold text-slate-800">Day ended:</span> {attendanceStatus.checkInTime} – {attendanceStatus.checkOutTime}
                    <span className="font-mono text-slate-500 ml-1 font-semibold">({attendanceStatus.dutyHours.toFixed(1)}h{attendanceStatus.otHours > 0 ? ` • ${attendanceStatus.otHours.toFixed(1)}h OT` : ''})</span>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* Error Banner */}
      {errorMessage && (
        <div className="max-w-2xl mx-auto w-full px-4 mt-3">
          <div className="p-2.5 bg-rose-50 border border-rose-200 rounded-xl flex items-center justify-between text-rose-700 text-xs font-medium">
            <div className="flex items-center gap-2">
              <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
              <span>{errorMessage}</span>
            </div>
            <button onClick={() => setErrorMessage(null)} className="text-rose-500 font-bold ml-2">
              ✕
            </button>
          </div>
        </div>
      )}

      {/* 3. STEP VIEWS (Clean, Single Page, Minimal Text) */}
      <div className={`flex-1 flex flex-col max-w-2xl w-full mx-auto px-4 pt-3 pb-3`}>
        {/* ======================================================== */}
        {/* STEP 1: SELECT CUSTOMER */}
        {/* ======================================================== */}
        {currentStep === 1 && (
          <div className="flex-1 flex flex-col gap-2.5">
            {/* Rep Sales Target Goal Widget */}
            {user?.monthlyTarget && user.monthlyTarget > 0 ? (
              <div className="bg-gradient-to-r from-blue-50 to-indigo-50 border border-blue-100 rounded-2xl p-2.5 flex items-center justify-between text-xs shadow-2xs">
                <div className="flex items-center gap-2">
                  <div className="w-7 h-7 rounded-lg bg-blue-600 text-white flex items-center justify-center shrink-0">
                    <Target className="w-3.5 h-3.5" />
                  </div>
                  <div>
                    <span className="font-bold text-slate-900 block text-xs">Monthly Goal</span>
                    <span className="text-xs text-slate-500 font-medium">Daily: {formatMoney(user.dailyTarget || 0)}</span>
                  </div>
                </div>
                <div className="text-right">
                  <span className="font-mono font-bold text-blue-700 bg-white px-2 py-0.5 rounded-lg shadow-2xs border border-blue-100 text-xs inline-block">
                    {formatMoney(user.monthlyTarget)}
                  </span>
                  {user.targetNewClients ? (
                    <span className="block text-xs text-slate-500 font-medium mt-0.5">Target: {user.targetNewClients} new shops</span>
                  ) : null}
                </div>
              </div>
            ) : null}

            {/* Geofence Auto-Checkin Floating Toast */}
            {autoCheckinToast && (
              <div className="p-3 bg-emerald-600 text-white rounded-2xl flex items-center justify-between text-xs font-bold shadow-md animate-in slide-in-from-top duration-300">
                <div className="flex items-center gap-2">
                  <span className="w-2.5 h-2.5 rounded-full bg-white animate-ping shrink-0" />
                  <span className="truncate">{autoCheckinToast}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setAutoCheckinToast(null)}
                  className="text-white/80 hover:text-white px-2 py-0.5 text-xs font-bold"
                >
                  ✕
                </button>
              </div>
            )}

            {/* AI TSP Next Recommended Stop Hero Card */}
            {routeOptimization?.nextStop && !customerSearch && !isNextStopDismissed && (
              isNextStopMinimized ? (
                /* MINIMIZED SLIM NEXT STOP PILL */
                <div className="bg-gradient-to-r from-blue-600 via-indigo-600 to-slate-900 text-white rounded-2xl p-2.5 px-3.5 shadow-md border border-blue-400/30 flex items-center justify-between gap-2.5 transition-all duration-200">
                  <div className="flex items-center gap-2 min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 shrink-0">
                      <div className="flex items-center gap-1 px-2 py-0.5 rounded-full bg-white/20 backdrop-blur-md text-xs font-bold border border-white/20 whitespace-nowrap">
                        <Sparkles className="w-2.5 h-2.5 text-amber-300" />
                        <span>Next shop</span>
                      </div>

                      {/* Three Dots Button to Expand */}
                      <button
                        type="button"
                        onClick={toggleNextStopMinimized}
                        className="w-5 h-5 rounded-full bg-white/15 hover:bg-white/25 active:scale-95 text-white flex items-center justify-center transition border border-white/20 shadow-2xs cursor-pointer shrink-0"
                        title="Expand Next Stop details"
                        aria-label="Expand Next Stop card"
                      >
                        <MoreHorizontal className="w-3 h-3" />
                      </button>
                    </div>

                    <div className="min-w-0 truncate">
                      <span className="font-bold text-xs text-white truncate mr-1.5">
                        {routeOptimization.nextStop.customer.name}
                      </span>
                      <span className="text-xs text-blue-200 font-mono">
                        (~{routeOptimization.nextStop.estimatedDriveTimeMinutes}m • {routeOptimization.nextStop.distanceFromPrevKm}km)
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {routeOptimization.nextStop.customer.latitude != null && (
                      <button
                        type="button"
                        onClick={e => handleNavigateToCustomer(routeOptimization.nextStop!.customer, e)}
                        className="p-1.5 rounded-lg bg-white/20 hover:bg-white/30 text-white transition cursor-pointer"
                        title="Navigate in Google Maps"
                      >
                        <Navigation className="w-3 h-3 fill-white" />
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => {
                        setSelectedCustomerId(routeOptimization.nextStop!.customer.id);
                        setCurrentStep(cart.length > 0 ? 2 : 3);
                      }}
                      className="py-1 px-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-600 active:scale-95 text-white font-bold text-xs transition flex items-center gap-1 shadow-2xs cursor-pointer"
                    >
                      <Receipt className="w-3 h-3" />
                      <span>Start</span>
                    </button>

                    {/* Close (X) button to completely remove tile until next login */}
                    <button
                      type="button"
                      onClick={handleDismissNextStop}
                      className="w-6 h-6 rounded-full bg-white/15 hover:bg-white/25 active:scale-95 text-white/80 hover:text-white flex items-center justify-center transition border border-white/20 shadow-2xs cursor-pointer shrink-0"
                      title="Remove Next Stop card (will only appear after sign-in)"
                      aria-label="Remove Next Stop card"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ) : (
                /* FULL EXPANDED HERO CARD */
                <div className="bg-gradient-to-br from-blue-600 via-indigo-600 to-slate-900 text-white rounded-2xl p-4 shadow-md border border-blue-400/30 relative overflow-hidden transition-all duration-200">
                  <div className="absolute -right-8 -bottom-8 w-36 h-36 bg-white/10 rounded-full blur-2xl pointer-events-none" />

                  {/* Header Badge with Three Dots Minimize Button */}
                  <div className="flex items-center justify-between gap-2 mb-2.5">
                    <div className="flex items-center gap-1.5">
                      <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-white/20 backdrop-blur-md text-xs font-bold border border-white/20 whitespace-nowrap">
                        <Sparkles className="w-3 h-3 text-amber-300" />
                        <span>Next shop</span>
                      </div>

                      {/* Three Dots Button next to Next Stop Badge to Minimize */}
                      <button
                        type="button"
                        onClick={toggleNextStopMinimized}
                        className="w-8 h-8 rounded-full bg-white/15 hover:bg-white/25 active:scale-95 text-white flex items-center justify-center transition border border-white/20 shadow-2xs cursor-pointer shrink-0"
                        title="Make this card smaller"
                        aria-label="Minimize Next Stop card"
                      >
                        <MoreHorizontal className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <div className="flex items-center gap-1.5 text-xs font-bold bg-black/30 backdrop-blur-md px-2.5 py-1 rounded-full border border-white/10">
                        <Clock className="w-3 h-3 text-blue-200" />
                        <span>~{routeOptimization.nextStop.estimatedDriveTimeMinutes}m</span>
                        <span className="text-white/60">•</span>
                        <span>{routeOptimization.nextStop.distanceFromPrevKm} km</span>
                      </div>

                      {/* Close (X) button to completely remove tile until next login */}
                      <button
                        type="button"
                        onClick={handleDismissNextStop}
                        className="w-8 h-8 rounded-full bg-black/30 hover:bg-black/50 active:scale-95 text-white/80 hover:text-white flex items-center justify-center transition border border-white/10 shadow-2xs cursor-pointer shrink-0"
                        title="Remove Next Stop card (will only appear after sign-in)"
                        aria-label="Remove Next Stop card"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  {/* Store Name & Location */}
                  <div className="mb-3">
                    <h3 className="text-base font-bold text-white tracking-tight leading-snug break-words">
                      {routeOptimization.nextStop.customer.name}
                    </h3>
                    <p className="text-xs text-blue-100/90 font-medium truncate mt-0.5 flex items-center gap-1">
                      <MapPin className="w-3.5 h-3.5 text-blue-300 shrink-0" />
                      <span>{routeOptimization.nextStop.customer.deliveryAddress || routeOptimization.nextStop.customer.city || 'On delivery route'}</span>
                      {routeOptimization.nextStop.customer.phone && (
                        <>
                          <span className="text-blue-300">•</span>
                          <span>{routeOptimization.nextStop.customer.phone}</span>
                        </>
                      )}
                    </p>
                  </div>

                  {/* Geofence Status Badge */}
                  <div className="mb-3">
                    {routeOptimization.nextStop.isWithinGeofence ? (
                      <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl bg-emerald-500/30 border border-emerald-400/50 text-emerald-200 text-xs font-bold animate-pulse">
                        <span className="w-2.5 h-2.5 rounded-full bg-emerald-400" />
                        <span>📍 You are at this shop</span>
                      </div>
                    ) : (
                      <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-white/10 text-blue-100 text-xs font-medium">
                        <Compass className="w-3 h-3 text-blue-300" />
                        <span>
                          {routeOptimization.nextStop.distanceFromCurrentKm < 900
                            ? (routeOptimization.nextStop.distanceFromCurrentKm >= 1
                              ? `${routeOptimization.nextStop.distanceFromCurrentKm.toFixed(1)} km away`
                              : `${Math.round(routeOptimization.nextStop.distanceFromCurrentKm * 1000)} m away`)
                            : 'On your route'}
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Turn-by-Turn & Quick Bill Action Buttons */}
                  <div className="grid grid-cols-2 gap-2 pt-0.5">
                    <button
                      type="button"
                      onClick={e => handleNavigateToCustomer(routeOptimization.nextStop!.customer, e)}
                      className="flex items-center justify-center gap-1.5 px-3 py-3 rounded-xl bg-white text-slate-900 hover:bg-slate-100 active:scale-95 font-bold text-sm shadow-sm transition cursor-pointer"
                    >
                      <Navigation className="w-4 h-4 text-blue-600 fill-blue-600" />
                      <span>Directions</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setSelectedCustomerId(routeOptimization.nextStop!.customer.id);
                        setCurrentStep(cart.length > 0 ? 2 : 3);
                      }}
                      className="flex items-center justify-center gap-1.5 px-3 py-3 rounded-xl bg-emerald-500 hover:bg-emerald-600 text-white active:scale-95 font-bold text-sm shadow-sm transition cursor-pointer"
                    >
                      <Receipt className="w-4 h-4" />
                      <span>Start Bill</span>
                    </button>
                  </div>
                </div>
              )
            )}

            {/* Smart Route Intelligence Strip & View Switcher */}
            {routeOptimization && !isRouteStripDismissed && (
              <div className="p-3 bg-white border border-slate-200 rounded-2xl space-y-2.5 shadow-xs text-slate-900">
                <div className="flex items-center justify-between text-xs">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <Compass className="w-4 h-4 text-blue-600 shrink-0" />
                    <span className="font-bold text-slate-900">
                      {routeOptimization.visitedCount} of {routeOptimization.totalCount} shops visited
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {routeOptimization.savedDistanceKm > 0 && (
                      <span className="text-xs font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-lg shrink-0 hidden sm:inline">
                        Saved {routeOptimization.savedDistanceKm} km ({routeOptimization.savedPercentage}% Fuel)
                      </span>
                    )}

                    {/* Close (X) button to completely remove tile until next login */}
                    <button
                      type="button"
                      onClick={handleDismissRouteStrip}
                      className="w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 active:scale-95 text-slate-500 hover:text-slate-800 flex items-center justify-center transition border border-slate-200 shadow-2xs cursor-pointer shrink-0"
                      title="Remove Route overview card (will only appear after sign-in)"
                      aria-label="Remove Route overview card"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>

                {/* Progress bar */}
                <div className="w-full bg-slate-200 h-2 rounded-full overflow-hidden">
                  <div
                    className="bg-emerald-400 h-full rounded-full transition-all duration-300"
                    style={{
                      width: `${routeOptimization.totalCount > 0
                        ? (routeOptimization.visitedCount / routeOptimization.totalCount) * 100
                        : 0
                        }%`
                    }}
                  />
                </div>

                {/* Mode Switcher */}
                <div className="grid grid-cols-2 gap-1.5 pt-0.5">
                  <button
                    type="button"
                    onClick={() => setRouteViewMode('SMART_SEQUENCE')}
                    className={`py-2.5 px-2.5 rounded-xl text-sm font-bold transition flex items-center justify-center gap-1.5 cursor-pointer ${routeViewMode === 'SMART_SEQUENCE'
                      ? 'bg-blue-600 text-white shadow-xs'
                      : 'bg-slate-100 text-slate-700 hover:bg-slate-200 border border-slate-200'
                      }`}
                  >
                    <Sparkles className="w-4 h-4" />
                    <span>Best order</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setRouteViewMode('ALL_CUSTOMERS')}
                    className={`py-2.5 px-2.5 rounded-xl text-sm font-bold transition flex items-center justify-center gap-1.5 cursor-pointer ${routeViewMode === 'ALL_CUSTOMERS'
                      ? 'bg-blue-600 text-white shadow-xs'
                      : 'bg-slate-100 text-slate-700 hover:bg-slate-200 border border-slate-200'
                      }`}
                  >
                    <Users className="w-4 h-4" />
                    <span>All shops ({customers.length})</span>
                  </button>
                </div>
              </div>
            )}

            {/* Search Input & Quick (+) Add Customer Button */}
            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <Search className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-500" />
                <input
                  type="text"
                  value={customerSearch}
                  onChange={e => setCustomerSearch(e.target.value)}
                  placeholder="Search shops"
                  className="w-full bg-white border border-slate-200 rounded-xl pl-9 pr-8 py-3 text-sm font-medium text-slate-800 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500 shadow-2xs"
                />
                {customerSearch && (
                  <button
                    type="button"
                    onClick={() => setCustomerSearch('')}
                    className="absolute right-2.5 top-2.5 text-slate-500 hover:text-slate-600 text-xs font-bold w-4 h-4 flex items-center justify-center cursor-pointer"
                  >
                    ✕
                  </button>
                )}
              </div>

              <button
                type="button"
                onClick={() => setShowAddCustomerModal(true)}
                className="px-3 py-3 bg-blue-600 hover:bg-blue-700 active:scale-95 text-white rounded-xl text-sm font-bold flex items-center gap-1.5 shadow-2xs transition shrink-0 cursor-pointer"
                title="Add a new shop"
              >
                <Plus className="w-4 h-4 stroke-[3]" />
                <span>New shop</span>
              </button>
            </div>

            {/* Empty State when no customer matches */}
            {((routeViewMode === 'SMART_SEQUENCE' && routeStopsList ? routeStopsList.length : filteredCustomers.length) === 0) && (
              <div className="p-6 text-center bg-white rounded-2xl border border-dashed border-slate-200 space-y-2.5 my-2 shadow-2xs">
                <div className="w-10 h-10 rounded-full bg-blue-50 text-blue-600 flex items-center justify-center mx-auto">
                  <Users className="w-5 h-5" />
                </div>
                <div>
                  <p className="text-sm font-bold text-slate-800">No shops found</p>
                  <p className="text-xs text-slate-500 mt-0.5">
                    {customerSearch ? `No shop matches "${customerSearch}"` : 'Your shop list is empty'}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowAddCustomerModal(true)}
                  className="px-4 py-2 bg-blue-600 hover:bg-blue-700 active:scale-95 text-white rounded-xl text-xs font-bold inline-flex items-center gap-1.5 shadow-xs transition cursor-pointer"
                >
                  <Plus className="w-4 h-4 stroke-[3]" />
                  <span>Add a new shop</span>
                </button>
              </div>
            )}

            {/* Customer List (Rendered by Smart Route Sequence or Standard List) */}
            <div className="space-y-2">
              {routeViewMode === 'SMART_SEQUENCE' && routeStopsList ? (
                // SMART TSP ROUTE SEQUENCE LIST
                routeStopsList.map(stop => {
                  const customer = stop.customer;
                  const isSelected = customer.id === selectedCustomerId;
                  const balance = customer.outstandingBalance || 0;
                  const hasDue = balance > 0;
                  const isVisited = stop.status === 'VISITED';
                  const isNext = stop.status === 'NEXT';

                  return (
                    <div
                      key={customer.id}
                      onClick={() => setSelectedCustomerId(customer.id)}
                      className={`cursor-pointer p-3.5 rounded-2xl border transition-all duration-150 flex items-center gap-3 shadow-xs ${isSelected
                        ? 'border-blue-600 bg-blue-100/85 ring-2 ring-blue-500/80 shadow-sm'
                        : isNext
                          ? 'border-indigo-300 bg-indigo-100/75 hover:border-indigo-400 hover:bg-indigo-100/90'
                          : isVisited
                            ? 'border-slate-200 bg-slate-50 opacity-80 hover:opacity-100'
                            : 'border-slate-200 bg-white hover:bg-slate-50 hover:border-slate-300'
                        }`}
                    >
                      {/* Sequence / Visited Indicator */}
                      <div
                        className={`w-8 h-8 rounded-xl flex items-center justify-center font-bold text-xs shrink-0 mt-0.5 transition shadow-2xs ${isVisited
                          ? 'bg-emerald-100 text-emerald-700'
                          : isNext
                            ? 'bg-blue-600 text-white shadow-xs ring-2 ring-blue-200'
                            : 'bg-white text-slate-700 border border-slate-300'
                          }`}
                      >
                        {isVisited ? '✓' : stop.sequence}
                      </div>

                      {/* Store Details: Completely Visible Name & Ultra-Clean Balanced Layout */}
                      <div className="min-w-0 flex-1 space-y-1">
                        {/* Top Line: Full Customer Name (Completely Visible) + "Good" Badge immediately next to it */}
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="font-bold text-base text-slate-900 leading-snug break-words">
                            {customer.name}
                          </span>
                          <div className="shrink-0">
                            <CreditRiskBadge creditRisk={customer.creditRisk} compact />
                          </div>
                          {isNext && (
                            <span className="shrink-0 text-xs font-bold text-indigo-700 bg-indigo-200/80 px-1.5 py-0.2 rounded-md">
                              Go next
                            </span>
                          )}
                          {stop.isWithinGeofence && (
                            <span className="shrink-0 text-xs font-bold text-emerald-700 bg-emerald-100/90 px-1.5 py-0.2 rounded-md animate-pulse">
                              📍 Here
                            </span>
                          )}
                        </div>

                        {/* Subtitle Line: Code • City/Address • Distance + Due Balance */}
                        <div className="flex items-center justify-between gap-2 flex-wrap text-xs text-slate-600 font-medium">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-slate-700 font-semibold">{customer.city || customer.deliveryAddress || customer.phone || ''}</span>
                            {stop.distanceFromCurrentKm != null && stop.distanceFromCurrentKm < 900 && (
                              <>
                                <span className="text-slate-500 shrink-0">•</span>
                                <span className="font-mono text-slate-600 text-xs shrink-0 font-medium">
                                  {stop.distanceFromCurrentKm >= 1
                                    ? `${stop.distanceFromCurrentKm.toFixed(1)} km`
                                    : `${Math.round(stop.distanceFromCurrentKm * 1000)}m`}
                                </span>
                              </>
                            )}
                          </div>

                          {/* Due balance pill on subtitle row */}
                          {hasDue ? (
                            <span className="text-xs font-bold text-rose-700 bg-rose-50 border border-rose-200/90 px-2 py-0.5 rounded-lg font-mono shrink-0 shadow-2xs">
                              Due: {formatMoney(balance)}
                            </span>
                          ) : (
                            <span className="text-xs font-bold text-emerald-700 bg-emerald-50 border border-emerald-200/70 px-2 py-0.5 rounded-lg shrink-0 shadow-2xs">
                              No dues
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Right Action Icons (Navigation & Selection Radio) */}
                      <div className="flex items-center gap-1.5 shrink-0 mt-0.5">
                        {/* One-Tap Turn-by-Turn Navigation */}
                        {customer.latitude != null && customer.longitude != null && (
                          <button
                            type="button"
                            onClick={e => handleNavigateToCustomer(customer, e)}
                            className="w-10 h-10 rounded-xl bg-white border border-slate-300 hover:bg-blue-50 text-blue-600 transition cursor-pointer shadow-2xs flex items-center justify-center"
                            title="Directions in Google Maps"
                            aria-label="Directions in Google Maps"
                          >
                            <Navigation className="w-5 h-5" />
                          </button>
                        )}

                        <div
                          className={`w-7 h-7 rounded-full flex items-center justify-center text-sm font-bold transition shadow-2xs ${isSelected
                            ? 'bg-blue-600 text-white'
                            : 'border-2 border-slate-300 bg-white'
                            }`}
                        >
                          {isSelected && '✓'}
                        </div>
                      </div>
                    </div>
                  );
                })
              ) : (
                // STANDARD ALL STORES LIST
                filteredCustomers.map(customer => {
                  const isSelected = customer.id === selectedCustomerId;
                  const balance = customer.outstandingBalance || 0;
                  const hasDue = balance > 0;

                  return (
                    <div
                      key={customer.id}
                      onClick={() => setSelectedCustomerId(customer.id)}
                      className={`cursor-pointer p-3.5 rounded-2xl border transition-all duration-150 flex items-center gap-3 shadow-xs ${isSelected
                        ? 'border-blue-600 bg-blue-100/85 ring-2 ring-blue-500/80 shadow-sm'
                        : 'border-slate-200 bg-white hover:bg-slate-50 hover:border-slate-300'
                        }`}
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        {/* Top Line: Full Customer Name (Completely Visible) + "Good" Badge */}
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="font-bold text-base text-slate-900 leading-snug break-words">
                            {customer.name}
                          </span>
                          <div className="shrink-0">
                            <CreditRiskBadge creditRisk={customer.creditRisk} compact />
                          </div>
                        </div>

                        {/* Subtitle Line: Code • City/Address + Due Balance */}
                        <div className="flex items-center justify-between gap-2 flex-wrap text-xs text-slate-600 font-medium">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-slate-700 font-semibold">{customer.city || customer.deliveryAddress || customer.phone || 'No phone'}</span>
                          </div>

                          {hasDue ? (
                            <span className="text-xs font-bold text-rose-700 bg-rose-50 border border-rose-200/90 px-2 py-0.5 rounded-lg font-mono shrink-0 shadow-2xs">
                              Due: {formatMoney(balance)}
                            </span>
                          ) : (
                            <span className="text-xs font-bold text-emerald-700 bg-emerald-50 border border-emerald-200/70 px-2 py-0.5 rounded-lg shrink-0 shadow-2xs">
                              No dues
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0 mt-0.5">
                        {/* One-Tap Turn-by-Turn Navigation */}
                        {customer.latitude != null && customer.longitude != null && (
                          <button
                            type="button"
                            onClick={e => handleNavigateToCustomer(customer, e)}
                            className="w-10 h-10 rounded-xl bg-white border border-slate-300 hover:bg-blue-50 text-blue-600 transition cursor-pointer shadow-2xs flex items-center justify-center"
                            title="Directions in Google Maps"
                            aria-label="Directions in Google Maps"
                          >
                            <Navigation className="w-5 h-5" />
                          </button>
                        )}

                        <div
                          className={`w-7 h-7 rounded-full flex items-center justify-center text-sm font-bold transition shadow-2xs ${isSelected
                            ? 'bg-blue-600 text-white'
                            : 'border-2 border-slate-300 bg-white'
                            }`}
                        >
                          {isSelected && '✓'}
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {/* Selected Customer Floating Card (Fits cleanly to screen, non-sticky) */}
            {selectedCustomer && (
              <div className="sticky bottom-2 z-20 max-h-[60dvh] overflow-y-auto p-3 bg-white border-2 border-blue-500 rounded-2xl space-y-2.5 shadow-[0_-8px_30px_rgba(15,23,42,0.18)] animate-in fade-in">
                <div className="flex items-baseline justify-between gap-2 px-0.5">
                  <span className="text-base font-bold text-slate-900 truncate">{selectedCustomer.name}</span>
                  {(selectedCustomer.outstandingBalance || 0) > 0 && (
                    <span className="text-sm font-bold text-rose-700 shrink-0">Owes {formatMoney(selectedCustomer.outstandingBalance || 0)}</span>
                  )}
                </div>
                {/* Main action: Pre-Order (this business takes pre-orders first) */}
                <button
                  type="button"
                  onClick={handleOpenPreOrderModal}
                  disabled={checkingPreOrderCredit}
                  className={`w-full py-4 text-white font-bold text-base rounded-xl shadow-md flex items-center justify-center gap-2 transition active:scale-[0.99] cursor-pointer disabled:opacity-60 ${selectedCustomer.creditRisk?.isCreditBlocked ? 'bg-rose-600 hover:bg-rose-700' : 'bg-indigo-600 hover:bg-indigo-700'}`}
                >
                  {checkingPreOrderCredit ? <RefreshCw className="w-5 h-5 animate-spin" /> : selectedCustomer.creditRisk?.isCreditBlocked ? <Ban className="w-5 h-5" /> : <Clock className="w-5 h-5" />}
                  <span>{selectedCustomer.creditRisk?.isCreditBlocked ? 'Pre-Order: pay dues first' : 'Pre-Order'}</span>
                </button>

                {/* Direct Actions on Selected Customer */}
                <div className="grid grid-cols-4 gap-1.5 pt-1 border-t border-slate-100">
                  <button
                    type="button"
                    onClick={() => setShowDirectCollectionModal(true)}
                    className="py-2.5 px-1 rounded-xl bg-emerald-50 hover:bg-emerald-100/80 active:scale-95 text-emerald-800 text-xs font-bold flex flex-col items-center justify-center gap-1 leading-tight text-center border border-emerald-200/80 transition cursor-pointer"
                  >
                    <Wallet className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                    <span>Take payment</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowDirectReturnsModal(true)}
                    className="py-2.5 px-1 rounded-xl bg-amber-50 hover:bg-amber-100/80 active:scale-95 text-amber-800 text-xs font-bold flex flex-col items-center justify-center gap-1 leading-tight text-center border border-amber-200/80 transition cursor-pointer"
                  >
                    <RotateCcw className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                    <span>Returns</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const owesMoney = (selectedCustomer.outstandingBalance || 0) > 0 || customerUnpaidBills.length > 0;
                      if (cart.length > 0 || !owesMoney) {
                        if (cart.length === 0) setBillingMethod('NORMAL');
                        setCurrentStep(cart.length > 0 ? 2 : 3);
                      } else {
                        setShowBillOptions(prev => !prev);
                      }
                    }}
                    className={`py-2.5 px-1 rounded-xl active:scale-95 text-xs font-bold flex flex-col items-center justify-center gap-1 leading-tight text-center border transition cursor-pointer ${showBillOptions ? 'bg-blue-600 text-white border-blue-600' : 'bg-blue-50 hover:bg-blue-100/80 text-blue-800 border-blue-200/80'}`}
                  >
                    <Receipt className={`w-3.5 h-3.5 shrink-0 ${showBillOptions ? 'text-white' : 'text-blue-600'}`} />
                    <span>{cart.length > 0 ? 'Go to cart' : 'New bill'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSaveCustomerLocation(selectedCustomer)}
                    disabled={savingLocationId === selectedCustomer.id}
                    title={selectedCustomer.latitude != null ? 'Change this shop\'s location to where you are now' : 'Save where you are now as this shop\'s location'}
                    aria-label="Save shop location"
                    className="py-2.5 px-1 rounded-xl bg-violet-50 hover:bg-violet-100/80 active:scale-95 text-violet-800 text-xs font-bold flex flex-col items-center justify-center gap-1 leading-tight text-center border border-violet-200/80 transition cursor-pointer disabled:opacity-60"
                  >
                    {savingLocationId === selectedCustomer.id
                      ? <RefreshCw className="w-3.5 h-3.5 text-violet-600 shrink-0 animate-spin" />
                      : <LocateFixed className="w-3.5 h-3.5 text-violet-600 shrink-0" />}
                    <span>{savingLocationId === selectedCustomer.id ? 'Getting GPS…' : selectedCustomer.latitude != null ? 'Move location' : 'Save location'}</span>
                  </button>
                </div>

                {/* This shop's waiting pre-orders: one small button, opens to show them */}
                {customerPreOrders.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowShopPreOrders(prev => !prev)}
                    aria-expanded={showShopPreOrders}
                    className={`w-full px-3 py-2.5 rounded-xl border text-xs font-bold flex items-center justify-between gap-2 transition active:scale-[0.99] cursor-pointer ${showShopPreOrders ? 'bg-indigo-100 border-indigo-300 text-indigo-900' : 'bg-indigo-50/70 border-indigo-200/80 text-indigo-800 hover:bg-indigo-100/70'}`}
                  >
                    <span className="flex items-center gap-1.5">
                      <Clock className="w-4 h-4 text-indigo-600" />
                      {showShopPreOrders ? 'Hide pre-orders' : `See pre-orders (${customerPreOrders.length} waiting)`}
                    </span>
                    {showShopPreOrders ? <ChevronUp className="w-4 h-4 text-indigo-600" /> : <ChevronDown className="w-4 h-4 text-indigo-600" />}
                  </button>
                )}
                {customerPreOrders.length > 0 && showShopPreOrders && (
                  <div className="p-2 bg-indigo-50/70 border border-indigo-200/80 rounded-2xl animate-fadeIn">
                    <div className="space-y-1.5">
                      {customerPreOrders.map(po => (
                        <div key={po.id} className="bg-white p-2.5 rounded-xl border border-indigo-100/90 shadow-2xs space-y-1">
                          <div className="flex items-center justify-between text-xs text-slate-500 font-mono">
                            <span className="font-bold text-slate-800">{po.preOrderNumber}</span>
                            <span>{new Date(po.createdAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}</span>
                          </div>
                          <div className="divide-y divide-slate-100">
                            {po.items.map(item => {
                              const stockInfo = lorryStockMap.get(item.productId);
                              const lorryStock = stockInfo?.stock || 0;
                              const inStock = lorryStock > 0;
                              const alreadyInCart = cart.some(c => c.productId === item.productId);

                              return (
                                <div key={item.id} className="pt-1.5 pb-0.5 flex items-center justify-between gap-2 text-xs">
                                  <div className="min-w-0 flex-1">
                                    <span className="font-semibold text-slate-800 block truncate text-xs">
                                      {item.product?.name}
                                    </span>
                                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs mt-0.5">
                                      <span className="text-slate-500 font-mono whitespace-nowrap">Wants {item.quantity}</span>
                                      <span>•</span>
                                      {inStock ? (
                                        <span className="text-emerald-700 font-bold bg-emerald-50 px-1.5 py-0.2 rounded border border-emerald-200/60 whitespace-nowrap">
                                          {lorryStock} on lorry
                                        </span>
                                      ) : (
                                        <span className="text-slate-500 bg-slate-100 px-1.5 py-0.2 rounded font-medium">
                                          None on lorry
                                        </span>
                                      )}
                                    </div>
                                  </div>

                                  <div className="shrink-0">
                                    {inStock && !alreadyInCart && (
                                      <button
                                        type="button"
                                        onClick={() => handleAddPreOrderToCart(po.id, item)}
                                        className="px-2.5 py-1 text-xs font-bold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 rounded-lg transition active:scale-95 cursor-pointer flex items-center gap-1"
                                      >
                                        <Plus className="w-3 h-3" /> Add to Cart
                                      </button>
                                    )}
                                    {alreadyInCart && (
                                      <span className="text-xs font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-lg border border-emerald-200">
                                        ✓ In Cart
                                      </span>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {/* Bill options: shown when the rep taps "New bill" for a shop that owes money */}
                {showBillOptions && cart.length === 0 && (
                  <div className="p-2.5 rounded-2xl border border-blue-200 bg-blue-50/50 space-y-2.5 animate-fadeIn">
                  {/* Method Switcher */}
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setBillingMethod('NORMAL')}
                      className={`py-2.5 px-3 rounded-xl text-sm font-bold transition ${billingMethod === 'NORMAL'
                        ? 'bg-blue-600 text-white shadow-xs'
                        : 'bg-slate-50 text-slate-700 hover:bg-slate-100 border border-slate-300'
                        }`}
                    >
                      Just this bill
                    </button>

                    <button
                      type="button"
                      onClick={() => setBillingMethod('BILL_TO_BILL')}
                      className={`py-2.5 px-3 rounded-xl text-sm font-bold transition flex items-center justify-center gap-1 ${billingMethod === 'BILL_TO_BILL'
                        ? 'bg-amber-600 text-white shadow-xs'
                        : 'bg-slate-50 text-slate-700 hover:bg-slate-100 border border-slate-300'
                        }`}
                    >
                      <span>Bill + old due</span>
                      {customerUnpaidBills.length > 0 && (
                        <span className="px-1.5 py-0.2 bg-white/20 text-xs rounded-full">
                          {customerUnpaidBills.length}
                        </span>
                      )}
                    </button>
                  </div>

                  {/* If Bill-to-Bill: Simple Collection Row */}
                  {billingMethod === 'BILL_TO_BILL' && customerUnpaidBills.length > 0 && (
                    <div className="p-2.5 bg-amber-50 border border-amber-200 rounded-lg flex items-center justify-between gap-2 text-xs">
                      <label className="flex items-center gap-1.5 font-bold text-amber-900 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={collectPrevBill}
                          onChange={e => setCollectPrevBill(e.target.checked)}
                          className="w-4 h-4 text-blue-600 rounded"
                        />
                        <span>Also collect old due</span>
                      </label>

                      {collectPrevBill && (
                        <div className="flex items-center gap-1 font-mono">
                          <span className="text-slate-500 font-bold">Rs.</span>
                          <input
                            type="number"
                            value={settlePrevAmount}
                            onChange={e => setSettlePrevAmount(e.target.value)}
                            className="w-28 bg-white border border-slate-300 rounded-lg px-2 py-2 text-right font-bold text-sm text-slate-900"
                          />
                        </div>
                      )}
                    </div>
                  )}

                  <button
                    type="button"
                    onClick={() => setCurrentStep(3)}
                    className="w-full py-3.5 bg-blue-600 hover:bg-blue-700 text-white font-bold text-base rounded-xl shadow-md flex items-center justify-center gap-2 transition active:scale-[0.99] cursor-pointer"
                  >
                    <span>Start bill: add items</span>
                    <ArrowRight className="w-5 h-5" />
                  </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* ======================================================== */}
        {/* STEP 2: VIEW CART */}
        {/* ======================================================== */}
        {currentStep === 2 && (
          <div className="space-y-3">
            {cart.length === 0 ? (
              <div className="p-8 text-center bg-white border border-slate-200 rounded-2xl space-y-3">
                <ShoppingBag className="w-10 h-10 text-slate-300 mx-auto" />
                <p className="text-xs font-bold text-slate-600">Cart is empty</p>
                <div className="flex items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => setShowBarcodeScanner(true)}
                    className="px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs rounded-xl shadow-xs flex items-center gap-1.5 transition active:scale-95 cursor-pointer"
                  >
                    <Camera className="w-4 h-4 text-blue-400" />
                    <span>Scan Barcode</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setCurrentStep(3)}
                    className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white font-bold text-xs rounded-xl shadow-xs transition active:scale-95 cursor-pointer"
                  >
                    + Add Products
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-2">
                {/* Cart Action Header with Scan Barcode Button */}
                <div className="flex items-center justify-between pb-1">
                  <span className="text-xs font-bold text-slate-700">
                    Items in cart ({totalItemsCount})
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowBarcodeScanner(true)}
                    className="px-2.5 py-1.5 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-bold flex items-center gap-1.5 shadow-2xs transition cursor-pointer active:scale-95"
                    title="Scan more product barcodes with camera"
                  >
                    <Camera className="w-3.5 h-3.5 text-blue-400" />
                    <span>Scan</span>
                  </button>
                </div>

                {cart.map(item => {
                  const itemGross = item.unitPrice * item.quantity;
                  const itemDiscount = calculateCartItemDiscount(item);
                  const lineTotal = Math.max(0, itemGross - itemDiscount);
                  const isPureFree = item.quantity === 0 && (item.freeQuantity || 0) > 0;
                  const isDiscountOpen = Boolean(openItemDiscounts[item.productId] || itemDiscount > 0);
                  const pIdStr = String(item.productId);
                  const stockInfo = lorryStockMap.get(item.productId) || lorryStockMap.get(pIdStr);
                  const regularStock = stockInfo ? Number(stockInfo.stock) || 0 : (selectedLorry ? 0 : Number(item.availableStock ?? 0));
                  const freeStock = stockInfo ? Number(stockInfo.freeStock) || 0 : 0;
                  const totalPhysicalStock = regularStock + freeStock;
                  const totalInCart = (item.quantity || 0) + (item.freeQuantity || 0);
                  const remainingStock = Math.max(0, totalPhysicalStock - totalInCart);
                  const maxBilledAllowed = Math.max(0, totalPhysicalStock - (item.freeQuantity || 0));
                  const maxFreeAllowed = Math.max(0, totalPhysicalStock - (item.quantity || 0));

                  return (
                    <div
                      key={item.productId}
                      className="p-3 bg-white border border-slate-200 rounded-2xl shadow-2xs space-y-2.5 transition hover:border-slate-300"
                    >
                      {/* Top Row: Product Info & Line Total & Delete */}
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <h4 className="text-sm font-bold text-slate-900 break-words">{item.name}</h4>
                            {isPureFree && (
                              <span className="px-1.5 py-0.5 rounded-md bg-emerald-100 text-emerald-800 text-xs font-bold uppercase tracking-wider">
                                Free
                              </span>
                            )}
                            {item.isTierPrice && (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded-md bg-emerald-50 text-emerald-700 text-xs font-bold border border-emerald-200/80">
                                <Zap className="w-2.5 h-2.5 text-emerald-600" />
                                <span>Tier Price: {formatMoney(item.unitPrice)}/unit{item.activeTierMinQty ? ` (≥${item.activeTierMinQty})` : ''}</span>
                              </span>
                            )}
                            {item.isManualPrice && (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded-md bg-amber-50 text-amber-700 text-xs font-bold border border-amber-200/80">
                                Custom Price
                              </span>
                            )}
                          </div>
                          <p className="text-xs text-slate-500 font-mono mt-0.5 flex items-center gap-1.5 flex-wrap">
                            <span className={`font-semibold ${item.isTierPrice ? 'text-emerald-700 font-bold' : 'text-slate-700'}`}>
                              {formatMoney(item.unitPrice)}
                            </span>
                            <span>/ {item.unit}</span>
                            {item.isTierPrice && item.originalUnitPrice > item.unitPrice && (
                              <span className="text-xs text-slate-500 line-through">
                                {formatMoney(item.originalUnitPrice)}
                              </span>
                            )}
                            {totalPhysicalStock !== undefined && (
                              <span className="text-slate-500 inline-flex items-center gap-1">
                                <span className={`font-semibold ${remainingStock === 0 ? 'text-amber-600' : 'text-slate-600'}`}>
                                  • {remainingStock} left on lorry
                                </span>
                              </span>
                            )}
                          </p>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          <div className="text-right">
                            <span className="font-mono font-bold text-sm text-slate-900 block">
                              {item.quantity > 0 ? formatMoney(lineTotal) : 'Rs. 0'}
                            </span>
                            {itemDiscount > 0 && (
                              <span className="text-xs font-mono text-amber-600 line-through block">
                                {formatMoney(itemGross)}
                              </span>
                            )}
                            {item.freeQuantity > 0 && (
                              <span className="text-xs font-semibold text-emerald-600 block">
                                +{item.freeQuantity} Free
                              </span>
                            )}
                          </div>
                          <button
                            type="button"
                            onClick={() => removeCartItem(item.productId)}
                            className="w-10 h-10 flex items-center justify-center text-slate-500 hover:text-rose-600 hover:bg-rose-50 border border-slate-200 rounded-lg transition cursor-pointer"
                            title="Remove item"
                            aria-label="Remove item"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </div>

                      {/* Bottom Row: Ultra-clean dual controls (Billed Qty + Free Issue Qty + Discount Trigger) */}
                      <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-100 bg-slate-50/70 -mx-3 -mb-3 px-3 py-2 rounded-b-2xl flex-wrap">
                        {/* Left: Billed Quantity */}
                        <div className="flex items-center gap-1.5">
                          <span className="text-xs font-bold text-slate-600">Qty</span>
                          <div className="flex items-center bg-white border border-slate-200 rounded-lg p-0.5 shadow-2xs">
                            <button
                              type="button"
                              onClick={() => updateCartQty(item.productId, -1)}
                              className="w-10 h-10 bg-slate-50 hover:bg-slate-100 rounded-md flex items-center justify-center font-bold text-slate-700 text-lg active:scale-95 transition cursor-pointer"
                              title="Decrease billed quantity"
                            >
                              -
                            </button>
                            <input
                              type="number"
                              min="0"
                              max={maxBilledAllowed}
                              value={item.quantity === 0 ? '0' : item.quantity}
                              onChange={(e) => {
                                const val = e.target.value === '' ? 0 : parseInt(e.target.value, 10);
                                setCartItemQty(item.productId, isNaN(val) ? 0 : Math.min(maxBilledAllowed, Math.max(0, val)));
                              }}
                              onFocus={(e) => e.target.select()}
                              className="w-12 h-10 bg-transparent text-center font-bold text-base text-slate-900 focus:outline-none focus:bg-blue-50/50 rounded [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                            />
                            <button
                              type="button"
                              disabled={item.quantity >= maxBilledAllowed || remainingStock <= 0}
                              onClick={() => updateCartQty(item.productId, 1)}
                              className={`w-10 h-10 rounded-md flex items-center justify-center font-bold text-lg transition ${
                                item.quantity >= maxBilledAllowed || remainingStock <= 0
                                  ? 'bg-slate-100 text-slate-300 cursor-not-allowed'
                                  : 'bg-slate-50 hover:bg-slate-100 text-slate-700 active:scale-95 cursor-pointer'
                              }`}
                              title={item.quantity >= maxBilledAllowed || remainingStock <= 0 ? 'No more physical stock on lorry' : 'Increase billed quantity'}
                            >
                              +
                            </button>
                          </div>
                        </div>

                        {/* Right: Free Issue & Discount Controls */}
                        <div className="flex items-center gap-2">
                          {/* Free Issue Control */}
                          <div className="flex items-center gap-1">
                            {item.freeQuantity > 0 ? (
                              <div className="flex items-center bg-emerald-50 border border-emerald-300 rounded-lg p-0.5 shadow-2xs">
                                <button
                                  type="button"
                                  onClick={() => updateCartFreeQty(item.productId, -1)}
                                  className="w-9 h-9 bg-white hover:bg-emerald-100 rounded-md flex items-center justify-center font-bold text-emerald-800 text-lg active:scale-95 transition cursor-pointer"
                                  title="Decrease free issue units"
                                >
                                  -
                                </button>
                                <input
                                  type="number"
                                  min="0"
                                  max={maxFreeAllowed}
                                  value={item.freeQuantity}
                                  onChange={(e) => {
                                    const val = e.target.value === '' ? 0 : parseInt(e.target.value, 10);
                                    setCartItemFreeQty(item.productId, isNaN(val) ? 0 : Math.min(maxFreeAllowed, Math.max(0, val)));
                                  }}
                                  onFocus={(e) => e.target.select()}
                                  className="w-10 h-9 bg-transparent text-center font-bold text-base text-emerald-900 focus:outline-none focus:bg-white rounded [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                                />
                                <button
                                  type="button"
                                  disabled={(item.freeQuantity || 0) >= maxFreeAllowed || remainingStock <= 0}
                                  onClick={() => updateCartFreeQty(item.productId, 1)}
                                  className={`w-9 h-9 rounded-md flex items-center justify-center font-bold text-lg transition ${
                                    (item.freeQuantity || 0) >= maxFreeAllowed || remainingStock <= 0
                                      ? 'bg-slate-100 text-slate-300 cursor-not-allowed'
                                      : 'bg-white hover:bg-emerald-100 text-emerald-800 active:scale-95 cursor-pointer'
                                  }`}
                                  title={(item.freeQuantity || 0) >= maxFreeAllowed || remainingStock <= 0 ? 'No more physical stock on lorry' : 'Increase free issue units'}
                                >
                                  +
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                disabled={maxFreeAllowed <= 0 || remainingStock <= 0}
                                onClick={() => updateCartFreeQty(item.productId, 1)}
                                className={`px-3 py-2.5 rounded-lg border font-bold text-sm flex items-center gap-1 transition shadow-2xs ${
                                  maxFreeAllowed <= 0 || remainingStock <= 0
                                    ? 'bg-slate-100 border-slate-200 text-slate-300 cursor-not-allowed opacity-60'
                                    : 'bg-emerald-50 hover:bg-emerald-100 border-emerald-200 text-emerald-700 active:scale-95 cursor-pointer'
                                }`}
                                title={maxFreeAllowed <= 0 || remainingStock <= 0 ? 'No stock left on lorry' : 'Add free promotional units for this item'}
                              >
                                <Plus className="w-2.5 h-2.5" />
                                <span>Free</span>
                              </button>
                            )}
                          </div>

                          {/* Quick Discount Trigger Button (when micro-row not expanded) */}
                          {!isDiscountOpen && (
                            <button
                              type="button"
                              onClick={() => toggleItemDiscountOpen(item.productId)}
                              className="px-3 py-2.5 rounded-lg bg-white hover:bg-amber-50 border border-slate-200 hover:border-amber-300 text-slate-700 hover:text-amber-700 font-bold text-sm flex items-center gap-1 transition active:scale-95 cursor-pointer shadow-2xs"
                              title="Add item-wise discount"
                            >
                              <Tag className="w-4 h-4 text-amber-600" />
                              <span>Discount</span>
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Expandable Item Discount Micro-Bar */}
                      {isDiscountOpen && (
                        <div className="flex items-center justify-between gap-2 pt-2 border-t border-dashed border-slate-200 mt-2">
                          <div className="flex items-center gap-1.5">
                            <Tag className="w-3 h-3 text-amber-600" />
                            <span className="text-xs font-bold text-amber-900">Discount:</span>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <div className="inline-flex rounded-lg bg-slate-100 border border-slate-200 p-0.5 text-xs font-bold">
                              <button
                                type="button"
                                onClick={() => setCartItemDiscountType(item.productId, '%')}
                                className={`px-3 py-1.5 rounded transition cursor-pointer ${item.discountType !== 'Rs' ? 'bg-amber-500 text-white shadow-2xs' : 'text-slate-600'
                                  }`}
                              >
                                %
                              </button>
                              <button
                                type="button"
                                onClick={() => setCartItemDiscountType(item.productId, 'Rs')}
                                className={`px-3 py-1.5 rounded transition cursor-pointer ${item.discountType === 'Rs' ? 'bg-amber-500 text-white shadow-2xs' : 'text-slate-600'
                                  }`}
                              >
                                Rs
                              </button>
                            </div>
                            <input
                              type="number"
                              min="0"
                              placeholder="0"
                              value={item.discountType === 'Rs' ? (item.discountAmount ?? '') : (item.discountPercent ?? '')}
                              onChange={(e) => setCartItemDiscountVal(item.productId, parseFloat(e.target.value) || 0)}
                              className="w-20 h-9 bg-white border border-slate-300 rounded-lg text-center font-bold text-sm text-slate-900 focus:outline-none focus:ring-1 focus:ring-amber-500 [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                            />
                            {itemDiscount > 0 && (
                              <span className="text-xs font-mono font-bold text-amber-700">
                                (-{formatMoney(itemDiscount)})
                              </span>
                            )}
                            <button
                              type="button"
                              onClick={() => {
                                clearCartItemDiscount(item.productId);
                                setOpenItemDiscounts(prev => ({ ...prev, [item.productId]: false }));
                              }}
                              className="w-9 h-9 flex items-center justify-center rounded-md hover:bg-slate-100 text-slate-500 hover:text-slate-600 text-sm transition cursor-pointer"
                              title="Remove discount"
                              aria-label="Remove discount"
                            >
                              ✕
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}

                {/* Subtotal Bar */}
                <div className="p-3 bg-slate-100 rounded-xl space-y-1 text-xs">
                  <div className="flex items-center justify-between font-bold">
                    <div>
                      <span className="text-slate-800 text-sm">Total ({totalItemsCount} items)</span>
                      {totalFreeItemsCount > 0 && (
                        <span className="ml-2 px-1.5 py-0.5 rounded-md bg-emerald-100 text-emerald-800 text-xs font-bold">
                          +{totalFreeItemsCount} Free
                        </span>
                      )}
                    </div>
                    <span className="font-mono text-lg text-blue-700">{formatMoney(cartSubtotal - totalItemDiscounts)}</span>
                  </div>
                  {totalItemDiscounts > 0 && (
                    <div className="flex items-center justify-between text-xs text-amber-700 font-semibold pt-1 border-t border-slate-200">
                      <span>Item discounts:</span>
                      <span className="font-mono">-{formatMoney(totalItemDiscounts)}</span>
                    </div>
                  )}
                </div>

                {/* Actions */}
                <div className="grid grid-cols-2 gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setCurrentStep(3)}
                    className="py-3.5 bg-white border border-slate-300 rounded-xl text-sm font-bold text-slate-700 hover:bg-slate-50"
                  >
                    + Add more items
                  </button>
                  <button
                    type="button"
                    onClick={() => setCurrentStep(5)}
                    className="py-3.5 bg-blue-600 text-white rounded-xl text-sm font-bold hover:bg-blue-700 shadow-xs flex items-center justify-center gap-1.5"
                  >
                    <span>Next: Payment</span>
                    <ArrowRight className="w-4 h-4" />
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* ======================================================== */}
        {/* STEP 3: SELECT BRAND */}
        {/* ======================================================== */}
        {currentStep === 3 && (
          <div className="space-y-3">
            {availableBrands.length === 0 ? (
              <div className="bg-amber-50 border border-amber-200 rounded-2xl p-6 text-center space-y-1">
                <Truck className="w-8 h-8 text-amber-400 mx-auto mb-2" />
                <p className="text-sm font-bold text-amber-800">No items loaded on this lorry</p>
                <p className="text-xs text-amber-600">The morning lorry load has not been done yet, or no stock is available on this vehicle.</p>
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-2.5">
                {availableBrands.map(brand => {
                  const count = lorryProducts.filter(p => p.category.toLowerCase() === brand.toLowerCase()).length;
                  return (
                    <button
                      key={brand}
                      type="button"
                      onClick={() => {
                        setSelectedBrand(brand);
                        setItemSearch('');
                        setCurrentStep(4);
                      }}
                      className="p-3.5 bg-white border border-slate-200 hover:border-blue-500 rounded-xl text-left shadow-2xs flex flex-col justify-between h-24 active:scale-[0.98] transition"
                    >
                      <div className="w-7 h-7 rounded-lg bg-blue-50 text-blue-600 flex items-center justify-center font-bold">
                        <Layers className="w-3.5 h-3.5" />
                      </div>
                      <div>
                        <h3 className="font-bold text-base text-slate-900 truncate">{brand}</h3>
                        <p className="text-xs text-slate-500 font-medium">{count} Items</p>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}

            <div className="flex items-center justify-between pt-2">
              <button
                type="button"
                onClick={() => setCurrentStep(cart.length > 0 ? 2 : 1)}
                className="py-2 px-3 bg-white border border-slate-200 rounded-xl text-xs font-bold text-slate-600"
              >
                ← Back
              </button>

              {cart.length > 0 && (
                <button
                  type="button"
                  onClick={() => setCurrentStep(2)}
                  className="py-2 px-3 bg-blue-600 text-white rounded-xl text-xs font-bold shadow-xs"
                >
                  View Cart ({totalItemsCount}) →
                </button>
              )}
            </div>
          </div>
        )}

        {/* ======================================================== */}
        {/* STEP 4: SELECT ITEM FOR BRAND */}
        {/* ======================================================== */}
        {currentStep === 4 && (
          <div className="space-y-3">
            {/* Top Bar with Brand Badge & Search */}
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setCurrentStep(availableBrands.length > 1 ? 3 : (cart.length > 0 ? 2 : 1))}
                className="text-sm font-bold text-blue-600 flex items-center gap-1 shrink-0 py-1"
              >
                {availableBrands.length > 1 ? '← Brands' : '← Back'}
              </button>
              <span className="text-xs font-bold text-slate-800 bg-slate-100 px-2.5 py-1 rounded-lg truncate">
                {selectedBrand}
              </span>
            </div>

            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
                <input
                  type="text"
                  value={itemSearch}
                  onChange={e => setItemSearch(e.target.value)}
                  placeholder={`Search ${selectedBrand}...`}
                  className="w-full bg-white border border-slate-200 rounded-xl pl-9 pr-3 py-3 text-sm font-medium text-slate-800 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500 shadow-2xs"
                />
              </div>

              <button
                type="button"
                onClick={() => setShowBarcodeScanner(true)}
                className="px-3 py-3 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-sm font-bold flex items-center gap-1.5 shadow-2xs transition shrink-0 cursor-pointer active:scale-95"
                title="Scan Barcode with Camera"
              >
                <Camera className="w-3.5 h-3.5 text-blue-400" />
                <span>Scan</span>
              </button>
            </div>

            {/* Products List */}
            <div className="space-y-2 max-h-[55vh] overflow-y-auto pr-0.5">
              {brandProducts.map(product => {
                const pIdStr = String(product.id);
                const stockInfo = lorryStockMap.get(product.id) || lorryStockMap.get(pIdStr);
                const regularStock = stockInfo ? Number(stockInfo.stock) || 0 : (selectedLorry ? 0 : Number(product.currentStock) || 0);
                const freeStock = stockInfo ? Number(stockInfo.freeStock) || 0 : (selectedLorry ? 0 : Number(product.freeStock) || 0);
                const totalPhysicalStock = regularStock + freeStock;
                const inCart = cart.find(i => String(i.productId) === pIdStr);
                const inCartBilled = inCart ? (inCart.quantity || 0) : 0;
                const inCartFree = inCart ? (inCart.freeQuantity || 0) : 0;
                const inCartTotal = inCartBilled + inCartFree;
                const remainingStock = Math.max(0, totalPhysicalStock - inCartTotal);
                const maxBilledAllowed = Math.max(0, totalPhysicalStock - (inCart?.manualFree ? inCartFree : 0));
                const maxFreeAllowed = Math.max(0, totalPhysicalStock - inCartBilled);

                return (
                  <div
                    key={product.id}
                    className="p-3 bg-white border border-slate-200 rounded-xl flex items-center justify-between gap-2 shadow-2xs"
                  >
                    <div className="min-w-0 flex-1">
                      <h4 className="text-sm font-bold text-slate-900 break-words">{product.name}</h4>
                      <p className="text-xs text-slate-500 mt-0.5">
                        <span className="font-bold text-sm text-blue-700">{formatMoney(product.unitPrice)}</span>
                        <span className="ml-1 text-slate-500">
                          {totalPhysicalStock <= 0 ? (
                            <span className="text-rose-600 font-semibold">• Out of stock</span>
                          ) : (
                            <>
                              <span className={remainingStock === 0 ? 'text-amber-600 font-bold' : 'text-slate-600'}>
                                • {remainingStock} left on lorry
                              </span>
                            </>
                          )}
                        </span>
                        {freeStock > 0 && (
                          <span className="ml-1 text-emerald-700 font-bold bg-emerald-50 px-1 rounded">({freeStock} free stock)</span>
                        )}
                      </p>
                    </div>

                    <div className="shrink-0 flex items-center gap-1.5">
                      {inCart ? (
                        <>
                          <div className="flex items-center bg-blue-50 border border-blue-200 rounded-lg p-0.5">
                            <button
                              type="button"
                              onClick={() => updateCartQty(product.id, -1)}
                              className="w-10 h-10 bg-white rounded-lg flex items-center justify-center font-bold text-blue-700 text-xl shadow-2xs hover:bg-blue-100 active:scale-95 transition cursor-pointer"
                              title="Decrease quantity"
                            >
                              -
                            </button>
                            <input
                              type="number"
                              min="0"
                              max={maxBilledAllowed}
                              value={inCart.quantity === 0 ? '0' : inCart.quantity}
                              onChange={(e) => {
                                const val = e.target.value === '' ? 0 : parseInt(e.target.value, 10);
                                setCartItemQty(product.id, isNaN(val) ? 0 : Math.min(maxBilledAllowed, Math.max(0, val)));
                              }}
                              onFocus={(e) => e.target.select()}
                              className="w-11 h-10 bg-transparent text-center font-bold text-base text-blue-900 focus:outline-none focus:bg-white focus:rounded [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                            />
                            <button
                              type="button"
                              disabled={inCartBilled >= maxBilledAllowed || remainingStock <= 0}
                              onClick={() => updateCartQty(product.id, 1)}
                              className={`w-10 h-10 rounded-lg flex items-center justify-center font-bold text-xl shadow-2xs transition ${
                                inCartBilled >= maxBilledAllowed || remainingStock <= 0
                                  ? 'bg-slate-200 text-slate-500 cursor-not-allowed'
                                  : 'bg-blue-600 text-white hover:bg-blue-700 active:scale-95 cursor-pointer'
                              }`}
                              title={inCartBilled >= maxBilledAllowed || remainingStock <= 0 ? 'No more physical stock on lorry' : 'Increase quantity'}
                            >
                              +
                            </button>
                          </div>

                          {inCart.freeQuantity > 0 ? (
                            <button
                              type="button"
                              disabled={inCartFree >= maxFreeAllowed || remainingStock <= 0}
                              onClick={() => updateCartFreeQty(product.id, 1)}
                              className={`px-2.5 py-2.5 rounded-lg border text-xs font-bold transition shadow-2xs flex items-center gap-1 ${
                                inCartFree >= maxFreeAllowed || remainingStock <= 0
                                  ? 'bg-slate-100 border-slate-200 text-slate-500 cursor-not-allowed'
                                  : 'bg-emerald-50 border-emerald-300 text-emerald-800 hover:bg-emerald-100 active:scale-95 cursor-pointer'
                              }`}
                              title={inCartFree >= maxFreeAllowed || remainingStock <= 0 ? 'No more physical stock on lorry' : 'Tap to increase free units (+1)'}
                            >
                              <Gift className="w-4 h-4 text-emerald-600" />
                              <span>{inCart.freeQuantity} free</span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={maxFreeAllowed <= 0 || remainingStock <= 0}
                              onClick={() => updateCartFreeQty(product.id, 1)}
                              className={`px-2.5 py-2.5 rounded-lg border text-xs font-bold transition flex items-center gap-1 ${
                                maxFreeAllowed <= 0 || remainingStock <= 0
                                  ? 'bg-slate-100 border-slate-200 text-slate-300 cursor-not-allowed opacity-60'
                                  : 'bg-slate-50 hover:bg-emerald-50 border-slate-200 hover:border-emerald-300 text-slate-500 hover:text-emerald-700 active:scale-95 cursor-pointer'
                              }`}
                              title={maxFreeAllowed <= 0 || remainingStock <= 0 ? 'No stock left on lorry' : 'Add free issue'}
                            >
                              <Gift className="w-4 h-4" />
                              <span>Free</span>
                            </button>
                          )}
                        </>
                      ) : (
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            disabled={totalPhysicalStock <= 0}
                            onClick={() => addToCart(product, 1)}
                            className={`py-2.5 px-4 font-bold text-sm rounded-xl shadow-xs transition ${
                              totalPhysicalStock <= 0
                                ? 'bg-slate-200 text-slate-500 cursor-not-allowed'
                                : 'bg-blue-600 text-white hover:bg-blue-700 active:scale-95 cursor-pointer'
                            }`}
                          >
                            {totalPhysicalStock <= 0 ? 'No stock' : 'Add'}
                          </button>
                          <button
                            type="button"
                            disabled={totalPhysicalStock <= 0}
                            onClick={() => addFreeToCart(product, 1)}
                            className={`py-2.5 px-3 border font-bold text-sm rounded-xl shadow-2xs transition ${
                              totalPhysicalStock <= 0
                                ? 'bg-slate-100 border-slate-200 text-slate-500 cursor-not-allowed'
                                : 'bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border-emerald-200 active:scale-95 cursor-pointer'
                            }`}
                            title={totalPhysicalStock <= 0 ? 'No stock on lorry' : 'Give free (no charge)'}
                          >
                            Free
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Sticky Bottom Actions */}
            <div className="flex items-center justify-between gap-2 pt-1 border-t border-slate-200">
              <button
                type="button"
                onClick={() => setCurrentStep(availableBrands.length > 1 ? 3 : (cart.length > 0 ? 2 : 1))}
                className="py-3.5 px-4 bg-white border border-slate-300 rounded-xl text-sm font-bold text-slate-700"
              >
                {availableBrands.length > 1 ? '← Other Brands' : '← Back'}
              </button>

              <button
                type="button"
                onClick={() => setCurrentStep(2)}
                disabled={cart.length === 0}
                title={cart.length === 0 ? 'Add at least 1 item to the cart to checkout' : undefined}
                className="py-3.5 px-5 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white font-bold text-sm rounded-xl shadow-xs flex items-center gap-1.5"
              >
                <span>Next: Cart ({totalItemsCount})</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* ======================================================== */}
        {/* STEP 5: FINAL CHECKOUT */}
        {/* ======================================================== */}
        {currentStep === 5 && (
          <div className="space-y-3">
            {/* Customer Pill */}
            <div className="p-3 bg-white border border-slate-200 rounded-xl flex items-center justify-between">
              <div>
                <p className="text-xs text-slate-500 font-semibold">Shop</p>
                <h3 className="text-base font-bold text-slate-900">{selectedCustomer?.name}</h3>
              </div>
              <button
                type="button"
                onClick={() => setCurrentStep(1)}
                className="px-2.5 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs rounded-lg transition cursor-pointer"
              >
                Change shop
              </button>
            </div>

            {/* Items Summary Table */}
            <div className="p-3 bg-white border border-slate-200 rounded-xl space-y-2">
              <div className="text-xs font-bold text-slate-500 uppercase pb-1 border-b border-slate-100 flex justify-between">
                <span>Items ({cart.length})</span>
                <span>Price</span>
              </div>

              {cart.map(item => {
                const itemGross = item.unitPrice * item.quantity;
                const itemDisc = calculateCartItemDiscount(item);
                const lineTot = Math.max(0, itemGross - itemDisc);

                return (
                  <div key={item.productId} className="flex items-center justify-between text-xs py-0.5">
                    <div className="flex items-center gap-1.5 truncate pr-2">
                      <span className="text-slate-800 font-medium truncate">
                        {item.name} × {item.quantity}
                      </span>
                      {item.freeQuantity > 0 && (
                        <span className="px-1.5 py-0.2 rounded bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs font-bold shrink-0">
                          +{item.freeQuantity} Free
                        </span>
                      )}
                      {itemDisc > 0 && (
                        <span className="px-1.5 py-0.2 rounded bg-amber-50 border border-amber-200 text-amber-700 text-xs font-bold shrink-0">
                          -{formatMoney(itemDisc)}
                        </span>
                      )}
                    </div>
                    <span className="font-mono font-bold text-slate-900 shrink-0">
                      {item.quantity > 0 ? formatMoney(lineTot) : 'Rs. 0'}
                    </span>
                  </div>
                );
              })}
              {totalFreeItemsCount > 0 && (
                <div className="pt-1.5 border-t border-slate-100 flex items-center justify-between text-xs text-emerald-700 font-semibold">
                  <span className="flex items-center gap-1">
                    <Gift className="w-3.5 h-3.5" />
                    <span>Free items:</span>
                  </span>
                  <span className="font-bold">{totalFreeItemsCount} free</span>
                </div>
              )}
            </div>

            {/* Empty Bottle Exchange & Deposit Bar (Shown only if bottled items or customer bottle debt exist) */}
            <EmptyBottleBar
              deliveredBottles={deliveredBottles}
              customerBottleBalance={selectedCustomer?.emptyBottleBalance || 0}
              depositRate={bottleDepositRate}
              value={bottleState}
              onChange={setBottleState}
              compact
            />

            {/* Payment Method Selector */}
            <div className="space-y-1">
              <label className="text-sm font-bold text-slate-800">How is the shop paying?</label>
              <div className="grid grid-cols-4 gap-1.5">
                {(['CASH', 'CREDIT', 'PARTIAL', 'CHEQUE'] as const).map(m => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => {
                      setPaymentMethod(m);
                      if ((m === 'CREDIT' || m === 'PARTIAL') && selectedCustomer?.creditRisk?.isCreditBlocked && !adminOverridePasscode) {
                        setShowAdminPasscodeModal(true);
                      }
                      if (m === 'PARTIAL' && !partialCashAmount) {
                        setPartialCashAmount(Math.max(0, Math.round((finalTotal * 0.5) / 10) * 10).toString());
                      }
                    }}
                    className={`py-3 rounded-xl text-sm font-bold transition-all cursor-pointer ${paymentMethod === m
                      ? (m === 'CREDIT' ? 'bg-amber-500 text-white shadow-xs' : 'bg-blue-600 text-white shadow-xs')
                      : 'bg-white border border-slate-200 text-slate-700 hover:bg-slate-50'
                      }`}
                  >
                    {m === 'CASH' ? 'Cash' : m === 'CREDIT' ? 'Credit' : m === 'PARTIAL' ? 'Part Paid' : 'Cheque'}
                  </button>
                ))}
              </div>
              {paymentMethod === 'CREDIT' && (
                <p className="text-xs font-semibold text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1.5">
                  No money now: {selectedCustomer?.name || 'the shop'} will owe {formatMoney(finalTotal)}.
                </p>
              )}
            </div>

            {/* Partial Payment Configuration Card */}
            {paymentMethod === 'PARTIAL' && (
              <div className="p-3 bg-slate-50 border border-slate-200/90 rounded-2xl space-y-2.5 animate-fadeIn shadow-2xs">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                    <Coins className="w-3.5 h-3.5 text-amber-600" />
                    Part paid: some cash now, the rest on credit
                  </span>
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-xs font-bold text-slate-500 uppercase tracking-wider">
                      Cash taken now
                    </label>
                    <span className="text-xs text-slate-500 font-mono">
                      Total: {formatMoney(finalTotal)}
                    </span>
                  </div>
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs font-bold text-slate-500">Rs.</span>
                    <input
                      type="number"
                      step="10"
                      min="0"
                      max={finalTotal}
                      value={partialCashAmount}
                      onChange={(e) => setPartialCashAmount(e.target.value)}
                      placeholder="0.00"
                      className="w-full bg-white border border-slate-300 rounded-xl pl-9 pr-16 py-3 text-base font-mono font-bold text-slate-900 focus:outline-none focus:ring-1.5 focus:ring-blue-500 shadow-2xs"
                    />
                    <button
                      type="button"
                      onClick={() => setPartialCashAmount(finalTotal.toString())}
                      className="absolute right-2 top-1/2 -translate-y-1/2 text-xs font-bold text-blue-600 hover:text-blue-800 px-2 py-1 bg-blue-50 rounded-md cursor-pointer transition active:scale-95"
                    >
                      Full
                    </button>
                  </div>

                  {/* Ultra Clean Quick Percentage Chips */}
                  <div className="grid grid-cols-4 gap-1.5 mt-1.5">
                    {[
                      { label: '25%', value: Math.round(finalTotal * 0.25) },
                      { label: '50%', value: Math.round(finalTotal * 0.5) },
                      { label: '75%', value: Math.round(finalTotal * 0.75) },
                      { label: 'Clear', value: 0 }
                    ].map((preset) => (
                      <button
                        key={preset.label}
                        type="button"
                        onClick={() => setPartialCashAmount(preset.value > 0 ? preset.value.toString() : '')}
                        className="py-2.5 bg-white hover:bg-slate-100 border border-slate-200 rounded-lg text-sm font-bold text-slate-700 transition cursor-pointer text-center active:scale-95"
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Live Minimal Split Summary */}
                <div className="grid grid-cols-2 gap-2 pt-1 border-t border-slate-200/70 text-xs">
                  <div className="p-2 bg-emerald-50/80 border border-emerald-200/80 rounded-xl">
                    <span className="text-xs font-bold text-emerald-800 block leading-tight">Cash now</span>
                    <span className="font-mono font-bold text-base text-emerald-700">
                      {formatMoney(Math.min(finalTotal, Math.max(0, parseFloat(partialCashAmount) || 0)))}
                    </span>
                  </div>
                  <div className="p-2 bg-amber-50/80 border border-amber-200/80 rounded-xl">
                    <span className="text-xs font-bold text-amber-900 block leading-tight">Shop will owe</span>
                    <span className="font-mono font-bold text-base text-amber-800">
                      {formatMoney(Math.max(0, finalTotal - Math.min(finalTotal, Math.max(0, parseFloat(partialCashAmount) || 0))))}
                    </span>
                  </div>
                </div>
              </div>
            )}

            {/* Credit Stop Status & Admin Passcode Authorization */}
            {(paymentMethod === 'CREDIT' || (paymentMethod === 'PARTIAL' && Math.max(0, finalTotal - (parseFloat(partialCashAmount) || 0)) > 0)) && selectedCustomer?.creditRisk?.isCreditBlocked && (
              adminOverridePasscode ? (
                <div className="p-3 bg-emerald-50 border border-emerald-300 rounded-xl flex items-center justify-between text-xs animate-fadeIn">
                  <div className="flex items-center gap-2">
                    <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0" />
                    <div>
                      <span className="font-bold text-emerald-900 block leading-tight">
                        Owner allowed credit
                      </span>
                      <span className="text-xs text-emerald-700">
                        Allowed by {authorizedByName || 'the owner'}
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setAdminOverridePasscode(null);
                      setAuthorizedByName(null);
                    }}
                    className="text-xs text-emerald-800 hover:text-emerald-950 font-bold underline bg-white/60 px-2 py-1 rounded-md"
                  >
                    Undo
                  </button>
                </div>
              ) : (
                <div className="p-3 bg-rose-50 border border-rose-300 rounded-xl flex items-center justify-between gap-2 text-xs animate-fadeIn shadow-2xs">
                  <div className="flex items-start gap-2 min-w-0">
                    <ShieldAlert className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                    <div className="min-w-0">
                      <span className="font-bold text-rose-900 block leading-tight">
                        Credit limit reached
                      </span>
                      <span className="text-xs text-rose-700 block">
                        {selectedCustomer?.creditRisk?.blockReason || 'This shop has old unpaid bills. Take cash or a cheque, or ask the owner for the PIN.'}
                      </span>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowAdminPasscodeModal(true)}
                    className="px-3.5 py-2.5 bg-rose-600 hover:bg-rose-700 active:scale-[0.98] text-white font-bold text-sm rounded-lg shrink-0 shadow-2xs transition"
                  >
                    Enter PIN
                  </button>
                </div>
              )
            )}

            {/* Cheque Details Card */}
            {paymentMethod === 'CHEQUE' && (
              <div className="p-3 bg-blue-50/80 border border-blue-200 rounded-xl space-y-2.5 animate-fadeIn shadow-2xs">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-blue-900 flex items-center gap-1.5">
                    <CreditCard className="w-3.5 h-3.5 text-blue-600" />
                    Cheque details
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="text-xs font-bold text-slate-500 block mb-1">
                      Cheque Number <span className="text-red-500">*</span>
                    </label>
                    <input
                      type="text"
                      value={chequeNumber}
                      onChange={(e) => setChequeNumber(e.target.value)}
                      placeholder="e.g. 049182"
                      className="w-full bg-white border border-slate-300 rounded-lg px-2.5 py-2.5 text-sm font-mono font-bold text-slate-900 focus:outline-none focus:ring-1 focus:ring-blue-500"
                    />
                  </div>

                  <div>
                    <label className="text-xs font-bold text-slate-500 block mb-1">
                      Cheque date <span className="text-red-500">*</span>
                    </label>
                    <input
                      type="date"
                      value={chequeDate}
                      onChange={(e) => setChequeDate(e.target.value)}
                      className="w-full bg-white border border-slate-300 rounded-lg px-2.5 py-2.5 text-sm font-mono font-bold text-slate-900 focus:outline-none focus:ring-1 focus:ring-blue-500"
                    />
                  </div>
                </div>

                <div>
                  <label className="text-xs font-bold text-slate-500 block mb-1">
                    Bank Name <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="text"
                    value={bankName}
                    onChange={(e) => setBankName(e.target.value)}
                    placeholder="Type or tap a bank below"
                    className="w-full bg-white border border-slate-300 rounded-lg px-2.5 py-2.5 text-sm font-semibold text-slate-900 focus:outline-none focus:ring-1 focus:ring-blue-500 mb-1.5"
                  />
                  {/* Quick Bank Chips */}
                  <div className="flex flex-wrap gap-1">
                    {['Commercial Bank', 'BOC', 'Sampath Bank', 'HNB', "People's Bank", 'Seylan Bank', 'NDB'].map((b) => (
                      <button
                        key={b}
                        type="button"
                        onClick={() => setBankName(b)}
                        className={`text-xs px-3 py-2 rounded-lg font-medium transition cursor-pointer ${bankName === b
                          ? 'bg-blue-600 text-white font-bold'
                          : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-100'
                          }`}
                      >
                        {b}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* Return Credit Balance Available (1-Click Auto Deduction on Next Bill) */}
            {availableReturnCredit > 0 && (
              <div className="p-3 bg-gradient-to-r from-amber-50 to-orange-50 border border-amber-200/90 rounded-xl space-y-2 animate-fadeIn">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5">
                    <Sparkles className="w-3.5 h-3.5 text-amber-600" />
                    <span className="text-xs font-bold text-amber-900">
                      Return credit: {formatMoney(availableReturnCredit)}
                    </span>
                  </div>
                  <label className="relative inline-flex items-center cursor-pointer">
                    <input
                      type="checkbox"
                      checked={useReturnCredit}
                      onChange={(e) => setUseReturnCredit(e.target.checked)}
                      className="sr-only peer"
                    />
                    <div className="w-9 h-5 bg-slate-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-4 after:w-4 after:transition-all peer-checked:bg-amber-600"></div>
                  </label>
                </div>
                <div className="flex items-center justify-between text-xs text-amber-800 pt-1 border-t border-amber-200/60">
                  <span>{useReturnCredit ? 'Taking it off this bill' : 'Not used on this bill'}</span>
                  <span className="font-mono font-bold">
                    {useReturnCredit ? `-${formatMoney(appliedReturnCredit)}` : formatMoney(availableReturnCredit)}
                  </span>
                </div>
              </div>
            )}

            {/* Total Bill Discount Control Card */}
            <div className="p-3 bg-gradient-to-r from-amber-50/80 to-orange-50/60 border border-amber-200/90 rounded-xl space-y-2 animate-fadeIn shadow-2xs">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5">
                  <Tag className="w-3.5 h-3.5 text-amber-600" />
                  <span className="text-sm font-bold text-amber-900">Discount on whole bill</span>
                  {(selectedCustomer?.discountPercentage ?? 0) > 0 && !billDiscountManual && (
                    <span className="px-1.5 py-0.2 rounded bg-amber-200/80 text-amber-800 text-xs font-bold">
                      Default {selectedCustomer?.discountPercentage}%
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  <div className="inline-flex rounded-lg bg-white border border-amber-300 p-0.5 text-xs font-bold shadow-2xs">
                    <button
                      type="button"
                      onClick={() => {
                        setBillDiscountType('%');
                        setBillDiscountManual(true);
                      }}
                      className={`px-3 py-1.5 rounded transition cursor-pointer ${billDiscountType === '%' ? 'bg-amber-500 text-white shadow-2xs' : 'text-slate-600'
                        }`}
                    >
                      %
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setBillDiscountType('Rs');
                        setBillDiscountManual(true);
                      }}
                      className={`px-3 py-1.5 rounded transition cursor-pointer ${billDiscountType === 'Rs' ? 'bg-amber-500 text-white shadow-2xs' : 'text-slate-600'
                        }`}
                    >
                      Rs
                    </button>
                  </div>
                  <input
                    type="number"
                    min="0"
                    placeholder="0"
                    value={billDiscountValue === 0 && !billDiscountManual ? '' : billDiscountValue}
                    onChange={(e) => {
                      setBillDiscountValue(Math.max(0, parseFloat(e.target.value) || 0));
                      setBillDiscountManual(true);
                    }}
                    className="w-20 h-10 bg-white border border-amber-300 rounded-lg text-center font-mono font-bold text-sm text-slate-900 focus:outline-none focus:ring-1 focus:ring-amber-500 shadow-2xs [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
                  />
                </div>
              </div>
              {(totalItemDiscounts > 0 || billDiscountAmount > 0) && (
                <div className="pt-1.5 border-t border-amber-200/60 flex items-center justify-between text-xs text-amber-900">
                  <span>
                    {totalItemDiscounts > 0 ? `Items: -${formatMoney(totalItemDiscounts)} | ` : ''}
                    Bill: -{formatMoney(billDiscountAmount)}
                  </span>
                  <span className="font-mono font-bold text-amber-700">
                    Total discount: -{formatMoney(totalDiscountAmount)}
                  </span>
                </div>
              )}
            </div>

            {/* Final Total Card */}
            <div className="p-3.5 bg-slate-900 text-white rounded-xl flex items-center justify-between">
              <div>
                <span className="text-xs text-slate-300 font-bold block">Bill total</span>
                <span className="font-mono text-2xl font-bold text-white">{formatMoney(finalTotal)}</span>
              </div>
              {paymentMethod === 'PARTIAL' ? (
                <div className="text-right">
                  <span className="text-xs font-mono text-amber-300 font-bold block">
                    Cash {formatMoney(Math.min(finalTotal, Math.max(0, parseFloat(partialCashAmount) || 0)))} • Due {formatMoney(Math.max(0, finalTotal - Math.min(finalTotal, Math.max(0, parseFloat(partialCashAmount) || 0))))}
                  </span>
                  <span className="text-xs font-bold px-2 py-0.5 bg-amber-500/20 text-amber-300 rounded inline-block mt-0.5 border border-amber-500/30">
                    PART PAID
                  </span>
                </div>
              ) : (
                <span className="text-sm font-bold px-2.5 py-1 bg-slate-800 rounded text-blue-300">
                  {paymentMethod === 'CASH' ? 'Cash' : paymentMethod === 'CREDIT' ? 'On credit' : paymentMethod === 'CHEQUE' ? 'Cheque' : paymentMethod}
                </span>
              )}
            </div>

            {/* Submit Button */}
            <button
              type="button"
              disabled={submitting}
              onClick={handleFinalCheckout}
              className="w-full py-4 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-lg rounded-xl shadow-md flex items-center justify-center gap-2 active:scale-[0.99] transition disabled:opacity-60 cursor-pointer"
            >
              {submitting ? (
                <span className="flex items-center gap-2">
                  <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                  <span>Processing Bill...</span>
                </span>
              ) : (
                <>
                  <span>Confirm & Issue Bill</span>
                  <Check className="w-5 h-5" />
                </>
              )}
            </button>

            {/* Bottom Actions: Back to Cart & Cancel Bill */}
            <div className="grid grid-cols-2 gap-2 pt-0.5">
              <button
                type="button"
                disabled={submitting}
                onClick={() => setCurrentStep(2)}
                className="py-3.5 px-3 bg-white border border-slate-200 hover:bg-slate-50 text-slate-700 font-bold text-sm rounded-xl shadow-2xs flex items-center justify-center gap-1.5 transition cursor-pointer active:scale-98 disabled:opacity-50"
              >
                <ArrowLeft className="w-3.5 h-3.5 text-slate-500" />
                <span>Back to Cart</span>
              </button>

              <button
                type="button"
                disabled={submitting}
                onClick={handleCancelCheckout}
                className="py-3.5 px-3 bg-white border border-rose-200 hover:bg-rose-50 text-rose-600 font-bold text-sm rounded-xl shadow-2xs flex items-center justify-center gap-1.5 transition cursor-pointer active:scale-98 disabled:opacity-50"
              >
                <X className="w-3.5 h-3.5 text-rose-500" />
                <span>Cancel Bill</span>
              </button>
            </div>
          </div>
        )}
      </div>

      {/* SUCCESS MODAL POPUP */}
      {checkoutSuccessOrder && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs animate-in fade-in">
          <div className="bg-white rounded-2xl shadow-2xl max-w-sm w-full p-5 text-center border border-slate-100">
            <div className="w-12 h-12 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center mx-auto mb-3">
              <Check className="w-6 h-6 stroke-[3]" />
            </div>

            <h3 className="text-base font-bold text-slate-900 mb-0.5">Bill Issued Successfully!</h3>
            <p className="text-xs text-slate-500 font-mono mb-2">
              #{checkoutSuccessOrder.paperBillNumber || checkoutSuccessOrder.orderNumber} • {formatMoney(checkoutSuccessOrder.netTotal)}
            </p>
            {checkoutSuccessOrder.orderNumber.startsWith('OFF-') && (
              <div className="mb-3 p-2 bg-amber-50 border border-amber-200 rounded-xl text-center text-xs text-amber-900 font-medium">
                ⚡ <strong>Saved Offline</strong> — Stored safely in local memory. Will automatically sync to cloud when internet is available.
              </div>
            )}
            {checkoutSuccessOrder.paymentMethod === 'CHEQUE' && (
              <div className="mb-3 p-2 bg-blue-50 border border-blue-200 rounded-xl text-left text-xs text-blue-900 font-mono flex items-center justify-between">
                <span>Cheque: #{checkoutSuccessOrder.chequeNumber || 'N/A'}</span>
                <span className="font-sans font-bold text-blue-700">{checkoutSuccessOrder.bankName || 'Cheque Payment'}</span>
              </div>
            )}
            {(checkoutSuccessOrder.paymentMethod === 'PARTIAL' || checkoutSuccessOrder.paymentStatus === 'PARTIAL') && (
              <div className="mb-3 p-2.5 bg-amber-50/90 border border-amber-200 rounded-xl text-left text-xs font-medium space-y-1">
                <div className="flex items-center justify-between text-amber-900 font-bold">
                  <span>Partial Payment Recorded</span>
                  <span className="text-xs bg-amber-200/80 text-amber-800 px-1.5 py-0.5 rounded font-mono font-bold">PARTIAL</span>
                </div>
                <div className="flex items-center justify-between text-xs text-amber-800 font-mono">
                  <span>Paid Cash:</span>
                  <span className="font-bold text-emerald-700">{formatMoney(checkoutSuccessOrder.cashReceived || checkoutSuccessOrder.paidAmount || 0)}</span>
                </div>
                <div className="flex items-center justify-between text-xs text-amber-800 font-mono">
                  <span>Credit Balance Due:</span>
                  <span className="font-bold text-rose-700">{formatMoney(checkoutSuccessOrder.balanceAmount || Math.max(0, checkoutSuccessOrder.netTotal - (checkoutSuccessOrder.cashReceived || 0)))}</span>
                </div>
              </div>
            )}

            <div className="space-y-2">
              <button
                type="button"
                onClick={() => onViewInvoice?.(checkoutSuccessOrder)}
                className="w-full py-2.5 bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold rounded-xl shadow-xs flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Printer className="w-3.5 h-3.5" />
                <span>Print 80mm Receipt Slip</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  loadFinishedBills();
                  setShowFinishedBillsModal(true);
                }}
                className="w-full py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold rounded-xl flex items-center justify-center gap-1.5 transition cursor-pointer"
              >
                <Receipt className="w-3.5 h-3.5 text-blue-600" />
                <span>View All Finished Bills ({finishedBills.length})</span>
              </button>

              <button
                type="button"
                onClick={handleStartNewBill}
                className="w-full py-2.5 bg-slate-900 hover:bg-black text-white text-xs font-bold rounded-xl flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Next Customer</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* REP TARGETS & GOALS MODAL POPUP */}
      {showTargetModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto animate-in fade-in">
          <div className="bg-white rounded-3xl max-w-md w-full p-5 shadow-2xl border border-slate-100 space-y-4 my-8">
            {/* Modal Header */}
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-indigo-500 to-blue-600 text-white flex items-center justify-center shadow-2xs">
                  <Target className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="font-bold text-slate-900 text-sm">
                    Sales Targets & Performance
                  </h3>
                  <p className="text-xs text-slate-500">
                    {targetProgress?.repName || user?.fullName || 'Sales Rep'} • {selectedLorry?.vehicleNumber || 'Route Van'}
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setShowTargetModal(false)}
                className="w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-500 flex items-center justify-center transition cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {loadingTargets && !targetProgress ? (
              <div className="py-8 text-center text-xs text-slate-500">
                <div className="w-5 h-5 border-2 border-indigo-600 border-t-transparent rounded-full animate-spin mx-auto mb-2" />
                Calculating performance...
              </div>
            ) : (
              <div className="space-y-3.5">
                {/* 1. TODAY'S DAILY TARGET CARD */}
                <div className="p-4 rounded-2xl bg-gradient-to-br from-amber-50/70 to-orange-50/50 border border-amber-200/80 space-y-2.5 shadow-2xs">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-1.5">
                      <Flame className="w-4 h-4 text-amber-600" />
                      <span className="font-bold text-xs text-amber-950 uppercase tracking-wider">
                        Today's Target
                      </span>
                    </div>
                    <span className="text-xs font-mono font-bold text-amber-900 bg-white px-2 py-0.5 rounded-lg border border-amber-200 shadow-2xs">
                      Goal: {formatMoney(targetProgress?.dailyTarget || 0)}
                    </span>
                  </div>

                  {/* Daily Progress Bar */}
                  <div className="space-y-1">
                    <div className="w-full bg-amber-200/70 rounded-full h-2.5 overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all duration-500 ${(targetProgress?.dailyPercentage || 0) >= 100
                          ? 'bg-emerald-500'
                          : 'bg-gradient-to-r from-amber-500 to-orange-500'
                          }`}
                        style={{ width: `${Math.min(100, targetProgress?.dailyPercentage || 0)}%` }}
                      />
                    </div>
                    <div className="flex items-center justify-between text-xs font-semibold text-slate-600">
                      <span>
                        Achieved Today: <strong className="text-slate-900">{formatMoney(targetProgress?.achievedToday || 0)}</strong>
                      </span>
                      <span className={(targetProgress?.dailyPercentage || 0) >= 100 ? 'text-emerald-700 font-bold' : 'text-amber-800 font-bold'}>
                        {targetProgress?.dailyPercentage || 0}%
                      </span>
                    </div>
                  </div>

                  {/* Daily Sub-stats */}
                  <div className="pt-2 border-t border-amber-200/60 flex items-center justify-between text-xs text-slate-500">
                    <span>Today's Bills: <strong className="text-slate-800">{targetProgress?.todayBillsCount || 0}</strong></span>
                    {(targetProgress?.dailyRemaining || 0) > 0 ? (
                      <span className="text-amber-700 font-medium">To Goal: <strong>{formatMoney(targetProgress?.dailyRemaining || 0)}</strong></span>
                    ) : (
                      <span className="text-emerald-700 font-bold flex items-center gap-1">
                        <Check className="w-3 h-3 text-emerald-600" /> Target Reached!
                      </span>
                    )}
                  </div>
                </div>

                {/* 2. MONTHLY TARGET CARD */}
                <div className="p-4 rounded-2xl bg-gradient-to-br from-indigo-50/70 to-blue-50/50 border border-indigo-200/80 space-y-2.5 shadow-2xs">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-1.5">
                      <Calendar className="w-4 h-4 text-indigo-600" />
                      <span className="font-bold text-xs text-indigo-950 uppercase tracking-wider">
                        Monthly Target
                      </span>
                    </div>
                    <span className="text-xs font-mono font-bold text-indigo-900 bg-white px-2 py-0.5 rounded-lg border border-indigo-200 shadow-2xs">
                      Goal: {formatMoney(targetProgress?.monthlyTarget || 0)}
                    </span>
                  </div>

                  {/* Monthly Progress Bar */}
                  <div className="space-y-1">
                    <div className="w-full bg-indigo-200/70 rounded-full h-2.5 overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all duration-500 ${(targetProgress?.monthlyPercentage || 0) >= 100
                          ? 'bg-emerald-500'
                          : (targetProgress?.monthlyPercentage || 0) >= 50
                            ? 'bg-indigo-600'
                            : 'bg-blue-500'
                          }`}
                        style={{ width: `${Math.min(100, targetProgress?.monthlyPercentage || 0)}%` }}
                      />
                    </div>
                    <div className="flex items-center justify-between text-xs font-semibold text-slate-600">
                      <span>
                        Billed This Month: <strong className="text-slate-900">{formatMoney(targetProgress?.achievedMonth || 0)}</strong>
                      </span>
                      <span className={(targetProgress?.monthlyPercentage || 0) >= 100 ? 'text-emerald-700 font-bold' : 'text-indigo-800 font-bold'}>
                        {targetProgress?.monthlyPercentage || 0}%
                      </span>
                    </div>
                  </div>

                  {/* Monthly Sub-stats */}
                  <div className="pt-2 border-t border-indigo-200/60 flex items-center justify-between text-xs text-slate-500">
                    <span>Month Invoices: <strong className="text-slate-800">{targetProgress?.monthBillsCount || 0}</strong></span>
                    {(targetProgress?.monthlyRemaining || 0) > 0 ? (
                      <span className="text-indigo-700 font-medium">To Goal: <strong>{formatMoney(targetProgress?.monthlyRemaining || 0)}</strong></span>
                    ) : (
                      <span className="text-emerald-700 font-bold flex items-center gap-1">
                        <Award className="w-3.5 h-3.5 text-emerald-600" /> Target Smashed!
                      </span>
                    )}
                  </div>
                </div>

                {/* 3. NEW CLIENTS TARGET (IF CONFIGURED) */}
                {Boolean(targetProgress?.targetNewClients && targetProgress.targetNewClients > 0) && (
                  <div className="p-3 rounded-2xl bg-slate-50 border border-slate-200/80 flex items-center justify-between text-xs">
                    <div className="flex items-center gap-2">
                      <Users className="w-4 h-4 text-blue-600" />
                      <span className="font-semibold text-slate-700">New Retail Outlets Target</span>
                    </div>
                    <span className="font-bold text-slate-900 bg-white px-2 py-0.5 rounded-lg border border-slate-200 font-mono text-xs">
                      {targetProgress?.targetNewClients} shops / month
                    </span>
                  </div>
                )}
              </div>
            )}

            <button
              type="button"
              onClick={() => setShowTargetModal(false)}
              className="w-full py-2.5 bg-slate-900 hover:bg-black text-white text-xs font-bold rounded-xl transition cursor-pointer shadow-xs"
            >
              Close & Return to Billing
            </button>
          </div>
        </div>
      )}

      {/* QUICK ADD CUSTOMER MODAL FOR REP */}
      <CustomerModal
        customer={null}
        isOpen={showAddCustomerModal}
        onClose={() => setShowAddCustomerModal(false)}
        defaultRouteId={selectedLorry?.routeId || user?.lorry?.routeId || undefined}
        onSaved={async (newCust) => {
          try {
            const updatedList = await CustomerService.getAll();
            setCustomers(updatedList);
            if (newCust?.id) {
              setSelectedCustomerId(newCust.id);
              setCustomerSearch('');
            }
            loadTargets();
          } catch (e) {
            console.error('Failed to reload customers', e);
          }
        }}
      />

      {/* FINISHED BILLS HISTORY MODAL (MINIMAL, NEAT, CLEAN) */}
      {showFinishedBillsModal && (
        <div className={`fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4 animate-in fade-in ${showSummaryBillModal ? 'print:hidden' : ''}`}>
          <div className="bg-white rounded-3xl max-w-xl w-full max-h-[92vh] flex flex-col overflow-hidden shadow-2xl border border-slate-100">
            {/* Header */}
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between bg-white shrink-0">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center shadow-2xs shrink-0">
                  <Receipt className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="font-bold text-slate-900 text-sm">
                    Finished Sales Bills
                  </h3>
                  <p className="text-xs text-slate-500">
                    {selectedLorry?.vehicleNumber || 'Route Lorry'} • {filteredFinishedBills.length} Bills ({billsDateRangeLabel})
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setShowSummaryBillModal(true)}
                  disabled={filteredFinishedBills.length === 0}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white font-bold text-xs transition shadow-2xs active:scale-95 cursor-pointer"
                  title="Print Summary Bill (80mm Thermal Receipt)"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>Print Summary</span>
                </button>

                <button
                  type="button"
                  onClick={() => loadFinishedBills()}
                  disabled={loadingFinishedBills}
                  className="p-2 text-slate-500 hover:text-blue-600 hover:bg-blue-50 rounded-xl transition cursor-pointer"
                  title="Refresh bills"
                >
                  <RefreshCw className={`w-4 h-4 ${loadingFinishedBills ? 'animate-spin text-blue-600' : ''}`} />
                </button>
                <button
                  type="button"
                  onClick={() => setShowFinishedBillsModal(false)}
                  className="p-2 text-slate-500 hover:text-slate-600 hover:bg-slate-100 rounded-xl transition cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            {/* Top KPI Metrics Strip (Minimal, clean, neat) */}
            <div className="p-3 sm:px-5 bg-slate-50/80 border-b border-slate-100 shrink-0 space-y-2">
              <div className={`grid ${finishedBillsSummary.totalCheque > 0 ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-3'} gap-2 text-center`}>
                <div className="p-2 rounded-xl bg-white border border-slate-200/60 shadow-2xs">
                  <span className="text-xs uppercase font-bold text-slate-500 block tracking-wider">Total Sales</span>
                  <span className="font-mono font-bold text-xs sm:text-sm text-slate-900">{formatMoney(finishedBillsSummary.totalValue)}</span>
                </div>
                <div className="p-2 rounded-xl bg-emerald-50/70 border border-emerald-200/80 shadow-2xs">
                  <span className="text-xs uppercase font-bold text-emerald-700 block tracking-wider">Cash Collected</span>
                  <span className="font-mono font-bold text-xs sm:text-sm text-emerald-800">{formatMoney(finishedBillsSummary.totalCash)}</span>
                </div>
                {finishedBillsSummary.totalCheque > 0 && (
                  <div className="p-2 rounded-xl bg-blue-50/70 border border-blue-200/80 shadow-2xs">
                    <span className="text-xs uppercase font-bold text-blue-700 block tracking-wider">Cheques ({finishedBillsSummary.chequeCount})</span>
                    <span className="font-mono font-bold text-xs sm:text-sm text-blue-800">{formatMoney(finishedBillsSummary.totalCheque)}</span>
                  </div>
                )}
                <div className="p-2 rounded-xl bg-rose-50/70 border border-rose-200/80 shadow-2xs">
                  <span className="text-xs uppercase font-bold text-rose-700 block tracking-wider">Credit Given</span>
                  <span className="font-mono font-bold text-xs sm:text-sm text-rose-800">{formatMoney(finishedBillsSummary.totalCredit)}</span>
                </div>
              </div>

              {filteredFinishedBills.length > 0 && (
                <div className="flex items-center justify-between px-2 pt-0.5 text-xs text-slate-500">
                  <span className="text-xs font-medium">
                    Showing {filteredFinishedBills.length} of {dateFilteredBills.length} bills ({billsDateRangeLabel})
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowSummaryBillModal(true)}
                    className="text-blue-600 hover:text-blue-800 font-bold text-xs flex items-center gap-1 hover:underline cursor-pointer"
                  >
                    <Printer className="w-3 h-3" />
                    <span>View 80mm Summary Slip</span>
                  </button>
                </div>
              )}
            </div>

            {/* View Mode Toggle: Bills Ledger vs. Item-Wise Sales Table */}
            <div className="px-3 sm:px-5 pt-3 pb-2 bg-slate-50/90 border-b border-slate-100 flex items-center justify-between gap-2 shrink-0">
              <div className="flex items-center p-1 bg-slate-200/80 rounded-xl w-full sm:w-auto">
                <button
                  type="button"
                  onClick={() => setBillsViewMode('BILLS')}
                  className={`flex-1 sm:flex-initial flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition cursor-pointer ${billsViewMode === 'BILLS'
                    ? 'bg-white text-slate-900 shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900'
                    }`}
                >
                  <Receipt className="w-3.5 h-3.5 text-blue-600" />
                  <span>Bills Ledger ({filteredFinishedBills.length})</span>
                </button>
                <button
                  type="button"
                  onClick={() => setBillsViewMode('ITEMS')}
                  className={`flex-1 sm:flex-initial flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition cursor-pointer ${billsViewMode === 'ITEMS'
                    ? 'bg-white text-emerald-800 shadow-2xs'
                    : 'text-slate-600 hover:text-slate-900'
                    }`}
                >
                  <Boxes className="w-3.5 h-3.5 text-emerald-600" />
                  <span>Item-Wise Sales ({itemWiseSalesData.items.length} SKUs)</span>
                </button>
              </div>

              {billsViewMode === 'ITEMS' && itemWiseSalesData.items.length > 0 && (
                <div className="hidden sm:flex items-center gap-2 text-xs font-bold text-slate-600 shrink-0">
                  <span>Units: <strong className="text-blue-700">{itemWiseSalesData.totalSoldUnits}</strong></span>
                  <span>•</span>
                  <span>Total: <strong className="text-emerald-700">{formatMoney(itemWiseSalesData.totalRevenue)}</strong></span>
                </div>
              )}
            </div>

            {/* Filter & Search Bar */}
            <div className="p-3 sm:px-5 border-b border-slate-100 space-y-2.5 bg-white shrink-0">
              {/* Search & Sort Bar */}
              {billsViewMode === 'BILLS' ? (
                <div className="relative">
                  <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
                  <input
                    type="text"
                    value={billsSearch}
                    onChange={(e) => setBillsSearch(e.target.value)}
                    placeholder="Search by customer, shop, slip #, or amount..."
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-9 pr-8 py-2 text-xs font-medium text-slate-800 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                  {billsSearch && (
                    <button
                      onClick={() => setBillsSearch('')}
                      className="absolute right-2.5 top-2 text-slate-500 hover:text-slate-600 text-xs font-bold"
                    >
                      ✕
                    </button>
                  )}
                </div>
              ) : (
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                  <div className="relative flex-1">
                    <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-500" />
                    <input
                      type="text"
                      value={itemSearchQuery}
                      onChange={(e) => setItemSearchQuery(e.target.value)}
                      placeholder="Search product name, SKU, or category..."
                      className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-9 pr-8 py-2 text-xs font-medium text-slate-800 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    />
                    {itemSearchQuery && (
                      <button
                        onClick={() => setItemSearchQuery('')}
                        className="absolute right-2.5 top-2 text-slate-500 hover:text-slate-600 text-xs font-bold"
                      >
                        ✕
                      </button>
                    )}
                  </div>

                  <div className="flex items-center gap-1 shrink-0 overflow-x-auto pb-0.5">
                    <span className="text-xs font-bold text-slate-500 uppercase pr-0.5">Sort:</span>
                    <button
                      type="button"
                      onClick={() => setItemSortFilter('QTY_DESC')}
                      className={`px-2 py-1 rounded-lg text-xs font-bold transition cursor-pointer ${itemSortFilter === 'QTY_DESC'
                        ? 'bg-emerald-600 text-white shadow-2xs'
                        : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                        }`}
                    >
                      Qty Sold
                    </button>
                    <button
                      type="button"
                      onClick={() => setItemSortFilter('REVENUE_DESC')}
                      className={`px-2 py-1 rounded-lg text-xs font-bold transition cursor-pointer ${itemSortFilter === 'REVENUE_DESC'
                        ? 'bg-emerald-600 text-white shadow-2xs'
                        : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                        }`}
                    >
                      Revenue
                    </button>
                    <button
                      type="button"
                      onClick={() => setItemSortFilter('NAME')}
                      className={`px-2 py-1 rounded-lg text-xs font-bold transition cursor-pointer ${itemSortFilter === 'NAME'
                        ? 'bg-emerald-600 text-white shadow-2xs'
                        : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                        }`}
                    >
                      A-Z
                    </button>
                  </div>
                </div>
              )}

              {/* Date Range Filter Row */}
              <div className="space-y-1.5">
                <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 scrollbar-none">
                  <div className="flex items-center gap-1 text-xs font-bold text-slate-500 pr-0.5 shrink-0">
                    <Calendar className="w-3.5 h-3.5 text-blue-600" />
                    <span>Date:</span>
                  </div>

                  {(
                    [
                      { id: 'today', label: 'Today' },
                      { id: 'yesterday', label: 'Yesterday' },
                      { id: 'thisWeek', label: 'This Week' },
                      { id: 'thisMonth', label: 'This Month' },
                      { id: 'all', label: 'All Time' },
                      { id: 'custom', label: 'Custom' }
                    ] as const
                  ).map(dp => {
                    const isActive = billsDatePreset === dp.id;
                    return (
                      <button
                        key={dp.id}
                        type="button"
                        onClick={() => handleDatePresetChange(dp.id)}
                        className={`px-2.5 py-1 rounded-lg text-xs font-bold transition whitespace-nowrap shrink-0 cursor-pointer ${isActive
                          ? 'bg-blue-600 text-white shadow-2xs'
                          : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                          }`}
                      >
                        {dp.label}
                      </button>
                    );
                  })}
                </div>

                {/* Custom Date Pickers */}
                {billsDatePreset === 'custom' && (
                  <div className="flex flex-wrap items-center gap-1.5 bg-slate-50 p-2 rounded-xl border border-slate-200/80 animate-in fade-in text-xs">
                    <input
                      type="date"
                      value={customBillsStart}
                      onChange={(e) => setCustomBillsStart(e.target.value)}
                      className="bg-white border border-slate-200 rounded-lg px-2 py-1 text-xs text-slate-800 font-medium focus:outline-none focus:ring-1 focus:ring-blue-500"
                    />
                    <span className="text-slate-500 text-xs font-medium">to</span>
                    <input
                      type="date"
                      value={customBillsEnd}
                      onChange={(e) => setCustomBillsEnd(e.target.value)}
                      className="bg-white border border-slate-200 rounded-lg px-2 py-1 text-xs text-slate-800 font-medium focus:outline-none focus:ring-1 focus:ring-blue-500"
                    />
                    <button
                      type="button"
                      onClick={handleApplyCustomDates}
                      className="px-3 py-1 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-bold transition shadow-2xs cursor-pointer ml-auto sm:ml-0"
                    >
                      Apply
                    </button>
                  </div>
                )}
              </div>

              {/* Payment Filter Pills */}
              <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 scrollbar-none">
                <span className="text-xs font-bold text-slate-500 pr-0.5 shrink-0">
                  Payment:
                </span>
                {(['ALL', 'CASH', 'CREDIT', 'CHEQUE'] as const).map(tab => {
                  const count = tab === 'ALL'
                    ? dateFilteredBills.length
                    : tab === 'CREDIT'
                      ? dateFilteredBills.filter(b => b.paymentMethod === 'CREDIT' || b.paymentMethod === 'PARTIAL').length
                      : dateFilteredBills.filter(b => b.paymentMethod === tab).length;

                  const activeStyles =
                    tab === 'CASH'
                      ? 'bg-emerald-600 text-white shadow-2xs'
                      : tab === 'CREDIT'
                        ? 'bg-rose-600 text-white shadow-2xs'
                        : tab === 'CHEQUE'
                          ? 'bg-orange-600 text-white shadow-2xs'
                          : 'bg-slate-900 text-white shadow-2xs';

                  return (
                    <button
                      key={tab}
                      type="button"
                      onClick={() => setBillsFilter(tab)}
                      className={`px-2.5 py-1 rounded-lg text-xs font-bold transition flex items-center gap-1 shrink-0 cursor-pointer ${billsFilter === tab
                        ? activeStyles
                        : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                        }`}
                    >
                      <span>{tab === 'ALL' ? 'All' : tab}</span>
                      <span className={`text-xs font-mono px-1 rounded-full ${billsFilter === tab ? 'bg-white/20 text-white' : 'bg-slate-200 text-slate-700'
                        }`}>
                        {count}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* View Mode Content: Bills List OR Item-Wise Sales Table */}
            {billsViewMode === 'BILLS' ? (
              /* Finished Bills Scrollable List */
              <div className="flex-1 overflow-y-auto p-3 sm:p-5 space-y-2.5 bg-slate-50/50">
                {loadingFinishedBills && finishedBills.length === 0 ? (
                  <div className="py-12 text-center text-slate-500 text-xs flex flex-col items-center gap-2">
                    <div className="w-5 h-5 border-2 border-blue-600 border-t-transparent rounded-full animate-spin" />
                    <span>Loading finished bills...</span>
                  </div>
                ) : filteredFinishedBills.length === 0 ? (
                  <div className="py-12 text-center bg-white rounded-2xl border border-dashed border-slate-200 p-6 space-y-2">
                    <Receipt className="w-8 h-8 text-slate-300 mx-auto" />
                    <p className="text-xs font-bold text-slate-700">No finished bills found</p>
                    <p className="text-xs text-slate-500">
                      {billsSearch || billsFilter !== 'ALL'
                        ? 'No bills match your active search or filter.'
                        : 'Completed sales bills will appear here with full line details and reprint options.'}
                    </p>
                  </div>
                ) : (
                  filteredFinishedBills.map(bill => {
                    const isExpanded = expandedBillId === bill.id;
                    const totalItemsQty = bill.items.reduce((acc, i) => acc + i.quantity, 0);
                    const totalFreeQty = bill.items.reduce((acc, i) => acc + (i.freeQuantity || 0), 0);
                    const creditDue = Math.max(0, bill.netTotal - (bill.cashReceived || 0));

                    // Color Themes:
                    // Cash bills: Light Green
                    // Cheque bills & Partial Credit bills: Light Orange
                    // Pure Credit bills: Light Red
                    const isCash = bill.paymentMethod === 'CASH';
                    const isCheque = bill.paymentMethod === 'CHEQUE';
                    const isPartialCredit = bill.paymentMethod === 'PARTIAL' || (bill.paymentMethod === 'CREDIT' && bill.paymentStatus === 'PARTIAL');

                    const theme = isCash
                      ? {
                        container: 'bg-emerald-50/70 border-emerald-200/90 hover:border-emerald-300',
                        badge: 'bg-emerald-100 text-emerald-800 border-emerald-300/80',
                        tag: 'bg-white text-emerald-950 border-emerald-200',
                        itemsBox: 'bg-emerald-100/40 border border-emerald-200/60 text-emerald-900',
                        button: 'bg-emerald-100/70 hover:bg-emerald-200/80 text-emerald-800 border-emerald-300/60',
                        divider: 'border-emerald-200/60',
                        expandedBox: 'bg-white border-emerald-200',
                        label: 'CASH'
                      }
                      : isCheque || isPartialCredit
                        ? {
                          container: 'bg-orange-50/70 border-orange-200/90 hover:border-orange-300',
                          badge: 'bg-orange-100 text-orange-900 border-orange-300/80',
                          tag: 'bg-white text-orange-950 border-orange-200',
                          itemsBox: 'bg-orange-100/40 border border-orange-200/60 text-orange-900',
                          button: 'bg-orange-100/70 hover:bg-orange-200/80 text-orange-900 border-orange-300/60',
                          divider: 'border-orange-200/60',
                          expandedBox: 'bg-white border-orange-200',
                          label: isCheque ? 'CHEQUE' : 'PARTIAL CREDIT'
                        }
                        : {
                          container: 'bg-rose-50/70 border-rose-200/90 hover:border-rose-300',
                          badge: 'bg-rose-100 text-rose-900 border-rose-300/80',
                          tag: 'bg-white text-rose-950 border-rose-200',
                          itemsBox: 'bg-rose-100/40 border border-rose-200/60 text-rose-900',
                          button: 'bg-rose-100/70 hover:bg-rose-200/80 text-rose-900 border-rose-300/60',
                          divider: 'border-rose-200/60',
                          expandedBox: 'bg-white border-rose-200',
                          label: 'CREDIT'
                        };

                    return (
                      <div
                        key={bill.id}
                        className={`rounded-2xl border p-3.5 shadow-2xs transition space-y-2.5 ${theme.container}`}
                      >
                        {/* Top Row: Slip #, Time & Net Total */}
                        <div className={`flex items-start justify-between gap-2 border-b pb-2 ${theme.divider}`}>
                          <div>
                            <div className="flex items-center gap-2">
                              <span className={`font-mono font-bold text-xs px-2 py-0.5 rounded-lg border shadow-3xs ${theme.tag}`}>
                                #{bill.paperBillNumber || bill.orderNumber}
                              </span>
                              <span className={`text-xs font-bold px-2 py-0.5 rounded-full border ${theme.badge}`}>
                                {theme.label}
                              </span>
                            </div>
                            <p className="text-xs text-slate-500 font-mono mt-1">
                              {new Date(bill.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} • {new Date(bill.createdAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })}
                            </p>
                          </div>

                          <div className="text-right">
                            <span className="font-mono font-bold text-sm sm:text-base text-slate-900 block">
                              {formatMoney(bill.netTotal)}
                            </span>
                            {creditDue > 0 ? (
                              <span className="text-xs font-bold text-rose-600 font-mono">
                                Due: {formatMoney(creditDue)}
                              </span>
                            ) : (
                              <span className="text-xs font-semibold text-emerald-600">
                                Paid in full
                              </span>
                            )}
                          </div>
                        </div>

                        {/* Customer Row */}
                        <div className="flex items-center justify-between text-xs">
                          <div className="min-w-0 flex-1">
                            <p className="font-bold text-slate-800 truncate">
                              {bill.customer.name}
                              {bill.customer.code ? (
                                <span className="text-xs text-slate-500 font-mono font-normal ml-1">
                                  [{bill.customer.code}]
                                </span>
                              ) : null}
                            </p>
                            <p className="text-xs text-slate-500 truncate">
                              {bill.customer.companyName || bill.customer.deliveryAddress || bill.customer.city || 'Standard Outlet'}
                            </p>
                          </div>
                        </div>

                        {/* Items Summary & Expand Trigger */}
                        <div className={`rounded-xl p-2 flex items-center justify-between text-xs ${theme.itemsBox}`}>
                          <div className="flex items-center gap-1.5 truncate">
                            <span className="font-semibold text-slate-800">{bill.items.length} Products</span>
                            <span>•</span>
                            <span>{totalItemsQty} units</span>
                            {totalFreeQty > 0 && (
                              <span className="text-emerald-700 font-bold bg-emerald-100/70 px-1.5 py-0.2 rounded text-xs">
                                +{totalFreeQty} Free
                              </span>
                            )}
                          </div>

                          <button
                            type="button"
                            onClick={() => setExpandedBillId(isExpanded ? null : bill.id)}
                            className="text-blue-600 hover:text-blue-700 font-bold flex items-center gap-0.5 shrink-0 ml-2 cursor-pointer"
                          >
                            <span>{isExpanded ? 'Hide' : 'Items'}</span>
                            {isExpanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                          </button>
                        </div>

                        {/* Expanded Items Breakdown */}
                        {isExpanded && (
                          <div className={`border rounded-xl p-2.5 space-y-1.5 text-xs animate-in fade-in ${theme.expandedBox}`}>
                            <div className="flex justify-between text-xs font-bold text-slate-500 uppercase tracking-wider pb-1 border-b border-slate-100">
                              <span>Item Name</span>
                              <span>Line Total</span>
                            </div>
                            {bill.items.map(item => (
                              <div key={item.id} className="flex justify-between text-xs leading-tight">
                                <div className="min-w-0 pr-2">
                                  <span className="font-medium text-slate-800 block truncate">{item.product.name}</span>
                                  <span className="text-xs text-slate-500 font-mono">
                                    {item.quantity} {item.product.unit || 'pcs'} x {formatMoney(item.unitPrice)}
                                    {item.freeQuantity > 0 && (
                                      <span className="text-emerald-600 font-bold ml-1">+{item.freeQuantity} Free</span>
                                    )}
                                  </span>
                                </div>
                                <span className="font-mono font-bold text-slate-800 shrink-0">
                                  {formatMoney(item.lineTotal)}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}

                        {/* Action Buttons: 1-Tap 80mm Print */}
                        <div className="pt-1 flex items-center justify-between gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              onViewInvoice?.(bill);
                            }}
                            className={`flex-1 py-1.5 px-3 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition cursor-pointer shadow-3xs ${theme.button}`}
                          >
                            <Printer className="w-3.5 h-3.5" />
                            <span>View & Print 80mm Receipt</span>
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            ) : (
              /* Item-Wise Sales Table (Clean, Mobile-optimized & responsive) */
              <div className="flex-1 overflow-y-auto p-3 sm:p-5 space-y-3 bg-slate-50/50">
                {/* 4 Mini Summary Stats */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  <div className="bg-white p-2.5 rounded-xl border border-slate-200/70 shadow-2xs">
                    <span className="text-xs uppercase font-bold text-slate-500 block tracking-wider">SKUs Sold</span>
                    <span className="font-mono font-bold text-sm text-slate-900">{itemWiseSalesData.totalSKUs} Products</span>
                  </div>
                  <div className="bg-white p-2.5 rounded-xl border border-slate-200/70 shadow-2xs">
                    <span className="text-xs uppercase font-bold text-blue-600 block tracking-wider">Billed Units</span>
                    <span className="font-mono font-bold text-sm text-blue-700">{itemWiseSalesData.totalSoldUnits} units</span>
                  </div>
                  <div className="bg-white p-2.5 rounded-xl border border-slate-200/70 shadow-2xs">
                    <span className="text-xs uppercase font-bold text-emerald-600 block tracking-wider">Free Scheme</span>
                    <span className="font-mono font-bold text-sm text-emerald-700">+{itemWiseSalesData.totalFreeUnits} Free</span>
                  </div>
                  <div className="bg-white p-2.5 rounded-xl border border-slate-200/70 shadow-2xs">
                    <span className="text-xs uppercase font-bold text-emerald-700 block tracking-wider">Total Sales</span>
                    <span className="font-mono font-bold text-sm text-emerald-800">{formatMoney(itemWiseSalesData.totalRevenue)}</span>
                  </div>
                </div>

                {loadingFinishedBills && itemWiseSalesData.items.length === 0 ? (
                  <div className="py-12 text-center text-slate-500 text-xs flex flex-col items-center gap-2">
                    <div className="w-5 h-5 border-2 border-emerald-600 border-t-transparent rounded-full animate-spin" />
                    <span>Loading item-wise sales...</span>
                  </div>
                ) : itemWiseSalesData.items.length === 0 ? (
                  <div className="py-12 text-center bg-white rounded-2xl border border-dashed border-slate-200 p-6 space-y-2">
                    <Boxes className="w-8 h-8 text-slate-300 mx-auto" />
                    <p className="text-xs font-bold text-slate-700">No item sales recorded for {billsDateRangeLabel}</p>
                    <p className="text-xs text-slate-500">
                      {itemSearchQuery || billsFilter !== 'ALL'
                        ? 'No product matches your active search or payment filter.'
                        : 'Products billed to customers in this date range will automatically appear here with total units and revenue.'}
                    </p>
                  </div>
                ) : (
                  <div className="bg-white rounded-2xl border border-slate-200 shadow-2xs overflow-hidden">
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs min-w-[560px]">
                        <thead>
                          <tr className="bg-slate-50/80 border-b border-slate-200/80 text-xs font-bold text-slate-500 uppercase tracking-wider">
                            <th className="py-2.5 px-3 w-8">#</th>
                            <th className="py-2.5 px-3">Product Name & SKU</th>
                            <th className="py-2.5 px-2 text-right">Unit Price</th>
                            <th className="py-2.5 px-2 text-center">Billed Qty</th>
                            <th className="py-2.5 px-2 text-center">Free Qty</th>
                            <th className="py-2.5 px-2 text-center">Total Units</th>
                            <th className="py-2.5 px-3 text-right">Total Revenue</th>
                            <th className="py-2.5 px-3 text-right">% Share</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {itemWiseSalesData.items.map((item, idx) => {
                            const share = itemWiseSalesData.totalRevenue > 0
                              ? ((item.totalRevenue / itemWiseSalesData.totalRevenue) * 100).toFixed(1)
                              : '0.0';

                            return (
                              <tr key={item.productId} className="hover:bg-slate-50/80 transition-colors">
                                <td className="py-2.5 px-3 text-slate-500 font-mono text-xs">
                                  {idx + 1}
                                </td>
                                <td className="py-2.5 px-3">
                                  <div className="font-bold text-slate-800 leading-tight">
                                    {item.name}
                                  </div>
                                  <div className="flex items-center gap-1.5 mt-0.5">
                                    <span className="font-mono text-xs text-slate-500">{item.sku}</span>
                                    <span className="text-xs px-1 py-0.2 rounded bg-slate-100 text-slate-600 font-medium">
                                      {item.category}
                                    </span>
                                  </div>
                                </td>
                                <td className="py-2.5 px-2 text-right font-mono text-slate-600">
                                  {formatMoney(item.unitPrice)}
                                </td>
                                <td className="py-2.5 px-2 text-center font-bold text-slate-900 font-mono">
                                  {item.soldQuantity} <span className="text-xs font-normal text-slate-500">{item.unit}</span>
                                </td>
                                <td className="py-2.5 px-2 text-center font-mono">
                                  {item.freeQuantity > 0 ? (
                                    <span className="inline-block px-1.5 py-0.5 rounded-md bg-emerald-100 text-emerald-800 font-bold text-xs">
                                      +{item.freeQuantity}
                                    </span>
                                  ) : (
                                    <span className="text-slate-300">-</span>
                                  )}
                                </td>
                                <td className="py-2.5 px-2 text-center font-bold text-blue-700 font-mono">
                                  {item.totalQuantity}
                                </td>
                                <td className="py-2.5 px-3 text-right font-bold font-mono text-slate-900">
                                  {formatMoney(item.totalRevenue)}
                                </td>
                                <td className="py-2.5 px-3 text-right font-mono text-slate-500 text-xs">
                                  <div className="inline-flex items-center gap-1">
                                    <span>{share}%</span>
                                    <div className="w-10 h-1.5 bg-slate-100 rounded-full overflow-hidden hidden sm:inline-block">
                                      <div
                                        className="h-full bg-emerald-500 rounded-full"
                                        style={{ width: `${Math.min(100, parseFloat(share))}%` }}
                                      />
                                    </div>
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                        <tfoot>
                          <tr className="bg-slate-100/80 font-bold border-t-2 border-slate-200 text-xs">
                            <td colSpan={3} className="py-2.5 px-3 text-slate-800">
                              TOTALS ({itemWiseSalesData.items.length} Products)
                            </td>
                            <td className="py-2.5 px-2 text-center text-slate-900 font-mono">
                              {itemWiseSalesData.totalSoldUnits}
                            </td>
                            <td className="py-2.5 px-2 text-center text-emerald-800 font-mono">
                              {itemWiseSalesData.totalFreeUnits > 0 ? `+${itemWiseSalesData.totalFreeUnits}` : '0'}
                            </td>
                            <td className="py-2.5 px-2 text-center text-blue-800 font-mono">
                              {itemWiseSalesData.totalSoldUnits + itemWiseSalesData.totalFreeUnits}
                            </td>
                            <td className="py-2.5 px-3 text-right text-emerald-800 font-mono">
                              {formatMoney(itemWiseSalesData.totalRevenue)}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono text-slate-600">
                              100%
                            </td>
                          </tr>
                        </tfoot>
                      </table>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Footer */}
            <div className="p-3 border-t border-slate-100 bg-white shrink-0 flex items-center gap-2">
              <button
                type="button"
                onClick={() => setShowFinishedBillsModal(false)}
                className="flex-1 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold rounded-xl transition cursor-pointer"
              >
                Close & Return
              </button>

              <button
                type="button"
                onClick={() => setShowSummaryBillModal(true)}
                disabled={filteredFinishedBills.length === 0}
                className="flex-1 py-2.5 bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white text-xs font-bold rounded-xl flex items-center justify-center gap-1.5 transition cursor-pointer shadow-2xs active:scale-95"
              >
                <Printer className="w-4 h-4" />
                <span>{billsViewMode === 'ITEMS' ? 'Print Item-Wise Summary' : 'Print Summary Bill'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* SMART ROUTE & SKIPPED SHOPS AUDIT MODAL */}
      {showMyPreOrders && (() => {
        const tabs: { key: MyPreOrderTab; label: string }[] = [
          { key: 'PENDING', label: 'Waiting' },
          { key: 'LOADED', label: 'On lorry' },
          { key: 'FULFILLED', label: 'Delivered' },
          { key: 'CANCELLED', label: 'Cancelled' },
          { key: 'ALL', label: 'All' }
        ];
        const statusLook: Record<string, { label: string; cls: string }> = {
          PENDING: { label: 'Waiting to load', cls: 'bg-amber-100 text-amber-800 border-amber-200' },
          LOADED: { label: 'On the lorry', cls: 'bg-blue-100 text-blue-800 border-blue-200' },
          FULFILLED: { label: 'Delivered', cls: 'bg-emerald-100 text-emerald-800 border-emerald-200' },
          CANCELLED: { label: 'Cancelled', cls: 'bg-slate-200 text-slate-700 border-slate-300' }
        };
        const q = myPreOrdersSearch.trim().toLowerCase();
        const searched = q
          ? myPreOrders.filter(po => po.customer?.name?.toLowerCase().includes(q) || po.preOrderNumber?.toLowerCase().includes(q))
          : myPreOrders;
        const countOf = (k: MyPreOrderTab) => k === 'ALL' ? searched.length : searched.filter(po => po.status === k).length;
        const shown = myPreOrdersTab === 'ALL' ? searched : searched.filter(po => po.status === myPreOrdersTab);
        const shownValue = shown.reduce((s, po) => s + (po.totalEstimatedValue || 0), 0);
        const fmtDate = (d?: string | null) => d ? new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
        return (
          <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4">
            <div className="rep-app bg-white rounded-t-3xl sm:rounded-2xl w-full max-w-md shadow-2xl border border-slate-200 overflow-hidden flex flex-col h-[92vh] sm:h-[85vh] animate-in slide-in-from-bottom sm:zoom-in-95 duration-200">
              {/* Header */}
              <div className="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-10 h-10 rounded-2xl bg-indigo-600 text-white flex items-center justify-center shrink-0">
                    <ClipboardList className="w-5 h-5" />
                  </div>
                  <div className="min-w-0">
                    <h2 className="text-base font-bold text-slate-900 leading-tight">My pre-orders</h2>
                    <p className="text-xs text-slate-500 mt-0.5">Pre-orders you took</p>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={loadMyPreOrders}
                    disabled={loadingMyPreOrders}
                    className="w-10 h-10 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-600 flex items-center justify-center transition cursor-pointer disabled:opacity-60"
                    aria-label="Reload"
                    title="Reload"
                  >
                    <RefreshCw className={`w-4 h-4 ${loadingMyPreOrders ? 'animate-spin' : ''}`} />
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowMyPreOrders(false)}
                    className="w-10 h-10 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-600 flex items-center justify-center text-base font-bold transition cursor-pointer"
                    aria-label="Close"
                  >
                    ✕
                  </button>
                </div>
              </div>

              {/* Search + tabs */}
              <div className="px-4 pt-3 pb-2 space-y-2.5 border-b border-slate-100">
                <div className="relative">
                  <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={myPreOrdersSearch}
                    onChange={e => setMyPreOrdersSearch(e.target.value)}
                    placeholder="Search shop name"
                    className="w-full pl-9 pr-3 py-2.5 rounded-xl border border-slate-300 bg-white text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  />
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {tabs.map(t => {
                    const active = myPreOrdersTab === t.key;
                    return (
                      <button
                        key={t.key}
                        type="button"
                        onClick={() => { setMyPreOrdersTab(t.key); setOpenMyPreOrderId(null); }}
                        className={`shrink-0 px-3 py-2 rounded-xl text-xs font-bold border transition cursor-pointer ${active ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'}`}
                      >
                        {t.label} <span className={active ? 'text-indigo-100' : 'text-slate-400'}>{countOf(t.key)}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* List */}
              <div className="flex-1 overflow-y-auto p-4 space-y-2.5 bg-slate-50/60">
                {loadingMyPreOrders && myPreOrders.length === 0 ? (
                  <div className="py-16 flex flex-col items-center gap-3 text-slate-500">
                    <RefreshCw className="w-6 h-6 animate-spin text-indigo-500" />
                    <span className="text-sm font-semibold">Loading your pre-orders…</span>
                  </div>
                ) : myPreOrdersError ? (
                  <div className="p-4 rounded-2xl bg-rose-50 border border-rose-200 text-rose-800 text-sm font-semibold space-y-3">
                    <p>{myPreOrdersError}</p>
                    <button type="button" onClick={loadMyPreOrders} className="px-4 py-2 rounded-xl bg-rose-600 text-white text-xs font-bold cursor-pointer">Try again</button>
                  </div>
                ) : shown.length === 0 ? (
                  <div className="py-16 text-center text-sm text-slate-500 font-semibold">
                    {q ? 'No pre-orders match this shop name.' : myPreOrdersTab === 'PENDING' ? 'No pre-orders waiting to load.' : 'Nothing here yet.'}
                  </div>
                ) : (
                  <>
                    <div className="flex items-center justify-between text-xs text-slate-600 font-semibold px-0.5">
                      <span>{shown.length} pre-order{shown.length === 1 ? '' : 's'}</span>
                      <span>Total {formatMoney(shownValue)}</span>
                    </div>
                    {shown.map(po => {
                      const look = statusLook[po.status] || statusLook.PENDING;
                      const isOpen = openMyPreOrderId === po.id;
                      const units = po.totalItemsCount ?? po.items.reduce((s, i) => s + i.quantity, 0);
                      return (
                        <div key={po.id} className="bg-white rounded-2xl border border-slate-200 shadow-2xs overflow-hidden">
                          <button
                            type="button"
                            onClick={() => setOpenMyPreOrderId(isOpen ? null : po.id)}
                            className="w-full p-3.5 text-left flex items-start justify-between gap-3 cursor-pointer"
                          >
                            <div className="min-w-0 space-y-1">
                              <span className="block text-base font-bold text-slate-900 leading-snug break-words">{po.customer?.name || 'Shop'}</span>
                              <span className="block text-xs text-slate-500">
                                {fmtDate(po.createdAt)} • {po.items.length} item{po.items.length === 1 ? '' : 's'} ({units} units)
                              </span>
                              <span className={`inline-block text-xs font-bold px-2 py-0.5 rounded-lg border ${look.cls}`}>
                                {look.label}{po.status === 'FULFILLED' && po.fulfilledAt ? ` • ${fmtDate(po.fulfilledAt)}` : ''}
                              </span>
                            </div>
                            <div className="shrink-0 text-right space-y-1">
                              <span className="block text-sm font-bold text-slate-900">{formatMoney(po.totalEstimatedValue || 0)}</span>
                              {isOpen ? <ChevronUp className="w-4 h-4 text-slate-400 ml-auto" /> : <ChevronDown className="w-4 h-4 text-slate-400 ml-auto" />}
                            </div>
                          </button>
                          {isOpen && (
                            <div className="px-3.5 pb-3.5 space-y-2.5 border-t border-slate-100 pt-2.5">
                              <div className="flex items-center justify-between text-xs text-slate-500">
                                <span className="font-mono">{po.preOrderNumber}</span>
                                {po.lorry?.vehicleNumber && <span>Lorry {po.lorry.vehicleNumber}</span>}
                              </div>
                              <div className="divide-y divide-slate-100">
                                {po.items.map(item => (
                                  <div key={item.id} className="py-1.5 flex items-center justify-between gap-2 text-sm">
                                    <span className="min-w-0 text-slate-800 font-semibold break-words">{item.product?.name}</span>
                                    <span className="shrink-0 text-xs font-bold text-slate-700 text-right">
                                      {po.status === 'FULFILLED' && item.deliveredQty != null && item.deliveredQty !== item.quantity
                                        ? <>Wanted {item.quantity} • Got {item.deliveredQty}</>
                                        : <>× {item.quantity}</>}
                                    </span>
                                  </div>
                                ))}
                              </div>
                              {po.notes && <p className="text-xs text-slate-600 bg-slate-50 rounded-lg p-2">Note: {po.notes}</p>}
                              {po.status !== 'CANCELLED' && po.status !== 'FULFILLED' && customers.some(c => c.id === po.customerId) && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setSelectedCustomerId(po.customerId);
                                    setCurrentStep(1);
                                    setShowMyPreOrders(false);
                                  }}
                                  className="w-full py-2.5 rounded-xl bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 text-indigo-700 text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer"
                                >
                                  <Store className="w-4 h-4" /> Open this shop
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </>
                )}
              </div>
            </div>
          </div>
        );
      })()}

      {showSkippedModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl w-full max-w-lg shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[85vh] animate-in fade-in zoom-in-95">
            {/* Modal Header */}
            <div className="p-4 border-b border-slate-200 flex items-center justify-between bg-slate-50/80">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-blue-600 text-white flex items-center justify-center shadow-xs">
                  <Compass className="w-5 h-5" />
                </div>
                <div>
                  <h2 className="text-sm font-bold text-slate-900">Delivery Route & Visit Audit</h2>
                  <p className="text-xs text-slate-500 font-medium">
                    {routeStatus?.route?.name || selectedLorry?.vehicleNumber || 'Assigned Delivery Territory'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowSkippedModal(false)}
                className="w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-600 flex items-center justify-center text-xs font-bold transition cursor-pointer"
              >
                ✕
              </button>
            </div>

            {/* Metrics Ribbon */}
            <div className="grid grid-cols-3 gap-2 p-3 bg-slate-50 border-b border-slate-200/80 text-center">
              <div className="bg-white p-2.5 rounded-xl border border-slate-200 shadow-2xs">
                <span className="block text-xs font-bold text-slate-500 uppercase tracking-wider">Scheduled</span>
                <span className="text-lg font-black text-slate-800 font-mono">
                  {routeStatus?.totalCustomers ?? routeOptimization?.totalCount ?? 0}
                </span>
              </div>
              <div className="bg-white p-2.5 rounded-xl border border-emerald-200 bg-emerald-50/30 shadow-2xs">
                <span className="block text-xs font-bold text-emerald-700 uppercase tracking-wider">Visited</span>
                <span className="text-lg font-black text-emerald-600 font-mono">
                  {routeStatus?.visitedCount ?? routeOptimization?.visitedCount ?? 0}
                </span>
              </div>
              <div className="bg-white p-2.5 rounded-xl border border-amber-200 bg-amber-50/30 shadow-2xs">
                <span className="block text-xs font-bold text-amber-700 uppercase tracking-wider">Remaining</span>
                <span className="text-lg font-black text-amber-600 font-mono">
                  {routeStatus?.unvisitedCount ?? ((routeOptimization?.totalCount || 0) - (routeOptimization?.visitedCount || 0))}
                </span>
              </div>
            </div>

            {/* Skipped / Incomplete Warning */}
            {(routeStatus?.unvisitedCount ?? 0) > 0 && (
              <div className="mx-3 mt-3 p-3 bg-amber-50 border border-amber-200 rounded-xl flex items-start gap-2.5 text-amber-900 text-xs">
                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                <div>
                  <p className="font-bold">Driver Accountability Warning</p>
                  <p className="text-xs text-amber-700 mt-0.5">
                    {routeStatus?.unvisitedCount} scheduled shops on today's delivery run have not been verified with GPS geofence check-in or bill issuance yet.
                  </p>
                </div>
              </div>
            )}

            {/* Shops List */}
            <div className="p-3 overflow-y-auto space-y-2 flex-1">
              <p className="text-xs font-bold text-slate-700 px-1">
                Remaining Stores ({routeStatus?.unvisitedCustomers.length || 0})
              </p>

              {(!routeStatus?.unvisitedCustomers || routeStatus.unvisitedCustomers.length === 0) ? (
                <div className="p-6 text-center bg-emerald-50/50 border border-emerald-200 rounded-xl">
                  <CheckCircle2 className="w-8 h-8 text-emerald-600 mx-auto mb-1.5" />
                  <p className="text-xs font-bold text-emerald-900">All Scheduled Stores Visited!</p>
                  <p className="text-xs text-emerald-700 mt-0.5">Great job! 100% route completion verified.</p>
                </div>
              ) : (
                routeStatus.unvisitedCustomers.map(cust => (
                  <div
                    key={cust.id}
                    className="p-3 bg-white border border-slate-200 rounded-xl flex items-center justify-between gap-2.5 shadow-2xs hover:border-slate-300 transition"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="font-bold text-xs text-slate-900 truncate">{cust.name}</span>
                        <span className="text-xs font-bold text-amber-700 bg-amber-100 px-1.5 py-0.2 rounded-full">
                          Pending
                        </span>
                      </div>
                      <p className="text-xs text-slate-500 truncate mt-0.5">
                        {cust.deliveryAddress || cust.city || cust.phone || 'Angoda'}
                      </p>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {cust.latitude != null && cust.longitude != null && (
                        <button
                          type="button"
                          onClick={() => {
                            setShowSkippedModal(false);
                            handleNavigateToCustomer(cust as any);
                          }}
                          className="px-2.5 py-1.5 rounded-lg bg-blue-50 hover:bg-blue-100 text-blue-700 font-bold text-xs flex items-center gap-1 transition cursor-pointer"
                        >
                          <Navigation className="w-3 h-3" />
                          <span>Navigate</span>
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => {
                          setSelectedCustomerId(cust.id);
                          setShowSkippedModal(false);
                          setCurrentStep(2);
                        }}
                        className="px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs flex items-center gap-1 transition cursor-pointer"
                      >
                        <Receipt className="w-3 h-3" />
                        <span>Bill Shop</span>
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Footer */}
            <div className="p-3 border-t border-slate-200 bg-slate-50 shrink-0">
              <button
                type="button"
                onClick={() => setShowSkippedModal(false)}
                className="w-full py-2.5 bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs rounded-xl transition cursor-pointer shadow-xs"
              >
                Close Audit
              </button>
            </div>
          </div>
        </div>
      )}

      {/* REP'S BILLS SUMMARY PRINT MODAL (80mm Thermal & Bluetooth) */}
      <RepBillsSummaryModal
        isOpen={showSummaryBillModal}
        onClose={() => setShowSummaryBillModal(false)}
        allBills={finishedBills}
        filteredBills={filteredFinishedBills}
        activeFilter={billsFilter}
        dateRangeLabel={billsDateRangeLabel}
        lorry={selectedLorry}
        user={user}
      />

      {/* CAMERA BARCODE & QR CODE SCANNER MODAL */}
      <BarcodeScannerModal
        isOpen={showBarcodeScanner}
        onClose={() => setShowBarcodeScanner(false)}
        onScan={handleBarcodeScanned}
        title="Mobile Barcode Scanner"
        subtitle="Aim camera at product barcode or QR code"
      />

      {/* HARD CREDIT STOP ADMIN PASSCODE MODAL */}
      <AdminPasscodeModal
        isOpen={showAdminPasscodeModal}
        customer={selectedCustomer}
        onClose={() => setShowAdminPasscodeModal(false)}
        onAuthorize={(pin, authName) => {
          setAdminOverridePasscode(pin);
          setAuthorizedByName(authName);
          setShowAdminPasscodeModal(false);
        }}
        onSwitchToCash={() => {
          setPaymentMethod('CASH');
          setShowAdminPasscodeModal(false);
        }}
        onSwitchToCheque={() => {
          setPaymentMethod('CHEQUE');
          setShowAdminPasscodeModal(false);
        }}
      />

      {/* APPLE iOS STYLE SHIFT HUB BOTTOM SHEET / MODAL */}
      {showShiftHubModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4">
          <div className="bg-white rounded-t-3xl sm:rounded-2xl w-full max-w-md shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[90vh] animate-in slide-in-from-bottom sm:zoom-in-95 duration-200">
            {/* iOS Pull indicator handle (mobile) */}
            <div className="pt-2.5 pb-1 flex justify-center sm:hidden">
              <div className="w-12 h-1.5 bg-slate-300 rounded-full" />
            </div>

            {/* Header */}
            <div className="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-2xl bg-gradient-to-tr from-slate-900 to-slate-700 text-white flex items-center justify-center shadow-xs">
                  <Truck className="w-5 h-5 text-white" />
                </div>
                <div>
                  <h2 className="text-base font-bold text-slate-900 leading-tight">Menu</h2>
                  <p className="text-xs text-slate-500 font-medium mt-0.5">
                    {selectedLorry?.vehicleNumber || 'Route Lorry'} {selectedLorry?.route ? `• ${selectedLorry.route.name}` : ''}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowShiftHubModal(false)}
                className="w-10 h-10 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-600 hover:text-slate-800 flex items-center justify-center text-base font-bold transition cursor-pointer"
                aria-label="Close menu"
              >
                ✕
              </button>
            </div>

            {/* Hub Content */}
            <div className="p-4 space-y-3.5 overflow-y-auto">
              {/* GPS Live Telemetry Card */}
              {user?.role === 'REP' && (
                <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200/90 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0 bg-emerald-100 text-emerald-600">
                      <Radio className="w-5 h-5 animate-pulse" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-bold text-slate-800">My location (GPS)</span>
                        <span className="inline-block w-2 h-2 rounded-full bg-emerald-500 animate-ping" />
                      </div>
                      <p className="text-xs text-slate-600 mt-0.5">
                        The office can see where you are
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      verifyAndEnableGps(true);
                      setShowShiftHubModal(false);
                    }}
                    className="px-3 py-1.5 rounded-xl text-xs font-bold transition cursor-pointer shrink-0 border bg-white hover:bg-emerald-50 text-emerald-700 border-emerald-300 shadow-2xs"
                  >
                    Fix location
                  </button>
                </div>
              )}

              {/* Quick Actions 2x2 Grid (Ultra-clean mobile tools moved from top navbar) */}
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setShowShiftHubModal(false);
                    setShowStockPage(true);
                  }}
                  className="p-3 rounded-2xl bg-white border border-slate-200 hover:border-blue-400 hover:bg-blue-50/30 transition flex items-center gap-2.5 text-left shadow-2xs cursor-pointer"
                >
                  <div className="w-8 h-8 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center shrink-0">
                    <Boxes className="w-4 h-4" />
                  </div>
                  <div className="min-w-0">
                    <span className="text-xs font-bold text-slate-800 block truncate">Lorry Stock</span>
                    <span className="text-xs text-slate-500">{lorryProducts.length} products</span>
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setShowShiftHubModal(false);
                    setBillsViewMode('ITEMS');
                    loadFinishedBills();
                    setShowFinishedBillsModal(true);
                  }}
                  className="p-3 rounded-2xl bg-white border border-slate-200 hover:border-emerald-400 hover:bg-emerald-50/30 transition flex items-center gap-2.5 text-left shadow-2xs cursor-pointer"
                >
                  <div className="w-8 h-8 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center shrink-0">
                    <BarChart3 className="w-4 h-4" />
                  </div>
                  <div className="min-w-0">
                    <span className="text-xs font-bold text-slate-800 block truncate">Item Sales</span>
                    <span className="text-xs text-slate-500">{itemWiseSalesData.items.length} sold today</span>
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setShowShiftHubModal(false);
                    setShowBarcodeScanner(true);
                  }}
                  className="p-3 rounded-2xl bg-white border border-slate-200 hover:border-slate-400 hover:bg-slate-50 transition flex items-center gap-2.5 text-left shadow-2xs cursor-pointer"
                >
                  <div className="w-8 h-8 rounded-xl bg-slate-100 text-slate-700 flex items-center justify-center shrink-0">
                    <Camera className="w-4 h-4" />
                  </div>
                  <div className="min-w-0">
                    <span className="text-xs font-bold text-slate-800 block truncate">Scan Barcode</span>
                    <span className="text-xs text-slate-500">Camera</span>
                  </div>
                </button>

                <button
                  type="button"
                  disabled={isRefreshingApp}
                  onClick={() => {
                    setShowShiftHubModal(false);
                    handleRefreshApp();
                  }}
                  className="p-3 rounded-2xl bg-white border border-slate-200 hover:border-blue-400 hover:bg-blue-50/30 transition flex items-center gap-2.5 text-left shadow-2xs cursor-pointer disabled:opacity-60"
                >
                  <div className="w-8 h-8 rounded-xl bg-slate-100 text-slate-700 flex items-center justify-center shrink-0">
                    <RefreshCw className={`w-4 h-4 ${isRefreshingApp ? 'animate-spin text-blue-600' : ''}`} />
                  </div>
                  <div className="min-w-0">
                    <span className="text-xs font-bold text-slate-800 block truncate">Refresh App</span>
                    <span className="text-xs text-slate-500">Reload stock</span>
                  </div>
                </button>
              </div>

              {/* Navigation & Operational Hub Action List */}
              <div className="space-y-2">

                {/* 0a. My pre-orders */}
                <button
                  type="button"
                  onClick={() => {
                    setShowShiftHubModal(false);
                    setMyPreOrdersSearch('');
                    setOpenMyPreOrderId(null);
                    setShowMyPreOrders(true);
                    loadMyPreOrders();
                  }}
                  className="w-full p-3.5 rounded-2xl bg-indigo-50/60 border border-indigo-200 hover:border-indigo-400 hover:bg-indigo-50 transition flex items-center justify-between text-left group shadow-2xs cursor-pointer"
                >
                  <div className="flex items-center gap-3">
                    <div className="w-9 h-9 rounded-xl bg-indigo-100 text-indigo-600 flex items-center justify-center shrink-0 group-hover:scale-105 transition">
                      <ClipboardList className="w-5 h-5" />
                    </div>
                    <div>
                      <span className="text-xs font-bold text-slate-800">My pre-orders</span>
                      <p className="text-xs text-slate-500 mt-0.5">
                        See the pre-orders you took and if they are delivered
                      </p>
                    </div>
                  </div>
                  <ChevronRight className="w-4 h-4 text-slate-500 group-hover:text-indigo-600 transition" />
                </button>

                {/* 0b. Exchange Stock with Another Lorry */}
                <button
                  type="button"
                  onClick={() => {
                    setShowExchangeModal(true);
                    setShowShiftHubModal(false);
                  }}
                  className="w-full p-3.5 rounded-2xl bg-white border border-slate-200 hover:border-purple-400 hover:bg-purple-50/30 transition flex items-center justify-between text-left group shadow-2xs cursor-pointer"
                >
                  <div className="flex items-center gap-3">
                    <div className="w-9 h-9 rounded-xl bg-purple-100 text-purple-600 flex items-center justify-center shrink-0 group-hover:scale-105 transition">
                      <ArrowLeftRight className="w-5 h-5" />
                    </div>
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-bold text-slate-800">Swap stock with another lorry</span>
                      </div>
                      <p className="text-xs text-slate-500 mt-0.5">
                        Give or take items when a lorry runs short
                      </p>
                    </div>
                  </div>
                  <ChevronRight className="w-4 h-4 text-slate-500 group-hover:text-purple-600 transition" />
                </button>

                {/* 0c. Cloud Sync & Offline Bills */}
                <button
                  type="button"
                  onClick={() => {
                    handleSyncPending();
                    setShowShiftHubModal(false);
                  }}
                  className="w-full p-3.5 rounded-2xl bg-white border border-slate-200 hover:border-amber-400 hover:bg-amber-50/30 transition flex items-center justify-between text-left group shadow-2xs cursor-pointer"
                >
                  <div className="flex items-center gap-3">
                    <div className="w-9 h-9 rounded-xl bg-amber-100 text-amber-600 flex items-center justify-center shrink-0 group-hover:scale-105 transition">
                      <RefreshCw className={`w-5 h-5 ${isSyncing ? 'animate-spin' : ''}`} />
                    </div>
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-bold text-slate-800">Send saved bills</span>
                        <span className={`text-xs font-bold px-1.5 py-0.5 rounded-md ${pendingBillsCount > 0 ? 'bg-amber-100 text-amber-800' : 'bg-emerald-100 text-emerald-700'}`}>
                          {pendingBillsCount > 0 ? `${pendingBillsCount} waiting` : 'All sent'}
                        </span>
                      </div>
                      <p className="text-xs text-slate-500 mt-0.5">
                        {isOnline ? 'Bills go to the office by themselves. Tap to send now.' : 'No internet. Bills are kept on this phone until it comes back.'}
                      </p>
                    </div>
                  </div>
                  <ChevronRight className="w-4 h-4 text-slate-500 group-hover:text-amber-600 transition" />
                </button>

                {/* 1. Route Stops & Geofenced Sequence */}
                <button
                  type="button"
                  onClick={() => {
                    loadOptimizedRoute();
                    setShowSkippedModal(true);
                    setShowShiftHubModal(false);
                  }}
                  className="w-full p-3.5 rounded-2xl bg-white border border-slate-200 hover:border-blue-400 hover:bg-blue-50/30 transition flex items-center justify-between text-left group shadow-2xs cursor-pointer"
                >
                  <div className="flex items-center gap-3">
                    <div className="w-9 h-9 rounded-xl bg-blue-100 text-blue-600 flex items-center justify-center shrink-0 group-hover:scale-105 transition">
                      <Milestone className="w-5 h-5" />
                    </div>
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-bold text-slate-800">Shop visit order</span>
                        {routeStatus && (
                          <span className="text-xs font-bold px-1.5 py-0.5 rounded-md bg-blue-100 text-blue-700">
                            {routeStatus.visitedCount} of {routeStatus.totalCustomers} visited
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-slate-500 mt-0.5">
                        Which shops are next and which you missed
                      </p>
                    </div>
                  </div>
                  <ChevronRight className="w-4 h-4 text-slate-500 group-hover:text-blue-600 transition" />
                </button>

                {/* 2. Rep Sales Targets & Progress */}
                <button
                  type="button"
                  onClick={() => {
                    loadTargets();
                    setShowTargetModal(true);
                    setShowShiftHubModal(false);
                  }}
                  className="w-full p-3.5 rounded-2xl bg-white border border-slate-200 hover:border-purple-400 hover:bg-purple-50/30 transition flex items-center justify-between text-left group shadow-2xs cursor-pointer"
                >
                  <div className="flex items-center gap-3">
                    <div className="w-9 h-9 rounded-xl bg-purple-100 text-purple-600 flex items-center justify-center shrink-0 group-hover:scale-105 transition">
                      <Target className="w-5 h-5" />
                    </div>
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-bold text-slate-800">My sales target</span>
                        {targetProgress && (
                          <span className="text-xs font-bold px-1.5 py-0.5 rounded-md bg-purple-100 text-purple-700">
                            {Math.round(targetProgress.dailyPercentage)}% done today
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-slate-500 mt-0.5">
                        Today's and this month's target
                      </p>
                    </div>
                  </div>
                  <ChevronRight className="w-4 h-4 text-slate-500 group-hover:text-purple-600 transition" />
                </button>

                {/* 2. Rep Sales Targets & Progress */}

                {/* 3. Invoices & Daily Sales Ledger */}
                <button
                  type="button"
                  onClick={() => {
                    setBillsViewMode('BILLS');
                    loadFinishedBills();
                    setShowFinishedBillsModal(true);
                    setShowShiftHubModal(false);
                  }}
                  className="w-full p-3.5 rounded-2xl bg-white border border-slate-200 hover:border-emerald-400 hover:bg-emerald-50/30 transition flex items-center justify-between text-left group shadow-2xs cursor-pointer"
                >
                  <div className="flex items-center gap-3">
                    <div className="w-9 h-9 rounded-xl bg-emerald-100 text-emerald-600 flex items-center justify-center shrink-0 group-hover:scale-105 transition">
                      <Receipt className="w-5 h-5" />
                    </div>
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-bold text-slate-800">Today's bills</span>
                        <span className="text-xs font-bold px-1.5 py-0.5 rounded-md bg-emerald-100 text-emerald-700">
                          {finishedBills.length} Bill{finishedBills.length === 1 ? '' : 's'}
                        </span>
                      </div>
                      <p className="text-xs text-slate-500 mt-0.5">
                        See or reprint bills, and your cash total
                      </p>
                    </div>
                  </div>
                  <ChevronRight className="w-4 h-4 text-slate-500 group-hover:text-emerald-600 transition" />
                </button>

                {/* 4. Direct Outstanding Collection (Cash / Cheque) */}
                <button
                  type="button"
                  onClick={() => {
                    setShowShiftHubModal(false);
                    setShowDirectCollectionModal(true);
                  }}
                  className="w-full p-3.5 rounded-2xl bg-white border border-slate-200 hover:border-emerald-400 hover:bg-emerald-50/30 transition flex items-center justify-between text-left group shadow-2xs cursor-pointer"
                >
                  <div className="flex items-center gap-3">
                    <div className="w-9 h-9 rounded-xl bg-emerald-100 text-emerald-700 flex items-center justify-center shrink-0 group-hover:scale-105 transition">
                      <Wallet className="w-5 h-5" />
                    </div>
                    <div>
                      <span className="text-xs font-bold text-slate-800">Take a payment (old dues)</span>
                      <p className="text-xs text-slate-500 mt-0.5">
                        Cash or cheque for money a shop owes
                      </p>
                    </div>
                  </div>
                  <ChevronRight className="w-4 h-4 text-slate-500 group-hover:text-emerald-600 transition" />
                </button>

                {/* 5. Direct Returns Collection (Damage / Resale) */}
                <button
                  type="button"
                  onClick={() => {
                    setShowShiftHubModal(false);
                    setShowDirectReturnsModal(true);
                  }}
                  className="w-full p-3.5 rounded-2xl bg-white border border-slate-200 hover:border-amber-400 hover:bg-amber-50/30 transition flex items-center justify-between text-left group shadow-2xs cursor-pointer"
                >
                  <div className="flex items-center gap-3">
                    <div className="w-9 h-9 rounded-xl bg-amber-100 text-amber-700 flex items-center justify-center shrink-0 group-hover:scale-105 transition">
                      <RotateCcw className="w-5 h-5" />
                    </div>
                    <div>
                      <span className="text-xs font-bold text-slate-800">Take back goods (returns)</span>
                      <p className="text-xs text-slate-500 mt-0.5">
                        Damaged or expired goods from a shop
                      </p>
                    </div>
                  </div>
                  <ChevronRight className="w-4 h-4 text-slate-500 group-hover:text-amber-600 transition" />
                </button>

                {/* 6. Display & Text Size Settings */}
                <button
                  type="button"
                  onClick={() => {
                    setShowShiftHubModal(false);
                    setShowFontSizeModal(true);
                  }}
                  className="w-full p-3.5 rounded-2xl bg-white border border-slate-200 hover:border-blue-400 hover:bg-blue-50/30 transition flex items-center justify-between text-left group shadow-2xs cursor-pointer"
                >
                  <div className="flex items-center gap-3">
                    <div className="w-9 h-9 rounded-xl bg-blue-100 text-[#0C3B9B] flex items-center justify-center shrink-0 group-hover:scale-105 transition">
                      <Type className="w-5 h-5" />
                    </div>
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-bold text-slate-800">Text size</span>
                        <span className="text-xs font-bold px-1.5 py-0.5 rounded-md bg-blue-50 text-[#0C3B9B] border border-blue-200 font-mono">
                          {fontPreset.percentage}% • {fontPreset.label}
                        </span>
                      </div>
                      <p className="text-xs text-slate-500 mt-0.5">
                        Make the writing bigger or smaller
                      </p>
                    </div>
                  </div>
                  <ChevronRight className="w-4 h-4 text-slate-500 group-hover:text-blue-600 transition" />
                </button>

              </div>

              {/* Restore Route Guidance Cards (visible if tiles were dismissed via X) */}
              {(isNextStopDismissed || isRouteStripDismissed) && (
                <button
                  type="button"
                  onClick={() => {
                    handleRestoreRouteTiles();
                    setShowShiftHubModal(false);
                  }}
                  className="w-full p-3 rounded-2xl bg-blue-50 border border-blue-200/90 hover:bg-blue-100 transition flex items-center justify-between text-left shadow-2xs cursor-pointer"
                >
                  <div className="flex items-center gap-2.5">
                    <Sparkles className="w-4 h-4 text-blue-600" />
                    <div>
                      <span className="text-xs font-bold text-blue-950 block">
                        Restore Route Guidance Tiles
                      </span>
                      <span className="text-xs text-blue-700">
                        Unhide Next Stop and Route summary cards on Step 1
                      </span>
                    </div>
                  </div>
                  <span className="text-xs font-bold px-2 py-0.5 rounded-md bg-blue-200 text-blue-900 shrink-0">
                    Unhide
                  </span>
                </button>
              )}

              {/* End Shift & Logout */}
              {onLogout && (
                <div className="pt-2">
                  <button
                    type="button"
                    onClick={() => {
                      setShowShiftHubModal(false);
                      handleLogoutRep();
                    }}
                    className="w-full py-2.5 px-4 rounded-xl bg-rose-50 hover:bg-rose-100 active:scale-98 text-rose-700 font-bold text-xs flex items-center justify-center gap-2 border border-rose-200 transition cursor-pointer"
                  >
                    <LogOut className="w-4 h-4 text-rose-600" />
                    <span>End Shift & Sign Out</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* DIRECT OUTSTANDING COLLECTION MODAL */}
      <RepDirectCollectionModal
        isOpen={showDirectCollectionModal}
        onClose={() => setShowDirectCollectionModal(false)}
        customer={selectedCustomer}
        customers={customers}
        onSelectCustomer={(c) => setSelectedCustomerId(c.id)}
        lorry={selectedLorry || null}
        user={user}
        onPaymentSuccess={(payment) => {
          setActiveReceiptPayment(payment);
          setPendingBillsCount(OfflineSyncService.getPendingCount());
          // Deduct collected amount from local customer balance immediately (works offline too)
          setCustomers(prev => {
            const updated = prev.map(c =>
              c.id === payment.customerId
                ? { ...c, outstandingBalance: Math.max(0, (c.outstandingBalance || 0) - payment.amount) }
                : c
            );
            OfflineSyncService.cacheRepData({
              customers: updated,
              products,
              lorries,
              lorryStockMap
            });
            return updated;
          });
          if (navigator.onLine) {
            loadData();
          }
        }}
      />

      {/* DIRECT RETURNS COLLECTION MODAL */}
      <RepDirectReturnsModal
        isOpen={showDirectReturnsModal}
        onClose={() => setShowDirectReturnsModal(false)}
        customer={selectedCustomer}
        customers={customers}
        onSelectCustomer={(c) => setSelectedCustomerId(c.id)}
        products={products}
        lorry={selectedLorry || null}
        user={user}
        onReturnSuccess={(order) => {
          if (onViewInvoice) {
            onViewInvoice(order);
          }
          // Immediately deduct any replacement items from local lorry stock in memory (zero UI delay)
          if (selectedLorryId && Array.isArray(order.items) && order.items.length > 0) {
            setLorries(prev => prev.map(l => {
              if (l.id === selectedLorryId && Array.isArray(l.lorryStocks)) {
                return {
                  ...l,
                  lorryStocks: l.lorryStocks.map(ls => {
                    const swappedItem = order.items.find((oi: any) => oi.productId === ls.productId);
                    if (swappedItem) {
                      return {
                        ...ls,
                        quantity: Math.max(0, ls.quantity - swappedItem.quantity)
                      };
                    }
                    return ls;
                  })
                };
              }
              return l;
            }));
          }
          loadData();
          LorryService.getAll().then(updated => {
            if (Array.isArray(updated) && updated.length > 0) setLorries(updated);
          }).catch(() => {});
        }}
      />

      {/* DISPLAY & TEXT SIZE SETTINGS MODAL */}
      <FontSizeModal
        isOpen={showFontSizeModal}
        onClose={() => setShowFontSizeModal(false)}
      />

      {/* CUSTOMER PAYMENT RECEIPT MODAL */}
      {activeReceiptPayment && (
        <CustomerReceiptModal
          isOpen={!!activeReceiptPayment}
          payment={activeReceiptPayment}
          customer={activeReceiptPayment.customer || selectedCustomer}
          onClose={() => setActiveReceiptPayment(null)}
        />
      )}

      {/* ======================================================== */}
      {/* ULTRA-CLEAN FULL PAGE: AVAILABLE STOCK TO BILL */}
      {/* ======================================================== */}
      {showStockPage && (
        <div className="fixed inset-0 z-50 bg-[#F1F3F6] flex flex-col overflow-hidden animate-in fade-in duration-150">
          {/* Toast Notification */}
          {stockPageToast && (
            <div className="fixed top-4 left-1/2 -translate-x-1/2 z-50 px-4 py-2 bg-slate-900 text-white rounded-xl shadow-lg text-xs font-semibold flex items-center gap-2 animate-in fade-in slide-in-from-top-2">
              <span>{stockPageToast}</span>
            </div>
          )}

          {/* Sticky Header Bar */}
          <header className="bg-white border-b border-slate-200 px-4 py-3 shrink-0 flex items-center justify-between gap-3 shadow-2xs">
            <div className="flex items-center gap-2.5 min-w-0">
              <button
                type="button"
                onClick={() => setShowStockPage(false)}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold transition cursor-pointer border border-slate-200"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>Back</span>
              </button>

              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <h1 className="text-sm sm:text-base font-extrabold text-slate-900 tracking-tight leading-tight truncate">
                    Available Stock to Bill
                  </h1>
                  <span className="text-xs font-mono font-bold px-2 py-0.5 rounded-md bg-blue-50 text-blue-700 border border-blue-200 shrink-0">
                    {selectedLorry?.vehicleNumber || 'Route Lorry'}
                  </span>
                </div>
                <p className="text-xs text-slate-500 font-medium truncate">
                  {selectedLorry?.route ? `${selectedLorry.route.name} • ` : ''}Driver: {selectedLorry?.driverName || 'Assigned Driver'}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={handleRefreshStock}
                disabled={isRefreshingStock}
                className="p-2 rounded-xl bg-slate-100 hover:bg-slate-200 active:scale-95 text-slate-700 transition cursor-pointer border border-slate-200"
                title="Refresh Live Floating Stock"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isRefreshingStock ? 'animate-spin text-blue-600' : ''}`} />
              </button>

              <button
                type="button"
                onClick={() => setShowExchangeModal(true)}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-purple-50 hover:bg-purple-100 active:scale-95 text-purple-700 text-xs font-bold transition cursor-pointer border border-purple-200"
                title="Exchange or transfer stock with another lorry"
              >
                <ArrowLeftRight className="w-3.5 h-3.5 text-purple-600" />
                <span>Exchange</span>
              </button>

              <button
                type="button"
                onClick={handlePrintStock}
                className="hidden sm:flex items-center gap-1 px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 active:scale-95 text-slate-700 text-xs font-bold transition cursor-pointer border border-slate-200"
                title="Print Lorry Stock Inventory Sheet"
              >
                <Printer className="w-3.5 h-3.5" />
                <span>Print</span>
              </button>

              <button
                type="button"
                onClick={() => setShowStockPage(false)}
                className="w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-500 hover:text-slate-800 flex items-center justify-center text-sm font-bold transition cursor-pointer"
                aria-label="Close Stock View"
              >
                ✕
              </button>
            </div>
          </header>

          {/* Scrollable Content */}
          <div className="flex-1 overflow-y-auto p-3 sm:p-5 max-w-4xl w-full mx-auto space-y-4">
            {/* 4 KPI Summary Cards */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <div className="bg-white rounded-2xl p-3 border border-slate-200 shadow-2xs">
                <span className="text-xs font-bold uppercase tracking-wider text-slate-500 block mb-0.5">
                  Loaded Items
                </span>
                <div className="flex items-baseline gap-1">
                  <span className="text-xl font-extrabold text-slate-900 tracking-tight">
                    {stockPageStats.itemCount}
                  </span>
                  <span className="text-xs font-bold text-slate-500">SKUs</span>
                </div>
              </div>

              <div className="bg-white rounded-2xl p-3 border border-slate-200 shadow-2xs">
                <span className="text-xs font-bold uppercase tracking-wider text-slate-500 block mb-0.5">
                  Available Paid
                </span>
                <div className="flex items-baseline gap-1">
                  <span className="text-xl font-extrabold text-emerald-600 tracking-tight">
                    {stockPageStats.totalPaidQty}
                  </span>
                  <span className="text-xs font-bold text-emerald-700">Units</span>
                </div>
              </div>

              <div className="bg-white rounded-2xl p-3 border border-slate-200 shadow-2xs">
                <span className="text-xs font-bold uppercase tracking-wider text-slate-500 block mb-0.5">
                  Free Issue Stock
                </span>
                <div className="flex items-baseline gap-1">
                  <span className="text-xl font-extrabold text-blue-600 tracking-tight">
                    {stockPageStats.totalFreeQty}
                  </span>
                  <span className="text-xs font-bold text-blue-700">Free</span>
                </div>
              </div>

              <div className="bg-white rounded-2xl p-3 border border-slate-200 shadow-2xs">
                <span className="text-xs font-bold uppercase tracking-wider text-slate-500 block mb-0.5">
                  Lorry Valuation
                </span>
                <div className="text-base sm:text-lg font-extrabold text-slate-900 tracking-tight truncate">
                  {formatMoney(stockPageStats.totalValuation)}
                </div>
              </div>
            </div>

            {/* Filter & Search Bar */}
            <div className="bg-white rounded-2xl border border-slate-200 p-3 shadow-2xs space-y-2.5">
              <div className="flex flex-col sm:flex-row gap-2">
                {/* Search Box */}
                <div className="relative flex-1">
                  <Search className="w-4 h-4 absolute left-3.5 top-2.5 text-slate-500" />
                  <input
                    type="text"
                    value={stockSearch}
                    onChange={e => setStockSearch(e.target.value)}
                    placeholder="Search by product name, SKU or barcode..."
                    className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-9 pr-8 py-2 text-xs font-semibold text-slate-800 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                  {stockSearch && (
                    <button
                      type="button"
                      onClick={() => setStockSearch('')}
                      className="absolute right-2.5 top-2 text-slate-500 hover:text-slate-600 text-xs font-bold w-4 h-4 flex items-center justify-center cursor-pointer"
                    >
                      ✕
                    </button>
                  )}
                </div>

                {/* Sort Dropdown */}
                <div className="shrink-0 flex items-center gap-1.5">
                  <select
                    value={stockSortFilter}
                    onChange={e => setStockSortFilter(e.target.value as any)}
                    className="bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-xs font-bold text-slate-700 focus:outline-none focus:ring-2 focus:ring-blue-500 cursor-pointer"
                  >
                    <option value="STOCK_DESC">Highest Stock First</option>
                    <option value="STOCK_ASC">Lowest Stock First</option>
                    <option value="PRICE">Price (High to Low)</option>
                    <option value="NAME">Name (A-Z)</option>
                  </select>
                </div>
              </div>

              {/* Brand / Category Chips */}
              {stockCategories.length > 1 && (
                <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 scrollbar-none">
                  <button
                    type="button"
                    onClick={() => setStockCategoryFilter('ALL')}
                    className={`px-3 py-1 rounded-xl text-xs font-bold transition shrink-0 cursor-pointer ${stockCategoryFilter === 'ALL'
                      ? 'bg-slate-900 text-white shadow-2xs'
                      : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                      }`}
                  >
                    All Items ({lorryProducts.length})
                  </button>
                  {stockCategories.map(cat => (
                    <button
                      key={cat.name}
                      type="button"
                      onClick={() => setStockCategoryFilter(cat.name)}
                      className={`px-3 py-1 rounded-xl text-xs font-bold transition shrink-0 cursor-pointer flex items-center gap-1.5 ${stockCategoryFilter.toLowerCase() === cat.name.toLowerCase()
                        ? 'bg-blue-600 text-white shadow-2xs'
                        : 'bg-slate-100 text-slate-600 hover:bg-slate-200'
                        }`}
                    >
                      <span>{cat.name}</span>
                      <span className={`text-xs px-1.5 py-0.2 rounded-full font-mono ${stockCategoryFilter.toLowerCase() === cat.name.toLowerCase()
                        ? 'bg-white/20 text-white'
                        : 'bg-slate-200 text-slate-700'
                        }`}>
                        {cat.count}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Product Stock Cards List */}
            {filteredStockProducts.length === 0 ? (
              <div className="bg-white rounded-2xl border border-dashed border-slate-200 p-8 text-center space-y-2">
                <Boxes className="w-10 h-10 text-slate-300 mx-auto" />
                <h3 className="text-sm font-bold text-slate-800">
                  {stockSearch || stockCategoryFilter !== 'ALL'
                    ? 'No matching products found'
                    : 'No Stock Loaded on This Lorry'}
                </h3>
                <p className="text-xs text-slate-500 max-w-sm mx-auto">
                  {stockSearch || stockCategoryFilter !== 'ALL'
                    ? 'Try adjusting your search query or brand filter.'
                    : 'Use the Morning Lorry Load module to dispatch items to this lorry before billing.'}
                </p>
                {(stockSearch || stockCategoryFilter !== 'ALL') && (
                  <button
                    type="button"
                    onClick={() => {
                      setStockSearch('');
                      setStockCategoryFilter('ALL');
                    }}
                    className="mt-2 px-3 py-1.5 rounded-xl bg-blue-50 text-blue-700 text-xs font-bold hover:bg-blue-100 transition"
                  >
                    Reset Filters
                  </button>
                )}
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {filteredStockProducts.map(product => {
                  const s = lorryStockMap.get(product.id);
                  const paid = s?.stock || 0;
                  const free = s?.freeStock || 0;
                  const hasScheme = (product.freeRatioBuy || 0) > 0 && (product.freeRatioGet || 0) > 0;
                  const isLow = paid > 0 && paid <= (product.minStockAlert || 10);
                  const cartItem = cart.find(c => c.productId === product.id);

                  return (
                    <div
                      key={product.id}
                      className="bg-white rounded-2xl border border-slate-200/90 p-3.5 hover:border-slate-300 transition shadow-2xs flex flex-col justify-between space-y-3"
                    >
                      <div className="space-y-1.5">
                        {/* Top meta tags */}
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-xs font-bold text-slate-500 bg-slate-100 px-2 py-0.5 rounded-md">
                            {product.sku}
                          </span>
                          <span className="text-xs font-bold text-blue-700 bg-blue-50 border border-blue-200/60 px-2 py-0.5 rounded-md">
                            {product.category}
                          </span>
                        </div>

                        {/* Product Title */}
                        <h4 className="text-sm font-bold text-slate-900 leading-snug">
                          {product.name}
                        </h4>

                        {/* Price & Unit & Scheme */}
                        <div className="flex items-center gap-2 flex-wrap text-xs">
                          <span className="font-extrabold text-slate-900">
                            {formatMoney(product.unitPrice)}
                          </span>
                          <span className="text-slate-500 font-medium">/ {product.unit}</span>
                          {hasScheme && (
                            <span className="text-xs font-bold text-purple-700 bg-purple-50 border border-purple-200/80 px-1.5 py-0.2 rounded-md">
                              Buy {product.freeRatioBuy} + {product.freeRatioGet} Free
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Stock Pill & Action Row */}
                      <div className="pt-2 border-t border-slate-100 flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <div className={`px-2.5 py-1 rounded-xl text-xs font-extrabold flex items-center gap-1.5 ${isLow
                            ? 'bg-amber-50 text-amber-800 border border-amber-200'
                            : 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                            }`}>
                            <span className={`w-2 h-2 rounded-full ${isLow ? 'bg-amber-500' : 'bg-emerald-500'}`} />
                            <span>{paid} {product.unit}</span>
                          </div>

                          {free > 0 && (
                            <span className="text-xs font-bold text-blue-700 bg-blue-50 border border-blue-200 px-2 py-1 rounded-xl">
                              +{free} Free
                            </span>
                          )}
                        </div>

                        {/* Action: Add to Cart if customer selected, or Select to Bill */}
                        <button
                          type="button"
                          onClick={() => {
                            if (!selectedCustomerId) {
                              setStockPageToast('⚠️ Please select a customer first before adding items to cart');
                              setTimeout(() => setStockPageToast(null), 3000);
                              return;
                            }
                            addToCart(product, 1);
                            setStockPageToast(`✓ Added 1x "${product.name}" to cart`);
                            setTimeout(() => setStockPageToast(null), 2500);
                          }}
                          className={`px-3 py-1.5 rounded-xl text-xs font-bold transition flex items-center gap-1 active:scale-95 cursor-pointer shadow-2xs ${!selectedCustomerId
                            ? 'bg-slate-100 text-slate-500 hover:bg-slate-200 border border-slate-200'
                            : cartItem
                              ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                              : 'bg-blue-600 text-white hover:bg-blue-700'
                            }`}
                        >
                          {!selectedCustomerId ? (
                            <>
                              <Lock className="w-3.5 h-3.5 text-slate-500" />
                              <span>Select Shop First</span>
                            </>
                          ) : (
                            <>
                              <Plus className="w-3.5 h-3.5 stroke-[3]" />
                              <span>{cartItem ? `In Cart (${cartItem.quantity})` : 'Add to Bill'}</span>
                            </>
                          )}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Lorry Stock Exchange Modal */}
      <LorryStockExchangeModal
        isOpen={showExchangeModal}
        onClose={() => setShowExchangeModal(false)}
        defaultFromLorryId={selectedLorryId || initialLorryId || user?.lorryId || ''}
        onSuccess={() => {
          loadData();
          setStockPageToast('✓ Stock successfully transferred/exchanged!');
          setTimeout(() => setStockPageToast(null), 3500);
        }}
      />

      {/* PRE-ORDER REFUSED: SHOP MUST PAY ITS OUTSTANDING FIRST */}
      {preOrderBlock && (
        <div className="fixed inset-0 z-50 bg-slate-900/55 backdrop-blur-xs flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <div className="bg-white rounded-3xl shadow-2xl w-full max-w-sm p-5 space-y-4 animate-scaleUp">
            <div className="flex flex-col items-center text-center gap-2">
              <div className="w-14 h-14 rounded-full bg-rose-100 text-rose-600 flex items-center justify-center">
                <Ban className="w-7 h-7" />
              </div>
              <h3 className="text-lg font-extrabold text-slate-900">Pay the outstanding first</h3>
              <p className="text-sm text-slate-600">No pre-order for this shop until it pays.</p>
            </div>
            <div className="p-3 rounded-2xl bg-rose-50 border border-rose-200 space-y-1.5">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-sm font-bold text-slate-900 truncate">{preOrderBlock.customerName}</span>
                <span className="text-base font-extrabold text-rose-700 shrink-0">Owes {formatMoney(preOrderBlock.owes)}</span>
              </div>
              <p className="text-sm text-rose-900 leading-snug">{preOrderBlock.message}</p>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setPreOrderBlock(null)}
                className="py-3 rounded-xl border border-slate-300 bg-white text-slate-700 text-sm font-bold hover:bg-slate-50 cursor-pointer"
              >
                Close
              </button>
              <button
                type="button"
                onClick={() => { setPreOrderBlock(null); setShowDirectCollectionModal(true); }}
                className="py-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-bold flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Wallet className="w-4 h-4" />
                Take payment
              </button>
            </div>
          </div>
        </div>
      )}

      {/* TAKE PRE-ORDER MODAL (MOBILE REP PORTAL) */}
      {showPreOrderModal && (() => {
        const extractSize = (name: string, sku?: string): string | null => {
          const text = `${name || ''} ${sku || ''}`.toUpperCase();
          const m = text.match(/(\d+(?:\.\d+)?)\s*(ML|L|G|KG)\b/);
          if (!m) return null;
          return `${m[1]}${m[2].toLowerCase()}`;
        };
        const sizeSortValue = (s: string): number => {
          const m = s.match(/^(\d+(?:\.\d+)?)(ml|l|g|kg)$/);
          if (!m) return 999999;
          const n = parseFloat(m[1]);
          if (m[2] === 'l' || m[2] === 'kg') return n * 1000;
          return n;
        };
        const inStockProducts = products.filter(p => (preOrderStockAvail[p.id] || 0) > 0);
        const sizeSource = inStockProducts.length > 0 ? inStockProducts : products;
        const extractedSizes = Array.from(
          new Set(
            sizeSource
              .map(p => extractSize(p.name, p.sku))
              .filter((s): s is string => Boolean(s))
          )
        ).sort((a, b) => sizeSortValue(a) - sizeSortValue(b));
        const availableSizes = extractedSizes.length > 0
          ? extractedSizes
          : ['200ml', '250ml', '400ml', '500ml', '1000ml', '1500ml', '2000ml'];

        return (
        <div className="fixed inset-0 z-50 bg-slate-900/55 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4">
          <div className="bg-white rounded-3xl border border-slate-200 shadow-2xl w-full max-w-md overflow-hidden animate-scaleUp">
            <div className="px-4 py-3.5 border-b border-slate-100 bg-gradient-to-r from-indigo-50/70 via-white to-white flex items-center justify-between">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-8 h-8 rounded-xl bg-indigo-600 text-white flex items-center justify-center shrink-0 shadow-xs">
                  <Clock className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <h3 className="text-sm font-extrabold text-slate-900 truncate">
                    Pre-Order: {selectedCustomer?.name || 'Customer'}
                  </h3>
                  <p className="text-xs text-slate-500 truncate">
                    Book in-stock warehouse items for next route visit.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowPreOrderModal(false)}
                className="text-slate-500 hover:text-slate-700 hover:bg-slate-100 p-1.5 rounded-xl transition cursor-pointer shrink-0"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleCreatePreOrder} className="flex flex-col max-h-[84vh]">
              <div className="p-3.5 space-y-2.5 border-b border-slate-100 bg-white shrink-0">
                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="text-xs font-bold text-slate-500 uppercase tracking-wide block mb-1">Delivery Date</label>
                    <input
                      type="date"
                      value={preOrderDeliveryDate}
                      onChange={e => setPreOrderDeliveryDate(e.target.value)}
                      className="w-full bg-slate-50 border border-slate-200 rounded-xl px-2.5 py-1.5 text-xs font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                    />
                  </div>
                  <div>
                    <label className="text-xs font-bold text-slate-500 uppercase tracking-wide block mb-1">Remarks (Optional)</label>
                    <input
                      type="text"
                      value={preOrderNotes}
                      onChange={e => setPreOrderNotes(e.target.value)}
                      placeholder="e.g. Morning delivery"
                      className="w-full bg-slate-50 border border-slate-200 rounded-xl px-2.5 py-1.5 text-xs text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                    />
                  </div>
                </div>

                {/* Search & Selected Filter */}
                <div className="flex items-center gap-2">
                  <div className="relative flex-1">
                    <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      value={preOrderSearch}
                      onChange={e => setPreOrderSearch(e.target.value)}
                      placeholder="Search product name or SKU..."
                      className="w-full bg-slate-50 border border-slate-200 rounded-xl pl-8 pr-7 py-2 text-xs font-medium text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                    />
                    {preOrderSearch && (
                      <button
                        type="button"
                        onClick={() => setPreOrderSearch('')}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-700 text-xs font-bold cursor-pointer"
                      >
                        ✕
                      </button>
                    )}
                  </div>
                  {(() => {
                    const selectedCount = Object.values(preOrderQtyMap).filter(q => Number(q) > 0).length;
                    return (
                      <button
                        type="button"
                        onClick={() => setPreOrderSelectedOnly(prev => !prev)}
                        className={`px-3 py-2 rounded-xl text-xs font-bold border transition cursor-pointer shrink-0 ${
                          preOrderSelectedOnly
                            ? 'bg-indigo-600 text-white border-indigo-600 shadow-xs'
                            : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                        }`}
                      >
                        Picked ({selectedCount})
                      </button>
                    );
                  })()}
                </div>

                {/* Size Filter Pills */}
                <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
                  <button
                    type="button"
                    onClick={() => setPreOrderSizeFilter('ALL')}
                    className={`px-2.5 py-1 rounded-lg text-xs font-bold border transition whitespace-nowrap cursor-pointer shrink-0 ${
                      preOrderSizeFilter === 'ALL'
                        ? 'bg-indigo-600 text-white border-indigo-600 shadow-2xs'
                        : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100'
                    }`}
                  >
                    All Sizes
                  </button>
                  {availableSizes.map(size => (
                    <button
                      key={size}
                      type="button"
                      onClick={() => setPreOrderSizeFilter(prev => (prev === size ? 'ALL' : size))}
                      className={`px-2.5 py-1 rounded-lg text-xs font-bold border transition whitespace-nowrap cursor-pointer shrink-0 ${
                        preOrderSizeFilter === size
                          ? 'bg-indigo-600 text-white border-indigo-600 shadow-2xs'
                          : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100'
                      }`}
                    >
                      {size}
                    </button>
                  ))}
                </div>
              </div>

              {/* Scrollable Search & Tap Product List */}
              <div className="p-3 space-y-2 overflow-y-auto flex-1 min-h-0 bg-slate-50/60">
                {preOrderStockLoading ? (
                  <div className="py-10 text-center text-xs text-slate-500">
                    Checking live warehouse stock...
                  </div>
                ) : preOrderStockError ? (
                  <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-xs font-semibold text-rose-800 text-center">
                    {preOrderStockError}
                  </div>
                ) : (() => {
                  const q = preOrderSearch.trim().toLowerCase();
                  const list = inStockProducts
                    .filter(p => {
                      if (preOrderSelectedOnly && !(Number(preOrderQtyMap[p.id]) > 0)) return false;
                      if (preOrderSizeFilter !== 'ALL' && extractSize(p.name, p.sku) !== preOrderSizeFilter) return false;
                      if (!q) return true;
                      return p.name.toLowerCase().includes(q) || (p.sku || '').toLowerCase().includes(q);
                    });

                  if (list.length === 0) {
                    return (
                      <div className="py-10 text-center text-xs text-slate-500">
                        {preOrderSelectedOnly ? 'No items picked yet.' : 'No in-stock products available for pre-order.'}
                      </div>
                    );
                  }

                  return list.slice(0, 80).map(p => {
                    const avail = preOrderStockAvail[p.id] || 0;
                    const rawQty = preOrderQtyMap[p.id];
                    const numQty = Number(rawQty) || 0;
                    const isSelected = numQty > 0;
                    const isOverStock = numQty > avail;

                    return (
                      <div
                        key={p.id}
                        className={`flex items-center justify-between gap-2 p-2.5 rounded-xl border transition ${
                          isOverStock
                            ? 'bg-rose-50/80 border-rose-300'
                            : isSelected
                            ? 'bg-indigo-50/70 border-indigo-300'
                            : 'bg-white border-slate-200/80'
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="font-bold text-xs text-slate-900 truncate">{p.name}</div>
                          <div className="text-xs font-mono text-slate-500">
                            {p.sku} &bull; {formatMoney(p.unitPrice || 0)} &bull;{' '}
                            <span className={isOverStock ? 'text-rose-700 font-bold' : 'text-emerald-700 font-semibold'}>
                              Avail: {avail} {p.unit}
                            </span>
                          </div>
                          {isOverStock ? (
                            <div className="text-xs font-bold text-rose-700 mt-0.5">
                              Exceeds available stock (max {avail} {p.unit})
                            </div>
                          ) : isSelected && (
                            <div className="text-xs font-mono font-bold text-indigo-700 mt-0.5">
                              Amount: {formatMoney(numQty * (p.unitPrice || 0))}
                            </div>
                          )}
                        </div>

                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            onClick={() => {
                              const next = Math.max(0, numQty - 1);
                              setPreOrderQtyMap(prev => {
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
                            min="0"
                            max={avail}
                            placeholder="0"
                            value={rawQty === undefined ? '' : rawQty}
                            onChange={e => {
                              const raw = e.target.value;
                              if (raw === '') {
                                setPreOrderQtyMap(prev => ({ ...prev, [p.id]: '' }));
                                return;
                              }
                              const parsed = parseInt(raw, 10);
                              if (isNaN(parsed)) return;
                              const clamped = Math.max(0, Math.min(avail, parsed));
                              setPreOrderQtyMap(prev => ({ ...prev, [p.id]: clamped }));
                            }}
                            onBlur={() => {
                              if (preOrderQtyMap[p.id] === '' || preOrderQtyMap[p.id] === 0) {
                                setPreOrderQtyMap(prev => {
                                  const copy = { ...prev };
                                  delete copy[p.id];
                                  return copy;
                                });
                              }
                            }}
                            className="w-14 h-7 bg-white border border-slate-200 rounded-lg text-xs font-bold text-center text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                          />
                          <button
                            type="button"
                            onClick={() => {
                              const next = Math.min(avail, numQty + 1);
                              setPreOrderQtyMap(prev => ({ ...prev, [p.id]: next }));
                            }}
                            className="w-7 h-7 rounded-lg bg-indigo-100 hover:bg-indigo-200 text-indigo-800 font-bold text-sm flex items-center justify-center cursor-pointer"
                          >
                            +
                          </button>
                        </div>
                      </div>
                    );
                  });
                })()}
              </div>

              {/* Sticky Bottom Confirm Bar */}
              {(() => {
                const picked = Object.entries(preOrderQtyMap).filter(([, q]) => Number(q) > 0);
                const totalUnits = picked.reduce((s, [, q]) => s + Number(q), 0);
                let grossTotal = 0;
                let itemsAfterDiscount = 0;
                picked.forEach(([pid, q]) => {
                  const qty = Number(q);
                  const prod = products.find(pr => pr.id === pid);
                  const lineGross = qty * (prod?.unitPrice || 0);
                  grossTotal += lineGross;
                  const disc = preOrderItemDiscounts[pid];
                  const dVal = parseFloat(disc?.value || '0') || 0;
                  const dAmt = disc?.mode === 'AMT'
                    ? Math.min(lineGross, Math.max(0, dVal))
                    : (lineGross * Math.min(100, Math.max(0, dVal))) / 100;
                  itemsAfterDiscount += Math.max(0, lineGross - dAmt);
                });
                const bVal = parseFloat(preOrderBillDiscount.value || '0') || 0;
                const bAmt = preOrderBillDiscount.mode === 'AMT'
                  ? Math.min(itemsAfterDiscount, Math.max(0, bVal))
                  : (itemsAfterDiscount * Math.min(100, Math.max(0, bVal))) / 100;
                const totalBillAmount = Math.max(0, itemsAfterDiscount - bAmt);
                const totalDiscountGiven = Math.max(0, grossTotal - totalBillAmount);

                return (
                  <div className="px-4 py-3 border-t border-slate-200/80 bg-white space-y-2.5 shrink-0">
                    {preOrderSubmitError && (
                      <div className="p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-semibold flex items-start justify-between gap-2">
                        <div className="flex items-start gap-1.5 min-w-0">
                          <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                          <span>{preOrderSubmitError}</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => setPreOrderSubmitError(null)}
                          className="text-rose-500 hover:text-rose-700 font-bold shrink-0 cursor-pointer"
                        >
                          ✕
                        </button>
                      </div>
                    )}
                    <div className="flex items-center justify-between gap-2">
                      <div className="text-xs text-slate-500 flex items-center gap-1.5 flex-wrap">
                        <span><strong className="text-slate-900">{picked.length}</strong> items</span>
                        <span>&bull;</span>
                        <span><strong className="text-indigo-700 font-mono">{totalUnits}</strong> units</span>
                        {totalDiscountGiven > 0 && (
                          <span className="text-emerald-700 font-semibold font-mono">
                            (−{formatMoney(totalDiscountGiven)})
                          </span>
                        )}
                      </div>
                      <div className="text-sm font-black font-mono text-slate-900 whitespace-nowrap">
                        Total: {formatMoney(totalBillAmount)}
                      </div>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={picked.length === 0}
                        title={picked.length === 0 ? 'Pick at least 1 item before applying discounts' : undefined}
                        onClick={() => setShowPreOrderDiscountModal(true)}
                        className={`px-3 py-2 text-xs font-bold rounded-xl border transition cursor-pointer disabled:opacity-40 shrink-0 ${
                          totalDiscountGiven > 0
                            ? 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100'
                            : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                        }`}
                      >
                        % Discount
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowPreOrderModal(false)}
                        className="px-3 py-2 text-xs font-semibold text-slate-600 hover:text-slate-800 bg-slate-100 hover:bg-slate-200/70 rounded-xl transition cursor-pointer shrink-0"
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        disabled={submittingPreOrder || picked.length === 0}
                        title={picked.length === 0 ? 'Enter quantity for at least 1 in-stock product' : (submittingPreOrder ? 'Saving pre-order...' : undefined)}
                        className="flex-1 py-2 px-4 bg-indigo-600 hover:bg-indigo-700 active:scale-95 text-white text-xs font-bold rounded-xl shadow-xs transition-all cursor-pointer disabled:opacity-50"
                      >
                        {submittingPreOrder ? 'Saving...' : 'Confirm Pre-Order'}
                      </button>
                    </div>
                  </div>
                );
              })()}
            </form>
          </div>
        </div>
        );
      })()}

      {/* ULTRA-CLEAN PRE-ORDER DISCOUNT POPUP (ITEM-WISE & TOTAL BILL) */}
      {showPreOrderDiscountModal && (
        <div className="fixed inset-0 z-[60] bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl border border-slate-200 shadow-2xl w-full max-w-md overflow-hidden flex flex-col max-h-[85vh]">
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-bold text-slate-900">Pre-Order Discounts</h3>
                <p className="text-xs text-slate-500">Apply item-wise or total bill discounts (% or Rs.)</p>
              </div>
              <button
                type="button"
                onClick={() => setShowPreOrderDiscountModal(false)}
                className="p-1 text-slate-500 hover:text-slate-700 rounded-xl cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4 overflow-y-auto flex-1">
              {/* Total Bill Discount */}
              <div className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200/80 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-800">Total Bill Discount</span>
                  <div className="flex items-center bg-white border border-slate-200 rounded-lg p-0.5 text-xs font-bold">
                    <button
                      type="button"
                      onClick={() => setPreOrderBillDiscount(prev => ({ ...prev, mode: 'PCT' }))}
                      className={`px-2 py-0.5 rounded-md cursor-pointer ${preOrderBillDiscount.mode === 'PCT' ? 'bg-slate-900 text-white' : 'text-slate-500'}`}
                    >
                      %
                    </button>
                    <button
                      type="button"
                      onClick={() => setPreOrderBillDiscount(prev => ({ ...prev, mode: 'AMT' }))}
                      className={`px-2 py-0.5 rounded-md cursor-pointer ${preOrderBillDiscount.mode === 'AMT' ? 'bg-slate-900 text-white' : 'text-slate-500'}`}
                    >
                      Rs.
                    </button>
                  </div>
                </div>
                <input
                  type="number"
                  min="0"
                  step="any"
                  placeholder={preOrderBillDiscount.mode === 'PCT' ? 'Enter % (e.g. 5)' : 'Enter amount (e.g. 500)'}
                  value={preOrderBillDiscount.value}
                  onChange={e => setPreOrderBillDiscount(prev => ({ ...prev, value: e.target.value }))}
                  className="w-full bg-white border border-slate-200 rounded-xl px-3 py-2 text-xs font-mono font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>

              {/* Item-Wise Discounts */}
              <div className="space-y-2">
                <span className="text-xs font-bold text-slate-700 block">Item-Wise Discounts</span>
                <div className="space-y-2">
                  {Object.entries(preOrderQtyMap)
                    .filter(([, q]) => Number(q) > 0)
                    .map(([pid, q]) => {
                      const prod = products.find(pr => pr.id === pid);
                      if (!prod) return null;
                      const qty = Number(q);
                      const gross = qty * (prod.unitPrice || 0);
                      const disc = preOrderItemDiscounts[pid] || { mode: 'PCT', value: '' };
                      const dVal = parseFloat(disc.value || '0') || 0;
                      const dAmt = disc.mode === 'AMT'
                        ? Math.min(gross, Math.max(0, dVal))
                        : (gross * Math.min(100, Math.max(0, dVal))) / 100;
                      const netLine = Math.max(0, gross - dAmt);

                      return (
                        <div key={pid} className="p-3 rounded-2xl border border-slate-200/80 bg-white space-y-2">
                          <div className="flex items-center justify-between gap-2">
                            <div className="min-w-0">
                              <div className="text-xs font-bold text-slate-900 truncate">{prod.name}</div>
                              <div className="text-xs font-mono text-slate-500">
                                {qty} × {formatMoney(prod.unitPrice || 0)} = {formatMoney(gross)}
                              </div>
                            </div>
                            <div className="text-right shrink-0">
                              <div className="text-xs font-mono font-bold text-indigo-700">{formatMoney(netLine)}</div>
                              {dAmt > 0 && (
                                <div className="text-xs font-mono text-emerald-600">−{formatMoney(dAmt)}</div>
                              )}
                            </div>
                          </div>

                          <div className="flex items-center gap-2">
                            <div className="flex items-center bg-slate-100 rounded-lg p-0.5 text-xs font-bold shrink-0">
                              <button
                                type="button"
                                onClick={() => setPreOrderItemDiscounts(prev => ({ ...prev, [pid]: { mode: 'PCT', value: disc.value } }))}
                                className={`px-2 py-1 rounded-md cursor-pointer ${disc.mode === 'PCT' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-500'}`}
                              >
                                %
                              </button>
                              <button
                                type="button"
                                onClick={() => setPreOrderItemDiscounts(prev => ({ ...prev, [pid]: { mode: 'AMT', value: disc.value } }))}
                                className={`px-2 py-1 rounded-md cursor-pointer ${disc.mode === 'AMT' ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-500'}`}
                              >
                                Rs.
                              </button>
                            </div>
                            <input
                              type="number"
                              min="0"
                              step="any"
                              placeholder={disc.mode === 'PCT' ? '0 %' : '0.00'}
                              value={disc.value}
                              onChange={e =>
                                setPreOrderItemDiscounts(prev => ({
                                  ...prev,
                                  [pid]: { mode: disc.mode, value: e.target.value }
                                }))
                              }
                              className="flex-1 bg-slate-50 border border-slate-200 rounded-xl px-3 py-1.5 text-xs font-mono font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                            />
                          </div>
                        </div>
                      );
                    })}
                </div>
              </div>
            </div>

            <div className="p-4 border-t border-slate-100 bg-slate-50/70 flex items-center justify-between">
              <button
                type="button"
                onClick={() => {
                  setPreOrderItemDiscounts({});
                  setPreOrderBillDiscount({ mode: 'PCT', value: '' });
                }}
                className="text-xs font-semibold text-rose-600 hover:text-rose-700 cursor-pointer"
              >
                Clear All
              </button>
              <button
                type="button"
                onClick={() => setShowPreOrderDiscountModal(false)}
                className="px-5 py-2 bg-slate-900 hover:bg-black text-white text-xs font-bold rounded-xl cursor-pointer"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}
      {/* REP SALARY SLIP PREVIEW MODAL */}
      {showSalarySlipModal && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-end sm:items-center justify-center p-0 sm:p-4">
          <div className="bg-white rounded-t-3xl sm:rounded-2xl w-full max-w-lg shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[92vh] animate-in slide-in-from-bottom sm:zoom-in-95 duration-200">
            {/* iOS Handle (Mobile) */}
            <div className="pt-2.5 pb-1 flex justify-center sm:hidden">
              <div className="w-12 h-1.5 bg-slate-300 rounded-full" />
            </div>

            {/* Modal Header */}
            <div className="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between bg-slate-50/50">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-gradient-to-tr from-blue-600 to-indigo-600 text-white flex items-center justify-center shadow-xs">
                  <FileText className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-900 leading-tight">
                    {salarySlipRole === 'DRIVER' ? 'Lorry Driver Salary & Route Pay' : 'My Salary & Route Commission'}
                  </h3>
                  <p className="text-xs text-slate-500 font-medium mt-0.5">
                    {salarySlip ? `${['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'][(salarySlip.period?.month || 1) - 1]} ${salarySlip.period?.year}` : 'Current Month Slip'} &bull; Live Payroll Preview
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                {/* Role Switcher Pill */}
                <div className="inline-flex p-0.5 rounded-xl bg-slate-100 border border-slate-200 text-xs">
                  <button
                    type="button"
                    onClick={() => handleOpenSalarySlip('REP')}
                    className={`px-2.5 py-1 rounded-lg font-bold text-xs transition cursor-pointer ${
                      salarySlipRole === 'REP'
                        ? 'bg-white text-blue-700 shadow-2xs'
                        : 'text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    Rep
                  </button>
                  <button
                    type="button"
                    onClick={() => handleOpenSalarySlip('DRIVER')}
                    className={`px-2.5 py-1 rounded-lg font-bold text-xs transition cursor-pointer ${
                      salarySlipRole === 'DRIVER'
                        ? 'bg-white text-blue-700 shadow-2xs'
                        : 'text-slate-500 hover:text-slate-800'
                    }`}
                  >
                    Driver
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => setShowSalarySlipModal(false)}
                  className="w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-500 hover:text-slate-700 flex items-center justify-center text-sm font-bold transition cursor-pointer"
                >
                  ✕
                </button>
              </div>
            </div>

            {/* Modal Body */}
            <div className="p-4 sm:p-5 overflow-y-auto space-y-4 text-xs">
              {loadingSalarySlip ? (
                <div className="py-12 flex flex-col items-center justify-center text-slate-500 gap-2">
                  <RefreshCw className="w-6 h-6 animate-spin text-blue-600" />
                  <span className="text-xs font-semibold">Calculating live route earnings &amp; attendance...</span>
                </div>
              ) : !salarySlip ? (
                <div className="py-8 text-center text-slate-500">
                  <AlertCircle className="w-8 h-8 text-slate-500 mx-auto mb-2" />
                  <p className="font-semibold">Employee profile not linked</p>
                  <p className="text-xs text-slate-500 mt-1">Please make sure this Rep user is linked to an Employee record in HR.</p>
                </div>
              ) : (
                <>
                  {/* Rep Identity Banner */}
                  <div className="p-3 bg-gradient-to-r from-blue-50/80 to-indigo-50/80 border border-blue-100 rounded-2xl flex items-center justify-between">
                    <div>
                      <p className="font-bold text-slate-900 text-sm">{salarySlip.employee?.fullName || user?.fullName}</p>
                      <p className="text-xs text-slate-500 font-mono mt-0.5">
                        {salarySlip.employee?.employeeNumber || 'REP-EMP'} &bull; {salarySlip.employee?.designation || 'Sales Representative'}
                      </p>
                    </div>
                    {selectedLorry?.vehicleNumber && (
                      <div className="text-right">
                        <span className="text-xs font-bold text-blue-700 uppercase tracking-wider block">Assigned Lorry</span>
                        <span className="font-bold text-slate-800 text-xs font-mono">{selectedLorry.vehicleNumber}</span>
                      </div>
                    )}
                  </div>

                  {/* 3 Metric Mini Cards */}
                  <div className="grid grid-cols-3 gap-2 text-center">
                    <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200/80">
                      <span className="text-xs text-slate-500 font-semibold block uppercase tracking-wider">Days Worked</span>
                      <span className="text-base font-extrabold text-slate-900 font-mono mt-0.5 block">
                        {salarySlip.attendanceMetrics?.workedDays ?? 0}
                        <span className="text-xs text-slate-500 font-normal"> / 26d</span>
                      </span>
                    </div>

                    <div className={`p-2.5 rounded-xl border ${(salarySlip.attendanceMetrics?.absentDays ?? 0) > 0 ? 'bg-rose-50/80 border-rose-200' : 'bg-slate-50 border-slate-200/80'}`}>
                      <span className={`text-xs font-semibold block uppercase tracking-wider ${(salarySlip.attendanceMetrics?.absentDays ?? 0) > 0 ? 'text-rose-700' : 'text-slate-500'}`}>
                        Days Absent
                      </span>
                      <span className={`text-base font-extrabold font-mono mt-0.5 block ${(salarySlip.attendanceMetrics?.absentDays ?? 0) > 0 ? 'text-rose-600' : 'text-slate-900'}`}>
                        {salarySlip.attendanceMetrics?.absentDays ?? 0}
                        <span className="text-xs text-slate-500 font-normal"> d</span>
                      </span>
                    </div>

                    <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200/80">
                      <span className="text-xs text-slate-500 font-semibold block uppercase tracking-wider">
                        {salarySlipRole === 'REP' ? 'Commission' : 'OT Hours'}
                      </span>
                      <span className="text-base font-extrabold text-emerald-600 font-mono mt-0.5 block truncate">
                        {salarySlipRole === 'REP'
                          ? formatMoney(salarySlip.earnings?.salesCommission ?? 0)
                          : `${(salarySlip.attendanceMetrics?.totalOtHours ?? 0).toFixed(1)} hrs`}
                      </span>
                    </div>
                  </div>

                  {/* Route Sales Note */}
                  <div className="p-2.5 rounded-xl bg-emerald-50/70 border border-emerald-200/80 flex items-center justify-between text-xs">
                    <div className="flex items-center gap-1.5 text-emerald-900">
                      <Target className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                      <span>Route Sales Total: <strong>{formatMoney(salarySlip.earnings?.monthlySalesTotal ?? 0)}</strong></span>
                    </div>
                    <span className="px-1.5 py-0.5 rounded-md bg-emerald-200/80 text-emerald-900 font-mono font-bold text-xs">
                      {salarySlip.earnings?.commissionRate ?? 1.5}% Rate
                    </span>
                  </div>

                  {/* Earnings & Deductions Breakdown */}
                  <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden divide-y divide-slate-100">
                    {/* Earnings Group */}
                    <div className="p-3 space-y-1.5">
                      <p className="text-xs font-bold text-slate-500 uppercase tracking-wider mb-1">Earnings</p>
                      <div className="flex justify-between items-center text-slate-700">
                        <span>Basic Salary</span>
                        <span className="font-mono font-semibold">{formatMoney(salarySlip.earnings?.basicSalary ?? 0)}</span>
                      </div>
                      {(salarySlip.earnings?.salesCommission ?? 0) > 0 && (
                        <div className="flex justify-between items-center text-emerald-700">
                          <span>Route Sales Commission ({salarySlip.earnings?.commissionRate ?? 1.5}%)</span>
                          <span className="font-mono font-bold">+{formatMoney(salarySlip.earnings?.salesCommission ?? 0)}</span>
                        </div>
                      )}
                      {(salarySlip.earnings?.otAmount ?? 0) > 0 && (
                        <div className="flex justify-between items-center text-blue-700">
                          <span>Overtime Pay ({(salarySlip.attendanceMetrics?.totalOtHours ?? 0).toFixed(1)} hrs)</span>
                          <span className="font-mono font-semibold">+{formatMoney(salarySlip.earnings?.otAmount ?? 0)}</span>
                        </div>
                      )}
                      {(salarySlip.earnings?.allowances ?? 0) > 0 && (
                        <div className="flex justify-between items-center text-slate-700">
                          <span>Fixed Allowances (Travel / Food)</span>
                          <span className="font-mono font-semibold">+{formatMoney(salarySlip.earnings?.allowances ?? 0)}</span>
                        </div>
                      )}
                      <div className="pt-1 border-t border-slate-100 flex justify-between items-center text-slate-900 font-bold">
                        <span>Gross Earnings</span>
                        <span className="font-mono">{formatMoney(salarySlip.earnings?.grossEarnings ?? 0)}</span>
                      </div>
                    </div>

                    {/* Deductions Group */}
                    <div className="p-3 space-y-1.5 bg-slate-50/40">
                      <p className="text-xs font-bold text-slate-500 uppercase tracking-wider mb-1">Deductions</p>
                      {(salarySlip.deductions?.absentDeduction ?? 0) > 0 && (
                        <div className="flex justify-between items-center text-rose-700 bg-rose-50/80 px-2 py-1.5 rounded-lg border border-rose-200/60 font-medium">
                          <div>
                            <span className="font-bold text-xs block leading-tight">Unpaid Absence (No-Pay)</span>
                            <span className="text-xs text-rose-600">
                              {salarySlip.attendanceMetrics?.absentDays ?? 0} unworked days @ Rs. {(salarySlip.deductions?.dailyBasicRate || 0).toFixed(0)}/day
                            </span>
                          </div>
                          <span className="font-mono font-bold text-xs text-rose-700">
                            -{formatMoney(salarySlip.deductions?.absentDeduction ?? 0)}
                          </span>
                        </div>
                      )}
                      {(salarySlip.deductions?.epfDeduction ?? 0) > 0 && (
                        <div className="flex justify-between items-center text-slate-600">
                          <span>EPF (8% Employee Contribution)</span>
                          <span className="font-mono text-rose-600 font-semibold">-{formatMoney(salarySlip.deductions?.epfDeduction ?? 0)}</span>
                        </div>
                      )}
                      {(salarySlip.deductions?.advancesDeducted ?? 0) > 0 && (
                        <div className="flex justify-between items-center text-slate-600">
                          <span>Salary Advances Drawn This Month</span>
                          <span className="font-mono text-rose-600 font-semibold">-{formatMoney(salarySlip.deductions?.advancesDeducted ?? 0)}</span>
                        </div>
                      )}
                      {(salarySlip.deductions?.otherDeductions ?? 0) > 0 && (
                        <div className="flex justify-between items-center text-slate-600">
                          <span>Other Deductions</span>
                          <span className="font-mono text-rose-600 font-semibold">-{formatMoney(salarySlip.deductions?.otherDeductions ?? 0)}</span>
                        </div>
                      )}
                      <div className="pt-1 border-t border-slate-100 flex justify-between items-center text-slate-700 font-semibold">
                        <span>Total Deductions</span>
                        <span className="font-mono text-rose-600 font-bold">-{formatMoney(salarySlip.deductions?.totalDeductions ?? 0)}</span>
                      </div>
                    </div>

                    {/* Net Take-Home Pay Pill */}
                    <div className="p-3.5 bg-gradient-to-r from-emerald-500 to-teal-600 text-white flex items-center justify-between">
                      <div>
                        <span className="text-xs uppercase font-bold tracking-wider text-emerald-100 block">Net Estimated Take-Home Pay</span>
                        <span className="text-xs text-emerald-100 font-medium">After all EPF &amp; advance deductions</span>
                      </div>
                      <span className="text-xl font-extrabold font-mono tracking-tight">
                        {formatMoney(salarySlip.netPayable ?? 0)}
                      </span>
                    </div>
                  </div>

                  {/* Informational Employer Contributions */}
                  <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200/80 text-xs text-slate-500 flex items-center justify-between">
                    <span>Employer Benefits Paid:</span>
                    <span className="font-medium text-slate-700 font-mono">
                      EPF (12%): {formatMoney(salarySlip.deductions?.employerEpf ?? 0)} &bull; ETF (3%): {formatMoney(salarySlip.deductions?.employerEtf ?? 0)}
                    </span>
                  </div>
                </>
              )}
            </div>

            {/* Modal Actions */}
            <div className="p-3.5 sm:p-4 border-t border-slate-100 bg-slate-50 flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => executeSystemPrint()}
                className="px-3.5 py-2 rounded-xl bg-slate-200 hover:bg-slate-300 text-slate-800 font-bold text-xs flex items-center gap-1.5 transition active:scale-95 cursor-pointer"
              >
                <Printer className="w-3.5 h-3.5" />
                <span>Print Slip</span>
              </button>
              <button
                type="button"
                onClick={() => setShowSalarySlipModal(false)}
                className="px-5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold text-xs transition active:scale-95 cursor-pointer shadow-xs"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};