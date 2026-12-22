"""Checks for the host helper (ops/host-helper.py): only its five requests are answered, a key is never written down, a change
that does not hold is put back, and one change runs at a time. Docker and the provider are stubs."""

from __future__ import annotations

import importlib.util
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
import urllib.error
from contextlib import redirect_stderr
from io import StringIO
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlsplit

OPS = Path(__file__).parents[1] / "ops"
spec = importlib.util.spec_from_file_location("host_helper", OPS / "host-helper.py")
helper = importlib.util.module_from_spec(spec)
assert spec and spec.loader
spec.loader.exec_module(helper)
budget = helper.budget
REAL_WRITE_ATOMIC = budget.write_atomic
KEY = "sk-test-NEW-KEY-12345678"
OLD = "sk-test-OLD-KEY-87654321"


class Rig:
    def __init__(self) -> None:
        self.dir = tempfile.TemporaryDirectory()
        self.prefix = self.dir.name
        for path in ("etc/lares/secrets", "run/lares-host-helper", "opt/lares"):
            Path(self.prefix, path).mkdir(parents=True)
        Path(self.prefix, "etc/lares/installation.env").write_text("LARES_MODEL=anthropic/claude-sonnet-5-5\n")
        key = Path(self.prefix, "etc/lares/secrets/model-provider-key")
        key.write_text(OLD + "\n")
        os.chmod(key, 0o440)
        self.installation = budget.Installation(self.prefix, "image", "release.json")
        self.restarts: list[str] = []
        self.gateway_ok = True
        self.stub()
        self.helper = helper.Helper(self.installation, Path(self.prefix, "run/lares-host-helper"))
        self.verdict = (True, "")
        helper.check_key = lambda provider, key, opener=None: self._check(key)
        helper.wait_until_quiet = lambda installation, seconds=0: None
        # Tests run as an ordinary user, who can only give files to themselves.
        budget.write_atomic = lambda path, data, mode, uid=None, gid=None: REAL_WRITE_ATOMIC(path, data, mode, os.getuid(), os.getgid())

    def _check(self, key):
        if not self.verdict[0]:
            raise helper.Refused(self.verdict[1])

    def stub(self) -> None:
        rig = self

        def compose(*arguments):
            rig.restarts.append(" ".join(arguments))
            return SimpleNamespace(returncode=0, stdout="", stderr="")

        self.installation.stack_compose = compose
        budget.watch_gateway = lambda installation: (_ for _ in ()).throw(budget.Stop("down")) if not rig.gateway_ok else None

    def key_text(self) -> str:
        return Path(self.prefix, "etc/lares/secrets/model-provider-key").read_text().strip()

    def ask(self, request: object) -> dict:
        raw = request if isinstance(request, bytes) else (json.dumps(request) + "\n").encode()
        return self.helper.handle(raw)

    def wait(self) -> dict:
        deadline = time.time() + 10
        while self.helper.running is not None and time.time() < deadline:
            time.sleep(0.05)
        return self.helper.last() or {}


