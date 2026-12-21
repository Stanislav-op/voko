# Changelog

All notable changes to this project are documented in this file. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2026-12-21

### Added

- Monorepo with the API (Fastify on Node 22), the web app (React, Vite, Tailwind) and shared code;
  `pnpm dev` sets up a local copy on its first run (settings and database) and reloads pages as you
  save.
- API health endpoint at `/api/health`. API responses are never cached.
- Logging that never records IP addresses, phone numbers, passphrases, session tokens or call ids:
  requests aren't logged one by one, only failures (with the route pattern, never the URL), and
  every string in a log line is scrubbed before it is written, also behind escapes such as a
  newline, in grouped or encoded numbers and in phrases split into lists. Background jobs log
  their results only at debug level. Errors at startup and unexpected crashes go through the same
  scrubbing, and a crash ends and bills live calls before the process exits.
- Continuous integration that lints, type-checks, tests and builds every pull request, and fails
  on a known vulnerability in what ships. Weekly dependency updates (Dependabot), each release at
  least a week old; pnpm refuses packages younger than a week, packages whose publishing became
  less trustworthy, and dependencies from outside the registry.
- Postgres schema with migrations: accounts, sessions, rates, payments being confirmed, and
  anonymous daily revenue totals for tax records.
- Almost nothing is kept. Calls are never written to disk: while a call happens the server holds it
  in memory only, forgets the number as soon as it's dialed and the rest 10 minutes after the call
  ends, and stopping the server ends and charges live calls first. There is no call history and no
  record of what was added or spent: a payment's details go about an hour after the credit is added (2
  days if it's never paid, up to 3 weeks while Stripe is still confirming it), and account dates keep only the day. Nothing about past
  calls is kept, not even for limits; only accounts under the card limit have one number in memory,
  what they spent today.
- Balances that cannot overspend: each change locks the account, a balance can never go negative,
  and top-ups and call charges are applied only once. Every database statement gives up after 10
  seconds, so a stuck database makes requests fail rather than hang.
- Rates imported from a carrier CSV, with longest-prefix matching, markup, a fixed per-minute
  platform cost, a minimum price, prices rounded up to whole cents (`PRICE_STEP_USD`), and
  per-destination billing increments (60/60 by default), counted from the minimum as carriers
  count them (with 20/6, a 21-second call is billed as 26 seconds).
  Telnyx's downloadable rate deck imports as is: prefix lists, ranges written with X for any digit,
  billing intervals, per-call fees, Exact Match rows, and prices that depend on the caller's
  number (the import asks Telnyx which numbers you have and prices each one, including the
  carrier's "local" prices for calls within a number's own country; when numbers in one country
  are priced differently, every destination gets the highest of their prices). Calls go out only
  from the numbers the rates were imported for: one added later is unused, and the API logs an
  error at startup and daily, until the rates are imported again. The import refuses to run while
  Telnyx lists no numbers, rejects rows with extra columns (such as a price with a decimal comma)
  or prefixes with spaces, refuses a file that leaves a country without rates, and needs `--force`
  to replace the rates with under half as many. Rates more than 30 days old are warned about at
  startup, daily, and in `rates:lookup` and `stats`.
- Shipped lists of blocked destinations (premium-rate, satellite and high-risk ranges) and of
  emergency numbers, which are always refused, also when typed as "1-911" or after a star code.
  Premium-rate, shared-cost, personal, pager, voicemail and non-geographic numbers are refused in
  every country by their number type (UK 03 numbers excepted), and so is any destination the
  carrier charges more than `MAX_COST_PER_MIN_USD` for (default $1.00 a minute, per-call fees
  included); those are hidden from the rate card too. A gitignored
  `config/blocked-prefixes.local.txt` blocks numbers you don't want in a public repository.
- Admin command line: rate import and lookup, account details, credit and debit, ban and unban,
  flagged accounts, stats, and a CSV export of the daily totals. Credit added with `credit` counts
  as a top-up, so the account can call. `debit` first pauses the account for a minute so the API
  ends and bills a call in progress (two `debit` runs keep it paused until both end), `ban` ends
  one too.
  Amounts must be above zero, need `--force` above $1,000, and can't push a balance past what is
  stored exactly. If the database connection drops during `credit` or `debit`, the command says
  the change may have been made and to check the account first. Impossible dates are refused, and
  `--help` never runs a command.
