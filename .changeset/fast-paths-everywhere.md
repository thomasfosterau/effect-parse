---
"@thomasfosterau/effect-parse": patch
---

Parse faster and allocate less, in every backend:

- Most literals, tokens and small combinators take 20–75% less time on the JIT, and it now compiles `Expression.expression`, `separatedFoldl1`/`separatedFoldr1`, `repeatTill`, `permutation`, `Token.take` and `Ascii.tillLineEnding` itself, instead of leaving them to the closure compiler: expression grammars run 2 to 4 times as fast.
- A failing parse is 3 to 6 times as fast, because a returned `ParseError` no longer captures a stack trace (it only showed this package's internals). `Parser.parseSync`, which throws the error, still gives it one, starting at the caller.
- The interpreter scans runs of known character sets with a table (about twice as fast on words, 10 times on long runs), allocates a third less for each failed attempt, and about 30% less for each run of a `Parser.gen` body.
- `Syntax.reparse` takes 10–20% less time on a large document.
