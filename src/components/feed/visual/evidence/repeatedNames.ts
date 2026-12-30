/* Small Mermaid texts that would cost the page seconds. */

/* Mermaid texts whose YAML repeats a value by name, ten times a line, so a few
   hundred bytes stand for millions of values (`diagramRepeatsByName`). Read by
   the unit cases and by the browser's safety case. */

const levels = (count: number, indent = ""): string[] => [
  `${indent}l0: &l0 [x]`,
  ...Array.from({ length: count }, (_, at) => `${indent}l${at + 1}: &l${at + 1} [${Array(10).fill(`*l${at}`).join(",")}]`),
];
const frontMatter = (count: number, use: string): string => ["---", ...levels(count), use, "---", "flowchart TD", "A-->B"].join("\n");

export const REPEATED_NAMES: readonly { name: string; source: string }[] = [
  { name: "a front matter title of seven levels", source: frontMatter(7, "title: *l7") },
  { name: "a front matter title of eight levels", source: frontMatter(8, "title: *l8") },
  { name: "a front matter font", source: frontMatter(7, "config:\n  fontFamily: *l7") },
  { name: "a front matter style", source: frontMatter(7, "config:\n  themeCSS: *l7") },
  { name: "a node's label", source: ["flowchart TD", "A@{", ...levels(7, "  "), "  label: *l7", "}", "A-->B"].join("\n") },
  { name: "a node's label opened round a directive", source: ["flowchart TD", "A@%%{init: {}}%%{", ...levels(7, "  "), "  label: *l7", "}", "A-->B"].join("\n") },
  { name: "a participant's alias", source: ["sequenceDiagram", "participant A@{", ...levels(7, "  "), "  alias: *l7", "}", "A->>B: hi"].join("\n") },
];

const sized = (settings: string, grouped: boolean): string => [
  "flowchart TD", ...(grouped ? ["subgraph G[Group title]"] : []), `A-->B@{ icon: "x:y", form: "square", label: "b", ${settings} }`, "B-->C", "A-->C", ...(grouped ? ["end"] : []),
].join("\n");

/** Nodes that ask for a size no reader could use: the length of the lines beside one is what costs. */
export const HUGE_NODES: readonly { name: string; source: string }[] = [100_000, 1_000_000, 10_000_000].flatMap((side) => [true, false].flatMap((grouped) => ["h", "w"].map((key) => (
  { name: `${key} ${side}${grouped ? " in a titled group" : ""}`, source: sized(`${key}: ${side}`, grouped) }
))));
/** The same with its key written so that only YAML reads it: the frame refuses it once it is parsed. */
export const HIDDEN_SIZE = { name: "an escaped h in a titled group", source: sized('"\\u0068": 1000000', true) };
