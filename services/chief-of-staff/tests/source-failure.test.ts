import { afterEach, describe, expect, it, vi } from "vitest";

import { GoogleConfigError } from "@lares/agent-kit/google-auth";
import type { ThreadMessage } from "../lib/google.js";
import { GoogleUnenrolledError } from "../lib/google-orgs.js";
import { sourceGapLine } from "../lib/calendar-fanout.js";
import { SlackApiError, SlackNotConfiguredError } from "../lib/slack-source.js";
import { gatherOpenObligations, type GatherObligationsDeps } from "../lib/obligation-pipeline.js";
import {
  classifySourceFailure,
  logSourceFailure,
  slackGapLine,
  SOURCE_FAILURE_PHRASE,
} from "../lib/source-failure.js";
import { TimeoutError, withTimeout } from "../lib/timeout.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const NOW = new Date("2026-08-12T20:00:00Z");

function message(): ThreadMessage {
  return {
    id: "m-1",
    threadId: "t-1",
    from: "Per Hansen <per@partner.example>",
    to: ["Test Owner <owner@owner.example>"],
    subject: "Re: pilot terms",
    bodyText: "body",
    sentAt: "2026-08-01T09:00:00Z",
    messageId: "<m1@partner.example>",
    references: "",
    isCalendarNotice: false,
    headers: {},
  };
}

describe("classifySourceFailure", () => {
  it("mail times out: a labelled timeout is 'took too long'", () => {
    const e = new TimeoutError("morning-brief: obligations", 43_000);
    expect(classifySourceFailure(e)).toBe("timeout");
    expect(sourceGapLine("Email", e)).toBe("Email could not be read this time: it took too long");
  });

  it("a refused Google sign-in is 'sign-in', however it is worded", () => {
    expect(classifySourceFailure(Object.assign(new Error("Request failed"), { status: 401 }))).toBe("sign-in");
    expect(classifySourceFailure(new Error("invalid_grant: Token has been expired or revoked."))).toBe("sign-in");
    const wrapped = new Error("gmail threads.list failed", { cause: new Error("invalid_grant") });
    expect(classifySourceFailure(wrapped)).toBe("sign-in");
    expect(sourceGapLine("Email", wrapped)).toBe(
      "Email could not be read this time: the sign-in was refused or has expired",
    );
    expect(classifySourceFailure(new SlackApiError("token_revoked", "conversations.list"))).toBe("sign-in");
  });

  it("not set up, service error and other", () => {
    expect(classifySourceFailure(new GoogleConfigError("x"))).toBe("not-set-up");
    expect(classifySourceFailure(new GoogleUnenrolledError("owner"))).toBe("not-set-up");
    expect(classifySourceFailure(new SlackNotConfiguredError())).toBe("not-set-up");
    expect(sourceGapLine("Email", new GoogleUnenrolledError("owner"))).toBe("Email not connected");
    expect(classifySourceFailure(Object.assign(new Error("boom"), { status: 503 }))).toBe("service-error");
    expect(classifySourceFailure(new SlackApiError("internal_error", "users.info"))).toBe("service-error");
    expect(classifySourceFailure(new Error("something odd"))).toBe("other");
    expect(sourceGapLine("Email", new Error("something odd"))).toBe("Email could not be read this time");
  });

  it("a Google 403 is a refused sign-in only when it says the sign-in lacks access", () => {
    const refused = (message: string) => Object.assign(new Error(message), { status: 403 });
    expect(classifySourceFailure(refused("Request had insufficient authentication scopes."))).toBe("sign-in");
    expect(classifySourceFailure(refused("User-rate limit exceeded."))).toBe("service-error");
    expect(classifySourceFailure(refused("Gmail API has not been used in project 1 before or it is disabled."))).toBe("service-error");
  });

  it("raw error text never appears in the wording", () => {
    const e = Object.assign(new Error("secret-token-abc123 rejected"), { status: 401 });
    expect(sourceGapLine("Email", e)).not.toContain("abc123");
    expect(slackGapLine(classifySourceFailure(e))).not.toContain("abc123");
    for (const phrase of Object.values(SOURCE_FAILURE_PHRASE)) expect(phrase).not.toMatch(/\d{3}/);
  });
});

describe("logSourceFailure", () => {
  it("names the source, the reason and the full error detail", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const e = new Error("fetch failed", { cause: new Error("connect ECONNREFUSED") });
    logSourceFailure("morning-brief", "Email", classifySourceFailure(e), e);
    const text = String(spy.mock.calls[0]![0]);
    expect(text).toContain("source=Email reason=service-error");
    expect(text).toContain("caused by: Error: connect ECONNREFUSED");
  });
});

describe("the follow-up check overruns with mail already read", () => {
  it("onSelected hands over the mail before the check starts, so the outer clock cannot lose it", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let readSoFar: (() => readonly unknown[]) | null = null;
    const deps: GatherObligationsDeps = {
      myAddresses: async () => ["owner@owner.example"],
      gmail: { searchThreadIds: async () => ["t-1"], readThread: async () => [message()] },
      dismissed: async () => new Set(),
      upsertSeen: async () => {},
      // The follow-up check never answers.
      resolve: () => new Promise(() => {}),
      onSelected: (current) => { readSoFar = current; },
    };

    const err = await withTimeout(gatherOpenObligations(deps, NOW), 50, "morning-brief: obligations").catch((e) => e);

    expect(classifySourceFailure(err)).toBe("timeout");
    expect(readSoFar!()).toHaveLength(1);
  });

  it("what the check had already found handled stays off the list when the outer clock fires", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    let readSoFar: (() => readonly { threadId: string }[]) | null = null;
    const deps: GatherObligationsDeps = {
      myAddresses: async () => ["owner@owner.example"],
      gmail: { searchThreadIds: async () => ["t-1", "t-2"], readThread: async (id) => [{ ...message(), threadId: id }] },
      dismissed: async () => new Set(),
      upsertSeen: async () => {},
      // One thread was answered elsewhere; the lookup for the other never returns.
      resolve: async (o) =>
        o.threadId === "t-1"
          ? { resolution: { via: "calendar", evidence: "met them", at: NOW }, unreadable: [] }
          : new Promise<never>(() => {}),
      onSelected: (current) => { readSoFar = current; },
    };

    await withTimeout(gatherOpenObligations(deps, NOW), 50, "morning-brief: obligations").catch(() => {});

    expect(readSoFar!().map((o) => o.threadId)).toEqual(["t-2"]);
  });

  it("a Slack failure inside the gather is logged as Slack, and the mail is returned", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const deps: GatherObligationsDeps = {
      myAddresses: async () => ["owner@owner.example"],
      gmail: { searchThreadIds: async () => ["t-1"], readThread: async () => [message()] },
      dismissed: async () => new Set(),
      upsertSeen: async () => {},
      slack: async () => { throw new TimeoutError("morning-brief: slack scan", 20_000); },
    };
    const out = await gatherOpenObligations(deps, NOW);
    expect(out).toHaveLength(1);
    expect(spy.mock.calls.map((c) => String(c[0])).join("\n")).toContain("source=Slack reason=timeout");
  });
});
