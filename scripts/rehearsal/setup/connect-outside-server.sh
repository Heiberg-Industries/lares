#!/bin/bash
# Rehearsal setup: connect one real outside server with a test key, confirm its levels, save the token.
# rc.15 connects only in the console (no command line), so this drives the console with a headless
# browser (browser/connect-outside-server.mts) by its labels, signed in with a session value kept in
# a file on this server. Every value comes from files the rehearsal config names; see rehearsal.conf.example.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
exec pnpm -C "$here/../browser" exec tsx "$here/../browser/connect-outside-server.mts"