- Anonymous accounts: sign up with a 12-word phrase and nothing else. The server stores only a
  keyed hash of the phrase; it never stores or logs the phrase itself.
- Login with the phrase, however it's typed (case, spacing and look-alike characters are
  normalized), with clear messages for typos and wrong word counts.
- Sessions in an HttpOnly, Secure, SameSite=Strict cookie that expire after 30 days; only a hash of
  the session token is stored, with the day it expires, never the time of the login. Log out, or
  log out everywhere at once (which also ends a call in progress). A logout that fails says so.
- Self-hosted ALTCHA proof-of-work on signup and login, with replay protection, and rate limits
  per client address bucket (IPv6 by /64) that never hold the address itself: a keyed hash whose
  key is replaced every hour. An attempt counts only once its anti-bot check is solved, so nobody
  can use up others' allowance for free, and responses carry no rate-limit counters.
  `TRUST_PROXY` accepts only values that work (a hop count of 1 or more, true, false, or proxy
  addresses), since one that trusts nobody would put every visitor in one bucket.
- Protection against cross-site requests: every change must come from the site's own pages.
- Account page data, and immediate deletion of the account and all its data.
- The server refuses to start with a different SERVER_PEPPER than its database was created with,
  which would otherwise lock every account out, or with any pepper when a database that has
  accounts has lost its record of the right one. In production it also refuses plain http
  addresses other than an onion address in `PUBLIC_ORIGINS`.
- The API's database login is checked at startup for more than reading and writing rows:
  superuser, role memberships, creating roles or schemas, owning tables, truncating or adding
  triggers, saved session settings and server-setting grants. Dates are read the same whatever
  the database's settings, a failing statement's values never reach the database's log, and a
  dropped database connection no longer stops the API.
