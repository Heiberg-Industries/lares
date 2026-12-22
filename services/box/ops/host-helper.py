#!/usr/bin/env python3
"""The host helper: the four changes the keeper may ask the server for, one read-only question, and nothing else.

The keeper runs in a container and cannot write the main model-provider key file or restart the model
gateway. This helper runs as root on the host, started by systemd when something connects to its socket
(ops/lares-host-helper.socket). The socket lives in a root-owned folder that is mounted into the keeper
container only. It answers exactly five requests (docs/decisions/0043-the-host-helper.md):

  {"id": "<request id>", "action": "provider-key.swap", "input": {"key": "<the new key>"}}
  {"id": "<request id>", "action": "models.set", "input": {"models": {"utility": "<provider/model>", ...},
                                                       "prices": {"utility": {"input": "3", "output": "15", "cacheRead": "0.3", "cacheWrite": "3.75"}},
                                                       "notCounted": ["gate"]}}
  {"id": "<request id>", "action": "vendor-key.set", "input": {"vendor": "openai" | "mistral", "key": "<the key>"}}
  {"id": "<request id>", "action": "vendor-key.remove", "input": {"vendor": "openai" | "mistral"}}
  {"id": "<request id>", "action": "vendor-models.list", "input": {}}

The last one changes nothing. It says, for Anthropic, OpenAI and Mistral, whether a key is saved and, for a vendor with a key, which
chat models the vendor lists for it. It is answered at once, takes no lock, and leaves no record in result.json. The key
is sent only to its own vendor's model list and is never in the answer or a log; a vendor that cannot be asked is
reported as "list unavailable" with a short fixed reason, and the other vendors still answer.

Anything else is refused and logged by its action name only, never its content. A key is never written to a log,
to the result file, or to an answer.

`prices` (US dollars per million tokens) and `notCounted` are optional, and follow the rules of `lares models set`
(docs/decisions/0042-owner-prices-and-uncounted-jobs.md): only for a job being moved in the same request, never both for one
job, never for a job moving onto the main model. Each finished model change keeps a record of what moved (which job, from
which model to which, and whether its prices were typed, taken from the table, or it is not counted, with typed prices) in result.json and
the history, and writes it to the helper's log. A model change carries no key, so the record holds none.

The work runs in this process after a short answer ({"state": "running"}), because a change of models recreates
the keeper and the keeper cannot wait for an answer from a process it is restarting. The keeper asks again with
the same id to learn how it went; the last outcome is kept in result.json beside the socket. One change at a time:
a second request with another id while one is running is refused as busy.

Each change checks first, writes, restarts the gateway, waits for it to be healthy and, if that fails, puts back
what it replaced. It runs the same code as `lares provider-key set` and `lares models set` (budget-commands.py),
under the same lock, so the terminal commands keep working and never interleave with this.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import re
import shutil
import socket
import stat
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("budget_commands", HERE / "budget-commands.py")
budget = importlib.util.module_from_spec(spec)
assert spec and spec.loader
sys.modules.setdefault("budget_commands", budget)
spec.loader.exec_module(budget)

SOCKET_DIRECTORY = "/run/lares-host-helper"
SOCKET_NAME = "helper.sock"
RESULT_NAME = "result.json"
HISTORY_NAME = "history.json"
HISTORY_KEPT = 50
MAX_REQUEST_BYTES = 16_384
READ_SECONDS = 5
QUIET_WAIT_SECONDS = 120
CHECK_SECONDS = 15
REQUEST_ID = re.compile(r"[A-Za-z0-9-]{8,64}")
LIST_ACTION = "vendor-models.list"
ACTIONS = ("provider-key.swap", "models.set", "vendor-key.set", "vendor-key.remove", LIST_ACTION)
# The vendors whose extra key the helper may write or remove: the key file is `<vendor>-provider-key`, as the gateway's
# stack file expects (lib/gateway-config.ts, vendorKeySecret). The main key stays with provider-key.swap.
VENDORS = ("openai", "mistral")
# The vendors whose chat models vendor-models.list lists. Wider than VENDORS: the main key is asked with, never set or removed there.
LISTED_VENDORS = ("anthropic", "openai", "mistral")
VENDOR_NAMES = budget.VENDOR_NAMES
JOB_NAMES = {"brain": "the main model", "writer": "Writer", "utility": "Utility", "gate": "Gate"}
# The four prices of a typed price, the same as `--<job>-prices input,output,cacheRead,cacheWrite` on the terminal command.
PRICE_FIELDS = ("input", "output", "cacheRead", "cacheWrite")
PRICE_TEXT = re.compile(r"[0-9]{1,6}(\.[0-9]{1,6})?")
# The cheapest call each provider has that proves a key: its model list. Same calls as `lares doctor --test-model`.
KEY_CHECKS = {
    "anthropic": ("https://api.anthropic.com/v1/models?limit=1", lambda key: {"x-api-key": key, "anthropic-version": "2023-06-01"}),
    "openai": ("https://api.openai.com/v1/models", lambda key: {"authorization": f"Bearer {key}"}),
    "mistral": ("https://api.mistral.ai/v1/models", lambda key: {"authorization": f"Bearer {key}"}),
}
# vendor-models.list: the same model-list calls as the key check, read in full. Each vendor has its own deadline and they
# are asked side by side, so a slow vendor holds the answer up by LIST_SECONDS at most. Anthropic's list comes in pages (the
# largest is 1000); all of them are read, together within the one deadline and the one size limit.
LIST_URLS = {"anthropic": "https://api.anthropic.com/v1/models?limit=1000", "openai": KEY_CHECKS["openai"][0], "mistral": KEY_CHECKS["mistral"][0]}
LIST_SECONDS = 10
MAX_LIST_BYTES = 4_194_304
MAX_MODELS = 300
MODEL_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}")
MODEL_DISPLAY = re.compile(r"[\x20-\x7e]{1,120}")
# A chat model only: what the console can put on a job. OpenAI's list says nothing about what a model does, so its chat
# families are named and the rest of its list (embedding, audio, image, moderation and older completion models) is left out.
# Mistral says so itself (capabilities.completion_chat), but it also marks its Voxtral audio models as chat models, so
# those are left out by name: the live probe found voxtral-small-2507 and voxtral-small-latest marked completion_chat.
OPENAI_CHAT = re.compile(r"(gpt-|chatgpt-|o[0-9])")
NOT_CHAT = re.compile(r"embed|whisper|tts|audio|realtime|transcribe|voxtral|image|dall-e|moderation|instruct|ocr", re.IGNORECASE)


class Refused(Exception):
    """The request is not one the helper does, or cannot be done now. The message is safe to send back."""


class Failed(Exception):
    """The change was tried and did not hold. The message is safe to send back and to log."""


class Unavailable(Exception):
    """A vendor's model list could not be had. The message is a fixed phrase, safe to send back and to log."""


