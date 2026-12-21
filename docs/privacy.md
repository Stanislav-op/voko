# Data, access and legal requests

What a Voko server stores, who can read it, and what each party could hand over under a court or
police order. It describes the code in this repository; a given server could run changed code (see
[Limits](#limits)). The [README](../README.md#what-it-keeps) has the short version.

## The 12 words

- Your browser makes them: 128 random bits from its secure random generator, written as 12 BIP39
  words (`packages/shared/src/passphrase.ts`).
- They reach the server only when you sign up or log in, over HTTPS (or inside Tor on an onion
  address). The server uses them for that request and doesn't keep or log them.
- The database holds only `HMAC-SHA256(SERVER_PEPPER, words)`, a one-way fingerprint that finds your
  account (`apps/api/src/modules/auth/lookup.ts`). `SERVER_PEPPER` is a secret key in the server's
  settings, not in the database.
- Nothing turns the fingerprint back into words. The only attack is guessing: there are 2^128
  (about 3 × 10^38) possible phrases, far beyond any computer. Without the pepper, a stolen database
  can't even test a guess.
- So nobody, the operator included, can recover lost words. Lose them and the account is gone.
- Your browser doesn't save the words. It keeps a login cookie holding a random token; the server
  stores only the token's SHA-256 hash.

## What is stored

| Data | Where | How long |
| --- | --- | --- |
| Fingerprint of the 12 words | Database | Until the account is deleted |
| Balance, status (active, paused or closed, and why, which can be a note from the operator), and the days the account was made, first topped up and last paid by card | Database | Until the account is deleted |
| Login sessions: token hash and expiry day | Database | Until logout, or the session length (30 days by default) |
| A payment: the account, the amount, the provider's reference, and when it started and was credited | Database | About an hour after the credit; 2 days if never paid; 3 weeks if Stripe is still confirming it |
| Provider notice ids, to skip repeats, and each paid top-up's provider reference (no account) | Database | 7 days |
| Daily totals of money in and out (no account) | Database | Kept, for tax records |
| A live call: the account, the number, its country, price, caller ID, Telnyx's ids for the call, times | Memory | The number until it's dialed; the rest until 10 minutes after the call (up to 5 hours if Telnyx is slow to confirm the end) |
| Accounts under the card limit: what they spent on calls today (one number) | Memory | Until the day ends, or a restart |
| Rate limits: a hash of the IP address, keyed with a random key; per account, a count of top-ups started | Memory | The key is replaced every hour; the counts stay until newer ones push them out, or a restart |
| Error logs, scrubbed of IP addresses, numbers, words, tokens and call ids | Server disk | Rotated, at most 30 MB per service |
| Crypto invoices: amount, time, a random payment id, the transactions that paid it | BTCPay Server's database | Until the operator deletes them |

Deleting your account removes its row, sessions and pending payments at once. Deleted rows can
stay in the database's files until overwritten, and in the operator's encrypted backups for as long
as those are kept (the Privacy page states how long).

## What is never stored

- Your name, email address, phone number or postal address. There are no fields for them.
- The 12 words.
- IP addresses. The web server keeps no access log. For logged-in visitors, the server compares the
  address with public lists of VPN and data-centre addresses, in memory, to warn those who seem to
  have no VPN; the answer isn't kept.
- Call history: nothing about calls is written to disk.
- Call audio. It never passes through the Voko server: it goes between your browser and Telnyx.
- Card details. Stripe's page takes them. Stripe's notice to the server includes your email, and
  can include the name and billing address you entered; the server doesn't store or log them.
- Your microphone's name. The browser would send it to Telnyx with each call; the call page
  removes it.

## What the operator can see

Whoever runs the server can read everything in the table above while it's there. In practice:

- **Accounts:** balances, statuses and day-only dates. No names, no words.
- **Live calls, and by which account.** The number until it's dialed; the rest until 10 minutes
  after the call ends (5 hours at most). After that, or a restart, nothing about the call is left.
- **Recent visitors' IP addresses**, from the rate-limit hashes, while their key is in memory (an
  hour; IPv4 has only about 4 billion addresses to try). The server records no link between an
  address and an account: top-ups are counted per account only, and logins per address only.
- **The phone carrier's records.** Telnyx's portal shows the operator every call: number, caller
  ID, time, duration. It doesn't show the account; the server's memory links a call to an account
  only while it's live and up to 10 minutes after (5 hours at most).
- **Payments.** BTCPay shows every crypto payment. Stripe's dashboard shows card payments with the
  payer's email and the card's brand, last digits and country. Either is tied to an account only
  while the payment row exists (about an hour after the credit), or by matching the day.

The operator can't see the 12 words, who you are, call audio, or calls and payments of an account
beyond those windows. The server keeps no record of your IP address next to your account, though
someone reading its memory live could try to match logins to top-ups by their timing.

## What a legal order could get

### From the operator

- Everything above, as of the moment of the order: for a given account, its balance, status and
  dates, its live calls (and those that ended in the last 10 minutes), and a payment from the last hour.
- Not: who owns an account, its words, an IP address for it, older calls, or older payments
  linked to it.
- Going forward, where the law allows it, an order could force the operator to run changed code
  that records more: IP addresses, the words at login, numbers. Users would not see the change.

### From Telnyx, the phone carrier

- Call records: number called, caller ID, time, duration, the IP address your browser connected
  from, and a random id for the call. No account, no name.
- Like any phone carrier, it can be ordered to listen to or record future calls. Its terms also let
  it analyse calls to detect fraud.
- The IP address leads to your internet provider, and from there to you, unless you used a VPN.

### From Stripe, for card payments

- Your card (which your bank ties to your name), your email, your IP address, the amount, the time,
  and a random id for the payment. No account: the server links the two only for an hour after the
  credit, and keeps the day of the account's last card payment.

### From BTCPay Server

- It runs on the operator's server, so the same as the operator. Bitcoin payments are public on the
  blockchain, and an exchange that sold you the coins may know who you are. Monero hides the sender
  and amount on the chain.
- If you pay with another coin through Trocador (when the operator offers it), Trocador and the
  exchange that does the swap see the coins you sent, the payment address, the amount and your IP
  address, and the exchange can check or hold the payment. Only exchanges Trocador rates A for
  KYC are used. Your account isn't sent to them.

### From the hosting provider

- It can copy the server's disk and memory, so everything the operator holds, the pepper included,
  possibly without the operator knowing.

### From the DNS provider

- If it only answers name lookups: those lookups, which come from your resolver, not from you. No
  traffic passes through it.

### From your internet provider

- That you connected to the Voko server and to Telnyx, when, and how much. Not the content. A VPN or
  Tor hides this.

## Example: tracing a call

1. Someone gets a call. It shows a shared caller ID, or none; either way the phone network traces it
   to Telnyx and the operator's account there.
2. Telnyx gives the time, the browser's IP address and the call id.
3. While the call is live, and up to 10 minutes after it ends (5 hours at most), the server's
   memory links that call id to an account. Later, nothing does.
4. The account has no name: a balance, and the days it was made and topped up. A card payment made
   in the last hour, or on the same day when there are few, can point to a Stripe payment, and
   Stripe to a card.
5. The IP address leads to an internet provider, and to a person, unless a VPN or Tor was in the
   way.

The weak points are the IP address Telnyx sees and a card payment.

## Leaving less behind

- Use Tor or a VPN for the website, and a VPN for calls (Tor Browser can't make calls). For calls,
  use one that carries all your traffic, not only some apps.
- Pay with Monero, or Bitcoin not tied to you, rather than a card.
- Keep the 12 words offline. Delete the account when you're done with it.

## Limits

- Open code shows what Voko does. It can't prove what a given server runs.
- The operator and the hosting provider control the server and can change it.
- Operators: [SELF_HOSTING.md](../SELF_HOSTING.md#backups) covers what backups hold and how to keep
  them safe.
