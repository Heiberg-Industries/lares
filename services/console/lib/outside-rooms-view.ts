// The channels an agent was mentioned in, as the owner's Slack page lists them. The keeper keeps the rows and decides who may read or change
// them (`outside.room.list`, `outside.room.set`); this only asks it and turns the answer into what the page shows.
import { z } from "zod";
import { keeper } from "./keeper-client";

const roomSchema = z.object({
  door: z.string(), room_id: z.string(), display_name: z.string().nullable().optional(),
  last_seen_at: z.union([z.string(), z.date()]), others_may_ask: z.boolean(),
  others_set_by: z.string().nullable().optional(), others_set_at: z.union([z.string(), z.date()]).nullable().optional(),
});

export interface ChannelRow { agent: string; room: string; name: string | null; lastUsed: string; othersMayAsk: boolean; openInSlack: string }

/** A link that opens the channel in Slack without knowing the workspace. */
export const openInSlackUrl = (room: string) => `https://slack.com/app_redirect?channel=${encodeURIComponent(room)}`;

/** Channels for one agent on one door, newest first. `null`: they could not be read, which the page says rather than showing an empty list. */
export async function channelsFor(agent: string, door: "slack", sessionToken: string, actor: string): Promise<ChannelRow[] | null> {
  try {
    const raw = await keeper<{ rooms?: unknown }>("outside.room.list", { sessionToken, name: agent }, actor);
    return z.array(roomSchema).parse(raw.rooms).filter(r => r.door === door).map(r => ({
      agent, room: r.room_id, name: r.display_name ?? null, lastUsed: new Date(r.last_seen_at).toISOString(), othersMayAsk: r.others_may_ask, openInSlack: openInSlackUrl(r.room_id),
    }));
  } catch { return null; }
}
