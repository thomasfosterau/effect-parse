---
"@thomasfosterau/effect-parse": minor
---

Left-recursive grammars parse as written.

- `Parser.rule(name, () => parser)` defines a rule that may refer to itself, directly or through other rules, before consuming any input: `expr = expr "-" term | term`, or a chain such as `a.b[c]`. It groups to the left, and works interpreted, compiled, streamed and in `Syntax` trees. A rule that isn't left-recursive runs exactly like `Parser.suspend`.
- `Parser.leftRecursion(grammar)` lists the left-recursive rules of a grammar and the path each takes back to itself, without running it.
- A left-recursive `Parser.suspend` now fails with the new `ErrorKind` `"LeftRecursion"`, naming the parsers in the loop, instead of `"TooDeep"`. An exhaustive match over `ErrorKind` needs the new case.
