import React, { useState, useEffect } from 'react';
import { AppLoader, LoadingBlock } from '../components/AppLoader';
import { Capacitor } from '@capacitor/core';
import {
  Lock,
  User as UserIcon,
  AlertCircle,
  Eye,
  EyeOff,
  Server,
  Settings,
  CheckCircle2,
  RefreshCw,
  Wifi,
  WifiOff,
  Truck
} from 'lucide-react';
import {
  AuthService,
  LorryService,
  getCalculatedApiBaseUrl,
  getCustomServerUrl,
  setCustomServerUrl,
  testServerUrl,
  DEFAULT_MOBILE_SERVER_URL
} from '../services/api';
import { User, Lorry } from '../types';
import { makeOfflineKey, verifyOfflineKey } from '../utils/offlineCredentials';

interface LoginProps {
  onLoginSuccess: (user: User) => void;
}

const IS_LORRY_APP =
  import.meta.env.VITE_APP_MODE === 'lorry' ||
  (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('mode') === 'lorry');

export const Login: React.FC<LoginProps> = ({ onLoginSuccess }) => {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(true);
  const [loading, setLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [lorryMode] = useState(IS_LORRY_APP);
  const [lorriesList, setLorriesList] = useState<Pick<Lorry, 'id' | 'vehicleNumber' | 'driverName'>[]>([]);
  const [lorryPin, setLorryPin] = useState('');
  const [lorryLoginBusy, setLorryLoginBusy] = useState(false);
  const [loadingLorries, setLoadingLorries] = useState(false);
  const [selectedLorryId, setSelectedLorryId] = useState('');

  useEffect(() => {
    if (lorryMode && lorriesList.length === 0) {
      setLoadingLorries(true);
      AuthService.getLoginLorries()
        .then(data => {
          setLorriesList(data);
          if (data.length > 0) setSelectedLorryId(data[0].id);
        })
        .catch(() => setErrorMessage('Could not load lorries from server.'))
        .finally(() => setLoadingLorries(false));
    }
  }, [lorryMode]);

  // Server Settings Modal State
  const [showServerModal, setShowServerModal] = useState(false);
  const [serverInputUrl, setServerInputUrl] = useState(() => {
    return getCustomServerUrl() || DEFAULT_MOBILE_SERVER_URL;
  });
  const [testingConnection, setTestingConnection] = useState(false);
  const [connectionTestResult, setConnectionTestResult] = useState<{ success: boolean; message: string } | null>(null);

  // Cached user for offline login
  const cachedUser: User | null = (() => {
    try {
      const raw = localStorage.getItem('distributor_auth_user');
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  })();

  const handleTestConnection = async () => {
    setTestingConnection(true);
    setConnectionTestResult(null);
    try {
      const res = await testServerUrl(serverInputUrl);
      setConnectionTestResult(res);
    } catch (e: any) {
      setConnectionTestResult({ success: false, message: e.message || 'Connection failed' });
    } finally {
      setTestingConnection(false);
    }
  };

  const handleSaveServerUrl = () => {
    setCustomServerUrl(serverInputUrl);
    setShowServerModal(false);
    setErrorMessage(null);
  };

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!username.trim() || !password.trim()) {
      setErrorMessage('Please enter both username and password.');
      return;
    }

    setLoading(true);
    setErrorMessage(null);

    try {
      const response = await AuthService.login({
        username: username.trim(),
        password: password.trim()
      });

      const user: User = { ...response.user, authToken: response.token };
      localStorage.setItem('distributor_auth_user', JSON.stringify(user));
      try {
        const rawMap = localStorage.getItem('distributor_offline_users_map');
        const usersMap = rawMap ? JSON.parse(rawMap) : {};
        // Keep a hash of the password so an offline login can still check it
        usersMap[user.username.toLowerCase()] = { ...user, offlineKey: await makeOfflineKey(password.trim()) };
        localStorage.setItem('distributor_offline_users_map', JSON.stringify(usersMap));
      } catch { }
      onLoginSuccess(user);
    } catch (err: any) {
      console.error('Login failure:', err);
      const isNetError = !err.response || err.code === 'ERR_NETWORK' || err.message?.toLowerCase().includes('network');
      if (isNetError) {
        const cleanUser = username.trim().toLowerCase();
        const cleanPass = password.trim();

        // Offline login: only for a user who logged in online on this device before, and only
        // with the same password (checked against the hash saved at that online login).
        let savedProfile: any = null;
        try {
          const rawMap = localStorage.getItem('distributor_offline_users_map');
          const usersMap = rawMap ? JSON.parse(rawMap) : {};
          savedProfile = usersMap[cleanUser] || null;
        } catch { }

        if (savedProfile) {
          if (await verifyOfflineKey(cleanPass, savedProfile.offlineKey)) {
            const { offlineKey: _key, ...profile } = savedProfile;
            localStorage.setItem('distributor_auth_user', JSON.stringify(profile));
            onLoginSuccess(profile);
            return;
          }
          setErrorMessage(
            savedProfile.offlineKey
              ? 'Server offline and the password does not match. Check the password, or connect to the internet.'
              : 'Server offline. Log in once with internet on this device before working offline.'
          );
          return;
        }

        setErrorMessage(
          `Server offline. Connect to the internet to log in, or check Wi-Fi/Server Settings.`
        );
      } else {
        setErrorMessage(
          err.response?.data?.error || 'Invalid credentials. Please verify username and password.'
        );
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      className="min-h-screen w-screen flex flex-col justify-center items-center relative overflow-hidden select-none bg-cover bg-center bg-no-repeat p-4"
      style={{
        backgroundImage: `linear-gradient(rgba(7, 27, 72, 0.85), rgba(4, 18, 48, 0.9)), url('/login-bg.jpg')`,
        backgroundColor: '#0C3B9B'
      }}
    >
      {/* Top Left Brand Badge */}
      <div className="absolute top-6 left-6 sm:top-8 sm:left-10 z-20 flex items-center gap-3 bg-white/10 backdrop-blur-md px-3.5 py-2 rounded-2xl border border-white/15">
        <img
          src="/pepsi-logo.png"
          alt="Suriya Sri Holdings"
          className="h-8 sm:h-9 w-auto object-contain rounded-lg drop-shadow-xs select-none"
        />
        <div className="hidden sm:block">
          <span className="text-white font-bold text-xs tracking-tight block">Suriya Sri Holdings</span>
          <span className="text-amber-300 text-xs font-medium block">Nawayalathenna, Katugastota</span>
        </div>
      </div>

      {/* Hyper-Minimal Container (Blue & Gold Accents) */}
      <div className="w-full max-w-[390px] sm:max-w-[420px] bg-white rounded-2xl shadow-2xl p-7 sm:p-10 relative z-10 border-t-4 border-[#C59B27]">
        {/* Suriya Sri Holdings Circular Emblem */}
        <div className="flex justify-center mb-3">
          <div className="p-2 rounded-2xl bg-white shadow-md border border-amber-200/60">
            <img
              src="/pepsi-logo.png"
              alt="Suriya Sri Holdings"
              className="w-20 h-20 sm:w-24 sm:h-24 object-contain select-none transition-transform hover:scale-105 duration-300"
            />
          </div>
        </div>

        <h1 className="text-2xl sm:text-[26px] font-black tracking-tight text-slate-900 text-center mb-1">
          {lorryMode ? 'Suriya Sri Lorry' : 'Suriya Sri Holdings'}
        </h1>
        <p className="text-[11.5px] text-amber-700 font-semibold text-center mb-5 tracking-wide">
          {lorryMode
            ? 'Lorry Delivery Portal • Nawayalathenna, Katugastota'
            : 'Wholesale Distribution • Nawayalathenna, Katugastota'}
        </p>

        {/* Error Alert */}
        {errorMessage && (
          <div className="mb-5 p-3 bg-rose-50 border border-rose-200 rounded text-rose-700 text-xs flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 text-rose-500" />
            <span>{errorMessage}</span>
          </div>
        )}

        {lorryMode ? (
          <div className="space-y-4">
            <div className="p-3.5 rounded-xl bg-blue-50/70 border border-blue-200/70 space-y-2.5">
              <label className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                <Truck className="w-4 h-4 text-[#0C3B9B]" />
                <span>Select Your Lorry</span>
              </label>
              {loadingLorries ? (
                <LoadingBlock text="Loading lorries..." className="py-3" loaderClassName="w-8 h-8 text-[#0C3B9B]" />
              ) : lorriesList.length === 0 ? (
                <div className="py-3 text-center text-xs text-slate-500">No lorries found. Add a lorry in Settings first.</div>
              ) : (
                <select
                  value={selectedLorryId}
                  onChange={e => setSelectedLorryId(e.target.value)}
                  className="w-full bg-white border border-slate-200 rounded-xl px-3 py-2.5 text-xs font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0C3B9B]"
                >
                  {lorriesList.map(l => (
                    <option key={l.id} value={l.id}>
                      {l.vehicleNumber} — {l.driverName}
                    </option>
                  ))}
                </select>
              )}
              <input
                type="password"
                inputMode="numeric"
                autoComplete="off"
                maxLength={6}
                value={lorryPin}
                onChange={e => setLorryPin(e.target.value.replace(/\D/g, ''))}
                placeholder="Lorry PIN"
                aria-label="Lorry PIN"
                className="w-full bg-white border border-slate-200 rounded-xl px-3 py-2.5 text-sm font-bold tracking-[0.3em] text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0C3B9B]"
              />
            </div>

            <button
              type="button"
              disabled={loadingLorries || lorryLoginBusy || !selectedLorryId || lorryPin.length < 4}
              title={loadingLorries ? 'Loading lorries...' : (!selectedLorryId ? 'Select a lorry first (or add one in Settings)' : (lorryPin.length < 4 ? 'Enter the lorry PIN' : undefined))}
              onClick={async () => {
                if (!selectedLorryId || lorryPin.length < 4) return;
                setLorryLoginBusy(true);
                setErrorMessage(null);
                try {
                  const response = await AuthService.lorryLogin(selectedLorryId, lorryPin);
                  const lorryUser: User = { ...response.user, authToken: response.token };
                  localStorage.setItem('distributor_auth_user', JSON.stringify(lorryUser));
                  setLorryPin('');
                  onLoginSuccess(lorryUser);
                } catch (err: any) {
                  setErrorMessage(err.response?.data?.error || 'Could not reach the server. Check Wi-Fi / Server Settings.');
                } finally {
                  setLorryLoginBusy(false);
                }
              }}
              className="w-full bg-[#0C3B9B] hover:bg-[#082C78] text-white font-bold text-xs tracking-wide py-3 px-8 rounded-xl transition disabled:opacity-50 cursor-pointer shadow-md shadow-[#0C3B9B]/25 border border-[#C59B27]/40 active:scale-[0.98]"
            >
              {lorryLoginBusy ? 'Checking PIN...' : 'Enter as Lorry'}
            </button>

            {/* Server settings: only in the phone apps (the website always uses its own server) */}
            {Capacitor.isNativePlatform() && (
              <div className="pt-2 flex justify-center border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => {
                    setServerInputUrl(getCustomServerUrl() || DEFAULT_MOBILE_SERVER_URL);
                    setConnectionTestResult(null);
                    setShowServerModal(true);
                  }}
                  className="flex items-center gap-1 text-xs text-slate-500 hover:text-blue-700 font-semibold cursor-pointer py-1"
                >
                  <Server className="w-3.5 h-3.5" />
                  Server settings
                </button>
              </div>
            )}
          </div>
        ) : (
        <form onSubmit={handleLoginSubmit} className="space-y-4">
          {/* Username */}
          <div className="relative">
            <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-700">
              <UserIcon className="w-4 h-4 stroke-[2]" />
            </div>
            <input
              type="text"
              autoCapitalize="none"
              autoCorrect="off"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="Username"
              required
              className="w-full bg-white border border-[#cfd4dc] rounded-xs pl-10 pr-4 py-2.5 text-xs sm:text-sm text-slate-900 placeholder:italic placeholder-slate-400 focus:outline-none focus:border-slate-800 transition"
            />
          </div>

          {/* Password */}
          <div className="relative">
            <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none text-slate-700">
              <Lock className="w-4 h-4 stroke-[2]" />
            </div>
            <input
              type={showPassword ? 'text' : 'password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Password"
              required
              className="w-full bg-white border border-[#cfd4dc] rounded-xs pl-10 pr-10 py-2.5 text-xs sm:text-sm text-slate-900 placeholder:italic placeholder-slate-400 focus:outline-none focus:border-slate-800 transition"
            />
            <button
              type="button"
              onClick={() => setShowPassword(!showPassword)}
              className="absolute inset-y-0 right-0 pr-3 flex items-center text-slate-500 hover:text-slate-600 transition"
              tabIndex={-1}
            >
              {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
            </button>
          </div>

          {/* Remember Me & Help */}
          <div className="flex items-center justify-between text-xs sm:text-xs text-slate-500 pt-0.5">
            <label className="flex items-center gap-1.5 cursor-pointer hover:text-slate-600 select-none">
              <input
                type="checkbox"
                checked={rememberMe}
                onChange={(e) => setRememberMe(e.target.checked)}
                className="w-3.5 h-3.5 rounded-xs border-slate-300 text-black focus:ring-0 cursor-pointer"
              />
              <span>Remember Me</span>
            </label>
          </div>

          {/* Log in Button */}
          <div className="pt-3 text-center">
            <button
              type="submit"
              disabled={loading}
              className="w-full bg-[#0C3B9B] hover:bg-[#082C78] text-white font-bold text-xs tracking-wide py-2.5 px-8 rounded-xl transition disabled:opacity-50 cursor-pointer shadow-md shadow-[#0C3B9B]/25 border border-[#C59B27]/40 hover:border-[#C59B27] active:scale-[0.98]"
            >
              {loading ? 'Logging in...' : 'Log In'}
            </button>
          </div>

          {/* Offline Entry Button (only if previously signed in) */}
          {cachedUser && (
            <div className="pt-2">
              <button
                type="button"
                onClick={() => {
                  localStorage.setItem('distributor_auth_user', JSON.stringify(cachedUser));
                  onLoginSuccess(cachedUser);
                }}
                className="w-full py-2.5 px-3 bg-gradient-to-r from-amber-50 via-amber-100/70 to-amber-50 hover:from-amber-100 hover:to-amber-200 border border-amber-300 text-amber-900 rounded-xl text-xs font-bold transition flex items-center justify-center gap-2 cursor-pointer shadow-2xs active:scale-98"
                title="Work completely offline without any internet connection"
              >
                <WifiOff className="w-3.5 h-3.5 text-amber-700 shrink-0" />
                <span>
                  {`⚡ Enter Offline Mode (${cachedUser.fullName || cachedUser.username})`}
                </span>
              </button>
            </div>
          )}

          {/* Server settings: only in the phone apps (the website always uses its own server) */}
          {Capacitor.isNativePlatform() && (
            <div className="pt-2 flex justify-center border-t border-slate-100">
              <button
                type="button"
                onClick={() => {
                  setServerInputUrl(getCustomServerUrl() || DEFAULT_MOBILE_SERVER_URL);
                  setConnectionTestResult(null);
                  setShowServerModal(true);
                }}
                className="flex items-center gap-1 text-xs text-slate-500 hover:text-blue-700 font-semibold cursor-pointer py-1"
              >
                <Server className="w-3.5 h-3.5" />
                Server settings
              </button>
            </div>
          )}

          {/* Subtext */}
          <div className="text-center pt-1">
            <span className="text-xs text-slate-500 hover:text-slate-600 transition cursor-default">
              Suriya Sri Holdings Management Console
            </span>
          </div>
        </form>
        )}
      </div>

      {/* Business Details in bottom bar */}
      <div className="absolute bottom-4 text-center text-xs text-slate-300 font-mono z-10 px-4">
        Suriya Sri Holdings &bull; 431 Madawala Road, Nawayalathenna, Katugastota &bull; Tel: 077 022 2802 / 077 161 6370 / 075 777 8222
      </div>

      {/* Server Settings Modal */}
      {showServerModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl max-w-sm w-full p-5 shadow-2xl border border-slate-200 space-y-4 animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div className="flex items-center gap-2">
                <Server className="w-5 h-5 text-blue-600" />
                <h3 className="font-bold text-sm text-slate-900">Backend Server Settings</h3>
              </div>
              <button
                type="button"
                onClick={() => setShowServerModal(false)}
                className="text-slate-500 hover:text-slate-600 text-lg leading-none p-1 cursor-pointer"
              >
                &times;
              </button>
            </div>

            <p className="text-xs text-slate-600 leading-relaxed">
              Enter the backend server address (e.g. local Wi-Fi IP or Railway URL) that this mobile app connects to:
            </p>

            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                Server Base URL
              </label>
              <input
                type="text"
                value={serverInputUrl}
                onChange={(e) => setServerInputUrl(e.target.value)}
                placeholder="http://192.168.201.15:4812"
                className="w-full text-xs font-mono bg-slate-50 border border-slate-300 rounded-lg px-3 py-2 text-slate-900 focus:outline-none focus:border-blue-600 focus:bg-white"
              />
            </div>

            {/* Quick preset buttons */}
            <div className="space-y-1">
              <span className="text-xs text-slate-500 font-semibold uppercase">Presets:</span>
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => setServerInputUrl(DEFAULT_MOBILE_SERVER_URL)}
                  className="text-xs px-2 py-1 bg-blue-50 hover:bg-blue-100 rounded font-semibold text-blue-700 cursor-pointer"
                >
                  Online server (recommended)
                </button>
                <button
                  type="button"
                  onClick={() => setServerInputUrl('http://192.168.201.15:4812')}
                  className="text-xs px-2 py-1 bg-slate-100 hover:bg-slate-200 rounded font-mono text-slate-700 cursor-pointer"
                >
                  Office PC (192.168.201.15)
                </button>
                <button
                  type="button"
                  onClick={() => setServerInputUrl('http://10.0.2.2:4812')}
                  className="text-xs px-2 py-1 bg-slate-100 hover:bg-slate-200 rounded font-mono text-slate-700 cursor-pointer"
                >
                  Android Emulator
                </button>
              </div>
            </div>

            {/* Test result message */}
            {connectionTestResult && (
              <div
                className={`p-2.5 rounded-lg text-xs flex items-center gap-2 ${
                  connectionTestResult.success
                    ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                    : 'bg-rose-50 text-rose-800 border border-rose-200'
                }`}
              >
                {connectionTestResult.success ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                ) : (
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
                )}
                <span className="leading-tight">{connectionTestResult.message}</span>
              </div>
            )}

            <div className="flex items-center gap-2 pt-2">
              <button
                type="button"
                onClick={handleTestConnection}
                disabled={testingConnection}
                className="flex-1 py-2 px-3 bg-slate-100 hover:bg-slate-200 active:bg-slate-300 text-slate-800 rounded-xl text-xs font-bold transition flex items-center justify-center gap-1.5 disabled:opacity-50 cursor-pointer"
              >
                {testingConnection ? <AppLoader className="w-3.5 h-3.5" /> : <RefreshCw className="w-3.5 h-3.5" />}
                <span>{testingConnection ? 'Testing...' : 'Test Connection'}</span>
              </button>

              <button
                type="button"
                onClick={handleSaveServerUrl}
                className="flex-1 py-2 px-3 bg-blue-600 hover:bg-blue-700 active:bg-blue-800 text-white rounded-xl text-xs font-bold transition shadow-sm cursor-pointer"
              >
                Save &amp; Apply
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
