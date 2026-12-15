/**
 * The real-install probe's failure printout goes to a public job log, so everything it prints from a
 * container or from the stand-in's record must go through `redact()`, after `remember_secrets()`.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("./real-install-image.probe.py", import.meta.url), "utf8");

function functionBody(name: string): string {
  const start = source.indexOf(`def ${name}(`);
  expect(start, `def ${name}`).toBeGreaterThan(-1);
  const rest = source.slice(start + 1);
  const end = rest.search(/\n(?:def |class |[A-Za-z_])/);
  return source.slice(start, start + 1 + (end === -1 ? rest.length : end));
}

describe("the probe's failure printout", () => {
  const body = functionBody("diagnostics");
  it("learns the secret values before it prints anything", () => {
    expect(body.indexOf("remember_secrets()")).toBeGreaterThan(-1);
    expect(body.indexOf("remember_secrets()")).toBeLessThan(body.indexOf("docker\", \"logs"));
  });
  it("prints container logs and the stand-in's record only through redact()", () => {
    const printsOfSources = body.split("\n").filter((line) => /print\(.*(logs\.|calls\.jsonl)/.test(line));
    expect(printsOfSources.length).toBe(2);
    for (const line of printsOfSources) expect(line, line).toContain("redact(");
  });
  it("checks its own redaction before the run starts", () => {
    expect(functionBody("main")).toContain("redaction_self_check()");
  });
  it("proves its redaction check can fail, and never prints any part of a value", () => {
    const check = functionBody("redaction_self_check");
    expect(check).toContain("leaked_labels(raw, samples)");
    expect(check).not.toMatch(/leaked\[:/);
    expect(check).not.toMatch(/\{leaked\}|\{value/);
  });
});