class HostHelperTests(unittest.TestCase):
    def setUp(self) -> None:
        self.rig = Rig()
        self.addCleanup(self.rig.dir.cleanup)
        self.addCleanup(lambda: self.rig.wait())

    def request(self, action="provider-key.swap", payload=None, id="request-0001"):
        return {"id": id, "action": action, "input": {"key": KEY} if payload is None else payload}

    def test_swaps_the_key_and_restarts_only_the_gateway(self) -> None:
        self.assertEqual(self.rig.ask(self.request())["result"]["state"], "running")
        done = self.rig.wait()
        self.assertEqual(done["state"], "done")
        self.assertEqual(self.rig.key_text(), KEY)
        self.assertEqual(self.rig.restarts, ["restart lares-gateway"])
        info = os.lstat(Path(self.rig.prefix, "etc/lares/secrets/model-provider-key"))
        self.assertEqual(stat.S_IMODE(info.st_mode), 0o440)

    def test_the_key_is_in_no_answer_result_or_log(self) -> None:
        answers = [self.rig.ask(self.request()), self.rig.ask(self.request())]
        self.rig.wait()
        text = json.dumps(answers) + Path(self.rig.prefix, "run/lares-host-helper/result.json").read_text()
        self.assertNotIn(KEY, text)
        self.assertNotIn(OLD, text)

    def test_a_key_the_provider_refuses_is_not_written(self) -> None:
        self.rig.verdict = (False, "The model provider refused this key (HTTP 401), so the key was not changed.")
        self.rig.ask(self.request())
        done = self.rig.wait()
        self.assertEqual(done["state"], "refused")
        self.assertEqual(self.rig.key_text(), OLD)
        self.assertEqual(self.rig.restarts, [])

    def test_a_gateway_that_does_not_come_up_gets_the_old_key_back(self) -> None:
        self.rig.gateway_ok = False
        self.rig.ask(self.request())
        done = self.rig.wait()
        self.assertEqual(done["state"], "failed")
        self.assertEqual(self.rig.key_text(), OLD)
        self.assertEqual(self.rig.restarts, ["restart lares-gateway", "restart lares-gateway"])
        self.assertIn("old key is back", done["message"])
        self.assertNotIn(KEY, done["message"])

    def test_anything_else_is_refused(self) -> None:
        for body in (b"not json\n", b"[]\n", json.dumps({"id": "request-0002", "action": "shell", "input": {"cmd": "id"}}).encode() + b"\n",
                     json.dumps({"id": "request-0002", "action": "provider-key.remove", "input": {}}).encode() + b"\n"):
            answer = self.rig.ask(body)
            self.assertFalse(answer["ok"], body)
            self.assertEqual(answer["outcome"], "refused")
        for extra in ({**self.request(), "run": "id"}, self.request(payload={"key": KEY, "vendor": "openai"}),
                      self.request(payload={}), self.request(id="x"), self.request(action="models.set", payload={"models": {"admin": "a/b"}}),
                      self.request(action="models.set", payload={"models": {"utility": 5}}),
                      self.request(action="models.set", payload={"models": {"utility": "a/b"}, "extra": 1})):
            self.assertFalse(self.rig.ask(extra)["ok"], extra)
        self.assertEqual(self.rig.helper.running, None)
        self.assertEqual(self.rig.key_text(), OLD)
        self.assertEqual(self.rig.restarts, [])

    def test_the_same_request_again_reports_and_never_repeats(self) -> None:
        self.rig.ask(self.request())
        self.rig.wait()
        again = self.rig.ask(self.request())
        self.assertEqual(again["result"]["state"], "done")
        self.assertEqual(self.rig.restarts, ["restart lares-gateway"])

    def test_one_change_at_a_time(self) -> None:
        gate = threading.Event()
        original = self.rig.installation.stack_compose

        def slow(*arguments):
            gate.wait(5)
            return original(*arguments)

        self.rig.installation.stack_compose = slow
        self.rig.ask(self.request())
        busy = self.rig.ask(self.request(id="request-0003", payload={"key": "sk-other-0000000"}))
        self.assertFalse(busy["ok"])
        self.assertIn("Another change", busy["error"])
        self.assertEqual(self.rig.ask(self.request())["result"]["state"], "running")
        gate.set()
        self.assertEqual(self.rig.wait()["state"], "done")

    def test_the_socket_answers_a_line_and_closes(self) -> None:
        path = Path(self.rig.prefix, "run/lares-host-helper/helper.sock")
        server = helper.listening_socket(path.parent)
        self.addCleanup(server.close)
        thread = threading.Thread(target=helper.serve, args=(self.rig.helper, server, 0.2), daemon=True)
        thread.start()
        with socket.socket(socket.AF_UNIX) as client:
            client.connect(str(path))
            client.sendall((json.dumps({"id": "request-0009", "action": "nope", "input": {}}) + "\n").encode())
            answer = json.loads(client.makefile().readline())
        self.assertEqual(answer["outcome"], "refused")
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        thread.join(15)
        self.assertFalse(thread.is_alive())

    def test_models_that_do_not_hold_are_put_back(self) -> None:
        rig = self.rig
        for name, text in (("etc/lares/native-policy.json", "{\"old\":true}"), ("opt/lares/compose.yaml", "old-compose\n")):
            Path(rig.prefix, name).parent.mkdir(parents=True, exist_ok=True)
            Path(rig.prefix, name).write_text(text)
        rig.installation.save_state({"complete": True, "installationLimit": "1"})
        rig.installation.keeper_compose = lambda *a: SimpleNamespace(returncode=0, stdout="", stderr="")
        budget.wait_for_keeper = lambda installation: None

        def broken(installation, options):
            Path(rig.prefix, "etc/lares/installation.env").write_text("LARES_MODEL=changed\n")
            Path(rig.prefix, "etc/lares/native-policy.json").write_text("{\"new\":true}")
            raise budget.Stop("The gateway did not stay up.")

        self.addCleanup(setattr, budget, "models_set", budget.models_set)
        self.addCleanup(setattr, budget, "wait_for_keeper", budget.wait_for_keeper)
        budget.models_set = broken
        saved: list[str] = []
        self.addCleanup(setattr, budget, "keep_service_log", budget.keep_service_log)
        budget.keep_service_log = lambda installation, run, service, name: saved.append(name)
        rig.ask(self.request("models.set", {"models": {"utility": "anthropic/claude-sonnet-5-5"}}))
        done = rig.wait()
        self.assertEqual(done["state"], "failed")
        self.assertIn("put back", done["message"])
        self.assertEqual(saved, ["gateway", "keeper"])
        self.assertEqual(Path(rig.prefix, "etc/lares/installation.env").read_text(), "LARES_MODEL=anthropic/claude-sonnet-5-5\n")
        self.assertEqual(Path(rig.prefix, "etc/lares/native-policy.json").read_text(), "{\"old\":true}")
        self.assertIn("up -d --force-recreate lares-gateway", rig.restarts)

    def test_a_model_change_reaches_the_real_price_check(self) -> None:
        rig = self.rig
        Path(rig.prefix, "etc/lares/installation.env").write_text("LARES_MODEL=anthropic/claude-sonnet-5-5\nLARES_MODEL_ALIAS=x-brain\n")
        rig.installation.save_state({"complete": True, "installationLimit": "1"})
        rig.ask(self.request("models.set", {"models": {"utility": "anthropic/not-a-priced-model", "gate": "anthropic/claude-sonnet-5-5"}}))
        done = rig.wait()
        self.assertEqual(done["state"], "failed")
        self.assertNotIn("unexpected error", done["message"])
        self.assertNotIn("AttributeError", done["message"])

    def test_a_redirect_is_not_followed_with_the_key(self) -> None:
        handler = helper.NoRedirect()
        self.assertIsNone(handler.redirect_request())

    def test_a_refusal_before_anything_moved_restarts_nothing(self) -> None:
        rig = self.rig
        rig.installation.save_state({"complete": True, "installationLimit": "1"})
        self.addCleanup(setattr, budget, "models_set", budget.models_set)

        def refuse(installation, options):
            raise budget.Stop("That model is not in the price table. Nothing was changed.")

        budget.models_set = refuse
        rig.ask(self.request("models.set", {"models": {"utility": "anthropic/claude-sonnet-5-5"}}))
        done = rig.wait()
        self.assertEqual(done["state"], "failed")
        self.assertIn("price table", done["message"])
        self.assertEqual(rig.restarts, [])

    def test_a_change_that_ends_unfinished_is_not_reported_as_done(self) -> None:
        rig = self.rig
        rig.installation.save_state({"complete": True, "installationLimit": "1"})
        self.addCleanup(setattr, budget, "models_set", budget.models_set)
        budget.models_set = lambda installation, options: budget.EX_REFUSED
        rig.ask(self.request("models.set", {"models": {"utility": "anthropic/claude-sonnet-5-5"}}))
        done = rig.wait()
        self.assertEqual(done["state"], "failed")
        self.assertIn("sudo lares models set", done["message"])

    def test_a_timeout_before_the_keys_moved_is_put_back(self) -> None:
        rig = self.rig
        Path(rig.prefix, "etc/lares/native-policy.json").write_text("{\"old\":true}")
        rig.installation.save_state({"complete": True, "installationLimit": "1"})
        rig.installation.keeper_compose = lambda *a: SimpleNamespace(returncode=0, stdout="", stderr="")
        budget.wait_for_keeper = lambda installation: None
        self.addCleanup(setattr, budget, "models_set", budget.models_set)
        self.addCleanup(setattr, budget, "wait_for_keeper", budget.wait_for_keeper)
        self.addCleanup(setattr, budget, "keep_service_log", budget.keep_service_log)
        budget.keep_service_log = lambda installation, run, service, name: None

        def slow(installation, options):
            Path(rig.prefix, "etc/lares/native-policy.json").write_text("{\"new\":true}")
            raise subprocess.TimeoutExpired("docker", 1)

        budget.models_set = slow
        rig.ask(self.request("models.set", {"models": {"utility": "anthropic/claude-sonnet-5-5"}}))
        done = rig.wait()
        self.assertEqual(done["state"], "failed")
        self.assertIn("put back", done["message"])
        self.assertEqual(Path(rig.prefix, "etc/lares/native-policy.json").read_text(), "{\"old\":true}")

    def test_a_keeper_failure_before_the_keys_moved_is_put_back(self) -> None:
        rig = self.rig
        Path(rig.prefix, "etc/lares/native-policy.json").write_text("{\"old\":true}")
        rig.installation.save_state({"complete": True, "installationLimit": "1"})
        rig.installation.keeper_compose = lambda *a: SimpleNamespace(returncode=0, stdout="", stderr="")
        budget.wait_for_keeper = lambda installation: None
        self.addCleanup(setattr, budget, "models_set", budget.models_set)
        self.addCleanup(setattr, budget, "wait_for_keeper", budget.wait_for_keeper)
        self.addCleanup(setattr, budget, "keep_service_log", budget.keep_service_log)
        budget.keep_service_log = lambda installation, run, service, name: None

        def unclear(installation, options):
            Path(rig.prefix, "etc/lares/native-policy.json").write_text("{\"new\":true}")
            raise budget.KeeperUnclear("The keeper did not answer (TimeoutError).")

        budget.models_set = unclear
        rig.ask(self.request("models.set", {"models": {"utility": "anthropic/claude-sonnet-5-5"}}))
        done = rig.wait()
        self.assertEqual(done["state"], "failed")
        self.assertIn("put back", done["message"])
        self.assertEqual(Path(rig.prefix, "etc/lares/native-policy.json").read_text(), "{\"old\":true}")

    def test_an_earlier_request_asked_again_is_never_repeated(self) -> None:
        self.rig.ask(self.request(id="request-000a"))
        self.rig.wait()
        self.rig.ask(self.request(id="request-000b", payload={"key": "sk-test-SECOND-1234567"}))
        self.rig.wait()
        before = list(self.rig.restarts)
        again = self.rig.ask(self.request(id="request-000a"))
        self.assertEqual(again["result"]["state"], "done")
        self.assertEqual(self.rig.restarts, before)
        self.assertEqual(self.rig.key_text(), "sk-test-SECOND-1234567")

    def test_a_running_record_left_by_a_stopped_helper_is_reported_as_interrupted(self) -> None:
        self.rig.helper.record("request-00or", "provider-key.swap", "running", "")
        restarted = helper.Helper(self.rig.installation, Path(self.rig.prefix, "run/lares-host-helper"))
        answer = restarted.handle((json.dumps(self.request(id="request-00or")) + "\n").encode())
        self.assertEqual(answer["result"]["state"], "failed")
        self.assertIn("interrupted", answer["result"]["message"])
        self.assertEqual(self.rig.restarts, [])
        self.assertEqual(self.rig.key_text(), OLD)
        self.assertEqual(restarted.handle((json.dumps(self.request(id="request-00or")) + "\n").encode())["result"]["state"], "failed")

    def test_a_system_error_while_restarting_puts_the_old_key_back(self) -> None:
        calls = []

        def broken(*arguments):
            calls.append(arguments)
            if len(calls) == 1:
                raise FileNotFoundError("docker")
            return SimpleNamespace(returncode=0, stdout="", stderr="")

        self.rig.installation.stack_compose = broken
        self.rig.ask(self.request())
        done = self.rig.wait()
        self.assertEqual(done["state"], "failed")
        self.assertEqual(self.rig.key_text(), OLD)
        self.assertEqual(len(calls), 2)
        self.assertNotIn(KEY, done["message"])
        self.assertNotIn(OLD, done["message"])

    def test_a_put_back_restart_that_fails_says_recovery_is_incomplete(self) -> None:
        calls = []

        def compose(*arguments):
            calls.append(arguments)
            return SimpleNamespace(returncode=0 if len(calls) == 1 else 1, stdout="", stderr="")

        self.rig.installation.stack_compose = compose
        budget.watch_gateway = lambda installation: (_ for _ in ()).throw(budget.Stop("down"))
        self.rig.ask(self.request())
        done = self.rig.wait()
        self.assertEqual(done["state"], "failed")
        self.assertEqual(self.rig.key_text(), OLD)
        self.assertEqual(len(calls), 2)
        self.assertIn("Recovery is incomplete", done["message"])
        self.assertIn("may still be running with the new key", done["message"])
        self.assertNotIn("running with it", done["message"])
        self.assertNotIn(KEY, done["message"])
        self.assertNotIn(OLD, done["message"])

    def test_a_key_that_cannot_be_written_back_is_said_plainly_without_the_key(self) -> None:
        self.rig.gateway_ok = False
        def write(path, data, mode, uid=None, gid=None):
            if data == (OLD + "\n").encode():
                raise OSError("disk full")
            return REAL_WRITE_ATOMIC(path, data, mode, os.getuid(), os.getgid())

        budget.write_atomic = write
        self.rig.ask(self.request())
        done = self.rig.wait()
        self.assertEqual(done["state"], "failed")
        self.assertIn("could not be written back", done["message"])
        self.assertIn("lares provider-key set", done["message"])
        self.assertNotIn(KEY, done["message"])
        self.assertNotIn(OLD, done["message"])

    def test_a_failing_first_write_does_not_leave_the_helper_busy(self) -> None:
        def write(path, data, mode, uid=None, gid=None):
            raise OSError("read-only")

        budget.write_atomic = write
        refused = self.rig.ask(self.request())
        self.assertFalse(refused["ok"])
        self.assertIsNone(self.rig.helper.running)
        budget.write_atomic = lambda path, data, mode, uid=None, gid=None: REAL_WRITE_ATOMIC(path, data, mode, os.getuid(), os.getgid())
        accepted = self.rig.ask(self.request(id="request-0009"))
        self.assertEqual(accepted["result"]["state"], "running")
        self.assertEqual(self.rig.wait()["state"], "done")


