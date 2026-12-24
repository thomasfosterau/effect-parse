# Architecture

effect-parse is a port of two Rust parser-combinator libraries, [nom](https://github.com/rust-bakery/nom) (8.x) and [winnow](https://github.com/winnow-rs/winnow) (0.7.x), to TypeScript in the style of [Effect](https://effect.website) 4. This document is the broad view: how a parser runs, how it is compiled, streamed and turned into a syntax tree, and why. What each export does, and its edge cases, is in its doc comment; the details of each subsystem are in the header comment of its internal module.

## The core

A `Parser<A, E = never, R = never, I = string>` is a _step_ over a mutable cursor, as in winnow: `(state) => A | Fail`. The `State` (`Input.ts`) holds the input, the position, the mode of the last failure and the diagnostics. Alternatives backtrack by resetting the position, which is cheap. A failure records a small error record on the state and returns the `Fail` sentinel, so a successful step allocates nothing for errors.

Parsers are Effect values: pipeable with dual APIs (`Parser.map(p, f)` and `p.pipe(Parser.map(f))`), usable in generators (`Parser.gen`), with a typed error channel `E` for user failures and a requirements channel `R` for services, which replace winnow's `Stateful` input.

**Inputs.** `Input = string | Uint8Array | ReadonlyArray<unknown>`, winnow's `&str`, `&[u8]` and `TokenSlice`. Offsets are UTF-16 code units, bytes or elements, and always absolute. Strings are parsed natively rather than encoded to bytes: scanning bytes is faster, but text parsers mostly produce strings, and building a string from bytes costs several times more than slicing one. Binary sources (`ArrayBuffer`, `DataView`, other typed arrays) are viewed as a `Uint8Array` of the same memory, so slices stay zero-copy `subarray`s.

**Text.** nom's and winnow's character parsers are ASCII. `Text.make(encoding)` builds every text parser from one generic implementation for an `Encoding` (a record with `decode`, `width`, `encode` and `text`), so one grammar parses JavaScript strings, UTF-8, UTF-16 and Latin-1, and users can add encodings. Text parsers never match malformed input, and report a sequence cut off at the end of partial input as `Incomplete`.

**Errors.** Modes are winnow's: `Backtrack`, `Cut` and `Incomplete`. The public `ParseError<E>` is one `Schema.TaggedError` with the offset, kind, expected set, context labels and a typed `cause`. Three heuristics make messages better than nom's or winnow's without annotations: `alt` merges the expected sets of branches that fail at the same offset, parsers that stop without failing leave _hints_ of what else they would have accepted, and the runner reports the _furthest_ recoverable failure when it lies past the final one. `cut` and successful lookaheads bound the furthest rule, and a failure with a user `cause` is never outranked. Reports and LSP diagnostics read the input through one index of its lines (`internal/diagnostics.ts`), shared by all the errors of a parse.

**Left recursion.** `Parser.rule` parses left-recursive rules by bounded left recursion (Medeiros, Mascarenhas and Ierusalimschy, [Left Recursion in Parsing Expression Grammars](https://arxiv.org/abs/1207.0443)): while a rule runs, a frame on the state holds its best match at that offset, a re-entry there returns it, and the rule runs again until the match stops growing (`internal/recursion.ts`). It keeps no memo table: frames exist only for the rules that are running. Whether a rule can re-enter itself is decided from its description on first use (`internal/leftmost.ts`), so other rules cost what `suspend` does. While a rule grows, what a parser returns at the rule's own offset depends on the frame as well as the input, so streaming checkpoints and syntax-node reuse are off at that offset. Compiled, a left-recursive rule is a `Parser.combinator` over its body, which needs nothing from the compilers. The same analysis, and a second run that watches for a `suspend` re-entered without progress, tell a left-recursive `suspend` (`"LeftRecursion"`) from input that is nested too deeply (`"TooDeep"`).

## Modules

| Module | Role |
| --- | --- |
| `Parser` | The type, combinators and runners |
| `Input`, `ParseError` | The cursor and the `Fail` protocol; the error and its rendering |
| `Token`, `Ascii`, `Binary`, `Bits` | Token, ASCII, binary and bit-level parsers (winnow's `token`, `ascii`, `binary`) |
| `BinaryCodec` | Binary formats described once: a parser from `Binary` and `Bits`, paired with its encoder |
| `Text`, `Encoding` | Unicode text in any encoding |
| `Expression` | Pratt / precedence-climbing parsing (nom-language's `precedence`) |
| `Lexer` | Whitespace, comments, lexemes and indentation (megaparsec's `Lexer`) |
| `Compiler` | Opt-in compilation: `jit`, `closure` and `wasm` |
| `Grammar` | A grammar as data, EBNF and railroad diagrams, and lints |
| `ParserStream` | Parsing Effect `Stream`s and web streams as they arrive |
| `ParserSchema` | Parsers and printers derived from annotated `Schema`s |
| `Syntax` | Concrete syntax trees and incremental reparsing |
| `Markdown` | CommonMark and GFM documents to a typed tree |
| `Nom` | nom's names for the same combinators |

The main API uses winnow's names in camelCase; `Nom` aliases nom's. Where behaviour departs from either library (`eof` on partial input, the progress check on every repetition, recovery from where the failing parser started), the export's doc comment says so.

## Compiled parsers

A grammar of combinators runs as a tree of megamorphic closure calls that allocate intermediate values. On the JSON example the hand-fused equivalent was about eight times faster, and turning off error bookkeeping saved under 7%: the cost is the structure, not the diagnostics. Rust gets winnow the fused version through monomorphization and inlining; effect-parse compiles it, following Effect 4's Schema compiler: parsers _describe_ themselves, a compiler turns descriptions into fast code with no diagnostics, the runners use it transparently, and the interpreter stays the reference implementation that produces every error.

**Descriptions.** Every parser carries an internal description node next to its step (`internal/node.ts`). Nodes refer to their child parsers, so a child's step is always at hand for fallback and recursion is a reference. Describing costs one small object per combinator call and nothing while parsing. What can't be described (`Parser.make`, `gen`, `flatMap`'s continuation) is `Opaque`, and runs its interpreted step inside compiled code; `Parser.combinator` lets an algorithm the compilers don't know (the Pratt loop, `permutation`) build its step from its children's compiled steps.

**Opt-in.** `Compiler.jit(p)` registers `p` with a backend and returns `p` itself: no new parser type and no new runner. Code is built lazily on the first run, per input kind, and cached. Compilation is a visible decision at the grammar's definition rather than automatic, because callbacks may then run twice or not at all, because its cost should be predictable, and because probing for `new Function` is reported under a Content Security Policy. Each backend is its own function and the runners reach them through a registry (`internal/compiler/registry.ts`), so a bundle contains only the backends it uses.

**Identical results.** Compiled code returns a value, or `Fail` with only the mode set. On any failure the runner discards the attempt and re-runs the interpreter, so every `ParseError` is the interpreter's, byte for byte. Compiled code may report `Incomplete` itself, but only where the interpreter does, with the same `needed`. Differential suites (`test/Compiler.test.ts`, `test/Streaming.test.ts`, `test/Syntax.test.ts`) run every example grammar with every backend and interpreted, on generated, mutated and truncated inputs, and require the same `Result`.

**Pipeline.** The compilers walk the graph of descriptions once per root and input kind: which nodes compile, whose outputs are used, which are shared or recursive (those become functions; `internal/compiler/graph.ts`), and each node's first set (`internal/compiler/first.ts`), which turns an `alt` or `dispatch` into a switch on the next unit. Code is then specialized per input kind and encoding: token sets become comparisons or tables, unused values are never built, floats are converted without slicing, and `Object.fromEntries` over a repetition of pairs becomes assignments.

**Backends.**

- The closure compiler (`internal/compiler/closure.ts`) builds one specialized closure per node and never generates code, so it works under a CSP.
- The JIT (`internal/compiler/jit.ts`) emits one JavaScript function per rule and inlines the rest as straight-line code with the cursor in a local, falling back to the closure compiler where `new Function` is unavailable.
- The WebAssembly compiler (`internal/compiler/wasm.ts`) exists because recognising the input, not building values, dominates the JIT. It copies the input into linear memory and scans it with generated WebAssembly (SIMD where available), recording only decisions and data in a trace; a generated JavaScript builder then reads the trace and builds the value with the same callbacks. Parts with no WebAssembly form run as _islands_, calls back into JIT code. When the trace cannot grow part-way through a scan, the state is rewound and the JIT parses again from where the scan began, so islands and callbacks that already ran run again even when the parse succeeds; this is one more reason callbacks must be pure.

## Streaming

In partial mode a parser only succeeds on what it has seen: anything that would look past the end reports `Incomplete`. So a value parsed from a prefix is the value a parse of the whole input would produce, which is what lets `ParserStream.parseAll` parse a document as it arrives. When an attempt runs out of input, each repetition on the way out records a checkpoint (`internal/resume.ts`); the next attempt, with more input, re-enters from the root but resumes each repetition from its checkpoint, so it re-parses only the path to where the input ran out. Scans (`takeWhile`, `takeTill`, `takeUntil`, `tillLineEnding`) checkpoint the same way, saving how far they read, so a long value waiting for its delimiter is read once in all; the compilers' resumable builds hand a scan with a checkpoint to its interpreted step, and skip the lookup for scans entered past the last checkpoint. `parseMany` keeps the checkpoints of its unfinished value between chunks and drops them once a value is consumed, since they are keyed by offset. Attempts wait until half as much input again has arrived, which keeps the total work linear. Compiled parsers have a resumable build that keeps the same checkpoints. On failure the buffered input is parsed again by the interpreter, so the error is the one a one-shot parse gives. Every stream runner bounds its buffer (`maxBufferSize`), since a stream is the one input whose size the caller doesn't choose.

## Syntax trees

`Syntax` gives grammars a mode like [Tree-sitter](https://tree-sitter.github.io)'s. `Syntax.node`, `token` and `field` annotate an existing grammar; every compiler treats them as identities, so one grammar serves `Parser.parse` and `Syntax.parse`. Trees are stored as _green_ nodes (relative offsets, no parent), as in Roslyn and rust-analyzer, so unchanged subtrees are shared between versions; `SyntaxNode` is the _red_ view built while navigating. Nodes built by an abandoned attempt are dropped when the cursor rewinds past them (`internal/syntax.ts`). `Syntax.reparse` is incremental packrat parsing (Dubroy and Warth, 2017) on the annotated rules: a node is reused when the input its parse looked at, which the builder records, is unchanged. That can include input before the node: a layout parser (`Lexer`) that reads the column looks back to the start of the line. A node whose parse depends on a line fold around it is never reused. A reparse returns the same tree, values and errors as a fresh parse.

`Syntax.query` parses Tree-sitter's query syntax with this package's own combinators into patterns, and `Syntax.matches` walks the green tree in document order, testing kinds and fields there and building red nodes only for what may match (`internal/query.ts`). A range prunes the walk to the nodes that overlap it.

## Parsers from schemas

`ParserSchema.toParser` and `toPrinter` derive a parser and its printer from an Effect `Schema`, as `Schema.toEquivalence` derives an equivalence: a walk over the AST that reads a node's annotation first, then falls back on its tag. The parser returns the schema's type with its checks and transformations applied, decoding each transformation once on its own node. Derived parsers are built from public combinators, so they compile.

## Grammar introspection

`Grammar` reads the descriptions that the compilers use. `internal/grammar/rules.ts` decides which parsers are rules (those the user named, and those a `suspend` stands for) and names them; `describe.ts` turns their nodes into the public model, which the EBNF and railroad printers write. The model is of the language alone, so mapping and error combinators vanish, and what a function hides is an explicit `Opaque` or `Restricted` term.

The lints read the nodes, as the model leaves out what they need. `NullableRepeat` and `LeftRecursion` use the search of `internal/leftmost.ts`. `ShadowedAlternative` (`shadow.ts`) compares the first few tokens each alternative can begin with, rather than the compilers' first sets, which hold one unit and depend on the input kind. Both sides of the comparison err towards reporting nothing.

## Markdown

Markdown isn't context-free: a line belongs to whichever containers are open, a run of `*` means what its neighbours and the runs before it make it mean, and a definition at the end changes a link at the start. So `Markdown` follows the two phases of the CommonMark spec's appendix. `internal/markdown/blocks.ts` reads the document a line at a time into blocks, and `inlines.ts` then parses the text of each leaf block. The parts that are grammars (tags, link destinations, autolinks, fences, delimiter rows) are parsers in `grammar.ts`, run where a phase has reached.

Three rules keep it linear and safe on hostile input. Neither phase recurses, so depth is a limit the caller sets and not the size of the stack. A search that finds nothing is remembered, so the same text isn't searched again. And a leaf's text carries the offsets it came from (`source.ts`), so spans are exact where a container's markers were taken out.

Nothing else imports these modules, the table of character references least of all, which `check:dist` verifies; the table is unpacked the first time a document has a reference to look up.

## Performance

`vp run bench` measures the JSON example (0.58 M characters). Compiled with the JIT, the grammars run 4.6–8.7 times as fast as interpreted, and the WebAssembly compiler is a further 1.2–1.6 times as fast; `json-fast.ts`, which builds objects with `Parser.fromEntries`, matches a hand-fused parser. Against `JSON.parse` (`vp run bench:native`), compiled parsers take 1–6 times as long depending on the document.

### Against other JavaScript parser libraries

`vp run bench:libraries` times this package and other libraries on the same JSON documents (pretty-printed records), each library's grammar written in its own idiom (`bench/libraries`). Each time is the median over three processes of the best of 15–25 interleaved runs, with its ratio to `JSON.parse`. A monthly workflow measures again on a GitHub runner and proposes the new table.

<!-- library-table -->

Node 26.15.1, AMD EPYC 9V45 96-Core Processor:

| Parser                              | 1 KB            | 60 KB           | 600 KB         |
| ----------------------------------- | --------------- | --------------- | -------------- |
| `JSON.parse`                        | 3.07 µs         | 0.110 ms        | 1.02 ms        |
| effect-parse `json-fast.ts`, JIT    | 6.34 µs (2.1×)  | 0.226 ms (2.0×) | 2.18 ms (2.1×) |
| effect-parse `json.ts`, JIT         | 8.43 µs (2.7×)  | 0.317 ms (2.9×) | 3.13 ms (3.1×) |
| Chevrotain 13.6.0                   | 21.0 µs (6.9×)  | 0.768 ms (7.0×) | 11.6 ms (11×)  |
| Peggy 5.1.1                         | 45.2 µs (15×)   | 2.42 ms (22×)   | 25.3 ms (25×)  |
| effect-parse `json.ts`, interpreted | 45.6 µs (15×)   | 1.81 ms (16×)   | 18.3 ms (18×)  |
| Parsimmon 1.18.1                    | 0.126 ms (41×)  | 5.26 ms (48×)   | 52.7 ms (52×)  |
| Parjs 1.3.9                         | 0.226 ms (74×)  | 8.99 ms (81×)   | 105 ms (102×)  |
| Ohm 17.5.0                          | 1.77 ms (577×)  | 103 ms (931×)   | 1.08 s (1054×) |
| Arcsecond 5.0.0                     | 8.03 ms (2619×) | —               | —              |

<!-- /library-table -->

Arcsecond is quadratic in the input, so it is timed on the small document only. The machine differs from run to run, so compare the ratios, not the times, with an older table.
