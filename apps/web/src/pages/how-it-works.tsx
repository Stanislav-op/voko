import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'wouter';
import { CallPath } from '../components/call-path.tsx';
import { PageTitle } from '../components/layout.tsx';
import { useAuth } from '../lib/auth.tsx';
import { dollars } from '../lib/format.ts';
import { paymentWords } from '../lib/payments.ts';
import { useSite } from '../lib/site.tsx';

// Real passphrase words, for the example only.
const SAMPLE =
  'harbor velvet orbit canvas meadow pilot ribbon saddle tunnel violin walnut garden island jungle kitten ladder marble narrow ocean pepper rocket salmon tomato uncle valley window yellow zebra anchor bamboo cactus dolphin eagle fabric hammer'.split(
    ' ',
  );
const pick = () => SAMPLE[Math.floor(Math.random() * SAMPLE.length)] ?? 'ocean';
const twelve = () => SAMPLE.toSorted(() => Math.random() - 0.5).slice(0, 12);

/** An example passphrase that shuffles once, like the browser making one, when it comes into view. */
function ExamplePhrase() {
  const [words, setWords] = useState(twelve);
  const ref = useRef<HTMLOListElement>(null);
  useEffect(() => {
    const list = ref.current;
    if (!list || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let frame = 0;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        observer.disconnect();
        const final = twelve();
        const start = performance.now();
        let last = 0;
        const tick = (now: number) => {
          const t = now - start;
          if (now - last > 70) {
            last = now;
            setWords(final.map((word, i) => (t < 300 + i * 90 ? pick() : word)));
          }
          if (t < 300 + 12 * 90) frame = requestAnimationFrame(tick);
          else setWords(final);
        };
        frame = requestAnimationFrame(tick);
      },
      { threshold: 0.6 },
    );
    observer.observe(list);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, []);
  return (
    <figure className="panel mt-5 max-w-2xl p-5">
      <ol ref={ref} aria-label="An example passphrase" className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
        {words.map((word, i) => (
          <li key={i} className="word-chip">
            <small>{i + 1}</small>
            <span>{word}</span>
          </li>
        ))}
      </ol>
      <figcaption className="mt-4 text-sm text-muted">
        An example. Yours is generated in your browser.
      </figcaption>
    </figure>
  );
}

function Step({
  number,
  title,
  picture,
  children,
}: {
  number: number;
  title: string;
  picture?: ReactNode;
  children: ReactNode;
}) {
  return (
    <li className="grid gap-6 border-t border-line pt-8 md:grid-cols-[1fr_17rem] md:gap-10">
      <div>
        <h2 className="text-[1.45rem] sm:text-[1.6rem]">
          {number}. {title}
        </h2>
        <div className="mt-3 grid max-w-2xl gap-3">{children}</div>
      </div>
      {picture ? <div className="max-w-xs md:max-w-none">{picture}</div> : null}
    </li>
  );
}

export default function HowItWorks() {
  const { account } = useAuth();
  const { topup } = useSite();
  const methods = paymentWords(topup.methods);
  const card = topup.methods.some((m) => m.kind === 'card');
  return (
    <>
      <PageTitle lead="Three steps.">How it works</PageTitle>
      <ol className="grid gap-12">
        <Step number={1} title="Get a passphrase">
          <p>
            No email, phone number or name. Your browser generates a random 12-word passphrase. It’s your only
            login, and we store only a keyed hash of it.
          </p>
          <p className="text-muted">
            Write it down or keep it in a password manager. Lose it and the account is gone: nobody can
            recover it, including us.
          </p>
          <ExamplePhrase />
        </Step>
        <Step number={2} title="Add credit">
          <p>
            From {dollars(topup.minMicros)}, with {methods}. Credit never expires. No subscriptions.
          </p>
          {card ? (
            <p className="text-muted">
              Card payments can be reversed, so card credit has a daily spending limit. Crypto has none. The{' '}
              <Link href="/topup">top-up page</Link> shows it before you pay.
            </p>
          ) : null}
        </Step>
        <Step number={3} title="Call any number" picture={<CallPath vertical />}>
          <p>
            Enter a number to see the price per minute and how long your credit lasts. You pay from when they
            answer, and the call ends before your credit runs out.
          </p>
          <p className="text-muted">
            The phone network sees your IP address from the moment you enter a number. Use a VPN app for your
            whole device, such as <a href="https://mullvad.net">Mullvad VPN</a>.{' '}
            <a href="https://www.torproject.org">Tor Browser</a> works for signing up and adding credit, but
            not for calls.
          </p>
        </Step>
      </ol>
      <div className="mt-12 flex flex-wrap gap-4 border-t border-line pt-8">
        {account ? (
          <Link href="/call" className="btn btn-primary">
            Make a call
          </Link>
        ) : (
          <Link href="/signup" className="btn btn-primary">
            Create an account
          </Link>
        )}
        <Link href="/rates" className="btn btn-quiet">
          See all rates
        </Link>
      </div>
    </>
  );
}