class ModelPriceTests(unittest.TestCase):
    """models.set with typed prices or Not counted: the terminal command's rules, a plain refusal, put back on failure, a record."""

    PRICES = {"input": "3", "output": "15", "cacheRead": "0.3", "cacheWrite": "3.75"}

    def setUp(self) -> None:
        self.rig = Rig()
        self.addCleanup(self.rig.dir.cleanup)
        self.addCleanup(lambda: self.rig.wait())
        Path(self.rig.prefix, "etc/lares/installation.env").write_text(
            "LARES_MODEL=anthropic/claude-sonnet-5-5\nLARES_MODEL_ALIAS=x-brain\nLARES_MODEL_GATE=anthropic/claude-haiku-5-5\n")
        self.state = {"complete": True, "installationLimit": "1", "aliasPrices": {"x-gate": {"input": "1"}}, "notCounted": []}
        self.rig.installation.save_state(self.state)
        self.seen: list = []
        self.addCleanup(setattr, budget, "models_set", budget.models_set)
        budget.models_set = lambda installation, options: self.seen.append(options) or 0

    def ask(self, payload, id="request-0001") -> dict:
        answer = self.rig.ask({"id": id, "action": "models.set", "input": payload})
        return answer if not answer["ok"] else (self.rig.wait() or answer)

    def test_typed_prices_reach_the_terminal_commands_own_options(self) -> None:
        done = self.ask({"models": {"utility": "anthropic/new-model"}, "prices": {"utility": self.PRICES}})
        self.assertEqual(done["state"], "done", done)
        options = self.seen[0]
        self.assertEqual(options.utility_model, "anthropic/new-model")
        self.assertEqual(options.utility_prices, "3,15,0.3,3.75")
        self.assertFalse(options.utility_not_counted)
        self.assertFalse(options.confirm_not_counted)
        self.assertIn("prices you typed", done["message"])
        self.assertEqual(done["changes"], [{"job": "utility", "from": "anthropic/claude-sonnet-5-5", "to": "anthropic/new-model",
                                            "pricing": "typed", "prices": self.PRICES}])

    def test_not_counted_reaches_the_terminal_command_confirmed_for_that_job_only(self) -> None:
        done = self.ask({"models": {"gate": "anthropic/other-model", "writer": "anthropic/claude-haiku-5-5"}, "notCounted": ["gate"]})
        self.assertEqual(done["state"], "done", done)
        options = self.seen[0]
        self.assertTrue(options.gate_not_counted)
        self.assertFalse(options.writer_not_counted)
        self.assertTrue(options.confirm_not_counted)
        self.assertIsNone(options.gate_prices)
        self.assertEqual([(c["job"], c["from"], c["to"], c["pricing"]) for c in done["changes"]],
                         [("writer", "anthropic/claude-sonnet-5-5", "anthropic/claude-haiku-5-5", "table"),
                          ("gate", "anthropic/claude-haiku-5-5", "anthropic/other-model", "not-counted")])

    def test_a_plain_model_change_passes_no_price_and_no_confirmation(self) -> None:
        self.assertEqual(self.ask({"models": {"utility": "anthropic/claude-haiku-5-5"}})["state"], "done")
        options = self.seen[0]
        self.assertIsNone(options.utility_prices)
        self.assertFalse(options.utility_not_counted or options.confirm_not_counted)

    def test_requests_outside_the_rules_are_refused_plainly_and_change_nothing(self) -> None:
        for payload, words in (
                ({"models": {"utility": "anthropic/a"}, "prices": {"utility": self.PRICES}, "notCounted": ["utility"]}, "not both"),
                ({"models": {"utility": "anthropic/a"}, "prices": {"gate": self.PRICES}}, "not being moved"),
                ({"models": {"utility": "anthropic/a"}, "notCounted": ["gate"]}, "not being moved"),
                ({"models": {"utility": "anthropic/a"}, "notCounted": ["brain"]}, "never for the main model"),
                ({"models": {"utility": "anthropic/a"}, "prices": {"embed": self.PRICES}}, "embedding"),
                ({"models": {"utility": "anthropic/a"}, "prices": {"utility": {"input": "3", "output": "15"}}}, "four numbers"),
                ({"models": {"utility": "anthropic/a"}, "prices": {"utility": {**self.PRICES, "input": 3}}}, "four numbers"),
                ({"models": {"utility": "anthropic/a"}, "prices": {"utility": {**self.PRICES, "input": "3,1"}}}, "four numbers"),
                ({"models": {"utility": "anthropic/a"}, "prices": {"utility": {**self.PRICES, "input": "-1"}}}, "four numbers"),
                ({"models": {"utility": "anthropic/a"}, "notCounted": "utility"}, "list of jobs"),
                ({"models": {"utility": "anthropic/a"}, "notCounted": ["utility", "utility"]}, "twice"),
                ({"models": {"utility": "anthropic/a"}, "key": "x"}, "Nothing was changed")):
            answer = self.rig.ask({"id": "request-0002", "action": "models.set", "input": payload})
            self.assertFalse(answer["ok"], payload)
            self.assertIn(words, answer["error"], payload)
            self.assertIn("Nothing was changed", answer["error"], payload)
        self.assertEqual(self.seen, [])
        self.assertIsNone(self.rig.helper.running)
        self.assertEqual(self.rig.restarts, [])

    def test_a_price_for_a_job_moving_onto_the_main_model_is_refused(self) -> None:
        done = self.ask({"models": {"utility": "anthropic/claude-sonnet-5-5"}, "notCounted": ["utility"]})
        self.assertEqual(done["state"], "refused")
        self.assertIn("main model", done["message"])
        self.assertEqual(self.seen, [])

    def test_a_price_for_a_job_that_stays_on_its_model_is_refused(self) -> None:
        done = self.ask({"models": {"gate": "anthropic/claude-haiku-5-5"}, "prices": {"gate": self.PRICES}})
        self.assertEqual(done["state"], "refused")
        self.assertIn("already runs", done["message"])
        self.assertEqual(self.seen, [])

    def test_a_failed_change_puts_back_the_old_model_prices_and_not_counted_state(self) -> None:
        rig = self.rig
        env = Path(rig.prefix, "etc/lares/installation.env")
        before_env, before_state = env.read_text(), rig.installation.load_state()
        rig.installation.keeper_compose = lambda *a: SimpleNamespace(returncode=0, stdout="", stderr="")
        self.addCleanup(setattr, budget, "wait_for_keeper", budget.wait_for_keeper)
        self.addCleanup(setattr, budget, "keep_service_log", budget.keep_service_log)
        budget.wait_for_keeper = lambda installation: None
        budget.keep_service_log = lambda installation, run, service, name: None

        def broken(installation, options):
            state = installation.load_state()
            state["aliasPrices"]["x-utility"] = self.PRICES
            state["notCounted"] = ["x-gate"]
            installation.save_state(state)
            env.write_text(before_env + "LARES_MODEL_UTILITY=anthropic/new-model\n")
            raise budget.Stop("The gateway did not stay up.")

        budget.models_set = broken
        done = self.ask({"models": {"utility": "anthropic/new-model", "gate": "anthropic/other"},
                         "prices": {"utility": self.PRICES}, "notCounted": ["gate"]})
        self.assertEqual(done["state"], "failed")
        self.assertIn("put back", done["message"])
        self.assertEqual(env.read_text(), before_env)
        self.assertEqual(rig.installation.load_state(), before_state)
        # The attempt is still on record, with what it would have moved.
        self.assertEqual([c["pricing"] for c in done["changes"]], ["typed", "not-counted"])

    def test_the_record_is_kept_and_reported_again(self) -> None:
        self.ask({"models": {"utility": "anthropic/new-model"}, "prices": {"utility": self.PRICES}})
        again = self.rig.ask({"id": "request-0001", "action": "models.set", "input": {}})
        self.assertEqual(again["result"]["changes"][0]["prices"], self.PRICES)
        history = json.loads(Path(self.rig.prefix, "run/lares-host-helper/history.json").read_text())
        self.assertEqual(history["request-0001"]["changes"][0]["to"], "anthropic/new-model")
        self.assertEqual(len(self.seen), 1)


