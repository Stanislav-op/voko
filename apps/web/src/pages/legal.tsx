// Terms, privacy policy and acceptable use, as templates. Operator details come from the server
// settings; anything not set is shown as a highlighted placeholder.
import { PROJECT_NAME } from '@app/shared';
import type { ReactNode } from 'react';
import { Link } from 'wouter';
import { PageTitle } from '../components/layout.tsx';
import { cryptoWords } from '../lib/payments.ts';
import { useSite } from '../lib/site.tsx';

function Fill({ value, label }: { value: string | null; label: string }) {
  return value ? <>{value}</> : <span className="placeholder">[{label}]</span>;
}

function TemplateNotice() {
  return (
    <p className="panel mb-8 max-w-[70ch] px-5 py-4 text-sm">
      <strong>Template, not legal advice.</strong> This text is a starting point for whoever runs this
      service. Highlighted parts in brackets must be filled in, and the whole text should be reviewed by a
      lawyer for your country before you take customers.
    </p>
  );
}

function Terms() {
  const { operator, topup } = useSite();
  const name = <Fill value={operator.name} label="OPERATOR NAME" />;
  return (
    <>
      <h2>Who we are</h2>
      <p>
        {PROJECT_NAME} is run by {name}
        {operator.name && !operator.jurisdiction ? null : (
          <>
            , registered in <Fill value={operator.jurisdiction} label="COUNTRY AND REGISTRATION DETAILS" />
          </>
        )}
        . Contact: <Fill value={operator.contact} label="CONTACT ADDRESS" />.
      </p>
      <h2>The service</h2>
      <p>
        You buy prepaid credit to call phone numbers from your browser. Calls are billed at the prices shown
        before each call and on the rates page. When your credit runs out, the call ends.
      </p>
      <h2>Not for emergency calls</h2>
      <p>
        The service can’t connect you to emergency services or pass on your location. Don’t rely on it in an
        emergency; use a phone connected to your local network.
      </p>
      <h2>Your account and passphrase</h2>
      <p>
        Your account is identified only by the 12-word passphrase shown when you create it. Anyone with it can
        use the account and its credit. We can’t recover a lost passphrase, and its credit is lost.
      </p>
      <h2>No KYC</h2>
      <p>
        We never ask for ID or who you are: not to sign up, add credit or call. Payment providers have their
        own rules; the privacy policy says what each one sees.
      </p>
      <h2>Credit and refunds</h2>
      <ul>
        <li>Credit is prepaid, in US dollars, and is not money held on your behalf.</li>
        <li>
          Refunds: <Fill value={operator.refunds} label="REFUND POLICY, E.G. NONE; CREDIT NEVER EXPIRES" />.
        </li>
        <li>Deleting your account deletes any remaining credit.</li>
      </ul>
      <h2>Limits</h2>
      <p>
        To prevent abuse, an account can make one call at a time, and some destinations can’t be called at
        all.{topup.methods.some((m) => m.kind === 'card') ? ' Card credit has a daily spending limit.' : ''}{' '}
        Accounts that show signs of abuse can be paused while we look into it.
      </p>
      <h2>Acceptable use</h2>
      <p>
        You agree to the <Link href="/acceptable-use">acceptable use policy</Link>. Breaking it can get the
        account closed without a refund.
      </p>
      <h2>Liability</h2>
      <p>
        Calls travel over networks we don’t control; quality and availability can vary. As far as the law
        allows, our liability is limited to the credit you bought in the previous{' '}
        <Fill value={operator.liabilityPeriod} label="PERIOD, E.G. 12 MONTHS" />. Nothing here limits rights
        you have by law as a consumer.
      </p>
      <h2>Changes and law</h2>
      <p>
        We may change these terms and will show the date of the latest version here. They are governed by the
        law of the place where we are registered.
      </p>
      <p className="text-muted">
        Last updated: <Fill value={operator.updated} label="DATE" />
      </p>
    </>
  );
}

