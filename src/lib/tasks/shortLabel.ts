/** Count Unicode code points consistently across creation, edits and replay. */
export function validShortLabel(value: unknown, limit: 28 | 32): value is string {
  return typeof value === "string" && value.length <= limit * 2 && !!value.trim()
    && !/[\r\n\u2028\u2029]/.test(value) && Array.from(value).length <= limit;
}
