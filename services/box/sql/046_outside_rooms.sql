-- The rooms an agent was used in (a Slack channel, a group chat), one row per agent, door and room, so the owner
-- can decide per room whether other people may ask for outside tools there. Keeper writes "seen" when a room
-- turn opens, and the owner's switch only through a console action. "Others may ask" is on by default.
CREATE TABLE IF NOT EXISTS outside_rooms (
    agent text NOT NULL,
    door text NOT NULL,
    room_id text NOT NULL,
    display_name text,
    first_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    last_seen_at timestamp with time zone DEFAULT now() NOT NULL,
    others_may_ask boolean DEFAULT true NOT NULL,
    others_set_by text,
    others_set_at timestamp with time zone,
    PRIMARY KEY (agent, door, room_id),
    CONSTRAINT outside_rooms_door_check CHECK (door ~ '^[a-z][a-z0-9-]{0,31}$'),
    CONSTRAINT outside_rooms_room_check CHECK (char_length(room_id) BETWEEN 1 AND 256 AND room_id !~ '[[:space:],;[:cntrl:]]'),
    CONSTRAINT outside_rooms_name_check CHECK (display_name IS NULL OR char_length(display_name) <= 200)
);
