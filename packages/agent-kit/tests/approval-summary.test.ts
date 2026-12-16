import { describe, it, expect, afterEach, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  summarizeApproval,
  coversApproval,
  detailsForApproval,
  mrkdwnToPlain,
  plainDetailsForApproval,
  registerApprovalSummary,
  cardTitle,
  withCardTitle,
  DETAILS_MAX_LENGTH,
  DETAILS_VALUES_SHORTENED,
  SUMMARY_SHORTENED,
  shortenedNotice,
  approvalCardShape,
  CARD_TITLE_SHOWN_MAX,
} from "../src/approval-summary.js";
import { inboxNotePath } from "../src/note-paths.js";

describe("summarizeApproval — what owner-1 reads before authorising a write", () => {
  it("calls the shared-notes proposal card by that name, not the old product name", () => {
    expect(summarizeApproval("atlas_resolve_proposal", { decision: "approve", id: "p-42" }))
      .toBe("Shared notes proposal — APPROVE (p-42)");
  });

  it("names the recipient and subject on a send, the two fields that decide safety", () => {
    expect(summarizeApproval("gmail_send", { to: ["tor@ledgerly.example"], subject: "Re: outside-service" }))
      .toBe('Send email to tor@ledgerly.example — "Re: outside-service"');
  });

  // Changing who an existing draft goes to. Every address named, never counted —
  // the card is the moment to see exactly who is added to or dropped from a real email.
  it("names every address a recipients change adds or removes", () => {
    expect(summarizeApproval("gmail_draft_recipients", { draftId: "d1", add: ["Mats <mats@example.com>"], remove: ["una@example.com"] }))
      .toBe("Change the draft's recipients — add Mats <mats@example.com>; remove una@example.com");
    expect(summarizeApproval("gmail_draft_recipients", { threadId: "t1", add: ["a@x.no", "b@x.no"] }))
      .toBe("Change the draft's recipients — add a@x.no, b@x.no");
    expect(summarizeApproval("gmail_draft_recipients", { draftId: "d1" })).toBe("Change the draft's recipients");
  });

  it("names every recipient, so the title is not marked shortened", () => {
    expect(summarizeApproval("gmail_send", { to: ["a@example.com", "b@example.com", "c@example.com"], subject: "Hi" }))
      .toBe('Send email to a@example.com, b@example.com, c@example.com — "Hi"');
    // One recipient and a short subject: nothing left out, nothing said.
    expect(summarizeApproval("gmail_send", { to: ["a@example.com"], subject: "Hi" })).toBe('Send email to a@example.com — "Hi"');
  });

  it("a field cut to fit says the title is shortened", () => {
    const summary = summarizeApproval("approve_thing_nobody_summarised", { a: "m".repeat(200) })!;
    expect(summary.endsWith(SUMMARY_SHORTENED)).toBe(true);
  });

  it("a reminder's cut message is not marked shortened, because its details show it whole", () => {
    const summary = summarizeApproval("remind_set", { message: "m".repeat(200) })!;
    expect(summary).toContain("…");
    expect(summary).not.toContain("shortened");
    expect(approvalCardShape("remind_set", { message: "m".repeat(200) }).body[0]!.text).toContain("m".repeat(200));
  });

  it("the generic title says when it left fields out: past the third, or a list it cannot show", () => {
    expect(summarizeApproval("brand_new_tool", { a: "1", b: "2", c: "3" })).toBe("brand_new_tool — a: 1, b: 2, c: 3");
    expect(summarizeApproval("brand_new_tool", { a: "1", b: "2", c: "3", d: "4" })).toBe(`brand_new_tool — a: 1, b: 2, c: 3${SUMMARY_SHORTENED}`);
    expect(summarizeApproval("brand_new_tool", { a: "1", list: ["x", "y"] })).toBe(`brand_new_tool — a: 1${SUMMARY_SHORTENED}`);
    expect(summarizeApproval("brand_new_tool", { a: "y".repeat(60) })!.endsWith(SUMMARY_SHORTENED)).toBe(true);
    expect(summarizeApproval("brand_new_tool", { nested: { x: 1 } })).toBe(`Approve tool call: brand_new_tool${SUMMARY_SHORTENED}`);
  });

  it("one card's cut never marks the next card", () => {
    summarizeApproval("remind_set", { message: "m".repeat(200) });
    expect(summarizeApproval("remind_cancel", { id: "r1" })).toBe("Cancel reminder r1");
  });

  it("shouts on destructive actions — a delete must not read like an update", () => {
    expect(summarizeApproval("agent-kit__vault_drop", { path: "inbox/note.md" })).toBe("DELETE private note inbox/note.md");
    expect(summarizeApproval("calendar_delete_event", { eventId: "evt_123" })).toBe("Calendar: DELETE event evt_123");
    expect(summarizeApproval("crm_do_not_contact", { recordId: "r1", reason: "unsubscribed" }))
      .toBe('CRM: mark DO-NOT-CONTACT — "unsubscribed"');
  });

  // The delete-event card names the reason a stale booking is being removed, and which
  // calendar/account it lives on, so the owner sees WHY and WHERE before approving.
  // The card for a bare `eventId` is the "byte-identical without a reason" case.
  describe("calendar_delete_event names the reason", () => {
    it("shows the reason, verbatim, with the honesty marker", () => {
      const reason = 'Cancellation mail from Hotel A: "Your reservation has been cancelled".';
      expect(summarizeApproval("calendar_delete_event", { eventId: "e1", reason })).toBe(
        `Calendar: DELETE event e1 — reason given by the agent: "${reason}"`,
      );
    });

    it("a card with no reason is byte-identical to today's", () => {
      expect(summarizeApproval("calendar_delete_event", { eventId: "e1" })).toBe("Calendar: DELETE event e1");
      expect(summarizeApproval("calendar_delete_event", { eventId: "e1", notify: true }))
        .toBe("Calendar: DELETE event e1 (guests notified)");
    });

    it("a non-string reason is ignored", () => {
      expect(summarizeApproval("calendar_delete_event", { eventId: "e1", reason: 42 })).toBe("Calendar: DELETE event e1");
      expect(summarizeApproval("calendar_delete_event", { eventId: "e1", reason: { note: "x" } }))
        .toBe("Calendar: DELETE event e1");
      expect(summarizeApproval("calendar_delete_event", { eventId: "e1", reason: "" })).toBe("Calendar: DELETE event e1");
    });

    it("a 500-character reason is truncated to 160", () => {
      const long = "x".repeat(500);
      const result = summarizeApproval("calendar_delete_event", { eventId: "e1", reason: long });
      const clause = /reason given by the agent: "([^"]*)"/u.exec(result ?? "");
      expect(clause?.[1]).toHaveLength(160);
      expect(clause?.[1]?.endsWith("…")).toBe(true);
    });

    it("names which account/calendar the event lives on, additively", () => {
      expect(summarizeApproval("calendar_delete_event", { eventId: "e1", account: "second@example.invalid", calendarId: "vdn" }))
        .toBe("Calendar: DELETE event e1 on second@example.invalid (calendar vdn)");
    });
  });

  it("states side effects that reach other humans", () => {
    // `notify` is the difference between a private calendar edit and mail landing in
    // someone else's inbox. Dropping it for brevity would be the exact failure this
    // module exists to prevent.
    // Explicit offsets: a bare "2026-09-01T10:00" is parsed as HOST-local by JS, which would
    // make this suite pass or fail depending on the machine's timezone.
    expect(summarizeApproval("calendar_create_event", { summary: "Intro", start: "2026-09-01T10:00:00+02:00", attendees: ["a@example.com"], notify: true }))
      .toBe('Calendar: create "Intro" at Tuesday 2026-09-01 10:00 (Europe/Berlin) with a@example.com (guests notified)');
    expect(summarizeApproval("calendar_create_event", { summary: "Solo block", start: "2026-09-01T10:00:00+02:00" }))
      .toBe('Calendar: create "Solo block" at Tuesday 2026-09-01 10:00 (Europe/Berlin)');
  });

  it("shows the new start time on a move, and nothing extra when the time is not changing", () => {
    expect(summarizeApproval("calendar_update_event", { eventId: "evt1", summary: "Intro", start: "2026-09-01T10:00:00+02:00" }))
      .toBe('Calendar: update "Intro" to Tuesday 2026-09-01 10:00 (Europe/Berlin)');
    expect(summarizeApproval("calendar_update_event", { eventId: "evt1", start: "2026-09-01T10:00:00+02:00", notify: true }))
      .toBe("Calendar: update event evt1 to Tuesday 2026-09-01 10:00 (Europe/Berlin) (guests notified)");
    expect(summarizeApproval("calendar_update_event", { eventId: "evt1", summary: "Intro" }))
      .toBe('Calendar: update "Intro"');
  });

  it("surfaces a recurrence — one ping and a standing one are different asks", () => {
    // "tomorrow 09:00" is not a parseable date — it falls through unchanged rather than
    // rendering "Invalid Date".
    expect(summarizeApproval("remind_set", { message: "file VAT", dueAt: "tomorrow 09:00", recurrence: "monthly", door: "telegram" }))
      .toBe('Set reminder "file VAT" for tomorrow 09:00 repeating monthly via Telegram');
  });

  it("renders the CRM writes distinctly, including the conditional one", () => {
    expect(summarizeApproval("crm_comm_state", { recordId: "r1", state: "EMAIL_SENT" }))
      .toBe("CRM: set comm-state to EMAIL_SENT");
    expect(summarizeApproval("crm_comm_state", { recordId: "r1", state: "REPLIED", expectedPrevious: "EMAIL_SENT" }))
      .toBe("CRM: set comm-state to REPLIED (only if currently EMAIL_SENT)");
    expect(summarizeApproval("notion_resolve_proposal", { id: "p_1", decision: "approve" }))
      .toBe("Notion proposal — APPROVE (p_1)");
  });

  describe(" — creative's two gated tools", () => {
    it("names the title AND the derived path on a Shared notes write", () => {
      // The tool takes a TITLE and derives the path. The card shows both: the
      // title is what the owner recognises, the path is what says whether an existing _inbox note
      // is about to be replaced.
      expect(summarizeApproval("vault_write", { title: "example-co positioning", body: "…" }))
        .toBe('Write note to Shared notes "example-co positioning" → _inbox/example-co-positioning.md');
    });

    it("derives that path with the SAME function the tool writes with", () => {
      // Not a re-implementation: `approval-summary.ts` imports `inboxNotePath`. Asserted
      // against the shared function rather than against a hand-typed literal, because the
      // failure this guards is a card naming one file while the tool writes another.
      const title = "example-co — launch angles!";
      expect(summarizeApproval("vault_write", { title })).toBe(
        `Write note to Shared notes ${'"'}${title}${'"'} → ${inboxNotePath(title)}`,
      );
    });

    it("still names a path for a title that looks like a traversal attempt", () => {
      // The card must not print `../../etc/passwd` and imply that is where the write lands.
      // It shows the real destination, which is inside _inbox and always was.
      expect(summarizeApproval("vault_write", { title: "../../etc/passwd", body: "…" }))
        .toBe('Write note to Shared notes "../../etc/passwd" → _inbox/etc-passwd.md');
    });

    it("shows the brief on a studio run — the field that decides whether ten model calls are wanted", () => {
      expect(summarizeApproval("studio_ideate", { brief: "launch angles for example-co" }))
        .toBe('Run the studio on "launch angles for example-co"');
    });

    it("truncates a long brief rather than flooding the card", () => {
      const summary = summarizeApproval("studio_ideate", { brief: "why ".repeat(80) })!;
      expect(summary.length).toBeLessThan(100 + SUMMARY_SHORTENED.length);
      expect(summary).toContain("…");
      expect(summary.endsWith(SUMMARY_SHORTENED)).toBe(true);
    });

    it("truncates BOTH halves of a Shared notes write, so a long title cannot flood the card", () => {
      // The path is derived FROM the title, so an untruncated path would smuggle the same long
      // string back onto the card a second time.
      const summary = summarizeApproval("vault_write", { title: "positioning ".repeat(20) })!;
      expect(summary.length).toBeLessThan(200);
      expect(summary.match(/…/gu)?.length).toBe(2);
    });

    it("falls through instead of rendering a bare label when the key field is missing", () => {
      // input is model-supplied and schema-validated only AFTER approval (invariant 1), so at
      // render time `path`/`brief` may be missing, null, or the wrong type.
      //
      // The assertion that matters is what these do NOT say. Written as a plain `line(...)`
      // call — the shape most formatters above use — a missing title renders the literal
      // "Write note to Shared notes": a card that looks finished, invites a tap, and states nothing
      // about what is being written. Falling through to generic() is the honest answer.
      expect(summarizeApproval("vault_write", {})).toBe("Approve tool call: vault_write");
      expect(summarizeApproval("vault_write", { body: "no title at all" }))
        .toBe("vault_write — body: no title at all");
      expect(summarizeApproval("studio_ideate", { brief: null })).toBe("Approve tool call: studio_ideate");
      // A non-string scalar is still informative, so `str()` keeps it rather than dropping it.
      expect(summarizeApproval("studio_ideate", { brief: 42 })).toBe('Run the studio on "42"');
    });
  });

  it("truncates a long field instead of flooding the card", () => {
    const summary = summarizeApproval("agent-kit__vault_write", { title: "x".repeat(200) })!;
    expect(summary.length).toBeLessThan(100 + SUMMARY_SHORTENED.length);
    expect(summary).toContain("…");
    expect(summary.endsWith(SUMMARY_SHORTENED)).toBe(true);
  });

  describe(" — renamed tools must resolve under their new agent-kit__ names", () => {
    // The failure mode exists to catch: a rename that misses this map does NOT
    // throw — it silently degrades to generic()'s "toolName — field: value" instead of the
    // hand-written line. Every Brain write formatter must be keyed on the MOUNTED name, and
    // the OLD bare name must no longer resolve to it.
    it("agent-kit__vault_write renders the specific title, not the generic fallback", () => {
      const summary = summarizeApproval("agent-kit__vault_write", { title: "Q3 positioning notes" });
      expect(summary).toBe('Write private note "Q3 positioning notes"');
      expect(summary).not.toContain("title:"); // generic()'s shape, must not appear
    });

    it("agent-kit__vault_file and agent-kit__vault_drop also resolve to their specific titles", () => {
      expect(summarizeApproval("agent-kit__vault_file", { path: "_inbox/x.md", destination: "writing-seeds" }))
        .toBe("Move private note _inbox/x.md → writing-seeds");
      expect(summarizeApproval("agent-kit__vault_drop", { path: "_inbox/x.md" })).toBe("DELETE private note _inbox/x.md");
    });

    it("the bare name of a mounted tool has no formatter — it falls through to generic()", () => {
      // Guards against exactly the silent-fallback failure this test block exists to catch:
      // if a future edit re-adds a "vault_file" (bare) key alongside the mounted one, this
      // starts failing loudly instead of the degradation staying invisible.
      //
      // `vault_file`, not `vault_write`: the bare `vault_write` IS a real tool of
      // its own (the creative role's shared-area write) with its own formatter, so it is no
      // longer an example of a name that must fall through.
      expect(summarizeApproval("vault_file", { path: "_inbox/x.md", destination: "writing-seeds" }))
        .toBe("vault_file — path: _inbox/x.md, destination: writing-seeds");
    });
  });

  describe("it must never throw, and never render an empty card", () => {
    // input is model-supplied and is schema-validated only AFTER approval, so at render
    // time any field may be missing, null, or the wrong type.
    it("falls back for an unknown tool by showing its fields", () => {
      expect(summarizeApproval("some_new_tool", { alpha: "one", beta: 2 })).toBe("some_new_tool — alpha: one, beta: 2");
    });

    it("returns eve's own wording when there is nothing useful to say", () => {
      expect(summarizeApproval("some_new_tool", {})).toBe("Approve tool call: some_new_tool");
    });

    it("survives wrong-typed, null and missing input without throwing", () => {
      expect(() => summarizeApproval("gmail_send", null)).not.toThrow();
      expect(() => summarizeApproval("gmail_send", "not an object")).not.toThrow();
      expect(() => summarizeApproval("gmail_send", { to: 42, subject: null })).not.toThrow();
      expect(() => summarizeApproval("agent-kit__vault_drop", undefined)).not.toThrow();
      expect(summarizeApproval(undefined, {})).toBeUndefined();
    });

    it("drops absent clauses rather than rendering empty quotes", () => {
      expect(summarizeApproval("gmail_send", { to: ["a@example.com"] })).toBe("Send email to a@example.com");
    });
  });
});

