/** Whether one occurrence, as a half-open range of the text, is allowed. */
export type ExemptOccurrence = (start: number, end: number) => boolean;

function hasOccurrence(text: string, value: string, exempt: ExemptOccurrence): boolean {
  for (let start = text.indexOf(value); start >= 0; start = text.indexOf(value, start + 1)) {
    if (!exempt(start, start + value.length)) return true;
  }
  return false;
}

// Search UTF-16 code units, as String.includes does. No literal in a sorted
// bucket is a prefix of another. Matching the shorter literal already covers
// every occurrence of a longer literal starting with it. An exempted range
// breaks that: it can hold the shorter literal and end inside the longer one,
// so a search with exemptions reads every occurrence of every literal.
export function compilePrivacyLiterals(values: readonly string[]) {
  if (!values.length) return (_text: string, _exempt?: ExemptOccurrence) => false;
  const sorted = [...new Set(values)].sort();
  // For a small policy, the native searches avoid a slice per source position.
  if (sorted.length <= 8) return (text: string, exempt?: ExemptOccurrence) => sorted.some(value => exempt ? hasOccurrence(text, value, exempt) : text.includes(value));
  const width = sorted.reduce((length, value) => Math.min(length, value.length), 4);
  if (!width) return () => true;
  const buckets = new Map<string, string[]>();
  let previous: string | undefined;
  for (const value of sorted) {
    if (previous !== undefined && value.startsWith(previous)) continue;
    const prefix = value.slice(0, width);
    const bucket = buckets.get(prefix);
    if (bucket) bucket.push(value);
    else buckets.set(prefix, [value]);
    previous = value;
  }
  return (text: string, exempt?: ExemptOccurrence) => {
    if (exempt) return sorted.some(value => hasOccurrence(text, value, exempt));
    for (let start = 0; start <= text.length - width; start++) {
      const bucket = buckets.get(text.slice(start, start + width));
      if (!bucket) continue;
      let low = 0, high = bucket.length;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        const value = bucket[mid];
        const candidate = text.slice(start, start + value.length);
        if (candidate === value) return true;
        // The ordering of a non-match is decided by the first differing code
        // unit or the end of the source. Prefix removal makes either cut safe.
        if (candidate < value) high = mid;
        else low = mid + 1;
      }
    }
    return false;
  };
}
