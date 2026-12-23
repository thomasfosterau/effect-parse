/**
 * Checkpoints for resumable (streaming) parses.
 *
 * In partial mode a parser only succeeds on what it has seen, so a value
 * parsed from a prefix of the input stays the same when more input
 * arrives. A repetition that runs out of input mid-way can therefore record
 * how far it got (its accumulator and position) before the failure
 * propagates. When the parse is attempted again with more input, the same
 * repetition, entered at the same offset, takes its checkpoint and carries
 * on from there instead of re-parsing every element.
 *
 * Checkpoints are keyed by a per-parser key and the offset the repetition
 * started at. Taking a checkpoint removes it, so its accumulator has a
 * single owner; the repetition saves a new one if it runs out again.
 *
 * A resumed repetition that then completes leaves a {@link Done}
 * checkpoint with its result, since the input may still run out after it
 * (in trailing whitespace, say) and the next attempt would otherwise parse
 * it all again. `Done` checkpoints stay in place when taken.
 *
 * Scans (`takeWhile`, `takeTill`, `takeUntil`, `tillLineEnding`, ...)
 * checkpoint too: one that reaches the end of a partial input saves the
 * offset it read to (and, for `takeWhile`, the tokens it passed, as a
 * {@link Scan}), so a long run waiting for its delimiter is read once in
 * all rather than once per attempt. The compilers' resumable builds look
 * the checkpoint up with {@link has} under the key in the scan's node, and
 * run the interpreted scan when there is one.
 *
 * Where a left-recursive rule is growing (see `internal/recursion.ts`), what a
 * parser returns at the rule's own offset depends on how far the rule has
 * grown, so no checkpoint is taken or saved there.
 */
import type { State } from "../Input.js"
import type { Key } from "./key.js"
import { isSeeded } from "./recursion.js"

/**
 * The checkpoints of a resumable parse, by key and entry offset. It holds
 * a `Map` rather than extending one, which made streaming parses
 * measurably slower.
 */
export class Checkpoints {
  readonly byKey = new Map<Key, Map<number, unknown>>()
  /**
   * The highest offset a checkpoint is saved at, or -1. A parser entered
   * past it has none, which spares the scans most lookups: the input that
   * arrived since the last attempt is past every checkpoint.
   */
  last = -1

  /** Drops every checkpoint. */
  clear(): void {
    this.byKey.clear()
    this.last = -1
  }
}

/** Whether a parser entered at `offset` might have a checkpoint, before looking it up. */
export const mayResume = (state: State<any>, offset: number): boolean =>
  state.resume !== undefined && offset <= state.resume.last && !isSeeded(state, offset)

/** Takes (and removes) the checkpoint of `key` entered at `offset`, if any. */
export const take = (state: State<any>, key: Key, offset: number): unknown => {
  const byKey = state.resume?.byKey.get(key)
  if (byKey === undefined || isSeeded(state, offset)) return undefined
  const checkpoint = byKey.get(offset)
  if (checkpoint !== undefined && !(checkpoint instanceof Done)) byKey.delete(offset)
  return checkpoint
}

/**
 * For a scan that saves the offset to read from next: takes its checkpoint
 * entered at `start`, if it has one that still lies within the input.
 */
export const takeOffset = (state: State<any>, key: Key, start: number): number | Done | undefined => {
  if (!mayResume(state, start)) return undefined
  // SAFETY: the scans that call this save only an offset or a `Done` under their key
  const checkpoint = take(state, key, start) as number | Done | undefined
  return checkpoint !== undefined && !(checkpoint instanceof Done) && checkpoint > state.end ? undefined : checkpoint
}

/** Returns the result of a parser that completed, moving to where it ended. */
export const restore = (state: State<any>, checkpoint: Done): unknown => {
  state.pos = checkpoint.pos
  return checkpoint.value
}

/** Whether a checkpoint of `key` entered at `offset` is waiting to be taken. */
export const has = (state: State<any>, key: Key, offset: number): boolean =>
  mayResume(state, offset) && state.resume?.byKey.get(key)?.has(offset) === true

/** How far a `takeWhile` got before the input ran out: the offset it read to, and the tokens it passed. */
export class Scan {
  constructor(
    readonly pos: number,
    readonly count: number
  ) {}
}

/** The result of a repetition that completed, and where it ended. */
export class Done {
  constructor(
    readonly value: unknown,
    readonly pos: number
  ) {}
}

/**
 * Returns `value`, the result of a repetition entered at `entry`; when the
 * repetition was resumed from a checkpoint, records it as {@link Done}.
 */
export const done = <A>(state: State<any>, key: Key, entry: number, resumed: boolean, value: A): A => {
  if (resumed && state.resume !== undefined) save(state, key, entry, new Done(value, state.pos))
  return value
}

/** Records the checkpoint of `key` entered at `offset`. */
export const save = (state: State<any>, key: Key, offset: number, checkpoint: unknown): void => {
  const resume = state.resume
  if (resume === undefined || isSeeded(state, offset)) return
  let byKey = resume.byKey.get(key)
  if (byKey === undefined) resume.byKey.set(key, (byKey = new Map()))
  byKey.set(offset, checkpoint)
  if (offset > resume.last) resume.last = offset
}
