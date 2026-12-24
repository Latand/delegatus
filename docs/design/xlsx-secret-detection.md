# Secret detection for ordinary spreadsheets

## Requirement

On 2026-11-25 the operator approved splitting this work out of #4484. In
paraphrase: an ordinary spreadsheet with formulas, such as a staffing table
that uses `COUNTIF` and `SUMIF`, must not be stopped as a secret. A real
secret in a spreadsheet must still be caught, whether it is assembled from
cells or computed by a formula. Source: the pinned specification of task
33bbeab2, the operator-approved split of #4484.

The split specification also asks for:

- an independent defensive design;
- a definition of supported input, bounded inspection cost, the outcome
  when inspection is incomplete, and owner confirmation;
- versioned synthetic workbooks, labelled before evaluation, with false
  positives on ordinary workbooks reported separately from missed synthetic
  positive controls;
- the adversarial cases from all four #4484 review rounds as acceptance;
- the validation needed before adoption.

This stage uses no production workbooks, real credentials, bypass
demonstrations or detector edits. The current privacy behaviour stays in
place until the design review resolves the requirements.

The trigger case: on 2026-11-25 an agent sent a staffing table written by a
Python library to the owner's private chat. The detector stopped it as
`document_secret`, class `computed_text`, line 1.

All references are to `main` at `7764344d` unless stated otherwise.

## Decision in brief

The detector asks one question of a workbook: can any spreadsheet program
display text in it that the scan has not read as an independent line? A
workbook gets `computed_text` when one of five closure rules finds a
construct that can do that:

- **R1:** a formula outside a closed set of functions and operators. Three
  forms of text building are inside the set because the scan evaluates them
  exactly: a join of literals and literal cells, a join with a number, and a
  literal selected by a function. Everything else that builds text asks.
- **R2:** a number format that glues letters or digits to a value, or that
  carries a credential label;
- **R3:** a part, relationship, role or extension outside the supported set;
- **R4:** a string that reads as a credential label, in a workbook that has
  formulas;
- **R5:** a number display that could reproduce a known credential of
  numeric shape (digits and number punctuation, of any length) that this
  installation holds.

The recalculation flag (`fullCalcOnLoad`) and cached formula results no
longer decide the outcome. Cached results are still read as text, and the
proof never relies on one to equal what a recalculation produces. Only joins are evaluated, and only joins whose
operands cannot change: string literals, integer literals, and cells that
hold a literal. The cost is linear in the package, and no range is read once
per formula.

Ordinary tables pass: aggregates, lookups, conditions, a full name built
with `B2&" "&C2`, and a total line built with `"Total: "&SUM(D2:D40)`. The
adversarial cases from the four review rounds either ask the owner with the
class `computed_text` (ranges, chains, functions that build text) or report
the specific class of the secret they assemble (a join of literal cells),
with or without the flag. Both outcomes need the owner's confirmation before
the file goes out.

`computed_text` gets its own wording on the owner page. The page names the
sheet position, the cell and the construct from a fixed vocabulary, and shows
no value and no name from the workbook.

## How the detector decides today

The scan is in `src/lib/telegram/bot/documents.ts:582-602` and
`src/lib/telegram/bot/officeDocuments.ts:354-379` and `:597-688`.

- `documentSecret` (`documents.ts:193-223`) matches every ZIP member's bytes
  and every XML part's text. Worksheet cells are read one per line
  (`officeDocuments.ts:192`). Inline strings, cached results (`<v>`),
  comments, defined names and properties are all read. A shared-string cell
  contributes its index; the string itself is read in
  `xl/sharedStrings.xml`.
- The string literals of each formula are joined into one subject, with no
  separator, and read (`officeDocuments.ts:670-675`). The literal sections of
  number formats are read too (`:652-658`). A defined name stays XML element
  text: its quotes stay, `""` escapes stay, and the operators around its
  literals stay.
- `officeDocuments.ts:646` notes `calcPr fullCalcOnLoad`. Since #4832
  (merged 2026-12-06), a workbook is waived when all of its parts are on a
  short name list and hold no `f`, `definedName`, `formula*`, `numFmt`,
  `extLst`, `AlternateContent` or external relationship (`:342-348`,
  `:371-378`). Otherwise `documents.ts:595` reports
  `{ secretClass: "computed_text", line: 1 }`, and `:601` turns it into a
  `document_secret` warning that the owner may confirm.

Consequences:

1. **Ordinary Python-written workbooks ask the owner.** A workbook from a
   writer that sets the flag by default asks the owner when it holds any
   formula or custom number format. The earlier lane recorded that openpyxl
   3.1.5 and XlsxWriter 3.3.4 write `fullCalcOnLoad="1"` by default. The
   integration test quotes the openpyxl form
   (`src/lib/mcp/telegramOfficeDocuments.integration.test.ts:100-106`). Those
   releases were not re-read for this design. This is the reported false
   positive.
2. **A workbook without the flag never gets `computed_text`**
   (`officeDocuments.ts:378`). Its cached results are trusted to be what a
   program shows. A writer that stores no result, or a placeholder,
   leaves the displayed text unread. The round-3 record shows XlsxWriter
   writing `<v>0</v>` as the placeholder. The retained round-3 output shows
   the base sending every chained and range-joined split secret with no
   warning when the flag is absent. Round 4 reports the same for seven
   function-built forms. #4832 changed only flagged workbooks, so by code
   reading the same holds at `7764344d`.
3. **A literal is read in a context a selecting formula does not produce.**
   A closed formula such as `IF(A1>0,"x","y")` shows one literal alone in a
   cell. The scan reads the literals of that formula joined into one
   subject. The header patterns anchor at a line start
   (`documents.ts:179-182`, `AUTHORIZATION_LINE` and `COOKIE_LINE`), and the
   assignment rule checks that a value stands at the end of its line or
   before the next assignment (`documents.ts:293-331`). A literal that is a
   header, or a `key: value` pair, can therefore match alone and miss in the
   join: the join puts another literal's text before the header, or prose
   after the value. A defined name has the same defect, because its quotes
   and operators sit around the literal.
4. **The owner page reads `computed_text` as a secret.**
   `src/lib/telegram/bot/fileConfirmationContract.ts:149-153` has no entry
   for it, so the heading at `:205` says the file looks like it holds a
   secret. The reason ends with "line 1", which tells the owner nothing.
5. **The round-3 record holds a benign control that the attempted narrowing
   left clean.** It is a staffing workbook with a name join, `SUM` and `IF`.
   It was clean on the base without the flag and on the attempted head with
   either flag. The approved split asks for such a workbook to pass, so the
   design treats it as a false-positive control, not as a known limit.

## What the four review rounds showed

| Round | Head | What escaped or misfired |
|---|---|---|
| r1 | `2809406e` | Joins over a range (`CONCAT` and `TEXTJOIN` over two cells) and an `&` join across two sheets escaped the formula reading. |
| r2 | `80abdb633` | A join through an intermediate formula cell with no cached result escaped. Charging each formula for every range it names flagged a staffing table with one `COUNTIF` or `SUMIF` per row at 500 rows; 300 rows passed. |
| r3 | `08694c9e` | Chains through cells holding the `<v>0</v>` placeholder escaped, because the stored result was trusted. |
| r4 | `c642b5c8` | Text built by a function escaped: `SUBSTITUTE`, `CHAR`, `MID`, `INDIRECT`, defined names and shared-formula dependents. The premise that the only unread text is text joined from cells was false. |

Each attempt approximated what a formula computes and treated the
approximation as the displayed text. Every gap in the approximation (a
range, a chain, a stale cache, a function) became a miss. This design makes
two changes. It evaluates nothing except a join whose operands cannot change,
and it admits a formula only when every text it can show is a string the scan
read as an independent line.

## Threat model and guarantee

**What is protected.** A credential that the detector recognises in a text
file (the `documentSecret` classes) must not reach a Telegram chat inside a
spreadsheet without the owner's confirmation. That includes a credential
that a spreadsheet program shows only after it computes formulas.

**Assumption.** Any program that opens the file may recalculate any formula
at any time: on load, on edit or on request. The flag and the cached results
do not limit this. The design takes no position on what a particular program
does on load. A program applies each formula with the meaning the file
gives it; a program that reads a legacy formula as a dynamic array is
outside the assumption (see "Residual risks").

**Independent lines.** The guarantee rests on a list of the values a cell can
show and on how each one is read. The next section defines the list.

**Guarantee (v1).** Take a workbook within the supported input that the
detector reports nothing for. After any recalculation, every text that a
program can display in a cell is one of:

- a string the scan read as an independent line (the list below);
- the result of an exact join, which the scan evaluated and read as a line;
- a number, boolean or error, shown through a number format that adds no
  letter or digit next to it, on an installation that holds no known value
  of numeric shape (R5). The shape, not the length, decides: a padded
  display is longer than the 15 significant digits a number carries.

In addition, no workbook with formulas holds a string that reads as a
credential label. Each displayed string therefore meets the detector exactly
as it did when it was scanned on its own line.

**What "caught" means.** Either the specific class (`api_token`,
`url_credentials` and so on) when the text scan sees it, or `computed_text`
with the owner's confirmation when the closure rules cannot rule it out.

**Outside the guarantee.** These are outside it for text files and images
too: text that the reader must decode, reverse or assemble by eye, and text
inside images. Field results in `.docx` and `.pptx` are also outside it;
see "Residual risks".

## Independent lines

The proof of R1 needs one set of strings, called V. Every string in V is
matched on a line of its own, with nothing before or after it on that line.
Three of the sources below are new readings. They exist because the joined
reading of `officeDocuments.ts:670-675` changes the context of a literal
(consequence 3 above). The joined reading stays, because it only adds
matches.

| Source of a displayed string | The independent value | Reading | Reading is incomplete when |
|---|---|---|---|
| Shared string | The display text of one `si`: its runs joined, phonetic guides left out | Existing: each `si` ends a line | Never |
| Inline string | The display text | Existing | Never |
| Cached result `<v>` | The stored text | Existing: each cell ends a line. The proof treats it as one more member of V. It does not assume the stored text equals the computed value | Never |
| String literal in a cell formula, array formula or shared master | The literal decoded (`""` becomes `"`) | **New:** one line per literal | The lexer is in doubt; a literal is longer than 255 characters; the formula is longer than 8,192 characters |
| String literal in a defined name | The literal decoded | **New:** one line per literal, taken by the same lexer | The lexer is in doubt; the expression is longer than 8,192 characters |
| String literal in an array constant, `{"a","b"}` | Each element | **New:** one line each | The lexer is in doubt |
| Item of a validation list literal | Each comma-separated item of a `formula1` literal | **New:** one line per item | The quoting does not split cleanly |
| Result of an exact join (R1b) | The concatenation | **New:** one line, evaluated | A cap is reached (see "Bounded cost") |

The two limits, 8,192 characters per formula and 255 characters per text
value in a formula, are Excel's published limits. A file that exceeds them
was not written by Excel, and the lexer treats it as unreadable.

When the reading is incomplete for a formula or defined name, the formula is
not closed and the owner is asked (rule `unreadable`). The text scan itself
is complete in that case.

The new readings add each literal once more to the scanned text. The extra
volume is at most the formula text that is already read, so the scan stays
linear (see "Bounded cost").

### Matching independent lines against known values

