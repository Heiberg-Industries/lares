import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AddressInfo } from "node:net";

import crmLookup from "../catalogue/crm_lookup.js";
import { buildLookupQueries, buildStrictPersonQueries } from "../../../packages/crm/src/twenty/contacts.js";
import twentyGetPerson from "../catalogue/crm_get_person.js";
import crmCompanyForPerson from "../catalogue/crm_company_for_person.js";
import twentyNote from "../catalogue/crm_note.js";
import twentyCommState from "../catalogue/crm_comm_state.js";
import twentyDoNotContact from "../catalogue/crm_do_not_contact.js";
import { CrmUnavailableError as TwentyUnavailableError } from "@lares/crm";
import { UnauthorizedApproverError } from "@lares/agent-kit/approval-policy";

/**
 * The Twenty tools, against a REAL local HTTP server (matching twenty-client.test.ts's
 * `tests/twenty-client.test.ts` style), not a fetch stub: proves the actual REST calls each
 * tool makes (method, path, body), the not-found/unavailable split on the reads, and
 * — for the five write tools — that the approval gate refuses BEFORE any HTTP call happens.
 */

const OWNER_SLACK_ID = "U_EXAMPLE_OWNER";
const SOMEONE_ELSE = "U0BADBADBAD";
const TELEGRAM_OWNER = "123456789";

function slackAuth(userId: string) {
  // The shape eve's Slack channel builds (buildSlackAuthContext): authenticator
  // "slack-webhook", the user id under attributes.user_id — matches tests/gate.test.ts.
  return {
    attributes: { user_id: userId, channel_id: "D123", thread_ts: "1.0" },
    authenticator: "slack-webhook",
    principalId: `slack:T1:${userId}`,
    principalType: "user",
  };
}

function telegramAuth(userId: string) {
  // The shape eve's Telegram channel builds (defaultTelegramAuth): authenticator
  // "telegram-webhook", the user id under attributes.user_id as a NUMBER — matches
  // tests/approvals.test.ts's principalFromAuth case.
  return {
    attributes: { chat_id: 555, chat_type: "private", user_id: Number(userId) },
    authenticator: "telegram-webhook",
    principalId: `telegram:${userId}`,
    principalType: "user",
  };
}

function ctx(auth: unknown) {
  return { session: { id: "wrun_test", auth: { current: auth, initiator: auth } } } as never;
}

interface Recorded {
  method: string;
  url: string;
  body: unknown;
}

let server: Server | undefined;
let keyDir: string;
let requests: Recorded[];

const TRACK_METADATA = { data: { fields: [
  { name: "brand", objectMetadata: { nameSingular: "opportunity" }, options: [{ id: "b1", value: "project-a", label: "Project A", position: 0 }] },
  { name: "stage", objectMetadata: { nameSingular: "opportunity" }, options: [
    { id: "s1", value: "NEW", label: "New", position: 0 }, { id: "s2", value: "WON", label: "Won", position: 1 },
  ] },
] } };

/** Twenty's `GET /rest/metadata/objects` answer: a list of objects, each with its own fields. */
const PERSON_FIELDS = { status: 200, body: { data: [{ nameSingular: "person", fields: [
  { name: "doNotContact" },
  { name: "doNotContactReason" },
] }], pageInfo: { hasNextPage: false } } };

/** A stub Twenty that records every request it receives and answers with `responses`,
 *  consumed in call order. A request past the end of the list gets a harmless 200/{} —
 *  tests that care about call count assert `requests.length` directly rather than relying
 *  on running out of canned responses. */
function listen(responses: Array<{ status: number; body: unknown }>): Promise<void> {
  let i = 0;
  return new Promise((resolve) => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let raw = "";
      req.on("data", (chunk) => (raw += chunk));
      req.on("end", () => {
        let body: unknown;
        if (raw) {
          try {
            body = JSON.parse(raw);
          } catch {
            body = raw;
          }
        }
        requests.push({ method: req.method ?? "", url: req.url ?? "", body });
        const next = responses[i] ?? { status: 200, body: { data: {} } };
        i++;
        res.writeHead(next.status, { "content-type": "application/json" });
        res.end(JSON.stringify(next.body));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const port = (server!.address() as AddressInfo).port;
      process.env["CRM_BASE_URL"] = `http://127.0.0.1:${port}`;
      process.env["CRM_KIND"] = "twenty";
      resolve();
    });
  });
}

