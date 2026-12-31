/**
 * The JSON grammar of `examples/json.ts` fused by hand into straight-line
 * code: one function per rule, inlined `charCodeAt` tests, no intermediate
 * values and a failure sentinel only. It is the reference point for the
 * compiled parsers in `json.bench.ts`, not a supported parser: it returns
 * `undefined` on any error.
 */
const FAIL = undefined

let text = ""
let point = 0

const ws = () => {
  let code = text.charCodeAt(point)
  while (code === 32 || code === 10 || code === 13 || code === 9) code = text.charCodeAt(++point)
}

const isHex = (code: number) => (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102)

const hex4 = (): number => {
  if (point + 4 > text.length) return -1
  for (let index = 0; index < 4; index++) if (!isHex(text.charCodeAt(point + index))) return -1
  const int = parseInt(text.slice(point, point + 4), 16)
  point += 4
  return int
}

const string = (): string | undefined => {
  // at the opening quote
  point++
  let out = ""
  while (true) {
    const start = point
    let firstCode = text.charCodeAt(point)
    while (point < text.length && firstCode !== 34 && firstCode !== 92 && firstCode >= 32)
      firstCode = text.charCodeAt(++point)
    if (point > start) out += text.slice(start, point)
    if (point >= text.length) return FAIL
    if (firstCode === 34) {
      point++
      return out
    }
    if (firstCode !== 92) return FAIL
    point++
    const secondCode = text.charCodeAt(point++)
    switch (secondCode) {
      case 34:
        out += '"'
        break
      case 92:
        out += "\\"
        break
      case 47:
        out += "/"
        break
      case 98:
        out += "\b"
        break
      case 102:
        out += "\f"
        break
      case 110:
        out += "\n"
        break
      case 114:
        out += "\r"
        break
      case 116:
        out += "\t"
        break
      case 117: {
        const hi = hex4()
        if (hi < 0) return FAIL
        if (hi >= 0xd800 && hi <= 0xdbff) {
          if (text.charCodeAt(point) !== 92 || text.charCodeAt(point + 1) !== 117) return FAIL
          point += 2
          const lo = hex4()
          if (lo < 0xdc00 || lo > 0xdfff) return FAIL
          out += String.fromCharCode(hi, lo)
        } else {
          out += String.fromCharCode(hi)
        }
        break
      }
      default:
        return FAIL
    }
  }
}

const digits = () => {
  const start = point
  let code = text.charCodeAt(point)
  while (code >= 48 && code <= 57) code = text.charCodeAt(++point)
  return point > start
}

const number = (): number | undefined => {
  const start = point
  let code = text.charCodeAt(point)
  if (code === 43 || code === 45) code = text.charCodeAt(++point)
  if (code === 46) {
    point++
    if (!digits()) return FAIL
  } else {
    if (!digits()) return FAIL
    if (text.charCodeAt(point) === 46) {
      point++
      digits()
    }
  }
  code = text.charCodeAt(point)
  if (code === 101 || code === 69) {
    const save = point
    code = text.charCodeAt(++point)
    if (code === 43 || code === 45) point++
    if (!digits()) point = save
  }
  const count = Number(text.slice(start, point))
  return Number.isFinite(count) ? count : FAIL
}

const value = (): unknown => {
  let innerValue: unknown
  switch (text.charCodeAt(point)) {
    case 110:
      if (!text.startsWith("null", point)) return FAIL
      point += 4
      innerValue = null
      break
    case 116:
      if (!text.startsWith("true", point)) return FAIL
      point += 4
      innerValue = true
      break
    case 102:
      if (!text.startsWith("false", point)) return FAIL
      point += 5
      innerValue = false
      break
    case 34:
      innerValue = string()
      break
    case 91: {
      point++
      ws()
      const out: Array<unknown> = []
      if (text.charCodeAt(point) !== 93) {
        while (true) {
          const item = value()
          if (item === FAIL) return FAIL
          out.push(item)
          if (text.charCodeAt(point) !== 44) break
          point++
          ws()
        }
      }
      if (text.charCodeAt(point) !== 93) return FAIL
      point++
      innerValue = out
      break
    }
    case 123: {
      point++
      ws()
      const out: Record<string, unknown> = {}
      if (text.charCodeAt(point) === 34) {
        while (true) {
          const stringText = string()
          if (stringText === FAIL) return FAIL
          ws()
          if (text.charCodeAt(point) !== 58) return FAIL
          point++
          ws()
          const item = value()
          if (item === FAIL) return FAIL
          out[stringText] = item
          if (text.charCodeAt(point) !== 44) break
          point++
          ws()
          if (text.charCodeAt(point) !== 34) return FAIL
        }
      }
      if (text.charCodeAt(point) !== 125) return FAIL
      point++
      innerValue = out
      break
    }
    default:
      innerValue = number()
  }
  if (innerValue === FAIL) return FAIL
  ws()
  return innerValue
}

export const parseFused = (input: string): unknown => {
  text = input
  point = 0
  ws()
  const innerValue = value()
  return point === text.length ? innerValue : FAIL
}
