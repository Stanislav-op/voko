import type { ReactNode } from 'react';
import { Link } from 'wouter';
import { CallPath } from '../components/call-path.tsx';
import { AlertIcon, CheckIcon } from '../components/icons.tsx';
import { COLUMN, useOneTimeFlag } from '../components/layout.tsx';
import { Phone } from '../components/phone.tsx';
import { RateLookup } from '../components/rate-lookup.tsx';
import { useAuth } from '../lib/auth.tsx';
import { onOnion, useSite } from '../lib/site.tsx';

/** A ruled heading over a few lines, like the pages of a leaflet. */
function Leaf({ title, accent = false, children }: { title: string; accent?: boolean; children: ReactNode }) {
  return (
    <div className="border-t border-line pt-5">
      <h3 className={`text-[1.3rem] ${accent ? 'text-accent' : ''}`}>{title}</h3>
      <p className="mt-2 text-base text-muted">{children}</p>
    </div>
  );
}

export function Landing() {
  const { account } = useAuth();
  const { sourceUrl, webUrl, calls } = useSite();
  const deleted = useOneTimeFlag('deleted');
  const next = account ? (
    <Link
      href={account.firstTopupAt ? '/call' : '/topup'}
      className="btn btn-primary min-h-[3.25rem] min-w-60"
    >
      {account.firstTopupAt ? 'Make a call' : 'Add credit'}
    </Link>
  ) : (
    <Link href="/signup" className="btn btn-primary min-h-[3.25rem] min-w-60">
      Create an account
    </Link>
  );

  return (
    <div className={`${COLUMN} grid gap-20 pt-8 sm:gap-24 sm:pt-12 md:pt-6`}>
      {deleted ? (
        <p className="-mb-12 flex gap-3 rounded border border-ok p-5 sm:-mb-16" role="status">
          <CheckIcon className="mt-0.5 shrink-0 text-ok" />
          <span>Your account and its credit have been deleted.</span>
        </p>
      ) : null}
      {onOnion() ? (
        <p className="-mb-12 flex gap-3 rounded border border-accent bg-tint p-5 sm:-mb-16" role="note">
          <AlertIcon className="mt-0.5 shrink-0 text-accent" />
          <span>
            <strong>This Tor site is for creating an account and adding credit, not for calling.</strong> To
            call, log in with your passphrase on{' '}
            {webUrl ? <a href={webUrl}>{new URL(webUrl).host}</a> : 'our regular website'} in a normal
            browser, with a VPN app on.
          </span>
        </p>
      ) : null}
      <section className="grid items-center gap-14 md:grid-cols-[1fr_auto] md:gap-12">
        <div>
          <h1 className="text-[2rem] leading-[1.12] font-bold text-ink sm:text-[2.6rem]">
            <span className="block text-accent">Voko</span>
            <span className="block">Anonymous calls in your browser.</span>
            <span className="block">Open source. No KYC. Crypto only.</span>
          </h1>
          <p className="mt-4 max-w-xl text-lg text-muted">Call internationally with a hidden identity.</p>
          <div className="mt-7 rounded border border-line bg-tint p-5">
            <RateLookup />
          </div>
        </div>
        <Phone />
      </section>

      <section aria-label="What Voko does">
        <div className="grid gap-12 md:grid-cols-3 md:gap-10">
          <Leaf title="12-word passphrase">
            No email, phone number or identifiers. The only way into your account is a randomly generated
            12-word passphrase.
          </Leaf>
          <Leaf title="Any phone, anywhere">
            Call landlines and mobiles internationally. Paid with BTC, XMR, and more. Charged per minute.
          </Leaf>
          <Leaf title="Transparency">
            Voko stores nothing that identifies you. The call provider can see the IP address that connects to
            a call, so we highly recommend <a href="https://mullvad.net">Mullvad</a> to protect your identity
            on calls. Read more on our <Link href="/privacy">privacy page</Link>.
          </Leaf>
        </div>
        <div className="mt-12 flex flex-wrap justify-center gap-6">
          <Link href="/how-it-works" className="btn btn-quiet min-h-[3.25rem] min-w-60">
            How it works
          </Link>
          {next}
        </div>
      </section>

      <section aria-labelledby="who-heading">
        <h2 id="who-heading" className="text-[1.6rem] sm:text-[1.875rem]">
          Who uses Voko
        </h2>
        <div className="mt-8 grid gap-12 md:grid-cols-3 md:gap-10">
          <Leaf accent title="People calling home">
            Cheap calls to family and friends abroad. No SIM, contract or ID.
          </Leaf>
          <Leaf accent title="Whistleblowers and journalists">
            Call a lawyer, a regulator or a source without it leading back to your number.
          </Leaf>
          <Leaf accent title="Survivors of abuse">
            Call a helpline, a shelter or family. Nothing on your phone bill, and they see{' '}
            {calls.callerIdWithheld ? 'no number' : 'a shared number'}.
          </Leaf>
        </div>
      </section>

      <section aria-labelledby="keep-heading">
        <h2 id="keep-heading" className="text-[1.6rem] sm:text-[1.875rem]">
          How the call is routed
        </h2>
        <div className="mt-7">
          <CallPath />
        </div>
        <div className="mt-10 grid gap-10 md:grid-cols-3">
          <div>
            <h3 className="text-[1.15rem]">We never collect</h3>
            <ul className="mt-2.5 grid list-disc gap-1.5 pl-5 text-muted">
              <li>Your name, email address or phone number</li>
              <li>Your passphrase (only a keyed hash)</li>
              <li>IP addresses</li>
              <li>Analytics, trackers or third-party scripts</li>
            </ul>
          </div>
          <div>
            <h3 className="text-[1.15rem]">We keep only</h3>
            <ul className="mt-2.5 grid list-disc gap-1.5 pl-5 text-muted">
              <li>A keyed hash of your passphrase to find your account</li>
              <li>Your balance, account status, and the dates (never the times) it was made and paid</li>
              <li>Login sessions, until you log out or they expire</li>
              <li>Payment details, until an hour after they confirm</li>
              <li>A live call, stored in memory</li>
              <li>Daily money totals with no account attached, for tax</li>
            </ul>
          </div>
          <div>
            <h3 className="text-[1.15rem]">Others still see</h3>
            <ul className="mt-2.5 grid list-disc gap-1.5 pl-5 text-muted">
              <li>
                The phone network: the call audio, your IP address, and each number you call, when and for how
                long. Our account keeps those call records.
              </li>
              <li>The people you call: a number from a shared pool and your voice</li>
            </ul>
          </div>
        </div>
        <p className="mt-6">
          <Link href="/privacy">Read the privacy policy</Link>
        </p>
      </section>

      <section
        aria-labelledby="source-heading"
        className="grid items-center gap-6 border-t border-line pt-10 md:grid-cols-[1fr_auto] md:gap-10"
      >
        <div>
          <h2 id="source-heading" className="text-[1.6rem] sm:text-[1.875rem]">
            Free software you can check
          </h2>
          <p className="mt-3 max-w-2xl text-muted">
            Every line of Voko is public under the GNU AGPL. Don’t take our word for what we keep: read the
            code.
          </p>
        </div>
        {sourceUrl ? (
          <a href={sourceUrl} className="btn btn-quiet justify-self-start">
            Read the source code
          </a>
        ) : null}
      </section>
    </div>
  );
}