def log(message: str) -> None:
    print(f"lares-host-helper: {message}", file=sys.stderr, flush=True)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """The key is sent to the provider's own address only; a redirect is an answer, not somewhere to follow it."""

    def redirect_request(self, *arguments: Any, **keywords: Any) -> None:
        return None


def check_key(provider: str, key: str, opener: Any = None) -> None:
    """Ask the provider for its model list with the new key. Only a 2xx with a list is accepted."""
    if provider not in KEY_CHECKS:
        raise Refused(f"There is no key check for the provider '{provider}', so its key was not changed.")
    url, headers = KEY_CHECKS[provider]
    request = urllib.request.Request(url, headers={**headers(key), "Accept-Encoding": "identity"}, method="GET")
    try:
        with (opener or urllib.request.build_opener(NoRedirect)).open(request, timeout=CHECK_SECONDS) as answer:
            status, body = answer.status, answer.read(65_536)
    except urllib.error.HTTPError as error:
        status, body = error.code, b""
    except (OSError, ValueError):
        raise Refused(f"The model provider ({provider}) could not be reached to check the key, so the key was not changed.") from None
    if status == 401:
        raise Refused("The model provider refused this key (HTTP 401), so the key was not changed.")
    if status in (404, 405):
        raise Refused(f"The model provider has no model list to check the key against (HTTP {status}), so the key was not changed.")
    try:
        listed = isinstance(json.loads(body).get("data"), list)
    except (ValueError, AttributeError):
        listed = False
    if not 200 <= status < 300 or not listed:
        raise Refused(f"The model provider's answer (HTTP {status}) says nothing about the key, so the key was not changed.")


def wait_until_quiet(installation: Any, seconds: float = QUIET_WAIT_SECONDS) -> None:
    """An agent in the middle of a reply finishes first, up to two minutes. Reads the keeper's own count of replies in progress;
    a keeper that does not report one (an older release) counts as quiet, so a change is never held up by a missing signal."""
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        try:
            busy = (installation.host_action("replies.in-progress", {}) or {}).get("count", 0)
        except (budget.KeeperRefused, budget.KeeperUnclear):
            return
        if not busy:
            return
        time.sleep(2)


def snapshot(installation: Any, paths: list[str]) -> dict[str, tuple[bytes, int, int, int] | None]:
    kept: dict[str, tuple[bytes, int, int, int] | None] = {}
    for logical in paths:
        target = installation.at(logical)
        try:
            info = target.lstat()
            kept[logical] = (target.read_bytes(), stat.S_IMODE(info.st_mode), info.st_uid, info.st_gid)
        except FileNotFoundError:
            kept[logical] = None
    return kept


def put_back(installation: Any, kept: dict[str, tuple[bytes, int, int, int] | None]) -> None:
    for logical, held in kept.items():
        target = installation.at(logical)
        if held is None:
            target.unlink(missing_ok=True)
        else:
            budget.write_atomic(target, held[0], held[1], held[2], held[3])


