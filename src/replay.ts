/**
 * Replay metadata for signed-model `extra_fields`.
 *
 * Signed models attach an `extra_fields` record to streamed deltas, carrying
 * the signature that lets the upstream honour reasoning replayed on later
 * requests. The record is merged across chunks while streaming, stored in
 * the replay envelope on the assembled assistant message, and stamped back
 * onto the wire message when history is serialized. Anything unusable —
 * foreign, cross-model, or misaligned metadata — degrades to replaying the
 * reasoning unsigned, never to a failed request.
 *
 * @module dsh-llm-codebuddy/replay
 */

import type { AssistantMessage, ReplayEnvelope } from '@deepseek-ai/dsh-llm'

/** One plain JSON record, the only shape `extra_fields` ever takes. */
export type ExtraFields = Record<string, unknown>

/** Index-aligned metadata retained alongside each emitted block. */
export interface ReplayBlock {
  type: 'text' | 'reasoning' | 'tool-call'
  extra_fields?: ExtraFields
}

/** Whether a value is a plain record rather than an array or scalar. */
function isRecord(value: unknown): value is ExtraFields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Merge two `extra_fields` records the way the upstream client does: a
 * one-level record merge where a key holding a record on both sides merges
 * one level deeper, and any other incoming value replaces the old one. A
 * non-record incoming value changes nothing; an empty result is absent.
 * @param current - the record accumulated so far.
 * @param incoming - the record from the next chunk or block.
 * @returns the merged record, or `undefined` when nothing remains.
 */
export function mergeExtraFields(
  current: ExtraFields | undefined,
  incoming: unknown,
): ExtraFields | undefined {
  if (!isRecord(incoming)) return current
  const merged: ExtraFields = { ...current }
  for (const [key, value] of Object.entries(incoming)) {
    const existing = merged[key]
    merged[key] = isRecord(existing) && isRecord(value) ? { ...existing, ...value } : value
  }
  return Object.keys(merged).length > 0 ? merged : undefined
}

/**
 * Build the replay envelope for one finished response.
 * @param model - the model that produced the response.
 * @param blocks - metadata in emitted block order, one entry per block.
 * @returns the versioned envelope stored on the assistant message source.
 */
export function replayState(model: string, blocks: ReplayBlock[]): ReplayEnvelope {
  return { response: { kind: 'codebuddy', version: 1, model }, blocks }
}

/**
 * Read per-block `extra_fields` back from a durable assistant message.
 *
 * Validation mirrors the envelope's alignment contract: the response half
 * must name this adapter, the recorded model must match both the message
 * source and the request target (signatures are not portable across
 * models), and entries must align with the durable blocks by count and
 * type. Any mismatch returns `undefined` so serialization proceeds exactly
 * as it does for history recorded before this metadata existed.
 * @param message - the durable assistant message.
 * @param model - the request's target model, when known.
 * @returns `extra_fields` per content block, absent where none was stored.
 */
export function readExtraFields(
  message: AssistantMessage,
  model: string | undefined,
): (ExtraFields | undefined)[] | undefined {
  const stored: unknown = message.source.replayState
  if (!isRecord(stored) || !isRecord(stored.response)) return undefined
  const { kind, version, model: recorded } = stored.response
  if (kind !== 'codebuddy' || version !== 1) return undefined
  if (typeof recorded !== 'string' || recorded !== message.source.model) return undefined
  if (model !== undefined && recorded !== model) return undefined
  if (!Array.isArray(stored.blocks) || stored.blocks.length !== message.content.length) {
    return undefined
  }
  const fields: (ExtraFields | undefined)[] = []
  for (const [index, entry] of stored.blocks.entries()) {
    if (!isRecord(entry) || entry.type !== message.content[index]?.type) return undefined
    if (entry.extra_fields !== undefined && !isRecord(entry.extra_fields)) return undefined
    fields.push(entry.extra_fields)
  }
  return fields
}
