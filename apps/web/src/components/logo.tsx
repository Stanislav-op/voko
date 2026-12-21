/** The Voko mark: a "v" sending out a call. Drawn in currentColor. */
export function LogoMark({ className = '' }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" width="1em" height="1em" aria-hidden="true" className={className}>
      <g fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
        <path d="M6.5 10.5 12 22l5.5-11.5" strokeWidth="3.6" />
        <path d="M21 12.6a4 4 0 0 1 0 6.8M24.6 9.4a8.4 8.4 0 0 1 0 13.2" strokeWidth="2.4" />
      </g>
    </svg>
  );
}
