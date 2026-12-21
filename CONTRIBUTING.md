# Contributing

Thanks for helping. Bug reports, fixes and documentation improvements are all welcome. For a large
change, open an issue first. Report security problems privately, as [SECURITY.md](SECURITY.md)
explains.

## Layout

- `apps/api`: the API (Fastify, Drizzle, Postgres), with its migrations in `drizzle/`.
- `apps/web`: the web app (React, Vite, Tailwind).
- `packages/shared`: code both use, such as money, phone number checks and spending caps.
- `config/`: the emergency numbers and blocked prefixes, which are always refused.
- `docker-compose.yml` and `deploy/`: the production setup.

## Development setup

You need Node 22.18 or newer, pnpm 10 (`corepack enable` sets it up from `package.json`) and
Docker (running).

```bash
pnpm install
```

```bash
pnpm dev
```

Open http://localhost:5173. Pages reload as you save. Pages are React components in
`apps/web/src/pages/`, the header and footer in `apps/web/src/components/layout.tsx` and the styles
in `apps/web/src/styles/app.css`; `index.html` is only a shell, so it can't be opened on its own.

The first run writes `.env` with development settings: calls off (`TELEPHONY_PROVIDER=none`) and a
"Test payment" method that adds credit at once, with no money moving (`FAKE_PAYMENTS=true`).
`.env.example` explains every other setting. Each run starts the development Postgres
(`docker-compose.dev.yml`; any Postgres 16 works too, set `DATABASE_URL`), applies the migrations,
then runs the API on port 3000 and the web app, which passes `/api` on to it.

To show your running copy to someone else, stop `pnpm dev` and run `pnpm share` instead (it needs
`cloudflared`). It prints a temporary `trycloudflare.com` address that works until you press
Ctrl+C. Anyone with the address can use the site, test payments included. With
`TELEPHONY_PROVIDER=telnyx` in `.env`, it also points the Call Control application's webhooks at
that address (`scripts/telnyx-webhook.mjs`), replacing only a blank or earlier `trycloudflare.com`
address: use a separate Call Control application for development once a real server uses yours.

The rate card is empty until you import rates. A CSV with a prefix, a description and a price per
minute in USD is enough:

```bash
printf 'prefix,description,rate\n44,United Kingdom,0.01\n1,United States,0.005\n' > /tmp/rates.csv
```

```bash
pnpm admin rates:import /tmp/rates.csv
```

`pnpm admin help` lists the other admin commands. They run in `apps/api`, so give full file paths.

To try the real providers:

- **Stripe:** set `STRIPE_ENABLED=true` and a test key (`sk_test_…`) in `STRIPE_SECRET_KEY`, run
  `stripe listen --forward-to localhost:3000/api/webhooks/stripe`, and put the signing secret it
  prints in `STRIPE_WEBHOOK_SECRET`.
- **BTCPay Server:** a testnet or regtest server, set up as in [SELF_HOSTING.md](SELF_HOSTING.md),
  whose webhooks can reach `/api/webhooks/btcpay` on your API.
- **Telnyx:** an account set up as in SELF_HOSTING.md, with its webhooks reaching
  `/api/webhooks/telnyx` through a public HTTPS tunnel to port 3000. These are real calls, and they
  cost money.

## Checks

Database tests create and drop their own databases, so point them at the server:

```bash
export TEST_DATABASE_URL=postgres://dev:dev@127.0.0.1:5432/postgres
```

Pull requests must pass the same checks as CI:

```bash
pnpm lint
```

```bash
pnpm typecheck
```

```bash
pnpm test
```

```bash
pnpm build
```

- `pnpm format` fixes formatting. `pnpm test <name>` runs only the test files whose path contains
  `<name>`.
- Add tests for what you change, next to the code (`*.test.ts`). `apps/api/test/` has helpers for
  them: a fresh database per test file, the app with stand-in providers, and fakes of Telnyx, BTCPay
  and Stripe. Tests never reach the real services.
- CI also builds the Docker images and runs `e2e/privacy.mjs` against them (the `stack` job in
  `.github/workflows/ci.yml`).
- Database changes: edit `apps/api/src/db/schema.ts`, then generate a migration with
  `pnpm --filter @app/api exec drizzle-kit generate --name <what-changed>` and commit it.

## Conventions

### Code

- The API and shared code run on Node's type stripping, with no build step: relative imports end in
  `.ts`, only erasable syntax is allowed (no `enum`, `namespace` or constructor parameter
  properties), and types are imported with `import type`. Only the web app is bundled.