describe("dates on a card are for a human, not a machine", () => {
  // Seen live: the card read `Set reminder "Test klokka" for
  // 2026-08-19T09:00:00+02:00 via slack`. The DATE was correct — but an ISO timecode is
  // exactly the raw-JSON illegibility this whole feature exists to remove, and the owner read
  // it as a date bug. The agent's own confirmation line right below it already said
  // "onsdag 2026-08-19 kl 09:00 (Europe/Berlin)". The card must not be the least readable
  // thing in the thread.
  it("renders a reminder's dueAt as a weekday and time, not an ISO string", () => {
    const summary = summarizeApproval("remind_set", {
      message: "Test klokka", dueAt: "2026-08-19T09:00:00+02:00", door: "slack",
    });
    expect(summary).toBe('Set reminder "Test klokka" for Wednesday 2026-08-19 09:00 (Europe/Berlin) via Slack');
    expect(summary).not.toContain("T09:00:00");
  });

  it("renders calendar start times the same way", () => {
    expect(summarizeApproval("calendar_create_event", { summary: "Intro", start: "2026-09-01T10:00:00+02:00" }))
      .toBe('Calendar: create "Intro" at Tuesday 2026-09-01 10:00 (Europe/Berlin)');
  });

  it("converts a non-Berlin offset into Berlin, since that is the clock owner-1 reads", () => {
    // 08:00 UTC is 10:00 in Berlin (CEST). Showing "08:00" would be true and useless.
    expect(summarizeApproval("remind_set", { message: "x", dueAt: "2026-09-01T08:00:00Z" }))
      .toContain("Tuesday 2026-09-01 10:00 (Europe/Berlin)");
  });

  it("falls back to the raw value when it is not a date — never renders 'Invalid Date'", () => {
    const summary = summarizeApproval("remind_set", { message: "x", dueAt: "sometime next week" });
    expect(summary).toContain("sometime next week");
    expect(summary).not.toMatch(/Invalid/i);
  });

  // final review. The card's clock is a PARAMETER: on a trip abroad the turn's own clock
  // block names the foreign zone, and a card still saying Europe/Berlin describes the same instant on a second
  // clock inside one exchange. the chief-of-staff service passes `ownerTzSync()`; the default stays the home clock.
  it("renders on the OWNER's clock when one is passed, naming that zone", () => {
    expect(summarizeApproval("remind_set", { message: "x", dueAt: "2026-09-01T08:00:00Z" }, "America/New_York"))
      .toContain("Tuesday 2026-09-01 04:00 (America/New_York)");
    expect(summarizeApproval("calendar_create_event", { summary: "Intro", start: "2026-09-01T10:00:00+02:00" }, "America/New_York"))
      .toBe('Calendar: create "Intro" at Tuesday 2026-09-01 04:00 (America/New_York)');
    expect(summarizeApproval("meeting_followup_send", {
      meetingTitle: "example-meeting", meetingWhen: "2026-09-01T10:00:00+02:00", to: ["a@x.no"],
    }, "America/New_York")).toContain("Tuesday 2026-09-01 04:00 (America/New_York)");
  });

  it("falls back to the home clock when no zone is passed", () => {
    expect(summarizeApproval("remind_set", { message: "x", dueAt: "2026-09-01T08:00:00Z" }))
      .toContain("(Europe/Berlin)");
  });
});

