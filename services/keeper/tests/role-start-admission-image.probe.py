"""CI-only generated-Compose admission proof for one neutral role runtime image."""
from __future__ import annotations

import fcntl
import importlib.util
import json
import os
import pathlib
import re
import selectors
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
import uuid

if os.environ.get("CI") != "true" or os.geteuid() != 0:
    raise SystemExit("Role startup admission proof requires the isolated CI root fixture")
if len(sys.argv) != 5:
    raise SystemExit("usage: role-start-admission-image.probe.py <role> <image> <source-sha> <proof.json>")

ROLE, IMAGE, SOURCE_SHA, PROOF_PATH = sys.argv[1:]
if ROLE not in ("chief-of-staff", "creative") or len(SOURCE_SHA) != 40:
    raise SystemExit("invalid role startup admission proof identity")
REPO = pathlib.Path(__file__).resolve().parents[3]
DB_IMAGE = json.loads((pathlib.Path(__file__).resolve().parents[3] / "services/box/third-party-images.json").read_text())["db"]  # the one pin: services/box/third-party-images.json
spec = importlib.util.spec_from_file_location("maintenance_custody", REPO / "services/box/ops/maintenance-custody.py")
custody = importlib.util.module_from_spec(spec)
assert spec and spec.loader
spec.loader.exec_module(custody)

root = pathlib.Path(tempfile.mkdtemp(prefix="lares-role-start-admission-")).resolve()
root.chmod(0o755)
custody_dir = root / "custody"
admission_dir = root / "admission"
agents_dir = root / "agents"
secrets_dir = root / "secrets"
workflow_setup_secrets_dir = root / "workflow-setup-secrets"
definition_dir = agents_dir / "matrix-agent"
for directory, mode in ((custody_dir, 0o700), (admission_dir, 0o755),
                        (agents_dir, 0o755), (definition_dir, 0o755), (secrets_dir, 0o755)):
    directory.mkdir(mode=mode)
    directory.chmod(mode)
workflow_setup_secrets_dir.mkdir(mode=0o700)
workflow_setup_secrets_dir.chmod(0o700)
installation_id = str(uuid.uuid4())
epoch = 7
custody.prepare(custody_dir, admission_dir, installation_id, epoch)
project = "lares-role-admission-" + uuid.uuid4().hex[:10]
subnet = f"172.29.{secrets.randbelow(180) + 30}.0/24"
network = project + "-network"
service_name = "lares-matrix-agent"
host = "172.29." + subnet.split(".")[2] + ".10"
known_containers: set[str] = set()
container_id: str | None = None
db_name = project + "-db"
known_containers.add(db_name)
proof = {
    "format": 1, "sourceCommit": SOURCE_SHA, "role": ROLE, "image": IMAGE,
    "databaseImage": DB_IMAGE, "status": "running", "failedStage": None,
    "claims": {
        "actualRendererUsed": False, "effectiveGeneratedComposeMatchesExceptImage": False,
        "bakedGuardAndExplicitDefaultCommand": False, "compiledServerReady": False,
        "serverPid1HoldsHostGateInode": False,
        "noLauncherInImage": False,
        "modelGuardActiveInBuiltImage": False,
        "exclusiveFlockBlockedLiveAndReleasedAfterStop": False,
        "restartReachedReadyAndRetainedAdmission": False,
        "enteringBlockedAndCommandOverrideRefusedBeforeSecretRead": False,
        "wrongIdentityEpochAndUnsafeIntentRefused": False,
        "missingBindSourceRefused": False,
        "oldRoleImageWithoutBakedGuardRefused": False,
    },
    "stages": {}, "cleanupOkay": False,
}
stage = "fixture-setup"


class ProbeFailure(Exception):
    pass


def run(*args: str, timeout: int = 60, check: bool = True,
        input_data: str | bytes | None = None) -> subprocess.CompletedProcess:
    try:
        result = subprocess.run(args, input=input_data, text=isinstance(input_data, str) or input_data is None,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=timeout, check=False)
    except subprocess.TimeoutExpired:
        raise ProbeFailure("timeout") from None
    if check and result.returncode != 0:
        raise ProbeFailure("command")
    return result


def docker(*args: str, timeout: int = 60, check: bool = True,
           input_data: str | bytes | None = None) -> subprocess.CompletedProcess:
    return run("docker", *args, timeout=timeout, check=check, input_data=input_data)


compose_files = ["-f", str(root / "generated.compose.yml"), "-f", str(root / "image-override.compose.yml")]


def compose(*args: str, timeout: int = 60, check: bool = True) -> subprocess.CompletedProcess:
    return docker("compose", "-p", project, *compose_files, *args, timeout=timeout, check=check)


def db_exec(*args: str, timeout: int = 60, check: bool = True,
            input_data: str | bytes | None = None) -> subprocess.CompletedProcess:
    return docker("exec", "-i", db_name, *args, timeout=timeout, check=check, input_data=input_data)


def refresh_container_id() -> str:
    global container_id
    result = compose("ps", "-aq", service_name, check=False, timeout=8)
    ids = result.stdout.splitlines()
    if result.returncode != 0 or len(ids) != 1 or not ids[0].strip():
        raise ProbeFailure("compose-role-container-id")
    container_id = ids[0].strip()
    known_containers.add(container_id)
    return container_id


def current_container_id() -> str:
    if not container_id:
        raise ProbeFailure("compose-role-container-not-resolved")
    return container_id


CONTAINER_STATUSES = frozenset(("created", "running", "restarting", "paused", "exited", "dead", "removing"))
HEALTH_RESULTS = frozenset(("ready", "connect-error", "non-2xx", "invalid-json", "json-not-ready",
                            "not-running", "probe-error", "unavailable"))