function Privacy() {
  const { operator, sessionDays, backupDays, topup, caps } = useSite();
  const btcpay = topup.methods.find((m) => m.id === 'btcpay');
  const stripe = topup.methods.some((m) => m.id === 'stripe');
  return (
    <>
      <h2>Who is responsible</h2>
      <p>
        <Fill value={operator.name} label="OPERATOR NAME" />, contact{' '}
        <Fill value={operator.contact} label="CONTACT ADDRESS" />.
      </p>
      <h2>What we store</h2>
      <ul>
        <li>A keyed hash of your 12-word passphrase, to find your account. Never the passphrase itself.</li>
        <li>
          Your balance, the account’s status (active, paused for review or closed, and our reason if we pause
          or close it), and the day (never the time) it was made, first topped up and last paid by card. No
          list of what you added or spent.
        </li>
        <li>
          No call history, and nothing about your calls on disk. We don’t record calls. While a call happens,
          the server holds it in memory only: the number until it’s dialed, the rest until 10 minutes after
          the call ends (up to 5 hours if the phone network is slow to confirm the end). Our account with the
          phone network keeps a record of each call; see below.
        </li>
        <li>
          A payment while it’s being confirmed: the amount, the provider’s reference, and when it was made and
          paid. Deleted about an hour after the credit is added, or after 2 days if it’s never paid
          {stripe ? ' (up to 3 weeks while Stripe is still confirming it)' : ''}.
        </li>
        {topup.methods.some((m) => m.kind === 'card') ? (
          <li>
            If you paid by card in the last {caps.cardRiskDays} days: one number in memory, what you spent on
            calls today, for the daily card limit. Nothing about the calls themselves. A restart forgets it.
          </li>
        ) : null}
        <li>
          Login sessions: a hash of a random token and the day it expires, {sessionDays} days after you log in
          (sooner if you log out). Never the time you logged in.
        </li>
        <li>Daily totals of money in and out, with no account attached, kept for tax records.</li>
      </ul>
      <p>
        Deleted data can stay in the database’s files until it’s overwritten, and in our encrypted backups{' '}
        {backupDays ? `for up to ${backupDays} days` : 'for as long as we keep backups'}.
      </p>
      <h2>What we don’t store</h2>
      <ul>
        <li>Your name, email address, phone number or postal address.</li>
        <li>
          IP addresses. Our web server sees them in transit but doesn’t log them. Rate limits use a hash that
          changes every hour and stays in memory. When you’re logged in, your address is compared in memory
          with public VPN and data-centre lists, to warn you if you have no VPN; the result isn’t kept.
        </li>
        <li>Analytics or tracking data. The site loads nothing from third parties.</li>
      </ul>
      <h2>What others can see</h2>
      <ul>
        <li>
          <strong>The phone network</strong> that carries calls gets the call audio and sees your IP address
          (your browser connects to it directly from the moment you enter a number), the numbers you call, and
          when and for how long. Our account with it keeps a record of each call: the number, the caller ID
          shown, when and how long. We can see these records; the network keeps them under its own privacy
          policy. It never gets your account details from us.
        </li>
        {stripe ? (
          <li>
            <strong>Stripe</strong>, if you pay by card, receives your card details, your email address (its
            checkout page requires one), sometimes your name and billing address, and your IP address, and
            keeps them under its own policy. It gets a random number for the payment, never anything about
            your account. Stripe’s payment notice to our server can include the name, email address and
            billing address you entered; we don’t store or log them.
          </li>
        ) : null}
        {btcpay ? (
          <li>
            <strong>BTCPay Server</strong>, which we run for crypto payments ({cryptoWords(btcpay, 'and')}),
            sees the payment, a random number for it and your IP address while you pay, never your account.
            Bitcoin transactions are public on the blockchain.
          </li>
        ) : null}
        {btcpay?.altcoins ? (
          <li>
            <strong>Trocador</strong> and the exchange that does the swap, if you pay with another coin, see
            the coins you send, our payment address, the amount and your IP address, never your account. The
            exchange can check the payment and hold it.
          </li>
        ) : null}
        <li>The people you call see a shared caller ID, or no number, never anything about you.</li>
        <li>
          Our hosting provider, <Fill value={operator.hosting} label="HOSTING PROVIDER" />, runs the servers
          and could in principle access what they hold.
        </li>
      </ul>
      <h2>Your rights</h2>
      <p>
        Your account page shows your balance and lets you delete the account and its data at any time; copies
        in backups go when those backups expire. We don’t know who you are, so we can only act on requests
        made from inside your account. Questions: <Fill value={operator.contact} label="CONTACT ADDRESS" />.
      </p>
      <p className="text-muted">
        Last updated: <Fill value={operator.updated} label="DATE" />
      </p>
    </>
  );
}

function AcceptableUse() {
  return (
    <>
      <p>Using this service for any of the following will get the account closed, without a refund:</p>
      <ul>
        <li>Harassing, threatening, stalking or intimidating anyone.</li>
        <li>Fraud, scams, impersonation, or tricking people into calling premium-rate numbers.</li>
        <li>Spam, robocalls, auto-dialing or any calls people haven’t agreed to.</li>
        <li>
          Generating artificial traffic, including revenue-sharing schemes and calls to inflate charges.
        </li>
        <li>Paying with cards or crypto that aren’t yours to use.</li>
        <li>Trying to get around limits, blocks or the technical protections of the service.</li>
        <li>Anything illegal where you or the person you call are.</li>
      </ul>
      <p>
        We may pause an account while we look into signs of abuse. We cooperate with lawful requests, but we
        only hold what the <Link href="/privacy">privacy policy</Link> lists.
      </p>
    </>
  );
}

const PAGES: Record<'terms' | 'privacy' | 'acceptable-use', { title: string; body: () => ReactNode }> = {
  terms: { title: 'Terms of service', body: Terms },
  privacy: { title: 'Privacy policy', body: Privacy },
  'acceptable-use': { title: 'Acceptable use', body: AcceptableUse },
};

export default function Legal({ page }: { page: keyof typeof PAGES }) {
  const { title, body: Body } = PAGES[page];
  const { operator } = useSite();
  return (
    <>
      <PageTitle>{title}</PageTitle>
      {/* Until every operator detail is set (registration details are optional once a name is). */}
      {Object.entries(operator).some(
        ([key, value]) => !value && !(key === 'jurisdiction' && operator.name),
      ) ? (
        <TemplateNotice />
      ) : null}
      <div className="prose-legal">
        <Body />
      </div>
    </>
  );
}
