import { describe, expect, it } from "vitest";
import { DIAGNOSTIC_FIELDS, MAX_LINK_LENGTH, RELEASE_UNKNOWN, REPORT_REPOSITORY, buildProblemReport, cleanFreeText } from "../src/problem-report.js";

const FAKE_KEY = ["tok", "abcdefghijklmnop1234567890"].join("_");
const base = { title: "Chat stops answering", whatHappened: "The reply never arrives.", expected: "A reply." };

describe("problem report", () => {
  it("removes secret-shaped values inside assignments and JSON", () => {
    for (const text of [`api_key=${FAKE_KEY}`, `{"token":"${FAKE_KEY}"}`, `Authorization: Bearer ${FAKE_KEY},`, `(${FAKE_KEY})`]) {
      const r = buildProblemReport({ ...base, whatHappened: text });
      expect(r.text).not.toContain(FAKE_KEY);
      expect(decodeURIComponent(r.link.replace(/\+/g, " "))).not.toContain(FAKE_KEY);
    }
  });

  it("points at the public bug form with the fields pre-filled, and never sends anything", () => {
    const r = buildProblemReport({ ...base, release: "2026-12-01-rc.3", area: "slack", failingChecks: ["door-slack"] });
    const url = new URL(r.link);
    expect(url.origin + url.pathname).toBe(`https://github.com/${REPORT_REPOSITORY}/issues/new`);
    expect(url.searchParams.get("template")).toBe("bug_report.yml");
    for (const id of ["title", "version", "environment", "reproduction", "expected", "actual", "diagnostics"]) expect(url.searchParams.has(id), id).toBe(true);
    expect(url.searchParams.has("privacy")).toBe(false);
    expect(url.searchParams.get("version")).toBe("2026-12-01-rc.3");
    expect(r.text).toContain("failing checks: door-slack");
  });

  it("says release unknown when the release cannot be read", () => {
    expect(buildProblemReport(base).version).toBe(RELEASE_UNKNOWN);
    expect(buildProblemReport({ ...base, release: "x y\nz" }).diagnostics).toContain(`release: ${RELEASE_UNKNOWN}`);
  });

  it("builds diagnostics from the allowlist only: extra fields never reach the draft", () => {
    expect(DIAGNOSTIC_FIELDS).toEqual(["release", "area", "failingChecks"]);
    const hostile = { ...base, release: "2026-12-01-rc.3", apiKey: `${FAKE_KEY}`, email: "jane.doe@example.com",
      personName: "Jane Doe", messageText: "Dear Jane, the invoice is overdue", failingChecks: ["jane.doe@example.com", "Jane Doe", `${FAKE_KEY}`, "db-ready"] };
    const r = buildProblemReport(hostile as never);
    const everything = `${r.text}\n${decodeURIComponent(r.link)}`;
    for (const leak of ["tok_", "jane.doe", "Jane", "invoice is overdue", "example.com"]) expect(everything, leak).not.toContain(leak);
    expect(r.diagnostics).toBe("release: 2026-12-01-rc.3\narea: other\nfailing checks: db-ready");
  });

  it("removes secret-shaped strings, emails and long numbers from what the person typed", () => {
    const cleaned = cleanFreeText(`key ${FAKE_KEY} mail jane@example.com phone +47 912 34 567 https://u:pw@host.example/x fine words`);
    expect(cleaned).not.toMatch(/tok_|jane@|912 34|u:pw/);
    expect(cleaned).toContain("fine words");
  });

  it("cuts a long draft to a link under the limit and says so", () => {
    const long = "æøå ".repeat(1000);
    const r = buildProblemReport({ ...base, whatHappened: long, expected: long, steps: long });
    expect(r.link.length).toBeLessThanOrEqual(MAX_LINK_LENGTH);
    expect(r.cut).toBe(true);
    expect(r.text).toContain("Shortened");
    expect(buildProblemReport(base).cut).toBe(false);
  });
});
