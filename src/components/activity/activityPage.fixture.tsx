import { createRoot } from "react-dom/client";

import { ActivityPage } from "./ActivityPage";
import { projectFromSearch, rangeFromSearch } from "./pageParams";

/* The Activity page as its route mounts it, over the answers the driver
   serves (activityEvidence.fixture.ts). */
createRoot(document.getElementById("root")!).render(
  <ActivityPage initialRange={rangeFromSearch(location.search)} initialProject={projectFromSearch(location.search)} />,
);
