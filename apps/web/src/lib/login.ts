/** Drops bare numbers, as copied along with the numbered word list ("1 magic 2 cement…"). */
export const withoutNumbers = (raw: string): string =>
  raw
    .split(/\s+/)
    .filter((token) => !/^\d+[.)]?$/.test(token))
    .join(' ');

/** Where to go after logging in: a path on this site from `?next=`, else the account page. */
export function nextPath(search: string): string {
  const next = new URLSearchParams(search).get('next');
  return next && /^\/(?![/\\])/.test(next) ? next : '/account';
}