- Web app in the manner of a classic nonprofit site: a violet strip with the name, tabs, a white
  page, short ruled sections and ruled boxes, with self-hosted Source Sans 3 for text and
  Atkinson Hyperlegible Mono for the 12 words and numbers (easy-to-tell-apart characters),
  loading nothing from third parties:
  - a start page that says plainly what Voko is (private calls in your browser, open source, no ID), with
    the dialer shown on a phone, the price of a call to a chosen country, what it does, who uses it
    (from calling home to whistleblowers and survivors of abuse), a diagram of who a call passes
    through and what each of them sees, what we keep, and an invitation to check the source code;
  - a "How it works" page: the 12 words (with an example phrase), adding credit and its limits,
    calling (with the same who-sees-what diagram), and how to hide your IP address with a VPN such
    as Mullvad;
  - a rate card per country, with billing increments;
  - signup in four steps: the phrase is made in the browser, shown once with copy and download,
    checked with three random words, then created after an in-browser anti-bot puzzle. Leaving
    or reloading before the end asks first; if Copy was used, creating the account clears the
    phrase from the clipboard; Back after signup never shows the words again; and a retry after a
    lost response says the account exists and to log in;
  - a VPN recommendation (Mullvad VPN) that signup and login ask you to confirm: the phone network
    sees the IP address calls come from, and a VPN app for the whole device hides it, while a browser
    extension or split tunneling may not;
  - a full-screen warning after login when your address isn't on public lists of VPN and
    data-centre addresses: it explains how, without a VPN, a court order to the phone network and
    your internet provider could link you to your calls. "Check again" looks again after you turn a
    VPN on. The server downloads the lists daily and compares addresses in memory only;
  - login with the phrase, with hints for missing or misspelled words; it accepts the word list
    pasted with its numbers (which aren't copied anyway), and returns to the page that asked for it;
  - an account page with balance, account reference, log out and log out everywhere, and account
    deletion behind a typed confirmation, then a confirmation on the start page;
  - a brief connection problem doesn't log you out: the site keeps trying and says it can't reach
    the server. A page that fails to load (an old tab after an update, for example) offers Reload
    instead of a blank screen, and an anti-bot check that can't start offers Try again;
  - "Log in" in the header at every width, keyboard focus on each signup step's heading;
  - questions and answers, and template Terms of Service, Privacy Policy and Acceptable Use pages
    with highlighted placeholders, filled in from settings (`OPERATOR_*`, `LEGAL_UPDATED`), the
    emergency-call warning, and an honest list of what the phone network and payment providers can
    see. The "template" notice goes once every detail is set. The terms promise that Voko never asks
    for ID: not to sign up, add credit, call or get a refund;
- Public API endpoints for site settings and the rate card, cached for five minutes (the price
  overview and each country's prices are worked out at most that often, so they can't be used to
  load the server) and compressed; personal endpoints are never cached or compressed. Webhook
  bodies are limited to 64 KB (Telnyx) and 128 KB (payments).
- `OPERATOR_NAME`, `OPERATOR_CONTACT`, `OPERATOR_JURISDICTION` and `SOURCE_URL` settings. A setting left empty
  (`NAME=`) counts as unset. `OPERATOR_JURISDICTION` is optional once `OPERATOR_NAME` is set: the Terms page then
  leaves out "registered in".
- Top-ups with BTCPay Server (Bitcoin, Lightning and whatever else the store offers) and Stripe
  Checkout (cards, marked as not anonymous), each switched on in the settings. Amount presets, a custom amount between the
  minimum and maximum, and a return page that waits for the payment to confirm (logging in again
  if needed), with the button working again after going Back from checkout. When the BTCPay
  store takes Monero (`BTCPAY_MONERO=true`), the top-up page recommends it, since its payments
  aren't public.
- Credit is added only from signed payment notifications, once, and only when the amount matches
  what was asked for. BTCPay invoices are re-read from the server before crediting, and visitors on
  the onion site pay through BTCPay's onion address.
- Stripe and BTCPay get a random payment number, never the account. Stripe refunds and disputes
  of this service's payments (not other apps' on the same Stripe account) go into the daily
  totals; nothing links a payment to an account, so credit is only taken back by hand (`debit`,
  before refunding) when the person asks for a refund. Money paid for a top-up after its account
  was deleted or the top-up was cleaned up shows in the totals as "unclaimed".
- BTCPay invoices must be paid in full and stop taking payments well before an unpaid top-up is
  deleted, and are settled after one confirmation, whatever the store's own settings say. A
  payment that still arrives too late, or after its account was deleted, is logged as a warning
  instead of passing unnoticed. Top-ups still pending (or expired) after 15 minutes are checked
  with BTCPay every 10 minutes, each on its own, so a payment whose notice was missed (the server
  was down for longer than BTCPay retries) is still credited, also when it was paid late.
- In production the server refuses Stripe test keys, and it ignores Stripe events from the other
  mode than its key: Stripe's public test cards can never add real credit.
- A daily spending limit after card payments (which can be reversed for months), lower in the
  first days, counted in whole days so a late-evening top-up gets them all; crypto payments have no limit. The top-up page states the limit before you pay, and
  the account page shows the current one.
- An "Add credit" button on the account page. The start page names only the payment methods
  this server has switched on, and its lowest top-up.
- Clean-up job every 5 minutes: expired sessions, credited or abandoned payments and old webhook
  records are deleted. The daily revenue totals are kept.
- Docker setup: one `docker compose up` runs Postgres, the API, the web app and Caddy, with
  automatic HTTPS (other names, such as www, can redirect to the site), strict security headers (CSP, HSTS, no referrer) and no logs of visitors: no
  access logs, and none of Caddy's error lines either, which would record the address and URL of
  requests made while the API restarts. Container logs are rotated. No container runs as root or
  keeps a Linux capability, and none can change its own files. Migrations run in their own step,
  before the API, with the only login that can change the schema: the API's can only read and
  write rows (the API refuses to start with more), only the API reaches the database, the
  database can't reach the Internet, and its superuser can't log in over the network. Postgres,
  the API and the web app have health checks. Each service has memory and process limits and
  its own network: the web container and the onion service reach only Caddy. Slow requests are
  cut off (10 s for headers, 30 s for a body), Caddy's own error pages carry the security headers,
  requests for other host names get no answer, and a missing build file is a 404 rather than the
  app page. Postgres doesn't log failing statements or their details. Images are pinned by digest,
  the API image has no package managers, and the web build ships the licences of the code it
  bundles (`/licenses.md`).
