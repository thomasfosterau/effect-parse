---
"@thomasfosterau/effect-parse": minor
---

`Markdown` reads maths, and can leave raw HTML out.

- The new `math` extension reads `$…$` and `$$…$$` in text as `inlineMath` nodes, and `$$…$$` on lines of its own as a `math` block. It is off by default and not part of `Markdown.gfm`. A `switch` that covers every node type needs these two.
- `Markdown.parser` and `Markdown.parse` take `html: false`, which reads tags and comments as text rather than as `html` nodes.
