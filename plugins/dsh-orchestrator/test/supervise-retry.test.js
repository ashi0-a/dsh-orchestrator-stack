import test from 'node:test'
import assert from 'node:assert/strict'
import { isMissingClosingMessage, retryPromptText, unavailableNotice } from '../lib/retry.js'
import {
  composeNotice,
  createSupervisor,
  hasNormalDeclarationText,
  summarize,
} from '../lib/supervise.js'

test('summarize ignores reasoning/thinking blocks, strips leaked tags, and counts errors & idleMs', () => {
  const events = [
    { type: 'turn/start', seq: 1, time: 1000 },
    { type: 'tool/call', seq: 2, time: 2000, data: { name: 'bash', arguments: { cmd: 'go test' } } },
    { type: 'tool/result', seq: 3, time: 3000, data: { message: { isError: true } } },
    { type: 'tool/result', seq: 4, time: 4000, data: { meta: { isError: true } } },
    { type: 'tool/result', seq: 5, time: 5000, data: { isError: true } },
    { type: 'tool/result', seq: 6, time: 6000, data: { error: 'failed' } },
    {
      type: 'assistant/message',
      seq: 7,
      time: 7000,
      data: {
        message: {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'INTERNAL_REASONING_SHOULD_NOT_APPEAR' },
            { type: 'thinking', text: 'INTERNAL_THINKING_SHOULD_NOT_APPEAR' },
            { type: 'tool-call', text: 'TOOL_CALL_SHOULD_NOT_APPEAR' },
            { type: 'text', text: '<thinking>hidden</thinking>\n\nVisible progress' },
          ],
        },
      },
    },
  ]

  const sum = summarize(events, { sinceSeq: 0, now: 17000, startedAt: 1000 })
  assert.equal(sum.consecutiveErrors, 4)
  assert.equal(sum.idleMs, 10000)
  assert.equal(sum.lastText, 'Visible progress')
  assert.doesNotMatch(sum.lastText, /INTERNAL_|hidden/)
})

test('createSupervisor wakes at 10m normal cadence, early on stall/error-loop with cooldown, and marks budget exhausted', async () => {
  const deliveries = []
  let now = 0
  let events = [{ type: 'turn/start', seq: 1, time: 1000 }]
  const config = {
    enabled: true,
    intervalSeconds: 600,
    maxNoticesPerChild: 8,
    stallThresholdSeconds: 240,
    anomalyCooldownSeconds: 120,
    repeatThreshold: 3,
    errorLoopThreshold: 4,
  }

  const sup = createSupervisor({
    config,
    now: () => now,
    isParentAlive: () => true,
    isChildAlive: () => true,
    readEvents: () => events,
    deliver: (_parentId, text, childIds, meta) => {
      deliveries.push({ at: now, text, childIds, meta })
      return 'queued'
    },
  })

  sup.track({ childId: 'c1', parentId: 'p1', label: 'build server', startedAt: 0 })

  // Healthy activity at t=180s -> well under 600s heartbeat and active -> 0 notices
  now = 180_000
  events = [{ type: 'turn/start', seq: 1, time: 170_000 }]
  await sup.tick()
  assert.equal(deliveries.length, 0)

  // Stalled: still at t=170s activity when now=420s (idle = 250s >= 240s) -> early wakeup [STALLED]
  now = 420_000
  await sup.tick()
  assert.equal(deliveries.length, 1)
  assert.match(deliveries[0].text, /\[SUPERVISOR #1\/8 \| active=1\]/)
  assert.match(deliveries[0].text, /\[STALLED\]/)
  assert.match(deliveries[0].text, /PATROL: OK/)

  // Within 120s cooldown (t=480s) even with error loop -> suppressed by cooldown
  now = 480_000
  events = [
    { type: 'tool/result', seq: 2, time: 470_000, data: { isError: true } },
    { type: 'tool/result', seq: 3, time: 472_000, data: { isError: true } },
    { type: 'tool/result', seq: 4, time: 475_000, data: { isError: true } },
    { type: 'tool/result', seq: 5, time: 478_000, data: { isError: true } },
  ]
  await sup.tick()
  assert.equal(deliveries.length, 1)

  // After 120s cooldown (t=545s) -> error loop triggers wakeup #2 [LOOPING]
  now = 545_000
  await sup.tick()
  assert.equal(deliveries.length, 2)
  assert.match(deliveries[1].text, /\[LOOPING\]/)

  // Exhaust notice 8/8 -> SUPERVISE_BUDGET_EXHAUSTED warning appears
  const exhausted = composeNotice(
    [{ childId: 'c1', label: 'build', startedAt: 0, lastActivityAt: 0, newEvents: 0 }],
    { now: 300_000, index: 8, max: 8 },
  )
  assert.match(exhausted, /SUPERVISE_BUDGET_EXHAUSTED/)
})

test('hasNormalDeclarationText accepts PATROL: OK case-insensitively and legacy Chinese declaration', () => {
  assert.equal(
    hasNormalDeclarationText({ content: [{ type: 'text', text: 'PATROL: OK' }] }),
    true,
  )
  assert.equal(
    hasNormalDeclarationText({ content: [{ type: 'text', text: '**patrol: ok**!' }] }),
    true,
  )
  assert.equal(
    hasNormalDeclarationText({ content: [{ type: 'text', text: '巡检：正常' }] }),
    true,
  )
  assert.equal(
    hasNormalDeclarationText({ content: [{ type: 'text', text: 'I will not say PATROL: OK yet.' }] }),
    false,
  )
})

test('retry.js catches both error and completed settlements missing closing text', () => {
  assert.equal(isMissingClosingMessage({ stopReason: 'error', output: [] }), true)
  assert.equal(
    isMissingClosingMessage({
      stopReason: 'completed',
      output: [{ type: 'reasoning', text: 'internal thoughts only' }, { type: 'text', text: '   \n' }],
    }),
    true,
  )
  assert.equal(
    isMissingClosingMessage({
      stopReason: 'completed',
      output: [{ type: 'text', text: 'Done!' }],
    }),
    false,
  )
  assert.match(retryPromptText('w1', 1), /<thinking>/)
  assert.match(unavailableNotice('w1', 2, 120000), /Retry Exhausted/)
})
