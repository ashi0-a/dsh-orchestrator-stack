import test from 'node:test'
import assert from 'node:assert/strict'
import {
  SWITCH_SOURCE_KIND,
  createSwitchNotices,
  detectHistoricalDispatchState,
  switchNoticeText,
} from '../lib/switch-notice.js'

test('detectHistoricalDispatchState resolves Chinese/English switch notices, structured field, and header fallback', () => {
  assert.equal(detectHistoricalDispatchState([]), undefined)
  assert.equal(detectHistoricalDispatchState(undefined), undefined)

  // Chinese disabled notice from legacy session log
  assert.equal(
    detectHistoricalDispatchState([
      {
        type: 'user/message',
        data: {
          source: { kind: SWITCH_SOURCE_KIND, form: 'notice' },
          content: [{ type: 'text', text: '【插件状态变更】调度模式已切换为「关闭」。' }],
        },
      },
    ]),
    false,
  )

  // Chinese enabled notice supersedes earlier disabled notice
  assert.equal(
    detectHistoricalDispatchState([
      {
        type: 'user/message',
        data: {
          source: { kind: SWITCH_SOURCE_KIND, form: 'notice' },
          content: [{ type: 'text', text: '【插件状态变更】调度模式已切换为「关闭」。' }],
        },
      },
      {
        type: 'user/message',
        data: {
          source: { kind: SWITCH_SOURCE_KIND, form: 'notice' },
          content: [{ type: 'text', text: '【插件状态变更】调度模式已切换为「开启」。' }],
        },
      },
    ]),
    true,
  )

  // English DISABLED / ENABLED structured flag
  assert.equal(
    detectHistoricalDispatchState([
      {
        type: 'user/message',
        data: {
          source: { kind: SWITCH_SOURCE_KIND, enabled: false },
          content: [{ type: 'text', text: switchNoticeText(false) }],
        },
      },
    ]),
    false,
  )

  // Fallback to latest request/header tools when no switch notice exists
  assert.equal(
    detectHistoricalDispatchState([
      { type: 'request/header', data: { header: { tools: [{ name: 'bash' }, { name: 'read' }] } } },
    ]),
    false,
  )
  assert.equal(
    detectHistoricalDispatchState([
      { type: 'request/header', data: { header: { tools: [{ name: 'delegate' }, { name: 'orchestrate' }] } } },
    ]),
    true,
  )
})

test('createSwitchNotices.observe queues ENABLED notice immediately when historical state was disabled', () => {
  const notices = createSwitchNotices({ readEnabled: () => true })
  notices.observe('agent-resumed', { historicalEnabled: false })
  assert.equal(notices.hasPending('agent-resumed'), true)
  const taken = notices.take('agent-resumed')
  assert.equal(taken.enabled, true)
  assert.match(taken.text, /ENABLED/)
  assert.match(taken.text, /supersedes/i)
  assert.equal(notices.hasPending('agent-resumed'), false)

  // Matching historical state emits nothing
  const cleanNotices = createSwitchNotices({ readEnabled: () => true })
  cleanNotices.observe('agent-clean', { historicalEnabled: true })
  assert.equal(cleanNotices.hasPending('agent-clean'), false)
})
