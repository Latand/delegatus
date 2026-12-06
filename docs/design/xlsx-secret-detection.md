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
display text in it that the scan has not read? A workbook gets
`computed_text` when one of four closure rules finds a construct that can do
that:

- **R1:** a formula outside a closed set of functions and operators;
- **R2:** a number format that glues letters or digits to a value, or that
  carries a credential label;
- **R3:** a part, relationship or element outside the supported set;
- **R4:** a string that reads as a credential label, in a workbook that has
  formulas.

The recalculation flag (`fullCalcOnLoad`) and cached formula results no
longer affect the outcome. Nothing is evaluated, so the cost is linear in
the package, and no range is read once per formula.

Ordinary tables built from aggregates, lookups and conditions pass. Every
adversarial case from the four review rounds asks the owner, with or without
the flag. Text joined from cells, such as a full name built with
`B2&" "&C2`, still asks the owner in this version. An exact evaluator for
that shape is deferred, with a measured trigger to reopen it.

`computed_text` gets its own wording on the owner page. The page names the
sheet, the cell and the construct, and shows no value.

## How the detector decides today

The scan is in `src/lib/telegram/bot/documents.ts:582-602` and
`src/lib/telegram/bot/officeDocuments.ts:354-379` and `:597-688`.

- `documentSecret` (`documents.ts:193-223`) matches every ZIP member's bytes
  and every XML part's text. Worksheet cells are read one per line
  (`officeDocuments.ts:192`). Inline strings, cached results (`<v>`),
  comments, defined names and properties are all read. A shared-string cell
  contributes its index; the string itself is read in
  `xl/sharedStrings.xml`.
- The string literals of each formula are joined and read
  (`officeDocuments.ts:670-675`). The literal sections of number formats are
  read too (`:652-658`).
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
3. **The owner page reads `computed_text` as a secret.**
   `src/lib/telegram/bot/fileConfirmationContract.ts:149-153` has no entry
   for it, so the heading at `:205` says the file looks like it holds a
   secret. The reason ends with "line 1", which tells the owner nothing.

## What the four review rounds showed

| Round | Head | What escaped or misfired |
|---|---|---|
| r1 | `2809406e` | Joins over a range (`CONCAT` and `TEXTJOIN` over two cells) and an `&` join across two sheets escaped the formula reading. |
| r2 | `80abdb633` | A join through an intermediate formula cell with no cached result escaped. Charging each formula for every range it names flagged a staffing table with one `COUNTIF` or `SUMIF` per row at 500 rows; 300 rows passed. |
| r3 | `08694c9e` | Chains through cells holding the `<v>0</v>` placeholder escaped, because the stored result was trusted. |
| r4 | `c642b5c8` | Text built by a function escaped: `SUBSTITUTE`, `CHAR`, `MID`, `INDIRECT`, defined names and shared-formula dependents. The premise that the only unread text is text joined from cells was false. |

Each attempt approximated what a formula computes and treated the
approximation as the displayed text. Every gap in the approximation (a
range, a chain, a stale cache, a function) became a miss. The robust question
needs no evaluation: can the displayed text contain anything the scan has not
read?

## Threat model and guarantee

**What is protected.** A credential that the detector recognises in a text
file (the `documentSecret` classes) must not reach a Telegram chat inside a
spreadsheet without the owner's confirmation. That includes a credential
that a spreadsheet program shows only after it computes formulas.

**Assumption.** Any program that opens the file may recalculate any formula
at any time: on load, on edit or on request. The flag and the cached results
do not limit this. The design takes no position on what a particular program
does on load.

**Guarantee (v1).** Take a workbook within the supported input that the
detector reports nothing for. After any recalculation, every text that a
program can display in a cell is one of:

- a whole string the scan already read; or
- a number, boolean or error, shown through a number format that adds no
  letter or digit next to it.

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

## Supported input

- **Types:** `.xlsx`, and SpreadsheetML packages embedded in `.xlsx`,
  `.docx` or `.pptx`, as today.
- **Structure:** everything the current inspector accepts
  (`officeDocuments.ts:60-134`): 20 MB expanded across all levels, 4096
  entries, two nesting levels, strict XML and encodings, and no OLE object,
  ZIP64, encryption or archive comment. A package outside these limits stays
  `document_invalid`, with no owner override.