describe("registerApprovalSummary — the owner clock reaches the global eve reads", () => {
  const saved = {
    summary: globalThis.__eveApprovalSummary,
    covers: globalThis.__eveApprovalCovers,
    details: globalThis.__eveApprovalDetails,
  };
  afterEach(() => {
    globalThis.__eveApprovalSummary = saved.summary;
    globalThis.__eveApprovalCovers = saved.covers;
    globalThis.__eveApprovalDetails = saved.details;
  });

  it("calls the injected tz reader on every card, so a trip that starts mid-session is picked up", () => {
    let zone = "Europe/Berlin";
    registerApprovalSummary({ tz: () => zone });
    const card = () => globalThis.__eveApprovalSummary!("remind_set", { message: "x", dueAt: "2026-09-01T08:00:00Z" });
    expect(card()).toContain("(Europe/Berlin)");
    zone = "America/New_York";
    expect(card()).toContain("Tuesday 2026-09-01 04:00 (America/New_York)");
  });

  it("a THROWING or blank tz reader still renders a card, on the home clock", () => {
    // Invariant 1: a cosmetic title is never worth risking the approval gate it sits on. A clock that
    // cannot be resolved must degrade one step, not take the card down.
    registerApprovalSummary({ tz: () => { throw new Error("no pool"); } });
    expect(globalThis.__eveApprovalSummary!("remind_set", { message: "x", dueAt: "2026-09-01T08:00:00Z" }))
      .toContain("(Europe/Berlin)");
    registerApprovalSummary({ tz: () => "  " });
    expect(globalThis.__eveApprovalSummary!("remind_set", { message: "x", dueAt: "2026-09-01T08:00:00Z" }))
      .toContain("(Europe/Berlin)");
  });

  it("registers with no options at all — every other agent in the fleet keeps its cards", () => {
    registerApprovalSummary();
    expect(globalThis.__eveApprovalSummary!("gmail_send", { to: ["a@example.com"] })).toBe("Send email to a@example.com");
    expect(globalThis.__eveApprovalCovers!("gmail_send")).toBe(true);
  });
});

