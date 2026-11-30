import { execSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { MOVED_PAGES as MOVED, redirects } from "../lib/old-addresses.mjs";
const MOVED_PAGES = MOVED as [string, string][];

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const repo = join(root, "..", "..");
type Rule = { source: string; destination: string; permanent: boolean };
const rules = redirects() as Rule[];

/** What an old address turns into: the first rule that matches. Handles the two shapes used here, a fixed
    address and `base/:path*` (anything below it, or nothing), plus `:name` for one segment. */
function forward(address: string): string | null {
  for (const { source, destination } of rules) {
    const names: string[] = [];
    const pattern = source
      .replace(/\/:(\w+)\*$/, () => { names.push("*"); return "(?:/(.*))?"; })
      .replace(/:(\w+)/g, (_, name: string) => { names.push(name); return "([^/]+)"; });
    const found = new RegExp(`^${pattern}$`).exec(address);
    if (!found) continue;
    return destination
      .replace(/\/:(\w+)\*$/, () => (found[names.indexOf("*") + 1] ? `/${found[names.indexOf("*") + 1]}` : ""))
      .replace(/:(\w+)/g, (_, name: string) => found[names.indexOf(name) + 1]!);
  }
  return null;
}

const TABLE: [string, string][] = [
  ["/permission-checks", "/activity/permission-checks"],
  ["/alerts", "/activity/alerts"],
  ["/your-accounts", "/settings/your-accounts"],
  ["/your-membership", "/settings/account"],
  ["/agents", "/settings/personality"],
  ["/agents/chief", "/settings/personality/chief"],
  ["/agents/chief/edit", "/settings/personality/chief/edit"],
  ["/agents/new", "/settings/personality/new"],
  ["/writing-style", "/settings/writing-style"],
  ["/saved-preferences", "/settings/memory"],
  ["/deadlines", "/settings/deadlines"],
  ["/meetings", "/settings/meetings"],
  ["/integrations", "/settings/connections"],
  ["/integrations/notion", "/settings/connections/notion"],
  ["/outside-tools", "/settings/connections/outside-tools"],
  ["/outside-tools/abc", "/settings/connections/outside-tools/abc"],
  ["/outside-tools/new", "/settings/connections/outside-tools/new"],
  ["/general", "/settings/general"],
  ["/members", "/settings/members"],
  ["/quiet-hours-and-delivery", "/settings/quiet-hours-and-delivery"],
  ["/alert-routing", "/settings/alert-routing"],
  ["/alert-routing/catalogue", "/settings/alert-routing/catalogue"],
  ["/backups", "/settings/backups"],
  // Older forwards still lead to the right page.
  ["/integrations/connect-outside-tool", "/settings/connections/outside-tools/new"],
  ["/agents/chief/outside-tools", "/settings/connections/outside-tools"],
];

describe("old addresses forward for good to the new ones", () => {
  it.each(TABLE)("%s -> %s", (from, to) => {
    expect(forward(from)).toBe(to);
  });

  it("every forward is permanent", () => {
    expect(rules.every((rule) => rule.permanent)).toBe(true);
  });

  it("leaves the pages that did not move, the sign-in pages and everything under /api alone", () => {
    for (const address of ["/", "/chat", "/chat/chief", "/reviews", "/activity", "/settings/profile", "/invite", "/sign-in", "/api/auth/callback", "/api/accounts/google/callback", "/api/agents/chief/avatar", "/v1/gateway-budget/admit"]) {
      expect(forward(address), address).toBeNull();
    }
  });

  it("lands on a page that exists", () => {
    const exists = (address: string) => {
      const parts = address.split("/").filter(Boolean);
      // A fixed folder, or a folder in [brackets] where the address has a name.
      const walk = (dir: string, rest: string[]): boolean => {
        if (rest.length === 0) return existsSync(join(dir, "page.tsx"));
        const [head, ...tail] = rest;
        if (existsSync(join(dir, head!)) && walk(join(dir, head!), tail)) return true;
        const dynamic = existsSync(dir) ? readdirSync(dir).filter((name) => /^\[.+\]$/.test(name)) : [];
        return dynamic.some((folder) => walk(join(dir, folder), tail));
      };
      return walk(join(root, "app"), parts);
    };
    const missing = TABLE.map(([, to]) => to).filter((to) => !exists(to));
    expect(missing).toEqual([]);
    expect(MOVED_PAGES.map(([, to]) => to).filter((to) => !exists(to))).toEqual([]);
  });
});

/** No file in the engine links to an address that has moved. */
describe("nothing still links to an old address", () => {
  const OLD = MOVED_PAGES.map(([from]) => from.slice(1));
  const old = new RegExp(`(?<![\\w.@/\\-\\\\])/(${OLD.join("|")})(?![\\w\\-])`);
  /** Files that name old addresses on purpose: the forwarding table and this test, and the history (release records
      and the changelog), which says what was true then. */
  const ALLOWED = [
    /^services\/console\/lib\/old-addresses\.mjs$/,
    /^services\/console\/tests\/moved-pages\.test\.ts$/,
    /^releases\//,
    /^docs\/releases\//,
    /^CHANGELOG\.md$/,
    // Sign-in return addresses live under /api and are left as they were; each still forwards to its new page.
    /^services\/console\/app\/api\//,
  ];
  it("in any file of the repository", () => {
    const files = execSync("git ls-files -co --exclude-standard", { cwd: repo, encoding: "utf8" }).split("\n").filter(Boolean)
      .filter((file) => /\.(tsx?|mts|mjs|py|md|json|sh|ya?ml|css)$/.test(file) && !/pnpm-lock/.test(file) && !ALLOWED.some((rule) => rule.test(file)));
    const found = files.flatMap((file) => {
      const text = readFileSync(join(repo, file), "utf8");
      return text.split("\n").flatMap((line, i) => (old.test(line) && !NOT_ADDRESSES.some((rule) => rule.test(`${file}:${line}`)) ? [`${file}:${i + 1}: ${line.trim().slice(0, 120)}`] : []));
    });
    expect(found, "These lines link to an address that moved. Use the new address (lib/old-addresses.mjs lists them).").toEqual([]);
  });
});

/** Lines that contain a word like an old address but are not console addresses. Each says why. */
const NOT_ADDRESSES: RegExp[] = [
  /^docs\/runbooks\/export-and-teardown\.md:.*<data-path>\/agents\//, // a folder on the server's disk
  /^services\/box\/tests\/restore\.test\.ts:.*agents is not empty/, // a message
  /^services\/(keeper|notion-sync)\/tests\/.*meetings database/, // a message
  /^packages\/agent-kit\/tests\/integration-.*integrations\\\//, // a folder in a test fixture
  /^docs\/runbooks\/outside-tool-tokens\.md:.*(connect-outside-tool|outside-tools)`/, // the older addresses, named as such
];
