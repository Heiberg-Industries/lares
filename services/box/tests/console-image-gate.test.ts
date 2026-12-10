// console-image-gate.test.ts — a pull request that changes only a console image probe (or one of
// the console image's inputs) builds and probes the console image before main, without publishing.
//
// The `changes` step of tests.yml is RUN here (bash, as the runner runs it) with a stand-in `gh`
// that lists the changed files, and the workflow files are read for the wiring around it.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";

const WORKFLOWS = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", ".github", "workflows");
const read = (name: string): string => readFileSync(join(WORKFLOWS, name), "utf8");
const tests = parse(read("tests.yml"));
const check = parse(read("console-image-check.yml"));
const diffStep = tests.jobs.changes.steps.find((step: { id?: string }) => step.id === "diff");

const scratch = mkdtempSync(join(tmpdir(), "console-gate-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
writeFileSync(join(scratch, "gh"), '#!/bin/sh\nif [ -n "$FAKE_FILES" ]; then printf "%s\\n" "$FAKE_FILES"; else exit 1; fi\n');
chmodSync(join(scratch, "gh"), 0o755);

function select(files: string[], event = "pull_request"): Record<string, string> {
  const out = join(scratch, `out-${Math.random().toString(36).slice(2)}`);
  writeFileSync(out, "");
  const result = spawnSync("bash", ["-c", diffStep.run], {
    env: {
      PATH: `${scratch}:${process.env.PATH}`,
      GITHUB_OUTPUT: out,
      GITHUB_REPOSITORY: "x/y",
      EVENT: event,
      PR_BASE: "a",
      PR_HEAD: "b",
      MQ_BASE: "a",
      MQ_HEAD: "b",
      CONSOLE_IMAGE_PATHS: diffStep.env.CONSOLE_IMAGE_PATHS,
      FAKE_FILES: files.join("\n"),
    },
    encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
  return Object.fromEntries(readFileSync(out, "utf8").trim().split("\n").map((line) => line.split("=") as [string, string]));
}

describe("the console image check is asked for by the files a change touches", () => {
  it("is asked for when only a console image probe changes", () => {
    const answer = select(["services/console/tests/start-admission-image.probe.py"]);
    expect(answer.console_image).toBe("true");
  });

  it("is asked for when a console image input changes", () => {
    for (const file of ["services/console/Dockerfile", "packages/taste/src/a.ts", "pnpm-lock.yaml", "patches/x.patch", "services/box/src/a.ts"]) {
      expect(select([file]).console_image, file).toBe("true");
    }
  });

  it("is not asked for when nothing the console image is built from changes", () => {
    const answer = select(["services/keeper/tests/runtime-image.probe.py"]);
    expect(answer.console_image).toBe("false");
    expect(select(["docs/README.md"]).console_image).toBe("false");
  });

  it("is asked for when the file list cannot be read, and never for a push", () => {
    expect(select([]).console_image).toBe("true");
    expect(select([], "push").console_image).toBe("false");
  });
});

describe("the console image check never publishes", () => {
  it("is called by tests.yml with a read-only token, only when asked for", () => {
    const job = tests.jobs["console-image"];
    expect(job.uses).toBe("./.github/workflows/console-image-check.yml");
    expect(job.if).toBe("${{ needs.changes.outputs.console_image == 'true' }}");
    expect(job.permissions).toEqual({ contents: "read" });
  });

  it("asks for no package write access, logs in nowhere and pushes nothing", () => {
    const text = read("console-image-check.yml");
    expect(Object.keys(check.on)).toEqual(["workflow_call"]);
    expect(check.jobs.check.permissions).toEqual({ contents: "read" });
    expect(text).not.toMatch(/packages:\s*write|docker\/login-action|ghcr\.io/);
    const build = check.jobs.check.steps.find((step: { uses?: string }) => step.uses?.startsWith("docker/build-push-action@"));
    expect(build.with.push).toBe(false);
    expect(text).toContain("services/console/tests/start-admission-image.probe.py");
  });

  it("counts in CI passed: required when asked for, skipped otherwise", () => {
    expect(tests.jobs["ci-passed"].needs).toContain("console-image");
    const run: string = tests.jobs["ci-passed"].steps[0].run;
    expect(run).toContain('if [ "$CONSOLE_IMAGE_NEEDED" = true ]; then\n  test "$CONSOLE_IMAGE_RESULT" = success\nelse\n  test "$CONSOLE_IMAGE_RESULT" = skipped');
  });

  it("leaves publishing in console-image.yml unchanged: it still pushes and logs in there", () => {
    const text = read("console-image.yml");
    expect(text).toContain("docker/login-action@v3");
    expect(text).toContain("packages: write");
  });
});
