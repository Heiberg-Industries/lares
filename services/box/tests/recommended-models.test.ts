import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { RECOMMENDED_MODELS, recommendedModel } from "../lib/recommended-models.js";

const REPO = fileURLToPath(new URL("../../..", import.meta.url));
const PRICES = readFileSync(fileURLToPath(new URL("../ops/budget-commands.py", import.meta.url)), "utf8");

describe("the recommended model per job", () => {
  it("names a probe file that exists, and a price in the engine's table, for every entry", () => {
    for (const [vendor, jobs] of Object.entries(RECOMMENDED_MODELS))
      for (const found of Object.values(jobs)) {
        expect(existsSync(`${REPO}/${found.probe.file}`)).toBe(true);
        expect(found.probe.file).toContain(`${vendor}.live.mts`);
        expect(PRICES).toContain(`"${vendor}/${found.model}"`);
      }
  });

  it("offers a model as recommended only after its probe has passed", () => {
    expect(recommendedModel("openai", "brain")).toBeUndefined();
    expect(recommendedModel("mistral", "gate")).toBeUndefined();
    expect(recommendedModel("anthropic", "brain")).toBeUndefined(); // not probed yet
  });
});
