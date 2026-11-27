import test from 'node:test'
import assert from 'node:assert/strict'
import {
  SUPERVISION_NORMAL_DENIAL,
  SUPERVISION_TODO_DENIAL,
  allowGuard,
  hiddenTools,
} from '../lib/gate.js'
import { installToolSurface } from '../lib/tool-surface.js'
import { buildWorkerPrefix } from '../lib/worker.js'

test('buildWorkerPrefix injects leaf contract, PEP 594, ephemeral ports, no-thinking rule, and shared deferral', () => {
  const writerPrompt = buildWorkerPrefix({
    writeScope: ['internal/auth/'],
    readOnly: false,
    workerTag: 'auth_1',
    env: { os: 'Linux', python: '3.14.10', go: 'go1.27.4', node: 'v26.13.1' },
  })
  assert.match(writerPrompt, /LEAF NODE/)
  assert.match(writerPrompt, /PEP 594/)
  assert.match(writerPrompt, /127\.0\.0\.1:0/)
  assert.match(writerPrompt, /\/tmp\/w_auth_1_task\.py/)
  assert.match(writerPrompt, /<thinking>/)
  assert.match(writerPrompt, /DEFERRED_SHARED_CHANGES/)
  assert.match(writerPrompt, /internal\/auth\//)

  const scoutPrompt = buildWorkerPrefix({
    writeScope: [],
    readOnly: true,
    workerTag: 'scout_1',
    env: { os: 'Linux', python: '3.14.10', go: 'go1.27.4', node: 'v26.13.1' },
  })
  assert.match(scoutPrompt, /READ-ONLY SCOUT/)
})

test('installToolSurface hides delegation tools from child workers and restricts main agent to whitelist', () => {
  const allDefs = [
    { name: 'delegate' },
    { name: 'orchestrate' },
    { name: 'subagent' },
    { name: 'subagent_fork' },
    { name: 'bash' },
    { name: 'read' },
    { name: 'send_message' },
  ]
  const fakeTools = {
    definitions: () => allDefs,
  }

  const dispose = installToolSurface({
    tools: fakeTools,
    allowed: ['delegate', 'orchestrate', 'send_message'],
    enabled: () => true,
  })
  try {
    const mainDefs = fakeTools.definitions({ options: { subagentDepth: 0 } }).map((d) => d.name)
    assert.deepEqual(mainDefs, ['delegate', 'orchestrate', 'send_message'])

    const workerDefs = fakeTools.definitions({ options: { subagentDepth: 1 } }).map((d) => d.name)
    assert.deepEqual(workerDefs, ['bash', 'read', 'send_message'])
    assert.deepEqual(hiddenTools(['bash', 'delegate'], ['delegate']), ['bash'])
  } finally {
    dispose()
  }
})

test('gate.js redirects disallowed main-agent tools to delegate(writeScope=...) and names PATROL: OK', () => {
  const guard = allowGuard(['delegate', 'orchestrate', 'send_message'])
  const refusal = guard({ name: 'bash', arguments: { command: 'ls' } })
  assert.match(refusal, /delegate\(writeScope=\[\]\)/)
  assert.match(refusal, /delegate\(writeScope=\[minimal_paths\]\)/)
  assert.match(SUPERVISION_TODO_DENIAL, /PATROL: OK/)
  assert.match(SUPERVISION_NORMAL_DENIAL, /PATROL: OK/)
})
