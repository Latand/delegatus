import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { en } from "@/lib/i18n/en";

import { readFleet } from "./navigation/fleet";
import { OverviewBoard } from "./OverviewBoard";

/* Issue #696: a catalog fetch that failed must not render as an idle, empty
   installation. Issue #701: at 320px the header used to overflow and the
   subtitle overprinted both the title and the Orchestrator button. */

/** Static markup with HTML-escaped apostrophes folded back, so assertions can
    quote the dictionary entries verbatim. */
function board(catalogFailures: number) {
  return renderToStaticMarkup(
    <OverviewBoard
      files={[]}
      projectCatalog={[]}
      pipelines={[]}
      workflows={[]}
      archivedProjects={new Set()}
      now={2_000}
      fleet={readFleet([], 2_000, [])}
      catalogFailures={catalogFailures}
      onSelectProject={() => {}}
    />,
  ).replaceAll("&#x27;", "'");
}

test("a failed catalog fetch renders an error with a retry, never the idle empty state", () => {
  const html = board(3);
  expect(html).toContain(en["catalog.errorTitle"]);
  expect(html).toContain(en["catalog.errorBody"]);
  expect(html).toContain(en["catalog.retry"]);
  expect(html).toContain("3 failed attempts");
  expect(html).toContain('role="alert"');
  /* The two affirmative idle statements the board used to make while nothing
     had actually loaded. */
  expect(html).not.toContain(en["overview.firstRunTitle"]);
  expect(html).not.toContain(en["common.nothingRunning"]);
});

test("a genuinely empty installation still reads as empty, with no error", () => {
  const html = board(0);
  expect(html).toContain(en["overview.firstRunTitle"]);
  expect(html).not.toContain(en["catalog.errorTitle"]);
  expect(html).not.toContain(en["catalog.retry"]);
});
