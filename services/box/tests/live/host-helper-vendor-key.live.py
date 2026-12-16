#!/usr/bin/env python3
"""services/box/tests/live/host-helper-vendor-key.live.py: the LIVE probe for the check the host helper runs before it
writes an OpenAI or Mistral key (vendor-key.set in ops/host-helper.py). It uses the same check_key() as the main key swap,
once for each of the two vendors, and proves two things about each vendor's model-list call: an invalid key is refused, and
a real key is accepted.

NOT part of `pnpm test`, and not run in CI. Run it BY HAND:

    PROBE_OPENAI_KEY_FILE=/path/to/key PROBE_MISTRAL_KEY_FILE=/path/to/key \\
      python3 services/box/tests/live/host-helper-vendor-key.live.py

With no key file given it only sends a key that is invalid on purpose. It prints the vendor and the verdict, never a key
or an answer body.

LAST RUN: never. No OpenAI or Mistral key was available in the session that wrote it. Run it, then record the date and
result here.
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
for vendor in helper.VENDORS:
    try:
        helper.check_key(vendor, "sk-invalid-on-purpose-0000000000")
        print(f"{vendor}: FAIL, an invalid key was accepted")
        failed = True
    except helper.Refused as error:
        print(f"{vendor}: invalid key refused: {error}")
    key_file = os.environ.get(f"PROBE_{vendor.upper()}_KEY_FILE")
    if key_file:
        try:
            helper.check_key(vendor, Path(key_file).read_text().strip())
            print(f"{vendor}: real key accepted")
        except helper.Refused as error:
            print(f"{vendor}: FAIL, real key refused: {error}")
            failed = True
    else:
        print(f"{vendor}: no real key given, so the accepted answer is NOT checked")
sys.exit(1 if failed else 0)