class VendorKeyTests(unittest.TestCase):
    def setUp(self) -> None:
        self.rig = Rig()
        self.addCleanup(self.rig.dir.cleanup)
        self.addCleanup(lambda: self.rig.wait())
        self.file = Path(self.rig.prefix, "etc/lares/secrets/mistral-provider-key")

    def env(self, text: str) -> None:
        Path(self.rig.prefix, "etc/lares/installation.env").write_text("LARES_MODEL=anthropic/claude-sonnet-5-5\n" + text)

    def ask(self, action, payload, id="request-0001") -> dict:
        answer = self.rig.ask({"id": id, "action": action, "input": payload})
        return answer if not answer["ok"] else (self.rig.wait() or answer)

    def test_sets_a_new_vendor_key_and_restarts_only_the_gateway(self) -> None:
        done = self.ask("vendor-key.set", {"vendor": "mistral", "key": KEY})
        self.assertEqual(done["state"], "done")
        self.assertEqual(self.file.read_text().strip(), KEY)
        self.assertEqual(stat.S_IMODE(os.lstat(self.file).st_mode), 0o440)
        self.assertEqual(self.rig.restarts, ["restart lares-gateway"])
        self.assertNotIn(KEY, json.dumps(done))
        self.assertEqual(self.rig.key_text(), OLD)

    def test_a_refused_key_changes_nothing(self) -> None:
        self.file.write_text(OLD + "\n")
        self.rig.verdict = (False, "refused")
        self.assertEqual(self.ask("vendor-key.set", {"vendor": "mistral", "key": KEY})["state"], "refused")
        self.assertEqual(self.file.read_text().strip(), OLD)
        self.assertEqual(self.rig.restarts, [])

    def test_the_key_goes_only_to_its_own_vendor(self) -> None:
        seen = []
        self.rig_check = helper.check_key
        helper.check_key = lambda provider, key, opener=None: seen.append(provider)
        self.addCleanup(lambda: setattr(helper, "check_key", self.rig_check))
        self.ask("vendor-key.set", {"vendor": "mistral", "key": KEY})
        self.assertEqual(seen, ["mistral"])

    def test_a_gateway_that_fails_gets_the_previous_vendor_key_back(self) -> None:
        self.file.write_text(OLD + "\n")
        self.rig.gateway_ok = False
        done = self.ask("vendor-key.set", {"vendor": "mistral", "key": KEY})
        self.assertEqual(done["state"], "failed")
        self.assertEqual(self.file.read_text().strip(), OLD)
        self.assertEqual(len(self.rig.restarts), 2)
        self.assertNotIn(KEY, done["message"])

    def test_a_first_key_that_fails_is_removed_again(self) -> None:
        self.rig.gateway_ok = False
        self.assertEqual(self.ask("vendor-key.set", {"vendor": "mistral", "key": KEY})["state"], "failed")
        self.assertFalse(self.file.exists())

    def test_the_main_vendor_is_not_set_here(self) -> None:
        self.assertEqual(self.ask("vendor-key.set", {"vendor": "openai", "key": KEY}, "request-0002")["state"], "done")
        self.env("")
        Path(self.rig.prefix, "etc/lares/installation.env").write_text("LARES_MODEL=mistral/mistral-large-latest\n")
        self.assertEqual(self.ask("vendor-key.set", {"vendor": "mistral", "key": KEY}, "request-0003")["state"], "refused")

    def test_removes_a_key_nobody_uses(self) -> None:
        self.file.write_text(OLD + "\n")
        done = self.ask("vendor-key.remove", {"vendor": "mistral"})
        self.assertEqual(done["state"], "done")
        self.assertFalse(self.file.exists())
        self.assertEqual(self.rig.restarts, ["restart lares-gateway"])

    def test_removing_is_refused_while_a_job_uses_the_vendor(self) -> None:
        self.file.write_text(OLD + "\n")
        self.env("LARES_MODEL_GATE=mistral/mistral-small-latest\n")
        done = self.ask("vendor-key.remove", {"vendor": "mistral"})
        self.assertEqual(done["state"], "refused")
        self.assertIn("Move Gate off Mistral first", done["message"])
        self.assertEqual(self.file.read_text().strip(), OLD)
        self.assertEqual(self.rig.restarts, [])

    def test_the_main_models_key_cannot_be_removed(self) -> None:
        Path(self.rig.prefix, "etc/lares/installation.env").write_text("LARES_MODEL=mistral/mistral-large-latest\n")
        self.file.write_text(OLD + "\n")
        self.assertEqual(self.ask("vendor-key.remove", {"vendor": "mistral"})["state"], "refused")
        self.assertTrue(self.file.exists())

    def test_a_failed_removal_puts_the_key_back(self) -> None:
        self.file.write_text(OLD + "\n")
        self.rig.gateway_ok = False
        self.assertEqual(self.ask("vendor-key.remove", {"vendor": "mistral"})["state"], "failed")
        self.assertEqual(self.file.read_text().strip(), OLD)

    def test_removing_what_is_not_there_changes_nothing(self) -> None:
        self.assertEqual(self.ask("vendor-key.remove", {"vendor": "mistral"})["state"], "done")
        self.assertEqual(self.rig.restarts, [])

    def test_bad_requests_are_refused(self) -> None:
        for action, payload in (("vendor-key.set", {"vendor": "anthropic", "key": KEY}), ("vendor-key.set", {"vendor": "openai"}), ("vendor-key.remove", {"vendor": "anthropic"}),
                                ("vendor-key.set", {"vendor": "openai", "key": KEY, "x": 1}), ("vendor-key.remove", {"vendor": "../x"}),
                                ("vendor-key.remove", {"vendor": "openai", "key": KEY})):
            self.assertFalse(self.rig.ask({"id": "request-0009", "action": action, "input": payload})["ok"], payload)
        self.assertEqual(self.rig.restarts, [])