- Optional onion site (`--profile onion`), served without HSTS. All its visitors arrive from the
  Tor daemon, so their signups, logins and anti-bot challenges aren't counted in a shared rate-limit
  bucket that one visitor could use up for everyone.
  Its login cookie isn't marked https-only (Tor encrypts the connection), so logging in also works
  in Brave's Tor windows. The footer shows its address, and with `ONION_ADDRESS` set the https site
  sends `Onion-Location`, so Tor Browser and Brave offer it; their onion button opens the
  onion site's start page.
  Tor's proof-of-work defence and a per-circuit stream limit protect it from floods, it works on
  IPv6 Docker networks, and every update installs the newest Tor. Browsers that don't treat it as
  secure (Onion Browser, for one) are told to use Tor Browser or the https address before signing
  up or logging in. Its start page says it's for creating an account and adding credit, not for
  calling, and links to the https site for calls.
- `BTCPAY_LIGHTNING`: the site names Lightning only when the BTCPay store takes it.
- The top-up page lists Monero, Bitcoin (or Lightning) and other coins as separate options, and
  the BTCPay invoice takes only the chosen coin.
- `BTCPAY_ALTCOINS`: an "Other coins" option (ETH, USDT and more) that sends the visitor to
  Trocador's AnonPay page to swap them into the invoice's Bitcoin, using only exchanges Trocador
  rates A for KYC. The page says an outside exchange can check or hold a payment and that
  Monero is the better choice, and the privacy policy lists Trocador. Crypto invoices stay open
  for 2 hours, so a swap still arrives in time.
- The top-up page shows the daily limits table only when card payments are offered.
- BTCPay Server can run on the same server, behind the same Caddy, with no ports of its own
  (`deploy/btcpay/`, `BTCPAY_DOMAIN`); the self-hosting guide has the steps.
- `docs/privacy.md`: how the 12 words are protected, what is stored where and for how long, what
  the operator can see, and what a court or police order could get from each party.
- A privacy check that loads every page of a running instance, signs up and loads the account's
  pages, and fails on any request to another site, any WebSocket, any CSP violation, a missing
  security header, a weak session cookie or an https site that passes on the onion site's marker
  header; it runs in CI against freshly built images.
- Settings for top-up limits and presets, daily caps, BTCPay, Stripe,
  the top-up rate limit (per account), and a development-only test
  payment method that the server refuses in production.
