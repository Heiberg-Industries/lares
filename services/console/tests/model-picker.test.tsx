// @vitest-environment jsdom
import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderToStaticMarkup } from "react-dom/server";
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("../app/actions/models", () => ({ changeModels: vi.fn(), modelChangeStatus: vi.fn() }));
vi.mock("../lib/auth", () => ({ actingAddress: vi.fn() }));
vi.mock("../lib/db", () => ({ pool: { query: vi.fn() } }));
import { changeModels, modelChangeStatus } from "../app/actions/models";
import { ModelPicker } from "../components/ModelPicker";
import { ModelsSection } from "../components/ModelsSection";
import { changeEnd, optionsFor, jobsNeedingPrices } from "../lib/model-picker";
import { vendorsSchema } from "../lib/vendor-models";
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const current = { writer: "openai/gpt-5", utility: "openai/gpt-5", gate: "openai/gpt-5" };
const none = { writer: [], utility: [], gate: [] };
const vendors = [
  { vendor: "openai", name: "OpenAI", key: "saved", models: [{ id: "gpt-5" }, { id: "gpt-5-mini" }] },
  { vendor: "mistral", name: "Mistral", key: "none" },
] as any;

it("lists the recommended model first with a star, and the vendor's models after", () => {
  const { options } = optionsFor("openai/gpt-5", ["openai/gpt-5-mini"], vendors);
  expect(options.map(o => o.id)).toEqual(["openai/gpt-5-mini", "openai/gpt-5"]);
  expect(options[0]!.recommended).toBe(true);
});
it("still offers the recommended model, with a line, when a vendor's list cannot load", () => {
  const r = optionsFor(null, ["mistral/m"], [{ vendor: "mistral", name: "Mistral", key: "saved", unavailable: "the vendor did not answer in time" }] as any);
  expect(r.options.map(o => o.id)).toEqual(["mistral/m"]);
  expect(r.notes.join(" ")).toContain("could not be loaded");
  expect(optionsFor(null, ["a/b"], null).notes[0]).toContain("could not be loaded");
});
it("reads which jobs the helper wants prices for", () => {
  expect(jobsNeedingPrices("x is not in the price table. Type its prices in with --gate-prices input")).toEqual(["gate"]);
});

it("marks a non-recommended pick, shows the pause text, and follows the change to the end", async () => {
  vi.mocked(changeModels).mockResolvedValue({ ok: true, request: "r1", state: "running", message: "" });
  vi.mocked(modelChangeStatus).mockResolvedValue({ ok: true, state: "done", message: "" });
  render(<ModelPicker current={current} recommended={none} vendors={vendors} pollMs={1} />);
  expect(document.body.textContent).toContain("Your agents pause for about a minute while this changes.");
  expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
  await userEvent.selectOptions(screen.getByLabelText("Gate"), "openai/gpt-5-mini");
  expect(document.body.textContent).toContain("Not tested by Lares for this job; if replies break, switch back.");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(changeModels).toHaveBeenCalledWith({ models: { gate: "openai/gpt-5-mini" }, prices: {}, notCounted: [] }));
  await waitFor(() => expect(document.body.textContent).toContain("Saved."));
});

it("asks for prices when the helper has none, and offers Not counted with its warning", async () => {
  vi.mocked(changeModels).mockResolvedValueOnce({ ok: false, message: "openai/gpt-5-mini is not in the price table, so its spending cannot be counted. Type its prices in with --gate-prices input,output (US dollars per million tokens)." });
  render(<ModelPicker current={current} recommended={none} vendors={vendors} pollMs={1} />);
  await userEvent.selectOptions(screen.getByLabelText("Gate"), "openai/gpt-5-mini");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.getByLabelText("Gate Input price")).toBeTruthy());
  expect(document.body.textContent).toContain("price page");
  expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
  await userEvent.click(screen.getByLabelText(/Don't count spending for this job/));
  expect(document.body.textContent).toContain("spend without any limit");
  expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(false);
});

it("asks for prices when the missing-price refusal arrives in the polled result", async () => {
  vi.mocked(changeModels).mockResolvedValue({ ok: true, request: "r1", state: "running", message: "" });
  vi.mocked(modelChangeStatus).mockResolvedValue({ ok: true, state: "failed", message: "openai/gpt-5-mini is not in the price table, so its spending cannot be counted. Type its prices in with --gate-prices input,output,cacheRead,cacheWrite (US dollars per million tokens). Nothing was changed." });
  render(<ModelPicker current={current} recommended={none} vendors={vendors} pollMs={1} />);
  await userEvent.selectOptions(screen.getByLabelText("Gate"), "openai/gpt-5-mini");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.getByLabelText("Gate Input price")).toBeTruthy());
  expect(screen.getByLabelText(/Don't count spending for this job/)).toBeTruthy();
  expect(document.body.textContent).toContain("Nothing was changed.");
  expect(document.body.textContent).not.toContain("put back");
});

