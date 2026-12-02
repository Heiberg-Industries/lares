# Built by GitHub Actions on linux/amd64. NEVER built on the box.
# Multi-stage: the builder installs the chief-of-staff workspace closure and runs `eve build`
# (eve compiles the agent to a self-contained Nitro server under .output/); `runtime` is a slim
# non-root image that runs that built server DIRECTLY. `lares-start` ends in
# `exec node ./.output/server/index.mjs`, the start eve's own docs name beside `eve start`
# (node_modules/eve/docs/reference/cli/index.md, "eve start"). It deliberately does not go
# through the `eve start` launcher: the maintenance admission wrapper (the ENTRYPOINT) opens the
# installation's gate lock as file descriptor 9, and every step after it is an `exec`, so the
# server itself is the container's first process and holds that lock for as long as it lives.
# The launcher would start the server as a child with three stdio entries and leave descriptor 9
# behind. The eve package and its dependency closure still ship in the runtime image, not just
# .output/: the built server loads the agent's sandbox module from the deployed tree when it runs.
#
# Build context = the REPO ROOT (not this directory) — chief-of-staff is a pnpm workspace member
# with no lockfile of its own, so `pnpm install --filter lares-chief-of-staff...` needs the root
# pnpm-workspace.yaml + pnpm-lock.yaml. CI must pass `-f services/chief-of-staff/Dockerfile .`
# from the root (mirrors services/agent-runtime/Dockerfile's convention).

# ---- builder: install the chief-of-staff workspace closure and build -----------------
# eve 0.32.0 requires Node >=24 (package.json "engines") — confirmed the hard way: `eve
# build` refuses to run under node:22-bookworm ("eve requires Node.js >=24"). This deviates
# from agent-runtime/Dockerfile's node:22 base deliberately; the non-root UID/GID pattern is
# still mirrored exactly.
FROM node:24-bookworm AS builder
# eve's CLI has posted usage data to telemetry.vercel.com since 0.52.0 unless this is set
# (docs/reference/telemetry.md in the eve package). Must be set before the install step below,
# not just before `eve build`: @lares/agent-kit's `prepare` script is `eve extension build`,
# and pnpm runs a workspace package's prepare during install. "Nothing phones home" is
# unconditional (root CLAUDE.md), and these images are built in CI with a live network.
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH EVE_TELEMETRY_DISABLED=1
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate
WORKDIR /app

# Copy only the manifests first for layer caching.
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
# pnpm patches (patchedDependencies in the root package.json) — pnpm install fails
# outright if a referenced patch file is missing from the context.
COPY patches patches
COPY services/chief-of-staff/package.json services/chief-of-staff/package.json
COPY services/box/package.json services/box/package.json
COPY packages/junk/package.json     packages/junk/package.json
COPY packages/compose-contract/package.json packages/compose-contract/package.json
COPY packages/crm/package.json      packages/crm/package.json
# Full source, not just the manifest — @lares/agent-kit now ships an eve extension
# and its package.json declares a "prepare": "eve extension build" script
# (eve's own scaffold convention, node_modules/eve/docs/extensions.md). pnpm runs a
# workspace-local package's `prepare` script during `pnpm install` itself, before the
# other packages' full-source COPY below ever runs — a manifest-only copy here left
# `extension/` missing and `eve extension build` failed with ENOENT scanning it.
# Caching trade-off: this moves agent-kit ahead of the `pnpm install` layer below, so ANY
# change to agent-kit's source (not just package.json or extension/) now busts that
# install layer's cache — previously only the later, cheaper COPY+build layers were
# invalidated. Every other package here keeps the manifest-then-source split and its
# caching benefit; only agent-kit needed to move, because it's the only one with a
# `prepare` script that needs its own source present at install time.
COPY packages/agent-kit packages/agent-kit
# vault-format in FULL before install: agent-kit re-exports from it, and agent-kit's `prepare`
# script type-checks during `pnpm install` — a package.json alone leaves those imports unresolved.
COPY packages/vault-format packages/vault-format

# This filter installs the chief of staff's own closure (eve, ai, @ai-sdk/*,
# @workflow/world-postgres, zod) PLUS its sibling-package closure, plus dev deps (vitest/typescript) needed for `pnpm typecheck`/`pnpm test`
# upstream; not --prod, since `eve` itself is a normal "dependencies" entry (not dev-only)
# either way. `--filter lares-chief-of-staff...` resolves this automatically once all the manifests
# above are present — no extra `--filter` flags needed. This also runs @lares/agent-kit's
# `prepare` script (see the COPY above), building its extension's dist/ tree so it exists
# by the time chief-of-staff's own `eve build` compiles the agent below.
RUN pnpm install --frozen-lockfile --filter lares-chief-of-staff...

