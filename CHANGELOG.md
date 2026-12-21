# Changelog

All notable changes to this project are documented in this file. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.1] - 2026-12-21

### Changed

- Shorter README and changelog.

## [0.1.0] - 2026-12-21

First release.

### Added

- Anonymous accounts: a 12-word passphrase made in the browser. The server stores only a keyed
  hash of it.
- Calls from the browser to phones worldwide through Telnyx, charged per minute from prepaid
  credit. Emergency, premium-rate and other costly numbers are refused.
- Top-ups with BTCPay Server (Bitcoin, Lightning, Monero, other coins through Trocador) and,
  optionally, Stripe cards with a daily spending cap.
- No call or payment history and no visitor logs. Logs are scrubbed of IP addresses, phone
  numbers, passphrases and tokens.
- Rate import from Telnyx's rate deck, with markup, a minimum price and billing increments.
- Web app: start page, how it works, rates, signup, login, dialer, top-up, account, FAQ and legal
  templates, and a warning when you're not on a VPN.
- Optional onion site.
- Admin command line: rates, accounts, credit and debit, bans and stats.
- Docker Compose setup with Caddy (automatic HTTPS), Postgres and locked-down containers.
- A privacy check (`pnpm e2e`) that fails on any third-party request, missing security header or
  weak session cookie.
- Docs: README, `SELF_HOSTING.md`, `docs/privacy.md`, `docs/oracle-cloud.md`, `SECURITY.md` and
  `CONTRIBUTING.md`.