describe("the card names everyone it is about to reach", () => {
  it("lists all four addresses of a send, never one and a count", () => {
    const out = detailsForApproval("gmail_send", {
      to: ["a@x.example", "b@x.example", "c@x.example", "d@x.example"],
      subject: "Q3",
      bodyText: "Here it is.",
    });
    expect(out).toContain("*To:* a@x.example, b@x.example, c@x.example, d@x.example");
  });

  it("names the guests of a calendar invitation, and says they are invited either way", () => {
    const out = detailsForApproval("calendar_create_event", {
      summary: "Board",
      start: "2026-09-21T09:00:00+02:00",
      attendees: ["a@x.example", "b@x.example"],
      notify: false,
    });
    expect(out).toContain("*Guests:* a@x.example, b@x.example");
    expect(out).toContain("see it on their own calendars");
  });

  it("says how much it had to leave out, instead of ending on a bare ellipsis", () => {
    const out = detailsForApproval("gmail_send", {
      to: ["a@x.example"],
      subject: "Long",
      bodyText: "x".repeat(5000),
    });
    expect(out!.length).toBeLessThanOrEqual(DETAILS_MAX_LENGTH);
    expect(out!.endsWith(shortenedNotice(0).slice(-1))).toBe(true);
    expect(out).toMatch(/shortened — \d+ characters are not shown\.$/);
  });
});

describe("coversApproval", () => {
  it("is true only for a tool with a dedicated formatter — never for the generic fallback", () => {
    expect(coversApproval("gmail_send")).toBe(true);
    expect(coversApproval("calendar_delete_event")).toBe(true);
    expect(coversApproval("some_tool_nobody_summarised")).toBe(false);
    // Prototype keys are not formatters, and a non-string name is never covered.
    expect(coversApproval("toString")).toBe(false);
    expect(coversApproval(undefined)).toBe(false);
  });
});

