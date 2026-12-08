#!/bin/bash
# Rehearsal setup: put the headless browser on the THROWAWAY server (dev tooling for the rehearsal
# only; never run on a real installation, never part of any image). Installs the pinned Playwright
# library from browser/pnpm-lock.yaml, then downloads its Chromium into the test user's cache.
# Skip the download by setting CHROMIUM_PATH in the config to a Chromium already on the server.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
# CHROMIUM_PATH may be set only in the rehearsal config (the runner also exports it).
if [ -z "${CHROMIUM_PATH:-}" ] && [ -n "${REHEARSAL_CONFIG:-}" ] && [ -f "$REHEARSAL_CONFIG" ]; then
  CHROMIUM_PATH=$(sed -n 's/^CHROMIUM_PATH=//p' "$REHEARSAL_CONFIG" | tail -n 1)
fi
pnpm -C "$here/../browser" install --ignore-workspace --frozen-lockfile
if [ -z "${CHROMIUM_PATH:-}" ]; then pnpm -C "$here/../browser" exec playwright-core install chromium; fi
