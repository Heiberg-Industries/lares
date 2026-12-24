"""Step order, interruption and refusal checks for `lares budget setup` and `lares agent start`.

Docker is a stub on PATH and the keeper is a small socket server, so these prove what the commands
ask for and in what order. They do not prove that a real server accepts it.
"""

from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import os
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock
from pathlib import Path

SCRIPT = Path(__file__).parents[1] / "ops" / "budget-commands.py"
spec = importlib.util.spec_from_file_location("budget_commands", SCRIPT)
budget = importlib.util.module_from_spec(spec)
assert spec and spec.loader
sys.modules["budget_commands"] = budget
spec.loader.exec_module(budget)
# The access-rules move needs a real maintenance setup and root; these tests have neither, so they run
# without it. The tests of the move itself put the real one back.
REAL_MOVE_PENDING_POLICY = budget.move_pending_policy
budget.move_pending_policy = lambda prefix: None

IMAGE = "example.invalid/keeper@sha256:" + "a" * 64
OWNER = "stable-owner"
INCARNATION = "11111111-1111-4111-8111-111111111111"

FAKE_DOCKER = r"""#!/usr/bin/env python3
import json, os, pathlib, sys
args = sys.argv[1:]
prefix = pathlib.Path(os.environ["FAKE_PREFIX"])
with open(os.environ["FAKE_LOG"], "a") as log:
    log.write(json.dumps(args) + "\n")
fail = os.environ.get("FAKE_FAIL", "")
text = " ".join(args)
if fail and fail in text:
    print("refused by the stub", file=sys.stderr)
    sys.exit(1)
if "render-native-policy.ts" in text:
    request = json.load(sys.stdin)
    with open(prefix / "policy-requests.log", "a") as requests_log:
        requests_log.write(json.dumps(request) + "\n")
    (prefix / "last-policy-request.json").write_text(json.dumps(request))
    stem = request["alias"][:-len("-brain")]
    served = [(stem + "-brain", request["providerModel"], request["prices"])]
    for purpose in ("writer", "utility", "gate"):
        own = request.get("purposeModels", {}).get(purpose)
        if own and own != request["providerModel"] and stem + "-" + purpose in request.get("notCounted", []):
            if stem + "-" + purpose in request.get("aliasPrices", {}):
                print("prices and not counted", file=sys.stderr)
                sys.exit(1)
            served.append((stem + "-" + purpose, own, {"input": "0", "output": "0", "cacheRead": "0", "cacheWrite": "0"}))
        elif own and own != request["providerModel"]:
            if stem + "-" + purpose not in request.get("aliasPrices", {}):
                print("needs its prices", file=sys.stderr)
                sys.exit(1)
            served.append((stem + "-" + purpose, own, request["aliasPrices"][stem + "-" + purpose]))
        else:
            served.append((stem + "-" + purpose, request["providerModel"], request["prices"]))
    if request.get("embedding"):
        if stem + "-embed" not in request.get("aliasPrices", {}):
            print("needs an input price", file=sys.stderr)
            sys.exit(1)
        served.append((stem + "-embed", request["embedding"]["model"], request["aliasPrices"][stem + "-embed"]))
    brain_policy = {"key": {"models": [stem + "-brain"]}, "model": os.environ.get("FAKE_BRAIN_MODEL", request["providerModel"])}
    print(json.dumps({"policy": {"endpointHash": "e" * 64, "policies": [brain_policy] + [{"key": {"models": [alias]}, "model": model} for alias, model, _ in served[1:]]},
                      "maximumLiability": "1.0346", "model": request["providerModel"],
                      "pricedAliases": [{"alias": alias, "model": model, "prices": prices, **({"notCounted": True} if alias in request.get("notCounted", []) else {})}
                                        for alias, model, prices in served],
                      "installationLimit": request["installationLimit"], "personLimit": request["personLimit"], "prices": request["prices"]}))
elif "recover" in args:
    report = os.environ["FAKE_RECOVER_" + ("APPLY" if "--apply" in args else "CHECK")]
    print(report)
    sys.exit(1 if json.loads(report)["result"] == "different" else 0)
elif "prepare-fresh" in args:
    (prefix / "var/lib/lares/budget-financial").mkdir(parents=True)
    print("Fresh financial custody prepared.")
    print(json.dumps({"budgetFinancial": {"directory": "/var/lib/lares/budget-financial", "db": {"user": "lares_financial"}}}))
elif "prepare-native" in args:
    (prefix / "var/lib/lares/budget-native").mkdir(parents=True)
    print("Fresh native custody prepared.")
elif "render-gateway-authority-stage.ts" in text:
    (prefix / "stage-request.json").write_text(json.dumps(json.load(sys.stdin)))
    stage = pathlib.Path(args[-1])
    stage.mkdir(mode=0o700)
    (stage / "compose.yaml").write_text("services: {staged: true}\n")
    (stage / "keeper.json").write_text('{"staged": "must never be applied"}\n')
    (stage / "litellm-config.yaml").write_text("staged-config\n")
    (stage / "litellm-config.yaml.profile.json").write_text("{}\n")
    (stage / "keeper.env").write_text("".join(f"{name}=/staged/{name}\n" for name in [
        "LARES_GATEWAY_BUDGET_SERVICE_KEY_FILE", "LARES_NATIVE_POLICY_FILE",
        "LARES_GATEWAY_BUDGET_SERVICE_KEY_TARGET", "LARES_NATIVE_POLICY_TARGET"]) + "LARES_KEEPER_IMAGE=staged-must-not-apply\n")
    (stage / ".complete.json").write_text("{}\n")
elif args[:1] == ["compose"] and "ps" in args:
    print("gateway-container")
elif args[:1] == ["inspect"]:
    print(os.environ.get("FAKE_GATEWAY", "true 0"))
"""


class FakeKeeper:
    """Answers the host-only socket from a dictionary and records every request."""

    def __init__(self, path: Path) -> None:
        self.requests: list[dict] = []
        self.answers: dict[str, object] = {}
        self.server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        path.parent.mkdir(parents=True, exist_ok=True)
        self.server.bind(str(path))
        self.server.listen(16)
        self.thread = threading.Thread(target=self.serve, daemon=True)
        self.thread.start()

    def serve(self) -> None:
        while True:
            try:
                client, _ = self.server.accept()
            except OSError:
                return
            with client:
                data = b""
                while not data.endswith(b"\n"):
                    chunk = client.recv(65536)
                    if not chunk:
                        break
                    data += chunk
                request = json.loads(data)
                self.requests.append(request)
                answer = self.answers.get(request["action"], {"ok": True, "result": {}})
                if callable(answer):
                    answer = answer(request)
                client.sendall((json.dumps(answer) + "\n").encode())

    def actions(self) -> list[str]:
        return [request["action"] for request in self.requests]

    def close(self) -> None:
        self.server.close()


def ok(result: object) -> dict:
    return {"ok": True, "result": result}


def status(**overrides: object) -> dict:
    value = {
        "agent": {"status": "valid", "model": "lares-brain", "incarnation": INCARNATION, "state": "ready",
                  "pending": False, "pendingReason": None, "owned": True},
        "member": {"id": OWNER, "active": True, "verified": True, "limit": "15", "canUse": True},
        "installation": {"state": "closed"}, "account": None, "binding": None, "bindings": [], "owner": False,
    }
    value.update(overrides)
    return value


