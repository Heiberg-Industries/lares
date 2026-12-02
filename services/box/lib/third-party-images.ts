/**
 * The three images other people build (the database, the gateway, the console's proxy), pinned in
 * `services/box/third-party-images.json`. That file is the one place a pin is changed; every release
 * record takes these references from it, and nothing carries them over from an older record.
 */
import { readFileSync } from "node:fs";

/** The keys of the file, which are also the keys of a release record's `images`. */
export const THIRD_PARTY_IMAGE_KEYS = ["db", "lares-gateway", "caddy"] as const;

const PINNED = /^[a-z0-9][a-z0-9./_-]*(:[A-Za-z0-9._-]+)?@sha256:[a-f0-9]{64}$/;

/** Reads the file's text. Throws, naming the problem, unless it holds exactly the three keys, each pinned by digest. */
export function parseThirdPartyImages(text: string): Record<string, string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`third-party-images.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("third-party-images.json must be a JSON object");
  const entries = parsed as Record<string, unknown>;
  const result: Record<string, string> = {};
  for (const key of THIRD_PARTY_IMAGE_KEYS) {
    const reference = entries[key];
    if (typeof reference !== "string") throw new Error(`third-party-images.json has no reference for "${key}"`);
    if (!PINNED.test(reference)) throw new Error(`third-party-images.json: "${key}" is not an image pinned by @sha256: digest ("${reference}")`);
    result[key] = reference;
  }
  const extra = Object.keys(entries).filter((key) => !(THIRD_PARTY_IMAGE_KEYS as readonly string[]).includes(key));
  if (extra.length > 0) throw new Error(`third-party-images.json has keys no release uses: ${extra.join(", ")}`);
  return result;
}

export function readThirdPartyImages(file: string): Record<string, string> {
  return parseThirdPartyImages(readFileSync(file, "utf8"));
}
