import { AlertIcon } from './icons.tsx';

export function EmergencyNotice({ className = '' }: { className?: string }) {
  return (
    <p className={`warning ${className}`}>
      <AlertIcon className="mt-1 shrink-0 text-alarm" />
      <span>
        <strong className="text-alarm">Not for emergency calls.</strong> This service can’t reach emergency
        numbers or tell anyone where you are. In an emergency, use a phone connected to your local network.
      </span>
    </p>
  );
}