def swap_provider_key(installation: Any, key: str) -> str:
    settings = installation.read_settings("/etc/lares/installation.env")
    provider = settings.get("LARES_MODEL", "").split("/", 1)[0]
    if not provider:
        raise Refused("installation.env does not name the main model, so the key was not changed.")
    if not budget.PROVIDER_KEY_BYTES or not 1 <= len(key) <= budget.PROVIDER_KEY_BYTES or re.fullmatch(r"[\x21-\x7e]+", key) is None:
        raise Refused("That is not a usable key. It must be one line, up to 4096 characters, with no spaces. The key was not changed.")
    target = installation.at(budget.INSTALLATION_PROVIDER_KEY_FILE)
    try:
        info = os.lstat(target)
    except OSError:
        raise Refused("There is no main provider key file to replace, so the key was not changed.") from None
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise Refused("The main provider key file is not a plain file, so the key was not changed.")
    check_key(provider, key)
    old = target.read_bytes()
    wait_until_quiet(installation)
    budget.write_atomic(target, (key + "\n").encode("ascii"), budget.PROVIDER_KEY_MODE, budget.ROOT_UID, info.st_gid)
    problem = ""
    try:
        restarted = installation.stack_compose("restart", "lares-gateway")
        if restarted.returncode != 0:
            problem = "the model gateway could not be restarted"
        else:
            budget.watch_gateway(installation)
    except budget.Stop:
        problem = "the model gateway did not stay up with the new key"
    except subprocess.TimeoutExpired:
        problem = "restarting the model gateway took too long"
    except OSError:
        problem = "the model gateway could not be restarted on this server"
    if not problem:
        return "The main AI key is replaced and the model gateway is running with it."
    try:
        budget.write_atomic(target, old, budget.PROVIDER_KEY_MODE, budget.ROOT_UID, info.st_gid)
    except OSError:
        old = b""
        raise Failed(f"The key was not changed: {problem}. The old key could not be written back, so the key file now holds "
                     "the new key. Set the key you want with: sudo lares provider-key set. Then check: sudo lares doctor") from None
    old = b""
    incomplete = (f"The key was not changed: {problem}. Recovery is incomplete: the old key is back on disk, but the model "
                  "gateway may still be running with the new key. Restart the model gateway by hand, "
                  "then check it with: sudo lares doctor")
    try:
        again = installation.stack_compose("restart", "lares-gateway")
        if again.returncode != 0:
            raise Failed(incomplete)
        budget.watch_gateway(installation)
    except (budget.Stop, subprocess.TimeoutExpired, OSError):
        raise Failed(incomplete) from None
    raise Failed(f"The key was not changed: {problem}. The old key is back and the model gateway is running with it.")


def jobs_on_vendor(installation: Any, vendor: str) -> list[str]:
    """The jobs that run on a vendor, read from installation.env (the setting the gateway's config is built from), never from
    the request. A job with no model of its own runs on the main model. Returns the main provider as a vendor too."""
    settings = installation.read_settings("/etc/lares/installation.env")
    brain = settings.get("LARES_MODEL", "")
    if not brain:
        raise Refused("installation.env does not name the main model, so no key was changed.")
    found = []
    if brain.split("/", 1)[0] == vendor:
        found.append("brain")
    for purpose in budget.PURPOSES:
        chosen = settings.get(f"LARES_MODEL_{purpose.upper()}") or brain
        if chosen.split("/", 1)[0] == vendor and chosen != brain:
            found.append(purpose)
    return found


def restart_gateway_or_problem(installation: Any) -> str:
    """Restart the gateway and watch it. Returns what went wrong, or an empty string."""
    try:
        restarted = installation.stack_compose("restart", "lares-gateway")
        if restarted.returncode != 0:
            return "the model gateway could not be restarted"
        budget.watch_gateway(installation)
    except budget.Stop:
        return "the model gateway did not stay up"
    except subprocess.TimeoutExpired:
        return "restarting the model gateway took too long"
    except OSError:
        return "the model gateway could not be restarted on this server"
    return ""


def put_back_vendor_key(installation: Any, target: Path, old: bytes | None, uid_gid: tuple[int, int], what: str, problem: str) -> None:
    """Put the previous key file back (or remove the new one), restart the gateway again and say how it ended. Always raises Failed."""
    try:
        if old is None:
            target.unlink(missing_ok=True)
        else:
            budget.write_atomic(target, old, budget.PROVIDER_KEY_MODE, budget.ROOT_UID, uid_gid[1])
    except OSError:
        old = None
        raise Failed(f"The {what} was not changed: {problem}. The previous setting could not be put back. "
                     "Check with: sudo lares doctor") from None
    old = None
    incomplete = (f"The {what} was not changed: {problem}. Recovery is incomplete: the previous setting is back on disk, but the model "
                  "gateway may still be running with the new one. Restart the model gateway by hand, then check it with: sudo lares doctor")
    if restart_gateway_or_problem(installation):
        raise Failed(incomplete)
    raise Failed(f"The {what} was not changed: {problem}. The previous setting is back and the model gateway is running with it.")


def set_vendor_key(installation: Any, vendor: str, key: str) -> str:
    name = VENDOR_NAMES[vendor]
    if not 1 <= len(key) <= budget.PROVIDER_KEY_BYTES or re.fullmatch(r"[\x21-\x7e]+", key) is None:
        raise Refused("That is not a usable key. It must be one line, up to 4096 characters, with no spaces. The key was not changed.")
    main = installation.read_settings("/etc/lares/installation.env").get("LARES_MODEL", "").split("/", 1)[0]
    if not main:
        raise Refused("installation.env does not name the main model, so no key was changed.")
    if main == vendor:
        raise Refused(f"{name} is the main model's provider, so its key is the main AI key. Change that one instead. The key was not changed.")
    main_file = installation.at(budget.INSTALLATION_PROVIDER_KEY_FILE)
    target = budget.vendor_key_path(installation, vendor)
    try:
        group = os.lstat(main_file).st_gid
    except OSError:
        raise Refused("There is no main provider key file, so this is not a finished installation. The key was not changed.") from None
    old: bytes | None = None
    try:
        info = os.lstat(target)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise Refused(f"The {name} key file is not a plain file, so the key was not changed.")
        old, group = target.read_bytes(), info.st_gid
    except FileNotFoundError:
        pass
    except OSError:
        raise Refused(f"The {name} key file could not be read, so the key was not changed.") from None
    check_key(vendor, key)
    wait_until_quiet(installation)
    try:
        budget.write_atomic(target, (key + "\n").encode("ascii"), budget.PROVIDER_KEY_MODE, budget.ROOT_UID, group)
    except OSError:
        raise Failed(f"The {name} key was not changed: it could not be written. Check with: sudo lares doctor") from None
    problem = restart_gateway_or_problem(installation)
    if not problem:
        return f"The {name} key is saved and the model gateway is running with it."
    put_back_vendor_key(installation, target, old, (0, group), f"{name} key", problem)
    return ""


