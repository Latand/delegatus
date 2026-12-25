import { isDeepStrictEqual } from "node:util";

const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null));
/** Whether two records read the same once stored: an absent field and an undefined one are one. */
export const plainEqual = (a: unknown, b: unknown): boolean => isDeepStrictEqual(plain(a), plain(b));
