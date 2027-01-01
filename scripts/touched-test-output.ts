export function singleTestLine(value: string): string {
  const escapes: Record<string, string> = { "\r": "\\r", "\n": "\\n", "\u2028": "\\u2028", "\u2029": "\\u2029" };
  return value.replace(/[\r\n\u2028\u2029]/g, character => escapes[character]!);
}

export const incompleteComparisonCount = (output: string): number => {
  const reports = [...output.matchAll(/^touched-tests: warning: ([1-9]\d{0,5}) files? still incomplete after whole-file retry$/gm)];
  return reports.reduce((total, report) => total + Number(report[1]), 0);
};

export const isSafeIncompleteTestPath = (file: string): boolean => file.length <= 512 && !file.startsWith("/")
  && !file.split("/").some(part => !part || part === "." || part === "..") && !/[\\\r\n\0]/.test(file);

export const incompleteComparisonFiles = (output: string): string[] => [...new Set([...output.matchAll(
  /^touched-tests: warning: (.+) remained incomplete after the longer whole-file retry; any unjudged tests were omitted$/gm,
)].map(match => match[1]!))].slice(0, 32);

// Read the runner's own records and the explicit forms used when a worker
// wraps a teardown exception. Ordinary test names are free-form.
export function ownedTestCleanupRefusal(output: string): string | undefined {
  const marker = /(?:^|[:;]\s+|<[\w-]+ error> +|\\[rn])\[?(?:owned runner: (?:surviving owned processes:|could not record surviving owned processes|missing cleanup receipt|(?:portable|budget) cleanup failed:)|owned test (?:scope )?children survived teardown:|owned test child (?:guardian(?:: surviving owned processes:|: ledger ends with an unfinished line| could not end an owned process)|survived the final identity check)|owned runner guardian exceeded cleanup deadline)/;
  return output.split("\n").map(line => line.trim()).find(line =>
    !/^(?:\((?:pass|fail|skip)\)|(?:PRE-EXISTING|FLAKY|FIXED|REMOVED\/SKIPPED|Base diagnostic|Diagnostic) )/.test(line)
    && marker.test(line));
}
