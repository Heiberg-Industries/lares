import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { main, renderNativePolicy, REVIEWED_INPUT_TOKENS } from "../bin/render-native-policy.js";
import { parseBudgetNativePolicyDocument, selectBudgetNativeReviewedPolicy } from "../../keeper/lib/budget-native-host.js";
import { NATIVE_CUSTODY_POLICY_BYTES } from "../../keeper/lib/budget-native-custody.js";
import { replacementRefusal } from "../../keeper/lib/budget-key-replacement.js";
import { createHash } from "node:crypto";
import { gatewayAdmissionProfile } from "../lib/gateway-config.js";

const here = dirname(fileURLToPath(import.meta.url));
const request = {
  alias: "lares-brain", providerModel: "anthropic/claude-opus-5", gatewayUrl: "http://lares-gateway:4000",
  installationLimit: "100", personLimit: "15",
  prices: { input: "5", output: "25", cacheRead: "0.5", cacheWrite: "6.25" },
};

describe("lares budget commands", () => {
  it("covers step order, interruption and refusal against a stub docker and keeper", () => {
    execFileSync("python3", ["-B", join(here, "budget-commands-safety.py")], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  }, 60_000);

  it("the host helper answers two fixed requests, never writes a key down and puts back a change that does not hold", () => {
    execFileSync("python3", ["-B", join(here, "host-helper.py")], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  }, 60_000);

  // An update that upgrades the agents' stores stops the agents and leaves a note of which ones
  // (update.sh). `lares agent refresh` is what starts them again, and only when the note says
  // every store was verified. Run on the same stub docker and keeper as the checks above.
  it("agent refresh starts the agents an update stopped, and nothing while the stores are half upgraded", () => {
    const script = String.raw`
import importlib.util, json, sys, unittest
from pathlib import Path
spec = importlib.util.spec_from_file_location("budget_commands_safety", sys.argv[1])
safety = importlib.util.module_from_spec(spec)
spec.loader.exec_module(safety)
ok = safety.ok

class AgentsStoppedByAnUpdate(safety.BudgetCommandTests):
    def note_path(self) -> Path:
        return self.prefix / "var/lib/lares-maintenance/update/workflow-step.json"

    def write_note(self, phase: str, agents: list) -> None:
        self.note_path().parent.mkdir(parents=True, exist_ok=True)
        self.note_path().write_text(json.dumps({"version": 1, "release": "2026-10-01", "updateId": "41", "snapshotId": "9f8e7d6c",
                                                "phase": phase, "agents": agents}))

    def listed(self) -> None:
        self.keeper.answers["definition.list"] = ok([{"name": name, "status": "valid", "hash": letter * 64}
                                                     for name, letter in (("first", "a"), ("second", "b"), ("third", "c"))])
        self.keeper.answers["definition.refresh-image"] = ok({"moved": False, "state": "current", "reason": "already on this release"})

    def reconciled(self) -> list:
        return [(r["input"]["name"], r["input"]["hash"]) for r in self.keeper.requests if r["action"] == "definition.reconcile"]

    def test_starts_each_stopped_agent_once_and_removes_the_note(self) -> None:
        self.listed()
        self.write_note("migrated", ["first", "second"])
        # The keeper starts stopped agents by itself when it comes up: one is already running.
        running = {"first": False, "second": True}
        self.keeper.answers["definition.get"] = lambda request: ok({"runtime": {"running": running[request["input"]["name"]]}})
        self.keeper.answers["definition.reconcile"] = ok({"running": True, "healthy": True})
        code, output = self.run_command("agent-refresh")
        self.assertEqual(code, 0, output)
        self.assertEqual(self.reconciled(), [("first", "a" * 64)])
        self.assertIn("Starting first again on this release", output)
        self.assertIn("first is running again", output)
        self.assertNotIn("Starting second", output)
        self.assertFalse(self.note_path().exists())
        # The agents were started before the ordinary move onto the new software was asked for.
        actions = self.keeper.actions()
        self.assertLess(actions.index("definition.reconcile"), actions.index("definition.refresh-image"))
        self.assertEqual([r["input"]["name"] for r in self.keeper.requests if r["action"] == "definition.refresh-image"], ["first", "second", "third"])

    def test_an_agent_that_does_not_come_up_is_named_and_stays_on_the_note(self) -> None:
        self.listed()
        self.write_note("migrated", ["first", "second", "gone"])
        self.keeper.answers["definition.get"] = ok({"runtime": {"running": False}})
        self.keeper.answers["definition.reconcile"] = lambda request: (
            ok({"running": True, "healthy": True}) if request["input"]["name"] == "first" else ok({"running": False, "reason": "its settings were refused"}))
        code, output = self.run_command("agent-refresh")
        self.assertNotEqual(code, 0, output)
        self.assertIn("second did not start on this release: its settings were refused. Start it with: sudo lares agent start second", output)
        self.assertIn("gone was stopped by the update and the keeper does not list it as ready to run", output)
        self.assertEqual(json.loads(self.note_path().read_text())["agents"], ["second", "gone"])
        self.assertEqual(json.loads(self.note_path().read_text())["phase"], "migrated")

    def test_starts_nothing_while_the_stores_are_not_all_verified(self) -> None:
        for phase in ("stopping", "migrating"):
            self.listed()
            self.write_note(phase, ["first", "second"])
            self.keeper.requests.clear()
            code, output = self.run_command("agent-refresh")
            self.assertNotEqual(code, 0, output)
            self.assertIn("stopped before every agent store was upgraded and verified, so no agent was started", output)
            self.assertIn("Run the same update again", output)
            self.assertEqual(self.keeper.actions(), [])
            self.assertEqual(json.loads(self.note_path().read_text())["agents"], ["first", "second"])

    def test_a_note_it_cannot_read_starts_nothing(self) -> None:
        self.listed()
        self.note_path().parent.mkdir(parents=True, exist_ok=True)
        self.note_path().write_text("{not json")
        code, output = self.run_command("agent-refresh")
        self.assertNotEqual(code, 0, output)
        self.assertIn("cannot be read, so no agent was started", output)
        self.assertEqual(self.keeper.actions(), [])

    def test_without_a_note_it_behaves_as_before(self) -> None:
        self.listed()
        code, output = self.run_command("agent-refresh")
        self.assertEqual(code, 0, output)
        self.assertNotIn("definition.reconcile", self.keeper.actions())

    # An update started by an older release's lares program never moves the database access rules, but it
    # ends by running this command. So agent-refresh finishes the move first, once, and only when it is owed.
    def policy_calls(self, owed: bool, move_code: int = 0, broken: bool = False, folder: bool = True) -> list:
        import subprocess
        from unittest import mock
        calls = []
        if folder:
            custody = self.prefix / "var/lib/lares-maintenance/custody"
            custody.mkdir(parents=True, exist_ok=True)
            custody.chmod(0o700)
            (custody / "operation.lock").touch(mode=0o600)
            (custody / "operation.lock").chmod(0o600)
        budget_real = safety.REAL_MOVE_PENDING_POLICY
        safety.budget.move_pending_policy = budget_real
        self.addCleanup(setattr, safety.budget, "move_pending_policy", lambda prefix: None)
        state = {"owed": owed, "broken": broken}
        real = subprocess.run
        def fake(arguments, *args, **kwargs):
            if isinstance(arguments, list) and any(str(part).endswith("maintenance-custody.py") for part in arguments):
                calls.append(arguments[2])
                if arguments[2] == "policy-pending":
                    if state["broken"]:
                        return subprocess.CompletedProcess(arguments, 1, stdout="", stderr="the receipt cannot be read")
                    return subprocess.CompletedProcess(arguments, 0, stdout="pending\n" if state["owed"] else "current\n", stderr="")
                if arguments[2] == "run-normal":
                    state["owed"] = state["owed"] and move_code != 0
                    return subprocess.CompletedProcess(arguments, move_code)
            return real(arguments, *args, **kwargs)
        self.addCleanup(mock.patch.stopall)
        mock.patch.object(subprocess, "run", fake).start()
        return calls

    def test_moves_the_access_rules_first_when_an_older_update_left_them_owed(self) -> None:
        self.listed()
        calls = self.policy_calls(owed=True)
        code, output = self.run_command("agent-refresh")
        self.assertEqual(code, 0, output)
        self.assertEqual(calls, ["policy-pending", "run-normal"])
        self.assertIn("moving them to this release's", output)
        self.assertIn("definition.refresh-image", self.keeper.actions())
        # Run again: nothing is owed any more, so nothing moves twice.
        code, output = self.run_command("agent-refresh")
        self.assertEqual(code, 0, output)
        self.assertEqual(calls, ["policy-pending", "run-normal", "policy-pending"])

    def test_moves_nothing_when_the_current_update_program_already_did(self) -> None:
        self.listed()
        calls = self.policy_calls(owed=False)
        code, output = self.run_command("agent-refresh")
        self.assertEqual(code, 0, output)
        self.assertEqual(calls, ["policy-pending"])

    def test_a_waiting_notion_key_change_says_what_to_run_once(self) -> None:
        self.listed()
        self.keeper.answers["definition.refresh-image"] = {"ok": False, "outcome": "refused",
            "error": "Credential recovery required before changing agents or connections"}
        code, output = self.run_command("agent-refresh")
        self.assertNotEqual(code, 0, output)
        self.assertIn("first stays on the previous software: the keeper refused", output)
        line = "A Notion key change is waiting to be finished. Run sudo lares notion recover, then sudo lares agent refresh."
        self.assertEqual(output.count(line), 1, output)
        self.assertGreater(output.index(line), output.index("third stays on the previous software"))

    def test_another_refusal_does_not_mention_notion(self) -> None:
        self.listed()
        self.keeper.answers["definition.refresh-image"] = {"ok": False, "outcome": "refused", "error": "something else"}
        code, output = self.run_command("agent-refresh")
        self.assertNotEqual(code, 0, output)
        self.assertNotIn("Notion key change", output)

    def test_a_server_without_a_maintenance_folder_has_nothing_to_move(self) -> None:
        self.listed()
        calls = self.policy_calls(owed=True, folder=False)
        self.assertFalse((self.prefix / "var/lib/lares-maintenance/custody").exists())
        code, output = self.run_command("agent-refresh")
        self.assertEqual(code, 0, output)
        self.assertEqual(calls, [])
        self.assertIn("definition.refresh-image", self.keeper.actions())

    def test_a_status_check_that_fails_stops_before_any_agent_is_touched(self) -> None:
        self.listed()
        calls = self.policy_calls(owed=False, broken=True)
        code, output = self.run_command("agent-refresh")
        self.assertNotEqual(code, 0, output)
        self.assertIn("could not be checked", output)
        self.assertIn("the receipt cannot be read", output)
        self.assertEqual(calls, ["policy-pending"])
        self.assertEqual(self.keeper.actions(), [])

    def test_a_move_that_fails_stops_before_any_agent_is_touched(self) -> None:
        self.listed()
        self.policy_calls(owed=True, move_code=70)
        code, output = self.run_command("agent-refresh")
        self.assertNotEqual(code, 0, output)
        self.assertIn("could not be moved to this release's version (exit 70)", output)
        self.assertIn("No agent was restarted. Run the same update again", output)
        self.assertEqual(self.keeper.actions(), [])

names = [name for name in dir(AgentsStoppedByAnUpdate) if name.startswith("test_") and name not in dir(safety.BudgetCommandTests)]
suite = unittest.TestSuite(AgentsStoppedByAnUpdate(name) for name in sorted(names))
result = unittest.TextTestRunner(stream=sys.stderr, verbosity=1).run(suite)
if len(names) != 12 or result.testsRun != 12 or not result.wasSuccessful():
    sys.exit(1)
`;
    const result = spawnSync("python3", ["-B", "-c", script, join(here, "budget-commands-safety.py")], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
  }, 60_000);

  // A change to the Notion key that stopped half-way (the keeper stopped an agent and never started it) is finished
  // from the host: the command reads the keeper's journal version and sends the host-only recovery once, with it.
  it("notion recover sends the keeper's recovery once with the version it reported, and says what was put back", () => {
    const script = String.raw`
import importlib.util, sys, unittest
spec = importlib.util.spec_from_file_location("budget_commands_safety", sys.argv[1])
safety = importlib.util.module_from_spec(spec)
spec.loader.exec_module(safety)
ok = safety.ok

def status(state, revision=7, consumers=("helper",)):
    return ok({"slot": "notion:shared", "state": state, "guidance": "inspect-journal" if state == "recovery-required" else None,
               "revision": revision, "activeRevision": "33333333-3333-4333-8333-333333333333", "candidateRevision": None,
               "phase": None, "test": None, "consumers": [{"name": n, "category": "owned-agent", "incarnation": None} for n in consumers],
               "activation": [], "rollback": [], "grants": []})

class NotionRecover(safety.BudgetCommandTests):
    def recovers(self):
        return [r["input"] for r in self.keeper.requests if r["action"] == "credential.recover"]

    def test_puts_the_key_back_and_names_the_agent_started_again(self) -> None:
        self.keeper.answers["credential.status"] = status("recovery-required", revision=7)
        self.keeper.answers["credential.recover"] = ok({**status("applied", revision=11)["result"], "grants": [],
            "rollback": [{"name": "helper", "revision": "33333333-3333-4333-8333-333333333333", "state": "complete"}]})
        code, output = self.run_command("notion-recover")
        self.assertEqual(code, 0, output)
        self.assertEqual(self.keeper.actions(), ["credential.status", "credential.recover"])
        self.assertEqual(self.recovers(), [{"slot": "notion:shared", "expectedRevision": 7}])
        self.assertIn("A change to the Notion key stopped half-way. Putting the key back as it was before that change, and starting again: helper.", output)
        self.assertIn("Restored: the Notion key is the one in use before the change. No agent is switched on for Notion.", output)
        self.assertIn("Started again: helper.", output)
        self.assertIn("switch an agent on for Notion again, use the Notion page under Integrations", output)
        self.assertEqual(self.docker_calls(), [])

    def test_names_the_agents_still_switched_on_and_a_disconnected_key(self) -> None:
        self.keeper.answers["credential.status"] = status("recovery-required")
        self.keeper.answers["credential.recover"] = ok({**status("applied")["result"], "grants": [{"agent": "other", "purposes": ["clipping"]}]})
        code, output = self.run_command("notion-recover")
        self.assertEqual(code, 0, output)
        self.assertIn("Agents switched on for Notion: other.", output)
        self.assertIn("No agent needed starting again.", output)
        self.keeper.answers["credential.recover"] = ok(status("disconnected")["result"])
        code, output = self.run_command("notion-recover")
        self.assertEqual(code, 0, output)
        self.assertIn("Restored: Notion is not connected, as before the change.", output)

    def test_nothing_waiting_sends_nothing(self) -> None:
        self.keeper.answers["credential.status"] = status("applied")
        code, output = self.run_command("notion-recover")
        self.assertEqual(code, 0, output)
        self.assertIn("Nothing to recover: no change to the Notion key is waiting half-way (the keeper reports: applied). Nothing was changed.", output)
        self.assertEqual(self.keeper.actions(), ["credential.status"])

    def test_a_refusal_is_said_with_its_reason_and_where_to_look(self) -> None:
        self.keeper.answers["credential.status"] = status("recovery-required")
        self.keeper.answers["credential.recover"] = {"ok": False, "outcome": "refused", "error": "Credential revision changed; refresh status"}
        code, output = self.run_command("notion-recover")
        self.assertEqual(code, 78, output)
        self.assertIn("The keeper refused the recovery: Credential revision changed; refresh status Nothing was changed.", output)
        self.assertIn("logs --tail 100 lares-keeper", output)
        self.assertEqual(len(self.recovers()), 1)

    def test_an_unfinished_recovery_says_agents_may_be_stopped_and_to_run_it_again(self) -> None:
        self.keeper.answers["credential.status"] = status("recovery-required")
        self.keeper.answers["credential.recover"] = {"ok": False, "outcome": "unknown", "error": "keeper: outcome uncertain; inspect credential status; do not retry automatically"}
        code, output = self.run_command("notion-recover")
        self.assertEqual(code, 78, output)
        self.assertIn("The recovery did not finish", output)
        self.assertIn("Some agents may still be stopped", output)
        self.assertIn("then run sudo lares notion recover again", output)
        self.assertEqual(len(self.recovers()), 1)

    def test_a_status_without_a_version_sends_nothing(self) -> None:
        self.keeper.answers["credential.status"] = status("recovery-required", revision=None)
        code, output = self.run_command("notion-recover")
        self.assertEqual(code, 78, output)
        self.assertIn("did not report which version", output)
        self.assertEqual(self.keeper.actions(), ["credential.status"])

names = [name for name in dir(NotionRecover) if name.startswith("test_") and name not in dir(safety.BudgetCommandTests)]
suite = unittest.TestSuite(NotionRecover(name) for name in sorted(names))
result = unittest.TextTestRunner(stream=sys.stderr, verbosity=1).run(suite)
if len(names) != 6 or result.testsRun != 6 or not result.wasSuccessful():
    sys.exit(1)
`;
    const result = spawnSync("python3", ["-B", "-c", script, join(here, "budget-commands-safety.py")], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
  }, 60_000);

  // An update holds the maintenance run lock exclusively for its whole length while it stops the
  // keeper and the agents and upgrades their stores (maintenance-custody.py). Every one of these
  // commands can start, restart or recreate the keeper or an agent, so each holds the same lock
  // shared: refused while an update runs, and no update can begin while it runs.
  it("every agent and budget command is refused while an update runs, and holds off an update while it runs", () => {
    const script = String.raw`
import fcntl, importlib.util, os, sys, unittest
from pathlib import Path
spec = importlib.util.spec_from_file_location("budget_commands_safety", sys.argv[1])
safety = importlib.util.module_from_spec(spec)
spec.loader.exec_module(safety)
ok = safety.ok

COMMANDS = (
    ("agent-start", "first"),
    ("setup", "--installation-limit", "100", "--person-limit", "15", "--yes"),
    ("recover",),
    ("agent-refresh",),
    ("agent-import", "/nonexistent-agent-folder"),
    ("agent-provider-key", "remove", "first"),
    ("notion-recover",),
)

class BesideAnUpdate(safety.BudgetCommandTests):
    def run_lock(self) -> Path:
        custody = self.prefix / "var/lib/lares-maintenance/custody"
        custody.mkdir(mode=0o700, exist_ok=True)
        custody.chmod(0o700)
        return custody / "operation.lock"

    def hold(self, mode: int) -> int:
        """The lock as the gatekeeper holds it: exclusively for an update, shared for a backup."""
        fd = os.open(self.run_lock(), os.O_RDWR | os.O_CREAT, 0o600)
        fcntl.flock(fd, mode | fcntl.LOCK_NB)
        return fd

    def listed(self) -> None:
        self.keeper.answers["definition.list"] = ok([{"name": "first", "status": "valid", "hash": "a" * 64}])
        self.keeper.answers["definition.refresh-image"] = ok({"moved": False, "state": "current", "reason": "already on this release"})

    def test_each_command_is_refused_while_an_update_runs_and_changes_nothing(self) -> None:
        update = self.hold(fcntl.LOCK_EX)
        try:
            for command in COMMANDS:
                code, output = self.run_command(*command)
                self.assertEqual(code, 78, (command, output))
                self.assertIn("an update is running on this server, so this did not start and nothing was changed", output, command)
                self.assertIn("Wait until the update has finished, then run this again", output, command)
                self.assertEqual(self.docker_calls(), [], command)
                self.assertEqual(self.keeper.requests, [], command)
        finally:
            os.close(update)
        self.listed()
        code, output = self.run_command("agent-refresh")
        self.assertEqual(code, 0, output)

    def test_a_backup_beside_it_changes_nothing(self) -> None:
        backup = self.hold(fcntl.LOCK_SH)
        try:
            self.listed()
            code, output = self.run_command("agent-refresh")
            self.assertEqual(code, 0, output)
        finally:
            os.close(backup)

    def test_an_update_cannot_begin_while_a_command_runs_and_can_once_it_has_ended(self) -> None:
        tried = []
        def refresh(request):
            fd = os.open(self.run_lock(), os.O_RDWR)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                tried.append("admitted")
            except BlockingIOError:
                tried.append("refused")
            finally:
                os.close(fd)
            return ok({"moved": False, "state": "current", "reason": "already on this release"})
        self.run_lock()
        self.listed()
        self.keeper.answers["definition.refresh-image"] = refresh
        code, output = self.run_command("agent-refresh")
        self.assertEqual(code, 0, output)
        self.assertEqual(tried, ["refused"])
        os.close(self.hold(fcntl.LOCK_EX))
        self.assertEqual(stat_mode(self.run_lock()), 0o600)

    def test_a_maintenance_folder_it_cannot_trust_starts_nothing(self) -> None:
        self.run_lock().parent.chmod(0o755)
        code, output = self.run_command("agent-start", "first")
        self.assertEqual(code, 78, output)
        self.assertIn("I cannot tell whether an update is running", output)
        self.assertEqual(self.keeper.requests, [])

    def test_a_server_without_a_maintenance_folder_runs_as_before(self) -> None:
        self.listed()
        code, output = self.run_command("agent-refresh")
        self.assertEqual(code, 0, output)
        self.assertFalse((self.prefix / "var/lib/lares-maintenance/custody").exists())

def stat_mode(path: Path) -> int:
    return path.stat().st_mode & 0o777

names = [name for name in dir(BesideAnUpdate) if name.startswith("test_") and name not in dir(safety.BudgetCommandTests)]
suite = unittest.TestSuite(BesideAnUpdate(name) for name in sorted(names))
result = unittest.TextTestRunner(stream=sys.stderr, verbosity=1).run(suite)
if len(names) != 5 or result.testsRun != 5 or not result.wasSuccessful():
    sys.exit(1)
`;
    const result = spawnSync("python3", ["-B", "-c", script, join(here, "budget-commands-safety.py")], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
  }, 60_000);

  it("the lares command hands budget and agent commands the release's pinned image", () => {
    const root = mkdtempSync(join(tmpdir(), "lares-wrapper-"));
    try {
      const release = join(root, "opt", "lares", "releases", "r1"), ops = join(release, "services", "box", "ops"), bin = join(root, "bin");
      mkdirSync(ops, { recursive: true });
      mkdirSync(bin);
      symlinkSync(release, join(root, "opt", "lares", "current"));
      for (const name of ["lares", "engine-run.sh"]) copyFileSync(join(here, "..", "ops", name), join(ops, name));
      const image = `example.invalid/keeper@sha256:${"a".repeat(64)}`;
      writeFileSync(join(release, "release.json"), JSON.stringify({ images: { "lares-keeper": image } }));
      writeFileSync(join(ops, "budget-commands.py"), "import sys\nprint(' '.join(sys.argv[1:]))\n");
      writeFileSync(join(bin, "id"), "#!/bin/sh\necho 0\n");
      chmodSync(join(bin, "id"), 0o755);
      const lares = (...args: string[]) => spawnSync("bash", [join(ops, "lares"), ...args], {
        encoding: "utf8", env: { ...process.env, LARES_PREFIX: root, PATH: `${bin}:${process.env.PATH}` },
      });
      const setup = lares("budget", "setup", "--yes");
      expect(setup.status).toBe(0);
      expect(setup.stdout).toContain(`--image ${image}`);
      expect(setup.stdout.trim().endsWith("setup --yes")).toBe(true);
      const start = lares("agent", "start", "my-agent", "--member", "person@example.test");
      expect(start.status).toBe(0);
      expect(start.stdout.trim().endsWith("agent-start my-agent --member person@example.test")).toBe(true);
      const refresh = lares("agent", "refresh");
      expect(refresh.status).toBe(0);
      expect(refresh.stdout.trim().endsWith("agent-refresh")).toBe(true);
      const bringAcross = lares("agent", "import", "/srv/old-agents", "--yes");
      expect(bringAcross.status).toBe(0);
      expect(bringAcross.stdout.trim().endsWith("agent-import /srv/old-agents --yes")).toBe(true);
      const keySet = lares("agent", "provider-key", "set", "my-agent", "--key-file", "/root/key");
      expect(keySet.status).toBe(0);
      expect(keySet.stdout.trim().endsWith("agent-provider-key set my-agent --key-file /root/key")).toBe(true);
      const keyRemove = lares("agent", "provider-key", "remove", "my-agent");
      expect(keyRemove.status).toBe(0);
      expect(keyRemove.stdout.trim().endsWith("agent-provider-key remove my-agent")).toBe(true);
      expect(lares("agent", "provider-key", "set").status).toBe(64);
      expect(lares("agent", "provider-key").status).toBe(64);
      expect(lares("agent", "import").status).toBe(64);
      expect(lares("agent", "refresh", "my-agent").status).toBe(64);
      expect(lares("budget").status).toBe(64);
      expect(lares("agent", "stop", "my-agent").status).toBe(64);
      expect(lares("agent", "start").status).toBe(64);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the reviewed budget policy", () => {
  it("builds a policy the keeper accepts, with the agreed hold at the suggested prices", () => {
    const result = renderNativePolicy(request);
    expect(result.maximumLiability).toBe("1.0346");
    expect(REVIEWED_INPUT_TOKENS).toBe(100_000);
    expect(parseBudgetNativePolicyDocument(JSON.stringify(result.policy))).toEqual(result.policy);
    const [policy] = result.policy.policies;
    expect(policy!.key.models).toEqual(["lares-brain"]);
    expect(policy!.key.blocked).toBe(true);
    expect(policy!.team.maxBudget).toBe("100");
    expect(policy!.user.maxBudget).toBe("15");
    expect(policy!.membership.maxBudget).toBe("15");
    expect(policy!.key.maxBudget).toBe("15");
    expect(result.policy.endpointHash).toBe(createHash("sha256")
      .update("lares.native-endpoint.v1\0http://lares-gateway:4000\0https://api.anthropic.com").digest("hex"));
  });

  it("writes amounts the way the ledger stores them", () => {
    const result = renderNativePolicy({ ...request, installationLimit: "100.50", personLimit: "12.50" });
    expect(result.installationLimit).toBe("100.5");
    expect(result.personLimit).toBe("12.5");
  });

  it("refuses a limit below what one call can hold", () => {
    expect(() => renderNativePolicy({ ...request, personLimit: "1" })).toThrow(/One model call can cost up to \$1\.0346/);
    expect(() => renderNativePolicy({ ...request, personLimit: "1.0346" })).not.toThrow();
  });

  it("refuses a person limit above the installation limit, and unusable amounts", () => {
    expect(() => renderNativePolicy({ ...request, personLimit: "101" })).toThrow(/above the installation limit/);
    for (const bad of ["0", "-1", "ten", "", "1e3"]) {
      expect(() => renderNativePolicy({ ...request, personLimit: bad }), bad).toThrow(/per-person limit/);
    }
    expect(() => renderNativePolicy({ ...request, prices: { ...request.prices, input: "cheap" } })).toThrow(/input price/);
    expect(() => renderNativePolicy({ ...request, providerModel: "local/some-model" })).toThrow(/Anthropic, OpenAI or Mistral/);
  });


  // Captured from the renderer before the other aliases were priced: the brain's policy must stay byte for byte what it was.
  const BRAIN_POLICY_BYTES = '{"capability":{"version":1,"provider":"anthropic","model":"claude-opus-5","providerBaseUrl":"https://api.anthropic.com","aliases":["lares-brain","lares-writer","lares-utility","lares-gate"],"maxBodyBytes":1048576,"maxOutputTokens":16384},"pricing":{"version":1,"capabilityHash":"584dce29dbec5a7a5809f13d3aa0ba6bf76fd09c1463146dd2dca6e560c2ffda","format":"anthropic","limits":{"inputTokens":100000,"outputTokens":16384},"usdPerMillionTokens":{"input":"5","output":"25","cacheRead":"0.5","cacheWrite":"6.25"}},"maximumLiability":"1.0346","team":{"maxBudget":"100","models":["lares-brain","lares-writer","lares-utility","lares-gate"],"budgetDuration":"1d"},"user":{"maxBudget":"15","userRole":"internal_user","autoCreateKey":false},"membership":{"maxBudget":"15","allowedModels":["lares-brain","lares-writer","lares-utility","lares-gate"],"budgetDuration":"1d","role":"user"},"key":{"maxBudget":"15","models":["lares-brain"],"budgetDuration":"1d","keyType":"llm_api","blocked":true}}';
  const sonnet = { input: "3", output: "15", cacheRead: "0.3", cacheWrite: "3.75" };
  const haiku = { input: "1", output: "5", cacheRead: "0.1", cacheWrite: "1.25" };
  const embedding = { model: "mistral-embed", baseUrl: "https://api.mistral.ai/v1" };

  it("keeps the brain's policy first and byte for byte what it was, and prices the other served aliases with the brain's rates", () => {
    const plain = renderNativePolicy(request);
    expect(JSON.stringify(plain.policy.policies[0])).toBe(BRAIN_POLICY_BYTES);
    expect(plain.policy.policies.map(policy => policy.key.models[0])).toEqual(["lares-brain", "lares-writer", "lares-utility", "lares-gate"]);
    for (const policy of plain.policy.policies) {
      expect(policy.pricing).toEqual(plain.policy.policies[0]!.pricing);
      expect(policy.team).toEqual(plain.policy.policies[0]!.team);
      expect(policy.user).toEqual(plain.policy.policies[0]!.user);
      expect(policy.membership).toEqual(plain.policy.policies[0]!.membership);
      expect(policy.key.blocked).toBe(true);
    }
    expect(plain.pricedAliases.map(entry => [entry.alias, entry.model])).toEqual([
      ["lares-brain", "anthropic/claude-opus-5"], ["lares-writer", "anthropic/claude-opus-5"],
      ["lares-utility", "anthropic/claude-opus-5"], ["lares-gate", "anthropic/claude-opus-5"],
    ]);
  });

  it("renders a job the owner chose not to count with no price, no hold, and every other job exactly as before", () => {
    const purposeModels = { writer: "anthropic/claude-sonnet-4-6", gate: "anthropic/claude-made-up-9" };
    const counted = renderNativePolicy({ ...request, purposeModels, aliasPrices: { "lares-writer": sonnet, "lares-gate": haiku } });
    const result = renderNativePolicy({ ...request, purposeModels, aliasPrices: { "lares-writer": sonnet }, notCounted: ["lares-gate"] });
    const gate = result.policy.policies[3]!;
    expect(gate.pricing.notCounted).toBe(true);
    expect(gate.pricing.usdPerMillionTokens).toEqual({ input: "0", output: "0", cacheRead: "0", cacheWrite: "0" });
    expect(gate.maximumLiability).toBe("0.000000000000000001");
    expect(gate.key.models).toEqual(["lares-gate"]);
    expect(result.pricedAliases[3]).toEqual({ alias: "lares-gate", model: "anthropic/claude-made-up-9", prices: gate.pricing.usdPerMillionTokens, notCounted: true });
    // Every other job is byte for byte what it is without the choice.
    for (const index of [0, 1, 2]) {
      expect(JSON.stringify(result.policy.policies[index]).replace(/"capabilityHash":"[a-f0-9]{64}"/, "")).toBe(JSON.stringify(counted.policy.policies[index]).replace(/"capabilityHash":"[a-f0-9]{64}"/, ""));
      expect(result.pricedAliases[index]).not.toHaveProperty("notCounted");
    }
    expect(parseBudgetNativePolicyDocument(JSON.stringify(result.policy))).toEqual(result.policy);
    // An ordinary priced job has no flag at all, so its policy does not move.
    expect(JSON.stringify(counted.policy.policies[3])).not.toContain("notCounted");
  });

  it("does not hold a not counted job to the per-person limit that a priced job at the same size must fit under", () => {
    const dear = { input: "500", output: "2500", cacheRead: "50", cacheWrite: "625" };
    const tight = { ...request, purposeModels: { writer: "anthropic/claude-opus-5-5" } };
    expect(() => renderNativePolicy({ ...tight, aliasPrices: { "lares-writer": dear } })).toThrow(/more than the per-person limit/);
    expect(renderNativePolicy({ ...tight, notCounted: ["lares-writer"] }).policy.policies[1]!.pricing.notCounted).toBe(true);
  });

  it("only lets a job become not counted by moving it to another model, never by flipping the same model", () => {
    const gateOn = (model: string) => ({ ...request, purposeModels: { gate: model } });
    const before = renderNativePolicy({ ...gateOn("anthropic/claude-made-up-9"), aliasPrices: { "lares-gate": haiku } });
    const held = new Map(before.policy.policies.map(policy => [policy.key.models[0]!, policy]));
    const sameModel = renderNativePolicy({ ...gateOn("anthropic/claude-made-up-9"), notCounted: ["lares-gate"] });
    expect(replacementRefusal(sameModel.policy, held, undefined)).toMatch(/changes the prices of lares-gate/);
    // The other direction too: a job that was not counted cannot get a price for the model it already runs.
    const uncounted = new Map(sameModel.policy.policies.map(policy => [policy.key.models[0]!, policy]));
    expect(replacementRefusal(before.policy, uncounted, undefined)).toMatch(/changes the prices of lares-gate/);
    const moved = renderNativePolicy({ ...gateOn("anthropic/claude-made-up-10"), notCounted: ["lares-gate"] });
    expect(replacementRefusal(moved.policy, held, undefined)).toBeUndefined();
    // An unchanged policy is never refused.
    expect(replacementRefusal(before.policy, held, undefined)).toBeUndefined();
  });

  it("refuses Not counted for anything but a job's own model name, for prices given as well, and for a name given twice", () => {
    const purposeModels = { writer: "anthropic/claude-sonnet-4-6" };
    expect(() => renderNativePolicy({ ...request, notCounted: ["lares-brain"] })).toThrow(/only a job's own model name/i);
    expect(() => renderNativePolicy({ ...request, notCounted: ["lares-gate"] })).not.toThrow();
    expect(() => renderNativePolicy({ ...request, notCounted: ["lares-nope"] })).toThrow(/only a job's own model name/i);
    expect(() => renderNativePolicy({ ...request, embedding, aliasPrices: { "lares-embed": { input: "0.1" } }, notCounted: ["lares-embed"] })).toThrow(/only a job's own model name/i);
    expect(() => renderNativePolicy({ ...request, purposeModels, aliasPrices: { "lares-writer": sonnet }, notCounted: ["lares-writer"] })).toThrow(/either given prices or not counted/);
    expect(() => renderNativePolicy({ ...request, purposeModels, notCounted: ["lares-writer", "lares-writer"] })).toThrow(/at most once/);
    // A job that is not counted needs no price, but a counted job without one is still refused.
    expect(() => renderNativePolicy({ ...request, purposeModels })).toThrow(/needs its prices/);
  });

  it("prices a job moved to another vendor on that vendor's wire, and leaves every virtual key's shape as it was", () => {
    const plain = renderNativePolicy(request);
    const purposeModels = { writer: "openai/gpt-5.4-nano", utility: "mistral/mistral-small-latest" };
    const openai = { input: "0.2", output: "1.25", cacheRead: "0.02", cacheWrite: "0" };
    const mistral = { input: "0.2", output: "0.6", cacheRead: "0", cacheWrite: "0" };
    const moved = renderNativePolicy({ ...request, purposeModels, aliasPrices: { "lares-writer": openai, "lares-utility": mistral } });
    const [, writer, utility] = moved.policy.policies;
    expect(writer!.pricing.format).toBe("openai");
    expect(utility!.pricing.format).toBe("openai");
    expect(moved.policy.policies[0]!.pricing.format).toBe("anthropic");
    // Only the moved jobs say so; the brain's pricing, and so its hash, is unchanged.
    expect([writer, utility].map(entry => (entry!.pricing as { otherVendor?: boolean }).otherVendor)).toEqual([true, true]);
    expect("otherVendor" in moved.policy.policies[0]!.pricing).toBe(false);
    expect(moved.pricedAliases.map(entry => entry.model)).toEqual(
      ["anthropic/claude-opus-5", "openai/gpt-5.4-nano", "mistral/mistral-small-latest", "anthropic/claude-opus-5"]);
    // A job needs its price: a vendor change does not borrow the brain's.
    expect(() => renderNativePolicy({ ...request, purposeModels })).toThrow(/openai\/gpt-5.*needs its prices/);
    // Per-agent virtual keys name only job aliases, so moving a job to another vendor changes none of them.
    moved.policy.policies.forEach((entry, index) => {
      const before = plain.policy.policies[index]!;
      expect(entry.key).toEqual(before.key);
      expect(entry.team).toEqual(before.team);
      expect(entry.membership).toEqual(before.membership);
      expect(entry.user).toEqual(before.user);
    });
    expect(parseBudgetNativePolicyDocument(JSON.stringify(moved.policy))).toEqual(moved.policy);
  });

  it("reviews the exact profile the gateway runs and prices a purpose that has a model of its own from that model's rates", () => {
    const plain = renderNativePolicy(request);
    const purposeModels = { writer: "anthropic/claude-sonnet-4-6", gate: "anthropic/claude-haiku-4-5" };
    const result = renderNativePolicy({ ...request, purposeModels, aliasPrices: { "lares-writer": sonnet, "lares-gate": haiku } });
    const [brain, writer, utility, gate] = result.policy.policies;
    expect(brain!.capability).toEqual(gatewayAdmissionProfile({ alias: request.alias, providerModel: request.providerModel, purposeModels }));
    expect(brain!.pricing.usdPerMillionTokens).toEqual(request.prices);
    expect(writer!.pricing.usdPerMillionTokens).toEqual(sonnet);
    expect(utility!.pricing.usdPerMillionTokens).toEqual(request.prices);
    expect(gate!.pricing.usdPerMillionTokens).toEqual(haiku);
    expect(gate!.key.models).toEqual(["lares-gate"]);
    expect(writer!.maximumLiability).toBe("0.62076");
    expect(brain!.pricing.capabilityHash).not.toBe(plain.policy.policies[0]!.pricing.capabilityHash);
    expect(result.pricedAliases.map(entry => [entry.alias, entry.model])).toEqual([
      ["lares-brain", "anthropic/claude-opus-5"], ["lares-writer", "anthropic/claude-sonnet-4-6"],
      ["lares-utility", "anthropic/claude-opus-5"], ["lares-gate", "anthropic/claude-haiku-4-5"],
    ]);
    expect(parseBudgetNativePolicyDocument(JSON.stringify(result.policy))).toEqual(result.policy);
    expect(result.model).toBe("anthropic/claude-opus-5");
    // A purpose model equal to the brain model is the default, so nothing changes and no prices are needed.
    const same = renderNativePolicy({ ...request, purposeModels: { writer: request.providerModel } });
    expect(same.policy).toEqual(plain.policy);
    expect(() => renderNativePolicy({ ...request, purposeModels })).toThrow(/lares-writer.*needs its prices/);
    expect(() => renderNativePolicy({ ...request, purposeModels: { writer: "anthropic/claude-sonnet-4-6" }, aliasPrices: { "lares-writer": { ...sonnet, input: "cheap" } } })).toThrow(/input price/);
    expect(() => renderNativePolicy({ ...request, aliasPrices: { "lares-embed": { input: "0.1" } } })).toThrow(/does not serve/);
    expect(() => renderNativePolicy({ ...request, aliasPrices: { "lares-brain": sonnet } })).toThrow(/does not serve/);
    expect(() => renderNativePolicy({ ...request, purposeModels: { writer: "openai/gpt-4o-mini" } })).toThrow(/openai\/gpt-4o-mini.*needs its prices/);
    expect(() => renderNativePolicy({ ...request, purposeModels: { brain: "anthropic/x" } as never })).toThrow(/Only the writer, utility and gate/);
  });

  it("prices the embedding alias on input tokens alone, held at the most one call may carry", () => {
    const plain = renderNativePolicy(request);
    const result = renderNativePolicy({ ...request, embedding, aliasPrices: { "lares-embed": { input: "0.1" } } });
    expect(result.policy.policies).toHaveLength(5);
    const embed = result.policy.policies[4]!;
    expect(embed.capability).toEqual(gatewayAdmissionProfile({ alias: request.alias, providerModel: request.providerModel, embedding }));
    expect(embed.pricing.format).toBe("embedding");
    expect(embed.pricing.limits).toEqual({ inputTokens: 32 * 8192, outputTokens: 1 });
    expect(embed.pricing.usdPerMillionTokens).toEqual({ input: "0.1", output: "0", cacheRead: "0", cacheWrite: "0" });
    expect(embed.maximumLiability).toBe("0.0262144");
    expect(embed.key.models).toEqual(["lares-embed"]);
    expect(result.policy.policies[0]!.pricing.format).toBe("anthropic");
    expect(result.maximumLiability).toBe(plain.maximumLiability);
    expect(result.pricedAliases[4]).toEqual({ alias: "lares-embed", model: "mistral-embed", prices: { input: "0.1", output: "0", cacheRead: "0", cacheWrite: "0" } });
    const small = renderNativePolicy({ ...request, embedding: { ...embedding, maxInputTokens: "2048" }, aliasPrices: { "lares-embed": { input: "0.1" } } });
    expect(small.policy.policies[4]!.pricing.limits.inputTokens).toBe(32 * 2048);
    expect(parseBudgetNativePolicyDocument(JSON.stringify(result.policy))).toEqual(result.policy);
    expect(() => renderNativePolicy({ ...request, embedding })).toThrow(/needs an input price/);
    expect(() => renderNativePolicy({ ...request, embedding, aliasPrices: { "lares-embed": { input: "0" } } })).toThrow(/must not all be zero/);
    expect(() => renderNativePolicy({ ...request, embedding: { ...embedding, baseUrl: "http://api.mistral.ai/v1" }, aliasPrices: { "lares-embed": { input: "0.1" } } })).toThrow(/HTTPS/);
    expect(() => renderNativePolicy({ ...request, embedding: { ...embedding, maxInputTokens: "many" }, aliasPrices: { "lares-embed": { input: "0.1" } } })).toThrow(/MAX_INPUT_TOKENS/);
  });

  it("checks the per-person limit against every alias, and keeps five policies under the custody size limit", () => {
    const purposeModels = { writer: "anthropic/claude-sonnet-4-6", utility: "anthropic/claude-haiku-4-5", gate: "anthropic/claude-haiku-4-5" };
    const aliasPrices = { "lares-writer": sonnet, "lares-utility": haiku, "lares-gate": haiku, "lares-embed": { input: "0.1" } };
    const five = renderNativePolicy({ ...request, purposeModels, embedding, aliasPrices });
    expect(five.policy.policies).toHaveLength(5);
    expect(Buffer.byteLength(JSON.stringify(five.policy), "utf8")).toBeLessThan(NATIVE_CUSTODY_POLICY_BYTES);
    // A pricier writer than the brain: the limit that suits the brain is too low for it.
    expect(() => renderNativePolicy({ ...request, personLimit: "1.0346", purposeModels: { writer: "anthropic/claude-opus-5-5" }, aliasPrices: { "lares-writer": { input: "50", output: "250", cacheRead: "5", cacheWrite: "62.5" } } }))
      .toThrow(/call to lares-writer can cost up to/);
  });

  it("selects each served alias from the document by its key, as the keeper does", () => {
    const five = renderNativePolicy({ ...request, purposeModels: { writer: "anthropic/claude-sonnet-4-6" }, embedding, aliasPrices: { "lares-writer": sonnet, "lares-embed": { input: "0.1" } } });
    const document = parseBudgetNativePolicyDocument(JSON.stringify(five.policy));
    for (const [index, alias] of ["lares-brain", "lares-writer", "lares-utility", "lares-gate", "lares-embed"].entries())
      expect(selectBudgetNativeReviewedPolicy(document, alias)).toEqual(five.policy.policies[index]);
    expect(() => selectBudgetNativeReviewedPolicy(document, "lares-other")).toThrow();
  });


  it("refuses a request with a repeated field", () => {
    expect(() => main('{"alias":"a","alias":"b"}', () => {})).toThrow();
  });
});
