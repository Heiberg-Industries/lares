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
import { optionsFor, jobsNeedingPrices } from "../lib/model-picker";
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

it("says the old model was put back when the change fails", async () => {
  vi.mocked(changeModels).mockResolvedValue({ ok: true, request: "r1", state: "running", message: "" });
  vi.mocked(modelChangeStatus).mockResolvedValue({ ok: true, state: "failed", message: "The gateway did not come back." });
  render(<ModelPicker current={current} recommended={none} vendors={vendors} pollMs={1} />);
  await userEvent.selectOptions(screen.getByLabelText("Writer"), "openai/gpt-5-mini");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(document.body.textContent).toContain("The old model was put back."));
});

it("is read-only on an outside gateway", () => {
  const status = { mode: "external", endpoint: "http://x", checkedAt: "2026-10-09T10:00:00.000Z", reachability: "reachable", details: { state: "not-managed" }, purposes: [], providerTested: false } as any;
  const html = renderToStaticMarkup(<ModelsSection view={{ kind: "status", status, usage: {} }} vendors={{ kind: "ok", vendors: [] }} />);
  expect(html).toContain("Your own gateway decides the models.");
  expect(html).not.toContain("Save");
});
