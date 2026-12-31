/**
 * Number conversions shared by the `Ascii` and `Text` parsers and the
 * compilers.
 */
import * as Predicate from "effect/Predicate"
import type { Input } from "../Input.js"
import { Fail } from "../Input.js"
import type { FromCharCodes } from "./text.js"
import { latin1 } from "./text.js"

import { outOfBounds } from "./array.js"
/** The text of an input slice: as is for a string, Latin-1 for bytes, joined for tokens. */
export const toText = (input: Input): string =>
  Predicate.isString(input) ? input : input instanceof Uint8Array ? latin1.text(input, 0, input.length) : input.join("")

/** The value of the text matched by `Ascii.float` and `Text.float`. */
export const toFloat = (input: Input): number => {
  if (Predicate.isString(input)) {
    // Plain decimal notation (as opposed to `inf` or `nan`) ends in a digit or "."
    const last = input.charCodeAt(input.length - 1)
    if ((last >= 48 && last <= 57) || last === 46) return Number(input)
  }
  const lowerCase = toText(input).toLowerCase()
  const negative = lowerCase.startsWith("-")
  const body = lowerCase.startsWith("-") || lowerCase.startsWith("+") ? lowerCase.slice(1) : lowerCase
  if (body === "nan") return NaN
  if (body.startsWith("inf")) return negative ? -Infinity : Infinity
  return Number(lowerCase)
}

/**
 * The parsers that `Ascii.float` and `Text.float` map with `toFloat`: the
 * compilers replace them by {@link scanFloatString} and
 * {@link scanFloatBytes} when the text is in decimal notation.
 */
export const floatTexts = /*#__PURE__*/ new WeakSet<object>()

/** Adds a parser to {@link floatTexts}. */
export const floatText = <P extends object>(value: P): P => {
  floatTexts.add(value)
  return value
}

/** The powers of ten that doubles represent exactly. */
const exact = /*#__PURE__*/ Array.from({ length: 23 }, (_, index) => Number(`1e${index}`))

/**
 * Where the latest scan ended, when it succeeded, and the furthest offset it
 * read (when it succeeded or failed): streaming builds re-run the parser
 * when that is near the end of a partial input.
 */
export const floatScan = { end: 0, read: 0 }

const isDigit = (code: number): boolean => code >= 48 && code <= 57

// Exact products of doubles (Dekker), without allocating: `a * b` is
// `productHi + productLo` exactly, barring overflow and underflow
const Split = 134217729 // 2^27 + 1
let productHi = 0
let productLo = 0
const twoProduct = (left: number, right: number): void => {
  const firstProduct = left * right
  let secondProduct = Split * left
  const ah = secondProduct - (secondProduct - left)
  const al = left - ah
  secondProduct = Split * right
  const bh = secondProduct - (secondProduct - right)
  const bl = right - bh
  productHi = firstProduct
  productLo = ah * bh - firstProduct + ah * bl + al * bh + al * bl
}

/** 2^-96: a bound on the relative error of {@link decimal}'s 19-digit path. */
const Error19 = 1 / 2 ** 96

/**
 * The double nearest to `±(high * 10^low digits + low) * 10^e10`, where
 * `high` holds the first 15 significant digits, and `low` the next `lowDigits`
 * (at most 4). Returns `undefined` when this can't tell it apart from the
 * neighbouring doubles, for the caller to use `Number`.
 *
 * Up to 15 digits, the digits and a power of ten up to 10^22 are exact
 * doubles, so one multiplication or division rounds correctly (Clinger's
 * fast path). Up to 19 digits, the digits are an exact sum of two doubles,
 * and multiplying or dividing that by an exact power of ten gives the value
 * to within a relative 2^-96 (double-double arithmetic). It is then rounded
 * once, and kept only if the bounds of that error round to the same double:
 * this is never the case for an exact tie, so ties go to `Number` too.
 */
