#!/bin/sh
# Serves the site as an onion service. Tor needs an IP address for the target, so look up the
# edge server's address at start (compose restarts this service when caddy is recreated).
set -eu
target=$(getent hosts caddy | awk '{ print $1; exit }')
if [ -z "$target" ]; then
	echo "Can't resolve the caddy service." >&2
	exit 1
fi
# An IPv6 address needs brackets, or tor reads the port as part of it.
case $target in *:*) target="[$target]" ;; esac
# Proof of work only asks clients for it while the service is flooded. One visitor needs a few
# streams; a circuit asking for many more is closed.
cat > /tmp/torrc <<CONF
SocksPort 0
DataDirectory /var/lib/tor/data
HiddenServiceDir /var/lib/tor/hidden_service
HiddenServicePort 80 $target:8081
HiddenServicePoWDefensesEnabled 1
HiddenServiceMaxStreams 64
HiddenServiceMaxStreamsCloseCircuit 1
Log notice stdout
CONF
exec tor -f /tmp/torrc "$@"
