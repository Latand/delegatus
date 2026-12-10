import { expect, test } from "bun:test";

import { blockerRows, workRows } from "@/components/selfUpdate/blockerNames";
import { translate, type Locale, type TFunction } from "@/lib/i18n/core";
import { en } from "@/lib/i18n/en";
import { uk } from "@/lib/i18n/uk";
import { roleKey, seatKey, seatTranslator, SEAT_WORDS_WITH_FORMS } from "@/lib/seatWords";

/* The words a seat's surfaces use for whoever holds the seat (slice 14a). */

const LEGATUS = "legatus:install-a";
const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!).sort();

test("only Legatus's project swaps a seat string; a project's seat and an unknown project keep the orchestrator's", () => {
  expect(seatKey(LEGATUS, "orchPanel.stalled")).toBe("legatus.form.orchPanel.stalled");
  expect(seatKey(LEGATUS, "mobile2.seat.sheetTitle")).toBe("legatus.title");
  expect(roleKey("legatus", "deputy.participant")).toBe("legatus.form.deputy.participant");
  for (const project of ["atlas", "", null, undefined]) expect(seatKey(project, "orchPanel.stalled")).toBe("orchPanel.stalled");
  for (const role of ["orchestrator", "builder", null] as const) expect(roleKey(role, "deputy.participant")).toBe("deputy.participant");
  /* A string that names nobody reads the same on Legatus's seat. */
  expect(seatKey(LEGATUS, "orchPanel.rotate")).toBe("orchPanel.rotate");
});

test("every Legatus form fills from the same values as the string it stands in for, in both languages", () => {
  for (const dictionary of [en, uk] as unknown as Array<Record<string, string>>) {
    for (const key of SEAT_WORDS_WITH_FORMS) {
      const form = dictionary[`legatus.form.${key}`];
      expect(typeof form).toBe("string");
      const asked = new Set(placeholders(dictionary[key]!));
      expect(placeholders(form!).filter((name) => !asked.has(name))).toEqual([]);
    }
  }
});

test("a translator bound to a project's seat is the caller's own function", () => {
  const t: TFunction = (key) => key;
  expect(seatTranslator(t, "atlas")).toBe(t);
  expect(seatTranslator(t, LEGATUS)("orchPanel.close")).toBe("legatus.form.orchPanel.close");
});

for (const locale of ["en", "uk"] as Locale[]) {
  test(`work an update waits on names Legatus's seat as Legatus (${locale})`, () => {
    const t: TFunction = (key, params) => translate(locale, key, params);
    const names = { projects: {}, conversations: {}, tasks: {}, cards: {} } as unknown as Parameters<typeof workRows>[1];
    const turn = (project: string) => ({ conversationId: `conversation_${project}`, engine: "claude", project, seat: true, stage: false });
    const rows = workRows({ turnList: [turn(LEGATUS), turn("atlas")] } as unknown as Parameters<typeof workRows>[0], names, t);
    expect(rows.map((row) => row.title)).toEqual([translate(locale, "legatus.title"), translate(locale, "selfUpdate.auto.block.seatUnnamed")]);
    const lines = blockerRows({ turnList: [turn(LEGATUS)] } as unknown as Parameters<typeof blockerRows>[0], names, t);
    expect(lines.map((row) => row.text).join("\n")).not.toMatch(/orchestrator|оркестр/i);
  });
}