beforeEach(() => {
  requests = [];
  keyDir = mkdtempSync(join(tmpdir(), "twenty-tools-key-"));
  writeFileSync(join(keyDir, "twenty-key"), "test-api-key\n");
  process.env["CRM_KEY_FILE"] = join(keyDir, "twenty-key");
  process.env["SLACK_ALLOWED_USER_IDS"] = OWNER_SLACK_ID;
  process.env["TELEGRAM_PRINCIPAL_ID"] = TELEGRAM_OWNER;
  process.env["CRM_BRANDS"] = JSON.stringify([{ id: "project-a", description: "test track", closingSteps: ["WON"] }]);
});

afterEach(async () => {
  delete process.env["CRM_BASE_URL"];
  delete process.env["CRM_KIND"];
  delete process.env["CRM_KEY_FILE"];
  delete process.env["SLACK_ALLOWED_USER_IDS"];
  delete process.env["TELEGRAM_PRINCIPAL_ID"];
  delete process.env["CRM_BRANDS"];
  rmSync(keyDir, { recursive: true, force: true });
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
});

const READ_CTX = {} as never;

// -----------------------------------------------------------------------------------------
// Reads — free, no approval required
// -----------------------------------------------------------------------------------------

describe("crm_lookup", () => {
  it("dedupes people across sub-queries and returns matched companies", async () => {
    const queries = buildLookupQueries("Jane Doe");
    expect(queries).toHaveLength(7); // literal x2 tokens x2 fields, wildcard for "jane" x2 fields, company

    const none = { status: 200, body: { data: { people: [] } } };
    await listen([
      {
        status: 200,
        body: {
          data: {
            people: [
              { id: "p1", name: { firstName: "Jane", lastName: "Doe" }, emails: { primaryEmail: "jane@x.com" }, companyId: "c1" },
            ],
          },
        },
      },
      none,
      none,
      {
        status: 200,
        body: {
          data: {
            people: [
              { id: "p1", name: { firstName: "Jane", lastName: "Doe" }, emails: { primaryEmail: "jane@x.com" }, companyId: "c1" },
              { id: "p2", name: { firstName: "Janet", lastName: "Doe" }, emails: {}, companyId: null },
            ],
          },
        },
      },
      none,
      none,
      { status: 200, body: { data: { companies: [{ id: "c1", name: "Acme" }] } } },
    ]);

    const result = await crmLookup.execute({ name: "Jane Doe" }, READ_CTX);

    expect(result).toEqual({
      people: [
        { id: "p1", name: "Jane Doe", email: "jane@x.com", companyId: "c1" },
        { id: "p2", name: "Janet Doe", email: null, companyId: null },
      ],
      companies: [{ id: "c1", name: "Acme" }],
    });
    expect(requests.map((r) => r.url)).toEqual(queries.map((q) => `/rest${q.path}`));
  });

  it("an empty term returns an empty result without any HTTP call", async () => {
    const result = await crmLookup.execute({ name: "   " }, READ_CTX);
    expect(result).toEqual({ people: [], companies: [] });
    expect(requests).toHaveLength(0);
  });

  it("propagates TwentyUnavailableError from a failed sub-query rather than swallowing it as a warning", async () => {
    await listen([{ status: 503, body: { error: "down" } }]);
    await expect(crmLookup.execute({ name: "Jane Doe" }, READ_CTX)).rejects.toThrow(TwentyUnavailableError);
  });
});

