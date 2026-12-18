// Four questions, asked once, written down (what the wizard asks, the domain and the
// certificate, where the model key goes, and secrets as files that are never shown back).
//
// NOTHING HERE TOUCHES A REAL MACHINE OR A REAL NAME SERVER. Every run installs into a temp
// --prefix, every host command the script could call (including getent and hostname, the DNS seam) is a logging stub on PATH ahead of everything else, and
// answers are delivered on stdin exactly the way a person's keyboard would deliver them.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, rmSync, existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { RECOMMENDED_MODELS } from "../lib/recommended-models.js";
import { ENGINE_IMAGE, engineDockerPrelude } from "./helpers/engine-docker.js";

const here = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(here, "..", "ops", "install.sh");

vi.setConfig({ testTimeout: 30_000 });

let dir: string, binDir: string, prefix: string, log: string, secretsDir: string, installEnv: string;
let releaseFile: string;

/** A release with one digest-named image — enough to get past the release rules; the renderer
 *  itself is stubbed here (see RENDER_STACK). */
const RELEASE = JSON.stringify({
  release: "2026-10-01",
  images: { db: `example.invalid/lares-db@sha256:${"a".repeat(64)}`, creative: `example.invalid/lares-creative@sha256:${"c".repeat(64)}` },
  migrations: { box: "001_baseline.sql" },
  breaking: [],
});

/** run_stack renders the stack file through
 *  `pnpm -C <box> render-stack <release> <out> …` and refuses if nothing lands at <out>, so
 *  every `pnpm` stub in an installer test has to answer that one call — and
 *  the `render-keeper-config` call run_keeper makes at the end. This file is about the
 *  four questions, so a placeholder stack file is enough; tests/install-stack.test.ts is where
 *  the real renderer runs. */
const RENDER_STACK = `case "$3" in render-stack) printf 'services:\\n  db: {}\\n' > "$5"; exit 0 ;; render-keeper-config) printf '{"outsideCustody":{}}\\n' > "$5"; printf 'LARES_KEEPER_IMAGE=placeholder\\n' > "$6"; exit 0 ;; esac`;

/** A stub that logs its own name and argv, and exits 0. */
function stub(name: string, body = "exit 0") {
  const p = join(binDir, name);
  const prelude = name === "pnpm" && !body.includes("render-stack") ? `${RENDER_STACK}\n` : "";
  writeFileSync(p, `#!/usr/bin/env bash\nprintf '%s %s\\n' "${name}" "$*" >> "$STUB_LOG"\n${name === "docker" ? engineDockerPrelude() : ""}${prelude}${body}\n`);
  chmodSync(p, 0o755);
}

/** Like install-secrets.test.ts's `run`, but delivers `input` on stdin — a person's typed
 *  answers, one per line, exactly as execFileSync's own `input` option feeds a child process. */
/** An installer run must have succeeded; the failure message carries the installer's own stderr. */
function okRun<T extends { code: number | null; stderr: string }>(r: T): T {
  expect(r.code, `install.sh exited ${r.code}; stderr:\n${r.stderr}`).toBe(0);
  return r;
}