const threeModels = [{ vendor: "openai", name: "OpenAI", key: "saved", models: [{ id: "gpt-5" }, { id: "gpt-5-mini" }, { id: "gpt-5-nano" }] }] as any;
const noPrice = "openai/gpt-5-mini is not in the price table. Type its prices in with --gate-prices input,output,cacheRead,cacheWrite.";

/** Pick model A for Gate, be asked for its price, and type it. */
async function typePricesForModelA() {
  vi.mocked(changeModels).mockResolvedValueOnce({ ok: false, message: noPrice });
  render(<ModelPicker current={current} recommended={none} vendors={threeModels} pollMs={1} />);
  await userEvent.selectOptions(screen.getByLabelText("Gate"), "openai/gpt-5-mini");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.getByLabelText("Gate Input price")).toBeTruthy());
  for (const name of ["Input", "Output", "Cache read", "Cache write"]) await userEvent.type(screen.getByLabelText(`Gate ${name} price`), "1");
}

async function saveModelBAndExpectNoPrices() {
  await userEvent.selectOptions(screen.getByLabelText("Gate"), "openai/gpt-5-nano");
  expect(screen.queryByLabelText("Gate Input price")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(changeModels).toHaveBeenLastCalledWith({ models: { gate: "openai/gpt-5-nano" }, prices: {}, notCounted: [] }));
}

it("never sends one model's typed prices with another model", async () => {
  await typePricesForModelA();
  vi.mocked(changeModels).mockResolvedValue({ ok: false, message: "Another change is being made." });
  await saveModelBAndExpectNoPrices();
});

it("forgets the typed prices after a successful save", async () => {
  await typePricesForModelA();
  vi.mocked(changeModels).mockResolvedValue({ ok: true, request: "r1", state: "running", message: "" });
  vi.mocked(modelChangeStatus).mockResolvedValue({ ok: true, state: "done", message: "" });
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(document.body.textContent).toContain("Saved."));
  expect(screen.queryByLabelText("Gate Input price")).toBeNull();
  await saveModelBAndExpectNoPrices();
});

it("says the old model is back only when the helper put it back", async () => {
  vi.mocked(changeModels).mockResolvedValue({ ok: true, request: "r1", state: "running", message: "" });
  vi.mocked(modelChangeStatus).mockResolvedValue({ ok: true, state: "failed", message: "The models were not changed: A step took too long. Everything is put back as it was." });
  render(<ModelPicker current={current} recommended={none} vendors={vendors} pollMs={1} />);
  await userEvent.selectOptions(screen.getByLabelText("Writer"), "openai/gpt-5-mini");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(document.body.textContent).toContain("Everything is put back as it was."));
  expect(document.body.textContent).not.toContain("not finished");
});

it("says an unfinished change must be finished, never that nothing changed", async () => {
  const unfinished = "The change did not finish: the keeper did not answer. The change is unfinished; run `sudo lares models set` with the same models to finish it, or check with `sudo lares doctor`.";
  vi.mocked(changeModels).mockResolvedValue({ ok: true, request: "r1", state: "running", message: "" });
  vi.mocked(modelChangeStatus).mockResolvedValue({ ok: true, state: "failed", message: unfinished });
  render(<ModelPicker current={current} recommended={none} vendors={vendors} pollMs={1} />);
  await userEvent.selectOptions(screen.getByLabelText("Writer"), "openai/gpt-5-mini");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(document.body.textContent).toContain("The change is not finished"));
  expect(document.body.textContent).toContain("sudo lares models set");
  expect(document.body.textContent).not.toContain("Nothing was changed");
  expect(document.body.textContent).not.toContain("put back");
});

it("keeps the helper's refused, put back, unfinished and plain failures apart", () => {
  expect(changeEnd("refused", "Another change is being made.").kind).toBe("nothing-changed");
  expect(changeEnd("refused", "Another change is being made.").text).toContain("Nothing was changed.");
  expect(changeEnd("failed", "The models were not changed: x. Everything is put back, but the gateway or the keeper did not come back. Check with: sudo lares doctor").kind).toBe("put-back");
  expect(changeEnd("failed", "The change was interrupted when the helper stopped, so it may be partly done. Check with `sudo lares doctor`.").kind).toBe("unfinished");
  expect(changeEnd("failed", "The change did not finish: some agents that were running could not be started again. Run `sudo lares models set`.").kind).toBe("unfinished");
  const odd = changeEnd("failed", "The change stopped with an unexpected error (ValueError). Check with: sudo lares doctor");
  expect(odd.kind).toBe("failed");
  expect(odd.text).not.toMatch(/nothing was changed|put back/i);
});

