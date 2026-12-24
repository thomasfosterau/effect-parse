---
"@thomasfosterau/effect-parse": minor
---

A `Markdown` module: CommonMark 0.31.2 to a typed syntax tree, with GitHub Flavored Markdown's tables, strikethrough, task list items and autolink literals, and footnotes, each optional.

- `Markdown.parse(input, options)` parses a document, and `Markdown.parser(options)` is the same as a `Parser`, for streams and the other runners. `options.extensions` turns on `tables`, `strikethrough`, `taskListItems`, `autolinkLiterals` and `footnotes`; `Markdown.gfm` is all of them.
- The tree has the nodes and fields of mdast, with a `span` on every node and `Option` for absent values. Each node has a type and a `Schema` of the same name (`Markdown.Root`, `Markdown.Heading`, `Markdown.Link`, …), which encodes to plain JSON; `Markdown.Inline`, `Markdown.Block` and `Markdown.Node` are their unions, and `Markdown.Encoded` is the type of the JSON.
- No content fails to parse. Documents beyond `maxDepth` (`Markdown.defaultMaxDepth`, 200, unless given) or `maxLength` fail with a `ParseError` whose `cause` is a `Markdown.LimitError`.
- Raw HTML and URLs are kept as written: sanitise what you render.
