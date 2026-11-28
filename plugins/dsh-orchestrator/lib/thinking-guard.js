/**
 * Hydrogen / Gemini `<thinking>` leak prevention and stream demultiplexer.
 *
 * Why this exists:
 * 1) `pi-ai`'s OpenAI-completions adapter replays `assistant` `reasoning` blocks via
 *    `reasoning_content` (and legacy history can contain leaked `<thinking>` tags inside
 *    plain `text` parts). Proxies forwarding to Gemini models without native `thoughtSignature`
 *    turn replayed thoughts into inline `<thinking>` text, causing Gemini to imitate `<thinking>`
 *    tags directly in `delta.content` on subsequent turns.
 * 2) When `<thinking>` (often unclosed before tool calls) leaks into `delta.content`, DSH
 *    stores it as a `text` part, renders internal reasoning in the chat UI / parent notices,
 *    and bypasses `retry.js`'s empty-text check if the model stops without a real answer.
 *
 * Outbound (`installThinkingOutboundGuard` on `llm.forAdapter`): strips `reasoning` parts on
 * Gemini routes and cleans leaked `<thinking>` tags from historical `text` parts, preserving
 * object identity on untouched messages and dropping `replayState` only when modified.
 *
 * Inbound (`wrapThinkingDemuxStream` via `llm/stream`): detects `<thinking>` / `<think>` /
 * `<thought>` at the start of a streamed `text` block, routes it into a proper `reasoning`
 * block, streams any text after the closing tag into a `text` block, and handles unclosed
 * `<thinking>` blocks cleanly (finalizing as `reasoning` before tool calls or splitting out
 * trailing structured reports on final `stop`).
 */

const OUTBOUND_GUARD = Symbol.for('dsh-orchestrator.thinkingOutboundGuard')

const OPEN_TAG_EXACT_RE = /^<(thinking|think|thought)>/i
const OPEN_TAG_PREFIXES = ['<thinking>', '<think>', '<thought>']
const LEADING_UNCLOSED_OPEN_RE = /^\s*<(?:thinking|think|thought)>\s*/i
const CLOSED_TAG_BLOCK_RE = /<(thinking|think|thought)>[\s\S]*?<\/\1>/gi
const ANY_THINKING_TAG_RE = /<\/?(?:thinking|think|thought)>/i
const SPECIAL_SENTINEL_RE = /<[｜|](?:begin|end)[▁_]+of[▁_]+sentence[｜|]>/gi
const PARTIAL_SENTINEL_TAIL_RE = /<(?:[｜|][^>\n]{0,32})?$/
const REPORT_BOUNDARY_RE = /\n\n(?=#{1,4}\s|\*\*(?:STATUS|Статус|Итог|Результат|Summary)\b|STATUS:|---+\n)/i
const MAX_DETECT_WHITESPACE = 64

function stripSpecialSentinels(text) {
  if (typeof text !== 'string' || text === '') return text ?? ''
  return text.replace(SPECIAL_SENTINEL_RE, '')
}

/** Detect Gemini family routes where `reasoning_content` replay causes inline tag mimicry. */
export function isGeminiModel(model, _provider) {
  return typeof model === 'string' && /gemini/i.test(model)
}

function deepFreeze(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value
  seen.add(value)
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) deepFreeze(value[i], seen)
  } else {
    for (const key of Object.keys(value)) deepFreeze(value[key], seen)
  }
  return Object.freeze(value)
}

/**
 * Remove closed `<thinking>...</thinking>` (or `<think>`, `<thought>`) blocks and handle
 * leading unclosed opening tags in historical assistant `text` parts.
 */
export function stripLeakedThinkingFromText(text, { hasToolCalls = false } = {}) {
  if (typeof text !== 'string' || text === '') return text ?? ''
  let working = stripSpecialSentinels(text)
  if (!ANY_THINKING_TAG_RE.test(working)) return working

  let cleaned = working.replace(CLOSED_TAG_BLOCK_RE, '')
  if (cleaned !== working) cleaned = cleaned.replace(/^\s+/, '')

  if (LEADING_UNCLOSED_OPEN_RE.test(cleaned)) {
    const remainder = cleaned.replace(LEADING_UNCLOSED_OPEN_RE, '')
    if (hasToolCalls) return ''
    const boundary = REPORT_BOUNDARY_RE.exec(remainder)
    if (boundary !== null) return remainder.slice(boundary.index).trimStart()
    return remainder.trimStart()
  }

  return cleaned
}

