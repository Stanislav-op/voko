// Key beeps (DTMF), played locally. The key itself reaches the other side through the call.
const TONES: Record<string, [number, number]> = {
  '1': [697, 1209],
  '2': [697, 1336],
  '3': [697, 1477],
  '4': [770, 1209],
  '5': [770, 1336],
  '6': [770, 1477],
  '7': [852, 1209],
  '8': [852, 1336],
  '9': [852, 1477],
  '*': [941, 1209],
  '0': [941, 1336],
  '#': [941, 1477],
};

export const keyTones = (key: string): [number, number] | null => TONES[key] ?? null;

let context: AudioContext | null = null;

/** Needs a user gesture first, which pressing the key is. */
export function playKeyTone(key: string): void {
  const tones = keyTones(key);
  if (!tones || typeof AudioContext === 'undefined') return;
  context ??= new AudioContext();
  const start = context.currentTime;
  const gain = context.createGain();
  gain.gain.setValueAtTime(0.08, start);
  gain.gain.setTargetAtTime(0, start + 0.11, 0.01);
  gain.connect(context.destination);
  for (const frequency of tones) {
    const oscillator = context.createOscillator();
    oscillator.frequency.value = frequency;
    oscillator.connect(gain);
    oscillator.start(start);
    oscillator.stop(start + 0.15);
  }
}
