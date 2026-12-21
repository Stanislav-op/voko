# Voko

Call any phone from your browser, without giving your name.

Voko is a prepaid calling service in the browser. Your account is 12 random words, with no email,
phone number or name. You add credit with Bitcoin, Lightning, Monero or a card and call phones around the
world. It can't call emergency numbers.

Calling services usually want your email, phone number and card, and keep your call history. Voko
keeps as little as it can, says plainly what others can still see, and lets you check the code.

## What it keeps

- A keyed hash of the 12 words (HMAC-SHA256 with `SERVER_PEPPER`), to find the account.
- The balance, the status (active, paused or closed, and why), and the days (never the times) the
  account was made, first topped up and last paid by card. The last two set the spending limits.
- Login sessions: a hash of a random token and the day it expires (30 days on), never the login
  time. Deleted at logout or expiry.
- A payment while it's being confirmed: the account, its amount, the provider's reference and when
  it started and was credited. Deleted about an hour after the credit is added, or after 2 days if
  it's never paid (up to 3 weeks while Stripe is still confirming it).
- Daily totals of money in and out, with no account attached, for tax records.
- In memory only: each live call. The number is dropped once it's dialed; the rest (its country,
  price and times) 10 minutes after the call ends, or up to 5 hours if the phone network is slow
  to confirm the end.
- In memory only, for accounts under the card limit: what they spent today. Nothing about past
  calls otherwise. A restart forgets it.

## What it never keeps

- Your name, email address, phone number or postal address. There are no fields for them.
- The 12 words. Your browser makes them; the server sees them only when you sign up or log in.
- A history of calls or payments on its disk: no list of numbers called, or of money added or
  spent. (The operator's Telnyx account does keep call records; see below.)
- IP addresses. The web server logs nothing about visitors, the API logs only failures (each line
  scrubbed of addresses, phone numbers, phrases, tokens and call ids), and rate limits use an
  in-memory hash whose key changes every hour.
- Analytics or trackers. Pages load nothing from other sites.

## What others can still see

- **Telnyx**, the phone network: the call audio, your IP address (the browser connects to it from
  the moment you enter a number to call), the numbers you call, when and for how long, but nothing
  about your account. Its records are in the operator's Telnyx account. A VPN hides your IP.
- **Stripe**, for cards: your card, email address (its checkout asks for one) and IP address, and a
  random payment id, never the account. Voko doesn't store or log the email, name or billing
  address in Stripe's notices.
- **BTCPay Server**, the operator's crypto payment server: the payment, a random id for it and
  your IP address while you pay. On-chain Bitcoin payments are public.
- **The people you call**: a shared caller ID, or no number.
- **Whoever runs the server**, and its hosting provider, could run changed code or read what the
  server holds. Open code shows what Voko does, not what a given server runs.

The details, including what a court or police order could get from each: [docs/privacy.md](docs/privacy.md).

## Check it yourself

- `apps/api/src/modules/calls/service.ts`: live calls in a `Map`, the number cleared once dialed,
  ended calls dropped after 10 minutes (5 hours at most while the carrier hasn't confirmed the end).
- `apps/api/src/db/schema.ts`: every table and column. Deletions: `apps/api/src/jobs/retention.ts`.
- `apps/api/src/modules/balance/balance.ts`: the balance is the only money record.
- `apps/api/src/logger.ts`: the fields a log line may hold, and the scrubber run on every line.
- `apps/web/src/lib/phone-line.ts`: the browser's receive-only Telnyx login: no call reports, audio
  only through Telnyx's relay (so your local and other network addresses aren't sent), and no
  reconnect ids kept between calls.
- `e2e/privacy.mjs`: loads the main pages of a Voko server, signs up, and fails on any request to
  another site, a CSP violation, a missing security header or a weak session cookie. Run it with
  `pnpm e2e https://voko.example` after `pnpm install` and `pnpm exec playwright install chromium`.

## More

- [SELF_HOSTING.md](SELF_HOSTING.md): running a server.
- [CONTRIBUTING.md](CONTRIBUTING.md): development setup and the checks a change must pass.
- [docs/privacy.md](docs/privacy.md): what's stored, who can see it, and what a court order could
  get.
- [SECURITY.md](SECURITY.md): reporting a vulnerability privately.

## License

[GNU Affero General Public License v3.0](LICENSE). If you run a modified version as a network
service, you must offer its users the source code.