def remove_vendor_key(installation: Any, vendor: str) -> str:
    name = VENDOR_NAMES[vendor]
    on = jobs_on_vendor(installation, vendor)
    if "brain" in on:
        raise Refused(f"{name} is the main model's provider, so its key is the main AI key and cannot be removed. The key was not removed.")
    if on:
        jobs = [JOB_NAMES[job] for job in on]
        raise Refused(f"Move {' and '.join(jobs)} off {name} first. The {name} key was not removed.")
    target = budget.vendor_key_path(installation, vendor)
    try:
        info = os.lstat(target)
    except FileNotFoundError:
        return f"There was no {name} key. Nothing was changed."
    except OSError:
        raise Refused(f"The {name} key file could not be read, so the key was not removed.") from None
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise Refused(f"The {name} key file is not a plain file, so the key was not removed.")
    old = target.read_bytes()
    wait_until_quiet(installation)
    try:
        target.unlink()
    except OSError:
        old = b""
        raise Failed(f"The {name} key was not removed: the file could not be deleted. Check with: sudo lares doctor") from None
    problem = restart_gateway_or_problem(installation)
    if not problem:
        old = b""
        return f"The {name} key is removed and the model gateway is running without it. Revoke it at {name} as well: removing it here does not cancel it there."
    put_back_vendor_key(installation, target, old, (0, info.st_gid), f"{name} key", problem)
    return ""


def read_page(body: bytes) -> tuple[list[Any], dict[str, Any]]:
    """The entries of one model-list answer, and the whole answer for its paging fields."""
    try:
        page = json.loads(body)
        data = page.get("data")
    except (ValueError, AttributeError):
        data = None
    if not isinstance(data, list):
        raise Unavailable("the vendor's answer could not be read")
    return data, page


def chat_models(vendor: str, data: list[Any]) -> list[dict[str, str]]:
    """The chat models among a vendor's model-list entries, sorted by id. Anything that is not a well-formed entry is skipped."""
    found: dict[str, dict[str, str]] = {}
    for entry in data:
        if not isinstance(entry, dict):
            continue
        model = entry.get("id")
        if not isinstance(model, str) or MODEL_ID.fullmatch(model) is None or NOT_CHAT.search(model):
            continue
        if vendor == "openai" and OPENAI_CHAT.match(model) is None:
            continue
        if vendor == "mistral":
            capabilities = entry.get("capabilities")
            if not isinstance(capabilities, dict) or capabilities.get("completion_chat") is not True:
                continue
        listed = {"id": model}
        display = entry.get("display_name") if vendor != "mistral" else entry.get("name")
        if isinstance(display, str) and display != model and MODEL_DISPLAY.fullmatch(display):
            listed["name"] = display
        found[model] = listed
    return [found[model] for model in sorted(found)][:MAX_MODELS]


def fetch_page(url: str, headers: dict[str, str], opener: Any, seconds: float, room: int) -> bytes:
    """One model-list answer. Every failure is a fixed phrase: nothing the vendor or the network says is repeated, so the key
    cannot travel back in an error."""
    request = urllib.request.Request(url, headers={**headers, "Accept-Encoding": "identity"}, method="GET")
    try:
        with (opener or urllib.request.build_opener(NoRedirect)).open(request, timeout=seconds) as answer:
            status, body = answer.status, answer.read(room + 1)
    except urllib.error.HTTPError as error:
        if error.code in (401, 403):
            raise Unavailable(f"the vendor refused the saved key (HTTP {error.code})") from None
        raise Unavailable(f"the vendor answered HTTP {error.code}") from None
    except (socket.timeout, TimeoutError):
        raise Unavailable("the vendor did not answer in time") from None
    except (OSError, ValueError):
        raise Unavailable("the vendor could not be reached") from None
    if not 200 <= status < 300:
        raise Unavailable(f"the vendor answered HTTP {status}")
    if len(body) > room:
        raise Unavailable("the vendor's answer was too large")
    return body