it("is read-only on an outside gateway", () => {
  const status = { mode: "external", endpoint: "http://x", checkedAt: "2026-10-09T10:00:00.000Z", reachability: "reachable", details: { state: "not-managed" }, purposes: [], providerTested: false } as any;
  const html = renderToStaticMarkup(<ModelsSection view={{ kind: "status", status, usage: {} }} vendors={{ kind: "ok", vendors: [] }} />);
  expect(html).toContain("Your own gateway decides the models.");
  expect(html).not.toContain("Save");
});

it("keeps the client form's helpers free of server-only code (the image build refuses next/headers in a client module)", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(`${__dirname}/../lib/model-picker.ts`, "utf8");
  const valueImports = source.split("\n").filter(line => /^import (?!type )/.test(line));
  expect(valueImports.join("\n")).not.toMatch(/\.\/auth|\.\/keeper-client|\.\/db|next\/headers|\.\/vendor-models/);
});

const allThree = [
  { vendor: "anthropic", name: "Anthropic", key: "saved", main: true, models: [{ id: "claude-a" }, { id: "claude-b" }] },
  { vendor: "openai", name: "OpenAI", key: "none" },
  { vendor: "mistral", name: "Mistral", key: "saved", models: [{ id: "mistral-x" }] },
];

it("reads the server's three vendors, so an installation with only an Anthropic key has models to choose from", () => {
  const onlyAnthropic = [allThree[0], allThree[1], { vendor: "mistral", name: "Mistral", key: "none" }];
  const parsed = vendorsSchema.parse({ vendors: onlyAnthropic });
  expect(optionsFor("anthropic/claude-a", [], parsed.vendors).options.map(o => o.id)).toEqual(["anthropic/claude-a", "anthropic/claude-b"]);
});

it("saves a model from another vendor that has a key", async () => {
  vi.mocked(changeModels).mockResolvedValue({ ok: true, request: "r1", state: "running", message: "" });
  vi.mocked(modelChangeStatus).mockResolvedValue({ ok: true, state: "done", message: "" });
  const onAnthropic = { writer: "anthropic/claude-a", utility: "anthropic/claude-a", gate: "anthropic/claude-a" };
  render(<ModelPicker current={onAnthropic} recommended={none} vendors={vendorsSchema.parse({ vendors: allThree }).vendors} pollMs={1} />);
  await userEvent.selectOptions(screen.getByLabelText("Gate"), "mistral/mistral-x");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(changeModels).toHaveBeenCalledWith({ models: { gate: "mistral/mistral-x" }, prices: {}, notCounted: [] }));
  await waitFor(() => expect(document.body.textContent).toContain("Saved."));
});

it.each([
  "There is no saved OpenAI key, so the gate job cannot run openai/gpt-5-mini. Add the OpenAI key first, then try again. Nothing was changed.",
  "helper-agent pays with its own Anthropic key, uses the gate job and has no OpenAI key of its own. The installation's key is never used in its place, so the move is refused. Keep the job on Anthropic, or first put the agent back on the installation's key with: sudo lares agent provider-key remove <name>. Nothing was changed.",
])("shows the server's refusal as it is, in the first answer and in the polled result", async refusal => {
  for (const early of [true, false]) {
    vi.mocked(changeModels).mockResolvedValue(early ? { ok: false, message: refusal } : { ok: true, request: "r1", state: "running", message: "" });
    vi.mocked(modelChangeStatus).mockResolvedValue({ ok: true, state: "refused", message: refusal });
    render(<ModelPicker current={current} recommended={none} vendors={vendors} pollMs={1} />);
    await userEvent.selectOptions(screen.getByLabelText("Gate"), "openai/gpt-5-mini");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(document.body.textContent).toContain(refusal));
    expect(document.body.textContent!.split("Nothing was changed.")).toHaveLength(2);
    cleanup();
  }
});

it("shows a job on Mistral as mistral/<model>", () => {
  const status = { mode: "managed", endpoint: "http://x", checkedAt: "2026-10-09T10:00:00.000Z", reachability: "reachable", details: { state: "ok", others: [], othersTotal: 0 }, providerTested: false,
    purposes: [{ purpose: "gate", alias: "lares-gate", state: "served", target: { provider: "mistral", model: "mistral-x" } }] } as any;
  render(<ModelsSection view={{ kind: "status", status, usage: {} }} vendors={{ kind: "ok", vendors: vendorsSchema.parse({ vendors: allThree }).vendors }} />);
  expect((screen.getByLabelText("Gate") as HTMLSelectElement).value).toBe("mistral/mistral-x");
  expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
});