LOG_CLASSES = (
    (b"maintenance admission refused", "admission-refused"),
    (b"set them in the installation's settings and start it again.", "required-setting-missing"),
    (b"startup settings check is missing from this image", "required-settings-image-check-missing"),
    (b"workflow database credentials are unavailable.", "workflow-credentials-unavailable"),
    (b"[definition] this agent has no usable definition", "definition-unusable"),
    (b"could not connect to server", "runtime-database-connect-failure"),
    (b"econnrefused", "runtime-connect-failure"),
    (b"etimedout", "runtime-connect-failure"),
    (b"enotfound", "runtime-connect-failure"),
    (b"password authentication failed", "runtime-database-auth-failure"),
    (b"err_module_not_found", "module-load-failure"),
    (b"cannot find module", "module-load-failure"),
    (b"uncaughtexception", "node-uncaught-error"),
    (b"unhandledrejection", "node-uncaught-error"),
    (b"fatal error", "node-fatal-error"),
    (b"managed incarnation is invalid", "managed-incarnation-invalid"),
    (b"managed model-purpose socket is not configured", "managed-socket-not-configured"),
    (b"runtime-control file is missing, unreadable, or empty", "runtime-control-unavailable"),
    (b"model-purpose runtime socket is unavailable", "model-purpose-socket-unavailable"),
    (b"model-purpose gateway socket is unavailable", "gateway-runtime-socket-unavailable"),
    (b"invalid config", "invalid-configuration"),
    (b"configuration error", "invalid-configuration"),
    (b"failed to load config", "invalid-configuration"),
    (b"cannot find package", "module-load-failure"),
    (b"eacces", "filesystem-access-denied"),
    (b"permission denied", "filesystem-access-denied"),
    (b"erofs", "read-only-filesystem-write"),
    (b"read-only file system", "read-only-filesystem-write"),
    (b"eaddrinuse", "address-in-use"),
    (b"address already in use", "address-in-use"),
    (b"heap out of memory", "memory-exhaustion"),
    (b"out of memory", "memory-exhaustion"),
    (b"oomkilled", "memory-exhaustion"),
)
MAX_STARTUP_LOG_BYTES = 32 * 1024


def parse_container_state(output: str, returncode: int) -> dict[str, object]:
    """Keep only bounded, fixed-format container state; never retain Docker output."""
    result: dict[str, object] = {
        "status": "inspect-error", "running": False, "exitCode": None,
        "oomKilled": None, "restartCount": None,
    }
    if returncode != 0:
        return result
    try:
        encoded_state, separator, raw_restarts = output.strip().partition("|")
        state = json.loads(encoded_state) if separator else None
        restart_count = int(raw_restarts) if separator and re.fullmatch(r"\d{1,7}", raw_restarts) else None
    except (ValueError, TypeError, json.JSONDecodeError):
        result["status"] = "unknown"
        return result
    if not isinstance(state, dict):
        result["status"] = "unknown"
        return result
    status = state.get("Status")
    result["status"] = status if isinstance(status, str) and status in CONTAINER_STATUSES else "unknown"
    result["running"] = state.get("Running") is True
    exit_code = state.get("ExitCode")
    if isinstance(exit_code, int) and not isinstance(exit_code, bool) and 0 <= exit_code <= 255:
        result["exitCode"] = exit_code
    if type(state.get("OOMKilled")) is bool:
        result["oomKilled"] = state["OOMKilled"]
    if restart_count is not None and restart_count <= 1_000_000:
        result["restartCount"] = restart_count
    return result


def classify_health_result(returncode: int, output: str) -> str:
    if returncode != 0:
        return "probe-error"
    value = output.strip()
    return value if value in HEALTH_RESULTS else "probe-error"


def classify_startup_logs(output: bytes) -> list[str]:
    lowered = output.lower()
    return sorted({label for marker, label in LOG_CLASSES if marker in lowered})


def read_bounded_startup_logs(container: str) -> tuple[bytes, str]:
    """Read at most 32 KiB from the last 200 log lines, with an eight-second deadline."""
    process: subprocess.Popen[bytes] | None = None
    selector: selectors.BaseSelector | None = None
    chunks: list[bytes] = []
    size = 0
    read_status = "ok"
    try:
        process = subprocess.Popen(
            ["docker", "logs", "--tail", "200", container],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, bufsize=0,
        )
        assert process.stdout is not None
        selector = selectors.DefaultSelector()
        selector.register(process.stdout, selectors.EVENT_READ)
        deadline = time.monotonic() + 8
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                read_status = "timeout"
                break
            events = selector.select(min(remaining, 0.25))
            if not events:
                if process.poll() is not None:
                    break
                continue
            chunk = os.read(process.stdout.fileno(), min(4096, MAX_STARTUP_LOG_BYTES - size + 1))
            if not chunk:
                break
            kept = chunk[:MAX_STARTUP_LOG_BYTES - size]
            if kept:
                chunks.append(kept)
                size += len(kept)
            if len(kept) != len(chunk):
                read_status = "truncated"
                break
        if read_status != "ok" and process.poll() is None:
            process.kill()
        try:
            process.wait(timeout=1)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=1)
        if process.returncode not in (0, None) and read_status == "ok":
            read_status = "unavailable"
    except (OSError, ValueError, subprocess.TimeoutExpired):
        read_status = "unavailable"
        if process is not None and process.poll() is None:
            process.kill()
            try:
                process.wait(timeout=1)
            except subprocess.TimeoutExpired:
                pass
    finally:
        if selector is not None:
            selector.close()
        if process is not None and process.stdout is not None:
            process.stdout.close()
    return b"".join(chunks), read_status


def startup_diagnostic_record(diagnostics: dict[str, object], health_result: str) -> dict[str, object]:
    return {
        "containerStatusesObserved": sorted(diagnostics["containerStatusesObserved"]),
        "healthResultsObserved": sorted(diagnostics["healthResultsObserved"]),
        "containerExitCodesObservedWhileStopped": sorted(diagnostics["containerExitCodesObservedWhileStopped"]),
        "maxRestartCountObserved": diagnostics["maxRestartCountObserved"],
        "startupLogClasses": sorted(diagnostics["startupLogClasses"]),
        "logReadStatusesObserved": sorted(diagnostics["logReadStatusesObserved"]),
        "lastStartupLogBytesRead": diagnostics["lastStartupLogBytesRead"],
        "maxStartupLogBytesRead": diagnostics["maxStartupLogBytesRead"],
        "lastContainer": diagnostics["lastContainer"],
        "lastHealthResult": health_result,
    }


