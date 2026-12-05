import React, { useState } from 'react';
import { Lock, AlertCircle } from 'lucide-react';
import { AuthService } from '../services/api';
import { User } from '../types';
import { makeOfflineKey } from '../utils/offlineCredentials';

interface ChangePasswordScreenProps {
  user: User;
  onChanged: (user: User) => void;
  onLogout: () => void;
  /** Opened by the user from the menu (a pop-up with Cancel), not forced after a default-password login */
  voluntary?: boolean;
  onCancel?: () => void;
}

/** Change your own password: forced while the account still uses a default password, or any time from the menu. */
export const ChangePasswordScreen: React.FC<ChangePasswordScreenProps> = ({ user, onChanged, onLogout, voluntary = false, onCancel }) => {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (newPassword.trim().length < 6) {
      setError('New password must be at least 6 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('The two new passwords do not match.');
      return;
    }
    setSaving(true);
    try {
      const res = await AuthService.changePassword(currentPassword.trim(), newPassword.trim());
      const updated: User = { ...user, authToken: res.token, mustChangePassword: false };
      localStorage.setItem('distributor_auth_user', JSON.stringify(updated));
      // Offline login checks a saved hash of the password: replace it, or the old password would still work offline
      try {
        const rawMap = localStorage.getItem('distributor_offline_users_map');
        const usersMap = rawMap ? JSON.parse(rawMap) : {};
        const key = (user.username || '').toLowerCase();
        if (key) {
          usersMap[key] = { ...updated, offlineKey: await makeOfflineKey(newPassword.trim()) };
          localStorage.setItem('distributor_offline_users_map', JSON.stringify(usersMap));
        }
      } catch { }
      onChanged(updated);
    } catch (err: any) {
      setError(err.response?.data?.error || 'Could not change the password. Check the server connection.');
    } finally {
      setSaving(false);
    }
  };

  const inputClass =
    'w-full bg-white border border-slate-200 rounded-xl px-3 py-2.5 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#0C3B9B]';

  return (
    <div className={voluntary
      ? 'fixed inset-0 z-[100] flex items-center justify-center bg-slate-900/50 backdrop-blur-sm p-4'
      : 'min-h-screen w-screen flex items-center justify-center bg-[#F1F3F6] p-4'}>
      <form onSubmit={handleSubmit} className="w-full max-w-sm bg-white rounded-2xl border border-slate-200 shadow-lg p-6 space-y-4">
        <div className="flex items-center gap-2.5">
          <div className="w-9 h-9 rounded-xl bg-blue-50 border border-blue-200 flex items-center justify-center">
            <Lock className="w-4.5 h-4.5 text-[#0C3B9B]" />
          </div>
          <div>
            <h1 className="text-base font-bold text-slate-900">{voluntary ? 'Change your password' : 'Set a new password'}</h1>
            <p className="text-xs text-slate-500">
              {voluntary
                ? `Signed in as ${user.fullName || user.username}. You stay logged in here; other devices must log in again.`
                : `${user.fullName || user.username} is still using the default password. Choose a new one to continue.`}
            </p>
          </div>
        </div>

        {error && (
          <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-rose-700 text-xs flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        <input
          type="password"
          autoComplete="current-password"
          placeholder="Current password"
          value={currentPassword}
          onChange={e => setCurrentPassword(e.target.value)}
          className={inputClass}
          required
        />
        <input
          type="password"
          autoComplete="new-password"
          placeholder="New password (at least 6 characters)"
          value={newPassword}
          onChange={e => setNewPassword(e.target.value)}
          className={inputClass}
          required
        />
        <input
          type="password"
          autoComplete="new-password"
          placeholder="Type the new password again"
          value={confirmPassword}
          onChange={e => setConfirmPassword(e.target.value)}
          className={inputClass}
          required
        />

        <button
          type="submit"
          disabled={saving}
          className="w-full bg-[#0C3B9B] hover:bg-[#082C78] text-white font-bold text-sm py-2.5 rounded-xl transition disabled:opacity-50 cursor-pointer"
        >
          {saving ? 'Saving...' : 'Save new password'}
        </button>
        <button type="button" onClick={voluntary ? onCancel : onLogout} className="w-full text-xs font-semibold text-slate-500 hover:text-slate-800 cursor-pointer">
          {voluntary ? 'Cancel' : 'Log out'}
        </button>
      </form>
    </div>
  );
};
