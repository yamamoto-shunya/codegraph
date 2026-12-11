# Constraint graph

CodeGraph reads the rules a project states on its fields and ties the same field across layers, so a
change to one rule can be checked against the others. Read from the AST, deterministic, no LLM.

## What is read

| Layer | Source | `origin` |
|---|---|---|
| value | TypeScript/JS `if` guards that throw or return an error status | `if-guard` |
| value | Zod chains, JSX `<input>` attributes | `zod`, `jsx-attr` |
| type | string-literal unions | `union-type` |
| type | Kotlin Bean Validation (`@Size`, `@Min`, `@Pattern`, `@NotBlank`, …) | `bean-validation` |
| value | Kotlin `require` / `check` / `requireNotNull` / `when … else -> throw` | `require`, `check`, `when` |
| db | MySQL `CREATE TABLE`, `ALTER TABLE` (ADD / MODIFY / CHANGE / RENAME / DROP COLUMN, ADD CHECK), `DROP TABLE`, `RENAME TABLE` | `ddl` |
| db | jOOQ `createField(...)` and `constraint(...).check(...)` | `jooq` |
| db | jOOQ generated enum classes (the literals of an `asEnumDataType` column) | `jooq-enum` |

Python/Pydantic is not read.

## Data model

- `constraint` node kind; ids are `constraint:<hash>`. Details live in the side table
  `constraint_metadata(node_id → nodes, metadata JSON)` because `nodes` has no metadata column;
  `v_constraints` joins them. Constraint nodes are filtered out of every symbol listing and search.
- Edges: `constrains` (rule → the field's owner symbol), `validates` (validator → validated function),
  `deviates_to` (rule → the function holding the violation path), `maps_to` (rule ↔ rule, across layers).
- Both kind lists are append-only and must stay byte-equal with `codegraph-kernel/src/buffers.rs`.

## Extraction

`src/extraction/constraints/`. It runs after either engine inside `extractFromSource`, from a second parse,
and only for a file `mayHoldConstraints` (`shapes.ts`, a text read) says could hold a rule and that is under
512 KB. The kernel's raw-buffer fast path is skipped for such a file. It is **not** ported to the Rust
kernel: that is the follow-up, and the output of the two engines is compared without constraint nodes
(`kernel-tsjs-parity.test.ts`). A DDL column is not made a symbol (a `field` called `id` per table pushed
common names past the resolver's ambiguity ceiling), and neither is a table: SQL files make constraint nodes
and a `file` node only, so a plain `codegraph_explore` never renders a `.sql` source.

Rules read: TypeScript guards (a bound may be a constant imported from another file, read from the project's constant of that name when the rules are read, and a flag set from a comparison such as `exceedMaxRows: rows.length > 19` counts as a guard), Zod and yup (`string().max(n)` is a length, `number().max(n)` a bound, `required()`, `oneOf`, `matches`; the owner is the schema variable, or the nearest folder that names something when the variable says nothing), unions, JSX attributes, react-hook-form `rules` / `register` and MUI `inputProps` / `slotProps`, GraphQL `input` fields (required or optional; `.graphql`, `.graphqls`, `.gql`), and the pattern of a method added with `yup.addMethod`; Kotlin Bean Validation, `require` / `check` /
`when` and Valiktor (`validate(X::p).hasSize(a, b)`, `isBetween`, `isNotBlank`, `isLessThan…`, `matches`,
`isIn`, with a literal or a same-file `const val` as the argument); MySQL columns, checks and keys
(`PRIMARY KEY`, `UNIQUE [KEY|INDEX]`, `ADD CONSTRAINT … UNIQUE`, `CREATE UNIQUE INDEX`, and the `DROP`s of
them); jOOQ columns, checks, enums and `createUniqueKey` keys (constants mapped back to columns through the
same file's `createField`; a key with a column that cannot be mapped is dropped). Keys have `ruleKind`
`unique` / `primary_key`, `keyColumns` and `keyName`, no bounds, and are never joined across tiers.

## Which rules answer for the database

`src/graph/constraint-tiers.ts`. One source per table, in this order:

1. jOOQ, for every table it declares (generated from the schema, the name the code links to);
2. a schema snapshot file (`schema-snapshot.sql`, a dump), when the project keeps one;
3. the migrations folded in version order (natural order: `V10` after `V9`).

Keys follow the same rule as columns. A dropped column takes the keys that name it; `DROP INDEX`,
`DROP KEY` and `DROP PRIMARY KEY` remove the key.

## Cross-layer join

`src/resolution/constraint-tier-synthesizer.ts`, registered in `SYNTH_PASSES` (`constraintTierEdges`).
Identity is `normalizedTarget` (`invoiceCode`, `invoice_code` → `invoice_code`). A generic name (`id`,
`status`, `name`, …) only joins owners that read the same (`InvoiceRequest` ~ `invoices`); a rule joins at
most 6 others. Edges carry `synthesizedBy: 'constraint-tier'`, so every synthesis refresh rewrites them and
a sync keeps them true. A file that may hold a rule is a synthesis input (`hasSynthesisPattern`).

`src/graph/constraint-mismatch.ts` reads differences from the rules and links at query time: a differing
bound or set of allowed values is an `ERROR`; a DB length bound no other layer states is a `WARNING`. A name
shared by many tables, with no owner match, is not reported. A jOOQ enum column is compared by its values,
never by its `VARCHAR(n)` storage width.

## MCP

`codegraph_explore` and `codegraph_impact` take `includeConstraints` and `summaryOnly` (both default
false, so existing answers do not change). Explore sets aside 25% of its budget (1,500–6,000 characters)
before building the source answer. The section (`src/graph/constraint-report.ts`) lists mismatches (at most
a third of its room), then DB → TYPE → VALUE rules (each layer gets its first three before any gets more),
deviation paths and validator bindings, and ends with a Completeness Note when it left entries out. Zero
rules is a sentence, never `isError`. A field named like a secret has its value withheld.

The section is scoped by the question, not by the files of the answer (`terms`, the words of the query). A
rule of a file with more than 40 rules (a snapshot, a long migration) is shown only when its table or field is
named; the rest is counted in a closing line. A table named by the question, or holding a rule in scope, is
shown as its one source leaves it, keys included, whether or not its file is in the answer. An index whose
`indexed_with_extraction_version` is below the engine's gets a line saying so and that re-indexing (the user's
call) brings in the rules it predates.
`summaryOnly` on explore finds its files by search, not by running explore: running it would record source
as delivered that was not.

## Known limits

- The TypeScript `if` guard is noisy (small comparisons such as `i < 0`); it is the largest origin by count.
- `requireNotNull` carries only nullability, and joins to a column of the same name.
- Hand-written DDL parser: no `CREATE TABLE … LIKE`, no partition clauses, no triggers, no foreign keys.
- A rule on the `value` of a value class (`SegmentNameJa::value`) is named by the class (`segment_name_ja`,
  `valueObject: true`) and joins the field whose name is a suffix of it (`name_ja`), of an owner that reads the same;
  what a yup `.test(...)` / `.when(...)` callback does is not read (the field is marked with `customChecks`); GraphQL enum values are not compared; an argument that is not a literal or a same-file `const val` drops the rule.
