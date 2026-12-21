import type { DailyCap } from '@app/shared';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { api } from './api.ts';

export interface Account {
  id: string;
  balanceMicros: number;
  status: 'active' | 'flagged' | 'banned';
  createdAt: string;
  firstTopupAt: string | null;
  lastCardTopupAt: string | null;
  dailyCap: DailyCap;
}

interface AuthState {
  account: Account | null;
  /** True until the server has said whether someone is logged in. */
  loading: boolean;
  /** The last check failed; it is being retried. */
  offline: boolean;
  refresh: () => Promise<void>;
  /** After signup or login: use this account, or wait for the server's answer. */
  loggedIn: (account?: Account) => void;
  forget: () => void;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [account, setAccount] = useState<Account | null>(null);
  const [loading, setLoading] = useState(true);
  const [offline, setOffline] = useState(false);
  const retry = useRef<{ timer?: number; delayMs: number }>({ delayMs: 1_000 });
  // Answers to checks made before a logout or login are stale.
  const generation = useRef(0);

  const refresh = useCallback(async function check(): Promise<void> {
    window.clearTimeout(retry.current.timer);
    const asked = generation.current;
    try {
      const { account: next } = await api<{ account: Account | null }>('/api/me');
      if (asked !== generation.current) return;
      setAccount(next);
      setLoading(false);
      setOffline(false);
      retry.current.delayMs = 1_000;
    } catch {
      // Not knowing isn't the same as logged out: keep what's shown and ask again.
      if (asked !== generation.current) return;
      setOffline(true);
      const { delayMs } = retry.current;
      retry.current = {
        delayMs: Math.min(delayMs * 2, 15_000),
        timer: window.setTimeout(() => void check(), delayMs),
      };
    }
  }, []);

  useEffect(() => {
    void refresh();
    return () => window.clearTimeout(retry.current.timer);
  }, [refresh]);

  const loggedIn = useCallback(
    (known?: Account) => {
      generation.current += 1;
      setAccount(known ?? null);
      setLoading(!known);
      void refresh();
    },
    [refresh],
  );

  const forget = useCallback(() => {
    generation.current += 1;
    window.clearTimeout(retry.current.timer);
    retry.current.delayMs = 1_000;
    setAccount(null);
    setLoading(false);
    setOffline(false);
  }, []);

  const value = useMemo(
    () => ({ account, loading, offline, refresh, loggedIn, forget }),
    [account, loading, offline, refresh, loggedIn, forget],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const state = useContext(AuthContext);
  if (!state) throw new Error('useAuth outside AuthProvider');
  return state;
}
