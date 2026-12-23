---
"@thomasfosterau/effect-parse": minor
---

Search syntax trees by structure: `Syntax.query` compiles patterns in a subset of Tree-sitter's query language (kinds, fields, anonymous nodes, wildcards, `ERROR`, alternatives, quantifiers, captures and the predicates `#eq?`, `#not-eq?`, `#match?`, `#not-match?` and `#any-of?`), and `Syntax.matches` and `Syntax.captures` run them on a tree or on a range of it. Capture names are inferred from a literal query, and a malformed one is a `Syntax.QueryError` with its position.