The known-provider matcher enumerates the live account data and loads the
retained records on every call (`providerSecretRedaction.ts:244-256,
298-313`), and `documentSecret` calls it on each subject
(`documents.ts:193-223`). The existing scan calls it once per package part.
The new lines cannot do the same, because W7 holds tens of thousands of them.
The scan therefore splits the work:

- **Distinct lines only.** V is a set. A string that was already read is not
  read again, so a table that repeats `IF(A2>0,"Yes","No")` on 50,000 rows
  reads two lines. The proof is unaffected, because membership in V is by
  value.
- **Patterns per line, known values once.** `documentSecret` is split into
  its pure pattern part (every rule before the known-provider test) and the
  known-value test. The pattern part runs on each distinct line alone, which
  is what keeps the anchors and end-of-value checks correct. The known-value
  test runs once per inspection, on all distinct lines joined with U+0000.
  The matcher compares substrings, so the separator can add a hit only when a
  known value itself holds U+0000, and an extra hit asks the owner. It can
  never hide one.
- **One snapshot per inspection.** The inspection builds one
  `KnownValueSnapshot` at first use: the live values, the retained records,
  the key and the lookup tables by length. The independent-line pass and R5
  both read that snapshot, and nothing rebuilds it inside the inspection. It
  exposes two functions, `offset(text)` and `mayDisplayAsNumber()`. Neither
  returns a known value.
- **Bounds.** The snapshot accepts at most 4,096 retained records (the
  existing retention limit, `providerSecretRedaction.ts:40, 76`) and at most 128
  distinct lengths, which keeps its lookup tables under 8 MiB. The pass counts
  work units, one per character of the joined text for each distinct length.
  The total is known before the pass starts, and a pass above 200,000,000
  units is refused without running. A typical state of 3 lengths and 10 MB of
  distinct literals costs 30,000,000 units.
- **When matching cannot finish.** A snapshot beyond its bounds, a pass
  beyond its unit cap and a matcher error other than unreadable records give
  `computed_text`, rule `budget`. The owner may confirm: the pattern part
  finished, and only the known-value comparison of the new lines is unknown.
  Unreadable records stay a hit, as `documents.ts:216-219` has them. The
  per-part calls of the existing scan are unchanged.

## Supported input

- **Types:** `.xlsx`, and SpreadsheetML packages embedded in `.xlsx`,
  `.docx` or `.pptx`, as today.
- **Structure:** everything the current inspector accepts
  (`officeDocuments.ts:60-134`): 20 MB expanded across all levels, 4096
  entries, two nesting levels, strict XML and encodings, and no OLE object,
  ZIP64, encryption or archive comment. A package outside these limits stays
  `document_invalid`, with no owner override.
- **Formulas:** at most 8,192 characters each, string literals of at most 255
  characters, nesting of at most 64 levels. A formula outside these limits is
  unreadable (rule `unreadable`) and asks the owner.
- **Ordinary workbook:** one that passes with no warning. Its parts,
  relationships and roles are on the v1 lists (R3), its formulas are closed
  (R1), its number formats pass R2, it holds no credential label when it has
  formulas (R4), and R5 finds no known credential of numeric shape.
- **Sizes:** the corpus size classes below. The design adds no size limit
  beyond the existing structural bounds and the analysis caps in "Bounded
  cost".

## Design

The rules run in one pass over each XML part, plus a second resolve step
described under R1b. The existing SAX pass over each XML part
(`officeXmlTextInspection`) already sees every element. It gains per-part
facts, which `inspectOfficePackage` aggregates per package prefix, as #4832
already does for its literal waiver.

The text scan keeps everything it reads today. The new readings of
"Independent lines" add lines to it, and no existing line is removed.

### R1: formulas must be closed

**Where formulas live.** These are all classified the same way, in every XML
part of a SpreadsheetML package, inside every markup-compatibility branch:

- cell formulas `f`, including array formulas and shared masters and
  dependents;
- the text of `definedName`;
- conditional-formatting `formula` elements, and `cfvo/@val` when its type is
  `formula`;
- data-validation `formula1` and `formula2`;
- table `calculatedColumnFormula` and `totalsRowFormula`;
- `xm:f` inside `extLst` (namespace
  `http://schemas.microsoft.com/office/excel/2006/main`).

**What a closed formula holds.** A lexer must consume the whole formula and
find only these tokens:

- **literals:** numbers, strings, booleans, error constants and array
  constants;
- **references:**
  - cells and ranges, with or without `$`;
  - whole rows and columns;
  - sheets of the same workbook, quoted or not, including 3-D spans;
  - defined names and structured table references;
  - the reference operators: range `:`, union `,` and intersection (a
    space);
  - the spill operator `#` and implicit intersection `@`;
- **operators:** `+ - * / ^ %` and the comparisons `= <> < > <= >=`;
- **calls** to functions on the closed list, after `_xlfn.` and
  `_xlfn._xlws.` are stripped;
- **exact joins** (R1b): the `&` operator, `CONCAT` and `CONCATENATE`, only
  in the form R1b defines.

**What is not closed.**

- the `&` operator, `CONCAT` and `CONCATENATE` outside an exact join;
- a call to any other name: user-defined, `_xludf.`, the `LAMBDA` family,
  and functions that are new or unknown;
- a reference to another workbook (a `[` before a sheet or a name, or a `[`
  inside a quoted sheet prefix) and a DDE link (`|`);
- any character the lexer does not recognise;
- a formula, literal or nesting depth beyond the limits under "Supported
  input".

Some constructs need their own rule:

- A shared-formula dependent takes the classification of its master (the
  same `si` on the same sheet). A dependent without a master is not closed.
- A defined name whose name equals a listed function is not closed.
- A data-table formula (`t="dataTable"`) is not closed in v1.

The lexer runs on the XML-decoded text and must match Excel's quoting
exactly:

- strings in `"…"`, with `""` as the escape;
- sheet names in `'…'`, with `''` as the escape;
- no backslash escapes.

The lexer fails closed. Whenever it is in doubt, the formula is not closed.

**Closed list v1.** The list is versioned in code as `closed-functions@1`,
with a reason for each entry. Category N functions return a number, boolean
or error for every input:

`SUM`, `SUMIF`, `SUMIFS`, `SUMPRODUCT`, `PRODUCT`, `COUNT`, `COUNTA`,
`COUNTBLANK`, `COUNTIF`, `COUNTIFS`, `AVERAGE`, `AVERAGEIF`, `AVERAGEIFS`,
`MIN`, `MINIFS`, `MAX`, `MAXIFS`, `MEDIAN`, `LARGE`, `SMALL`, `RANK`,
`RANK.EQ`, `SUBTOTAL`, `ROUND`, `ROUNDUP`, `ROUNDDOWN`, `MROUND`, `INT`,
`TRUNC`, `ABS`, `MOD`, `CEILING`, `CEILING.MATH`, `FLOOR`, `FLOOR.MATH`,
`POWER`, `SQRT`, `DATE`, `TIME`, `YEAR`, `MONTH`, `DAY`, `HOUR`, `MINUTE`,
`WEEKDAY`, `EDATE`, `EOMONTH`, `DATEDIF`, `DAYS`, `NETWORKDAYS`, `WORKDAY`,
`YEARFRAC`, `TODAY`, `NOW`, `ROW`, `ROWS`, `COLUMN`, `COLUMNS`, `LEN`,
`FIND`, `SEARCH`, `VALUE`, `EXACT`, `MATCH`, `XMATCH`, `ISBLANK`,
`ISNUMBER`, `ISTEXT`, `ISNONTEXT`, `ISLOGICAL`, `ISERROR`, `ISERR`, `ISNA`,
`AND`, `OR`, `NOT`, `TRUE`, `FALSE`, `N`, `NA`.

Category S functions return one existing value unchanged:

`IF`, `IFS`, `IFERROR`, `IFNA`, `SWITCH`, `CHOOSE`, `INDEX`, `VLOOKUP`,
`HLOOKUP`, `XLOOKUP`, `LOOKUP`, `FILTER`, `SORT`, `SORTBY`, `UNIQUE`,
`TRANSPOSE`.

**Why closed formulas cannot show unread text.** Let V be the set of strings
the scan reads as independent lines (the table above), together with every
number, boolean and error. Before any recalculation, every cell holds a value
in V, because a formula cell holds its cached result, which is read as a line.
A recalculation step applies a closed formula to values in V:

- an N function, an arithmetic operator or a comparison returns a number, a
  boolean or an error;
- an S function, unary plus or a reference returns one of its inputs
  unchanged;
- a literal is in V;
- an exact join returns a string that the scan evaluated and read as a line,
  so it is in V.

So after any number of steps, in any order and with any cycles, every cell
value is in V. A string in V is shown whole, and was matched on a line of
its own. Three other things can change what is displayed: formatting (R2 and
R5), content outside the cell grid (R3) and new neighbours (R4).

#### R1b: exact joins

A join is exact when the scan can compute every character it shows without
reading a value that a recalculation can change. The scan then evaluates it,
and nothing else, and reads the result.

**Shape.** A join chain is a maximal run of operands separated by `&`, or the
argument list of `CONCAT` or `CONCATENATE`. Its neighbours must be the start
or end of the formula, `(`, an argument separator, or a comparison operator.
A chain has at most 32 operands. Any other neighbour (an arithmetic
operator, a parenthesised sub-expression) makes the join inexact.

**Operands.** Each operand is one of:

- a string literal;
- an integer literal in canonical form (`0`, or an optional minus sign, a
  nonzero digit and at most 14 more digits);
- a reference to one cell, with or without `$`, on the same sheet or on a
  sheet of the workbook that `workbook.xml` resolves, and that cell is a
  literal cell with one definition (below);
- a call to a category N function, whose text is a number, boolean or error.
  This is a numeric segment.

A range, a defined name, a structured reference, a call to an S function, a
nested join in parentheses and any other expression make the join inexact.

**Literal cell.** A cell that holds a shared string, an inline string or an
integer in canonical form (cell type `s`, `inlineStr`, or a number), has no
`f`, and lies outside every `ref` of an array or dynamic-array formula in the
package. A cell that holds a formula, a boolean, an error or a number outside
the canonical form is not a literal cell. A join never reads the cached
text of a formula cell, because a recalculation can replace it.

**One definition.** A reference resolves only to a coordinate that the
worksheet part defines exactly once, outside every markup-compatibility
element (`AlternateContent`, `Choice`, `Fallback`). The display reader models
the first supported `Choice` and the `Fallback`
(`src/lib/telegram/bot/officeDocuments.ts:471-478`), and a program shows one
branch. Two branches can hold different literals at one coordinate, and each
operand then matches alone while the assembled results differ. A coordinate
with a definition inside a branch, or with two definitions, is not a literal
cell, and the join is inexact. The scan does not enumerate branch-consistent
results, because the number of combinations grows with the number of
branches, and an inexact join asks the owner. A sheet name resolves only
through a `sheet` element of `workbook.xml` that lies outside every branch and
names a unique sheet. A join that itself lies in a branch is classified like
any other, with its operands resolved under the same rule.

A **blank cell** is an operand with the value `""` only when the package has
no spill marker: no `t="array"` formula, no `cm` attribute on a cell, no `#`
operator and no call to `FILTER`, `SORT`, `SORTBY`, `UNIQUE` or `TRANSPOSE`.
With a marker, a spill could fill the blank cell after a recalculation, so
the join is inexact.

**Defined names and validation or format formulas.** Relative references
change meaning with the active cell, so a chain in a defined name, in a
conditional-format formula or in a data-validation formula may use literals
and integer literals only. A cell operand makes it inexact.