function stripReplaySource(source) {
  if (!source || typeof source !== 'object') return source
  return {
    kind: typeof source.kind === 'string' ? source.kind : 'model',
    ...(source.provider === undefined ? {} : { provider: source.provider }),
    ...(source.model === undefined ? {} : { model: source.model }),
  }
}

/**
 * Sanitize outbound LLM request options prior to adapter serialization.
 * Clean messages keep their exact object reference so `replayState` stays intact.
 */
export function sanitizeOutboundOptions(options, { stripGeminiReasoningReplay = true } = {}) {
  if (!options || typeof options !== 'object' || !Array.isArray(options.messages)) {
    return options
  }

  const stripReasoning = stripGeminiReasoningReplay !== false && isGeminiModel(options.model, options.provider)
  let needsWork = false
  for (const message of options.messages) {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (stripReasoning && (part?.type === 'reasoning' || part?.type === 'thinking')) {
        needsWork = true
        break
      }
      if (part?.type === 'text' && typeof part.text === 'string' && ANY_THINKING_TAG_RE.test(part.text)) {
        needsWork = true
        break
      }
    }
    if (needsWork) break
  }

  if (!needsWork) return options

  let changed = false
  const nextMessages = []

  for (const message of options.messages) {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) {
      nextMessages.push(message)
      continue
    }

    const hasToolCalls = message.content.some((part) => part?.type === 'tool-call' || part?.type === 'toolCall')
    let msgChanged = false
    const nextContent = []

    for (const part of message.content) {
      if (stripReasoning && (part?.type === 'reasoning' || part?.type === 'thinking')) {
        msgChanged = true
        continue
      }
      if (part?.type === 'text' && typeof part.text === 'string' && ANY_THINKING_TAG_RE.test(part.text)) {
        msgChanged = true
        const cleaned = stripLeakedThinkingFromText(part.text, { hasToolCalls })
        if (cleaned.trim() !== '') {
          nextContent.push({ ...part, text: cleaned })
        }
        continue
      }
      nextContent.push(part)
    }

    if (!msgChanged) {
      nextMessages.push(message)
      continue
    }

    changed = true
    if (nextContent.length === 0) continue

    nextMessages.push({
      ...message,
      content: nextContent,
      ...(message.source === undefined ? {} : { source: stripReplaySource(message.source) }),
    })
  }

  if (!changed) return options

  const sanitized = {
    ...options,
    messages: nextMessages,
  }
  return Object.isFrozen(options) ? deepFreeze(sanitized) : sanitized
}

/**
 * Wrap `ctx.llm.forAdapter` (the final choke point in `dsh-llm`'s `adapterStream` before
 * `adapterCall.stream` / `pi-ai` runs) to apply `sanitizeOutboundOptions`.
 * Mirrors `installToolSurface` in `lib/tool-surface.js` with idempotent dispose cleanup.
 */
export function installThinkingOutboundGuard({ llm, stripGeminiReasoningReplay = () => true } = {}) {
  if (llm === undefined || llm === null || typeof llm.forAdapter !== 'function') return () => {}
  const installed = llm[OUTBOUND_GUARD]
  if (installed !== undefined) return installed.dispose

  const liveStrip =
    typeof stripGeminiReasoningReplay === 'function'
      ? stripGeminiReasoningReplay
      : () => stripGeminiReasoningReplay !== false
  const hadOwn = Object.hasOwn(llm, 'forAdapter')
  const original = llm.forAdapter

  const wrapped = function forAdapter(options, adapter) {
    const base = original.call(this, options, adapter)
    return sanitizeOutboundOptions(base, { stripGeminiReasoningReplay: liveStrip() !== false })
  }

  llm.forAdapter = wrapped
  let disposed = false
  const dispose = () => {
    if (disposed) return
    disposed = true
    if (llm.forAdapter === wrapped) {
      if (hadOwn) llm.forAdapter = original
      else delete llm.forAdapter
    }
    if (llm[OUTBOUND_GUARD]?.dispose === dispose) delete llm[OUTBOUND_GUARD]
  }
  llm[OUTBOUND_GUARD] = { dispose }
  return dispose
}