def fetch_vendor_models(vendor: str, key: str, opener: Any = None) -> list[dict[str, str]]:
    """Ask one vendor for its model list with its own key: every page of it, or none. A list with a page missing would look
    complete, so any page that fails makes the whole list unavailable."""
    headers = KEY_CHECKS[vendor][1](key)
    deadline = time.monotonic() + LIST_SECONDS
    room, seconds = MAX_LIST_BYTES, float(LIST_SECONDS)
    url, entries, asked = LIST_URLS[vendor], [], set()
    while True:
        body = fetch_page(url, headers, opener, seconds, room)
        data, page = read_page(body)
        entries += data
        if vendor != "anthropic" or page.get("has_more") is not True:
            return chat_models(vendor, entries)
        after = page.get("last_id")
        if not isinstance(after, str) or MODEL_ID.fullmatch(after) is None or after in asked:
            raise Unavailable("the vendor's answer could not be read")
        asked.add(after)
        room -= len(body)
        seconds = deadline - time.monotonic()
        if seconds <= 0:
            raise Unavailable("the vendor did not answer in time")
        url = f"{LIST_URLS[vendor]}&after_id={urllib.parse.quote(after, safe='')}"


def list_vendor_models(installation: Any, opener: Any = None) -> list[dict[str, Any]]:
    """For each vendor: whether a key is saved and, with a key, its chat models or why the list is unavailable. Changes
    nothing. A vendor with no key is never called."""
    try:
        main = installation.read_settings("/etc/lares/installation.env").get("LARES_MODEL", "").split("/", 1)[0]
    except budget.Stop:
        raise Refused("installation.env could not be read, so the vendors' models were not listed.") from None
    answers: dict[str, dict[str, Any]] = {}
    asked: list[tuple[str, threading.Thread]] = []

    def ask(vendor: str, key: str) -> None:
        try:
            answers[vendor] = {"models": fetch_vendor_models(vendor, key, opener)}
        except Unavailable as error:
            answers[vendor] = {"unavailable": str(error)}
        except Exception as error:  # the type only: nothing in an unexpected error is known to be free of the key
            answers[vendor] = {"unavailable": f"an unexpected error ({type(error).__name__})"}

    for vendor in LISTED_VENDORS:
        try:
            key = budget.saved_vendor_key(installation, vendor, main)
        except budget.KeyUnreadable as error:
            answers[vendor] = {"key": "saved", "unavailable": str(error)}
            continue
        if key is None:
            answers[vendor] = {"key": "none"}
            continue
        thread = threading.Thread(target=ask, args=(vendor, key), daemon=True)
        key = ""
        thread.start()
        asked.append((vendor, thread))
    deadline = time.monotonic() + LIST_SECONDS + 5
    for vendor, thread in asked:
        thread.join(max(0.0, deadline - time.monotonic()))
        found = answers.get(vendor) if not thread.is_alive() else None
        answers[vendor] = {"key": "saved", **(found or {"unavailable": "the vendor did not answer in time"})}
    return [{"vendor": vendor, "name": VENDOR_NAMES[vendor], **({"main": True} if vendor == main else {}), **answers[vendor]}
            for vendor in LISTED_VENDORS]


def describe_lists(vendors: list[dict[str, Any]]) -> str:
    """For the log: each vendor's state and how many models, never a key."""
    return ", ".join(f"{entry['vendor']} " + ("no key" if entry["key"] == "none" else f"{len(entry['models'])} chat models"
                     if "models" in entry else f"list unavailable ({entry['unavailable']})") for entry in vendors)


MODEL_FILES = ["/etc/lares/installation.env", budget.POLICY_FILE, budget.STATE_FILE, "/opt/lares/compose.yaml",
               "/etc/lares/litellm-config.yaml", "/etc/lares/litellm-config.yaml.profile.json"]


def check_model_request(payload: dict[str, Any]) -> tuple[dict[str, str], dict[str, dict[str, str]], list[str]]:
    """The shape and the rules of a models.set request that need nothing from the server. A refusal says why in plain words."""
    models = payload.get("models")
    if set(payload) - {"models", "prices", "notCounted"} or not isinstance(models, dict) or not all(
            isinstance(k, str) and isinstance(v, str) for k, v in models.items()):
        raise Refused("Changing models takes {models: {job: provider/model}}, and for a job being moved either its prices or Not counted. "
                      "Nothing was changed.")
    if not models or set(models) - set(budget.PURPOSES) or not all(budget.MODEL_NAME.fullmatch(v) for v in models.values()):
        raise Refused("Say which jobs move (writer, utility or gate), each to a model written provider/model. Nothing was changed.")
    prices = payload.get("prices", {})
    uncounted = payload.get("notCounted", [])
    if not isinstance(prices, dict) or not isinstance(uncounted, list) or not all(isinstance(job, str) for job in uncounted):
        raise Refused("Prices are given per job, and Not counted as a list of jobs. Nothing was changed.")
    named = set(prices) | set(uncounted)
    if named - set(budget.PURPOSES):
        raise Refused("Prices and Not counted are only for the writer, utility or gate job, never for the main model or the "
                      "embedding model. Nothing was changed.")
    if len(set(uncounted)) != len(uncounted):
        raise Refused("A job is named twice as Not counted. Nothing was changed.")
    if named - set(models):
        raise Refused("Prices or Not counted were given for a job that is not being moved: "
                      + ", ".join(sorted(named - set(models))) + ". Name its model too. Nothing was changed.")
    both = sorted(set(prices) & set(uncounted))
    if both:
        raise Refused("A job is either given prices or not counted, not both: " + ", ".join(both) + ". Nothing was changed.")
    for job, typed in prices.items():
        if not isinstance(typed, dict) or set(typed) != set(PRICE_FIELDS) or not all(
                isinstance(typed[name], str) and PRICE_TEXT.fullmatch(typed[name]) for name in PRICE_FIELDS):
            raise Refused(f"The {job} prices need four numbers in US dollars per million tokens: input, output, cacheRead and "
                          "cacheWrite (0 where the vendor does not charge it). Nothing was changed.")
    return dict(models), {job: dict(typed) for job, typed in prices.items()}, list(uncounted)


