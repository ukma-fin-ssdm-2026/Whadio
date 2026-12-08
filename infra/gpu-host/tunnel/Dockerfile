# syntax=docker/dockerfile:1

FROM alpine:3.24.4
# infra/gpu-host/setup.sh gives the tunnel key to this user ID.
RUN apk add --no-cache openssh-client-default \
    && adduser -D -H -u 10002 tunnel
COPY --chmod=755 tunnel.sh /usr/local/bin/tunnel
USER tunnel
ENTRYPOINT ["tunnel"]
