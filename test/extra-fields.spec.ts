import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BlockAssembler,
  createAssistantMessage,
  createUserMessage,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type { ContentBlock, StreamChunk } from '@deepseek-ai/dsh-llm'
import { CodeBuddyAdapter } from '../src/adapter.js'
import { mergeExtraFields, readExtraFields, replayState } from '../src/replay.js'
import { serializeMessages } from '../src/serialize.js'
import { DONE } from '../src/sse.js'
import { translate } from '../src/translate.js'
import type { CodeBuddyModel } from '../src/types.js'

async function* from(payloads: readonly string[]): AsyncGenerator<string> {
  for (const payload of payloads) yield payload
}

/** Feed wire payloads through the translator and collect every chunk. */
async function chunksOf(
  payloads: readonly (string | object)[],
  model?: string,
): Promise<StreamChunk[]> {
  const encoded = payloads.map(payload => typeof payload === 'string' ? payload : JSON.stringify(payload))
  const chunks: StreamChunk[] = []
  for await (const chunk of translate(from(encoded), [], model)) chunks.push(chunk)
  return chunks
}

/** One OpenAI-compatible delta payload. */
function delta(deltaValue: unknown, finishReason?: string): object {
  return { choices: [{ delta: deltaValue, ...finishReason === undefined ? {} : { finish_reason: finishReason } }] }
}

/** The terminal finish chunk of a translated stream. */
function finishOf(chunks: readonly StreamChunk[]): Extract<StreamChunk, { type: 'finish' }> {
  const finish = chunks.find(chunk => chunk.type === 'finish')
  if (finish === undefined || finish.type !== 'finish') throw new Error('no finish chunk')
  return finish
}

/** An assistant history message carrying the given replay metadata. */
function assistantWith(blocks: readonly ContentBlock[], stored?: unknown, model = 'signed-1') {
  return createAssistantMessage({
    content: blocks,
    source: { provider: 'codebuddy', model, ...stored === undefined ? {} : { replayState: stored } },
  })
}

const SIGNATURE = { reasoning_detail: { content_signature: 'sig-1' } }

describe('mergeExtraFields', () => {
  it('merges records one level, and record-valued keys one level deeper', () => {
    expect(mergeExtraFields(
      { reasoning_detail: { content_signature: 'a', keep: 1 }, other: 'x' },
      { reasoning_detail: { content_signature: 'b' } },
    )).toEqual({ reasoning_detail: { content_signature: 'b', keep: 1 }, other: 'x' })
  })

  it('replaces a key whose incoming value is not a record', () => {
    expect(mergeExtraFields({ a: { nested: true } }, { a: 'flat' })).toEqual({ a: 'flat' })
    expect(mergeExtraFields({ a: 'flat' }, { a: { nested: true } })).toEqual({ a: { nested: true } })
  })

  it('treats a non-record incoming value as no update', () => {
    expect(mergeExtraFields({ a: 1 }, null)).toEqual({ a: 1 })
    expect(mergeExtraFields({ a: 1 }, 'nope')).toEqual({ a: 1 })
    expect(mergeExtraFields(undefined, null)).toBeUndefined()
  })

  it('reports an empty merged record as absent', () => {
    expect(mergeExtraFields(undefined, {})).toBeUndefined()
    expect(mergeExtraFields({}, {})).toBeUndefined()
  })
})