// every gated write must be COVERED (a dedicated formatter under its MOUNTED name),
// because coverage is what lets the eve patch drop the raw-JSON block from the card. The vault
// writes are extension tools and mount under `agent-kit__`; the bare names must stay uncovered
// so a rename that misses the map degrades loudly, not invisibly (the block above).
describe("coversApproval across coordinator's gated writes", () => {
  it("covers every gated write under the name eve mounts it as", () => {
    for (const tool of [
      "agent-kit__vault_write",
      "agent-kit__vault_file",
      "agent-kit__vault_drop",
      "vault_write",
      "atlas_resolve_proposal",
      "crm_note",
      "crm_comm_state",
      "crm_do_not_contact",
      "remind_set",
      "remind_cancel",
      "gmail_draft",
      "gmail_send",
      "calendar_create_event",
      "calendar_update_event",
      "calendar_delete_event",
      "notion_resolve_proposal",
      "echo_note",
      "meeting_followup_auto",
      "meeting_followup_send",
      "gmail_draft_recipients",
      "deadline_mint_statutory",
      "deadline_done",
      "deadline_dismiss",
    ])
      expect(coversApproval(tool), tool).toBe(true);
  });

  it("does not cover the bare names of mounted tools", () => {
    // `vault_file`, not `vault_write` — see the note on the generic-fallback case above.
    expect(coversApproval("vault_file")).toBe(false);
    expect(coversApproval("vault_drop")).toBe(false);
  });
});

// A meeting follow-up card must show more than the meeting and two recipients. The raw
// "Tool input" JSON is not shown on a card with a dedicated title — and for a mail send that
// JSON was the only place the subject and body ever appeared.
// The draft is the thing being authorised; it belongs under the card, from the same registry
// that produces the title, so the two cannot drift on which tools count as mail.
describe("detailsForApproval — the draft itself, rendered under a mail card", () => {
  const input = { to: ["a@example.com"], subject: "Oppsummering", bodyText: "Hei alle,\n\nTakk for oppmøtet." };

  it("renders subject and body for the three tools that send or draft mail", () => {
    for (const tool of ["gmail_send", "gmail_draft", "meeting_followup_send"]) {
      expect(detailsForApproval(tool, input), tool).toBe(
        "*To:* a@example.com\n\n*Subject:* Oppsummering\n\nHei alle,\n\nTakk for oppmøtet.",
      );
    }
  });

  it("lists every [confirm: …] marker as 'Needs your answer', above the body, on all three mail tools", () => {
    const withMarker = { ...input, bodyText: "Hei,\n\nLevering: [confirm: new delivery date]. Pris: [confirm: price for the extra segment]." };
    for (const tool of ["gmail_send", "gmail_draft", "meeting_followup_send"]) {
      const d = detailsForApproval(tool, withMarker) ?? "";
      expect(d, tool).toContain("*Needs your answer:* new delivery date; price for the extra segment");
      expect(d.indexOf("Needs your answer"), tool).toBeLessThan(d.indexOf("Hei,"));
    }
  });

  it("adds no such line when the draft has no marker", () => {
    expect(detailsForApproval("gmail_draft", input)).not.toContain("Needs your answer");
  });

  it("is undefined for a tool whose arguments are not a message —'s card-only shape stays theirs", () => {
    expect(detailsForApproval("read_url", { url: "https://example.com" })).toBeUndefined();
    expect(detailsForApproval("forget", { id: 3 })).toBeUndefined();
  });

  it("is undefined when neither subject nor body resolved, rather than an empty block", () => {
    expect(detailsForApproval("gmail_send", { to: ["a@example.com"] })).toBeUndefined();
    expect(detailsForApproval("gmail_send", { subject: "   ", bodyText: "" })).toBeUndefined();
  });

  it("escapes Slack mrkdwn control characters, so an address in angle brackets is shown, not eaten", () => {
    expect(detailsForApproval("gmail_send", { subject: "A & B", bodyText: "cc <mats@example.com>" }))
      .toBe("*Subject:* A &amp; B\n\ncc &lt;mats@example.com&gt;");
  });

  it("bounds the block so it fits a Slack section, ending on the shortened notice", () => {
    const out = detailsForApproval("gmail_send", { subject: "S", bodyText: "x".repeat(5000) });
    expect(out).toBeDefined();
    expect(out!.length).toBeLessThanOrEqual(DETAILS_MAX_LENGTH);
    expect(out).toMatch(/shortened — \d+ characters are not shown\.$/);
  });

  it("never throws on model-supplied garbage — it renders the approval gate itself", () => {
    expect(() => detailsForApproval("gmail_send", 42)).not.toThrow();
    expect(() => detailsForApproval(null, { bodyText: { nested: true } })).not.toThrow();
    expect(detailsForApproval("gmail_send", { subject: 7, bodyText: ["x"] })).toBe("*Subject:* 7");
  });

  it("registerApprovalSummary publishes it beside the title and covers hooks", () => {
    registerApprovalSummary();
    try {
      expect(globalThis.__eveApprovalDetails).toBeTypeOf("function");
      const probe = { to: "a@example.com", subject: "S", bodyText: "B" };
      expect(globalThis.__eveApprovalDetails!("gmail_send", probe)).toBe(plainDetailsForApproval("gmail_send", probe));
    } finally {
      delete globalThis.__eveApprovalSummary;
      delete globalThis.__eveApprovalCovers;
      delete globalThis.__eveApprovalDetails;
    }
  });
});

