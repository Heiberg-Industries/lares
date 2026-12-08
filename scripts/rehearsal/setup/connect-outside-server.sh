#!/bin/bash
# Rehearsal setup: connect one real outside server with a test key, confirm its levels, save the token.
# On rc.15 this is done in the console only (no command line), so it needs a headless browser that
# signs in and fills the console's connect form. The repository has none, and a new dependency needs
# the owner's approval, so this step stops with a plain message until that is decided.
echo "connect-outside-server: not written yet. rc.15 connects only in the console, which needs a headless browser (a new dependency); waiting for the owner's decision." >&2
exit 1
