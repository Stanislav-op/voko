# Running a Voko server

A checklist for the operator, not a tutorial. `.env.example` explains every setting.

## Requirements

- A Linux server with Docker and Docker Compose, and ports 80 and 443 open. For a free one, see
  [docs/oracle-cloud.md](docs/oracle-cloud.md).
- A domain pointing straight at the server, with no CDN or proxy in front (on Cloudflare, set the
  record to "DNS only"): otherwise the proxy sees all traffic and every visitor shares its IP
  addresses for the rate limits. Caddy gets its TLS certificate by itself.
- A Telnyx account for calls, and BTCPay Server, Stripe or both for payments.
- For the privacy check below, on your own computer: Node 22.18 or newer, and pnpm.
- Full-disk encryption, with swap off or encrypted: deleted database rows stay in Postgres's files
  until they are overwritten, and swap could hold what is kept only in memory.
- No AAAA (IPv6) record unless Docker on the server has IPv6 set up: otherwise every IPv6 visitor
  reaches the API from one internal address, and they all share one set of rate limits.
- The clock kept in sync (systemd-timesyncd or chrony; most server images have one on): the API
  refuses to start more than 30 seconds off Telnyx's clock, and pauses calls if it drifts that far
  later. It refuses Telnyx webhooks more than 5
  minutes off, and Stripe webhooks once the clock is more than 5 minutes fast.

## Configuration

- Copy `.env.example` to `.env`, fill it in and make it readable only by you (`chmod 600 .env`):
  it holds every secret. Never commit it.
- Generate the secrets: `POSTGRES_PASSWORD`, `DB_OWNER_PASSWORD` and `DB_API_PASSWORD` each with
  `openssl rand -hex 24`, and `SERVER_PEPPER` with `openssl rand -base64 32` (at least 32 random
  bytes, base64). Set them all before the first start: the database's logins are created with it.
  Set the pepper once and never change it. The other secrets come from Telnyx, BTCPay and Stripe.
- Set `DOMAIN` and `PUBLIC_ORIGINS` (`https://<domain>`, plus the onion address if you run one).
  To send `www.<domain>` to the site too, give it a DNS record as well and set
  `REDIRECT_DOMAINS=www.<domain>`.
  `docker-compose.yml` sets `NODE_ENV`, `DATABASE_URL`, `API_HOST` and `API_PORT` for you.
- Set the `OPERATOR_*` settings and `LEGAL_UPDATED` for the Terms and Privacy pages (see
  `.env.example`). Have those templates reviewed for your country. Set `SOURCE_URL` to the code of
  the version you run: the AGPL requires offering it to your users.
- The API checks every setting when it starts. If it keeps restarting, `docker compose logs api`
  says what's wrong.

## Telnyx

- **Account:** the Verified tier. On Paid, Telnyx starts every call with an automated-call notice
  and allows only 10 calls an hour and 100 a day.
- **Credentials SIP connection**, for the browsers: SIP URI calling **internal**, **no** outbound
  voice profile, outbound call parking **off**, caller ID override **empty**, and no numbers
  assigned. Browsers log in to it only to receive the server's calls. Use it for nothing else. Its
  ID goes in `TELNYX_CREDENTIAL_CONNECTION_ID`. The API checks these settings when it starts and
  refuses to run without them.
- **Call Control (Voice API) application:** webhook URL `https://<domain>/api/webhooks/telnyx`,
  webhook API version 2, and an outbound voice profile that allows only the countries you offer,
  with a daily spend limit and a channel limit. Its ID goes in `TELNYX_CALL_CONTROL_APP_ID`.
- **Keys:** the API key goes in `TELNYX_API_KEY`, the public key for webhook signatures in
  `TELNYX_PUBLIC_KEY`. Then set `TELEPHONY_PROVIDER=telnyx`.
- **Emergency service (E911):** keep it **off** on every number in this Telnyx account. See
  "Emergency calls" below; the API refuses to start otherwise.