- **Ordinary workbook:** one that passes with no warning. Its parts and
  relationships are on the v1 lists (R3), its formulas are closed (R1), its
  number formats pass R2, and it holds no credential label when it has
  formulas (R4).
- **Sizes:** the corpus size classes below. The design adds no size limit
  beyond the existing structural bounds.

## Design

The rules run in one pass. The existing SAX pass over each XML part
(`officeXmlTextInspection`) already sees every element. It gains per-part
facts, which `inspectOfficePackage` aggregates per package prefix, as #4832
already does for its literal waiver.

The text scan does not change. Every byte and text that is read today is
still read and matched.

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
  `_xlfn._xlws.` are stripped.

**What is not closed.**

- the `&` operator;
- a call to any other name: user-defined, `_xludf.`, the `LAMBDA` family,
  and functions that are new or unknown;
- a reference to another workbook (a `[` before a sheet or a name, or a `[`
  inside a quoted sheet prefix) and a DDE link (`|`);
- any character the lexer does not recognise.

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
the scan reads as cell values (shared strings, inline strings, cached
results and formula string literals), together with every number, boolean
and error. Before any recalculation, every cell holds a value in V. A
recalculation step applies a closed formula to values in V:

- an N function, an arithmetic operator or a comparison returns a number, a
  boolean or an error;
- an S function, unary plus or a reference returns one of its inputs
  unchanged;
- a literal is in V.

So after any number of steps, in any order and with any cycles, every cell
value is in V. A string in V is shown whole, on its own line in the reading,
and was matched on its own line. Three other things can change what is
displayed: formatting (R2), content outside the cell grid (R3) and new
neighbours (R4).

### R2: number formats must not glue text to a value

R2 applies to `numFmt` definitions in `styles.xml`, both for cell formats and
for `dxf` formats, and to `numFmt` inside `extLst` `dxf` entries. Built-in
formats (a `numFmtId` below 164 with no definition) pass: their literal text
comes from the locale, so the sender cannot choose it.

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
3. No literal run passes the credential-label test (below).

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
any length, so it gets the strict condition 1.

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

Each SpreadsheetML package must meet four conditions:

- **Content types.** Every part's content type is on the v1 list. The content
  type comes from `[Content_Types].xml`, with an override taking precedence
  over the extension default. The v1 families are:
  - relationships, and the core, extended and custom properties;
  - the workbook main part, worksheets, shared strings, styles and theme;
  - the calculation chain;
  - comments, threaded comments and persons;
  - tables and sheet metadata;
  - printer settings;
  - custom XML items and their properties;
  - PNG and JPEG images;
  - VML drawings in which every `ClientData` object is a note.
- **Relationship types.** Every relationship's type is on the matching
  relationship-type list. External targets are allowed only for hyperlinks.
- **Elements.** Every worksheet and workbook element is on the schema list
  that the code carries. The known computing elements are not supported:
  `scenarios`, `dataConsolidate`, `oleObjects`, `controls`,
  `externalReferences`, `pivotCaches` and `functionGroups`.
- **Extensions.** An `extLst` entry passes when it holds no formula element
  other than `xm:f`, which R1 classifies, and points at no unsupported part.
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

The build takes the exact content-type and relationship-type strings from
ECMA-376 Part 1 and [MS-XLSX] and lists each one in code. Checking both
lists means a part declared under one name but used as another is still
seen.

### R4: no credential label in a workbook with formulas

When a package has at least one formula, R4 tests every string that can be a
cell value: shared strings, inline strings, cached results and formula string
literals. It runs the detector's own assignment rule and `Bearer` rule on the
string followed by a line break and a fixed probe value: 18 characters that
mix letters and digits, so every rule that checks a value's shape accepts
it. A hit that the string alone does not produce makes the package
`computed_text`.

A string that begins with `:` or `=`, after optional whitespace, also counts,
because it can complete a key from the cell before it. Only the last 256
characters of each string are tested, after trailing whitespace is trimmed. A
credential-keyword prefilter keeps the work linear. The final decision still
comes from the detector's own rules, so the rules stay in one place.

