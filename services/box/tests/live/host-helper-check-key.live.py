#!/usr/bin/env python3
"""services/box/tests/live/host-helper-check-key.live.py: the LIVE probe for check_key() in ops/host-helper.py,
the key check the host helper runs before it swaps the main AI key.

NOT part of `pnpm test`, and not run in CI. Run it BY HAND when what a provider answers is in doubt:

    python3 services/box/tests/live/host-helper-check-key.live.py

With no key given it needs network access only: it sends a key that is invalid on purpose to each provider and
expects the helper to refuse it. To check the accepted answer too, give a real key file (the model list is free;
still, it is your key):

    PROBE_ANTHROPIC_KEY_FILE=/path/to/key PROBE_OPENAI_KEY_FILE=/path/to/key PROBE_MISTRAL_KEY_FILE=/path/to/key \\
      python3 services/box/tests/live/host-helper-check-key.live.py

It prints the provider and the verdict. Never a key, never a body.

LAST RUN: 2026-12-11, invalid key only, from a sandbox that could reach only Anthropic. anthropic: HTTP 401, refused,
as expected. openai and mistral could not be reached, so they are NOT yet checked; run it from a machine that can
reach them, then record the result here. Not run again since check_key stopped following redirects (2026-12-12).
"""
import importlib.util
import os
import sys
from pathlib import Path

ops = Path(__file__).resolve().parents[2] / "ops" / "host-helper.py"
spec = importlib.util.spec_from_file_location("host_helper", ops)
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)

failed = False
for provider in helper.KEY_CHECKS:
    try:
        helper.check_key(provider, "sk-invalid-on-purpose-0000000000")
        print(f"{provider}: FAIL, an invalid key was accepted")
        failed = True
    except helper.Refused as error:
        print(f"{provider}: invalid key refused: {error}")
    key_file = os.environ.get(f"PROBE_{provider.upper()}_KEY_FILE")
    if key_file:
        try:
            helper.check_key(provider, Path(key_file).read_text().strip())
            print(f"{provider}: real key accepted")
        except helper.Refused as error:
            print(f"{provider}: FAIL, real key refused: {error}")
            failed = True
sys.exit(1 if failed else 0)
