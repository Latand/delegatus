import { recordCloudSessionUsage } from "./cloudUsage";

/* One reading recorded by a freshly started process, over the state directory
   the test hands down. */
const [session, reading, now] = process.argv.slice(2).map(value => JSON.parse(value));
await recordCloudSessionUsage(session, reading, now);
export {};