class BudgetCommandTests(unittest.TestCase):
    def setUp(self) -> None:
        # Short on purpose: a Unix socket path has a small length limit. The real path, because the
        # maintenance check walks the prefix without following links (/tmp is one on macOS).
        self.temporary = tempfile.TemporaryDirectory(prefix="lb-", dir=os.path.realpath("/tmp"))
        self.prefix = Path(self.temporary.name)
        budget.ROOT_UID = os.geteuid()
        budget.ROOT_GID = os.getegid()
        budget.GATEWAY_WATCH_SECONDS = 0
        budget.KEEPER_START_SECONDS = 1
        etc = self.prefix / "etc/lares"
        (etc / "secrets").mkdir(parents=True)
        (etc / "operator").mkdir()
        (self.prefix / "opt/lares").mkdir(parents=True)
        (self.prefix / "srv/lares/agents").mkdir(parents=True)
        self.agent_keys = self.prefix / "srv/lares/secrets/gateway-provider-keys"
        self.agent_keys.mkdir(parents=True, mode=0o700)
        (self.prefix / "var/lib/lares-maintenance").mkdir(parents=True)
        (self.prefix / "var/lib/lares").mkdir(parents=True)
        (etc / "installation.env").write_text("LARES_MODEL=anthropic/claude-opus-5\nLARES_MODEL_ALIAS=lares-brain\nGATEWAY_URL=http://lares-gateway:4000\n")
        (etc / "console-oauth.env").write_text('CONSOLE_BOOTSTRAP_IDENTITY={"ownerId":"stable-owner"}\n')
        main_key = etc / "secrets/model-provider-key"
        main_key.write_text("sk-main-installed-key\n")
        main_key.chmod(0o440)
        operator = etc / "operator/database-password"
        operator.write_text("operator-secret\n")
        operator.chmod(0o600)
        self.keeper_json = etc / "keeper.json"
        self.original = {"project": "lares", "db": {"database": "lares_state"}, "lifecycle": {"network": "lares-network", "subnet": "172.30.0.0/24"},
                         "outsideCustody": {"keep": True}, "credentials": {"administrator": "owner@example.test"}}
        self.keeper_json.write_text(json.dumps(self.original))
        self.keeper_json.chmod(0o600)
        self.env_file = etc / "keeper.env"
        self.env_text = "".join([
            "LARES_KEEPER_IMAGE=installed-image\n", "LARES_NETWORK=lares-network\n", "LARES_PROXY_ADDRESS=172.30.0.254\n",
            "LARES_MAINTENANCE_ADMISSION_DIR=/var/lib/lares-maintenance/admission\n", "LARES_MAINTENANCE_INSTALLATION_ID=id\n", "LARES_MAINTENANCE_EPOCH=1\n",
            "LARES_GATEWAY_BUDGET_SERVICE_KEY_FILE=/dev/null\n", "LARES_NATIVE_POLICY_FILE=/dev/null\n",
            "LARES_GATEWAY_BUDGET_SERVICE_KEY_TARGET=/run/secrets/gateway-budget-unused-key\n", "LARES_NATIVE_POLICY_TARGET=/etc/lares/native-policy-unused.json\n",
            'LARES_VAULT_WORKING_ROOT="/srv/vault"\n', 'COMPOSE_FILE="/opt/lares/compose.lares-keeper.yaml"\n',
        ])
        self.env_file.write_text(self.env_text)
        (self.prefix / "opt/lares/compose.yaml").write_text("services: {installed: true}\n")
        self.release = self.prefix / "release.json"
        self.release.write_text("{}")
        bin_dir = self.prefix / "bin"
        bin_dir.mkdir()
        docker = bin_dir / "docker"
        docker.write_text(FAKE_DOCKER)
        docker.chmod(0o755)
        self.log = self.prefix / "docker.log"
        self.saved_environment = dict(os.environ)
        os.environ.update(PATH=f"{bin_dir}:{os.environ['PATH']}", FAKE_PREFIX=str(self.prefix), FAKE_LOG=str(self.log))
        self.keeper = FakeKeeper(self.prefix / "run/lares-host/keeper.sock")

    def tearDown(self) -> None:
        self.keeper.close()
        os.environ.clear()
        os.environ.update(self.saved_environment)
        self.temporary.cleanup()

    def run_command(self, *arguments: str) -> tuple[int, str]:
        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            code = budget.main(["--prefix", str(self.prefix), "--image", IMAGE, "--release", str(self.release), *arguments])
        return code, output.getvalue()

    def setup_answers(self) -> tuple[str, ...]:
        return ("setup", "--installation-limit", "100", "--person-limit", "15", "--yes")

    def docker_calls(self) -> list[list[str]]:
        return [json.loads(line) for line in self.log.read_text().splitlines()] if self.log.exists() else []

    def called(self, text: str) -> bool:
        return any(text in " ".join(call) for call in self.docker_calls())

    def mark_setup_done(self) -> None:
        (self.prefix / "etc/lares/budget-setup.json").write_text(json.dumps({
            "version": 1, "complete": True, "alias": "lares-brain", "installationLimit": "100", "personLimit": "15",
            "policy": {}, "stageDirectory": None, "bindings": {},
        }))

    # budget setup

    def last_request(self) -> dict:
        return json.loads((self.prefix / "last-policy-request.json").read_text())

    def test_setup_without_purpose_models_lists_every_alias_at_the_brains_prices_and_asks_for_nothing_more(self) -> None:
        code, output = self.run_command(*self.setup_answers())
        self.assertEqual(code, 0, output)
        self.assertNotIn("Not priced yet", output)
        self.assertNotIn("purposeModels", self.last_request())
        self.assertNotIn("aliasPrices", self.last_request())
        self.assertIn("lares-brain (anthropic/claude-opus-5): input $5, output $25, cache read $0.5, cache write $6.25", output)
        self.assertIn("lares-gate (anthropic/claude-opus-5): input $5", output)

    def test_setup_prices_a_purpose_model_of_its_own_from_the_table_and_lists_it(self) -> None:
        env = self.prefix / "etc/lares/installation.env"
        env.write_text(env.read_text() + "LARES_MODEL_WRITER=anthropic/claude-sonnet-4-6\nLARES_MODEL_GATE=anthropic/claude-haiku-4-5\n")
        code, output = self.run_command(*self.setup_answers())
        self.assertEqual(code, 0, output)
        sent = self.last_request()
        self.assertEqual(sent["purposeModels"], {"writer": "anthropic/claude-sonnet-4-6", "gate": "anthropic/claude-haiku-4-5"})
        self.assertEqual(sent["aliasPrices"], {"lares-writer": budget.SUGGESTED_PRICES["anthropic/claude-sonnet-4-6"],
                                               "lares-gate": budget.SUGGESTED_PRICES["anthropic/claude-haiku-4-5"]})
        self.assertNotIn("lares-utility", sent["aliasPrices"])
        self.assertNotIn("Not priced yet", output)
        self.assertIn("lares-writer (anthropic/claude-sonnet-4-6): input $3, output $15, cache read $0.3, cache write $3.75", output)
        self.assertIn("lares-utility (anthropic/claude-opus-5)", output)
        self.assertEqual(json.loads((self.prefix / "etc/lares/budget-setup.json").read_text())["aliasPrices"], sent["aliasPrices"])

    def test_setup_asks_for_the_prices_of_a_model_the_table_does_not_know(self) -> None:
        env = self.prefix / "etc/lares/installation.env"
        env.write_text(env.read_text() + "LARES_MODEL_UTILITY=anthropic/some-new-model\n")
        with mock.patch("builtins.input", side_effect=["1", "2", "0.1", "1.5"]):
            code, output = self.run_command(*self.setup_answers())
        self.assertEqual(code, 0, output)
        self.assertEqual(self.last_request()["aliasPrices"], {"lares-utility": {"input": "1", "output": "2", "cacheRead": "0.1", "cacheWrite": "1.5"}})
        self.assertIn("lares-utility runs anthropic/some-new-model", output)
        self.assertIn("Type this model's prices", output)

    def test_setup_without_a_terminal_stops_rather_than_guess_an_unknown_models_price(self) -> None:
        env = self.prefix / "etc/lares/installation.env"
        env.write_text(env.read_text() + "LARES_MODEL_UTILITY=anthropic/some-new-model\n")
        with mock.patch("builtins.input", side_effect=EOFError):
            code, output = self.run_command(*self.setup_answers())
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertFalse(self.called("prepare-fresh"))

    def test_setup_prices_the_embedding_model_on_input_alone_and_passes_it_on(self) -> None:
        env = self.prefix / "etc/lares/installation.env"
        env.write_text(env.read_text() + "LARES_EMBED_MODEL=mistral-embed\nLARES_EMBED_BASE_URL=https://embed.example.com/v1\nLARES_EMBED_MAX_INPUT_TOKENS=4096\n")
        code, output = self.run_command(*self.setup_answers())
        self.assertEqual(code, 0, output)
        sent = self.last_request()
        self.assertEqual(sent["embedding"], {"model": "mistral-embed", "baseUrl": "https://embed.example.com/v1", "maxInputTokens": "4096"})
        self.assertEqual(sent["aliasPrices"], {"lares-embed": {"input": "0.1"}})
        self.assertIn("lares-embed (mistral-embed): input $0.1", output)
        self.assertNotIn("Not priced yet", output)

    def test_every_table_entry_has_the_rates_its_kind_of_model_is_charged_on(self) -> None:
        for key, prices in budget.SUGGESTED_PRICES.items():
            if key.startswith(("anthropic/", "openai/")):
                self.assertEqual(set(prices), {"input", "output", "cacheRead", "cacheWrite"}, key)
            else:
                self.assertEqual(set(prices), {"input"}, key)
            if key.startswith("openai/"):
                self.assertEqual(prices["cacheWrite"], "0", key)

    def test_an_installation_on_models_the_table_no_longer_has_keeps_its_saved_prices_and_updates(self) -> None:
        removed = ("anthropic/claude-sonnet-4-5", "openai/gpt-5", "openai/gpt-5-mini", "openai/gpt-5-nano")
        for model in removed:
            self.assertNotIn(model, budget.SUGGESTED_PRICES)
        # Set up by an earlier release: the main model and two jobs on removed models, with the prices saved then.
        self.mark_models_ready()
        env = self.prefix / "etc/lares/installation.env"
        env.write_text(env.read_text().replace("LARES_MODEL=anthropic/claude-opus-5", "LARES_MODEL=anthropic/claude-sonnet-4-5")
                       + "LARES_MODEL_WRITER=openai/gpt-5\nLARES_MODEL_UTILITY=openai/gpt-5-mini\n")
        main = {"input": "3", "output": "15", "cacheRead": "0.3", "cacheWrite": "3.75"}
        saved = {"lares-writer": {"input": "1.25", "output": "10", "cacheRead": "0.125", "cacheWrite": "0"},
                 "lares-utility": {"input": "0.25", "output": "2", "cacheRead": "0.025", "cacheWrite": "0"}}
        path = self.prefix / "etc/lares/budget-setup.json"
        path.write_text(json.dumps({**self.saved_state(), "prices": main, "aliasPrices": saved}))
        before = path.read_bytes()
        # The update's last step, and budget setup run again, ask for no price and change none.
        self.keeper.answers["definition.list"] = ok([{"name": "first", "status": "valid", "hash": "a" * 64}])
        self.keeper.answers["definition.refresh-image"] = ok({"moved": True, "running": True, "healthy": True})
        with mock.patch("builtins.input", side_effect=AssertionError("no price should be asked")):
            for command in (("agent-refresh",), self.setup_answers()):
                code, output = self.run_command(*command)
                self.assertEqual(code, 0, output)
                self.assertEqual(path.read_bytes(), before)
            # Another job can still move, and everything on a removed model keeps its saved price.
            self.replacement_sequence(self.replacement(team="current"))
            self.save_vendor_key("openai")
            self.own_keys()
            code, output = self.run_command("models-set", "--yes", "--gate-model", "anthropic/claude-sonnet-5-6")
        self.assertEqual(code, 0, output)
        self.assertNotIn("not in the price table", output)
        self.assertEqual(self.last_request()["prices"], main)
        self.assertEqual(self.saved_state()["aliasPrices"], {**saved, "lares-gate": budget.SUGGESTED_PRICES["anthropic/claude-sonnet-5-6"]})

    def test_setup_does_not_guess_the_other_half_of_an_embedding_model(self) -> None:
        env = self.prefix / "etc/lares/installation.env"
        env.write_text(env.read_text() + "LARES_EMBED_MODEL=embed-model\n")
        code, output = self.run_command(*self.setup_answers())
        self.assertEqual(code, 0, output)
        self.assertNotIn("embedding", self.last_request())
        self.assertNotIn("aliasPrices", self.last_request())

    def test_setup_runs_the_sheet_in_order_and_applies_only_the_agreed_files(self) -> None:
        code, output = self.run_command(*self.setup_answers())
        self.assertEqual(code, 0, output)
        order = [text for call in self.docker_calls() for text in ("render-native-policy.ts", "prepare-fresh", "prepare-native",
                 "render-gateway-authority-stage.ts", "--force-recreate", "lares-gateway") if text in " ".join(call)]
        self.assertEqual(order[:5], ["render-native-policy.ts", "prepare-fresh", "prepare-native", "render-gateway-authority-stage.ts", "--force-recreate"])
        self.assertIn("lares-gateway", order[5:])
        stop = next(index for index, call in enumerate(self.docker_calls()) if "stop" in call)
        prepare = next(index for index, call in enumerate(self.docker_calls()) if "prepare-fresh" in call)
        self.assertLess(stop, prepare)

        config = json.loads(self.keeper_json.read_text())
        for name, value in self.original.items():
            self.assertEqual(config[name], value, f"{name} must survive")
        self.assertEqual(config["budgetNative"], {"directory": "/var/lib/lares/budget-native", "reviewedPolicyFile": "/etc/lares/native-policy.json"})
        self.assertEqual(config["gatewayBudget"], {"serviceKeyFile": "/etc/lares/secrets/gateway-budget-service-key"})
        self.assertNotIn("staged", config)

        self.assertEqual((self.prefix / "opt/lares/compose.yaml").read_text(), "services: {staged: true}\n")
        env = self.env_file.read_text()
        for line in ('LARES_VAULT_WORKING_ROOT="/srv/vault"', 'COMPOSE_FILE="/opt/lares/compose.lares-keeper.yaml"', "LARES_KEEPER_IMAGE=installed-image"):
            self.assertIn(line, env)
        for name in budget.BUDGET_ENV_LINES:
            self.assertIn(f"{name}=/staged/{name}", env)
        self.assertNotIn("staged-must-not-apply", env)

        key = self.prefix / "etc/lares/secrets/gateway-budget-service-key"
        self.assertEqual(key.stat().st_size, 32)
        self.assertEqual(stat.S_IMODE(key.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE((self.prefix / "etc/lares/native-policy.json").stat().st_mode), 0o600)
        state = json.loads((self.prefix / "etc/lares/budget-setup.json").read_text())
        self.assertTrue(state["complete"])
        self.assertEqual(state["installationLimit"], "100")
        self.assertEqual(list((self.prefix / "var/lib/lares-budget-setup").iterdir()), [])

    def test_setup_passes_the_exact_stage_request_on_stdin_and_never_a_secret_in_argv(self) -> None:
        code, output = self.run_command(*self.setup_answers())
        self.assertEqual(code, 0, output)
        self.assertNotIn("operator-secret", self.log.read_text())
        guarded = next(call for call in self.docker_calls() if "prepare-fresh" in call)
        self.assertNotIn("--entrypoint", guarded)
        self.assertIn("no-new-privileges", guarded)
        self.assertEqual(guarded[guarded.index(IMAGE):guarded.index(IMAGE) + 5], [IMAGE, "/run/lares-maintenance/admission", "id", "1", "--"])
        self.assertEqual(guarded[-2:], ["--operator-password-file", "/etc/lares/operator/database-password"])

    def test_a_finished_setup_changes_nothing_when_run_again(self) -> None:
        self.assertEqual(self.run_command(*self.setup_answers())[0], 0)
        before = self.log.read_text()
        code, output = self.run_command(*self.setup_answers())
        self.assertEqual(code, 0)
        self.assertIn("already done", output)
        self.assertEqual(self.log.read_text(), before)

    def test_a_ledger_left_behind_by_an_interruption_stops_with_the_reinstall_answer(self) -> None:
        (self.prefix / "etc/lares/budget-setup.json").write_text(json.dumps({"complete": False, "policy": {}, "stageDirectory": None, "bindings": {}}))
        (self.prefix / "var/lib/lares/budget-financial").mkdir()
        code, output = self.run_command("setup")
        self.assertEqual(code, budget.EX_REFUSED)
        self.assertIn("wipe it and install", output)
        self.assertFalse(self.called("prepare-fresh"))
        self.assertTrue((self.prefix / "var/lib/lares/budget-financial").is_dir(), "evidence is kept, never removed")

    def test_a_ledger_step_refused_before_writing_can_simply_be_run_again(self) -> None:
        os.environ["FAKE_FAIL"] = "prepare-fresh"
        code, output = self.run_command(*self.setup_answers())
        self.assertEqual(code, budget.EX_REFUSED)
        self.assertIn("before it wrote anything", output)
        del os.environ["FAKE_FAIL"]
        code, output = self.run_command("setup")
        self.assertEqual(code, 0, output)
        self.assertIn("with the answers you gave then", output)
        self.assertEqual(json.loads((self.prefix / "etc/lares/budget-setup.json").read_text())["personLimit"], "15")

    def test_a_stop_after_the_ledgers_continues_without_repeating_them(self) -> None:
        os.environ["FAKE_FAIL"] = "render-gateway-authority-stage.ts"
        code, output = self.run_command(*self.setup_answers())
        self.assertEqual(code, budget.EX_REFUSED)
        self.assertIn("Preparing the gateway settings was refused", output)
        self.assertEqual(self.env_file.read_text(), self.env_text, "nothing is applied from a refused stage")
        del os.environ["FAKE_FAIL"]
        self.log.write_text("")
        code, output = self.run_command("setup")
        self.assertEqual(code, 0, output)
        self.assertFalse(self.called("prepare-fresh"))
        self.assertFalse(self.called("prepare-native"))
        self.assertTrue(self.called("render-gateway-authority-stage.ts"))

    def test_a_half_applied_stage_is_reused_rather_than_rendered_against_a_mixed_state(self) -> None:
        os.environ["FAKE_GATEWAY"] = "true 3"
        code, output = self.run_command(*self.setup_answers())
        self.assertEqual(code, budget.EX_REFUSED)
        self.assertIn("did not stay up", output)
        del os.environ["FAKE_GATEWAY"]
        self.log.write_text("")
        code, output = self.run_command("setup")
        self.assertEqual(code, 0, output)
        self.assertFalse(self.called("render-gateway-authority-stage.ts"))
        self.assertTrue(json.loads((self.prefix / "etc/lares/budget-setup.json").read_text())["complete"])

    def test_refused_limits_change_nothing(self) -> None:
        os.environ["FAKE_FAIL"] = "render-native-policy.ts"
        code, output = self.run_command(*self.setup_answers())
        self.assertEqual(code, budget.EX_REFUSED)
        self.assertIn("Nothing was changed", output)
        self.assertFalse((self.prefix / "etc/lares/budget-setup.json").exists())
        self.assertFalse(any("stop" in call for call in self.docker_calls()))

    def test_setup_refuses_settings_it_did_not_make_and_an_existing_agent(self) -> None:
        self.keeper_json.write_text(json.dumps({**self.original, "budgetFinancial": {"directory": "x"}}))
        code, output = self.run_command(*self.setup_answers())
        self.assertEqual(code, budget.EX_REFUSED)
        self.assertIn("will not adopt", output)
        self.keeper_json.write_text(json.dumps(self.original))
        (self.prefix / "srv/lares/agents/my-agent").mkdir()
        code, output = self.run_command(*self.setup_answers())
        self.assertEqual(code, budget.EX_REFUSED)
        self.assertIn("before the first agent", output)
        self.assertFalse(self.called("prepare-fresh"))

    def test_setup_needs_the_owner_confirmed_first(self) -> None:
        (self.prefix / "etc/lares/console-oauth.env").write_text("GOOGLE_CLIENT_ID_CONSOLE=x\n")
        code, output = self.run_command(*self.setup_answers())
        self.assertEqual(code, budget.EX_REFUSED)
        self.assertIn("owner-bootstrap", output)

    def test_only_the_four_budget_lines_change_in_keeper_env(self) -> None:
        staged = "".join(f"{name}=/new\n" for name in budget.BUDGET_ENV_LINES)
        merged = budget.env_with_budget_lines(self.env_text, staged + "OTHER=no\n")
        changed = [(a, b) for a, b in zip(self.env_text.splitlines(), merged.splitlines()) if a != b]
        self.assertEqual(len(changed), 4)
        self.assertEqual(len(merged.splitlines()), len(self.env_text.splitlines()))
        with self.assertRaises(budget.Stop):
            budget.env_with_budget_lines("LARES_KEEPER_IMAGE=x\n", staged)
        with self.assertRaises(budget.Stop):
            budget.env_with_budget_lines(self.env_text, "LARES_NATIVE_POLICY_FILE=/new\n")

    # agent start

    def start_flow(self, first: dict, after_key: dict, running: object = False) -> None:
        answers = [first, after_key, after_key]
        self.keeper.answers["budget.agent-start-status"] = lambda request: ok(answers.pop(0) if len(answers) > 1 else answers[0])
        self.keeper.answers["budget.provision-accounts"] = ok({"state": "closed", "reason": "unreconciled", "members": 1, "accountsCreated": 1, "windowsCreated": 1})
        self.keeper.answers["budget.provision-native"] = ok({"state": "bound-closed"})
        self.keeper.answers["budget.activate-native"] = ok({"state": "active"})
        self.keeper.answers["definition.list"] = ok([{"name": "my-agent", "hash": "d" * 64, "status": "valid"}])
        self.keeper.answers["definition.get"] = ok({"name": "my-agent", "runtime": {"running": running}})
        self.keeper.answers["definition.reconcile"] = ok({"running": True, "healthy": True, "pending": False, "reason": None})

    def test_agent_start_runs_each_step_once_in_order_for_the_owner(self) -> None:
        self.mark_setup_done()
        bound = status(account={"state": "closed"}, binding={"id": "b1", "credentialGeneration": "0"})
        self.start_flow(status(), bound)
        code, output = self.run_command("agent-start", "my-agent")
        self.assertEqual(code, 0, output)
        self.assertEqual(self.keeper.actions(), ["budget.agent-start-status", "budget.provision-accounts", "budget.provision-native",
                         "budget.agent-start-status", "budget.activate-native", "definition.list", "definition.get", "definition.reconcile"])
        requests = {request["action"]: request["input"] for request in self.keeper.requests}
        self.assertEqual(requests["budget.provision-accounts"], {"installationCap": "100", "memberIds": [OWNER]})
        native = requests["budget.provision-native"]
        self.assertEqual({key: native[key] for key in ("credentialGeneration", "memberId", "agent", "incarnation", "purposeAlias")},
                         {"credentialGeneration": "0", "memberId": OWNER, "agent": "my-agent", "incarnation": INCARNATION, "purposeAlias": "lares-brain"})
        self.assertEqual(requests["budget.activate-native"], {"bindingId": "b1", "credentialGeneration": "0"})
        self.assertEqual(requests["definition.reconcile"], {"name": "my-agent", "hash": "d" * 64})

    def test_a_new_agent_of_a_person_whose_only_agent_was_deleted_joins_their_open_account_and_is_switched_on(self) -> None:
        self.mark_setup_done()
        bound = status(account={"state": "open"}, binding={"id": "b3", "credentialGeneration": "0"},
                       bindings=[{"id": "b3", "credentialGeneration": "0", "alias": "lares-brain", "active": False}])
        self.start_flow(status(account={"state": "open"}), bound)
        code, output = self.run_command("agent-start", "my-agent")
        self.assertEqual(code, 0, output)
        self.assertEqual(self.keeper.actions(), ["budget.agent-start-status", "budget.provision-accounts", "budget.provision-native",
                         "budget.agent-start-status", "budget.activate-native", "definition.list", "definition.get", "definition.reconcile"])

    def test_a_person_with_an_open_account_gets_a_key_for_a_further_agent(self) -> None:
        self.mark_setup_done()
        bound = status(account={"state": "open"}, binding={"id": "b2", "credentialGeneration": "0"},
                       bindings=[{"id": "b2", "credentialGeneration": "0", "alias": "lares-brain", "active": False}])
        self.start_flow(status(account={"state": "open"}), bound)
        code, output = self.run_command("agent-start", "my-agent")
        self.assertEqual(code, 0, output)
        self.assertNotIn("already connected", output)
        self.assertIn("budget.provision-native", self.keeper.actions())
        self.assertIn("budget.activate-native", self.keeper.actions())

    def test_an_unknown_key_phase_stops_instead_of_trusting_the_open_account(self) -> None:
        self.mark_setup_done()
        bound = status(account={"state": "open"}, binding={"id": "b2", "credentialGeneration": "0"},
                       bindings=[{"id": "b2", "credentialGeneration": "0", "alias": "lares-brain", "active": None}])
        self.start_flow(status(account={"state": "open"}), bound)
        code, output = self.run_command("agent-start", "my-agent")
        self.assertNotEqual(code, 0, output)
        self.assertIn("could not tell whether the key", output)
        self.assertNotIn("budget.activate-native", self.keeper.actions())
        self.assertNotIn("definition.reconcile", self.keeper.actions())

    def test_a_second_person_gets_the_default_limit_and_the_running_agent_is_not_restarted(self) -> None:
        self.mark_setup_done()
        second = {"id": "second-person", "active": True, "verified": True, "limit": None, "canUse": True}
        bound = status(member={**second, "limit": "15"}, account={"state": "closed"}, binding={"id": "b2", "credentialGeneration": "0"})
        self.start_flow(status(member=second), bound, running=True)
        code, output = self.run_command("agent-start", "my-agent", "--member", "second@example.test")
        self.assertEqual(code, 0, output)
        self.assertIn("default of $15", output)
        self.assertEqual(self.keeper.requests[0]["input"], {"agent": "my-agent", "member": "second@example.test"})
        self.assertEqual(self.keeper.requests[1], {"action": "budget.apply-default-member-limit", "input": {"memberId": "second-person", "monthlyLimit": "15"}})
        self.assertNotIn("definition.reconcile", self.keeper.actions())

    def test_a_limit_the_owner_chose_is_left_alone(self) -> None:
        self.mark_setup_done()
        bound = status(account={"state": "closed"}, binding={"id": "b1", "credentialGeneration": "0"})
        self.start_flow(status(), bound)
        self.assertEqual(self.run_command("agent-start", "my-agent")[0], 0)
        self.assertNotIn("budget.apply-default-member-limit", self.keeper.actions())

    def test_the_binding_id_is_saved_before_the_first_attempt_and_reused_after_an_interruption(self) -> None:
        self.mark_setup_done()
        saved_during_call = []
        def provision(request: dict) -> dict:
            state = json.loads((self.prefix / "etc/lares/budget-setup.json").read_text())
            saved_during_call.append(list(state["bindings"].values())[0]["bindingId"])
            return {"ok": False, "outcome": "unknown", "error": "keeper could not confirm the action outcome"}
        self.start_flow(status(), status())
        self.keeper.answers["budget.provision-native"] = provision
        code, output = self.run_command("agent-start", "my-agent")
        self.assertEqual(code, budget.EX_REFUSED)
        self.assertIn("outcome is not known", output)
        self.assertEqual(saved_during_call[0], self.keeper.requests[-1]["input"]["bindingId"])
        code, _ = self.run_command("agent-start", "my-agent")
        self.assertEqual(saved_during_call[0], saved_during_call[1], "a retry must carry the same id")

    def test_running_again_continues_from_what_the_keeper_has_on_record(self) -> None:
        self.mark_setup_done()
        bound = status(account={"state": "closed"}, binding={"id": "b1", "credentialGeneration": "0"})
        self.start_flow(bound, bound)
        self.assertEqual(self.run_command("agent-start", "my-agent")[0], 0)
        self.assertNotIn("budget.provision-native", self.keeper.actions())
        self.assertIn("budget.activate-native", self.keeper.actions())
        self.keeper.requests.clear()
        opened = status(account={"state": "open"}, binding={"id": "b1", "credentialGeneration": "0"})
        self.start_flow(opened, opened)
        self.assertEqual(self.run_command("agent-start", "my-agent")[0], 0)
        self.assertNotIn("budget.activate-native", self.keeper.actions())
        self.assertIn("definition.reconcile", self.keeper.actions())

    def test_a_refused_key_says_it_will_not_retry(self) -> None:
        self.mark_setup_done()
        self.start_flow(status(), status())
        self.keeper.answers["budget.provision-native"] = {"ok": False, "outcome": "refused", "error": "Native budget provisioning refused"}
        code, output = self.run_command("agent-start", "my-agent")
        self.assertEqual(code, budget.EX_REFUSED)
        self.assertIn("cannot spend", output)
        self.assertNotIn("definition.reconcile", self.keeper.actions())

    def test_the_keepers_busy_key_answers_are_the_ones_the_command_tells_apart(self) -> None:
        import re
        keeper = Path(__file__).parents[2] / "keeper" / "lib"
        made = re.search(r"export const NATIVE_KEY_STORE_BUSY_NOT_MADE='([^']+)';", (keeper / "budget-native-provisioning.ts").read_text())
        on = re.search(r"export const NATIVE_KEY_STORE_BUSY_NOT_SWITCHED_ON='([^']+)';", (keeper / "budget-native-activation.ts").read_text())
        self.assertIsNotNone(made, "the keeper's busy sentence for making a key moved")
        self.assertIsNotNone(on, "the keeper's busy sentence for switching a key on moved")
        self.assertEqual(made.group(1), budget.KEEPER_BUSY_KEY_NOT_MADE)
        self.assertEqual(on.group(1), budget.KEEPER_BUSY_KEY_NOT_SWITCHED_ON)

    def test_a_busy_key_store_while_making_the_key_says_so_and_a_second_run_carries_on_with_the_same_id(self) -> None:
        self.mark_setup_done()
        self.start_flow(status(), status())
        self.keeper.answers["budget.provision-native"] = {"ok": False, "outcome": "refused", "error": budget.KEEPER_BUSY_KEY_NOT_MADE}
        code, output = self.run_command("agent-start", "my-agent")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertIn("lares: The spending-key store was busy with other work, so the key for my-agent was not made. Nothing from this "
                      "try needs repair. Run this command again in a minute: it continues from where it stopped.", output)
        self.assertNotIn("cannot spend", output)
        self.assertNotIn("outcome is not known", output)
        self.assertNotIn("budget.activate-native", self.keeper.actions())
        self.assertNotIn("definition.reconcile", self.keeper.actions())
        first = next(request["input"]["bindingId"] for request in self.keeper.requests if request["action"] == "budget.provision-native")
        self.keeper.requests.clear()
        bound = status(account={"state": "closed"}, binding={"id": first, "credentialGeneration": "0"})
        self.start_flow(status(), bound)
        code, output = self.run_command("agent-start", "my-agent")
        self.assertEqual(code, 0, output)
        again = next(request["input"]["bindingId"] for request in self.keeper.requests if request["action"] == "budget.provision-native")
        self.assertEqual(first, again, "a retry must carry the same id")
        self.assertIn("budget.activate-native", self.keeper.actions())

    def test_a_busy_key_store_while_switching_the_key_on_says_the_key_is_made_and_blocked(self) -> None:
        self.mark_setup_done()
        bound = status(account={"state": "closed"}, binding={"id": "b1", "credentialGeneration": "0"})
        self.start_flow(bound, bound)
        self.keeper.answers["budget.activate-native"] = {"ok": False, "outcome": "refused", "error": budget.KEEPER_BUSY_KEY_NOT_SWITCHED_ON}
        code, output = self.run_command("agent-start", "my-agent")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertIn("lares: The spending-key store was busy with other work, so the key for my-agent was made but is not switched "
                      "on yet: it stays blocked and cannot spend. Nothing from this try needs repair. Run this command again in a "
                      "minute: it "
                      "continues from where it stopped.", output)
        self.assertNotIn("budget.provision-native", self.keeper.actions())
        self.assertNotIn("definition.reconcile", self.keeper.actions())

    def test_a_fault_while_switching_the_key_on_keeps_its_old_message(self) -> None:
        self.mark_setup_done()
        bound = status(account={"state": "closed"}, binding={"id": "b1", "credentialGeneration": "0"})
        for answer, words in (({"ok": False, "outcome": "unknown", "error": "keeper could not confirm the action outcome"},
                               "lares: keeper could not confirm the action outcome This step's outcome is not known. Run this command again"),
                              ({"ok": False, "outcome": "refused", "error": "invalid input"},
                               "lares: the keeper refused this step: invalid input Run this command again once that is fixed.")):
            self.keeper.requests.clear()
            self.start_flow(bound, bound)
            self.keeper.answers["budget.activate-native"] = answer
            code, output = self.run_command("agent-start", "my-agent")
            self.assertEqual(code, budget.EX_REFUSED, output)
            self.assertIn(words, output)
            self.assertNotIn("busy", output)

    # extra keys for the installation owner

    ALIASES = ("lares-brain", "lares-writer", "lares-utility", "lares-gate")

    def owner_flow(self, owner: bool = True, refuse: str | None = None, existing: dict | None = None, aliases: tuple = ALIASES) -> dict:
        """A keeper that remembers what was made: the status it reports follows the keys it was asked to make and open."""
        self.mark_setup_done()
        path = self.prefix / "etc/lares/budget-setup.json"
        state = json.loads(path.read_text())
        state["policy"] = {"endpointHash": "e" * 64, "policies": [{"key": {"models": [alias]}} for alias in aliases]}
        path.write_text(json.dumps(state))
        keys: dict[str, dict] = {alias: dict(entry) for alias, entry in (existing or {}).items()}
        world = {"keys": keys, "account": "open" if keys.get("lares-brain", {}).get("active") else "closed", "refuse": refuse}

        def report(request: dict) -> dict:
            listed = [{"id": key["id"], "credentialGeneration": "0", "alias": alias, "active": key["active"]}
                      for alias, key in sorted(keys.items(), key=lambda item: aliases.index(item[0]))]
            brain = keys.get("lares-brain")
            return ok(status(owner=owner, bindings=listed, **({"keyStoreBusy": True} if any(key.get("busy") for key in keys.values()) else {}), account=None if brain is None and world["account"] == "closed" and not listed else {"state": world["account"]},
                             binding={"id": brain["id"], "credentialGeneration": "0"} if brain else None))

        def provision(request: dict) -> dict:
            alias = request["input"]["purposeAlias"]
            if alias == world["refuse"]:
                return {"ok": False, "outcome": "refused", "error": "Native budget provisioning refused"}
            keys[alias] = {"id": request["input"]["bindingId"], "active": False}
            return ok({"state": "bound-closed"})

        def activate(request: dict) -> dict:
            for alias, key in keys.items():
                if key["id"] == request["input"]["bindingId"]:
                    key["active"] = True
                    if alias == "lares-brain":
                        world["account"] = "open"
            return ok({"state": "active"})

        self.start_flow(status(), status())
        self.keeper.answers["budget.agent-start-status"] = report
        self.keeper.answers["budget.provision-native"] = provision
        self.keeper.answers["budget.activate-native"] = activate
        return world

    def native_calls(self) -> list[tuple[str, str]]:
        """Each key request, as (step, model name), in order. An activation is named by the key it opens."""
        names: dict[str, str] = {}
        calls = []
        for request in self.keeper.requests:
            if request["action"] == "budget.provision-native":
                names[request["input"]["bindingId"]] = request["input"]["purposeAlias"]
                calls.append(("make", request["input"]["purposeAlias"]))
            elif request["action"] == "budget.activate-native":
                calls.append(("open", names.get(request["input"]["bindingId"], request["input"]["bindingId"])))
        return calls

    def test_the_owner_gets_a_key_for_each_other_model_name_after_the_agents_own(self) -> None:
        self.owner_flow()
        code, output = self.run_command("agent-start", "my-agent")
        self.assertEqual(code, 0, output)
        self.assertEqual(self.native_calls(), [("make", "lares-brain"), ("open", "lares-brain"), ("make", "lares-writer"), ("open", "lares-writer"),
                                               ("make", "lares-utility"), ("open", "lares-utility"), ("make", "lares-gate"), ("open", "lares-gate")])
        for alias in self.ALIASES[1:]:
            self.assertIn(f"Creating the key for {alias}.", output)
        self.assertEqual(output.count("Creating the key for"), 3)
        self.assertEqual(self.keeper.actions()[-3:], ["definition.list", "definition.get", "definition.reconcile"])
        state = json.loads((self.prefix / "etc/lares/budget-setup.json").read_text())
        self.assertEqual(len(state["bindings"]), 4)
        self.assertEqual(sorted(key.rsplit("/", 1)[-1] for key in state["bindings"] if key.count("/") == 3), sorted(self.ALIASES[1:]))
        # Every key was made with its own id, under the one agent and its one incarnation.
        made = [request["input"] for request in self.keeper.requests if request["action"] == "budget.provision-native"]
        self.assertEqual(len({entry["bindingId"] for entry in made}), 4)
        self.assertEqual({(entry["memberId"], entry["agent"], entry["incarnation"]) for entry in made}, {(OWNER, "my-agent", INCARNATION)})

    def test_running_again_makes_and_opens_nothing_twice(self) -> None:
        self.owner_flow()
        self.assertEqual(self.run_command("agent-start", "my-agent")[0], 0)
        self.keeper.requests.clear()
        code, output = self.run_command("agent-start", "my-agent")
        self.assertEqual(code, 0, output)
        self.assertEqual(self.native_calls(), [])
        self.assertNotIn("Creating the key", output)

    def test_a_failed_extra_key_leaves_the_agents_own_key_working_and_a_second_run_carries_on(self) -> None:
        world = self.owner_flow(refuse="lares-utility")
        code, output = self.run_command("agent-start", "my-agent")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertIn("The keeper refused the key for lares-utility", output)
        self.assertIn("my-agent keeps working on its own model name", output)
        self.assertIn("sudo lares agent start my-agent again", output)
        self.assertEqual(self.native_calls(), [("make", "lares-brain"), ("open", "lares-brain"), ("make", "lares-writer"), ("open", "lares-writer"), ("make", "lares-utility")])
        self.assertTrue(world["keys"]["lares-brain"]["active"])
        self.assertEqual(world["account"], "open")
        # The agent itself still starts.
        self.assertEqual(self.keeper.actions()[-1], "definition.reconcile")
        refused_id = next(request["input"]["bindingId"] for request in self.keeper.requests if request["input"].get("purposeAlias") == "lares-utility")
        self.keeper.requests.clear()
        world["refuse"] = None
        code, output = self.run_command("agent-start", "my-agent")
        self.assertEqual(code, 0, output)
        self.assertEqual(self.native_calls(), [("make", "lares-utility"), ("open", "lares-utility"), ("make", "lares-gate"), ("open", "lares-gate")])
        self.assertEqual(world["keys"]["lares-utility"]["id"], refused_id, "a retry must carry the same id")

    def test_a_busy_key_store_on_an_extra_key_says_so_and_the_agent_still_starts(self) -> None:
        world = self.owner_flow()
        made = self.keeper.answers["budget.provision-native"]
        opened = self.keeper.answers["budget.activate-native"]
        busy = {"ok": False, "outcome": "refused", "error": budget.KEEPER_BUSY_KEY_NOT_MADE}
        self.keeper.answers["budget.provision-native"] = lambda request: busy if request["input"]["purposeAlias"] == "lares-utility" else made(request)
        code, output = self.run_command("agent-start", "my-agent")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertIn("The spending-key store was busy with other work, so the key for lares-utility was not made. Nothing from this try needs repair. "
                      "my-agent keeps working on its own model name. Run sudo lares agent start my-agent again in a minute to finish "
                      "the other keys: it continues from where it stopped.", output)
        self.assertNotIn("The keeper refused", output)
        self.assertEqual(self.keeper.actions()[-1], "definition.reconcile")
        self.assertTrue(world["keys"]["lares-brain"]["active"])
        # Switching an extra key on while the store stays busy: the key is made, not on, and the next run opens it.
        self.keeper.requests.clear()
        self.keeper.answers["budget.provision-native"] = made
        self.keeper.answers["budget.activate-native"] = lambda request: (
            {"ok": False, "outcome": "refused", "error": budget.KEEPER_BUSY_KEY_NOT_SWITCHED_ON}
            if request["input"]["bindingId"] == world["keys"].get("lares-utility", {}).get("id") else opened(request))
        code, output = self.run_command("agent-start", "my-agent")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertIn("The spending-key store was busy with other work, so the key for lares-utility was made but is not switched on yet. "
                      "Nothing from this try needs repair. my-agent keeps working", output)
        self.assertEqual(self.native_calls(), [("make", "lares-utility"), ("open", "lares-utility")])
        self.keeper.requests.clear()
        self.keeper.answers["budget.activate-native"] = opened
        code, output = self.run_command("agent-start", "my-agent")
        self.assertEqual(code, 0, output)
        self.assertEqual(self.native_calls()[0], ("open", world["keys"]["lares-utility"]["id"]))

    def test_a_key_made_but_not_opened_is_opened_and_not_made_again(self) -> None:
        brain = {"id": "key-1", "active": True}
        self.owner_flow(existing={"lares-brain": brain, "lares-writer": {"id": "key-2", "active": False},
                                  "lares-utility": {"id": "key-3", "active": True}})
        code, output = self.run_command("agent-start", "my-agent")
        self.assertEqual(code, 0, output)
        self.assertEqual(self.native_calls(), [("open", "key-2"), ("make", "lares-gate"), ("open", "lares-gate")])
        self.assertIn("Opening the key for lares-writer.", output)
        self.assertIn("Creating the key for lares-gate.", output)
        self.assertNotIn("lares-utility.", output)

    def test_a_key_the_keeper_cannot_place_is_not_guessed_at(self) -> None:
        self.owner_flow(existing={"lares-brain": {"id": "key-1", "active": True}, "lares-writer": {"id": "key-2", "active": None}})
        code, output = self.run_command("agent-start", "my-agent")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertIn("cannot tell how far the key for lares-writer got", output)
        self.assertEqual(self.native_calls(), [])
        self.assertEqual(self.keeper.actions()[-1], "definition.reconcile")

    def test_a_busy_key_store_says_busy_and_a_real_fault_keeps_its_own_words(self) -> None:
        self.owner_flow(existing={"lares-brain": {"id": "key-1", "active": True}, "lares-writer": {"id": "key-2", "active": None, "busy": True}})
        code, output = self.run_command("agent-start", "my-agent")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertIn("The spending-key store was busy with other work", output)
        self.assertIn("Nothing from this try needs repair", output)
        self.assertIn("again in a minute", output)
        self.assertNotIn("cannot tell how far", output)
        self.assertEqual(self.native_calls(), [])

    def test_nobody_but_the_owner_gets_more_than_the_agents_own_key(self) -> None:
        self.owner_flow(owner=False)
        code, output = self.run_command("agent-start", "my-agent")
        self.assertEqual(code, 0, output)
        self.assertEqual(self.native_calls(), [("make", "lares-brain"), ("open", "lares-brain")])
        self.assertNotIn("Creating the key for", output)

    def test_blockers_are_named_before_anything_changes(self) -> None:
        self.mark_setup_done()
        cases = [
            (status(agent=None), "No agent is called"),
            (status(member=None), "owner's account"),
            (status(member={"id": OWNER, "active": True, "verified": False, "limit": None, "canUse": True}), "sign in"),
            (status(member={"id": OWNER, "active": True, "verified": True, "limit": None, "canUse": False}), "adopted"),
            (status(agent={"status": "valid", "model": "other-brain", "incarnation": INCARNATION, "state": "ready", "pending": False, "pendingReason": None, "owned": True}), "covers only"),
            (status(agent={"status": "valid", "model": "lares-brain", "incarnation": INCARNATION, "state": "ready", "pending": True, "pendingReason": "Apply failed", "owned": True}),
             "choose Edit agent and press Apply connection changes"),
        ]
        for answer, expected in cases:
            self.keeper.requests.clear()
            self.keeper.answers["budget.agent-start-status"] = ok(answer)
            code, output = self.run_command("agent-start", "my-agent")
            self.assertEqual(code, budget.EX_REFUSED, expected)
            self.assertIn(expected, output)
            self.assertEqual(self.keeper.actions(), ["budget.agent-start-status"], expected)

    # agent refresh, which lares update runs after switching releases

    # an installation set up before every model name was priced

    def saved_old_setup(self, models: dict | None = None) -> None:
        """A finished setup whose policy file holds the brain's policy alone."""
        self.mark_setup_done()
        path = self.prefix / "etc/lares/budget-setup.json"
        state = json.loads(path.read_text())
        state.update(model="anthropic/claude-opus-5", prices={"input": "5", "output": "25", "cacheRead": "0.5", "cacheWrite": "6.25"},
                     policy={"endpointHash": "e" * 64, "policies": [{"key": {"models": ["lares-brain"]}, "model": "anthropic/claude-opus-5"}]})
        path.write_text(json.dumps(state))
        (self.prefix / "etc/lares").joinpath("native-policy.json").write_text(json.dumps(state["policy"], separators=(",", ":")))
        (self.prefix / "etc/lares/native-policy.json").chmod(0o600)

    def run_agent_start_for_top_up(self, *extra: str) -> tuple[int, str]:
        bound = status(account={"state": "closed"}, binding={"id": "b1", "credentialGeneration": "0"})
        self.start_flow(status(), bound)
        return self.run_command("agent-start", "my-agent", *extra)

    def test_agent_start_adds_the_other_model_names_to_an_old_policy_without_making_keys(self) -> None:
        self.saved_old_setup()
        env = self.prefix / "etc/lares/installation.env"
        env.write_text(env.read_text() + "LARES_MODEL_GATE=anthropic/claude-haiku-4-5\n")
        code, output = self.run_agent_start_for_top_up("--yes")
        self.assertEqual(code, 0, output)
        written = json.loads((self.prefix / "etc/lares/native-policy.json").read_text())
        self.assertEqual([policy["key"]["models"][0] for policy in written["policies"]], ["lares-brain", "lares-writer", "lares-utility", "lares-gate"])
        self.assertEqual(written["policies"][0], {"key": {"models": ["lares-brain"]}, "model": "anthropic/claude-opus-5"})
        state = json.loads((self.prefix / "etc/lares/budget-setup.json").read_text())
        self.assertEqual(state["policy"], written)
        self.assertEqual(state["aliasPrices"], {"lares-gate": budget.SUGGESTED_PRICES["anthropic/claude-haiku-4-5"]})
        self.assertIn("lares-gate (anthropic/claude-haiku-4-5): input $1", output)
        # The one key made is still the brain's.
        native = next(request["input"] for request in self.keeper.requests if request["action"] == "budget.provision-native")
        self.assertEqual(native["purposeAlias"], "lares-brain")
        self.assertEqual(self.keeper.actions().count("budget.provision-native"), 1)

    def test_agent_start_changes_nothing_when_the_gateways_models_changed_after_setup(self) -> None:
        self.saved_old_setup()
        os.environ["FAKE_BRAIN_MODEL"] = "anthropic/another-model"
        before = (self.prefix / "etc/lares/native-policy.json").read_bytes()
        code, output = self.run_agent_start_for_top_up("--yes")
        self.assertEqual(code, 0, output)
        self.assertEqual((self.prefix / "etc/lares/native-policy.json").read_bytes(), before)
        self.assertIn("model budget setup has to be redone on a fresh install", output)
        self.assertEqual(len(json.loads((self.prefix / "etc/lares/budget-setup.json").read_text())["policy"]["policies"]), 1)

    def test_agent_start_asks_no_prices_when_the_models_changed(self) -> None:
        self.saved_old_setup()
        env = self.prefix / "etc/lares/installation.env"
        env.write_text(env.read_text() + "LARES_MODEL_GATE=anthropic/some-new-model\n")
        os.environ["FAKE_BRAIN_MODEL"] = "anthropic/another-model"
        with mock.patch("builtins.input", side_effect=AssertionError("no price should be asked")):
            code, output = self.run_agent_start_for_top_up()
        self.assertEqual(code, 0, output)
        self.assertIn("has to be redone on a fresh install", output)

    def test_agent_start_leaves_a_complete_policy_alone(self) -> None:
        self.saved_old_setup()
        path = self.prefix / "etc/lares/budget-setup.json"
        state = json.loads(path.read_text())
        state["policy"]["policies"] += [{"key": {"models": [name]}} for name in ("lares-writer", "lares-utility", "lares-gate")]
        path.write_text(json.dumps(state))
        code, output = self.run_agent_start_for_top_up("--yes")
        self.assertEqual(code, 0, output)
        self.assertFalse((self.prefix / "policy-requests.log").exists())

    def test_agent_start_without_a_terminal_starts_anyway_and_says_the_names_stay_unpriced(self) -> None:
        self.saved_old_setup()
        env = self.prefix / "etc/lares/installation.env"
        env.write_text(env.read_text() + "LARES_MODEL_GATE=anthropic/some-new-model\n")
        with mock.patch("builtins.input", side_effect=EOFError):
            code, output = self.run_agent_start_for_top_up()
        self.assertEqual(code, 0, output)
        self.assertIn("stay unpriced until you run this command again", output)
        self.assertEqual(len(json.loads((self.prefix / "etc/lares/native-policy.json").read_text())["policies"]), 1)
        self.assertIn("budget.provision-native", self.keeper.actions())

    def test_agent_refresh_moves_each_valid_agent_and_names_what_it_left(self) -> None:
        self.keeper.answers["definition.list"] = ok([{"name": "first", "status": "valid", "hash": "a" * 64},
                                                     {"name": "second", "status": "valid", "hash": "b" * 64},
                                                     {"name": "broken", "status": "invalid", "hash": None}])
        answers = {"first": ok({"moved": True, "running": True, "healthy": True}),
                   "second": ok({"moved": False, "state": "pending", "reason": "has changes waiting to be applied"})}
        self.keeper.answers["definition.refresh-image"] = lambda request: answers[request["input"]["name"]]
        code, output = self.run_command("agent-refresh")
        self.assertNotEqual(code, 0, output)
        self.assertEqual([r["input"]["name"] for r in self.keeper.requests if r["action"] == "definition.refresh-image"], ["first", "second"])
        self.assertIn("first restarted on this release", output)
        self.assertIn("second stays on the previous software: has changes waiting to be applied", output)
        self.assertIn("broken was not moved to this release: its definition is invalid", output)
        self.assertIn("finish with: sudo lares agent refresh", output)

    def test_agent_refresh_fails_and_names_an_agent_that_is_not_valid_or_is_stopped(self) -> None:
        self.keeper.answers["definition.list"] = ok([{"name": "first", "status": "valid", "hash": "a" * 64},
                                                     {"name": "second", "status": "valid", "hash": "b" * 64},
                                                     {"name": "odd", "status": "unvalidated", "hash": None}])
        answers = {"first": ok({"moved": False, "state": "current", "reason": "already on this release"}),
                   "second": ok({"moved": False, "state": "stopped", "reason": "not running"})}
        self.keeper.answers["definition.refresh-image"] = lambda request: answers[request["input"]["name"]]
        code, output = self.run_command("agent-refresh")
        self.assertNotEqual(code, 0, output)
        self.assertIn("odd was not moved to this release: its definition is unvalidated", output)
        self.assertIn("second is stopped, so it is not on this release: not running. Start it with: sudo lares agent start second", output)
        self.assertNotIn("first is stopped", output)

    def test_agent_refresh_ignores_retired_agents(self) -> None:
        self.keeper.answers["definition.list"] = ok([{"name": "first", "status": "valid", "hash": "a" * 64},
                                                     {"name": "old", "status": "retired", "hash": None}])
        self.keeper.answers["definition.refresh-image"] = ok({"moved": False, "state": "current", "reason": "already on this release"})
        code, output = self.run_command("agent-refresh")
        self.assertEqual(code, 0, output)
        self.assertNotIn("old", output)

    def test_agent_refresh_succeeds_when_every_agent_is_current(self) -> None:
        self.keeper.answers["definition.list"] = ok([{"name": "first", "status": "valid", "hash": "a" * 64},
                                                     {"name": "second", "status": "valid", "hash": "b" * 64}])
        answers = {"first": ok({"moved": False, "state": "current", "reason": "already on this release"}),
                   "second": ok({"moved": False, "state": "current", "reason": "already on this release"})}
        self.keeper.answers["definition.refresh-image"] = lambda request: answers[request["input"]["name"]]
        code, output = self.run_command("agent-refresh")
        self.assertEqual(code, 0, output)

    def test_agent_refresh_says_the_keeper_reported_an_error_when_it_did(self) -> None:
        self.keeper.answers["definition.list"] = ok([{"name": "first", "status": "valid", "hash": "a" * 64}])
        self.keeper.answers["definition.refresh-image"] = {"ok": False, "outcome": "failed", "error": "something broke"}
        code, output = self.run_command("agent-refresh")
        self.assertNotEqual(code, 0, output)
        self.assertIn("first stays on the previous software: the keeper reported an error. Check it with: sudo lares agent start first", output)
        self.assertNotIn("in time", output)

    def test_agent_refresh_says_a_busy_key_store_left_the_agent_stopped_not_on_the_old_software(self) -> None:
        import re
        lifecycle = (Path(__file__).parents[2] / "keeper" / "lib" / "lifecycle.ts").read_text()
        sentence = re.search(r"export const NATIVE_KEY_STORE_BUSY = '([^']+)';", lifecycle)
        self.assertIsNotNone(sentence, "the keeper's busy sentence moved")
        self.assertTrue(sentence.group(1).startswith(budget.KEEPER_BUSY_NOT_STARTED), sentence.group(1))
        self.keeper.answers["definition.list"] = ok([{"name": "first", "status": "valid", "hash": "a" * 64},
                                                     {"name": "second", "status": "valid", "hash": "b" * 64}])
        answers = {"first": {"ok": False, "outcome": "refused", "error": sentence.group(1)},
                   "second": {"ok": False, "outcome": "refused", "error": "Definition changed; refresh before applying connection changes"}}
        self.keeper.answers["definition.refresh-image"] = lambda request: answers[request["input"]["name"]]
        code, output = self.run_command("agent-refresh")
        self.assertNotEqual(code, 0, output)
        self.assertIn("first was stopped to move it onto this release and was not started again: the spending-key store was busy. "
                      "Start it with: sudo lares agent start first", output)
        self.assertNotIn("first stays on the previous software", output)
        # Every other refusal keeps its sentence.
        self.assertIn("second stays on the previous software: the keeper refused (Definition changed; refresh before applying connection changes).", output)

    def test_agent_refresh_keeps_the_timeout_wording_for_a_real_timeout(self) -> None:
        self.keeper.answers["definition.list"] = ok([{"name": "first", "status": "valid", "hash": "a" * 64}])

        def slow(request: dict) -> dict:
            time.sleep(1.5)
            return ok({"moved": True, "running": True})

        self.keeper.answers["definition.refresh-image"] = slow
        with mock.patch.object(budget, "RECONCILE_TIMEOUT_SECONDS", 0.4):
            code, output = self.run_command("agent-refresh")
        self.assertNotEqual(code, 0, output)
        self.assertIn("first: the keeper could not confirm the restart in time. Check it with: sudo lares agent start first", output)

    # models set

    PRICES = {"input": "4", "output": "20", "cacheRead": "0.2", "cacheWrite": "5"}

    def mark_models_ready(self) -> None:
        self.mark_setup_done()
        path = self.prefix / "etc/lares/budget-setup.json"
        state = json.loads(path.read_text())
        state.update({"prices": {"input": "5", "output": "25", "cacheRead": "0.5", "cacheWrite": "6.25"}, "aliasPrices": {}})
        path.write_text(json.dumps(state))
        (self.prefix / "etc/lares/litellm-config.yaml").write_text("old-config\n")
        (self.prefix / "etc/lares/litellm-config.yaml.profile.json").write_text("{}\n")

    def test_a_missing_or_redirected_folder_of_agents_own_keys_stops_setup_and_a_model_change_before_anything_is_written(self) -> None:
        elsewhere = self.prefix / "elsewhere"
        elsewhere.mkdir()
        etc = self.prefix / "etc/lares"
        for finished in (False, True):
            if finished:
                self.mark_setup_done()
            command = ("models-set", "--yes", "--gate-model", "anthropic/claude-sonnet-5-5") if finished else self.setup_answers()
            for link in (False, True):
                with self.subTest(finished=finished, link=link):
                    self.agent_keys.unlink() if self.agent_keys.is_symlink() else self.agent_keys.rmdir() if self.agent_keys.exists() else None
                    if link:
                        self.agent_keys.symlink_to(elsewhere)
                    before = {path: path.read_bytes() for path in etc.rglob("*") if path.is_file() and path.name != ".budget-commands.lock"}
                    code, output = self.run_command(*command)
                    self.assertEqual(code, budget.EX_REFUSED, output)
                    self.assertIn("is not an ordinary folder" if link else "is missing", output)
                    self.assertIn(f"sudo install -d -m 0700 -o root -g root {self.agent_keys}", output)
                    self.assertIn("Nothing was changed.", output)
                    after = {path: path.read_bytes() for path in etc.rglob("*") if path.is_file() and path.name != ".budget-commands.lock"}
                    self.assertEqual(after, before)
                    self.assertEqual(self.docker_calls(), [], "no container is run or stopped")

    def test_models_set_refuses_a_vendor_with_no_key_or_an_unpriced_model_and_changes_nothing(self) -> None:
        self.mark_models_ready()
        env = self.prefix / "etc/lares/installation.env"
        before = (env.read_text(), (self.prefix / "etc/lares/budget-setup.json").read_text())
        for flags, words in ((("--utility-model", "openai/gpt-5.4-nano"), "There is no saved OpenAI key"),
                             (("--gate-model", "mistral/mistral-small-latest", "--gate-prices", "0.2,0.6,0,0"), "Add the Mistral key first"),
                             (("--gate-model", "elsewhere/some-model"), "not from a vendor a job can run on"),
                             (("--gate-model", "anthropic/claude-made-up-9"), "not in the price table"),
                             (("--gate-model", "anthropic/claude-made-up-9"), "--gate-prices input,output,cacheRead,cacheWrite"),
                             (("--gate-model", "claude-sonnet-5-5"), "<provider>/<model>")):
            code, output = self.run_command("models-set", "--yes", *flags)
            self.assertEqual(code, budget.EX_REFUSED, output)
            self.assertIn(words, output)
            self.assertIn("Nothing was changed.", output)
        self.assertEqual((env.read_text(), (self.prefix / "etc/lares/budget-setup.json").read_text()), before)
        self.assertEqual(self.keeper.actions(), [])
        self.assertEqual(self.docker_calls(), [])

    # models set: a job on another vendor

    MISTRAL = ("--utility-model", "mistral/mistral-small-latest", "--utility-prices", "0.2,0.6,0,0")

    def save_vendor_key(self, vendor: str) -> Path:
        path = self.prefix / f"etc/lares/secrets/{vendor}-provider-key"
        path.write_text(f"sk-{vendor}-vendor-key\n")
        path.chmod(0o440)
        return path

    def own_keys(self, *agents: tuple[str, list[str]]) -> None:
        self.keeper.answers["budget.agents-with-own-key"] = ok({"agents": [{"name": name, "aliases": aliases} for name, aliases in agents]})

    def ready_for_another_vendor(self, vendor: str) -> None:
        self.mark_models_ready()
        self.replacement_sequence(self.replacement(team="current"))
        self.save_vendor_key(vendor)
        self.own_keys()

    def saved_state(self) -> dict:
        return json.loads((self.prefix / "etc/lares/budget-setup.json").read_text())

    def files_a_change_writes(self) -> list[bytes]:
        return [(self.prefix / name).read_bytes() for name in ("etc/lares/installation.env", "etc/lares/budget-setup.json", "opt/lares/compose.yaml",
                                                               "etc/lares/litellm-config.yaml", "etc/lares/litellm-config.yaml.profile.json")]

    def test_models_set_moves_a_job_to_openai_at_the_tables_prices_and_back_again(self) -> None:
        self.ready_for_another_vendor("openai")
        code, output = self.run_command("models-set", "--yes", "--utility-model", "openai/gpt-5.4-mini")
        self.assertEqual(code, 0, output)
        self.assertEqual(self.last_request()["purposeModels"], {"utility": "openai/gpt-5.4-mini"})
        self.assertIn("LARES_MODEL_UTILITY=openai/gpt-5.4-mini\n", (self.prefix / "etc/lares/installation.env").read_text())
        self.assertEqual(self.saved_state()["aliasPrices"], {"lares-utility": budget.SUGGESTED_PRICES["openai/gpt-5.4-mini"]})
        self.assertEqual((self.prefix / "opt/lares/compose.yaml").read_text(), "services: {staged: true}\n")
        self.assertEqual((self.prefix / "etc/lares/litellm-config.yaml").read_text(), "staged-config\n")
        self.assertTrue(self.called("up -d --force-recreate lares-gateway"))
        self.assertNotIn("sk-", output)
        # Back onto the main model: no key is needed but the main one, and no agent's own key stands in the way.
        (self.prefix / "etc/lares/secrets/openai-provider-key").unlink()
        self.replacement_sequence(self.replacement(team="current"))
        asked = self.keeper.actions().count("budget.agents-with-own-key")
        code, output = self.run_command("models-set", "--yes", "--utility-model", "anthropic/claude-opus-5")
        self.assertEqual(code, 0, output)
        self.assertIn("LARES_MODEL_UTILITY=anthropic/claude-opus-5\n", (self.prefix / "etc/lares/installation.env").read_text())
        self.assertEqual(self.saved_state()["aliasPrices"], {})
        self.assertNotIn("modelsChange", self.saved_state())
        self.assertEqual(self.keeper.actions().count("budget.agents-with-own-key"), asked)

    def test_models_set_moves_a_job_to_mistral_at_typed_prices_only(self) -> None:
        self.ready_for_another_vendor("mistral")
        before = self.files_a_change_writes()
        code, output = self.run_command("models-set", "--yes", "--utility-model", "mistral/mistral-small-latest")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertIn("not in the price table", output)
        self.assertEqual(self.files_a_change_writes(), before)
        code, output = self.run_command("models-set", "--yes", *self.MISTRAL)
        self.assertEqual(code, 0, output)
        self.assertEqual(self.last_request()["purposeModels"], {"utility": "mistral/mistral-small-latest"})
        self.assertEqual(self.saved_state()["aliasPrices"]["lares-utility"], {"input": "0.2", "output": "0.6", "cacheRead": "0", "cacheWrite": "0"})

    def test_models_set_takes_not_counted_for_a_job_on_another_vendor(self) -> None:
        self.ready_for_another_vendor("mistral")
        code, output = self.run_command("models-set", "--yes", "--confirm-not-counted", "--gate-model", "mistral/mistral-small-latest", "--gate-not-counted")
        self.assertEqual(code, 0, output)
        self.assertEqual(self.saved_state()["notCounted"], ["lares-gate"])

    def test_models_set_refuses_an_unusable_vendor_key_file_without_showing_it(self) -> None:
        self.ready_for_another_vendor("mistral")
        path = self.prefix / "etc/lares/secrets/mistral-provider-key"
        elsewhere = self.prefix / "elsewhere"
        path.rename(elsewhere)
        path.symlink_to(elsewhere)
        before = self.files_a_change_writes()
        code, output = self.run_command("models-set", "--yes", *self.MISTRAL)
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertIn("The saved Mistral key cannot be used: the key file is not a plain file", output)
        self.assertNotIn("sk-", output)
        path.unlink()
        path.write_text("\n")
        code, output = self.run_command("models-set", "--yes", *self.MISTRAL)
        self.assertIn("There is no saved Mistral key", output)
        self.assertEqual(self.files_a_change_writes(), before)
        self.assertEqual(self.docker_calls(), [])

    def test_models_set_refuses_to_move_a_job_used_by_an_agent_with_its_own_key_and_names_the_agent(self) -> None:
        self.ready_for_another_vendor("mistral")
        self.own_keys(("front-desk", ["lares-brain", "lares-utility"]), ("back-office", ["lares-brain"]))
        before = self.files_a_change_writes()
        code, output = self.run_command("models-set", "--yes", *self.MISTRAL)
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertIn("front-desk pays with its own Anthropic key, uses the utility job and has no Mistral key", output)
        self.assertNotIn("back-office", output)
        self.assertIn("Nothing was changed.", output)
        self.assertEqual(self.files_a_change_writes(), before)
        self.assertEqual(self.docker_calls(), [])
        # A job that agent does not use may move, and so may any job on the main model's own vendor.
        code, output = self.run_command("models-set", "--yes", "--gate-model", "mistral/mistral-small-latest", "--gate-prices", "0.2,0.6,0,0")
        self.assertEqual(code, 0, output)
        self.replacement_sequence(self.replacement(team="current"))
        code, output = self.run_command("models-set", "--yes", "--utility-model", "anthropic/claude-sonnet-5-5")
        self.assertEqual(code, 0, output)

    def test_models_set_moves_nothing_to_another_vendor_when_the_keeper_cannot_say_who_has_an_own_key(self) -> None:
        self.ready_for_another_vendor("mistral")
        before = self.files_a_change_writes()
        for answer in ({"ok": False, "outcome": "refused", "error": "unknown action"}, {"ok": False, "error": "no"}, ok({}), ok(None)):
            self.keeper.answers["budget.agents-with-own-key"] = answer
            code, output = self.run_command("models-set", "--yes", *self.MISTRAL)
            self.assertEqual(code, budget.EX_REFUSED, output)
            self.assertIn("could not say which agents pay with their own key", output)
        self.assertEqual(self.files_a_change_writes(), before)
        self.assertEqual(self.docker_calls(), [])

    def test_a_stopped_move_to_another_vendor_is_finished_forward_without_asking_about_own_keys_again(self) -> None:
        self.ready_for_another_vendor("mistral")
        with mock.patch.object(budget, "watch_gateway", side_effect=budget.Stop("down")):
            self.assertEqual(self.run_command("models-set", "--yes", *self.MISTRAL)[0], budget.EX_REFUSED)
        self.assertEqual(self.saved_state()["modelsChange"]["models"], {"utility": "mistral/mistral-small-latest"})
        asked = self.keeper.actions().count("budget.agents-with-own-key")
        code, output = self.run_command("models-set", "--yes", "--utility-model", "mistral/mistral-small-latest")
        self.assertEqual(code, 0, output)
        self.assertEqual(self.keeper.actions().count("budget.agents-with-own-key"), asked)
        self.assertNotIn("modelsChange", self.saved_state())

    def host_helper(self) -> object:
        helper_spec = importlib.util.spec_from_file_location("host_helper", Path(budget.__file__).with_name("host-helper.py"))
        helper = importlib.util.module_from_spec(helper_spec)
        helper_spec.loader.exec_module(helper)
        for name in ("ROOT_UID", "ROOT_GID", "GATEWAY_WATCH_SECONDS", "KEEPER_START_SECONDS"):
            setattr(helper.budget, name, getattr(budget, name))
        helper.wait_until_quiet = lambda installation, seconds=0: None
        return helper

    def test_the_host_helper_puts_a_move_to_another_vendor_back_when_the_gateway_does_not_hold(self) -> None:
        self.ready_for_another_vendor("mistral")
        policy = self.prefix / "etc/lares/native-policy.json"
        policy.write_text('{"old": true}')
        before = self.files_a_change_writes()
        helper = self.host_helper()
        installation = helper.budget.Installation(str(self.prefix), IMAGE, str(self.release))
        prices = {"utility": {"input": "0.2", "output": "0.6", "cacheRead": "0", "cacheWrite": "0"}}
        with mock.patch.object(helper.budget, "watch_gateway", side_effect=[helper.budget.Stop("The gateway did not stay up."), None]), \
                contextlib.redirect_stdout(io.StringIO()), self.assertRaises(helper.Failed) as failed:
            helper.change_models(installation, {"utility": "mistral/mistral-small-latest"}, prices)
        self.assertIn("Everything is put back as it was", str(failed.exception))
        self.assertEqual(self.files_a_change_writes(), before)
        self.assertEqual(policy.read_text(), '{"old": true}')
        self.assertNotIn("budget.retire-replaced-keys", self.keeper.actions())

    def test_the_host_helper_does_not_put_back_once_the_old_keys_have_begun_to_move(self) -> None:
        self.ready_for_another_vendor("mistral")
        self.replacement_sequence(self.replacement(toSwitchOff=[self.owner_identity("lares-brain")]))
        self.keeper.answers["budget.retire-replaced-keys"] = {"ok": False, "error": "no answer"}
        helper = self.host_helper()
        installation = helper.budget.Installation(str(self.prefix), IMAGE, str(self.release))
        prices = {"utility": {"input": "0.2", "output": "0.6", "cacheRead": "0", "cacheWrite": "0"}}
        with contextlib.redirect_stdout(io.StringIO()), self.assertRaises(helper.Failed) as failed:
            helper.change_models(installation, {"utility": "mistral/mistral-small-latest"}, prices)
        self.assertIn("The change is unfinished", str(failed.exception))
        self.assertIn("budget.retire-replaced-keys", self.keeper.actions())
        self.assertIn("LARES_MODEL_UTILITY=mistral/mistral-small-latest\n", (self.prefix / "etc/lares/installation.env").read_text())

    def test_the_host_helper_passes_on_the_missing_key_refusal_and_restarts_nothing(self) -> None:
        self.mark_models_ready()
        before = self.files_a_change_writes()
        helper = self.host_helper()
        installation = helper.budget.Installation(str(self.prefix), IMAGE, str(self.release))
        with self.assertRaises(helper.Failed) as failed:
            helper.change_models(installation, {"utility": "openai/gpt-5.4-mini"})
        self.assertIn("There is no saved OpenAI key", str(failed.exception))
        self.assertEqual(self.files_a_change_writes(), before)
        self.assertEqual(self.docker_calls(), [])

    def test_models_set_takes_owner_typed_prices_for_a_model_outside_the_table_and_leaves_the_table_alone(self) -> None:
        self.mark_models_ready()
        self.replacement_sequence(self.replacement(team="current"))
        table = json.dumps(budget.SUGGESTED_PRICES, sort_keys=True)
        code, output = self.run_command("models-set", "--yes", "--gate-model", "anthropic/claude-made-up-9", "--gate-prices", "7,35,0.7,8.75")
        self.assertEqual(code, 0, output)
        sent = json.loads((self.prefix / "last-policy-request.json").read_text())
        self.assertEqual(sent["aliasPrices"]["lares-gate"], {"input": "7", "output": "35", "cacheRead": "0.7", "cacheWrite": "8.75"})
        saved = json.loads((self.prefix / "etc/lares/budget-setup.json").read_text())
        self.assertEqual(saved["aliasPrices"]["lares-gate"], {"input": "7", "output": "35", "cacheRead": "0.7", "cacheWrite": "8.75"})
        self.assertIn("LARES_MODEL_GATE=anthropic/claude-made-up-9\n", (self.prefix / "etc/lares/installation.env").read_text())
        self.assertIn("highest rate", output)
        self.assertEqual(json.dumps(budget.SUGGESTED_PRICES, sort_keys=True), table)
        self.assertNotIn("anthropic/claude-made-up-9", budget.SUGGESTED_PRICES)

    def test_models_set_refuses_typed_prices_for_a_job_that_is_not_moving_and_changes_nothing(self) -> None:
        self.mark_models_ready()
        state = (self.prefix / "etc/lares/budget-setup.json").read_text()
        code, output = self.run_command("models-set", "--yes", "--utility-model", "anthropic/claude-sonnet-5-5", "--gate-prices", "1,2,3,4")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertIn("--gate-prices", output)
        self.assertIn("Nothing was changed.", output)
        self.assertEqual((self.prefix / "etc/lares/budget-setup.json").read_text(), state)
        self.assertEqual(self.keeper.actions(), [])

    NOT_COUNTED = ("models-set", "--gate-model", "anthropic/claude-made-up-9", "--gate-not-counted")

    def test_models_set_not_counted_warns_and_needs_the_typed_confirmation(self) -> None:
        self.mark_models_ready()
        self.replacement_sequence(self.replacement(team="current"))
        with mock.patch("builtins.input", side_effect=["not counted", "y"]):
            code, output = self.run_command(*self.NOT_COUNTED)
        self.assertEqual(code, 0, output)
        self.assertIn("does not limit or count the spending of the gate job", output)
        self.assertIn("can spend any amount", output)
        self.assertIn("NOT COUNTED. Spending for this job is not limited or counted.", output)
        sent = json.loads((self.prefix / "last-policy-request.json").read_text())
        self.assertEqual(sent["notCounted"], ["lares-gate"])
        self.assertNotIn("lares-gate", sent.get("aliasPrices", {}))
        saved = json.loads((self.prefix / "etc/lares/budget-setup.json").read_text())
        self.assertEqual(saved["notCounted"], ["lares-gate"])
        self.assertNotIn("lares-gate", saved["aliasPrices"])
        self.assertIn("LARES_MODEL_GATE=anthropic/claude-made-up-9\n", (self.prefix / "etc/lares/installation.env").read_text())
        self.assertNotIn("anthropic/claude-made-up-9", budget.SUGGESTED_PRICES)

    def test_models_set_not_counted_is_never_accepted_by_yes_alone_or_a_wrong_answer(self) -> None:
        self.mark_models_ready()
        state = (self.prefix / "etc/lares/budget-setup.json").read_text()
        env = (self.prefix / "etc/lares/installation.env").read_text()
        code, output = self.run_command(*self.NOT_COUNTED, "--yes")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertIn("--yes does not accept Not counted", output)
        self.assertIn("does not limit or count the spending of the gate job", output)
        with mock.patch("builtins.input", side_effect=["yes"]):
            code, output = self.run_command(*self.NOT_COUNTED)
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertIn("Nothing was changed.", output)
        self.assertEqual(((self.prefix / "etc/lares/budget-setup.json").read_text(), (self.prefix / "etc/lares/installation.env").read_text()), (state, env))
        # Only the read-only policy build ran: nothing was restarted and no key was touched.
        self.assertEqual(self.keeper.actions(), [])
        self.assertFalse(self.called("up -d"))

    def test_models_set_not_counted_with_the_explicit_flag_runs_without_a_prompt(self) -> None:
        self.mark_models_ready()
        self.replacement_sequence(self.replacement(team="current"))
        code, output = self.run_command(*self.NOT_COUNTED, "--yes", "--confirm-not-counted")
        self.assertEqual(code, 0, output)
        self.assertEqual(json.loads((self.prefix / "etc/lares/budget-setup.json").read_text())["notCounted"], ["lares-gate"])

    def test_models_set_not_counted_refuses_what_cannot_be_applied_and_changes_nothing(self) -> None:
        self.mark_models_ready()
        state = (self.prefix / "etc/lares/budget-setup.json").read_text()
        for flags, words in (
                (("--utility-model", "anthropic/claude-sonnet-5-5", "--gate-not-counted"), "--gate-not-counted"),
                (("--gate-model", "anthropic/claude-made-up-9", "--gate-not-counted", "--gate-prices", "1,2,3,4"), "either given prices or not counted"),
                (("--gate-model", "anthropic/claude-opus-5", "--gate-not-counted"), "same model as the main one")):
            code, output = self.run_command("models-set", "--yes", "--confirm-not-counted", *flags)
            self.assertEqual(code, budget.EX_REFUSED, output)
            self.assertIn(words, output)
            self.assertIn("Nothing was changed.", output)
        self.assertEqual((self.prefix / "etc/lares/budget-setup.json").read_text(), state)
        self.assertEqual(self.keeper.actions(), [])

    def test_models_set_keeps_not_counted_for_a_job_that_stays_and_other_jobs_prices_unchanged(self) -> None:
        self.mark_models_ready()
        path = self.prefix / "etc/lares/budget-setup.json"
        self.replacement_sequence(self.replacement(team="current"))
        code, output = self.run_command(*self.NOT_COUNTED, "--yes", "--confirm-not-counted", "--utility-model", "anthropic/claude-sonnet-5-5")
        self.assertEqual(code, 0, output)
        priced = json.loads(path.read_text())["aliasPrices"]["lares-utility"]
        self.replacement_sequence(self.replacement(team="current"))
        # Moving only the writer: the gate stays not counted without being asked or confirmed again, the utility keeps its prices.
        code, output = self.run_command("models-set", "--yes", "--writer-model", "anthropic/claude-sonnet-4-6", "--gate-model", "anthropic/claude-made-up-9",
                                        "--utility-model", "anthropic/claude-sonnet-5-5")
        self.assertEqual(code, 0, output)
        saved = json.loads(path.read_text())
        self.assertEqual(saved["notCounted"], ["lares-gate"])
        self.assertEqual(saved["aliasPrices"]["lares-utility"], priced)
        self.assertEqual(saved["aliasPrices"]["lares-writer"], budget.SUGGESTED_PRICES["anthropic/claude-sonnet-4-6"])
        self.assertNotIn("WARNING", output)

    def test_models_set_moving_a_not_counted_job_to_a_priced_model_counts_it_again(self) -> None:
        self.mark_models_ready()
        path = self.prefix / "etc/lares/budget-setup.json"
        self.replacement_sequence(self.replacement(team="current"))
        self.assertEqual(self.run_command(*self.NOT_COUNTED, "--yes", "--confirm-not-counted")[0], 0)
        self.replacement_sequence(self.replacement(team="current"))
        code, output = self.run_command("models-set", "--yes", "--gate-model", "anthropic/claude-sonnet-5-5")
        self.assertEqual(code, 0, output)
        saved = json.loads(path.read_text())
        self.assertEqual(saved["notCounted"], [])
        self.assertEqual(saved["aliasPrices"]["lares-gate"], budget.SUGGESTED_PRICES["anthropic/claude-sonnet-5-5"])

    def test_models_set_moves_utility_and_gate_rewrites_the_gateway_config_and_restarts_only_the_gateway(self) -> None:
        self.mark_models_ready()
        self.replacement_sequence(self.replacement(team="current"))
        code, output = self.run_command("models-set", "--yes", "--utility-model", "anthropic/claude-sonnet-5-5", "--gate-model", "anthropic/claude-sonnet-5-5")
        self.assertEqual(code, 0, output)
        env = (self.prefix / "etc/lares/installation.env").read_text()
        self.assertIn("LARES_MODEL_UTILITY=anthropic/claude-sonnet-5-5\n", env)
        self.assertIn("LARES_MODEL_GATE=anthropic/claude-sonnet-5-5\n", env)
        sent = json.loads((self.prefix / "last-policy-request.json").read_text())
        self.assertEqual(sent["purposeModels"], {"utility": "anthropic/claude-sonnet-5-5", "gate": "anthropic/claude-sonnet-5-5"})
        self.assertEqual(sent["prices"], {"input": "5", "output": "25", "cacheRead": "0.5", "cacheWrite": "6.25"})
        self.assertEqual(sent["installationLimit"], "100")
        self.assertTrue(json.loads((self.prefix / "stage-request.json").read_text())["acceptModelChange"])
        self.assertEqual((self.prefix / "etc/lares/litellm-config.yaml").read_text(), "staged-config\n")
        self.assertEqual((self.prefix / "opt/lares/compose.yaml").read_text(), "services: {staged: true}\n")
        self.assertEqual((self.prefix / "etc/lares/keeper.env").read_text(), self.env_text)
        saved = json.loads((self.prefix / "etc/lares/budget-setup.json").read_text())
        self.assertNotIn("modelsChange", saved)
        self.assertEqual(set(saved["aliasPrices"]), {"lares-utility", "lares-gate"})
        self.assertTrue(self.called("up -d --force-recreate lares-gateway"))
        # The keeper holds the policy as a single-file mount, so it is recreated to read the new file.
        self.assertTrue(self.called("up -d --force-recreate lares-keeper"))
        self.assertIn("budget.replacement-status", self.keeper.actions())
        self.assertIn("utility runs anthropic/claude-sonnet-5-5", output)

    def test_models_set_does_not_restart_the_gateway_when_its_log_cannot_be_saved(self) -> None:
        self.mark_models_ready()
        self.replacement_sequence(self.replacement(team="current"))
        failed = subprocess.CompletedProcess([], 1, "", "no such service")
        with mock.patch.object(budget.Installation, "stack_compose", return_value=failed):
            code, output = self.run_command("models-set", "--yes", "--utility-model", "anthropic/claude-sonnet-5-5")
        self.assertNotEqual(code, 0, output)
        self.assertIn("log could not be read", output)
        self.assertFalse(self.called("--force-recreate"))

    def test_models_set_does_not_restart_the_keeper_when_its_log_cannot_be_saved(self) -> None:
        self.mark_models_ready()
        self.replacement_sequence(self.replacement(team="current"))
        failed = subprocess.CompletedProcess([], 1, "", "no such service")
        real = budget.Installation.keeper_compose

        def keeper_compose(installation: object, *arguments: str) -> subprocess.CompletedProcess[str]:
            return failed if arguments and arguments[0] == "logs" else real(installation, *arguments)

        with mock.patch.object(budget.Installation, "keeper_compose", keeper_compose):
            code, output = self.run_command("models-set", "--yes", "--utility-model", "anthropic/claude-sonnet-5-5")
        self.assertNotEqual(code, 0, output)
        self.assertIn("keeper's log could not be read", output)
        self.assertFalse(self.called("--force-recreate lares-keeper"))

    def test_models_set_stays_pending_when_the_key_move_stops_before_it_is_recorded(self) -> None:
        self.mark_models_ready()
        self.replacement_sequence(self.replacement(team="current"))
        with mock.patch.object(budget, "replace_keys", side_effect=budget.Stop("stopped")):
            code, output = self.run_command("models-set", "--yes", "--utility-model", "anthropic/claude-sonnet-5-5")
        self.assertNotEqual(code, 0, output)
        saved = json.loads((self.prefix / "etc/lares/budget-setup.json").read_text())
        self.assertEqual(saved["modelsChange"], {"models": {"utility": "anthropic/claude-sonnet-5-5"}, "keysStarted": True})
        # The same command again does not say "nothing to do": it carries on and moves the keys.
        code, output = self.run_command("models-set", "--yes", "--utility-model", "anthropic/claude-sonnet-5-5")
        self.assertEqual(code, 0, output)
        self.assertNotIn("already run", output)
        self.assertIn("budget.replacement-status", self.keeper.actions())

    def test_models_set_keeps_the_confirmed_prices_when_a_stopped_change_is_resumed(self) -> None:
        self.mark_models_ready()
        self.replacement_sequence(self.replacement(team="current"))
        with mock.patch.object(budget, "write_model_settings", side_effect=budget.Stop("stopped")):
            code, output = self.run_command("models-set", "--yes", "--utility-model", "anthropic/claude-sonnet-5-5")
        self.assertNotEqual(code, 0, output)
        path = self.prefix / "etc/lares/budget-setup.json"
        saved = json.loads(path.read_text())
        self.assertEqual(saved["modelsChange"], {"models": {"utility": "anthropic/claude-sonnet-5-5"}})
        custom = {"input": "3", "output": "15", "cacheRead": "0.3", "cacheWrite": "3.75"}
        saved["aliasPrices"]["lares-utility"] = custom
        path.write_text(json.dumps(saved))
        code, output = self.run_command("models-set", "--yes", "--utility-model", "anthropic/claude-sonnet-5-5")
        self.assertEqual(code, 0, output)
        self.assertEqual(json.loads(path.read_text())["aliasPrices"]["lares-utility"], custom)

    def test_models_set_resumes_a_stopped_change_to_a_typed_price_model_without_the_price_flag(self) -> None:
        self.mark_models_ready()
        self.replacement_sequence(self.replacement(team="current"))
        with mock.patch.object(budget, "write_model_settings", side_effect=budget.Stop("stopped")):
            code, output = self.run_command("models-set", "--yes", "--gate-model", "anthropic/not-in-the-table",
                                            "--gate-prices", "2,8,0.2,2.5")
        self.assertNotEqual(code, 0, output)
        path = self.prefix / "etc/lares/budget-setup.json"
        typed = json.loads(path.read_text())["aliasPrices"]["lares-gate"]
        code, output = self.run_command("models-set", "--yes", "--gate-model", "anthropic/not-in-the-table")
        self.assertEqual(code, 0, output)
        self.assertEqual(json.loads(path.read_text())["aliasPrices"]["lares-gate"], typed)

    def test_models_set_applies_prices_typed_again_when_a_stopped_change_is_resumed(self) -> None:
        self.mark_models_ready()
        self.replacement_sequence(self.replacement(team="current"))
        with mock.patch.object(budget, "write_model_settings", side_effect=budget.Stop("stopped")):
            code, output = self.run_command("models-set", "--yes", "--gate-model", "anthropic/not-in-the-table",
                                            "--gate-prices", "0.2,0.8,0.02,0.25")
        self.assertNotEqual(code, 0, output)
        code, output = self.run_command("models-set", "--yes", "--gate-model", "anthropic/not-in-the-table",
                                        "--gate-prices", "2,8,0.2,2.5")
        self.assertEqual(code, 0, output)
        saved = json.loads((self.prefix / "etc/lares/budget-setup.json").read_text())
        self.assertEqual(saved["aliasPrices"]["lares-gate"], {"input": "2", "output": "8", "cacheRead": "0.2", "cacheWrite": "2.5"})

    def test_models_set_resume_with_typed_prices_still_asks_unless_told_yes(self) -> None:
        self.mark_models_ready()
        self.replacement_sequence(self.replacement(team="current"))
        with mock.patch.object(budget, "write_model_settings", side_effect=budget.Stop("stopped")):
            self.run_command("models-set", "--yes", "--gate-model", "anthropic/not-in-the-table", "--gate-prices", "0.2,0.8,0.02,0.25")
        path = self.prefix / "etc/lares/budget-setup.json"
        before = path.read_text()
        with mock.patch.object(budget, "input", return_value="n", create=True):
            code, output = self.run_command("models-set", "--gate-model", "anthropic/not-in-the-table", "--gate-prices", "2,8,0.2,2.5")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertEqual(path.read_text(), before)

    def first_gate_prices(self) -> tuple[Path, str]:
        self.mark_models_ready()
        self.replacement_sequence(self.replacement(team="current"))
        code, output = self.run_command("models-set", "--yes", "--gate-model", "anthropic/not-in-the-table", "--gate-prices", "0.2,0.8,0.02,0.25")
        self.assertEqual(code, 0, output)
        path = self.prefix / "etc/lares/budget-setup.json"
        return path, path.read_text()

    def test_models_set_refuses_new_prices_for_a_job_that_stays_while_another_moves(self) -> None:
        path, before = self.first_gate_prices()
        code, output = self.run_command("models-set", "--yes", "--utility-model", "anthropic/claude-sonnet-5-5",
                                        "--gate-model", "anthropic/not-in-the-table", "--gate-prices", "2,8,0.2,2.5")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertIn("Nothing was changed", output)
        self.assertEqual(path.read_text(), before)

    def test_models_set_refuses_new_prices_for_the_model_a_job_already_runs(self) -> None:
        path, before = self.first_gate_prices()
        code, output = self.run_command("models-set", "--yes", "--gate-model", "anthropic/not-in-the-table", "--gate-prices", "2,8,0.2,2.5")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertNotIn("already run those", output)
        self.assertIn("were not used", output)
        self.assertEqual(path.read_text(), before)

    def test_models_set_refuses_typed_prices_for_a_job_on_the_main_model(self) -> None:
        self.mark_models_ready()
        env = self.prefix / "etc/lares/installation.env"
        main = dict(line.split("=", 1) for line in env.read_text().splitlines() if "=" in line)["LARES_MODEL"]
        path = self.prefix / "etc/lares/budget-setup.json"
        before = (env.read_text(), path.read_text())
        code, output = self.run_command("models-set", "--yes", "--gate-model", main, "--gate-prices", "7,35,0.7,8.75")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertIn("same model as the main one", output)
        self.assertEqual((env.read_text(), path.read_text()), before)

    def test_models_set_refuses_different_prices_once_the_keys_are_made_and_says_how_to_finish(self) -> None:
        self.mark_models_ready()
        self.replacement_sequence(self.replacement(team="current"))
        with mock.patch.object(budget, "replace_keys", side_effect=budget.Stop("stopped")):
            self.run_command("models-set", "--yes", "--gate-model", "anthropic/not-in-the-table", "--gate-prices", "0.2,0.8,0.02,0.25")
        path = self.prefix / "etc/lares/budget-setup.json"
        before = path.read_text()
        self.assertTrue(json.loads(before)["modelsChange"]["keysStarted"])
        self.keeper.requests.clear()
        code, output = self.run_command("models-set", "--yes", "--gate-model", "anthropic/not-in-the-table", "--gate-prices", "2,8,0.2,2.5")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertIn("without --gate-prices", output)
        self.assertEqual(path.read_text(), before)
        self.assertEqual(self.keeper.actions(), [])
        # Without price flags the same change still finishes, on the prices saved.
        code, output = self.run_command("models-set", "--yes", "--gate-model", "anthropic/not-in-the-table")
        self.assertEqual(code, 0, output)
        self.assertEqual(json.loads(path.read_text())["aliasPrices"]["lares-gate"]["input"], "0.2")

    def test_models_set_keeps_the_saved_prices_of_a_job_that_stays_on_an_owner_priced_model(self) -> None:
        path, _ = self.first_gate_prices()
        code, output = self.run_command("models-set", "--yes", "--utility-model", "anthropic/claude-sonnet-5-5",
                                        "--gate-model", "anthropic/not-in-the-table")
        self.assertNotIn("not in the price table", output)
        self.assertEqual(code, 0, output)
        self.assertEqual(json.loads(path.read_text())["aliasPrices"]["lares-gate"]["input"], "0.2")

    def test_models_set_says_already_in_use_when_the_typed_prices_are_the_saved_ones(self) -> None:
        path, before = self.first_gate_prices()
        code, output = self.run_command("models-set", "--yes", "--gate-model", "anthropic/not-in-the-table", "--gate-prices", "0.2,0.8,0.02,0.25")
        self.assertEqual(code, 0, output)
        self.assertIn("already run those", output)
        self.assertEqual(path.read_text(), before)

    def test_models_set_moves_a_job_back_to_a_main_model_that_is_not_in_the_price_table(self) -> None:
        self.mark_models_ready()
        env = self.prefix / "etc/lares/installation.env"
        env.write_text(env.read_text().replace("LARES_MODEL=anthropic/claude-opus-5", "LARES_MODEL=anthropic/not-in-the-table")
                       + "LARES_MODEL_GATE=anthropic/claude-sonnet-5-5\n")
        self.replacement_sequence(self.replacement(team="current"))
        code, output = self.run_command("models-set", "--yes", "--gate-model", "anthropic/not-in-the-table")
        self.assertNotIn("not in the price table", output)

    def test_models_set_asks_before_anything_changes_and_stops_on_no(self) -> None:
        self.mark_models_ready()
        env = self.prefix / "etc/lares/installation.env"
        before = env.read_text()
        with mock.patch.object(budget, "input", return_value="n", create=True):
            code, output = self.run_command("models-set", "--utility-model", "anthropic/claude-sonnet-5-5")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertEqual(env.read_text(), before)
        self.assertFalse(self.called("up -d"))

    # budget replace-keys

    NEW_HASH = "c" * 64

    def replacement(self, **overrides: object) -> dict:
        value = {"capabilityHash": self.NEW_HASH, "policyDigest": "d" * 64, "team": "old", "refusal": None, "toSwitchOff": [], "callsUnderWay": 0,
                 "cleanupPending": 0, "unsettled": 0, "toIssue": [], "toActivate": []}
        value.update(overrides)
        return value

    def replacement_sequence(self, *answers: dict) -> None:
        """Each status request gets the next answer; the last one repeats."""
        queue = list(answers)
        self.keeper.answers["budget.replacement-status"] = lambda request: ok(queue.pop(0) if len(queue) > 1 else queue[0])

    def owner_identity(self, *aliases: str) -> dict:
        return {"agent": "chief", "incarnation": INCARNATION, "memberId": OWNER, "aliases": list(aliases or ["lares-brain"])}

    def test_replace_keys_switches_off_moves_the_team_makes_the_keys_again_and_starts_the_running_agent(self) -> None:
        self.mark_setup_done()
        identity = self.owner_identity("lares-brain", "lares-utility")
        self.replacement_sequence(self.replacement(toSwitchOff=[identity]), self.replacement(cleanupPending=1), self.replacement(),
                                  self.replacement(team="current", toIssue=[identity]), self.replacement(team="current"))
        self.keeper.answers["definition.get"] = ok({"runtime": {"running": True}})
        self.keeper.answers["budget.agent-start-status"] = ok(status(agent={"model": "lares-brain", "incarnation": INCARNATION}))
        self.keeper.answers["budget.cleanup-native"] = ok({"status": "complete", "remaining": 0})
        self.keeper.answers["definition.list"] = ok([{"name": "chief", "hash": "h" * 64, "status": "valid"}])
        self.keeper.answers["definition.reconcile"] = ok({"running": True, "healthy": True})
        code, output = self.run_command("replace-keys", "--yes")
        self.assertEqual(code, 0, output)
        self.assertEqual(self.keeper.actions(), [
            "budget.replacement-status", "definition.get", "budget.retire-replaced-keys",
            "budget.replacement-status", "budget.cleanup-native", "budget.replacement-status",
            "budget.move-team", "budget.replacement-status",
            "budget.agent-start-status", "budget.provision-native", "budget.activate-native", "budget.provision-native", "budget.activate-native",
            "budget.replacement-status", "definition.list", "budget.agent-start-status", "budget.replacement-status", "definition.reconcile",
            "budget.replacement-status"])
        provisions = [request["input"] for request in self.keeper.requests if request["action"] == "budget.provision-native"]
        # The agent's own model name first, then the owner's other one; each a new key, never an old binding id.
        self.assertEqual([entry["purposeAlias"] for entry in provisions], ["lares-brain", "lares-utility"])
        self.assertEqual(len({entry["bindingId"] for entry in provisions}), 2)
        saved = json.loads((self.prefix / "etc/lares/budget-setup.json").read_text())
        self.assertNotIn("replacement", saved)
        self.assertIn("Limits and what was spent this month are unchanged.", output)
        self.assertEqual(self.docker_calls(), [])

    def test_replace_keys_changes_nothing_when_the_change_also_moves_a_limit_or_an_unchanged_jobs_price(self) -> None:
        self.mark_setup_done()
        before = (self.prefix / "etc/lares/budget-setup.json").read_text()
        self.replacement_sequence(self.replacement(toSwitchOff=[self.owner_identity()],
                                                   refusal="The reviewed policy changes the per-person limit. Only the models and their prices may change."))
        code, output = self.run_command("replace-keys", "--yes")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertIn("per-person limit", output)
        self.assertIn("Nothing was changed.", output)
        self.assertEqual(self.keeper.actions(), ["budget.replacement-status"])
        self.assertEqual((self.prefix / "etc/lares/budget-setup.json").read_text(), before)

    def test_replace_keys_after_an_interrupted_key_carries_the_same_binding_id_and_restarts_the_same_agents(self) -> None:
        self.mark_setup_done()
        identity = self.owner_identity()
        self.replacement_sequence(self.replacement(toSwitchOff=[identity]), self.replacement(), self.replacement(team="current", toIssue=[identity]))
        self.keeper.answers["definition.get"] = ok({"runtime": {"running": True}})
        self.keeper.answers["budget.agent-start-status"] = ok(status(agent={"model": "lares-brain", "incarnation": INCARNATION}))
        self.keeper.answers["budget.provision-native"] = {"ok": False, "error": "lost"}
        code, output = self.run_command("replace-keys", "--yes")
        self.assertEqual(code, budget.EX_REFUSED, output)
        first = [request["input"]["bindingId"] for request in self.keeper.requests if request["action"] == "budget.provision-native"]
        saved = json.loads((self.prefix / "etc/lares/budget-setup.json").read_text())
        self.assertEqual(saved["replacement"]["restart"], [{"name": "chief", "incarnation": INCARNATION}])
        # The second run finds the old keys already off and the team moved, and carries on with the same key.
        self.keeper.requests.clear()
        self.keeper.answers["budget.provision-native"] = ok({"state": "bound-closed"})
        self.keeper.answers["definition.get"] = ok({"runtime": {"running": False}})
        self.keeper.answers["definition.list"] = ok([{"name": "chief", "hash": "h" * 64, "status": "valid"}])
        self.keeper.answers["definition.reconcile"] = ok({"running": True, "healthy": True})
        self.replacement_sequence(self.replacement(team="current", toIssue=[identity]), self.replacement(team="current", toIssue=[identity]),
                                  self.replacement(team="current"))
        code, output = self.run_command("replace-keys", "--yes")
        self.assertEqual(code, 0, output)
        second = [request["input"]["bindingId"] for request in self.keeper.requests if request["action"] == "budget.provision-native"]
        self.assertEqual(second, first)
        self.assertNotIn("budget.retire-replaced-keys", self.keeper.actions())
        self.assertNotIn("budget.move-team", self.keeper.actions())
        # The agent that ran before the change is started again, even though this run found it stopped.
        self.assertIn("definition.reconcile", self.keeper.actions())

    def test_replace_keys_makes_no_key_when_the_policy_was_edited_after_the_team_moved(self) -> None:
        self.mark_setup_done()
        identity = self.owner_identity()
        edited = "The reviewed policy changes the prices of lares-brain, whose model did not change. Only a job whose model changed may get new prices."
        self.replacement_sequence(self.replacement(toSwitchOff=[identity]), self.replacement(), self.replacement(team="current", toIssue=[identity], refusal=edited))
        self.keeper.answers["definition.get"] = ok({"runtime": {"running": False}})
        code, output = self.run_command("replace-keys", "--yes")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertIn("No key was made", output)
        self.assertNotIn("budget.provision-native", self.keeper.actions())

    def test_replace_keys_crosses_off_each_agent_it_started_so_a_rerun_never_restarts_it_again(self) -> None:
        self.mark_setup_done()
        state_file = self.prefix / "etc/lares/budget-setup.json"
        state = json.loads(state_file.read_text())
        state["replacement"] = {"capabilityHash": self.NEW_HASH, "restart": ["first", "second"], "bindings": {}}
        state_file.write_text(json.dumps(state))
        self.replacement_sequence(self.replacement(team="current"))
        self.keeper.answers["definition.list"] = ok([{"name": "first", "hash": "h" * 64}, {"name": "second", "hash": "i" * 64}])
        self.keeper.answers["definition.reconcile"] = ok({"running": True, "healthy": True})
        # The run is cut off (Ctrl-C) while the second agent starts, after the first is running again.
        real = budget.Installation.host_action
        def cut_off(installation: object, action: str, payload: dict, *rest: object) -> object:
            if action == "definition.reconcile" and payload["name"] == "second":
                raise KeyboardInterrupt
            return real(installation, action, payload, *rest)
        with mock.patch.object(budget.Installation, "host_action", cut_off):
            code, output = self.run_command("replace-keys", "--yes")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertEqual(json.loads(state_file.read_text())["replacement"]["restart"], ["second"])
        # The next run starts only the one that did not come back.
        self.keeper.requests.clear()
        self.keeper.answers["definition.reconcile"] = ok({"running": True, "healthy": True})
        code, output = self.run_command("replace-keys", "--yes")
        self.assertEqual(code, 0, output)
        self.assertEqual([request["input"]["name"] for request in self.keeper.requests if request["action"] == "definition.reconcile"], ["second"])
        self.assertNotIn("replacement", json.loads(state_file.read_text()))

    def test_replace_keys_does_not_restart_again_an_agent_whose_restart_finished_before_the_run_was_cut_off(self) -> None:
        self.mark_setup_done()
        state_file = self.prefix / "etc/lares/budget-setup.json"
        state = json.loads(state_file.read_text())
        state["replacement"] = {"capabilityHash": self.NEW_HASH, "restart": ["first"], "bindings": {}}
        state_file.write_text(json.dumps(state))
        self.replacement_sequence(self.replacement(team="current"))
        self.keeper.answers["definition.list"] = ok([{"name": "first", "hash": "h" * 64}])
        self.keeper.answers["definition.reconcile"] = ok({"running": True, "healthy": True})
        # The restart finishes, then the run is cut off before the agent is crossed off the saved list.
        real = budget.Installation.host_action
        def cut_off(installation: object, action: str, payload: dict, *rest: object) -> object:
            answer = real(installation, action, payload, *rest)
            if action == "definition.reconcile":
                raise KeyboardInterrupt
            return answer
        with mock.patch.object(budget.Installation, "host_action", cut_off):
            code, output = self.run_command("replace-keys", "--yes")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertEqual(json.loads(state_file.read_text())["replacement"]["restart"], ["first"])
        # The next run reads the agent's state first: it runs and is healthy, so it is not restarted a second time.
        self.keeper.requests.clear()
        self.keeper.answers["definition.get"] = ok({"runtime": {"running": True, "healthy": True, "pending": False, "reason": None}})
        code, output = self.run_command("replace-keys", "--yes")
        self.assertEqual(code, 0, output)
        self.assertIn("first is already running again.", output)
        self.assertNotIn("definition.reconcile", self.keeper.actions())
        self.assertNotIn("replacement", json.loads(state_file.read_text()))

    def test_a_second_change_keeps_the_note_of_a_restart_already_sent(self) -> None:
        self.mark_setup_done()
        state_file = self.prefix / "etc/lares/budget-setup.json"
        state = json.loads(state_file.read_text())
        # An earlier change sent the restart of chief, then stopped before crossing it off; the policy then moved on to another set.
        state["replacement"] = {"capabilityHash": "b" * 64, "policyDigest": "f" * 64, "restart": ["chief"], "restarting": "chief", "bindings": {}}
        state_file.write_text(json.dumps(state))
        self.replacement_sequence(self.replacement(team="current"))
        self.keeper.answers["definition.list"] = ok([{"name": "chief", "hash": "h" * 64}])
        self.keeper.answers["definition.get"] = ok({"runtime": {"running": True, "healthy": True, "pending": False, "reason": None}})
        self.keeper.answers["definition.reconcile"] = ok({"running": True, "healthy": True})
        code, output = self.run_command("replace-keys", "--yes")
        self.assertEqual(code, 0, output)
        self.assertIn("chief is already running again.", output)
        self.assertNotIn("definition.reconcile", self.keeper.actions())

    def test_restarting_an_earlier_agent_does_not_hide_a_later_agent_whose_restart_already_finished(self) -> None:
        self.mark_setup_done()
        state_file = self.prefix / "etc/lares/budget-setup.json"
        state = json.loads(state_file.read_text())
        # An earlier run could not start first, then sent the restart of second and was cut off before crossing it off.
        state["replacement"] = {"capabilityHash": self.NEW_HASH, "restart": ["first", "second"], "restarting": ["second"], "bindings": {}}
        state_file.write_text(json.dumps(state))
        self.replacement_sequence(self.replacement(team="current"))
        self.keeper.answers["definition.list"] = ok([{"name": "first", "hash": "h" * 64}, {"name": "second", "hash": "i" * 64}])
        self.keeper.answers["definition.get"] = ok({"runtime": {"running": True, "healthy": True, "pending": False, "reason": None}})
        self.keeper.answers["definition.reconcile"] = ok({"running": True, "healthy": True})
        # first is restarted now; second's note is kept while first's is written, so second is not restarted a second time.
        real = budget.Installation.save_state
        notes: list[object] = []
        def watch(installation: object, saved: dict) -> object:
            notes.append(json.loads(json.dumps((saved.get("replacement") or {}).get("restarting"))))
            return real(installation, saved)
        with mock.patch.object(budget.Installation, "save_state", watch):
            code, output = self.run_command("replace-keys", "--yes")
        self.assertEqual(code, 0, output)
        self.assertEqual([request["input"]["name"] for request in self.keeper.requests if request["action"] == "definition.reconcile"], ["first"])
        self.assertIn("second is already running again.", output)
        self.assertIn(["second", "first"], notes)
        self.assertNotIn("replacement", json.loads(state_file.read_text()))

    def test_replace_keys_sends_the_restart_again_when_the_agent_is_not_running_after_a_cut_off_run(self) -> None:
        self.mark_setup_done()
        state_file = self.prefix / "etc/lares/budget-setup.json"
        state = json.loads(state_file.read_text())
        state["replacement"] = {"capabilityHash": self.NEW_HASH, "restart": ["first"], "restarting": "first", "bindings": {}}
        state_file.write_text(json.dumps(state))
        self.replacement_sequence(self.replacement(team="current"))
        self.keeper.answers["definition.list"] = ok([{"name": "first", "hash": "h" * 64}])
        self.keeper.answers["definition.get"] = ok({"runtime": {"running": False, "healthy": None, "pending": False, "reason": None}})
        self.keeper.answers["definition.reconcile"] = ok({"running": True, "healthy": True})
        code, output = self.run_command("replace-keys", "--yes")
        self.assertEqual(code, 0, output)
        self.assertEqual([request["input"]["name"] for request in self.keeper.requests if request["action"] == "definition.reconcile"], ["first"])
        self.assertNotIn("replacement", json.loads(state_file.read_text()))

    def test_replace_keys_starts_no_agent_when_the_policy_changed_after_the_last_key(self) -> None:
        self.mark_setup_done()
        identity = self.owner_identity()
        drift = "The reviewed policy changed after some keys were made under it. Put it back as it was when those keys were made."
        self.replacement_sequence(self.replacement(toSwitchOff=[identity]), self.replacement(), self.replacement(team="current", toIssue=[identity]),
                                  self.replacement(team="current", refusal=drift))
        self.keeper.answers["definition.get"] = ok({"runtime": {"running": True}})
        self.keeper.answers["budget.agent-start-status"] = ok(status(agent={"model": "lares-brain", "incarnation": INCARNATION}))
        code, output = self.run_command("replace-keys", "--yes")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertIn("No agent was started again", output)
        self.assertNotIn("definition.reconcile", self.keeper.actions())
        self.assertIn("replacement", json.loads((self.prefix / "etc/lares/budget-setup.json").read_text()))

    def test_replace_keys_restarts_no_agent_when_the_policy_changed_after_the_last_check(self) -> None:
        self.mark_setup_done()
        state_file = self.prefix / "etc/lares/budget-setup.json"
        state = json.loads(state_file.read_text())
        state["replacement"] = {"capabilityHash": self.NEW_HASH, "policyDigest": "d" * 64, "restart": ["first"], "bindings": {}}
        state_file.write_text(json.dumps(state))
        # Every key is made under the confirmed policy; the file is edited just before the agent is restarted.
        # Status reads: the start, the cleanup check, after the last key, then right before the restart.
        self.replacement_sequence(self.replacement(team="current"), self.replacement(team="current"), self.replacement(team="current"),
                                  self.replacement(team="current", policyDigest="e" * 64))
        self.keeper.answers["definition.list"] = ok([{"name": "first", "hash": "h" * 64}])
        self.keeper.answers["definition.reconcile"] = ok({"running": True, "healthy": True})
        code, output = self.run_command("replace-keys", "--yes")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertIn("The reviewed spending policy changed after you confirmed this change", output)
        self.assertNotIn("definition.reconcile", self.keeper.actions())
        self.assertEqual(json.loads(state_file.read_text())["replacement"]["restart"], ["first"])

    def test_replace_keys_is_not_called_finished_when_the_policy_changed_during_the_last_restart(self) -> None:
        self.mark_setup_done()
        state_file = self.prefix / "etc/lares/budget-setup.json"
        state = json.loads(state_file.read_text())
        state["replacement"] = {"capabilityHash": self.NEW_HASH, "policyDigest": "d" * 64, "restart": ["first"], "bindings": {}}
        state_file.write_text(json.dumps(state))
        # Status reads: the start, the cleanup check, after the last key, right before the restart, then once it is done.
        self.replacement_sequence(self.replacement(team="current"), self.replacement(team="current"), self.replacement(team="current"),
                                  self.replacement(team="current"), self.replacement(team="current", policyDigest="e" * 64))
        self.keeper.answers["definition.list"] = ok([{"name": "first", "hash": "h" * 64}])
        self.keeper.answers["definition.reconcile"] = ok({"running": True, "healthy": True})
        code, output = self.run_command("replace-keys", "--yes")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertIn("The reviewed spending policy changed after you confirmed this change", output)
        self.assertIn("definition.reconcile", self.keeper.actions())
        self.assertNotIn("Every spending key is on the new model set", output)
        self.assertIn("replacement", json.loads(state_file.read_text()))

    def test_replace_keys_saves_nothing_until_the_owner_says_yes(self) -> None:
        self.mark_setup_done()
        before = (self.prefix / "etc/lares/budget-setup.json").read_text()
        self.replacement_sequence(self.replacement(toSwitchOff=[self.owner_identity()]))
        self.keeper.answers["definition.get"] = ok({"runtime": {"running": True}})
        with mock.patch("builtins.input", side_effect=EOFError):
            code, output = self.run_command("replace-keys")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertEqual((self.prefix / "etc/lares/budget-setup.json").read_text(), before)
        self.assertNotIn("budget.retire-replaced-keys", self.keeper.actions())
        # The next run asks again instead of carrying on.
        with mock.patch("builtins.input", return_value="n") as asked:
            code, output = self.run_command("replace-keys")
        asked.assert_called_once_with("Move their keys now? [y/N] ")
        self.assertIn("Nothing was changed.", output)
        self.assertNotIn("budget.retire-replaced-keys", self.keeper.actions())

    def test_replace_keys_never_calls_it_done_while_the_team_is_still_on_an_older_model_set(self) -> None:
        self.mark_setup_done()
        identity = self.owner_identity()
        self.replacement_sequence(self.replacement(toSwitchOff=[identity]), self.replacement(), self.replacement(team="current", toIssue=[identity]),
                                  self.replacement(team="old"))
        self.keeper.answers["definition.get"] = ok({"runtime": {"running": True}})
        self.keeper.answers["budget.agent-start-status"] = ok(status(agent={"model": "lares-brain", "incarnation": INCARNATION}))
        code, output = self.run_command("replace-keys", "--yes")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertNotIn("definition.reconcile", self.keeper.actions())
        self.assertIn("replacement", json.loads((self.prefix / "etc/lares/budget-setup.json").read_text()))

    def test_replace_keys_makes_keys_only_under_the_policy_the_owner_confirmed(self) -> None:
        self.mark_setup_done()
        identity = self.owner_identity()
        self.replacement_sequence(self.replacement(toSwitchOff=[identity]), self.replacement(), self.replacement(team="current", toIssue=[identity]),
                                  self.replacement(team="current"))
        self.keeper.answers["definition.get"] = ok({"runtime": {"running": False}})
        self.keeper.answers["budget.agent-start-status"] = ok(status(agent={"model": "lares-brain", "incarnation": INCARNATION}))
        code, output = self.run_command("replace-keys", "--yes")
        self.assertEqual(code, 0, output)
        for action in ("budget.retire-replaced-keys", "budget.move-team", "budget.provision-native", "budget.activate-native"):
            sent = next(request["input"] for request in self.keeper.requests if request["action"] == action)
            self.assertEqual(sent["expectedPolicyDigest"], "d" * 64, action)

    def test_replace_keys_switches_on_a_key_made_earlier_only_under_the_policy_the_owner_confirmed(self) -> None:
        self.mark_setup_done()
        made = {"bindingId": "b9", "credentialGeneration": "0", "agent": "chief", "alias": "lares-brain"}
        self.replacement_sequence(self.replacement(team="current", toActivate=[made]), self.replacement(team="current", toActivate=[made]),
                                  self.replacement(team="current"))
        self.keeper.answers["definition.get"] = ok({"runtime": {"running": False}})
        code, output = self.run_command("replace-keys", "--yes")
        self.assertEqual(code, 0, output)
        sent = next(request["input"] for request in self.keeper.requests if request["action"] == "budget.activate-native")
        self.assertEqual(sent, {"bindingId": "b9", "credentialGeneration": "0", "expectedPolicyDigest": "d" * 64})

    def test_replace_keys_stops_when_the_policy_changed_since_the_owner_confirmed(self) -> None:
        self.mark_setup_done()
        identity = self.owner_identity()
        edited = self.replacement(team="current", toIssue=[identity])
        edited["policyDigest"] = "e" * 64
        self.replacement_sequence(self.replacement(toSwitchOff=[identity]), self.replacement(), edited)
        self.keeper.answers["definition.get"] = ok({"runtime": {"running": True}})
        code, output = self.run_command("replace-keys", "--yes")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertIn("changed after you confirmed", output)
        self.assertNotIn("budget.provision-native", self.keeper.actions())
        self.assertEqual(json.loads((self.prefix / "etc/lares/budget-setup.json").read_text())["replacement"]["policyDigest"], "d" * 64)

    def test_a_second_change_mid_run_keeps_the_agents_saved_to_start_again(self) -> None:
        self.mark_setup_done()
        state_file = self.prefix / "etc/lares/budget-setup.json"
        state = json.loads(state_file.read_text())
        state["replacement"] = {"capabilityHash": "b" * 64, "policyDigest": "f" * 64, "restart": ["chief"], "bindings": {}}
        state_file.write_text(json.dumps(state))
        # The policy now names yet another model set; no key is left on to switch off.
        self.replacement_sequence(self.replacement(team="old"))
        with mock.patch.object(budget, "REPLACE_CLEANUP_TRIES", 1):
            self.run_command("replace-keys", "--yes")
        self.assertEqual(json.loads(state_file.read_text())["replacement"]["restart"], ["chief"])
        self.assertEqual(json.loads(state_file.read_text())["replacement"]["capabilityHash"], self.NEW_HASH)

    def test_replace_keys_goes_on_when_the_last_cleanup_try_deleted_the_last_old_key(self) -> None:
        self.mark_setup_done()
        identity = self.owner_identity()
        # Two old keys left at the gateway and two tries: each try deletes one, so the last try finishes the cleanup.
        self.replacement_sequence(self.replacement(toSwitchOff=[identity]), self.replacement(cleanupPending=2),
                                  self.replacement(cleanupPending=1), self.replacement(), self.replacement(team="current"))
        self.keeper.answers["budget.cleanup-native"] = ok({"status": "pending", "remaining": 1})
        self.keeper.answers["definition.get"] = ok({"runtime": {"running": False}})
        with mock.patch.object(budget, "REPLACE_CLEANUP_TRIES", 2):
            code, output = self.run_command("replace-keys", "--yes")
        self.assertEqual(code, 0, output)
        self.assertNotIn("has not confirmed every old key", output)
        self.assertEqual(self.keeper.actions().count("budget.cleanup-native"), 2)
        self.assertIn("budget.move-team", self.keeper.actions())

    def test_agent_start_waits_while_a_change_of_the_models_is_unfinished(self) -> None:
        self.mark_setup_done()
        state_file = self.prefix / "etc/lares/budget-setup.json"
        state = json.loads(state_file.read_text())
        state["replacement"] = {"capabilityHash": self.NEW_HASH, "restart": [], "bindings": {}}
        state_file.write_text(json.dumps(state))
        code, output = self.run_command("agent-start", "my-agent")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertIn("replace-keys first", output)
        self.assertEqual(self.keeper.actions(), [])

    def test_replace_keys_switches_nothing_off_when_the_key_store_has_no_room(self) -> None:
        self.mark_setup_done()
        full = "The spending-key store has no room for 1 new key (it holds 128 of 128 records). Nothing was changed."
        self.replacement_sequence(self.replacement(toSwitchOff=[self.owner_identity()], capacityRefusal=full))
        self.keeper.answers["definition.get"] = ok({"runtime": {"running": True}})
        code, output = self.run_command("replace-keys", "--yes")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertIn("no room", output)
        self.assertNotIn("budget.retire-replaced-keys", self.keeper.actions())

    def test_replace_keys_does_not_move_the_team_when_the_keys_still_to_make_would_not_fit(self) -> None:
        self.mark_setup_done()
        full = "The spending-key store has no room for 1 new key (it holds 128 of 128 records). Nothing was changed."
        self.replacement_sequence(self.replacement(team="old", capacityRefusal=full))
        code, output = self.run_command("replace-keys", "--yes")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertIn("no room", output)
        self.assertNotIn("budget.move-team", self.keeper.actions())

    def test_replace_keys_makes_no_key_when_the_store_has_no_room_after_the_team_moved(self) -> None:
        self.mark_setup_done()
        identity = self.owner_identity()
        full = "The spending-key store has no room for 1 new key (it holds 128 of 128 records). Nothing was changed."
        # A run after an interruption: the team is already on the new model set, and the store filled up meanwhile.
        self.replacement_sequence(self.replacement(team="current", toIssue=[identity], capacityRefusal=full))
        code, output = self.run_command("replace-keys", "--yes")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertIn("no room for 1 new key", output)
        self.assertIn("No key was made", output)
        self.assertNotIn("budget.provision-native", self.keeper.actions())
        self.assertNotIn("budget.activate-native", self.keeper.actions())
        self.assertIn("replacement", json.loads((self.prefix / "etc/lares/budget-setup.json").read_text()))

    def test_replace_keys_makes_a_key_already_recorded_with_its_own_id(self) -> None:
        self.mark_setup_done()
        recorded = {"bindingId": "33333333-3333-4333-8333-333333333333", "credentialGeneration": "0"}
        identity = {**self.owner_identity(), "recorded": {"lares-brain": recorded}}
        self.replacement_sequence(self.replacement(team="current", toIssue=[identity]), self.replacement(team="current", toIssue=[identity]),
                                  self.replacement(team="current"))
        self.keeper.answers["budget.agent-start-status"] = ok(status(agent={"model": "lares-brain", "incarnation": INCARNATION}))
        code, output = self.run_command("replace-keys", "--yes")
        self.assertEqual(code, 0, output)
        provision = next(request["input"] for request in self.keeper.requests if request["action"] == "budget.provision-native")
        self.assertEqual(provision["bindingId"], recorded["bindingId"])

    def test_replace_keys_does_not_start_an_agent_that_was_made_again_under_the_same_name(self) -> None:
        self.mark_setup_done()
        state_file = self.prefix / "etc/lares/budget-setup.json"
        state = json.loads(state_file.read_text())
        state["replacement"] = {"capabilityHash": self.NEW_HASH, "restart": [{"name": "chief", "incarnation": INCARNATION}], "bindings": {}}
        state_file.write_text(json.dumps(state))
        self.replacement_sequence(self.replacement(team="current"))
        other = "22222222-2222-4222-8222-222222222222"
        self.keeper.answers["budget.agent-start-status"] = ok(status(agent={"model": "lares-brain", "incarnation": other}))
        self.keeper.answers["definition.list"] = ok([{"name": "chief", "hash": "h" * 64}])
        code, output = self.run_command("replace-keys", "--yes")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertIn("made again during this change", output)
        self.assertNotIn("definition.reconcile", self.keeper.actions())

    def test_replace_keys_says_so_and_changes_nothing_when_every_key_is_already_current(self) -> None:
        self.mark_setup_done()
        self.replacement_sequence(self.replacement(team="current"))
        code, output = self.run_command("replace-keys", "--yes")
        self.assertEqual(code, 0, output)
        self.assertIn("already on the reviewed model set", output)
        self.assertEqual(self.keeper.actions(), ["budget.replacement-status"])

    def test_replace_keys_stops_with_the_old_keys_off_when_the_gateway_cannot_confirm_them_deleted(self) -> None:
        self.mark_setup_done()
        self.replacement_sequence(self.replacement(toSwitchOff=[self.owner_identity()]), self.replacement(cleanupPending=1))
        self.keeper.answers["definition.get"] = ok({"runtime": {"running": False}})
        self.keeper.answers["budget.cleanup-native"] = ok({"status": "blocked", "remaining": None})
        code, output = self.run_command("replace-keys", "--yes")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertIn("cannot spend", output)
        self.assertNotIn("budget.move-team", self.keeper.actions())
        self.assertNotIn("budget.provision-native", self.keeper.actions())

    def test_agent_start_needs_a_finished_setup_and_a_real_name(self) -> None:
        code, output = self.run_command("agent-start", "my-agent")
        self.assertEqual(code, budget.EX_REFUSED)
        self.assertIn("budget setup", output)
        self.mark_setup_done()
        code, output = self.run_command("agent-start", "../bad")
        self.assertEqual(code, budget.EX_REFUSED)
        self.assertEqual(self.keeper.actions(), [])

    # agent import, which brings existing agent folders onto this server

    def write_agent(self, parent: Path, folder: str, name: str | None = None, role: str = "creative", **files: object) -> Path:
        path = parent / folder
        path.mkdir(parents=True)
        (path / "agent.json").write_text(files.get("agent.json") or json.dumps({"name": name or folder, "role": role, "model": "lares-brain"}))
        if files.get("duties.md") is not False:
            (path / "duties.md").write_text("Duties.\n")
        if files.get("voice.md") is not False:
            (path / "voice.md").write_text("Voice.\n")
        return path

    def import_flow(self, existing: list[str] | None = None, ceiling: int | None = 5, active: int = 0, refusals: dict | None = None) -> None:
        self.keeper.answers["definition.list"] = ok([{"name": name, "status": "valid", "hash": "a" * 64} for name in existing or []])
        self.keeper.answers["definition.capacity"] = ok({"ceiling": ceiling, "activeCount": active})
        refusals = refusals or {}
        self.keeper.answers["definition.import"] = lambda request: (
            {"ok": False, "outcome": "refused", "error": f"keeper: {refusals[request['input']['name']]}"}
            if request["input"]["name"] in refusals else ok({"name": request["input"]["name"], "hash": "c" * 64}))

    def imports(self) -> list[dict]:
        return [request["input"] for request in self.keeper.requests if request["action"] == "definition.import"]

    def test_import_one_folder_sends_its_three_files_to_the_keeper_and_writes_nothing_itself(self) -> None:
        parent = self.prefix / "from-old"
        path = self.write_agent(parent, "assistant")
        self.import_flow()
        code, output = self.run_command("agent-import", str(path), "--yes")
        self.assertEqual(code, 0, output)
        self.assertEqual(self.imports(), [{"name": "assistant", "definition": {"name": "assistant", "role": "creative", "model": "lares-brain"},
                                           "duties": "Duties.\n", "voice": "Voice.\n"}])
        self.assertIn("created  assistant", output)
        self.assertEqual(list((self.prefix / "srv/lares/agents").iterdir()), [], "the keeper writes the folder, not this command")

    def test_import_a_folder_of_folders_shows_names_roles_and_models_first(self) -> None:
        parent = self.prefix / "from-old"
        self.write_agent(parent, "first")
        self.write_agent(parent, "second", role="chief-of-staff")
        (parent / ".hidden").mkdir()
        self.import_flow()
        code, output = self.run_command("agent-import", str(parent), "--yes")
        self.assertEqual(code, 0, output)
        self.assertIn("will create  first  (creative, model lares-brain)", output)
        self.assertIn("will create  second  (chief-of-staff, model lares-brain)", output)
        self.assertEqual([item["name"] for item in self.imports()], ["first", "second"])

    def test_one_refusal_does_not_stop_the_others_and_the_summary_says_why(self) -> None:
        parent = self.prefix / "from-old"
        for name in ("alpha", "beta", "gamma"):
            self.write_agent(parent, name)
        self.write_agent(parent, "no-voice", **{"voice.md": False})
        self.write_agent(parent, "old-role", role="travel")
        self.write_agent(parent, "taken")
        self.write_agent(parent, "bad-json", **{"agent.json": "{not json"})
        self.import_flow(existing=["taken"], refusals={"beta": "[skills-within-grants] a skill can never widen access"})
        code, output = self.run_command("agent-import", str(parent), "--yes")
        self.assertEqual(code, budget.EX_REFUSED, output)
        self.assertEqual([item["name"] for item in self.imports()], ["alpha", "beta", "gamma"])
        for expected in ("created  alpha", "created  gamma", "refused  beta: [skills-within-grants] a skill can never widen access",
                         "refused  no-voice: voice.md is missing", 'refused  old-role: "travel" is a role this version of Lares no longer runs',
                         "refused  taken: an agent with that name already exists", "refused  bad-json: agent.json is not valid JSON"):
            self.assertIn(expected, output)

    def test_the_limit_is_checked_for_the_whole_batch_before_anything_is_created(self) -> None:
        parent = self.prefix / "from-old"
        for name in ("alpha", "beta", "gamma"):
            self.write_agent(parent, name)
        self.write_agent(parent, "old-role", role="travel")
        self.import_flow(ceiling=3, active=1)
        code, output = self.run_command("agent-import", str(parent), "--yes")
        self.assertEqual(code, budget.EX_REFUSED)
        self.assertIn("raise the agent limit to 4 in Settings → Advanced → Models and keys", output)
        self.assertIn("Nothing was imported", output)
        self.assertEqual(self.imports(), [])
        self.import_flow(ceiling=None)
        code, output = self.run_command("agent-import", str(parent), "--yes")
        self.assertEqual(code, budget.EX_REFUSED)
        self.assertIn("agent limit has not been set", output)
        self.assertEqual(self.imports(), [])
        self.import_flow(ceiling=4, active=1)
        self.assertEqual(self.run_command("agent-import", str(parent), "--yes")[0], budget.EX_REFUSED, "only the retired-role folder is refused")
        self.assertEqual(len(self.imports()), 3)

    def test_without_yes_it_asks_and_nothing_is_created_when_the_owner_says_no(self) -> None:
        path = self.write_agent(self.prefix / "from-old", "assistant")
        self.import_flow()
        with mock.patch.object(budget, "ask", return_value="n") as question:
            code, output = self.run_command("agent-import", str(path))
        self.assertEqual(code, 0, output)
        question.assert_called_once()
        self.assertIn("will create  assistant", output)
        self.assertIn("Nothing was imported", output)
        self.assertEqual(self.imports(), [])
        with mock.patch.object(budget, "ask", return_value="yes"):
            code, output = self.run_command("agent-import", str(path))
        self.assertEqual(code, 0, output)
        self.assertEqual([item["name"] for item in self.imports()], ["assistant"])

    def test_an_unreadable_source_stops_before_the_keeper_is_asked_to_create_anything(self) -> None:
        self.import_flow()
        code, output = self.run_command("agent-import", str(self.prefix / "missing"), "--yes")
        self.assertEqual(code, budget.EX_REFUSED)
        self.assertIn("is not a folder", output)
        empty = self.prefix / "empty"
        empty.mkdir()
        code, output = self.run_command("agent-import", str(empty), "--yes")
        self.assertEqual(code, budget.EX_REFUSED)
        self.assertIn("holds no agent folders", output)
        link = self.write_agent(self.prefix / "linked", "assistant")
        (link / "voice.md").unlink()
        (link / "voice.md").symlink_to(self.prefix / "etc/lares/installation.env")
        code, output = self.run_command("agent-import", str(link), "--yes")
        self.assertEqual(code, budget.EX_REFUSED)
        self.assertIn("voice.md is not a plain file", output)
        self.assertEqual(self.imports(), [])

    # agent provider-key

    SECRET = "sk-agent-fixture-key"

    def key_file(self, content: bytes | str | None = None, mode: int = 0o600) -> Path:
        path = self.prefix / "agent-key"
        path.unlink(missing_ok=True)
        path.write_bytes(content if isinstance(content, bytes) else (content if content is not None else self.SECRET + "\n").encode())
        path.chmod(mode)
        return path

    def key_requests(self) -> list[dict]:
        return [request for request in self.keeper.requests if request["action"].startswith("provider-key.")]

    def test_provider_key_set_sends_the_key_from_a_private_file_once_and_never_prints_it(self) -> None:
        self.keeper.answers["provider-key.set"] = ok({"name": "assistant", "revision": "r", "replaced": False})
        code, output = self.run_command("agent-provider-key", "set", "assistant", "--key-file", str(self.key_file()))
        self.assertEqual(code, 0, output)
        self.assertEqual(self.key_requests(), [{"action": "provider-key.set", "input": {"name": "assistant", "key": self.SECRET}}])
        self.assertNotIn(self.SECRET, output)
        self.assertIn("assistant now pays for its model calls with its own key", output)
        self.assertIn("spending limits still apply", output)

    def test_provider_key_set_reads_standard_input_when_the_file_is_a_dash(self) -> None:
        self.keeper.answers["provider-key.set"] = ok({})
        with mock.patch.object(sys, "stdin", io.TextIOWrapper(io.BytesIO((self.SECRET + "\r\n").encode()))):
            code, output = self.run_command("agent-provider-key", "set", "assistant", "--key-file", "-")
        self.assertEqual(code, 0, output)
        self.assertEqual(self.key_requests()[0]["input"]["key"], self.SECRET)

    def test_provider_key_set_refuses_a_key_that_is_not_one_clean_line_before_the_keeper_hears_anything(self) -> None:
        for content in (b"", b"\n", b"sk fixture\n", b"sk-one\nsk-two\n", b"sk-\xc3\xa6\n", b"sk-\x1b\n", b"k" * 4097):
            code, output = self.run_command("agent-provider-key", "set", "assistant", "--key-file", str(self.key_file(content)))
            self.assertEqual(code, budget.EX_REFUSED, content[:10])
            self.assertIn("not a usable key", output)
            self.assertNotIn("sk-one", output)
        self.assertEqual(self.key_requests(), [])
        self.keeper.answers["provider-key.set"] = ok({})
        self.assertEqual(self.run_command("agent-provider-key", "set", "assistant", "--key-file", str(self.key_file(b"k" * 4096)))[0], 0)

    def test_provider_key_set_refuses_a_file_other_users_can_read_a_link_a_missing_file_and_no_file(self) -> None:
        code, output = self.run_command("agent-provider-key", "set", "assistant", "--key-file", str(self.key_file(mode=0o644)))
        self.assertEqual(code, budget.EX_REFUSED)
        self.assertIn("can be read by other users", output)
        real = self.key_file()
        link = self.prefix / "key-link"
        link.symlink_to(real)
        self.assertEqual(self.run_command("agent-provider-key", "set", "assistant", "--key-file", str(link))[0], budget.EX_REFUSED)
        self.assertEqual(self.run_command("agent-provider-key", "set", "assistant", "--key-file", str(self.prefix / "nothing-here"))[0], budget.EX_REFUSED)
        code, output = self.run_command("agent-provider-key", "set", "assistant")
        self.assertEqual(code, budget.EX_REFUSED)
        self.assertIn("--key-file", output)
        self.assertEqual(self.key_requests(), [])

    def test_provider_key_set_tells_the_owner_when_the_keeper_refuses_and_does_not_print_the_key(self) -> None:
        self.keeper.answers["provider-key.set"] = {"ok": False, "outcome": "refused", "error": "keeper: There is no such agent."}
        code, output = self.run_command("agent-provider-key", "set", "nobody", "--key-file", str(self.key_file()))
        self.assertEqual(code, budget.EX_REFUSED)
        self.assertIn("There is no such agent", output)
        self.assertNotIn(self.SECRET, output)

    def test_provider_key_remove_says_to_revoke_the_key_at_the_provider(self) -> None:
        self.keeper.answers["provider-key.remove"] = ok({"name": "assistant", "removed": True, "revision": "r"})
        code, output = self.run_command("agent-provider-key", "remove", "assistant")
        self.assertEqual(code, 0, output)
        self.assertEqual(self.key_requests(), [{"action": "provider-key.remove", "input": {"name": "assistant"}}])
        self.assertIn("Revoke the key at your model provider", output)
        self.keeper.answers["provider-key.remove"] = ok({"name": "assistant", "removed": False, "revision": None})
        code, output = self.run_command("agent-provider-key", "remove", "assistant")
        self.assertEqual(code, 0, output)
        self.assertIn("had no key of its own", output)
        self.assertEqual(self.run_command("agent-provider-key", "remove", "assistant", "--key-file", str(self.key_file()))[0], budget.EX_REFUSED)

    # provider-key set: the installation's own key

    def installation_key(self, content: str = "sk-old-installation-key\n", mode: int = 0o440) -> Path:
        path = self.prefix / "etc/lares/secrets/model-provider-key"
        if path.exists():
            path.chmod(0o600)
            path.unlink()
        path.write_text(content)
        path.chmod(mode)
        return path

    def test_installation_key_set_replaces_the_file_keeps_its_mode_and_restarts_only_the_gateway(self) -> None:
        target = self.installation_key()
        before = target.stat()
        code, output = self.run_command("provider-key-set", "--key-file", str(self.key_file()))
        self.assertEqual(code, 0, output)
        after = target.stat()
        self.assertEqual(target.read_text(), self.SECRET + "\n")
        self.assertEqual((stat.S_IMODE(after.st_mode), after.st_uid, after.st_gid), (0o440, before.st_uid, before.st_gid))
        self.assertEqual([name for name in os.listdir(target.parent) if name != "model-provider-key"], [])
        self.assertNotIn(self.SECRET, output)
        self.assertNotIn("sk-old-installation-key", output)
        self.assertIn("The installation's provider key is replaced.", output)
        self.assertIn("Nothing else is restarted.", output)
        self.assertIn("sudo lares doctor --test-model", output)
        compose = [call for call in self.docker_calls() if call[:1] == ["compose"]]
        self.assertEqual(compose[0], ["compose", "-f", str(self.prefix / "opt/lares/compose.yaml"), "restart", "lares-gateway"])
        # Nothing else is restarted: the only other calls look at the gateway.
        self.assertEqual([call for call in self.docker_calls() if "restart" in call or "up" in call], [compose[0]])
        self.assertEqual(self.keeper.requests, [])

    def test_installation_key_set_reads_standard_input_and_refuses_a_bad_key_before_touching_anything(self) -> None:
        target = self.installation_key()
        with mock.patch.object(sys, "stdin", io.TextIOWrapper(io.BytesIO((self.SECRET + "\n").encode()))):
            code, output = self.run_command("provider-key-set", "--key-file", "-")
        self.assertEqual(code, 0, output)
        self.assertEqual(target.read_text(), self.SECRET + "\n")
        self.installation_key()
        self.log.unlink(missing_ok=True)
        for arguments in (("--key-file", str(self.key_file(b"sk one\n"))), ("--key-file", str(self.key_file(mode=0o644))), ()):
            code, output = self.run_command("provider-key-set", *arguments)
            self.assertEqual(code, budget.EX_REFUSED, arguments)
            self.assertIn("Nothing was changed.", output)
        self.assertEqual(target.read_text(), "sk-old-installation-key\n")
        self.assertEqual(self.docker_calls(), [])

    def test_installation_key_set_refuses_when_there_is_no_installed_key_file(self) -> None:
        (self.prefix / "etc/lares/secrets/model-provider-key").unlink()
        code, output = self.run_command("provider-key-set", "--key-file", str(self.key_file()))
        self.assertEqual(code, budget.EX_REFUSED)
        self.assertIn("There is no provider key file", output)
        self.assertFalse((self.prefix / "etc/lares/secrets/model-provider-key").exists())

    def test_installation_key_set_says_when_the_gateway_did_not_restart_or_stay_up(self) -> None:
        target = self.installation_key()
        os.environ["FAKE_FAIL"] = "restart lares-gateway"
        code, output = self.run_command("provider-key-set", "--key-file", str(self.key_file()))
        self.assertEqual(code, budget.EX_REFUSED)
        self.assertIn("The new key is saved, but the model gateway could not be restarted", output)
        self.assertEqual(target.read_text(), self.SECRET + "\n")
        del os.environ["FAKE_FAIL"]
        os.environ["FAKE_GATEWAY"] = "false 3"
        code, output = self.run_command("provider-key-set", "--key-file", str(self.key_file()))
        self.assertEqual(code, budget.EX_REFUSED)
        self.assertIn("The new key is saved, but the model gateway did not stay up after its restart.", output)
        self.assertNotIn("Run this command again", output)
        self.assertNotIn(self.SECRET, output)
        del os.environ["FAKE_GATEWAY"]
        with mock.patch.object(budget.Installation, "stack_compose", side_effect=subprocess.TimeoutExpired("docker", 1)):
            code, output = self.run_command("provider-key-set", "--key-file", str(self.key_file()))
        self.assertEqual(code, budget.EX_REFUSED)
        self.assertIn("The new key is saved, but restarting the model gateway, or checking it afterwards, took too long", output)
        self.assertNotIn("continues from what is on record", output)

    def test_installation_key_set_writes_the_installers_mode_even_over_a_looser_old_file(self) -> None:
        target = self.installation_key(mode=0o666)
        code, output = self.run_command("provider-key-set", "--key-file", str(self.key_file()))
        self.assertEqual(code, 0, output)
        self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o440)
        self.assertEqual(target.read_text(), self.SECRET + "\n")

    def recover_flow(self, check: dict, applied: dict | None = None, answer: str = "recover") -> tuple[int, str]:
        (self.prefix / "var/lib/lares/budget-financial").mkdir(exist_ok=True)
        os.environ["FAKE_RECOVER_CHECK"] = json.dumps(check)
        os.environ["FAKE_RECOVER_APPLY"] = json.dumps(applied or check)
        with mock.patch.object(budget, "ask", return_value=answer):
            return self.run_command("recover")

    FROZEN_MATCH = {"frozen": True, "freezeReasons": ["uncertain"], "interrupted": "settle", "publicationUnfinished": False, "tornLine": False,
                    "keyStore": None, "result": "not-committed", "difference": None, "held": {"attempts": 2, "amount": "0.8"}, "applied": False}

    def test_recover_proves_stops_the_keeper_applies_and_starts_it_again_in_that_order(self) -> None:
        code, output = self.recover_flow(self.FROZEN_MATCH, {**self.FROZEN_MATCH, "applied": True})
        self.assertEqual(code, 0, output)
        calls = [" ".join(call) for call in self.docker_calls()]
        order = [next(i for i, call in enumerate(calls) if text in call) for text in ("recover --check", "stop lares-keeper", "recover --apply", "up -d lares-keeper")]
        self.assertEqual(order, sorted(order))
        self.assertIn("2 calls have no final cost, holding $0.8", output)

    def test_recover_changes_nothing_unless_the_owner_types_the_word(self) -> None:
        code, output = self.recover_flow(self.FROZEN_MATCH, answer="yes")
        self.assertEqual(code, 0, output)
        self.assertFalse(self.called("--apply"))
        self.assertFalse(self.called("stop lares-keeper"))

    def test_recover_refuses_a_real_difference_and_names_only_counts(self) -> None:
        different = {**self.FROZEN_MATCH, "result": "different", "difference": {"database": False, "tables": [{"table": "attempts", "expected": 3, "found": 2, "changed": 1}]}}
        code, output = self.recover_flow(different)
        self.assertEqual(code, budget.EX_REFUSED)
        self.assertIn("attempts: the ledger expects 3, the database has 2, 1 differ", output)
        self.assertFalse(self.called("--apply"))
        self.assertFalse(self.called("stop lares-keeper"))

    def test_recover_lifts_a_stopped_key_store_when_spending_itself_is_not_frozen(self) -> None:
        clean = {**self.FROZEN_MATCH, "frozen": False, "freezeReasons": [], "interrupted": None, "keyStore": "uncertain", "result": "nothing-interrupted"}
        code, output = self.recover_flow(clean, {**clean, "applied": True})
        self.assertEqual(code, 0, output)
        self.assertTrue(self.called("recover --apply"))

    def test_recover_says_so_when_it_could_not_finish(self) -> None:
        code, output = self.recover_flow(self.FROZEN_MATCH, {**self.FROZEN_MATCH, "result": "could-not-apply"})
        self.assertEqual(code, budget.EX_REFUSED)
        self.assertIn("could not be finished", output)
        self.assertTrue(self.called("up -d lares-keeper"))

    def test_recover_check_never_stops_the_keeper(self) -> None:
        (self.prefix / "var/lib/lares/budget-financial").mkdir(exist_ok=True)
        os.environ["FAKE_RECOVER_CHECK"] = json.dumps(self.FROZEN_MATCH)
        code, output = self.run_command("recover", "--check")
        self.assertEqual(code, 0, output)
        self.assertIn("would clear this", output)
        self.assertFalse(self.called("stop lares-keeper"))

    def test_two_copies_cannot_run_together(self) -> None:
        installation = budget.Installation(str(self.prefix), IMAGE, str(self.release))
        held = installation.lock()
        try:
            code, output = self.run_command(*self.setup_answers())
        finally:
            os.close(held)
        self.assertEqual(code, budget.EX_REFUSED)
        self.assertIn("already running", output)


if __name__ == "__main__":
    unittest.main()
