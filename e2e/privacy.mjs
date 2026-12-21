/* global document -- the callbacks passed to the browser run there */
// Privacy check for a running instance: loads every page, creates an account, loads the account's
// pages, and fails on any request to another origin, any WebSocket, any CSP violation, missing
// security headers or a weak session cookie. Usage: node e2e/privacy.mjs https://localhost
import { chromium } from 'playwright';

const base = new URL(process.argv[2] ?? 'https://localhost');
const problems = [];
const HEADERS = {
  'content-security-policy': /default-src 'self'.*script-src 'self'.*object-src 'none'/,
  'referrer-policy': /^no-referrer$/,
  'x-content-type-options': /^nosniff$/,
  'permissions-policy': /microphone=\(self\)/,
  'cross-origin-opener-policy': /^same-origin$/,
  ...(base.protocol === 'https:' ? { 'strict-transport-security': /max-age=\d+/ } : {}),
};
const PAGES = [
  '/',
  '/rates',
  '/how-it-works',
  '/topup',
  '/faq',
  '/terms',
  '/privacy',
  '/acceptable-use',
  '/login',
  '/call',
  '/no-such-page',
];

const https = base.protocol === 'https:';
const browser = await chromium.launch();
const context = await browser.newContext({ ignoreHTTPSErrors: true });
// The https site must drop this header (only the onion site sets it): otherwise a visitor could get
// the onion site's cookie, which isn't https-only, and its rate limits.
if (https) await context.setExtraHTTPHeaders({ 'X-Onion-Request': '1' });
await context.addInitScript(() => {
  document.addEventListener('securitypolicyviolation', (e) => {
    console.error(`CSP violation: ${e.violatedDirective} ${e.blockedURI}`);
  });
});
context.on('request', (request) => {
  const url = new URL(request.url());
  if (url.protocol !== 'data:' && url.protocol !== 'blob:' && url.origin !== base.origin) {
    problems.push(`request to another origin: ${url.origin}`);
  }
});
const page = await context.newPage();
page.on('console', (message) => {
  if (message.type() === 'error' && /CSP|Content Security Policy|Refused to/.test(message.text())) {
    problems.push(message.text());
  }
});
page.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
// Only a call opens one (to the phone network), and this check makes none.
page.on('websocket', (socket) => problems.push(`WebSocket opened: ${new URL(socket.url()).origin}`));

for (const path of PAGES) {
  const response = await page.goto(new URL(path, base).href, { waitUntil: 'networkidle' });
  for (const [name, pattern] of Object.entries(HEADERS)) {
    const value = response?.headers()[name] ?? '';
    if (!pattern.test(value)) problems.push(`${path}: header ${name} is "${value}"`);
  }
  if (response?.headers()['server']) problems.push(`${path}: Server header is set`);
  if (response?.headers()['via']) problems.push(`${path}: Via header is set`);
}

// Sign up: runs the anti-bot worker and the API behind the edge server.
await page.goto(new URL('/signup', base).href);
// The first step asks for two acknowledgements: losing the passphrase, and the VPN advice. The page
// loads lazily, so wait for both before ticking them.
await page.getByRole('checkbox').nth(1).waitFor();
for (const box of await page.getByRole('checkbox').all()) await box.check();
await page.getByRole('button', { name: 'Show my passphrase' }).click();
const words = await page.locator('ol[aria-label="Your 12 words"] li span:last-child').allTextContents();
await page.getByRole('checkbox').check();
await page.getByRole('button', { name: 'Continue' }).click();
const labels = await page.locator('form label span.font-semibold').allTextContents();
for (const [i, label] of labels.entries()) {
  await page
    .locator('form input.field')
    .nth(i)
    .fill(words[Number(label.replace('Word ', '')) - 1] ?? '');
}
await page.getByRole('button', { name: 'Continue' }).click();
await page.waitForFunction(
  () => !document.querySelector('button[type=submit]')?.hasAttribute('disabled'),
  null,
  {
    timeout: 60_000,
  },
);
await page.getByRole('button', { name: 'Create account' }).click();
await page.waitForURL(/\/account/);
await page.waitForLoadState('networkidle');

const cookie = (await context.cookies()).find((c) => c.name.endsWith('sid'));
if (!cookie) problems.push('no session cookie after signup');
else if (
  !cookie.httpOnly ||
  cookie.sameSite !== 'Strict' ||
  (https && (cookie.name !== '__Host-sid' || !cookie.secure))
) {
  problems.push(`weak session cookie: ${JSON.stringify(cookie)}`);
}

// The pages a logged-in visitor sees, the dialer included.
const ACCOUNT_PAGES = ['/account', '/call', '/topup'];
for (const path of ACCOUNT_PAGES) {
  await page.goto(new URL(path, base).href, { waitUntil: 'networkidle' });
}

await browser.close();
if (problems.length) {
  console.error(`Privacy check failed:\n- ${[...new Set(problems)].join('\n- ')}`);
  process.exit(1);
}
console.log(
  `Privacy check passed: ${PAGES.length + ACCOUNT_PAGES.length} pages and a signup, nothing sent elsewhere.`,
);