OPENAI_LIST = {"object": "list", "data": [
    {"id": "gpt-5.2", "object": "model"}, {"id": "o4-mini", "object": "model"}, {"id": "text-embedding-3-large", "object": "model"},
    {"id": "whisper-1", "object": "model"}, {"id": "gpt-4o-mini-tts", "object": "model"}, {"id": "gpt-image-1", "object": "model"},
    {"id": "dall-e-3", "object": "model"}, {"id": "gpt-4o-realtime-preview", "object": "model"}, {"id": "omni-moderation-latest", "object": "model"},
    {"id": "gpt-3.5-turbo-instruct", "object": "model"}, {"id": "gpt-5.2", "object": "model"}, {"id": "bad id; rm", "object": "model"}, "junk"]}
MISTRAL_LIST = {"object": "list", "data": [
    {"id": "mistral-large-latest", "name": "Mistral Large", "capabilities": {"completion_chat": True}},
    {"id": "mistral-embed", "name": "mistral-embed", "capabilities": {"completion_chat": False}},
    {"id": "mistral-ocr-latest", "capabilities": {"completion_chat": True}},
    {"id": "voxtral-mini-transcribe", "capabilities": {"completion_chat": False, "audio": True}},
    {"id": "mistral-small-latest", "name": "mistral-small-latest", "capabilities": {"completion_chat": True}}]}


