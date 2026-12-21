# Security policy

## Reporting a vulnerability

Please report security problems privately, not in public issues: use GitHub's private
vulnerability reporting (this repository's **Security** tab, then **Report a vulnerability**).

Include what you found, how to reproduce it and what an attacker could do with it. Test on your own
copy ([CONTRIBUTING.md](CONTRIBUTING.md)) with `TELEPHONY_PROVIDER=none` and `FAKE_PAYMENTS=true`:
nothing is dialed or paid. Never dial an emergency number; test the block with `/api/calls/quote`.

**What to expect:** a reply within a week. Confirmed problems are fixed in a
new release, noted in [CHANGELOG.md](CHANGELOG.md), with credit if you want it. Please give us a
reasonable time to fix it before you disclose it. Only the latest release gets security fixes.

## Scope

This repository's code and deployment files. For example: data kept, logged or sent that this page
says isn't; linking an account to its calls, payments or IP address; account takeover; free calls;
getting past the spending or abuse limits, or the emergency and blocked number checks; forged
webhooks. Out of scope: bugs in Telnyx, Stripe, BTCPay Server or other services (report them
there), the known limits below, traffic floods, and attacks that need someone's 12 words or device.

## Threat model

A seized server or database reveals only what the server holds:

- **Database:** per account, a keyed hash of the 12 words (HMAC-SHA256 with `SERVER_PEPPER`), the
  balance, status and reason, and the days (never times) it was made, first topped up and last paid
  by card. Each open session's token hash and the day it expires. Anonymous daily totals. Payments being
  confirmed (account, amount, times, provider's reference), deleted about an hour after credit or
  after 2 days unpaid (up to 3 weeks while Stripe is still confirming one). On a quiet server, those days and a balance may still tie an account to a payment.
- **`.env` and volumes:** `SERVER_PEPPER`, which ties a phrase found elsewhere to its account; the
  Telnyx, Stripe and BTCPay keys, which can read what those services keep; the TLS and onion keys.
- **Memory**, if copied while the API runs: live calls (the number only until it's dialed), kept
  until 10 minutes after they end (5 hours at most), and, for accounts under the card limit, what
  they spent today. Nothing about older calls. A restart clears it.

It never holds the 12 words (it sees them only at signup and login), your name, email address or
phone number, card details, call audio, call or payment history, or IP addresses in the database
or API logs. Rate limits keep only a keyed hash of the address in memory, with a new key each
hour; top-ups are counted per account, never per address, so memory holds no pair of the two.

**Telnyx** sees your IP address, the numbers you call, when and for how long, and the audio;
**Stripe**, your card, email and IP address; **BTCPay Server**, the payment and your IP address
(on-chain Bitcoin payments are public). All three get random ids, never the account. **The people
you call** see a shared caller ID, or none.

Known limits:

- A VPN hides your IP address from Telnyx, which sees it from the moment you enter a number to
  call, as long as it carries all your traffic: the browser reaches Telnyx's relay over every
  network connection it has. Nothing hides the numbers you call from it. Logged-in visitors whose
  address isn't on public lists of VPN and data-centre addresses (downloaded daily from GitHub and
  Mullvad, see `VPN_LISTS`) get a warning. It's a guess: a VPN missing from the lists looks like
  none, and a VPN browser extension passes the check while calls can still leave without it.
- A compromised server, a dishonest operator or the hosting provider can record anything from then
  on (the 12 words at login, numbers, IP addresses) and serve changed web code. Open code shows
  what Voko does, not what a given server runs.
- Telnyx can't turn off emergency dialing. A browser's own emergency call through its receive-only
  login is refused only because no number on the operator's Telnyx account has emergency service
  and the connection doesn't override the caller ID; the API refuses to start otherwise, and
  checks again every few minutes, pausing calls while either is wrong. This was
  tested with Telnyx's 933 test line, never with a real emergency number.
- Live calls, rate limits and the anti-bot keys exist in one API process, so run exactly one. A
  restart resets the limits, and a crash loses live calls (they go unbilled).
- All onion visitors reach the API from the Tor daemon, so they would share one set of limits that
  one of them could use up for everyone. Their signups and logins aren't counted instead: each still
  needs a solved anti-bot check, and Tor's proof-of-work defence slows floods.
- Deleted rows can linger in Postgres's files, its write-ahead log and backups. Run the server on
  an encrypted disk.