describe("buildLookupQueries (tolerant name and email matching)", () => {
  const decoded = (term: string) => buildLookupQueries(term).map((q) => decodeURIComponent(q.path));

  it("a three-part name queries every token literally first, then wildcards for long tokens", () => {
    const paths = decoded("Anna Mølle Brekke");
    const people = paths.filter((p) => p.startsWith("/people"));
    expect(people.slice(0, 6)).toEqual(
      ["anna", "mølle", "brekke"].flatMap((t) => [
        `/people?filter=name.firstName[ilike]:%${t}%&limit=20`,
        `/people?filter=name.lastName[ilike]:%${t}%&limit=20`,
      ]),
    );
    // wildcards: longest first, trimmed by the ten-query cap (company query always kept)
    expect(people.slice(6)).toEqual([
      "/people?filter=name.firstName[ilike]:%br_kk_%&limit=20",
      "/people?filter=name.lastName[ilike]:%br_kk_%&limit=20",
      "/people?filter=name.firstName[ilike]:%m_ll_%&limit=20",
    ]);
    expect(paths[paths.length - 1]).toBe("/companies?filter=name[ilike]:%Anna Mølle Brekke%&limit=20");
    expect(paths.length).toBeLessThanOrEqual(10);
  });

  it("an accented and an unaccented spelling both get the same wildcard pattern", () => {
    expect(decoded("Müller").join()).toContain("%m_ll_r%");
    expect(decoded("Muller").join()).toContain("%m_ll_r%");
  });

  it("short tokens get no wildcard query", () => {
    expect(decoded("Ola Al").filter((p) => p.includes("_"))).toEqual([]);
  });

  it("drops tokens shorter than two letters and keeps at most four tokens", () => {
    const literal = (term: string) => decoded(term).filter((p) => p.startsWith("/people") && !p.includes("_"));
    expect(literal("A Brekke")).toHaveLength(2);
    expect(literal("Anna Bo Cato Dag Eli Finn")).toHaveLength(8);
  });

  it("the cap holds with four long tokens and keeps the company query", () => {
    const qs = buildLookupQueries("Annabel Brekke Christoffer Davidsen");
    expect(qs.length).toBeLessThanOrEqual(10);
    expect(qs[qs.length - 1]!.kind).toBe("company-name");
    expect(qs.slice(0, 8).every((x) => !decodeURIComponent(x.path).includes("_"))).toBe(true);
  });

  it("never returns more than ten sub-queries", () => {
    expect(buildLookupQueries("Anna Bo Cato Dag Eli Finn Gro Hans Ida Jon").length).toBeLessThanOrEqual(10);
  });

  it("an email term queries the exact address and the local part", () => {
    const paths = decoded("anna.brekke@example.com");
    expect(paths).toEqual([
      "/people?filter=emails.primaryEmail[eq]:anna.brekke@example.com&limit=5",
      "/people?filter=emails.primaryEmail[ilike]:anna.brekke@%&limit=20",
    ]);
  });
});

describe("buildStrictPersonQueries (note linking)", () => {
  it("issues exactly the original queries for a two-part name", () => {
    expect(buildStrictPersonQueries("Anna Brekke")).toEqual([
      { kind: "people-name", path: "/people?filter=name.firstName[ilike]:%25Anna%25&limit=5" },
      { kind: "people-name", path: "/people?filter=name.lastName[ilike]:%25Brekke%25&limit=5" },
      { kind: "company-name", path: "/companies?filter=name[ilike]:%25Anna%20Brekke%25&limit=5" },
    ]);
  });
  it("issues the exact email query for an address", () => {
    expect(buildStrictPersonQueries("a@example.com")).toEqual([
      { kind: "people-email", path: "/people?filter=emails.primaryEmail[eq]:a%40example.com&limit=5" },
    ]);
  });
});

describe("crm_lookup ranking", () => {
  it("puts a two-token match above a one-token match, folding accents", async () => {
    const empty = { status: 200, body: { data: { people: [] } } };
    await listen([
      { status: 200, body: { data: { people: [{ id: "p1", name: { firstName: "Anna", lastName: "Hansen" }, emails: {}, companyId: null }] } } },
      { status: 200, body: { data: { people: [{ id: "p2", name: { firstName: "Anna", lastName: "Brekke" }, emails: {}, companyId: null }] } } },
      empty, empty, empty, empty,
      { status: 200, body: { data: { companies: [] } } },
    ]);
    const result = await crmLookup.execute({ name: "Anna Mølle Brekke" }, READ_CTX);
    expect(result.people.map((p) => p.id)).toEqual(["p2", "p1"]);
  });

  it("matches a stored unaccented name when searched with an accent", async () => {
    const empty = { status: 200, body: { data: { people: [] } } };
    await listen([
      { status: 200, body: { data: { people: [{ id: "a", name: { firstName: "Karl", lastName: "Muller" }, emails: {}, companyId: null }, { id: "b", name: { firstName: "Karl", lastName: "Moller" }, emails: {}, companyId: null }] } } },
      empty,
      { status: 200, body: { data: { companies: [] } } },
    ]);
    const result = await crmLookup.execute({ name: "Müller" }, READ_CTX);
    expect(result.people.map((p) => p.id)).toEqual(["a", "b"]);
  });

  it("returns at most ten people", async () => {
    const many = Array.from({ length: 15 }, (_, i) => ({ id: `p${i}`, name: { firstName: "Anna", lastName: `Brekke${i}` }, emails: {}, companyId: null }));
    await listen([
      { status: 200, body: { data: { people: many } } },
      { status: 200, body: { data: { people: [] } } },
      { status: 200, body: { data: { companies: [] } } },
    ]);
    const result = await crmLookup.execute({ name: "Anna" }, READ_CTX);
    expect(result.people).toHaveLength(10);
  });

  it("an email term runs both email queries", async () => {
    await listen([
      { status: 200, body: { data: { people: [] } } },
      { status: 200, body: { data: { people: [{ id: "p1", name: { firstName: "Anna", lastName: "Brekke" }, emails: { primaryEmail: "anna.brekke@example.org" }, companyId: null }] } } },
    ]);
    const result = await crmLookup.execute({ name: "anna.brekke@example.com" }, READ_CTX);
    expect(requests).toHaveLength(2);
    expect(result.people.map((p) => p.id)).toEqual(["p1"]);
  });
});

