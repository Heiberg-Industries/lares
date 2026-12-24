#!/usr/bin/env python3
"""`lares budget setup`, `lares agent start` and `lares agent import`: switch model spending on for an
installation, start its agents, and bring existing agent folders across.

Runs as root on the host, with no Node on the host. Anything that holds money rules runs in a
throwaway container of the pinned engine image, or inside the keeper over its host-only socket:
the ledgers, the budget policy arithmetic and the staged gateway settings. This file only asks
the owner, orders the steps and applies the outcome.

Applying the stage touches exactly two things: compose.yaml, and the four budget lines in
keeper.env. The stage's own keeper.json is never used, because it drops settings it does not
render (outside tools, credentials).

Running either command again continues from what is actually on disk and in the database. The
one step that cannot be repeated is creating the two ledgers; the journal has no reset, so a
leftover from an interrupted creation stops the command and says so.

`lares agent provider-key set <name> --key-file <path>` hands the keeper an agent's own model-provider key, and
`... remove <name>` takes it away again. The key is read here on the host, sent over the same root-only socket, and
never printed or logged.

`lares provider-key set --key-file <path>` replaces the installation's own model-provider key file in one step,
as root:<its group> 0440 like the installer writes it, and restarts the model gateway, the only service that reads
it. The key is never printed or logged.

`lares notion recover` finishes a change to the shared Notion key that stopped half-way (the console then says so
on the Notion page): it asks the keeper, over the same root-only socket, to put the key and the agents switched on
for it back as they were before that change, and to start the agents it stopped. It never calls Notion.

`lares budget replace-keys` moves every agent's spending keys onto the model set the reviewed policy now names, after a
job's model changed: it switches each old key off (the ledger first, then the key store, then the gateway), moves the
budget team to the new model set, makes and switches on each key again, and starts again the agents that were running.
Limits and the prices of every job whose model stayed are checked to be unchanged before anything is switched off.

`lares models set --utility-model <provider/model> --gate-model <provider/model>` (also --writer-model) moves those jobs to
another model, from Anthropic, OpenAI or Mistral. It refuses, changing nothing, a model whose vendor has no saved key, a model that
is not in the price table and was given no prices, and a move to another vendor of a job used by an agent that pays with its own key.
Otherwise it saves the new reviewed policy (limits and the prices of the other models stay exactly as they
are), rewrites the gateway's settings, restarts only the model gateway, and then moves every spending key as
`lares budget replace-keys` does.

`lares agent import <dir>` reads the three files of each agent folder here on the host and sends their
text to the keeper, which creates the agent exactly as a console save does. Nothing is copied into
/srv/lares/agents by hand.

Exit codes: 0 ok · 64 bad usage · 77 not root · 78 refused or stopped; the reason is printed.
"""

from __future__ import annotations

import argparse
import fcntl
import importlib.util
import json
import os
import re
import secrets
import shlex
import shutil
import socket
import stat
import subprocess
import sys
import time
import uuid
from pathlib import Path
from typing import Any

EX_USAGE = 64
EX_NOTROOT = 77
EX_REFUSED = 78
ROOT_UID = 0
ROOT_GID = 0

FINANCIAL_DIRECTORY = "/var/lib/lares/budget-financial"
NATIVE_DIRECTORY = "/var/lib/lares/budget-native"
POLICY_FILE = "/etc/lares/native-policy.json"
SERVICE_KEY_FILE = "/etc/lares/secrets/gateway-budget-service-key"
OPERATOR_FILE = "/etc/lares/operator/database-password"
STATE_FILE = "/etc/lares/budget-setup.json"
INSTALLATION_PROVIDER_KEY_FILE = "/etc/lares/secrets/model-provider-key"
PROVIDER_KEY_MODE = 0o440
# The vendors a job may run on (lib/gateway-config.ts, GATEWAY_VENDORS). The main model's vendor uses the main key above; any
# other has its own file, `<vendor>-provider-key` (vendorKeySecret).
VENDOR_NAMES = {"anthropic": "Anthropic", "openai": "OpenAI", "mistral": "Mistral"}
VENDOR_KEY_DIRECTORY = "/etc/lares/secrets"
STAGE_PARENT = "/var/lib/lares-budget-setup"
# Agents' own AI keys: the installer makes the folder, the keeper fills it and the gateway mounts it (render-stack.ts).
AGENT_KEYS_DIRECTORY = "/srv/lares/secrets/gateway-provider-keys"
# Written by update.sh when an update has to stop the agents to upgrade their stores: which
# release, how far the upgrade got, and which agents it stopped (see update.sh, WORKFLOW_STATE_FILE).
WORKFLOW_STEP_FILE = "/var/lib/lares-maintenance/update/workflow-step.json"
BUDGET_ENV_LINES = (
    "LARES_GATEWAY_BUDGET_SERVICE_KEY_FILE",
    "LARES_NATIVE_POLICY_FILE",
    "LARES_GATEWAY_BUDGET_SERVICE_KEY_TARGET",
    "LARES_NATIVE_POLICY_TARGET",
)
KEEPER_CLI = "/app/services/keeper/bin/budget-financial.ts"
BOX_TSX = "/app/services/box/node_modules/.bin/tsx"
PREPARE_TIMEOUT_SECONDS = 120
HELPER_TIMEOUT_SECONDS = 120
COMPOSE_TIMEOUT_SECONDS = 180
KEEPER_START_SECONDS = 120
GATEWAY_WATCH_SECONDS = 20
QUERY_TIMEOUT_SECONDS = 10
NATIVE_TIMEOUT_SECONDS = 25
RECONCILE_TIMEOUT_SECONDS = 90
MAX_REPLY_BYTES = 1_048_576

# Largest request the keeper's socket takes is 256 KiB; leave room for the envelope.
MAX_IMPORT_BYTES = 240_000
# Roles an older release ran that this one does not. The keeper makes the real decision and says
# so; this only keeps such a folder out of the count that the agent limit is checked against.
RETIRED_ROLES = ("travel",)

# USD per million tokens from the provider's pricing page, checked on the date in PRICES_CHECKED
# (tests/price-table-fresh.test.ts fails when that date falls more than 14 days behind the newest
# release). The owner confirms them; any other model means typing prices in. A model whose price
# changes with prompt length is left out, because the budget system has no way to express that.
PRICES_CHECKED = "15 December 2026"
# Sources: Anthropic https://platform.claude.com/docs/en/about-claude/pricing (every Anthropic entry below);
# OpenAI https://developers.openai.com/api/docs/pricing (standard tier, every OpenAI entry);
# Mistral https://docs.mistral.ai/models/model-cards/mistral-embed-23-12 (the embedding entry).
# The Anthropic page was read again on 10 December 2026 and every entry above matches it. The OpenAI and Mistral pages could not be
# reached that day, so their entries are as of PRICES_CHECKED. Claude Mythos models (limited access) are left out.
# The Claude Opus 5.6 and Sonnet 5.6 entries were read from the Anthropic page on 23 December 2026. A model its vendor has shut down
# or retired is taken out; an installation that already uses one keeps the prices saved with it.
# OpenAI models have no cache-write charge, so theirs is 0. Models whose price changes with prompt length (for example
# Claude Haiku 5.5 and the GPT-5.5/5.6/6 families) are left out on purpose.
SUGGESTED_PRICES = {
    "anthropic/claude-fable-5-2": {"input": "8", "output": "40", "cacheRead": "0.2", "cacheWrite": "10"},
    "anthropic/claude-fable-5-1": {"input": "10", "output": "50", "cacheRead": "0.25", "cacheWrite": "12.5"},
    "anthropic/claude-fable-5": {"input": "10", "output": "50", "cacheRead": "1", "cacheWrite": "12.5"},
    "anthropic/claude-opus-5": {"input": "5", "output": "25", "cacheRead": "0.5", "cacheWrite": "6.25"},
    "anthropic/claude-opus-5-6": {"input": "4", "output": "20", "cacheRead": "0.2", "cacheWrite": "5"},
    "anthropic/claude-opus-5-5": {"input": "4", "output": "20", "cacheRead": "0.2", "cacheWrite": "5"},
    "anthropic/claude-opus-4-8": {"input": "5", "output": "25", "cacheRead": "0.5", "cacheWrite": "6.25"},
    "anthropic/claude-opus-4-7": {"input": "5", "output": "25", "cacheRead": "0.5", "cacheWrite": "6.25"},
    "anthropic/claude-opus-4-6": {"input": "5", "output": "25", "cacheRead": "0.5", "cacheWrite": "6.25"},
    "anthropic/claude-opus-4-5": {"input": "5", "output": "25", "cacheRead": "0.5", "cacheWrite": "6.25"},
    "anthropic/claude-sonnet-5-6": {"input": "2", "output": "10", "cacheRead": "0.1", "cacheWrite": "2.5"},
    "anthropic/claude-sonnet-5-5": {"input": "2", "output": "10", "cacheRead": "0.1", "cacheWrite": "2.5"},
    "anthropic/claude-sonnet-5": {"input": "2", "output": "10", "cacheRead": "0.2", "cacheWrite": "2.5"},
    "anthropic/claude-sonnet-4-6": {"input": "3", "output": "15", "cacheRead": "0.3", "cacheWrite": "3.75"},
    "anthropic/claude-haiku-4-5": {"input": "1", "output": "5", "cacheRead": "0.1", "cacheWrite": "1.25"},
    "openai/gpt-5.4-mini": {"input": "0.75", "output": "4.5", "cacheRead": "0.075", "cacheWrite": "0"},
    "openai/gpt-5.4-nano": {"input": "0.2", "output": "1.25", "cacheRead": "0.02", "cacheWrite": "0"},
    "openai/gpt-4.1": {"input": "2", "output": "8", "cacheRead": "0.5", "cacheWrite": "0"},
    "openai/gpt-4.1-mini": {"input": "0.4", "output": "1.6", "cacheRead": "0.1", "cacheWrite": "0"},
    "openai/gpt-4o-mini": {"input": "0.15", "output": "0.6", "cacheRead": "0.075", "cacheWrite": "0"},
    # An embedding model is charged on input tokens alone; it is looked up by its bare model name.
    "mistral-embed": {"input": "0.1"},
}
PRICE_NAMES = (("input", "input"), ("output", "output"), ("cacheRead", "cache read"), ("cacheWrite", "cache write"))
EMBED_PRICE_NAMES = (("input", "input"),)
PURPOSES = ("writer", "utility", "gate")


class Stop(Exception):
    """Stop here and tell the owner why. The message is written for them."""


# The keeper's fixed sentence (services/keeper/lib/lifecycle.ts, NATIVE_KEY_STORE_BUSY) when it stopped an agent to apply
# a change and the spending-key store stayed busy, so it did not start it again. The change is kept and waiting. Only a
# refusal that starts with exactly this is told apart; tests/budget-commands-safety.py pins it to the keeper's constant.
KEEPER_BUSY_NOT_STARTED = "The spending-key store was busy, so the agent was not started."
# The keeper's fixed answers (services/keeper/lib/budget-native-provisioning.ts and budget-native-activation.ts) when
# making or switching on a key waited its turn at the spending-key store and the store stayed busy: that call read and
# changed nothing in the store or at the gateway. Only these exact refusals are told apart; any other refusal or error
# keeps its own message. tests/budget-commands-safety.py pins them to the keeper's constants.
KEEPER_BUSY_KEY_NOT_MADE = "The spending-key store was busy, so the key was not made."
KEEPER_BUSY_KEY_NOT_SWITCHED_ON = "The spending-key store was busy, so the key was not switched on."
KEY_STORE_BUSY = "The spending-key store was busy with other work"


class KeyUnreadable(Exception):
    """A saved vendor key could not be read. The message is a fixed phrase, never the key."""


class KeeperRefused(Exception):
    """The keeper answered and said no."""

    def __init__(self, message: str = "", stdout: str = "") -> None:
        super().__init__(message)
        self.stdout = stdout


class KeeperUnclear(Exception):
    """The keeper could not be reached, or the outcome of the action is not known."""


class KeeperReportedError(KeeperUnclear):
    """The keeper answered, but with an error rather than a refusal: it did not time out."""


def say(message: str) -> None:
    print(message, flush=True)


def is_private_file(info: os.stat_result) -> bool:
    return (stat.S_ISREG(info.st_mode) and info.st_uid == ROOT_UID and info.st_gid == ROOT_GID and
            stat.S_IMODE(info.st_mode) == 0o600 and info.st_nlink == 1)


def write_atomic(path: Path, data: bytes, mode: int, uid: int | None = None, gid: int | None = None) -> None:
    """Replace a file in one step, so an interruption leaves the old file or the new one. Root's own file
    unless an owner is given."""
    temporary = path.with_name(f".{path.name}.{secrets.token_hex(6)}.partial")
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), mode)
    try:
        os.fchown(fd, ROOT_UID if uid is None else uid, ROOT_GID if gid is None else gid)
        os.fchmod(fd, mode)
        with os.fdopen(fd, "wb", closefd=False) as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
    except BaseException:
        os.close(fd)
        temporary.unlink(missing_ok=True)
        raise
    os.close(fd)
    os.replace(temporary, path)
    directory = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def parse_settings(text: str) -> dict[str, str]:
    """Read NAME=value lines as the shell would, for the files install.sh writes."""
    values: dict[str, str] = {}
    for line in text.splitlines():
        if not line or line.lstrip().startswith("#") or "=" not in line:
            continue
        name, raw = line.split("=", 1)
        parts = shlex.split(raw)
        values[name.strip()] = parts[0] if parts else ""
    return values


def env_with_budget_lines(current: str, staged: str) -> str:
    """keeper.env with only the four budget lines taken from the stage."""
    wanted = {}
    for line in staged.splitlines():
        name = line.split("=", 1)[0]
        if name in BUDGET_ENV_LINES:
            if name in wanted:
                raise Stop("The staged keeper settings name a budget line twice. Nothing was applied.")
            wanted[name] = line
    if set(wanted) != set(BUDGET_ENV_LINES):
        raise Stop("The staged keeper settings do not name the four budget lines. Nothing was applied.")
    seen = set()
    lines = []
    for line in current.splitlines():
        name = line.split("=", 1)[0]
        if name in BUDGET_ENV_LINES:
            if name in seen:
                raise Stop("keeper.env names a budget line twice. Nothing was applied.")
            seen.add(name)
            lines.append(wanted[name])
        else:
            lines.append(line)
    if seen != set(BUDGET_ENV_LINES):
        raise Stop("keeper.env does not have the four budget lines the installer writes. Nothing was applied.")
    return "\n".join(lines) + "\n"


