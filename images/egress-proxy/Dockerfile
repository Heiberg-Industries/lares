# Built only in CI. The installation pins this artifact's digest.
FROM alpine:3.25.0@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc
# Distributor-managed Squid includes the security fixes up to 7.7. Never mix
# unstable Debian packages into the proxy or build third-party code on a host.
RUN apk upgrade --no-cache && apk add --no-cache python3 squid=7.8-r0 ca-certificates \
    && mkdir -p /usr/local/lib/lares /run/lares-maintenance \
    && chmod 0755 /usr/local/lib/lares /run/lares-maintenance
COPY images/egress-proxy/maintenance-admission.py /usr/local/lib/lares/maintenance-admission.py
RUN chmod 0555 /usr/local/lib/lares/maintenance-admission.py
ENTRYPOINT ["/usr/bin/python3", "-I", "/usr/local/lib/lares/maintenance-admission.py"]
CMD ["squid", "-N", "-f", "/config/squid.conf"]
