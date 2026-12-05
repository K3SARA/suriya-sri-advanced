import type { User } from '../types';

/** Screens an office admin (limited office login) can open. The server enforces the same limits. */
export const OFFICE_TABS = ['dashboard', 'inventory', 'pre-orders', 'customers', 'cheques', 'expenses', 'hr-payroll'];

export const isOfficeUser = (user: Pick<User, 'role'> | null | undefined) => user?.role === 'OFFICE';

export function canOpenTab(user: Pick<User, 'role'> | null | undefined, tab: string): boolean {
  return !isOfficeUser(user) || OFFICE_TABS.includes(tab);
}

/** The signed-in user saved by the login screen (for pages that are not given the user). */
export function storedUserRole(): string | null {
  try {
    return JSON.parse(localStorage.getItem('distributor_auth_user') || '{}')?.role || null;
  } catch {
    return null;
  }
}