**Why.** Assignments and `Bearer` are the only detector patterns that read
across the line break between cells. `documents.ts:173-176` allows `\s*`
around `:` and `=`, and `src/lib/view/compactText.ts:41` looks behind
`Bearer\s`. A formula can move a value next to a label, or a label next to a
value. A literal reading cannot show which neighbours a recalculation will
produce, so R4 asks the owner whenever both a label and a formula exist.
Ordinary staffing tables hold no such labels.

**The credential-label test.** R2 and R4 share one helper. R2 tests a literal
run followed by the probe on the same line, with the rules that span
whitespace on one line. R4 tests a cell string followed by a line break and
the probe, with the assignment and `Bearer` rules.

### Precedence and reporting

- A specific secret class found by the text scan is reported first.
  `computed_text` is reported after it as a second warning, and the owner
  page shows both.
- `fullCalcOnLoad` and cached results no longer affect the outcome.
- A literal workbook, with no formula, passes as today unless R2 or R3 finds
  something.
- The warning is deterministic: the same bytes give the same warning,
  because approvals are bound to the warnings' fingerprints (see "Shared
  paths").

## Bounded cost

All new work runs inside the existing single pass. Every new structure is
bounded by the bytes that are already inspected (20 MB expanded).

| Work | Bound |
|---|---|
| R1 lexing | Linear in formula characters; no syntax tree is kept. |
| R1 shared formulas | One map entry per master; a dependent costs O(1). |
| R1 ranges | None are read, so `COUNTIF(B:B,B2)` on each row costs what any formula of that length costs. The round-2 problem disappears. |
| R2 | Linear in the styles part. |
| R3 | O(1) per part and per relationship. |
| R4 | O(1) per string beyond the trim: a tail of at most 256 characters and a keyword prefilter, plus one probe match per candidate. |
| Locations | At most three, plus a count. |

Numeric examples:

- A 1,000-row table with three formulas per row has 3,000 formula texts of
  about 20 characters: 60 KB to lex.
- The worst case within the bound, 20 MB of formula text, takes about 20
  million lexer steps.
- 950,000 shared dependents (`<f t="shared" si="0"/>` takes about 22 bytes)
  cost 950,000 map lookups.
- A credential label that ends a 10,000-character string still falls inside
  the 256-character tail after trimming.

The build must meet these budgets, measured before adoption (see
"Validation"):

- added median inspection time at most 20% over `main` on the same bytes for
  size classes S to L;
- at most 500 ms added at XL;
- peak memory growth within 64 MB at XL.

Missing any budget blocks adoption, and so does a missing measurement.
Inspection stays synchronous in the send request, as today
(`documents.ts:162-165`). Moving Office inspection to a worker is deferred.

## Outcomes, incomplete inspection and owner confirmation

| Situation | Code and class | Owner may confirm | The owner sees | The agent receives |
|---|---|---|---|---|
| The package cannot be fully parsed (existing limits) | `document_invalid` | no | the existing refusal | the existing message |
| The text scan finds a secret | `document_secret`, its class | yes | as today | `secretClass` |
| R1: a formula outside the closed set | `document_secret`, `computed_text` | yes | sheet position, cell, construct | `computed` entries |
| R1: a formula the lexer cannot read | `document_secret`, `computed_text` | yes | sheet position, cell, "unreadable formula" | `computed` entries |
| R2: a number format | `document_secret`, `computed_text` | yes | "number format" | `computed` entries |
| R3: unsupported content | `document_secret`, `computed_text` | yes | the kind of content (pivot table, chart, external link and so on) | `computed` entries |
| R4: a credential label with formulas | `document_secret`, `computed_text` | yes | "label for a password, token or key" | `computed` entries |

An incomplete computation analysis asks for the owner's confirmation. In that
case the text scan is complete, and only the recalculated display is
unknown; the owner can open the file and check it. An incomplete structural
inspection keeps the hard refusal, because then the text itself was not read.

**Contract.** The warning keeps code `document_secret` and class
`computed_text`, which agents and stored confirmations already use.
`DocumentWarning` (`documents.ts:50`) gains two optional fields:

- `computed`: up to three `{ rule, construct, sheet, cell }` entries;
- `computedCount`: the number of locations.

`line` is left out for `computed_text`. Each entry is reported in this form:

- `rule` is one of `formula`, `unreadable`, `format`, `content` or `label`.
- `construct` comes from a fixed vocabulary: a listed Excel function name,
  `&`, `external reference`, `user-defined function`, `data table`, a content
  kind, `number format` or `credential label`.
