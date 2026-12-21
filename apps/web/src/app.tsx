import { PROJECT_NAME } from '@app/shared';
import { Component, lazy, Suspense, useEffect, type ReactNode } from 'react';
import { Route, Switch, useLocation } from 'wouter';
import { Layout, Loading, Page, PageTitle } from './components/layout.tsx';
import { AuthProvider } from './lib/auth.tsx';
import { SiteProvider } from './lib/site.tsx';
import { Landing } from './pages/landing.tsx';
import { NotFound } from './pages/not-found.tsx';

const Rates = lazy(() => import('./pages/rates.tsx'));
const Faq = lazy(() => import('./pages/faq.tsx'));
const Legal = lazy(() => import('./pages/legal.tsx'));
const Signup = lazy(() => import('./pages/signup.tsx'));
const Login = lazy(() => import('./pages/login.tsx'));
const Account = lazy(() => import('./pages/account.tsx'));
const Topup = lazy(() => import('./pages/topup.tsx'));
const TopupReturn = lazy(() => import('./pages/topup-return.tsx'));
const Call = lazy(() => import('./pages/call.tsx'));
const HowItWorks = lazy(() => import('./pages/how-it-works.tsx'));

const TITLES: Record<string, string> = {
  '/how-it-works': 'How it works',
  '/rates': 'Rates',
  '/faq': 'Questions',
  '/signup': 'Create an account',
  '/login': 'Log in',
  '/account': 'Your account',
  '/topup': 'Add credit',
  '/topup/return': 'Payment',
  '/call': 'Make a call',
  '/terms': 'Terms of service',
  '/privacy': 'Privacy policy',
  '/acceptable-use': 'Acceptable use',
};

function useTitleAndScroll() {
  const [location] = useLocation();
  useEffect(() => {
    const page = TITLES[location];
    document.title = page ? `${page} · ${PROJECT_NAME}` : PROJECT_NAME;
    window.scrollTo(0, 0);
  }, [location]);
}

interface BoundaryState {
  failed: boolean;
  location: string;
}

/** A page whose code can't load (an old tab after an update, a dropped connection) offers a reload. */
class LoadFailure extends Component<{ location: string; children: ReactNode }, BoundaryState> {
  override state: BoundaryState = { failed: false, location: this.props.location };

  static getDerivedStateFromError(): Partial<BoundaryState> {
    return { failed: true };
  }

  // Following a link tries again.
  static getDerivedStateFromProps(props: { location: string }, state: BoundaryState): BoundaryState | null {
    return props.location === state.location ? null : { failed: false, location: props.location };
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <Page>
        <PageTitle lead="The site may have just been updated, or the connection dropped.">
          This page didn’t load
        </PageTitle>
        <button type="button" className="btn btn-primary" onClick={() => window.location.reload()}>
          Reload
        </button>
      </Page>
    );
  }
}

function Routes() {
  const [location] = useLocation();
  useTitleAndScroll();
  return (
    <LoadFailure location={location}>
      <Switch>
        <Route path="/" component={Landing} />
        <Route>
          <Page>
            <Suspense fallback={<Loading />}>
              <Switch>
                <Route path="/how-it-works" component={HowItWorks} />
                <Route path="/rates" component={Rates} />
                <Route path="/faq" component={Faq} />
                <Route path="/signup" component={Signup} />
                <Route path="/login" component={Login} />
                <Route path="/account" component={Account} />
                <Route path="/topup" component={Topup} />
                <Route path="/topup/return" component={TopupReturn} />
                <Route path="/call" component={Call} />
                <Route path="/terms">{() => <Legal page="terms" />}</Route>
                <Route path="/privacy">{() => <Legal page="privacy" />}</Route>
                <Route path="/acceptable-use">{() => <Legal page="acceptable-use" />}</Route>
                <Route component={NotFound} />
              </Switch>
            </Suspense>
          </Page>
        </Route>
      </Switch>
    </LoadFailure>
  );
}

export function App() {
  return (
    <SiteProvider>
      <AuthProvider>
        <Layout>
          <Routes />
        </Layout>
      </AuthProvider>
    </SiteProvider>
  );
}
