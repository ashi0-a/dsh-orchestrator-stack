import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/cordis/lib/index.js'
import {
  BlockAssembler,
  LlmAdapter,
  LlmRuntime,
} from '/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-llm/lib/index.js'
import {
  installThinkingOutboundGuard,
  isGeminiModel,
  sanitizeOutboundOptions,
  stripLeakedThinkingFromText,
  wrapThinkingDemuxStream,
} from '../lib/thinking-guard.js'

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value
  seen.add(value)
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item, seen)
  } else {
    for (const key of Object.keys(value)) deepFreeze(value[key], seen)
  }
  return Object.freeze(value)
}

async function collect(stream) {
  const out = []
  for await (const chunk of stream) out.push(chunk)
  return out
}

function assemble(chunks) {
  const assembler = new BlockAssembler()
  for (const chunk of chunks) assembler.push(chunk)
  return assembler.assembled()
}

test('isGeminiModel matches Gemini models case-insensitively', () => {
  assert.equal(isGeminiModel('gemini-4-hydrogen', 'sub2api'), true)
  assert.equal(isGeminiModel('Gemini-3.8-Flash', 'sub2api'), true)
  assert.equal(isGeminiModel('deepseek-v4-flash-uncensored', 'octava'), false)
  assert.equal(isGeminiModel('claude-opus-5-5', 'sub2api'), false)
})

test('stripLeakedThinkingFromText handles closed and unclosed tags properly', () => {
  assert.equal(stripLeakedThinkingFromText('plain answer'), 'plain answer')
  assert.equal(
    stripLeakedThinkingFromText('<thinking>internal step</thinking>\n\nFinal result'),
    'Final result',
  )
  assert.equal(
    stripLeakedThinkingFromText('<think>secret</think>Done'),
    'Done',
  )
  assert.equal(
    stripLeakedThinkingFromText('<thinking>dangling thought', { hasToolCalls: true }),
    '',
  )
  assert.equal(
    stripLeakedThinkingFromText('<thinking>reasoning here\n\n**STATUS**: SUCCESS\nDetails', { hasToolCalls: false }),
    '**STATUS**: SUCCESS\nDetails',
  )
  assert.equal(
    stripLeakedThinkingFromText('<｜begin▁of▁sentence｜>### Result\nOK'),
    '### Result\nOK',
  )
})

test('sanitizeOutboundOptions strips Gemini reasoning replay while keeping clean messages identical', () => {
  const cleanUser = { role: 'user', content: [{ type: 'text', text: 'hello' }] }
  const cleanAssistant = {
    role: 'assistant',
    content: [{ type: 'text', text: 'clean answer' }],
    source: { kind: 'model', provider: 'sub2api', model: 'gemini-4-hydrogen', replayState: { token: 'keep' } },
  }
  const leakedAssistant = {
    role: 'assistant',
    content: [
      { type: 'reasoning', text: 'internal reasoning' },
      { type: 'text', text: '<thinking>old mimicry</thinking>\nFinal output' },
    ],
    source: { kind: 'model', provider: 'sub2api', model: 'gemini-4-hydrogen', replayState: { token: 'drop' } },
  }

  const req = deepFreeze({
    provider: 'sub2api',
    model: 'gemini-4-hydrogen',
    messages: [cleanUser, cleanAssistant, leakedAssistant],
  })

  const out = sanitizeOutboundOptions(req, { stripGeminiReasoningReplay: true })
  assert.notEqual(out, req)
  assert.equal(Object.isFrozen(out), true)
  assert.equal(Object.isFrozen(out.messages), true)
  assert.equal(out.messages[0], cleanUser)
  assert.equal(out.messages[1], cleanAssistant)
  assert.deepEqual(out.messages[1].source.replayState, { token: 'keep' })
  assert.deepEqual(out.messages[2].content, [{ type: 'text', text: 'Final output' }])
  assert.equal(out.messages[2].source.replayState, undefined)

  // Non-Gemini route keeps reasoning blocks intact
  const deepseekReq = deepFreeze({
    provider: 'octava',
    model: 'deepseek-v4-flash-uncensored',
    messages: [
      {
        role: 'assistant',
        content: [{ type: 'reasoning', text: 'keep me' }, { type: 'text', text: 'answer' }],
        source: { kind: 'model', provider: 'octava', model: 'deepseek-v4-flash-uncensored', replayState: { a: 1 } },
      },
    ],
  })
  assert.equal(sanitizeOutboundOptions(deepseekReq, { stripGeminiReasoningReplay: true }), deepseekReq)
})

