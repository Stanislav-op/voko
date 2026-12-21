import { Fragment } from 'react';
import { useSite } from '../lib/site.tsx';

function Arrow({ vertical }: { vertical: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="24"
      height="24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className={`shrink-0 self-center justify-self-center text-steel ${vertical ? 'rotate-90' : 'rotate-90 md:rotate-0'}`}
    >
      <path d="M4 12h15M13 6l6 6-6 6" />
    </svg>
  );
}

/** Who a call passes through, and what each of them sees. `vertical` stacks it at every width. */
export function CallPath({ vertical = false }: { vertical?: boolean }) {
  const { calls } = useSite();
  const stops = [
    { name: 'You', text: 'Your browser. A VPN hides your IP address.' },
    {
      name: 'Voko',
      text: 'Sees the number you dial, and forgets it once it’s dialed.',
      ours: true,
    },
    {
      name: 'The phone network',
      text: 'Sees your voice, your IP address and the number. Keeps call records.',
    },
    {
      name: 'The number you call',
      text: calls.callerIdWithheld ? 'Sees no number.' : 'Sees a shared number, never yours.',
    },
  ];
  return (
    <div
      role="list"
      aria-label="Who a call passes through"
      className={`grid gap-2 ${vertical ? '' : 'md:grid-cols-[1fr_auto_1fr_auto_1fr_auto_1fr] md:items-stretch'}`}
    >
      {stops.map((stop, i) => (
        <Fragment key={stop.name}>
          {i > 0 ? <Arrow vertical={vertical} /> : null}
          <div role="listitem" className={`panel px-4 py-3.5 ${stop.ours ? 'border-accent' : ''}`}>
            <strong className={`block ${stop.ours ? 'text-accent' : ''}`}>{stop.name}</strong>
            <span className="mt-1 block text-sm text-muted">{stop.text}</span>
          </div>
        </Fragment>
      ))}
    </div>
  );
}