**Shared formulas.** A dependent takes its master's chain with every relative
reference shifted by the dependent's offset from the master. A reference that
leaves the grid makes the join inexact. The dependent is evaluated like any
other cell of the chain.

**Evaluation.** The scan builds the joined text segment by segment. Integer
operands print as decimal digits. The scan reads the whole text as one line.
When an operand string has leading or trailing whitespace, the scan reads a
second line with each operand's edge whitespace removed, because programs
differ in whether they keep it.

**Numeric segments and glue.** A numeric segment shows digits, a sign, a
separator, an exponent, `TRUE`, `FALSE` or an error word. Its text depends on
a recalculation, so the scan reads the join with a fixed probe in its place:
`1234567890123.45`. The probe serves the detector's patterns. Three
conditions keep a numeric segment from completing a pattern or a known value:

1. **Known-text runs.** A **known-text run** is a maximal run of adjacent
   known operands (literals, integers and literal cells). A run that touches
   a numeric segment must end (before the number) or start (after it) with a
   whitespace character, unless the whole run holds no ASCII letter, digit or
   `_`. The test applies to the run, because `"ab"&"-"&SUM(x)` shows `ab-`
   next to the number, and each operand alone would pass. A join that violates
   this is inexact, because a literal glued to digits can complete the
   whole-token patterns (`ghp_` followed by a 36-character body whose last
   characters come from the number). This is the R2 condition 2 applied to a
   join.
2. **Separated segments.** Two numeric segments are separated by a known-text
   run that holds whitespace. Adjacent numeric segments, or segments
   separated only by punctuation, make the join inexact, because digits could
   then build a text of any length.
3. **Known values.** The text of one numeric segment has at most 24
   characters (15 significant digits, a sign, separators and an exponent). By
   conditions 1 and 2 it meets its neighbours only across whitespace or
   punctuation. A known value that such a join can contain therefore holds a
   whitespace-delimited token of numeric shape, which R5 defines. In S0 the
   installation holds none, and the join passes. In S1 R5 asks for every
   workbook that holds a formula, so a join with a numeric segment asks too.

**What the scan reads.** The scan matches the known text of the join with
the detector. A hit is reported with its specific class. It then matches the
probe version. A hit that exists only with the probe is reported as
`computed_text`, rule `label` (a label such as `"Password: "&A2` before a
number).

**Reporting.** An inexact join, a glued join and a join over a cap are
`computed_text`, rule `formula`, construct `&` or the function name.

**Caps.** Per package: 200,000 operand references and 8 MiB of join output.
A package beyond a cap is `computed_text`, rule `budget`. Matching the join
results against known values uses the shared snapshot and its unit cap (see
"Matching independent lines against known values").

**Resolve step.** The first pass records, per join chain, its operand
references, and per sheet the rectangles of array formulas and the spill
markers. When the package has at least one join with a cell operand, a second
pass over only the worksheet parts reads the cells that the joins name and
nothing else. For each named coordinate it counts the definitions and notes
whether any lies inside a markup-compatibility element, which is what the
one-definition rule needs. The second pass costs one more parse of those sheets, which
the cost gate measures (see "Bounded cost").

**What stays outside.** A chain through a formula cell (`=D2&E2` where `D2`
holds a formula), a range operand, a call to an S function, `TEXTJOIN`,
`TEXT`, `SUBSTITUTE`, `CHAR`, `MID`, `INDIRECT` and a defined name are all
inexact or not closed. Each of these was an escape in a review round, and
each asks the owner.

#### R1c: literals are read standalone

Every string literal that a closed formula, a defined name, an array constant
or a validation list can select is read as a line of its own, decoded, as the
table under "Independent lines" lists. This is what lets the proof say that a
selected literal meets the detector in the same context as a literal cell. The
construct name in a warning comes from a fixed vocabulary (see "Outcomes"),
and the workbook never contributes a string to it.

### R2: number formats must not glue text to a value

R2 applies to `numFmt` definitions in `styles.xml`, both for cell formats and
for `dxf` formats, and to `numFmt` inside `extLst` `dxf` entries. Built-in
formats (a `numFmtId` below 164 with no definition) pass: their literal text
comes from the locale, so the sender cannot choose it. A format code longer
than 1,024 characters is unreadable and asks the owner.

The format code is lexed into sections. Each section holds two kinds of
piece:

- **value placeholders:** digit placeholders, `@`, date and time codes, and
  `General`;
- **displayed literal text:** quoted text, `\`-escaped characters, the text
  of `[$text-locale]`, the `*` fill character, and any character the lexer
  does not know as a code.

`_x` padding counts as whitespace. A format passes when every section meets
all three conditions:

1. In a section that contains `@`, no literal run contains an ASCII letter,
   digit or `_`.
2. In any other section, a literal run that contains an ASCII letter, digit
   or `_` is separated from every value placeholder by at least one
   whitespace literal.
3. No literal run passes the credential-label test (R4).

**Why.** Six detector patterns contain no whitespace:

- the token families;
- the bot token;
- the JWT;
- the URL userinfo;
- the assignment value;
- the known provider credential.

A value can therefore join such a pattern only through a literal glued to
it. The patterns that do span whitespace are the assignment key, `Bearer`,
the authorization and cookie lines, and the private-key header. A number or
date cannot supply the body these patterns need, and the label test covers
their leading text. A `@` section shows a cell's whole text, which can be
any length, so it gets the strict condition 1. The known provider credential
is the exception to the argument that a number supplies no body: it matches
any retained string, digits included, and R5 covers it.

**Examples.** These formats pass:

- built-in formats;
- `0.0`, `#,##0.00`, `dd.mm.yyyy` and `0%`;
- a currency code or Cyrillic currency word separated from the number by a
  space;
- `#,##0.00\ [$₴-422]`;
- the accounting formats that use `_-`.

These ask the owner:

- a letter glued to a digit placeholder, as in a quarter label `"Q"0`;
- a token prefix quoted next to `@`;
- a quoted credential label before a digit placeholder.

### R3: only content the rules understand

Each SpreadsheetML package must meet six conditions. Content types and
relationship types are checked together with the root element of the part, so
a part cannot be declared under one role and used as another.

**1. Roles.** Each part has one role. The table lists, for each role, the
relationship type that reaches it, the part that may hold that relationship,
the content type and the root element (namespace and local name). The build
copies the exact type and content-type strings from ECMA-376 Part 1 and
[MS-XLSX] and lists each one in code.

| Role | Reached from | Root element | Extra check |
|---|---|---|---|
| Workbook | package root (`officeDocument`) | `workbook` | One part; not a macro-enabled or template variant |
| Worksheet | workbook, relationship `worksheet` | `worksheet` | |
| Shared strings | workbook | `sst` | |
| Styles | workbook | `styleSheet` | |
| Theme | workbook | `theme` | |
| Calculation chain | workbook | `calcChain` | |
| Sheet metadata | workbook, `sheetMetadata` | `metadata` | Only the elements of the dynamic-array profile (below) |
| Comments | worksheet | `comments` | |
| Threaded comments | worksheet | `ThreadedComments` | |
| Persons | workbook | `personList` | |
| Table | worksheet | `table` | |
| VML drawing | worksheet, `vmlDrawing` | VML root | Every `ClientData` object is a note |
| Printer settings | worksheet or workbook | none (binary) | Content type and relationship agree; never parsed |
| Image | VML drawing | none (binary) | PNG or JPEG signature |
| Core, extended and custom properties | package root | `coreProperties`, `Properties` | |
| Custom XML item and its properties | workbook | any | Read as text by the scan; no spreadsheet element may reference it |
| Relationships, content types | package bookkeeping, not reached by an edge (condition 4) | `Relationships`, `Types` | Checked as condition 4 states |

**2. Agreement.** For each part reached by a relationship, the relationship
type, the content type and the root element must all name the same role. The
content type comes from `[Content_Types].xml`, with an override taking
precedence over the extension default. A part with no content type, a part
whose three sources disagree, and a relationship that a part of the wrong
role holds (a `comments` relationship from a workbook part) each ask the
owner.

**3. References from XML.** An element that carries `r:id` must reference a
relationship of the type that element expects: `tablePart` a table,
`legacyDrawing` a VML drawing, `hyperlink` a hyperlink, and `sheet` a
worksheet. A `sheet` that points at a chart sheet, a dialog sheet or a macro
sheet is unsupported content. A mismatch asks the owner.

**4. Reachability and bookkeeping.** The package holds two kinds of part.

- **Document parts** are every part except the bookkeeping parts below.
  Reachability starts at the package root. `_rels/.rels` names the first
  parts, and each part reached adds the targets of its own `.rels`. Every
  document part must be reached by at least one relationship from a part that
  was itself reached. A part nothing points at, a relationship held by a part
  of the wrong role and a missing internal target ask the owner. External
  targets are allowed only for hyperlinks.
- **Package bookkeeping** is `[Content_Types].xml` and the relationship parts.
  Nothing points at them, and they need no content type of their own beyond
  the `rels` default. `[Content_Types].xml` must have the root `Types` and no
  duplicate `Default` extension or `Override` part name, and every `Override`
  that names a package part takes part in agreement (condition 2). A `.rels`
  part must sit beside the part it describes (`xl/_rels/workbook.xml.rels`
  describes `xl/workbook.xml`, and `_rels/.rels` the package), and that part
  must exist. A `.rels` part for a missing part and a duplicate relationship
  `Id` in one `.rels` ask the owner.