describe("crm_get_person", () => {
  it("returns the mapped person on a 200", async () => {
    await listen([
      {
        status: 200,
        body: {
          data: {
            person: {
              id: "p1",
              name: { firstName: "Ann", lastName: "Bo" },
              emails: { primaryEmail: "ann@x.com" },
              jobTitle: "CEO",
              linkedinLink: { primaryLinkUrl: "https://linkedin.com/in/ann" },
              companyId: "c1",
            },
          },
        },
      },
    ]);

    const result = await twentyGetPerson.execute({ recordId: "p1" }, READ_CTX);

    expect(result).toEqual({
      recordId: "p1",
      firstName: "Ann",
      lastName: "Bo",
      emails: ["ann@x.com"],
      role: "CEO",
      linkedinUrl: "https://linkedin.com/in/ann",
      companyId: "c1",
    });
    expect(requests).toEqual([{ method: "GET", url: "/rest/people/p1", body: undefined }]);
  });

  it("returns a typed not-found on a 404 — a real, expected outcome, not an error", async () => {
    await listen([{ status: 404, body: { error: "no such record" } }]);
    const result = await twentyGetPerson.execute({ recordId: "nope" }, READ_CTX);
    expect(result).toEqual({ ok: false, reason: "not found" });
  });

  it("propagates TwentyUnavailableError on a genuine backend failure", async () => {
    await listen([{ status: 503, body: { error: "down" } }]);
    await expect(twentyGetPerson.execute({ recordId: "p1" }, READ_CTX)).rejects.toThrow(TwentyUnavailableError);
  });
});

