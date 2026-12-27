import { getAdminSession } from '@workspace/api-client-react';

export const WRITE = { headers: { 'X-Hablar-Intent': 'admin' }, credentials: 'same-origin' as const };
export const READ = { credentials: 'same-origin' as const };

export const statusOf = (error: unknown) => (error as { status?: number } | null)?.status;

/** A message for a failed request, or null when sign-out has been handled. */
export async function explain(error: unknown, fallback: string, onAuthLost: (message: string) => void): Promise<string | null> {
  const status = statusOf(error);
  const detail = (error as { data?: { detail?: unknown } } | null)?.data?.detail;
  if (status === 401) { onAuthLost('Your session ended. Please sign in again.'); return null; }
  if (status === 403) {
    try { await getAdminSession(READ); } catch (again) {
      if (statusOf(again) === 401 || statusOf(again) === 403) { onAuthLost('Your session ended. Please sign in again.'); return null; }
    }
    return 'This change was blocked by write protection. Nothing was saved.';
  }
  if ((status === 404 || status === 409 || status === 413 || status === 422) && typeof detail === 'string') return detail;
  if (error instanceof TypeError) return 'The connection was interrupted. Nothing was confirmed as saved.';
  return fallback;
}