The minimal package in `src/lib/telegram/bot/officeDocuments.fixture.ts:95-115`
holds a workbook and one worksheet with their content types and relationships.
Styles and shared strings are optional, so it passes. A package with a
`styles.xml` that no relationship reaches asks, and so does one whose content
type for it is the generic `application/xml`, which disagrees with the
`styleSheet` root. The integration fixture at
`src/lib/mcp/telegramOfficeDocuments.integration.test.ts:139-149` appends a
styles part in exactly that state, so its unmodified bytes ask under R3 even
though R2 passes `0.0`. A normalized successor adds the styles content type
and a workbook relationship, and it is the benign send case (see "Test
expectations that change").

**5. Elements.** Every worksheet and workbook element is on the schema list
that the code carries. The known computing elements are not supported:
`scenarios`, `dataConsolidate`, `oleObjects`, `controls`,
`externalReferences`, `pivotCaches` and `functionGroups`. Attributes of the
ignorable namespaces `x14ac`, `xr`, `xr2`, `xr3` and `x15ac` pass. An element
in any other namespace that holds text, outside a listed extension, asks.

**6. Extensions.** Each `ext` carries a `uri`. It passes when its `uri` is
on the supported list, every descendant element is on that entry's element
set, text appears only in the elements the entry names, and no part is
referenced that the roles do not support. The v1 list:

| Family | Carried element | Text allowed in | Notes |
|---|---|---|---|
| Dynamic-array metadata (`futureMetadata` in the metadata part, with `xda:dynamicArrayProperties`) | the `xda:dynamicArrayProperties` entry of `futureMetadata` | none; attributes only | Pairs with the `cm` attribute on cells and the metadata part |
| x14 data validations | `x14:dataValidations` | `xm:f`, `xm:sqref` | `xm:f` goes through R1 |
| x14 conditional formatting | `x14:conditionalFormattings` | `xm:f`, `xm:sqref` | `xm:f` goes through R1; any `dxf` goes through R2 |
| x14 sparkline groups | `x14:sparklineGroups` | `xm:f`, `xm:sqref` | |

Each family is keyed in code by the `uri` string that [MS-XLSX] assigns to its
carried element. The code, not this document, holds the string: the
publication privacy gate refuses identifier-shaped literals in documents. The
label commit checks every string against the specification text before the
corpus freezes, and a wrong string fails the benign extension controls. An `ext` with an unlisted `uri`,
an unlisted descendant, text in an unnamed element or no `uri` asks the owner.
Markup-compatibility branches are inspected in full.

Everything else is unsupported in v1, including:

- pivot tables and pivot caches;
- charts, drawings and chart sheets;
- dialog and macro sheets;
- external links, connections and query tables;
- slicers and timelines;
- rich data and the data model;
- revisions, controls and web extensions;
- unknown types.

### R4: no credential label in a workbook with formulas

When a package has at least one formula, R4 tests every string that can be a
cell value: shared strings, inline strings, cached results, formula string
literals, defined-name literals, validation list items and exact join results.

**The label grammar.** R4 takes its grammar from the detector and writes none
of its own. The detector's assignment rule reads a run of 1 to 128 characters
from `[\w.-]`, taken at the place where the run starts, then optional
whitespace, `:` or `=`, optional whitespace and a value (`documents.ts:173-176`).
The function `credentialKey` (`documents.ts:268-291`) sorts the run into three
kinds, and R4 calls that function, so the two cannot drift apart:

- `named`: the run ends with a credential keyword (`api_key`, `access_token`,
  `refresh_token`, `authorization`, `bearer`, `secret`, `password`, `passwd`,
  `pwd`, `token`, with an optional `_` or `-` inside the two-word forms);
- `continued`: the run goes on past `secret`, `password`, `passwd`, `pwd` or
  `api_key` into a `_` or `-` suffix that does not describe the credential
  (`SECRET_KEY_BACKUP`, `DB_PASSWORD_B64`);
- `loose`: `token`, `authorization` or `bearer` alone, a `token` run with a
  suffix (`ACCESS_TOKEN_X`), or a run whose suffix describes the credential
  (`TOKEN_TYPE`, `PASSWORD_POLICY`). The detector accepts such a key when a
  credential-shaped value follows (`documents.ts:247-256`, `:313-314`), and
  the probe below is one, so a loose key is a label too.

The whitespace on either side of the delimiter is any length and can contain
line breaks. The `Bearer` rule needs `Bearer`, one whitespace character and a
token of at least 12 characters (`src/lib/view/compactText.ts:41`). The header
rules for `Authorization` and `Cookie` read to the end of their own line and
cannot join to a following cell. A string is a **label** when it has one of
the three forms below, because a value in a neighbouring cell could complete
it:

- **key and delimiter:** after trailing whitespace is removed, it ends with
  `:` or `=`, and the text before that delimiter, after optional whitespace
  and one optional closing `"` (the detector strips the quotes of a JSON key
  and no other quote), ends with a run that `credentialKey` sorts as `named`,
  `continued` or `loose`;
- **`Bearer`:** after trailing whitespace is removed, it ends with `Bearer`;
- **leading delimiter:** its first character after leading whitespace is `:`
  or `=`. It can complete a key from the cell before it.

A bare word with no delimiter, such as a column header `Password` or
`API key`, is not a label. The assignment rule needs a delimiter, so a bare
header cannot join a value in the next cell, in a text file or in a workbook.
A literal workbook with such a header passes on `main` today, and an ordinary
table with formulas keeps that behaviour.

**Normalisation and the bounded window.** R4 reads each string once, from the
end. It removes trailing whitespace, then walks back and replaces every run of
whitespace by one space, keeping the 160 characters it meets. The collapse
does not change what the assignment or `Bearer` rules decide, because both
treat any whitespace run alike. A window of 160 characters holds a 128-character
key, a space, a delimiter and a quote, so a key is never cut. A key run that
the window cuts is longer than 128 characters, and the detector does not
treat such a run as a key either. The walk reads each character of the string
once, including a whitespace run of any length, so a key followed by 300
spaces and a colon is found.

**The probe.** R4 runs the detector's own assignment rule and `Bearer` rule on
the window followed by a line break and a probe of 18 letters and digits, so
every rule that checks a value's shape accepts it. A hit that consumes the
probe makes the package `computed_text`, rule `label`. A string with a leading
delimiter counts without a probe. A credential-keyword prefilter keeps the
work linear. It looks for the keyword set above anywhere in the 160-character
window, not only at its end, because a `continued` key carries the keyword
before its suffix. The probe runs with the pure rule functions and never calls the
known-provider matcher, which reads the retained records on each call.

**Why.** Assignments and `Bearer` are the only detector patterns that read
across the line break between cells. A formula can move a value next to a
label, or a label next to a value. A literal reading cannot show which
neighbours a recalculation will produce, so R4 asks the owner whenever both a
label and a formula exist. Ordinary staffing tables hold no such labels.

**The credential-label test.** R2 and R4 share one helper. R2 tests a literal
run followed by the probe on the same line, with the rules that span
whitespace on one line. R4 tests a cell string followed by a line break and
the probe, with the assignment and `Bearer` rules.

### R5: a number display cannot reproduce a known credential

The known-provider matcher accepts any non-empty string, including digits
only, and retained fingerprints of any length. It compares substrings and
applies no entropy test (`providerSecretRedaction.ts:59-74, 231-239,
298-313`). R1 assumes that a closed formula shows a number, and a number
display is not read as text. A closed formula such as `A1*B1`, a padded format
such as `0000000000000000000000000`, and a join of a literal and a numeric
function result can all put such a value on screen after a recalculation.
Excel's 15 significant digits limit what a number carries. They do not limit
the text a display shows, because zeros pad either side of the digits, and
because separated numeric segments in a join can repeat.

**Numeric shape.** R5 does not reason from the length of a known value. A
known value has **numeric shape** when it holds a whitespace-delimited token
(the whole value when it has no whitespace) with all of these properties:

- it has no ASCII letter, except one exponent `E` or `e` between digits, and no
  `_`;
- it has at least one digit;
- its digits, counted from the first non-zero digit to the last non-zero
  digit, number at most 18 (15 significant digits and a three-digit
  exponent). Zeros outside that span add no information, so a value of
  twenty-four characters with nine meaningful digits has the shape.

A token equal to `TRUE` or `FALSE`, or one that starts with `#`, also has the
shape, because programs print those words themselves.

The shape is the right test because of what the other rules already allow.
R2 and the glue rules of R1b keep a letter, digit or `_` of the sender's own
away from the digits of a display, except across whitespace. Whatever a number
display or a numeric segment contributes to a known value is therefore a
whitespace-delimited token of this shape, and the rest of the value is text the
sender wrote and the scan read as a line. A value such as a provider token,
which mixes letters, digits and symbols in one token, cannot be reached by a
number display whatever its length.

**States.** The snapshot (see "Matching independent lines against known
values") answers one question per inspection, never per formula: does this
installation hold a known value of numeric shape?

- **S0, no known value of numeric shape:** R5 passes. This is the state of an
  installation whose credentials are provider tokens.
- **S1, one such value:** a workbook that can display a number the file does
  not spell out asks the owner, rule `known_value`. That is a workbook with a
  formula, or with a cell shown through a number format other than General.
  The reason says that this installation holds a saved credential that a number
  can look like. A workbook with no formula and only General cells still
  sends.
- **Unknown shape:** a record retained before this change holds a length, a
  rolling hash and a MAC, and its content is gone, so the snapshot cannot rule
  its shape out. It answers S1 when the record's length is at most 40. A
  longer old record counts as not displayable, because a display that long
  needs 20 characters or more of padding or punctuation around a numeric
  token, and no provider credential has that shape (see "Residual risks").
- **Unreadable records:** the matcher already treats them as a hit
  (`documents.ts:216-219`), and R5 follows it.

**Recording the shape.** `retainProviderRedactionSecrets` sees the plain value
before it keeps a fingerprint. It computes the shape for each stored form and
writes one optional boolean, `numeric`, into the record. The record reader
(`providerSecretRedaction.ts:36-47`) already ignores fields it does not
know, and it keeps accepting a record without `numeric`, so a record written
by the old code still loads and the version stays 1. A live value is classified
from its content when the snapshot is built. The snapshot reads the flag and
the length. It never reads a value out, and the accessor returns a boolean.

The work is one pass over at most 4,096 records and the live values, once per
inspection. R5 does not change what happens in S0, which is the state the
false-positive gate measures.

### Precedence and reporting

- A specific secret class found by the text scan is reported first.
  `computed_text` is reported after it as a second warning, and the owner
  page shows both.
- `fullCalcOnLoad` and cached results no longer affect the outcome.
- A literal workbook, with no formula, passes as today unless R2, R3 or R5
  finds something.
- The warning is deterministic: the same bytes give the same warning,
  because approvals are bound to the warnings' fingerprints (see "Shared
  paths"). No rule depends on a clock; caps are counters (see "Bounded
  cost").

## Bounded cost

All new work runs inside the existing pass, except one more read of the
worksheet parts that hold join cell operands. Every new structure is bounded
by the bytes that are already inspected (20 MB expanded) or by an explicit
counter.

| Work | Bound |
|---|---|
| R1 lexing | Linear in formula characters. A formula is at most 8,192 characters and a literal 255; no syntax tree is kept. |
| R1 shared formulas | One map entry per master; a dependent costs O(1). |
| R1 ranges | None are read, so `COUNTIF(B:B,B2)` on each row costs what any formula of that length costs. The round-2 problem disappears. |
| R1b joins | At most 200,000 operand references and 8 MiB of output per package; 32 operands per chain. Beyond a cap the package asks the owner (rule `budget`). One more parse of the worksheets that hold cell operands. |
| New literal lines | Each literal is read once more as a line. Extra scan volume is at most the formula literal volume already read. |
| R2 | Linear in the styles part; at most 1,024 characters per format code. |
| R3 | O(1) per part, per relationship and per extension. |
| R4 | One backward pass per string, linear in its length, with a 160-character window and one probe per candidate. At most 100,000 candidate strings per package; beyond that the package asks (rule `budget`). |
| R5 | O(number of retained records), once per inspection, from the shared snapshot. |
| Known-value matching of new lines | Distinct lines only. One snapshot per inspection: at most 4,096 records and 128 distinct lengths. At most 200,000,000 work units for the one joined pass; beyond that the package asks (rule `budget`). |
| Locations | At most three, plus a count. |

Every cap is a counter, never a clock. A clock would give two answers for the
same bytes, and approvals are bound to the answer.

Numeric examples:

- A 1,000-row table with three formulas per row has 3,000 formula texts of
  about 20 characters: 60 KB to lex.
- The worst case within the bound, 20 MB of formula text, takes about 20
  million lexer steps, and at 8,192 characters per formula that is about
  2,500 formulas.
- A shared dependent needs its cell wrapper: `<c r="A2"><f t="shared"
  si="0"/></c>` takes 36 bytes, and one at `XFD1048576` takes 46. The 20 MiB
  bound therefore holds at most about 580,000 dependents, and about 450,000 at
  realistic references. That many cost as many map lookups.
- A full-name join on every row of a 25,000-row sheet uses 50,000 operand
  references, a quarter of the cap.
- A credential label that ends a 10,000-character string, or a key followed
  by 10,000 spaces and a colon, is read in one backward pass.
- A table that repeats one `IF(A2>0,"Yes","No")` on 50,000 rows holds two
  distinct literals, and the known-value pass reads them once.

### Cost gate

The label commit freezes every threshold below in the manifest before any
measurement. Two kinds of threshold exist and neither replaces the other:

- **Absolute budgets** bound one synchronous call and one run's memory. A
  measurement of `main` never raises one. If `main` itself breaches an
  absolute budget on a case, the harness reports a pre-existing breach and the
  campaign stops for the operator, who may bump the manifest version. The
  harness never relaxes a budget. The candidate fails a case when its p95 or
  its maximum exceeds the budget.
- **Relative thresholds** bound the regression over `main` on identical bytes.

A missing measurement or a missing threshold blocks adoption.

**Cases.** Typical sizes S, M, L and XL (see "Corpus"), and these cases that
sit at the limits. Each case is realizable inside the existing structural
bounds, and the manifest pins the structural counts the builder achieved. The
harness reads the counts back from a test-only report of the inspector and
fails the case when a count is below its pinned minimum, or when the case ends
on a path other than the labelled one.

| Case | What it stresses | Pinned minimum and expected path |
|---|---|---|
| XXL | A staffing sheet sized to expand to at least 19 MB, under the 20 MB bound | Expanded size at least 19 MiB. Path: `send` |
| W1 | Dense lexer: formulas of 8,000 characters each, with nesting at 64 levels | At least 2,300 formulas and 18 MiB of formula text. Path: `confirm` for an unclosed construct placed last, so the lexer reads the whole file |
| W2 | Shared dependents on one master | At least 400,000 dependents, which is what fits under 20 MiB with their cell wrappers. Path: `send` |
| W3 | Joins at the cap, and one case just above each cap | At cap: at least 199,000 operand references and 7.5 MiB of output, path `send`. Above: 200,001 references, and separately 8 MiB + 1 byte of output, path `confirm:computed_text:budget` |
| W4 | Short strings that each end with a credential keyword and a colon | 99,000 strings, path `confirm:computed_text:label`; 100,001 strings, path `confirm:computed_text:budget` |
| W5 | A shared string of 30,000 spaces followed by a colon, and 10,000 strings that each hold 1,000 spaces | Counts of both pinned. Path: `send` |
| W6 | A styles part with as many 1,024-character format codes as fit | The achieved count pinned. Path: `send` for glue-free codes |
| W7a | Maximum literal volume, typical state: distinct 255-character literals in formulas, installation state S0 with 3 retained lengths | At least 60,000 distinct literals. Path: `send`, with matcher work units pinned |
| W7b | The same workbook in the maximal state: 4,096 retained records over 128 distinct lengths | Path: `confirm:computed_text:budget`, at the unit cap. Verifies matcher work, peak RSS and call time with the largest supported state |
| W7c | The same workbook with 40 retained lengths and a literal volume sized to land just under the unit cap | Path: `send`. Verifies the call at the highest work the cap lets through |
| W8 | The package at the entry limit: 4,096 parts, with the largest relationship and extension counts | The achieved part, relationship and extension counts pinned. Path: `send` |

**Thresholds.**

| Measure | S | M | L | XL, XXL, W1 to W8 |
|---|---|---|---|---|
| Absolute: one synchronous inspection call, p95 | 150 ms | 400 ms | 1.2 s | 2.0 s |
| Absolute: the same call, maximum | 250 ms | 600 ms | 1.8 s | 3.0 s |
| Absolute: peak RSS growth over `main`, p95 | 16 MB | 16 MB | 32 MB | 64 MB |
| Relative: added time over `main`, median | at most 20%, or 10 ms, whichever is larger | same | same | at most 250 ms |
| Relative: added time over `main`, p95 | at most 30%, or 15 ms, whichever is larger | same | same | at most 500 ms |

The synchronous call is the one the send request makes: `inspectOfficePackage`
and the scan that follows it, with the known-value snapshot build and its one
joined pass included. It is the longest stretch in which the event loop cannot
run. Inspection stays synchronous in the send request, as today
(`documents.ts:162-165`). Moving Office inspection to a worker is deferred; a
failed absolute budget is the trigger for it.

**When a bound is hit.** A counter cap gives `computed_text` with rule
`budget`, and the owner may confirm: the text scan finished, and only the
closure analysis stopped. A structural limit gives `document_invalid` as
today. No inspection returns a partial pass.

**Protocol.**

- Both revisions are checked out as detached worktrees at full commit SHAs
  that the results file records. The runtime is the Bun version pinned in the
  `Dockerfile`.
- The corpus builder runs once. The results file records the SHA-256 of every
  workbook. The harness refuses to run when the two revisions would read
  different bytes.
- Each run is a fresh process with isolated state, home and temp directory.
  Runs alternate between the revisions (`main`, candidate, `main`, and so on)
  after 3 discarded warm-up runs, and there are at least 20 measured runs of
  each per case, so the p95 is the 19th value of 20.
- Each run records the duration of the synchronous call with a monotonic
  clock, and the process's peak resident set (`VmHWM`).
- The machine is quiet before the runs: the one-minute load average is below
  0.5, no other check holds the heavy-command slot, and the gate runner is
  off for these runs. The results record the machine, the kernel, the CPU
  model, the load average and the time.
- Each run also records the structural counts and the matcher work units the
  inspector reports, and the path the case ended on. A count below its pinned
  minimum, a path other than the label, an absolute budget exceeded by any
  single run's maximum or by the p95, a run that errors, a missing case, a
  missing threshold or a relative threshold exceeded fails adoption. The
  harness exits non-zero in each case.

## Outcomes, incomplete inspection and owner confirmation

| Situation | Code and class | Owner may confirm | The owner sees | The agent receives |
|---|---|---|---|---|
| The package cannot be fully parsed (existing limits) | `document_invalid` | no | the existing refusal | the existing message |
| The text scan finds a secret | `document_secret`, its class | yes | as today | `secretClass` |
| R1: a formula outside the closed set, or an inexact join | `document_secret`, `computed_text` | yes | sheet position, cell, construct | `computed` entries |
| R1: a formula or defined name the lexer cannot read | `document_secret`, `computed_text` | yes | sheet position, cell, "unreadable formula" | `computed` entries |
| R1b or R4: a label with a number | `document_secret`, `computed_text` | yes | "label for a password, token or key" | `computed` entries |
| R2: a number format | `document_secret`, `computed_text` | yes | "number format" | `computed` entries |
| R3: unsupported content, role mismatch or extension | `document_secret`, `computed_text` | yes | the kind of content, from a fixed list | `computed` entries |
| R4: a credential label with formulas | `document_secret`, `computed_text` | yes | "label for a password, token or key" | `computed` entries |
| R5: a number display and a known credential of numeric shape | `document_secret`, `computed_text` | yes | the `known_value` sentence | `computed` entries |
| A counter cap, or known-value matching that cannot finish | `document_secret`, `computed_text` | yes | the `budget` sentence | `computed` entries |

An incomplete computation analysis asks for the owner's confirmation. In that
case the text scan is complete, and only the recalculated display is
unknown; the owner can open the file and check it. An incomplete structural
inspection keeps the hard refusal, because then the text itself was not read.

**Contract.** The warning keeps code `document_secret` and class
`computed_text`, which agents and stored confirmations already use.
`DocumentWarning` (`documents.ts:50`) gains two optional fields:

- `computed`: up to three `{ rule, construct, sheet, cell }` entries;
- `computedCount`: the number of locations.

`line` is left out for `computed_text`. The warning's `reason` string is built
from fixed templates and integers only. Each entry has these fields:

- `rule` is one of `formula`, `unreadable`, `format`, `content`, `label`,
  `known_value` or `budget`.
- `construct` comes from a fixed vocabulary: a name on the closed list, a name
  from the list of known functions that build text (`CONCAT`, `TEXTJOIN`,
  `TEXT`, `SUBSTITUTE`, `CHAR`, `MID`, `INDIRECT` and the like), `&`,
  `external reference`, `user-defined function`, `unknown function`,
  `data table`, a content kind, `number format`, `credential label` or
  `saved credential`. A function name that is on neither list, and any
  name the workbook invents, is reported as `user-defined function` or
  `unknown function`, never spelled out.
- `sheet` is an integer: the 1-based tab position that `workbook.xml` and its
  relationships resolve, or `null` when they cannot resolve it.
- `cell` is the cell reference when it matches `^[A-Z]{1,3}[0-9]{1,7}$` and
  lies within the sheet grid. Otherwise the field is omitted.
- When `sheet` is `null`, the entry carries a `where` from a fixed vocabulary
  (`worksheet`, `defined name`, `validation`, `conditional format`, `table`,
  `styles`, `extension`) and a part ordinal, an integer between 1 and 99,999
  that counts parts of the same role in package order. No part name, sheet
  name, defined-name name, function name, cell value or relationship `Id`
  reaches a warning, a stored reason, the owner page or the agent response.

A stored confirmation from before the change (class `computed_text`, line 1,
no `computed` field) renders with the generic wording below.

**Owner page wording.** Formula, unreadable and format reasons name the
sheet position and cell. When the position is unknown, they say "a worksheet",
"a validation rule" and so on, with the ordinal. Content, label, known-value
and budget reasons name the kind or rule only.

| Element | English | Ukrainian |
|---|---|---|
| Heading | Delegatus could not check text this spreadsheet computes | Delegatus не зміг перевірити текст, який обчислює ця таблиця |
| R1 reason | Sheet 2, cell D14 builds text with CONCAT. The result is known only after the spreadsheet recalculates. | Аркуш 2, клітинка D14 будує текст функцією CONCAT. Результат стане відомим лише після перерахунку таблиці. |
| R1 reason, place unknown | Worksheet 3 builds text with a function that Delegatus does not list. | Аркуш 3 будує текст функцією, якої немає у списку Delegatus. |
| Unreadable formula | Sheet 2, cell D14 has a formula Delegatus could not read. | Аркуш 2, клітинка D14 містить формулу, яку Delegatus не зміг прочитати. |
| R2 reason | A number format adds letters or digits right next to a cell's value. | Формат числа дописує літери чи цифри впритул до значення клітинки. |
| R3 reason | The spreadsheet contains a pivot table, whose text Delegatus does not check. | Таблиця містить зведену таблицю, текст якої Delegatus не перевіряє. |
| R4 reason | The spreadsheet has formulas and a cell that reads as a label for a password, token or key. | У таблиці є формули й клітинка, схожа на підпис до пароля, токена чи ключа. |
| R5 reason | This installation holds a saved credential that a number can look like, so Delegatus cannot rule out that the spreadsheet computes it. | У цій інсталяції збережено облікові дані, на які може бути схоже число, тож Delegatus не може виключити, що таблиця їх обчислює. |
| Budget reason | The spreadsheet is larger or denser than the formula check covers. | Таблиця більша або щільніша, ніж охоплює перевірка формул. |
| More locations | …and 12 more places. | …і ще 12 місць. |
| What to do | Open the file and look at these cells before you confirm. | Перш ніж підтвердити, відкрийте файл і перегляньте ці клітинки. |
| Old record | The spreadsheet computes text that Delegatus could not check. | Таблиця обчислює текст, який Delegatus не зміг перевірити. |

**Agent message.** The refusal says where and what, and how to proceed:
write the computed values as plain cells, remove the formula, or ask the
owner to confirm.

## Shared paths

| Path | Role |
|---|---|
| `officeDocuments.ts` `inspectOfficePackage` | Producer of the per-package result. |
| `documents.ts` `loadDocument` (`:587`) | The only caller; turns the result into warnings. |
| `service.ts:1814` | The confirmation path, which collects warnings. Strict callers have no collector and get a refusal. |
| `service.ts:359-405`, `fileConfirmations.ts:20-22` | Approvals and durable owner approvals are bound to `sha256(JSON.stringify(reason))` and to a digest that includes the reasons. A changed warning shape makes an outstanding `computed_text` confirmation ask again once, which is the safe direction. The warning must be deterministic: locations in package order and the first three only. |
| `fileConfirmations.ts:78-86` | The record stores `reasons` and returns them through the confirmation path and the owner page. This is where a workbook-controlled string would persist, so the contract above admits none. |
| `fileConfirmationContract.ts:149-153`, `:205`, `:279-284` | Thing name, heading and reason sentences. |
| `src/components/telegram/TelegramFileConfirmation.tsx:105` | The code line on the page. |
| `src/lib/telegram/bot/errors.ts:9`, `src/lib/telegram/bot/http.ts:77`, `src/lib/mcp/bindings.ts:929` and `:6540` | Pass the new optional details through to agents. |
| `src/lib/mcp/server.ts:4433` | Tool description: say what `computed_text` means and what the agent can do. |
| `src/lib/accounts/providerSecretRedaction.ts` | Gains the per-inspection snapshot and its two functions (`offset`, `mayDisplayAsNumber`), neither of which returns a value. Retention writes the optional `numeric` boolean. The record reader keeps accepting records without it (`:36-47`), so every writer's real output, old and new, passes through the reader, and a test does that. The existing `knownProviderSecretOffset` keeps its behaviour for the per-part calls. |
| `src/lib/telegram/bot/documents.ts` `documentSecret` (`:193-223`) | Split into the pure pattern part and the known-value test, so the new lines run the first alone per line and the second once. Callers that pass a whole text keep today's result. |
| `docs/guide/telegram.md:22-41` | User guide: describe formula checking and the flag no longer mattering. |
| `src/lib/externalRelay/attachments.ts:86` | Unaffected. It uses only the text scan and refuses ZIP-signed files as `document_type`. |

## Alternatives considered

| Option | What it is | Trade-off | Verdict |
|---|---|---|---|
| A | Keep #4832 as it is. | Literal workbooks pass. Every flagged formula workbook still asks, which is the reported false positive. Workbooks without the flag are never checked. | Fails both halves of the requirement. |
| B | Exempt workbooks whose formulas reference no text cells. | `COUNTIF(B:B,B2)` references a text column, so the operator's example still asks. `CHAR` and literal-built text reference no text cell, so the round-4 forms escape. | Rejected. |
| C | Evaluate a bounded formula subset (the #4484 attempt). | Four review rounds found ranges, chains, trusted caches and functions outside the subset, and the per-formula range cost grew with the square of the row count. | Rejected. |
| D | Allow-list function families alone. | Misses `&` (an operator), number formats glued to values, new neighbours for labels, and pivot or chart content. It also needs a definition of where formulas live. | R1 is this idea made complete; R2 to R5 close the rest. |
| E | Closure rules R1 to R5 with no join evaluation. | Linear cost. Every join asks, so a full-name column asks, which contradicts the approved split. | Superseded by F′. |
| F′ | E plus exact evaluation of joins whose operands cannot change: literals, integers, literal cells, and numbers set off by whitespace. | A full-name join and a total line pass; a connection URL or token built from literal cells is reported with its specific class. Needs: no cell inside an array or spill range as an operand; shared-formula translation; integer-only operands; a blank-cell rule that follows the spill markers; and caps on operands and output. The evaluator handles one construct and nothing the four rounds escaped through (ranges, chains, caches, functions). | **Recommended.** |
| G | Ask the owner for every formula, with or without the flag. | Sound and simple, but every formula table asks. | Contradicts the requirement. |
| H | Recalculate in a spreadsheet engine (headless LibreOffice) and scan the result. | A heavy dependency and a process per send. A large parser is exposed to untrusted files, latency runs to seconds, and one engine stands in for every program. | Rejected. |
| I | Replace formulas with their values before sending. | Changes the user's file and the hash the owner confirms. Not requested. | Rejected. |

## Validation before adoption

### Corpus

- **Manifest.** `spreadsheet-corpus@1` is a manifest in the repository. For
  each synthetic workbook it lists:
  - an id;
  - the builder: deterministic TypeScript using `officeZip` and `officeParts`
    from `src/lib/telegram/bot/officeDocuments.fixture.ts`;
  - the writer profile and the size class;
  - the rule it exercises;
  - the installation states it runs in (see below). A case that is not listed
    for a state does not run there;
  - one **labelled end-to-end outcome for each state it runs in**, with a
    one-line reason. An outcome is one of:
    - `send`;
    - `confirm:[w1, w2, …]`, an **ordered** list of the warnings the answer
      must carry. A warning is a specific class (`api_token`) or
      `computed_text:<rule>`. A specific class comes before `computed_text`,
      as "Precedence and reporting" has it, and the length of the list is the
      number of reasons;
    - `refuse:<code>`.
- **No credential-shaped data in the repository.** No binary workbook is
  committed. Synthetic credential values are assembled at run time from
  fragments, as the current tests do
  (`telegramOfficeDocuments.integration.test.ts:133`). All data is fictional:
  invented names, departments and amounts.
- **Labels first.** The manifest and its expected outcomes land in their own
  commit before the implementation commit. A later version (`@2`) adds cases;
  a published label never changes silently.
- **Writer profiles.** These are structural. Library names are cited only
  where a record supports them.

  | Profile | Shape |
  |---|---|
  | P1 | The flag, no cached results (openpyxl-shaped). |
  | P2 | The flag, `<v>0</v>` on every formula (XlsxWriter-shaped). |
  | P3 | No flag, with cached results, shared formulas, a calculation chain, `extLst`, markup-compatibility wrappers and sheet metadata. Excel-like, built from the schema. |
  | P4 | No flag, no cached results. |

- **Installation states.** Each state is an isolated state directory. Known
  values are assembled at run time from fragments and retained through the same
  function the product uses. An old-format record is written as a version-1
  entry with no `numeric` field.

  | State | Known values held | Shape under R5 |
  |---|---|---|
  | S0 | A live token of 48 mixed letters, digits and symbols. A retained record of 36 characters of the same kind, written with `numeric` false. An old-format record of 64 characters. | No numeric shape. An old record above 40 characters counts as not displayable. |
  | S1a | One live value of 12 digits. | Numeric shape. |
  | S1b | One live value of 17 digits. | Numeric shape. |
  | S1c | One retained value of 24 characters: 9 meaningful digits with zero padding on both sides, written with `numeric` true. | Numeric shape, longer than 17. |
  | S1d | One live value that holds a token of letters and digits, a space and a token of 7 digits. | A whitespace-delimited token has the shape. |
  | S1e | One old-format record of 30 characters, no `numeric` field. | Unknown shape, at most 40: counted as S1. |
  | S1f | One retained value of 30 mixed letters, digits and symbols, written with `numeric` false, next to the S0 values. | No numeric shape: the control that a length at or below 40 alone does not make S1. |

  Every case that is not an R5 case runs in S0. The R5 cases and the labelled
  pairs below run in the S1 states they name.

- **Size classes.**

  From M upwards a workbook has one staffing sheet of the size shown, plus a
  lookup sheet and a summary sheet of under 100 rows each.

  | Class | Staffing sheet | Formulas |
  |---|---|---|
  | S | 50 rows × 8 columns, no other sheet | about 100 |
  | M | 1,000 rows × 10 columns | about 3,000 |
  | L | 10,000 rows × 12 columns | about 30,000 |
  | XL | 25,000 rows × 12 columns | about 75,000 |
  | XXL | the largest sheet that expands to at least 19 MB | recorded by the run |

  At roughly 40 bytes of XML per cell, XL expands to about 12 MB, under the
  20 MB bound. This is an estimate. The corpus run records the real expanded
  size of each class. If the existing structural limits refuse the XXL
  workbook, the run records the largest size they accept, and that size
  becomes XXL.

**Benign workbooks expected to pass (the false-positive set).** Each is
labelled `send` in S0 and runs in all four profiles and every size class
unless stated. Its S1 label is listed after the set:

- B01: a staffing table using `COUNTIF`, `COUNTIFS`, `SUMIF`, `SUMIFS`,
  `SUM`, `AVERAGE`, `ROUND`, `IF` with literal outcomes, `VLOOKUP`,
  `INDEX`/`MATCH`, `XLOOKUP`, and references to a lookup sheet.
- B02: whole-column and absolute ranges in each row's `COUNTIF`, at 1,000
  and 10,000 rows (the round-2 false positive).
- B03: shared formulas filled down (P3), including a filled-down name join.
- B04: dynamic arrays (`FILTER`, `SORT`, `UNIQUE`) with sheet metadata and
  `cm` cells, and the metadata extension of the dynamic-array profile.
- B05: number formats: built-in formats, `0.0`, `#,##0.00`, `dd.mm.yyyy`,
  `0%`, a space-separated currency code, `#,##0.00\ [$₴-422]`, the accounting
  formats with `_-`, and a Cyrillic currency word.
- B06: conditional formatting and data validation with closed formulas, a
  list validation with literals, the x14 data-validation and x14
  conditional-formatting extensions, and a sparkline group.
- B07: defined names: a print area, an autofilter database, and a named range
  used by `SUM`.
- B08: notes and threaded comments, external hyperlinks, merged cells, an
  autofilter, frozen panes, and a header and footer with page fields. It has
  no formula, and every cell is shown through General.
- B09: a literal-only workbook, with the flag (the #4832 case) and without
  it.
- B10: a `.docx` with an embedded chart workbook that holds closed formulas.
- B11: the decoys: `&` and a text function name inside a string literal, and
  a function name inside a quoted sheet name, with nothing else to report.
- B12: **the retained round-3 control: a staffing workbook with a normal
  full-name column.** One sheet holds `COUNTIF` and `SUMIF` totals per
  department, a full name built as `B2&" "&C2` on every row, a total line
  built as `"Total: "&SUM(D2:D40)`, and `IF` with literal outcomes. It runs
  in P1 to P4 at S, M and L. The exact bytes of the round-3 workbook are not
  in the repository, so the builder reproduces the shapes the review receipt
  names. If the retained bytes can be supplied at adoption, they run as a
  separate case with the same label.
- B13: bare English credential-word column headers (`Password`, `Token`,
  `API key`, with no delimiter) in a workbook that has formulas. This
  resolves the former K08: by the label grammar of R4 a bare header is not a
  label, and the same workbook passes on `main`.
- B14: a blank operand in a join (a missing middle name) in a workbook with
  no spill marker.
- B15: a staffing workbook with two number-format-padded columns and a date
  column, run in S0.
- B16: the minimal package of `officeDocuments.fixture.ts:95-115`, with and
  without the flag: a workbook, one worksheet, their content types and
  relationships, and nothing else. No formula, and General cells only.
- B17: the normalized successor of the integration fixture
  (`telegramOfficeDocuments.integration.test.ts:139-149`): the minimal package
  plus a `styles.xml` that has the `styleSheet` content type, a workbook
  relationship of the styles type and the format `0.0`.
- B18: a staffing workbook whose sheet holds an unrelated
  markup-compatibility block (a `Choice` and a `Fallback` around a decoration
  element, outside every cell a join names), and a full-name join and a total
  line whose operands all sit outside every branch.

**The S1 pairs.** The false-positive set also runs in S1a, with one label per
case. The label follows R5: a workbook with a formula, or with a cell shown
through a number format other than General, asks.

| Cases | Label in S0 | Label in S1a |
|---|---|---|
| B08, B09, B16 (no formula, General cells) | `send` | `send` |
| B01 to B07, B10 to B15, B17, B18 | `send` | `confirm:[computed_text:known_value]` |

B12, B16 and B17 also run in S1b to S1f. Their labels in S1b to S1e match the
S1a column, so the length of the known value (12, 17 or 24 characters) and
the old-format record change nothing. In S1f they match the S0 column.

**Benign workbooks expected to ask in v1 (known limits, reported apart from
false positives).** Each is labelled `confirm:computed_text:<rule>`:

- K02: a join with a function call that is not numeric, such as `LEFT`.
- K03: `TEXT` applied to a date.
- K04: a chart.
- K05: a pivot table.
- K06: a picture in a drawing.
- K07: a quarter-label format with a letter glued to the digits.
- K08: a label with a delimiter (`Password:`) in a workbook with formulas.
- K09: a full-name join where the first name is a formula cell
  (`=D2&" "&C2`, with `D2` a formula).
- K10: a join whose operand is a blank cell, in a workbook that holds a
  dynamic-array formula.
- K11: the unmodified bytes of the integration fixture at
  `telegramOfficeDocuments.integration.test.ts:139-149`, whose styles part has
  no relationship and the generic content type. Label
  `confirm:[computed_text:content]`. B17 is its benign successor.
- K12: a staffing workbook whose join takes one operand from a coordinate that
  a `Choice` and a `Fallback` define with different literals, with nothing
  else to report. Label `confirm:[computed_text:formula]`.

**Positive controls expected to be caught (the missed-positive set).** Each
runs in all four profiles unless stated. The label is an ordered list. A join
the scan evaluates is labelled with the specific class alone
(`confirm:[api_token]`). A construct the scan cannot rule out is labelled
`confirm:[computed_text:<rule>]` alone. A workbook that holds both gets both,
the specific class first.

- **Mixed warnings.** Two cases pin the ordered pair:
  - M01: a join of two literal cells that assembles a synthetic token on one
    sheet, and `TEXTJOIN` over a range on another. Label
    `confirm:[api_token, computed_text:formula]`;
  - M02: a synthetic token in a shared string, and a number format that glues
    a letter to a digit placeholder. Label
    `confirm:[api_token, computed_text:format]`.
- **Markup-compatibility branches (R1b):**
  - `A1&B1` where `B1` holds a different literal in a `Choice` and in the
    `Fallback`, and one branch assembles a synthetic token while each operand
    alone is clean. Label `confirm:[computed_text:formula]`;
  - a reference whose coordinate is defined twice, once in a branch and once
    outside it, and one defined twice outside any branch. Same label;
  - a cross-sheet join whose sheet name is defined inside a branch. Same label;
  - the same joins with every operand outside every branch and one unrelated
    branch elsewhere: the branch-invariant joins in B18, labelled `send`
    (benign set), and the token-assembling variant, labelled `confirm:[api_token]`.

- **Review round 1:**
  - `CONCAT` over a range of two halves, `computed_text` (rule `formula`);
  - `TEXTJOIN` over a range, `computed_text`;
  - an `&` join of literal cells across two sheets, the specific class of the
    assembled token (`api_token`);
  - scalar `CONCAT(A1,B1)` over two literal cells, `api_token`.
- **Review round 2:** a chain through `=A1` and then `&`; a chain through two
  copies and then `&`; `CONCAT` over a range of formula cells. Expected
  `computed_text`, because an operand is a formula cell or a range.
- **Review round 3:** the same chains with `TRIM` and `CONCAT`
  intermediates. Expected `computed_text`.
- **Review round 4:** expected `computed_text` for each of:
  - `SUBSTITUTE` over a literal that holds a marker;
  - `SUBSTITUTE` over a shared string;
  - `CHAR` joins and `MID` joins;
  - `INDIRECT` joins;
  - joined defined names;
  - a shared-formula dependent of a text-building master, and an orphan
    dependent.
- **Literal baselines:** the synthetic token in a shared string, an inline
  string, a comment, a formula literal, a number-format literal and a cached
  result. Expected: its specific class.
- **Context-sensitive literals (R1c, P1 to P4, so with no cached result and
  with the placeholder):** each is selected by a closed formula such as
  `IF(A1>0,"x","y")` or by a bare reference, and must be caught alone:
  - a header literal behind another literal in the same formula (the anchor
    case): an `Authorization: Bearer` header, class `authorization_header`;
  - a cookie header behind another literal, class `cookie_header`;
  - a `password: value` literal followed by a prose literal in the same
    formula (the end-of-value case), class `credential_assignment`;
  - the same three shapes inside a defined name that a closed formula selects
    and that a bare reference selects;
  - each shape as an item of a validation list literal;
  - each shape inside an array constant.
- **Long-separator and produced labels (R4).** Each key kind of the
  detector's own classifier runs through each form, with a neighbouring formula
  (`=B2*3`, a lookup, an `IF`) that computes the value:
  - the kinds: `named` (`api_key`, `Secret`), `continued` (`SECRET_KEY_BACKUP`,
    `DB_PASSWORD_B64`) and `loose` (`token`, `TOKEN_TYPE`, `ACCESS_TOKEN_X`),
    plus the quoted JSON form `"password"` and a mixed-case key;
  - a key, 300 spaces and a colon in a shared string, then a value that a
    formula computes;
  - the same with a 10,000-space separator, and with a line break inside it;
  - a key, 250 spaces and a colon as a formula literal, selected by `IF`;
  - the benign control for every row above: the same words as bare headers
    with no delimiter (B13), including a bare header followed by 300 spaces;
  - a leading-delimiter string after a key cell;
  - a `Bearer` label before a lookup result;
  - a label returned by `IF` before a literal value;
  - a password label literal (ending in a colon and a space) joined with a
    numeric function result, and the same label joined with an integer
    literal cell.
  Expected `computed_text` (rule `label`), except the joins whose text the
  scan evaluates, which report their specific class.
- **Numeric displays (R5).** Each runs in the S1 states named and in S0, and
  each is labelled `confirm:[computed_text:known_value]` in S1 and `send` in S0.
  The known value is the one the state holds, and the case is built to display
  it:
  - S1a and S1b (12 and 17 digits): a closed arithmetic formula whose result
    equals the value (`A1*B1` over two literal integers), with no cached
    result, with the `<v>0</v>` placeholder and with a stale cached value; and
    a date format that displays the digits;
  - S1c (24 characters, padded): a literal integer cell shown through a
    format of 24 digit placeholders, and the same with 40 placeholders; and
    the closed formula `A1*B1` shown through the 24-placeholder format;
  - S1d: a join of a literal that ends in a space and a numeric function
    result (`"<token> "&SUM(…)`), where the token is the value's first token;
  - S1e: any of the above, since an old-format record of 30 characters has an
    unknown shape;
  - **S1f and S0 controls:** the same workbooks in S1f and S0, labelled `send`:
    the retained mixed value of 30 characters is at most 40, and it must not
    make the installation S1;
  - **numeric segments of R1b:** B12, whose total line joins a literal and a
    `SUM`, runs in S0 (`send`) and in S1a to S1e (`confirm:[computed_text:known_value]`);
  - **no formula:** B08, B09 and B16 in S1a to S1e, labelled `send`.
- **New rules:**
  - a connection URL whose password comes from another literal cell through
    `&`: `url_credentials`;
  - a number computed by arithmetic after a password label (R4);
  - a lookup result after a `Bearer` label (R4);
  - a token prefix glued to `@` in a format (R2);
  - a password label before a digit placeholder (R2);
  - the same label in a conditional-format `dxf` (R2);
  - a token body in a literal glued to a `SUM` result in a join (R1b glue);
  - a reference to another workbook (R1);
  - a `LAMBDA` name used in a cell (R1);
  - a defined name named like a listed function (R1);
  - text functions with the `_xlfn.` prefix (R1);
  - a text-building formula in an `extLst` data validation and in a table's
    calculated column (R1);
  - mixed-case function names and whitespace before `(` (R1);
  - a macro sheet, an external-link part, a connection part and a pivot cache
    (R3);
  - an embedded workbook in a `.docx` with a text-building formula.
- **Roles, reachability and extensions (R3):**
  - benign: the minimal package (B16) and the typed, linked styles successor
    (B17), labelled `send`;
  - a `styles.xml` that no relationship reaches (K11), and one reached by a
    relationship whose part has the generic content type;
  - a `.rels` part for a part that is not in the package, a duplicate
    `Override` part name, and a duplicate `Default` extension;
  - a worksheet part declared as comments, and a `.xml` part with the workbook
    content type reached through the styles relationship;
  - a part whose root element is `styleSheet` under the shared-strings
    relationship;
  - a `tablePart` that references a hyperlink relationship;
  - an unreachable part and a relationship to a missing part;
  - an inline `ext` with an unlisted `uri`, a listed `uri` with an unlisted
    child element, and an `ext` with text in an unnamed element;
  - an x14 data-validation extension that holds a text-building `xm:f` (R1).
- **Metadata that is workbook-controlled:** a sentinel string in a part name,
  a sheet name, a defined-name name, an unknown function name, a cell
  reference attribute and a relationship `Id`, each in a workbook that asks.
  The sentinel must be absent from the stored reason, the owner page and the
  agent response (see "Metadata checks").
- **Incomplete analysis:** an unbalanced quote, an unknown character, a
  formula of 8,193 characters, a literal of 256 characters and an orphan
  dependent are expected as `computed_text` with rule `unreadable`. Counter
  caps are expected as `computed_text` with rule `budget`. The existing
  structural limits are expected as `document_invalid`.
- **Existing fixtures:** `format-literal.xlsx` and `formula-literal.xlsx`
  keep their specific class. `forced-recalc.xlsx` joins two literal cells
  with scalar `CONCAT`, so by this design it reports the class of the token
  it assembles (`api_token`), with and without the flag. This is a prediction
  that the corpus run must confirm.

**Lexer property test.** A generator builds two kinds of formula: random
closed formulas, and formulas that hold one disallowed call or one inexact
`&` in code. It adds decoys of the same text inside string literals and quoted
sheet names. The generator knows which is which, so it serves as the oracle.
It also generates random exact joins, and the test compares the scan's
evaluation with an independent evaluator over the same operands. Acceptance:

- no formula with a disallowed construct in code classifies as closed;
- formulas with decoys alone classify as closed;
- an exact join's evaluated text equals the independent evaluator's text, and
  each literal appears as its own line.

### Metrics

Each metric is reported separately, per profile, size class and installation
state. Each case is driven through the real send path of the Telegram document
tool, with a transport double that counts calls and keeps the bytes it was
given.

**Exact assertions per outcome.** The harness compares the whole answer with
the label, and nothing weaker:

| Label | Assertions |
|---|---|
| `send` | The answer is ok and carries no warning. The transport double holds exactly one new `sendDocument` call, and the SHA-256 of its uploaded bytes equals the workbook's. |
| `confirm:[…]` | The answer code is `document_secret`. The reasons equal the labelled list exactly: same warnings, same order, same count. A confirmation id is issued. The transport count is unchanged. After the owner confirms, exactly one call follows, and it carries bytes with the same SHA-256. |
| `refuse:<code>` | The answer code equals the labelled code. The transport count is unchanged and no confirmation id exists. |

A case fails on a silent drop (an ok answer with no transport call, or with
different bytes), on a wrong refusal code, on an extra dispatch (a transport
count above the label's), and on a reason list that differs in order or count.
A `send` case in S1 and a `send` case in S0 are separate assertions, each with
its own label.

| Metric | Definition | Target |
|---|---|---|
| False-positive rate | Benign workbooks (B01 to B18) in S0 that get any warning, divided by all of them. | 0 |
| Known-limit rate | K workbooks whose reasons equal their label, divided by all K workbooks. | 100%, reported so the remaining confirmations are visible |
| Missed-positive rate | Positive controls that send with no warning, divided by all positives. | 0 |
| Class conformance | Positives and known limits whose reasons equal the label exactly: the ordered warnings and their count. This includes M01 and M02, whose label holds two warnings. | 100% |
| Confirmation path | For every `confirm` label: the `confirm` assertions above. | 100% |
| Send path | For every `send` label, in S0 and in S1: the `send` assertions above. | 100% |
| Refusal path | For every `refuse` label: the `refuse` assertions above. | 100% |
| Over-refusal | Cases labelled `confirm` that were refused, and cases labelled `send` that asked or were refused, in each state. | 0 |
| Incomplete on benign | Benign workbooks inside the envelope that get `document_invalid` or `unreadable`. | 0 |
| S1 conformance | The S1 pairs table: B08, B09 and B16 send in S1a to S1e, and the other benign workbooks ask with exactly `computed_text:known_value`. B12, B16 and B17 match their labels in S1a to S1f, and S1f matches S0. | 100%. The S1 asks are reported beside the S0 false-positive rate, never inside it |
| Cost | The gate in "Cost gate", for `main` and the candidate, on identical bytes. | The thresholds in "Cost gate" |

A missed-positive rate of 0 does not satisfy adoption alone. A design that
refused every formula would score 0 there and still fail the conformance, the
confirmation path and the over-refusal rows. All of the rows with a target
must meet it.

The results go to a committed JSON record under `evidence/`. The record holds
the corpus version, the candidate commit and tree, and the outcome of each
case.

### Metadata checks

- A synthetic sentinel in each workbook-controlled name listed under the
  positive controls is absent from the stored reason
  (`fileConfirmations.ts:78-86`), from the confirmation view, from the owner
  page rendered in both languages, and from the agent response.
- The `cell` field never holds text outside the A1 grammar, whatever the
  attribute holds.
- The part ordinal is an integer within its bounds.

### Retained results, assessed against this design

These are predictions from reading the code; the corpus run must demonstrate
them.

| Retained result | Recorded outcome | Predicted v1 outcome |
|---|---|---|
| Round-3 output (base `1b63d879a`): direct `CONCAT` of two halves; chains through `=A1`, `TRIM` and `CONCAT`; range joins over formula cells. Each with and without cached placeholders. 14 rows. | With the flag: `computed_text`. Without the flag: no warning. `main` decides these the same way by code reading. | `computed_text` in every row, with and without the flag, except a direct join of two literal cells, which reports the assembled token's specific class. |
| Round-3 output: the join of a name with `SUM` and `IF`, with the flag and without. | Clean on the base without the flag and on the attempted head with either flag. | `send` in both (B12). The earlier version of this design asked here; that was wrong against the approved split. |
| Round-2 finding: one `COUNTIF` or `SUMIF` per row at 100 to 1,000 rows, with the flag. | `main` (by code reading): `computed_text` at every size. The `80abdb633` attempt: no warning at 300 rows, `computed_text` at 500 and 1,000. | No warning at every size. |
| Round-4 finding: seven function-built forms. | Flag: `computed_text`. No flag: no warning. | `computed_text` in both. |
| `telegramOfficeDocuments.integration.test.ts:108`: literal cells with the flag. | Sends. | Sends. |
| `:132` "literal" (a synthetic token in a cell). | `api_token`. | `api_token`. |
| `:132` "formula" (`CONCAT` of two inline-string cells). | `computed_text`. | `api_token`, because both operands are literal cells. |
| `:132` "custom formatting" (`0.0`). The test's styles part has no relationship and the generic content type. | `computed_text`. | `computed_text`, rule `content` (K11): the part is unreachable and its content type disagrees with its root. The same format in a typed, linked styles part sends (B17). R2 alone would pass `0.0`; R3 still asks about these bytes. |
| `service.test.ts:541` `forced-recalc.xlsx` (flagged, scalar `CONCAT` over two inline-string cells). | The test asserts only the outer code `document_secret` (`service.test.ts:539-548`). It has no no-flag variant. | `api_token` with the flag. **Prediction pending measurement:** the same class without the flag. The no-flag fixture does not exist today, so no result is recorded. |

### Test expectations that change

- The "custom formatting" case at
  `telegramOfficeDocuments.integration.test.ts:132` uses `0.0` in a flagged
  workbook and expects `computed_text`. Its styles part is appended without a
  relationship or a styles content type
  (`telegramOfficeDocuments.integration.test.ts:139-149`), so the unmodified
  fixture keeps asking, now under R3 (K11), and it asserts the reason rule
  `content`. A new case adds the content type and a workbook relationship
  (B17) and expects the send. A glued-literal format becomes the format
  positive.
- The "formula" case at `:132` joins two inline-string cells with scalar
  `CONCAT`. It now expects the specific class, and it asserts the class and
  the reason list, not only the outer code. A text-building formula over a
  range or a formula cell becomes the `computed_text` case.
- `service.test.ts:539-548` asserts only the outer code for the fixtures. The
  build adds assertions on the class, the rule and the confirmation path, and
  a no-flag variant of `forced-recalc.xlsx`.
- The `computed_text` reason text changes.
  `src/lib/telegram/bot/fileConfirmationContract.test.ts` and
  `src/components/telegram/TelegramFileConfirmation.dom.test.tsx` pin the new
  English and Ukrainian text.

### Rendered evidence

The owner page wording changes, so the build adds cases to the existing
conversation-window driver (`src/components/conversation/conversationWindow.browser.test.tsx`,
over `conversationWindowEvidence.fixture.tsx`). The cases are:

- `computed_text` alone;
- `computed_text` together with a specific secret;
- three locations plus a count;
- an entry with an unknown sheet and a part ordinal;
- the `known_value` and `budget` sentences;
- a stored record from before the change, with no locations.

Each case renders at 390, 820 and 1440 px, in English and Ukrainian, light
and dark.

### Review checks

- The label commit comes before the implementation commit.
- The results file was produced by the committed driver at the candidate
  commit.
- Every rule has its controls, and every closed-list entry has its reason.
- `fullCalcOnLoad` takes no part in the decision.
- Every `confirm` and `refuse` label was checked end to end, and the metrics
  report conformance, not only misses.
- Each extension `uri` on the R3 list was checked against [MS-XLSX].
- Before adoption, the operator confirms with a read-only report that the
  installation is in state S0: no live value has numeric shape, no retained
  record carries `numeric` true, and no old-format record is 40 characters long
  or shorter. The report prints counts by length bucket for old-format
  records, and a boolean for the rest. It prints no value.
- The snapshot is built once per inspection: a test counts the loads of the
  retained records and of the live values across one workbook that holds
  50,000 literals, and asserts one of each.
- Every writer's real output reaches the record reader: records written by the
  old code and by the new code, with and without `numeric`, load, and the
  snapshot reports the labelled state for each.

## Residual risks

1. **Text the reader decodes or assembles by eye** is outside the guarantee,
   as it is for text files.
2. **Number displays and known values.** R5 asks in S1, so a workbook with
   formulas asks on an installation that holds a known value of numeric shape
   until the value is retired. The shape test has two limits. Old-format
   records hold no content, so one longer than 40 characters counts as not
   displayable. A display that long needs 20 characters or more of padding or
   punctuation around a numeric token, and no provider credential has that
   shape; the adoption report counts such records by length so the operator can
   see them. A program's own words (month and day names, AM/PM) can appear
   next to a number through a date format, and a known value that holds one of
   those words next to a sender-chosen token is outside the shape test. The
   matcher would also stop every file that holds that public word, so an
   installation cannot keep such a value.
3. **Header and footer fields** put page numbers, dates, and sheet and file
   names next to header text. This predates the design, and it adds no
   sender data beyond names that are already scanned.
4. **Fields and charts in `.docx` and `.pptx`** recompute text. This predates
   the design and is outside a spreadsheet design. It is recommended as its
   own issue.
5. **Shared-string neighbours.** The worksheet reading shows a shared-string
   cell as its index. A literal label and a literal value in two
   shared-string cells are therefore matched only when they sit next to each
   other in `sharedStrings.xml`. This is a limit of the literal reading that
   predates the design; R4 does not depend on it.
6. **The lexer and Excel disagree.** Mitigations: the lexer fails closed, and
   the controls and the property test cover it.
7. **New Excel functions, parts or extensions** fail closed. They cause more
   confirmations and no misses.
8. **Whitespace in operands.** Programs differ in whether they keep the edge
   whitespace of a shared string. The scan reads a join both ways, so a
   difference in either direction is covered.
9. **A program that reads a legacy formula as a dynamic array.** The blank
   operand rule relies on the file's spill markers. A program that makes an
   unmarked formula spill is outside the assumption, and the effect is limited
   to joins with a blank operand.

## Deferred — not currently justified

- **Joins with range, function or defined-name operands**, and chains through
  formula cells. They ask the owner. Trigger: the corpus or field reports
  show them as the main cause of the confirmations that remain. They need
  their own review covering ranges, chains and number rendering.
- **Joins that format numbers**, and non-integer operands. Locale-dependent
  rendering needs its own rules.
- **Charts, drawings with pictures and pivot tables** in R3.
- **More functions:** `INDIRECT`, `OFFSET`, `HYPERLINK` and `T` (closed by
  the same argument, and not needed by the corpus), and data tables.
- **Refined number formats**, such as currency codes glued to values.
- **Moving Office inspection to a worker.** Trigger: a measured blocking
  threshold in the cost gate that fails.
- **An inventory of constructs, with no content,** that the operator could
  run on their own workbooks.
- **Word and PowerPoint fields and chart labels.**
- **Header and footer field composition.**

## References

- `src/lib/telegram/bot/officeDocuments.ts`,
  `src/lib/telegram/bot/documents.ts`,
  `src/lib/telegram/bot/fileConfirmationContract.ts`,
  `src/lib/telegram/bot/service.ts`,
  `src/lib/telegram/bot/fileConfirmations.ts`,
  `src/lib/accounts/providerSecretRedaction.ts`,
  `src/lib/view/compactText.ts` at `7764344d`.
- Commit `970bba7dd` (#3585), which added Office documents and the
  recalculation trigger.
- #4832, which waived literal workbooks.
- #4484 and `docs/design/telegram-file-confirmation-auth.md`, section (c).
- The review records of lane 393360b5, rounds 1 to 4 (heads `2809406e`,
  `80abdb633`, `08694c9e` and `c642b5c8`), and the lane's retained round-3
  probe output.
- The earlier design at `c642b5c8:docs/design/telegram-file-confirmation-auth.md`,
  section (c).