describe("crm_company_for_person", () => {
  it("returns the linked company", async () => {
    await listen([
      {
        status: 200,
        body: { data: { person: { id: "p1", name: { firstName: "Ann", lastName: "Bo" }, emails: {}, companyId: "c1" } } },
      },
      {
        status: 200,
        body: { data: { company: { id: "c1", name: "Acme", domainName: { primaryLinkUrl: "acme.com" }, orgNumber: "123" } } },
      },
    ]);

    const result = await crmCompanyForPerson.execute({ recordId: "p1" }, READ_CTX);

    expect(result).toEqual({ recordId: "c1", name: "Acme", domain: "acme.com", orgNumber: "123" });
    expect(requests.map((r) => r.url)).toEqual(["/rest/people/p1", "/rest/companies/c1"]);
  });

  it("reads the org number from the field the installation names in TWENTY_ORG_NUMBER_FIELD (the starting value)", async () => {
    process.env["TWENTY_ORG_NUMBER_FIELD"] = "registryNumber";
    try {
      await listen([
        {
          status: 200,
          body: { data: { person: { id: "p1", name: { firstName: "Ann", lastName: "Bo" }, emails: {}, companyId: "c1" } } },
        },
        // Shaped, not verbatim: a CRM whose custom field is a number, beside a stale `orgNumber`.
        {
          status: 200,
          body: { data: { company: { id: "c1", name: "Acme", domainName: { primaryLinkUrl: "acme.com" }, orgNumber: "old", registryNumber: 987654321 } } },
        },
      ]);
      const result = await crmCompanyForPerson.execute({ recordId: "p1" }, READ_CTX);
      expect(result).toEqual({ recordId: "c1", name: "Acme", domain: "acme.com", orgNumber: "987654321" });
    } finally {
      delete process.env["TWENTY_ORG_NUMBER_FIELD"];
    }
  });

  it("reads the org number from the field the owner chose (CRM_FIELD_MAP), not the starting value", async () => {
    process.env["CRM_FIELD_MAP"] = JSON.stringify({ orgNumber: "registryNumber" });
    process.env["TWENTY_ORG_NUMBER_FIELD"] = "ignored";
    try {
      await listen([
        { status: 200, body: { data: { person: { id: "p1", name: {}, emails: {}, companyId: "c1" } } } },
        { status: 200, body: { data: { company: { id: "c1", name: "Acme", orgNumber: "old", ignored: "x", registryNumber: "555" } } } },
      ]);
      const result = await crmCompanyForPerson.execute({ recordId: "p1" }, READ_CTX);
      expect(result).toMatchObject({ orgNumber: "555" });
    } finally {
      delete process.env["CRM_FIELD_MAP"];
      delete process.env["TWENTY_ORG_NUMBER_FIELD"];
    }
  });

  it("an empty choice switches the org number off; the company is still returned", async () => {
    process.env["CRM_FIELD_MAP"] = "{}";
    try {
      await listen([
        { status: 200, body: { data: { person: { id: "p1", name: {}, emails: {}, companyId: "c1" } } } },
        { status: 200, body: { data: { company: { id: "c1", name: "Acme", orgNumber: "123" } } } },
      ]);
      expect(await crmCompanyForPerson.execute({ recordId: "p1" }, READ_CTX)).toMatchObject({ name: "Acme", orgNumber: null });
    } finally {
      delete process.env["CRM_FIELD_MAP"];
    }
  });

  it("a chosen org number field that has gone from the CRM reads as none and the CRM keeps working", async () => {
    process.env["CRM_FIELD_MAP"] = JSON.stringify({ orgNumber: "removedField" });
    try {
      await listen([
        { status: 200, body: { data: { person: { id: "p1", name: {}, emails: {}, companyId: "c1" } } } },
        { status: 200, body: { data: { company: { id: "c1", name: "Acme", orgNumber: "123" } } } },
      ]);
      expect(await crmCompanyForPerson.execute({ recordId: "p1" }, READ_CTX)).toMatchObject({ name: "Acme", orgNumber: null });
    } finally {
      delete process.env["CRM_FIELD_MAP"];
    }
  });

  it("returns no-linked-company when the person has no companyId (no second request)", async () => {
    await listen([
      { status: 200, body: { data: { person: { id: "p1", name: { firstName: "Ann", lastName: "Bo" }, emails: {}, companyId: null } } } },
    ]);
    const result = await crmCompanyForPerson.execute({ recordId: "p1" }, READ_CTX);
    expect(result).toEqual({ ok: false, reason: "no linked company" });
    expect(requests).toHaveLength(1);
  });

  it("returns no-linked-company when the person doesn't exist", async () => {
    await listen([{ status: 404, body: {} }]);
    const result = await crmCompanyForPerson.execute({ recordId: "ghost" }, READ_CTX);
    expect(result).toEqual({ ok: false, reason: "no linked company" });
  });

  it("returns no-linked-company when the linked company id is dangling", async () => {
    await listen([
      { status: 200, body: { data: { person: { id: "p1", name: { firstName: "Ann", lastName: "Bo" }, emails: {}, companyId: "gone" } } } },
      { status: 404, body: {} },
    ]);
    const result = await crmCompanyForPerson.execute({ recordId: "p1" }, READ_CTX);
    expect(result).toEqual({ ok: false, reason: "no linked company" });
  });

  it("propagates TwentyUnavailableError from the person fetch", async () => {
    await listen([{ status: 503, body: {} }]);
    await expect(crmCompanyForPerson.execute({ recordId: "p1" }, READ_CTX)).rejects.toThrow(TwentyUnavailableError);
  });

  it("propagates TwentyUnavailableError from the company fetch", async () => {
    await listen([
      { status: 200, body: { data: { person: { id: "p1", name: { firstName: "A", lastName: "B" }, emails: {}, companyId: "c1" } } } },
      { status: 503, body: {} },
    ]);
    await expect(crmCompanyForPerson.execute({ recordId: "p1" }, READ_CTX)).rejects.toThrow(TwentyUnavailableError);
  });
});

// -----------------------------------------------------------------------------------------
// Writes — GATED. Every one of the five must: (1) refuse with no approver context and issue
// zero HTTP calls, (2) refuse a wrong/cross-channel approver the same way, (3) on a valid
// approver, issue exactly the REST call the old client made.
// -----------------------------------------------------------------------------------------

