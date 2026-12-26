---
"@thomasfosterau/effect-parse": minor
---

**Breaking:** the `Markdown` module is gone. This package is for building parsers, and the Markdown parser is now `@thomasfosterau/effect-document/Markdown`, which also reads maths and can leave raw HTML out.

There, options are `Option`s and `extensions` is a whole set: `Markdown.parse(text, { extensions: Markdown.gfm })` is `Markdown.parse(text, { extensions: Option.some(Markdown.gfm) })`, and `{ extensions: { tables: true } }` is `{ extensions: Option.some({ ...Markdown.commonmark, tables: true }) }`. The tree is the same.