const decimal = (negative: boolean, high: number, low: number, lowDigits: number, e10: number): number | undefined => {
  let value: number
  if (lowDigits === 0) {
    if (e10 > 22 || e10 < -22) return undefined
    value =
      e10 === 0 ? high : e10 > 0 ? high * (exact[e10] ?? outOfBounds(e10)) : high / (exact[-e10] ?? outOfBounds(-e10))
  } else {
    if (e10 > 22 || e10 < -22) return undefined
    // The digits: high * 10^lowDigits + low = wh + wl, exactly
    twoProduct(high, exact[lowDigits] ?? outOfBounds(lowDigits))
    const wh = productHi + low
    const wl = productLo + (low - (wh - productHi))
    let xh: number
    let xl: number
    if (e10 >= 0) {
      const exactEntry = exact[e10] ?? outOfBounds(e10)
      twoProduct(wh, exactEntry)
      xh = productHi
      xl = productLo + wl * exactEntry
    } else {
      const exactEntry = exact[-e10] ?? outOfBounds(-e10)
      xh = wh / exactEntry
      twoProduct(xh, exactEntry)
      xl = (wh - productHi - productLo + wl) / exactEntry
    }
    value = xh + xl
    const error = (xh < 0 ? -xh : xh) * Error19
    if (xh + (xl + error) !== value || xh + (xl - error) !== value) return undefined
  }
  return negative ? -value : value
}

/**
 * Matches and converts what `Ascii.float` matches at `i`, when it is in
 * decimal notation: an optional sign, then digits or "." (the other forms,
 * `nan` and `inf`, start with a letter). Returns the value, setting
 * `floatScan.end`; `Fail` if the float parser fails there (always with
 * `Backtrack`); or `undefined` if the text does not start like a decimal
 * number, for the caller to run the parser.
 *
 * Numbers with up to 19 significant digits and a decimal exponent up to 22
 * are converted by {@link decimal}, the rest by `Number`, so the value is
 * always what `Number` gives for the text.
 */
export const scanFloatString = (text: string, index: number, end: number): number | Fail | undefined => {
  const start = index
  let code = index < end ? text.charCodeAt(index) : -1
  if (code === 45 || code === 43) {
    code = index + 1 < end ? text.charCodeAt(index + 1) : -1
    if (!isDigit(code) && code !== 46) return undefined
    index++
  } else if (!isDigit(code) && code !== 46) {
    return undefined
  }
  // The first 15 significant digits, the next 4, how many there are in all,
  // and the decimal exponent of the last one kept
  let high = 0
  let low = 0
  let digits = 0
  let e10 = 0
  if (code !== 46) {
    do {
      if (digits < 15) {
        if (high !== 0 || code !== 48) {
          high = high * 10 + (code - 48)
          digits++
        }
      } else {
        if (digits < 19) low = low * 10 + (code - 48)
        else e10++
        digits++
      }
      code = ++index < end ? text.charCodeAt(index) : -1
    } while (isDigit(code))
    if (code === 46) code = ++index < end ? text.charCodeAt(index) : -1
  } else {
    // "." must be followed by a digit
    code = ++index < end ? text.charCodeAt(index) : -1
    if (!isDigit(code)) {
      floatScan.read = index
      return Fail
    }
  }
  while (isDigit(code)) {
    if (digits < 15) {
      if (high !== 0 || code !== 48) {
        high = high * 10 + (code - 48)
        digits++
      }
      e10--
    } else {
      if (digits < 19) {
        low = low * 10 + (code - 48)
        e10--
      }
      digits++
    }
    code = ++index < end ? text.charCodeAt(index) : -1
  }
  let read = index
  if (code === 101 || code === 69) {
    // The exponent is optional: without digits, it is not consumed
    let sum = index + 1
    code = sum < end ? text.charCodeAt(sum) : -1
    const negative = code === 45
    if (negative || code === 43) code = ++sum < end ? text.charCodeAt(sum) : -1
    if (isDigit(code)) {
      let exponent = 0
      do {
        // Past this, the number can only overflow or underflow
        if (exponent < 1e6) exponent = exponent * 10 + (code - 48)
        code = ++sum < end ? text.charCodeAt(sum) : -1
      } while (isDigit(code))
      e10 += negative ? -exponent : exponent
      index = sum
    }
    read = sum
  }
  floatScan.end = index
  floatScan.read = read
  const negative = text.charCodeAt(start) === 45
  if (high === 0) return negative ? -0 : 0
  const currentUndefined = digits > 19 ? undefined : decimal(negative, high, low, digits > 15 ? digits - 15 : 0, e10)
  return currentUndefined === undefined ? Number(text.slice(start, index)) : currentUndefined
}

