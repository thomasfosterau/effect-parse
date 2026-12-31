/** Layout-sensitive grammars and documents, shared by the `Lexer` tests and the differential suites. */
import * as Match from "effect/Match"
import { Ascii, Lexer, Parser, Syntax, Token } from "../src/index.js"
import { mutations } from "./generators.js"

const lineComment = Lexer.lineComment("#")
/** Skips newlines too: what goes between the lines of a layout. */
export const scn = Lexer.space({
  whitespace: Ascii.multispace1,
  lineComment,
  blockComment: Lexer.blockComment("(*", "*)", { nested: true })
})
const sc = Lexer.space({ whitespace: Ascii.space1, lineComment })
const lexeme = Lexer.lexeme(sc)
const symbol = Lexer.symbol(sc)
const word = lexeme(Ascii.alpha1)

/** A nested list: a word, then more indented words below it. */
export interface Outline {
  readonly text: string
  readonly items: ReadonlyArray<Outline>
}

const entry: Parser.Parser<Outline, Lexer.IncorrectIndent> = Lexer.indentBlock(
  scn,
  Syntax.node(word, "word"),
  Syntax.node(
    Parser.suspend(() => entry),
    "entry"
  )
).pipe(Parser.map(([text, items]) => ({ text, items })))

export const outline = Parser.terminated(Parser.repeat(entry), Parser.seq(scn, Parser.eof))

/** One statement of a language with Python's blocks. */
export type Statement =
  | { readonly _tag: "Pass" }
  | { readonly _tag: "If"; readonly test: string; readonly body: ReadonlyArray<Statement> }

const ifStatement = Lexer.indentBlock(
  scn,
  Parser.delimited(symbol("if "), word, symbol(":")),
  Parser.suspend(() => statement),
  { required: true }
).pipe(Parser.map(([test, body]): Statement => ({ _tag: "If", test, body })))

const statement: Parser.Parser<Statement, Lexer.IncorrectIndent> = Syntax.node(
  Parser.alt(ifStatement, symbol("pass").pipe(Parser.as<Statement>({ _tag: "Pass" }))),
  "statement"
)

export const python = Parser.terminated(Parser.repeat(Lexer.nonIndented(scn, statement)), Parser.seq(scn, Parser.eof))

/** A statement on one line. */
export const showStatement: (s: Statement) => string = Match.type<Statement>().pipe(
  Match.tagsExhaustive({
    Pass: () => "pass",
    If: ({ body, test }) => `if ${test} { ${body.map(showStatement).join("; ")} }`
  })
)

/** Fields whose words may continue on indented lines, as in an email's header. */
export const fields = Parser.terminated(
  Parser.repeat(
    Lexer.lineFold(scn, (fold) =>
      Syntax.node(
        Parser.separatedPair(
          Ascii.alpha1,
          Token.literal(":"),
          Parser.repeat(Parser.preceded(fold, Syntax.node(Ascii.alpha1, "word")))
        ),
        "field"
      )
    )
  ),
  Parser.seq(scn, Parser.eof)
)

const outlineDocs = [
  "a\n  b\n    c # one\n    d\n\n  e\nf\n",
  "a\n\tb\n\tc\n\t\td (* x\n (* y *) *)\n",
  "a\n    b\n  c\n",
  "a b"
]
const pythonDocs = [
  "if a:\n  pass\n  if b:\n      pass\n  pass\npass\n",
  "if a:\npass\n",
  "if a: # x\n\n  pass\n pass",
  " pass"
]
const fieldDocs = ["to: ann\n bob\n   cat\nre: x y\n", "a:\nb: c", "a: b\n  c: d\n"]

const edited = (docs: ReadonlyArray<string>, alphabet: string, count: number) =>
  docs.flatMap((doc, index) => [doc, ...mutations(doc, alphabet, count, index)])

/** Each grammar with its documents, `count` mutations of each, and the characters they are edited with. */
export const layouts = (count: number) => [
  { name: "outline", grammar: outline, docs: outlineDocs, inputs: edited(outlineDocs, "ab \n\t#(*)", count) },
  { name: "python", grammar: python, docs: pythonDocs, inputs: edited(pythonDocs, "if: \npas", count) },
  { name: "fields", grammar: fields, docs: fieldDocs, inputs: edited(fieldDocs, "ab: \n", count) }
]