// ── the link card ────────────────────────────────────────────────────────────────────
//
// `read_url` asks whenever the turn has already read somebody else's words, and the ONE thing
// that card has to do is let the owner see the address that is about to be fetched. Every case
// below is an address that reads as one thing and resolves as another; each is a published
// phishing shape, not a hypothetical. The rule the cases share: the card never shortens the
// address, never shows only the host, and never renders a character the owner cannot see.
describe("the link card shows the whole address, character for character", () => {
  const card = (url: unknown) => summarizeApproval("read_url", { url });

  it("names the whole address, so a look-alike domain is visible", () => {
    expect(summarizeApproval("read_url", { url: "https://paypa1.example.com/invoice?id=9" }))
      .toBe("Open link https://paypa1.example.com/invoice?id=9");
  });

  // A shortened URL is a shortened decision: the exfiltration payload of a data-carrying link is
  // exactly the part a middle ellipsis would eat. Deliberately NOT `trunc()`ed at any length.
  it("never elides a long address, however long it is", () => {
    const long = `https://example.com/${"a".repeat(400)}?token=${"b".repeat(300)}`;
    const out = card(long)!;
    expect(out).toBe(`Open link ${long}`);
    expect(out).not.toContain("…");
  });

  // `https://good.example@evil.example/` fetches evil.example; everything before the "@" is a
  // username the server never sees. The whole string is shown AND the host that is really
  // resolved is named, because "read the address carefully" has never once worked.
  it("names the host a userinfo address really resolves to", () => {
    expect(card("https://good.example@evil.example/"))
      .toBe("Open link https://good.example@evil.example/ — the fetcher resolves this to evil.example");
  });

  // Cyrillic а (U+0430) in "pаypal". The owner sees latin "paypal"; the resolver sees punycode.
  it("names the punycode form of a mixed-script host, and says it is what gets resolved", () => {
    const spoof = "https://p\u0430ypal.example/reset";
    expect(card(spoof)).toBe(`Open link ${spoof} — the fetcher resolves this to xn--pypal-4ve.example`);
  });

  // A percent-encoded address reads as one thing and means another. The card shows what was
  // supplied (decoding it would be the lie) and then what it decodes to.
  it("says what a percent-encoded address actually reads as", () => {
    expect(card("https://example.com/%2E%2E%2Fadmin"))
      .toBe("Open link https://example.com/%2E%2E%2Fadmin — percent-encoded; it reads https://example.com/../admin");
  });

  // %E2%80%AE is RIGHT-TO-LEFT OVERRIDE: decoded and rendered raw it would reverse the text after
  // it on the card. The decoded reading is escaped too — never rendered.
  it("escapes an invisible character the decoding would otherwise smuggle onto the card", () => {
    const out = card("https://example.com/%E2%80%AEgnp.exe")!;
    expect(out).toContain("\\u202e");
    expect(out).not.toContain("\u202e");
  });

  // Whitespace and control characters in the address itself: shown escaped, never invisibly.
  it("shows whitespace and control characters as escapes, never as gaps", () => {
    const hostile = "https://example.com/a\u0000b c\u200b";
    const out = card(hostile)!;
    expect(out).toBe("Open link https://example.com/a\\u0000b\\u0020c\\u200b");
    expect(out).not.toContain("\u0000");
    expect(out).not.toContain("\u200b");
  });

  it("shows a leading or trailing space rather than trimming it away", () => {
    expect(card(" https://example.com/x ")).toBe("Open link \\u0020https://example.com/x\\u0020");
  });

  // `javascript:`, `data:`, `file:` and a bare string all parse (or fail) into something with no
  // host to fetch. The card says so instead of rendering a line that looks like an ordinary link.
  it("says so when the address is not a web address at all", () => {
    expect(card("javascript:alert(1)/not a url"))
      .toBe("Open link javascript:alert(1)/not\\u0020a\\u0020url — not a web address the fetcher will follow");
    expect(card("file:///etc/passwd"))
      .toBe("Open link file:///etc/passwd — not a web address the fetcher will follow");
    expect(card("not a url")).toBe("Open link not\\u0020a\\u0020url — not a web address the fetcher will follow");
  });

  it("a mere difference of case is not worth a clause", () => {
    expect(card("https://EXAMPLE.com/A")).toBe("Open link https://EXAMPLE.com/A");
  });

  it("falls through to the generic card when there is no address to show", () => {
    expect(summarizeApproval("read_url", {})).toBe("Approve tool call: read_url");
    expect(card("   ")).toBe("Approve tool call: read_url");
    expect(card(42)).toBe("read_url — url: 42");
  });

  it("never throws on model-supplied garbage", () => {
    expect(() => card({ nested: true })).not.toThrow();
    expect(() => card(null)).not.toThrow();
    expect(() => summarizeApproval("read_url", "not an object")).not.toThrow();
  });

  // Covered = the eve patch drops its own raw "Tool input" block from the card, because the line
  // above already carries the whole address.
  it("is covered, so the card is this line and not a JSON dump", () => {
    expect(coversApproval("read_url")).toBe(true);
  });
});

describe("details that cut a value say so, even when the whole fits", () => {
  it("a mail card whose recipient address had to be cut ends with the notice", () => {
    const long = `${"a".repeat(90)}@example.com`;
    const out = detailsForApproval("gmail_send", { to: [long], subject: "Hi", bodyText: "Short." })!;
    expect(out).toContain("…");
    expect(out.endsWith(DETAILS_VALUES_SHORTENED)).toBe(true);
  });

  it("a mail card with nothing cut carries no notice", () => {
    const out = detailsForApproval("gmail_send", { to: ["a@example.com"], subject: "Hi", bodyText: "Short." })!;
    expect(out).not.toContain("shortened");
  });
});

// A fresh install's mint card read "Mint 1 statutory deadlines" and put the raw field name
// `fiscalYear` in the wording. One deadline is singular and the year is spelled out.
describe("deadline_mint_statutory title", () => {
  const rule = (key: string, title: string, month: number) => ({
    key, title, month, day: 1, yearOffset: 0, recurrence: "yearly", consequence: "A late fee runs per day.", evidenceRule: "owner confirms",
  });
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "mint-card-"));
    writeFileSync(join(dir, "calendar.json"), JSON.stringify({ jurisdiction: "XX-CO", rules: [rule("a", "First", 3), rule("b", "Second", 4)] }));
    process.env["DEADLINE_CALENDAR_FILE"] = join(dir, "calendar.json");
  });
  afterAll(() => {
    delete process.env["DEADLINE_CALENDAR_FILE"];
    rmSync(dir, { recursive: true, force: true });
  });

  it("says deadline for one and deadlines for several, and names the fiscal year", () => {
    const input = { entity: "Example Co", fiscalYear: 2999 };
    expect(summarizeApproval("deadline_mint_statutory", { ...input, omit: ["b"] })).toBe('Mint 1 statutory deadline for "Example Co" (fiscal year 2999)');
    expect(summarizeApproval("deadline_mint_statutory", input)).toBe('Mint 2 statutory deadlines for "Example Co" (fiscal year 2999)');
  });
});

