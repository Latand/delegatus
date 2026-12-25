import type { Metadata } from "next";

import { ActivityPage } from "@/components/activity/ActivityPage";
import { rangeFromSearch } from "@/components/activity/pageParams";
import { PRODUCT_NAME } from "@/lib/brand";

export const metadata: Metadata = {
  title: `Activity · ${PRODUCT_NAME}`,
};

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** The hours a person and their agents worked and what they spent, for a
    period (docs/design/activity-dashboard.md). `?range=`
    (`today|7d|30d|90d|365d`) or `?from=`/`?to=` choose it, and `?project=`
    narrows the page to one project. */
export default async function ActivityRoute({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const params = await searchParams;
  const search = new URLSearchParams();
  for (const key of ["range", "from", "to"]) {
    const value = first(params[key]);
    if (value !== undefined) search.set(key, value);
  }
  return <ActivityPage initialRange={rangeFromSearch(search)} initialProject={first(params.project)?.trim() || null} />;
}