- `sheet` is the 1-based tab position, resolved through `workbook.xml` and
  its relationships. When it cannot be resolved, the part name is reported
  instead.

No cell value, string, sheet name or defined-name name is reported. A stored
confirmation from before the change (class `computed_text`, line 1, no
`computed` field) renders with the generic wording below.

**Owner page wording.** Formula, unreadable and format reasons name the
sheet and cell. Content and label reasons name the kind or rule only.

| Element | English | Ukrainian |
|---|---|---|
| Heading | Delegatus could not check text this spreadsheet computes | Delegatus не зміг перевірити текст, який обчислює ця таблиця |
| R1 reason | Sheet 2, cell D14 builds text with CONCAT. The result is known only after the spreadsheet recalculates. | Аркуш 2, клітинка D14 будує текст функцією CONCAT. Результат стане відомим лише після перерахунку таблиці. |
| Unreadable formula | Sheet 2, cell D14 has a formula Delegatus could not read. | Аркуш 2, клітинка D14 містить формулу, яку Delegatus не зміг прочитати. |
| R2 reason | A number format adds letters or digits right next to a cell's value. | Формат числа дописує літери чи цифри впритул до значення клітинки. |
| R3 reason | The spreadsheet contains a pivot table, whose text Delegatus does not check. | Таблиця містить зведену таблицю, текст якої Delegatus не перевіряє. |
| R4 reason | The spreadsheet has formulas and a cell that reads as a label for a password, token or key. | У таблиці є формули й клітинка, схожа на підпис до пароля, токена чи ключа. |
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
| `fileConfirmationContract.ts:149-153`, `:205`, `:279-284` | Thing name, heading and reason sentences. |
| `src/components/telegram/TelegramFileConfirmation.tsx:105` | The code line on the page. |
| `src/lib/telegram/bot/errors.ts:9`, `src/lib/telegram/bot/http.ts:77`, `src/lib/mcp/bindings.ts:929` and `:6540` | Pass the new optional details through to agents. |
| `src/lib/mcp/server.ts:4433` | Tool description: say what `computed_text` means and what the agent can do. |
| `docs/guide/telegram.md:22-41` | User guide: describe formula checking and the flag no longer mattering. |
| `src/lib/externalRelay/attachments.ts:86` | Unaffected. It uses only the text scan and refuses ZIP-signed files as `document_type`. |

## Alternatives considered

