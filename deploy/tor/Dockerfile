FROM alpine:3
RUN apk add --no-cache tor \
	&& install -d -o tor -g tor -m 700 /var/lib/tor/data /var/lib/tor/hidden_service
COPY entrypoint.sh /entrypoint.sh
USER tor
ENTRYPOINT ["/bin/sh", "/entrypoint.sh"]
