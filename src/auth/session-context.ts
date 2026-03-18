import { AsyncLocalStorage } from 'node:async_hooks';

export interface SessionContext {
  sessionId: string;
  userId: string;
  userLogin: string;
  accessToken: string;
}

export const sessionStore = new AsyncLocalStorage<SessionContext>();

export function getCurrentSession(): SessionContext {
  const ctx = sessionStore.getStore();
  if (!ctx) throw new Error('No active user session — delegated tools require authentication');
  return ctx;
}
