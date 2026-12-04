import { describe, it, expect } from "vitest";
import { detectCounterpartLanguage, languageClause } from "@lares/compose-contract";

import { buildReplyPrompt } from "../lib/reply-prompt.js";
import { buildFollowupPrompt } from "../lib/meeting-followup.js";
import { buildVoiceBlock, pickModel } from "../lib/voice.js";
import { appendAgentSignoff } from "../agent/schedules/meeting-followup.js";
import { BRIEF_STRINGS } from "../lib/brief-strings.js";
import { BRIEF_LANGUAGES } from "../lib/brief-settings.js";

/** A non-Nordic language (German) all the way through a draft: detected from the counterpart's
 *  own mail, named in the reply and follow-up prompts, signed off in German, and never forced
 *  to Norwegian by a `.no` address. */
describe("one language list, end to end in a draft (German)", () => {
  const inbound = "Hallo Test Owner, vielen Dank für Ihre Nachricht. Wir können das gerne am Freitag besprechen, bitte melden Sie sich.";

  it("detects German from the counterpart's mail even when the address ends in .no", () => {
    expect(detectCounterpartLanguage({ correspondence: inbound, domain: "firma.example.no" })).toBe("de");
  });

  it("the reply prompt tells the writer to answer in German", () => {
    const lang = detectCounterpartLanguage({ text: inbound });
    const p = buildReplyPrompt({
      account: "owner@owner.example", lang, voiceBlock: "", examples: [], contextBlocks: "",
      closing: "\n", original: { from: "a@example.com", subject: "Termin", body: inbound },
    });
    expect(p).toContain(languageClause("de"));
    expect(p).toContain("German");
  });

  it("the follow-up prompt and sign-off are German", () => {
    const prompt = buildFollowupPrompt({
      title: "Wochenrunde", whenIso: "2026-08-24T10:00:00.000+02:00", summaryBlock: "Zusammenfassung",
      actionItems: ["Alle: ein Name"], recipients: ["a@example.com"], lang: "de", voiceBlock: "",
    });
    expect(prompt).toContain("German");
    const out = appendAgentSignoff({ subject: "s", bodyText: "Text" }, "de", "Agent One", "Owen Example");
    expect(out.bodyText).toBe("Text\n\nVon Agent One, im Auftrag von Owen");
  });

  it("a card with no German notes still gives its core, and the default model", () => {
    const profile = { core: "Kurz und direkt.", notesEn: "EN", notesNo: "NO", modelEn: "m-en", modelNo: "m-no" };
    const block = buildVoiceBlock(profile, "de");
    expect(block).toContain("Kurz und direkt.");
    expect(block).not.toContain("EN");
    expect(pickModel(profile, "de", "fallback")).toBe("fallback");
  });

  it("every listed language has brief strings", () => {
    for (const code of BRIEF_LANGUAGES) expect(BRIEF_STRINGS[code].deadlines.blockLabel.length).toBeGreaterThan(0);
  });
});
