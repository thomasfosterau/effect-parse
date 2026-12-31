/**
 * Draws a grammar as railroad diagrams: `Grammar.toRailroad`'s JSON, given to
 * the [railroad-diagrams](https://github.com/tabatkins/railroad-diagrams)
 * renderer. The diagrams of `json.ts` in the guide are its output.
 */
import * as Match from "effect/Match"
import type { Grammar } from "@thomasfosterau/effect-parse"
import * as Railroad from "railroad-diagrams/railroad.js"

/** The renderer's own item for part of a diagram. */
const item: (node: Grammar.RailroadNode) => Railroad.DiagramItem = Match.type<Grammar.RailroadNode>().pipe(
  Match.discriminatorsExhaustive("type")({
    Sequence: ({ items }) => new Railroad.Sequence(...items.map(item)),
    Choice: ({ items }) => new Railroad.Choice(0, ...items.map(item)),
    Optional: (node) => new Railroad.Optional(item(node.item)),
    OneOrMore: (node) => new Railroad.OneOrMore(item(node.item), item(node.separator)),
    ZeroOrMore: (node) => new Railroad.ZeroOrMore(item(node.item), item(node.separator)),
    Terminal: ({ text }) => new Railroad.Terminal(text),
    NonTerminal: ({ text }) => new Railroad.NonTerminal(text),
    Comment: ({ text }) => new Railroad.Comment(text),
    Skip: () => new Railroad.Skip()
  })
)

const titleHeight = 24

/** An SVG document with a diagram for each rule, one below the other. */
export const toSvg = ({ rules }: Grammar.RailroadJson): string => {
  const diagrams = rules.map(({ diagram, name }) => ({ name, svg: new Railroad.Diagram(item(diagram)).format() }))
  const drawn = diagrams.reduce<{ readonly y: number; readonly parts: ReadonlyArray<Railroad.SvgElement> }>(
    ({ parts, y: yValue }, { name, svg }) => {
      const title = new Railroad.SvgElement("text", { class: "label", x: 20, y: yValue + titleHeight }, name)
      svg.attrs.y = yValue + titleHeight
      return { y: yValue + titleHeight + Number(svg.attrs.height), parts: [...parts, title, svg] }
    },
    { y: 0, parts: [] }
  )
  const width = Math.max(...diagrams.map(({ svg }) => Number(svg.attrs.width)))
  return new Railroad.SvgElement(
    "svg",
    { class: "railroad-diagram", width, height: drawn.y, viewBox: `0 0 ${width} ${drawn.y}` },
    [...drawn.parts]
  ).toStandalone(Railroad.DEFAULT_STYLE)
}
