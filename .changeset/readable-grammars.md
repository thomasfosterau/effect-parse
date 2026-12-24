---
"@thomasfosterau/effect-parse": minor
---

A `Grammar` module that reads a grammar back from its parser, without running it.

- `Grammar.describe(parser)` gives its rules as data: sequences, choices, repetitions, terminals, references to other rules, and what a function hides as `Opaque`.
- `Grammar.toEbnf(parser)` writes it as EBNF, in the W3C's notation or, with `{ dialect: "iso" }`, that of ISO/IEC 14977.
- `Grammar.toRailroad(parser)` lays it out as railroad diagrams, in JSON for a renderer to draw.
- `Grammar.lint(parser)` finds alternatives that can never match, repetitions of what can match nothing, endless left recursion and recursive parsers without a name.

`Parser.named` now also makes a parser a rule of its grammar's description.