def render_generated_compose() -> tuple[pathlib.Path, dict[str, object]]:
    version_result = None
    try:
        version_result = docker("compose", "version", "--short", timeout=8, check=False)
        version_match = re.fullmatch(r"v?(\d{1,3})\.(\d{1,3})\.(\d{1,3})", version_result.stdout.strip())
    except ProbeFailure:
        version_match = None
    if version_result is not None and version_result.returncode == 0 and version_match:
        proof["stages"]["composeVersion"] = {
            "major": int(version_match.group(1)),
            "minor": int(version_match.group(2)),
            "patch": int(version_match.group(3)),
        }
    password = secrets.token_hex(20)
    workflow_password = secrets.token_hex(20)
    for name, value in (("database-password", password), ("workflow-password", workflow_password),
                        ("gateway-key", "disposable-ci-gateway-key")):
        file = secrets_dir / name
        file.write_text(value + "\n", encoding="ascii")
        file.chmod(0o444)
    for name in ("agent.json", "duties.md", "voice.md"):
        source = REPO / "services" / ROLE / ("agent/" + name if name != "agent.json" else name)
        if name == "agent.json":
            definition = json.loads(source.read_text(encoding="utf-8"))
            definition["name"] = "matrix-agent"
            (definition_dir / name).write_text(json.dumps(definition, indent=2) + "\n", encoding="utf-8")
        elif source.is_file():
            shutil.copyfile(source, definition_dir / name)
    if not (definition_dir / "duties.md").exists():
        (definition_dir / "duties.md").write_text("", encoding="utf-8")

    placeholder = "ghcr.io/lares/neutral-role-runtime@sha256:" + "a" * 64
    fixture_agent = {
        "name": "matrix-agent", "role": ROLE, "address": host, "doors": [],
        "runtime": {
            "databaseUrl": "postgresql://lares_app@db:5432/lares_state",
            "workflowUrl": "postgresql://lares_workflow@db:5432/lares_workflow",
            "gatewayUrl": "https://gateway.invalid", "proxyUrl": "http://proxy.invalid:3128",
            "gatewayKeyFile": str(secrets_dir / "gateway-key"),
            "passwordFile": str(secrets_dir / "database-password"),
            "workflowPasswordFile": str(secrets_dir / "workflow-password"),
        },
    }
    fixture_options = {
        "network": network, "imageByRole": {ROLE: placeholder},
        "agentsDir": str(agents_dir), "secretsDir": str(secrets_dir),
        "maintenanceAdmission": {"hostDirectory": str(admission_dir), "installationId": installation_id, "epoch": epoch},
        "modelPrefix": "lares",
    }
    script = root / "render-role-compose.mts"
    compose_source = (REPO / "services/keeper/lib/compose-agents.ts").as_posix()
    raw_contract_file = root / "raw-rendered-admission-contract.json"
    script.write_text(
        f'import {{ renderAgentsCompose }} from "{compose_source}";\n'
        'import { createRequire } from "node:module";\n'
        'import { writeFileSync } from "node:fs";\n'
        f'const require=createRequire({json.dumps(compose_source)});\n'
        'const {parse}=require("yaml");\n'
        f'const rendered=renderAgentsCompose({json.dumps([fixture_agent])},{json.dumps(fixture_options)});\n'
        f'const rawService=parse(rendered).services[{json.dumps(service_name)}];\n'
        'const rawMounts=rawService.volumes.filter((item:any)=>item?.target==="/run/lares-maintenance/admission");\n'
        'const rawExplicitFalse=rawMounts.length===1&&rawMounts[0]?.bind?.create_host_path===false;\n'
        f'writeFileSync({json.dumps(str(raw_contract_file))},JSON.stringify({{admissionBindCreateHostPathExplicitFalse:rawExplicitFalse}}));\n'
        f'writeFileSync({json.dumps(str(root / "generated.compose.yml"))},rendered);\n',
        encoding="utf-8")
    tsx = REPO / "node_modules/.bin/tsx"
    if not tsx.is_file():
        raise ProbeFailure("keeper-tsx-not-installed")
    run(str(tsx), str(script), timeout=60)
    proof["claims"]["actualRendererUsed"] = True
    raw_contract = json.loads(raw_contract_file.read_text(encoding="utf-8"))
    raw_explicit_false = raw_contract.get("admissionBindCreateHostPathExplicitFalse") is True
    proof["stages"]["rawRenderedAdmissionBindCreateHostPathExplicitFalse"] = raw_explicit_false
    if not raw_explicit_false:
        raise ProbeFailure("raw-rendered-admission-contract")

    override = root / "image-override.compose.yml"
    override.write_text("services:\n  " + service_name + ":\n    image: " + IMAGE + "\n", encoding="utf-8")
    generated = json.loads(docker("compose", "-p", project, "-f", str(root / "generated.compose.yml"),
                                  "config", "--format", "json").stdout)
    effective = json.loads(docker("compose", "-p", project, *compose_files, "config", "--format", "json").stdout)
    try:
        expected_service = generated["services"][service_name]
        actual_service = effective["services"][service_name]
    except (KeyError, TypeError):
        raise ProbeFailure("generated-service-missing") from None
    expected_copy = json.loads(json.dumps(expected_service))
    actual_copy = json.loads(json.dumps(actual_service))
    expected_copy["image"] = actual_copy["image"]
    if expected_copy != actual_copy:
        raise ProbeFailure("effective-service-drift")
    proof["claims"]["effectiveGeneratedComposeMatchesExceptImage"] = True
    mounts = [item for item in actual_service.get("volumes", []) if item.get("target") == "/run/lares-maintenance/admission"]

    def normalized_admission_bind_disables_create_host_path(mount: object) -> bool:
        if not isinstance(mount, dict):
            return False
        bind = mount.get("bind")
        if not isinstance(bind, dict):
            return False
        if "create_host_path" in bind:
            return bind["create_host_path"] is False
        # Compose 2.38.2 omits this false bool from canonical JSON. The raw YAML
        # assertion proves the explicit setting; CI separately proves refusal.
        return True

    contract = {
        "entrypointMatches": actual_service.get("entrypoint") == ["/usr/local/lib/lares/maintenance-admission-v1",
            "/run/lares-maintenance/admission", installation_id, str(epoch), "--"],
        "commandMatches": actual_service.get("command") == ["/usr/local/bin/lares-start"],
        "userMatches": actual_service.get("user") == "10001:10001",
        "serviceReadOnly": actual_service.get("read_only") is True,
        "admissionMountCountIsOne": len(mounts) == 1,
        "admissionMountSourceMatches": len(mounts) == 1 and mounts[0].get("source") == str(admission_dir),
        "admissionMountTargetMatches": len(mounts) == 1 and mounts[0].get("target") == "/run/lares-maintenance/admission",
        "admissionMountReadOnly": len(mounts) == 1 and mounts[0].get("read_only") is True,
        "normalizedAdmissionBindNoCreateHostPath": len(mounts) == 1 and normalized_admission_bind_disables_create_host_path(mounts[0]),
    }
    proof["stages"]["generatedServiceContract"] = contract
    if actual_service.get("entrypoint") != ["/usr/local/lib/lares/maintenance-admission-v1",
            "/run/lares-maintenance/admission", installation_id, str(epoch), "--"] or \
       actual_service.get("command") != ["/usr/local/bin/lares-start"] or \
       actual_service.get("user") != "10001:10001" or actual_service.get("read_only") is not True or \
       len(mounts) != 1 or mounts[0].get("source") != str(admission_dir) or \
       mounts[0].get("read_only") is not True or not normalized_admission_bind_disables_create_host_path(mounts[0]):
        raise ProbeFailure("generated-service-contract")
    image_config = json.loads(docker("image", "inspect", "--format", "{{json .Config}}", IMAGE).stdout)
    if image_config.get("Entrypoint") != ["/usr/local/lib/lares/maintenance-admission-v1"] or \
       image_config.get("Cmd") != ["/usr/local/bin/lares-start"]:
        raise ProbeFailure("baked-image-default")
    proof["claims"]["bakedGuardAndExplicitDefaultCommand"] = True
    return override, actual_service


