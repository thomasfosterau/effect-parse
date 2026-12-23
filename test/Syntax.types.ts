/**
 * Compile-time assertions for `Syntax`: each expect-error directive is the
 * assertion (the statement below it must fail to type-check). Checked by
 * `vp run check`, never executed.
 */
import type * as Result from "effect/Result"
import { Syntax } from "../src/index.js"

type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Names<R> = R extends Result.Result<Syntax.Query<infer Name>, Syntax.QueryError> ? Name : "not a query"
const same = <A, B>(_: Equals<A, B>): void => undefined

const pairs = Syntax.query(`
  (pair key: (name) @key value: (number)? @value.number)
  ((name) @builtin-1 @Other (#any-of? @builtin-1 "width" "height"))
`)
same<Names<typeof pairs>, "key" | "value.number" | "builtin-1" | "Other">(true)

// An `@` in a string or a comment is not a capture
const escaped = Syntax.query('("@no" @a ; @no "@no\n "\\"@no\\\\" @b ";@no" @c) ; "@no" @no')
same<Names<typeof escaped>, "a" | "b" | "c">(true)

const none = Syntax.query("(a)")
same<Names<typeof none>, never>(true)

// Known only at run time
declare const source: string
const dynamic = Syntax.query(source)
same<Names<typeof dynamic>, string>(true)

declare const tree: Syntax.Tree<unknown>
declare const query: Syntax.Query<"key" | "value">
Array.from(Syntax.matches(query, tree)).forEach(({ captures }) =>
  captures.forEach(({ name }) => {
    same<typeof name, "key" | "value">(true)
    // @ts-expect-error: the query captures nothing under this name
    return name === "kye"
  })
)