- Calling, server side, with Telnyx (`TELEPHONY_PROVIDER=telnyx`):
  - the browser logs in with a one-off credential that can only receive calls; the server rings it,
    then dials the number and joins the two, so the browser never places a call or picks the
    caller ID itself. At startup the server checks that the Telnyx connection the browsers log in
    to can't place calls, that it doesn't override the caller ID and has no numbers, and that no
    number on the account has emergency service (Telnyx can't block emergency calls, but refuses a
    browser's own attempt without it), and refuses to run otherwise;
  - every check runs before the first ring: the account has paid at least once and isn't paused or
    closed, the number is valid, not an emergency number, not blocked and priced, one call at a
    time, the daily limit for card payments, and enough credit;
  - each call is cut off by the phone network when the credit set aside for it runs out, a few
    seconds before a new billing step would start;
  - billing from the moment the other side answers, in the destination's billing steps, never more
    than the credit set aside or the balance; nothing is charged for calls that aren't answered.
    An answer whose notice arrives late, even after the call was closed or while its hang-up is
    being billed, is still billed, and a call closed on our side (a time limit, a pause, a stop) is
    billed again to the carrier's real end, refunding any difference (`call_refund` in the totals);
  - the browser can log in when the dialer opens, so calls start sooner; each login serves one call
    and is deleted as soon as the call connects. Only an account with credit for a call gets one,
    and opening the dialer and calling share one per-minute allowance;
  - key presses on the call screen reach the other side (for phone menus);
  - people who call one of the caller-ID numbers back hear a short message (`CALLBACK_MESSAGE`),
    within a rate limit; their number is never stored;
  - signed Telnyx webhooks only, each applied once, in any order (a repeat that arrives while the
    first is still being handled is asked to retry);
  - background jobs end calls whose events never arrive (not while the destination still rings)
    and bill calls of accounts that were banned or paused at once, retry hang-ups and login
    deletions the carrier refused, hang up a destination dialed after its dial failed on our side,
    and delete leftover credentials, however many;
  - the server refuses to start if its clock is more than 30 seconds off Telnyx's, or its Telnyx
    setup is unsafe, and checks both again every few minutes, pausing calls while either is wrong;
    it logs a correctly signed Telnyx or Stripe webhook refused for its time;
  - deleting an account hangs up its calls, also one started while it was being deleted;
  - while the server stops it takes no new calls, and it bills every live one before it exits; a
    database connection that drops no longer stops it (which would have lost live calls);
  - the account page never shows the operator's notes.
- Settings for the call limits, caller ID (shown or withheld), ring time and the
  longest call. Calls go out from every number assigned to the Telnyx Call Control application:
  nothing to list in the settings. Each call is priced by the number it goes out from, by default
  the cheapest one for that destination, so adding numbers in more countries never raises prices.
- The questions page says plainly that the phone network can hear calls, and points to Signal for
  conversations that must stay private.
- Calling from the browser, on a "Make a call" page:
  - pick a country (with flags and its price per minute from the number you call from; it starts
    on the browser's country, or the US), which sets the country code in its own
    box (typing another code there, or an international number with "+" or "00", switches the
    country), or type an international number (with "+", "00" or "011"), and which
    country's number the people you call see (countries without one are greyed out). "Cheapest for
    this number" is the default, each country shows its price for the number you typed, and a
    country that can't call it falls back to the cheapest. The number is checked as you type,
    emergency numbers are refused with a clear warning, and the price per minute, the billing steps
    and how long your credit lasts appear next to the Call button; on a laptop the whole dialer fits
    on one screen, as do the top-up form and the account page apart from account deletion;
  - the call screen shows the status, the talk time, the cost so far, a warning when less than a
    minute of credit is left, mute, a keypad for phone menus (with the usual key beeps) and hang
    up, then the final cost;
  - the browser logs in to the phone network only once a callable number is entered (the dialer
    says so above the number field, so a VPN can be turned on first), never sends call reports,
    sends the audio only through Telnyx's relay (also over port 443 on networks that allow only
    that), so the device's local and other network addresses aren't shared, never sends the names
    of the microphone or camera, hangs up any call it didn't ask for, and forgets the network's
    reconnect ids after every call, so calls from the same tab can't be linked by them;
  - clear messages for a blocked microphone, a browser without WebRTC (such as Tor Browser), a
    browser that blocks site data and a network that blocks calls; the call screen never piles up
    status requests on a slow connection;
  - if the browser's line drops, the call page tells the server, so the call ends and is billed to
    that moment even when the phone network's own notice is lost;
  - a "Call" button in the header and "Make a call" on the account page.
- The privacy policy and FAQ say exactly what is kept and who sees it: the account's status and
  its reason, the day a login expires, that the operator's phone network account keeps a record of
  each call, when a payment's details are deleted, that deleted data can linger in the database's files until
  overwritten and in encrypted backups (`BACKUP_RETENTION_DAYS`), that the phone network sees your
  IP address from the moment you enter a number, that Stripe or BTCPay sees it when you pay, and
  what Stripe's checkout may send (name, email, billing address), which the server never keeps.
- Documentation: a README that says what is kept, what is never kept and who sees what, with the
  files to check; `SELF_HOSTING.md`, the operator's checklist (Telnyx, BTCPay, Stripe, backups,
  updates, the privacy check); `docs/oracle-cloud.md`, a step-by-step guide to a free Oracle Cloud
  server; `SECURITY.md`, how to report a vulnerability and the threat model;
  and `CONTRIBUTING.md`, development setup, conventions and adding a provider.
