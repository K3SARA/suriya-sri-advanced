import type { User } from '../types';

/** Screens an office admin (limited office login) can open. The server enforces the same limits. */
export const OFFICE_TABS = ['dashboard', 'inventory', 'pre-orders', 'customers', 'cheques', 'credit-notes', 'expenses', 'hr-payroll', 'rep-performance'];

/** Screens made only for the office login (the main admin has the full Distributor Performance). */
export const OFFICE_ONLY_TABS = ['rep-performance'];

export const isOfficeUser = (user: Pick<User, 'role'> | null | undefined) => user?.role === 'OFFICE';

export function canOpenTab(user: Pick<User, 'role'> | null | undefined, tab: string): boolean {
  if (isOfficeUser(user)) return OFFICE_TABS.includes(tab);
  return !OFFICE_ONLY_TABS.includes(tab);
}

/** The signed-in user saved by the login screen (for pages that are not given the user). */
export function storedUserRole(): string | null {
  try {
    return JSON.parse(localStorage.getItem('distributor_auth_user') || '{}')?.role || null;
  } catch {
    return null;
  }
}
