/** What a parse is configured with: the options of `Markdown.parser`, with their defaults filled in. */
export interface Settings {
  readonly tables: boolean
  readonly strikethrough: boolean
  readonly taskListItems: boolean
  readonly autolinkLiterals: boolean
  readonly footnotes: boolean
  readonly math: boolean
  readonly html: boolean
  readonly maxDepth: number
}