describe("crm_note", () => {
  const UUID = "11111111-1111-1111-1111-111111111111";

  it("declares approval: always()", () => {
    expect(twentyNote.approval).toBeTypeOf("function");
  });

  it("refuses a present-but-unidentified approver context, before any HTTP call", async () => {
    await listen([]);
    await expect(twentyNote.execute({ target: UUID, body: "hi" }, ctx({}))).rejects.toThrow(UnauthorizedApproverError);
    expect(requests).toHaveLength(0);
  });

  it("refuses a wrong/cross-channel approver, before any HTTP call", async () => {
    await listen([]);
    await expect(twentyNote.execute({ target: UUID, body: "hi" }, ctx(slackAuth(SOMEONE_ELSE)))).rejects.toThrow(
      UnauthorizedApproverError,
    );
    expect(requests).toHaveLength(0);
  });

  it("refuses a Telegram-allowed id presented with the Slack authenticator, before any HTTP call", async () => {
    // TELEGRAM_OWNER is a real, allowed principal — just on the wrong channel. Proves the
    // execute() call site checks the presented channel, not "is this id allowed anywhere".
    await listen([]);
    await expect(
      twentyNote.execute({ target: UUID, body: "hi" }, ctx(slackAuth(TELEGRAM_OWNER))),
    ).rejects.toThrow(UnauthorizedApproverError);
    expect(requests).toHaveLength(0);
  });

  it("refuses a Slack-allowed id presented with the Telegram authenticator, before any HTTP call", async () => {
    // the owner ("U_EXAMPLE_OWNER") is Slack-shaped, not numeric — telegramAuth()'s Number(userId)
    // coercion turned it into NaN, so this case previously exercised "a NaN id is refused"
    // rather than "the owner's real Slack id, presented on the wrong channel, is refused". Build the
    // Telegram auth context directly instead, with attributes.user_id set to the raw Slack id
    // STRING — principalFromAuth() (lib/principals.ts) accepts a string there natively, so
    // this now genuinely proves a Slack-allowed id is refused under the Telegram authenticator,
    // not an artifact of the coercion.
    await listen([]);
    await expect(
      twentyNote.execute(
        { target: UUID, body: "hi" },
        ctx({
          attributes: { chat_id: 555, chat_type: "private", user_id: OWNER_SLACK_ID },
          authenticator: "telegram-webhook",
          principalId: `telegram:${OWNER_SLACK_ID}`,
          principalType: "user",
        }),
      ),
    ).rejects.toThrow(UnauthorizedApproverError);
    expect(requests).toHaveLength(0);
  });

  it("on a valid approver, creates the note and links it by id", async () => {
    await listen([
      { status: 200, body: { data: { note: { id: "note_1" } } } },
      { status: 200, body: { data: { noteTarget: { id: "nt_1" } } } },
    ]);

    const result = await twentyNote.execute({ target: UUID, body: "hello there" }, ctx(slackAuth(OWNER_SLACK_ID)));

    expect(result).toEqual({ id: "note_1" });
    expect(requests).toEqual([
      { method: "POST", url: "/rest/notes", body: { title: "hello there", bodyV2: { markdown: "hello there" } } },
      { method: "POST", url: "/rest/noteTargets", body: { noteId: "note_1", targetPersonId: UUID } },
    ]);
  });
});