class Installation:
    """One installation's paths, settings and the ways to reach its containers and keeper."""

    def __init__(self, prefix: str, image: str, release: str) -> None:
        self.prefix = prefix.rstrip("/")
        self.image = image
        self.release = release

    def at(self, logical: str) -> Path:
        return Path(self.prefix + logical)

    def read_settings(self, logical: str) -> dict[str, str]:
        try:
            return parse_settings(self.at(logical).read_text(encoding="utf-8"))
        except OSError:
            raise Stop(f"{self.at(logical)} could not be read. Is this a finished installation?") from None

    def keeper_env(self) -> dict[str, str]:
        return self.read_settings("/etc/lares/keeper.env")

    def keeper_config(self) -> dict[str, Any]:
        try:
            value = json.loads(self.at("/etc/lares/keeper.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raise Stop(f"{self.at('/etc/lares/keeper.json')} could not be read. Nothing was changed.") from None
        if not isinstance(value, dict):
            raise Stop("keeper.json is not a settings object. Nothing was changed.")
        return value

    def save_keeper_config(self, config: dict[str, Any]) -> None:
        write_atomic(self.at("/etc/lares/keeper.json"), (json.dumps(config, indent=2) + "\n").encode(), 0o600)

    def load_state(self) -> dict[str, Any] | None:
        path = self.at(STATE_FILE)
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return None
        except (OSError, ValueError):
            raise Stop(f"{path} could not be read. Nothing was changed.") from None

    def save_state(self, state: dict[str, Any]) -> None:
        write_atomic(self.at(STATE_FILE), (json.dumps(state, indent=2) + "\n").encode(), 0o600)

    def mount(self, logical: str, readonly: bool = True) -> list[str]:
        spec = f"type=bind,src={self.at(logical)},dst={logical}"
        return ["--mount", spec + (",readonly" if readonly else "")]

    def run_keeper_cli(self, *arguments: str) -> str:
        """The ledger commands, through the image's maintenance guard, with the keeper's own rights."""
        env = self.keeper_env()
        try:
            admission = env["LARES_MAINTENANCE_ADMISSION_DIR"]
            identity = [env["LARES_MAINTENANCE_INSTALLATION_ID"], env["LARES_MAINTENANCE_EPOCH"]]
            network = env["LARES_NETWORK"]
        except KeyError:
            raise Stop("keeper.env is missing the installation's identity or network. Nothing was changed.") from None
        command = ["docker", "run", "--rm", "--network", network, "--read-only", "--tmpfs", "/tmp",
                   "--cap-drop", "ALL", "--cap-add", "CHOWN", "--cap-add", "FOWNER", "--cap-add", "DAC_OVERRIDE",
                   "--security-opt", "no-new-privileges", "--user", "0:0", "-e", "HOME=/tmp", "-w", "/app",
                   "--mount", f"type=bind,src={admission},dst=/run/lares-maintenance/admission,readonly",
                   *self.mount("/etc/lares/keeper.json"), *self.mount("/etc/lares/secrets"), *self.mount(OPERATOR_FILE),
                   *self.mount("/var/lib/lares", readonly=False),
                   self.image, "/run/lares-maintenance/admission", *identity, "--",
                   "node", "--import", "tsx/esm", KEEPER_CLI, *arguments]
        result = subprocess.run(command, capture_output=True, text=True, timeout=PREPARE_TIMEOUT_SECONDS, check=False)
        if result.returncode != 0:
            raise KeeperRefused(result.stderr.strip(), result.stdout)
        return result.stdout

    def run_box_program(self, script: str, stdin: str, *arguments: str, mounts: list[str] | None = None) -> str:
        """A box program with no network, as the installer runs them, but with its stdin connected."""
        command = ["docker", "run", "--rm", "-i", "--network", "none", "--read-only", "--tmpfs", "/tmp",
                   "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "0:0",
                   "-e", "HOME=/tmp", "-w", "/app/services/box", *(mounts or []),
                   "--entrypoint", BOX_TSX, self.image, f"/app/services/box/{script}", *arguments]
        result = subprocess.run(command, input=stdin, capture_output=True, text=True, timeout=HELPER_TIMEOUT_SECONDS, check=False)
        if result.returncode != 0:
            raise KeeperRefused(result.stderr.strip())
        return result.stdout

    def keeper_compose(self, *arguments: str) -> subprocess.CompletedProcess[str]:
        # keeper.env names its own COMPOSE_FILE, including the Vault overlay when there is one.
        env = {key: value for key, value in os.environ.items() if key != "COMPOSE_FILE"}
        return subprocess.run(["docker", "compose", "--env-file", str(self.at("/etc/lares/keeper.env")), *arguments],
                              capture_output=True, text=True, timeout=COMPOSE_TIMEOUT_SECONDS, check=False, env=env)

    def stack_compose(self, *arguments: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(["docker", "compose", "-f", str(self.at("/opt/lares/compose.yaml")), *arguments],
                              capture_output=True, text=True, timeout=COMPOSE_TIMEOUT_SECONDS, check=False)

    def host_action(self, action: str, payload: dict[str, Any], timeout: float = QUERY_TIMEOUT_SECONDS) -> Any:
        """One request to the keeper's root-only socket, inside one absolute deadline."""
        deadline = time.monotonic() + timeout
        client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        reply = bytearray()
        try:
            client.settimeout(timeout)
            client.connect(str(self.at("/run/lares-host/keeper.sock")))
            client.sendall((json.dumps({"action": action, "input": payload}) + "\n").encode())
            try:
                client.shutdown(socket.SHUT_WR)
            except OSError:
                pass  # The keeper may already have answered and closed; its answer is still readable.
            while True:
                client.settimeout(max(0.001, deadline - time.monotonic()))
                chunk = client.recv(65536)
                if not chunk:
                    break
                reply.extend(chunk)
                if len(reply) > MAX_REPLY_BYTES:
                    raise KeeperUnclear("The keeper's answer was too large.")
        except OSError as error:
            raise KeeperUnclear(f"The keeper did not answer ({type(error).__name__}).") from None
        finally:
            client.close()
        try:
            answer = json.loads(reply.decode())
        except ValueError:
            raise KeeperUnclear("The keeper's answer could not be read.") from None
        if answer.get("ok") is True:
            return answer.get("result")
        if answer.get("outcome") == "refused":
            raise KeeperRefused(str(answer.get("error") or "The keeper refused."))
        raise KeeperReportedError(str(answer.get("error") or "The keeper could not confirm the outcome."))

    def lock(self) -> int:
        """Two copies of these commands must never interleave their steps."""
        fd = os.open(self.at("/etc/lares/.budget-commands.lock"), os.O_RDWR | os.O_CREAT, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            os.close(fd)
            raise Stop("Another budget command is already running on this server.") from None
        return fd


def ask(question: str) -> str:
    try:
        return input(question).strip()
    except EOFError:
        raise Stop("No answer was given, so nothing was changed. Run this in a terminal, or pass the answers as options.") from None


def own_model_aliases(settings: dict[str, str]) -> list[dict[str, Any]]:
    """The served aliases that run a model of their own and so need their own prices, in policy order.
    `key` is what the price table is looked up by; `names` are the rates that model is charged on."""
    alias, model = settings.get("LARES_MODEL_ALIAS", ""), settings.get("LARES_MODEL", "")
    prefix = alias[:-len("-brain")] if alias.endswith("-brain") else alias
    found = [{"alias": f"{prefix}-{purpose}", "key": settings[f"LARES_MODEL_{purpose.upper()}"], "names": PRICE_NAMES}
             for purpose in PURPOSES if settings.get(f"LARES_MODEL_{purpose.upper()}") and settings[f"LARES_MODEL_{purpose.upper()}"] != model]
    if settings.get("LARES_EMBED_MODEL") and settings.get("LARES_EMBED_BASE_URL"):
        found.append({"alias": f"{prefix}-embed", "key": settings["LARES_EMBED_MODEL"], "names": EMBED_PRICE_NAMES})
    return found


def gateway_fields(settings: dict[str, str]) -> dict[str, Any]:
    """The parts of the policy request that describe the gateway as installation.env sets it up."""
    # A model of its own for a purpose, if installation.env names one. The reviewed policy has to describe the gateway as it runs.
    purpose_models = {purpose: settings[f"LARES_MODEL_{purpose.upper()}"] for purpose in PURPOSES
                      if settings.get(f"LARES_MODEL_{purpose.upper()}")}
    # The embedding model, if installation.env names one, for the same reason.
    embedding = ({"model": settings["LARES_EMBED_MODEL"], "baseUrl": settings["LARES_EMBED_BASE_URL"],
                  **({"maxInputTokens": settings["LARES_EMBED_MAX_INPUT_TOKENS"]} if settings.get("LARES_EMBED_MAX_INPUT_TOKENS") else {})}
                 if settings.get("LARES_EMBED_MODEL") and settings.get("LARES_EMBED_BASE_URL") else None)
    return {**({"purposeModels": purpose_models} if purpose_models else {}), **({"embedding": embedding} if embedding else {})}


def choose_prices(key: str, names: tuple[tuple[str, str], ...], options: argparse.Namespace, given: str | None = None) -> dict[str, str]:
    """The prices for one model: typed on the command line, the table's suggestion, or typed in by the owner."""
    suggested = SUGGESTED_PRICES.get(key)
    if suggested is not None and set(suggested) != {name for name, _ in names}:
        suggested = None
    if given:
        parts = given.split(",")
        if len(parts) != len(names):
            raise Stop("--prices needs four numbers: input,output,cacheRead,cacheWrite. Nothing was changed.")
        return {name: part.strip() for (name, _), part in zip(names, parts)}
    if suggested and options.yes:
        return dict(suggested)
    if suggested:
        say(f"Prices for this model, checked {PRICES_CHECKED}. Check them against your provider's current page.")
        say("US dollars per million tokens: " + ", ".join(f"{label} ${suggested[name]}" for name, label in names))
        if ask("Use these prices? [Y/n] ").lower() in ("", "y", "yes"):
            return dict(suggested)
    say("Type this model's prices in US dollars per million tokens.")
    return {name: ask(f"  {label}: ") for name, label in names}


def render_policy(installation: Installation, settings: dict[str, str], answers: dict[str, Any], alias_prices: dict[str, dict[str, str]],
                  not_counted: list[str] | None = None) -> dict[str, Any]:
    """The reviewed policy for the gateway as installation.env describes it, built inside the engine image."""
    try:
        return json.loads(installation.run_box_program("bin/render-native-policy.ts", json.dumps({
            "alias": settings.get("LARES_MODEL_ALIAS", ""), "providerModel": settings.get("LARES_MODEL", ""),
            "gatewayUrl": settings.get("GATEWAY_URL", ""),
            "installationLimit": answers["installationLimit"], "personLimit": answers["personLimit"], "prices": answers["prices"],
            **({"aliasPrices": alias_prices} if alias_prices else {}),
            **({"notCounted": sorted(not_counted)} if not_counted else {}),
            **gateway_fields(settings),
        })))
    except ValueError:
        raise Stop("The budget policy could not be read back. Nothing was changed.") from None


def say_prices(rendered: dict[str, Any]) -> None:
    """One line per served alias: the model it runs and what it is charged."""
    labels = dict(PRICE_NAMES)
    say("Prices per million tokens, for each model name the gateway serves:")
    for entry in rendered["pricedAliases"]:
        if entry.get("notCounted"):
            say(f"  {entry['alias']} ({entry['model']}): NOT COUNTED. Spending for this job is not limited or counted.")
            continue
        charged = ", ".join(f"{labels[name]} ${value}" for name, value in entry["prices"].items() if value != "0" or name in ("input", "output"))
        say(f"  {entry['alias']} ({entry['model']}): {charged}")


NOT_COUNTED_WARNING = (
    "Not counted means Lares does not limit or count the spending of the {jobs} job. It can spend any amount, and that amount will "
    "not show in the monthly totals or count against the installation limit or anyone's limit. Your provider still bills you for it. "
    "Reports will show the job as \"not counted\", never as $0.")
NOT_COUNTED_PHRASE = "not counted"


def confirm_not_counted(options: argparse.Namespace, jobs: list[str]) -> None:
    """The warning, and an explicit yes that --yes alone does not give. Nothing is changed unless it is given."""
    say("")
    say("WARNING: " + NOT_COUNTED_WARNING.format(jobs=" and ".join(jobs)))
    if options.confirm_not_counted:
        return
    if options.yes:
        raise Stop("--yes does not accept Not counted. To leave a job out of the spending limits, run this again in a terminal and type the "
                   "confirmation, or add --confirm-not-counted. Nothing was changed.")
    if ask(f"To go on, type \"{NOT_COUNTED_PHRASE}\" and press Return: ").lower() != NOT_COUNTED_PHRASE:
        raise Stop("Nothing was changed.")


def ask_for_answers(installation: Installation, options: argparse.Namespace, settings: dict[str, str]) -> dict[str, Any]:
    """Everything the owner decides, before anything on the server changes."""
    model = settings.get("LARES_MODEL", "")
    alias = settings.get("LARES_MODEL_ALIAS", "")
    gateway_url = settings.get("GATEWAY_URL", "")
    if not model or not alias or not gateway_url:
        raise Stop("installation.env does not name the model, its alias and the gateway address. Nothing was changed.")
    say(f"This installation's model is {model}.")
    installation_limit = options.installation_limit or ask("Most the whole installation may spend per month, in US dollars: ")
    person_limit = options.person_limit or ask("Most one person may spend per month, in US dollars: ")
    prices = choose_prices(model, PRICE_NAMES, options, options.prices)
    # Each model name that runs a model of its own is priced on its own; the others run the brain's model.
    alias_prices: dict[str, dict[str, str]] = {}
    for own in own_model_aliases(settings):
        say("")
        say(f"{own['alias']} runs {own['key']}.")
        alias_prices[own["alias"]] = choose_prices(own["key"], own["names"], options)
    answers = {"installationLimit": installation_limit, "personLimit": person_limit, "prices": prices}
    try:
        rendered = render_policy(installation, settings, answers, alias_prices)
    except KeeperRefused as error:
        raise Stop(f"{error} Nothing was changed.") from None
    say("")
    say(f"Model: {rendered['model']}")
    say_prices(rendered)
    say(f"Installation limit: ${rendered['installationLimit']} a month. It cannot be changed after the first agent starts.")
    say(f"Per-person limit: ${rendered['personLimit']} a month, for anyone without a limit of their own.")
    say(f"Each model call holds up to ${rendered['maximumLiability']} of those limits until it finishes.")
    say("")
    if not options.yes and ask("Switch model spending on with these settings? [y/N] ").lower() not in ("y", "yes"):
        raise Stop("Nothing was changed.")
    return {"version": 1, "complete": False, "model": rendered["model"], "alias": alias,
            "installationLimit": rendered["installationLimit"], "personLimit": rendered["personLimit"],
            "prices": rendered["prices"], "aliasPrices": alias_prices, "maximumLiability": rendered["maximumLiability"],
            "policy": rendered["policy"], "stageDirectory": None, "bindings": {}}


def check_first_run(installation: Installation) -> None:
    config = installation.keeper_config()
    if "budgetFinancial" in config or "budgetNative" in config or "gatewayBudget" in config:
        raise Stop("This server already has budget settings that this command did not make, and it will not adopt them. Nothing was changed.")
    agents = installation.at("/srv/lares/agents")
    if agents.is_dir() and any(not entry.name.startswith(".") for entry in agents.iterdir()):
        raise Stop("An agent already exists. Budget setup has to run before the first agent is created. Nothing was changed.")


def check_ready(installation: Installation) -> None:
    oauth = installation.at("/etc/lares/console-oauth.env")
    try:
        confirmed = any(line.startswith("CONSOLE_BOOTSTRAP_IDENTITY=") for line in oauth.read_text(encoding="utf-8").splitlines())
    except OSError:
        confirmed = False
    if not confirmed:
        raise Stop("The owner is not confirmed yet. Run sudo lares owner-bootstrap first. Nothing was changed.")
    operator = installation.at(OPERATOR_FILE)
    try:
        info = operator.lstat()
        usable = stat.S_ISREG(info.st_mode) and info.st_uid == ROOT_UID and not info.st_mode & 0o077 and info.st_size > 0
    except OSError:
        usable = False
    if not usable:
        raise Stop(f"{operator} is missing or is not a root-only file. Nothing was changed.")


def check_agent_keys_folder(installation: Installation) -> None:
    """The gateway mounts this folder and Docker never makes it, so without it the gateway would not start. Checked here because
    the container that renders the gateway's settings is not given agents' keys. A folder that is gone is not made again
    silently: an agent may have had its own key in it."""
    path = installation.at(AGENT_KEYS_DIRECTORY)
    try:
        usable = stat.S_ISDIR(path.lstat().st_mode)
        problem = "is not an ordinary folder. Move it away first, then make the folder"
    except FileNotFoundError:
        usable, problem = False, "is missing. Make it again"
    except OSError:
        raise Stop(f"{path}, the folder with agents' own AI keys, could not be checked. Nothing was changed.") from None
    if not usable:
        raise Stop(f"{path}, the folder with agents' own AI keys, {problem} with: sudo install -d -m 0700 -o root -g root {path} "
                   "and run this command again. The gateway cannot start without the folder. An agent that had its own key needs "
                   "it set again. Nothing was changed.")


def prepare_ledger(installation: Installation, directory: str, key: str, step: str, arguments: list[str]) -> str | None:
    """Create one ledger. The one step here that cannot be repeated once it has written anything."""
    if key in installation.keeper_config():
        return None
    if os.path.lexists(installation.at(directory)):
        raise Stop(f"{directory} exists but nothing records it, so {step} was interrupted earlier. This step cannot be "
                   "repeated and has no reset. No agent has spent anything yet: on a new server, wipe it and install "
                   "again. Keep the folder if this server holds anything you need, and ask for help first.")
    try:
        return installation.run_keeper_cli(*arguments)
    except (KeeperRefused, subprocess.TimeoutExpired):
        if os.path.lexists(installation.at(directory)):
            raise Stop(f"{step.capitalize()} did not finish and left files behind. This step cannot be repeated and has "
                       "no reset. No agent has spent anything yet: on a new server, wipe it and install again.") from None
        raise Stop(f"{step.capitalize()} was refused before it wrote anything. Check that the database is running "
                   "(docker compose -f /opt/lares/compose.yaml ps), then run this command again.") from None


def write_service_key(installation: Installation) -> None:
    path = installation.at(SERVICE_KEY_FILE)
    try:
        info = path.lstat()
    except FileNotFoundError:
        write_atomic(path, secrets.token_bytes(32), 0o600)
        return
    if not is_private_file(info) or info.st_size != 32:
        raise Stop(f"{path} already exists but is not the key this command makes. Nothing further was changed.")


def write_policy(installation: Installation, policy: bytes) -> None:
    path = installation.at(POLICY_FILE)
    try:
        if path.read_bytes() == policy and is_private_file(path.lstat()):
            return
    except FileNotFoundError:
        pass
    write_atomic(path, policy, 0o600)


def run_stage(installation: Installation, state: dict[str, Any], models_changed: bool = False) -> Path:
    """Render the stage, or reuse a complete one from an interrupted run that may be half applied."""
    recorded = state.get("stageDirectory")
    if recorded and (installation.at(recorded) / ".complete.json").is_file():
        return installation.at(recorded)
    parent = installation.at(STAGE_PARENT)
    parent.mkdir(mode=0o700, exist_ok=True)
    os.chown(parent, ROOT_UID, ROOT_GID)
    os.chmod(parent, 0o700)
    if recorded:
        shutil.rmtree(installation.at(recorded), ignore_errors=True)
    logical = f"{STAGE_PARENT}/stage-{uuid.uuid4().hex}"
    state["stageDirectory"] = logical
    installation.save_state(state)
    config = installation.keeper_config()
    env = installation.keeper_env()
    lifecycle = config.get("lifecycle") or {}
    release = os.path.realpath(installation.release)
    request = {
        "prefix": installation.prefix or "/", "releaseFile": release, "project": config.get("project"),
        "network": lifecycle.get("network"), "subnet": lifecycle.get("subnet"),
        "proxyAddress": env.get("LARES_PROXY_ADDRESS"), "pgDatabase": (config.get("db") or {}).get("database"),
    }
    if not all(request.values()):
        raise Stop("keeper.json or keeper.env is missing a setting the gateway stage needs. Run this command again after repairing the installation.")
    if models_changed:
        # Only this one check is relaxed: the gateway now being rendered runs other models than the one still running.
        request["acceptModelChange"] = True
    # The renderer sees the installation at its real paths, as install.sh's renderers do.
    mounts = []
    for path, access in (("/etc/lares", ",readonly"), ("/opt/lares", ",readonly"), ("/var/lib/lares-maintenance", ",readonly"),
                         (STAGE_PARENT, ""), ("/srv/lares/installation", ",readonly")):
        if installation.at(path).is_dir():
            mounts += ["--mount", f"type=bind,src={installation.at(path)},dst={installation.at(path)}{access}"]
    try:
        installation.run_box_program("bin/render-gateway-authority-stage.ts", json.dumps(request),
                                     str(installation.at(logical)), mounts=mounts)
    except KeeperRefused as error:
        raise Stop(f"Preparing the gateway settings was refused: {error}. Nothing was applied, and the keeper stays "
                   "stopped until this command finishes. Fix what it names and run this command again.") from None
    return installation.at(logical)


def apply_stage(installation: Installation, stage: Path) -> None:
    """Only compose.yaml and the four budget lines. Never the stage's keeper.json."""
    keeper_env = installation.at("/etc/lares/keeper.env")
    merged = env_with_budget_lines(keeper_env.read_text(encoding="utf-8"), (stage / "keeper.env").read_text(encoding="utf-8"))
    write_atomic(installation.at("/opt/lares/compose.yaml"), (stage / "compose.yaml").read_bytes(), 0o640)
    write_atomic(keeper_env, merged.encode(), 0o640)


def wait_for_keeper(installation: Installation) -> None:
    deadline = time.monotonic() + KEEPER_START_SECONDS
    while True:
        try:
            installation.host_action("definition.list", {})
            return
        except (KeeperRefused, KeeperUnclear):
            if time.monotonic() >= deadline:
                raise Stop("The keeper did not come back. See: env -u COMPOSE_FILE docker compose --env-file "
                           "/etc/lares/keeper.env logs --tail 100 lares-keeper. Then run this command again.") from None
            time.sleep(2)


def watch_gateway(installation: Installation) -> None:
    """A gateway without its settings crash-loops while `up -d` exits 0, so look again later."""
    time.sleep(GATEWAY_WATCH_SECONDS)
    found = installation.stack_compose("ps", "-q", "lares-gateway")
    identity = found.stdout.strip()
    state = subprocess.run(["docker", "inspect", "--format", "{{.State.Running}} {{.RestartCount}}", identity],
                           capture_output=True, text=True, timeout=COMPOSE_TIMEOUT_SECONDS, check=False) if identity else None
    if not state or state.returncode != 0 or state.stdout.strip() != "true 0":
        raise Stop("The gateway did not stay up. See: docker compose -f /opt/lares/compose.yaml logs --tail 100 "
                   "lares-gateway. Then run this command again.")


def budget_setup(installation: Installation, options: argparse.Namespace) -> int:
    state = installation.load_state()
    if state and state.get("complete"):
        say("Model budget setup is already done. Limits cannot be changed with this command.")
        return 0
    check_ready(installation)
    check_agent_keys_folder(installation)
    if state:
        say("Continuing the model budget setup that was stopped earlier, with the answers you gave then.")
    else:
        check_first_run(installation)
        state = ask_for_answers(installation, options, installation.read_settings("/etc/lares/installation.env"))
        # Saved first, so an interruption after this point never asks again or changes an answer.
        installation.save_state(state)

    say("Stopping the keeper while the ledgers are created. The console cannot manage agents until this finishes.")
    stopped = installation.keeper_compose("stop", "lares-keeper")
    if stopped.returncode != 0:
        raise Stop(f"The keeper could not be stopped: {stopped.stderr.strip()} Nothing else was changed. Run this command again.")

    say("Creating the spending ledger.")
    printed = prepare_ledger(installation, FINANCIAL_DIRECTORY, "budgetFinancial", "creating the spending ledger",
                             ["prepare-fresh", "--confirm-fresh-installation", "--operator-password-file", OPERATOR_FILE])
    if printed is not None:
        try:
            binding = json.loads(printed.strip().splitlines()[-1])["budgetFinancial"]
        except (ValueError, KeyError, IndexError):
            raise Stop("The spending ledger was created but its result could not be read. This step cannot be repeated: "
                       "on a new server, wipe it and install again.") from None
        config = installation.keeper_config()
        config["budgetFinancial"] = binding
        installation.save_keeper_config(config)

    say("Creating the key ledger.")
    printed = prepare_ledger(installation, NATIVE_DIRECTORY, "budgetNative", "creating the key ledger",
                             ["prepare-native", "--confirm-fresh-native-custody", "--operator-password-file", OPERATOR_FILE])
    if printed is not None:
        config = installation.keeper_config()
        config["budgetNative"] = {"directory": NATIVE_DIRECTORY}
        installation.save_keeper_config(config)

    say("Writing the gateway's key and the budget policy.")
    write_service_key(installation)
    write_policy(installation, json.dumps(state["policy"], separators=(",", ":")).encode())
    config = installation.keeper_config()
    config["budgetNative"] = {"directory": NATIVE_DIRECTORY, "reviewedPolicyFile": POLICY_FILE}
    config["gatewayBudget"] = {"serviceKeyFile": SERVICE_KEY_FILE}
    installation.save_keeper_config(config)

    say("Preparing and applying the gateway settings.")
    stage = run_stage(installation, state)
    apply_stage(installation, stage)

    say("Restarting the keeper and starting the gateway.")
    restarted = installation.keeper_compose("up", "-d", "--force-recreate", "lares-keeper")
    if restarted.returncode != 0:
        raise Stop(f"The keeper could not be restarted: {restarted.stderr.strip()} Run this command again.")
    wait_for_keeper(installation)
    started = installation.stack_compose("up", "-d", "lares-gateway")
    if started.returncode != 0:
        raise Stop(f"The gateway could not be started: {started.stderr.strip()} Run this command again.")
    watch_gateway(installation)

    stage_directory = state.get("stageDirectory")
    state["complete"] = True
    state["stageDirectory"] = None
    installation.save_state(state)
    if stage_directory:
        shutil.rmtree(installation.at(stage_directory), ignore_errors=True)
    say("")
    say("Model budget setup is done. Spending stays off until an agent is started.")
    say("Next: create your first agent in the console, adopt it on its Access tab, then run:")
    say("  sudo lares agent start <name>")
    return 0


def describe_blocker(name: str, status: dict[str, Any], owner_asked: bool, alias: str) -> str | None:
    agent = status.get("agent")
    member = status.get("member")
    if not agent:
        return f"No agent is called {name}. Create it in the console first."
    if agent["status"] != "valid":
        return f"The saved definition of {name} is {agent['status']}. Open {name} in the console, choose Edit agent and press Save definition (change nothing); the saved status is checked again then. Run this command again after."
    if not agent["owned"] or not agent["incarnation"] or agent["state"] != "ready":
        return f"{name} is not ready to start yet. Open it in the console and check that it saved without errors."
    if agent["pending"]:
        reason = (agent['pendingReason'] or 'the keeper has work in progress').rstrip('.')
        return (f"{name} is waiting: {reason}. Open it in the console, choose Edit agent "
                "and press Apply connection changes.")
    if agent["model"] != alias:
        return f"{name} uses the model name {agent['model']}, but budget setup covers only {alias}. Change the agent's model in the console."
    if not member:
        return ("The owner's account was not found." if owner_asked else
                "Nobody with that email or id has joined. Invite them on the Members page; they sign in once, then run this again.")
    if not member["active"]:
        return "That person is not an active member."
    if not member["verified"]:
        return "That person has not signed in yet. They need to sign in once, then run this again."
    if not member["canUse"]:
        return (f"You have not adopted {name} yet. Adopt it on its Access tab in the console, then run this again." if owner_asked else
                f"That person has no access to {name}. Give them access on its Access tab in the console, then run this again.")
    return None


def top_up_policy(installation: Installation, options: argparse.Namespace, state: dict[str, Any]) -> None:
    """An installation set up before every model name was priced has only the brain's policy on file. Add the others,
    but only when the gateway's models are still the ones the brain's policy was reviewed for. This changes the
    reviewed file and the saved answers and nothing else. The keys for the new names come after, for the owner only."""
    saved = state.get("policy")
    saved_policies = saved.get("policies") if isinstance(saved, dict) else None
    if not isinstance(saved_policies, list) or not saved_policies:
        return
    settings = installation.read_settings("/etc/lares/installation.env")
    own = own_model_aliases(settings)
    # The brain's model name, three more, and the embedding one when it is set up.
    if len(saved_policies) >= 4 + (1 if any(entry["names"] is EMBED_PRICE_NAMES for entry in own) else 0):
        return
    changed = ("The gateway's models are not the ones model budget setup was done for, so the other model names cannot be priced here: "
               "model budget setup has to be redone on a fresh install.")
    answers = {"installationLimit": state["installationLimit"], "personLimit": state["personLimit"], "prices": state["prices"]}
    same_as_saved = lambda rendered: json.dumps(rendered["policy"]["policies"][0], separators=(",", ":")) == json.dumps(saved_policies[0], separators=(",", ":"))
    try:
        # The brain's policy does not depend on the other names' prices, so check it before asking for any.
        owner_uncounted = [name for name in state.get("notCounted") or [] if any(entry["alias"] == name for entry in own)]
        stand_ins = {entry["alias"]: ({"input": "0.01"} if entry["names"] is EMBED_PRICE_NAMES else dict(state["prices"]))
                     for entry in own if entry["alias"] not in owner_uncounted}
        if not same_as_saved(render_policy(installation, settings, answers, stand_ins, owner_uncounted)):
            say(changed)
            return
        alias_prices = dict(state.get("aliasPrices") or {})
        if own:
            say("Some of this installation's model names run models of their own, and are not priced yet.")
        for entry in own:
            if entry["alias"] not in alias_prices and entry["alias"] not in owner_uncounted:
                say(f"{entry['alias']} runs {entry['key']}.")
                alias_prices[entry["alias"]] = choose_prices(entry["key"], entry["names"], options)
        rendered = render_policy(installation, settings, answers, alias_prices, owner_uncounted)
    except KeeperRefused:
        say(changed)
        return
    except Stop as stop:
        say(f"{stop} The other model names stay unpriced until you run this command again.")
        return
    if not same_as_saved(rendered):
        say(changed)
        return
    say_prices(rendered)
    write_policy(installation, json.dumps(rendered["policy"], separators=(",", ":")).encode())
    state["policy"] = rendered["policy"]
    state["aliasPrices"] = alias_prices
    installation.save_state(state)
    say("The prices are saved.")


def start_extra_keys(installation: Installation, state: dict[str, Any], name: str, request: dict[str, Any]) -> str | None:
    """The installation owner's agent gets one key for each other model name the gateway serves, after its own. The
    agent's own key is already open, so a failure here leaves it working. Returns what went wrong, or None. Running
    `agent start` again carries on from what the keeper has on record: a key is made once, and opened once."""
    policies = (state.get("policy") or {}).get("policies") or []
    aliases = [policy["key"]["models"][0] for policy in policies if policy["key"]["models"][0] != state["alias"]]
    if not aliases:
        return None
    status = installation.host_action("budget.agent-start-status", request)
    member_id, incarnation = status["member"]["id"], status["agent"]["incarnation"]
    for alias in aliases:
        have = {entry["alias"]: entry for entry in status.get("bindings") or []}
        if (have.get(alias) or {}).get("active") is True:
            continue
        try:
            if alias not in have:
                say(f"Creating the key for {alias}. It stays blocked until the next step.")
                key = f"{name}/{member_id}/{incarnation}/{alias}"
                binding = state["bindings"].get(key)
                if not binding:
                    # Written before the first attempt: a retry must carry the same id, never a second key.
                    binding = {"bindingId": str(uuid.uuid4()), "credentialGeneration": "0"}
                    state["bindings"][key] = binding
                    installation.save_state(state)
                installation.host_action("budget.provision-native", {**binding, "memberId": member_id, "agent": name,
                                         "incarnation": incarnation, "purposeAlias": alias}, NATIVE_TIMEOUT_SECONDS)
                status = installation.host_action("budget.agent-start-status", request)
                have = {entry["alias"]: entry for entry in status.get("bindings") or []}
                if alias not in have:
                    return f"The key for {alias} is not on record."
            elif have[alias].get("active") is None:
                if status.get("keyStoreBusy") is True:
                    return f"{KEY_STORE_BUSY}, so it could not check how far the key for {alias} got. Nothing from this try needs repair."
                return f"The keeper cannot tell how far the key for {alias} got."
            else:
                say(f"Opening the key for {alias}.")
            installation.host_action("budget.activate-native", {"bindingId": have[alias]["id"],
                                     "credentialGeneration": have[alias]["credentialGeneration"]}, NATIVE_TIMEOUT_SECONDS)
        except KeeperRefused as error:
            if str(error) == KEEPER_BUSY_KEY_NOT_MADE:
                return f"{KEY_STORE_BUSY}, so the key for {alias} was not made. Nothing from this try needs repair."
            if str(error) == KEEPER_BUSY_KEY_NOT_SWITCHED_ON:
                return f"{KEY_STORE_BUSY}, so the key for {alias} was made but is not switched on yet. Nothing from this try needs repair."
            return f"The keeper refused the key for {alias} ({error})."
        except KeeperUnclear as error:
            return f"The keeper did not confirm the key for {alias} ({error})."
        status = installation.host_action("budget.agent-start-status", request)
    return None


def agent_start(installation: Installation, options: argparse.Namespace) -> int:
    state = installation.load_state()
    if not state or not state.get("complete"):
        raise Stop("Model budget setup has not finished. Run sudo lares budget setup first.")
    if state.get("replacement"):
        # Mid-change every key of a person may be off, which would look like their agent was deleted.
        raise Stop("A change of the models is not finished yet. Run sudo lares budget replace-keys first; it continues from where "
                   "it stopped. Nothing was changed.")
    name = options.name
    if not re.fullmatch(r"[a-z][a-z0-9-]{1,30}", name):
        raise Stop(f"{name} is not an agent name. Agent names are lower case, for example my-agent.")
    request: dict[str, Any] = {"agent": name}
    if options.member:
        request["member"] = options.member
    status = installation.host_action("budget.agent-start-status", request)
    blocker = describe_blocker(name, status, not options.member, state["alias"])
    if blocker:
        raise Stop(f"{blocker} Nothing was changed.")
    top_up_policy(installation, options, state)
    member_id = status["member"]["id"]
    if not status["member"]["limit"]:
        installation.host_action("budget.apply-default-member-limit", {"memberId": member_id, "monthlyLimit": state["personLimit"]})
        say(f"This person had no monthly limit, so they now have the default of ${state['personLimit']}.")

    if not status["binding"]:
        # Repeating this for the same person reuses their account and month.
        say("Opening their budget account.")
        installation.host_action("budget.provision-accounts", {"installationCap": state["installationLimit"], "memberIds": [member_id]})
        key = f"{name}/{member_id}/{status['agent']['incarnation']}"
        binding = state["bindings"].get(key)
        if not binding:
            # Written before the first attempt: a retry must carry the same id, never a second key.
            binding = {"bindingId": str(uuid.uuid4()), "credentialGeneration": "0"}
            state["bindings"][key] = binding
            installation.save_state(state)
        say("Creating their key at the gateway. It stays blocked until the next step.")
        try:
            installation.host_action("budget.provision-native", {**binding, "memberId": member_id, "agent": name,
                                     "incarnation": status["agent"]["incarnation"], "purposeAlias": state["alias"]}, NATIVE_TIMEOUT_SECONDS)
        except KeeperRefused as error:
            if str(error) == KEEPER_BUSY_KEY_NOT_MADE:
                raise Stop(f"{KEY_STORE_BUSY}, so the key for {name} was not made. Nothing from this try needs repair. Run this command "
                           "again in a minute: it continues from where it stopped.") from None
            raise Stop("The keeper refused to create the key. First check the agent in the console: if it shows changes "
                       "waiting, press Apply connection changes and run this again (the key is made only for the definition "
                       "the agent runs). If an earlier run was interrupted at this step instead, Lares cannot tell whether the "
                       "key was made, so it will not try again. That key stays blocked and cannot spend. There is no clean-up "
                       "command yet: on a test server, wipe it and install again.") from None
        status = installation.host_action("budget.agent-start-status", request)
        if not status["binding"]:
            raise Stop("The keeper reported the key but it is not on record. Nothing else was changed. Run this command again.")

    # The account is shared by all of this person's agents, so it may be open while this agent's new key is still
    # blocked. Go by this agent's own key when the keeper reports it; otherwise by the account.
    own_key = next((entry for entry in status.get("bindings") or [] if entry.get("id") == status["binding"]["id"]), None)
    own_active = own_key.get("active") if own_key else None
    if own_key and own_active is None:
        # The keeper listed this key but could not read its phase. The shared account says nothing about it.
        raise Stop(f"The keeper could not tell whether the key for {name} is switched on, so nothing more was done. "
                   "Run this command again in a minute: it continues from where it stopped.")
    if own_active is False or (own_active is None and status["account"]["state"] == "closed"):
        say("Opening spending for this person and agent.")
        try:
            installation.host_action("budget.activate-native", {"bindingId": status["binding"]["id"],
                                     "credentialGeneration": status["binding"]["credentialGeneration"]}, NATIVE_TIMEOUT_SECONDS)
        except KeeperRefused as error:
            if str(error) != KEEPER_BUSY_KEY_NOT_SWITCHED_ON:
                raise
            raise Stop(f"{KEY_STORE_BUSY}, so the key for {name} was made but is not switched on yet: it stays blocked and "
                       "cannot spend. Nothing from this try needs repair. Run this command again in a minute: it continues from where it "
                       "stopped.") from None

    # Only the installation's owner gets a key for each of the other model names; everyone else uses the agent's own.
    extra_problem = None
    if status.get("owner"):
        extra_problem = start_extra_keys(installation, state, name, request)
        if extra_problem and extra_problem.startswith(KEY_STORE_BUSY):
            say(f"{extra_problem} {name} keeps working on its own model name. Run sudo lares agent start {name} again in a minute "
                "to finish the other keys: it continues from where it stopped.")
        elif extra_problem:
            say(f"{extra_problem} {name} keeps working on its own model name. Run sudo lares agent start {name} again to finish the other keys.")
    code = EX_REFUSED if extra_problem else 0

    listed = installation.host_action("definition.list", {})
    agent = next((entry for entry in listed if entry.get("name") == name), None)
    if not agent or not agent.get("hash"):
        raise Stop(f"{name} is not listed by the keeper any more. Spending is open for this person; run this command again.")
    # Reconciling a running agent restarts it, so a running agent is left alone: adding a second
    # person never interrupts the first.
    running = (installation.host_action("definition.get", {"name": name}).get("runtime") or {}).get("running")
    if running is True:
        say(f"{name} is already running, and this person can now use it.")
        return code
    if running is not False:
        raise Stop(f"The keeper cannot tell whether {name} is running, so it was not started. Spending is open for this person. Check docker on this server, then run this command again.")
    say(f"Starting {name}. This can take a minute.")
    result = installation.host_action("definition.reconcile", {"name": name, "hash": agent["hash"]}, RECONCILE_TIMEOUT_SECONDS)
    if not result or result.get("running") is not True or result.get("healthy") is not True:
        reason = (result or {}).get("reason") or "it did not report healthy in time"
        raise Stop(f"{name} did not start: {reason}. Run this command again.")
    say(f"{name} is running. Open the console to talk to it.")
    return code


REPLACE_CLEANUP_TRIES = 12


def replacement_status(installation: Installation) -> dict[str, Any]:
    status = installation.host_action("budget.replacement-status", {}, NATIVE_TIMEOUT_SECONDS)
    if not isinstance(status, dict):
        raise KeeperUnclear("The keeper's answer about the spending keys could not be read.")
    return status


def restart_name(entry: Any) -> str:
    return entry["name"] if isinstance(entry, dict) else str(entry)


def restarts_sent(replacement: dict[str, Any]) -> list[str]:
    """The agents whose restart an earlier run sent and did not cross off: one note per agent, so the restart of one never hides
    another's. A single name is what an earlier version of this command saved."""
    value = replacement.get("restarting")
    if isinstance(value, str):
        return [value]
    return [name for name in value if isinstance(name, str)] if isinstance(value, list) else []


def note_restart(replacement: dict[str, Any], name: str, sent: bool) -> None:
    names = [other for other in restarts_sent(replacement) if other != name] + ([name] if sent else [])
    if names:
        replacement["restarting"] = names
    else:
        replacement.pop("restarting", None)


def start_again(installation: Installation, state: dict[str, Any], replacement: dict[str, Any]) -> list[str]:
    """Start each agent that was running before its keys were replaced. Each one is crossed off the saved list as soon as it
    runs, so a run after an interruption never restarts an agent that already came back. Returns the ones that did not."""
    saved = list(replacement.get("restart") or [])
    listed = {entry.get("name"): entry for entry in installation.host_action("definition.list", {}) if isinstance(entry.get("name"), str)}
    left = []

    def cross_off(name: str) -> None:
        replacement["restart"] = [other for other in replacement.get("restart") or [] if restart_name(other) != name]
        note_restart(replacement, name, False)
        installation.save_state(state)

    def already_back(name: str) -> bool:
        """A restart of this agent was sent by an earlier run that stopped before crossing it off. If the agent runs, is healthy
        and nothing holds it, the restart is not sent again: the keeper hands its keys out call by call, so it spends with the
        new keys either way."""
        if name not in restarts_sent(replacement):
            return False
        runtime = installation.host_action("definition.get", {"name": name}).get("runtime") or {}
        return (runtime.get("running") is True and runtime.get("healthy") is True and runtime.get("pending") is not True
                and not runtime.get("reason"))

    for item in saved:
        name, incarnation = restart_name(item), item.get("incarnation") if isinstance(item, dict) else None
        if incarnation:
            current = (installation.host_action("budget.agent-start-status", {"agent": name}).get("agent") or {}).get("incarnation")
            if current != incarnation:
                say(f"{name} was deleted and made again during this change, so its new keys are not its own. Start it with: "
                    f"sudo lares agent start {name}")
                left.append(name)
                cross_off(name)
                continue
        if already_back(name):
            say(f"{name} is already running again.")
            cross_off(name)
            continue
        entry = listed.get(name)
        if not entry or not entry.get("hash"):
            say(f"{name} is not listed by the keeper as ready to run, so it was not started. Start it with: sudo lares agent start {name}")
            left.append(name)
            continue
        # The policy is checked again right before each restart: one edited since the last key was made would start the agent
        # held, and the change must not be called finished.
        pinned_policy(replacement, replacement_status(installation))
        say(f"Starting {name} again on its new keys. This can take a minute.")
        # Saved before the restart is sent: a run cut off after it read the agent's state before sending another.
        note_restart(replacement, name, True)
        installation.save_state(state)
        try:
            result = installation.host_action("definition.reconcile", {"name": name, "hash": entry["hash"]}, RECONCILE_TIMEOUT_SECONDS) or {}
        except KeeperRefused as error:
            note_restart(replacement, name, False)
            installation.save_state(state)
            say(f"{name} did not start: {error}. Start it with: sudo lares agent start {name}")
            left.append(name)
            continue
        except KeeperUnclear as error:
            say(f"{name} did not start: {error}. Start it with: sudo lares agent start {name}")
            left.append(name)
            continue
        if result.get("running") is not True or result.get("healthy") is not True:
            say(f"{name} did not start: {result.get('reason') or 'it did not report healthy in time'}. Start it with: sudo lares agent start {name}")
            left.append(name)
            continue
        say(f"{name} is running again.")
        cross_off(name)
    return left


def pin(replacement: dict[str, Any]) -> dict[str, str]:
    """The confirmed policy's digest, sent with every step that changes a key, so the keeper refuses any other file."""
    return {"expectedPolicyDigest": replacement["policyDigest"]} if replacement.get("policyDigest") else {}


def pinned_policy(replacement: dict[str, Any], status: dict[str, Any]) -> None:
    """Stop when the reviewed policy is no longer the one the owner confirmed for this change."""
    if replacement.get("policyDigest") and status.get("policyDigest") != replacement["policyDigest"]:
        raise Stop("The reviewed spending policy changed after you confirmed this change. Put it back as it was, then run this "
                   "command again: it continues from where it stopped.")


def issue_again(installation: Installation, state: dict[str, Any], replacement: dict[str, Any], status: dict[str, Any]) -> None:
    """Make and switch on each replaced key: every agent's own model name first, the owner's other names after it.
    Each binding id is saved before its first attempt, so a run after an interruption carries the same one."""
    for entry in status.get("toActivate") or []:
        say(f"Switching on the new key for {entry['agent']} ({entry['alias']}).")
        installation.host_action("budget.activate-native", {"bindingId": entry["bindingId"], "credentialGeneration": entry["credentialGeneration"],
                                 **pin(replacement)}, NATIVE_TIMEOUT_SECONDS)
    for identity in status.get("toIssue") or []:
        name, member, incarnation = identity["agent"], identity["memberId"], identity["incarnation"]
        agent = installation.host_action("budget.agent-start-status", {"agent": name, "member": member}).get("agent") or {}
        main = agent.get("model")
        aliases = sorted(identity["aliases"], key=lambda alias: (alias != main, alias))
        for alias in aliases:
            key = f"{name}/{member}/{incarnation}/{alias}/{replacement['capabilityHash']}"
            # A key already recorded under this model set (by an earlier run, perhaps before the policy went elsewhere and came
            # back) is made with its own id: a second id would leave the agent with two keys for one model name.
            recorded = (identity.get("recorded") or {}).get(alias)
            if recorded and replacement["bindings"].get(key) != recorded:
                replacement["bindings"][key] = recorded
                installation.save_state(state)
            binding = replacement["bindings"].get(key)
            if not binding:
                binding = {"bindingId": str(uuid.uuid4()), "credentialGeneration": "0"}
                replacement["bindings"][key] = binding
                installation.save_state(state)
            say(f"Making the new key for {name} ({alias}). It stays blocked until the next step.")
            installation.host_action("budget.provision-native", {**binding, "memberId": member, "agent": name,
                                     "incarnation": incarnation, "purposeAlias": alias,
                                     **pin(replacement)},
                                     NATIVE_TIMEOUT_SECONDS)
            say(f"Switching on the new key for {name} ({alias}).")
            installation.host_action("budget.activate-native", {**binding, **pin(replacement)}, NATIVE_TIMEOUT_SECONDS)


def replace_keys(installation: Installation, options: argparse.Namespace) -> int:
    state = installation.load_state()
    if not state or not state.get("complete"):
        raise Stop("Model budget setup has not finished, so there are no spending keys to move.")
    status = replacement_status(installation)
    if status.get("refusal"):
        raise Stop(f"{status['refusal']} Nothing was changed.")
    if status.get("unsettled"):
        # Such a key (made at the gateway but not recorded, or switched on with an unknown outcome) is not something agent start
        # can finish either; the recovery check says what holds it.
        raise Stop("A spending key is half made or half switched on, so nothing was changed. Check it with: sudo lares budget recover "
                   "--check. Then run this command again: it continues from where it stopped.")
    replacement = state.get("replacement")
    nothing_left = (status.get("team") != "old" and not status.get("toSwitchOff") and not status.get("cleanupPending")
                    and not status.get("toIssue") and not status.get("toActivate"))
    if nothing_left and not replacement:
        say("Every spending key is already on the reviewed model set. Nothing was changed.")
        return 0
    if not replacement or replacement.get("capabilityHash") != status["capabilityHash"]:
        # Which agents run now is saved, so a run after an interruption starts the same ones again. A change that replaces an
        # unfinished one keeps the names saved then: those agents were running before their keys were switched off.
        # Each agent is saved with the incarnation whose keys this change replaces, so an agent deleted and made again under the
        # same name meanwhile is never started as if it were the one that was running.
        running = list((replacement or {}).get("restart") or [])
        saved = {restart_name(entry) for entry in running}
        for name, incarnation in sorted({(entry["agent"], entry["incarnation"]) for entry in status.get("toSwitchOff") or []}):
            if name not in saved and (installation.host_action("definition.get", {"name": name}).get("runtime") or {}).get("running") is True:
                running.append({"name": name, "incarnation": incarnation})
                saved.add(name)
        if not options.yes:
            names = ", ".join(sorted({entry["agent"] for entry in status.get("toSwitchOff") or []})) or "none"
            say(f"Agents whose spending keys move to the new model set: {names}. They cannot use a model until this finishes.")
            if ask("Move their keys now? [y/N] ").lower() not in ("y", "yes"):
                raise Stop("Nothing was changed.")
        # Saved only once the owner said yes: a saved record is what lets a later run carry on without asking again.
        # The policy the owner confirmed is pinned: every key is made under exactly this file, or not at all.
        replacement = {"capabilityHash": status["capabilityHash"], "policyDigest": status.get("policyDigest"), "restart": running, "bindings": {}}
        # A restart an unfinished change already sent stays noted, so the agent's state is read before sending it again.
        restarting = [name for name in restarts_sent(state.get("replacement") or {}) if name in saved]
        if restarting:
            replacement["restarting"] = restarting
        state["replacement"] = replacement
        installation.save_state(state)

    pinned_policy(replacement, status)
    if status.get("toSwitchOff") and status.get("capacityRefusal"):
        raise Stop(status["capacityRefusal"])
    for name in sorted({entry["agent"] for entry in status.get("toSwitchOff") or []}):
        say(f"Switching off the old keys of {name}.")
        installation.host_action("budget.retire-replaced-keys", {"agent": name, **pin(replacement)}, RECONCILE_TIMEOUT_SECONDS)

    for _ in range(REPLACE_CLEANUP_TRIES):
        status = replacement_status(installation)
        if not status.get("cleanupPending"):
            break
        say(f"Deleting the old keys at the gateway ({status['cleanupPending']} left).")
        cleaned = installation.host_action("budget.cleanup-native", {}, NATIVE_TIMEOUT_SECONDS) or {}
        if cleaned.get("status") == "blocked":
            raise Stop("The gateway could not confirm that the old keys are deleted. The old keys are switched off and cannot spend. "
                       "Check that the gateway is running (docker compose -f /opt/lares/compose.yaml ps), then run this command again.")
    else:
        # The last try may have deleted the last key: read once more before saying it did not.
        status = replacement_status(installation)
        if status.get("cleanupPending"):
            raise Stop("The gateway has not confirmed every old key deleted yet. The old keys are switched off and cannot spend. "
                       "Run this command again.")

    if status.get("team") == "old":
        if status.get("capacityRefusal"):
            raise Stop(f"{status['capacityRefusal']} The keys switched off so far stay off and cannot spend.")
        say("Moving the budget team to the new model set. Limits and spent amounts stay as they are.")
        installation.host_action("budget.move-team", pin(replacement), NATIVE_TIMEOUT_SECONDS)
        status = replacement_status(installation)

    # Checked again right before any key is made: the reviewed policy may have been edited since this change started.
    pinned_policy(replacement, status)
    if status.get("refusal"):
        raise Stop(f"{status['refusal']} No key was made. The old keys are switched off and cannot spend.")
    # Checked again right before any key is made: the store may have grown while an earlier run was interrupted.
    if status.get("capacityRefusal"):
        raise Stop(f"{status['capacityRefusal']} No key was made. The old keys are switched off and cannot spend.")
    issue_again(installation, state, replacement, status)
    status = replacement_status(installation)
    pinned_policy(replacement, status)
    if status.get("refusal"):
        raise Stop(f"{status['refusal']} No agent was started again.")
    if status.get("team") != "current" or status.get("toIssue") or status.get("toActivate") or status.get("toSwitchOff"):
        raise Stop("Not every key is on the new model set yet. Run this command again: it continues from where it stopped.")

    left = start_again(installation, state, replacement)
    # Checked once more before the change is called finished: an edit during the last restart is caught here, and the saved
    # record stays so the next run picks it up.
    pinned_policy(replacement, replacement_status(installation))
    state.pop("replacement", None)
    installation.save_state(state)
    say("Every spending key is on the new model set. Limits and what was spent this month are unchanged.")
    return EX_REFUSED if left else 0


MODEL_NAME = re.compile(r"[A-Za-z0-9._:-]+/[A-Za-z0-9._:/-]+")


def vendor_key_path(installation: Installation, vendor: str) -> Path:
    return installation.at(f"{VENDOR_KEY_DIRECTORY}/{vendor}-provider-key")


def saved_vendor_key(installation: Installation, vendor: str, main: str) -> str | None:
    """The key the gateway uses for a vendor: the main key when the vendor runs the main model, else its own key file.
    None when there is none. The one place a saved vendor key is read."""
    target = installation.at(INSTALLATION_PROVIDER_KEY_FILE) if vendor == main else vendor_key_path(installation, vendor)
    try:
        info = os.lstat(target)
    except FileNotFoundError:
        return None
    except OSError:
        raise KeyUnreadable("the key file could not be read") from None
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise KeyUnreadable("the key file is not a plain file")
    try:
        key = target.read_text(encoding="ascii").strip()
    except (OSError, ValueError):
        raise KeyUnreadable("the key file could not be read") from None
    return key or None


def check_models(installation: Installation, settings: dict[str, str], chosen: dict[str, str], typed: dict[str, str] | None = None) -> None:
    """Every model asked for is from a vendor with a saved key and is priced: in the table, or by the owner typing the prices
    in (`typed`, by purpose). Typed prices never enter the table. Nothing is written here."""
    typed = typed or {}
    provider = settings.get("LARES_MODEL", "").split("/", 1)[0]
    if not provider:
        raise Stop("installation.env does not name the main model. Nothing was changed.")
    for purpose, model in chosen.items():
        if not MODEL_NAME.fullmatch(model):
            raise Stop(f"--{purpose}-model must be written <provider>/<model>, for example {provider}/<model>, not '{model}'. Nothing was changed.")
        vendor = model.split("/", 1)[0]
        if vendor not in VENDOR_NAMES:
            raise Stop(f"{model} is not from a vendor a job can run on. --{purpose}-model must start with one of: "
                       + ", ".join(f"{name}/" for name in VENDOR_NAMES) + ". Nothing was changed.")
        name = VENDOR_NAMES[vendor]
        try:
            has_key = saved_vendor_key(installation, vendor, provider) is not None
        except KeyUnreadable as error:
            raise Stop(f"The saved {name} key cannot be used: {error}. The {purpose} job was not moved to {model}. Nothing was changed.") from None
        if not has_key:
            raise Stop(f"There is no saved {name} key, so the {purpose} job cannot run {model}. Add the {name} key first, then try again. "
                       "Nothing was changed.")
        if purpose in typed or model == settings.get("LARES_MODEL"):
            # The main model's prices are the ones budget setup saved; a job moving back to it needs no entry of its own.
            continue
        suggested = SUGGESTED_PRICES.get(model)
        if suggested is None or set(suggested) != {name for name, _ in PRICE_NAMES}:
            raise Stop(f"{model} is not in the price table, so its spending cannot be counted. Type its prices in with "
                       f"--{purpose}-prices input,output,cacheRead,cacheWrite (US dollars per million tokens). Nothing was changed.")


def check_agents_own_keys(installation: Installation, settings: dict[str, str], moving: dict[str, str], prefix: str) -> None:
    """An agent's own key belongs to the main model's vendor, and there is no fallback to the installation's key (ADR-0034,
    decision 7). So a job such an agent uses does not move to another vendor. Asked only when a job does; changes nothing."""
    main = settings["LARES_MODEL"].split("/", 1)[0]
    away = {purpose: model.split("/", 1)[0] for purpose, model in moving.items() if model.split("/", 1)[0] != main}
    if not away:
        return
    try:
        agents = [(entry["name"], set(entry["aliases"])) for entry in installation.host_action("budget.agents-with-own-key", {})["agents"]]
    except (KeeperRefused, KeeperUnclear, KeyError, TypeError) as error:
        detail = f" ({error})" if isinstance(error, (KeeperRefused, KeeperUnclear)) else ""
        raise Stop(f"The keeper could not say which agents pay with their own key{detail}, so no job was moved to another vendor. "
                   "Check with: sudo lares doctor. Nothing was changed.") from None
    problems = []
    for name, aliases in agents:
        jobs = [purpose for purpose in away if f"{prefix}-{purpose}" in aliases]
        if jobs:
            vendors = " or ".join(dict.fromkeys(VENDOR_NAMES[away[purpose]] for purpose in jobs))
            problems.append(f"{name} pays with its own {VENDOR_NAMES.get(main, main)} key, uses the {' and '.join(jobs)} job"
                            f"{'s' if len(jobs) > 1 else ''} and has no {vendors} key of its own.")
    if problems:
        raise Stop(" ".join(problems) + " The installation's key is never used in its place, so the move is refused. Keep the job on "
                   f"{VENDOR_NAMES.get(main, main)}, or first put the agent back on the installation's key with: "
                   "sudo lares agent provider-key remove <name>. Nothing was changed.")


def write_model_settings(installation: Installation, changes: dict[str, str]) -> None:
    """The model lines of installation.env, in its own file, with the file's owner and mode kept."""
    path = installation.at("/etc/lares/installation.env")
    info = path.lstat()
    lines = path.read_text(encoding="utf-8").splitlines()
    wanted = {f"LARES_MODEL_{purpose.upper()}": model for purpose, model in changes.items()}
    out, seen = [], set()
    for line in lines:
        name = line.split("=", 1)[0]
        if name in wanted:
            out.append(f"{name}={wanted[name]}")
            seen.add(name)
        else:
            out.append(line)
    out += [f"{name}={model}" for name, model in wanted.items() if name not in seen]
    write_atomic(path, ("\n".join(out) + "\n").encode(), stat.S_IMODE(info.st_mode), info.st_uid, info.st_gid)


def apply_model_stage(installation: Installation, stage: Path) -> None:
    """The gateway's own files from the stage: the compose file, its model list and the profile it is checked against."""
    for name, logical in (("compose.yaml", "/opt/lares/compose.yaml"), ("litellm-config.yaml", "/etc/lares/litellm-config.yaml"),
                          ("litellm-config.yaml.profile.json", "/etc/lares/litellm-config.yaml.profile.json")):
        target = installation.at(logical)
        mode = stat.S_IMODE(target.lstat().st_mode) if target.exists() else 0o644
        write_atomic(target, (stage / name).read_bytes(), mode)


def keep_service_log(installation: Installation, run: Any, service: str, name: str) -> None:
    """Recreating a container discards its log, so it is saved first. If it cannot be saved, nothing is recreated."""
    try:
        found = run("logs", "--no-color", "--tail", "2000", service)
        if found.returncode != 0:
            raise Stop(f"The {name}'s log could not be read, so the {name} was not restarted: {found.stderr.strip()} "
                       "Run this command again with the same models.")
        write_atomic(installation.at(f"/var/lib/lares/{name}-before-models-change-{int(time.time())}.log"),
                     (found.stdout + found.stderr).encode(errors="replace"), 0o600)
    except (OSError, subprocess.TimeoutExpired) as error:
        raise Stop(f"The {name}'s log could not be saved ({error}), so the {name} was not restarted. "
                   "Run this command again with the same models.") from None


def models_set(installation: Installation, options: argparse.Namespace) -> int:
    chosen = {purpose: getattr(options, f"{purpose}_model") for purpose in PURPOSES if getattr(options, f"{purpose}_model")}
    state = installation.load_state()
    resuming = (state or {}).get("modelsChange")
    if resuming:
        chosen = {**resuming["models"], **chosen} if not chosen else chosen
        if chosen != resuming["models"]:
            raise Stop("A change of models is not finished yet. Run this command again with the same models: "
                       + " ".join(f"--{purpose}-model {model}" for purpose, model in resuming["models"].items()) + ". Nothing was changed.")
    if not chosen:
        raise Stop("Say which job moves: --utility-model <provider/model>, --gate-model <provider/model> or --writer-model <provider/model>. "
                   "Nothing was changed.")
    if not state or not state.get("complete"):
        raise Stop("Model budget setup has not finished, so the models cannot be changed here. Run sudo lares budget setup first. Nothing was changed.")
    if state.get("replacement"):
        if resuming:
            # The key move has taken over the unfinished work, so this change no longer needs to stay pending.
            state.pop("modelsChange", None)
            installation.save_state(state)
        raise Stop("A change of the spending keys is not finished yet. Run sudo lares budget replace-keys first. Nothing was changed.")
    check_agent_keys_folder(installation)
    settings = installation.read_settings("/etc/lares/installation.env")
    typed = {purpose: getattr(options, f"{purpose}_prices") for purpose in PURPOSES if getattr(options, f"{purpose}_prices")}
    if set(typed) - set(chosen):
        raise Stop("Prices were typed for a job that is not being moved: "
                   + ", ".join(f"--{purpose}-prices" for purpose in PURPOSES if purpose in typed and purpose not in chosen)
                   + ". Name its model too. Nothing was changed.")
    uncounted = [purpose for purpose in PURPOSES if getattr(options, f"{purpose}_not_counted")]
    if set(uncounted) - set(chosen):
        raise Stop("Not counted was chosen for a job that is not being moved: "
                   + ", ".join(f"--{purpose}-not-counted" for purpose in uncounted if purpose not in chosen)
                   + ". Name its model too. Nothing was changed.")
    if set(uncounted) & set(typed):
        raise Stop("A job is either given prices or not counted, not both: "
                   + ", ".join(f"--{purpose}-prices and --{purpose}-not-counted" for purpose in uncounted if purpose in typed) + ". Nothing was changed.")
    # A resumed change already has its prices confirmed and saved, so a model with saved prices needs no price flag again.
    saved = state.get("aliasPrices") or {}
    saved_uncounted = set(state.get("notCounted") or [])
    alias = settings.get("LARES_MODEL_ALIAS", "")
    prefix = alias[:-len("-brain")] if alias.endswith("-brain") else alias
    main_model = settings.get("LARES_MODEL", "")
    current = {purpose: settings.get(f"LARES_MODEL_{purpose.upper()}") or main_model for purpose in chosen}
    # A job that stays on its current model keeps the prices saved for it, so it needs no price flag either.
    check_models(installation, settings, chosen, {**{purpose: "" for purpose in chosen if (f"{prefix}-{purpose}" in saved or f"{prefix}-{purpose}" in saved_uncounted)
                                       and (resuming or current[purpose] == chosen[purpose])}, **typed, **{purpose: "" for purpose in uncounted}})
    # Prices typed again that are exactly the saved ones change nothing: running the same command again stays safe.
    for purpose in list(typed):
        alias_name = f"{prefix}-{purpose}"
        if (resuming or current[purpose] == chosen[purpose]) and saved.get(alias_name) == choose_prices(chosen[purpose], PRICE_NAMES, options, typed[purpose]):
            del typed[purpose]
    # Not counted chosen again for a job that is already saved as not counted changes nothing, so running the same command again stays safe.
    for purpose in list(uncounted):
        if (resuming or current[purpose] == chosen[purpose]) and f"{prefix}-{purpose}" in saved_uncounted:
            uncounted.remove(purpose)
    if (typed or uncounted) and (resuming or {}).get("keysStarted"):
        raise Stop("The spending keys were already made under the saved prices or choice, and a key cannot be moved to other prices for the same model "
                   "here, so the prices or choice you gave were not used. To finish this change, run the same command again without "
                   + ", ".join([f"--{purpose}-prices" for purpose in typed] + [f"--{purpose}-not-counted" for purpose in uncounted])
                   + " (or with the prices or choice saved before). "
                   "To correct a price after that, move the job to another model and back. Nothing was changed.")
    # Typed prices are never ignored, and never half-applied: where they cannot be applied here, the command says so and changes nothing.
    asked = [purpose for purpose in PURPOSES if purpose in typed or purpose in uncounted]
    shared = [purpose for purpose in asked if chosen[purpose] == main_model]
    if shared:
        raise Stop("The " + ", ".join(shared) + " job runs the same model as the main one, and the main model's prices apply to it. "
                   "A price or a Not counted choice for it cannot be set separately here, so the prices or choice you gave were not used. Nothing was changed.")
    unmoved = [purpose for purpose in asked if not resuming and current[purpose] == chosen[purpose]]
    if unmoved:
        raise Stop("The " + ", ".join(unmoved) + " job already runs that model. The spending keys already issued cannot be moved to new prices "
                   "or to Not counted for the same model here, so the prices or choice you gave were not used. To change it, move the job to another model "
                   "and back with the right prices or choice. Nothing was changed.")
    if not resuming and all(current[purpose] == model for purpose, model in chosen.items()):
        say("Those jobs already run those models. Nothing was changed.")
        return 0
    if not resuming:
        # A resumed change passed this before its first write, and is finished forward; the keeper may also be down until it is.
        check_agents_own_keys(installation, settings, {purpose: model for purpose, model in chosen.items() if current[purpose] != model}, prefix)

    new_settings = {**settings, **{f"LARES_MODEL_{purpose.upper()}": model for purpose, model in chosen.items()}}
    old_prices = state.get("aliasPrices") or {}
    old_models = {entry["alias"]: entry["key"] for entry in own_model_aliases(settings)}
    alias_prices: dict[str, dict[str, str]] = {}
    not_counted: list[str] = []
    for entry in own_model_aliases(new_settings):
        purpose = next((name for name in PURPOSES if entry["alias"].endswith(f"-{name}")), "")
        kept = resuming or old_models.get(entry["alias"]) == entry["key"]
        # A job that stays on its model, or a resumed change, keeps what the owner confirmed for it: prices or Not counted.
        if purpose in uncounted or (purpose not in typed and entry["alias"] in saved_uncounted and kept):
            say(f"{entry['alias']} will run {entry['key']}, and is NOT COUNTED.")
            not_counted.append(entry["alias"])
        # A resumed change keeps the prices already confirmed and saved for it, not the table's. Prices typed now replace them.
        elif purpose not in typed and entry["alias"] in old_prices and kept:
            alias_prices[entry["alias"]] = old_prices[entry["alias"]]
        else:
            say(f"{entry['alias']} will run {entry['key']}.")
            if purpose in typed:
                say("Using the prices you typed. Spending limits count against exactly these, so type the highest rate this model "
                    "is charged for any prompt length or region.")
            alias_prices[entry["alias"]] = choose_prices(entry["key"], entry["names"], options, typed.get(purpose))
    answers = {"installationLimit": state["installationLimit"], "personLimit": state["personLimit"], "prices": state["prices"]}
    try:
        rendered = render_policy(installation, new_settings, answers, alias_prices, not_counted)
    except KeeperRefused as error:
        raise Stop(f"{error} Nothing was changed.") from None
    if (rendered["installationLimit"], rendered["personLimit"], rendered["prices"]) != (state["installationLimit"], state["personLimit"], state["prices"]):
        raise Stop("The new policy would move a limit or the main model's prices. Only the other jobs' models may change here. Nothing was changed.")
    say("")
    say_prices(rendered)
    say("Limits and what was spent this month stay as they are. Agents cannot use a model while their keys move.")
    if uncounted:
        confirm_not_counted(options, uncounted)
    if (not resuming or typed or uncounted) and not options.yes and ask("Move these jobs now? [y/N] ").lower() not in ("y", "yes"):
        raise Stop("Nothing was changed.")

    # Saved before anything is written, so a run after an interruption carries on with the same answer.
    state["policy"], state["aliasPrices"] = rendered["policy"], alias_prices
    state["notCounted"] = sorted(not_counted)
    state["modelsChange"] = {**(resuming or {}), "models": chosen}
    installation.save_state(state)
    say("Saving the new reviewed policy and the gateway's model settings.")
    write_policy(installation, json.dumps(rendered["policy"], separators=(",", ":")).encode())
    write_model_settings(installation, chosen)
    if state.get("stageDirectory"):
        shutil.rmtree(installation.at(state["stageDirectory"]), ignore_errors=True)
        state["stageDirectory"] = None
    stage = run_stage(installation, state, models_changed=True)
    apply_model_stage(installation, stage)
    say("Restarting the model gateway, the only service restarted. A model call under way at this moment is cut off.")
    keep_service_log(installation, installation.stack_compose, "lares-gateway", "gateway")
    started = installation.stack_compose("up", "-d", "--force-recreate", "lares-gateway")
    if started.returncode != 0:
        raise Stop(f"The gateway could not be started: {started.stderr.strip()} Run this command again with the same models.")
    watch_gateway(installation)
    # The keeper holds the policy file as a single-file mount, so it keeps the old file until it is recreated.
    say("Restarting the keeper so it reads the new policy.")
    keep_service_log(installation, installation.keeper_compose, "lares-keeper", "keeper")
    kept = installation.keeper_compose("up", "-d", "--force-recreate", "lares-keeper")
    if kept.returncode != 0:
        raise Stop(f"The keeper could not be restarted: {kept.stderr.strip()} Run this command again with the same models.")
    wait_for_keeper(installation)
    stage_directory = state.get("stageDirectory")
    state["stageDirectory"] = None
    installation.save_state(state)
    if stage_directory:
        shutil.rmtree(installation.at(stage_directory), ignore_errors=True)
    say("The gateway now serves the new models. Moving the spending keys onto them.")
    options.yes = True
    # From here keys may be made under these prices, so a later run may not change them.
    state["modelsChange"]["keysStarted"] = True
    installation.save_state(state)
    # modelsChange stays saved until the key move is under way or done, so a run that stops before then starts the move again.
    code = replace_keys(installation, options)
    if code == 0:
        state = installation.load_state() or state
        state.pop("modelsChange", None)
        installation.save_state(state)
        say("Done: " + ", ".join(f"{purpose} runs {model}" for purpose, model in chosen.items()) + ". Check with: sudo lares doctor")
    return code


class Folder:
    """One agent folder read from disk, or the plain reason it cannot be imported."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self.name = path.name
        self.role = ""
        self.model = ""
        self.payload: dict[str, Any] | None = None
        self.problem: str | None = None


def read_agent_folder(path: Path) -> Folder:
    folder = Folder(path)
    texts: dict[str, str] = {}
    for file in ("agent.json", "duties.md", "voice.md"):
        target = path / file
        try:
            info = target.lstat()
        except OSError:
            folder.problem = f"{file} is missing"
            return folder
        if not stat.S_ISREG(info.st_mode):
            folder.problem = f"{file} is not a plain file"
            return folder
        if info.st_size > MAX_IMPORT_BYTES // 3:
            folder.problem = f"{file} is too large to send to the keeper"
            return folder
        try:
            texts[file] = target.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            folder.problem = f"{file} could not be read as text"
            return folder
    try:
        definition = json.loads(texts["agent.json"])
    except ValueError:
        folder.problem = "agent.json is not valid JSON"
        return folder
    if not isinstance(definition, dict) or not isinstance(definition.get("name"), str) or not definition["name"]:
        folder.problem = "agent.json does not name the agent"
        return folder
    folder.name = definition["name"]
    folder.role = str(definition.get("role") or "")
    folder.model = str(definition.get("model") or "")
    if folder.role in RETIRED_ROLES:
        folder.problem = f'"{folder.role}" is a role this version of Lares no longer runs'
        return folder
    folder.payload = {"name": folder.name, "definition": definition, "duties": texts["duties.md"], "voice": texts["voice.md"]}
    if len(json.dumps(folder.payload)) > MAX_IMPORT_BYTES:
        folder.problem = "its files are too large to send to the keeper together"
        folder.payload = None
    return folder


def find_agent_folders(directory: Path) -> list[Path]:
    """<dir> is one agent folder, or a folder of agent folders."""
    if not directory.is_dir():
        raise Stop(f"{directory} is not a folder. Nothing was imported.")
    if (directory / "agent.json").exists():
        return [directory]
    found = sorted(entry for entry in directory.iterdir() if entry.is_dir() and not entry.name.startswith("."))
    if not found:
        raise Stop(f"{directory} holds no agent folders. An agent folder has agent.json, duties.md and voice.md. Nothing was imported.")
    return found


def agent_import(installation: Installation, options: argparse.Namespace) -> int:
    folders = [read_agent_folder(path) for path in find_agent_folders(Path(options.directory))]
    taken = {entry.get("name") for entry in installation.host_action("definition.list", {}) or []}
    seen: set[str] = set()
    for folder in folders:
        if folder.problem:
            continue
        if folder.name in taken:
            folder.problem = "an agent with that name already exists on this server"
        elif folder.name in seen:
            folder.problem = "another folder in this batch has the same name"
        seen.add(folder.name)
    ready = [folder for folder in folders if not folder.problem]
    # The limit is checked once, for the whole batch, before anything is created.
    if ready:
        capacity = installation.host_action("definition.capacity", {})
        limit, active = capacity.get("ceiling"), capacity.get("activeCount", 0)
        if limit is None:
            raise Stop("This server's agent limit has not been set yet. Set it in Settings → Advanced → Models and keys in the console, then run this again. Nothing was imported.")
        needed = active + len(ready)
        if needed > limit:
            raise Stop(f"This server's agent limit is {limit} and it already has {active}. To import {len(ready)} more, "
                       f"raise the agent limit to {needed} in Settings → Advanced → Models and keys in the console, then run this again. Nothing was imported.")
    say(f"Found {len(folders)} agent folder{'s' if len(folders) != 1 else ''} in {options.directory}.")
    for folder in ready:
        say(f"  will create  {folder.name}  ({folder.role or 'no role'}, model {folder.model or 'none'})")
    for folder in folders:
        if folder.problem:
            say(f"  will skip    {folder.name}: {folder.problem}")
    if not ready:
        raise Stop("There is nothing to import. Nothing was changed.")
    if not options.yes:
        say("Each agent gets a fresh key. Door tokens are not read from these folders; add them with your secrets bundle.")
        answer = ask(f"Create {len(ready)} agent{'s' if len(ready) != 1 else ''} now? [y/N] ")
        if answer.lower() not in ("y", "yes"):
            say("Nothing was imported.")
            return 0
    created: list[str] = []
    refused: list[tuple[str, str]] = [(folder.name, folder.problem) for folder in folders if folder.problem]
    for folder in ready:
        say(f"Importing {folder.name}.")
        try:
            installation.host_action("definition.import", folder.payload, RECONCILE_TIMEOUT_SECONDS)
            created.append(folder.name)
        except KeeperRefused as error:
            refused.append((folder.name, str(error).removeprefix("keeper: ")))
        except (KeeperUnclear, subprocess.TimeoutExpired):
            refused.append((folder.name, "the keeper could not confirm it in time; check the console before importing it again"))
    say("")
    for name in created:
        say(f"  created  {name}")
    for name, reason in refused:
        say(f"  refused  {name}: {reason}")
    if created:
        say("Next: open the console, adopt each new agent on its Access tab, then start it with:")
        say("  sudo lares agent start <name>")
    return 0 if not refused else EX_REFUSED


PROVIDER_KEY_BYTES = 4096


def read_provider_key(source: str) -> str:
    """The key the owner gives: one line, printable characters only, from a private file or from standard input ("-")."""
    try:
        if source == "-":
            data = sys.stdin.buffer.read(PROVIDER_KEY_BYTES + 3)
        else:
            handle = os.fdopen(os.open(source, os.O_RDONLY | os.O_NOFOLLOW), "rb")
            with handle:
                info = os.fstat(handle.fileno())
                if not stat.S_ISREG(info.st_mode):
                    raise Stop(f"{source} is not a plain file. Nothing was changed.")
                if info.st_mode & 0o077:
                    raise Stop(f"{source} can be read by other users on this server. Run: chmod 600 {source}  and then this again. Nothing was changed.")
                data = handle.read(PROVIDER_KEY_BYTES + 3)
    except OSError:
        raise Stop(f"The key could not be read from {source}. Nothing was changed.") from None
    for ending in (b"\r\n", b"\n"):
        if data.endswith(ending):
            data = data[: -len(ending)]
            break
    if not 1 <= len(data) <= PROVIDER_KEY_BYTES or re.fullmatch(rb"[\x21-\x7e]+", data) is None:
        raise Stop("That is not a usable key. It must be one line, up to 4096 characters, with no spaces or other invisible characters. Nothing was changed.")
    return data.decode("ascii")


def agent_provider_key(installation: Installation, options: argparse.Namespace) -> int:
    """Give one agent its own provider key, or take it back. Owner only by construction: it needs root on the host."""
    if options.action == "set":
        if not options.key_file:
            raise Stop("Say where the key is: --key-file <path> (a private file, or - to pipe it in). Nothing was changed.")
        key = read_provider_key(options.key_file)
        installation.host_action("provider-key.set", {"name": options.name, "key": key}, 30)
        key = ""
        say(f"{options.name} now pays for its model calls with its own key. Calls already under way finish with the old key; every new call uses this one.")
        say("Your spending limits still apply, whichever key pays. The same key is used for this agent's own scheduled work and tools, never for search embeddings.")
        return 0
    if options.key_file:
        raise Stop("Removing a key does not take a key file. Nothing was changed.")
    result = installation.host_action("provider-key.remove", {"name": options.name}, 30) or {}
    if result.get("removed"):
        say(f"{options.name} is back on the installation's key. The old key file is deleted in a moment.")
        say("Revoke the key at your model provider as well: removing it here does not cancel it there.")
    else:
        say(f"{options.name} had no key of its own. Nothing was changed.")
    return 0


def installation_provider_key(installation: Installation, options: argparse.Namespace) -> int:
    """Replace the installation's own provider key, then restart the gateway: the only service that reads it,
    once, when it starts (images/gateway-runtime/start.sh). Owner only by construction: it needs root on the host."""
    if not options.key_file:
        raise Stop("Say where the key is: --key-file <path> (a private file, or - to pipe it in). Nothing was changed.")
    target = installation.at(INSTALLATION_PROVIDER_KEY_FILE)
    try:
        info = os.lstat(target)
    except OSError:
        raise Stop(f"There is no provider key file at {target} to replace. Is this a finished installation? Nothing was changed.") from None
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise Stop(f"{target} is not a plain file. Nothing was changed.")
    key = read_provider_key(options.key_file)
    # Always the installer's own shape, root:<the old file's group> 0440, never a looser mode an old file had.
    write_atomic(target, (key + "\n").encode("ascii"), PROVIDER_KEY_MODE, ROOT_UID, info.st_gid)
    key = ""
    say("The installation's provider key is replaced. Its value is not printed, here or anywhere else.")
    say("Restarting the model gateway, the only service that reads this key. A model call under way at this "
        "moment is cut off. Nothing else is restarted.")
    restart = "docker compose -f /opt/lares/compose.yaml restart lares-gateway"
    try:
        restarted = installation.stack_compose("restart", "lares-gateway")
        if restarted.returncode != 0:
            print(restarted.stderr.strip(), file=sys.stderr)
            raise Stop("The new key is saved, but the model gateway could not be restarted (docker's own message is above), "
                       f"so it does not use the new key yet. Run: {restart}")
        try:
            watch_gateway(installation)
        except Stop:
            raise Stop("The new key is saved, but the model gateway did not stay up after its restart. See why with: "
                       "docker compose -f /opt/lares/compose.yaml logs --tail 100 lares-gateway. "
                       f"Once that is fixed, run: {restart}") from None
    except subprocess.TimeoutExpired:
        raise Stop("The new key is saved, but restarting the model gateway, or checking it afterwards, took too long and was stopped, so it is not "
                   f"known whether the gateway uses the new key. Run: {restart}") from None
    say("The model gateway is running again and uses the new key. To check that your model provider accepts it, "
        "run: sudo lares doctor --test-model")
    return 0


def read_workflow_step(installation: Installation) -> dict[str, Any] | None:
    """The note update.sh leaves when it stops the agents, or None when there is none. A note that
    cannot be read stops this command: it must never be taken for "nothing to do"."""
    path = installation.at(WORKFLOW_STEP_FILE)
    unreadable = Stop(f"The note the last update left about the agent stores ({path}) cannot be read, so no agent was started. "
                      "Run the same update again; it checks every store before it does anything.")
    if path.is_symlink():
        raise unreadable
    try:
        note = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    except (OSError, ValueError):
        raise unreadable from None
    if (not isinstance(note, dict) or note.get("version") != 1 or not isinstance(note.get("release"), str)
            or note.get("phase") not in ("stopping", "migrating", "migrated") or not isinstance(note.get("agents"), list)
            or any(not isinstance(name, str) or not re.fullmatch(r"[a-z][a-z0-9-]{1,30}", name) for name in note["agents"])):
        raise unreadable
    return note


def start_agents_stopped_by_update(installation: Installation, note: dict[str, Any]) -> int:
    """Start each agent the update stopped, on this release, and cross it off the note once it runs.
    The keeper also starts stopped agents by itself when it comes up, so one that is already running is
    simply crossed off. An agent that does not come up is named and stays on the note. Returns how many
    were left."""
    path = installation.at(WORKFLOW_STEP_FILE)
    listed = {entry.get("name"): entry for entry in installation.host_action("definition.list", {}) if isinstance(entry.get("name"), str)}
    left = 0
    for name in list(note["agents"]):
        entry = listed.get(name)
        if not entry or entry.get("status") != "valid" or not entry.get("hash"):
            say(f"{name} was stopped by the update and the keeper does not list it as ready to run, so it was not started. "
                f"Start it with: sudo lares agent start {name}")
            left += 1
            continue
        try:
            running = (installation.host_action("definition.get", {"name": name}).get("runtime") or {}).get("running")
            if running is False:
                say(f"Starting {name} again on this release. This can take a minute.")
                result = installation.host_action("definition.reconcile", {"name": name, "hash": entry["hash"]}, RECONCILE_TIMEOUT_SECONDS) or {}
                if result.get("running") is not True or result.get("healthy") is not True:
                    say(f"{name} did not start on this release: {result.get('reason') or 'it did not report healthy in time'}. "
                        f"Start it with: sudo lares agent start {name}")
                    left += 1
                    continue
                say(f"{name} is running again.")
            elif running is not True:
                say(f"The keeper cannot tell whether {name} is running, so it was not started. Start it with: sudo lares agent start {name}")
                left += 1
                continue
        except KeeperRefused as error:
            say(f"{name} did not start on this release: the keeper refused ({error}). Start it with: sudo lares agent start {name}")
            left += 1
            continue
        except (KeeperUnclear, subprocess.TimeoutExpired):
            say(f"{name}: the keeper could not confirm the start in time. Check it with: sudo lares agent start {name}")
            left += 1
            continue
        # Crossed off one at a time, so an interruption never starts an agent twice or forgets one.
        note["agents"] = [other for other in note["agents"] if other != name]
        if note["agents"]:
            write_atomic(path, (json.dumps(note, sort_keys=True) + "\n").encode(), 0o600)
        else:
            path.unlink()
    return left


def agent_refresh(installation: Installation, options: argparse.Namespace) -> int:
    """After an update: restart each running agent onto the software this release names. An agent with
    changes waiting, or one the keeper cannot read, is left alone and named. Agents the update itself
    stopped (to upgrade their stores) are started first, and only once every store was verified."""
    note = read_workflow_step(installation)
    if note is not None and note["phase"] != "migrated":
        raise Stop(f"The update to {note['release']} stopped before every agent store was upgraded and verified, so no agent was "
                   "started: an agent must never start on a half-upgraded store. Run the same update again; it continues from "
                   "where it stopped.")
    wait_for_keeper(installation)
    left = 0
    recovery_waiting = False
    if note is not None:
        if note["agents"]:
            left += start_agents_stopped_by_update(installation, note)
        else:
            installation.at(WORKFLOW_STEP_FILE).unlink()
    for entry in installation.host_action("definition.list", {}):
        name = entry.get("name")
        if not isinstance(name, str):
            continue
        if entry.get("status") == "retired":
            continue
        if entry.get("status") != "valid":
            say(f"{name} was not moved to this release: its definition is {entry.get('status') or 'not readable'}, so the keeper cannot "
                f"restart it. Fix it in the console or in its definition files, then run: sudo lares agent refresh")
            left += 1
            continue
        try:
            result = installation.host_action("definition.refresh-image", {"name": name}, RECONCILE_TIMEOUT_SECONDS) or {}
        except KeeperRefused as error:
            if str(error).startswith(KEEPER_BUSY_NOT_STARTED):
                say(f"{name} was stopped to move it onto this release and was not started again: the spending-key store was busy. "
                    f"Start it with: sudo lares agent start {name}")
            else:
                say(f"{name} stays on the previous software: the keeper refused ({error}).")
                recovery_waiting = recovery_waiting or "Credential recovery required" in str(error)
            left += 1
            continue
        except KeeperReportedError:
            say(f"{name} stays on the previous software: the keeper reported an error. Check it with: sudo lares agent start {name}")
            left += 1
            continue
        except (KeeperUnclear, subprocess.TimeoutExpired):
            say(f"{name}: the keeper could not confirm the restart in time. Check it with: sudo lares agent start {name}")
            left += 1
            continue
        if result.get("moved"):
            if result.get("running") is True:
                say(f"{name} restarted on this release.")
                for left_out in result.get("leftOut") or []:
                    say(f"{name}: the outside connection {left_out.get('connection')} was left out, {left_out.get('reason')}. "
                        "Finish connecting it in the console and it joins the next refresh.")
            else:
                say(f"{name} did not come back up: {result.get('reason') or 'it did not report healthy in time'}. "
                    f"Start it with: sudo lares agent start {name}")
                left += 1
        elif result.get("state") == "current":
            say(f"{name}: {result.get('reason')}.")
        elif result.get("state") == "stopped":
            say(f"{name} is stopped, so it is not on this release: {result.get('reason') or 'it is not running'}. "
                f"Start it with: sudo lares agent start {name}")
            left += 1
        else:
            say(f"{name} stays on the previous software: {result.get('reason') or 'the keeper did not say why'}.")
            left += 1
    if recovery_waiting:
        say("A Notion key change is waiting to be finished. Run sudo lares notion recover, then sudo lares agent refresh.")
    if left:
        say("Not every agent runs this release yet. Once each one named above is fixed, finish with: sudo lares agent refresh")
    return 0 if left == 0 else EX_REFUSED


FREEZE_WORDS = {"restore": "a restore froze it before replacing the database",
                "continuity": "the database and the ledger disagreed",
                "uncertain": "an interrupted step could not be settled"}


def recovery_report(installation: Installation, mode: str) -> tuple[dict[str, Any], bool]:
    """What the proof found, read back from the keeper image. True when every money record matched."""
    try:
        report = json.loads(installation.run_keeper_cli("recover", mode))
    except KeeperRefused as error:
        # A failed proof exits non-zero but still prints its report.
        try:
            report = json.loads(error.stdout)
        except (json.JSONDecodeError, TypeError):
            report = None
        if report is None:
            raise Stop("The ledger could not be opened: its files are missing, damaged or owned by another process. "
                       "Nothing was changed. Do not edit its files; see docs/budget-financial-journal.md.") from None
    except (subprocess.TimeoutExpired, json.JSONDecodeError):
        if mode == "--apply":
            raise Stop("The recovery did not finish, so whether it wrote anything is not known. Run this command again: "
                       "it checks what happened first.") from None
        raise Stop("The check did not finish. Nothing was changed. Run this command again.") from None
    say(f"Spending is {'frozen' if report['frozen'] else 'not frozen'}.")
    for reason in report.get("freezeReasons", []):
        say(f"  Why: {FREEZE_WORDS.get(reason, reason)}.")
    if report.get("interrupted"):
        say(f"  One step was interrupted: {report['interrupted']}.")
    if report.get("tornLine"):
        say("  A power cut tore the last ledger line. It was never confirmed; a copy is kept beside the ledger.")
    held = report.get("held")
    if held:
        say(f"  {held['attempts']} calls have no final cost, holding ${held['amount']}. This command leaves them counted.")
    if report.get("publicationUnfinished"):
        say("  A member removal, erasure or key step stopped after its money step, so the key store's half may not have run. "
            "Recovering settles the money only. That key needs checking by hand; no command finishes it yet.")
    if report.get("keyStore") == "uncertain":
        say("  The key store stopped itself. Recovering checks its files and lets the keeper open it, keeping every key as it is.")
    result = report.get("result")
    if result == "could-not-apply":
        raise Stop("The money records matched, but the recovery could not be finished: the ledger could not be written, or the "
                   "key store's files did not verify. Run this command again. If it repeats, do not edit those files.")
    if result == "database-silent":
        raise Stop("The database did not answer, so nothing could be proved and nothing was changed. Run this command again once it is up.")
    if result == "different":
        say("The money records do not match the ledger, so this command will not clear anything:")
        difference = report.get("difference") or {}
        if difference.get("database"):
            say("  This is a different database from the one the ledger belongs to. A restore does this.")
        for table in difference.get("tables", []):
            if table["changed"] or table["expected"] != table["found"]:
                say(f"  {table['table']}: the ledger expects {table['expected']}, the database has {table['found']}, {table['changed']} differ.")
        say("If this followed a restore from an older backup, money spent since that backup is missing from the database. "
            "There is no command for that yet. Spending stays off; everything else keeps working.")
    return report, result != "different"


def budget_recover(installation: Installation, options: argparse.Namespace) -> int:
    if not os.path.lexists(installation.at(FINANCIAL_DIRECTORY)):
        say("Spending has not been set up, so there is nothing to recover.")
        return 0
    report, provable = recovery_report(installation, "--check")
    if options.check or not provable:
        if options.check and provable and report["frozen"]:
            say("The money records match. `sudo lares budget recover` would clear this.")
        return 0 if provable else EX_REFUSED
    if not report["frozen"] and not report.get("interrupted") and report.get("keyStore") != "uncertain":
        say("Nothing to recover.")
        return 0
    if ask("The money records match. This stops the keeper for a moment, adds lines to the ledger, changes no money "
           "record, then starts the keeper. Type recover to go on: ") != "recover":
        say("Nothing was changed.")
        return 0
    stopped = installation.keeper_compose("stop", "lares-keeper")
    if stopped.returncode != 0:
        raise Stop(f"The keeper could not be stopped: {stopped.stderr.strip()} Nothing was changed.")
    try:
        final, provable = recovery_report(installation, "--apply")
    finally:
        restarted = installation.keeper_compose("up", "-d", "lares-keeper")
        if restarted.returncode != 0:
            say(f"The keeper could not be restarted: {restarted.stderr.strip()} Start it with: docker compose up -d lares-keeper")
    if restarted.returncode != 0:
        raise Stop("The keeper is stopped. Start it, then run `lares doctor`.")
    if not provable or not final.get("applied"):
        raise Stop("The second check did not pass, so nothing was cleared.")
    wait_for_keeper(installation)
    say("Recovered. Spending is open again.")
    return 0


NOTION_SLOT = "notion:shared"
# Starting each agent again waits for it to answer its health check; leave room for several.
NOTION_RECOVER_TIMEOUT_SECONDS = 300
KEEPER_LOG_HINT = ("env -u COMPOSE_FILE docker compose --env-file /etc/lares/keeper.env logs --tail 100 lares-keeper "
                   "(the line that starts with 'keeper:' and names the Notion key says why)")


def names_of(entries: Any, wanted: str | None = None) -> list[str]:
    """Agent names from the keeper's status lists, optionally only those in one state."""
    if not isinstance(entries, list):
        return []
    return [str(entry["name"]) for entry in entries
            if isinstance(entry, dict) and isinstance(entry.get("name"), str) and (wanted is None or entry.get("state") == wanted)]


def granted_names(grants: Any) -> list[str]:
    if not isinstance(grants, list):
        return []
    return [str(grant["agent"]) for grant in grants if isinstance(grant, dict) and isinstance(grant.get("agent"), str)]


def notion_recover(installation: Installation, options: argparse.Namespace) -> int:
    """Send credential.recover with the journal version the keeper just reported, once, and say what came back."""
    status = installation.host_action("credential.status", {"slot": NOTION_SLOT})
    if not isinstance(status, dict):
        raise KeeperUnclear("The keeper's answer about the Notion key could not be read.")
    if status.get("state") != "recovery-required":
        say(f"Nothing to recover: no change to the Notion key is waiting half-way (the keeper reports: {status.get('state')}). Nothing was changed.")
        return 0
    version = status.get("revision")
    if not isinstance(version, int) or isinstance(version, bool):
        raise Stop("The keeper did not report which version of the Notion key record it holds, so nothing was sent. Nothing was changed.")
    involved = names_of(status.get("consumers"))
    say("A change to the Notion key stopped half-way. Putting the key back as it was before that change"
        + (f", and starting again: {', '.join(involved)}." if involved else "."))
    try:
        result = installation.host_action("credential.recover", {"slot": NOTION_SLOT, "expectedRevision": version},
                                          timeout=NOTION_RECOVER_TIMEOUT_SECONDS)
    except KeeperRefused as error:
        raise Stop(f"The keeper refused the recovery: {error} Nothing was changed. See: {KEEPER_LOG_HINT}") from None
    except KeeperUnclear as error:
        raise Stop(f"The recovery did not finish: {error} Some agents may still be stopped. See: {KEEPER_LOG_HINT}. "
                   "Fix what it names, then run sudo lares notion recover again.") from None
    if not isinstance(result, dict) or result.get("state") not in ("applied", "disconnected"):
        state = result.get("state") if isinstance(result, dict) else None
        raise Stop(f"The keeper answered, but the Notion key is not settled (it reports: {state}). See: {KEEPER_LOG_HINT}.")
    if result["state"] == "disconnected":
        say("Restored: Notion is not connected, as before the change.")
    else:
        granted = granted_names(result.get("grants"))
        say("Restored: the Notion key is the one in use before the change. "
            + (f"Agents switched on for Notion: {', '.join(granted)}." if granted else "No agent is switched on for Notion."))
    started = names_of(result.get("rollback"), "complete") or names_of(result.get("activation"), "complete")
    say(f"Started again: {', '.join(started)}." if started else "No agent needed starting again.")
    say("To switch an agent on for Notion again, use the Notion page under Integrations in the console.")
    return 0


def hold_beside_update(prefix: str) -> int | None:
    """Every command here can start, restart or recreate the keeper or an agent. An update holds the
    maintenance run lock for its whole length while it stops them and upgrades their stores, so each
    command holds that lock shared until it ends (maintenance-custody.py, hold_beside_update): it is
    refused while an update runs, and no update can begin until it has finished. The descriptor is
    not passed to the programs this file starts."""
    spec = importlib.util.spec_from_file_location("lares_maintenance_custody", Path(__file__).resolve().with_name("maintenance-custody.py"))
    if spec is None or spec.loader is None:
        raise Stop("The maintenance program beside this command is missing, so whether an update is running cannot be "
                   "checked. Nothing was started. Run get-lares.sh again for this release.")
    custody = importlib.util.module_from_spec(spec)
    try:
        spec.loader.exec_module(custody)
    except OSError:
        raise Stop("The maintenance program beside this command is missing, so whether an update is running cannot be "
                   "checked. Nothing was started. Run get-lares.sh again for this release.") from None
    try:
        return custody.hold_beside_update(Path(os.path.normpath(prefix)), ROOT_UID)
    except custody.UpdateRunning as error:
        raise Stop(str(error)) from None
    except (OSError, ValueError) as error:
        raise Stop(f"I cannot tell whether an update is running ({error}), so nothing was started or changed. The folder "
                   "var/lib/lares-maintenance/custody must belong to root with mode 0700, the folders above it must "
                   "not be writable by anyone else, the lock file operation.lock inside it must belong to root with "
                   "mode 0600, and none of them may be a link; fix that, then run this again.") from None


def move_pending_policy(prefix: str) -> None:
    """An update started by an older release's `lares` program never moves the database access rules: it
    ends by running this command's agent-refresh, which is this release's code. So agent-refresh finishes
    the move first, the same custody step the current `lares update` runs, and only when it is owed. It
    runs before this command takes its shared hold, because the move needs the run lock alone."""
    # A server with no maintenance folder has no access rules under maintenance custody, so nothing is owed
    # (hold_beside_update treats it the same way).
    if not os.path.lexists(os.path.join(prefix, "var/lib/lares-maintenance/custody")):
        return
    custody = str(Path(__file__).resolve().with_name("maintenance-custody.py"))
    owner = ["--test-owner"] if os.environ.get("LARES_MAINTENANCE_TESTING") == "1" and os.geteuid() != 0 else []
    try:
        probe = subprocess.run(["python3", custody, "policy-pending", prefix, *owner], capture_output=True, text=True, check=False)
    except OSError as error:
        raise Stop(f"Whether the database access rules need moving could not be checked ({error}). No agent was restarted. "
                   "Run the same update again.") from None
    if probe.returncode != 0:
        raise Stop("Whether the database access rules need moving could not be checked (the maintenance program refused: "
                   f"{probe.stderr.strip() or 'no reason given'}). No agent was restarted. Run the same update again.")
    pending = probe.stdout.strip()
    if pending != "pending":
        return
    say("The database access rules are still on the previous version; moving them to this release's.")
    code = subprocess.run(["python3", custody, "run-normal", prefix, "move-policy", *owner, "--", prefix, *owner], check=False).returncode
    if code != 0:
        raise Stop(f"The database access rules could not be moved to this release's version (exit {code}), so sudo lares db may be "
                   "refused. No agent was restarted. Run the same update again to finish.")


def parse_arguments(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(prog="lares", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--prefix", required=True)
    parser.add_argument("--image", required=True)
    parser.add_argument("--release", required=True)
    commands = parser.add_subparsers(dest="command", required=True)
    setup = commands.add_parser("setup")
    setup.add_argument("--installation-limit")
    setup.add_argument("--person-limit")
    setup.add_argument("--prices", help="input,output,cacheRead,cacheWrite in US dollars per million tokens")
    setup.add_argument("--yes", action="store_true", help="do not ask for confirmation")
    replace = commands.add_parser("replace-keys", help="move every spending key onto the model set the reviewed policy names")
    replace.add_argument("--yes", action="store_true", help="do not ask for confirmation")
    models = commands.add_parser("models-set", help="move the writer, utility or gate job to another model, from any vendor that has a key")
    for purpose in PURPOSES:
        models.add_argument(f"--{purpose}-model", help=f"<provider>/<model> for the {purpose} job")
        models.add_argument(f"--{purpose}-prices", help=f"input,output,cacheRead,cacheWrite in US dollars per million tokens, for a {purpose} model that is not in the price table")
        models.add_argument(f"--{purpose}-not-counted", action="store_true",
                            help=f"do not count or limit the {purpose} job's spending at all (asks you to confirm; no price needed)")
    models.add_argument("--confirm-not-counted", action="store_true", help="confirm a Not counted choice without being asked; --yes alone does not")
    models.add_argument("--yes", action="store_true", help="do not ask for confirmation, and use the table's prices")
    recover = commands.add_parser("recover")
    recover.add_argument("--check", action="store_true", help="report only; changes nothing")
    start = commands.add_parser("agent-start")
    start.add_argument("name")
    start.add_argument("--member", help="the person's sign-in email or member id; the owner when left out")
    start.add_argument("--yes", action="store_true", help="use the suggested prices for model names not priced yet, without asking")
    import_ = commands.add_parser("agent-import")
    import_.add_argument("directory", help="one agent folder, or a folder of agent folders")
    import_.add_argument("--yes", action="store_true", help="do not ask for confirmation")
    provider_key = commands.add_parser("agent-provider-key")
    provider_key.add_argument("action", choices=("set", "remove"))
    provider_key.add_argument("name")
    provider_key.add_argument("--key-file", help="a private file holding the key; - reads it from standard input")
    commands.add_parser("agent-refresh", help="restart running agents onto this release's software (lares update runs this)")
    commands.add_parser("notion-recover", help="finish a change to the Notion key that stopped half-way")
    installation_key = commands.add_parser("provider-key-set")
    installation_key.add_argument("--key-file", help="a private file holding the key; - reads it from standard input")
    return parser.parse_args(argv)


def main(argv: list[str]) -> int:
    try:
        options = parse_arguments(argv)
    except SystemExit as error:
        return EX_USAGE if error.code else 0
    if os.geteuid() != ROOT_UID:
        print("lares: this needs to run as root.", file=sys.stderr)
        return EX_NOTROOT
    installation = Installation(options.prefix, options.image, options.release)
    try:
        if options.command == "agent-refresh":
            move_pending_policy(options.prefix)
        beside_update = hold_beside_update(options.prefix)
        try:
            lock = installation.lock()
        except BaseException:
            if beside_update is not None:
                os.close(beside_update)
            raise
        try:
            if options.command == "recover":
                return budget_recover(installation, options)
            if options.command == "replace-keys":
                return replace_keys(installation, options)
            if options.command == "models-set":
                return models_set(installation, options)
            if options.command == "agent-refresh":
                return agent_refresh(installation, options)
            if options.command == "notion-recover":
                return notion_recover(installation, options)
            if options.command == "agent-import":
                return agent_import(installation, options)
            if options.command == "agent-provider-key":
                return agent_provider_key(installation, options)
            if options.command == "provider-key-set":
                return installation_provider_key(installation, options)
            return budget_setup(installation, options) if options.command == "setup" else agent_start(installation, options)
        finally:
            os.close(lock)
            if beside_update is not None:
                os.close(beside_update)
    except Stop as error:
        print(f"lares: {error}", file=sys.stderr)
    except KeeperRefused as error:
        print(f"lares: the keeper refused this step: {error} Run this command again once that is fixed.", file=sys.stderr)
    except KeeperUnclear as error:
        print(f"lares: {error} This step's outcome is not known. Run this command again: it checks what happened before "
              "doing anything, and it will say so if it cannot continue.", file=sys.stderr)
    except subprocess.TimeoutExpired:
        print("lares: a step took too long and was stopped. Run this command again: it continues from what is on record.", file=sys.stderr)
    except KeyboardInterrupt:
        print("lares: interrupted. Run this command again to continue. It will say so if it cannot.", file=sys.stderr)
    return EX_REFUSED


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
