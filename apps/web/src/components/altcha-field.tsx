// The self-hosted ALTCHA proof-of-work widget. It solves a small puzzle in a web worker served
// from our own origin; nothing is sent to any third party.
import 'altcha/external';
import 'altcha/altcha.css';
import 'altcha/types/react';
import Pbkdf2Worker from 'altcha/workers/pbkdf2?worker';
import { Fragment, useEffect, useRef, useState } from 'react';

interface AltchaGlobal {
  algorithms: Map<string, () => Worker>;
}

const altchaGlobal = (globalThis as unknown as { $altcha?: AltchaGlobal }).$altcha;
altchaGlobal?.algorithms.set('PBKDF2/SHA-256', () => new Pbkdf2Worker());

interface WidgetElement extends HTMLElement {
  configure?: (config: Record<string, unknown>) => Promise<void>;
}

export function AltchaField({ onChange }: { onChange: (payload: string | null) => void }) {
  const ref = useRef<WidgetElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const widget = ref.current;
    if (!widget) return;
    void widget.configure?.({
      challenge: '/api/altcha/challenge',
      auto: 'onload',
      hideLogo: true,
      hideFooter: true,
    });
    const handle = (event: Event) => {
      const detail = (event as CustomEvent<{ state?: string; payload?: string }>).detail;
      const payload =
        detail?.payload ?? widget.querySelector<HTMLInputElement>('input[name="altcha"]')?.value ?? null;
      onChange(detail?.state === 'verified' && payload ? payload : null);
      // The widget's own error text is raw and asks for a click; say it plainly instead.
      if (detail?.state === 'error') setFailed(true);
    };
    widget.addEventListener('statechange', handle);
    return () => widget.removeEventListener('statechange', handle);
  }, [onChange, attempt, failed]);

  if (failed) {
    return (
      <div className="grid justify-items-start gap-3" role="alert">
        <p className="text-alarm">The anti-bot check couldn’t start. Check your connection and try again.</p>
        <button
          type="button"
          className="btn btn-quiet"
          onClick={() => {
            setFailed(false);
            setAttempt((n) => n + 1);
          }}
        >
          Try again
        </button>
      </div>
    );
  }
  return (
    <Fragment key={attempt}>
      <altcha-widget ref={ref} challenge="/api/altcha/challenge" auto="onload" />
    </Fragment>
  );
}