/** {@link scanFloatString} on bytes, or the units of an ASCII compatible encoding. */
export const scanFloatBytes = (bytes: Uint8Array, index: number, end: number): number | Fail | undefined => {
  const start = index
  let code = index < end ? (bytes[index] ?? outOfBounds(index)) : -1
  if (code === 45 || code === 43) {
    code = index + 1 < end ? (bytes[index + 1] ?? outOfBounds(index + 1)) : -1
    if (!isDigit(code) && code !== 46) return undefined
    index++
  } else if (!isDigit(code) && code !== 46) {
    return undefined
  }
  let high = 0
  let low = 0
  let digits = 0
  let e10 = 0
  if (code !== 46) {
    do {
      if (digits < 15) {
        if (high !== 0 || code !== 48) {
          high = high * 10 + (code - 48)
          digits++
        }
      } else {
        if (digits < 19) low = low * 10 + (code - 48)
        else e10++
        digits++
      }
      code = ++index < end ? (bytes[index] ?? outOfBounds(index)) : -1
    } while (isDigit(code))
    if (code === 46) code = ++index < end ? (bytes[index] ?? outOfBounds(index)) : -1
  } else {
    code = ++index < end ? (bytes[index] ?? outOfBounds(index)) : -1
    if (!isDigit(code)) {
      floatScan.read = index
      return Fail
    }
  }
  while (isDigit(code)) {
    if (digits < 15) {
      if (high !== 0 || code !== 48) {
        high = high * 10 + (code - 48)
        digits++
      }
      e10--
    } else {
      if (digits < 19) {
        low = low * 10 + (code - 48)
        e10--
      }
      digits++
    }
    code = ++index < end ? (bytes[index] ?? outOfBounds(index)) : -1
  }
  let read = index
  if (code === 101 || code === 69) {
    let sum = index + 1
    code = sum < end ? (bytes[sum] ?? outOfBounds(sum)) : -1
    const negative = code === 45
    if (negative || code === 43) code = ++sum < end ? (bytes[sum] ?? outOfBounds(sum)) : -1
    if (isDigit(code)) {
      let exponent = 0
      do {
        if (exponent < 1e6) exponent = exponent * 10 + (code - 48)
        code = ++sum < end ? (bytes[sum] ?? outOfBounds(sum)) : -1
      } while (isDigit(code))
      e10 += negative ? -exponent : exponent
      index = sum
    }
    read = sum
  }
  floatScan.end = index
  floatScan.read = read
  const negative = (bytes[start] ?? outOfBounds(start)) === 45
  if (high === 0) return negative ? -0 : 0
  const currentUndefined = digits > 19 ? undefined : decimal(negative, high, low, digits > 15 ? digits - 15 : 0, e10)
  return currentUndefined === undefined ? Number(asciiText(bytes, start, index)) : currentUndefined
}

/** The text of ASCII bytes. */
const asciiText = (bytes: Uint8Array, start: number, end: number): string =>
  // SAFETY: `apply` takes any array-like argument list, so each byte of the view is passed as a char code
  (String.fromCharCode as FromCharCodes).apply(null, bytes.subarray(start, end))
