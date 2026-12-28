import type { TaskStatus } from "@/lib/tasks/types";

/** How many Done cards show before «Show 20 more» (§3.2). */
export const DONE_WINDOW = 20;

/** The column a first visit opens on: where the work is (§2.4). */
export const DEFAULT_COLUMN: TaskStatus = "assigned";