describe("crm_comm_state", () => {
  it("refuses a present-but-unidentified approver context, before any HTTP call", async () => {
    await listen([]);
    await expect(
      twentyCommState.execute({ recordId: "p1", state: "replied_positive", expectedPrevious: "email_sent" }, ctx({})),
    ).rejects.toThrow(UnauthorizedApproverError);
    expect(requests).toHaveLength(0);
  });

  it("refuses a wrong/cross-channel approver, before any HTTP call", async () => {
    await listen([]);
    await expect(
      twentyCommState.execute(
        { recordId: "p1", state: "replied_positive", expectedPrevious: "email_sent" },
        ctx(slackAuth(SOMEONE_ELSE)),
      ),
    ).rejects.toThrow(UnauthorizedApproverError);
    expect(requests).toHaveLength(0);
  });

  it("on a valid approver with a matching expectedPrevious, reads then PATCHes", async () => {
    await listen([
      { status: 200, body: { data: { person: { id: "p1", commState: "email_sent" } } } },
      { status: 200, body: { data: { person: { id: "p1", commState: "replied_positive" } } } },
    ]);
    const result = await twentyCommState.execute(
      { recordId: "p1", state: "replied_positive", expectedPrevious: "email_sent" },
      ctx(slackAuth(OWNER_SLACK_ID)),
    );
    expect(result).toEqual({ ok: true });
    expect(requests).toEqual([
      { method: "GET", url: "/rest/people/p1", body: undefined },
      { method: "PATCH", url: "/rest/people/p1", body: { commState: "replied_positive" } },
    ]);
  });

  it("writes the owner's field and the CRM's own value for the state, and reads the previous one back through the same map", async () => {
    process.env["CRM_FIELD_MAP"] = JSON.stringify({ outreachState: { field: "stage", values: { EMAIL_SENT: "Mailed", REPLIED_POSITIVE: "Warm" } } });
    try {
      await listen([{ status: 200, body: { data: { person: { id: "p1", stage: "Mailed" } } } }, { status: 200, body: {} }]);
      const result = await twentyCommState.execute(
        { recordId: "p1", state: "REPLIED_POSITIVE", expectedPrevious: "EMAIL_SENT" },
        ctx(slackAuth(OWNER_SLACK_ID)),
      );
      expect(result).toEqual({ ok: true });
      expect(requests.at(-1)).toEqual({ method: "PATCH", url: "/rest/people/p1", body: { stage: "Warm" } });
    } finally {
      delete process.env["CRM_FIELD_MAP"];
    }
  });

  it("a state with no value chosen is not written, and no field chosen switches the feature off", async () => {
    process.env["CRM_FIELD_MAP"] = JSON.stringify({ outreachState: { field: "stage", values: { EMAIL_SENT: "Mailed" } } });
    try {
      await listen([]);
      expect(await twentyCommState.execute({ recordId: "p1", state: "bounced" }, ctx(slackAuth(OWNER_SLACK_ID)))).toMatchObject({ ok: false, reason: "not_mapped" });
      process.env["CRM_FIELD_MAP"] = "{}";
      expect(await twentyCommState.execute({ recordId: "p1", state: "email_sent" }, ctx(slackAuth(OWNER_SLACK_ID)))).toMatchObject({
        ok: false,
        reason: "not_mapped",
        message: expect.stringContaining("no CRM field is chosen"),
      });
      expect(requests).toHaveLength(0);
    } finally {
      delete process.env["CRM_FIELD_MAP"];
    }
  });

  it("skips the write, without error, when a human changed the state first", async () => {
    await listen([{ status: 200, body: { data: { person: { id: "p1", commState: "replied_negative" } } } }]);
    const result = await twentyCommState.execute(
      { recordId: "p1", state: "replied_positive", expectedPrevious: "email_sent" },
      ctx(slackAuth(OWNER_SLACK_ID)),
    );
    expect(result).toEqual({ ok: true, skipped: true, reason: "rep_edit_detected" });
    expect(requests).toHaveLength(1); // read only, no PATCH
  });

  // — expectedPrevious OMITTED used to be treated as an assertion of null, so ANY
  // follow-up call on a person already past "never contacted" hit a CAS mismatch and
  // silently no-op'd forever: comm-state never advanced past the first hop. Omitting it now
  // means "no assertion, set unconditionally" — this is agent/skills/sales-outreach/SKILL.md's
  // own send-time call shape (state: "email_sent", no expectedPrevious).
  it("omitted expectedPrevious sets unconditionally, even over a non-null current value", async () => {
    await listen([
      { status: 200, body: { data: { person: { id: "p1", commState: "replied_negative" } } } },
      { status: 200, body: { data: { person: { id: "p1", commState: "email_sent" } } } },
    ]);
    const result = await twentyCommState.execute({ recordId: "p1", state: "email_sent" }, ctx(slackAuth(OWNER_SLACK_ID)));
    expect(result).toEqual({ ok: true });
    expect(requests).toEqual([
      { method: "GET", url: "/rest/people/p1", body: undefined },
      { method: "PATCH", url: "/rest/people/p1", body: { commState: "email_sent" } },
    ]);
  });

  it("an EXPLICIT expectedPrevious: null still asserts 'must currently be unset'", async () => {
    await listen([{ status: 200, body: { data: { person: { id: "p1", commState: "email_sent" } } } }]);
    const result = await twentyCommState.execute(
      { recordId: "p1", state: "replied_positive", expectedPrevious: null },
      ctx(slackAuth(OWNER_SLACK_ID)),
    );
    expect(result).toEqual({ ok: true, skipped: true, reason: "rep_edit_detected" });
    expect(requests).toHaveLength(1); // read only, no PATCH — the explicit null assertion still protects
  });

  // The full state machine, old pipeline's values: never_contacted (null) → email_sent →
  // replied_positive — proving the chain actually advances end to end now.
  it("advances the full transition chain: null → email_sent → replied_positive", async () => {
    await listen([
      { status: 200, body: { data: { person: { id: "p1", commState: null } } } },     // read before email_sent
      { status: 200, body: { data: { person: { id: "p1", commState: "email_sent" } } } }, // patch response (ignored)
      { status: 200, body: { data: { person: { id: "p1", commState: "email_sent" } } } }, // read before replied_positive
      { status: 200, body: { data: { person: { id: "p1", commState: "replied_positive" } } } },
    ]);
    // Step 1 — send-time call, exactly as sales-outreach.md makes it: no expectedPrevious.
    const step1 = await twentyCommState.execute({ recordId: "p1", state: "email_sent" }, ctx(slackAuth(OWNER_SLACK_ID)));
    expect(step1).toEqual({ ok: true });
    // Step 2 — reply-triage's call (lib/outreach-reply-triage.ts): asserts the prior state.
    const step2 = await twentyCommState.execute(
      { recordId: "p1", state: "replied_positive", expectedPrevious: "email_sent" },
      ctx(slackAuth(OWNER_SLACK_ID)),
    );
    expect(step2).toEqual({ ok: true });
    expect(requests.map((r) => r.method)).toEqual(["GET", "PATCH", "GET", "PATCH"]);
  });

  it("returns a typed not-found on a 404 read, distinct from an unavailable backend", async () => {
    await listen([{ status: 404, body: {} }]);
    const result = await twentyCommState.execute(
      { recordId: "ghost", state: "replied_positive", expectedPrevious: null },
      ctx(slackAuth(OWNER_SLACK_ID)),
    );
    expect(result).toEqual({ ok: false, reason: "not_found" });
  });

  it("propagates TwentyUnavailableError from the read", async () => {
    await listen([{ status: 503, body: {} }]);
    await expect(
      twentyCommState.execute({ recordId: "p1", state: "x", expectedPrevious: null }, ctx(slackAuth(OWNER_SLACK_ID))),
    ).rejects.toThrow(TwentyUnavailableError);
  });
});

