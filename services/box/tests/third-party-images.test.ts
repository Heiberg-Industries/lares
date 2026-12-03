// third-party-images.test.ts — services/box/third-party-images.json is the one place the database,
// gateway and proxy images are pinned: it must be whole, every reference pinned by digest, and the
// restore helper's literal in ops/lares must be the same database image.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { THIRD_PARTY_KEYS } from "../lib/release-plan.js";
import { THIRD_PARTY_IMAGE_KEYS, parseThirdPartyImages, readThirdPartyImages } from "../lib/third-party-images.js";

const BOX = join(dirname(fileURLToPath(import.meta.url)), "..");
const FILE = join(BOX, "third-party-images.json");

describe("third-party-images.json", () => {
  it("names every third-party image, each pinned by digest", () => {
    const pins = readThirdPartyImages(FILE);
    expect(Object.keys(pins).sort()).toEqual([...THIRD_PARTY_IMAGE_KEYS].sort());
    for (const reference of Object.values(pins)) expect(reference).toMatch(/@sha256:[a-f0-9]{64}$/);
  });

  it("uses the same keys as the release planner", () => {
    expect([...THIRD_PARTY_IMAGE_KEYS]).toEqual([...THIRD_PARTY_KEYS]);
  });

  it("is refused when a key is missing, an extra key is present, or a reference is not pinned", () => {
    const whole = JSON.parse(readFileSync(FILE, "utf8")) as Record<string, string>;
    const { db: _db, ...noDb } = whole;
    expect(() => parseThirdPartyImages(JSON.stringify(noDb))).toThrow(/no reference for "db"/);
    expect(() => parseThirdPartyImages(JSON.stringify({ ...whole, caddy: "docker.io/library/caddy:2" }))).toThrow(/not an image pinned/);
    expect(() => parseThirdPartyImages(JSON.stringify({ ...whole, other: "x" }))).toThrow(/no release uses/);
    expect(() => parseThirdPartyImages("[]")).toThrow(/JSON object/);
  });

  it("is the database image the restore helper in ops/lares uses", () => {
    const { db } = readThirdPartyImages(FILE);
    expect(readFileSync(join(BOX, "ops", "lares"), "utf8")).toContain(`helper_image='${db}'`);
  });

  it("is the database image every keeper probe uses, except the maintenance-fence proof's historic record", () => {
    const { db } = readThirdPartyImages(FILE);
    const KEEPER_TESTS = join(BOX, "..", "keeper", "tests");
    // The maintenance-fence proof keeps the rc.12 database digest on purpose: it records what that release ran.
    const HISTORIC = new Set(["maintenance-fence-image.probe.py"]);
    const literal = /docker\.io\/pgvector\/pgvector@sha256:[a-f0-9]{64}/g;
    const drift: string[] = [];
    for (const entry of readdirSync(KEEPER_TESTS, { withFileTypes: true })) {
      if (!entry.isFile() || HISTORIC.has(entry.name)) continue;
      const name = entry.name;
      const text = readFileSync(join(KEEPER_TESTS, name), "utf8");
      for (const found of text.match(literal) ?? []) if (found !== db) drift.push(`${name}: ${found}`);
    }
    expect(drift).toEqual([]);
  });
});
