// Surface the top CRM contacts to reach out to, ranked by ICP fit and relationship warmth.
// Read-only, UNGATED (`writes: []`).
//
// This is THE gated surface `listPeople` is meant to be reached through (the deliberate
// exclusion of `listPeople` as a standalone tool — "the full-contact-dump guard"): the model
// never sees the raw Twenty dump, only `surfaceCommercial`'s scored, filtered, top-8-per-brand
// output.
//
// degrade posture (proven in tests/commercial.test.ts): the LLM (`think`)
// is best-effort per `lib/commercial/surface.ts`'s own try/catch — an outage there degrades
// ONE contact's scoring, never the whole call. `listPeople` and `getCompanyForPerson` are
// real Twenty reads with NO try/catch here or in `surface.ts` — a genuine
// `CrmUnavailableError` propagates out of this tool rather than silently returning an
// empty or wrong result.
import { verifyPrivateConsoleSession, assertPrivateConsoleTool } from "@lares/agent-kit/private-console-surface";
import { assertSharedRoomAllows, hiddenInSharedRoom } from "@lares/agent-kit/shared-room";
import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { manifestViewOf } from "@lares/agent-kit/definition";
import { resolveSkillTool } from "@lares/agent-kit/manifest";

import { thisAgent } from "../../lib/definition.js";
import { connectedCrm, connectedCrmId } from "@lares/crm";
import { icpFor } from "../../lib/commercial/icp.js";
import { gatewayComplete } from "../../lib/llm-complete.js";
import {
  surfaceCommercial,
  type SurfaceDeps,
  type SurfacedContact,
} from "../../lib/commercial/surface.js";

// Installation data: the brands (names of ICP files on disk) come from COMMERCIAL_BRANDS. Unset
// means none, and the tool says so rather than guessing.
const DEFAULT_BRANDS: string[] = [];

function configuredBrands(): string[] {
  const raw = process.env["COMMERCIAL_BRANDS"];
  if (!raw) return DEFAULT_BRANDS;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((b) => typeof b === "string") && parsed.length > 0) {
      return parsed;
    }
  } catch {
    // fall through to default
  }
  console.warn(`commercial_who_to_contact: COMMERCIAL_BRANDS="${raw}" is not a JSON string array; using default`);
  return DEFAULT_BRANDS;
}

/** Resolve a person's linked company name via the connected CRM. Returns null for the two legitimate
 *  "no company" outcomes (not found / no linked company); a genuine `CrmUnavailableError`
 *  is NOT caught here — it propagates, per this file's own header. */
async function getCompanyForPerson(personId: string): Promise<string | null> {
  const company = await connectedCrm().contacts.companyFor(personId);
  return "ok" in company ? null : company.name;
}

function liveDeps(): SurfaceDeps {
  return {
    listPeople: () => connectedCrm().contacts.listPeople({ cap: 2000 }),
    icpFor,
    think: (prompt) =>
      gatewayComplete(prompt, { model: process.env["COMMERCIAL_MODEL"], purpose: "brain", maxOutputTokens: 256 }),
    getCompanyForPerson,
    // opportunitiesForPerson intentionally left unwired (SurfaceDeps treats it as a fully
    // optional pipeline-annotation extra).
    brands: configuredBrands(),
    now: () => new Date(),
    sweepMax: Number(process.env["COMMERCIAL_SWEEP_MAX"] ?? "200"),
  };
}

const tool = defineTool({
  description:
    "Surface the top CRM contacts to reach out to, ranked by ICP fit and relationship warmth. " +
    "Optionally filter to a single brand with the `brand` argument (one of the brands configured for this installation). " +
    "Returns a per-brand map of up to 8 contacts with name, email, score, and a short reason. " +
    "Read-only, ungated.",
  inputSchema: z.object({ brand: z.string().optional() }),
  async execute({ brand }, ctx): Promise<Record<string, SurfacedContact[]>> {
    assertSharedRoomAllows(ctx, "commercial_who_to_contact", true);
    assertPrivateConsoleTool(ctx, "chief-of-staff", "commercial_who_to_contact");
    const allByBrand = await surfaceCommercial(liveDeps(), "subset");
    if (brand === undefined) return allByBrand;
    return brand in allByBrand ? { [brand]: allByBrand[brand]! } : {};
  },
});

/** The memo key the yes/no is kept under for the conversation. */
const OFFERED_MEMO_KEY = "lares.commercial-skill-offered";

// Decided before every model call (eve 1.0's one-function dynamic form). The tool exists only
// outside a private console conversation, and only where `resolveSkillTool` says the `commercial`
// skill is declared, inside the grants, and not switched off.
//
// IT ASKS THE CONVERSATION'S LOADED DEFINITION, the same one the tool list and the skills come
// from (lib/definition.ts), not the `agent.json` built into the image. The image's file always
// declares `commercial`, so asking it meant an installation that dropped the skill, or revoked or
// switched off `twenty`, kept this tool anyway.
//
// Three things about the shape below are deliberate:
//  - The private console line comes first and is not caught; the shared-room line follows it. A claim that cannot be verified
//    throws, which fails the turn; it is checked again on every run and never kept.
//  - Only the yes/no is kept in the memo, so the definition is read once per conversation and a
//    definition edit reaches the next conversation (ADR-0015).
//  - The catch is OUTSIDE the memo and answers "absent". A definition that cannot be read, does
//    not validate or widens (`resolveSkillTool` throws) never offers the tool, and the failure
//    is not kept, so the next model call asks again.
export default defineDynamic(async (ctx) => {
  if (await verifyPrivateConsoleSession(ctx)) return null;
  // A conversation started in a shared room is not offered the CRM ranking (the room rule does not list it).
  if (hiddenInSharedRoom(ctx, "commercial_who_to_contact")) return null;
  try {
    const offered: unknown = await ctx.memo(OFFERED_MEMO_KEY, async () => {
      // With no CRM connected the tool could only fail, so it is not offered (same rule as the catalogue's CRM tools).
      if (connectedCrmId() === null) return false;
      const { loaded } = await thisAgent(ctx.session?.id);
      return "execute" in resolveSkillTool(manifestViewOf(loaded.definition), "commercial", tool);
    });
    return offered === true ? tool : null;
  } catch (err) {
    console.error(`commercial_who_to_contact is not offered: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
});