- **Numbers:** assign them to the Call Control application (the portal can assign many at once);
  calls go out from every active one, read when the API starts. Telnyx prices some destinations by
  the caller's number (from a US number, Italian mobiles cost several times more than from a UK or
  EU one), so the import keeps prices for each country you have numbers in, and each call is
  priced by the number it goes out from: by default the cheapest of yours for that destination (on
  a tie, one from the destination's country). With numbers in more than one country, callers can
  pick which country's number to call from, at that number's price. People who call one back hear
  `CALLBACK_MESSAGE`.

### Key presses in Telnyx's logs

Turn on the application's `redact_dtmf_debug_logging`, or Telnyx's debug logs keep the keys people
press, PINs included. Only the API can change it. Once Voko is running, run this once in its folder
(it reads `TELNYX_API_KEY` and `TELNYX_CALL_CONTROL_APP_ID` from `.env`); it prints "Done" when the
setting is on:

```bash
docker compose exec api node --input-type=module -e '
const url = `https://api.telnyx.com/v2/call_control_applications/${process.env.TELNYX_CALL_CONTROL_APP_ID}`;
const headers = { Authorization: `Bearer ${process.env.TELNYX_API_KEY}`, "Content-Type": "application/json" };
const call = async (method, body) => {
  const res = await (await fetch(url, { method, headers, body: body && JSON.stringify(body) })).json();
  if (!res.data) { console.error("Telnyx said:", JSON.stringify(res.errors ?? res)); process.exit(1); }
  return res.data;
};
const before = await call("GET");
const after = await call("PATCH", { application_name: before.application_name, webhook_event_url: before.webhook_event_url, redact_dtmf_debug_logging: true });
const changed = Object.keys(before).filter((k) => !["redact_dtmf_debug_logging", "updated_at"].includes(k) && JSON.stringify(before[k]) !== JSON.stringify(after[k]));
console.log(after.redact_dtmf_debug_logging === true && !changed.length ? "Done: Telnyx now hides key presses in its debug logs." : { redact_dtmf_debug_logging: after.redact_dtmf_debug_logging, changed });
'
```

### Rates

Download the rate deck from the portal (Billing → My Pricing → Global Conversational, CSV). Assign
your numbers first: some rows apply only to certain callers' numbers, and the import asks Telnyx
which numbers you have. Once the server runs, preview the import, then import:

```bash
docker compose exec -T api node src/cli.ts rates:import /dev/stdin --dry-run < rates.csv
```

```bash
docker compose exec -T api node src/cli.ts rates:import /dev/stdin < rates.csv
```

- Numbers without a rate can't be called. Calls go out only from the numbers the rates were
  imported for: after adding or removing numbers, import again, then restart the API (until then a
  new number is unused and the API logs an error). Import again too when Telnyx changes its
  prices; the API warns once the rates are more than 30 days old. With Telnyx set up, the import
  refuses to run until a number is assigned to the Call Control application.
- The import refuses a file that would leave a country without rates. Replacing the rates with
  under half as many rows needs `--force`.
- Destinations Telnyx charges more than `MAX_COST_PER_MIN_USD` for (default $1.00 a minute) are
  refused, and so are premium-rate, shared-cost and similar number types in every country.
- To block a number without publishing it (someone being harassed, for example), add its digits
  to `config/blocked-prefixes.local.txt`, one per line, then run
  `docker compose up -d --build api`. Git ignores that file.
- `docker compose exec api node src/cli.ts help` lists the other admin commands.
- Admin commands stay in your shell history. To see why someone can't call a number, look up
  another number in the same range, not theirs.

## Emergency calls

- The app refuses every number in `config/emergency-numbers.txt` (112, 911, 999 and more), in
  every country. Add any your users need, then rebuild with `docker compose up -d --build`.
- Telnyx can't turn off emergency dialing. A tampered browser can try to call an emergency number
  through its receive-only login, and Telnyx refuses the call only because none of your numbers
  has emergency service (E911) on and the browsers' connection doesn't override the caller ID.
  Keep both that way; the API checks them when it starts and every few minutes, and pauses calls
  while either is wrong.
- Telnyx's 933 test line confirmed the refusal ("404 Invalid caller ID number for emergency
  services"). Never test with a real emergency number.

## BTCPay Server

- **Store:** the top-up page offers Monero, Bitcoin (on-chain and Lightning) and other coins as
  separate options, and each invoice takes only the chosen coin. Its ID goes in
  `BTCPAY_STORE_ID`, the server's public URL in `BTCPAY_URL` (checkout links are built from it)
  and, if it has one, its onion address in `BTCPAY_ONION_URL`. If the store takes Monero, set
  `BTCPAY_MONERO=true`: the top-up page then recommends it, since its payments aren't public. If it
  takes Lightning, set `BTCPAY_LIGHTNING=true`, so the site names it. To take other coins
  (ETH, USDT and more), set `BTCPAY_ALTCOINS=true`: that option sends the visitor to
  Trocador's AnonPay page, which swaps their coins into the invoice's on-chain Bitcoin amount
  using only exchanges Trocador rates A for KYC. No BTCPay plugin is needed.
- **API key** (Account > Manage account > API keys): for that store, with only
  `btcpay.store.cancreateinvoice` and `btcpay.store.canviewinvoices`. Don't leave the permissions
  empty: that can mean full access. It goes in `BTCPAY_API_KEY`.
- **Invoices** must be paid in full, expire after 2 hours (time for a swap from another coin) and
  take payments for a day after that, whatever the store's own settings say: a later payment
  would find no top-up to credit.
- **A payment that came too late** (after the invoice stopped taking payments) adds no credit. The
  top-up pages tell the customer to email you their account reference and the checkout link. The
  link holds the invoice ID, which only the payer has, so nobody can claim someone else's payment.
  Find the invoice in BTCPay, check what it received, then add it:
  `docker compose exec api node src/cli.ts credit <account-id> <usd>`.
- **Webhook** (Store settings > Webhooks): URL `https://<domain>/api/webhooks/btcpay`, events
  `InvoiceSettled`, `InvoiceExpired` and `InvoiceInvalid`. Its secret goes in
  `BTCPAY_WEBHOOK_SECRET`. Then set `BTCPAY_ENABLED=true`.

### BTCPay Server on this server

BTCPay can run next to this app, with this app's Caddy serving its domain. Plan for about 130 GB
of disk: Monero's pruned blockchain is about 105 GB, Bitcoin's pruned one about 20 GB. Both take a
day or more to download.

1. Point a domain such as `pay.example.org` at the server, like the main one.
2. Create the network that only Caddy and BTCPay's web server share:
   `docker network create btcpay_proxy`.
3. Install BTCPay with [btcpayserver-docker](https://docs.btcpayserver.org/Docker/), as root,
   with Bitcoin and Monero, no Lightning, a pruned Bitcoin node, no published ports and no SSH
   access from BTCPay to the server:

   ```bash
   sudo -i
   apt-get install -y git jq
   mkdir BTCPayServer && cd BTCPayServer
   git clone https://github.com/btcpayserver/btcpayserver-docker && cd btcpayserver-docker
   cp <code folder>/deploy/btcpay/voko.custom.yml docker-compose-generator/docker-fragments/
   export BTCPAY_HOST=pay.example.org NBITCOIN_NETWORK=mainnet
   export BTCPAYGEN_CRYPTO1=btc BTCPAYGEN_CRYPTO2=xmr BTCPAYGEN_LIGHTNING=none
   export BTCPAYGEN_REVERSEPROXY=none
   export BTCPAYGEN_ADDITIONAL_FRAGMENTS="opt-save-storage-xxs;voko.custom"
   export BTCPAYGEN_EXCLUDE_FRAGMENTS="btcpayserver-noreverseproxy;btcpay-host"
   . ./btcpay-setup.sh -i
   exit
   ```

   The setup restarts Docker once if `/etc/docker/daemon.json` doesn't exist (calls in progress
   end) and replaces `docker compose` with the version BTCPay pins. Then
   `docker ps --format '{{.Names}} {{.Ports}}'` must show no `0.0.0.0` port for BTCPay's
   containers: BTCPay trusts any `X-Forwarded-*` header, so only Caddy may reach it.
4. Create BTCPay's admin account before the domain goes live: the first account to register
   becomes the admin. On the server, find BTCPay's address with
   `docker inspect -f '{{(index .NetworkSettings.Networks "btcpay_proxy").IPAddress}}' generated_btcpayserver_1`.
   On your computer, `ssh -N -L 8080:<that address>:49392 <your server login>`, then register at
   `http://localhost:8080`. Registration then closes; Server settings > Policies should show it
   off. Turn on two-factor login (account menu > Two-Factor Authentication).
5. In `.env`, set `BTCPAY_DOMAIN=pay.example.org` and
   `COMPOSE_FILE=docker-compose.yml:deploy/btcpay/compose.yml`, then `docker compose up -d`.
6. Monero: Server settings > Manage Plugins > install **Monero**, restart, then in the store's
   Monero settings enter your wallet's primary address, private **view** key and restore height.
   Bitcoin: the store's Bitcoin wallet > Connect an existing wallet > your wallet's extended public
   key. The server only gets view-only keys; never enter a seed or spend key. Leave Monero's
   settlement threshold at the store's speed policy (or at least one confirmation): Voko asks for
   one confirmation, because an unconfirmed payment can still be undone.
7. Updates: `sudo -i btcpay-update.sh`. BTCPay's own update button needs the SSH access step 3
   turned off.

## Stripe

- **Key:** a restricted key (`rk_live_…`) with only Checkout Sessions: Write and Payment
  Intents: Read, in `STRIPE_SECRET_KEY`. The app creates Checkout Sessions, and reads a refund's or
  dispute's payment to check it's one of its own: refunds and disputes of anything else on the
  account are ignored. Without the read permission, refund and dispute notices fail and the log
  names it. The API refuses test keys in production: anyone could pay with Stripe's test cards.
- **Webhook:** an event destination with snapshot payloads and API version `2026-10-28.endive`,
  URL `https://<domain>/api/webhooks/stripe`, events `checkout.session.completed`,
  `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`,
  `checkout.session.expired`, `refund.created` and `charge.dispute.created`. Its signing secret
  (`whsec_…`) goes in `STRIPE_WEBHOOK_SECRET`. Then set `STRIPE_ENABLED=true`.
- **Refunds and disputes** only go into the daily totals: nothing links a payment to an account.
  To refund someone, first take the credit back with the `debit` admin command and the account
  reference they give you, then refund what it took. `debit` pauses the account for about a minute
  first, so a call in progress is ended and billed before the credit goes.

## Start

```bash
docker compose up -d
```

- This builds the images, creates the database, applies its migrations (the `migrate` service,
  which then exits) and starts Postgres, the API, the web app and Caddy. `docker compose ps` shows
  their state.
- No container runs as root or keeps any Linux capability, and none can change its own files.
  Only the API and the migrations reach the database, which can't reach the Internet. The API's
  login can only read and write rows, and the superuser can only log in from inside the database
  container (the backup commands below).
- **Onion site:** start with `docker compose --profile onion up -d`, read its address with
  `docker compose exec tor cat /var/lib/tor/hidden_service/hostname`, add `http://<that address>`
  to `PUBLIC_ORIGINS` and run the same `up` again. With `COMPOSE_PROFILES=onion` in `.env`, a
  plain `docker compose up -d` includes it. Put the address in `ONION_ADDRESS` too: Tor Browser
  and Brave then offer visitors the onion site. The footer shows it either way. Keep a copy of its keys, which are the address,
  outside the code folder: `docker compose cp tor:/var/lib/tor/hidden_service ~/onion-keys`.
  Accounts work there in Tor Browser and in Brave's Tor windows. Other browsers on Tor, such as
  Onion Browser on iPhone, don't treat the plain-http onion as secure: the site tells them to use
  the https address.
- Container logs are rotated (three files of 10 MB each). Neither Caddy nor the API logs visitors'
  addresses or requests; `docker compose logs` shows startup messages and errors.

## Updates

```bash
git pull
```

```bash
docker compose pull postgres caddy
```

```bash
docker compose up -d --build
```

- `pull` fetches Postgres 16 bug-fix releases; `--build` rebuilds the API and the web app. Newer
  Caddy and Node versions come with our releases. With the onion site use
  `docker compose --profile onion up -d --build`, which also installs the newest Tor: its security
  releases come between ours.
- Database migrations run before the API starts. `CHANGELOG.md` lists what changed.

## One API process

- Run exactly one `api` container: live calls, rate limits and the anti-bot state exist only in
  its memory.
- Stopping it (an update, `docker compose down`) ends every live call and bills it first. Docker
  gives it 30 seconds for that.
- A crash loses live calls without billing them.

## Backups

Encrypt every dump with [age](https://age-encryption.org). Make the key pair on your own computer
(`age-keygen -o voko-backup-key.txt`) and keep the private key there and in your password manager,
never on the server. Since age 1.4 that key is post-quantum (`age1pq1…`), which the server's age
must be 1.3 or later to use: Ubuntu 24.04's package is older, so install the
[release](https://github.com/FiloSottile/age/releases) there instead. On the server, with the
public key it printed:

```bash
docker compose exec -T postgres pg_dump -U app app | gzip | age -r age1… > ~/voko-$(date +%F).sql.gz.age
```

- Copy dumps off the server, then delete them there: a free cloud account can be closed. Set
  `BACKUP_RETENTION_DAYS` to how long you keep them; the Privacy page states it.
- Write dumps outside the code folder, so they can't end up in a commit. A dump holds the accounts
  (a keyed hash of the 12 words, the balance, the status and day-only dates), login sessions
  (token hashes and the day each expires), the rates, recent payments with the provider's
  reference, and the anonymous daily totals. It never holds phrases, calls, phone
  numbers, IP addresses or `SERVER_PEPPER`.
- The database deletes a payment an hour after its credit (2 days if unpaid, up to 3
  weeks while Stripe is still confirming it), but a dump keeps it,
  and with it the link between an account and a payment at the provider. Keep few dumps,
  encrypted, and delete old ones.
- Keep `SERVER_PEPPER` (with the rest of `.env`) apart from the dumps, for example in a password
  manager. Accounts are found through it: without it nobody can log in, and the API refuses to
  start with a different one.
- To restore on a fresh install, run `docker compose up -d postgres`, then
  `age -d -i voko-backup-key.txt voko-<date>.sql.gz.age | gunzip | docker compose exec -T postgres psql -U app app`,
  then `docker compose up -d` with the same `SERVER_PEPPER`. Try a restore on your own computer
  now and then: a backup you have never restored may not work.

## Privacy check

From a copy of this code, on any machine:

```bash
pnpm install
```

```bash
pnpm exec playwright install chromium
```

```bash
pnpm e2e https://<domain>
```

`e2e/privacy.mjs` loads the main pages, signs up, and fails on any request to another site, a CSP
violation, a missing security header or a weak session cookie. Run it after setup and after each
update. Its signup leaves one empty account.
