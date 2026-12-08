"use server";
// The owner's switch "Others may ask here" for one channel. The keeper alone decides who may change it (the installation's designated owner,
// signed in to the console) and writes the audit record; this carries the request to it.
import { cookies } from "next/headers";
import { z } from "zod";
import { memberAuditAddress, requireAction } from "../../lib/auth";
import { keeper } from "../../lib/keeper-client";
import { keeperReason } from "../../lib/keeper-reason";

export type RoomResult = { ok: true; othersMayAsk: boolean } | { ok: false; message: string };

export async function setOthersMayAsk(input: unknown): Promise<RoomResult> {
  const member = await requireAction("owner");
  const parsed = z.strictObject({ agent: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/), room: z.string().min(1).max(256), othersMayAsk: z.boolean() }).safeParse(input);
  if (!parsed.success) return { ok: false, message: "That request is not valid." };
  try {
    const sessionToken = (await cookies()).get("lares_session")?.value;
    const actor = await memberAuditAddress(member.id);
    if (!sessionToken || !actor) return { ok: false, message: "Sign in again to change this." };
    const { agent, room, othersMayAsk } = parsed.data;
    await keeper<unknown>("outside.room.set", { sessionToken, name: agent, door: "slack", room, othersMayAsk }, actor);
    return { ok: true, othersMayAsk };
  } catch (error) {
    return { ok: false, message: keeperReason(error, "The switch could not be changed.") };
  }
}