def planned_changes(installation: Any, chosen: dict[str, str], prices: dict[str, dict[str, str]], uncounted: list[str]) -> list[dict[str, Any]]:
    """What the request moves, read against installation.env: the record kept of the change. Refuses, before anything is
    touched, a price or Not counted for a job moving onto the main model or staying on its own model (the terminal command's rules)."""
    settings = installation.read_settings("/etc/lares/installation.env")
    main = settings.get("LARES_MODEL", "")
    if not main:
        raise Refused("installation.env does not name the main model, so the models were not changed.")
    pending = bool((installation.load_state() or {}).get("modelsChange"))
    changes: list[dict[str, Any]] = []
    for job in budget.PURPOSES:
        if job not in chosen:
            continue
        before = settings.get(f"LARES_MODEL_{job.upper()}") or main
        asked = job in prices or job in uncounted
        if asked and chosen[job] == main:
            raise Refused(f"The {job} job would run the main model, and the main model's prices apply to it. A price or Not counted "
                          "cannot be set for it separately. Nothing was changed.")
        if asked and not pending and before == chosen[job]:
            raise Refused(f"The {job} job already runs {chosen[job]}. Its prices or Not counted cannot be changed for the same model; "
                          "move it to another model and back. Nothing was changed.")
        entry: dict[str, Any] = {"job": job, "from": before, "to": chosen[job],
                                 "pricing": "not-counted" if job in uncounted else "typed" if job in prices
                                 else "main" if chosen[job] == main else "kept" if before == chosen[job] else "table"}
        if job in prices:
            entry["prices"] = dict(prices[job])
        changes.append(entry)
    return changes


def describe_changes(changes: list[dict[str, Any]]) -> str:
    words = {"not-counted": "NOT COUNTED", "typed": "with typed prices", "main": "with the main model's prices",
             "table": "with the price table's prices", "kept": "keeping its saved prices or choice"}
    parts = []
    for change in changes:
        priced = words[change["pricing"]]
        if change.get("prices"):
            priced += " (" + ", ".join(f"{name} ${change['prices'][name]}" for name in PRICE_FIELDS) + " per million tokens)"
        parts.append(f"{change['job']} {change['from']} -> {change['to']}, {priced}")
    return "; ".join(parts)


def change_models(installation: Any, chosen: dict[str, str], prices: dict[str, dict[str, str]] | None = None,
                  uncounted: list[str] | None = None, record: dict[str, Any] | None = None) -> str:
    prices, uncounted = prices or {}, uncounted or []
    if not chosen or any(purpose not in budget.PURPOSES for purpose in chosen):
        raise Refused("Say which jobs move: writer, utility or gate. Nothing was changed.")
    changes = planned_changes(installation, chosen, prices, uncounted)
    if record is not None:
        record["changes"] = changes
    kept = snapshot(installation, MODEL_FILES)
    wait_until_quiet(installation)
    # Built by the terminal command's own parser, so every option models_set reads (prices included) exists.
    arguments = ["--prefix", str(installation.prefix), "--image", str(installation.image), "--release", str(installation.release),
                 "models-set", "--yes"]
    for purpose in budget.PURPOSES:
        if chosen.get(purpose):
            arguments += [f"--{purpose}-model", chosen[purpose]]
        if purpose in prices:
            arguments += [f"--{purpose}-prices", ",".join(prices[purpose][name] for name in PRICE_FIELDS)]
        if purpose in uncounted:
            arguments += [f"--{purpose}-not-counted"]
    if uncounted:
        # The owner chose Not counted explicitly in this request, after the warning the console shows (ADR-0042), so this is
        # the confirmation the terminal asks for. It is never added for a job the request did not name.
        arguments += ["--confirm-not-counted"]
    options = budget.parse_arguments(arguments)
    try:
        finished = budget.models_set(installation, options)
        if finished:
            raise Failed("The change did not finish: some agents that were running could not be started again. "
                         "Run `sudo lares models set` with the same models to finish it, or check with `sudo lares doctor`.")
        log(f"models.set changed: {describe_changes(changes)}")
        return "The models are changed and the spending keys are on them: " + ", ".join(
            f"{p} runs {m}" + (" and is not counted" if p in uncounted else " at the prices you typed" if p in prices else "")
            for p, m in chosen.items()) + "."
    except (budget.Stop, subprocess.TimeoutExpired, budget.KeeperRefused, budget.KeeperUnclear, OSError) as error:
        if isinstance(error, subprocess.TimeoutExpired):
            message = "A step took too long."
        elif isinstance(error, (budget.KeeperRefused, budget.KeeperUnclear)):
            message = f"The change did not finish: {error}."
        elif isinstance(error, OSError):
            message = "A file or program the change needed could not be used."
        else:
            message = str(error)
        moved = (installation.load_state() or {}).get("replacement")
        if moved or kept[budget.STATE_FILE] is None:
            # Spending keys have begun to move, or there was no setup to go back to: going back would leave keys that match
            # no policy. The terminal command carries on from here and says what is left.
            message = message.replace(" Nothing was changed.", "")
            raise Failed(f"{message} The change is unfinished; run `sudo lares models set` with the same models to finish it, "
                         "or check with `sudo lares doctor`.") from None
        if snapshot(installation, MODEL_FILES) == kept:
            # The request was refused before anything moved: there is nothing to put back and no reason to restart a service.
            raise Failed(message) from None
        put_back(installation, kept)
        shutil.rmtree(installation.at(budget.STAGE_PARENT), ignore_errors=True)
        problem = "the gateway or the keeper did not come back"
        try:
            budget.keep_service_log(installation, installation.stack_compose, "lares-gateway", "gateway")
            budget.keep_service_log(installation, installation.keeper_compose, "lares-keeper", "keeper")
            if installation.stack_compose("up", "-d", "--force-recreate", "lares-gateway").returncode != 0:
                raise budget.Stop("gateway recreate failed")
            budget.watch_gateway(installation)
            if installation.keeper_compose("up", "-d", "--force-recreate", "lares-keeper").returncode != 0:
                raise budget.Stop("keeper recreate failed")
            budget.wait_for_keeper(installation)
            problem = ""
        except (budget.Stop, subprocess.TimeoutExpired, OSError):
            pass
        suffix = " Everything is put back as it was." if not problem else f" Everything is put back, but {problem}. Check with: sudo lares doctor"
        raise Failed(f"The models were not changed: {message}{suffix}") from None