describe("crm_do_not_contact", () => {
  it("refuses a present-but-unidentified approver context, before any HTTP call", async () => {
    await listen([]);
    await expect(twentyDoNotContact.execute({ recordId: "p1", reason: "bounced" }, ctx({}))).rejects.toThrow(
      UnauthorizedApproverError,
    );
    expect(requests).toHaveLength(0);
  });

  it("refuses a wrong/cross-channel approver, before any HTTP call", async () => {
    await listen([]);
    await expect(
      twentyDoNotContact.execute({ recordId: "p1", reason: "bounced" }, ctx(slackAuth(SOMEONE_ELSE))),
    ).rejects.toThrow(UnauthorizedApproverError);
    expect(requests).toHaveLength(0);
  });

  it("on a valid approver, PATCHes doNotContact and the reason", async () => {
    await listen([PERSON_FIELDS, { status: 200, body: { data: { person: { id: "p1" } } } }]);
    const result = await twentyDoNotContact.execute({ recordId: "p1", reason: "bounced" }, ctx(slackAuth(OWNER_SLACK_ID)));
    expect(result).toEqual({ ok: true });
    expect(requests.at(-1)).toEqual(
      { method: "PATCH", url: "/rest/people/p1", body: { doNotContact: true, doNotContactReason: "bounced" } },
    );
  });

  it("writes the fields the owner chose, and only a reason field when one is chosen", async () => {
    process.env["CRM_FIELD_MAP"] = JSON.stringify({ doNotContact: "optedOut" });
    try {
      await listen([{ status: 200, body: { data: [{ nameSingular: "person", fields: [{ name: "optedOut" }] }], pageInfo: { hasNextPage: false } } }, { status: 200, body: {} }]);
      expect(await twentyDoNotContact.execute({ recordId: "p1", reason: "bounced" }, ctx(slackAuth(OWNER_SLACK_ID)))).toEqual({ ok: true });
      expect(requests.at(-1)).toEqual({ method: "PATCH", url: "/rest/people/p1", body: { optedOut: true } });
    } finally {
      delete process.env["CRM_FIELD_MAP"];
    }
  });

  it("with no field chosen it writes nothing and says so in plain words", async () => {
    process.env["CRM_FIELD_MAP"] = "{}";
    try {
      await listen([]);
      const result = await twentyDoNotContact.execute({ recordId: "p1", reason: "bounced" }, ctx(slackAuth(OWNER_SLACK_ID)));
      expect(result).toMatchObject({ ok: false, reason: "not_mapped", message: expect.stringContaining("no CRM field is chosen") });
      expect(requests).toHaveLength(0);
    } finally {
      delete process.env["CRM_FIELD_MAP"];
    }
  });

  it("a chosen do-not-contact field that has gone switches only that feature off", async () => {
    process.env["CRM_FIELD_MAP"] = JSON.stringify({ doNotContact: "gone" });
    try {
      await listen([PERSON_FIELDS]);
      const result = await twentyDoNotContact.execute({ recordId: "p1", reason: "bounced" }, ctx(slackAuth(OWNER_SLACK_ID)));
      expect(result).toMatchObject({ ok: false, reason: "not_mapped", message: expect.stringContaining("no longer there") });
      expect(requests.map((r) => r.method)).toEqual(["GET"]);
    } finally {
      delete process.env["CRM_FIELD_MAP"];
    }
  });
});
