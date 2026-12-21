// @vitest-environment jsdom
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
const path = vi.hoisted(() => ({ current: "/" }));
vi.mock("next/navigation", () => ({ usePathname: () => path.current }));
vi.mock("next/link", () => ({ default: ({ href, children, ...p }: React.ComponentProps<"a">) => <a href={href} {...p}>{children}</a> }));
vi.mock("../components/ThemeControl", () => ({ ThemeControl: () => <div role="group" aria-label="Color theme" />, useConsoleTheme: () => ({ theme: "system", onChange: () => {} }) }));
vi.mock("../components/InboxDot", () => ({ InboxDot: () => <span /> }));
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AppShell } from "../components/AppShell";
afterEach(() => { cleanup(); path.current = "/"; });

const SENTENCE = "Open alpha. Lares works, but expect rough edges. Try it on a server you can throw away. Help is best effort.";

describe("the Open alpha marker", () => {
  for (const level of ["owner", "admin", "member"] as const) {
    it(`is in the sidebar header for ${level} and links to the plain page`, () => {
      render(<AppShell level={level}><p>page</p></AppShell>);
      const link = screen.getByRole("link", { name: /Open alpha/ });
      expect(link.getAttribute("href")).toBe("/open-alpha");
      expect(link.textContent).toBe("Open alpha");
    });
  }
  for (const p of ["/sign-in", "/invite"]) {
    it(`is absent on ${p}`, () => {
      path.current = p;
      render(<AppShell level="member"><p>page</p></AppShell>);
      expect(screen.queryByText("Open alpha")).toBeNull();
    });
  }
});

describe("the one sentence", () => {
  for (const file of ["README.md", "docs/install.md", ".github/ISSUE_TEMPLATE/bug_report.yml", "services/console/app/open-alpha/page.tsx"]) {
    it(`appears word for word in ${file}`, () => {
      const text = readFileSync(join(__dirname, "../../..", file), "utf8").replace(/\s+/g, " ");
      expect(text).toContain(SENTENCE);
    });
  }
});