ANTHROPIC_LIST = {"data": [{"type": "model", "id": "claude-opus-5-5", "display_name": "Claude Opus 5.5"},
                           {"type": "model", "id": "claude-haiku-5-5", "display_name": "Claude Haiku 5.5"}],
                  "has_more": False, "first_id": "claude-opus-5-5", "last_id": "claude-haiku-5-5"}


class Answer:
    def __init__(self, status: int, body: bytes) -> None:
        self.status, self.body = status, body

    def __enter__(self):
        return self

    def __exit__(self, *arguments):
        return False

    def read(self, limit: int) -> bytes:
        return self.body[:limit]


class Vendors:
    """Stands in for the network: answers by address, and keeps which key went where."""

    def __init__(self, replies: dict[str, object]) -> None:
        self.replies = replies
        self.sent: list[tuple[str, str]] = []

    def open(self, request, timeout=None):
        sent = dict(request.header_items())
        self.sent.append((request.full_url, json.dumps(sent)))
        vendor = {"api.openai.com": "openai", "api.mistral.ai": "mistral", "api.anthropic.com": "anthropic"}[urlsplit(request.full_url).hostname]
        reply = self.replies[vendor]
        if isinstance(reply, BaseException):
            raise reply
        if isinstance(reply, list):
            reply = reply.pop(0)
        if isinstance(reply, BaseException):
            raise reply
        if callable(reply):
            return reply()
        return Answer(200, json.dumps(reply).encode())


