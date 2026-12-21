# Voko

Anonymous calls in your browser.

Call any phone internationally. Your account is a 12-word passphrase: no email, phone number or
name. Prepaid credit in BTC, XMR and more (cards optional), charged per minute. Open source.
No KYC. Emergency numbers can't be called.

## Stored

- A keyed hash of the passphrase (HMAC-SHA256 with `SERVER_PEPPER`), to find the account.
- The balance, the status (active, paused or closed, and why), and the dates (never times) the
  account was made, first topped up and last paid by card. The last two set the card limits.
- Login sessions: a hash of a random token and the date it expires (30 days on). Never the login
  time. Deleted at logout or expiry.
- A payment being confirmed: the account, the amount, the provider's reference, and when it
  started and was credited. Deleted about an hour after it's credited, after 2 days if never paid,
  up to 3 weeks while Stripe is still confirming it.
- Daily totals of money in and out, with no account attached, for tax records.
- In memory only: each live call. The number is dropped once dialed, the rest (country, price,
  times) 10 minutes after the call ends, or up to 5 hours if the phone network is slow to confirm
  the end.
- In memory only, for accounts under the card limit: what they spent today. A restart forgets it.

## Never stored

- Your name, email, phone number or address. There are no fields for them.
- The passphrase. Your browser makes it; the server sees it only at signup and login.
- A call or payment history: no list of numbers called, or of money added or spent. (The
  operator's Telnyx account keeps call records; see below.)
- IP addresses. The web server logs nothing about visitors. The API logs only failures, scrubbed of
  addresses, phone numbers, passphrases, tokens and call ids. Rate limits use an in-memory hash
  whose key changes every hour.
- Analytics or trackers. Pages load nothing from other sites.

## Who sees what

- **Telnyx**, the phone network: the audio, your IP (from the moment you enter a number), the
  numbers you call, when and for how long. Nothing about your account. Its records stay in the
  operator's Telnyx account. A VPN hides your IP; we highly recommend Mullvad.
- **Stripe**, if cards are on: your card, email (its checkout asks for one), IP and a random payment
  id. Never the account. Voko doesn't store or log the name, email or billing address in Stripe's
  notices.
- **BTCPay Server**, the operator's crypto payment server: the payment, a random id and your IP
  while you pay. On-chain BTC payments are public.
- **The people you call**: a shared caller ID, or no number.
- **The operator** and their host: they could run changed code or read what the server holds. Open
  code shows what Voko does, not what a given server runs.

Details, including what a court or police order could get from each: [docs/privacy.md](docs/privacy.md).

## Check the code

- `apps/api/src/modules/calls/service.ts`: live calls in a `Map`. The number is cleared once
  dialed, ended calls dropped after 10 minutes (5 hours at most while the carrier hasn't confirmed
  the end).
- `apps/api/src/db/schema.ts`: every table and column. Deletions: `apps/api/src/jobs/retention.ts`.
- `apps/api/src/modules/balance/balance.ts`: the balance is the only money record.
- `apps/api/src/logger.ts`: what a log line may hold, and the scrubber run on every line.
- `apps/web/src/lib/phone-line.ts`: the browser's receive-only Telnyx login. No call reports, audio
  only through Telnyx's relay (your local network addresses aren't sent), no reconnect ids kept
  between calls.
- `e2e/privacy.mjs`: loads a Voko server's pages, signs up, and fails on any request to another
  site, a CSP violation, a missing security header or a weak session cookie. Run it with
  `pnpm e2e https://voko.example` after `pnpm install` and `pnpm exec playwright install chromium`.

## More

- [SELF_HOSTING.md](SELF_HOSTING.md): running a server.
- [CONTRIBUTING.md](CONTRIBUTING.md): development setup and the checks a change must pass.
- [docs/privacy.md](docs/privacy.md): what's stored, who sees it, and what a court order could get.
- [SECURITY.md](SECURITY.md): reporting a vulnerability privately.

## License

[GNU Affero General Public License v3.0](LICENSE). If you run a modified version as a network
service, you must offer its users the source code.