/** Safe longest prefix check while holding potential partial closing tag starting at `<`. */
function safeThinkEmitSlice(holdBuf, closeTag) {
  const lower = holdBuf.toLowerCase()
  const closeIdx = lower.indexOf(closeTag)
  if (closeIdx !== -1) return { found: true, closeIdx }

  const lastLt = holdBuf.lastIndexOf('<')
  if (lastLt !== -1) {
    const tail = lower.slice(lastLt)
    if (closeTag.startsWith(tail)) {
      return { found: false, emitNow: holdBuf.slice(0, lastLt), keep: holdBuf.slice(lastLt) }
    }
  }
  return { found: false, emitNow: holdBuf, keep: '' }
}

/**
 * Wrap a DSH `llm/stream` AsyncIterable to demultiplex `<thinking>...</thinking>` (and
 * `<think>`, `<thought>`) accidentally emitted inside `text` blocks into `reasoning` blocks.
 */
export async function* wrapThinkingDemuxStream(iterable) {
  if (!iterable || typeof iterable[Symbol.asyncIterator] !== 'function') return

  let nextOutIndex = 0
  let reshaped = false
  let emittedTextBlock = false
  let pendingUnclosed = null
  const states = new Map()

  const flushPendingUnclosedAsReasoning = function* () {
    if (!pendingUnclosed) return
    const pending = pendingUnclosed
    pendingUnclosed = null
    yield {
      type: 'block-end',
      index: pending.outIndex,
      block: { type: 'reasoning', text: pending.fullText },
    }
  }

  const cleanSentinelSlice = (st, piece, { final = false } = {}) => {
    const combined = st.sentinelBuf + (piece ?? '')
    const cleaned = stripSpecialSentinels(combined)
    if (cleaned !== combined) reshaped = true
    if (final) {
      st.sentinelBuf = ''
      return cleaned
    }
    const tailMatch = PARTIAL_SENTINEL_TAIL_RE.exec(cleaned)
    if (tailMatch !== null) {
      st.sentinelBuf = tailMatch[0]
      return cleaned.slice(0, tailMatch.index)
    }
    st.sentinelBuf = ''
    return cleaned
  }

  const pushAfterThinkingDelta = function* (st, piece) {
    const safePiece = cleanSentinelSlice(st, piece)
    if (!safePiece) return
    if (st.outTextIdx === -1) {
      const trimmedLead = safePiece.replace(/^\s+/, '')
      if (trimmedLead === '') return
      st.outTextIdx = nextOutIndex++
      emittedTextBlock = true
      yield { type: 'block-start', index: st.outTextIdx, blockType: 'text' }
      st.afterText += trimmedLead
      yield { type: 'text-delta', index: st.outTextIdx, text: trimmedLead }
      return
    }
    st.afterText += safePiece
    yield { type: 'text-delta', index: st.outTextIdx, text: safePiece }
  }

  const pushInThinkingDelta = function* (st, piece) {
    if (!piece) return
    st.holdBuf += piece
    const check = safeThinkEmitSlice(st.holdBuf, st.closeTag)
    if (check.found) {
      const thinkTail = st.holdBuf.slice(0, check.closeIdx)
      const afterClose = st.holdBuf.slice(check.closeIdx + st.closeTag.length)
      st.holdBuf = ''
      if (thinkTail.length > 0) {
        st.thinkingFull += thinkTail
        yield { type: 'reasoning-delta', index: st.outThinkIdx, text: thinkTail }
      }
      yield {
        type: 'block-end',
        index: st.outThinkIdx,
        block: { type: 'reasoning', text: st.thinkingFull },
      }
      st.phase = 'after-thinking'
      yield* pushAfterThinkingDelta(st, afterClose)
      return
    }
    if (check.emitNow.length > 0) {
      st.thinkingFull += check.emitNow
      yield { type: 'reasoning-delta', index: st.outThinkIdx, text: check.emitNow }
    }
    st.holdBuf = check.keep
  }

  const makeTextState = () => ({
    kind: 'text',
    phase: 'detect',
    detectBuf: '',
    passthroughFull: '',
    holdBuf: '',
    sentinelBuf: '',
    closeTag: '',
    outThinkIdx: -1,
    outTextIdx: -1,
    thinkingFull: '',
    afterText: '',
    sawDelta: false,
  })

  const pushDetectDelta = function* (st, piece) {
    st.detectBuf += piece
    const cleanedDetect = stripSpecialSentinels(st.detectBuf)
    if (cleanedDetect !== st.detectBuf) {
      reshaped = true
      st.detectBuf = cleanedDetect
    }
    const trimmed = st.detectBuf.replace(/^\s+/, '')

    if (trimmed.length === 0) {
      if (st.detectBuf.length <= MAX_DETECT_WHITESPACE) return
      // Excess leading whitespace: commit to plain text passthrough.
      st.phase = 'passthrough'
      yield* flushPendingUnclosedAsReasoning()
      st.outTextIdx = nextOutIndex++
      emittedTextBlock = true
      yield { type: 'block-start', index: st.outTextIdx, blockType: 'text' }
      st.passthroughFull += st.detectBuf
      yield { type: 'text-delta', index: st.outTextIdx, text: st.detectBuf }
      st.detectBuf = ''
      return
    }

    const match = OPEN_TAG_EXACT_RE.exec(trimmed)
    if (match !== null) {
      const tag = match[1].toLowerCase()
      const afterTag = trimmed.slice(match[0].length)
      st.detectBuf = ''
      st.closeTag = `</${tag}>`
      st.phase = 'in-thinking'
      reshaped = true
      yield* flushPendingUnclosedAsReasoning()
      st.outThinkIdx = nextOutIndex++
      yield { type: 'block-start', index: st.outThinkIdx, blockType: 'reasoning' }
      yield* pushInThinkingDelta(st, afterTag)
      return
    }

    const lowerTrimmed = trimmed.toLowerCase()
    if (
      OPEN_TAG_PREFIXES.some((prefix) => prefix.startsWith(lowerTrimmed)) ||
      /^<[｜|][^>\n]{0,32}$/.test(trimmed)
    ) {
      return
    }

    // Confirmed NOT a thinking tag: emit buffered text immediately and pass through.
    st.phase = 'passthrough'
    yield* flushPendingUnclosedAsReasoning()
    st.outTextIdx = nextOutIndex++
    emittedTextBlock = true
    yield { type: 'block-start', index: st.outTextIdx, blockType: 'text' }
    if (st.detectBuf.length > 0) {
      const safeEmit = cleanSentinelSlice(st, st.detectBuf)
      st.detectBuf = ''
      if (safeEmit.length > 0) {
        st.passthroughFull += safeEmit
        yield { type: 'text-delta', index: st.outTextIdx, text: safeEmit }
      }
    }
  }

  for await (const chunk of iterable) {
    if (!chunk || typeof chunk !== 'object') {
      yield chunk
      continue
    }

    switch (chunk.type) {
      case 'block-start': {
        if (chunk.blockType === 'text') {
          states.set(chunk.index, makeTextState())
        } else {
          yield* flushPendingUnclosedAsReasoning()
          const outIndex = nextOutIndex++
          states.set(chunk.index, { kind: 'other', outIndex })
          yield { ...chunk, index: outIndex }
        }
        break
      }

      case 'text-delta': {
        let st = states.get(chunk.index)
        if (!st) {
          st = makeTextState()
          states.set(chunk.index, st)
        }
        st.sawDelta = true
        const delta = chunk.text ?? ''
        if (st.phase === 'detect') {
          yield* pushDetectDelta(st, delta)
        } else if (st.phase === 'passthrough') {
          const safeEmit = cleanSentinelSlice(st, delta)
          if (safeEmit.length > 0) {
            st.passthroughFull += safeEmit
            yield { ...chunk, index: st.outTextIdx, text: safeEmit }
          }
        } else if (st.phase === 'in-thinking') {
          yield* pushInThinkingDelta(st, delta)
        } else {
          yield* pushAfterThinkingDelta(st, delta)
        }
        break
      }

      case 'reasoning-delta':
      case 'tool-call-delta': {
        let st = states.get(chunk.index)
        if (!st) {
          yield* flushPendingUnclosedAsReasoning()
          st = { kind: 'other', outIndex: nextOutIndex++ }
          states.set(chunk.index, st)
        }
        yield { ...chunk, index: st.outIndex }
        break
      }

      case 'block-end': {
        let st = states.get(chunk.index)
        if (!st) {
          if (chunk.block?.type === 'text') {
            st = makeTextState()
            states.set(chunk.index, st)
          } else {
            yield* flushPendingUnclosedAsReasoning()
            const outIndex = nextOutIndex++
            yield { ...chunk, index: outIndex }
            break
          }
        }
        if (st.kind === 'other') {
          yield { ...chunk, index: st.outIndex }
          states.delete(chunk.index)
          break
        }

        // Handle delta-less text block-end chunks cleanly.
        if (!st.sawDelta && typeof chunk.block?.text === 'string' && chunk.block.text.length > 0) {
          if (st.phase === 'detect') yield* pushDetectDelta(st, chunk.block.text)
        }

        if (st.phase === 'detect') {
          const cleanedBuf = stripSpecialSentinels(st.detectBuf)
          if (cleanedBuf !== st.detectBuf) {
            reshaped = true
            st.detectBuf = cleanedBuf
          }
          if (st.detectBuf.length > 0) {
            yield* flushPendingUnclosedAsReasoning()
            const outIndex = nextOutIndex++
            emittedTextBlock = true
            yield { type: 'block-start', index: outIndex, blockType: 'text' }
            yield { type: 'text-delta', index: outIndex, text: st.detectBuf }
            yield { type: 'block-end', index: outIndex, block: { type: 'text', text: st.detectBuf } }
          } else if (reshaped || (typeof chunk.block?.text === 'string' && chunk.block.text.length === 0)) {
            yield* flushPendingUnclosedAsReasoning()
            const outIndex = nextOutIndex++
            yield { type: 'block-start', index: outIndex, blockType: 'text' }
            yield { type: 'block-end', index: outIndex, block: { type: 'text', text: '' } }
          }
        } else if (st.phase === 'passthrough') {
          const tail = cleanSentinelSlice(st, '', { final: true })
          if (tail.length > 0) {
            st.passthroughFull += tail
            yield { type: 'text-delta', index: st.outTextIdx, text: tail }
          }
          const finalText = reshaped
            ? st.passthroughFull
            : typeof chunk.block?.text === 'string'
              ? chunk.block.text
              : st.passthroughFull
          yield {
            type: 'block-end',
            index: st.outTextIdx,
            block: { ...(chunk.block ?? {}), type: 'text', text: finalText },
          }
        } else if (st.phase === 'in-thinking') {
          if (st.holdBuf.length > 0) {
            st.thinkingFull += st.holdBuf
            yield { type: 'reasoning-delta', index: st.outThinkIdx, text: st.holdBuf }
            st.holdBuf = ''
          }
          // Defer closing unclosed thinking block until next block or finish.
          pendingUnclosed = { outIndex: st.outThinkIdx, fullText: st.thinkingFull }
        } else if (st.phase === 'after-thinking') {
          const tail = cleanSentinelSlice(st, '', { final: true })
          if (tail.length > 0) {
            if (st.outTextIdx === -1) {
              st.outTextIdx = nextOutIndex++
              emittedTextBlock = true
              yield { type: 'block-start', index: st.outTextIdx, blockType: 'text' }
            }
            st.afterText += tail
            yield { type: 'text-delta', index: st.outTextIdx, text: tail }
          }
          if (st.outTextIdx !== -1) {
            yield {
              type: 'block-end',
              index: st.outTextIdx,
              block: { type: 'text', text: st.afterText },
            }
          }
        }
        states.delete(chunk.index)
        break
      }

      case 'finish': {
        if (pendingUnclosed) {
          const pending = pendingUnclosed
          pendingUnclosed = null
          if (chunk.reason?.kind === 'stop' && !emittedTextBlock) {
            const split = REPORT_BOUNDARY_RE.exec(pending.fullText)
            if (split !== null && split.index > 0) {
              const reasoningPart = pending.fullText.slice(0, split.index).trimEnd()
              const reportPart = pending.fullText.slice(split.index).trimStart()
              yield {
                type: 'block-end',
                index: pending.outIndex,
                block: { type: 'reasoning', text: reasoningPart },
              }
              const textIdx = nextOutIndex++
              emittedTextBlock = true
              reshaped = true
              yield { type: 'block-start', index: textIdx, blockType: 'text' }
              yield { type: 'text-delta', index: textIdx, text: reportPart }
              yield { type: 'block-end', index: textIdx, block: { type: 'text', text: reportPart } }
            } else {
              yield {
                type: 'block-end',
                index: pending.outIndex,
                block: { type: 'reasoning', text: pending.fullText },
              }
            }
          } else {
            yield {
              type: 'block-end',
              index: pending.outIndex,
              block: { type: 'reasoning', text: pending.fullText },
            }
          }
        }
        if (reshaped && chunk.replayState !== undefined) {
          const { replayState: _discard, ...cleanFinish } = chunk
          yield cleanFinish
        } else {
          yield chunk
        }
        break
      }

      default:
        yield chunk
        break
    }
  }
}