describe('translate — extra_fields capture', () => {
  it('merges extra_fields across chunks onto the finish envelope', async () => {
    const chunks = await chunksOf([
      delta({ reasoning: 'think', extra_fields: { reasoning_detail: { content_signature: 'part' } } }),
      delta({ content: 'answer', extra_fields: { reasoning_detail: { extra: 1 }, trace: 't' } }),
      delta({}, 'stop'),
      DONE,
    ], 'signed-1')
    expect(finishOf(chunks).replayState).toEqual({
      response: { kind: 'codebuddy', version: 1, model: 'signed-1' },
      blocks: [
        { type: 'reasoning', extra_fields: { reasoning_detail: { content_signature: 'part', extra: 1 }, trace: 't' } },
        { type: 'text' },
      ],
    })
  })

  it('stamps tool-call blocks as well as reasoning blocks', async () => {
    const chunks = await chunksOf([
      delta({ reasoning: 'think', extra_fields: SIGNATURE }),
      delta({ tool_calls: [{ index: 0, id: 'c1', function: { name: 't', arguments: '{}' } }] }),
      delta({}, 'tool_calls'),
      DONE,
    ], 'signed-1')
    expect(finishOf(chunks).replayState?.blocks).toEqual([
      { type: 'reasoning', extra_fields: SIGNATURE },
      { type: 'tool-call', extra_fields: SIGNATURE },
    ])
  })

  it('emits no envelope for unsigned models or an unknown model', async () => {
    const unsigned = await chunksOf([
      delta({ reasoning: 'think', extra_fields: null }),
      delta({ content: 'answer' }),
      delta({}, 'stop'),
      DONE,
    ], 'plain-1')
    expect(finishOf(unsigned)).not.toHaveProperty('replayState')

    const unknownModel = await chunksOf([
      delta({ reasoning: 'think', extra_fields: SIGNATURE }),
      delta({}, 'stop'),
      DONE,
    ])
    expect(finishOf(unknownModel)).not.toHaveProperty('replayState')
  })

  it('keeps envelope entries aligned when truncation drops a tool call', async () => {
    const chunks = await chunksOf([
      delta({ reasoning: 'think', extra_fields: SIGNATURE }),
      delta({ tool_calls: [{ index: 0, id: 'c1', function: { name: 't', arguments: '{"cut' } }] }),
      delta({}, 'length'),
      DONE,
    ], 'signed-1')
    const assembler = new BlockAssembler()
    for (const chunk of chunks) assembler.push(chunk)
    // The truncated tool call is dropped from the stored blocks, and its
    // envelope entry drops with it; the reasoning entry survives.
    expect(assembler.blocks().map(block => block.type)).toEqual(['reasoning'])
    expect(assembler.replayState?.blocks).toEqual([
      { type: 'reasoning', extra_fields: SIGNATURE },
    ])
    const message = assembler.message({
      provider: 'codebuddy',
      model: 'signed-1',
      ...(assembler.replayState === undefined ? {} : { replayState: assembler.replayState }),
    })
    expect(readExtraFields(message, 'signed-1')).toEqual([SIGNATURE])
  })
})

describe('serializeMessages — extra_fields replay', () => {
  const blocks: ContentBlock[] = [
    { type: 'reasoning', text: 'thinking' },
    { type: 'tool-call', id: ToolCallId('c1'), name: 't', arguments: '{}' },
  ]
  const envelope = replayState('signed-1', [
    { type: 'reasoning', extra_fields: SIGNATURE },
    { type: 'tool-call', extra_fields: { trace: 't' } },
  ])

  it('stamps the merged record onto the wire message', () => {
    const wire = serializeMessages([assistantWith(blocks, envelope)], false, new Map(), 'signed-1')
    expect(wire[0]).toEqual({
      role: 'assistant',
      content: null,
      reasoning: 'thinking',
      extra_fields: { ...SIGNATURE, trace: 't' },
      tool_calls: [{ id: 'c1', type: 'function', function: { name: 't', arguments: '{}' } }],
    })
  })

  it('replays unsigned when history carries no envelope', () => {
    const wire = serializeMessages([assistantWith(blocks)], false, new Map(), 'signed-1')
    expect(wire[0]).not.toHaveProperty('extra_fields')
    expect(wire[0]).toMatchObject({ reasoning: 'thinking', content: null })
  })

  it('degrades on a foreign envelope, a model mismatch, and misalignment', () => {
    const foreign = serializeMessages([assistantWith(blocks, {
      response: { kind: 'other-adapter', version: 1, model: 'signed-1' },
      blocks: [{ type: 'reasoning', extra_fields: SIGNATURE }, { type: 'tool-call' }],
    })], false, new Map(), 'signed-1')
    expect(foreign[0]).not.toHaveProperty('extra_fields')

    const crossModel = serializeMessages(
      [assistantWith(blocks, envelope)], false, new Map(), 'other-model',
    )
    expect(crossModel[0]).not.toHaveProperty('extra_fields')

    const misaligned = serializeMessages([assistantWith(blocks, replayState('signed-1', [
      { type: 'reasoning', extra_fields: SIGNATURE },
    ]))], false, new Map(), 'signed-1')
    expect(misaligned[0]).not.toHaveProperty('extra_fields')

    const wrongType = serializeMessages([assistantWith(blocks, replayState('signed-1', [
      { type: 'text', extra_fields: SIGNATURE },
      { type: 'tool-call' },
    ]))], false, new Map(), 'signed-1')
    expect(wrongType[0]).not.toHaveProperty('extra_fields')
  })

  it('round-trips a streamed response into the next request', async () => {
    const chunks = await chunksOf([
      delta({ reasoning: 'thinking', extra_fields: SIGNATURE }),
      delta({ tool_calls: [{ index: 0, id: 'c1', function: { name: 't', arguments: '{}' } }] }),
      delta({}, 'tool_calls'),
      DONE,
    ], 'signed-1')
    const assembler = new BlockAssembler()
    for (const chunk of chunks) assembler.push(chunk)
    const message = assembler.message({
      provider: 'codebuddy',
      model: 'signed-1',
      ...(assembler.replayState === undefined ? {} : { replayState: assembler.replayState }),
    })
    const wire = serializeMessages([message], false, new Map(), 'signed-1')
    expect(wire[0]).toMatchObject({
      role: 'assistant',
      content: null,
      reasoning: 'thinking',
      extra_fields: SIGNATURE,
    })
  })
})