class VendorModelListTests(unittest.TestCase):
    MISTRAL_KEY = "mk-test-MISTRAL-KEY-5555"

    def setUp(self) -> None:
        self.rig = Rig()
        self.addCleanup(self.rig.dir.cleanup)
        self.vendors = Vendors({"anthropic": ANTHROPIC_LIST, "openai": OPENAI_LIST, "mistral": MISTRAL_LIST})
        self.rig.helper.opener = self.vendors
        self.secrets = Path(self.rig.prefix, "etc/lares/secrets")

    def save(self, vendor: str, key: str) -> None:
        (self.secrets / f"{vendor}-provider-key").write_text(key + "\n")

    def ask(self, payload=None) -> tuple[dict, str]:
        logged = StringIO()
        with redirect_stderr(logged):
            answer = self.rig.ask({"id": "request-0100", "action": "vendor-models.list", "input": {} if payload is None else payload})
        return answer, logged.getvalue()

    def vendor(self, answer: dict, name: str) -> dict:
        return next(entry for entry in answer["result"]["vendors"] if entry["vendor"] == name)

    def test_no_vendor_key_means_no_key_and_no_call(self) -> None:
        (self.secrets / "model-provider-key").unlink()
        answer, _ = self.ask()
        self.assertTrue(answer["ok"])
        self.assertEqual(answer["result"], {"state": "done", "vendors": [
            {"vendor": "anthropic", "name": "Anthropic", "main": True, "key": "none"},
            {"vendor": "openai", "name": "OpenAI", "key": "none"}, {"vendor": "mistral", "name": "Mistral", "key": "none"}]})
        self.assertEqual(self.vendors.sent, [])

    def test_lists_chat_models_only(self) -> None:
        self.save("openai", KEY)
        self.save("mistral", self.MISTRAL_KEY)
        answer, _ = self.ask()
        self.assertEqual(self.vendor(answer, "openai"), {"vendor": "openai", "name": "OpenAI", "key": "saved",
                                                         "models": [{"id": "gpt-5.2"}, {"id": "o4-mini"}]})
        self.assertEqual(self.vendor(answer, "mistral")["models"], [{"id": "mistral-large-latest", "name": "Mistral Large"},
                                                                    {"id": "mistral-small-latest"}])

    def test_an_installation_with_only_an_anthropic_key_has_models_to_choose_from(self) -> None:
        answer, _ = self.ask()
        self.assertEqual(self.vendor(answer, "anthropic"), {
            "vendor": "anthropic", "name": "Anthropic", "main": True, "key": "saved",
            "models": [{"id": "claude-haiku-5-5", "name": "Claude Haiku 5.5"}, {"id": "claude-opus-5-5", "name": "Claude Opus 5.5"}]})
        self.assertEqual(len(self.vendors.sent), 1)

    def page(self, *models: str, more: bool = True, **changes: object) -> dict:
        return {"data": [{"type": "model", "id": model} for model in models], "has_more": more, "last_id": models[-1] if models else None, **changes}

    def test_every_page_of_anthropics_list_is_read_with_its_key(self) -> None:
        self.vendors.replies["anthropic"] = [self.page("claude-c", "claude-b"), self.page("claude-a", more=False)]
        answer, _ = self.ask()
        self.assertEqual([model["id"] for model in self.vendor(answer, "anthropic")["models"]], ["claude-a", "claude-b", "claude-c"])
        self.assertEqual([url for url, _ in self.vendors.sent], ["https://api.anthropic.com/v1/models?limit=1000",
                                                                 "https://api.anthropic.com/v1/models?limit=1000&after_id=claude-b"])

    def test_a_list_with_a_page_missing_is_unavailable_not_short(self) -> None:
        first = self.page("claude-b")
        for replies, reason in (([first, urllib.error.HTTPError("https://api.anthropic.com/", 500, f"down {OLD}", None, None)], "HTTP 500"),
                                ([first, TimeoutError(OLD)], "did not answer in time"),
                                ([first, first], "could not be read"),
                                ([self.page("claude-b", last_id=None)], "could not be read"),
                                ([self.page("claude-b", last_id="x&limit=1 ")], "could not be read"),
                                ([{"error": OLD}], "could not be read")):
            self.save("openai", KEY)
            self.vendors.replies["anthropic"] = list(replies)
            answer, logged = self.ask()
            self.assertIn(reason, self.vendor(answer, "anthropic")["unavailable"])
            self.assertNotIn("models", self.vendor(answer, "anthropic"))
            self.assertEqual(len(self.vendor(answer, "openai")["models"]), 2)
            self.assertNotIn(OLD, json.dumps(answer) + logged)

    def test_the_pages_share_one_size_limit_and_one_deadline(self) -> None:
        first = self.page("claude-b")
        self.addCleanup(setattr, helper, "MAX_LIST_BYTES", helper.MAX_LIST_BYTES)
        helper.MAX_LIST_BYTES = len(json.dumps(first)) + 20
        self.vendors.replies["anthropic"] = [first, self.page("claude-a", more=False)]
        self.assertIn("too large", self.vendor(self.ask()[0], "anthropic")["unavailable"])
        helper.MAX_LIST_BYTES = 4_194_304
        self.addCleanup(setattr, helper, "LIST_SECONDS", helper.LIST_SECONDS)
        helper.LIST_SECONDS = 0
        self.vendors.sent.clear()
        self.vendors.replies["anthropic"] = [first, self.page("claude-a", more=False)]
        self.assertIn("did not answer in time", self.vendor(self.ask()[0], "anthropic")["unavailable"])
        self.assertEqual(len(self.vendors.sent), 1)

    def test_mistral_audio_models_marked_as_chat_are_left_out(self) -> None:
        listed = {"data": [{"id": "voxtral-small-2507", "name": "Voxtral Small", "capabilities": {"completion_chat": True}},
                           {"id": "voxtral-small-latest", "capabilities": {"completion_chat": True}},
                           {"id": "Voxtral-Mini-Latest", "capabilities": {"completion_chat": True}},
                           {"id": "mistral-medium-latest", "capabilities": {"completion_chat": True}}]}
        self.assertEqual(helper.chat_models("mistral", listed["data"]), [{"id": "mistral-medium-latest"}])

    def test_each_key_goes_only_to_its_own_vendor(self) -> None:
        self.save("openai", KEY)
        self.save("mistral", self.MISTRAL_KEY)
        self.ask()
        for url, headers in self.vendors.sent:
            own = {"api.openai.com": KEY, "api.mistral.ai": self.MISTRAL_KEY, "api.anthropic.com": OLD}[urlsplit(url).hostname]
            for key in (KEY, self.MISTRAL_KEY, OLD):
                (self.assertIn if key == own else self.assertNotIn)(key, url + headers)
            self.assertNotIn(own, url)
        self.assertEqual(sorted(url for url, _ in self.vendors.sent), ["https://api.anthropic.com/v1/models?limit=1000", "https://api.mistral.ai/v1/models", "https://api.openai.com/v1/models"])

    def test_a_failed_vendor_is_unavailable_and_the_other_still_answers(self) -> None:
        self.save("openai", KEY)
        self.save("mistral", self.MISTRAL_KEY)
        for failure, reason in ((urllib.error.HTTPError("https://api.openai.com/v1/models", 401, f"bad {KEY}", None, None), "refused the saved key"),
                                (urllib.error.HTTPError("https://api.openai.com/v1/models", 500, "down", None, None), "HTTP 500"),
                                (TimeoutError(f"timed out with {KEY}"), "did not answer in time"),
                                (OSError(f"refused {KEY}"), "could not be reached"),
                                (lambda: Answer(200, b"<html>"), "could not be read")):
            self.vendors.replies["openai"] = failure
            answer, logged = self.ask()
            openai = self.vendor(answer, "openai")
            self.assertEqual(openai["key"], "saved")
            self.assertNotIn("models", openai)
            self.assertIn(reason, openai["unavailable"])
            self.assertEqual(len(self.vendor(answer, "mistral")["models"]), 2)
            self.assertNotIn(KEY, json.dumps(answer) + logged)

    def test_a_vendor_that_hangs_does_not_hold_the_other(self) -> None:
        self.save("openai", KEY)
        self.save("mistral", self.MISTRAL_KEY)
        release = threading.Event()
        self.addCleanup(release.set)
        self.vendors.replies["openai"] = lambda: (release.wait(10), Answer(200, json.dumps(OPENAI_LIST).encode()))[1]
        self.addCleanup(setattr, helper, "LIST_SECONDS", helper.LIST_SECONDS)
        helper.LIST_SECONDS = -4.5
        started = time.monotonic()
        answer, _ = self.ask()
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual(self.vendor(answer, "openai")["unavailable"], "the vendor did not answer in time")
        self.assertEqual(len(self.vendor(answer, "mistral")["models"]), 2)

    def test_the_main_vendor_is_listed_with_the_main_key(self) -> None:
        Path(self.rig.prefix, "etc/lares/installation.env").write_text("LARES_MODEL=openai/gpt-5.2\n")
        answer, _ = self.ask()
        self.assertEqual(self.vendor(answer, "openai")["main"], True)
        self.assertEqual(len(self.vendor(answer, "openai")["models"]), 2)
        self.assertEqual(self.vendor(answer, "mistral")["key"], "none")
        self.assertEqual(self.vendor(answer, "anthropic"), {"vendor": "anthropic", "name": "Anthropic", "key": "none"})
        self.assertEqual(len(self.vendors.sent), 1)
        self.assertIn(OLD, self.vendors.sent[0][1])

    def test_no_key_in_the_answer_or_the_log_and_nothing_changes(self) -> None:
        self.save("openai", KEY)
        self.save("mistral", self.MISTRAL_KEY)
        before = {path: path.read_bytes() for path in Path(self.rig.prefix).rglob("*") if path.is_file()}
        answer, logged = self.ask()
        self.assertIn("vendor-models.list answered: anthropic 2 chat models, openai 2 chat models, mistral 2 chat models", logged)
        for key in (KEY, self.MISTRAL_KEY, OLD, KEY[-8:], self.MISTRAL_KEY[-8:]):
            self.assertNotIn(key, json.dumps(answer))
            self.assertNotIn(key, logged)
        after = {path: path.read_bytes() for path in Path(self.rig.prefix).rglob("*") if path.is_file()}
        self.assertEqual(before, after)
        self.assertFalse(Path(self.rig.prefix, "run/lares-host-helper/result.json").exists())
        self.assertEqual(self.rig.restarts, [])
        self.assertIsNone(self.rig.helper.running)

    def test_answers_beside_a_running_change(self) -> None:
        self.rig.helper.running = "request-0001"
        self.addCleanup(setattr, self.rig.helper, "running", None)
        answer, _ = self.ask()
        self.assertTrue(answer["ok"])

    def test_takes_nothing_else(self) -> None:
        for payload in ({"vendor": "openai"}, {"key": KEY}, {"url": "https://example.invalid/"}):
            answer, logged = self.ask(payload)
            self.assertFalse(answer["ok"])
            self.assertNotIn(KEY, json.dumps(answer) + logged)
        self.assertEqual(self.vendors.sent, [])


if __name__ == "__main__":
    unittest.main()
