"use server";
import { cookies } from "next/headers";
import { keeper, KeeperRefusedError, KeeperUnavailableError } from "../../lib/keeper-client";
import { actingAddress } from "../../lib/auth";

export type ModelChangeStarted = { ok: true; request: string; state: string; message: string } | { ok: false; message: string; unknown?: boolean };
export type ModelChangeStatus = { ok: true; state: "running" | "done" | "refused" | "failed" | "unknown"; message: string } | { ok: false; message: string };

async function ask(action: string, input: Record<string, unknown>, timeoutMs: number) {
  const actor = await actingAddress("owner");
  const sessionToken = (await cookies()).get("lares_session")?.value;
  if (!actor || !sessionToken) throw new KeeperRefusedError("Sign in as the owner to change a model.");
  return keeper<Record<string, unknown>>(action, { sessionToken, ...input }, actor, { timeoutMs });
}
const fail = (error: unknown) => error instanceof KeeperRefusedError ? { ok: false as const, message: error.message }
  : error instanceof KeeperUnavailableError ? { ok: false as const, message: error.message, unknown: error.outcomeMayBeUnknown }
  : { ok: false as const, message: "The change could not be started. Check the Models page in a minute.", unknown: true };

/** Owner only (the keeper checks the session and the designated owner itself). The server's helper checks every rule
 * (which jobs, prices, Not counted) and refuses in plain words; this only passes the request on. */
export async function changeModels(input: { models: Record<string, string>; prices?: Record<string, Record<string, string>>; notCounted?: string[] }): Promise<ModelChangeStarted> {
  try {
    const r = await ask("models.change", {
      models: input.models,
      ...(input.prices && Object.keys(input.prices).length ? { prices: input.prices } : {}),
      ...(input.notCounted?.length ? { notCounted: input.notCounted } : {}),
    }, 30_000);
    return { ok: true, request: String(r.request), state: String(r.state), message: String(r.message ?? "") };
  } catch (error) { return fail(error); }
}

export async function modelChangeStatus(request: string): Promise<ModelChangeStatus> {
  try {
    const r = await ask("models.change.status", { request }, 15_000);
    const state = r.state;
    if (state !== "running" && state !== "done" && state !== "refused" && state !== "failed" && state !== "unknown") return { ok: false, message: "The answer could not be read." };
    return { ok: true, state, message: String(r.message ?? "") };
  } catch (error) { return { ok: false, message: fail(error).message }; }
}
