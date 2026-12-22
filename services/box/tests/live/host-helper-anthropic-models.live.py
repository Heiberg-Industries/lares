#!/usr/bin/env python3
"""services/box/tests/live/host-helper-anthropic-models.live.py: the LIVE probe for what the host helper's read-only
vendor-models.list request (ops/host-helper.py) gets from Anthropic's model list. It uses the helper's own
fetch_vendor_models(), so it checks the real address, the real answer shape and its paging fields, and proves that
an invalid key comes back as "list unavailable" and a real key lists chat models with no embedding, audio or image model.

NOT part of `pnpm test`, and not run in CI. Run it BY HAND:

    PROBE_ANTHROPIC_KEY_FILE=/path/to/key python3 services/box/tests/live/host-helper-anthropic-models.live.py

With no key file given it only sends a key that is invalid on purpose. It prints model ids and verdicts, never a key or
an answer body.

LAST RUN: 2026-12-22, PASSED, by hand with a real key. An invalid key gave "list unavailable" (HTTP 401); a real key
listed 16 chat models, none matched the not-chat filter, and the list read in pages of 5 was the same list.
"""
import importlib.util
import os
import sys
from pathlib import Path

VENDOR = "anthropic"
ops = Path(__file__).resolve().parents[2] / "ops" / "host-helper.py"
spec = importlib.util.spec_from_file_location("host_helper", ops)
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)

failed = False
try:
    helper.fetch_vendor_models(VENDOR, "sk-invalid-on-purpose-0000000000")
    print(f"{VENDOR}: FAIL, an invalid key listed models")
    failed = True
except helper.Unavailable as error:
    print(f"{VENDOR}: invalid key gives list unavailable: {error}")
key_file = os.environ.get(f"PROBE_{VENDOR.upper()}_KEY_FILE")
if key_file:
    try:
        models = helper.fetch_vendor_models(VENDOR, Path(key_file).read_text().strip())
    except helper.Unavailable as error:
        print(f"{VENDOR}: FAIL, a real key gave list unavailable: {error}")
        failed = True
    else:
        print(f"{VENDOR}: {len(models)} chat models:")
        for model in models:
            print(f"  {model['id']}" + (f"  ({model['name']})" if "name" in model else ""))
        # The same list again in small pages, so the paging itself is checked against the real answer.
        whole, helper.LIST_URLS[VENDOR] = models, "https://api.anthropic.com/v1/models?limit=5"
        try:
            paged = helper.fetch_vendor_models(VENDOR, Path(key_file).read_text().strip())
        except helper.Unavailable as error:
            print(f"{VENDOR}: FAIL, the list in pages gave list unavailable: {error}")
            failed = True
        else:
            print(f"{VENDOR}: read in pages of 5, {len(paged)} chat models")
            if paged != whole:
                print(f"{VENDOR}: FAIL, the list in pages is not the same list")
                failed = True
        if not models:
            print(f"{VENDOR}: FAIL, a real key listed no chat models")
            failed = True
        stray = [model["id"] for model in models if helper.NOT_CHAT.search(model["id"])]
        if stray:
            print(f"{VENDOR}: FAIL, models that are not chat models were listed: {', '.join(stray)}")
            failed = True
else:
    print(f"{VENDOR}: no real key given, so the listed models are NOT checked")
sys.exit(1 if failed else 0)