class Helper:
    def __init__(self, installation: Any, directory: Path) -> None:
        self.installation = installation
        self.directory = directory
        self.running: str | None = None
        self.guard = threading.Lock()
        # Where vendor-models.list sends its calls; None is the network (tests give a stand-in).
        self.opener: Any = None

    def result_file(self) -> Path:
        return self.directory / RESULT_NAME

    def last(self) -> dict[str, Any] | None:
        try:
            value = json.loads(self.result_file().read_text(encoding="utf-8"))
            return value if isinstance(value, dict) else None
        except (OSError, ValueError):
            return None

    def history(self) -> dict[str, Any]:
        try:
            value = json.loads((self.directory / HISTORY_NAME).read_text(encoding="utf-8"))
            return value if isinstance(value, dict) else {}
        except (OSError, ValueError):
            return {}

    def recorded(self, request_id: str) -> dict[str, Any] | None:
        """How a finished request went, even when later requests have finished since."""
        last = self.last()
        if last and last.get("id") == request_id:
            return last
        found = self.history().get(request_id)
        return found if isinstance(found, dict) else None

    def record(self, request_id: str, action: str, state: str, message: str, extra: dict[str, Any] | None = None) -> None:
        """`extra` is the change record of a model change (what moved); it never holds a key."""
        at = int(time.time())
        body = {"id": request_id, "action": action, "state": state, "message": message, "at": at, **(extra or {})}
        budget.write_atomic(self.result_file(), (json.dumps(body) + "\n").encode(), 0o600)
        if state != "running":
            kept = self.history()
            kept.pop(request_id, None)
            kept[request_id] = {"state": state, "message": message, "at": at, **(extra or {})}
            while len(kept) > HISTORY_KEPT:
                kept.pop(next(iter(kept)))
            budget.write_atomic(self.directory / HISTORY_NAME, (json.dumps(kept) + "\n").encode(), 0o600)

    def parse(self, line: bytes) -> tuple[str, str, dict[str, Any]]:
        try:
            request = json.loads(line.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            raise Refused("The request could not be read.") from None
        if not isinstance(request, dict):
            raise Refused("The request could not be read.")
        action = request.get("action")
        if action not in ACTIONS:
            # Only a short, fixed description: the action's own text may be anything, so it is not repeated.
            log("refused a request that is not one of the five the helper does")
            raise Refused("The helper does five things only: swap the main AI key, change a job's model, set or remove an OpenAI or "
                          "Mistral key, and list the chat models of the vendors that have a key.")
        request_id = request.get("id")
        if not isinstance(request_id, str) or REQUEST_ID.fullmatch(request_id) is None:
            raise Refused("A request needs an id of 8 to 64 letters, digits and dashes.")
        payload = request.get("input")
        if not isinstance(payload, dict) or set(request) - {"id", "action", "input"}:
            raise Refused("The request has parts the helper does not take.")
        return action, request_id, payload

    def handle(self, line: bytes) -> dict[str, Any]:
        try:
            action, request_id, payload = self.parse(line)
            if action == LIST_ACTION:
                # Read-only: answered at once, beside any change that is running, with no record and no lock.
                if payload:
                    raise Refused("Listing the vendors' models takes nothing else.")
                vendors = list_vendor_models(self.installation, self.opener)
                log(f"{LIST_ACTION} answered: {describe_lists(vendors)}")
                return {"ok": True, "result": {"state": "done", "vendors": vendors}}
            with self.guard:
                last = self.recorded(request_id)
                if self.running == request_id:
                    return {"ok": True, "result": {"state": "running"}}
                if self.running is not None:
                    raise Refused("Another change is being made. Try again when it is done.")
                if last and last.get("state") == "running":
                    # A "running" record with no worker in this process: the helper stopped mid-change.
                    last = {"state": "failed", "message": (
                        "The change was interrupted when the helper stopped, so it may be partly done. "
                        "Check with `sudo lares doctor`, then run the matching `sudo lares provider-key set` "
                        "or `sudo lares models set` to finish it.")}
                    self.record(request_id, action, last["state"], last["message"])
                if last:
                    # The same request again is a question about how it went, never a second change.
                    answer = {"state": last["state"], "message": last["message"]}
                    if isinstance(last.get("changes"), list):
                        answer["changes"] = last["changes"]
                    return {"ok": True, "result": answer}
                extra: dict[str, Any] = {}
                if action == "provider-key.swap":
                    if set(payload) != {"key"} or not isinstance(payload["key"], str):
                        raise Refused("Swapping the main key takes exactly the new key. Other vendors' keys are not changed here yet.")
                    work: Any = lambda: swap_provider_key(self.installation, payload["key"])
                elif action in ("vendor-key.set", "vendor-key.remove"):
                    vendor = payload.get("vendor")
                    wanted = {"vendor", "key"} if action == "vendor-key.set" else {"vendor"}
                    if set(payload) != wanted or vendor not in VENDORS or (action == "vendor-key.set" and not isinstance(payload["key"], str)):
                        raise Refused("Say which vendor (openai or mistral)" + (", with its key." if action == "vendor-key.set" else "."))
                    if action == "vendor-key.set":
                        work = lambda: set_vendor_key(self.installation, vendor, payload["key"])
                    else:
                        work = lambda: remove_vendor_key(self.installation, vendor)
                else:
                    models, prices, uncounted = check_model_request(payload)
                    work = lambda: change_models(self.installation, models, prices, uncounted, extra)
                self.record(request_id, action, "running", "")
                self.running = request_id
            threading.Thread(target=self.work, args=(request_id, action, work, extra), daemon=False).start()
            return {"ok": True, "result": {"state": "running"}}
        except Refused as error:
            return {"ok": False, "outcome": "refused", "error": str(error)}
        except OSError:
            return {"ok": False, "outcome": "failed", "error": "The helper could not write its record, so nothing was started. Try again."}

    def work(self, request_id: str, action: str, work: Any, extra: dict[str, Any] | None = None) -> None:
        state, message = "failed", "The change stopped before it finished."
        try:
            beside_update = budget.hold_beside_update(self.installation.prefix)
            try:
                lock = self.installation.lock()
            except budget.Stop as error:
                state, message = "refused", f"{error} Nothing was changed."
            else:
                try:
                    state, message = "done", work()
                finally:
                    os.close(lock)
            finally:
                if beside_update is not None:
                    os.close(beside_update)
        except Refused as error:
            state, message = "refused", str(error)
        except Failed as error:
            state, message = "failed", str(error)
        except budget.Stop as error:
            state, message = "failed", str(error)
        except Exception as error:  # the message is the type only: nothing in an unexpected error is known to be free of the key
            state, message = "failed", f"The change stopped with an unexpected error ({type(error).__name__}). Check with: sudo lares doctor"
        finally:
            with self.guard:
                try:
                    self.record(request_id, action, state, message, extra)
                except OSError:
                    log(f"{action} {state}: the result could not be written")
                finally:
                    self.running = None
        log(f"{action} {state}")

    def serve_connection(self, client: socket.socket) -> None:
        with client:
            client.settimeout(READ_SECONDS)
            data = b""
            try:
                while not data.endswith(b"\n") and len(data) <= MAX_REQUEST_BYTES:
                    chunk = client.recv(4096)
                    if not chunk:
                        break
                    data += chunk
                if len(data) > MAX_REQUEST_BYTES:
                    answer = {"ok": False, "outcome": "refused", "error": "The request is too large."}
                else:
                    answer = self.handle(data)
                client.sendall((json.dumps(answer) + "\n").encode())
            except OSError:
                pass


def listening_socket(directory: Path) -> socket.socket:
    """The socket systemd hands over (LISTEN_FDS), or, run by hand for a test, one made in the directory."""
    if os.environ.get("LISTEN_FDS") == "1" and os.environ.get("LISTEN_PID") == str(os.getpid()):
        return socket.fromfd(3, socket.AF_UNIX, socket.SOCK_STREAM)
    path = directory / SOCKET_NAME
    path.unlink(missing_ok=True)
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(str(path))
    os.chmod(path, 0o600)
    server.listen(4)
    return server


def serve(helper: Helper, server: socket.socket, idle_seconds: float = 60) -> None:
    """Take one connection at a time. Leave when idle and nothing is running; systemd starts this again on the next connection."""
    server.settimeout(5)
    quiet_since = time.monotonic()
    while True:
        try:
            client, _ = server.accept()
        except socket.timeout:
            if helper.running is None and time.monotonic() - quiet_since > idle_seconds:
                return
            continue
        helper.serve_connection(client)
        quiet_since = time.monotonic()


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="lares-host-helper")
    parser.add_argument("--prefix", required=True)
    parser.add_argument("--image", required=True)
    parser.add_argument("--release", required=True)
    options = parser.parse_args(argv)
    if os.geteuid() != budget.ROOT_UID:
        print("lares-host-helper: this needs to run as root.", file=sys.stderr)
        return budget.EX_NOTROOT
    installation = budget.Installation(options.prefix, options.image, options.release)
    directory = installation.at(SOCKET_DIRECTORY)
    helper = Helper(installation, directory)
    serve(helper, listening_socket(directory))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
