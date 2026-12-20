import { checkTestEntry } from "./isolated-environment";

checkTestEntry("admission preload");
const { admitTestProcess } = await import("./check-admission");
await admitTestProcess();