describe("cardTitle — eve 1.0's approval `prompt`, which must never throw into eve", () => {
  const saved = { details: globalThis.__eveApprovalDetails, covers: globalThis.__eveApprovalCovers, summary: globalThis.__eveApprovalSummary };
  afterEach(() => {
    globalThis.__eveApprovalDetails = saved.details;
    globalThis.__eveApprovalCovers = saved.covers;
    globalThis.__eveApprovalSummary = saved.summary;
  });
  const call = (toolName: unknown, input: unknown) => cardTitle({ toolName, input, callId: "c1" });
  const hostile = { get to(): never { throw new Error("getter"); }, toString(): never { throw new Error("string"); } };

  it("returns the dedicated summary for a tool that has one", () => {
    expect(call("gmail_send", { to: ["a@example.com"] })).toBe("Send email to a@example.com");
    expect(call("gmail_send", { to: ["a@example.com"] })).toBe(summarizeApproval("gmail_send", { to: ["a@example.com"] }));
  });

  it("gives an outside tool its outside-tool title and any other gated tool the generic one", () => {
    expect(call("some_new_tool", { a: "x" })).toBe("some_new_tool — a: x");
    expect(call("some_new_tool", {})).toBe("Approve tool call: some_new_tool");
  });

  it("returns undefined (eve's own title) when there is nothing to say", () => {
    expect(call(undefined, {})).toBeUndefined();
    expect(call(7, {})).toBeUndefined();
    expect(call("", {})).toBeUndefined();
    expect(cardTitle(undefined as never)).toBeUndefined();
    expect(cardTitle(null as never)).toBeUndefined();
  });

  it("never throws and only ever returns a string or undefined, for input that breaks the summariser", () => {
    for (const input of [hostile, { to: hostile }, { to: [hostile] }, null, undefined, 3, "x", [hostile], Object.create(null)]) {
      let out: unknown;
      expect(() => { out = call("gmail_send", input); }).not.toThrow();
      expect(out === undefined || typeof out === "string").toBe(true);
    }
    const throwing = new Proxy({}, { get() { throw new Error("proxy"); }, ownKeys() { throw new Error("keys"); } });
    expect(() => call("gmail_send", throwing)).not.toThrow();
    expect(() => call("some_new_tool", throwing)).not.toThrow();
  });

  it("uses the owner's clock that registerApprovalSummary installed, and the home clock if that reader throws", () => {
    registerApprovalSummary({ tz: () => "America/New_York" });
    expect(call("remind_set", { message: "x", dueAt: "2026-09-01T08:00:00Z" })).toContain("(America/New_York)");
    registerApprovalSummary({ tz: () => { throw new Error("no pool"); } });
    expect(call("remind_set", { message: "x", dueAt: "2026-09-01T08:00:00Z" })).toContain("(Europe/Berlin)");
  });

  it("keeps the globals the Slack and Telegram cards read", () => {
    registerApprovalSummary();
    expect(typeof globalThis.__eveApprovalDetails).toBe("function");
    expect(typeof globalThis.__eveApprovalCovers).toBe("function");
    expect(globalThis.__eveApprovalCovers!("gmail_send")).toBe(coversApproval("gmail_send"));
  });
});

describe("withCardTitle — a gated tool's approval is always the object form with a prompt", () => {
  const asObject = (v: unknown) => v as { request: unknown; response?: unknown; prompt: unknown };

  it("wraps a bare policy function (which eve would give its default title) into { request, prompt }", () => {
    const policy = () => "user-approval";
    const a = asObject(withCardTitle(policy));
    expect(a.request).toBe(policy);
    expect(a.prompt).toBe(cardTitle);
    expect(a.response).toBeUndefined();
  });

  it("keeps request and response of an object, adds the prompt, and keeps a prompt the tool already had", () => {
    const request = () => "user-approval";
    const response = () => ({ status: "allowed" });
    const a = asObject(withCardTitle({ request, response }));
    expect(a.request).toBe(request);
    expect(a.response).toBe(response);
    expect(a.prompt).toBe(cardTitle);
    const own = () => "mine";
    expect(asObject(withCardTitle({ request, prompt: own })).prompt).toBe(own);
  });

  it("an approval that is neither a function nor an object still asks (never silently no approval)", () => {
    for (const odd of [undefined, null, "x", 3]) {
      const a = asObject(withCardTitle(odd));
      expect(typeof a.request).toBe("function");
      expect((a.request as () => unknown)()).toBe("user-approval");
      expect(a.prompt).toBe(cardTitle);
    }
  });
});