function runWithStdin(args: string[], input: string, env: Record<string, string> = {}) {
  try {
    // `--release` is load-bearing: a fresh install given none refuses with
    // EX_USAGE before it writes anything. Every run here is given the fixture written in
    // beforeEach; tests/install-stack.test.ts is where the flag itself is the subject.
    const stdout = execFileSync("/bin/bash", [SCRIPT, "--release", releaseFile, ...args], {
      input,
      encoding: "utf8",
      env: { LARES_ENGINE_IMAGE: ENGINE_IMAGE, PATH: `${binDir}:/usr/bin:/bin`, STUB_LOG: log, LARES_PREFIX: prefix, HOME: dir, LARES_MAINTENANCE_TESTING: "1", ...env },
    });
    return { code: 0, stdout, stderr: "" };
  } catch (e) {
    const err = e as { status: number; stdout: string; stderr: string };
    return { code: err.status, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

const answers = ["lares.example.invalid", "owner@example.invalid", "A Name", "sk-ant-disposable-fixture-only"].join("\n") + "\n";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lares-install-wizard-"));
  binDir = join(dir, "bin"); mkdirSync(binDir);
  prefix = join(dir, "root"); mkdirSync(prefix);
  secretsDir = join(prefix, "etc", "lares", "secrets");
  installEnv = join(prefix, "etc", "lares", "installation.env");
  log = join(dir, "stubs.log"); writeFileSync(log, "");
  for (const name of ["docker", "systemctl", "useradd", "groupadd", "chown", "chmod", "ufw", "curl", "node", "pnpm", "openssl"]) stub(name);
  stub("stat", 'case "$*" in *database-password*) echo 0:600 ;; *) echo 0:700 ;; esac');
  // CREATE DATABASE is sent on stdin; consume it before exiting so pipefail
  // does not race the fake Docker process under CI load.
  stub("docker", 'case "$*" in *"exec -T db psql"*) cat >/dev/null ;; esac\nexit 0');
  stub("id", "echo 0");                                   // running as root
  stub("uname", "echo Linux");
  stub("free", 'echo "Mem: 8192 1024 7168"');
  stub("df", 'echo "/dev/x 100000000 1000000 99000000 1% /"');
  stub("ss", "exit 1");                                   // nothing listening on 80/443
  stub("lsb_release", "echo 24.04");
  // DNS: getent and hostname agree on one address by default, so the
  // fixture domain "lares.example.invalid" resolves to this server; individual tests below
  // override one or the other to prove the mismatch and no-answer refusals.
  stub("getent", 'if [ "$1" = "hosts" ]; then echo "203.0.113.10 $2"; fi');
  stub("hostname", 'if [ "$1" = "-I" ]; then echo "203.0.113.10"; fi');
  // The installer renders its own stack file from the release it was given, one step
  // after these questions. This file is not about that step, so it gets a minimal release and
  // a stubbed renderer (above) rather than a hand-placed compose fixture.
  releaseFile = join(dir, "release.json"); writeFileSync(releaseFile, RELEASE);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("what the installer asks", () => {
  it("asks four things, and no more", () => {
    const r = runWithStdin(["--yes"], answers);
    const questions = r.stdout.split("\n").filter((l) => l.trim().endsWith("?"));
    expect(questions.length).toBeLessThanOrEqual(4);
    expect(r.stdout).toMatch(/domain/i);
    expect(r.stdout).toMatch(/e-?mail/i);
    expect(r.stdout).toMatch(/model/i);
  });

  it("writes the answers where the console and the agents will read them", () => {
    okRun(runWithStdin(["--yes"], answers));
    const env = readFileSync(installEnv, "utf8");
    expect(env).toContain("CONSOLE_ALLOWED_EMAILS=owner@example.invalid");
    expect(env).toContain("LARES_OWNER_ID=owner");
    expect(env).toContain("CONSOLE_OAUTH_REDIRECT=https://lares.example.invalid/api/auth/callback");
    expect(env).toContain("OWNER_HOME_TZ=");
    expect(env).toContain("GATEWAY_URL=http://lares-gateway:4000");
    expect(env).not.toContain("sk-ant-disposable-fixture-only");
  });

  it("writes no model for a purpose when none was given", () => {
    okRun(runWithStdin(["--yes"], answers));
    expect(readFileSync(installEnv, "utf8")).not.toMatch(/LARES_MODEL_(WRITER|UTILITY|GATE)/);
  });

  it("writes a model for a purpose when one was given, on the main model's provider", () => {
    okRun(runWithStdin(["--yes", "--writer-model", "anthropic/claude-sonnet-4-5", "--gate-model", "anthropic/claude-haiku-4-5"], answers));
    const env = readFileSync(installEnv, "utf8");
    expect(env).toContain("LARES_MODEL=anthropic/claude-opus-5-5\n");
    expect(env).toContain("LARES_MODEL_WRITER=anthropic/claude-sonnet-4-5\n");
    expect(env).toContain("LARES_MODEL_GATE=anthropic/claude-haiku-4-5\n");
    expect(env).not.toContain("LARES_MODEL_UTILITY");
    expect(env).not.toContain("sk-ant-disposable-fixture-only");
  });

  it("refuses a purpose model on another provider or written wrongly, before anything is written", () => {
    for (const [flag, value, message] of [
      ["--writer-model", "openai/gpt-4o-mini", /same provider as the main model \(anthropic\)/],
      ["--gate-model", "claude-haiku-4-5", /<provider>\/<model>/],
      ["--utility-model", "anthropic/claude haiku", /character a model name never has/],
    ] as const) {
      const r = runWithStdin(["--yes", flag, value], answers);
      expect(r.code, `${flag} ${value}`).toBe(64);
      expect(r.stderr).toMatch(message);
      expect(existsSync(installEnv)).toBe(false);
    }
    const missing = runWithStdin(["--yes", "--writer-model"], answers);
    expect(missing.code).toBe(64);
    expect(missing.stderr).toMatch(/--writer-model needs a model/);
  });

  it("says plainly that a purpose model is ignored once the answers were already written", () => {
    okRun(runWithStdin(["--yes"], answers));
    const again = okRun(runWithStdin(["--yes", "--writer-model", "anthropic/claude-sonnet-4-5"], ""));
    expect(again.stdout).toMatch(/only apply to a first install, so they were ignored/);
    expect(readFileSync(installEnv, "utf8")).not.toContain("LARES_MODEL_WRITER");
  });

  describe("the included gateway's embedding model", () => {
    const embedKeyFile = () => { const f = join(dir, "embed-key"); writeFileSync(f, "sk-embed-disposable-fixture\n"); return f; };

    it("writes nothing and stores no key unless --embed-key-file is given", () => {
      okRun(runWithStdin(["--yes"], answers));
      expect(readFileSync(installEnv, "utf8")).not.toMatch(/LARES_EMBED/);
      expect(existsSync(join(secretsDir, "embed-provider-key"))).toBe(false);
    });

    it("turns the model on with the release-pinned defaults, keeping the key out of installation.env", () => {
      const r = okRun(runWithStdin(["--yes", "--embed-key-file", embedKeyFile()], answers));
      const env = readFileSync(installEnv, "utf8");
      expect(env).toContain("LARES_EMBED_MODEL=mistral-embed\n");
      expect(env).toContain("LARES_EMBED_BASE_URL=https://api.mistral.ai/v1\n");
      expect(env).not.toContain("sk-embed-disposable-fixture");
      expect(readFileSync(join(secretsDir, "embed-provider-key"), "utf8").trim()).toBe("sk-embed-disposable-fixture");
      expect(r.stdout + r.stderr).not.toContain("sk-embed-disposable-fixture");
    });

    it("takes another model and address from its flags", () => {
      okRun(runWithStdin(["--yes", "--embed-key-file", embedKeyFile(), "--embed-model", "other-embed", "--embed-base-url", "https://embed.example.com/v1"], answers));
      const env = readFileSync(installEnv, "utf8");
      expect(env).toContain("LARES_EMBED_MODEL=other-embed\n");
      expect(env).toContain("LARES_EMBED_BASE_URL=https://embed.example.com/v1\n");
    });

    it("refuses a model or address without its key, an address that is not https, and an unreadable key file, writing nothing", () => {
      for (const [args, message] of [
        [["--embed-model", "other-embed"], /need --embed-key-file/],
        [["--embed-base-url", "https://embed.example.com/v1"], /need --embed-key-file/],
        [["--embed-key-file", embedKeyFile(), "--embed-base-url", "http://embed.example.com/v1"], /must be an https address/],
        [["--embed-key-file", embedKeyFile(), "--embed-base-url", "https://embed.example.com/v1/"], /ends in a slash/],
        [["--embed-key-file", embedKeyFile(), "--embed-model", "bad model"], /must be a model name/],
        [["--embed-key-file"], /needs a value/],
      ] as const) {
        const r = runWithStdin(["--yes", ...args], answers);
        expect(r.code, args.join(" ")).toBe(64);
        expect(r.stderr).toMatch(message);
        expect(existsSync(join(secretsDir, "embed-provider-key"))).toBe(false);
      }
      const unreadable = runWithStdin(["--yes", "--embed-key-file", join(dir, "nope")], answers);
      expect(unreadable.code).toBe(64);
      expect(unreadable.stderr).toMatch(/cannot read the file given with --embed-key-file/);
    });

    it("says plainly that the embedding flags are ignored once the answers were already written", () => {
      okRun(runWithStdin(["--yes"], answers));
      const again = okRun(runWithStdin(["--yes", "--embed-key-file", embedKeyFile()], ""));
      expect(again.stdout).toMatch(/--embed-key-file.*only apply to a first install, so they were ignored/);
      expect(readFileSync(installEnv, "utf8")).not.toContain("LARES_EMBED");
      expect(existsSync(join(secretsDir, "embed-provider-key"))).toBe(false);
    });
  });

  it("keeps the model key out of the settings file and out of every log", () => {
    const r = runWithStdin(["--yes"], answers);
    expect(readFileSync(join(secretsDir, "model-provider-key"), "utf8").trim())
      .toBe("sk-ant-disposable-fixture-only");
    expect(r.stdout).not.toContain("sk-ant-disposable-fixture-only");
    expect(readFileSync(log, "utf8")).not.toContain("sk-ant-disposable-fixture-only");
  });

  it("rejects invisible ESC bytes inserted by a browser console before saving a key", () => {
    const input = [
      "lares.example.invalid", "owner@example.invalid", "A Name",
      "\u001bsk-malformed", "sk-ant-disposable-fixture-only",
    ].join("\n") + "\n";
    const r = runWithStdin(["--yes"], input);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/no whitespace or control characters/);
    expect(readFileSync(join(secretsDir, "model-provider-key"), "utf8"))
      .toBe("sk-ant-disposable-fixture-only\n");
  });

  it("does not ask again on a re-run", () => {
    okRun(runWithStdin(["--yes"], answers));
    const savedEndpoint = "https://external.example.invalid";
    writeFileSync(installEnv, readFileSync(installEnv, "utf8").replace(
      "GATEWAY_URL=http://lares-gateway:4000", `GATEWAY_URL=${savedEndpoint}`,
    ));
    const second = runWithStdin(["--yes"], "");
    expect(second.code, second.stderr).toBe(0);
    expect(second.stdout.split("\n").filter((l) => l.trim().endsWith("?")).length).toBe(0);
    expect(readFileSync(installEnv, "utf8")).toContain(`GATEWAY_URL=${savedEndpoint}`);
  });

  it("refuses a domain or an address it cannot use, and asks again rather than saving it", () => {
    const r = runWithStdin(
      ["--yes"],
      ["not a domain", "lares.example.invalid", "not an address", "owner@example.invalid", "A Name", "sk-ant-x"].join("\n") + "\n",
    );
    expect(readFileSync(installEnv, "utf8")).toContain("LARES_DOMAIN=lares.example.invalid");
    expect(r.stdout).toMatch(/does not look like/i);
  });

  it("never assumes one person — the allow-list is a list, and the file says so", () => {
    okRun(runWithStdin(["--yes"], answers));
    expect(readFileSync(installEnv, "utf8")).toMatch(/# .*comma-separated/i);
  });

  // --- More cases ----------------------------------------------

  it("does not ask or write anything on a dry run", () => {
    const r = runWithStdin(["--dry-run", "--yes"], "");
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout.split("\n").filter((l) => l.trim().endsWith("?")).length).toBe(0);
    expect(existsSync(installEnv)).toBe(false);
    expect(existsSync(join(secretsDir, "model-provider-key"))).toBe(false);
  });

  it("resolves the domain against this server, and refuses with the exact record on a mismatch", () => {
    stub("getent", 'if [ "$1" = "hosts" ]; then echo "198.51.100.9 $2"; fi');
    const r = runWithStdin(["--yes"], answers);
    expect(r.code).toBe(78);
    expect(r.stderr).toMatch(/resolves to/i);
    expect(r.stderr).toMatch(/A\s+lares\.example\.invalid\s+203\.0\.113\.10/);
    expect(existsSync(installEnv)).toBe(false);
  });

  it("refuses, naming the DNS record to create, when the domain does not resolve anywhere yet", () => {
    stub("getent", "exit 2");
    const r = runWithStdin(["--yes"], answers);
    expect(r.code).toBe(78);
    expect(r.stderr).toMatch(/does not resolve/i);
    expect(r.stderr).toContain("lares.example.invalid");
    expect(r.stderr).toMatch(/A\s+lares\.example\.invalid\s+203\.0\.113\.10/);
    expect(existsSync(installEnv)).toBe(false);
  });

  it("never puts the model key on a command line or lets any called command see it", () => {
    okRun(runWithStdin(["--yes"], answers));
    const calls = readFileSync(log, "utf8");
    expect(calls).not.toContain("sk-ant-disposable-fixture-only");
  });

  it("takes the model key from a named file instead of the keyboard, and never asks for it", () => {
    const keyFile = join(dir, "key.txt");
    writeFileSync(keyFile, "sk-ant-disposable-fixture-only\n");
    const r = runWithStdin(
      ["--yes", "--model-key-file", keyFile],
      ["lares.example.invalid", "owner@example.invalid", "A Name"].join("\n") + "\n",
    );
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).not.toMatch(/paste your/i);
    expect(readFileSync(join(secretsDir, "model-provider-key"), "utf8").trim())
      .toBe("sk-ant-disposable-fixture-only");
  });

  it("refuses, naming the flag, rather than hanging when there is no terminal and an answer runs out", () => {
    const r = runWithStdin(["--yes"], "lares.example.invalid\nowner@example.invalid\n");
    expect(r.code).toBe(64);
    expect(r.stderr).toMatch(/--name/);
  });

  it("refuses a name that is too long instead of truncating it silently", () => {
    const longName = "x".repeat(250);
    const r = runWithStdin(
      ["--yes"],
      ["lares.example.invalid", "owner@example.invalid", longName, "second try name", "sk-ant-x"].join("\n") + "\n",
    );
    expect(r.code, r.stderr).toBe(0);
    expect(readFileSync(installEnv, "utf8")).toContain("second try name");
  });

  it("keeps hostile characters in a name inert — never executed, even by something that mistakenly sources the file", () => {
    const pwned1 = join(dir, "pwned1");
    const pwned2 = join(dir, "pwned2");
    const hostileName = `O'Brien\`touch ${pwned1}\`;$(touch ${pwned2})|Name`;
    const r = runWithStdin(
      ["--yes"],
      ["lares.example.invalid", "owner@example.invalid", hostileName, "sk-ant-disposable-fixture-only"].join("\n") + "\n",
    );
    expect(r.code, r.stderr).toBe(0);
    // Never executed while THIS script processed it.
    expect(existsSync(pwned1)).toBe(false);
    expect(existsSync(pwned2)).toBe(false);
    // The sharpest proof of inertness: even a deliberate, mistaken `source` of the file does
    // not run anything embedded in the name. The file's own header says never to do this.
    execFileSync("/bin/bash", ["-c", ". \"$1\"", "bash", installEnv]);
    expect(existsSync(pwned1)).toBe(false);
    expect(existsSync(pwned2)).toBe(false);
  });
});

describe("which service the pasted key belongs to", () => {
  const keyAnswers = (key: string, extra = "") => ["lares.example.invalid", "owner@example.invalid", "A Name", key].join("\n") + "\n" + extra;
  const writeKey = (key: string) => { const f = join(dir, "k.txt"); writeFileSync(f, key + "\n"); return f; };
  const names = ["lares.example.invalid", "owner@example.invalid", "A Name"].join("\n") + "\n";

  it("asks for 'your AI key', not which service first, and recognises an Anthropic key", () => {
    const r = okRun(runWithStdin(["--yes"], keyAnswers("sk-ant-api03-fixture")));
    expect(r.stdout).toMatch(/paste your AI key/);
    expect(r.stdout).not.toMatch(/which service/);
    expect(readFileSync(installEnv, "utf8")).toContain("LARES_MODEL=anthropic/claude-opus-5-5\n");
  });

  it("recognises OpenAI keys (sk-proj- and sk-) and, with no tested OpenAI model yet, refuses without writing the settings", () => {
    for (const key of ["sk-proj-fixture", "sk-fixture"]) {
      const r = runWithStdin(["--yes", "--model-key-file", writeKey(key)], names);
      expect(r.code).not.toBe(0);
      expect(r.stderr).toMatch(/from openai/);
      expect(existsSync(installEnv)).toBe(false);
      rmSync(secretsDir, { recursive: true, force: true });
    }
  });

  it("does not keep a key it refused, so a retry with an Anthropic key works", () => {
    const first = runWithStdin(["--yes", "--model-key-file", writeKey("sk-proj-fixture")], names);
    expect(first.code).not.toBe(0);
    expect(existsSync(join(secretsDir, "model-provider-key"))).toBe(false);
    const retry = okRun(runWithStdin(["--yes", "--model-key-file", writeKey("sk-ant-api03-fixture")], names));
    expect(retry.stdout).toMatch(/recognised the key as from anthropic/);
    expect(readFileSync(join(secretsDir, "model-provider-key"), "utf8").trim()).toBe("sk-ant-api03-fixture");
  });

  it("asks exactly one follow-up question for a key with no known start, and never tests the key anywhere", () => {
    const r = runWithStdin(["--yes"], keyAnswers("fixturekeynoprefix", "mistral\n"));
    expect(r.stdout).toMatch(/which service is this key from/);
    expect(r.stderr).toMatch(/from mistral/);
    expect(readFileSync(log, "utf8")).not.toContain("fixturekeynoprefix");
  });

  it("takes the service from --model-service when the key says nothing, and refuses a flag that contradicts the key", () => {
    const r = runWithStdin(["--yes", "--model-service", "mistral", "--model-key-file", writeKey("fixturekeynoprefix")], names);
    expect(r.stderr).toMatch(/from mistral/);
    rmSync(secretsDir, { recursive: true, force: true });
    const clash = runWithStdin(["--yes", "--model-service", "openai", "--model-key-file", writeKey("sk-ant-fixture")], names);
    expect(clash.code).toBe(64);
    expect(clash.stderr).toMatch(/does not match the key/);
    const bad = runWithStdin(["--yes", "--model-service", "other"], names);
    expect(bad.code).toBe(64);
  });

  it("keeps the main-model table in step with the one the console uses", () => {
    const sh = readFileSync(SCRIPT, "utf8");
    expect(sh).toContain(`anthropic) echo "${RECOMMENDED_MODELS.anthropic.brain!.model}" ;;`);
  });
});
