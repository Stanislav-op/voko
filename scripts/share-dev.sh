#!/usr/bin/env bash
# Shows the development site to someone else for a while, through a temporary Cloudflare address.
# Needs cloudflared. Anyone with the address can use the site, test payments included, until you
# press Ctrl+C.
set -euo pipefail

command -v cloudflared >/dev/null || {
	echo "Install cloudflared first (Arch: sudo pacman -S cloudflared)."
	exit 1
}

log=$(mktemp)
cloudflared tunnel --no-autoupdate --url http://localhost:5173 >"$log" 2>&1 &
tunnel=$!
trap 'kill "$tunnel" 2>/dev/null; rm -f "$log"' EXIT

url=''
for _ in $(seq 1 30); do
	url=$(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' "$log" | head -1 || true)
	[ -n "$url" ] && break
	sleep 1
done
if [ -z "$url" ]; then
	echo "Cloudflare gave no address within 30 s:"
	cat "$log"
	exit 1
fi

echo
echo "Share this address: $url"
echo "It works while this runs. Ctrl+C stops the site and the address."
echo

# With calling on, Telnyx has to send its call events to this address too.
if grep -q '^TELEPHONY_PROVIDER=telnyx' .env 2>/dev/null; then
	node --env-file=.env scripts/telnyx-webhook.mjs "$url" || echo "Calls won't connect until Telnyx can reach this address."
	echo
fi

# The site accepts requests from that address too; the rest of the settings come from .env.
PUBLIC_ORIGINS="http://localhost:5173,$url" __VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS=.trycloudflare.com pnpm dev