describe("approvalCardShape — one card shape for every door", () => {
  const MAIL = { to: ["a@example.com", "b@example.com", "c@example.com"], subject: "Weekly notes", bodyText: "Hello,\n\n" + "word ".repeat(2_000) };

  it("holds the title and the exact change in full, and the short form Telegram reads", () => {
    const shape = approvalCardShape("gmail_send", MAIL);
    expect(shape.title).toBe('Send email to a@example.com, b@example.com, c@example.com — "Weekly notes"');
    // Every recipient, the subject and the whole body: nothing cut, nothing admitted as cut.
    expect(shape.body).toHaveLength(1);
    const text = shape.body[0]!.text;
    expect(text).toContain("*To:* a@example.com, b@example.com, c@example.com");
    expect(text).toContain("*Subject:* Weekly notes");
    expect(text.trimEnd().endsWith("word")).toBe(true);
    expect(text).not.toContain("shortened");
    expect(text.length).toBeGreaterThan(DETAILS_MAX_LENGTH);
    // The short form is what the Telegram card has always read: cut at the same length, with the notice.
    expect(shape.shortDetails).toBe(detailsForApproval("gmail_send", MAIL));
    expect(shape.shortDetails!.length).toBeLessThanOrEqual(DETAILS_MAX_LENGTH);
    expect(shape.shortDetails).toContain("— shortened —");
  });

  it("a long address is shown whole in the body, as it was typed", () => {
    const address = `${"a".repeat(90)}@example.com`;
    const shape = approvalCardShape("calendar_create_event", { summary: "Lunch", start: "2026-12-01T11:00:00Z", attendees: [address] });
    expect(shape.body.map((p) => p.text).join("\n")).toContain(address);
  });

  it("a reminder with a cut title shows its text whole in the details", () => {
    const message = "m".repeat(120);
    const input = { message, dueAt: "2026-09-01T08:00:00Z", door: "telegram" };
    const shape = approvalCardShape("remind_set", input);
    expect(shape.title).not.toContain("shortened");
    expect(shape.title).toContain("via Telegram");
    // The whole reminder text is under the card, so the title's cut needs no JSON copy.
    expect(shape.body.length).toBe(1);
    expect(shape.body[0]!.text).toContain(message);
  });

  it("a summarised tool whose title says everything still shows its details", () => {
    const shape = approvalCardShape("remind_set", { message: "file VAT", dueAt: "2026-09-01T08:00:00Z", door: "slack" });
    expect(shape.title).toContain("via Slack");
    expect(shape.body).toHaveLength(1);
    expect(shape.body[0]!.text).toContain("file VAT");
    expect(shape.shortDetails).toContain("file VAT");
  });

  it("a tool nobody summarised gets the whole request as JSON", () => {
    const input = { target: "x", n: 2 };
    expect(approvalCardShape("some_unknown_tool", input).body).toEqual([{ kind: "json", text: JSON.stringify(input, null, 2) }]);
    expect(approvalCardShape("some_unknown_tool", {}).body).toEqual([]);
  });

  it("a title longer than eve's Slack card shows is repeated whole in the body", () => {
    const shape = approvalCardShape("calendar_create_event", { summary: "s".repeat(100), start: "2026-12-01T11:00:00Z", attendees: ["a".repeat(100) + "@e.com", "b@e.com"], notify: true });
    expect(shape.title!.length).toBeGreaterThan(CARD_TITLE_SHOWN_MAX);
    expect(shape.body.some((p) => p.kind === "text" && p.text === shape.title)).toBe(true);
  });

  it("never throws, whatever it is given", () => {
    for (const input of [null, undefined, 3, "text", [], { a: 1n }, { get x(): never { throw new Error("no"); } }]) {
      expect(() => approvalCardShape("gmail_send", input)).not.toThrow();
      expect(() => approvalCardShape(42, input)).not.toThrow();
    }
  });

  it("leaves the cut flag clean for the next card", () => {
    approvalCardShape("gmail_send", MAIL);
    expect(summarizeApproval("gmail_send", { to: ["a@example.com"], subject: "Hi" })).toBe('Send email to a@example.com — "Hi"');
  });
});

describe("details for every gated write — the exact change under the card", () => {
  it("a private note shows its title, tags and whole text", () => {
    const body = "first line\nsecond & <third>";
    const out = detailsForApproval("agent-kit__vault_write", { area: "private", title: "Plan", body, tags: ["x", "y"] })!;
    expect(out).toContain("*Title:* Plan");
    expect(out).toContain("*Tags:* x, y");
    expect(out).toContain("first line\nsecond &amp; &lt;third&gt;");
  });

  it("a shared note also names the file it is saved as", () => {
    expect(detailsForApproval("vault_write", { title: "Brand voice", body: "text" })).toContain("_inbox/brand-voice.md");
  });

  it("a calendar change shows the description and the end time", () => {
    const out = detailsForApproval("calendar_update_event", { eventId: "e1", end: "2026-12-01T12:00:00Z", description: "Bring the contract" })!;
    expect(out).toContain("*Event:* e1");
    expect(out).toContain("*Ends:*");
    expect(out).toContain("Bring the contract");
  });

  it("a delete shows the whole reason", () => {
    const reason = "r".repeat(200);
    expect(detailsForApproval("calendar_delete_event", { eventId: "e1", reason })).toContain(reason);
  });

  it("a CRM note shows the whole text", () => {
    const out = detailsForApproval("crm_note", { target: "person-1", title: "Call", body: "Agreed to a pilot in March." })!;
    expect(out).toContain("Agreed to a pilot in March.");
    expect(out).toContain("person-1");
  });

  it("a track shows every step", () => {
    const out = detailsForApproval("track_create", { trackId: "t", name: "Hiring", purpose: "Fill roles", steps: ["Screen", "Interview"], closingSteps: ["Hired"] })!;
    expect(out).toContain("Screen, Interview");
    expect(out).toContain("Hired");
  });

  it("a very long note is cut with the cut admitted, and shown whole in the card body", () => {
    const body = "word ".repeat(1000) + "THE-END";
    expect(detailsForApproval("agent-kit__vault_write", { title: "T", body })).toContain("— shortened —");
    const shape = approvalCardShape("agent-kit__vault_write", { area: "private", title: "T", body });
    expect(shape.body.map((p) => p.text).join("\n")).toContain("THE-END");
  });
});

describe("plain details for a door that sends no formatting (Telegram)", () => {
  const mail = { to: "a@example.com", subject: "Smith & Sons", bodyText: "Total: 5 < 6 *really*" };

  it("drops the asterisks around a label at the start of a line and reads the entities back", () => {
    const plain = plainDetailsForApproval("gmail_send", mail)!;
    expect(plain).toContain("To: a@example.com");
    expect(plain).toContain("Subject: Smith & Sons");
    expect(plain).toContain("Total: 5 < 6 *really*");
    expect(plain).not.toMatch(/^\*[^*\n]+:\*/m);
  });

  it("leaves Slack's version untouched: labels stay bold, entities stay escaped", () => {
    const slack = detailsForApproval("gmail_send", mail)!;
    expect(slack).toContain("*To:* a@example.com");
    expect(slack).toContain("Smith &amp; Sons");
    expect(approvalCardShape("gmail_send", mail).body.map((b) => b.text).join("\n")).toContain("*Subject:* Smith &amp; Sons");
  });

  it("converts a label whose value starts on the next line, and ignores a lone asterisk", () => {
    expect(mrkdwnToPlain("*Note:*\nbody")).toBe("Note:\nbody");
    expect(mrkdwnToPlain("5 * 3 = 15")).toBe("5 * 3 = 15");
  });
});