test('wrapThinkingDemuxStream demultiplexes closed, split-chunk, and unclosed thinking tags', async () => {
  // 1. Closed tag split across deltas + trailing text; drops replayState
  async function* closedSplitStream() {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: '  <thin' }
    yield { type: 'text-delta', index: 0, text: 'king>plan' }
    yield { type: 'text-delta', index: 0, text: 'ning</thi' }
    yield { type: 'text-delta', index: 0, text: 'nking>\n\nAnswer!' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '  <thinking>planning</thinking>\n\nAnswer!' } }
    yield { type: 'finish', reason: { kind: 'stop' }, replayState: { shouldDrop: true } }
  }
  const closedChunks = await collect(wrapThinkingDemuxStream(closedSplitStream()))
  const closedAssembled = assemble(closedChunks)
  assert.deepEqual(closedAssembled.blocks, [
    { type: 'reasoning', text: 'planning' },
    { type: 'text', text: 'Answer!' },
  ])
  assert.equal(closedAssembled.replay, undefined)

  // 2. Unclosed <thinking> followed by tool call -> finalized as reasoning only
  async function* unclosedBeforeToolStream() {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: '<thinking>checking file' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '<thinking>checking file' } }
    yield { type: 'block-start', index: 1, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: 1, id: 'c1', name: 'read', argumentsDelta: '{"path":"a"}' }
    yield { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'c1', name: 'read', arguments: '{"path":"a"}' } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
  const toolAssembled = assemble(await collect(wrapThinkingDemuxStream(unclosedBeforeToolStream())))
  assert.deepEqual(toolAssembled.blocks, [
    { type: 'reasoning', text: 'checking file' },
    { type: 'tool-call', id: 'c1', name: 'read', arguments: '{"path":"a"}' },
  ])

  // 3. Unclosed <thinking> on final stop WITH **STATUS**: boundary -> split cleanly
  async function* unclosedStopWithReport() {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: '<thinking>internal check\n\n**STATUS**: SUCCESS\n- Done' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '<thinking>internal check\n\n**STATUS**: SUCCESS\n- Done' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const splitReport = assemble(await collect(wrapThinkingDemuxStream(unclosedStopWithReport())))
  assert.deepEqual(splitReport.blocks, [
    { type: 'reasoning', text: 'internal check' },
    { type: 'text', text: '**STATUS**: SUCCESS\n- Done' },
  ])

  // 4. Unclosed <thinking> on final stop WITHOUT report boundary -> zero text blocks
  async function* unclosedStopNoReport() {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: '<thinking>only thoughts' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: '<thinking>only thoughts' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  const noReport = assemble(await collect(wrapThinkingDemuxStream(unclosedStopNoReport())))
  assert.deepEqual(noReport.blocks, [{ type: 'reasoning', text: 'only thoughts' }])

  // 5. Plain text passthrough preserves replayState
  async function* plainStream() {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'Hello ' }
    yield { type: 'text-delta', index: 0, text: 'world' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Hello world' } }
    yield { type: 'finish', reason: { kind: 'stop' }, replayState: { intact: true } }
  }
  const plainAssembled = assemble(await collect(wrapThinkingDemuxStream(plainStream())))
  assert.deepEqual(plainAssembled.blocks, [{ type: 'text', text: 'Hello world' }])
  assert.deepEqual(plainAssembled.replay, { intact: true })

  // 6. Special DeepSeek sentinel stripped in detect + split passthrough, dropping replayState
  async function* sentinelStream() {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: '<｜begin▁of▁sentence｜>### Status\nReady' }
    yield { type: 'text-delta', index: 0, text: '<｜end' }
    yield { type: 'text-delta', index: 0, text: '▁of▁sentence｜>' }
    yield {
      type: 'block-end',
      index: 0,
      block: { type: 'text', text: '<｜begin▁of▁sentence｜>### Status\nReady<｜end▁of▁sentence｜>' },
    }
    yield { type: 'finish', reason: { kind: 'stop' }, replayState: { shouldDrop: true } }
  }
  const sentinelAssembled = assemble(await collect(wrapThinkingDemuxStream(sentinelStream())))
  assert.deepEqual(sentinelAssembled.blocks, [{ type: 'text', text: '### Status\nReady' }])
  assert.equal(sentinelAssembled.replay, undefined)
})

test('integration with real @deepseek-ai/cordis and @deepseek-ai/dsh-llm', async () => {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)

  let seenAdapterOptions
  const fakeAdapter = Object.assign(Object.create(LlmAdapter.prototype), {
    prepareCall: async (provider, model) => ({
      model: {
        provider,
        id: model,
        name: model,
        reasoning: { efforts: [{ id: 'low', name: 'Low' }], defaultEffort: 'low' },
      },
      stream: async function* (opts) {
        seenAdapterOptions = opts
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: '<thinking>hidden</thinking>Clean final reply' }
        yield {
          type: 'block-end',
          index: 0,
          block: { type: 'text', text: '<thinking>hidden</thinking>Clean final reply' },
        }
        yield { type: 'finish', reason: { kind: 'stop' }, replayState: { raw: 1 } }
      },
    }),
  })

  ctx.llm.registerAdapter(['sub2api'], fakeAdapter)
  await ctx.inject(['llm'], (llmCtx) => {
    llmCtx.effect(() => installThinkingOutboundGuard({ llm: llmCtx.llm }))
  })
  ctx.on('llm/stream', (_options, next) => wrapThinkingDemuxStream(next()), { global: true })

  const prepared = await ctx.llm.prepareCall({ provider: 'sub2api', model: 'gemini-4-hydrogen' })
  const request = deepFreeze({
    provider: 'sub2api',
    model: 'gemini-4-hydrogen',
    reasoningEffort: 'low',
    messages: [
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'secret reasoning' },
          { type: 'text', text: '<thinking>leaked</thinking>Previous answer' },
        ],
        source: {
          kind: 'model',
          provider: 'sub2api',
          model: 'gemini-4-hydrogen',
          replayState: { stale: true },
        },
      },
    ],
  })

  const assembled = assemble(await collect(prepared.stream(request)))
  assert.deepEqual(seenAdapterOptions.messages, [
    {
      role: 'assistant',
      content: [{ type: 'text', text: 'Previous answer' }],
      source: { kind: 'model', provider: 'sub2api', model: 'gemini-4-hydrogen' },
    },
  ])
  assert.deepEqual(assembled.blocks, [
    { type: 'reasoning', text: 'hidden' },
    { type: 'text', text: 'Clean final reply' },
  ])
  assert.equal(assembled.replay, undefined)
})