describe('serializeMessages — assistant content shape', () => {
  it('sends null content for reasoning-only and tool-call turns, text otherwise', () => {
    const reasoningOnly = serializeMessages([assistantWith([
      { type: 'reasoning', text: 'thinking' },
    ])], false)
    expect(reasoningOnly[0]).toEqual({ role: 'assistant', content: null, reasoning: 'thinking' })

    const withText = serializeMessages([assistantWith([
      { type: 'reasoning', text: 'thinking' },
      { type: 'text', text: 'answer' },
    ])], false)
    expect(withText[0]).toEqual({ role: 'assistant', content: 'answer', reasoning: 'thinking' })

    const empty = serializeMessages([assistantWith([
      { type: 'text', text: '' },
    ])], false)
    expect(empty[0]).toEqual({ role: 'assistant', content: '' })
  })

  it('folds a reasoning-only turn into an immediately following assistant turn', () => {
    const wire = serializeMessages([
      assistantWith(
        [{ type: 'reasoning', text: 'first ' }],
        replayState('signed-1', [{ type: 'reasoning', extra_fields: SIGNATURE }]),
      ),
      assistantWith([
        { type: 'reasoning', text: 'second' },
        { type: 'text', text: 'answer' },
      ]),
    ], false, new Map(), 'signed-1')
    expect(wire).toEqual([{
      role: 'assistant',
      content: 'answer',
      reasoning: 'first second',
      extra_fields: SIGNATURE,
    }])
  })

  it('keeps a reasoning-only turn separate across a user boundary', () => {
    const wire = serializeMessages([
      assistantWith([{ type: 'reasoning', text: 'thinking' }]),
      createUserMessage({ content: [{ type: 'text', text: 'continue' }], source: { kind: 'user' } }),
      assistantWith([{ type: 'text', text: 'answer' }]),
    ], false)
    expect(wire).toEqual([
      { role: 'assistant', content: null, reasoning: 'thinking' },
      { role: 'user', content: 'continue' },
      { role: 'assistant', content: 'answer' },
    ])
  })

  it('keeps a trailing reasoning-only turn as its own message', () => {
    const wire = serializeMessages([
      createUserMessage({ content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } }),
      assistantWith([{ type: 'reasoning', text: 'thinking' }]),
    ], false)
    expect(wire[1]).toEqual({ role: 'assistant', content: null, reasoning: 'thinking' })
  })
})