- Money is an integer number of micro-USD (1 USD = 1,000,000). Use the helpers in
  `packages/shared/src/money.ts`.
- Every setting is an environment variable, checked in `apps/api/src/config.ts` and explained in
  `.env.example`. Never commit `.env` or secrets.
- Few dependencies, at exact versions (`.npmrc` makes pnpm pin them).
- For anything users or operators will notice, add a line in plain words to the `Unreleased`
  section of `CHANGELOG.md`.

### Privacy

The service keeps almost nothing, and every change must keep it that way.

- Logs say what happened, not who: never IP addresses, phone numbers, the 12 words, session tokens,
  key presses or account ids. `apps/api/src/logger.ts` scrubs every line as a safety net; don't
  rely on it.
- Calls are never written to disk. Live calls exist only in the API's memory
  (`apps/api/src/modules/calls/service.ts` and `recent.ts`).
- No history: no tables of past calls or payments. Account dates are days, never times.
- Rate limits key on `createBucketKeys()` from `apps/api/src/http/rate-limit.ts`, a hash of the
  address with a key that changes daily, never on the address itself.
- Providers get only our random ids (a payment's or a call's), never an account id.
- The web app loads nothing from other sites: no CDNs, third-party fonts, analytics or trackers.
  The CSP in `deploy/Caddyfile` blocks such requests and `e2e/privacy.mjs` fails on them.
- A change that keeps, logs or sends something new must say so wherever users read what is kept:
  README.md, SECURITY.md, and the start, FAQ and privacy pages.
- Never dial an emergency number: not in code, not in tests, not by hand.

## Adding a provider

The interfaces are in `apps/api/src/providers/payments/types.ts` and
`apps/api/src/providers/telephony/types.ts`. Put the adapter beside the existing ones and link the
provider's API docs in a comment. Every adapter:

- Checks the webhook signature over the exact raw body before reading anything, throws
  `WebhookSignatureError` if it fails, refuses stale deliveries when the signature covers a
  timestamp, and returns `[]` for events it doesn't use. Deliveries can repeat and come in any
  order.
- Sends the provider only our random ids.
- Takes `fetch` (or the provider's client) as an option, so its tests can use a fake like those in
  `apps/api/test/`.

Its settings go in `apps/api/src/config.ts` (required ones checked when the provider is switched
on) and `.env.example`. What the provider sees goes in the privacy policy
(`apps/web/src/pages/legal.tsx`), README.md and SECURITY.md.

**Payments:** implement `PaymentProvider`. `createCheckout` starts a payment on the provider's own
page and returns its URL. `parseWebhook` reports `settled` (with `ours` set when the payment carries our
payment id), `expired`, `failed`, `refunded` and `disputed`, with a `reference` unique to each
refund or dispute. Use `kind: 'card'` if payments can
be reversed later: card-funded accounts get the daily spending limit. Add the id to `ProviderId`
in `types.ts` and to the `provider` list in `apps/api/src/db/schema.ts`, and return the provider
from `paymentProviders()` in `apps/api/src/providers/payments/index.ts`. Its webhooks arrive at
`/api/webhooks/<id>`. Search `apps/web/src` for `btcpay` to find where the web app lists and names
the methods.

**Telephony:** implement `TelephonyProvider`. The browser logs in with a short-lived credential that
can only receive calls; the server dials it, then the destination, and bridges the two.
`checkSetup` reads the carrier's settings back and names anything that would let a browser login
place calls itself, or a server clock too far from the carrier's (`clockOffsetSecs`, measured on
its API's answers): the API refuses to start until it returns nothing. Every event
of a leg must carry back the `callId` and `leg` it was dialed with, and `dial` must pass
`answerCode` to the browser, which answers only a call that carries it. `parseWebhook` reports
`answered`, `hangup`, `incoming` and `speak_ended`, each with a unique `id`. Add the name to
`TELEPHONY_PROVIDER` in `apps/api/src/config.ts`, return the provider from `telephonyProvider()` in
`apps/api/src/providers/telephony/index.ts`, and add its webhook route beside `/api/webhooks/telnyx`
in `apps/api/src/modules/calls/routes.ts`. The browser's end of the call,
`apps/web/src/lib/phone-line.ts`, is built on Telnyx's WebRTC SDK: a new carrier needs its own, with
its WebRTC hosts added to `CSP_CONNECT_SRC`. If its rate deck uses other column names, add them to
`ALIASES` in `apps/api/src/modules/rates/deck.ts`.

## License

By contributing you agree that your contributions are licensed under the [AGPL-3.0](LICENSE).