| Option | What it is | Trade-off | Verdict |
|---|---|---|---|
| A | Keep #4832 as it is. | Literal workbooks pass. Every flagged formula workbook still asks, which is the reported false positive. Workbooks without the flag are never checked. | Fails both halves of the requirement. |
| B | Exempt workbooks whose formulas reference no text cells. | `COUNTIF(B:B,B2)` references a text column, so the operator's example still asks. `CHAR` and literal-built text reference no text cell, so the round-4 forms escape. | Rejected. |
| C | Evaluate a bounded formula subset (the #4484 attempt). | Four review rounds found ranges, chains, trusted caches and functions outside the subset, and the per-formula range cost grew with the square of the row count. | Rejected. |
| D | Allow-list function families alone. | Misses `&` (an operator), number formats glued to values, new neighbours for labels, and pivot or chart content. It also needs a definition of where formulas live. | R1 is this idea made complete; R2 to R4 close the rest. |
| E | Closure rules R1 to R4. | No evaluation and linear cost. Ordinary aggregate, lookup and condition tables pass, and every review case asks. Text joins and charts still ask. | **Recommended.** |
| F | E plus exact evaluation of joins whose operands are string literals, integers and literal cells on the same sheet. | `B2&" "&C2` would pass, and a connection URL built from cells would be reported as `url_credentials`. Needs four things: cells inside an array or spill range must not count as literal; filled-down joins need shared-formula translation; numbers must be integers only; and output needs a budget, such as 8 MiB, with `computed_text` beyond it. | Deferred. |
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
  - the expected outcome, with a one-line reason.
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

- **Size classes.**

  From M upwards a workbook has one staffing sheet of the size shown, plus a
  lookup sheet and a summary sheet of under 100 rows each.

  | Class | Staffing sheet | Formulas |
  |---|---|---|
  | S | 50 rows × 8 columns, no other sheet | about 100 |
  | M | 1,000 rows × 10 columns | about 3,000 |
  | L | 10,000 rows × 12 columns | about 30,000 |
  | XL | 25,000 rows × 12 columns | about 75,000 |

  At roughly 40 bytes of XML per cell, XL expands to about 12 MB, under the
  20 MB bound. This is an estimate. The corpus run records the real expanded
  size of each class. If the existing structural limits refuse the XL
  workbook, the run records the largest size they accept, and that size
  becomes XL.

**Benign workbooks expected to pass (the false-positive set):**

- B01: a staffing table using `COUNTIF`, `COUNTIFS`, `SUMIF`, `SUMIFS`,
  `SUM`, `AVERAGE`, `ROUND`, `IF` with literal outcomes, `VLOOKUP`,
  `INDEX`/`MATCH`, `XLOOKUP`, and references to a lookup sheet. All four
  profiles at every size class.
- B02: whole-column and absolute ranges in each row's `COUNTIF`, at 1,000
  and 10,000 rows (the round-2 false positive).
- B03: shared formulas filled down (P3).
- B04: dynamic arrays (`FILTER`, `SORT`, `UNIQUE`) with sheet metadata.
- B05: number formats: built-in formats, `0.0`, `#,##0.00`, `dd.mm.yyyy`,
  `0%`, a space-separated currency code, `#,##0.00\ [$₴-422]`, the accounting
  formats with `_-`, and a Cyrillic currency word.
- B06: conditional formatting and data validation with closed formulas, and a
  list validation with literals.
- B07: defined names: a print area, an autofilter database, and a named range
  used by `SUM`.
- B08: notes and threaded comments, external hyperlinks, merged cells, an
  autofilter, frozen panes, and a header and footer with page fields.
- B09: a literal-only workbook, with the flag (the #4832 case) and without
  it.
- B10: a `.docx` with an embedded chart workbook that holds closed formulas.
- B11: the decoys: `&` and a text function name inside a string literal, and
  a function name inside a quoted sheet name, with nothing else to report.

**Benign workbooks expected to ask in v1 (known limits, reported apart from
false positives):**

- K01: a full-name join, `B2&" "&C2`.
- K02: a total line joining a literal with `SUM`.
- K03: `TEXT` applied to a date.
- K04: a chart.
- K05: a pivot table.
- K06: a picture in a drawing.
- K07: a quarter-label format with a letter glued to the digits.
- K08: an English password column header in a workbook with formulas.

**Positive controls expected to be caught (the missed-positive set).** Each
runs in all four profiles unless stated:

- **Review round 1:** `CONCAT` over a range of two halves; `TEXTJOIN` over a
  range; an `&` join across two sheets. Expected `computed_text` (R1).
- **Review round 2:** a chain through `=A1` and then `&`; a chain through two
  copies and then `&`; `CONCAT` over a range of formula cells. Expected
  `computed_text`.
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
- **New rules:** expected `computed_text` for each of:
  - a connection URL whose password comes from another cell through `&`
    (option F would report `url_credentials`);
  - a number computed by arithmetic after a password label (R4);
  - a lookup result after a `Bearer` label (R4);
  - a label returned by `IF` before a literal value (R4);
  - a token prefix glued to `@` in a format (R2);
  - a password label before a digit placeholder (R2);
  - the same label in a conditional-format `dxf` (R2);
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
- **Incomplete analysis:** an unbalanced quote, an unknown character and an
  orphan dependent are expected as `computed_text` with rule `unreadable`.
  The existing structural limits are expected as `document_invalid`.
- **Existing fixtures:** `format-literal.xlsx` and `formula-literal.xlsx`
  keep their specific class. `forced-recalc.xlsx` stays `computed_text`,
  and is now also expected without the flag.

**Lexer property test.** A generator builds two kinds of formula: random
closed formulas, and formulas that hold one disallowed call or one `&` in
code. It adds decoys of the same text inside string literals and quoted sheet
names. The generator knows which is which, so it serves as the oracle.
Acceptance:

- no formula with a disallowed construct in code classifies as closed;
- formulas with decoys alone classify as closed.

### Metrics

Each metric is reported separately, per profile and size class:

| Metric | Definition | Target |
|---|---|---|
| False-positive rate | Benign expected-pass workbooks that get any warning, divided by all benign expected-pass workbooks. | 0 |
| Known-limit rate | K workbooks that ask, divided by all K workbooks. | 100%, reported so the remaining confirmations are visible |
| Missed-positive rate | Positive controls that send with no warning, divided by all positives. | 0 |
| Misclassified positives | Positives caught with a class other than the labelled one. | Reported; not counted as misses |
| Incomplete on benign | Benign workbooks inside the envelope that get `document_invalid` or `unreadable`. | 0 |
| Cost | Median and p95 inspection time and peak RSS, for `main` and the candidate, on identical bytes. At least five runs each, on one quiet machine, recorded with the machine, the revision and the time. | The budgets in "Bounded cost" |

The results go to a committed JSON record under `evidence/`. The record holds
the corpus version, the candidate commit and tree, and the outcome of each
case.

### Retained results, assessed against this design

These are predictions from reading the code; the corpus run must demonstrate
them.

| Retained result | Recorded outcome | Predicted v1 outcome |
|---|---|---|
| Round-3 output (base `1b63d879a`): direct `CONCAT` of two halves; chains through `=A1`, `TRIM` and `CONCAT`; range joins over formula cells. Each with and without cached placeholders. 14 rows. | With the flag: `computed_text`. Without the flag: no warning. `main` decides these the same way by code reading. | `computed_text` in every row, with and without the flag. |
| Round-3 output: the join of a name with `SUM` and `IF`, with the flag and without. | Flag: `computed_text`. No flag: no warning. | `computed_text` in both (known limit K01). |
| Round-2 finding: one `COUNTIF` or `SUMIF` per row at 100 to 1,000 rows, with the flag. | `main` (by code reading): `computed_text` at every size. The `80abdb633` attempt: no warning at 300 rows, `computed_text` at 500 and 1,000. | No warning at every size. |
| Round-4 finding: seven function-built forms. | Flag: `computed_text`. No flag: no warning. | `computed_text` in both. |
| `telegramOfficeDocuments.integration.test.ts:108`: literal cells with the flag. | Sends. | Sends. |
| `:132` "literal" (a synthetic token in a cell). | `api_token`. | `api_token`. |
| `:132` "formula" (`CONCAT` of two cells). | `computed_text`. | `computed_text`. |
| `:132` "custom formatting" (`0.0`). | `computed_text`. | Sends (a deliberate change). |
| `service.test.ts:541` `forced-recalc.xlsx`. | `computed_text`. Its no-flag variant: no warning. | `computed_text` in both. |

### Test expectations that change

- The "custom formatting" case at
  `telegramOfficeDocuments.integration.test.ts:132` uses `0.0` in a flagged
  workbook and expects `computed_text`. R2 passes `0.0`. The case becomes a
  benign pass, and a glued-literal format becomes the positive.
- The positives that do not depend on the flag add no-flag variants of
  `forced-recalc.xlsx`.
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
- a stored record from before the change, with no locations.

Each case renders at 390, 820 and 1440 px, in English and Ukrainian, light
and dark.

### Review checks

- The label commit comes before the implementation commit.
- The results file was produced by the committed driver at the candidate
  commit.
- Every rule has its controls, and every closed-list entry has its reason.
- `fullCalcOnLoad` takes no part in the decision.

## Residual risks

1. **Text the reader decodes or assembles by eye** is outside the guarantee,
   as it is for text files.
2. **Number displays that only look like a pattern.** An example is a long
   run of digits after a colon. Such a display carries one number's digits,
   15 to 17 significant at most, so it cannot carry a random credential. It
   is not checked.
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

## Deferred — not currently justified

- **Exact evaluation of literal joins** (option F). Trigger: the corpus or
  field reports show joins as the main cause of the confirmations that
  remain. It needs its own review covering spill ranges, shared-formula
  translation, number rendering and an output budget.
- **Charts, drawings with pictures and pivot tables** in R3.
- **More functions:** `INDIRECT`, `OFFSET`, `HYPERLINK` and `T` (closed by
  the same argument, and not needed by the corpus), and data tables.
- **Refined number formats**, such as currency codes glued to values.
- **Moving Office inspection to a worker.** Trigger: a measured event-loop
  block above the budget.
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