COPY services/chief-of-staff services/chief-of-staff
# Private Microsoft reads reuse the existing encrypted OAuth custody format.
COPY services/box/lib/crypto.ts services/box/lib/crypto.ts
COPY packages/junk         packages/junk
COPY packages/compose-contract packages/compose-contract
COPY packages/crm          packages/crm

# Generated by CI from the exact checked-out engine commit before Docker starts. The public
# corpus and its separate image identity are fixed build inputs; the runtime never needs Git.
COPY .public-docs-bake/snapshot /app/public-docs/snapshot
COPY .public-docs-bake/identity.json /app/public-docs/identity.json
RUN chmod -R a+rX /app/public-docs && chmod -R a-w /app/public-docs

# `eve build` writes the Nitro server under services/chief-of-staff/.output/ (self-hosting.md).
# Must run from the chief-of-staff app root (package.json + agent/), not the repo root.
WORKDIR /app/services/chief-of-staff

# agent/persona.md is an ASSEMBLED artefact: agent.json + the shared
# chief-of-staff role template + agent/voice.md. This build deliberately does NOT assemble it —
# it compiles the COMMITTED file, so what ships is what was reviewed — which means a commit that
# edited any of those three inputs without re-running `pnpm run assemble` would ship stale
# instructions with nothing to notice. `--check` re-assembles in memory, compares byte-for-byte,
# writes nothing, and fails the build naming the file. It must run BEFORE `eve build`, so a
# stale persona costs seconds rather than a full Nitro compile.
# ---- BUILDER IMAGE ENDS HERE ----
# Published as ghcr.io/heiberg-industries/lares-chief-of-staff:<tag>. An overlay's Dockerfile does:
#   FROM ghcr.io/heiberg-industries/lares-chief-of-staff:<tag> AS build
#   COPY agents/<name>/agent.json  /app/services/chief-of-staff/agent.json
#   COPY agents/<name>/agent/      /app/services/chief-of-staff/agent/
#   (Absolute destinations: this builder's WORKDIR is /app/services/chief-of-staff, so a
#   relative destination lands one level too deep and silently ships the neutral persona.)
#   RUN pnpm run assemble:check && pnpm exec eve build
#   FROM ghcr.io/heiberg-industries/lares-runtime-base:<tag>
#   COPY --from=build /app /app   (+ the mkdir/chown/USER/CMD lines from the overlay template)
# The neutral default agent.json/voice.md in this tree let the engine build and test with no overlay.
WORKDIR /app/services/chief-of-staff

# CI-only neutral runtime target. Default final stage below preserves the overlay builder contract.
FROM builder AS compiled-runtime
RUN pnpm run assemble:check && pnpm exec eve build
FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production HOME=/tmp
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends git ca-certificates util-linux && rm -rf /var/lib/apt/lists/* \
    && groupadd -g 10001 eve && useradd -u 10001 -g 10001 -m -s /usr/sbin/nologin eve
# Installation hosts run prepared code, never a package installer. Keep workspace
# dependencies intact; remove only the base image's unused build/package managers.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-* \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/pnpm /usr/local/bin/pnpx /usr/local/bin/yarn /usr/local/bin/yarnpkg
COPY --from=compiled-runtime /app /app
# Native TypeScript declaration compilation is a CI build step, never runtime
# work. Preserve package/link layout and JS helpers; omit only its compiler.
RUN find /app/node_modules/.pnpm -type f -path '*/node_modules/@typescript/typescript-linux-x64/lib/tsc' -delete
COPY images/agent-runtime/start.sh /usr/local/bin/lares-start
# Generated from SETTINGS — the startup guard lares-start runs. Same COPY layer as lares-start, so
# it cannot be missing at runtime; the image has no TypeScript loader before the server starts, so the
# check that runs here is shell, generated from the same list `checkSettings` walks.
COPY images/agent-runtime/required-settings-chief-of-staff.sh /usr/local/lib/lares/required-settings.sh
COPY --chmod=0555 services/box/ops/maintenance-admission.sh /usr/local/lib/lares/maintenance-admission-v1
RUN chmod 0755 /usr/local/bin/lares-start /usr/local/lib/lares/required-settings.sh && mkdir -p /app/services/chief-of-staff/.eve/.workflow-data \
       /app/services/chief-of-staff/.eve/sandbox-cache/just-bash/sessions \
    && chown -R 10001:10001 /app/services/chief-of-staff/.eve
# The sessions folder above is the one place the sandbox writes: the keeper mounts a small
# in-memory filesystem on it, beside the sandbox template `eve build` left in .eve/sandbox-cache,
# which must stay visible. Created here so it exists with the right owner either way.
USER 10001:10001
WORKDIR /app/services/chief-of-staff
ENTRYPOINT ["/usr/local/lib/lares/maintenance-admission-v1"]
CMD ["/usr/local/bin/lares-start"]

FROM builder AS default-builder