def start_database() -> None:
    pg_password = secrets.token_hex(20)
    global stage
    stage = "database-container-start"
    docker("run", "--detach", "--name", db_name, "--network", network, "--network-alias", "db",
           "--env", "POSTGRES_PASSWORD=" + pg_password, "--env", "POSTGRES_DB=lares_state", DB_IMAGE)
    proof["stages"]["databaseContainerStarted"] = True
    stage = "database-ready-tcp"
    deadline = time.monotonic() + 90
    while time.monotonic() < deadline:
        # The Postgres image starts a temporary initialization server on its Unix socket
        # before the final server is listening. Check the Compose network alias so this
        # readiness gate cannot accept that temporary socket-only server.
        ready = docker("exec", db_name, "pg_isready", "-h", "db", "-p", "5432",
                       "-U", "postgres", "-d", "lares_state", check=False, timeout=8)
        if ready.returncode == 0:
            break
        time.sleep(0.25)
    else:
        raise ProbeFailure("postgres-ready-timeout")
    proof["stages"]["databaseTcpReady"] = True
    password = (secrets_dir / "database-password").read_text(encoding="ascii").strip()
    workflow_password = (secrets_dir / "workflow-password").read_text(encoding="ascii").strip()
    workflow_provisioner_password = secrets.token_hex(20)
    provisioner_password_file = workflow_setup_secrets_dir / "provisioner-password"
    provisioner_password_file.write_text(workflow_provisioner_password, encoding="ascii")
    provisioner_password_file.chmod(0o400)
    runtime_password_file = workflow_setup_secrets_dir / "runtime-password"
    runtime_password_file.write_text(workflow_password, encoding="ascii")
    runtime_password_file.chmod(0o400)
    stage = "database-role-creation"
    roles = ("CREATE ROLE lares_app LOGIN SUPERUSER PASSWORD '" + password + "';\n" +
             "CREATE ROLE lares_workflow_owner NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB "
             "NOCREATEROLE NOREPLICATION NOBYPASSRLS;\n" +
             "CREATE ROLE lares_workflow_provisioner LOGIN NOINHERIT CREATEDB NOSUPERUSER "
             "NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '" + workflow_provisioner_password + "';\n" +
             "CREATE ROLE lares_workflow LOGIN NOINHERIT NOCREATEDB NOSUPERUSER NOCREATEROLE "
             "NOREPLICATION NOBYPASSRLS PASSWORD '" + workflow_password + "';\n" +
             "GRANT lares_workflow_owner TO lares_workflow_provisioner;\n")
    db_exec("psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "postgres", input_data=roles)
    proof["stages"]["databaseRolesCreated"] = True
    stage = "workflow-database-creation"
    db_exec("psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "postgres",
            input_data="CREATE DATABASE lares_workflow OWNER lares_workflow_owner;\n")
    proof["stages"]["workflowDatabaseCreated"] = True
    stage = "database-baseline"
    # The baseline and every later numbered file, in number order, as `migrate` does on a fresh install:
    # the agent reads and writes columns that later files add, so the baseline alone is not its schema.
    migrations = sorted((REPO / "services/box/sql").glob("[0-9][0-9][0-9]_*.sql"))
    on_disk = {p.name for p in (REPO / "services/box/sql").iterdir() if p.name[:3].isdigit() and p.name.endswith(".sql")}
    if {p.name for p in migrations} != on_disk or "001_baseline.sql" not in on_disk:
        raise ProbeFailure("database-migration-inventory-incomplete")
    for migration in migrations:
        db_exec("psql", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "lares_state",
                input_data=migration.read_bytes(), timeout=120)
    proof["stages"]["databaseBaselineApplied"] = True

    workflow_schema_setup = root / f"prepare-workflow-schema-{ROLE}.mts"
    workflow_schema_setup.write_text(
        "import { readFileSync } from 'node:fs';\n"
        "import { Pool } from 'pg';\n"
        "import { setupDatabase } from '@workflow/world-postgres/cli';\n"
        "const connectionString='postgres://lares_workflow_provisioner@db:5432/lares_workflow';\n"
        "process.env.PGPASSWORD=readFileSync('/offline-secrets/provisioner-password','utf8').trim();\n"
        "process.env.PGOPTIONS='-c role=lares_workflow_owner';\n"
        "process.env.WORKFLOW_POSTGRES_URL=connectionString;\n"
        "const ownerPool=new Pool({connectionString,max:1});\n"
        "try{const c=await ownerPool.connect();try{const r=await c.query('SELECT current_user,session_user,current_database()');"
        "if(r.rows[0]?.current_user!=='lares_workflow_owner'||r.rows[0]?.session_user!=='lares_workflow_provisioner'||"
        "r.rows[0]?.current_database!=='lares_workflow')throw Error();}finally{c.release();}}finally{await ownerPool.end();}\n"
        "await setupDatabase();\n",
        encoding="utf-8")
    workflow_acl_setup = root / f"prepare-workflow-acls-{ROLE}.mts"
    workflow_acl_setup.write_text(
        "import { readFileSync } from 'node:fs';\n"
        "import { Pool } from 'pg';\n"
        "import { applyWorkflowRuntimePrivileges, verifyWorkflowRuntimePrivileges } "
        "from '/app/services/box/lib/workflow-database-privileges.ts';\n"
        "const connectionString='postgres://lares_workflow_provisioner@db:5432/lares_workflow';\n"
        "process.env.PGPASSWORD=readFileSync('/offline-secrets/provisioner-password','utf8').trim();\n"
        "process.env.PGOPTIONS='-c role=lares_workflow_owner';\n"
        "process.env.WORKFLOW_POSTGRES_URL=connectionString;\n"
        "const aclPool=new Pool({connectionString,max:1});\n"
        "try{const c=await aclPool.connect();try{const r=await c.query('SELECT current_user,session_user,current_database()');"
        "if(r.rows[0]?.current_user!=='lares_workflow_owner'||r.rows[0]?.session_user!=='lares_workflow_provisioner'||"
        "r.rows[0]?.current_database!=='lares_workflow')throw Error();"
        "await applyWorkflowRuntimePrivileges(c);}finally{c.release();}}finally{await aclPool.end();}\n"
        "delete process.env.PGOPTIONS;delete process.env.PGPASSWORD;\n"
        "const runtimePool=new Pool({host:'db',port:5432,database:'lares_workflow',user:'lares_workflow',"
        "password:readFileSync('/offline-secrets/runtime-password','utf8').trim(),max:1});\n"
        "try{const c=await runtimePool.connect();try{const r=await c.query('SELECT current_user,session_user,current_database()');"
        "if(r.rows[0]?.current_user!=='lares_workflow'||r.rows[0]?.session_user!=='lares_workflow'||"
        "r.rows[0]?.current_database!=='lares_workflow')throw Error();"
        "await verifyWorkflowRuntimePrivileges(c);}finally{c.release();}}finally{await runtimePool.end();}\n"
        "process.stdout.write('LARES_WORKFLOW_RUNTIME_ACL_READY\\n');\n",
        encoding="utf-8")
    workflow_secret_mount = (
        "--mount", f"type=bind,src={workflow_setup_secrets_dir},dst=/offline-secrets,readonly",
    )
    workflow_acl_helper_mount = (
        "--mount", f"type=bind,src={REPO / 'services/box/lib/workflow-database-privileges.ts'},dst=/app/services/box/lib/workflow-database-privileges.ts,readonly",
    )
    workflow_schema_container = project + "-workflow-schema"
    known_containers.add(workflow_schema_container)
    stage = "workflow-schema-initialization"
    workflow_schema_result = docker(
        "run", "--rm", "--name", workflow_schema_container, "--network", network,
        "--user", "0:0", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "--read-only",
        "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,mode=1777,size=16m",
        *workflow_secret_mount,
        "--mount", f"type=bind,src={workflow_schema_setup},dst=/app/services/{ROLE}/prepare-workflow-schema.mts,readonly",
        "--workdir", f"/app/services/{ROLE}",
        "--entrypoint", f"/app/services/{ROLE}/node_modules/.bin/tsx",
        IMAGE, f"/app/services/{ROLE}/prepare-workflow-schema.mts",
        timeout=180, check=False)
    if workflow_schema_result.returncode != 0:
        raise ProbeFailure("workflow-database-preparation")
    proof["stages"]["workflowSchemaPrepared"] = True

    workflow_acl_container = project + "-workflow-acls"
    known_containers.add(workflow_acl_container)
    stage = "workflow-runtime-privilege-verification"
    workflow_acl_result = docker(
        "run", "--rm", "--name", workflow_acl_container, "--network", network,
        "--user", "0:0", "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", "--read-only",
        "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,mode=1777,size=16m",
        *workflow_secret_mount,
        *workflow_acl_helper_mount,
        "--mount", f"type=bind,src={workflow_acl_setup},dst=/app/services/{ROLE}/prepare-workflow-acls.mts,readonly",
        "--workdir", f"/app/services/{ROLE}",
        "--entrypoint", f"/app/services/{ROLE}/node_modules/.bin/tsx",
        IMAGE, f"/app/services/{ROLE}/prepare-workflow-acls.mts",
        timeout=180, check=False)
    workflow_acl_markers = set(workflow_acl_result.stdout.splitlines())
    if workflow_acl_result.returncode != 0:
        raise ProbeFailure("workflow-runtime-privilege-verification")
    if "LARES_WORKFLOW_RUNTIME_ACL_READY" not in workflow_acl_markers:
        stage = "workflow-runtime-privilege-verification"
        raise ProbeFailure("workflow-runtime-privilege-proof")
    proof["stages"]["workflowRuntimeIdentityAndPrivilegesVerified"] = True
    proof["stages"]["disposableDatabase"] = True


def wait_ready() -> None:
    deadline = time.monotonic() + 90
    diagnostics = {
        "containerStatusesObserved": set(), "healthResultsObserved": set(),
        "startupLogClasses": set(), "logReadStatusesObserved": set(),
        "containerExitCodesObservedWhileStopped": set(), "maxRestartCountObserved": None,
        "lastStartupLogBytesRead": None, "maxStartupLogBytesRead": 0,
        "lastContainer": None, "lastHealthResult": "unavailable",
    }
    last_log_state: tuple[object, object] | None = None
    last_log_read = 0.0
    while time.monotonic() < deadline:
        try:
            inspect = docker("inspect", "--format", "{{json .State}}|{{.RestartCount}}",
                             current_container_id(), check=False, timeout=8)
            container = parse_container_state(inspect.stdout, inspect.returncode)
        except ProbeFailure:
            container = parse_container_state("", 1)
        diagnostics["lastContainer"] = container
        diagnostics["containerStatusesObserved"].add(container["status"])
        if (container["running"] is not True or container["status"] == "restarting") and isinstance(container["exitCode"], int):
            diagnostics["containerExitCodesObservedWhileStopped"].add(container["exitCode"])
        restart_count = container["restartCount"]
        if isinstance(restart_count, int):
            previous_max = diagnostics["maxRestartCountObserved"]
            diagnostics["maxRestartCountObserved"] = restart_count if previous_max is None else max(previous_max, restart_count)

        health_result = "not-running"
        if container["status"] == "running" and container["running"] is True:
            health_script = (
                "fetch('http://127.0.0.1:3000/eve/v1/health',{signal:AbortSignal.timeout(3000),redirect:'error'})"
                ".then(async r=>{if(!r.ok){process.stdout.write('non-2xx');return;}"
                "try{const b=await r.json();process.stdout.write(b?.ok===true?'ready':'json-not-ready')}"
                "catch{process.stdout.write('invalid-json')}})"
                ".catch(()=>process.stdout.write('connect-error'))"
            )
            try:
                response = docker("exec", current_container_id(), "node", "-e", health_script,
                                  check=False, timeout=5)
                health_result = classify_health_result(response.returncode, response.stdout)
            except ProbeFailure:
                health_result = "probe-error"
        diagnostics["lastHealthResult"] = health_result
        diagnostics["healthResultsObserved"].add(health_result)
        if health_result == "ready":
            proof["startupDiagnostics"] = startup_diagnostic_record(diagnostics, health_result)
            return

        now = time.monotonic()
        log_state = (container["status"], container["restartCount"])
        should_read_logs = log_state != last_log_state or now - last_log_read >= 5
        if should_read_logs:
            log_bytes, read_status = read_bounded_startup_logs(current_container_id())
            log_classes = classify_startup_logs(log_bytes)
            diagnostics["startupLogClasses"].update(log_classes)
            diagnostics["logReadStatusesObserved"].add(read_status)
            diagnostics["lastStartupLogBytesRead"] = len(log_bytes)
            diagnostics["maxStartupLogBytesRead"] = max(diagnostics["maxStartupLogBytesRead"], len(log_bytes))
            last_log_state, last_log_read = log_state, now
            if "admission-refused" in diagnostics["startupLogClasses"]:
                proof["startupDiagnostics"] = startup_diagnostic_record(diagnostics, health_result)
                raise ProbeFailure("normal-start-refused")
        time.sleep(0.25)
    proof["startupDiagnostics"] = startup_diagnostic_record(diagnostics, diagnostics["lastHealthResult"])
    raise ProbeFailure("compiled-server-not-ready")


def container_process_and_gate() -> None:
    # The start script execs the built server, so the server itself is PID 1 and holds the gate
    # descriptor the admission wrapper locked. No eve launcher runs anywhere in the container: the
    # launcher starts the server with three stdio entries and would drop descriptor 9.
    probe = """const fs=require('node:fs');const base='/proc';const argv=fs.readFileSync(base+'/1/cmdline').toString().split('\\0').filter(Boolean);const pid1=argv.join(' ');if(argv.length!==2||!/(^|\\/)node$/.test(argv[0])||!/^(\\.|\\/app\\/services\\/[a-z-]+)\\/\\.output\\/server\\/index\\.mjs$/.test(argv[1]))process.exit(2);const launchers=[];for(const entry of fs.readdirSync(base)){if(!/^\\d+$/.test(entry)||Number(entry)===process.pid)continue;try{const args=fs.readFileSync(base+'/'+entry+'/cmdline').toString().split('\\0').filter(Boolean);if(args.some(arg=>/(^|\\/)eve(\\.js)?$/.test(arg)))launchers.push(args.join(' '))}catch{}}if(launchers.length)process.exit(3);const gate=fs.statSync(base+'/1/fd/9');process.stdout.write(JSON.stringify({pid1,pid1Dev:gate.dev,pid1Ino:gate.ino}))"""
    inside = docker("exec", current_container_id(), "node", "-e", probe)
    try:
        seen = json.loads(inside.stdout)
    except json.JSONDecodeError:
        raise ProbeFailure("role-process-inspect") from None
    gate = (admission_dir / "service-gate.lock").stat()
    expected = (gate.st_dev, gate.st_ino)
    actual_pid1 = (seen.get("pid1Dev"), seen.get("pid1Ino"))
    if actual_pid1 != expected:
        raise ProbeFailure("host-gate-inode-mismatch")
    proof["claims"]["serverPid1HoldsHostGateInode"] = True


def no_launcher_in_image() -> None:
    # The image's own start script goes straight to the built server, and the eve launcher that
    # ships in the image is the framework's own file: it carries no maintenance handoff, so a start
    # routed through it would lose the gate. Read from the running role container.
    script = r'''import{createRequire}from"node:module";import{createHash}from"node:crypto";import{dirname,join}from"node:path";import{readFileSync}from"node:fs";
const role=__ROLE__,require=createRequire(`/app/services/${role}/package.json`);let eveRoot=dirname(require.resolve("eve"));while(eveRoot!==dirname(eveRoot)){const packagePath=join(eveRoot,"package.json");try{if(JSON.parse(readFileSync(packagePath,"utf8")).name==="eve")break}catch{}eveRoot=dirname(eveRoot)}
const sha=text=>createHash("sha256").update(text).digest("hex");
const start=readFileSync("/usr/local/bin/lares-start","utf8"),commands=start.split("\n").filter(line=>!line.trimStart().startsWith("#")).join("\n");
const launcherPath=join(eveRoot,"dist/src/internal/nitro/host/start-production-server.js"),launcher=readFileSync(launcherPath,"utf8");
process.stdout.write("LARES_NO_LAUNCHER_EVIDENCE="+JSON.stringify({nodeVersion:process.version,eveVersion:JSON.parse(readFileSync(join(eveRoot,"package.json"),"utf8")).version,
 startScriptSha256:sha(start),startExecsBuiltServer:/^exec node \.\/\.output\/server\/index\.mjs$/m.test(commands),startNamesLauncher:/\beve\b/.test(commands),
 launcherPath,launcherSha256:sha(launcher),launcherHasMaintenanceHandoff:/LARES_MAINTENANCE|validateMaintenanceAdmission|fstatSync\(9\)/.test(launcher)})+"\n");'''
    script = script.replace("__ROLE__", json.dumps(ROLE))
    result = docker("exec", current_container_id(), "node", "--input-type=module", "-e", script, check=False, timeout=30)
    try:
        line = next(line for line in reversed(result.stdout.splitlines()) if line.startswith("LARES_NO_LAUNCHER_EVIDENCE="))
        evidence = json.loads(line.removeprefix("LARES_NO_LAUNCHER_EVIDENCE="))
    except (StopIteration, json.JSONDecodeError):
        raise ProbeFailure("no-launcher-evidence") from None
    if not str(evidence.get("nodeVersion", "")).startswith("v24."):
        raise ProbeFailure("image-node-version")
    proof["noLauncherInImage"] = evidence
    if result.returncode != 0 or evidence.get("startExecsBuiltServer") is not True or \
            evidence.get("startNamesLauncher") is not False or evidence.get("launcherHasMaintenanceHandoff") is not False:
        raise ProbeFailure("launcher-in-image")
    proof["claims"]["noLauncherInImage"] = True


# Kept as its own constant so a local build can be checked with the same script
# (services/<role>/.output, see model_guard_active_in_image).
MODEL_GUARD_SCRIPT = r'''import{readFileSync}from"node:fs";import{pathToFileURL}from"node:url";
const server=__SERVER__,entry=readFileSync(server+"/index.mjs","utf8");
const loads=[...entry.matchAll(/await import\("(\.\/[^"]+)"\)/g)].map(match=>match[1]);
const before=Object.getOwnPropertyDescriptor(globalThis,"AI_SDK_DEFAULT_PROVIDER");
let loaded=null,refusal=null;
if(loads.length===2&&loads[1]==="./_chunks/node-server.mjs"){loaded=loads[0];await import(pathToFileURL(server+"/"+loaded.slice(2)).href);}
const after=Object.getOwnPropertyDescriptor(globalThis,"AI_SDK_DEFAULT_PROVIDER");
try{after?.value?.languageModel("anthropic/guard-probe").doGenerate();refusal="";}catch(error){refusal=String(error?.message??error);}
process.stdout.write("LARES_MODEL_GUARD_EVIDENCE="+JSON.stringify({entryLoads:loads,loadedAlone:loaded,installedBefore:before!==undefined,
 installed:after?.value!==undefined,writable:after?.writable??null,configurable:after?.configurable??null,refuses:refusal.includes("outside the engine's gateway")})+"\n");'''


def model_guard_active_in_image() -> None:
    # `eve build` builds an agent with NO instrumentation when the instrumentation folder is missing
    # or holds nothing it loads, and the agent then starts without the model guard and without the
    # stop on an invalid definition. Each role's unit test (tests/model-guard-loaded.test.ts) checks
    # the source; this checks the BUILT image. The built server's entry loads one module before the
    # HTTP server (the instrumentation eve compiled); here a separate process in the running role
    # container loads exactly that module, with an empty environment (so no database, no unlock, no
    # definition load), and reports whether the AI SDK's default provider is installed, locked and
    # refusing. The role's own process is not touched.
    script = MODEL_GUARD_SCRIPT.replace("__SERVER__", json.dumps(f"/app/services/{ROLE}/.output/server"))
    result = docker("exec", current_container_id(), "env", "-i", "PATH=/usr/local/bin:/usr/bin:/bin",
                    "node", "--input-type=module", "-e", script, check=False, timeout=30)
    try:
        line = next(line for line in reversed(result.stdout.splitlines()) if line.startswith("LARES_MODEL_GUARD_EVIDENCE="))
        evidence = json.loads(line.removeprefix("LARES_MODEL_GUARD_EVIDENCE="))
    except (StopIteration, json.JSONDecodeError):
        raise ProbeFailure("model-guard-evidence") from None
    proof["modelGuardInImage"] = evidence
    if evidence.get("loadedAlone") is None:
        raise ProbeFailure("model-guard-entry-shape")
    if result.returncode != 0 or evidence.get("installedBefore") is not False or evidence.get("installed") is not True or \
            evidence.get("writable") is not False or evidence.get("configurable") is not False or evidence.get("refuses") is not True:
        raise ProbeFailure("model-guard-not-active")
    proof["claims"]["modelGuardActiveInBuiltImage"] = True


def contender(expected: int) -> None:
    result = docker("run", "--rm", "--network", "none", "--user", "10001:10001",
        "--mount", f"type=bind,src={admission_dir / 'service-gate.lock'},dst=/gate,readonly",
        "--entrypoint", "flock", IMAGE, "--exclusive", "--nonblock", "/gate", "true",
        check=False, timeout=15)
    if result.returncode != expected:
        raise ProbeFailure("exclusive-flock-result")


def refusal(label: str, *, command: list[str] | None = None, timeout: int = 15) -> subprocess.CompletedProcess:
    args = ["run", "--rm", "--no-deps", service_name]
    if command:
        args.extend(command)
    result = compose(*args, check=False, timeout=timeout)
    if result.returncode != 78 or result.stdout.strip().splitlines()[-1:] != ["maintenance admission refused"]:
        raise ProbeFailure("refusal-" + label)
    proof["stages"]["refusal-" + label] = True
    return result


def main() -> None:
    global stage
    stage = "network-and-renderer"
    docker("network", "create", "--driver", "bridge", "--subnet", subnet, network)
    _, service = render_generated_compose()
    start_database()
    stage = "default-compose-start"
    compose("up", "-d", service_name, timeout=120)
    refresh_container_id()
    wait_ready()
    proof["claims"]["compiledServerReady"] = True
    proof["stages"]["defaultCompiledStartup"] = True
    image_id = docker("image", "inspect", "--format", "{{.Id}}", IMAGE).stdout.strip()
    running_image_id = docker("inspect", "--format", "{{.Image}}", current_container_id()).stdout.strip()
    if image_id != running_image_id:
        raise ProbeFailure("actual-role-image-id")
    proof["actualImageId"] = image_id
    container_process_and_gate()
    no_launcher_in_image()
    model_guard_active_in_image()
    contender(1)
    proof["stages"]["exclusiveDeniedWhileLive"] = True

    stage = "restart-normal"
    compose("restart", service_name, timeout=120)
    refresh_container_id()
    wait_ready()
    container_process_and_gate()
    contender(1)
    proof["claims"]["restartReachedReadyAndRetainedAdmission"] = True
    compose("stop", service_name, timeout=30)
    contender(0)
    proof["claims"]["exclusiveFlockBlockedLiveAndReleasedAfterStop"] = True

    stage = "entering-restart-and-secret-tripwire"
    custody.transition(custody_dir, admission_dir, installation_id, epoch, "entering")
    password_file = secrets_dir / "database-password"
    saved_password = secrets_dir / "database-password.saved"
    password_file.rename(saved_password)
    os.mkfifo(password_file, 0o600)
    password_file.chmod(0o444)
    no_restart = root / "restart-no.compose.yml"
    no_restart.write_text("services:\n  " + service_name + ":\n    restart: \"no\"\n", encoding="utf-8")
    docker("compose", "-p", project, *compose_files, "-f", str(no_restart),
        "up", "-d", "--no-deps", service_name, timeout=60)
    refresh_container_id()

    def wait_for_refusal_exit(expected_code: int, timeout: int = 30) -> None:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            state = docker("inspect", "--format", "{{.State.Status}}|{{.State.ExitCode}}",
                           current_container_id(), check=False, timeout=8)
            if state.returncode != 0:
                raise ProbeFailure("refusal-container-inspect")
            status, _, exit_code = state.stdout.strip().partition("|")
            if status == "exited":
                if exit_code != str(expected_code):
                    raise ProbeFailure("refusal-container-exit-code")
                logs = docker("logs", current_container_id(), check=False, timeout=8)
                if logs.returncode != 0 or logs.stdout.splitlines()[-1:] != ["maintenance admission refused"]:
                    raise ProbeFailure("refusal-container-logs")
                return
            time.sleep(0.25)
        raise ProbeFailure("refusal-container-exit-timeout")

    wait_for_refusal_exit(78)
    refusal("entering", timeout=15)
    marker = "ROLE_ADMISSION_COMMAND_CANARY"
    command_result = refusal("command-override-entering", command=["/bin/sh", "-ec", "echo " + marker], timeout=15)
    if marker in command_result.stdout:
        raise ProbeFailure("command-override-canary")
    password_file.unlink()
    saved_password.rename(password_file)
    custody.transition(custody_dir, admission_dir, installation_id, epoch, "blocked")
    refusal("blocked")
    proof["claims"]["enteringBlockedAndCommandOverrideRefusedBeforeSecretRead"] = True

    # Each identity/unsafe-file fixture is freshly prepared using the host custody writer; the
    # generated service continues to carry the original receipt-derived ID and epoch.
    stage = "wrong-identity-epoch-unsafe-intent"
    def replace_admission(identity: str, next_epoch: int) -> None:
        shutil.rmtree(admission_dir)
        admission_dir.mkdir(mode=0o755)
        gate = admission_dir / "service-gate.lock"
        gate.write_bytes(b"")
        gate.chmod(0o444)
        intent = admission_dir / "intent.json"
        intent.write_bytes(custody._record(identity, next_epoch, "normal"))
        intent.chmod(0o444)
    replace_admission(str(uuid.uuid4()), epoch)
    refusal("wrong-identity")
    replace_admission(installation_id, epoch + 1)
    refusal("wrong-epoch")
    replace_admission(installation_id, epoch)
    (admission_dir / "intent.json").chmod(0o644)
    refusal("unsafe-intent")
    (admission_dir / "intent.json").chmod(0o444)
    (admission_dir / "intent.json").unlink()
    refusal("missing-intent")
    proof["claims"]["wrongIdentityEpochAndUnsafeIntentRefused"] = True

    stage = "missing-bind-source"
    intent_path = admission_dir / "intent.json"
    intent_path.write_bytes(custody._record(installation_id, epoch, "normal"))
    intent_path.chmod(0o444)
    compose("down", "--remove-orphans", timeout=45)
    saved_admission = root / "admission.saved"
    admission_dir.rename(saved_admission)
    missing = compose("run", "--rm", "--no-deps", service_name, check=False, timeout=20)
    if missing.returncode == 0 or "bind source path does not exist" not in missing.stdout or \
       str(admission_dir) not in missing.stdout or "maintenance admission refused" in missing.stdout:
        raise ProbeFailure("missing-bind-source-outcome")
    if compose("ps", "-aq", service_name).stdout.strip():
        raise ProbeFailure("missing-bind-source-started-service")
    saved_admission.rename(admission_dir)
    restored = compose("run", "--rm", "--no-deps", service_name, "/bin/true", check=False, timeout=20)
    if restored.returncode != 0 or "maintenance admission refused" in restored.stdout:
        raise ProbeFailure("restored-bind-source-control")
    proof["claims"]["missingBindSourceRefused"] = True

    stage = "old-image-without-guard"
    release = json.loads((REPO / "releases/2026-10-21-rc.12.json").read_text(encoding="utf-8"))
    old_image = release["images"][ROLE]
    docker("pull", old_image, timeout=180)
    old_override = root / "old-image.compose.yml"
    old_override.write_text("services:\n  " + service_name + ":\n    image: " + old_image + "\n", encoding="utf-8")
    old_result = docker("compose", "-p", project, "-f", str(root / "generated.compose.yml"),
        "-f", str(old_override), "run", "--rm", "--no-deps", service_name,
        check=False, timeout=30)
    if old_result.returncode == 0 or "maintenance-admission-v1" not in old_result.stdout:
        raise ProbeFailure("old-role-image-guard")
    proof["claims"]["oldRoleImageWithoutBakedGuardRefused"] = True
    proof["stages"]["oldImageGuardMissing"] = True


def cleanup() -> None:
    okay = True
    try:
        down = docker("compose", "-p", project, *compose_files, "down", "--remove-orphans", timeout=45, check=False)
        if down.returncode != 0:
            remaining = docker("compose", "-p", project, *compose_files, "ps", "-aq", check=False, timeout=8)
            if remaining.returncode != 0 or remaining.stdout.strip():
                okay = False
    except Exception:
        okay = False
    for name in sorted(known_containers):
        try:
            removed = docker("rm", "--force", name, timeout=15, check=False)
            if removed.returncode != 0:
                inspect = docker("inspect", name, check=False, timeout=8)
                if inspect.returncode == 0 or "No such object" not in inspect.stdout:
                    okay = False
        except Exception:
            okay = False
    try:
        removed = docker("network", "rm", network, timeout=15, check=False)
        if removed.returncode != 0:
            remaining = docker("network", "ls", "-q", "--filter", "name=^" + network + "$", check=False, timeout=8)
            if remaining.returncode != 0 or remaining.stdout.strip():
                okay = False
    except Exception:
        okay = False
    shutil.rmtree(root, ignore_errors=True)
    if root.exists():
        okay = False
    proof["cleanupOkay"] = okay


try:
    main()
    proof["status"] = "passed"
except Exception as error:
    proof["status"] = "failed"
    proof["failedStage"] = stage
    proof["failureKind"] = error.__class__.__name__
    proof["failureMessage"] = str(error)[:300]
    raise
finally:
    cleanup()
    pathlib.Path(PROOF_PATH).write_text(json.dumps(proof, indent=2) + "\n", encoding="utf-8")