describe('adapter POST simulation', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const identity = { accessToken: 'tok', domain: 'dom', uid: 'uid', site: 'cn' as const }

  function adapterOf(models: readonly CodeBuddyModel[]) {
    return new CodeBuddyAdapter({
      session: {
        identity: async () => identity,
        authHeaders: async () => ({ Authorization: 'Bearer tok', 'X-User-Id': 'uid' }),
        modelsOrEmpty: async () => models,
        invalidate: () => {},
      } as never,
      options: () => ({ defaultContextWindow: 128_000, defaultMaxTokens: 32_000, streamIdleTimeoutMs: 300_000 }),
      language: () => undefined,
    })
  }

  function sseResponse(payloads: readonly object[]): Response {
    const body = payloads.map(payload => `data: ${JSON.stringify(payload)}\n\n`).join('')
      + 'data: [DONE]\n\n'
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }

  /** Run one request with only fetch stubbed; returns the captured request. */
  async function postRequest(
    models: readonly CodeBuddyModel[],
    options: Record<string, unknown>,
  ): Promise<{ body: Record<string, unknown>, init: RequestInit }> {
    const fetchMock = vi.fn(async () => sseResponse([delta({ content: 'ok' }, 'stop')]))
    vi.stubGlobal('fetch', fetchMock)
    for await (const chunk of adapterOf(models).stream(options as never)) void chunk
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1]
    return {
      body: JSON.parse(init.body as string) as Record<string, unknown>,
      init,
    }
  }

  /** Run one request with only fetch stubbed; returns the captured body. */
  async function postBody(
    models: readonly CodeBuddyModel[],
    options: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return (await postRequest(models, options)).body
  }

  const catalogEntry = (over: Partial<CodeBuddyModel> & { id: string }): CodeBuddyModel => ({
    name: over.id, maxAllowedSize: 200_000, maxOutputTokens: 8_000, ...over,
  })

  const userTurn = createUserMessage({
    content: [{ type: 'text', text: 'hi' }],
    source: { kind: 'user' },
  })

  it('puts extra_fields, null content, and the companion fields on the wire', async () => {
    const history = assistantWith(
      [
        { type: 'reasoning', text: 'thinking' },
        { type: 'tool-call', id: ToolCallId('c1'), name: 't', arguments: '{}' },
      ],
      replayState('signed-1', [
        { type: 'reasoning', extra_fields: SIGNATURE },
        { type: 'tool-call', extra_fields: SIGNATURE },
      ]),
    )
    const { body, init } = await postRequest([catalogEntry({ id: 'signed-1', supportsReasoning: true })], {
      provider: 'codebuddy',
      model: 'signed-1',
      messages: [userTurn, history],
      reasoningEffort: 'high',
    })
    expect(init.headers).toMatchObject({
      'user-agent': 'CLI/2.191.5 CodeBuddy/2.191.5',
    })
    expect(body).toMatchObject({
      reasoning_effort: 'high',
      reasoning_summary: 'auto',
      verbosity: 'high',
      // The catalog discloses no temperature, so the built-in default fills in.
      temperature: 1,
    })
    const messages = body.messages as Record<string, unknown>[]
    expect(messages[1]).toMatchObject({
      role: 'assistant',
      content: null,
      reasoning: 'thinking',
      extra_fields: SIGNATURE,
    })
  })

  it('sends both companions for a catalog reasoning model without an effort', async () => {
    const body = await postBody([catalogEntry({ id: 'thinker', supportsReasoning: true })], {
      provider: 'codebuddy',
      model: 'thinker',
      messages: [userTurn],
    })
    expect(body).not.toHaveProperty('reasoning_effort')
    expect(body.reasoning_summary).toBe('auto')
    expect(body.verbosity).toBe('high')
  })

  it('sends the summary alone when an effort rides a non-reasoning catalog entry', async () => {
    const body = await postBody([catalogEntry({ id: 'plain' })], {
      provider: 'codebuddy',
      model: 'plain',
      messages: [userTurn],
      reasoningEffort: 'high',
    })
    expect(body.reasoning_effort).toBe('high')
    expect(body.reasoning_summary).toBe('auto')
    expect(body).not.toHaveProperty('verbosity')
  })

  it('sends neither companion without thinking or an effort', async () => {
    const body = await postBody([catalogEntry({ id: 'plain' })], {
      provider: 'codebuddy',
      model: 'plain',
      messages: [userTurn],
    })
    expect(body).not.toHaveProperty('reasoning_summary')
    expect(body).not.toHaveProperty('verbosity')
  })

  it('omits temperature for a model with no catalog entry', async () => {
    const body = await postBody([], {
      provider: 'codebuddy',
      model: 'unknown-1',
      messages: [userTurn],
    })
    expect(body).not.toHaveProperty('temperature')
  })

  it('prefers the catalog temperature over the built-in default', async () => {
    const body = await postBody([catalogEntry({ id: 'signed-1', temperature: 0.3 })], {
      provider: 'codebuddy',
      model: 'signed-1',
      messages: [userTurn],
    })
    expect(body.temperature).toBe(0.3)
  })
})
