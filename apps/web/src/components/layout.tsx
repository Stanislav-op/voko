import { formatUsd, PROJECT_NAME } from '@app/shared';
import { useEffect, useState, type ReactNode } from 'react';
import { Link, useLocation, useSearch } from 'wouter';
import { api, ApiError } from '../lib/api.ts';
import { useAuth } from '../lib/auth.tsx';
import { onOnion, useSite } from '../lib/site.tsx';
import { EmergencyNotice } from './emergency-notice.tsx';
import { LogoMark } from './logo.tsx';
import { VpnWarning } from './vpn-warning.tsx';

/** The page column: narrow enough to read, the same on every page. */
export const COLUMN = 'mx-auto w-full max-w-[62rem] px-4';

function Strip() {
  const { account, loading, forget } = useAuth();
  const [, navigate] = useLocation();
  const logOut = async () => {
    try {
      await api('/api/auth/logout', { method: 'POST' });
    } catch (err) {
      // 401: already logged out. Otherwise the login still works, so don't pretend it ended.
      if (!(err instanceof ApiError && err.status === 401)) {
        window.alert(
          `${err instanceof ApiError ? err.message : 'That didn’t work.'} You are still logged in.`,
        );
        return;
      }
    }
    forget();
    navigate('/');
  };
  return (
    <div className="strip">
      <div className={`${COLUMN} flex min-h-16 items-center justify-between gap-4 sm:min-h-[4.75rem]`}>
        <Link href="/" className="wordmark text-[1.6rem] sm:text-[2rem]">
          <span className="grid h-9 w-9 place-items-center rounded-full bg-on-band text-[1.75rem] text-band sm:h-[2.6rem] sm:w-[2.6rem] sm:text-[2rem]">
            <LogoMark />
          </span>
          {PROJECT_NAME}
        </Link>
        {loading ? null : account ? (
          <button type="button" className="strip-link" onClick={() => void logOut()}>
            Log out
          </button>
        ) : (
          <div className="flex items-center gap-4 sm:gap-5">
            <Link href="/login" className="strip-link">
              Log in
            </Link>
            <Link href="/signup" className="btn btn-light min-h-11 px-3 sm:px-4">
              Create account
            </Link>
          </div>
        )}
      </div>
    </div>
  );
}

function Tabs() {
  const { account, loading } = useAuth();
  const [location] = useLocation();
  const current = (href: string) =>
    (href === '/' ? location === '/' : location.startsWith(href)) ? ('page' as const) : undefined;
  const tabs: Array<[string, ReactNode]> = account
    ? [
        ['/', 'Home'],
        ['/call', 'Call'],
        ['/rates', 'Rates'],
        ['/faq', 'Questions'],
        [
          '/account',
          <>
            Account <span className="figures font-mono text-credit">{formatUsd(account.balanceMicros)}</span>
          </>,
        ],
      ]
    : [
        ['/', 'Home'],
        ['/how-it-works', 'How it works'],
        ['/rates', 'Rates'],
        ['/faq', 'Questions'],
        ['/privacy', 'Privacy'],
      ];
  return (
    <nav aria-label="Main" className="tabs">
      <ul className={`${COLUMN} flex flex-wrap gap-x-5 sm:gap-x-7`}>
        {(loading ? tabs.slice(0, 4) : tabs).map(([href, label]) => (
          <li key={href}>
            <Link href={href} aria-current={current(href)}>
              {label}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

function Footer() {
  const { operator, sourceUrl, onionUrl } = useSite();
  return (
    <footer className="mt-20 border-t border-line bg-tint py-9 text-[0.95rem] text-muted">
      <div className={`${COLUMN} grid gap-5`}>
        <EmergencyNotice className="bg-panel" />
        <nav aria-label="Legal" className="flex flex-wrap gap-x-6 gap-y-2">
          <Link href="/terms">Terms</Link>
          <Link href="/privacy">Privacy</Link>
          <Link href="/acceptable-use">Acceptable use</Link>
          {sourceUrl ? <a href={sourceUrl}>Source code</a> : <span>Source code: link not configured</span>}
        </nav>
        <p>
          {operator.name ? `Operated by ${operator.name}. ` : ''}Free software under the GNU AGPL v3. No
          analytics, no trackers, no third-party scripts.
        </p>
        {onionUrl && !onOnion() ? (
          <p>
            Also on Tor:{' '}
            <a href={onionUrl} className="break-all">
              {new URL(onionUrl).host}
            </a>
          </p>
        ) : null}
      </div>
    </footer>
  );
}

export function Layout({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:top-4 focus:left-4 focus:z-10 focus:bg-panel focus:p-2"
      >
        Skip to content
      </a>
      <header>
        <Strip />
        <Tabs />
      </header>
      <main id="main" className="flex-1">
        {children}
      </main>
      <Footer />
      <VpnWarning />
    </div>
  );
}

/** Pages other than the start page sit in this column. */
export function Page({ children }: { children: ReactNode }) {
  return <div className={`${COLUMN} pt-7 sm:pt-8`}>{children}</div>;
}

export function PageTitle({ children, lead }: { children: ReactNode; lead?: ReactNode }) {
  return (
    <div className="mb-6 max-w-3xl">
      <h1 className="text-[1.85rem] sm:text-[2.125rem]">{children}</h1>
      {lead ? <p className="mt-3 text-lg text-muted">{lead}</p> : null}
    </div>
  );
}

/** Shown while a page waits for its code or the login check. */
export function Loading() {
  const { offline } = useAuth();
  return (
    <p className="text-muted" role="status">
      {offline ? 'Can’t reach the server. Trying again…' : 'Loading…'}
    </p>
  );
}

/** True when the page was opened with `?name`; the query is then dropped from the address. */
export function useOneTimeFlag(name: string): boolean {
  const search = useSearch();
  const [location, navigate] = useLocation();
  const [on] = useState(() => new URLSearchParams(search).has(name));
  useEffect(() => {
    if (on) navigate(location, { replace: true });
    // Only once, on arrival.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return on;
}
